/* 交我录 · 一句话质控任务
 *
 * 模型只负责"听懂这句话要哪些页面、哪些必填"，剩下的事都在本地：
 *   1. 只认指标库里已有的页面 id 和指标 id（白名单，模型编的 id 一律丢弃并记警告）；
 *   2. 必填项必须属于已选页面，否则剔除；
 *   3. 结果先给用户看，点"确认"才写进本批规则。
 *
 * 不创建指标、不生成医学规则、不自动应用模型输出。
 */
(function (global) {
  'use strict';

  /* 用户能贴多长的要求：一整页清单也放得下，但不能无限长（模型上下文有限）。 */
  var MAX_REQ = 2000;

  /* 可关联的文书类型：取指标库的定义，去掉"其他"——
   * 把自定义页面挂到"其他"上，等于任何没认出来的文书都往这一页抽，没有意义。 */
  /* 可用的文书类型。优先用指标库里声明的清单；
   * 拿不到时从现有页面反推——否则单测里传进来的 Library 会被判成"没有类型"。 */
  function docTypes(Library) {
    var lib = Library || global.Library || {};
    var all = lib.DOC_TYPES || [];
    var list = all.filter(function (type) { return type && type !== '其他'; });
    if (list.length) return list;
    var pages = (typeof lib.pages === 'function') ? lib.pages() : [];
    var seen = [];
    pages.forEach(function (page) {
      var type = page && page.docType;
      if (type && type !== '其他' && seen.indexOf(type) === -1) seen.push(type);
    });
    return seen;
  }

  function strings(value) {
    if (!Array.isArray(value)) return [];
    var out = [];
    value.forEach(function (item) {
      var text = String(item == null ? '' : item).trim();
      if (text && out.indexOf(text) === -1) out.push(text);
    });
    return out;
  }

  function pageIdsOf(Library) {
    return Library.pages().map(function (page) { return page.id; });
  }

  function targetIdsOf(Library, pageIds) {
    var target = [];
    pageIds.forEach(function (pageId) {
      var page = Library.pageById(pageId);
      if (!page) return;
      (page.ids || []).forEach(function (id) {
        if (Library.byId(id) && target.indexOf(id) === -1) target.push(id);
      });
    });
    return target;
  }

  /* 给模型的目录：页面 id｜页面名｜文书类型｜该页指标（id=名称） */
  function buildCatalog(Library) {
    return Library.pages().map(function (page) {
      var items = (page.ids || []).map(function (id) {
        var ind = Library.byId(id);
        return ind ? id + '=' + ind.name : '';
      }).filter(Boolean).join('；');
      var type = page.docType ? '｜' + page.docType : '';
      return page.id + '｜' + page.name + type + '｜' + items;
    }).join('\n');
  }

  function buildPrompt(requirement, Library, hasImage) {
    return [
      '你是医疗数据录入工具的“质控任务配置器”，不是医生，也不做医学判断。',
      '把用户要求转换成"这一批要看哪些页面、哪些指标必须齐全"。',
      '优先使用下面目录里已有的页面和指标；只有当用户要求的项目在目录里确实找不到时，才新建。',
      '',
      '用户要求：' + requirement,
      '',
      hasImage ? [
        '随附一张单据的照片或截图。请先看它是什么单据（病案首页、血常规、生化、出凝血、病理、FISH、影像等），',
        '再根据单据上出现的项目和用户的要求，选出页面与必填项。图片只是线索：看不清或判断不了的项目放进 unmatched，不要猜。'
      ].join('') : '',
      '页面与指标目录（页面ID｜页面名｜文书类型｜该页指标）：',
      buildCatalog(Library),
      '',
      '只输出 JSON，不要 Markdown、不要解释：',
      '{"pageIds":["已有页面ID"],"requiredIndicatorIds":["已有指标ID"],',
      ' "newPages":[{"name":"新页面名","docType":"文书类型"}],',
      ' "newIndicators":[{"name":"新指标名","unit":"单位","ref":"参考范围","type":"num","page":"页面ID或新页面名","required":false}],',
      ' "summary":"用一句中文概括这次要整理哪些页面、哪些必填",',
      ' "unmatched":[{"text":"无法落实的原始要求","reason":"为什么无法落实"}]}',
      '',
      '规则：',
      '1. pageIds 与 newPages 至少有一项非空；requiredIndicatorIds 必须属于已选页面，可以为空。',
      '2. 只有"必须、必填、缺了要打回"才放进 requiredIndicatorIds 或 required:true；"有就录、可选、有结果就整理"一律不放。',
      '3. 新建是兜底：目录里已有同名或同义的页面/指标时必须直接用已有的，不要另建一个。',
      '4. 新页面必须给 docType，取值只能是：' + docTypes(Library).join('、') + '。缺文书类型的页面无法参与识别，会被丢掉。',
      '4b. 目录里没有这一类页面时（比如尿常规、粪便常规、血脂、糖化血红蛋白、血型），属于化验的类别就新建一个页面，docType 选最接近的那个（尿液检验/粪便检验/生化…）；不要因为"目录里没有"就把它丢进 unmatched。',
      '5. 新指标名照抄用户或单据上的叫法，不要自造缩写；type 只能是 num（数值）、text（文本）、date（日期）；拿不准单位/参考范围就留空。',
      '6. 数量上限：newPages 最多 8 个，newIndicators 最多 60 个；超出说明要求过宽，把多余部分放进 unmatched。',
      '7. 不得为诊断、病情判断、治疗建议、预后、用药、风险预测新建任何页面或指标，这类要求一律放进 unmatched。',
      '8. 拿不准的也放进 unmatched，不要猜。',
      '9. summary 不超过 60 个字，只概括"整理哪几页、哪几项必填"，不要逐条复述用户的要求——输出额度要留给页面和指标本身。',
      '10. 用户的要求可能很长（一整页清单）：宁可合并同类，也不要逐项展开成长篇；能放进已有页面的就别新建。'
    ].join('\n');
  }

  function parseJson(text) {
    var raw = String(text || '').trim()
      .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try {
      return JSON.parse(raw);
    } catch (e) {
      var a = raw.indexOf('{');
      var b = raw.lastIndexOf('}');
      if (a >= 0 && b > a) return JSON.parse(raw.slice(a, b + 1));
      throw new Error('模型返回的不是可解析的 JSON。');
    }
  }

  /* 库里有没有同名/同义的指标（按名称和同义词精确比，不做模糊匹配）。 */
  function findExistingIndicator(name, Library) {
    var norm = (global.IndicatorLib && global.IndicatorLib.normalize)
      ? global.IndicatorLib.normalize : function (s) { return String(s || '').trim().toLowerCase(); };
    var target = norm(name);
    var hit = null;
    var list = (typeof Library.indicators === 'function') ? Library.indicators() : [];
    list.forEach(function (ind) {
      if (hit) return;
      if (norm(ind.name) === target) { hit = ind; return; }
      (ind.aliases || []).forEach(function (a) {
        if (!hit && norm(a) === target) hit = ind;
      });
    });
    return hit;
  }

  /* 本地校验：不信任模型。返回 {pageIds, requiredIndicatorIds, newPages, newIndicators, summary, unmatched, warnings} */
  function sanitizePlan(raw, Library) {
    if (!raw || typeof raw !== 'object') throw new Error('模型没有返回任务配置对象。');

    var validPages = pageIdsOf(Library);
    var warnings = [];

    var pages = strings(raw.pageIds).filter(function (id) {
      var ok = validPages.indexOf(id) !== -1;
      if (!ok) warnings.push('已忽略不存在的页面：' + id);
      return ok;
    });

    // ---- 新建页面：必须给合法文书类型；同名已有则直接用已有的 ----
    var newPages = [];
    var pageAlias = {};        // 新页面名 → 已有页面 id（同名时）
    var pageNameSeen = {};
    (Array.isArray(raw.newPages) ? raw.newPages : []).forEach(function (p) {
      if (newPages.length >= 8) return;
      var name = String((p && p.name) || '').trim().slice(0, 20);
      if (!name) return;
      var key = name.toLowerCase().replace(/\s+/g, '');
      if (pageNameSeen[key]) return;
      var exists = null;
      Library.pages().forEach(function (pg) {
        if (!exists && String(pg.name).toLowerCase().replace(/\s+/g, '') === key) exists = pg;
      });
      if (exists) {
        pageAlias[name] = exists.id;
        warnings.push('页面「' + name + '」库里已有，直接用现有的');
        pageNameSeen[key] = 1;
        return;
      }
      var dt = String((p && p.docType) || '').trim();
      if (docTypes(Library).indexOf(dt) === -1) {
        warnings.push('新页面「' + name + '」没有可用的文书类型（' + (dt || '空') + '），已忽略——没有类型的页面模型不会去读');
        return;
      }
      pageNameSeen[key] = 1;
      newPages.push({ name: name, docType: dt });
    });

    // ---- 新建指标：同名/同义已有则复用；必须能挂到某个页面 ----
    var newIndicators = [];
    var indSeen = {};
    (Array.isArray(raw.newIndicators) ? raw.newIndicators : []).forEach(function (n) {
      if (newIndicators.length >= 60) return;
      var name = String((n && n.name) || '').trim().slice(0, 40);
      if (!name) return;
      var key = name.toLowerCase().replace(/\s+/g, '');
      if (indSeen[key]) return;
      var dup = findExistingIndicator(name, Library);
      if (dup) {
        warnings.push('指标「' + name + '」库里已有（' + dup.id + '），直接用现有的');
        return;
      }
      indSeen[key] = 1;
      var type = ['num', 'text', 'date'].indexOf(String((n && n.type) || 'num')) !== -1 ? String(n.type) : 'num';
      var pageRef = String((n && n.page) || '').trim();
      var known = validPages.indexOf(pageRef) !== -1 || pageAlias[pageRef] ||
        newPages.some(function (pg) { return pg.name === pageRef; });
      if (!known) {
        // 没指明或指了个不存在的地方：挂到这批的第一个页面，别丢
        pageRef = pages[0] || (newPages[0] && newPages[0].name) || '';
        if (pageRef) warnings.push('指标「' + name + '」没指定页面，已放到「' + pageRef + '」');
      }
      newIndicators.push({
        name: name,
        unit: String((n && n.unit) || '').trim().slice(0, 20),
        ref: String((n && n.ref) || '').trim().slice(0, 40),
        type: type,
        required: !!(n && n.required),
        pageRef: pageRef
      });
    });

    if (!pages.length && !newPages.length) {
      throw new Error('模型没有选出有效页面，请改用页面组手动配置。');
    }

    var target = targetIdsOf(Library, pages);
    var required = strings(raw.requiredIndicatorIds).filter(function (id) {
      if (!Library.byId(id)) {
        warnings.push('已忽略不存在的指标：' + id);
        return false;
      }
      if (target.indexOf(id) === -1) {
        warnings.push('必填项不在已选页面中，未应用：' + id);
        return false;
      }
      return true;
    });

    var unmatched = Array.isArray(raw.unmatched) ? raw.unmatched.slice(0, 20).map(function (item) {
      return {
        text: String((item && item.text) || '').slice(0, 200),
        reason: String((item && item.reason) || '').slice(0, 200)
      };
    }).filter(function (item) { return item.text; }) : [];

    return {
      pageIds: pages,
      requiredIndicatorIds: required,
      newPages: newPages,
      newIndicators: newIndicators,
      summary: String(raw.summary || '').trim().slice(0, 200),
      unmatched: unmatched,
      warnings: warnings
    };
  }

  /* 当前生效必填 = 激活页面组预设 ∪ add − drop。
   * 所以应用任务时，必须把"因为页面组合被激活、但不在这次任务里"的组预设显式 drop 掉，
   * 否则用户会看到一堆没要求过的红项。 */
  function toSelection(plan, Library) {
    var required = plan.requiredIndicatorIds.slice();
    var drop = [];
    Library.groups().forEach(function (group) {
      var pageIds = group.pageIds || [];
      var active = pageIds.length && pageIds.every(function (id) {
        return plan.pageIds.indexOf(id) !== -1;
      });
      if (!active) return;
      (group.reqIds || []).forEach(function (id) {
        if (required.indexOf(id) === -1 && drop.indexOf(id) === -1) drop.push(id);
      });
    });
    return { ids: plan.pageIds.slice(), add: required, drop: drop };
  }

  /* 多页材料：每页单独问一次，再把结果合起来。
   * 单页失败（空白页、糊到读不出）只记一条警告，不影响其他页。 */
  function mergePlans(plans) {
    var pageIds = [];
    var required = [];
    var newPages = [];
    var newIndicators = [];
    var warnings = [];
    var unmatched = [];
    var summary = '';
    var pageSeen = {};
    var reqSeen = {};
    var nameSeen = {};
    var indSeen = {};
    var noteSeen = {};
    var unmatchedSeen = {};

    plans.forEach(function (plan) {
      plan.pageIds.forEach(function (id) {
        if (!pageSeen[id]) { pageSeen[id] = 1; pageIds.push(id); }
      });
      plan.requiredIndicatorIds.forEach(function (id) {
        if (!reqSeen[id]) { reqSeen[id] = 1; required.push(id); }
      });
      plan.newPages.forEach(function (p) {
        var key = String(p.name || '').toLowerCase().replace(/\s+/g, '');
        if (nameSeen[key]) return;
        nameSeen[key] = 1;
        newPages.push(p);
      });
      plan.newIndicators.forEach(function (n) {
        var key = String(n.name || '').toLowerCase().replace(/\s+/g, '');
        if (indSeen[key]) return;
        indSeen[key] = 1;
        newIndicators.push(n);
      });
      (plan.warnings || []).forEach(function (w) {
        if (!noteSeen[w]) { noteSeen[w] = 1; warnings.push(w); }
      });
      (plan.unmatched || []).forEach(function (u) {
        var key = String(u.text || '');
        if (!key || unmatchedSeen[key]) return;
        unmatchedSeen[key] = 1;
        unmatched.push(u);
      });
      if (!summary && plan.summary) summary = plan.summary;
    });

    return {
      pageIds: pageIds,
      requiredIndicatorIds: required,
      newPages: newPages,
      newIndicators: newIndicators,
      summary: summary,
      unmatched: unmatched,
      warnings: warnings
    };
  }

  /* 关于"额度"：服务端对 max_tokens 有上限（这个模型是 8192），没法真的关掉。
   * 而且把额度直接拉满反而更容易翻车——模型会把额度耗在思考里，正文为空。
   * 实测的做法是：从 4096 起，被截断/写空就往上加一档，每档再重试一次
   * （同样的输入两次结果可能不同，空正文多半是随机性，不是真的写不下）。 */
  var BUDGETS = [4096, 6144, 8192];
  var RETRY_SAME = 1;
  var RETRYABLE = { truncated: 1, badjson: 1, empty: 1 };

  async function callModel(fn, payload, prompt) {
    var lastErr = null;
    for (var i = 0; i < BUDGETS.length; i++) {
      for (var k = 0; k <= RETRY_SAME; k++) {
        try {
          return await fn(payload, prompt, { maxTokens: BUDGETS[i], json: true });
        } catch (e) {
          lastErr = e;
          // 服务端不接受这个额度（400）：降档再试
          if (e && e.status === 400) break;
          if (!(e && RETRYABLE[e.code])) throw e;   // 鉴权、网络之类，别浪费时间
          if (k === RETRY_SAME) break;              // 同一档试过两次了，往上加
        }
      }
    }
    throw lastErr;
  }

  async function propose(requirement, Library, Model, options) {
    var opt = options || {};
    var images = Array.isArray(opt.images) ? opt.images.filter(Boolean) : [];
    if (!images.length && opt.image) images = [opt.image];
    var text = String(requirement || '').trim();
    if (!images.length && (text.length < 2 || text.length > MAX_REQ)) {
      throw new Error('任务要求请填写 2～' + MAX_REQ + ' 个字符，或附上一张单据照片。');
    }
    if (images.length && text.length > MAX_REQ) {
      throw new Error('任务要求请控制在 ' + MAX_REQ + ' 个字符以内。');
    }
    if (!Model) throw new Error('当前模型客户端不可用。');

    if (!images.length) {
      if (typeof Model.text !== 'function') throw new Error('当前模型客户端还不支持文本任务配置。');
      var prompt = buildPrompt(text, Library, false);
      var response = await callModel(function (payload, p, o) {
        return Model.text(p, o);
      }, null, prompt);
      return sanitizePlan(parseJson(response.text), Library);
    }

    if (typeof Model.vision !== 'function') throw new Error('当前模型客户端还不支持读图。');
    var plans = [];
    var failures = [];
    for (var i = 0; i < images.length; i++) {
      var head = images.length > 1
        ? '这是同一份材料的第 ' + (i + 1) + ' / ' + images.length + ' 页。只判断这一页，不要替别的页做主。\n'
        : '';
      var p = buildPrompt((text || '（没有文字要求，请只根据这些单据判断）'), Library, true);
      try {
        var r = await callModel(function (img, pr, o) {
          return Model.vision(img, pr, o);
        }, images[i], head + p);
        plans.push(sanitizePlan(parseJson(r.text), Library));
      } catch (e) {
        // 兜底：有的材料会把额度全耗在思考上，正文一句不剩。
        // 这时退成"只选页面"的简化要求再问一次，至少让人能用。
        var rescue = null;
        try {
          var simple = (head + p) + '\n\n【简化模式】只输出 pageIds；requiredIndicatorIds 可以为空；' +
            'newPages、newIndicators 一律输出空数组；summary 一句话。';
          var r2 = await Model.vision(images[i], simple, { maxTokens: 2048, json: true });
          rescue = sanitizePlan(parseJson(r2.text), Library);
        } catch (e2) {
          rescue = null;
        }
        if (rescue) {
          rescue.warnings = (rescue.warnings || []).concat(
            '第 ' + (i + 1) + ' 页按简化模式生成（只选了页面，必填和新建没有读出来）。'
          );
          plans.push(rescue);
        } else {
          failures.push('第 ' + (i + 1) + ' 页没读出可用的配置：' + (e.message || e));
        }
      }
    }
    if (!plans.length) throw new Error('这几页都没能给出可用的配置。' + failures.join('；'));
    var merged = mergePlans(plans);
    if (failures.length) merged.warnings = merged.warnings.concat(failures);
    return merged;
  }

  var api = {
    DOC_TYPES: docTypes,
    buildCatalog: buildCatalog,
    buildPrompt: buildPrompt,    parseJson: parseJson,
    sanitizePlan: sanitizePlan,
    toSelection: toSelection,
    propose: propose
  };
  global.TaskAssistant = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
