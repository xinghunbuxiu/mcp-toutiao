#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
助眠环境音「音层库 + 混音器」（纯 Python，无第三方依赖，不花积分）

设计原则：**一个音层 = 一种声音**，不再把「雨+雷」焊死在一起。
这样雷雨夜 = rain + thunder + wind 三层叠，乡村清晨 = birds + rooster + dog + wind，
需要什么堆什么，加素材只加一条 stem。

音层分三类：
  bed       连续底噪（雨/风/海/溪/瀑/火/风扇），可无缝循环
  event     稀疏事件（雷、炸雷、水滴），几秒一次
  creature  生物（鸟/蛐蛐/蝉/蛙/狗/鸡），节奏随机
  noise     纯噪音（white/pink/brown）

每个 stem 可以是：
  proc  程序化合成（默认）
  file  真实素材，放在 ~/.toutiao-ops/sounds/<id>.wav|mp3|m4a|flac|aiff
        用 afconvert 转成 16bit 单声道 wav 再读，所以 mp3 也能直接丢进去。

用法：
  python3 whitenoise.py --list
  python3 whitenoise.py --mix "rain=1.0,thunder=0.6,wind=0.25" --duration 20 --out mix.wav
  python3 whitenoise.py --sound rain --duration 12 --out rain.wav        # 单层兼容写法
  python3 whitenoise.py --mix "rain_real=1.0,birds_real=0.5" --duration 20 --out x.wav

输出 JSON 到 stdout。
"""
import argparse
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
import wave

SR = 22050
HOME = os.path.expanduser("~")
DEFAULT_SOUNDS_DIR = os.path.join(HOME, ".toutiao-ops", "sounds")
AUDIO_EXT = (".wav", ".mp3", ".m4a", ".flac", ".aiff", ".aif", ".ogg")


# ============================ 基础音层 ============================
def gen_white(n, rng):
    return [rng.uniform(-1, 1) for _ in range(n)]


def gen_pink(n, rng):
    """Paul Kellet 的 1/f 近似滤波器"""
    b0 = b1 = b2 = b3 = b4 = b5 = b6 = 0.0
    out = []
    for _ in range(n):
        w = rng.uniform(-1, 1)
        b0 = 0.99886 * b0 + w * 0.0555179
        b1 = 0.99332 * b1 + w * 0.0750759
        b2 = 0.96900 * b2 + w * 0.1538520
        b3 = 0.86650 * b3 + w * 0.3104856
        b4 = 0.55000 * b4 + w * 0.5329522
        b5 = -0.7616 * b5 - w * 0.0168980
        v = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362
        b6 = w * 0.115926
        out.append(v * 0.11)
    return out


def gen_brown(n, rng):
    last = 0.0
    out = []
    for _ in range(n):
        w = rng.uniform(-1, 1)
        last = (last + 0.02 * w) / 1.02
        out.append(last * 3.5)
    return out


def _hiss(n, rng, amp=0.35, tau=0.85):
    """一阶高通噪声：沙沙的底子"""
    base = [rng.uniform(-amp, amp) for _ in range(n)]
    prev = 0.0
    for i in range(n):
        cur = base[i]
        base[i] = cur - prev * tau
        prev = cur
    return base


def _drops(buf, n, rng, per_sec, fmin, fmax, dur=(0.006, 0.02), amp=(0.15, 0.5)):
    """在缓冲区里撒随机衰减正弦，做雨滴/水滴类的瞬态"""
    for _ in range(int(n / SR * per_sec)):
        st = rng.randint(0, max(1, n - 1))
        ln = min(int(SR * rng.uniform(*dur)), n - st)
        a = rng.uniform(*amp)
        f = rng.uniform(fmin, fmax)
        ph = rng.uniform(0, 6.28)
        for j in range(ln):
            env = math.exp(-j / (SR * dur[0] * 2.2))
            buf[st + j] += a * env * math.sin(2 * math.pi * f * j / SR + ph)


def gen_rain(n, rng):
    """中雨：高频嘶嘶 + 稀疏雨滴"""
    base = _hiss(n, rng, 0.35, 0.85)
    _drops(base, n, rng, 90, 900, 2600)
    return base


def gen_rain_heavy(n, rng):
    """大雨：更密的底、更沉的中频，雨滴连成片"""
    base = _hiss(n, rng, 0.5, 0.72)
    # 加一层低通，把"哗"的厚度做出来
    lp = 0.0
    for i in range(n):
        lp = lp * 0.55 + base[i] * 0.45
        base[i] = base[i] * 0.6 + lp * 1.1
    _drops(base, n, rng, 200, 600, 2200, (0.005, 0.03), (0.1, 0.4))
    return base


def gen_ocean(n, rng):
    """海浪：棕噪底 + 慢涌（每 6 秒一次）"""
    brown = gen_brown(n, rng)
    out = []
    phase = rng.uniform(0, 6.28)
    for i in range(n):
        t = i / SR
        env = 0.28 + 0.72 * (0.5 + 0.5 * math.sin(2 * math.pi * t / 6.0 + phase)) ** 2.2
        out.append(brown[i] * env * 1.3)
    return out


def gen_stream(n, rng):
    """溪流：带通噪声 + 气泡"""
    w = gen_white(n, rng)
    out = []
    lp = 0.0
    for i in range(n):
        lp = lp * 0.72 + w[i] * 0.28
        hp = w[i] - lp
        out.append(lp * 1.8 + hp * 0.25)
    for _ in range(int(n / SR * 12)):
        st = rng.randint(0, max(1, n - 1))
        ln = min(rng.randint(60, 220), n - st)
        f0 = rng.uniform(500, 1400)
        for j in range(ln):
            f = f0 * (1 + j / ln * 1.5)
            out[st + j] += 0.12 * math.sin(2 * math.pi * f * j / SR) * math.exp(-j / (SR * 0.02))
    return out


def gen_waterfall(n, rng):
    """瀑布：厚实宽带水声，比溪流更沉"""
    w = gen_white(n, rng)
    out = []
    lp = 0.0
    lp2 = 0.0
    for i in range(n):
        lp = lp * 0.62 + w[i] * 0.38
        lp2 = lp2 * 0.86 + w[i] * 0.14
        out.append(lp * 1.5 + lp2 * 0.7)
    return out


def gen_fire(n, rng):
    """篝火：低频底 + 随机爆裂"""
    brown = gen_brown(n, rng)
    out = [b * 0.5 for b in brown]
    for _ in range(int(n / SR * 35)):
        st = rng.randint(0, max(1, n - 1))
        ln = min(rng.randint(20, 90), n - st)
        amp = rng.uniform(0.3, 0.95)
        for j in range(ln):
            out[st + j] += amp * rng.uniform(-1, 1) * math.exp(-j / (SR * 0.004))
    return out


def gen_wind(n, rng):
    pink = gen_pink(n, rng)
    out = []
    ph = rng.uniform(0, 6.28)
    for i in range(n):
        t = i / SR
        env = 0.35 + 0.65 * (0.5 + 0.5 * math.sin(2 * math.pi * t / 8.0 + ph))
        out.append(pink[i] * env * 2.2)
    return out


def gen_wind_gust(n, rng):
    """阵风：一阵一阵扑过来，比 wind 更"高"，适合做树林风"""
    pink = gen_pink(n, rng)
    out = []
    ph = rng.uniform(0, 6.28)
    ph2 = rng.uniform(0, 6.28)
    for i in range(n):
        t = i / SR
        g = (0.5 + 0.5 * math.sin(2 * math.pi * t / 5.5 + ph)) ** 3
        g2 = 0.5 + 0.5 * math.sin(2 * math.pi * t / 11.0 + ph2)
        out.append(pink[i] * (0.25 + 1.5 * g * g2))
    return out


def gen_fan(n, rng):
    brown = gen_brown(n, rng)
    out = []
    for i in range(n):
        t = i / SR
        beat = 1 + 0.12 * math.sin(2 * math.pi * 22 * t)
        out.append(brown[i] * 1.6 * beat)
    return out


def gen_hum(n, rng):
    """空调/电器低频嗡鸣"""
    out = []
    pink = gen_pink(n, rng)
    for i in range(n):
        t = i / SR
        v = (0.22 * math.sin(2 * math.pi * 50 * t)
             + 0.12 * math.sin(2 * math.pi * 100 * t + 0.7)
             + 0.06 * math.sin(2 * math.pi * 150 * t + 1.9))
        out.append(v + pink[i] * 0.5)
    return out


def gen_train(n, rng):
    """火车：低频轰鸣 + 轨缝双击 + 车厢风噪"""
    brown = gen_brown(n, rng)
    out = [b * 1.4 for b in brown]
    period = int(SR * 1.15)
    for st0 in range(0, n, period):
        for p in range(2):
            st = st0 + int(p * SR * 0.16)
            ln = min(int(SR * 0.05), n - st)
            for j in range(max(0, ln)):
                out[st + j] += 0.30 * math.exp(-j / (SR * 0.012)) * rng.uniform(-1, 1)
    w = gen_white(n, rng)
    lp = 0.0
    for i in range(n):
        lp = lp * 0.90 + w[i] * 0.10
        out[i] += lp * 0.5
    return out


# ---------- 事件层：稀疏，几秒一次 ----------
def gen_thunder(n, rng):
    """远雷：只有低频滚动的闷雷，不带雨（雨是独立音层）"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    rolls = max(1, int(n / SR / 7))
    for r in range(rolls):
        st = int(n / rolls * r) + rng.randint(0, max(1, int(SR * 0.8)))
        ln = min(int(SR * rng.uniform(3.0, 5.0)), n - st)
        if ln <= 0:
            continue
        amp = rng.uniform(0.6, 0.95)
        f0 = rng.uniform(34, 52)
        for j in range(ln):
            tt = j / ln
            env = (math.sin(math.pi * tt) ** 1.5) * amp
            # 低频嗡 + 噪声云，做出"轰"的质感
            v = (math.sin(2 * math.pi * (f0 + 16 * tt) * j / SR)
                 + 0.6 * math.sin(2 * math.pi * (f0 * 2.1) * j / SR + 1.1))
            out[st + j] += env * 0.5 * v + env * 0.35 * rng.uniform(-1, 1)
    return out


def gen_thunder_crack(n, rng):
    """炸雷：近处一声脆裂 + 长尾滚雷"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    st = rng.randint(int(SR * 0.5), max(int(SR * 0.6), int(n * 0.45)))
    # 脆裂：极短宽带脉冲
    ln = min(int(SR * 0.35), n - st)
    for j in range(max(0, ln)):
        env = math.exp(-j / (SR * 0.045))
        out[st + j] += 0.9 * env * rng.uniform(-1, 1)
    # 尾巴：2-4 秒衰减滚雷
    tl = min(int(SR * rng.uniform(2.5, 4.0)), n - st)
    for j in range(max(0, tl)):
        tt = j / tl
        env = (1.0 - tt) ** 2.2
        out[st + j] += env * 0.55 * math.sin(2 * math.pi * (38 + 30 * tt) * j / SR)
        out[st + j] += env * 0.30 * rng.uniform(-1, 1)
    return out


def gen_water_drip(n, rng):
    """水滴：几颗落在石头上的"叮"，带一点回响"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    for _ in range(max(2, int(n / SR / 2))):
        st = rng.randint(0, max(1, n - int(SR * 0.6)))
        f0 = rng.uniform(900, 1700)
        ln = int(SR * 0.09)
        for j in range(min(ln, n - st)):
            tt = j / ln
            env = math.exp(-j / (SR * 0.018))
            out[st + j] += 0.35 * env * math.sin(2 * math.pi * f0 * (1 + tt * 0.9) * j / SR)
    return out


# ---------- 生物层 ----------
def gen_birds(n, rng):
    """鸟鸣：只有鸟叫，不带底噪（底噪交给 wind/stream 层）"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    calls = max(3, int(n / SR / 1.6))
    for _ in range(calls):
        st = rng.randint(0, max(1, n - int(SR * 1.2)))
        notes = rng.randint(2, 6)
        base_f = rng.uniform(1900, 4200)
        for k in range(notes):
            ps = st + int(k * SR * rng.uniform(0.06, 0.14))
            ln = min(int(SR * rng.uniform(0.05, 0.13)), n - ps)
            if ln <= 0:
                continue
            f0 = base_f * rng.uniform(0.85, 1.15)
            f1 = f0 * rng.uniform(0.75, 1.6)
            for j in range(ln):
                tt = j / ln
                f = f0 + (f1 - f0) * tt
                env = math.sin(math.pi * tt) ** 1.3
                out[ps + j] += 0.16 * env * math.sin(2 * math.pi * f * j / SR)
    return out


def gen_crickets(n, rng):
    """蛐蛐：4kHz 短颤音串，1.1 秒一次"""
    out = [rng.uniform(-0.006, 0.006) for _ in range(n)]
    period = int(SR * 1.1)
    for st0 in range(0, n, period):
        st = st0 + rng.randint(0, int(SR * 0.3))
        for p in range(rng.randint(3, 6)):
            ps = st + int(p * SR * 0.045)
            ln = int(SR * 0.018)
            f = rng.uniform(3800, 4600)
            for j in range(ln):
                k = ps + j
                if k >= n:
                    break
                env = math.sin(math.pi * j / ln)
                out[k] += 0.22 * env * math.sin(2 * math.pi * f * j / SR)
    return out


def gen_cicada(n, rng):
    """蝉：连续的高频带噪 + 快颤，缓慢起伏"""
    w = gen_white(n, rng)
    out = []
    lp = 0.0
    ph = rng.uniform(0, 6.28)
    for i in range(n):
        # 一阶高通做出"嘶——"的薄亮感
        lp = lp * 0.55 + w[i] * 0.45
        hp = w[i] - lp
        t = i / SR
        trem = 0.55 + 0.45 * math.sin(2 * math.pi * 62 * t)
        swell = 0.35 + 0.65 * (0.5 + 0.5 * math.sin(2 * math.pi * t / 9.0 + ph))
        out.append(hp * 0.5 * trem * swell)
    return out


def gen_frogs(n, rng):
    """蛙鸣：几只错开的"呱"，短促、间隔不等"""
    out = [rng.uniform(-0.005, 0.005) for _ in range(n)]
    voices = 3
    for v in range(voices):
        period = rng.uniform(1.2, 2.4)
        f0 = rng.uniform(220, 420)
        cursor = rng.uniform(0, period)
        while cursor < n / SR:
            st = int(cursor * SR)
            ln = min(int(SR * rng.uniform(0.10, 0.22)), n - st)
            amp = rng.uniform(0.14, 0.3)
            for j in range(max(0, ln)):
                tt = j / ln
                env = math.sin(math.pi * tt) ** 0.8
                # 呱：带 2 次谐波的短音，音高略降
                f = f0 * (1.0 - 0.12 * tt)
                out[st + j] += (amp * env *
                                (math.sin(2 * math.pi * f * j / SR)
                                 + 0.4 * math.sin(2 * math.pi * f * 2 * j / SR)))
            cursor += period * rng.uniform(0.8, 1.35)
    return out


def gen_dog(n, rng):
    """远处狗叫：几声闷闷的"汪"，做了低通和拖尾，像隔着院子传过来"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    barks = max(2, int(n / SR / 4))
    for b in range(barks):
        cluster_st = rng.randint(0, max(1, n - int(SR * 1.5)))
        for k in range(rng.randint(1, 3)):
            st = cluster_st + int(k * SR * rng.uniform(0.28, 0.42))
            ln = min(int(SR * 0.22), n - st)
            if ln <= 0:
                continue
            f0 = rng.uniform(300, 520)
            for j in range(ln):
                tt = j / ln
                env = math.sin(math.pi * tt) ** 0.7
                f = f0 * (1.0 - 0.25 * tt)
                v = (math.sin(2 * math.pi * f * j / SR)
                     + 0.55 * math.sin(2 * math.pi * f * 1.9 * j / SR)
                     + 0.3 * math.sin(2 * math.pi * f * 3.1 * j / SR))
                # 噪声成分做"哑"的粗糙感
                v += 0.25 * rng.uniform(-1, 1)
                out[st + j] += 0.22 * env * v
    # 远处感：一阶低通 + 短延迟混响
    lp = 0.0
    for i in range(n):
        lp = lp * 0.72 + out[i] * 0.28
        out[i] = lp
    d = int(SR * 0.09)
    for i in range(n - 1, d, -1):
        out[i] += out[i - d] * 0.22
    return out


def gen_rooster(n, rng):
    """鸡鸣：清晨一声"喔喔喔"——低起、拉高、再收尾"""
    out = [rng.uniform(-0.004, 0.004) for _ in range(n)]
    st = rng.randint(int(SR * 0.4), max(int(SR * 0.5), int(n * 0.5)))
    segs = [(0.30, 380, 520, 0.5), (0.34, 560, 760, 1.0), (0.28, 700, 620, 0.8), (0.22, 600, 380, 0.35)]
    cursor = st
    for dur, f0, f1, amp in segs:
        ln = min(int(SR * dur * rng.uniform(0.9, 1.1)), n - cursor)
        if ln <= 0:
            break
        for j in range(ln):
            tt = j / ln
            f = f0 + (f1 - f0) * tt
            # 公鸡的粗糙感来自强谐波 + 慢颤音
            vib = 1.0 + 0.02 * math.sin(2 * math.pi * 7 * j / SR)
            v = (math.sin(2 * math.pi * f * vib * j / SR)
                 + 0.6 * math.sin(2 * math.pi * f * 2 * vib * j / SR)
                 + 0.35 * math.sin(2 * math.pi * f * 3 * vib * j / SR))
            env = math.sin(math.pi * min(1.0, tt * 1.1)) ** 0.6
            out[cursor + j] += 0.16 * amp * env * v
        cursor += ln
    lp = 0.0
    for i in range(n):
        lp = lp * 0.80 + out[i] * 0.20
        out[i] = lp
    return out


STEMS = {
    # noise
    "white": gen_white, "pink": gen_pink, "brown": gen_brown,
    # bed
    "rain": gen_rain, "rain_heavy": gen_rain_heavy, "stream": gen_stream,
    "waterfall": gen_waterfall, "ocean": gen_ocean, "wind": gen_wind,
    "wind_gust": gen_wind_gust, "fire": gen_fire, "fan": gen_fan,
    "hum": gen_hum, "train": gen_train,
    # event
    "thunder": gen_thunder, "thunder_crack": gen_thunder_crack, "water_drip": gen_water_drip,
    # creature
    "birds": gen_birds, "crickets": gen_crickets, "cicada": gen_cicada,
    "frogs": gen_frogs, "dog": gen_dog, "rooster": gen_rooster,
}

STEM_META = {
    "white": ("纯白噪音", "noise", 6), "pink": ("粉红噪音", "noise", 6), "brown": ("棕噪音", "noise", 6),
    "rain": ("雨声", "bed", 8), "rain_heavy": ("大雨", "bed", 8), "stream": ("溪流", "bed", 8),
    "waterfall": ("瀑布", "bed", 8), "ocean": ("海浪", "bed", 12), "wind": ("风声", "bed", 10),
    "wind_gust": ("阵风", "bed", 10), "fire": ("篝火", "bed", 8), "fan": ("风扇", "bed", 6),
    "hum": ("空调嗡鸣", "bed", 6), "train": ("火车行进", "bed", 8),
    "thunder": ("雷声（远）", "event", 14), "thunder_crack": ("炸雷", "event", 16),
    "water_drip": ("水滴", "event", 10),
    "birds": ("鸟鸣", "creature", 12), "crickets": ("蛐蛐", "creature", 10),
    "cicada": ("蝉鸣", "creature", 12), "frogs": ("蛙鸣", "creature", 12),
    "dog": ("远处狗叫", "creature", 16), "rooster": ("鸡鸣", "creature", 20),
}


# ============================ 混音 ============================
def make_seamless(raw, fade_sec=0.4):
    """首尾无缝：用尾部 fade 段交叉淡化到头部"""
    L = len(raw)
    fade = min(int(fade_sec * SR), L // 4)
    if fade <= 0:
        return raw
    ext = raw + raw[:fade]
    loop = ext[:L]
    for i in range(fade):
        t = i / fade
        loop[i] = ext[L + i] * (1 - t) + ext[i] * t
    return loop


def write_wav(path, samples):
    with wave.open(path, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b''.join(
            int(max(-32768, min(32767, int(v * 32767)))).to_bytes(2, 'little', signed=True)
            for v in samples
        ))


def _resample(vals, sr):
    if sr == SR or sr <= 0:
        return vals
    n_out = int(len(vals) * SR / sr)
    return [vals[min(len(vals) - 1, int(i * sr / SR))] for i in range(n_out)]


def _to_wav(path):
    """把任意音频转成 22050Hz 单声道 16bit wav（macOS afconvert，退化到 ffmpeg）"""
    tmp = tempfile.mktemp(suffix=".wav")
    for cmd in (
        ["afconvert", "-f", "WAVE", "-d", "LEI16@%d" % SR, "-c", "1", path, tmp],
        [os.environ.get("FFMPEG_BIN") or "/opt/homebrew/bin/ffmpeg",
         "-v", "error", "-y", "-i", path, "-ac", "1", "-ar", str(SR), "-c:a", "pcm_s16le", tmp],
    ):
        if not shutil.which(cmd[0]):
            continue
        try:
            p = subprocess.run(cmd, capture_output=True, timeout=180)
            if p.returncode == 0 and os.path.exists(tmp) and os.path.getsize(tmp) > 1000:
                return tmp
        except Exception:
            pass
    return ""


def _find_file_stem(sid, sounds_dir):
    base = os.path.join(sounds_dir, sid)
    for ext in AUDIO_EXT:
        if os.path.exists(base + ext):
            return base + ext
    return ""


def load_file_stem(path, window_sec):
    """读真实素材，取够 window 秒；不够就循环补齐"""
    wav = _to_wav(path)
    if not wav:
        raise RuntimeError("读不了素材：%s" % os.path.basename(path))
    try:
        with wave.open(wav, "rb") as w:
            ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            data = w.readframes(n)
        if sw != 2:
            raise RuntimeError("素材位深不支持：%s" % os.path.basename(path))
        vals = [int.from_bytes(data[i:i + 2], "little", signed=True) / 32768.0
                for i in range(0, len(data) - 1, 2)]
        if ch == 2:
            vals = vals[0::2]
        vals = _resample(vals, sr)
    finally:
        try:
            os.remove(wav)
        except Exception:
            pass
    total = int(window_sec * SR)
    if not vals:
        raise RuntimeError("素材是空的：%s" % os.path.basename(path))
    return [vals[i % len(vals)] for i in range(total)]


def _stable_seed(sid, base):
    h = 0
    for ch in sid:
        h = (h * 131 + ord(ch)) % 1_000_003
    return base + h


def render_stem(sid, window_sec, base_seed, sounds_dir, forced=""):
    """渲一个音层的 window 秒采样（peak 归一到 1.0，增益才可控）"""
    n = max(int(window_sec * SR), SR)
    fp = forced if (forced and os.path.exists(forced)) else _find_file_stem(sid, sounds_dir)
    if fp:
        raw = load_file_stem(fp, window_sec)
        kind = "file"
    else:
        gen = STEMS.get(sid)
        if not gen:
            raise RuntimeError("未知音层：%s（也没有找到素材文件）" % sid)
        rng = random.Random(_stable_seed(sid, base_seed))
        raw = gen(n, rng)
        kind = "proc"
    raw = make_seamless(raw, 0.4)
    raw = raw[:n] + [0.0] * max(0, n - len(raw))
    peak = max(1e-6, max(abs(v) for v in raw))
    return [v / peak for v in raw], kind


def parse_mix(spec, default_gain=0.8):
    """'rain=1.0,thunder=0.6,wind' → [(id, gain), ...]"""
    out = []
    for part in (spec or "").replace(";", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if "=" in part:
            sid, g = part.split("=", 1)
            sid = sid.strip()
            try:
                gain = max(0.0, min(2.0, float(g)))
            except ValueError:
                gain = default_gain
        else:
            sid, gain = part, default_gain
        if sid:
            out.append((sid, gain))
    return out


def build_mix(mix, duration, seed, fade_in, fade_out, sounds_dir, window=0, forced=""):
    duration = max(3, min(120, int(duration)))
    if not mix:
        raise RuntimeError("没有指定任何音层")
    # 窗口：给事件层留出完整一轮（雷 14s、鸡 20s），否则会被切掉
    need = max([STEM_META.get(s, ("", "", 8))[2] for s, _ in mix] + [12])
    window = int(window) if window else int(min(24, max(need, 15)))
    window = max(6, min(30, window))

    layers, kinds = [], {}
    for sid, gain in mix:
        data, kind = render_stem(sid, window, seed, sounds_dir,
                                 forced if len(mix) == 1 else "")
        layers.append((data, gain, sid))
        kinds[sid] = kind

    total = len(layers[0][0])
    acc = [0.0] * total
    for data, gain, _sid in layers:
        for i in range(total):
            acc[i] += data[i] * gain

    # 软限幅：多层叠加不削波，也不会把整体压扁
    acc = [math.tanh(v * 0.85) for v in acc]
    peak = max(1e-6, max(abs(v) for v in acc))
    scale = 0.90 / peak
    acc = [v * scale for v in acc]

    # 整段首尾淡入淡出（成片长度，供 ffmpeg 循环用）
    total_out = int(duration * SR)
    out = [acc[i % total] for i in range(total_out)]
    fi = min(int(fade_in * SR), total_out // 4)
    fo = min(int(fade_out * SR), total_out // 4)
    for i in range(fi):
        out[i] *= i / fi
    for i in range(total_out - 1, total_out - fo - 1, -1):
        out[i] *= (total_out - 1 - i) / fo

    return out, {
        "window": window,
        "stems": [{"id": sid, "gain": round(g, 2), "kind": kinds.get(sid, "proc"),
                   "name": (STEM_META.get(sid) or ("",))[0]} for sid, g in mix],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--mix", default="", help="多音层：rain=1.0,thunder=0.6,wind=0.25")
    ap.add_argument("--sound", default="", help="单音层（兼容旧调用）")
    ap.add_argument("--file", default="", help="单音层模式下指定素材文件")
    ap.add_argument("--duration", type=int, default=30)
    ap.add_argument("--loop", type=float, default=0, help="手工指定渲染窗口秒数")
    ap.add_argument("--window", type=int, default=0)
    ap.add_argument("--out", default="")
    ap.add_argument("--sounds-dir", default=DEFAULT_SOUNDS_DIR)
    ap.add_argument("--seed", type=int, default=None)
    # 默认不做淡入淡出：这段 wav 通常会被 ffmpeg 循环铺满整片，
    # 两头一淡就会每循环一次"喘一口气"。接缝靠 make_seamless 交叉淡化解决，
    # 成片的首尾淡入交给最终视频/音频那一步。
    ap.add_argument("--fade-in", type=float, default=0.0)
    ap.add_argument("--fade-out", type=float, default=0.0)
    args = ap.parse_args()

    if args.list:
        stems = []
        for sid, (name, cls, loop) in STEM_META.items():
            stems.append({"id": sid, "name": name, "class": cls, "loop": loop, "kind": "proc"})
        print(json.dumps({"ok": True, "sounds": stems}, ensure_ascii=False))
        return

    if not args.out:
        print(json.dumps({"ok": False, "error": "缺少 --out"}, ensure_ascii=False))
        sys.exit(1)

    seed = args.seed if args.seed is not None else 20261212
    mix = parse_mix(args.mix)
    if not mix and args.sound:
        mix = [(args.sound, 1.0)]
    if not mix:
        print(json.dumps({"ok": False, "error": "缺少 --mix 或 --sound"}, ensure_ascii=False))
        sys.exit(1)

    try:
        window = args.window or int(args.loop or 0)
        out, info = build_mix(mix, args.duration, seed, args.fade_in, args.fade_out,
                              args.sounds_dir, window, forced=args.file)
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        write_wav(args.out, out)
        r = {"ok": True, "duration": max(3, min(120, int(args.duration))),
             "loopSec": info["window"], "stems": info["stems"],
             "name": " + ".join(s["name"] or s["id"] for s in info["stems"])}
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    print(json.dumps(r, ensure_ascii=False))


if __name__ == "__main__":
    main()
