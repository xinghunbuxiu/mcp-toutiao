/**
 * 会话管理：持久 profile 自续期 + state.json 仅作首次引导/灾备
 *
 * 关键修复（2026-12-08）：
 *   旧实现每次启动都把 state.json 的旧 cookie 加进 profile，
 *   把头条服务端已经续期的新 cookie 冲掉，导致会话"频繁过期"。
 *   新策略：
 *     1. launchPersistentContext 自带的 cookie 槽位是主体，服务端 Set-Cookie 会持续续期并落盘；
 *     2. 只有当 profile 里没有有效登录 cookie 时，才从 state.json 引导注入一次；
 *     3. 每次任务成功后 saveState 把 profile 当前状态回写成新快照（灾备用）；
 *     4. 所有会话事件写入 session-health.log，失效静默记录、不弹窗、不打断用户。
 */
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { nowStamp } from './logtime.mjs';

/**
 * 浏览器内核按需加载。
 * 外部用户机器上可能没有 Playwright / Chromium；只要不真正起浏览器（读快照、纯 HTTP 路径、
 * 发布队列等都走这条路），就不该因为缺它而让脚本整体崩掉。
 */
let _chromium = null;
async function getChromium() {
  if (_chromium) return _chromium;
  try {
    const [{ chromium }, stealthMod] = await Promise.all([
      import('playwright-extra'),
      import('puppeteer-extra-plugin-stealth').catch(() => null),
    ]);
    const Stealth = stealthMod && (stealthMod.default || stealthMod);
    if (Stealth) { try { chromium.use(Stealth()); } catch {} }
    _chromium = chromium;
    return _chromium;
  } catch (e) {
    const err = new Error('NO_BROWSER: 这台机器没有可用的浏览器内核（' +
      String((e && e.message) || e).slice(0, 120) + '）');
    err.code = 'NO_BROWSER';
    throw err;
  }
}

const ACCOUNT = process.env.TT_ACCOUNT || 'default';
const BASE = join(homedir(), '.toutiao-ops', 'accounts', ACCOUNT);
export const STATE_PATH = join(BASE, 'state.json');
export const PROFILE_DIR = join(BASE, 'browser-data');
export const SESSION_LOG = join(homedir(), '.toutiao-ops', 'session-health.log');

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

/** 会话事件日志：只落盘，不打印、不打扰 */
export function logSession(event, detail = '') {
  const line = `[${nowStamp()}] ${event}${detail ? ' ' + detail : ''}`;
  try {
    mkdirSync(dirname(SESSION_LOG), { recursive: true });
    appendFileSync(SESSION_LOG, line + '\n');
  } catch {}
  return line;
}

export function loadState() {
  if (!existsSync(STATE_PATH)) return null;
  try {
    return JSON.parse(readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 把 profile 当前状态回写为 state.json 快照（灾备）。
 * 只有确认登录成功时调用，避免把未登录状态写回去。
 */
export async function saveState(context) {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  const state = await context.storageState();
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
  const live = (state.cookies || []).filter((c) => c.expires === -1 || c.expires > Math.floor(Date.now() / 1000)).length;
  logSession('SNAPSHOT_SAVED', `cookies=${live} profile→state.json`);
  return state;
}

/** 判断一组 cookie 里是否存在尚未过期的头条登录 cookie */
function hasLiveLoginCookies(cookies) {
  const now = Math.floor(Date.now() / 1000);
  const LOGIN_KEYS = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'sid_ucp_v1', 'sid_guard'];
  return (cookies || []).some(
    (c) => LOGIN_KEYS.includes(c.name) && String(c.domain).includes('toutiao') && (c.expires === -1 || c.expires > now)
  );
}

/**
 * 启动浏览器并使用登录态。
 * 策略：持久 profile 优先（自续期）；仅当 profile 无有效登录 cookie 时才从 state.json 引导。
 * @param {{headless?: boolean}} opts
 */
export async function launchWithState(opts = {}) {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const headless = opts.headless !== false;

  const chromium = await getChromium();   // 没内核时这里抛出 NO_BROWSER，由调用方给友好提示
  // 内核来源：包内 → 已下载组件 → 系统 Chrome；都没有则 launchExtras 抛 NO_BROWSER
  const { launchExtras } = await import('./browser-kernel.mjs');
  const kernel = launchExtras(process.env.TT_BUNDLE_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..'));
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless,
    userAgent: UA,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    ...kernel,
    args: [
      ...(kernel.args || []),
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-infobars',
      '--window-position=-2400,-2400',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
    permissions: [],
  });

  // 读 profile 自身 cookie（含服务端续期写入的），这是会话主体
  let profileCookies = [];
  try { profileCookies = await context.cookies(); } catch {}
  const profileLive = hasLiveLoginCookies(profileCookies);

  let source = 'profile';
  if (profileLive) {
    logSession('SESSION_REUSE_PROFILE', `live_cookies=${profileCookies.length} (跳过 state.json 注入，保留续期)`);
  } else {
    // profile 无有效登录 cookie：从 state.json 引导一次（灾备恢复路径）
    const state = loadState();
    if (state) {
      const now = Math.floor(Date.now() / 1000);
      const cookies = (state.cookies || []).filter((c) => c.expires === -1 || c.expires > now);
      if (cookies.length) await context.addCookies(cookies).catch(() => {});
      for (const o of state.origins || []) {
        if (!o.localStorage || !o.localStorage.length) continue;
        const pairs = o.localStorage.map((kv) => [kv.name, kv.value]);
        await context.addInitScript(
          ([origin, list]) => {
            try {
              if (location.origin !== origin) return;
              for (const [k, v] of list) localStorage.setItem(k, v);
            } catch {}
          },
          [o.origin, pairs]
        );
      }
      source = 'bootstrap';
      logSession('SESSION_BOOTSTRAP', `injected=${cookies.length} cookies from state.json (profile 无有效登录态)`);
    } else {
      source = 'none';
      logSession('SESSION_NO_STATE', 'profile 无登录 cookie 且 state.json 不存在，等待扫码');
    }
  }

  const page = context.pages()[0] || (await context.newPage());
  return { context, page, hadState: profileLive || source === 'bootstrap', sessionSource: source };
}

/** URL 层快速判断（各脚本热路径沿用，保持同步签名） */
export function isLoggedIn(page) {
  const url = page.url();
  if (!url.includes('mp.toutiao.com')) return false;
  if (url.includes('/auth/page/login') || url.includes('sso.toutiao.com')) return false;
  return true;
}

/**
 * 深度登录自检：访问轻量页 + 检查 URL 与页面登录特征。
 * 用于在任务开始前静默判定，失败只记日志，不抛错打断。
 */
export async function verifyLogin(page, url = 'https://mp.toutiao.com/profile_v4/weitoutiao') {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await new Promise((r) => setTimeout(r, 4000));
    const cur = page.url();
    if (cur.includes('/auth/page/login') || cur.includes('sso.toutiao.com')) {
      return { ok: false, reason: 'redirect_to_login', url: cur };
    }
    const signals = await page.evaluate(() => {
      const txt = document.body?.innerText || '';
      return {
        loginWord: /扫码登录|登录头条号|请先登录|立即登录/.test(txt.slice(0, 1200)),
        hasUser: /退出登录|账号设置|我的主页/.test(txt),
      };
    }).catch(() => ({ loginWord: false, hasUser: false }));
    if (signals.loginWord && !signals.hasUser) return { ok: false, reason: 'login_form_visible', url: cur };
    return { ok: true, url: cur };
  } catch (e) {
    return { ok: false, reason: 'probe_error', error: e.message.slice(0, 160) };
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const randBetween = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
