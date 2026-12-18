/**
 * 抓「自动保存草稿」写接口（临时脚本）
 * 编辑器输入后等待自动保存触发，记录 POST；不点任何发布按钮。
 * 之后用纯 Node 带非法参数复现，验证风控；产生的临时草稿会清理。
 */
import { launchWithState } from './lib/session.mjs';
import { writeFileSync } from 'node:fs';

const { context, page } = await launchWithState({ headless: false });
const posts = [];
page.on('request', (req) => {
  const u = req.url();
  if (!/mp\.toutiao\.com/.test(u) || req.method() === 'GET') return;
  let body = null;
  try { body = req.postData()?.slice(0, 3000) || null; } catch {}
  const h = req.headers() || {};
  posts.push({ url: u.slice(0, 600), path: new URL(u).pathname, body,
    hdr: Object.fromEntries(Object.entries(h).filter(([k]) => /token|sign|csrf|content-type/i.test(k))) });
});

await page.goto('https://mp.toutiao.com/profile_v4/graphic/publish', { waitUntil: 'domcontentloaded', timeout: 25000 });
await page.waitForTimeout(5000);
const title = page.locator('textarea[placeholder*="标题"], input[placeholder*="标题"]').first();
if (await title.count()) { await title.fill('接口验证临时草稿').catch(() => {}); }
const ed = page.locator('[contenteditable="true"]').last();
if (await ed.count()) { await ed.click(); await page.keyboard.type('临时内容，仅用于验证保存草稿接口，稍后删除。'); }
// 触发失焦 + 等待自动保存
await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
await page.waitForTimeout(14000);

writeFileSync('/tmp/tt-draft-posts.json', JSON.stringify(posts, null, 1));
console.log(`=== 共 ${posts.length} 个 POST ===`);
for (const p of posts) {
  if (/monitor_browser|collect|\/ttwid\/|title_punctuation|word_check|spell_check|set_store|jingxuan|bcs\/notice|anti-token/i.test(p.path)) continue;
  console.log(p.path, '\n   URL:', p.url, '\n   HDR:', JSON.stringify(p.hdr).slice(0, 260), '\n   BODY:', (p.body || '').slice(0, 600).replace(/\s+/g, ' '));
}
await context.close();
