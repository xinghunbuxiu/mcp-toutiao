#!/bin/sh
# 把 video-compose.py / audio-build.py / whitenoise.py 冻结成一个 9MB 的单文件
# bin/pyworker，替代 44MB 的完整 Python 运行时（安装包里不再需要 bin/python）。
#
# 用法：sh tools/build-pyworker.sh
# 前置：构建机上有 python3 + pyinstaller（pip install pyinstaller）
#      运行机不需要任何 Python。
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PY=${PYTHON:-python3}

"$PY" -c "import PyInstaller" 2>/dev/null || {
  echo "缺少 pyinstaller，先执行： $PY -m pip install pyinstaller" >&2
  exit 1
}

echo "→ 冻结合成脚本为 bin/pyworker"
"$PY" -m PyInstaller --onefile --name pyworker \
  --add-data "$ROOT/video-compose.py:." \
  --add-data "$ROOT/lib/audio-build.py:lib" \
  --add-data "$ROOT/lib/whitenoise.py:lib" \
  --hidden-import wave --hidden-import re --hidden-import shutil \
  --hidden-import tempfile --hidden-import random \
  --distpath "$ROOT/bin" --workpath "$ROOT/.build/pyi" --specpath "$ROOT/.build/pyi" \
  --clean --noconfirm "$ROOT/tools/pyworker.py" >/dev/null

chmod +x "$ROOT/bin/pyworker"
echo "  ✓ $(du -h "$ROOT/bin/pyworker" | cut -f1)  $ROOT/bin/pyworker"

echo "→ 自检三个子命令"
TT_BUNDLE_ROOT="$ROOT" "$ROOT/bin/pyworker" noise --list >/dev/null && echo "  ✓ noise"
TT_BUNDLE_ROOT="$ROOT" "$ROOT/bin/pyworker" audio --lines "自检" --duration 3 --out /tmp/.pyw-selfcheck.wav >/dev/null \
  && echo "  ✓ audio" || echo "  ! audio（系统无中文语音时会失败，不影响出片）"
rm -f /tmp/.pyw-selfcheck.wav
