#!/bin/bash
# 把小精灵打包成可双击的 macOS .app（直接用项目内 electron 二进制，无需 electron-builder）
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/sprite"
APP="$ROOT/头条小精灵.app"
EBIN="$ROOT/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"

if [ ! -x "$EBIN" ]; then
  echo "找不到 Electron 二进制：$EBIN"; exit 1
fi

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>头条小精灵</string>
  <key>CFBundleDisplayName</key><string>头条小精灵</string>
  <key>CFBundleIdentifier</key><string>com.toutiao.sprite</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>头条小精灵</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>LSUIElement</key><true/>
  <key>CFBundleIconFile</key><string>sprite.icns</string>
</dict>
</plist>
PLIST

# 生成 icns（用 iconutil，从 PNG 拼）
ICONDIR="$SRC/icons.icnsdir"
rm -rf "$ICONDIR"; mkdir -p "$ICONDIR"
for sz in 16 32 128 256 512; do
  case $sz in
    16) nm=icon_16x16.png;; 32) nm=icon_32x32.png;; 128) nm=icon_128x128.png;;
    256) nm=icon_256x256.png;; 512) nm=icon_512x512.png;;
  esac
  cp "$SRC/icons/sprite.png" "$ICONDIR/$nm" 2>/dev/null || true
done
# 用 sips 缩放到各尺寸
for sz in 16 32 128 256 512; do
  case $sz in
    16) nm=icon_16x16.png;; 32) nm=icon_32x32.png;; 128) nm=icon_128x128.png;;
    256) nm=icon_256x256.png;; 512) nm=icon_512x512.png;;
  esac
  sips -z $sz $sz "$SRC/icons/sprite.png" --out "$ICONDIR/$nm" >/dev/null 2>&1
done
iconutil -c icns "$ICONDIR" -o "$APP/Contents/Resources/sprite.icns" 2>/dev/null || cp "$SRC/icons/sprite.png" "$APP/Contents/Resources/sprite.icns"

# 启动器：用 Electron 二进制跑主进程
cat > "$APP/Contents/MacOS/头条小精灵" <<LAUNCH
#!/bin/bash
export HOME="\${HOME:-/Users/lixiaohong}"
cd "$ROOT"
exec "$EBIN" "$SRC/main.cjs" "\$@"
LAUNCH
chmod +x "$APP/Contents/MacOS/头条小精灵"

echo "✅ 已生成：$APP"
echo "   双击即可启动，菜单栏出现小精灵图标"
