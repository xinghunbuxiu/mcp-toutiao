/**
 * 策略执行桥（Strategy → Execution Bridge）
 *
 * 把审核批准后的策略，转成执行层可直接读取的配置：
 *   ~/.toutiao-ops/execution-config.json              运行时配置（队列/发布/互动/复盘）
 *   ~/.toutiao-ops/intelligence/executions/<date>-<account>.json  执行计划存档
 *   ~/.toutiao-ops/intelligence/topics/<account>/<date>.json      选题池
 *   ~/.toutiao-ops/intelligence/execution.log                     审计日志
 *
 * 重要：批准后只生成配置，不立即发布内容——避免打扰用户、避免重复发布。
 * 真正发布由既有自动化（07:30 写稿 / 静默队列 / 20:00 互动 / 21:30 复盘）读取配置执行。
 */
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, openSync } from 'fs';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { nowStamp } from './lib/logtime.mjs';
import { applyOverride } from './lib/queue-override.mjs';
import {
  getDecision, getProfile, markLinked, today, INTEL_DIR, DECISION_SECTIONS,
} from './lib/intelligence.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(homedir(), '.toutiao-ops');
const EXEC_DIR = join(INTEL_DIR, 'executions');
const TOPIC_DIR = join(INTEL_DIR, 'topics');
const RUNTIME_CONFIG = join(ROOT, 'execution-config.json');
const EXEC_LOG = join(INTEL_DIR, 'execution.log');
const QUEUE_STATE = join(ROOT, 'queue-linked.json');

function log(line) {
  const s = `[${nowStamp()}] ${line}`;
  try {
    mkdirSync(INTEL_DIR, { recursive: true });
    appendFileSync(EXEC_LOG, s + '\n');
  } catch {}
  if (process.env.TT_VERBOSE) console.error(s);
}

const ensureDir = (p) => mkdirSync(p, { recursive: true });
const writeJSON = (p, obj) => { ensureDir(join(p, '..')); writeFileSync(p, JSON.stringify(obj, null, 2)); return obj; };
const readJSON = (p, fallback = null) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } };

function allTasks(d) {
  const out = [];
  for (const section of DECISION_SECTIONS) {
    for (const t of (d[section]?.tasks || [])) out.push({ ...t, section });
  }
  return out;
}

function sourceHash(d) {
  const core = allTasks(d).map((t) => `${t.id}:${t.action}`).join('|')
    + '|' + JSON.stringify(d.content?.hotWords || []);
  return createHash('sha256').update(core).digest('hex').slice(0, 12);
}

const pick = (text, re, def) => {
  const m = String(text || '').match(re);
  return m ? m[1] : def;
};
const normTime = (s) => {
  const [h, m] = String(s).split(':').map(Number);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
};

/** 按建议内容分类，不依赖固定 id，策略改版后仍可工作 */
export function classifyTask(t) {
  const a = t.action || '';
  if (/参与官方活动|活动话题投稿|官方活动：今日无/.test(a)) return 'activity';
  if (/原创占比|原创图文|搬运.*转向/.test(a)) return 'account_config';
  if (/追热点|热点中选|候选：/.test(a)) return 'topics';
  if (/选题结构|痛点提问|文末留/.test(a)) return 'content_template';
  if (/今日发布|日更|发布\s*\d+\s*条/.test(a)) return 'publish_count';
  if (/发布时间|三档|活跃高峰|静默队列/.test(a)) return 'publish_slots';
  if (/配图|话题标签/.test(a)) return 'publish_format';
  if (/集中互动|回复真实|点赞/.test(a)) return 'interaction';
  if (/数据复盘/.test(a)) return 'review_daily';
  if (/每周日|汇总\s*7\s*天|周维度/.test(a)) return 'review_weekly';
  return 'manual';
}

export function buildPlan(d, profile) {
  const tasks = allTasks(d);
  const find = (type) => tasks.find((t) => classifyTask(t) === type);
  const tCount = find('publish_count');
  const tSlots = find('publish_slots');
  const tFmt = find('publish_format');
  const tInt = find('interaction');
  const tRevD = find('review_daily');
  const tRevW = find('review_weekly');
  const tOrig = find('account_config');
  const tTopic = find('topics');
  const tTpl = find('content_template');
  const tAct = find('activity');

  const count = Math.max(1, Math.min(10, Number(pick(tCount?.action, /(\d+)\s*条/, 3)) || 3));
  const slots = ((tSlots?.action || '').match(/\d{1,2}:\d{2}/g) || ['07:30', '12:30', '20:00']).map(normTime);
  const gapMin = Math.max(1, Number(pick(tSlots?.action, /(?:≥|>=|至少)\s*(\d+)\s*分钟/, 3)) || 3);
  const gapMax = Math.max(gapMin + 2, 8);
  // 「每档 2 条」→ 每窗口条数；没写就是 1（历史行为）
  const perWindow = Math.max(1, Math.min(5, Number(pick(tSlots?.action, /每档\s*(\d+)\s*条/, 1)) || 1));

  const imgs = (tFmt?.action || '').match(/配图\s*(\d+)\s*[–\-~至]\s*(\d+)\s*张/);
  const images = imgs ? [Number(imgs[1]), Number(imgs[2])] : [1, 3];
  const topics = Math.max(0, Number(pick(tFmt?.action, /(\d+)\s*个(?:精准)?话题/, 1)) || 1);

  const wei = Number(pick(tCount?.action, /微头条\s*(\d+)\s*条/, count)) || count;
  const other = Number(pick(tCount?.action, /图文\/视频\s*(\d+)\s*条/, 0)) || 0;

  const hotWords = d.content?.hotWords || [];
  const range = (tTopic?.action || '').match(/(\d+)\s*[–\-~]\s*(\d+)\s*个/);
  const topicTake = range ? Math.max(1, Math.min(5, Number(range[2]))) : 2;
  const selected = hotWords.slice(0, topicTake);
  const template = tTpl?.action || '痛点提问 + 具体案例 + 明确结论，文末留互动问题';

  // ── 官方活动：带话题投稿的自动联动 ──
  const hashtag = d.activity?.hashtag || (tAct?.action || '').match(/#[^#\s]+#/)?.[0] || null;
  const activity = hashtag ? {
    hashtag,
    title: d.activity?.title || hashtag.replace(/#/g, ''),
    bonus: d.activity?.bonus || '',
    participants: d.activity?.participants || '',
    type: 'weitoutiao',
    source: '官方活动中心',
  } : null;
  // 活动话题置于选题池首位，确保今日至少一条内容围绕活动创作
  const pool = activity ? [activity.hashtag, ...hotWords.filter((w) => w !== activity.hashtag)].slice(0, 14) : hotWords;
  const selectedFinal = activity ? [activity.hashtag, ...selected.filter((w) => w !== activity.hashtag)].slice(0, topicTake + 1) : selected;

  const originalRatio = Math.min(1, Math.max(0,
    (Number(pick(tOrig?.action, /(?:≥|>=)\s*(\d+)%/, 60)) || 60) / 100));
  const positioning = profile?.diagnosis?.positioning || d.positioning?.tasks?.[0]?.action || '';

  return {
    publish: {
      count,
      mix: { weitoutiao: wei, article: other, video: 0 },
      slots,
      perWindow,
      gapMin,
      gapMax,
      idlePollMin: 5,
      images,
      topics,
      activityHashtag: hashtag,
      silent: true,
    },
    topics: { pool, selected: selectedFinal, template },
    activity,
    interaction: {
      time: normTime(pick(tInt?.action, /(\d{1,2}:\d{2})\s*集中互动/, '20:00')),
      skipMarketing: true,
      skipOwn: true,
      firstCommentGuide: allTasks(d).some((t) => /首评|置顶引导/.test(t.action || '')),
    },
    review: {
      daily: normTime(pick(tRevD?.action, /(\d{1,2}:\d{2})\s*数据复盘/, '21:30')),
      weekly: /每周日/.test(tRevW?.action || '') ? 'SUN' : null,
    },
    account: { positioning, originalRatioTarget: originalRatio },
  };
}

function buildLinks(d, plan) {
  const links = [];
  for (const t of allTasks(d)) {
    const type = classifyTask(t);
    let status = 'applied';
    let detail = '';
    switch (type) {
      case 'publish_count': detail = `日发布 ${plan.publish.count} 条（微头条 ${plan.publish.mix.weitoutiao}）`; break;
      case 'publish_slots': detail = `时段 ${plan.publish.slots.join(' / ')}，静默间隔 ${plan.publish.gapMin}-${plan.publish.gapMax} 分钟`; break;
      case 'publish_format': detail = `配图 ${plan.publish.images[0]}-${plan.publish.images[1]} 张，话题 ${plan.publish.topics} 个`; break;
      case 'topics': detail = `选题池 ${plan.topics.pool.length} 个热点，优先 ${plan.topics.selected.join(' / ') || '无'}`; break;
      case 'activity': detail = plan.activity ? `带话题 ${plan.activity.hashtag} 投稿 1 条（${plan.activity.bonus}）` : '无匹配活动，不参与'; break;
      case 'content_template': detail = plan.topics.template; break;
      case 'interaction': detail = `${plan.interaction.time} 集中互动，过滤营销号`; break;
      case 'review_daily': detail = `${plan.review.daily} 数据复盘`; break;
      case 'review_weekly': detail = plan.review.weekly ? '每周日周度复盘' : '周度复盘'; break;
      case 'account_config': detail = `原创占比目标 ${Math.round(plan.account.originalRatioTarget * 100)}%`; break;
      default: status = 'manual'; detail = '需人工执行，未自动触发'; break;
    }
    links.push({ taskId: t.id, section: t.section, type, status, detail, action: t.action });
  }
  return links;
}

/**
 * 执行联动主入口。返回结构化结果，不抛异常（供 server 直接调用）。
 * opts: { date, account, dryRun, force }
 */
export function executeStrategy(opts = {}) {
  const date = opts.date || today();
  const account = opts.account || 'default';
  const dryRun = !!opts.dryRun;
  const force = !!opts.force;

  const d = getDecision(date, account);
  if (!d) return { ok: false, error: `未找到 ${date} 的策略` };
  if (!force && d.status !== 'approved') {
    return { ok: false, error: `策略状态为 ${d.status}，须先批准`, status: d.status };
  }

  const hash = sourceHash(d);
  const execPath = join(EXEC_DIR, `${date}-${account}.json`);
  const prev = readJSON(execPath);
  if (prev && prev.sourceHash === hash && prev.decisionStatus === d.status && !force && !dryRun) {
    log(`STRATEGY_LINK_SKIP date=${date} account=${account} reason=SAME_HASH hash=${hash}`);
    return { ok: true, skipped: true, reason: 'SAME_HASH', execution: prev };
  }

  const profile = getProfile(account, date);
  const plan = buildPlan(d, profile);
  const links = buildLinks(d, plan);
  const applied = links.filter((l) => l.status === 'applied').length;
  const manual = links.filter((l) => l.status === 'manual').length;

  const execution = {
    date,
    account,
    generatedAt: new Date().toISOString(),
    sourceHash: hash,
    decisionStatus: d.status,
    status: 'active',
    applied,
    manual,
    plan,
    links,
  };

  const runtime = {
    date,
    account,
    source: 'approved-strategy',
    appliedAt: execution.generatedAt,
    // 人工覆写（~/.toutiao-ops/queue-override.json）优先于当日策略：
    // 策略每天 07:00 重生成，用户放大的节奏不能被它冲掉。
    queue: applyOverride({
      gapMin: plan.publish.gapMin,
      gapMax: plan.publish.gapMax,
      idlePollMin: plan.publish.idlePollMin,
      slots: plan.publish.slots,
      perWindow: plan.publish.perWindow ?? 1,
      silent: plan.publish.silent,
    }),
    publish: plan.publish,
    topics: plan.topics,
    activity: plan.activity,
    interaction: plan.interaction,
    review: plan.review,
    account: plan.account,
  };

  let queue = null;
  if (!dryRun) {
    writeJSON(execPath, execution);
    writeJSON(join(TOPIC_DIR, account, `${date}.json`), {
      date, account, words: plan.topics.pool, selected: plan.topics.selected, template: plan.topics.template,
      activity: plan.activity,
    });
    writeJSON(RUNTIME_CONFIG, runtime);
    markLinked(date, links, account);
    log(`STRATEGY_LINKED date=${date} account=${account} hash=${hash} applied=${applied} manual=${manual} slots=${plan.publish.slots.join(',')} topics=${plan.topics.pool.length} activity=${plan.activity?.hashtag || 'none'}`);
    // 联动执行层：确保静默队列按新配置运行（变更重启 / 未跑拉起）
    try {
      queue = ensureQueue(runtime.appliedAt, account);
      log(`QUEUE_ENSURED action=${queue.action} pid=${queue.pid || (queue.pids || []).join(',')}`);
    } catch (e) {
      queue = { action: 'error', error: e.message };
      log(`QUEUE_ENSURED error=${e.message}`);
    }
  }

  return {
    ok: true,
    skipped: false,
    dryRun,
    date,
    account,
    hash,
    applied,
    manual,
    execution,
    queue,
    runtime: dryRun ? runtime : undefined,
    files: dryRun ? [] : [execPath, join(TOPIC_DIR, account, `${date}.json`), RUNTIME_CONFIG],
  };
}

export function getExecution(date = today(), account = 'default') {
  return readJSON(join(EXEC_DIR, `${date}-${account}.json`));
}

function queuePids() {
  try {
    return execFileSync('pgrep', ['-f', 'draft-queue\\.mjs'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).map(Number);
  } catch { return []; }
}

/** 确保静默队列按最新配置运行：配置变更时重启，未运行则拉起（detached，不随会话退出） */
export function ensureQueue(appliedAt, account = 'default') {
  const current = queuePids();
  const prev = readJSON(QUEUE_STATE);
  const fresh = prev && prev.appliedAt === appliedAt
    && current.length > 0 && prev.pids.every((p) => current.includes(p));
  if (fresh) return { action: 'already_running', pids: current };
  for (const p of current) { try { process.kill(p, 'SIGTERM'); } catch {} }
  const out = openSync('/tmp/tt-queue.out', 'a');
  const child = spawn(process.execPath, [join(__dirname, 'draft-queue.mjs')], {
    cwd: __dirname,
    detached: true,
    env: { HOME: homedir(), PATH: process.env.PATH, USER: process.env.USER || 'lixiaohong', TT_ACCOUNT: account },
    stdio: ['ignore', out, out],
  });
  child.unref();
  writeJSON(QUEUE_STATE, { pids: [child.pid], appliedAt });
  return { action: 'started', pid: child.pid };
}

/**
 * 策略被重新生成后，立即作废旧批准配置：
 *  - 把 execution-config.json 标记为 stale-regenerated，队列不再认它是"已批准策略"
 *  - 停掉按旧计划运行的队列进程
 *  - 清掉 queue-linked 的 appliedAt，确保下次批准时 ensureQueue 重新拉起
 * 用户重新批准新策略后 executeStrategy 会写新配置并重建队列，形成闭环。
 */
export function invalidateRuntime(reason = '策略重新生成') {
  const rt = readJSON(RUNTIME_CONFIG, null);
  let invalidated = false;
  if (rt && rt.source !== 'stale-regenerated') {
    const prev = { source: rt.source, date: rt.date, appliedAt: rt.appliedAt };
    rt.previousSource = prev.source;
    rt.source = 'stale-regenerated';
    rt.staleAt = new Date().toISOString();
    rt.staleReason = reason;
    writeJSON(RUNTIME_CONFIG, rt);
    invalidated = true;
    log(`RUNTIME_INVALIDATED reason=${reason} prevSource=${prev.source} prevDate=${prev.date}`);
  }
  const pids = queuePids();
  for (const p of pids) { try { process.kill(p, 'SIGTERM'); } catch {} }
  try {
    if (existsSync(QUEUE_STATE)) {
      writeJSON(QUEUE_STATE, { pids: [], appliedAt: null, invalidatedAt: new Date().toISOString(), reason });
    }
  } catch {}
  return { ok: true, invalidated, killed: pids.length, reason };
}

export function getRuntimeConfig() {
  const rt = readJSON(RUNTIME_CONFIG);
  if (!rt) return rt;
  // 读的时候就把人工覆写的节奏叠上去：面板看到的就是队列真正在用的
  return { ...rt, queue: applyOverride(rt.queue || {}), queueOverride: applyOverride({}) };
}
export function getExecutionLog(lines = 30) {
  try {
    return readFileSync(EXEC_LOG, 'utf8').trim().split('\n').filter(Boolean).slice(-lines).join('\n');
  } catch { return ''; }
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const argv = process.argv.slice(2);
  const arg = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? (argv[i + 1] ?? def) : def; };
  const result = executeStrategy({
    date: arg('--date', today()),
    account: arg('--account', 'default'),
    dryRun: argv.includes('--dry-run'),
    force: argv.includes('--force'),
  });
  console.log(JSON.stringify(result, null, 2));
}
