// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// card-pool.js — 终极 Card Queue 架构
//
// 铁律:
//   ① 一张 quest = 一张 Card（完整 DOM 子树），创建后永不 innerHTML 清空
//   ② 切换 quest = 纯 CSS display 显隐，零 DOM 销毁
//   ③ 每张 Card 最多持有 FLOOR_CAP_CAPPED + FLOOR_CAP_BUILDING 层楼 DOM
//      ★ 2026-09-05: FLOOR_CAP_CAPPED 动态化 — 设置 ai.floorCap（16/32/64，32/64=激活功能；64 档 2026-09-06）
//   ④ 超限 → 最老楼层 DOM remove() 彻底删除（conversation JSON 保留于内存）
//   ⑤ Card Pool 上限 CARD_POOL_MAX，LRU 驱逐
//   ⑥ A1 块始终在电子钟上方（固定创建顺序）
// ============================================================================

var CardPool = (function () {
  'use strict';

  // ═══ 配置常量（唯一真理源） ═══
  var FLOOR_CAP_FALLBACK = 16;  // 显示楼层上限默认（回退值，设置未就绪/异常时）
  var FLOOR_CAP_BUILDING = 1;   // 最多显示在建楼层数（0 或 1）
  var CARD_POOL_MAX = 10;       // Card Pool 上限

  // ★ 显示楼层上限动态读取（2026-09-05；64 档 2026-09-06）：设置 → ai.floorCap（16/32/64，32/64=激活用户功能）
  //   一切上限读取点收敛此处（构建视口窗口 / 裁剪 / 公开常量），设置变更由
  //   panel-quest.js _reapplyFloorCap 即时重建 DOM，此处只管「当下值」
  function _floorCap() {
    try {
      if (parent && parent.window && parent.window.qqqSettings && parent.window.qqqSettings.get) {
        var _s = String(parent.window.qqqSettings.get('ai.floorCap', '16'));
        if (_s === '32') return 32;
        if (_s === '64') return 64;
      }
    } catch (_e) { }
    return FLOOR_CAP_FALLBACK;
  }

  // ═══ 构造函数 ═══
  function CardPool(containerEl, options) {
    this._container = containerEl;  // #messages 元素
    this._cards = {};               // { questId: Card }
    this._lru = [];                 // 访问顺序（尾部=最新）
    this._activeId = null;          // 当前活跃 questId
    this._options = options || {};

    // 公开常量（FLOOR_CAP_CAPPED 为实时读取的 getter，随设置 ai.floorCap 变化）
    Object.defineProperty(this, 'FLOOR_CAP_CAPPED', { get: function () { return _floorCap(); } });
    this.FLOOR_CAP_BUILDING = FLOOR_CAP_BUILDING;
    this.CARD_POOL_MAX = CARD_POOL_MAX;
  }

  // ═══ Card 对象 ═══
  // card = {
  //   id: questId,
  //   dom: <div class="card">,        ← 在 #messages 内的容器
  //   floors: [F1_data, F2_data, ...], ← 全量 JSON（从 SQLite 加载后保留）
  //   totalFloors: N,
  //   buildingFloor: floorNum|null,    ← 当前在建的楼层号
  //   floorDOM: Map<floorNum, DOM>,    ← 当前持有 DOM 的楼层
  //   _userScrolledUp: false,
  //   _scrollTop: 0,
  // }

  function Card(id) {
    this.id = id;
    this.dom = null;           // 在首次 getOrCreate 时创建
    this.floors = [];          // [{ floorNum, question, houses, costWge, allTxtPath, ... }]
    this.totalFloors = 0;
    this.buildingFloor = null;
    this.floorDOM = {};        // { floorNum: { userEl, aiEl, a1El, clockEl } }
    this._userScrolledUp = false;
    this._scrollTop = 0;
    this._favJumpLockUntil = 0;   // ★ 收藏跳楼锁（panel-fav.js 唯一置位）：窗口期内一切自动滚底让路
    this._floorMetaMap = {};   // { floorNum: { allTxtPath, houses, costWge } }
  }

  Card.prototype._initDOM = function () {
    if (this.dom) return;
    this.dom = document.createElement('div');
    this.dom.className = 'card';
    this.dom.setAttribute('data-quest', this.id);
    this.dom.style.cssText = 'display:none; width:100%;';
    // 内部内容容器
    this._contentWrap = document.createElement('div');
    this._contentWrap.className = 'card-content';
    // ★ 卡级点击委托：处理 floor-gap 中的「继续任务」链接
    var _card = this;
    this._contentWrap.addEventListener('click', function (e) {
      var link = e.target.closest('.msg-err-continue');
      if (!link || link.classList.contains('msg-err-resolved')) return;  // 已恢复链接不可点
      // 检查链接是否在 floor-gap 内（aiEl._contentWrap 内的由 per-aiEl 委托处理）
      var inFloorGap = link.closest('.floor-gap');
      if (!inFloorGap) return;
      e.preventDefault();
      var _own = cardPool._linkOwner(null, _card);
      var _curQuestId = _own.questId;
      var _curAgent = _own.agent;
      if (_curAgent && _curAgent._stopState === 'fatal') {
        if (!link._qqqRecoveryBusy) {
          link._qqqRecoveryBusy = true;
          if (typeof _startRecovery === 'function') _startRecovery(_curQuestId, _curAgent, link);
        }
        return;
      }
      if (typeof $input !== 'undefined' && $input) $input.focus();
      if (typeof scrollToBottom === 'function') scrollToBottom(true);
    });
    this.dom.appendChild(this._contentWrap);
  };

  // 获取或创建 Card
  CardPool.prototype.getOrCreate = function (questId) {
    if (this._cards[questId]) {
      this._touchLRU(questId);
      return this._cards[questId];
    }
    // 检查上限
    // ★ 2026-08-24 根治：池满时从最老向后扫描，驱逐第一个非建楼的 card；
    //   全部在建 → 临时扩容（建楼完成后的驱逐自然回收），绝不 abort 正在建的楼
    while (this._lru.length >= CARD_POOL_MAX) {
      var _evictedAny = false;
      for (var _li = 0; _li < this._lru.length; _li++) {
        if (this._evict(this._lru[_li])) { _evictedAny = true; break; }
      }
      if (!_evictedAny) break;
    }
    var card = new Card(questId);
    card._initDOM();
    // ★ F121 加固: _container 缺失（面板 DOM 未就绪即建 Card）→ body 兜底挂载，绝不崩
    if (!this._container) {
      console.error('[card-pool] _container missing — CardPool constructed before #messages ready, falling back to body');
      this._container = document.body;
    }
    this._container.appendChild(card.dom);
    this._cards[questId] = card;
    this._lru.push(questId);
    return card;
  };

  // ═══ LRU 管理 ═══
  CardPool.prototype._touchLRU = function (questId) {
    var idx = this._lru.indexOf(questId);
    if (idx >= 0) {
      this._lru.splice(idx, 1);
      this._lru.push(questId);
    }
  };

  // ═══ 「继续任务」链接归属解析（唯一入口）═══
  //   铁律：红框链接恒归「它所在的那张卡」自己的 quest。
  //   旧写法读面板指针（_activeAgent + questActiveId）——可见卡一旦与面板当前 quest 分叉，
  //   点这张卡的红框会去恢复另一张卡的任务（恢复错任务 = 最危险的一种串台）。
  //   兜底顺序：卡片 id → DOM 的 [data-quest] → 面板当前 quest（非卡片上下文的裸 aiEl，如历史重建）。
  CardPool.prototype._linkOwner = function (node, card) {
    var _qid = (card && card.id) ? card.id : null;
    if (!_qid) {
      try {
        var _el = (node && node.closest) ? node.closest('[data-quest]') : null;
        if (_el) _qid = _el.getAttribute('data-quest');
      } catch (_) { }
    }
    var _ag = null;
    try { _ag = (_qid && parent.__qqq_agentPool) ? (parent.__qqq_agentPool[_qid] || null) : null; } catch (_) { }
    if (!_qid) {
      _qid = (typeof questActiveId !== 'undefined') ? questActiveId : null;
      _ag = (typeof _activeAgent !== 'undefined') ? _activeAgent : null;
    }
    return { questId: _qid, agent: _ag };
  };

  // ═══ 驱逐 Card ═══
  // ★ 返回 true = 已驱逐；false = 不可驱逐（楼未落定，调用方跳过）
  CardPool.prototype._evict = function (questId) {
    var card = this._cards[questId];
    if (!card) return true;
    // [silent] evicting card

    // ★ 2026-08-24 根治：正在建楼的 quest 不可驱逐——abort/删 DOM/删共享池条目 = 中断建楼
    //   （q152 f8 事故链之二：createNewQuest→removeCard 与池满 LRU 驱逐都走本路径；
    //   建楼中 card 保留，agent 后台继续渲染，建楼完成后由后续驱逐自然回收）
    //   sending = 建楼执行中；stopping = 停止收尾窗口（强杀 10s 内仍在收尾）；
    //   _chainBusy = 链上还有活（排队排水/恢复楼）——三者都属「楼未落定」，驱逐即 abort+删池 = 丢数据
    var _evictAgent = parent.__qqq_agentPool && parent.__qqq_agentPool[questId];
    if (_evictAgent && (_evictAgent._stopState === 'sending' || _evictAgent._stopState === 'stopping' || _evictAgent._chainBusy)) {
      return false;
    }

    // ★ 跨面板保护：agentPool 是三面板共享的（parent.__qqq_agentPool），card 池是本面板自己的 LRU。
    //   别的面板正在展示/持有这个 quest 时删池条目 = 抽掉对方正在用的 agent —— 对方下一次发送
    //   会在池里重建「占位对象」（没有 setStopState）→ _executeSend 拿它当目标 → 抛错被吞 = 静默发不出。
    //   此时只回收本面板的 card DOM，共享 agent 留给持有它的面板。
    var _heldByOther = false;
    try {
      var _shownOwner = (typeof _parentGetQuestShownOwner === 'function') ? _parentGetQuestShownOwner(questId) : undefined;
      if (_shownOwner !== undefined && _shownOwner !== _panelId) _heldByOther = true;
      if (!_heldByOther && typeof _parentGetQuestOwner === 'function') {
        var _ownPanel = _parentGetQuestOwner(questId);
        if (_ownPanel !== undefined && _ownPanel !== _panelId) _heldByOther = true;
      }
    } catch (_) { }

    // abort 该 quest 的 agent（如果还在跑）
    if (_evictAgent && !_heldByOther) {
      if (_evictAgent._floorTimerId) { clearInterval(_evictAgent._floorTimerId); _evictAgent._floorTimerId = null; }
      try { _evictAgent.abort(); } catch (_) { }
      delete parent.__qqq_agentPool[questId];
    }

    // 移除 DOM
    if (card.dom && card.dom.parentNode) {
      card.dom.parentNode.removeChild(card.dom);
    }

    // 清理 MutationObserver（防内存泄漏）
    if (card._contentWrap && card._contentWrap._imgObserver) {
      card._contentWrap._imgObserver.disconnect();
      card._contentWrap._imgObserver = null;
    }

    // 清理
    card.dom = null;
    card._contentWrap = null;
    card.floorDOM = {};
    card._floorMetaMap = {};
    card._keepFloors = {};
    card._floorNodes = {};
    card.floors = [];

    delete this._cards[questId];
    var idx = this._lru.indexOf(questId);
    if (idx >= 0) this._lru.splice(idx, 1);
    return true;
  };

  // ═══ 切换到指定 quest ═══
  CardPool.prototype.switchTo = async function (questId) {
    var qs = window.questStore;
    // [silent] switchTo called
    if (questId === this._activeId) { /* silent: already active */ return; }

    // 保存旧 card 滚动位置
    if (this._activeId && this._cards[this._activeId]) {
      var oldCard = this._cards[this._activeId];
      oldCard._userScrolledUp = oldCard._userScrolledUp || false;
      oldCard._scrollTop = oldCard.dom.parentNode ? oldCard.dom.parentNode.scrollTop : 0;
    }

    // 隐藏旧 card
    if (this._activeId && this._cards[this._activeId] && this._cards[this._activeId].dom) {
      this._cards[this._activeId].dom.style.display = 'none';
    }

    // 获取或创建目标 card
    var card = this.getOrCreate(questId);

    // 如果 card 是首次创建，或 quest 正在建楼（盘面持续更新），从 questStore 加载
    var _ag = (parent && parent.__qqq_agentPool) ? parent.__qqq_agentPool[questId] : null;
    var _isBuilding = _ag && _ag._stopState === 'sending';
    if ((card.totalFloors === 0 || _isBuilding) && qs) {
      await this._loadCardData(card);
    } else if (card.totalFloors === -1) {
      console.warn('[card-pool] card ' + questId + ' previously failed to load, skipping');
    } else if (card.totalFloors > 0 && qs && typeof qs.peekFloorMax === 'function') {
      // ★ 陈旧卡对账（唯一根治点）：旧判据只认「首次」（totalFloors === 0），卡一旦加载过就
      //   永不回盘。于是「别的面板/窗口后来建的楼层」在本面板的旧卡里永远不可见——切走再切回
      //   也看不见，用户读成「楼层掉了」；而磁盘上 all.json 完好，新开一个窗口/整窗刷新就又能
      //   看到（这就是本 bug 的指纹）。代价 = 一次目录 list（不读任何楼层内容），毫秒级。
      //   只有「磁盘最大层号 > 卡内最大层号」才重建 —— 正常切换零动作。
      try {
        var _diskMax = await qs.peekFloorMax(questId);
        var _cardMax = 0;
        for (var _cfi = 0; _cfi < card.floors.length; _cfi++) {
          var _cfn = card.floors[_cfi].floorNum || 0;
          if (_cfn > _cardMax) _cardMax = _cfn;
        }
        // 只认「还没为这个 diskMax 重建过」：孤儿目录（无 all.json）会让 diskMax 虚高，重建后
        // 仍小于它；不记标记就会每次切换都全量重载一次（把一次性开销变成常驻开销）。
        if (_diskMax > _cardMax && _diskMax > (card._diskMaxAtLoad || 0) && card._contentWrap) {
          console.log('[card-pool] stale card ' + questId + ': diskMax=' + _diskMax + ' > cardMax=' + _cardMax + ' → reload from disk');
          var _stBefore = 0;
          try { var _cnt0 = card.dom && card.dom.parentNode; if (_cnt0) _stBefore = _cnt0.scrollTop || 0; } catch (_) { }
          card._contentWrap.innerHTML = '';
          card.floorDOM = {};
          card.totalFloors = 0;
          card.floors = [];
          card._floorMetaMap = {};
          card._keepFloors = {};
          card._floorNodes = {};
          card._diskMaxAtLoad = _diskMax;
          await this._loadCardData(card);
          try { var _cnt1 = card.dom && card.dom.parentNode; if (_cnt1) _cnt1.scrollTop = _stBefore; } catch (_) { }
        }
      } catch (_sc) { }
    }
    // [silent] already loaded, skip

    // ★ 二次守卫：_loadCardData 是异步的，期间 _unloadQuest 可能已通过
    //   _handleSyncMessage 把 questActiveId 切回 draft 并隐藏了本 card。
    //   若此 card 对应的 quest 已非活跃 quest，不再显示，避免「显示 quest 内容
    //   但 q2 豆腐块显示 ~New quest~」的僵尸态。
    if (typeof questActiveId !== 'undefined' && questActiveId !== questId) {
      // quest 已被卸载 → 保持隐藏，不覆盖 _activeId
      return card;
    }

    // 显示目标 card
    card.dom.style.display = 'block';
    this._activeId = questId;

    // ★ 三次守卫：display='block' 之后再次检查（_unloadQuest 可能在 display 与
    //   此行之间执行，属于极端窄窗但非零概率）
    if (typeof questActiveId !== 'undefined' && questActiveId !== questId) {
      card.dom.style.display = 'none';
      this._activeId = (this._activeId === questId) ? null : this._activeId;
      return card;
    }

    // 恢复滚动位置
    var container = card.dom.parentNode;
    if (container) {
      container.scrollTop = card._scrollTop || 0;
    }

    // ★ 可见内容换了（切任务）→ 小搜索在新卡上重算（旧 marks 属于上一个任务的 DOM）
    try { if (typeof window._panelSearchRefresh === 'function') window._panelSearchRefresh(); } catch (_sr) { }

    return card;
  };

  // ═══ 从 questStore 加载 Card 数据 ═══
  CardPool.prototype._loadCardData = async function (card) {
    var qs = window.questStore;
    // [silent] _loadCardData called
    if (!qs) { console.warn('[card-pool] questStore unavailable, aborting load'); return; }
    try {
      var allFloors = await qs.loadAllFloors(card.id);
      var questMeta = await qs.load(card.id);

      card.floors = allFloors || [];
      card.totalFloors = card.floors.length;
      // ★ 保留建楼中楼层的 buildingFloor（_buildFloorDOM → startFloorTimer 依赖此标记不杀 timer）
      var _ag3 = (parent && parent.__qqq_agentPool) ? parent.__qqq_agentPool[card.id] : null;
      card.buildingFloor = (_ag3 && _ag3._stopState === 'sending' && _ag3._currentFloorNum && card.totalFloors > 0) ? _ag3._currentFloorNum : null;

      // 构建 floorMetaMap
      var root = qs ? qs.getProjectRoot() : null;
      for (var fi = 0; fi < card.floors.length; fi++) {
        var fData = card.floors[fi].data;
        var fNum = card.floors[fi].floorNum;
        card._floorMetaMap[fNum] = {
          questId: card.id,
          allTxtPath: fData.allTxtPath || '',
          houses: fData.houses || [],
          costWge: fData.costWge || 0,
          listWge: fData.listWge || 0
        };
      }

      // ★ passby 累计真理源（2026-09-21）：已封顶楼层的明细行三数（houses / tokens / wge）一律从 all.json 实数据
      //   逐步累计重算——禁再直读 all.json 里存储的 passby* 快照（历史 restore 归零/旧 bug 让 tokens 恒少算，
      //   f182 等旧楼层 houses/wge 也曾偏）。与 _restoreAgentFromStore 的重算口径完全同源。
      card._passbyCum = {};
      (function () {
        var _pfSorted = card.floors.slice().sort(function (a, b) { return (a.floorNum || 0) - (b.floorNum || 0); });
        var _cH = 0, _cT = 0, _cW = 0;
        for (var _pf = 0; _pf < _pfSorted.length; _pf++) {
          var _pfD = _pfSorted[_pf].data || {};
          var _pfHs = _pfD.houses || [];
          _cH += _pfHs.length;
          _cW += (_pfD.costWge || 0);
          for (var _ph = 0; _ph < _pfHs.length; _ph++) {
            var _phU = _pfHs[_ph] && _pfHs[_ph].usage;
            if (_phU) _cT += (_phU.prompt_tokens || 0) + (_phU.completion_tokens || 0);
          }
          card._passbyCum[_pfSorted[_pf].floorNum] = { houses: _cH, tokens: _cT, wge: _cW };
        }
      })();

      // 提取 quest 级 timings（用于停止态时钟渲染）
      var questTimings = (questMeta && questMeta.floorTimings) || [];

      // 构建视口 DOM：最近 _floorCap() 层（设置 ai.floorCap 16/32/64）
      var startIdx = Math.max(0, card.totalFloors - _floorCap());
      for (var i = startIdx; i < card.totalFloors; i++) {
        try {
          this._buildFloorDOM(card, card.floors[i], false, questTimings);
        } catch (e) {
          console.error('[card-pool] _buildFloorDOM failed for floor ' + card.floors[i].floorNum + ':', e && (e.message || e));
        }
      }

      // ★ 内存瘦身（2026-09-22）：只保留最近 _floorCap() 层的完整数据（DOM 渲染唯一所需）。
      //   更早楼层常驻 conversation（工具结果全量）/ lastUserInput / images（base64 缩略图）/
      //   _streamingText 纯属浪费——实测 q263（250 层 49.2MB）删四字段后仅剩 4.1MB（-92%）。
      //   安全前提（已审计）：card.floors 的消费者仅本文件——_buildFloorDOM 只渲染最近 cap 层；
      //   扩 cap / 跨面板 floor-completed / refreshCard 等需要旧楼层完整数据的路径一律磁盘全量重载。
      //   其余轻量字段（houses / costWge / allTxtPath / clockTiming …）原样保留供 passby 累计。
      try {
        var _keepFrom = Math.max(0, card.totalFloors - _floorCap());
        for (var _slimI = 0; _slimI < _keepFrom; _slimI++) {
          var _slimFe = card.floors[_slimI];
          if (!_slimFe || !_slimFe.data || _slimFe.data._slimmed) continue;
          delete _slimFe.data.conversation;
          delete _slimFe.data.lastUserInput;
          delete _slimFe.data.images;
          delete _slimFe.data._streamingText;
          _slimFe.data._slimmed = true;
        }
      } catch (_eSlim) { }

      // [silent] loaded card
    } catch (e) {
      console.error('[card-pool] loadCardData FAILED for ' + card.id + ':', e && (e.message || e));
      // 防御：标记 card 为已尝试加载，避免 switchTo 死循环重试
      card.totalFloors = -1;
    }
    // ★ 活跃卡内容刚重建（跨面板 floor-completed / floorCap 调整 / 陈旧卡重载）→ 小搜索重算。
    //   隐藏卡不动：切到它时由 switchTo 末尾统一重算。
    try {
      if (this._activeId === card.id && card.dom && card.dom.style.display !== 'none' && typeof window._panelSearchRefresh === 'function') {
        window._panelSearchRefresh();
      }
    } catch (_sr) { }
  };

  // ═══════════════════════════════════════════════════════════════
  // 流式对话渲染：将 conversation 数组转为 HTML（按消息类型分时序流）
  // ═══════════════════════════════════════════════════════════════
  // ═══ 唯一真理机：conversation → 显示 HTML（live onDone 与恢复共用） ═══
  // ★ 方案 C：flag 白名单，不依赖字符串匹配
  //   - _guideAck + role=assistant → 渲染引导确认
  //   - _injected + role=user       → 渲染注入消息
  //   - role=assistant + content    → 渲染 AI 文字回复
  //   - 其余一律不渲染（工具调用、工具结果、系统消息等）
  function _buildConversationFlowHtml(conv, fData) {
    if (!conv || !conv.length) {
      // ★ 仅在真正流式中断时展示 _streamingText（_streaming 为 true 才说明是中断，而非正常完成后的残留）
      if (fData && fData._streamingText && fData._streaming) {
        return '<div class="msg-flow-partial">' + _escHtml(fData._streamingText) + '</div><div class="msg-status">' + _escHtml(_qq('ai.status.printInterrupted', '⏳ 打印中断（已自动保存）')) + '</div>';
      }
      // ★ fatal 楼层兜底：conversation 为空时显示简要状态（红框由 floor-gap DOM 层单独渲染）
      if (fData && fData.floorFatal) {
        return '<div class="msg-status">' + _escHtml(_qq('ai.status.floorInterrupted', '⚠️ 楼层异常中断，对话已保存。')) + '</div>';
      }
      return '';
    }

    var parts = [];
    var seenFirstUser = false;
    var _guideAckPaired = false;   // 引导条目已自带绿条 → 紧随的确认会话消息不重复渲染

    for (var i = 0; i < conv.length; i++) {
      var m = conv[i];
      if (!m || typeof m !== 'object') continue;

      // 跳过第一个 user 消息（由 userEl 单独渲染）
      // ★ 引导条目（_injected）恒不算「问题气泡」，即使排在首个也不得被吞（引导块丢失的旁路）
      if (m.role === 'user' && !seenFirstUser && !m._injected) {
        seenFirstUser = true;
        continue;
      }

      // ═══ flag 白名单 ═══
      // ★ 引导条目（_injected user）= 引导事件的唯一 UI 真理：引导原文 + 确认回复（_guideAckText）同挂一条，
      //   恒随 conversation 落盘 → 终稿 innerHTML 重写 / 切卡重建 / 重启后红绿成对还原。
      //   data-guide-idx = 会话下标（_restoreGuideBlocksToContentWrap 按此去重，可反复调用）。
      if (m._injected && m.role === 'user') {
        var _injText = String(m.content || '').replace(/^\[GUIDE\]\s*/, '').trim();
        if (_injText) {
          parts.push('<div class="msg-flow-guide-inject" data-guide-idx="' + i + '"><div class="msg-flow-guide-hdr"><span class="msg-flow-icon">📌</span> ' + _escHtml(_qq('ai.guideInfo', '引导信息')) + '</div><div class="msg-flow-guide-body">' + _escHtml(_injText) + '</div></div>');
        }
        if (m._guideAckText) {
          var _ackT = String(m._guideAckText).replace(/^✅\s*/, '').trim();
          parts.push('<div class="msg-flow-guide-ack" data-guide-idx="' + i + 'a"><div class="msg-flow-guide-ack-hdr"><span class="msg-flow-icon">✅</span> ' + _escHtml(_qq('ai.guideAck', '已收到引导')) + '</div><div class="msg-flow-guide-ack-body">' + _escHtml(_ackT || _qq('ai.guideAck', '已收到引导')) + '</div></div>');
          _guideAckPaired = true;
        }
      } else if (m._guideAck && m.role === 'assistant') {
        // 旧楼层兜底：确认消息自带绿条（新数据已由引导条目呈现 → 消费标记，不重复）
        if (_guideAckPaired) {
          _guideAckPaired = false;
        } else {
          var _ackText = (m.content || _qq('ai.guideAck', '已收到引导')).replace(/^✅\s*/, '').trim();
          parts.push('<div class="msg-flow-guide-ack" data-guide-idx="' + i + '"><div class="msg-flow-guide-ack-hdr"><span class="msg-flow-icon">✅</span> ' + _escHtml(_qq('ai.guideAck', '已收到引导')) + '</div><div class="msg-flow-guide-ack-body">' + _escHtml(_ackText || _qq('ai.guideAck', '已收到引导')) + '</div></div>');
        }
      } else if (m._error && m.role === 'assistant') {
        // ★ 错误消息：跳过不渲染（红框由 DOM 层 floor-gap 单独管理）
      } else if (m.role === 'assistant' && !m.tool_calls && typeof m.content === 'string' && m.content) {
        // 普通 AI 文字回复（数据已在 EnvelopeStripper 清洗，直接渲染）
        var _rm = window.renderMarkdown;
        parts.push(typeof _rm === 'function' ? _rm(m.content) : _escHtml(m.content));
      }
      // else: 工具调用、工具结果、系统消息 → 一律跳过
    }

    // ★ 附加流式中断文本（仅在真正中断时，而非 floor 正常完成后残留的 _streamingText）
    if (fData && fData._streamingText && fData._streaming) {
      parts.push('<div class="msg-flow-partial">' + _escHtml(fData._streamingText) + '</div>');
      parts.push('<div class="msg-status">' + _escHtml(_qq('ai.status.printInterrupted', '⏳ 打印中断（已自动保存）')) + '</div>');
    }

    // ★ 工具执行总结（仅正常完成的 tool-only 楼层；fatal/流式中断不显示幽灵文本）
    if (parts.length === 0 && fData && fData.houses && fData.houses.length && !fData.floorFatal && !fData._streaming) {
      var _tc = 0;
      for (var _ti = 0; _ti < fData.houses.length; _ti++) {
        _tc += (fData.houses[_ti].toolCount || (fData.houses[_ti].tools ? fData.houses[_ti].tools.length : 0));
      }
      parts.push('<div class="msg-flow-tools-done">' + _escHtml(_qq('ai.toolsDone', '工具执行完毕') + (_tc > 0 ? _qq('ai.toolsDoneCount', '（{0} 次调用）', { 0: _tc }) : '')) + '</div>');
    }

    // ★ 红框不再由 _buildConversationFlowHtml 渲染 — 由 floor-gap DOM 层单独管理

    return parts.join('\n\n');
  }

  function _escHtml(s) {
    if (!s) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ═══ 图片信息填充：分辨率 + 文件大小 ═══
  // 文件大小来源：① 全局缓存 window.__qqqImgSizes（下载时 stat）② .img-info 已有则跳过
  function _formatFileSize(bytes) {
    if (!bytes || bytes < 0) return '';
    if (bytes < 1024) return bytes + 'B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + 'KB';
    return (bytes / 1048576).toFixed(2) + 'MB';
  }

  function _fillImgInfo(img, info) {
    if (!info || info.textContent) return;
    var w = img.naturalWidth || img.width || 0;
    var h = img.naturalHeight || img.height || 0;
    if (!w || !h) return;
    // ★ 大小在左，分辨率在右："1.3MB · 1024×1024"
    var parts = [];
    // 文件大小：优先从全局缓存读取（download 时 stat），fallback 到 data-filesize 属性
    var cacheKey = (img.src || '').replace(/^file:\/\/\//, '').replace(/\//g, '/').replace(/^\/[A-Z]:/, function (m) { return m.slice(1); });
    var cache = typeof window !== 'undefined' && window.__qqqImgSizes ? window.__qqqImgSizes : null;
    var sz = 0;
    if (cache) {
      // 直接匹配
      if (cache[cacheKey]) sz = cache[cacheKey];
      // fallback: 遍历缓存的 key，路径规范化后比对
      if (!sz) {
        var _ckNorm = cacheKey.replace(/\\/g, '/').toLowerCase();
        var _cacheKeys = Object.keys(cache);
        for (var _cki = 0; _cki < _cacheKeys.length; _cki++) {
          if (_cacheKeys[_cki].replace(/\\/g, '/').toLowerCase() === _ckNorm) {
            sz = cache[_cacheKeys[_cki]];
            break;
          }
        }
      }
    }
    // fallback: data-filesize 属性
    if (!sz) {
      var _ds = img.getAttribute && img.getAttribute('data-filesize');
      if (_ds) sz = parseInt(_ds, 10) || 0;
    }
    if (sz > 0) parts.push(_formatFileSize(sz));
    parts.push(w + '\u00d7' + h);
    info.textContent = parts.join(' \u00b7 ');
  }

  // ★ 本地图片补齐 Roam 按钮（覆盖旧缓存 ai_html / 裸 img 迁移等历史 DOM）
  function _ensureRoamBtn(wrap, img) {
    if (!img || !img.src || !/^file:\/\//i.test(img.src)) return;
    if (wrap.querySelector(':scope > .table-roam-btn')) return;
    var b = document.createElement('span');
    b.className = 'table-roam-btn';
    b.textContent = 'Roam';
    b.title = _qq('ai.roamLocate', '在 Roam 中定位此文件');
    b.setAttribute('data-i18n-title', 'ai.roamLocate');   // ★ 语言切换自动保鲜（父窗 updateDom 直刷）
    wrap.insertBefore(b, wrap.firstChild);
  }

  // ★ 图片底部三按钮 mem/file/path（2026-09-24 用户定案；纯英文零 i18n）——
  //   与悬浮预览层（shell-overlay）三按钮同款复制功能，位置 = 图片底部正中（大小分辨率左侧）：
  //   mem=复制图像进剪贴板（可粘贴）· file=复制文件本体（CF_HDROP）· path=复制路径
  function _ensureImgActBar(wrap, img) {
    if (!img || !img.src) return;
    if (wrap.querySelector(':scope > .img-act-bar')) return;
    var bar = document.createElement('span');
    bar.className = 'img-act-bar';
    var acts = [
      ['mem', 'Copy to memory (paste anywhere)'],
      ['file', 'Copy file (paste to chat / Roam / Explorer)'],
      ['path', 'Copy path']
    ];
    for (var _ai = 0; _ai < acts.length; _ai++) {
      var _ab = document.createElement('span');
      _ab.className = 'img-act-btn';
      _ab.textContent = acts[_ai][0];
      _ab.title = acts[_ai][1];
      _ab.setAttribute('data-act', acts[_ai][0]);
      bar.appendChild(_ab);
    }
    wrap.appendChild(bar);
  }

  // ★ 块复制按钮（代码框 / 表格）——位置 = 块底部正中（与图片三按钮同位）；图标 = 面包屑复制钮同款（qqq-icons 手绘 SVG qqi-copy；纯图标零 i18n）；
  //   点击 = 复制该块纯文本（代码框 = pre 文本；表格 = 表格可见文本，与悬浮预览层「复制到剪贴板」同源：单元格 \t / 行 \n）；
  //   桥 clipboard.writeText；桥缺失回落 execCommand——与面包屑复制按钮同机；✓ 800ms 反馈后图标还原
  function _blockCopyTarget(wrap) {
    if (!wrap) return null;
    return wrap.querySelector(':scope > pre') || wrap.querySelector(':scope > .table-inner') || wrap.querySelector(':scope > table');
  }
  function _blockCopyText(wrap) {
    var t = _blockCopyTarget(wrap);
    if (!t) return '';
    if (t.tagName === 'PRE') return t.textContent || '';
    return t.innerText || t.textContent || '';
  }
  function _ensureBlockCopyBtn(wrap) {
    if (!wrap) return;
    if (wrap.querySelector(':scope > .block-copy-btn')) return;
    var _tgt = _blockCopyTarget(wrap);
    if (!_tgt) return;  // 非代码框/表格（图片框）
    var b = document.createElement('span');
    b.className = 'block-copy-btn';
    b.title = _tgt.tagName === 'PRE' ? 'Copy code' : 'Copy table';
    var ico = (window.qqqIcons && window.qqqIcons.el) ? window.qqqIcons.el('copy') : (function () {
      var s = document.createElement('span'); s.className = 'qqi qqi-copy'; return s;
    })();
    b._qqiIco = ico;
    b.appendChild(ico);
    wrap.appendChild(b);
  }

  function _blockCopyDo(btn, text) {
    text = String(text || '').replace(/\n+$/, '');
    if (!text) return;
    var done = function (ok) {
      if (!ok || !btn) return;
      // ★ AI 交互遥测：复制 AI 回答的代码块/表格（与整条回答复制同计 `copy`）
      try { if (typeof _aiVig === 'function') _aiVig({ copy: 1 }); } catch (_) { }
      var ico = btn._qqiIco || btn.querySelector('.qqi');
      btn.textContent = '✓';
      setTimeout(function () { btn.textContent = ''; if (ico) btn.appendChild(ico); }, 800);
    };
    var b = null;
    try { b = (window.parent && window.parent.qqqideBridge) || null; } catch (_) { }
    if (b && b.clipboard && b.clipboard.writeText) {
      b.clipboard.writeText(text).then(function () { done(true); }).catch(function () { done(false); });
      return;
    }
    var ok = false;
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (_) { }
    done(ok);
  }

  // img → 本地文件路径：dataset.localPath 优先（恢复渲染回填），file URL 解码兜底
  //   ★ 逆映射唯一机器 = core/file-url.js 的 qqqFilePathFromUrl（POSIX 前导斜杠由它补回）
  function _imgActLocalPath(img) {
    if (!img) return null;
    if (img.dataset && img.dataset.localPath) return img.dataset.localPath;
    var p = window.qqqFilePathFromUrl(img.src || '');
    if (p) return p;
    if (/^[A-Za-z]:[\\/]/.test(img.src || '')) return img.src;
    return null;
  }

  function _imgActQoast(msg, type) {
    try {
      if (window.parent && window.parent.qqqideQoast) {
        window.parent.qqqideQoast.show(msg, { type: type || 'info', duration: 2500 });
      }
    } catch (_) { }
  }

  // 已渲染的 <img> → PNG dataURL：磁盘文件已不在（临时区被清/文件被删）时的兜底——
  //   像素还在内存里，画面看得见就应该拷得走。拿不到（未加载/跨域污染）→ null（如实失败）
  function _imgCanvasDataUrl(img) {
    try {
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

  // 三动作执行（桥 = parent.qqqideBridge.clipboard.*，与悬浮预览层同源）
  function _imgActDo(act, img) {
    var b = null;
    try { b = (window.parent && window.parent.qqqideBridge) || null; } catch (_) { }
    var p = _imgActLocalPath(img);
    var src = (img && img.src) || '';
    var _okToast = function (key, fb) { _imgActQoast(_qq(key, fb), 'success'); };
    var _failToast = function () { _imgActQoast(_qq('shell.overlay.copyFailed', '复制失败'), 'error'); };
    if (act === 'mem') {
      var payload = p ? { path: p } : (/^data:/i.test(src) ? { dataUrl: src } : null);
      if (!b || !b.clipboard || !b.clipboard.writeImage) { _failToast(); return; }
      // ★ 磁盘文件已不在（或压根没本地路径）→ 用已渲染的像素（mem 的语义是「图进内存」，与文件在不在无关）
      var _memByCanvas = function () {
        var du = _imgCanvasDataUrl(img);
        if (!du) { _failToast(); return; }
        b.clipboard.writeImage({ dataUrl: du }).then(function (ok2) {
          if (ok2) _okToast('shell.overlay.memOk', '图片已进入内存，可直接粘贴'); else _failToast();
        }).catch(_failToast);
      };
      if (!payload) { _memByCanvas(); return; }
      b.clipboard.writeImage(payload).then(function (ok) {
        if (ok) _okToast('shell.overlay.memOk', '图片已进入内存，可直接粘贴'); else _memByCanvas();
      }).catch(_memByCanvas);
      return;
    }
    if (!p) {
      var _noMsg = (/^data:/i.test(src) ? _qq('shell.overlay.noLocalPath', '该图片无本地路径') : _qq('shell.overlay.noLocalFile', '该图片无本地文件，无法复制文件'));
      _imgActQoast(_noMsg, 'info');
      return;
    }
    if (act === 'file') {
      if (!b || !b.clipboard || !b.clipboard.writeFiles) { _failToast(); return; }
      // ★ 磁盘文件已不在（被清/被删）→ 把屏上像素写回原路径（自愈：楼层引用随之复活，稍后还能再打开）
      //   ，再复制文件。写回只在「原目录还在」时做（不复活已删的幽灵目录），否则如实失败。
      var _fileByCanvas = function () {
        try {
          var du = _imgCanvasDataUrl(img);
          var b64 = du ? du.slice(du.indexOf(',') + 1) : '';
          if (!b64 || !b.fs || !b.fs.writeBase64) { _failToast(); return; }
          var dir = p.replace(/[\\/][^\\/]*$/, '');
          Promise.resolve(b.fs.exists ? b.fs.exists(dir) : true).then(function (dx) {
            if (dx === false) { _failToast(); return null; }
            return b.fs.writeBase64(p, b64).then(function () { return b.clipboard.writeFiles([p]); }).then(function (ok2) {
              if (ok2) _okToast('shell.overlay.fileOk', '文件已复制，可直接粘贴'); else _failToast();
            });
          }).catch(_failToast);
        } catch (_) { _failToast(); }
      };
      b.clipboard.writeFiles([p]).then(function (ok) {
        if (ok) _okToast('shell.overlay.fileOk', '文件已复制，可直接粘贴'); else _fileByCanvas();
      }).catch(_fileByCanvas);
      return;
    }
    if (act === 'path') {
      if (!b || !b.clipboard || !b.clipboard.writeText) { _imgActQoast(_qq('shell.overlay.copyFailed', '复制失败'), 'error'); return; }
      b.clipboard.writeText(p).then(function () {
        _imgActQoast(_qq('shell.overlay.copied', '已复制'), 'success');
      }).catch(function () { _imgActQoast(_qq('shell.overlay.copyFailed', '复制失败'), 'error'); });
    }
  }

  function _populateImgInfos(container) {
    if (!container || !container.querySelectorAll) return;
    // ★ 自匹配（2026-09-28 修复）：MutationObserver 的 addedNode 本身可能就是一个 .table-wrap——
    //   ① onDone 全量 innerHTML（首 house）： <div.table-wrap> 被 HTML 解析器从 <p> 里弹出，成为顶层直接添加节点
    //   ② 流式 _lastParaEl.innerHTML 同理；querySelectorAll 不含自身 → 曾漏挂 mem/file/path 三按钮
    var wraps = [];
    if (container.nodeType === 1 && container.classList && container.classList.contains('table-wrap')) wraps.push(container);
    var _descWraps = container.querySelectorAll('.table-wrap');
    for (var _di = 0; _di < _descWraps.length; _di++) wraps.push(_descWraps[_di]);
    for (var _wi = 0; _wi < wraps.length; _wi++) {
      var _img = wraps[_wi].querySelector(':scope > img');
      var _inf = wraps[_wi].querySelector(':scope > .img-info');
      if (_img && _inf) _fillImgInfo(_img, _inf);
      _ensureRoamBtn(wraps[_wi], _img);
      _ensureImgActBar(wraps[_wi], _img);
      _ensureBlockCopyBtn(wraps[_wi]);  // ★ 代码框/表格复制钮同机挂载（初始扫描 + Observer 双路幂等）
    }
  }

  // ★ 统一入口：一次性设置图片分辨率支持（扫描 + 委托 + Observer）
  function _setupImgSupport(contentWrap) {
    if (contentWrap._imgSupportReady) return;
    contentWrap._imgSupportReady = true;

    // ① 委托 load 捕获：任何 <img> 加载完成 → 自动填分辨率
    //    捕获阶段 + 事件冒泡，无论图片何时/以何种方式进入 DOM 都生效
    contentWrap.addEventListener('load', function (e) {
      var img = e.target;
      if (img.tagName !== 'IMG') return;
      var wrap = img.closest('.table-wrap');
      if (!wrap) return;
      var info = wrap.querySelector(':scope > .img-info');
      if (info) _fillImgInfo(img, info);
      // ★ 兜底（2026-09-28）：任何图片 load 完成即确保三按钮存在（防 Observer 漏网；幂等）
      _ensureImgActBar(wrap, img);
    }, true);

    // ② 初始扫描：处理已缓存/已加载的图片
    _populateImgInfos(contentWrap);

    // ③ MutationObserver：流式渲染中后续插入的子树
    var _obs = new MutationObserver(function (mutations) {
      for (var _mi = 0; _mi < mutations.length; _mi++) {
        var _nodes = mutations[_mi].addedNodes;
        for (var _ni = 0; _ni < _nodes.length; _ni++) {
          var _node = _nodes[_ni];
          // ★ 叶子元素（无子元素且本体不是 .table-wrap）不可能含可挂载对象 → 免去一趟全子树扫描
          if (_node.nodeType === 1 && (_node.firstElementChild || (_node.classList && _node.classList.contains('table-wrap')))) {
            _populateImgInfos(_node);
          }
        }
      }
    });
    _obs.observe(contentWrap, { childList: true, subtree: true });
    contentWrap._imgObserver = _obs;
  }

  // ═══ 悬浮预览翻页序列（AI 面板唯一实现）═══
  //   会话（当前 quest 卡）内全部图片按显示顺序：AI 回复图片（.img-wrap）+ 用户附件缩略图（.msg-img-wrap）；
  //   裂图（onerror 隐去 display:none）不入列。返回 {list:[{src,localPath}], index}；缺卡片/不足两张 → null。
  function _aiImgNav(imgEl) {
    try {
      if (!imgEl || !imgEl.closest) return null;
      var cardEl = imgEl.closest('.card');
      if (!cardEl) return null;
      var nodes = cardEl.querySelectorAll('.img-wrap > img, .msg-img-wrap > img');
      var list = [], index = -1;
      for (var i = 0; i < nodes.length; i++) {
        var im = nodes[i];
        if (im.style.display === 'none') continue;
        if (!im.src) continue;
        if (im === imgEl) index = list.length;
        list.push({ src: im.src, localPath: _imgActLocalPath(im) });   // ★ 路径解码兜底（.img-wrap 无 dataset.localPath 时由 file:/// 解析——旋转记忆/文件按钮依赖）
      }
      return (index >= 0 && list.length > 1) ? { list: list, index: index } : null;
    } catch (_) { return null; }
  }

  // ═══ 构建单层楼的 DOM（插入 card._contentWrap） ═══
  // isBuilding: 是否在建楼层（在建楼层需要额外的 streaming 标记）
  CardPool.prototype._buildFloorDOM = function (card, floorEntry, isBuilding, questTimings) {
    var fData = floorEntry.data;
    var fNum = floorEntry.floorNum;
    if (card.floorDOM[fNum]) return;  // 已存在
    questTimings = questTimings || [];

    var frag = document.createDocumentFragment();

    // ① 渲染用户消息（纯文本，不渲染 Markdown）
    // ★ 优先 quest.sq3 预计算 question（已剥离 CURRENT TIME + 系统提示词）
    var _qText = fData.question || '';
    if (!_qText) {
      var _conv = fData.conversation || [];
      // ★ 跳过 _persistent 消息（系统提示词/rules），找真正的用户问题
      for (var _cqi = 0; _cqi < _conv.length; _cqi++) {
        if (_conv[_cqi].role === 'user' && !_conv[_cqi]._persistent && _conv[_cqi].content) {
          _qText = _conv[_cqi].content;
          break;
        }
      }
    }
    // ★ 剥离尾部 [CURRENT TIME: ...] 块
    if (_qText) {
      var _ctIdx = _qText.indexOf('\n\n[CURRENT TIME:');
      if (_ctIdx > 0) _qText = _qText.slice(0, _ctIdx);
    }
    var userEl = null;
    if (_qText) {
      userEl = document.createElement('div');
      userEl.className = 'msg msg-user';
      userEl.style.whiteSpace = 'pre-wrap';
      userEl._floor = fNum;
      var getUDC = window.getUserDisplayContent;
      var displayContent = typeof getUDC === 'function'
        ? getUDC(_qText)
        : _qText;
      userEl.textContent = displayContent;
      if (typeof _addCopyBtnToUserMsg === 'function') _addCopyBtnToUserMsg(userEl);
      // ★ 恢复图片（背包图片引用）
      if (fData.images && fData.images.length > 0) {
        var imgRow = document.createElement('div');
        imgRow.style.cssText = 'margin-top:6px;';
        var _imgQuestId = card.id;
        var _imgFloorNum = fNum;
        for (var imi = 0; imi < fData.images.length; imi++) {
          var img = fData.images[imi];
          var wrap = document.createElement('span');
          wrap.className = 'msg-img-wrap';
          var imgEl = document.createElement('img');
          // ★ 优先用 dataUrl（缩略图），否则尝试从磁盘加载
          if (img.dataUrl) {
            imgEl.src = img.dataUrl;
          } else if (img.fileName && fData._fDir) {
            imgEl.src = fData._fDir + img.fileName;
          } else if (img.fileName && window.questStore && typeof window.questStore.resolveFloorDir === 'function') {
            // ★ 无 _fDir 时直接动态解析（极少发生，新 quest 首次建楼）
            window.questStore.resolveFloorDir(_imgQuestId, _imgFloorNum).then(function (_fDir) {
              if (_fDir) imgEl.src = _fDir + img.fileName;
            });
          }
          // ★ 防 _fDir 过期（quest 目录被 lazyRenameScan rename 后）→ onerror 重试
          if (img.fileName && !img.dataUrl && window.questStore && typeof window.questStore.resolveFloorDir === 'function') {
            (function (_qId, _fNum, _fn) {
              imgEl.addEventListener('error', function __retryImg() {
                if (this._retried) return;
                this._retried = true;
                window.questStore.resolveFloorDir(_qId, _fNum).then(function (_fDir2) {
                  if (_fDir2 && _fDir2 + _fn !== this.src) {
                    this.src = _fDir2 + _fn;
                  }
                }.bind(this));
              });
            })(_imgQuestId, _imgFloorNum, img.fileName);
          }
          if (img.fileName) imgEl.dataset.fileName = img.fileName;
          // ★ 完整本地路径（展开按钮 open-image 时透传给 overlay，dataUrl 缩略图场景文件/路径按钮依赖）
          if (img.fileName && fData._fDir) imgEl.dataset.localPath = fData._fDir + img.fileName;
          wrap.appendChild(imgEl);
          var badge = document.createElement('span');
          badge.className = 'msg-img-badge';
          badge.textContent = '#' + (img.id || (imi + 1));
          badge.onclick = (function (imgData, fDir, _qId, _fNum, _imgEl) {
            return function (ev) {
              ev.stopPropagation();
              var srcUrl = imgData.dataUrl;
              var b64 = imgData.base64 || '';
              var _nav = _aiImgNav(_imgEl);   // 翻页上下文（会话图片顺序；不在卡内 → null）
              if (!srcUrl && imgData.fileName) {
                if (fDir) srcUrl = fDir + imgData.fileName;
                // ★ badge 点击也用动态解析防 _fDir 过期
                if (window.questStore && typeof window.questStore.resolveFloorDir === 'function') {
                  window.questStore.resolveFloorDir(_qId, _fNum).then(function (_fDir2) {
                    if (_fDir2 && _fDir2 !== fDir) {
                      if (typeof openLightbox === 'function') openLightbox(_fDir2 + imgData.fileName, b64, _fDir2 + imgData.fileName, _nav);
                    }
                  });
                }
              }
              if (typeof openLightbox === 'function') {
                if (srcUrl) openLightbox(srcUrl, b64, (fDir && imgData.fileName) ? fDir + imgData.fileName : null, _nav);
              }
            };
          })(img, fData._fDir || '', _imgQuestId, _imgFloorNum, imgEl);
          wrap.appendChild(badge);
          imgRow.appendChild(wrap);
        }
        if (userEl) userEl.appendChild(imgRow);
      }
      if (userEl) frag.appendChild(userEl);
    }

    // ①b AI 等级 + 启动时间指示器（用户消息与 AI 回复之间）
    // ★ 致命楼（0 house）不显示 aq1：AI 从未启动过，无启动时间可言
    if (fData.aiStartTime && fData.tierLabel && !fData.floorFatal) {
      var tierEl = document.createElement('div');
      tierEl.className = 'msg-tier-indicator';
      tierEl.dataset.fn = String(fNum);   // ★ aq 归属（_refreshAqLine 校验防跨层误刷）
      // ★ 2026-09-07 aq 楼层闭环：重建渲染同款格式（fData 持久化字段，旧数据回落 aiBackpackEst 单值）
      var _bpS = (fData.aiBackpackStartK > 0) ? fData.aiBackpackStartK : (fData.aiBackpackEst || 0);
      var _bpM = (fData.aiBackpackMaxK > 0) ? fData.aiBackpackMaxK : 0;
      var _tierTxt = fData.tierLabel + ' · ' + fData.aiStartTime + ' · ' + '\u2726' + (_bpS || '?') + 'K';
      if (_bpM > _bpS) _tierTxt += ' ' + _bpM + 'K';
      tierEl.textContent = _tierTxt;
      frag.appendChild(tierEl);
    }

    // ② 渲染 AI 回复
    var aiEl = document.createElement('div');
    aiEl.className = 'msg msg-ai';
    aiEl._floor = fNum;
    aiEl._contentWrap = document.createElement('div');

    // ★ V12：ai_html 由 _buildConversationFlowHtml(conv) 全量重建（含所有 house + 引导块）
    //   仅当 ai_html 为空时才回退到现场渲染
    // ★ 幽灵文本清理：老代码 _streaming 未设 true 导致 ai_html 焙入"工具执行完毕"，
    //   _streaming 真则表明楼未建完（快照），丢弃预渲染 ai_html 换现场重渲
    var conv = fData.conversation || [];
    var flowHtml = fData.ai_html || '';
    // ★ 2026-10-03 根治（q359 f43 实锤）：守卫从「仅认 tools-done 标记」放宽为「凡未完结快照一律弃用」——
    //   楼层跨面板迁移断链时快照可冻结在半途（f43 冻结在 ~47% 处、终稿从未写入快照；无标记的冻结快照
    //   曾漏网被当真理渲染 →「切走再切回」仍显残缺）。conversation 是唯一真理源。
    if (fData._streaming && flowHtml) {
      flowHtml = '';  // ★ 舍弃未完结（可能冻结）的 stale ai_html
    }
    // ★ 补充：老代码 _streaming 未设，查 agent pool 确认活楼 → 活楼就留空（不印幽灵）
    if (flowHtml && flowHtml.indexOf('msg-flow-tools-done') >= 0 && !fData._streaming) {
      var _liveAg2 = parent.__qqq_agentPool && parent.__qqq_agentPool[card.id];
      if (_liveAg2 && _liveAg2._stopState === 'sending' && _liveAg2._currentFloorNum === fNum) {
        flowHtml = '';
      }
    }
    // ★ 2026-09-11 repair_nl 楼层（q282 f5/f6）：自动重排屋替换过对话文本，ai_html 快照可能产自
    //   修复前的旧 DOM（onDone 传参历史 bug）→ 快照不可信。conversation 是唯一真理源 → 凡含
    //   repair_nl 屋的楼层，恢复时一律从 conversation 重建（幂等：快照好则重建等价，快照坏则自愈）。
    if (flowHtml && Array.isArray(fData.houses) && fData.houses.some(function (h) { return h && h.type === 'repair_nl'; })) {
      flowHtml = '';
    }
    if (!flowHtml && typeof _buildConversationFlowHtml === 'function') {
      flowHtml = _buildConversationFlowHtml(conv, fData);
    }
    aiEl._contentWrap.innerHTML = flowHtml;
    // ★ 诊断：记录 card 重建渲染（render-log.jsonl，2MB 双代轮转）
    if (typeof _logRenderEvent === 'function') {
      _logRenderEvent('card_rebuild', card.id, fNum, flowHtml || '');
    }
    // ★ V12：ai_html 由 _buildConversationFlowHtml 重建（含引导块），_restoreGuideBlocksToContentWrap 仅作 DOM 级去重兜底
    if (typeof window._restoreGuideBlocksToContentWrap === 'function') {
      window._restoreGuideBlocksToContentWrap(aiEl._contentWrap, conv, fNum);
    }
    // ★ 后处理：将裸 <img>（旧格式缓存/回退渲染）统一包裹为 .table-wrap.img-wrap
    var _bareImgs = aiEl._contentWrap.querySelectorAll('img');
    for (var _bi = 0; _bi < _bareImgs.length; _bi++) {
      var _bImg = _bareImgs[_bi];
      if (_bImg.closest('.table-wrap')) continue;
      var _twrap = document.createElement('div');
      _twrap.className = 'table-wrap img-wrap';
      var _tbtn = document.createElement('span');
      _tbtn.className = 'table-view-btn';
      _tbtn.textContent = 'View';
      var _iinfo = document.createElement('span');
      _iinfo.className = 'img-info';
      _bImg.parentNode.insertBefore(_twrap, _bImg);
      _twrap.appendChild(_tbtn);
      _twrap.appendChild(_iinfo);
      // ★ 本地图片挂 Roam 按钮（hover 定位到文件目录并选中）
      if (/^file:\/\//i.test(_bImg.src || '')) {
        var _rbtn = document.createElement('span');
        _rbtn.className = 'table-roam-btn';
        _rbtn.textContent = 'Roam';
        _rbtn.title = _qq('ai.roamLocate', '在 Roam 中定位此文件');
        _rbtn.setAttribute('data-i18n-title', 'ai.roamLocate');   // ★ 语言切换自动保鲜（父窗 updateDom 直刷）
        _twrap.appendChild(_rbtn);
      }
      _twrap.appendChild(_bImg);
    }
    aiEl.appendChild(aiEl._contentWrap);


    // ★ AI 复制按钮（左侧，复制原始 Markdown）
    if (typeof _addCopyBtnToAiMsg === 'function') {
      // ★ 只取当前楼层（fNum）的 assistant content，不串全量对话
      var _aiRawParts = [];
      for (var _ci = 0; _ci < conv.length; _ci++) {
        var _cm = conv[_ci];
        if (_cm && _cm.role === 'assistant' && _cm._floor === fNum && !_cm.tool_calls && !_cm._guideAck && !_cm._error && typeof _cm.content === 'string' && _cm.content) {
          _aiRawParts.push(_cm.content);
        }
      }
      var _aiRaw = _aiRawParts.join('\n\n');
      _addCopyBtnToAiMsg(aiEl, _aiRaw);
    }
    // ★ 统一填充所有 .img-info（覆盖新渲染 + 旧格式迁移 + load 委托 + Observer）
    _setupImgSupport(aiEl._contentWrap);
    // ★ 本地路径链接机：楼层正文/历史 ai_html 中滴本地路径 → 可点击（幂等，已有锚点跳过）
    try { if (typeof window.linkifyLocalPaths === 'function') window.linkifyLocalPaths(aiEl._contentWrap); } catch (_eLp) { }
    // ★ 存在性探针（权威渲染点）：确认存在才显链，不存在立即还原纯文本；会话缓存零重复 stat
    try { if (typeof window.probeLocalPathLinks === 'function') window.probeLocalPathLinks(aiEl._contentWrap); } catch (_ePr) { }
    // ★ 事件委托（点击）：继续任务链接 + 表格/代码块预览
    //   表格/代码块从 DOM 自描述内容读取，零全局状态，跨面板切换不失效
    aiEl._contentWrap.addEventListener('click', function (e) {
      var link = e.target.closest('.msg-err-continue');
      if (link) {
        e.preventDefault();
        // ★ fatal 态恢复：点击"继续任务"触发完整恢复管线（归属 = 链接所在的那张卡，禁读面板指针）
        var _ownL = cardPool._linkOwner(aiEl._contentWrap, null);
        var _curQuestId = _ownL.questId;
        var _curAgent = _ownL.agent;
        if (_curAgent && _curAgent._stopState === 'fatal') {
          if (!link._qqqRecoveryBusy) {
            link._qqqRecoveryBusy = true;
            if (typeof _startRecovery === 'function') _startRecovery(_curQuestId, _curAgent, link);
          }
          return;
        }
        if (typeof $input !== 'undefined' && $input) $input.focus();
        if (typeof scrollToBottom === 'function') scrollToBottom(true);
        return;
      }
      var roamBtn = e.target.closest('.table-roam-btn');
      if (roamBtn) {
        var _wrapR = roamBtn.closest('.table-wrap');
        var _imgR = _wrapR ? _wrapR.querySelector(':scope > img') : null;
        if (_imgR && _imgR.src && typeof _postToHost === 'function') {
          _postToHost({ type: 'qqqide-overlay', action: 'reveal-in-roam', src: _imgR.src });
        }
        return;
      }
      var _actBtn = e.target.closest('.img-act-btn');
      if (_actBtn) {
        var _wrapA = _actBtn.closest('.table-wrap');
        var _imgA = _wrapA ? _wrapA.querySelector(':scope > img') : null;
        if (_imgA) _imgActDo(_actBtn.getAttribute('data-act'), _imgA);
        return;
      }
      var _copyBtn = e.target.closest('.block-copy-btn');
      if (_copyBtn) {
        _blockCopyDo(_copyBtn, _blockCopyText(_copyBtn.closest('.table-wrap')));
        return;
      }
      var btn = e.target.closest('.table-view-btn');
      if (btn) {
        var wrap = btn.closest('.table-wrap');
        if (wrap) {
          var img = wrap.querySelector(':scope > img');
          // ★ 仅 .img-wrap 走图片路径，代码块内含 <img>（渲染管线误判）不走 open-image
          if (img && img.src && wrap.classList.contains('img-wrap') && typeof _postToHost === 'function') {
            var _imgNav = _aiImgNav(img);
            var _imgMsg = { type: 'qqqide-overlay', action: 'open-image', src: img.src, localPath: _imgActLocalPath(img) };   // ★ 解码兜底（同 _aiImgNav）
            if (_imgNav) _imgMsg.nav = _imgNav;
            _postToHost(_imgMsg);
          } else {
            var pre = wrap.querySelector(':scope > pre');
            var inner = wrap.querySelector(':scope > .table-inner');
            var content = pre ? pre.outerHTML : (inner ? inner.innerHTML : '');
            if (content && typeof _postToHost === 'function') {
              _postToHost({ type: 'qqqide-overlay', action: 'open-table', html: '<div class="msg-ai">' + content + '</div>' });
            }
          }
        }
      }
    });
    // 存储完整对话文本（用于全文检索等）
    var fullText = '';
    for (var ci = 0; ci < conv.length; ci++) {
      if (typeof conv[ci].content === 'string') fullText += conv[ci].content + '\n';
    }
    if (fData._streamingText) fullText += fData._streamingText;
    aiEl._fullText = fullText;

    // ★ 致命楼（0 house）不创建时钟/A1豆腐块：AI 未启动，无统计意义
    if (!fData.floorFatal) {
      // ③ 创建电子钟+饼图（最底部锚点）
      var _initClk = window._initClockBlock;
      if (typeof _initClk === 'function') {
        _initClk(aiEl);
      }

      // ④ 创建 A1 豆腐块（clockBlock 已存在，insertBefore 精准插入时钟上方）
      // 铁律顺序: A4 → A1 → clock，先创建下层锚点
      var meta = card._floorMetaMap[fNum];
      var a1El = null;
      var _a1Path = (meta && meta.allTxtPath) || '';
      var _initA1 = window._initA1Block;
      var _updA1 = window._updateA1Row1;
      var _cntR = window._countRooms;
      if (typeof _initA1 === 'function') {
        a1El = _initA1(aiEl, _a1Path, card.id, fNum);
        if (a1El) {
          var hCount = (fData.house_count != null) ? fData.house_count : (meta && meta.houses ? meta.houses.length : 0);
          var _fallbackRc = (typeof _cntR === 'function' && meta && meta.houses) ? _cntR(meta.houses) : 0;
          var rCount = (fData.room_count != null && fData.room_count > 0) ? fData.room_count : _fallbackRc;
          if (typeof _updA1 === 'function') {
            _updA1(a1El, fNum, hCount, rCount);
          }
          var _fs = fData.fileStats;
          if (_fs && a1El._r2a) {
            a1El._r2a.textContent = 'FILE ' + (_fs.fileCount || 0);
            a1El._r2b.textContent = '   ROW +' + (_fs.added || 0) + ' -' + (_fs.deleted || 0);
            if (a1El._r2) {
              var _hasChg = (_fs.fileCount || 0) > 0 || (_fs.added || 0) > 0 || (_fs.deleted || 0) > 0;
              a1El._r2.style.display = _hasChg ? '' : 'none';
            }
          }
          var bridge2 = window.parent && window.parent.qqqideBridge;
          if (bridge2 && _a1Path) {
            bridge2.fs.stat(_a1Path).then(function (st) {
              if (st && st.size && typeof _updA1 === 'function') {
                _updA1(a1El, fNum, hCount, rCount, st.size);
              }
            }).catch(function () { });
          }
        }
      }
    }

    // ④b 恢复 A4 文件快照块（仅在时钟存在时，即非致命楼）
    if (aiEl._clockBlock && typeof window._a4RestoreBlock === 'function' && fData.a4Snapshots && fData.a4Snapshots.length) {
      var _a4NumId = 0;
      if (window.questStore && window.questStore._index) {
        for (var _qi = 0; _qi < window.questStore._index.length; _qi++) {
          if (window.questStore._index[_qi].id === card.id) { _a4NumId = window.questStore._index[_qi].numericId || 0; break; }
        }
      }
      window._a4RestoreBlock(aiEl, fData.a4Snapshots, _a4NumId, fNum);
    }

    // ⑤ 时钟渲染：活楼重连 timer，死楼用静态 timing
    // ★ 致命楼无时钟块，跳过
    if (!aiEl._clockBlock) { /* skip */ } else {
      var _liveAg = parent.__qqq_agentPool && parent.__qqq_agentPool[card.id];
      var _isLiveBuilding = _liveAg && _liveAg._stopState === 'sending' && _liveAg._currentFloorNum === fNum;
      if (_isLiveBuilding && typeof startFloorTimer === 'function') {
        // ★ 活楼重连：启动 live timer，不设 dark 态
        startFloorTimer(aiEl, _liveAg, true);
        // 恢复成本显示
        if (_liveAg._floorCostWge && aiEl._clockCost) {
          var _rawGe = _liveAg._floorCostWge / 10000;
          var _displayGe = typeof _formatGeDisplay === 'function' ? _formatGeDisplay(_rawGe) : _rawGe.toFixed(2);
          aiEl._clockCost._rawGe = typeof _formatGeRaw === 'function' ? _formatGeRaw(_rawGe) : _rawGe.toFixed(4);
          var _rawListGeLive = (_liveAg._floorListWge || 0) / 10000;
          aiEl._clockCost._rawListGe = typeof _formatGeRaw === 'function' ? _formatGeRaw(_rawListGeLive) : _rawListGeLive.toFixed(4);
          aiEl._clockCost._floorListMiss = !!_liveAg._floorListMiss;
          aiEl._clockCost.textContent = _displayGe + ' ge' + ((_liveAg._floorHadBilling && _liveAg._floorCostWge === 0) ? ' Free' : '') + (_liveAg._floorByokUsed ? ' BYOK' : '');
          aiEl._clockCost.style.display = 'inline';
          aiEl._clockCost._houses = _liveAg._houses || [];
          aiEl._clockCost._floorNum = fNum;
          aiEl._clockCost._passby = { questId: card.id, floorNum: fNum, houses: (_liveAg._passbyBaseHouses || 0) + (_liveAg._houses ? _liveAg._houses.length : 0), tokens: (_liveAg._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(_liveAg) : 0), wge: (_liveAg._passbyBaseWge || 0) + (_liveAg._floorCostWge || 0), drift: _liveAg._serverDrift || 0, city: _liveAg._serverCity || '' };
        }
      } else {
        // 已封顶楼层：始终设时钟为停止态（dark），不管是否找到计时数据
        if (aiEl._clockBlock) {
          aiEl._clockBlock.className = 'msg-ai-clock';
        }
        var timing = fData.clockTiming || null;
        if (!timing) {
          for (var ti = 0; ti < questTimings.length; ti++) {
            if (questTimings[ti].floorIndex === fNum) { timing = questTimings[ti]; break; }
          }
        }
        // ★ 楼层完结时刻（悬停第二行）：终结记录 finishedAt 优先；缺失（崩溃/强杀中断、旧数据）
        //   → 最后一次落盘 savedAt 近似（≈ 前缀）
        var _doneMs2 = (timing && timing.finishedAt) ? Date.parse(timing.finishedAt) : 0;
        if (_doneMs2 > 0) {
          aiEl._floorDoneTs = _doneMs2;
        } else if (fData.savedAt) {
          aiEl._floorDoneTs = fData.savedAt;
          aiEl._floorDoneApprox = true;
        }
        if (timing && aiEl._clockMin && aiEl._clockCanvas) {
          // ★ 防御（2026-09-06）：历史 record 曾含 NaN（JSON→null）/跨轴负 durationMs → 归一非负，防灰饼+负分钟
          var _durMs = (typeof timing.durationMs === 'number' && isFinite(timing.durationMs)) ? Math.max(0, timing.durationMs) : 0;
          var totalS = Math.floor(_durMs / 1000);
          var min = Math.floor(totalS / 60);
          var sec = totalS % 60;
          aiEl._clockMin.textContent = min + 'm';
          aiEl._clockSec.textContent = ':' + (sec < 10 ? '0' : '') + sec + 's';
          var _dp = window.drawPie;
          if (typeof _dp === 'function') {
            _dp(aiEl._clockCanvas, {
              networkMs: timing.networkMs || 0,
              aiMs: timing.aiMs || 0,
              otherMs: timing.otherMs || 0,
              totalMs: _durMs
            });
          }
          aiEl._clockCanvas.style.visibility = 'visible';
        }
      }
    }

    // ⑥ 恢复历史楼层成本显示
    if (aiEl._clockBlock && fData.costWge && aiEl._clockCost) {
      var _rawGe = fData.costWge / 10000;
      var _displayGe = typeof _formatGeDisplay === 'function' ? _formatGeDisplay(_rawGe) : _rawGe.toFixed(2);
      var isFree = fData.floorFree === true;
      aiEl._clockCost._rawGe = typeof _formatGeRaw === 'function' ? _formatGeRaw(_rawGe) : _rawGe.toFixed(4);
      var _listWgeR = fData.listWge || 0;
      aiEl._clockCost._rawListGe = typeof _formatGeRaw === 'function' ? _formatGeRaw(_listWgeR / 10000) : (_listWgeR / 10000).toFixed(4);
      aiEl._clockCost._floorListMiss = false;
      aiEl._clockCost.textContent = _displayGe + ' ge' + (isFree ? ' Free' : '') + (fData.byokUsed ? ' BYOK' : '');
      aiEl._clockCost.style.display = 'inline';
      aiEl._clockCost._houses = fData.houses || [];
      aiEl._clockCost._floorNum = fNum;
      // ★ 2026-09-21：三数优先用累计重算表（card._passbyCum，all.json 实数据口径）——存储快照仅兜底
      var _cumPB = (card._passbyCum && card._passbyCum[fNum]) || null;
      aiEl._clockCost._passby = { questId: card.id, floorNum: fNum, houses: (_cumPB ? _cumPB.houses : (fData.passbyHouses || 0)), tokens: (_cumPB ? _cumPB.tokens : (fData.passbyTokens || 0)), wge: (_cumPB ? _cumPB.wge : (fData.passbyWge || 0)), time: fData.passbyTime || null, city: fData.passbyCity || '' };
      if (isFree) {
        aiEl._clockCost.style.color = '#859900';
      } else if (_listWgeR > (fData.costWge || 0)) {
        aiEl._clockCost.style.color = 'var(--clock-cost-gold,#b58900)';
      } else {
        aiEl._clockCost.style.color = '';
      }
    }

    if (isBuilding) {
      aiEl.classList.add('card-building');
    }

    // ★ B 重构：跨面板流式状态已在共享 agent 上（parent.__qqq_agentPool），
    //   aiEl 仅需建立 _lastParaEl DOM 锚点，_doStreamRender 自会从 agent 读取
    if (fData._streamingBuf) {
      aiEl._dirty = false;
      aiEl._renderScheduled = false;
      aiEl._lastParaEl = document.createElement('div');
      aiEl._lastParaEl.className = 'stream-para';
      aiEl._contentWrap.appendChild(aiEl._lastParaEl);
    }

    frag.appendChild(aiEl);

    // ★ V14: 每个楼层后都创建 floor-gap（红框锚点，_renderAllErrorBoxes 填充内容）
    {
      var _floorGap = document.createElement('div');
      _floorGap.className = 'floor-gap';
      _floorGap._floorNum = fNum;
      frag.appendChild(_floorGap);
    }

    // 存储 floor DOM 引用
    card.floorDOM[fNum] = { userEl: userEl, aiEl: aiEl, a1El: a1El, clockEl: aiEl._clockBlock };
    // ★ 楼层收藏（panel-fav.js）：记录本楼层块的全部节点（按序）——
    //   卡上限之外的老楼层被裁 DOM 后，收藏跳转需按需重建单层并精准插回原位
    var _favNodes = Array.prototype.slice.call(frag.childNodes);
    card._contentWrap.appendChild(frag);
    card._floorNodes = card._floorNodes || {};
    card._floorNodes[fNum] = _favNodes;
    return { nodes: _favNodes, userEl: userEl, aiEl: aiEl, gapEl: _floorGap };
  };

  // ═══ 在建楼：创建 AI div（A1 + 时钟），插入活跃 Card ═══
  // 返回 aiEl 供 startFloorTimer / agent.send 使用
  // 注意：用户消息由外部 addUserMessageEl 创建，此处不重复
  // ★ 可见性铁律：面板「显示哪个 quest」的唯一真相源 = questActiveId（只由 switchTo 变更）。
  //   _activeId 是它的派生视图，建楼/渲染绝不允许自行改写。
  //   旧实现无条件「隐藏当前卡 + 显示目标卡」，却不改 questActiveId → 后台 quest（队列排水 /
  //   恢复楼 / only facts 压缩楼）一建楼就翻卡：屏幕换成后台任务，回车却仍发进旧任务
  //   （看清 A 的画面打字，楼层长进 B —— 多任务串台的根因）。
  CardPool.prototype.startBuildingFloor = function (questId, floorNum, allTxtPath, opts) {
    // ★ 兜底：若 card 不存在（新建 quest 首次发消息），自动创建
    var card = this.getOrCreate(questId);
    var _panelQuest = (typeof questActiveId !== 'undefined') ? questActiveId : null;
    var _isBackground = !!(_panelQuest && questId !== _panelQuest);
    if (!this._activeId || this._activeId !== questId) {
      if (_isBackground) {
        // 后台 quest：只在自己的隐藏卡里长 DOM，可见性/活跃指针零动作
        if (card.dom) card.dom.style.display = 'none';
      } else {
        // 前台 quest：正常翻卡（隐藏旧 card，显示目标 card）
        if (this._activeId && this._cards[this._activeId] && this._cards[this._activeId].dom) {
          this._cards[this._activeId].dom.style.display = 'none';
        }
        this._activeId = questId;
        card.dom.style.display = 'block';
      }
    }

    // ★ 防重复：若该楼层已有 AI div（同层重试路径），直接复用
    if (card.floorDOM[floorNum] && card.floorDOM[floorNum].aiEl) {
      var _existingAi = card.floorDOM[floorNum].aiEl;
      // ★ 编号占用守卫：只有同层重试（opts.allowReuse）才允许复用既有楼层 DOM。
      //   全新分配的楼层号若 DOM 里已有实体 = 编号被二次分配（磁盘扫描漏看已有楼层目录）→
      //   复用会把新内容写进旧楼层的 AI 区（用户看不到新楼、旧楼层被污染、all.json 还被
      //   「完结密封」挡住永不落盘）。此处诚实拒绝（返回 null → 上层报错并回填内容），绝不盖楼。
      if (!opts || opts.allowReuse !== true) {
        console.error('[card-pool] startBuildingFloor: floor ' + floorNum + ' already has DOM in quest ' + questId + ' — refuse to reuse (floor number reallocated)');
        try { if (window.__crashNet) window.__crashNet.throttled('floor-num-collision', 5000, { kind: 'floor-num-collision', q: questId, f: floorNum }); } catch (_) { }
        return null;
      }
      // 封顶其他在建楼
      if (card.buildingFloor !== null && card.buildingFloor !== floorNum) {
        this._capFloor(card, card.buildingFloor);
      }
      card.buildingFloor = floorNum;
      // ★ B 重构：流式状态在 agent 上，aiDiv 仅保留 DOM 调度
      _existingAi._dirty = false;
      _existingAi._renderScheduled = false;
      _existingAi._lastParaEl = null;
      // ★ 恢复时补建时钟和 A1（若缺失，如从致命楼 reload 后首次恢复）
      if (!_existingAi._clockBlock) {
        var _initClkR = window._initClockBlock;
        if (typeof _initClkR === 'function') _initClkR(_existingAi);
        var _initA1R = window._initA1Block;
        if (allTxtPath && typeof _initA1R === 'function') {
          var _a1El = _initA1R(_existingAi, allTxtPath, questId, floorNum);
          if (_a1El && typeof window._updateA1Row1 === 'function') {
            window._updateA1Row1(_a1El, floorNum, 0, 0);
          }
        }
      }
      return _existingAi;
    }

    // 若已有在建楼，先封顶
    if (card.buildingFloor !== null) {
      this._capFloor(card, card.buildingFloor);
    }

    card.totalFloors = Math.max(card.totalFloors, floorNum);
    card.buildingFloor = floorNum;

    // 创建在建楼层 AI div
    var aiEl = document.createElement('div');
    aiEl.className = 'msg msg-ai card-building';
    aiEl._floor = floorNum;
    aiEl._contentWrap = document.createElement('div');
    // ★ 极致一次渲染：不留占位文字，流式 token 抵达后直接长出首批 DOM
    aiEl.appendChild(aiEl._contentWrap);
    // ★ 事件委托（点击）：表格/代码块预览 — DOM 自描述，零全局状态
    aiEl._contentWrap.addEventListener('click', function (e) {
      var roamBtn = e.target.closest('.table-roam-btn');
      if (roamBtn) {
        var _wrapR2 = roamBtn.closest('.table-wrap');
        var _imgR2 = _wrapR2 ? _wrapR2.querySelector(':scope > img') : null;
        if (_imgR2 && _imgR2.src && typeof _postToHost === 'function') {
          _postToHost({ type: 'qqqide-overlay', action: 'reveal-in-roam', src: _imgR2.src });
        }
        return;
      }
      var _actBtn2 = e.target.closest('.img-act-btn');
      if (_actBtn2) {
        var _wrapA2 = _actBtn2.closest('.table-wrap');
        var _imgA2 = _wrapA2 ? _wrapA2.querySelector(':scope > img') : null;
        if (_imgA2) _imgActDo(_actBtn2.getAttribute('data-act'), _imgA2);
        return;
      }
      var _copyBtn2 = e.target.closest('.block-copy-btn');
      if (_copyBtn2) {
        _blockCopyDo(_copyBtn2, _blockCopyText(_copyBtn2.closest('.table-wrap')));
        return;
      }
      var btn = e.target.closest('.table-view-btn');
      if (!btn) return;
      var wrap = btn.closest('.table-wrap');
      if (!wrap) return;
      var img = wrap.querySelector(':scope > img');
      // ★ 仅 .img-wrap 走图片路径，代码块内含 <img>（渲染管线误判）不走 open-image
      if (img && img.src && wrap.classList.contains('img-wrap') && typeof _postToHost === 'function') {
        var _imgNav2 = _aiImgNav(img);
        var _imgMsg2 = { type: 'qqqide-overlay', action: 'open-image', src: img.src, localPath: _imgActLocalPath(img) };   // ★ 解码兜底（同 _aiImgNav）
        if (_imgNav2) _imgMsg2.nav = _imgNav2;
        _postToHost(_imgMsg2);
      } else {
        var pre = wrap.querySelector(':scope > pre');
        var inner = wrap.querySelector(':scope > .table-inner');
        var content = pre ? pre.outerHTML : (inner ? inner.innerHTML : '');
        if (content && typeof _postToHost === 'function') {
          _postToHost({ type: 'qqqide-overlay', action: 'open-table', html: '<div class="msg-ai">' + content + '</div>' });
        }
      }
    });
    // ★ 图片分辨率支持（load 委托 + 扫描 + Observer）
    _setupImgSupport(aiEl._contentWrap);
    // ★ B 重构：流式数据（_buf/_paras 等）归 agent，aiEl 仅保留 DOM 调度
    aiEl._dirty = false;
    aiEl._renderScheduled = false;
    aiEl._lastParaEl = null;
    // A1 块（必须在电子钟之前）
    var _initA1b = window._initA1Block;
    var _updA1b = window._updateA1Row1;
    if (allTxtPath && typeof _initA1b === 'function') {
      var a1El = _initA1b(aiEl, allTxtPath, questId, floorNum);
      if (a1El) {
        if (typeof _updA1b === 'function') { _updA1b(a1El, floorNum, 0, 0); }
        // ★ 新楼层所有计数归零，防上一楼层残影
        if (a1El._r1sz) a1El._r1sz.textContent = '0';
        if (a1El._r2a) a1El._r2a.textContent = 'FILE 0';
        if (a1El._r2b) a1El._r2b.textContent = '   ROW +0 -0';
      }
    }

    // 时钟（在建态）
    var _initClkB = window._initClockBlock;
    if (typeof _initClkB === 'function') {
      _initClkB(aiEl);
    }

    // 插入 Card 内容区
    card._contentWrap.appendChild(aiEl);
    card.floorDOM[floorNum] = card.floorDOM[floorNum] || {};
    card.floorDOM[floorNum].aiEl = aiEl;
    card.floorDOM[floorNum].clockEl = aiEl._clockBlock;

    // 6+1 裁剪
    this._trimCapped(card);

    return aiEl;
  };

  // ═══ 封顶在建楼（onDone 时调用） ═══
  CardPool.prototype.completeBuildingFloor = function (questId, floorNum) {
    var card = this._cards[questId];
    if (!card) return;
    // 若 buildingFloor 匹配，封顶
    if (card.buildingFloor === floorNum) {
      var dom = card.floorDOM[floorNum];
      if (dom && dom.aiEl) {
        dom.aiEl.classList.remove('card-building');
      }
      card.buildingFloor = null;
    }
    this._trimCapped(card);
    // ★ 跨面板通知：此楼层已建完，其他面板需从磁盘重载 card 以获取最终数据
    if (typeof _broadcast === 'function') {
      _broadcast('floor-completed', questId, { floorNum: floorNum });
    }
  };

  // ═══ 封顶在建楼 ═══
  CardPool.prototype._capFloor = function (card, floorNum) {
    var dom = card.floorDOM[floorNum];
    if (!dom || !dom.aiEl) return;
    dom.aiEl.classList.remove('card-building');
    card.buildingFloor = null;
    this._trimCapped(card);
  };

  // ═══ 裁剪：保留最近 FLOOR_CAP_CAPPED 层已封顶楼层 ═══
  CardPool.prototype._trimCapped = function (card) {
    var cappedFloors = [];
    for (var fn in card.floorDOM) {
      if (card.floorDOM.hasOwnProperty(fn)) {
        var fNum = parseInt(fn, 10);
        if (fNum !== card.buildingFloor) {
          cappedFloors.push(fNum);
        }
      }
    }
    cappedFloors.sort(function (a, b) { return a - b; });

    var _capNow = _floorCap();  // ★ 动态上限（2026-09-05；64 档 2026-09-06，设置 ai.floorCap 16/32/64）
    while (cappedFloors.length > _capNow) {
      var oldest = cappedFloors.shift();
      // ★ 楼层收藏免驱逐（panel-fav.js）：用户主动收藏跳转重建的孤儿楼层不参与裁剪
      if (card._keepFloors && card._keepFloors[oldest]) continue;
      var dom = card.floorDOM[oldest];
      var _blkNodes = card._floorNodes && card._floorNodes[oldest];
      if (_blkNodes && _blkNodes.length) {
        // ★ 整块节点全量移除（含 aq 行/floor-gap——旧实现只删 userEl/aiEl 留下残尾）
        for (var _bn = 0; _bn < _blkNodes.length; _bn++) {
          try { if (_blkNodes[_bn] && _blkNodes[_bn].parentNode) _blkNodes[_bn].parentNode.removeChild(_blkNodes[_bn]); } catch (_) { }
        }
        delete card._floorNodes[oldest];
      } else if (dom) {
        if (dom.userEl && dom.userEl.parentNode) dom.userEl.parentNode.removeChild(dom.userEl);
        if (dom.aiEl && dom.aiEl.parentNode) dom.aiEl.parentNode.removeChild(dom.aiEl);
      }
      if (dom) delete card.floorDOM[oldest];
      // [silent] trimmed floor
    }
  };

  // ═══ 获取活跃 Card ═══
  CardPool.prototype.getActive = function () {
    return this._activeId ? this._cards[this._activeId] : null;
  };

  // ═══ 获取指定 Card ═══
  CardPool.prototype.getCard = function (questId) {
    return this._cards[questId] || null;
  };

  // ═══ 删除 quest 对应的 Card ═══
  CardPool.prototype.removeCard = function (questId) {
    if (this._activeId === questId) this._activeId = null;
    this._evict(questId);
  };

  // ═══ 销毁整个 Card Pool（切换 workspace 时用） ═══
  CardPool.prototype.destroy = function () {
    // 1. 中止所有运行中的 agent
    var pool = parent.__qqq_agentPool;
    if (pool) {
      var apIds = Object.keys(pool);
      for (var i = 0; i < apIds.length; i++) {
        var _ag = pool[apIds[i]];
        if (_ag._floorTimerId) { clearInterval(_ag._floorTimerId); _ag._floorTimerId = null; }
        try { _ag.abort(); } catch (_) { }
      }
    }
    // 2. 移除所有 card DOM
    var cardIds = Object.keys(this._cards);
    for (var j = 0; j < cardIds.length; j++) {
      var card = this._cards[cardIds[j]];
      if (card.dom && card.dom.parentNode) {
        card.dom.parentNode.removeChild(card.dom);
      }
    }
    // 3. 清空内部状态
    this._cards = {};
    this._lru = [];
    this._activeId = null;
    // [silent] destroyed
  };

  // ═══ 在当前活跃 Card 上滚动到底 ═══
  CardPool.prototype.scrollActiveToBottom = function (force) {
    var card = this.getActive();
    if (!card || !card.dom) return;
    // ★ 收藏跳楼锁（panel-fav.js）：召回跳转窗口期内一切自动滚底让路——否则切换收尾的延迟滚底
    //   （_scrollToBottomDeferred 的 +50/+200/+500ms 链）会把「刚跳到的楼层」冲回底部（跳转+高光被吞）
    if (card._favJumpLockUntil && Date.now() < card._favJumpLockUntil) return;
    // ★ 滚动屏障：用户手动上滚后 200ms 内，即使 force=true 也拦截（防跨面板污染 + 渲染帧强制滚动）
    if (card._userScrollBarrier && (Date.now() - card._userScrollBarrier < 200)) return;
    if (force || !card._userScrolledUp) {
      var container = card.dom.parentNode;
      if (!container) return;
      // 方案1：scrollHeight（主流，快）
      container.scrollTop = container.scrollHeight;
      // 方案2：时钟块 scrollIntoView({block:'end'}) 兜底，破 content-visibility / margin 导致的 scrollHeight 不准
      // 用 getBoundingClientRect 做前置检测，避免不必要的 scrollIntoView 触发布局抖动
      var clockBlock = card._contentWrap.querySelector('.msg-ai-clock');
      if (clockBlock) {
        var cr = container.getBoundingClientRect();
        var clr = clockBlock.getBoundingClientRect();
        if (clr.bottom > cr.bottom + 1) {
          clockBlock.scrollIntoView({ block: 'end', behavior: 'auto', inline: 'nearest' });
        }
      }
      // ★ 记录自动滚动时间戳，用于 onUserScroll 区分程序滚动 vs 用户拖拽滚动条
      card._lastAutoScroll = Date.now();
    }
  };

  // ═══ 用户滚动跟踪（scroll 事件，比 wheel 更可靠） ═══
  CardPool.prototype.onUserScroll = function (e) {
    var card = this.getActive();
    if (!card) return;
    var container = card.dom.parentNode;
    if (!container) return;
    var atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 4;
    if (atBottom) {
      // 用户在底部 → 恢复自动滚动
      card._userScrolledUp = false;
      card._userScrollBarrier = 0;
      card._favJumpLockUntil = 0;   // ★ 回到底部 = 恢复跟滚 → 收藏跳楼锁提前解除
    } else {
      // ★ 不在底部 → 立即停止自动跟滚（无 250ms 窗口：流式时 auto-scroll 每帧刷新 _lastAutoScroll，
      //   窗口永远不触发，导致键盘/拖滚条上滚无效。wheel 事件已由 onUserWheel 立即处理）
      card._userScrolledUp = true;
      // ★ 滚动屏障：200ms 内连 force=true 也拦（防 _doStreamRender 等渲染帧强制碾过）
      card._userScrollBarrier = Date.now();
    }
  };

  // ═══ 用户手动上滚标记（wheel 事件，deltaY<0 时立即标记；下滚等到底部才恢复） ═══
  CardPool.prototype.onUserWheel = function (e) {
    var card = this.getActive();
    if (!card) return;
    if (e.deltaY < 0) {
      // 用户向上滚 → 立即停止自动滚动
      card._userScrolledUp = true;
      // ★ 滚动屏障：200ms 内连 force=true 也拦
      card._userScrollBarrier = Date.now();
    }
    // 下滚不立即恢复，等 scroll 事件检测到底部
  };

  // ═══ 获取 Card 内楼层 DOM ═══
  CardPool.prototype.getFloorDOM = function (questId, floorNum) {
    var card = this._cards[questId];
    if (!card) return null;
    return card.floorDOM[floorNum] || null;
  };

  // ═══ 更新 Card 的 floorMetaMap ═══
  CardPool.prototype.updateFloorMeta = function (questId, floorNum, meta) {
    var card = this._cards[questId];
    if (!card) return;
    card._floorMetaMap[floorNum] = meta;
  };

  // ═══════════════════════════════════════════════════════════
  // 滚动条标记叠层（全局 #scroll-mark-layer，覆盖在滚动条滑轨上）
  // ═══════════════════════════════════════════════════════════
  CardPool.prototype.showMarks = function (questId, positions) {
    var layer = document.getElementById('scroll-mark-layer');
    if (!layer) return;
    layer.innerHTML = '';

    var container = this._container;  // #messages
    var totalH = container.scrollHeight - 24;  // 总内容高度（减去 padding）
    if (totalH <= 0) return;

    // 当前滚动偏移
    var scrollTop = container.scrollTop;
    // 可视高度
    var viewH = container.clientHeight - 24;

    for (var i = 0; i < positions.length; i++) {
      // 匹配元素在内容中的绝对偏移（相对于 #messages 内容区顶部）
      var absTop = positions[i].offsetTop;
      // 在视口中的相对位置 = (absTop - scrollTop) / totalH，再映射到 mark 层
      // 但 marks 应该标记在内容中的固定位置，不随滚动移动
      // 用绝对位置 / 总高度
      var pct = (absTop / totalH) * 100;
      if (pct < 0) pct = 0;
      if (pct > 100) pct = 100;
      var mark = document.createElement('div');
      mark.className = 'sml-mark';
      var c = positions[i].active ? '#ffd301' : '#ff6b00';
      mark.style.cssText =
        'top:' + pct + '%; ' +
        'background:' + c + '; ' +
        'color:' + c + ';';
      mark.title = positions[i].label || '';
      mark.style.pointerEvents = 'auto';
      mark.style.cursor = 'default';
      mark.onclick = (function (pos) {
        return function () {
          if (pos._range) {
            var rc = pos._range.startContainer;
            if (rc && rc.nodeType === 3 && rc.parentElement) {
              rc.parentElement.scrollIntoView({ block: 'center', behavior: 'smooth' });
            }
          } else if (pos.el) {
            pos.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          }
        };
      })(positions[i]);
      layer.appendChild(mark);
    }
  };

  CardPool.prototype.hideMarks = function (questId) {
    var layer = document.getElementById('scroll-mark-layer');
    if (layer) layer.innerHTML = '';
  };

  // ═══ 保存当前活跃 Card 的 UI 状态 ═══
  CardPool.prototype.saveActiveUIState = function () {
    var card = this.getActive();
    if (!card) return;
    card._userScrolledUp = card._userScrolledUp || false;
    var container = card.dom.parentNode;
    if (container) card._scrollTop = container.scrollTop;
  };

  // ═══ 刷新 Card（从 SQLite 重载数据 + 重建 DOM） ═══
  CardPool.prototype.refreshCard = async function (questId) {
    var card = this._cards[questId];
    if (!card) {
      card = this.getOrCreate(questId);
      await this._loadCardData(card);
      return;
    }
    // 清空现有 DOM（仅清除内容，保留 card 容器和 mark layer）
    if (card._contentWrap) {
      card._contentWrap.innerHTML = '';
    }
    card.floorDOM = {};
    card._floorMetaMap = {};
    card._keepFloors = {};
    card._floorNodes = {};
    card.floors = [];
    card.totalFloors = 0;
    card.buildingFloor = null;
    // 重新加载
    await this._loadCardData(card);
  };

  // ═══ 公开常量读取 ═══
  CardPool.prototype.getCapConstants = function () {
    return {
      capped: _floorCap(),
      building: FLOOR_CAP_BUILDING,
      poolMax: CARD_POOL_MAX
    };
  };

  // ═══ 暴露到全局 ═══
  window.CardPool = CardPool;
  window._aiImgNav = _aiImgNav;   // 面板其它脚本（panel-pipeline / panel-input）共用翻页序列机
  window._buildConversationFlowHtml = _buildConversationFlowHtml;
  window._escHtml = _escHtml;

  // [silent] card-pool ready

  return CardPool;
})();
