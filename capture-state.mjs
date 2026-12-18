import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';
import { writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const ACCOUNT = (process.argv.includes('--account') ? process.argv[process.argv.indexOf('--account') + 1] : null) || process.env.TT_ACCOUNT || 'default';
const STATE = join(homedir(), '.toutiao-ops/accounts', ACCOUNT, 'state.json');

const { context, page } = await launchBrowser({ account: ACCOUNT, headless: false });
const out = {};
try {
  await page.goto('https://mp.toutiao.com/profile_v4/weitoutiao', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise(r => setTimeout(r, 7000));
  out.url = page.url();
  out.loggedIn = !page.url().includes('/auth/page/login');
  const state = await context.storageState();
  out.cookies = state.cookies.length;
  out.origins = state.origins.map(o => ({ origin: o.origin, keys: o.localStorage.length }));
  writeFileSync(STATE, JSON.stringify(state, null, 1));
  out.saved = STATE;
} catch (e) {
  out.error = e.message.slice(0, 200);
}
console.log(JSON.stringify(out, null, 1));
await closeBrowser(context);
process.exit(0);
