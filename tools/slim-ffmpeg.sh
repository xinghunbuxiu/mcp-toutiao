#!/bin/sh
# 把随包 ffmpeg 里「只被链接、从不调用」的大库换成等价空壳，省约 16MB。
#
# 背景：brew 版的 libavcodec/libavfilter 直接链接了 x265(7.3M)、SvtAv1(2.9M)、
# vmaf(0.9M)、openssl 的 crypto(4.6M)/ssl(0.9M)。我们只用「图片解码 + 缩放裁切 +
# libx264 编码 + aac 编解码」，这些库里的函数一个都不会被调用，但 dyld 在加载时
# 必须能绑定到符号，所以直接删文件会让 ffmpeg 起不来。
#
# 做法：读出 libav* 真正向该库申请的符号（通常只有几个到几十个），生成同名桩函数，
# 编译成同路径、同 install_name、同版本号的极小的 dylib 顶上。
#
# 刻意不动 libvpx / libdav1d：它们同时承担 VP9 与 AV1 的**解码**，删了会让这类
# 素材视频打不开，2.5MB 不值当。
#
# 用法： sh tools/slim-ffmpeg.sh <ffmpeg 目录>
set -e

DIR=${1:?用法: sh tools/slim-ffmpeg.sh <ffmpeg 目录>}
LIB="$DIR/lib"
[ -d "$LIB" ] || { echo "   · 没有 $LIB，跳过 ffmpeg 减重"; exit 0; }

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# 需要脱掉的库（按文件名匹配；换成桩后功能不受影响）
TARGETS="libx265 libSvtAv1Enc libvmaf libcrypto libssl"

# libav* 与主程序里所有未定义符号
nm -u "$DIR/ffmpeg" "$DIR"/lib/libav*.dylib "$DIR"/lib/libsw*.dylib 2>/dev/null \
  | awk '{print $NF}' | sort -u > "$TMP/ref.txt"

BEFORE=$(du -sk "$DIR" | cut -f1)
DONE=""

for prefix in $TARGETS; do
  f=$(ls "$LIB/$prefix".*.dylib 2>/dev/null | head -1)
  [ -n "$f" ] || continue
  base=$(basename "$f")

  # 该库导出的符号 ∩ libav* 引用的符号 = 必须存在的符号
  nm -gU --defined-only "$f" 2>/dev/null | awk '{print $NF}' | sort -u > "$TMP/def.txt"
  comm -12 "$TMP/def.txt" "$TMP/ref.txt" > "$TMP/need.txt"

  # 引用方声明的兼容版本/当前版本，桩库必须一致，否则 dyld 认为版本不兼容
  ver=$(otool -L "$LIB"/libavcodec.*.dylib "$LIB"/libavformat.*.dylib "$LIB"/libavfilter.*.dylib 2>/dev/null \
        | grep "/$base " | head -1 \
        | sed -E 's/.*compatibility version ([0-9.]+), current version ([0-9.]+).*/\1 \2/')
  c1=$(echo "$ver" | awk '{print $1}'); c2=$(echo "$ver" | awk '{print $2}')
  [ -n "$c1" ] || c1=1.0.0
  [ -n "$c2" ] || c2=1.0.0

  : > "$TMP/stub.c"
  i=0
  while IFS= read -r sym; do
    [ -n "$sym" ] || continue
    printf 'void ttstub_%d(void) __asm__("%s");\nvoid ttstub_%d(void) { }\n' "$i" "$sym" "$i" >> "$TMP/stub.c"
    i=$((i + 1))
  done < "$TMP/need.txt"

  clang -dynamiclib -arch arm64 \
    -install_name "@rpath/$base" \
    -compatibility_version "$c1" -current_version "$c2" \
    -o "$f" "$TMP/stub.c" 2>/dev/null \
    || { echo "   ! $base 桩库编译失败，保留原库"; continue; }

  DONE="$DONE $prefix"
done

AFTER=$(du -sk "$DIR" | cut -f1)
echo "   · ffmpeg 已减重：$(echo "scale=1; $BEFORE/1024" | bc)M → $(echo "scale=1; $AFTER/1024" | bc)M（替换：$DONE ）"
