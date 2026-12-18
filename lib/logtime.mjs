/**
 * 日志时间统一用本地时区（本机 Asia/Shanghai = 北京时间）。
 * 之前日志用 new Date().toISOString() 输出 UTC（带 Z），看日志时比本地时间少 8 小时，
 * 容易把"早上 10 点"读成"凌晨 2 点"。数据字段（createdAt/updatedAt）仍保留 ISO UTC 不变，
 * 只改人类可读的日志前缀。
 */

const pad = (n) => String(n).padStart(2, '0');

/** `2026-12-11 10:31:51`（本地时区） */
export function nowStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** `2026-12-11`（本地时区） */
export function todayStamp(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
