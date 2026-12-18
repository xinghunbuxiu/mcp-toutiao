/**
 * 自动参与头条创作活动：选活动 → 生成一条带活动话题的微头条 → 发布
 *
 * 用法：
 *   node activity-auto.mjs --topic "记录我的2026" --hashtag "#记录我的2026#"                # 只生成预览
 *   node activity-auto.mjs --topic "记录我的2026" --hashtag "#记录我的2026#" --publish      # 生成并发布
 *   node activity-auto.mjs ... --seed 12345                                             # 用同一篇文案
 *
 * 输出 JSON 到 stdout。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launchWithState, verifyLogin } from './lib/session.mjs';
import { publishWeitoutiaoDraft } from './draft-queue.mjs';
import { writeCopy } from './lib/activity-copy.mjs';

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const HAS_PUBLISH = argv.includes('--publish');

const topic = arg('--topic', '');
const hashtag = arg('--hashtag', topic ? `#${topic}#` : '');
const seed = Number(arg('--seed', Date.now())) || Date.now();
const HOME = homedir();
const OPS = join(HOME, '.toutiao-ops');
const JOINED = join(OPS, 'activity-joined.json');

function readJoined() {
  try { return JSON.parse(readFileSync(JOINED, 'utf8')); } catch { return { items: [] }; }
}
function saveJoined(obj) {
  try { mkdirSync(OPS, { recursive: true }); writeFileSync(JOINED, JSON.stringify(obj, null, 2)); } catch {}
}

const copy = arg('--text', '').trim()
  ? { cat: 'custom', text: String(arg('--text', '')).trim(), hashtag }
  : writeCopy(topic, hashtag, seed);

if (!copy.text || copy.text.length < 40) {
  console.log(JSON.stringify({ ok: false, error: '文案生成失败：内容过短' }));
  process.exit(1);
}

// 只预览，不开浏览器
if (!HAS_PUBLISH) {
  console.log(JSON.stringify({ ok: true, mode: 'preview', seed, ...copy }));
  process.exit(0);
}

// 同一天同一活动不重复投稿，避免刷屏被判违规
const joined = readJoined();
const today = new Date().toISOString().slice(0, 10);
const already = (joined.items || []).some((x) => x.date === today && x.topic === topic && x.ok !== false);
if (already) {
  console.log(JSON.stringify({ ok: false, error: `今天已经投过「${topic}」，不再重复发布`, skipped: true }));
  process.exit(0);
}

const { context, page } = await launchWithState({ headless: true });
let out;
try {
  const probe = await verifyLogin(page, 'https://mp.toutiao.com/profile_v4/weitoutiao/publish')
    .catch((e) => ({ ok: false, reason: e.message }));
  if (!probe.ok) {
    out = { ok: false, error: '登录态失效，请先在工作台扫码登录', reason: probe.reason };
  } else {
    const r = await publishWeitoutiaoDraft(page, { content: copy.text });
    out = {
      ok: !!r.ok,
      mode: 'publish',
      seed,
      topic,
      hashtag: copy.hashtag,
      cat: copy.cat,
      text: copy.text,
      url: r.url,
      error: r.ok ? undefined : (r.reason || '发布未成功'),
    };
    joined.items = Array.isArray(joined.items) ? joined.items : [];
    joined.items.push({
      date: today,
      topic,
      hashtag: copy.hashtag,
      seed,
      ok: !!r.ok,
      url: r.url,
      error: r.ok ? '' : (r.reason || ''),
      at: new Date().toISOString(),
    });
    // 只留最近 200 条
    if (joined.items.length > 200) joined.items = joined.items.slice(-200);
    saveJoined(joined);
  }
} catch (e) {
  out = { ok: false, error: String(e && e.message ? e.message : e).slice(0, 300) };
} finally {
  await context.close().catch(() => {});
  console.log(JSON.stringify(out));
  process.exit(0);
}
