import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';

const candidates = [
  'https://mp.toutiao.com/profile_v4/weitoutiao/publish',
  'https://mp.toutiao.com/profile_v4/weitoutiao/manage',
  'https://mp.toutiao.com/profile_v4/manage/content/draft',
];

const { context, page } = await launchBrowser({ account: 'default', headless: false });
let i = 0;
for (const url of candidates) {
  i++;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40000 });
    await new Promise(r => setTimeout(r, 5000));
    const shot = `/tmp/explore_${i}.png`;
    await page.screenshot({ path: shot, fullPage: false });
    const info = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body.innerText || '').slice(0, 600).replace(/\n+/g, ' | '),
      draftEls: [...document.querySelectorAll('*')].filter(e => e.children.length === 0 && /草稿/.test(e.textContent || '')).slice(0, 6).map(e => e.outerHTML.slice(0, 160)),
    }));
    console.log(JSON.stringify({ n: i, req: url, ...info, shot }, null, 1));
  } catch (e) {
    console.log(JSON.stringify({ n: i, req: url, error: e.message.slice(0, 120) }));
  }
}
await closeBrowser(context);
process.exit(0);
