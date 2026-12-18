// 运行期可执行文件定位（跨平台、零外部依赖）
//
// 目标：外部用户装完安装包，机器上一不用装 Node、二不用装 Python、三不用装 ffmpeg。
// 这三样都随包分发，这里统一负责找到它们：
//   Node    bin/node/{node|node.exe}       —— 由 Rust 侧启动 server.mjs 时用
//   Python  bin/python/bin/python3(.exe)   —— 图文配乐视频、音层合成
//   ffmpeg  bin/ffmpeg/{ffmpeg|ffmpeg.exe} —— 出片
//
// 查找顺序：环境变量 → 包内 bin/ → 系统 PATH（兜底，包不完整时才走到）。

import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

/** 包内 Python。找不到返回 null（调用方决定如何降级）。 */
export function resolvePython(root) {
  const env = process.env.PYTHON_BIN;
  if (env && fs.existsSync(env)) return env;
  const candidates = [
    path.join(root, 'bin', 'python', 'bin', IS_WIN ? 'python.exe' : 'python3.13'),
    path.join(root, 'bin', 'python', 'bin', IS_WIN ? 'python.exe' : 'python3'),
    path.join(root, 'bin', 'python', 'python.exe'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

/** 包内 Python，找不到就退回系统 python3（开发机用）。 */
export function pythonOrFallback(root) {
  return resolvePython(root) || 'python3';
}

// 本地合成脚本入口：打包后优先用冻结的单文件 bin/pyworker（≈12MB），
// 不再随包附带 44MB 的完整 Python 运行时；开发机仍可直接跑源码。
const PY_MODES = {
  compose: 'video-compose.py',
  audio: path.join('lib', 'audio-build.py'),
  noise: path.join('lib', 'whitenoise.py'),
};

/**
 * 返回 { cmd, argv, env }，直接喂给 spawn/execFileSync。
 * mode: compose | audio | noise
 */
export function pyInvocation(root, mode, args = []) {
  const script = PY_MODES[mode];
  if (!script) throw new Error(`未知合成模式：${mode}`);
  const env = { ...process.env, TT_BUNDLE_ROOT: root };
  const worker = path.join(root, 'bin', 'pyworker');
  let ok = false;
  try { ok = fs.existsSync(worker); } catch {}
  if (ok) return { cmd: worker, argv: [mode, ...args], env };
  return { cmd: pythonOrFallback(root), argv: [path.join(root, script), ...args], env };
}

/** 兼容旧调用：只要可执行文件路径（不带子命令）。 */
export function composeCmd(root) {
  const worker = path.join(root, 'bin', 'pyworker');
  try { if (fs.existsSync(worker)) return worker; } catch {}
  return pythonOrFallback(root);
}
