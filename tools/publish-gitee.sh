#!/bin/sh
# 把运行时组件与素材整包发布到 Gitee Release。
#
# 为什么走 Release 而不是仓库文件：Gitee 仓库单文件上限 100MB 且会把仓库撑大，
# Release 附件上限 2GB、支持断点（部分）、下载走 CDN 且**无需登录**。
#
# 用法：
#   GITEE_TOKEN=<私人令牌> sh tools/publish-gitee.sh <owner/repo> [tag]
# 例：
#   GITEE_TOKEN=abc123 sh tools/publish-gitee.sh lixiaohong/toutiao-sprite v1
#
# 令牌在 Gitee「设置 → 私人令牌」生成，勾选 projects（仓库读写）即可。
# 不要把它写进任何文件或提交到仓库。
set -e

REPO=$1
TAG=${2:-v1}
[ -z "$REPO" ] && { echo "用法：GITEE_TOKEN=xxx sh tools/publish-gitee.sh <owner/repo> [tag]"; exit 1; }
[ -z "$GITEE_TOKEN" ] && { echo "缺 GITEE_TOKEN。先 export GITEE_TOKEN=<私人令牌>"; exit 1; }

ROOT=$(cd "$(dirname "$0")/.." && pwd)
API=https://gitee.com/api/v5
BASE="https://gitee.com/$REPO/releases/download/$TAG"

R="$ROOT/dist/runtime"
M="$ROOT/dist/media"

# 组件包名带版本号，以清单里的 file 为准。客户端先取 runtime.json，
# 再按里面的 file 拼下载地址，所以附件名必须和清单一致，否则首次启动 404。
RUNTIME_FILE=$(node -e "try{process.stdout.write(require('$R/runtime.json').file||'')}catch{}")
[ -z "$RUNTIME_FILE" ] && { echo "runtime.json 里没有 file 字段"; exit 1; }
RUNTIME_TAR="$R/$RUNTIME_FILE"

# Intel 运行时（可选）：dist/runtime 里有 runtime-x64.json 时一并发布，
# Apple Silicon 的 runtime.json / 组件包名与下载路径完全不变。
X64_MANIFEST=""
X64_TAR=""
if [ -f "$R/runtime-x64.json" ]; then
  X64_MANIFEST="$R/runtime-x64.json"
  X64_FILE=$(node -e "try{process.stdout.write(require('$X64_MANIFEST').file||'')}catch{}")
  [ -z "$X64_FILE" ] && { echo "runtime-x64.json 里没有 file 字段"; exit 1; }
  X64_TAR="$R/$X64_FILE"
fi

for f in "$R/runtime.json" "$RUNTIME_TAR" "$M/assets-baked.tar.gz" "$M/images.tar.gz"; do
  [ -f "$f" ] || { echo "缺产物：$f"; echo "先跑：sh tools/make-runtime-pack.sh && sh tools/make-media-packs.sh"; exit 1; }
done
if [ -n "$X64_MANIFEST" ]; then
  for f in "$X64_MANIFEST" "$X64_TAR"; do
    [ -f "$f" ] || { echo "缺 x64 产物：$f"; exit 1; }
  done
fi

echo "→ 仓库 $REPO  标签 $TAG"
echo "→ 检查仓库是否存在"

REPO_JSON=$(curl -s -m 60 "$API/repos/$REPO?access_token=$GITEE_TOKEN")
REPO_OK=$(echo "$REPO_JSON" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(JSON.parse(s).full_name?'1':'0')}catch{process.stdout.write('0')}})")

if [ "$REPO_OK" != "1" ]; then
  echo "   仓库不存在，创建公开仓库"
  NAME=$(echo "$REPO" | cut -d/ -f2)
  OWNER=$(echo "$REPO" | cut -d/ -f1)
  ME=$(curl -s -m 60 "$API/user?access_token=$GITEE_TOKEN" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(String(JSON.parse(s).login||''))}catch{}})")
  if [ -z "$ME" ]; then echo "   令牌无效或没有读用户信息的权限"; exit 1; fi
  echo "   令牌属于：$ME"

  if [ "$OWNER" = "$ME" ]; then
    # 个人仓库：auto_init 建出默认分支，release 才有目标可挂
    CR=$(curl -s -m 90 -X POST "$API/user/repos" -H "Content-Type: application/json" \
      -d "{\"access_token\":\"$GITEE_TOKEN\",\"name\":\"$NAME\",\"private\":false,\"auto_init\":true,\"description\":\"头条小精灵 · 运行时与素材托管\"}")
  else
    # 组织仓库
    CR=$(curl -s -m 90 -X POST "$API/orgs/$OWNER/repos" -H "Content-Type: application/json" \
      -d "{\"access_token\":\"$GITEE_TOKEN\",\"name\":\"$NAME\",\"private\":false,\"auto_init\":true,\"description\":\"头条小精灵 · 运行时与素材托管\"}")
  fi
  echo "$CR" | grep -q '"full_name"' || { echo "   创建失败："; echo "$CR" | head -c 300; echo; exit 1; }
  echo "   已创建：$OWNER/$NAME"
else
  echo "   仓库已存在"
fi

# Gitee 建仓时 private:false 会被忽略（账号默认建私有仓），导致 Release 直链
# 对匿名请求返回 403——客户端首次启动 4 个文件全下不来。必须单独 PATCH 强制公开。
VIS=$(curl -s -m 60 "$API/repos/$REPO?access_token=$GITEE_TOKEN" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(JSON.parse(s).private?'1':'0')}catch{process.stdout.write('?')}})")
if [ "$VIS" = "1" ]; then
  echo "   仓库是私有的，改为公开（否则匿名下载 403）"
  # 该接口要求带上 name，否则报 "name is missing"
  NAME2=$(echo "$REPO" | cut -d/ -f2)
  PV=$(curl -s -m 60 -X PATCH "$API/repos/$REPO" -H "Content-Type: application/json" \
    -d "{\"access_token\":\"$GITEE_TOKEN\",\"name\":\"$NAME2\",\"private\":false}" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(JSON.parse(s).private?'1':'0')}catch{process.stdout.write('?')}})")
  if [ "$PV" = "0" ]; then echo "   已改为公开"; else echo "   改公开失败，去网页手动改：https://gitee.com/$REPO/edit"; exit 1; fi
fi

echo "→ 检查/创建 release"

# 已有同名 tag 就复用，避免重复建 release 导致附件分散
REL_ID=$(curl -s -m 60 "$API/repos/$REPO/releases/tags/$TAG?access_token=$GITEE_TOKEN" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{const j=JSON.parse(s);process.stdout.write(String(j.id||''))}catch{}})")

if [ -z "$REL_ID" ]; then
  # Gitee 建 release 时必须显式给 target_commitish，否则报 "target_commitish is missing"。
  # 取仓库默认分支（auto_init 建出的可能是 master 也可能是 main）。
  BRANCH=$(curl -s -m 60 "$API/repos/$REPO?access_token=$GITEE_TOKEN" \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(String(JSON.parse(s).default_branch||''))}catch{}})")
  [ -z "$BRANCH" ] && BRANCH=master
  echo "   目标分支：$BRANCH"
  RESP=$(curl -s -m 90 -X POST "$API/repos/$REPO/releases" \
    -H "Content-Type: application/json" \
    -d "{\"access_token\":\"$GITEE_TOKEN\",\"tag_name\":\"$TAG\",\"name\":\"头条小精灵资源 $TAG\",\"body\":\"后端运行时与素材整包。客户端首次启动时自动取。\",\"target_commitish\":\"$BRANCH\",\"prerelease\":false}")
  REL_ID=$(echo "$RESP" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{process.stdout.write(String(JSON.parse(s).id||''))}catch{}})")
  if [ -z "$REL_ID" ]; then echo "创建 release 失败："; echo "$RESP" | head -c 400; exit 1; fi
  echo "   已创建 release #$REL_ID"
else
  echo "   复用已有 release #$REL_ID"
fi

echo "→ 上传附件（大文件较慢，请耐心）"
# 跳过依据必须是「内容相同」。只比名字+大小会把旧清单留在线上：
# runtime.json 换了版本还是 209 字节，客户端就会一直去下旧组件包（踩过这个坑）。
# 做法：本地 dist/.published.json 记录每个附件发布时的 sha256；
# 内容变了但同名（清单类）就先删旧附件再传，避免叠出重复项。
PUBFILE="$ROOT/dist/.published.json"
PUBKEY="$REPO#$TAG"
sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }
prev_sha() {
  node -e "
  try{const j=require('$PUBFILE');const k=(j['$PUBKEY']||{});process.stdout.write(k['$1']||'')}catch{}" 2>/dev/null
}
# name → id 映射，用于同名替换
REMOTE_IDS=$(curl -s -m 60 "$API/repos/$REPO/releases/$REL_ID/attach_files?access_token=$GITEE_TOKEN" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{try{(JSON.parse(s)||[]).forEach(x=>{if(x.name)process.stdout.write(x.name+'\t'+x.id+'\n')})}catch{}})")

UP_LIST="$RUNTIME_TAR $R/runtime.json $M/assets-baked.tar.gz $M/images.tar.gz"
[ -n "$X64_MANIFEST" ] && UP_LIST="$UP_LIST $X64_MANIFEST $X64_TAR"
for f in $UP_LIST; do
  name=$(basename "$f")
  sz=$(stat -f%z "$f")
  sha=$(sha_of "$f")
  prev=$(prev_sha "$name")
  rid=$(printf '%s' "$REMOTE_IDS" | awk -F'\t' -v n="$name" '$1==n{print $2; exit}')

  if [ -n "$rid" ] && [ "$prev" = "$sha" ]; then
    echo "   $name 内容未变，跳过"
    continue
  fi
  if [ -n "$rid" ] && [ "$prev" != "$sha" ]; then
    echo "   $name 内容变了，先删旧附件 #$rid"
    curl -s -m 90 -X DELETE "$API/repos/$REPO/releases/$REL_ID/attach_files/$rid?access_token=$GITEE_TOKEN" -o /dev/null || true
  fi

  printf "   %-26s %6.1f MB … " "$name" "$(echo "scale=1; $sz/1048576" | bc)"
  OUT=$(curl -s -m 3600 -X POST "$API/repos/$REPO/releases/$REL_ID/attach_files" \
    -F "access_token=$GITEE_TOKEN" -F "file=@$f")
  if echo "$OUT" | grep -q '"browser_download_url"'; then
    echo "OK"
    node -e "
    const fs=require('fs');const p='$PUBFILE';let j={};
    try{j=JSON.parse(fs.readFileSync(p,'utf8'))}catch{}
    j['$PUBKEY']=j['$PUBKEY']||{};j['$PUBKEY']['$name']='$sha';
    fs.writeFileSync(p,JSON.stringify(j,null,1));"
  else
    echo "失败"; echo "$OUT" | head -c 300; echo; FAIL_UP=1
  fi
done
[ "$FAIL_UP" = "1" ] && { echo "   有附件上传失败，先别发版。"; exit 1; }

echo
echo "→ 验证直链（匿名、不带令牌、跟随 302，模拟客户端）"
# Gitee 的 releases/download 会 302 到 attach_files/<id>/download，必须 -L 才算数。
# 用 HEAD 读 Content-Length 核对字节数，避免为了验证再拖 154MB。
FAIL=0
check_one() {
  f=$1; want=$2
  printf "   %-46s " "$(basename "$f")"
  H=$(curl -sIL -m 120 -A "ToutiaoSprite/1.0" "$BASE/$f")
  CODE=$(printf '%s' "$H" | awk '/^HTTP/{c=$2} END{print c}')
  # macOS 的 awk 没有 IGNORECASE，用 tolower 比较
  LEN=$(printf '%s' "$H" | awk '{ if (tolower($1) == "content-length:") { v = $2 } } END { gsub(/\r/,"",v); print v }')
  if [ "$CODE" = "200" ] && [ "$LEN" = "$want" ]; then
    echo "200  ${LEN}B ✓"
  else
    echo "${CODE:-?}  ${LEN:-?}B 期望 ${want}B  ✗"; FAIL=1
  fi
}
check_one runtime.json "$(stat -f%z "$R/runtime.json")"
check_one "$RUNTIME_FILE" "$(node -e "process.stdout.write(String(require('$R/runtime.json').size))")"
if [ -n "$X64_MANIFEST" ]; then
  check_one runtime-x64.json "$(stat -f%z "$X64_MANIFEST")"
  check_one "$(basename "$X64_TAR")" "$(node -e "process.stdout.write(String(require('$X64_MANIFEST').size))")"
fi
check_one assets-baked.tar.gz "$(node -e "const m=require('$ROOT/assets/media-packs.json');process.stdout.write(String(m.packs.find(p=>p.name==='assets').bytes))")"
check_one images.tar.gz "$(node -e "const m=require('$ROOT/assets/media-packs.json');process.stdout.write(String(m.packs.find(p=>p.name==='images').bytes))")"
if [ "$FAIL" = "1" ]; then
  echo "   有直链不通：优先确认仓库是否公开（私有仓匿名访问一律 403）。"
  exit 1
fi

echo
echo "发布完成。地址："
echo "   清单      $BASE/runtime.json"
echo "   组件      $BASE/$RUNTIME_FILE"
echo "   素材包    $BASE/assets-baked.tar.gz"
echo "            $BASE/images.tar.gz"
echo
echo "把下面这一行写进打包参数（重打外壳，让包内源指向这个仓库）："
echo "   sh tools/pack-app.sh --shell --source $BASE"
