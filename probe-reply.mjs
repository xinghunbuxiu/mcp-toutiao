import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';
const { context, page } = await launchWithState({ headless: true });
try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/comment/all', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await sleep(6000);
  const items = await page.$$('.all-comment-item-wrap');
  for (const item of items) {
    const t = await item.evaluate((el) => el.innerText);
    if (!t.includes('@豆包')) continue;
    console.log('ITEM TEXT:', t.replace(/\n+/g, ' | ').slice(0, 300));
    const html = await item.evaluate((el) => el.outerHTML.slice(0, 2500));
    console.log('HTML:', html);
    const clickables = await item.evaluate((el) =>
      [...el.querySelectorAll('*')].filter((x) => /回复|收起|展开/.test(x.textContent || '') && x.children.length === 0)
        .map((x) => ({ tag: x.tagName, cls: x.className, text: x.textContent.trim().slice(0, 30) }))
    );
    console.log('CLICKABLES:', JSON.stringify(clickables, null, 1));
    break;
  }
} finally { await context.close(); }
