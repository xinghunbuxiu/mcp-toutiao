/**
 * 一次性把「读」接口全部拉一遍 → 落成本地快照，供分析引擎与工作台使用。
 *
 * 设计目标：
 *   1. 用户在工作台点一次「全量刷新」，20 个读接口并行拉取，结果落盘；
 *   2. 每个接口单独计时与容错，单个失败不影响其它；
 *   3. 快照按日期存档（保留 30 天），断点重启后可复用，不必重拉。
 *
 * 用法：
 *   node snapshot.mjs                      # 拉 default 账号
 *   node snapshot.mjs --account name
 *   node snapshot.mjs --fresh              # 忽略当日快照，强制重拉
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import * as d from './lib/direct-api.mjs';
import { getProfile } from './lib/intelligence.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, def = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
const account = arg('--account', 'default');
const force = argv.includes('--fresh');

const SNAP_DIR = join(homedir(), '.toutiao-ops', 'intelligence', 'snapshots');
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const date = today();
const file = join(SNAP_DIR, `${account}-${date}.json`);

mkdirSync(SNAP_DIR, { recursive: true });

// 当日已有快照且不强制 → 直接返回（断点续跑的核心：避免重复打接口）
if (!force && existsSync(file)) {
  const prev = JSON.parse(readFileSync(file, 'utf8'));
  const ageMin = (Date.now() - new Date(prev.fetchedAt).getTime()) / 60000;
  if (ageMin < 30) {
    console.log(JSON.stringify({ ok: true, cached: true, file, ageMin: Math.round(ageMin), counts: prev.counts }));
    process.exit(0);
  }
}

const JOBS = [
  ['account',    () => d.getAccountInfo(account)],
  ['overview',   () => d.getOverview(account)],
  ['totals',     () => d.getTotals(account, 90)],
  ['trends',     () => d.getTrends(account, 14)],
  ['fans',       () => d.getFans(account, 30)],
  ['income',     () => d.getIncome(account)],
  // 收益按类型拆：唯一能回答「文章/视频/微头条哪类真赚钱」的口径。
  // income_statement_abstract 只给总额，里面混着激励任务红包。
  ['incomeDetail', () => d.getIncomeBreakdown(account, { days: 90 })],
  // 创作权益：直接查开通状态，替代「靠 RPM 反推是不是没开通」
  ['benefits',   () => d.getBenefits(account)],
  ['works',      async () => {
    // 图文 + 微头条走 mp_provider feed；视频必须走创作中心 list/v2?type=3。
    // 2026-12-11 修正：feed 的视频分类（mp_video/xigua_video/…）是全网推荐流，
    // 绝对不能并进来（历史上因此造出「2529 万播放」）；但创作中心接口是本人作品，
    // 本账号实测 541 条，此前完全没接，导致「作品页看不到视频」。
    const [art, wei, vid] = await Promise.all([
      d.getWorks(account, { type: 'article', page: 1, limit: 50 }),
      d.getAllWeitoutiao(account, { count: 50 }),
      d.getCreatorVideos(account, { limit: 50, page: 1 }),
    ]);
    const items = [
      ...(art.ok ? art.items : []),
      ...(wei.ok ? wei.items : []),
      ...(vid.ok ? vid.items : []),
    ].sort((a, b) => String(b.publishTime).localeCompare(String(a.publishTime)));
    return {
      ok: wei.ok || art.ok || vid.ok, channel: 'direct_http', fetchedAll: true,
      count: items.length, pages: wei.pages,
      breakdown: {
        article: art.items?.length || 0,
        weitoutiao: wei.items?.length || 0,
        video: vid.items?.length || 0,
      },
      videoTotal: vid.total || null,
      note: vid.ok
        ? `视频取创作中心 list/v2（共 ${vid.total} 条，列表只载入最近 ${vid.items.length} 条）；指数为作品列表计数器，不等于站内播放量`
        : '视频接口未取到，仅图文 + 微头条',
      items,
    };
  }],
  ['comments',   () => d.getComments(account, { count: 50 })],
  ['activities', () => d.getActivities(account, { status: 'all', limit: 60 })],
  ['drafts',     () => d.getDrafts(account)],
  ['auth',       () => d.getAuthStatus(account)],
];

const out = { account, date, fetchedAt: new Date().toISOString(), elapsed: {}, errors: {}, data: {}, counts: {} };

const t0 = Date.now();
const results = await Promise.all(
  JOBS.map(async ([k, fn]) => {
    const s = Date.now();
    try {
      const r = await fn();
      return [k, { r, ms: Date.now() - s }];
    } catch (e) {
      return [k, { r: { ok: false, error: e.message }, ms: Date.now() - s }];
    }
  })
);

for (const [k, { r, ms }] of results) {
  out.elapsed[k] = ms;
  if (!r || r.ok === false) {
    out.errors[k] = r?.error || 'unknown';
    out.data[k] = null;
  } else {
    out.data[k] = r;
  }
  const v = r?.items || r?.comments || r?.activities || r?.drafts || r?.rows;
  if (Array.isArray(v)) out.counts[k] = v.length;
}
out.elapsed.total = Date.now() - t0;

// 画像一并带上，分析需要定位/粉丝基线
const profile = getProfile(account);
if (profile) out.data.profile = profile;

writeFileSync(file, JSON.stringify(out, null, 1));

// 保留 30 天
try {
  const files = readdirSync(SNAP_DIR).filter((f) => f.endsWith('.json')).sort();
  while (files.length > 30) { unlinkSync(join(SNAP_DIR, files.shift())); }
} catch {}

console.log(JSON.stringify({
  ok: true, file, elapsedMs: out.elapsed.total, counts: out.counts, errors: out.errors,
}, null, 1));
