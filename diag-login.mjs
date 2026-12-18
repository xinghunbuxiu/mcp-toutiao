import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';

const headless = process.argv[2] !== 'headed';
const { context, page } = await launchBrowser({ account: 'default', headless });
const out = { headless };
try {
  const cookies = await context.cookies('https://mp.toutiao.com');
  out.cookieCount = cookies.length;
  out.ua = await page.evaluate(() => navigator.userAgent);
  await page.goto('https://mp.toutiao.com/', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise(r => setTimeout(r, 6000));
  out.url = page.url();
  out.title = await page.title();
  out.bodyText = (await page.evaluate(() => document.body.innerText)).slice(0, 200).replace(/\n+/g, ' | ');
  await page.screenshot({ path: `/tmp/diag_${headless ? 'headless' : 'headed'}.png` });
} catch (e) {
  out.error = e.message.slice(0, 200);
}
console.log(JSON.stringify(out, null, 1));
await closeBrowser(context);
process.exit(0);
