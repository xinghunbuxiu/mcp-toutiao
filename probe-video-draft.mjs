import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';

const { context, page } = await launchWithState({ headless: true });
const out = {};
try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/draft', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(6000);
  out.listUrl = page.url();

  const before = context.pages().length;
  await page.locator('a.op-button:has-text("编辑")').nth(1).click();
  await sleep(7000);
  const pages = context.pages();
  const ed = pages.length > before ? pages[pages.length - 1] : page;
  await ed.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(6000);
  out.editorUrl = ed.url();
  out.loggedIn = isLoggedIn(ed);
  out.buttons = await ed.evaluate(() =>
    [...document.querySelectorAll('button, a, span, div')]
      .filter((e) => e.children.length === 0)
      .map((e) => (e.textContent || '').trim())
      .filter((t) => t && t.length <= 8 && /发布|存草稿|预览|确定/.test(t))
      .slice(0, 12)
  );
  out.body = (await ed.evaluate(() => document.body.innerText)).slice(0, 300).replace(/\n+/g, ' | ');
  await ed.screenshot({ path: '/tmp/video_editor.png' });
} catch (e) {
  out.error = e.message.slice(0, 200);
}
console.log(JSON.stringify(out, null, 1));
await context.close();
process.exit(0);
