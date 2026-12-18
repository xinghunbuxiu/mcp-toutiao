// 运行期合成器：只有 Node + ffmpeg，没有任何 Swift / Python 依赖。
//
// 输入是 assets/baked/ 里的独立素材文件，输出成片：
//   底景 scene_<id>.mp4  +  元素 el_<id>.mov(qtrle+alpha)  → overlay
//   音层 snd_<id>.wav    → 各自 volume 后 amix
//
// 分三步，因为长视频不能每次重编码：
//   1) 合成 12s 视频母版（底景 + 元素 overlay），只编一次
//   2) 按目标时长混出整段音轨（纯音频，很快）
//   3) 母版 -stream_loop -1 + -c:v copy 铺到目标时长，再挂上音轨
//
// 第 3 步是 copy，20 分钟的片子也只多花几秒。

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolve as resolveMedia } from './media.mjs';

const FPS = 24;
const MASTER_SEC = 12;

export function bakedDir(root) {
  return path.join(root, 'assets', 'baked');
}

export function loadIndex(root) {
  const dir = bakedDir(root);
  // index.json 与每个素材文件都可能是「随包」或「从素材源同步到本机缓存」的，
  // 所以一律经 media.resolve 解析，不能直接拼 dir。
  const f = resolveMedia('assets/baked/index.json', root) || path.join(dir, 'index.json');
  if (!fs.existsSync(f)) return null;
  let idx;
  try { idx = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
  // 索引里存的是文件名，不是绝对路径。
  // 打包后素材被放进 App 资源目录、或同步到用户缓存，绝对路径一律失效，必须在这里重新解析。
  for (const key of ['scenes', 'elements', 'sounds']) {
    for (const item of idx[key] || []) {
      const base = item.file ? path.basename(item.file) : '';
      const found = base ? resolveMedia(`assets/baked/${base}`, root) : null;
      item.path = found || (base ? path.join(dir, base) : '');
      item.exists = !!found;
      delete item.file;
    }
  }
  return idx;
}

function run(bin, argv, timeoutMs = 900000) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, timeoutMs);
    c.stdout.on('data', d => (out += d));
    c.stderr.on('data', d => (err += d));
    c.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, out, err, ms: Date.now() - t0 });
    });
    c.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: e.message, ms: 0 }); });
  });
}

function qt(s) { return String(s).replace(/'/g, "'\\''"); }

/**
 * @param {object} o
 * @param {string} o.root      项目根
 * @param {string} o.ffmpeg    ffmpeg 可执行路径
 * @param {string} o.scene     底景 id
 * @param {Array}  o.elements  [{id, level}] 元素，level 0~1
 * @param {Array}  o.sounds    [{id, gain}]  音层，gain 0~2
 * @param {number} o.duration  目标秒数
 * @param {string} o.out       输出 mp4
 * @param {number} [o.bitrate] 视频码率
 */
export async function assemble(o) {
  const index = loadIndex(o.root);
  if (!index) throw new Error('素材没烘焙：先跑 node tools/bake.mjs');

  const scenes = new Map(index.scenes.map(s => [s.id, s]));
  const elements = new Map(index.elements.map(s => [s.id, s]));
  const sounds = new Map(index.sounds.map(s => [s.id, s]));

  const scene = scenes.get(o.scene);
  if (!scene) throw new Error(`没有底景素材：${o.scene}`);
  if (!scene.exists) throw new Error(`底景素材文件缺失：${scene.path}`);

  const els = (o.elements || [])
    .map(e => ({ ...e, meta: elements.get(e.id) }))
    .filter(e => e.meta && e.meta.exists && e.level > 0.01);
  const snds = (o.sounds || [])
    .map(s => ({ ...s, meta: sounds.get(s.id) }))
    .filter(s => s.meta && s.meta.exists && s.gain > 0.01);

  const duration = Math.max(5, Math.min(1800, Math.round(o.duration)));
  const bitrate = o.bitrate || (duration <= 180 ? 2_000_000 : duration <= 600 ? 1_200_000 : 800_000);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asm-'));
  const master = path.join(tmp, 'master.mp4');
  const audio = path.join(tmp, 'audio.wav');

  try {
    // ---- 1) 12s 视频母版：底景 + 元素 ----
    // 元素按烘焙时定的 blend 分两路：
    //   screen  —— 发光类，叠在底景上"加光"，黑部分不影响底景
    //   overlay —— 剪影类，靠 alpha 挡住底景
    //
    // 注意：screen 必须在 RGB 平面做。直接在 yuv420p 上 blend 会把 U/V 也
    // 当亮度混，画面会翻成紫色。所以统一走 gbrp，最后再转回 yuv420p。
    const vIn = ['-stream_loop', '-1', '-i', scene.path];
    for (const e of els) vIn.push('-stream_loop', '-1', '-i', e.meta.path);

    const filters = ['[0:v]format=gbrp[base]'];
    let cur = 'base';
    els.forEach((e, i) => {
      const inIdx = i + 1;
      const lv = Math.max(0, Math.min(1, e.level));
      if (e.meta.blend === 'screen') {
        // all_opacity 直接给"光"的强度，黑底 + screen 天然等于加光
        filters.push(`[${inIdx}:v]format=gbrp[g${i}]`);
        filters.push(`[${cur}][g${i}]blend=all_mode=screen:all_opacity=${lv.toFixed(3)}[v${i}]`);
      } else {
        filters.push(`[${inIdx}:v]format=rgba,colorchannelmixer=aa=${lv.toFixed(3)}[e${i}]`);
        filters.push(`[${cur}][e${i}]overlay=0:0:format=auto[v${i}]`);
      }
      cur = `v${i}`;
    });
    filters.push(`[${cur}]format=yuv420p[vout]`);

    const vArgs = [
      '-v', 'error', '-y', ...vIn,
      '-filter_complex', filters.join(';'),
      '-map', '[vout]', '-t', String(MASTER_SEC), '-r', String(FPS),
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', String(bitrate),
      '-pix_fmt', 'yuv420p', master,
    ];
    const r1 = await run(o.ffmpeg, vArgs);
    if (!r1.ok) throw new Error('合成母版失败：' + (r1.err.trim().split('\n').pop() || 'ffmpeg ' + r1.code));

    // ---- 2) 整段音轨：各音层独立循环 + 增益 + amix ----
    if (snds.length) {
      const aIn = [];
      for (const s of snds) aIn.push('-stream_loop', '-1', '-i', s.meta.path);
      const af = [];
      snds.forEach((s, i) => {
        af.push(`[${i}:a]volume=${Math.min(2, s.gain).toFixed(2)}[a${i}]`);
      });
      af.push(`${snds.map((_, i) => `[a${i}]`).join('')}amix=inputs=${snds.length}:normalize=0:dropout_transition=0[aout]`);
      const aArgs = [
        '-v', 'error', '-y', ...aIn,
        '-filter_complex', af.join(';'),
        '-map', '[aout]', '-t', String(duration),
        '-ar', '44100', '-ac', '1', '-c:a', 'pcm_s16le', audio,
      ];
      const r2 = await run(o.ffmpeg, aArgs);
      if (!r2.ok) throw new Error('混音失败：' + (r2.err.trim().split('\n').pop() || 'ffmpeg ' + r2.code));
    }

    // ---- 3) 母版循环铺满 + 挂音轨（视频 copy，几乎不耗时）----
    const outArgs = ['-v', 'error', '-y', '-stream_loop', '-1', '-i', master];
    if (snds.length) outArgs.push('-i', audio);
    outArgs.push('-map', '0:v');
    if (snds.length) outArgs.push('-map', '1:a');
    outArgs.push('-t', String(duration), '-c:v', 'copy');
    if (snds.length) outArgs.push('-c:a', 'aac', '-b:a', '160k', '-shortest');
    outArgs.push(o.out);

    const r3 = await run(o.ffmpeg, outArgs);
    if (!r3.ok) throw new Error('封装失败：' + (r3.err.trim().split('\n').pop() || 'ffmpeg ' + r3.code));

    const size = fs.statSync(o.out).size;
    return {
      ok: true, out: o.out, duration, size, engine: 'ffmpeg-assets',
      scene: o.scene, elements: els.map(e => e.id), sounds: snds.map(s => s.id),
      elapsedMs: r1.ms + r3.ms,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
