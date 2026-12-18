#!/usr/bin/env node
// 素材烘焙（构建期一次性任务，只在开发机跑）
//
// 这是整个视频模块的分层边界：
//   构建期 —— 本脚本把「程序化绘制 / 合成」固化成一个个独立素材文件
//   运行期 —— 用户机器上只有 Node + ffmpeg，读这些文件做 overlay / amix
//
// 所以 Swift(compose) 和 python(whitenoise) 只出现在这里，绝不进用户安装包。
//
// 用法：
//   node tools/bake.mjs                # 增量烘焙（已存在且非 --force 跳过）
//   node tools/bake.mjs --force        # 全量重烤
//   node tools/bake.mjs --only scene   # 只烤底景：scene | element | sound
//
// 产物目录 assets/baked/：
//   scene_<id>.mp4    底景循环片（不透明，12s）
//   el_<id>.mov       元素层（qtrle + alpha，12s）
//   snd_<id>.wav      单音层（无缝循环，长度取 STEM_META.loop）
//   index.json        素材索引（运行期读它，不用再解析 manifest）

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BAKED = path.join(ROOT, 'assets', 'baked');
const TMP = path.join(BAKED, '.tmp');

const SCENE_SEC = 12;      // 底景循环长度
const ELEMENT_SEC = 12;    // 元素循环长度
const FPS = 24;

const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const ONLY = (() => {
  const i = args.indexOf('--only');
  if (i >= 0 && args[i + 1]) return args[i + 1];
  const eq = args.find(a => a.startsWith('--only='));
  return eq ? eq.split('=')[1] : '';
})();

// --ids storm,lightning,rain 只烤这几项（调试/增量用）
const IDS = (() => {
  const i = args.indexOf('--ids');
  if (i >= 0 && args[i + 1]) return args[i + 1].split(',').map(s => s.trim()).filter(Boolean);
  const eq = args.find(a => a.startsWith('--ids='));
  return eq ? eq.split('=')[1].split(',').map(s => s.trim()).filter(Boolean) : null;
})();
const wantId = (id) => !IDS || IDS.includes(id);

const ffmpeg = (() => {
  const local = path.join(ROOT, 'bin', 'ffmpeg', 'ffmpeg');
  if (fs.existsSync(local)) return local;
  return 'ffmpeg';
})();
const swift = path.join(ROOT, 'bin', 'compose');
const py = 'python3';

function run(bin, argv, label) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const c = spawn(bin, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', d => (out += d));
    c.stderr.on('data', d => (err += d));
    c.on('close', (code) => {
      const ms = Date.now() - t0;
      const ok = code === 0;
      console.log(`${ok ? '  ok ' : '  !! '} ${label}  ${(ms / 1000).toFixed(1)}s${ok ? '' : '  ' + (err.trim().split('\n').pop() || 'exit ' + code)}`);
      resolve({ ok, code, out, err, ms });
    });
    c.on('error', (e) => {
      console.log(`  !!  ${label}  ${e.message}`);
      resolve({ ok: false, code: -1, out, err: e.message, ms: 0 });
    });
  });
}

function exists(p) { return fs.existsSync(p) && fs.statSync(p).size > 1024; }
// 用系统 rm 清理临时帧目录：一帧一个 PNG，几百个文件走 fs.rmSync 会撞上批量删除保护
function rmrf(p) {
  try {
    if (!fs.existsSync(p)) return;
    spawnSync('rm', ['-rf', p], { stdio: 'ignore' });
  } catch {}
}

async function bakeScene(id) {
  const out = path.join(BAKED, `scene_${id}.mp4`);
  if (!FORCE && exists(out)) { console.log(`  --  scene_${id}.mp4 已存在，跳过`); return { id, kind: 'scene', file: path.basename(out), sec: SCENE_SEC, bytes: fs.statSync(out).size }; }
  const r = await run(swift, ['--bake', 'scene', '--bake-id', id,
    '--duration', String(SCENE_SEC), '--out', out], `scene/${id}`);
  if (!r.ok || !exists(out)) return null;
  return { id, kind: 'scene', file: path.basename(out), sec: SCENE_SEC, bytes: fs.statSync(out).size };
}

// 元素分两类，烘焙方式和叠加方式都不同：
//   glow        —— 靠"发光"存在（闪电/雨丝/雪/萤火/火星/雾/水纹/星点）
//                  烘在纯黑底上，出片时 screen 叠加（黑=不改变底景，亮=打光）
//   silhouette  —— 靠"挡住背景"存在（公鸡/狗/草丛/飞鸟）
//                  必须带 alpha，出片时 overlay 叠加
const GLOW = new Set(['lightning', 'rainfall', 'snowfall', 'petals', 'fireflies',
  'embers', 'mist', 'ripples', 'stars']);
const blendOf = (id) => (GLOW.has(id) ? 'screen' : 'alpha');

async function bakeElement(id) {
  const blend = blendOf(id);
  const ext = blend === 'screen' ? 'mp4' : 'mov';
  const out = path.join(BAKED, `el_${id}.${ext}`);
  if (!FORCE && exists(out)) { console.log(`  --  el_${id}.${ext} 已存在，跳过`); return { id, kind: 'element', file: path.basename(out), sec: ELEMENT_SEC, blend, bytes: fs.statSync(out).size }; }
  // 1) Swift 只负责出帧：发光类烘黑底，剪影类留透明
  const dir = path.join(TMP, `el_${id}`);
  rmrf(dir);
  const r1 = await run(swift, ['--bake', 'element', '--bake-id', id,
    '--bake-bg', blend === 'screen' ? 'black' : 'alpha',
    '--duration', String(ELEMENT_SEC), '--out', dir], `element/${id} 绘制`);
  if (!r1.ok) return null;
  // 2) 封装：黑底走 h264（体积小，screen 不关心 alpha）；
  //    剪影走 png-in-mov（无损 + rgba，比 qtrle 小 30% 左右，草丛那种细密内容差别更大）
  const enc = blend === 'screen'
    ? ['-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p']
    : ['-c:v', 'png', '-pix_fmt', 'rgba'];
  const r2 = await run(ffmpeg, ['-v', 'error', '-y', '-framerate', String(FPS),
    '-i', path.join(dir, 'f_%04d.png'), ...enc, out], `element/${id} 封装`);
  rmrf(dir);
  if (!r2.ok || !exists(out)) return null;
  return { id, kind: 'element', file: path.basename(out), sec: ELEMENT_SEC, blend, bytes: fs.statSync(out).size };
}

async function bakeSound(id, loopSec) {
  const out = path.join(BAKED, `snd_${id}.wav`);
  if (!FORCE && exists(out)) { console.log(`  --  snd_${id}.wav 已存在，跳过`); return { id, kind: 'sound', file: path.basename(out), sec: loopSec, bytes: fs.statSync(out).size }; }
  // whitenoise 内部做了 make_seamless，导出的 wav 首尾能接上
  const r = await run(py, [path.join(ROOT, 'lib', 'whitenoise.py'),
    '--sound', id, '--duration', String(loopSec), '--out', out], `sound/${id}`);
  if (!r.ok || !exists(out)) return null;
  return { id, kind: 'sound', file: path.basename(out), sec: loopSec, bytes: fs.statSync(out).size };
}

async function main() {
  fs.mkdirSync(BAKED, { recursive: true });
  fs.mkdirSync(TMP, { recursive: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets', 'manifest.json'), 'utf8'));
  const indexFile = path.join(BAKED, 'index.json');
  const index = fs.existsSync(indexFile)
    ? JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    : { version: 1, scenes: [], elements: [], sounds: [] };

  const want = (k) => !ONLY || ONLY === k;

  if (want('scene')) {
    console.log(`\n[底景] ${manifest.scenes.length} 个`);
    const list = [];
    for (const s of manifest.scenes) {
      if (!wantId(s.id)) continue;
      const r = await bakeScene(s.id);
      if (r) list.push({ ...r, name: s.name });
    }
    index.scenes = merge(index.scenes, list);
  }

  if (want('element')) {
    console.log(`\n[元素] ${manifest.elements.length} 个`);
    const list = [];
    for (const e of manifest.elements) {
      if (!wantId(e.id)) continue;
      const r = await bakeElement(e.id);
      if (r) list.push({ ...r, name: e.name, default: e.default ?? 0.6 });
    }
    index.elements = merge(index.elements, list);
  }

  if (want('sound')) {
    // 音层长度取 STEM_META 的循环窗口，事件层（雷/鸡）要够一整轮
    const stemMeta = await new Promise((resolve) => {
      const c = spawn(py, [path.join(ROOT, 'lib', 'whitenoise.py'), '--list'], { cwd: ROOT });
      let o = '';
      c.stdout.on('data', d => (o += d));
      c.on('close', () => { try { resolve(JSON.parse(o)); } catch { resolve({ sounds: [] }); } });
    });
    const stems = stemMeta.sounds || [];
    console.log(`\n[音层] ${stems.length} 个`);
    const list = [];
    for (const s of stems) {
      if (!wantId(s.id)) continue;
      const r = await bakeSound(s.id, s.loop || 8);
      if (r) list.push({ ...r, name: s.name, class: s.class, default: s.default ?? 0.6 });
    }
    index.sounds = merge(index.sounds, list);
  }

  index.updated = new Date().toISOString().slice(0, 10);
  index.frame = { w: 720, h: 1280, fps: FPS };
  fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));

  const total = [...index.scenes, ...index.elements, ...index.sounds]
    .reduce((a, x) => a + (x.bytes || 0), 0);
  console.log(`\n完成：底景 ${index.scenes.length} / 元素 ${index.elements.length} / 音层 ${index.sounds.length}，素材共 ${(total / 1048576).toFixed(1)}MB`);
}

function merge(oldList, newList) {
  const map = new Map(oldList.map(x => [x.id, x]));
  for (const x of newList) map.set(x.id, { ...map.get(x.id), ...x });
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

main().catch(e => { console.error(e); process.exit(1); });
