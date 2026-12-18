/**
 * 数据日报：注入会话，抓作品数据 / 粉丝数据 / 收益数据三页的 DOM 指标
 * 用法：node daily-report.mjs [--json]
 */
import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';
import { getDailyReport } from './lib/direct-api.mjs';
import { todayStamp } from './lib/logtime.mjs';

// 统一口径：优先 HTTP 直连（与工作台/洞察同源），只有直连不可用才降级 DOM 抓取。
// 这样避免 21:30 日报自动化产出与工作台对不上的旧口径数字（如全网推荐流播放量）。
try {
  const acct = process.env.TT_ACCOUNT || 'default';
  const direct = await getDailyReport(acct);
  if (direct.ok) {
    console.log(JSON.stringify({ ...direct, loggedIn: true, hadState: true }, null, 2));
    process.exit(0);
  }
} catch {
  // 直连失败，落到下面的 DOM 兜底
}

const PAGES = {
  works: 'https://mp.toutiao.com/profile_v4/analysis/works-overall/all',
  fans: 'https://mp.toutiao.com/profile_v4/analysis/fans/overview',
  income: 'https://mp.toutiao.com/profile_v4/analysis/income-overview',
};

/** 从 body 文本按「标签+数值」提取，兼容带换行和空格的排版 */
function extract(text, patterns) {
  const out = {};
  for (const [label, re] of patterns) {
    const m = text.match(re);
    if (m) out[label] = m[1].replace(/\s/g, '');
  }
  return out;
}

const WORKS_PATTERNS = [
  // 头条在跨天更新期会把「昨日XX」简写成「XX」，两种都兼容
  ['昨日展现量', /(?:昨日)?展现量\s*([\d,]+)/],
  ['昨日阅读播放量', /(?:昨日)?阅读(?:\(播放\))?量\s*([\d,]+)/],
  ['粉丝展现量', /粉丝展现量\s*([\d,]+)/],
  ['粉丝阅读量', /粉丝阅读(?:\(播放\))?量\s*([\d,]+)/],
  ['昨日点赞量', /(?:昨日)?点赞量\s*([\d,]+)/],
  ['昨日评论量', /(?:昨日)?评论量\s*([\d,]+)/],
];

const FANS_PATTERNS = [
  ['粉丝总数', /粉丝总数[量]?\s*([\d,]+)/],
  ['昨日净增', /净增粉丝\s*([+\-\d,]+)/],
  ['新增粉丝', /新增粉丝\s*([+\-\d,]+)/],
  ['活跃粉丝', /活跃粉丝\s*([\d,]+)/],
  ['活跃占比', /活跃粉丝占比\s*([\d.]+%)/],
];

const INCOME_PATTERNS = [
  ['昨日收益', /昨日收益\s*([\d,.]+)/],
  ['今日收益', /今日收益\s*([\d,.]+)/],
  ['累计收益', /累计收益\s*([\d,.]+)/],
  ['总收益', /总收益\s*([\d,.]+)/],
];

const { context, page, hadState } = await launchWithState({ headless: true });
const result = { date: todayStamp(), hadState, loggedIn: true, works: {}, fans: {}, income: {}, errors: [] };

try {
  for (const [key, url] of Object.entries(PAGES)) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 40000 });
      await sleep(5000);
      if (!isLoggedIn(page)) { result.loggedIn = false; break; }
      const body = await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' '));
      if (key === 'works') Object.assign(result.works, extract(body, WORKS_PATTERNS));
      if (key === 'fans') Object.assign(result.fans, extract(body, FANS_PATTERNS));
      if (key === 'income') Object.assign(result.income, extract(body, INCOME_PATTERNS));

      // 粉丝页再抓总粉丝数（页面可能直接显示“粉丝 458”）
      if (key === 'fans' && !result.fans['粉丝总数']) {
        const m = body.match(/粉丝\s*([\d,]+)/);
        if (m) result.fans['粉丝总数'] = m[1];
      }
    } catch (e) {
      result.errors.push({ page: key, error: e.message.slice(0, 120) });
    }
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  await context.close();
}
