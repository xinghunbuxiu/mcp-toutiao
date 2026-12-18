#!/bin/sh
# 把整个「后端运行时」打成一个可分发的 tar.gz，供首次启动时按需下载。
#
# 用法： sh tools/make-runtime-pack.sh [输出目录]
# 产出： <输出目录>/toutiao-runtime-<版本>.tar.gz
#        <输出目录>/runtime.json          （外壳读取的清单：版本/url/sha256/大小）
#
# 说明：直接复用 pack-app.sh 的裁剪流程（node strip、ffmpeg 脱库、node_modules 瘦身），
# 保证「随包」和「按需下载」两条路拿到的是同一份产物，不会出现两套体积口径。
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-"$ROOT/dist/runtime"}
# 压缩时会 cd 进资源目录，相对路径会失效，统一转成绝对路径
case "$OUT" in /*) ;; *) OUT="$(pwd)/$OUT";; esac
VER=$(date +%Y-%m-%d-%H%M%S)
# TT_ARCH=x64 时生成 Intel 专用组件包与清单（runtime-x64.json），
# Apple Silicon 保持原名不变；组件目录用 BIN_SRC 指定 x64 版本。
if [ "${TT_ARCH:-arm64}" = "x64" ]; then
  NAME="toutiao-runtime-x64-$VER.tar.gz"
  MANIFEST="runtime-x64.json"
else
  NAME="toutiao-runtime-$VER.tar.gz"
  MANIFEST="runtime.json"
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "→ 用 pack-app.sh 生成一份已裁剪的运行时（不含素材本体）"
# TT_SOURCE 指向正式分发地址（Gitee Release 根），会写进包内的
# runtime-source.txt 与 assets/media-source.txt，客户端据此下载组件与素材。
if [ -n "$TT_SOURCE" ]; then
  sh "$ROOT/tools/pack-app.sh" --without-media --source "$TT_SOURCE" "$TMP/build" > "$TMP/pack.log" 2>&1 \
    || { echo "打包失败，最后 20 行："; tail -20 "$TMP/pack.log"; exit 1; }
else
  sh "$ROOT/tools/pack-app.sh" --without-media "$TMP/build" > "$TMP/pack.log" 2>&1 \
    || { echo "打包失败，最后 20 行："; tail -20 "$TMP/pack.log"; exit 1; }
fi
tail -4 "$TMP/pack.log"

RES="$TMP/build/头条小精灵.app/Contents/Resources"

# 组件能力版本：外壳里 REQUIRED_RUNTIME_LEVEL 比它高就会静默重装一次。
# 4 = 修矩阵批量校验/daysLeft 会话cookie/浏览器链（3 = 补齐顶层脚本）。
# 5 = 桌面端 /mcp 端点（MCP SDK + CLI 运行时依赖进包）。
# 6 = 浏览器组件下载补齐完整 Chromium（CLI 发视频必需，只有 headless shell 会报 Executable doesn't exist）。
printf '6\n' > "$RES/.runtime-level"
[ -d "$RES" ] || { echo "没有生成 Resources，退出"; exit 1; }

mkdir -p "$OUT"
echo "→ 压缩运行时"
# 用 gzip：macOS 自带 bsdtar 可直接解，无需额外依赖
( cd "$RES" && tar czf "$OUT/$NAME" . )

SIZE=$(stat -f%z "$OUT/$NAME")
HASH=$(shasum -a 256 "$OUT/$NAME" | awk '{print $1}')
SIZE_MB=$(echo "scale=1; $SIZE/1048576" | bc)

cat > "$OUT/$MANIFEST" <<JSON
{
  "version": "$VER",
  "file": "$NAME",
  "size": $SIZE,
  "sizeMB": $SIZE_MB,
  "sha256": "$HASH"
}
JSON

echo
echo "完成： $OUT/$NAME  (${SIZE_MB}MB)"
echo "sha256: $HASH"
echo "清单： $OUT/$MANIFEST"
