/**
 * 草稿箱排队发布器
 *
 * 静默运行（无头），把草稿箱里的微头条按 3~8 分钟随机间隔逐条发布。
 * 草稿箱空了就每 5 分钟轮询一次，等待新草稿，不占用前台。
 *
 * 用法:
 *   node draft-queue.mjs                 # 常驻轮询，3~8 分钟一条
 *   node draft-queue.mjs --once          # 只发一条就退出
 *   node draft-queue.mjs --max 5         # 最多发 5 条后退出
 *   node draft-queue.mjs --list          # 只列草稿，不发布
 *   node draft-queue.mjs --headed        # 有头模式（调试用）
 *   node draft-queue.mjs --min 3 --max-gap 8
 */
import { launchWithState, isLoggedIn, saveState, sleep, randBetween } from './lib/session.mjs';
import * as direct from './lib/direct-api.mjs';
import { appendFileSync, mkdirSync, existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { homedir } from 'os';
import { pathToFileURL } from 'url';
import { join, dirname } from 'path';
import { nowStamp } from './lib/logtime.mjs';
import { applyOverride, readOverride } from './lib/queue-override.mjs';
import { readHeld } from './lib/hold-list.mjs';
import * as bubble from './lib/sprite-bubble.mjs';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const num = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 ? Number(argv[i + 1]) || d : d;
};

// 读取已批准策略下发的运行时配置；命令行显式参数优先
const RUNTIME = (() => {
  try { return JSON.parse(readFileSync(join(homedir(), '.toutiao-ops', 'execution-config.json'), 'utf8')); }
  catch { return null; }
})();
const Q = applyOverride(RUNTIME?.queue || {});

const OPTS = {
  headed: has('--headed'),
  once: has('--once'),
  listOnly: has('--list'),
  maxCount: has('--max') ? num('--max', Infinity) : Infinity,
  gapMin: has('--min') ? num('--min', 3) : (Q.gapMin ?? 3),
  gapMax: has('--max-gap') ? num('--max-gap', 8) : (Q.gapMax ?? 8),
  idlePollMin: has('--idle') ? num('--idle', 5) : (Q.idlePollMin ?? 5),
  slots: Q.slots || [],
  windowMin: Q.windowMin ?? 20,
  // 每个窗口最多发几条：以前写死 1 条，30 条视频稿要发一个月。
  // 策略里配 queue.perWindow / publish.perWindow，或者命令行 --per-window N 覆盖。
  perWindow: has('--per-window') ? Math.max(1, num('--per-window', 1)) : Math.max(1, Number(Q.perWindow ?? 1)),
  runtimeDate: RUNTIME?.date || null,
  match: (() => {
    const i = argv.indexOf('--match');
    return i >= 0 ? argv[i + 1] : '';
  })(),
};

/** 策略时段窗口：常驻队列只在批准的发档窗口内发布，手动 --once/--list 不受限 */
function currentSlot() {
  if (!OPTS.slots.length || OPTS.once || OPTS.listOnly) return null;
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const win = OPTS.windowMin;
  let best = null, bestDiff = Infinity;
  for (const s of OPTS.slots) {
    const [h, m] = String(s).split(':').map(Number);
    const t = h * 60 + m;
    const d = Math.abs(mins - t);
    if (d <= win && d < bestDiff) { best = s; bestDiff = d; }
  }
  return best;
}

/** 距下一窗口开始的毫秒数（已确认当前不在任何窗口内） */
function nextWindowMs() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const win = OPTS.windowMin;
  let best = Infinity;
  for (const s of OPTS.slots) {
    const [h, m] = String(s).split(':').map(Number);
    let start = h * 60 + m - win;
    if (start <= mins) start += 1440;
    best = Math.min(best, start - mins);
  }
  return Math.max(1, best) * 60 * 1000;
}

const LOG = join(homedir(), '.toutiao-ops', 'publish-queue.log');
const GIDS = join(homedir(), '.toutiao-ops', 'published-gids.json');
const WINS = join(homedir(), '.toutiao-ops', 'publish-windows.json');

/** 策略窗口计数落盘：以前只放在内存里，队列一重启就清零，
 *  同一个 20:00 窗口会连着发 2~3 条（12-11 实测 3 条 vs 策略 1 条）。
 *  落盘后按「日期 + 窗口」记账，重启也认账。 */
export function loadWindowCounts() {
  try {
    const v = JSON.parse(readFileSync(WINS, 'utf8'));
    if (v.date !== new Date().toDateString()) return new Map();
    return new Map(Object.entries(v.slots || {}));
  } catch { return new Map(); }
}
export function saveWindowCounts(map) {
  try {
    const slots = {};
    for (const [k, n] of map) slots[k] = n;
    writeFileSync(WINS, JSON.stringify({ date: new Date().toDateString(), slots }, null, 1));
  } catch {}
}

/** 已发布 gid 落盘：进程重启后不会把同一条草稿再发一遍（微头条发布后原草稿若没删掉就会重复） */
function loadPublishedGids() {
  try {
    const v = JSON.parse(readFileSync(GIDS, 'utf8'));
    const cutoff = Date.now() - 30 * 86400000;
    return new Set((v.items || []).filter((x) => x.at > cutoff).map((x) => String(x.gid)));
  } catch { return new Set(); }
}
function savePublishedGid(gid) {
  if (!gid) return;
  try {
    let v = { items: [] };
    try { v = JSON.parse(readFileSync(GIDS, 'utf8')); } catch {}
    const items = (v.items || []).filter((x) => String(x.gid) !== String(gid));
    items.push({ gid: String(gid), at: Date.now() });
    writeFileSync(GIDS, JSON.stringify({ items: items.slice(-200) }, null, 1));
  } catch {}
}

function log(msg) {
  const line = `[${nowStamp()}] ${msg}`;
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, line + '\n');
  } catch {}
  if (process.env.TT_VERBOSE) console.log(line);
}

/** 读草稿列表：纯 HTTP 直连（不再启动浏览器去点页面）
 *  返回值区分三态：登录失效 / 读取失败 / 读取成功（可能为空） */
async function listDrafts() {
  const r = await direct.getDrafts(process.env.TT_ACCOUNT || 'default');
  if (!r.ok) {
    if (r.needLogin) return { loggedIn: false, drafts: [], error: r.error };
    return { loggedIn: true, drafts: [], error: r.error, retryable: true, failedRead: true };
  }
  return { loggedIn: true, drafts: r.drafts, warnings: r.warnings || [] };
}

// 涉政涉台：命中直接跳过，不发布
const SKIP_PATTERNS = [/两岸/, /台湾/, /台独/, /涉台/, /卢秀燕/, /选举/, /总统/, /总书记/, /外交部/, /国防部/];
// 只是提示，不拦截。年代/乡土故事里「政策」「主席」「运动」太常见，硬拦会误伤连载正文
const WARN_PATTERNS = [/政策/, /主席/, /政府/, /文革/, /运动/, /罢工/, /抗议/];

function shouldSkip(text) {
  return SKIP_PATTERNS.some((re) => re.test(text));
}
function warnHit(text) {
  const re = WARN_PATTERNS.find((r) => r.test(text));
  return re ? re.source : '';
}

/**
 * 从草稿列表里挑一条可发的。
 *
 * 用 gid 作唯一标识：旧版拿「正文前 40 字」当 key，两条同标题草稿会互相误判成重复，
 * 反过来同一草稿内容微调又会被当新的；已发项记的是 index（数组下标），草稿箱一变就错位。
 *
 * @param {Array} drafts
 * @param {Set<string>} blockedGids 就地更新：空草稿/敏感草稿直接标记，避免每轮重复尝试
 * @param {string} match 可选，按文本包含匹配
 * @returns {object|undefined}
 */
export function selectDraft(drafts, blockedGids, match = '') {
  const seen = new Set();
  const candidates = [];
  for (const d of drafts || []) {
    const key = String(d.gid || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (blockedGids.has(key)) continue;

    // 视频草稿走视频发布页（xigua/upload-video?pgc_id=&from=draft），不能走图文页：
    // 图文页读不到视频、也没有封面/时长，会被判成空稿。分流在 publishDraft 里做。
    const body = String(d.text || '').replace(/\s+/g, ' ').trim();
    if (!body) {
      log(`跳过（空草稿）gid=…${key.slice(-8)}`);
      blockedGids.add(key);
      continue;
    }
    if (shouldSkip(body)) {
      log(`跳过（敏感题材）gid=…${key.slice(-8)}：${body.slice(0, 26)}`);
      blockedGids.add(key);
      continue;
    }
    const warn = warnHit(body);
    if (warn) log(`提示：含「${warn}」，按年代叙事放行：${body.slice(0, 24)}`);
    candidates.push(d);
  }
  return match ? candidates.find((d) => (d.text || '').includes(match)) : candidates[0];
}

/**
 * 发布一条微头条草稿。
 *
 * 为什么不能走图文编辑页：微头条草稿的 origin_draft.schema 是 sslocal://send_thread，
 * 用 graphic/publish?pgc_id= 打开时，编辑页把整段 rich_content JSON 当正文显示、标题为空，
 * 直接被「空标题」守卫判死。而 weitoutiao/publish?pgc_id= 又不吃 pgc_id（编辑器只有占位文案）。
 * 所以只能：取草稿正文 → 在微头条发布页重新输入 → 发布 → 删掉原草稿（否则每天重复发同一条）。
 */
export async function publishWeitoutiaoDraft(page, draft) {
  const content = String(draft.content || draft.title || '').trim();
  if (content.length < 10) return { ok: false, reason: 'empty_content', fatal: true, url: page.url() };

  let submitted = '';
  const onResp = async (res) => {
    if (!/publish/i.test(res.url())) return;
    try {
      const j = await res.json();
      const code = j.code ?? j.err_no;
      const msg = j.message || j.reason || '';
      if (code === 0 && /成功/.test(msg)) submitted = msg;
      else if (code !== undefined && code !== 0 && /失败|违规|审核/.test(msg)) submitted = `__fail__${msg}`;
    } catch {}
  };
  page.on('response', onResp);
  try {
    await page.goto('https://mp.toutiao.com/profile_v4/weitoutiao/publish',
      { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(5000);
    if (!isLoggedIn(page)) return { ok: false, reason: 'logged_out_in_editor', url: page.url() };

    const editor = page.locator('[contenteditable="true"]').first();
    await editor.waitFor({ timeout: 15000 });
    await editor.click({ timeout: 8000 }).catch(() => {});
    await sleep(500);

    const paras = content.replace(/\\n/g, '\n').split('\n');
    for (let i = 0; i < paras.length; i++) {
      if (paras[i]) await page.keyboard.type(paras[i], { delay: 10 + Math.random() * 15 });
      if (i < paras.length - 1) { await page.keyboard.press('Enter'); await sleep(80 + Math.random() * 90); }
    }

    await sleep(800);
    const typed = await page.evaluate(() => (document.querySelector('[contenteditable="true"]')?.innerText || '').trim().length);
    if (typed < Math.min(20, content.length * 0.5)) {
      return { ok: false, reason: `typed_too_little(${typed})`, url: page.url() };
    }

    const btn = page.locator('button:text-is("发布")').first();
    if (!(await btn.count())) {
      const alt = page.locator('button:has-text("发布")').first();
      if (await alt.count()) await alt.click({ timeout: 15000 });
      else return { ok: false, reason: 'publish_button_not_found', url: page.url() };
    } else {
      await btn.click({ timeout: 15000 });
    }
    await sleep(6000);

    // 发布成功后会离开发布页
    const leftPage = !/\/publish/.test(page.url());
    const ok = (!!submitted && !submitted.startsWith('__fail__')) || leftPage;
    return {
      ok,
      reason: submitted && submitted.startsWith('__fail__') ? submitted.slice(8) : (submitted || (leftPage ? '已离开发布页' : 'no_publish_response')),
      url: page.url(),
    };
  } finally {
    page.off('response', onResp);
  }
}

/**
 * 发布一条视频草稿。
 *
 * 视频草稿的编辑入口是「发布视频」页带草稿参数（实测抓到的真实 URL）：
 *   /profile_v4/xigua/upload-video?pgc_id=<gid>&from=draft&draft=true&index=0
 * 打开后视频已在上传完成态（封面、标题都在），可以直接点「发布」。
 * 千万别走 graphic/publish?pgc_id=：那个页面只认图文，视频稿会被当成空标题空正文。
 */
export async function publishVideoDraft(page, draft) {
  let submitted = '';
  let failed = '';
  const onResp = async (res) => {
    const u = res.url();
    if (!/\/mp\/agw\/[a-z_/]*publish/i.test(u)) return;
    try {
      const j = await res.json();
      const code = j.code ?? j.err_no;
      const msg = String(j.message || j.reason || '');
      if (code === 0) submitted = msg || '提交成功';
      else if (msg) failed = msg;
    } catch {}
  };
  page.on('response', onResp);
  try {
    await page.goto(
      `https://mp.toutiao.com/profile_v4/xigua/upload-video?pgc_id=${draft.gid}&from=draft&draft=true&index=0`,
      { waitUntil: 'domcontentloaded', timeout: 60000 },
    );
    // 视频页要拉播放器与元数据，比图文慢；大文件还要等「上传成功」
    await sleep(12000);
    if (!isLoggedIn(page)) return { ok: false, reason: 'logged_out_in_editor', url: page.url() };

    const st = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input')];
      const titleEl = inputs.find((t) => /字符/.test(t.getAttribute('placeholder') || ''));
      const body = document.body.innerText || '';
      return {
        title: titleEl ? (titleEl.value || '').trim() : '',
        uploaded: /上传成功/.test(body),
        hasVideo: !!document.querySelector('video'),
        loading: /上传中|转码中/.test(body),
      };
    });

    if (!st.title) return { ok: false, reason: 'empty_title', fatal: true, url: page.url() };
    if (!st.uploaded && !st.hasVideo) {
      return { ok: false, reason: st.loading ? 'video_still_uploading' : 'video_not_loaded', url: page.url() };
    }

    const btn = page.getByRole('button', { name: '发布', exact: true }).first();
    if (await btn.count()) {
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ timeout: 15000 });
    } else {
      const alt = page.locator('button:text-is("发布")').first();
      if (!(await alt.count())) return { ok: false, reason: 'publish_button_not_found', url: page.url() };
      await alt.click({ timeout: 15000 });
    }
    await sleep(5000);

    // 二次确认（「确认发布」/「继续发布」/「确定」）
    for (const label of ['确认发布', '继续发布', '确定']) {
      const b = page.locator(`button:has-text("${label}")`).first();
      if (await b.count() && await b.isVisible().catch(() => false)) {
        await b.click({ timeout: 8000 }).catch(() => {});
        await sleep(3000);
        break;
      }
    }
    await sleep(9000);

    // 成功判据：接口回 code=0，或已经离开发布页（跳到内容管理/视频列表）
    const left = !/upload-video/.test(page.url());
    if (failed && !submitted) return { ok: false, reason: failed, url: page.url() };
    return {
      ok: !!submitted || left,
      reason: submitted || (left ? '已离开发布页' : 'no_publish_response'),
      url: page.url(),
    };
  } finally {
    page.off('response', onResp);
  }
}

/** 发布后把原草稿删掉：微头条发出去后原稿不会消失，不删会一直躺在草稿箱里（还会重复发） */
async function deleteDraftAfterPublish(draft) {
  const r = await direct.deleteDraft(process.env.TT_ACCOUNT || 'default', draft.gid, draft.draftType || 1);
  return r.ok ? { ok: true } : { ok: false, reason: r.error };
}

/** 设置里的默认话题（~/.toutiao-ops/ui.json 的 defaultTopics）：发布图文时自动加在正文末尾 */
export function defaultTopics() {
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), '.toutiao-ops', 'ui.json'), 'utf8'));
    return String(cfg.defaultTopics || '').trim();
  } catch { return ''; }
}

/** 把话题串拆成 `#话题#` 片段（去 #、去空白、最多 5 个，和 Rust 侧 compose 一致） */
export function topicTags(raw) {
  return String(raw || '')
    .split(/[,，、;；\s]+/)
    .map((s) => s.replace(/#/g, '').trim())
    .filter(Boolean)
    .slice(0, 5)
    .map((s) => `#${s}#`);
}

/**
 * 话题兜底：设置面板里没填（defaultTopics 为空）时，按稿件内容里的关键词自动选话题。
 * 只认下面这张表，命中不了就一个都不加——宁可没有话题，也不给稿子乱贴标签。
 * 命中数相同时按表的顺序取前面的，最后最多留 2 个。
 */
const TOPIC_RULES = [
  { tag: '历史', words: ['历史', '兵马俑', '陶俑', '秦陵', '秦始皇', '秦朝', '唐朝', '考古', '文物', '遗址', '陵墓', '皇帝', '古代', '明朝', '清朝', '汉朝'] },
  { tag: '情感故事', words: ['婚姻', '婆婆', '婆家', '老公', '老婆', '相亲', '离婚', '彩礼', '夫妻', '娘家', '小舅子', '婚房', '还债', '亲情', '一家人', '亲戚', '父亲', '母亲', '女儿', '儿子'] },
  { tag: '相声', words: ['相声', '德云社', '捧哏', '逗哏', '包袱', '小岳岳', '郭德纲', '张鹤伦'] },
  { tag: '生活感悟', words: ['幸福', '生活', '人到中年', '感悟', '日子', '早餐', '阳光', '下班'] },
  { tag: '科技', words: ['AI', '人工智能', '科技', '大模型', '机器人', '芯片', '量子'] },
  { tag: '影视', words: ['电视剧', '电影', '演员', '角色', '演技', '追剧', '剧里'] },
  { tag: '体育', words: ['孙颖莎', '国足', '比赛', '冠军', '奥运', '赛场', '球赛'] },
];
export function deriveTopics(text) {
  const s = String(text || '');
  if (!s) return [];
  const hits = TOPIC_RULES
    .map((r, i) => ({ tag: r.tag, i, n: r.words.filter((w) => s.includes(w)).length }))
    .filter((x) => x.n > 0)
    .sort((a, b) => b.n - a.n || a.i - b.i);
  return hits.slice(0, 2).map((x) => x.tag);
}

/**
 * 在图文正文末尾追加话题。
 * 图文发布页没有话题控件（实测），只能写进正文。
 * 不用 insertText("\n#xx#")：ProseMirror 会把那个 \n 拆成 4~5 个空段落，
 * 正文中间变成一大片空白；改成「光标落到最后一个非空段落末尾 → Enter 新建段落 → 打话题」，
 * 正好是一段间隔。
 */
export async function appendTopicsToBody(page, tags) {
  const payload = tags.join(' ');
  const js = `(function(){var ed=document.querySelector('.ProseMirror');if(!ed)return 'no_editor';
var ps=ed.querySelectorAll('p');var last=ed;
for(var i=ps.length-1;i>=0;i--){if((ps[i].innerText||'').trim()){last=ps[i];break;}}
ed.focus();
var s=window.getSelection(),r=document.createRange();
r.selectNodeContents(last);r.collapse(false);s.removeAllRanges();s.addRange(r);
var para=document.execCommand('insertParagraph',false,null);
var ok=document.execCommand('insertText',false,${JSON.stringify(payload)});
return 'para='+para+' ok='+ok;})()`;
  const res = await page.evaluate(js);
  await sleep(1500);
  const len = await page.evaluate(() => {
    const e = document.querySelector('.ProseMirror');
    return e ? (e.innerText || '').trim().length : -1;
  });
  return { len, res };
}

/** 发布一条草稿：按 genre 分流（微头条 / 视频 / 图文） */
async function publishDraft(page, draft) {
  if (draft.genre === 'video') {
    const res = await publishVideoDraft(page, draft);
    if (res.ok) {
      // 视频稿发布后一般会自动转正、原草稿消失；没消失就删掉，避免明天再发一遍
      const del = await deleteDraftAfterPublish(draft);
      res.cleanup = del.ok ? '草稿已删除' : `草稿未删除(${del.reason})`;
    }
    return res;
  }
  if (draft.genre === 'weitoutiao') {
    const res = await publishWeitoutiaoDraft(page, draft);
    if (res.ok) {
      const del = await deleteDraftAfterPublish(draft);
      res.cleanup = del.ok ? '草稿已删除' : `草稿未删除(${del.reason})`;
    }
    return res;
  }
  let submitted = '';
  const onResp = async (res) => {
    if (!/\/mp\/agw\/article\/publish/.test(res.url())) return;
    try {
      const j = await res.json();
      const msg = j.message || j.reason || '';
      if (/提交成功|发布成功/.test(msg)) submitted = msg;
    } catch {}
  };
  page.on('response', onResp);
  try {
    await page.goto(`https://mp.toutiao.com/profile_v4/graphic/publish?pgc_id=${draft.gid}`,
      { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(7000);
    if (!isLoggedIn(page)) return { ok: false, reason: 'logged_out_in_editor', url: page.url() };

    // 空内容拦截：正文空/极短、标题空都不提交。
    // 曾经因为缺这一步，把一条只有标题、正文全空的测试草稿真的发了出去。
    // .ProseMirror 空编辑器 innerText 会带 7 个字的占位文案，所以阈值取 30。
    const doc = await page.evaluate(() => {
      const ed = document.querySelector('.ProseMirror');
      const ts = [...document.querySelectorAll('textarea')];
      const titleEl = ts.find((t) => (t.getAttribute('placeholder') || '').includes('标题')) || ts[0];
      return {
        text: ed ? (ed.innerText || '').trim() : '',
        body: ed ? (ed.innerText || '').trim().length : -1, // -1 = 找不到编辑器，不拦
        title: titleEl ? (titleEl.value || '').trim().length : -1,
        titleText: titleEl ? (titleEl.value || '').trim() : '', // deriveTopics 用
      };
    });

    if (doc.title === 0) {
      return { ok: false, reason: 'empty_title', fatal: true, url: page.url() };
    }
    if (doc.body >= 0 && doc.body < 30) {
      return { ok: false, reason: `empty_content(${doc.body}字)`, fatal: true, url: page.url() };
    }

    // 默认话题（设置面板里填的那个）：图文页没有话题控件，只能补在正文末尾。
    // 面板没填时按正文/标题里的关键词自动挑（deriveTopics），挑不到就不加。
    // 正文里已经有任意 #xx# 就不动，避免同一组话题出现两遍。
    const tags = defaultTopics() ? topicTags(defaultTopics()) : topicTags(deriveTopics(`${doc.titleText || ''} ${doc.text}`).join(','));
    if (tags.length) {
      if (/#[^#\s]{1,30}#/.test(doc.text)) {
        log(`  话题：正文已自带 #xx#，跳过追加（配置=${tags.join(' ')}）`);
      } else {
        const r = await appendTopicsToBody(page, tags);
        if (r.len <= doc.body) {
          return { ok: false, reason: `topic_not_appended(${doc.body}->${r.len} ${r.res})`, url: page.url() };
        }
        log(`  话题：已追加到正文末尾 ${tags.join(' ')}（正文 ${doc.body}→${r.len} 字, ${r.res}）`);
      }
    }

    // 必填项：草稿没有封面图时选「无封面」，否则点发布会被静默拦下
    const noCover = page.locator('span:text-is("无封面"), label:has-text("无封面")').first();
    if (await noCover.count()) {
      await noCover.click({ timeout: 4000 }).catch(() => {});
      await sleep(800);
    }

    await page.locator('button:has-text("预览并发布")').last().click({ timeout: 15000 });
    await sleep(4000);

    // 二次确认弹层：确认发布
    const cf = page.getByText('确认发布', { exact: true }).last();
    if (await cf.count()) await cf.click({ timeout: 10000 }).catch(() => {});
    await sleep(8000);

    const landed = /graphic\/articles/.test(page.url());
    const ok = !!submitted || landed;
    return { ok, reason: submitted || (landed ? '提交成功' : 'no_publish_response'), url: page.url() };
  } finally {
    page.off('response', onResp);
  }
}

/**
 * 单实例锁：队列可能被 /api/queue/start 和宿主守护逻辑同时拉起来，
 * 两个进程会对同一条草稿各发一次。用 pid 文件挡住后来的实例。
 * 检测到锁里的进程已死（kill 0 抛错）时会回收锁。
 * @returns {number} 已在运行的其它实例 pid，0 表示拿到锁
 */
const LOCK = join(homedir(), '.toutiao-ops', 'queue.lock');

function acquireLock() {
  try {
    if (existsSync(LOCK)) {
      const pid = Number(readFileSync(LOCK, 'utf8').trim());
      if (pid && pid !== process.pid) {
        try {
          process.kill(pid, 0); // 只探活，不发信号
          return pid;
        } catch {
          /* 进程不在了，锁可回收 */
        }
      }
    }
  } catch {}
  mkdirSync(join(homedir(), '.toutiao-ops'), { recursive: true });
  writeFileSync(LOCK, String(process.pid));
  return 0;
}

function releaseLock() {
  try {
    if (Number(readFileSync(LOCK, 'utf8').trim()) === process.pid) unlinkSync(LOCK);
  } catch {}
}

async function main() {
  if (!OPTS.listOnly) {
    const other = acquireLock();
    if (other) {
      log(`已有队列实例在运行 (pid=${other})，本实例退出，避免重复发布`);
      process.exit(0);
    }
    process.on('exit', releaseLock);
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  }
  let published = 0;
  let idleRounds = 0;
  let failStreak = 0; // 连续发布失败次数，用于退避与熔断
  const blockedGids = loadPublishedGids(); // 已发布成功 或 判定为废稿（空内容/敏感）的草稿，本会话不再碰
  for (const g of readHeld()) blockedGids.add(String(g)); // 人工扣留的稿（如 AI 样片）等用户放行，每轮都重新读
  const doneWindows = loadWindowCounts(); // 每个策略窗口最多发 1 条（落盘，重启不清零）
  let dayKey = new Date().toDateString();
  // 只在常驻队列里打这行：面板每次取草稿都会跑一个 --list-only 的临时进程，
  // 它也会走 main()，把「策略联动生效」反复写进同一个日志，看着像队列在不停重启。
  if (RUNTIME?.source === 'approved-strategy' && !OPTS.listOnly) {
    const ov = readOverride();
    const ovNote = ov && ov.updatedAt ? `（人工覆写 ${String(ov.updatedAt).slice(0, 16).replace('T', ' ')}）` : '';
    log(`策略联动生效 date=${RUNTIME.date} slots=${OPTS.slots.join(',') || '不限'} gap=${OPTS.gapMin}-${OPTS.gapMax}min 每窗口${OPTS.perWindow}条${ovNote}`);
  }

  while (true) {
    // 只列草稿：纯直连，秒回，不用开浏览器
    if (OPTS.listOnly) {
      const r = await listDrafts();
      console.log(JSON.stringify({
        ok: r.loggedIn && !r.error,
        count: r.drafts.length,
        drafts: r.drafts,
        error: r.error || null,
        warnings: r.warnings || [],
      }, null, 1));
      process.exit(0);
    }
    if (new Date().toDateString() !== dayKey) { dayKey = new Date().toDateString(); doneWindows.clear(); saveWindowCounts(doneWindows); }
    const slot = currentSlot();
    // 手动单发（--once / --match）不受策略时段限制，否则 22 点想立刻发一条也发不出去
    if (!OPTS.once && OPTS.slots.length && !slot) {
      const wait = nextWindowMs();
      log(`策略时段外，等待 ${(wait / 60000).toFixed(0)} 分钟至下一发布窗口`);
      await sleep(wait);
      continue;
    }
    if (slot && (doneWindows.get(slot) || 0) >= OPTS.perWindow) {
      const wait = nextWindowMs();
      log(`本窗口 ${slot} 已发满 ${OPTS.perWindow} 条，等待下一窗口`);
      await sleep(wait);
      continue;
    }

    // ① 先纯 HTTP 读草稿箱。以前是先起浏览器再读，一次网络抖动就被当成
    //    「草稿箱为空」，白等 5 分钟；而且每 5 分钟起一次 Chromium 抢 profile 锁。
    const scan = await listDrafts();
    if (!scan.loggedIn) {
      log(`SESSION_INVALID：${scan.error || '登录态失效'}，需要重新扫码`);
      console.log(JSON.stringify({ ok: false, reason: 'not_logged_in' }));
      break;
    }
    if (scan.failedRead) {
      // 读取失败 ≠ 空草稿箱。1 分钟后重试，别把整个发布窗口耗在「等待新草稿」上。
      log(`草稿接口读取失败（1 分钟后重试）：${scan.error}`);
      await sleep(60 * 1000);
      continue;
    }
    for (const w of scan.warnings || []) log(`告警：${w}`);

    const drafts = scan.drafts;
    if (!drafts.length) {
      log('草稿箱为空，等待新草稿');
      idleRounds++;
      if (OPTS.once || published >= OPTS.maxCount) break;
      log(`下一轮 ${OPTS.idlePollMin.toFixed(1)} 分钟后`);
      await sleep(OPTS.idlePollMin * 60 * 1000);
      continue;
    }

    const pick = selectDraft(drafts, blockedGids, OPTS.match);
    if (!pick) {
      const nWtt = drafts.filter((d) => d.genre === 'weitoutiao').length;
      const nArt = drafts.filter((d) => d.genre === 'article').length;
      const nVid = drafts.length - nWtt - nArt;
      log(`本窗口无可发草稿：共 ${drafts.length} 条（微头条 ${nWtt} / 图文 ${nArt} / 视频 ${nVid}），均已发布或命中敏感/空稿拦截`);
      idleRounds++;
      if (OPTS.once || published >= OPTS.maxCount) break;
      log(`下一轮 ${OPTS.idlePollMin.toFixed(1)} 分钟后`);
      await sleep(OPTS.idlePollMin * 60 * 1000);
      continue;
    }

    // ② 确定真要发了，才启动浏览器
    const kindLabel = pick.kindLabel || pick.genre || '图文';
    log(`发布草稿 #${pick.index}（${kindLabel}）：${String(pick.text).slice(0, 40)}`);
    // 发布前让精灵冒个泡，说清楚现在要去发哪一条
    bubble.say(`去发一条${kindLabel}：${String(pick.text).replace(/\s+/g, ' ').slice(0, 26)}`, { kind: 'queue' });
    let context, page;
    try {
      ({ context, page } = await launchWithState({ headless: !OPTS.headed }));
    } catch (e) {
      // 机器上没有浏览器内核：说明白原因并停下，别把堆栈糊进日志、也别空转重试
      if (e && e.code === 'NO_BROWSER') {
        log('发布需要浏览器内核：本机没有可用的 Chromium。请安装随包浏览器或联系管理员，队列已停止。');
        bubble.say('发布需要浏览器内核，本机不可用', { kind: 'queue' });
        process.exit(3);
      }
      throw e;
    }
    let exit = false;
    try {
      const res = await publishDraft(page, pick);
      const gidKey = String(pick.gid || '');
      if (res.ok) {
        published++;
        idleRounds = 0;
        failStreak = 0;
        if (slot) { doneWindows.set(slot, (doneWindows.get(slot) || 0) + 1); saveWindowCounts(doneWindows); }
        if (gidKey) blockedGids.add(gidKey);
        savePublishedGid(gidKey);
        log(`发布成功 (#${published})${slot ? ` 窗口=${slot} ${doneWindows.get(slot) || 0}/${OPTS.perWindow}` : ''} gid=…${gidKey.slice(-8)}${res.cleanup ? ` ${res.cleanup}` : ''}`);
        bubble.say(`发出去了（今日第 ${published} 条）`, { kind: 'queue' });
        await saveState(context).catch(() => {});
      } else if (res.fatal) {
        // 废稿（空正文/空标题）：不再重试，否则每 5 分钟白起一次浏览器
        if (gidKey) blockedGids.add(gidKey);
        log(`放弃该草稿：${res.reason} gid=…${gidKey.slice(-8)}`);
      } else {
        failStreak++;
        log(`发布失败（连续 ${failStreak} 次）：${res.reason || 'unknown'} url=${res.url}`);
        if (res.reason === 'logged_out_in_editor') exit = true;
        if (failStreak >= 5) {
          log('连续失败 5 次，队列暂停，请排查后重启');
          console.log(JSON.stringify({ ok: false, reason: 'too_many_failures' }));
          exit = true;
        }
      }
      if (OPTS.once || published >= OPTS.maxCount) exit = true;
    } catch (e) {
      log('异常：' + e.message.slice(0, 200));
    } finally {
      await context.close().catch(() => {});
    }

    if (exit) break;

    // 连续失败按 10 → 20 → 40 → 60 分钟退避，避免每 5 分钟起一次浏览器刷风控
    const base =
      idleRounds > 0 && published === 0
        ? OPTS.idlePollMin * 60 * 1000
        : randBetween(OPTS.gapMin * 60, OPTS.gapMax * 60) * 1000;
    const gap = failStreak > 0
      ? Math.min(10 * 60 * 1000 * 2 ** (failStreak - 1), 60 * 60 * 1000)
      : base;
    log(`下一轮 ${(gap / 60000).toFixed(1)} 分钟后${failStreak > 0 ? `（失败退避 ${failStreak}）` : ''}`);
    await sleep(gap);
  }

  console.log(JSON.stringify({ ok: true, published }));
  process.exit(0);
}

// 只有直接 node draft-queue.mjs 运行时才启动队列；
// 被 import 时（单元测试）只暴露 selectDraft 等函数，不产生副作用
const isMain = (() => {
  try {
    return import.meta.url === pathToFileURL(process.argv[1] || '').href;
  } catch {
    return false;
  }
})();

if (isMain) {
  // 队列以前会「悄悄消失」：崩在某个 await 里，异常只打到 stdout，而守护进程 stdio 是 ignore，
  // 于是日志停在最后一条正常记录上，看着就像队列一天没动。这里把死因写进日志文件。
  process.on('uncaughtException', (e) => {
    try { log(`FATAL 未捕获异常：${e && e.stack ? e.stack.split('\n')[0] : e}`); } catch {}
    try { releaseLock(); } catch {}
    process.exit(1);
  });
  process.on('unhandledRejection', (e) => {
    try { log(`FATAL 未处理的 Promise 拒绝：${e && e.message ? e.message : e}`); } catch {}
    try { releaseLock(); } catch {}
    process.exit(1);
  });
  main().catch((e) => {
    log('FATAL ' + e.message);
    try { releaseLock(); } catch {}
    process.exit(1);
  });
}
