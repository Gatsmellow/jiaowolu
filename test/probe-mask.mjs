/**
 * 本地遮盖：发图给模型之前，先把身份信息涂白。
 *
 * 断言四件事：
 *  1. 打开遮盖后，asset.masked 为 true、maskHits > 0；
 *  2. 打到码之后，再拿图上那行"姓名 = 某某某"去问一次 OCR，已经找不到原来的名字；
 *  3. 但表格内容还在（白细胞计数那一行没被涂掉）；
 *  4. 关掉开关后，图原样发出去（masked 为 false）。
 *
 * 依赖本机 server.py 的 /ocr（Windows 自带 OCR，或退回 RapidOCR）。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.JW_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9388;
const APP = process.env.JW_APP || 'http://127.0.0.1:8765/';
const IMG = 'test/samples/demo/A-02-cbc-20261105.jpg';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiting = new Map();
    this.errors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.waiting.has(msg.id)) {
        const { resolve, reject } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.errors.push(msg.params.exceptionDetails.text);
      }
      if (msg.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

const problems = [];
function want(ok, msg) { if (!ok) problems.push(msg); }

(async () => {
  const profile = mkdtempSync(join(tmpdir(), 'jiaowolu-mask-'));
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
    '--no-first-run', '--disable-gpu', '--window-size=1440,900', 'about:blank'
  ], { stdio: 'ignore' });

  try {
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
        const page = list.find((t) => t.type === 'page');
        if (page) { wsUrl = page.webSocketDebuggerUrl; break; }
      } catch (e) { /* retry */ }
      await sleep(300);
    }
    if (!wsUrl) throw new Error('连不上 Chrome 调试端口');
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    const cdp = new CDP(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    await cdp.send('Page.navigate', { url: APP });
    let ready = false;
    for (let i = 0; i < 120; i++) {
      ready = await cdp.eval('!!window.__S && location.href.indexOf("127.0.0.1") >= 0').catch(() => false);
      if (ready) break;
      await sleep(250);
    }
    if (!ready) throw new Error('页面没加载起来（' + APP + '），先确认 server.py 在跑');

    let engine = null;
    try {
      engine = await cdp.eval('(async () => { var r = await fetch("./ocr/status"); var j = await r.json(); return j; })()');
    } catch (e) {
      engine = { ready: false, error: String(e && e.message || e) };
    }
    console.log('  本地 OCR：', JSON.stringify(engine));
    if (!engine || !engine.ready) {
      console.log('\n跳过：这台机器上 /ocr 不可用（' + ((engine && engine.error) || '未知') + '）。');
      process.exitCode = 2;
      return;
    }

    console.log('[1/5] 打开遮盖，拖一张带身份信息的单据');
    await cdp.eval(`localStorage.setItem('jiaowolu.localMask','1'); localStorage.setItem('jiaowolu.startView','all'); "ok"`);
    await cdp.send('Page.reload');
    await sleep(1200);
    for (let i = 0; i < 80; i++) {
      const ok = await cdp.eval('!!window.__S').catch(() => false);
      if (ok) break;
      await sleep(250);
    }

    const dropped = await cdp.eval(`(async () => {
      const buf = await (await fetch(${JSON.stringify(IMG)}, { cache: 'no-store' })).arrayBuffer();
      const file = new File([buf], 'A-02-cbc.jpg', { type: 'image/jpeg' });
      const dt = new DataTransfer();
      dt.items.add(file);
      document.getElementById('dropzone').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return 'dropped';
    })()`);
    console.log('    ', dropped);

    let asset = null;
    for (let i = 0; i < 120; i++) {
      asset = await cdp.eval(`(function () {
        var a = window.__S.assets[0];
        if (!a || !a.dataUrl) return null;
        return { id: a.id, masked: !!a.masked, hits: a.maskHits || 0, w: a.width, h: a.height, status: a.status };
      })()`);
      if (asset && asset.masked) break;
      await sleep(300);
    }
    console.log('  资产：', JSON.stringify(asset));
    want(!!asset, '没有生成资产');
    want(asset && asset.masked === true, '遮盖开关打开但 asset.masked 不是 true');
    want(asset && asset.hits > 0, '没有涂掉任何一行（maskHits 为 0）');

    console.log('[2/5] 拿打码后的图再 OCR 一次，看原来那些身份信息还在不在');
    const after = await cdp.eval(`(async () => {
      var a = window.__S.assets[0];
      var r = await fetch('./ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ image: a.dataUrl }) });
      var j = await r.json();
      var text = (j.boxes || []).map(function (b) { return b.text; }).join('');
      return { n: (j.boxes || []).length, text: text };
    })()`);
    const flat = (after.text || '').replace(/\s+/g, '');
    console.log('    打码后 OCR 文本长度：', flat.length, ' 框数：', after.n);
    want(!/赵明远|9000024680|310101199001011234|13800001234/.test(flat),
      '打码后仍能 OCR 出身份信息：' + flat.slice(0, 80));
    want(/白细胞计数|红细胞计数|血红蛋白/.test(flat), '表格内容被误涂了（找不到化验项目名）');

    console.log('[3/5] 关掉开关，应该原样发出去');
    await cdp.eval(`localStorage.setItem('jiaowolu.localMask','0'); localStorage.setItem('jiaowolu.startView','all'); "ok"`);
    await cdp.send('Page.reload');
    await sleep(1200);
    for (let i = 0; i < 80; i++) {
      const ok = await cdp.eval('!!window.__S').catch(() => false);
      if (ok) break;
      await sleep(250);
    }
    await cdp.eval(`(async () => {
      const buf = await (await fetch(${JSON.stringify(IMG)}, { cache: 'no-store' })).arrayBuffer();
      const file = new File([buf], 'A-02-cbc.jpg', { type: 'image/jpeg' });
      const dt = new DataTransfer();
      dt.items.add(file);
      document.getElementById('dropzone').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      return 'dropped';
    })()`);
    let off = null;
    for (let i = 0; i < 60; i++) {
      off = await cdp.eval(`(function () {
        var a = window.__S.assets[0];
        if (!a || !a.dataUrl) return null;
        return { masked: !!a.masked, hits: a.maskHits || 0 };
      })()`);
      if (off) break;
      await sleep(250);
    }
    console.log('  关闭后：', JSON.stringify(off));
    want(off && off.masked === false, '关掉开关后仍然打了码');

    console.log('[4/5] 页面异常：', cdp.errors.length ? cdp.errors.slice(0, 2) : '无');
    want(cdp.errors.length === 0, '页面有异常：' + (cdp.errors[0] || ''));

    console.log('[5/5] 结果');
    if (problems.length) {
      console.log('\n不通过：\n  - ' + problems.join('\n  - '));
      process.exitCode = 1;
    } else {
      console.log('\n通过：身份信息被涂掉、表格内容还在、关掉开关后恢复原样。');
    }
  } finally {
    try { chrome.kill(); } catch (e) { /* ignore */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
})();
