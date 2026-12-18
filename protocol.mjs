/**
 * ============================================================================
 *  toutiao-ops 统一工具协议 (Tool Protocol v1)
 * ============================================================================
 *
 *  这是本项目 20 个能力的【唯一数据源 (single source of truth)】。
 *  MCP server、HTTP 工作台、自动化脚本都从这一份协议生成/调用，杜绝重复定义。
 *
 *  协议三要素（每个工具都必须声明）：
 *    1. schema  — zod 参数定义（同时用于 MCP 校验 + 生成 JSON Schema 给网页）
 *    2. meta    — 分组/中文名/描述（供前端渲染 + MCP description）
 *    3. run     — 执行逻辑（统一返回 { ok, data, error }）
 *
 *  消费方：
 *    - index.js      : MCP server，遍历协议自动注册 20 个 tool
 *    - server.mjs    : HTTP 工作台，/api/tools 输出 JSON Schema，/api/invoke 统一调用
 *    - tools-bridge.mjs: 薄适配层，re-export 本协议
 *
 *  新增工具：只需在 TOOLS 里加一项，MCP 和网页会同时自动获得该能力。
 */
import { z } from 'zod';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { getExecution } from './strategy-executor.mjs';
import * as direct from './lib/direct-api.mjs';
import { requestWindow, windowRequestStatus, requestCompose, composeStatus, PAGES } from './lib/window-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.join(__dirname, 'node_modules', '@openclaw-cn', 'toutiao-ops', 'index.js');
const TIMEOUT_MS = 10 * 60 * 1000;

/** 协议的机器可读版本，写入 /api/tools 与 MCP server 元数据 */
export const PROTOCOL_VERSION = '1.0.0';

// ────────────────────────── 通用执行器 ──────────────────────────
function exec(cmd, args, env = {}, timeout = TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: __dirname,
      env: { ...process.env, FORCE_COLOR: '0', ...env },
      timeout,
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => resolve({ ok: false, error: `进程启动失败: ${e.message}` }));
    child.on('close', (code) => {
      const text = (out || err || '').trim();
      let data;
      try { data = JSON.parse(out.trim() || text); } catch { data = text; }
      // 少数命令返回双重序列化的 JSON 字符串
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch {} }
      resolve({
        ok: code === 0 && !(data && data.error),
        data: data || text || `退出码 ${code}`,
        raw: text,
        code,
      });
    });
  });
}

const cli = (...args) => exec(process.execPath, [CLI_BIN, ...args]);
const script = (name, args = [], env = {}) =>
  exec(process.execPath, [path.join(__dirname, name), ...args], env);

/** 读取 intelligence 目录下的 JSON，统一返回 { ok, data } */
function readIntel(section, account, file, scope = 'accounts') {
  try {
    const base = path.join(os.homedir(), '.toutiao-ops', 'intelligence');
    const p = scope === 'root' ? path.join(base, file) : path.join(base, section, account || '', file);
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: '暂无数据，请先运行巡检：' + e.message };
  }
}

/** 作品列表原始输出体积大，统一精简为前端所需字段 */
function slimContentList(r, p) {
  try {
    let j = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
    const items = (j.items || []).flatMap((i) => i.data || []).map((d) => {
      const c = d.assembleCell?.itemCell || {};
      const info = c.richContentInfo || {};
      const share = c.shareInfo?.shareURL?.split('?')[0] || '';
      const raw = d.assembleCell?.origin_content || '';
      let type = p.type || '全部';
      try {
        const oc = typeof raw === 'string' ? JSON.parse(raw) : raw;
        type = oc?.ArticleAttr?.TypeDesc || type;
      } catch {}
      return {
        title: info.titleRichSpan || info.title || '',
        type, url: share, time: c.createTime || c.publishTime || '',
      };
    }).filter((x) => x.title);
    return { ok: r.ok, data: { success: true, items }, count: items.length };
  } catch { return r; }
}

/**
 * 统一通道：一个能力 = 一个工具，内部自动选路，不再对暴露「直连版 / 浏览器版」两套。
 *   1) 优先 HTTP 直连（0.2~0.6s，无需启动浏览器）
 *   2) 直连不可用、未登录或失败时，自动降级到浏览器 CLI
 * 返回值带 channel 字段，前端/AI 可知道实际走的是哪条通道。
 */
async function unified(directFn, browserFn) {
  let reason = '';
  try {
    const r = await directFn();
    if (r && r.ok !== false) {
      return { ok: true, data: { ...r, channel: 'direct_http' }, channel: 'direct_http' };
    }
    reason = r?.error || '直连返回失败';
  } catch (e) { reason = e.message; }
  const b = await browserFn();
  return { ok: b.ok, data: b.data, error: b.error, channel: 'browser', fallbackReason: reason };
}

/** 纯直连包装：direct-api 返回 { ok, ...指标 }，统一成协议标准的 { ok, data, error } */
async function directOnly(fn) {
  try {
    const r = await fn();
    if (!r) return { ok: false, error: '直连返回空结果' };
    const { ok, error, needLogin, ...rest } = r;
    return { ok: ok !== false, data: rest, error, needLogin };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ────────────────────────── 通用 schema 片段 ──────────────────────────
const account = z.string().min(1).describe('账号名，多账号时用于区分（默认 default）');
const headless = z.boolean().optional().describe('无头模式运行浏览器；首次登录/扫码必须关闭');
const declaration = z.string().optional().describe(
  '作品声明，逗号分隔。文章可选: 取材网络,引用站内,个人观点,引用AI,虚构演绎,投资观点,健康医疗；视频可选: 取自站外,引用站内,自行拍摄,AI生成,虚构演绎,投资观点,健康医疗'
);

// ────────────────────────── 协议主体 ──────────────────────────
/**
 * TOOLS: 工具名 → 协议条目
 * 每条 = { group, label, description, schema, run }
 */
export const TOOLS = {
  // ── 账号 ──
  toutiao_auth_check: {
    group: 'account', label: '检测登录状态',
    description: '检测头条号登录状态（任何操作前建议先调用）',
    schema: { account: account.default('default'), headless },
    run: (p) => unified(
      () => direct.getAuthStatus(p.account),
      async () => cli('--account', p.account, 'auth', 'check', ...(p.headless ? ['--headless'] : []))
    ),
  },
  toutiao_auth_login: {
    group: 'account', label: '扫码登录',
    description: '打开浏览器扫码登录头条号。会输出二维码截图路径，需把截图展示给用户扫码',
    schema: { account: account.default('default') },
    run: (p) => cli('--account', p.account, 'auth', 'login'),
  },
  toutiao_auth_logout: {
    group: 'account', label: '退出登录',
    description: '清除指定账号的登录缓存（退出登录）',
    schema: { account: account.default('default') },
    run: (p) => cli('--account', p.account, 'auth', 'logout'),
  },
  toutiao_auth_list: {
    group: 'account', label: '账号列表',
    description: '列出所有已保存的头条账号',
    schema: {},
    run: () => cli('auth', 'list'),
  },

  // ── 发布 ──
  toutiao_publish_article: {
    group: 'publish', label: '发布文章',
    description: '发布图文文章。标题 2~30 字；正文默认 Markdown（自动渲染富文本排版）；封面必填',
    schema: {
      account: account.default('default'),
      title: z.string().min(2).max(30).describe('文章标题（2~30 字）'),
      content: z.string().optional().describe('文章正文（Markdown 格式）'),
      content_file: z.string().optional().describe('从本地文件读取正文（.md 自动识别为 Markdown）'),
      format: z.enum(['text', 'markdown']).default('markdown').describe('正文格式'),
      cover: z.string().describe('封面图片路径（必填）'),
      cover_mode: z.enum(['single', 'triple', 'none']).default('single').describe('封面模式'),
      first_publish: z.boolean().optional().describe('勾选「头条首发」'),
      collection: z.string().optional().describe('添加至合集名称'),
      no_weitoutiao: z.boolean().optional().describe('取消「同时发布微头条」'),
      declaration,
      draft: z.boolean().optional().describe('存为草稿而非直接发布'),
      headless,
    },
    run: (p) => cli('--account', p.account, 'publish', 'article',
      '--title', p.title, '--cover', p.cover, '--format', p.format,
      ...(p.content ? ['--content', p.content] : []),
      ...(p.content_file ? ['--content-file', p.content_file] : []),
      ...(p.cover_mode ? ['--cover-mode', p.cover_mode] : []),
      ...(p.first_publish ? ['--first-publish'] : []),
      ...(p.collection ? ['--collection', p.collection] : []),
      ...(p.no_weitoutiao ? ['--no-weitoutiao'] : []),
      ...(p.declaration ? ['--declaration', p.declaration] : []),
      ...(p.draft ? ['--draft'] : []),
      ...(p.headless ? ['--headless'] : [])),
  },
  toutiao_publish_video: {
    group: 'publish', label: '发布视频',
    description: '发布视频（支持话题/封面/简介/可见性等）',
    schema: {
      account: account.default('default'),
      file: z.string().describe('视频文件路径（必填）'),
      title: z.string().min(2).max(30).describe('视频标题（2~30 字）'),
      topic: z.string().optional().describe('话题名称（不含 #）'),
      cover: z.string().optional().describe('封面图片路径'),
      description: z.string().optional().describe('视频简介'),
      gen_article: z.boolean().optional().describe('勾选「生成图文」获取额外收益'),
      collection: z.string().optional().describe('添加至合集名称'),
      declaration,
      visibility: z.enum(['public', 'fans', 'private']).default('public').describe('谁可以看'),
      draft: z.boolean().optional().describe('存为草稿而非直接发布'),
      headless,
    },
    run: (p) => cli('--account', p.account, 'publish', 'video',
      '--file', p.file, '--title', p.title,
      ...(p.topic ? ['--topic', p.topic] : []),
      ...(p.cover ? ['--cover', p.cover] : []),
      ...(p.description ? ['--description', p.description] : []),
      ...(p.gen_article ? ['--gen-article'] : []),
      ...(p.collection ? ['--collection', p.collection] : []),
      ...(p.declaration ? ['--declaration', p.declaration] : []),
      ...(p.visibility ? ['--visibility', p.visibility] : []),
      ...(p.draft ? ['--draft'] : []),
      ...(p.headless ? ['--headless'] : [])),
  },
  toutiao_publish_weitoutiao: {
    group: 'publish', label: '发布微头条',
    description: '发布微头条（支持多图/话题/头条首发/作品声明）',
    schema: {
      account: account.default('default'),
      content: z.string().min(1).describe('微头条内容（必填）'),
      images: z.array(z.string()).optional().describe('图片路径列表'),
      topic: z.string().optional().describe('话题名称（不含 #）'),
      first_publish: z.boolean().optional().describe('勾选「头条首发」'),
      declaration,
      draft: z.boolean().optional().describe('存草稿而非发布'),
      headless,
    },
    run: (p) => cli('--account', p.account, 'publish', 'weitoutiao', '--content', p.content,
      ...(p.images?.length ? ['--images', p.images.join(',')] : []),
      ...(p.topic ? ['--topic', p.topic] : []),
      ...(p.first_publish ? ['--first-publish'] : []),
      ...(p.declaration ? ['--declaration', p.declaration] : []),
      ...(p.draft ? ['--draft'] : []),
      ...(p.headless ? ['--headless'] : [])),
  },

  // ── 内容 ──
  toutiao_content_list: {
    group: 'content', label: '作品列表',
    description: '查看作品列表（支持类型/状态筛选与分页；fetch_all=true 时一次拉全量微头条）',
    schema: {
      account: account.default('default'),
      type: z.enum(['article', 'video', 'weitoutiao', 'all']).default('all').describe('作品类型'),
      status: z.enum(['published', 'reviewing', 'rejected']).default('published').describe('作品状态'),
      page: z.number().int().min(1).default(1).describe('页码（微头条按游标逐页翻，第 N 页会串行请求 N 次）'),
      limit: z.number().int().min(1).max(50).default(20).describe('每页数量'),
      fetch_all: z.boolean().optional().describe('全量拉取微头条（125 条约 4 秒，忽略 page）；type=article 时无效'),
      headless,
    },
    run: (p) => unified(
      // 直连：图文(1页) + 微头条(游标翻页)，带阅读/展现/评论数，不开浏览器
      async () => {
        if (!p.fetch_all || p.type === 'article' || p.type === 'video') {
          return direct.getWorks(p.account, { type: p.type, status: p.status, page: p.page, limit: p.limit });
        }
        const [art, wei] = await Promise.all([
          p.type === 'all'
            ? direct.getWorks(p.account, { type: 'article', page: 1, limit: p.limit })
            : Promise.resolve({ items: [] }),
          direct.getAllWeitoutiao(p.account, { count: p.limit }),
        ]);
        if (!wei.ok) return { ok: false, error: wei.error };
        const items = [...(art.items || []), ...wei.items].sort((a, b) =>
          String(b.publishTime).localeCompare(String(a.publishTime))
        );
        return {
          ok: true,
          source: 'direct_http',
          channel: 'direct_http',
          type: p.type,
          page: 1,
          count: items.length,
          pages: wei.pages,
          hasMore: false,
          fetchedAll: true,
          items,
        };
      },
      // 兜底：审核中/未通过列表仍走浏览器
      async () => {
        const r = await cli('--account', p.account, 'content', 'list',
          '--type', p.type, '--status', p.status,
          '--page', String(p.page), '--limit', String(p.limit),
          ...(p.headless ? ['--headless'] : []));
        return slimContentList(r, p);
      }
    ),
  },

  // ── 评论（注入会话版）──
  toutiao_comment_list: {
    group: 'comment', label: '评论列表',
    description: '查看评论列表（注入登录态，自动识别粉丝/垃圾评论，返回作者是否已赞）',
    schema: {
      account: account.default('default'),
      detail: z.boolean().optional().describe('返回完整字段（默认精简版）'),
      offset: z.number().int().min(0).optional().describe('翻页偏移（直连支持）'),
      limit: z.number().int().min(1).max(50).optional().describe('每页条数，默认 20'),
      fans_only: z.boolean().optional().describe('只看粉丝评论'),
    },
    run: (p) => unified(
      () => direct.getComments(p.account, { offset: p.offset, count: p.limit, fansOnly: p.fans_only }),
      async () => script('comment-tools.mjs', ['--list'], { TT_ACCOUNT: p.account || 'default' })
    ),
  },
  toutiao_comment_reply: {
    group: 'comment', label: '回复评论',
    description: '回复评论（注入登录态）。comment_id 为评论内容片段，自动定位',
    schema: {
      comment_id: z.string().min(1).describe('评论内容片段或评论 ID，自动在最近 50 条评论里定位'),
      content: z.string().min(1).describe('回复内容'),
      type: z.number().int().min(1).max(2).default(1).describe('1=回复一级评论，2=回复二级回复'),
      account: account.default('default'),
    },
    run: (p) => unified(
      () => direct.replyComment(p.account, { commentId: p.comment_id, content: p.content, type: p.type }),
      () => script('comment-tools.mjs', ['--reply', p.comment_id, '--content', p.content], { TT_ACCOUNT: p.account || 'default' })
    ),
  },
  toutiao_comment_like: {
    group: 'comment', label: '点赞评论',
    description: '点赞/取消点赞评论。comment_id 为评论内容片段或评论 ID',
    schema: {
      comment_id: z.string().min(1).describe('评论内容片段或评论 ID，自动定位'),
      digg: z.boolean().default(true).describe('true=点赞，false=取消点赞'),
      account: account.default('default'),
    },
    run: (p) => unified(
      () => direct.likeComment(p.account, { commentId: p.comment_id, digg: p.digg }),
      () => script('comment-tools.mjs', ['--like', p.comment_id], { TT_ACCOUNT: p.account || 'default' })
    ),
  },
  toutiao_comment_stick: {
    group: 'comment', label: '置顶评论',
    description: '置顶/取消置顶一条评论（HTTP 直连）',
    schema: {
      comment_id: z.string().min(1).describe('评论内容片段或评论 ID'),
      stick: z.boolean().default(true).describe('true=置顶，false=取消置顶'),
      account: account.default('default'),
    },
    run: (p) => directOnly(() => direct.stickComment(p.account, { commentId: p.comment_id, stick: p.stick })),
  },
  toutiao_comment_hide: {
    group: 'comment', label: '删除评论',
    description: '删除一条评论（HTTP 直连，删除后不可恢复）',
    schema: {
      comment_id: z.string().min(1).describe('评论内容片段或评论 ID'),
      account: account.default('default'),
    },
    run: (p) => directOnly(() => direct.hideComment(p.account, { commentId: p.comment_id })),
  },
  toutiao_comment_article: {
    group: 'comment', label: '作品评论',
    description: '查看某篇作品下的全部评论及某条评论的二级回复（HTTP 直连）',
    schema: {
      group_id: z.string().min(1).describe('作品 ID（作品列表里的 gid / articleId）'),
      comment_id: z.string().optional().describe('填了则返回该评论下的二级回复'),
      offset: z.number().int().min(0).default(0),
      count: z.number().int().min(1).max(50).default(20),
      account: account.default('default'),
    },
    run: (p) => directOnly(() => p.comment_id
      ? direct.getCommentReplies(p.account, { commentId: p.comment_id, offset: p.offset, count: p.count })
      : direct.getArticleComments(p.account, { groupId: p.group_id, offset: p.offset, count: p.count })),
  },

  // ── 数据（统一通道：每个能力只有一个工具，内部直连优先 / 浏览器兜底）──
  toutiao_analytics_works: {
    group: 'analytics', label: '作品数据',
    description: '作品数据概览与趋势（展现/阅读/互动）。统一通道：优先 HTTP 直连秒级返回，直连不可用时自动降级浏览器',
    schema: {
      account: account.default('default'),
      period: z.enum(['7d', '30d']).default('7d').describe('时间范围'),
      type: z.enum(['all', 'article', 'video', 'weitoutiao']).default('all').describe('作品类型'),
      headless,
    },
    run: (p) => unified(
      async () => {
        const days = p.period === '30d' ? 30 : 7;
        const [o, t] = await Promise.all([direct.getOverview(p.account), direct.getTrends(p.account, days)]);
        if (!o.ok) return o;
        return { ok: true, ...o, trends: t.rows || [], days };
      },
      () => cli('--account', p.account, 'analytics', 'works',
        '--period', p.period, '--type', p.type, ...(p.headless ? ['--headless'] : []))
    ),
  },
  toutiao_analytics_fans: {
    group: 'analytics', label: '粉丝画像',
    description: '粉丝画像（性别/年龄/地域/机型）。统一通道：优先 HTTP 直连，失败自动降级浏览器',
    schema: { account: account.default('default'), headless },
    run: (p) => unified(
      () => direct.getFans(p.account),
      () => cli('--account', p.account, 'analytics', 'fans', ...(p.headless ? ['--headless'] : []))
    ),
  },
  toutiao_analytics_income: {
    group: 'analytics', label: '收益数据',
    description: '收益数据（昨日/近30天/本月/累计/可提现）。统一通道：优先 HTTP 直连，失败自动降级浏览器',
    schema: {
      account: account.default('default'),
      period: z.enum(['7d', '30d']).default('7d').describe('时间范围'),
      type: z.enum(['all', 'article', 'video']).default('all').describe('收益类型'),
      headless,
    },
    run: (p) => unified(
      () => direct.getIncome(p.account),
      () => cli('--account', p.account, 'analytics', 'income',
        '--period', p.period, '--type', p.type, ...(p.headless ? ['--headless'] : []))
    ),
  },
  // ── 数据（纯 HTTP 直连，秒级返回，不走浏览器兜底）──
  // 说明：analytics_* 是「直连优先 + 浏览器兜底」的统一通道，适合网络异常时仍可用；
  //       data_* 是纯直连快通道（0.2~0.6s），适合工作台首屏/频繁刷新，失败即返回错误不启动浏览器。
  toutiao_data_overview: {
    group: 'analytics', label: '数据总览(直连)',
    description: 'HTTP 直连秒级获取作品核心指标（展现/阅读/点赞/评论/涨粉/数据日期），不启动浏览器。未登录会返回 needLogin',
    schema: { account: account.default('default') },
    run: (p) => directOnly(() => direct.getOverview(p.account)),
  },
  toutiao_data_income: {
    group: 'analytics', label: '收益数据(直连)',
    description: 'HTTP 直连秒级获取收益（昨日/近30天/本月/累计/可提现），不启动浏览器',
    schema: { account: account.default('default') },
    run: (p) => directOnly(() => direct.getIncome(p.account)),
  },
  toutiao_data_income_breakdown: {
    group: 'analytics', label: '收益构成(直连)',
    description: 'HTTP 直连获取收益按类型拆分：文章 / 视频 / 微头条 / 激励任务。'
      + '这是唯一能回答「哪类内容真的在赚钱」的接口——总额接口只给一个数字，'
      + '里面混着「发微头条得 0.1 元」这类活动红包，不拆开算 RPM 会虚高。不启动浏览器',
    schema: {
      account: account.default('default'),
      days: z.number().int().min(1).max(365).default(90).describe('统计天数，默认90（接口单次窗口上限 30 天，内部自动拼接）'),
    },
    run: (p) => directOnly(() => direct.getIncomeBreakdown(p.account, { days: p.days })),
  },
  toutiao_benefits: {
    group: 'analytics', label: '创作权益(直连)',
    description: 'HTTP 直连查询创作权益开通状态（各体裁创作收益/赞赏/图库等）。'
      + '判断「收益低是不是因为没开通」用这个，不要靠 RPM 高低反推。不启动浏览器',
    schema: { account: account.default('default') },
    run: (p) => directOnly(() => direct.getBenefits(p.account)),
  },
  toutiao_data_trends: {
    group: 'analytics', label: '数据趋势(直连)',
    description: 'HTTP 直连秒级获取近 N 天每日展现/阅读/互动趋势（数据 T+1），不启动浏览器',
    schema: {
      account: account.default('default'),
      days: z.number().int().min(1).max(90).default(14).describe('天数，默认14，数据 T+1'),
    },
    run: (p) => directOnly(() => direct.getTrends(p.account, p.days)),
  },
  toutiao_data_fans: {
    group: 'analytics', label: '粉丝画像(直连)',
    description: 'HTTP 直连秒级获取粉丝画像（性别/年龄/地域/机型分布），不启动浏览器',
    schema: {
      account: account.default('default'),
      days: z.number().int().min(1).max(90).default(30).describe('统计天数，默认30'),
    },
    run: (p) => directOnly(() => direct.getFans(p.account, p.days)),
  },
  // ── 桌面小窗（需要真人/浏览器操作的兜底通道）──
  toutiao_open_window: {
    group: 'window', label: '打开桌面小窗',
    description: '在桌面小精灵的内嵌小窗打开头条页面，用于 HTTP 直连做不了的操作（发布/草稿/评论/扫码登录/风控验证）。不弹独立浏览器，不打扰用户；登录态自动同步回本地。',
    schema: {
      page: z.enum(['publish', 'video', 'weitoutiao', 'drafts', 'comments', 'login', 'verify', 'home'])
        .optional().describe('常用页面快捷名，与 url 二选一'),
      url: z.string().optional().describe('自定义头条页面地址（mp.toutiao.com），与 page 二选一'),
      account: account.default('default'),
      reason: z.string().optional().describe('打开原因，会记录到小精灵日志'),
    },
    run: (p) => requestWindow({ page: p.page, url: p.url, account: p.account, reason: p.reason }),
  },
  toutiao_window_status: {
    group: 'window', label: '小窗请求状态',
    description: '查询最近一次桌面小窗请求的处理状态（pending 待处理 / opened 已打开）',
    schema: {},
    run: () => windowRequestStatus(),
  },
  toutiao_window_compose: {
    group: 'window', label: 'AI写稿送入小窗',
    description: '智能体把写好的标题/正文提交到桌面小精灵，在真实头条发布页完成写稿。kind 指定稿件类型（article 图文 / weitoutiao 微头条）；action=draft 存草稿（默认）、publish 发布。可一并勾选作品声明（引用AI 等）、头条首发、带话题（图文页没有话题控件，话题会自动以 #话题# 追加到正文末尾；微头条填进话题框，多个只取第一个）。发送完成后小窗自动收起（hide_after=false 可关掉）。视频不支持走小窗：视频必须先上传本地文件，请用草稿队列发草稿箱里的视频稿。',
    schema: {
      kind: z.enum(['article', 'weitoutiao']).default('article').describe('稿件类型（视频请走草稿队列）'),
      title: z.string().max(200).optional().describe('标题（微头条可留空）'),
      content: z.string().min(1).describe('正文全文，由智能体生成'),
      action: z.enum(['draft', 'publish']).default('draft').describe('存草稿或发布，默认 draft'),
      declaration: z.string().optional().describe('作品声明，逗号分隔：取材网络,引用站内,个人观点,引用AI,虚构演绎,投资观点,健康医疗（图文页没有「原创」，只有「头条首发」）'),
      first_publish: z.boolean().optional().describe('勾选「头条首发」'),
      topic: z.string().optional().describe('话题名称，不含 #，逗号分隔可传多个（如「历史,人文」）。不传就用设置面板里的「默认话题」。图文会自动以 #话题# 追加到正文末尾（页面无话题控件）；微头条填进话题框，多个只取第一个'),
      hide_after: z.boolean().optional().describe('发送完成后自动收起小窗，默认 true'),
      cover: z.string().optional().describe('本地封面图绝对路径（可选）'),
      account: account.default('default'),
      reason: z.string().optional().describe('提交原因，记录到小精灵日志'),
    },
    run: (p) => requestCompose({
      kind: p.kind, title: p.title, content: p.content,
      action: p.action, cover: p.cover, account: p.account, reason: p.reason,
      topic: p.topic, declaration: p.declaration,
      firstPublish: p.first_publish, hideAfter: p.hide_after,
    }),
  },
  toutiao_compose_status: {
    group: 'window', label: 'AI写稿任务状态',
    description: '查询最近一次 AI 写稿任务的处理状态（pending 待处理 / opened 小窗已打开）。智能体提交后可用本工具轮询结果。',
    schema: {},
    run: () => composeStatus(),
  },
  toutiao_analytics_content_detail: {
    group: 'analytics', label: '单作品详情',
    description: '查看单个作品的详细数据',
    schema: {
      account: account.default('default'),
      content_id: z.string().optional().describe('作品 ID（item_id / gidStr，可从作品列表获取）'),
      content_type: z.enum(['2', '3']).default('2').describe('内容类型编号: 2=图文/微头条, 3=视频'),
      headless,
    },
    run: (p) => unified(
      () => direct.getContentDetail(p.account, p.content_id, p.content_type === '3' ? 'video' : 'article'),
      async () => cli('--account', p.account, 'analytics', 'content-detail',
        '--content-type', p.content_type,
        ...(p.content_id ? ['--content-id', p.content_id] : []),
        ...(p.headless ? ['--headless'] : []))
    ),
  },

  // ── 灵感 ──
  toutiao_inspiration: {
    group: 'inspiration', label: '创作灵感',
    description: '获取创作灵感（创作活动 / 热点推荐），可用于选题与日常运营内容规划',
    schema: {
      account: account.default('default'),
      type: z.enum(['activity', 'hotspot']).default('activity').describe('灵感类型'),
      headless,
    },
    run: (p) => {
      // 活动类灵感 = 官方活动列表，已直连；热点推荐页面暂无可直连接口，仍走浏览器
      if (p.type === 'hotspot') {
        return cli('--account', p.account, 'inspiration', '--type', 'hotspot', ...(p.headless ? ['--headless'] : []));
      }
      return unified(
        () => direct.getActivities(p.account, { limit: 30 }),
        async () => cli('--account', p.account, 'inspiration', '--type', 'activity', ...(p.headless ? ['--headless'] : []))
      );
    },
  },

  // ── 官方活动任务 ──
  toutiao_activity_list: {
    group: 'activity', label: '官方活动列表',
    description: '拉取头条官方创作活动中心当前活动（标题/说明/奖金/参与人数/体裁/话题标签）',
    schema: {
      account: account.default('default'),
      kind: z.enum(['all', 'article', 'video']).default('all').describe('体裁过滤'),
      status: z.enum(['all', 'unjoined']).default('all').describe('参与状态过滤'),
    },
    run: (p) => unified(
      () => direct.getActivities(p.account, { status: p.status, kind: p.kind }),
      async () => script('activity-tools.mjs', ['--list', '--kind', p.kind || 'all', '--status', p.status || 'all'], { TT_ACCOUNT: p.account || 'default' })
    ),
  },
  toutiao_activity_pick: {
    group: 'activity', label: '推荐今日活动',
    description: '按奖金/竞争度/时效挑一个适合图文参与的活动，返回话题标签与参与方式',
    schema: { account: account.default('default') },
    run: (p) => unified(
      async () => {
        const r = await direct.getActivities(p.account, { limit: 30 });
        if (!r.ok) return r;
        return { ...r, pick: direct.pickActivity(r.activities) };
      },
      async () => script('activity-tools.mjs', ['--list', '--pick'], { TT_ACCOUNT: p.account || 'default' })
    ),
  },
  toutiao_activity_join: {
    group: 'activity', label: '带话题投稿活动',
    description: '参与官方活动：生成带活动话题的微头条草稿（draft=true，进队列按计划发布或手动发布）',
    schema: {
      account: account.default('default'),
      hashtag: z.string().describe('活动话题，如 #冬日生活打卡季#'),
      content: z.string().describe('微头条正文（不含话题，会自动追加）'),
      images: z.string().optional().describe('配图路径，逗号分隔（1~3 张，活动类强烈建议带图）'),
    },
    run: (p) => {
      // 头条编辑器的话题选择器在不同版本不稳定；正文带 #话题# 发布时会自动识别为话题，
      // 这是官方活动「带话题投稿即参与」最稳的实现方式。
      const full = p.content.includes(p.hashtag) ? p.content : `${p.content} ${p.hashtag}`;
      const args = ['--content', full, '--draft'];
      if (p.images) args.push('--images', p.images);
      return cli('--account', p.account || 'default', 'publish', 'weitoutiao', ...args, '--headless');
    },
  },

  // ── 草稿 / 队列 ──
  toutiao_draft_list: {
    group: 'draft', label: '草稿列表',
    description: '查看草稿箱列表（含序号、是否带图、内容摘要）',
    schema: { account: account.default('default') },
    run: (p) => directOnly(() => direct.getDrafts(p.account || 'default')),
  },
  toutiao_draft_publish: {
    group: 'draft', label: '发布草稿',
    description: '立即发布草稿箱中的下一条（自动跳过涉政等敏感题材与重复内容），仅发 1 条',
    schema: { match: z.string().optional().describe('按内容关键词指定草稿，不填则取最新一条'), account: account.default('default') },
    run: (p) => script('draft-queue.mjs', p.match ? ['--once', '--match', p.match] : ['--once'], { TT_VERBOSE: '1', TT_ACCOUNT: p.account || 'default' }),
  },
  toutiao_queue_log: {
    group: 'draft', label: '队列日志',
    description: '查看草稿排队发布服务的运行日志（最近若干条），用于排查卡住或登录失效',
    schema: { lines: z.number().int().min(1).max(200).default(30).describe('返回最近多少行') },
    run: (p) => {
      try {
        const f = path.join(os.homedir(), '.toutiao-ops', 'publish-queue.log');
        return Promise.resolve({ ok: true, data: readFileSync(f, 'utf8').trim().split('\n').slice(-p.lines).join('\n') });
      } catch { return Promise.resolve({ ok: true, data: '暂无日志（服务可能还未运行过）' }); }
    },
  },
  toutiao_daily_report: {
    group: 'analytics', label: '数据日报',
    description: '抓取当日数据日报：作品/粉丝/收益三页指标。注入会话版，不受 CLI 风控影响',
    schema: { account: account.default('default') },
    run: (p) => unified(
      () => direct.getDailyReport(p.account),
      async () => script('daily-report.mjs', [], { TT_ACCOUNT: p.account || 'default' })
    ),
  },

  // ── 智能运营（AI 主导 · 用户审核）──
  toutiao_profile_run: {
    group: 'intelligence', label: '账号巡检画像',
    description: '巡检账号数据并生成画像（定位/内容/粉丝/收益/健康度/AI诊断）。每天首次进入自动执行',
    schema: { account: account.default('default'), all: z.boolean().optional().describe('巡检所有启用账号') },
    run: (p) => script('account-profile.mjs', p.all ? ['--all'] : ['--account', p.account]),
  },
  toutiao_profile_get: {
    group: 'intelligence', label: '查看账号画像',
    description: '读取指定账号最近一次巡检画像',
    schema: { account: account.default('default') },
    run: (p) => Promise.resolve(readIntel('accounts', p.account, 'profile-latest.json')),
  },
  toutiao_strategy_generate: {
    group: 'intelligence', label: '生成今日策略',
    description: '基于画像+平台热点生成当日运营策略建议（方向/定位/选题/发布/互动/复盘），状态为待审核',
    schema: { account: account.default('default'), force: z.boolean().optional().describe('覆盖已有策略') },
    run: (p) => script('strategy-engine.mjs', [...(p.force ? ['--force'] : []), '--account', p.account]),
  },
  toutiao_strategy_get: {
    group: 'intelligence', label: '查看今日策略',
    description: '读取当日策略建议与审核状态（按账号隔离）',
    schema: { date: z.string().optional().describe('日期 YYYY-MM-DD，默认今天'), account: account.default('default') },
    run: (p) => Promise.resolve(readIntel('decisions', p.account || 'default', p.date ? `${p.date}.json` : `${new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })}.json`)),
  },
  toutiao_strategy_review: {
    group: 'intelligence', label: '审核策略',
    description: '审核今日策略：批准（approved）或拒绝（rejected），可附审核意见',
    schema: {
      status: z.enum(['approved', 'rejected']),
      date: z.string().optional().describe('日期，默认今天'),
      note: z.string().optional().describe('审核意见'),
      account: account.default('default'),
    },
    run: (p) => script('strategy-review.mjs', [p.status, ...(p.date ? ['--date', p.date] : []), ...(p.note ? ['--note', p.note] : []), '--account', p.account || 'default']),
  },
  toutiao_strategy_execute: {
    group: 'intelligence', label: '联动执行层',
    description: '把已批准策略转成执行配置（发布计划/选题池/互动/复盘），不立即发布内容，重复调用安全',
    schema: {
      date: z.string().optional().describe('日期 YYYY-MM-DD，默认今天'),
      account: account.default('default'),
      dryRun: z.boolean().optional().describe('只预览不写盘'),
      force: z.boolean().optional().describe('未批准也强制生成（调试用）'),
    },
    run: (p) => script('strategy-executor.mjs', [
      ...(p.date ? ['--date', p.date] : []), '--account', p.account,
      ...(p.dryRun ? ['--dry-run'] : []), ...(p.force ? ['--force'] : []),
    ]),
  },
  toutiao_execution_get: {
    group: 'intelligence', label: '查看执行联动',
    description: '查看当日策略生成的执行计划与运行时配置',
    schema: {
      date: z.string().optional().describe('日期，默认今天'),
      account: account.default('default'),
    },
    run: (p) => Promise.resolve({
      ok: true,
      execution: getExecution(p.date || undefined, p.account),
      runtime: (() => {
        try { return JSON.parse(readFileSync(path.join(os.homedir(), '.toutiao-ops/execution-config.json'), 'utf8')); }
        catch { return null; }
      })(),
    }),
  },
  toutiao_account_registry: {
    group: 'intelligence', label: '账号注册表',
    description: '查看多账号注册表（含定位、目标、启用状态）',
    schema: {},
    run: () => Promise.resolve(readIntel(null, null, 'registry.json', 'root')),
  },
  toutiao_account_upsert: {
    group: 'intelligence', label: '新增/更新账号',
    description: '注册或更新一个账号（名称、显示名、定位、目标、是否启用）',
    schema: {
      name: z.string().min(1).describe('账号名，对应登录目录'),
      label: z.string().optional().describe('显示名称'),
      positioning: z.string().optional().describe('账号定位'),
      goal: z.string().optional().describe('运营目标'),
      active: z.boolean().optional().describe('是否启用'),
    },
    run: (p) => script('account-register.mjs', [
      p.name, ...(p.label ? ['--label', p.label] : []),
      ...(p.positioning ? ['--positioning', p.positioning] : []),
      ...(p.goal ? ['--goal', p.goal] : []),
      ...(p.active === false ? ['--inactive'] : []),
    ]),
  },
};

// ────────────────────────── 协议 API ──────────────────────────

/** 消费方共用的调用入口：先按协议校验参数，再执行 */
export async function invokeTool(name, params = {}) {
  const tool = TOOLS[name];
  if (!tool) return { ok: false, error: `未知工具: ${name}（协议中共 ${Object.keys(TOOLS).length} 个工具）` };
  const parsed = z.object(tool.schema).safeParse(params || {});
  if (!parsed.success) {
    return { ok: false, error: '参数校验失败: ' + parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') };
  }
  try {
    return await tool.run(parsed.data);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** 生成 JSON Schema（前端据此动态渲染表单），每个工具一份 */
function jsonSchemaFor(tool) {
  const js = z.toJSONSchema(z.object(tool.schema));
  return {
    type: 'object',
    properties: js.properties || {},
    required: js.required || [],
    additionalProperties: false,
  };
}

/**
 * 输出完整协议清单（供 /api/tools 与 MCP 自检）。
 * @param {boolean} withSchema 是否附带 JSON Schema（网页需要，MCP 自检可省略）
 */
export function listTools(withSchema = true) {
  return Object.entries(TOOLS).map(([name, t]) => {
    const item = { name, group: t.group, label: t.label, description: t.description };
    if (withSchema) item.inputSchema = jsonSchemaFor(t);
    return item;
  });
}

/** 协议自检：字段完整性 + schema 可转换性 */
export function checkProtocol() {
  const errors = [];
  const names = new Set();
  for (const [name, t] of Object.entries(TOOLS)) {
    if (names.has(name)) errors.push(`重复工具名: ${name}`);
    names.add(name);
    if (!t.group || !t.label || !t.description) errors.push(`${name} 缺少 meta（group/label/description）`);
    if (!t.schema || typeof t.schema !== 'object') errors.push(`${name} 缺少 schema`);
    if (typeof t.run !== 'function') errors.push(`${name} 缺少 run 执行逻辑`);
    try { jsonSchemaFor(t); } catch (e) { errors.push(`${name} schema 无法转换为 JSON Schema: ${e.message}`); }
  }
  return { ok: errors.length === 0, version: PROTOCOL_VERSION, count: Object.keys(TOOLS).length, errors };
}

/** MCP server 注册所需的 zod raw shape */
export function schemaShape(name) {
  return TOOLS[name]?.schema;
}
