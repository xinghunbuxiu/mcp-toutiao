/**
 * 头条风控验证辅助脚本
 * 打开创作者后台数据分析页，若触发「抖音 APP 扫码身份验证」：
 *  1. 拦截验证二维码（base64 PNG）保存到本地并打印路径
 *  2. 轮询等待用户扫码完成
 *  3. 验证通过后退出（会话保存在持久化浏览器目录，后续 CLI 调用直接可用）
 *
 * 用法: node verify.mjs [最长等待秒数，默认 300]
 */
import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';
import { writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKS_URL = 'https://mp.toutiao.com/profile_v4/analysis/works-overall/all';
const maxWaitSec = parseInt(process.argv[2] || '300', 10);

const isVerifyPayload = (obj) => {
  try {
    const s = JSON.stringify(obj);
    return s.includes('"qrcode":"data:image') || s.includes('qrcode_index_url') || s.includes('身份验证');
  } catch { return false; }
};

async function main() {
  const { context, page } = await launchBrowser({ account: 'default', headless: false });

  let qrSavedPath = null;
  let lastVerifySeen = false;

  context.on('response', async (res) => {
    try {
      const ct = res.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      const body = await res.text();
      if (!body || body.length > 200000) return;
      const json = JSON.parse(body);
      if (isVerifyPayload(json)) {
        lastVerifySeen = true;
        // 提取 base64 二维码
        const findQr = (o) => {
          if (!o || typeof o !== 'object') return null;
          if (typeof o.qrcode === 'string' && o.qrcode.startsWith('data:image')) return o.qrcode;
          for (const v of Object.values(o)) {
            const r = findQr(v);
            if (r) return r;
          }
          return null;
        };
        const qr = findQr(json);
        if (qr && !qrSavedPath) {
          const b64 = qr.split(',')[1];
          const out = join(__dirname, 'verify-qrcode.png');
          writeFileSync(out, Buffer.from(b64, 'base64'));
          qrSavedPath = out;
          console.log('QR_SAVED:' + out);
        }
      }
    } catch {}
  });

  console.log('STEP:open:' + new Date().toISOString());
  await page.goto(WORKS_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});

  const deadline = Date.now() + maxWaitSec * 1000;
  let verified = false;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    if (qrSavedPath) {
      // 等待用户扫码；每次轮询重新加载页面，检测验证是否已通过
      lastVerifySeen = false;
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 4000));
      if (!lastVerifySeen) {
        verified = true;
        break;
      }
    } else {
      // 未出现验证墙，且页面仍在数据分析页 → 视为已登录可用
      if (page.url().includes('works-overall') && !page.url().includes('login')) {
        verified = true;
        break;
      }
    }
  }

  console.log('RESULT:' + (verified ? 'VERIFIED' : 'TIMEOUT'));
  await closeBrowser(context);
  process.exit(verified ? 0 : 2);
}

main().catch((e) => { console.error(e); process.exit(1); });
