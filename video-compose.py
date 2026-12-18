#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
图文配乐视频生成器（本地合成，不花任何 AI 积分）

输入：一张背景图 / 几张轮播图 + 一段文案（按行分句做滚动字幕）+ 一段音乐
输出：30 秒 9:16 mp4，可直接喂给 video-import.mjs 存成头条草稿

ffmpeg 用系统自带那份（/opt/homebrew/bin/ffmpeg）。中文字幕用 drawtext
逐句渲染到临时图片上，再叠到画面，绕开 libass 的字体配置坑。

用法：
  python3 video-compose.py \
    --images  /path/a.jpg,/path/b.jpg \
    --lines   "第一句|第二句|第三句" \
    --music   /path/m.mp3 \
    --out     /path/out.mp4 \
    --duration 30

结果以 JSON 打到 stdout，方便 node 侧解析。
"""
import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile

# 程序根目录：源码模式下是本文件所在目录；被 PyInstaller 冻结后由调用方用
# TT_BUNDLE_ROOT 指到 .app/Contents/Resources，这样 bin/compose、bin/ffmpeg 才找得到。
BUNDLE_ROOT = (os.environ.get("TT_BUNDLE_ROOT") or "").strip() or \
    os.path.dirname(os.path.abspath(__file__))

def _pick_ffmpeg():
    """优先用 app 内置那份，其次 FFMPEG_BIN，最后常见安装位置。

    内置那份是把 ffmpeg 和它的全部 libav 依赖一起打包、重签过名的：
    系统里 brew 安装的那批 libav*.dylib 签名已损坏，dyld 一加载就 SIGKILL(137)。
    """
    cands = []
    env = (os.environ.get("FFMPEG_BIN") or "").strip()
    if env:
        cands.append(env)   # app 启动时显式指定（bundle 内部那份）优先
    cands.append(os.path.join(BUNDLE_ROOT, "bin", "ffmpeg", "ffmpeg"))
    cands += ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"]
    for c in cands:
        if c and os.path.exists(c):
            return c
    return "ffmpeg"


FFMPEG = _pick_ffmpeg()
# macOS 中文字体：优先苹方，退而求其次华文黑体
FONTS = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/Library/Fonts/Arial Unicode.ttf",
]
FONT = next((f for f in FONTS if os.path.exists(f)), FONTS[0])

# 竖屏 9:16；头条视频流这个尺寸最稳。太大合成慢，太小字发虚。
W, H = 720, 1280
FPS = 24


_FF_FILTERS = None


def ffmpeg_can(filt):
    """探测 ffmpeg 是否带某个滤镜（brew 那份编译时没带 freetype，没有 drawtext）。"""
    global _FF_FILTERS
    if _FF_FILTERS is None:
        try:
            p = subprocess.run([FFMPEG, "-hide_banner", "-filters"],
                               capture_output=True, text=True, timeout=30)
            _FF_FILTERS = p.stdout or ""
        except Exception:
            _FF_FILTERS = ""
    return (" %s " % filt) in _FF_FILTERS


class FfmpegBlocked(RuntimeError):
    """ffmpeg 被信号杀掉（通常是执行沙箱限制），可转 AVFoundation 兜底。"""


def run(cmd, timeout=300):
    """执行 ffmpeg，失败时把最后 30 行 stderr 带出来（不要静默吞错）。"""
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"ffmpeg 超时（{timeout}s）")
    if p.returncode != 0:
        tail = "\n".join((p.stderr or "").strip().splitlines()[-30:])
        if p.returncode == -9:
            raise FfmpegBlocked("ffmpeg 刚启动就被系统杀掉（exit -9）")
        raise RuntimeError(f"ffmpeg 失败 exit={p.returncode}:\n{tail}")
    return p


# ---- AVFoundation 兜底：ffmpeg 不可用时用系统原生框架合成，效果一致 ----
SWIFT_BIN = os.path.join(BUNDLE_ROOT, "bin", "compose")


def _bitrate_for(target):
    """按成片时长给基片定码率：越长越省，20 分钟片子别做到两三百兆。"""
    if target <= 180:
        return 2_000_000
    if target <= 600:
        return 1_200_000
    return 800_000


def _run_swift(out_path, duration, music, base_sec, args, timeout_sec):
    """调 Swift 合成器渲一段（duration 为这段本身的长度，不是成片长度）。"""
    cmd = [SWIFT_BIN, "--images", args.images or "", "--lines", args.lines,
           "--title", args.title or "", "--music", music or "",
           "--out", out_path, "--duration", str(duration),
           "--bitrate", str(_bitrate_for(int(args.duration)))]
    if getattr(args, "motion", ""):
        cmd += ["--motion", args.motion]
    if base_sec:
        cmd += ["--base-sec", str(base_sec)]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        raise RuntimeError("AVFoundation 合成超时")
    line = next((l for l in reversed((p.stdout or "").splitlines()) if l.startswith("{")), "")
    data = json.loads(line) if line else None
    if data and data.get("ok"):
        return data
    if data:
        raise RuntimeError(data.get("error") or "AVFoundation 合成失败")
    err = (p.stderr or "").strip().splitlines()[-6:]
    raise RuntimeError("AVFoundation 合成失败：" + " / ".join(err))


def _ffmpeg_loop_join(base_file, audio, target, out):
    """基片与音轨各自无缝循环到目标时长；视频轨直接 copy，不重编码。"""
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error",
           "-stream_loop", "-1", "-i", base_file]
    has_a = bool(audio and os.path.exists(audio))
    if has_a:
        cmd += ["-stream_loop", "-1", "-i", audio, "-map", "0:v:0", "-map", "1:a:0"]
    else:
        cmd += ["-map", "0:v:0"]
    cmd += ["-t", f"{target:.2f}", "-c:v", "copy"]
    if has_a:
        cmd += ["-c:a", "aac", "-b:a", "128k", "-ar", "44100"]
    cmd += ["-movflags", "+faststart", out]
    run(cmd, timeout=max(120, int(target)))


def compose_by_avfoundation(args, note=""):
    if not os.path.exists(SWIFT_BIN):
        raise RuntimeError(
            f"{note}且找不到 AVFoundation 兜底程序（{SWIFT_BIN}）。"
            "请重新执行：swiftc -O compose.swift -o bin/compose"
        )
    target = max(5, int(args.duration))
    base = int(getattr(args, "_base_sec", 0) or 0)
    data = None

    # 长视频：Swift 只渲一小段基片（40s），循环拼接交给 ffmpeg 的 -c:v copy，
    # 20 分钟的片子也能几秒拼好；拼失败再退回 Swift 自己用 composition 拼。
    if base and target > base + 2 and os.path.exists(FFMPEG):
        tmp = tempfile.mkdtemp(prefix="ttloop-")
        base_file = os.path.join(tmp, "base.mp4")
        try:
            _run_swift(base_file, base, "", 0, args, max(180, base * 20))
            _ffmpeg_loop_join(base_file, args.music or "", target, args.out)
            data = {
                "ok": True, "out": args.out, "duration": target,
                "size": os.path.getsize(args.out),
                "lines": len([x for x in (args.lines or "").split("|") if x.strip()]),
                "motion": getattr(args, "motion", ""), "loopOver": base,
                "engine": "ffmpeg+loop+vcopy",
            }
        except Exception:
            data = None
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    if data is None:
        data = _run_swift(args.out, target, args.music or "", base, args,
                          max(300, target * 20))

    data["fallback"] = note or data.get("engine") or "avfoundation"
    # 把配音/配乐信息也带回给前端展示
    if getattr(args, "_audio_info", None):
        data["audio"] = args._audio_info
    elif (args.music or "").strip():
        data["audio"] = {"ok": True, "narrated": False, "voice": None,
                         "music": "user", "music_file": os.path.basename(args.music.strip())}
    return data


AUDIO_BUILD = os.path.join(BUNDLE_ROOT, "lib", "audio-build.py")
WHITENOISE = os.path.join(BUNDLE_ROOT, "lib", "whitenoise.py")


def _py_cmd(script, *args):
    """子合成脚本的调用命令。

    冻结成单文件后 sys.executable 就是本程序本身，直接带子命令递归分发；
    源码模式下仍是 python3 + 脚本路径。两条路径对调用方透明。
    """
    if getattr(sys, "frozen", False):
        mode = {"audio-build.py": "audio", "whitenoise.py": "noise"}.get(
            os.path.basename(script), "")
        if mode:
            return [sys.executable, mode, *args]
    return [sys.executable, script, *args]


def build_whitenoise_track(args):
    """白噪音模式：生成循环助眠音轨当 music 用（优先级高于配音/配乐）。"""
    tmp = tempfile.mkdtemp(prefix="ttnoise-")
    track = os.path.join(tmp, "noise.wav")
    cmd = _py_cmd(WHITENOISE,
           "--sound", getattr(args, "sound", "pink") or "pink",
           "--duration", str(min(args.duration, 12)),
           "--loop", str(getattr(args, "loop", 6) or 6),
           "--out", track)
    if getattr(args, "sound_file", ""):
        cmd += ["--file", args.sound_file]
    if getattr(args, "seed", None):
        cmd += ["--seed", str(args.seed)]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        line = next((l for l in reversed((p.stdout or "").splitlines()) if l.startswith("{")), "")
        data = json.loads(line) if line else None
        if data and data.get("ok") and os.path.exists(track) and os.path.getsize(track) > 1000:
            args.music = track
            args._audio_info = data
            return True
        raise RuntimeError((data or {}).get("error") or "白噪音轨为空")
    except Exception as e:
        print("WARN whitenoise 失败：%s" % e, file=sys.stderr)
        return False


def build_audio_track(args, lines):
    """先合成"配音 + 自动配乐"混音轨，把它当成 music 交给下游烧进视频。
    失败不致命：回退到用户原本选的音乐（或无声），保证视频仍能产出。"""
    if not getattr(args, "narrate", False) and not getattr(args, "auto_music", False):
        return
    tmp = tempfile.mkdtemp(prefix="ttaudio-")
    track = os.path.join(tmp, "mix.wav")
    cmd = _py_cmd(AUDIO_BUILD,
           "--lines", "|".join(lines), "--title", args.title or "",
           "--duration", str(args.duration), "--out", track,
           "--voice", getattr(args, "voice", "Tingting") or "Tingting",
           "--mood", getattr(args, "mood", "folk") or "folk")
    if getattr(args, "narrate", False):
        cmd.append("--narrate")
    # 用户选了音乐就作为底乐；没选则 audio-build 自己创作
    user_music = (args.music or "").strip()
    if user_music and os.path.exists(user_music):
        cmd += ["--music", user_music]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        line = next((l for l in reversed((p.stdout or "").splitlines()) if l.startswith("{")), "")
        data = json.loads(line) if line else None
        if data and data.get("ok") and os.path.exists(track) and os.path.getsize(track) > 1000:
            args.music = track          # ffmpeg 与 Swift 两条路径都会读它
            args._audio_info = data
        else:
            raise RuntimeError((data or {}).get("error") or "音轨为空")
    except Exception as e:
        print("WARN audio-build 失败，沿用原音乐：%s" % e, file=sys.stderr)


def probe_duration(path):
    p = subprocess.run([FFMPEG, "-i", path], capture_output=True, text=True)
    import re
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.\d+)", p.stderr or "")
    if not m:
        return 0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def esc_drawtext(s):
    """drawtext 的 text 参数里 : ' \\ % 都要转义，换行用 \\n。"""
    return (s.replace("\\", "\\\\").replace(":", "\\:")
             .replace("'", "\\'").replace("%", "\\%"))


def build(args):
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    images = [x.strip() for x in (args.images or "").split(",")
              if x.strip() and os.path.exists(x.strip())]
    motion = (getattr(args, "motion", "") or "").strip()
    if not images and not motion:
        raise RuntimeError("没有找到可用的背景图")

    lines = [x.strip() for x in args.lines.split("|") if x.strip()]
    if not lines:
        lines = [args.title or "图文视频"]

    # 声音三选一：白噪音循环（助眠） > 配音+配乐 > 原音乐/无声
    if getattr(args, "sound", ""):
        build_whitenoise_track(args)
    else:
        build_audio_track(args, lines)

    duration = max(5, min(1800, int(args.duration)))
    music = args.music.strip() if args.music else ""
    if music and not os.path.exists(music):
        raise RuntimeError(f"音乐文件不存在：{music}")

    # 动态背景：画面由 CoreGraphics 逐帧生成（ffmpeg 的滤镜画不出这套风格），
    # 长片只渲一段基片，循环拼接与混音交给内置 ffmpeg（视频轨 copy，秒级）。
    if motion:
        # 只有纯助眠（白噪音）才用「基片 + 循环」——配音是顺序语音，循环会重复
        if getattr(args, "sound", ""):
            args._base_sec = 40
        else:
            args._base_sec = duration + 1
        return compose_by_avfoundation(args, note="motion:" + motion)

    need_text = bool((args.title or "").strip()) or any(
        x.strip() for x in (args.lines or "").split("|"))
    if need_text and not ffmpeg_can("drawtext"):
        # 内置这份 ffmpeg 没带 freetype，中文标题/字幕烧不进去；
        # 交给系统 CoreText 渲染，比换个 ffmpeg 版本稳。
        return compose_by_avfoundation(args, note="字幕走系统渲染")

    tmp = tempfile.mkdtemp(prefix="ttvideo-")
    cmd = [FFMPEG, "-y", "-hide_banner", "-loglevel", "error"]

    # ---- 视频输入：图片循环。多张图按比例均分时长，用 concat 串起来 ----
    if len(images) == 1:
        cmd += ["-loop", "1", "-t", str(duration), "-i", images[0]]
    else:
        seg = duration / len(images)
        listfile = os.path.join(tmp, "imgs.txt")
        with open(listfile, "w", encoding="utf-8") as f:
            for im in images:
                f.write(f"file '{im}'\nduration {seg:.2f}\n")
            f.write(f"file '{images[-1]}'\n")
        cmd += ["-f", "concat", "-safe", "0", "-i", listfile]

    # ---- 音频输入 ----
    has_audio = bool(music)
    if has_audio:
        mlen = probe_duration(music)
        if mlen >= duration:
            cmd += ["-ss", "0", "-t", str(duration), "-i", music]
        else:
            # 音乐比视频短：循环补齐
            cmd += ["-stream_loop", "-1", "-t", str(duration), "-i", music]
    else:
        cmd += ["-f", "lavfi", "-t", str(duration), "-i", "anullsrc=r=44100:cl=stereo"]

    # ---- 画面滤镜：缩放裁切到 9:16，再逐句烧字幕 ----
    vf = [f"scale={W}:{H}:force_original_aspect_ratio=increase",
          f"crop={W}:{H}", "setsar=1"]

    # 顶部标题（整段常驻）
    if args.title:
        vf.append(
            "drawtext=fontfile='{}':text='{}':fontsize=46:fontcolor=white:"
            "box=1:boxcolor=black@0.45:boxborderw=14:"
            "x=(w-text_w)/2:y=88".format(FONT, esc_drawtext(args.title))
        )

    # 底部滚动字幕：每句占一段，句间留 0.4s 空档避免挤在一起
    n = len(lines)
    slot = duration / n
    for i, line in enumerate(lines):
        start = i * slot + 0.3
        end = (i + 1) * slot - 0.3
        vf.append(
            "drawtext=fontfile='{}':text='{}':fontsize=52:fontcolor=white:"
            "box=1:boxcolor=black@0.55:boxborderw=16:"
            "x=(w-text_w)/2:y=h-260:"
            "enable='between(t,{:.2f},{:.2f})'".format(
                FONT, esc_drawtext(line), start, end)
        )

    cmd += ["-vf", ",".join(vf)]
    cmd += ["-t", str(duration)]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
            "-pix_fmt", "yuv420p", "-r", str(FPS)]
    if has_audio:
        cmd += ["-c:a", "aac", "-b:a", "128k", "-shortest"]
    else:
        cmd += ["-an"]
    cmd += ["-movflags", "+faststart", args.out]

    run(cmd, timeout=max(300, duration * 12))
    size = os.path.getsize(args.out)
    audio_info = getattr(args, "_audio_info", None)
    if not audio_info and music:
        # 纯用户音乐模式（没走配音/自动配乐）：仍回传来源，便于界面显示
        audio_info = {"ok": True, "narrated": False, "voice": None,
                      "music": "user", "music_file": os.path.basename(music)}
    return {
        "ok": True,
        "out": args.out,
        "duration": duration,
        "size": size,
        "lines": n,
        "images": len(images),
        "music": music or None,
        "font": FONT,
        "audio": audio_info,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", default="", help="逗号分隔的图片路径（动态背景时可为空）")
    ap.add_argument("--lines", required=True, help="竖线分隔的字幕句")
    ap.add_argument("--title", default="", help="顶部标题，可空")
    ap.add_argument("--music", default="", help="音乐文件，可空")
    ap.add_argument("--out", required=True, help="输出 mp4 路径")
    ap.add_argument("--duration", type=int, default=30)
    ap.add_argument("--narrate", action="store_true", help="把字幕用中文语音朗读出来")
    ap.add_argument("--auto-music", action="store_true", help="没选音乐时系统自动创作配乐")
    ap.add_argument("--voice", default="Tingting", help="朗读音色，默认 Tingting")
    ap.add_argument("--mood", default="folk", choices=["folk", "calm"], help="自动配乐风格")
    ap.add_argument("--sound", default="", help="白噪音音效 id，设置后走助眠循环音轨")
    ap.add_argument("--sound-file", default="", help="自定义助眠素材 wav")
    ap.add_argument("--loop", type=float, default=6, help="白噪音循环片段秒数")
    ap.add_argument("--motion", default="",
                    help="动态背景风格：aurora/rain/ocean/forest/ember/night/mist/snow/dawn")
    ap.add_argument("--seed", type=int, default=None)
    args = ap.parse_args()
    try:
        result = build(args)
    except FfmpegBlocked as e:
        # ffmpeg 被沙箱杀掉：自动转系统原生 AVFoundation 合成，用户无感
        try:
            result = compose_by_avfoundation(args, note=f"ffmpeg 被拦截（{e}），已自动改用系统合成")
        except Exception as e2:
            print(json.dumps({"ok": False, "error": str(e2)}, ensure_ascii=False))
            sys.exit(1)
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
