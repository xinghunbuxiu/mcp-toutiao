/**
 * 任务表：把「AI 建议」变成「可跟踪、可恢复、可回填的任务」。
 *
 * 为什么需要它：
 *   之前策略任务只是 decisions/*.json 里的一段文字，页面上写「联动: manual」，
 *   既不能勾选完成，也不会记录执行结果，进程一断就全丢。
 *
 * 设计要点：
 *   1. 独立存储 ~/.toutiao-ops/intelligence/tasks/<account>.json，不依赖当天策略文件；
 *   2. 每条任务有幂等 key，重复同步只更新不重复插入；
 *   3. status=running 且超过 3 分钟没动静 → 判定为「进程中断」，自动重置为 pending 并可重试；
 *      这是「中间断了重启后要重新执行」的落点，服务启动时和每次读取任务时都会跑一次；
 *   4. 自动任务带 action，可一键执行并回填 result；人工任务只能由用户勾选完成。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = join(homedir(), '.toutiao-ops', 'intelligence', 'tasks');
const STALE_MS = 3 * 60 * 1000;      // running 超过 3 分钟视为中断
const MAX_ATTEMPTS = 3;              // 同一任务最多重试 3 次，避免死循环
const KEEP_DAYS = 7;                 // 已完成/已归档的任务保留天数，超期清掉，避免列表越滚越长

const pathOf = (account) => join(DIR, `${account}.json`);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

/** 语义归一：去掉括号里的动态内容（当日热点候选、日期）、数字和标点，
 *  用来判断「两条任务是不是同一件事」。策略每天重生成，文案只差几个数字/热点词，
 *  不归一就会被当成新任务重复插入。 */
function normText(s = '') {
  return String(s)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[0-9０-９]+/g, '')
    .replace(/[：:，,。.、·\-—_|/／\s]+/g, '')
    .slice(0, 40);
}
function hash36(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
/** 每天都该做一遍的任务（复盘/互动/发布/热点），完成过也要在第二天重新变成待办；
 *  其余（定位、选题结构、配图规范）属于一次性动作，做完就不再冒出来。 */
const RECUR_RE = /复盘|日报|周报|互动|发布|时段|热点|数据/;

function load(account) {
  mkdirSync(DIR, { recursive: true });
  const p = pathOf(account);
  if (!existsSync(p)) return { account, updatedAt: new Date().toISOString(), tasks: [] };
  try {
    const v = JSON.parse(readFileSync(p, 'utf8'));
    if (!Array.isArray(v.tasks)) v.tasks = [];
    return v;
  } catch {
    return { account, updatedAt: new Date().toISOString(), tasks: [] };
  }
}

function save(db) {
  db.updatedAt = new Date().toISOString();
  mkdirSync(DIR, { recursive: true });
  writeFileSync(pathOf(db.account), JSON.stringify(db, null, 1));
  return db;
}

/**
 * 中断恢复：把卡在 running 的任务放回 pending。
 * 幂等，可反复调用。
 */
export function recover(account = 'default') {
  const db = load(account);
  const now = Date.now();
  const revived = [];
  for (const t of db.tasks) {
    if (t.status !== 'running') continue;
    const at = new Date(t.lastRunAt || t.updatedAt || 0).getTime();
    if (now - at < STALE_MS) continue;         // 还在跑，别动
    if (t.attempts >= MAX_ATTEMPTS) {
      t.status = 'failed';
      t.lastError = `连续 ${t.attempts} 次中断，已停止重试，请手动处理`;
    } else {
      t.status = 'pending';
      t.attempts = (t.attempts || 0) + 1;
      t.lastError = '进程中断，已自动重置为待执行';
      revived.push(t.id);
    }
    t.updatedAt = new Date().toISOString();
  }
  if (revived.length) save(db);
  return { revived, count: revived.length };
}

/**
 * 过期归档 + 历史清理。
 * 洞察/策略/系统三类都是「当天建议」：昨天没做完的，今天要么被重新建议
 * （同 key 会被 upsert 改到今天并保持 pending），要么就不该继续挂在待办里。
 * 以前只按 t.date === today 清理，而 insight 任务的 date 建了就不再更新，
 * 于是「12-10 的刷新快照」「12-10 的原创声明」能挂一星期——这就是任务列表看起来乱的主因。
 */
export function expire(account = 'default') {
  const db = load(account);
  const t0 = today();
  const cutoff = daysAgo(KEEP_DAYS);
  const MACHINE = ['insight', 'strategy', 'system'];
  let archived = 0;
  for (const t of db.tasks) {
    if (!MACHINE.includes(t.source)) continue;
    if (t.status === 'pending' && t.date && t.date < t0) {
      t.status = 'skipped';
      t.note = `已过期（${t.date} 未完成，自动归档）`;
      t.updatedAt = new Date().toISOString();
      archived++;
    }
  }
  const before = db.tasks.length;
  db.tasks = db.tasks.filter((t) => {
    if (!MACHINE.includes(t.source)) return true;
    if (t.status !== 'done' && t.status !== 'skipped') return true;
    return (t.date || '') >= cutoff;   // 历史只留 7 天，否则列表越滚越长
  });
  const removed = before - db.tasks.length;
  if (archived || removed) save(db);
  return { archived, removed };
}

/**
 * 同语义任务只留一条。
 * 策略每天重新生成，文案只差几个数字/热点词，旧实现用 strategy:<date>:<id> 做 key，
 * 于是「发布时间三档」这种建议会在待办里叠出好几条。这里按归一后的标题去重，
 * 保留优先级最高的状态（running > pending > failed > done），同状态取更新的那条。
 */
export function dedupe(account = 'default') {
  const db = load(account);
  const rank = { running: 0, pending: 1, failed: 2, done: 3, skipped: 4 };
  const best = new Map();
  for (const t of db.tasks) {
    if (t.source !== 'strategy' && t.source !== 'insight') continue;
    const k = `${t.source}:${normText(t.title)}`;
    const cur = best.get(k);
    if (!cur) { best.set(k, t); continue; }
    const a = rank[t.status] ?? 9, b = rank[cur.status] ?? 9;
    // 同状态取「更新建的那条」：新同步进来的用的是语义 key，留住它下次才不会重复插入
    if (a < b || (a === b && String(t.createdAt || '') > String(cur.createdAt || ''))) best.set(k, t);
  }
  const before = db.tasks.length;
  db.tasks = db.tasks.filter((t) => {
    if (t.source !== 'strategy' && t.source !== 'insight') return true;
    return best.get(`${t.source}:${normText(t.title)}`) === t;
  });
  const removed = before - db.tasks.length;
  if (removed) save(db);
  return { removed };
}

/** 新增/更新任务（按 key 幂等） */
export function upsertTasks(account, incoming = []) {
  const db = load(account);
  const byKey = new Map(db.tasks.map((t) => [t.key, t]));
  let added = 0, updated = 0;

  for (const inc of incoming) {
    if (!inc.key || !inc.title) continue;
    const cur = byKey.get(inc.key);
    const date = inc.date || today();
    if (cur) {
      // 已存在：只刷新描述类字段，绝不动执行状态
      const changed = cur.title !== inc.title || cur.why !== inc.why || cur.priority !== inc.priority;
      // 同一条待办每天还会被重新建议 → 日期跟着今天走，否则界面上会挂着一堆「12-10」的活。
      // skipped 是「当天没做完被自动归档」，只要今天又被建议出来就必须重新变成待办，
      // 否则归档一次就再也回不来了。
      const reopen = cur.status === 'skipped'
        || (Boolean(inc.reopen) && cur.status === 'done' && cur.date !== date);
      Object.assign(cur, {
        title: inc.title, why: inc.why, how: inc.how,
        priority: inc.priority || cur.priority, group: inc.group || cur.group,
        effort: inc.effort || cur.effort,
        // 能力映射跟着来源走：来源说它是手动，就不能留着旧的 action，否则会被误当成可自动执行
        action: inc.action ?? null,
        source: inc.source || cur.source,
        updatedAt: new Date().toISOString(),
      });
      if (cur.status === 'pending' || reopen) {
        cur.date = date;
        if (reopen) {
          cur.status = 'pending';
          cur.doneAt = null;
          cur.result = null;
          cur.attempts = 0;
          cur.lastError = null;
        }
      }
      if (changed || reopen) updated++;
    } else {
      // 用「最大编号 + 1」而不是「数组长度 + 1」：删过任务之后长度会回落，会造出重复 id
      const maxNo = db.tasks.reduce((m, x) => Math.max(m, Number(String(x.id).replace(/^T/, '')) || 0), 0);
      const t = {
        id: `T${String(maxNo + 1).padStart(3, '0')}`,
        key: inc.key,
        title: inc.title,
        why: inc.why || '',
        how: inc.how || '',
        group: inc.group || '运营',
        priority: inc.priority || 'medium',
        effort: inc.effort || 'manual',   // auto = 系统可执行；manual = 只能人做
        action: inc.action || null,
        source: inc.source || 'insight',
        date: inc.date || today(),
        status: 'pending',
        attempts: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastError: null,
        lastRunAt: null,
        doneAt: null,
        result: null,
        note: '',
      };
      db.tasks.push(t);
      byKey.set(t.key, t);
      added++;
    }
  }
  save(db);
  return { added, updated, total: db.tasks.length };
}

/**
 * 数据自愈：有 action 的任务一定是系统能代劳的。
 * 旧数据里存在「action=filterActivity 但 effort=manual」，面板不给执行按钮、
 * 后台续跑也按 auto 过滤，这条任务就永远躺在待办里——看起来像「任务一个都没做」。
 */
export function normalize(account = 'default') {
  const db = load(account);
  let fixed = 0;
  for (const t of db.tasks) {
    if (t.action && t.effort !== 'auto') {
      t.effort = 'auto';
      t.updatedAt = new Date().toISOString();
      fixed++;
    }
  }
  if (fixed) save(db);
  return fixed;
}

/** 本地任务列表（含统计） */
export function listTasks(account = 'default', opts = {}) {
  recover(account);
  normalize(account);
  expire(account);
  const db = load(account);
  let tasks = db.tasks;
  if (opts.status && opts.status !== 'all') tasks = tasks.filter((t) => t.status === opts.status);
  if (opts.date) tasks = tasks.filter((t) => t.date === opts.date);

  const stat = {
    total: db.tasks.length,
    pending: db.tasks.filter((t) => t.status === 'pending').length,
    running: db.tasks.filter((t) => t.status === 'running').length,
    done: db.tasks.filter((t) => t.status === 'done').length,
    failed: db.tasks.filter((t) => t.status === 'failed').length,
    skipped: db.tasks.filter((t) => t.status === 'skipped').length,
    dropped: db.tasks.filter((t) => t.status === 'dropped').length,
    auto: db.tasks.filter((t) => t.effort === 'auto').length,
    manual: db.tasks.filter((t) => t.effort === 'manual').length,
    today: db.tasks.filter((t) => t.date === today()).length,
  };
  // 待办优先：pending → running → failed → done → skipped → dropped（作废的排最后，但仍可见）
  const order = { pending: 0, running: 1, failed: 2, done: 3, skipped: 4, dropped: 5 };
  const pOrder = { high: 0, medium: 1, low: 2 };
  tasks = tasks.slice().sort((a, b) => {
    const d = (order[a.status] ?? 9) - (order[b.status] ?? 9);
    if (d) return d;
    const dt = String(b.date || '').localeCompare(String(a.date || ''));
    if (dt) return dt;
    const p = (pOrder[a.priority] ?? 3) - (pOrder[b.priority] ?? 3);
    if (p) return p;
    return String(a.id).localeCompare(String(b.id));
  });
  return { ok: true, account, updatedAt: db.updatedAt, stat, tasks };
}

/** 改状态（勾选完成 / 跳过 / 重置 / 记录备注） */
export function updateTask(account, id, patch = {}) {
  const db = load(account);
  const t = db.tasks.find((x) => x.id === id || x.key === id);
  if (!t) return { ok: false, error: `任务 ${id} 不存在` };
  const now = new Date().toISOString();

  if (patch.status) {
    t.status = patch.status;
    if (patch.status === 'done') { t.doneAt = now; t.lastError = null; }
    if (patch.status === 'pending') { t.doneAt = null; t.lastError = null; t.result = null; t.attempts = 0; t.dropReason = null; t.droppedAt = null; }
  }
  if (patch.note !== undefined) t.note = patch.note;
  if (patch.action !== undefined) t.action = patch.action;
  if (patch.effort !== undefined) t.effort = patch.effort;
  if (patch.result !== undefined) t.result = patch.result;
  if (patch.lastError !== undefined) t.lastError = patch.lastError;
  // 人工改内容：任务来自 AI 建议，文案常常又长又绕，允许用户自己改短、改准。
  // 改标题时同时换掉 key 不合适（key 用来跟策略去重），所以只动展示字段。
  if (patch.title !== undefined && String(patch.title).trim()) t.title = String(patch.title).trim().slice(0, 120);
  if (patch.why !== undefined) t.why = String(patch.why).slice(0, 300);
  if (patch.how !== undefined) t.how = String(patch.how).slice(0, 300);
  if (patch.group !== undefined && String(patch.group).trim()) t.group = String(patch.group).trim().slice(0, 20);
  if (patch.priority !== undefined && ['high', 'medium', 'low'].includes(patch.priority)) t.priority = patch.priority;
  if (patch.date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(patch.date)) t.date = patch.date;
  t.updatedAt = now;
  save(db);
  return { ok: true, task: t };
}

/** 标记开始执行（供自动任务使用） */
export function markRunning(account, id) {
  return updateTask(account, id, { status: 'running', lastRunAt: new Date().toISOString(), lastError: null });
}

/** 标记执行完成并回填结果 */
export function markDone(account, id, result) {
  const db = load(account);
  const t = db.tasks.find((x) => x.id === id || x.key === id);
  if (!t) return { ok: false, error: '任务不存在' };
  const now = new Date().toISOString();
  t.status = 'done';
  t.doneAt = now;
  t.updatedAt = now;
  t.lastError = null;
  t.result = typeof result === 'object' ? JSON.stringify(result).slice(0, 600) : String(result ?? '').slice(0, 600);
  save(db);
  return { ok: true, task: t };
}

/** 标记失败（可重试则回到 pending） */
/** 删除任务（按 id 或 key） */
export function deleteTask(account, idOrKey) {
  const db = load(account);
  const before = db.tasks.length;
  db.tasks = db.tasks.filter((x) => x.id !== idOrKey && x.key !== idOrKey);
  if (db.tasks.length === before) return { ok: false, error: '任务不存在' };
  save(db);
  return { ok: true, removed: before - db.tasks.length, total: db.tasks.length };
}

export function markFailed(account, id, error) {
  const db = load(account);
  const t = db.tasks.find((x) => x.id === id || x.key === id);
  if (!t) return { ok: false, error: '任务不存在' };
  const now = new Date().toISOString();
  t.attempts = (t.attempts || 0) + 1;
  t.lastError = String(error || '').slice(0, 300);
  t.updatedAt = now;
  t.status = t.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  save(db);
  return { ok: true, task: t };
}

/** 从分析引擎的动作 + 当日策略，同步进任务表 */
export function syncFrom(account, { insight, decision }) {
  const incoming = [];
  const date = today();

  const ACTION_OF = { 'A-SPAM': 'filterSpam', 'A-ACT': 'filterActivity' };

  for (const a of insight?.actions || []) {
    // 有 action 就是系统能代劳的：effort 必须跟着 action 走。
    // 以前直接照抄洞察给的 effort，会出现「action=filterActivity 但 effort=manual」的任务——
    // 面板不给「执行」按钮，后台续跑也按 effort==='auto' 过滤，于是这条永远没人做。
    const action = ACTION_OF[a.id] || null;
    incoming.push({
      key: `insight:${a.id}`,
      title: a.title, why: a.why, how: a.how,
      group: a.group || '洞察', priority: a.priority,
      effort: action ? 'auto' : (a.effort || 'manual'),
      action,
      source: 'insight', date,
    });
  }

  // 系统任务：每天一条，真的能跑（刷新数据 = 把所有接口重拉一遍）
  if (insight) {
    incoming.push({
      key: `sys:refresh:${date}`,
      // 标题里的日期必须是这条任务自己的日期。以前用 insight.date，快照是昨天的就会写成
      // 「刷新数据快照（2026-12-10）」，而 key 是 12-11，看着像数据错乱。
      title: `刷新数据快照（${date}）`,
      why: '工作台所有结论都基于这份快照；不刷新就是拿旧数据做决策。',
      how: '并行拉取作品/评论/活动/草稿/趋势/粉丝，约 5~30 秒。',
      group: '系统', priority: 'high', effort: 'auto', action: 'refreshSnapshot',
      source: 'system', date,
    });
  }

  // 策略任务：全部纳入，但按 auto/manual 区分能否自动执行
  if (decision?.status === 'approved' || decision?.status === 'executed') {
    // 以前是按「策略任务 id」写死映射（T009/T011/T016），一旦策略重新生成、id 顺序变了，
    // 就会把「每周复盘」错标成可自动执行并被假完成。改成按任务文本语义匹配，id 怎么变都不错。
    const AUTO_RULES = [
      { re: /发布时间|发布时段|定时发布|三档/, action: 'applyPublishSlots' },
      { re: /集中互动|互动时段|定时互动/, action: 'applyInteraction' },
    ];
    const autoOf = (text = '') => AUTO_RULES.find((r) => r.re.test(text))?.action || null;
    // 与洞察动作语义重复的策略任务不再单列，否则任务表里会出现两条一样的待办
    const DUP_RULES = [
      { re: /开通.*收益|打通变现|创作收益|中视频|原创声明/, withKey: 'insight:A-MONEY' },
      { re: /微头条降|主力产能放视频|微头条.*引流/, withKey: 'insight:A-WTT' },
      { re: /评论.*刷评|刷评|营销号/, withKey: 'insight:A-SPAM' },
      { re: /参与官方活动|带话题.*投稿/, withKey: 'insight:A-ACT' },
    ];
    const existingKeys = new Set(incoming.map((x) => x.key));
    // 同一件事策略会从「direction」和「positioning」两个章节各写一遍
    // （「维持并强化主账号的垂类定位」+「确定账号定位：主领域+固定人设」），
    // 全收进来待办就成了一屏流水账。按主题族只留第一次出现的那条。
    const FAMILIES = [{ name: '定位', re: /(账号|垂类)定位/ }];
    const claimed = new Set();

    for (const sec of ['direction', 'positioning', 'content', 'publish', 'interaction', 'review']) {
      for (const t of decision[sec]?.tasks || []) {
        const dup = DUP_RULES.find((r) => r.re.test(t.action || '') && existingKeys.has(r.withKey));
        if (dup) continue; // 已有更具体的洞察任务，跳过
        const fam = FAMILIES.find((f) => f.re.test(t.action || ''));
        if (fam) {
          if (claimed.has(fam.name)) continue;
          claimed.add(fam.name);
        }
        const act = autoOf(t.action);
        incoming.push({
          // key 用「章节 + 语义」而不是「日期 + 策略内 id」：策略每天重生成，
          // 日期一换 key 就换，同一条建议会在待办里叠出好几份。
          key: `strategy:${sec}:${hash36(normText(t.action))}`,
          title: t.action,
          why: t.reason || '',
          how: act ? '由系统写进执行配置' : '需要你手动完成',
          group: { direction: '方向', positioning: '定位', content: '内容', publish: '发布', interaction: '互动', review: '复盘' }[sec],
          priority: t.priority,
          effort: act ? 'auto' : 'manual',
          action: act,
          source: 'strategy', date,
          // 复盘/互动/发布这类每天都要做，昨天勾完了今天还得重新出现
          reopen: RECUR_RE.test(t.action || ''),
        });
      }
    }
  }

  const r = upsertTasks(account, incoming);

  // 洞察任务跟着诊断走：诊断里已经不再提的动作（比如收益正常后「查开通状态」消失），
  // 对应的旧任务要清掉，否则待办里永远挂着一条「2529 万播放只赚 14 元」的过期结论。
  // 不再限制 t.date === today：insight 的 key 是稳定的、date 会被 upsert 刷成今天，
  // 老逻辑按日期过滤等于永远清不掉。
  const keep = new Set(incoming.filter((x) => x.source === 'insight').map((x) => x.key));
  const db = load(account);
  const stale = db.tasks.filter(
    (t) => t.source === 'insight' && t.status === 'pending' && !keep.has(t.key)
  );
  // 策略被重建（旧的那份结论是错的）时，旧策略派生的待办也一起作废，否则待办里会留着
  // 「2529 万播放只赚 14 元」这种基于假数据的结论。已完成的保留，作为历史。
  // 策略被撤下（重建/退回草稿）时，旧策略派生的待办不再自动执行；但它们是你还没做完的事，
  // 不能整批丢掉。只有「新策略确实给出了任务集合，而旧任务不在其中」才作废成 dropped。
  // 策略整体缺失/未批准时一律保留 pending —— 之前这里把所有 pending 的 strategy 任务
  // 直接删掉，表现为待办凭空消失。
  const approved = decision?.status === 'approved' || decision?.status === 'executed';
  if (!approved) {
    const keepStrategy = new Set(incoming.filter((x) => x.source === 'strategy').map((x) => x.key));
    if (keepStrategy.size) {
      stale.push(...db.tasks.filter((t) => t.source === 'strategy' && t.status === 'pending' && !keepStrategy.has(t.key)));
    }
  }
  if (stale.length) {
    // 以前这里是 db.tasks.filter(...) 直接删掉：任务凭空消失，用户会以为「没做完就被丢了」。
    // 改成 dropped + 原因，历史可查、也能在面板里手动恢复成待办。
    const at = new Date().toISOString();
    for (const t of stale) {
      t.status = 'dropped';
      t.dropReason = t.source === 'strategy' ? '策略已重建，旧策略派生的待办作废' : '诊断已不再提及该动作';
      t.droppedAt = at;
    }
    save(db);
    r.pruned = stale.map((t) => t.id);
  }

  // 先并掉历史遗留的重复项，再把昨天没做完的待办归档，最后才回统计
  r.deduped = dedupe(account).removed;
  const ex = expire(account);
  r.archived = ex.archived;
  r.trimmed = ex.removed;
  return r;
}

export { today as taskToday, MAX_ATTEMPTS };
