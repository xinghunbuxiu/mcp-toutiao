/**
 * 把本地生成好的视频投进头条「视频草稿」，不发布。
 *
 * 这是 AI 生成 → 自动发布链路里原来缺的一环：
 *   VideoGen 产出 mp4 → importVideoToDraft() 上传并存草稿 → 现有 draft-queue 按窗口发布。
 *
 * 合规：作品声明里的「AI生成」默认勾上（AI 生成合成内容标识办法要求）。
 * 只存草稿，绝不在本脚本里点「发布」；发不发由用户在面板里决定。
 */
import { existsSync, statSync } from 'node:fs';

// 这个链路要用 Playwright 上传视频；但没装浏览器的机器上也不该让服务启动失败，
// 所以改成调用时才加载，缺依赖就返回明确原因而不是整个进程崩掉。
async function loadSession() {
  try {
    return await import('./session.mjs');
  } catch (e) {
    throw new Error('NO_BROWSER: ' + String((e && e.message) || e).slice(0, 160));
  }
}

const UPLOAD_URL = 'https://mp.toutiao.com/profile_v4/xigua/upload-video';
const MAX_SIZE = 30 * 1024 * 1024 * 1024; // 头条后台上限 32G，留点余量

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) continue;
    o[k.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : '1';
  }
  return o;
}

/** 上传本地视频并存为草稿。返回 {ok, reason, title, ...} */
export async function importVideoToDraft(opts = {}) {
  const file = String(opts.file || '').trim();
  if (!file || !existsSync(file)) return { ok: false, reason: 'file_not_found', file };
  const size = statSync(file).size;
  if (size < 1024) return { ok: false, reason: 'file_too_small' };
  if (size > MAX_SIZE) return { ok: false, reason: 'file_too_large', size };

  const title = String(opts.title || '').trim().slice(0, 30) ||
    file.split('/').pop().replace(/\.[^.]+$/, '').slice(0, 30);
  const desc = String(opts.desc || '').trim().slice(0, 400);
  const aiLabel = opts.aiLabel !== false; // 默认必勾

  let launchWithState, isLoggedIn, sleep;
  try {
    ({ launchWithState, isLoggedIn, sleep } = await loadSession());
  } catch (e) {
    return { ok: false, reason: 'no_browser', error: '这台机器没有可用的浏览器内核，无法上传视频到草稿（其余功能不受影响）' };
  }

  let context, page;
  try {
    ({ context, page } = await launchWithState({ headless: true }));
  } catch (e) {
    // 缺内核 / 缺 Playwright：不抛异常，直接给可读原因
    return { ok: false, reason: 'no_browser', error: '这台机器没有可用的浏览器内核，无法上传视频到草稿（其余功能不受影响）' };
  }
  try {
    await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    if (!isLoggedIn(page)) return { ok: false, reason: 'logged_out', url: page.url() };

    // 首次进页面只有一个隐藏 file input；选中后页面会重建上传区，不要缓存 locator
    await page.locator('input[type=file]').first().setInputFiles(file, { timeout: 30000 });

    let uploaded = false;
    for (let i = 0; i < 90; i++) { // 最多等 3 分钟：转码慢时不能提前放弃
      await sleep(2000);
      const t = await page.evaluate(() => document.body.innerText || '');
      if (/上传成功/.test(t)) { uploaded = true; break; }
      if (/上传失败|格式不支持|文件过大/.test(t)) {
        return { ok: false, reason: 'upload_rejected', url: page.url() };
      }
    }
    if (!uploaded) return { ok: false, reason: 'upload_timeout', url: page.url() };

    // 标题框默认填的是文件名，必须换成真正的稿子标题
    const titleInput = page.locator('input[placeholder="请输入 1～30 个字符"]').first();
    if (!(await titleInput.count())) return { ok: false, reason: 'title_input_not_found' };
    await titleInput.fill(title);
    await titleInput.blur();

    if (desc) {
      const descBox = page.locator('textarea[placeholder="请输入视频简介"]').first();
      if (await descBox.count()) await descBox.fill(desc);
    }

    let aiChecked = null;
    if (aiLabel) {
      aiChecked = await page.evaluate(() => {
        const span = [...document.querySelectorAll('span.byte-checkbox-inner-text')]
          .find((x) => (x.textContent || '').trim() === 'AI生成');
        const label = span && span.closest('label');
        const input = label && label.querySelector('input[type=checkbox]');
        if (!input) return 'not_found';
        if (!input.checked) input.click();
        return input.checked ? true : false;
      });
    }

    const save = page.getByRole('button', { name: '存草稿', exact: true }).first();
    if (!(await save.count())) return { ok: false, reason: 'save_button_not_found' };
    await save.click({ timeout: 20000 });
    await sleep(5000);

    // 存草稿成功后一般会跳到内容管理页；也可能只出 toast，两种都认
    const after = await page.evaluate(() => ({
      url: location.href,
      text: (document.body.innerText || '').slice(0, 400),
    }));
    const saved = !/upload-video/.test(after.url) || /保存成功|存草稿成功|草稿箱/.test(after.text);
    return {
      ok: saved,
      reason: saved ? 'saved_draft' : 'save_unconfirmed',
      title, aiChecked, size, url: after.url, file,
    };
  } finally {
    await context.close().catch(() => {});
  }
}

if (process.argv[1] && process.argv[1].includes('video-import')) {
  const a = parseArgs(process.argv.slice(2));
  importVideoToDraft(a).then((r) => {
    console.log(JSON.stringify(r));
    process.exit(r.ok ? 0 : 1);
  }).catch((e) => {
    console.log(JSON.stringify({ ok: false, reason: 'exception', error: e.message }));
    process.exit(1);
  });
}
