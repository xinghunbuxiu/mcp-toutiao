import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';

const { context, page, hadState } = await launchWithState({ headless: true });
const apiHits = [];
page.on('response', async (resp) => {
  try {
    const url = resp.url();
    const ct = resp.headers()['content-type'] || '';
    if (!ct.includes('json')) return;
    if (/analysis|statistic|overview|income|fans_data|data_overview|pgc\/ma/.test(url)) {
      const txt = await resp.text();
      apiHits.push({ url: url.split('?')[0], status: resp.status(), head: txt.slice(0, 200) });
    }
  } catch {}
});

try {
  await page.goto('https://mp.toutiao.com/profile_v4/analysis/works-overall/all', {
    waitUntil: 'domcontentloaded', timeout: 40000,
  });
  await sleep(6000);
  console.log('LOGGED_IN:', isLoggedIn(page));
  console.log('URL:', page.url());
  const body = await page.evaluate(() => document.body.innerText.slice(0, 400));
  console.log('BODY:', body.replace(/\n+/g, ' | '));
  console.log('API_HITS:', apiHits.length);
  apiHits.slice(0, 5).forEach((h) => console.log(' ', h.status, h.url, h.head.slice(0, 90)));
} finally { await context.close(); }
