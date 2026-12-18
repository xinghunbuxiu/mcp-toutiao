/**
 * CLI 浏览器补丁：让 @openclaw-cn/toutiao-ops 的 launchBrowser
 * 1) 使用正常 Chrome UA，避免无头被风控踢到登录页；
 * 2) 持久 profile 自续期优先，只在无有效登录 cookie 时才从 state.json 引导，
 *    避免旧快照覆盖服务端续期后的新 cookie（会话频繁过期的根因）。
 *
 * npm install 之后需要重新运行本脚本（node patch-cli.mjs）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(__dirname, 'node_modules', '@openclaw-cn', 'toutiao-ops', 'src', 'browser.js');

// ── 补丁 A：视频发布页标题框选择器（平台改版 2026-12-16）──
// 头条把占位符从「请输入 1～30 个字符」改成「请输入 0～30 个字符」，
// 精确匹配会超时，改为宽松匹配兼容新旧版本。幂等，同步三份副本。
const videoTargets = [
  path.join(__dirname, 'node_modules', '@openclaw-cn', 'toutiao-ops', 'src', 'publish-video.js'),
  path.join(__dirname, 'src-tauri', 'target', 'release', 'node_modules', '@openclaw-cn', 'toutiao-ops', 'src', 'publish-video.js'),
  path.join(__dirname, 'src-tauri', 'target', 'debug', 'node_modules', '@openclaw-cn', 'toutiao-ops', 'src', 'publish-video.js'),
];
let videoPatched = 0;
for (const vt of videoTargets) {
  if (!existsSync(vt)) continue;
  let vs = readFileSync(vt, 'utf8');
  if (vs.includes('input[placeholder*="个字符"]')) continue;
  if (vs.includes('input[placeholder="请输入 1～30 个字符"]')) {
    vs = vs.replace('input[placeholder="请输入 1～30 个字符"]', 'input[placeholder*="个字符"]');
    writeFileSync(vt, vs);
    videoPatched++;
  }
}
if (videoPatched) console.log(`视频标题框选择器补丁：已修复 ${videoPatched} 份副本`);

if (!existsSync(target)) { console.error('找不到 CLI browser.js，请先 npm install'); process.exit(1); }
let src = readFileSync(target, 'utf8');

if (src.includes('CLI_SESSION_REUSE_PROFILE')) {
  console.log('新会话补丁已存在，无需重复执行');
  process.exit(0);
}

// 旧补丁存在则先移除旧注入块（从注释锚点到 grantPermissions 之前）
const oldStart = src.indexOf('  // 注入工作台保存的登录态');
if (oldStart >= 0) {
  const anchor = '  // 预先拒绝地理位置等权限';
  const anchorPos = src.indexOf(anchor, oldStart);
  if (anchorPos > oldStart) src = src.slice(0, oldStart) + src.slice(anchorPos);
  // 旧的 import 可能缺 appendFileSync
  src = src.replace(
    "import { mkdirSync, readFileSync, existsSync } from 'fs';",
    "import { mkdirSync, readFileSync, existsSync, appendFileSync } from 'fs';"
  );
}

// 1. import fs 方法（原始包）
src = src.replace(
  "import { mkdirSync } from 'fs';",
  "import { mkdirSync, readFileSync, existsSync, appendFileSync } from 'fs';"
);

// 2. 启动参数 + UA
if (!src.includes('NORMAL_UA')) {
  src = src.replace(
    `  '--disable-infobars',
];`,
    `  '--disable-infobars',
  '--window-position=-2400,-2400',
];

const NORMAL_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';`
  );
  src = src.replace(
    `    headless,
    viewport: DEFAULT_VIEWPORT,`,
    `    headless,
    userAgent: NORMAL_UA,
    viewport: DEFAULT_VIEWPORT,`
  );
}

// 3. 新会话注入逻辑
const injection = `  // 会话主体是持久 profile（服务端 Set-Cookie 会持续续期并落盘）。
  // 只有当 profile 无有效登录 cookie 时，才从 state.json 引导一次；
  // 否则会用过期的旧快照冲掉续期后的新 cookie，反而造成"频繁过期"。
  const stateFile = join(getAccountDir(opts.account), 'state.json');
  const healthLog = join(BASE_DIR, 'session-health.log');
  const logSession = (event, detail = '') => {
    try {
      appendFileSync(healthLog, \`[\${new Date().toLocaleString('zh-CN', { hour12: false })}] \${event}\${detail ? ' ' + detail : ''}\\n\`);
    } catch {}
  };
  const now = Math.floor(Date.now() / 1000);
  const LOGIN_KEYS = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt', 'sid_ucp_v1', 'sid_guard'];
  let profileCookies = [];
  try { profileCookies = await context.cookies(); } catch {}
  const profileLive = profileCookies.some(
    (c) => LOGIN_KEYS.includes(c.name) && String(c.domain).includes('toutiao') && (c.expires === -1 || c.expires > now)
  );

  if (profileLive) {
    logSession('CLI_SESSION_REUSE_PROFILE', \`live_cookies=\${profileCookies.length}\`);
  } else if (existsSync(stateFile)) {
    try {
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      const cookies = (state.cookies || []).filter((c) => c.expires === -1 || c.expires > now);
      if (cookies.length) await context.addCookies(cookies).catch(() => {});
      for (const o of state.origins || []) {
        if (!o.localStorage || !o.localStorage.length) continue;
        const pairs = o.localStorage.map((kv) => [kv.name, kv.value]);
        await context.addInitScript(
          ([origin, list]) => {
            try {
              if (location.origin !== origin) return;
              for (const [k, v] of list) localStorage.setItem(k, v);
            } catch {}
          },
          [o.origin, pairs]
        );
      }
      logSession('CLI_SESSION_BOOTSTRAP', \`injected=\${cookies.length} from state.json\`);
    } catch {}
  } else {
    logSession('CLI_SESSION_NO_STATE', '无登录态，等待扫码');
  }

`;

const anchor = '  // 预先拒绝地理位置等权限';
if (src.includes(anchor)) src = src.replace(anchor, injection + anchor);
else console.warn('警告：未找到注入锚点，请检查 CLI 版本');

writeFileSync(target, src);
console.log('新会话补丁应用成功：持久 profile 优先，state.json 仅在无登录态时引导');
