/**
 * AI 策略引擎：读取账号画像 + 平台热点 → 生成当日运营策略建议（待用户审核）
 *
 * 这是"AI worker 主导、用户只做审核"的核心：
 *   AI 给出方向调整、定位、选题（是否追热点）、发几条、什么时间发、
 *   何时互动、何时复盘，每条都带理由；用户在工作台逐条审核。
 *
 * 用法：
 *   node strategy-engine.mjs                 # 基于今日画像生成策略
 *   node strategy-engine.mjs --account name  # 指定账号
 *   node strategy-engine.mjs --force         # 覆盖已有策略
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getRegistry, getProfile, getDecision, saveDecision, today,
} from './lib/intelligence.mjs';
import { logSession } from './lib/session.mjs';
import { analyze as analyzeAccount } from './lib/insights.mjs';
import { invalidateRuntime } from './strategy-executor.mjs';
import { getActivities } from './lib/direct-api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const has = (f) => argv.includes(f);

let idSeq = 0;
const tid = () => `T${String(++idSeq).padStart(3, '0')}`;

/** 取平台热点（失败则为空，策略会标注"未取到热点"）。热点仍走老 CLI（直连层无对应 HTTP 接口），但超时收紧到 30s */
function fetchHotspots() {
  try {
    const out = execFileSync(process.execPath, [
      path.join(__dirname, 'node_modules/@openclaw-cn/toutiao-ops/index.js'),
      'inspiration', '--type', 'hotspot', '--headless',
    ], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
    const m = out.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch { return null; }
}

/** 取今日官方活动推荐：优先 HTTP 直连（毫秒级），失败才降级老 CLI */
async function fetchActivity(account = 'default') {
  try {
    const r = await getActivities(account);
    if (r.ok && Array.isArray(r.activities)) {
      const wan = (v) => {
        const s = String(v || '');
        const n = parseFloat(s);
        if (!Number.isFinite(n)) return 0;
        return /万|w/i.test(s) ? n : (n > 10000 ? n / 1e4 : n);
      };
      const isArticle = (a) => {
        const t = `${a.title || ''}${a.desc || ''}`;
        return !/视频|拍摄|剪辑|vlog/i.test(t);
      };
      const scored = r.activities
        .filter((a) => a.joined === false && /进行中/.test(a.status || '') && isArticle(a))
        .map((a) => ({ a, score: wan(a.bonus) * 2 - wan(a.participants) * 0.3 }))
        .sort((x, y) => y.score - x.score);
      const best = scored[0]?.a;
      if (best) {
        return {
          title: best.title, desc: best.desc, bonus: best.bonus,
          participants: best.participants, hashtag: best.hashtag || null,
          suggestedType: 'weitoutiao', tip: best.tip || '',
        };
      }
    }
  } catch {}
  // 直连失败降级老 CLI
  try {
    const out = execFileSync(process.execPath, [
      path.join(__dirname, 'activity-tools.mjs'), '--list', '--pick',
    ], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, TT_ACCOUNT: account || 'default' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const m = out.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const data = JSON.parse(m[0]);
    return data.ok ? data.pick || null : null;
  } catch { return null; }
}

/** 从热点数据里抽取可用的选题词 */
function extractHotWords(hot) {
  const words = [];
  try {
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      for (const [k, v] of Object.entries(o)) {
        if (typeof v === 'string' && /title|word|keyword|hot|name|desc/i.test(k) && v.length > 2 && v.length < 60) words.push(v);
        else if (typeof v === 'object') walk(v);
      }
    };
    walk(hot);
  } catch {}
  return [...new Set(words)].slice(0, 12);
}

/** 定位是否已是明确赛道（而非占位文案） */
function posTextValid(p) {
  const s = String(p || '');
  return !!s && !/^待定位|^沿用现有定位|^待确定/.test(s);
}
/** 从定位文案里取出赛道短名：括号前的主名称 */
function nicheLabel(p) {
  const s = String(p || '').split(/[（(]/)[0].trim();
  return s || '既定赛道';
}

/** 生成策略：五类建议 + 理由 + 审核状态 */
function buildStrategy(profile, hotWords, activity, ins) {
  const name = profile.account;
  const d = profile.diagnosis || {};
  const m = d.metrics || {};
  const fans = m.fans || 0;
  const income = m.incomeYesterday || 0;
  const findings = d.findings || [];
  const stage = fans < 1000 ? '冷启动' : fans < 10000 ? '成长期' : '成熟期';
  const hotAvailable = hotWords.length > 0;

  // 数据事实优先：有快照就用真实结构，别再拿 DOM 采的老指标做判断
  const real = ins
    ? {
      rpm: ins.monetization.rpm,
      incomeTotal: ins.monetization.totalIncome,
      totalRead: ins.monetization.totalRead,
      video: ins.structure.find((s) => s.key === 'video') || { realShare: 0, realReads: 0, count: null },
      wei: ins.structure.find((s) => s.key === 'weitoutiao') || { realShare: 0, count: 0 },
      art: ins.structure.find((s) => s.key === 'article') || { realShare: 0, count: 0 },
      topTheme: (ins.ideas?.ideas || [])[0],
      ctr: ins.headline.ctr,
      fans: ins.headline?.fansTotal ?? ins.account?.totalFans ?? fans,
      reach: ins.audience?.reach ?? null,
      incomeYesterday: ins.headline.incomeYesterday,
      // 变现看「创作权益」这个权威口径，不再拿 RPM/播放量反推（旧阈值拿 2529 万错误播放定的，永不触发）
      closedRights: (ins.benefits?.moneyRights || []).filter((r) => !r.opened),
      benefitsOpened: ins.benefits?.activated ?? null,
      benefitsTotal: ins.benefits?.total ?? null,
    }
    : null;
  const ctr = real ? real.ctr : m.ctr;

  // 门槛内未开通的收益权益才算"该开没开"；粉丝未达门槛的不算（如头条抽奖需 1 万粉）
  const actionableRights = real
    ? real.closedRights.filter((r) => (r.fansThreshold || 0) <= real.fans)
    : [];

  // ── 方向调整 ──
  const direction = { tasks: [] };

  // 变现权限：只在"已达门槛却没开通"时才提示，避免设一个永不触发的假门槛
  if (actionableRights.length) {
    direction.tasks.push({
      id: tid(),
      action: `先打通变现：开通 ${actionableRights.map((r) => r.name).join('、')}（已达粉丝门槛却未开通）`,
      reason: `收益权益是变现前提，零成本先开；当前站内阅读 ${real.totalRead}，内容收益 ¥${real.contentIncome ?? real.incomeTotal}`,
      priority: 'high',
    });
  }

  // 赛道是否明确：画像定位不再是「待定位/沿用现有」这类占位文案，才算定好赛道
  const nicheLocked = posTextValid(d.positioning);
  const nicheName = nicheLocked ? nicheLabel(d.positioning) : '';

  direction.tasks.push({
    id: tid(),
    action: nicheLocked
      ? `锁定赛道「${nicheName}」连续 2 周不偏移；今天起停发历史人文/老行当等跨领域题材`
      : `维持并强化「${profile.label || name}」的垂类定位，聚焦单一领域输出`,
    reason: nicheLocked
      ? '账号标签混乱是展现量上不去的第一原因；垂直深耕能让系统精准推人，完读率与收藏率同步提升'
      : `阶段判断：${stage}；${ins?.findings?.[0]?.title || findings[0] || '需先建立清晰标签'}`,
    priority: 'high',
  });

  // 体裁策略：赛道锁定后走「深度图文为收益基本盘」，不再按历史视频占比倒向视频
  if (nicheLocked) {
    direction.tasks.push({
      id: tid(),
      action: '体裁改为「深度图文为主、微头条引流」：历史视频虽有高占比，但当前是搬运/零播放，撑不起收益',
      reason: '2026 算法奖励完读与深度，搬运视频标签杂乱且无收益；1000 字以上原创图文是收益基本盘与长尾来源',
      priority: 'high',
    });
  } else if (real && (real.video.realShare ?? 0) > 80) {
    direction.tasks.push({
      id: tid(),
      action: `主力产能放视频（站内 ${(real.video.realShare ?? 0).toFixed(1)}% 的阅读来自视频）；微头条降为每天最多 1 条引流`,
      reason: `微头条 ${real.wei.count} 条站内合计只有 ${real.wei.realReads ?? 0} 次阅读，同等精力放在视频上产出差 3 个数量级`,
      priority: 'high',
    });
  } else if (stage === '冷启动') {
    direction.tasks.push({
      id: tid(), action: '把内容主轴从搬运视频转向原创图文/微头条，原创占比目标 ≥ 60%',
      reason: '冷启动期平台更看重原创度；搬运内容难以沉淀账号标签，长期收益低',
      priority: 'high',
    });
  }

  if (ctr != null && ctr < 3) {
    direction.tasks.push({
      id: tid(), action: '优化标题与封面：加具体数字/悬念/人群指向，发布前做 A/B 备选',
      reason: `展现→阅读转化仅 ${ctr}%，曝光未被有效承接`,
      priority: 'high',
    });
  }

  // ── 定位 ──
  const positioning = { tasks: [] };
  const posText = d.positioning || '待定位';
  positioning.tasks.push({
    id: tid(),
    action: posText.startsWith('待定位') ? '确定账号定位：选 1 个主领域 + 1 个固定人设视角，连续 2 周不偏移' : `沿用定位：${posText}`,
    reason: '算法依赖稳定标签识别账号，频繁换赛道会打断推荐',
    priority: 'medium',
  });

  // ── 内容选题（是否追热点）──
  const content = { tasks: [], hotWords };
  const chase = hotAvailable && stage !== '成熟期';

  // 赛道锁定后：选题服从垂直赛道，历史热门题材只作叙事结构参考，不得跨领域
  if (nicheLocked) {
    content.tasks.push({
      id: tid(),
      action: `今日选题限定在「${nicheName}」：从日常可验证的养生方法/饮食起居误区/慢病调理常识中选 1 个具体痛点，开篇用「冲突+数字+承诺」三段式`,
      reason: `面向 50 岁以上主力读者，健康养生是高单价赛道（千次阅读约 15–32 元）且收藏率高；跨领域题材会把账号标签带偏`,
      priority: 'high',
    });
    content.tasks.push({
      id: tid(),
      action: '合规红线：不写无资质的疾病诊断/用药剂量/替代就医等医疗内容；涉及病症一律引导正规就医，只做常识科普',
      reason: '健康类是无资质高危领域，一旦违规限流，前面积累的标签和权重全部作废',
      priority: 'high',
    });
    if (real?.topTheme) {
      content.tasks.push({
        id: tid(),
        action: `历史题材「${real.topTheme.theme}」仅可借用其叙事节奏（${real.topTheme.formats?.[0] || '提问+案例+结论'}），不得作为选题本身`,
        reason: `该题材虽跑出 ${real.topTheme.evidence}，但属已停发的历史人文赛道；借用结构保住完读率，题材必须回到 ${nicheName}`,
        priority: 'medium',
      });
    }
  } else if (real?.topTheme) {
    // 未锁定赛道时，仍按已验证题材产出
    content.tasks.push({
      id: tid(),
      action: `今日选题从「${real.topTheme.theme}」出：${real.topTheme.formats?.[0] || '沿用该题材的叙事结构'}`,
      reason: `该题材已跑出 ${real.topTheme.evidence}，是你账号验证过的方向；换赛道从零开始试错成本更高`,
      priority: 'high',
    });
  }

  content.tasks.push({
    id: tid(),
    action: chase
      ? (nicheLocked
        ? `追热点仅限与「${nicheName}」相关的词（候选：${hotWords.slice(0, 5).join('、')}），无相关词则不追`
        : `追热点：从平台热点中选 1–2 个与定位相关的词切入（候选：${hotWords.slice(0, 5).join('、')}），用本账号视角二次创作，不直接搬运`)
      : (hotAvailable
        ? '当日热点与定位匹配度低，建议不追；按既定垂类正常产出'
        : '未取到平台热点，按既定垂类正常产出，不强行追热点'),
    reason: chase
      ? '冷启动/成长期借热点可放大曝光，但必须结合自身定位，否则打断标签'
      : '硬追不匹配的热点会稀释账号标签，得不偿失',
    priority: chase && !nicheLocked ? 'medium' : 'low',
  });
  content.tasks.push({
    id: tid(), action: '选题结构：痛点提问 + 具体案例 + 明确结论，文末留一个互动问题',
    reason: '提升完读率与评论量，评论权重直接影响后续推荐', priority: 'medium',
  });
  content.tasks.push({
    id: tid(),
    action: activity
      ? `参与官方活动：${activity.hashtag}（${activity.title}，奖金 ${activity.bonus}），今日 1 条微头条带该话题投稿`
      : '官方活动：今日无匹配图文活动，不强行参与',
    reason: activity
      ? `官方活动有现金激励（${activity.bonus}，${activity.participants}参与），带活动话题发内容即算投稿，边际成本几乎为零`
      : '没有与定位匹配的当期活动，硬蹭会稀释账号标签',
    priority: activity ? 'high' : 'low',
  });

  // ── 发布节奏 ──
  const publish = { tasks: [] };
  // 2026 算法：日更 3 篇以上且完读率 <30% 的账号单篇收益腰斩。
  // 赛道锁定后改「控量提质」：1 篇深度图文（收益基本盘）+ 1–2 条微头条（引流测题）。
  const count = nicheLocked ? 2 : (stage === '冷启动' ? 3 : stage === '成长期' ? 4 : 3);
  const videoFirst = !nicheLocked && real && (real.video.realShare ?? 0) > 80;
  const mix = videoFirst
    ? { video: 2, weitoutiao: 1 }
    : nicheLocked
      ? { weitoutiao: 1, other: 1 }
      : { weitoutiao: Math.ceil(count * 0.7), other: Math.floor(count * 0.3) };
  publish.tasks.push({
    id: tid(),
    action: nicheLocked
      ? '今日发 2 条：1 篇 1000 字以上深度图文（勾原创+头条首发，晚 19:00 发）+ 1 条微头条（12:30 发，做观点预告引流）'
      : videoFirst
        ? `今日发 ${count} 条：视频 ${mix.video} 条 + 微头条 ${mix.weitoutiao} 条（微头条只做引流，写视频配套文案）`
        : `今日发布 ${count} 条：微头条 ${mix.weitoutiao} 条 + 图文/视频 ${mix.other} 条`,
    reason: nicheLocked
      ? '2026 年平台扶持能留住读者的深度长文；日更多条低完读内容会被判低质并压低单篇收益，深度图文是收益基本盘'
      : videoFirst
        ? `视频贡献站内 ${(real.video.realShare ?? 0).toFixed(1)}% 的阅读，产能应该跟着这个结构走`
        : `${stage}账号建议日更 ${count} 条，超过易触发质量降权，低于则断档`,
    priority: 'high',
  });
  publish.tasks.push({
    id: tid(),
    action: nicheLocked
      ? '发布时段：图文 19:00（提前 15 分钟发，留出审核冷启动），微头条 12:30；同主题间隔 >48 小时避免判重复'
      : '发布时间：07:30 / 10:30 / 12:30 / 17:00 / 20:00 / 22:00 六档（通勤、上午、午休、下班、晚间、睡前高峰），每档 2 条、间隔 ≥ 3 分钟静默队列',
    reason: nicheLocked
      ? '午休刷微头条、晚间读长文完读率最高；以自己粉丝活跃时段为准，避开凌晨与早 7 点前'
      : '匹配头条用户活跃高峰；草稿积压时靠多档位摊平产能，静默间隔降低批量操作风控风险', priority: 'high',
  });
  publish.tasks.push({
    id: tid(), action: '每条配图 1–3 张 + 1 个精准话题标签，不加无关话题',
    reason: '配图与话题提升点击率与分发精度', priority: 'medium',
  });

  // ── 互动 ──
  const interaction = { tasks: [] };
  interaction.tasks.push({
    id: tid(), action: '20:00 集中互动：回复真实粉丝评论并点赞，跳过营销号与刷评',
    reason: '发布后 1–2 小时是互动黄金窗，评论权重高；过滤刷评避免无效动作', priority: 'high',
  });
  interaction.tasks.push({
    id: tid(), action: '每条新内容发布后 30 分钟内，人工补一条置顶引导评论',
    reason: '首评引导能带动跟评氛围', priority: 'low',
  });

  // ── 复盘 ──
  const review = { tasks: [] };
  review.tasks.push({
    id: tid(), action: '21:30 数据复盘：对比展现、阅读、涨粉、收益，标记最优内容',
    reason: '形成"发布→数据→调整"闭环，次日策略依据当日复盘', priority: 'high',
  });
  review.tasks.push({
    id: tid(), action: '每周日汇总 7 天画像，检查定位是否漂移、收益趋势是否向上',
    reason: '周维度看趋势比单日更可靠', priority: 'medium',
  });

  const total = direction.tasks.length + positioning.tasks.length + content.tasks.length
    + publish.tasks.length + interaction.tasks.length + review.tasks.length;

  // 摘要与上面的变现判断必须同口径：权益已开齐就不说"变现未打通"，瓶颈是量小
  const monetizeText = actionableRights.length
    ? `收益权益有 ${actionableRights.length} 项达门槛未开通（${actionableRights.map((r) => r.name).join('、')}），先开权限`
    : (real?.benefitsTotal
      ? `收益权益已开 ${real.benefitsOpened}/${real.benefitsTotal}，变现正常、瓶颈是阅读量仅 ${(real.totalRead / 1e4).toFixed(1)} 万`
      : '变现状态待确认');
  const core = nicheLocked
    ? `${monetizeText}；锁定「${nicheName}」垂直赛道、停发跨领域题材；` +
      `控量提质：每天 1 篇深度图文 + 1 条微头条，重完读率与收藏`
    : real
      ? `${monetizeText}；` +
        `视频占站内 ${(real.video.realShare ?? 0).toFixed(0)}% 阅读，主力转视频；` +
        `选题走「${real.topTheme?.theme || '已验证题材'}」`
      : `${stage}阶段，${chase ? '可追热点' : '不追热点'}，日更 ${count} 条`;

  return {
    date: today(),
    account: name,
    stage,
    status: 'pending',
    generatedBy: 'ai-strategy-engine',
    dataSource: ins ? `snapshot ${ins.date}` : 'profile-only',
    summary: `基于 ${ins?.date || profile.date} 数据生成 ${total} 条建议。核心：${core}。`,
    activity: activity || null,
    direction, positioning, content, publish, interaction, review,
  };
}

async function main() {
  const reg = getRegistry();
  const name = arg('--account', 'default');
  const profile = getProfile(name);
  if (!profile) {
    console.log(JSON.stringify({ ok: false, error: `未找到 ${name} 的画像，请先运行 account-profile.mjs` }));
    process.exit(0);
  }
  const existing = getDecision(today(), name);
  if (existing && existing.status !== 'rejected' && !has('--force')) {
    console.log(JSON.stringify({ ok: true, skipped: true, reason: '今日策略已存在且未拒绝', decision: existing }));
    process.exit(0);
  }

  logSession('STRATEGY_START', `account=${name} profile=${profile.date}`);
  // 先吃最新快照：策略必须和数据一致，不能拿旧认知出建议
  let ins = null;
  try { ins = analyzeAccount(name); } catch (e) { logSession('STRATEGY_INSIGHT_FAIL', e.message.slice(0, 120)); }
  const hot = fetchHotspots();
  const hotWords = extractHotWords(hot);
  const activity = await fetchActivity(name);
  const decision = buildStrategy(profile, hotWords, activity, ins);
  decision.account = name;
  saveDecision(decision);
  // 策略重生成后旧批准配置立即失效：避免队列继续按上一版选题/时段跑
  let invalidated = null;
  try {
    invalidated = invalidateRuntime(`策略重新生成 ${today()} ${name}`);
    logSession('RUNTIME_INVALIDATED', `account=${name} killed=${invalidated.killed}`);
  } catch (e) {
    logSession('RUNTIME_INVALIDATE_FAIL', e.message.slice(0, 120));
  }
  logSession('STRATEGY_DONE', `account=${name} tasks=${decision.summary.match(/\d+ 条/)?.[0] || '?'} status=pending activity=${activity?.hashtag || 'none'}`);
  console.log(JSON.stringify({ ok: true, decision, invalidated }, null, 1));
  process.exit(0);
}

try { await main(); } catch (e) { logSession('STRATEGY_FATAL', e.message.slice(0, 160)); console.log(JSON.stringify({ ok: false, error: e.message })); process.exit(0); }
