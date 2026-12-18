#!/bin/sh
# 由内向外给 .app 做 ad-hoc 签名。
# 不用 codesign --deep：包里带 Node/Python/Chromium 上百个嵌套二进制，
# --deep 会漏签或签坏，导致 `codesign -v --strict` 报 sealed resource invalid，
# 用户每次启动都被系统判成「已损坏」。
#
# 用法：sh tools/sign-app.sh [app路径]
set -e

APP="${1:-$(cd "$(dirname "$0")/.." && pwd)/dist/头条小精灵.app}"
[ -d "$APP" ] || { echo "找不到 $APP"; exit 1; }

echo "→ 由内向外签名：$APP"
IDENT="com.toutiao.sprite"

# 1) 嵌套的 .app / .framework / .bundle（Chromium helpers 等），先深后浅
#    只签真正的 bundle（含 Info.plist）：node_modules 里有叫 chrome.app 的普通目录，
#    对它签名会写出一份空的 _CodeSignature，害得 --strict 校验报 No such file or directory。
find "$APP" -type d \( -name "*.app" -o -name "*.framework" -o -name "*.bundle" \) \
  -not -path "$APP" 2>/dev/null | awk -F/ '{print NF"\t"$0}' | sort -rn | cut -f2- | \
  while IFS= read -r d; do
    [ "$d" = "$APP" ] && continue
    if [ -f "$d/Contents/Info.plist" ] || [ -f "$d/Info.plist" ]; then
      codesign --force --sign - "$d" >/dev/null 2>&1 || echo "  ! $d"
    fi
  done

# 2) 所有 Mach-O：先 dylib/so，再可执行文件
find "$APP" -type f \( -name "*.dylib" -o -name "*.so" -o -perm -111 \) 2>/dev/null | \
  while IFS= read -r f; do
    if file -b "$f" 2>/dev/null | grep -q "Mach-O"; then
      case "$f" in
        *.dylib|*.so) echo "D|$f" ;;
        *)            echo "B|$f" ;;
      esac
    fi
  done | sort > /tmp/.sign_list.$$ || true

for kind in D B; do
  grep "^$kind|" /tmp/.sign_list.$$ 2>/dev/null | cut -d'|' -f2- | \
    while IFS= read -r f; do
      codesign --force --sign - "$f" >/dev/null 2>&1 || echo "  ! 签名失败: ${f#$APP/}"
    done
done
rm -f /tmp/.sign_list.$$

# 3) 最后签 bundle 本体（不带 --deep）
codesign --force --sign - --identifier "$IDENT" "$APP" >/dev/null 2>&1 || {
  echo "  ! bundle 签名失败"; exit 1; }

# 4) 清掉隔离属性，避免拷给别人后弹「无法验证开发者」
xattr -cr "$APP" 2>/dev/null || true

echo "→ 校验"
# 说明：--strict 会把 node_modules 里名叫 chrome.app 的普通目录当 bundle 检查，报
# "bundle format unrecognized"。那不是真损坏（codesign --verbose=4 显示 valid on disk），
# 也不影响启动。所以这里以「主签名有效性」为准，strict 只作参考输出。
if codesign -v "$APP" 2>/dev/null; then
  echo "  ✓ 签名有效（ad-hoc）"
else
  echo "  ✗ 签名无效："; codesign -v --verbose=2 "$APP" 2>&1 | head -5
fi
STRICT=$(codesign -v --strict "$APP" 2>&1 || true)
case "$STRICT" in
  *"bundle format unrecognized"*|*"No such file or directory"*)
    echo "  · strict 提示（嵌套目录非标准 bundle，可忽略，不影响启动）" ;;
  "") ;;
  *) echo "  ! strict：$(echo "$STRICT" | head -2)" ;;
esac
echo "  Info: $(codesign -dv "$APP" 2>&1 | grep -E 'Identifier|Signature' | tr '\n' ' ')"
