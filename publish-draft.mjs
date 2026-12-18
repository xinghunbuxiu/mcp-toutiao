import { launchBrowser, closeBrowser } from '@openclaw-cn/toutiao-ops/src/browser.js';

const { context, page } = await launchBrowser({ account: 'default', headless: false });
const log = (m) => console.log('LOG:' + m);

try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/draft', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await new Promise(r => setTimeout(r, 6000));

  // 找出草稿卡片：包含「编辑」链接的容器
  const cards = await page.evaluate(() => {
    const edits = [...document.querySelectorAll('a.op-button')].filter(a => a.textContent.trim() === '编辑');
    return edits.map((a, i) => {
      let el = a;
      for (let d = 0; d < 8 && el; d++) {
        el = el.parentElement;
        if (el && el.querySelectorAll('img').length > 0) break;
      }
      const box = el || a.parentElement;
      return {
        i,
        imgs: box ? box.querySelectorAll('img').length : 0,
        text: (box ? box.innerText : '').slice(0, 40).replace(/\n/g, ' '),
      };
    });
  });
  log('cards=' + JSON.stringify(cards));

  // 选图片最多的那条（带配图的草稿）
  const target = cards.slice().sort((a, b) => b.imgs - a.imgs)[0];
  log('target=' + JSON.stringify(target));

  const editLinks = page.locator('a.op-button:has-text("编辑")');
  const before = context.pages().length;
  await editLinks.nth(target.i).click();

  await new Promise(r => setTimeout(r, 5000));
  const pages = context.pages();
  const editor = pages.length > before ? pages[pages.length - 1] : page;
  log('editor_url=' + editor.url());
  await editor.waitForLoadState('domcontentloaded').catch(() => {});
  await new Promise(r => setTimeout(r, 5000));
  await editor.screenshot({ path: '/tmp/draft_editor.png' });

  // 确认正文已加载
  const loaded = await editor.evaluate(() => (document.body.innerText || '').includes('兵马俑'));
  log('content_loaded=' + loaded);

  // 点击发布
  const pubBtn = editor.locator('button:has-text("发布")').first();
  await pubBtn.waitFor({ timeout: 15000 });
  log('clicking_publish');
  await pubBtn.click();

  await new Promise(r => setTimeout(r, 6000));
  await editor.screenshot({ path: '/tmp/draft_after_publish.png' });

  // 处理可能的二次确认弹窗
  for (const label of ['确认发布', '确定', '继续发布']) {
    const b = editor.locator(`button:has-text("${label}")`).first();
    if (await b.count()) {
      const visible = await b.isVisible().catch(() => false);
      if (visible) {
        log('confirm=' + label);
        await b.click().catch(() => {});
        await new Promise(r => setTimeout(r, 4000));
        break;
      }
    }
  }

  const after = await editor.evaluate(() => ({
    url: location.href,
    text: (document.body.innerText || '').slice(0, 300).replace(/\n+/g, ' | '),
  }));
  log('after=' + JSON.stringify(after));
} finally {
  await closeBrowser(context);
}
process.exit(0);
