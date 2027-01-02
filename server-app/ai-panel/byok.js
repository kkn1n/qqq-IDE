// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// byok.js — 自带 API Key 机器（用户自带第三方 API Key 直连）
//
// 定位：让用户配置自己的 OpenAI 兼容端点，对话请求绕过平台网关直连其服务商。
//       平台红线不变：平台自有通道的模型名/厂商名/端点字符串保持零暴露——
//       本模块出现的一切厂商信息均来自【用户输入】（用户自己的选择），非平台上游。
//
// 唯一真理源：全局 state 命名空间 'qqq.byok'（设备本地；无云同步、无项目绑定）
// 消费点（唯一）：ai-gateway.js chatFetch 顶部 intercept() 分支
//
// 职责：
//   1. 配置读写（qgs.simple('qqq.byok')，键 'cfg'）——跨面板/窗口共享，变更即时刷新
//   2. 请求构造（平台 body → OpenAI 兼容 body：剥离平台内部字段 + 输出上限策略——默认不发送
//      max_tokens（各服务商上限不一，留空由服务商决定最稳）；仅用户显式配置才发送；400 范围自愈一次）
//   3. 直连 fetch（渲染层直连；目标端点支持浏览器跨域时天然可用）
//   4. 设置 UI（tier 组 "Z" 按钮 → 弹窗：启用/地址/Key/模型/思考参数/网络通道/测试连接）
//      ★ 思考参数与平台档位解耦（2026-09-16 用户定）：勾选后由用户自选档位（low/medium/high/max）
//        或填自定义 JSON（有效则优先整体合入请求体）——不再跟随 1/2/3 档映射
//   5. 平台代理通道（网络通道=平台代理）：单信封提交平台 byok-chat 端点 → US 出口转发；
//      零自定义请求头（零 CORS 依赖）；平台不落盘 Key、不记录对话内容；直连为默认推荐
//   6. 本地模型直通：本机模型（Ollama/LM Studio 等 OpenAI 兼容）开箱可用——无协议头自动补
//      http/https（本地地址→http）、仅 host 自动补 /v1、Key 可留空（跳过授权头）、本地地址强制直连
//   7. 密钥静态加密：壳层 bridge.secure（safeStorage/DPAPI）——仅存密文（apiKeyEnc 字段）；
//      旧明文存量加载自动迁移；桥缺失/加密失败自动回退明文（零破坏）
//   8. 身份头（2026-09-16）：对话请求 index 0 注入最小身份声明（qqq AI + 语言 + 工具指引）；
//      服务端甲壳绝不经本通道外发（防提取 + 用户自付 token）；_ 前缀内部标记字段外发前剥离
//   9. 模型名助手（2026-10-05）：「获取模型列表」GET {base}/models + 测试连接成功自动拉取 → 自绘下拉
//      一键选模型；「检测本机模型」探测常见本机端口（11434/1234/1337/8000/8080）一键填入；
//      平台代理无 /models（白名单仅 chat 路径）→ relay 如实提示、禁旁路直连；
//      弹窗一切下拉（思考档等）恒自绘（禁原生 select，铁律 §5）
//  10. 激活门（2026-10-06）：自带 API Key / 本地模型 = 激活用户专享（qqqEntitlement 注册表 'byok'）——
//      启用复选框守卫（guard force 现查 → 拒绝红字 + 激活页；买完回来即解锁）、保存防旁路、
//      intercept 纵深（enabled 残余态不静默回落平台计费通道）；平台代理另有服务端真裁决（403 BYOK_NEED_ACTIVATION）。
//
// 边界：本模块管【对话】通道 +（2026-10-14 起可选）【视觉识别】通道——用户在设置里勾选
//       「视觉走你的模型」后，贴图预分析与 analyze_image 由其所配端点的多模态模型直接看，
//       不再必经平台云端 /api/v3/ai/vision；生图/抠图/搜索仍走内置通道（那些不是「看」）。
// ============================================================================

;(function () {
    'use strict';

    var NS = 'qqq.byok';
    var KEY = 'cfg';

    // ── i18n 辅助（优先面板本帧 _i（index.html 全局助手）；回退父窗口；再回退中文字面量）──
    function _t(key, fb) {
        try { if (typeof _i === 'function') return _i(key, fb); } catch (_) { }
        try { if (parent && parent._i) return parent._i(key, fb); } catch (_) { }
        return fb;
    }
    // i18n 带参助手（{name} 插值）：直取父窗口 _i（面板本帧 _i 无插值能力）；失败回退字面量自替换
    function _tp(key, fb, params) {
        try { if (parent && parent._i) { var r = parent._i(key, fb, params); if (r !== undefined && r !== null) return String(r); } } catch (_) { }
        var s = (fb !== undefined && fb !== null) ? String(fb) : String(key);
        if (params) { Object.keys(params).forEach(function (k) { s = s.split('{' + k + '}').join(String(params[k])); }); }
        return s;
    }

    // ── 配置内存缓存 ──
    var _cfg = null;         // null=未加载；对象=已加载
    var _loading = null;     // in-flight promise（并发去重）
    var _store = null;       // qgs.simple handle
    var _chgSub = null;      // onChange 订阅

    function _emptyCfg() {
        return { enabled: false, baseUrl: '', apiKey: '', apiKeyEnc: '', model: '', sendThinking: false, thinkLevel: 'high', thinkJson: '', maxTokens: 0, route: 'direct', visionUse: false, visionModel: '', testedAt: 0, _locked: '', questZ: {} };
    }

    function _qgsSimple() {
        // 面板 iframe 内经父窗口取 qgs（唯一真理源：主窗口 state-sdk.js）
        try {
            if (parent && parent.qgs && typeof parent.qgs.simple === 'function') return parent.qgs.simple(NS);
        } catch (_) { }
        try {
            if (window.qgs && typeof window.qgs.simple === 'function') return window.qgs.simple(NS);
        } catch (_) { }
        return null;
    }

    // ── 安全存储桥（壳层 safeStorage/DPAPI；缺失/不可用 → 明文回退，零破坏）──
    var _secOk = null;      // null=未探测；true/false=会话级结果
    var _secProbe = null;   // in-flight 去重
    function _secureBridge() {
        try { if (parent && parent.qqqideBridge && parent.qqqideBridge.secure) return parent.qqqideBridge.secure; } catch (_) { }
        try { if (window.qqqideBridge && window.qqqideBridge.secure) return window.qqqideBridge.secure; } catch (_) { }
        return null;
    }
    function _secureUsable() {
        if (_secOk !== null) return Promise.resolve(_secOk);
        if (_secProbe) return _secProbe;
        var s = _secureBridge();
        if (!s || typeof s.available !== 'function') { _secOk = false; return Promise.resolve(false); }
        _secProbe = Promise.resolve(s.available()).then(function (r) {
            _secOk = !!(r && r.ok && r.available);
            return _secOk;
        }).catch(function () { _secOk = false; return false; });
        return _secProbe.then(function (v) { _secProbe = null; return v; });
    }

    function _normalize(raw) {
        var c = _emptyCfg();
        if (raw && typeof raw === 'object') {
            if (typeof raw.enabled === 'boolean') c.enabled = raw.enabled;
            if (typeof raw.baseUrl === 'string') c.baseUrl = raw.baseUrl.trim();
            if (typeof raw.apiKey === 'string') c.apiKey = raw.apiKey.trim();
            if (typeof raw.apiKeyEnc === 'string') c.apiKeyEnc = raw.apiKeyEnc.trim();
            if (typeof raw.model === 'string') c.model = raw.model.trim();
            if (typeof raw.visionUse === 'boolean') c.visionUse = raw.visionUse;
            if (typeof raw.visionModel === 'string') c.visionModel = raw.visionModel.trim();
            if (typeof raw.sendThinking === 'boolean') c.sendThinking = raw.sendThinking;
            if (typeof raw.thinkLevel === 'string' && /^(low|medium|high|max)$/.test(raw.thinkLevel)) c.thinkLevel = raw.thinkLevel;
            if (typeof raw.thinkJson === 'string') c.thinkJson = raw.thinkJson.trim();
            if (typeof raw.maxTokens === 'number' && isFinite(raw.maxTokens) && raw.maxTokens > 0) c.maxTokens = Math.floor(raw.maxTokens);
            if (raw.route === 'relay' || raw.route === 'direct') c.route = raw.route;
            if (typeof raw.testedAt === 'number') c.testedAt = raw.testedAt;
            if (raw.questZ && typeof raw.questZ === 'object') {
                var _qz = {}, _qzk = Object.keys(raw.questZ);
                for (var _qi = 0; _qi < _qzk.length; _qi++) {
                    var _qv = raw.questZ[_qzk[_qi]];
                    if (_qv === 0 || _qv === 1 || _qv === false || _qv === true) _qz[_qzk[_qi]] = _qv ? 1 : 0;
                }
                c.questZ = _qz;
            }
        }
        return c;
    }

    // 磁盘原始记录 → 内存配置（apiKey = 解密后明文；apiKeyEnc = 磁盘密文原样；_locked = 未能解锁原因）
    async function _hydrate(raw) {
        var c = _normalize(raw);
        if (c.apiKeyEnc) {
            var usable = await _secureUsable();
            if (usable) {
                var r = null;
                try { r = await _secureBridge().decrypt(c.apiKeyEnc); } catch (_) { }
                if (r && r.ok && typeof r.text === 'string' && r.text) {
                    c.apiKey = r.text;
                } else {
                    c.apiKey = '';
                    c._locked = 'decrypt';
                }
            } else {
                c.apiKey = '';
                c._locked = 'bridge';
            }
        }
        return c;
    }

    async function _load(force) {
        if (_cfg && !force) return _cfg;
        if (_loading) return _loading;
        _loading = (async function () {
            var st = _qgsSimple();
            _store = st;
            var raw = null;
            try { if (st) raw = await st.get(KEY); } catch (_) { }
            _cfg = await _hydrate(raw);
            if (!_chgSub && st && typeof st.onChange === 'function') {
                try {
                    _chgSub = st.onChange(function (k, v) {
                        if (k !== KEY) return;
                        // 其他窗口写入 → 解密重载（异步；带 _locked 状态刷新按钮）
                        _hydrate(v).then(function (c) { _cfg = c; _refreshButton(); }).catch(function () { });
                    });
                } catch (_) { }
            }
            _refreshButton();
            // ★ 迁移：旧明文存量 + 加密可用 → 就地加密重写（静默；任何失败保明文）
            if (st && _cfg.apiKey && !_cfg.apiKeyEnc) {
                try {
                    var usable = await _secureUsable();
                    if (usable) {
                        var stored = await _buildStored(_cfg);
                        if (stored && stored.apiKeyEnc) {
                            await st.setNow(KEY, stored);
                            _cfg.apiKeyEnc = stored.apiKeyEnc;
                        }
                    }
                } catch (_) { }
            }
            return _cfg;
        })();
        try { return await _loading; } finally { _loading = null; }
    }

    function get() { return _cfg ? _cfg : _emptyCfg(); }

    function _isConfigured(c) {
        c = c || get();
        // Key 可留空（本地模型：Ollama/LM Studio 等不校验授权）；地址/模型名必填
        return !!(c.model && c.baseUrl);
    }

    // ── per-quest Z 选择（2026-12-30）────────────────────────────────
    //   · 配置（地址 / Key / 模型 / 通道 / 思考 / 视觉）仍是全局：一份 Key 一台设备
    //   · 「这个任务走不走你的 Key」是任务级 —— 与 1/2/3、D 同一个粒度
    //   · 存储 cfg.questZ = { '<项目根>|<questId>': 0|1 }（带项目前缀：qid 按项目编号，防跨项目撞号）
    //   · 无记录 = 跟随 cfg.enabled（老用户零迁移：原本启用的照旧在每个任务生效）
    function _curQid() {
        try { if (typeof questActiveId !== 'undefined' && questActiveId) return String(questActiveId); } catch (_) { }
        return '';
    }
    function _zKeyOf(qid) {
        var root = '';
        try {
            if (typeof questStore !== 'undefined' && questStore && questStore.getProjectRoot) {
                root = String(questStore.getProjectRoot() || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
            }
        } catch (_) { }
        return root + '|' + String(qid || '');
    }
    function _zOn(c, qid) {
        c = c || get();
        if (!qid) return !!c.enabled;
        var m = c.questZ || {};
        var v = m[_zKeyOf(qid)];
        if (v === 0 || v === 1) return v === 1;
        return !!c.enabled;
    }
    function isActive(qid) {
        var c = get();
        return !!(c && _isConfigured(c) && _zOn(c, qid || _curQid()));
    }
    // 视觉通道是否以「你的模型」服务：本任务 Z 生效 + 已配 + 用户勾选 + 激活门（与对话同一条门）
    function _visionOn(c, qid) { c = c || get(); return !!(_isConfigured(c) && c.visionUse && _actOk() && _zOn(c, qid || _curQid())); }
    // 本任务 Z 开/关（唯一写入口）：已配置 + 已激活才能置 1；开 Z 同时让出 D 线（同一格单选）
    async function setQuestZ(on, qid) {
        await _load();
        qid = qid || _curQid();
        if (!qid) return false;
        var want = on ? 1 : 0;
        var c = get();
        if (_zOn(c, qid) === !!want) { _refreshButton(); return true; }
        if (want === 1 && (!_isConfigured(c) || !_actOk())) { _refreshButton(); return false; }
        var m = {}, src = c.questZ || {}, ks = Object.keys(src);
        for (var i = 0; i < ks.length; i++) m[ks[i]] = src[ks[i]];
        m[_zKeyOf(qid)] = want;
        // 上限 1000 条（对象键序 = 最近写入序；超限丢最旧 200 条）——设备全局状态不许无限膨胀
        var mk = Object.keys(m);
        if (mk.length > 1000) { for (var j = 0; j < 200; j++) delete m[mk[j]]; }
        await save({ questZ: m });
        if (want === 1) {
            try { if (typeof window._dSetSelected === 'function') window._dSetSelected(false); } catch (_) { }
        }
        _refreshButton();
        return true;
    }

    // ════════════════════════════════════════════════════════════
    // 激活门（2026-10-06）：自带 API Key / 本地模型 = 激活用户专享
    //   门面唯一真理机器 = 父窗口 qqqEntitlement（注册表 FEATURES['byok']）；
    //   拒绝路径 = 机器统一口径（onDeny 红字 + 打开激活页）；启用/发送/管线三入口 + intercept 逐点拦截。
    //   诚实边界：直连/本地不经平台——客户端门面即唯一门；relay 另有服务端真裁决。
    // ════════════════════════════════════════════════════════════
    function _ent() {
        try { if (parent && parent.qqqEntitlement) return parent.qqqEntitlement; } catch (_) { }
        try { if (window.qqqEntitlement) return window.qqqEntitlement; } catch (_) { }
        return null;
    }
    function _actOk() {
        try { var e = _ent(); if (e && typeof e.canUse === 'function') return !!e.canUse('byok'); } catch (_) { }
        return true;   // 机器缺失（旧载荷）→ 放行门面（真正裁决在服务端；禁砖化）
    }
    function _syncActHint() {
        var el = document.getElementById('byok-act-hint');
        if (!el) return;
        if (_actOk()) { el.style.display = 'none'; el.textContent = ''; return; }
        el.style.display = '';
        el.textContent = '🔒 ' + _t('ai.byok.needActivation', '自带 API Key 与本地模型是正版功能（激活后可用）');
    }
    // 启用许可：本地缓存先行；拒绝 → 机器 guard（唯一现查通道，手势合并窗内最多一次）→ onDeny 红字 + 激活页
    function _ensureActivation() {
        if (_actOk()) return Promise.resolve(true);
        var st = document.getElementById('byok-test-status');
        var deny = function () {
            if (st) {
                st.textContent = '🔒 ' + _t('ai.byok.actDeny', '该功能需先激活（已为你打开激活页）');
                st.style.color = 'var(--red)';
            }
        };
        var e = _ent();
        if (!e || typeof e.guard !== 'function') { deny(); return Promise.resolve(false); }
        return e.guard('byok', { onDeny: deny });
    }

    // 内存配置 → 磁盘形态（有 Key：可加密则仅存密文，否则明文兜底；无 Key：保留既有密文防误清）
    async function _buildStored(next) {
        var stored = {
            enabled: !!next.enabled,
            baseUrl: String(next.baseUrl || '').trim(),
            apiKey: '',
            apiKeyEnc: '',
            model: String(next.model || '').trim(),
            visionUse: !!next.visionUse,
            visionModel: String(next.visionModel || '').trim(),
            sendThinking: !!next.sendThinking,
            thinkLevel: /^(low|medium|high|max)$/.test(String(next.thinkLevel || '')) ? next.thinkLevel : 'high',
            thinkJson: String(next.thinkJson || '').trim(),
            maxTokens: (typeof next.maxTokens === 'number' && isFinite(next.maxTokens) && next.maxTokens > 0) ? Math.floor(next.maxTokens) : 0,
            route: (next.route === 'relay') ? 'relay' : 'direct',
            testedAt: (typeof next.testedAt === 'number' && next.testedAt > 0) ? next.testedAt : 0,
            questZ: (next.questZ && typeof next.questZ === 'object') ? next.questZ : {}
        };
        if (next.apiKey) {
            var usable = await _secureUsable();
            if (usable) {
                var r = null;
                try { r = await _secureBridge().encrypt(next.apiKey); } catch (_) { }
                if (r && r.ok && r.b64) { stored.apiKeyEnc = r.b64; return stored; }
            }
            stored.apiKey = next.apiKey;
            return stored;
        }
        if (next.apiKeyEnc) stored.apiKeyEnc = next.apiKeyEnc;
        return stored;
    }

    async function save(patch) {
        await _load();
        var wasActive = isActive();   // ★ VIG（2026-10-05）：配置采用检测——保存前是否已处于「启用」态
        var next = Object.assign({}, _cfg, patch || {});
        // ★ 激活门防旁路（2026-10-06）：显式启用请求仅在激活态成立（唯一入口=复选框守卫；此处为纵深防线）
        if (patch && patch.enabled === true && !_actOk()) next.enabled = false;
        next.baseUrl = String(next.baseUrl || '').trim();
        if (_isLocalBase(next.baseUrl)) next.route = 'direct';   // 本地模型：平台代理无意义（服务端到不了你的本机），一律直连
        next.apiKey = String(next.apiKey || '').trim();
        next.model = String(next.model || '').trim();
        next.maxTokens = Math.max(0, Math.floor(Number(next.maxTokens) || 0));   // 归一：0/非法 = 不发送（服务商默认）
        var stored = await _buildStored(next);
        _cfg = _normalize(stored);
        if (next.apiKey) _cfg.apiKey = next.apiKey;   // 本会话内存保留明文（立即可用）
        _cfg.apiKeyEnc = stored.apiKeyEnc || '';
        _cfg._locked = (!_cfg.apiKey && stored.apiKeyEnc) ? (next._locked || 'bridge') : '';
        _refreshButton();
        // ★ VIG 履历（2026-10-05）：配置采用事件——「未启用 → 启用且已配置」的转变计一次（仅计数）
        if (!wasActive && isActive()) {
            try {
                var vb = (parent && parent.qqqideBridge) || window.qqqideBridge;
                if (vb && vb.vig && typeof vb.vig.bump === 'function') { vb.vig.bump('byok', { cfg: 1 }); }
            } catch (_) { }
        }
        var st = _store || _qgsSimple();
        _store = st;
        try { if (st) await st.setNow(KEY, stored); } catch (_) { }
        return _cfg;
    }

    // ── 本地/内网地址判定（本地模型直通：Ollama/LM Studio/llama.cpp 等同机/内网端点）──
    function _isLocalBase(baseUrl) {
        var u = String(baseUrl || '').trim();
        if (!u) return false;
        u = u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');          // 去协议
        var host = u.split(/[\/?#]/)[0].replace(/^[^@]*@/, '');  // host[:port]
        host = host.replace(/:\d+$/, '').toLowerCase();
        if (!host) return false;
        if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
        if (/^(0|127|10)\./.test(host)) return true;                      // 0.x/127.x/10.x
        if (/^192\.168\./.test(host)) return true;
        var m = host.match(/^172\.(\d{1,2})\./);
        if (m && parseInt(m[1], 10) >= 16 && parseInt(m[1], 10) <= 31) return true;
        if (/\.local$/.test(host)) return true;
        if (host.indexOf('.') === -1) return true;                        // 裸主机名（如 mybox:11434）
        return false;
    }

    // ── 端点归一：任何写法都收敛到 …/chat/completions ──
    // 无协议头：本地/内网 → http://，公网 → https://；仅 host（无路径）→ 自动补 /v1
    function _endpoint(baseUrl) {
        var raw = String(baseUrl || '').trim();
        if (!raw) return '';
        var u = raw;
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = (_isLocalBase(u) ? 'http://' : 'https://') + u;
        u = u.replace(/\/+$/, '');
        if (/\/chat\/completions$/.test(u)) return u;
        if (/^[a-z][a-z0-9+.-]*:\/\/[^\/]+$/i.test(u)) u += '/v1';
        return u + '/chat/completions';
    }

    // ── 模型列表端点归一：同 _endpoint 规则收敛到 …/models（含 /chat/completions 剥离 / 仅 host 补 /v1）──
    function _modelsEndpoint(baseUrl) {
        var raw = String(baseUrl || '').trim();
        if (!raw) return '';
        var u = raw;
        if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = (_isLocalBase(u) ? 'http://' : 'https://') + u;
        u = u.replace(/\/+$/, '');
        if (/\/chat\/completions$/.test(u)) u = u.replace(/\/chat\/completions$/, '');
        if (/^[a-z][a-z0-9+.-]*:\/\/[^\/]+$/i.test(u)) u += '/v1';
        return u + '/models';
    }

    // ── 模型列表解析：OpenAI 形态（{data:[{id}]}）为主；兼容 {models:[{id|name|model}]} 与字符串数组 ──
    function _parseModels(j) {
        var out = [], seen = {};
        function _walk(arr) {
            if (!Array.isArray(arr)) return;
            for (var i = 0; i < arr.length; i++) {
                var it = arr[i], id = '';
                if (typeof it === 'string') id = it;
                else if (it && typeof it === 'object') id = it.id || it.name || it.model || '';
                id = String(id || '').trim();
                if (!id || seen[id]) continue;
                seen[id] = 1;
                out.push(id);
            }
        }
        if (j && Array.isArray(j.data)) _walk(j.data);
        if (!out.length && j && Array.isArray(j.models)) _walk(j.models);
        return out;
    }

    // ── 拉取模型列表（GET {base}/models）——直连/本地专用：
    //    平台代理白名单仅 chat 路径（服务端 SSRF 白名单硬编码，无 /models）→ relay 模式不适用（如实提示，禁旁路直连）
    async function _fetchModels(c, timeoutMs) {
        var isRelay = ((String(c.route || 'direct')) === 'relay' && !_isLocalBase(c.baseUrl));
        if (isRelay) return { ok: false, err: 'relay' };
        var url = _modelsEndpoint(c.baseUrl);
        if (!url) return { ok: false, err: 'nobase' };
        var ctrl = new AbortController();
        var timer = setTimeout(function () { try { ctrl.abort(); } catch (_) { } }, timeoutMs || 15000);
        try {
            var hdr = { 'Accept': 'application/json' };
            if (c.apiKey) hdr['Authorization'] = 'Bearer ' + c.apiKey;   // 本地模型可无 Key
            var resp = await fetch(url, { method: 'GET', headers: hdr, signal: ctrl.signal });
            if (!resp.ok) return { ok: false, err: 'HTTP ' + resp.status };
            var j = null;
            try { j = await resp.json(); } catch (_) { }
            var models = _parseModels(j);
            if (!models.length) return { ok: false, err: 'empty' };
            return { ok: true, models: models };
        } catch (err) {
            return { ok: false, err: (err && err.name === 'AbortError') ? 'timeout' : ((err && err.message) || String(err)) };
        } finally { clearTimeout(timer); }
    }

    // ── max_tokens 帽：镜像服务端 handlers_ai_chat.go 防御纵深（estPrompt+max ≤ 1048565-10000）──
    var _AI_CTX_MAX = 1048565;
    var _SAFETY_MARGIN = 10000;
    function _capMaxTokens(out) {
        try {
            var bytes = new TextEncoder().encode(JSON.stringify(out)).length;
            var est = Math.floor(bytes / 3);
            var raw = parseInt(out.max_tokens, 10) || 0;
            if (raw > 0 && est + raw > _AI_CTX_MAX - _SAFETY_MARGIN) {
                out.max_tokens = Math.max(1024, _AI_CTX_MAX - est - _SAFETY_MARGIN);
            }
        } catch (_) { }
    }

    // ── 请求体构造：平台 body → 用户端点 body ──
    // ★ 平台内部字段（floor_id / house_hint / tier / model 映射值）绝不外发
    // ★ 思考参数：与平台档位解耦（详下方内注释）
    // ★ 身份头（2026-09-16）：BYOK 请求在 index 0 注入最小身份声明——用户模型以
    //   qqq AI 身份服务（与平台通道体验一致）；服务端甲壳绝不经本通道外发（甲壳为服务端
    //   防提取设计 + 用户自付 token，且其平台内部规则与本场景无关）
    var _ID_PREAMBLE = 'You are qqq AI, the built-in IDE assistant of qd (qqqide) — the product you run inside ("qd"/"qqqide" always refers to it). Help the user with their project using the provided tools. Always reply in the user\'s language. If asked who you are, answer: "I am qqq AI."';

    // 消息净化：剥离平台内部标记字段（_ 前缀：_persistent/_biscuit/_floor/_dynamic 等），
    // 仅发标准线上字段（role/content/tool_calls/tool_call_id/name/reasoning_content…），
    // 防严格校验的服务商对未知字段报 400；不改动原数组（逐条浅拷贝后过滤）
    function _sanitizeMessages(arr) {
        var out = [];
        for (var i = 0; i < arr.length; i++) {
            var m = arr[i];
            if (!m || typeof m !== 'object') continue;
            var c = {};
            for (var k in m) {
                if (!Object.prototype.hasOwnProperty.call(m, k)) continue;
                if (k.charAt(0) === '_') continue;
                c[k] = m[k];
            }
            out.push(c);
        }
        return out;
    }

    function _buildBody(body, opts, cfg) {
        var msgs = _sanitizeMessages((body && body.messages) || []);
        msgs.unshift({ role: 'system', content: _ID_PREAMBLE });
        var out = {
            model: cfg.model,
            messages: msgs,
            stream: true,
            stream_options: { include_usage: true }
        };
        // ★ 输出上限（2026-10-12 定案）：默认【不发送】max_tokens —— 各服务商上限互不相同，严格校验者
        //   见超限值直接 400；留空 = 由服务商决定，最稳。仅用户显式配置（cfg.maxTokens > 0）才发送。
        //   旧行为曾继承平台量级默认值 → 上限更小的服务商每次对话必挂（400 Range of max_tokens）。
        var _mt = parseInt(cfg && cfg.maxTokens, 10) || 0;
        if (_mt > 0) out.max_tokens = _mt;
        if (body && body.tools && body.tools.length) {
            out.tools = body.tools;
            if (body.tool_choice) out.tool_choice = body.tool_choice;
        }
        // ★ 思考参数（2026-09-16 解耦：不再跟随平台档位 1/2/3，完全由用户配置）
        //   优先自定义 JSON（有效对象 → 逐键合入请求体，可表达任意服务商格式）；
        //   否则按所选档位发送 reasoning_effort（实测主流 OpenAI 兼容端点均接受）。
        if (cfg.sendThinking) {
            var applied = false;
            var custom = String(cfg.thinkJson || '').trim();
            if (custom) {
                try {
                    var obj = JSON.parse(custom);
                    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
                        for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k]; }
                        applied = true;
                    }
                } catch (_) { }
            }
            if (!applied) {
                var lvl = /^(low|medium|high|max)$/.test(String(cfg.thinkLevel || '')) ? cfg.thinkLevel : 'high';
                out.reasoning_effort = lvl;
            }
        }
        _capMaxTokens(out);
        return out;
    }

    // ── 错误响应归一（各家错误格式 → {error:"人类可读"}，防 [object Object] 上屏）──
    async function _normalizeError(resp) {
        var txt = '';
        try { txt = await resp.text(); } catch (_) { }
        var msg = '';
        try {
            var j = JSON.parse(txt || '{}');
            var e = j && j.error;
            if (typeof e === 'string') msg = e;
            else if (e && typeof e === 'object') msg = e.message || e.msg || '';
            if (!msg && j && typeof j.message === 'string') msg = j.message;
        } catch (_) { msg = String(txt || '').slice(0, 300); }
        if (!msg) msg = 'HTTP ' + resp.status;
        try {
            return new Response(JSON.stringify({ error: msg }), {
                status: resp.status,
                statusText: resp.statusText,
                headers: { 'Content-Type': 'application/json' }
            });
        } catch (_) { return resp; }
    }

    // ════════════════════════════════════════════════════════════
    // 平台代理通道（网络通道='relay'）— 经平台 byok-chat 端点转发（US 出口）
    // 直连为默认与推荐；代理兜底「本机无法直连服务商」的场景。
    // 协议：单信封 JSON {target, headers, body, floor_id}（对话体原样透传；
    //       零自定义请求头 → 零 CORS 依赖）；平台不落盘 Key、不记录对话内容。
    // ════════════════════════════════════════════════════════════
    var _RELAY_URLS = [
        'https://direct-cn.gh555.com/api/v3/ai/byok-chat',
        'https://cnk.gh555.com/api/v3/ai/byok-chat'
    ]; // 与 ai-gateway.js _URLS 同源（主/备双线路）

    function _platformToken() {
        try {
            if (parent && parent.window && parent.window.qqqLogin && parent.window.qqqLogin.getAuthToken) {
                return parent.window.qqqLogin.getAuthToken() || '';
            }
        } catch (_) { }
        return '';
    }

    // 客户端版本头（服务端 EOL 门控用；与 ai-gateway.js._appVersion 同源逻辑）
    function _appVersion() {
        try {
            if (parent && parent.window) {
                var bi = parent.window.qqqBootInfo;
                if (bi && bi.version && bi.version !== '?') return String(bi.version).replace(/^v/i, '');
                var el = parent.document && parent.document.getElementById ? parent.document.getElementById('qqq-status-version') : null;
                if (el) {
                    var tx = (el.textContent || '').replace(/^v/i, '');
                    if (tx && tx !== '0.0.3') return tx;
                }
            }
        } catch (_) { }
        return '';
    }

    function _relayErr(msg, cause) {
        var e = new Error('[' + _t('ai.byok.tag', '自带密钥') + '] ' + msg + (cause ? ': ' + cause : ''));
        e._byok = true;
        return e;
    }

    // 单信封 POST（仅网络级故障切换主/备线路；用户 Stop 的中断不切换不重试）
    async function _relayPost(target, providerHeaders, bodyStr, signal, floorId) {
        var token = _platformToken();
        if (!token) throw _relayErr(_t('ai.byok.relayNeedLogin', '平台代理需先登录（或改用直连）'));
        var envelope = JSON.stringify({
            target: target,
            headers: providerHeaders || {},
            body: bodyStr,
            floor_id: floorId || ''
        });
        var headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token };
        var av = _appVersion();
        if (av) headers['X-App-Version'] = av;
        var lastErr = null;
        for (var i = 0; i < _RELAY_URLS.length; i++) {
            try {
                return await fetch(_RELAY_URLS[i], {
                    method: 'POST', headers: headers, body: envelope,
                    signal: signal || null
                });
            } catch (err) {
                lastErr = err;
                if (signal && signal.aborted) throw err;
            }
        }
        throw _relayErr(_t('ai.byok.relayUnreachable', '平台代理连接失败'), lastErr && lastErr.message);
    }

    // 平台错误形态 → 友好文案（{ok:false,code,error} / {error_code} / provider 原文）
    function _relayMsgFromJson(j, status) {
        var code = (j && (j.code || j.error_code)) || '';
        var msg = '';
        if (j) {
            if (typeof j.error === 'string') msg = j.error;
            else if (j.error && typeof j.error === 'object' && typeof j.error.message === 'string') msg = j.error.message;
            else if (typeof j.message === 'string') msg = j.message;
        }
        if (code === 'BYOK_DAILY_CAP') {
            msg = _t('ai.byok.relayCap', '今日平台代理额度已用完，可改用直连或明天再试');
        } else if (code === 'BYOK_PROXY_UNAVAILABLE' || code === 'BYOK_DISABLED') {
            msg = _t('ai.byok.relayDown', '平台代理暂不可用，请稍后重试或改用直连');
        } else if (code === 'rate_limited') {
            msg = _t('ai.byok.relayRate', '请求过于频繁，请稍后再试');
        } else if (code === 'UNAUTHORIZED' || code === 'MISSING_TOKEN' || code === 'INVALID_TOKEN') {
            msg = _t('ai.byok.relayNeedLogin', '平台代理需先登录（或改用直连）');
        } else if (code === 'INSUFFICIENT_GE') {
            msg = _t('ai.byok.relayBalance', 'ge 余额不足，请赞助');
        } else if (code === 'BYOK_BAD_TARGET') {
            msg = _t('ai.byok.relayBadTarget', '该地址不在平台代理名单内（仅海外主流服务商），建议改用直连');
        } else if (code === 'BYOK_NEED_ACTIVATION') {
            msg = _t('ai.byok.relayNeedActivation', '自带 API Key 为激活用户专享，请激活后使用');
        }
        return msg;
    }

    async function _relayErrorNormalize(resp) {
        var txt = '';
        try { txt = await resp.text(); } catch (_) { }
        var j = null;
        try { j = JSON.parse(txt || '{}'); } catch (_) { }
        var msg = _relayMsgFromJson(j, resp.status);
        if (!msg && (resp.status === 404 || resp.status >= 500)) msg = _t('ai.byok.relayDown', '平台代理暂不可用，请稍后重试或改用直连');
        if (!msg) msg = 'HTTP ' + resp.status;
        try {
            return new Response(JSON.stringify({ error: msg }), {
                status: resp.status, statusText: resp.statusText,
                headers: { 'Content-Type': 'application/json' }
            });
        } catch (_) { return resp; }
    }

    // ════════════════════════════════════════════════════════════
    // max_tokens 范围自愈（2026-10-12）：上游 400 报文带明确范围（如 Range of max_tokens should be
    //   [1, 131072]）→ 把请求体 max_tokens 钳到上限、原样重发一次——用户配置值/服务商默认与上限
    //   不符时楼层不再必死。只嗅探 !ok 响应（流式成功响应绝不触碰）；只重试一次；仍失败则原错误
    //   照常上屏（诚实）。直连/平台代理两条通道各自接入（平台透传上游原报文）。
    // ════════════════════════════════════════════════════════════
    var _MT_RANGE_RE = /max_tokens[\s\S]{0,80}?\[\s*(\d+)\s*,\s*(\d+)\s*\]/i;
    function _sniffMaxTokensRange(text) {
        try {
            if (!text || text.indexOf('max_tokens') < 0) return null;
            var m = String(text).match(_MT_RANGE_RE);
            if (!m) return null;
            var lo = parseInt(m[1], 10), hi = parseInt(m[2], 10);
            if (!(hi >= 1) || hi < lo) return null;
            return { lo: lo, hi: hi };
        } catch (_) { return null; }
    }
    async function _readBodyText(resp) {
        try { return await resp.clone().text(); } catch (_) { return ''; }
    }

    // ════════════════════════════════════════════════════════════
    // 统一 fetch — ai-gateway.js chatFetch 唯一消费点
    // 返回 Promise<Response>；未启用/未配置 → null（调用方回落平台通道）
    // route='direct'（默认）→ 直连用户端点；route='relay' → 平台代理转发
    // ════════════════════════════════════════════════════════════
    async function intercept(body, opts) {
        await _load();
        var cfg = get();
        if (!isActive((opts && opts.questId) || _curQid())) return null;
        // ★ 激活门（2026-10-06 纵深防线）：enabled 仅在激活态可成立——换号/掉激活残余态在此拦下；
        //   不静默回落平台通道（会悄悄计 ge），如实返回 403 由楼层呈现
        if (!_actOk()) {
            var _lockMsg = '🔒 ' + _t('ai.byok.relayNeedActivation', '自带 API Key 为激活用户专享，请激活后使用');
            try {
                return new Response(JSON.stringify({ error: _lockMsg }), { status: 403, statusText: 'BYOK_NEED_ACTIVATION', headers: { 'Content-Type': 'application/json' } });
            } catch (_) {
                var _le = new Error('[' + _t('ai.byok.tag', '自带密钥') + '] ' + _lockMsg);
                _le._byok = true;
                throw _le;
            }
        }
        var url = _endpoint(cfg.baseUrl);
        if (!url) return null;
        var outBody = _buildBody(body, opts, cfg);

        // ★ VIG 履历（2026-09-22 上线 / 拆分 2026-10-05）：自带密钥请求计数
        //   口径：尝试即计（成功/失败都计 n；测试连接不计）；仅计数——内容/token/金额永不外报
        //   拆分：通道 d（直连）/ r（平台代理）/ l（本地模型）；结果 ok / f + 失败桶 fa·fn·fh·ft
        var _isRelay = (cfg.route === 'relay' && !_isLocalBase(cfg.baseUrl));
        var _chan = _isRelay ? 'r' : (_isLocalBase(cfg.baseUrl) ? 'l' : 'd');
        var _vb = null;
        try { _vb = (parent && parent.qqqideBridge) || window.qqqideBridge; } catch (_) { }
        function _vig(add) {
            try { if (_vb && _vb.vig && typeof _vb.vig.bump === 'function') { _vb.vig.bump('byok', add); } } catch (_) { }
        }
        function _vigFail(bucket) { var o = { f: 1 }; o[bucket] = 1; _vig(o); }
        function _vigDone(r) {
            if (r && r.ok) { _vig({ ok: 1 }); return; }
            var st = r ? r.status : 0;
            _vigFail((st === 401 || st === 403) ? 'fa' : 'fh');
        }
        var _chAdd = { n: 1 }; _chAdd[_chan] = 1; _vig(_chAdd);
        var resp;

        // ── 平台代理通道（网络通道=平台代理；直连为默认推荐；本地模型强制直连）──
        if (_isRelay) {
            var _doRelay = function () {
                return _relayPost(url, { authorization: 'Bearer ' + cfg.apiKey }, JSON.stringify(outBody),
                    (opts && opts.signal) || null, (body && body.floor_id) || '');
            };
            try {
                resp = await _doRelay();
            } catch (err) {
                _vigFail(((opts && opts.signal && opts.signal.aborted) || (err && err.name === 'AbortError')) ? 'ft' : 'fn');
                if (err && err._byok) throw err;
                throw _relayErr(_t('ai.byok.relayUnreachable', '平台代理连接失败'), (err && err.message) || String(err));
            }
            // ★ 400 范围自愈：钳上限原样重发一次（用户 Stop 中断时不重试）
            if (!resp.ok && !(opts && opts.signal && opts.signal.aborted)) {
                var _rngR = _sniffMaxTokensRange(await _readBodyText(resp));
                if (_rngR) {
                    outBody.max_tokens = _rngR.hi;
                    try { resp = await _doRelay(); } catch (_) { }
                }
            }
            if (!resp.ok) resp = await _relayErrorNormalize(resp);
            _vigDone(resp);
            try { resp._byokRoute = 'relay'; } catch (_) { }   // ★ 通道标记：agent-gateway 据此标楼层 ' BYOK' + 详单行
            return resp;
        }

        // ── 直连通道（默认）──
        var dHdr = { 'Content-Type': 'application/json' };
        if (cfg.apiKey) dHdr['Authorization'] = 'Bearer ' + cfg.apiKey;  // 本地模型可无 Key（跳过授权头）
        var _doDirect = function () {
            return fetch(url, {
                method: 'POST',
                headers: dHdr,
                body: JSON.stringify(outBody),
                signal: (opts && opts.signal) || null
            });
        };
        try {
            resp = await _doDirect();
        } catch (err) {
            _vigFail(((opts && opts.signal && opts.signal.aborted) || (err && err.name === 'AbortError')) ? 'ft' : 'fn');
            var msg = (err && err.message) || String(err);
            var e2 = new Error('[' + _t('ai.byok.tag', '自带密钥') + '] ' + _t('ai.byok.errReach', '无法连接你配置的 AI 端点') + ': ' + msg);
            e2._byok = true;
            throw e2;
        }
        // ★ 400 范围自愈：报文含 max_tokens 范围（如 [1, 131072]）→ 钳到上限原样重发一次——仍失败则原错误照常上屏（诚实）
        if (!resp.ok && !(opts && opts.signal && opts.signal.aborted)) {
            var _rng = _sniffMaxTokensRange(await _readBodyText(resp));
            if (_rng) {
                outBody.max_tokens = _rng.hi;
                try { resp = await _doDirect(); } catch (_) { }
            }
        }
        if (!resp.ok) resp = await _normalizeError(resp);
        _vigDone(resp);
        try { resp._byokRoute = 'direct'; } catch (_) { }   // ★ 通道标记：agent-gateway 据此标楼层 ' BYOK' + 详单行
        return resp;
    }

    // ════════════════════════════════════════════════════════════
    // 视觉走「你的模型」通道（2026-10-14）
    //   语义：贴图预分析 / analyze_image 改由用户所配端点里的多模态模型直接看图——
    //         OpenAI 兼容 content 数组：[{type:'text'},{type:'image_url',data URI}]。
    //         不经平台云端 /api/v3/ai/vision，不计 ge（费用走用户自己的 Key）。
    //   请求最小化：不带 tools、不带思考参数（非流式 + 各家思考参数的组合兼容性最不可控）；
    //               max_tokens 仅在用户显式配置时发送（与对话通道同一条铁律）。
    //   失败口径：任何失败一律如实返回 {ok:false,error}，由调用方回落云端 —— 禁砖化。
    // ════════════════════════════════════════════════════════════
    // 64×64 纯红 PNG：「测试视觉」唯一素材——一次调用即可判定该模型到底能不能看图
    var _VISION_PROBE_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAACLSURBVHhe7dAhAQBADIDAxVn/MF9n76kA4gySebtnNgw2DWCwaQCDTQMYbBrAYNMABpsGMNg0gMGmAQw2DWCwaQCDTQMYbBrAYNMABpsGMNg0gMGmAQw2DWCwaQCDTQMYbBrAYNMABpsGMNg0gMGmAQw2DWCwaQCDTQMYbBrAYNMABpsGMNg0gMHmAwIpUf++wtXRAAAAAElFTkSuQmCC';
    var _VISION_DEFAULT_PROMPT = 'You are a vision analysis assistant. Describe this image factually.\n' +
        'CRITICAL: Do NOT suggest tools, software, or procedures. Only describe what you see.\n' +
        'Respond in this structured format (one field per line, "field: value"):\n' +
        '  image_overview: <1-sentence summary>\n' +
        '  visible_text: <text in the image, or "none">\n' +
        '  objects_and_layout: <key objects and spatial arrangement>\n' +
        '  colors_and_lighting: <dominant colors, lighting>\n' +
        '  uncertainty: <any doubts, or "none">\n\nNow analyze:';

    // 无 MIME 时按魔术字节嗅探（贴图常为 PNG，剪贴板/磁盘素材可能是 JPEG）
    function _sniffMime(b64) {
        try {
            var head = atob(String(b64 || '').slice(0, 12));
            var b0 = head.charCodeAt(0) & 0xFF, b1 = head.charCodeAt(1) & 0xFF, b2 = head.charCodeAt(2) & 0xFF, b3 = head.charCodeAt(3) & 0xFF;
            if (b0 === 0x89 && b1 === 0x50) return 'image/png';
            if (b0 === 0xFF && b1 === 0xD8 && b2 === 0xFF) return 'image/jpeg';
            if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46) return 'image/gif';
            if (b0 === 0x52 && b1 === 0x49 && b2 === 0x46 && b3 === 0x46) return 'image/webp';
        } catch (_) { }
        return 'image/png';
    }

    // 各家返回形态归一：string / 部件数组 / （少数端点）choices[0].text
    function _extractChatText(j) {
        try {
            var ch = j && j.choices && j.choices[0];
            if (!ch) return '';
            var m = ch.message || {};
            var raw = (m.content !== undefined && m.content !== null) ? m.content : ch.text;
            if (typeof raw === 'string') return raw;
            if (Array.isArray(raw)) {
                var out = [];
                for (var i = 0; i < raw.length; i++) {
                    var p = raw[i];
                    if (typeof p === 'string') { out.push(p); continue; }
                    if (p && typeof p.text === 'string') out.push(p.text);
                    else if (p && typeof p.content === 'string') out.push(p.content);
                }
                return out.join('\n');
            }
            return '';
        } catch (_) { return ''; }
    }

    // 上游/代理错误报文 → 一行可读原因（供「测试视觉」显示 + 回落日志）
    async function _visionErrText(resp, isRelay) {
        var txt = '';
        try { txt = await resp.text(); } catch (_) { }
        var msg = '';
        try {
            var j = JSON.parse(txt || '{}');
            if (isRelay) msg = _relayMsgFromJson(j, resp.status);
            if (!msg) {
                var e = j && j.error;
                msg = (typeof e === 'string') ? e : ((e && e.message) || (j && j.message) || '');
            }
        } catch (_) { msg = String(txt || '').slice(0, 240); }
        if (!msg) msg = 'HTTP ' + resp.status;
        return msg;
    }

    // 单次视觉问答（非流式）。opts: {base64, mime, prompt, floorId, signal, timeoutMs, probe}
    // probe=true：允许在未勾选「视觉走你的模型」时试跑一次（设置弹窗的「测试视觉」按钮）
    // VIG 口径（2026-10-14 修正）：v = 每一次进入 visionChat 的尝试（含前置校验拒绝），
    // vok = 成功拿到文本，vf = 任何失败（未配置/未启用/无图/URL 非法/HTTP/超时均计入）。
    // 恒等式 v == vok + vf。旧口径只在发出 fetch 前计数，前置拒绝静默消失，导致
    // 「贴图预分析到底有没有走你的模型」无法区分——本修正就是为消除这个盲区。
    function _vigTop(add) {
        try {
            var b = (parent && parent.qqqideBridge) || window.qqqideBridge;
            if (b && b.vig && typeof b.vig.bump === 'function') b.vig.bump('byok', add);
        } catch (_) { }
    }
    async function visionChat(opts) {
        opts = opts || {};
        var _vb = null;
        try { _vb = (parent && parent.qqqideBridge) || window.qqqideBridge; } catch (_) { }
        function _vig(add) { try { if (_vb && _vb.vig && typeof _vb.vig.bump === 'function') { _vb.vig.bump('byok', add); } } catch (_) { } }
        function _fail(msg, extra) {
            _vig({ vf: 1 });
            var o = { ok: false, error: msg };
            if (extra) { try { Object.keys(extra).forEach(function (k) { o[k] = extra[k]; }); } catch (_) { } }
            return o;
        }
        _vig({ v: 1 });
        await _load();
        var cfg = get();
        if (!_isConfigured(cfg)) return _fail('byok not configured');
        if (!_actOk()) return _fail('byok needs activation');
        if (!opts.probe && !_zOn(cfg, opts.questId || _curQid())) return _fail('byok disabled');
        if (!opts.probe && !cfg.visionUse) return _fail('vision channel off');
        var b64 = String(opts.base64 || '');
        if (!b64) return _fail('no image');
        var url = _endpoint(cfg.baseUrl);
        if (!url) return _fail('bad baseUrl');
        var mime = String(opts.mime || _sniffMime(b64));
        var body = {
            model: String(cfg.visionModel || '').trim() || String(cfg.model || '').trim(),
            messages: [{
                role: 'user',
                content: [
                    { type: 'text', text: String(opts.prompt || _VISION_DEFAULT_PROMPT) },
                    { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + b64 } }
                ]
            }],
            stream: false
        };
        var mt = parseInt(cfg.maxTokens, 10) || 0;
        if (mt > 0) body.max_tokens = mt;
        var isRelay = (cfg.route === 'relay' && !_isLocalBase(cfg.baseUrl));
        var ctrl = new AbortController();
        var timer = setTimeout(function () { try { ctrl.abort(); } catch (_) { } }, opts.timeoutMs || 90000);
        var onAbort = function () { try { ctrl.abort(); } catch (_) { } };
        if (opts.signal) {
            // 预终止（上一楼层刚被停掉、新轮控制器复用 abort 位）：也要计入 v/vf，
            // 否则「贴图没被分析」又变成一个不数的静默分支（2026-10-14 口径修正配套）
            if (opts.signal.aborted) { clearTimeout(timer); return _fail('aborted'); }
            try { opts.signal.addEventListener('abort', onAbort); } catch (_) { }
        }
        try {
            var resp;
            if (isRelay) {
                resp = await _relayPost(url, { authorization: 'Bearer ' + cfg.apiKey }, JSON.stringify(body), ctrl.signal, opts.floorId || '');
            } else {
                var hdr = { 'Content-Type': 'application/json' };
                if (cfg.apiKey) hdr['Authorization'] = 'Bearer ' + cfg.apiKey;   // 本地模型可无 Key
                resp = await fetch(url, { method: 'POST', headers: hdr, body: JSON.stringify(body), signal: ctrl.signal });
            }
            if (!resp.ok) return _fail(await _visionErrText(resp, isRelay), { status: resp.status });
            var j = null;
            try { j = await resp.json(); } catch (_) { return _fail('non-JSON response'); }
            var text = _extractChatText(j);
            if (!String(text || '').trim()) return _fail('empty vision text');
            _vig({ vok: 1 });
            return { ok: true, text: String(text), model: body.model, route: isRelay ? 'relay' : (_isLocalBase(cfg.baseUrl) ? 'local' : 'direct') };
        } catch (err) {
            _vig({ vf: 1 });
            if (err && err.name === 'AbortError') return { ok: false, error: (opts.signal && opts.signal.aborted) ? 'aborted' : 'vision timeout' };
            if (err && err._byok) return { ok: false, error: (err.message || String(err)) };
            return { ok: false, error: _t('ai.byok.errReach', '无法连接你配置的 AI 端点') + ': ' + ((err && err.message) || String(err)) };
        } finally {
            clearTimeout(timer);
            if (opts.signal) { try { opts.signal.removeEventListener('abort', onAbort); } catch (_) { } }
        }
    }

    // 「测试视觉」按钮：纯红小图 → 模型说颜色；答对=真能看图，答不出/400=模型不支持 image_url
    async function _testVision() {
        var st = document.getElementById('byok-vtest-status');
        var btn = document.getElementById('byok-vtest');
        function _s(t, col) { if (st) { st.textContent = t; st.style.color = col || 'var(--base01)'; } }
        await _saveForm();
        var c = get();
        if (!_isConfigured(c)) { _s(_t('ai.byok.testNeedFill', '请先填写地址与模型名（本地模型 Key 可留空）'), 'var(--red)'); return; }
        if (c._locked) { _s('🔒 ' + _t('ai.byok.lockedDecrypt', '密钥无法在本机解密（可能来自其他设备），请重新输入'), 'var(--red)'); return; }
        if (btn) btn.disabled = true;
        _s('⏳ ' + _t('ai.byok.visionTesting', '视觉测试中…'));
        var r = await visionChat({
            probe: true, base64: _VISION_PROBE_B64, mime: 'image/png', timeoutMs: 30000,
            prompt: 'What single color is this image? Answer with exactly one color word.'
        });
        if (btn) btn.disabled = false;
        if (r && r.ok) {
            var ans = String(r.text || '').trim().replace(/\s+/g, ' ').slice(0, 40);
            var good = /red|红/i.test(ans);
            _s((good ? '✅ ' : '⚠ ') + _t('ai.byok.visionTestOk', '你的模型能看图') + ' · ' + r.model + ' · ' + ans,
                good ? 'var(--green)' : 'var(--red)');
        } else {
            _s('❌ ' + _t('ai.byok.visionTestFail', '你的模型看不了图（视觉将留在云端通道）') + ': ' + ((r && r.error) || ''), 'var(--red)');
        }
    }

    // ════════════════════════════════════════════════════════════
    // 测试连接（弹窗按钮；使用表单当前值，不依赖已保存状态）
    // ════════════════════════════════════════════════════════════
    async function _testConnection(c, statusEl, btn) {
        function _st(text, color) {
            if (!statusEl) return;
            statusEl.textContent = text;
            statusEl.style.color = color || 'var(--base01)';
        }
        if (!c.baseUrl || !c.model) {
            _st(_t('ai.byok.testNeedFill', '请先填写地址与模型名（本地模型 Key 可留空）'), 'var(--red)');
            return;
        }
        var url = _endpoint(c.baseUrl);
        var body = {
            model: c.model,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 16,
            stream: false
        };
        var ctrl = new AbortController();
        var timer = setTimeout(function () { try { ctrl.abort(); } catch (_) { } }, 25000);
        if (btn) btn.disabled = true;
        _st('⏳ ' + _t('ai.byok.testing', '测试中…'), 'var(--base01)');
        var t0 = performance.now();
        try {
            var resp;
            if ((c.route || 'direct') === 'relay') {
                resp = await _relayPost(url, { authorization: 'Bearer ' + c.apiKey }, JSON.stringify(body), ctrl.signal, '');
            } else {
                var tHdr = { 'Content-Type': 'application/json' };
                if (c.apiKey) tHdr['Authorization'] = 'Bearer ' + c.apiKey;
                resp = await fetch(url, {
                    method: 'POST',
                    headers: tHdr,
                    body: JSON.stringify(body),
                    signal: ctrl.signal
                });
            }
            var ms = Math.round(performance.now() - t0);
            var txt = '';
            try { txt = await resp.text(); } catch (_) { }
            if (resp.ok) {
                var modelEcho = '';
                try { modelEcho = (JSON.parse(txt || '{}').model) || ''; } catch (_) { }
                _st('✅ ' + _t('ai.byok.testOk', '连接成功') + ' · ' + (modelEcho || c.model) + ' · ' + ms + 'ms', 'var(--green)');
                try { await save({ testedAt: Date.now() }); } catch (_) { }
                try { _pullModels(true); } catch (_) { }   // 模型名助手：成功即静默拉 {base}/models，弹出下拉一键选（relay 下自动跳过）
            } else {
                var emsg = '';
                try {
                    var j = JSON.parse(txt || '{}');
                    if ((c.route || 'direct') === 'relay') {
                        emsg = _relayMsgFromJson(j, resp.status);
                    } else {
                        var e = j && j.error;
                        emsg = (typeof e === 'string') ? e : ((e && e.message) || j.message || '');
                    }
                } catch (_) { emsg = String(txt || '').slice(0, 200); }
                _st('❌ HTTP ' + resp.status + (emsg ? ': ' + emsg : ''), 'var(--red)');
            }
        } catch (err) {
            _st('❌ ' + ((err && err.message) || String(err)), 'var(--red)');
        } finally {
            clearTimeout(timer);
            if (btn) btn.disabled = false;
        }
    }

    // ════════════════════════════════════════════════════════════
    // UI：tier 组 "Z" 按钮 + 设置弹窗（样式全部走主题 CSS 变量）
    // ════════════════════════════════════════════════════════════
    var _styleInjected = false;
    function _injectStyle() {
        if (_styleInjected || document.getElementById('byok-style')) return;
        _styleInjected = true;
        var s = document.createElement('style');
        s.id = 'byok-style';
        s.textContent = [
            '#byok-btn.byok-on{background:var(--green);color:#fff;font-weight:800}',
            '#byok-overlay{display:none;position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,0.35)}',
            '#byok-panel{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);width:520px;max-width:92vw;max-height:86vh;overflow-y:auto;overflow-x:hidden;',
            'background:var(--card-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:6px;padding:16px 18px 14px;',
            'font-size:13px;font-family:inherit;box-shadow:0 6px 30px rgba(0,0,0,0.35);text-align:left}',
            '#byok-panel .bk-row{margin:10px 0 0}',
            '#byok-panel .bk-label{display:block;margin:0 0 4px;color:var(--base01);font-size:12px}',
            '#byok-panel input[type=text],#byok-panel input[type=password]{width:100%;box-sizing:border-box;background:var(--background-color);',
            'border:1px solid var(--border-color);border-radius:3px;color:var(--text-primary);padding:6px 8px;font-size:12.5px;font-family:Consolas,monospace,Segoe UI Emoji,Apple Color Emoji,Noto Color Emoji,qd-emoji}',
            '#byok-panel input:focus{outline:1px solid var(--blue)}',
            '#byok-panel input[type=checkbox],#byok-panel input[type=radio]{accent-color:var(--blue)}',
            '#byok-panel .bk-model-tools{display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap}',
            '#byok-panel button.bk-mini{height:24px;padding:0 10px;font-size:12px}',
            '#byok-panel .bk-model-note{margin-top:6px;color:var(--base01);font-size:11.5px;line-height:1.5;word-break:break-all}',
            '#byok-panel .bk-model-note:empty{display:none}',
            '#byok-panel .bk-sel{width:100%;box-sizing:border-box;display:flex;align-items:center;gap:6px;text-align:left;background:var(--background-color);border:1px solid var(--border-color);border-radius:3px;color:var(--text-primary);padding:5px 8px;font-size:12.5px;font-family:Consolas,monospace,Segoe UI Emoji,Apple Color Emoji,Noto Color Emoji,qd-emoji;cursor:pointer}',
            '#byok-panel .bk-sel:hover,#byok-panel .bk-sel.open{outline:none;border-color:var(--blue)}',
            '#byok-panel .bk-sel-txt{flex:1 1 0;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
            '#byok-panel .bk-sel-caret{flex-shrink:0;display:inline-flex;color:var(--text-secondary)}',
            '.bk-pop{position:fixed;z-index:100001;background:var(--card-bg);color:var(--text-primary);border:1px solid var(--border-color);border-radius:6px;box-shadow:0 6px 22px rgba(0,0,0,0.25);padding:4px;box-sizing:border-box;font-size:12px;line-height:1.4;font-family:inherit;max-height:280px;overflow-y:auto;overflow-x:hidden}',
            '.bk-pop:focus{outline:none}',
            '.bk-pop-item{display:flex;align-items:flex-start;gap:7px;padding:5px 9px;border-radius:4px;word-break:break-all}',
            '.bk-pop-item:hover,.bk-pop-item.act{background:var(--gold-hover-bg,rgba(181,137,0,0.12))}',
            '.bk-pop-item.sel{color:var(--blue)}',
            '.bk-pop-item .bk-tick{flex-shrink:0;width:12px;visibility:hidden}',
            '.bk-pop-item.sel .bk-tick{visibility:visible}',
            '#byok-panel .bk-keywrap{display:flex;gap:6px;align-items:center}',
            '#byok-panel .bk-eye{flex:0 0 auto;width:30px;height:28px;border:1px solid var(--border-color);border-radius:3px;background:transparent;color:var(--text-primary);cursor:pointer}',
            '#byok-panel .bk-chk{display:flex;align-items:center;gap:7px;cursor:pointer;user-select:none}',
            '#byok-panel .bk-routes{display:flex;gap:16px;align-items:center;flex-wrap:wrap}',
            '#byok-panel .bk-radio{display:inline-flex;align-items:center;gap:5px;cursor:pointer;user-select:none;font-size:12.5px}',
            '#byok-panel .bk-route-note{margin-top:6px;color:var(--base01);font-size:11.5px;line-height:1.5}',
            '#byok-panel .bk-foot{margin-top:14px;padding-top:10px;border-top:1px solid var(--border-color);display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
            '#byok-panel button.bk-btn{height:26px;padding:0 12px;border:1px solid var(--border-color);border-radius:3px;background:transparent;color:var(--text-primary);font-size:12.5px;cursor:pointer}',
            '#byok-panel button.bk-btn:hover{background:var(--base3)}',
            '#byok-panel button.bk-btn:disabled{opacity:0.5;cursor:default}',
            '#byok-panel .bk-hint{margin-top:10px;color:var(--base01);font-size:11.5px;line-height:1.55}',
            '#byok-panel .bk-title{display:flex;align-items:center;font-size:14px;font-weight:700;margin-bottom:4px}',
            '#byok-panel .bk-test-status{font-size:12px;word-break:break-all}'
        ].join('');
        document.head.appendChild(s);
    }

    function _refreshButton() {
        var btn = document.getElementById('byok-btn');
        if (!btn) return;
        var c = get();
        var qid = _curQid();
        if (!_isConfigured(c)) {
            btn.classList.remove('byok-on');
            btn.title = _t('ai.byok.tipNone', '自带 API Key：未配置（点击设置）');
        } else if (isActive(qid)) {
            btn.classList.add('byok-on');
            btn.title = _t('ai.byok.tipOn', '自带 API Key：本任务已启用（点击停用 · 右键设置）') + ' · ' + c.model;
        } else {
            btn.classList.remove('byok-on');
            btn.title = _t('ai.byok.tipOff', '自带 API Key：本任务未启用（点击启用 · 右键设置）');
        }
    }

    var _overlay = null;
    var _escBound = false;   // ESC 监听单例（弹窗支持销毁重建——防 document 级 keydown 堆积）

    // ════════════════════════════════════════════════════════════
    // 自绘下拉浮层（铁律 §5：禁原生 select）——单例 + 先量后位 + 点外/Esc/面板滚动即收
    // 复用面：思考档档位 / 模型列表一键选 / 本机服务探测结果
    // ════════════════════════════════════════════════════════════
    var _bkPop = null;              // 当前浮层 { pop, btn }
    var _bkPopBound = false;        // document 级监听单例
    var _thinkSel = null;           // 思考档自绘下拉实例（弹窗销毁重建时随之重建）
    function _closeBkPop() {
        if (!_bkPop) return;
        var p = _bkPop; _bkPop = null;
        try { if (p.btn && p.btn.classList) p.btn.classList.remove('open'); } catch (_) { }
        try { if (p.pop && p.pop.parentNode) p.pop.parentNode.removeChild(p.pop); } catch (_) { }
    }
    function _bindBkPopGlobals() {
        if (_bkPopBound) return;
        _bkPopBound = true;
        document.addEventListener('mousedown', function (e) {
            if (!_bkPop) return;
            try { if (_bkPop.pop.contains(e.target) || _bkPop.btn.contains(e.target)) return; } catch (_) { }
            _closeBkPop();
        }, true);
        window.addEventListener('resize', _closeBkPop);
        window.addEventListener('blur', _closeBkPop);
    }
    // items: [{ v, label, sel }]；toggle=true（选择器按钮）时再点收起，其余恒「先关再开」
    function _bkOpenMenu(anchor, items, onPick, toggle) {
        if (!anchor || !items || !items.length) return;
        if (toggle && _bkPop && _bkPop.btn === anchor) { _closeBkPop(); return; }
        _closeBkPop();
        _bindBkPopGlobals();
        var pop = document.createElement('div');
        pop.className = 'bk-pop';
        pop.tabIndex = -1;
        var rows = [], actIdx = 0;
        function _setAct(i) {
            actIdx = i;
            for (var k = 0; k < rows.length; k++) { try { rows[k].classList.toggle('act', k === i); } catch (_) { } }
            try { if (rows[i]) rows[i].scrollIntoView({ block: 'nearest' }); } catch (_) { }
        }
        for (var i = 0; i < items.length; i++) {
            (function (it) {
                var row = document.createElement('div');
                row.className = 'bk-pop-item' + (it.sel ? ' sel' : '');
                var tick = document.createElement('span');
                tick.className = 'bk-tick';
                tick.textContent = '✓';
                var lb = document.createElement('span');
                lb.className = 'bk-pop-label';
                lb.textContent = it.label;
                row.appendChild(tick);
                row.appendChild(lb);
                row.addEventListener('click', function (e) {
                    e.stopPropagation();
                    _closeBkPop();
                    try { onPick(it); } catch (_) { }
                });
                pop.appendChild(row);
                rows.push(row);
            })(items[i]);
        }
        pop.addEventListener('keydown', function (e) {
            if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); _setAct(Math.min(actIdx + 1, rows.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); _setAct(Math.max(actIdx - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); if (rows[actIdx]) rows[actIdx].click(); }
            else if (e.key === 'Tab') { _closeBkPop(); }
        });
        document.body.appendChild(pop);
        // 先量后位（锚点下缘 → 越界翻上 → 四边距恒 ≥8px）
        var r = anchor.getBoundingClientRect();
        pop.style.width = Math.max(r.width, 220) + 'px';
        pop.style.left = '0px';
        pop.style.top = '0px';
        pop.style.visibility = 'hidden';
        var pr = pop.getBoundingClientRect();
        var vw = window.innerWidth, vh = window.innerHeight;
        var top = r.bottom + 2;
        if (top + pr.height > vh - 8) top = r.top - pr.height - 2;
        if (top < 8) top = 8;
        var left = r.left;
        if (left + pr.width > vw - 8) left = Math.max(8, vw - 8 - pr.width);
        pop.style.left = left + 'px';
        pop.style.top = top + 'px';
        pop.style.visibility = '';
        try { anchor.classList.add('open'); } catch (_) { }
        _bkPop = { pop: pop, btn: anchor };
        var cur = 0;
        for (var j = 0; j < items.length; j++) { if (items[j].sel) { cur = j; break; } }
        _setAct(cur);
        try { pop.focus({ preventScroll: true }); } catch (_) { }
    }
    // 自绘选择器（按钮 + 浮层）——枚举位专用（思考档等）
    function _bkSelect(opts, curVal, onPick) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'bk-sel';
        var txt = document.createElement('span');
        txt.className = 'bk-sel-txt';
        var caret = document.createElement('span');
        caret.className = 'bk-sel-caret';
        caret.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
        btn.appendChild(txt);
        btn.appendChild(caret);
        var value = (curVal === undefined || curVal === null) ? '' : String(curVal);
        function _paint() {
            var lab = value;
            for (var i = 0; i < opts.length; i++) { if (String(opts[i][0]) === value) { lab = opts[i][1]; break; } }
            txt.textContent = lab;
        }
        _paint();
        function _open() {
            var items = [];
            for (var i = 0; i < opts.length; i++) items.push({ v: String(opts[i][0]), label: opts[i][1], sel: String(opts[i][0]) === value });
            _bkOpenMenu(btn, items, function (it) {
                value = it.v;
                _paint();
                try { onPick(it.v); } catch (_) { }
            }, true);
        }
        btn.addEventListener('click', function (e) { e.stopPropagation(); _open(); });
        btn.addEventListener('keydown', function (e) {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); _open(); }
        });
        return { el: btn, set: function (v) { value = (v === undefined || v === null) ? '' : String(v); _paint(); }, get: function () { return value; } };
    }

    // ── 模型名助手（状态行 + 拉列表 + 本机探测）──
    function _modelNote(text, color) {
        var el = document.getElementById('byok-model-note');
        if (!el) return;
        el.textContent = text || '';
        el.style.color = color || 'var(--base01)';
    }
    function _pickModel(m) {
        var el = document.getElementById('byok-model');
        if (!el) return;
        el.value = m;
        _saveForm();
    }
    // 拉取模型列表。silent=true（测试连接成功后的自动拉取）：失败静默、不写状态行
    async function _pullModels(silent) {
        try {
            if (silent && !document.getElementById('byok-model-note')) return;   // 弹窗已关：不做无谓网络
            var c = _readForm();
            if (!c.baseUrl) { if (!silent) _modelNote(_t('ai.byok.needBase', '请先填写接口地址'), 'var(--red)'); return; }
            if (String(c.route || 'direct') === 'relay' && !_isLocalBase(c.baseUrl)) {
                if (!silent) _modelNote(_t('ai.byok.modelsRelay', '平台代理通道暂不支持获取模型列表，请手动填写模型名（或改用直连）'), 'var(--red)');
                return;
            }
            if (!silent) _modelNote('⏳ ' + _t('ai.byok.modelsLoading', '正在获取模型列表…'));
            var r = await _fetchModels(c, 15000);
            if (!document.getElementById('byok-model-note')) return;   // 弹窗已关：丢弃 UI 更新
            if (!r.ok) {
                if (!silent) {
                    if (r.err === 'timeout') _modelNote(_t('ai.byok.modelsTimeout', '获取超时（端点无响应）'), 'var(--red)');
                    else if (r.err === 'empty') _modelNote(_t('ai.byok.modelsEmpty', '未获取到可用模型列表（请手动填写模型名）'), 'var(--red)');
                    else _modelNote(_tp('ai.byok.modelsFail', '获取失败：{msg}', { msg: r.err }), 'var(--red)');
                }
                return;
            }
            _modelNote(_tp('ai.byok.modelsFound', '已获取 {n} 个模型 · 点击选择', { n: r.models.length }), 'var(--green)');
            var anchor = document.getElementById('byok-model');
            if (!anchor) return;
            var curM = String(anchor.value || '').trim();
            var items = r.models.map(function (m) { return { v: m, label: m, sel: (m === curM) }; });
            _bkOpenMenu(anchor, items, function (it) { _pickModel(it.v); }, false);
        } catch (_) { }
    }
    // 本机模型探测：常见本机端口并行探活（1.8s 超时）；单个即自动填入，多个下拉选
    var _LOCAL_MODEL_PORTS = [11434, 1234, 1337, 8000, 8080];
    function _applyLocalPick(f) {
        var baseIn = document.getElementById('byok-baseurl');
        if (baseIn) baseIn.value = f.base;
        _saveForm().then(function () { _refreshRouteNote(); _syncRouteRadios(); }).catch(function () { });
        _modelNote('✅ ' + _t('ai.byok.probeFilled', '已填入本机模型地址'), 'var(--green)');
        var anchor = document.getElementById('byok-model');
        if (!anchor) return;
        var curM = String(anchor.value || '').trim();
        var items = f.models.map(function (m) { return { v: m, label: m, sel: (m === curM) }; });
        _bkOpenMenu(anchor, items, function (it) { _pickModel(it.v); }, false);
    }
    async function _probeLocalModels() {
        var btn = document.getElementById('byok-probe');
        if (btn) btn.disabled = true;
        _modelNote('⏳ ' + _t('ai.byok.probeScanning', '正在探测本机模型服务…'));
        try {
            var results = await Promise.all(_LOCAL_MODEL_PORTS.map(function (port) {
                return _fetchModels({ baseUrl: 'http://127.0.0.1:' + port, apiKey: '', route: 'direct' }, 1800).then(function (r) {
                    return r.ok ? { base: 'http://127.0.0.1:' + port + '/v1', models: r.models } : null;
                });
            }));
            if (!document.getElementById('byok-model-note')) return;   // 弹窗已关：丢弃 UI 更新
            var found = results.filter(function (x) { return !!x; });
            if (!found.length) { _modelNote(_t('ai.byok.probeNone', '未发现本机模型服务（可先启动本机模型服务，或手动填写地址）'), 'var(--base01)'); return; }
            if (found.length === 1) { _applyLocalPick(found[0]); return; }
            _modelNote(_tp('ai.byok.probeFound', '发现 {n} 个本机模型服务 · 点击填入', { n: found.length }), 'var(--green)');
            var anchor = document.getElementById('byok-probe');
            var items = found.map(function (f) {
                return { v: f.base, label: _tp('ai.byok.probeItem', '{url} · {n} 个模型', { url: f.base, n: f.models.length }), sel: false, _f: f };
            });
            _bkOpenMenu(anchor, items, function (it) { if (it && it._f) _applyLocalPick(it._f); }, false);
        } finally {
            if (btn) btn.disabled = false;
        }
    }
    function _buildPopup() {
        if (_overlay) return;
        _injectStyle();
        _overlay = document.createElement('div');
        _overlay.id = 'byok-overlay';
        var p = document.createElement('div');
        p.id = 'byok-panel';
        p.innerHTML =
            '<div class="bk-title"><span>' + _t('ai.byok.title', '自带 API Key') + '</span></div>' +
            '<div class="bk-hint" style="margin-top:2px">' + _t('ai.byok.subtitle', '配置你自己的 AI 服务端点，对话请求直连你的服务商') + '</div>' +
            '<div class="bk-row"><label class="bk-chk"><input type="checkbox" id="byok-enable"><span>' +
            _t('ai.byok.enable', '本任务启用（对话走你的 Key，不计 ge 费用）') + '</span></label></div>' +
            '<div class="bk-hint" style="margin-top:4px">' +
            _t('ai.byok.zScope', '「本任务」：每个任务各自一份选择（与 1/2/3、D 同粒度）；地址 / Key / 模型是全局配置。') + '</div>' +
            '<div class="bk-hint" id="byok-act-hint" style="display:none;margin-top:4px"></div>' +
            '<div class="bk-row"><label class="bk-label">' + _t('ai.byok.baseUrl', '接口地址（OpenAI 兼容）') + '</label>' +
            '<input type="text" id="byok-baseurl" placeholder="https://…/v1" spellcheck="false"></div>' +
            '<div class="bk-row"><label class="bk-label">' + _t('ai.byok.apiKey', 'API Key') + '</label>' +
            '<div class="bk-keywrap"><input type="password" id="byok-key" placeholder="sk-…" spellcheck="false" autocomplete="off">' +
            '<button class="bk-eye" id="byok-eye" title="' + _t('ai.byok.showKey', '显示/隐藏') + '">👁</button></div></div>' +
            '<div class="bk-row"><label class="bk-label">' + _t('ai.byok.model', '模型名') + '</label>' +
            '<input type="text" id="byok-model" placeholder="' + _t('ai.byok.modelPh', '服务商文档中的模型名') + '" spellcheck="false">' +
            '<div class="bk-model-tools">' +
            '<button class="bk-btn bk-mini" id="byok-fetch">' + _t('ai.byok.fetchModels', '获取模型列表') + '</button>' +
            '<button class="bk-btn bk-mini" id="byok-probe">' + _t('ai.byok.probeLocal', '检测本机模型') + '</button>' +
            '</div>' +
            '<div class="bk-model-note" id="byok-model-note"></div></div>' +
            '<div class="bk-row"><label class="bk-chk"><input type="checkbox" id="byok-vision"><span>' +
            _t('ai.byok.visionUse', '视觉走你的模型（贴图识别 / analyze_image 不再走云端通道，不计 ge）') + '</span></label>' +
            '<div id="byok-vision-cfg" style="display:none">' +
            '<label class="bk-label" style="margin-top:6px">' + _t('ai.byok.visionModel', '视觉模型名（留空 = 与对话模型同一个）') + '</label>' +
            '<input type="text" id="byok-vision-model" placeholder="' + _t('ai.byok.visionModelPh', '需支持图片输入——填服务商文档中的视觉模型名') + '" spellcheck="false">' +
            '<div class="bk-model-tools"><button class="bk-btn bk-mini" id="byok-vtest">' + _t('ai.byok.visionTest', '测试视觉') + '</button>' +
            '<span class="bk-test-status" id="byok-vtest-status"></span></div>' +
            '<div class="bk-hint" style="margin-top:6px">' + _t('ai.byok.visionNote', '「测试视觉」向你的端点发一张 64×64 纯红小图并让模型说出颜色——一次调用即可证实它真的能看图。失败不阻断：视觉自动回落云端通道。生图 / 抠图 / 搜索仍走内置通道。') + '</div>' +
            '</div></div>' +
            '<div class="bk-row"><label class="bk-label">' + _t('ai.byok.maxTokens', '最大输出 tokens（可选）') + '</label>' +
            '<input type="text" id="byok-maxtokens" inputmode="numeric" placeholder="' + _t('ai.byok.maxTokensPh', '留空 = 使用服务商默认（推荐）') + '" spellcheck="false"></div>' +
            '<div class="bk-row"><label class="bk-label">' + _t('ai.byok.route', '网络通道') + '</label>' +
            '<div class="bk-routes">' +
            '<label class="bk-radio"><input type="radio" name="byok-route" value="direct"><span>' + _t('ai.byok.routeDirect', '直连（推荐）') + '</span></label>' +
            '<label class="bk-radio"><input type="radio" name="byok-route" value="relay"><span>' + _t('ai.byok.routeRelay', '平台代理（美国线路）') + '</span></label>' +
            '</div><div class="bk-route-note" id="byok-route-note"></div></div>' +
            '<div class="bk-row"><label class="bk-chk"><input type="checkbox" id="byok-think"><span>' +
            _t('ai.byok.think', '上送思考参数（服务商不支持请关闭）') + '</span></label>' +
            '<div id="byok-think-cfg" style="display:none">' +
            '<label class="bk-label" style="margin-top:6px">' + _t('ai.byok.thinkLevel', '思考档（reasoning_effort）') + '</label>' +
            '<div id="byok-think-level-host"></div>' +
            '<input type="hidden" id="byok-think-level" value="high">' +
            '<label class="bk-label" style="margin-top:6px">' + _t('ai.byok.thinkJson', '自定义参数 JSON（可选，填写后优先于档位）') + '</label>' +
            '<input type="text" id="byok-think-json" placeholder="&quot;thinking&quot;:{&quot;type&quot;:&quot;enabled&quot;}" spellcheck="false">' +
            '</div></div>' +
            '<div class="bk-foot">' +
            '<button class="bk-btn" id="byok-test">' + _t('ai.byok.test', '测试连接') + '</button>' +
            '<span class="bk-test-status" id="byok-test-status"></span>' +
            '<span style="flex:1"></span>' +
            '<button class="bk-btn" id="byok-save">' + _t('ai.byok.save', '保存') + '</button>' +
            '</div>' +
            '<div class="bk-hint">' + _t('ai.byok.hint', '启用后：对话请求按所选网络通道发送——直连不经平台服务器；平台代理经平台转发（推广期免费）。勾选「视觉走你的模型」后贴图识别也由你的多模态模型完成；生图 / 抠图 / 搜索仍走内置通道。密钥仅加密保存在本机（系统凭据保护）。') + '</div>';
        _overlay.appendChild(p);
        document.body.appendChild(_overlay);

        var $ = function (id) { return document.getElementById(id); };
        _overlay.addEventListener('click', function (e) { if (e.target === _overlay) _closePopup(); });
        p.addEventListener('scroll', function () { _closeBkPop(); }, true);   // 面板滚动 → 浮层关闭（防错位）
        if (!_escBound) {
            _escBound = true;
            document.addEventListener('keydown', function (e) {
                if (e.key !== 'Escape') return;
                if (_bkPop) { _closeBkPop(); return; }   // 浮层开着：第一击先收浮层（同设置中心语义）
                if (_overlay && _overlay.style.display !== 'none') _closePopup();
            });
        }
        // 思考档：自绘下拉（禁原生 select，铁律 §5；隐藏 input 承值——_readForm/_openPopup/_relang 零改动）
        var _tlHost = $('byok-think-level-host');
        _thinkSel = _bkSelect([['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['max', 'max']], $('byok-think-level').value || 'high', function (v) {
            $('byok-think-level').value = v;
            _saveForm();
        });
        if (_tlHost) _tlHost.appendChild(_thinkSel.el);
        // 关闭仅：点遮罩外 / Esc（铁律 §4.1——内置面板不设 ✕）
        $('byok-eye').onclick = function () {
            var k = $('byok-key');
            k.type = (k.type === 'password') ? 'text' : 'password';
        };
        $('byok-enable').onchange = async function () {
            var on = $('byok-enable').checked;
            // ★ 激活门（2026-10-06）：自带 API Key / 本地模型 = 激活用户专享——先过激活门，再过配置门
            if (on && !(await _ensureActivation())) {
                $('byok-enable').checked = false;
                return;
            }
            if (on && !_formConfigured()) {
                $('byok-enable').checked = false;
                var st = $('byok-test-status');
                st.textContent = _t('ai.byok.testNeedFill', '请先填写地址与模型名（本地模型 Key 可留空）');
                st.style.color = 'var(--red)';
                return;
            }
            await setQuestZ(on);
        };
        $('byok-save').onclick = async function () {
            await _saveForm();
            var st = $('byok-test-status');
            st.textContent = '✅ ' + _t('ai.byok.saved', '已保存');
            st.style.color = 'var(--green)';
        };
        $('byok-test').onclick = function () {
            _testConnection(_readForm(), $('byok-test-status'), $('byok-test'));
        };
        $('byok-fetch').onclick = function () { _pullModels(false); };
        $('byok-probe').onclick = function () { _probeLocalModels(); };
        // 输入即存（change = 失焦/回车触发；防抖在输入路径之外，频率极低）
        ['byok-baseurl', 'byok-key', 'byok-model', 'byok-maxtokens'].forEach(function (id) {
            $(id).addEventListener('change', function () { _saveForm().then(function () { _refreshRouteNote(); }); });
        });
        // 最大输出 tokens：数字过滤（粘贴混入文本自动净化）
        $('byok-maxtokens').addEventListener('input', function () {
            var v = String(this.value || '').replace(/[^\d]/g, '');
            if (v !== this.value) this.value = v;
        });
        $('byok-think').addEventListener('change', function () { _syncThinkVis(); _saveForm(); });
        // 视觉通道：勾选需先过配置门（地址+模型名）；取消勾选 = 回云端（零风险默认）
        $('byok-vision').onchange = async function () {
            var on = $('byok-vision').checked;
            var st = $('byok-vtest-status');
            if (on && !(await _ensureActivation())) {
                $('byok-vision').checked = false;
                return;
            }
            if (on && !_formConfigured()) {
                $('byok-vision').checked = false;
                if (st) { st.textContent = _t('ai.byok.testNeedFill', '请先填写地址与模型名（本地模型 Key 可留空）'); st.style.color = 'var(--red)'; }
                return;
            }
            _syncVisionVis();
            await save({ visionUse: on });
            if (on && st && !isActive(_curQid())) {
                st.textContent = _t('ai.byok.visionNeedEnable', '视觉已设为走你的模型，但未启用自带 Key 时对话仍走平台通道（视觉会静默不生效）');
                st.style.color = 'var(--gold,#b58900)';
            }
        };
        $('byok-vision-model').addEventListener('change', function () { _saveForm(); });
        $('byok-vtest').onclick = function () { _testVision(); };
        $('byok-think-json').addEventListener('change', function () { _saveForm(); });   // 思考档保存走自绘下拉 onPick
        Array.prototype.forEach.call(_overlay.querySelectorAll('input[name="byok-route"]'), function (r) {
            r.addEventListener('change', function () {
                _saveForm().then(function () {
                    _syncRouteRadios();   // 本地地址会被强制直连 → 单选态回同步（视觉与实况一致）
                    _refreshRouteNote();
                });
            });
        });
    }

    // 思考参数配置区显隐（勾选复选框才显示档位/自定义输入）
    function _syncThinkVis() {
        var on = document.getElementById('byok-think');
        var box = document.getElementById('byok-think-cfg');
        if (!box) return;
        box.style.display = (on && on.checked) ? 'block' : 'none';
    }

    // 视觉通道配置区显隐（勾选才显示视觉模型名/测试按钮）
    function _syncVisionVis() {
        var on = document.getElementById('byok-vision');
        var box = document.getElementById('byok-vision-cfg');
        if (!box) return;
        box.style.display = (on && on.checked) ? 'block' : 'none';
    }

    // 单选态回同步（保存后本地地址会被强制直连——视觉与实况一致）
    function _syncRouteRadios() {
        var cur = get().route || 'direct';
        var rr = document.querySelector('input[name="byok-route"][value="' + cur + '"]');
        if (rr) rr.checked = true;
    }

    function _refreshRouteNote() {
        var el = document.getElementById('byok-route-note');
        if (!el) return;
        var $ = function (id) { return document.getElementById(id); };
        var curBase = ($('byok-baseurl') ? $('byok-baseurl').value : '') || get().baseUrl || '';
        if (_isLocalBase(curBase)) {
            el.textContent = _t('ai.byok.localNote', '本地端点：请求只在你本机内流转（无需 Key、无需代理）。');
            return;
        }
        var rEl = document.querySelector('input[name="byok-route"]:checked');
        var route = rEl ? rEl.value : (get().route || 'direct');
        el.textContent = (route === 'relay')
            ? _t('ai.byok.relayNote', '经我们服务器转发（Key 仅随请求过境、不落盘）。推广期免费；需登录。建议优先直连。')
            : _t('ai.byok.directNote', '直连：要求你的网络能访问该服务商（不经我们服务器）。本地模型（Ollama/LM Studio 等）填 http://127.0.0.1:端口/v1，Key 可留空。');
    }

    // 最大输出 tokens 字段读取：>0 的数字才有效（0/空/非法 = 不发送，由服务商决定）
    function _readMaxTokensField(c) {
        var el = document.getElementById('byok-maxtokens');
        var raw = el ? el.value : String((c && c.maxTokens) || '');
        var n = parseInt(String(raw || '').trim(), 10);
        return (isFinite(n) && n > 0) ? Math.floor(n) : 0;
    }
    function _readForm() {
        var $ = function (id) { return document.getElementById(id); };
        var c = get();
        var rEl = document.querySelector('input[name="byok-route"]:checked');
        return {
            enabled: c.enabled,
            baseUrl: ($('byok-baseurl') ? $('byok-baseurl').value : c.baseUrl).trim(),
            apiKey: ($('byok-key') ? $('byok-key').value : c.apiKey).trim(),
            model: ($('byok-model') ? $('byok-model').value : c.model).trim(),
            sendThinking: $('byok-think') ? $('byok-think').checked : c.sendThinking,
            thinkLevel: $('byok-think-level') ? $('byok-think-level').value : (c.thinkLevel || 'high'),
            thinkJson: ($('byok-think-json') ? $('byok-think-json').value : (c.thinkJson || '')).trim(),
            maxTokens: _readMaxTokensField(c),
            route: rEl ? rEl.value : (c.route || 'direct'),
            visionUse: $('byok-vision') ? $('byok-vision').checked : !!c.visionUse,
            visionModel: ($('byok-vision-model') ? $('byok-vision-model').value : (c.visionModel || '')).trim(),
            testedAt: c.testedAt
        };
    }
    function _formConfigured() {
        var c = _readForm();
        return !!(c.baseUrl && c.model);   // Key 可留空（本地模型）
    }
    async function _saveForm() {
        var c = _readForm();
        await save({
            baseUrl: c.baseUrl, apiKey: c.apiKey, model: c.model, sendThinking: c.sendThinking,
            thinkLevel: c.thinkLevel, thinkJson: c.thinkJson, maxTokens: c.maxTokens, route: c.route,
            visionUse: c.visionUse, visionModel: c.visionModel
        });
    }

    function _openPopup() {
        _buildPopup();
        var $ = function (id) { return document.getElementById(id); };
        var c = get();
        $('byok-enable').checked = _zOn(c, _curQid());
        $('byok-baseurl').value = c.baseUrl || '';
        $('byok-key').value = c.apiKey || '';
        $('byok-model').value = c.model || '';
        $('byok-think').checked = !!c.sendThinking;
        $('byok-think-level').value = /^(low|medium|high|max)$/.test(c.thinkLevel || '') ? c.thinkLevel : 'high';
        if (_thinkSel) _thinkSel.set($('byok-think-level').value);
        $('byok-think-json').value = c.thinkJson || '';
        $('byok-maxtokens').value = c.maxTokens > 0 ? String(c.maxTokens) : '';
        $('byok-vision').checked = !!c.visionUse;
        $('byok-vision-model').value = c.visionModel || '';
        _syncThinkVis();
        _syncVisionVis();
        var rSel = document.querySelector('input[name="byok-route"][value="' + (c.route === 'relay' ? 'relay' : 'direct') + '"]');
        if (rSel) rSel.checked = true;
        _refreshRouteNote();
        var st = $('byok-test-status');
        if (c._locked === 'bridge') {
            st.textContent = '🔒 ' + _t('ai.byok.lockedBridge', '密钥已加密存储（当前实例不支持解密，重启 IDE 后自动解锁）');
        } else if (c._locked === 'decrypt') {
            st.textContent = '🔒 ' + _t('ai.byok.lockedDecrypt', '密钥无法在本机解密（可能来自其他设备），请重新输入');
        } else {
            st.textContent = isActive(_curQid()) ? ('● ' + _t('ai.byok.onState', '已在本任务启用')) : '';
        }
        st.style.color = 'var(--base01)';
        _syncActHint();   // ★ 激活门（2026-10-06）：锁提示随激活态现算
        // ★ 激活门闭环（2026-10-06）：未激活打开弹窗 → 静默服务端现查一次（买完回来打开弹窗即解锁，免重启）
        if (!_actOk()) {
            try {
                var _ebk = _ent();
                if (_ebk && typeof _ebk.check === 'function') {
                    _ebk.check('byok', true).then(function () { try { _syncActHint(); } catch (_) { } }).catch(function () { });
                }
            } catch (_) { }
        }
        _overlay.style.display = 'block';  // ★ 修复（2026-09-16）：置 '' 会被样式表 #byok-overlay{display:none} 吃掉 → 弹窗永不显示（点击无反应根因）
    }
    function _closePopup() { _closeBkPop(); if (_overlay) _overlay.style.display = 'none'; }

    // ★ 语言切换 → 弹窗销毁重建（文案在构建期烧入 HTML；缓存 DOM 复用会锁死旧语言）
    //   开着 → 保留用户正在编辑的表单值重建后恢复；关着 → 直接销毁，下次打开自是新语言
    function _relang() {
        _refreshButton();
        if (!_overlay) return;
        _closeBkPop();
        var wasOpen = _overlay.style.display === 'block';
        var form = null;
        if (wasOpen) { try { form = _readForm(); } catch (_) { } }
        try { _overlay.remove(); } catch (_) { }
        _overlay = null;
        if (!wasOpen || !form) return;
        _openPopup();   // 重建（新语言）+ 配置态/状态行
        var $ = function (id) { return document.getElementById(id); };
        $('byok-baseurl').value = form.baseUrl || '';
        $('byok-key').value = form.apiKey || '';
        $('byok-model').value = form.model || '';
        $('byok-think').checked = !!form.sendThinking;
        $('byok-think-level').value = /^(low|medium|high|max)$/.test(form.thinkLevel || '') ? form.thinkLevel : 'high';
        if (_thinkSel) _thinkSel.set($('byok-think-level').value);
        $('byok-think-json').value = form.thinkJson || '';
        $('byok-maxtokens').value = form.maxTokens > 0 ? String(form.maxTokens) : '';
        $('byok-vision').checked = !!form.visionUse;
        $('byok-vision-model').value = form.visionModel || '';
        _syncThinkVis();
        _syncVisionVis();
        var rr = document.querySelector('input[name="byok-route"][value="' + (form.route === 'relay' ? 'relay' : 'direct') + '"]');
        if (rr) rr.checked = true;
        _refreshRouteNote();
    }

    function _injectButton() {
        if (document.getElementById('byok-btn')) return;
        _injectStyle();
        var group = document.querySelector('.tier-group');
        if (!group) { setTimeout(_injectButton, 1500); return; }
        var btn = document.createElement('button');
        btn.className = 'tier-btn';
        btn.id = 'byok-btn';
        btn.textContent = 'Z';  // ★ 2026-09-16 用户定：按钮名 K → Z
        // 点击 = 本任务开/关（高频；与 1/2/3、D 同一个手势）；未配置/未激活 → 弹设置；右键 = 设置
        btn.onclick = function () {
            var c = get();
            if (!_isConfigured(c) || !_actOk()) { _openPopup(); return; }
            setQuestZ(!isActive(_curQid()));
        };
        btn.oncontextmenu = function (e) { try { e.preventDefault(); } catch (_) { } _openPopup(); };
        group.appendChild(btn);
        _refreshButton();
    }

    // ── 启动 ──
    function _boot() {
        _load().catch(function () { });
        _injectButton();
        // ★ 激活门（2026-10-06）：登录/激活态变更（onChange 广播）→ 弹窗锁提示即时刷新
        try {
            var _ebk = _ent();
            if (_ebk && typeof _ebk.onChange === 'function') _ebk.onChange(function () { try { _syncActHint(); } catch (_) { } });
        } catch (_) { }
        // ★ 语言切换（父窗口广播 qqq-lang-change）→ 按钮 tooltip + 弹窗文案即时刷新
        window.addEventListener('message', function (e) {
            if (e.data && e.data.type === 'qqq-lang-change') { try { _relang(); } catch (_) { } }
        });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', _boot);
    } else {
        _boot();
    }

    // ── 暴露（AiGateway 分支消费 + 调试）──
    window.qqqByok = {
        intercept: intercept,
        isActive: isActive,
        setQuestZ: setQuestZ,            // 本任务 Z 开/关（唯一写入口；D 选中时由面板层调它互斥）
        questZOn: function (qid) { return _zOn(get(), qid || _curQid()); },
        refreshButton: _refreshButton,   // 任务切换后重画按钮态（updateTierButtons 挂它）
        isConfigured: _isConfigured,
        get: get,
        save: save,
        reload: function () { return _load(true); },
        open: _openPopup,
        close: _closePopup,
        endpoint: _endpoint,
        modelsEndpoint: _modelsEndpoint,   // 供测试/审计
        parseModels: _parseModels,         // 供测试/审计
        fetchModels: _fetchModels,         // 供测试/审计
        isLocalBase: _isLocalBase,   // 供测试/审计
        buildBody: _buildBody,  // 供测试/审计
        visionActive: function (qid) { return _visionOn(null, qid); },   // 视觉是否走「你的模型」（agent-vision.js / tools-exec-effect.js 消费；qid 可省=当前任务）
        vig: _vigTop,               // 供调用方计「BYOK 门未开」等分支（voff 桶），与 v/vok/vf 同 ns
        visionChat: visionChat     // 单次多模态问答；失败 {ok:false,error} 由调用方回落云端
    };

})();
