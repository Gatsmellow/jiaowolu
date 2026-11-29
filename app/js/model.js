/* 模型客户端：从浏览器直接调用模型服务。
 *
 * 为什么直连：我们不做后端，也不替用户托管 Key。Key 存在本机 localStorage，
 * 请求从浏览器直接发往**用户自己选择的模型服务**。
 *
 * 数据流要说准确：
 *   - 在线访问、以及任何一次"识别"，都需要联网；
 *   - 本地双击 start.bat 只是把页面发给浏览器（静态文件服务），
 *     不代表模型识别是离线的；
 *   - PDF 拆页、文字层提取、页面渲染确实在浏览器本地完成；
 *   - 点击"开始识别"后，报告页图片会由浏览器发送给使用者配置的模型服务商，
 *     由对方完成识别。报告不经过开发者服务器，但**不能说"任何第三方都收不到"**；
 *   - 因此"导出时隐藏身份信息"只作用于导出文件，不等于发给模型前脱敏。
 *
 * 已验证：DeepSeek 官方接口允许浏览器跨域直连（预检返回 Access-Control-Allow-Origin）。
 * 换成别的服务商时，先在浏览器控制台确认没有 CORS 报错。
 */
(function (global) {
  'use strict';

  var KEY_STORE = 'jiaowolu.apiKey';
  var CFG_STORE = 'jiaowolu.modelConfig';
  var DEFAULT_BASE = 'https://api.deepseek.com';
  var DEFAULT_MODEL = 'deepseek-flash';

  var cfg = load();
  var usage = { calls: 0, promptTokens: 0, completionTokens: 0, ms: 0, failures: 0 };

  function load() {
    var c = { base: DEFAULT_BASE, model: DEFAULT_MODEL, apiKey: '' };
    try {
      var raw = localStorage.getItem(CFG_STORE);
      if (raw) {
        var o = JSON.parse(raw);
        if (o.base) c.base = o.base;
        if (o.model) c.model = o.model;
      }
      c.apiKey = localStorage.getItem(KEY_STORE) || '';
    } catch (e) { /* localStorage 不可用时退回内存 */ }
    return c;
  }

  function save() {
    try {
      localStorage.setItem(KEY_STORE, cfg.apiKey || '');
      localStorage.setItem(CFG_STORE, JSON.stringify({ base: cfg.base, model: cfg.model }));
    } catch (e) { /* 隐私模式下可能失败，忽略 */ }
  }

  function getConfig() {
    return { base: cfg.base, model: cfg.model, hasKey: !!cfg.apiKey };
  }

  function setConfig(next) {
    if (next.base != null) cfg.base = String(next.base).trim().replace(/\/+$/, '') || DEFAULT_BASE;
    if (next.model != null) cfg.model = String(next.model).trim() || DEFAULT_MODEL;
    if (next.apiKey != null) cfg.apiKey = String(next.apiKey).trim();
    save();
  }

  // 把服务端错误翻成人话——大部分失败其实是 Key 或余额，不是"系统故障"
  function humanError(status, body) {
    var detail = '';
    try {
      var j = JSON.parse(body);
      detail = (j.error && (j.error.message || j.error.type)) || j.message || '';
    } catch (e) { detail = String(body || '').slice(0, 120); }
    // 服务商的报错正文偶尔会把请求内容回显出来。这里把长数字串抹掉，
    // 免得身份证号、手机号顺着"调用失败：..."出现在提示条或被导出的错误日志里。
    detail = String(detail).replace(/\d{11,}/g, '***').slice(0, 160);

    if (status === 401) return 'API Key 无效或已过期，请在"设置"里重新填写。';
    if (status === 402) return '账号余额不足。';
    if (status === 403) return '这个 Key 没有调用该模型的权限。';
    if (status === 404) return '接口地址或模型名不对：' + (detail || '404');
    if (status === 429) return '请求太频繁，被限流了，稍等几秒再试。';
    if (status >= 500) return '模型服务暂时不可用（HTTP ' + status + '）。';
    return '调用失败（HTTP ' + status + '）' + (detail ? '：' + detail : '');
  }

  /* 发一次对话请求。有图就走视觉结构，没图只发文字。
   * 错误处理、重试、用量统计都只在这一处，避免另写一套缺胳膊少腿的 fetch。
   * @param {string} content  data:image/jpeg;base64,... 形式的页面图片；空串表示纯文本请求
   * @param {string} prompt   指令
   * @param {object} opt      {maxTokens, signal, json}
   * @returns {Promise<{text, usage, ms}>}
   */
  async function request(content, prompt, opt) {
    opt = opt || {};
    if (!cfg.apiKey) throw new Error('还没有填写 API Key。点右上角"设置"填一个，只保存在这台电脑的浏览器里。');

    var body = {
      model: cfg.model,
      temperature: 0,
      max_tokens: opt.maxTokens || 2400,
      messages: [{
        role: 'user',
        content: content ? [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: content } }
        ] : [{ type: 'text', text: prompt }]
      }]
    };
    if (opt.json !== false) body.response_format = { type: 'json_object' };

    var t0 = performance.now();
    var resp = null;
    // 电脑睡醒、切换网络之后，第一条请求经常直接失败（旧连接已经死了但浏览器还在复用）。
    // 重试一次就够了；不重试的话用户会以为程序坏了。
    for (var attempt = 0; attempt < 2 && !resp; attempt++) {
      try {
        resp = await fetch(cfg.base + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + cfg.apiKey
          },
          body: JSON.stringify(body),
          signal: opt.signal
        });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        if (opt.signal && opt.signal.aborted) throw e;
        if (attempt === 0) await new Promise(function (r) { setTimeout(r, 700); });
        else {
          usage.failures++;
          throw new Error('连不上模型服务。可能是网络不通，或该服务未开放浏览器直连（CORS）。');
        }
      }
    }

    var ms = Math.round(performance.now() - t0);
    var raw = await resp.text();

    if (!resp.ok) {
      usage.failures++;
      var he = new Error(humanError(resp.status, raw));
      he.status = resp.status;   // 上层要区分"额度被服务端拒绝(400)"和别的错误
      throw he;
    }

    var data;
    try { data = JSON.parse(raw); } catch (e) { throw new Error('模型返回的不是 JSON。'); }

    var choice = (data.choices && data.choices[0]) || {};
    var msg = choice.message;
    var text = (msg && (msg.content || '')) || '';
    var finish = choice.finish_reason || '';
    var u = data.usage || {};

    usage.calls++;
    usage.promptTokens += u.prompt_tokens || 0;
    usage.completionTokens += u.completion_tokens || 0;
    usage.ms += ms;

    if (!text.trim()) {
      var e1 = new Error(finish === 'length'
        ? '模型的输出额度在思考阶段就用完了，换更大的额度重试。'
        : (content ? '模型返回了空内容。图片可能太小或太模糊，也可能是这个模型不支持图片输入。'
                   : '模型返回了空内容，请重试或换一个模型。'));
      e1.code = finish === 'length' ? 'truncated' : 'empty';
      throw e1;
    }
    if (finish === 'length') {
      // 内容写到一半被截断：JSON 多半是残的，交给上层用更大额度重试
      var e2 = new Error('这一页要写的内容超过了模型单次输出上限，结果被截断了。');
      e2.code = 'truncated';
      e2.partial = text;
      throw e2;
    }
    return { text: text, usage: u, ms: ms };
  }

  function vision(dataUrl, prompt, opt) {
    return request(dataUrl, prompt, opt);
  }

  /* 纯文本请求：一句话质控任务用这个。 */
  function text(prompt, opt) {
    return request('', prompt, opt);
  }

  function getUsage() {
    var u = Object.assign({}, usage);
    u.avgMs = u.calls ? Math.round(u.ms / u.calls) : 0;
    return u;
  }

  function resetUsage() {
    usage = { calls: 0, promptTokens: 0, completionTokens: 0, ms: 0, failures: 0 };
  }

  global.Model = {
    getConfig: getConfig,
    setConfig: setConfig,
    vision: vision,
    text: text,
    getUsage: getUsage,
    resetUsage: resetUsage,
    DEFAULTS: { base: DEFAULT_BASE, model: DEFAULT_MODEL }
  };
})(window);
