/**
 * PDF 多页是否真的逐页出现：
 *   传一份 3 页 PDF，检查生成 3 个资产、列表里 3 张卡片、每张都有图。
 *
 * 用法：node test/probe-pdf.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.JW_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9385;
const APP = process.env.JW_APP || 'http://127.0.0.1:8765/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.errors = [];
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Runtime.exceptionThrown') {
        this.errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
      }
      if (m.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error('页面内异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result?.value;
  }
}

const problems = [];
const want = (cond, msg) => { if (!cond) problems.push(msg); };

const DROP_PDF = `
(async function () {
  var res = await fetch('test/samples/three-reports.pdf');
  var blob = await res.blob();
  var dt = new DataTransfer();
  dt.items.add(new File([blob], 'three-reports.pdf', { type: 'application/pdf' }));
  document.getElementById('dropzone').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  return 'dropped';
})()`;

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'jiaowolu-pdf-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`,
    '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });

  let ws;
  try {
    let target = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch { /* not ready */ }
      await sleep(300);
    }
    if (!target) throw new Error('打不开 Chrome 调试端口');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: APP });
    await sleep(3000);

    await cdp.eval(`(function(){
      localStorage.clear();
      localStorage.setItem('jiaowolu.startView','all');
      localStorage.setItem('jiaowolu.apiKey','sk-mock');
      return 1;
    })()`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await sleep(3500);

    console.log('[1/5] 传 3 页 PDF');
    await cdp.eval(DROP_PDF);
    for (let i = 0; i < 40; i++) {
      const n = await cdp.eval('window.__S ? window.__S.assets.length : 0');
      if (n >= 3) break;
      await sleep(500);
    }
    await sleep(800);

    console.log('[2/5] 检查资产与卡片');
    const info = await cdp.eval(`(function () {
      var cards = Array.prototype.map.call(document.querySelectorAll('#asset-strip .asset'), function (el) {
        var img = el.querySelector('img');
        return {
          label: (el.querySelector('.asset-foot span') || {}).textContent || '',
          natural: img ? img.naturalWidth + 'x' + img.naturalHeight : 'no-img'
        };
      });
      var strip = document.getElementById('asset-strip');
      return JSON.stringify({
        assets: window.__S.assets.length,
        kinds: window.__S.assets.map(function (a) { return a.kind; }),
        pages: window.__S.assets.map(function (a) { return a.pageNo; }),
        cards: cards,
        summary: (document.getElementById('report-summary') || {}).textContent || '',
        scrollW: strip ? strip.scrollWidth : 0,
        clientW: strip ? strip.clientWidth : 0
      });
    })()`);
    console.log('   ' + info);
    const d = JSON.parse(info);
    want(d.assets === 3, '3 页 PDF 应生成 3 个资产，实际 ' + d.assets);
    want(JSON.stringify(d.pages) === '[1,2,3]', '页码应为 1/2/3，实际 ' + JSON.stringify(d.pages));
    want(d.cards.length === 3, '列表里应有 3 张卡片，实际 ' + d.cards.length);
    want(d.cards.every((c) => /^\d+x\d+$/.test(c.natural) && !/^0x/.test(c.natural)), '每张卡片都要有图：' + JSON.stringify(d.cards));
    want(/3\s*页/.test(d.summary), '报告摘要应写 3 页，实际「' + d.summary + '」');

    console.log('[3/5] 一句话任务里传 3 页 PDF');
    await cdp.eval(`(function(){
      document.getElementById('btn-rules').click();
      document.getElementById('btn-task-ai').click();
      return 'opened';
    })()`);
    await sleep(600);
    const attached = await cdp.eval(`
      (async function () {
        var res = await fetch('test/samples/three-reports.pdf');
        var blob = await res.blob();
        var dt = new DataTransfer();
        dt.items.add(new File([blob], 'three-reports.pdf', { type: 'application/pdf' }));
        var input = document.getElementById('task-file');
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        for (var i = 0; i < 40; i++) {
          var imgs = document.querySelectorAll('#task-attach .task-attach-thumb');
          if (imgs.length) {
            return JSON.stringify({
              meta: (document.querySelector('#task-attach .task-attach-meta') || {}).textContent || '',
              thumbs: imgs.length,
              w: imgs[0].naturalWidth, h: imgs[0].naturalHeight
            });
          }
          await new Promise(function (r) { setTimeout(r, 300); });
        }
        return 'timeout';
      })()
    `);
    console.log('   ' + attached);
    if (attached && attached !== 'timeout') {
      const at = JSON.parse(attached);
      want(/3 页/.test(at.meta), '附件名应标出读了 3 页，实际「' + at.meta + '」');
      want(at.thumbs === 3, '应有 3 张缩略图（每页一张），实际 ' + at.thumbs);
    } else {
      problems.push('附件没能挂上（' + attached + '）');
    }

    console.log('[4/5] 上传报告时逐页判类型（mock 模型）');
    await cdp.eval(`(function(){
      document.querySelector('#task-dialog [data-close-task]') && document.querySelector('#task-dialog [data-close-task]').click();
      window.__cls = 0;
      window.Model.vision = async function (img, prompt) {
        if (String(prompt).indexOf('doc_type') !== -1) {
          var types = ['血常规', '生化', '出凝血'];
          var t = types[window.__cls % 3];
          window.__cls++;
          return { text: JSON.stringify({ doc_type: t, title: t + '报告单', confidence: 0.9 }), usage: {}, ms: 1 };
        }
        var i = window.__cls;
        return { text: JSON.stringify({ report_date: '2026-11-20', items: [] }), usage: {}, ms: 1, __i: i };
      };
      return 'mocked';
    })()`);
    await cdp.eval(`(function(){ document.getElementById('btn-run').click(); return 'run'; })()`);
    for (let i = 0; i < 60; i++) {
      const done = await cdp.eval(`(function(){
        return window.__S.assets.every(function (a) { return a.status === 'done' || a.status === 'error'; });
      })()`);
      if (done) break;
      await sleep(500);
    }
    const kinds = await cdp.eval(`(function(){
      return JSON.stringify({
        calls: window.__cls,
        types: window.__S.assets.map(function (a) { return a.docType || ''; }),
        pages: window.__S.assets.map(function (a) { return a.pageNo; }),
        status: window.__S.assets.map(function (a) { return a.status; })
      });
    })()`);
    console.log('   ' + kinds);
    {
      const k = JSON.parse(kinds);
      want(k.status.every((s) => s === 'done'), '三页都应识别完成，实际 ' + JSON.stringify(k.status));
      want(k.types.length === 3 && k.types.every(Boolean), '每页都要有自己的文书类型，实际 ' + JSON.stringify(k.types));
      want(new Set(k.types).size === 3, '三页应各自判一次类型（不同），实际 ' + JSON.stringify(k.types));
      want(k.calls >= 3, '判类型至少调用 3 次，实际 ' + k.calls);
    }

    console.log('[5/5] 页面异常检查');
    if (cdp.errors.length) console.log('   页面异常：', cdp.errors.slice(0, 3));
    want(cdp.errors.length === 0, '页面不应有未捕获异常');
  } finally {
    try { ws && ws.close(); } catch { /* ignore */ }
    try { chrome.kill(); } catch { /* ignore */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  if (problems.length) {
    console.log('\n不通过：');
    problems.forEach((p) => console.log('  - ' + p));
    process.exit(1);
  }
  console.log('\n通过：3 页 PDF 生成了 3 个资产、3 张卡片，每张都有图。');
}

main().catch((e) => { console.error('出错：', e.message); process.exit(1); });
