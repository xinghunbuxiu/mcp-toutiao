#!/usr/bin/env node
/**
 * Pavo 音画同步样板库 管理工具
 *
 *   node tools/sample-lib.mjs list                 列出所有样板及状态
 *   node tools/sample-lib.mjs prompt <id>          打印某样板的 Pavo 提示词（复制去 Pavo 用）
 *   node tools/sample-lib.mjs prompts              列出全部提示词模板 id
 *   node tools/sample-lib.mjs add <id> <mp4路径>   把已生成的 mp4 入库为样板
 *   node tools/sample-lib.mjs gen <id>             调用 Pavo 免费通道生成样板（需登录，队列可能排队）
 *
 * gen 走 lib/pavo.mjs 的 pavoGenerate（无头、复用登录态），提示词取 prompts.json 同名模板。
 * 生成成功后自动下载到 ~/.toutiao-ops/pavo-videos/，本工具复制到库并更新 manifest。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'assets', 'pavo-library');
const MANIFEST = path.join(LIB, 'manifest.json');
const PROMPTS = path.join(LIB, 'prompts.json');
const PAVO_VIDEO_DIR = path.join(homedir(), '.toutiao-ops', 'pavo-videos');

const cmd = process.argv[2];
const arg = process.argv[3];
const arg2 = process.argv[4];
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2) + '\n');

function list() {
  const m = readJson(MANIFEST);
  const p = readJson(PROMPTS);
  console.log('样板库（status=ready 可用于合成/发布）:');
  for (const s of m.samples) {
    const tpl = p.templates[s.id];
    const f = path.join(ROOT, s.file);
    const size = fs.existsSync(f) ? (fs.statSync(f).size / 1048576).toFixed(1) + 'MB' : '缺文件';
    console.log(`  [${s.status}] ${s.id.padEnd(14)} ${s.name.padEnd(8)} ${size.padEnd(8)} ${tpl ? tpl.audio : ''}`);
  }
  console.log(`\n可用提示词模板 (${Object.keys(p.templates).length}): ${Object.keys(p.templates).join(', ')}`);
}

function showPrompt(id) {
  const p = readJson(PROMPTS);
  const tpl = p.templates[id];
  if (!tpl) { console.error('无此模板: ' + id); process.exit(1); }
  console.log(`【${tpl.name}】\n${tpl.prompt}`);
}

function add(id, mp4) {
  if (!id || !mp4) { console.error('用法: add <id> <mp4路径>'); process.exit(1); }
  if (!fs.existsSync(mp4)) { console.error('文件不存在: ' + mp4); process.exit(1); }
  const m = readJson(MANIFEST);
  const p = readJson(PROMPTS);
  const tpl = p.templates[id];
  const dest = path.join(LIB, id + '.mp4');
  fs.mkdirSync(LIB, { recursive: true });
  fs.copyFileSync(mp4, dest);
  const rec = {
    id, name: tpl ? tpl.name : id, file: `assets/pavo-library/${id}.mp4`,
    status: 'ready', duration: 0, resolution: '720x1280', hasAudio: true,
    source: 'pavo-free', model: 'Agnes Video 2.5 Flash',
    created: new Date().toISOString().slice(0, 10),
  };
  const idx = m.samples.findIndex((s) => s.id === id);
  if (idx >= 0) m.samples[idx] = rec; else m.samples.push(rec);
  m.updated = new Date().toISOString().slice(0, 10);
  writeJson(MANIFEST, m);
  console.log(JSON.stringify({ ok: true, added: rec }));
}

async function gen(id) {
  const p = readJson(PROMPTS);
  const tpl = p.templates[id];
  if (!tpl) { console.error('无此模板: ' + id); process.exit(1); }
  console.log(`提交 Pavo 生成「${tpl.name}」… 免费通道可能排队，全程不刷队列。`);
  const { pavoGenerate } = await import('../lib/pavo.mjs');
  const r = await pavoGenerate({ prompt: tpl.prompt, timeoutMs: 6 * 60 * 1000 });
  if (!r.ok) { console.log(JSON.stringify({ ok: false, id, ...r })); process.exit(1); }
  // 入库
  const m = readJson(MANIFEST);
  const dest = path.join(LIB, id + '.mp4');
  fs.copyFileSync(r.file, dest);
  const rec = {
    id, name: tpl.name, file: `assets/pavo-library/${id}.mp4`, status: 'ready',
    duration: 4.48, resolution: '720x1280', hasAudio: true, source: 'pavo-free',
    model: 'Agnes Video 2.5 Flash', pageUrl: r.pageUrl,
    created: new Date().toISOString().slice(0, 10),
  };
  const idx = m.samples.findIndex((s) => s.id === id);
  if (idx >= 0) m.samples[idx] = rec; else m.samples.push(rec);
  m.updated = new Date().toISOString().slice(0, 10);
  writeJson(MANIFEST, m);
  console.log(JSON.stringify({ ok: true, id, file: dest, size: r.size, pageUrl: r.pageUrl }));
}

(async () => {
  if (cmd === 'list' || !cmd) return list();
  if (cmd === 'prompt') return showPrompt(arg);
  if (cmd === 'prompts') return console.log(Object.keys(readJson(PROMPTS).templates).join('\n'));
  if (cmd === 'add') return add(arg, arg2);
  if (cmd === 'gen') return await gen(arg);
  console.error('未知命令: ' + cmd);
  process.exit(1);
})();
