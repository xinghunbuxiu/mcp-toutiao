---
name: 头条养号自动化
description: 今日头条创作者账号自动化运营。支持扫码登录与会话注入、微头条/视频草稿箱排队发布（3~8 分钟一条、静默无头）、文章视频微头条发布、作品与评论管理、粉丝/作品/收益数据分析、创作灵感与热点获取。当需要运营头条号、自动发草稿、跑数据或管理评论时使用。
version: 2.0.0
icon: 📰
metadata:
  requires:
    bins:
      - node
---

# 头条养号自动化技能

基于 [toutiao-ops](https://github.com/mf-yang/toutiao-ops) CLI 的增强封装，解决原 CLI 的两个硬伤：**登录态不持久**（无头模式永远未登录）、**无法从草稿箱发布**。

## 统一工具协议（唯一数据源）

**`protocol.mjs` 是全部能力的唯一定义源**。MCP server、网页工作台、脚本都从这一份协议生成，不再有重复定义。

### 协议结构

每个工具在 `TOOLS` 里声明三要素：

| 字段 | 作用 |
|------|------|
| `group` / `label` / `description` | 元数据：分组、中文名、描述（前端渲染 + MCP description） |
| `schema` | zod 参数定义（MCP 校验 + 自动生成 JSON Schema 给网页） |
| `run(params)` | 执行逻辑，统一返回 `{ ok, data, error }` |

### 对外 API（消费方）

```js
import { TOOLS, invokeTool, listTools, checkProtocol, schemaShape } from './protocol.mjs';

invokeTool(name, params)  // 统一调用：先按 schema 校验，再执行
listTools(withSchema)     // 工具清单（含 JSON Schema，供网页动态渲染表单）
checkProtocol()           // 自检：字段完整性 + schema 可转换性
schemaShape(name)         // MCP 注册所需的 zod shape
```

HTTP 接口：`/api/tools`（协议清单 + 自检结果）、`/api/invoke`（统一调用入口）。

### 扩展方式（重要）

**新增/修改工具只改 `protocol.mjs` 一处**：
1. 在 `TOOLS` 里加一项，写全三要素
2. MCP server（`index.js`）遍历协议自动注册，网页工具清单和动态表单自动生成
3. 跑 `node --input-type=module -e "import('./protocol.mjs').then(m=>console.log(m.checkProtocol()))"` 自检

不要在 `index.js` / `tools-bridge.mjs` / `server.mjs` 里新增工具定义——它们只是协议的消费/适配层。`tools-bridge.mjs` 已退化为 re-export 兼容层。

### 1. 会话注入（解决无头未登录）

头条的登录 cookie 不落盘，进程一关就丢。本技能改为：

- `capture-state.mjs`：有头浏览器登录后，把 cookies + localStorage 存到 `~/.toutiao-ops/accounts/default/state.json`
- `lib/session.mjs`：每次启动时把 state.json 注入无头浏览器（addCookies + addInitScript 写 localStorage），并把 UA 伪装成正常 Chrome（原来暴露 `HeadlessChrome` 会被风控踢出）

失效表现：日志出现 `SESSION_INVALID`，此时跑一次 `node node_modules/@openclaw-cn/toutiao-ops/index.js auth login` 扫码即可。

### 2. 草稿箱排队发布

`draft-queue.mjs` 静默（无头、窗口移到屏幕外）轮询草稿箱，按 3~8 分钟随机间隔逐条发布：

- 自动跳过涉政/涉台等敏感题材（`SKIP_PATTERNS`）
- 自动跳过重复内容
- 草稿空了每 5 分钟轮询一次，不占前台
- 每次发布后刷新 state.json

```bash
node draft-queue.mjs                # 常驻
node draft-queue.mjs --once         # 只发一条
node draft-queue.mjs --list         # 只看草稿
node draft-queue.mjs --max 5        # 发 5 条退出
```

日志：`~/.toutiao-ops/publish-queue.log`

## 脚本清单

| 文件 | 作用 |
|------|------|
| `protocol.mjs` | **统一工具协议（唯一数据源，20 个工具的三要素定义）** |
| `index.js` | MCP server（遍历协议自动注册，不再定义工具） |
| `tools-bridge.mjs` | 兼容层（re-export 协议，勿在此新增工具） |
| `dashboard.html` / `server.mjs` | 网页控制面板（双击 `start-dashboard.command` 启动） |
| `draft-queue.mjs` | 草稿箱排队发布器 |
| `lib/session.mjs` | 登录态保存/注入、浏览器启动 |
| `capture-state.mjs` | 登录后抓取并保存会话 |
| `verify.mjs` | 风控验证辅助（抖音扫码解封） |
| `publish-draft.mjs` | 单条草稿发布（调试用） |
| `start-queue.command` | 双击启动常驻队列 |
| `comment-tools.mjs` | 评论互动工具（注入会话版，拉取/点赞/回复） |
| `daily-report.mjs` | 数据日报（注入会话版，抓作品/粉丝/收益三页 DOM 指标） |

## 评论互动

CLI 自带的 `comment` 命令拿不到评论（会话不落盘），必须用 `comment-tools.mjs`：

```bash
# 拉取评论（自动区分自己发的 / 粉丝 / 垃圾刷评）
node comment-tools.mjs --list

# 点赞（参数为评论内容片段）
node comment-tools.mjs --like "好听"

# 回复（回复入口可能是文字按钮，也可能是评论图标，脚本已兼容）
node comment-tools.mjs --reply "好听" --content "谢谢支持！"
```

互动原则：只回复真实粉丝评论，跳过营销号批量祝福语；每条每天最多互动一次。

已配置每日自动化「头条每日评论互动」，每天 20:00 自动执行。

## MCP 工具

账号：`toutiao_auth_check / login / logout / list`
发布：`toutiao_publish_article / video / weitoutiao`
草稿：`toutiao_draft_list`、`toutiao_draft_publish`、`toutiao_queue_log`
管理：`toutiao_content_list`、`toutiao_comment_list / reply / like / stick / hide / article`

`toutiao_content_list` 直连要点（2026-12-09 实测）：
- 图文 `category=mp_article` 一页到底（本账号 10 条）；微头条 `category=mp_wtt` + `offset_mode=2` 游标翻页，共 125 条。
- `fetch_all: true` 一次拉全量微头条（3 次请求约 4 秒，`type=all` 时连图文一起返回 135 条）。
- 注意：`category=weitoutiao` 是**全网推荐流**（返回别人的内容，永远翻不完），不要再用。

评论互动全部已改为 HTTP 直连（不走浏览器，200~500ms）：
- 接口：点赞 `/mp/agw/comment/digg` vs `/cancel_digg`、回复 `/mp/agw/comment/action`、置顶 `/stick` vs `/unstick`、删除 `/hide`、按作品看评论 `/article_comment_list`、二级回复 `/dongtai_list`。均为 POST form-urlencoded，无签名。
- `comment_id` 参数支持「内容片段」或「真实评论 ID」，内部会先扫最近 50 条评论定位（拿到 group_id / user_id / dongtai_id）。
- 坑：`article_info.group_id` 是 JSON number 已丢精度，必须用 `group_id_str`；`stick` 少传 `item_id` 会报「无效的参数」。
- `toutiao_comment_article` 传 `comment_id` 则返回该评论的二级回复，不传则返回整篇作品的评论。
- `/mp/agw/comment/ban`（拉黑）需账号开通对应权限，当前账号返回「您暂未开通相关权限」。
数据：`toutiao_analytics_works / fans / income / content_detail`、`toutiao_daily_report`（注入会话版，推荐）

注：CLI 的 `analytics` 命令在会话失效后会触发抖音扫码风控；`toutiao_daily_report` 走 state 注入，稳定可用。
灵感：`toutiao_inspiration`

## 使用前提

1. 首次需扫码登录，并把会话存成 state.json
2. 浏览器内核要装两套：工作台抓取用 `chromium_headless_shell-*`，CLI 发视频用完整 `chromium-*`。
   只装前者会报 `Executable doesn't exist at .../chromium-1255/.../Google Chrome for Testing.app`，
   去工作台「设置 → 浏览器组件 → 下载组件」补齐，或对老客户端发 `tools/fix-client-browser.command`。
3. 发布走真实浏览器流程，单条 1~3 分钟
4. 视频草稿发布按钮在 `/profile_v4/xigua/upload-video` 页面，需精确匹配「发布」按钮（避免命中「发布视频」标题）
