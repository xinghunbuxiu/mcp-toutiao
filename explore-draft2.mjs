import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';

const { context, page } = await launchBrowser({ account: 'default', headless: false });
try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/draft', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise(r => setTimeout(r, 7000));
  await page.screenshot({ path: '/tmp/draft_1.png' });
  const info = await page.evaluate(() => {
    const bodyText = (document.body.innerText || '').slice(0, 1200);
    const buttons = [...document.querySelectorAll('button, a, span')]
      .filter(e => e.children.length === 0 && /发布|编辑|删除|草稿/.test(e.textContent || ''))
      .slice(0, 20)
      .map(e => ({ tag: e.tagName, cls: (e.className || '').toString().slice(0, 60), text: e.textContent.trim().slice(0, 20) }));
    return { url: location.href, bodyText, buttons };
  });
  console.log(JSON.stringify(info, null, 1));
} finally {
  await closeBrowser(context);
}
process.exit(0);
