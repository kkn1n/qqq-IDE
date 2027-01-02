// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// shell-overlay.js — AI 悬浮预览层（图片 + 表格，全窗口）（从 shell.js 拆分）
//   ★ 2026-10-02 单宿主大整改：播放器已独立成窗（player/player.html，Roam Q 直开）——
//     本层不再承载任何媒体（open-video/open-audio/stow/交接全删）；仅保留图片/表格预览，
//     并借用共享引擎的转码工具（psd/tif 图片 → ffmpeg 抽帧）与 Roam 定位引擎。
// 依赖: window.qqqideBridge, window._i, window.qqqideTheme
// ============================================================================

function bootAiOverlay() {
  var bridge = window.qqqideBridge;
  // 全局唯一 overlay ID（用于跨窗口协调：同时最多一个悬浮预览）
  var _overlayId = 'ov_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  // IPC sync 替代 BroadcastChannel：跨窗口 overlay 协调
  var _ovUnsub = null;
  try {
    if (bridge && bridge.sync) {
      _ovUnsub = bridge.sync.onMessage(function (channel, data) {
        if (channel === 'overlay-open' && data && data.id !== _overlayId) {
          // 其他窗口打开了 overlay → 关闭自己的
          close();
        }
      });
    }
  } catch (_) { }

  var overlay = document.createElement('div');
  overlay.id = 'qqqide-overlay';
  overlay.setAttribute('tabindex', '-1');  // ★ 可编程聚焦（打开即抢焦点 → 键盘快捷键不再被 iframe 吞；关层归还，详 _ovClaimFocus）
  overlay.style.cssText =
    'display:none; outline:none; position:absolute; inset:0; z-index:99999; ' +
    'background:rgba(0,0,0,0.88);';
  // ★ 键位标准色 q（同值源 = player.html :root --key-q）：本层翻页键帽 .ovmb-kcap 的字符色依赖此变量
  overlay.style.setProperty('--key-q', '#ff7e8a');


  // ── 滚动条/拖选色由 shell-base.css「内嵌弹窗统一块」提供（铁律 §4.1 单源——原自注入已迁删）──

  // ── 链接主题色（2026-08-21：禁蓝色链接——悬浮预览层内 <a> 一律继承前景色，仅保留下划线）──
  var _ovLinkStyle = document.createElement('style');
  _ovLinkStyle.textContent =
    '#qqq-ai-overlay-content a{color:inherit;text-decoration:underline;}' +
    '#qqq-ai-overlay-content a:hover{color:inherit;text-decoration:underline;}' +
    '#qqq-ai-overlay-content a.qqq-path-link{color:inherit;text-decoration:none;cursor:auto}' +
    '#qqq-ai-overlay-content .qqq-path-link.qqq-path-ok{text-decoration:underline dotted;text-underline-offset:2px;cursor:pointer}' +
    '#qqq-ai-overlay-content .qqq-path-link.qqq-path-ok:hover{text-decoration:underline;background:rgba(181,137,0,0.18)}';
  document.head.appendChild(_ovLinkStyle);

  // ── 全文匹配高亮（overlay 专属）：::highlight(ov-matches) 半透明同橙系，区分用户选区
  //    （拖选色 ::selection 由 shell-base.css「内嵌弹窗统一块」提供——铁律 §4.1 单源）──
  var _selStyle = document.createElement('style');
  _selStyle.textContent =
    '::highlight(ov-matches){background:rgba(255,140,110,0.38);color:inherit;border-radius:2px}';
  document.head.appendChild(_selStyle);


  var contentEl = document.createElement('div');
  contentEl.id = 'qqq-ai-overlay-content';
  contentEl.style.cssText =
    'position:absolute; top:0; left:0; right:0; bottom:64px; display:flex; align-items:center; ' +
    'justify-content:center; padding:32px; overflow:hidden;';

  // ★ 悬浮预览内路径链接 → Roam 定位（2026-09-06：代码块/表格 View 展开场景，_roamRevealText 同闭包）
  // ★ 2026-09-07 门控：仅已确认存在（面板探针打过 .qqq-path-ok）直接跳；未确认拷贝 → 主窗口直连裁决一次
  contentEl.addEventListener('click', function (e) {
    var _pl = e.target && e.target.closest ? e.target.closest('.qqq-path-link') : null;
    if (!_pl) return;
    e.preventDefault();
    e.stopPropagation();
    var _p = _pl.getAttribute('data-p') || _pl.textContent || '';
    var _c = _pl.getAttribute('data-c') || '';
    var _ln = parseInt(_pl.getAttribute('data-l'), 10) || 0;   // 行号直达（同面板口径）
    var _go = function () { if (_ln > 0) _openPathAtLine(_p, _c, _ln); else _roamRevealText(_p, _c); };
    if (_pl.classList.contains('qqq-path-ok')) { _go(); return; }
    _ovProbeThen(_p, _c, _pl, _go);
  });

  // Bottom toolbar
  var toolbar = document.createElement('div');
  toolbar.id = 'qqq-ai-overlay-toolbar';
  toolbar.style.cssText =
    'position:absolute; bottom:0; left:0; right:0; height:64px; display:flex; ' +
    'align-items:center; justify-content:center; gap:16px; ' +
    'background:rgba(0,0,0,0.5); border-top:1px solid rgba(255,255,255,0.1);';

  function tbBtn(text, title, styles) {
    var b = document.createElement('button');
    b.textContent = text;
    b.title = title || '';
    b.tabIndex = -1;  // ★ 防焦点窃取：按钮不抢焦点，确保 Ctrl+C 原生复制可用
    b.style.cssText = 'padding:8px 18px; border:1px solid rgba(255,255,255,0.25); border-radius:6px; ' +
      'background:rgba(255,255,255,0.1); color:#fff; font-size:14px; ' +
      'user-select:none; line-height:1; outline:none; ' + (styles || '');
    return b;
  }

  // ★ 自定义高对比度瞬间弹出 tooltip（跟随光标）——唯一节点：关闭钮 '= Right Click' 与
  //   mem 钮 '= Ctrl+C' 共用同一枚（同款黑底金框金字；只换字，禁第二套样式）。
  var _ovTip = document.createElement('div');
  _ovTip.style.cssText = 'display:none;position:fixed;z-index:100001;pointer-events:none;' +
    'background:#000;color:#ffd301;padding:4px 10px;font-size:12px;font-weight:700;' +
    'font-family:system-ui,-apple-system,sans-serif,Segoe UI Emoji,Apple Color Emoji,Noto Color Emoji,qd-emoji;border:2px solid #ffd301;border-radius:4px;white-space:nowrap;' +
    'line-height:1.4;' +
    'box-shadow:0 2px 8px rgba(0,0,0,0.8);';
  document.body.appendChild(_ovTip);
  function _ovBindTip(el, text) {
    el.addEventListener('mouseenter', function (e) {
      _ovTip.textContent = text;
      _ovTip.style.display = '';
      _ovTip.style.left = (e.clientX + 16) + 'px';
      _ovTip.style.top = (e.clientY - 36) + 'px';
    });
    el.addEventListener('mousemove', function (e) {
      _ovTip.style.left = (e.clientX + 16) + 'px';
      _ovTip.style.top = (e.clientY - 36) + 'px';
    });
    el.addEventListener('mouseleave', function () {
      _ovTip.style.display = 'none';
    });
  }

  var zoomScale = 1.0;
  // ★ 缩放域 1%~6400%（滚轮/±钮/指示钮共用边界，唯一常量）；放大超 1:1 一律 pixelated 原始像素
  var _OV_ZOOM_MAX = 64, _OV_ZOOM_MIN = 0.01;
  var _ovZoomTouched = false;   // 本层打开期间用户动过缩放——决定「缩放指示钮」显隐
  // 拖拽偏移（图片和表格共用 translate）
  var _dragX = 0, _dragY = 0;
  // ★ 画布拖拽平移（2026-10-02）：仅表格/代码块模式武装——渲染区（wrapper）外的暗色区域按住拖拽 = 平移整个图层
  var _ovTablePanMode = false;      // 仅 open-table 模式武装（图片模式拖图片本身，不用此机）
  var _ovPanDrag = null;            // 本次拖拽会话 {sx,sy,raf,pending,moved}
  var _ovPanSwallowClick = false;   // 拖拽后紧随的 click 吞掉（防 mouseup 落点漂移命中 overlay 背景 → 误关层）

  // ── 选中高亮全文匹配（CSS Highlight API — 零 DOM 操作，不阻复制、零抖动）──
  var _ovLastMatchText = '';
  // ★ 图片本地路径（open-image 消息 localPath 透传；dataUrl 缩略图场景的文件/路径按钮靠它）
  var _ovLocalPath = null;
  // ★ 翻页机器（共用唯一实现）：open-image 消息可携 nav={list:[{src,localPath}],index}——
  //   左右贴边全高翻页钮沿该序列上/下一张（首尾环状）；序列与顺序恒由来源方给定：
  //   Roam=来源文件夹的排序快照 / AI 面板=会话图片显示顺序 / MD 文档=文中图片顺序。
  var _ovNav = null;
  var _ovNavLeft = null, _ovNavRight = null;   // 贴边翻页钮（_ovNavBtn 创建后赋值；钮上键帽 q/w = 翻页快捷键）
  // ★ 当前图片拖拽监听清理器（翻页/重开/关闭先跑——防监听随翻页堆积）
  var _ovImgCleanup = null;
  // ★ 图片直显代际令牌（翻页快按：仅最后一张生效——旧加载/转码回调一律作废，防旧图回抢）
  var _ovShowGen = 0;
  // ★ 本轮连续跳过计数（文件被外部删除/移动/损坏 → 标死续跳；落定到可显示图片后一次性如实提示）
  var _ovNavSkips = 0;
  // ★ 解码失败 → 系统默认程序兜底（仅显式请求的入口开启：open-image 消息 sysFallback=true，当前 = codelens 文件信息行）；
  //   翻页序列在场时恒不开（标死续跳语义优先——禁每张死图都弹系统程序）
  var _ovSysFallback = false;
  // ★ 旋转机器（图片专属）：当前图旋转角——连续累计（保旋转动画恒走短边）；归一值 0/90/180/270 仅用于适配/记忆
  var _ovRotDeg = 0;
  // ★ 旋转视图记忆（path 键·反斜杠归一正斜杠；app 运行期内存表——关层重开/跨来源保持，重启清零，绝不落盘；FIFO 上限 500）
  var _ovRotMemo = new Map();

  function _ovApplyHighlights(text) {
    _ovClearHighlights();
    if (!text || text.length < 1) return;
    _ovLastMatchText = text;
    // 找到表格/代码块的 wrapper
    var wrapper = contentEl.querySelector('.qqq-overlay-table-wrapper');
    if (!wrapper) {
      var d2 = contentEl.querySelector('div > div');
      if (d2 && !d2.querySelector('img')) wrapper = d2;
    }
    if (!wrapper) return;
    var tLower = text.toLowerCase();
    var ranges = [];
    var walker = document.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT, null, false);
    while (walker.nextNode()) {
      var node = walker.currentNode;
      if (!node.textContent || !node.textContent.trim()) continue;
      var lower = node.textContent.toLowerCase();
      var searchFrom = 0;
      while (searchFrom < lower.length) {
        var idx = lower.indexOf(tLower, searchFrom);
        if (idx < 0) break;
        var r = new Range();
        r.setStart(node, idx);
        r.setEnd(node, idx + text.length);
        ranges.push(r);
        searchFrom = idx + tLower.length;
      }
    }
    if (ranges.length > 0) {
      try {
        var hl = new Highlight();
        for (var ri = 0; ri < ranges.length; ri++) hl.add(ranges[ri]);
        CSS.highlights.set('ov-matches', hl);
      } catch (_) { /* CSS Highlight API 不可用则静默降级 */ }
    }
  }

  function _ovClearHighlights() {
    try { CSS.highlights.delete('ov-matches'); } catch (_) { }
    _ovLastMatchText = '';
  }
  // ★ 图片滤镜裁定：显示总倍率（基础适配 × 缩放，含小图初始上采样）>1:1 → pixelated 原始像素零插值；≤1:1 平滑；svg 恒平滑
  function _ovApplyImgFilter(img) {
    var total = zoomScale * (img._ovBaseScale || 1);
    var isSvg = /\.svg$/i.test(String(_ovLocalPath || '')) || /^data:image\/svg/i.test(String(img.src || ''));
    img.style.imageRendering = (total > 1.0001 && !isSvg) ? 'pixelated' : 'auto';
  }
  // ═══ ★ 旋转机器（图片专属）═══
  // 变换链恒 = scale(z)·translate(d)·rotate(θ)：rotate 恒最内——拖拽补偿恒 /z 不变、拖动恒屏幕方向；
  // 旋转轴 = 元素中心；旋转即回中（d=0）→ 轴 = 视口中心（正在注视的内容原地旋转）。
  function _ovImgTransform() {
    return 'scale(' + zoomScale + ') translate(' + _dragX + 'px,' + _dragY + 'px) rotate(' + _ovRotDeg + 'deg)';
  }
  // 适配盒（旋转感知：90/270 视觉宽高互换 → 100% 视图恒整图可见；2x 上采样封顶与旧口径等价）
  function _ovFitBox(nw, nh) {
    var rn = ((_ovRotDeg % 360) + 360) % 360;
    var _rq = Math.round(rn / 90) % 4;   // 适配盒档位 = 就近 90°（微调角跨档即跟随；步进恒为精确档）
    var swap = (_rq === 1 || _rq === 3);
    var availW = Math.max(200, (overlay.clientWidth || window.innerWidth) - 64);
    var availH = Math.max(150, (overlay.clientHeight || window.innerHeight) - 64 - 64);
    var rw = swap ? nh : nw, rh = swap ? nw : nh;
    var scale = Math.min(availW / Math.max(1, rw), availH / Math.max(1, rh), 2.0);
    var w = Math.round(nw * scale), h = Math.round(nh * scale);
    return { w: w, h: h, base: nw > 0 ? w / nw : 1 };
  }
  // 旋转后重算适配盒（元素盒宽高 + 基础倍率；filter 裁定基准同步）
  function _ovRefitImg(img) {
    var nw = img.naturalWidth, nh = img.naturalHeight;
    if (!nw || !nh) return;
    var f = _ovFitBox(nw, nh);
    img.style.width = f.w + 'px';
    img.style.height = f.h + 'px';
    img._ovBaseScale = f.base;
  }
  // 视图记忆读取（path 键·反斜杠归一正斜杠——同文件跨入口记忆相通；无路径不记忆——剪贴板/内存图天然瞬态）
  function _ovRotKeyOf(lp) { return lp ? String(lp).replace(/\\/g, '/') : ''; }
  function _ovRotGet(lp) { try { var _k = _ovRotKeyOf(lp); return (_k && _ovRotMemo.get(_k)) || 0; } catch (_) { return 0; } }
  // 旋转记账（两层记忆：翻页序列项 rot + path 键运行期表；步进/微调共用唯一实现）
  function _ovRotCommit() {
    var rn = ((_ovRotDeg % 360) + 360) % 360;
    if (_ovNav && _ovNav.list && _ovNav.list[_ovNav.index]) _ovNav.list[_ovNav.index].rot = rn;
    var _rp = _ovRotKeyOf(_ovLocalPath);
    if (_rp) {
      if (rn) {
        _ovRotMemo.set(_rp, rn);
        if (_ovRotMemo.size > 500) { var _fk = _ovRotMemo.keys().next(); if (!_fk.done) _ovRotMemo.delete(_fk.value); }
      } else { _ovRotMemo.delete(_rp); }
    }
  }
  // 旋转步进（dir：-1 逆时针 / +1 顺时针；90° 步进；执行时机 = 钮抬起——详按住机器；无键盘监听）
  function _ovRotate(dir) {
    if (_ovTablePanMode) return;
    _ovRotDeg += (dir > 0 ? 90 : -90);
    _ovRotCommit();
    var img = contentEl.querySelector('img');
    if (!img) return;   // 图未就绪（加载中）：状态先落，onload 按当前状态显示
    _ovRefitImg(img);
    _dragX = 0; _dragY = 0;   // 旋转即回中
    applyZoom();
  }
  // 角度微调（仅按住机器进档后调用；每次 ±1°）：纯旋转——不重算适配盒、不叠步进（微幅转动视线不跳）
  function _ovRotFine(dir) {
    if (_ovTablePanMode) return;
    _ovRotDeg += (dir > 0 ? 1 : -1);
    _ovRotCommit();
    var img = contentEl.querySelector('img');
    if (img) applyZoom();   // 图未就绪：状态先落，onload 按当前状态显示
  }
  // ★ 旋转钮按住机器（唯一交互）：单击 = 抬起时 90° 步进（<500ms 且落点回钮）；按住 ≥500ms = 角度微调
  //   （进档即回中并 ±1°，此后每 50ms ±1°；微调后抬起不做任何事——绝不叠加步进）
  //   松手丢事件防线（播放器按住连按同款）：窗口捕获相位 pointerup/pointercancel + pointermove 见 buttons==0 补收尾 + setPointerCapture 兜底；
  //   取消 / 窗口失焦 / 换图 / 关层 = 中止（不出步进）
  var _rotHold = null;
  var _ROT_HOLD_MS = 500, _ROT_FINE_MS = 50;
  function _ovRotHoldAbort() {
    var h = _rotHold;
    if (!h) return;
    _rotHold = null;
    if (h.t500) { clearTimeout(h.t500); h.t500 = 0; }
    if (h.tick) { clearInterval(h.tick); h.tick = 0; }
    if (h.btn) h.btn.style.background = 'rgba(255,255,255,0.1)';
    try {
      window.removeEventListener('pointerup', _rotHoldOnUp, true);
      window.removeEventListener('pointercancel', _rotHoldOnCancel, true);
      window.removeEventListener('pointermove', _rotHoldOnMove, true);
      window.removeEventListener('blur', _rotHoldOnBlur, true);
    } catch (_) { }
  }
  function _rotHoldSettle(ev, cancelled) {
    var h = _rotHold;
    if (!h) return;
    var held = performance.now() - h.t0, inside = false;
    if (ev && h.btn) {
      var r = h.btn.getBoundingClientRect();
      inside = ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
    }
    var dir = h.dir;
    _ovRotHoldAbort();
    if (!cancelled && held < _ROT_HOLD_MS && inside) _ovRotate(dir);   // 单击在抬起执行；微调情形抬起不做任何事
  }
  function _rotHoldOnUp(ev) { _rotHoldSettle(ev, false); }
  function _rotHoldOnCancel(ev) { _rotHoldSettle(ev, true); }
  function _rotHoldOnMove(ev) { if (typeof ev.buttons === 'number' && ev.buttons === 0) _rotHoldSettle(null, true); }
  function _rotHoldOnBlur() { _ovRotHoldAbort(); }
  function _ovRotHoldStart(btn, dir, e) {
    if (_ovTablePanMode) return;
    if (e && e.pointerType === 'mouse' && e.button !== 0) return;   // 仅左键
    if (e) e.preventDefault();
    _ovRotHoldAbort();
    var h = { dir: dir, btn: btn, t0: performance.now(), t500: 0, tick: 0 };
    _rotHold = h;
    btn.style.background = 'rgba(255,255,255,0.3)';   // 按住反馈（<500ms 静默期唯一视觉应答）
    try { if (e && btn.setPointerCapture) btn.setPointerCapture(e.pointerId); } catch (_) { }
    h.t500 = setTimeout(function () {
      h.t500 = 0;
      if (_rotHold !== h) return;
      if (_ovTablePanMode) { _ovRotHoldAbort(); return; }   // 层已切表格模式 = 放弃微调（收尾仍走抬起/中止路径）
      _dragX = 0; _dragY = 0;   // 进档先回中（同步进：轴 = 视口中心）
      _ovRotResetHint();   // ★ 首次对该图进微调 → 文字提示 + 房子钮黄色同步闪烁
      _ovRotFine(dir);
      h.tick = setInterval(function () { if (_rotHold === h) _ovRotFine(dir); }, _ROT_FINE_MS);
    }, _ROT_HOLD_MS);
    try {
      window.addEventListener('pointerup', _rotHoldOnUp, true);
      window.addEventListener('pointercancel', _rotHoldOnCancel, true);
      window.addEventListener('pointermove', _rotHoldOnMove, true);
      window.addEventListener('blur', _rotHoldOnBlur, true);
    } catch (_) { }
  }
  function applyZoom() {
    var img = contentEl.querySelector('img');
    if (img) {
      img.style.transform = _ovImgTransform();
      img.style.transition = 'transform 0.15s ease';
      _ovApplyImgFilter(img);
      _ovZoomBadge();
      return;
    }
    // 表格：wrapper 在 clipBox 内，统一采用 scale+translate（禁止 reflow，保持原始比例与换行）
    var wrapper = contentEl.querySelector('.qqq-overlay-table-wrapper');
    if (!wrapper) {
      // 回退：可能是旧版本无 class 的 div
      var div = contentEl.querySelector('div > div');
      if (div && !div.querySelector('img')) wrapper = div;
    }
    if (!wrapper) {
      var div2 = contentEl.querySelector('div');
      if (div2 && !div2.querySelector('img') && !div2.classList.contains('qqq-overlay-table-wrapper')) wrapper = div2;
    }
    if (wrapper) {
      wrapper.style.transform = 'scale(' + zoomScale + ') translate(' + _dragX + 'px,' + _dragY + 'px)';
      wrapper.style.transition = 'transform 0.15s ease';
    }
    _ovZoomBadge();
  }

  // Copy button — 固定文字，禁止 i18n 覆写和动画（防按钮变宽→焦点窃取→Ctrl+C 失效）
  var _ovSavedRange = null;  // ★ 保存最后选区，点击复制按钮时选区已被浏览器清掉，用此恢复
  var copyBtnLabel = window._i('shell.overlay.copy', '复制到剪贴板');
  var copyBtn = tbBtn('\uD83D\uDCCB ' + copyBtnLabel, copyBtnLabel);
  // ★ 不设 data-i18n — i18n updateDom 会覆写 textContent 导致按钮变宽→焦点变化→Ctrl+C 截断
  function doCopy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
    function fallbackCopy(t) {
      var ta = document.createElement('textarea');
      ta.value = t;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (_) { }
      document.body.removeChild(ta);
    }
  }
  copyBtn.addEventListener('mousedown', function (e) {
    // ★ 在浏览器清掉选区之前，先保存当前 Range（click 事件触发时选区已空）
    var sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && sel.toString().trim()) {
      _ovSavedRange = sel.getRangeAt(0).cloneRange();
    } else {
      _ovSavedRange = null;
    }
  });
  copyBtn.addEventListener('click', function () {
    var sel = window.getSelection();
    var text = sel && sel.toString().trim();
    // 若当前选区已被清空，回退到 mousedown 时保存的 Range
    if (!text && _ovSavedRange) {
      text = _ovSavedRange.toString().trim();
    }
    if (text) {
      doCopy(text);
      // ★ 复制后恢复选区（黄色高亮不丢）
      if (_ovSavedRange) {
        try {
          var s = window.getSelection();
          s.removeAllRanges();
          s.addRange(_ovSavedRange);
        } catch (_) { }
      }
      return;
    }
    // ★ 文本优先 — img.src 仅当无文本内容时兜底（防代码块内含 <img> 时复制 file:// URL）
    var wrapper = contentEl.querySelector('.qqq-overlay-table-wrapper') || contentEl.querySelector('div');
    if (wrapper) {
      var txt = wrapper.innerText || wrapper.textContent || '';
      if (txt.trim()) { doCopy(txt); return; }
    }
    var img = contentEl.querySelector('img');
    if (img) { doCopy(img.src); return; }
  });

  // ★ 图片专用三按钮——标签恒英文小写 mem/file/path（用户定案：全语言百分百统一、免 i18n）；仅图片预览显示，表格/代码块隐藏
  //   mem 钮悬停 = 与关闭钮同款 tooltip（唯一 _ovBindTip 机器），只换字 '= Ctrl+C'（提示键盘同源快捷键）
  var memBtn = tbBtn('mem', '');
  _ovBindTip(memBtn, '= Ctrl+C');
  var fileBtn = tbBtn('file', window._i('shell.overlay.fileTitle', '复制图片文件，可粘贴到聊天/Roam/资源管理器'));
  var pathBtn = tbBtn('path', window._i('shell.overlay.pathTitle', '复制图片路径'));

  // ★ 缩放指示钮（内存钮左侧·恒占槽——显/隐零挪位）：用户改过缩放且非 100% 才现，点击回 100% 并复位视图
  var zoomPctBtn = tbBtn('', window._i('shell.overlay.zoomReset', '点击回到 100%'), 'width:66px; padding:8px 0; font-variant-numeric:tabular-nums;');
  zoomPctBtn.setAttribute('data-no-cd', '');
  zoomPctBtn.style.visibility = 'hidden';
  zoomPctBtn.addEventListener('click', function () {
    zoomScale = 1.0;
    _dragX = 0; _dragY = 0;
    applyZoom();
  });
  function _ovZoomBadge() {
    if (!zoomPctBtn) return;
    var vis = _ovZoomTouched && Math.abs(zoomScale - 1) > 0.001;
    zoomPctBtn.style.visibility = vis ? '' : 'hidden';
    if (vis) { zoomPctBtn.textContent = Math.round(zoomScale * 100) + '%'; }
  }

  // 当前 overlay 主体 src（图片）
  function _currentOverlayImgSrc() {
    var img = contentEl.querySelector('img');
    return img ? img.src : null;
  }
  // src → 本地文件路径：file:/// URL 解码 / 裸盘符路径（A4/徽章/灯箱直传形态）/ POSIX 绝对（mac/linux）直接收
  // ★ POSIX 形态（2026-10-14）：file:///Users/x → /Users/x（补回前导斜杠）；裸 '/…' 非 Windows 平台直接收
  function _localPathFromSrc(src) {
    if (typeof src !== 'string') return null;
    var p = window.qqqFilePathFromUrl(src);          // file URL → 路径（唯一逆映射：盘符/POSIX/UNC 三形态）
    if (p) return p;
    if (/^[A-Za-z]:[\\/]/.test(src)) return src;
    if (/^\/(?!\/)/.test(src) && !_ROAM_WIN) return src;   // mac/linux POSIX 绝对（平台判定同 _roamPosixAbs）
    return null;
  }
  function _ovQoast(msg, type) {
    if (window.qqqideQoast) window.qqqideQoast.show(msg, { type: type || 'info', duration: 2500 });
  }

  // ═══ ★ 共享媒体引擎（2026-10-02 单宿主后）：悬浮层只借用「转码工具」（open-image psd/tif 直转码） ═══
  //   媒体播放本体已全部移交独立播放器窗（player/player.html，Roam Q 直开），本文件不再 mount 任何媒体。
  var _ME = null;
  if (window.QQQMediaEngine) {
    _ME = window.QQQMediaEngine.configure({
      bridge: bridge,
      rootEl: overlay,
      i18n: function (k, fb, prm) { return window._i(k, fb, prm); },
      qoast: function (m, o) {
        try {
          var op = (typeof o === 'string') ? { type: o } : (o || {});
          if (!op.duration && !op.action) { op.duration = 2500; }
          if (window.qqqideQoast) { window.qqqideQoast.show(m, op); }
        } catch (_) { }
      },
      onClose: function () { try { close(); } catch (_) { } }
    });
  }
  // ★ 转码工具别名（open-image psd/tif 直转码 + close 清理共用；实现 = 引擎）
  function _ovTxExt(p) { return _ME ? _ME.extOf(p) : ''; }
  function _ovTxRun(f, k, ok, fail) { if (_ME) { _ME.txRun(f, k, ok, fail); } else { try { if (fail) { fail(); } } catch (_) { } } }
  function _ovTxAbort() { try { if (_ME) { _ME.txAbort(); } } catch (_) { } }


  // 已渲染的 <img> → PNG dataURL：磁盘文件已不在（临时区被清/文件被删）时的兜底——
  //   像素还在内存里，画面看得见就应该拷得走（与 AI 面板 mem 钮同一机理）
  function _ovCanvasDataUrl() {
    try {
      var img = contentEl.querySelector('img');
      if (!img || !img.naturalWidth || !img.naturalHeight) return null;
      var c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      var ctx = c.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0);
      var du = c.toDataURL('image/png');
      return (du && du.indexOf('data:image/') === 0) ? du : null;
    } catch (_) { return null; }
  }

  // 内存 — 图片进剪贴板（图像数据），可直接粘贴到聊天/画布
  // ★ 唯一实现：mem 钮 与 图片模式 Ctrl+C（含被遮 iframe 转发的 Ctrl+C）共用这一处（禁第二套复制）
  function _ovMemCopy() {
    var src = _currentOverlayImgSrc();
    if (!src) { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return; }
    var p = _ovLocalPath || _localPathFromSrc(src);
    var payload = p ? { path: p } : (/^data:/i.test(src) ? { dataUrl: src } : null);
    if (!bridge || !bridge.clipboard || !bridge.clipboard.writeImage) {
      _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return;
    }
    var _okMsg = window._i('shell.overlay.memOk', '图片已进入内存，可直接粘贴');
    var _byCanvas = function () {
      var du = _ovCanvasDataUrl();
      if (!du) { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return; }
      bridge.clipboard.writeImage({ dataUrl: du }).then(function (ok2) {
        _ovQoast(ok2 ? _okMsg : window._i('shell.overlay.copyFailed', '复制失败'), ok2 ? 'success' : 'error');
      }).catch(function () { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); });
    };
    if (!payload) { _byCanvas(); return; }
    bridge.clipboard.writeImage(payload).then(function (ok) {
      if (ok) { _ovQoast(_okMsg, 'success'); return; }
      _byCanvas();
    }).catch(_byCanvas);
  }
  memBtn.addEventListener('click', _ovMemCopy);

  // 文件 — 复制图片文件本体（CF_HDROP），可粘贴到聊天/Roam/资源管理器
  fileBtn.addEventListener('click', function () {
    var src = _currentOverlayImgSrc();
    if (!src) return;
    var p = _ovLocalPath || _localPathFromSrc(src);
    if (!p) { _ovQoast(window._i('shell.overlay.noLocalFile', '该图片无本地文件，无法复制文件'), 'info'); return; }
    if (!bridge || !bridge.clipboard || !bridge.clipboard.writeFiles) {
      _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return;
    }
    var _okMsg = window._i('shell.overlay.fileOk', '文件已复制，可直接粘贴');
    // ★ 磁盘文件已不在 → 屏上像素写回原路径（自愈）再复制文件；原目录不在 → 如实失败
    var _byCanvas = function () {
      try {
        var du = _ovCanvasDataUrl();
        var b64 = du ? du.slice(du.indexOf(',') + 1) : '';
        if (!b64 || !bridge.fs || !bridge.fs.writeBase64) { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return; }
        var dir = p.replace(/[\\/][^\\/]*$/, '');
        Promise.resolve(bridge.fs.exists ? bridge.fs.exists(dir) : true).then(function (dx) {
          if (dx === false) { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return null; }
          return bridge.fs.writeBase64(p, b64).then(function () { return bridge.clipboard.writeFiles([p]); }).then(function (ok2) {
            _ovQoast(ok2 ? _okMsg : window._i('shell.overlay.copyFailed', '复制失败'), ok2 ? 'success' : 'error');
          });
        }).catch(function () { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); });
      } catch (_) { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); }
    };
    bridge.clipboard.writeFiles([p]).then(function (ok) {
      if (ok) { _ovQoast(_okMsg, 'success'); return; }
      _byCanvas();
    }).catch(_byCanvas);
  });

  // 路径 — 复制图片文件路径
  pathBtn.addEventListener('click', function () {
    var src = _currentOverlayImgSrc();
    if (!src) return;
    var p = _ovLocalPath || _localPathFromSrc(src);
    if (!p) {
      if (/^data:/i.test(src)) { _ovQoast(window._i('shell.overlay.noLocalPath', '该图片无本地路径'), 'info'); return; }
      _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return;
    }
    if (!bridge || !bridge.clipboard || !bridge.clipboard.writeText) {
      _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); return;
    }
    bridge.clipboard.writeText(p).then(function () {
      _ovQoast(window._i('shell.overlay.copied', '已复制'), 'success');
    }).catch(function () { _ovQoast(window._i('shell.overlay.copyFailed', '复制失败'), 'error'); });
  });

  // Zoom out（跳过冷却护盾，准许快速连按）
  var zoomOutBtn = tbBtn('\u2212', window._i('shell.overlay.zoomOut', '缩小'), 'font-size:20px; font-weight:bold; padding:8px 14px;');
  zoomOutBtn.setAttribute('data-no-cd', '');
  zoomOutBtn.addEventListener('click', function () {
    zoomScale = Math.max(_OV_ZOOM_MIN, zoomScale * 0.8);
    _ovZoomTouched = true;
    applyZoom();
  });

  // Zoom in（跳过冷却护盾，准许快速连按）
  var zoomInBtn = tbBtn('+', window._i('shell.overlay.zoomIn', '放大'), 'font-size:20px; font-weight:bold; padding:8px 14px;');
  zoomInBtn.setAttribute('data-no-cd', '');
  zoomInBtn.addEventListener('click', function () {
    zoomScale = Math.min(_OV_ZOOM_MAX, zoomScale * 1.25);
    _ovZoomTouched = true;
    applyZoom();
  });

  // ★ 旋转钮（图片专属；逆/顺 90° 四态循环；抬起执行 + 按住微调——详按住机器；图标 = qqq-icons 手绘 rotate-ccw/cw；无键盘监听）
  var rotLBtn = tbBtn('', window._i('shell.overlay.rotateLeft', '逆时针旋转 90°（按住可微调）'), 'padding:8px 12px;');
  rotLBtn.setAttribute('data-no-cd', '');
  if (window.qqqIcons && window.qqqIcons.el) rotLBtn.appendChild(window.qqqIcons.el('rotate-ccw', 'font-size:18px;pointer-events:none'));
  else rotLBtn.textContent = '\u21BA';
  rotLBtn.addEventListener('pointerdown', function (e) { _ovRotHoldStart(rotLBtn, -1, e); });
  var rotRBtn = tbBtn('', window._i('shell.overlay.rotateRight', '顺时针旋转 90°（按住可微调）'), 'padding:8px 12px;');
  rotRBtn.setAttribute('data-no-cd', '');
  if (window.qqqIcons && window.qqqIcons.el) rotRBtn.appendChild(window.qqqIcons.el('rotate-cw', 'font-size:18px;pointer-events:none'));
  else rotRBtn.textContent = '\u21BB';
  rotRBtn.addEventListener('pointerdown', function (e) { _ovRotHoldStart(rotRBtn, 1, e); });

  // Close (extra large) — custom tooltip: high-contrast instant cursor-following
  var closeBtnEl = tbBtn('\u2715', '', 'font-size:24px; font-weight:bold; padding:8px 22px; ' +
    'background:rgba(220,50,47,0.5); border-color:rgba(220,50,47,0.7);');
  closeBtnEl.addEventListener('click', close);

  // 关闭钮悬停 = 自定义高对比度 tooltip（'= Right Click'；节点/样式见 _ovBindTip 唯一机器）
  _ovBindTip(closeBtnEl, '= Right Click');

  // 右键关闭
  overlay.addEventListener('contextmenu', function (e) {
    e.preventDefault();
    close();
  });

  toolbar.appendChild(copyBtn);
  toolbar.appendChild(zoomPctBtn);
  toolbar.appendChild(memBtn);
  toolbar.appendChild(fileBtn);
  toolbar.appendChild(pathBtn);
  toolbar.appendChild(zoomOutBtn);
  toolbar.appendChild(zoomInBtn);
  toolbar.appendChild(rotLBtn);
  toolbar.appendChild(rotRBtn);
  toolbar.appendChild(closeBtnEl);

  overlay.appendChild(contentEl);
  overlay.appendChild(toolbar);

  // ═══ ★ 旋转还原提示（用户定案）：首次对一张图进入角度微调时——工具栏正上方现一行提示 +
  //   十字键房子钮，两者同一动画节奏（_ROT_FLASH_MS/_N）黄色同步闪；每张图仅一次
  //   （app 运行期去重，与旋转记忆同生命周期）；关层即收（详 close）。
  var _ovRotHintSeen = new Set();
  var _ovRotHintWrap = document.createElement('div');
  _ovRotHintWrap.style.cssText = 'display:none; position:absolute; left:0; right:0; bottom:76px; z-index:100001; text-align:center; pointer-events:none;';
  var _ovRotHintPill = document.createElement('span');
  _ovRotHintPill.style.cssText = 'display:inline-block; max-width:80%; background:rgba(0,0,0,0.75); color:#fff; ' +
    'font-size:13px; line-height:1.5; padding:6px 14px; border-radius:14px; border:1px solid rgba(255,255,255,0.2); ' +
    'opacity:0; transition:opacity 0.25s ease;';
  _ovRotHintPill.textContent = window._i('shell.overlay.rotResetHint', '点按右侧十字键中央的房子按钮，可还原到原始角度');
  _ovRotHintWrap.appendChild(_ovRotHintPill);
  overlay.appendChild(_ovRotHintWrap);
  // ★ 黄色闪烁节奏唯一源：提示文字与房子钮同挂同摘、同参数动画（同一同步块起跳 = 永不失步）
  var _ROT_FLASH_MS = 3600, _ROT_FLASH_N = 4;
  var _rotFlashTiming = (_ROT_FLASH_MS / _ROT_FLASH_N / 1000) + 's ease-in-out ' + _ROT_FLASH_N;
  var _ovHintCss = document.createElement('style');
  _ovHintCss.textContent =
    '@keyframes ov-home-hl{0%,100%{background:rgba(255,255,255,0.12);border-color:rgba(255,255,255,0.25);box-shadow:none}' +
    '50%{background:rgba(255,211,1,0.45);border-color:#ffd301;box-shadow:0 0 10px rgba(255,211,1,0.7)}}' +
    '@keyframes ov-rot-hint-flash{0%,100%{color:#fff;border-color:rgba(255,255,255,0.2);box-shadow:none}' +
    '50%{color:#ffd301;border-color:#ffd301;box-shadow:0 0 10px rgba(255,211,1,0.7)}}' +
    '#qqqide-overlay .ov-home-hl{animation:ov-home-hl ' + _rotFlashTiming + ';}' +
    '#qqqide-overlay .ov-rot-hint-flash{animation:ov-rot-hint-flash ' + _rotFlashTiming + ';}';
  document.head.appendChild(_ovHintCss);
  var _ovHintT1 = 0, _ovHintT2 = 0, _ovHomeHlT = 0;
  function _ovRotHintHide() {
    if (_ovHintT1) { clearTimeout(_ovHintT1); _ovHintT1 = 0; }
    if (_ovHintT2) { clearTimeout(_ovHintT2); _ovHintT2 = 0; }
    if (_ovHomeHlT) { clearTimeout(_ovHomeHlT); _ovHomeHlT = 0; }
    _ovRotHintPill.style.opacity = '0';
    _ovRotHintWrap.style.display = 'none';
    try { _ovRotHintPill.classList.remove('ov-rot-hint-flash'); btnCenter.classList.remove('ov-home-hl'); } catch (_) { }
  }
  function _ovRotResetHint() {
    var _k = _ovRotKeyOf(_ovLocalPath);
    if (!_k) { var _s = _currentOverlayImgSrc() || ''; _k = _s ? ('src:' + _s.length + '|' + _s.slice(0, 120)) : ''; }
    if (!_k || _ovRotHintSeen.has(_k)) return;
    _ovRotHintSeen.add(_k);
    if (_ovRotHintSeen.size > 500) { var _fk = _ovRotHintSeen.values().next(); if (!_fk.done) _ovRotHintSeen.delete(_fk.value); }
    _ovRotHintWrap.style.display = 'block';
    _ovRotHintPill.style.opacity = '1';
    if (_ovHintT1) clearTimeout(_ovHintT1);
    if (_ovHintT2) { clearTimeout(_ovHintT2); _ovHintT2 = 0; }
    _ovHintT1 = setTimeout(function () {
      _ovHintT1 = 0;
      _ovRotHintPill.style.opacity = '0';
      _ovHintT2 = setTimeout(function () { _ovHintT2 = 0; _ovRotHintWrap.style.display = 'none'; }, 300);
    }, _ROT_FLASH_MS);
    // 黄闪重放（摘类 → 强制重排 → 挂类）：文字与房子钮同拍挂类 = 同一帧起跳，节奏恒同步
    try {
      _ovRotHintPill.classList.remove('ov-rot-hint-flash');
      btnCenter.classList.remove('ov-home-hl');
      void btnCenter.offsetWidth;
      _ovRotHintPill.classList.add('ov-rot-hint-flash');
      btnCenter.classList.add('ov-home-hl');
    } catch (_) { }
    if (_ovHomeHlT) clearTimeout(_ovHomeHlT);
    _ovHomeHlT = setTimeout(function () { _ovHomeHlT = 0; try { btnCenter.classList.remove('ov-home-hl'); } catch (_) { } }, _ROT_FLASH_MS);
  }

  // ═══ 左右贴边全高翻页钮（翻页唯一控件；nav 缺席/单张 → 隐藏，显隐判据归 _ovNavSync）═══
  function _ovNavBtn(side) {
    var d = document.createElement('div');
    d.style.cssText = 'display:none; position:absolute; top:0; bottom:0; width:48px; z-index:100000; ' +
      (side === 'left' ? 'left:0;' : 'right:0;') +
      ' flex-direction:column; align-items:center; justify-content:center; gap:10px; cursor:pointer; user-select:none; ' +
      'background:rgba(255,255,255,0.04);';
    d.title = window._i(side === 'left' ? 'shell.overlay.prevImage' : 'shell.overlay.nextImage', side === 'left' ? '上一张' : '下一张');
    var ic = null;
    try { if (window.qqqIcons && window.qqqIcons.el) ic = window.qqqIcons.el(side === 'left' ? 'chevron-left' : 'chevron-right'); } catch (_) { }
    if (ic) { ic.style.cssText = 'font-size:24px; color:#fff; pointer-events:none;'; }
    else {
      ic = document.createElement('span');
      ic.textContent = side === 'left' ? '\u2039' : '\u203A';
      ic.style.cssText = 'font-size:30px; color:#fff; line-height:1; pointer-events:none;';
    }
    d.appendChild(ic);
    // ★ 键帽 = q/w（左 q 右 w；百分百复用播放器键帽 class .ovmb-kcap——样式表由 media-engine 注入本窗口）
    var _kc = document.createElement('span');
    _kc.className = 'ovmb-kcap';
    _kc.textContent = side === 'left' ? 'Q' : 'W';
    d.appendChild(_kc);
    d.addEventListener('mouseenter', function () { d.style.background = 'rgba(255,255,255,0.12)'; });
    d.addEventListener('mouseleave', function () { d.style.background = 'rgba(255,255,255,0.04)'; });
    d.addEventListener('click', function (ev) {
      ev.stopPropagation();
      _ovNavStep(side === 'left' ? -1 : 1);
    });
    return d;
  }
  _ovNavLeft = _ovNavBtn('left');
  _ovNavRight = _ovNavBtn('right');
  overlay.appendChild(_ovNavLeft);
  overlay.appendChild(_ovNavRight);
  // 翻到上/下一张（环状）；渲染复用同一条图片直显机（_ovShowImage）
  // ★ 死条目跳过（2026-10-05）：文件被外部删除/移动/损坏 → 标死并顺方向续跳，绝不空转/卡死
  function _ovNavSeek(dir, fromIdx) {
    var list = _ovNav.list, n = list.length;
    for (var i = 1; i <= n - 1; i++) {
      var idx = ((fromIdx + dir * i) % n + n) % n;
      if (!list[idx].dead && list[idx].src) return idx;
    }
    return -1;
  }
  function _ovNavShow(idx) {
    _ovNav.index = idx;
    var it = _ovNav.list[idx] || {};
    _ovShowImage(String(it.src), it.localPath || null, false);
    _ovRotDeg = it.rot || 0;   // ★ 恢复该图旋转（逐张独立记忆；onload 按当前状态显示）
  }
  function _ovNavStep(dir) {
    if (!_ovNav || !_ovNav.list || _ovNav.list.length < 2) return;
    _ovNav.dir = dir;
    var idx = _ovNavSeek(dir, _ovNav.index);
    if (idx < 0) { _ovQoast(window._i('shell.overlay.noMoreImages', '没有更多可显示的图片了'), 'info'); return; }
    _ovNavShow(idx);
  }
  // 图片不可读（加载失败/转码失败/文件已删）→ 序列在场则标死续跳；全死返回 false（交回既有失败收场）
  function _ovNavFail() {
    if (!_ovNav || !_ovNav.list || _ovNav.list.length < 2) return false;
    var cur = _ovNav.list[_ovNav.index];
    if (cur) cur.dead = true;
    _ovNavSkips++;
    var dir = _ovNav.dir || 1;
    var idx = _ovNavSeek(dir, _ovNav.index);
    if (idx >= 0) { _ovNavShow(idx); return true; }
    return false;
  }
  // 翻页钮显隐（唯一判据：序列可用且层可见）
  function _ovNavSync() {
    var vis = !!(_ovNav && _ovNav.list && _ovNav.list.length > 1 && overlay.style.display !== 'none');
    var d = vis ? 'flex' : 'none';
    if (_ovNavLeft && _ovNavLeft.style.display !== d) _ovNavLeft.style.display = d;
    if (_ovNavRight && _ovNavRight.style.display !== d) _ovNavRight.style.display = d;
  }
  // ══════════════════════════════════════════════════════════════════════════════
  // ★ 顶部去向行（图片预览专属，2026-12-13 用户定案）
  //   一行三簇绝对居中：[文件名槽][AI 三点：左/中/右][Roam]。悬空——无背景墙、无边框，
  //   只在顶部叠一层渐变薄雾（pointer-events:none）保证白字在亮图上也读得清。
  //   ① 文件名槽几何宽度恒定（min(38vw,520px)，窄窗口才收缩）→ 名字长短、翼开翼关都不掰动按钮；
  //      文字右对齐：尾名（含扩展名）恒贴 AI 簇，视线不用横移；溢出取首尾
  //      （头 ≥4 字符 + … + 尾 ≥12 字符且必含扩展名），实测宽度二分——禁按字符数估（中英同字符数宽度差一倍）。
  //   ② AI 三点 = 三个面板目的地（0 左 / 1 中 / 2 右），点哪个喂哪个；投递只走 __qqq_aiFeedFile 唯一入口。
  //      左右翼关着 → 该点低亮（仍可点）：点了先掀翼（__qqqWingEnsure 唯一机器）、450ms 后再投
  //      （宽度展开后面板内光标位/滚动位才算得准）。
  //      金色面板（= 上一个拿到焦点的面板）所在那一点转金——与楼层收藏跳转同一裁决（__qqqGoldenTarget）。
  //   ③ Roam：先关层再定位（顺序反了层会压住 Roam）。
  //   ★ 内存图（无本地文件）/ 表格 / 代码块 → 整行不出现（既没文件名，也禁留死钮）。
  // ══════════════════════════════════════════════════════════════════════════════
  var _OV_TOP_FONT = '-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Microsoft YaHei",sans-serif';
  // Roam 门面用美术字（衬线斜体 + 收笔底线）：与全套几何线画图标区分——它不是「一个动作图标」，
  //   而是一个去处名字（Wordmark 观感）。Georgia 是 Win/mac 双端恒有字体（禁引外部字体）。
  var _OV_WORDMARK_FONT = 'Georgia,"Times New Roman","Palatino Linotype","Songti SC",serif';
  var _ovNamePath = null;    // 展示名来源：psd/tif 转码时保持原始文件（产物是临时 png，不拿来当文件名）
  var _ovTopRow = null, _ovTopScrim = null, _ovTopNameBox = null, _ovTopName = null, _ovTopRoamBtn = null;
  var _ovTopAiBtns = [];     // [{ el, icon, t, dim }]  t = 0 / 1 / 2
  var _ovTopFitT = 0, _ovNameCtx = null;

  function _ovBaseName(p) {
    var s = String(p || '').replace(/\\/g, '/');
    var i = s.lastIndexOf('/');
    var n = i >= 0 ? s.slice(i + 1) : s;
    return n || String(p || '');
  }
  // 实宽测量（canvas measureText）：字体必须与样式同源，否则量出来的不是屏幕上那行字
  function _ovNameW(s) {
    if (!_ovNameCtx) {
      try {
        var cv = document.createElement('canvas');
        _ovNameCtx = cv.getContext('2d');
      } catch (_) { _ovNameCtx = null; }
      if (_ovNameCtx) _ovNameCtx.font = '13px ' + _OV_TOP_FONT;
    }
    if (!_ovNameCtx) return String(s).length * 7;   // 极端环境兜底（无 canvas）：宁可多截
    return _ovNameCtx.measureText(s).width;
  }
  // 首尾取：头 ≥4 字符 + …（U+2026，一个字符，不是三个点）+ 尾（≥12 字符且必含扩展名）；
  //   尾段先逐档收缩（找不到位置就缩尾），极端窄再退到「…+尾」；全放不下则只给一个省略号。
  function _ovNameFit(full, avail) {
    if (!full) return '';
    if (_ovNameW(full) <= avail) return full;    // 没溢出 = 单段原样（不出现两端被拉开的怪相）
    var ell = '\u2026';
    var m = /\.([A-Za-z0-9]{1,10})$/.exec(full);
    var extLen = m ? m[0].length : 0;
    var tailMax = Math.min(full.length - 1, Math.max(12, extLen));
    var tailMin = Math.min(tailMax, Math.max(8, Math.min(extLen || 8, full.length - 1)));
    for (var t = tailMax; t >= tailMin; t--) {
      var tail = full.slice(full.length - t);
      var rest = avail - _ovNameW(ell + tail);
      if (rest <= 0) continue;
      var lo = 0, hi = full.length - t;
      while (lo < hi) {
        var mid = Math.ceil((lo + hi) / 2);
        if (_ovNameW(full.slice(0, mid)) <= rest) lo = mid; else hi = mid - 1;
      }
      if (lo >= 4) return full.slice(0, lo) + ell + tail;
    }
    for (var k = tailMax; k >= 1; k--) {
      var s = ell + full.slice(full.length - k);
      if (_ovNameW(s) <= avail) return s;
    }
    return ell;
  }
  function _ovTopFitName() {
    if (!_ovTopName || !_ovTopNameBox) return;
    var p = _ovNamePath || _ovLocalPath;
    if (!p) { if (_ovTopName.textContent) _ovTopName.textContent = ''; return; }
    var txt = _ovNameFit(_ovBaseName(p), Math.max(28, _ovTopNameBox.clientWidth - 6));
    if (_ovTopName.textContent !== txt) _ovTopName.textContent = txt;
  }
  // 金色面板裁决：唯一源头在 floor-favs（翼板关着 → 中面板兜底），此处不另推一份
  function _ovGoldenPanel() {
    if (typeof window.__qqqGoldenTarget === 'function') { try { return window.__qqqGoldenTarget(); } catch (_) { } }
    var t = (typeof window.__qqq_aiTarget === 'number') ? window.__qqq_aiTarget : 1;
    return (t === 0 || t === 2) ? t : 1;
  }
  function _ovWingOpen(panelId) {
    if (typeof window.__qqqWingState === 'function') { try { return !!window.__qqqWingState(panelId); } catch (_) { } }
    var dot = document.getElementById(panelId === 0 ? 'qqq-bulb-1' : 'qqq-bulb-2');
    return !!(dot && dot.classList.contains('on'));
  }
  // 三点状态（唯一绘制入口）：已关翼板的箭头压暗（低亮可点），金色面板那一点转金
  function _ovTopPaint() {
    var gold = _ovGoldenPanel();
    for (var i = 0; i < _ovTopAiBtns.length; i++) {
      var it = _ovTopAiBtns[i];
      var dim = ((it.t === 0 || it.t === 2) && !_ovWingOpen(it.t));
      it.dim = dim;
      var op = dim ? '0.45' : '1';
      if (it.el.style.opacity !== op) it.el.style.opacity = op;
      if (it.icon) {
        var isGold = (!dim && it.t === gold);
        if (it.gold !== isGold) {   // 只在状态真变时写样式（禁每轮重复写）
          it.gold = isGold;
          it.icon.style.color = isGold ? '#e9c987' : '#ffffff';
        }
      }
    }
  }
  // 显隐唯一入口：图片模式 + 有本地文件才出现（层关着 / 表格代码块 / 内存图 → 整行消失）
  function _ovTopSync() {
    if (!_ovTopRow) return;
    var p = (_ovNamePath || _ovLocalPath);
    var show = !!(p && overlay.style.display !== 'none' && !_ovTablePanMode);
    var d = show ? 'flex' : 'none';
    if (_ovTopRow.style.display !== d) _ovTopRow.style.display = d;
    if (_ovTopScrim) {
      var sd = show ? 'block' : 'none';
      if (_ovTopScrim.style.display !== sd) _ovTopScrim.style.display = sd;
    }
    if (!show) return;
    _ovTopFitName();
    _ovTopPaint();
  }
  function _ovTopFitSoon() {
    if (_ovTopFitT) return;
    _ovTopFitT = setTimeout(function () {
      _ovTopFitT = 0;
      if (_ovTopRow && _ovTopRow.style.display !== 'none') _ovTopFitName();
    }, 120);
  }
  // 点击回执（AI 三点专用）：点了就必须有回应。
  //   ★ 2026-12-14 用户定案：金色 / 很大 / 居中 / 「绘制切换」——勾出现的那一秒里，面板位图标收掉，
  //     原位换画一枚大金勾（不是缩小挪到右下角、也不是叠在图标上）；1.0s 到点原样切回。
  //     全程无过渡动画（禁 scale/fade 入场）：这是「换一张画」，不是「弹一下」——
  //     点了立刻看得见，看得见就知道点中了。
  //   同一个节点复用（禁每点一次造一个 DOM）；连点 = 重置计时（不会堆 DOM、不会越点越久）。
  function _ovTick(btn) {
    if (!btn) return;
    var t = btn._ovTick;
    if (!t) {
      t = document.createElement('span');
      //   z-index:3 —— 必须压在 CooldownGuard 的白色高光蒙版（无 z-index，且按 DOM 序追加在本节点之后）
      //   与红点（z-index:2）之上，否则点下去那一瞬勾会被蒙版洗白。
      t.style.cssText = 'position:absolute; left:0; top:0; right:0; bottom:0; display:flex; z-index:3; ' +
        'align-items:center; justify-content:center; pointer-events:none; opacity:0;';
      var ic = null;
      try {
        if (window.qqqIcons && window.qqqIcons.el) {
          ic = window.qqqIcons.el('check', 'font-size:26px; color:#ffd301; ' +
            'filter:drop-shadow(0 1px 3px rgba(0,0,0,0.95));');
        }
      } catch (_) { ic = null; }
      if (!ic) {   // 图标系统缺席：退到字符（绝不空勾）
        ic = document.createElement('span');
        ic.textContent = '\u2713';
        ic.style.cssText = 'font-size:26px; line-height:1; font-weight:700; color:#ffd301;';
      }
      t.appendChild(ic);
      btn.appendChild(t);
      btn._ovTick = t;
    }
    if (btn._ovTickT) { clearTimeout(btn._ovTickT); btn._ovTickT = 0; }
    t.style.opacity = '1';                                   // 直接上画（无过渡）
    if (btn._ovIcon) btn._ovIcon.style.opacity = '0';         // 绘制切换：图标让位给勾
    btn._ovTickT = setTimeout(function () {                   // 整整 1s
      btn._ovTickT = 0;
      t.style.opacity = '0';                                 // 到点切回（同样无过渡）
      if (btn._ovIcon) btn._ovIcon.style.opacity = '';
    }, 1000);
  }
  // 同一台机器的键盘入口：按面板位（0/1/2）找回那颗钮再打勾（a / Shift+A / Alt+A 与鼠标同一回执）
  function _ovTickPanel(target) {
    for (var i = 0; i < _ovTopAiBtns.length; i++) {
      if (_ovTopAiBtns[i].t === target) { _ovTick(_ovTopAiBtns[i].el); return; }
    }
  }
  // 悬空按钮基座：div 而非 <button>（同 tbBtn 口径：禁焦点窃取，否则层内 Ctrl+C / q,w 翻页全废）
  //   opts.text  = 文字门面（美术字；Roam 钮不画图标，直接排字）
  //   opts.width = 盒宽 px（不给 = 36 图标口径；文字门面要按字宽给）
  //   opts.tick  = 点击回执勾（真投出去才打勾——禁假 ✓）
  //   静止态无底无框（悬空 = 只在图片上叠字）；hover 才亮出「点击区」边框 + 极淡底。
  //   于是「绘制小 / 命中大」的对比保留（绘制大了干扰看图），命中区却能看见（点了知道点在哪）。
  //   ★ 直角（2026-12-13 用户定案）：命中区与 hover 边框一律直角（radius 0）——圆角 8px 太「软件感」，
  //     压在图片上像一块块糖果；直角只留边，视觉重量最低，且与整套图标画框的直线语汇同源。
  function _ovTopBtn(icon, title, onFire, opts) {
    opts = opts || {};
    var b = document.createElement('div');
    b.tabIndex = -1;
    // ★ 点击防抖 + 回执（2026-12-14 用户定案）：顶行四颗钮与底部工具条那排 <button> 走同一台机器——
    //   CooldownGuard（core/cooldown-guard.js）零配置覆盖 button / [onclick] / [role="button"]：
    //   800ms 冷却 + 白色高光蒙版淡出 + 钮内左下角 4×4 红点；冷却期内的重复点击在捕获阶段被吞掉
    //   （点不动 = 防抖本体）。这里只补一个 role="button" 接入，禁另写第二套防抖/红点（会分叉成两种手感）。
    //   ★ 仍用 div 而非 <button>：<button> 鼠标点一下会抢焦点 → 层内 Ctrl+C 与 q/w 翻页全废
    //     （同 tbBtn 的 tabIndex=-1 口径，但 div 才真正不接焦点）。
    b.setAttribute('role', 'button');
    b.title = title || '';
    b.style.cssText = 'position:relative; flex:none; box-sizing:border-box; width:' + (opts.width || 36) + 'px; ' +
      'height:36px; border-radius:0; display:flex; align-items:center; justify-content:center; ' +
      'cursor:pointer; background:transparent; border:1px solid transparent; box-shadow:none; pointer-events:auto; ' +
      'transition:background 0.12s ease, border-color 0.12s ease, box-shadow 0.12s ease, opacity 0.12s ease;';
    var ic = null;
    if (opts.text) {
      ic = document.createElement('span');
      ic.textContent = opts.text;
      ic.style.cssText = 'display:block; white-space:nowrap; pointer-events:none; user-select:none; ' +
        'font-family:' + _OV_WORDMARK_FONT + '; font-style:italic; font-weight:700; font-size:15px; ' +
        'line-height:1; letter-spacing:0.01em; color:rgba(255,255,255,0.96); padding-bottom:2px; ' +
        'text-shadow:0 1px 2px rgba(0,0,0,0.9); ' +
        // 美术字收笔：一道向右淡出的细底线（纯 CSS 渐变；禁为此另画第二套图标）
        'background-image:linear-gradient(90deg, rgba(255,255,255,0.85) 0%, rgba(255,255,255,0.5) 52%, ' +
        'rgba(255,255,255,0) 100%); background-repeat:no-repeat; background-position:0 100%; ' +
        'background-size:100% 1px;';
    } else {
      try {
        if (window.qqqIcons && window.qqqIcons.el) {
          ic = window.qqqIcons.el(icon, 'font-size:19px; color:#ffffff; pointer-events:none; ' +
            'filter:drop-shadow(0 1px 2px rgba(0,0,0,0.9));');
        }
      } catch (_) { ic = null; }
      if (!ic) {   // 图标系统缺席：退到字符（绝不空钮）
        ic = document.createElement('span');
        ic.textContent = '?';
        ic.style.cssText = 'font-size:12px; color:#fff; pointer-events:none;';
      }
    }
    b.appendChild(ic);
    //   「边缘光环」也是直角（盒无圆角 → box-shadow 光环天然是方环）：只加外扩薄光，不加内发光
    var _hover = function (on) {
      b.style.background = on ? 'rgba(255,255,255,0.10)' : 'transparent';
      b.style.borderColor = on ? 'rgba(255,255,255,0.45)' : 'transparent';
      b.style.boxShadow = on ? '0 0 10px rgba(255,255,255,0.24)' : 'none';
    };
    b.addEventListener('mouseenter', function () { _hover(true); });
    b.addEventListener('mouseleave', function () { _hover(false); });
    b.addEventListener('mousedown', function (e) {
      e.preventDefault(); e.stopPropagation();   // 不许起手拖画布、不许触发选区高亮清理
      b.style.background = 'rgba(255,255,255,0.20)';
      b.style.borderColor = 'rgba(255,255,255,0.75)';
      b.style.boxShadow = '0 0 12px rgba(255,255,255,0.38)';
    });
    b.addEventListener('mouseup', function (e) { e.stopPropagation(); _hover(true); });
    b.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var acked = false;
      // 回执勾只在「真投出去」那一刻打（投递失败已经弹了错误条，这里禁再补一个假 ✓）
      var ack = function (ok) {
        if (acked || ok === false || !opts.tick) return;
        acked = true;
        _ovTick(b);
      };
      try { onFire(ack); } catch (err) { _ovQoast(String((err && err.message) || err), 'error'); }
    });
    b._ovIcon = ic;
    return b;
  }
  // 投递音效（2026-12-14 迁走）：此前在本文件播 yz:a2.mp3。现统一由「喂给 AI」唯一入口
  //   ai-viewport.js `_feedToAiPanel` 在真投进面板那一刻出货——编辑器右键 / A4 差异窗 op 菜单 /
  //   Roam a 键 / 本层三点 全走那一处，声与「点了但没投进去」也不再错配（禁在此另播第二声：
  //   会与入口撞成双响，且投递失败时会变成一声假响）。
  // 喂给指定面板（0 左 / 1 中 / 2 右）：投递唯一入口 = window.__qqq_aiFeedFile
  //   onDone(ok) = 投递回执（真投出去才 ok=true）——点击勾与「喂进哪个面板」同一时刻，禁提前报成功
  function _ovFeedPanel(target, onDone) {
    var _fin = function (ok) { if (typeof onDone === 'function') { try { onDone(ok); } catch (_) { } } };
    var p = _ovNamePath || _ovLocalPath;
    if (!p) { _ovQoast(window._i('shell.overlay.noLocalPath', '该图片无本地路径'), 'info'); _fin(false); return; }
    var _go = function () {
      if (typeof window.__qqq_aiFeedFile !== 'function') {
        _ovQoast(window._i('shell.overlay.feedUnavailable', 'AI 面板暂不可用，无法附加'), 'error');
        _fin(false);
        return;
      }
      try { window.__qqq_aiFeedFile(p, false, null, target, 'ovl'); _fin(true); }   // 投递音由入口自播
      catch (_) {
        _ovQoast(window._i('shell.overlay.feedUnavailable', 'AI 面板暂不可用，无法附加'), 'error');
        _fin(false);
      }
    };
    // 翼板关着 → 先掰开再投（宽度展开后面板内光标位才算得准）
    if ((target === 0 || target === 2) && !_ovWingOpen(target)) {
      try { if (typeof window.__qqqWingEnsure === 'function') window.__qqqWingEnsure(target); } catch (_) { }
      setTimeout(_go, 450);
      return;
    }
    _go();
  }
  function _ovRevealInRoam() {
    var p = _ovNamePath || _ovLocalPath;
    if (!p) { _ovQoast(window._i('shell.overlay.roamNoFile', '该图片无本地文件，无法在 Roam 定位')); return; }
    try { close(); } catch (_) { }          // 先关层（顺序反了层会压住 Roam）
    // ★ 音效（2026-12-14 用户定案）：与「喂给 AI」同一声——Roam 语义 enter → yz:a2.mp3，
    //   走唯一音频入口 window.__qqqSfx（内含 300ms 去重，与 Roam 键声共用一张表 → 绝不双响）。
    //   只在「定位命令真发出去」那一刻响：路径已失效 / fs 不可用 → 只弹错误条，禁假响（同投递勾口径）。
    try {
      _roamRevealText(p, '', function (ok) {
        if (!ok) return;
        try { if (typeof window.__qqqSfx === 'function') window.__qqqSfx('enter'); } catch (_) { }
      });
    } catch (_) { }
  }
  (function _ovBuildTopRow() {
    // 顶部薄雾：只保白字可读，不挡任何点击（真正的「不设背景墙」）
    _ovTopScrim = document.createElement('div');
    _ovTopScrim.style.cssText = 'display:none; position:absolute; top:0; left:0; right:0; height:88px; z-index:100001; ' +
      'pointer-events:none; background:linear-gradient(180deg, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0) 100%);';
    overlay.appendChild(_ovTopScrim);

    _ovTopRow = document.createElement('div');
    _ovTopRow.id = 'qqq-ai-overlay-top';
    _ovTopRow.style.cssText = 'display:none; position:absolute; top:12px; left:50%; transform:translateX(-50%); ' +
      'height:40px; max-width:calc(100% - 128px); z-index:100002; align-items:center; justify-content:center; ' +
      'gap:10px; pointer-events:none;';

    // ① 文件名槽：百分百透明（只指示占位）；宽度恒定 + 文字右对齐（尾名恒贴 AI 簇）
    _ovTopNameBox = document.createElement('div');
    _ovTopNameBox.style.cssText = 'flex:0 1 auto; min-width:0; width:min(38vw,520px); height:100%; ' +
      'display:flex; align-items:center; justify-content:flex-end; overflow:hidden; pointer-events:none;';
    _ovTopName = document.createElement('span');
    _ovTopName.style.cssText = 'display:block; white-space:nowrap; font-size:13px; line-height:1; ' +
      'font-family:' + _OV_TOP_FONT + '; color:rgba(255,255,255,0.92); text-shadow:0 1px 2px rgba(0,0,0,0.9); ' +
      'pointer-events:none; user-select:none;';
    _ovTopNameBox.appendChild(_ovTopName);
    _ovTopRow.appendChild(_ovTopNameBox);

    // ② AI 三点（左/中/右）——同一面板位图形族，只换内块位置
    var aiWrap = document.createElement('div');
    aiWrap.style.cssText = 'display:flex; align-items:center; gap:2px; flex:none;';
    var _mk = function (icon, title, t) {
      // tick：投递回执勾（右下角，约 2s 消失）——点了没勾 = 用户根本不知道点没点上
      var b = _ovTopBtn(icon, title, function (ack) { _ovFeedPanel(t, ack); }, { tick: true });
      aiWrap.appendChild(b);
      _ovTopAiBtns.push({ el: b, icon: b._ovIcon, t: t, dim: false });
    };
    _mk('panel-l', window._i('shell.overlay.feedLeft', '把这张图附加到左面板（Shift+A）'), 0);
    _mk('panel-c', window._i('shell.overlay.feedCenter', '把这张图附加到中面板（A）'), 1);
    _mk('panel-r', window._i('shell.overlay.feedRight', '把这张图附加到右面板（Alt+A）'), 2);
    _ovTopRow.appendChild(aiWrap);

    // ③ Roam 定位（先关层再定位）——门面是美术字「Roam」（这颗钮只有一个去处，画文件夹反而多一层解码）
    _ovTopRoamBtn = _ovTopBtn(null,
      window._i('shell.overlay.revealInRoam', '在 Roam 中定位这个文件（并关闭预览）'),
      function () { _ovRevealInRoam(); }, { text: 'Roam', width: 56 });
    _ovTopRow.appendChild(_ovTopRoamBtn);

    // 金色面板真值（__qqq_aiTarget）由面板焦点当场改写、无广播——鼠标一进顶行就重绘一次，
    // 保证「哪一点转金」总是入场时刻的真值（禁靠定时轮询）
    _ovTopRow.addEventListener('mouseenter', function () { _ovTopPaint(); });

    overlay.appendChild(_ovTopRow);
  })();
  // 宽度变了（窗口/翼开关/切语言）→ 重算首尾（防旧串残留）；翼状态另外刷新三点亮暗
  window.addEventListener('resize', _ovTopFitSoon);
  document.addEventListener('qqq-wing-state', function () { _ovTopSync(); _ovTopFitSoon(); });

  // ★ 挂到 #qqq-main + inset:0 → 悬浮城 = 菜单行 + 中区（含中AI面板）+ 状态栏；
  //    左右翼是 #qqq-main 的兄弟节点（shell-wings _applyWings 通过 main 的 left/right 让位）
  //    → 天然不覆盖翼板，100% 等同历史悬浮城区域
  var _mainEl = document.getElementById('qqq-main');
  (_mainEl || document.body).appendChild(overlay);

  // ═══ ★ 焦点接管 + 层状态广播（2026-10-05；2026-11-03 暴露例外）════
  // 打开即抢焦点：键盘事件从来源 iframe（Roam/AI 面板）回到本层——来源快捷键不再被误触；
  // 同时向全部 iframe 广播层状态（iframe 侧据此屏蔽自身快捷键，q/w 反向转发回本层翻页）；
  // 关闭即归还焦点给来源元素（回到 Roam 后一切键照旧）。
  // ★ 暴露例外：本层覆盖域恒 = #qqq-main（inset:0），左右翼是它的兄弟节点 → 翼板 AI 面板在层打开期间
  //   仍完整可见可交互。来源若是暴露面板（不在覆盖域内）→ 不抢焦点、不发盾：面板 1/2 滚动 + q/w 跳楼照旧可接
  //   （「开层 + 暴露焦点面板」是合法态）。盾按几何分派：只有被层遮住的 iframe 才屏蔽自身快捷键。
  var _ovFocusReturn = null;
  function _ovFrameOf(win) {
    if (!win) return null;
    var _fs = document.querySelectorAll('iframe');
    for (var _fi = 0; _fi < _fs.length; _fi++) { try { if (_fs[_fi].contentWindow === win) return _fs[_fi]; } catch (_) { } }
    return null;
  }
  // 覆盖判定（唯一谓词）：iframe 在 #qqq-main 内 = 被层遮住；翼板 iframe 不在 = 暴露
  function _ovFrameCovered(fr) {
    if (!fr || !_mainEl) return true;   // 非 iframe 来源（主窗口自身，如 help 菜单二维码）/ 主区域缺失 → 按被遮处理（旧行为）
    return _mainEl.contains(fr);
  }
  function _ovBroadcastState(open) {
    try {
      var _fr = document.querySelectorAll('iframe');
      for (var _fi = 0; _fi < _fr.length; _fi++) {
        try {
          if (_fr[_fi].contentWindow) {
            _fr[_fi].contentWindow.postMessage({ type: 'qqqide-overlay-state', open: !!open, shield: open ? _ovFrameCovered(_fr[_fi]) : false }, '*');
          }
        } catch (_) { }
      }
    } catch (_) { }
  }
  function _ovClaimFocus(srcWin) {
    if (_ovFrameCovered(_ovFrameOf(srcWin))) {
      if (_ovFocusReturn === null) {
        var _ae = document.activeElement;
        _ovFocusReturn = (_ae && _ae !== document.body && _ae !== document.documentElement && typeof _ae.focus === 'function') ? _ae : false;
      }
      try { overlay.focus({ preventScroll: true }); } catch (_) { }
    } else {
      _ovFocusReturn = false;   // 暴露来源：焦点留在面板（不抢就不还），关层零回填
    }
    _ovBroadcastState(true);
  }
  // 全局可见探针（shell.js x 键呈递机器等按需查询；关闭态恒 false）
  window.__qqqOvVisible = function () { return overlay.style.display !== 'none'; };

  function close() {
    // ★ 层关闭：广播解除来源 iframe 屏蔽 + 焦点归还原来源（详 _ovClaimFocus）
    _ovBroadcastState(false);
    try {
      var _ae = document.activeElement;
      var _inOv = _ae && overlay.contains(_ae);
      if (_ovFocusReturn && _ovFocusReturn !== false && _ovFocusReturn.isConnected &&
          typeof _ovFocusReturn.focus === 'function' && (_inOv || _ae === document.body || !_ae)) {
        _ovFocusReturn.focus();
      }
    } catch (_) { }
    _ovFocusReturn = null;
    _ovLocalPath = null;
    _ovNamePath = null;
    _ovNav = null;
    _ovNavSkips = 0;
    _ovSysFallback = false;
    _ovImgDispose();
    _ovTablePanMode = false;
    _ovPanDrag = null;
    _ovPanSwallowClick = false;
    try { _stopRepeat(); } catch (_) { }
    try { _ovRotHoldAbort(); } catch (_) { }
    try { _ovTxAbort(); } catch (_) { }
    try { _ovClearHighlights(); } catch (_) { }
    try { _ovRotHintHide(); } catch (_) { }
    _ovTip.style.display = 'none';
    overlay.style.display = 'none';
    dpad.style.display = 'none';
    contentEl.innerHTML = '';
    contentEl.style.overflow = '';
    zoomScale = 1.0;
    _dragX = 0; _dragY = 0;
    _ovRotDeg = 0;
    _ovZoomTouched = false;
    _ovNavSync();
    _ovTopSync();   // 层已关 → 顶行随之消失
  }


  overlay.addEventListener('click', function (e) {
    // ★ 拖拽平移后紧随的 click 吞掉（mouseup 落点漂移可能命中 overlay 背景 → 防误关层，2026-10-02）
    if (_ovPanSwallowClick) { _ovPanSwallowClick = false; return; }
    if (e.target === overlay) close();
  });

  // ★ Ctrl+C：表格/代码块模式让浏览器原生处理（不拦不 preventDefault — 否则会阻断浏览器维持选区，
  //    黄色高亮会消失）；图片模式 = mem（同一下 Ctrl+C 即「图片进内存」——详下方分支）。
  //    Escape 仍然手动处理
  document.addEventListener('keydown', function (e) {
    if (overlay.style.display === 'none') return;
    if (e.key === 'Escape') { close(); return; }
    var _et = e.target;
    if (_et && (_et.tagName === 'INPUT' || _et.tagName === 'TEXTAREA' || _et.isContentEditable)) return;
    // ★ Ctrl+C = mem（2026-12-23 用户定案）：悬浮层持焦点（= q/w 可翻页的同一态）且是图片模式才接管；
    //    表格/代码块（_ovTablePanMode）一律不拦 → 让路给浏览器原生文本复制（选区/高亮照旧）。
    //    与底部 mem 钮同一台机器（_ovMemCopy）；按住连发只成交一次（e.repeat 只吞不重做）。
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
      var _ekc = String(e.key || '').toLowerCase();
      if ((_ekc === 'c' || e.code === 'KeyC') && !_ovTablePanMode) {
        e.preventDefault();
        if (!e.repeat) _ovMemCopy();
        return;
      }
    }
    // ★ 喂面板快捷键 a / Shift+A / Alt+A = 中 / 左 / 右 面板（与顶行三颗钮同一台机器：手不离开键盘）
    //    只在顶行真在场（图片模式 + 有本地文件）时接管；表格/代码块/内存图按 a 一律不管
    //    （Ctrl+A 是原生全选，绝不得拦——故先排 ctrl/meta）
    if (!e.ctrlKey && !e.metaKey) {
      var _isA = (e.code === 'KeyA') || String(e.key || '').toLowerCase() === 'a';
      if (_isA && _ovTopRow && _ovTopRow.style.display !== 'none') {
        e.preventDefault();
        var _tgt = e.altKey ? 2 : (e.shiftKey ? 0 : 1);
        _ovFeedPanel(_tgt, function (ok) { if (ok) _ovTickPanel(_tgt); });   // 键鼠同一回执
        return;
      }
    }
    // ★ 翻页快捷键 q/w（与钮上键帽同源；层打开期间恒归本层——仅无修饰纯按；输入态让路）
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var _ek = (e.key || '').toLowerCase();
    if (_ek === 'q' || _ek === 'w') {
      e.preventDefault();
      _ovNavStep(_ek === 'q' ? -1 : 1);
    }
  });

  // ── 选中高亮全文匹配（CSS Highlight API）──
  overlay.addEventListener('mouseup', function (e) {
    if (overlay.style.display === 'none') return;
    if (e.target.closest('#qqq-ai-overlay-toolbar')) return;
    if (e.target.closest('button')) return;
    // ★ 保存当前选区 Range（供复制按钮恢复用）
    var sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && sel.toString().trim()) {
      _ovSavedRange = sel.getRangeAt(0).cloneRange();
    }
    setTimeout(function () {
      if (overlay.style.display === 'none') return;
      var sel2 = window.getSelection();
      var text = sel2 && sel2.toString().trim();
      if (text && text.length >= 1 && text !== _ovLastMatchText) {
        _ovApplyHighlights(text);
      } else if (!text) {
        _ovClearHighlights();
      }
    }, 80);
  });

  overlay.addEventListener('mousedown', function (e) {
    if (overlay.style.display === 'none') return;
    // 工具栏/D-pad 区域不触发高亮清除（否则点复制按钮会消掉选区）
    if (e.target.closest('#qqq-ai-overlay-toolbar')) return;
    if (e.target.closest('button')) return;
    setTimeout(function () {
      if (overlay.style.display === 'none') return;
      var sel = window.getSelection();
      var newText = sel && sel.toString().trim();
      if (!newText || newText !== _ovLastMatchText) {
        _ovClearHighlights();
      }
    }, 100);
  });

  // Mouse wheel zoom（统一图片和表格，滚轮=缩放）
  overlay.addEventListener('wheel', function (e) {
    if (overlay.style.display === 'none') return;
    e.preventDefault(); e.stopPropagation();
    if (e.deltaY < 0) { zoomScale = Math.min(_OV_ZOOM_MAX, zoomScale * 1.15); }
    else { zoomScale = Math.max(_OV_ZOOM_MIN, zoomScale * 0.87); }
    _ovZoomTouched = true;
    applyZoom();
  }, { passive: false, capture: true });

  // ── 十字方向键（Game Boy 风格，独立控件，移动画布）──
  var dpad = document.createElement('div');
  dpad.style.cssText =
    'display:none; position:absolute; right:14px; bottom:78px; z-index:100000; ' +
    'width:96px; height:96px; user-select:none;';
  var BS = 32; // button size
  function _crossBtn(sym, top, left) {
    var b = document.createElement('button');
    b.textContent = sym; b.setAttribute('data-no-cd', '');
    b.tabIndex = -1;  // ★ 防焦点窃取
    b.style.cssText = 'position:absolute; width:' + BS + 'px; height:' + BS + 'px; padding:0; font-size:16px; line-height:1; ' +
      'border:1px solid rgba(255,255,255,0.35); border-radius:4px; background:rgba(0,0,0,0.55); ' +
      'color:#ccc; display:flex; align-items:center; justify-content:center; outline:none;';
    b.style.top = top + 'px'; b.style.left = left + 'px';
    return b;
  }
  var btnUp = _crossBtn('\u25B2', 0, BS);
  var btnLeft = _crossBtn('\u25C0', BS, 0);
  var btnCenter = _crossBtn('\u2302', BS, BS);
  var btnRight = _crossBtn('\u25B6', BS, BS * 2);
  var btnDown = _crossBtn('\u25BC', BS * 2, BS);
  btnCenter.title = window._i('shell.overlay.resetPosition', '重置位置与角度');
  btnCenter.style.background = 'rgba(255,255,255,0.12)';
  btnCenter.style.borderColor = 'rgba(255,255,255,0.25)';
  var _initZoom = 1.0;
  function _nudge(dx, dy) {
    var step = 80;
    var s = zoomScale || 1;
    // 图片和表格统一用 _dragX/_dragY + translate，scrollLeft 在 transform scale 下无效
    _dragX -= dx * step / s;
    _dragY -= dy * step / s;
    applyZoom();
  }
  // ★ 房子中键 = 重置视图：位置归零 + 缩放归基准 + 旋转角还原原始（含记忆清零——重开/翻回不再带角度）
  function _resetView() {
    _dragX = 0; _dragY = 0;
    var w = contentEl.querySelector('.qqq-overlay-table-wrapper') || contentEl.querySelector('img');
    if (w) { zoomScale = _initZoom; }
    else { zoomScale = 1.0; }
    if (_ovRotDeg && !_ovTablePanMode) {
      _ovRotDeg = 0;
      _ovRotCommit();
      var _rimg = contentEl.querySelector('img');
      if (_rimg) _ovRefitImg(_rimg);   // 适配盒回未旋转档（90/270 宽高互换还原）
    }
    applyZoom();
  }
  // ── 按住连点：mousedown 启动定时器，mouseup/mouseleave 停止 ──
  var _repeatTimer = 0, _repeatDelay = 150, _repeatInterval = 50;
  function _startRepeat(dx, dy) {
    _nudge(dx, dy);
    _repeatTimer = setTimeout(function () {
      _repeatTimer = setInterval(function () { _nudge(dx, dy); }, _repeatInterval);
    }, _repeatDelay);
  }
  function _stopRepeat() {
    if (_repeatTimer) { clearTimeout(_repeatTimer); clearInterval(_repeatTimer); _repeatTimer = 0; }
  }
  function _bindDpadBtn(btn, dx, dy) {
    btn.addEventListener('mousedown', function (e) { e.preventDefault(); _startRepeat(dx, dy); });
    btn.addEventListener('mouseup', function (e) { e.preventDefault(); _stopRepeat(); });
    btn.addEventListener('mouseleave', function (e) { _stopRepeat(); });
  }
  _bindDpadBtn(btnUp, 0, -1);
  _bindDpadBtn(btnDown, 0, 1);
  _bindDpadBtn(btnLeft, -1, 0);
  _bindDpadBtn(btnRight, 1, 0);
  btnCenter.addEventListener('mousedown', function (e) { e.preventDefault(); _resetView(); });
  dpad.appendChild(btnUp); dpad.appendChild(btnLeft); dpad.appendChild(btnCenter);
  dpad.appendChild(btnRight); dpad.appendChild(btnDown);
  overlay.appendChild(dpad);

  // ── ★ 画布拖拽平移（2026-10-02）：表格/代码块模式——在渲染区（wrapper）之外的暗色区域
  //    按住拖拽即平移整个图层（与图片拖拽同款手感：mousedown 起手 + rAF 合帧 + transform translate）；
  //    渲染区内起手不参与（保持原生文本选择），D-pad 十字键保留不变。
  function _ovPanWrap() { return contentEl.querySelector('.qqq-overlay-table-wrapper'); }
  function _ovPanEnd(sawMouseUp) {
    var d = _ovPanDrag;
    if (!d) return;
    _ovPanDrag = null;
    if (d.raf) { cancelAnimationFrame(d.raf); d.raf = 0; }
    var w = _ovPanWrap();
    if (w) w.style.transition = 'transform 0.15s ease';
    if (sawMouseUp && d.moved) _ovPanSwallowClick = true;
  }
  contentEl.addEventListener('mousedown', function (ev) {
    if (overlay.style.display === 'none') return;
    if (!_ovTablePanMode || ev.button !== 0) return;
    var t = ev.target;
    if (t && t.closest && (t.closest('.qqq-overlay-table-wrapper') ||
        t.closest('#qqq-ai-overlay-toolbar') || t.closest('button'))) return;
    var w = _ovPanWrap();
    if (!w) return;
    _ovPanSwallowClick = false;
    _ovPanDrag = { sx: ev.clientX, sy: ev.clientY, raf: 0, pending: false, moved: false };
    w.style.transition = 'none';
    ev.preventDefault();   // 防起手拖出全片文本选择
  });
  window.addEventListener('mousemove', function (ev) {
    var d = _ovPanDrag;
    if (!d) return;
    // 拖拽中模式失效 / 按键已在窗口外松开（buttons 归零）→ 收尾
    if (!_ovTablePanMode || (typeof ev.buttons === 'number' && ev.buttons === 0)) { _ovPanEnd(false); return; }
    var dx = ev.clientX - d.sx, dy = ev.clientY - d.sy;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 3) return;   // 微抖不算拖拽（点击语义零变化）
    d.moved = true;
    var s = zoomScale || 1;
    _dragX += dx / s; _dragY += dy / s;
    d.sx = ev.clientX; d.sy = ev.clientY;
    if (!d.pending) {
      d.pending = true;
      d.raf = requestAnimationFrame(function () {
        var dd = _ovPanDrag;
        if (!dd) return;
        dd.pending = false; dd.raf = 0;
        var w2 = _ovPanWrap();
        if (w2) w2.style.transform = 'scale(' + zoomScale + ') translate(' + _dragX + 'px,' + _dragY + 'px)';
      });
    }
  });
  window.addEventListener('mouseup', function () { _ovPanEnd(true); });

  // ═══ 图片直显唯一渲染机（外部消息 / 翻页 / 转码产物回填 共用；防多套实现）═══
  function _ovImgDispose() {
    if (_ovImgCleanup) { try { _ovImgCleanup(); } catch (_) { } _ovImgCleanup = null; }
  }
  // ★ 解码失败 → 系统默认程序兜底（仅 open-image 消息 sysFallback=true 且无翻页序列时生效）
  function _ovSysFallbackFire(p) {
    if (!_ovSysFallback || _ovNav) return;
    _ovSysFallback = false;
    try { if (bridge && bridge.shell && bridge.shell.openPath && p) bridge.shell.openPath(p); } catch (_) { }
  }
  function _ovShowImage(src, localPath, isTx) {
    var _gen = ++_ovShowGen;   // 代际令牌：本次调用之外的旧回调一律作废
    // 强制清理上一轮残留（含上一张图的拖拽监听）
    _ovImgDispose();
    // ★ 路径缺省自解码（file:/// → 本地路径）：旋转记忆/文件按钮不依赖调用方传参（防漏传致记忆断链）
    _ovLocalPath = localPath || _localPathFromSrc(src) || null;
    if (!isTx) _ovNamePath = _ovLocalPath;   // 展示名以原始文件为准（转码产物是临时 png，不当文件名）
    _ovTablePanMode = false;
    _ovPanDrag = null;
    _stopRepeat();
    _ovTxAbort();
    overlay.style.display = 'none';
    contentEl.innerHTML = '';
    contentEl.style.overflow = '';
    zoomScale = 1.0;
    _dragX = 0; _dragY = 0;
    if (!isTx) _ovRotDeg = 0;     // 逐张旋转复位（转码产物回填 = 同图续显，旋转保持）
    if (!isTx) _ovRotHoldAbort(); // 换图 = 终止进行中的按住会话（防微调落到下一张）
    _initZoom = 1.0;              // 图片模式重置基准 = 100%（D-pad 中键「重置位置」同步受益）
    _ovZoomTouched = false;       // 每张图从 100% 起（翻页=重新适配，不带上一张的缩放）
    _ovZoomBadge();
    // ★ 先让 overlay 可见以取得正确容器尺寸，再加载图片（避免缓存图 onload 同步触发时容器尺寸为 0）
    overlay.style.display = 'block';
    contentEl.style.overflow = 'hidden';
    // ★ 直转码组：psd/tif/tiff = Chromium 永不解码 —— 不白试原生 img，直接进 ffmpeg 转码
    //   （其余图片失败兜底仍在 img.onerror 保留）
    var _imgTxEarlyExt = _ovTxExt(_ovLocalPath || '');
    if (!isTx && _ovLocalPath && (_imgTxEarlyExt === '.psd' || _imgTxEarlyExt === '.tif' || _imgTxEarlyExt === '.tiff')) {
      _ovTxRun(_ovLocalPath, 'image', function (newPath) {
        if (_gen !== _ovShowGen) return;                     // 已翻页/已重开：旧转码产物不回抢
        _ovShowImage(window.qqqFileUrl(newPath), newPath, true);   // 产物直载（isTx 防环）
      }, function () {
        if (_gen !== _ovShowGen) return;
        if (_ovNavFail()) return;                            // 翻页序列在场：标死续跳
        _ovSysFallbackFire(_ovLocalPath);                    // 显式请求了兜底 → 交系统默认程序
        _ovQoast(window._i('shell.overlay.loadFailed', '图片加载失败，无法预览'), 'error');
        try { close(); } catch (_) { }
      });
      dpad.style.display = 'block';
      copyBtn.style.display = 'none';
      memBtn.style.display = '';
      fileBtn.style.display = '';
      pathBtn.style.display = '';
      zoomOutBtn.style.display = '';
      zoomInBtn.style.display = '';
      rotLBtn.style.display = '';
      rotRBtn.style.display = '';
      _ovNavSync();
      _ovTopSync();   // 顶行（文件名 + 喂面板 + Roam）
      return;
    }
    // ── 边界适配：尝试 2x 放大，但绝不超出内容区可用空间 ──
    var img = new Image();
    img.onload = function () {
      if (_gen !== _ovShowGen) return;   // 旧图迟到：丢弃（快按翻页仅最后一张生效）
      var nw = img.naturalWidth, nh = img.naturalHeight;
      // 适配盒（旋转感知：90/270 宽高互换；可用空间 = 悬浮城扣除工具栏 64px + 内边距 32px×2；2x 上采样封顶）
      var _fit = _ovFitBox(nw, nh);
      var finalW = _fit.w, finalH = _fit.h;
      img.style.cssText =
        'width:' + finalW + 'px; height:' + finalH + 'px; ' +
        'object-fit:contain; box-shadow:0 4px 32px rgba(0,0,0,0.4); ' +
        'display:block; user-select:none; will-change:transform;';
      img._ovBaseScale = _fit.base;                  // 基础适配倍率（放大裁定基准 = 本值 × zoomScale）
      _ovApplyImgFilter(img);                        // 小图初始上采样同为「原始像素」显示
      contentEl.appendChild(img);
      contentEl.style.overflow = 'visible';
      if (_ovRotDeg) applyZoom();   // ★ 恢复旋转（同帧直设 → 首帧零动画；transition 由此武装）
      // ── 拖拽平移 ──
      var dragging = false, sx = 0, sy = 0, _raf = 0, _pending = false;
      function onMD(ev) {
        if (ev.button !== 0) return;
        dragging = true; sx = ev.clientX; sy = ev.clientY;
        img.style.transition = 'none';
        ev.preventDefault();
      }
      function onMM(ev) {
        if (!dragging) return;
        var s = zoomScale || 1;
        _dragX += (ev.clientX - sx) / s; _dragY += (ev.clientY - sy) / s;
        sx = ev.clientX; sy = ev.clientY;
        if (!_pending) {
          _pending = true;
          _raf = requestAnimationFrame(function () {
            _pending = false;
            img.style.transform = _ovImgTransform();
          });
        }
      }
      function onMU() {
        dragging = false;
        if (_raf) { cancelAnimationFrame(_raf); _raf = 0; _pending = false; }
        img.style.transition = '';
      }
      img.addEventListener('mousedown', onMD);
      window.addEventListener('mousemove', onMM);
      window.addEventListener('mouseup', onMU);
      // 监听清理器：下一张图 / 关闭时统一释放（经 _ovImgDispose）
      _ovImgCleanup = function () {
        window.removeEventListener('mousemove', onMM);
        window.removeEventListener('mouseup', onMU);
      };
      // ★ 跳过后落定：如实提示本轮跳过张数（计数归零）
      if (_ovNavSkips > 0) {
        var _skN = _ovNavSkips; _ovNavSkips = 0;
        _ovQoast(window._i('shell.overlay.skipMissing', '已跳过 {0} 张无法显示的图片', { 0: _skN }), 'info');
      }
    };
    // ★ 加载失败兜底：psd/tiff 等 Chromium 不解的图片 → ffmpeg 抽帧 png 再显；再无救才提示关闭
    img.onerror = function () {
      if (_gen !== _ovShowGen) return;   // 旧图迟到：丢弃
      var _ipath = _ovLocalPath || _localPathFromSrc(src);
      var _iext = _ovTxExt(_ipath || '');
      if (!isTx && _ipath && (_iext === '.psd' || _iext === '.tif' || _iext === '.tiff')) {
        _ovTxRun(_ipath, 'image', function (newPath) {
          if (_gen !== _ovShowGen) return;
          _ovShowImage(window.qqqFileUrl(newPath), newPath, true);   // 产物直载（isTx 防环）
        }, function () {
          if (_gen !== _ovShowGen) return;
          if (_ovNavFail()) return;                            // 翻页序列在场：标死续跳
          _ovSysFallbackFire(_ipath || _ovLocalPath);          // 显式请求了兜底 → 交系统默认程序
          _ovQoast(window._i('shell.overlay.loadFailed', '图片加载失败，无法预览'), 'error');
          try { close(); } catch (_) { }
        });
        return;
      }
      if (_ovNavFail()) return;                                // 翻页序列在场：标死续跳
      _ovSysFallbackFire(_ipath || _ovLocalPath);              // 显式请求了兜底 → 交系统默认程序
      _ovQoast(window._i('shell.overlay.loadFailed', '图片加载失败，无法预览'), 'error');
      try { close(); } catch (_) { }
    };
    img.src = src;
    dpad.style.display = 'block';
    // ★ 图片模式：三按钮（内存/文件/路径），复制按钮隐藏
    copyBtn.style.display = 'none';
    memBtn.style.display = '';
    fileBtn.style.display = '';
    pathBtn.style.display = '';
    zoomOutBtn.style.display = '';
    zoomInBtn.style.display = '';
    rotLBtn.style.display = '';
    rotRBtn.style.display = '';
    _ovNavSync();
    _ovTopSync();   // 顶行（文件名 + 喂面板 + Roam）
  }

  // Listen for messages from AI iframe
  window.addEventListener('message', function (e) {
    // ★ roam iframe 命令回执（2026-09-08）：命令已消费即停发。旧实现零确认——首次导航成功后
    //   仍每 300ms 重发满 25 次（7.5s），期间用户任何手动导航都被下一条重发拉回目标目录 = 硬控。
    //   独立 type 分支必须先于 qqqide-overlay 过滤（ack 消息走 roam 自身 type）
    if (e.data && e.data.type === 'qqq-roam-cmd-ack') {
      if (_roamCmdTimer && e.data.reqId && String(e.data.reqId) === String(_roamCmdToken)) {
        clearInterval(_roamCmdTimer);
        _roamCmdTimer = null;
      }
      return;
    }
    // ★ 来源 iframe 反向转发：层打开期间 q/w 落在 Roam/AI 面板 iframe 内 → 统一回到本层翻页
    if (e.data && e.data.type === 'qqqide-overlay-nav') {
      if (overlay.style.display === 'none') return;
      var _nd = Number(e.data.dir);
      if (_nd === 1 || _nd === -1) _ovNavStep(_nd);
      return;
    }
    // ★ 被遮 iframe 反向转发 Ctrl+C（2026-12-23）：层打开期间（= q/w 可翻页的同一态）图片模式 Ctrl+C 同样 = mem；
    //    表格/代码块不接管（原生复制照旧）
    if (e.data && e.data.type === 'qqqide-overlay-copy') {
      if (overlay.style.display === 'none' || _ovTablePanMode) return;
      _ovMemCopy();
      return;
    }
    if (!e.data || e.data.type !== 'qqqide-overlay') return;
    if (e.data.action === 'close') { close(); return; }

    // 跨窗口协调：广播自己的 overlay ID，其他窗口收到后自动关闭
    try {
      if (bridge && bridge.sync) {
        bridge.sync.broadcast('overlay-open', { id: _overlayId });
      }
    } catch (_) { }

    if (e.data.action === 'open-image') {
      // ★ 翻页上下文校验（nav={list:[{src,localPath}],index}）：坏项剔除并校正当前序号；
      //   不足两张 / 序号无效 → 无翻页钮（退化为普通单张预览）
      _ovNav = null;
      _ovNavSkips = 0;
      _ovSysFallback = !!e.data.sysFallback;
      var _nav = e.data.nav;
      if (_nav && Array.isArray(_nav.list) && _nav.list.length > 1) {
        var _nIdx = (typeof _nav.index === 'number' && _nav.index >= 0 && _nav.index < _nav.list.length) ? _nav.index : -1;
        if (_nIdx >= 0) {
          var _nList = [], _nCur = -1;
          for (var _ni = 0; _ni < _nav.list.length; _ni++) {
            var _it = _nav.list[_ni];
            var _itOk = !!(_it && typeof _it.src === 'string' && _it.src);
            if (_ni === _nIdx) _nCur = _itOk ? _nList.length : -1;
            if (_itOk) { var _ilp = _it.localPath || _localPathFromSrc(_it.src) || null; _nList.push({ src: _it.src, localPath: _ilp, rot: _ovRotGet(_ilp) }); }
          }
          if (_nCur >= 0 && _nList.length > 1) _ovNav = { list: _nList, index: _nCur, dir: 1 };
        }
      }
      _ovShowImage(e.data.src, e.data.localPath || null, false);
      _ovRotDeg = _ovNav ? (_ovNav.list[_ovNav.index].rot || 0) : _ovRotGet(_ovLocalPath);
      _ovClaimFocus(e.source);   // 抢焦点 + 广播层状态（被遮的 iframe 让路；暴露来源不动焦点）
    }

    if (e.data.action === 'open-table') {
      _ovLocalPath = null;
      _ovNamePath = null;
      _ovNav = null;   // 表格/代码块无翻页序列
      _ovSysFallback = false;
      // ★ 武装画布拖拽平移（渲染区外暗色区域按住拖拽 = 平移整个图层；D-pad 照常）
      _ovTablePanMode = true;
      _ovPanDrag = null;
      _ovPanSwallowClick = false;
      try {
        // 强制清理上一轮残留状态
        _stopRepeat();
        _ovTxAbort();
        overlay.style.display = 'none';
        contentEl.innerHTML = '';
        contentEl.style.overflow = 'hidden';
        zoomScale = 1.0;
        _dragX = 0; _dragY = 0;
        _ovRotDeg = 0;
        _ovZoomTouched = false;

        // ★ 先让 overlay 布局生效再测可用空间：display:none 时 clientWidth=0，
        //   旧代码回退 window.innerWidth = 全窗口宽（含左右翼）→ clipBox 按错误宽度
        //   创建 → fitZoom 偏大 → 自动放大两级后超出真实悬浮城边界（小分辨率+翼开必现）
        //   overlay 挂 #qqq-main → clientWidth 即悬浮城宽（菜单+中区含中AI+状态栏，不含左右翼）
        overlay.style.visibility = 'hidden';
        overlay.style.display = 'block';
        var _availW = Math.max(200, overlay.clientWidth - 64);
        var _availH = Math.max(150, overlay.clientHeight - 64 - 64);

        var clipBox = document.createElement('div');
        clipBox.style.cssText =
          'width:' + _availW + 'px; height:' + _availH + 'px; overflow:hidden; ' +
          'display:flex; align-items:center; justify-content:center;';

        var wrapper = document.createElement('div');
        wrapper.className = 'qqq-overlay-table-wrapper';
        var _overlayDark = window.qqqideTheme && window.qqqideTheme.isDark();
        wrapper.style.cssText =
          'background:' + (_overlayDark ? '#2a2a2a' : '#ede4cf') + '; color:var(--text-primary,#dcd8d0); ' +
          'border-radius:8px; padding:20px; user-select:text; ' +
          'box-shadow:0 4px 32px rgba(0,0,0,0.4); ' +
          'transform-origin:center center; ' +
          'transition:transform 0.15s ease; display:inline-block;';
        wrapper.innerHTML = e.data.html;

        var tables = wrapper.querySelectorAll('table');
        for (var ti = 0; ti < tables.length; ti++) {
          var tab = tables[ti];
          tab.style.borderCollapse = 'collapse';
          tab.style.fontSize = '13px';
          tab.style.tableLayout = 'auto';
          tab.style.width = 'auto';
        }
        var cells = wrapper.querySelectorAll('th,td');
        for (var ci = 0; ci < cells.length; ci++) {
          var c = cells[ci];
          c.style.border = '1px solid var(--border-color,#333)';
          if (!c.style.padding) c.style.padding = '4px 8px';
          if (!c.style.textAlign || c.style.textAlign === '') c.style.textAlign = 'left';
          if (!c.style.whiteSpace || c.style.whiteSpace === '') c.style.whiteSpace = 'nowrap';
        }
        var ths = wrapper.querySelectorAll('th');
        for (var hi = 0; hi < ths.length; hi++) {
          ths[hi].style.background = 'var(--card-bg,#1e1e1e)';
        }

        // ★ 表格块展开：原样保留 AI 面板渲染结果，不覆盖样式
        // pre/code 保持原 CSS class（如 .lang-xxx），不强制改写换行/断字

        clipBox.appendChild(wrapper);
        contentEl.appendChild(clipBox);

        // ★ 列宽上限（2026-12-10 用户定案，同 AI 面板 --md-col-cap 口径 = 30em）：
        //   1) 测量必须在单元格 nowrap 下做完（此时 offsetWidth = max-content = 该列真实需要宽），
        //      量到的值封顶 30em 后写进 colgroup；
        //   2) colgroup 定死后再把单元格放回 white-space:normal + overflow-wrap:break-word，
        //      于是超长内容只在本列内折行（无空格路径/URL 也断得开），整表自然宽 = min(可用宽, 列数 × 30em)；
        //   3) 固定布局 + width:auto 让整表恒收在可用宽内——「打开即 4 屏宽、再被缩成芝麻字」从此不再出现。
        //   两个循环都是零分支直线代码；不依赖任何外部状态（上限是局部常量）。
        var _OV_TABLE_COL_EM = 30;   // 单列上限（em）：30em ≈ 60 半角字符 / 30 汉字
        var tables2 = wrapper.querySelectorAll('table');
        for (var t2i = 0; t2i < tables2.length; t2i++) {
          var tb = tables2[t2i];
          var _colCapPx = _OV_TABLE_COL_EM * (parseFloat(tb.style.fontSize) || 13);
          var firstRow = tb.querySelector('tr');
          if (firstRow) {
            var colWidths = [];
            var rowCells = firstRow.children;
            for (var rci = 0; rci < rowCells.length; rci++) {
              colWidths.push(Math.min(Math.ceil(rowCells[rci].offsetWidth), _colCapPx));
            }
            tb.style.tableLayout = 'fixed';
            tb.style.width = 'auto';
            var colgroup = document.createElement('colgroup');
            for (var cwi = 0; cwi < colWidths.length; cwi++) {
              var col = document.createElement('col');
              col.style.width = colWidths[cwi] + 'px';
              colgroup.appendChild(col);
            }
            if (tb.firstChild) {
              tb.insertBefore(colgroup, tb.firstChild);
            } else {
              tb.appendChild(colgroup);
            }
            // 换行只在列宽定死之后打开（测量期必须 nowrap；作者显式写死的 pre 之类保持原样）
            for (var wci = 0; wci < cells.length; wci++) {
              var wc = cells[wci];
              if (!wc.style.whiteSpace || wc.style.whiteSpace === 'nowrap') {
                wc.style.whiteSpace = 'normal';
                wc.style.overflowWrap = 'break-word';
              }
            }
          }
        }

        var natW = wrapper.scrollWidth, natH = wrapper.scrollHeight;
        // fitZoom：宽度必须装得下（否则横向被裁 = 真丢失）；高度装不下时**不再缩字**——
        //   缩字 = 不可读，纵向溢出一律交给拖拽/十字键平移（_ovTablePanMode 已武装）。
        //   旧写法按「宽高都要装下」取 min，长表因此被缩到 3~8px（用户投诉的正是这个），故高度项取 max(1, hFit)。
        var _wFit = _availW / Math.max(1, natW);
        var _hFit = _availH / Math.max(1, natH);
        var fitZoom = Math.min(_wFit, Math.max(1, _hFit));
        // _initZoom: 重置按钮用 — 取 fitZoom 和 1.0 中较小者（至多原样，不放大）
        _initZoom = Math.min(1, fitZoom);
        // 初始缩放：放大两级（1.25²=1.5625），但绝不超出边界 fitZoom
        zoomScale = Math.min(_OV_ZOOM_MAX, _initZoom * 1.5625, fitZoom);
        applyZoom();
        // 比视口高时顶对齐（表头恒在视口内，余下靠纵向拖拽）；装得下则维持居中观感
        if (natH * zoomScale > _availH + 1) clipBox.style.alignItems = 'flex-start';

        overlay.style.visibility = '';
        _ovNavSync();
        _ovTopSync();   // 表格/代码块模式 → 顶行不出现（禁死钮）

        clipBox.addEventListener('wheel', function (we) {
          we.preventDefault(); we.stopPropagation();
          if (we.deltaY < 0) { zoomScale = Math.min(_OV_ZOOM_MAX, zoomScale * 1.15); }
          else { zoomScale = Math.max(_OV_ZOOM_MIN, zoomScale * 0.87); }
          _ovZoomTouched = true;
          applyZoom();
        }, { passive: false });

        dpad.style.display = 'block';
        // ★ 表格/代码块模式：复制按钮原样，三按钮隐藏
        copyBtn.style.display = '';
        memBtn.style.display = 'none';
        fileBtn.style.display = 'none';
        pathBtn.style.display = 'none';
        zoomOutBtn.style.display = '';
        zoomInBtn.style.display = '';
        rotLBtn.style.display = 'none';   // 旋转仅属图片模式
        rotRBtn.style.display = 'none';
        _ovClaimFocus(e.source);   // 抢焦点 + 广播层状态（被遮的 iframe 让路；暴露来源不动焦点）
      } catch (_) {
        // 出错时强制复位，避免 overlay 残留 invisible 阻挡 UI
        overlay.style.display = 'none';
        overlay.style.visibility = '';
        contentEl.innerHTML = '';
        dpad.style.display = 'none';
        _ovTablePanMode = false;
      }
    }


    // ★ AI 面板图片 hover「Roam」按钮：激活 roam tab + 聚焦 + 跳到目录选中文件
    if (e.data.action === 'reveal-in-roam') {
      if (typeof e.data.src === 'string' && /^file:\/\//i.test(e.data.src)) _roamRevealText(e.data.src, '');
      else _roamQoast(window._i('shell.overlay.roamNoFile', '该图片无本地文件，无法在 Roam 定位'));
      return;
    }
    // ★ 本地路径存在性探针（2026-09-07）：AI 面板权威渲染后批量确认，存在才允许显示为链接
    if (e.data.action === 'lpl-probe') {
      _lplHandleProbe(e);
      return;
    }
    // ★ AI 回复本地路径链接：带行号 → 编辑器直达该行；无行号 → Roam 定位目录/文件（2026-09-06）
    if (e.data.action === 'roam-reveal-path') {
      var _lplLine = parseInt(e.data.line, 10) || 0;
      if (_lplLine > 0) { _openPathAtLine(e.data.text || '', e.data.ctx || '', _lplLine); return; }
      _roamRevealText(e.data.text || '', e.data.ctx || '');
      return;
    }
  });

  // ═══ Roam 定位引擎（2026-09-06 泛化）：任意本地路径 → 激活 roam + 跳转/选中 ═══
  // 支持：盘符绝对 / 相对路径（依 AI 视口阵营逐根解析，主文件夹优先）/ 树图裸文件名（ctx 拼接）
  // 边界兜底：不存在/已删除 → 爬升最近存在祖先 + qoast，绝不静默死链；
  //           roam tab/iframe 未就绪 → 自建 tab + 轮询重发（7.5s 上限）。
  function _roamQoast(msg) {
    try {
      if (window.qqqideQoast && window.qqqideQoast.show) window.qqqideQoast.show(msg, { type: 'info', duration: 3500 });
    } catch (_) { }
  }
  function _roamFs() { try { return window.qqqideBridge && window.qqqideBridge.fs; } catch (_) { return null; } }
  function _roamStat(p) {
    var fs = _roamFs();
    if (!fs || !fs.stat) return Promise.resolve(null);
    return fs.stat(p).catch(function () { return null; });
  }
  function _roamRoots() {
    var out = [];
    try {
      var vp = window.qqqideViewport;
      var ps = vp && vp.getProjects ? vp.getProjects() : null;
      if (ps) {
        for (var i = 0; i < ps.length; i++) {
          if (ps[i] && ps[i].path) out.push(String(ps[i].path).replace(/\\/g, '/').replace(/\/+$/, ''));
        }
      }
    } catch (_) { }
    return out;
  }
  function _roamJoin(base, rel) {
    var b = String(base || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var r = String(rel || '').replace(/\\/g, '/');
    while (r.indexOf('./') === 0) r = r.slice(2);
    return b + '/' + r;
  }
  // ★ 平台：POSIX 绝对路径判定（mac/linux 首字符 '/'）——2026-09-17；Windows 平台恒 false（q2-roam.js _ROAM_IS_MAC 同口径）
  // ★ POSIX 绝对路径判定（mac + linux）——Windows 首字符 '/' 维持逐根相对解析
  var _ROAM_WIN = /Win/i.test(String(navigator.platform || ''));
  function _roamPosixAbs(t) { return !_ROAM_WIN && String(t || '').charAt(0) === '/'; }
  function _roamParent(p) {
    var s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var i = s.lastIndexOf('/');
    if (i <= 0) return /^[A-Za-z]:$/.test(s) ? s + '/' : null;
    return s.slice(0, i);
  }
  function _roamShort(p) {
    var s = String(p || '');
    return s.length > 52 ? '…' + s.slice(s.length - 51) : s;
  }
  // 逐级上爬：返回第一个仍存在滴祖先（含自身）
  async function _roamClimb(p) {
    var cur = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!cur) return null;
    var fs = _roamFs();
    if (!fs) return null;
    for (var guard = 0; guard < 80 && cur; guard++) {
      // 盘根歧义兜底：fs.stat('E:') 语义=E盘cwd，必须带尾斜杠才等价盘根
      if (/^[A-Za-z]:$/.test(cur)) cur = cur + '/';
      var st = await fs.stat(cur).catch(function () { return null; });
      if (st) return { path: cur, isDir: !!st.isDir };
      var nx = _roamParent(cur);
      if (!nx || nx === cur) return null;
      cur = nx;
    }
    return null;
  }
  // 激活 roam tab（缺则硬建）+ 轮询向 iframe 发命令
  function _roamEnsureTab() {
    try {
      var gaeaGrp = window.qqqTabs && window.qqqTabs.getGaeaGroup ? window.qqqTabs.getGaeaGroup() : null;
      if (!gaeaGrp) return false;
      var roamTab = gaeaGrp.tabs.find(function (t) { return t.gaeaId === 'roam'; });
      if (!roamTab && window.qqqTabs.addGaeaTab) {
        try {
          window.qqqTabs.addGaeaTab('roam', (window.qqqTabs.roamTitle ? window.qqqTabs.roamTitle() : 'Roam'), function (pane) {
            pane.style.cssText = 'position:relative; width:100%; height:100%; overflow:hidden;';
            var iframe = document.createElement('iframe');
            iframe.src = '/qqqide/goods/file-explorer/q2-roam.html';
            iframe.style.cssText = 'width:100%; height:100%; border:none;';
            iframe.setAttribute('frameborder', '0');
            pane.appendChild(iframe);
          }, { closable: false });
          roamTab = gaeaGrp.tabs.find(function (t) { return t.gaeaId === 'roam'; });
        } catch (_) { }
      }
      if (roamTab && window.qqqTabs.activateTab) {
        try { window.qqqTabs.activateTab(gaeaGrp, roamTab.id); } catch (_) { }
      }
      return !!roamTab;
    } catch (_) { return false; }
  }
  // Roam 命令单飞发送器（2026-09-08 ack 回路）：命令带 reqId，iframe 消费后回执 → 立即停发。
  // 单飞 = 新命令先清旧发送器（快速连点两个链接时旧命令不得继续把用户拉来拉去）；
  // 25 次/7.5s 仅作 iframe 未就绪（懒加载/重建）兜底，正常路径 ~300ms 内 ack 即停，零硬控。
  // ★ 命令序号裁决（2026-10-03 q395 实锤「连点丢定位」根治）：进入 reveal 流程即取号（先于一切 await——
  //   stat 等待完成先后不可信）；发送时旧号一律作废（绝不覆盖更新的命令）；消息携 seq → roam 侧按号裁决
  //   （旧命令/旧轮询不得回抢最新选择）。无号直调现取号，旧行为不变。
  var _roamCmdTimer = null, _roamCmdToken = 0, _roamCmdSeq = 0, _roamCmdSentSeq = 0;
  function _roamNextSeq() { return ++_roamCmdSeq; }
  function _roamSendCmd(cmd, path, seq) {
    if (!path) return;
    var s = (typeof seq === 'number' && seq > 0) ? seq : _roamNextSeq();
    // ★ 仅按「已发送水位」作废：已有更晚且已发出的命令 → 本条丢弃（旧命令绝不回抢）；
    //   只取号未发送的旧命令（如无效路径仅 qoast）不进水位——不得误伤在途有效命令。
    if (s < _roamCmdSentSeq) { return; }
    if (s > _roamCmdSentSeq) { _roamCmdSentSeq = s; }
    if (_roamCmdTimer) { clearInterval(_roamCmdTimer); _roamCmdTimer = null; }
    _roamEnsureTab();
    var token = ++_roamCmdToken;
    var sent = 0;
    var wasNull = true;
    var timer = null;
    var tick = function () {
      var it = document.querySelector('iframe[src*="q2-roam"]');
      if (it && it.contentWindow) {
        try {
          // iframe 首次出现才抢焦点——旧实现每 300ms focus 一次，7.5s 内反复抢焦点同样在硬控用户
          if (wasNull) { try { it.contentWindow.focus(); } catch (_) { } wasNull = false; }
          it.contentWindow.postMessage({ type: 'qqq-roam-cmd', cmd: cmd, path: path, reqId: token, seq: s }, '*');
        } catch (_) { }
      }
      sent++;
      if (sent >= 25 || _roamCmdToken !== token) {   // 达上限 / 被新命令顶替 → 自清
        clearInterval(timer);
        if (_roamCmdTimer === timer) _roamCmdTimer = null;
      }
    };
    timer = setInterval(tick, 300);
    _roamCmdTimer = timer;
    tick();   // ★ 立即首发（2026-10-03：旧实现首个 300ms 空窗内被新命令打断 = 整条 reveal 静默失效实锤）
  }
  function _roamRevealHit(path, st, seq) {
    if (st && st.isDir) _roamSendCmd('roam.navTo', path, seq);
    else _roamSendCmd('roam.revealFile', path, seq);
  }
  // ═══ 命中裁决（2026-09-07 共享）：点击定位与存在性探针同一裁决，零双写漂移 ═══
  // 返回 { hit:{path,isDir} | null, first:爬升基准, err:fs 不可用 }；只做①直接候选 ②ctx 裸名拼接，不爬升。
  async function _roamResolveHits(text, ctx) {
    var fs = _roamFs();
    if (!fs || !fs.stat) return { hit: null, first: null, err: true };
    var t = String(text || '').trim();
    var wasFileUrl = /^file:\/\/\//i.test(t);
    if (wasFileUrl) {
      t = t.replace(/^file:\/\/\//i, '');
      // ★ POSIX（mac/linux）：file:///Users/x → /Users/x（补回前导斜杠；Windows 盘符形态原样）
      if (!_ROAM_WIN && !/^[A-Za-z]:/.test(t)) t = '/' + t;
      try { t = decodeURIComponent(t); } catch (_) { }
    }
    t = t.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!t) return { hit: null, first: null, err: false };
    var isAbs = /^[A-Za-z]:\//.test(t) || _roamPosixAbs(t);   // mac：'/Users/…' = 真绝对（Windows 首字符 '/' 维持逐根相对解析）
    var roots = _roamRoots();
    var hasSep = t.indexOf('/') !== -1;
    // ① 直接候选：绝对原样；相对逐根拼接（主文件夹优先）
    var direct = [];
    if (isAbs) {
      direct.push(t.length === 2 ? t + '/' : t);
    } else if (hasSep) {
      if (!roots.length) direct.push(t);
      for (var ri = 0; ri < roots.length; ri++) direct.push(_roamJoin(roots[ri], t));
    }
    var fallback = direct[0] || (isAbs ? t : (roots.length ? _roamJoin(roots[0], t) : t));
    for (var di = 0; di < direct.length; di++) {
      var stD = await fs.stat(direct[di]).catch(function () { return null; });
      if (stD) return { hit: { path: direct[di], isDir: !!stD.isDir }, first: fallback, err: false };
    }
    // ② 裸文件名 + ctx：先解析 ctx 锚点（绝对或逐根），文件取父目录，再拼名
    if (!hasSep && !isAbs && ctx) {
      var c = String(ctx).replace(/\\/g, '/').replace(/\/+$/, '');
      var cAbs = /^[A-Za-z]:\//.test(c) || _roamPosixAbs(c);
      var cbases = cAbs ? [c] : [];
      if (!cAbs) for (var ci = 0; ci < roots.length; ci++) cbases.push(_roamJoin(roots[ci], c));
      for (var cbi = 0; cbi < cbases.length; cbi++) {
        var stC = await fs.stat(cbases[cbi]).catch(function () { return null; });
        if (!stC) continue;
        var dirC = stC.isDir ? cbases[cbi] : _roamParent(cbases[cbi]);
        if (!dirC) continue;
        var leaf = _roamJoin(dirC, t);
        var stL = await fs.stat(leaf).catch(function () { return null; });
        if (stL) return { hit: { path: leaf, isDir: !!stL.isDir }, first: fallback, err: false };
      }
    }
    return { hit: null, first: fallback, err: false };
  }
  // 唯一入口：text=候选路径原文，ctx=树图上文目录（可选）——命中直达；未命中爬升最近祖先，杜绝死链
  //   onDone(ok)（可选，2026-12-14）：定位命令是否真发出去——只为「点击音效 / 回执」用；
  //   失败分支（fs 不可用 / 路径无本地文件 / 爬升也找不到）恒 ok=false，禁把失败报成成功。
  async function _roamRevealText(text, ctx, onDone) {
    var _fin = function (ok) { if (typeof onDone === 'function') { try { onDone(!!ok); } catch (_) { } } };
    var seq = _roamNextSeq();   // ★ 入口即取号（先于一切 await——命令先后 = 进入先后，与 stat 完成顺序无关）
    var r = await _roamResolveHits(text, ctx);
    if (r.err) { _roamQoast(window._i('shell.overlay.roamUnavailable', 'Roam 定位暂不可用，请稍后再试')); _fin(false); return; }
    var orig = String(text || '').trim();
    if (!r.first) { _roamQoast(window._i('shell.overlay.roamNoPath', '该路径无本地文件，无法在 Roam 定位')); _fin(false); return; }
    if (r.hit) { _roamRevealHit(r.hit.path, { isDir: r.hit.isDir }, seq); _fin(true); return; }
    var near = await _roamClimb(r.first);
    if (near) {
      _roamQoast(window._i('shell.overlay.roamMoved', '路径已不存在（可能被移动/删除）：') + _roamShort(orig) + window._i('shell.overlay.roamMoved2', ' → 已定位到最近目录 ') + _roamShort(near.path));
      _roamSendCmd('roam.navTo', near.path, seq);
      _fin(true);
    } else {
      _roamQoast(window._i('shell.overlay.roamNotFound', '未在磁盘上找到：') + _roamShort(orig));
      _fin(false);
    }
  }
  // 行号直达：path:120 → 在编辑器打开并跳到该行（跳行机器唯一入口 = qqqEditor.applySearchJump）
  // 命中裁决与 Roam 定位同源（_roamResolveHits）；未命中 / 目录 / 编辑器不可用 → 交回 _roamRevealText
  // （爬升最近祖先 + qoast，绝不静默死链）。跳行经 _nextPaneOpts 契约消费：新 tab 走 shell-rpc
  // 的 qqq-file-open-in-pane 读取，已开 tab 走 tab-manager._applyPaneOpts——两路同一入口零第二套。
  async function _openPathAtLine(text, ctx, line) {
    var r = null;
    try { r = await _roamResolveHits(text, ctx); } catch (_) { r = null; }
    if (!r || !r.hit || r.hit.isDir || !(window.qqqTabs && window.qqqTabs.openFile)) {
      _roamRevealText(text, ctx);
      return;
    }
    try {
      window._nextPaneOpts = { line: line, col: 1 };
      window.qqqTabs.openFile(r.hit.path);
    } catch (_) {
      window._nextPaneOpts = null;
      _roamRevealText(text, ctx);
    }
  }

  // ★ 全局入口（2026-09-11）：timeline diff 窗口 op 菜单「Roam」→ 主进程 executeJavaScript 调用。
  //   与 AI 面板本地链接点击共用同一台机器（_roamRevealText），差异仅在消息入口：
  //   面板走 postMessage(roam-reveal-path)，diff 窗口走 IPC → 此函数。
  window.__qqq_roamRevealPath = function (text, ctx) {
    try { _roamRevealText(text, ctx || ''); } catch (_) { }
  };

  // ═══ 存在性探针裁决（2026-09-07）：面板批量确认 + 悬浮预览拷贝兜底共用 ═══
  var _lplOvCache = new Map();   // 主窗口侧会话缓存（key=p+ctx → true/false，FIFO 上限 3000）
  function _lplOvSet(key, ok) {
    _lplOvCache.set(key, ok);
    if (_lplOvCache.size > 3000) {
      var it = _lplOvCache.keys().next();
      if (!it.done) _lplOvCache.delete(it.value);
    }
  }
  async function _lplOvCheck(p, c) {
    var key = String(c || '') + '\u0001' + String(p || '');
    var st = _lplOvCache.get(key);
    if (st !== undefined) return !!st;
    var ok = false;
    try { var r = await _roamResolveHits(p, c); ok = !!(r && r.hit); } catch (_) { ok = false; }
    _lplOvSet(key, ok);
    return ok;
  }
  // AI 面板 lpl-probe：逐条裁决（顺序 await 防 stat 风暴），结果回传发起方 iframe
  async function _lplHandleProbe(e) {
    var items = (e.data && Array.isArray(e.data.items)) ? e.data.items.slice(0, 900) : [];
    var results = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      var p = String(it.p || '');
      var c = String(it.c || '');
      var ok = false;
      try { ok = await _lplOvCheck(p, c); } catch (_) { ok = false; }
      results.push({ p: p, c: c, ok: ok });
    }
    try {
      if (e.source && e.source.postMessage) {
        e.source.postMessage({ type: 'qqq-lpl-probe-result', reqId: e.data.reqId || '', results: results }, '*');
      }
    } catch (_) { }
  }
  // 悬浮预览内未确认拷贝链接：主窗口直连裁决——存在则激活并跳转，不存在解除为纯文本
  async function _ovProbeThen(p, c, el, onOk) {
    var ok = false;
    try { ok = await _lplOvCheck(p, c); } catch (_) { ok = false; }
    if (!el.isConnected) return;
    if (ok) {
      el.classList.add('qqq-path-ok');
      if (!el.title) el.title = (window._i ? window._i('ai.roamOpen', '在 Roam 中打开') : '在 Roam 中打开');
      if (onOk) onOk();
    } else {
      try {
        var tn = el.ownerDocument.createTextNode(el.textContent || '');
        if (el.parentNode) el.parentNode.replaceChild(tn, el);
      } catch (_) { }
    }
  }

  // Theme sync
  if (window.qqqideTheme && window.qqqideTheme.onChange) {
    window.qqqideTheme.onChange(function (dark) {
      var wrapper = contentEl.querySelector('div > div') || contentEl.querySelector('div');
      if (wrapper) {
        wrapper.style.background = dark ? '#2a2a2a' : '#ede4cf';
        wrapper.style.color = dark ? '#dcd8d0' : '#656360';
      }
    });
  }
}
