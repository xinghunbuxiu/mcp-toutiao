/**
 * 官方创作活动任务（活动中心 task-list）
 *
 * 用法：
 *   node activity-tools.mjs --list [--kind=article|video|all] [--status=all|unjoined]
 *   node activity-tools.mjs --pick                 # 挑一个适合图文参与的活动
 *
 * 参与机制：头条创作活动 = 带活动话题发布内容（微头条/文章/视频带 #活动名# 即算投稿）。
 * 输出 JSON。
 */
import { launchWithState, verifyLogin, sleep } from './lib/session.mjs';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const LIST_URL = 'https://mp.toutiao.com/profile_v4/activity/task-list';

/** 从列表页 DOM 收集活动卡片 */
async function collect(page) {
  return page.evaluate(() => {
    const best = new Map(); // title -> 最短匹配（最内层卡片）
    for (const e of document.querySelectorAll('div, a')) {
      const t = (e.innerText || '').replace(/\s+/g, ' ').trim();
      // 各段设上限，防止外层容器贪婪吞并多条活动
      const m = t.match(/^(.{2,30}?)\s+(.{4,60}?)\s+奖金总额\s+(.{2,12}?)\s+([\d.]+万?人?)参与$/);
      if (!m) continue;
      const prev = best.get(m[1]);
      if (!prev || t.length < prev._len) best.set(m[1], { title: m[1], desc: m[2], bonus: m[3], participants: m[4], _len: t.length });
    }
    return [...best.values()].map(({ _len, ...rest }) => rest);
  }).catch(() => []);
}

async function applyFilter(page, label) {
  try {
    await page.evaluate((txt) => {
      const el = [...document.querySelectorAll('span, div, a, li')].find(
        (e) => (e.innerText || '').trim() === txt && e.children.length <= 2
      );
      if (el) el.click();
    }, label);
    await sleep(2500);
    return true;
  } catch { return false; }
}

const { context, page } = await launchWithState({ headless: true });
let result;

try {
  const probe = await verifyLogin(page, LIST_URL);
  if (!probe.ok) {
    result = { ok: false, error: '登录态失效，请先扫码登录', reason: probe.reason };
  } else {
    await sleep(6000);
    const kind = arg('--kind', 'all');
    const status = arg('--status', 'all');

    if (status === 'unjoined') await applyFilter(page, '未参与');
    let items;
    if (kind === 'all') {
      // 三轮收集：默认列表 → 文章类 → 视频类，按出现集合标记体裁
      const base = await collect(page);
      await applyFilter(page, '文章类');
      const arts = new Set((await collect(page)).map((i) => i.title));
      await applyFilter(page, '视频类');
      const vids = new Set((await collect(page)).map((i) => i.title));
      items = base.map((i) => ({
        ...i,
        kind: arts.has(i.title) && vids.has(i.title) ? 'all' : arts.has(i.title) ? 'article' : vids.has(i.title) ? 'video' : 'all',
      }));
    } else {
      await applyFilter(page, kind === 'article' ? '文章类' : '视频类');
      items = (await collect(page)).map((i) => ({ ...i, kind }));
    }

    // 当前月份标记（优先推荐当月活动）
    const nowMonth = new Date().getMonth() + 1;
    for (const it of items) {
      it.hashtag = `#${it.title}#`;
      it.currentMonth = it.title.includes(`${nowMonth}月`);
      it.suggestedType = it.kind === 'video' ? 'video' : 'weitoutiao';
    }
    result = { ok: true, total: items.length, date: new Date().toISOString().slice(0, 10), activities: items };

    // --pick：挑一个适合图文/微头条参与的活动
    if (argv.includes('--pick')) {
      const bonusWan = (b) => { const m = String(b).match(/([\d.]+)万/); return m ? parseFloat(m[1]) : 1; };
      const partWan = (p) => { const m = String(p).match(/([\d.]+)万/); return m ? parseFloat(m[1]) : 1; };
      const pool = items.filter((i) => i.kind !== 'video'); // 可发图文的
      const scored = pool
        .map((i) => ({
          ...i,
          // 奖金越高越好；参与人数适中（太高内卷、太低可能已结束）；当月活动加分
          score: bonusWan(i.bonus) * 2 - partWan(i.participants) * 0.3 + (i.currentMonth ? 15 : 0),
        }))
        .sort((a, b) => b.score - a.score);
      const pick = scored[0] || null;
      result.pick = pick
        ? {
            title: pick.title, hashtag: pick.hashtag, desc: pick.desc, bonus: pick.bonus,
            participants: pick.participants, suggestedType: 'weitoutiao',
            tip: `发布内容末尾带上话题 ${pick.hashtag} 即视为参与该活动`,
          }
        : null;
    }
  }
} catch (e) {
  result = { ok: false, error: e.message.slice(0, 200) };
} finally {
  await context.close().catch(() => {});
  console.log(JSON.stringify(result));
  process.exit(0);
}
