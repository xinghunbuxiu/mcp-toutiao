/**
 * 头条小精灵 - 常驻菜单栏 App
 * - 托管 server.mjs（自动拉起、崩溃重启），解决后台进程被回收的问题
 * - 托盘小精灵：点击弹出任务面板 / 右键菜单
 * - 面板实时展示：登录态、今日策略、队列窗口、草稿、活动、执行日志
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, shell, nativeImage, dialog } = require('electron');
const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// 文件日志（便于排查 GUI 进程无 stdout 的问题）
const LOG = path.join(os.homedir(), '.toutiao-ops', 'sprite-app.log');
function flog(...a) {
  try { fs.mkdirSync(path.dirname(LOG), { recursive: true }); fs.appendFileSync(LOG, `[${new Date().toISOString()}] ` + a.map(x=>typeof x==='string'?x:JSON.stringify(x)).join(' ') + '\n'); } catch {}
  console.log(...a);
}
process.on('uncaughtException', (e) => flog('UNCAUGHT', e.message, e.stack||''));
process.on('unhandledRejection', (e) => flog('UNHANDLED', String(e)));

const ROOT = path.dirname(__dirname);          // toutiao-ops-mcp
const HOME = process.env.HOME || os.homedir();
const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
const ICON = path.join(__dirname, 'icons', 'sprite-32.png');
const ICON16 = path.join(__dirname, 'icons', 'sprite-16.png');

let tray = null;
let panel = null;
let serverProc = null;
let restarting = false;

/* ---------- 服务器托管 ---------- */
function serverAlive() {
  return new Promise((resolve) => {
    const req = require('http').get(`${BASE}/api/status`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1500, () => { req.destroy(); resolve(false); });
  });
}

function startServer() {
  if (serverProc && !serverProc.killed) return;
  flog('starting server.mjs');
  serverProc = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, HOME, USER: process.env.USER || 'lixiaohong' },
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  serverProc.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d));
  serverProc.on('exit', (code) => {
    flog('server exited', code);
    serverProc = null;
    if (!restarting && app.isReady()) {
      restarting = true;
      setTimeout(() => { ensureServer(); restarting = false; }, 2500);
    }
  });
}

async function ensureServer() {
  if (await serverAlive()) {
    // 已有外部 server 在跑，不重复拉起
    return;
  }
  startServer();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 400));
    if (await serverAlive()) { flog('server ready'); return; }
  }
  flog('server failed to become ready');
}

/* ---------- 托盘 ---------- */
function buildMenu() {
  return Menu.buildFromTemplate([
    { label: '🐣 打开工作台', click: () => openDashboard() },
    { label: '查看任务面板', click: () => showPanel() },
    { type: 'separator' },
    { label: '🔐 扫码登录', click: () => openView('login') },
    { label: '🏆 活动任务', click: () => openView('activity') },
    { label: '🧠 AI 决策台', click: () => openView('brain') },
    { label: '📝 草稿与队列', click: () => openView('drafts') },
    { type: 'separator' },
    { label: '重启后台服务', click: async () => {
      if (serverProc) { try { serverProc.kill(); } catch {} serverProc = null; }
      flog('ensuring server'); await ensureServer(); flog('server ensured');
      sendToPanel('refresh');
    } },
    { label: '开机自动启动', type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }) },
    { type: 'separator' },
    { label: '退出小精灵（服务一并停止）', click: () => app.quit() },
  ]);
}

function createTray() {
  const img = nativeImage.createFromPath(ICON);
  tray = new Tray(img.resize({ width: 20, height: 20 }));
  tray.setToolTip('头条小精灵 · 点击看任务');
  tray.setContextMenu(buildMenu());
  tray.on('click', () => showPanel());
  tray.on('right-click', () => tray.popUpContextMenu(buildMenu()));
}

/* ---------- 任务面板 ---------- */
function panelBounds() {
  const w = 380, h = 560;
  const bounds = tray.getBounds();
  const display = require('electron').screen.getDisplayMatching(bounds).workArea;
  let x = Math.round(bounds.x + bounds.width / 2 - w / 2);
  let y = Math.round(bounds.y + bounds.height + 6);
  if (y + h > display.y + display.height) y = Math.round(bounds.y - h - 6);
  x = Math.max(display.x, Math.min(x, display.x + display.width - w));
  return { x, y, width: w, height: h };
}

function createPanel() {
  panel = new BrowserWindow({
    ...panelBounds(),
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    transparent: false,
    backgroundColor: '#0f1720',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  panel.loadFile(path.join(__dirname, 'panel.html'));
  panel.on('blur', () => { if (panel && !panel.webContents.isDevToolsOpened()) panel.hide(); });
  panel.on('closed', () => { panel = null; });
}

function showPanel() {
  if (!panel) createPanel();
  if (panel.isVisible()) { panel.hide(); return; }
  panel.setBounds(panelBounds());
  panel.show();
  panel.focus();
}

function sendToPanel(ch, data) {
  if (panel && panel.webContents) panel.webContents.send(ch, data);
}

/* ---------- 跳转 ---------- */
async function openDashboard() { await ensureServer(); shell.openExternal(`${BASE}/`); }
async function openView(v) {
  flog('ensuring server'); await ensureServer(); flog('server ensured');
  shell.openExternal(`${BASE}/#${v}`);
}

/* ---------- IPC 数据接口（面板通过 preload 调） ---------- */
function fetchJSON(route) {
  return new Promise((resolve) => {
    const req = require('http').get(`${BASE}${route}`, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2500, () => { req.destroy(); resolve(null); });
  });
}

ipcMain.handle('sprite:snapshot', async () => {
  const [status, accounts, tools, brain] = await Promise.all([
    fetchJSON('/api/status'),
    fetchJSON('/api/accounts'),
    fetchJSON('/api/tools'),
    fetchJSON('/api/brain/decision'),
  ]);
  // 日志尾部
  let logTail = [];
  try {
    const q = fs.readFileSync(path.join(HOME, '.toutiao-ops', 'publish-queue.log'), 'utf8').trim().split('\n');
    const s = fs.readFileSync(LOG, 'utf8').trim().split('\n');
    // 优先展示小精灵自身动态 + 队列动态
    logTail = [...s.slice(-2), ...q.slice(-4)].map((l) => l.replace(/\[[^\]]+\]\s*/, '').slice(0, 60));
  } catch {}
  const me = (accounts?.accounts || []).find((a) => a.name === 'default') || accounts?.accounts?.[0];
  const decision = brain?.data || brain?.decision || brain;
  return {
    ok: !!status,
    server: status ? 'running' : 'stopped',
    protocol: status?.protocol,
    session: me?.session || status?.session || null,
    account: me?.label || me?.name || 'default',
    decision: decision ? {
      status: decision.status,
      summary: decision.summary,
      activity: decision.activity?.hashtag || null,
    } : null,
    tools: tools?.count,
    logTail,
  };
});

ipcMain.handle('sprite:open', async (_e, view) => {
  if (view === 'home') await openDashboard();
  else await openView(view);
  return true;
});
ipcMain.handle('sprite:restart', async () => {
  if (serverProc) { try { serverProc.kill(); } catch {} serverProc = null; }
  flog('ensuring server'); await ensureServer(); flog('server ensured');
  return await serverAlive();
});
ipcMain.handle('sprite:quit', () => app.quit());

/* ---------- 生命周期 ---------- */
app.whenReady().then(async () => {
  flog('app ready');
  // macOS 隐藏 Dock 图标，只保留菜单栏（真正常驻）
  if (process.platform === 'darwin') app.dock.hide();
  flog('creating tray'); createTray(); flog('creating panel'); createPanel();
  flog('ensuring server'); await ensureServer(); flog('server ensured');
  // 每 30s 守护一次服务器
  setInterval(() => { ensureServer(); }, 30000);
});

app.on('window-all-closed', (e) => { e.preventDefault(); }); // 托盘应用不退出
