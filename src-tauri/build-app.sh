#!/bin/bash
# 把 Tauri 编译产物包成可双击的 macOS .app
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BIN="$HERE/target/release/toutiao-sprite"
APP="$ROOT/头条小精灵-Tauri.app"

if [ ! -x "$BIN" ]; then
  echo "找不到编译产物：$BIN"; echo "请先 cd src-tauri && cargo build --release"; exit 1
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
  <key>CFBundleVersion</key><string>2.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>toutiao-sprite</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>LSUIElement</key><true/>
  <key>CFBundleIconFile</key><string>icon.icns</string>
</dict>
</plist>
PLIST

cp "$BIN" "$APP/Contents/MacOS/toutiao-sprite"
chmod +x "$APP/Contents/MacOS/toutiao-sprite"
cp "$HERE/icons/icon.icns" "$APP/Contents/Resources/icon.icns"

# Tauri 前端资源（index.html）打包进 Resources，运行时从二进制旁读取
cp -R "$ROOT/sprite-web" "$APP/Contents/Resources/"

echo "✅ 已生成：$APP"
du -sh "$APP"
echo "   双击即可启动（菜单栏小精灵）"
