// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// login.js — 登录模块
// 注入: 排行榜🏆 / LV经验条 / GE余额 / 手机号 / 登录按钮 → 菜单行2
// ============================================================================

(function () {
  'use strict';

  // ── i18n 助手（key 缺失回退中文；params 在翻译后按 {x} 替换，值可为 HTML 片段）──
  function _i18(k, fb, params) {
    var s = null;
    try { if (window.i18n && typeof window.i18n.t === 'function') s = window.i18n.t(k); } catch (e) { /* ignore */ }
    if (!s || s === k) s = fb || k;
    if (params && typeof s === 'string') {
      for (var p in params) s = s.split('{' + p + '}').join(params[p]);
    }
    return s;
  }

  // 行首图标位（标题/按钮/标签）：图标走 qqq-icons 手绘 SVG（跨系统字形一致），文字仍由 i18n 提供
  function _qIco(name) {
    return '<span class="qqi qqi-lead qqi-' + name + '"></span>';
  }

  var _authData = null;
  var _initDone = false;
  var _stateListeners = [];
  var _$loginBtn = null;
  var _$phoneBtn = null;
  var _badgeRenderedPhone = null; // ★ 国旗已渲染的账号（phone），同账号永不重渲染
  var _$geLabel = null;
  var _$lvBar = null;
  var _$lvLevel = null;
  var _balanceGe = null;
  var _balanceLastFetch = 0;
  var _lastBalanceSnapTs = 0;   // ★ 中心大脑最近一次送达新鲜余额的时间（300s 内 → 渲染层免自拉；大脑轮询 180s）
  var _lastLvSnapTs = 0;        // ★ 同上（LV）——多窗口共用主进程单次拉取，防每窗口重复打服务器
  var _phoneDropdownCloser = null; // ★ 手机号下拉的全局 closer，用于 toggle 时清理
  var _balanceTimer = null;
  var _lvData = null;
  var _$ldrOverlay = null;
  var _$ldrPanel = null;
  var _$loginOverlay = null;
  var _$loginPanel = null;
  var _loginEscHandler = null;
  var _loginAuthUnsub = null;

  // ★ F40: 与主进程统一走 gh555.com 主域——部分客户网络对 direct-cn 灰云域名不通（502），
  //   余额/LV 拉取与登录页同域，能打开登录页就能拉到余额。
  var API_BASE = 'https://www.gh555.com/api';
  // ★ 2026-08-07: 双线路 failover — CF Worker(gh555.com 橙云) 跨境回源间歇 503 时自动降级
  //   direct-cn 国内直连; 仅 5xx/网络错误触发, 4xx 鉴权响应原样返回 (F40 主域保证不破坏)
  var API_BASE_FALLBACK = 'https://direct-cn.gh555.com/api';
  async function _apiFetch(path, opts) {
    var urls = [API_BASE, API_BASE_FALLBACK];
    var lastErr = null;
    for (var i = 0; i < urls.length; i++) {
      try {
        var resp = await fetch(urls[i] + path, opts);
        if (resp.status < 500) return resp;
        lastErr = 'HTTP ' + resp.status;
      } catch (e) { lastErr = e.message; }
    }
    if (lastErr) console.warn('[login] _apiFetch all lines failed:', path, lastErr);
    return null;
  }
  var BALANCE_POLL_MS = 60000;
  var LV_POLL_MS = 300000; // ★ 2026-09-12：LV 陪伴融合后经验条 5 分钟节拍刷新（挂机看得见涨）
  var NO_DRAG = '-webkit-app-region:no-drag;';

  var _bootInfo = null;

  // ★ 国旗：本地 PNG（assets/flags/{cc}.png，照 gh555.com CDN 国旗路径本地化）
  // Windows Chromium 不渲染旗帜 emoji（显示成 CN 字母）→ 一律用图片
  function _flagImg(cc, retry) {
    if (!cc || cc.length !== 2) return '';
    var c = cc.toLowerCase();
    // ★ 重试模式（登录区徽章专用）：首次加载失败 1.2s 后带缓存戳重试一次，仍失败才移除
    //   防 SW 缓存竞态导致国旗一次性永久消失（徽章冻结后不再重渲染）
    var onerr = retry
      ? 'var t=this;if(!t.dataset.r){t.dataset.r="1";setTimeout(function(){t.src="assets/flags/' + c + '.png?r="+Date.now();},1200);}else{t.remove();}'
      : 'this.remove()';
    return '<img src="assets/flags/' + c + '.png" width="20" height="15" ' +
      'style="vertical-align:middle;border-radius:2px;box-shadow:0 1px 2px rgba(0,0,0,0.1);object-fit:cover;" ' +
      'alt="" title="' + cc.toUpperCase() + '" onerror="' + onerr + '">';
  }
  // ★ 国旗唯一渲染机对外出口（语言下拉等复用同一实现，禁第二入口）
  window._qqqFlagImg = _flagImg;
  // emoji → iso2 反解（剥离 FE0F 变体符/ZWJ/键帽等零宽修饰符后再反解）
  function _emojiToIso2(emoji) {
    if (!emoji) return '';
    var pts = [];
    for (var i = 0; i < emoji.length;) {
      var cp = emoji.codePointAt(i);
      if (cp !== 0xFE0F && cp !== 0x200D && cp !== 0x20E3) pts.push(cp);
      i += cp > 0xFFFF ? 2 : 1;
    }
    if (pts.length < 2) return '';
    var a = pts[0], b = pts[1];
    if (a >= 0x1F1E6 && a <= 0x1F1FF && b >= 0x1F1E6 && b <= 0x1F1FF) {
      return String.fromCharCode(a - 0x1F1E6 + 65, b - 0x1F1E6 + 65);
    }
    return '';
  }
  // ★ 排行榜 flag 归一：emoji 或 iso2 → 一律本地国旗图；无法识别 → 空（绝不原样渲染 emoji 文本）
  function _leaderboardFlag(flag) {
    var iso = _emojiToIso2(flag);
    if (!iso && flag && /^[a-zA-Z]{2}$/.test(flag)) iso = flag.toUpperCase();
    return iso ? _flagImg(iso) : '';
  }
  function _renderCountryBadge(cc) {
    if (!cc || cc.length !== 2) return '';
    var upper = cc.toUpperCase();
    return '<span style="display:inline-flex;align-items:center;gap:4px;font-size:14px;line-height:16px;" title="' + upper + '">' + _flagImg(upper, true) + '</span>';
  }

  function _buildDeviceName() {
    var info = _bootInfo;
    var ide = 'qqqide', plat = 'Win';
    if (info && info.platform) {
      if (info.platform === 'darwin') plat = 'macOS';
      else if (info.platform === 'linux') plat = 'Linux';
      else if (info.platform === 'win32' || info.platform === 'win') plat = 'Win';
      else plat = info.platform.charAt(0).toUpperCase() + info.platform.slice(1);
    }
    var arch = (info && info.arch === 'arm64') ? 'arm64' : 'x64';
    return ide + '_' + plat + '_' + arch;
  }

  function _generateSessionId() {
    var arr = new Uint8Array(16);
    crypto.getRandomValues(arr);
    var hex = '';
    for (var i = 0; i < arr.length; i++) hex += arr[i].toString(16).padStart(2, '0');
    return hex;
  }



  function _clearAuthData() {
    _authData = null;
    _lvReset();   // ★ 2026-08-16：登出/换号 LV 双 layer 复位（不留旧进度）
    // ★ 登出/换号 = 激活真值失效：服务端确认态一并复位（否则换号后 still 用上一个号的缓存）
    try {
      api._purchasedServerChecked = false;
      api._purchasedCheckedAt = 0;
      api._purchasedInFlight = null;
    } catch (e) { }
  }



  // ★ 2026-07-31 T3：从中心大脑恢复登录态（主进程 safeStorage → 所有窗口秒级同步）
  async function _restoreAuth() {
    if (_authData && _authData.token) return true;
    try {
      if (window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.getState) {
        var state = await window.qqqideBridge.auth.getState();
        // ★ 身份链 B+：窗口重载/新窗打开时，待确认账号同样要上屏（否则确认屏只弹一次就永久丢）
        if (state && state.pending) _setPending(state.pending);
        // ★ 主进程一次性通知（凭据失效 / 无法落盘）—— 新窗/重载也要看得到
        _handleAuthNotice(state);
        if (state && state.loggedIn && state.phone) {
          _authData = {
            token: state.token || '', phone: state.phone, device_name: _buildDeviceName(), ts: Date.now(),
            countryIso2: state.countryIso2 || '', purchased: state.purchased || false
          };
          _balanceGe = state.balanceGe;
          _lvData = state.lvData;
          _lvShow();
          _updateGeLabel();
          return true;
        }
      }
      // 兜底：旧 loadAuth API
      if (window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.loadAuth) {
        var saved = await window.qqqideBridge.auth.loadAuth();
        if (saved && saved.token && saved.phone) {
          _authData = saved; _authData.ts = Date.now();
          if (saved.country_iso2 && !_authData.countryIso2) _authData.countryIso2 = saved.country_iso2;
          if (saved.purchased) _authData.purchased = true;
          _lvShow();
          return true;
        }
      }
    } catch (e) { }
    return false;
  }

  // ★ 立即显示 LV 区域 + 渲染（有旧数据用旧数据，无数据渲染零）
  function _lvShow() {
    _initLdr();
    _lvInjectShimmer();  // 预注入流光 keyframes，避免每 billing 查 head
    if (_$lvBar) _$lvBar.style.display = 'inline-flex';
    var d = _lvData;
    if (d && typeof d.level === 'number' && d.level >= 0) {
      var WL = 10 * 10000;
      var f = d.level_floor != null ? d.level_floor : 0;
      var p = Math.min(d.progress_pct || 0, 100);
      if (_lvAccWge === null) {
        _lvInitWhite(f * WL + (p / 100) * WL);
      } else {
        _lvPushWhite(f * WL + (p / 100) * WL, false);   // 已初始化 → 单调推进（等值幂等），被动同步不触发升级
      }
    } else if (_lvAccWge === null) {
      // ★ 无数据时也渲染零值（保证启动时有 LV 区域可见）
      _lvInitWhite(0);
    }
  }

  async function _httpsGet(urlPath) {
    var resp = await _apiFetch(urlPath, { method: 'GET', headers: { 'Accept': 'application/json' } });
    if (!resp) throw new Error('HTTP all lines failed');
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.json();
  }

  async function _ensureBootInfo() {
    if (_bootInfo) return _bootInfo;
    try {
      if (window.qqqideBridge && window.qqqideBridge.boot && window.qqqideBridge.boot.getInfo) {
        _bootInfo = await window.qqqideBridge.boot.getInfo();
      }
    } catch (e) { }
    return _bootInfo;
  }

  // ── GE 余额 ──
  function _startBalancePoll() {
    _stopBalancePoll();
    _fetchBalance(true);
    // ★ 2026-10-02 性能审计：隐藏窗跳过轮询（回前台 visibilitychange 补拉；函数内自带节流门）
    _balanceTimer = setInterval(function () { if (!document.hidden) _fetchBalance(false); }, BALANCE_POLL_MS);
  }

  function _stopBalancePoll() {
    if (_balanceTimer) { clearInterval(_balanceTimer); _balanceTimer = null; }
  }

  // ── LV 周期刷新（陪伴折算入 LV 后由服务器裁决增量，客户端定期拉取同步经验条）──
  var _lvPollTimer = null;
  function _startLvPoll() {
    _stopLvPoll();
    // ★ 2026-10-02 性能审计：隐藏窗跳过轮询（回前台 visibilitychange 补拉；函数内自带节流门）
    _lvPollTimer = setInterval(function () { if (!document.hidden) _fetchLv(); }, LV_POLL_MS);
  }
  function _stopLvPoll() {
    if (_lvPollTimer) { clearInterval(_lvPollTimer); _lvPollTimer = null; }
  }
  // ★ 2026-10-02 性能审计：隐藏期间被跳过的余额/LV 轮询，回前台一次补拉（两函数自带节流门）
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    try { _fetchBalance(false); } catch (e) { }
    try { _fetchLv(); } catch (e) { }
  });

  // ★ 2026-10-01 请求治理辅助（billing 高频路径的合并/节流）
  var _balanceRefreshTimer = null;
  function _scheduleBalanceRefresh() {          // 旧壳层/大脑断供兜底：billing 后自拉余额（合并 2s 防连发）
    if (_balanceRefreshTimer) return;
    _balanceRefreshTimer = setTimeout(function () {
      _balanceRefreshTimer = null;
      _fetchBalance(true);
    }, 2000);
  }
  var _lvTickLastTs = 0;
  function _fetchLvTick() {                     // billing → LV 拉取 ≥60s 节流
    var now = Date.now();
    if (now - _lvTickLastTs < 60000) return;
    _lvTickLastTs = now;
    _fetchLv();
  }

  async function _fetchBalance(force) {
    if (!_authData || !_authData.token) return;
    var now = Date.now();
    if (!force && now - _balanceLastFetch < BALANCE_POLL_MS) return;
    // ★ 请求治理：中心大脑 300s 内送过新鲜余额 → 渲染层免自拉（大脑后台轮询 180s）
    //   （多窗口共用主进程单次拉取；大脑断供/旧壳层 → 心跳过期自动回落本层自拉）
    if (now - _lastBalanceSnapTs < 300000) { _balanceLastFetch = now; return; }
    _balanceLastFetch = now;
    try {
      var resp = await _apiFetch('/wallet/balance', {
        headers: { 'Authorization': 'Bearer ' + _authData.token }
      });
      if (!resp || !resp.ok) return;
      var data = await resp.json();
      if (data && data.ok && typeof data.balance !== 'undefined') {
        _balanceGe = data.balance;
        _updateGeLabel();
      }
    } catch (e) { console.warn('[login] balance fetch error:', e.message); }
  }

  function _updateGeLabel() {
    if (!_$geLabel) return;
    if (_balanceGe !== null && _balanceGe !== undefined) {
      // ★ 2026-08-07: 余额数字用传统暗金色 #b58900（Solarized 黄），ge 后缀保持原色
      // ★ 2026-08-07 F5: 数字放大 1px（12→13px），ge 后缀保持 12px
      _$geLabel.innerHTML = '<span style="color:#b58900;font-size:13px;">' + Math.round(_balanceGe) + '</span> ge';
      _$geLabel.style.display = '';
    } else {
      _$geLabel.style.display = 'none';
    }
  }

  // ── LV（事件驱动：每间 house 的 billing 都直接触发动画）──
  var _lvAccWge = null;       // ★ 白色层权威 wge（null=未初始化；单调只进不退）
  var _lvLastBillingTs = 0;   // 最后一次 billing 时间戳，用于静默校正守卫

  function _setupLvListener() {
    window.addEventListener('message', function (e) {
      if (e.data && e.data.type === 'qqq-lv-tick') {
        var costWge = e.data.geCost || 0;
        if (costWge > 0) {
          _lvLastBillingTs = Date.now();
          // ★ 2026-10-01 修复「ge 余额 373/374 反复横跳」：禁止渲染层「整数余额 − 小数费用」本地扣减——
          //   服务端余额 = 取整整数，本地再扣 0.5+ ge 会比真值低 1 ge，而主进程广播又把整数拉回
          //   → 两个写者互拍 = 数字在 373/374 之间反复闪。余额刷新统一走主进程 onBillingEvent
          //   （拉服务器真值 → 广播全窗口同源）；旧壳层无中心大脑 / 大脑 300s 未送新鲜值 → 本层兜底。
          if (!(window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.notifyBilling) ||
              Date.now() - _lastBalanceSnapTs > 300000) {
            _scheduleBalanceRefresh();
          }
          if (_lvAccWge !== null) {
            _lvPushWhite(_lvAccWge + costWge, true);   // ★ 白层权威推进（单调），褐层自动追赶  fromBilling=true
          }
        }
        // ★ T3：转发 billing 到主进程中心大脑（中心大脑拉取服务器真理 + 广播所有窗口）
        try {
          if (window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.notifyBilling) {
            window.qqqideBridge.auth.notifyBilling(costWge);
          }
        } catch (_) { }
        // 本地拉取 LV（兼容旧版无中心大脑时；≥60s 节流——高频计费不再每笔打服务器）
        _fetchLvTick();
      }
    });
  }

  async function _fetchLv() {
    if (!_authData || !_authData.token) return;
    // ★ 请求治理：中心大脑 300s 内送过新鲜 LV → 渲染层免自拉（同上；留足大脑 180s 节拍余量）
    if (Date.now() - _lastLvSnapTs < 300000) return;
    try {
      var resp = await _apiFetch('/qqq/lv', {
        headers: { 'Authorization': 'Bearer ' + _authData.token }
      });
      if (!resp) return;
      var data = await resp.json();
      if (data && data.ok) {
        _lvData = data;
        if (data.country_iso2 && (!_authData.countryIso2 || data.country_iso2 !== _authData.countryIso2)) {
          _authData.countryIso2 = data.country_iso2;
          _updateButtons(true, _authData.phone.slice(-4));
        }
        var WL = 10 * 10000;
        var servFloor = data.level_floor != null ? data.level_floor : 0;
        var servPct = Math.min(data.progress_pct || 0, 100);
        var servWge = servFloor * WL + (servPct / 100) * WL;
        if (_lvAccWge === null) {
          _lvInitWhite(servWge);
        } else if (servWge > _lvAccWge) {
          _lvPushWhite(servWge, false);   // 被动同步（广播/拉取），不触发升级
        } else if (servWge < _lvAccWge && Date.now() - _lvLastBillingTs > 3000 && !_lvAnim) {
          _lvSettleWhite(servWge);   // 静默期 + 无追赶 → 服务器校正回拉，双 layer 归位
        }
        if (_$lvBar) _$lvBar.style.display = 'inline-flex';
        if (_$lvLevel && servFloor >= 0) _$lvLevel.textContent = 'Lv' + servFloor;
      }
    } catch (e) {
      if (_lvAccWge === null) {
        var d = _lvData;
        if (d && typeof d.level === 'number' && d.level >= 0) {
          var w = 10 * 10000, f = d.level_floor != null ? d.level_floor : 0, p = Math.min(d.progress_pct || 0, 100);
          _lvInitWhite(f * w + (p / 100) * w);
        } else {
          _lvInitWhite(0);
        }
      }
    }
  }

  // ═══ LV 双态模型（2026-08-16 重构）═══
  // 白色层(_$lvGlow) = 权威位置层：SSE billing / 主进程广播 / 服务器拉取 三路推进，
  //   只进不退（单调），瞬移到位 —— 「秒同步」只碰这一层。
  // 褐色层(_$lvSolid) = 纯 UI 追赶层：唯一 rAF 循环驱动，外部事件永不直接定位它，
  //   每帧实时读取白色层位置作目标（前慢后快 t^2.5）—— 竞态在结构上不存在。
  // snap 仅用于三个场景：首显 / 静默校正归位 / 登出复位；推进一律走 _lvPushWhite。
  function _lvDisplaySnap(pct, lvFloor) {
    if (_$lvBar) _$lvBar.style.display = 'inline-flex';
    if (_$lvLevel && lvFloor >= 0) _$lvLevel.textContent = 'Lv' + lvFloor;
    _lvPrevFloor = lvFloor;
    _lvAnim = null;
    if (_lvAnimFrame) { cancelAnimationFrame(_lvAnimFrame); _lvAnimFrame = null; }
    if (_$lvGlow) _$lvGlow.style.width = pct + '%';
    if (_$lvSolid) {
      _$lvSolid.style.transition = 'none';
      _$lvSolid.style.width = pct + '%';
      _$lvSolid.style.background = '#c4b187';
    }
  }

  // ★ 白色层权威推进（单调，只进不退）：三路来源的前向统一入口
  //   fromBilling=true 时才触发升级检测（等级提升动画+音效），被动同步（广播/拉取）永不误触发
  function _lvPushWhite(wge, fromBilling) {
    if (_lvAccWge === null || wge > _lvAccWge) {
      _lvAccWge = wge;
      var WL = 10 * 10000;
      _lvAdvanceWhite(Math.floor(wge / WL), (wge % WL) / WL * 100, fromBilling);
    }
  }

  // ★ 首显初始化：_lvAccWge===null 时的唯一入口（双 layer 直接到位）
  function _lvInitWhite(wge) {
    _lvAccWge = wge;
    var WL = 10 * 10000;
    _lvDisplaySnap((wge % WL) / WL * 100, Math.floor(wge / WL));
  }

  // ★ 静默期服务器校正回拉（退款/修正，罕见）：双 layer 归位
  function _lvSettleWhite(wge) {
    _lvAccWge = wge;
    var WL = 10 * 10000;
    _lvDisplaySnap((wge % WL) / WL * 100, Math.floor(wge / WL));
  }

  // ★ 登出/换号复位：清本地累计 + 双 layer 归零
  function _lvReset() {
    _lvAccWge = null;
    _lvLastBillingTs = 0;
    _lvPrevFloor = -1;
    _lvDisplaySnap(0, 0);
  }

  // ═══ LV 3 层动画引擎（rAF 驱动，精确时长 + 保证 1px 间隙） ═══
  // 中层 (_$lvGlow): #ffffdd 象牙白，瞬移，z-index:1
  // 顶层 (_$lvSolid): 始终 #c4b187（调试统一色），追上后变色逻辑保留但暂同色，z-index:2
  var _$lvGlow = null;
  var _$lvSolid = null;
  var _lvPrevFloor = -1;
  var _lvAnim = null;      // { startTime, startPct, targetPct, duration, gen }
  var _lvAnimFrame = null; // rAF id
  var _lvChaseGen = 0;
  var TRACK_PX = 60;       // 血条总宽 60px

  // 中层瞬移
  function _lvSnapGlow(pct) {
    if (!_$lvGlow) return;
    _$lvGlow.style.width = pct + '%';
  }

  // ★ 升级音频 — 统一音频机器（主进程 AudioEngine），音量经主路拉杆 × 固定系数
  function _lvPlay(isM) {
    var mv = 1.0;
    try { if (window.qqqAudio) { mv = window.qqqAudio.getMainVolume(); } } catch (_) { }
    var file = isM ? 'assets/lv-up-milestone.mp3' : 'assets/lv-up.mp3';
    var vol = (isM ? 0.65 : 0.55) * mv;
    if (window.qqqideBridge && window.qqqideBridge.audio) {
      window.qqqideBridge.audio.play(file, { volume: vol }).catch(function () { });
    }
  }

  // ★ 褐色层追赶（纯 UI，2026-08-16）：目标 = 白色层实时位置，外部永不直定位
  //   锚定策略：无动画 → 新锚；进度 ≥80% → 重锚（防终点瞬间跳变）；
  //   头中段 → 保持锚点，rAF 实时读白色位置 → 连续消费自动加速（不重启慢启动段）
  function _lvChaseSolid(isLevelUp) {
    if (!_$lvSolid) return;
    var now = performance.now();
    var WL = 10 * 10000;
    var targetPct = (_lvAccWge % WL) / WL * 100;   // ★ live 白色层位置
    var curPx = parseFloat(_$lvSolid.style.width) || 0;

    if (_lvAnim) {
      var prog = (now - _lvAnim.startTime) / _lvAnim.duration;
      if (prog < 0.8) return;   // 头中段：rAF 已在跑，什么都不用做
      // 尾段：按旧曲线插值当前位置，重新锚定（新时长重新计时，防终点跳变）
      curPx = _lvAnim.startPct + (_lvAnim.targetPct - _lvAnim.startPct) * Math.min(prog, 1);
    }

    // 差距 ≤1px → 直接归位，不启动空转动画（防 1px 幽灵追赶 10s）
    if (targetPct - curPx <= (1 / TRACK_PX * 100)) {
      _$lvSolid.style.width = targetPct + '%';
      _lvAnim = null;
      return;
    }

    // 追赶色 = 停止色 #c4b187（调试：统一颜色，看中层透出效果）
    _$lvSolid.style.background = '#c4b187';
    _$lvSolid.style.transition = 'none';

    _lvAnim = { startTime: now, startPct: curPx, targetPct: targetPct, duration: isLevelUp ? 500 : 10000, gen: ++_lvChaseGen };

    if (!_lvAnimFrame) {
      _lvAnimFrame = requestAnimationFrame(_lvTick);
    }
  }

  // rAF 帧：目标 = 白色层实时位置（live，推进/广播随时变）
  function _lvTick() {
    _lvAnimFrame = null;
    if (!_lvAnim || !_$lvSolid) return;

    var a = _lvAnim;
    var now = performance.now();
    var t = Math.min((now - a.startTime) / a.duration, 1);

    // 赛贝尔变速：前慢后快，t^2.5 曲线
    var WL = 10 * 10000;
    var targetPct = (_lvAccWge % WL) / WL * 100;   // ★ live 白色位置
    var eased = Math.pow(t, 2.5);  // 50%→17.7%, 75%→49%, 90%→77%
    var curPct = a.startPct + (targetPct - a.startPct) * eased;

    if (t < 1) {
      // ★ 保证至少 1px 间隙（60px 轨 = 1.667%），除非已到满时
      var gapPct = targetPct - curPct;
      var gapPx = gapPct / 100 * TRACK_PX;
      if (gapPx < 1) {
        curPct = targetPct - (1 / TRACK_PX * 100);
      }
    } else {
      curPct = targetPct;   // 追平白色层
    }

    _$lvSolid.style.width = Math.max(0, curPct) + '%';

    if (t >= 1) {
      // ★ 追赶结束
      _$lvSolid.style.background = '#c4b187';
      _lvAnim = null;
    } else if (_lvAnim && _lvAnim.gen === a.gen) {
      _lvAnimFrame = requestAnimationFrame(_lvTick);
    }
  }

  // ── LV 流光特效（放大 1.5× → 金色流光 5s → 还原）──
  var _lvGlowTimer = null;   // 共享还原定时器（每次 billing 重置，保证文字永不消失）
  var _lvShimmerStyle = null;
  var _lvCachedBaseColor = '';
  var _lvCachedGrad = '';
  var _lvCachedKey = null;

  function _lvInjectShimmer() {
    if (_lvShimmerStyle) return;
    _lvShimmerStyle = document.createElement('style');
    _lvShimmerStyle.textContent = '@keyframes qq-lv-shimmer{0%{background-position:200% 0}100%{background-position:-100% 0}}';
    document.head.appendChild(_lvShimmerStyle);
  }

  function _lvLevelUpGlow() {
    if (!_$lvLevel) return;

    // ★ 取消旧还原定时器 + 立即清除旧流光残留（防文字永久消失）
    if (_lvGlowTimer) { clearTimeout(_lvGlowTimer); _lvGlowTimer = null; }
    _$lvLevel.style.animation = '';
    _$lvLevel.style.backgroundImage = '';
    _$lvLevel.style.backgroundSize = '';
    _$lvLevel.style.backgroundClip = '';
    _$lvLevel.style.webkitBackgroundClip = '';
    _$lvLevel.style.color = '';
    _$lvLevel.style.transition = '';

    // 缓存主题色
    var theme = document.documentElement.getAttribute('data-theme') || '';
    if (_lvCachedKey !== theme) {
      _lvCachedKey = theme;
      _lvCachedBaseColor = '#e8e8e8';
      try { var c = getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim(); if (c) _lvCachedBaseColor = c; } catch (e) { }
      _lvCachedGrad = 'linear-gradient(90deg, ' + _lvCachedBaseColor + ' 0%, ' + _lvCachedBaseColor + ' 38%, #ffd700 46%, #fff8dc 50%, #ffd700 54%, ' + _lvCachedBaseColor + ' 62%, ' + _lvCachedBaseColor + ' 100%)';
    }

    // Phase 1: 放大 1.5× + 上移 1px
    _$lvLevel.style.transform = 'scale(1.5) translateY(-1px)';
    _$lvLevel.style.transformOrigin = 'center center';

    // Phase 2: rAF 启动流光
    requestAnimationFrame(function () {
      _$lvLevel.style.backgroundImage = _lvCachedGrad;
      _$lvLevel.style.backgroundSize = '300% 100%';
      _$lvLevel.style.backgroundClip = 'text';
      _$lvLevel.style.webkitBackgroundClip = 'text';
      _$lvLevel.style.color = 'transparent';
      _$lvLevel.style.animation = 'qq-lv-shimmer 1.6s linear infinite';

      // Phase 3: 5s 后还原（共享定时器，无条件执行）
      _lvGlowTimer = setTimeout(function () {
        _lvGlowTimer = null;
        _$lvLevel.style.animation = '';
        _$lvLevel.style.backgroundImage = '';
        _$lvLevel.style.backgroundSize = '';
        _$lvLevel.style.backgroundClip = '';
        _$lvLevel.style.webkitBackgroundClip = '';
        _$lvLevel.style.color = '';
        _$lvLevel.style.transition = 'all 0.7s ease-out';
        _$lvLevel.style.transform = '';
        _$lvLevel.style.transformOrigin = '';
        setTimeout(function () {
          _$lvLevel.style.transition = '';
        }, 800);
      }, 5000);
    });
  }

  // ★ 白色层推进入口（SSE billing / 广播 / fetch 前向唯一路径）
  //   ① 白色层瞬移（同步唯一动作） ② 褐色层纯 UI 追赶（内部读实时白位）
  //   fromBilling=true 时检测升级（仅 billing 触发动画+音效），被动同步永不误触发
  function _lvAdvanceWhite(lvFloor, lvPct, fromBilling) {
    if (!_$lvBar) return;
    _$lvBar.style.display = 'inline-flex';
    if (_$lvLevel) _$lvLevel.textContent = 'Lv' + lvFloor;
    var isLevelUp = fromBilling && (_lvPrevFloor >= 0 && lvFloor > _lvPrevFloor);
    _lvPrevFloor = lvFloor;
    // ① 中层瞬移（权威位置层）
    _lvSnapGlow(lvPct);
    // ② 顶层纯 UI 追赶（读实时白色位置）
    _lvChaseSolid(isLevelUp);
    // ③ 升级流光特效 + 音频（仅升级时触发）
    if (isLevelUp) {
      _lvLevelUpGlow();
      _lvPlay(lvFloor > 0 && lvFloor % 10 === 0);
    }
  }

  // ── 排行榜缓存（同赛季缓存，跨赛季自动失效）──
  var _ldrCache = null;  // { all_time: { data, seasonId, ts }, last_season: { data, seasonId, ts } }
  var _ldrFetching = false;

  // ★ 历史赛季：官网赛季页（历史快照回看入口）
  var LDR_HISTORY_URL = 'https://www.gh555.com/gaea/d/qqqide#season';

  function _getCurrentSeasonId() {
    var d = new Date();
    // ISO week: Mon=1 ... Sun=7
    var day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    var weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return d.getUTCFullYear() + '-W' + String(weekNo).padStart(2, '0');
  }

  // ★ 2026-09-14: 榜单电话脱敏星号“超小化”——中间 **** 缩至 ~2 字符宽, 给首尾数字腾空间（所有榜统一）
  function _ldrPhone(p) {
    p = (p == null) ? '' : String(p);
    p = p.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return p.replace(/\*+/g, '<span style="font-size:8px;letter-spacing:-0.5px;">$&</span>');
  }

  // ★ 2026-09-18: LV 整数/小数分权显示 —— 整数保持粗体 + 默认文字色（= 电话号码同色；金色已让位给 ge 金额）；小数部分常规字重 + 小一号 + 弱化（不抢眼）
  function _ldrLvHtml(s) {
    s = (s == null) ? '' : String(s);
    var dot = s.indexOf('.');
    if (dot < 0) return s;
    return s.slice(0, dot) + '<span style="font-weight:normal;font-size:11px;opacity:0.8;">' + s.slice(dot) + '</span>';
  }

  // 行 = 主行（名次/国旗/号码/支出/等级）+ 可选第二行（已返徽章——改下面一行，否则带徽章的行会把号码挤没）
  var LDR_ROW_HTML = '<div style="padding:5px 0;font-size:12px;">' +
    '<div style="display:flex;align-items:center;gap:6px;">' +
    '<span style="width:24px;color:var(--text-dim,#888);text-align:right;">#{rank}</span>' +
    '<span style="width:18px;">{flag}</span>' +
    '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">{phone}</span>' +
    '{spend}' +
    '<span style="min-width:70px;text-align:right;font-weight:bold;">Lv{lv}</span>' +
    '</div>' + '{refund}' + '</div>';

  // 支出列（= AI 实扣 + 卡费；服务端 total_ge / card_ge）：列上只印一个数，hover 拆两行
  function _ldrSpendHtml(e) {
    var n = parseInt(e && e.total_ge, 10);
    if (!isFinite(n) || n <= 0) return '';
    return '<span data-sg="' + n + '" data-sc="' + (parseInt(e.card_ge, 10) || 0) + '" style="flex:0 0 auto;min-width:46px;text-align:right;font-size:10.5px;color:var(--text-dim,#888);font-variant-numeric:tabular-nums;cursor:default;">' + n + ' ge</span>';
  }

  function _ldrBuildRows(list) {
    var s = '';
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var lvNum = parseFloat(e.level_str);
      // ★ 2026-09-12 刻度统一：服务端直出真实 LV（10 ge = 1 级），客户端 ×10 补丁废除
      var lvDisplay = isNaN(lvNum) ? e.level_str : lvNum.toFixed(4);
      var fl = _leaderboardFlag(e.flag);
      // ★ F110: 上赛季行结算后显示「已返 X ge」徽章
      var refundBadge = '';
      if (e.refund_ge !== undefined && e.refund_ge !== null && e.refund_ge !== '') {
        refundBadge = '<div style="text-align:right;font-size:11px;color:var(--text-dim,#888);white-space:nowrap;padding-right:2px;">' + _i18('login.lbr.refunded', '已返 {v}', { v: '<b style="color:#b58900;">' + _ldrFmtGe(e.refund_ge) + 'ge</b>' }) + '</div>';
      }
      s += LDR_ROW_HTML.replace('{rank}', e.rank).replace('{flag}', fl).replace('{phone}', _ldrPhone(e.phone))
        .replace('{spend}', _ldrSpendHtml(e)).replace('{lv}', _ldrLvHtml(lvDisplay)).replace('{refund}', refundBadge);
    }
    return s;
  }

  var LDR_FREEBIE_ROW_HTML = '<div data-fbt="{total}" data-fbm="{mint}" data-fbs="{saved}" data-fbn="{nonai}" data-fbd="{dline}" style="display:flex;align-items:center;padding:5px 0;font-size:12px;gap:6px;">' +
    '<span style="width:24px;color:var(--text-dim,#888);text-align:right;">#{rank}</span>' +
    '<span style="width:18px;">{flag}</span>' +
    '<span style="flex:1;">{phone}</span>' +
    '<span style="min-width:60px;color:#859900;text-align:right;font-weight:bold;">{ge} ge</span>' +
    '</div>';

  function _ldrBuildFreebieRows(list) {
    var s = '';
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var fl = _leaderboardFlag(e.flag);
      var geAmt = (e.freebie_ge != null) ? Math.round(e.freebie_ge) : '';
      s += LDR_FREEBIE_ROW_HTML.replace('{rank}', e.rank).replace('{flag}', fl).replace('{phone}', _ldrPhone(e.phone))
        .replace('{ge}', geAmt)
        .replace('{total}', e.freebie_ge != null ? e.freebie_ge : '')
        .replace('{mint}', e.mint_ge || 0).replace('{saved}', e.saved_ge || 0).replace('{nonai}', e.nonai_ge || 0)
        .replace('{dline}', e.dline_ge || 0);
    }
    return s;
  }

  // ★ 白嫖榜窗口切换（全部 / 近 30 天）：近 30 天榜按需计算（服务端 5 分钟缓存），切过去才拉
  var _ldrFbWin = 'all';
  function _ldrFbWinPaint() {
    var $w = document.getElementById('qqq-ldr-fbw');
    if (!$w) return;
    for (var i = 0; i < $w.children.length; i++) {
      var on = $w.children[i].getAttribute('data-fbw') === _ldrFbWin;
      $w.children[i].style.color = on ? '#b58900' : 'inherit';
      $w.children[i].style.opacity = on ? '1' : '0.45';
      $w.children[i].style.background = on ? 'rgba(181,137,0,0.12)' : 'transparent';
    }
  }
  function _ldrFbRender(allowFetch) {
    var $fb = document.getElementById('qqq-ldr-freebie');
    if (!$fb) return;
    if (_ldrFbWin === '30d') {
      var c30 = _ldrCache && _ldrCache.freebie30;
      if (c30 && c30.data) {
        $fb.innerHTML = _ldrBuildFreebieRows(c30.data);
        if (allowFetch && Date.now() - c30.ts > 30 * 60 * 1000 && !_ldrFetching) _ldrFetch(true);
      } else {
        $fb.innerHTML = _ldrLoadHtml();
        if (allowFetch && !_ldrFetching) _ldrFetch(false);
      }
      return;
    }
    var c = _ldrCache && _ldrCache.freebie;
    $fb.innerHTML = (c && c.data) ? _ldrBuildFreebieRows(c.data) : _ldrLoadHtml();
  }
  function _ldrFbErr() {
    if (_ldrFbWin !== '30d') return;
    if (_ldrCache && _ldrCache.freebie30) return;
    var $fb = document.getElementById('qqq-ldr-freebie');
    if ($fb) $fb.innerHTML = _ldrErrHtml();
  }
  function _ldrFbSetWin(w) {
    w = (w === '30d') ? '30d' : 'all';
    if (_ldrFbWin === w) return;
    _ldrFbWin = w;
    try { localStorage.setItem('qqq.ldr.fbw', w); } catch (e) { }
    _ldrFbWinPaint();
    _ldrFbRender(true);
  }

  // ★ 白嫖榜 hover 拆行（4.5.0i 唯一口径）：白嫖值 = 领到的 − 换特权 + 省下的
  var _$ldrFbTip = null;
  function _ldrFbTipShow(e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-fbt]') : null;
    if (!t) return;
    var total = parseFloat(t.getAttribute('data-fbt'));
    if (isNaN(total)) return;
    var mint = parseFloat(t.getAttribute('data-fbm')) || 0;
    var saved = parseFloat(t.getAttribute('data-fbs')) || 0;
    var nonai = parseFloat(t.getAttribute('data-fbn')) || 0;
    var dline = parseFloat(t.getAttribute('data-fbd')) || 0;   // 其中 D 线不限量（⊆ 省下的）
    if (nonai > mint) nonai = mint;   // min(铸币, 非AI支出)：免费 ge 换特权至多扣掉领到的那些
    if (!_$ldrFbTip) {
      _$ldrFbTip = document.createElement('div');
      _$ldrFbTip.style.cssText = 'position:fixed;z-index:99999;padding:7px 12px;font-size:12px;line-height:1.7;color:#93a1a1;background:rgba(0,0,0,0.92);border:1px solid #444;border-radius:4px;pointer-events:none;white-space:nowrap;display:none;font-variant-numeric:tabular-nums;';
      document.body.appendChild(_$ldrFbTip);
    }
    var row = function (label, val) {
      return '<div style="display:flex;justify-content:space-between;gap:18px;"><span>' + label + '</span><span style="color:#dcd8d0;">' + val + '</span></div>';
    };
    var h = '<div style="color:#859900;font-weight:bold;">' + _i18('login.lbr.fbTotal', '白嫖值') + ' ' + total.toFixed(2) + ' ge</div>';
    h += row(_i18('login.lbr.fbMint', '领到的'), '+ ' + mint.toFixed(2) + ' ge');
    h += row(_i18('login.lbr.fbSaved', '省下的'), '+ ' + saved.toFixed(2) + ' ge');
    if (dline > 0) h += row(_i18('login.lbr.fbDline', '其中 D 线不限量'), '+ ' + dline.toFixed(2) + ' ge');
    if (nonai > 0) h += row(_i18('login.lbr.fbNonAi', '换特权'), '− ' + nonai.toFixed(2) + ' ge');
    h += '<div style="margin-top:4px;padding-top:4px;border-top:1px solid rgba(147,161,161,0.28);font-size:11px;opacity:0.75;">' + _i18('login.lbr.fbNote', '平台白给你的总量 = 领到的 − 换特权 + 省下的') + '</div>';
    _$ldrFbTip.innerHTML = h;
    _$ldrFbTip.style.display = '';
    var rect = t.getBoundingClientRect();
    var w = _$ldrFbTip.offsetWidth || 190;
    _$ldrFbTip.style.left = Math.max(8, Math.min(rect.right - w, window.innerWidth - w - 8)) + 'px';
    _$ldrFbTip.style.top = (rect.bottom + 4) + 'px';
  }
  function _ldrFbTipHide(e) {
    var t = e && e.target && e.target.closest ? e.target.closest('[data-fbt]') : null;
    if (t && e.relatedTarget && t.contains(e.relatedTarget)) return;
    if (_$ldrFbTip) _$ldrFbTip.style.display = 'none';
  }

  // ★ 支出列 hover 拆行（service 已发 total_ge / card_ge）：支出 = AI 消费 + 卡支出
  var _$ldrSpTip = null;
  function _ldrSpTipShow(e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-sg]') : null;
    if (!t) return;
    var total = parseFloat(t.getAttribute('data-sg'));
    if (isNaN(total)) return;
    var card = parseFloat(t.getAttribute('data-sc')) || 0;
    if (card > total) card = total;
    var ai = total - card;
    if (!_$ldrSpTip) {
      _$ldrSpTip = document.createElement('div');
      _$ldrSpTip.style.cssText = 'position:fixed;z-index:99999;padding:7px 12px;font-size:12px;line-height:1.7;color:#93a1a1;background:rgba(0,0,0,0.92);border:1px solid #444;border-radius:4px;pointer-events:none;white-space:nowrap;display:none;font-variant-numeric:tabular-nums;';
      document.body.appendChild(_$ldrSpTip);
    }
    var row = function (label, val) {
      return '<div style="display:flex;justify-content:space-between;gap:18px;"><span>' + label + '</span><span style="color:#dcd8d0;">' + val + '</span></div>';
    };
    var h = '<div style="color:#b58900;font-weight:bold;">' + _i18('login.lbr.spend', '支出') + ' ' + total.toFixed(2) + ' ge</div>';
    h += row(_i18('login.lbr.spendAi', 'AI 消费'), ai.toFixed(2) + ' ge');
    if (card > 0) h += row(_i18('login.lbr.spendCard', '卡支出'), card.toFixed(2) + ' ge');
    _$ldrSpTip.innerHTML = h;
    _$ldrSpTip.style.display = '';
    var rect = t.getBoundingClientRect();
    var w = _$ldrSpTip.offsetWidth || 180;
    _$ldrSpTip.style.left = Math.max(8, Math.min(rect.right - w, window.innerWidth - w - 8)) + 'px';
    _$ldrSpTip.style.top = (rect.bottom + 4) + 'px';
  }
  function _ldrSpTipHide(e) {
    var t = e && e.target && e.target.closest ? e.target.closest('[data-sg]') : null;
    if (t && e.relatedTarget && t.contains(e.relatedTarget)) return;
    if (_$ldrSpTip) _$ldrSpTip.style.display = 'none';
  }

  // ★ F110: 本周（未决算）实时榜 —— 两行式行（第二行 = 返现实时预计；第 1~10 名才有）
  function _ldrFmtGe(s) {
    var n = parseFloat(s);
    if (isNaN(n)) return s || '';
    if (n <= 0) return '0';
    return n >= 100 ? n.toFixed(0) : n.toFixed(2);
  }

  function _ldrBuildCurrentRows(list) {
    if (!list) return '<div style="color:var(--text-dim,#888);padding:16px;text-align:center;font-size:12px;">' + _i18('login.lbr.prep', '数据准备中') + '</div>';
    if (!list.length) return '<div style="color:var(--text-dim,#888);padding:16px;text-align:center;font-size:12px;">' + _i18('login.lbr.noJoin', '本周暂无参与') + '</div>';
    var s = '';
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      var lvNum = parseFloat(e.level_str);
      var lvDisplay = isNaN(lvNum) ? e.level_str : lvNum.toFixed(4);
      var fl = _leaderboardFlag(e.flag);
      var refundLine = '';
      if (e.refund_ge !== undefined && e.refund_ge !== null && e.refund_ge !== '') {
        refundLine = '<div style="display:flex;justify-content:flex-end;gap:6px;font-size:11px;padding-right:2px;margin-top:1px;">'
          + '<span style="color:var(--text-dim,#888);">' + _i18('login.lbr.rate', '返 {p}%', { p: (e.rate_bp ? e.rate_bp / 100 : 0) }) + '</span>'
          + '<span style="color:#b58900;font-weight:bold;">' + _ldrFmtGe(e.refund_ge) + 'ge</span></div>';
      }
      var rowStyle = 'padding:4px 1px;' + (e.me ? 'background:rgba(181,137,0,0.10);border-radius:3px;' : '');
      s += '<div style="' + rowStyle + '">'
        + '<div style="display:flex;align-items:center;font-size:12px;gap:6px;">'
        + '<span style="width:24px;color:var(--text-dim,#888);text-align:right;">#' + e.rank + '</span>'
        + '<span style="width:18px;">' + fl + '</span>'
        + '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' + (e.me ? 'font-weight:bold;' : '') + '">' + _ldrPhone(e.phone) + '</span>'
        + _ldrSpendHtml(e)
        + '<span style="min-width:70px;text-align:right;font-weight:bold;">Lv' + _ldrLvHtml(lvDisplay) + '</span>'
        + '</div>' + refundLine + '</div>';
    }
    return s;
  }

  function _ldrBuildCurrentMe(m) {
    if (!m) return _i18('login.lbr.meNone', '我的：本周未参赛');
    var lvNum = parseFloat(m.level_str);
    var lvDisplay = isNaN(lvNum) ? m.level_str : lvNum.toFixed(4);
    var base = _i18('login.lbr.me', '我的：第 {rank} 名 · Lv {lv}', { rank: m.rank, lv: _ldrLvHtml(lvDisplay) });
    if (m.rank <= 10 && m.refund_ge !== undefined && m.refund_ge !== null && m.refund_ge !== '') {
      return base + ' · ' + _i18('login.lbr.meEst', '预计返 {v}', { v: '<b style="color:#b58900;">' + _ldrFmtGe(m.refund_ge) + 'ge</b>' });
    }
    if (m.rank <= 10) return base + ' · ' + _i18('login.lbr.meSettle', '结算日按名次返还');
    return base + ' · ' + _i18('login.lbr.meOut', '未入前 10（无返现）');
  }

  // ★ F114: 本周榜剩余时间倒计时 + 赛季进度条（与 solar 同款：距结算 XhYm（不写秒）· 赛季已过 N%）
  var _ldrCdTimer = null;
  function _ldrSeasonBounds() { // [start, end) = 本周一 00:00 → 下周一 00:00（UTC; 与服务器赛季界同源）
    var d = new Date();
    var day = (d.getUTCDay() + 6) % 7;
    var mon = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * 86400000;
    return { start: mon, end: mon + 7 * 86400000 };
  }
  function _ldrFmtCd(ms) {
    var s2 = Math.max(0, Math.floor(ms / 1000));
    var dd = Math.floor(s2 / 86400); s2 -= dd * 86400;
    var hh = Math.floor(s2 / 3600); s2 -= hh * 3600;
    var mm = Math.floor(s2 / 60);
    if (dd > 0) return dd + 'd' + hh + 'h' + mm + 'm';
    if (hh > 0) return hh + 'h' + mm + 'm';
    return mm + 'm';
  }
  function _ldrTickCd() {
    var cd = document.getElementById('qqq-ldr-current-cd');
    var bar = document.getElementById('qqq-ldr-current-bar');
    if (!cd || !bar) return;
    var b = _ldrSeasonBounds(), now = Date.now();
    var frac = Math.max(0, Math.min(1, (now - b.start) / (b.end - b.start)));
    bar.style.width = (frac * 100).toFixed(2) + '%';
    var left = b.end - now;
    cd.textContent = left > 0
      ? _i18('login.lbr.cd', '距结算 {cd}（UTC 周一）· 赛季已过 {pct}%', { cd: _ldrFmtCd(left), pct: Math.round(frac * 100) })
      : _i18('login.lbr.settling', '结算处理中……');
  }

  function _ldrErrHtml() { return '<div style="color:var(--text-dim,#888);padding:20px;text-align:center;">' + _i18('login.lbr.err', '加载失败') + '</div>'; }
  function _ldrLoadHtml() { return '<div style="color:var(--text-dim,#888);padding:20px;text-align:center;">' + _i18('login.lbr.load', '加载中...') + '</div>'; }

  function _ldrClose() {
    if (_$ldrOverlay) _$ldrOverlay.style.display = 'none';
    if (_ldrCdTimer) { clearInterval(_ldrCdTimer); _ldrCdTimer = null; }
  }

  // 后台静默拉取（不显示 loading，不覆盖已有内容）
  function _ldrFetch(silent) {
    if (_ldrFetching) return;
    _ldrFetching = true;
    var token = _authData && _authData.token ? _authData.token : '';
    var $left = document.getElementById('qqq-ldr-left');
    var $right = document.getElementById('qqq-ldr-right');
    var $cur = document.getElementById('qqq-ldr-current');
    var $curMe = document.getElementById('qqq-ldr-current-me');
    var seasonId = _getCurrentSeasonId();

    _apiFetch('/qqq/leaderboard' + (_ldrFbWin === '30d' ? '?fbw=30d' : ''), {
      headers: { 'Authorization': 'Bearer ' + token }
    }).then(function (r) { return r ? r.json() : null; }).then(function (d) {
      if (d && d.ok) {
        var nc = _ldrCache || {};
        nc.freebie = { data: d.freebie, seasonId: seasonId, ts: Date.now() };
        nc.all_time = { data: d.all_time, seasonId: seasonId, ts: Date.now() };
        nc.last_season = { data: d.last_season, seasonId: seasonId, ts: Date.now() };
        nc.current = { data: d.current, me: d.current_me, seasonId: seasonId, ts: Date.now() };
        if (d.freebie_30) nc.freebie30 = { data: d.freebie_30, seasonId: seasonId, ts: Date.now() };
        _ldrCache = nc;
        // 非静默模式 OR 面板仍开着 → 渲染
        if (!silent || (_$ldrOverlay && _$ldrOverlay.style.display !== 'none')) {
          _ldrSyncCurSub();
          if ($cur) $cur.innerHTML = _ldrBuildCurrentRows(d.current);
          if ($curMe) $curMe.innerHTML = _ldrBuildCurrentMe(d.current_me);
          _ldrFbRender(false);
          if ($left) $left.innerHTML = _ldrBuildRows(d.all_time);
          if ($right) $right.innerHTML = _ldrBuildRows(d.last_season);
        }
      } else if (!silent) {
        if ($left) $left.innerHTML = _ldrErrHtml();
        _ldrFbErr();
      }
    }).catch(function () {
      if (!silent && $left) $left.innerHTML = _ldrErrHtml();
      if (!silent) _ldrFbErr();
    }).finally(function () {
      _ldrFetching = false;
    });
  }

  // 构建排行榜头部：个人赛季统计
  function _ldrUpdateHeader() {
    var $hdr = document.getElementById('qqq-ldr-header-text');
    if (!$hdr) return;
    var d = _lvData;
    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var titleClr = isDark ? '#dcd8d0' : '#656360';

    // 上周最终等级（服务端直出真实 LV，刻度统一后不再 ×10），4 位小数
    var lastLv = (d && typeof d.last_season_level === 'number' && d.last_season_level > 0)
      ? _ldrLvHtml('lv' + d.last_season_level.toFixed(4)) : '--';
    // 本周基座升高 = 上周等级 ÷ 10（归一：金额与旧版恒等），四舍五入 1 位小数
    var baseRise = (d && typeof d.last_season_level === 'number' && d.last_season_level > 0)
      ? (d.last_season_level / 10).toFixed(1) : '--';
    // 预计下周基座升高 = 本周（消费 + 陪伴折算）÷ 100，1 位小数
    var projected = '--';
    if (d && d.total_consumed_ge) {
      var totalGe = parseFloat(d.total_consumed_ge) || 0;
      var compGe = parseFloat(d.companion_ge) || 0;
      if (totalGe + compGe > 0) {
        projected = ((totalGe + compGe) / 100).toFixed(1);
      }
    }

    $hdr.innerHTML = _i18('login.lbr.header', '我上周最终等级: {last}，本周基座升高: {rise}。 预计下周基座将升高: {proj}', {
      last: '<b>' + lastLv + '</b>',
      rise: '<b style="color:#b58900;">' + baseRise + 'ge</b>',
      proj: '<b style="color:#b58900;">' + projected + 'ge</b>'
    })
      + '<span id="qqq-ldr-help" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:22px;margin-left:8px;position:relative;vertical-align:middle;font-size:13px;font-weight:bold;border:1px solid var(--border-color,#555);border-radius:3px;padding:0 6px;pointer-events:auto;top:-1px;">?</span>'
      + '<a id="qqq-ldr-history" href="' + LDR_HISTORY_URL + '" style="margin-left:160px;font-size:12.5px;color:var(--blue,#268bd2);text-decoration:none;white-space:nowrap;vertical-align:middle;position:relative;top:-1px;">' + _i18('login.lbr.history', '历史赛季') + '</a>';

    // ★ 绑定 help tooltip
    var $help = document.getElementById('qqq-ldr-help');
    if ($help) {
      $help.addEventListener('mouseenter', _ldrHelpShow);
      $help.addEventListener('mousemove', _ldrHelpShow);
      $help.addEventListener('mouseleave', _ldrHelpHide);
    }

    // ★ 历史赛季外链：官网赛季页（header innerHTML 每次重建 → 重新绑定；文案随每次打开当前语言）
    var $hist = document.getElementById('qqq-ldr-history');
    if ($hist) {
      $hist.addEventListener('mouseenter', function () { $hist.style.textDecoration = 'underline'; });
      $hist.addEventListener('mouseleave', function () { $hist.style.textDecoration = 'none'; });
      $hist.addEventListener('click', function (e) {
        e.preventDefault();
        try {
          if (window.qqqideBridge && window.qqqideBridge.shell && window.qqqideBridge.shell.openExternal) {
            window.qqqideBridge.shell.openExternal(LDR_HISTORY_URL);
          } else {
            window.open(LDR_HISTORY_URL, '_blank');
          }
        } catch (err) { /* ignore */ }
      });
    }
  }

  // 免费预算规则 tooltip
  var _$ldrHelpTip = null;
  function _ldrHelpShow(e) {
    if (!_$ldrHelpTip) {
      _$ldrHelpTip = document.createElement('div');
      _$ldrHelpTip.style.cssText = 'position:fixed;z-index:99999;padding:12px 16px;font-size:13px;line-height:1.7;color:#93a1a1;background:rgba(0,0,0,0.92);border:1px solid #444;border-radius:4px;pointer-events:none;white-space:pre-wrap;max-width:400px;display:none;font-family:sans-serif,Segoe UI Emoji,Apple Color Emoji,Noto Color Emoji,qd-emoji;';
      document.body.appendChild(_$ldrHelpTip);
    }
    var rect = e && e.target ? e.target.getBoundingClientRect() : null;
    if (!rect) return;
    var _b = function (s) { return '<b>' + s + '</b>'; };
    _$ldrHelpTip.innerHTML =
      '<b style="color:#b58900;">' + _i18('login.lvRules.title', '等级及免费额度规则') + '</b><br><br>'
      + _i18('login.lvRules.periods', '一周共 13 个免费时段：') + '<br>'
      + '• ' + _i18('login.lvRules.p1', '周一至周六 × 12 个 2 小时段') + '<br>'
      + '• ' + _i18('login.lvRules.p2', '周日 × 1 个 24 小时段') + '<br><br>'
      + _b(_i18('login.lvRules.perCap', '每个时段的免费额度')) + '<br>'
      + _i18('login.lvRules.capFormula', '= 随机值（最大 1000 ge）+ {base}', { base: _b(_i18('login.lvRules.base', '本周基座')) }) + '<br><br>'
      + _i18('login.lvRules.season', 'UTC 时间一周作为一个赛季，') + '<br>'
      + _i18('login.lvRules.seasonEg', '例如：2026_28W1 代表 2026 年第 28 周，') + '<br>'
      + _i18('login.lvRules.seasonEg2', '其对应总观历史滴第一个赛季即：W1。') + '<br><br>'
      + _i18('login.lvRules.baseDecide', '{base} 由上赛季最终等级决定：', { base: _b(_i18('login.lvRules.base', '本周基座')) }) + '<br>'
      + _i18('login.lvRules.baseFormula', '基座 = 上赛季（消费 + 陪伴折算）÷ 100') + '<br>'
      + _i18('login.lvRules.baseEg', '若上赛季消费 100 ge → 本周基座 = 1') + '<br><br>'
      + '• ' + _i18('login.lvRules.monSat', '周一至周六：随机 + 基座 × 1') + '<br>'
      + '• ' + _i18('login.lvRules.sun', '周日：随机 + 基座 × 2（双倍）') + '<br><br>'
      + _i18('login.lvRules.levelDecide', '{level} = （消费 + 陪伴折算）÷ 10', { level: _b(_i18('login.lvRules.level', '等级')) }) + '<br>'
      + _i18('login.lvRules.comp', '陪伴折算：每 24 小时 = 1 级') + '<br>'
      + _i18('login.lvRules.nextBaseDecide', '{nb} = 本周（消费 + 陪伴折算）÷ 100', { nb: _b(_i18('login.lvRules.nextBase', '预计下周基座')) });
    _$ldrHelpTip.style.left = (rect.left + rect.width / 2 - 200) + 'px';
    _$ldrHelpTip.style.top = (rect.bottom + 4) + 'px';
    _$ldrHelpTip.style.display = '';
  }
  function _ldrHelpHide() {
    if (_$ldrHelpTip) _$ldrHelpTip.style.display = 'none';
  }

  // ★ 本周榜副标题：赛季号现算（累计序号 + 1）——跨 UTC 周自动滚动，禁写死季号
  function _ldrSyncCurSub() {
    var $sub = document.getElementById('qqq-ldr-cur-sub');
    if (!$sub) return;
    var n = _seasonNo();
    $sub.innerHTML = n > 0
      ? _i18('login.lbr.currentSub', '赛季{n} · 未决算（前十名将返还5%~20%）', { n: n })
      : _i18('login.lbr.currentSubNoSeason', '未决算（前十名将返还5%~20%）');
  }

  function _ldrOpen() {
    if (_$ldrOverlay && _$ldrOverlay.style.display !== 'none') { _ldrClose(); return; }
    var token = _authData && _authData.token ? _authData.token : '';
    if (!token) return;

    _initLdr();
    _ldrUpdateHeader();
    _ldrSyncCurSub();
    var $freebie = document.getElementById('qqq-ldr-freebie');
    var $left = document.getElementById('qqq-ldr-left');
    var $right = document.getElementById('qqq-ldr-right');
    var $cur = document.getElementById('qqq-ldr-current');
    var $curMe = document.getElementById('qqq-ldr-current-me');
    _$ldrOverlay.style.display = '';
    _ldrFbWinPaint();
    // ★ F114: 本周榜倒计时/进度条节拍（弹窗开启期间 1s 一跳; 关闭即停）
    if (_ldrCdTimer) { clearInterval(_ldrCdTimer); }
    _ldrCdTimer = setInterval(function () { try { _ldrTickCd(); } catch (e) { } }, 1000);
    _ldrTickCd();

    var seasonId = _getCurrentSeasonId();
    var hasCache = _ldrCache && _ldrCache.all_time && _ldrCache.all_time.seasonId === seasonId;

    if (hasCache) {
      // ★ 同赛季命中 → 即时渲染缓存，零闪烁
      if ($cur) $cur.innerHTML = _ldrBuildCurrentRows(_ldrCache.current ? _ldrCache.current.data : null);
      if ($curMe) $curMe.innerHTML = _ldrBuildCurrentMe(_ldrCache.current ? _ldrCache.current.me : null);
      _ldrFbRender(true);
      if ($left) $left.innerHTML = _ldrBuildRows(_ldrCache.all_time.data);
      if ($right) $right.innerHTML = _ldrBuildRows(_ldrCache.last_season.data);
      // 三榜超过 30 分钟 / 本周竞技榜超过 60 秒 → 后台静默刷新
      if (Date.now() - _ldrCache.all_time.ts > 30 * 60 * 1000
        || (_ldrCache.current && Date.now() - _ldrCache.current.ts > 60 * 1000)) {
        _ldrFetch(true);
      }
    } else {
      // ★ 无缓存或跨赛季 → 显示加载中，拉取新数据
      if ($cur) $cur.innerHTML = _ldrLoadHtml();
      if ($curMe) $curMe.innerHTML = '';
      if ($freebie) $freebie.innerHTML = _ldrLoadHtml();
      if ($left) $left.innerHTML = _ldrLoadHtml();
      if ($right) $right.innerHTML = _ldrLoadHtml();
      _ldrFetch(false);
    }
  }

  var _ldrInited = false;
  function _initLdr() {
    if (_ldrInited) return;
    _ldrInited = true;
    try { if (localStorage.getItem('qqq.ldr.fbw') === '30d') _ldrFbWin = '30d'; } catch (e) { }
    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var bg = isDark ? '#1e1e1e' : '#fdf6e3';
    var border = isDark ? '#333' : '#d3c6aa';
    var titleClr = isDark ? '#dcd8d0' : '#656360';

    _$ldrOverlay = document.createElement('div');
    _$ldrOverlay.className = 'qqq-ldr-overlay';
    _$ldrOverlay.style.cssText = 'display:none;position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.45);z-index:9998;';
    _$ldrOverlay.addEventListener('click', function (e) { if (e.target === _$ldrOverlay) _ldrClose(); });

    _$ldrPanel = document.createElement('div');
    _$ldrPanel.className = 'qqq-ldr-panel';
    _$ldrPanel.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:1120px;max-width:94vw;max-height:80vh;overflow-y:auto;z-index:9999;border-radius:6px;box-shadow:0 8px 32px rgba(0,0,0,0.35);background:' + bg + ';';
    _$ldrPanel.innerHTML =
      '<div style="display:flex;align-items:center;padding:12px 16px;border-bottom:1px solid ' + border + ';">' +
      '<span id="qqq-ldr-header-text" style="font-size:13px;color:' + titleClr + ';"></span>' +
      '</div>' +
      '<div style="display:flex;min-height:300px;">' +
      '<div style="flex:1;padding:10px 12px;border-right:1px solid ' + border + ';">' +
      '<div style="display:flex;align-items:center;font-size:13px;font-weight:bold;color:' + titleClr + ';margin-bottom:8px;">' + _qIco('gift') + _i18('login.lbr.freebie', '白嫖榜') +
      '<span id="qqq-ldr-fbw" style="margin-left:auto;font-size:10.5px;font-weight:normal;white-space:nowrap;display:flex;gap:2px;">' +
      '<span data-fbw="all" style="cursor:pointer;padding:1px 5px;border-radius:3px;">' + _i18('login.lbr.fbAll', '全部') + '</span>' +
      '<span data-fbw="30d" style="cursor:pointer;padding:1px 5px;border-radius:3px;">' + _i18('login.lbr.fb30', '近 30 天') + '</span>' +
      '</span></div>' +
      '<div id="qqq-ldr-freebie"></div></div>' +
      '<div style="flex:1;padding:10px 12px;border-right:1px solid ' + border + ';">' +
      '<div style="font-size:13px;font-weight:bold;color:' + titleClr + ';margin-bottom:8px;">' + _qIco('trophy') + _i18('login.lbr.allTime', '历史总排行') + '</div>' +
      '<div id="qqq-ldr-left"></div></div>' +
      '<div style="flex:1;padding:10px 12px;border-right:1px solid ' + border + ';">' +
      '<div style="font-size:13px;font-weight:bold;color:' + titleClr + ';margin-bottom:8px;">' + _qIco('calendar') + _i18('login.lbr.lastSeason', '上赛季排行') + '</div>' +
      '<div id="qqq-ldr-right"></div></div>' +
      '<div style="flex:1.05;padding:10px 12px;">' +
      '<div style="font-size:13px;font-weight:bold;color:' + titleClr + ';margin-bottom:2px;">' + _qIco('tier') + _i18('login.lbr.current', '本周排行') + '</div>' +
      '<div id="qqq-ldr-cur-sub" style="font-size:10.5px;color:' + titleClr + ';opacity:0.72;margin-bottom:8px;"></div>' +
      '<div id="qqq-ldr-current"></div>' +
      '<div id="qqq-ldr-current-me" style="margin-top:6px;padding-top:6px;border-top:1px dashed ' + border + ';font-size:11.5px;color:' + titleClr + ';line-height:1.6;"></div>' +
      '<div id="qqq-ldr-current-cd" style="margin-top:7px;font-size:11px;color:' + titleClr + ';opacity:0.85;"></div>' +
      '<div style="height:4px;background:' + (isDark ? '#3a3a3a' : '#e8e6df') + ';border-radius:2px;margin-top:4px;overflow:hidden;"><i id="qqq-ldr-current-bar" style="display:block;height:100%;width:0;background:#e8a100;transition:width 0.5s linear;"></i></div>' +
      '</div>' +
      '</div>';
    _$ldrOverlay.appendChild(_$ldrPanel);
    document.body.appendChild(_$ldrOverlay);
    var $fbList = document.getElementById('qqq-ldr-freebie');
    if ($fbList) {
      $fbList.addEventListener('mouseover', _ldrFbTipShow);
      $fbList.addEventListener('mouseout', _ldrFbTipHide);
    }
    var $fbw = document.getElementById('qqq-ldr-fbw');
    if ($fbw) {
      $fbw.addEventListener('click', function (e) {
        var t = e.target && e.target.closest ? e.target.closest('[data-fbw]') : null;
        if (t) _ldrFbSetWin(t.getAttribute('data-fbw'));
      });
      _ldrFbWinPaint();
    }
    // 支出列 hover 拆行（四列同挂——绑定在面板体上，列表重绘不用重绑）
    if (_$ldrPanel) { _$ldrPanel.addEventListener('mouseover', _ldrSpTipShow); _$ldrPanel.addEventListener('mouseout', _ldrSpTipHide); }
  }

  // ── ★ 身份链 B+：显式授权屏（账号落盘的唯一入口）──
  //   浏览器里已登录的是谁，不再由浏览器静默决定：尾号/设备/来源先摆在人眼前，
  //   【就是它】才落盘；【换账号】= 丢弃 + 服务端吊销 + 强制验证码。
  var _confirmOverlay = null;
  var _confirmOpenTs = 0;
  var _lastPending = null;
  // ★ 一次性门：两个钮都只能被真正点一次（双击 = 第二次拿到 false 会误报「已失效」）
  var _confirmBusy = false;
  // ★ 键盘：Enter=就是它 / Esc=只收起（不吊销、不作废 —— 吊销是一次不可逆的服务端动作，误触代价太高）
  var _confirmKeyHandler = null;
  // ★ 已被用户主动收起的那一批 pending 时刻（同一批不再自动弹回；新的一批照常弹）
  var _confirmDismissedTs = 0;

  function _closeConfirmPanel() {
    if (_confirmKeyHandler) {
      try { document.removeEventListener('keydown', _confirmKeyHandler, true); } catch (e) { }
      _confirmKeyHandler = null;
    }
    if (_confirmOverlay) { try { _confirmOverlay.remove(); } catch (e) { } _confirmOverlay = null; }
    _confirmOpenTs = 0;
  }

  // Esc = 只拆屏：待确认仍在主进程手里（再点登录即开新的一批），绝不在这里替用户吊销凭据
  function _dismissConfirmPanel() {
    if (_lastPending) _confirmDismissedTs = _lastPending.ts;
    _closeConfirmPanel();
  }

  // 收口：任何来源的 pending 变更都走这里（true 弹屏，false 拆屏）
  function _setPending(p) {
    _confirmBusy = false;
    _lastPending = p || null;
    if (!p) { _confirmDismissedTs = 0; _closeConfirmPanel(); return; }
    if (_confirmDismissedTs === p.ts) return;   // 这批已被用户收起 → 不再自动弹（等新一批 / 点登录重新发起）
    _showConfirmPanel(p);
  }

  function _showConfirmPanel(p) {
    if (!p) return;
    if (_confirmOverlay && _confirmOpenTs === p.ts) return;   // 幂等：同一批 pending 不反复弹
    // 多窗口：只在发起登录的窗 / 正在看的窗里弹，其余窗口不重叠打扰
    if (!_loginActive && !document.hasFocus()) return;
    _closeConfirmPanel();

    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var bg = isDark ? '#1e1e1e' : '#fdf6e3';
    var border = isDark ? '#333' : '#d3c6aa';
    var clr = isDark ? '#dcd8d0' : '#656360';
    var dim = isDark ? '#8a8a8a' : '#8b8680';
    var tail = p.phoneTail || (p.phone ? String(p.phone).slice(-4) : '');
    var rowCss = 'display:flex;justify-content:space-between;align-items:baseline;gap:18px;padding:8px 0;border-bottom:1px dashed ' + border + ';font-size:13px;';
    var kCss = 'color:' + dim + ';flex:0 0 auto;';
    var vCss = 'color:' + clr + ';text-align:right;word-break:break-all;';

    var ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:10050;';
    var pn = document.createElement('div');
    pn.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:420px;max-width:92vw;border-radius:6px;box-shadow:0 8px 32px rgba(0,0,0,0.35);background:' + bg + ';border:1px solid ' + border + ';padding:18px 20px 16px;font-family:inherit;';
    pn.innerHTML =
      '<div style="font-size:15px;font-weight:600;color:' + clr + ';margin-bottom:2px;">' + _i18('login.confirm.title', '确认要登录这个账号吗？') + '</div>' +
      '<div style="font-size:12px;color:' + dim + ';margin-bottom:12px;">' + _i18('login.confirm.sub', '浏览器里已登录的不是你？现在就能换。') + '</div>' +
      '<div style="' + rowCss + '"><span style="' + kCss + '">' + _i18('login.confirm.account', '账号') + '</span><span style="' + vCss + '">' + (tail ? '尾号 ' + tail : '—') + '</span></div>' +
      '<div style="' + rowCss + '"><span style="' + kCss + '">' + _i18('login.confirm.device', '设备') + '</span><span style="' + vCss + '">' + (p.deviceName || '—') + ' ' + _i18('login.confirm.thisMachine', '（本机）') + '</span></div>' +
      '<div style="' + rowCss + 'border-bottom:none;"><span style="' + kCss + '">' + _i18('login.confirm.origin', '来源') + '</span><span style="' + vCss + '">' + (p.origin || '—') + '</span></div>' +
      '<div style="font-size:11.5px;color:' + dim + ';line-height:1.6;margin:10px 0 14px;">' + _i18('login.confirm.note', '换账号将吊销本次这个账号并可重新输入验证码登录。') + '</div>' +
      '<div style="display:flex;justify-content:flex-end;gap:10px;">' +
      '<button data-act="reject" style="padding:8px 16px;font-size:13px;border-radius:3px;cursor:pointer;border:1px solid ' + border + ';background:transparent;color:' + clr + ';">' + _i18('login.confirm.reject', '不是它，换账号') + '</button>' +
      '<button data-act="confirm" style="padding:8px 20px;font-size:13px;border-radius:3px;cursor:pointer;border:1px solid #e8a100;background:#e8a100;color:#fff;font-weight:600;">' + _i18('login.confirm.ok', '就是它') + '</button>' +
      '</div>';
    ov.appendChild(pn);
    document.body.appendChild(ov);
    _confirmOverlay = ov;
    _confirmOpenTs = p.ts;

    var br = window.qqqideBridge && window.qqqideBridge.auth;
    var _btnOk = pn.querySelector('[data-act="confirm"]');
    var _btnNo = pn.querySelector('[data-act="reject"]');
    // ★ 键盘：Enter=确认 / Esc=收起 / Tab 在两钮间循环（焦点不跑出弹框）
    _confirmKeyHandler = function (e) {
      if (!_confirmOverlay) return;
      var k = e.key;
      if (k === 'Escape') { e.preventDefault(); e.stopPropagation(); _dismissConfirmPanel(); return; }
      if (k === 'Enter') {
        // 焦点在按钮上时浏览器自己会发 click（别重复触发）；否则 Enter 等价于点「就是它」
        if (document.activeElement === _btnOk || document.activeElement === _btnNo) return;
        e.preventDefault(); e.stopPropagation();
        if (!_confirmBusy) _btnOk.click();
        return;
      }
      if (k === 'Tab') {
        e.preventDefault(); e.stopPropagation();
        if (document.activeElement === _btnOk) _btnNo.focus(); else _btnOk.focus();
      }
    };
    document.addEventListener('keydown', _confirmKeyHandler, true);
    try { _btnOk.focus(); } catch (e) { }
    _btnOk.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (_confirmBusy) return;
      _confirmBusy = true;
      _closeConfirmPanel();
      if (!br || !br.confirmPending) return;
      br.confirmPending().then(function (ok) {
        if (!ok) {
          // ★ 死人待确认：主进程已经没了这份凭据——本地也必须清，否则下次窗口获焦会把幽灵屏又弹出来
          _lastPending = null;
          if (window.qqqideQoast) window.qqqideQoast.show(_i18('login.confirm.gone', '登录信息已失效，请重新登录'), { duration: 4000, type: 'error' });
        }
      }).catch(function () { });
    });
    _btnNo.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (_confirmBusy) return;
      _confirmBusy = true;
      _closeConfirmPanel();
      if (!br || !br.rejectPending) return;
      br.rejectPending().then(function (ok) {
        // ★ 同上：false = 主进程已无待确认（换账号没发出）——禁留幽灵屏
        if (!ok) _lastPending = null;
      }).catch(function () { _lastPending = null; });
    });
  }

  // 窗口拿到焦点后补弹（启动那一瞬可能还没焦点；已被 Esc 收起的同一批不再弹回）
  window.addEventListener('focus', function () {
    if (_lastPending && _lastPending.ts !== _confirmDismissedTs) _showConfirmPanel(_lastPending);
  });

  // ── 登录态通知（主进程一次性提示，按 ts 去重）──
  //   sessionExpired = 服务端判凭据已死（设备被吊销 / token 无效）→ 必须重新登录
  //   persistFailed  = 登录态写不进本机安全存储（钥匙串不可用）→ 重启后会掉登录
  var _lastNoticeTs = 0;
  var _expiredShownAt = 0;
  var _expiredQoast = null;
  function _promptSessionExpired() {
    // ★ 先告知主进程（唯一状态真相）——本地登出由它执行，渲染层只当信使
    try {
      var _brA = window.qqqideBridge && window.qqqideBridge.auth;
      if (_brA && _brA.invalidate) { var _p = _brA.invalidate(); if (_p && _p.catch) _p.catch(function () { }); }
    } catch (e) { }
    var now = Date.now();
    if (now - _expiredShownAt < 60000) return;   // 60s 防抖：401 风暴雨点不漏、也不刷屏
    _expiredShownAt = now;
    if (_expiredQoast) { try { _expiredQoast.dismiss(); } catch (e) { } _expiredQoast = null; }
    if (!window.qqqideQoast) return;
    _expiredQoast = window.qqqideQoast.show(_i18('login.sessionExpired', '本机登录凭证已失效，请重新登录'), {
      duration: 0,
      type: 'error',
      action: {
        label: _i18('login.sessionExpiredBtn', '重新登录'),
        onClick: function () { _expiredQoast = null; _doLogin().catch(function () { }); }
      }
    });
  }
  function _handleAuthNotice(snap) {
    var n = snap && snap.notice;
    if (!n || !n.ts || n.ts === _lastNoticeTs) return;
    _lastNoticeTs = n.ts;
    if (n.code === 'sessionExpired') { _promptSessionExpired(); return; }
    if (n.code === 'persistFailed' && window.qqqideQoast) {
      window.qqqideQoast.show(
        _i18('login.persistFailed', '登录状态无法保存到本机（系统安全存储不可用），重启后需要重新登录'),
        { duration: 8000, type: 'error' });
    }
  }

  // ── 登录流程（外部浏览器主通道 + 主进程轮询回执 + OS协议回调兼底）──
  // ★ 2026-07-31 F34 简化：砍掉渲染层轮询（主进程 auth-brain 已有轮询），
  //   砍掉 BrowserWindow 分支。唯二通道：OS 协议回调 + 主进程轮询。
  var _loginActive = false;
  var _loginCleanup = null;
  var _loginUrl = '';
  // ★ 手动登录（登录钮右键）的等待窗 = 一次登录会话的寿命（主进程同档 10min）。
  //   左键的 120s 不够：用户要切到另一个浏览器、可能要输验证码；且 120s 一收尾就退订广播，
  //   晚到的待确认会当场变成幽灵（客户端什么也不显示）。
  var MANUAL_WAIT_MS = 600000;

  // 写剪贴板（唯一入口：手动登录 / 复制链接 qoast 共用）；返回链接是否真的交出去了
  function _copyText(text) {
    if (!text) return false;
    try {
      var cl = window.qqqideBridge && window.qqqideBridge.clipboard;
      if (cl && cl.writeText) {
        var pr = cl.writeText(text);
        // 壳层拒绝（剪贴板被占/通道异常）也必须上屏——禁假手成功
        if (pr && pr.catch) {
          pr.catch(function (e) {
            console.warn('[login] clipboard write rejected:', e && e.message);
            window.qqqideQoast && window.qqqideQoast.show(_i18('login.copyFail', '\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u518D\u8BD5\u4E00\u6B21'), { duration: 4000, type: 'error' });
          });
        }
        return true;
      }
    } catch (e) { console.warn('[login] clipboard write failed:', e && e.message); }
    return false;
  }

  async function _doLogin(opts) {
    var manual = !!(opts && opts.manual);
    if (_loginActive) {
      if (manual) {
        // 已经有一次登录在等：再复制同一条（★ 禁新建会话——那会让用户手里那份链接当场变成死链）
        console.log('[login] already active → copy the same link again');
        var _ok = _copyText(_loginUrl);
        if (window.qqqideQoast) {
          window.qqqideQoast.show(
            _ok ? _i18('login.linkCopied', '\u94FE\u63A5\u5DF2\u590D\u5236\uFF0C\u8BF7\u7C98\u8D34\u5230\u6D4F\u89C8\u5668\u5730\u5740\u680F') : _i18('login.copyFail', '\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u518D\u8BD5\u4E00\u6B21'),
            _ok ? { duration: 3000 } : { duration: 4000, type: 'error' });
        }
        return null;
      }
      console.log('[login] already active, re-opening browser');
      if (window.qqqideBridge && window.qqqideBridge.shell && _loginUrl) {
        window.qqqideBridge.shell.openExternal(_loginUrl);
      }
      return null;
    }
    _loginActive = true;
    _updateLoginButtonState(true);

    var bridge = window.qqqideBridge && window.qqqideBridge.auth;
    if (!bridge) {
      console.warn('[login] auth bridge not available');
      _loginActive = false;
      _updateLoginButtonState(false);
      return null;
    }

    var _qoast = null;
    var _qoastTimer = null;
    var _loginTimeout = null;

    function _finishLogin() {
      _loginActive = false;
      _loginCleanup = null;
      _updateLoginButtonState(false);
      if (_qoastTimer) { clearTimeout(_qoastTimer); _qoastTimer = null; }
      if (_loginTimeout) { clearTimeout(_loginTimeout); _loginTimeout = null; }
    }
    _loginCleanup = _finishLogin;

    // ★ 监听主进程广播 → 待确认 / 已登录
    var _authUnsub = bridge.onAuthChanged(function (snap) {
      if (snap && snap.pending) {
        // ★ 身份链 B+：拿到账号 ≠ 登录完成——先把人拉进确认屏，本窗的等待态当场结束
        console.log('[login] auth changed → pending confirmation');
        if (_qoast) { _qoast.dismiss(); _qoast = null; }
        if (typeof _authUnsub === 'function') _authUnsub();
        _finishLogin();
        _setPending(snap.pending);
        return;
      }
      if (snap && snap.loggedIn) {
        console.log('[login] auth changed → logged in');
        if (_qoast) { _qoast.dismiss(); _qoast = null; }
        if (typeof _authUnsub === 'function') _authUnsub();
        _finishLogin();
      }
    });

    // ★ 显示复制链接 qoast（永久，含「复制登录链接」按钮）
    function _ensureCopyQoast(msg) {
      if (_qoast) return;
      _qoast = window.qqqideQoast && window.qqqideQoast.show(
        msg || _i18('login.copyHint', '\u8BF7\u590D\u5236\u94FE\u63A5\u5728\u6D4F\u89C8\u5668\u4E2D\u5B8C\u6210\u767B\u5F55\uFF0C\u767B\u5F55\u6210\u529F\u540E\u81EA\u52A8\u8FD4\u56DE IDE'),
        {
          duration: 0,
          type: 'info',
          action: {
            label: _i18('login.copyLink', '\u590D\u5236\u767B\u5F55\u94FE\u63A5'),
            onClick: function () {
              var _ok = _copyText(_loginUrl);
              window.qqqideQoast && window.qqqideQoast.show(
                _ok ? _i18('login.linkCopied', '\u94FE\u63A5\u5DF2\u590D\u5236\uFF0C\u8BF7\u7C98\u8D34\u5230\u6D4F\u89C8\u5668\u5730\u5740\u680F') : _i18('login.copyFail', '\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u518D\u8BD5\u4E00\u6B21'),
                _ok ? { duration: 3000 } : { duration: 4000, type: 'error' });
            }
          }
        }
      );
    }

    try {
      // ═══ 手动登录（右键）：只交出链接，一个浏览器都不开 ═══
      //   场景：一台机器多套浏览器、各自登录着不同账号——粘到哪个浏览器就绑定那个账号。
      if (manual) {
        if (!bridge.copyLoginLink) {
          console.warn('[login] copyLoginLink bridge not available');
          if (window.qqqideQoast) window.qqqideQoast.show(_i18('login.unavailable', '\u767B\u5F55\u529F\u80FD\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u542F IDE'), { duration: 0, type: 'error' });
          if (typeof _authUnsub === 'function') _authUnsub();
          _finishLogin();
          return null;
        }
        _loginUrl = await bridge.copyLoginLink() || '';
        console.log('[login] copyLoginLink returned: ' + (_loginUrl ? _loginUrl.slice(0, 80) + '...' : 'EMPTY'));
        if (!_loginUrl) {   // 已登录（登录钮本就隐藏）= 没链接可复制，如实收尾
          if (typeof _authUnsub === 'function') _authUnsub();
          _finishLogin();
          return null;
        }
        var _copied = _copyText(_loginUrl);
        _ensureCopyQoast(_copied
          ? _i18('login.manualCopied', '\u767B\u5F55\u94FE\u63A5\u5DF2\u590D\u5236 \u2014 \u7C98\u5230\u4F60\u60F3\u7528\u7684\u6D4F\u89C8\u5668\u91CC\u5B8C\u6210\u767B\u5F55\uFF0C\u672C\u7A97\u53E3\u4F1A\u7B49\u4F60')
          : _i18('login.manualCopyFail', '\u81EA\u52A8\u590D\u5236\u6CA1\u6210\u529F \u2014 \u70B9\u4E0B\u9762\u7684\u6309\u94AE\u590D\u5236\u767B\u5F55\u94FE\u63A5'));
        _loginTimeout = setTimeout(function () {
          console.warn('[login] manual link window closed');
          if (!_authData || !_authData.token) {
            if (_qoast) { _qoast.dismiss(); _qoast = null; }
            if (window.qqqideQoast) {
              window.qqqideQoast.show(_i18('login.manualExpired', '\u767B\u5F55\u94FE\u63A5\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u70B9\u51FB\u767B\u5F55'), { duration: 5000, type: 'error' });
            }
          }
          if (typeof _authUnsub === 'function') _authUnsub();
          _finishLogin();
        }, MANUAL_WAIT_MS);
        return null;
      }
      console.log('[login] opening external browser...');
      if (bridge.openLoginExternal) {
        _loginUrl = await bridge.openLoginExternal() || '';
        console.log('[login] openLoginExternal returned: ' + (_loginUrl ? _loginUrl.slice(0, 80) + '...' : 'EMPTY'));

        // 3s 后若未登入 → 显示复制链接 qoast
        _qoastTimer = setTimeout(function () {
          if (!_authData || !_authData.token) {
            _ensureCopyQoast(_i18('login.browserOpened', '\u6D4F\u89C8\u5668\u5DF2\u6253\u5F00\uFF0C\u5982\u672A\u81EA\u52A8\u767B\u5F55\u8BF7\u590D\u5236\u94FE\u63A5'));
          }
        }, 3000);

        // 120s 总超时
        _loginTimeout = setTimeout(function () {
          console.warn('[login] 120s timeout');
          if (!_authData || !_authData.token) {
            if (_qoast) { _qoast.dismiss(); _qoast = null; }
            if (window.qqqideQoast) {
              window.qqqideQoast.show(_i18('login.timeoutRetry', '\u767B\u5F55\u8D85\u65F6\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u8FDE\u63A5\u540E\u91CD\u8BD5'), { duration: 0, type: 'error' });
            }
          }
          if (typeof _authUnsub === 'function') _authUnsub();
          _finishLogin();
        }, 120000);

      } else {
        console.warn('[login] openLoginExternal bridge not available');
        if (window.qqqideQoast) window.qqqideQoast.show(_i18('login.unavailable', '\u767B\u5F55\u529F\u80FD\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u542F IDE'), { duration: 0, type: 'error' });
        _finishLogin();
      }
    } catch (e) {
      console.warn('[login] external browser error:', e && e.message);
      if (window.qqqideQoast) {
        window.qqqideQoast.show(_i18('login.openFail', '\u767B\u5F55\u7A97\u53E3\u65E0\u6CD5\u6253\u5F00\uFF0C\u8BF7\u68C0\u67E5\u7F51\u7EDC\u8FDE\u63A5'), { duration: 0, type: 'error' });
      }
      if (typeof _authUnsub === 'function') _authUnsub();
      _finishLogin();
    }
    return null;
  }

  function _updateLoginButtonState(active) {
    if (!_$loginBtn) return;
    if (active) {
      _$loginBtn.innerHTML = _qIco('clock') + _i18('login.loggingIn', '\u767B\u5F55\u4E2D');
      _$loginBtn.style.cursor = 'wait';
      _$loginBtn.style.opacity = '0.6';
      _$loginBtn.title = _i18('login.loggingInTip', '\u767B\u5F55\u4E2D\uFF0C\u70B9\u51FB\u91CD\u65B0\u6253\u5F00\u6D4F\u89C8\u5668');
    } else {
      _$loginBtn.innerHTML = _qIco('lock') + _i18('login.btn', '\u767B\u5F55');
      _$loginBtn.style.cursor = '';
      _$loginBtn.style.opacity = '';
      // ★ 右键能力必须可见：否则没人会发现「登录钮右键 = 只复制链接」
      _$loginBtn.title = _i18('login.rightClickTip', '\u5DE6\u952E\uFF1A\u7528\u9ED8\u8BA4\u6D4F\u89C8\u5668\u767B\u5F55 \u00B7 \u53F3\u952E\uFF1A\u590D\u5236\u767B\u5F55\u94FE\u63A5\uFF08\u81EA\u5DF1\u9009\u6D4F\u89C8\u5668\uFF09');
    }
  }

  // ★ 广播级联节流状态（2026-10-01）：auth 广播（余额/LV 每 60s 刷新推送）高频重入
  //   _notifyStateChange → 原来每次都重启轮询器 + 强制拉余额/LV/免费预算，多窗口级联放大成服务端洪峰（事故根因）。
  var _cascadeLastTs = 0;
  var _cascadeWasLoggedIn = false;

  function _notifyStateChange() {
    var loggedIn = !!(_authData && _authData.token);
    var phoneTail = loggedIn && _authData.phone ? _authData.phone.slice(-4) : '';
    _updateButtons(loggedIn, phoneTail);
    if (loggedIn) {
      _lvShow();            // ★ 立即显示 LV 区域 + 奖杯（主进程广播已推送 balance+lvData）
      // ★ F42: 恢复渲染层余额/LV 拉取——主进程 net.fetch 走 Electron 主进程网络栈，
      //   与页面网络栈不同（代理/证书环境差异），部分环境拉取失败且被静默吞掉 → 余额不显示。
      //   渲染层 fetch 与登录页同栈，双通道兜底，查询接口不扣费。
      // ★ 错峰调用：CF Free 套餐对瞬时并发请求敏感（≥3 并发触发 429），
      //   间隔 200ms 发送避免被当作请求爆发。
      // ★ 节流（2026-10-01）：仅登录态真切换或距上次 ≥120s 才执行级联（否则广播风暴会反复重启轮询+强制拉取）
      var _cascNow = Date.now();
      var _cascTransition = !_cascadeWasLoggedIn;
      _cascadeWasLoggedIn = true;
      if (_cascTransition || _cascNow - _cascadeLastTs > 120000) {
        _cascadeLastTs = _cascNow;
        _startBalancePoll();
        _startLvPoll();       // ★ LV 周期刷新（挂机陪伴折算可见）
        setTimeout(function () { _fetchLv(); }, 200);
      }
      try {
        if (window.qqqideBridge && window.qqqideBridge.cloud && window.qqqideBridge.cloud.setAuth) {
          window.qqqideBridge.cloud.setAuth({ phone: _authData.phone, token: _authData.token, device_name: _authData.device_name });
        }
      } catch (e) { }
    } else {
      _stopBalancePoll();
      _stopLvPoll();
      _balanceGe = null;
      _lvData = null;
      _updateGeLabel();
      _cascadeWasLoggedIn = false;
      _cascadeLastTs = 0;
      // ★ 登出：隐藏 LV 区域
      if (_$lvBar) _$lvBar.style.display = 'none';
      _lvAccWge = null;
      _lvAnim = null;
      if (_lvAnimFrame) { cancelAnimationFrame(_lvAnimFrame); _lvAnimFrame = null; }
      try {
        if (window.qqqideBridge && window.qqqideBridge.cloud && window.qqqideBridge.cloud.setAuth) {
          window.qqqideBridge.cloud.setAuth(null);
        }
      } catch (e) { }
    }
    for (var i = 0; i < _stateListeners.length; i++) {
      try { _stateListeners[i](loggedIn, phoneTail, _authData && _authData.phone); } catch (e) { }
    }
  }

  // ── 赛季号显示唯一机（尾号 = 服务端累计序号 + 1）──
  //   服务端 season_short 形如 "2026_44W17"，尾号 = 累计序号（W0 起 0）——直接显示会少一个赛季；
  //   口径与服务端 SeasonCumulativeIndex+1 一致（= 官网「赛季N」/ vibe 加成标签同口径），禁本地推算赛季序号。
  function _seasonNo() {
    var d = _lvData;
    if (d && typeof d.season_idx === 'number' && d.season_idx >= 0) return d.season_idx + 1;
    var m = d && d.season_short ? /W(\d+)\s*$/.exec(String(d.season_short)) : null;
    return m ? parseInt(m[1], 10) + 1 : 0;
  }
  // 两笔 ge（字符串，服务端 FormatGe）求和 → 4 位小数字符串
  function _sumGe4(a, b) {
    var x = parseFloat(a), y = parseFloat(b);
    if (!isFinite(x)) x = 0;
    if (!isFinite(y)) y = 0;
    return (x + y).toFixed(4);
  }
  function _seasonShortLabel(d) {
    var sh = (d && d.season_short) ? String(d.season_short) : '?';
    var n = _seasonNo();
    return n > 0 ? sh.replace(/W\d+\s*$/, 'W' + n) : sh;
  }

  // ── 自定义即时 tooltip（零延迟）──
  var _$lvTip = null;
  function _lvShowTip(e) {
    if (!_$lvTip) {
      _$lvTip = document.createElement('div');
      _$lvTip.className = 'qqq-lv-tip';
      _$lvTip.style.cssText = 'position:fixed;z-index:99999;padding:4px 10px;font-size:32px;color:#93a1a1;background:rgba(0,0,0,0.88);border:1px solid #444;border-radius:3px;pointer-events:none;white-space:nowrap;display:none;font-weight:300;';
      document.body.appendChild(_$lvTip);
    }
    if (!_$lvBar || !_$lvBar.style.display || _$lvBar.style.display === 'none') return;
    var d = _lvData;
    if (!d) return;
    var rect = _$lvBar.getBoundingClientRect();
    var sh = _seasonShortLabel(d);
    var cx = e && e.clientX ? e.clientX : rect.left + rect.width / 2;

    // ★ 第一行：赛季信息（格式: "2026_44W18:364.6402"；尾号 = 服务端累计序号 + 1）
    //   大数字 = 本赛季合计（实扣消费 + 陪伴折算）——等级 = 该数 ÷ 10，与榜单 Lv 恒等；
    //   下面一行小字给拆解（消费 + 陪伴），防「金额和等级对不上」的老歧义。
    var paid = d.total_consumed_ge || '0';
    var comp = d.companion_ge || '0';
    var seasonTotal = _sumGe4(paid, comp);
    var free = d.total_free_ge || '0';
    var paidAll = d.total_consumed_all_ge || paid; // 历史总付费
    var m = sh.match(/^(\([^)]+\))\s+(.+)$/);
    var line1 = '';
    if (m) {
      line1 = '<span style="color:rgba(251,233,188,0.80);font-family:Consolas,monospace">' + m[1] + '</span> <b style="color:rgba(251,233,188,0.80);font-family:Consolas,monospace">' + m[2] + ':</b><span style="color:#b58900;font-size:44px">' + seasonTotal + '</span>';
    } else {
      line1 = '<b style="color:rgba(251,233,188,0.80);font-family:Consolas,monospace">' + sh + ':</b><span style="color:#b58900;font-size:44px">' + seasonTotal + '</span>';
    }
    var line1b = '<div style="margin-top:2px;font-size:20px;color:rgba(251,233,188,0.55);font-family:Consolas,monospace">'
      + _i18('login.lvTipParts', '消费 {paid} + 陪伴 {comp}', { paid: paid, comp: comp }) + '</div>';
    // ★ 第二行：历史总付费 + 历史白嫖（居中大号，白嫖绿色）
    var line2 = '<div style="margin-top:4px;text-align:center;"><span style="color:#b58900;font-size:28px;font-family:Consolas,monospace">' + paidAll + '</span> <span style="color:rgba(251,233,188,0.50);font-size:22px;font-family:Consolas,monospace">+</span> <span style="color:#859900;font-size:28px;font-family:Consolas,monospace,Segoe UI Emoji,Apple Color Emoji,Noto Color Emoji,qd-emoji">' + free + '</span></div>';

    _$lvTip.innerHTML = line1 + line1b + line2;
    _$lvTip.style.left = (cx - _$lvTip.offsetWidth / 2) + 'px';
    _$lvTip.style.top = (rect.bottom + 4) + 'px';
    _$lvTip.style.display = '';
  }
  function _lvHideTip() { if (_$lvTip) _$lvTip.style.display = 'none'; }

  // ── 按钮注入（最多重试 5 次，等待菜单 DOM 就绪）──
  var _injectRetries = 0;
  var _INJECT_MAX_RETRIES = 5;
  var _INJECT_RETRY_MS = 400;
  function _injectLoginButton() {
    if (_$loginBtn || _$phoneBtn) return;
    // ★ 锚点：优先 settings 齿轮（保持顺序：[login注入]→[齿轮]→[灯泡]）
    var $settingsBtn = document.querySelector('.qqq-settings-btn');
    var $bulbs = document.getElementById('qqq-bulbs');
    var $parent, $refNode;
    if ($settingsBtn) { $parent = $settingsBtn.parentNode; $refNode = $settingsBtn; }
    else if ($bulbs) { $parent = $bulbs.parentNode; $refNode = $bulbs; }
    else {
      // ★ 菜单未就绪 → 重试（防竞态）
      _injectRetries++;
      if (_injectRetries <= _INJECT_MAX_RETRIES) {
        setTimeout(_injectLoginButton, _INJECT_RETRY_MS);
      }
      return;
    }

    // LV 经验条
    _$lvBar = document.createElement('span');
    _$lvBar.className = 'qqq-lv-bar';
    _$lvBar.style.cssText = NO_DRAG + 'display:none;align-items:center;margin-right:12px;gap:3px;font-size:11px;white-space:nowrap;position:relative;cursor:pointer;';
    _$lvBar.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); _ldrOpen(); });
    _$lvBar.addEventListener('mouseenter', _lvShowTip);
    _$lvBar.addEventListener('mousemove', _lvShowTip);
    _$lvBar.addEventListener('mouseleave', _lvHideTip);
    _$lvLevel = document.createElement('span');
    _$lvLevel.className = 'qqq-lv-level';
    _$lvLevel.style.cssText = 'color:var(--text-primary,#e8e8e8);font-weight:bold;font-variant-numeric:tabular-nums;min-width:44px;text-align:right;position:relative;z-index:3;';

    var $lvTrack = document.createElement('span');
    $lvTrack.className = 'qqq-lv-track';
    $lvTrack.style.cssText = 'display:inline-block;position:relative;width:60px;height:12px;background:var(--bg-tertiary,#555);overflow:hidden;border-radius:1px;';

    // 中层：象牙白 #ffffdd 真理信标，瞬间更新，z-index:1
    _$lvGlow = document.createElement('span');
    _$lvGlow.className = 'qqq-lv-glow';
    _$lvGlow.style.cssText = 'position:absolute;left:0;top:0;height:100%;width:0%;background:#ffffdd;z-index:1;';

    // 顶层：停止时 #c4b187，追赶时 #8a6410，z-index:2
    _$lvSolid = document.createElement('span');
    _$lvSolid.className = 'qqq-lv-solid';
    _$lvSolid.style.cssText = 'position:absolute;left:0;top:0;height:100%;width:0%;background:#c4b187;z-index:2;';
    $lvTrack.appendChild(_$lvGlow);
    $lvTrack.appendChild(_$lvSolid);
    _$lvBar.appendChild(_$lvLevel);
    _$lvBar.appendChild($lvTrack);

    // GE 余额
    _$geLabel = document.createElement('span');
    _$geLabel.className = 'qqq-ge-label';
    _$geLabel.style.cssText = NO_DRAG + 'font-size:12px;font-weight:bold;color:var(--text-primary);margin-right:6px;display:none;align-self:center;font-variant-numeric:tabular-nums;white-space:nowrap;';

    // 登录按钮
    _$loginBtn = document.createElement('button');
    _$loginBtn.className = 'qqq-login-btn';
    _$loginBtn.innerHTML = _qIco('lock') + _i18('login.btn', '\u767B\u5F55');
    _$loginBtn.style.cssText = NO_DRAG + 'border:1px solid var(--border-color,#444);border-radius:4px;background:transparent;color:var(--text-secondary,#999);cursor:pointer;padding:1px 20px;font-size:13px;';
    // ★ 右键能力必须可见（首次上屏就走这里，不等一次登录尝试）：左键=默认浏览器 / 右键=只复制链接
    _$loginBtn.title = _i18('login.rightClickTip', '\u5DE6\u952E\uFF1A\u7528\u9ED8\u8BA4\u6D4F\u89C8\u5668\u767B\u5F55 \u00B7 \u53F3\u952E\uFF1A\u590D\u5236\u767B\u5F55\u94FE\u63A5\uFF08\u81EA\u5DF1\u9009\u6D4F\u89C8\u5668\uFF09');
    _$loginBtn.addEventListener('click', function (e) {
      e.preventDefault();
      _doLogin().catch(function (err) { console.error('[login] error:', err); });
    });
    // ★ 右键 = 手动登录：只复制一条登录链接（不开任何浏览器）——多浏览器多账号由用户自己挑
    _$loginBtn.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      e.stopPropagation();
      _doLogin({ manual: true }).catch(function (err) { console.error('[login] manual error:', err); });
    });

    // 手机号按钮
    _$phoneBtn = document.createElement('button');
    _$phoneBtn.className = 'qqq-login-btn qqq-phone-btn';
    _$phoneBtn.title = _i18('login.menuTip', '已登录 — 点击打开菜单');
    _$phoneBtn.style.cssText = NO_DRAG + 'display:none;position:relative;';
    _$phoneBtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      var ex = document.querySelector('.qqq-phone-dropdown');
      if (ex) {
        ex.remove();
        // ★ 清理旧的 closer 监听器（toggle 关闭时）
        if (_phoneDropdownCloser) {
          document.removeEventListener('mousedown', _phoneDropdownCloser, true);
          _phoneDropdownCloser = null;
        }
        return;
      }
      var dd = document.createElement('div');
      dd.className = 'qqq-phone-dropdown';
      // 零空气：padding:0，border-radius 只右上角，虚线边框
      dd.style.cssText = 'position:absolute;top:calc(100% + 2px);right:0;background:var(--background-color);border:2px dashed var(--border-color);border-radius:0 8px 6px 6px;box-shadow:0 6px 20px rgba(0,0,0,0.15);z-index:99999;min-width:120px;padding:0;overflow:hidden;';
      // ge 流水
      var flow = document.createElement('div');
      flow.textContent = _i18('login.geFlow', 'ge 流水');
      flow.style.cssText = 'display:block;height:32px;line-height:32px;padding:0 16px;cursor:pointer;font-size:13px;color:var(--text-primary);white-space:nowrap;text-decoration:none;';
      flow.addEventListener('mouseenter', function () { flow.style.background = 'var(--gold-hover-bg)'; });
      flow.addEventListener('mouseleave', function () { flow.style.background = ''; });
      flow.addEventListener('click', function () {
        _cleanupPhoneDD();
        try {
          if (window.qqqideBridge && window.qqqideBridge.shell && window.qqqideBridge.shell.openExternal) {
            window.qqqideBridge.shell.openExternal('https://www.gh555.com/viewer/geflow');
          }
        } catch (_) { }
      });
      dd.appendChild(flow);
      // 退出登录（零间隙，无分隔线）
      var logout = document.createElement('div');
      logout.textContent = _i18('login.logoutBtn', '退出登录');
      logout.style.cssText = 'display:block;height:32px;line-height:32px;padding:0 16px;cursor:pointer;font-size:13px;color:var(--red);white-space:nowrap;';
      logout.addEventListener('mouseenter', function () { logout.style.background = 'var(--gold-hover-bg)'; });
      logout.addEventListener('mouseleave', function () { logout.style.background = ''; });
      logout.addEventListener('click', function (ev) { ev.stopPropagation(); _cleanupPhoneDD(); api.logout(); });
      dd.appendChild(logout);
      _$phoneBtn.appendChild(dd);
      // ★ 统一清理 phone dropdown（DOM + closer 监听器 + blur 监听器）
      function _cleanupPhoneDD() {
        if (_phoneDropdownCloser) {
          document.removeEventListener('mousedown', _phoneDropdownCloser, true);
          _phoneDropdownCloser = null;
        }
        window.removeEventListener('blur', _onBlurPhone);
        if (dd && dd.parentNode) dd.remove();
      }
      // mousedown capture：点击外部立即关闭（click 在 mousedown→mouseup 之后，直接注册无竞态）
      var closer = function (ev2) {
        if (!dd.contains(ev2.target) && ev2.target !== _$phoneBtn) {
          _cleanupPhoneDD();
        }
      };
      _phoneDropdownCloser = closer;
      document.addEventListener('mousedown', closer, true);
      // ★ 点击 iframe 内区域 → 父窗口失焦 → 自动关闭下拉
      function _onBlurPhone() { _cleanupPhoneDD(); }
      window.addEventListener('blur', _onBlurPhone);
    });

    // ★ RULES 按钮 — 编辑全局/项目规则文件
    if (!document.getElementById('qqq-rules-btn-style')) {
      var _rs = document.createElement('style');
      _rs.id = 'qqq-rules-btn-style';
      _rs.textContent = '.qqq-rules-btn{color:#4a0d0d;font-weight:bold}[data-theme="dark"] .qqq-rules-btn{color:#f87171}';
      document.head.appendChild(_rs);
    }
    var _$rulesBtn = document.createElement('button');
    _$rulesBtn.className = 'qqq-rules-btn';
    _$rulesBtn.textContent = 'RULES';
    _$rulesBtn.style.cssText = NO_DRAG + 'border:1px solid var(--border-color,#444);border-radius:4px;background:transparent;cursor:pointer;padding:1px 6px;font-size:10px;margin-right:6px;';
    _$rulesBtn.addEventListener('click', async function (e) {
      e.preventDefault();
      try {
        var bridge = window.qqqideBridge;
        if (!bridge) return;
        var appRoot = await bridge.app.root();
        var appRootClean = appRoot.replace(/\\/g, '/').replace(/\/$/, '');
        // ★ Data 根解析（mac 适配）：mac 的 app.root() = bundle 内 Contents/MacOS——{appRoot}/Data 会写进
        //   .app（破坏签名 + 升级即丢）；真值恒以 bootinfo.userData 为准（win/dev = {appRoot}/Data；
        //   mac = {宿主}/qqqide-data/Data）——AI 读取端（system-prompt.js）同源同口径
        var dataRoot = '';
        try {
          var _bi = await bridge.boot.getInfo();
          if (_bi && _bi.userData) dataRoot = String(_bi.userData).replace(/\\/g, '/').replace(/\/$/, '');
        } catch (_) { }
        if (!dataRoot) dataRoot = appRootClean + '/Data';
        var globalPath = dataRoot + '/global.txt';
        var globalExists = await bridge.fs.exists(globalPath);
        if (!globalExists) {
          // ★ 产品能力提示不写进用户规则：内置能力由 capabilities/*.md 在注入时装配（用户删不掉、永不丢）
          await bridge.fs.write(globalPath, '# qqq AI Global Rules\n# Write rules here that apply to ALL projects.\n# They will be injected at the start of every new conversation.\n# Rules are only sent once (first turn) \u2014 AI remembers them from conversation history.\n# rule"..." works here too \u2014 rule"D:\\path\\to\\doc.md" auto-loads that file (files only, no folders).\n# Want AI to know a folder? Just write its path in plain text \u2014 AI will explore it on demand.\n');
        }
        document.dispatchEvent(new CustomEvent('qqq-file-open', { detail: { path: globalPath } }));
        var projRoot = window._workspaceRoot;
        if (projRoot) {
          var projRootClean = projRoot.replace(/\\/g, '/').replace(/\/$/, '');
          var projDir = projRootClean + '/_qqq/alphal/rule';
          var projPath = projDir + '/project.txt';
          var projExists = await bridge.fs.exists(projPath);
          if (!projExists) {
            try { await bridge.fs.mkdir(projDir, { recursive: true }); } catch (_) { }
            await bridge.fs.write(projPath, '# You may optionally add must-read files below.\n# Format: rule"<path>" \u2014 <path> is an absolute file path (files only, directories not supported).\n# Want AI to know a folder? Just write its path in plain text \u2014 AI will explore it on demand.\n# Total lines across all added items combined are preferably under ~2000.\n# You can clearly see the space they occupy in the context backpack. Loading on demand is better than carrying too much weight from the start.\n# You can add core architecture, iron rules, skill documents or indexes, for example:\n# rule"D:\\your\\project\\docs\\rules.md"\n# For the latest changes, see: https://www.gh555.com/gaea/d/qqqide#docs\n# Once you are comfortable using this, you may delete the instruction paragraph up to this point.\n');
          }
          if (window.qqqTabs && window.qqqTabs.openFileInRightGroup) {
            window.qqqTabs.openFileInRightGroup(projPath);
          } else {
            document.dispatchEvent(new CustomEvent('qqq-file-open', { detail: { path: projPath } }));
          }
        }
      } catch (_e) { console.warn('[rules] edit error:', _e); }
    });

    // 插入: [LV] [GE] [手机号] [登录] [RULES] → refNode
    $parent.insertBefore(_$lvBar, $refNode);
    $parent.insertBefore(_$geLabel, $refNode);
    $parent.insertBefore(_$phoneBtn, $refNode);
    $parent.insertBefore(_$loginBtn, $refNode);
    $parent.insertBefore(_$rulesBtn, $refNode);
  }

  function _updateButtons(isLoggedIn, phoneTail) {
    if (_$loginBtn) _$loginBtn.style.display = isLoggedIn ? 'none' : '';
    if (_$phoneBtn) {
      if (isLoggedIn && phoneTail) {
        var cc = (_authData && _authData.countryIso2) ? _authData.countryIso2.toLowerCase() : '';
        _$phoneBtn.style.display = 'inline-flex';
        if (cc) {
          // ★ 国旗永久化：账号（phone）未切换 → 绝不重写 innerHTML（重写 = img 重建 = 闪烁根源）
          //   中心大脑每次推送/余额轮询都会走到这里，此前每次重建图片 → 偶发闪烁
          var p = (_authData && _authData.phone) ? _authData.phone : '';
          if (_badgeRenderedPhone !== p) {
            _badgeRenderedPhone = p;
            _$phoneBtn.innerHTML = _renderCountryBadge(cc) + '<span style="margin-left:4px;position:relative;top:1px;">' + phoneTail + '</span>';
          }
        } else {
          _badgeRenderedPhone = null;
          _$phoneBtn.textContent = phoneTail;
        }
      } else {
        _badgeRenderedPhone = null;
        _$phoneBtn.style.display = 'none';
      }
    }
    _updateGeLabel();
  }

  // ★ 2026-07-31 T3：订阅中心大脑认证变更 → 跨窗口秒级同步
  var _authSyncUnsub = null;
  function _setupAuthSync() {
    try {
      if (window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.onAuthChanged) {
        _authSyncUnsub = window.qqqideBridge.auth.onAuthChanged(function (snap) {
          if (!snap) return;
          // ★ 身份链 B+：待确认账号唯一上屏入口（取消/已登入时自动拆屏）
          _setPending(snap.pending || null);
          // ★ 主进程一次性通知（凭据失效 / 无法落盘）
          _handleAuthNotice(snap);
          if (snap.loggedIn && snap.phone) {
            // 登录成功（或新账号落定）→ 收掉「请重新登录」的常驻提示
            if (_expiredQoast) { try { _expiredQoast.dismiss(); } catch (e) { } _expiredQoast = null; }
            // 中心大脑推送登录态 → 更新本地
            if (!_authData || _authData.phone !== snap.phone) {
              // ★ 国旗竞态根治：重建时 countryIso2 仅在 snap 非空时覆盖，空推送不得清空已知国旗
              _authData = {
                token: snap.token || '', phone: snap.phone, device_name: _buildDeviceName(), ts: Date.now(),
                countryIso2: snap.countryIso2 || (_authData && _authData.countryIso2) || '', purchased: snap.purchased || false
              };
            } else {
              if (snap.token) _authData.token = snap.token;
              if (snap.countryIso2) _authData.countryIso2 = snap.countryIso2;
              if (snap.purchased) _authData.purchased = true;
            }
            if (snap.balanceGe !== null && snap.balanceGe !== undefined) {
              _balanceGe = snap.balanceGe;
              _lastBalanceSnapTs = Date.now();   // ★ 中心大脑新鲜度心跳（渲染层免自拉的依据）
            }
            if (snap.lvData) {
              _lastLvSnapTs = Date.now();        // ★ 同上（LV）
              _lvData = snap.lvData;
              var WL = 10 * 10000;
              var servWge = (_lvData.level_floor || 0) * WL + ((_lvData.progress_pct || 0) / 100) * WL;
              // ★ 2026-08-16 双态模型：广播只推进白色层（单调）。
              //   首显 → snap；更高 → 白层瞬移 + 褐层本地追赶（非发送窗口同效果）；
              //   更低 → 仅静默期（3s 无本地消费 + 无追赶动画）才校正归位 ——
              //   服务器记账延迟旧值永不把 UI 拉回（F1 竞态在结构上消灭：褐层永不被外部定位）
              if (_lvAccWge === null) {
                _lvInitWhite(servWge);
              } else if (servWge > _lvAccWge) {
                _lvPushWhite(servWge, false);   // 被动同步（广播/拉取），不触发升级
              } else if (servWge < _lvAccWge && Date.now() - _lvLastBillingTs > 3000 && !_lvAnim) {
                _lvSettleWhite(servWge);
              }
            }
            _updateGeLabel();
            if (_$lvBar) _$lvBar.style.display = 'inline-flex';
          } else if (!snap.loggedIn) {
            // 中心大脑推送登出态 → 清除本地
            _clearAuthData();
          }
          _notifyStateChange();
        });
      }
    } catch (e) {
      console.warn('[login] setupAuthSync failed:', e);
    }
  }

  // ── 公开 API ──
  var api = {
    init: function () {
      if (_initDone) return;
      _initDone = true;
      _setupLvListener();     // ★ 注册 billing 事件 → LV 拉取监听
      _setupAuthSync();       // ★ 2026-07-31 T3：订阅中心大脑认证变更（跨窗口秒级同步）
      _injectLoginButton(); // ★ 无条件注入 DOM，不受 bootInfo/bridge 影响
      _ensureBootInfo().then(function () {
        _restoreAuth().then(function () { _notifyStateChange(); });
      }).catch(function () {
        _restoreAuth().then(function () { _notifyStateChange(); });
      });
    },
    isLoggedIn: function () { return !!(_authData && _authData.token); },
    isPurchased: function () { return !!(_authData && _authData.purchased); },
    // ★ 服务端同步购买状态 —— 唯一调用者 = qqqEntitlement.refresh（正版验证唯一机器）；
    //   消费方禁直调本函数（否则现查策略/成本闸门散落各处）。
    //   force=true 强制现查——激活门闭环：用户在浏览器完成激活后回到 IDE，现查即解锁，免重启。
    //   freshMs: 现查合并窗（窗内复用上一次结果，零额外请求；0 = 每次都真发）；
    //            叠加在飞复用（并发触发也只发一次）+ 查到激活即落盘 auth。
    _purchasedServerChecked: false,
    _purchasedCheckedAt: 0,
    _purchasedInFlight: null,
    checkPurchased: function (force, freshMs) {
      var self = this;
      if (!self.isLoggedIn()) return Promise.resolve(false);
      if (self._purchasedInFlight) return self._purchasedInFlight;   // 在飞复用：一次网络化解决所有并发触发
      if (self._purchasedServerChecked) {
        if (!force) return Promise.resolve(self.isPurchased());
        if (freshMs > 0 && (Date.now() - self._purchasedCheckedAt) < freshMs) return Promise.resolve(self.isPurchased());
      }
      self._purchasedInFlight = fetch('https://www.gh555.com/api/me/goods', {
        headers: { 'Authorization': 'Bearer ' + self.getAuthToken() }
      }).then(function (r) { return r.json(); }).then(function (d) {
        self._purchasedServerChecked = true;
        self._purchasedCheckedAt = Date.now();
        self._purchasedInFlight = null;
        if (d.ok && Array.isArray(d.goods)) {
          for (var i = 0; i < d.goods.length; i++) {
            if (d.goods[i].Slg === 'qqqide' || d.goods[i].slg === 'qqqide') {
              var _wasNew = !(_authData && _authData.purchased);
              if (_authData) _authData.purchased = true;
              if (_wasNew) {
                // ★ 落盘 = 壳层 auth-brain.markPurchased（auth.enc 唯一写者；渲染层从没有本地持久化入口）。
                //   不落盘的代价：下次启动 purchased=false → 激活用户也要现查一次（零缓存失效）。
                try {
                  if (window.qqqideBridge && window.qqqideBridge.auth && window.qqqideBridge.auth.markPurchased) {
                    window.qqqideBridge.auth.markPurchased();
                  }
                } catch (e) { }
                try { _notifyStateChange(); } catch (e) { }
              }
              return true;
            }
          }
        }
        return self.isPurchased();
      }).catch(function () {
        self._purchasedServerChecked = true;
        self._purchasedInFlight = null;   // 不写 _purchasedCheckedAt：网络失败不算新鲜结果，下次 force 仍可真查
        return self.isPurchased();
      });
      return self._purchasedInFlight;
    },
    getAuthToken: function () { return (_authData && _authData.token) ? _authData.token : ''; },
    getPhone: function () { return (_authData && _authData.phone) ? _authData.phone : ''; },
    getPhoneTail: function () { var p = api.getPhone(); return p ? p.slice(-4) : ''; },
    getCountryIso2: function () { return (_authData && _authData.countryIso2) ? _authData.countryIso2 : ''; },
    getBalanceGe: function () { return _balanceGe; },
    getLvData: function () { return _lvData; },
    login: function () { return _doLogin(); },
    logout: function () {
      _clearAuthData();
      _notifyStateChange();
      // ★ 身份链 B+：退出 = 三处同时断开（本机 / 服务端设备记录 / 浏览器不再是决定者）。
      //   主进程返回 revoked=false 表示服务端那一处没断成（离线）——必须如实上屏，
      //   不能让用户以为已经退了而服务端还持着一份 10 年有效的设备凭证。
      var br = window.qqqideBridge && window.qqqideBridge.auth;
      var job = null;
      try {
        if (br && br.logout) job = br.logout();
        else if (br && br.clearAuth) job = br.clearAuth();
      } catch (e) { job = null; }
      function _toast(msg, type, dur) {
        if (window.qqqideQoast) window.qqqideQoast.show(msg, { duration: dur, type: type || 'info' });
      }
      if (job && typeof job.then === 'function') {
        job.then(function (r) {
          // ★ 两种返回形状都要认：clear 通道回 boolean（revoked），logout 通道回 {revoked}
          if (r === false || (r && r.revoked === false)) _toast(_i18('login.logoutPartial', '本机已退出；服务端设备注销未完成（网络不通），联网后再点一次退出'), 'error', 0);
          else _toast(_i18('login.loggedOut', '已退出登录'), 'info', 3000);
        }, function () {
          _toast(_i18('login.logoutPartial', '本机已退出；服务端设备注销未完成（网络不通），联网后再点一次退出'), 'error', 0);
        });
      } else {
        _toast(_i18('login.loggedOut', '已退出登录'), 'info', 3000);
      }
    },
    onStateChange: function (fn) {
      _stateListeners.push(fn);
      return function () { var i = _stateListeners.indexOf(fn); if (i >= 0) _stateListeners.splice(i, 1); };
    }
  };

  // ★ 语言切换 → 常驻菜单元素（登录按钮/手机号下拉入口）与已打开榜单即时重渲染
  function _onLangChange() {
    try { _updateLoginButtonState(!!_loginActive); } catch (e) { }
    if (_$phoneBtn) _$phoneBtn.title = _i18('login.menuTip', '已登录 — 点击打开菜单');
    if (_$ldrHelpTip) _$ldrHelpTip.style.display = 'none';
    if (_$ldrOverlay) {
      var wasOpen = _$ldrOverlay.style.display !== 'none';
      try { _$ldrOverlay.remove(); } catch (e) { }
      _$ldrOverlay = null; _$ldrPanel = null; _ldrInited = false;
      if (wasOpen) { try { _ldrOpen(); } catch (e) { } }
    }
  }
  window.addEventListener('qqq-lang-change', _onLangChange);

  window.qqqLogin = api;
  setTimeout(function () { api.init(); }, 200);

  // ── 全站二次认证拦截（2026-08-26 冠军闭环）──
  // 服务端 24h01m 起任何业务通信裁决 401 SECOND_AUTH_REQUIRED → 全局 fetch 拦截
  // → qoast「进行二次认证」按钮 → 走正常登录流程（与右上角登录按钮同路径 _doLogin）
  // 60s 防抖防风暴；qoast 常驻直到用户操作；登录成功由 onAuthChanged 自动清场
  var _saShownAt = 0;
  var _saQoast = null;
  function _promptSecondAuth() {
    var now = Date.now();
    if (now - _saShownAt < 60000) return;
    _saShownAt = now;
    if (_saQoast) { try { _saQoast.dismiss(); } catch (_) {} _saQoast = null; }
    _saQoast = window.qqqideQoast.show(_i18('login.secondAuthMsg', '\u9700\u8FDB\u884C\u4E8C\u6B21\u8BA4\u8BC1\n\u70B9\u51FB\u6309\u94AE\u8D70\u6B63\u5E38\u767B\u5F55\u6D41\u7A0B\uFF08\u4E0E\u53F3\u4E0A\u89D2\u767B\u5F55\u4E00\u81F4\uFF09'), {
      duration: 0,
      type: 'warn',
      action: {
        label: _i18('login.secondAuthBtn', '\u4E8C\u6B21\u8BA4\u8BC1'),
        onClick: function () {
          _saQoast = null;
          _doLogin().catch(function (err) { console.error('[second-auth] login error:', err); });
        }
      }
    });
  }
  var _origFetch = window.fetch;
  if (typeof _origFetch === 'function') {
    window.fetch = function (input, init) {
      return _origFetch.call(window, input, init).then(function (resp) {
        try {
          if (resp && resp.status === 401) {
            var ct = (resp.headers.get('content-type') || '');
            if (ct.indexOf('application/json') >= 0) {
              resp.clone().json().then(function (body) {
                if (!body) return;
                if (body.code === 'SECOND_AUTH_REQUIRED' || body.error === 'SECOND_AUTH_REQUIRED') {
                  _promptSecondAuth();
                  return;
                }
                // ★ 设备被吊销（换号 / 在别处下线 / 长期无活动回收）→ 当场告诉人，
                //   禁让 AI 调用、钱包、上传静默失败
                if (body.code === 'DEVICE_REVOKED' || body.error === 'DEVICE_REVOKED') {
                  _promptSessionExpired();
                }
              }).catch(function () {});
            }
          }
        } catch (_) {}
        return resp;
      });
    };
  }
})();
