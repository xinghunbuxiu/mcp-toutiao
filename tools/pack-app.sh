#!/bin/sh
# 组装可独立分发的 .app：把运行期需要的所有东西按 server.mjs 的相对路径摆进 Contents/Resources。
#
# 用法：
#   sh tools/pack-app.sh                     # 默认 dist/，素材随包（全量包）
#   sh tools/pack-app.sh --without-media     # 不含素材本体，靠「素材源」按需同步（瘦包）
#   sh tools/pack-app.sh --with-browser      # 额外带 217MB 浏览器内核（离线全功能包）
#   sh tools/pack-app.sh --shell --source http://192.168.1.20:18800/runtime
#                                            # 外壳包：只带界面，后端组件首次启动按需下载
#   sh tools/pack-app.sh --without-media /tmp/out
#
# 体积约定：Chromium 内核默认不打进包。运行期按「包内 → 已下载 → 系统 Chrome」顺序找，
# 都没有时界面提示一键下载（约 90MB 传输）。这样安装包从 453M 降到约 200M。
#
# 前置：先跑 cargo build --release（src-tauri/target/release/toutiao-sprite 必须是最新的）
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)

WITHOUT_MEDIA=0
WITH_BROWSER=0
SHELL_ONLY=0
RUNTIME_SRC=""
MEDIA_SRC=""
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --without-media) WITHOUT_MEDIA=1 ;;
    --with-browser) WITH_BROWSER=1 ;;
    --shell) SHELL_ONLY=1 ;;
    --source) shift; RUNTIME_SRC="$1" ;;
    --media-source) shift; MEDIA_SRC="$1" ;;
    *) OUT="$1" ;;
  esac
  shift
done
OUT=${OUT:-"$ROOT/dist"}
APP="$OUT/头条小精灵.app"
BIN="$ROOT/src-tauri/target/release/toutiao-sprite"
# 组件目录默认用工作区的 bin/（arm64）；交叉打 Intel 包时用 BIN_SRC 指向 x64 组件目录
BIN_SRC=${BIN_SRC:-"$ROOT/bin"}

if [ ! -x "$BIN" ]; then
  echo "缺少 release 二进制：$BIN" >&2
  echo "请先执行： cd src-tauri && cargo build --release" >&2
  exit 1
fi

# 瘦包依赖素材清单判断「缺什么」，没有清单就没法同步
if [ "$WITHOUT_MEDIA" = "1" ] && [ ! -f "$ROOT/assets/media-index.json" ]; then
  echo "缺少 assets/media-index.json，先跑： node tools/make-media-index.mjs" >&2
  exit 1
fi

echo "→ 清理旧包"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

echo "→ 可执行文件与描述文件"
cp "$BIN" "$APP/Contents/MacOS/toutiao-sprite"
chmod +x "$APP/Contents/MacOS/toutiao-sprite"
cp "$ROOT/src-tauri/Info.plist" "$APP/Contents/Info.plist" 2>/dev/null || \
  cp "$ROOT/头条小精灵-Tauri.app/Contents/Info.plist" "$APP/Contents/Info.plist"
cp "$ROOT/src-tauri/icons/icon.icns" "$APP/Contents/Resources/icon.icns"
printf 'APPL????' > "$APP/Contents/PkgInfo"

R="$APP/Contents/Resources"

# ── 外壳模式：只带界面，后端组件（node/ffmpeg/pyworker/脚本）首次启动按需安装 ──
if [ "$SHELL_ONLY" = "1" ]; then
  echo "→ 外壳模式：后端组件不进包，首次启动从分发源安装"
  cp -R "$ROOT/sprite-web" "$R/"
  # 工作台页面随外壳走：server.mjs 优先读 TT_UI_ROOT 下的这份，
  # 这样改界面不用重传 55MB 运行时包。
  cp "$ROOT/dashboard.html" "$R/"
  printf '%s\n' "${RUNTIME_SRC:-http://127.0.0.1:18800/runtime}" > "$R/runtime-source.txt"

  # 素材同步靠这三个小文件（合计约 16K），必须进包，否则「同步素材」直接报
  # 「安装包缺少素材清单」——之前这里漏了，外壳包一同步素材就失败。
  mkdir -p "$R/assets"
  [ -f "$ROOT/assets/media-index.json" ] && cp "$ROOT/assets/media-index.json" "$R/assets/"
  [ -f "$ROOT/assets/media-packs.json" ] && cp "$ROOT/assets/media-packs.json" "$R/assets/"
  # 素材源默认与运行时同址（同一个 release 根）；本地测试可用 --media-source 分开。
  if [ -z "$MEDIA_SRC" ]; then
    case "$RUNTIME_SRC" in
      */runtime) MEDIA_SRC="${RUNTIME_SRC%/runtime}/media" ;;
      "")        MEDIA_SRC="http://127.0.0.1:18800/media" ;;
      *)         MEDIA_SRC="$RUNTIME_SRC" ;;
    esac
  fi
  printf '%s\n' "$MEDIA_SRC" > "$R/assets/media-source.txt"

  strip -x "$APP/Contents/MacOS/toutiao-sprite" 2>/dev/null || true
  echo "→ 签名"
  sh "$ROOT/tools/sign-app.sh" "$APP"
  echo
  echo "完成： $APP  ($(du -sh "$APP" | cut -f1))  [外壳包·后端组件按需安装]"
  echo "下载源： $(cat "$R/runtime-source.txt")"
  echo "素材源： $(cat "$R/assets/media-source.txt")"
  echo "自检："
  [ -e "$R/sprite-web/firstrun.html" ] && echo "  ✓ sprite-web/firstrun.html" || echo "  ✗ 缺首次准备界面"
  [ -e "$R/sprite-web/index.html" ] && echo "  ✓ sprite-web/index.html" || echo "  ✗ 缺悬浮界面"
  [ -e "$R/assets/media-index.json" ] && echo "  ✓ assets/media-index.json" || echo "  ✗ 缺素材清单（同步素材会失败）"
  [ -e "$R/assets/media-packs.json" ] && echo "  ✓ assets/media-packs.json" || echo "  ! 缺整包清单（将回退逐文件同步，慢）"
  echo "  · 后端组件：不含（node/ffmpeg/pyworker/脚本，首次启动下载约 55MB）"
  echo "  · 生成组件包：sh tools/make-runtime-pack.sh"
  exit 0
fi

echo "→ 运行期文件（server.mjs 与它同级读取的所有资源）"
for f in index.js server.mjs dashboard.html protocol.mjs \
         strategy-executor.mjs strategy-engine.mjs strategy-review.mjs \
         auth-qr.mjs session-check.mjs snapshot.mjs \
         draft-queue.mjs comment-tools.mjs daily-report.mjs \
         activity-auto.mjs activity-tools.mjs \
         account-profile.mjs account-register.mjs \
         video-compose.py; do
  cp "$ROOT/$f" "$R/"
done
for d in lib node_modules sprite-web; do
  echo "   · $d"
  cp -R "$ROOT/$d" "$R/"
done
echo "   · bin（来源 $BIN_SRC）"
cp -R "$BIN_SRC" "$R/bin"

# ── 减重 1：浏览器内核不进包（默认） ──
if [ "$WITH_BROWSER" != "1" ]; then
  echo "   · 浏览器内核：不进包（运行期按需下载或用系统 Chrome）"
  rm -rf "$R/bin/browsers"
else
  echo "   · 浏览器内核：随包（约 206M）"
fi

# ── 减重 2：开发期才用的 node 包不进包 ──
# playwright（完整包，仅 _audit.mjs 用）。
# 注意：MCP SDK / @hono / hono / zod-to-json-schema / @openclaw-cn / commander / marked
# 必须保留——桌面端 /mcp（Streamable HTTP）对外提供全部工具，其中 15 个工具还要
# 调用 @openclaw-cn/toutiao-ops CLI；删掉会报 Cannot find module。
for p in playwright; do
  [ -e "$R/node_modules/$p" ] && rm -rf "$R/node_modules/$p"
done
# 嵌套依赖里同名的也清一遍
find "$R/node_modules" -maxdepth 3 -type d -name "playwright" -prune -exec rm -rf {} + 2>/dev/null || true
# .bin 里是指向被删包的断链，留着会让 codesign 校验报错；运行期不经过 .bin
rm -rf "$R/node_modules/.bin"

# ── 减重 2b：僵尸依赖与纯类型文件（2026-12-13，实测 -13M） ──
# hono / @hono/node-server 是 MCP Streamable HTTP transport 的运行期依赖，必须留着；
# commander / marked 是 toutiao-ops CLI 的依赖；zod-to-json-schema 是 MCP SDK 的依赖。
# ajv / ajv-formats / json-schema-typed / eventsource* 也是 MCP SDK 运行期依赖，保留；
# 下面这些才是不走 /mcp 时用不到的：express 全家桶（客户端/中间件才用）、jose（OAuth）等。
# 注意：fs-extra 不能删——它是 puppeteer-extra-plugin-user-data-dir 的依赖，
# 而后者是 stealth 反检测链的一环。删了会让 chromium.use(Stealth()) 崩，
# 导致所有走浏览器的操作（登录/发布/快照/活动）全部 NO_BROWSER（148K，留着）。
for p in express body-parser express-rate-limit jose qs \
         ip-address iconv-lite pngjs; do
  [ -e "$R/node_modules/$p" ] && rm -rf "$R/node_modules/$p"
done
# zod：根入口（v4/classic）、v3 兼容层、v4-mini 都是 MCP SDK 运行期要 import 的，
# 只清 TS 源码和顶层多语言包
for p in zod/src zod/locales; do
  [ -e "$R/node_modules/$p" ] && rm -rf "$R/node_modules/$p"
done
# 类型声明与 sourcemap 纯粹给编辑器用，运行时零作用（playwright-core/types 单独就有 1.9M）
rm -rf "$R/node_modules/playwright-core/types"
find "$R/node_modules" -type f \( -name "*.d.ts" -o -name "*.d.cts" -o -name "*.d.mts" -o -name "*.map" \) -delete 2>/dev/null || true
echo "   · node_modules 已裁剪：$(du -sh "$R/node_modules" | cut -f1)"

# ── 减重 3：Python 整体退场，改用 9MB 单文件 worker（44M → 9M） ──
if [ ! -x "$BIN_SRC/pyworker" ]; then
  echo "   · 缺少 $BIN_SRC/pyworker，正在冻结生成…"
  sh "$ROOT/tools/build-pyworker.sh"
  BIN_SRC="$ROOT/bin"
  cp -f "$ROOT/bin/pyworker" "$R/bin/pyworker"
fi
rm -rf "$R/bin/python"
echo "   · Python 运行时：不进包（改用 bin/pyworker $(du -h "$ROOT/bin/pyworker" | cut -f1)）"

# ── 减重 3b：ffmpeg 去掉只链接不调用的编码器/加密库（38M → 22M） ──
# 保留 libvpx / libdav1d（VP9、AV1 解码要用），只脱 x265/SvtAv1/vmaf/openssl
sh "$ROOT/tools/slim-ffmpeg.sh" "$R/bin/ffmpeg"
# ffprobe 在运行期没有任何调用点（lib/ffmpeg.mjs 只是留了 resolveFfprobe 函数），
# Intel 静态版 ffprobe 单独就有 81MB（压缩后 ~27MB），直接不进包以压小 x64 组件包、
# 避免大附件上传超时。
rm -f "$R/bin/ffmpeg/ffprobe"

# ── 减重 4：二进制去符号（签名在最后统一重做） ──
if [ -f "$R/bin/node/node" ]; then
  strip -x "$R/bin/node/node" 2>/dev/null || true
  echo "   · node 已 strip：$(du -h "$R/bin/node/node" | cut -f1)"
fi
# Rust 主程序带了 4 万个调试期符号，strip -x 后 7.3M → 5.3M
if [ -f "$APP/Contents/MacOS/toutiao-sprite" ]; then
  strip -x "$APP/Contents/MacOS/toutiao-sprite" 2>/dev/null || true
  echo "   · 主程序已 strip：$(du -h "$APP/Contents/MacOS/toutiao-sprite" | cut -f1)"
fi

if [ "$WITHOUT_MEDIA" = "1" ]; then
  echo "   · 素材：只带结构定义（manifest / baked-index / media-index / media-packs）"
  mkdir -p "$R/assets/baked" "$R/images"
  cp "$ROOT/assets/manifest.json" "$R/assets/"
  cp "$ROOT/assets/media-index.json" "$R/assets/"
  [ -f "$ROOT/assets/baked/index.json" ] && cp "$ROOT/assets/baked/index.json" "$R/assets/baked/"
  # 整包清单：客户端据此下 2 个整包（约 99MB）后解压，而不是逐个下 76 个文件
  if [ -f "$ROOT/assets/media-packs.json" ]; then
    cp "$ROOT/assets/media-packs.json" "$R/assets/"
  else
    echo "   ! 没有 assets/media-packs.json（跑 sh tools/make-media-packs.sh），将回退逐文件同步"
  fi

  # 素材源默认与运行时同址：托管到 Gitee Release 时两者都在同一个 release 根下。
  # 本地测试若素材在 /media、运行时在 /runtime，用 --media-source 单独指定。
  if [ -z "$MEDIA_SRC" ]; then
    case "$RUNTIME_SRC" in
      */runtime) MEDIA_SRC="${RUNTIME_SRC%/runtime}/media" ;;
      "")        MEDIA_SRC="http://127.0.0.1:18800/media" ;;
      *)         MEDIA_SRC="$RUNTIME_SRC" ;;
    esac
  fi
  printf '%s\n' "$MEDIA_SRC" > "$R/assets/media-source.txt"

  # 留一个说明，免得用户以为是包坏了
  cat > "$R/assets/README-素材.txt" <<'TXT'
这个安装包不含视频/图片素材本体，所以体积很小（约 6MB 外壳 + 首次下载 55MB 后端组件）。
素材靠「素材源」按需同步：打开软件 →「视频制作」→ 顶部「素材」卡片 → 点「同步素材」。
默认源已内置，通常不用填；同步一次后素材在 ~/.toutiao-ops/media/，之后离线可用。

浏览器内核同样不在包里：设置 →「浏览器组件」可一键下载（约 100MB），
或者本机装个 Google Chrome 就直接复用，不用下载。
TXT
else
  for d in assets images; do
    echo "   · $d"
    cp -R "$ROOT/$d" "$R/"
  done
fi

# Python 的 .pyc 缓存与 __pycache__ 没必要进包
find "$R" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true

echo "→ 签名（由内向外，ad-hoc；对外分发建议换 Developer ID + 公证）"
# 不用 codesign --deep：包里带 Node/Python/Chromium 数十个嵌套二进制，
# --deep 会漏签，导致 codesign --strict 报 sealed resource invalid，
# 用户每次启动都被系统判成「已损坏」。
sh "$ROOT/tools/sign-app.sh" "$APP"

echo
echo "完成： $APP  ($(du -sh "$APP" | cut -f1))  [$([ "$WITHOUT_MEDIA" = "1" ] && echo '瘦包·素材走同步' || echo '全量包·素材随包')]"
echo "自检："
for p in server.mjs protocol.mjs strategy-executor.mjs strategy-engine.mjs strategy-review.mjs \
         activity-auto.mjs activity-tools.mjs account-profile.mjs account-register.mjs \
         auth-qr.mjs session-check.mjs snapshot.mjs draft-queue.mjs comment-tools.mjs daily-report.mjs \
         lib/session.mjs lib/media.mjs lib/activity-copy.mjs lib/browser-kernel.mjs lib/runtime.mjs \
         video-compose.py bin/node/node bin/ffmpeg/ffmpeg bin/pyworker bin/compose sprite-web \
         node_modules/zod node_modules/playwright-core node_modules/fs-extra \
         node_modules/puppeteer-extra-plugin-user-data-dir \
         index.js node_modules/@modelcontextprotocol/sdk node_modules/@hono/node-server \
         node_modules/hono node_modules/@openclaw-cn/toutiao-ops node_modules/commander \
         node_modules/marked node_modules/zod-to-json-schema node_modules/ajv \
         node_modules/ajv-formats node_modules/eventsource node_modules/eventsource-parser \
         node_modules/zod/v3 node_modules/zod/v4-mini node_modules/zod/v4/locales \
         assets/media-index.json assets/media-packs.json assets/media-source.txt; do
  [ -e "$R/$p" ] && echo "  ✓ $p" || echo "  ✗ 缺 $p"
done
if [ "$WITH_BROWSER" = "1" ]; then
  [ -e "$R/bin/browsers" ] && echo "  ✓ bin/browsers（随包内核）" || echo "  ✗ 缺 bin/browsers"
else
  echo "  · 浏览器内核：不随包（首次自动发布时下载，或用系统 Chrome）"
fi
if [ "$WITHOUT_MEDIA" = "1" ]; then
  echo "  素材本体：不含（靠素材源同步）"
  echo "  托管素材：node tools/make-media-index.mjs --zip   会生成 dist/media-pack-*.zip"
  echo "  本地素材源：node tools/serve-media.mjs           默认 http://127.0.0.1:18800"
else
  echo "  素材本体：已随包（$(du -sh "$R/assets" "$R/images" 2>/dev/null | awk '{printf "%s ", $1}')）"
fi
