#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
视频配音 + 自动配乐音轨生成器（本地合成，不花积分、不依赖外部音乐）

两件事：
  1) 配音：把每条字幕用 macOS 系统中文语音（say -v Tingting）朗读，按字幕出现时间对齐；
  2) 配乐：没指定音乐时，用五声音阶程序化合成一段古筝/山歌味的循环背景乐 —— 系统自己"创作"，
     不用用户找素材，也没有版权问题。

最后把朗读和音乐混成一条 WAV，交给 video-compose.py 烧进视频。

用法：
  python3 audio-build.py \
    --lines "句1|句2|句3" --duration 30 --out /path/track.wav \
    [--narrate] [--voice Tingting] [--music /path/user.mp3] [--mood folk|calm]

输出 JSON 到 stdout。
"""
import argparse
import json
import math
import os
import random
import subprocess
import sys
import wave

SR = 22050          # 采样率：够用且文件小
SAMPW = 2           # 16bit PCM

# 五声音阶（宫商角徵羽）频率，横跨两个八度，做古筝拨弦用
PENTA = [261.63, 293.66, 329.63, 392.00, 440.00, 523.25, 587.33, 659.25, 783.99, 880.00]


def _run(cmd, timeout=60):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)


def read_wav(path):
    with wave.open(path, 'rb') as w:
        ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        raw = w.readframes(n)
    if sw == 2:
        vals = list(int.from_bytes(raw[i:i + 2], 'little', signed=True) for i in range(0, len(raw), 2))
    else:
        vals = list(raw)
    if ch == 2:
        vals = vals[0::2]   # 取左声道即可
    return vals, sr


def write_wav(path, samples, sr=SR):
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(SAMPW)
        w.setframerate(sr)
        w.writeframes(b''.join(int(max(-32768, min(32767, int(v)))).to_bytes(2, 'little', signed=True) for v in samples))


def decode_to_wav(src, dst):
    """把用户选的 mp3/m4a/aac 解成单声道 22050 WAV。"""
    if src.lower().endswith('.wav'):
        p = _run(['cp', src, dst])
        if p.returncode == 0:
            return True
    p = _run(['afconvert', '-f', 'WAVE', '-d', 'LEI16@%d' % SR, '-c', '1', src, dst])
    if p.returncode == 0 and os.path.exists(dst):
        return True
    # 内置那份 ffmpeg（依赖库已随包重签，不依赖 brew 安装）
    root = (os.environ.get('TT_BUNDLE_ROOT') or '').strip()
    ff = (os.environ.get('FFMPEG_BIN') or '').strip()
    if not ff:
        base = root or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        ff = os.path.join(base, 'bin', 'ffmpeg', 'ffmpeg')
    if not os.path.exists(ff):
        ff = 'ffmpeg'
    p = _run([ff, '-y', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', str(SR), dst])
    return p.returncode == 0 and os.path.exists(dst)


def synth_music(duration, mood='folk', seed=None):
    """程序化创作背景乐：五声音阶拨弦 + 低音铺底，循环到整段时长。"""
    rng = random.Random(seed if seed is not None else 20261212)
    n = int(duration * SR)
    out = [0.0] * n

    # 拨弦音：快速起音 + 指数衰减，叠一点二次谐波像古筝
    def pluck(freq, start_s, length_s, amp=0.5):
        st = int(start_s * SR)
        ln = int(length_s * SR)
        if st >= n or ln <= 0:
            return
        phase = rng.random() * 6.28
        for i in range(ln):
            idx = st + i
            if idx >= n:
                break
            t = i / SR
            env = (1 - math.exp(-t * 120)) * math.exp(-t * 3.2)
            v = math.sin(2 * math.pi * freq * t + phase) + 0.32 * math.sin(2 * math.pi * 2 * freq * t)
            out[idx] += amp * env * v

    if mood == 'calm':
        beat = 0.9
        pattern = [0, 4, 5, 4, 2, 4, 5, 7]
    else:  # folk 山歌/乡土味，轻快一点
        beat = 0.62
        pattern = [0, 2, 4, 5, 4, 2, 1, 4, 5, 7, 5, 4, 2, 1, 0, 2]

    # 主旋律循环
    pos = 0.0
    k = 0
    while pos < duration:
        note = PENTA[pattern[k % len(pattern)]]
        pluck(note, pos, min(beat * 2.2, duration - pos + 0.4), amp=0.28)
        if k % 4 == 0:
            pluck(PENTA[0] / 2, pos, min(beat * 3.5, duration - pos + 0.4), amp=0.16)  # 低音根
        pos += beat
        k += 1

    # 归一化到 0.32 峰值，给朗读留头room
    peak = max(1e-6, max(abs(x) for x in out))
    scale = (0.32 * 32767) / peak
    out = [x * scale for x in out]
    return out


def tts_line(text, voice, out_wav):
    """一条字幕 → 语音 wav（22050 单声道）。返回是否成功。"""
    aiff = out_wav + '.aiff'
    # 清掉标点朗读停顿符，语速稍快，适合短视频
    clean = ''.join(ch for ch in text if ch not in '|').strip()
    p = _run(['say', '-v', voice, '-r', '172', '-o', aiff, clean])
    if p.returncode != 0 or not os.path.exists(aiff):
        return False
    q = _run(['afconvert', '-f', 'WAVE', '-d', 'LEI16@%d' % SR, '-c', '1', aiff, out_wav])
    try:
        os.remove(aiff)
    except OSError:
        pass
    return q.returncode == 0 and os.path.exists(out_wav)


def fit_samples(samples, target_len):
    """线性插值把语音压/拉到目标采样数（保证和字幕时间轴对齐）。"""
    cur = len(samples)
    if cur <= 0 or target_len <= 0:
        return []
    if cur == target_len:
        return samples
    out = []
    for i in range(target_len):
        j = i * cur / target_len
        j0 = int(j)
        j1 = min(cur - 1, j0 + 1)
        frac = j - j0
        out.append(samples[j0] * (1 - frac) + samples[j1] * frac)
    return out


def build(args):
    duration = max(5, min(120, int(args.duration)))
    lines = [x.strip() for x in args.lines.split('|') if x.strip()]
    if not lines:
        lines = [args.title or '图文视频']
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)

    # ---- 音乐轨：用户指定就用，否则系统自己创作 ----
    user_music = (args.music or '').strip()
    music_created = False
    if user_music and os.path.exists(user_music):
        tmp_music = args.out + '.src.wav'
        if decode_to_wav(user_music, tmp_music):
            music, msr = read_wav(tmp_music)
            if msr != SR:
                music = fit_samples(music, int(len(music) * SR / msr))
            music = fit_samples(music, int(duration * SR))
            try:
                os.remove(tmp_music)
            except OSError:
                pass
        else:
            music = synth_music(duration, args.mood)
            music_created = True
    else:
        music = synth_music(duration, args.mood)
        music_created = True

    # ---- 朗读轨：按字幕时间轴对齐 ----
    narr = [0.0] * len(music)
    narrated = 0
    if args.narrate:
        slot = duration / len(lines)
        tmpdir = args.out + '.voice'
        os.makedirs(tmpdir, exist_ok=True)
        for i, line in enumerate(lines):
            vw = os.path.join(tmpdir, 'v%d.wav' % i)
            if not tts_line(line, args.voice, vw):
                continue
            sv, sr = read_wav(vw)
            if sr != SR:
                sv = fit_samples(sv, int(len(sv) * SR / sr))
            start = int((i * slot + 0.25) * SR)
            # 朗读最多占这一格的 90%，超了就加速压进去，保证和字幕同步
            maxlen = int(slot * 0.90 * SR)
            sv = fit_samples(sv, min(len(sv), maxlen))
            for j, val in enumerate(sv):
                idx = start + j
                if idx < len(narr):
                    narr[idx] += val
            narrated += 1
        try:
            import shutil
            shutil.rmtree(tmpdir, ignore_errors=True)
        except Exception:
            pass

    # ---- 混音：朗读在前景，音乐压低并在朗读处再duck一点 ----
    narr_peak = max(1e-6, max(abs(x) for x in narr)) if narrated else 1.0
    nscale = (0.92 * 32767) / narr_peak
    mixed = []
    for i in range(len(music)):
        v = narr[i] * nscale + music[i] * (0.55 if narrated else 1.0)
        mixed.append(v)

    write_wav(args.out, mixed, SR)
    return {
        'ok': True,
        'duration': duration,
        'narrated': narrated,
        'voice': args.voice if args.narrate else None,
        'music': 'auto-created' if music_created else 'user',
        'mood': args.mood,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--lines', required=True)
    ap.add_argument('--title', default='')
    ap.add_argument('--duration', type=int, default=30)
    ap.add_argument('--out', required=True)
    ap.add_argument('--voice', default='Tingting')
    ap.add_argument('--music', default='')
    ap.add_argument('--mood', default='folk', choices=['folk', 'calm'])
    ap.add_argument('--narrate', action='store_true')
    args = ap.parse_args()
    try:
        r = build(args)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps(r, ensure_ascii=False))


if __name__ == '__main__':
    main()
