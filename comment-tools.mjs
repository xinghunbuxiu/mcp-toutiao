/**
 * 评论互动工具：用注入登录态的方式拉取 / 回复 / 点赞评论
 * 用法：
 *   node comment-tools.mjs --list
 *   node comment-tools.mjs --reply "<评论片段>" "<回复内容>"
 *   node comment-tools.mjs --like "<评论片段>"
 */
import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';

const PAGE = 'https://mp.toutiao.com/profile_v4/manage/comment/all';
const argv = process.argv.slice(2);

function arg(name, def = null) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

async function openCommentPage() {
  const { context, page, hadState } = await launchWithState({ headless: true });
  const api = [];
  page.on('response', async (resp) => {
    try {
      const url = resp.url();
      if (!url.includes('comment') || !url.includes('mp.toutiao.com')) return;
      const ct = resp.headers()['content-type'] || '';
      if (!ct.includes('json')) return;
      const txt = await resp.text();
      const json = JSON.parse(txt);
      if (json && (Array.isArray(json.data) || json.data?.comments || json.data?.comment_list)) {
        api.push(json);
      }
    } catch {}
  });
  await page.goto(PAGE, { waitUntil: 'domcontentloaded', timeout: 40000 });
  for (let i = 0; i < 8 && api.length === 0; i++) await sleep(1500);
  if (!isLoggedIn(page)) {
    await context.close();
    throw new Error('NOT_LOGGED_IN');
  }
  return { context, page, api };
}

function flatten(api) {
  const rows = [];
  for (const res of api) {
    for (const c of res.data || []) {
      const article = c.article_info || {};
      rows.push({
        id: c.id_str || c.id,
        user: (c.user && c.user.name) || c.user_name || '',
        isFans: Boolean(c.user && (c.user.is_fans || c.is_fans)),
        content: (c.text || c.content || '').replace(/\n/g, ' ').slice(0, 160),
        article: (article.title || '').slice(0, 60),
        articleType: article.article_type || '',
        time: c.create_time ? new Date(c.create_time * 1000).toISOString() : '',
        replyCount: c.reply_count || 0,
        likeCount: c.digg_count || 0,
        raw: c,
      });
    }
  }
  return rows;
}

const { context, page, api } = await openCommentPage();

try {
  if (api.length === 0) {
    console.log(JSON.stringify({ ok: false, reason: 'no_api_data' }));
  } else if (argv.includes('--list')) {
    const rows = flatten(api);
    console.log(JSON.stringify({ ok: true, count: rows.length, comments: rows }, null, 1));
  } else if (argv.includes('--reply')) {
    const key = arg('--reply');
    const text = arg('--content');
    if (!key || !text) { console.log(JSON.stringify({ ok: false, reason: 'missing args' })); process.exit(0); }
    const items = await page.$$('.all-comment-item-wrap');
    let found = null;
    for (const item of items) {
      const t = await item.evaluate((el) => el.innerText);
      if (t.includes(key)) { found = item; break; }
    }
    if (!found) { console.log(JSON.stringify({ ok: false, reason: 'not_found', key })); process.exit(0); }
    let replyBtn = await found.$('text=回复');
    if (!replyBtn) replyBtn = await found.$('.comment-item-actions .comment');
    if (!replyBtn) { console.log(JSON.stringify({ ok: false, reason: 'no_reply_btn' })); process.exit(0); }
    await replyBtn.click();
    await sleep(1200);
    const ta = await page.$('textarea:visible') || await page.$('[contenteditable="true"]:visible');
    if (!ta) { console.log(JSON.stringify({ ok: false, reason: 'no_input' })); process.exit(0); }
    await ta.fill(text);
    await sleep(500);
    const btns = await page.$$('button:visible');
    let sent = false;
    for (const b of btns) {
      const label = await b.evaluate((el) => el.innerText.trim());
      if (label === '发布' || label === '发送' || label === '回复') {
        await b.click(); sent = true; break;
      }
    }
    await sleep(2500);
    console.log(JSON.stringify({ ok: sent, key, text }));
  } else if (argv.includes('--like')) {
    const key = arg('--like');
    const items = await page.$$('.all-comment-item-wrap');
    let found = null;
    for (const item of items) {
      const t = await item.evaluate((el) => el.innerText);
      if (t.includes(key)) { found = item; break; }
    }
    if (!found) { console.log(JSON.stringify({ ok: false, reason: 'not_found', key })); process.exit(0); }
    const digg = await found.$('.digg');
    if (!digg) { console.log(JSON.stringify({ ok: false, reason: 'no_digg' })); process.exit(0); }
    await digg.click();
    await sleep(1200);
    console.log(JSON.stringify({ ok: true, key }));
  } else {
    console.log(JSON.stringify({ ok: false, reason: 'no_action' }));
  }
} finally {
  await context.close();
}
