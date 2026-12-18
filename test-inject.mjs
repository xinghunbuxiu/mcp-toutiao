import { launchWithState, isLoggedIn, saveState, sleep } from './lib/session.mjs';

const { context, page, hadState } = await launchWithState({ headless: true });
const out = { hadState, headless: true };
try {
  await page.goto('https://mp.toutiao.com/profile_v4/weitoutiao', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(7000);
  out.url = page.url();
  out.loggedIn = isLoggedIn(page);
  out.cookies = (await context.cookies('https://mp.toutiao.com')).length;
  if (out.loggedIn) await saveState(context);
  await page.screenshot({ path: '/tmp/inject_test.png' });
} catch (e) {
  out.error = e.message.slice(0, 200);
}
console.log(JSON.stringify(out, null, 1));
await context.close();
process.exit(0);
