/**
 * 智能运营数据层：多账号注册表 / 每日画像 / AI 策略建议 / 复盘记录
 *
 * 目录结构（全部本地，数据不出机器）：
 *   ~/.toutiao-ops/intelligence/
 *     registry.json                  账号注册表（含定位、目标、发布偏好）
 *     accounts/<name>/
 *       profile-latest.json          最近一次巡检画像
 *       profile-YYYY-MM-DD.json      每日画像快照
 *     decisions/
 *       YYYY-MM-DD.json              当日策略建议（含审核状态）
 *
 * 审核状态流：pending → approved / rejected → executed（执行后回填）
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export const INTEL_DIR = join(homedir(), '.toutiao-ops', 'intelligence');
export const REGISTRY_PATH = join(INTEL_DIR, 'registry.json');
const ACCOUNTS_DIR = join(INTEL_DIR, 'accounts');
const DECISIONS_DIR = join(INTEL_DIR, 'decisions');

function ensure() {
  mkdirSync(ACCOUNTS_DIR, { recursive: true });
  mkdirSync(DECISIONS_DIR, { recursive: true });
}
function readJSON(p, fallback) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; }
}
function writeJSON(p, obj) {
  ensure();
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, 2));
  return obj;
}
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }); // YYYY-MM-DD

// ── 账号注册表 ──
export function getRegistry() {
  const reg = readJSON(REGISTRY_PATH, null);
  if (reg) return reg;
  const init = {
    version: 1,
    updatedAt: new Date().toISOString(),
    accounts: [{
      name: 'default',
      label: '主账号',
      positioning: '',       // AI 巡检后建议填写，用户可改
      goal: '提升收益',
      active: true,
      createdAt: new Date().toISOString(),
    }],
  };
  return writeJSON(REGISTRY_PATH, init);
}

export function saveRegistry(reg) {
  reg.updatedAt = new Date().toISOString();
  return writeJSON(REGISTRY_PATH, reg);
}

export function upsertAccount({ name, label, positioning, goal, active }) {
  const reg = getRegistry();
  const i = reg.accounts.findIndex((a) => a.name === name);
  const entry = {
    name,
    label: label || name,
    positioning: positioning ?? '',
    goal: goal || '提升收益',
    active: active !== false,
    createdAt: i >= 0 ? reg.accounts[i].createdAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (i >= 0) reg.accounts[i] = { ...reg.accounts[i], ...entry };
  else reg.accounts.push(entry);
  saveRegistry(reg);
  return entry;
}

export function getAccount(name) {
  return getRegistry().accounts.find((a) => a.name === name) || null;
}

export function removeAccount(name) {
  const reg = getRegistry();
  const before = reg.accounts.length;
  reg.accounts = reg.accounts.filter((a) => a.name !== name);
  saveRegistry(reg);
  return { removed: before - reg.accounts.length, total: reg.accounts.length };
}

// ── 账号画像 ──
const accountDir = (name) => join(ACCOUNTS_DIR, name);

export function saveProfile(name, profile) {
  const date = profile.date || today();
  const p = {
    account: name,
    date,
    generatedAt: new Date().toISOString(),
    ...profile,
  };
  const dir = accountDir(name);
  mkdirSync(dir, { recursive: true });
  writeJSON(join(dir, `profile-${date}.json`), p);
  writeJSON(join(dir, 'profile-latest.json'), p);
  return p;
}

export function getProfile(name, date = null) {
  const f = date
    ? join(accountDir(name), `profile-${date}.json`)
    : join(accountDir(name), 'profile-latest.json');
  return readJSON(f, null);
}

export function listProfiles(name) {
  try {
    return readdirSync(accountDir(name)).filter((f) => /^profile-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  } catch { return []; }
}

// ── 策略建议 / 审核 ──
export function saveDecision(decision) {
  const date = decision.date || today();
  const acct = decision.account || 'default';
  const d = {
    date,
    account: acct,
    generatedAt: new Date().toISOString(),
    status: decision.status || 'pending',   // pending/approved/rejected/executed
    ...decision,
  };
  return writeJSON(join(DECISIONS_DIR, acct, `${date}.json`), d);
}

export function getDecision(date = null, account = 'default') {
  const acct = account || 'default';
  const p = join(DECISIONS_DIR, acct, `${date || today()}.json`);
  const v = readJSON(p, null);
  if (v || acct !== 'default') return v;
  return readJSON(join(DECISIONS_DIR, `${date || today()}.json`), null); // 兼容旧的全局文件
}

export function listDecisions(limit = 30) {
  try {
    return readdirSync(join(DECISIONS_DIR, account || 'default')).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse().slice(0, limit)
      .map((f) => readJSON(join(DECISIONS_DIR, account || 'default', f), null)).filter(Boolean);
  } catch { return []; }
}

export function reviewDecision(date, status, note = '', account = 'default') {
  const d = getDecision(date, account);
  if (!d) return null;
  d.status = status;
  d.reviewedAt = new Date().toISOString();
  if (note) d.reviewNote = note;
  return saveDecision(d);
}

/** 标记某条建议已执行，用于复盘对照 */
export const DECISION_SECTIONS = ['direction', 'positioning', 'content', 'publish', 'interaction', 'review'];

export function markExecuted(date, taskId, result, account = 'default') {
  const d = getDecision(date, account);
  if (!d) return null;
  for (const section of DECISION_SECTIONS) {
    const tasks = d[section]?.tasks || [];
    const t = tasks.find((x) => x.id === taskId);
    if (t) { t.executed = true; t.executedAt = new Date().toISOString(); t.result = result; break; }
  }
  return saveDecision(d);
}

/** 记录策略建议的执行联动状态（applied / manual / skipped） */
export function markLinked(date, links, account = 'default') {
  const d = getDecision(date, account);
  if (!d) return null;
  const map = new Map(links.map((l) => [l.taskId, l]));
  for (const section of DECISION_SECTIONS) {
    for (const t of (d[section]?.tasks || [])) {
      const l = map.get(t.id);
      if (!l) continue;
      t.link = { type: l.type, status: l.status, detail: l.detail, at: new Date().toISOString() };
    }
  }
  d.linkedAt = new Date().toISOString();
  return saveDecision(d);
}
