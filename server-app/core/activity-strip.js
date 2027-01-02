// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// activity-strip.js — 状态区活动条（服务器真理渲染器）
//
// 一句话：**这一整块 UI 属于服务器，客户端只是画笔。**
//   · 槽位（豆腐块）、卡片（点开的窗）、文案、数值、颜色、宽度、顺序、显隐
//     —— 全部来自 GET /api/qqqide/activity 的 ui 字段；
//   · 多步交互（选账单 / 领取 / 确认）—— 由 POST /api/qqqide/activity/act
//     回吐新卡片，客户端只负责替换渲染；
//   · 本文件不含任何活动名、活动文案、活动规则、活动颜色表。
//     新增 / 下架 / 改档 / 加活动 = 只改服务端，客户端零升级。
//   · 无本地兜底：没登录 / 拉不到 / 服务端没给槽位 → 区域宽度归零、什么都不画。
//
// 契约见 gaea/internal/http/handlers_qqqide_activity_ui.go（唯一真理源）。
//
// 性能：
//   · 一次 GET 覆盖整条 + 全部卡片（每张卡片随槽位一起下发，点开零请求）；
//   · 倒计时在本地每秒 tick，只改文本节点（零布局重建）；
//   · 服务端给 next = 状态切换时刻（免费窗口起止），到点才重拉；
//     轮询间隔 = 服务端 ttl（默认 120s），隐藏窗口零请求，广播刷新 20s 闸门；
//   · 内容签名不变 → 零 DOM 写。
//
// 能力协商：请求带 caps=act1[,ad1][,doc1],promo1（按真实能力拼，不是版本号）+ ver=客户端版本：
//   · ad1    = 有投放面桥（广告窗由壳层独立创建）——本文件只发 start / 收事件 / 发 claim；
//   · doc1   = 有沙箱文档桥（桥的 ad.doc 存在）：ui.campaigns 的签名文档 + 卡片里的 {t:"doc"} 块；
//   · promo1 = 本构建会渲染启动弹窗（ui.promo）——老客户端不带，服务端永不下发。
// 投放面文档（2027-01-01 · doc1）：服务端给一份签名文档（HTML/CSS，独立窗还能有 JS），
//   壳层验签 + 校验 + 媒体落盘后给 qqqide-doc://doc/<sha>；主窗用 <iframe sandbox="">（无脚本）渲染，
//   热区 hits 与活数 live 是父层叠的透明按钮 / 文本（父层才有活动数据与倒计时 ticker）。
//   ui.campaigns = [{id,rev,place,freq,force?,doc:{url,w,h}}]：place=modal 主窗弹卡 · window 独立沙箱窗。
// 启动弹窗（promo）：整窗居中的广告卡，内容/尺寸/频控（once|daily|launch）全在服务端；
// 点击去向与活动卡片同一套 Act（slot = 开某活动卡片 · notice = 开通知中心 · url · close）；
// 媒体块 {t:"media"} 经壳层 qqqide:ad:media 下载 + sha256 校验 + 缓存后，以只读协议 qqqide-ad://media/<sha> 播放。
// ============================================================================

function bootActivityStrip(boot) {
  'use strict';
  var $strip = document.getElementById('qqq-act-strip');
  if (!$strip) return;

  var API_BASES = ['https://www.gh555.com/api', 'https://direct-cn.gh555.com/api'];
  var MIN_GAP_MS = 20000;   // 任何自动刷新最密 20s（多窗口广播风暴闸门）
  var URGENT_GAP_MS = 3000; // 紧急触发（事件/建楼/回前台）也要合并：最密 3s，多的排一次尾随补拉
  var POLL_MS = 120000;     // 服务端没给 ttl 时的默认轮询

  var _ui = null;           // {at, ttl, slots:[...]}
  var _skew = 0;            // 服务器时钟 − 本地时钟（ms）
  var _nextAt = 0;          // 最近一个需要重拉的时刻（ms）
  var _pollTimer = 0;
  var _deferTimer = 0;     // 紧急触发的尾随合并定时器
  var _lastFetch = 0;
  var _inflight = null;
  var _sig = '';            // 槽位内容签名（不变 → 零 DOM 写）
  var _overlay = null;      // 卡片单例
  var _modal = null;
  var _acts = [];           // 当前卡片动作表（data-act 下标）
  var _fields = {};         // 当前卡片的表单字段（id → {get, req, pat, msg, node}）值只在主窗内存
  var _tipEl = null;
  var _fw = null;           // {in:bool, at:ms} 免费时段状态（服务器下发，本地只推边界）
  var _fwPrev = null;       // 上一帧状态（跨边沿进窗口 = 木鱼报喜）
  var _promo = null;        // 当前打开中的启动弹窗（关掉时按 freq 记账）
  var _gateClose = null;    // 卡片型 SD 会话（闸门）：卡一关就回调（sd-surface 收尾 → finish）
  var _promoWant = null;    // 服务端最近一次下发的 promo（本地频控表未就绪时暂存）
  var _promoSeen = {};      // 本地频控 {id:{rev,day}}
  var _promoSeenLoaded = false;
  var _promoLaunchDone = {}; // id → 本次启动已弹过（launch 频控）
  var _campaignsWant = null; // 服务端最近一次下发的 ui.campaigns
  var _campOpen = false;     // 正在开一条 campaign（防重入）
  var _campFail = {};        // id → rev：本会话内加载失败过的不再每分钟重试
  var _surfaces = {};        // 表面皮（ui.surfaces）{dline} —— 既有弹层的换脸（dline-card.js）

  // ── 基础 ────────────────────────────────────────────────────────────────
  function lang() {
    try { if (window.i18n && window.i18n.getLang) return String(window.i18n.getLang() || 'zh'); } catch (e) { }
    return 'zh';
  }
  // 双语选择：全匹配 → 主语言 → zh → en → 第一个值
  function pick(o, fb) {
    if (o === null || o === undefined) return fb || '';
    if (typeof o === 'string') return o;
    var l = lang(), base = l.split('-')[0];
    var v = o[l] || o[base] || o.zh || o.en;
    if (v === undefined || v === null) {
      for (var k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) { v = o[k]; break; } }
    }
    return (v === undefined || v === null) ? (fb || '') : String(v);
  }
  function token() {
    try { return (window.qqqLogin && window.qqqLogin.getAuthToken && window.qqqLogin.getAuthToken()) || ''; } catch (e) { return ''; }
  }
  function toast(msg, type) {
    if (!msg) return;
    try {
      if (window.qqqideQoast && window.qqqideQoast.show) {
        window.qqqideQoast.show(msg, { type: type || 'info', duration: 4000 });
      }
    } catch (e) { }
  }
  function openExternal(url) {
    if (!url) return;
    try {
      if (window.qqqideBridge && window.qqqideBridge.shell && window.qqqideBridge.shell.openExternal) {
        window.qqqideBridge.shell.openExternal(url);
        return;
      }
    } catch (e) { }
    try { window.open(url, '_blank'); } catch (e2) { }
  }
  function copyText(text, msg) {
    function done() { if (msg) toast(msg, 'success'); }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(String(text)).then(done, function () { legacyCopy(text); done(); });
        return;
      }
    } catch (e) { }
    legacyCopy(text); done();
  }
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
    } catch (e) { }
  }
  function hasIcon(name) {
    try { return !!(name && window.qqqIcons && window.qqqIcons.has && window.qqqIcons.has(name)); } catch (e) { return false; }
  }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtLeft(toSec, kind) {
    var ms = toSec * 1000 - (Date.now() + _skew);
    if (!isFinite(ms) || ms < 0) ms = 0;
    var s = Math.ceil(ms / 1000);
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    if (kind === 'dhm') {
      return (d > 0 ? d + 'd ' : '') + h + 'h ' + pad2(m) + 'm';
    }
    if (d > 0) return d + 'd ' + pad2(h) + ':' + pad2(m) + ':' + pad2(ss);
    return pad2(h) + ':' + pad2(m) + ':' + pad2(ss);
  }

  // 能力串（按真实能力拼，不是版本号）：act1 = 活动清单；ad1 = 有投放面桥；doc1 = 有沙箱文档桥；
  // promo1 = 会渲染启动弹窗；sd1 = 有 SD 系统（独立沙箱窗会话 qqqSd）
  function caps() {
    var out = 'act1';
    try { if (window.qqqideBridge && window.qqqideBridge.ad && window.qqqideBridge.ad.open) out += ',ad1'; } catch (e) { }
    try { if (window.qqqideBridge && window.qqqideBridge.ad && window.qqqideBridge.ad.doc) out += ',doc1'; } catch (e) { }
    try { if (window.qqqSd && typeof window.qqqSd.available === 'function' && window.qqqSd.available()) out += ',sd1'; } catch (e) { }
    return out + ',promo1';
  }
  // 客户端版本（启动弹窗的版本窗用；取不到就不带，服务端不会给带版本窗的 promo）
  function ver() {
    try {
      var b = window.qqqBootInfo;
      if (b && b.version && b.version !== '?') return String(b.version).replace(/^v/i, '');
    } catch (e) { }
    var el = document.getElementById('qqq-status-version');
    if (el) {
      var t = (el.textContent || '').replace(/^v/i, '');
      if (t && t !== '0.0.3') return t;
    }
    return '';
  }

  // ── 网络 ────────────────────────────────────────────────────────────────
  function apiFetch(path, opts) {
    var t = token();
    if (!t) return Promise.resolve(null);
    opts = opts || {};
    opts.headers = opts.headers || {};
    opts.headers['Authorization'] = 'Bearer ' + t;
    opts.cache = 'no-cache';
    var i = 0;
    function once() {
      if (i >= API_BASES.length) return Promise.resolve(null);
      var base = API_BASES[i++];
      return fetch(base + path, opts).then(function (r) {
        if (r && r.status >= 500) return once();
        return r;
      }, function () { return once(); });
    }
    return once();
  }

  // mode: 缺省/false = 轮询；true = 事件触发（过 3s 风暴闸门）；'now' = 用户动作后立即（不排队）
  function fetchUI(mode) {
    var now = Date.now();
    var urgent = !!mode;
    if (!urgent && document.hidden) return Promise.resolve(null);       // 隐藏窗零请求
    if (!urgent && now - _lastFetch < MIN_GAP_MS) return Promise.resolve(null);
    // 紧急触发不得绕过风暴闸门：3s 内再来只排一次尾随补拉（事件风暴不发成一串请求）
    if (urgent && mode !== 'now' && now - _lastFetch < URGENT_GAP_MS) {
      if (!_deferTimer) {
        _deferTimer = setTimeout(function () {
          _deferTimer = 0;
          if (!document.hidden) fetchUI('now');   // 隐藏窗零请求（尾随补拉也守）
        }, URGENT_GAP_MS - (now - _lastFetch));
      }
      return _inflight || Promise.resolve(null);
    }
    if (_inflight) return _inflight;
    _lastFetch = now;
    if (!token()) { applyUI(null); return Promise.resolve(null); }
    var tz = -new Date().getTimezoneOffset();
    var path = '/qqqide/activity?ui=1&lang=' + encodeURIComponent(lang()) + '&tz=' + tz +
      '&caps=' + encodeURIComponent(caps()) + '&ver=' + encodeURIComponent(ver());
    _inflight = apiFetch(path).then(function (r) {
      if (!r || r.status === 401) return null;
      return r.ok ? r.json() : null;
    }).then(function (data) {
      applyUI(data && data.ui);
      return data;
    }).catch(function () { return null; }).then(function (d) {
      _inflight = null;
      return d;
    });
    return _inflight;
  }

  function applyUI(ui) {
    if (!ui || !ui.slots) { _ui = null; _sig = ''; _promoWant = null; _surfaces = {}; render(); return; }
    _ui = ui;
    _surfaces = ui.surfaces || {};
    _skew = (ui.at ? ui.at * 1000 : Date.now()) - Date.now();
    var nxt = 0, nowMs = Date.now();
    for (var i = 0; i < ui.slots.length; i++) {
      var n = ui.slots[i] && ui.slots[i].next;
      if (n > 0) {
        var ms = n * 1000 - _skew;
        // 已经到期/已经过去的 next 一律不武装（否则 tick 每秒重拉 = 1 req/s 死循环）→ 交给 60s 轮询
        if (ms > nowMs + 1000 && (!nxt || ms < nxt)) nxt = ms;
      }
    }
    _nextAt = nxt;
    for (var f = 0; f < ui.slots.length; f++) {
      var sf = ui.slots[f];
      if (sf && typeof sf.inwin === 'boolean' && sf.next) {
        _fw = { in: !!sf.inwin, at: sf.next * 1000 - _skew };
        break;
      }
    }
    render();
    scheduleTick();
    _campaignsWant = (ui.campaigns && ui.campaigns.length) ? ui.campaigns : null;
    maybeShowCampaigns();
    _promoWant = ui.promo || null;
    maybeShowPromo(_promoWant);
    // D 线券状态（2027-01-02）：跟这条 60s 轮询一起下来 → 主窗单例 hub（dline-card.js）收下并广播三个面板。
    // 老服务端 ui 里没这个键 → 启用兜底轮询（120s），新服务端永远不走那条。
    var dh = window.qqqDLineCard;
    if (dh && dh.feed) {
      if (ui.voucher) dh.feed(ui.voucher);
      else if (token() && dh.ensureFallback) dh.ensureFallback();
    }
  }

  // ── 渲染：槽位 ──────────────────────────────────────────────────────────
  function render() {
    var slots = (_ui && _ui.slots) || [];
    var sig;
    try { sig = JSON.stringify(slots); } catch (e) { sig = String(Math.random()); }
    if (sig === _sig) return;                    // 内容未变 → 零 DOM 写
    _sig = sig;
    while ($strip.firstChild) $strip.removeChild($strip.firstChild);
    for (var i = 0; i < slots.length; i++) {
      var el = buildSlot(slots[i]);
      if (el) $strip.appendChild(el);
    }
  }

  function buildSlot(s) {
    if (!s || s.on === 0 || s.on === false) return null;
    var el = document.createElement('span');
    el.className = 'qqq-act-widget';
    el.setAttribute('data-tint', s.tint || 'green');
    if (s.imp) el.setAttribute('data-imp', String(s.imp));
    if (s.iconAlways) el.setAttribute('data-iconalways', '1');   // 豆腐块默认只画文字：图标仅 iconAlways 槽位常显
    if (s.done) el.classList.add('qqq-act-done', 'qqq-act-compact');

    var head = document.createElement('span');
    head.className = 'qqq-act-head';
    if (s.icon && hasIcon(s.icon)) {
      var ic = document.createElement('span');
      ic.className = 'qqq-act-icon';
      ic.appendChild(window.qqqIcons.el(s.icon, 'font-size:13px'));
      head.appendChild(ic);
    }
    var name = document.createElement('span');
    name.className = 'qqq-act-name';
    name.textContent = pick(s.name);
    head.appendChild(name);
    el.appendChild(head);

    if (typeof s.pct === 'number' && s.pct >= 0) {
      var track = document.createElement('span');
      track.className = 'qqq-act-track';
      var fill = document.createElement('span');
      fill.className = 'qqq-act-fill';
      fill.style.width = Math.max(0, Math.min(100, s.pct * 100)) + '%';
      track.appendChild(fill);
      el.appendChild(track);
    }
    if (s.prefix) {
      var pre = document.createElement('span');
      pre.className = 'qqq-act-txt';
      pre.textContent = pick(s.prefix) + ' ';
      el.appendChild(pre);
    }
    var v = valueEl(s.value);
    if (v) el.appendChild(v);

    el.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation(); hideTip();
      if (s.card) openCard(s.card, s);
    });
    return el;
  }

  function valueEl(v) {
    if (!v) return null;
    var el = document.createElement('span');
    el.className = 'qqq-act-num';
    if (v.t === 'cd') {
      el.setAttribute('data-cd', String(v.to));
      el.setAttribute('data-cdfmt', v.fmt || 'hms');
      el.textContent = fmtLeft(v.to, v.fmt);
    } else {
      el.textContent = (v.v !== null && typeof v.v === 'object') ? pick(v.v, '') : String(v.v === undefined || v.v === null ? '' : v.v);
    }
    return el;
  }

  // ── 渲染：卡片 ──────────────────────────────────────────────────────────
  // promo 给了就是启动弹窗（同一套渲染器 + 同一套动作，多一个关闭钮和自定义尺寸）
  function openCard(card, slot, promo) {
    closeCard();
    _overlay = document.createElement('div');
    _overlay.className = 'qqq-act-overlay';
    _modal = document.createElement('div');
    _modal.className = 'qqq-act-modal' + (promo ? ' qqq-promo-modal' : '');
 	    _overlay.appendChild(_modal);
	    document.body.appendChild(_overlay);
	    _overlay.addEventListener('click', function (e) { if (e.target === _overlay) closeCard(); });
	    _modal.addEventListener('click', _onCardClick);
	    document.addEventListener('keydown', _esc);
	    _promo = promo || null;
	    paintCard(card, slot);
  }

  function _esc(e) { if (e.key === 'Escape') closeCard(); }

  function closeCard() {
    hideTip();
    if (_overlay && _overlay.parentNode) _overlay.parentNode.removeChild(_overlay);
    _overlay = null; _modal = null; _acts = [];
    document.removeEventListener('keydown', _esc);
    if (_promo) { closePromoAck(_promo); _promo = null; }
    if (_gateClose) { var g = _gateClose; _gateClose = null; try { g(); } catch (e) { } }
  }

  function paintCard(card, slot) {
    if (!_modal || !card) return;
    _acts = [];
    _fields = {};            // 换卡 = 换表单：上一张卡的值一律丢弃（不落盘、不留内存）
    var tint = card.tint || (slot && slot.tint) || 'green';
    _modal.setAttribute('data-tint', tint);
    var w = Math.max(320, Math.min(_promo ? 1400 : 720, card.w || 560));
    _modal.style.width = w + 'px';
    if (_promo && card.h) {
      var maxH = Math.max(240, (window.innerHeight || 800) - 80);
      _modal.style.height = Math.max(160, Math.min(maxH, card.h)) + 'px';
    }
    while (_modal.firstChild) _modal.removeChild(_modal.firstChild);

    if (card.icon && hasIcon(card.icon)) {
      var icw = document.createElement('div');
      icw.className = 'qqq-act-card-icon';
      icw.appendChild(window.qqqIcons.el(card.icon, 'font-size:26px'));
      _modal.appendChild(icw);
    }
    if (card.title) {
      var h = document.createElement('div');
      h.className = 'qqq-act-card-title';
      h.textContent = pick(card.title);
      _modal.appendChild(h);
    }
    if (card.sub) {
      var sub = document.createElement('div');
      sub.className = 'qqq-act-card-sub';
      sub.textContent = pick(card.sub);
      _modal.appendChild(sub);
    }
   	    var blocks = card.blocks || [];
	    for (var i = 0; i < blocks.length; i++) {
	      var el = blockEl(blocks[i]);
	      if (el) _modal.appendChild(el);
	    }
	    if (_promo) {
	      var xb = document.createElement('button');
	      xb.type = 'button';
	      xb.className = 'qqq-promo-close';
	      xb.setAttribute('aria-label', 'Close');
	      xb.textContent = '×';
	      xb.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); closeCard(); });
	      _modal.appendChild(xb);
	    }
	  }

  // 卡片内折叠区开关（纯本地：只切 hidden，零请求）
  function toggleFold(id) {
    if (!_modal || !id) return;
    var folds = _modal.querySelectorAll('.qqq-act-fold');
    var box = null;
    for (var i = 0; i < folds.length; i++) {
      if (folds[i].getAttribute('data-fold') === String(id)) { box = folds[i]; break; }
    }
    if (!box) return;
    box.hidden = !box.hidden;
    var links = _modal.querySelectorAll('.qqq-act-fold-link');
    for (var j = 0; j < links.length; j++) {
      if (links[j].getAttribute('data-fold-link') === String(id)) {
        links[j].setAttribute('aria-expanded', box.hidden ? 'false' : 'true');
      }
    }
  }

	  function _onCardClick(e) {
	    var t = e.target;
	    while (t && t !== _modal && !(t.hasAttribute && t.hasAttribute('data-act'))) {
	      t = t.parentNode;
	    }
    if (!t || t === _modal) return;
    var idx = parseInt(t.getAttribute('data-act'), 10);
    var act = _acts[idx];
    if (!act) return;
    e.preventDefault(); e.stopPropagation();
    runAct(act, t);
  }

  function bindAct(el, act) {
    if (!act) return el;
    _acts.push(act);
    el.setAttribute('data-act', String(_acts.length - 1));
    if (act.k === 'api' || act.k === 'url' || act.k === 'login') el.classList.add('qqq-act-act');
    return el;
  }

  // ── 卡片表单原语（父层采集）──
  // 值只在主窗内存（换卡 / 关卡片即丢弃，不落盘）；校验规则（req / pat）由服务端随字段下发，
  // 真正判定永远在服务端 op；提交时 {k:'sdact', collect:[id…]} 才把值带过去。
  function fieldText(v) {
    if (v === null || v === undefined) return '';
    return (typeof v === 'object') ? pick(v) : String(v);
  }

  function registerField(b, node, get) {
    if (!b || !b.id) return;
    _fields[String(b.id)] = {
      get: get, node: node, req: !!b.req,
      pat: (b.pat && String(b.pat).length <= 120) ? String(b.pat) : '',
      msg: b.msg || '', secret: !!b.secret
    };
  }

  function collectFields(ids) {
    var out = {};
    for (var i = 0; i < ids.length; i++) {
      var id = String(ids[i]);
      if (_fields[id]) out[id] = _fields[id].get();
    }
    return out;
  }

  // 只执行服务端给的规则（req / pat）：不通过就聚焦该字段 + 上屏服务端文案，不提交
  function validateFields(ids) {
    for (var i = 0; i < ids.length; i++) {
      var f = _fields[String(ids[i])];
      if (!f) continue;
      var v = f.get();
      var s = (v === null || v === undefined) ? '' : ((v instanceof Array) ? v.join(',') : String(v)).trim();
      var bad = false;
      if (f.req && !s) bad = true;
      else if (s && f.pat) { try { bad = !(new RegExp(f.pat)).test(s); } catch (e) { bad = false; } }
      if (!bad) continue;
      toast(pick(f.msg) || '请填写必填项', 'error');
      try { if (f.node && f.node.focus) f.node.focus(); } catch (e2) { }
      return false;
    }
    return true;
  }

  function fieldLabel(el, label) {
    if (!label) return;
    var lb = document.createElement('span');
    lb.className = 'qqq-act-flabel';
    lb.textContent = pick(label);
    el.appendChild(lb);
  }

  function fieldIn(b) {
    var el = document.createElement('label');
    el.className = 'qqq-act-field';
    fieldLabel(el, b.label);
    var box = document.createElement('span');
    box.className = 'qqq-act-ibox';
    if (b.pre) {
      var pre = document.createElement('span');
      pre.className = 'qqq-act-iaffix';
      pre.textContent = pick(b.pre);
      box.appendChild(pre);
    }
    var inp = document.createElement('input');
    inp.className = 'qqq-act-in';
    var kd = String(b.kind || 'text');
    inp.type = kd === 'pass' ? 'password' : (kd === 'num' ? 'number' : (kd === 'tel' ? 'tel' : (kd === 'mail' ? 'email' : 'text')));
    if (kd === 'code') { inp.inputMode = 'numeric'; inp.autocomplete = 'one-time-code'; }
    else if (kd === 'pass' || b.secret) inp.autocomplete = 'off';
    if (b.secret) inp.spellcheck = false;
    if (b.max) inp.maxLength = Math.max(1, Math.min(4096, b.max | 0));
    if (b.ph) inp.placeholder = pick(b.ph);
    var iv = fieldText(b.v);
    if (iv) inp.value = iv;
    box.appendChild(inp);
    if (b.suf) {
      var suf = document.createElement('span');
      suf.className = 'qqq-act-iaffix';
      suf.textContent = pick(b.suf);
      box.appendChild(suf);
    }
    el.appendChild(box);
    registerField(b, inp, function () { return inp.value; });
    return el;
  }

  function fieldArea(b) {
    var el = document.createElement('label');
    el.className = 'qqq-act-field';
    fieldLabel(el, b.label);
    var ta = document.createElement('textarea');
    ta.className = 'qqq-act-area';
    ta.rows = Math.max(2, Math.min(10, b.rows || 3));
    if (b.max) ta.maxLength = Math.max(1, Math.min(4096, b.max | 0));
    if (b.ph) ta.placeholder = pick(b.ph);
    var tv = fieldText(b.v);
    if (tv) ta.value = tv;
    el.appendChild(ta);
    registerField(b, ta, function () { return ta.value; });
    return el;
  }

  function pickAccept(a) {
    if (!a) return '';
    if (typeof a === 'string') return a;
    var out = [];
    for (var i = 0; i < a.length; i++) out.push('.' + String(a[i]).replace(/^\./, ''));
    return out.join(',');
  }

  function fieldPick(b) {
    var el = document.createElement('div');
    el.className = 'qqq-act-pick';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qqq-act-mini';
    btn.textContent = pick(b.label) || '选择文件';
    var file = document.createElement('input');
    file.type = 'file';
    file.style.display = 'none';
    file.accept = pickAccept(b.accept);
    var name = document.createElement('span');
    name.className = 'qqq-act-pick-name';
    var upId = '';
    var maxB = (typeof b.max === 'number' && b.max > 0) ? b.max : (8 << 20);
    btn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (!btn.disabled) file.click();
    });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) return;
      if (f.size > maxB) { toast('文件过大', 'error'); file.value = ''; return; }
      btn.disabled = true;
      name.textContent = '上传中…';
      var fd = new FormData();
      fd.append('file', f, f.name || 'file');
      apiFetch('/qqqide/sd/upload', { method: 'POST', body: fd }).then(function (r) {
        return r ? r.json().catch(function () { return null; }) : null;
      }).then(function (j) {
        btn.disabled = false;
        if (!j || !j.ok) { upId = ''; name.textContent = ''; toast((j && j.error) || '上传失败', 'error'); return; }
        upId = String(j.id || '');
        name.textContent = String(j.name || f.name || '');
      }).catch(function () {
        btn.disabled = false; name.textContent = ''; toast('上传失败', 'error');
      });
    });
    el.appendChild(btn);
    el.appendChild(name);
    el.appendChild(file);
    registerField(b, btn, function () { return upId; });
    return el;
  }

  function fieldChoice(b) {
    var el = document.createElement('div');
    el.className = 'qqq-act-field';
    fieldLabel(el, b.label);
    var box = document.createElement('div');
    box.className = 'qqq-act-choice';
    var many = b.mode === 'many';
    var inputs = [];
    var items = b.items || [];
    for (var i = 0; i < items.length; i++) {
      (function (it) {
        var lb = document.createElement('label');
        var inp = document.createElement('input');
        inp.type = many ? 'checkbox' : 'radio';
        inp.name = 'qqq-ch-' + String(b.id || 'x');
        inp.value = String(it.v === undefined ? '' : it.v);
        if (it.on) inp.checked = true;
        lb.appendChild(inp);
        var tx = document.createElement('span');
        tx.textContent = pick(it.l, inp.value);
        lb.appendChild(tx);
        box.appendChild(lb);
        inputs.push(inp);
      })(items[i]);
    }
    el.appendChild(box);
    registerField(b, el, function () {
      var out = [];
      for (var k = 0; k < inputs.length; k++) {
        if (!inputs[k].checked) continue;
        if (!many) return inputs[k].value;
        out.push(inputs[k].value);
      }
      return many ? out : '';
    });
    return el;
  }

  function fieldSwitch(b) {
    var el = document.createElement('label');
    el.className = 'qqq-act-choice qqq-act-switch';
    var inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.checked = !!b.on;
    el.appendChild(inp);
    var tx = document.createElement('span');
    tx.textContent = pick(b.label);
    el.appendChild(tx);
    registerField(b, inp, function () { return !!inp.checked; });
    return el;
  }

  function fieldRange(b) {
    var el = document.createElement('label');
    el.className = 'qqq-act-field';
    fieldLabel(el, b.label);
    var box = document.createElement('span');
    box.className = 'qqq-act-range';
    var inp = document.createElement('input');
    inp.type = 'range';
    inp.min = String(typeof b.min === 'number' ? b.min : 0);
    inp.max = String(typeof b.max === 'number' ? b.max : 100);
    inp.step = String(typeof b.step === 'number' ? b.step : 1);
    inp.value = String(typeof b.v === 'number' ? b.v : Number(inp.min));
    var show = document.createElement('span');
    show.className = 'qqq-act-rv';
    show.textContent = inp.value;
    inp.addEventListener('input', function () { show.textContent = inp.value; });
    box.appendChild(inp);
    box.appendChild(show);
    el.appendChild(box);
    registerField(b, inp, function () { return Number(inp.value); });
    return el;
  }

  function blockEl(b) {
    if (!b || !b.t) return null;
    var el;
    switch (b.t) {
      case 'bar':
        el = document.createElement('div');
        el.className = 'qqq-act-bar' + (b.full ? ' qqq-act-bar-full' : '');
        var f = document.createElement('span');
        f.className = 'qqq-act-bar-fill';
        f.style.width = Math.max(0, Math.min(100, (b.pct || 0) * 100)) + '%';
        el.appendChild(f);
        return el;
      case 'big':
        el = document.createElement('div');
        el.className = 'qqq-act-big';
        el.textContent = String(b.v === undefined ? '' : b.v);
        if (b.unit) {
          var u = document.createElement('span');
          u.className = 'qqq-act-big-unit';
          u.textContent = ' ' + b.unit;
          el.appendChild(u);
        }
        return el;
      case 'num':
        el = document.createElement('div');
        el.className = 'qqq-act-line';
        el.textContent = String(b.v === undefined ? '' : b.v);
        return el;
      case 'note':
        el = document.createElement('div');
        el.className = 'qqq-act-note';
        el.textContent = pick(b.v);
        return el;
      case 'hr':
        el = document.createElement('div');
        el.className = 'qqq-act-hr';
        return el;
      case 'fold':
        el = document.createElement('div');
        el.className = 'qqq-act-fold';
        el.setAttribute('data-fold', String(b.id || ''));
        el.hidden = !b.open;
        var fbs = b.blocks || [];
        for (var fi = 0; fi < fbs.length; fi++) {
          var fel = blockEl(fbs[fi]);
          if (fel) el.appendChild(fel);
        }
        return el;
      case 'p':
        el = document.createElement('p');
        el.className = 'qqq-act-p';
        var parts = b.parts || [];
        for (var i = 0; i < parts.length; i++) {
          var pt = parts[i];
          if (pt.cd) {
            var sp = document.createElement('span');
            sp.className = 'qqq-act-cd';
            if (pt.pre) sp.appendChild(document.createTextNode(pick(pt.pre)));
            var num = document.createElement('span');
            num.className = 'qqq-act-cdnum';
            num.setAttribute('data-cd', String(pt.cd.to));
            num.setAttribute('data-cdfmt', pt.cd.fmt || 'hms');
            num.textContent = fmtLeft(pt.cd.to, pt.cd.fmt);
            sp.appendChild(num);
            if (pt.post) sp.appendChild(document.createTextNode(pick(pt.post)));
            el.appendChild(sp);
            continue;
          }
          var txt = pick(pt.v);
          if (pt.url) {
            var a = document.createElement('a');
            a.className = 'qqq-act-link';
            a.href = 'javascript:void(0)';
            a.textContent = txt;
            (function (u) { a.addEventListener('click', function (e) { e.preventDefault(); openExternal(u); }); })(pt.url);
            el.appendChild(a);
          } else if (pt.fold) {
            // 折叠触发片段：点它展开/收起同卡片内的 {t:"fold",id} 块
            var fl = document.createElement('a');
            fl.className = 'qqq-act-link qqq-act-fold-link';
            fl.href = 'javascript:void(0)';
            fl.setAttribute('data-fold-link', String(pt.fold));
            fl.setAttribute('aria-expanded', 'false');
            fl.textContent = txt;
            fl.addEventListener('click', function (e) { e.preventDefault(); toggleFold(this.getAttribute('data-fold-link')); });
            el.appendChild(fl);
          } else if (pt.c) {
            // 服务端下发的颜色 token（ok = 绿 / bad = 红）：只上色，色值归主题
            var cs = document.createElement('span');
            cs.className = 'qqq-act-hl ' + (pt.c === 'ok' ? 'qqq-act-hl-ok' : 'qqq-act-hl-bad');
            cs.textContent = txt;
            el.appendChild(cs);
          } else {
            el.appendChild(document.createTextNode(txt));
          }
        }
        return el;
      case 'cells':
        el = document.createElement('div');
        el.className = 'qqq-act-cells';
        var items = b.items || [];
        for (var c = 0; c < items.length; c++) {
          var it = items[c];
          var cell = document.createElement('div');
          cell.className = 'qqq-act-cell';
          cell.style.setProperty('--pct', Math.max(0, Math.min(100, (it.pct || 0) * 100)) + '%');
          var cn = document.createElement('span');
          cn.className = 'qqq-act-cell-num';
          cn.textContent = String(it.v === undefined ? '' : it.v);
          cell.appendChild(cn);
          if (it.tip) {
            (function (cellEl, tipText) {
              cellEl.addEventListener('mouseenter', function (e) { showTip(e, tipText); });
              cellEl.addEventListener('mousemove', function (e) { showTip(e, tipText); });
              cellEl.addEventListener('mouseleave', hideTip);
            })(cell, pick(it.tip));
          }
          el.appendChild(cell);
        }
        return el;
      case 'rows':
        el = document.createElement('div');
        el.className = 'qqq-act-rows';
        var rs = b.items || [];
        for (var r = 0; r < rs.length; r++) {
          (function (row) {
            var line = document.createElement('div');
            line.className = 'qqq-act-row';
            var l = document.createElement('span');
            l.className = 'qqq-act-row-l';
            l.textContent = pick(row.l, '');
            line.appendChild(l);
            if (row.m) {
              var m = document.createElement('span');
              m.className = 'qqq-act-row-m';
              m.textContent = pick(row.m);
              line.appendChild(m);
            }
            if (row.r) {
              var rr = document.createElement('span');
              rr.className = 'qqq-act-row-r';
              rr.textContent = pick(row.r);
              line.appendChild(rr);
            }
            if (row.btn) {
              var btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'qqq-act-mini';
              btn.textContent = pick(row.btn);
              bindAct(btn, row.act);
              line.appendChild(btn);
            }
            el.appendChild(line);
          })(rs[r]);
        }
        return el;
      case 'tasks':
        el = document.createElement('div');
        el.className = 'qqq-act-tasks';
        var ts = b.items || [];
        for (var t2 = 0; t2 < ts.length; t2++) {
          (function (task) {
            var li = document.createElement('div');
            li.className = 'qqq-act-task' + (task.on ? ' qqq-act-task-on' : '');
            var chk = document.createElement('span');
            chk.className = 'qqq-act-check';
            chk.textContent = task.on ? '✓' : '';
            li.appendChild(chk);
            var tx = document.createElement('span');
            tx.className = 'qqq-act-task-tx';
            tx.textContent = pick(task.v);
            li.appendChild(tx);
            if (task.go) {
              var go = document.createElement('span');
              go.className = 'qqq-act-task-go';
              go.textContent = pick(task.go);
              li.appendChild(go);
            }
            if (task.act) { bindAct(li, task.act); li.classList.add('qqq-act-task-link'); }
            el.appendChild(li);
          })(ts[t2]);
        }
        return el;
      case 'in': return fieldIn(b);
      case 'area': return fieldArea(b);
      case 'pick': return fieldPick(b);
      case 'choice': return fieldChoice(b);
      case 'switch': return fieldSwitch(b);
      case 'range': return fieldRange(b);
      case 'media':
        // 媒体块（mp4 / mp3 / gif / png…）：壳层下载 + sha256 校验 + 缓存 → qqqide-ad://media/<sha>
        el = document.createElement('div');
        el.className = 'qqq-act-media';
        if (b.h) el.style.height = Math.max(60, Math.min(1600, b.h)) + 'px';
        mountMedia(el, b);
        return el;
      case 'ad':
        // 投放面：按钮把控制权交给壳层（独立广告窗；主进程验签/校验/播放）
        el = document.createElement('button');
        el.type = 'button';
        el.className = 'qqq-act-cta';
        el.textContent = pick(b.btn, '▶');
        bindAct(el, { k: 'ad', cid: b.cid, manifest: b.manifest, dur: b.dur });
        return el;
      case 'doc':
        // 沙箱文档块（2027-01-01）：壳层验签 + 校验 → qqqide-doc://doc/<sha>，<iframe sandbox=""> 渲染
        el = document.createElement('div');
        el.className = 'qqq-act-doc';
        el.style.height = (b.h ? Math.max(80, Math.min(1200, b.h)) : 280) + 'px';
        mountDoc(el, b);
        return el;
      case 'btn':
        el = document.createElement('button');
        el.type = 'button';
        el.className = 'qqq-act-cta' + (b.style === 'dim' ? ' qqq-act-cta-dim' : '') + (b.style === 'ghost' ? ' qqq-act-cta-ghost' : '');
        el.textContent = pick(b.v);
        bindAct(el, b.act || { k: 'close' });
        return el;
    }
    return null;
  }

  // ── 动作执行（全部由服务器数据驱动）──────────────────────────────────
  function runAct(act, el) {
    if (!act) return;
    if (act.k === 'ad') { runAd(act, el); return; }
    if (act.k === 'sdact') {
      // 卡片型 SD 会话（主窗卡片：闸门 / 表单）：本卡片的按钮 → 服务端 /sd/act
      var sdq = window.qqqSd || null;
      if (!sdq || typeof sdq.cardAct !== 'function') { toast('当前版本不支持此交互', 'error'); return; }
      var payload = {};
      if (act.data && typeof act.data === 'object') {
        for (var pk in act.data) { if (Object.prototype.hasOwnProperty.call(act.data, pk)) payload[pk] = act.data[pk]; }
      }
      // collect：把本卡片表单字段的当前值一并带上（值只在主窗内存，随这次按钮提交走）
      if (act.collect && act.collect.length) {
        if (!validateFields(act.collect)) return;
        var cv = collectFields(act.collect);
        for (var ck in cv) { if (Object.prototype.hasOwnProperty.call(cv, ck)) payload[ck] = cv[ck]; }
      }
      sdq.cardAct({ op: act.op, data: payload, pend: act.pend }, el);
      return;
    }
    if (act.k === 'sd') {
      // 服务端驱动的 SD 会话（反馈 / 任意交互文档）：窗口是独立沙箱窗，主窗只转发
      var sdKind = String(act.kind || '');
      var sd = window.qqqSd || null;
      if (!sdKind || !sd || typeof sd.launch !== 'function') { toast('当前版本不支持此交互', 'error'); return; }
      closeCard();
      Promise.resolve(act.wait ? sd.run(sdKind) : sd.launch(sdKind)).then(function (r) {
        if (!r || !r.ok) toast((r && r.error) || '内容加载失败', 'error');
      }, function () { toast('内容加载失败', 'error'); });
      return;
    }
    if (act.k === 'close') { closeCard(); return; }
    if (act.k === 'url') { openExternal(act.url); return; }
    if (act.k === 'slot') {
      // 开某个活动槽位的卡片（ui.slots 同一份数据，零请求）；槽位不在 = 活动已结束
      if (!openSlotCard(act.id)) toast('活动已结束', 'info');
      return;
    }
    if (act.k === 'notice') {
      closeCard();
      try { if (window.qqqNotice && typeof window.qqqNotice.open === 'function') window.qqqNotice.open(act.id || ''); } catch (e) { }
      return;
    }
    if (act.k === 'copy') { copyText(act.text, pick(act.msg)); return; }
    if (act.k === 'login') {
      closeCard();
      try { if (window.qqqLogin && window.qqqLogin.login) window.qqqLogin.login(); } catch (e) { }
      return;
    }
    if (act.k === 'api') {
      var oldText = el ? el.textContent : '';
      if (el && el.tagName === 'BUTTON') {
        var pend = pick(act.pend);
        if (pend) el.textContent = pend;
        el.disabled = true;
      }
      apiFetch(act.path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(act.body || {})
      }).then(function (r) {
        return r ? r.json().catch(function () { return null; }) : null;
      }).then(function (data) {
        if (el && el.tagName === 'BUTTON') { el.disabled = false; el.textContent = oldText; }
        if (!data || !data.ok) {
          toast((data && data.error) || '操作失败，请稍后重试', 'error');
          return;
        }
        var ui = data.ui || {};
        if (ui.toast) toast(pick(ui.toast.s), ui.toast.type);
        if (ui.card) paintCard(ui.card, null);
        if (ui.refresh) fetchUI('now');
      }).catch(function () {
        if (el && el.tagName === 'BUTTON') { el.disabled = false; el.textContent = oldText; }
        toast('操作失败，请稍后重试', 'error');
      });
    }
  }

  // ── 投放面（看广告）：start → 壳层开独立广告窗 → done 事件 → claim ────────
  function adBridge() {
    try { return (window.qqqideBridge && window.qqqideBridge.ad) || null; } catch (e) { return null; }
  }

  function runAd(act, el) {
    var ad = adBridge();
    if (!ad || !ad.open) { toast('请更新 qd 后再试', 'info'); return; }
    if (!act.cid || !act.manifest) return;
    if (el && el.tagName === 'BUTTON') el.disabled = true;
    apiFetch('/qqqide/activity/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'ad.start', cid: act.cid })
    }).then(function (r) { return r ? r.json().catch(function () { return null; }) : null; })
      .then(function (data) {
        if (el && el.tagName === 'BUTTON') el.disabled = false;
        if (!data || !data.ok) { toast((data && data.error) || '操作失败，请稍后重试', 'error'); return; }
        var dur = act.dur || (data.ad && data.ad.dur) || 15;
        Promise.resolve(ad.open({ cid: act.cid, manifest: act.manifest, dur: dur, lang: lang() }))
          .then(function (res) { if (!res || !res.ok) toast((res && res.error) || '广告加载失败', 'error'); },
            function () { toast('广告加载失败', 'error'); });
      })
      .catch(function () {
        if (el && el.tagName === 'BUTTON') el.disabled = false;
        toast('操作失败，请稍后重试', 'error');
      });
  }

  function claimAd(cid) {
    apiFetch('/qqqide/activity/act', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'ad.claim', cid: cid })
    }).then(function (r) { return r ? r.json().catch(function () { return null; }) : null; })
      .then(function (data) {
        if (!data || !data.ok) { toast((data && data.error) || '领取失败', 'error'); return; }
        var ui = data.ui || {};
        if (ui.toast) toast(pick(ui.toast.s), ui.toast.type);
        if (ui.card && _modal) paintCard(ui.card, null);
        if (ui.refresh) fetchUI('now');
      })
      .catch(function () { toast('领取失败', 'error'); });
  }

  (function bindAdEvents() {
    var ad = adBridge();
    if (!ad || !ad.onEvent) return;
    try {
      ad.onEvent(function (ev) {
        if (!ev) return;
        if (ev.type === 'done' && ev.cid) { claimAd(ev.cid); return; }
      });
    } catch (e) { }
  })();

  // ── hover 提示（卡片内 cell 用；与状态区同款外观）─────────────────────
  // ── 启动弹窗（promo）：服务器下发的整窗广告卡 ──────────────────────────
  // 频控本地记账（qgs.simple('qqq.promo')）：once = 关掉后不再弹（rev+1 再弹）；daily = 每天一次；launch = 每次启动。
  // 内容 / 尺寸 (w/h) 来自服务端，走活动卡片同一套渲染器；媒体块经壳层 qqqide:ad:media 校验后播放。
  var PROMO_ID_RE = /^[A-Za-z0-9._-]{1,48}$/;
  function promoStore() {
    try { if (window.qgs && window.qgs.simple) return window.qgs.simple('qqq.promo', { cloud: false }); } catch (e) { }
    return null;
  }
  function loadPromoSeen(cb) {
    var h = promoStore();
    if (!h) { _promoSeenLoaded = true; cb(); return; }
    var done = false;
    function fin(v) {
      if (done) return;
      done = true;
      if (v && typeof v === 'object') _promoSeen = v;
      _promoSeenLoaded = true;
      cb();
    }
    try {
      var p = h.get('seen');
      if (p && typeof p.then === 'function') p.then(fin, function () { fin(null); });
      else fin(p);
    } catch (e) { fin(null); }
  }
  function savePromoSeen() {
    var h = promoStore();
    if (h) { try { h.set('seen', _promoSeen); } catch (e) { /* 内存态已生效，落盘失败下次再写 */ } }
  }
  function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function promoFreq(p) { return (p && (p.freq === 'daily' || p.freq === 'launch')) ? p.freq : 'once'; }
  function promoBusy() {
    // 别的卡片/弹窗开着（活动卡片、年龄申报、D 线、通知模态）→ 这轮不打扰，等下次拉取再判
    try {
      if (_overlay) return true;
      if (document.querySelector('.qqq-act-overlay')) return true;
      if (document.getElementById('qqq-firstrun-overlay')) return true;
      var nm = document.querySelector('.qqq-notice-modal-overlay');
      if (nm && nm.style.display && nm.style.display !== 'none') return true;
    } catch (e) { }
    return false;
  }
  function maybeShowPromo(p) {
    if (!p || !p.id || _promo || !_promoSeenLoaded) return;
    if (!PROMO_ID_RE.test(String(p.id))) return;
    if (promoBusy()) return;
    var rev = (typeof p.rev === 'number') ? p.rev : 0;
    var freq = promoFreq(p);
    var seen = _promoSeen[p.id] || null;
    var today = ymd(new Date());
    if (freq === 'launch') { if (_promoLaunchDone[p.id]) return; }
    else if (freq === 'daily') { if (seen && seen.day === today) return; }
    else if (seen && seen.rev === rev) return;
    if (freq === 'launch') _promoLaunchDone[p.id] = true;
    if (freq === 'daily') { _promoSeen[p.id] = { rev: rev, day: today }; savePromoSeen(); }
    openCard(p, null, p);
  }
  function closePromoAck(p) {
    if (promoFreq(p) !== 'once') return;
    var rev = (typeof p.rev === 'number') ? p.rev : 0;
    var cur = _promoSeen[p.id];
    if (cur && cur.rev === rev) return;
    _promoSeen[p.id] = { rev: rev, day: ymd(new Date()) };
    savePromoSeen();
  }
  function openSlotCard(id) {
    var slots = (_ui && _ui.slots) || [];
    for (var i = 0; i < slots.length; i++) {
      var sl = slots[i];
      if (sl && sl.id === id && sl.card) { openCard(sl.card, sl); return true; }
    }
    return false;
  }

  // ── 投放面文档（2027-01-01）：签名文档 = HTML/CSS(+独立窗 JS) ───────────
  // 主窗只画沙箱 iframe（sandbox=""，无脚本）；热区 / 活数由父层叠（父层才有活动数据与 ticker）。
  var DOC_ITEM_RE = /^[A-Za-z0-9._-]{1,48}$/;
  function mountDoc(box, b) {
    var ad = adBridge();
    if (!ad || typeof ad.doc !== 'function' || !b.url) { docFail(box); return; }
    Promise.resolve().then(function () {
      return ad.doc({ url: b.url, id: b.id || '' });
    }).then(function (info) {
      if (!info || !info.ok || !info.src) throw new Error('doc');
      fillDoc(box, info);
    }).catch(function () { docFail(box); });
  }
  // ctx（表面皮用，可省）：{ src:{名字→取值函数}, onAct:动作处理器 }
  //   live 多两种：{t:"v",src} 父层取的活数 · {t:"on",src,dim?} 取真才显示的层（dim = 压暗遮罩）
  //   样式：fs / fw / c / bg / bd / r（圆角 px）/ op（不透明度）—— 全由文档清单给，父层照抄
  //   vsrc：on 层的文字源（显隐看 src、文字看 vsrc，如选中态整格盖成「1」/「D12」）
  // 元素一律建在 box 自己的文档里（AI 面板 iframe 调进来时，样式归那扇文档的 CSS）
  function fillDoc(box, info, ctx) {
    var D = box.ownerDocument || document;
    var fr = D.createElement('iframe');
    fr.className = 'qqq-act-doc-frame';
    fr.setAttribute('sandbox', '');              // 全禁：无脚本 / 无同源 / 无表单 / 无导航
    fr.setAttribute('referrerpolicy', 'no-referrer');
    fr.src = info.src;
    box.appendChild(fr);
    var hits = info.hits || [];
    for (var i = 0; i < hits.length; i++) {
      (function (h) {
        if (!h || !h.act) return;
        var b = D.createElement('button');
        b.type = 'button';
        b.className = 'qqq-act-doc-hit';
        posBox(b, h);
        if (ctx && ctx.onAct) {
          b.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); ctx.onAct(h.act, b); });
        } else {
          bindAct(b, h.act);
        }
        box.appendChild(b);
      })(hits[i]);
    }
    var lives = info.live || [];
    for (var j = 0; j < lives.length; j++) {
      (function (l) {
        if (!l) return;
        var sp = D.createElement('span');
        sp.className = 'qqq-act-doc-live' + (l.dim ? ' qqq-act-doc-veil' : '');
        posBox(sp, l);
        if (l.fs) sp.style.fontSize = Math.max(8, Math.min(64, Number(l.fs) || 14)) + 'px';
        if (l.fw) sp.style.fontWeight = String(Math.max(100, Math.min(900, Number(l.fw) || 400)));
        if (l.c) sp.style.color = String(l.c);
        if (l.bg) sp.style.background = String(l.bg);
        if (l.bd) sp.style.border = String(l.bd);
        if (l.r) sp.style.borderRadius = Math.max(0, Math.min(999, Number(l.r) || 0)) + 'px';
        if (l.op !== undefined && l.op !== null) sp.style.opacity = String(Math.max(0, Math.min(1, Number(l.op))));
        if (l.vsrc) sp.setAttribute('data-vsrc', String(l.vsrc));
        if (l.src) {
          sp.setAttribute('data-src', String(l.src));
          if (l.t === 'on') sp.setAttribute('data-src-on', '1');
        }
        if (l.t === 'cd' && l.to) {
          sp.setAttribute('data-cd', String(l.to));
          sp.setAttribute('data-cdfmt', l.fmt || 'hms');
          sp.textContent = fmtLeft(l.to, l.fmt || 'hms');
        } else if (l.v !== undefined && l.v !== null) {
          sp.textContent = String(l.v);
        }
        box.appendChild(sp);
      })(lives[j]);
    }
    box.__docCtx = ctx || null;
    box.classList.add('qqq-act-doc-on');
    syncDocLive(box);
  }

  // 表面皮活数刷值：src 名字 → 取值函数；"on" 层看真假决定显隐；vsrc = 该层的文字源
  function syncDocLive(box) {
    if (!box) return;
    var ctx = box.__docCtx;
    var nodes = box.querySelectorAll('[data-src]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var name = n.getAttribute('data-src');
      var fn = (ctx && ctx.src) ? ctx.src[name] : null;
      var v = '';
      try { v = fn ? fn(name) : ''; } catch (e) { v = ''; }
      if (n.getAttribute('data-src-on') === '1') {
        n.style.display = v ? '' : 'none';
      } else {
        var t = (v === null || v === undefined) ? '' : String(v);
        if (n.textContent !== t) n.textContent = t;
      }
      var vs = n.getAttribute('data-vsrc');
      if (vs) {
        var vf = (ctx && ctx.src) ? ctx.src[vs] : null;
        var vv = '';
        try { vv = vf ? vf(vs) : ''; } catch (e2) { vv = ''; }
        var vt = (vv === null || vv === undefined) ? '' : String(vv);
        if (n.textContent !== vt) n.textContent = vt;
      }
    }
  }
  function posBox(el, r) {
    el.style.left = (Number(r.x) || 0) + '%';
    el.style.top = (Number(r.y) || 0) + '%';
    el.style.width = (Number(r.w) || 0) + '%';
    el.style.height = (Number(r.h) || 0) + '%';
  }
  function docFail(box) {
    box.classList.add('qqq-act-doc-err');
    box.textContent = '内容加载失败';
  }

  // ── 投放面 campaign（ui.campaigns）：签名文档的弹 / 开窗 ──────────────
  // 频控与 promo 同一本本地账（qgs.simple('qqq.promo')）：once（rev+1 再弹）· daily · launch。
  function maybeShowCampaigns() {
    var cs = _campaignsWant || [];
    for (var i = 0; i < cs.length; i++) {
      if (maybeShowCampaign(cs[i])) break;         // 一次只弹一条
    }
  }
  function maybeShowCampaign(c) {
    if (!c || !c.id || _promo || _campOpen || !_promoSeenLoaded) return false;
    if (!DOC_ITEM_RE.test(String(c.id))) return false;
    if (!c.force && promoBusy()) return false;     // force = 服务器强制立刻弹（忽略让路）
    var doc = c.doc || {};
    if (!doc.url) return false;
    var rev = (typeof c.rev === 'number') ? c.rev : 0;
    if (_campFail[c.id] === rev) return false;      // 本会话这条已失败过 → 不再每分钟重试打扰
    var freq = promoFreq(c);
    var seen = _promoSeen[c.id] || null;
    var today = ymd(new Date());
    if (freq === 'launch') { if (_promoLaunchDone[c.id]) return false; }
    else if (freq === 'daily') { if (seen && seen.day === today) return false; }
    else if (seen && seen.rev === rev) return false;
    _campOpen = true;
    if (freq === 'launch') _promoLaunchDone[c.id] = true;
    if (freq === 'daily') { _promoSeen[c.id] = { rev: rev, day: today }; savePromoSeen(); }
    openCampaign(c);
    return true;
  }
  function campaignFail(c) {
    _campFail[c.id] = (typeof c.rev === 'number') ? c.rev : 0;
  }
  function openCampaign(c) {
    var doc = c.doc || {};
    if (c.place === 'window') {
      // 独立沙箱窗 = SD 会话（带 sid，窗内的 cap('api') 才能调服务端）
      var sd = window.qqqSd;
      if (!sd || typeof sd.launch !== 'function') { _campOpen = false; campaignFail(c); return; }
      Promise.resolve(sd.launch('campaign', { id: c.id })).then(function (r) {
        _campOpen = false;
        if (!r || !r.ok) { campaignFail(c); toast((r && r.error) || '内容加载失败', 'error'); }
      }, function () { _campOpen = false; campaignFail(c); toast('内容加载失败', 'error'); });
      return;
    }
    var ad = adBridge();
    if (!ad || typeof ad.doc !== 'function') { _campOpen = false; campaignFail(c); return; }
    Promise.resolve(ad.doc({ url: doc.url, id: c.id })).then(function (info) {
      _campOpen = false;
      if (!info || !info.ok || !info.src) { campaignFail(c); toast((info && info.error) || '内容加载失败', 'error'); return; }
      openDocModal(c, info);
    }, function () { _campOpen = false; campaignFail(c); toast('内容加载失败', 'error'); });
  }
  function openDocModal(c, info) {
    closeCard();
    _overlay = document.createElement('div');
    _overlay.className = 'qqq-act-overlay';
    _modal = document.createElement('div');
    _modal.className = 'qqq-act-modal qqq-promo-modal qqq-act-docmodal';
    _overlay.appendChild(_modal);
    document.body.appendChild(_overlay);
    _overlay.addEventListener('click', function (e) { if (e.target === _overlay) closeCard(); });
    _modal.addEventListener('click', _onCardClick);
    document.addEventListener('keydown', _esc);
    _promo = c;                                      // once = 关掉即记账（closeCard → closePromoAck）
    var doc = c.doc || {};
    var w = Math.max(240, Math.min(1400, info.w || doc.w || 520));
    var h = Math.max(160, Math.min(((window.innerHeight || 800) - 80), info.h || doc.h || 420));
    _modal.style.width = w + 'px';
    _modal.style.height = h + 'px';
    var box = document.createElement('div');
    box.className = 'qqq-act-doc';
    box.style.height = '100%';
    _modal.appendChild(box);
    fillDoc(box, info);
    var xb = document.createElement('button');
    xb.type = 'button';
    xb.className = 'qqq-promo-close';
    xb.setAttribute('aria-label', 'Close');
    xb.textContent = '×';
    xb.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); closeCard(); });
    _modal.appendChild(xb);
  }

  // ── 媒体块（mp4 / mp3 / gif）：壳层下载 + sha256 校验 + 缓存 → 只读协议 URL ──
  function mountMedia(box, b) {
    var m = (b && b.m) || {};
    var ad = adBridge();
    if (!ad || typeof ad.media !== 'function' || !m.url) { mediaFail(box); return; }
    Promise.resolve().then(function () {
      return ad.media({ url: m.url, sha256: m.sha256, bytes: m.bytes, mime: m.mime });
    }).then(function (r) {
      if (!r || !r.ok || !r.src) throw new Error('media');
      var mime = String(m.mime || '').toLowerCase();
      var node;
      if (mime.indexOf('video/') === 0) {
        node = document.createElement('video');
        node.playsInline = true;
        node.controls = b.controls !== false;
        node.autoplay = !!b.auto;
        node.loop = !!b.loop;
        node.muted = b.mute !== false;     // 默认静音：自动播放不被拦；controls 里可开声
      } else if (mime.indexOf('audio/') === 0) {
        node = document.createElement('audio');
        node.controls = b.controls !== false;
        node.autoplay = !!b.auto;
        node.loop = !!b.loop;
        node.muted = !!b.mute;
      } else {
        node = document.createElement('img');
        node.alt = '';
      }
      node.src = r.src;
      box.appendChild(node);
      box.classList.add('qqq-act-media-on');
    }).catch(function () { mediaFail(box); });
  }
  function mediaFail(box) {
    box.classList.add('qqq-act-media-err');
    box.textContent = '媒体加载失败';
  }

  function showTip(e, text) {
    if (!text) return;
    if (!_tipEl) {
      _tipEl = document.createElement('div');
      _tipEl.className = 'qqq-act-tip';
      document.body.appendChild(_tipEl);
    }
    if (_tipEl.textContent !== text) _tipEl.textContent = text;
    _tipEl.style.display = 'block';
    var w = _tipEl.offsetWidth, h = _tipEl.offsetHeight;
    var x = e.clientX - w / 2, y = e.clientY - h - 24;
    var vw = window.innerWidth, vh = window.innerHeight;
    x = Math.max(8, Math.min(vw - w - 8, x));
    if (y < 8) y = Math.min(vh - h - 8, e.clientY + 16);
    _tipEl.style.left = Math.round(x) + 'px';
    _tipEl.style.top = Math.round(y) + 'px';
  }
  function hideTip() { if (_tipEl) _tipEl.style.display = 'none'; }

  // 木鱼报喜（音量跟主音量拉杆；音频文件必须 ASCII 名，C 层解不了中文路径）
  function muyu() {
    try {
      var mv = 1.0;
      try { if (window.qqqAudio) mv = window.qqqAudio.getMainVolume(); } catch (e) { }
      if (window.qqqideBridge && window.qqqideBridge.audio && window.qqqideBridge.audio.play) {
        window.qqqideBridge.audio.play('yz:muyu.mp3', { volume: mv }).catch(function () { });
      }
    } catch (e) { }
  }

  // 免费时段判定出口（ai-panel 白嫖楼层采集机直调；值为服务器下发 + 本地边界推演，禁本地排班表）
  try { window.__qqqIsFreeWindow = function () { return freeNow(); }; } catch (e) { }

  // 表面皮出口（dline-card.js）：取服务端下发的表面皮 + 复用同一个文档挂载器
  //   slot / card / notice = 表面皮热区要用的主窗能力（开活动槽位卡 · 画一张服务端回的卡 · 开通知中心）
  window.qqqActDoc = {
    surface: function (id) { return (_surfaces && _surfaces[id]) || null; },
    fill: function (box, info, ctx) { fillDoc(box, info, ctx); return function () { syncDocLive(box); }; },
    sync: syncDocLive,
    slot: function (id) { return openSlotCard(String(id || '')); },
    card: function (card, slot) { if (!card) return false; openCard(card, slot || null); return true; },
    // 卡片型 SD 会话（闸门）：用同一套卡片渲染器；卡一关（含 Esc / 点遮罩）就回调 onClose
    gate: function (card, onClose) { if (!card) return false; openCard(card, null); _gateClose = (typeof onClose === 'function') ? onClose : null; return true; },
    paint: function (card) { if (_modal && card) paintCard(card, null); },
    close: function () { closeCard(); },
    notice: function (id) { try { if (window.qqqNotice && typeof window.qqqNotice.open === 'function') window.qqqNotice.open(id || ''); } catch (e) { } }
  };

  // ── 每秒 tick：只改倒计时文本；到 next 才重拉 ─────────────────────────
  var _tickTimer = 0;
  function scheduleTick() {
    if (_tickTimer) return;
    _tickTimer = setInterval(tick, 1000);
    tick();
  }
  function freeNow() {
    if (!_fw) return false;
    return _fw.in ? Date.now() < _fw.at : Date.now() >= _fw.at;
  }

  function tick() {
    if (document.hidden) return;                 // 隐藏窗零 DOM 写
    // 进入免费时段边沿 → 木鱼报喜（首帧不响；与旧行为一致：启动时已在窗口内不算「进入」）
    var _curFw = freeNow();
    if (_fwPrev === null) _fwPrev = _curFw;
    else if (_curFw && !_fwPrev) muyu();
    _fwPrev = _curFw;
    var nodes = document.querySelectorAll('[data-cd]');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var to = parseFloat(n.getAttribute('data-cd'));
      if (!isFinite(to)) continue;
      var txt = fmtLeft(to, n.getAttribute('data-cdfmt') || 'hms');
      if (n.textContent !== txt) n.textContent = txt;
    }
    if (_nextAt && Date.now() >= _nextAt) {
      _nextAt = 0;
      fetchUI('now');
    }
  }

  // ── 轮询与唤醒 ──────────────────────────────────────────────────────────
  function startPoll() {
    if (_pollTimer) clearInterval(_pollTimer);
    var ttl = (_ui && _ui.ttl ? _ui.ttl : 120) * 1000;
    _pollTimer = setInterval(function () { fetchUI(false); }, Math.max(MIN_GAP_MS, ttl || POLL_MS));
  }

  var _tickMsgLast = 0;
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'qqq-lv-tick') {
      var now = Date.now();
      if (now - _tickMsgLast < 60000) return;   // 建楼计费事件节流
      _tickMsgLast = now;
      fetchUI(true);
    }
  });
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) fetchUI(true);
  });
  // 服务器推送（WS act:global，gaea-host 转发成 qqq-act-push）：投放面变了 → 立即重拉（3 秒闸门）
  var _pushLast = 0;
  document.addEventListener('qqq-act-push', function () {
    var now = Date.now();
    if (now - _pushLast < 3000) return;
    _pushLast = now;
    fetchUI('now');   // 服务端推送 = 内容真变了 → 不排队，立即拉（它自带 3s 闸门）
  });
  try {
    if (window.qqqLogin && window.qqqLogin.onStateChange) {
      window.qqqLogin.onStateChange(function () { fetchUI('now'); startPoll(); });
    }
  } catch (e) { }

  // 首屏：没有数据就什么都不画（区域宽度天然归零）
  loadPromoSeen(function () { maybeShowPromo(_promoWant); });
  fetchUI(true).then(startPoll, startPoll);
}
