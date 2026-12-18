import { launchWithState, sleep } from './lib/session.mjs';
const { context, page } = await launchWithState({ headless: true });
try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/comment/all', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await sleep(6000);
  const items = await page.$$('.all-comment-item-wrap');
  for (const item of items) {
    const t = await item.evaluate((el) => el.innerText);
    if (!t.includes('好听') && !t.includes('@豆包')) continue;
    console.log('===', t.replace(/\n+/g, ' | ').slice(0, 220));
    const digg = await item.$('.digg');
    if (digg) console.log('DIGG_CLASS:', await digg.evaluate((el) => el.className));
    // 点开回复看子评论
    const icon = await item.$('.comment-item-actions .comment');
    if (icon) {
      await icon.click();
      await sleep(1500);
      const after = await item.evaluate((el) => el.innerText);
      console.log('AFTER_CLICK:', after.replace(/\n+/g, ' | ').slice(0, 350));
    }
  }
} finally { await context.close(); }
