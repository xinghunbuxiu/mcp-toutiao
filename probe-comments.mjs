import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';

const { context, page, hadState } = await launchWithState({ headless: true });
const apiHits = [];
page.on('response', async (resp) => {
  try {
    const url = resp.url();
    const ct = resp.headers()['content-type'] || '';
    if (!ct.includes('json')) return;
    if (url.includes('comment') || url.includes('interaction')) {
      const txt = await resp.text();
      apiHits.push({ url: url.split('?')[0], status: resp.status(), len: txt.length, head: txt.slice(0, 300) });
    }
  } catch {}
});

try {
  await page.goto('https://mp.toutiao.com/profile_v4/manage/comment/all', {
    waitUntil: 'domcontentloaded', timeout: 40000,
  });
  await sleep(6000);
  console.log('HAD_STATE:', hadState);
  console.log('LOGGED_IN:', isLoggedIn(page));
  console.log('URL:', page.url());
  const body = await page.evaluate(() => document.body.innerText.slice(0, 600));
  console.log('BODY:', body.replace(/\n+/g, ' | '));
  const items = await page.$$eval('.all-comment-item-wrap', (els) => els.length).catch(() => -1);
  console.log('COMMENT_ITEMS:', items);
  console.log('API_HITS:', JSON.stringify(apiHits.slice(0, 6), null, 1));
} finally {
  await context.close();
}
