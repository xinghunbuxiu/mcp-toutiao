/**
 * 账号巡检引擎：每日自动采集账号数据 → 生成账号画像
 *
 * 用法：
 *   node account-profile.mjs                    # 巡检 default 账号
 *   node account-profile.mjs --account 账号名    # 指定账号
 *   node account-profile.mjs --all              # 巡检所有 active 账号
 *
 * 画像内容：定位推断、内容结构、粉丝结构、表现趋势、收益、健康度、风险提示、AI 诊断结论。
 * 数据全部来自本地浏览器采集，不对外发送。
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getRegistry, saveProfile, getAccount, upsertAccount, today,
} from './lib/intelligence.mjs';
import { launchWithState, verifyLogin, saveState, logSession } from './lib/session.mjs';
import * as direct from './lib/direct-api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const has = (f) => argv.includes(f);

function cliJSON(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'node_modules/@openclaw-cn/toutiao-ops/index.js'), ...args], {
      encoding: 'utf8', timeout: 180000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const m = out.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch { return null; }
}

/**
 * 直连采集：日报 + 作品列表，全部纯 HTTP，0.5~2 秒完成（原来开浏览器抓三个页面 DOM 要 20 秒+）
 * 字段名保持和 DOM 版一致，diagnose / 画像结构完全不用改。
 */
async function collectDirect(name) {
  const [rep, works] = await Promise.all([
    direct.getDailyReport(name).catch((e) => ({ ok: false, error: e.message })),
    direct.getWorks(name, { type: 'all', limit: 10 }).catch(() => ({ ok: false, items: [] })),
  ]);
  if (!rep.ok) return { loggedIn: false, works: {}, fans: {}, income: {}, recent: [], error: rep.error };
  const S = (v) => (v == null ? '' : String(v));
  return {
    loggedIn: true,
    channel: 'direct_http',
    source: rep.source,
    dataDate: rep.dataDate,
    works: {
      展现量: S(rep.works['昨日展现量']),
      阅读播放量: S(rep.works['昨日阅读播放量']),
      点赞量: S(rep.works['昨日点赞量']),
      评论量: S(rep.works['昨日评论量']),
    },
    fans: {
      粉丝总数: S(rep.fans['粉丝总数']),
      净增粉丝: S(rep.fans['昨日净增']),
    },
    income: {
      昨日收益: S(rep.income['昨日收益']),
      累计收益: S(rep.income['累计收益']),
    },
    recent: works.items || [],
  };
}

/** 从 DOM 采集核心指标（直连失败时的兜底路径） */
async function collectDOM(name) {
  process.env.TT_ACCOUNT = name;
  const { context, page } = await launchWithState({ headless: true });
  const result = { loggedIn: false, works: {}, fans: {}, income: {}, recent: [] };
  const PAGES = {
    works: 'https://mp.toutiao.com/profile_v4/analysis/works-overall/all',
    fans: 'https://mp.toutiao.com/profile_v4/analysis/fans/overview',
    income: 'https://mp.toutiao.com/profile_v4/analysis/income-overview',
  };
  const PATTERNS = {
    works: [
      ['展现量', /(?:昨日)?展现量\s*([\d,]+)/], ['阅读播放量', /(?:昨日)?阅读(?:\(播放\))?量\s*([\d,]+)/],
      ['点赞量', /(?:昨日)?点赞量\s*([\d,]+)/], ['评论量', /(?:昨日)?评论量\s*([\d,]+)/],
    ],
    fans: [
      ['粉丝总数', /粉丝总数[量]?\s*([\d,]+)/], ['净增粉丝', /净增粉丝\s*([+\-\d,]+)/],
      ['活跃粉丝', /活跃粉丝\s*([\d,]+)/], ['活跃占比', /活跃粉丝占比\s*([\d.]+%)/],
    ],
    income: [['昨日收益', /昨日收益\s*([\d,.]+)/], ['累计收益', /累计收益\s*([\d,.]+)/]],
  };
  try {
    for (const [key, url] of Object.entries(PAGES)) {
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await new Promise((r) => setTimeout(r, 4500));
        if (!(await verifyLogin(page, page.url()))) continue;
        result.loggedIn = true;
        const txt = await page.evaluate(() => document.body.innerText.replace(/\n+/g, ' '));
        for (const [label, re] of PATTERNS[key]) {
          const m = txt.match(re);
          if (m) result[key][label] = m[1].replace(/\s/g, '');
        }
      } catch {}
    }
    if (result.loggedIn) await saveState(context).catch(() => {});
  } finally {
    await context.close().catch(() => {});
  }
  return result;
}

/** 数字清洗：把 "1,234" / "+12" 转数字 */
function num(v) {
  if (v == null) return null;
  const n = Number(String(v).replace(/[,+%]/g, '').replace(/[^\d.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** 基于画像数据生成 AI 诊断（规则 + 数据驱动，无需外部 LLM） */
function diagnose(data, meta) {
  const fans = num(data.fans?.['粉丝总数']) || num(data.fans?.['活跃粉丝']) || 0;
  const net = num(data.fans?.['净增粉丝']) ?? 0;
  const show = num(data.works?.['展现量']) || 0;
  const read = num(data.works?.['阅读播放量']) || 0;
  const ctr = show ? +(read / show * 100).toFixed(1) : null;
  const income = num(data.income?.['昨日收益']) ?? 0;

  const findings = [];
  const risks = [];
  if (fans < 1000) findings.push('粉丝基数偏小，处于冷启动期，重点应是扩大曝光与粉丝转化');
  else if (fans < 10000) findings.push('处于成长期，需稳定内容节奏并建立垂类标签');
  else findings.push('已有一定粉丝规模，重点是提升单篇收益与粉丝活跃');

  if (ctr != null && ctr < 3) findings.push(`展现→阅读转化约 ${ctr}%，标题/封面吸引力偏弱`);
  else if (ctr != null && ctr >= 8) findings.push(`展现→阅读转化约 ${ctr}%，内容包装表现良好，可加大同类产出`);

  if (net > 0) findings.push(`昨日净增粉丝 ${net}，涨粉势头正向`);
  else if (net < 0) findings.push(`昨日净减粉丝 ${Math.abs(net)}，需检查内容是否偏离粉丝预期`);

  if (income <= 0) findings.push('昨日收益为 0，需提高有效阅读与互动密度');

  if (!data.loggedIn) risks.push('会话失效，画像数据可能不完整，需重新扫码');
  risks.push('涉政/涉台题材须跳过，已内置过滤');

  // 定位推断：优先用注册表中用户填写，否则给建议
  const positioning = meta?.positioning || (fans < 1000 ? '待定位（建议：垂直领域 + 强个人视角）' : '沿用现有定位');

  return {
    health: data.loggedIn ? (income > 0 || net > 0 ? 'healthy' : 'watch') : 'degraded',
    metrics: { fans, netFans: net, impressions: show, reads: read, ctr, incomeYesterday: income },
    positioning,
    findings,
    risks,
    summary: `${meta?.label || name}：粉丝 ${fans}，昨日展现 ${show}，阅读 ${read}，收益 ${income}。${findings[0] || ''}`,
  };
}

async function inspectOne(name) {
  const meta = getAccount(name) || upsertAccount({ name, label: name });
  logSession('PROFILE_START', `account=${name}`);
  let data = await collectDirect(name);
  // 直连拿不到（未登录/接口变动）才退回浏览器采集
  if (!data.loggedIn) {
    logSession('PROFILE_FALLBACK_BROWSER', `account=${name} reason=${data.error || ''}`);
    data = await collectDOM(name);
  }
  const diagnosis = diagnose(data, meta);
  const profile = {
    date: today(),
    account: name,
    label: meta.label,
    raw: data,
    diagnosis,
  };
  saveProfile(name, profile);
  logSession('PROFILE_DONE', `account=${name} health=${diagnosis.health} fans=${diagnosis.metrics.fans}`);
  return profile;
}

async function main() {
  const reg = getRegistry();
  let names = [];
  if (has('--all')) names = reg.accounts.filter((a) => a.active !== false).map((a) => a.name);
  else names = [arg('--account', 'default')];

  const out = [];
  for (const name of names) {
    try { out.push(await inspectOne(name)); }
    catch (e) { logSession('PROFILE_ERROR', `${name}: ${e.message.slice(0, 120)}`); out.push({ account: name, error: e.message }); }
  }
  console.log(JSON.stringify({ ok: true, profiles: out }, null, 1));
  process.exit(0);
}

main().catch((e) => { logSession('PROFILE_FATAL', e.message.slice(0, 160)); process.exit(1); });
