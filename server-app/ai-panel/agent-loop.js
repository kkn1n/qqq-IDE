// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// agent-loop.js — 核心 Agentic 循环
// 从 q3/ai/src/agent.js 移植，适配 Shell v2
//
// 流程：
//   1. 构建请求体（含工具定义 + 服务端 guard 甲壳 + 客户端规则）
//   2. SSE 流式解析：区分 content / tool_calls / billing
//   3. 若响应含 tool_calls → 并行执行工具 → 结果推入对话 → 回到步骤 1
//   4. 若响应含 content → 展示给用户，结束
//   5. 最多 200 次迭代，超限强制要求最终回答
//
// 回调：
//   onToken(content)       — 流式文本增量
//   onReasoning(reasoning) — 思考过程增量
//   onToolCall(call)       — 工具调用开始
//   onToolResult(name, result, truncated) — 工具结果
//   onDone(content)        — 最终完成
//   onError(message)       — 错误
// ============================================================================

// ---- 依赖：由 index.html 中的 <script> 标签加载顺序保证 -// system-prompt.js  → GATEWAY_URL, TIER_PRO_PRO
// tools.js          → TOOL_DEFINITIONS, TOOL_CATEGORY, executeTool, getTools
// agent-envelope.js → _utf8Trunc, EnvelopeStripper
//
// ★ 已拆分模块（2026-06 重构）：
//   agent-envelope.js — 信封剥离 + UTF-8 截断
//   agent-gateway.js  — 网关调用（双线路 + 重试 + 故障切换）
//   agent-sse.js      — SSE 流解析 + 文本工具调用回生
//   agent-vision.js   — 视觉预分析（图像→文本→推理）
//   agent-exec.js     — 并行工具执行引擎 + 分层调度
//   agent-context.js  — 上下文压缩引擎（三专家架构）

var AgentLoop = (function () {
    'use strict';

    // ---- AgentLoop 构造函数 ----
    function AgentLoop(opts) {
        this.conversation = [];        // [{role, content, tool_calls?, tool_call_id?}]
        this.abortController = null;
        this._log = opts.log || function () { };
        this.log = this._log;          // alias for context engine
        // ★ 文件日志：写入 _qqq/new_log/ 目录（持久化诊断，不依赖 Console）
        this._fileLogBuffer = [];
        this._fileLogTimer = null;
        var _self = this;
        // ★ 全局日志开关：window.__qqq_file_log = false 可关闭所有文件日志
        if (typeof window !== 'undefined' && window.__qqq_file_log === undefined) {
            window.__qqq_file_log = true;  // 默认开启
        }
        this._writeFileLog = function (msg) {
            if (typeof window !== 'undefined' && window.__qqq_file_log === false) return;
            _self._fileLogBuffer.push(new Date().toISOString() + ' ' + msg);
            if (_self._fileLogBuffer.length > 20) {
                _self._flushFileLog();
            } else if (!_self._fileLogTimer) {
                _self._fileLogTimer = setTimeout(function () { _self._flushFileLog(); }, 10000);
            }
        };
        this._flushFileLog = function () {
            if (_self._fileLogTimer) { clearTimeout(_self._fileLogTimer); _self._fileLogTimer = null; }
            if (_self._fileLogBuffer.length === 0) return;
            var lines = _self._fileLogBuffer.join('\n') + '\n';
            _self._fileLogBuffer = [];
            try {
                var today = new Date().toISOString().slice(0, 10);
                var root = (typeof questStore !== 'undefined' && questStore.getProjectRoot) ? questStore.getProjectRoot() : null;
                if (!root) return;
                var logDir = root.replace(/\\/g, '/') + '/_qqq/new_log';
                var logPath = logDir + '/agent-' + today + '.log';
                var bridge = window.parent && window.parent.qqqideBridge;
                if (bridge && bridge.fs) {
                    // ★ 真追加：优先用 append，不支持则降级为 read+write
                    if (typeof bridge.fs.append === 'function') {
                        bridge.fs.append(logPath, lines).catch(function () { });
                    } else {
                        bridge.fs.read(logPath).then(function (old) {
                            bridge.fs.write(logPath, (typeof old === 'string' ? old : '') + lines);
                        }).catch(function () {
                            bridge.fs.write(logPath, lines);
                        });
                    }
                }
            } catch (_) { /* 静默降级：文件日志失败不影响主流程 */ }
        };
        // 上下文引擎
        this._compressAttemptedThisFloor = false;
        this._ctx = { narrative: '', facts: [], totalFloors: 0, lastCompressedFloor: 0, floorArchives: [], biscuitLines: [] };
        this._compactTraces = [];  // 埋点日志（最近 10 条）

        // 计费
        this._floorCostWge = 0;
        this._floorListWge = 0;
        this._floorListMiss = false;
        this.totalCostGe = 0;
        this._lastCostDisplay = '0';
        this._lastApiPromptTokens = 0;  // 初始化清零，避免残留旧 quest 数值
        this._lastApiTotalTokens = 0;    // API 返回的 total_tokens（prompt+completion 精确值）
        this._lastApiCompletionTokens = 0; // API 返回的 completion_tokens（独立展示用）
        this._accumulatedCompletionTokens = 0; // 累计 completion_tokens（跨所有 house，用于面板展示）
        this._lastTier = null;           // 最近一次使用的 AI 等级（压缩复用它）
        // 视觉缓存: MD5(base64) → {description, ge_cost}
        this._visionCache = new Map();
        this._visionCostWge = 0;
        this._visionListWge = 0;
        this._visionListMiss = false;
        this._visionBillingRequestId = 0;
        // 计费 flush
        this._floorId = '';
        this._currentFloorSummary = '';
        // 楼层内 house 追踪
        this._houses = [];
        this._houseIndex = 0;
        // 持久化 rules 注入（永不压缩，版本追踪）
        this._persistentCount = 0;
        this._rulesVersion = '';
        // ★ 未可变楼层元数据（铁律：保存/恢复都用此信息，不依赖 _ctx.totalFloors 推导）
        this._currentFloorNum = null;
        this._floorMeta = {};
        // 引导注入（不中断楼层，立即让 AI 回复确认）
        // ★ 引导窗口 = 楼层寿命（铁律）：_guidePending/_guideMessage 只在「所属楼层仍在跑」期间有效。
        //   楼层任何形态的收口（用户 Stop / 正常完结 / fatal / headless / 异常）都必须就地关闭窗口，
        //   未消费的引导按「未送达」收口（原文交还 UI），绝不允许跨楼层存活。
        this._guidePending = false;
        this._guideMessage = '';
        this._guideFloor = 0;           // 归属楼层戳（与 _currentFloorNum 比对，失配即拒绝消费）
        this._abortedByGuide = false;
        this._deferredFinalMsg = null;  // 引导中断时暂存的最终回复
        this._guideUndelivered = null;  // { text, floor, reason } → 由楼层面板回填编辑条（禁静默丢失）
        // ★ 确认回合在飞表：{ text, floor, startedAt }
        //   确认回合一开始就把原文从 _guideMessage 转走（防本回合其它分支二次消费），await 期间
        //   原文只活在这个字段里。旧实现无此表 → 用户在 await 中点 Stop，收口机什么都看不到，
        //   原文既不进会话也不回填输入框（#5：会话没有 / 输入框空 / 原因还写成「超时」）。
        this._guideInFlight = null;
        // ★ 楼层看门狗四个平行布尔 → 已归并进楼运行态 _rt.floor（见下方定义，唯一存储）
        // ★ 流式渲染状态（B 重构：agent 持有，非 DOM 持有）
        this._streamBuf = '';
        this._streamParas = [];
        this._streamSplitCursor = 0;
        this._streamCodeFenceOpen = false;
        this._streamRenderedCount = 0;
        this._streamFullText = '';
        this._streamFirstRenderDone = false;
        // ★ 终极 Stop 闭环：单一真理源 + 级联信号
        this._stopCtrl = null;          // AbortController（仅用户 Stop 时 abort，永不重建）
        // ═══ 楼运行态 _rt：一栋楼只有一个运行态对象，而且是唯一存储 ═══
        //   为什么：这个状态决定「能不能发消息 / 能不能停」，曾经由 21 个散装字段 + 5 对镜像副本
        //   + 6 处绕过写入通道的直调共同回答。只要有两个字段能互相矛盾，就必然再冒出一个
        //   「字面 Send 却发不出、字面 Stop 却停不了」的组合洞。
        //   现在的口径：真身只有下面这一个对象；旧字段名（_stopState / _floorFatal / _isRecovery /
        //   _questErrorState / _sendTerminated …）全部是它的**访问器**（见文件尾「楼运行态」段），
        //   第二份存储不存在，所以不可能再漂移。
        //   不变量：fatal ⟺ 至少还有一个可点的红框入口（panel 侧唯一判据 _fatalEntryOf）；
        //   进入 fatal 一律合法；离开 fatal 到 idle 必须同批清空恢复标记（由写入通道强制执行）。
        this._rt = {
            state: 'idle',               // idle | sending | streaming | stopping | fatal | done
            stateSince: 0,               // 进入当前状态的时刻（诊断/超时取证）
            violations: 0,               // 非法转移累计（唯一写入通道的体检计数器）
            // 恢复流程标记：键名 = 旧 _stateMeta 的原键名（panel 侧大量 _stateMeta.xxx 直读，
            //   改键名 = 在他们不知道的地方新建一份副本，那正是本次要消灭的东西）
            recovery: {
                isRecovery: false,
                recoveryInProgress: false,
                deferRenderUntilHouse1: false,
                recoveryLinkEl: null,
                inRecoverySend: false,
                recoveryOriginFloor: 0,
                recoveryRetryCount: 0,
                recoveryStartPerf: 0
            },
            floor: {                     // 本楼层收口证据（旧四个平行布尔）
                killed: false,
                completedCleanly: false,
                onErrorCalled: false,
                terminated: false,
                exitReason: '',
                abortSource: ''
            },
            errors: {}                   // 红框唯一存储：floorNum → {log, capped, bubbleText}
        };
        this._stateMeta = this._rt.recovery;   // 别名（同一个对象）：恢复标记只有一个家
        // ★ 错误诊断探针（用于构建"继续"消息中的中断原因）
        // _exitReason / _floorFatal / _questErrorState / _isRecovery 均归属 _rt（访问器见文件尾）
        this._lastHttpStatus = 0;        // 最后一次 HTTP 状态码
        this._lastFetchError = '';       // 最后一次 fetch 错误消息
        this._lastSseError = '';         // 最后一次 SSE 服务端错误
        this._lastGatewayMessage = '';   // ★ 延迟报错消息（_callGateway 设，agent loop 读）
        this._lastUpstreamErrorText = ''; // ★ 上游 400/422 原文（auto-repair 按真因分流）
        // _abortSource 归属 _rt.floor（唯一存储，访问器见文件尾）
        // ★ 记账埋点：完整 billing 追踪（per-house 粒度）
        this._lastBilling = null;        // { wgeCost, model, usage: {prompt_tokens,completion_tokens,cached_tokens,non_cached_tokens}, freeWindow, requestId }
        this._billingSeq = 0;            // 全局 billing 事件序号（跨 floor 递增）
        this._billingDebug = false;      // 详细记账日志开关（默认关，减少噪音）
        this._passbyBaseHouses = 0;      // ★ passby 基线：已完成楼层的 house 总数
        this._passbyBaseWge = 0;         // ★ passby 基线：已完成楼层的 wge 总消费
        this._passbyBaseTokens = 0;      // ★ passby 基线：已完成楼层的 tokens 总和
        this._passbyBaseFloorNum = 0;    // ★ 已推进至的楼层（防重复累加）
        this._questKeySlot = 0;          // ★ quest 级 key 钉死：0=主线key, 1=备用key。网络故障只换 URL 不换 key，402 才换 key
        this._serverCity = '';           // ★ Cloudflare 透传城市（服务器真理位置）
        // ★ 上下文快照：诊断模型缓存命中/未命中根因
        this._lastSentSnapshot = null;   // { msgCount, prefixHash, firstMsgKeys, lastMsgKeys }
        this._lastCacheDiag = null;      // { prevHash, currHash, firstDiffIdx, diffReason, prevMsgKeys, currMsgKeys }
    }

    // ═══ 楼运行态：唯一写入通道 ═══
    //   旧实现的三个漏洞（q508 实锤的死锁源）：
    //     ① 转移表“只告警不停手”：非法转移照样写进真身 → 真身里会出现没人预期的状态；
    //     ② 只有 transition() 会同步 _floorFatal，而 setStopState('fatal') 有 7 处直调、其中 6 处绕过它
    //        → _floorFatal 与 _stopState 可以长期互相矛盾；
    //     ③ 同一件事有 5 对双写字段（裸字段 + _stateMeta.*）→ 总有一对会分叉。
    //   现在的口径：真身只有 _rt；所有名字都是它的访问器；转移表用于取证并把脏值归一，
    //   而「离开 fatal 到 idle」这个唯一的“放弃红框”动作由通道本身保证恢复标记同批清空。
    var RT_TRANSITIONS = {
        'idle': ['sending', 'fatal'],
        'sending': ['streaming', 'stopping', 'fatal', 'idle', 'done'],
        'streaming': ['done', 'fatal', 'idle', 'sending'],
        'stopping': ['idle', 'fatal', 'done'],
        'fatal': ['sending', 'idle'],
        'done': ['idle', 'sending', 'fatal']
    };

    //   放弃红框（fatal → idle）时必须同批归零的恢复标记：
    //   残留的 originFloor 会把下一层楼的错误记到旧楼层头上；残留的 retryCount 会让下一栋死楼
    //   第一次点继续任务就判「次数用尽」；残留的 deferRenderUntilHouse1 会让下一栋楼只画 █ 光块、
    //   拒建链接；残留的 isRecovery 会把用户下一条普通消息标成系统消息。
    AgentLoop.prototype._rtClearRecovery = function () {
        var r = this._rt.recovery;
        r.isRecovery = false;
        r.recoveryInProgress = false;
        r.deferRenderUntilHouse1 = false;
        r.recoveryLinkEl = null;
        r.inRecoverySend = false;
        r.recoveryOriginFloor = 0;
        r.recoveryRetryCount = 0;
        r.recoveryStartPerf = 0;
    };

    //   非法转移取证（不阻断：楼永远不会因为一条告警而卡住，取证是为了下次能秒定位）
    AgentLoop.prototype._rtViolation = function (from, to, why) {
        this._rt.violations++;
        var _m = '⚠ RT-STATE illegal ' + from + ' → ' + to + (why ? ' (' + why + ')' : '') +
            ' floor=' + (this._currentFloorNum || '?') + ' n=' + this._rt.violations;
        try { this._log(_m); } catch (_) { }
        if (this._rt.violations <= 50) { try { if (typeof this._writeFileLog === 'function') this._writeFileLog(_m); } catch (_) { } }
    };

    //   状态写入唯一入口（面板侧全部经此；直写 _stopState 会被访问器导到这里）
    AgentLoop.prototype.setStopState = function (newState, why) {
        var rt = this._rt;
        var next = newState;
        // ① 脏值归一：状态是有限集合，非法取值一律归到 idle（绝不把脏值存进真身）
        if (!RT_TRANSITIONS[next]) {
            this._rtViolation(rt.state, String(next), why || 'unknown_state');
            next = 'idle';
        }
        if (rt.state === next) return;                       // 幂等：同态零动作
        // ② 非法转移：取证后照样落地（见上：永不阻断），转移表是地图不是门禁
        if ((RT_TRANSITIONS[rt.state] || []).indexOf(next) < 0) this._rtViolation(rt.state, next, why);
        // ③ 放弃红框（fatal → idle）= 恢复标记同批清空（唯一出口律的第二半）
        if (rt.state === 'fatal' && next === 'idle') this._rtClearRecovery();
        rt.state = next;
        rt.stateSince = Date.now();
    };

    // ★ transition() — 状态 + 恢复标记的同批切换
    // opts: { isRecovery, recoveryInProgress, deferRenderUntilHouse1, recoveryLinkEl, inRecoverySend }
    AgentLoop.prototype.transition = function (newState, opts) {
        opts = opts || {};
        var r = this._rt.recovery;
        if (opts.isRecovery !== undefined) r.isRecovery = opts.isRecovery;
        if (opts.recoveryInProgress !== undefined) r.recoveryInProgress = opts.recoveryInProgress;
        if (opts.deferRenderUntilHouse1 !== undefined) r.deferRenderUntilHouse1 = opts.deferRenderUntilHouse1;
        if (opts.recoveryLinkEl !== undefined) r.recoveryLinkEl = opts.recoveryLinkEl;
        if (opts.inRecoverySend !== undefined) r.inRecoverySend = opts.inRecoverySend;
        this.setStopState(newState, 'transition');
    };

    // ═══ 楼运行态访问器表（旧字段名 → _rt 真身；零第二份存储）═══
    //   一次性定义在此，禁止在别处再挂镜像字段：这是「一个状态只有一个家」的物化形式。
    //   CI 钉子：ci/tests/rt-single-source.test.js 会核对「真身字段只能出现在本段」。
    function _rtAccess(name, read, write) {
        Object.defineProperty(AgentLoop.prototype, name, {
            get: read, set: write, enumerable: false, configurable: true
        });
    }
    // 状态字节（决定能不能发 / 能不能停的那个）
    _rtAccess('_stopState',
        function () { return this._rt.state; },
        function (v) { this.setStopState(v, 'direct'); });
    // ★ _floorFatal 不再是独立布尔：它恒等于 (state === 'fatal')。
    //   写 true = 进入 fatal；写 false = 仅当真身在 fatal 时才退出（退出即放弃红框，恢复标记同批清空）。
    //   旧实现允许它与 _stopState 互相矛盾，正是 q508「发不出也停不了」的根。
    _rtAccess('_floorFatal',
        function () { return this._rt.state === 'fatal'; },
        function (v) {
            if (v) this.setStopState('fatal', 'floorFatal');
            else if (this._rt.state === 'fatal') this.setStopState('idle', 'floorFatal');
        });
    // 楼层收口证据
    _rtAccess('_floorKilled',
        function () { return this._rt.floor.killed; },
        function (v) { this._rt.floor.killed = !!v; });
    _rtAccess('_floorCompletedCleanly',
        function () { return this._rt.floor.completedCleanly; },
        function (v) { this._rt.floor.completedCleanly = !!v; });
    _rtAccess('_floorOnErrorCalled',
        function () { return this._rt.floor.onErrorCalled; },
        function (v) { this._rt.floor.onErrorCalled = !!v; });
    _rtAccess('_sendTerminated',
        function () { return this._rt.floor.terminated; },
        function (v) { this._rt.floor.terminated = !!v; });
    _rtAccess('_exitReason',
        function () { return this._rt.floor.exitReason; },
        function (v) { this._rt.floor.exitReason = v || ''; });
    _rtAccess('_abortSource',
        function () { return this._rt.floor.abortSource; },
        function (v) { this._rt.floor.abortSource = v || ''; });
    // 恢复流程标记（与 _stateMeta.* 同一个家）
    _rtAccess('_isRecovery',
        function () { return this._rt.recovery.isRecovery; },
        function (v) { this._rt.recovery.isRecovery = !!v; });
    _rtAccess('_recoveryInProgress',
        function () { return this._rt.recovery.recoveryInProgress; },
        function (v) { this._rt.recovery.recoveryInProgress = !!v; });
    _rtAccess('_deferRenderUntilHouse1',
        function () { return this._rt.recovery.deferRenderUntilHouse1; },
        function (v) { this._rt.recovery.deferRenderUntilHouse1 = !!v; });
    _rtAccess('_recoveryLinkEl',
        function () { return this._rt.recovery.recoveryLinkEl; },
        function (v) { this._rt.recovery.recoveryLinkEl = v || null; });
    _rtAccess('_inRecoverySend',
        function () { return this._rt.recovery.inRecoverySend; },
        function (v) { this._rt.recovery.inRecoverySend = !!v; });
    _rtAccess('_recoveryOriginFloor',
        function () { return this._rt.recovery.recoveryOriginFloor; },
        function (v) { this._rt.recovery.recoveryOriginFloor = (v > 0) ? v : 0; });
    _rtAccess('_recoveryRetryCount',
        function () { return this._rt.recovery.recoveryRetryCount; },
        function (v) { this._rt.recovery.recoveryRetryCount = (v > 0) ? v : 0; });
    _rtAccess('_recoveryStartPerf',
        function () { return this._rt.recovery.recoveryStartPerf; },
        function (v) { this._rt.recovery.recoveryStartPerf = v || 0; });
    // 红框唯一存储（旧 _questErrorLogByFloor / _questErrorDivByFloor 两张并行表已删除，
    //   它们与新表各写一份 = 红框数据必然分叉：一处封顶而另一处还留着未封顶入口）
    _rtAccess('_questErrorState',
        function () { return this._rt.errors; },
        function (v) { this._rt.errors = v || {}; });

    // ═══ 红框数据唯一读写口 ═══
    //   写红框只走这里：floorNum → {log:[{time,reason}], capped, bubbleText}
    AgentLoop.prototype.errState = function (floorNum) {
        var _fn = parseInt(floorNum, 10);
        if (!(_fn > 0)) return null;
        var _st = this._rt.errors[_fn];
        if (!_st) { _st = { log: [], capped: false, bubbleText: null }; this._rt.errors[_fn] = _st; }
        if (!_st.log) _st.log = [];
        return _st;
    };
    //   日志数组（建 → 追加一行）；返回数组本身
    AgentLoop.prototype.errLog = function (floorNum) {
        var _st = this.errState(floorNum);
        return _st ? _st.log : [];
    };
    //   删掉某楼层的红框数据（恢复/重试成功后回收）
    AgentLoop.prototype.errDrop = function (floorNum) {
        var _fn = parseInt(floorNum, 10);
        if (_fn > 0) delete this._rt.errors[_fn];
    };

    // ---- 中止 ----
    // ★ 终极 Stop 闭环：单一真理源 _stopCtrl，仅用户 Stop 时 abort
    //   级联信号：每轮 retry 的 _retryCtrl 通过 addEventListener 监听 _stopCtrl
    //   效果：不管 agent-loop 在哪个重试循环深度，Stop 一掐即停
    AgentLoop.prototype.stop = function () {
        if (this._stopState !== 'sending') return;  // 幂等：非 SENDING 不响应
        // ★ 顺序铁律：先关闭引导窗口，再 abort。
        //   gateway 的 AbortError 分支按 `_guidePending` 分流——若此刻仍挂着未消费的引导，
        //   本次中断会被误判为「引导中断」（{_abortedForGuide:true}），用户 Stop 语义丢失，
        //   且引导残留到下一楼层（q497 f10→f11 实锤）。清空后走 user_kill 正确路径。
        try { this._closeGuideUndelivered('user_stop'); } catch (_gs) { }
        this.setStopState('stopping');
        if (this._stopCtrl) {
            this._stopCtrl.abort();  // ★ 一掐：级联所有 _retryCtrl → 所有 fetch 立即抛 AbortError
        }
    };
    // 确认回合失败原因的唯一判定点：网关 HTTP 错误 ≠ 超时（禁各处自写判定）
    //   _exitReason 由网关在本次调用内写入（'http_502' / 'watchdog_stream' / 'deadline' / …）
    function _guideAckIsGwError(agent) {
        return String((agent && agent._exitReason) || '').indexOf('http_') === 0;
    }

    // ═══ 引导窗口的唯一守卫机 ═══
    //   _guideBelongsToFloor：引导是否仍属于「当前这个楼层」——楼层号失配一律不消费
    AgentLoop.prototype._guideBelongsToFloor = function () {
        var _gf = this._guideFloor;
        var _cf = this._currentFloorNum;
        return !!(_gf > 0 && _cf > 0 && _gf === _cf);
    };
    //   清空引导状态（不动 _guideUndelivered，交还 UI 的内容由此处之外消费）
    AgentLoop.prototype._clearGuideState = function () {
        this._guidePending = false;
        this._guideMessage = '';
        this._guideFloor = 0;
        this._abortedByGuide = false;
        // 在飞原文的唯一清零点：必先由 _closeGuideUndelivered 取出（未送达 → 交还 UI），
        // 或由确认回合落会话后显式置空（已送达）。禁在其它地方「顺手清掉」= 静默丢用户原话。
        this._guideInFlight = null;
    };
    //   未送达收口：楼层已收口而引导未被确认回合消费 → 原文交还（禁静默丢失）+ 楼层内状态行如实收口
    //   幂等：无待消费引导时零动作（确认回合已在跑 = pending 已消费 → 不误伤）
    AgentLoop.prototype._closeGuideUndelivered = function (reason) {
        // ★ in-flight 也算未送达：确认回合已把原文转出 _guideMessage（防二次消费），
        //   在 await 期间它只活在 in-flight 里。旧实现此处 _hasPending 恒 false →
        //   用户 Stop 落进「原文谁都不记得」的缝（#5 实锤）。
        var _inflight = this._guideInFlight;
        var _hasPending = !!(this._guidePending || this._guideMessage || _inflight);
        // ① 暂存的最终回复必须先回会话——它是本楼层已拿到的有效产出，丢=数据损失
        if (this._deferredFinalMsg) {
            try {
                this.conversation.push(this._deferredFinalMsg);
                this._log('\u21a9 deferred final msg restored at guide window close (' + (reason || '') + ')');
            } catch (_r) { }
            this._deferredFinalMsg = null;
        }
        if (!_hasPending) return false;
        // 原文按时间顺序收拢：在飞的（先发生）在前，随后才是刚挂起、还没被消费的那条
        var _parts = [];
        if (_inflight && _inflight.text) _parts.push(_inflight.text);
        if (this._guideMessage) _parts.push(this._guideMessage);
        var _txt = _parts.join('\n\n');
        var _fl = (_inflight && _inflight.floor) || this._guideFloor || this._currentFloorNum || 0;
        this._clearGuideState();
        if (_txt) {
            // 前一条尚未被 UI 取走时不覆盖（两条都不得静默丢失）
            var _prev = (this._guideUndelivered && this._guideUndelivered.text) || '';
            this._guideUndelivered = { text: _prev ? (_prev + '\n\n' + _txt) : _txt, floor: _fl, reason: reason || 'floor_closed' };
        }
        // ② 楼层里那条「确认中...」必须如实收口（禁永久悬停成假死观感）+ 解除引导渲染模式
        try {
            var _ad = this._activeAiDiv;
            if (_ad && _ad._guideMarker) {
                _ad._guideMarker.className = 'msg-flow-guide';
                _ad._guideMarker.style.cssText = 'opacity:0.6;';
                                // 原因不写死：用户点停止 ≠ 楼层自然结束（旧实现一律写「楼层已结束」，
                //   #5 里用户明确说「是我点的停止，不是超时」）
                var _gcKey = (reason === 'user_stop') ? 'ai.guideUserStopped' : 'ai.guideFloorEnded';
                var _gcFb = (reason === 'user_stop') ? '已停止，本次引导未送达' : '楼层已结束，本次引导未送达';
                _ad._guideMarker.innerHTML = '<span class="msg-flow-icon">\u26a0\ufe0f</span> ' + ((typeof _qq === 'function') ? _qq(_gcKey, _gcFb) : _gcFb);
                _ad._guideMarker = null;
            }
            if (_ad) { _ad._guideMode = false; _ad._guideModeSince = 0; }
        } catch (_d) { }
        this._log('\u2691 guide undelivered (' + (reason || 'floor_closed') + ') floor=' + _fl + ': ' + _txt.slice(0, 60));
        try { if (typeof this._writeFileLog === 'function') this._writeFileLog('\u2691 guide undelivered (' + (reason || 'floor_closed') + ') floor=' + _fl + ' chars=' + _txt.length); } catch (_w) { }
        return true;
    };

    // 保留旧 abort() 兼容其他调用方（guide/inject 等内部中断）
    // userKill: true = 用户点停止按钮 → 走新 stop() 逻辑
    AgentLoop.prototype.abort = function (userKill) {
        if (userKill) {
            this.stop();  // ★ 委托新闭环
            return;
        }
        // 非用户中断（guide/inject）→ 只 abort 当前 fetch
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
    };

    // ═══ 构建中断诊断消息（用于"继续"按钮） ═══
    // 只包含 AI 无法从上下文推断的实际错误原因，不含楼层号/耗时/工具次数等冗余信息
    AgentLoop.prototype._buildDiagnosis = function () {
        var parts = [];
        // 主因
        switch (this._exitReason) {
            case 'http_502': parts.push(_qq('ai.diag.http502', '服务器返回502(Bad Gateway)')); break;
            case 'http_503': parts.push(_qq('ai.diag.http503', '服务器返回503(Service Unavailable) — 可能是上游计费/配额耗尽或服务器过载')); break;
            case 'http_504': parts.push(_qq('ai.diag.http504', '服务器返回504(Gateway Timeout)')); break;
            case 'http_429': parts.push(_qq('ai.diag.http429', '请求过于频繁(429限流)')); break;
            case 'http_400':
                // ★ 上下文硬墙：上游报文含精确数字 → 显示真因（红框诊断不再误报孤儿 tool）
                if (this._lastCtxOverflow && this._lastCtxOverflow.msgs) {
                    parts.push(_qq('ai.diag.ctxOverflow', '上下文超出模型窗口({0}K + {1}K > {2}K tokens)', { 0: Math.round(this._lastCtxOverflow.msgs / 1000), 1: Math.round(this._lastCtxOverflow.completion / 1000), 2: Math.round((this._lastCtxOverflow.limit || 1048576) / 1000) }));
                } else {
                    parts.push(_qq('ai.diag.http400', 'AI接口返回400(请求格式错误，可能是孤儿tool消息)'));
                }
                break;
            case 'http_422': parts.push(_qq('ai.diag.http422', 'AI接口返回422(参数错误)')); break;
            case 'http_402': parts.push(_qq('ai.diag.http402', 'ge余额不足(402)')); break;
            case 'fetch_error':
                var _fe = this._lastFetchError || _qq('ai.diag.connDropped', '连接中断');
                // 精简常见错误
                if (_fe === 'Failed to fetch') _fe = _qq('ai.diag.netFailFetch', '网络连接失败(Failed to fetch)');
                else if (_fe.indexOf('network error') >= 0) _fe = _qq('ai.diag.netError', '网络错误(network error)');
                else if (_fe.indexOf('Timeout') >= 0) _fe = _qq('ai.diag.timeout', '请求超时');
                parts.push(_qq('ai.diag.netFail', '网络请求失败: {0}', { 0: _fe }));
                break;
            case 'watchdog_stream': parts.push(_qq('ai.diag.watchdog', 'SSE流90秒无数据(连接假死)')); break;
            case 'deadline': parts.push(_qq('ai.diag.deadline', '请求90秒无响应(超时)')); break;
            case 'max_iter': parts.push(_qq('ai.diag.maxIter', '达到最大迭代次数(200)')); break;
            default:
                if (this._lastHttpStatus) parts.push(_qq('ai.diag.httpStatus', 'HTTP {0}错误', { 0: this._lastHttpStatus }));
                break;
        }
        // 补充：服务端SSE错误消息（网关错误已有诊断，不重复）
        if (this._lastSseError && !ContentGateway.HttpError.isGatewayExitReason(this._exitReason)) {
            parts.push(_qq('ai.diag.serverPrefix', '服务端: {0}', { 0: this._lastSseError }));
        }
        // 补充：连续失败次数
        if (this._consecutiveFetchErrors > 1) {
            parts.push(_qq('ai.diag.consecutive', '连续{0}次网络失败', { 0: this._consecutiveFetchErrors }));
        }
        // 补充：请求体过大
        var _ctxTokens = this._lastApiTotalTokens || this._lastApiPromptTokens || 0;
        if (_ctxTokens > 900000) {
            parts.push(_qq('ai.diag.ctxBig', '上下文过大({0}k tokens，接近上限)', { 0: Math.round(_ctxTokens / 1000) }));
        }
        return parts.join('; ') || _qq('ai.errUnknownReason', '未知原因');
    };


    // ---- 清空对话 ----
    AgentLoop.prototype.clearConversation = function () {
        this.conversation = [];
        this._visionCache.clear();
        this._houses = [];
        this._lastApiPromptTokens = 0;
        this._lastApiTotalTokens = 0;
        this._lastApiCompletionTokens = 0;
        this._accumulatedCompletionTokens = 0;
        this._a4Snapshots = {};
        this._houseIndex = 0;
        this._persistentCount = 0;
        this._rulesVersion = "";
    };

    // ---- 结构化信封注入：校验 → A3渲染 + 上下文注入（去重，每条只写一次）-------
    // ═══ 持久化 rules 刷新（版本追踪：只有源文件变化才重建） ═══
    AgentLoop.prototype._refreshRules = async function () {
        var self = this;
        // 每次从磁盘重读 rules 文件，确保外部更新能热替换到哨兵
        if (typeof loadQqqideRules === "function") { await loadQqqideRules(self._questId); }
        if (typeof loadQqqideProjectRules === "function" && typeof questStore !== "undefined" && questStore.getProjectRoot) {
            await loadQqqideProjectRules(questStore.getProjectRoot(), self._questId);
        }
        if (typeof buildQqqideVisionContext === "function") { buildQqqideVisionContext(); }
        var parts = [];
        // Vision context FIRST — concrete project path anchors AI before any abstract rules or historical paths appear
        if (typeof qqqideVisionContext !== "undefined" && qqqideVisionContext) {
            parts.push(qqqideVisionContext);
        }
        // ★ SYSTEM_PROMPT 已移至服务端（gaea/guard/system-prompt.txt），客户端不再携带
        //    服务端 prepend 到 messages 头部，甲壳不再出现在网络包中，防逆向破甲
        if (typeof qqqideRulesContent !== "undefined" && qqqideRulesContent) {
            parts.push(qqqideRulesContent);
        }
        if (typeof qqqideProjectRulesContent !== "undefined" && qqqideProjectRulesContent) {
            parts.push(qqqideProjectRulesContent);
        }
        // ═══ TRAILING REMINDERR — reinforce main project after all rules ═══
        var panelRoot = (typeof questStore !== 'undefined' && questStore.getProjectRoot) ? questStore.getProjectRoot() : null;
        if (panelRoot) {
            panelRoot = panelRoot.replace(/\\/g, '/').replace(/\/$/, '');
            var reminder = '\n\n═══ DEFAULT WORKING DIRECTORY ═══\n' +
                'Main project: ' + panelRoot + '\n' +
                'When the user does not specify a project, all file operations default to this directory.\n' +
                '═══════════════════';
            parts.push(reminder);
        }
        if (parts.length === 0) return "";
        var prefix = parts.join('\n\n---\n\n');
        var hash = self._simpleHash(prefix);
        if (hash === self._rulesVersion && self._persistentCount > 0) return "";
        self._rulesVersion = hash;
        return prefix;
    };

    // ---- 主入口 ----
    AgentLoop.prototype.send = async function (userContent, opts) {
        var self = this;
        opts = opts || {};
        var onToken = opts.onToken || function () { };
        var onReasoning = opts.onReasoning || function () { };
        var onToolCall = opts.onToolCall || function () { };
        var onToolResult = opts.onToolResult || function () { };
        var onDone = opts.onDone || function () { };
        var onFloorStart = opts.onFloorStart || function () { };   // ★ aq 楼层闭环：权威开局采样后回传 pipeline 刷新 aq 行
        // ★ 天罗地网: 楼层完结上报 (包装 onDone, 覆盖全部 6 个完结路径)
        var _cnOnDone = onDone;
        onDone = function (content, timing) {
            try {
                if (window.__crashNet) window.__crashNet.log({ kind: 'floor-done', q: self._questId || '', f: self._ctx.totalFloors, h: self._houseIndex });
            } catch (_) { }
            return _cnOnDone.call(this, content, timing);
        };
        var onError = opts.onError || function () { };
        var onCost = opts.onCost || function () { };
        var onGuideAckDone = opts.onGuideAckDone || function () { };
        var token = opts.token || '';
        var images = opts.images; // [{id, base64}]

        if (!token) { onError('No token'); return null; }

        // ★ 刷新服务器城市（Cloudflare 透传，用于 passby 地理位置展示）
        if (typeof _refreshServerCity === 'function') _refreshServerCity(self);

        // ★ 存储 token 供 tools.js 调用 Go 端点时使用
        self._token = token;
        if (typeof window !== 'undefined') { window.__qqq_floorToken = token; }

        // 重置本轮计费 + 生成 floor_id（同一轮内所有 gateway 调用共享）
        self._floorCostWge = 0;
        self._floorListWge = 0;
        self._floorListMiss = false;
        self._floorHadBilling = false;
        self._floorByokUsed = false;     // ★ BYOK 通道标记：本楼层是否以自带密钥服务（费用后缀 ' BYOK' + 详单行依据）
        self._floorByokRoute = '';       // 'direct' | 'relay'
        self._floorId = 't_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ((typeof _panelId !== 'undefined') ? ['_L', '_C', '_R'][_panelId] || '' : '');
        self._currentFloorSummary = (userContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        self._floorTiming = { networkMs: 0, aiMs: 0, floorStartPerf: performance.now(), floorStartServerMs: Date.now() + (self._serverDrift || 0) };
        self._floorStartServerMs = self._floorTiming.floorStartServerMs;  // 兼容旧引用

        // ★ 终极 Stop 闭环：本楼层真理源——预分析之前创建（2026-10-14 前移）
        //   贴图预分析 / 全楼层一切请求共享同一 controller——① 防上一楼层残留信号污染预分析
        //   ② 真按 Stop 时预分析在飞请求一并被掐；其后绝不二次重建。
        self._stopCtrl = new AbortController();

        // ═══ 视觉预分析：图像 → 文本 → 推理 ═══
        // 将用户问题一并发送，让模型针对实际问题做定向识别
        var visionText = '';
        var _visionStart = performance.now();
        if (images && images.length > 0) {
            self._log('🔍 vision: analyzing ' + images.length + ' image(s)...');
            // ★ 实时分段阶段：视觉预分析 = ai（绿）——时长由阶段机结算入 aiMs，不再单独入账
            _livePhaseSet(self, 'ai');
            var visionResults = await self._analyzeImages(images, token, userContent);
            if (visionResults.length > 0) {
                var parts = [];
                for (var vi = 0; vi < visionResults.length; vi++) {
                    parts.push('[图#' + visionResults[vi].id + ' 视觉分析]:\n' + visionResults[vi].description);
                }
                visionText = '\n\n━━━ VISION ANALYSIS RESULTS (already completed, DO NOT call analyze_image again) ━━━\n' + parts.join('\n\n') + '\n━━━ END VISION RESULTS ━━━\n[person_identity field above identifies who is in the image. Use it.\n IF user asked for background removal: call remove_background ONCE using the PASTED IMAGES path. DO NOT write Python/image-processing code.]';
            }
            // 视觉计费计入本轮 → 建 house（含缓存命中 0 费用）
            if (visionResults.length > 0) {
                var _visionMs = Math.round(performance.now() - _visionStart);
                self._floorCostWge += self._visionCostWge;
                self._floorListWge += self._visionListWge;
                if (self._visionListMiss) self._floorListMiss = true;
                self._houseIndex++;
                self._houses.push({
                    index: self._houseIndex,
                    type: 'effect',
                    effectType: 'analyze_image',
                    tools: [], toolResults: [],
                    ts: new Date().toISOString(),
                    ms: _visionMs,
                    reasoning: '',
                    answer: visionResults.map(function (r) { return r.description || ''; }).join('\n'),
                    wgeCost: self._visionCostWge,
                    model: '',
                    cacheHitRate: -1,
                    usage: null,
                    billingSeq: 0,
                    billingRequestId: String(self._visionBillingRequestId || self._floorId || ''),
                    tier: self._lastTier ? self._lastTier.label : ''
                });
                self._log('💰 vision cost: ' + (self._visionCostWge / 10000).toFixed(4) + ' ge (' + visionResults.length + ' image(s))');
                self._visionCostWge = 0;
                self._visionListWge = 0;
                self._visionListMiss = false;
            }
        }
        // ★ 实时分段阶段：视觉预分析收尾 → 回本地处理（结算入 aiMs；后续请求发出改判 network）
        _livePhaseSet(self, 'other');

        // ★ 注入图片路径到 content（避免 AI 花 N 间 house 搜索磁盘）
        var _imgPathHints = '';
        if (images && images.length > 0) {
            var _hints = [];
            // ★ 取当前楼层目录拼完整路径——2026-10-01 修复：旧实现 for...in 遍历（整数键升序）恒命中最小楼层号
            //   （最早楼层，通常 f1），多楼层会话把 PASTED IMAGES 路径指到旧楼层目录 →
            //   AI 工具（analyze_image/remove_background）对旧图操作或找不到图（数据实锤：39/47 错位）。
            //   _floorMeta[_currentFloorNum] 由 _executeSend 在 agent.send 前写入，正常路径必命中。
            var _fDir = '';
            try {
                var _fm = self._floorMeta;
                var _cfm = (_fm && self._currentFloorNum) ? _fm[self._currentFloorNum] : null;
                if (_cfm && _cfm._fDir) _fDir = _cfm._fDir;
            } catch (_) { }
            for (var _ii = 0; _ii < images.length; _ii++) {
                var _im = images[_ii];
                var _bn = _im.fileName || ('img_' + _im.id + '.png');
                var _fullPath = _fDir ? _fDir + _bn : ('当前楼层目录下的 ' + _bn + '（用 list_files 确认）');
                _hints.push('图#' + _im.id + ': ' + _fullPath);
            }
            if (_hints.length > 0) {
                _imgPathHints = '\n\n═══ PASTED IMAGES (use these EXACT paths with remove_background/analyze_image) ═══\n' + _hints.join('\n') + '\n═══ END IMAGES ═══';
            }
        }
        // 推入用户消息（纯文本）
        var finalContent = (userContent || '') + _imgPathHints + visionText;

        // 归档：保存用户键入供 generateFloorTxt 写入
        // ★ 恢复模式不覆写 _lastUserInput（保留原始用户问题）
        if (!self._isRecovery) {
            self._lastUserInput = { text: userContent || '', vision: visionText || '', images: images || [] };
        }

        // ═══ 持久化 rules 注入（版本追踪，永不压缩） ═══
        var rulesPrefix = await self._refreshRules();
        if (rulesPrefix) {
            // ★ V16 fix: 不再盲目覆盖 conversation[0]。
            //   二次恢复时 _persistentCount 可能残留但 Z 不在 [0]→覆盖会毁掉 biscuit。
            //   改为：检查 [0] 是否真的是 _persistent，否则走 unshift 安全路径。
            var _zAtZero = self.conversation.length > 0 && self.conversation[0]._persistent;
            if (_zAtZero) {
                self.conversation[0] = { role: "user", content: rulesPrefix, _persistent: true };
            } else {
                // [0] 不是 Z（可能是 biscuit 或空数组）→ 安全 unshift
                self.conversation.unshift({ role: "user", content: rulesPrefix, _persistent: true });
                self._persistentCount = 1;  // ★ 重新计数
            }
            self._log("[rules] persistent injected (" + rulesPrefix.length + " chars, v=" + self._rulesVersion.slice(0, 8) + ")");
        }

        // ★ 时间上下文：嵌入用户消息末尾（非独立消息）
        //    msg[0] 纯静态 → prefix cache 100%命中；时间随用户消息自然在末尾 → 零缓存污染
        var _timeCtx = '';
        if (typeof getTimeContext === "function") {
            try { _timeCtx = getTimeContext(); } catch (_) { }
        }
        finalContent += _timeCtx;

        // ★ 恢复模式：不增 totalFloors（恢复追加到同一死胡同楼层，非新楼层）
        var _isRecoveryMsg = self._isRecovery;
        // ★ 统一编号真理源（2026-08-08 F10 根因）：_currentFloorNum = pipeline 分配的目录号
        //   （nextFloorNum / forceFloorNum）。totalFloors 强制同步目录号 —— 旧逻辑 recovery
        //   不增 totalFloors → userMsg._floor 比目录号小 1 → biscuit 编号错乱（F9 对 f10 目录）
        //   → 用户看到楼层"消失"（q169 f9/f11/f13 事故）。
        if (typeof self._currentFloorNum === 'number' && self._currentFloorNum > 0) {
            self._ctx.totalFloors = self._currentFloorNum;
        } else if (!_isRecoveryMsg) {
            self._ctx.totalFloors++;
        }
        var userMsg = { role: 'user', content: finalContent, _floor: self._ctx.totalFloors };
        // ★ 恢复模式：用户消息标 _system:true，AI 知道这是系统代发而非用户手打
        if (_isRecoveryMsg) { userMsg._system = true; self._isRecovery = false; }
        // ★ V15: compress 楼层标记（不进饼干，facts 进 fx 区）
        if (self._compressFloor) { userMsg._compressFloor = true; }
        self.conversation.push(userMsg);
        // ★ 系统代写的一行说明（客户端代执行的结论等）：进会话、不出气泡、不算「用户原话」
        //   （_system 消息被 _eflowUserTruth / byok 净化 / 渲染白名单统一跳过，不会污染真话）
        if (opts && opts.sysNote) {
            self.conversation.push({ role: 'user', content: String(opts.sysNote), _system: true, _floor: self._ctx.totalFloors });
        }

        // ★ 2026-09-07 aq 楼层闭环：权威开局采样——userMsg 推入后 conversation 已含全部注入
        //   （guard 甲壳 / Z rules / biscuit / fx / vision / 图片路径提示），与 ctx 按钮/背包图解同尺 localTotal。
        //   恢复楼（磁盘还原值即原楼层开局）与压缩楼（intent.backpackEstK = 点击压缩瞬间重量）不采样，零覆盖。
        //   权威值经 opts.onFloorStart 回传 pipeline，刷新 aq 行（修正发送前简化估算的 ±差）。
        if (!self._isRecovery && !self._compressFloor && typeof __qqqCtxSampleK === 'function') {
            try {
                var _aqStartK = __qqqCtxSampleK(self);
                if (_aqStartK > 0) self._aiBackpackStartK = _aqStartK;
            } catch (_e) { }
        }
        if (!(self._aiBackpackStartK > 0)) self._aiBackpackStartK = self._aiBackpackEst || 0;
        if (!(self._aiBackpackMaxK > 0)) self._aiBackpackMaxK = self._aiBackpackStartK;
        if (typeof opts.onFloorStart === 'function') {
            try { opts.onFloorStart(self._aiBackpackStartK); } catch (_e) { }
        }

        self._log('→ user: ' + (userContent || '').slice(0, 80) + (images ? ' +' + images.length + ' images' : '') + (visionText ? ' [vision done]' : ''));

        // 智能等级：手动选择优先，未选则默认 Pro+Max
        var tier = opts.tier || TIER_PRO;
        self._lastTier = tier;  // ★ 记录当前等级，压缩时复用
        self._log('◆ ' + tier.label);
        var maxIterations = 200;
        // ★ 引导续行标记：确认回复一旦写进会话（请求尾 = assistant），下一间 house 的请求副本
        //   要追一条 user 续行指令（不写会话）——否则模型把「确认」当本轮答复、纯文本收尾，
        //   被同一条 final 判据当场收掉楼层（全库 22/313 = 7% 实锤，q297 f95 典型）。
        var _guideResumeHint = false;
        var conversationSnapshot = self.conversation.length;
        self._houses = [];
        self._a4Snapshots = {};
        self._houseIndex = 0;
        self._compressAttemptedThisFloor = false;
        self._floorKilled = false;  // ★ 看门狗：用户点停止才置 true
        self._floorCompletedCleanly = false;  // ★ 看门狗：只有 onDone 路径才置 true
        // ★ 重置流式状态（per-floor，B 重构：agent 持有）
        self._streamBuf = '';
        self._streamParas = [];
        self._streamSplitCursor = 0;
        self._streamCodeFenceOpen = false;
        self._streamRenderedCount = 0;
        self._streamFullText = '';
        self._streamFirstRenderDone = false;
        self._floorOnErrorCalled = false;  // ★ 看门狗：onError 回调已处理，不重复恢复
        self._sendTerminated = false;  // ★ 终止旗：onError 后强制退出 while
        self._lastGatewayError = 0;   // ★ 每层楼重置：防跨 floor 虚假 auto-repair
        self._lastGatewayMessage = '';  // ★ 每层楼重置：防错误信息跨 floor 污染
        self._lastUpstreamErrorText = '';  // ★ 每层楼重置：上游 400 原文
        self._ctxMaxTokensOverride = 0;  // ★ 每层楼重置：上下文硬墙精确修正帽（agent-gateway 硬墙自愈）
        self._ctxOverflow = null;        // ★ 每层楼重置：上游 400 精确数字暂存（待精确重试）
        self._lastCtxOverflow = null;    // ★ 每层楼重置：诊断快照
        self._exitReason = '';         // ★ 每层楼重置：防 _buildDiagnosis 误报上楼层原因
        self._floorFatal = false;      // ★ 每层楼重置
        self._noNlRepairDone = false;  // ★ 每层楼重置：NO-NL 自动重排屋（2026-09-08 q242 f158 根治）每层最多一次
        // ★ 楼层边界 = 引导窗口边界（最后一道结构性防线）：新楼层绝不继承上一楼层未消费的引导。
        //   旧实现只靠「循环顶部消费 pending」——用户在上楼层 Stop 后 pending 残留，下一层楼
        //   循环第一轮就把旧引导当成自己的引导（原文以 [GUIDE] 永久入会话 + 走一遍确认回合），
        //   用户看到的就是「新楼层凭空多一条上层的引导信息」（q497 f10→f11 实锤）。
        try { self._closeGuideUndelivered('floor_start'); } catch (_gs2) { }
        self._clearGuideState();
        self.transition('sending');
        if (typeof window !== 'undefined') { window._qqqReadFilesThisFloor = {}; window._qqqEnoentCache = {}; window._qqqPathResolve = {}; window._qqqToolCacheThisFloor = {}; }  // ★ WRITE感知复位 + ENOENT + 路径纠错 + 泛化 READ 缓存：每层楼复位

        try {
            while (maxIterations-- > 0 && !self._sendTerminated && self._stopState === 'sending') {
                // ★ 天罗地网: 每 house 上报 (throttled — 死前最后在跑哪一层/house)
                try { if (window.__crashNet) window.__crashNet.throttled('house', 1500, { kind: 'house', q: self._questId || '', f: self._ctx.totalFloors, h: self._houseIndex, state: self._stopState }); } catch (_) { }
                // ═══ 引导确认回合：不中断楼层，立即让 AI 回复确认 ═══
                // ★ 归属闸门：引导只属于注入时那个楼层。楼层号失配（任何残留/错位）→ 立即收口，
                //   禁把上一层楼的引导当成本楼层的新引导重新走确认（q497 f10→f11 实锤）。
                if (self._guidePending && self._guideMessage && !self._guideBelongsToFloor()) {
                    self._log('\u26a0 guide floor mismatch (guideFloor=' + self._guideFloor + ' cur=' + self._currentFloorNum + ') \u2014 dropping');
                    self._closeGuideUndelivered('floor_mismatch');
                }
                if (self._guidePending && self._guideMessage) {
                    self._guidePending = false;
                    self._abortedByGuide = false;
                    var _guideText = self._guideMessage;
                    self._guideMessage = '';
                    self._guideFloor = 0;   // 已消费 → 立即失效（禁在本回合其他分支被二次引用）
                    // ★ 转进 in-flight（不是销毁）：await 期间原文只在这个局部变量里活着；用户此刻点 Stop，
                    //   收口机必须能找到它（未送达 → 回填输入框 + 明确提示）。不转存 = #5 的「掉进缝里」。
                    self._guideInFlight = { text: _guideText, floor: self._currentFloorNum, startedAt: Date.now() };
                    maxIterations++; // 确认回合不消耗迭代配额
                    var _ackStart = Date.now();

                    self._log('⚡ guide ack round: ' + _guideText.slice(0, 60));

                    // 引导确认回合：请求副本注入确认指令 → AI 简短确认 → 引导原文永久入会话
                    // The user sent a guide message — supplemental info or a direction change — without breaking the floor.
                    // Acknowledge NOW: (1) confirm received, (2) recap what the user asked for so they can verify.
                    // Brief, no tools, no XML tags.
                    var _ackPrompt = '[GUIDE] ' + _guideText + '\nThe above is a guide message from the user (supplemental info or direction change). Acknowledge immediately in one sentence: (1) confirm received, (2) briefly restate what the user wants so they know you understood correctly. No tools, no XML tags.';

                    // ★ 确认指令只活在请求副本里（不写入 conversation → 硬指令永不污染长期上下文）
                    var _ackView = self.conversation.concat([{ role: 'user', content: _ackPrompt, _floor: self._ctx.totalFloors }]);

                    var _ackResp = await self._callGateway(_ackView, {
                        token: token,
                        onToken: onToken,
                        onReasoning: onReasoning,
                        onError: onError,
                        tier: tier,
                        noTools: true
                    });

                    // ★ 窗口已关闭（用户 Stop / 楼层收口机已把原文取走）→ 本回合不得再写会话：
                    //   原文已由 _closeGuideUndelivered 交还编辑条，再入会话 = 「回填一次 + 入会话一次」双份。
                    if (!self._guideInFlight) {
                        self._log('⚠ guide ack: window closed during await — text already returned to input');
                        continue;
                    }

                    // 确认回合被再次引导中断 → 本次副本丢弃（会话零改动），让新引导接管
                    if (_ackResp && _ackResp._abortedForGuide) {
                        self._log('⚠ guide ack: aborted by newer guide');
                        // ★ 被 abort 的原文回灌待确认槽（置前，保持用户先后），和新引导并成一条：
                        //   一条 [GUIDE] + 一次确认。旧实现直接推入会话 = 先那条永远拿不到绿条
                        //   （它的确认回合已被 abort，之后没人再补）——原文在上下文里、确认却脱钩，
                        //   落盘视图上一块引导永远没有确认（q577 f3 实锤：引导块「确认中」被吃掉）。
                        var _sup = (self._guideInFlight && self._guideInFlight.text) || '';
                        if (_sup && self._guidePending && self._guideMessage) {
                            self._guideMessage = _sup + '\n\n' + self._guideMessage;
                            self._log('\u21a9 superseded guide requeued for one merged ack');
                        } else if (_sup) {
                            // 无人在等（pending 已被消费）→ 仍是「已送达入会话」，语义不丢
                            self.conversation.push({ role: 'user', content: '[GUIDE] ' + _sup, _injected: true, _floor: self._ctx.totalFloors });
                            self._log('\u21a9 superseded guide kept in conversation (floor still live)');
                        }
                        self._guideInFlight = null;
                        continue;
                    }

                    // ★ 引导原文永久入会话（user 消息）：
                    //   ① 用户原话必须进上下文——旧实现把原文塞在确认 prompt 里随后 pop 掉，
                    //      引导语义只剩 AI 的转述（用户说 A，模型记成 B 就永久跑偏）；
                    //   ② 请求尾恒为 user 消息，绝不制造「assistant 尾」的畸形请求；
                    //   ③ _injected → 恢复渲染为「引导信息」块（card-pool 白名单）。
                    //   ④ 本条 = 引导事件的唯一 UI 真理源：确认回复文本回挂 _guideAckText，
                    //      红条/绿条成对还原（终稿 innerHTML 重写、切卡重建、重启均不丢）。
                    var _guideMsg = { role: 'user', content: '[GUIDE] ' + _guideText, _injected: true, _floor: self._ctx.totalFloors };
                    self.conversation.push(_guideMsg);
                    // ★ 先入会话、再清 in-flight（顺序不可反）：反了就在两者之间留出一个
                    //   「已送达却仍被算未送达」的窗口 → 楼层收口反复回填同一句原文。
                    self._guideInFlight = null;

                    if (_ackResp && _ackResp.content) {
                        // ★ 防御：剥离 XML 标签（<thinking> <qqq_tool_call> 等）
                        var _ackRaw = _ackResp.content;
                        var _cleanAck = _ackRaw
                            .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
                            .replace(/<\/?think(ing)?>/gi, '')
                            .replace(/<qqq_tool_call>[\s\S]*?<\/qqq_tool_call>/gi, '')
                            .replace(/<\/?think>|<\/?thinking>|<qqq_tool_call>|<\/qqq_tool_call>/gi, '')
                            .replace(/\n{3,}/g, '\n\n')
                            .trim();
                        if (!_cleanAck || _cleanAck.length < 3) _cleanAck = 'Guide received';
                        // ★ UI 纪要与「入不入会话」解耦：确认文本恒挂引导条目（_guideAckText），
                        //   渲染端只认这一处 → 无论确认消息是否入会话，绿条都能随终稿重写完整还原。
                        _guideMsg._guideAckText = _cleanAck;
                        // ★ 回传铁律（引导双连必死的根因）：请求携带 tools 时，本轮在飞链上的 assistant 消息
                        //   必须原样带回 reasoning_content —— 缺它上游必然 400「reasoning_content must be
                        //   passed back」。确认回复没带推理 → 只做 UI 纪要 + houses 归档，绝不入会话
                        //   （入 = 下一间 house 必挂；连发两次引导 = 第二次 400 直接被判死楼层）。
                        //   thinking 关（快档）→ 上游不校推理，历史形状无约束 → 照旧入会话。
                        var _thinkOn = !!(tier && tier.thinking && tier.thinking.type !== 'disabled');
                        if (_ackResp.reasoning_content || !_thinkOn) {
                            self.conversation.push({ role: 'assistant', content: _cleanAck, _guideAck: true, _floor: self._ctx.totalFloors, reasoning_content: _ackResp.reasoning_content || undefined });
                            _guideResumeHint = true;
                        } else {
                            self._log('⚠ guide ack: no reasoning_content — kept out of conversation (UI only)');
                            if (typeof self._writeFileLog === 'function') self._writeFileLog('⚠ guide ack: no reasoning_content — kept out of conversation floor=' + self._ctx.totalFloors);
                        }
                        // 归档
                        var _billG = self._lastBilling; self._lastBilling = null;
                        self._houses.push({ index: 'G' + (self._houseIndex || 0), type: 'guide_ack', tools: [], ms: Date.now() - _ackStart, reasoning: _ackResp.reasoning_content || '', answer: _ackResp.content, ts: new Date().toISOString(), wgeCost: _billG ? _billG.wgeCost : 0, model: _billG ? _billG.model : '', cacheHitRate: _billG ? _billG.cacheHitRate : -1, usage: _billG ? _billG.usage : null, billingSeq: _billG ? _billG.seq : 0, billingRequestId: _billG ? _billG.requestId : '', byok: _billG && _billG.byokRoute ? _billG.byokRoute : '', tier: self._lastTier ? self._lastTier.label : '' });
                        // ★ 更新绿条标记：两行格式，✅ 已收到引导 / 确认内容
                        var _aiDiv2 = self._activeAiDiv;
                        var _esc = window._escHtml || function (s) { return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
                        var _ackDisplay = _cleanAck.slice(0, 200);
                        if (_aiDiv2 && _aiDiv2._guideMarker) {
                            _aiDiv2._guideMarker.style.cssText = '';
                            _aiDiv2._guideMarker.className = 'msg-flow-guide-ack';
                            _aiDiv2._guideMarker.innerHTML = '<div class="msg-flow-guide-ack-hdr"><span class="msg-flow-icon">✅</span> Guide received</div><div class="msg-flow-guide-ack-body">' + _esc(_ackDisplay) + '</div>';
                            _aiDiv2._guideMarker = null;
                        } else if (_aiDiv2 && _aiDiv2._contentWrap) {
                            // ★ 兜底：marker 丢失时创建新的确认块（防绿条空洞）
                            var _ackEl = document.createElement('div');
                            _ackEl.className = 'msg-flow-guide-ack';
                            _ackEl.innerHTML = '<div class="msg-flow-guide-ack-hdr"><span class="msg-flow-icon">✅</span> Guide received</div><div class="msg-flow-guide-ack-body">' + _esc(_ackDisplay) + '</div>';
                            _aiDiv2._contentWrap.appendChild(_ackEl);
                        }
                        self._log('✅ guide ack: ' + _ackResp.content.slice(0, 120));
                    } else if (_ackResp && _ackResp.type === 'tool_calls') {
                        // 引导回合 AI 返回工具调用（noTools=true 下不应发生）
                        self._log('⚠ guide ack: AI returned tool_calls despite noTools, ignored');
                        // ★ 显示失败状态（替代空条）
                        var _aiDiv3 = self._activeAiDiv;
                        if (_aiDiv3 && _aiDiv3._guideMarker) {
                            _aiDiv3._guideMarker.style.cssText = '';
                            _aiDiv3._guideMarker.className = 'msg-flow-guide';
                            _aiDiv3._guideMarker.innerHTML = '<span class="msg-flow-icon">⚠️</span> ' + _qq('ai.guideAckFail', '引导确认异常，已跳过');
                            _aiDiv3._guideMarker = null;
                        }
                    } else {
                        // 网络错误或其他异常 → 标记失败，不阻塞（引导原文已入会话，语义不丢）
                        // ★ 原因不写死：网关 HTTP 错误 ≠ 超时（#5 里「我点的是停止，它写超时」同理）
                        var _ackGw = _guideAckIsGwError(self) ? 'ai.guideAckGwFail' : 'ai.guideAckTimeout';
                        var _ackGwFb = (_ackGw === 'ai.guideAckGwFail') ? '引导确认失败（网关错误），原文已入会话' : '引导确认超时，原文已入会话';
                        self._log('⚠ guide ack: no valid response (' + (self._exitReason || 'unknown') + '), text kept in conversation');
                        var _aiDiv4 = self._activeAiDiv;
                        if (_aiDiv4 && _aiDiv4._guideMarker) {
                            _aiDiv4._guideMarker.style.cssText = '';
                            _aiDiv4._guideMarker.className = 'msg-flow-guide';
                            _aiDiv4._guideMarker.innerHTML = '<span class="msg-flow-icon">⚠️</span> ' + _qq(_ackGw, _ackGwFb);
                            _aiDiv4._guideMarker = null;
                        }
                    }
                    // 确认回合结束 → 恢复被延迟的最终回复（若有）
                    onGuideAckDone();
                    // ★ 引导模式主动解除：确认处理完毕必须恢复普通流式渲染，否则 _doStreamRender 的
                    //   _guideMode 分支会丢弃后续所有段落 → UI 冻结至楼层完结（与渲染端自动解除双保险；
                    //   abortedForGuide 路径不走此处——由接管的新引导走完确认后解除）。
                    try {
                        if (self._activeAiDiv) { self._activeAiDiv._guideMode = false; self._activeAiDiv._guideModeSince = 0; }
                        // ★ 续渲净化：引导窗口内的流式残料按「丢弃」设计不再回补——清空渲染缓冲，
                        //   下一段正文从干净状态开始（与 onDone 收尾同款清法；_streamFullText 保留不动）。
                        self._streamBuf = ''; self._streamSplitCursor = 0; self._streamParas = [];
                        self._streamRenderedCount = 0; self._streamCodeFenceOpen = false;
                    } catch (_gd) { }
                    if (self._deferredFinalMsg) {
                        var _restoredContent = self._deferredFinalMsg.content;
                        self.conversation.push(self._deferredFinalMsg);
                        self._deferredFinalMsg = null;
                        self._log('↩ deferred final msg restored after guide ack');
                        // 计费
                        var _costGe = self._floorCostWge / 10000;
                        self.totalCostGe += _costGe;
                        self._lastCostDisplay = _costGe < 0.001 ? '<0.001' : _costGe.toFixed(4);
                        onCost(self._lastCostDisplay, self.totalCostGe, (self._floorHadBilling && self._floorCostWge === 0));
                        self._floorCompletedCleanly = true;
                        await onDone(_restoredContent, self._floorTiming);
                        return _restoredContent;
                    }
                    continue;
                }

                // ★ 2026-08-23: V23 preHouse absolut 自动压缩已退役——自动压缩收敛至
                //   compress-machine.js 三档机器（off/medium/full，楼层完结后 editOnly 一锅端，
                //   从不单独做 absolut——F80 定案：editOnly ⊇ absolut，单独做是白工分支）。

                self._houseIndex++;
                // ★ 网络重试预算不再按 house 归零（2026-09-17 livelock 修复）：旧逻辑每 house 重置
                //   → 连续失败计数恒 ≤1 → 「house++ / 3s / 重试」无限重试风暴（402 欠费风暴 718 发实锤，
                //   只能靠 20min 停滞看门狗强杀）。现改为跨 house 累积、成功响应才归零（见下方）。
                // ★ 跨面板写冲突预警：检查上一轮 AI 调用以来是否有其他面板修改了文件
                if (self._lastCallTs && typeof _panelId !== 'undefined') {
                    try {
                        var _p = window.parent || window;
                        if (_p.__qqq_getStaleFiles) {
                            var _stale = _p.__qqq_getStaleFiles(_panelId, self._lastCallTs);
                            if (_stale.length > 0) {
                                var _warn = '[System: ⚠️ The following files were modified by another panel since your last read. Re-read before editing: ' + _stale.join(', ') + ']';
                                self.conversation.push({ role: 'user', content: _warn, _system: true, _floor: self._ctx.totalFloors });
                                self._log('  ║ injected stale-files warning: ' + _stale.length + ' file(s)');
                            }
                        }
                    } catch (_) { }
                }
                self._lastCallTs = Date.now();
                var _hStart = Date.now();
                // ★ 引导续行（只活在请求副本，与确认回合 _ackView 同款手法）：确认回合后请求尾是
                //   assistant，模型易把确认当答复直接收尾 → 请求副本尾追一条 user 续行指令（会话零改动）；
                //   拿到响应才清（失败重试期间仍带，指令不丢）。
                var _cwView = self.conversation;
                if (_guideResumeHint) {
                    _cwView = self.conversation.concat([{ role: 'user', content: '[GUIDE ACK] The guide has been acknowledged. Now continue this floor according to the guide: if it changes direction, follow it; if it is a question or extra info, answer briefly and keep going. If work remains, call tools and carry on \u2014 do not end the floor with only an acknowledgement. If the task is already complete, give the final answer as usual.', _floor: self._ctx.totalFloors }]);
                }
                var response = await self._callGateway(_cwView, {
                    token: token,
                    onToken: onToken,
                    onReasoning: onReasoning,
                    onError: onError,
                    tier: tier,
                    noTools: opts.noTools || false
                });
                if (response) _guideResumeHint = false;

                if (!response) {
                    // ★ 网络中断自动重试 (SSE droppage, 非 HTTP 错误码)
                    // ─ 网关内部已用完 3次/线 ×2线 的重试，agent-loop 再兜底 3 次
                    if (!self._lastGatewayError) {
                        opts._netRetryCount = (opts._netRetryCount || 0) + 1;
                        if (opts._netRetryCount <= 3) {
                            var _wait = 3000 * opts._netRetryCount;
                            self._log('🔄 SSE dropped — auto-retry #' + opts._netRetryCount + '/3 in ' + (_wait / 1000) + 's');
                            _livePhaseSet(self, 'network');  // ★ 退避等待归入网络时间（红）——阶段机结算
                            await new Promise(function (r) { setTimeout(r, _wait); });
                            if (self._stopState !== 'sending') break;
                            maxIterations++;
                            self._lastGatewayMessage = '';
                            continue;
                        }
                    }
                    // ★ 2026-09-22 上下文硬墙自愈（q263 f233 三连 http_400 实锤）：上游 400 且报文
                    //   含精确数字（_ctxOverflow）→ 精确修正 max_tokens 后原样重试（非破坏：不弹组/
                    //   不改 messages）。弹组对 context-400 只是杯水车薪（一组仅几百 token，墙差
                    //   数千~数万）——弹一次顶一间 house，下一 house 立刻再撞墙 → 楼层必死。
                    if ((self._lastGatewayError === 400 || self._lastGatewayError === 422) && self._ctxOverflow && (opts._ctxCapRetried || 0) < 2) {
                        var _ov = self._ctxOverflow;
                        self._ctxOverflow = null;
                        var _fitMax = Math.max(1024, (_ov.limit || 1048576) - _ov.msgs - 512);
                        if (_fitMax < _ov.completion) {
                            opts._ctxCapRetried = (opts._ctxCapRetried || 0) + 1;
                            self._ctxMaxTokensOverride = _fitMax;
                            self._lastGatewayError = 0;
                            self._lastGatewayMessage = '';
                            self._floorOnErrorCalled = false;
                            self._sendTerminated = false;
                            maxIterations++;
                            self._log('→ ctx-overflow repair: max_tokens ' + _ov.completion + ' → ' + _fitMax + ' (msgs=' + _ov.msgs + ' limit=' + _ov.limit + ') — retry without pop');
                            if (typeof self._writeFileLog === 'function') self._writeFileLog('→ CTX-REPAIR floor=' + (self._ctx ? self._ctx.totalFloors : '?') + ' house=' + (self._houseIndex || '?') + ' max_tokens ' + _ov.completion + '→' + _fitMax + ' msgs=' + _ov.msgs + ' limit=' + _ov.limit);
                            continue;
                        }
                    }
                    // 自动修复（分类真理源：ContentGateway.HttpError.isAutoRepairable）
                    // ★ 预算计数（非一击即死）：旧实现 `!opts._repairAttempted` 一楼层只允许修一次 →
                    //   同因二次 400 直接判死楼层（引导双连必死的主因：第二发引导触发同型 400 时
                    //   已无修复预算）。现按次数计，上限 3。
                    // ★ 2026-11-03 上游过载（502/503/504）与对话内容无关 —— 禁走「弹组修复」：
                    //   旧行为每遇一次 503 就删掉最后一组 assistant+tool 并整段重发（数万 token），
                    //   而病因在供应商侧拥堵，砍历史只会毁掉上下文、下一发照样 503。
                    //   重试/切线路由网关层照旧，此处只把「改对话」这条路彻底排除。
                    if (!ContentGateway.HttpError.isGatewayDown(self._lastGatewayError)
                        && ContentGateway.HttpError.isAutoRepairable(self._lastGatewayError) && (opts._repairCount || 0) < 3) {
                        opts._repairCount = (opts._repairCount || 0) + 1;
                        self._lastGatewayError = 0;
                        // ★ 推理回传真因（上游原文点名 reasoning_content）→ 精确修复：摘掉本轮
                        //   缺 reasoning 的 assistant 消息（非破坏：不动历史、不动已完成 tool 往返）
                        if (/reasoning/i.test(self._lastUpstreamErrorText || '') && typeof self._repairReasoninglessAssistants === 'function') {
                            var _repairedRs = self._repairReasoninglessAssistants() || 0;
                            if (_repairedRs > 0) {
                                maxIterations++;
                                self._floorOnErrorCalled = false;
                                self._lastGatewayMessage = '';
                                self._lastUpstreamErrorText = '';
                                opts._netRetryCount = 0;
                                continue;
                            }
                        }
                        // ★ 2026-08-11: 先全量净化孤儿 tool（400 "tool must be a response..." 根治）
                        //   旧逻辑只弹「最后 assistant(tool_calls) 及其后」——孤儿在开头/中间时
                        //   弹不掉 → house2 重试仍 400 → fatal（q1 f17 客户事故 + q181 f14 实锤）
                        var _repairedOrphans = 0;
                        if (typeof self._repairOrphanedToolCalls === 'function') {
                            _repairedOrphans = self._repairOrphanedToolCalls() || 0;
                        }
                        if (_repairedOrphans > 0) {
                            maxIterations++;
                            self._floorOnErrorCalled = false;
                            self._lastGatewayMessage = '';
                            opts._netRetryCount = 0;
                            continue;
                        }
                        // 兜底：无孤儿时弹最后一组（历史逻辑）
                        // ★ 找到最后一个 assistant(tool_calls)，截断其后所有消息
                        var conv2 = self.conversation;
                        var _poppedGroup = false;
                        for (var _rr = conv2.length - 1; _rr >= 0; _rr--) {
                            if (conv2[_rr] && conv2[_rr].role === 'assistant' && conv2[_rr].tool_calls) {
                                conv2.length = _rr;
                                _poppedGroup = true;
                                self._log('→ auto-repair: popped last assistant+tool group (idx=' + _rr + '), retrying...');
                                break;
                            }
                        }
                        if (_poppedGroup) {
                            maxIterations++;
                            self._floorOnErrorCalled = false;
                            self._lastGatewayMessage = '';
                            opts._netRetryCount = 0;  // ★ reset after repair
                            continue;
                        }
                        // ★ 本轮无任何可用修复手段（无可弹组）→ 归还预算，直接落 Error（禁无意义重发四次）
                        opts._repairCount = (opts._repairCount || 1) - 1;
                    }
                    // ★ auto-repair 不适用或已尝试 → 统一在此处报错（延迟报错，避免 UI 假死）
                    var _errMsg = self._lastGatewayMessage || '⚠️ Unexpected response. Conversation saved.';
                    self._lastGatewayMessage = '';
                    if (!self._floorOnErrorCalled && self._stopState === 'sending') {
                        self._floorFatal = true;  // ★ 标记致命失败
                        onError(_errMsg);
                    }
                    self._sendTerminated = true;  // ★ 强制终止 while 循环
                    // 不回滚 conversation — 保留已执行的 tool call 结果，用户可重试
                    return null;
                }
                // ★ 成功拿到响应 → 网络重试预算归零（连续失败预算跨 house 累积，防无限重试 livelock）
                opts._netRetryCount = 0;
                // 引导中断 → 继续循环（上面 _guidePending 检测会触发确认回合）
                if (response._abortedForGuide) {
                    continue;
                }
                // ★ 轮次分段入账已移交阶段机（_livePhaseSet，唯一记账口）：network 等待 / ai 流式
                //   在阶段切换时结算；此处不再 deferred 累加（deferred = 实时值先涨后回落 = 数字倒跳）
                // API 精确上下文 token 计数
                //   _lastApiPromptTokens: 发送时 conversation 的 token 数（用于动态帽）
                //   _lastApiTotalTokens: prompt + completion 的 token 数（用于按钮显示/压缩阈值）
                if (response._usage && response._usage.prompt_tokens) {
                    // ★ 诊断：检测跨 house 的 prompt tokens 骤降（>5%），记录完整现场
                    var _prevPrompt = self._lastApiPromptTokens;
                    if (_prevPrompt > 0 && response._usage.prompt_tokens < _prevPrompt * 0.95) {
                        var _dropPct = Math.round((1 - response._usage.prompt_tokens / _prevPrompt) * 100);
                        var _dropK = Math.round((_prevPrompt - response._usage.prompt_tokens) / 1000);
                        var _cLen = self.conversation.length;
                        var _cRoles = self.conversation.map(function (m) { return m.role + (m._biscuit ? ':bisc' : '') + (m._facts ? ':fcts' : '') + (m._floor ? ':f' + m._floor : '') + (m._dynamic ? ':dyn' : '') + (m._error ? ':err' : ''); }).join(',');
                        self._lastApiPromptTokens = response._usage.prompt_tokens;
                        if (typeof self._writeFileLog === 'function') {
                            self._writeFileLog('  🔴 PROMPT DROP ' + _dropPct + '% (' + _dropK + 'K) | prev=' + _prevPrompt + ' now=' + response._usage.prompt_tokens + ' | convLen=' + _cLen + ' | roles=' + _cRoles.slice(0, 500));
                        }
                    } else {
                        self._lastApiPromptTokens = response._usage.prompt_tokens;
                    }
                    var _compTok = response._usage.completion_tokens || 0;
                    self._lastApiCompletionTokens = _compTok;
                    self._accumulatedCompletionTokens = (self._accumulatedCompletionTokens || 0) + _compTok;
                    self._lastApiTotalTokens = response._usage.total_tokens || (response._usage.prompt_tokens + _compTok);
                    // ★ 每间 house 立即更新上下文按钮（服务器真理，不再等 quest 切换）
                    if (typeof updateCtxBtn === 'function') updateCtxBtn();
                    // ★ 诊断日志：记录服务器返回的精确 token 数
                    if (typeof self._writeFileLog === 'function') {
                        self._writeFileLog('  📊 api total_tokens=' + self._lastApiTotalTokens + ' prompt=' + self._lastApiPromptTokens + ' completion=' + (response._usage.completion_tokens || 0) + ' (floor ' + self._ctx.totalFloors + ', house ' + self._houseIndex + ')');
                    }
                }

                if (response.type === 'message') {
                    // ★ 引导在最终回复流式期间到达 → 暂存回复，先处理引导确认，再重新获取最终回复
                    if (self._guidePending && self._guideMessage) {
                        self._log('⚠ final response arrived but guide pending — deferring');
                        var _deferredMsg = { role: 'assistant', content: response.content, _floor: self._ctx.totalFloors, reasoning_content: response.reasoning_content || undefined };
                        self._deferredFinalMsg = _deferredMsg;
                        maxIterations++;  // 不消耗迭代配额
                        continue;
                    }
                    // ★ SSE 服务端错误截断：内容不完整，推入 conversation 但触发 fatal（非正常 onDone）
                    if (response._truncatedByError) {
                        var _bill = self._lastBilling; self._lastBilling = null;
                        var _cd = self._lastCacheDiag; self._lastCacheDiag = null;
                        if (!_bill) self._log('⚠ ghost house: no billing data for house #' + self._houseIndex + ' (truncated final)');
                        self._houses.push({ index: self._houseIndex, type: self._compressFloor ? 'f3' : 'final', tools: [], ts: new Date().toISOString(), ms: Date.now() - _hStart, reasoning: response.reasoning_content || '', answer: response.content || '', wgeCost: _bill ? _bill.wgeCost : 0, model: _bill ? _bill.model : '', cacheHitRate: _bill ? _bill.cacheHitRate : -1, usage: _bill ? _bill.usage : null, billingSeq: _bill ? _bill.seq : 0, billingRequestId: _bill ? _bill.requestId : '', byok: _bill && _bill.byokRoute ? _bill.byokRoute : '', cacheDiag: _cd || undefined });
                        var _truncContent = self._streamingContent || response.content;
                        self._streamingContent = null;
                        self.conversation.push({ role: 'assistant', content: _truncContent, _truncated: true, _floor: self._ctx.totalFloors, reasoning_content: response.reasoning_content || undefined });
                        var _costGe = self._floorCostWge / 10000;
                        self.totalCostGe += _costGe;
                        self._lastCostDisplay = _costGe < 0.001 ? '<0.001' : _costGe.toFixed(4);
                        onCost(self._lastCostDisplay, self.totalCostGe, (self._floorHadBilling && self._floorCostWge === 0));
                        self._floorFatal = true;
                        var _truncErr = 'AI response truncated: server error ' + (response._sseErrorCode || '?') + '. Partial content preserved.';
                        self._lastGatewayMessage = _truncErr;
                        onError(_truncErr);
                        self._sendTerminated = true;
                        return null;
                    }
                    var _bill = self._lastBilling; self._lastBilling = null;
                    var _cd = self._lastCacheDiag; self._lastCacheDiag = null;
                    if (!_bill) self._log('⚠ ghost house: no billing data for house #' + self._houseIndex + ' (final)');
                    self._houses.push({ index: self._houseIndex, type: self._compressFloor ? 'f3' : 'final', tools: [], ts: new Date().toISOString(), ms: Date.now() - _hStart, reasoning: response.reasoning_content || '', answer: response.content || '', wgeCost: _bill ? _bill.wgeCost : 0, model: _bill ? _bill.model : '', cacheHitRate: _bill ? _bill.cacheHitRate : -1, usage: _bill ? _bill.usage : null, billingSeq: _bill ? _bill.seq : 0, billingRequestId: _bill ? _bill.requestId : '', byok: _bill && _bill.byokRoute ? _bill.byokRoute : '', cacheDiag: _cd || undefined, tier: self._lastTier ? self._lastTier.label : '' });
                    // ★ P10/P11 根治：优先用 API 完整返回（权威），流式累积为备
                    var _finalContent = response.content || self._streamingContent;
                    self._streamingContent = null;

                    // ★ 2026-09-08 q242 f158/f160 根治：上游在超大单行饼干会话中偶发把回复的换行
                    //   全变成空格（nl=0 长文 + 无双空格 = \n+→' ' 确定性变换特征；f37/f148/f158/f160
                    //   全在 q242 最终回复屋，工具结果换行正常）。markdown 标题/表格结构在存储层即毁，
                    //   渲染守卫无法凭空恢复 → 完结前自动追加一次静默「重排屋」：
                    //   只发「修复指令+坏原文」mini 上下文（★ 2026-09-08 f160 二修：不再带全量 142K
                    //   会话——贵 100 倍 + 单行大饼干上下文会再次诱导上游压行致修复必败），走快档
                    //   （重排是简单任务，快档零压行史），成功即替换坏文本，失败保留原文正常完结
                    //   （修复屋任何异常都不影响楼层终局）。
                    if (!self._noNlRepairDone && !self._compressFloor && response._finishReason !== 'length'
                        && typeof _finalContent === 'string' && _finalContent.length >= 500 && !self._sendTerminated) {
                        var _nlChk2 = (_finalContent.match(/\n/g) || []).length;
                        var _blocky = /(^|\s)#{1,6}\s/.test(_finalContent) || _finalContent.indexOf('```') >= 0 || (_finalContent.match(/\|/g) || []).length >= 8;
                        // nl<3（全压扁）或平均行 >200 字符（部分压行，nl 2-5 型漏网）都触发
                        var _nlStretch = _finalContent.length / Math.max(1, _nlChk2);
                        if ((_nlChk2 < 3 || _nlStretch > 200) && _blocky) {
                            try {
                                self._noNlRepairDone = true;
                                self._log('🛠 NO-NL repair: floor=' + self._ctx.totalFloors + ' house=' + self._houseIndex + ' len=' + _finalContent.length + ' nl=' + _nlChk2);
                                if (typeof self._writeFileLog === 'function') self._writeFileLog('🛠 NO-NL repair floor=' + self._ctx.totalFloors + ' len=' + _finalContent.length + ' nl=' + _nlChk2 + ' → 追加静默重排屋');
                                var _rStart = Date.now();
                                // ★ 修复请求 mini 化：只发「指令+坏原文」（~1.5K tokens）——不带全量会话、
                                //   不 push/pop conversation（零副作用）；档位 = 快档字面量（maxTokens 缺省
                                //   回落 ContentGateway.MAX_RESPONSE_TOKENS，零全局依赖）。
                                var _repairConv = [{ role: 'system', content: '你是 Markdown 排版修复助手：只按指令重新分行，不改动任何文字、不增删任何信息。' }, { role: 'user', content: '[内部修复请求] 下面这段文本的换行符在传输中全部丢失，导致 Markdown 的标题/表格/列表/段落结构损坏。请按 Markdown 重新排版输出：每个 # 或 ## 标题独占一行；每个表格行（含表头行、:--- 分隔行、数据行）各自独占一行并用真实换行分隔；每个列表项独占一行；段落之间用空行分隔。文字一字不改、信息零删减，禁止任何解释与前后缀，直接输出修正后的完整内容。\n\n原文：\n' + _finalContent }];
                                // ★ 2026-09-09 gaea f46 三修：token 必须传真 JWT（作用域内 `token`，与主调用同源）——
                                //   旧版传 `token: function () { }` 空函数是 truthy → chatFetch 不走 _getToken() 兜底 →
                                //   Authorization: `Bearer function () { }` → Go Auth Parse 失败 → 401 INVALID_TOKEN
                                //   （nginx 实锤 59B body 逐字节 = INVALID_TOKEN）→ 修复屋必败保留原文（f46 实锤）。
                                var _repairResp = await self._callGateway(_repairConv, { token: token, onReasoning: function () { }, onError: onError, tier: { model: 'fast', thinking: { type: 'disabled' }, effort: null, label: '1-Fast' }, noTools: true });

                                var _rBill = self._lastBilling; self._lastBilling = null;
                                if (_repairResp && _repairResp.type === 'message' && _repairResp.content && !_repairResp._truncatedByError && !_repairResp._abortedForGuide) {
                                    var _rNl = (_repairResp.content.match(/\n/g) || []).length;
                                    if (_rNl >= 3 && _repairResp.content.length >= _finalContent.length * 0.6) {
                                        _finalContent = _repairResp.content;
                                        self._houses.push({ index: 'R' + (self._houseIndex || 0), type: 'repair_nl', tools: [], ts: new Date().toISOString(), ms: Date.now() - _rStart, reasoning: _repairResp.reasoning_content || '', answer: _repairResp.content, wgeCost: _rBill ? _rBill.wgeCost : 0, model: _rBill ? _rBill.model : '', cacheHitRate: _rBill ? _rBill.cacheHitRate : -1, usage: _rBill ? _rBill.usage : null, billingSeq: _rBill ? _rBill.seq : 0, billingRequestId: _rBill ? _rBill.requestId : '', byok: _rBill && _rBill.byokRoute ? _rBill.byokRoute : '', tier: '1-Fast' });
                                        if (typeof self._writeFileLog === 'function') self._writeFileLog('✅ NO-NL repair OK floor=' + self._ctx.totalFloors + ' len=' + _finalContent.length + ' nl=' + _rNl);
                                        self._log('✅ NO-NL repair OK: nl=' + _rNl + ' len=' + _finalContent.length);
                                    } else {
                                        if (typeof self._writeFileLog === 'function') self._writeFileLog('⚠ NO-NL repair FAIL floor=' + self._ctx.totalFloors + ' still nl=' + _rNl + ' len=' + _repairResp.content.length + ' — 保留原文完结');
                                        self._log('⚠ NO-NL repair FAIL: still nl=' + _rNl + ' — 保留原文');
                                    }
                                } else {
                                    if (typeof self._writeFileLog === 'function') self._writeFileLog('⚠ NO-NL repair no-response floor=' + self._ctx.totalFloors + ' — 保留原文完结');
                                }
                            } catch (_rErr) {
                                if (typeof self._writeFileLog === 'function') self._writeFileLog('⚠ NO-NL repair exception: ' + (_rErr && _rErr.message ? _rErr.message : String(_rErr)) + ' — 保留原文完结');
                            }
                        }
                    }

                    var assistantMsg = { role: 'assistant', content: _finalContent, _floor: self._ctx.totalFloors, reasoning_content: response.reasoning_content || undefined };
                    var _lastConv = self.conversation[self.conversation.length - 1];
                    if (_lastConv && _lastConv._truncated && _lastConv._floor === self._ctx.totalFloors) {
                        self.conversation[self.conversation.length - 1] = assistantMsg;
                    } else {
                        self.conversation.push(assistantMsg);
                    }
                    var costGe = self._floorCostWge / 10000;
                    self.totalCostGe += costGe;
                    self._lastCostDisplay = costGe < 0.001 ? '<0.001' : costGe.toFixed(4);
                    onCost(self._lastCostDisplay, self.totalCostGe, (self._floorHadBilling && self._floorCostWge === 0));
                    // ★ 最终回复也需更新时钟 GE 显示（之前仅 tool_calls 路径有）
                    // ★ 多目标全集（详 panel-clock「楼层时钟多目标集」）：活动指针可能被切 quest/跨面板事件夺走——恒遍历全副本
                    var _costElsF = (typeof _floorClockElsOf === 'function') ? _floorClockElsOf(self) : (self._activeAiDiv ? [self._activeAiDiv] : []);
                    for (var _cf = 0; _cf < _costElsF.length; _cf++) {
                        var _cElF = _costElsF[_cf] && _costElsF[_cf]._clockCost;
                        if (!_cElF) continue;
                        _cElF._rawGe = costGe.toFixed(4);
                        _cElF._rawListGe = (self._floorListWge / 10000).toFixed(4);
                        _cElF._floorListMiss = !!self._floorListMiss;
                        _cElF.textContent = costGe.toFixed(2) + ' ge' + ((self._floorHadBilling && self._floorCostWge === 0) ? ' Free' : '') + (self._floorByokUsed ? ' BYOK' : '');
                        _cElF.style.color = (self._floorHadBilling && self._floorCostWge === 0) ? '#859900' : ((!self._floorListMiss && self._floorListWge > self._floorCostWge) ? '#e6b800' : '');
                        _cElF._houses = self._houses;
                        _cElF._floorNum = self._currentFloorNum;
                        _cElF._passby = { questId: self._questId, floorNum: self._currentFloorNum, houses: (self._passbyBaseHouses || 0) + (self._houses ? self._houses.length : 0), tokens: (self._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(self) : 0), wge: (self._passbyBaseWge || 0) + (self._floorCostWge || 0), drift: self._serverDrift || 0, city: self._serverCity || '' };
                    }
                    if (self._billingDebug) { _logBillingSummary(self); }
                    self._floorCompletedCleanly = true;  // ★ 看门狗：AI 正常回复
                    // ★ 2026-09-11 q282 f5/f6 四修（修复屋落点闭环）：onDone 必须传 _finalContent（修复后
                    //   文本）——旧传 response.content（修复前）→ 面板权威渲染 + ai_html 快照 + 显示视图
                    //   全是坏文本，修复屋只写进 conversation（盘上对、显示坏，修复成功仍五连发实锤）。
                    //   未触发修复时 _finalContent === response.content，零行为变化。
                    await onDone(_finalContent, self._floorTiming);
                    return _finalContent;
                }

                if (response.type === 'tool_calls') {

                    var _tools = response.tool_calls.map(function (tc) {
                        var _name = tc.function.name;
                        if (typeof tc.function.arguments !== 'string') return { name: _name, args: tc.function.arguments };
                        // ★ 安全解析：偶发生成畸形 JSON，容错处理
                        try { return { name: _name, args: JSON.parse(tc.function.arguments) }; } catch (_e1) {
                            // L1: 去末尾逗号（},] 前的逗号是 JSON 语法错误，去掉不改语义）
                            try {
                                var _sanitized = tc.function.arguments.replace(/,\s*([}\]])/g, '$1');
                                try { return { name: _name, args: JSON.parse(_sanitized) }; } catch (_e2a) {
                                    // L1.5: 去除控制字符（JSON 字符串中非法）
                                    var _noCtrl = _sanitized.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
                                    try { return { name: _name, args: JSON.parse(_noCtrl) }; } catch (_e2b) {
                                        // L2: 全部失败 → 空 object 降级
                                        self._log('⚠ JSON parse failed for ' + _name + ' args (len=' + tc.function.arguments.length + '): ' + _e1.message.slice(0, 80) + ' → fallback {}');
                                        return { name: _name, args: {} };
                                    }
                                }
                            } catch (_e2) {
                                self._log('⚠ JSON parse ANOMALY for ' + _name + ' args: ' + (_e2.message || '').slice(0, 60));
                                return { name: _name, args: {} };
                            }
                        }
                    });
                    var _bill2 = self._lastBilling; self._lastBilling = null;
                    var _cd2 = self._lastCacheDiag; self._lastCacheDiag = null;
                    if (!_bill2) {
                        self._log('⚠ ghost house: no billing data for house #' + self._houseIndex + ' (tools)');
                    }
                    self._houses.push({ index: self._houseIndex, type: self._compressFloor ? 'f3' : 'tools', tools: _tools, toolResults: [], ts: new Date().toISOString(), ms: Date.now() - _hStart, reasoning: response.reasoning_content || '', wgeCost: _bill2 ? _bill2.wgeCost : 0, model: _bill2 ? _bill2.model : '', cacheHitRate: _bill2 ? _bill2.cacheHitRate : -1, usage: _bill2 ? _bill2.usage : null, billingSeq: _bill2 ? _bill2.seq : 0, billingRequestId: _bill2 ? _bill2.requestId : '', byok: _bill2 && _bill2.byokRoute ? _bill2.byokRoute : '', cacheDiag: _cd2 || undefined, tier: self._lastTier ? self._lastTier.label : '' });
                    // ★ per-house ge display: 每间 house 即时更新右下角费用时更新右下角费用（纯 DOM，零服务器压力）
                    // ★ 多目标全集（详 panel-clock「楼层时钟多目标集」）：每房费用恒遍历全副本
                    var _rawGe5 = self._floorCostWge / 10000;
                    var _displayGe5 = typeof _formatGeDisplay === 'function' ? _formatGeDisplay(_rawGe5) : _rawGe5.toFixed(2);
                    var _rawGe5s = typeof _formatGeRaw === 'function' ? _formatGeRaw(_rawGe5) : _rawGe5.toFixed(4);
                    var _costTxt5 = _displayGe5 + ' ge' + ((self._floorHadBilling && self._floorCostWge === 0) ? ' Free' : '') + (self._floorByokUsed ? ' BYOK' : '');
                    var _costEls5 = (typeof _floorClockElsOf === 'function') ? _floorClockElsOf(self) : (self._activeAiDiv ? [self._activeAiDiv] : []);
                    for (var _c5 = 0; _c5 < _costEls5.length; _c5++) {
                        var _cEl5 = _costEls5[_c5] && _costEls5[_c5]._clockCost;
                        if (!_cEl5) continue;
                        _cEl5._rawGe = _rawGe5s;
                        _cEl5._rawListGe = (self._floorListWge / 10000).toFixed(4);
                        _cEl5._floorListMiss = !!self._floorListMiss;
                        _cEl5.textContent = _costTxt5;
                        _cEl5._houses = self._houses;
                        _cEl5._floorNum = self._currentFloorNum;
                        _cEl5._passby = { questId: self._questId, floorNum: self._currentFloorNum, houses: (self._passbyBaseHouses || 0) + (self._houses ? self._houses.length : 0), tokens: (self._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(self) : 0), wge: (self._passbyBaseWge || 0) + (self._floorCostWge || 0), drift: self._serverDrift || 0, city: self._serverCity || '' };
                        if ((self._floorHadBilling && self._floorCostWge === 0)) {
                            _cEl5.style.color = '#859900';
                        } else if (!self._floorListMiss && self._floorListWge > self._floorCostWge) {
                            _cEl5.style.color = '#e6b800';
                        } else {
                            _cEl5.style.color = '';
                        }
                    }
                    // ★ 2026-08-11: 文本工具回生（格式 E）的提示注入 content；原生 tool_calls 时 content = 正文
                    //   （assistant 消息带 tool_calls 时 content 应含正文，空串仅被部分上游容忍）
                    //   空 tool_calls 数组部分上游会拒收 → 无工具时不带 tool_calls 字段
                    // ★ 2026-08-11: thinking 模式必须原样回传 reasoning_content（q178 f29 http_400 事故：
                    //   F26 给 assistantToolMsg 加 content 后触发上游校验——有 content 的 assistant 消息
                    //   缺 reasoning_content → 400 "The reasoning_content in the thinking mode must be
                    //   passed back to the API."。agent-gateway 净化已删除，此处必须挂载）
                    var _tcArray = (response.tool_calls && response.tool_calls.length > 0) ? response.tool_calls : null;
                    var assistantToolMsg = {
                        role: 'assistant', content: response.content || '',
                        _floor: self._ctx.totalFloors,
                        reasoning_content: response.reasoning_content || undefined
                    };
                    if (_tcArray) assistantToolMsg.tool_calls = _tcArray;

                    // 通知 UI 有工具调用（不等工具执行完，实时反馈）
                    for (var tc = 0; tc < response.tool_calls.length; tc++) {
                        onToolCall(response.tool_calls[tc]);
                    }

                    // 并行执行工具 → 收集全部结果
                    var _toolStart = performance.now();
                    var _execResult = await self._executeToolCallsParallel(response.tool_calls, assistantToolMsg, onToolResult);

                    // ★ 原子推入 conversation：assistant tool_calls + 全部 tool 结果，无缝隙
                    //    防止 auto-save 在中间捕获断裂状态导致校验失败
                    if (_execResult && _execResult.assistantMsg) {
                        self.conversation.push(_execResult.assistantMsg);
                    }
                    var _pushedToolCount = 0;
                    if (_execResult && _execResult.allResults) {
                        for (var ri2 = 0; ri2 < _execResult.allResults.length; ri2++) {
                            var r2 = _execResult.allResults[ri2];
                            self.conversation.push({
                                role: 'tool',
                                tool_call_id: r2.call.id,
                                content: r2.content,
                                _floor: self._ctx.totalFloors
                            });
                            _pushedToolCount++;
                        }
                    }
                    // ★ 断言：推入的 tool 结果数应等于 assistant.tool_calls 数
                    var _expectedCount = response.tool_calls ? response.tool_calls.length : 0;
                    // ★ 诊断快照：toolpush（目录 4MB FIFO 轮转）
                    if (typeof self._dumpConversation === "function") {
                        var _tcSummary = (response.tool_calls || []).map(function (tc) { return { id: tc.id, name: tc.function.name }; });
                        var _resSummary = (_execResult && _execResult.allResults) ? _execResult.allResults.map(function (r) { return { id: r.call.id, name: r.call.function ? r.call.function.name : "?", contentLen: r.content ? r.content.length : 0 }; }) : [];
                        self._dumpConversation("toolpush", { toolCalls: _tcSummary, results: _resSummary, pushedCount: _pushedToolCount, expectedCount: _expectedCount });
                    }
                    if (_pushedToolCount !== _expectedCount) {
                        var _orphanMsg = '⚠ ORPHAN DETECTED at source: assistant has ' + _expectedCount + ' tool_calls but only ' + _pushedToolCount + ' tool results pushed (floor ' + self._ctx.totalFloors + ', house ' + self._houseIndex + ')';
                        self._log(_orphanMsg);
                        if (typeof self._writeFileLog === 'function') self._writeFileLog(_orphanMsg);
                        // 立即自愈：弹掉刚推入的不完整组
                        var conv3 = self.conversation;
                        for (var _pp = conv3.length - 1; _pp >= 0; _pp--) {
                            if (conv3[_pp] && conv3[_pp].role === 'assistant' && conv3[_pp].tool_calls) {
                                conv3.length = _pp;
                                break;
                            }
                        }
                    }
                }
                continue;  // 工具执行完毕，回到 while 循环顶部进入下一间 house
                // 不中断，给用户一个可读的结束
                var _utype = (response && response.type);
                var _uusage = (response && response._usage);
                var _umsg = '⚠ unexpected response type: ' + _utype + ' _usage=' + (_uusage ? JSON.stringify({ prompt: _uusage.prompt_tokens, total: _uusage.total_tokens, completion: _uusage.completion_tokens }) : 'null');
                self._log(_umsg);
                if (typeof self._writeFileLog === 'function') self._writeFileLog(_umsg);
                var _fallbackMsg = '⚠ AI returned an unexpected response type. Conversation preserved. You can continue or retry.';
                self.conversation.push({ role: 'assistant', content: _fallbackMsg, _floor: self._ctx.totalFloors });
                self._floorCompletedCleanly = true;  // ★ 看门狗：虽非理想但已给出可读结束
                await onDone(_fallbackMsg, self._floorTiming);
                return _fallbackMsg;
            }

            // 迭代耗尽 → 强制最终回答
            if (maxIterations <= 0) {
                self._houseIndex++;
                var _hFinalStart = Date.now();
                self._log('⚠ max iterations (200) reached, forcing final answer');
                self.conversation.push({ role: 'user', content: '[System: You have used all available tool calls. Now give your final answer based on what you have gathered so far. Be concise.]', _floor: self._ctx.totalFloors });
                var finalResp = await self._callGateway(self.conversation, {
                    token: token, onToken: onToken, onReasoning: onReasoning,
                    onError: onError, tier: tier, noTools: true
                });
                if (finalResp && finalResp.content) {
                    // ★ 引导在强制回复流式期间到达 → 循环已退出，本楼层再无人消费引导 → 就地收口
                    //   （旧实现：留下 pending 说“下次 send 再触发确认回合”——正是跳楼层泄漏的源头，已废）
                    if (self._guidePending && self._guideMessage) {
                        self._log('\u26a0 forced final response arrived with guide pending \u2014 closing guide window (undelivered)');
                        self._closeGuideUndelivered('forced_final');
                    }
                    var _bill3 = self._lastBilling; self._lastBilling = null;
                    var _cd3 = self._lastCacheDiag; self._lastCacheDiag = null;
                    self._houses.push({ index: self._houseIndex, type: self._compressFloor ? 'f3' : 'final', tools: [], summary: '(forced)', ts: new Date().toISOString(), ms: Date.now() - _hFinalStart, reasoning: finalResp.reasoning_content || '', answer: finalResp.content || '', wgeCost: _bill3 ? _bill3.wgeCost : 0, model: _bill3 ? _bill3.model : '', cacheHitRate: _bill3 ? _bill3.cacheHitRate : -1, usage: _bill3 ? _bill3.usage : null, billingSeq: _bill3 ? _bill3.seq : 0, billingRequestId: _bill3 ? _bill3.requestId : '', byok: _bill3 && _bill3.byokRoute ? _bill3.byokRoute : '', cacheDiag: _cd3 || undefined, tier: self._lastTier ? self._lastTier.label : '' });
                    // ★ 强制回答轮次分段入账同由阶段机结算（不再 deferred 累加）

                    // ★ 优先用 API 完整返回（权威），流式累积为备
                    var _finalContent2 = finalResp.content || self._streamingContent;
                    self._streamingContent = null;
                    self.conversation.push({ role: 'assistant', content: _finalContent2, _floor: self._ctx.totalFloors, reasoning_content: finalResp.reasoning_content || undefined });
                    var finalCostGe = self._floorCostWge / 10000;
                    self.totalCostGe += finalCostGe;
                    self._lastCostDisplay = finalCostGe < 0.001 ? '<0.001' : finalCostGe.toFixed(4);
                    onCost(self._lastCostDisplay, self.totalCostGe, (self._floorHadBilling && self._floorCostWge === 0));
                    // ★ 多目标全集（详 panel-clock「楼层时钟多目标集」）：强制收尾费用恒遍历全副本
                    var _costElsF2 = (typeof _floorClockElsOf === 'function') ? _floorClockElsOf(self) : (self._activeAiDiv ? [self._activeAiDiv] : []);
                    for (var _cf2 = 0; _cf2 < _costElsF2.length; _cf2++) {
                        var _cElF2 = _costElsF2[_cf2] && _costElsF2[_cf2]._clockCost;
                        if (!_cElF2) continue;
                        _cElF2._rawGe = finalCostGe.toFixed(4);
                        _cElF2._rawListGe = (self._floorListWge / 10000).toFixed(4);
                        _cElF2._floorListMiss = !!self._floorListMiss;
                        _cElF2.textContent = finalCostGe.toFixed(2) + ' ge' + ((self._floorHadBilling && self._floorCostWge === 0) ? ' Free' : '') + (self._floorByokUsed ? ' BYOK' : '');
                        _cElF2.style.color = (self._floorHadBilling && self._floorCostWge === 0) ? '#859900' : ((!self._floorListMiss && self._floorListWge > self._floorCostWge) ? '#e6b800' : '');
                        _cElF2._houses = self._houses;
                        _cElF2._floorNum = self._currentFloorNum;
                        _cElF2._passby = { questId: self._questId, floorNum: self._currentFloorNum, houses: (self._passbyBaseHouses || 0) + (self._houses ? self._houses.length : 0), tokens: (self._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(self) : 0), wge: (self._passbyBaseWge || 0) + (self._floorCostWge || 0), drift: self._serverDrift || 0, city: self._serverCity || '' };
                    }
                    self._floorCompletedCleanly = true;  // ★ 看门狗：强制回答成功
                    await onDone(finalResp.content, self._floorTiming);
                    return finalResp.content;
                }
                // 强制回答也失败 → 优雅降级，不丢上下文
                var _exhaustedMsg = (typeof _qq === 'function') ? _qq('ai.exhaustedMsg', '⚠ 已达到最大工具调用次数 (200)，但 AI 未能生成最终回答。对话上下文已保留，你可以继续提问。') : '⚠ 已达到最大工具调用次数 (200)，但 AI 未能生成最终回答。对话上下文已保留，你可以继续提问。';
                self.conversation.push({ role: 'assistant', content: _exhaustedMsg, _floor: self._ctx.totalFloors });
                self._floorCompletedCleanly = true;  // ★ 看门狗：已给出降级消息
                await onDone(_exhaustedMsg, self._floorTiming);
                return _exhaustedMsg;
            }

            // 不应到达这里，但兜底
            self._lastGatewayMessage = (typeof _qq === 'function') ? _qq('ai.floorAbortedMsg', '⚠️ 楼层异常中断，对话已保存。') : '⚠️ 楼层异常中断，对话已保存。';
            if (!self._floorOnErrorCalled && self._stopState === 'sending') {
                self._floorFatal = true;
                onError(self._lastGatewayMessage);
            }
            self._sendTerminated = true;
            return null;
        } catch (err) {
            self._log('✗ agent error: ' + (err.message || err));
            self._floorFatal = true;
            onError(err.message || String(err));
            return null;
        } finally {
            // ★ 楼层收口 = 引导窗口关闭（兜底总闸）：一切终止路径（stop / fatal / headless /
            //   异常抛出 / 自然完结）都不许留未消费引导——否则它会在下一个楼层复活。
            //   幂等：确认回合已消费完（pending=false）→ 零动作；仅恢复遗留的暂存最终回复。
            try { self._closeGuideUndelivered('floor_end'); } catch (_ge) { }
            // ★ 状态机闭环：致命失败 → 'fatal'（死胡同，仅"继续任务"可解）
            //   transition() 自动同步 _floorFatal 与 _stopState
            if (self._floorFatal) {
                self.transition('fatal');
            } else {
                self.transition('idle');
            }
        }
    };

    // ═══ 视觉预分析：图像 → 文本 ═══
    // 并行分析所有图片，MD5 缓存
    // 返回 [{id, description, cached}] — 失败图片静默跳过
    AgentLoop.prototype._simpleHash = function (str) {
        var h1 = 0, h2 = 0;
        for (var i = 0; i < str.length; i++) {
            h1 = ((h1 << 5) - h1) + str.charCodeAt(i);
            h1 |= 0;
            if (i % 2 === 0) {
                h2 = ((h2 << 5) - h2) + str.charCodeAt(i);
                h2 |= 0;
            }
        }
        return (h1 >>> 0).toString(16) + (h2 >>> 0).toString(16);
    };

    // ---- 网关调用 ----
    AgentLoop.prototype.getFloorTiming = function () {
        return this._floorTiming;
    };
    AgentLoop.prototype.getServerDrift = function () {
        return this._serverDrift;
    };

    // ---- 并行工具执行 ----
    // 返回 { allResults, assistantMsg }，由调用方原子推入 conversation
    // 避免 auto-save 在 tool_calls 与 tool 结果之间捕获断裂状态（校验：tool_calls 后必须紧跟 tool 消息）
    // opts._system=true → AI-visible only, NOT rendered in UI (E-Flow trigger, stale warnings, etc.)
    // opts._system unset/false → legacy _injected mode (rendered as guide block)
    AgentLoop.prototype.inject = function (message, opts) {
        opts = opts || {};
        var msg = { role: 'user', content: message, _floor: this._ctx.totalFloors };
        if (opts._system) {
            msg._system = true;
        } else {
            msg._injected = true;
        }
        this.conversation.push(msg);
        this._log('→ injected' + (opts._system ? ' [_system]' : '') + ': ' + message.slice(0, 60));
        return true;
    };

    // ═══ 压缩卡片渲染（复用引导消息 UI 模式） ═══
    // 插入压缩启动卡片（紫色）到当前 AI div
    AgentLoop.prototype._renderCompressStart = function (reason) {
        var _aiDiv = this._activeAiDiv;
        var _escHtml = window._escHtml || function (s) { return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
        var _ts = _fmtTime(new Date());
        // ★ auto 压缩卡片（仅在活跃楼层渲染，不推 conversation——手动压缩已用专用楼层）
        if (_aiDiv && _aiDiv._contentWrap) {
            var _startCard = document.createElement('div');
            _startCard.className = 'msg-flow-compress-start';
            _startCard.innerHTML = '<div class="msg-flow-compress-hdr"><span class="msg-flow-icon">📦</span> Compress started</div><div class="msg-flow-compress-body">' + _escHtml(_ts) + ' · ' + _escHtml(reason) + '</div>';
            _aiDiv._contentWrap.appendChild(_startCard);
            var _marker = document.createElement('div');
            _marker.className = 'msg-flow-guide';
            _marker.style.cssText = 'opacity:0.6;';
            _marker.innerHTML = '<span class="msg-flow-icon">⏳</span> Compressing...';
            _aiDiv._contentWrap.appendChild(_marker);
            _aiDiv._compressMarker = _marker;
        }
    };

    // 压缩完成后替换等待标记为成功/失败卡片
    AgentLoop.prototype._renderCompressResult = function (result) {
        var _aiDiv = this._activeAiDiv;
        var _escHtml = window._escHtml || function (s) { return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
        // ★ auto 压缩结果卡片（仅在活跃楼层渲染）
        if (_aiDiv && _aiDiv._compressMarker) {
            var _marker = _aiDiv._compressMarker;
            _aiDiv._compressMarker = null;
            if (result.compressed) {
                _marker.className = 'msg-flow-compress-success';
                _marker.style.cssText = '';
                _marker.innerHTML = '<div class="msg-flow-compress-success-hdr"><span class="msg-flow-icon">✅</span> Compress completed</div><div class="msg-flow-compress-success-body">' + _escHtml(result.detail) + '</div>';
            } else if (result.detail && (result.detail.indexOf('无需压缩') === 0 || result.detail.indexOf('所有楼层') === 0 || result.detail.indexOf('冷消息不足') === 0)) {
                _marker.className = 'msg-flow-guide';
                _marker.style.cssText = '';
                _marker.innerHTML = '<span class="msg-flow-icon">ℹ️</span> ' + _escHtml(result.detail);
            } else {
                _marker.className = 'msg-flow-compress-fail';
                _marker.style.cssText = '';
                _marker.innerHTML = '<div class="msg-flow-compress-fail-hdr"><span class="msg-flow-icon">✗</span> Compress failed</div><div class="msg-flow-compress-fail-body">' + _escHtml(result.detail || 'Unknown error') + '</div>';
            }
        }
    };

    // ---- 引导注入（新）：立即中断当前 house，让 AI 回复确认 ----
    // 如果 send() 正在执行 → abort 当前流 + 设置 _guidePending，确认回合在 while 循环中自动触发
    // 如果 send() 未执行 → 降级为普通 inject（等下次 Send）
    AgentLoop.prototype.injectGuide = function (message) {
        // ★ 楼层活性闸门（源头第一道）：引导只能进「正在跑的楼层」。
        //   楼层已收口（idle/stopping/fatal）或未分配楼层号 → 拒收（返回 false，UI 按未送达回填编辑条）。
        //   旧实现无此闸门：只要按钮点下去就设 pending，楼层恰好已结束 → 引导挂无人消费的 pending
        //   → 跨楼层复活（q497 实锤）。
        if (this._stopState !== 'sending' || !(this._currentFloorNum > 0)) {
            this._log('\u26a0 injectGuide rejected: no live floor (state=' + this._stopState + ' floor=' + this._currentFloorNum + ')');
            return false;
        }
        this._log('⚡ injectGuide: ' + message.slice(0, 60));
        // ★ 待确认期间连发：后一条并入同一条（禁单槽覆盖）。工具执行 / 识别等待期间 pending 会停留
        //   数十秒，这段窗口里再发一条 = 前一条原文直接消失：既不在会话里、也不进 _guideUndelivered，
        //   楼层里那条「确认中...」永远等不到结果。并入后仍是一条 [GUIDE]：确认回合一次覆盖两条，
        //   原文一字不丢、先后顺序保持（确认回合开始时 _guideMessage 已清空，不会并入在飞的那条）。
        this._guideMessage = this._guideMessage ? (this._guideMessage + '\n\n' + message) : message;
        this._guidePending = true;
        this._guideFloor = this._currentFloorNum;   // ★ 归属楼层戳（确认回合消费前必校验）
        // 立即 abort 当前流（如果有），触发 _abortedByGuide 分支
        if (this.abortController) {
            this.abort();
        }
        return true;
    };

    // ★ 兜底：若 agent-context.js 未加载，提供空壳防全站崩溃
    // ★ 兜底：若拆分出的文件未加载，提供空壳防全站崩溃
    if (!AgentLoop.prototype._analyzeImages) {
        AgentLoop.prototype._analyzeImages = async function () { return []; };
    }
    if (!AgentLoop.prototype._callVision) {
        AgentLoop.prototype._callVision = async function () { return null; };
    }
    if (!AgentLoop.prototype._callGateway) {
        AgentLoop.prototype._callGateway = async function () { return null; };
    }
    if (!AgentLoop.prototype._parseSSE) {
        AgentLoop.prototype._parseSSE = async function () { return null; };
    }
    if (!AgentLoop.prototype._executeToolCallsParallel) {
        AgentLoop.prototype._executeToolCallsParallel = async function (tc, am) { return { allResults: [], assistantMsg: am }; };
    }
    if (!AgentLoop.prototype._buildExecutionLayers) {
        AgentLoop.prototype._buildExecutionLayers = function (calls) { return [{ items: calls, fileMap: {} }]; };
    }
    if (!AgentLoop.prototype._canPlaceInLayer) {
        AgentLoop.prototype._canPlaceInLayer = function () { return true; };
    }
    if (!AgentLoop.prototype._mergeAccess) {
        AgentLoop.prototype._mergeAccess = function (e, i) { return i || e; };
    }
    if (!AgentLoop.prototype._buildDynamicContext) {
        AgentLoop.prototype._buildDynamicContext = function () { return ''; };
    }
    if (!AgentLoop.prototype._rebuildBackpack) {
        AgentLoop.prototype._rebuildBackpack = async function () { };
    }
    if (!AgentLoop.prototype._compressContext) {
        AgentLoop.prototype._compressContext = async function () { return { compressed: false, reason: 'module not loaded' }; };
    }

    // ★ 记账埋点：调试账单汇总（floor 完结时调用）
    function _logBillingSummary(ag) {
        if (!ag || !ag._houses) return;
        var houses = ag._houses;
        var floorCost = ag._floorCostWge || 0;
        var lines = [];
        lines.push('══════ BILLING DEBUG — floor ' + (ag._ctx && ag._ctx.totalFloors) + ' ══════');
        lines.push('  floor_id: ' + (ag._floorId || '?'));
        lines.push('  total costWge: ' + floorCost + ' (' + (floorCost / 10000).toFixed(4) + ' ge)');
        lines.push('  free window: ' + (ag._floorCostWge === 0 ? 'YES(all free)' : 'NO'));
        lines.push('  houses: ' + houses.length);
        for (var i = 0; i < houses.length; i++) {
            var h = houses[i];
            var wge = h.wgeCost || 0; var ge = wge / 10000;
            var usageStr = '';
            if (h.usage) {
                usageStr = ' prompt=' + (h.usage.prompt_tokens || 0) +
                    ' compl=' + (h.usage.completion_tokens || 0) +
                    ' cached=' + (h.usage.cached_tokens || 0) +
                    ' noncached=' + (h.usage.non_cached_tokens || 0);
            }
            lines.push('  H' + i + ': type=' + (h.type || '?') +
                ' wgeCost=' + wge + ' (=' + ge.toFixed(4) + ' ge)' +
                ' model=' + (h.model || '?') +
                ' cacheHit=' + (h.cacheHitRate >= 0 ? h.cacheHitRate.toFixed(1) + '%' : '-') +
                ' billingSeq=' + (h.billingSeq || 0) +
                ' requestId=' + (h.billingRequestId || '') +
                usageStr);
            // ★ 缓存诊断
            if (h.cacheDiag) {
                var cd = h.cacheDiag;
                if (cd.diffReason === 'prefix_match') {
                    lines.push('       cache: ✅ HIT (prefix match, ' + cd.currSnapshot.msgCount + ' msgs)');
                } else if (cd.diffReason === 'first_call') {
                    lines.push('       cache: 🆕 first call (' + cd.currSnapshot.msgCount + ' msgs)');
                } else {
                    lines.push('       cache: ❌ MISS @ idx=' + cd.firstDiffIdx + ' — ' + cd.diffReason);
                }
            }
        }
        if (typeof console !== 'undefined' && console.log) {
            console.log(lines.join('\n'));
        }
    }

    // ═══ 每 agent 独立流式渲染（拒绝全局 _activeAgent） ═══
    AgentLoop.prototype._doStreamRender = function () {
        var aiDiv = this._activeAiDiv;
        if (!aiDiv || !aiDiv._contentWrap) return;  // ★ Card 已驱逐或 DOM 不完整
        if (this._sendTerminated || this._stopState !== 'sending') {
            aiDiv._renderScheduled = false;
            aiDiv._dirty = false;
            return;
        }
        if (!aiDiv._dirty) { aiDiv._renderScheduled = false; return; }
        aiDiv._renderScheduled = false;
        if (aiDiv._guideMode) {
            // ★ 引导渲染模式解除（双条件）：① 确认回合已处理完——唯一真相源 = `_guideMarker` 已被
            //   agent-loop 引导段三处清 null（成功/异常/超时任一分支）；② 兜底保险丝——进入引导
            //   模式超 90s 未解除（防任何漏清路径把流式渲染吞到楼层完结）。历史 bug：漏解除 →
            //   引导后所有流式段落被丢弃不渲染 → UI 冻结至 onDone/onError（长楼层 = 用户视角「假死」）。
            var _gDone = aiDiv._guideMarker == null;
            var _gAge = aiDiv._guideModeSince ? (Date.now() - aiDiv._guideModeSince) : 0;
            if (_gDone || _gAge > 90000) {
                aiDiv._guideMode = false;
                aiDiv._guideModeSince = 0;
                // 解除后落入下方正常渲染流程（引导时刻被丢弃的旧缓冲按设计保持弃用）
            } else {
                this._streamRenderedCount = (this._streamParas || []).length;
                for (var _gpi = 0; _gpi < (this._streamParas || []).length; _gpi++) this._streamParas[_gpi] = null;
                aiDiv._dirty = false;
                return;
            }
        }
        var rendered = this._streamRenderedCount || 0;
        var paras = this._streamParas || [];
        var _rm = typeof renderMarkdown === 'function' ? renderMarkdown : function (s) { return s; };
        // ★ 确保 _lastParaEl 存在（创建时自然在末尾），后续静态段落插在它之前
        if (!aiDiv._lastParaEl) {
            aiDiv._lastParaEl = document.createElement('div');
            aiDiv._lastParaEl.className = 'stream-para';
            aiDiv._contentWrap.appendChild(aiDiv._lastParaEl);
        }
        while (rendered < paras.length) {
            var para = paras[rendered];
            if (para && para.trim()) {
                var pEl = document.createElement('div');
                pEl.className = 'stream-para';
                pEl.innerHTML = _rm(para);
                // ★ 插入 _lastParaEl 之前：保证静态段落在上，实时打字块始终在最底部
                aiDiv._contentWrap.insertBefore(pEl, aiDiv._lastParaEl);
                // ★ P10/P11 根治：流式段落同步写入 agent 自身内容缓冲区（脱离 DOM 依赖）
                this._streamingContent = this._streamingContent || '';
                if (this._streamingContent) this._streamingContent += '\n\n';
                this._streamingContent += para;
            }
            paras[rendered] = null;
            rendered++;
        }
        this._streamRenderedCount = rendered;
        if (this._streamCodeFenceOpen && this._streamBuf) {
            var _codeContent = this._streamBuf;
            var _firstNL = _codeContent.indexOf('\n');
            if (_firstNL > 0 && /^```/.test(_codeContent)) _codeContent = _codeContent.slice(_firstNL + 1);
            var _esc = typeof escHtml === 'function' ? escHtml : function (s) { return String(s).replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
            aiDiv._lastParaEl.innerHTML = '<pre><code>' + _esc(_codeContent) + '</code></pre>';
        } else {
            // ★ 只渲染 _buf 中 _splitCursor 之后的尾部（未完成段落），
            //   已完成段落已作为独立 div 渲染在 _lastParaEl 上方，
            //   全量渲染 _buf 会导致前半部分重复出现两次
            var _trailStart = this._streamSplitCursor || 0;
            var _trailing = this._streamBuf ? this._streamBuf.slice(_trailStart) : '';
            // ★ streamTail：打字期未闭合的 == 先藏住（避免半截标记闪成裸符号）；终稿渲染不带该参数
            aiDiv._lastParaEl.innerHTML = _rm(_trailing, { streamTail: true });
        }
        aiDiv._dirty = false;
        // ★ 渲染后滚到底（尊重用户手动上滚，不用 force）
        if (typeof scrollToBottom === 'function') scrollToBottom();
    };

    return AgentLoop;
})();

// ★ 上下文快照：对比两次 API 调用发送的消息数组，定位缓存断裂点
// 返回 { prevSnapshot, currSnapshot, firstDiffIdx, diffReason, prevMsgKeys, currMsgKeys }
// ★ 定义在 IIFE 外，供 agent-gateway.js 调用
function _snapshotMessages(messages, prevSnapshot) {
    var _makeKeys = function (m) {
        var keys = [];
        if (!m) return '(null)';
        keys.push(m.role || '?');
        if (m._injected) keys.push('inj');
        if (m._dynamic) keys.push('dyn');
        if (m._guideAck) keys.push('ack');
        if (m._truncated) keys.push('trunc');
        if (m._floor !== undefined) keys.push('f' + m._floor);
        var content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
        keys.push('len=' + content.length);
        if (m.tool_calls) keys.push('tc=' + m.tool_calls.length);
        if (m.tool_call_id) keys.push('tid');
        return keys.join('|');
    };

    var _makeSnapshot = function (msgs) {
        var count = msgs.length;
        var firstKeys = [];
        var lastKeys = [];
        var prefixParts = [];
        var n = Math.min(10, count);
        for (var i = 0; i < n; i++) {
            var k = _makeKeys(msgs[i]);
            firstKeys.push(k);
            prefixParts.push(k);
        }
        for (var j = Math.max(0, count - 3); j < count; j++) {
            lastKeys.push(_makeKeys(msgs[j]));
        }
        var prefixHash = prefixParts.join('\n');
        return {
            msgCount: count,
            prefixHash: prefixHash,
            firstMsgKeys: firstKeys,
            lastMsgKeys: lastKeys
        };
    };

    var curr = _makeSnapshot(messages);

    if (!prevSnapshot) {
        return { prevSnapshot: null, currSnapshot: curr, firstDiffIdx: null, diffReason: 'first_call', prevMsgKeys: null, currMsgKeys: curr.firstMsgKeys };
    }

    // 快速路径：prefix hash 相同 → 缓存命中
    // ★ prefix cache 只看前缀，不看总消息数；工具循环每 house 加 2 条消息 msgCount 必定不同
    if (curr.prefixHash === prevSnapshot.prefixHash) {
        return { prevSnapshot: prevSnapshot, currSnapshot: curr, firstDiffIdx: -1, diffReason: 'prefix_match', prevMsgKeys: prevSnapshot.firstMsgKeys, currMsgKeys: curr.firstMsgKeys };
    }

    // 慢速路径：逐条对比前 50 条消息，找到第一个差异点
    var maxCmp = Math.min(50, Math.max(curr.msgCount, prevSnapshot.msgCount));
    var firstDiff = -1;
    var reason = '';
    for (var i2 = 0; i2 < maxCmp; i2++) {
        var prevKey = i2 < prevSnapshot.msgCount ? _makeKeys(messages[i2]) : '(missing)';
        // Note: messages is the current array; for prev we use prevSnapshot's stored keys
        var prevStoredKey = (prevSnapshot.firstMsgKeys && i2 < prevSnapshot.firstMsgKeys.length) ? prevSnapshot.firstMsgKeys[i2] : ((i2 < prevSnapshot.msgCount) ? '(msg-' + i2 + ')' : '(eos)');
        var currKey = i2 < curr.msgCount ? _makeKeys(messages[i2]) : '(eos)';
        if (prevStoredKey !== currKey) {
            firstDiff = i2;
            if (i2 >= curr.msgCount) {
                reason = 'msg_removed@' + i2 + ' prev=[' + prevStoredKey + '] curr=(eos)';
            } else if (i2 >= prevSnapshot.msgCount) {
                reason = 'msg_added@' + i2 + ' prev=(eos) curr=[' + currKey + ']';
            } else if (curr.msgCount !== prevSnapshot.msgCount) {
                reason = 'msg_diff@' + i2 + ' count_changed prev=' + prevSnapshot.msgCount + ' curr=' + curr.msgCount;
            } else {
                reason = 'msg_diff@' + i2 + ' prev=[' + prevStoredKey + '] curr=[' + currKey + ']';
            }
            break;
        }
    }
    if (firstDiff < 0) {
        reason = 'diff_beyond_' + maxCmp + ' (msgCount prev=' + prevSnapshot.msgCount + ' curr=' + curr.msgCount + ')';
    }

    return {
        prevSnapshot: prevSnapshot,
        currSnapshot: curr,
        firstDiffIdx: firstDiff,
        diffReason: reason,
        prevMsgKeys: prevSnapshot.firstMsgKeys,
        currMsgKeys: curr.firstMsgKeys
    };
}

// ═══ 诊断日志：conversation 快照（toolpush 目录 4MB FIFO 轮转，超限删最旧） ═══
var _dumpConvRotateScanAt = 0;   // FIFO 目录扫描节流时间戳（每 60s 至多一次）
AgentLoop.prototype._dumpConversation = function (tag, extra) {
    if (typeof window !== "undefined" && window.__qqq_file_log === false) return;
    var self = this;
    var root = (typeof questStore !== "undefined" && questStore.getProjectRoot) ? questStore.getProjectRoot() : null;
    if (!root) return;
    var logDir = root.replace(/\\/g, "/") + "/_qqq/new_log";
    var fname = tag + "-f" + self._ctx.totalFloors + "-h" + self._houseIndex + ".json";
    var logPath = logDir + "/" + fname;

    var summary = self.conversation.map(function (m) {
        if (!m) return null;
        var s = { role: m.role };
        if (m.content) s.contentLen = (typeof m.content === "string" ? m.content.length : 0);
        if (m.tool_calls) s.tool_calls = m.tool_calls.map(function (tc) { return { id: tc.id, name: tc.function.name }; });
        if (m.tool_call_id) s.tool_call_id = m.tool_call_id;
        if (m._system) s._system = true;
        if (m._persistent) s._persistent = true;
        if (m._floor) s._floor = m._floor;
        if (m._truncated) s._truncated = true;
        if (m._guideAck) s._guideAck = true;
        return s;
    });

    var payload = {
        ts: new Date().toISOString(),
        floor: self._ctx.totalFloors,
        house: self._houseIndex,
        msgCount: self.conversation.length,
        messages: summary
    };
    if (extra) Object.assign(payload, extra);

    try {
        var bridge = window.parent && window.parent.qqqideBridge;
        if (!bridge || !bridge.fs || !bridge.fs.write) return;
        bridge.fs.write(logPath, JSON.stringify(payload, null, 2)).catch(function () { });
        // ★ 目录 FIFO 轮转：toolpush-* 总量 > 4MB → 删最旧至 ≤3MB
        //   节流：目录全扫（readdir+stat ×N）每 60s 至多一次——此前每个 house 都扫一遍白耗 I/O
        if (Date.now() - _dumpConvRotateScanAt < 60000) return;
        _dumpConvRotateScanAt = Date.now();
        bridge.fs.list(logDir).then(function (entries) {
            var files = (entries || []).filter(function (e) { return !e.isDir && e.name.indexOf("toolpush-") === 0; });
            var total = 0;
            for (var i = 0; i < files.length; i++) total += (files[i].size || 0);
            if (total > 4 * 1024 * 1024) {
                files.sort(function (a, b) { return (a.mtimeMs || 0) - (b.mtimeMs || 0); });
                for (var j = 0; j < files.length && total > 3 * 1024 * 1024; j++) {
                    total -= (files[j].size || 0);
                    bridge.fs.remove(logDir + "/" + files[j].name).catch(function () { });
                }
            }
        }).catch(function () { });
    } catch (_) { }
};

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { AgentLoop };
}
