/**
 * 登录态自检：静默探测头条会话是否有效。
 * - 成功：回写 state.json 快照，记 CHECK_OK
 * - 失效：只记 CHECK_EXPIRED + 提醒重新扫码，不抛错、不弹窗、不打断用户
 * - 供 server.mjs /api/status 与定时任务调用
 * 用法：node session-check.mjs [--quiet]
 */
import { launchWithState, verifyLogin, saveState, logSession } from './lib/session.mjs';

const quiet = process.argv.includes('--quiet');
const started = Date.now();

// 没有浏览器内核时不抛堆栈：输出结构化结果，让面板显示"不可探测"而不是一片红
let context, page, sessionSource;
try {
  ({ context, page, sessionSource } = await launchWithState({ headless: true }));
} catch (e) {
  if (e && e.code === 'NO_BROWSER') {
    console.log(JSON.stringify({ ok: false, reason: 'no_browser', note: '本机没有浏览器内核，无法自检会话（可继续用已保存的登录态读取数据）' }));
    process.exit(0);
  }
  throw e;
}
let result;

try {
  const probe = await verifyLogin(page);
  if (probe.ok) {
    await saveState(context).catch(() => {});
    result = { ok: true, sessionSource, probe, note: '会话有效，快照已回写' };
    logSession('CHECK_OK', `source=${sessionSource} elapsed=${Date.now() - started}ms`);
  } else {
    result = { ok: false, sessionSource, probe, note: '会话已失效，请在网页重新登录后运行 capture-state.mjs' };
    logSession('CHECK_EXPIRED', `reason=${probe.reason} source=${sessionSource} — 静默跳过，等待重新扫码`);
  }
} catch (e) {
  result = { ok: false, sessionSource, error: e.message.slice(0, 200), note: '自检异常，静默跳过' };
  logSession('CHECK_ERROR', e.message.slice(0, 160));
} finally {
  await context.close().catch(() => {});
}

// 始终输出 JSON 供上层解析；--quiet 只抑制人类可读的额外提示，不影响机器读取
console.log(JSON.stringify(result));
process.exit(0); // 永不因会话失效而报错退出，避免打扰用户
