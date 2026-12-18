// ffmpeg 可执行文件定位（跨平台）
//
// 目标：用户机器上不装任何东西也能出片。所以 ffmpeg 随安装包分发，
// 各平台放自己那份二进制：
//   macOS   bin/ffmpeg/ffmpeg        （已重签，依赖收在 bin/ffmpeg/lib/）
//   Windows bin/ffmpeg/ffmpeg.exe
//   Linux   bin/ffmpeg/ffmpeg
//
// 查找顺序：环境变量 FFMPEG_BIN → app 资源目录 → 项目内 → PATH。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const PROBE = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

/**
 * @param {string} root 项目根目录（assemble 调用方传进来）
 * @returns {string} ffmpeg 路径，找不到就返回 'ffmpeg' 交给 PATH
 */
export function resolveFfmpeg(root) {
  const env = process.env.FFMPEG_BIN;
  if (env && fs.existsSync(env)) return env;

  const candidates = [
    // Tauri 打包后：<App>.app/Contents/Resources/ffmpeg/ffmpeg
    path.join(root, '..', 'Resources', 'ffmpeg', EXE),
    // 各平台二进制放各自子目录，一套代码包同时带 mac/win 两份也不会互相覆盖
    path.join(root, 'bin', 'ffmpeg', process.platform === 'win32' ? 'win-x64' : 'mac-arm64', EXE),
    path.join(root, 'bin', 'ffmpeg', EXE),
    path.join(root, 'bin', 'ffmpeg', 'ffmpeg'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return 'ffmpeg';
}

export function resolveFfprobe(root) {
  const env = process.env.FFPROBE_BIN;
  if (env && fs.existsSync(env)) return env;
  const dir = path.dirname(resolveFfmpeg(root));
  const c = path.join(dir, PROBE);
  return fs.existsSync(c) ? c : 'ffprobe';
}
