/**
 * 写操作风控探测 v2（临时脚本，验证完删除）
 * 用 state.json 注入登录态（profile 已失效），抓真实写请求，
 * 判断哪些写操作能脱离浏览器纯 HTTP 直连、需要哪些风控参数。
 * 只做「存草稿」这类可逆操作，验证后清理。
 */
import { launchWithState } from './lib/session.mjs';
import { writeFileSync } from 'node:fs';

const { context, page, sessionSource } = await launchWithState({ headless: false });
console.log('[session] source =', sessionSource);

const caps = [];
page.on('request', (req) => {
  const u = req.url();
  if (!/mp\.toutiao\.com|snssdk\.com/.test(u)) return;
  const method = req.method();
  if (method === 'GET' && !/anti-token|publish|draft|save|check|token/i.test(u)) return;
  let urlObj;
  try { urlObj = new URL(u); } catch { return; }
  const h = req.headers() || {};
  const hdr = {};
  for (const k of Object.keys(h)) {
    if (/sign|token|csrf|bogus|nonce|anti|secsdk|x-.*token/i.test(k)) hdr[k] = String(h[k]).slice(0, 120);
  }
  const qs = {};
  for (const k of urlObj.searchParams.keys()) qs[k] = (urlObj.searchParams.get(k) || '').slice(0, 120);
  let body = null;
  try { if (req.postData()) body = req.postData().slice(0, 1200); } catch {}
  caps.push({ method, url: u.slice(0, 500), path: urlObj.pathname, qs, hdr, body, resourceType: req.resourceType() });
});

const responses = [];
page.on('response', async (res) => {
  const u = res.url();
  if (!/mp\.toutiao\.com/.test(u) || res.request().method() === 'GET') return;
  try {
    const t = await res.text();
    responses.push({ status: res.status(), url: u.slice(0, 300), body: t.slice(0, 500) });
  } catch {}
});

await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', { waitUntil: 'domcontentloaded', timeout: 25000 });
await page.waitForTimeout(5000);
console.log('[url]', page.url().slice(0, 120));
console.log('[title-input]', await page.locator('textarea, input[placeholder*="标题"], [contenteditable="true"]').count());

// 填内容 → 点存草稿（可逆）
try {
  const editors = page.locator('[contenteditable="true"]');
  const n = await editors.count();
  console.log('[editors]', n);
  const title = page.locator('textarea[placeholder*="标题"], input[placeholder*="标题"]').first();
  if (await title.count()) await title.fill('接口风控验证-临时草稿').catch(async () => { await title.click(); await page.keyboard.type('接口风控验证-临时草稿'); });
  else if (n > 0) { await editors.first().click(); await page.keyboard.type('接口风控验证-临时草稿'); }
  if (n > 1) { await editors.last().click(); await page.keyboard.type('临时内容，仅用于验证写接口风控，稍后删除。'); }
  await page.waitForTimeout(800);
  const btn = page.locator('button:has-text("存草稿")').first();
  console.log('[draft-btn]', await btn.count());
  if (await btn.count()) {
    const before = caps.length;
    await btn.click({ timeout: 8000 }).catch((e) => console.log('[click-fail]', e.message.slice(0, 80)));
    await page.waitForTimeout(5000);
    console.log(`[draft] 点击后新增请求 ${caps.length - before} 条`);
  }
} catch (e) { console.log('[draft-fail]', e.message.slice(0, 120)); }

writeFileSync('/tmp/tt-write-caps2.json', JSON.stringify({ caps, responses }, null, 1));
console.log(`\n=== 捕获 ${caps.length} 个接口 / ${responses.length} 个响应 ===`);
for (const c of caps) {
  if (c.method === 'GET' && !/anti-token|publish|draft|save/i.test(c.path)) continue;
  console.log(`${c.method} ${c.path}`);
  if (Object.keys(c.qs).length) console.log('   QS:', JSON.stringify(c.qs).slice(0, 400));
  if (Object.keys(c.hdr).length) console.log('   HDR:', JSON.stringify(c.hdr).slice(0, 300));
  if (c.body) console.log('   BODY:', c.body.slice(0, 400).replace(/\s+/g, ' '));
}
console.log('\n=== 写操作响应 ===');
for (const r of responses) console.log(r.status, r.url.slice(0, 160), '=>', r.body.slice(0, 220).replace(/\s+/g, ' '));
await context.close();
