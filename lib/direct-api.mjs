/**
 * 头条 HTTP 直连数据层
 *
 * 不启动浏览器，直接用各账号 state.json 里的 cookie 请求头条 AGW 数据接口。
 * 实测：全部接口 200~500ms 返回，无需签名/风控 token。
 * 读操作全部直连；评论互动（点赞/回复/置顶/删除）也已直连（POST form-urlencoded，无签名）。
 * 仍需浏览器：扫码登录/切号、发布图文视频微头条、参加活动（无接口，页面 SSR）。
 */
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const BASE = 'https://mp.toutiao.com';
const HOME = homedir();

// 视频作品索引：视频接口是随机深分页流，一次抽不全。把每次采样结果累积到这里，
// 只增不减（已存在的条目用最新数据覆盖 read/show），这样工作台上的数字只会趋近真值，不会跳来跳去。
const VIDEO_INDEX = join(HOME, '.toutiao-ops', 'intelligence', 'video-index.json');

function loadVideoIndex(account) {
  try {
    const all = JSON.parse(readFileSync(VIDEO_INDEX, 'utf8'));
    return all[account] || {};
  } catch { return {}; }
}
function saveVideoIndex(account, map) {
  let all = {};
  try { all = JSON.parse(readFileSync(VIDEO_INDEX, 'utf8')); } catch {}
  all[account] = map;
  try {
    mkdirSync(join(VIDEO_INDEX, '..'), { recursive: true });
    writeFileSync(VIDEO_INDEX, JSON.stringify(all));
  } catch {}
}

// 简单内存缓存：数据页 60 秒内复用，避免频繁请求触发风控
const cache = new Map();
const CACHE_MS = 60_000;

function accountState(account = 'default') {
  const p = join(HOME, '.toutiao-ops', 'accounts', account, 'state.json');
  if (!existsSync(p)) return null;
  try {
    const s = JSON.parse(readFileSync(p, 'utf8'));
    const now = Math.floor(Date.now() / 1000);
    const cookies = (s.cookies || []).filter((c) => c.expires === -1 || c.expires > now);
    return {
      cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
      loginKeys: ['sessionid', 'sessionid_ss', 'sid_tt', 'sid_ucp_v1', 'sid_guard'],
      cookies,
    };
  } catch {
    return null;
  }
}

function isLoggedInFromState(st) {
  if (!st) return false;
  const now = Math.floor(Date.now() / 1000);
  return st.cookies.some(
    (c) => st.loginKeys.includes(c.name) && String(c.domain).includes('toutiao') && (c.expires === -1 || c.expires > now)
  );
}

/**
 * 带登录 cookie + Referer 抓取私有图片（草稿封面是 image-tt-private，直连 403）。
 * 只允许 toutiao 官方图片域名，防 SSRF；返回 { ok, contentType, bytes }。
 */
export async function fetchPrivateImage(account, imageUrl) {
  let u;
  try { u = new URL(imageUrl); } catch { return { ok: false, error: 'bad_url' }; }
  const host = u.hostname.toLowerCase();
  if (!(host.endsWith('.toutiao.com') || host.endsWith('.toutiaoimg.com') || host.endsWith('.byteimg.com') || host.endsWith('.ixigua.com'))) {
    return { ok: false, error: 'domain_not_allowed' };
  }
  const st = accountState(account || 'default');
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: 'not_login' };
  try {
    const res = await fetch(imageUrl, {
      headers: {
        Cookie: st.cookie,
        Referer: 'https://mp.toutiao.com/',
        'User-Agent': UA,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, error: 'http_' + res.status };
    const buf = Buffer.from(await res.arrayBuffer());
    return { ok: true, contentType: res.headers.get('content-type') || 'image/jpeg', bytes: buf };
  } catch (e) {
    return { ok: false, error: e.message.slice(0, 120) };
  }
}

async function get(path, st, referer = 'https://mp.toutiao.com/profile_v4/analysis/works-overall/all') {
  const res = await fetch(BASE + path, {
    headers: {
      Cookie: st.cookie,
      'User-Agent': UA,
      Referer: referer,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json && typeof json === 'object') {
    const code = json.code ?? json.err_no ?? json.error_code;
    if (code !== undefined && code !== 0) throw new Error(`接口返回 code=${code}: ${json.message || json.error_msg || ''}`);
  }
  return json;
}

/**
 * 软读取：不因 code!=0 抛错。
 * 实测 draft_list 在 count 超上限时会返回 code=1027「获取数据失败」，
 * 但 draft_list 数组里其实带着完整数据；用 get() 会直接把有效数据丢掉。
 */
async function getLoose(path, st, referer = 'https://mp.toutiao.com/profile_v4/manage/draft') {
  const res = await fetch(BASE + path, {
    headers: {
      Cookie: st.cookie,
      'User-Agent': UA,
      Referer: referer,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * POST form-urlencoded（头条 AGW 写接口统一格式，实测无签名、无额外 token）
 * 返回 code:0 视为成功，其它 code 抛错并由调用方转成 ok:false
 */
async function post(path, form, st, referer = 'https://mp.toutiao.com/profile_v4/manage/comment/all') {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      Cookie: st.cookie,
      'User-Agent': UA,
      Referer: referer,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const code = json.code ?? json.err_no;
  if (code !== undefined && code !== 0) throw new Error(json.reason || json.message || `code=${code}`);
  return json;
}

/** POST JSON（creator_center 系列的写接口是 JSON body，不是 form-urlencoded） */
async function postJson(path, obj, st, referer = 'https://mp.toutiao.com/profile_v4/manage/draft') {
  const res = await fetch(BASE + path, {
    method: 'POST',
    headers: {
      Cookie: st.cookie,
      'User-Agent': UA,
      Referer: referer,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    body: JSON.stringify(obj),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const code = json.code ?? json.err_no;
  if (code !== undefined && code !== 0) throw new Error(json.reason || json.message || `code=${code}`);
  return json;
}

/**
 * 删草稿（纯 HTTP）。实测接口：
 *   POST /mp/agw/creator_center/delete_draft?app_id=1231
 *   {"drafts":[{"draft_type":1,"gid":"1883844696006664"}]}
 * 微头条发出去以后原草稿不会自动消失，不删掉就会一直躺在草稿箱里（重复发同一段的风险）。
 */
export async function deleteDraft(account, gid, draftType = 1) {
  const st = accountState(account || 'default');
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  try {
    await postJson('/mp/agw/creator_center/delete_draft?app_id=1231',
      { drafts: [{ draft_type: Number(draftType) || 1, gid: String(gid) }] }, st);
    return { ok: true, gid: String(gid) };
  } catch (e) {
    return { ok: false, error: e.message.slice(0, 160), gid: String(gid) };
  }
}

function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.v;
  return Promise.resolve(fn()).then((v) => {
    cache.set(key, { t: Date.now(), v });
    return v;
  });
}

export function clearCache(account) {
  if (account) {
    for (const k of [...cache.keys()]) if (k.startsWith(account + ':')) cache.delete(k);
    _uidCache.delete(account);
  } else {
    cache.clear();
    _uidCache.clear();
  }
}

function fmtDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function lastNDays(n) {
  const to = new Date(Date.now() - 86400000); // 头条数据 T+1，最新到昨天
  const from = new Date(to.getTime() - (n - 1) * 86400000);
  return { from: fmtDate(from), to: fmtDate(to) };
}

/** 作品核心指标（展现/阅读/评论/点赞/涨粉） */
export async function getOverview(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) {
    return { ok: false, error: '该账号未登录或登录态已失效', needLogin: true };
  }
  return cached(`${account}:overview`, async () => {
    try {
      const [content, ready] = await Promise.all([
        get('/mp/agw/statistic/v2/content_stat?type=0&app_id=1231', st),
        get('/mp/agw/statistic/v2/helper/latest_ready_date?type=0&app_id=1231', st),
      ]);
      const c = content.author_stat?.consume_data || {};
      const it = content.author_stat?.interaction_data || {};
      return {
        ok: true,
        source: 'direct_http',
        dataDate: ready.impression_latest_ready_date || ready.fan_latest_ready_date || null,
        impression: c.impression_count ?? 0,
        reads: c.go_detail_count ?? 0,
        plays: c.play_count ?? 0,
        comments: it.comment_count ?? 0,
        likes: it.digg_count ?? 0,
        fansChange: content.author_stat?.fans_change_count ?? 0,
        fansImpression: c.fans_impression_count ?? 0,
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/** 近 N 天趋势（每日展现/阅读/互动） */
export async function getTrends(account = 'default', days = 14) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const { from, to } = lastNDays(days);
  return cached(`${account}:trends:${days}`, async () => {
    try {
      const j = await get(`/mp/agw/statistic/v2/content/stat_trends?from=${from}&to=${to}&type=0&app_id=1231`, st);
      const rows = (j.daily_stat_datas || []).map((d) => {
        const s = d.author_stat?.consume_data || {};
        const it = d.author_stat?.interaction_data || {};
        return {
          date: d.date || d.stat_date || '',
          impression: s.impression_count ?? 0,
          reads: s.go_detail_count ?? 0,
          comments: it.comment_count ?? 0,
          likes: it.digg_count ?? 0,
        };
      });
      return { ok: true, source: 'direct_http', from, to, rows };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/** 受众画像（性别/年龄/地域/机型）— 口径是「近 N 天触达人群」，不是粉丝画像 */
export async function getFans(account = 'default', days = 30) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const { from, to } = lastNDays(days);
  return cached(`${account}:fans:${days}`, async () => {
    try {
      const j = await get(`/mp/agw/statistic/v2/content/user_property?from=${from}&to=${to}&type=0&app_id=1231`, st);
      const p = j.user_property_data || {};
      const sumObj = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);
      return {
        ok: true,
        source: 'direct_http',
        scope: 'reach',
        scopeLabel: `近 ${days} 天触达人群`,
        total: sumObj(p.fansage),
        gender: p.fansgender || {},
        age: p.fansage || {},
        province: p.fansprovince || {},
        device: p.fansdevice || {},
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/**
 * 账号信息（昵称 / 粉丝总数 / 头像）
 * 注意：粉丝总数只能从 user_info.total_fans_count 取。
 * user_property 接口返回的分布是「近 N 天内容触达人群」，不是粉丝，两者数量级差几十倍。
 */
export async function getAccountInfo(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  return cached(`${account}:account_info`, async () => {
    try {
      const j = await get('/mp/agw/creator_center/user_info?app_id=1231', st);
      return {
        ok: true,
        source: 'direct_http',
        name: j.name || '',
        totalFans: Number(j.total_fans_count ?? 0),
        mediaId: String(j.media_id_str || j.media_id || j.user_id_str || ''),
        avatar: j.avatar_url || '',
        isCreator: Boolean(j.is_creator),
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/**
 * 站内累计数据（按体裁拆分）
 *
 * 为什么必须有这个函数：作品列表里的 itemCounter.readCount / showCount **不是**站内播放量。
 * 实测同一天：列表计数器加起来 2529 万播放，而 stat_trends 站内统计只有 1.67 万 —— 差 1500 倍。
 * 列表计数器口径含站外分发（抖音/西瓜同步）与加权，后台收益只按站内结算。
 * 所以：任何「累计阅读/播放」「RPM」都必须走这个接口，列表计数器只能做相对排序。
 *
 * stat_trends 的 type：0=全部 1=? 2=视频 3=图文 4=(近乎空)
 */
export async function getTotals(account = 'default', days = 90) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const { from, to } = lastNDays(days);
  return cached(`${account}:totals:${days}`, async () => {
    try {
      const pull = async (type) => {
        const j = await get(`/mp/agw/statistic/v2/content/stat_trends?from=${from}&to=${to}&type=${type}&app_id=1231`, st);
        const rows = j.daily_stat_datas || [];
        let impression = 0, reads = 0, plays = 0;
        for (const d of rows) {
          const c = d.author_stat?.consume_data || {};
          impression += Number(c.impression_count) || 0;
          reads += Number(c.go_detail_count) || 0;
          plays += Number(c.play_count) || 0;
        }
        return { days: rows.length, impression, reads: Math.max(0, reads), plays: Math.max(0, plays) };
      };
      const [all, video, article] = await Promise.all([pull(0), pull(2), pull(3)]);
      return {
        ok: true, source: 'direct_http', from, to, scope: '站内',
        days: all.days,
        all, video, article,
        // 其他 = 全部 - 视频(播放) - 图文(阅读)。视频那一栏的 play_count 才是它的量，
        // 拿 go_detail 去减会得出「微头条=99%」的假象（视频 go_detail 为 0）。
        other: {
          impression: Math.max(0, all.impression - video.impression - article.impression),
          reads: Math.max(0, all.reads - video.plays - article.reads),
        },
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/** 收益概览（昨日/本月/累计/可提现） */
export async function getIncome(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  return cached(`${account}:income`, async () => {
    try {
      const j = await get('/pgc/mp/income/income_statement_abstract?only_mid_income=false&days=30&app_id=1231', st,
        'https://mp.toutiao.com/profile_v4/analysis/income-overview');
      const out = { ok: true, source: 'direct_http' };
      for (const item of j.data || []) {
        if (item.type === 'period_income') {
          // 注意：item.period 是「近 days 天周期累计」，不是昨日收益！
          // 真正的昨日收益是 lastday；is_yesterday_income_ready=false 表示尚未结算。
          out.yesterday = item.lastday ?? 0;
          out.yesterdayReady = item.is_yesterday_income_ready ?? false;
          out.period30 = item.period ?? 0;
        } else if (item.type === 'monthly_income') out.month = item.total ?? 0;
        else if (item.type === 'total_income') out.total = item.total ?? 0;
        else if (item.type === 'can_withdraw_amount') out.withdrawable = item.total ?? 0;
      }
      return out;
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/**
 * 收益按类型拆分：文章 / 视频 / 微头条 / 其他（激励任务）。
 *
 * 为什么必须单独一个接口：`income_statement_abstract` 只给总额，
 * 而总额里混着「发微头条得 0.1 元」这种活动红包。不拆开就永远看不出
 * 「哪类内容真的赚到钱」——这正是 2026-12-10 那轮把 RPM 算错的原因。
 *
 * 接口硬限制：单次窗口 ≤30 天，超出直接返回空数组（不是报错，很容易误判成「没有收益」）。
 * 所以拉 90 天要串 3 次。
 */
export async function getIncomeBreakdown(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const days = Math.min(Math.max(opts.days || 90, 1), 365);
  return cached(`${account}:income-detail:${days}`, async () => {
    const n = (v) => Number(v) || 0;
    const r2 = (v) => Number(v.toFixed(2));
    try {
      const fmt = (d) => d.toISOString().slice(0, 10);
      const end = new Date(Date.now() - 864e5); // 昨天：当天通常还没结算
      const windows = [];
      for (let back = days; back > 0; back -= 30) {
        const s = new Date(end.getTime() - (back - 1) * 864e5);
        const e = new Date(end.getTime() - Math.max(0, back - 30) * 864e5);
        windows.push([fmt(s), fmt(e)]);
        if (back <= 30) break;
      }
      const acc = { article: 0, video: 0, weitoutiao: 0, incentive: 0, total: 0 };
      const incNames = new Map();
      let dailyCount = 0;
      for (const [f, t] of windows) {
        const j = await get(
          `/mp/agw/income/overview/income/details?start_date=${f}&end_date=${t}&only_mid_income=0&app_id=1231`,
          st, 'https://mp.toutiao.com/profile_v4/analysis/income-overview');
        for (const row of j.data?.detail || []) {
          acc.total += n(row.total);
          dailyCount++;
          for (const c of row.columns_detail?.tuwen_income?.composition || []) {
            const a = n(c.amount);
            if (c.name === '文章收益') acc.article += a;
            else if (c.name === '视频收益') acc.video += a;
            else if (c.name === '微头条收益') acc.weitoutiao += a;
          }
          for (const c of row.columns_detail?.other_income?.composition || []) {
            const a = n(c.amount);
            acc.incentive += a;
            incNames.set(c.name, (incNames.get(c.name) || 0) + a);
          }
        }
      }
      const content = acc.article + acc.video + acc.weitoutiao;
      return {
        ok: true, source: 'direct_http', days, dailyCount,
        from: windows[0]?.[0], to: windows[windows.length - 1]?.[1],
        article: r2(acc.article), video: r2(acc.video), weitoutiao: r2(acc.weitoutiao),
        content: r2(content),
        incentive: r2(acc.incentive),
        total: r2(acc.total),
        incentiveShare: acc.total > 0 ? Number(((acc.incentive / acc.total) * 100).toFixed(1)) : 0,
        incentiveItems: [...incNames.entries()]
          .map(([name, amount]) => ({ name, amount: r2(amount) }))
          .sort((a, b) => b.amount - a.amount).slice(0, 8),
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/**
 * 创作权益：哪些收益权益已开通。
 *
 * 这是回答「是不是没开通收益」的唯一权威口径 —— 不要再靠 RPM 高低反推。
 * status_code: 3 = 已开通, 0 = 未开通（实测与 activated_benefit_num 完全对得上：
 * 7 项 status_code=3 ⇔ activated_benefit_num=7）。
 */
export async function getBenefits(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  return cached(`${account}:benefits`, async () => {
    try {
      const j = await get('/mp/agw/creator_project/get_benefit_page_info?app_id=1231', st,
        'https://mp.toutiao.com/profile_v4/growth/benefit');
      const d = j.data || {};
      const items = [];
      for (const lv of d.benefit_level_info_list || []) {
        for (const b of lv.benefit_list || []) {
          items.push({
            name: b.name,
            opened: Number(b.status_code) === 3,
            level: lv.describe || '',
            fansThreshold: lv.fans_num_threshold ?? 0,
            desc: b.describe || '',
          });
        }
      }
      const opened = items.filter((x) => x.opened);
      return {
        ok: true, source: 'direct_http',
        activated: Number(d.activated_benefit_num ?? opened.length),
        total: items.length,
        fansNum: Number(d.fans_num ?? 0),
        creditScore: Number(d.credit_info?.score ?? 0),
        lowQuality: Boolean(d.is_low_quality),
        items,
        // 只看跟钱直接相关的
        moneyRights: items.filter((x) => /收益|赞赏/.test(x.name)),
        missing: items.filter((x) => !x.opened).map((x) => ({ name: x.name, threshold: x.fansThreshold })),
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });
}

/** 草稿箱列表（纯 HTTP，不需要浏览器） */
/**
 * 草稿箱列表（图文 + 视频）
 *
 * 2026-12-11 修复：旧实现写死 `type=2`，现在这个值恒定返回 0 条，
 * 于是「草稿箱里 30 多条视频草稿，工作台却说草稿箱是空的」。
 * 实测 draft_list 的 type 语义：
 *   1 → 图文/微头条草稿（draft_type=1）
 *   3 → 视频草稿（draft_type=3，标题在 title/abstract，封面在 cover_image）
 * count>30 时会回 code=1027「获取数据失败」但仍带完整 draft_list，故用 getLoose 容忍。
 */
export async function getDrafts(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const REF = 'https://mp.toutiao.com/profile_v4/manage/draft';
  // draft_type 编码（2026-12-11 实测）：1=微头条、2=文章图文、3=视频。
  // 旧代码只请求 [1,3]，把「文章」这一整类漏了 —— 草稿箱里明明有图文稿，
  // 队列却永远看到「图文 0 条」，于是图文一条都发不出去。
  const KIND = { 1: 'article', 2: 'article', 3: 'video' };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const rows = [];
  const failed = [];   // 读取失败的类型：接口报错/网络错误，绝不当成「空草稿箱」
  const warnings = [];
  let okTypes = 0;

  for (const t of [1, 2, 3]) {
    // count=50 能一次拿全（视频草稿 32 条），代价是回 code=1027；
    // count<=30 才回 code=0 但会被截断到 30 条。所以先要 50，空了再退回 30。
    //
    // 2026-12-11 修复（关键）：旧实现 `catch { list = [] }` 把「请求失败」和
    // 「草稿箱真的是空」压成了同一个结果。网络抖动 / code=1027 空列表时，
    // 队列就认为草稿箱为空 → 每 5 分钟空转 → 窗口一过当天一条都发不出去。
    // 现在：只有 code=0 且 draft_list 为空才算「空」；其它一律重试 3 次后记为该类型读取失败。
    let list = [];
    let got = false;
    let lastErr = '';
    for (let attempt = 0; attempt < 3 && !got; attempt++) {
      if (attempt) await sleep(400 * attempt);
      for (const cnt of [50, 30]) {
        try {
          const j = await getLoose(`/mp/agw/creator_center/draft_list?type=${t}&count=${cnt}&app_id=1231`, st, REF);
          const code = j.code ?? j.err_no ?? 0;
          const msg = j.message || j.reason || '';
          const l = Array.isArray(j.draft_list) ? j.draft_list : [];
          if (l.length) { list = l; got = true; break; }
          if (code === 0) { list = []; got = true; break; }        // 确实是空
          lastErr = `code=${code}${msg ? ' ' + msg : ''}`;          // 报错但没数据 → 重试
        } catch (e) {
          lastErr = e.message.slice(0, 120);
        }
      }
    }
    if (!got) {
      failed.push({ type: t, kind: KIND[t] || 'article', error: lastErr || 'unknown' });
      continue;
    }
    okTypes++;
    for (const d of list) {
      const kind = KIND[d.draft_type] || KIND[t] || 'article';
      let g = {};
      try { g = JSON.parse(d.graphic_extra || '{}'); } catch {}
      // origin_draft 才是草稿的真身：schema=sslocal://send_thread 的是微头条草稿，
      // 正文在 origin_draft.content（title 字段只是同一段文字的副本、abstract 恒为空）。
      // 以前只看 title/abstract，于是微头条草稿被当成「图文」送进图文编辑页，
      // 编辑页里显示的是一坨 rich_content JSON、标题还是空的，被空标题守卫拦下——
      // 「草稿箱有稿，队列一条都发不出来」就是这么来的。
      let od = {};
      try { od = JSON.parse(d.origin_draft || '{}'); } catch {}
      const schema = String(od.schema || '');
      const content = String(od.content || '').trim();
      const title = (d.title || g.title || '').trim();
      const abstract = (d.abstract || '').trim();
      const genre = kind === 'video' ? 'video' : (/send_thread/.test(schema) ? 'weitoutiao' : 'article');
      const brand = genre === 'weitoutiao' ? '微头条' : genre === 'video' ? '视频' : '图文';
      rows.push({
        gid: d.gid,
        draftType: d.draft_type,
        kind,                       // 兼容旧字段：article / video
        genre,                      // article / weitoutiao / video —— 决定走哪条发布通道
        schema,
        kindLabel: brand,
        title,
        abstract,
        content,                    // 微头条正文（图文草稿为空，正文在编辑页里）
        text: (content || `${title} ${abstract}`).replace(/\s+/g, ' ').trim(),
        cover: d.cover_image?.image_url || g.cover_url || '',
        duration: Number(d.video_duration || 0),
        imgs: (od.images || g.pgc_feed_covers || []).length,
        updateTime: Number(d.update_time || 0),
      });
    }
  }
  rows.sort((a, b) => b.updateTime - a.updateTime);
  const drafts = rows.map((r, i) => ({ index: i, ...r }));
  const counts = {
    article: drafts.filter((d) => d.genre === 'article').length,
    weitoutiao: drafts.filter((d) => d.genre === 'weitoutiao').length,
    video: drafts.filter((d) => d.genre === 'video').length,
  };
  // 两种类型全挂 → 整体判失败，调用方必须报错而不是「草稿箱为空」
  if (okTypes === 0) {
    return {
      ok: false,
      error: `草稿接口读取失败：${failed.map((f) => `${f.kind} ${f.error}`).join('；')}`,
      retryable: true,
      failed,
    };
  }
  return {
    ok: true,
    source: 'direct_http',
    count: drafts.length,
    counts,
    drafts,
    // 部分类型失败时仍然返回已拿到的数据，但要带上告警，别再静默
    warnings: failed.map((f) => `${f.kind}草稿读取失败(${f.error})`),
    failed,
  };
}

/** 一次拿全套（概览+收益+趋势），工作台首屏用 */
export async function getDashboard(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) {
    return { ok: false, error: '该账号未登录或登录态已失效', needLogin: true };
  }
  const start = Date.now();
  const [overview, income, trends] = await Promise.all([
    getOverview(account), getIncome(account), getTrends(account, 14),
  ]);
  return {
    ok: overview.ok || income.ok,
    source: 'direct_http',
    elapsedMs: Date.now() - start,
    overview, income, trends,
  };
}

/* ═══════════════════════════════════════════════════════════════════
   内容侧读接口（作品 / 评论 / 活动 / 单篇详情 / 日报）
   全部纯 HTTP，不启动浏览器。实测 200~900ms。
   ═══════════════════════════════════════════════════════════════════ */

const GENRE_SWITCH = encodeURIComponent(
  JSON.stringify({ repost: 1, small_video: 1, toutiao_graphic: 1, weitoutiao: 1, xigua_video: 1 })
);
const CAT_OF = { article: 'mp_article', weitoutiao: 'mp_wtt', video: 'xigua_video' };
const LABEL_OF = { mp_article: '图文', mp_wtt: '微头条', xigua_video: '视频' };

/**
 * 关键区别（2026-12-09 抓包实测）：
 *   category=mp_article & offset_mode=1 → 本人的图文作品（带统计，一页到底）
 *   category=mp_wtt     & offset_mode=2 → 本人的微头条作品（带统计，游标翻页，共 125 条）
 *   category=weitoutiao & offset_mode=1 → ❌ 这是全网推荐流，返回别人的内容，永远翻不完
 * 早期误用了 weitoutiao，拿到的"微头条列表"其实是推荐流。
 */
function feedPath(category, offset, count, uid, pageIndex = 1) {
  const offsetMode = category === 'mp_wtt' ? '2' : '1';
  const extra = encodeURIComponent(
    JSON.stringify({
      category,
      real_app_id: '1231',
      need_forward: 'true',
      offset_mode: offsetMode,
      page_index: String(pageIndex),
      status: '0',
      source: '0',
    })
  );
  return (
    `/api/feed/mp_provider/v1/?provider_type=mp_provider&aid=13&app_name=news_article&category=${category}` +
    `&channel=&stream_api_version=88&genre_type_switch=${GENRE_SWITCH}&device_platform=pc&platform_id=0` +
    `&visited_uid=${uid}&offset=${offset}&count=${count}&keyword=&client_extra_params=${extra}&app_id=1231`
  );
}

// 数字 user_id（visited_uid 必须传它，传 0 会 400）。按账号缓存 —— 早期这里是全局单例，
// 多账号时后一个账号会复用前一个的 uid，直接读到别人的作品。
const _uidCache = new Map();

// 作品快照索引：微头条是流式窗口，同一条内容下次请求就抽不到了。
// 列表每次都把结果塞进来，详情优先从这里命中，命中率接近 100%。
const _workIndex = new Map(); // `${account}:${gid}` → { w, t }
const INDEX_MS = 5 * 60_000;

function indexWorks(account, items) {
  const now = Date.now();
  for (const it of items) if (it?.gid) _workIndex.set(`${account}:${it.gid}`, { w: it, t: now });
  for (const [k, v] of _workIndex) if (now - v.t > INDEX_MS) _workIndex.delete(k);
}

async function ensureUid(st, account = 'default') {
  const hit = _uidCache.get(account);
  if (hit) return hit;
  try {
    const j = await get('/mp/agw/creator_center/user_info?app_id=1231', st,
      'https://mp.toutiao.com/profile_v4/graphic/articles');
    const uid = String(j.user_id || j.media_id || '');
    if (uid) _uidCache.set(account, uid);
    return uid || '0';
  } catch {
    return '0';
  }
}

function wordCountOf(cell) {
  try {
    const e = cell.extra;
    const o = typeof e === 'string' ? JSON.parse(e) : e;
    const n = Number(o?.extra?.WordCnt || o?.WordCnt || 0);
    return n || undefined;
  } catch { return undefined; }
}

/** 把 feed 的一条 itemCell 拍平成前端/工具能直接用的结构 */
function normWork(cell, category) {
  const ab = cell.articleBase || {};
  const cnt = cell.itemCounter || {};
  const ri = cell.richContentInfo || {};
  const gid = ab.gidStr || (ab.groupID ? String(ab.groupID) : '');
  const rawTitle = (ab.title || ri.titleRichSpan || ri.title || '').replace(/\s+/g, ' ').trim();
  const isWei = category === 'mp_wtt';
  // 微头条没有独立标题，正文就存在 title 里，截一段当标题
  const title = isWei && rawTitle.length > 54 ? rawTitle.slice(0, 54) + '…' : rawTitle;
  // 微头条的 articleURL/schema 是 sslocal://thread_detail（App 内协议，网页点不开），
  // 用 gid 拼 PC 可访问的 /w/<gid>/ 地址兜底。
  const rawUrl = (ab.articleURL || ab.schema || '').split('?')[0];
  const url = isWei || !/^https?:/.test(rawUrl)
    ? (isWei && gid ? `https://www.toutiao.com/w/${gid}/` : rawUrl)
    : rawUrl;
  return {
    gid,
    title,
    abstract: (ab.abstractText || (isWei ? rawTitle : '')).slice(0, 160),
    type: LABEL_OF[category] || '图文',
    typeKey: category === 'mp_article' ? 'article' : category === 'mp_wtt' ? 'weitoutiao' : 'video',
    publishTime: ab.publishTime ? new Date(ab.publishTime * 1000).toISOString() : '',
    url,
    read: cnt.readCount ?? 0,
    show: cnt.showCount ?? 0,
    comment: cnt.commentCount ?? 0,
    like: cnt.diggCount ?? 0,
    play: cnt.videoWatchCount ?? 0,
    wordCnt: wordCountOf(cell),
    status: (cell.reviewInfo || {}).status,
    // articleClassification 里唯一有信息量的就是这两个：平台不给频道分类
    // （9 篇图文的 bizID/bizTag 全是 10/22，完全一样），但原创/置顶是真实信号。
    original: Boolean(cell.articleClassification?.isOriginal),
    stick: Boolean(cell.articleClassification?.isStick),
    cell,
  };
}

/**
 * 创作中心作品列表（视频/短小视频）——这是「本人视频作品」唯一可用的接口
 *
 * 2026-12-11 发现：mp_provider 的 feed 分类（mp_video/xigua_video/small_video/mp_xigua）
 * 全是全网推荐流，拿不到本人视频（历史上因此把别人的播放量算成自己的）。
 * 真正的入口是创作中心的作品管理接口：
 *   /mp/agw/creator_center/list/v2?type=3   ← 视频（本账号 541 条）
 *   /mp/agw/creator_center/list/v2?type=4   ← 短小视频
 * type 枚举（来自前端 bundle）：All:0 Weitoutiao:1 Pgc:2 Video:3 ShortVideo:4 Wenda:5。
 * 分页用 v2 的 cursor（v1 的 end_cursor 传回去会返回同一页，等于没翻）。
 */
function normCreatorItem(x, typeKey) {
  const a = x.article_attr || {};
  const s = x.article_stat || {};
  const gid = String(a.gid || a.item_id || '');
  const isVideo = typeKey === 'video' || typeKey === 'shortvideo';
  const rawTitle = (a.title || a.abstract || '').replace(/\s+/g, ' ').trim();
  return {
    gid,
    title: rawTitle.length > 60 ? rawTitle.slice(0, 60) + '…' : rawTitle,
    abstract: (a.abstract || '').slice(0, 160),
    type: isVideo ? '视频' : typeKey === 'article' ? '图文' : '微头条',
    typeKey,
    publishTime: a.create_time ? new Date(Number(a.create_time) * 1000).toISOString() : '',
    url: gid ? `https://www.toutiao.com/video/${gid}/` : '',
    read: Number(s.play_count ?? 0),
    show: Number(s.impression_count ?? 0),
    comment: Number(s.comment_count ?? 0),
    like: Number(s.digg_count ?? 0),
    play: Number(s.play_count ?? 0),
    cover: a.cover_image?.image_url || '',
    duration: Number(a.duration || 0),
    status: a.status,
    statusDesc: a.status_desc || '',
    original: Boolean(a.is_exclusive),
    cell: x,
  };
}

export async function getCreatorVideos(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const shortVideo = opts.type === 'shortvideo';
  const typeNum = shortVideo ? 4 : 3;
  const REF = 'https://mp.toutiao.com/profile_v4/xigua/videos';
  // 单页上限 30（page_size=50 也只回 30），要更多必须用 cursor 翻页
  const PAGE_SIZE = 30;
  const want = Math.min(opts.limit || 50, 90);
  try {
    const items = [];
    const seen = new Set();
    let cursor = '';
    let hasMore = true;
    let total = 0;
    let rounds = 0;
    while (items.length < want && hasMore && rounds < 4) {
      const q = `/mp/agw/creator_center/list/v2?type=${typeNum}&page_size=${PAGE_SIZE}&need_stat=1&app_id=1231`
        + (cursor ? `&cursor=${cursor}` : '');
      const j = await get(q, st, REF);
      total = Number(j.total_count || total || 0);
      const batch = (j.contents || [])
        .map((x) => normCreatorItem(x, shortVideo ? 'shortvideo' : 'video'))
        .filter((x) => x.gid && x.title && !seen.has(x.gid));
      for (const b of batch) seen.add(b.gid);
      items.push(...batch);
      hasMore = Boolean(j.has_more);
      if (!j.end_cursor || j.end_cursor === cursor) break;
      cursor = j.end_cursor;
      rounds++;
    }
    const clean = items.slice(0, want);
    indexWorks(account, clean);
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      type: shortVideo ? 'shortvideo' : 'video',
      page: 1,
      count: clean.length,
      total,
      hasMore: items.length < total,
      items: clean,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * 接口事实（2026-12-09 抓包 + 实测）：
 *   mp_article + offset_mode=1 → 本人图文，一页到底（本账号 10 条，has_more=false）
 *   mp_wtt     + offset_mode=2 → 本人微头条，游标 = 上一页末条 publishTime(ms)，共 125 条 / 7 页
 *   weitoutiao + offset_mode=1 → ❌ 全网推荐流（别人的内容，永远翻不完），已弃用
 * 微头条按游标顺序翻页，所以取第 N 页要串行跑 N 次请求；要一次拿全用 getAllWeitoutiao()。
 */
export async function getWorks(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };

  // 视频走创作中心作品接口（feed 里的视频分类是推荐流，不是本人作品）
  if (opts.type === 'video' || opts.type === 'shortvideo') {
    return getCreatorVideos(account, opts);
  }

  const uid = await ensureUid(st, account);
  if (!uid || uid === '0') return { ok: false, error: '取不到用户 ID，登录态可能异常' };

  // 审核中/未通过不在 feed 里，只能走浏览器
  if (opts.status === 'reviewing' || opts.status === 'rejected') {
    return { ok: false, error: '审核中/未通过列表直连拿不到，走浏览器' };
  }

  const type = opts.type || 'all';
  const page = Math.max(1, opts.page || 1);
  const limit = Math.min(opts.limit || 20, 50);
  const REF = 'https://mp.toutiao.com/profile_v4/graphic/articles';
  const strip = ({ cell, ...r }) => r;

  const toItems = (j, cat) =>
    (j.data || [])
      .map((d) => d.assembleCell?.itemCell)
      .filter(Boolean)
      .map((c) => normWork(c, cat))
      .filter((x) => x.gid && x.title);

  /** 取某个分类的第 pageNo 页。微头条走游标链，必须串行翻。 */
  const fetchCategory = async (cat, pageNo, count) => {
    if (cat !== 'mp_wtt') {
      // 图文分类**不支持翻页**：实测 offset=10/20 都返回 0 条，page_index 也不起作用，
      // 一次就把全部（本账号 9 条）给完，has_more 恒为 false。
      // 以前这里忽略 pageNo 直接取第 1 页，调用方传 page=2 会静默拿到第 1 页的重复数据。
      if (pageNo > 1) return { items: [], hasMore: false, noPaging: true };
      const j = await get(feedPath(cat, 0, count, uid, 1), st, REF);
      return { items: toItems(j, cat), hasMore: false, noPaging: true };
    }
    let cursor = 0;
    let items = [];
    let hasMore = false;
    const seenIds = new Set();
    for (let p = 1; p <= pageNo; p++) {
      const j = await get(feedPath('mp_wtt', cursor, count, uid, p), st, REF);
      const batch = toItems(j, 'mp_wtt').filter((x) => !seenIds.has(x.gid));
      for (const b of batch) seenIds.add(b.gid);
      hasMore = Boolean(j.has_more);
      if (p === pageNo) items = batch;
      const last = batch[batch.length - 1];
      if (!last || !hasMore) break;
      cursor = Date.parse(last.publishTime) || 0;
      if (!cursor) break;
    }
    return { items, hasMore };
  };

  try {
    let items = [];
    let hasMore = false;
    let truncated = false;

    if (type === 'all') {
      // 图文只有一页，永远挂在第 1 页；微头条按请求页取
      const [art, wei] = await Promise.all([
        fetchCategory('mp_article', 1, limit),
        fetchCategory('mp_wtt', page, limit),
      ]);
      items = page === 1 ? [...art.items, ...wei.items] : wei.items;
      hasMore = art.hasMore || wei.hasMore;
    } else {
      const r = await fetchCategory(CAT_OF[type] || 'mp_article', page, limit);
      items = r.items;
      hasMore = r.hasMore;
      truncated = items.length > limit;
      items = items.slice(0, limit);
    }

    items.sort((a, b) => String(b.publishTime).localeCompare(String(a.publishTime)));
    const clean = items.map(strip);
    indexWorks(account, clean); // 供 getContentDetail 命中

    const out = {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      type,
      page,
      count: clean.length,
      hasMore,
      items: clean,
    };
    if (type === 'all') out.note = 'all 模式返回「图文(1 页) + 微头条第 N 页」，两段各自分页';
    if (truncated) out.truncated = true;
    return out;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * ⛔️ 已废弃：xigua_video / mp_video / mp_xigua 这些分类的 feed **不是本人作品列表，是全网推荐流**。
 * 实测（2026-12-10）23 条抽样里，本人的 0 条；作者是「晓波q」「南方都市报」「桃夭只喝桃夭水」等陌生人。
 * 之前把它当本人视频加总，直接造出「2529 万播放」这种假数字（真实站内只有 1.67 万）。
 *
 * 结论：头条/西瓜的「本人视频列表」在 mp 后台没有可用接口（作品管理页是 SPA，且不吐内容接口），
 * 视频只能用 getTotals() 的站内汇总（type=2）。此函数保留仅用于调试，不要在快照里调用。
 */
export async function getAllVideos(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const uid = await ensureUid(st, account);
  if (!uid || uid === '0') return { ok: false, error: '取不到用户 ID，登录态可能异常' };

  const rounds = Math.max(1, Math.min(opts.rounds || 20, 40));
  const count = Math.min(opts.count || 40, 50);
  const REF = 'https://mp.toutiao.com/profile_v4/xigua/video';
  const seen = new Map();
  let idle = 0;

  try {
    for (let i = 0; i < rounds; i++) {
      const j = await get(feedPath('xigua_video', 0, count, uid, 1), st, REF);
      let added = 0;
      for (const d of j.data || []) {
        const cell = d.assembleCell?.itemCell;
        if (!cell) continue;
        // 必须按作者过滤，否则会把别人的视频当成自己的（推荐流会混入全网内容）
        const mid = String((cell.userInfo || {}).mediaID || '');
        const ownMid = String((j.media_id ?? j.user_info?.media_id) || '');
        if (opts.ownOnly !== false && mid && ownMid && mid !== ownMid) continue;
        const w = normWork(cell, 'xigua_video');
        if (!w.gid || !w.title || seen.has(w.gid)) continue;
        seen.set(w.gid, w);
        added++;
      }
      idle = added === 0 ? idle + 1 : 0;
      if (idle >= 3) break; // 连续 3 轮抽不到新的，视为抽干
    }

    const index = loadVideoIndex(account);
    for (const v of seen.values()) {
      const { cell, ...rest } = v;
      index[rest.gid] = rest; // 已存在则用最新阅读数覆盖
    }
    saveVideoIndex(account, index);

    const all = Object.values(index).sort((a, b) => b.read - a.read);
    indexWorks(account, all);
    return {
      ok: true, source: 'direct_http', channel: 'direct_http',
      type: 'video', count: all.length, sampled: true, rounds,
      fresh: seen.size,
      totalRead: all.reduce((s, x) => s + (x.read || 0), 0),
      note: '视频是随机深分页流，此处为累计采样结果（只增不减，数字稳定，极早期冷门条目可能缺）',
      items: all,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * 微头条全量拉取：游标链一路翻到 has_more=false。
 * 实测 125 条 = count 50 时 3 次请求约 3s。
 */
export async function getAllWeitoutiao(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const uid = await ensureUid(st, account);
  if (!uid || uid === '0') return { ok: false, error: '取不到用户 ID，登录态可能异常' };

  const count = Math.min(opts.count || 50, 50);
  const maxPages = Math.max(1, Math.min(opts.maxPages || 30, 60));
  const REF = 'https://mp.toutiao.com/profile_v4/weitoutiao';

  let cursor = 0;
  let pages = 0;
  let hasMore = true;
  const seen = new Set();
  const all = [];

  try {
    while (hasMore && pages < maxPages) {
      pages++;
      const j = await get(feedPath('mp_wtt', cursor, count, uid, pages), st, REF);
      const batch = (j.data || [])
        .map((d) => d.assembleCell?.itemCell)
        .filter(Boolean)
        .map((c) => normWork(c, 'mp_wtt'))
        .filter((x) => x.gid && x.title);

      let added = 0;
      for (const b of batch) {
        if (seen.has(b.gid)) continue;
        seen.add(b.gid);
        const { cell, ...r } = b;
        all.push(r);
        added++;
      }
      hasMore = Boolean(j.has_more);

      const last = batch[batch.length - 1];
      if (!last || !hasMore) break;
      const next = Date.parse(last.publishTime) || 0;
      if (!next || next === cursor || added === 0) break; // 游标没推进就别硬转
      cursor = next;
    }

    all.sort((a, b) => String(b.publishTime).localeCompare(String(a.publishTime)));
    indexWorks(account, all);
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      type: 'weitoutiao',
      count: all.length,
      pages,
      hasMore,
      items: all,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 评论列表：offset 翻页可用，hasMore/nextOffset 直接给出 */
export async function getComments(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const offset = Math.max(0, opts.offset || 0);
  const count = Math.min(opts.count || 20, 50);
  const relation = opts.fansOnly ? 1 : 0;
  const path =
    `/comment/author_receive_comment/?offset=${offset}&count=${count}` +
    `&scene=11&feature=0&user_relation=${relation}&app_id=1231`;
  try {
    const j = await get(path, st, 'https://mp.toutiao.com/profile_v4/manage/comment/all');
    const rows = (j.data || []).map((c) => {
      const art = c.article_info || {};
      const u = c.user || {};
      const txt = (c.content || c.text || '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        id: c.id_str || String(c.id || ''),
        user: u.name || c.user_name || '',
        isFans: Boolean(u.is_fans || c.is_fans),
        content: txt.slice(0, 200),
        article: (art.title || '').slice(0, 60),
        articleType: art.article_type || '',
        articleId: art.group_id_str || String(art.group_id || ''),
        time: c.create_time ? new Date(c.create_time * 1000).toISOString() : '',
        replyCount: c.reply_count || 0,
        likeCount: c.digg_count || 0,
        authorLiked: Boolean(c.has_author_digg),
        imageCount: (c.image_list || []).length,
      };
    });
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      count: rows.length,
      hasMore: Boolean(j.has_more),
      nextOffset: j.next_offset ?? offset + rows.length,
      comments: rows,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * 评价一条评论在列表里的定位信息。
 * 直连的写接口都要 (group_id, comment_id)，所以统一先按「内容片段或真实 id」
 * 在收到的评论里找一遍，找不到再报错让上层走浏览器兜底。
 *
 * 实测要点（2026-12-09）：
 *   - article_info.group_id 是 JSON number，已丢精度（...6388000），必须用 group_id_str
 *   - 二级评论的回复目标存在 dongtai_id 里，它不是评论 id
 */
async function locateComment(account, st, needle) {
  const key = String(needle || '').trim();
  if (!key) throw new Error('缺少评论定位信息');
  const j = await get(
    '/comment/author_receive_comment/?offset=0&count=50&scene=11&feature=0&user_relation=0&app_id=1231',
    st,
    'https://mp.toutiao.com/profile_v4/manage/comment/all'
  );
  const list = (j.data || []).map((c) => {
    const art = c.article_info || {};
    const u = c.user || {};
    const txt = (c.content || c.text || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    return {
      commentId: c.id_str || String(c.id || ''),
      groupId: art.group_id_str || String(art.group_id || ''),
      itemId: art.group_id_str || String(art.group_id || ''),
      userId: String(u.user_id || c.user_id || ''),
      dongtaiId: String(c.dongtai_id || ''),
      content: txt,
      userName: u.name || c.user_name || '',
    };
  });
  const hit =
    list.find((x) => x.commentId === key) ||
    list.find((x) => x.content.includes(key)) ||
    list.find((x) => key.includes(x.content.slice(0, 20)) && x.content.length > 4);
  if (!hit) throw new Error(`最近 50 条评论里没找到「${key.slice(0, 20)}」，请用 comment_list 取准确内容`);
  if (!hit.groupId) throw new Error('这条评论没带作品 id，无法定位');
  return { st, ...hit, scanned: list.length };
}

/** 点赞 / 取消点赞一条评论。digg=true 点赞，false 取消 */
export async function likeComment(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  try {
    const t = await locateComment(account, st, opts.commentId);
    const want = opts.digg !== false;
    await post(
      want ? '/mp/agw/comment/digg' : '/mp/agw/comment/cancel_digg',
      { group_id: t.groupId, comment_id: t.commentId },
      st
    );
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      action: want ? '点赞' : '取消点赞',
      commentId: t.commentId,
      groupId: t.groupId,
      user: t.userName,
      content: t.content.slice(0, 40),
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/**
 * 回复评论。
 * type: 1 回复一级评论 / 2 回复二级回复（页面用枚举 s.a / s.b，实测 1、2 均被接受）
 * 走 /mp/agw/comment/action，参数与页面一致，无签名
 */
export async function replyComment(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const content = String(opts.content || '').trim();
  if (!content) return { ok: false, error: '回复内容不能为空' };
  if (content.length > 2000) return { ok: false, error: '回复内容不能超过 2000 字' };
  try {
    const t = await locateComment(account, st, opts.commentId);
    const form = {
      type: opts.type || 1,
      content,
      comment_id: t.commentId,
      item_id: t.itemId || t.groupId,
      group_id: t.groupId,
      reply_user_id: t.userId,
      reply_comment_id: t.dongtaiId || t.commentId,
    };
    const j = await post('/mp/agw/comment/action', form, st);
    const d = j.data || {};
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      action: '回复成功',
      commentId: t.commentId,
      groupId: t.groupId,
      replyTo: { user: t.userName, content: t.content.slice(0, 40) },
      content,
      newCommentId: d.comment_id || d.id_str || '',
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 置顶 / 取消置顶（同一对接口，需带 item_id，漏了就报「无效的参数」） */
export async function stickComment(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  try {
    const t = await locateComment(account, st, opts.commentId);
    const want = opts.stick !== false;
    await post(
      want ? '/mp/agw/comment/stick' : '/mp/agw/comment/unstick',
      { group_id: t.groupId, comment_id: t.commentId, item_id: t.itemId || t.groupId, stickOrNot: String(want) },
      st
    );
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      action: want ? '已置顶' : '已取消置顶',
      commentId: t.commentId,
      content: t.content.slice(0, 40),
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 删除评论（/comment/hide，页面上的「删除」走的就是它，不可恢复） */
export async function hideComment(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  try {
    const t = await locateComment(account, st, opts.commentId);
    await post('/mp/agw/comment/hide', { group_id: t.groupId, comment_id: t.commentId }, st);
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      action: '已删除',
      commentId: t.commentId,
      content: t.content.slice(0, 40),
      note: '删除不可恢复',
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 单篇作品下的全部评论（GET，data.data 再嵌一层） */
export async function getArticleComments(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const gid = String(opts.groupId || '');
  if (!gid) return { ok: false, error: '缺少 group_id（作品 id）' };
  const offset = Math.max(0, opts.offset || 0);
  const count = Math.min(opts.count || 20, 50);
  try {
    const j = await get(
      `/mp/agw/comment/article_comment_list?offset=${offset}&count=${count}` +
        `&item_id=${gid}&group_id=${gid}&sort=${opts.sort || 0}`,
      st,
      'https://mp.toutiao.com/profile_v4/manage/comment/all'
    );
    const d = j.data || {};
    const rows = (d.data || []).map((c) => ({
      commentId: String(c.comment_id || ''),
      content: String(c.content || '').replace(/\s+/g, ' ').slice(0, 200),
      user: c.user?.name || c.user?.screen_name || '',
      userId: String(c.user?.user_id || ''),
      likeCount: c.digg_count || 0,
      replyCount: c.comment_count || 0,
      time: c.create_time ? new Date(c.create_time * 1000).toISOString() : '',
      dongtaiId: String(c.dongtai_id || ''),
      status: c.comment_status,
    }));
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      article: d.article_title || '',
      total: d.comment_count ?? rows.length,
      count: rows.length,
      cursor: d.cursor,
      comments: rows,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 某条评论下的二级回复（dongtai_list，data.data 再嵌一层） */
export async function getCommentReplies(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const cid = String(opts.commentId || '');
  if (!cid) return { ok: false, error: '缺少 comment_id' };
  try {
    const j = await get(
      `/mp/agw/comment/dongtai_list?comment_id=${cid}&count=${Math.min(opts.count || 20, 50)}&offset=${Math.max(0, opts.offset || 0)}`,
      st,
      'https://mp.toutiao.com/profile_v4/manage/comment/all'
    );
    const rows = (j.data?.data || []).map((c) => ({
      replyId: String(c.id || ''),
      content: String(c.content || '').replace(/\s+/g, ' ').slice(0, 200),
      user: c.user?.name || c.user?.screen_name || '',
      userId: String(c.user?.user_id || ''),
      replyToUserId: String(c.reply_to_user_id || ''),
      likeCount: c.digg_count || 0,
      time: c.create_time ? new Date(c.create_time * 1000).toISOString() : '',
    }));
    return { ok: true, source: 'direct_http', channel: 'direct_http', commentId: cid, count: rows.length, replies: rows };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function fmtBonus(v) {
  const n = Number(v) || 0;  if (n >= 10000) return `${(n / 10000).toFixed(n % 10000 === 0 ? 0 : 1)}万`;
  return n ? `${n}元` : '';
}

/** 官方活动列表。status=all|unjoined；kind 暂不做体裁细分（接口无此维度） */
export async function getActivities(account = 'default', opts = {}) {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const limit = Math.min(opts.limit || 30, 50);
  const offset = Math.max(0, opts.offset || 0);
  const category = opts.category || '全部';
  const path =
    `/mp/agw/activity/list/v2/?offset=${offset}&limit=${limit}&act_status=0&part_status=0` +
    `&title=&category=${encodeURIComponent(category)}&biz_id=1&sort_type=1` +
    `&enter_from=&online_platform_index=0&enter_from_mp=2&media_id=0&app_id=1231`;
  try {
    const j = await get(path, st, 'https://mp.toutiao.com/profile_v4/activity/task-list');
    const nowMonth = new Date().getMonth() + 1;
    let list = (j.data?.activity_list || []).map((a) => ({
      activityId: String(a.activity_id || ''),
      title: a.title || '',
      desc: a.introduction || '',
      bonus: fmtBonus(a.max_award),
      bonusValue: Number(a.max_award) || 0,
      participants: a.part_num ?? a.activity_participants ?? 0,
      joined: Boolean(a.part_in),
      status: a.status === 2 ? '进行中' : a.status === 3 ? '已结束' : `状态${a.status}`,
      timeRange: a.activity_time || '',
      startAt: a.activity_start_time ? new Date(a.activity_start_time * 1000).toISOString() : '',
      endAt: a.activity_end_time ? new Date(a.activity_end_time * 1000).toISOString() : '',
      hashtag: a.hashtag_name ? `#${a.hashtag_name}#` : `#${a.title}#`,
      url: a.href || a.echo_url || '',
      currentMonth: String(a.title || '').includes(`${nowMonth}月`),
      category: a.category || '',
    }));
    if (opts.status === 'unjoined') list = list.filter((a) => !a.joined);
    return {
      ok: true,
      source: 'direct_http',
      channel: 'direct_http',
      total: j.data?.total_num ?? list.length,
      count: list.length,
      activities: list,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 从活动里挑一个适合图文/微头条的（奖金高、竞争小、当月优先） */
export function pickActivity(activities = []) {
  const score = (a) => {
    const bonus = (a.bonusValue || 0) / 10000;
    const part = (a.participants || 0) / 10000;
    return bonus * 2 - part * 0.3 + (a.currentMonth ? 15 : 0) + (a.joined ? -100 : 0);
  };
  const best = [...activities].sort((x, y) => score(y) - score(x))[0];
  if (!best) return null;
  return {
    title: best.title,
    hashtag: best.hashtag,
    desc: best.desc,
    bonus: best.bonus,
    participants: best.participants,
    timeRange: best.timeRange,
    suggestedType: 'weitoutiao',
    tip: `发布内容末尾带上话题 ${best.hashtag} 即视为参与该活动`,
  };
}

/**
 * 单篇作品详情：作品列表本身就带阅读/点赞/评论/展现，按 gid 命中即可。
 * 微头条有 125 条、游标翻页，所以做法是「先吃 5 分钟内列表快照，没有就把图文+微头条全量拉一遍再查」。
 */
export async function getContentDetail(account = 'default', contentId, contentType = 'article') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  if (!contentId) return { ok: false, error: '缺少 content_id' };
  const target = String(contentId);
  const key = `${account}:${target}`;
  const cached = _workIndex.get(key);
  if (cached && Date.now() - cached.t < INDEX_MS) {
    return { ok: true, source: 'direct_http', channel: 'direct_http', fromCache: true, content: cached.w };
  }
  try {
    // 全量拉一遍：图文(1 页) + 视频(1 页) 并行，微头条走游标链
    const jobs = [getWorks(account, { type: 'article', page: 1, limit: 50 }), getAllWeitoutiao(account, { count: 50 })];
    if (contentType === 'video') jobs.push(getWorks(account, { type: 'video', page: 1, limit: 50 }));
    await Promise.all(jobs);

    const found = _workIndex.get(key);
    if (found) return { ok: true, source: 'direct_http', channel: 'direct_http', content: found.w };
    return { ok: false, error: `作品列表里没找到 ${contentId}（图文+微头条全量都没命中，可能不是自己的作品或已删除）` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 数据日报：作品 / 粉丝 / 收益三块指标，全部直连（原来要开浏览器抓三个页面的 DOM） */
export async function getDailyReport(account = 'default') {
  const st = accountState(account);
  if (!st || !isLoggedInFromState(st)) return { ok: false, error: '未登录', needLogin: true };
  const t0 = Date.now();
  const [ov, inc, info] = await Promise.all([
    getOverview(account),
    getIncome(account),
    get('/mp/agw/creator_center/user_info?app_id=1231', st, 'https://mp.toutiao.com/profile_v4/analysis/works-overall/all').catch(() => ({})),
  ]);
  if (!ov.ok && !inc.ok) return { ok: false, error: ov.error || inc.error || '直连取数失败' };
  return {
    ok: true,
    source: 'direct_http',
    channel: 'direct_http',
    elapsedMs: Date.now() - t0,
    date: new Date().toISOString().slice(0, 10),
    dataDate: ov.dataDate || null,
    works: {
      昨日展现量: ov.impression ?? 0,
      昨日阅读播放量: (ov.reads ?? 0) + (ov.plays ?? 0),
      粉丝展现量: ov.fansImpression ?? 0,
      昨日点赞量: ov.likes ?? 0,
      昨日评论量: ov.comments ?? 0,
    },
    fans: {
      粉丝总数: info.total_fans_count ?? null,
      昨日净增: ov.fansChange ?? 0,
    },
    income: {
      昨日收益: inc.yesterday ?? 0,
      昨日已结算: inc.yesterdayReady ?? false,
      近30天收益: inc.period30 ?? 0,
      本月收益: inc.month ?? 0,
      累计收益: inc.total ?? 0,
      可提现: inc.withdrawable ?? 0,
    },
  };
}

/** 登录状态（纯 cookie 判定 + 一次轻量接口，0.3 秒；原来要起浏览器访问页面） */
export async function getAuthStatus(account = 'default') {
  const st = accountState(account);
  if (!st) return { ok: true, loggedIn: false, account, reason: '该账号没有保存的登录态，需要扫码' };
  if (!isLoggedInFromState(st)) return { ok: true, loggedIn: false, account, reason: '登录 cookie 已过期，需要重新扫码' };
  try {
    const j = await get('/mp/agw/media/user_login_status_api?is_new_register=1', st,
      'https://mp.toutiao.com/profile_v4/index');
    const d = j.data || {};
    const loggedIn = d.is_login !== false;
    return {
      ok: true,
      loggedIn,
      account,
      source: 'direct_http',
      mediaOk: d.media?.is_media ?? null,
      mediaStatusOk: d.media?.media_status_ok ?? null,
      userOk: d.user?.user_status_ok ?? null,
      reason: loggedIn ? '登录态有效' : '接口返回未登录',
    };
  } catch (e) {
    // 接口抖动时以 cookie 判定为准
    return { ok: true, loggedIn: true, account, source: 'cookie_only', note: `接口探测失败(${e.message})，按 cookie 判定为已登录` };
  }
}
