// 生成素材清单 assets/media-index.json。
//
// 为什么需要它：素材（assets/baked、images）体积大，可以不打进安装包，
// 由用户手动从素材源同步。但安装包必须知道「应该有哪些素材、各自多大、
// 校验值是多少」，否则无法判断缺什么。这份清单很小（几十 KB），随包分发。
//
// 用法：
//   node tools/make-media-index.mjs            # 只生成清单
//   node tools/make-media-index.mjs --zip      # 同时打素材包 zip（用于托管）
//
// 素材源目录结构 = 项目根，即 <源>/assets/baked/... 与 <源>/images/...

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'assets', 'media-index.json');

// 纳入同步的只有「媒体本体」。
// assets/manifest.json 与 assets/baked/index.json 是配方/素材的结构定义（合计几十 KB），
// 属于随包文件：没有它们，界面连素材名都列不出来，也就没法引导用户去同步。
const GROUPS = [
  {
    name: 'assets',
    dir: 'assets',
    include: /^assets\/baked\/[^/]+\.(mp4|mov|wav|mp3|m4a|aac)$/i,
  },
  { name: 'images', dir: 'images', include: /^images\/[^/]+\.(jpe?g|png|webp)$/i },
];

function sha256(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

function walk(relDir, out = []) {
  const abs = path.join(ROOT, relDir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.posix.join(relDir.split(path.sep).join('/'), e.name);
    if (e.isDirectory()) {
      if (e.name === '__pycache__') continue;
      walk(rel, out);
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

const files = [];
for (const g of GROUPS) {
  for (const rel of walk(g.dir)) {
    if (!g.include.test(rel)) continue;
    const abs = path.join(ROOT, rel);
    const st = fs.statSync(abs);
    files.push({
      path: rel,
      group: g.name,
      size: st.size,
      sha256: sha256(abs),
    });
  }
}

files.sort((a, b) => a.path.localeCompare(b.path));

const total = files.reduce((s, f) => s + f.size, 0);
const version = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

const index = {
  version,
  generatedAt: new Date().toISOString(),
  // 素材源可以为空：为空时只使用随包素材与本地缓存。
  note: '素材分片清单。安装包不必内置这些文件，可按需从素材源同步。',
  totalSize: total,
  files,
};

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(index, null, 1));

console.log(`清单已写入 ${path.relative(ROOT, OUT)}`);
console.log(`  文件 ${files.length} 个，合计 ${(total / 1048576).toFixed(1)} MB`);
for (const g of GROUPS) {
  const n = files.filter((f) => f.group === g.name);
  const s = n.reduce((a, f) => a + f.size, 0);
  console.log(`  ${g.name}: ${n.length} 个 ${(s / 1048576).toFixed(1)} MB`);
}

if (process.argv.includes('--zip')) {
  const zip = path.join(ROOT, 'dist', `media-pack-${version}.zip`);
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  const listFile = path.join(ROOT, 'dist', '.media-pack-files.txt');
  fs.writeFileSync(listFile, files.map((f) => f.path).join('\n'));
  // 用系统 zip，保持目录结构（assets/... images/...）
  execFileSync('zip', ['-q', '-X', zip, '-@'], {
    cwd: ROOT,
    input: fs.readFileSync(listFile),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  fs.unlinkSync(listFile);
  console.log(`素材包：${path.relative(ROOT, zip)}  (${(fs.statSync(zip).size / 1048576).toFixed(1)} MB)`);
  console.log('把这个 zip 传到你的素材源，解压后目录结构即可作为素材源根。');
}
