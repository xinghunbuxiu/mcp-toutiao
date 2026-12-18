#!/usr/bin/env node
/**
 * Pavo 音画同步样板 → 长视频（无缝循环，保留原生音轨）
 *
 * 旧工具 pavo-scene-to-ambient.mjs 丢掉 Pavo 自带音轨、改叠本地程序化音效（失真实感）；
 * 本工具把样板「画面+原生同步音轨」整体循环，音画永远锁在一起——
 * 闪电画面自带雷声、下雨画面自带雨声，无需人工配音效。
 *
 * 【无缝衔接】直接硬切会把 4s 尾巴跳回第一帧。做法：
 *   两段同源视频首尾相接，在接缝处用 xfade 交叉淡化 FADE 秒、音轨用 acrossfade，
 *   再裁出一个完整周期，使循环体的尾与头已经过渡好，循环点不再跳帧。
 *
 * 用法：
 *   node tools/sample-loop.mjs <sampleId|样板mp4路径> <out.mp4> [秒数=180] [fade=0.6]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFfmpeg } from '../lib/ffmpeg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = resolveFfmpeg(ROOT);
const LIB = path.join(ROOT, 'assets', 'pavo-library');

const arg1 = process.argv[2];
const out = process.argv[3];
const duration = Number(process.argv[4]) || 180;
const FADE = Math.max(0.2, Math.min(1.5, Number(process.argv[5]) || 0.6));
const fail = (error) => { console.log(JSON.stringify({ ok: false, error })); process.exit(1); };
if (!arg1 || !out) fail('用法: node tools/sample-loop.mjs <sampleId|样板mp4路径> <out.mp4> [秒数] [fade秒数]');

// 解析样板路径：优先按 manifest 里的 id 找，否则当作路径
let src = arg1;
const manifestPath = path.join(LIB, 'manifest.json');
if (fs.existsSync(manifestPath)) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const hit = (manifest.samples || []).find((s) => s.id === arg1);
  if (hit) {
    if (hit.status !== 'ready') fail(`样板 ${arg1} 状态为 ${hit.status}，不可用于合成`);
    src = path.isAbsolute(hit.file) ? hit.file : path.join(ROOT, hit.file);
  }
}
if (!fs.existsSync(src)) fail('样板文件不存在: ' + src);

const run = (args) => new Promise((resolve) => {
  const p = spawn(FFMPEG, ['-hide_banner', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d.toString(); });
  p.on('close', (code) => resolve({ code, err }));
});

// 读源时长（mvhd）
function probeDuration(f) {
  const d = fs.readFileSync(f);
  const i = d.indexOf(Buffer.from('mvhd'));
  if (i < 0) return 0;
  const ver = d[i + 4];
  // mvhd box: [i+8 creation][i+12 modification][i+16 timescale][i+20 duration] (v0)
  if (ver === 0) return d.readUInt32BE(i + 20) / d.readUInt32BE(i + 16);
  // v1: [i+8 creation 8B][i+16 modification 8B][i+24 timescale 4B][i+28 duration 8B]
  return Number(d.readBigUInt64BE(i + 28)) / Number(d.readUInt32BE(i + 24));
}
const srcDur = probeDuration(src);
if (srcDur < FADE * 2 + 0.5) fail(`源太短(${srcDur.toFixed(2)}s)，无法做 ${FADE}s 交叉淡化`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ttseamless-'));
const loopBody = path.join(tmp, 'loopbody.mp4');

try {
  // 1) 无缝循环体：两路同源，在 offset=(srcDur-FADE) 处 xfade FADE 秒，音轨 acrossfade。
  //    合成总长 = srcDur + FADE；裁 [FADE, FADE+srcDur] 得到一个完整周期，首尾已过渡闭合。
  const r1 = await run([
    '-y', '-i', src, '-i', src,
    '-filter_complex',
    `[0:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=24,format=yuv420p[v0];` +
    `[1:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1,fps=24,format=yuv420p[v1];` +
    `[0:a]aresample=44100,aformat=channel_layouts=stereo[a0];` +
    `[1:a]aresample=44100,aformat=channel_layouts=stereo[a1];` +
    `[v0][v1]xfade=transition=fade:duration=${FADE}:offset=${(srcDur - FADE).toFixed(3)}[vx];` +
    `[a0][a1]acrossfade=d=${FADE}:c1=tri:c2=tri[ax];` +
    `[vx]trim=start=${FADE}:duration=${srcDur.toFixed(3)},setpts=PTS-STARTPTS[vout];` +
    `[ax]atrim=start=${FADE}:duration=${srcDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
    '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '160k', loopBody,
  ]);
  if (r1.code !== 0 || !fs.existsSync(loopBody)) fail('无缝循环体合成失败: ' + r1.err.trim().split('\n').slice(-3).join(' | '));

  // 2) 循环体整体 copy 铺满目标时长（音轨 aac 重编码拼接）
  const r2 = await run([
    '-y', '-stream_loop', '-1', '-i', loopBody,
    '-map', '0:v:0', '-map', '0:a:0?', '-t', String(duration),
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out,
  ]);
  if (r2.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 100000) {
    fail('最终合成失败: ' + r2.err.trim().split('\n').slice(-3).join(' | '));
  }
  console.log(JSON.stringify({
    ok: true, out, size: fs.statSync(out).size, duration,
    src, srcDuration: Number(srcDur.toFixed(2)), fade: FADE,
    audioSynced: true, seamless: true, ffmpeg: FFMPEG,
  }));
} catch (e) {
  fail(String(e.message || e).slice(0, 400));
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
