// 本地素材源服务。
//
// 素材（assets/baked、images）不进安装包时，需要一个地方让客户端下载。
// 这就是那个「地方」的最小实现：把项目里的素材按原样通过 HTTP 暴露出来，
// 客户端把「素材源」填成 http://<本机IP>:18800 即可同步。
//
// 用法：
//   node tools/serve-media.mjs                 # 默认 0.0.0.0:18800，根=项目根
//   node tools/serve-media.mjs --port 9000 --dir /path/to/media-root
//
// 目录结构要求（与 make-media-index.mjs 生成的清单一致）：
//   <root>/assets/manifest.json
//   <root>/assets/baked/*
//   <root>/images/*

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 ? process.argv[i + 1] : def;
}

const PORT = Number(arg('port', process.env.TT_MEDIA_PORT || 18800));
const DIR = path.resolve(arg('dir', process.env.TT_MEDIA_DIR || ROOT));
const HOST = arg('host', '0.0.0.0');
// 运行时包（node/ffmpeg/pyworker/脚本）单独放在 dist/runtime，
// 客户端首次启动时从这里取，所以和素材走同一个服务、不同前缀。
const RUNTIME = path.resolve(arg('runtime', process.env.TT_RUNTIME_DIR || path.join(ROOT, 'dist', 'runtime')));
// 素材整包（assets-baked.tar.gz / images.tar.gz）：本地模拟 Gitee Release 的相对路径
const MEDIA = path.resolve(arg('media', process.env.TT_MEDIA_PACK_DIR || path.join(ROOT, 'dist', 'media')));

const TYPES = {
  '.json': 'application/json; charset=utf-8',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

if (!fs.existsSync(path.join(DIR, 'assets'))) {
  console.error(`素材源目录里没有 assets/：${DIR}`);
  console.error('请确认 --dir 指向素材根目录（应包含 assets/ 与 images/）。');
  process.exit(1);
}

function localIPs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) out.push(n.address);
    }
  }
  return out;
}

function sendFile(base, rel, req, res) {
  const file = path.join(base, rel);
  if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found: ' + rel);
    return;
  }

  const st = fs.statSync(file);
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';

  // 支持 Range，客户端断点续传或浏览器预览都受益
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) {
    const [s, e] = range.replace('bytes=', '').split('-');
    const start = s ? parseInt(s, 10) : 0;
    const end = e ? parseInt(e, 10) : st.size - 1;
    if (start >= st.size || end >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return;
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Accept-Ranges': 'bytes',
    });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');

  // 目录索引：方便人工检查素材源是否可用
  if (!rel || rel === 'index.json') {
    const idxFile = path.join(DIR, 'assets', 'media-index.json');
    if (fs.existsSync(idxFile)) {
      res.writeHead(200, { 'Content-Type': TYPES['.json'] });
      res.end(fs.readFileSync(idxFile));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('素材源已就绪。清单缺失，请先在构建机跑 node tools/make-media-index.mjs\n');
    return;
  }

  // 运行时包：/runtime/runtime.json 与 /runtime/<tar.gz>
  if (rel === 'runtime' || rel.startsWith('runtime/')) {
    const sub = rel.replace(/^runtime\/?/, '');
    if (sub.includes('..')) { res.writeHead(403); res.end('forbidden'); return; }
    if (!sub) {
      res.writeHead(200, { 'Content-Type': TYPES['.json'] });
      const mf = path.join(RUNTIME, 'runtime.json');
      res.end(fs.existsSync(mf) ? fs.readFileSync(mf) : '{}');
      return;
    }
    sendFile(RUNTIME, sub, req, res);
    return;
  }

  // 素材整包：/media/<tar.gz>，与 Gitee Release 上的相对路径保持一致
  if (rel === 'media' || rel.startsWith('media/')) {
    const sub = rel.replace(/^media\/?/, '');
    if (sub.includes('..')) { res.writeHead(403); res.end('forbidden'); return; }
    if (!sub) {
      const mf = path.join(ROOT, 'assets', 'media-packs.json');
      res.writeHead(200, { 'Content-Type': TYPES['.json'] });
      res.end(fs.existsSync(mf) ? fs.readFileSync(mf) : '{}');
      return;
    }
    sendFile(MEDIA, sub, req, res);
    return;
  }

  // 只允许 assets/ 与 images/ 两个前缀，防目录穿越
  if (!/^(assets|images)\//.test(rel) || rel.includes('..')) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  sendFile(DIR, rel, req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`素材源已启动：`);
  console.log(`  本机      http://127.0.0.1:${PORT}`);
  for (const ip of localIPs()) console.log(`  局域网    http://${ip}:${PORT}`);
  console.log(`  目录      ${DIR}`);
  console.log(`  清单      ${fs.existsSync(path.join(DIR, 'assets', 'media-index.json')) ? '有' : '缺（先跑 make-media-index.mjs）'}`);
  console.log('');
  console.log('在软件的「素材」里把素材源填成上面的地址，再点同步。');
});
