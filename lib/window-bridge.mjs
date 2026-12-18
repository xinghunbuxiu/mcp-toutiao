/**
 * 桌面小精灵 · 内嵌小窗请求桥
 *
 * 用途：当操作无法纯 HTTP 直连完成（需要页面 JS 生成 a_bogus 签名、扫码、
 *       风控验证等必须真人/浏览器参与的场景），不要弹出独立 Chromium 打扰用户，
 *       而是写一个请求文件，由桌面小精灵轮询后在自己的内嵌小窗打开对应页面。
 *
 * 请求文件：~/.toutiao-ops/window-request.json
 *   { id, url, account, reason, status: 'pending'|'opened', createdAt, openedAt }
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const REQ_PATH = join(homedir(), '.toutiao-ops', 'window-request.json');

/** 常用页面直达地址（写操作/验证类，HTTP 直连做不了） */
export const PAGES = {
  publish: 'https://mp.toutiao.com/profile_v4/graphic/publish',       // 发布文章（含存草稿）
  video: 'https://mp.toutiao.com/profile_v4/xigua/upload-video',      // 发布视频
  weitoutiao: 'https://mp.toutiao.com/profile_v4/weitoutiao/publish', // 发布微头条
  drafts: 'https://mp.toutiao.com/profile_v4/graphic/drafts',         // 草稿箱
  comments: 'https://mp.toutiao.com/profile_v4/manage/comment/all',   // 评论管理
  login: 'https://mp.toutiao.com/auth/page/login',                    // 扫码登录
  verify: 'https://mp.toutiao.com/profile_v4/index',                  // 风控/验证入口
  home: 'https://mp.toutiao.com/profile_v4/index',                    // 头条主页
};

/** 发起一个「在小窗打开页面」请求。返回请求状态。 */
export function requestWindow({ url, account = 'default', reason = '', page = '' } = {}) {
  try {
    const target = url || PAGES[page] || PAGES.home;
    const req = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      url: target,
      account,
      reason: reason || page || '打开小窗操作',
      status: 'pending',
      createdAt: Math.floor(Date.now() / 1000),
    };
    writeFileSync(REQ_PATH, JSON.stringify(req, null, 2));
    return {
      ok: true,
      data: {
        ...req,
        hint: '已通知桌面小精灵。若小精灵未运行，请双击「头条小精灵.app」后重试；小窗打开后可直接在页面内完成操作，登录态会自动同步回本地。',
      },
    };
  } catch (e) {
    return { ok: false, error: `写入窗口请求失败: ${e.message}` };
  }
}

/** 查询最近一次窗口请求的处理状态 */
export function windowRequestStatus() {
  try {
    if (!existsSync(REQ_PATH)) return { ok: true, data: { status: 'none', hint: '尚无窗口请求' } };
    return { ok: true, data: JSON.parse(readFileSync(REQ_PATH, 'utf8')) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── 智能体 AI 写稿通道（compose）──────────────────────────────────────────
// 智能体（连 MCP 的 AI）把写好的标题/正文提交进来，经桌面小精灵在真实头条发布页完成。
// 当前阶段：写入结构化请求 + 让小精灵打开对应发布页（复用已有 watcher，零风险）。
// 下一阶段：小精灵端加 eval（WebviewWindow::eval）指令，自动把 content 注入发布页并
//           按 action 点「存草稿 / 发布」，再把结果回写 status。

/** 稿件类型 → 目标发布页 */
const COMPOSE_PAGES = {
  article: PAGES.publish,
  weitoutiao: PAGES.weitoutiao,
  video: PAGES.video,
};

/**
 * 提交一个 AI 写稿任务到小窗通道。
 * @param {object} o
 * @param {'article'|'weitoutiao'|'video'} o.kind  稿件类型
 * @param {string}  o.title   标题（微头条可留空）
 * @param {string}  o.content 正文全文，由智能体生成
 * @param {'draft'|'publish'} o.action 存草稿 or 直接发布，默认 draft
 * @param {string}  o.account 账号名
 * @param {string} [o.cover]  本地封面图绝对路径（可选）
 */
export function requestCompose({ kind = 'article', title = '', content = '', action = 'draft', account = 'default', cover = '', reason = '',
  topic = '', declaration = '', firstPublish = false, hideAfter = true } = {}) {
  try {
    if (!content || !String(content).trim()) {
      return { ok: false, error: '正文 content 不能为空' };
    }
    // 视频必须先在页面上传本地文件，小窗通道传不进去（input[type=file] 改不了），提前挡掉
    if (kind === 'video') {
      return { ok: false, error: '视频不能走小窗：需先上传视频文件。用草稿队列发草稿箱里的视频稿，或手动上传后发布。' };
    }
    const k = ['article', 'weitoutiao'].includes(kind) ? kind : 'article';
    const act = ['draft', 'publish'].includes(action) ? action : 'draft';
    const req = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'compose',
      kind: k,
      action: act,
      title: String(title).slice(0, 200),
      content: String(content),
      cover: cover || null,
      // 发布参数：作品声明（引用AI/取材网络…）、头条首发、话题
      topic: topic || null,
      declaration: declaration || null,
      first_publish: !!firstPublish,
      // 发完自动收起小窗（默认开）
      hideAfter: hideAfter !== false,
      url: COMPOSE_PAGES[k] || PAGES.publish,
      account,
      reason: reason || `AI写稿-${k}-${act === 'draft' ? '存草稿' : '发布'}`,
      status: 'pending',
      createdAt: Math.floor(Date.now() / 1000),
    };
    writeFileSync(REQ_PATH, JSON.stringify(req, null, 2));
    return {
      ok: true,
      data: {
        ...req,
        hint: '内容已提交到小精灵：按 account 打开该账号专属小窗（独立 profile 存储），自动注入其登录态并填入标题/正文，按 action 存草稿或发布。仅当该账号 Cookie 已过期时才需在小窗里扫码一次。',
      },
    };
  } catch (e) {
    return { ok: false, error: `提交写稿请求失败: ${e.message}` };
  }
}

/** 查询最近一次 AI 写稿任务的处理状态 */
export function composeStatus() {
  try {
    if (!existsSync(REQ_PATH)) return { ok: true, data: { status: 'none', hint: '尚无写稿任务' } };
    const req = JSON.parse(readFileSync(REQ_PATH, 'utf8'));
    if (req.type !== 'compose') {
      return { ok: true, data: { status: 'none', hint: '最近一次请求不是写稿任务' } };
    }
    return { ok: true, data: req };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
