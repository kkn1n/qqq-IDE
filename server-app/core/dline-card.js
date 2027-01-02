// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// dline-card.js — D 线兑换卡片（主窗口模态 · 用户级）
//
// 触发：AI 面板（iframe）dz 区点 D 且窗口未生效 → postMessage {type:'qqq-dline-card'}
// 为什么在主窗：兑换是账号级动作（不是某个面板/某个任务的事）——弹层必须落在整个窗口正中，
//   与在线人数弹窗同级；3 个面板里点 D 永远只有这同一个弹层。
// 数据（唯一真理 = 服务端）：
//   GET  /api/qqqide/voucher         → {voucher:{count,active,...}, balance_wge}
//   POST /api/qqqide/voucher/redeem  → 1 ge + 1 券 → +60 分钟（可连续累加）
// ★ 券状态单点（2027-01-02）：平时跟着活动清单的 60s 轮询下来（ui.voucher）→ 本文件 feed() 收下
//   并广播给三个面板；面板不再各自 30s 轮一遍（旧写法 3 × 2 = 6 次/分钟/窗口，全站 ~6.5k 次/天）。
//   面板只在开机 / 倒计时到点 / 回前台时 postMessage {type:'qqq-dline-ask'} 来问一句。
//   老服务端（ui 不带 voucher）→ ensureFallback() 启 120s 兑底轮询。
// 皮（表面皮 surface，2027-01-01）：服务端 ui.surfaces.dline 给一份签名文档时，整张卡画在
//   <iframe sandbox="">（无脚本）里；活数（券数 / 原因）与热区（是 / 取消）由本文件按百分比叠上去
//   （activity-strip.js 的同一套文档挂载器）。逻辑（取数 / 兑换 / 回投面板）仍在客户端，文档只画。
//   服务端不给皮 / 文档加载失败 → 回落内置皮（buildLegacy，就是原来那张卡）。
// 成交：关闭弹层 → 源面板 {type:'qqq-dline-redeemed'}（选中 D）→ 其余面板 {type:'qqq-dline-voucher'}
// 样式：复用活动卡片的 .qqq-act-overlay / .qqq-act-modal（qd 卡片居中），只补 .qqq-dl-* 内部件
// ============================================================================

(function () {
  'use strict';

  var API_BASES = ['https://www.gh555.com/api', 'https://direct-cn.gh555.com/api'];
  var PANEL_ZONES = ['qqq-wing-left', 'qqq-ai-zone', 'qqq-wing-right'];
  var GE_WGE = 10000;     // 1 ge

  var _ov = null;        // 遮罩（单例）
  var _pn = null;        // 卡片
  var _srcW = null;      // 请求方 iframe 的 window（成交后回投）
  var _v = null;         // 最新 voucher 状态（服务端下发）
  var _busy = false;     // 兑换进行中
  var _open = false;
  var _err = '';         // 本次兑换失败原因（券/余额不足之外的服务端原因）
  var _doc = false;      // 这次打开用的是表面皮文档
  var _docSync = null;   // 表面皮活数刷新（由 activity-strip 的文档挂载器给）
  var _vAt = 0;          // 最近一次拿到服务端券状态的时刻（毫秒）
  var _fbTimer = null;   // 老服务端兑底轮询（ui 不带 voucher 时才启）

  function token() {
    try { return (window.qqqLogin && window.qqqLogin.getAuthToken && window.qqqLogin.getAuthToken()) || ''; } catch (e) { return ''; }
  }
  function toast(msg, type) {
    try { if (window.qqqideQoast && window.qqqideQoast.show) window.qqqideQoast.show(msg, { type: type || 'info', duration: 4000 }); } catch (e) { }
  }
  function el(id) { return document.getElementById(id); }
  function setTxt(id, t) { var n = el(id); if (n && n.textContent !== t) n.textContent = t; }

  // 服务端唯一真理：同一条链两跳（坏一跳换下一跳；网络异常 → null）
  function api(path, method) {
    var t = token();
    if (!t) return Promise.resolve(null);
    var i = 0;
    function once() {
      if (i >= API_BASES.length) return Promise.resolve(null);
      var base = API_BASES[i++];
      return fetch(base + path, {
        method: method || 'GET',
        headers: { 'Authorization': 'Bearer ' + t, 'Content-Type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
        cache: 'no-cache'
      }).then(function (r) {
        if (r && r.status >= 500) return once();
        return r.json().catch(function () { return null; });
      }, function () { return once(); });
    }
    return once();
  }

  function surface() {
    try { if (window.qqqActDoc && window.qqqActDoc.surface) return window.qqqActDoc.surface('dline'); } catch (e) { }
    return null;
  }
  function docBridge() {
    try {
      var ad = window.qqqideBridge && window.qqqideBridge.ad;
      return (ad && typeof ad.doc === 'function') ? ad : null;
    } catch (e) { return null; }
  }

  function ensureOverlay() {
    if (_ov) return;
    _ov = document.createElement('div');
    _ov.className = 'qqq-act-overlay';
    document.body.appendChild(_ov);
    _ov.addEventListener('click', function (e) { if (e.target === _ov) close(); });
  }
  function clearCard() {
    if (_pn && _pn.parentNode) _pn.parentNode.removeChild(_pn);
    _pn = null;
  }

  // 内置皮（服务端没下发表面皮 / 文档加载失败时的回落）
  function buildLegacy() {
    _doc = false; _docSync = null;
    clearCard();
    _pn = document.createElement('div');
    _pn.className = 'qqq-act-modal qqq-dl-card';
    _pn.setAttribute('data-tint', 'gold');
    _pn.innerHTML =
      '<div class="qqq-act-card-title">DeepSeekv4.1flash 1214 满血</div>' +
      '<div class="qqq-act-card-sub">消耗 1 ge + 1 张赞助证明，换取 1 小时 DeepSeekv4.1flash 1214 满血</div>' +
      '<div class="qqq-dl-num" id="qqq-dl-num">0</div>' +
      '<div class="qqq-dl-cap">赞助证明剩余</div>' +
      '<div class="qqq-dl-why" id="qqq-dl-why"></div>' +
      '<div class="qqq-dl-btns">' +
      '<button type="button" class="qqq-act-cta" id="qqq-dl-yes">是</button>' +
      '<button type="button" class="qqq-act-cta qqq-act-cta-ghost" id="qqq-dl-no">取消</button>' +
      '</div>';
    _ov.appendChild(_pn);
    el('qqq-dl-no').addEventListener('click', close);
    el('qqq-dl-yes').addEventListener('click', redeem);
  }

  // 表面皮：签名文档整张画（iframe sandbox=""），本文件只叠活数 + 接热区
  function openDoc(s) {
    var d = s.doc || {};
    var ad = docBridge();
    if (!ad || !d.url || !window.qqqActDoc) { buildLegacy(); return; }
    _doc = true; _docSync = null;
    clearCard();
    var w = Math.max(240, Math.min(640, Number(d.w) || 340));
    var h = Math.max(140, Math.min((window.innerHeight || 800) - 80, Number(d.h) || 304));
    _pn = document.createElement('div');
    _pn.className = 'qqq-act-modal qqq-dl-card qqq-act-docmodal';
    _pn.style.width = w + 'px';
    _pn.style.height = h + 'px';
    var box = document.createElement('div');
    box.className = 'qqq-act-doc';
    box.style.height = '100%';
    _pn.appendChild(box);
    _ov.appendChild(_pn);
    Promise.resolve(ad.doc({ url: d.url, id: 'dline' })).then(function (info) {
      if (!_open || !_doc || box.parentNode !== _pn) return;
      if (!info || !info.ok || !info.src) { buildLegacy(); paint(); return; }
      _docSync = window.qqqActDoc.fill(box, info, { src: DLINE_SRC, onAct: onDocAct });
      paint();
    }, function () {
      if (_open && _doc) { buildLegacy(); paint(); }
    });
  }

  // 表面皮活数：名字由文档 live[].src 指定（服务端选哪几个、摆哪儿）
  function dCount() { return Number((_v || {}).count) || 0; }
  function dBal() { return (typeof (_v || {}).balance_wge === 'number') ? _v.balance_wge : null; }
  function whyText(cnt, bal) {
    if (cnt <= 0) return '缺少赞助证明';
    if (bal != null && bal < GE_WGE) return 'ge 余额不足 1 ge';
    return _err;
  }
  var DLINE_SRC = {
    'dline.count': function () { return String(dCount()); },
    'dline.why': function () { return whyText(dCount(), dBal()); },
    'dline.cant': function () { var b = dBal(); return (dCount() <= 0 || (b != null && b < GE_WGE) || _busy) ? '1' : ''; }
  };
  function onDocAct(act) {
    if (!act) return;
    if (act.k === 'close') { close(); return; }
    if (act.k === 'dline' && act.v === 'redeem') redeem();
  }

  function paint() {
    if (_doc) { if (_docSync) _docSync(); return; }
    if (!_pn) return;
    var cnt = (_v && _v.count) || 0;
    var bal = (_v && typeof _v.balance_wge === 'number') ? _v.balance_wge : null;
    var noV = cnt <= 0;
    var noGe = (bal != null && bal < GE_WGE);
    setTxt('qqq-dl-num', String(cnt));
    setTxt('qqq-dl-why', noV ? '缺少赞助证明' : (noGe ? 'ge 余额不足 1 ge' : _err));
    var yes = el('qqq-dl-yes');
    if (yes) { yes.textContent = _busy ? '…' : '是'; yes.disabled = noV || noGe || _busy; }
  }

  function open(srcWin) {
    if (!token()) { toast('请先登录', 'warning'); return; }
    ensureOverlay();
    _srcW = srcWin || null;
    _busy = false; _err = ''; _open = true; _doc = false; _docSync = null;   // 不清 _v：活动清单喂的券数先把卡画对，再拉余额
    _ov.style.display = '';
    var s = surface();
    if (s && s.doc && s.doc.url && docBridge()) { openDoc(s); } else { buildLegacy(); }
    paint();
    api('/qqqide/voucher').then(function (j) {
      if (!_open) return;
      if (j && j.ok) {
        _v = j.voucher || { count: 0 };
        if (typeof j.balance_wge === 'number') _v.balance_wge = j.balance_wge;
      }
      paint();
    });
  }

  function close() {
    _open = false; _srcW = null; _busy = false; _err = ''; _doc = false; _docSync = null;
    clearCard();
    if (_ov) _ov.style.display = 'none';
  }

  function panelWindows(skip) {
    var out = [];
    for (var i = 0; i < PANEL_ZONES.length; i++) {
      var z = document.getElementById(PANEL_ZONES[i]);
      var fr = z ? z.querySelector('iframe') : null;
      var w = fr && fr.contentWindow;
      if (w && w !== skip) out.push(w);
    }
    return out;
  }
  // 三个面板唯一的券状态下发口
  function broadcast(v, skip) {
    if (!v) return;
    var ws = panelWindows(skip);
    for (var i = 0; i < ws.length; i++) {
      try { ws[i].postMessage({ type: 'qqq-dline-voucher', voucher: v }, '*'); } catch (e) { }
    }
  }
  // 成交后：源面板选中 D；其余面板只同步券数/生效态
  function notify(v, src) {
    if (src) { try { src.postMessage({ type: 'qqq-dline-redeemed', voucher: v }, '*'); } catch (e) { } }
    broadcast(v, src);
  }

  // ── 券状态单点收放（活动清单 → 本窗 → 面板）──────────────────────────
  function feed(v) {                 // 活动清单带下来的 ui.voucher
    if (!v) return;
    if (_fbTimer) { clearInterval(_fbTimer); _fbTimer = null; }
    _vAt = Date.now();
    _v = v;
    broadcast(v);
    if (_open) paint();
  }
  // 老服务端（activity 不带 voucher）：本窗自己 120s 拉一次，语义与 feed 相同
  function ensureFallback() {
    if (_fbTimer || !token()) return;
    if (Date.now() - _vAt > 60000) refresh(true);
    _fbTimer = setInterval(function () { if (!document.hidden) refresh(true); }, 120000);
  }
  function refresh(force) {          // 显式拉一次（面板来问 / 到期对账 / 老服务端兑底）
    if (!token()) return Promise.resolve(null);
    if (!force && _v && Date.now() - _vAt < 45000) { broadcast(_v); return Promise.resolve(_v); }
    return api('/qqqide/voucher').then(function (j) {
      if (j && j.ok && j.voucher) {
        var v = j.voucher;
        if (typeof j.balance_wge === 'number') v.balance_wge = j.balance_wge;
        _vAt = Date.now();
        _v = v;
        broadcast(v);
        if (_open) paint();
      }
      return _v;
    });
  }

  function redeem() {
    if (_busy) return;
    var src = _srcW;
    _busy = true; paint();
    api('/qqqide/voucher/redeem', 'POST').then(function (j) {
      _busy = false;
      if (j && j.ok) {
        var v = j.voucher || {};
        if (typeof j.balance_wge === 'number') v.balance_wge = j.balance_wge;
        close();
        notify(v, src);
        return;
      }
      if (!j) { _err = '网络异常，请稍后重试'; paint(); return; }
      var code = j.code || j.error || '';
      _err = (code === 'NO_VOUCHER') ? '缺少赞助证明' : (code === 'NO_GE' ? 'ge 余额不足 1 ge' : '兑换失败，请稍后重试');
      paint();
      // 失败后对一次账（券可能刚被别处用掉）——账实一改，上面那句原因也会被新状态覆盖
      api('/qqqide/voucher').then(function (j2) {
        if (j2 && j2.ok) {
          _v = j2.voucher || _v;
          if (typeof j2.balance_wge === 'number') _v.balance_wge = j2.balance_wge;
        }
        paint();
      });
    });
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d) return;
    if (d.type === 'qqq-dline-ask') {       // 面板开机 / 倒计时到点 / 回前台来问一句
      if (!d.force && _v && Date.now() - _vAt < 45000) {
        try { e.source.postMessage({ type: 'qqq-dline-voucher', voucher: _v }, '*'); } catch (err) { }
      } else {
        refresh(true);
      }
      return;
    }
    if (d.type !== 'qqq-dline-card') return;
    open(e.source);
  });
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && _open) close();
  });

  window.qqqDLineCard = { open: open, close: close, feed: feed, ensureFallback: ensureFallback, refresh: refresh };
})();
