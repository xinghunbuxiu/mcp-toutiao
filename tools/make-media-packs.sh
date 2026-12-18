#!/bin/sh
# 把素材打成整包，供 Gitee Release 托管；并回填 assets/media-packs.json。
#
# 为什么不用逐文件同步：素材 76 个文件、107MB，逐个 GET 会打 76 次请求，
# Gitee 每次附件下载都要 302 换 token，很容易被限流。整包只要 2 次。
#
# 为什么拆两个包：Gitee 免费版单文件上限 100MB，assets 62M + images 46M 合起来会超。
# 拆开后各自独立解压，也不需合并分卷。
#
# 用法：sh tools/make-media-packs.sh [输出目录，默认 dist/media]
set -e

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-$ROOT/dist/media}
mkdir -p "$OUT"

cd "$ROOT"

echo "→ 打包 assets/baked"
tar czf "$OUT/assets-baked.tar.gz" assets/baked
echo "→ 打包 images"
tar czf "$OUT/images.tar.gz" images

# 回填清单：媒体文件已经压过一轮，tar.gz 基本等于原体积，
# 但包内容变了就一定要重算 sha256，否则客户端校验会失败。
node - "$OUT" "$ROOT" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const out = process.argv[2];
const root = process.argv[3];

const packs = [
  { name: 'assets', file: 'assets-baked.tar.gz', group: 'assets' },
  { name: 'images', file: 'images.tar.gz', group: 'images' },
].map((p) => {
  const fp = path.join(out, p.file);
  const buf = fs.readFileSync(fp);
  return {
    ...p,
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
  };
});

const manifest = {
  version: new Date().toISOString().slice(0, 10),
  note: '素材整包清单。file 为相对路径时，从素材源根地址取；也可直接填完整 URL。',
  packs,
};
fs.writeFileSync(path.join(root, 'assets', 'media-packs.json'), JSON.stringify(manifest, null, 1) + '\n');

let total = 0;
for (const p of packs) {
  total += p.bytes;
  console.log(`   ${p.file.padEnd(24)} ${(p.bytes / 1048576).toFixed(1).padStart(6)} MB  ${p.sha256.slice(0, 12)}…`);
}
console.log(`   合计 ${(total / 1048576).toFixed(1)} MB → 清单已写入 assets/media-packs.json`);
NODE
