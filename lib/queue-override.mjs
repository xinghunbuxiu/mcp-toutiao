/**
 * 队列节奏的人工覆写层。
 *
 * 为什么需要它：发布节奏（几个窗口、每窗口几条）写在每日策略里，
 * 策略由 AI 每天 07:00 重新生成，生成源是「发布时间：xx / xx / xx 三档」这句话。
 * 用户在面板上把节奏改大以后，第二天策略一刷新就被改回每天 3 条，
 * 表现就是「明明设了放量，草稿还是一动不动」。
 *
 * 所以人工确认过的节奏单独存一份 ~/.toutiao-ops/queue-override.json，
 * 优先级高于策略默认值，草稿队列与策略联动两边都读它。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const OVERRIDE_PATH = join(homedir(), '.toutiao-ops', 'queue-override.json');

export function readOverride() {
  try {
    const v = JSON.parse(readFileSync(OVERRIDE_PATH, 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

export function writeOverride(patch = {}) {
  const cur = readOverride();
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString() };
  mkdirSync(dirname(OVERRIDE_PATH), { recursive: true });
  writeFileSync(OVERRIDE_PATH, JSON.stringify(next, null, 1));
  return next;
}

/** 把人工覆写合并进策略里的队列配置（slots / perWindow / gapMin / gapMax） */
export function applyOverride(queue = {}) {
  const o = readOverride();
  const out = { ...queue };
  if (Array.isArray(o.slots) && o.slots.length) out.slots = o.slots.map(String);
  if (Number(o.perWindow) > 0) out.perWindow = Number(o.perWindow);
  if (Number(o.gapMin) > 0) out.gapMin = Number(o.gapMin);
  if (Number(o.gapMax) > 0) out.gapMax = Number(o.gapMax);
  if (typeof o.bypassWindows === 'boolean') out.bypassWindows = o.bypassWindows;
  return out;
}
