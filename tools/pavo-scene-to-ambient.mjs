#!/usr/bin/env node
/**
 * Pavo 真实场景 → 助眠长视频（本地合成，不花积分、无版权）
 * 把 Pavo 出的 4-5 秒真实画面循环铺满 3 分钟，叠本地环境音轨。
 * 视频源只取画面、丢弃其自带音轨；声音来自 assets/baked/snd_<id>.wav（12s 无缝循环）。
 *
 * 采用项目 assemble.mjs 验证过的三步法（避开 ffmpeg 9.0.2 滤镜 bug）：
 *   1) 母版：源视频循环裁成 12s、缩放/裁切到 720x1280，只编码一次
 *   2) 音轨：本地音效循环铺满目标时长
 *   3) 母版 -c:v copy 循环铺满，挂音轨（几乎不耗时）
 *
 * 用法：
 *   node tools/pavo-scene-to-ambient.mjs <pavo.mp4> <out.mp4> [秒数=180] [音效id=ocean]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from '../lib/ffmpeg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = resolveFfmpeg(ROOT);
const MASTER_SEC = 12;

const src = process.argv[2];
const out = process.argv[3];
const duration = Number(process.argv[4]) || 180;
const sound = process.argv[5] || 'ocean';

const fail = (error) => { console.log(JSON.stringify({ ok: false, error })); process.exit(1); };
if (!src || !out) fail('用法: node tools/pavo-scene-to-ambient.mjs <pavo.mp4> <out.mp4> [秒数] [音效id]');
if (!fs.existsSync(src)) fail('源视频不存在: ' + src);
const audio = path.join(ROOT, 'assets', 'baked', `snd_${sound}.wav`);
if (!fs.existsSync(audio)) fail('音效不存在: ' + audio);

const run = (args) => new Promise((resolve) => {
  const p = spawn(FFMPEG, ['-hide_banner', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d.toString(); });
  p.on('close', (code) => resolve({ code, err }));
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ttamb-'));
const master = path.join(tmp, 'master.mp4');

try {
  // 1) 母版：源循环 → 缩放裁切竖屏 → 12s，编码一次
  const r1 = await run([
    '-y', '-stream_loop', '-1', '-i', src,
    '-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=24',
    '-map', '0:v:0', '-an', '-t', String(MASTER_SEC),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', master,
  ]);
  if (r1.code !== 0 || !fs.existsSync(master)) fail('母版合成失败: ' + r1.err.trim().split('\n').pop());

  // 2) 最终：母版循环铺满 + 音轨循环，视频 copy
  const r2 = await run([
    '-y', '-stream_loop', '-1', '-i', master,
    '-stream_loop', '-1', '-i', audio,
    '-map', '0:v:0', '-map', '1:a:0', '-t', String(duration),
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', out,
  ]);
  if (r2.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 100000) {
    fail('最终合成失败: ' + r2.err.trim().split('\n').pop());
  }
  console.log(JSON.stringify({
    ok: true, out, size: fs.statSync(out).size,
    duration, sound, src, ffmpeg: FFMPEG,
  }));
} catch (e) {
  fail(String(e.message || e).slice(0, 300));
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
