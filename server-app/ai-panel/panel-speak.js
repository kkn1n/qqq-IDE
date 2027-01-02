// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ════════════════════════════════════════════════════════════════════════════
// panel-speak.js — 朗读（每条消息一枚按钮）
//   用户可见面只有一枚扬声器图标：语种判断 / 引擎与声音包下载 / 选音色 全在壳层做。
//   点击 = 从头读这一条（提问读提问，回复读回复）；再点 = 停。
//   分块合成 + 预取下一块：块与块之间用引擎的 speech_done 事件衔接（不靠计时器）。
// ════════════════════════════════════════════════════════════════════════════

(function () {
    'use strict';
    if (window.qqqSpeak) return;

    // ── 桥 ──
    function _br() {
        try { if (window.parent && window.parent !== window && window.parent.qqqideBridge) return window.parent.qqqideBridge; } catch (_) { }
        try { if (window.qqqideBridge) return window.qqqideBridge; } catch (_) { }
        return null;
    }
    // 朗读音量固定 = 1（不跟设置主音量）；响度靠壳层合成后的归一 + 限幅
    var SPEAK_VOLUME = 1.0;

    // ── 状态 ──
    var S = {
        el: null,        // 正在朗读的消息元素（null = 空闲）
        text: '',        // 本次朗读的全文（消息节点被换掉时按它找回同一个消息）
        rest: '',        // 还没合成完的剩余文本
        limit: 60,       // 下一块的字数上限（按实测速度调）
        token: 0,        // 每次开始/停止自增；异步回调对不上号即作废
        speed: 1,
        prefetch: null,  // { p, chunk, rest }
        waiters: {},     // seq → resolve(speech_done)
        seq: 0,
        bound: false,
        loadBtn: null,
        loadPct: 0,
        hl: null,        // 当前块的跟读高亮状态（null = 没在播）
        hlTimer: 0,
        hlSq: 0,         // 骨架游标（跨块单调 = 已读到的 DOM 骨架位置；重复句不会倒跳）
        idx: null,       // DOM 骨架索引（会话级缓存：换块不重建，流式追加/重载才重建）
        hold: false,     // 用户手动滚走 → 交给用户，不再自动回滚（滚回当前段可视区才恢复）
        pend: null,      // 未写完的回复：{ el, t0, timer } —— 写完自动读，没写完不读
    };

    // 音频事件是「整窗广播」（所有面板同收一条）→ seq 必须跨面板唯一，否则 A 面板的
    // speech_done 会结算 B 面板的等待（两面板同时朗读时互相抢声部）
    var _seqBase = (function () {
        var p = 0;
        try { var m = /[?&]panel=(\d+)/.exec(String(location.search || '')); if (m) p = +m[1] || 0; } catch (_) { }
        return p * 1000000 + Math.floor(Math.random() * 900 + 50) * 1000;
    })();

    (function _loadSpeed() {
        try {
            var v = parseFloat(localStorage.getItem('qqq.speak.rate') || '');
            if (isFinite(v) && v >= 0.5 && v <= 3) S.speed = v;
        } catch (_) { }
    })();

    // ── 文本净化 ──
    // 围栏代码块 → 可朗读文本：只动符号与空白，字母/数字一个不动（骨架与 DOM <pre> 逐字一致 → 跟读高亮不掉）
    function _codeSpeech(code) {
        var s = String(code || '').replace(/\r/g, '');
        s = s.replace(/\/{2,}|\/\*+|\*+\//g, ' ');      // 注释符（// /* */）是符号 → 去符留字
        s = s.replace(/^[ \t]*#+/gm, ' ');
        s = s.replace(/^[ \t]*--+/gm, ' ');
        s = s.replace(/\n[ \t]*/g, '\u3002');           // 换行 = 句读（引擎按句停顿）
        s = s.replace(/[;{}]/g, '\u3002');
        s = s.replace(/\u3002{2,}/g, '\u3002');
        s = s.replace(/[ \t]+/g, ' ');
        s = s.replace(/^\u3002+|\u3002+$/g, '');
        return s.trim();
    }

    // 表格 → 一行一句（单元格逗号、行间句号）：表头 + 每行都要能听清。识别口径与 md-render 一致（宽松 GFM 行）
    function _rowCells(line) {
        var s = String(line || '').trim();
        if (s.charAt(0) === '|') s = s.slice(1);
        if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
        return s.split('|');
    }
    function _isDelimRow(line) {
        var s = String(line || '').trim();
        if (!s || s.indexOf('-') < 0 || s.indexOf('|') < 0) return false;
        var cells = _rowCells(s);
        for (var i = 0; i < cells.length; i++) { if (!/^:?-+:?$/.test(cells[i].trim())) return false; }
        return true;
    }
    function _tableSpeech(md) {
        var lines = String(md || '').split('\n'), out = [], i = 0, n = lines.length;
        function rowTxt(line) {
            return _rowCells(line).map(function (c) { return c.trim(); }).filter(Boolean).join('\uff0c');
        }
        while (i < n) {
            if (lines[i].indexOf('|') >= 0 && i + 1 < n && _isDelimRow(lines[i + 1])) {
                var rows = [rowTxt(lines[i])];
                var j = i + 2;
                while (j < n && lines[j].trim() && lines[j].indexOf('|') >= 0) { rows.push(rowTxt(lines[j])); j++; }
                out.push(rows.filter(Boolean).join('\u3002') + '\u3002');
                i = j;
                continue;
            }
            out.push(lines[i]);
            i++;
        }
        return out.join('\n');
    }

    // 行内代码先摘出（与 md-render 的 _scanInlineCodes 同口径：反引号游程等长配对、不跨行）——
    // 里面的 = 不能把后面的 ==动作标== 识别搞坏（两边不同口径 → 骨架对不上 → 跟读掉高亮）
    function _takeInlineCode(src, store) {
        var out = '', i = 0, n = src.length;
        while (i < n) {
            if (src.charAt(i) !== '`') { out += src.charAt(i); i++; continue; }
            var j = i;
            while (j < n && src.charAt(j) === '`') j++;
            var len = j - i;
            if (src.indexOf('`', j) === -1) { out += src.slice(i); break; }
            var k = j, close = -1;
            while (k < n) {
                if (src.charAt(k) === '\n') break;
                if (src.charAt(k) === '`') {
                    var k2 = k;
                    while (k2 < n && src.charAt(k2) === '`') k2++;
                    if (k2 - k === len) { close = k; break; }
                    k = k2;
                } else k++;
            }
            if (close !== -1) {
                var content = src.slice(j, close);
                if (content.length > 1 && content.charAt(0) === ' ' && content.charAt(content.length - 1) === ' ' && /[^ ]/.test(content)) content = content.slice(1, -1);
                store.push(content);
                out += '\u0001I' + (store.length - 1) + '\u0001';
                i = close + len;
            } else { out += src.slice(i, j); i = j; }
        }
        return out;
    }

    function _mdToSpeech(md) {
        var t = String(md || '').replace(/\r\n?/g, '\n');
        // ① 围栏代码块先摘出来：里面的 < > * _ 不能被后面的行内规则改掉（改了就跟 DOM 对不上）
        var codes = [];
        t = t.replace(/```\w*\n?([\s\S]*?)```/g, function (_, code) { codes.push(_codeSpeech(code)); return '\n\u0001C' + (codes.length - 1) + '\u0001\n'; });
        t = t.replace(/```\w*\n?([\s\S]*)$/, function (_, code) { codes.push(_codeSpeech(code)); return '\n\u0001C' + (codes.length - 1) + '\u0001\n'; });
        // ② 表格：表头 + 每行 → 句（不再是一串挤在一起的竖线）
        t = _tableSpeech(t);
        // ③ 行内代码同样先摘出（md-render 也是这个顺序，动作标/链接/粗体不误伤代码里的字符）
        var inls = [];
        t = _takeInlineCode(t, inls);
        t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
        t = t.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
        t = t.replace(/<\/?[a-zA-Z][^>]*>/g, '');
        t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
        t = t.replace(/^\s{0,3}>\s?/gm, '');
        t = t.replace(/^\s*[-*+]\s+/gm, '');
        t = t.replace(/^\s*\d+[.)]\s+/gm, '');
        t = t.replace(/(^|[^=\w])==(?:\[(\d)\])?([^\s=](?:[^\n=]*[^\s=])?)==(?=[^=\w]|$)/g, '$1$3');
        t = t.replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, '');
        t = t.replace(/\|/g, '，');
        t = t.replace(/\*\*|__|~~/g, '');
        t = t.replace(/(^|\s)\*(\S[^*]*)\*/g, '$1$2');
        t = t.replace(/^\s*(-{3,}|\*{3,})\s*$/gm, '');
        t = t.replace(/\s+/g, ' ');
        // ④ 行内代码 / 代码块归位（放在空白折叠之后：代码自己的句读不能被压掉）
        t = t.replace(/\u0001I(\d+)\u0001/g, function (_, i) { return inls[+i] || ''; });
        t = t.replace(/\u0001C(\d+)\u0001/g, function (_, i) { return ' ' + (codes[+i] || '') + ' '; });
        return t.replace(/\s+/g, ' ').trim();
    }

    function _speechTextFromUserEl(el) {
        try {
            var clone = el.cloneNode(true);
            var junk = clone.querySelectorAll('.msg-user-copy,.msg-user-speak');
            for (var i = 0; i < junk.length; i++) junk[i].parentNode.removeChild(junk[i]);
            return (clone.textContent || '').replace(/\s+/g, ' ').trim();
        } catch (_) { return ''; }
    }

    function _speechTextFromAiEl(el) {
        var md = el && el._rawMarkdown ? String(el._rawMarkdown) : '';
        if (md) {
            var t = _mdToSpeech(md);
            if (t) return t;
        }
        try {
            var host = el._contentWrap || el;
            var clone = host.cloneNode(true);
            var junk = clone.querySelectorAll('.msg-ai-acts,.msg-ai-clock,.ai-acts-row,.ai-az-row,.ai-gen-mark,.msg-user-copy,.msg-user-speak,.msg-ai-speak,.table-view-btn,.table-roam-btn,.img-info,.img-act-bar,.block-copy-btn,.msg-flow-guide-inject,.msg-flow-guide-ack,.msg-flow-tools-done,.msg-status');
            for (var i = 0; i < junk.length; i++) junk[i].parentNode.removeChild(junk[i]);
            return (clone.textContent || '').replace(/\s+/g, ' ').trim();
        } catch (_) { return ''; }
    }

    // ── 语种提示（只当壳层 langRuns 判不出时的兵底：纯数字/标点、拉丁短句）→ 用户界面语言 ──
    function _uiLang() {
        try {
            var pw = window.parent && window.parent !== window ? window.parent : null;
            if (pw && pw.i18n && typeof pw.i18n.getLang === 'function') return String(pw.i18n.getLang() || '');
        } catch (_) { }
        try {
            var p2 = window.parent && window.parent.document;
            if (p2 && p2.documentElement && p2.documentElement.lang) return String(p2.documentElement.lang);
        } catch (_) { }
        return '';
    }

    // ── 分块：首块 ≤60 字（尽快出声）；其后每块字数按**实测合成速度**自适应 ──
    // 预取只提前一块 → 下一块的合成必须能塞进当前这块的播放时长，否则块间就是一段真静默。
    // 墙钟 wall / 音频 dur → 下一块 ≤ 本块字数 × dur/wall（过原点的线性近似偏保守）。
    var FIRST_MAX = 60, MAX_CHARS = 240, MIN_CHARS = 20;

    function _cutAt(s, limit) {
        var hi = Math.min(limit, s.length);
        var lo = Math.max(1, Math.floor(limit * 0.5));
        var i, c;
        for (i = hi; i > lo; i--) {
            c = s.charAt(i - 1);
            if ('。！？；!?;'.indexOf(c) >= 0) return i;
            if (c === '.' && (i >= s.length || /\s/.test(s.charAt(i)))) return i;
        }
        for (i = hi; i > lo; i--) {
            c = s.charAt(i - 1);
            if (c === '，' || c === ',' || c === '、' || c === ' ') return i;
        }
        return hi;
    }

    function _takeChunk(rest, limit) {
        var s = String(rest || '').replace(/^\s+/, '');
        if (!s) return null;
        if (s.length <= limit) return { chunk: s.replace(/\s+$/, ''), rest: '' };
        var cut = _cutAt(s, limit);
        return { chunk: s.slice(0, cut).replace(/\s+$/, ''), rest: s.slice(cut).replace(/^\s+/, '') };
    }

    // 合成墙钟 ≈ 进程启动（载模型）固定开销 + 每字成本（本机实测 zh: 3.5s + 73ms/字）。
    // 固定开销是正截距：按比例外推（dur/wall）会把「墙钟几乎全是启动」误判成「追不上播放」→ 永远停在
    // 30 字小块、每块都重付一次 3s 启动费。所以：追上就按「扣掉启动费」的余量外扩、并至少 ×1.5
    // （小块上 k 被高估，单靠公式只涨一两个字 → 还是原地踏步）；没追上（高语速 / 慢机器）→ 直接开满摊薄启动费。
    var SPAWN_MS = 3000;   // 实机实测：piper-zh 载模型 ≈3.0–3.4s · supertonic ≈2.0–2.2s
    function _nextLimit(chars, durMs, wallMs) {
        if (!(chars > 0) || !(durMs > 0) || !(wallMs > 0)) return MAX_CHARS;
        if (wallMs > durMs) return MAX_CHARS;          // 本块没追上（2.2× 语速 / 慢机器）→ 开大：把启动费摊到更多字上
        var k = (wallMs - SPAWN_MS) / chars;           // 每字合成成本（扣掉固定启动）
        var fit = k > 0 ? Math.floor((durMs * 0.9 - SPAWN_MS) / k) : MAX_CHARS;
        return Math.max(MIN_CHARS, Math.min(MAX_CHARS, Math.max(chars, fit, Math.round(chars * 1.5))));
    }

    // ── 跟读高亮（CSS Custom Highlight API） ────────────────────────────────
    // 朗读文本（markdown 净化后）与渲染 DOM 不是同一个字符串：用「字母/数字骨架」对齐——
    // 标点、空白、**强调**、表格竖线、==动作标== 全不参与比较。高亮走 Highlight 注册表：
    // 不改 DOM、不触发布局，停读即删。块内进度 = 实测音频位置（speech_progress，没有就用本地钟）
    // → 逐语种段（parts，实测毫秒）→ 字权重插值。
    var HL_SENT = 'qqq-sp-sent', HL_READ = 'qqq-sp-read', HL_SEG = 80;
    var _RE_LN = /[\p{L}\p{N}]/u;
    var _userScrollTs = 0;
    try {
        window.addEventListener('wheel', function () { _userScrollTs = Date.now(); }, { passive: true });
        window.addEventListener('touchstart', function () { _userScrollTs = Date.now(); }, { passive: true });
        window.addEventListener('keydown', function (e) {
            var k = e && e.key;
            if (k === 'PageUp' || k === 'PageDown' || k === 'ArrowUp' || k === 'ArrowDown' || k === 'Home' || k === 'End' || k === ' ') _userScrollTs = Date.now();
        }, true);
    } catch (_) { }

    function _hlSupported() {
        try { return !!(window.CSS && CSS.highlights && typeof Highlight === 'function' && typeof Range === 'function'); }
        catch (_) { return false; }
    }

    function _keyChar(ch, cp) {
        if (cp < 128) {
            if ((cp >= 48 && cp <= 57) || (cp >= 97 && cp <= 122)) return ch;
            if (cp >= 65 && cp <= 90) return ch.toLowerCase();
            return '';
        }
        if (!_RE_LN.test(ch)) return '';
        var lc = ch.toLowerCase();
        return lc.length === 1 ? lc : ch;
    }

    function _skel(text) {
        var s = String(text || ''), out = '';
        for (var i = 0; i < s.length;) {
            var cp = s.codePointAt(i);
            var w = cp > 0xFFFF ? 2 : 1;
            var ch = w === 2 ? s.substr(i, 2) : s.charAt(i);
            var k = _keyChar(ch, cp);
            if (k) out += k;
            i += w;
        }
        return out;
    }

    // 跳过 DOM 里的 UI 壳：按钮文字（View/Roam/mem…）、图片信息、引导块、公式成品（代码块要被朗读 → 进骨架）
    var _HL_SKIP = /img-act|table-view-btn|table-roam-btn|img-info|block-copy-btn|msg-flow-guide|msg-flow-tools-done|msg-flow-compress|msg-flow-house-sep|msg-flow-icon|msg-status|msg-tier-indicator|msg-ai-|msg-user-|ai-acts|ai-az|ai-gen-mark|katex|qqi\b/;
    var _HL_SKIP_TAG = { SCRIPT: 1, STYLE: 1, SVG: 1, IMG: 1, BR: 1, CANVAS: 1, TEXTAREA: 1, INPUT: 1 };

    function _domIndex(root) {
        var key = '', nodes = [], offs = [], lens = [];
        function walk(n) {
            if (n.nodeType === 3) {
                var t = n.nodeValue || '';
                for (var i = 0; i < t.length;) {
                    var cp = t.codePointAt(i);
                    var w = cp > 0xFFFF ? 2 : 1;
                    var ch = w === 2 ? t.substr(i, 2) : t.charAt(i);
                    var k = _keyChar(ch, cp);
                    if (k) { key += k; nodes.push(n); offs.push(i); lens.push(w); }
                    i += w;
                }
                return;
            }
            if (n.nodeType !== 1) return;
            if (_HL_SKIP_TAG[n.tagName]) return;
            var cls = n.getAttribute ? (n.getAttribute('class') || '') : '';
            if (cls && _HL_SKIP.test(cls)) return;
            for (var c = n.firstChild; c; c = c.nextSibling) walk(c);
        }
        walk(root);
        return { key: key, nodes: nodes, offs: offs, lens: lens };
    }

    // 切跟读段：句末标点断句；超长句再按分句/逗号/空格切到 ≤ HL_SEG，保证高亮能跟上
    function _segs(text) {
        var out = [], n = text.length, s = 0;
        function push(a, b) {
            while (b - a > HL_SEG) {
                var cut = -1;
                for (var k = a + HL_SEG; k > a + 20; k--) {
                    var ch = text.charAt(k - 1);
                    if (ch === ' ' || ch === '，' || ch === ',' || ch === '、' || ch === '：' || ch === ':' || ch === '；' || ch === ';') { cut = k; break; }
                }
                if (cut < 0) cut = a + HL_SEG;
                out.push({ s: a, e: cut });
                a = cut;
            }
            if (b > a) out.push({ s: a, e: b });
        }
        for (var i = 0; i < n; i++) {
            var c = text.charAt(i), end = -1;
            if ('。！？!?；;'.indexOf(c) >= 0) end = i + 1;
            else if (c === '.' && (i + 1 >= n || /\s/.test(text.charAt(i + 1)))) end = i + 1;
            if (end > 0) {
                while (end < n && '”’」』）)】"\' '.indexOf(text.charAt(end)) >= 0) end++;
                push(s, end);
                s = end;
            }
        }
        if (s < n) push(s, n);
        return out;
    }

    // 字权重（≈朗读时长）：拉丁按音节（8 个字母 1 个音节的词按字数会偏得离谱）· 数字按位 · CJK 每字 1 · 标点代表停顿
    function _weights(text) {
        var n = text.length, w = new Float64Array(n), i = 0;
        while (i < n) {
            var c = text.charCodeAt(i);
            if (c < 128 && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122))) {
                var j = i, syll = 0, inV = false;
                while (j < n) {
                    var cc = text.charCodeAt(j);
                    var lo = cc >= 65 && cc <= 90 ? cc + 32 : cc;
                    if (lo >= 97 && lo <= 122) {
                        var v = (lo === 97 || lo === 101 || lo === 105 || lo === 111 || lo === 117 || lo === 121);
                        if (v && !inV) syll++;
                        inV = v;
                        j++;
                    } else if (cc === 39 || cc === 45) { j++; }
                    else break;
                }
                if (!syll) syll = 1;
                var per = syll / (j - i);
                for (var k = i; k < j; k++) w[k] = per;
                i = j;
                continue;
            }
            if (c >= 48 && c <= 57) { w[i] = 1.4; i++; continue; }
            if (c === 32 || c === 9 || c === 10 || c === 13) { i++; continue; }
            var ch = text.charAt(i);
            if (c < 128) {
                if ('!?;.'.indexOf(ch) >= 0) w[i] = 1.6;
                else if (',:'.indexOf(ch) >= 0) w[i] = 0.9;
                else w[i] = 0.15;
                i++; continue;
            }
            if ('。！？；'.indexOf(ch) >= 0) { w[i] = 2.0; i++; continue; }
            if ('，、：'.indexOf(ch) >= 0) { w[i] = 0.9; i++; continue; }
            if (!_RE_LN.test(ch)) { w[i] = 0.15; i++; continue; }
            w[i] = 1; i++;
        }
        return w;
    }

    // 块时间轴：t[k] = 第 k 个字开口的时刻（ms）。逐语种段给实测毫秒，段内按权重分摊，段间插 gap
    function _timeline(chunk, res) {
        var n = chunk.length;
        var dur = Math.max(0, Number(res && res.durMs) || 0);
        if (!n || !dur) return null;
        var parts = (res && res.parts && res.parts.length) ? res.parts : null;
        var gap = Number(res && res.gapMs) || 0;
        var total = 0;
        if (parts) for (var pi = 0; pi < parts.length; pi++) total += Math.max(0, parts[pi].chars | 0);
        if (!parts || total !== n) { parts = [{ chars: n, ms: dur }]; gap = 0; }
        var t = new Float64Array(n + 1);
        var cur = 0, T = 0;
        for (var p = 0; p < parts.length; p++) {
            var c0 = cur;
            var c1 = p === parts.length - 1 ? n : Math.min(n, c0 + Math.max(0, parts[p].chars | 0));
            var ms = Math.max(0, Number(parts[p].ms) || 0);
            // t[k] = 第 k 个字开口的时刻；t[c0]（段界）= 上一段说完的那一刻，gap 算进下一段首字
            if (p === 0) t[0] = 0;
            if (c1 > c0) {
                var w = _weights(chunk.slice(c0, c1));
                var sum = 0;
                for (var i = 0; i < w.length; i++) sum += w[i];
                if (sum > 0) {
                    var acc = 0;
                    for (var i2 = 0; i2 < w.length; i2++) { acc += w[i2]; t[c0 + i2 + 1] = T + ms * (acc / sum); }
                } else {
                    for (var i3 = c0 + 1; i3 <= c1; i3++) t[i3] = T + ms * ((i3 - c0) / (c1 - c0));
                }
                T = t[c1] + gap;
            } else {
                T = T + ms + gap;
            }
            cur = c1;
        }
        var end = t[n];
        if (end > 0) {
            var f = dur / end;
            if (Math.abs(f - 1) > 0.002) for (var k = 0; k <= n; k++) t[k] *= f;
        }
        return { t: t, dur: dur };
    }

    // 时刻 → 字偏移（浮点）
    function _offAt(t, ms) {
        var n = t.length - 1;
        if (n <= 0) return 0;
        if (ms <= t[0]) return 0;
        if (ms >= t[n]) return n;
        var lo = 0, hi = n;
        while (lo + 1 < hi) {
            var mid = (lo + hi) >> 1;
            if (t[mid] <= ms) lo = mid; else hi = mid;
        }
        var span = t[hi] - t[lo];
        var f = span > 0 ? (ms - t[lo]) / span : 0;
        return lo + (f > 1 ? 1 : f);
    }

    // Highlight / Range 全部复用：改进度只动边界，不新建对象（朗读全程零高频分配）
    var _hlSent = null, _hlRead = null, _rgSent = null, _rgRead = null, _rgProbe = null;
    function _hlObjs() {
        if (_hlSent) return;
        _hlSent = new Highlight(); _hlRead = new Highlight();
        _rgSent = document.createRange(); _rgRead = document.createRange(); _rgProbe = document.createRange();
    }
    function _setB(r, idx, a, b) {
        var len = idx.nodes.length;
        if (b > len) b = len;
        if (a < 0) a = 0;
        if (!(b > a)) return false;
        r.setStart(idx.nodes[a], idx.offs[a]);
        r.setEnd(idx.nodes[b - 1], idx.offs[b - 1] + idx.lens[b - 1]);
        return true;
    }
    function _setHL(cl, name, hl, rg, idx, a, b) {
        if (!_setB(rg, idx, a, b)) { cl.delete(name); return; }
        hl.clear(); hl.add(rg); cl.set(name, hl);
    }

    function _hlBegin(chunk, res, seq) {
        _hlEnd();
        if (!_hlSupported() || !S.el) return;
        var tl = _timeline(chunk, res);
        if (!tl) return;
        S.hl = { chunk: chunk, seq: seq, tl: tl, t0: Date.now(), segs: _segs(chunk), si: -1, sq: S.hlSq, idx: S.idx, loc: null, painted: '', rbAt: 0 };
        S.hlTimer = setInterval(_hlTick, 120);
    }

    function _hlEnd() {
        if (S.hlTimer) { clearInterval(S.hlTimer); S.hlTimer = 0; }
        S.hl = null;
        if (_hlSupported()) {
            try { CSS.highlights.delete(HL_SENT); CSS.highlights.delete(HL_READ); } catch (_) { }
        }
    }

    // 段→DOM：骨架游标跨块单调（sq = 已读到的 DOM 位置）→ 重复句不倒跳回上一处；
    // 索引用会话级缓存（换块不重建）；对不上才重建一次（流式追加 / 清卡重载）
    function _hlLocate(h, si, rebuilt, quiet) {
        h.loc = null;
        var seg = h.segs[si];
        if (!seg) return;
        var key = _skel(h.chunk.slice(seg.s, seg.e));
        if (!key) return;
        var root = S.el && (S.el._contentWrap || S.el);
        if (!root) return;
        if (!h.idx) h.idx = S.idx || _domIndex(root);
        var idx = h.idx;
        var at = idx.key.indexOf(key, h.sq);
        var len = key.length;
        if (at < 0 && len > 12) {
            var p = key.slice(0, 12);
            at = idx.key.indexOf(p, h.sq);
            len = p.length;
        }
        if (at < 0) {
            if (!rebuilt) {
                var oldLen = idx.key.length;
                h.idx = _domIndex(root);
                S.idx = h.idx;
                if (h.idx.key.length < oldLen) h.sq = Math.max(0, h.sq - (oldLen - h.idx.key.length));
                _hlLocate(h, si, true);
            }
            return;   // 这段确实不在 DOM（如公式）→ 不高亮，不猜、不错位
        }
        S.idx = idx;
        h.loc = { i0: at, n: len };
        h.sq = at + len;
        S.hlSq = h.sq;
        if (!quiet) _hlFollow(idx, at, len);
    }

    // 块讲完时把骨架游标推到块尾：即使这一块没跑到对应的 tick（极短块/提前结束），
    // 下一块也不会从旧游标搜到前面去（重复句倒跳）
    function _hlAdvance(h) {
        if (!h || !h.segs || !h.segs.length) return;
        if (h.si >= h.segs.length - 1) return;
        _hlLocate(h, h.segs.length - 1, false, true);
    }

    // 当前段滚出可视区 → 平滑跟随。只滚 #messages 自己（scrollIntoView 会牵动祖先滚动）；
    // 用户刚滚过 → 交给用户（S.hold），滚回当前段可视区才自动恢复跟随
    function _hlFollow(idx, a, n) {
        try {
            var box = document.getElementById('messages');
            if (!box) return;
            _hlObjs();
            if (!_setB(_rgProbe, idx, a, a + Math.min(n, 24))) return;
            var rr = _rgProbe.getBoundingClientRect();
            if (!rr || (rr.width === 0 && rr.height === 0)) return;   // 消息在隐藏卡片里 → 不滚
            var br = box.getBoundingClientRect();
            if (rr.top >= br.top + 4 && rr.bottom <= br.bottom - 8) { S.hold = false; return; }
            if (Date.now() - _userScrollTs < 3000) { S.hold = true; return; }
            if (S.hold) return;
            var target = box.scrollTop + (rr.top - br.top) - (br.height - rr.height) / 2;
            var max = Math.max(0, (box.scrollHeight || 0) - (box.clientHeight || 0));
            if (target < 0) target = 0; else if (target > max) target = max;
            if (Math.abs(target - box.scrollTop) < 2) return;
            if (typeof box.scrollTo === 'function') box.scrollTo({ top: target, behavior: 'smooth' });
            else box.scrollTop = target;
        } catch (_) { }
    }

    function _hlPaint(h, kpos) {
        if (!h.loc) return;
        var n = h.loc.n, a = h.loc.i0;
        if (kpos < 0) kpos = 0; else if (kpos > n) kpos = n;
        var tag = h.si + ':' + kpos;
        if (h.painted === tag) return;
        h.painted = tag;
        var cl = window.CSS && CSS.highlights;
        if (!cl || typeof Highlight !== 'function' || !h.idx) return;
        try {
            _hlObjs();
            _setHL(cl, HL_READ, _hlRead, _rgRead, h.idx, a, a + kpos);
            _setHL(cl, HL_SENT, _hlSent, _rgSent, h.idx, a + kpos, a + n);
        } catch (_) { }
    }

    // 消息节点被换掉（清卡重载 / 切回重建 / LRU 驱逐）→ 按朗读全文找回同一个消息，接着高亮
    function _hlRebind(h) {
        var want = S.text;
        if (!want) return false;
        var els;
        try { els = document.querySelectorAll('.msg'); } catch (_) { return false; }
        for (var i = 0; i < els.length; i++) {
            var c = els[i];
            if (c === S.el) continue;
            var tx;
            try { tx = c.classList.contains('msg-user') ? _speechTextFromUserEl(c) : _speechTextFromAiEl(c); } catch (_) { continue; }
            if (tx !== want) continue;
            S.el = c; S.idx = null;
            _markOn(c, true);
            return true;
        }
        return false;
    }

    function _hlTick() {
        var h = S.hl;
        if (!h) return;
        if (!S.el || S.el.isConnected === false) {
            if (Date.now() - (h.rbAt || 0) >= 1000) {      // 每秒最多找一次
                h.rbAt = Date.now();
                if (_hlRebind(h)) { h.si = -1; h.loc = null; h.painted = ''; }
            }
            if (!S.el || S.el.isConnected === false) return;   // 节点不在 DOM → 不高亮，朗读照常
        }
        var ms = Date.now() - h.t0;
        if (ms < 0) ms = 0;
        if (ms > h.tl.dur) ms = h.tl.dur;
        var off = _offAt(h.tl.t, ms);
        var segs = h.segs, si = segs.length - 1;
        for (var i = 0; i < segs.length; i++) { if (off < segs[i].e) { si = i; break; } }
        if (si !== h.si) {
            h.si = si;
            h.painted = '';
            _hlLocate(h, si);
        }
        if (!h.loc) return;
        var seg = segs[si];
        var frac = seg.e > seg.s ? (off - seg.s) / (seg.e - seg.s) : 1;
        if (frac < 0) frac = 0; else if (frac > 1) frac = 1;
        _hlPaint(h, Math.round(frac * h.loc.n));
    }

    // ── 按钮 ──
    function _titleText() {
        return typeof _i === 'function' ? _i('qqq.say.read', '朗读') : '朗读';
    }

    function _mkBtn(cls) {
        var btn = document.createElement('span');
        btn.className = cls;
        btn.innerHTML = '<span class="qqi qqi-act-speak"></span>';
        btn.title = _titleText();
        btn.setAttribute('data-i18n-title', 'qqq.say.read');
        btn.onclick = function (e) { e.stopPropagation(); _onClick(btn); };
        return btn;
    }

    function _btnOf(el) { return el && el.querySelector ? el.querySelector('.msg-user-speak,.msg-ai-speak') : null; }

    function _markOn(el, on) {
        var b = _btnOf(el);
        if (!b) return;
        b.classList.toggle('sp-on', !!on);
        var q = b.firstChild;
        if (q && q.classList) {
            q.classList.toggle('qqi-act-speak', !on);
            q.classList.toggle('qqi-act-speak-on', !!on);
        }
        if (!on) { b.classList.remove('sp-load'); b.title = _titleText(); b.style.removeProperty('--sp-p'); }
    }

    function _markLoad(btn, on) {
        if (!btn) return;
        btn.classList.toggle('sp-load', !!on);
        if (!on) { btn.title = _titleText(); btn.style.removeProperty('--sp-p'); }
    }

    // ── 语速条（只在朗读进行中露出） ──
    var _bar = null;
    function _barEl() {
        if (_bar) return _bar;
        _bar = document.createElement('div');
        _bar.id = 'speak-bar';
        _bar.innerHTML =
            '<button type="button" data-k="down" title="-">\u2212</button>' +
            '<span class="sp-rate" data-k="rate"></span>' +
            '<button type="button" data-k="up" title="+">+</button>' +
            '<button type="button" data-k="stop" title="\u505c\u6b62">\u25a0</button>' +
            '<span class="sp-msg"></span>';
        _bar.addEventListener('click', function (e) {
            var t = e.target && e.target.closest ? e.target.closest('[data-k]') : null;
            if (!t) return;
            var k = t.getAttribute('data-k');
            if (k === 'down') _setSpeed(S.speed - 0.1);
            else if (k === 'up') _setSpeed(S.speed + 0.1);
            else if (k === 'rate') _setSpeed(1);
            else if (k === 'stop') _stop();
        });
        document.body.appendChild(_bar);
        return _bar;
    }

    function _setSpeed(v) {
        v = Math.round(Math.max(0.5, Math.min(3, v)) * 10) / 10;
        if (v === S.speed) return;
        S.speed = v;
        S.prefetch = null;   // 下一块起用新语速（已合成好的那一块照常播完）
        try { localStorage.setItem('qqq.speak.rate', String(v)); } catch (_) { }
        var r = _bar && _bar.querySelector('.sp-rate');
        if (r) r.textContent = v.toFixed(1) + '\u00d7';
    }

    function _barShow(on) {
        var b = _barEl();
        b.classList.toggle('show', !!on);
        if (on) {
            var r = b.querySelector('.sp-rate');
            if (r) r.textContent = S.speed.toFixed(1) + '\u00d7';
            var m = b.querySelector('.sp-msg');
            if (m) { m.textContent = ''; m.classList.remove('err'); }
            _barTimer && clearTimeout(_barTimer);
        }
    }

    var _barTimer = null;
    function _notice(msg, isErr) {
        var b = _barEl();
        b.classList.add('show');
        var m = b.querySelector('.sp-msg');
        if (m) { m.textContent = msg || ''; m.classList.toggle('err', !!isErr); }
        _barTimer && clearTimeout(_barTimer);
        _barTimer = setTimeout(function () {
            if (!S.el) b.classList.remove('show');
            if (m) m.textContent = '';
        }, 5000);
    }

    // ── 与壳层通信 ──
    function _bind() {
        if (S.bound) return;
        var br = _br();
        if (!br) return;
        S.bound = true;
        try {
            if (br.audio && br.audio.onEvent) {
                br.audio.onEvent(function (evt) {
                    if (!evt) return;
                    if (evt.event === 'speech_done') {
                        var r = S.waiters[evt.seq];
                        if (r) { delete S.waiters[evt.seq]; try { r({ ok: true }); } catch (_) { } }
                    } else if (evt.event === 'speech_error') {
                        var f = S.waiters[evt.seq];
                        if (f) { delete S.waiters[evt.seq]; try { f({ ok: false, error: evt.error || 'audio_error' }); } catch (_) { } }
                    } else if (evt.event === 'speech_progress') {
                        var hh = S.hl;
                        if (hh && evt.seq === hh.seq && typeof evt.ms === 'number') {
                            var drift = (Date.now() - hh.t0) - evt.ms;
                            if (drift > 300 || drift < -300) hh.t0 = Date.now() - evt.ms;
                        }
                    }
                });
            }
        } catch (_) { }
        try {
            if (br.tts && br.tts.onEvent) {
                br.tts.onEvent(function (evt) {
                    if (!evt || evt.type !== 'progress') return;
                    if (evt.bg) return;   // 后台静默升级不占按钮与条子
                    S.loadPct = evt.total ? Math.min(100, Math.round(evt.got / evt.total * 100)) : 0;
                    if (S.loadBtn) {
                        S.loadBtn.style.setProperty('--sp-p', S.loadPct + '%');
                        S.loadBtn.title = '\u6b63\u5728\u51c6\u5907\u8bed\u97f3 ' + S.loadPct + '%';
                    }
                    if (evt.phase === 'voice') _notice('\u6b63\u5728\u51c6\u5907\u8bed\u97f3 ' + S.loadPct + '%', false);
                });
            }
        } catch (_) { }
    }

    async function _synthChunk(text, btn) {
        var br = _br();
        if (!br || !br.tts) return { ok: false, code: 'no_bridge' };
        var hint = _uiLang();
        var res = await br.tts.synth({ text: text, lang: hint, speed: S.speed });
        if (res && res.ok) return res;
        if (res && (res.code === 'need_voice' || res.code === 'need_engine')) {
            S.loadBtn = btn;
            if (btn) btn.classList.add('sp-load');
            try {
                // 按整段文字备包（中英混排 → 两个声音包都备）
                var prep = await br.tts.prepare({ text: text, lang: hint });
                if (!prep || !prep.ok) {
                    if (prep && prep.code === 'unsupported_lang') return { ok: false, code: 'unsupported_lang', lang: prep.lang };
                    return { ok: false, code: 'prepare_failed', detail: prep && prep.error };
                }
                var r2 = await br.tts.synth({ text: text, lang: hint, speed: S.speed });
                if (r2 && r2.ok) r2._dl = true;   // 含下载的墙钟不代表合成速度，不据此调速
                return r2;
            } finally {
                if (btn) btn.classList.remove('sp-load');
                S.loadBtn = null;
            }
        }
        return res || { ok: false, code: 'unknown' };
    }

    var _ERR_TEXT = {
        unsupported_lang: '\u6682\u65f6\u4e0d\u652f\u6301\u8fd9\u79cd\u8bed\u8a00',
        prepare_failed: '\u8bed\u97f3\u8d44\u6e90\u4e0b\u8f7d\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5',
        synth_failed: '\u8bed\u97f3\u5408\u6210\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u518d\u8bd5',
        no_bridge: '\u5f53\u524d\u73af\u5883\u4e0d\u652f\u6301\u6717\u8bfb',
    };

    // 合成一块 + 记墙钟（合成速度是分块大小的依据）
    function _timedSynth(chunk, btn) {
        var t0 = Date.now();
        return Promise.resolve()
            .then(function () { return _synthChunk(chunk, btn); })
            .then(function (r) {
                // 合成缓存命中（同文同速再点）→ 壳层带回上次实测墙钟：分块节奏与首次逐字一致 → 整段全命中
                var w = (r && r.cached && r.wallMs > 0) ? r.wallMs : Date.now() - t0;
                return { res: r, wall: w };
            },
                function (e) { return { res: { ok: false, code: 'exception', error: String((e && e.message) || e) }, wall: Date.now() - t0 }; });
    }

    // ── 主流程 ──
    async function _run(tok) {
        while (tok === S.token) {
            var chunk, rest, out;
            if (S.prefetch) {
                var pf = S.prefetch;
                S.prefetch = null;
                chunk = pf.chunk;
                rest = pf.rest;
                out = await pf.p;
            } else {
                var tk = _takeChunk(S.rest, S.limit);
                if (!tk) break;
                chunk = tk.chunk;
                rest = tk.rest;
                out = await _timedSynth(chunk, _btnOf(S.el));
            }
            if (tok !== S.token) return;
            var res = out && out.res;
            if (!res || !res.ok) {
                _fail(_ERR_TEXT[res && res.code] || ('\u6717\u8bfb\u5931\u8d25\uff1a' + ((res && (res.error || res.code)) || 'unknown')));
                return;
            }
            S.rest = rest || '';
            if (S.rest && !res._dl) S.limit = _nextLimit(chunk.length, res.durMs, out.wall);
            if (S.rest) {
                var nx = _takeChunk(S.rest, S.limit);
                if (nx && nx.chunk) {
                    S.prefetch = { chunk: nx.chunk, rest: nx.rest, p: _timedSynth(nx.chunk, _btnOf(S.el)) };
                    try { S.prefetch.p.catch(function () { }); } catch (_) { }
                }
            }
            var seq = _seqBase + (++S.seq);
            _hlBegin(chunk, res, seq);
            // ★ seq / durMs 按值锁进闭包：_run 是 while 循环、var 是函数级作用域 ——
            //   老块（短 dur）的 6s 保底超时回调会读到新块的 seq，把新块当自己超时 → 「没有声音输出」杀人
            var wait = new Promise(function (resolve) {
                var mySeq = seq, myDur = res.durMs || 0;
                S.waiters[mySeq] = resolve;
                setTimeout(function () {
                    var r = S.waiters[mySeq];
                    if (r) { delete S.waiters[mySeq]; try { r({ ok: false, error: 'no_audio' }); } catch (_) { } }
                }, myDur + 6000);
            });
            var inv;
            try {
                inv = await _br().audio.invoke('speak', { path: res.wav, volume: SPEAK_VOLUME, seq: seq });
            } catch (e) {
                delete S.waiters[seq];
                _fail('\u64ad\u653e\u5931\u8d25\uff1a' + String((e && e.message) || e));
                return;
            }
            if (inv && (inv.ok === false || inv.error)) {   // 桥的失败回包是 {error}（没有 ok 字段）
                delete S.waiters[seq];
                _fail('\u64ad\u653e\u5931\u8d25\uff1a' + String(inv.error || 'unknown'));
                return;
            }
            var end = await wait;
            if (tok !== S.token) return;
            _hlAdvance(S.hl);
            _hlEnd();
            if (end && end.ok === false) {
                if (end.error === 'stopped') { _fail('\u6717\u8bfb\u5df2\u88ab\u4e2d\u65ad\uff08\u97f3\u9891\u88ab\u505c\u6389\u6216\u53e6\u4e00\u5904\u5f00\u59cb\u6717\u8bfb\uff09', true); return; }
                _fail(end.error === 'no_audio'
                    ? '\u6717\u8bfb\u8d85\u65f6\uff1a\u6ca1\u6709\u6536\u5230\u64ad\u653e\u5b8c\u6210\u4fe1\u53f7'
                    : ('\u64ad\u653e\u5931\u8d25\uff1a' + end.error));
                return;
            }
        }
        if (tok === S.token) _finish();
    }

    // 收摊清场：高亮 + 会话级缓存（骨架索引/游标/全文）全放掉
    function _drop() {
        _hlEnd();
        var el = S.el;
        S.token++;
        S.el = null;
        S.text = '';
        S.rest = '';
        S.prefetch = null;
        S.waiters = {};
        S.idx = null;
        S.hlSq = 0;
        S.hold = false;
        return el;
    }

    function _start(el, text) {
        _bind();
        text = String(text || '');
        if (!text.trim()) return;
        _drop();
        S.el = el;
        S.text = text;
        S.rest = text;
        S.limit = FIRST_MAX;
        _markOn(el, true);
        _barShow(true);
        _run(S.token);
    }

    function _finish() {
        var el = _drop();
        if (el) _markOn(el, false);
        _barShow(false);
    }

    // 失败终态：按钮复位 + 条子上留话（静默失败 = 事故，必须上屏）；quiet = 非错误态（中断）
    function _fail(msg, quiet) {
        var el = _drop();
        if (el) _markOn(el, false);
        _notice(msg, !quiet);
    }

    function _stop() {
        if (S.pend) { _unpend(); _barShow(false); return; }
        if (!S.el) { _hlEnd(); _barShow(false); return; }
        var el = _drop();
        _markOn(el, false);
        _barShow(false);
        try { var br = _br(); if (br && br.audio) br.audio.invoke('speak_stop', {}); } catch (_) { }
    }

    // ── 未写完的回复不能读：点朗读 = 排队，写完自动读终稿（再点取消；没写完如实告知） ──
    var PEND_POLL_MS = 500, PEND_MAX_MS = 30 * 60 * 1000;

    function _building(el) {
        try { return !!(el && el.classList && el.classList.contains('card-building')); } catch (_) { return false; }
    }

    function _markWait(el, on) {
        var b = _btnOf(el);
        if (!b) return;
        b.classList.toggle('sp-wait', !!on);
        b.title = on ? '回复写完后自动朗读（再点取消）' : _titleText();
    }

    function _unpend() {
        var p = S.pend;
        if (!p) return null;
        S.pend = null;
        if (p.timer) { try { clearInterval(p.timer); } catch (_) { } }
        _markWait(p.el, false);
        return p;
    }

    function _pend(el) {
        _unpend();
        if (S.el) {                                  // 先真的停掉正在播的那一条（光清 UI 会让声音继续响）
            var prev = _drop();
            if (prev) _markOn(prev, false);
            try { var br = _br(); if (br && br.audio) br.audio.invoke('speak_stop', {}); } catch (_) { }
        }
        S.pend = { el: el, t0: Date.now(), timer: setInterval(_pendTick, PEND_POLL_MS) };
        _markWait(el, true);
        _notice('回复写完后自动朗读', false);
    }

    function _pendTick() {
        var p = S.pend;
        if (!p) return;
        if (Date.now() - p.t0 > PEND_MAX_MS) { _unpend(); _notice('回复长时间没写完，已取消朗读', true); return; }
        if (!p.el) { _unpend(); return; }
        if (_building(p.el)) return;          // 还在写
        _resolvePend();
    }

    function _resolvePend() {
        var p = _unpend();
        if (!p) return;
        var el = p.el, text = '';
        try { if (el && el._rawMarkdown) text = _mdToSpeech(el._rawMarkdown); } catch (_) { }
        if (text) { _start(el, text); return; }
        _notice('这条回复没写完，不朗读', true);   // 静默失败 = 事故：必须上屏
    }

    function _onClick(btn) {
        var el = btn.closest ? btn.closest('.msg') : null;
        if (!el) return;
        if (S.el === el) { _stop(); return; }
        if (S.pend && S.pend.el === el) { _unpend(); _barShow(false); return; }   // 再点 = 取消排队
        if (S.pend) _unpend();
        if (_building(el)) { _pend(el); return; }   // 还在写 → 排队，写完自动读
        var text = el.classList.contains('msg-user') ? _speechTextFromUserEl(el) : _speechTextFromAiEl(el);
        if (!text) return;
        _start(el, text);
    }

    // ── 对外挂载点（panel-render.js 调用） ──
    window._addSpeakBtnToUserMsg = function (el) {
        try {
            if (el.querySelector(':scope > .msg-user-speak')) return;
            var btn = _mkBtn('msg-user-speak');
            var copy = el.querySelector(':scope > .msg-user-copy');
            if (copy && copy.parentNode) copy.parentNode.insertBefore(btn, copy.nextSibling);
            else if (el.firstChild) el.insertBefore(btn, el.firstChild);
            else el.appendChild(btn);
        } catch (_) { }
    };

    window._mkAiSpeakBtn = function (el) {
        var btn = _mkBtn('msg-ai-speak');
        return btn;
    };

    window.qqqSpeak = {
        toggle: function (el) { var b = _btnOf(el); if (b) _onClick(b); },
        stop: _stop,
        speed: function (v) { if (v === undefined) return S.speed; _setSpeed(v); },
        _onFloorDone: function (a, b) {                 // panel-pipeline onDone：终稿已落盘 → 写完了就开读
            var p = S.pend;
            if (!p) return;
            if (p.el !== a && p.el !== b) return;
            if (!(p.el && p.el._rawMarkdown)) {
                _markWait(p.el, false);
                if (a && a._rawMarkdown) p.el = a; else if (b && b._rawMarkdown) p.el = b;
            }
            _resolvePend();
        },
        _building: _building,
        _codeSpeech: _codeSpeech,
        _tableSpeech: _tableSpeech,
        _takeChunk: _takeChunk,
        _nextLimit: _nextLimit,
        _uiLang: _uiLang,
        _mdToSpeech: _mdToSpeech,
        _segs: _segs,
        _skel: _skel,
        _domIndex: _domIndex,
        _timeline: _timeline,
        _offAt: _offAt,
        _weights: _weights,
        _hlSupported: _hlSupported,
        _hlState: function () { return { hold: S.hold, sq: S.hlSq, si: S.hl ? S.hl.si : -1, idxLen: S.idx ? S.idx.key.length : -1, el: S.el }; },
    };
})();
