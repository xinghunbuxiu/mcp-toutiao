import { chromium } from 'playwright';
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1440, height: 1250 }, deviceScaleFactor: 2 });
const errs = [];
p.on('pageerror', e => errs.push('PAGEERROR: ' + e.message));
p.on('console', m => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text().slice(0, 160)); });
await p.goto('http://127.0.0.1:18765/', { waitUntil: 'networkidle' });
await p.waitForTimeout(1500);
const views = ['home','diagnose','content','ideas','comments','activity','tasks','drafts','brain','settings'];
for (const v of views) {
  await p.click(`.nav-item[data-v="${v}"]`).catch(e => errs.push('CLICK FAIL ' + v));
  await p.waitForTimeout(1100);
  const info = await p.evaluate(() => {
    const el = document.querySelector('.view.on');
    const txt = el?.innerText || '';
    const empties = [...el.querySelectorAll('.hint')].filter(h=>/暂无|还没有|失败|错误/.test(h.innerText)).map(h=>h.innerText.slice(0,60));
    return { id: el?.id, len: txt.length, head: txt.slice(0,80).replace(/\n/g,' / '), empties };
  });
  console.log(v.padEnd(9), info.id, String(info.len).padStart(5), '|', info.head);
  if (info.empties.length) console.log('   空态:', info.empties.join(' ;; '));
  await p.screenshot({ path: `/tmp/v-${v}.png`, fullPage: true });
}
console.log('\nERRORS:', errs.length ? errs.join('\n') : 'none');
await b.close();
