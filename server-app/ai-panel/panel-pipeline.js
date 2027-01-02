// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

'use strict';
// ═══ 天罗地网渲染层埋点（2026-08-08 F14）═══
// 崩溃/强杀前最后动作 → 主进程 crash-net（fire-and-forget，零业务影响）
(function () {
    var _last = {};
    function _bridge() {
        try {
            var b = window.qqqideBridge;
            if (!b && window.parent) b = window.parent.qqqideBridge;
            return b;
        } catch (_) { return null; }
    }
    function _log(evt) {
        try {
            var b = _bridge();
            if (b && b.crashNet && b.crashNet.log) b.crashNet.log(evt);
        } catch (_) { }
    }
    window.__crashNet = {
        log: _log,
        throttled: function (key, ms, evt) {
            var now = Date.now();
            if (_last[key] && now - _last[key] < (ms || 2000)) return;
            _last[key] = now;
            _log(evt);
        }
    };
    // 渲染层未捕获异常/拒绝 → 立即上报（渲染进程崩溃前最后一行错误）
    window.addEventListener('error', function (e) {
        try {
            _log({ kind: 'render-error', msg: String(e.message || '').slice(0, 300), src: ((e.filename || '').split('/').pop() || '') + ':' + (e.lineno || 0) });
        } catch (_) { }
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
        try {
            var r = e && e.reason;
            _log({ kind: 'render-reject', msg: String((r && (r.message || r)) || r).slice(0, 300) });
        } catch (_) { }
    });
})();

// ═══ panel-pipeline.js ═══
// sendMessage 管线：接受显式 content，零 $input 访问，零 saveQuestUIState 调用
// SendIntent 替代 skipFloorCreation boolean 分叉
// ★ per-quest 串行执行器（2026-08-11 大动脉重构，替代锁表——q182 三层楼 / q184 f1+f3 双发 /
//   f28 编号蒸发 同一根因第三次发作后定案）:
//   旧锁表（__qqq_sendBusyMap + acquire/release/migrate + 看门狗）是「运行时拦截」模型——
//   每条路径必须正确 acquire/release，漏一个窗口就并发（q184 实锤：questActiveId 赋值与
//   migrate 之间跨 await setActiveId 的窗口，Enter 双发）。补丁每次堵一个窗口，
//   测试全绿仍被新窗口穿透——锁模型数学上无法穷尽。
//   新模型 = 「结构串行」：每 quest 的 agent 持有独立 Promise 链（agent._sendChain），
//   所有发送意图经 _enqueueSend 追加到链尾 —— JS 单线程下链追加原子，同 quest
//   结构上不可能并发（零锁窗口）；不同 quest 完全并行（每 quest 独立 agent/SSE）→
//   左中右三通开工 + N 任务并存核心传统保留。
//   草稿晋升窗口（_draft_p{panel} → 真 questId）由面板级 promoting 标志覆盖：
//   _markPromoting 同步置位（create 之前）→ _setPromotingTarget 锁定目标 → migrate 后清除。
//   删除：锁表五函数 + 发送状态看门狗（链 finally 复位 _chainBusy，结构上无泄漏，无需清锁）。
function _sendLockKey(questId) {
    return questId || ('_draft_p' + (typeof _panelId !== 'undefined' ? _panelId : 1));
}
// ★ 发送活跃检查（用户交互入口用：Enter / 发送按钮）
//   同 quest 任何面板链在执行 → 活跃；本面板草稿晋升窗口 → 活跃（防 questActiveId
//   已变但链未迁移的窗口双发）。返回 true → 拒绝本次发送（内容保留编辑框，零丢失）。
function _sendActive(questId) {
    try {
        if (!parent) return false;
        var _pool = parent.__qqq_agentPool;
        if (_pool) {
            var _ag = _pool[_sendLockKey(questId)];
            if (_ag && _ag._chainBusy) return true;
        }
        var _pi = parent.__qqq_panelPromoting && parent.__qqq_panelPromoting[typeof _panelId !== 'undefined' ? _panelId : 1];
        if (_pi) {
            // true = create 未返回（目标未知，面板级拦截）；string = 目标 quest，仅拦同 quest
            if (_pi === true || _pi === questId) return true;
        }
        return false;
    } catch (_) { return false; }
}



// ═══ Stop 收尾兜底（停止超时强杀）═══
//   背景：用户点停止后，send() 可能卡在不可中断的等待（工具子进程未返回等）→ 自然收尾
//   迟到数分钟，UI 停在 'Stop...'。兜底：10s 未收尾 → 强制结算（与 _capAbort 同款踹锁，
//   但按"用户主动停"语义：无 fatal / 无红框 / 无 qoast）。自然收尾到达时计时解除。
var STOP_HEAL_MS = 10000;
function _armStopHeal(_ag) {
    if (!_ag || _ag._stopHealTimer) return;
    _ag._stopHealTimer = setTimeout(function () {
        _ag._stopHealTimer = null;
        _stopHealFire(_ag);
    }, STOP_HEAL_MS);
}
function _stopHealFire(_ag) {
    if (!_ag || _ag._stopState !== 'stopping') return;   // 自然收尾已完成 → 零动作
    var _hqid = _ag._questId || '';
    _ag._sendTerminated = true;                           // 迟到的 loop 无条件终止（while/守卫双查）
    // ★ 强制结算 = 这次发送被作废（q598 f40 实锤）：
    //   ① 世代 +1 → 迟到的那次发送哪怕稍后从 await 里醒过来，凭 gen 不匹配不再碰任何状态
    //   ② 流式旗必须同批落 false —— 旧实现只 setStreaming(false)（那只是刷按钮），_streaming 仍挂 true →
    //      该任务永久「state=idle 而 _streaming=true」→ 之后每次发送被 _executeSend 的流式闸门静默吞掉
    //      = 用户看到的「发消息没有任何反应」。
    _ag._sendGen = (_ag._sendGen || 0) + 1;
    _ag._streaming = false;
    try { if (_ag._stopCtrl) _ag._stopCtrl.abort(); } catch (_) { }
    // ★ 兜底树杀：停不下来恰因工具子进程未返回——按标签秒杀（正常路径 stopStream 已杀过）
    try { if (typeof _killAgentLiveSpawns === 'function') _killAgentLiveSpawns(_ag); } catch (_) { }
    try { _ag.setStopState('idle'); } catch (_) { }
    _ag._stopCtrl = null;
    try {                                                 // 踹锁（同 _capAbort）：send 永不返回 → 链 .then 永不触发
        var _hPool = parent && parent.__qqq_agentPool;
        if (_hPool) {
            var _hKey = _sendLockKey(_hqid);
            var _hAg = _hPool[_hKey];
            if (_hAg) { _hAg._chainBusy = false; _hAg._sendChain = Promise.resolve(); }
        }
    } catch (_) { }
    // 尘埃落定音效由 stopFloorTimer 内部单触发（_playFloorEndSfx + _floorEndSfxDone 单响守卫）
    try { if (typeof stopFloorTimer === 'function') stopFloorTimer(_ag._floorTiming || { networkMs: 0, aiMs: 0, otherMs: 0 }, _ag); } catch (_) { }
    try { if (_hqid && typeof _unregisterBuilding === 'function') _unregisterBuilding(_hqid); } catch (_) { }
    try { if (typeof _stopAllTxtStream === 'function') _stopAllTxtStream(_ag); } catch (_) { }
    try { if (_hqid && typeof _saveAgentQuestData === 'function') _saveAgentQuestData(_hqid, _ag, _ag._currentFloorNum).catch(function () { }); } catch (_) { }
    try { if (typeof setStreaming === 'function') setStreaming(false, _ag); } catch (_) { }
    // ★ 强制结算 = 本任务的链再也跑不到 finally → 排水锁由本次强制收尾释放（否则该 quest 队列永久停摆）
    try { _ag._queueBusy = false; } catch (_) { }
    try {                                                 // 队列 = 用户财产：排水接续（与 finally 同规——恒读本任务 agent 自身队列字段，后台完成任务同接续）
        if (_ag && _ag._queue && _ag._queue.length > 0 && !_ag._queuePaused && _ag._stopState !== 'fatal') {
            if (typeof _triggerQueueSend === 'function') _triggerQueueSend(_hqid, _ag);
        }
    } catch (_) { }
    try { if (typeof _ag._writeFileLog === 'function') _ag._writeFileLog('⚑ STOP-HEAL fired floor=' + (_ag._currentFloorNum || '?') + ' — stop unwind exceeded ' + Math.round(STOP_HEAL_MS / 1000) + 's, forced settle; conv=' + ((_ag.conversation && _ag.conversation.length) || 0) + ' house=' + (_ag._houseIndex || '?') + ' toolExec=' + !!_ag._toolExecActive + ' liveSpawns=' + (function () { try { return Object.keys(_ag._liveSpawnTags || {}).length; } catch (_) { return -1; } })() + ' gwErr=' + (_ag._lastGatewayError || 0) + ' exit=' + (_ag._exitReason || 'none')); } catch (_) { }
}


// ★ 串行执行器：意图追加到 quest 链尾。同 quest 排队执行（排队信封语义，永不丢消息），
//   不同 quest 完全并行。链尾 .then 复位 _chainBusy（含异常路径，结构上无泄漏）。
function _enqueueSend(questId, intent) {
    var _k = _sendLockKey(questId);
    var _pool = parent && parent.__qqq_agentPool;
    if (!_pool) { if (!parent) return Promise.resolve(null); _pool = parent.__qqq_agentPool = {}; }
    var _ag = _pool[_k];

    // ★ 池条目缺失 / 不是 agent 本体（卡池驱逐后遗留的占位对象）→ 先用本面板真身补回：
    //   链与锁本就挂在 agent 身上；占位对象占住池键时，_executeSend 会拿它当目标（没有 setStopState）
    //   → 抛错被下面的 .catch 吞掉 = 气泡上了屏却静默发不出（左面板 q242 实锤）。
    //   补不回（后台 quest / 草稿）才留占位。
    if (!_ag || typeof _ag.setStopState !== 'function') {
        var _selfAg = null;
        try { if (typeof _activeAgent !== 'undefined' && _activeAgent && typeof _activeAgent.setStopState === 'function' && _activeAgent._questId === questId) _selfAg = _activeAgent; } catch (_) { }
        if (_selfAg) {
            if (_ag && _ag._sendChain && !_selfAg._sendChain) _selfAg._sendChain = _ag._sendChain;
            if (_ag && _ag._chainBusy) _selfAg._chainBusy = true;
            _ag = _pool[_k] = _selfAg;
        } else if (!_ag) {
            _ag = _pool[_k] = { _chainBusy: false, _sendChain: null };
        }
    }

    var _run = function () {
        _ag._chainBusy = true;
        return _executeSend(intent).catch(function (err) {
            // ★ 静默失败 = 事故：发送管线抛错必须留痕 + 上屏（旧实现只 console.warn，
            //   渲染层控制台没人看 → 气泡在、楼不建、按钮恒 Send、能无限重发）。
            console.warn('[pipeline] send failed:', err && err.message);
            try { if (_ag && typeof _ag._writeFileLog === 'function') _ag._writeFileLog('✗ SEND-THROW q=' + questId + ' — ' + ((err && (err.stack || err.message)) || err)); } catch (_) { }
            try {
                if (parent && parent.qqqideQoast) parent.qqqideQoast.show((typeof _qq === 'function') ? _qq('ai.pipeline.sendThrow', '发送失败：{0}', { 0: ((err && err.message) || err) }) : ('发送失败：' + ((err && err.message) || err)), { type: 'error', duration: 6000 });
            } catch (_) { }
        }).then(function (result) {
            // ★ 定时发送兵底：跑完了却从未开建楼层（被任何一道闸门拦下 / 楼层分配失败）
            //   → 原路退回定时条（blocking + 5s 重试），绝不静默忾失。唯一兵底点，
            //   不靠在 _executeSend 里给每个 return 逐个打补丁（漏一个就是一条消息蒸发）。
            if (intent.fromSchedule && !intent._schedStarted && !intent._schedBailed) {
                // 码用 'other' 而不是 'busy'：这里已经不知道具体卡在哪道闸门，谎称「上一楼层还在建」
                // 会把人指向一个根本不存在的正在建楼（q503 事故里就是这么误导的）。
                try { if (typeof _schedOnBlocked === 'function') _schedOnBlocked(intent.schedSid, 'other'); } catch (_) { }
            }
            // ★ 链对象可能已迁移（草稿晋升 _sendChainMigrate）→ 复位当前持有链的对象，
            //   否则新键 _chainBusy 永久 true（发送永久显示忙碌）。闭包 _ag 是旧对象，
            //   必须按链引用遍历归属（池内 quest 数十个，发送完成时一次 O(n) 零压力）。
            var _poolC = parent && parent.__qqq_agentPool;
            if (_poolC) {
                for (var _kc in _poolC) {
                    var _ac = _poolC[_kc];
                    if (_ac && (_ac._sendChain === _ag._sendChain || _ac === _ag)) _ac._chainBusy = false;
                }
            }
            _ag._chainBusy = false;
            return result;
        });
    };
    if (!_ag._sendChain) _ag._sendChain = Promise.resolve();
    _ag._sendChain = _ag._sendChain.then(_run, _run);
    return _ag._sendChain;
}
// ═══ 链锁守望（_chainBusy 是第三个「楼在跑吗」的答案）═══
//   它本来不该独立存在（状态字节已经回答了同一个问题），但链是 quest 级并发器，留着它当排队凭证。
//   风险形态：send() 永不返回时链尾 .then 永不执行 → _chainBusy 永久 true → 闸门恒 'busy'
//   → 用户发不出任何消息；而主兜底 _capAbort 是在 setStopState('sending') 之后才武装的，
//   如果挂死在开楼前的准备阶段（图片落盘 / 草稿刷盘等 await），它会一道都不在场——
//   此刻真身是 idle（没楼可停）而链忙恒真（发不出）= 只能重启窗口。
//   本守望只盯这一种几何：真身早已 idle/done、无队列锁，`_chainBusy` 却连续 60s 挂着 →
//   复位并留痕（只放开发送闸门，不并发执行：后续消息恒排在同一条链尾，永不多开一栋楼）。
var CHAIN_STALE_MS = 60000;
function _chainWatchdog() {
    try {
        var _pool = parent && parent.__qqq_agentPool;
        if (!_pool) return;
        var _now = Date.now();
        for (var _k in _pool) {
            var _ag = _pool[_k];
            if (!_ag) continue;
            // 两个锁任一在场就计时（半途卡死只会卡一个，另一个跟着变成永久阻塞）
            if (!_ag._chainBusy && !_ag._queueBusy) { if (_ag._chainBusySince) _ag._chainBusySince = 0; continue; }
            // 真身在跑 → 两个锁都合理（楼层可以跑几十分钟）
            if (_ag._stopState === 'sending' || _ag._stopState === 'stopping') {
                _ag._chainBusySince = 0;
                continue;
            }
            if (!_ag._chainBusySince) { _ag._chainBusySince = _now; continue; }
            if (_now - _ag._chainBusySince < CHAIN_STALE_MS) continue;
            var _rel = 'chainBusy=' + !!_ag._chainBusy + ' queueBusy=' + !!_ag._queueBusy;
            _ag._chainBusy = false;
            _ag._chainBusySince = 0;
            _ag._queueBusy = false;
            try {
                if (typeof _ag._writeFileLog === 'function') {
                    _ag._writeFileLog('⚑ CHAIN-STALE released key=' + _k + ' state=' + _ag._stopState +
                        ' floor=' + (_ag._currentFloorNum || '?') + ' ' + _rel +
                        ' — 锁在而楼层不在超过 ' + Math.round(CHAIN_STALE_MS / 1000) + 's');
                }
            } catch (_) { }
        }
    } catch (_) { }
}

// ★ 草稿晋升链迁移（_draft_pN → 新 questId）：对象整体搬移到新键（同步零窗口）。
//   链执行器闭包捕获的 _ag 就是该对象 → 复位 _chainBusy 自然生效（旧版复制链引用到新对象
//   会断复位链：migrate 置旧 _sendChain=null 后复位遍历读不到 → 新键永久忙碌）；
//   晋升代码 _getOrCreateAgent(newId) 复用同键对象 → 迁移对象即 quest agent 本体。
function _sendChainMigrate(oldQuestId, newQuestId) {
    try {
        if (!parent || !parent.__qqq_agentPool) return;
        var _ok = _sendLockKey(oldQuestId);
        var _nk = _sendLockKey(newQuestId);
        if (_ok === _nk) return;
        var _old = parent.__qqq_agentPool[_ok];
        if (!_old) return;
        if (_old._sendChain || _old._chainBusy) {
            if (!parent.__qqq_agentPool[_nk]) {
                parent.__qqq_agentPool[_nk] = _old;
            } else {
                // 新键已有对象（理论极少）→ 合并链与标志
                var _new = parent.__qqq_agentPool[_nk];
                _new._chainBusy = _new._chainBusy || _old._chainBusy;
                if (_old._sendChain) _new._sendChain = _old._sendChain;
            }
        }
        delete parent.__qqq_agentPool[_ok];
    } catch (_) { }
}
// ★ 面板级草稿晋升标志（覆盖 create → migrate 窗口，防双发；migrate 后立即清除）
function _markPromoting() {
    try {
        if (!parent) return;
        if (!parent.__qqq_panelPromoting) parent.__qqq_panelPromoting = {};
        parent.__qqq_panelPromoting[typeof _panelId !== 'undefined' ? _panelId : 1] = true;
    } catch (_) { }
}
function _setPromotingTarget(questId) {
    try {
        if (parent && parent.__qqq_panelPromoting) {
            parent.__qqq_panelPromoting[typeof _panelId !== 'undefined' ? _panelId : 1] = questId;
        }
    } catch (_) { }
}
function _clearPromoting() {
    try {
        if (parent && parent.__qqq_panelPromoting) {
            delete parent.__qqq_panelPromoting[typeof _panelId !== 'undefined' ? _panelId : 1];
        }
    } catch (_) { }
}



// ── SendIntent 工厂 ──
// type: 'normal' | 'recovery' | 'compress'
//   normal: 正常发送，创建新楼层
//   recovery: 恢复发送，封顶旧楼层后创建新楼层
//   compress: facts 提取楼层（_compressFloor=true，不进饼干，tier 4，f3 标签）
function _buildSendIntent(questId, content, opts) {
    opts = opts || {};
    return {
        questId: questId,
        content: content,
        images: opts.images || null,
        // ★ 2026-10-01：冻结气泡/图行引用随 intent 随身（旧全局槽在多 quest 并行链下会被后一次
        //   冻结覆盖 → 本条预建气泡变孤儿 + 重复新建；随身引用天然归属本意图，零串号）
        bubbleEl: opts.bubbleEl || null,
        bubbleImgRow: opts.bubbleImgRow || null,
        tierIndex: opts.tierIndex != null ? opts.tierIndex : selectedTier,
        type: opts.type || 'normal',
        isRecovery: opts.isRecovery || false,
        compressFloor: opts.compressFloor || false,
        noTools: opts.noTools || false,
        backpackEstK: opts.backpackEstK || 0,  // ★ compress 楼层：操作开局背包重量（点击时已捕获）
        forceFloorNum: opts.forceFloorNum || 0,  // ★ 0-house 同层重试：跳过 nextFloorNum，复用旧楼层
        fromQueue: opts.fromQueue || false,  // ★ 队列直通（2026-08-20）：发送不清空编辑框/图片条
        // ★ 系统代写的一行说明（客户端代执行的结论等）：进会话给模型看，不出气泡、不算用户原话
        sysNote: opts.sysNote || ''
    };
}
// ═══ 用户气泡图片行（唯一渲染机；2026-09-30 提取自 _executeSend）═══
// 两位调用方：① 发送入口「按下即冻结」（panel-input.js，气泡+图行即时回显）
//             ② _executeSend 兜底（队列直通/恢复楼等无预建气泡的路径）。
// badge 点击惰性解析归属（楼层号 dataset.fn / quest dataset.qid 由 _executeSend 楼层落定后回填）
// ——按下时草稿 id/楼层号未定，闭包绝不捕获快照。
function _renderBubbleImgRow(userMsgEl, imgs) {
    if (!userMsgEl || !imgs || imgs.length === 0) return null;
    var imgRow = document.createElement('div');
    imgRow.style.cssText = 'margin-top:6px;';
    imgs.forEach(function (img) {
        var wrap = document.createElement('span');
        wrap.className = 'msg-img-wrap';
        var imgEl = document.createElement('img');
        imgEl.src = img.dataUrl;
        imgEl.dataset.base64 = img.base64;
        wrap.appendChild(imgEl);
        var badge = document.createElement('span');
        badge.className = 'msg-img-badge';
        badge.textContent = '#' + img.id;
        badge.onclick = function () {
            // ★ 发送时图片已写盘楼层目录（img_N.png）→ 动态解析本地路径传给 overlay
            //   （dataUrl 缩略图场景文件/路径按钮依赖；解析失败回退纯 dataUrl）
            // ★ 惰性解析（2026-09-30）：questId/楼层号从行 dataset 读（_executeSend 落定后回填），
            //   兜底读当前活跃 agent——旧实现点击时读「当前楼层」会把旧楼层图片解析到新楼层目录。
            var _ag = (typeof _activeAgent !== 'undefined') ? _activeAgent : null;
            var _qid = (imgRow.dataset && imgRow.dataset.qid) || ((typeof questActiveId !== 'undefined') ? questActiveId : '');
            var _fLv = parseInt((imgRow.dataset && imgRow.dataset.fn) || '', 10) || (_ag ? (_ag._currentFloorNum || (_ag._ctx && _ag._ctx.totalFloors) || 0) : 0);
            var _nav = (typeof window._aiImgNav === 'function') ? window._aiImgNav(imgEl) : null;   // 翻页上下文（会话图片顺序）
            if (img.fileName && window.questStore && typeof window.questStore.resolveFloorDir === 'function') {
                window.questStore.resolveFloorDir(_qid, _fLv).then(function (_fDir) {
                    openLightbox(img.dataUrl, img.base64, _fDir ? _fDir + img.fileName : null, _nav);
                }).catch(function () { openLightbox(img.dataUrl, img.base64, null, _nav); });
            } else {
                openLightbox(img.dataUrl, img.base64, null, _nav);
            }
        };
        wrap.appendChild(badge);
        imgRow.appendChild(wrap);
    });
    userMsgEl.appendChild(imgRow);
    return imgRow;
}

// ═══ 图片回条（2026-09-30「按下即冻结」配套）═══
// 发送被拒/失败（楼层未建成）时，把手动发送冻结的图片放回编辑条——图仍有重发途径。
// 编号规则：编辑条空 → 原样恢复原编号（气泡/恢复文本里的 [img:N] 令牌直接可用）；
// 非空 → 接续当前最大编号追加（不与既有图冲突，与 addImage 的 length+1 编号自然衔接）。
// 满槽（MAX_IMAGES）→ 放弃多余（图仍在气泡可见）。返回 true = 确实回滚。
function _restoreImagesToStrip(imgs) {
    try {
        if (!imgs || imgs.length === 0) return false;
        if (typeof pendingImages === 'undefined' || typeof MAX_IMAGES === 'undefined') return false;
        var _space = MAX_IMAGES - pendingImages.length;
        if (_space <= 0) return false;
        var _stripEmpty = pendingImages.length === 0;
        var _maxId = 0;
        for (var i = 0; i < pendingImages.length; i++) {
            if (pendingImages[i].id > _maxId) _maxId = pendingImages[i].id;
        }
        var _n = Math.min(imgs.length, _space);
        for (var j = 0; j < _n; j++) {
            var _img = imgs[j];
            pendingImages.push({
                id: _stripEmpty ? _img.id : (++_maxId),
                base64: _img.base64,
                dataUrl: _img.dataUrl,
                fileName: _img.fileName || ''
            });
        }
        if (typeof renderImageStrip === 'function') renderImageStrip();
        if (typeof _scheduleDraftSave === 'function') _scheduleDraftSave(true);
        return true;
    } catch (_) { return false; }
}

// ── 执行管线 ──
// 从 sendMessage 提取核心逻辑，接收 intent 而非读全局
async function _executeSend(intent) {
    var questId = intent.questId;
    var content = intent.content;
    var images = intent.images;
    var tierIndex = intent.tierIndex;
    var sendType = intent.type;
    var isRecovery = intent.isRecovery;
    var forceFloorNum = intent.forceFloorNum || 0;  // ★ 0-house 同层重试：复用旧楼层号

    // ★ 链串行已保证同 quest 单流（_enqueueSend），此处无需锁
    // ★ 捕获链键基线：草稿晋升后迁移到新键（_sendChainMigrate）
    var _lockQid = questId;

    // ═══ 定时发送预闸门（第三发送通道；唯一插入点）═══
    //   intent.fromSchedule 由 panel-sched 构造。到点时先问一遍与服务端无关的本地条件
    //   （登录/激活/主文件夹/归属/fatal）——不满足就**原路退回定时条**（blocking + 5s 重试），
    //   绝不在这条链里静默丢掉（丢一条“确定会发出”的消息 = 事故）。
    //   闸门本体只有一份：panel-input._sendGateCode（交互发送与定时发送同源）。
    if (intent.fromSchedule) {
        var _sgCode = '';
        try { _sgCode = (typeof _sdGateCode === 'function') ? (_sdGateCode(questId) || '') : ''; } catch (_) { _sgCode = ''; }
        if (_sgCode) {
            intent._schedBailed = true;   // 已带具体原因退回 → 链尾兵底不再拿 'busy' 覆盖它
            try { if (typeof _schedOnBlocked === 'function') _schedOnBlocked(intent.schedSid, _sgCode); } catch (_) { }
            return;
        }
        // ★ 开建前复核（2026-12-11）：意图可以长时间排在链上（前面有长楼 / 还排着队列消息），
        //   这段时间里用户可能点了 ×、点了「现在发」（= 新一次开火）、或删了任务。
        //   没这道复核，旧意图会照常开楼 —— 卡面写着「已取消 / 已错过、等你决定」，楼却建出来了。
        //   判据 = 盘上那条的 tok 是否就是本次开火的 tok（一条意图只有一次生命）。
        var _preCode = '';
        try { _preCode = (typeof window._sdBeforeStart === 'function') ? (await window._sdBeforeStart(intent) || '') : ''; } catch (_) { _preCode = ''; }
        if (_preCode === 'inert') { intent._schedBailed = true; return; }   // 已作废：静默退场（盘上已经没有它了）
        if (_preCode) {                                                      // other / quest-missing → 原路退回定时条
            intent._schedBailed = true;
            try { if (typeof _schedOnBlocked === 'function') _schedOnBlocked(intent.schedSid, _preCode); } catch (_) { }
            return;
        }
    }

    // ═══ 目标任务 agent 解析：任务全程只认局部指针 _tgt ═══
    //   ★ 铁律：面板指针 _activeAgent 只表示「面板正在显示的任务」（唯一由 switchQuest /
    //   草稿晋升 / _unloadQuest 改写），链任务执行期绝不改写它；任务自身 agent 一律经此解析。
    //   目标 quest 可能不是面板当前显示的 quest（队列排水 / 恢复楼 / only facts 压缩楼）——
    //   旧实现把 _activeAgent 劫持成本任务 agent 来让下游代码「看到」正确对象，副作用是：
    //   后台楼运行期间面板级 _sending / streaming / _queue / 发送闸门 / 队列渲染 / 错误框归属
    //   全部指向后台任务（前台 Enter 被静默拒绝、队列条画别的任务、报错画到前台任务头上）。
    //   现在面板级状态各自由 questActiveId 直取真身（panel-state._panelAgent），任务级状态由 _tgt
    //   直取——两条线彻底解耦，劫持整体废除（无需劫持 → 也无需事后复位）。
    var _tgt = null;
    try {
        var _poolTgt = window.parent && window.parent.__qqq_agentPool;
        // ★ 只认 agent 本体（有 setStopState）：池里的占位对象（卡池驱逐后 _enqueueSend 重建的那只）
        //   不是目标 —— 拿它当 _tgt，下面 _tgt.setStopState 会抛 TypeError（被 _enqueueSend 吞掉）= 静默发不出。
        if (_poolTgt && _poolTgt[questId] && typeof _poolTgt[questId].setStopState === 'function') _tgt = _poolTgt[questId];
    } catch (_) { }
    if (!_tgt) {
        // 兜底：本面板真身（必须同 quest —— 跨 quest 的 agent 绝不能顶替目标）
        try { if (typeof _activeAgent !== 'undefined' && _activeAgent && typeof _activeAgent.setStopState === 'function' && _activeAgent._questId === questId) _tgt = _activeAgent; } catch (_) { }
    }

    // ── 闸门 ──
    var _isCompress = (sendType === 'compress') || intent.compressFloor;
    // ★ 2026-09-06 修复（网络中断红框后队列消息消失）：队列消息在 _triggerQueueSend 已 shift
    //   出队——出队必达或必还：任何闸门拦截都必须把消息归还队首，绝不静默消失（不进编辑框/
    //   不建楼层/无红框 = 用户无任何恢复途径）。归还后消息回到队列条可见可编辑；用户点红框
    //   「继续任务」恢复完成后 finally 排水自动续发（网络恢复即自动发完，不点则待命）。
    var _requeueFromQueue = function () {
        // ★ 定时发送永不归队（2026-12-11）：它的载荷住在 {项目}/_qqq/scheduled/ 里，
        //   「退回定时条（blocking + 5s 重试）」才是它唯一的恢复途径。
        //   而 intent 建的时候 fromQueue=true（复用「不碰编辑框」语义）→ 旧代码每个闸门都会
        //   额外塞一份进队列 → 队列通道与定时通道各发一次 = 同一句话两个楼层。
        if (intent.fromSchedule) return;
        try {
            // ★ 2026-10-03 根治（q401 事故·幽灵队列条 + 归错队）：归队目标恒为「本意图的目标 agent」。
            //   旧实现经 window._queue 访问器（解析面板当前 _activeAgent）——后台 quest 的链任务运行期
            //   _activeAgent 可能已被解析/劫持成别的 quest → 消息归错队列 + renderQueueStrip 把别的
            //   quest 的队列画进本面板（幽灵条实锤）。直写目标 agent 队列；UI 仅在「本面板正显示该
            //   quest 且指针就是它」时刷新，否则交给该 quest 所属面板自行重绘（跨面板错误渲染 > 延迟渲染）。
            var _rqAg = null;
            try {
                var _rqPool = window.parent && window.parent.__qqq_agentPool;
                if (_rqPool) {
                    _rqAg = _rqPool[_sendLockKey(questId)] || null;
                    // 兜底：草稿晋升窗口 questId 可能与池键短暂不同步 → 认「本次任务解析出的目标 agent」
                    if (!_rqAg && _tgt && _tgt._questId === questId) _rqAg = _tgt;
                }
            } catch (_) { }
            if (!_rqAg) { if (_tgt) _tgt._queueBusy = false; return; }
            if (!_rqAg._queue) _rqAg._queue = [];
            _rqAg._queue.unshift({
                id: 'bk_' + Date.now() + '_rq',
                text: content || '',
                images: (images && images.length > 0)
                    ? images.map(function (_im) { return { id: _im.id, base64: _im.base64, dataUrl: _im.dataUrl }; })
                    : [],
                selectedTier: (typeof tierIndex === 'number') ? tierIndex : selectedTier,
                // ★ 2026-09-26：BYOK 通道快照随行归队（徽章 Z 不丢——与入队快照同语义）
                byok: (function () { try { return !!(window.qqqByok && window.qqqByok.isActive && window.qqqByok.isActive()); } catch (_) { return false; } })(),
                ts: Date.now()
            });
            if (questId === questActiveId && _activeAgent === _rqAg) {
                if (typeof renderQueueStrip === 'function') renderQueueStrip();
                if (typeof updateQueueBtn === 'function') updateQueueBtn();
            }
        } catch (_eRq) { }
        // ★ 复位排水锁（防永久卡死）——锁按 quest 持有（agent._queueBusy）
        if (_rqAg) _rqAg._queueBusy = false;
        else if (_tgt) _tgt._queueBusy = false;
    };
    // ★ 2026-09-30「按下即冻结」配套：发送在楼层建成前被拒/失败时的统一回滚——
    //   手动消息（normal 且非队列直通）的冻结图片放回编辑条（图仍有重发途径；旧实现删图窗口让图彻底蒸发）；
    //   仅在面板仍停留于该 quest 时回滚图片——切走后触碰编辑条会跨 quest 污染。
    //   ★ 2026-10-01：气泡/图行引用改随 intent 随身（bubbleEl/bubbleImgRow）——旧全局槽在多 quest
    //   并行链下会被后一次冻结覆盖；随身引用天然归属本意图，此处无需任何全局清理。
    var _pressRejectRollback = function () {
        try {
            // ★ 定时发送的图片属于「快照矿」（还在 _qqq/scheduled/ 里），绝不回条
            if (sendType !== 'normal' || intent.fromQueue || intent.fromSchedule) return false;
            if (!images || images.length === 0) return false;
            if (questId !== questActiveId) return false;
            return _restoreImagesToStrip(images);
        } catch (_) { return false; }
    };
    if (_tgt && _tgt._stopState === 'sending' && !isRecovery && !_isCompress) {
        if (intent.fromQueue) _requeueFromQueue();
        _pressRejectRollback();
        // ★ 2026-10-03：普通消息被本闸门拒绝必须有可见反馈——旧实现静默 return = 「按了没反应」黑洞
        //   （q401 事故实锤：本条曾被解析到另一个正在建楼的 quest → 静默蒸发无任何提示）。
        //   与输入层 Enter/发送按钮的忙提示同源（_limitQoast 'send-busy'，3s 节流防刷屏）。
        if (!intent.fromQueue && typeof _limitQoast === 'function') _limitQoast('send-busy');
        return;
    }
    if (_tgt && _tgt._stopState === 'stopping') {
        if (intent.fromQueue) _requeueFromQueue();
        _pressRejectRollback();
        return;
    }
    // ★ 2026-12-13：fatal 判据在全仓只能有一份（_fatalEntryOf）。这里曾经又写了一套
    //   「fatal 就拦」：外层闸门已自愈时不会触发，但任何绕过外层闸门的入口（队列/定时/
    //   未来的新通道）走到这里就会变成沉默黑洞——拦下、提示、而链接根本不存在。
    //   无入口 ⇒ 当场收口回 idle 并放行本次发送。
    if (_tgt && _tgt._stopState === 'fatal' && !isRecovery
        && typeof _fatalEntryOf === 'function' && !_fatalEntryOf(_tgt)) {
        try { if (typeof _sealFatalToIdle === 'function') _sealFatalToIdle(_tgt, 'pipeline_no_entry'); } catch (_) { }
    }
    if (_tgt && _tgt._stopState === 'fatal' && !isRecovery) {
        // ★ 2026-08-11: fatal 拦截必须显式提示（q184 事故：红框未渲染时用户不知有恢复入口，
        //   Enter 静默吞 → "发任何消息都没反应"）。红框正常时此提示仅作指引
        if (intent.fromQueue) {
            _requeueFromQueue();
            try {
                if (window.parent && window.parent.qqqideQoast) {
                    window.parent.qqqideQoast.show(_qq('ai.pipeline.netInterrupt', '网络中断：任务已中断，排队消息已保留在队列中——点击红框「继续任务」恢复后自动续发'), { type: 'warning', duration: 6000 });
                }
            } catch (_e2) { }
            return;
        }
        _pressRejectRollback();
        try { if (window.parent && window.parent.qqqideQoast) window.parent.qqqideQoast.show(_qq('ai.pipeline.taskInterrupted', '该任务已中断，请点击楼层红框「继续任务」恢复'), { type: 'warning', duration: 6000 }); } catch (_e2) { }
        return;
    }
    // ★ 2026-09-26：出队必达或必还——补全遗漏闸门（契约原文「任何闸门拦截都必须把消息归还队首」）：
    //   此前这些闸门直接 return → 队列直通消息已 shift 出队 → 静默蒸发（用户无任何恢复途径）
    if (_tgt && _tgt._recoveryInProgress && sendType === 'normal') {
        if (intent.fromQueue) _requeueFromQueue();
        _pressRejectRollback();
        return;
    }
    // ★ 落座后立即发送的抢跑窗：视口已定主文件夹但本面板尚未绑定 → 等绑定完成再判定
    //   （否则刚建好就点发送 → 闸门拦下且无任何反应；更重的是拿空 root 进建楼）
    if (!_workspaceRoot && !(typeof _lockBlocked !== 'undefined' && _lockBlocked)
        && window.parent && window.parent.qqqideViewport && window.parent.qqqideViewport.getMainProject
        && window.parent.qqqideViewport.getMainProject()) {
        try {
            await Promise.race([
                bindMainProject(),
                new Promise(function (r) { setTimeout(r, 3000); })
            ]);
        } catch (_bindWait) { }
    }
    // ★ 无主文件夹 → 先落座再继续（内容已冻结：落座成功就往下走，失败才归还/回滚，绝不静默蒸发）
    if (!_hasMainProject()) {
        var _seatOk = false;
        try { _seatOk = await _ensureMainProject(); } catch (_seatFail) { _seatOk = false; }
        if (!_seatOk) { if (intent.fromQueue) _requeueFromQueue(); _pressRejectRollback(); return; }
        // 落座成功但本面板尚未绑定 → 等绑定完成再建楼（禁止拿空 root 进建楼）
        if (!_workspaceRoot && !(typeof _lockBlocked !== 'undefined' && _lockBlocked)) {
            try {
                await Promise.race([
                    bindMainProject(),
                    new Promise(function (r) { setTimeout(r, 3000); })
                ]);
            } catch (_bindWait2) { }
        }
    }
    // ★ 登录闸门：必须早于 draft 晋升，未登录禁止建 quest（防未登录建楼）
    if (!_isLoggedIn()) {
        if (intent.fromQueue) _requeueFromQueue();
        _pressRejectRollback();
        try { if (window.parent && window.parent.qqqideQoast) window.parent.qqqideQoast.show(_qq('ai.needLogin', '请先在菜单栏点击登录'), { type: 'warning', duration: 6000 }); } catch (_e2) { }
        return;
    }
    // ★ 激活门（2026-10-06）：自带 API Key = 激活用户专享（队列/恢复直通路径同规——拦住必归还不蒸发）
    if (window.qqqByok && window.qqqByok.isActive && window.qqqByok.isActive()) {
        try {
            var _entBk = (window.parent && window.parent.qqqEntitlement) || null;
            if (_entBk && typeof _entBk.canUse === 'function' && !_entBk.canUse('byok')) {
                if (intent.fromQueue) _requeueFromQueue();
                _pressRejectRollback();
                try { if (window.parent && window.parent.qqqideQoast) window.parent.qqqideQoast.show(_qq('ai.byok.actToast', '自带 API Key 为激活用户专享：请先激活，或关闭自带 Key 后改用平台通道'), { type: 'warning', duration: 6000 }); } catch (_e2) { }
                return;
            }
        } catch (_eBk) { }
    }

    // ★ 所有闸门已过 → 链执行器已置 _chainBusy（_enqueueSend），直接进入发送

    // ★ 2026-08-23: 自动压缩机器 preFloor 兜底判定（full 档 onlyFacts，楼层建立前）
    //   fire-and-forget 派发：被 sending 闸门拒绝时无副作用（pending 不结算），postFloor 自然补试。
    //   （网络中断等导致提取楼层 fatal 后，下一正常楼层建立前即可重试，无需等完结）
    try {
        if (window.__qqqCompressMachine && window.__qqqCompressMachine.maybeAutoOnlyFactsPreFloor && _tgt) {
            await window.__qqqCompressMachine.maybeAutoOnlyFactsPreFloor(_tgt, questId);
        }
    } catch (_) { }

    // ★ 天罗地网: 发送开始（死前最后动作链起点）
    try { if (window.__crashNet) window.__crashNet.log({ kind: 'send', q: questId, state: 'sending', type: sendType, detail: isRecovery ? 'recovery' : (_isCompress ? 'compress' : 'normal') }); } catch (_e3) { }

    // ── Draft 晋升 ──
    // ★ 晋升窗口同步置位 promoting（任何 await 之前）：questActiveId 赋值与链迁移之间
    //   若发生他 Enter（q184 双发根因窗口），_sendActive 据此拦截
    if (_isDraft(questId)) {
        _markPromoting();
        var _dText = content || '';
        var _dChips = getInputChipPaths ? getInputChipPaths(_dText) : [];  // ★ 2026-08-14: 从捕获文本解析，$input 已被发送入口清空
        // ★ 2026-09-30：空白文本（`' '`）不得晋升建 quest（旧实现留下无楼层的空 quest）；纯图片消息（无文字）合法
        if ((!_dText || !_dText.trim()) && _dChips.length === 0 && (!images || images.length === 0)) { _clearPromoting(); return; }
        try {
            var _dOldId = questId;
            var _dQid = await questStore.create('');
            if (!_dQid) { _clearPromoting(); _pressRejectRollback(); return; }
            _setPromotingTarget(_dQid);  // ★ create 已返回：锁定目标（此后仅拦同 quest）
            questActiveId = _dQid;
            if (questUIStates[_dOldId] && typeof questUIStates[_dOldId].selectedTier === 'number') {
                if (!questUIStates[questActiveId]) questUIStates[questActiveId] = {};
                questUIStates[questActiveId].selectedTier = questUIStates[_dOldId].selectedTier;
                selectedTier = questUIStates[_dOldId].selectedTier;
                // ★ per-quest 等级偏好：草稿晋升 → 继承到新 quest 键，清草稿键（防旧草稿复活）
                try {
                    if (typeof onlyStore !== 'undefined' && onlyStore.isInited()) {
                        onlyStore.set('ai.questTier.' + questActiveId, questUIStates[_dOldId].selectedTier);
                        onlyStore.set('ai.questTier.' + _dOldId, null);
                    }
                } catch (_) { }
            }            _activeAgent = _getOrCreateAgent(questActiveId);
            _tgt = _activeAgent;   // ★ 草稿晋升：面板指针合法前移，任务目标同步跟随
            if (_panelId === 1) await questStore.setActiveId(questActiveId);            _persistPanelResume(questActiveId);
            _parentClaimQuest(questActiveId);
            _parentSetQuestShown(questActiveId);   // 草稿晋升 = 本面板展示目标换成了新 quest
            _broadcast('owner-claimed', questActiveId);
            questId = questActiveId;
            // ★ 草稿晋升 → 链键迁移（_draft_pN → 新 questId，同步零窗口）→ 清除 promoting
            _sendChainMigrate(_lockQid, questId);
            _clearPromoting();
            _lockQid = questId;
                var _dFirst = _dText;
                var _dRoot = questStore.getProjectRoot();
                if (_dRoot) {
                    var _dQNum = parseInt(questId.slice(1)) || 1;
                    var _dQName = _makeName('q', _dQNum, _dFirst);
                    var _dDot = _dQName.indexOf('.');
                    var _dTitle = _dDot >= 0 ? _dQName.slice(_dDot + 1) : ('Quest ' + _dQNum);
                    await questStore.rename(questId, _dTitle, _dQNum);
                    // ★ 只建 quest 目录；楼层目录一律由 questStore.materializeFloor 独占创建
                    //   （预建 f1 会在首个真正楼层之前留下空壳目录 → 与首层同号冲突）
                    await _ensureQuestDir(_dRoot, _dQName);
                }
            await renderTabs();
            if (cardPool && _isDraft(cardPool._activeId)) {
                var _dCdOld = cardPool._activeId;
                var _dCd = cardPool._cards[_dCdOld];
                if (_dCd && _dCd._contentWrap) {
                    var _dReal = cardPool.getOrCreate(questId);
                    while (_dCd._contentWrap.firstChild) _dReal._contentWrap.appendChild(_dCd._contentWrap.firstChild);
                    _dCd.dom.style.display = 'none';
                    _dReal.dom.style.display = 'block';
                    cardPool._activeId = questId;
                    cardPool.removeCard(_dCdOld);
                }
            }
            delete questUIStates[_dOldId];
            // ★ 豆沙包：草稿晋升后清除旧 draft flag
            if (parent && parent.__qqq_draftFlags && parent.__qqq_draftFlags[_dOldId]) {
                delete parent.__qqq_draftFlags[_dOldId];
                if (typeof _broadcast === 'function') _broadcast('draft-changed', _dOldId);
            }
            if (typeof onlyStore !== 'undefined' && onlyStore.isInited()) {
                onlyStore.setNow('ai.uiStates.' + _panelId, questUIStates);
                // ★ 断电草稿通道：晋升后清旧草稿键（防重启恢复出已发送的旧文本）
                if (typeof _clearDraftTextNow === 'function') _clearDraftTextNow(_dOldId);
            }
            if (parent.__qqq_agentPool && parent.__qqq_agentPool[_dOldId]) {
                parent.__qqq_agentPool[_dOldId]._queue = [];
            }
        } catch (_dErr) {
            console.warn('[pipeline] draft creation failed:', _dErr && _dErr.message);
            addMessageEl('error', _qq('ai.pipeline.questFail', '创建 Quest 失败：{0}', { 0: ((_dErr && _dErr.message) || _qq('ai.errUnknown', '未知错误')) }));
            _clearPromoting();
            _pressRejectRollback();
            return;
        }
    }    if (!_tgt) {
        // ★ 静默失败 = 事故：拿不到目标 agent（池里没真身、面板真身也不匹配）必须上屏
        try {
            if (parent && parent.qqqideQoast) parent.qqqideQoast.show((typeof _qq === 'function') ? _qq('ai.pipeline.noTargetAgent', '发送失败：找不到该任务的处理主体（请切换一次任务后重试）') : '发送失败：找不到该任务的处理主体（请切换一次任务后重试）', { type: 'error', duration: 6000 });
        } catch (_) { }
        _clearPromoting(); _pressRejectRollback(); return;
    }
    if (!_isDraft(questId) && parent && parent.__qqq_agentPool && parent.__qqq_agentPool[questId] !== _tgt) {
        console.warn('[pipeline] target agent stale');
    }

    _tgt.setStopState('sending');
    var agent = _tgt;
    var qid = questId;
    // ★ 发送世代（gen）：每次真正开楼 +1；STOP-HEAL 强制结算同样 +1。
    //   迟到的收尾凭 gen 不匹配即可判定「这次发送已被作废」→ 不得再碰状态字节/按钮/广播（见 finally 守卫）。
    agent._sendGen = (agent._sendGen || 0) + 1;
    var _mySendGen = agent._sendGen;
    // ★ 楼层收口证据在开楼处归零（一个楼层一套证据，不继承上一层）：
    //   旧实现只在 agent.send() 内部重置，而 20 分钟停滞看门狗 _touchCap() 是在 send() 之前武装的，
    //   它看 `!_floorCompletedCleanly && !_sendTerminated`：上一层若以 onError / 强制结算收场，
    //   这两个布true 会一路带进制到新楼层 → 新楼层的停滞看门狗根本不武装（挂死无任何兵底）。
    agent._sendTerminated = false;
    agent._floorCompletedCleanly = false;
    agent._floorOnErrorCalled = false;
    agent._floorKilled = false;
    agent._exitReason = '';
    agent._abortSource = '';

    // 清除残留标记
    if (sendType === 'normal' && agent._deferRenderUntilHouse1 && !isRecovery) {
        agent._deferRenderUntilHouse1 = false;
    }

    var _guideStatuses = document.querySelectorAll('.guide-status');
    for (var _gsi = 0; _gsi < _guideStatuses.length; _gsi++) { _guideStatuses[_gsi].remove(); }

    // 所有权守卫
    if (qid) {
        try {
            var _ssSyncOwner = _parentGetQuestOwner(qid);
        if (_ssSyncOwner !== undefined && _ssSyncOwner !== _panelId) {
            // ★ 2026-08-17 F51: compress（only facts）被所有权拦截时显式提示，不静默
            if (_isCompress) {
                try { if (window.parent && window.parent.qqqideQoast) window.parent.qqqideQoast.show(_qq('ai.pipeline.onlyfactsBusy', 'only facts：该任务正在其他面板处理，请切换到对应面板或稍后再试'), { type: 'warning', duration: 5000 }); } catch (_e8) { }
            }
            if (intent.fromQueue) _requeueFromQueue();  // ★ 2026-09-26: 出队必达或必还（补全遗漏闸门）
            _pressRejectRollback();                     // ★ 2026-09-30: 手动消息冻结图片回条
            _setPanelFocus(false);
            _broadcast('focus-request', qid, { targetPanel: _ssSyncOwner });
            agent.setStopState('idle');
            updateQueueBtn();
            return;
        }
            if (_ssSyncOwner === undefined) {
                _parentClaimQuest(qid);
                _broadcast('owner-claimed', qid);
            }
        } catch (_) { }
    }
    updateQueueBtn();

    // ★ 内容验证（显式传入，不读 $input）
    var text = (content || '').trim();
    if (!text && (!images || images.length === 0)) { if (intent.fromQueue) _requeueFromQueue(); _pressRejectRollback(); agent.setStopState('idle'); updateQueueBtn(); return; }
    // ★ 2026-08-17 F51: compress 楼层不受面板 streaming 拦截（目标 agent 已由上方解析）
    //   ★ 2026-10-31：闸门恒读「本任务 agent 自己的 _streaming」——旧实现走面板 streaming 访问器，
    //   后台任务并行时会把别的楼的流式态误当成本任务的（误拦）。
    if (agent._streaming && !_isCompress) {
        // ★ 陈旧流式旗自愈（q598 f40 实锤）：'sending' / 'stopping' 已由上面两道闸门拦下 →
        //   走到这里状态字节必然是 idle / done / fatal ⇒ 没有楼在跑。此时 _streaming 还挂着 =
        //   某次强制结算漏清（旧 _stopHealFire 只刷按钮不清旗）。旧实现就地 return：气泡已上屏、
        //   楼层不开、连 toast 都没有 = 「发消息没有任何反应」。状态字节是唯一真理 → 就地归零后放行。
        try { if (typeof agent._writeFileLog === 'function') agent._writeFileLog('⚑ STREAM-FLAG stale cleared (state=' + agent._stopState + ') — 放行本次发送'); } catch (_) { }
        agent._streaming = false;
        try { if (typeof setStreaming === 'function') setStreaming(false, agent); } catch (_) { }
    }
    // ★ 2026-09-26：记录本层原始用户消息——0-house「继续任务」（_retrySameFloor）靠它重发。
    //   过去仅磁盘恢复路径（panel-floor B3 僵尸检测）赋值 → 活会话里恒 undefined →
    //   0-house 点「继续任务」静默失效（还白扣重试次数，3 次后永久封顶）。
    //   normal＝用户消息（含队列直通）；recovery / compress 机器楼层不覆写
    //   （与 _lastUserInput 同规制——保留「原始用户问题」语义）。
    if (sendType === 'normal') { agent._lastUserMsg = content || ''; }

    // ── 构建 userContent（含附件） ──
    var userContent = text;
    var chipPaths = getInputChipPaths ? getInputChipPaths(text) : [];  // ★ 2026-08-14: 从捕获文本解析，$input 已被 Enter 立即反馈清空
    var allPaths = chipPaths;
    // ★ 去重：同一文件可多次注入编辑框（自然表达流），但文件内容只喂一次给 AI，不浪费上下文
    var _seenChip = {};
    allPaths = allPaths.filter(function (p) { if (_seenChip[p]) return false; _seenChip[p] = true; return true; });
    if (allPaths.length > 0) {
        var contentParts = [];
        for (var pi = 0; pi < allPaths.length; pi++) {
            var p = allPaths[pi];
            try {
                var _bridgeChip = _getBridge();
                if (!_bridgeChip) { contentParts.push('[Attached: ' + p + ']\n(bridge unavailable)'); continue; }
                var isDir = false;
                var statInfo = null;
                try { statInfo = await _bridgeChip.fs.stat(p); if (statInfo && statInfo.isDir) isDir = true; } catch (e) { contentParts.push('[Attached: ' + p + ']\n(stat error: ' + (e && e.message || e) + ')'); continue; }
                if (isDir) {
                    try {
                        var entries = await _bridgeChip.fs.list(p);
                        var tree = entries.slice(0, 200).map(function (e) { return (e.isDir ? '\ud83d\udcc1 ' : '   ') + e.name; }).join('\n');
                        var suffix = entries.length > 200 ? '\n... (' + entries.length + ' total entries, showing first 200)' : '';
                        contentParts.push('[Directory: ' + p + ']\n' + tree + suffix);
                    } catch (e) { contentParts.push('[Directory: ' + p + ']\n(read error: ' + e.message + ')'); }
                } else {
                    var m = p.toLowerCase().match(/\.([a-z0-9]+)$/);
                    var ext = m ? m[1] : '';
                    var BIN_EXT = ['mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus', 'wma', 'ape', 'mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'mpg', 'mpeg', 'ts', '3gp', 'png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg', 'ico', 'tiff', 'tif', 'heic', 'avif', 'zip', 'rar', '7z', 'tar', 'gz', 'xz', 'bz2', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'exe', 'msi', 'dll', 'so', 'dylib', 'bin', 'dat', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'vsix', 'jar', 'class', 'wasm'];
                    var isBinary = BIN_EXT.indexOf(ext) !== -1;
                    if (isBinary) {
                        var sizeStr = statInfo && statInfo.size ? formatBytes(statInfo.size) : '?';
                        var mtimeStr = statInfo && statInfo.mtime ? new Date(statInfo.mtime).toLocaleString() : '?';
                        contentParts.push('[File: ' + p + ']\n- type: .' + ext + ' (binary)\n- size: ' + sizeStr + '\n- mtime: ' + mtimeStr);
                    } else {
                        try {
                            var fc = await _bridgeChip.fs.read(p);
                            if (!fc && fc !== '') { contentParts.push('[File: ' + p + ']\n(read error: null result)'); continue; }                            // ★ 统一内容门（gateForAI：截断 + 粘贴锚点投影；sourcePath = 附件本体）
                             var _fcNote = {};   // 成本提醒行不得落在代码栏内（否则被当成文件正文）
                            fc = (typeof ContentGateway !== 'undefined' && ContentGateway.gateForAI)
                                ? await ContentGateway.gateForAI(fc, { sourcePath: p, questId: qid || '', noteOut: _fcNote })
                                : ((typeof ContentGateway !== 'undefined' && ContentGateway.gate) ? ContentGateway.gate(fc) : fc);
                            contentParts.push('[File: ' + p + ']\n```\n' + fc + '\n```' + (_fcNote.note ? '\n' + _fcNote.note : ''));
                        } catch (e) { contentParts.push('[File: ' + p + ']\n(read error: ' + e.message + ')'); }
                    }
                }
            } catch (e) { contentParts.push('[Attached: ' + p + ']\n(error: ' + e.message + ')'); }
        }        userContent = text + (contentParts.length ? '\n\n' + contentParts.join('\n\n') : '');
    }


    // ── 用户气泡 ──
    var _deferUserBubble = agent && agent._deferRenderUntilHouse1;
    var userMsgEl;
    if (_isCompress) {
        // ★ V15: compress 楼层显示「only facts」气泡
        userMsgEl = addMessageEl('user', 'only facts', qid);   // ★ 归属本意图的 quest（后台压缩楼绝不落进前台卡）
        if (userMsgEl) userMsgEl._floor = agent._ctx.totalFloors;
    } else if (_deferUserBubble) {
        userMsgEl = null;
        agent._deferredUserEl = null;
        agent._deferredUserText = _qq('ai.recovery.bubble', '继续');  // ★ B2: 恢复消息气泡只显示「继续」
    } else {
        // ★ 2026-08-10: 发送入口已同步插入气泡（立即反馈）→ 复用不重复插入
        // ★ 2026-10-01：引用随 intent 随身（bubbleEl）——旧全局槽在多 quest 并行链下会被后一次
        //   冻结覆盖（本条预建气泡变孤儿 + 重复新建）；随身引用天然归属本意图，零串号。
        //   失联（脱离 DOM/未预建）一律弃用新建。
        if (intent.bubbleEl && intent.bubbleEl.isConnected) {
            userMsgEl = intent.bubbleEl;
            intent.bubbleEl = null;   // 消费指针（防悬挂复用）
        } else {
            // ★ 气泡必须归本意图的 quest（qid）——缺省走 questActiveId 会在后台 quest 建楼时
            //   把用户气泡画进另一张卡（「上一个任务的提问消失」现象的全链路源头）。
            userMsgEl = addMessageEl('user', text, qid);
        }
        if (userMsgEl) userMsgEl._floor = agent._ctx.totalFloors;
    }
    // ★ 图片源（2026-09-30「按下即冻结」）：唯一来源 = intent.images 快照。
    //   发送入口（Enter/发送按钮）在按下的同一同步段冻结 pendingImages 并清空编辑条——本条消息只读快照，
    //   编辑条留给下一条。旧实现的「手动发送活读回落 pendingImages」是竞态温床（q386 f1 实锤）：
    //   晋升/附件处理窗口内点 ✕ 删图 = 静默丢图；窗口内新贴的图会被本条顺走；窗口内打字被迟到清理擦除。
    //   （队列直通/0-house 重试本就显式传快照；recovery/compress 机器楼层恒无用户草稿图。）
    var _srcImgs = (intent.images && intent.images.length > 0) ? intent.images : [];
    // ★ 图片行（2026-09-30）：按下即冻结路径已在发送入口建好行（即时回显）——此处复用同一行
    //   （楼层号/quest 回填依赖同一 imgRow 引用）；队列直通/恢复楼等无预建行路径照旧在此创建（唯一渲染机）。
    //   ★ 2026-10-01：引用随 intent 随身（消费即置空）——旧全局槽会被后一次冻结覆盖。
    var imgRow = intent.bubbleImgRow || null;
    intent.bubbleImgRow = null;   // 消费指针（随 intent 随身，归属本意图）
    if (imgRow && (!imgRow.isConnected || !userMsgEl || !_srcImgs.length || imgRow.parentNode !== userMsgEl)) imgRow = null;
    if (_srcImgs.length > 0 && userMsgEl && !imgRow) {
        imgRow = (typeof _renderBubbleImgRow === 'function') ? _renderBubbleImgRow(userMsgEl, _srcImgs) : null;
    }

    var _images = _srcImgs.length > 0 ? _srcImgs.map(function (img) { return { id: img.id, base64: img.base64, dataUrl: img.dataUrl, fileName: img.fileName || '' }; }) : null;
    // ★ 编辑框/图片条清理由「按下即冻结」发送入口同步完成（panel-input.js _freezeAndSendFromInput）——
    //   此处不再迟到清理（2026-09-30）：旧实现在晋升/附件处理窗口之后清空编辑框，会擦掉窗口内用户新键入的
    //   草稿并抢走窗口内新贴的图片；图片也不再活读，此处无清理对象。仅保留豆沙包草稿标记清除。
    if (sendType === 'normal' && qid === questActiveId && !intent.fromQueue && !intent.fromSchedule) {
        if (parent && parent.__qqq_draftFlags && parent.__qqq_draftFlags[qid]) {
            delete parent.__qqq_draftFlags[qid];
            if (typeof _broadcast === 'function') _broadcast('draft-changed', qid);
        }
    }

    // ── 楼层分配 ── (recovery 和 normal 都走新楼层)
    // ★ 2026-08-11: 分配-物化窗口整体 try 包裹（f28 事故：nextFloorNum 已分配但 quest 目录解析/
    //   mkdir 抛错 → 楼层号永久蒸发 + 发送静默死亡（用户只见气泡不见任何错误）→ 显式报错）
    var floorNum;
    var root2 = questStore.getProjectRoot();
    try {
        var qDirName2, fDirName2, _allTxtDirLocal, _allTxtPathLocal;
        // ★ 2026-10-01 forceFloorNum（0-house 同层重试）：解析原楼层目录用于复用——
        //   旧实现跳过 !forceFloorNum 分支后，qDirName2/fDirName2 恒 undefined →
        //   _allTxtDirLocal 拼出 root/_qqq/quests/// 垃圾路径 + 图片不写盘（_ensured undefined）。
        //   优先内存 _floorMeta[forceFloorNum]（上次发送已记正确目录），兜底磁盘解析。
        var _retryFDir = '';
        if (forceFloorNum) {
            try {
                var _pfm = agent._floorMeta && agent._floorMeta[forceFloorNum];
                if (_pfm && _pfm._fDir && _pfm._fDir.indexOf('///') === -1) _retryFDir = _pfm._fDir;
            } catch (_) { }
            if (!_retryFDir) {
                try { _retryFDir = (await questStore.resolveFloorDir(qid, forceFloorNum)) || ''; } catch (_) { }
            }
        }
        // ★ 统一：全新楼层走 materializeFloor（编号分配 + 独占建目录 + 高水位落号，一步完成），
        //   同层重试（forceFloorNum）复用原楼层目录。禁在此自拼目录名/自建目录：
        //   名字推导与建楼不一致 = 同号第二个目录；recursive mkdir + 吞错 = 把新楼写进已有目录（盖楼事故）。
        var _ensured = null;
        if (forceFloorNum) {
            floorNum = forceFloorNum;
        } else if (root2) {
            var userQuestion = _isCompress ? 'only facts' : (text || (userContent || '').split('\n')[0]);
            var _mat = await questStore.materializeFloor(qid, userQuestion);
            floorNum = _mat.floorNum;
            qDirName2 = _mat.qDirName;
            fDirName2 = _mat.fName;
            _allTxtDirLocal = _mat.fDir;
            _ensured = { qDir: _mat.qDir, fDir: _mat.fDir };
        } else {
            floorNum = await questStore.nextFloorNum(qid);
        }
        if (!forceFloorNum && _ensured) {
            // ★ VIG 楼层履历（2026-09-22）：总楼层 + 等级直方 + 白嫖（免费时段）→ 壳层采集机
            //   （回填播种由壳层离线完成；此处只计正向增量。root=主项目路径，壳层归一化为计数键）
            try {
                if (_ensured) {
                    var _vbr = (window.parent && window.parent.qqqideBridge) || window.qqqideBridge;
                    if (_vbr && _vbr.vig && typeof _vbr.vig.floor === 'function') {
                        var _vtier = _isCompress ? 4 : (typeof selectedTier === 'number' ? selectedTier : 0);
                        var _vui = Math.ceil(_vtier / 2);
                        if (!(_vui >= 1 && _vui <= 3)) _vui = 0;
                        var _vfree = false;
                        try {
                            if (window.parent && typeof window.parent.__qqqIsFreeWindow === 'function') {
                                _vfree = !!window.parent.__qqqIsFreeWindow(Date.now());
                            }
                        } catch (_) { }
                        _vbr.vig.floor({ root: String(root2 || ''), tier: _vui, free: _vfree });
                    }
                }
            } catch (_) { }
            if (_ensured && _ensured.fDir && _images && _images.length > 0) {
                var _bridge2 = window.parent && window.parent.qqqideBridge;
                if (_bridge2 && _bridge2.fs) {
                    for (var _imi = 0; _imi < _images.length; _imi++) {
                        var _pimg = _images[_imi];
                        var _fileName = 'img_' + _pimg.id + '.png';
                        try {
                            if (typeof _bridge2.fs.writeBase64 === 'function') {
                                await _bridge2.fs.writeBase64(_ensured.fDir + _fileName, _pimg.base64);
                            } else {
                                var _b64Only = _pimg.base64 || _pimg.dataUrl.split(',')[1] || '';
                                await _bridge2.fs.writeBase64(_ensured.fDir + _fileName, _b64Only);
                            }
                            _pimg.fileName = _fileName;
                            // ★ 2026-09-26：fileName 同步回渲染闭包引用的同一对象——_images 是 _srcImgs 的
                            //   map 副本，两套对象；旧实现只写 _images → badge 闭包读 _srcImgs 的
                            //   img.fileName 恒空 → overlay「文件/路径」按钮的 localPath 恒 null。
                            //   仅补空值（不覆盖既有），队列快照对象是丢弃品 / 编辑框对象随即被清，无副作用
                             if (_srcImgs && _srcImgs[_imi] && !_srcImgs[_imi].fileName) _srcImgs[_imi].fileName = _fileName;
                        } catch (_imgSaveErr) { console.warn('[img-save] failed:', _imgSaveErr); }
                    }
                }
            }
        }

        // ★ 2026-10-01 forceFloorNum（0-house 同层重试）图片补写盘：复用原楼层目录——
        //   旧实现写盘块在 !forceFloorNum 分支内且依赖 _ensured（force 时 undefined）→
        //   重试携带的图只在内存参与视觉分析、磁盘无文件（PASTED IMAGES 路径全失效）。
        //   写盘名与正常路径同规（img_{id}.png），重试重复写同图 = 幂等覆盖。
        if (forceFloorNum && _retryFDir && _images && _images.length > 0) {
            var _bridgeF = window.parent && window.parent.qqqideBridge;
            // ★ writeBase64 底层会 recursive mkdir —— 目录已被删时先复核，禁复活幽灵目录（图不落盘胜过落错目录）
            var _retryAlive = false;
            if (_bridgeF && _bridgeF.fs) {
                try { _retryAlive = !!(await _bridgeF.fs.stat(_retryFDir)); } catch (_) { _retryAlive = false; }
                if (!_retryAlive) console.warn('[img-save] retry dir missing, skip: ' + _retryFDir);
            }
            if (_bridgeF && _bridgeF.fs && _retryAlive) {
                for (var _imf = 0; _imf < _images.length; _imf++) {
                    var _pimgF = _images[_imf];
                    var _fileNameF = 'img_' + _pimgF.id + '.png';
                    try {
                        await _bridgeF.fs.writeBase64(_retryFDir + _fileNameF, _pimgF.base64);
                        _pimgF.fileName = _fileNameF;
                        if (_srcImgs && _srcImgs[_imf] && !_srcImgs[_imf].fileName) _srcImgs[_imf].fileName = _fileNameF;
                    } catch (_imgSaveErrF) { console.warn('[img-save] retry failed:', _imgSaveErrF); }
                }
            }
        }
        // ═══ 定时发送回执：楼层真的开建了 ═══
        //   此刻起「消息已离手」——用户气泡已在卡里、楼层目录已物化、图片已落盘。
        //   回执点必须在这里（而不是链尾）：楼层可能跑几十分钟，定时条不能等它；
        //   也不能更早（楼层分配抛错时必须能退回 blocking 重试，不能谎报已发出）。
        if (intent.fromSchedule && !intent._schedStarted) {
            intent._schedStarted = true;
            try { if (typeof window._schedOnStarted === 'function') window._schedOnStarted(intent.schedSid); } catch (_) { }
        }

        // ★ recovery 楼层也需要设 _floorStartIdx（修复重启后楼层数据全部丢失的严重 bug）
        //   否则 recovery 楼层始终沿用旧值 0 → all.json 保存整个 conversation → 重启后重复拼接 → 数据损坏
        var _floorStartIdx = agent.conversation.length;
        agent._floorStartIdx = _floorStartIdx;
        // ★ 推进 passby 基线：新楼层开始时，将刚完成的上一楼层计入基线（仅楼层号变化时推进）
        var _oldFloorNum2 = agent._currentFloorNum;
        // ★ 自愈守卫：若 passbyBaseFloorNum 为 0 但有多层历史（元数据未初始化），
        //   说明上次启动时 quest 元数据未保存，基线处于出厂状态。此时不能信任
        //   _passbyBaseWge（可能为 0），直接从 _oldFloorNum2 推断：上楼层 passby
        //   已冻结在 all.json 中，push 应增量加当前 houses/costWge。
        //   但若 _passbyBaseFloorNum === 0 且 _oldFloorNum2 > 1，说明基线从未初始化，
        //   此时 _passbyBaseWge 可能为 0，增量加是对的（0+上楼层=上楼层）。
        //   真正的问题是：基线为 0 时 _oldFloorNum2 也为 0（元数据缺失），已被
        //   _restoreAgentFromStore 兜底修复。此处仅做安全网。
        if (sendType !== 'recovery' && _oldFloorNum2 && _oldFloorNum2 !== floorNum) {
            agent._passbyBaseHouses = (agent._passbyBaseHouses || 0) + (agent._houses ? agent._houses.length : 0);
            agent._passbyBaseWge = (agent._passbyBaseWge || 0) + (agent._floorCostWge || 0);
            agent._passbyBaseTokens = (agent._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(agent) : 0);
            agent._passbyBaseFloorNum = _oldFloorNum2;
        }
        agent._currentFloorNum = floorNum;
        // ★ 2026-09-26：图片 badge 楼层号回填（闭包点击时读 dataset.fn 取真实楼层——防解析到新楼层目录）
        // ★ 2026-09-30：questId 同步回填（按下即冻结路径建行时草稿 id 未定，badge 点击惰性读 dataset.qid）
        try { if (imgRow) { imgRow.dataset.fn = String(floorNum); imgRow.dataset.qid = String(qid || ''); } } catch (_) { }
        agent._houses = [];
        // ★ 新楼层开始 = 本会话已有未保存数据 → 解除「磁盘即真理」标记（详 panel-clock._saveAgentFloor）
        agent._restoredClean = false;
        agent._a4Snapshots = {};
        agent._lastAutoSaveLen = 0;
        agent._lastFloorTimingRecord = null;
        if (!agent._floorMeta) agent._floorMeta = {};
        var _projectRoot = root2 || questStore.getProjectRoot();
        if (!_allTxtDirLocal && _retryFDir) {
            // ★ 2026-10-01：forceFloorNum 重试复用原楼层目录（旧实现此路径拼垃圾 + 写错位）
            _allTxtDirLocal = _retryFDir;
        } else if (!_allTxtDirLocal && _projectRoot) {
            _allTxtDirLocal = _projectRoot + '/_qqq/quests/' + (typeof qDirName2 !== 'undefined' ? qDirName2 : '') + '/' + (typeof fDirName2 !== 'undefined' ? fDirName2 : '') + '/';
        }
        if (!_allTxtPathLocal) _allTxtPathLocal = _allTxtDirLocal ? _allTxtDirLocal + 'all.txt' : '';
        agent._allTxtPath = _allTxtPathLocal;
        // ★ recovery 楼层也需要 _floorMeta（修复重启后 all.json 无法正确切片的问题）
        agent._floorMeta[floorNum] = {
            floorStartIdx: agent._floorStartIdx,
            allTxtPath: _allTxtPathLocal,
            _fDir: _allTxtDirLocal,
            createdAt: Date.now()
        };        // ★ 目录物化已在 materializeFloor 内完成，此处禁无条件 mkdir
        //   （recursive mkdir 会把已删/已改名的楼层目录原地复活 = 幽灵占号）；
        //   同层重试（复用原目录）只做存在性复核，不在就如实留痕（后续写盘自有拒写防线）
        if (_allTxtDirLocal && !_ensured) {
            var _dirMk = null;
            try {
                var _bmk = window.parent && window.parent.qqqideBridge;
                _dirMk = (_bmk && _bmk.fs) ? await _bmk.fs.stat(_allTxtDirLocal) : null;
            } catch (_) { _dirMk = null; }
            if (!_dirMk) console.warn('[pipeline] floor dir missing (q=' + qid + ' f=' + floorNum + '): ' + _allTxtDirLocal);
        }
        var aiDiv = cardPool.startBuildingFloor(qid, floorNum, _allTxtPathLocal, { allowReuse: !!forceFloorNum });
        if (!aiDiv) {
            // ★ 楼层号被占用（重复分配）→ 诚实拒绝：内容回填 + 显式报错，绝不把新楼盖进旧楼层
            try {
                if (typeof $input !== 'undefined' && $input && !$input.value && intent.content) {
                    $input.value = intent.content;
                    if (typeof autoResizeInput === 'function') autoResizeInput();
                }
            } catch (_) { }
            try {
                if (window.parent && window.parent.qqqideQoast) {
                    window.parent.qqqideQoast.show(_qq('ai.pipeline.floorOccupied', '楼层编号被占用，本次未发送——请重试'), { type: 'error', duration: 6000 });
                }
            } catch (_) { }
            try { if (agent && typeof agent._writeFileLog === 'function') agent._writeFileLog('[floor-collision] q=' + qid + ' f=' + floorNum + ' — refuse to reuse existing floor DOM'); } catch (_) { }
             agent.setStopState('idle'); updateQueueBtn(); _pressRejectRollback(); return;  // ★ 链 finally 自动复位 _chainBusy
        }
        // ★ 楼层真的开建了（唯一回执点）：一切「到底发没发出去」的判定只认它。
        //   恢复路径靠它区分「真送出去了」与「在闸门前被退回」——旧实现把退回当成功，
        //   于是点「继续任务」什么都没发，红框却被封顶（静默失败 = 事故）。
        intent._floorOpened = true;
    } catch (_allocErr) {
        // ★ 2026-08-11: 楼层物化失败（f28 类事故）→ 不静默：显式 qoast
        // ★ 2026-08-14 三补（gaea q145 f2/f4 事故）：① 号不再蒸发（探号零写入，未落号）；
        //   ② stack 落盘 agent 日志（控制台日志窗口关闭即丢 → 复现钉死真抛点）；
        //   ③ 内容诚实恢复——Enter 立即反馈已清空编辑框，旧文案「内容已保留在编辑框」是假的。
        console.warn('[pipeline] floor allocation failed:', _allocErr && _allocErr.message);
        try {
            if (agent && typeof agent._writeFileLog === 'function') {
                agent._writeFileLog('[alloc-fail] q=' + qid + ' floor=' + floorNum + ' err=' + String((_allocErr && (_allocErr.stack || _allocErr.message)) || _allocErr).slice(0, 2000));
            }
        } catch (_) { }
        try { agent.setStopState('idle'); } catch (_) { }
        try { updateQueueBtn(); } catch (_) { }
        var _lostText = intent.content || '';
        var _qoastTail = '';
        // ★ 2026-09-26 草稿安全：编辑框回填仅限「用户手动发送」= normal 且非队列直通。
        //   ① 队列消息分配失败 → 直接归队（与闸门拦截同语义：回队列条可见可编辑，绝不写编辑框）
        //   ② 机器楼层（recovery / compress only facts）→ 内容属机器（恢复前缀/提取提示词），
        //      绝不进编辑框、也不投错误气泡（调用方各自负责报错：压缩侧恢复饼干、恢复侧回链）
        if (_lostText && intent.fromQueue) {
            _requeueFromQueue();
            _qoastTail = _qq('ai.pipeline.allocRequeued', '——排队消息已保留在队列中，可重试');
        } else if (_lostText && sendType === 'normal') {
            try {
                if (typeof $input !== 'undefined' && $input && $input.value === '') {
                    // 编辑框空 → 恢复原文（用户无新键入，零覆盖风险）
                    $input.value = _lostText;
                    if (typeof autoResizeInput === 'function') autoResizeInput();
                    if (typeof updateQueueBtn === 'function') updateQueueBtn();
                    _qoastTail = _qq('ai.pipeline.allocRestored', '——内容已恢复到编辑框，请重试');
                } else {
                    // 编辑框非空（用户已键入新内容）→ 不覆盖，error 气泡保留原文
                    try {
                        addMessageEl('error', _qq('ai.pipeline.sendFailPrefix', '发送失败（楼层创建异常）：{0}', { 0: ((_allocErr && _allocErr.message) || _qq('ai.errUnknown', '未知错误')) }) + _qq('ai.pipeline.notSent', '。以下内容未发出：') + '\n' + _lostText);
                    } catch (_) { }
                    _qoastTail = _qq('ai.pipeline.allocShown', '——未发出的内容已显示在上方消息区');
                }
            } catch (_) { }
        }
        // ★ 2026-09-30：图片随文本同规恢复（纯图片消息不进文本分支）——冻结图放回编辑条
        if (_pressRejectRollback() && !_qoastTail) {
            _qoastTail = _qq('ai.pipeline.allocImgsRestored', '——图片已放回编辑条，请重试');
        }
        try {
            if (window.parent && window.parent.qqqideQoast) {
                window.parent.qqqideQoast.show(_qq('ai.pipeline.sendFailPrefix', '发送失败（楼层创建异常）：{0}', { 0: ((_allocErr && _allocErr.message) || _qq('ai.errUnknown', '未知错误')) }) + _qoastTail, { type: 'error', duration: 6000 });
            }
        } catch (_) { }
        return;
    }
    aiDiv._allTxtPath = _allTxtPathLocal;
    // ★ Path B: recovery 时楼层对用户不可见，house 1 到达时才揭示（防空楼闪出）
    if (sendType === 'recovery' && !forceFloorNum) {
        aiDiv.style.display = 'none';
    }
    // ★ recovery: 流式状态已在 agent 上，直接复用
    agent._streamBuf = agent._streamBuf || '';
    agent._streamParas = agent._streamParas || [];
    // ★ BYOK（Z）楼层标签（2026-09-17）：自带密钥（Z）通道下平台档位对请求零影响
    //   （模型名/思考参数/max_tokens 全由用户配置或恒定值接管）→ 标签显 'Z' 替代 A1/A2/A3，
    //   与 Z 按钮 / 费用后缀 ' BYOK' 同源；发送时按 isActive 判定（BYOK 无静默回退，判定即实际通道）
    var _byokOn = false;
    try { _byokOn = !!(window.qqqByok && window.qqqByok.isActive && window.qqqByok.isActive()); } catch (_) { }
    var _tierLabelOf = function (idx) {
        return _byokOn ? 'Z' : ('A' + ((typeof _tierUiOf === 'function') ? _tierUiOf(idx) : idx));
    };
    // ★ V15: compress 楼层标记（az 区外观正常，GE 账单 type=f3）
    if (_isCompress) {
        agent._compressFloor = true;
        agent._aiStartTime = _fmtTime(new Date());
        // ★ 压缩楼层强制 tier 4：标签用 intent.tierIndex，而非 selectedTier（否则显示 A6）
        //   三键档位（2026-09-16）：标签恒显示三键数（_tierUiOf：4 → A2）
        agent._aiTierLabel = _tierLabelOf(tierIndex || 4);
    } else {
        // ★ V21: 防 compress 标志泄漏到后续正常楼层
        //   （q147 事故：f97 only facts 后 agent._compressFloor 未重置 → f98 起所有楼层被误标
        //    _compressFloor → 全部跳过饼干 + 楼层回答被当作 facts 提取进 fx）
        agent._compressFloor = false;
        if (sendType !== 'recovery') {
            agent._aiStartTime = _fmtTime(new Date());
            // ★ 三键档位（2026-09-16）：标签恒显示三键数（1/2/3），旧存量 1..6 自动换算
            agent._aiTierLabel = _tierLabelOf(selectedTier || 6);
        }
    }
    agent._streamingContent = null;
    agent._streaming = true;
    // ★ 背包重量估算（K tokens = chars / 2.5 / 1000）
    // 完整对齐背包图解：guard + Z + biscuit + facts + 用户键入 + tools + body
    // ★ 字符→token 估算系数 — 唯一真理源 ContentGateway.CHAR_PER_TOKEN（content-gateway.js）
    var _CPT = (typeof ContentGateway !== 'undefined' && ContentGateway.CHAR_PER_TOKEN) ? ContentGateway.CHAR_PER_TOKEN : 2.5;
    if (sendType !== 'recovery') {
        // ★ 2026-09-07 aq 楼层闭环：每新楼清零峰值/权威开局字段（防上楼残留串号；恢复楼保留磁盘还原值）
        agent._aiBackpackStartK = 0;
        agent._aiBackpackMaxK = 0;
        var _bpChars = 0;
        // 1. 服务端甲壳（动态：core/guard-meta.js 唯一入口，服务端 /api/v3/ai/guard-meta）
        _bpChars += (typeof QQQGuardMeta !== 'undefined' && QQQGuardMeta.chars) ? QQQGuardMeta.chars() : 21354;
        // 2. 客户端注入消息：Z（_persistent）+ biscuit + facts
        var _conv = agent.conversation || [];
        for (var _ci = 0; _ci < _conv.length; _ci++) {
            var _cm = _conv[_ci];
            if (_cm._persistent || _cm._biscuit || _cm._facts) {
                _bpChars += (_cm.content || '').length;
            }
        }
        // 3. 当前用户键入
        _bpChars += (text || '').length;
        // 4. 工具定义 JSON（与背包图解一致）
        try {
            if (typeof getTools === 'function') {
                var _tools = getTools();
                if (_tools && _tools.length) _bpChars += JSON.stringify(_tools).length;
            }
        } catch (_) { }
        // 5. body 常量字段 + JSON overhead（~250 chars，<0.1K）
        _bpChars += 250;
        // ★ compress 楼层：aq 显示操作开局重量（only facts 点击瞬间捕获，压缩前），非压缩后的 r 重量
        agent._aiBackpackEst = intent.backpackEstK || Math.round(_bpChars / _CPT / 1000);
    }    // ★ 即时同步按钮 UI：建楼开始 → 按钮变红 Stop（必须在 agent._streaming 之后）
    //   携任务 agent：后台楼不得动本面板的电子钟（按钮外观恒从面板真身推导，与传入 agent 无关）
    setStreaming(true, agent);
    // ★ 开楼即认领本层时钟基准（含 recovery）：旧实现把恢复楼的 startFloorTimer 推到首个内容 token（_deferRenderUntilHouse1 块），
    //   「一个字没吐就 504」的恢复楼（0 房 / 只有思考+工具、无正文 token）从未认领 → stopFloorTimer 拿上一层的 _floorStartPerf
    //   算差值（q204：f6 报 96m、f5 二跑报 114m，实际 3.5m / 6.1m），_floorEndSfxDone 也没复位（收尾音丢失）。
    //   resume 只给同层重试（forceFloorNum）：沿用原基准并推掉等待空档；新楼层（含 recovery 新楼）一律重置。
    if (typeof startFloorTimer === 'function') startFloorTimer(aiDiv, agent, sendType === 'recovery' && !!forceFloorNum);
    if (sendType !== 'recovery') {
        if (typeof _startAllTxtStream === 'function') _startAllTxtStream(aiDiv, _allTxtPathLocal, agent, floorNum, text, '');
        // ★ aq1 tier indicator: insert between user bubble and AI reply (live building path)
        if (agent._aiStartTime && agent._aiTierLabel) {
            var _tCard = cardPool._cards[qid];
            if (_tCard && aiDiv && aiDiv.parentNode) {
                var _prev = aiDiv.previousElementSibling;
                if (!_prev || !_prev.classList.contains('msg-tier-indicator')) {
                    var tierEl = document.createElement('div');
                    tierEl.className = 'msg-tier-indicator';
                    tierEl.dataset.fn = String(floorNum);   // ★ aq 归属（_refreshAqLine 校验防跨层误刷）
                    tierEl.textContent = (typeof __qqqAqLineText === 'function') ? __qqqAqLineText(agent) : (agent._aiTierLabel + ' · ' + agent._aiStartTime);
                    aiDiv.parentNode.insertBefore(tierEl, aiDiv);
                }
            }
        }
        // ★ 即时启用引导按钮（此时 _streaming=true, _stopState=sending, updateGuideBtn 才能读到）
        if (typeof updateGuideBtn === 'function') updateGuideBtn();
    }
    scrollToBottom(true);

    // ★ V14: 封顶所有旧楼层红框（normal send 需遍历 _questErrorState）
    if (sendType !== 'recovery' && agent._questErrorState) {
        for (var _fn in agent._questErrorState) {
            var _fnNum = parseInt(_fn);
            if (_fnNum < floorNum && !agent._questErrorState[_fn].capped && typeof _capRecoveryLink === 'function') {
                _capRecoveryLink(agent, _fnNum);
            }
        }
    }
    if (typeof _registerBuilding === 'function') _registerBuilding(qid, typeof _panelId !== 'undefined' ? _panelId : 1);
    if (typeof updateQuestTofu === 'function') updateQuestTofu();    // ── 文档地基：不再在楼层里随机推销（入口 = AI 面板底排按钮 / ~New quest~ 卡片 / eflow 工具）──



    // ★ 楼层尘埃落定音效 — 局部函数，_capAbort（停滞终止）与 finally 共用
    //   正常建完（agent._floorCompletedCleanly）→ ok endfloor；除此之外滴一切尘埃落定（异常/用户停止/停滞）→ bad endfloor
    // ★ 诊断追踪：_qqq/logs/chime-trace.jsonl 文件通道（console 输出 2026-09-10 移除降噪）
    var _chimeTrace = function (_tline) {
        try {
            // ★ F92 降噪: console 输出移除（诊断保留 chime-trace.jsonl 文件通道, 下行）
            var _tp = '';
            try { if (typeof questStore !== 'undefined' && questStore.getProjectRoot) _tp = questStore.getProjectRoot(); } catch (_q) { }
            if (!_tp) {
                try { if (typeof parent !== 'undefined' && parent.__qqq_projectRoot) _tp = parent.__qqq_projectRoot; } catch (_q2) { }
            }
            if (_tp && parent.window && parent.window.qqqideBridge && parent.window.qqqideBridge.fs && typeof parent.window.qqqideBridge.fs.append === 'function') {
                parent.window.qqqideBridge.fs.append(_tp + '/_qqq/logs/chime-trace.jsonl', new Date().toISOString() + ' ' + _tline + '\n').catch(function () { });
            }
        } catch (_) { }
    };
    var _chimeSettled = function (_chimeKind) {
        // floorNum>0 = 楼层真正开始建（早退/分配失败路径不经主 finally，不响）
        try {
            if (floorNum > 0 && agent) {
                // ★ 双响根治（2026-09-03）：主触发已收敛至 stopFloorTimer（电子钟变黑权威点，panel-clock.js）；
                //   此处仅兜底（后台 agent 失败等 stopFloorTimer 未达路径），共享 agent._floorEndSfxDone 标记 → 全局单响
                if (agent._floorEndSfxDone) return;
                agent._floorEndSfxDone = true;
                var _chimeBridge = (window.parent && window.parent.qqqideBridge) || window.qqqideBridge || null;
                if (_chimeBridge && _chimeBridge.audio && typeof _chimeBridge.audio.play === 'function') {
                    var _chimeVol = 1.0;
                    try { _chimeVol = (window.parent && window.parent.qqqAudio && window.parent.qqqAudio.getMainVolume) ? window.parent.qqqAudio.getMainVolume() : 1.0; } catch (_cv) { }
                    var _chimeFile = _chimeKind === 'ok' ? 'yz:ok endfloor.mp3' : 'yz:bad endfloor.mp3';
                    _chimeTrace('fire kind=' + _chimeKind + ' floor=' + floorNum + ' vol=' + _chimeVol + ' file=' + _chimeFile);
                    _chimeBridge.audio.play(_chimeFile, { volume: _chimeVol }).then(function (_r) {
                        _chimeTrace('RESULT ' + JSON.stringify(_r));
                    }).catch(function (_e) {
                        _chimeTrace('ERR ' + _e);
                    });
                } else {
                    _chimeTrace('NO_BRIDGE kind=' + _chimeKind);
                }
            } else {
                _chimeTrace('SKIP floor=' + floorNum + ' agent=' + !!agent);
            }
        } catch (_ce) {
            try { if (typeof console !== 'undefined') console.log('[chime] CATCH ' + _ce); } catch (_) { }
        }
    };

    // ── agent.send ──
    // ★ 2026-09-07 aq 楼层闭环：峰值采样 + aq 行定稿（局部函数，_capAbort / onCost / onToolResult / finally 共用）
    //   口径 = __qqqCtxSampleK（displayTotal = 实报优先——有实报恒实报，无则本地估算；与 ctx 按钮同尺——2026-09-18 q299 收官）；
    //   maxK 楼层内只增不减，auto-repair 弹组回退天然免疫（回退不降峰值）。
    var _samplePeakK = function () {
        try {
            if (!agent) return;
            if (!(agent._aiBackpackMaxK > 0)) {
                agent._aiBackpackMaxK = (agent._aiBackpackStartK > 0) ? agent._aiBackpackStartK : (agent._aiBackpackEst || 0);
            }
            var _k = (typeof __qqqCtxSampleK === 'function') ? __qqqCtxSampleK(agent) : 0;
            if (_k > agent._aiBackpackMaxK) agent._aiBackpackMaxK = _k;
        } catch (_) { }
    };
    // ★ aq 行定格/权威化刷新：找 aiDiv 紧前 msg-tier-indicator，重写文本（__qqqAqLineText 统一格式）
    var _refreshAqLine = function () {
        try {
            if (!agent || typeof __qqqAqLineText !== 'function') return;
            var _d = null;
            if (agent._activeAiDiv && agent._activeAiDiv.isConnected) _d = agent._activeAiDiv;
            else if (aiDiv && aiDiv.isConnected) _d = aiDiv;
            if (!_d || !_d.parentNode) return;
            var _p = _d.previousElementSibling;
            if (_p && _p.classList && _p.classList.contains('msg-tier-indicator')) {
                var _t = __qqqAqLineText(agent);
                if (_t && _p.textContent !== _t) _p.textContent = _t;
            }
        } catch (_) { }
    };
    // ★ 发送停滞看门狗（2026-08-11，q184 20 分钟强拉断事故修案）：不是总时长上限——
    //   长任务（60 houses / 深度思考 / 压缩）总时长远超 20 分钟是常态，正在干活绝不能拉断。
    //   仅在「20 分钟零进展」时终止（网关重试风暴 / IPC 挂死 / SSE 静默），防三面板永久禁发；
    //   进展信号 = 内容 token（onToken）+ 思考流（onReasoning）+ house 完结（onCost，收尾路径）+ 工具开始/完结（onToolCall/onToolResult）
    // ★ 2026-09-19 三修（f32 孤儿定时器杀新楼 + f36 续命失效双事故）：
    //   R1 续命状态每楼层开局重置（原 _toolCapRenewed 无重置点——设计「每层 1 次」实现成「终身 1 次」，
    //      f30/f36 长工具楼 40 分钟一到直接杀）；
    //   R2 工具续命升级为预算制（每次触发 +20min 窗口，静默段累计 2h 封顶——对齐单命令硬超时；
    //      任何进展信号清零重新累计；工具层两道看门狗 ghrun 15min 失速 / qz-spawn 2h 硬超时先行兜底）；
    //   R3 定时器升 agent 级租约（owner=本次发送令牌对象）——新发送开局清旧租约 + 触发时双重归属校验，
    //      陈旧闭包定时器/迟到回调结构性拒动（f32 事故：f31 卡死闭包定时器无人清除，20 分钟后拿旧账杀 f32）。
    var SEND_CAP_WINDOW_MS = 20 * 60 * 1000;             // 零进展窗口（每次进展信号重置）
    var SEND_CAP_RENEW_BUDGET_MS = 2 * 60 * 60 * 1000;   // ★ R2: 工具续命预算上限（静默段累计）
    var _capToken = {};                                   // ★ R3: 本次发送令牌（对象身份比较，防闭包串号）
    if (agent) {
        // ★ R3: 清上一发送遗留租约（卡死闭包永不返回 → 其定时器仍在飞，新发送开局必须清除）
        if (agent._capLease && agent._capLease.timer) { try { clearTimeout(agent._capLease.timer); } catch (_) { } }
        agent._capLease = null;
        agent._capSendToken = _capToken;
        agent._toolCapRenewed = false;   // ★ R1: 每楼层可续命（原实现终身只一次 → f36 类事故根因）
        agent._toolRenewUsedMs = 0;      // ★ R1/R2
    }
    var _toolSaveT = null;  // ★ 断电保护：工具结果防抖落盘计时器
    var _capAbort = function (_lease) {
        try {
            if (!agent) return;
            // ★ R3 双重归属校验：租约须为当前活跃租约 + 发起闭包须为当前发送（陈旧定时器拒动）
            if (!_lease || agent._capLease !== _lease) return;
            if (agent._capSendToken !== _capToken) return;
            agent._capLease = null;  // 消费租约（防同租约重复触发）
            if (agent._floorCompletedCleanly || agent._sendTerminated) return;
            // ★ R1/R2: 工具执行中 = 真实进展（上传/长命令无 onToken/onCost 信号，不能误判停滞）：
            //   预算续命（2026-09-19 f36 事故修案）——每次触发 +20min 窗口，静默段累计预算 2h 耗尽才落闸；
            //   挂死工具由工具层两道看门狗先行兜底（ghrun 15min 失速 / qz-spawn 2h 硬超时）
            var _capByToolBudget = false;
            if (agent._toolExecActive) {
                var _renewUsed = agent._toolRenewUsedMs || 0;
                if (_renewUsed < SEND_CAP_RENEW_BUDGET_MS) {
                    agent._toolRenewUsedMs = _renewUsed + SEND_CAP_WINDOW_MS;
                    agent._toolCapRenewed = true;
                    _touchCap();
                    return;
                }
                _capByToolBudget = true;  // 预算耗尽（静默段累计超 2h）→ 落闸
            }
            agent._sendTerminated = true;
            agent._floorFatal = true;
            agent._streaming = false;
            // ★ 2026-09-04 停滞终止落盘（q257/q260 被杀零痕迹事故）：旧 _capAbort 只写内存 error + qoast，
            //   agent-*.log 无一行 —— 20 分钟静默的卡点全靠事后考古。此处把终止瞬间现场落盘，下次秒定位。
            try {
                if (agent && typeof agent._writeFileLog === 'function') {
                    var _capDiag = '✗ SEND-STALL KILL floor=' + (agent._currentFloorNum || '?')
                        + ' house=' + (agent._houseIndex || '?')
                        + ' streaming=' + !!agent._streaming
                        + ' abortSource=' + (agent._abortSource || 'none')
                        + ' toolExec=' + !!agent._toolExecActive
                        + ' toolRenew=' + !!agent._toolCapRenewed
                        + ' renewUsedMin=' + Math.round((agent._toolRenewUsedMs || 0) / 60000)

                        + ' chainBusy=' + !!agent._chainBusy
                        + ' gwErr=' + (agent._lastGatewayError || 0)
                        + (agent._lastGatewayMessage ? ' msg=' + agent._lastGatewayMessage : '')
                        + ' idleSec=' + Math.round(((performance.now() - (agent._lastProgressPerf || performance.now())) / 1000));
                    agent._writeFileLog(_capDiag);
                }
            } catch (_) { }
            try { if (agent._stopCtrl) agent._stopCtrl.abort(); } catch (_) { }
            try { if (typeof _killAgentLiveSpawns === 'function') _killAgentLiveSpawns(agent); } catch (_) { }
            try { agent.setStopState('fatal'); } catch (_) { }
            // ★ 踹锁：_stopCtrl.abort() 对 HTTP/2 死连接无效（Chromium 108），agent.send() 永不返回
            //   → 链 .then 永不触发 → _chainBusy 永久 true。此处直接复位，不依赖链闭环。
            //   同时毙掉 _sendChain（旧链卡死 → 新发排到后面也永不执行 → 必须换新链）。
            try {
                var _poolC2 = parent && parent.__qqq_agentPool;
                if (_poolC2) {
                    var _capKey = _sendLockKey(qid);
                    var _capAg = _poolC2[_capKey];
                    if (_capAg) { _capAg._chainBusy = false; _capAg._sendChain = Promise.resolve(); }
                }
            } catch (_) { }
            // ★ 绿色时钟根治（2026-08-12，q181 f21 事故）：手动 className 复位是一次性的——
            //   startFloorTimer 的 setInterval 每秒把时间填回 + 改回 clock-ai 绿色（永动机）。
            //   必须调 stopFloorTimer（clearInterval + 黑色时钟 + 饼图定格 + timing 记录）
            try { if (typeof stopFloorTimer === 'function') stopFloorTimer(null, agent); } catch (_) { }
            if (agent._activeAiDiv) {
                var _capDiv = agent._activeAiDiv;
                _capDiv._renderScheduled = false;
                agent._activeAiDiv = null;
            }
            // ★ 合成 error log → 红框 +「继续任务」链接（abort 路径不写任何 error → 红框永不渲染，
            //   用户只见 qoast 提示却无红框可点，q181 f21 三连事故之一）
            try {
                var _capErrFloor = agent._recoveryOriginFloor || agent._currentFloorNum;
                var _capNow = new Date();
                var _capTs = _capNow.getHours().toString().padStart(2, '0') + ':' + _capNow.getMinutes().toString().padStart(2, '0');
                var _capReason = _capByToolBudget
                    ? _qq('ai.pipeline.stallAbortTool', '工具执行停滞（超 2 小时无进展）已自动终止')
                    : _qq('ai.pipeline.stallAbort', '发送停滞（>20 分钟无进展）已自动终止');                // ★ 单一行写入（旧实现先写旧表再写新表，两份各存一份 = 封顶状态可分叉）
                var _capLog = agent.errLog(_capErrFloor);
                if (_capLog.length === 0) _capLog.push({ time: _capTs, reason: _capReason });
                // ★ 闭环：_error 消息入 conversation（重启后磁盘重建红框，与 onError 同款）
                agent.conversation.push({ role: 'assistant', content: _capReason, _error: true, _floor: _capErrFloor, _errorTime: _capTs });   // ★ 与 errLog 同楼层：否则重启重建的红框会搬家
                if (typeof _renderQuestErrorBox === 'function') _renderQuestErrorBox(agent, null, _capErrFloor);
            } catch (_) { }
            if (qid && typeof _unregisterBuilding === 'function') _unregisterBuilding(qid);
            try { if (window.parent && window.parent.qqqideQoast) window.parent.qqqideQoast.show(_capByToolBudget ? _qq('ai.pipeline.stallAbortToolQoast', '工具执行停滞（超 2 小时无进展）已自动终止，可点击楼层红框「继续任务」恢复') : _qq('ai.pipeline.stallAbortQoast', '发送停滞（>20 分钟无进展）已自动终止，可点击楼层红框「继续任务」恢复'), { type: 'warning', duration: 6000 }); } catch (_) { }
            _chimeSettled('bad');  // ★ 停滞终止 = 异常中断 → bad；_sendTerminated 标记防止 finally 再补一响
            // ★ 2026-09-07 aq 楼层闭环：_capAbort 是 send 永不返回的路径（HTTP/2 死连接踹锁），
            //   finally 可能永不执行 → 此处就地采样定稿（采样在 error 消息 push 之后，峰值含错误行）
            _samplePeakK();
            _refreshAqLine();
        } catch (_) { }
    };
    var _touchCap = function (_isProgress) {
        if (!agent) return;
        // ★ R3: 令牌不符 = 陈旧闭包（新发送已接管）→ 零副作用早退，绝不误清/误臂新发送的租约
        if (agent._capSendToken !== _capToken) return;
        if (agent._capLease && agent._capLease.timer) { try { clearTimeout(agent._capLease.timer); } catch (_) { } }
        agent._capLease = null;
        agent._lastProgressPerf = performance.now();  // clock color: last progress timestamp
        if (_isProgress) agent._toolRenewUsedMs = 0;  // ★ R2: 真实进展 → 续命预算清零重新累计（预算是静默段累计）
        if (!agent._floorCompletedCleanly && !agent._sendTerminated) {
            var _lease = { owner: _capToken, floor: floorNum, timer: null };
            _lease.timer = setTimeout(function () { _capAbort(_lease); }, SEND_CAP_WINDOW_MS);
            agent._capLease = _lease;
        }
    };
     _touchCap();
    try {
        var token = getLoginToken();        // ★ AI 交互遥测（2026-12-30）：真实发出的一轮（不含 compress / recovery）——与楼层分配同一次发送
        if (!isRecovery && !_isCompress) {
            var _aiV = { n: 1 };
            if (_images && _images.length > 0) _aiV.img = _images.length;
            if (typeof _aiVig === 'function') _aiVig(_aiV);
        }
        // ★ V15: compress 楼层强制 tier 4（facts 提取）
        var _actualTier = _isCompress ? TIER_LIST[4] : (selectedTier ? TIER_LIST[selectedTier] : null);        await agent.send(userContent, {
            images: _images,
            token: token,
            // ★ 客户端代执行的结论（例如 E-Flow 的「1」已直接写盘）：作为系统说明跟着这条消息一起进会话
            sysNote: intent.sysNote || '',
            tier: _actualTier,
            noTools: intent.noTools || false,
            // ★ 2026-09-07 aq 楼层闭环：权威开局已采样 → 刷新 aq 行（修正简化估算 ±差，同帧微任务）
            onFloorStart: function () { _refreshAqLine(); },
            onCost: function () {
                _touchCap(true);
                _samplePeakK();   // ★ aq 峰值采样：先采样再落盘（payload 含最新 maxK）
                // ★ 断电保护（2026-08-27）：house 完结（conversation 已 push 完整消息）→ 立即落盘。
                //   旧 5s 定时器按「消息条数」去重——流式/工具执行期间条数不变全部空转，
                //   house 完结后断电窗口可达 5s（深思考 house 内完成的工具结果/回复全丢）。
                //   onCost 每 house 必触发（4 路径均在 push 之后）→ 此处提前写盘与定时器写盘
                //   总次数≈相等（onCost 写完 _lastAutoSaveLen 更新 → 定时器去重跳过），零额外 IO
                if (typeof _saveAgentFloor === 'function') _saveAgentFloor(agent, qid);
            },
            onToolCall: function () { _touchCap(true); },
            onReasoning: function () { _touchCap(true); },  // ★ R2: 思考流 = 真实进展（深思考可超 20min 零 content token——旧实现此期间无任何续命信号）
            onToolResult: function () {
                _touchCap(true);  // ★ R2: 工具完结 = 真实进展（旧实现漏此信号——长工具刚返回、下一请求首字未达时，旧定时器到期会误杀）
                // ★ 断电保护（2026-08-27）：工具结果防抖落盘——工具有副作用（写文件/发布等），
                //   结果丢失 → 恢复后 AI 重发 → 副作用重复执行。防抖 500ms 保证 agent-loop
                //   原子推入（assistant tool_calls + 全部结果，同步无缝隙）完成后才保存
                if (_toolSaveT) clearTimeout(_toolSaveT);
                _toolSaveT = setTimeout(function () {
                    _toolSaveT = null;
                    _samplePeakK();   // ★ aq 峰值采样：工具组原子推入完成后（防抖内），先采样再落盘
                    if (typeof _saveAgentFloor === 'function') _saveAgentFloor(agent, qid);
                }, 500);
            },
            onToken: function (chunk) {
                _touchCap(true);
                if (agent._deferRenderUntilHouse1) {
                    agent._deferRenderUntilHouse1 = false;
                    // ★ Path B: 揭示之前隐藏的楼层（仅在 house 1 到达时展示）
                    if (aiDiv && aiDiv.style.display === 'none') {
                        aiDiv.style.display = '';
                        if (sendType === 'recovery' && agent._aiStartTime && agent._aiTierLabel) {
                            var _tCard2 = cardPool._cards[qid];
                            if (_tCard2 && aiDiv && aiDiv.parentNode) {
                                var _prev2 = aiDiv.previousElementSibling;
                                if (!_prev2 || !_prev2.classList.contains('msg-tier-indicator')) {
                                    var tierEl2 = document.createElement('div');
                                    tierEl2.className = 'msg-tier-indicator';
                                    tierEl2.dataset.fn = String(floorNum);   // ★ aq 归属（_refreshAqLine 校验防跨层误刷）
                                    tierEl2.textContent = (typeof __qqqAqLineText === 'function') ? __qqqAqLineText(agent) : (agent._aiTierLabel + ' · ' + agent._aiStartTime);
                                    aiDiv.parentNode.insertBefore(tierEl2, aiDiv);
                                }
                            }
                        }
                    }
                    // ★ B2: 恢复成功，创建「继续」用户气泡
                    var _recBubbleText = agent._deferredUserText || _qq('ai.recovery.bubble', '继续');
                    agent._deferredUserText = null;
                    var _recBubble = addMessageEl('user', _recBubbleText, qid);   // ★ 归属本意图的卡（否则先在后一个卡里留孤儿）
                    if (_recBubble) {
                        _recBubble._floor = agent._currentFloorNum;
                        if (aiDiv && aiDiv.parentNode) aiDiv.parentNode.insertBefore(_recBubble, aiDiv);
                    }
                    // ★ V14: 持久化粉泡
                    if (!agent._questErrorState) agent._questErrorState = {};
                    if (!agent._questErrorState[floorNum]) agent._questErrorState[floorNum] = { log: [], capped: false, bubbleText: null };
                    agent._questErrorState[floorNum].bubbleText = _recBubbleText;
                    agent._deferredUserEl = null;
                    agent._deferredAiDiv = null;
                    // ★ Path B: house 1 到达 → 立即消除白块 + 底部链接行（重连已成功，不再需要）
                    if (agent._recoveryLinkEl && agent._recoveryLinkEl.isConnected) {
                        var _errBox2 = agent._recoveryLinkEl.parentElement;
                        agent._recoveryLinkEl.remove();
                        agent._recoveryLinkEl = null;
                        agent._stateMeta.recoveryLinkEl = null;  // ★ 2026-08-17: 同步清真理源防断引用
                        if (_errBox2 && _errBox2.classList.contains('msg-quest-error')) {
                            _errBox2._continueLink = null;  // ★ 2026-08-17: 清 box 缓存防重建死链接
                            var _lastRow2 = _errBox2.querySelector('.qe-row:last-of-type');
                            if (_lastRow2) _lastRow2.style.borderBottom = 'none';
                        }
                    }
                    // ★ Path B: 不在此封顶 — onToken 只揭示，_finishRecovery(true) 独家 cap
                    if (typeof _startAllTxtStream === 'function') _startAllTxtStream(aiDiv, _allTxtPathLocal, agent, floorNum, '', '');
                    if (typeof updateGuideBtn === 'function') updateGuideBtn();
                    if (typeof updateQueueBtn === 'function') updateQueueBtn();
                    scrollToBottom(true);
                }
                // ★ 2026-10-03 根治（q359 f43 实锤）：渲染标记必须打在「真实渲染目标」上——_doStreamRender 永远渲染
                //   agent._activeAiDiv；旧式「闭包 aiDiv 只要 isConnected 就优先」在换面板后仍选旧卡的隐藏 div
                //   （卡片切走仅 display:none，isConnected 恒真）→ 脏标记/调度落在旧 div、渲染读新 div（不脏）→ 双方
                //   各自空转、屏幕自卡重建起彻底静默（终稿永不上屏）。新序：agent 绑定且属于本楼层者优先。
                var _targetDiv = (agent._activeAiDiv && agent._activeAiDiv._contentWrap && (agent._activeAiDiv._floor === floorNum || agent._activeAiDiv === aiDiv))
                    ? agent._activeAiDiv
                    : ((aiDiv && aiDiv.isConnected) ? aiDiv : (agent._activeAiDiv || aiDiv));
                if (!_targetDiv) {
                    agent._streamingContent = (agent._streamingContent || '') + chunk;
                    return;
                }
                // ★ B 重构：流式状态写 agent，非 aiDiv
                agent._streamBuf = (agent._streamBuf || '') + chunk;
                agent._streamFullText = (agent._streamFullText || '') + chunk;
                agent._streamParas = agent._streamParas || [];
                if (typeof agent._streamSplitCursor !== 'number') agent._streamSplitCursor = 0;
                if (agent._streamCodeFenceOpen) {
                    var _allFences = agent._streamBuf.match(/^```/gm);
                    var _allFc = _allFences ? _allFences.length : 0;
                    if (_allFc % 2 === 0 && _allFc > 0) {
                        if (agent._streamBuf.trim()) agent._streamParas.push(agent._streamBuf);
                        agent._streamBuf = '';
                        agent._streamSplitCursor = 0;
                        agent._streamCodeFenceOpen = false;
                    } else {
                        _targetDiv._dirty = true;
                        if (!_targetDiv._renderScheduled) {
                            _targetDiv._renderScheduled = true;
                            var _rd = agent._streamFirstRenderDone ? 1000 : 16; agent._streamFirstRenderDone = true;
                            setTimeout(function () { doStreamRender(agent); }, _rd);
                        }
                        return;
                    }
                }
                var _newRegion = agent._streamBuf.slice(agent._streamSplitCursor);
                var _lookback = agent._streamBuf.lastIndexOf('\n\n', agent._streamSplitCursor - 1);
                var _scanStart = _lookback >= 0 ? _lookback + 2 : 0;
                var _scanText = agent._streamBuf.slice(_scanStart);
                var parts = _scanText.split('\n\n');
                var _safeParas = [];
                var _stopped = false;
                for (var pi = 0; pi < parts.length - 1; pi++) {
                    var _part = parts[pi];
                    var _fenceCount = (_part.match(/^```/gm) || []).length;
                    if (_fenceCount % 2 === 0) {
                        if (_part.trim()) _safeParas.push(_part);
                    } else {
                        agent._streamBuf = parts.slice(pi).join('\n\n');
                        agent._streamSplitCursor = _scanStart + parts.slice(0, pi).join('\n\n').length + (pi > 0 ? 2 : 0);
                        agent._streamCodeFenceOpen = true;
                        _stopped = true;
                        break;
                    }
                }
                if (!_stopped) {
                    agent._streamSplitCursor = agent._streamBuf.length - (parts[parts.length - 1] || '').length;
                }
                for (var _sp = 0; _sp < _safeParas.length; _sp++) { agent._streamParas.push(_safeParas[_sp]); }
                _targetDiv._dirty = true;
                if (!_targetDiv._renderScheduled) {
                    _targetDiv._renderScheduled = true;
                    var _rd2 = agent._streamFirstRenderDone ? 1000 : 16; agent._streamFirstRenderDone = true;
                    setTimeout(function () { doStreamRender(agent); }, _rd2);
                }
                if (_activeAgent === agent && !_scrollPending) {
                    _scrollPending = true;
                    requestAnimationFrame(function () { scrollToBottom(); _scrollPending = false; });
                }
            },
            onDone: async function (content, timing) {
                if (agent._deferRenderUntilHouse1) {
                    agent._deferRenderUntilHouse1 = false;
                    agent._stateMeta.deferRenderUntilHouse1 = false;  // ★ 2026-08-17: 同步 _stateMeta
                    // ★ Path B: 揭示之前隐藏的楼层（仅在 house 1 到达时展示）
                    if (aiDiv && aiDiv.style.display === 'none') {
                        aiDiv.style.display = '';
                        if (sendType === 'recovery' && agent._aiStartTime && agent._aiTierLabel) {
                            var _tCard2 = cardPool._cards[qid];
                            if (_tCard2 && aiDiv && aiDiv.parentNode) {
                                var _prev2 = aiDiv.previousElementSibling;
                                if (!_prev2 || !_prev2.classList.contains('msg-tier-indicator')) {
                                    var tierEl2 = document.createElement('div');
                                    tierEl2.className = 'msg-tier-indicator';
                                    tierEl2.dataset.fn = String(floorNum);   // ★ aq 归属（_refreshAqLine 校验防跨层误刷）
                                    tierEl2.textContent = (typeof __qqqAqLineText === 'function') ? __qqqAqLineText(agent) : (agent._aiTierLabel + ' · ' + agent._aiStartTime);
                                    aiDiv.parentNode.insertBefore(tierEl2, aiDiv);
                                }
                            }
                        }
                    }
                    // ★ B2: 恢复成功，创建「继续」用户气泡
                    var _recBubbleText = agent._deferredUserText || _qq('ai.recovery.bubble', '继续');
                    agent._deferredUserText = null;
                    var _recBubble = addMessageEl('user', _recBubbleText, qid);   // ★ 归属本意图的卡（否则先在后一个卡里留孤儿）
                    if (_recBubble) {
                        _recBubble._floor = agent._currentFloorNum;
                        if (aiDiv && aiDiv.parentNode) aiDiv.parentNode.insertBefore(_recBubble, aiDiv);
                    }
                    // ★ V14: 持久化粉泡
                    if (!agent._questErrorState) agent._questErrorState = {};
                    if (!agent._questErrorState[floorNum]) agent._questErrorState[floorNum] = { log: [], capped: false, bubbleText: null };
                    agent._questErrorState[floorNum].bubbleText = _recBubbleText;
                    agent._deferredUserEl = null;
                    agent._deferredAiDiv = null;
                    // ★ Path B: 封顶由 _finishRecovery(true) 独家负责（onDone 提前 cap 会导致 double-cap → fallback 误伤 recovery 楼层 → 空红框刀疤）
                    if (typeof _startAllTxtStream === 'function') _startAllTxtStream(aiDiv, _allTxtPathLocal, agent, floorNum, '', '');
                    if (typeof updateGuideBtn === 'function') updateGuideBtn();
                    if (typeof updateQueueBtn === 'function') updateQueueBtn();
                    scrollToBottom(true);
                }
                if (aiDiv) aiDiv._floorCompleted = true;
                aiDiv._renderScheduled = false;
                // ★ 2026-10-03 根治（同 onToken）：终稿渲染必须打进「agent 绑定且属于本楼层」的 div
                //   （旧式在换面板后会把终稿写进旧卡的隐藏 div → 屏幕永远看不到最终回复，q359 f43 实锤）
                var _targetDiv2 = (agent._activeAiDiv && agent._activeAiDiv._contentWrap && (agent._activeAiDiv._floor === floorNum || agent._activeAiDiv === aiDiv))
                    ? agent._activeAiDiv
                    : ((aiDiv && aiDiv.isConnected) ? aiDiv : (agent._activeAiDiv || aiDiv));
                if (_targetDiv2 && _targetDiv2._contentWrap) {
                    _targetDiv2._guideMode = false;
                    // ★ C 重构：content = API 完整回复 = 唯一权威真理源
                    //   流式阶段（onToken→_doStreamRender）仅为实时预览。
                    //   _contentWrap 仅含 AI 段落，aq1/时钟/A1/A4 均在外部，零副作用。
                    //   不再做 _buf/_paras flush、尾段补丁、textContent 对比——全删。                    if (_targetDiv2._lastParaEl) { _targetDiv2._lastParaEl.remove(); _targetDiv2._lastParaEl = null; }
                    // ★ 楼层动作（复制/分享）取的恒是真 Markdown：终稿 content = 唯一权威真理源
                    //   （旧式：流式楼层从未持有 _rawMarkdown → 复制/分享只剩 textContent 兑底，丢格式）
                    if (content && typeof content === 'string' && content.trim()) {
                        _targetDiv2._rawMarkdown = (_targetDiv2._firstHouseDone && _targetDiv2._rawMarkdown)
                            ? (_targetDiv2._rawMarkdown + '\n\n' + content)
                            : content;
                        _targetDiv2._fullText = _targetDiv2._rawMarkdown;
                    }
                    if (content && typeof content === 'string' && content.trim()) {
                        var _rendered = renderMarkdown(content);
                        if (_targetDiv2._firstHouseDone) {
                            // ★ V12：多 house 楼层 — 追加分隔条 + 新内容，不复写前面 house
                            var _sep = document.createElement('div');
                            _sep.className = 'msg-flow-house-sep';
                            _targetDiv2._contentWrap.appendChild(_sep);
                            var _newDiv = document.createElement('div');
                            _newDiv.innerHTML = _rendered;
                            _targetDiv2._contentWrap.appendChild(_newDiv);
                        } else {
                            _targetDiv2._contentWrap.innerHTML = _rendered;
                            _targetDiv2._firstHouseDone = true;
                        }
                    }
                    // ★ 方案 C：仅首 house 恢复引导块（后续 house 引导块已存在，_restoreGuideBlocksToContentWrap 内置去重）
                    if (typeof _restoreGuideBlocksToContentWrap === 'function') {
                        _restoreGuideBlocksToContentWrap(_targetDiv2._contentWrap, agent.conversation, floorNum);
                    }
                    // ★ 本地路径链接机：最终回复正文滴本地路径 → 可点击 Roam 定位（幂等）
                    try { if (typeof window.linkifyLocalPaths === 'function') window.linkifyLocalPaths(_targetDiv2._contentWrap); } catch (_eLp2) { }
                    // ★ 存在性探针（AI 最终回复权威渲染点）：确认存在才显链，不存在立即还原纯文本
                    try { if (typeof window.probeLocalPathLinks === 'function') window.probeLocalPathLinks(_targetDiv2._contentWrap); } catch (_ePr2) { }

                    _targetDiv2._dirty = false;
                    _targetDiv2._renderScheduled = false;
                    // ★ C 重构：innerHTML 已覆盖，清 agent 流状态防 _a4BuildCompleteFloorPayload DOM flush 重复追加
                    agent._streamBuf = '';
                    agent._streamParas = [];
                    agent._streamSplitCursor = 0;
                    agent._streamCodeFenceOpen = false;
                    agent._streamRenderedCount = 0;
                    agent._streamFullText = '';
                    agent._streamFirstRenderDone = false;
                }
                agent._floorCompletedCleanly = true;
                agent._floorTiming = timing;
                agent._floorOnErrorCalled = false;
                // ★ Clear building floor state (was never cleared after onDone,
                //   causing switchQuest to treat capped floor as still-building →
                //   card cleared & reloaded on re-switch → first-render DOM lost)                var _cardDone = cardPool._cards[qid];
                if (_cardDone && _cardDone.buildingFloor === floorNum) {
                    _cardDone.buildingFloor = null;
                    if (aiDiv) aiDiv.classList.remove('card-building');
                }
                // 朗读排队：这条回复点过朗读但还没写完 → 终稿已上屏，现在开读
                try { if (window.qqqSpeak && window.qqqSpeak._onFloorDone) window.qqqSpeak._onFloorDone(aiDiv, _targetDiv2); } catch (_spk) { }
                if (typeof _finalizeAllTxt === 'function') await _finalizeAllTxt(aiDiv, _allTxtPathLocal, agent, floorNum, timing);
                // ★ onDone 强制刷新 A1 第二行（FILE/ROW），防 all.txt 轮询漏掉
                if (aiDiv && aiDiv._a1Block && typeof _updateA1Row2 === 'function') {
                    try { _updateA1Row2(aiDiv._a1Block, agent, true); } catch (_) { }
                }
                if (typeof stopFloorTimer === 'function') stopFloorTimer(timing, agent);
                // ★ 先落状态再刷新（按钮从真理源推导）：若先刷新后置 done 会瞬现 Stop 残帧
                agent._streaming = false;
                agent.setStopState('done');
                setStreaming(false, agent);
                // ★ 每层完工后保存 quest 元数据（currentFloorNum / passbyBase 等），
                //   防重启时元数据缺失导致 _restoreAgentFromStore 无法正确恢复基线
                // ★ 落盘目标 = 本楼层自己的 agent/楼层号（面板全局指针在后台任务并行时不可信）
                if (typeof saveQuestData === 'function') {
                    // ★ 禁静默：元数据落盘失败必须留痕（旧实现 .catch(()=>{}) 全吞）
                    saveQuestData(agent, floorNum).catch(function (_sdErr) {
                        var _sdMsg = (_sdErr && _sdErr.message) || String(_sdErr);
                        try { if (agent && typeof agent._writeFileLog === 'function') agent._writeFileLog('⚠ quest meta save failed q=' + qid + ' f=' + floorNum + ': ' + _sdMsg); } catch (_) { }
                        try { if (window.__crashNet) window.__crashNet.log({ kind: 'quest-meta-save-failed', q: qid, f: floorNum, err: _sdMsg }); } catch (_) { }
                    });
                }
                if (typeof _unregisterBuilding === 'function') _unregisterBuilding(qid);
                if (typeof updateQueueBtn === 'function') updateQueueBtn();
                if (typeof updateGuideBtn === 'function') updateGuideBtn();
                if ($guideBtn) $guideBtn.disabled = false;
            },
            onError: function (msg) {
                if (agent._floorOnErrorCalled) return;
                agent._floorOnErrorCalled = true;                try {
                    if (aiDiv) {
                        aiDiv._renderScheduled = false;
                        aiDiv._dirty = false;
                        aiDiv._guideMode = false;
                        if (aiDiv._lastParaEl) { aiDiv._lastParaEl.remove(); aiDiv._lastParaEl = null; }
                    }
                    if (typeof _unregisterBuilding === 'function') _unregisterBuilding(qid);
                    // ★ 错误归属恒「本楼层的 agent」：红框数据 / 会话消息 / 红框 DOM 一律落在 agent
                    //   自己的卡上，与面板此刻显示谁无关。旧实现按面板指针分成两套：指针一漂，后台楼的
                    //   错误就只剩半截状态（无红框、无「继续任务」入口、fatal 态不落）——前台任务报错
                    //   也可能因为用户正看着别的 quest 而丢掉红框。
                    if (aiDiv && aiDiv._floorCompleted) {
                        // 迟到错误（楼层已完结）→ 只复位流式态，不追加错误记录
                        agent._streaming = false;
                        setStreaming(false, agent);
                        return;
                    }
                    var _now = new Date();
                    var _ts = _now.getHours().toString().padStart(2, '0') + ':' + _now.getMinutes().toString().padStart(2, '0');
                    // ★ 恢复中：错误归因到原始 fatal 楼层，非新楼层
                    var _errFloorNum = agent._recoveryOriginFloor || agent._currentFloorNum;
                    // ★ 单一行写入（唯一存储 agent._rt.errors；旧实现同时写两张表，两份会分叉）
                    agent.errLog(_errFloorNum).push({ time: _ts, reason: msg });
                    // ★ 闭环恢复: 同步写入 _error 消息到 conversation（重启后磁盘重建）
                    agent.conversation.push({
                        role: 'assistant',
                        content: msg,
                        _error: true,
                        _floor: _errFloorNum,   // ★ 与红框同一楼层号（恢复楼失败也垒到 origin 红框）——旧写 _currentFloorNum，重启后红框搬到新楼层且永不回收
                        _errorTime: _ts  // ★ V9 fix: 时间戳持久化，重启后红框显示精确时间
                    });
                    agent._deferredUserEl = null;
                    agent._deferredAiDiv = null;
                    agent._deferRenderUntilHouse1 = false;
                    agent._stateMeta.deferRenderUntilHouse1 = false;  // ★ 2026-08-17: 同步 _stateMeta 真理源
                    _renderQuestErrorBox(agent, null, _errFloorNum);
                    var _errTxtPath = (aiDiv && aiDiv._allTxtPath) || agent._allTxtPath;
                    if (_errTxtPath && agent._houses && agent._houses.length > 0) {
                        try { if (typeof _forceFlushAllTxt === 'function') _forceFlushAllTxt(agent, _errTxtPath); } catch (_) { }
                    }
                    // ★ 治根：失败清理 buildingFloor（防切回时 switchQuest 因 buildingFloor!==null
                    //   清空卡片 → restore 读空数据 → fatal）
                    var _errCard = cardPool && cardPool._cards[qid];
                    if (_errCard && _errCard.buildingFloor === floorNum) {
                        _errCard.buildingFloor = null;
                        var _errAiEl = _errCard.floorDOM && _errCard.floorDOM[floorNum] ? _errCard.floorDOM[floorNum].aiEl : null;
                        if (_errAiEl) _errAiEl.classList.remove('card-building');
                    }
                    _stopAllTxtStream(agent);
                    // ★ 失败黑钟：多目标全集变黑（详 panel-clock「楼层时钟多目标集」）
                    if (typeof _blackenFloorClockEls === 'function') { try { _blackenFloorClockEls(agent); } catch (_) { } }
                    // ★ 收官：清钟 + 定格 + 记一条 floorTimings（保留错误原文供悬停展示）
                    stopFloorTimer(null, agent);
                    if (agent._lastFloorTimingRecord) agent._lastFloorTimingRecord.error = msg;
                    agent._streaming = false;
                    setStreaming(false, agent);
                    if (typeof updateQuestTofu === 'function') updateQuestTofu();
                    // ★ 永不锁按钮
                } catch (_oe) { console.warn('[onError] inner:', _oe); }
            }
        });
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            if (agent) {
                agent._deferredUserEl = null;
                agent._deferredAiDiv = null;
                agent._deferRenderUntilHouse1 = false;
            }
            addMessageEl('error', err.message || 'Unknown error', qid);
            if (agent) {
                agent._floorFatal = true;
                agent.setStopState('fatal');
                if (!agent._floorOnErrorCalled) {
                    agent.conversation.push({
                        role: 'assistant',
                        content: 'Send failed: ' + (err.message || 'Unknown error'),
                        _error: true,
                        _floor: agent._ctx.totalFloors
                    });
                }                if (qid && typeof _saveAgentQuestData === 'function') {
                    _saveAgentQuestData(qid, agent, agent._currentFloorNum).catch(function (_feErr) {
                        try { if (typeof agent._writeFileLog === 'function') agent._writeFileLog('⚠ send-fail save failed q=' + qid + ' f=' + (agent._currentFloorNum || 0) + ': ' + ((_feErr && _feErr.message) || _feErr)); } catch (_) { }
                    });
                }
            }
            if ($guideBtn) $guideBtn.disabled = true;
            if ($queueBtn) $queueBtn.disabled = true;
        }
    } finally {
        // ★ 世代守卫：这次发送已被强制结算作废 / 已被下一次发送接替 → 不得收口（会把新楼层的 sending 打回）
        if (agent && (agent._sendGen || 0) !== _mySendGen) { return; }
        // ★ 未送达引导交还用户（禁静默丢失）：agent 在楼层收口时若把未消费引导挂成 _guideUndelivered，
        //   原文回填编辑条 + 显式提示。归属校验：仅当本面板正显示该 quest 时回填（防跨 quest 污染）；
        //   不匹配则保留在该 agent 上，等它自己所属面板下次收口时再交付。
        try {
            if (agent && agent._guideUndelivered) {
                var _gd = agent._guideUndelivered;
                if (qid && qid === questActiveId) {
                    agent._guideUndelivered = null;
                    // ★ 输入框空着 → 直接回填；已有一半草稿 → 前置（禁静默丢原话，也禁覆盖用户正在写的字）
                    if (_gd.text && typeof $input !== 'undefined' && $input) {
                        var _gcDraft = String($input.value || '');
                        $input.value = _gcDraft.trim() ? (_gd.text + '\n\n' + _gcDraft) : _gd.text;
                        if (typeof autoResizeInput === 'function') { try { autoResizeInput(); } catch (_ar) { } }
                        try { if ($input._resetUndo) $input._resetUndo(); } catch (_u) { }
                        try { $input.focus(); } catch (_f) { }
                        if (typeof _scheduleDraftSave === 'function') { try { _scheduleDraftSave(true); } catch (_sd) { } }
                    }
                    try {
                        if (window.parent && window.parent.qqqideQoast) {
                            // 原因随未送达账走：用户点停止 ≠ 楼层自然结束（#5：假原因也算 bug）
                            var _gqKey = (_gd.reason === 'user_stop') ? 'ai.guideUserStopped' : 'ai.guideFloorEnded';
                            var _gqFb = (_gd.reason === 'user_stop') ? '已停止，本次引导未送达' : '楼层已结束，本次引导未送达';
                            window.parent.qqqideQoast.show(_qq(_gqKey, _gqFb), { type: 'warning', duration: 6000 });
                        }
                    } catch (_o) { }
                }
            }
        } catch (_gu) { }
        // ★ 楼层尘埃落定音效：主链唯一汇聚出口——正常建完（_floorCompletedCleanly）→ ok endfloor；
        //   异常/用户停止/静默终止 → bad endfloor；_sendTerminated（停滞看门狗已响 bad）跳过防双响
        try { _chimeTrace('finally cleanly=' + !!(agent && agent._floorCompletedCleanly) + ' term=' + !!(agent && agent._sendTerminated)); } catch (_) { }
        if (!(agent && agent._sendTerminated)) _chimeSettled(agent && agent._floorCompletedCleanly ? 'ok' : 'bad');
        // ★ 2026-09-07 aq 楼层闭环定稿：任意终结路径汇聚点——压缩前最后一次采样（峰值）+ aq 行定格
        //   必须位于 _saveAgentQuestData 之前（payload 含 maxK）且早于 _activeAiDiv 清空（尾部）
        _samplePeakK();
        _refreshAqLine();
        // ★ R3 租约清除（归属校验——陈旧闭包迟到的 finally 绝不误清新发送的租约；随后释放令牌）
        if (agent && agent._capSendToken === _capToken) {
            if (agent._capLease && agent._capLease.timer) { try { clearTimeout(agent._capLease.timer); } catch (_) { } }
            agent._capLease = null;
            agent._capSendToken = null;
        }
        if (agent && qid && agent._floorCompletedCleanly) {
            // ★ 终局落盘 + 读回校验（all.json 不在盘 = 整层楼隐形，见 panel-quest-persist._saveFloorVerified）
            try { if (typeof _saveFloorVerified === 'function') await _saveFloorVerified(qid, agent, agent._currentFloorNum); else await _saveAgentQuestData(qid, agent, agent._currentFloorNum); } catch (_) { }
            // ★ V12: 楼层完结 → 自动重组背包（原地追加饼干 + DE，零 splice，前缀缓存命中）
            //    必须在 _saveAgentQuestData 之后运行！压缩会从 conversation 中删除原楼层消息，
            //    若先压缩再保存 → all.json 丢失全部 assistant 消息 → search_quest 显示 (no answer)
            //    + 重启后 ai_html 空 → 屏幕只剩「工具执行完毕」。
            if (typeof agent._rebuildBackpack === 'function') {
                try { await agent._rebuildBackpack(); } catch (_) { /* 压缩失败不阻断楼层完结 */ }
            }
            // ★ 完结密封（2026-08-08 F10 根因）：压缩后 conversation 已截短（仅 Z+biscuit），
            //   任何后续保存（双发送 finally 交错 / auto-save 并发）都会 slice 出空 conversation
            //   覆盖完整保存 → 磁盘 conv=0 → 楼层"只剩气泡"（q169 f10/f12/f14 事故）。
            //   密封后禁止再写该楼层 all.json（ctx.json 照常）。
            if (!agent._floorSealed) agent._floorSealed = {};
            agent._floorSealed[agent._currentFloorNum] = true;
            // ★ ctx 已迁至 ctx.json（B 方案）。D 路径兜底：ctx.json 损坏时 _rebuildBackpack 自愈。
            if (typeof _writeCtxJson === 'function') {
                try { await _writeCtxJson(qid, agent._ctx); } catch (_) { }
            }
            // ★ 2026-08-23: 自动压缩机器 postFloor 主入口（compress-machine.js 三档机器）
            //   medium = editOnly 一锅端（收益 ≥64K）/ full = 阈值减半 + onlyFacts（G1-G5 守卫在机器内）
            try {
                if (window.__qqqCompressMachine && window.__qqqCompressMachine.maybeAutoCompress) {
                    await window.__qqqCompressMachine.maybeAutoCompress(agent, qid);
                }
            } catch (_) { }
        }
        if (agent && qid && !agent._floorCompletedCleanly && (agent._stopState === 'sending' || agent._floorFatal)) {
            try { if (typeof _saveFloorVerified === 'function') await _saveFloorVerified(qid, agent, agent._currentFloorNum); else await _saveAgentQuestData(qid, agent, agent._currentFloorNum); } catch (_) { }
        }
        if (typeof _stopAllTxtStream === 'function') _stopAllTxtStream(agent);
        if (agent && agent._floorTimerId) { clearInterval(agent._floorTimerId); agent._floorTimerId = null; }
        // ★ Stop 兜底计时解除：send 自然收尾已到达 → 无需强杀（迟到 fire 自带 stopping 守卫，双保险）
        if (agent && agent._stopHealTimer) { try { clearTimeout(agent._stopHealTimer); } catch (_) { } agent._stopHealTimer = null; }
        if (agent && agent._stopState === 'stopping') {
            if (typeof stopFloorTimer === 'function') stopFloorTimer(agent._floorTiming || { networkMs: 0, aiMs: 0, otherMs: 0 }, agent);
            // ★ 先落状态再刷新（按钮从真理源推导）：顺序倒置会瞬现 'Stop...' 残帧
            agent._streaming = false;
            agent.setStopState('idle');
            setStreaming(false, agent);
            if (qid) { try { if (typeof _saveFloorVerified === 'function') await _saveFloorVerified(qid, agent, agent._currentFloorNum); else await _saveAgentQuestData(qid, agent, agent._currentFloorNum); } catch (_) { } }
            agent._stopCtrl = null;
        }
        if (agent) {
            if (agent._activeAiDiv) {
                // ★ 楼层终结收尾兜底（多目标版）：全副本变黑 + 定格时长；未走 stopFloorTimer 的收尾
                //   路径（headless 等）在此补记完结时刻——幂等，正常收官后再跑一遍零差异
                if (typeof _blackenFloorClockEls === 'function') { try { _blackenFloorClockEls(agent); } catch (_) { } }
                agent._activeAiDiv._renderScheduled = false;
                agent._activeAiDiv = null;
            }
        }
        if (agent && !agent._floorCompletedCleanly && agent._stopState === 'sending' && !agent._floorOnErrorCalled) {
            agent._streaming = false;
            console.log('[pipeline] floor ended headless');
            if (qid && typeof _unregisterBuilding === 'function') _unregisterBuilding(qid);
            // ★ 2026-10-03 根治：headless 终结必须落终态——旧实现裸 return 把 _stopState 永久卡在
            //   'sending'（此后 Enter/发送按钮/队列排水全部静默拒绝 = 死锁）+ _queueBusy 可能卡 true
            //   （排水永塞）。补终态 + 解锁 + 按钮刷新。
            agent._queueBusy = false;
            try { agent.setStopState('idle'); } catch (_) { }
            try { setStreaming(false, agent); } catch (_) { }
            return;
        }        if (agent) { agent._streaming = false; }
        if (qid && typeof _unregisterBuilding === 'function') _unregisterBuilding(qid);
        // ★ 排水锁按 quest 持有（agent._queueBusy）——后台任务不得刷前台的锁
        if (agent) agent._queueBusy = false;
        // ★ 链执行器 .then 已复位 _chainBusy，排水 sendMessage → _enqueueSend 追加链尾串行执行
        // ★ 排水（2026-08-20 修订）：自动暂停已整体废除（队列直通发送不触碰编辑框，
        //   草稿保护无存在必要）——仅人工暂停（_queuePausedManual）阻止排水。
        // ★ 2026-09-06: fatal 态不排水（网络中断实锤：fatal 后立即排水 → 下一条 shift 出队 →
        //   fatal 闸门拦截 → 消息永久丢失）。待命队列，等用户点红框恢复成功后此条件自然放行续发。
        // ★ 2026-10-14 根治（后台 quest 完成不续发队列）：守卫恒读「本任务 agent」自身字段——
        //   旧实现经 _queue/_queuePaused 访问器 + _activeAgent===agent 判定，二者全部解析到面板
        //   当前 quest：任务被切到后台后完成时守卫恒 false → 队列永不接续（消息原地变僵尸）。
        //   排水仍经 _triggerQueueSend(qid, agent) 显式目标路径直入该 quest 链（_enqueueSend）。
        if (agent && agent._queue && agent._queue.length > 0 && !agent._queuePaused && agent._stopState !== 'fatal') {
            // ★ 2026-10-03：显式携目标 quest + 队列来源 agent——后台任务（qid ≠ 面板活跃 quest）排水
            //   必须发给运行任务的 quest（旧实现经 sendMessage 用面板 questActiveId → 消息发进错误 quest）
            _triggerQueueSend(qid, agent);
        }
        // ★ 无条件同步按钮 UI：无论正常完成/停止/报错，finally 做最后一次按钮刷新
        //   （setStreaming 内部含 updateGuideBtn；外观恒从面板真身推导，后台任务也可安全调用）
        setStreaming(false, agent);
    }

    return { questId: qid, agent: agent, floorNum: floorNum, aiDiv: aiDiv };
}
