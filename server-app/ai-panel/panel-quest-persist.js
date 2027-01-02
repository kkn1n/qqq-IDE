// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.
// panel-quest-persist.js — 楼层/上下文持久化（_computeFileStats + ctx.json + _saveAgentQuestData/saveQuestData）
// （2026-10-03 从 panel-quest.js 原样搬移，行为零改动）
'use strict';

// ═══ 从 houses 数组 + A4 快照计算文件变更统计（持久化到 floorPayload.fileStats） ═══
// 优先使用 A4 快照数据（真实 before/after LCS diff），
// 无快照时回退到工具参数估算（不精确，仅兜底）
function _computeFileStats(houses, a4Snapshots) {
    // ★ 优先：A4 快照有真实 diff 数据
    if (a4Snapshots && typeof a4Snapshots === 'object') {
        var snapPaths = Object.keys(a4Snapshots);
        if (snapPaths.length > 0) {
            var snapAdded = 0, snapDeleted = 0;
            for (var si = 0; si < snapPaths.length; si++) {
                var s = a4Snapshots[snapPaths[si]];
                snapAdded += s.added || 0;
                snapDeleted += s.deleted || 0;
            }
            return { fileCount: snapPaths.length, added: snapAdded, deleted: snapDeleted };
        }
    }

    // ★ 兜底：从工具参数估算（不精确，edit_file 按 find/replace 行数计）
    houses = houses || [];
    var fileSet = {};
    var added = 0;
    var deleted = 0;
    for (var hi = 0; hi < houses.length; hi++) {
        var tools = houses[hi].tools || [];
        for (var ti = 0; ti < tools.length; ti++) {
            var t = tools[ti];
            var path = '';
            if (typeof t.args === 'string') {
                try { var p = JSON.parse(t.args); path = p.path || p.filePath || ''; } catch (_) { }
            } else if (t.args && typeof t.args === 'object') {
                path = t.args.path || t.args.filePath || '';
            }
            if (t.name === 'write_file' || t.name === 'create_file') {
                if (path) fileSet[path] = true;
                var content = '';
                if (typeof t.args === 'string') {
                    try { var pp = JSON.parse(t.args); content = pp.content || ''; } catch (_) { }
                } else if (t.args && t.args.content) {
                    content = t.args.content;
                }
                if (content) added += (content.match(/\n/g) || []).length + 1;
            } else if (t.name === 'edit_file') {
                if (path) fileSet[path] = true;
                var edits = [];
                if (typeof t.args === 'string') {
                    try { var ep = JSON.parse(t.args); edits = ep.edits || []; } catch (_) { }
                } else if (t.args && t.args.edits) {
                    edits = t.args.edits;
                }
                for (var ei = 0; ei < edits.length; ei++) {
                    var findLines = (edits[ei].find || '').split('\n').length;
                    var replaceLines = (edits[ei].replace || '').split('\n').length;
                    added += replaceLines;
                    deleted += findLines;
                }
            } else if (t.name === 'delete_file') {
                if (path) fileSet[path] = true;
            }
        }
    }
    return { fileCount: Object.keys(fileSet).length, added: added, deleted: deleted };
}

// 导出 _computeFileStats 供 panel-a4.js 增量持久化使用
window._computeFileStats = _computeFileStats;

// ★ 铁律：任何保存必须传入显式 floorNum，禁止从 ag._ctx.totalFloors 推导
//   floorNum 来自创建楼层时由 questStore.nextFloorNum() 分配的值，永久不变。
//   ag._floorMeta[floorNum] 保存该楼层的未可变元数据（allTxtPath/floorStartIdx）。
//   所有调用方必须传 floorNum，auto-save 传 ag._currentFloorNum，onDone 传完成的楼层号。

// ═══ ctx.json 持久化 — D 路径兜底 ═══
// ★ B 方案: per-quest ctx.json 替代 quest.sq3 存 ctx。原子 tmp+rename 写，单 quest 隔离。
//   ctx.json 损坏/丢失 → D 路径(_rebuildBackpack 扫描 conversation)自愈。
function _writeCtxJson(questId, ctx) {
    return (async function () {
        try {
            var qDir = await questStore.resolveQuestDir(questId);
            if (!qDir) return false;
            var bridge = _getBridge();
            if (!bridge || !bridge.fs) return false;
            var payload = {
                lastCompressedFloor: ctx.lastCompressedFloor || 0,
                compressLevel: ctx.compressLevel || '', // per-quest 独立压缩策略覆盖（2026-08-23）
                floorArchives: ctx.floorArchives || [],
                totalFloors: ctx.totalFloors || 0,
                narrative: ctx.narrative || '',                facts: ctx.facts || [],
                treasures: ctx.treasures || [],
                // ★ 自动压缩机器状态（冷却 / 失败计数 / 待结算批次）——缺了它们重启即从零冷却，
                //   G1「距上次成功 ≥5 楼层」与 pending 结算全部失效（compress-machine 的落盘承诺在此兑现）
                lastAutoExtract: ctx.lastAutoExtract || null,
                autoExtractFailures: ctx.autoExtractFailures || null,
                autoExtractPending: ctx.autoExtractPending || null,
                biscuitLines: ctx.biscuitLines || []
            };
            var dest = qDir + 'ctx.json';
            var tmp = dest + '.tmp.' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
            await bridge.fs.write(tmp, JSON.stringify(payload));
            await bridge.fs.rename(tmp, dest);
            return true;
        } catch (_) {
            return false;
        }
    })();
}

async function _readCtxJson(questId) {
    try {
        var qDir = await questStore.resolveQuestDir(questId);
        if (!qDir) return null;
        var bridge = _getBridge();
        if (!bridge || !bridge.fs) return null;
        var raw = await bridge.fs.read(qDir + 'ctx.json');
        if (!raw || typeof raw !== 'string') return null;
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

// ★ payload 构建防炸（2026-12-09 · 纯收益）：builder 里含 DOM flush / A4 快照，
//   一抛错整层楼就一个字节都不落盘（旧实现 builder 在保存链最前，异常被外层 catch 静默吞掉）。
//   这里炸了就退到最小 payload —— 正文照常落盘，只丢 DOM 侧快照。
function _safeBuildFloorPayload(ag, floorNum, opts, fallbackFn) {
    if (typeof window._a4BuildCompleteFloorPayload === 'function') {
        try {
            var _p = window._a4BuildCompleteFloorPayload(ag, floorNum, opts);
            if (_p && typeof _p === 'object') return _p;
        } catch (_bpErr) {
            var _bpMsg = (_bpErr && _bpErr.message) || String(_bpErr);
            try { if (ag && typeof ag._writeFileLog === 'function') ag._writeFileLog('⚠ floor payload builder failed f=' + floorNum + ': ' + _bpMsg); } catch (_) { }
            try { if (window.__crashNet) window.__crashNet.log({ kind: 'floor-payload-build-failed', f: floorNum, err: _bpMsg }); } catch (_) { }
        }
    }
    try { return fallbackFn(); } catch (_fbErr) {
        return { question: '', conversation: [], houses: [], createdAt: Date.now() };
    }
}

// ★ 楼层落盘校验：楼层完备 ⟺ all.json 在盘（列表 / 索引 / 恢复 / 分享 / search_quest 全认它）
async function _floorJsonOnDisk(questId, floorNum) {
    try {
        if (typeof questStore === 'undefined' || !questStore || !questStore.loadFloor) return true;
        var _fd = await questStore.loadFloor(questId, floorNum, true);
        return !!_fd;
    } catch (_) { return false; }
}

// ★ 终局落盘（2026-12-09）：写完读回校验，缺则补写一次。
//   旧路径写一次、失败一律静默 → 任何一次抖动都等于整层楼隐形（磁盘只剩 all.txt）。
async function _saveFloorVerified(questId, ag, floorNum) {
    var fn = floorNum || (ag && ag._currentFloorNum) || 0;
    if (!questId || !ag || !fn) return false;
    var _err1 = null;
    try { await _saveAgentQuestData(questId, ag, fn); } catch (_e1) { _err1 = _e1; }
    if (await _floorJsonOnDisk(questId, fn)) return true;
    try { await _saveAgentQuestData(questId, ag, fn); } catch (_e2) { _err1 = _err1 || _e2; }
    if (await _floorJsonOnDisk(questId, fn)) return true;
    // 两次都没落盘 → 必须留痕（禁静默）
    var _msg = '✗ floor NOT persisted q=' + questId + ' f=' + fn + (_err1 ? (': ' + ((_err1 && _err1.message) || _err1)) : ' (saveFloor refused)');
    try { if (typeof ag._writeFileLog === 'function') ag._writeFileLog(_msg); } catch (_) { }
    try { if (window.__crashNet) window.__crashNet.log({ kind: 'floor-not-persisted', q: questId, f: fn }); } catch (_) { }
    try {
        // 目录已不在磁盘那种拒写，内层（saveFloorMissed）已经上屏过 → 这里只在没上过屏时补一次，防双 toast
        if (!(ag._floorSaveWarned && ag._floorSaveWarned[fn])) {
            ag._floorSaveWarned = ag._floorSaveWarned || {};
            ag._floorSaveWarned[fn] = 1;
            if (parent && parent.qqqideQoast) {
                parent.qqqideQoast.show(typeof _qq === 'function' ? _qq('ai.pipeline.floorNotPersisted', '楼层未落盘：这一层重启后会消失，请立刻把内容复制出去') : '楼层未落盘：这一层重启后会消失，请立刻把内容复制出去', { type: 'error', duration: 10000 });
            }
        }
    } catch (_) { }
    return false;
}

// ═══ 楼层图片收养（2027-01-02）═══
//   AI 常把自绘截图落在 {项目}/_qqq/tmp（临时区：7d 宽限 / 30d 年龄 / 水压更短，还常被清理命令删）。
//   楼层一旦引用了它，那张图就是历史资产的一部分，不能随临时区一起消失——
//   否则 hover 的 mem 复制失败、file 复制出死路径（粘不出、kope-a 不出卡片）、刷新后图被 onerror 藏掉。
//   落盘前：把 ai_html / conversation 里指向 _qqq/tmp 的本地图片搬进本楼层目录（img_ref_<原名>），
//   并把引用改写到新路径。只认 _qqq/tmp（其它位置本就耐久，不复制）；改写后不再指向 tmp → 下次落盘早退。
async function _adoptFloorTmpImages(floorPayload) {
    try {
        if (!floorPayload) return;
        var fDir = String(floorPayload._fDir || '');
        if (!fDir) return;
        var html = String(floorPayload.ai_html || '');
        var conv = floorPayload.conversation || [];
        var _hasTmp = html.indexOf('_qqq/tmp/') >= 0 || html.indexOf('_qqq\\tmp\\') >= 0;
        for (var _ci = 0; !_hasTmp && _ci < conv.length; _ci++) {
            var _cc = conv[_ci] && conv[_ci].content;
            if (typeof _cc === 'string' && _cc.indexOf('_qqq/tmp/') >= 0) _hasTmp = true;
        }
        if (!_hasTmp) return;

        var b = _getBridge();
        if (!b || !b.fs || !b.fs.copyFile || typeof window.qqqFileUrl !== 'function') return;

        // 抓出所有「本地图片 file URL」（同一张可能既在 ai_html 又在正文）→ 去重
        var urlRe = /file:\/\/\/[^"'<>\n]+?\.(?:png|jpe?g|gif|webp|bmp|svg)/gi;
        var urls = [], seen = {};
        function _scan(s) {
            var m; urlRe.lastIndex = 0;
            while ((m = urlRe.exec(s))) {
                var u = m[0];
                if (seen[u]) continue;
                seen[u] = 1;
                urls.push(u);
            }
        }
        if (html) _scan(html);
        for (var i = 0; i < conv.length; i++) { if (conv[i] && typeof conv[i].content === 'string') _scan(conv[i].content); }
        if (!urls.length) return;

        var sep = fDir.indexOf('\\') >= 0 ? '\\' : '/';
        var fBase = fDir.replace(/[\\/]+$/, '');
        var map = {}, adopted = 0;
        for (var ui = 0; ui < urls.length; ui++) {
            var u = urls[ui];
            if (u.indexOf('_qqq/tmp/') < 0) continue;          // 只收养临时区
            var p = window.qqqFilePathFromUrl(u);
            if (!p) continue;
            var base = (p.replace(/\\/g, '/').split('/').pop() || 'image.png').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
            if (!base) base = 'image.png';
            var cand = fBase + sep + 'img_ref_' + base;
            var dest = '', ex = false;
            try { ex = !!(await b.fs.exists(cand)); } catch (_) { ex = false; }
            if (ex) {
                dest = cand;                                   // 已收养过（幂等重入）
            } else {
                var srcEx = false;
                try { srcEx = !!(await b.fs.exists(p)); } catch (_) { srcEx = false; }
                if (!srcEx) continue;                            // 源文件已不在 → 无从收养（保留原引用）
                try {
                    var r = await b.fs.copyFile(p, cand);
                    if (r === false || r == null) continue;
                    dest = (typeof r === 'string' && r) ? r : cand;
                } catch (_) { continue; }                          // 单张失败 → 保留原引用（不损内容）
            }
            map[u] = window.qqqFileUrl(dest);
            adopted++;
        }
        if (!adopted) return;

        function _rewrite(s) {
            for (var k in map) { if (Object.prototype.hasOwnProperty.call(map, k)) s = s.split(k).join(map[k]); }
            return s;
        }
        if (html) {
            var nh = _rewrite(html);
            if (nh !== html) floorPayload.ai_html = nh;
        }
        for (var j = 0; j < conv.length; j++) {
            var cm = conv[j];
            if (!cm || typeof cm.content !== 'string') continue;
            var nw = _rewrite(cm.content);
            if (nw !== cm.content) cm.content = nw;            // 就地改：conversation 多条引用同一对象 → 内存与落盘一致
        }
    } catch (_) { }
}

async function _saveAgentQuestData(questId, ag, floorNum, opts) {
    if (!questId || !ag) return;
    if (!floorNum) floorNum = ag._currentFloorNum;
    // ★ 完结密封守卫（2026-08-08 F10 根因）：已完结楼层禁止再次写盘
    //   （压缩后 conversation 已截短，重复保存 slice 出空 → conv=0 覆盖完整保存）
    if (floorNum > 0 && ag._floorSealed && ag._floorSealed[floorNum]) return;
    // ★ 恢复态禁重写（与 panel-clock._saveAgentFloor 同一道闸）：恢复来的 conversation 已跳过压缩层
    //   （可能为空）、houses 只剩 toolCount 没有 tools 数组 —— 重写会把磁盘楼层刷成
    //   conversation=[] + 全 house 工具数 0（计费明细整列 0 实锤）。恢复态没有任何未保存数据。
    if (ag._restoredClean && ag._stopState !== 'sending') return;


    // ═══ 1) 如果楼层号有效且有元数据 → 保存楼层 payload ═══
    if (floorNum && floorNum > 0) {
        // ★ 查询该楼层未可变元数据
        var meta = ag._floorMeta && ag._floorMeta[floorNum];
        if (!meta) {
            // 兼容层：旧楼层（本修复前创建）没有 _floorMeta
            meta = {
                floorStartIdx: ag._floorStartIdx,
                allTxtPath: ag._allTxtPath || '',
            };
        }

        // ★ 防御：floor > 1 时 _floorStartIdx 不能为 0（否则 all.json 保存整段 conversation → 重启后重复拼接）
        if (floorNum > 1 && meta.floorStartIdx <= 0) {
            console.warn('[save] _floorStartIdx=0 for floor ' + floorNum + ' — auto-healing from conversation _floor tags');
            // 从 conversation 中扫描本楼层第一条消息作为 startIdx
            for (var _hi = 0; _hi < ag.conversation.length; _hi++) {
                if (ag.conversation[_hi]._floor === floorNum) {
                    meta.floorStartIdx = _hi;
                    console.warn('[save] _floorStartIdx healed to ' + _hi + ' for floor ' + floorNum);
                    break;
                }
            }
            // 未找到（本楼层无 conversation 消息）→ 沿用 0 保底（空 floor 不损坏数据）
        }

        // ★ 统一 payload 构建（使用该楼层自己的 startIdx，非 ag._floorStartIdx 可能已变化）
        //   注：saveFloor 返回 false = 拒写（目录已不在磁盘），由下方统一上报        var floorPayload = _safeBuildFloorPayload(ag, floorNum, opts, function () {
            return {
                question: (ag._lastUserInput && ag._lastUserInput.text) || '',
                conversation: ag.conversation ? ag.conversation.slice(meta.floorStartIdx || 0) : [],
                houses: (ag._houses || []).slice(),
                costWge: ag._floorCostWge,
                listWge: ag._floorListMiss ? 0 : (ag._floorListWge || 0),
                lastUserInput: ag._lastUserInput,
                allTxtPath: meta.allTxtPath || '',
                _floorStartIdx: meta.floorStartIdx || 0,
                _fDir: meta.allTxtPath ? meta.allTxtPath.replace(/[\\/]all\.txt$/g, '').replace(/[\\/]$/, '') + '/' : '',
                createdAt: Date.now()
            };
        });

        floorPayload._serverFloorId = ag._floorId || '';

        // ★ 健全性检测（2026-09-07 q242 f148 实锤辅助）：AI 长回复存盘近零换行 = 上游文本在
        //   存储层已坏（markdown 表格/标题结构永久丢失，渲染端守卫只能保显示不放大）。
        //   每楼层只记一次 → agent-*.log，复现即实锤上游；渲染端标题/列表/引用守卫已兜底。
        try {
            var _convChk = floorPayload.conversation || [];
            for (var _ci = _convChk.length - 1; _ci >= 0; _ci--) {
                var _mChk = _convChk[_ci];
                if (_mChk && _mChk.role === 'assistant' && typeof _mChk.content === 'string' && _mChk.content.length >= 800) {
                    var _nlChk = (_mChk.content.match(/\n/g) || []).length;
                    if (_nlChk < 4 && ag._noNlLoggedFloor !== floorNum) {
                        ag._noNlLoggedFloor = floorNum;
                        if (typeof ag._writeFileLog === 'function') {
                            ag._writeFileLog('⚠ NO-NL AI CONTENT floor=' + floorNum + ' len=' + _mChk.content.length + ' nl=' + _nlChk + ' (上游丢换行嫌疑：标题/表格将退化为字面文本)');
                        }
                    }
                    break;
                }
            }
        } catch (_nlChkErr) { }

        // ★ passby 快照：冻结本楼层完工时的累计值（用于重启后显示历史 passby）
        var _passbyHouses = (ag._passbyBaseHouses || 0) + (ag._houses ? ag._houses.length : 0);
        var _passbyWge = (ag._passbyBaseWge || 0) + (ag._floorCostWge || 0);
        floorPayload.passbyHouses = _passbyHouses;
        floorPayload.passbyWge = _passbyWge;
        floorPayload.passbyTokens = (ag._passbyBaseTokens || 0) + (typeof _computeFloorTokens === 'function' ? _computeFloorTokens(ag) : 0);
        floorPayload.passbyTime = Date.now() + (ag._serverDrift || 0);
        floorPayload.passbyCity = ag._serverCity || '';

        // ═══ A4 快照持久化 ═══
        if (typeof _a4PersistSnapshots === 'function') {
            try {
                var _qList = await questStore.list();
                var _qItem = null;
                for (var qi = 0; qi < _qList.length; qi++) {
                    if (_qList[qi].id === questId) { _qItem = _qList[qi]; break; }
                }
                var _numId = _qItem ? (_qItem.numericId || 0) : 0;
                var a4Meta = await _a4PersistSnapshots(ag, _numId, floorNum);
                if (a4Meta && a4Meta.length) {
                    floorPayload.a4Snapshots = a4Meta;
                }
            } catch (_a4Err) { console.warn('[a4] persist failed:', _a4Err); }
        }

        // ★ 楼层图片收养：_qqq/tmp 是临时区（随时被清）——被楼层引用的图落盘前搬进楼层目录（详函数头）
        try { await _adoptFloorTmpImages(floorPayload); } catch (_adoptErr) { }

        var _sfOk = true;
        try { _sfOk = (await questStore.saveFloor(questId, floorNum, floorPayload)) !== false; } catch (_sfErr) { _sfOk = false; }
        if (!_sfOk && !(ag._floorSaveWarned && ag._floorSaveWarned[floorNum])) {
            // ★ 禁静默：楼层目录已不在磁盘（被移走/删除）→ 本次内容没落盘，必须告知
            if (!ag._floorSaveWarned) ag._floorSaveWarned = {};
            ag._floorSaveWarned[floorNum] = 1;
            try { if (typeof ag._writeFileLog === 'function') ag._writeFileLog('✗ floor save MISSED q=' + questId + ' f=' + floorNum + ' (floor dir gone on disk)'); } catch (_) { }
            try { if (window.__crashNet) window.__crashNet.log({ kind: 'floor-save-missed', q: questId, f: floorNum }); } catch (_) { }
            try {
                if (parent && parent.qqqideQoast) {
                    parent.qqqideQoast.show((typeof _qq === 'function' ? _qq('ai.pipeline.saveFloorMissed', '楼层保存失败：磁盘上的楼层目录已不存在（被移走或删除），本次内容未落盘') : '楼层保存失败：磁盘上的楼层目录已不存在，本次内容未落盘'), { type: 'error', duration: 8000 });
                }
            } catch (_) { }
        }

        await generateFloorTxt(ag, questId).catch(function () { });
        _appendToSearchQuest(questId, floorNum).catch(function (e) { console.error('[search_quest] inner fail for q=' + questId + ' f=' + floorNum + ':', e && e.message); });
    }

    // ═══ 2) 无论是否有楼层号，都写 quest 级元数据 ═══
    var metaPayload = {
        // ★ ctx 已迁至 ctx.json（_writeCtxJson），不再写 quest.sq3
        totalCostGe: ag.totalCostGe,
        lastApiPromptTokens: ag._lastApiPromptTokens || 0,
        lastApiTotalTokens: ag._lastApiTotalTokens || 0,
        lastApiCompletionTokens: ag._lastApiCompletionTokens || 0,
        accumulatedCompletionTokens: ag._accumulatedCompletionTokens || 0,        lastTier: ag._lastTier || null,

        floorTimings: ag._floorTimings || [],
        serverDrift: ag._serverDrift || 0,
        queue: ag._queue || [],
        rulesVersion: ag._rulesVersion || '',
        persistentCount: ag._persistentCount || 0,
        currentFloorNum: ag._currentFloorNum || 0
        // ★ passbyBase 不持久化：重启时从 all.json 重算（panel-floor.js L609-634），持久化冗余
    };
    await questStore.touch(questId);
    await questStore.save(questId, metaPayload);

    // ★ passby 基线推进已移至 _executeSend / 手动压缩 的新楼层开始处（panel-pipeline.js / panel-quest-ui.js）
}// ★ saveQuestData 不再接受 floorStartIdx 参数，默认从 agent 读 _currentFloorNum
// ★ 落盘归属铁律：必须用 agent 自己的 _questId，绝不用面板全局 questActiveId。
//   旧实现 = questActiveId + _activeAgent 两个独立真相源——后台 quest 建楼期间
//   _executeSend 会把 _activeAgent 解析成后台 agent，两者一旦分叉就是
//   _saveAgentQuestData(前台questId, 后台agent, 后台楼层号)：楼层的对话/房屋/费用全部写进另一个任务，
//   静默、无报错、重启后才发现（串台事故的写盘侧根因）。分叉本身仍会报一行日志。
async function saveQuestData(agent, floorNum) {
    var _ag = agent || _activeAgent;
    if (!_ag) return;
    var _qid = _ag._questId || questActiveId;
    if (!_qid) return;
    var fn = floorNum || _ag._currentFloorNum || null;
    if (_qid !== questActiveId) {
        try {
            if (typeof _ag._writeFileLog === 'function') {
                _ag._writeFileLog('⚠ SAVE-DESYNC q=' + _qid + ' panelActive=' + questActiveId + ' floor=' + (fn || 0));
            }
        } catch (_) { }
    }
    return _saveAgentQuestData(_qid, _ag, fn);
}
