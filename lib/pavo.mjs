/**
 * Pavo AI 免费文生视频通道（https://app.pavo-ai.cn）
 *
 * 登录策略与头条一致：用独立的持久 profile（~/.toutiao-ops/pavo-data）缓存登录态。
 *   - 登录由用户在「有头浏览器」里手动完成（手机验证码 / 微信扫码），我们不代登、不碰验证码。
 *   - 登录窗口关闭后 cookie 已落盘，之后无头复用，无需再登。
 *   - 登录失效只报告一次 need_manual_login，不反复弹窗。
 *
 * 生成策略：无头打开 /chat，输入提示词并发送，等待出片，捕获 mp4 下载到 videos/。
 *   Pavo 是 SPA，选择器可能变；这里用多套兜底策略，并把诊断信息原样带回，便于出问题定位。
 */
import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { homedir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'fs';

chromium.use(StealthPlugin());

const HOME = homedir();
export const PAVO_DIR = join(HOME, '.toutiao-ops', 'pavo-data');
export const VIDEO_DIR = join(HOME, '.toutiao-ops', 'pavo-videos');
const CHAT_URL = 'https://app.pavo-ai.cn/chat';
const LOGIN_URL_PART = '/login';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(headless) {
  mkdirSync(PAVO_DIR, { recursive: true });
  // 登录用一个小窗（不铺满屏幕，像 App 弹窗），生成走无头
  const viewport = headless ? { width: 1440, height: 900 } : { width: 460, height: 700 };
  const { launchExtras } = await import('./browser-kernel.mjs');
  const kernel = launchExtras(process.env.TT_BUNDLE_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..'));
  const context = await chromium.launchPersistentContext(PAVO_DIR, {
    headless,
    userAgent: UA,
    viewport,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: true,
    ...kernel,
    args: [
      ...(kernel.args || []),
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-infobars',
      ...(headless
        ? ['--window-position=-2400,-2400']
        : ['--window-size=460,760']),
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  });
  const page = context.pages()[0] || (await context.newPage());
  return { context, page };
}

function looksLogin(url) {
  return (url || '').includes(LOGIN_URL_PART);
}

/**
 * 可靠地判断登录态：不能只看 URL。
 * Pavo 未登录时会把 /chat 重定向到根路径 '/'，而不是 '/login'，
 * 旧逻辑只看 URL 是否含 '/login' 会把未登录误判成「已登录」，
 * 于是登录窗口一打开就秒关并提示「已登录」——用户根本没机会登录。
 * 这里改看页面真实特征：有没有聊天输入框/项目列表，有没有登录引导。
 */
async function detectLogin(page) {
  const url = page.url() || '';
  if (url.includes(LOGIN_URL_PART)) return false;
  const sig = await page.evaluate(() => {
    const txt = document.body?.innerText || '';
    const hasInput = !!(document.querySelector('[contenteditable="true"]') || document.querySelector('textarea'));
    const hasChat = /你想创造什么|上传参考素材|全部项目|积分超市|新作品/.test(txt);
    const loginCue = /验证码登录|手机号登录|微信扫码|扫码登录|立即登录|登录\/注册|请先登录/.test(txt);
    return { hasInput, hasChat, loginCue };
  }).catch(() => ({ hasInput: false, hasChat: false, loginCue: false }));
  if (sig.loginCue) return false;
  // 有聊天输入框 + 已登录特征 → 已登录；两者都无 → 视为未登录，让用户去登录窗口确认
  return sig.hasChat || (sig.hasInput && !sig.loginCue);
}

/** 生成失败文案：队列满 / 额度不足 / 系统繁忙，命中即快速失败，不再干等超时 */
function genErrorFromText(txt) {
  if (/队列已满|排队|请求较多|暂时无法生成|稍后重试/.test(txt)) {
    return { reason: 'queue_full', hint: 'Pavo 免费通道当前视频队列已满，请错峰稍后重试；升级会员可优先生成。' };
  }
  if (/积分不足|额度不足|余额不足|购买积分/.test(txt)) {
    return { reason: 'no_credits', hint: 'Pavo 积分不足，请先去积分超市领取或升级。' };
  }
  if (/生成失败|生成异常|请重试/.test(txt)) {
    return { reason: 'generate_failed', hint: 'Pavo 生成失败，请在页面手动重试。' };
  }
  return null;
}

/** 只探测登录态：无头打开 /chat，看是否被踢回 /login。fast=true 时最多等 2.5s。 */
export async function pavoStatus() {
  let context;
  try {
    const r = await launch(true);
    context = r.context;
    const page = r.page;
    await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(3000);
    const url = page.url();
    const loggedIn = await detectLogin(page);
    let hint = '';
    if (!loggedIn) {
      hint = '未登录：点「打开登录窗口」，用手机验证码或微信登录一次，登录后我会自动缓存。';
    }
    return { ok: true, loggedIn, url, profile: PAVO_DIR, hint };
  } catch (e) {
    return { ok: false, loggedIn: false, error: String(e.message || e).slice(0, 200) };
  } finally {
    try { await context?.close(); } catch {}
  }
}

/**
 * 打开有头浏览器让用户手动登录。阻塞直到登录成功或超时。
 * 登录成功 = 不再停留在 /login 页面。成功后 cookie 已落盘，直接返回。
 */
export async function pavoLogin({ timeoutMs = 8 * 60 * 1000, onStatus } = {}) {
  let context;
  try {
    const r = await launch(false);
    context = r.context;
    const page = r.page;
    await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
    // 若已登录，直接成功（用页面特征判断，不只看 URL）
    await sleep(2500);
    if (await detectLogin(page)) {
      return { ok: true, loggedIn: true, alreadyLoggedIn: true, url: page.url() };
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      await sleep(2000);
      let url = '';
      try { url = page.url(); } catch { break; }
      if (await detectLogin(page)) {
        // 再等 2s 让 cookie 写完
        await sleep(2000);
        return { ok: true, loggedIn: true, url };
      }
      if (typeof onStatus === 'function') {
        try { onStatus({ elapsed: Math.round((Date.now() - start) / 1000) }); } catch {}
      }
    }
    return { ok: false, loggedIn: false, reason: 'login_timeout', hint: '登录窗口等待超时，请再点一次「打开登录窗口」。' };
  } catch (e) {
    return { ok: false, loggedIn: false, error: String(e.message || e).slice(0, 200) };
  } finally {
    try { await context?.close(); } catch {}
  }
}

/**
 * 在 /chat 里输入提示词并等待出片，捕获 mp4 下载到 VIDEO_DIR。
 * 返回 { ok, file, pageUrl, diagnostics }。
 */
export async function pavoGenerate({ prompt, timeoutMs = 6 * 60 * 1000 } = {}) {
  const text = String(prompt || '').trim();
  if (!text) return { ok: false, reason: 'empty_prompt' };
  mkdirSync(VIDEO_DIR, { recursive: true });

  let context;
  const captured = []; // {url, contentType}
  try {
    const r = await launch(true);
    context = r.context;
    const page = r.page;

    // 监听所有视频/媒体响应，生成完成后据此下载
    page.on('response', async (resp) => {
      try {
        const ct = (resp.headers()['content-type'] || '').toLowerCase();
        const u = resp.url();
        if (ct.includes('video') || /\.mp4(\?|$)/i.test(u)) {
          captured.push({ url: u, contentType: ct });
        }
      } catch {}
    });

    await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await sleep(3000);
    if (!(await detectLogin(page))) {
      return { ok: false, reason: 'need_manual_login', hint: '登录已失效，请点「打开登录窗口」重新登录一次。' };
    }

    // --- 找输入框：textarea / contenteditable / 富文本 ---
    const inputCandidates = [
      'textarea',
      '[contenteditable="true"]',
      'div[role="textbox"]',
      'input[type="text"]',
    ];
    let box = null;
    for (const sel of inputCandidates) {
      const loc = page.locator(sel).first();
      if (await loc.count().catch(() => 0)) { box = loc; break; }
    }
    if (!box) {
      return { ok: false, reason: 'input_not_found', hint: '没找到 Pavo 的输入框，页面结构可能变了。', pageUrl: page.url() };
    }
    await box.click({ timeout: 8000 }).catch(() => {});
    await box.fill(text).catch(async () => {
      // contenteditable 用键盘输入
      await box.click();
      await page.keyboard.type(text, { delay: 12 });
    });
    await sleep(600);

    // --- 发送：回车 或 找发送按钮 ---
    let sent = false;
    const sendBtn = page.locator(
      'button:has-text("发送"), button:has-text("生成"), button[aria-label*="发送"], [class*="send"]'
    ).first();
    if (await sendBtn.count().catch(() => 0)) {
      await sendBtn.click({ timeout: 5000 }).then(() => { sent = true; }).catch(() => {});
    }
    if (!sent) {
      await page.keyboard.press('Enter').catch(() => {});
      sent = true;
    }

    // --- 轮询：出现 video 元素 或 捕获到 mp4 响应 ---
    const start = Date.now();
    let videoSrc = '';
    while (Date.now() - start < timeoutMs) {
      await sleep(3000);
      const snap = await page.evaluate(() => {
        const vids = [...document.querySelectorAll('video')];
        let src = '';
        for (const v of vids) {
          const s = v.currentSrc || v.src || (v.querySelector('source')?.src) || '';
          if (s) { src = s; break; }
        }
        if (!src) {
          const a = [...document.querySelectorAll('a[href*=".mp4"], a[download]')].map((x) => x.href).find(Boolean);
          src = a || '';
        }
        return { src, tail: (document.body?.innerText || '').slice(-500) };
      }).catch(() => ({ src: '', tail: '' }));
      // 先识别失败文案，命中即快速返回，不再干等 5 分钟
      const genErr = genErrorFromText(snap.tail);
      if (genErr) {
        return { ok: false, ...genErr, pageUrl: page.url(), tail: snap.tail.slice(-200) };
      }
      if (snap.src) { videoSrc = snap.src; break; }
      if (captured.length) break;
    }

    if (!videoSrc && !captured.length) {
      return {
        ok: false,
        reason: 'generate_timeout',
        hint: '等待出片超时（可能仍在排队，或页面结构变了）。可稍后在 Pavo 页面手动查看。',
        pageUrl: page.url(),
      };
    }

    // --- 下载 mp4 ---
    const stamp = Date.now();
    const out = join(VIDEO_DIR, `pavo-${stamp}.mp4`);
    let saved = false;

    // 策略1：直接 fetch 捕获的媒体 URL
    const mediaUrl = videoSrc || captured[captured.length - 1].url;
    if (mediaUrl && /^https?:/i.test(mediaUrl)) {
      const buf = await page.evaluate(async (u) => {
        try {
          const r = await fetch(u);
          const ab = await r.arrayBuffer();
          return Array.from(new Uint8Array(ab));
        } catch { return null; }
      }, mediaUrl).catch(() => null);
      if (buf && buf.length > 10000) {
        writeFileSync(out, Buffer.from(buf));
        saved = existsSync(out);
      }
    }

    // 策略2：用浏览器下载事件
    if (!saved && mediaUrl) {
      try {
        const dl = await Promise.all([
          page.waitForEvent('download', { timeout: 30000 }),
          page.evaluate((u) => { const a = document.createElement('a'); a.href = u; a.download = ''; document.body.appendChild(a); a.click(); }, mediaUrl),
        ]);
        const path = await dl[0].path();
        if (path) { writeFileSync(out, readFileSync(path)); saved = existsSync(out); }
      } catch {}
    }

    if (!saved) {
      return { ok: false, reason: 'download_failed', mediaUrl, hint: '已生成但下载失败，可在 Pavo 页面手动下载。', pageUrl: page.url() };
    }
    return { ok: true, file: out, mediaUrl, pageUrl: page.url(), size: existsSync(out) ? statSync(out).size : 0 };
  } catch (e) {
    return { ok: false, reason: 'exception', error: String(e.message || e).slice(0, 240) };
  } finally {
    try { await context?.close(); } catch {}
  }
}

/* ---------- CLI：node lib/pavo.mjs status|login ---------- */
if (import.meta.url === `file://${process.argv[1]}`) {
  const cmd = process.argv[2] || 'status';
  const run = async () => {
    if (cmd === 'status') {
      console.log(JSON.stringify(await pavoStatus()));
    } else if (cmd === 'login') {
      console.log('请在弹出的浏览器里手动登录 Pavo（手机验证码或微信），登录后窗口会自动关闭…');
      const r = await pavoLogin({ onStatus: ({ elapsed }) => process.stderr.write(`\r等待登录 ${elapsed}s…`) });
      console.log('\n' + JSON.stringify(r));
    } else {
      console.log(JSON.stringify({ ok: false, error: 'unknown cmd' }));
    }
  };
  run();
}
