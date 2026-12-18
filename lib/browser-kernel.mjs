/**
 * 浏览器内核解析：优先包内 → 用户已下载 → 系统 Chrome/Edge → 提示按需下载
 *
 * 背景：浏览器内核体积大，从安装包剥离，按下面顺序找：
 *   1) 安装包内 bin/browsers           —— 全量包/开发机，零配置
 *   2) ~/.toutiao-ops/browsers         —— 用户点"下载浏览器组件"后放这儿
 *   3) 系统已装 Google Chrome / Edge   —— 复用，不下载、不占额外空间
 *   4) 都没有 → 抛 NO_BROWSER，调用方给中文提示 + 下载入口
 *
 * 两套内核缺一不可：
 *   chromium_headless_shell-* —— 工作台自己的抓取/快照（headless）
 *   chromium-*                —— @openclaw-cn/toutiao-ops CLI 的发布流程
 *                                 （playwright-extra 默认走完整 Chrome for Testing，
 *                                   只有 headless shell 会报 "Executable doesn't exist at
 *                                   .../chromium-1255/chrome-mac-x64/Google Chrome for Testing.app"）
 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const IS_WIN = process.platform === 'win32';

/** 包内内核目录（打包时可能不存在） */
export function bundledKernelDir(bundleRoot) {
  const d = join(bundleRoot || '', 'bin', 'browsers');
  return existsSync(d) ? d : null;
}

/** 用户可写内核目录：下载组件解压到这里 */
export function userKernelDir() {
  return process.env.TT_BROWSERS_DIR || join(homedir(), '.toutiao-ops', 'browsers');
}

/** 目录里是否有一套完整内核（含 chromium 子目录与可执行文件） */
export function kernelReady(dir) {
  if (!dir || !existsSync(dir)) return false;
  try {
    const subs = readdirSync(dir).filter((n) => /^chromium/.test(n));
    return subs.some((name) => {
      const base = join(dir, name);
      const exe = IS_WIN
        ? join(base, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe')
        : platformExe(base);
      return existsSync(exe);
    });
  } catch {
    return false;
  }
}

function platformExe(base) {
  const arch = process.arch === 'arm64' ? 'mac-arm64' : 'mac-x64';
  return join(base, 'chrome-headless-shell-' + arch, 'chrome-headless-shell');
}

/** CLI 发视频用的完整 Chrome for Testing 是否就绪 */
export function fullChromiumReady(dir) {
  if (!dir || !existsSync(dir)) return false;
  try {
    return readdirSync(dir).some((name) => {
      if (!/^chromium-\d+$/.test(name)) return false;
      const base = join(dir, name);
      if (IS_WIN) return existsSync(join(base, 'chrome-win64', 'chrome.exe'));
      if (process.platform === 'darwin') {
        return existsSync(join(base, process.arch === 'arm64' ? 'chrome-mac-arm64' : 'chrome-mac-x64',
          'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'));
      }
      return existsSync(join(base, process.arch === 'arm64' ? 'chrome-linux-arm64' : 'chrome-linux64', 'chrome'));
    });
  } catch {
    return false;
  }
}

/** 系统自带浏览器（复用，零下载）。TT_NO_SYSTEM_BROWSER=1 可禁用（机房/受管机器只允许随包内核）。 */
export function systemChrome() {
  if (process.env.TT_NO_SYSTEM_BROWSER === '1') return null;
  if (process.platform !== 'darwin') {
    if (IS_WIN) {
      const cands = [
        join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        join(process.env['PROGRAMFILES'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      ];
      return cands.find((p) => existsSync(p)) || null;
    }
    return null;
  }
  const cands = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  return cands.find((p) => existsSync(p)) || null;
}

/**
 * 决策：返回 { mode, dir?, executablePath?, label }
 *   mode = 'bundled' | 'downloaded'   → 交给 Playwright 用 PLAYWRIGHT_BROWSERS_PATH
 *   mode = 'system'                   → 用 executablePath 复用系统浏览器
 *   mode = 'missing'                  → 需要下载
 */
export function resolveKernel(bundleRoot) {
  const bundled = bundledKernelDir(bundleRoot);
  if (kernelReady(bundled)) return { mode: 'bundled', dir: bundled, label: '随包内核' };

  const user = userKernelDir();
  if (kernelReady(user)) return { mode: 'downloaded', dir: user, label: '已下载组件' };

  const sys = systemChrome();
  if (sys) return { mode: 'system', executablePath: sys, label: '系统浏览器' };

  return { mode: 'missing', label: '未安装' };
}

/**
 * 启动参数补充：system 模式给 executablePath，其余交给 PLAYWRIGHT_BROWSERS_PATH。
 * 直接把这段展开进 launchPersistentContext 的 options 里即可。
 */
export function launchExtras(bundleRoot) {
  const k = resolveKernel(bundleRoot);
  if (k.mode === 'system') {
    return {
      executablePath: k.executablePath,
      // 系统 Chrome 不接受 Playwright 的部分默认开关，保持最小干预
      args: ['--no-first-run', '--no-default-browser-check'],
    };
  }
  if (k.mode === 'missing') {
    const err = new Error('NO_BROWSER: 自动发布需要浏览器内核，当前未安装');
    err.code = 'NO_BROWSER';
    err.needDownload = true;
    throw err;
  }
  return {};
}

/** 给前端/接口用的状态（不抛错） */
export function kernelStatus(bundleRoot) {
  const k = resolveKernel(bundleRoot);
  let sizeMB = 0;
  if (k.dir) {
    try {
      sizeMB = Math.round(dirSize(k.dir) / 1048576);
    } catch {
      sizeMB = 0;
    }
  }
  const dirs = [bundledKernelDir(bundleRoot), userKernelDir()].filter(Boolean);
  const fullReady = dirs.some(fullChromiumReady);
  return {
    mode: k.mode,
    label: k.label,
    path: k.dir || k.executablePath || null,
    sizeMB,
    fullReady,
    needsDownload: k.mode === 'missing' || !fullReady,
  };
}

function dirSize(dir) {
  let total = 0;
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else total += st.size;
    }
  };
  walk(dir);
  return total;
}

export function ensureUserKernelDir() {
  const d = userKernelDir();
  mkdirSync(d, { recursive: true });
  return d;
}
