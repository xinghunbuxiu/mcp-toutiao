/**
 * 头条运营控制面板 - 本地 Web 服务
 *
 * 只监听 127.0.0.1，所有数据来自本地脚本，不向外发送。
 * 启动：node server.mjs  （或双击 start-dashboard.command）
 */
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, statSync, unlinkSync, mkdirSync, readdirSync, createReadStream, copyFileSync, rmSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
// 统一工具协议：唯一数据源。HTTP 工作台与 MCP server 均消费同一份定义。
import { invokeTool, listTools, checkProtocol, PROTOCOL_VERSION, TOOLS, schemaShape } from './protocol.mjs';
import { randomUUID } from 'node:crypto';
import { executeStrategy, getExecution, getRuntimeConfig, getExecutionLog } from './strategy-executor.mjs';
import * as direct from './lib/direct-api.mjs';
import * as heldStore from './lib/hold-list.mjs';
import { analyze as analyzeAccount, loadSnapshot, themeOfWork } from './lib/insights.mjs';
import * as taskStore from './lib/tasks.mjs';
import * as bubble from './lib/sprite-bubble.mjs';
import { importVideoToDraft } from './lib/video-import.mjs';
import * as scriptCopy from './lib/script-copy.mjs';
import { assemble, loadIndex as loadBakedIndex, bakedDir } from './lib/assemble.mjs';
import { resolveFfmpeg } from './lib/ffmpeg.mjs';
import { pythonOrFallback, pyInvocation } from './lib/runtime.mjs';
// 素材不硬绑定进安装包：大件（assets/baked、images）可放素材源，按需同步到本机缓存。
import * as media from './lib/media.mjs';
// 浏览器内核不随包：包内 → 已下载 → 系统 Chrome，都没有才提示下载。
import * as kernel from './lib/browser-kernel.mjs';

// Pavo（第三方文生视频）依赖 Playwright + 浏览器内核，不是所有机器上都有。
// 改成按需加载：服务启动不再因为它缺失而整体起不来，只有真正用到 Pavo 时才尝试。
let _pavo = null, _pavoErr = null;
async function loadPavo() {
  if (_pavo) return _pavo;
  if (_pavoErr) throw _pavoErr;
  try {
    _pavo = await import('./lib/pavo.mjs');
    return _pavo;
  } catch (e) {
    _pavoErr = new Error('这台机器没有可用的浏览器内核（Pavo 功能不可用）：' + String((e && e.message) || e).slice(0, 120));
    throw _pavoErr;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 浏览器内核：包里有就用包里那份；没有则让 Playwright 去用户目录找（下面按需下载到那）。
// 再没有就用系统 Chrome（browser-kernel.launchExtras 会走 executablePath）。
process.env.TT_BUNDLE_ROOT = process.env.TT_BUNDLE_ROOT || __dirname;
{
  const k = kernel.resolveKernel(__dirname);
  if (k.dir) process.env.PLAYWRIGHT_BROWSERS_PATH = k.dir;
  else process.env.PLAYWRIGHT_BROWSERS_PATH = kernel.userKernelDir();
}

const PORT = Number(process.env.TT_PORT || 18765);
const HOME = os.homedir();
const STATE_PATH = path.join(HOME, '.toutiao-ops/accounts/default/state.json');
const QUEUE_LOG = path.join(HOME, '.toutiao-ops/publish-queue.log');
const QUEUE_PID = path.join(HOME, '.toutiao-ops/queue.pid');
const QUEUE_LOCK = path.join(HOME, '.toutiao-ops/queue.lock');
const AUTO_LOG = path.join(HOME, '.workbuddy/logs/automation.log');
const SESSION_LOG = path.join(HOME, '.toutiao-ops/session-health.log');
const INTEL_DIR = path.join(HOME, '.toutiao-ops', 'intelligence');
const FILTER_PATH = path.join(HOME, '.toutiao-ops', 'filters.json');

// 动态背景（程序逐帧生成，不依赖图片素材）
const MOTION_STYLES = [
  { id: 'aurora', name: '极光深海' },
  { id: 'rain', name: '雨夜窗' },
  { id: 'ocean', name: '夜海月光' },
  { id: 'forest', name: '林间光' },
  { id: 'ember', name: '篝火暖光' },
  { id: 'night', name: '星夜' },
  { id: 'mist', name: '晨雾' },
  { id: 'snow', name: '落雪' },
  { id: 'dawn', name: '晨光余晖' },
  { id: 'candle', name: '烛光' },
  { id: 'ripple', name: '水面涟漪' },
  { id: 'clouds', name: '云海' },
  { id: 'firefly', name: '萤火虫' },
  { id: 'petals', name: '落叶' },
  { id: 'storm', name: '雷雨闪电' },
  { id: 'train', name: '火车窗外' },
  { id: 'waterfall', name: '瀑布' },
];
const MOTION_IDS = MOTION_STYLES.map((m) => m.id);
// 音效 → 最贴的动态画面（auto 模式用）
const MOTION_BY_SOUND = {
  white: 'aurora', pink: 'dawn', brown: 'night', rain: 'rain',
  ocean: 'ocean', stream: 'forest', fire: 'ember', wind: 'mist',
  crickets: 'night', fan: 'aurora',
  thunder: 'storm', waterfall: 'waterfall', birds: 'dawn',
  train: 'train', hum: 'candle',
};

const todayStr = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

function readJsonSafe(p, fallback = null) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; }
}
function writeJsonSafe(p, obj) {
  try {
    writeFileSync(p, JSON.stringify(obj, null, 2));
    return true;
  } catch { return false; }
}

/**
 * 自动任务执行器。只做「系统真有副作用」的动作，做不了的一律报清楚，
 * 不允许出现「点了执行但什么都没发生」的假成功。
 */
async function runAutoTask(t, account) {
  switch (t.action) {
    case 'filterSpam': {
      const cur = readJsonSafe(FILTER_PATH, {});
      writeJsonSafe(FILTER_PATH, { ...cur, spamFilter: true, updatedAt: new Date().toISOString() });
      return { ok: true, result: '已开启刷评过滤：营销号评论不再进互动列表' };
    }
    case 'filterActivity': {
      const cur = readJsonSafe(FILTER_PATH, {});
      writeJsonSafe(FILTER_PATH, { ...cur, activityMinMatch: 30, updatedAt: new Date().toISOString() });
      return { ok: true, result: '已设置活动匹配阈值 30 分，低于此值不再推荐' };
    }
    case 'refreshSnapshot': {
      const r = await runScript('snapshot.mjs', ['--account', account, '--fresh'], 240000);
      if (!r.ok) return { ok: false, error: r.error || '拉取失败' };
      return { ok: true, result: `已刷新：${Object.entries(r.counts || {}).map(([k, v]) => `${k} ${v}`).join('，')}，耗时 ${r.elapsedMs}ms` };
    }
    // 这两条是「确认策略配置已落到运行时」——批准策略时 executeStrategy 已经写过了，这里做校验
    case 'applyPublishSlots':
    case 'applyInteraction': {
      const rt = getRuntimeConfig();
      if (!rt || !rt.appliedAt) {
        return { ok: false, error: '还没有运行时配置，请先在 AI 决策台批准策略' };
      }
      const slots = rt.publish?.slots || [];
      const time = rt.interaction?.time || '';
      if (t.action === 'applyInteraction') {
        return {
          ok: true,
          result: `互动时段已写入运行时配置：${time || '未设'}（真正的回复由 20:00 自动化执行，这条只是确认配置没丢）`,
        };
      }
      return {
        ok: true,
        result: `发布时段已写入运行时配置：${slots.join(' / ') || '不限'}（队列按此时段发布）`,
      };
    }
    default:
      return { ok: false, error: '这条任务没有可自动执行的实现，请手动完成' };
  }
}

// 可自动续跑的动作：都必须是幂等的，重复执行不会造成二次副作用
const RESUMABLE = new Set(['filterSpam', 'filterActivity', 'refreshSnapshot', 'applyPublishSlots', 'applyInteraction']);

/** 执行一条自动任务并落状态（手动点击与后台续跑共用，保证状态机一致） */
async function runOneTask(t, account) {
  // 每个任务动起来之前，先让精灵冒个泡说一声要干什么（设置里可关）
  bubble.say(`去执行：${t.title}`, { kind: 'task' });
  taskStore.markRunning(account, t.id);
  try {
    const out = await runAutoTask(t, account);
    if (out.ok) {
      taskStore.markDone(account, t.id, out.result);
      bubble.say(`做完了：${t.title}`, { kind: 'task' });
    } else {
      taskStore.markFailed(account, t.id, out.error);
      bubble.say(`卡住了：${t.title}`, { kind: 'task' });
    }
    return out;
  } catch (e) {
    taskStore.markFailed(account, t.id, e.message);
    return { ok: false, error: e.message };
  }
}

// 断点续跑：进程重启后，把「上次没跑完的自动任务」重新捡起来执行
// 为什么需要它：recover() 只是把 running 打回 pending，没人再跑它，任务就永远躺着
let resuming = false;
async function resumeAutoTasks(account = 'default', { max = 5 } = {}) {
  if (resuming) return { skipped: 'already-running' };
  resuming = true;
  const done = [];
  try {
    for (let i = 0; i < max; i++) {
      const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const t = taskStore.listTasks(account).tasks.find(
        (x) => x.status === 'pending' && x.effort === 'auto' && RESUMABLE.has(x.action) && x.date === today
      );
      if (!t) break;
      console.log(`[tasks] 续跑 ${t.id} ${t.title}`);
      const out = await runOneTask(t, account);
      const cur = taskStore.listTasks(account).tasks.find((x) => x.id === t.id);
      done.push({ id: t.id, ok: out.ok, result: out.result || out.error });
      if (!out.ok && (cur?.attempts || 0) >= 2) break; // 连续失败就别硬刷了
    }
  } finally {
    resuming = false;
  }
  return { resumed: done };
}

/** 读取 intelligence JSON（不占浏览器串行锁，供决策台快速渲染） */
function readIntelFile(rel) {
  try { return JSON.parse(readFileSync(path.join(INTEL_DIR, rel), 'utf8')); } catch { return null; }
}

// ── 自动化元数据（由 automation_update 创建，面板只做展示）──
const AUTOMATIONS = [
  { id: 'dcb417e0-b2a4-4884-bd7b-18984d27b8d8', name: '头条 AI 每日巡检与策略生成', time: '07:00', desc: '账号画像 + 热点分析 + 生成当日策略，等你审核' },
  { id: '8dc3ed09-30b2-4722-a50f-9ab211b9b823', name: '头条 AI 写稿送入小窗', time: '07:30', desc: 'AI 写稿后送入桌面小窗，人工确认发布（不无人值守直发）' },
  { id: '794826e5-29ce-40a4-aabb-927858953387', name: '头条每日评论互动', time: '20:00', desc: '点赞并回复真实粉丝评论，跳过营销号' },
  { id: '958fcebb-982a-4326-a656-07b9cc3f3913', name: '头条晚间数据日报', time: '21:30', desc: '展现、阅读、收益、粉丝数据汇总（直连口径）' },
];

// ── 串行锁：所有浏览器脚本共用一个 profile，不能并发 ──
let busy = false;
const queue = [];
function acquireSlot() {
  return new Promise((resolve) => {
    if (!busy) { busy = true; resolve(); }
    else queue.push(resolve);
  });
}
function releaseSlot() {
  const next = queue.shift();
  if (next) next();
  else busy = false;
}

function runScript(script, args = [], timeoutMs = 180000, env = {}) {
  return acquireSlot().then(() => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, script), ...args], {
      cwd: __dirname,
      env: { ...process.env, FORCE_COLOR: '0', ...env },
      timeout: timeoutMs,
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve({ ok: false, error: (out + err).trim().slice(0, 400) || `退出码 ${code}` });
      }
    });
  })).finally(releaseSlot);
}

// 白噪音音效清单。优先读烘焙索引 + manifest——用户机器上没有 python3，
// 只有构建机才有；这里绝不能把 python 当必需依赖。
let _noiseList = null;
function listWhitenoise() {
  if (_noiseList) return _noiseList;
  const idx = loadBakedIndex(__dirname);
  if (idx && idx.sounds && idx.sounds.length) {
    _noiseList = idx.sounds.map((s) => ({
      id: s.id, name: s.name, class: s.class, loop: s.sec, default: s.default, kind: 'baked',
    }));
    return _noiseList;
  }
  const mf = readManifest();
  if (mf && Array.isArray(mf.stems)) {
    _noiseList = mf.stems.map((s) => ({
      id: s.id, name: s.name, class: s.class, loop: s.loop, default: s.default, kind: s.kind || 'proc',
    }));
    return _noiseList;
  }
  try {
    const inv = pyInvocation(__dirname, 'noise', ['--list']);
    const out = execFileSync(inv.cmd, inv.argv, { encoding: 'utf8', timeout: 20000, env: inv.env });
    const j = JSON.parse(out.trim().split('\n').find((l) => l.startsWith('{')) || '{}');
    _noiseList = j.sounds || [];
  } catch { _noiseList = []; }
  return _noiseList;
}

// 本地图文配乐视频合成（Python + 系统 ffmpeg，不花积分）。
// 合成是 CPU 密集、串行跑，避免和浏览器脚本抢同一个 profile 以外的资源。
function runCompose(args, timeoutMs = 600000) {
  return new Promise((resolve) => {
    const inv = pyInvocation(__dirname, 'compose', args);
    const child = spawn(inv.cmd, inv.argv, {
      cwd: __dirname, env: inv.env, timeout: timeoutMs,
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, error: e.message }));
    child.on('close', (code) => {
      try { resolve(JSON.parse(out.trim())); }
      catch { resolve({ ok: false, error: ((out + err).trim().slice(0, 600) || `退出码 ${code}`) }); }
    });
  });
}

// 素材清单（唯一真源）：底景/元素/音层/配方的定义都在这
// 可能随包，也可能由素材源同步到本机缓存，所以走 media 解析。
function readManifest() {
  try {
    const f = media.resolve('assets/manifest.json', __dirname)
      || path.join(__dirname, 'assets', 'manifest.json');
    return JSON.parse(readFileSync(f, 'utf8'));
  } catch { return null; }
}

// 音效 id → 该音效"最适合的配方"。用的是 manifest 里的配方定义，
// 主音层（stems[0]）对上就算命中，这样合集按音效出片时不会配错画面。
function buildRecipeIndex(mf, idx) {
  const map = new Map();
  if (!mf || !Array.isArray(mf.recipes)) return map;
  const sceneOK = new Set((idx.scenes || []).map((s) => s.id));
  const elOK = new Set((idx.elements || []).map((e) => e.id));
  const sndOK = new Set((idx.sounds || []).map((s) => s.id));
  for (const rc of mf.recipes) {
    if (!sceneOK.has(rc.scene)) continue;
    const elements = (rc.elements || [])
      .filter((e) => elOK.has(e.id))
      .map((e) => ({ id: e.id, level: e.level ?? 0.6 }));
    const stems = (rc.stems || rc.sounds || [])
      .filter((s) => sndOK.has(s.id))
      .map((s) => ({ id: s.id, gain: s.level ?? s.gain ?? 0.8 }));
    const key = (rc.stems || rc.sounds || [])[0]?.id;
    if (!key) continue;
    if (!map.has(key)) map.set(key, { ...rc, elements, stems });
  }
  return map;
}

// 可合成素材：工作台 images/ 下的图片 + 用户放进去的音乐
// images 可能随包、也可能从素材源同步到本机缓存，统一走 media 解析后再列。
function composeAssets() {
  const images = media.listFiles('images', __dirname, /\.(jpe?g|png|webp)$/i)
    .map((f) => ({
      name: f.name,
      path: f.path,
      size: (() => { try { return statSync(f.path).size; } catch { return 0; } })(),
    }))
    .sort((a, b) => b.size - a.size);
  const musicDir = path.join(os.homedir(), '.toutiao-ops', 'music');
  try { if (!existsSync(musicDir)) mkdirSync(musicDir, { recursive: true }); } catch {}
  const pick = (dir, exts) => {
    if (!existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .filter((f) => exts.test(f))
        .map((f) => ({ name: f, path: path.join(dir, f), size: (() => { try { return statSync(path.join(dir, f)).size; } catch { return 0; } })() }))
        .sort((a, b) => b.size - a.size);
    } catch { return []; }
  };
  // 免费可商用音乐清单：给音乐附加中文分类/作者/授权信息（Mixkit 等）
  let musicMeta = {};
  try {
    const mf = path.join(musicDir, '免费商用音乐清单.json');
    if (existsSync(mf)) {
      for (const r of JSON.parse(readFileSync(mf, 'utf8'))) {
        musicMeta[r.file] = { category: r.category, title: r.title, artist: r.artist, license: r.license, source: r.source };
      }
    }
  } catch {}
  const music = pick(musicDir, /\.(mp3|m4a|wav|aac)$/i).map((m) => ({ ...m, ...(musicMeta[m.name] || {}) }));
  const videoDir = path.join(HOME, '.toutiao-ops', 'generated-videos');
  const videos = pick(videoDir, /\.mp4$/i).map((v) => ({
    ...v,
    url: '/api/video/file?name=' + encodeURIComponent(v.name),
  }));
  const soundsDir = path.join(HOME, '.toutiao-ops', 'sounds');
  try { if (!existsSync(soundsDir)) mkdirSync(soundsDir, { recursive: true }); } catch {}
  return {
    images,
    music,
    sounds: pick(soundsDir, /\.(wav|mp3|m4a|aac)$/i),
    soundsDir,
    videos,
    musicDir,
    videoDir,
  };
}

function queueRunning() {
  // queue.pid 可能是上一次启动留下的死 pid（进程被 kill 后没人清），
  // 探活失败就落到 pgrep；pgrep 认定的真实 pid 顺手回写，避免面板一直显示旧 PID。
  try {
    const pid = parseInt(readFileSync(QUEUE_PID, 'utf8').trim(), 10);
    if (pid) { process.kill(pid, 0); return { running: true, pid }; }
  } catch {}
  try {
    const pids = execFileSync('pgrep', ['-f', 'draft-queue\\.mjs'], { encoding: 'utf8' }).trim().split('\n').map(Number);
    const live = pids.filter((p) => p && p !== process.pid);
    if (live.length) {
      const pid = live[live.length - 1];
      try { writeFileSync(QUEUE_PID, String(pid)); } catch {}
      return { running: true, pid };
    }
  } catch {}
  return { running: false, pid: null };
}

function readLines(file, n) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-n).join('\n');
  } catch { return ''; }
}

function getStatus() {
  let session = null;
  try {
    const st = statSync(STATE_PATH);
    const data = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    session = {
      savedAt: st.mtime.toISOString(),
      cookies: (data.cookies || []).length,
      origins: (data.origins || []).length,
    };
  } catch { session = null; }
  const q = queueRunning();
  let health = null;
  try {
    const lines = readLines(SESSION_LOG, 60).split('\n').filter(Boolean);
    const lastCheck = [...lines].reverse().find((l) => /CHECK_(OK|EXPIRED|ERROR)/.test(l)) || null;
    const lastReuse = [...lines].reverse().find((l) => /SESSION_(REUSE_PROFILE|BOOTSTRAP)/.test(l)) || null;
    health = {
      status: lastCheck ? (/CHECK_OK/.test(lastCheck) ? 'ok' : 'expired') : 'unknown',
      lastCheck,
      lastReuse,
      history: lines.slice(-8),
    };
  } catch {}
  return {
    ok: true, session, queue: q, now: new Date().toISOString(), health,
    protocol: { version: PROTOCOL_VERSION, tools: Object.keys(listTools(false)).length },
  };
}

function getAutomationRuns() {
  const text = readLines(AUTO_LOG, 200);
  const runs = {};
  for (const line of text.split('\n')) {
    const m = line.match(/run (start|finished): id=([^,]+), name=([^,]+)/);
    if (!m) continue;
    const id = m[2].trim();
    if (!runs[id]) runs[id] = { id, name: m[3].trim(), lastRun: null, lastSuccess: null };
    if (m[1] === 'start') runs[id].lastRun = line.split(' ')[0];
    if (m[1] === 'finished') runs[id].lastSuccess = /success=true/.test(line);
  }
  return AUTOMATIONS.map((a) => ({ ...a, ...(runs[a.id] || {}) }));
}

// 工作台页面优先用外壳包里的那份（TT_UI_ROOT 由小精灵注入）。
// 理由：dashboard.html 是纯界面，改动不该逼着用户重下 55MB 运行时包。
// 目录里没有就回退到运行时自身，老版本运行时照样能用。
const UI_ROOT = process.env.TT_UI_ROOT || '';
let _dashCache = { mtime: 0, html: '' };
function dashboardHtml() {
  const cands = [UI_ROOT && path.join(UI_ROOT, 'dashboard.html'), path.join(__dirname, 'dashboard.html')]
    .filter(Boolean);
  for (const p of cands) {
    try {
      const st = statSync(p);
      if (_dashCache.path === p && _dashCache.mtime === st.mtimeMs) return _dashCache.html;
      const html = readFileSync(p, 'utf8');
      _dashCache = { path: p, mtime: st.mtimeMs, html };
      return html;
    } catch {}
  }
  return '<!doctype html><meta charset="utf-8"><h1>dashboard.html 缺失</h1><p>安装包不完整，请重新安装。</p>';
}

// Pavo 登录过程状态（登录窗口由用户手动完成，这里只记录进度）
const PAVO_LOGIN = { running: false, startedAt: 0, elapsed: 0, last: null };

// ── MCP（Streamable HTTP，POST/GET/DELETE /mcp）──
// 外部 AI 客户端（WorkBuddy / Claude / Cursor 等）把 http://127.0.0.1:<PORT>/mcp
// 当 MCP 服务器接入即可看到 protocol.mjs 里的全部工具。SDK 按需加载：
// 老运行时缺包时只让 /mcp 报 503，不影响工作台本身启动。
let _mcpSdk = null;
async function loadMcpSdk() {
  if (_mcpSdk) return _mcpSdk;
  try {
    const [{ McpServer }, { StreamableHTTPServerTransport }] = await Promise.all([
      import('@modelcontextprotocol/sdk/server/mcp.js'),
      import('@modelcontextprotocol/sdk/server/streamableHttp.js'),
    ]);
    _mcpSdk = { McpServer, StreamableHTTPServerTransport };
    return _mcpSdk;
  } catch (e) {
    throw new Error('MCP 组件缺失（运行时未更新到 level 5）：' + String((e && e.message) || e).slice(0, 160));
  }
}
const mcpSessions = new Map(); // sessionId -> { server, transport }

function buildMcpServer(McpServer) {
  const s = new McpServer({ name: 'toutiao-ops', version: PROTOCOL_VERSION });
  for (const [name, tool] of Object.entries(TOOLS)) {
    s.tool(name, tool.description, schemaShape(name), async (params) => {
      let r;
      try {
        r = await acquireSlot().then(() => invokeTool(name, params || {})).finally(releaseSlot);
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      const ok = !!(r && r.ok);
      const text = ok
        ? (typeof r.data === 'string' ? r.data : JSON.stringify(r.data ?? {}, null, 2))
        : JSON.stringify(r ?? { ok: false, error: '空返回' }, null, 2);
      return { content: [{ type: 'text', text }], isError: !ok };
    });
  }
  return s;
}

function mcpJson(res, code, payload, extraHeaders = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

async function handleMcp(req, res) {
  let sdk;
  try { sdk = await loadMcpSdk(); }
  catch (e) { return mcpJson(res, 503, { jsonrpc: '2.0', id: null, error: { code: -32000, message: e.message } }); }

  const sidHeader = req.headers['mcp-session-id'];
  const sid = Array.isArray(sidHeader) ? sidHeader[0] : sidHeader;

  try {
    if (req.method === 'POST') {
      let sess = sid ? mcpSessions.get(sid) : null;
      if (sid && !sess) {
        // 未知会话（服务重启/会话过期）：按规范回 404，客户端会自动重新 initialize
        return mcpJson(res, 404, { jsonrpc: '2.0', id: null, error: { code: -32001, message: '会话不存在或已过期，请重新初始化' } });
      }
      if (!sess) {
        const transport = new sdk.StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => { mcpSessions.set(id, { server, transport }); },
        });
        const server = buildMcpServer(sdk.McpServer);
        transport.onclose = () => {
          const id = transport.sessionId;
          if (id) mcpSessions.delete(id);
          try { server.close(); } catch {}
        };
        await server.connect(transport);
        sess = { server, transport };
      }
      await sess.transport.handleRequest(req, res);
      return;
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      const sess = sid ? mcpSessions.get(sid) : null;
      if (!sess) return mcpJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: '缺少有效的 mcp-session-id' } });
      await sess.transport.handleRequest(req, res);
      return;
    }
    return mcpJson(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32000, message: '只支持 POST / GET / DELETE' } }, { Allow: 'POST, GET, DELETE' });
  } catch (e) {
    if (!res.headersSent) return mcpJson(res, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message } });
    try { res.end(); } catch {}
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const route = url.pathname;

  // 小精灵是 tauri://localhost 的独立 webview，取任务表/气泡都算跨域；这里放开只读接口
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Mcp-Session-Id, MCP-Protocol-Version');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }

  function send(obj, code = 200) {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  }

  // MCP Streamable HTTP 端点：独立于 /api/*，由 SDK transport 直接接管 req/res
  if (route === '/mcp') { await handleMcp(req, res); return; }

  try {
    if (route === '/' || route === '/dashboard.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(dashboardHtml());
      return;
    }

    if (route === '/api/status' && req.method === 'GET') return send(getStatus());

    // ── 分析引擎：全量拉数 + 诊断结论（工作台的数据分析/灵感/活动都吃这一份）──
    if (route === '/api/snapshot' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const r = await runScript('snapshot.mjs', ['--account', acct, ...(body.fresh === false ? [] : ['--fresh'])], 240000);
      return send(r);
    }
    if (route === '/api/insights' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      const snap = loadSnapshot(acct);
      if (!snap) return send({ ok: false, error: '还没有数据快照，先点「全量刷新」' });
      try {
        return send(analyzeAccount(acct, { snapshot: snap }));
      } catch (e) {
        return send({ ok: false, error: e.message });
      }
    }
    // 作品明细：从快照读，支持筛选/排序，避免前端重复打接口
    if (route === '/api/works' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      const snap = loadSnapshot(acct);
      if (!snap) return send({ ok: false, error: '没有快照' });
      const items = snap.data?.works?.items || [];
      const type = url.searchParams.get('type') || 'all';
      const sort = url.searchParams.get('sort') || 'time';
      let list = type === 'all' ? items.slice() : items.filter((x) => x.typeKey === type);
      if (sort === 'read') list.sort((a, b) => Number(b.read) - Number(a.read));
      else if (sort === 'ctr') {
        list.sort((a, b) => (Number(b.read) / Math.max(1, Number(b.show))) - (Number(a.read) / Math.max(1, Number(a.show))));
      } else list.sort((a, b) => String(b.publishTime).localeCompare(String(a.publishTime)));
      return send({
        ok: true, total: items.length, count: list.length, fetchedAt: snap.fetchedAt,
        videoTotal: snap.data?.works?.videoTotal || null,
        breakdown: snap.data?.works?.breakdown || null,
        items: list.map((x) => ({ ...x, theme: themeOfWork(x) })),
      });
    }

    // ── 任务表：待办/执行/中断恢复 ──
    if (route === '/api/tasks' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      return send(taskStore.listTasks(acct, {
        status: url.searchParams.get('status') || 'all',
        date: url.searchParams.get('date') || null,
      }));
    }
    if (route === '/api/tasks/sync' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const snap = loadSnapshot(acct);
      let insight = null;
      if (snap) { try { insight = analyzeAccount(acct, { snapshot: snap }); } catch {} }
      const decision = readIntelFile(`decisions/${acct}/${todayStr()}.json`);
      const r = taskStore.syncFrom(acct, { insight, decision });
      return send({ ok: true, ...r });
    }
    if (route === '/api/tasks/update' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      return send(taskStore.updateTask(body.account || 'default', body.id, body.patch || {}));
    }
    if (route === '/api/tasks/run' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const list = taskStore.listTasks(acct).tasks;
      const t = list.find((x) => x.id === body.id || x.key === body.id);
      if (!t) return send({ ok: false, error: '任务不存在' });
      if (t.effort !== 'auto') return send({ ok: false, error: '这条任务需要你手动完成，系统不会代做' });
      const out = await runOneTask(t, acct);
      return send({ ...out, taskId: t.id });
    }
    // ── 本地视频 → 头条草稿：AI 生成好的 mp4 从这里进队列 ──
    // 只存草稿不发布；AI生成声明在上传页自动勾上。
    // 活动自动投稿：先生成预览（不动账号），确认后再发布
    if (route === '/api/activity/preview' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const topic = String(body.topic || '').trim();
      const hashtag = String(body.hashtag || (topic ? `#${topic}#` : '')).trim();
      if (!topic && !hashtag) return send({ ok: false, error: '缺活动名' });
      const r = await runScript(
        'activity-auto.mjs',
        ['--topic', topic, '--hashtag', hashtag, '--seed', String(body.seed || Date.now())],
        90000,
      );
      return send(r);
    }
    if (route === '/api/activity/publish' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const topic = String(body.topic || '').trim();
      const hashtag = String(body.hashtag || (topic ? `#${topic}#` : '')).trim();
      if (!topic && !hashtag) return send({ ok: false, error: '缺活动名' });
      const r = await runScript(
        'activity-auto.mjs',
        ['--topic', topic, '--hashtag', hashtag, '--seed', String(body.seed || Date.now()),
         ...(body.text ? ['--text', String(body.text)] : []), '--publish'],
        300000,
      );
      return send(r);
    }

    if (route === '/api/video/import' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      // 支持两种来源：直接给绝对路径 file；或给 dir=pavo + name（Pavo 生成的片子）
      let filePath = body.file;
      if (!filePath && body.name) {
        const which = body.dir === 'pavo' ? 'pavo-videos' : 'generated-videos';
        filePath = path.join(HOME, '.toutiao-ops', which, path.basename(String(body.name)));
      }
      const r = await importVideoToDraft({
        file: filePath, title: body.title, desc: body.desc, aiLabel: body.aiLabel !== false,
      });
      if (r.ok) {
        // 存草稿 ≠ 放行：默认扣留，等用户在任务单里看过再点「放行」，
        // 否则它下一个窗口就被队列发出去了。
        let hid = null;
        try {
          const ds = await direct.getDrafts('default');
          const hit = (ds.drafts || []).find((d) => String(d.text || '').trim() === r.title);
          if (hit && hit.gid) { hid = String(hit.gid); heldStore.hold(hid); }
        } catch {}
        r.gid = hid;
        r.held = !!hid;
        bubble.say(`视频已存草稿（已扣留待审）：${r.title}`, { kind: 'queue' });
      }
      return send(r);
    }

    // ── 素材同步：素材不在安装包里，由用户手动从素材源拉到本机缓存 ──
    if (route === '/api/media/status' && req.method === 'GET') {
      return send(media.status(__dirname));
    }
    if (route === '/api/media/source' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const src = media.setSource(body.source);
      return send({ ok: true, source: src });
    }
    if (route === '/api/media/sync' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const src = body.source ? media.setSource(body.source) : undefined;
      // 同步在后台跑，立刻返回，前端轮询 /api/media/status 看进度
      media.sync({ bundleRoot: __dirname, source: src, force: !!body.force, only: body.only || null })
        .then((r) => {
          if (!r.ok && r.error) bubble.say(`素材同步没完成：${r.error}`, { kind: 'task' });
          else if (r.ok && !r.skipped) bubble.say('素材已同步完成', { kind: 'task' });
        })
        .catch((e) => bubble.say(`素材同步出错：${String(e.message || e)}`, { kind: 'task' }));
      return send({ ok: true, started: true });
    }

    // ── 浏览器内核：不随包（217MB 太大），用到自动发布时按需下载 ──
    if (route === '/api/browser/status' && req.method === 'GET') {
      return send({
        ok: true,
        ...kernel.kernelStatus(__dirname),
        userDir: kernel.userKernelDir(),
        job: globalThis.__ttKernelJob || null,
      });
    }
    if (route === '/api/browser/install' && req.method === 'POST') {
      const job = globalThis.__ttKernelJob;
      if (job && job.running) return send({ ok: true, started: true, already: true });

      const dir = kernel.ensureUserKernelDir();
      const log = [];
      const state = {
        running: true, ok: false, error: null, lines: log,
        host: null, gotMB: 0, totalMB: 0,
      };
      globalThis.__ttKernelJob = state;
      const push = (s) => { log.push(String(s).slice(0, 300)); if (log.length > 80) log.shift(); };

      // 版本与包名都从 playwright-core 的 browsers.json 取，升级驱动不用改这里
      let headlessRev = '1255', fullRev = '1255', browserVersion = '';
      try {
        const j = JSON.parse(readFileSync(path.join(__dirname, 'node_modules', 'playwright-core', 'browsers.json'), 'utf8'));
        const h = (j.browsers || []).find((x) => x.name === 'chromium-headless-shell');
        const c = (j.browsers || []).find((x) => x.name === 'chromium');
        if (h) { headlessRev = h.revision; browserVersion = h.browserVersion; }
        if (c) { fullRev = c.revision; browserVersion = c.browserVersion; }
      } catch {}
      const plat = (() => {
        if (process.platform === 'darwin') return process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
        if (process.platform === 'win32') return 'win64';
        return process.arch === 'arm64' ? 'linux-arm64' : 'linux';
      })();

      // 两套内核都要装：
      //   headless shell 给工作台抓取用；完整 Chromium 给 CLI 发视频用。
      //   只有前者时，发视频会报 Executable doesn't exist at .../chromium-1255/.../Google Chrome for Testing.app
      const specs = [
        {
          key: 'headless', label: '无头内核', pkg: `chrome-headless-shell-${plat}.zip`,
          target: `chromium_headless_shell-${headlessRev}`, totalMB: 101,
          execRel: path.join(`chrome-headless-shell-${plat}`,
            process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'),
          ready: (d) => kernel.kernelReady(d),
        },
        {
          key: 'full', label: '完整 Chromium（发视频用）', pkg: `chrome-${plat}.zip`,
          target: `chromium-${fullRev}`, totalMB: 203,
          execRel: process.platform === 'darwin'
            ? path.join(`chrome-${plat}`, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
            : path.join(`chrome-${plat}`, process.platform === 'win32' ? 'chrome.exe' : 'chrome'),
          ready: (d) => kernel.fullChromiumReady(d),
        },
      ];

      // 下载源顺序：用户指定 → 国内镜像 → 官方。
      // 用 curl 而不是 Playwright 自带下载器：后者不读系统代理，国内直连会一直挂着。
      const hosts = [
        process.env.PLAYWRIGHT_DOWNLOAD_HOST,
        'https://cdn.npmmirror.com/binaries/playwright',
        'https://cdn.playwright.dev',
      ].filter((v, i, a) => v && a.indexOf(v) === i);

      const rmrf = (p) => { try { rmSync(p, { recursive: true, force: true }); } catch {} };
      const run = (cmd, argv, opts = {}) => new Promise((resolve) => {
        const c = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
        let err = '';
        c.stdout.on('data', (d) => push(d.toString().trim()));
        c.stderr.on('data', (d) => { err += d; push(d.toString().trim()); });
        c.on('error', (e) => resolve({ code: -1, err: String(e.message || e) }));
        c.on('close', (code) => resolve({ code, err }));
      });

      (async () => {
        const missing = [];
        for (const spec of specs) {
          const target = path.join(dir, spec.target);
          if (spec.ready(dir)) { push(`${spec.label}已就绪，跳过`); continue; }
          const zip = path.join(os.tmpdir(), `tt-kernel-${spec.key}-${Date.now()}.zip`);
          let done = false;
          for (const host of hosts) {
            state.host = host;
            state.totalMB = spec.totalMB;
            const url = `${host}/builds/cft/${browserVersion}/${plat}/${spec.pkg}`;
            push(`${spec.label}：下载源 ${host}`);
            push(url);
            // 每秒报一次已下载大小，界面能看出在动
            try { unlinkSync(zip); } catch {}
            const tick = setInterval(() => {
              try {
                state.gotMB = Math.round(statSync(zip).size / 1048576);
              } catch {}
            }, 1000);
            const r = await run('curl', ['-fL', '--retry', '2', '--connect-timeout', '20',
              '--speed-time', '60', '--speed-limit', '4096', '-o', zip, url]);
            clearInterval(tick);
            if (r.code !== 0) { push(`这个源没下成（curl exit ${r.code}），换下一个`); continue; }
            try { state.gotMB = Math.round(statSync(zip).size / 1048576); } catch {}

            push('下载完成，开始解压…');
            rmrf(target);
            mkdirSync(target, { recursive: true });
            const uz = await run('unzip', ['-q', '-o', zip, '-d', target]);
            if (uz.code !== 0) { push('解压失败，换下一个源'); continue; }
            try { writeFileSync(path.join(target, 'INSTALLATION_COMPLETE'), ''); } catch {}
            try { chmodSync(path.join(target, spec.execRel), 0o755); } catch {}
            try { unlinkSync(zip); } catch {}

            if (spec.ready(dir)) { done = true; break; }
            push('解压后仍未识别到内核，换下一个源');
          }
          state.gotMB = 0;
          state.totalMB = 0;
          if (!done) missing.push(spec.label);
        }
        state.running = false;
        state.ok = missing.length === 0;
        if (!state.ok) {
          state.error = `以下组件没下下来：${missing.join('、')}。可检查网络，或用 PLAYWRIGHT_DOWNLOAD_HOST 指定镜像后重试。`;
          bubble.say('浏览器组件没下下来：' + state.error, { kind: 'task' });
        } else {
          bubble.say('浏览器组件已就绪，扫码登录与自动发布都可用', { kind: 'task' });
        }
      })();

      return send({ ok: true, started: true, dir });
    }

    // ── 图文配乐视频：本地合成，不花积分 ──
    // 素材清单：工作台已有图片 + ~/.toutiao-ops/music/ 下用户自己放的音乐/音效
    if (route === '/api/video/assets' && req.method === 'GET') {
      return send({ ok: true, ...composeAssets() });
    }
    // 字幕自动生成：给主题（可空）就出标题+整段字幕，字不用用户自己写
    if (route === '/api/video/script' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const seed = Number(body.seed) || Date.now();
      let topic = String(body.topic || '').trim();
      if (!topic && body.image) topic = scriptCopy.topicFromImage(String(body.image));
      try {
        const s = scriptCopy.writeScript(topic, seed, Number(body.lines) || 4);
        return send({ ok: true, topic, ...s });
      } catch (e) {
        return send({ ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
    // 合成 30 秒 mp4，落到 generated-videos/，返回路径供预览/存草稿
    if (route === '/api/video/compose' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const images = Array.isArray(body.images) ? body.images : [];
      const lines = Array.isArray(body.lines) ? body.lines : [];
      const motion = MOTION_IDS.includes(String(body.motion || '')) ? String(body.motion) : '';
      // 选动态背景时不需要图片：画面由程序逐帧画出来
      if (!images.length && !motion) return send({ ok: false, error: '至少选一张画面，或选一个动态背景' });
      if (!lines.length) return send({ ok: false, error: '至少写一句字幕' });
      const dir = path.join(HOME, '.toutiao-ops', 'generated-videos');
      try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch {}
      const stamp = Date.now();
      const out = path.join(dir, `配乐视频-${stamp}.mp4`);
      // 配音与自动配乐默认都开：声音、音乐都由系统负责（系统语音朗读 + 五声音阶程序化创作），
      // 用户显式关掉才退回无声/自选音乐。
      const narrate = body.narrate !== false;
      const autoMusic = body.autoMusic !== false;
      const args = [
        '--images', motion ? '' : images.join(','),
        '--lines', lines.join('|'),
        '--title', String(body.title || ''),
        '--music', String(body.music || ''),
        '--out', out,
        '--duration', String(Math.max(5, Math.min(
          String(body.sound || '') ? 1800 : 180, Number(body.duration) || 30))),
      ];
      if (motion) args.push('--motion', motion);
      // 白噪音模式：循环助眠音轨，不带朗读/配乐
      const sound = String(body.sound || '');
      if (sound) {
        args.push('--sound', sound);
        args.push('--loop', String(Math.max(2, Math.min(30, Number(body.loop) || 6))));
        if (body.soundFile) args.push('--sound-file', String(body.soundFile));
        if (body.seed) args.push('--seed', String(Number(body.seed)));
      } else {
        if (narrate) args.push('--narrate');
        if (autoMusic) args.push('--auto-music');
        if (body.voice) args.push('--voice', String(body.voice));
        if (body.mood === 'calm' || body.mood === 'folk') args.push('--mood', body.mood);
      }
      const r = await runCompose(args);
      if (r.ok) {
        const au = r.audio || {};
        const bits = [body.title || '未命名', `${r.duration}秒`];
        if (sound) bits.push(au.name || '助眠音');
        else {
          if (au.narrated) bits.push('已配音');
          if (au.music === 'auto-created') bits.push('系统配乐');
        }
        bubble.say(`视频做好了：${bits.join(' · ')}`, { kind: 'task', ttl: 10000 });
      }
      return send({ ...r, file: out });
    }

    // ── 白噪音音效清单 ──
    if (route === '/api/whitenoise/list' && req.method === 'GET') {
      return send({ ok: true, sounds: listWhitenoise() });
    }

    // ── 动态背景风格清单（画面由程序逐帧生成，不读图片） ──
    if (route === '/api/video/motions' && req.method === 'GET') {
      return send({ ok: true, motions: MOTION_STYLES });
    }

    // ── 素材库：底景 / 元素 / 音层 / 配方，全部是 assets/ 下的独立文件 ──
    // 出片只做"拼装"，不再实时绘制；素材更新 = 换文件 + 重跑 tools/bake.mjs。
    if (route === '/api/whitenoise/library' && req.method === 'GET') {
      const idx = loadBakedIndex(__dirname);
      const mf = readManifest();
      const ms = media.status(__dirname);
      return send({
        ok: !!idx,
        baked: !!idx,
        frame: idx ? idx.frame : null,
        scenes: idx ? idx.scenes.map((s) => ({ id: s.id, name: s.name, sec: s.sec })) : [],
        elements: idx ? idx.elements.map((e) => ({ id: e.id, name: e.name, blend: e.blend, default: e.default })) : [],
        sounds: idx ? idx.sounds.map((s) => ({ id: s.id, name: s.name, class: s.class, default: s.default, sec: s.sec })) : [],
        recipes: mf ? mf.recipes : [],
        // 素材缺失时前端要能直接引导用户去同步，而不是只看到空列表
        media: { source: ms.source, present: ms.present, total: ms.total, missingCount: ms.missingCount, bytes: ms.bytes, bytesTotal: ms.bytesTotal },
      });
    }
    // ── 按配方出片：底景 + 元素层 + 音层，纯 ffmpeg 拼装 ──
    if (route === '/api/whitenoise/render' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const idx = loadBakedIndex(__dirname);
      if (!idx) {
        const ms = media.status(__dirname);
        return send({
          ok: false,
          error: ms.missingCount ? `素材还没同步（缺 ${ms.missingCount}/${ms.total} 个文件），请先在「素材」里点同步` : '素材还没烘焙，先在构建机跑 node tools/bake.mjs',
          media: { present: ms.present, total: ms.total, missingCount: ms.missingCount, source: ms.source },
        }, 500);
      }
      const duration = Math.max(5, Math.min(1800, Number(body.duration) || 180));
      const mf = readManifest();
      let scene = String(body.scene || '');
      let elements = Array.isArray(body.elements) ? body.elements : null;
      let sounds = Array.isArray(body.sounds) ? body.sounds : null;
      let recipeName = '';
      // 给 recipe 就按配方来，否则用 body 里的散装组合
      if (body.recipe && mf) {
        const key = String(body.recipe);
        const rc = (mf.recipes || []).find((r) => r.id === key || r.name === key);
        if (!rc) return send({ ok: false, error: '没有这个配方：' + body.recipe });
        scene = rc.scene;
        elements = (rc.elements || []).map((e) => ({ id: e.id, level: e.level ?? 0.6 }));
        sounds = (rc.stems || rc.sounds || []).map((s) => ({ id: s.id, gain: s.level ?? s.gain ?? 0.8 }));
        recipeName = rc.name || rc.id;
      }
      if (!scene) return send({ ok: false, error: '缺少底景' });

      // 素材本体不在安装包里时，先确认出片真正要用的文件都在本地。
      // 否则底层会抛「文件缺失」，用户看到的是路径而不是「去同步素材」。
      const need = [];
      const sceneHit = (idx.scenes || []).find((s) => s.id === scene);
      if (sceneHit) need.push({ rel: `assets/baked/${path.basename(sceneHit.path)}`, name: sceneHit.name || scene });
      for (const e of elements || []) {
        const hit = (idx.elements || []).find((x) => x.id === e.id);
        if (hit) need.push({ rel: `assets/baked/${path.basename(hit.path)}`, name: hit.name || e.id });
      }
      for (const s of sounds || []) {
        const hit = (idx.sounds || []).find((x) => x.id === s.id);
        if (hit) need.push({ rel: `assets/baked/${path.basename(hit.path)}`, name: hit.name || s.id });
      }
      const lack = need.filter((n) => !media.exists(n.rel, __dirname));
      if (lack.length) {
        const ms = media.status(__dirname);
        return send({
          ok: false,
          error: `这条配方缺 ${lack.length} 个素材文件（例如「${lack[0].name}」），请先到「素材」里同步`,
          needSync: true,
          missing: lack.map((n) => n.name).slice(0, 8),
          media: { present: ms.present, total: ms.total, missingCount: ms.missingCount, source: ms.source },
        });
      }

      const dir = path.join(HOME, '.toutiao-ops', 'generated-videos');
      try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch {}
      const stamp = Date.now();
      const label = (recipeName || scene).replace(/[\\/:*?"<>|]/g, '');
      const out = path.join(dir, `助眠-${label}-${stamp}.mp4`);
      const ffmpeg = resolveFfmpeg(__dirname);
      try {
        const r = await assemble({
          root: __dirname, ffmpeg, scene,
          elements: elements || [], sounds: sounds || [],
          duration, out,
          bitrate: Number(body.bitrate) || 0,
        });
        const base = path.basename(out);
        bubble.say(`助眠视频好了：${label} · ${Math.round(duration / 60)} 分钟`, { kind: 'task', ttl: 10000 });
        return send({ ok: true, ...r, name: base, recipeName,
          url: '/api/video/file?name=' + encodeURIComponent(base) });
      } catch (e) {
        return send({ ok: false, error: String(e && e.message ? e.message : e) }, 500);
      }
    }
    // ── 白噪音合集：一次生成一组助眠视频（每种音效一条），可选存草稿 ──
    // 每条都是同一批画面 + 自动配的标题/字幕 + 循环音效，整套不花积分。
    if (route === '/api/whitenoise/collection' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const sounds = Array.isArray(body.sounds) && body.sounds.length
        ? body.sounds : listWhitenoise().map((s) => s.id);
      const images = Array.isArray(body.images) ? body.images : [];
      // motion: auto（默认，按音效自动配画面）/ none（用图片）/ 具体风格 id
      const motionMode = String(body.motion || 'auto');
      const staticOnly = motionMode === 'none';
      if (staticOnly && !images.length) return send({ ok: false, error: '用图片当画面时至少要选一张' });
      const duration = Math.max(5, Math.min(1800, Number(body.duration) || 180));
      const loop = Math.max(2, Math.min(30, Number(body.loop) || 6));
      const soundFile = String(body.soundFile || '');
      // 用了自定义素材，声音都一样，只出一条即可，不必每种系统音效重复生成
      const targets = soundFile ? [{ id: sounds[0] || 'pink', name: '自定义素材' }]
        : sounds.map((s) => ({ id: s, name: (listWhitenoise().find((x) => x.id === s) || {}).name || s }));
      const dir = path.join(HOME, '.toutiao-ops', 'generated-videos');
      try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch {}
      const stamp = Date.now();
      const results = [];

      // 素材拼装路径：底景 + 元素层 + 音层，全程 ffmpeg，不依赖 Swift/Python
      const idx = loadBakedIndex(__dirname);
      const mf = readManifest();
      if (idx && !staticOnly && !soundFile) {
        const ffmpeg = resolveFfmpeg(__dirname);
        const bySound = buildRecipeIndex(mf, idx);
        for (const { id: s, name } of targets) {
          const hit = bySound.get(s);
          // 配方里 scene 是 id 字符串，直接取；没命中配方就按音效兜底映射
          const sceneId = hit ? String(hit.scene)
            : (MOTION_BY_SOUND[s] || idx.scenes[0].id);
          const elements = hit ? hit.elements || [] : [];
          const sounds2 = hit ? hit.stems || [] : [{ id: s, gain: 0.9 }];
          const label = s;
          const out = path.join(dir, `助眠-${label}-${sceneId}-${stamp}.mp4`);
          try {
            const r = await assemble({
              root: __dirname, ffmpeg, scene: sceneId,
              elements, sounds: sounds2, duration, out,
            });
            results.push({ sound: s, name, title: `${name} · 助眠白噪音`,
              motion: sceneId, recipe: hit ? hit.id : '', ...r, file: out });
          } catch (e) {
            results.push({ sound: s, name, ok: false, error: String(e && e.message ? e.message : e) });
          }
        }
        const made0 = results.filter((r) => r.ok).length;
        bubble.say(`白噪音合集做好了：${made0}/${results.length} 条`, { kind: 'task', ttl: 12000 });
        return send({ ok: made0 > 0, made: made0, total: results.length, engine: 'ffmpeg-assets', results });
      }

      // 兜底：用图片或用户自定义音效时走老链路（需要构建机上的 python/swift）
      for (let i = 0; i < targets.length; i++) {
        const s = targets[i].id;
        const name = targets[i].name;
        const title = `${name} · 助眠白噪音`;
        const lines = [`${name}，静静听着`, '让心慢慢安静下来', '关掉杂念，好好休息', '祝你有个好梦'];
        const label = soundFile ? 'custom' : s;
        const motion = staticOnly ? ''
          : (motionMode === 'auto' ? (MOTION_BY_SOUND[s] || 'aurora') : motionMode);
        const out = path.join(dir, `助眠-${label}-${motion ? motion + '-' : ''}${stamp}.mp4`);
        const args = ['--images', motion ? '' : images.join(','), '--lines', lines.join('|'),
          '--title', title, '--music', '', '--out', out,
          '--duration', String(duration), '--sound', s, '--loop', String(loop)];
        if (motion) args.push('--motion', motion);
        if (soundFile) args.push('--sound-file', soundFile);
        const r = await runCompose(args);
        results.push({ sound: s, name, title, motion: motion || 'static', ...r,
          file: r.ok ? out : undefined });
      }
      const made = results.filter((r) => r.ok).length;
      bubble.say(`白噪音合集做好了：${made}/${results.length} 条`, { kind: 'task', ttl: 12000 });
      return send({ ok: made > 0, made, total: results.length, results });
    }
    // ── 纯音频：白噪音存成 mp3，可直接发头条「音频」体裁（音频播放单独算收益） ──
    if (route === '/api/whitenoise/audio' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const soundId = String(body.sound || 'pink');
      const meta = listWhitenoise().find((x) => x.id === soundId) || { id: soundId, name: soundId };
      const duration = Math.max(10, Math.min(3600, Number(body.duration) || 180));
      const loop = Math.max(2, Math.min(30, Number(body.loop) || 6));
      const dir = path.join(HOME, '.toutiao-ops', 'generated-videos');
      try { if (!existsSync(dir)) mkdirSync(dir, { recursive: true }); } catch {}
      const stamp = Date.now();
      const wav = path.join(dir, `.wav-${stamp}.wav`);
      const out = path.join(dir, `白噪音-${meta.id}-${stamp}.mp3`);
      const idx = loadBakedIndex(__dirname);
      const baked = idx ? (idx.sounds || []).find((x) => x.id === soundId) : null;
      // 优先用烘焙好的音层 wav（纯文件，不依赖 python）
      let okWav = false;
      if (baked) {
        try { copyFileSync(baked.path, wav); okWav = existsSync(wav); } catch { okWav = false; }
      }
      if (!okWav) {
        okWav = await new Promise((resolve) => {
          const inv = pyInvocation(__dirname, 'noise',
            ['--sound', soundId, '--duration', String(loop), '--loop', String(loop), '--out', wav]);
          const c = spawn(inv.cmd, inv.argv, { cwd: __dirname, env: inv.env });
          c.on('error', () => resolve(false));
          c.on('close', (code) => resolve(code === 0 && existsSync(wav)));
        });
      }
      if (!okWav) return send({ ok: false, error: '音效生成失败' });
      // 再用 ffmpeg 循环铺满目标时长并转 mp3（音频平台认 mp3）
      const ffmpeg = resolveFfmpeg(__dirname);
      const okMp3 = await new Promise((resolve) => {
        const c = spawn(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error',
          '-stream_loop', '-1', '-i', wav, '-t', String(duration),
          '-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', out],
          { cwd: __dirname, env: process.env });
        c.on('error', () => resolve(false));
        c.on('close', (code) => resolve(code === 0 && existsSync(out)));
      });
      try { if (existsSync(wav)) unlinkSync(wav); } catch {}
      if (!okMp3) return send({ ok: false, error: '音频转码失败' });
      const base = path.basename(out);
      bubble.say(`音频好了：${meta.name} · ${Math.round(duration / 60)} 分钟`, { kind: 'task', ttl: 8000 });
      return send({
        ok: true, name: base, path: out, size: statSync(out).size,
        duration, sound: soundId, label: meta.name,
        url: '/api/video/file?name=' + encodeURIComponent(base),
      });
    }

    // 草稿封面是头条私有图（image-tt-private），浏览器直连 403。
    // 这里带登录 cookie + Referer 代取，前端 <img> 走本地代理就能显示。
    if (route === '/api/draft/image' && req.method === 'GET') {
      const imgUrl = url.searchParams.get('url') || '';
      const acct = url.searchParams.get('account') || 'default';
      const r = await direct.fetchPrivateImage(acct, imgUrl);
      if (!r.ok) return send({ ok: false, error: r.error }, 404);
      res.writeHead(200, { 'Content-Type': r.contentType, 'Cache-Control': 'public, max-age=600' });
      res.end(r.bytes);
      return;
    }
    // 工作台 images 下的图片素材，给合成选择器预览（只允许文件名，防目录穿越）
    if (route === '/api/video/image' && req.method === 'GET') {
      const name = path.basename(url.searchParams.get('name') || '');
      const file = media.resolve(`images/${name}`, __dirname);
      if (!name || !file || !existsSync(file)) return send({ ok: false, error: '图片不存在' }, 404);
      const ext = path.extname(name).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' });
      createReadStream(file).pipe(res);
      return;
    }
    // 本地生成的视频：读出来给前端 <video> 预览（generated-videos 或 pavo-videos）
    if (route === '/api/video/file' && req.method === 'GET') {
      const name = url.searchParams.get('name') || '';
      const which = url.searchParams.get('dir') === 'pavo' ? 'pavo-videos' : 'generated-videos';
      const dir = path.join(HOME, '.toutiao-ops', which);
      const file = path.join(dir, path.basename(name));
      if (!name || !existsSync(file)) return send({ ok: false, error: '文件不存在' }, 404);
      const stat = statSync(file);
      const range = req.headers.range;
      const m = range ? /bytes=(\d+)-(\d*)/.exec(range) : null;
      if (m) {
        // 浏览器 <video> 拖动进度条要走 206 分段，头只能发一次
        const start = parseInt(m[1], 10);
        const end = m[2] ? Math.min(parseInt(m[2], 10), stat.size - 1) : stat.size - 1;
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1,
          'Accept-Ranges': 'bytes',
        });
        createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Type': 'video/mp4',
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-cache',
        });
        createReadStream(file).pipe(res);
      }
      return;
    }

    // ===== Pavo AI 免费文生视频通道 =====
    // 登录态：持久 profile 自动缓存；登录由用户在弹窗里手动完成
    if (route === '/api/pavo/status' && req.method === 'GET') {
      const st = await loadPavo()
        .then((m) => m.pavoStatus())
        .catch((e) => ({ ok: false, loggedIn: false, error: String(e.message || e) }));
      return send({ ...st, loginRunning: PAVO_LOGIN.running, loginElapsed: PAVO_LOGIN.elapsed, loginLast: PAVO_LOGIN.last });
    }
    if (route === '/api/pavo/login' && req.method === 'POST') {
      if (PAVO_LOGIN.running) return send({ ok: true, running: true, hint: '登录窗口已打开，请在弹出的浏览器里完成登录' });
      PAVO_LOGIN.running = true;
      PAVO_LOGIN.startedAt = Date.now();
      loadPavo()
        .then((m) => m.pavoLogin({ onStatus: (s) => { PAVO_LOGIN.elapsed = s.elapsed; } }))
        .then((r) => { PAVO_LOGIN.last = r; })
        .catch((e) => { PAVO_LOGIN.last = { ok: false, error: String(e.message || e) }; })
        .finally(() => { PAVO_LOGIN.running = false; });
      return send({ ok: true, running: true, hint: '已打开登录窗口，请在浏览器里用手机验证码或微信登录' });
    }
    if (route === '/api/pavo/generate' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return send({ ok: false, error: '缺少提示词' });
      const dur = Math.max(5, Math.min(60, Number(body.duration) || 10));
      const full = `${prompt}\n\n要求：文生视频，横屏 16:9，纪实摄影/历史人文风格，清晰度高，时长尽量 ${dur} 秒，无字幕水印，无敏感内容。`;
      bubble.say('正在用 Pavo 生成视频，可能要 1-5 分钟…', { kind: 'task', ttl: 6000 });
      let r;
      try {
        const pv = await loadPavo();
        r = await pv.pavoGenerate({ prompt: full, timeoutMs: Math.max(180000, dur * 30000) });
      } catch (e) {
        // 外部用户机器上可能没有 Playwright 自带内核：给出明确提示，而不是 500
        const msg = String((e && e.message) || e);
        const noBrowser = /NO_BROWSER|Executable doesn't exist|playwright install|browserType\.launch|Chromium|Cannot find package/i.test(msg);
        return send({
          ok: false,
          reason: noBrowser ? 'no_browser' : 'failed',
          error: noBrowser
            ? '这台机器没有可用的浏览器内核，Pavo 视频生成暂不可用（其他功能不受影响）'
            : msg.slice(0, 200),
        });
      }
      if (r.ok) {
        bubble.say(`Pavo 视频生成好了（${Math.round((r.size || 0) / 1048576)}MB）`, { kind: 'task', ttl: 10000 });
        return send({ ok: true, file: r.file, name: path.basename(r.file), size: r.size, pageUrl: r.pageUrl });
      }
      if (r.reason === 'need_manual_login') {
        return send({ ok: false, reason: 'need_manual_login', error: 'Pavo 登录已失效，请点「打开登录窗口」重新登录一次', pageUrl: r.pageUrl });
      }
      return send({ ok: false, reason: r.reason || 'failed', error: r.error || r.hint || '生成失败', pageUrl: r.pageUrl, mediaUrl: r.mediaUrl });
    }
    if (route === '/api/pavo/videos' && req.method === 'GET') {
      const dir = path.join(HOME, '.toutiao-ops', 'pavo-videos');
      let list = [];
      try {
        if (existsSync(dir)) {
          list = readdirSync(dir)
            .filter((f) => /\.mp4$/i.test(f))
            .map((f) => {
              let size = 0, mtime = 0;
              try { const s = statSync(path.join(dir, f)); size = s.size; mtime = s.mtimeMs; } catch {}
              return { name: f, size, mtime, url: '/api/video/file?dir=pavo&name=' + encodeURIComponent(f) };
            })
            .sort((a, b) => b.mtime - a.mtime);
        }
      } catch {}
      return send({ ok: true, videos: list });
    }

    if (route === '/api/drafts/hold' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));      const gid = String(body.gid || '');
      if (!gid) return send({ ok: false, error: '缺少 gid' });
      const r = body.hold === false ? heldStore.release(gid) : heldStore.hold(gid);
      return send({ ok: true, ...r, gid, held: heldStore.readHeld().includes(gid) });
    }

    // 手动把一条草稿从队列里移除：直接删掉头条草稿（队列来自草稿箱，删了就彻底不发）。
    if (route === '/api/drafts/remove' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const gid = String(body.gid || '');
      if (!gid) return send({ ok: false, error: '缺少 gid' });
      const acct = String(body.account || 'default');
      const dtype = Number(body.draftType || 1);
      const r = await direct.deleteDraft(acct, gid, dtype);
      if (r.ok) {
        heldStore.release(gid);       // 顺手清掉扣留标记，避免残留
        bubble.say(`已从队列移除一条草稿`, { kind: 'queue' });
      }
      return send({ ok: !!r.ok, ...r, gid });
    }

    // 可用的系统中文音色（系统负责找，用户不用自己装）
    if (route === '/api/video/voices' && req.method === 'GET') {
      let voices = [
        { id: 'Tingting', name: '婷婷 · 女声（标准普通话）' },
        { id: 'Meijia', name: '美佳 · 女声（台湾）' },
        { id: 'Reed', name: 'Reed · 男声（大陆）' },
        { id: 'Rocko', name: 'Rocko · 男声（大陆）' },
        { id: 'Eddy', name: 'Eddy · 男声（大陆）' },
      ];
      try {
        const out = execFileSync('say', ['-v', '?'], { encoding: 'utf8' });
        const have = new Set(out.split('\n').map((l) => l.trim().split(/\s+/)[0]));
        voices = voices.filter((v) => have.has(v.id));
      } catch {}
      if (!voices.length) voices = [{ id: 'Tingting', name: '婷婷 · 女声' }];
      return send({ ok: true, voices });
    }

    // ── 小精灵冒泡：任务进程写、精灵窗口轮询读 ──
    if (route === '/api/sprite/bubble' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after') || 0);
      return send({ ok: true, bubble: bubble.bubbleSince(after) });
    }
    if (route === '/api/sprite/say' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      return send(bubble.say(body.text, { kind: body.kind, ttl: body.ttl }));
    }
    if (route === '/api/tasks/delete' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      return send(taskStore.deleteTask(body.account || 'default', body.id));
    }

    if (route === '/api/tasks/recover' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const r = taskStore.recover(acct);
      // 恢复完立刻在后台续跑，否则任务只是从 running 变回 pending，还是没人执行
      if (r.count) resumeAutoTasks(acct).catch((e) => console.log('[tasks] 续跑异常：' + e.message));
      return send({ ok: true, ...r, resuming: r.count > 0 });
    }

    // AI 决策台：直接读本地 JSON，不占浏览器串行锁
    if (route === '/api/brain/registry' && req.method === 'GET') {
      return send({ ok: true, data: readIntelFile('registry.json') });
    }
    if (route === '/api/brain/profile' && req.method === 'GET') {
      const a = url.searchParams.get('account') || 'default';
      return send({ ok: true, data: readIntelFile(`accounts/${a}/profile-latest.json`) });
    }
    if (route === '/api/brain/decision' && req.method === 'GET') {
      const date = url.searchParams.get('date') || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const acct = url.searchParams.get('account') || 'default';
      let data = readIntelFile(`decisions/${acct}/${date}.json`);
      if (!data && acct === 'default') data = readIntelFile(`decisions/${date}.json`); // 兼容旧全局文件
      return send({ ok: true, data });
    }
    if (route === '/api/brain/execution' && req.method === 'GET') {
      const date = url.searchParams.get('date') || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const account = url.searchParams.get('account') || 'default';
      return send({ ok: true, data: getExecution(date, account), runtime: getRuntimeConfig() });
    }
    if (route === '/api/brain/execution/log' && req.method === 'GET') {
      return send({ ok: true, text: getExecutionLog(Number(url.searchParams.get('lines') || 30)) });
    }
    if (route === '/api/brain/review' && req.method === 'POST') {
      const body = await readBody(req);
      const date = body.date || new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
      const acct = body.account || 'default';
      let rel = `decisions/${acct}/${date}.json`;
      let d = readIntelFile(rel);
      if (!d && acct === 'default') { // 旧全局文件：读到后迁移到按账号目录
        const oldRel = `decisions/${date}.json`;
        d = readIntelFile(oldRel);
        if (d) { try { unlinkSync(path.join(INTEL_DIR, oldRel)); } catch {} }
      }
      if (!d) return send({ ok: false, error: '未找到当日策略' }, 404);
      d.account = acct;
      d.status = body.status === 'approved' ? 'approved' : 'rejected';
      d.reviewedAt = new Date().toISOString();
      if (body.note) d.reviewNote = body.note;
      writeFileSync(path.join(INTEL_DIR, rel), JSON.stringify(d, null, 2));
      // 批准即联动执行层：生成发布计划、选题池、互动/复盘配置（不立即发内容）
      let linkage = null;
      if (d.status === 'approved') {
        try {
          linkage = executeStrategy({ date, account: acct });
        } catch (e) { linkage = { ok: false, error: e.message }; }
      }
      return send({ ok: true, status: d.status, date, account: acct, linkage });
    }

    if (route === '/api/session/log' && req.method === 'GET') {
      const n = Math.min(Number(url.searchParams.get('lines') || 40), 200);
      return send({ ok: true, text: readLines(SESSION_LOG, n) });
    }

    if (route === '/api/session/check' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const r = await runScript('session-check.mjs', ['--quiet'], 120000, { TT_ACCOUNT: body.account || 'default' });
      return send({ ok: r.ok !== false, result: r, health: getStatus().health });
    }

    // ── 扫码登录（工作台内嵌头条登录页二维码）──
    const QR_STATUS = (acct) => path.join(HOME, '.toutiao-ops/accounts', acct || 'default', 'qr-status.json');
    const QR_PID = path.join(HOME, '.toutiao-ops/qr-login.pid');

    if (route === '/api/auth/qr/start' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      // 已在跑则复用
      try {
        const pid = parseInt(readFileSync(QR_PID, 'utf8').trim(), 10);
        process.kill(pid, 0);
        return send({ ok: true, msg: '扫码流程进行中', pid });
      } catch {}
      const child = spawn(process.execPath, [path.join(__dirname, 'auth-qr.mjs')], {
        cwd: __dirname, detached: true, stdio: 'ignore',
        env: { ...process.env, TT_ACCOUNT: acct },
      });
      child.unref();
      try { writeFileSync(QR_PID, String(child.pid)); } catch {}
      return send({ ok: true, pid: child.pid, account: acct });
    }

    if (route === '/api/auth/qr/status' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      let st = null;
      try { st = JSON.parse(readFileSync(QR_STATUS(acct), 'utf8')); } catch {}
      // 进程结束后状态文件超过 200s 未更新且仍处等待态 → 视为过期
      if (st && (st.phase === 'waiting' || st.phase === 'scanned') && Date.now() - st.ts > 200000) {
        st = { ...st, phase: 'expired', note: '等待超时，请重新开始扫码' };
      }
      return send({ ok: true, status: st });
    }

    if (route === '/api/auth/qr/stop' && req.method === 'POST') {
      try {
        const pid = parseInt(readFileSync(QR_PID, 'utf8').trim(), 10);
        process.kill(pid, 'SIGTERM');
      } catch {}
      return send({ ok: true });
    }

    // ── 桌面小精灵浮层桥：网页端请求弹 toast / 小窗 / 悬浮菜单 ──
    // 写入 window-request.json，由 Tauri 轮询后展示（网页本身无权直接调 IPC）
    if (route === '/api/window/notify' && req.method === 'POST') {
      const body = await readBody(req);
      const reqObj = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        type: ['toast', 'browser', 'menu', 'addacct', 'compose'].includes(body.type) ? body.type : 'toast',
        message: body.message || '',
        kind: body.kind || '',
        action: body.action || 'draft',
        title: body.title || '',
        content: body.content || '',
        cover: body.cover || null,
        route: body.route || 'home',
        url: body.url || null,
        account: body.account || 'default',
        reason: body.reason || '',
        status: 'pending',
        createdAt: Math.floor(Date.now() / 1000),
      };
      try {
        writeFileSync(path.join(HOME, '.toutiao-ops/window-request.json'), JSON.stringify(reqObj, null, 2));
        return send({ ok: true, data: reqObj });
      } catch (e) { return send({ ok: false, error: e.message }); }
    }

    // 查询最近一次窗口请求的处理状态：桌面端轮询到后会把 status 改成 opened。
    // 前端据此判断「原生登录小窗是否真的打开了」，没打开就走原扫码兜底。
    if (route === '/api/window/request' && req.method === 'GET') {
      try {
        const d = JSON.parse(readFileSync(path.join(HOME, '.toutiao-ops/window-request.json'), 'utf8'));
        return send({ ok: true, data: d });
      } catch { return send({ ok: true, data: null }); }
    }

    // 统一协议清单（含 JSON Schema，供工作台动态渲染表单）
    if (route === '/api/tools' && req.method === 'GET') {
      return send({
        ok: true,
        version: PROTOCOL_VERSION,
        count: Object.keys(listTools(false)).length,
        check: checkProtocol(),
        tools: listTools(true),
      });
    }

    // 通用工具调用：覆盖全部 20 个 MCP 工具，串行执行避免浏览器 profile 冲突
    if (route === '/api/invoke' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.name) return send({ ok: false, error: '缺少工具名' }, 400);
      const result = await acquireSlot().then(() => invokeTool(body.name, body.params)).finally(releaseSlot);
      return send(result);
    }

    // ── HTTP 直连数据（秒级，不占浏览器串行锁）──
    if (route === '/api/data/overview' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      return send(await direct.getOverview(acct));
    }
    if (route === '/api/data/income' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      return send(await direct.getIncome(acct));
    }
    if (route === '/api/data/trends' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      const days = Number(url.searchParams.get('days') || 14);
      return send(await direct.getTrends(acct, days));
    }
    if (route === '/api/data/fans' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      return send(await direct.getFans(acct));
    }
    if (route === '/api/data/dashboard' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      return send(await direct.getDashboard(acct));
    }
    // 内嵌 webview 扫码登录写回 state.json 后，通知直连层丢弃旧 cookie 缓存
    if (route === '/api/data/refresh' && req.method === 'GET') {
      const acct = url.searchParams.get('account');
      direct.clearCache(acct || undefined);
      return send({ ok: true, cleared: acct || 'all' });
    }

    if (route === '/api/report' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      // 统一通道：读数据一律优先直连，只有直连不可用时才降级浏览器日报
      const d = await direct.getDashboard(acct);
      if (d.ok) {
        const o = d.overview || {}, inc = d.income || {}, t = d.trends || {};
        return send({
          ok: true, loggedIn: true, channel: 'direct_http', elapsedMs: d.elapsedMs,
          works: {
            '昨日展现量': o.impression ?? '—', '昨日阅读播放量': o.reads ?? '—',
            '昨日点赞量': o.likes ?? '—', '昨日评论量': o.comments ?? '—',
            '粉丝展现量': o.fansImpression ?? '—',
          },
          fans: { '粉丝总数': '—', '活跃占比': '—' },
          income: {
            '昨日收益': inc.yesterday ?? '—', '累计收益': inc.total ?? '—',
            '本月收益': inc.month ?? '—', '近30天收益': inc.period30 ?? '—',
            '可提现': inc.withdrawable ?? '—',
            '昨日已结算': inc.yesterdayReady ? '是' : '否',
          },
          trends: t.rows || [],
        });
      }
      const r = await runScript('daily-report.mjs', [], 180000, { TT_ACCOUNT: acct });
      return send(r);
    }

    if (route === '/api/drafts' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      const r = await runScript('draft-queue.mjs', ['--list'], 180000, { TT_ACCOUNT: acct });
      return send(r);
    }

    if (route === '/api/comments' && req.method === 'GET') {
      const acct = url.searchParams.get('account') || 'default';
      const count = Math.min(Number(url.searchParams.get('count') || 50), 100);
      // 直连：0.5 秒拿 50 条；之前的浏览器脚本要十几秒且只给 10 条
      try {
        return send(await direct.getComments(acct, { count }));
      } catch (e) {
        const r = await runScript('comment-tools.mjs', ['--list'], 180000, { TT_ACCOUNT: acct });
        return send(r);
      }
    }

    // 多账号注册表 + 每账号登录态（轻量，不占浏览器锁）
    // 与 lib/session.mjs 的登录判定保持一致（含 uid_tt、会话 cookie expires=-1）
    const LOGIN_KEYS = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'sid_ucp_v1', 'sid_guard'];
    if (route === '/api/accounts' && req.method === 'GET') {
      const reg = readIntelFile('registry.json') || { accounts: [] };
      const accounts = (reg.accounts || []).map((a) => {
        let session = null;
        try {
          const dir = path.join(HOME, '.toutiao-ops/accounts', a.name);
          const stPath = path.join(dir, 'state.json');
          const s = JSON.parse(readFileSync(stPath, 'utf8'));
          const now = Math.floor(Date.now() / 1000);
          const isLogin = (c) => LOGIN_KEYS.includes(c.name) && String(c.domain).includes('toutiao')
            && (c.expires === -1 || c.expires > now);
          const loginCks = (s.cookies || []).filter(isLogin);
          const live = (s.cookies || []).filter((c) => c.expires === -1 || c.expires > now).length;
          // 登录态有效期：取最先过期的「有固定期限」登录 cookie。
          // expires=-1 是会话 cookie（关浏览器才失效），没有固定期限，不能参与 min
          // （否则 -1 会把 daysLeft 算成 0，被前端误判成「需扫码」）。
          // 若登录 cookie 全是会话型，视为长期有效（哨兵 3650 天）。
          const dated = loginCks.filter((c) => c.expires > 0);
          const daysLeft = loginCks.length === 0 ? 0
            : dated.length === 0 ? 3650
            : Math.max(0, Math.round((Math.min(...dated.map((c) => c.expires)) - now) / 86400));
          const profileExists = existsSync(path.join(dir, 'browser-data'));
          session = {
            cookies: live,
            origins: (s.origins || []).length,
            savedAt: statSync(stPath).mtime.toISOString(),
            daysLeft,
            profileExists,
            store: path.join(dir, 'browser-data'),
          };
        } catch { session = null; }
        return { ...a, session };
      });
      return send({ ok: true, accounts });
    }

    if (route === '/api/comment/like' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.key) return send({ ok: false, error: '缺少 key' }, 400);
      return send(await runScript('comment-tools.mjs', ['--like', body.key], 180000));
    }

    if (route === '/api/comment/reply' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.key || !body.content) return send({ ok: false, error: '缺少 key 或 content' }, 400);
      return send(await runScript('comment-tools.mjs', ['--reply', body.key, '--content', body.content], 180000));
    }

    if (route === '/api/draft/publish' && req.method === 'POST') {
      const body = await readBody(req);
      const args = ['--once'];
      if (body.match) args.push('--match', body.match);
      return send(await runScript('draft-queue.mjs', args, 240000));
    }

    // 队列表格数据：今天每个窗口发了多少 / 配额多少 / 下一个窗口是什么时候
    if (route === '/api/queue/plan' && req.method === 'GET') {
      const rt = getRuntimeConfig() || {};
      const q = rt.queue || {};
      const slots = Array.isArray(q.slots) ? q.slots : [];
      const perWindow = Number(q.perWindow) || 1;
      const todayKey = new Date().toDateString();
      let countsFresh = {};
      try {
        const raw = JSON.parse(readFileSync(path.join(HOME, '.toutiao-ops', 'publish-windows.json'), 'utf8'));
        countsFresh = raw.date === todayKey ? (raw.slots || {}) : {};
      } catch {}
      const now = new Date();
      const mins = now.getHours() * 60 + now.getMinutes();
      const rows = slots.map((t) => {
        const [h, m] = String(t).split(':').map(Number);
        const at = h * 60 + m;
        const done = Number(countsFresh[t] || 0);
        return { slot: t, done, quota: perWindow, passed: mins > at + 20, active: Math.abs(mins - at) <= 20, left: Math.max(0, perWindow - done) };
      });
      const q2 = queueRunning();
      // 今日剩余只算还没过去的窗口：窗口都过了还显示「剩余 10 条」会让人以为马上会发
      const totalLeft = rows.filter((r) => !r.passed).reduce((a, r) => a + r.left, 0);
      const nextSlot = rows.find((r) => !r.passed)?.slot || (slots[0] || null);
      return send({ ok: true, running: q2.running, pid: q2.pid, slots, perWindow,
        rows, totalLeft, nextSlot, gapMin: q.gapMin, gapMax: q.gapMax,
        override: rt.queueOverride || null, held: heldStore.readHeld() });
    }
    if (route === '/api/queue/log' && req.method === 'GET') {
      const n = Math.min(Number(url.searchParams.get('lines') || 40), 200);
      return send({ ok: true, text: readLines(QUEUE_LOG, n) });
    }

    if (route === '/api/queue/start' && req.method === 'POST') {
      if (queueRunning().running) return send({ ok: false, error: '队列已在运行' });
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const child = spawn(process.execPath, ['draft-queue.mjs', '--min', '3', '--max-gap', '8', '--idle', '5'], {
        cwd: __dirname, detached: true, stdio: 'ignore',
        env: { ...process.env, TT_ACCOUNT: acct },
      });
      child.unref();
      writeFileSync(QUEUE_PID, String(child.pid));
      return send({ ok: true, pid: child.pid, account: acct });
    }

    if (route === '/api/queue/stop' && req.method === 'POST') {
      const q = queueRunning();
      if (!q.running) return send({ ok: true, msg: '队列未运行' });
      // 只按 pid 停，不做 pkill -f 模糊匹配：那条命令会把任何命令行里带 draft-queue.mjs 的
      // 进程一起杀掉（终端里的排查命令、编辑器都被误伤过），表现为莫名的 143。
      const pids = new Set([q.pid]);
      try { if (existsSync(QUEUE_LOCK)) pids.add(parseInt(readFileSync(QUEUE_LOCK, 'utf8').trim(), 10)); } catch {}
      const killed = [];
      for (const pid of pids) {
        if (!pid || pid === process.pid) continue;
        try { process.kill(pid, 'SIGTERM'); killed.push(pid); } catch {}
      }
      return send({ ok: true, stopped: killed.length ? killed.join(',') : q.pid });
    }

    // 手动「发一条」：常驻队列有锁、且受策略时段限制，22 点想立刻发一条发不出去。
    // 这里先停常驻队列 → 跑一次 --once（不受时段限制）→ 发完自动把常驻队列拉回来。
    if (route === '/api/queue/once' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const acct = body.account || 'default';
      const q = queueRunning();
      if (q.running) {
        try { process.kill(q.pid, 'SIGTERM'); } catch {}
        try { execFileSync('pkill', ['-f', 'draft-queue\\.mjs'], { stdio: 'ignore' }); } catch {}
        await new Promise((r) => setTimeout(r, 1500)); // 等 queue.lock 释放
      }
      const one = spawn(process.execPath, ['draft-queue.mjs', '--once'], {
        cwd: __dirname, stdio: 'ignore',
        env: { ...process.env, TT_ACCOUNT: acct },
      });
      one.on('exit', () => {
        try {
          const again = spawn(process.execPath, ['draft-queue.mjs', '--min', '3', '--max-gap', '8', '--idle', '5'], {
            cwd: __dirname, detached: true, stdio: 'ignore',
            env: { ...process.env, TT_ACCOUNT: acct },
          });
          again.unref();
          writeFileSync(QUEUE_PID, String(again.pid));
        } catch {}
      });
      return send({ ok: true, msg: '已触发单条发布，成功后会恢复常驻队列' });
    }

    if (route === '/api/automations' && req.method === 'GET') {
      return send({ ok: true, automations: getAutomationRuns() });
    }

    send({ ok: false, error: '未知接口' }, 404);
  } catch (e) {
    send({ ok: false, error: e.message }, 500);
  }
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => (data += d));
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('请求格式错误')); }
    });
  });
}

// 启动即做一次中断恢复：上次进程被杀时卡在 running 的任务全部放回 pending
try {
  const r = taskStore.recover('default');
  if (r.count) console.log(`[tasks] 已恢复 ${r.count} 条被打断的任务：${r.revived.join(',')}`);
} catch (e) {
  console.log('[tasks] 恢复失败：' + e.message);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`头条运营控制面板已启动: http://127.0.0.1:${PORT}`);
  console.log(`MCP 端点（Streamable HTTP）: http://127.0.0.1:${PORT}/mcp  （${Object.keys(TOOLS).length} 个工具）`);
  console.log(`工作目录: ${__dirname}`);
  console.log('按 Ctrl+C 停止服务（队列不受影响）');

  // 启动 8 秒后先续跑一次（给面板和串行锁留出空窗），之后每 5 分钟扫一次
  setTimeout(() => {
    resumeAutoTasks('default').then((r) => {
      if (r?.resumed?.length) console.log(`[tasks] 续跑完成：${r.resumed.map((x) => `${x.id}${x.ok ? '✓' : '✗'}`).join(',')}`);
    }).catch((e) => console.log('[tasks] 续跑异常：' + e.message));
  }, 8_000);
  setInterval(() => {
    resumeAutoTasks('default').catch(() => {});
  }, 5 * 60_000).unref?.();

  // 队列守护：常驻队列被 kill / 自己退出时，没人会告诉你，表现就是「草稿箱一天不动」。
  // 每 2 分钟探活一次，确实不在就重新拉起（queue.lock 里有活 pid 时 acquireLock 会自己退出，不会双开）。
  const ensureQueueAlive = () => {
    try {
      const q = queueRunning();
      if (q.running) return;
      const child = spawn(process.execPath, ['draft-queue.mjs', '--min', '3', '--max-gap', '8', '--idle', '5'], {
        cwd: __dirname, detached: true, stdio: 'ignore',
        env: { ...process.env, TT_ACCOUNT: 'default' },
      });
      child.unref();
      writeFileSync(QUEUE_PID, String(child.pid));
      console.log(`[queue] 守护：队列不在，已重新拉起 pid=${child.pid}`);
    } catch (e) {
      console.log('[queue] 守护异常：' + e.message);
    }
  };
  setTimeout(ensureQueueAlive, 10_000);
  setInterval(ensureQueueAlive, 2 * 60_000).unref?.();
});
