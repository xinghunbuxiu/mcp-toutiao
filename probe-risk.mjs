/**
 * 写操作风控零副作用验证（临时脚本）
 * 用「标题标点检查」这种纯计算型 POST 接口，对比不同 token 组合的返回，
 * 判断纯 Node 直连写操作是否可行、必须带哪些风控头。
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const s = JSON.parse(readFileSync(homedir() + '/.toutiao-ops/accounts/default/state.json', 'utf8'));
const now = Math.floor(Date.now() / 1000);
const cs = (s.cookies || []).filter((c) => c.expires === -1 || c.expires > now)
  .map((c) => `${c.name}=${c.value}`).join('; ');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
const BASE = 'https://mp.toutiao.com';
const baseHeaders = {
  Cookie: cs, 'User-Agent': UA,
  Referer: 'https://mp.toutiao.com/profile_v4/graphic/publish',
  Accept: 'application/json, text/plain, */*',
  Origin: BASE,
};

// 1) 纯 Node 能否自行取得 anti-token
let antiToken = null;
try {
  const r = await fetch(BASE + '/tt-anti-token', { headers: baseHeaders, signal: AbortSignal.timeout(8000) });
  const t = await r.text();
  console.log('[anti-token] status', r.status, 'body:', t.slice(0, 220));
  try { const j = JSON.parse(t); antiToken = j.data?.token || j.token || j.data || null; } catch {}
} catch (e) { console.log('[anti-token] fail', e.message); }

// 抓包里观测到的 csrf token（页面 SDK 生成，短期内有效）
const CSRF = '000100000001749aa743c4e2deabf88674a060ea0a5523aba6cf0a6e5f6d4db6b80899aa175218ef776cf4bfd913';

// 纯计算型写接口：标题标点检查（无副作用）
const fd = new FormData();
fd.append('content', '接口风控验证-临时草稿');
async function probe(label, extra) {
  try {
    const r = await fetch(BASE + '/mp/agw/creator_helper/title_punctuation', {
      method: 'POST',
      headers: { ...baseHeaders, ...extra },
      body: fd,
      signal: AbortSignal.timeout(10000),
    });
    const t = await r.text();
    console.log(`[${label}] status=${r.status} body=${t.slice(0, 260)}`);
    return { status: r.status, body: t };
  } catch (e) { console.log(`[${label}] fail ${e.message}`); return null; }
}

console.log('\n=== 逐项验证风控要求 ===');
await probe('A 裸请求(仅cookie)', {});
await probe('B 仅 x-secsdk-csrf-token', { 'x-secsdk-csrf-token': CSRF });
await probe('C 仅 tt-anti-token', antiToken ? { 'tt-anti-token': antiToken } : {});
await probe('D 两个 token 都带', {
  'x-secsdk-csrf-token': CSRF, ...(antiToken ? { 'tt-anti-token': antiToken } : {}),
});

// 读接口对照：不带任何 token 也应该成功
try {
  const r = await fetch(BASE + '/mp/agw/creator_center/draft_list?type=2&count=5&app_id=1231',
    { headers: baseHeaders, signal: AbortSignal.timeout(8000) });
  const t = await r.text();
  console.log(`\n[对照·读接口] status=${r.status} body=${t.slice(0, 200)}`);
} catch (e) { console.log('[对照] fail', e.message); }
