/**
 * 草稿箱清理（只删明确标记的敏感稿 + 工作台测试稿）
 * 用法：node draft-cleanup.mjs [--dry-run]
 */
import { launchWithState, isLoggedIn, sleep } from './lib/session.mjs';

const ACCOUNT = process.env.TT_ACCOUNT || 'default';
const DRY = process.argv.includes('--dry-run');
const DRAFT_URL = 'https://mp.toutiao.com/profile_v4/manage/draft';
const SENSITIVE = [/两岸/, /台湾/, /台独/, /涉台/, /卢秀燕/, /选举/, /总统/, /主席/, /总书记/, /外交部/, /国防部/, /政策/];
const TEST = [/工作台.*测试/, /仅存草稿验证/];

async function rows(page) {
  await page.goto(DRAFT_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(6000);
  return page.evaluate(() => {
    const edits = [...document.querySelectorAll('a.op-button')].filter((a) => a.textContent.trim() === '编辑');
    return edits.map((a, i) => {
      let box = a;
      while (box && box.innerText.length < 22) box = box.parentElement;
      return { i, text: (box?.innerText || '').replace(/\n+/g, ' ').slice(0, 160) };
    });
  });
}

const { context, page } = await launchWithState({ headless: true });
page.on('dialog', async (d) => { try { await d.accept(); } catch {} });
const result = { account: ACCOUNT, dryRun: DRY, deleted: [], kept: [] };

try {
  for (let round = 0; round < 8; round++) {
    const list = await rows(page);
    if (!isLoggedIn(page)) { result.error = '登录态失效'; break; }
    const victim = list.find((d) => SENSITIVE.some((r) => r.test(d.text)) || TEST.some((r) => r.test(d.text)));
    if (!victim) { result.kept = list.map((d) => d.text.slice(0, 60)); break; }

    const reason = SENSITIVE.some((r) => r.test(victim.text)) ? 'sensitive' : 'test';
    if (DRY) { result.deleted.push({ ...victim, reason, dryOnly: true }); break; }

    await page.locator('a.op-button:has-text("删除")').nth(victim.i).click();
    await sleep(1800);
    // 确认弹窗的主按钮（byte-btn-primary 确定），避免误点到列表里的其他「删除」链接
    const ok = page.locator('button.byte-btn-primary:has-text("确定")').first();
    if (await ok.count()) await ok.click().catch(() => {});
    await sleep(3000);
    result.deleted.push({ text: victim.text.slice(0, 80), reason });
  }
} catch (e) {
  result.error = e.message.slice(0, 200);
} finally {
  await context.close().catch(() => {});
  console.log(JSON.stringify(result, null, 1));
  process.exit(0);
}
