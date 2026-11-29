/**
 * 「原报告优先」的验证：
 * 只要某一项在任何一份化验单里读到过，就不采用出院小结正文里的数字——
 * 哪怕出院小结的日期更晚。没有化验单时才退回正文，并保留"同一页多个值"的提示。
 *
 * 不联网、不调用模型。用法：node test/probe-table-priority.mjs
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHROME = process.env.JW_CHROME || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 9383;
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
function want(cond, msg) { if (!cond) problems.push(msg); }

async function main() {
  const profile = mkdtempSync(join(tmpdir(), 'jiaowolu-tabpri-'));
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
      } catch { /* 还没起来 */ }
      await sleep(300);
    }
    if (!target) throw new Error('打不开 Chrome 调试端口');

    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
    const cdp = new CDP(ws);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: APP });
    await sleep(3500);

    console.log('[1] 注入：一份血常规（表格）+ 一份更晚的出院小结（正文，两个不同值）');
    const setup = await cdp.eval(`(function () {
      localStorage.clear(); localStorage.setItem('jiaowolu.startView', 'all');
      var S = window.__S;
      var px = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      S.patients = [{ id: 'p1', code: '患者 01' }];
      S.currentId = 'p1';
      S.assets = [
        { id: 'a1', patientId: 'p1', kind: 'image', name: '血常规.jpg', fileIndex: 1, pageNo: 1, dataUrl: px,
          width: 800, height: 600, lowRes: false, status: 'done', docType: '血常规', reportType: '血常规',
          reportDate: '2026-07-31', sentIds: [] },
        { id: 'a2', patientId: 'p1', kind: 'image', name: '出院记录.jpg', fileIndex: 2, pageNo: 1, dataUrl: px,
          width: 800, height: 600, lowRes: false, status: 'done', docType: '出院小结', reportType: '出院小结',
          reportDate: '2026-08-12', sentIds: [] }
      ];
      S.observations = [
        { id: 'o1', patientId: 'p1', assetId: 'a1', indicatorId: 'WBC', rawName: '白细胞计数', value: '3.93', unit: '10^9/L', date: '2026-07-31', confidence: 0.95, method: 'exact-alias', src: 'table' },
        { id: 'o2', patientId: 'p1', assetId: 'a1', indicatorId: 'HGB', rawName: '血红蛋白', value: '118', unit: 'g/L', date: '2026-07-31', confidence: 0.95, method: 'exact-alias', src: 'table' },
        { id: 'o3', patientId: 'p1', assetId: 'a2', indicatorId: 'WBC', rawName: '白细胞计数', value: '5.65', unit: '10^9/L', date: '2026-08-12', confidence: 0.9, method: 'text-model', src: 'narrative' },
        { id: 'o4', patientId: 'p1', assetId: 'a2', indicatorId: 'WBC', rawName: '白细胞计数', value: '12.38', unit: '10^9/L', date: '2026-08-12', confidence: 0.85, method: 'text-model', src: 'narrative' },
        { id: 'o5', patientId: 'p1', assetId: 'a2', indicatorId: 'DIAGTYPE', rawName: '出院诊断', value: '滤泡性淋巴瘤 II 级', date: '2026-08-12', confidence: 0.9, method: 'text-model', src: 'narrative' }
      ];
      S.seq = { asset: 9, obs: 9, patient: 9, review: 0, event: 0 };
      S.running = false;
      document.querySelector('#btn-results-all').click();
      return S.observations.length;
    })()`);
    await sleep(600);
    want(setup === 5, '注入的观测值不是 5 条');

    console.log('[2] 有化验单时：WBC 必须取报告上的 3.93，不能取出院小结的 5.65');
    const wbc = await cdp.eval(`(function () {
      var tr = document.querySelector('#grid-body tr[data-ind="WBC"]');
      if (!tr) return null;
      return {
        cls: tr.className,
        badge: (tr.querySelector('.badge') || {}).textContent || '',
        value: (tr.querySelector('.val-input') || {}).value || '',
        src: (tr.querySelector('.src-link') || {}).textContent || ''
      };
    })()`);
    console.log('   WBC 行：', JSON.stringify(wbc));
    want(wbc && wbc.value === '3.93', 'WBC 没取化验单的值，实际是 ' + (wbc && wbc.value));
    want(wbc && !/low|conflict/.test(wbc.cls), 'WBC 被标成了待核对：' + (wbc && wbc.cls));
    want(wbc && wbc.badge === '已识别', 'WBC 标记不是已识别，实际 ' + (wbc && wbc.badge));
    want(wbc && wbc.src.indexOf('文中') < 0, 'WBC 的来源仍标着「文中」');

    console.log('[3] HGB 同样取报告值');
    const hgb = await cdp.eval(`(function () {
      var tr = document.querySelector('#grid-body tr[data-ind="HGB"]');
      return tr ? ((tr.querySelector('.val-input') || {}).value || '') : null;
    })()`);
    want(hgb === '118', 'HGB 取错了，实际 ' + hgb);

    console.log('[4] 只有正文才有的字段（诊断分型）照样显示');
    const diag = await cdp.eval(`(function () {
      var tr = document.querySelector('#grid-body tr[data-ind="DIAGTYPE"]');
      return tr ? ((tr.querySelector('.val-input') || {}).value || '') : null;
    })()`);
    console.log('   诊断分型：', diag);
    want(diag && diag.indexOf('滤泡') >= 0, '诊断分型没显示出来，实际 ' + diag);

    console.log('[5] 去掉化验单后：退回正文，并标出「同一页多个值」');
    await cdp.eval(`(function () {
      var S = window.__S;
      S.observations = S.observations.filter(function (o) { return o.assetId !== 'a1'; });
      S.assets = S.assets.filter(function (a) { return a.id !== 'a1'; });
      document.querySelector('#btn-results-all').click();
      return S.observations.length;
    })()`);
    await sleep(600);
    const fallback = await cdp.eval(`(function () {
      var tr = document.querySelector('#grid-body tr[data-ind="WBC"]');
      if (!tr) return null;
      return { cls: tr.className, badge: (tr.querySelector('.badge') || {}).textContent || '' };
    })()`);
    console.log('   WBC 行：', JSON.stringify(fallback));
    want(fallback && /low/.test(fallback.cls), '退回正文后 WBC 没有标成待确认');
    want(fallback && fallback.badge === '同一页多个值', '退回正文后没有提示多值，实际 ' + (fallback && fallback.badge));

    const errs = cdp.errors.filter(Boolean);
    if (errs.length) console.log('   页面异常：', errs.slice(0, 2));

    if (problems.length) {
      console.log('\n不通过：');
      problems.forEach((p) => console.log('  - ' + p));
      process.exitCode = 1;
    } else {
      console.log('\n通过：有化验单时一律用化验单，正文只作兜底且多值会提示。');
    }
  } finally {
    try { ws && ws.close(); } catch { /* 忽略 */ }
    try { chrome.kill(); } catch { /* 忽略 */ }
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

main().catch((e) => { console.error('出错：', e.message); process.exitCode = 1; });
