/**
 * 人工扣留：这些 gid 对应的草稿暂时不进发布队列。
 * AI 生成的样片先存草稿等用户看过再放行，就直接记在这里。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILE = join(homedir(), '.toutiao-ops', 'held-gids.json');

export function readHeld() {
  try {
    const j = JSON.parse(readFileSync(FILE, 'utf8'));
    return Array.isArray(j.gids) ? j.gids.map(String) : [];
  } catch { return []; }
}

function write(list) {
  mkdirSync(join(homedir(), '.toutiao-ops'), { recursive: true });
  writeFileSync(FILE, JSON.stringify({ gids: [...new Set(list.map(String))] }, null, 1));
}

export function hold(gid) {
  if (!gid) return { ok: false, reason: 'no_gid' };
  const list = readHeld();
  if (!list.includes(String(gid))) write([...list, String(gid)]);
  return { ok: true, gids: readHeld() };
}

export function release(gid) {
  write(readHeld().filter((g) => g !== String(gid)));
  return { ok: true, gids: readHeld() };
}

export function isHeld(gid) {
  return readHeld().includes(String(gid));
}
