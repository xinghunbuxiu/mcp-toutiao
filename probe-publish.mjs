/**
 * 定位真实发布/存草稿接口（临时脚本）
 * 只抓请求，不提交有效内容；随后用纯 Node 带非法参数复现，判断风控是否拦截。
 */
import { launchWithState } from './lib/session.mjs';
import { writeFileSync } from 'node:fs';

const { context, page } = await launchWithState({ headless: false });
const posts = [];
page.on('request', (req) => {
  const u = req.url();
  if (!/mp\.toutiao\.com/.test(u) || req.method() === 'GET') return;
  let body = null;
  try { body = req.postData()?.slice(0, 2000) || null; } catch {}
  posts.push({ url: u.slice(0, 600), path: new URL(u).pathname, body,
    hdr: Object.fromEntries(Object.entries(req.headers() || {}).filter(([k]) => /token|sign|csrf/i.test(k))) });
});

await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', { waitUntil: 'domcontentloaded', timeout: 25000 });
await page.waitForTimeout(5000);
console.log('[url]', page.url().slice(0, 100));
console.log('[frames]', page.frames().length);

const btns = await page.locator('button').allTextContents();
console.log('[buttons]', JSON.stringify(btns.map((b) => b.trim()).filter(Boolean).slice(0, 40)));
const spans = await page.locator('text=/草稿|发布|预览/').allTextContents().catch(() => []);
console.log('[draft/publish texts]', JSON.stringify(spans.slice(0, 20)));

// 输入内容，再找存草稿按钮（可能文案不同）
try {
  const title = page.locator('textarea[placeholder*="标题"], input[placeholder*="标题"]').first();
  if (await title.count()) await title.fill('接口验证临时草稿').catch(() => {});
  const ed = page.locator('[contenteditable="true"]').last();
  if (await ed.count()) { await ed.click(); await page.keyboard.type('临时内容，验证后删除'); }
  await page.waitForTimeout(1200);
  const cand = page.locator('button:has-text("草稿"), [role="button"]:has-text("草稿")').first();
  console.log('[draft candidate]', await cand.count());
  if (await cand.count()) {
    const before = posts.length;
    await cand.click({ timeout: 8000 }).catch((e) => console.log('[click-fail]', e.message.slice(0, 80)));
    await page.waitForTimeout(5000);
    console.log(`[after draft click] 新增 POST ${posts.length - before}`);
  }
} catch (e) { console.log('[fill-fail]', e.message.slice(0, 100)); }

writeFileSync('/tmp/tt-publish-posts.json', JSON.stringify(posts, null, 1));
console.log(`\n=== 共 ${posts.length} 个 POST ===`);
for (const p of posts) {
  if (/monitor_browser|collect|word_check|title_punctuation|spell_check|ttwid|set_store|jingxuan|bcs\/notice/i.test(p.path)) continue;
  console.log(p.path, '\n   URL:', p.url, '\n   HDR:', JSON.stringify(p.hdr).slice(0, 300), '\n   BODY:', (p.body || '').slice(0, 500).replace(/\s+/g, ' '));
}
await context.close();
