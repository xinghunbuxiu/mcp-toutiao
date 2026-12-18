import { chromium } from 'playwright-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { join } from 'path';
import { homedir } from 'os';

chromium.use(StealthPlugin());

const dir = join(homedir(), '.toutiao-ops/accounts/default/browser-data');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';

const ctx = await chromium.launchPersistentContext(dir, {
  headless: true,
  userAgent: UA,
  viewport: { width: 1440, height: 900 },
  locale: 'zh-CN',
  timezoneId: 'Asia/Shanghai',
  args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
  ignoreDefaultArgs: ['--enable-automation'],
});
const page = ctx.pages()[0] || await ctx.newPage();
const out = {};
try {
  await page.goto('https://mp.toutiao.com/profile_v4/weitoutiao', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise(r => setTimeout(r, 7000));
  out.url = page.url();
  out.ua = await page.evaluate(() => navigator.userAgent);
  out.loggedIn = !page.url().includes('/auth/page/login');
  out.text = (await page.evaluate(() => document.body.innerText)).slice(0, 200).replace(/\n+/g, ' | ');
  await page.screenshot({ path: '/tmp/ua_test.png' });
} catch (e) {
  out.error = e.message.slice(0, 200);
}
console.log(JSON.stringify(out, null, 1));
await ctx.close();
process.exit(0);
