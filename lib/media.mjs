// 素材解析与同步层。
//
// 背景：assets/baked（配方素材 61M）与 images（图文视频配图 46M）合计 107M，
// 不必全部塞进安装包。安装包只带 assets/media-index.json（约 15K 的文件清单），
// 素材本体由用户手动从「素材源」同步到本机缓存。
//
// 查找顺序（逐文件，可混用）：
//   1) 本机缓存  ~/.toutiao-ops/media/<rel>
//   2) 随包素材  <bundleRoot>/<rel>
// 所以三种部署都成立：全量包、瘦包+已同步、瘦包+未同步（此时只是缺素材，不影响启动）。
//
// 素材源是可配置的静态目录根：GET <源>/<rel> 即可取到文件。
// 本地调试可用 tools/serve-media.mjs 起一个同样结构的小服务。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 本文件在包内位于 <bundleRoot>/lib/media.mjs，上一级就是运行根
const BUNDLE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const HOME = process.env.TT_HOME || os.homedir();
const OPS = path.join(HOME, '.toutiao-ops');
export const CACHE_DIR = path.join(OPS, 'media');
const CFG_FILE = path.join(OPS, 'media-source.json');
const INDEX_REL = 'assets/media-index.json';

// 同步状态放内存，供 /api/media/status 查询
const state = {
  running: false,
  source: '',
  phase: 'idle',      // idle | scanning | downloading | verifying | done | error
  total: 0,
  done: 0,
  bytes: 0,
  bytesTotal: 0,
  current: '',
  startedAt: null,
  finishedAt: null,
  error: null,
  log: [],
};

function log(msg) {
  state.log.push(`${new Date().toISOString().slice(11, 19)} ${msg}`);
  if (state.log.length > 200) state.log.shift();
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// ── 配置 ───────────────────────────────────────────────────────────────
// 包内默认源：正式分发时素材与运行时放在同一个 Gitee Release，
// 用户不用填地址，点一下「同步素材」就能下。用户手填的配置优先级更高。
function bundledDefaultSource() {
  for (const rel of ['assets/media-source.txt', 'runtime-source.txt']) {
    try {
      const t = fs.readFileSync(path.join(BUNDLE_ROOT, rel), 'utf8').trim();
      if (t) return t.split(/[\s,]+/)[0].replace(/\/+$/, '');
    } catch {}
  }
  return '';
}

export function getSource() {
  try {
    const d = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    if (d && typeof d.source === 'string' && d.source.trim()) return d.source.trim();
  } catch {}
  return process.env.TT_MEDIA_SOURCE || bundledDefaultSource();
}

export function setSource(src) {
  let v = String(src || '').trim();
  if (v) {
    if (!/^https?:\/\//i.test(v) && !/^file:\/\//i.test(v)) {
      // 允许填局域网地址时省略协议
      v = 'http://' + v;
    }
    v = v.replace(/\/+$/, '');
  }
  ensureDir(OPS);
  const cur = (() => {
    try { return JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch { return {}; }
  })();
  cur.source = v;
  cur.updatedAt = new Date().toISOString();
  fs.writeFileSync(CFG_FILE, JSON.stringify(cur, null, 1));
  return v;
}

// ── 清单 ───────────────────────────────────────────────────────────────
export function loadIndex(bundleRoot) {
  const f = path.join(bundleRoot, INDEX_REL);
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (Array.isArray(d.files)) return d;
  } catch {}
  return { version: 'unknown', totalSize: 0, files: [] };
}

// 素材文件名里有中文（图文视频的配图就是「写实纪实摄影风格_…png」这种），
// 所以不能只放行 ASCII；只拦目录穿越与控制字符，其余交给 path 规范化。
function safeRel(rel) {
  const v = String(rel || '').replace(/\\/g, '/');
  if (!v || v.startsWith('/') || v.includes('\0')) return null;
  if (v.split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
  return v;
}

// ── 单文件解析 ─────────────────────────────────────────────────────────
export function resolve(rel, bundleRoot) {
  const r = safeRel(rel);
  if (!r) return null;
  const inCache = path.join(CACHE_DIR, r);
  if (fs.existsSync(inCache)) return inCache;
  if (bundleRoot) {
    const inBundle = path.join(bundleRoot, r);
    if (fs.existsSync(inBundle)) return inBundle;
  }
  return null;
}

export function exists(rel, bundleRoot) {
  return !!resolve(rel, bundleRoot);
}

// 目录内的文件（缓存 + 随包合并，缓存优先），用于 images 这类可选素材列表
export function listFiles(relDir, bundleRoot, re) {
  const out = new Map();
  for (const base of [path.join(CACHE_DIR, relDir), bundleRoot && path.join(bundleRoot, relDir)]) {
    if (!base || !fs.existsSync(base)) continue;
    let names = [];
    try { names = fs.readdirSync(base); } catch { continue; }
    for (const n of names) {
      if (re && !re.test(n)) continue;
      const full = path.join(base, n);
      try {
        if (!fs.statSync(full).isFile()) continue;
      } catch { continue; }
      if (!out.has(n)) out.set(n, full);   // 缓存目录先遍历，故缓存优先
    }
  }
  return [...out.entries()].map(([name, file]) => ({ name, path: file }));
}

// 目录在磁盘上的实际位置（用于传给外部脚本）。缓存目录优先；没有就回退包内。
export function dirFor(relDir, bundleRoot) {
  const c = path.join(CACHE_DIR, relDir);
  if (fs.existsSync(c)) return c;
  return bundleRoot ? path.join(bundleRoot, relDir) : c;
}

// ── 状态 ───────────────────────────────────────────────────────────────
export function status(bundleRoot) {
  const idx = loadIndex(bundleRoot);
  let present = 0;
  let bytes = 0;
  const missing = [];
  for (const f of idx.files) {
    const p = resolve(f.path, bundleRoot);
    if (p) { present += 1; bytes += f.size; } else missing.push(f.path);
  }
  const groups = {};
  for (const f of idx.files) {
    const g = f.group || 'other';
    groups[g] = groups[g] || { total: 0, present: 0, bytes: 0, size: 0 };
    groups[g].total += 1;
    groups[g].size += f.size;
    if (resolve(f.path, bundleRoot)) { groups[g].present += 1; groups[g].bytes += f.size; }
  }
  return {
    ok: true,
    source: getSource(),
    cacheDir: CACHE_DIR,
    indexVersion: idx.version,
    total: idx.files.length,
    present,
    missingCount: missing.length,
    missing: missing.slice(0, 40),
    bytes,
    bytesTotal: idx.totalSize || idx.files.reduce((s, f) => s + f.size, 0),
    groups,
    sync: publicSyncState(),
  };
}

function publicSyncState() {
  return {
    running: state.running,
    phase: state.phase,
    total: state.total,
    done: state.done,
    bytes: state.bytes,
    bytesTotal: state.bytesTotal,
    current: state.current,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    error: state.error,
    percent: state.bytesTotal ? Math.min(100, Math.round((state.bytes / state.bytesTotal) * 100)) : 0,
    log: state.log.slice(-12),
  };
}

// ── 下载 ───────────────────────────────────────────────────────────────
function urlFor(source, rel) {
  const segs = rel.split('/').map(encodeURIComponent).join('/');
  return `${source.replace(/\/+$/, '')}/${segs}`;
}

async function downloadOne(source, f, signal) {
  const dest = path.join(CACHE_DIR, f.path);
  ensureDir(path.dirname(dest));
  const tmp = dest + '.part';

  if (source.startsWith('file://')) {
    const src = path.join(decodeURIComponent(source.slice(7)), f.path);
    fs.copyFileSync(src, tmp);
  } else {
    const res = await fetch(urlFor(source, f.path), { signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (f.size && buf.length !== f.size) {
      throw new Error(`大小不符（期望 ${f.size}，收到 ${buf.length}）`);
    }
    fs.writeFileSync(tmp, buf);
  }

  // 校验：清单有 sha256 就必须对上，防止下到半截或被中间层篡改
  if (f.sha256) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
    if (h !== f.sha256) {
      fs.unlinkSync(tmp);
      throw new Error('校验失败（sha256 不符）');
    }
  }
  fs.renameSync(tmp, dest);
  return f.size;
}

// ── 整包同步（首选） ───────────────────────────────────────────────
// 素材源若托管在 Gitee Release 之类的静态仓，逐文件取要打 76 次请求，
// 每次都 302 换一次 token，很容易被限流。整包只要 2 次。

const PACKS_REL = 'assets/media-packs.json';

export function loadPacks(bundleRoot) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(bundleRoot, PACKS_REL), 'utf8'));
    if (Array.isArray(d.packs) && d.packs.length) return d;
  } catch {}
  return { version: 'none', packs: [] };
}

function packUrl(source, file) {
  if (/^https?:\/\//i.test(file)) return file;
  const segs = file.split('/').map(encodeURIComponent).join('/');
  return `${source.replace(/\/+$/, '')}/${segs}`;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errOut = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { errOut += d; });
    c.on('error', (e) => resolve({ code: -1, out, err: String(e.message || e) }));
    c.on('close', (code) => resolve({ code, out, err: errOut }));
  });
}

/** 解压前先看条目，防止包里有 ../ 或绝对路径把文件写到缓存目录之外 */
async function tarUnsafe(file) {
  const r = await run('tar', ['tzf', file]);
  if (r.code !== 0) return `无法读取压缩包（${r.err.slice(0, 120)}）`;
  for (const raw of r.out.split('\n')) {
    const n = raw.trim();
    if (!n) continue;
    if (n.startsWith('/') || n.split('/').includes('..')) return `包内含不安全路径：${n.slice(0, 80)}`;
  }
  return null;
}

/**
 * 用 curl 下载（自动跟随 302、自动读系统代理）。
 * 进度靠轮询文件大小：Gitee 附件不支持 Range，curl 自己也不打进度。
 */
function downloadPack(url, dst, expected, onTick) {
  try { fs.unlinkSync(dst); } catch {}
  return new Promise((resolve, reject) => {
    const c = spawn('curl', ['-fL', '--retry', '2', '--connect-timeout', '15',
      '-A', 'ToutiaoSprite/1.0', '-o', dst, url], { stdio: 'ignore' });
    const timer = setInterval(() => {
      try { onTick(fs.statSync(dst).size); } catch {}
    }, 400);
    c.on('error', (e) => { clearInterval(timer); reject(new Error(String(e.message || e))); });
    c.on('close', (code) => {
      clearInterval(timer);
      if (code !== 0) return reject(new Error(`下载中断（exit ${code}）`));
      const got = fs.existsSync(dst) ? fs.statSync(dst).size : 0;
      // Gitee 会把 Range 忽略成整包，所以这里只认总大小，不做续传
      if (expected && got !== expected) return reject(new Error(`大小不符（期望 ${expected}，收到 ${got}）`));
      resolve(got);
    });
  });
}

// 逐文件同步（回退路径，也用于整包之后的零星补齐）
async function syncFiles(src, todo) {
  const failed = [];
  for (const f of todo) {
    state.current = f.path;
    try {
      const n = await downloadOne(src, f);
      state.bytes += n;
      state.done += 1;
      log(`✓ ${f.path}`);
    } catch (e) {
      failed.push({ path: f.path, error: String(e.message || e) });
      log(`✗ ${f.path}: ${e.message || e}`);
    }
  }
  return failed;
}

async function syncByPacks(src, idx, bundleRoot, todo, packs) {
  const groupsNeeded = new Set(todo.map((f) => f.group || 'other'));
  const usePacks = packs.filter((p) => groupsNeeded.has(p.group));
  if (!usePacks.length) return null;   // 没有对得上的包，交给逐文件

  state.phase = 'downloading';
  state.total = usePacks.length;
  state.done = 0;
  state.bytes = 0;
  state.bytesTotal = usePacks.reduce((s, p) => s + (p.bytes || 0), 0);
  log(`整包同步：${usePacks.map((p) => p.file).join('、')}`);

  const failed = [];
  let base = 0;
  for (const p of usePacks) {
    state.current = p.file;
    const url = packUrl(src, p.file);
    const dst = path.join(CACHE_DIR, '.packs', p.file);
    ensureDir(path.dirname(dst));
    try {
      log(`↓ ${p.file}（${((p.bytes || 0) / 1048576).toFixed(1)}MB）`);
      await downloadPack(url, dst, p.bytes, (got) => { state.bytes = base + got; });

      if (p.sha256) {
        const h = crypto.createHash('sha256').update(fs.readFileSync(dst)).digest('hex');
        if (h !== p.sha256) throw new Error(`sha256 不符（期望 ${p.sha256.slice(0, 12)}…）`);
      }
      const bad = await tarUnsafe(dst);
      if (bad) throw new Error(bad);

      const ex = await run('tar', ['xzf', dst, '-C', CACHE_DIR]);
      if (ex.code !== 0) throw new Error(`解压失败：${ex.err.slice(0, 120)}`);

      base += p.bytes || 0;
      state.bytes = base;
      state.done += 1;
      try { fs.unlinkSync(dst); } catch {}
      log(`✓ ${p.file} 已解压`);
    } catch (e) {
      failed.push({ path: p.file, error: String(e.message || e), pack: true });
      log(`✗ ${p.file}: ${e.message || e}`);
      try { fs.unlinkSync(dst); } catch {}
      return { failed, aborted: true };   // 让上层回退逐文件
    }
  }

  // 包与清单可能不同步，再对一遍实际缺什么
  try { fs.rmdirSync(path.join(CACHE_DIR, '.packs')); } catch {}
  const still = idx.files.filter((f) => !resolve(f.path, bundleRoot));
  if (still.length) {
    log(`整包后仍缺 ${still.length} 个，逐个补`);
    state.total += still.length;
    state.bytesTotal += still.reduce((s, f) => s + (f.size || 0), 0);
    failed.push(...await syncFiles(src, still));
  }
  return { failed, aborted: false };
}

// 手动触发同步。只下缺失的；传 force 才重下已存在的。
export async function sync({ bundleRoot, source, force = false, only = null } = {}) {
  if (state.running) return { ok: false, error: '同步已在进行中', sync: publicSyncState() };

  const src = (source || getSource() || '').trim();
  if (!src) return { ok: false, error: '还没有配置素材源，请先填写素材源地址', sync: publicSyncState() };

  const idx = loadIndex(bundleRoot);
  if (!idx.files.length) return { ok: false, error: '安装包缺少素材清单（assets/media-index.json）', sync: publicSyncState() };

  let todo = idx.files.filter((f) => (force ? true : !resolve(f.path, bundleRoot)));
  if (only) {
    const set = new Set(only);
    todo = todo.filter((f) => set.has(f.group));
  }
  if (!todo.length) {
    state.phase = 'done';
    state.error = null;
    log('素材已齐，无需下载');
    return { ok: true, skipped: true, sync: publicSyncState() };
  }

  Object.assign(state, {
    running: true, source: src, phase: 'downloading',
    total: todo.length, done: 0, bytes: 0,
    bytesTotal: todo.reduce((s, f) => s + (f.size || 0), 0),
    current: '', error: null, startedAt: new Date().toISOString(), finishedAt: null,
  });
  state.log = [];
  log(`开始同步 ${todo.length} 个文件，共 ${(state.bytesTotal / 1048576).toFixed(1)} MB`);

  let failed = [];
  try {
    // 整包只在「缺失较多 + 源是 http(s) + 没按组指定」时用，否则逐文件更省流量
    const packs = loadPacks(bundleRoot).packs;
    const worthPacking = packs.length > 0 && /^https?:\/\//i.test(src) && todo.length > 3 && !only;
    let packed = null;
    if (worthPacking) packed = await syncByPacks(src, idx, bundleRoot, todo, packs);

    if (packed && !packed.aborted) {
      failed = packed.failed;
    } else {
      if (packed && packed.aborted) {
        log('整包没成功，回退逐个下载');
        state.total = todo.length;
        state.done = 0;
        state.bytes = 0;
        state.bytesTotal = todo.reduce((s, f) => s + (f.size || 0), 0);
        state.phase = 'downloading';
      }
      failed = await syncFiles(src, todo);
    }
    state.phase = failed.length ? 'error' : 'done';
    state.error = failed.length ? `${failed.length} 个文件失败（其余成功）` : null;
    log(failed.length ? `完成，失败 ${failed.length} 个` : '全部完成');
  } catch (e) {
    state.phase = 'error';
    state.error = String(e.message || e);
    log(`中断：${state.error}`);
  } finally {
    state.running = false;
    state.current = '';
    state.finishedAt = new Date().toISOString();
  }
  return { ok: failed.length === 0, failed, sync: publicSyncState() };
}

export function cancelSync() {
  if (!state.running) return { ok: true, already: true };
  // 同步循环按顺序执行，这里把 phase 标成取消，让前端立刻看到；剩余文件不再继续靠 abort
  state.phase = 'cancelled';
  state.error = '已请求取消';
  return { ok: true, sync: publicSyncState() };
}

export function syncState() {
  return publicSyncState();
}
