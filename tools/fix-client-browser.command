#!/bin/bash
# 修复「发视频提示 Executable doesn't exist at .../chromium-1255/.../Google Chrome for Testing.app」
#
# 原因：工作台的「下载组件」老版本只装了无头内核（chrome-headless-shell），
#       而 @openclaw-cn/toutiao-ops 发视频用的是完整 Chromium，两套缺一不可。
#
# 用法：把本文件发给客户，双击运行；或终端执行 bash fix-client-browser.command
# 说明：只下载浏览器到 ~/.toutiao-ops/browsers，不动账号数据和聊天记录。

set -e
RT="$HOME/Library/Application Support/com.toutiao.sprite/runtime"
NODE="$RT/bin/node/node"
CLI="$RT/node_modules/playwright-core/cli.js"

if [ ! -x "$NODE" ]; then
  echo "找不到小精灵内置 Node：$NODE"
  echo "请先打开一次「头条小精灵」，等组件下载完成后再运行本脚本。"
  exit 1
fi
if [ ! -f "$CLI" ]; then
  echo "找不到 playwright-core CLI：$CLI"
  echo "组件不完整，请删除 ~/Library/Application Support/com.toutiao.sprite/runtime 后重启小精灵。"
  exit 1
fi

DIR="${TT_BROWSERS_DIR:-$HOME/.toutiao-ops/browsers}"
mkdir -p "$DIR"

export PLAYWRIGHT_BROWSERS_PATH="$DIR"
export PLAYWRIGHT_DOWNLOAD_HOST="${PLAYWRIGHT_DOWNLOAD_HOST:-https://cdn.npmmirror.com/binaries/playwright}"

echo "浏览器组件目录：$DIR"
echo "下载源：$PLAYWRIGHT_DOWNLOAD_HOST"
echo "正在安装 Chromium + Headless Shell（约 300MB，一次即可）…"
echo

# install chromium 默认会同时装 chromium 与 chromium-headless-shell
"$NODE" "$CLI" install chromium --no-progress ${1:-}

echo
REV=$("$NODE" -e "const j=require('$RT/node_modules/playwright-core/browsers.json');process.stdout.write(j.browsers.find(b=>b.name==='chromium').revision)")
ARCH=$([ "$(uname -m)" = "arm64" ] && echo mac-arm64 || echo mac-x64)
FULL="$DIR/chromium-$REV/chrome-$ARCH/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
HEAD="$DIR/chromium_headless_shell-$REV/chrome-headless-shell-$ARCH/chrome-headless-shell"

ok=1
[ -x "$FULL" ] && echo "✓ 完整 Chromium：$FULL" || { echo "✗ 缺完整 Chromium：$FULL"; ok=0; }
[ -x "$HEAD" ] && echo "✓ 无头内核：$HEAD" || { echo "✗ 缺无头内核：$HEAD"; ok=0; }

if [ "$ok" = "1" ]; then
  echo
  echo "全部就绪。请完全退出小精灵再重新打开（后端要重启才能用新内核），再发一次视频。"
else
  echo
  echo "有组件没装好。可换下载源后重试，例如："
  echo "  PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.playwright.dev bash \"$0\""
  exit 2
fi
