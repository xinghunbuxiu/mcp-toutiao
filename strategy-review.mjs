/**
 * 策略审核：批准 / 拒绝当日策略
 * 用法：node strategy-review.mjs approved [--date YYYY-MM-DD] [--note 意见]
 *       node strategy-review.mjs rejected [--date ...] [--note ...]
 */
import { reviewDecision, today, markExecuted } from './lib/intelligence.mjs';
import { logSession } from './lib/session.mjs';
import { executeStrategy } from './strategy-executor.mjs';

const argv = process.argv.slice(2);
const status = argv[0];
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

if (!['approved', 'rejected'].includes(status)) {
  console.log(JSON.stringify({ ok: false, error: '状态必须是 approved 或 rejected' }));
  process.exit(0);
}
const date = arg('--date', today());
const account = arg('--account', 'default');
const note = arg('--note', '');
const d = reviewDecision(date, status, note, account);
if (!d) {
  console.log(JSON.stringify({ ok: false, error: `未找到 ${date} 的策略` }));
  process.exit(0);
}
logSession('STRATEGY_REVIEW', `date=${date} account=${account} status=${status}${note ? ' note=' + note : ''}`);
// 批准即联动执行层，与网页审核走同一条链路
let linkage = null;
if (status === 'approved') {
  try { linkage = executeStrategy({ date, account }); }
  catch (e) { linkage = { ok: false, error: e.message }; }
}
console.log(JSON.stringify({ ok: true, date, status, note, account, linkage }));
process.exit(0);
