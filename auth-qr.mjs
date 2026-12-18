/**
 * 扫码登录流程（工作台内嵌二维码）
 *
 * 用法：node auth-qr.mjs   （环境变量 TT_ACCOUNT 指定账号）
 *
 * 流程：打开登录页 → 提取二维码 base64 → 轮询扫码状态 → 登录成功回写快照
 * 状态写入 ~/.toutiao-ops/accounts/<账号>/qr-status.json：
 *   { phase: waiting|scanned|ok|expired|error, qr: dataURL, note, ts }
 */
import { launchWithState, verifyLogin, saveState, logSession, sleep } from './lib/session.mjs';
import { writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const ACCOUNT = process.env.TT_ACCOUNT || 'default';
const STATUS_FILE = join(homedir(), '.toutiao-ops', 'accounts', ACCOUNT, 'qr-status.json');
const LOGIN_URL = 'https://mp.toutiao.com/auth/page/login/';
const MAX_MS = 180000; // 3 分钟

function writeStatus(phase, note = '', qr = null) {
  try {
    mkdirSync(join(homedir(), '.toutiao-ops', 'accounts', ACCOUNT), { recursive: true });
    writeFileSync(STATUS_FILE, JSON.stringify({ phase, note, qr, account: ACCOUNT, ts: Date.now() }, null, 1));
  } catch {}
}

writeStatus('starting', '正在打开登录页…');

const { context, page } = await launchWithState({ headless: true });
let ok = false;

try {
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(5000);

  // profile 里还有效登录：登录页会跳回创作者后台
  if (!page.url().includes('/auth/')) {
    const probe = await verifyLogin(page);
    if (probe.ok) {
      ok = true;
      writeStatus('ok', '当前已是登录状态，无需扫码');
      logSession('QR_LOGIN_OK', 'already_logged_in');
    } else {
      writeStatus('error', '页面跳转异常，请重试');
    }
    process.exit(0);
  }

  // 确保「扫码登录」tab 激活
  try {
    await page.evaluate(() => {
      const tab = [...document.querySelectorAll('*')].find(
        (e) => e.children.length === 0 && (e.innerText || '').trim() === '扫码登录'
      );
      if (tab) tab.click();
    });
    await sleep(1500);
  } catch {}

  async function extractQr() {
    return page.evaluate(() => {
      const img = document.querySelector('img[class*=qrcode-wrapper__qrcode], img[class*=qrcode]');
      return img && img.src && img.src.startsWith('data:image') ? img.src : null;
    }).catch(() => null);
  }

  let qr = await extractQr();
  if (!qr) {
    writeStatus('error', '未找到登录二维码，请重试');
    process.exit(0);
  }
  writeStatus('waiting', '请用今日头条 App 扫码', qr);
  logSession('QR_WAITING', 'qr_extracted');

  let lastQrRefresh = Date.now();
  const started = Date.now();

  while (Date.now() - started < MAX_MS) {
    await sleep(2000);

    // 登录成功：跳出登录页
    if (!page.url().includes('/auth/')) {
      const probe = await verifyLogin(page);
      if (probe.ok) {
        ok = true;
        await saveState(context).catch(() => {});
        writeStatus('ok', '登录成功，登录态已保存（约 60 天免扫码）');
        logSession('QR_LOGIN_OK', 'scanned_and_verified');
        process.exit(0);
      }
    }

    // 已扫描待确认
    const scanned = await page.evaluate(() =>
      /扫描成功|已扫描|请在手机上确认/.test(document.body?.innerText || '')
    ).catch(() => false);
    if (scanned) {
      const cur = await extractQr();
      writeStatus('scanned', '已扫描，请在手机上确认登录', cur || qr);
      continue;
    }

    // 二维码过期：页面出现过期提示，或二维码元素变化后仍无法点击
    const expiredText = await page.evaluate(() =>
      /二维码已过期|二维码过期|刷新.*二维码|点击刷新/.test(document.body?.innerText || '')
    ).catch(() => false);
    // 每 25s 轮询刷新一次二维码（头条二维码约 30s 轮换）
    if (expiredText || Date.now() - lastQrRefresh > 25000) {
      const cur = await extractQr();
      if (cur && cur !== qr) {
        qr = cur;
        lastQrRefresh = Date.now();
        writeStatus('waiting', expiredText ? '二维码已刷新，请重新扫码' : '请用今日头条 App 扫码', qr);
      } else if (expiredText) {
        // 尝试点击刷新
        await page.evaluate(() => {
          const el = [...document.querySelectorAll('*')].find(
            (e) => e.children.length === 0 && /刷新|重新获取/.test((e.innerText || '').trim())
          );
          if (el) el.click();
        }).catch(() => {});
        await sleep(2000);
        const fresh = await extractQr();
        if (fresh) { qr = fresh; lastQrRefresh = Date.now(); writeStatus('waiting', '二维码已刷新，请重新扫码', qr); }
      }
    }
  }

  writeStatus(ok ? 'ok' : 'expired', ok ? '登录成功' : '等待超时，请重新开始扫码');
} catch (e) {
  const msg = String(e.message || '');
  if (/NO_BROWSER|Executable doesn't exist|playwright install|browserType\.launch|Cannot find package/i.test(msg)) {
    writeStatus('error', '这台机器没有可用的浏览器内核：请打开桌面端小精灵，点「扫码登录」用原生登录小窗完成扫码');
  } else {
    writeStatus('error', '流程异常：' + msg.slice(0, 120));
  }
} finally {
  await context.close().catch(() => {});
  process.exit(0);
}
