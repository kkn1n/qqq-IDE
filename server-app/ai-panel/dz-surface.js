// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// dz-surface.js — dz 区指令表（D / 1 2 3 / Z 那一格唯一的交互咽喉）
//
// tier 表面皮（ui.surfaces.tier → 整格换签名文档）已于 2027-01-02 下线：档位组回到内置按钮是唯一真相。
//   本文件保留下来不是表面皮残留，而是 sd-surface.js runHostAct 的唯一落点：
//   SD 会话 / 独立沙箱窗的 host 动作说 {k:"cmd", n, a}（或直写 tier / dline / z / byok），就在这里落到原处理器。
//   卡片（activity-strip runAct）不经过本表；不认识的动作一律 no-op（老客户端遇新动作零副作用）。
//
// DZ_CMD：tier{a:{v:1..6}} · dline · z · byok · card · notice · doc · url · toast
// ============================================================================

(function () {
  'use strict';

  // 主窗能力都在 parent 上：卡片渲染器（qqqActDoc）· SD 收发面（qqqSd）· 壳层桥
  function parentWin() { try { return (window.parent && window.parent !== window) ? window.parent : null; } catch (e) { return null; } }
  function actDoc() { try { var p = parentWin() || window; return p.qqqActDoc || null; } catch (e) { return null; } }
  function sdApi() { try { var p = parentWin() || window; return p.qqqSd || null; } catch (e) { return null; } }

  function toast(msg, type) {
    if (!msg) return;
    try {
      var p = parentWin();
      if (p && p.qqqideQoast && p.qqqideQoast.show) { p.qqqideQoast.show(msg, { type: type || 'info', duration: 4000 }); return; }
    } catch (e) { }
    try { if (window.qqqideQoast && window.qqqideQoast.show) window.qqqideQoast.show(msg, { type: type || 'info', duration: 4000 }); } catch (e2) { }
  }

  function pickText(o) {
    if (o === null || o === undefined) return '';
    if (typeof o === 'string') return o;
    var l = 'zh';
    try { var p = parentWin(); if (p && p.i18n && p.i18n.getLang) l = String(p.i18n.getLang() || 'zh'); } catch (e) { }
    var base = l.split('-')[0];
    var v = o[l] || o[base] || o.zh || o.en;
    if (v === undefined || v === null) {
      for (var k in o) { if (Object.prototype.hasOwnProperty.call(o, k)) { v = o[k]; break; } }
    }
    return (v === undefined || v === null) ? '' : String(v);
  }

  // ── 指令表（全部落到原处理器，不新造第二套状态机）──────────────────────
  var DZ_CMD = {
    tier: function (a) {
      var v = Number(a && a.v);
      if (!(v >= 1 && v <= 6)) return;
      try { if (typeof _dSetSelected === 'function') _dSetSelected(false); } catch (e) { }
      try { if (typeof _zSetOff === 'function') _zSetOff(); } catch (e) { }
      try { if (typeof selectTier === 'function') selectTier(v); } catch (e2) { }
    },
    dline: function () {
      var b = document.getElementById('tier-d');
      if (b && typeof b.click === 'function') { try { b.click(); } catch (e) { } }
    },
    z: function () {
      var b = document.getElementById('byok-btn');
      if (b && typeof b.click === 'function') { try { b.click(); } catch (e) { } }
    },
    byok: function () { try { if (window.qqqByok && window.qqqByok.open) window.qqqByok.open(); } catch (e) { } },
    card: function (a) {
      var q = actDoc();
      if (!q) return;
      if (a && a.card && q.card) { q.card(a.card); return; }
      if (a && a.id && q.slot) { if (!q.slot(String(a.id))) toast('活动已结束'); }
    },
    notice: function (a) { var q = actDoc(); if (q && q.notice) q.notice(a && a.id ? String(a.id) : ''); },
    doc: function (a) {
      var sd = sdApi();
      if (!sd || typeof sd.openDoc !== 'function' || !a || !a.url) return;
      Promise.resolve(sd.openDoc({ url: String(a.url), id: String(a.id || '') })).then(function (r) {
        if (!r || !r.ok) toast((r && r.error) || '内容加载失败', 'error');
      }, function () { toast('内容加载失败', 'error'); });
    },
    url: function (a) {
      var u = String((a && a.url) || '');
      if (!/^https:\/\//i.test(u)) return;
      try {
        var p = parentWin();
        if (p && p.qqqideBridge && p.qqqideBridge.shell && p.qqqideBridge.shell.openExternal) {
          p.qqqideBridge.shell.openExternal(u);
          return;
        }
      } catch (e) { }
      try { window.open(u, '_blank'); } catch (e2) { }
    },
    toast: function (a) { toast(pickText(a && a.s), a && a.type); }
  };

  function dzCmd(name, a) {
    var fn = DZ_CMD[String(name || '')];
    if (!fn) return;
    try { fn(a || {}); } catch (e) { }
  }

  window.qqqDzSurface = { cmd: dzCmd };
})();
