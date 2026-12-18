/**
 * 账号注册/更新
 * 用法：node account-register.mjs <name> [--label 名称] [--positioning 定位] [--goal 目标] [--inactive]
 */
import { upsertAccount, getRegistry } from './lib/intelligence.mjs';

const argv = process.argv.slice(2);
const name = argv[0];
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

if (!name) {
  console.log(JSON.stringify({ ok: false, error: '缺少账号名' }));
  process.exit(0);
}
const entry = upsertAccount({
  name,
  label: arg('--label'),
  positioning: arg('--positioning'),
  goal: arg('--goal'),
  active: !argv.includes('--inactive'),
});
console.log(JSON.stringify({ ok: true, account: entry, total: getRegistry().accounts.length }));
process.exit(0);
