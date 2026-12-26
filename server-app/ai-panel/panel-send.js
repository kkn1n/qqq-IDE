// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

'use strict';
// \u2550\u2550\u2550 panel-send.js \u2550\u2550\u2550
// sendMessage, input helpers, event handlers, window exports

// ═══ E-Flow 全局接管的「同意」闸门（在发送管线里，先于模型）═══
//   为什么在这里：同意这件事的凭证是「用户亲自发了一条 1」，不是模型记住了什么。
//   旧链路要求模型在下一层把一次性令牌原样搬回来 —— 上下文一压缩就丢，丢了就重新问，
//   新 nonce 又把上一句问话作废，于是用户回 1 也永远过不去（实测九成停在原话术）。
//   这里把决定权收回客户端：本任务存在新鲜 pending + 原文就是 1 → 直接执行 + 两处回读。
//   返回非空字符串 = 已经执行完毕，那句话作为系统说明进会话（不进气泡、不算用户原话）。
async function _eflowConsentFromUserText(qid, content) {
    var txt = String(content == null ? '' : content).replace(/\s*\[CURRENT TIME:[^\]]*\]\s*$/i, '').trim();
    if (txt !== '1' && txt !== '１') return '';
    if (typeof EflowCore === 'undefined' || !EflowCore || !EflowCore.run || !EflowCore.bridgeIO) return '';
    if (typeof _eflowRoot !== 'function' || typeof _eflowDataRoot !== 'function' || typeof getBridge !== 'function') return '';
    var bridge = null;
    try { bridge = getBridge(); } catch (_) { return ''; }
    if (!bridge || !bridge.fs || !bridge.fs.read) return '';
    var dataRoot = '';
    try { dataRoot = await _eflowDataRoot(bridge); } catch (_) { dataRoot = ''; }
    if (!dataRoot) return '';
    var io = EflowCore.bridgeIO(bridge);
    var pend = null;
    try {
        var cur = JSON.parse((await io.read(dataRoot + '/alphal/eflow.json')) || 'null');
        pend = (cur && cur.pending) || null;
    } catch (_) { pend = null; }
    if (!pend || !pend.nonce) return '';
    if (!pend.at || (Date.now() - Date.parse(pend.at)) >= (Number(EflowCore.PENDING_TTL_MS) || 0)) return '';
    if (pend.qid && String(pend.qid) !== String(qid || '')) return '';
    var act = (String(pend.act || 'on').toLowerCase() === 'off') ? 'off' : 'on';
    var root = '';
    try { root = _eflowRoot(); } catch (_) { root = ''; }
    var r = null;
    try {
        r = await EflowCore.run('global', io, root, {
            action: act, via: 'user', confirm: '1',
            questId: String(qid || ''), dataRoot: dataRoot
        });
    } catch (_) { return ''; }
    if (!r || !r.ok) return '';
    try {
        if (window.parent && window.parent.qqqideQoast) {
            window.parent.qqqideQoast.show(String(r.text || '').split('\n')[0], { type: 'success', duration: 6000 });
        }
    } catch (_) { }
    return '客户端已直接执行用户在对话里回的「1」（E-Flow 全局接管：' + (act === 'on' ? '已开启' : '已关闭') +
        '；开关文件与 global.txt 均已回读确认）。不要重复确认话术、不要再要他确认一次：一句话告诉他结果就行。';
}

// ★ 管线入口：统一构建 SendIntent → _executeSend
//   _execSendBusyAgent 使不同 quest 各自独立，不互相阻塞
async function sendMessage(content, opts) {
    // ★ per-quest 串行执行器（2026-08-11 重构）：内部入口直接入链（排队语义，永不丢消息），
    //   同 quest 串行执行（链追加原子 → 零并发窗口），不同 quest 并行（三通开工保留）；
    //   用户交互入口（Enter/发送按钮）的忙检查在 panel-input.js _sendActive（内容保留编辑框）
    if (content === undefined) {
        content = getInputText().trim();
        opts = { type: 'normal', images: null, tierIndex: selectedTier };
    }
    opts = opts || {};
    // ★ opts.questId 优先：发送目标由调用方（发送入口）显式携带，缺省才回退面板当前 quest
    var _qid = opts.questId || questActiveId;
    // ★ 先跑一遍同意闸门：他回的那个 1 如果对得上待确认的问话，直接在这里执行完（不等模型）
    try {
        var _efNote = await _eflowConsentFromUserText(_qid, content);
        if (_efNote) opts = Object.assign({}, opts, { sysNote: _efNote });
    } catch (_) { }
    var intent = _buildSendIntent(_qid, content, opts);
    return _enqueueSend(_qid, intent);
}


// ═══ 聚合红框：per-floor 单框多行错误 + 单链接（一次渲染永久不变，仅追加） ═══
// ★ 铁律：红框在楼层间（floor N az 之后、floor N+1 user 气泡之前），不在 _contentWrap 内
//   aiDiv: 可选，不传则自动从活跃 agent 的 _activeAiDiv 获取
// ★ floorNum: 可选，显式传入时使用
// ═══ V14: 纯定位 — 在指定楼层创建/定位 floor-gap + .msg-quest-error DOM ═══
// 返回 box DOM 元素，不处理内容填充。锚点严格用 card.floorDOM[floorNum].aiEl
function _ensureErrorBoxDOM(agent, floorNum) {
    if (!agent || !cardPool) return null;
    // ★ 红框恒画在 agent 自己的卡上（后台任务报错绝不能画到前台任务头上）
    //   ★ 2026-12-13：卡不在池中（后台任务被 LRU 驱逐 / 切换窗口）时**不得**回退 getActive——
    //     那会把后台任务的红框画进前台任务的同号楼层（跨 quest UI 污染），
    //     且会让「下一层楼已存在」的封顶判定拿错卡。无卡 = 不渲染（state 与入口仍在，
    //     卡重建时自然重画；无入口的 fatal 由 _sealIfNoEntry / 闸门自愈收口）。
    var _card = agent._questId ? cardPool.getCard(agent._questId) : cardPool.getActive();
    if (!_card || !_card.floorDOM) return null;
    var _fDom = _card.floorDOM[floorNum];
    if (!_fDom || !_fDom.aiEl) return null;

    var _aiEl = _fDom.aiEl;
    // 找或建 floor-gap（紧接 aiEl 之后）
    var _gap = _aiEl.nextElementSibling;
    while (_gap && _gap.nodeType === 1 && !_gap.classList.contains('floor-gap')) {
        _gap = _gap.nextElementSibling;
    }
    if (!_gap || !_gap.classList || !_gap.classList.contains('floor-gap')) {
        _gap = document.createElement('div');
        _gap.className = 'floor-gap';
        _aiEl.parentNode.insertBefore(_gap, _aiEl.nextSibling);
    }
    // 找或建 .msg-quest-error
    var _box = _gap.querySelector('.msg-quest-error');
    if (!_box) {
        _box = document.createElement('div');
        _box.className = 'msg-quest-error';
        _gap.appendChild(_box);
    }
    _box._floorNum = floorNum;
    return _box;
}

// ═══ V14: 统一数据驱动渲染 — 从 agent._questErrorState 重建全部红框 ═══
function _renderAllErrorBoxes(agent) {
    if (!agent || !agent._questErrorState) return;
    var _floors = Object.keys(agent._questErrorState).map(Number).sort(function (a, b) { return a - b; });
    for (var _fi = 0; _fi < _floors.length; _fi++) {
        var _fn = _floors[_fi];
        var _st = agent._questErrorState[_fn];
        if (!_st || !_st.log || _st.log.length === 0) continue;

        var _box = _ensureErrorBoxDOM(agent, _fn);
        if (!_box) continue;

        // ★ 同步 state 到 DOM 标记
        _box._capped = !!_st.capped;

        // ★ 全量重建行（保留链接元素，仅清 qe-row → 从 state.log 重建）
        //   2026-08-17 修复：_box.innerHTML='' 会销毁链接元素 → _finishRecovery 的 linkEl 脱离 DOM → 恢复跳过
        var _link = _box._continueLink;
        var _oldRows = _box.querySelectorAll('.qe-row');
        for (var _ori = 0; _ori < _oldRows.length; _ori++) { _oldRows[_ori].remove(); }
        _box._renderedCount = 0;

        for (var _li = 0; _li < _st.log.length; _li++) {
            var _entry = _st.log[_li];
            var _row = document.createElement('div');
            _row.className = 'qe-row';
            _row.textContent = (_entry.time || '') + '  ' + (_entry.reason || '');
            _box.appendChild(_row);
            _box._renderedCount++;
        }

        // ★ capped → 不渲染链接
        if (_st.capped) {
            _box._continueLink = null;
            continue;
        }

        // ★ V14: 封顶检测：下一楼层 DOM 已存在且可见且非恢复中
        var _card2 = cardPool && (agent._questId ? cardPool.getCard(agent._questId) : cardPool.getActive());
        var _hasNextFloor = false;
        if (_card2 && _card2.floorDOM && _card2.floorDOM[_fn + 1]) {
            var _nextAi = _card2.floorDOM[_fn + 1].aiEl;
            // ★ Path B: recovery 隐藏楼层不算（display:none 表示还未揭示给用户）
            if (_nextAi && _nextAi.style.display !== 'none' && _nextAi.offsetParent !== null) _hasNextFloor = true;
        }
        if (_hasNextFloor && !agent._stateMeta.deferRenderUntilHouse1 && !agent._stateMeta.recoveryInProgress) {
            _st.capped = true;
            _box._capped = true;
            _box._continueLink = null;
            continue;
        }

        // ★ 创建/恢复「继续任务」链接
        //   2026-08-17: 恢复进行中（_stateMeta.deferRenderUntilHouse1）时保留光块不动，
        //   避免 _renderAllErrorBoxes（切 quest/刷新）把 █ 光块误复位为文字链接
        var _existingLink = _box._continueLink;
        if (agent._stateMeta.deferRenderUntilHouse1) {
            // ★ 恢复进行中：只允许 █ 光块存在。
            //   2026-08-17 补丁：光块若被 onToken 移除/换面板重建丢失 → 补建光块，
            //   绝不重建「继续任务」链接（此时 _stopState=sending，点击 → _startRecovery 早退
            //   → _qqqRecoveryBusy 永锁 true → 蓝色死方块）
            if (!_existingLink || !_existingLink.isConnected || _existingLink.className !== 'msg-err-recovery-light') {
                if (_existingLink && _existingLink.isConnected) _existingLink.remove();
                _existingLink = document.createElement('a');
                _existingLink.href = '#';
                _existingLink.className = 'msg-err-recovery-light';
                _existingLink._qqqQuestId = agent._questId || questActiveId;   // 归属 = 该红框自己的 quest（后台任务不得绑到前台 quest）
                _existingLink._qqqAgent = agent;
                _existingLink._qqqRecoveryBusy = true;
                _existingLink.textContent = '\u2588';
                _box.appendChild(_existingLink);
            }
        } else if (!_existingLink || !_existingLink.isConnected) {
            _existingLink = document.createElement('a');
            _existingLink.href = '#';
            _existingLink.className = 'msg-err-continue';
            _existingLink.style.cssText = 'text-decoration:underline;cursor:pointer;color:var(--accent-color,#4a9eff);margin-left:4px;';
            _existingLink._qqqQuestId = agent._questId || questActiveId;   // 归属 = 该红框自己的 quest
            _existingLink._qqqAgent = agent;
            _existingLink._qqqRecoveryBusy = false;  // ★ 2026-08-17: 显式初始化为 false
            _existingLink.onclick = function (e) {
                e.preventDefault();
                e.stopPropagation();
                if (this._qqqRecoveryBusy) return;
                this._qqqRecoveryBusy = true;
                _startRecovery(this._qqqQuestId, this._qqqAgent, this);
            };
            _existingLink.textContent = (typeof _i === 'function') ? _i('ai.error.continueTask', '继续任务') : '继续任务';
            if (!_existingLink.isConnected) _box.appendChild(_existingLink);
        } else {
            // ★ 2026-08-17: 复用已有链接时确保可点击（防上次恢复残留 _qqqRecoveryBusy=true + class 状态）
            _existingLink._qqqRecoveryBusy = false;
            _existingLink.className = 'msg-err-continue';
            _existingLink.style.cssText = 'text-decoration:underline;cursor:pointer;color:var(--accent-color,#4a9eff);margin-left:4px;';
            _existingLink._qqqRecoveryOrigText = '';
            _existingLink.textContent = (typeof _i === 'function') ? _i('ai.error.continueTask', '继续任务') : '继续任务';
        }
        _box._continueLink = _existingLink;
    }

    // ★ 渲染层自动封顶后必须同批收口：上面「下一楼层已存在」会把入口封掉，若那是最后一个入口，
    //   fatal 就失去了唯一出口（闸门会拦人并指向一个已被本函数删掉的链接）。
    //   封顶 ⇒ 无入口 ⇒ 退 fatal，三件事同一处完成（唯一出口律）。
    if (typeof _sealIfNoEntry === 'function') _sealIfNoEntry(agent, 'render_autocap');

    // ★ 2026-12-13 删掉「按 DOM 存在性反向清理 state」：那一步把「本会话唯一的恢复依据」当缓存删了。
    //   典型后果：quest 卡不在池里（后台任务/切换窗口）时 getCard 落空 → 回退 getActive 拿到**前台卡的**
    //   floorDOM → 后台任务的红框数据整个被当成「DOM 不存在」抹掉 → 红框与继续任务链接永不重建，
    //   而 _stopState 仍是 fatal：闸门拦人、入口又不存在 = 只能重启窗口。
    //   现在的口径：state 是真理源，DOM 不在就只是不渲染（_ensureErrorBoxDOM 返 null 会 continue）；
    //   DOM 回来时红框自然重建。无入口的 fatal 由 _sealIfNoEntry / 闸门自愈收口，不靠删数据。
}

// ═══ @deprecated 旧 _renderQuestErrorBox — 兼容包装，逐步迁移到 _renderAllErrorBoxes ═══
function _renderQuestErrorBox(agent, aiDiv, floorNum) {
    // ═══ @deprecated 兼容入口：唯一渲染器 = _renderAllErrorBoxes ═══
    //   本函数曾经自己实现整套「建框 / 追加行 / 判下一层楼 / 建链接 / 封顶」——那是红框的第二套实现，
    //   而且它置 capped=true 之后**不做**「无入口即收口」。capped 的唯一写入者必须同时是收口者，
    //   否则 fatal 会失去唯一出口（q508 / q537 实锤：发不出消息、也点不到恢复）。
    //   现在只保留一个渲染器：全部委托 _renderAllErrorBoxes（从 _rt.errors 全量重建 + 出口收口）。
    //   aiDiv / floorNum 两个形参保留只为调用方不用改名（真实语义早已被忽略）。
    if (!agent) return;
    _renderAllErrorBoxes(agent);
}

// ═══ fatal 入口存在性 = 唯一判据（按钮字面 / 发送闸门 / 封顶收口 / 渲染守卫 四处同源）═══
//   返回「仍可点的恢复入口」楼层号（最小的那个）；0 = 一个入口都没有。
//   ★ 为什么必须只有这一份判据：fatal 的唯一语义是「只能由红框里的继续任务恢复」。
//     字面（_sendBtnTruth）与闸门（_sendGateCode）一旦各写一套判定，就会出现
//     「字面 Send + 闸门拦下并指向一个已被删掉的链接」＝用户既发不出消息也停不了（q508 实锤）。
function _fatalEntryOf(agent) {
    if (!agent || agent._stopState !== 'fatal') return 0;
    var _st = agent._questErrorState;
    if (!_st) return 0;
    var _best = 0;
    for (var _fn in _st) {
        if (!_st[_fn] || _st[_fn].capped) continue;
        var _n = parseInt(_fn, 10);
        if (!(_n > 0)) continue;                 // 楼层号 0 = 无处安放红框 → 不算入口
        if (!_best || _n < _best) _best = _n;
    }
    return _best;
}

// ═══ fatal 收口：红框被封顶/已无入口时，把 fatal 一并退掉 ═══
//   为什么必须有这一步：fatal 的唯一语义是「只能由红框里的继续任务恢复」，而一切 fatal 闸门
//   （_sendGateCode / _executeSend）拦下新消息时都指向那个入口。一旦入口被删（封顶 / 清空 /
//   入口楼层不存在 / 从未创建），状态却仍停在 fatal → 用户发不出任何消息，也看不到恢复入口，
//   只能重启窗口。封顶与退出 fatal 必须是同一次原子收口（与 Stop 红框的 _capRedBoxAndSeal 同语义）。
//   ★ 收口必须是「彻底」的：一切恢复期标记一并归零，否则残留会让下一栋楼被当成恢复中
//     （红框只画 █ 光块、拒建继续任务链接；_isRecovery 残留会把用户下一条消息标成系统消息）。
function _sealFatalToIdle(agent, why) {
    if (!agent) return;
    try { agent.setStopState('idle'); } catch (_) { }        // fatal → idle 合法（状态表）
    try { agent._floorFatal = false; } catch (_) { }
    // ★ 恢复归属必须清零：残留的 _recoveryOriginFloor 会让下一层楼的 onError 把错误记到旧楼层头上
    try { agent._recoveryOriginFloor = 0; } catch (_) { }
    // ★ 重试预算随楼层一起作废：下一栋死楼重新拥有 3 次（否则下一次点继续任务立刻判耗尽）
    try { agent._recoveryRetryCount = 0; } catch (_) { }
    try { agent._recoveryInProgress = false; } catch (_) { }
    try { if (agent._stateMeta) agent._stateMeta.recoveryInProgress = false; } catch (_) { }
    // ★ 渲染闸门 / 链接引用 / 恢复标记归零（残留 = 后续楼层被当成恢复中）
    try { agent._deferRenderUntilHouse1 = false; } catch (_) { }
    try { if (agent._stateMeta) agent._stateMeta.deferRenderUntilHouse1 = false; } catch (_) { }
    try { agent._recoveryLinkEl = null; } catch (_) { }
    try { if (agent._stateMeta) agent._stateMeta.recoveryLinkEl = null; } catch (_) { }
    try { agent._recoveryStartPerf = 0; } catch (_) { }
    try { agent._isRecovery = false; } catch (_) { }
    try { agent._inRecoverySend = false; } catch (_) { }
    try { agent._streaming = false; } catch (_) { }
    try { if (typeof setStreaming === 'function') setStreaming(false, agent); } catch (_) { }
    // ★ 恢复期被禁用的两个钮按真理源重算（禁直写 disabled，防与 updateGuideBtn 的判定分叉）
    try { if (typeof updateGuideBtn === 'function') updateGuideBtn(); } catch (_) { }
    try { if (typeof updateQueueBtn === 'function') updateQueueBtn(); } catch (_) { }
    try { if (typeof agent._writeFileLog === 'function') agent._writeFileLog('⚑ FATAL-SEAL (' + (why || '') + ') → idle floor=' + (agent._currentFloorNum || '?')); } catch (_) { }
}

// ★ 无入口即收口（幂等）：封顶之后、闸门前、渲染守卫里共用一句，防任何一处漏掉
function _sealIfNoEntry(agent, why) {
    if (agent && agent._stopState === 'fatal' && !_fatalEntryOf(agent)) _sealFatalToIdle(agent, why);
}

// ★ 封顶红框中的「继续任务」链接（整行 DOM 移除，不灰化不留字） ═══
// ★ V14: 数据驱动版 — 设 _questErrorState[fn].capped=true 后统一渲染
function _capRecoveryLink(agent, floorNum) {
    if (!agent) return;
    var _fn = (floorNum != null) ? floorNum : (agent._recoveryOriginFloor || agent._currentFloorNum);
    if (!_fn) { _sealIfNoEntry(agent, 'cap_no_floor'); return; }

    // ★ V14: 数据驱动 — 找 _questErrorState 中未 capped 的楼层
    if (!agent._questErrorState) return;
    var _st = agent._questErrorState[_fn];
    if (!_st || _st.capped) {
        // 兜底遍历找未 capped 的活跃楼层（空条目要当空处理：旧数据可能只有键没有体）
        for (var _f in agent._questErrorState) {
            if (agent._questErrorState[_f] && !agent._questErrorState[_f].capped) { _st = agent._questErrorState[_f]; _fn = parseInt(_f); break; }
        }
    }
    if (!_st || _st.capped) {
        if (agent._stateMeta && agent._stateMeta.recoveryLinkEl && agent._stateMeta.recoveryLinkEl.isConnected) {
            agent._stateMeta.recoveryLinkEl.remove();
            agent._stateMeta.recoveryLinkEl = null;
        }
        _sealIfNoEntry(agent, 'cap_no_entry');   // ★ 无入口可封 = 红框已放弃
        return;
    }

    _st.capped = true;

    // ★ 2026-09-17: 封顶 = 该楼层已放弃 → 对话残块标记 _capped（rebuild 活跃错误守卫加 !_capped），
    //   下一次背包重建即回收——否则 _error 无 _recovered 的残块被守卫永久跳过、横跨多楼层占位
    try {
        if (agent.conversation) {
            for (var _cmi = 0; _cmi < agent.conversation.length; _cmi++) {
                var _cmsg = agent.conversation[_cmi];
                if (_cmsg._error && _cmsg._floor === _fn) _cmsg._capped = true;
            }
        }
    } catch (_) { }

    // ★ DOM 层：找红框 DOM 移除链接 + 标记 capped + 消最后分割线
    var _box = _ensureErrorBoxDOM(agent, _fn);
    if (_box) {
        if (_box._continueLink && _box._continueLink.isConnected) _box._continueLink.remove();
        _box._continueLink = null;
        _box._capped = true;
        // ★ 消除最后一行的分隔线（capped 后底部不再有链接行，回收 Y 轴空间）
        var _lastRow = _box.querySelector('.qe-row:last-of-type');
        if (_lastRow) _lastRow.style.borderBottom = 'none';
    }

    if (agent._stateMeta) agent._stateMeta.recoveryLinkEl = null;
    // ★ 封顶 ⇒ 若无任何入口剩余，fatal 必须同批退出（唯一出口律）：
    //   本次封顶删掉的正是 fatal 闸门唯一指向的入口，留着 fatal = 用户既发不出消息也点不到恢复。
    //   把这句放在封顶函数的出口 = 覆盖全部封顶调用方（重试耗尽 / 恢复成功 / render 自动封顶 /
    //   Stop 收口 / 未来任何新调用方），不依赖调用方记得补一句 seal。
    _sealIfNoEntry(agent, 'last_entry_capped');
}

// ═══ 致命失败恢复："继续任务"唯一出口 ═══
// 终极架构（2026-07-03）：
//   0-house（AI没启动过）→ 同楼层重试，不新增粉色气泡，复用现有 AI div
//   N-house（建到一半）  → 封顶密封旧楼层，创建新楼层+新粉色气泡，走 0-house 闭环
//   新楼层失败 → 红框垒行（同一个跨楼层红框），恢复「继续任务」
// 流程：光块动画 → 网络重连 → house1 抵达时消链 + 启封按钮
// ★ 所有状态挂在 agent 上（per-quest 私有财产），切面板/后台零断链
var _RECOVERY_COOLDOWN_MS = 20000;   // 面板级防抖（恢复中不可再点）
var _RECOVERY_MAX_TOTAL_MS = 180000; // 总上限 3 分钟

function _startRecovery(questId, agent, linkEl) {
    if (!questId || !agent || agent._stopState !== 'fatal') {
        // ★ 2026-08-17: 早退必须复位 busy——card-pool 委托/onclick 已先置 _qqqRecoveryBusy=true，
        //   不复位则链接永久死锁（蓝色死方块）
        if (linkEl) { linkEl._qqqRecoveryBusy = false; }
        return;
    }

    // 1. ★ 记录原始 fatal 楼层号（仅首次，不覆盖）+ 预封顶所有更旧的红框
    //   ★ 重试预算是「每栋死楼各 3 次」而非 quest 终身 3 次：确立新归属的同批作废旧预算
    //     （否则上一栋死楼耗尽过的次数会算到下一栋头上，新楼点第一次就判「次数用尽」）
    if (!agent._recoveryOriginFloor) {
        agent._recoveryOriginFloor = agent._currentFloorNum;
        agent._recoveryRetryCount = 0;
    }
    if (agent._questErrorState) {
        for (var _fn in agent._questErrorState) {
            if (parseInt(_fn) < agent._recoveryOriginFloor && !agent._questErrorState[_fn].capped && typeof _capRecoveryLink === 'function') {
                _capRecoveryLink(agent, parseInt(_fn));
            }
        }
    }

    // 2. 标记恢复中（同步 _stateMeta 真理源，防 _renderAllErrorBoxes/_renderQuestErrorBox 误读）
    agent._recoveryInProgress = true;
    agent._stateMeta.recoveryInProgress = true;
    agent._recoveryStartPerf = performance.now();
    agent._deferRenderUntilHouse1 = true;
    agent._stateMeta.deferRenderUntilHouse1 = true;
    agent._recoveryLinkEl = linkEl;
    agent._stateMeta.recoveryLinkEl = linkEl;

    // 3. "继续任务"文字 → █ 光块（█ 字符天生可视，CSS 只负责左右横跳）
    if (linkEl) {
        linkEl._qqqRecoveryOrigText = linkEl.textContent;
        linkEl.textContent = '\u2588';
        linkEl.className = 'msg-err-recovery-light';
        linkEl.style.cssText = '';
        linkEl._qqqRecoveryBusy = true;
    }

    // 4. ★ 永不锁按钮：恢复期间 guide/queue 禁用但 send 不锁
    if ($guideBtn) $guideBtn.disabled = true;
    if ($queueBtn) $queueBtn.disabled = true;

    // 5. ★ 统一路径：一律封顶旧楼层 + 建新楼层
    _attemptRecoverySendNewFloor(questId, agent, linkEl);
}

// ★ 统一恢复：0-house → 同层重试；N-house → 封顶旧楼层 + 建新楼层
//   0-house 重试上限 3 次，超限永久封顶红框
async function _attemptRecoverySendNewFloor(questId, agent, linkEl) {
    var _totalElapsed = performance.now() - agent._recoveryStartPerf;
    if (_totalElapsed > _RECOVERY_MAX_TOTAL_MS) {
        _finishRecovery(linkEl, agent, false);
        return;
    }

    if (questActiveId !== questId) {
        _finishRecovery(linkEl, agent, false);
        return;
    }

    // ★ 分叉：0-house → 同层重试；N-house → 新楼层
    var _is0House = !agent._houses || agent._houses.length === 0;
    if (_is0House) {
        await _retrySameFloor(questId, agent, linkEl);
        return;
    }

    // ── N-house 路径（不变）：封顶旧楼层 + 建新楼层 ──

    // ★ 恢复消息：含错误历史让 AI 看到中断原因（含时间戳）
    var _recoveryText = (typeof _i === 'function') ? _i('ai.recoverPrefix', '网络恢复重连。此前楼层中断记录：') : '网络恢复重连。此前楼层中断记录：';
    var _allLogs2 = [];
    var _errAll = agent._questErrorState || {};
    for (var _fn2 in _errAll) {
        var _fl2 = (_errAll[_fn2] && _errAll[_fn2].log) || [];
        for (var _ei = 0; _ei < _fl2.length; _ei++) {
            _allLogs2.push(_fl2[_ei]);
        }
    }
    if (_allLogs2.length > 0) {
        for (var _ei2 = 0; _ei2 < _allLogs2.length; _ei2++) {
            _recoveryText += '｜' + _allLogs2[_ei2].time + ' ' + _allLogs2[_ei2].reason;
        }
    }
    _recoveryText += (typeof _i === 'function') ? _i('ai.recoverSuffix', '｜请基于完整对话上下文继续完成原始任务。') : '｜请基于完整对话上下文继续完成原始任务。';

    // ★ 2026-09-26 删除「恢复后回填编辑框」：_executeSend 的编辑框清理只针对 normal 类型
    //   （recovery 不清）→ 该回填是死代码；且恢复楼层可跑数分钟——期间用户新键入的草稿
    //   （或切换 quest 后的新草稿）会在恢复结束时被旧快照覆盖（草稿丢失/跨 quest 串写）
    agent._isRecovery = true;
    agent._inRecoverySend = false;
    agent._recoveryInProgress = false;

    try {
        var _intent = _buildSendIntent(questId, _recoveryText, {
            type: 'recovery',
            isRecovery: true,
        });
        await _executeSend(_intent);
        // ★ 成功判据 = 「楼层真的开建了」且没有以 fatal 收场（intent._floorOpened 是唯一回执点）。
        //   旧判据只看 _stopState !== 'fatal'：恢复消息在闸门前被退回（所有权/空内容/流式）时
        //   状态会被复位成 idle → 误判成功 → 红框被封顶、楼层标 _recovered，而实际上什么都没发出去。
        if (_intent && _intent._floorOpened && agent._stopState !== 'fatal') {
            _finishRecovery(linkEl, agent, true);
        } else {
            _finishRecovery(linkEl, agent, false);
        }
    } catch (_e) {
        agent.setStopState('fatal');
        agent._floorFatal = true;
        _finishRecovery(linkEl, agent, false);
    } finally {
        agent._inRecoverySend = false;
        agent._deferRenderUntilHouse1 = false;  // ★ V7 fix: 防极端异常路径残留
        // ★ 2026-09-26：不回填编辑框（理由见函数上方注释）——仅同步 UI 状态
        if (typeof saveQuestUIState === 'function') saveQuestUIState(questId);
    }
}

// ★ 0-house 同层重试（AI 从未启动过 → 同一楼层重发，不建新楼）
//   上限 3 次，超限永久封顶红框不再显示"继续任务"
async function _retrySameFloor(questId, agent, linkEl) {
    var _originFloor = agent._recoveryOriginFloor || agent._currentFloorNum || 0;

    // 1. 次数守卫
    if (!agent._recoveryRetryCount) agent._recoveryRetryCount = 0;
    if (agent._recoveryRetryCount >= 3) {
        if (typeof _capRecoveryLink === 'function') _capRecoveryLink(agent, _originFloor);
        // ★ 封顶 = 该楼层已放弃 → fatal 必须同批退出（唯一出口原则）：
        //   封顶删掉的正是 fatal 闸门唯一指向的入口（红框「继续任务」）。若不退出 fatal，
        //   此后每次发送都被闸门拦下并提示「请点击红框继续任务」——而那个链接刚被本行删掉，
        //   用户既发不出消息也点不到恢复 → 死锁，唯一出口是重启窗口（q508 实锤）。
        //   ★ 这里不再走 _finishRecovery：它会把链接元素重新插回已封顶的红框（僵尸入口，
        //     点了只会早退，且会去全局搜别的任务的链接），与「封顶即无入口」直接矛盾。
        if (agent._stopState === 'fatal' && typeof _sealFatalToIdle === 'function') _sealFatalToIdle(agent, 'retry_exhausted');
        // ★ 耗尽提示带真实原因：优先拼楼层错误日志末条——参数/配置类错误不再被通用归因
        //   （旧句恒说「计费/配额或服务器故障」，把「服务商拒绝参数」等真因盖掉）；无日志时用中性句。
        var _rxMsg = '';
        try {
            var _rxSt = agent._questErrorState && agent._questErrorState[_originFloor];
            if (_rxSt && _rxSt.log && _rxSt.log.length) _rxMsg = String(_rxSt.log[_rxSt.log.length - 1].reason || '').slice(0, 200);
        } catch (_) { }
        var _rxText;
        if (_rxMsg) {
            _rxText = ((typeof _i === 'function') ? _i('ai.retryExhaustedDetail', '已重试 3 次仍未成功 — 最近错误：{msg}') : '已重试 3 次仍未成功 — 最近错误：{msg}');
            _rxText = String(_rxText).split('{msg}').join(_rxMsg);
        } else {
            _rxText = ((typeof _i === 'function') ? _i('ai.retryExhausted', '已重试 3 次仍未成功，请稍后再试；若持续失败，请检查网络、账户或服务商配置') : '已重试 3 次仍未成功，请稍后再试；若持续失败，请检查网络、账户或服务商配置');
        }
        try {
            if (parent && parent.qqqideQoast) parent.qqqideQoast.show(_rxText, { type: 'error', duration: 9000 });
        } catch (_) { }
        return;
    }
    // ★ 次数的唯一计入点（在内容闸门之前）：拿不到原话也算一次尝试——否则「点不动」会无限循环、
    //   永不进入耗尽分支，用户永远得不到一句真因文案。
    agent._recoveryRetryCount++;

    // 2. 用原消息走 _executeSend（forceFloorNum 跳过 nextFloorNum，复用旧楼层 DOM）
    // ★ 2026-09-26 内容源双阶：_lastUserMsg（发送时记录，panel-pipeline）→ _lastUserInput.text
    //   （agent.send 内记录）——旧实现只有 _lastUserMsg，而它过去仅由「磁盘恢复路径」赋值
    //   → 活会话里恒 undefined → 0-house「继续任务」点击静默失效（三次烧尽重试计数后红框永久封顶）
    // ★ 2026-12-13 次序修正：内容闸门必须排在「清空红框数据」之前——原次序先删 error state 再判内容，
    //   内容拿不到时红框行全丢（只剩光秃秃一个链接）、失败原因永久失忆；改为先判后清（拿不到就原样留着，
    //   由次数守卫在 3 次后统一封顶收口，用户仍拿得到真实原因文案）。
    var _lu = agent._lastUserInput || null;
    var _userContent2 = agent._lastUserMsg || ((_lu && _lu.text) || '');
    // 原始图片随行重建（仅文本一致或纯图片消息才附——保守防错带他层图片）
    var _origImgs = null;
    if (_lu && _lu.images && _lu.images.length > 0 && (!_lu.text || _lu.text === _userContent2)) {
        _origImgs = _lu.images.map(function (_im) { return { id: _im.id, base64: _im.base64, dataUrl: _im.dataUrl, fileName: _im.fileName || '' }; });
    }
    if (!_userContent2 && !_origImgs) {
        // 原话拿不到（老楼层 / 磁盘断层）→ 本轮发不出去，但红框数据原样保留（不丢失败原因）。
        // 次数已在上面计入：反复点击会在第 4 次进入耗尽分支 → 封顶 + 收口 + 给真因文案，
        // 不会变成「永远点了没反应」的无声黑洞。
        _finishRecovery(linkEl, agent, false);
        return;
    }

    // 3. 内容已确认可用 → 清旧错误日志（0-house 重试不垒行；此时清空才安全）
    //   ★ 先存快照：本次若在闸门前被退回（根本没开建楼层），红框必须原样回来——
    //     否则删完就剩一个光秃秃的链接，失败原因永久失忆（用户只看到「继续任务」不知道为何中断）。
    var _savedErrState = (agent._questErrorState && agent._questErrorState[_originFloor])
        ? JSON.parse(JSON.stringify(agent._questErrorState[_originFloor])) : null;
    var _savedErrMsgs = [];
    if (typeof agent.errDrop === 'function') agent.errDrop(_originFloor);
    else if (agent._questErrorState) delete agent._questErrorState[_originFloor];
    if (agent.conversation) {
        for (var _ri = agent.conversation.length - 1; _ri >= 0; _ri--) {
            if (agent.conversation[_ri]._error && agent.conversation[_ri]._floor === _originFloor) {
                _savedErrMsgs.push({ idx: _ri, msg: agent.conversation[_ri] });
                agent.conversation.splice(_ri, 1);
            }
        }
    }

    // 4. 取最新 linkEl（防 _renderAllErrorBoxes 重建红框后旧 linkEl 脱离 DOM）
    var _box = typeof _ensureErrorBoxDOM === 'function' ? _ensureErrorBoxDOM(agent, _originFloor) : null;
    if (_box && _box._continueLink && _box._continueLink.isConnected) {
        linkEl = _box._continueLink;
        agent._recoveryLinkEl = linkEl;
    }

    // 5. linkEl → █ 光块
    if (linkEl && linkEl.isConnected) {
        linkEl._qqqRecoveryOrigText = linkEl.textContent;
        linkEl.textContent = '\u2588';
        linkEl.className = 'msg-err-recovery-light';
        linkEl.style.cssText = '';
        linkEl._qqqRecoveryBusy = true;
    }

    agent._isRecovery = true;
    agent._inRecoverySend = false;
    agent._recoveryInProgress = false;

    try {
        var _intent = _buildSendIntent(questId, _userContent2, {
            type: 'recovery',
            isRecovery: true,
            forceFloorNum: _originFloor,  // ★ 同层重试：跳过 nextFloorNum
            images: _origImgs,            // ★ 2026-09-26: 原消息自带图片随行（intent.images 恒优先于草稿）
        });
        await _executeSend(_intent);
        // ★ 同层重试的成功判据同上：楼层真的开建了才算送出（退回 ≠ 成功）
        if (_intent && _intent._floorOpened && agent._stopState !== 'fatal') {
            _finishRecovery(linkEl, agent, true);
        } else {
            // ★ 退回路径：红框数据与会话错误行全部原样回填（失败原因不能因一次退回而失忆）
            try {
                if (_savedErrState) {
                    if (!agent._questErrorState) agent._questErrorState = {};
                    agent._questErrorState[_originFloor] = _savedErrState;
                }
                for (var _sm = 0; _sm < _savedErrMsgs.length; _sm++) {
                    agent.conversation.splice(_savedErrMsgs[_sm].idx, 0, _savedErrMsgs[_sm].msg);
                }
            } catch (_rbk) { }
            _finishRecovery(linkEl, agent, false);
        }
    } catch (_e) {
        agent.setStopState('fatal');
        agent._floorFatal = true;
        _finishRecovery(linkEl, agent, false);
    } finally {
        agent._inRecoverySend = false;
        agent._deferRenderUntilHouse1 = false;
        // ★ 2026-09-26：不回填编辑框（同 N-house 路径——防覆盖用户恢复期间新键入的草稿）
        if (typeof saveQuestUIState === 'function') saveQuestUIState(questId);
    }
}

function _finishRecovery(linkEl, agent, succeeded) {
    agent._recoveryInProgress = false;
    agent._stateMeta.recoveryInProgress = false;
    agent._recoveryStartPerf = 0;
    agent._deferRenderUntilHouse1 = false;
    agent._stateMeta.deferRenderUntilHouse1 = false;
    // ★ 恢复标记必在此清零（无论成败）：本轮若被闸门/异常挡在 agent.send 之前，
    //   _isRecovery 就没人消费 → 用户下一条普通消息会被标成 _system（不进气泡、不算原话）。
    agent._isRecovery = false;
    agent._inRecoverySend = false;

    if (succeeded) {
        // ★ V1 fix: 保存原始 fatal 楼层号，清除 _error 消息防重启假复活
        var _originFloor = agent._recoveryOriginFloor || 0;
        agent._recoveryOriginFloor = 0;
        if (_originFloor > 0 && agent.conversation) {
            for (var _rci = 0; _rci < agent.conversation.length; _rci++) {
                var _rcm = agent.conversation[_rci];
                if (_rcm._error && _rcm._floor === _originFloor) {
                    _rcm._recovered = true;
                }
            }
            // 清除内存错误日志（防红框重复渲染）
            if (typeof agent.errDrop === 'function') agent.errDrop(_originFloor);
        }
        // ★ 重试预算随楼层一起吃干净：下一栋死楼重新拥有 3 次
        agent._recoveryRetryCount = 0;
        // ★ V14 fix: 传 _originFloor 防 _recoveryOriginFloor 已清零导致误伤新楼层
        if (typeof _capRecoveryLink === 'function') _capRecoveryLink(agent, _originFloor);
        // ★ 2026-09-17: 恢复成功后立即补一次背包重建——刚标记 _recovered 的中断楼层残块不必等
        //   "下一层干净完结"才回收（链式中断时后续楼层可能全部被杀 → 残块横跨多楼层，q293
        //   实测 f18 残块 ≈32 万真实 tokens 白背 f19-f22）。300ms 防抖 + idle 守卫，忙碌跳过
        //   （下一次干净完结的 rebuild 自然回收，零丢失）。
        setTimeout(function () {
            try {
                if (agent._stopState === 'idle' && typeof agent._rebuildBackpack === 'function') {
                    agent._rebuildBackpack().catch(function () { });
                }
            } catch (_) { }
        }, 300);
    } else {
        // ★ 失败：恢复链接为可点击（同一红框垒行后用户可重试）
        // ★ 2026-08-17 修复：_renderAllErrorBoxes 的 innerHTML='' 会销毁 linkEl，
        //   isConnected=false 时从 DOM 重新查找当前链接元素恢复
        var _restoreEl = linkEl;
        if (!_restoreEl || !_restoreEl.isConnected) {
            // linkEl 已被 _renderAllErrorBoxes 重建红框时销毁 → 从 DOM 找回
            var _originFloor2 = agent._recoveryOriginFloor || agent._currentFloorNum;
            if (_originFloor2 && typeof _ensureErrorBoxDOM === 'function') {
                var _box2 = _ensureErrorBoxDOM(agent, _originFloor2);
                if (_box2 && _box2._continueLink && _box2._continueLink.isConnected) {
                    _restoreEl = _box2._continueLink;
                }
            }
            // 兜底：全局搜 msg-err-recovery-light 或 msg-err-continue（刚被 _renderAllErrorBoxes 重建后可能残留）
            // ★ 归属过滤不可省：只认本 agent / 本 quest 的链接——旧实现取第一个带 _qqqQuestId 的元素，
            //   会把**别的任务**的链接改成「继续任务」可点态（跨 quest 改写 + 本楼入口未恢复）。
            if (!_restoreEl || !_restoreEl.isConnected) {
                var _allRecovery = document.querySelectorAll('.msg-err-recovery-light, .msg-err-continue');
                for (var _ari = 0; _ari < _allRecovery.length; _ari++) {
                    var _rcEl = _allRecovery[_ari];
                    if (!_rcEl.isConnected) continue;
                    if (_rcEl._qqqAgent !== agent && _rcEl._qqqQuestId !== agent._questId) continue;
                    _restoreEl = _rcEl; break;
                }
            }
        }
        if (_restoreEl && _restoreEl.isConnected) {
            _restoreEl._qqqRecoveryDone = false;
            _restoreEl.textContent = _restoreEl._qqqRecoveryOrigText ||
                ((typeof _i === 'function') ? _i('ai.error.continueTask', '继续任务') : '继续任务');
            _restoreEl.className = 'msg-err-continue';
            _restoreEl.style.cssText = 'text-decoration:underline;cursor:pointer;color:var(--accent-color,#4a9eff);margin-left:4px;';
            _restoreEl._qqqRecoveryBusy = false;
            _restoreEl._qqqRecoveryOrigText = '';
            // ★ 同步更新 box 缓存（防 _renderAllErrorBoxes 下次用旧引用）
            if (typeof _ensureErrorBoxDOM === 'function') {
                var _originFloor3 = agent._recoveryOriginFloor || agent._currentFloorNum;
                if (_originFloor3) {
                    var _box3 = _ensureErrorBoxDOM(agent, _originFloor3);
                    if (_box3) _box3._continueLink = _restoreEl;
                }
            }
        }
        agent._recoveryLinkEl = null;
        agent._stateMeta.recoveryLinkEl = null;  // ★ 2026-08-17: 同步清真理源
        // ★ 永不锁按钮
    }
}

// ★ Stop 按钮在 fatal+活跃红框态 → 封顶所有活跃红框 → idle
//   ★ 单一收口机：封顶后的状态退出全交给 _sealFatalToIdle（旧实现手敲五个字段，
//     漏掉 _recoveryRetryCount / _deferRenderUntilHouse1 / _isRecovery → 下一栋楼被当成恢复中）
function _capRedBoxAndSeal() {
    var ag = (typeof _resolveBtnAgent === 'function') ? _resolveBtnAgent() : _activeAgent;
    if (!ag || ag._stopState !== 'fatal') return;
    // ★ V14: 从 _questErrorState 遍历未封顶楼层
    if (ag._questErrorState) {
        for (var _fn in ag._questErrorState) {
            if (!ag._questErrorState[_fn].capped) {
                if (typeof _capRecoveryLink === 'function') _capRecoveryLink(ag, parseInt(_fn));
            }
        }
    }
    _sealFatalToIdle(ag, 'user_stop');
}

// ---- textarea helpers ----s ----
function getInputText() {
    return $input.value;
}
function getInputPlainText() {
    return $input.value;
}
// ★ 2026-08-14 F12 q1 附件静默丢失事故：Enter 立即反馈（08-10）已同步清空 $input，
//   管线阶段再读 $input.value 恒空 → 附件零注入，AI 只收到原始 📎"path" 文本。
//   chips 必须从「发送捕获文本」解析：getInputChipPaths(sourceText)，缺省才回退 $input.value。
//   同时正则加固：旧 [\ud83d\udcce\ud83d\udcc1] 无 /u 匹配的是孤立代理半元，现精确匹配整对 emoji。
function getInputChipPaths(sourceText) {
    var src = (sourceText !== undefined && sourceText !== null) ? sourceText : $input.value;
    var paths = [];
    var re = /(?:\ud83d\udcce|\ud83d\udcc1)"([^"]+)"/g;
    var m;
    while ((m = re.exec(src)) !== null) {
        paths.push(m[1]);
    }
    return paths;
}

// \u2550\u2550\u2550 \u8bb0\u4f4f $input \u5185\u6700\u540e\u5149\u6807\u4f4d\u7f6e \u2550\u2550\u2550
var _lastInputCaret = 0;
$input.addEventListener('keyup', function () { _lastInputCaret = $input.selectionStart; });
$input.addEventListener('mouseup', function () { _lastInputCaret = $input.selectionStart; });
$input.addEventListener('focus', function () {
    if (_lastInputCaret > 0 && $input.selectionStart === 0 && $input.selectionEnd === 0) {
        $input.setSelectionRange(_lastInputCaret, _lastInputCaret);
    }
});

function insertChipAtCursor(filePath, isDir, lineRange) {
    // ★ L1 守卫：仅拒绝 ASCII 直双引号 " (U+0022)，NTFS 禁用此字符 → 分隔符与路径零碰撞
    if (filePath.indexOf('"') !== -1) {
        try { if (parent && parent.qqqideQoast) parent.qqqideQoast.show(((typeof _i === 'function') ? _i('ai.pathIncompatible', '路径含不兼容字符，无法附加') : '路径含不兼容字符，无法附加'), { type: 'warning', duration: 4000 }); } catch (_) { }
        return;
    }
    // ★ 准许多次注入同一文件（如先喂 L1-L20 再喂 L500-L520，自然对话中多次提及同一文件）
    if (typeof isDir !== 'boolean') {
        isDir = !filePath.match(/\.[a-zA-Z0-9]+$/);
    }
    var icon = isDir ? '\ud83d\udcc1' : '\ud83d\udcce';
    var rangeStr = lineRange ? ' ' + lineRange : '';
    var tag = icon + '"' + filePath + '"' + rangeStr + ' ';
    $input.focus();
    var start = $input.selectionStart;
    var end = $input.selectionEnd;
    if (_lastInputCaret > 0 && start === 0 && end === 0) {
        start = _lastInputCaret;
        end = _lastInputCaret;
    }
    var before = $input.value.substring(0, start);
    var after = $input.value.substring(end);
    $input.value = before + tag + after;
    var newPos = start + tag.length;
    $input.setSelectionRange(newPos, newPos);
    _lastInputCaret = newPos;
}

window.qqqideAiAttach = insertChipAtCursor;

window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'qqq-ai-attach') {
        var _path = e.data.path;
        var _isDir = e.data.isDir;
        var _lineRange = e.data.lineRange;
        if (!_path) return;
        // 喂给 AI 是明确意图 → 无主文件夹时先落座再插入（成功即重放，不丢这次附加）
        if (!_hasMainProject()) {
            _ensureMainProject().then(function (ok) {
                if (ok) insertChipAtCursor(_path, _isDir, _lineRange);
            });
            return;
        }
        insertChipAtCursor(_path, _isDir, _lineRange);
    }
});

document.addEventListener('qqq-ai-attach', function (e) {
    if (e.detail && e.detail.path) {
        insertChipAtCursor(e.detail.path, e.detail.isDir, e.detail.lineRange);
    }
});

// \u2550\u2550\u2550 \u9762\u677f\u5feb\u6377\u952e \u2550\u2550\u2550
// ★ 按住连发真理机器 v3（2026-10-05）：位移自驱引擎——节奏与速度 100% 由本地时钟计算，跨机器恒定：
//   ① 不依赖 OS 键盘连发：e.repeat 忽略；成对往返式补发的 down/up 流经「松开等待窗」合并为一次按住；
//   ② 不依赖 compositor 平滑动画：旧实现 scrollBy/scrollIntoView({behavior:'smooth'}) 的动画在部分
//      机器（VM/无 GPU 渲染）上爬行 = 视觉慢动作（实测仅 ~6% 速度）→ 改自驱积分：直接写 scrollTop，
//      每秒位移只由墙上时钟决定（与机器快慢/合成器无关）；
//   ③ 不依赖定时器精确度：驱动帧迟到按整段补足（含被系统隐藏节流到 1Hz 的机器），平均速度守恒。
//   契约：keydown 首单位即刻成交（1/2 = 可视高 ×0.175 px 匀速滑行；q/w = 瞬时瞬移到上/下一层用户楼居中，零滑行）→
//   按住期间起手 250ms 后进入单位流（1/2 每 _HOLD_UNIT_MS 一单位滑行；q/w 每 _HOLD_FLOOR_MS 一跳）→ keyup 经松开等待窗确认。
//   平均速度 ≈1.84 屏高/秒（= 名义 66ms 步进在真实机器上的历史实测交付速度，用户定案手感）。
// ★ v4 粘键四道防线（丢 keyup / 按键事件泄漏不再能造成永久连滚）：
//   ① 接管守卫升级：输入环境判定改走事件路径（composedPath，覆盖 shadow DOM）+ activeElement 双查；
//      IME 组词（isComposing / keyCode 229）一律让路；编辑控件键入后 800ms 余波窗内不接管
//      （治「筛选框被收起/移除 → 焦点落回 body → 后续按键漏给面板」）；q2 下拉打字保护优先于指针位置（panel-clock.js）。
//   ② 松开通道冗余：keyup 的 key 值被吞时按 keyCode 兜底识别（49/50/81/87）。
//   ③ 活跃看门狗：只在「见过连发/补发继续事件」的机器上武装——继续事件断绝 >1.8s 即判定真松开
//      （无连发机器永不武装，保住自驱节拍原样）。
//   ④ 意图救援：焦点落入任何编辑控件 / 面板内任意按下 → 立即硬停。
// ★ 悬浮预览层（主窗口）打开期间：被层遮住的面板快捷键让路——q/w 反向转发给预览层翻页，1/2 吞（2026-10-05 用户定案）；
//   纯 Ctrl+C 同样反向转发（2026-12-23：图片模式 = mem，表格/代码块由层里不接管）；
//   ★ 盾按几何分派（2026-11-03 用户实锤「层里按 1/2/q/w 全死」）——层覆盖域 = #qqq-main，翼板面板不被遮 →
//   消息带 shield:false → 1/2 滚动 + q/w 跳楼照旧作用于本面板（开层 + 暴露焦点面板并行可用）；
//   缺 field=旧层（按旧行为全盾）。层状态由主窗口广播 qqqide-overlay-state（详 core/shell-overlay.js _ovClaimFocus/_ovBroadcastState）。
var _ovShield = false;
window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'qqqide-overlay-state') _ovShield = !!e.data.open && e.data.shield !== false;
});
var _HOLD_KEYS = { '1': 1, '2': 1, 'q': 1, 'w': 1 };
var _holdKey = null;          // 当前连发键（含结算期，直到彻底收工才置空）
var _holdHeld = false;        // 按住态（松开等待窗内仍视作按住）
var _holdGraceTo = 0;         // 松开等待窗定时器
var _holdDrv = 0;             // 驱动定时器（16ms）
var _holdLastT = 0;           // 上一驱动帧时间戳
var _holdGoal = 0;            // 当前单位目标 scrollTop（px，允许小数）
var _holdHasGoal = false;
var _holdNextUnitAt = 0;      // 下一单位边界时刻（起手延迟 / 单位节拍）
var _holdLiveAt = 0;          // 最近一次「键仍活着」证据（同键 keydown / 连发/补发）时刻
var _holdLiveSrc = false;     // 本段按住是否见过继续事件——看门狗只在见过的机器上武装
var _holdTypingUntil = 0;     // 打字余波窗截止（编辑控件键入后短暂不接管）
var _HOLD_DELAY = 250;        // 起手延迟（延迟≠频率；手感锚点）
var _HOLD_UNIT_PCT = 0.175;   // 单位位移 = 可视高 × 0.175
var _HOLD_UNIT_MS = 95;       // 1/2 单位节拍：≈1.84 屏高/秒（= 名义 66ms 步进在真实机器上的历史实测交付速度，跨机器恒定）
var _HOLD_FLOOR_MS = 400;     // q/w 按住连跳节拍（瞬时跳无滑行预算，独立慢档——防 95ms 档在楼层间扫射）
var _HOLD_TAIL_MS = 130;      // 松开等待窗（桥接成对往返式连发；超时=真松开）
var _HOLD_STALE_MS = 1800;    // 活跃看门狗阈值：继续事件断绝超过此时长 → 判定已松开（丢 keyup 兜底）
var _HOLD_TYPING_MS = 800;    // 打字余波窗长度（编辑控件键入后的保护时长）
function _stopKeyHold() {
    if (_holdGraceTo) { clearTimeout(_holdGraceTo); _holdGraceTo = 0; }
    if (_holdDrv) { clearInterval(_holdDrv); _holdDrv = 0; }
    _holdKey = null;
    _holdHeld = false;
    _holdHasGoal = false;
    _holdNextUnitAt = 0;
    _holdLiveSrc = false;
    _holdLiveAt = 0;
}
// ★ 松开结算（keyup / 看门狗共用）：进「松开等待窗」，窗内回按（成对往返式连发）视为按住延续
function _holdSettle() {
    _holdHeld = false;
    if (_holdGraceTo) clearTimeout(_holdGraceTo);
    _holdGraceTo = setTimeout(function () { _holdGraceTo = 0; }, _HOLD_TAIL_MS);
}
// ★ 输入环境判定（唯一入口）：事件路径（composedPath，覆盖 shadow DOM 与「控件被移除后焦点落回 body」的余波）
//   + activeElement 双查——任一命中即让路。语义与旧口径同集（$input / #input-area / INPUT / TEXTAREA / 可编辑体）
function _holdKeyInEditable(e) {
    var path = (e && typeof e.composedPath === 'function') ? e.composedPath() : null;
    if (!path && e && e.target) path = [e.target];
    if (path) {
        for (var i = 0; i < path.length; i++) {
            var el = path[i];
            if (!el || el === document || el === window) break;
            var tg = el.tagName ? String(el.tagName).toUpperCase() : '';
            if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT') return true;
            if (el.isContentEditable === true) return true;
            if (el.id === 'input-area') return true;
        }
    }
    var ae = document.activeElement;
    if (ae) {
        if (ae === $input) return true;
        if (ae.closest && ae.closest('#input-area')) return true;
        var at = ae.tagName ? String(ae.tagName).toUpperCase() : '';
        if (at === 'INPUT' || at === 'TEXTAREA' || at === 'SELECT') return true;
        if (ae.isContentEditable === true) return true;
    }
    return false;
}
// ★ 失焦 = 硬停（键态不可知 → 宁停勿粘）；隐藏不再单杀——系统遮挡误判/隐藏抖动不中断按住（真后台由 blur 兜底）
function _clearKeyHold() {
    _stopKeyHold();
}
function _holdMax() {
    return Math.max(0, $messages.scrollHeight - $messages.clientHeight);
}
// ★ q/w 目标：上/下一层用户楼在 $messages 坐标内的居中位置（矩形换算，免 offsetParent 链失真）
function _holdFloorGoal(key) {
    var m = $messages;
    var card = cardPool ? cardPool.getActive() : null;
    var container = card ? card._contentWrap : m;
    var userMsgs = container.querySelectorAll('.msg-user');
    if (userMsgs.length === 0) return null;
    var mr = m.getBoundingClientRect();
    var center = m.scrollTop + m.clientHeight / 2;
    var idx = -1, best = Infinity, tops = [];
    for (var i = 0; i < userMsgs.length; i++) {
        var t = userMsgs[i].getBoundingClientRect().top - mr.top + m.scrollTop;
        tops.push(t);
        var d = Math.abs(center - t);
        if (d < best) { best = d; idx = i; }
    }
    if (idx < 0) return null;
    var tIdx = key === 'q' ? idx - 1 : idx + 1;
    if (tIdx < 0) tIdx = 0;
    if (tIdx > userMsgs.length - 1) tIdx = userMsgs.length - 1;
    return Math.max(0, Math.min(_holdMax(), tops[tIdx] - m.clientHeight / 2));
}
// ★ 开一个新单位：1/2 = 定量位移（对目标预算累加，驱动帧匀速滑行）；q/w = 瞬时瞬移到上/下一楼居中（不滑行、不排队）
function _holdBeginUnit(key) {
    var m = $messages;
    if (key === '1' || key === '2') {
        if (key === '1' && cardPool) { var _c1 = cardPool.getActive(); if (_c1) _c1._userScrolledUp = true; }
        var unit = m.clientHeight * _HOLD_UNIT_PCT;
        var base = _holdHasGoal ? _holdGoal : m.scrollTop;
        var goal = key === '1' ? base - unit : base + unit;
        _holdGoal = Math.max(0, Math.min(_holdMax(), goal));
        _holdHasGoal = true;
    } else {
        // ★ q/w = 瞬时瞬移（用户定案：即按即达不滑行）——直接写目标位；不设滑行目标（驱动帧零参与）
        _holdHasGoal = false;
        if (key === 'q' && cardPool) { var _cq = cardPool.getActive(); if (_cq) _cq._userScrolledUp = true; }
        var g = _holdFloorGoal(key);
        if (g !== null) m.scrollTop = g;
    }
    _showFloorIndicatorBriefly();
}
// ★ 驱动帧（16ms）：单位边界按墙上时钟推进 + 向目标匀速积分（迟到按整段补足 → 平均速度守恒）
function _holdTick() {
    if (!_holdKey) { _stopKeyHold(); return; }
    var now = Date.now();
    // ★ 活跃看门狗（丢 keyup 兜底）：本机确实在送继续事件（连发/补发）却戛然而止 > 阈值 → 判定真松开
    if (_holdHeld && _holdLiveSrc && _holdLiveAt && now - _holdLiveAt > _HOLD_STALE_MS) {
        _stopKeyHold();
        return;
    }
    var dt = now - _holdLastT;
    _holdLastT = now;
    if (!(dt > 0)) dt = 0;
    if (dt > 1000) dt = 1000;
    var m = $messages;
    if (_holdHeld && _holdNextUnitAt && now >= _holdNextUnitAt) {
        var guard = 0;
        while (_holdHeld && now >= _holdNextUnitAt && guard++ < 16) {
            _holdBeginUnit(_holdKey);
            if (_holdKey === 'q' || _holdKey === 'w') {
                // ★ q/w 瞬时瞬移：一 tick 至多一跳，节拍对「现在」重拍（节流积压不做多跳爆发）
                _holdNextUnitAt = now + _HOLD_FLOOR_MS;
                break;
            }
            _holdNextUnitAt += _HOLD_UNIT_MS;
        }
    }
    if (_holdHasGoal) {
        var cur = m.scrollTop;
        var room = _holdGoal - cur;
        if (room !== 0) {
            var vpx = (m.clientHeight * _HOLD_UNIT_PCT) / _HOLD_UNIT_MS;   // px/ms（单位位移 / 单位节拍）
            var step = Math.sign(room) * Math.min(Math.abs(room), vpx * dt);
            m.scrollTop = cur + step;
        }
        if (Math.abs(_holdGoal - m.scrollTop) < 1) _holdHasGoal = false;   // 到达 → 有单位欠账则由边界循环续推进
    }
    if (!_holdHeld && !_holdHasGoal && !_holdGraceTo) _stopKeyHold();
}

// ★ 打字余波窗武装（捕获相，先于主监听）：编辑控件内的键入 / 任何 input 事件 → 短窗内 1/2/q/w 不接管
//   （治「筛选框被收起/移除，焦点落回 body，用户打字的后半截漏给面板快捷键」的整链事故）
document.addEventListener('keydown', function (e) {
    if (_holdKeyInEditable(e)) _holdTypingUntil = Date.now() + _HOLD_TYPING_MS;
}, true);
document.addEventListener('input', function () { _holdTypingUntil = Date.now() + _HOLD_TYPING_MS; }, true);
document.addEventListener('keydown', function (e) {
    if (_ovShield) {
        var _sk = (e.key || '').toLowerCase();
        if ((_sk === 'q' || _sk === 'w') && !e.ctrlKey && !e.metaKey && !e.altKey) {
            try { parent.postMessage({ type: 'qqqide-overlay-nav', dir: _sk === 'q' ? -1 : 1 }, '*'); } catch (_) { }
        }
        // 层打开期间（被层遮住）：Ctrl+C 反向转发——图片模式 = mem（层内按 q/w 可翻页的同一态）
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (_sk === 'c' || e.code === 'KeyC')) {
            e.preventDefault();
            try { parent.postMessage({ type: 'qqqide-overlay-copy' }, '*'); } catch (_) { }
        }
        return;
    }
    if (!_panelFocused) return;
    if (e.isComposing || e.keyCode === 229) return;   // IME 组词：一律让路（防吞组词键与丢键事件）
    if (_holdKeyInEditable(e)) return;                // 输入环境一律让路（事件路径 + activeElement 双查）
    var key = e.key;
    if (!_HOLD_KEYS[key]) return;
    if (Date.now() < _holdTypingUntil) return;        // ★ 打字余波窗：编辑控件刚被收起/移除，紧随的按下不接管
    e.preventDefault();
    // ★ 按住延续（连发中 / 松开等待窗内回按 / 结算期同键）——一律只续命：不动作、不重启、不叠加
    if (_holdKey === key) {
        if (_holdGraceTo) { clearTimeout(_holdGraceTo); _holdGraceTo = 0; }
        _holdHeld = true;
        _holdLiveAt = Date.now();                     // 继续事件（连发/补发）→ 看门狗续命
        _holdLiveSrc = true;
        return;
    }
    if (e.repeat) return;   // 无按住上下文的孤立 OS 连发 → 忽略
    // ★ 真·新按下（含换键起手）：首单位即刻成交 + 驱动启动
    _stopKeyHold();
    _holdKey = key;
    _holdHeld = true;
    _holdLastT = Date.now();
    _holdLiveAt = _holdLastT;                     // 起手不算继续事件（_holdLiveSrc 保持 false，看门狗不武装）
    _holdNextUnitAt = _holdLastT + _HOLD_DELAY;
    _holdBeginUnit(key);
    _holdDrv = setInterval(_holdTick, 16);
});
// ★ 松开 = 进「松开等待窗」：窗内回按（成对往返式连发）视为按住延续；超时 = 真松开（走完当前单位即停）
document.addEventListener('keyup', function (e) {
    var kk = typeof e.key === 'string' ? e.key.toLowerCase() : '';
    if (!_HOLD_KEYS[kk] && e.keyCode) {
        kk = ({ 49: '1', 50: '2', 81: 'q', 87: 'w' })[e.keyCode] || kk;   // ★ key 值被吞（IME 等）→ keyCode 兜底识别
    }
    if (!_HOLD_KEYS[kk]) return;
    if (_holdKey !== kk) return;
    _holdSettle();
});
// ★ 意图救援（丢 keyup 兜底）：焦点落入任何编辑控件 → 立即硬停（用户已在别处编辑 = 本次按住必然已结束）
document.addEventListener('focusin', function (e) {
    var t = e.target;
    if (!t) return;
    var tg = t.tagName ? String(t.tagName).toUpperCase() : '';
    if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT' || t.isContentEditable === true) _clearKeyHold();
}, true);
// ★ 意图救援：面板内任意按下（指针新意图）→ 立即硬停
document.addEventListener('mousedown', function () { _clearKeyHold(); }, true);
window.addEventListener('blur', _clearKeyHold);
// ★ 隐藏不单杀：系统遮挡误判/隐藏抖动（部分 Win11/VM 环境）不再中断按住——真后台由 blur 兜底；
//   若确被隐藏，驱动被系统节流时按整段补足，平均速度仍守恒（见引擎头注③）。
document.addEventListener('visibilitychange', function () {
    if (document.hidden && !document.hasFocus()) _clearKeyHold();
});

// \u2550\u2550\u2550 \u81ea\u52a8\u8ddf\u7126 \u2550\u2550\u2550
$input.addEventListener('focus', function () {
    try { parent.postMessage({ type: 'qqq-ai-panel-focused', panel: _panelId }, '*'); } catch (_) { }
});

// \u2550\u2550\u2550 Lightbox \u2550\u2550\u2550
function openLightbox(src, base64, localPath, nav) {
    // ★ localPath：图片磁盘路径（dataUrl 缩略图场景 overlay 的文件/路径按钮依赖它）
    // ★ nav：翻页上下文 {list:[{src,localPath}],index}（来源方给序列；缺席 → 无翻页钮）
    var _m = { type: 'qqqide-overlay', action: 'open-image', src: src, base64: base64 || null, localPath: localPath || null };
    if (nav) _m.nav = nav;
    _postToHost(_m);
}

function closeLightbox() {
    _postToHost({ type: 'qqqide-overlay', action: 'close' });
}

document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
        closeLightbox();
    }
});

// \u7a97\u53e3\u5173\u95ed\u65f6\u91ca\u653e\u4e3b\u8fdb\u7a0b\u9879\u76ee\u6620\u5c04
window.addEventListener('beforeunload', function () {
    var root = questStore.getProjectRoot();
    if (root) {
        try {
            if (window.parent && window.parent.qqqideBridge && window.parent.qqqideBridge.window) {
                window.parent.qqqideBridge.window.releaseProject(root).catch(function () { });
            }
        } catch (_) { }
    }
});

// ═══ 引导块恢复：从 conversation 重建 DOM 引导块（幂等） ═══
// ★ 根因：onDone 的 innerHTML=renderMarkdown(content) 会摧毁建楼期间 DOM 追加的引导块，
//    ai_html 捕获的也是摧毁后的 DOM → 只靠 DOM 快照时引导块必丢。
// ★ 唯一真理源 = conversation 里的引导条目（_injected user）：引导原文 + 确认回复（_guideAckText）
//    同挂一条 → 红条/绿条成对还原；旧楼层（确认消息自带绿条）走 _guideAck 分支兜底。
//    onDone / _buildFloorDOM 两处调用；先清旧块再按本次 conv 重建（幂等，下标不可信），可反复调用。
function _restoreGuideBlocksToContentWrap(contentWrap, conv, floorNum) {
    if (!contentWrap || !conv || !conv.length) return;
    // ★ 现场块（引导点击瞬间建、无 data-guide-idx）仍在 → 它就是本层真理，不重复补
    if (contentWrap.querySelector('.msg-flow-guide-inject:not([data-guide-idx]), .msg-flow-guide-ack:not([data-guide-idx])')) return;
    var escFn = window._escHtml || function (s) { return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
    var _mkInject = function (idx, text) {
        var el = document.createElement('div');
        el.className = 'msg-flow-guide-inject';
        el.setAttribute('data-guide-idx', idx);
        el.innerHTML = '<div class="msg-flow-guide-hdr"><span class="msg-flow-icon">\u26a1</span> ' + escFn(_qq('ai.guideInfo', '引导信息')) + '</div><div class="msg-flow-guide-body">' + escFn(text) + '</div>';
        return el;
    };
    var _mkAck = function (idx, text) {
        var el = document.createElement('div');
        el.className = 'msg-flow-guide-ack';
        el.setAttribute('data-guide-idx', idx);
        var _t = String(text || '').replace(/^\u2705\s*/, '').trim();
        el.innerHTML = '<div class="msg-flow-guide-ack-hdr"><span class="msg-flow-icon">\u2705</span> ' + escFn(_qq('ai.guideAck', '已收到引导')) + '</div><div class="msg-flow-guide-ack-body">' + escFn(_t || _qq('ai.guideAck', '已收到引导')) + '</div>';
        return el;
    };
    var frag = document.createDocumentFragment();
    var paired = false;   // 引导条目已自带绿条 → 紧随的确认会话消息不重复渲染
    for (var i = 0; i < conv.length; i++) {
        var m = conv[i];
        if (!m || m._floor !== floorNum) continue;
        var idx = String(i);
        if (m._injected && m.role === 'user') {
            var injText = String(m.content || '').replace(/^\[GUIDE\]\s*/, '').trim();
            if (injText) frag.appendChild(_mkInject(idx, injText));
            if (m._guideAckText) {
                frag.appendChild(_mkAck(idx + 'a', m._guideAckText));
                paired = true;
            }
        } else if (m._guideAck && m.role === 'assistant') {
            if (paired) { paired = false; continue; }
            frag.appendChild(_mkAck(idx, m.content));
        }
    }
    // conv 里没有引导条目（旧楼层只存了 ai_html）→ 一个字都不动，保住 DOM 里已有的块
    if (!frag.childNodes.length) return;
    // ★ 下标不可信：DOM 快照里的 data-guide-idx 来自另一个基准的会话（onDone 传整段会话 = 全局下标，
    //   切回重建传楼层切片 = 本地下标，差 _floorStartIdx）→ 按下标去重必然漏出两层叠块（q297 f95 实锤）。
    //   统一改法：按本次 conv 重建，新块插在旧首块原位上，其余带 data-guide-idx 的旧块全部摘掉（幂等）。
    var _stale = contentWrap.querySelectorAll('[data-guide-idx]');
    var _ref = _stale.length ? _stale[0] : null;
    for (var _k = 0; _k < _stale.length; _k++) if (_stale[_k] !== _ref) _stale[_k].remove();
    contentWrap.insertBefore(frag, _ref || contentWrap.firstChild);
    if (_ref) _ref.remove();
}

// ═══ 子弹按钮 — 粘贴板→磁盘文件→编辑框 📎 注入 ═══
// 子弹文件目录: {project}/_qqq/bullet/  上限 20MB FIFO 轮转
// 文件名: bullet_{本地时间戳}_{questId}_f{floorNum}.txt
// 写入后自动 insertChipAtCursor → 走已有附件管线 → ContentGateway 截断 → 饼干自动剥离
(function () {
    var _bulletBtn = document.getElementById('bullet-btn');
    if (!_bulletBtn) return;

    // ★ 子弹音效 — 预掷骰子，qa必播 → 1/3 qx(0.4~0.8s后) → 1/2 qs(qa结束后0.4~1s)
    var _BULLET_QA = ['../assets/bullet/scout_fire-1.wav', '../assets/bullet/g3sg1-fire-2.wav'];
    var _BULLET_QX = ['../assets/bullet/ric_conc-1.wav', '../assets/bullet/ric_conc-2.wav', '../assets/bullet/ric_metal-1.wav'];
    var _BULLET_QS = '../assets/bullet/p90_boltpull.wav';
    function _bulletPlaySound() {
        // ★ 走主路音量
        var vol = 1.0;
        try { vol = parent.window.qqqAudio ? parent.window.qqqAudio.getMainVolume() : 1.0; } catch (_) { }
        var rollQx = Math.random() < 1 / 3;
        var rollQs = Math.random() < 0.5;
        var qxDelay = rollQx ? (400 + Math.random() * 400) : 0;
        var qsGap = rollQs ? (400 + Math.random() * 600) : 0;
        var qxFile = rollQx ? _BULLET_QX[Math.floor(Math.random() * _BULLET_QX.length)] : '';
        var qaFile = _BULLET_QA[Math.random() < 0.5 ? 0 : 1];
        // ★ 统一音频机器（主进程 AudioEngine）— 无 ended 事件，qs 用固定延迟（qa 为短枪声，~700ms 足够播完）
        var _bridge = parent.window && parent.window.qqqideBridge;
        if (_bridge && _bridge.audio) {
            _bridge.audio.play(qaFile, { volume: vol }).catch(function () { });
            if (rollQx) {
                setTimeout(function () {
                    _bridge.audio.play(qxFile, { volume: vol }).catch(function () { });
                }, qxDelay);
            }
            if (rollQs) {
                setTimeout(function () {
                    _bridge.audio.play(_BULLET_QS, { volume: vol }).catch(function () { });
                }, 700 + qsGap);
            }
        }
    }

    // ★ 预热不在面板做（2026-12-24 定案）：主进程 ready 后 8s 一次性铺开全部常用音效
    //   （shell/ipc-audio.ts _warmSfx）——第一枪与任何第一声都是热的，悬停/按下意图门控已删。

    // ★ 子弹动画 — 射出(50ms,3弹拖尾) → 装填滑入(350ms,塞贝尔变速)
    var _bulletAnimating = false;
    var _bulletClones = [];       // 拖尾克隆 DOM，供取消时清理
    var _bulletShootAnim = null;  // 射出 Web Animation
    var _bulletReloadTimer = null;// 装填 setTimeout id
    var _bulletReloadAnim = null; // 装填 Web Animation
    var _bulletResizeTimer = null;// 取消后延迟重启的计时器

    function _cancelBulletAnimation() {
        if (_bulletResizeTimer) { clearTimeout(_bulletResizeTimer); _bulletResizeTimer = null; }
        if (_bulletReloadTimer) { clearTimeout(_bulletReloadTimer); _bulletReloadTimer = null; }
        if (_bulletReloadAnim) { _bulletReloadAnim.cancel(); _bulletReloadAnim = null; }
        if (_bulletShootAnim) { _bulletShootAnim.cancel(); _bulletShootAnim = null; }
        for (var k = 0; k < _bulletClones.length; k++) {
            if (_bulletClones[k].parentNode) _bulletClones[k].parentNode.removeChild(_bulletClones[k]);
        }
        _bulletClones = [];
        var img = _bulletBtn.querySelector('img');
        if (img) {
            img.style.top = '';
            img.style.opacity = '';
            img.style.transform = '';
        }
        _bulletAnimating = false;
    }

    function _bulletAnimate() {
        if (_bulletAnimating) _cancelBulletAnimation();
        _bulletAnimating = true;
        var btn = _bulletBtn;
        var img = btn.querySelector('img');
        if (!img) { _bulletAnimating = false; return; }
        var btnH = btn.offsetHeight;
        if (btnH < 20) { _bulletAnimating = false; return; }

        var startPct = 60;                     // CSS top:60% = 靠下 2/5
        var startY = btnH * startPct / 100;
        var endY = -30;
        var travelDist = startY - endY;
        var gap = Math.max(travelDist / 3, 6);

        var src = img.src;
        var baseOpacity = img.style.opacity || '0.75';
        var baseFilter = img.style.filter || '';

        // ── Phase 1: 射出 (50ms, 3弹拖尾) ──
        _bulletClones = [];
        for (var i = 1; i <= 2; i++) {
            var c = document.createElement('img');
            c.src = src;
            c.style.cssText = 'position:absolute;left:50%;transform:translate(-50%,-50%);width:auto;height:auto;pointer-events:none;z-index:5;';
            c.style.top = (startY - gap * i) + 'px';
            c.style.opacity = (0.55 - i * 0.18);
            if (baseFilter) c.style.filter = baseFilter;
            btn.appendChild(c);
            c.animate([
                { top: (startY - gap * i) + 'px', opacity: parseFloat(c.style.opacity) },
                { top: (endY - gap * i) + 'px', opacity: 0 }
            ], { duration: 50, easing: 'linear', fill: 'forwards' });
            _bulletClones.push(c);
        }

        _bulletShootAnim = img.animate([
            { top: startY + 'px', opacity: baseOpacity },
            { top: endY + 'px', opacity: 0 }
        ], { duration: 50, easing: 'linear', fill: 'forwards' });

        // ── Phase 2: 装填滑入 (350ms, 塞贝尔变速) ──
        _bulletReloadTimer = setTimeout(function () {
            _bulletReloadTimer = null;
            // 清理拖尾克隆
            for (var k = 0; k < _bulletClones.length; k++) {
                if (_bulletClones[k].parentNode) _bulletClones[k].parentNode.removeChild(_bulletClones[k]);
            }
            _bulletClones = [];
            // 取消射出动画，复位 img 到下方
            if (_bulletShootAnim) { _bulletShootAnim.cancel(); _bulletShootAnim = null; }
            // ★ 重读 btnH：编辑框高度可能在动画期间变化了
            var curH = btn.offsetHeight;
            var curStartY = curH * startPct / 100;
            img.style.top = (curH + 16) + 'px';
            img.style.opacity = '0.25';

            _bulletReloadAnim = img.animate([
                { top: (curH + 16) + 'px', opacity: 0.25 },
                { top: curStartY + 'px', opacity: baseOpacity }
            ], {
                duration: 350,
                easing: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
                fill: 'forwards'
            });
            _bulletReloadAnim.onfinish = function () {
                //  取消动画释放 fill-mode  CSS top:60% 重新生效
                if (_bulletReloadAnim) { _bulletReloadAnim.cancel(); }
                _bulletReloadAnim = null;
                img.style.top = '';
                img.style.opacity = baseOpacity;
                img.style.transform = '';
                _bulletAnimating = false;
            };
        }, 60);
    }

    // ★ ResizeObserver：编辑框高度变化 → 子弹位置恒定在 2/5
    //   非动画时 CSS top:60% 自动处理；动画中则取消并重启动画以适配新高度
    var _lastBulletBtnH = _bulletBtn.offsetHeight;
    var _bulletResizeObs = new ResizeObserver(function () {
        var newH = _bulletBtn.offsetHeight;
        if (newH === _lastBulletBtnH) return;
        _lastBulletBtnH = newH;
        if (_bulletAnimating) {
            _cancelBulletAnimation();
            // 等 DOM 稳定后重启动画（微小延迟防连续 resize 抖动）
            _bulletResizeTimer = setTimeout(function () { _bulletResizeTimer = null; _bulletAnimate(); }, 30);
        }
        // 非动画时：CSS top:60% 自动跟随，无需 JS 干预
    });
    _bulletResizeObs.observe(_bulletBtn);
    // ★ qoast「Roam」钮唯一出口：定位机器 = 父窗口 __qqq_roamRevealPath（shell-overlay 定位引擎——
    //   命中选中+滚动 / 缺失爬升最近祖先 + qoast）；父窗口不可直达 → 同源 postMessage(roam-reveal-path) 通道。
    function _bulletRoamLocate(p) {
        try { if (parent && typeof parent.__qqq_roamRevealPath === 'function') { parent.__qqq_roamRevealPath(p); return; } } catch (_) { }
        try { parent.postMessage({ type: 'qqqide-overlay', action: 'roam-reveal-path', text: p, ctx: '', line: 0 }, '*'); } catch (_) { }
    }

    // ★ qoast「qd」钮唯一出口：直接在右侧编辑器打开子弹文本（父窗标签机；不可直达 → 同源 postMessage 通道）
    function _bulletOpenInEditor(p) {
        try { if (parent && parent.qqqTabs && typeof parent.qqqTabs.openFileInRightGroup === 'function') { parent.qqqTabs.openFileInRightGroup(p); return; } } catch (_) { }
        try { parent.postMessage({ type: 'qqq-file-open-right', path: p }, '*'); } catch (_) { }
    }

    function _bulletToast(msg, opts) {
        try { if (parent && parent.qqqideQoast) parent.qqqideQoast.show(msg, opts); } catch (_) { }
    }

    function _bulletEsc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    // 字节数展示：唯一单位 b（不换算 KB/MB），千分位逗号
    function _bulletFmtBytes(n) {
        var v = Math.floor(Number(n));
        if (!isFinite(v) || v < 0) v = 0;
        return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    var _bulletEnc = null;
    var _bulletDec = null;
    function _bulletEncoder() {
        if (!_bulletEnc && typeof TextEncoder === 'function') _bulletEnc = new TextEncoder();
        return _bulletEnc;
    }

    // ★ 内容指纹（48 位 = 两条 24 位累加器同一遍循环）——去重键，直接写进文件名：
    //   同内容恒同指纹 → 目录清单本身就是索引，不需要第二份内存/磁盘状态（刷新窗口、重启都不失效）。
    //   喂 UTF-16 码元（字符串与落盘 UTF-8 一一对应，同串必同字节），CJK 下比遍历字节更省。
    function _bulletHashNew() { return { h1: 0x811c9dc5 | 0, h2: 0x1505 }; }
    function _bulletHashFeed(st, s, from, to) {
        var h1 = st.h1, h2 = st.h2;
        for (var i = from; i < to; i++) {
            var c = s.charCodeAt(i);
            h1 = (h1 ^ c) * 16777619 | 0;
            h2 = ((h2 << 5) + h2 ^ c) | 0;
        }
        st.h1 = h1; st.h2 = h2;
    }
    function _bulletHashHex(st) {
        var a = (st.h1 >>> 8 & 0xFFFFFF).toString(16);
        var b = (st.h2 >>> 8 & 0xFFFFFF).toString(16);
        return '000000'.slice(a.length) + a + '000000'.slice(b.length) + b;
    }
    function _bulletHashStr(s) {
        var st = _bulletHashNew();
        _bulletHashFeed(st, s, 0, s.length);
        return _bulletHashHex(st);
    }

    // 硬帽 maxBytes（UTF-8 字节）：超则保留首尾各半 + 中间提示；切点对齐码点边界（不切坏多字节字符/代理对）
    // 返回 { text, bytes, hash }：bytes = 实际要落盘的 UTF-8 字节数（提示里显示同一口径），hash = 该内容的指纹
    function _bulletCapBytes(text, maxBytes) {
        var enc = _bulletEncoder();
        if (!_bulletDec && typeof TextDecoder === 'function') _bulletDec = new TextDecoder();
        if (!enc || !_bulletDec) {
            // 极端旧环境（无 TextEncoder/TextDecoder）：按最坏 3 字节/字保守截断
            var chMax = Math.floor(maxBytes / 3);
            if (text.length <= chMax) return { text: text, bytes: text.length, hash: _bulletHashStr(text) };
            var halfF = chMax >> 1;
            var tipF = _qq('ai.bulletTrunc', '\n\n... [中间已截断, 原始 {0} b] ...\n\n', { 0: _bulletFmtBytes(text.length) });
            var outF = text.slice(0, halfF) + tipF + text.slice(-halfF);
            return { text: outF, bytes: outF.length, hash: _bulletHashStr(outF) };
        }
        var u8 = enc.encode(text);
        if (u8.length <= maxBytes) return { text: text, bytes: u8.length, hash: _bulletHashStr(text) };
        var tip = _qq('ai.bulletTrunc', '\n\n... [中间已截断, 原始 {0} b] ...\n\n', { 0: _bulletFmtBytes(u8.length) });
        var tipBytes = enc.encode(tip).length;
        var room = maxBytes - tipBytes;
        if (room <= 0) return { text: tip, bytes: tipBytes, hash: _bulletHashStr(tip) };
        var headBudget = room >> 1;
        var tailBudget = room - headBudget;
        var headEnd = headBudget;
        while (headEnd > 0 && (u8[headEnd] & 0xC0) === 0x80) headEnd--;
        var tailStart = u8.length - tailBudget;
        while (tailStart < u8.length && (u8[tailStart] & 0xC0) === 0x80) tailStart++;
        var head = _bulletDec.decode(u8.subarray(0, headEnd));
        var tail = _bulletDec.decode(u8.subarray(tailStart));
        var out = head + tip + tail;
        return { text: out, bytes: headEnd + tipBytes + (u8.length - tailStart), hash: _bulletHashStr(out) };
    }

    // ★ 指纹查重：清单里找同指纹的子弹文件（清单 = 射出前与剪贴板并行取到的那份 fs.list，零额外 IPC）
    function _bulletFindByHash(entries, hash) {
        if (!Array.isArray(entries) || !hash) return '';
        var needle = '_' + hash + '_';
        for (var i = 0; i < entries.length; i++) {
            var ent = entries[i];
            if (!ent || ent.isDir) continue;
            var name = String(ent.name || '');
            if (name.indexOf(needle) === -1) continue;
            if (!/^bullet_.+\.txt$/i.test(name)) continue;
            return name;
        }
        return '';
    }

    // ★ 目录 20MB FIFO 轮转：fs.list 已带回 size/mtimeMs（旧实现逐文件 stat IPC + 读错字段 mtime → 慢且乱序）
    //   skipName = 本次刚写的文件（清单可能含/不含它，统一跳过并按 newBytes 记一次，防止双算或误删新文件）
    function _bulletRotate(entries, bulletDir, newBytes, skipName) {
        var BULLET_CAP = 20 * 1024 * 1024;
        var files = [];
        var totalSize = 0;
        for (var i = 0; i < entries.length; i++) {
            var ent = entries[i];
            if (!ent || ent.isDir) continue;
            var name = String(ent.name || '');
            if (name === skipName) continue;
            if (!/^bullet_.*\.txt$/i.test(name)) continue;
            var sz = ent.size || 0;
            files.push({ path: bulletDir + '/' + name, size: sz, mtime: ent.mtimeMs || 0 });
            totalSize += sz;
        }
        if (totalSize + newBytes <= BULLET_CAP) return;
        files.sort(function (a, b) { return a.mtime - b.mtime; });
        var bridge = _getBridge();
        if (!bridge || !bridge.fs || !bridge.fs.remove) return;
        var removes = [];
        while (files.length > 0 && totalSize + newBytes > BULLET_CAP) {
            var oldest = files.shift();
            totalSize -= oldest.size;
            removes.push(bridge.fs.remove(oldest.path).catch(function (e) {
                try { console.warn('[bullet] rotate remove failed:', e && e.message); } catch (_) { }
            }));
        }
        if (removes.length) Promise.all(removes).catch(function () { /* 单个 remove 已各自告警 */ });
    }

    // ★ 防抖 + 在途锁：按一下只射一颗（连点/双击不会写两次、不会把同一路径插两遍）
    //   时钟用单调 performance.now()（系统时间回拨不会把按钮锁死）
    var _bulletInFlight = false;
    var _bulletLastFire = -1e9;
    function _bulletClock() {
        try { return performance.now(); } catch (_) { return Date.now(); }
    }

    _bulletBtn.onclick = async function () {
        var nowTs = _bulletClock();
        var dt = nowTs - _bulletLastFire;
        if (_bulletInFlight || (dt >= 0 && dt < 350)) return;
        _bulletLastFire = nowTs;
        _bulletInFlight = true;
        try {
            if (!_hasMainProject() && !(await _ensureMainProject())) return;
            var bridge = _getBridge();
            if (!bridge) return;

            var root = '';
            try { if (typeof questStore !== 'undefined' && questStore.getProjectRoot) root = questStore.getProjectRoot(); } catch (_) { }
            if (!root && typeof _workspaceRoot !== 'undefined') root = _workspaceRoot;
            if (!root) return;
            root = root.replace(/\\/g, '/').replace(/\/$/, '');
            var bulletDir = root + '/_qqq/bullet';

            // 读剪贴板 ∥ 目录清单（轮转后台做，不占主链路）
            var clipP;
            try {
                clipP = (bridge.clipboard && bridge.clipboard.readText) ? bridge.clipboard.readText() : navigator.clipboard.readText();
            } catch (e) { clipP = Promise.reject(e); }
            // ★ 失败返回 null（区别于「空目录」的 []）：拿不到清单就不去重，绝不错杀一次正常射出
            var listP = (bridge.fs && bridge.fs.list)
                ? Promise.resolve().then(function () { return bridge.fs.list(bulletDir); }).catch(function () { return null; })
                : null;

            var clipText = '';
            try {
                clipText = await clipP;
            } catch (e) {
                _bulletToast(_qq('ai.bullet.clipFail', '无法读取剪贴板，请授予权限后重试'), { type: 'warning', duration: 4000 });
                return;
            }
            if (!clipText || !/\S/.test(clipText)) {
                _bulletToast(_qq('ai.bullet.clipEmpty', '剪贴板为空，请先复制内容'), { type: 'info', duration: 3000 });
                return;
            }

            // 硬帽 3MB（UTF-8 字节），超则首尾各半 + 中间提示
            var cap = _bulletCapBytes(clipText, 3 * 1024 * 1024);
            clipText = cap.text;
            var byteLen = cap.bytes;
            var hash = cap.hash;

            // ★ 同一内容绝不出第二个文件：指纹已内嵌文件名 → 清单里命中即复用那份（不写盘、不轮转）
            var entries = null;
            if (listP) { try { entries = await listP; } catch (_) { entries = null; } }
            var existName = _bulletFindByHash(entries, hash);
            var filename, filePath;
            if (existName) {
                filename = existName;
                filePath = bulletDir + '/' + filename;
            } else {
                // 文件名：本地时间戳 + 内容指纹 + quest + floor（指纹已保证同秒不同内容不撞名，毫秒后缀多余，删）
                var now = new Date();
                var _p2 = function (n) { return n < 10 ? '0' + n : '' + n; };
                var ts = now.getFullYear() + _p2(now.getMonth() + 1) + _p2(now.getDate())
                    + '_' + _p2(now.getHours()) + _p2(now.getMinutes()) + _p2(now.getSeconds());
                var qid = (typeof questActiveId !== 'undefined' && questActiveId) ? questActiveId : 'draft';
                qid = String(qid).replace(/[^A-Za-z0-9._-]/g, '_');
                var floorNum = 0;
                try { if (typeof _activeAgent !== 'undefined' && _activeAgent && _activeAgent._currentFloorNum) floorNum = _activeAgent._currentFloorNum; } catch (_) { }
                filename = 'bullet_' + ts + '_' + hash + '_' + qid + '_f' + floorNum + '.txt';
                filePath = bulletDir + '/' + filename;
                await bridge.fs.write(filePath, clipText);   // 原子写（bridge.fs.write 自带 mkdir）
            }

            // 注入编辑框 → 音效 + 动画
            if (typeof insertChipAtCursor === 'function') insertChipAtCursor(filePath, false);
            _bulletPlaySound();
            _bulletAnimate();

            // Qoast：字节数（红色加粗数字 + 唯一单位 b）+ Roam / qd 两钮；复用绝不冒充「新写」
            var sizeHtml = '<span class="qqoast-bytes">' + _bulletFmtBytes(byteLen) + '</span> b';
            var msg = existName
                ? _qq('ai.bullet.reuse', '同一内容，复用已有子弹 {0} → {1}', { 0: sizeHtml, 1: _bulletEsc(filename) })
                : _qq('ai.bullet.fired', '子弹已射出 {0} → {1}', { 0: sizeHtml, 1: _bulletEsc(filename) });
            _bulletToast(msg, {
                type: 'success', duration: 6000, html: true,
                actions: [
                    { label: _qq('ai.bullet.roam', 'Roam'), onClick: function () { _bulletRoamLocate(filePath); } },
                    { label: 'qd', primary: true, onClick: function () { _bulletOpenInEditor(filePath); } }
                ]
            });

            // 目录 20MB FIFO 轮转：只有新写才需要（复用不增体积）；清单已在手，remove 全异步不阻塞上屏
            if (!existName && entries) {
                try { _bulletRotate(entries, bulletDir, byteLen, filename); } catch (e) {
                    try { console.warn('[bullet] rotate failed:', e && e.message); } catch (_) { }
                }
            }
        } catch (err) {
            _bulletToast(_qq('ai.bullet.writeFail', '子弹写入失败: {0}', { 0: (err && err.message) || err }), { type: 'error', duration: 5000 });
        } finally {
            _bulletInFlight = false;
        }
    };
})();

// ═══ 暴露给 card-pool.js 跨模块访问 ═══
window._initA1Block = _initA1Block;
window._initClockBlock = _initClockBlock;
window.renderMarkdown = renderMarkdown;
window.getUserDisplayContent = getUserDisplayContent;
window._countRooms = _countRooms;
window._updateA1Row1 = _updateA1Row1;
window.drawPie = drawPie;
window._showPieTooltip = _showPieTooltip;
window._hidePieTooltip = _hidePieTooltip;
window._restoreGuideBlocksToContentWrap = _restoreGuideBlocksToContentWrap;

// ═══ 关闭刷盘：beforeunload 同步尽力保存，不拦截关闭（2026-08-08 F13 定案）═══
//   ★ 拦截-重试收敛已废除：三面板 beforeunload 全拦截 + hidden iframe（visibilityState=hidden）
//     的 setTimeout 被 Chromium 节流到 ~1/min → _finish 的 2s 超时兜底失效 → 收敛死锁：
//     回车后窗口 60s 才关/看起来永不关（F11 实测症状），60s 后自动关被误认为闪退。
//   ★ 现改为：不 preventDefault（窗口确认后立即关闭），保存走 fire-and-forget IPC ——
//     请求一旦到达主进程，渲染进程销毁不影响主进程完成写盘；all.json 另有 auto-save
//     500ms 持续刷盘（最后一笔最多丢 500ms 流式预览，重启自磁盘恢复，零损坏）。
//     其余面板 beforeunload 同步刷盘照常（only-store/ai-viewport/panel-quest/panel-clock）。
//   ★ F7/F10 的 _buBlocked/_buSaveDone/_finish/closeConfirmed 重试闭环整体删除。
window.addEventListener('beforeunload', function () {
    // 用户点击「重置窗口」→ 旁路标签，不拦截
    // ★ iframe 内 window !== parent.window，必须也查 parent
    var _rl = window.__qqq_reloading;
    try { if (!_rl && window.parent && window.parent !== window) _rl = window.parent.__qqq_reloading; } catch (_) {}
    try { if (!_rl && window.top && window.top !== window) _rl = window.top.__qqq_reloading; } catch (_) {}
    if (_rl) return;
    var _ag = (typeof _activeAgent !== 'undefined') ? _activeAgent : null;
    var _qid = (typeof questActiveId !== 'undefined') ? questActiveId : null;
    if (!_ag || !_qid) return;
    // 尽力保存：fire-and-forget，不拦截关闭
    if (typeof _saveAgentQuestData === 'function') {
        try { _saveAgentQuestData(_qid, _ag, _ag._currentFloorNum || 0).catch(function () { }); } catch (_) { }
    }
});
