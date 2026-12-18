/**
 * 草稿箱排队发布器
 *
 * 静默运行（无头），把草稿箱里的微头条按 3~8 分钟随机间隔逐条发布。
 * 草稿箱空了就每 5 分钟轮询一次，等待新草稿，不占用前台。
 *
 * 用法:
 *   node draft-queue.mjs                 # 常驻轮询，3~8 分钟一条
 *   node draft-queue.mjs --once          # 只发一条就退出
 *   node draft-queue.mjs --max 5         # 最多发 5 条后退出
 *   node draft-queue.mjs --list          # 只列草稿，不发布
 *   node draft-queue.mjs --headed        # 有头模式（调试用）
 *   node draft-queue.mjs --min 3 --max-gap 8
 */
import { launchWithState, isLoggedIn, saveState, sleep, randBetween } from './lib/session.mjs';
import { appendFileSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const num = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 ? Number(argv[i + 1]) || d : d;
};

// 读取已批准策略下发的运行时配置；命令行显式参数优先
const RUNTIME = (() => {
  try { return JSON.parse(readFileSync(join(homedir(), '.toutiao-ops', 'execution-config.json'), 'utf8')); }
  catch { return null; }
})();
const Q = RUNTIME?.queue || {};

const OPTS = {
  headed: has('--headed'),
  once: has('--once'),
  listOnly: has('--list'),
  maxCount: has('--max') ? num('--max', Infinity) : Infinity,
  gapMin: has('--min') ? num('--min', 3) : (Q.gapMin ?? 3),
  gapMax: has('--max-gap') ? num('--max-gap', 8) : (Q.gapMax ?? 8),
  idlePollMin: has('--idle') ? num('--idle', 5) : (Q.idlePollMin ?? 5),
  slots: Q.slots || [],
  windowMin: Q.windowMin ?? 20,
  runtimeDate: RUNTIME?.date || null,
  match: (() => {
    const i = argv.indexOf('--match');
    return i >= 0 ? argv[i + 1] : '';
  })(),
};

/** 策略时段窗口：常驻队列只在批准的发档窗口内发布，手动 --once/--list 不受限 */
function currentSlot() {
  if (!OPTS.slots.length || OPTS.once || OPTS.listOnly) return null;
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const win = OPTS.windowMin;
  let best = null, bestDiff = Infinity;
  for (const s of OPTS.slots) {
    const [h, m] = String(s).split(':').map(Number);
    const t = h * 60 + m;
    const d = Math.abs(mins - t);
    if (d <= win && d < bestDiff) { best = s; bestDiff = d; }
  }
  return best;
}

/** 距下一窗口开始的毫秒数（已确认当前不在任何窗口内） */
function nextWindowMs() {
  const now = new Date();
  const mins = now.getHours() * 60 + now.getMinutes();
  const win = OPTS.windowMin;
  let best = Infinity;
  for (const s of OPTS.slots) {
    const [h, m] = String(s).split(':').map(Number);
    let start = h * 60 + m - win;
    if (start <= mins) start += 1440;
    best = Math.min(best, start - mins);
  }
  return Math.max(1, best) * 60 * 1000;
}

const LOG = join(homedir(), '.toutiao-ops', 'publish-queue.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, line + '\n');
  } catch {}
  if (process.env.TT_VERBOSE) console.log(line);
}

const DRAFT_URL = 'https://mp.toutiao.com/profile_v4/manage/draft';

/** 读取草稿列表（按页面顺序，最新在前） */
async function listDrafts(page) {
  await page.goto(DRAFT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(6000);

  if (!isLoggedIn(page)) return { loggedIn: false, drafts: [] };

  const drafts = await page.evaluate(() => {
    const edits = [...document.querySelectorAll('a.op-button')].filter(
      (a) => a.textContent.trim() === '编辑'
    );
    return edits.map((a, i) => {
      let box = a;
      for (let d = 0; d < 8 && box; d++) {
        box = box.parentElement;
        if (box && box.querySelectorAll('img').length > 0) break;
      }
      const scope = box || a.parentElement;
      const text = (scope ? scope.innerText : '').replace(/\n+/g, ' ').slice(0, 120);
      return { index: i, imgs: scope ? scope.querySelectorAll('img').length : 0, text };
    });
  });
  return { loggedIn: true, drafts };
}

// 不自动发布的内容（涉政/涉台等敏感题材），命中即跳过并记录
const SKIP_PATTERNS = [/两岸/, /台湾/, /台独/, /涉台/, /卢秀燕/, /选举/, /总统/, /主席/, /总书记/, /外交部/, /国防部/, /政策/];

function shouldSkip(text) {
  return SKIP_PATTERNS.some((re) => re.test(text));
}

/** 发布第 index 条草稿 */
async function publishDraft(context, page, index) {
  const before = context.pages().length;
  await page.locator('a.op-button:has-text("编辑")').nth(index).click();
  await sleep(5000);

  const pages = context.pages();
  const editor = pages.length > before ? pages[pages.length - 1] : page;
  await editor.waitForLoadState('domcontentloaded').catch(() => {});
  await sleep(5000);

  if (!isLoggedIn(editor)) return { ok: false, reason: 'logged_out_in_editor' };

  const pub = editor.locator('button:text-is("发布")').first();
  if (!(await pub.count())) {
    // 兜底：非 button 元素上的「发布」
    await editor.locator(':text-is("发布")').last().click({ timeout: 20000 });
  } else {
    await pub.waitFor({ timeout: 20000 });
    await pub.click();
  }
  await sleep(6000);

  // 可能的二次确认
  for (const label of ['确认发布', '继续发布', '确定']) {
    const b = editor.locator(`button:has-text("${label}")`).first();
    if ((await b.count()) && (await b.isVisible().catch(() => false))) {
      await b.click().catch(() => {});
      await sleep(4000);
      break;
    }
  }

  const after = editor.url();
  const ok = !after.includes('/weitoutiao/publish');
  if (editor !== page) await editor.close().catch(() => {});
  return { ok, url: after };
}

async function main() {
  let published = 0;
  let idleRounds = 0;
  const skippedInSession = new Set();
  const doneWindows = new Set(); // 每个策略窗口最多发 1 条
  let dayKey = new Date().toDateString();
  if (RUNTIME?.source === 'approved-strategy') {
    log(`策略联动生效 date=${RUNTIME.date} slots=${OPTS.slots.join(',') || '不限'} gap=${OPTS.gapMin}-${OPTS.gapMax}min 每窗口1条`);
  }

  while (true) {
    if (new Date().toDateString() !== dayKey) { dayKey = new Date().toDateString(); doneWindows.clear(); }
    const slot = currentSlot();
    if (OPTS.slots.length && !slot) {
      const wait = nextWindowMs();
      log(`策略时段外，等待 ${(wait / 60000).toFixed(0)} 分钟至下一发布窗口`);
      await sleep(wait);
      continue;
    }
    if (slot && doneWindows.has(slot)) {
      const wait = nextWindowMs();
      log(`本窗口 ${slot} 已发布 1 条，等待下一窗口`);
      await sleep(wait);
      continue;
    }
    const { context, page } = await launchWithState({ headless: !OPTS.headed });
    let exit = false;
    try {
      const { loggedIn, drafts } = await listDrafts(page);

      if (!loggedIn) {
        log('SESSION_INVALID：登录态失效，需要重新扫码');
        console.log(JSON.stringify({ ok: false, reason: 'not_logged_in' }));
        exit = true;
      } else if (OPTS.listOnly) {
        console.log(JSON.stringify({ ok: true, count: drafts.length, drafts }, null, 1));
        await context.close().catch(() => {});
        process.exit(0);
      } else if (drafts.length === 0) {
        log('草稿箱为空，等待新草稿');
        idleRounds++;
        if (OPTS.once || published >= OPTS.maxCount) exit = true;
      } else {
        const seen = new Set();
        const candidates = [];
        for (const d of drafts) {
          const key = d.text.replace(/\s+/g, '').slice(0, 40);
          const dup = seen.has(key);
          seen.add(key);
          if (dup) continue;
          if (shouldSkip(d.text)) {
            log(`跳过（敏感题材）：${d.text.slice(0, 30)}`);
            continue;
          }
          candidates.push(d);
        }

        const pick = OPTS.match
          ? candidates.find((d) => d.text.includes(OPTS.match))
          : candidates[0];

        if (!pick) {
          log(`无可用草稿（共 ${drafts.length} 条，均已跳过或重复）`);
          idleRounds++;
          if (OPTS.once || published >= OPTS.maxCount) exit = true;
        } else {
          log(`发布草稿 #${pick.index}：${pick.text.slice(0, 40)}`);
          const res = await publishDraft(context, page, pick.index);
          if (res.ok) {
            published++;
            if (slot) doneWindows.add(slot);
            log(`发布成功 (#${published})${slot ? ` 窗口=${slot}` : ''}`);
            await saveState(context).catch(() => {});
            skippedInSession.add(pick.index);
          } else {
            log(`发布失败：${res.reason || 'unknown'} url=${res.url}`);
            if (res.reason === 'logged_out_in_editor') exit = true;
          }
          if (OPTS.once || published >= OPTS.maxCount) exit = true;
        }
      }
    } catch (e) {
      log('异常：' + e.message.slice(0, 200));
    } finally {
      await context.close().catch(() => {});
    }

    if (exit) break;

    const gap =
      idleRounds > 0 && published === 0
        ? OPTS.idlePollMin * 60 * 1000
        : randBetween(OPTS.gapMin * 60, OPTS.gapMax * 60) * 1000;
    log(`下一轮 ${(gap / 60000).toFixed(1)} 分钟后`);
    await sleep(gap);
  }

  console.log(JSON.stringify({ ok: true, published }));
  process.exit(0);
}

main().catch((e) => {
  log('FATAL ' + e.message);
  process.exit(1);
});
