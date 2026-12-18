/**
 * 小精灵气泡通道。
 *
 * 为什么要一个文件当信箱：任务由 server.mjs / draft-queue.mjs 在不同进程里跑，
 * 而小精灵是独立的 Tauri 窗口。写一个 json 当信箱，前端按时间戳轮询，
 * 比给每个进程都接一遍 Tauri IPC 简单得多，也不会因为窗口没开就阻塞任务。
 *
 * 结构：{ id, text, kind, at(ms), ttl(ms) }
 * 前端只认 at > 自己上次看到的 at，所以同一条不会重复冒泡，也不会漏。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

export const BUBBLE_PATH = join(homedir(), '.toutiao-ops', 'sprite-bubble.json');
const UI_PATH = join(homedir(), '.toutiao-ops', 'ui.json');

/** 设置里关掉了就不冒泡（默认开，用户没配过也要有提示） */
function bubbleEnabled() {
  try {
    const cfg = JSON.parse(readFileSync(UI_PATH, 'utf8'));
    return cfg.bubbleTask !== false;
  } catch { return true; }
}
function bubbleTtl(fallback) {
  try {
    const cfg = JSON.parse(readFileSync(UI_PATH, 'utf8'));
    const s = Number(cfg.bubbleSec);
    return s >= 2 ? s * 1000 : fallback;
  } catch { return fallback; }
}

/**
 * 让精灵说一句话。
 * @param {string} text 冒泡内容（尽量短，一行能读完）
 * @param {object} opts { kind:'task'|'queue'|'info', ttl }
 */
export function say(text, opts = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: 'empty' };
  if (!bubbleEnabled()) return { ok: false, error: 'disabled' };
  const payload = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text: t.slice(0, 40),
    kind: opts.kind || 'task',
    at: Date.now(),
    ttl: Number(opts.ttl) > 0 ? Number(opts.ttl) : bubbleTtl(8000),
  };
  try {
    mkdirSync(dirname(BUBBLE_PATH), { recursive: true });
    writeFileSync(BUBBLE_PATH, JSON.stringify(payload));
    return { ok: true, bubble: payload };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 前端轮询：只返回比 after 更新、且还没过期的气泡 */
export function bubbleSince(after = 0) {
  try {
    const v = JSON.parse(readFileSync(BUBBLE_PATH, 'utf8'));
    if (!v || !v.at) return null;
    if (Number(v.at) <= Number(after || 0)) return null;
    if (Date.now() - Number(v.at) > (Number(v.ttl) || 8000)) return null;
    return v;
  } catch { return null; }
}
