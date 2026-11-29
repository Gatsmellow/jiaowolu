/**
 * "重新识别"里的文书类型下拉，应该跟着当前勾选的页面走：
 * 勾常规页面组 → 只出现常规那几类；切到淋巴瘤专项 → 才出现病理/FISH/骨髓流式这些。
 *
 * 纯本地断言，不调模型。
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.JW_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9386;
const APP = process.env.JW_APP || 'http://127.0.0.1:8765/';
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
  const profile = mkdtempSync(join(tmpdir(), 'jiaowolu-retype-'));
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
      } catch (e) {}
      await sleep(300);
    }
    if (!wsUrl) throw new Error('连不上 Chrome 调试端口');
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    const cdp = new CDP(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    console.log('[1/3] 打开页面');
    await cdp.send('Page.navigate', { url: APP });
    await sleep(2500);
    for (let i = 0; i < 40; i++) {
      if (await cdp.eval('typeof window.__activeTypes === "function"')) break;
      await sleep(300);
    }

    console.log('[2/3] 勾「常规页面组」');
    const common = await cdp.eval(`(function(){
      var lib = window.Library;
      var g = lib.groups().filter(function (x) { return x.id === 'common'; })[0];
      var sel = { ids: g.pageIds.slice(), add: [], drop: [] };
      localStorage.setItem('jiaowolu.selectedPages.v4', JSON.stringify(sel));
      location.reload();
      return JSON.stringify(g.pageIds);
    })()`);
    await sleep(2500);
    for (let i = 0; i < 40; i++) {
      if (await cdp.eval('typeof window.__activeTypes === "function"')) break;
      await sleep(300);
    }
    const typesCommon = JSON.parse(await cdp.eval('JSON.stringify(window.__activeTypes())'));
    console.log('   常规组页面：' + common);
    console.log('   下拉选项：' + JSON.stringify(typesCommon));

    console.log('[3/3] 切到「淋巴瘤专项检查」');
    await cdp.eval(`(function(){
      var lib = window.Library;
      var g = lib.groups().filter(function (x) { return x.id === 'lymphoma'; })[0];
      localStorage.setItem('jiaowolu.selectedPages.v4', JSON.stringify({ ids: g.pageIds.slice(), add: [], drop: [] }));
      location.reload();
      return 'ok';
    })()`);
    await sleep(2500);
    for (let i = 0; i < 40; i++) {
      if (await cdp.eval('typeof window.__activeTypes === "function"')) break;
      await sleep(300);
    }
    const typesLymph = JSON.parse(await cdp.eval('JSON.stringify(window.__activeTypes())'));
    console.log('   下拉选项：' + JSON.stringify(typesLymph));

    want(typesCommon.indexOf('病理') < 0, '常规页面组下不该出现「病理」，实际：' + typesCommon.join(','));
    want(typesCommon.indexOf('FISH') < 0, '常规页面组下不该出现「FISH」');
    want(typesCommon.indexOf('血常规') >= 0, '常规页面组下应有「血常规」');
    want(typesLymph.indexOf('病理') >= 0, '淋巴瘤组下应出现「病理」');
    want(typesLymph.length > typesCommon.length, '淋巴瘤组的选项应多于常规组，实际 ' + typesCommon.length + ' vs ' + typesLymph.length);
    want(typesCommon.indexOf('其他') >= 0, '「其他」应始终保留');

    if (problems.length) {
      console.log('\n不通过：');
      problems.forEach((p) => console.log('  - ' + p));
      process.exitCode = 1;
    } else {
      console.log('\n通过：重新识别的文书类型跟着当前页面组走，切组后选项会变。');
    }
  } catch (e) {
    console.log('\n出错：', e.message);
    process.exitCode = 1;
  } finally {
    try { chrome.kill(); } catch (e) {}
    await sleep(400);
    try { rmSync(profile, { recursive: true, force: true }); } catch (e) {}
    process.exit(process.exitCode || 0);
  }
})();
