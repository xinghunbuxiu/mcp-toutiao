# 头条运营工具箱

将 [toutiao-ops](https://github.com/mf-yang/toutiao-ops) 封装成一套完整的今日头条自动运营工具：MCP server、网页控制面板、草稿排队发布、评论互动、数据日报，并配套 4 条定时自动化。

## 三种使用方式

| 方式 | 入口 | 适合场景 |
|------|------|----------|
| **网页控制面板** | 双击 `start-dashboard.command` | 日常使用：看数据、管草稿、互动、控制队列 |
| **MCP 工具** | WorkBuddy 中直接说「看看作品数据」 | 对话式操作，交给 AI 自动执行 |
| **命令行脚本** | `node xxx.mjs` | 调试或集成 |

## 网页控制面板

双击 `start-dashboard.command`，会自动启动本地服务并打开浏览器（`http://127.0.0.1:18765`）。只监听本机，数据不出本机。

四个页签：
- **数据概览** — 昨日展现/阅读/点赞/评论、粉丝数、收益，自动算转化率和互动率
- **草稿箱** — 列出草稿，标出涉政内容，可单条发布
- **评论互动** — 识别真实粉丝评论与营销号刷评，直接点赞/回复
- **自动化与队列** — 4 条定时任务状态、队列启停、运行日志

## 结构

| 文件 | 作用 |
|------|------|
| `protocol.mjs` | **统一工具协议（唯一数据源，45 个工具定义）** |
| `index.js` | MCP server（遍历协议自动注册，不定义工具） |
| `tools-bridge.mjs` | 兼容层（re-export 协议） |
| `dashboard.html` | 网页控制面板前端（工具表单按协议 JSON Schema 动态生成） |
| `server.mjs` | 控制面板本地 API 服务（消费协议，串行锁避免浏览器冲突） |
| `start-dashboard.command` | 双击启动控制面板 |
| `draft-queue.mjs` | 草稿箱排队发布器 |
| `lib/session.mjs` | 登录态保存/注入、浏览器启动 |
| `capture-state.mjs` | 登录后抓取并保存会话 |
| `comment-tools.mjs` | 评论互动（注入会话版，拉取/点赞/回复） |
| `daily-report.mjs` | 数据日报（注入会话版，抓三页 DOM 指标） |
| `verify.mjs` | 风控验证辅助（抖音扫码解封） |
| `start-queue.command` | 双击启动常驻发布队列 |

依赖：`@modelcontextprotocol/sdk`、`zod`、`@openclaw-cn/toutiao-ops`（含 playwright + stealth）。Chromium 使用全局缓存 `~/Library/Caches/ms-playwright/chromium-1255`。

## 统一工具协议

`protocol.mjs` 是唯一数据源：每个工具声明 `group/label/description` 元数据、zod `schema` 参数定义、`run()` 执行逻辑。MCP server（`index.js`）与网页工作台（`server.mjs`）都从它生成，新增工具只改这一处。`checkProtocol()` 可自检完整性。

## MCP 工具（45 个，由协议自动生成）

账号：`toutiao_auth_check / login / logout / list`
发布：`toutiao_publish_article / video / weitoutiao`
草稿：`toutiao_draft_list`、`toutiao_draft_publish`、`toutiao_queue_log`
管理：`toutiao_content_list`、`toutiao_comment_list / reply / like`
数据：`toutiao_analytics_works / fans / income / content_detail`、`toutiao_daily_report`
灵感：`toutiao_inspiration`

## 定时自动化

| 时间 | 任务 |
|------|------|
| 07:30 | 微头条自动发布（选题 + AI 配图 + 话题） |
| 全天 3~8 分钟 | 草稿箱排队发布（无头静默，跳过涉政） |
| 20:00 | 评论互动（真实粉丝评论点赞 + 回复） |
| 21:30 | 数据日报推送 |

## 关键技术点

1. **登录态**：头条的登录 cookie 不落盘，必须登录后用 `capture-state.mjs` 存成 `state.json`，运行时由 `lib/session.mjs` 注入。CLI 自带的 comment/analytics 命令不走注入，会话失效后会触发风控或返回空，所以评论和日报都走独立脚本。
2. **无头模式**：需伪装正常 Chrome UA（默认 UA 含 `HeadlessChrome` 会被风控拦截）。
3. **评论定位**：表情代码如 `[玫瑰]` 在页面渲染为图片，`innerText` 不含这些文字，定位评论时须剔除表情标记。
4. **并发控制**：控制面板的服务用串行锁保证同时只有一个浏览器脚本运行，避免共用 profile 冲突。

## 使用前提

1. 已扫码登录且 `state.json` 有效（控制面板顶部可查看状态）
2. 首次登录：`node node_modules/@openclaw-cn/toutiao-ops/index.js auth login`
3. 会话失效时重新扫码，并立刻执行 `node capture-state.mjs` 更新 state

MCP 已写入 `~/.workbuddy/mcp.json`（server 名 `toutiao-ops`），在 WorkBuddy 连接器管理页信任后生效。

## 桌面端（头条小精灵）与 MCP 接入

桌面外壳在 `src-tauri/`（Tauri 2，通用二进制：arm64 + x86_64），界面在 `sprite-web/`。
外壳启动时按架构下载 `dist/runtime/runtime.json`（ARM）或 `runtime-x64.json`（Intel）对应的运行时组件到
`~/Library/Application Support/com.toutiao.sprite/runtime`，再用内置 Node 启动 `server.mjs`。

`server.mjs` 除工作台 `http://127.0.0.1:18765` 外，还提供标准 MCP（Streamable HTTP）端点：

```
http://127.0.0.1:18765/mcp
```

- 协议：Streamable HTTP（POST / GET / DELETE），会话头 `MCP-Session-Id`，协议版本 `2025-06-18`
- 工具：`protocol.mjs` 的全部 45 个；MCP 客户端（WorkBuddy / Claude / Cursor 等）填上面的 URL 即可，只监听本机
- 另有简单 HTTP 接口：`GET /api/tools`（工具清单 + JSON Schema）、`POST /api/invoke`（`{name, params}`）

打包与发布：

| 脚本 | 作用 |
|------|------|
| `tools/pack-app.sh` | 组装 `.app`（`--without-media` 只测运行时裁剪；`--shell` 只打外壳） |
| `tools/make-runtime-pack.sh` | 打运行时组件包，默认 ARM，`TT_ARCH=x64 BIN_SRC=.build/x64-bin` 打 Intel |
| `tools/build-pyworker.sh` | 用 PyInstaller 冻结 `tools/pyworker.py` |
| `tools/slim-ffmpeg.sh` | 去掉 ffmpeg 调试符号瘦身 |
| `tools/publish-gitee.sh` | 上传清单与组件包到 Gitee Release |

注意：运行 `pack-app.sh` 时会裁掉 `playwright`，但必须保留
`@modelcontextprotocol/sdk`、`@hono/node-server`、`hono`、`ajv`/`ajv-formats`、`zod-to-json-schema`、
`zod` 的 v3 与 v4-mini 入口，以及 `@openclaw-cn/toutiao-ops` CLI 的 `commander`/`marked`，
否则 `/mcp` 或走 CLI 的 15 个工具会报 `Cannot find module`。

## 浏览器内核：两套都要装

工作台的抓取用 `chromium_headless_shell-*`，而 CLI 发视频用完整 `chromium-*`
（playwright-extra 默认找 `Google Chrome for Testing.app`）。只装前者会报：

```
Executable doesn't exist at .../chromium-1255/chrome-mac-x64/Google Chrome for Testing.app/...
```

工作台「设置 → 浏览器组件 → 下载组件」（`/api/browser/install`）现在会同时下载并校验这两套，
约 300MB，组件 level 6。老客户端可把 `tools/fix-client-browser.command` 发给对方双击运行，
它会用安装包内置 Node 与 playwright-core CLI 补齐两套内核；完成后需退出并重新打开小精灵。

## SKILL.md 与 MCP 的关系

`SKILL.md` 是给 AI 客户端看的技能说明（工作流程、登录前提、风控注意点），**运行时不是必需**：
MCP 协议自带工具名、描述和参数 schema，任何 MCP 客户端连上 `/mcp` 即可调用全部工具。
但把它随仓库发布/装成技能，AI 会更清楚「先登录再发布」「哪些操作会触发风控」这类经验，效果明显更好。
