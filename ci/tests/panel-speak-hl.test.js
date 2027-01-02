// ci/tests/panel-speak-hl.test.js — 朗读跟读高亮（panel-speak.js）
// 语义锚：
//   ① _segs：句末标点断句；超长句按分句/空格再切，≤ 80 字；段连续覆盖全文
//   ② _timeline / _offAt：逐语种段给实测毫秒（段间 gap），段内按字权重分摊；时间→字偏移单调
//   ③ _domIndex：按「字母/数字骨架」索引渲染 DOM，跳过按钮/图片信息/围栏代码/公式（与朗读文本同源）
//   ④ 端到端：点朗读 → 定时器把当前段贴到 CSS.highlights（不改 DOM）；speech_progress 校准；
//      speech_done 后高亮清空
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const SRC = fs.readFileSync(path.join(ROOT, 'server-app', 'ai-panel', 'panel-speak.js'), 'utf8');
const MD = fs.readFileSync(path.join(ROOT, 'server-app', 'core', 'md-render.js'), 'utf8');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function load(bridge, withHl) {
    const dom = new JSDOM('<!doctype html><html><body><div id="messages"></div></body></html>', { url: 'https://qqq.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    win.qqqideBridge = bridge;
    if (withHl) {
        // 与真实 Highlight 同口径（setlike：add/clear/delete/size）——产品代码复用同一实例改边界
        win.CSS = { highlights: new Map() };
        win.Highlight = function () { this._s = new Set(); };
        win.Highlight.prototype.add = function (r) { this._s.add(r); return this; };
        win.Highlight.prototype.clear = function () { this._s.clear(); };
        win.Highlight.prototype.delete = function (r) { return this._s.delete(r); };
        win.Highlight.prototype.has = function (r) { return this._s.has(r); };
        Object.defineProperty(win.Highlight.prototype, 'size', { get() { return this._s.size; } });
        Object.defineProperty(win.Highlight.prototype, 'ranges', { get() { return Array.from(this._s); } });
    }
    win.eval(MD);
    win.eval(SRC);
    return dom;
}

function mkBridge(opts) {
    const handlers = [];
    const calls = [];
    let seqOfSpeak = 0;
    return {
        handlers,
        synthCalls: calls,
        tts: {
            synth: async (req) => {
                calls.push(req.text);
                return opts.synth(req);
            },
            prepare: async () => ({ ok: true }),
            onEvent: () => () => { },
        },
        audio: {
            invoke: async (name, arg) => { if (name === 'speak') seqOfSpeak = arg.seq; return { ok: true }; },
            onEvent: (cb) => { handlers.push(cb); return () => { }; },
            get seq() { return seqOfSpeak; },
        },
    };
}

// 朗读文本 ≤ 60 字 → 全篇一块（测试只验证单块内的跟读；多块接续由 panel-speak-chunk.test.js 盯）
const MD_TEXT = '第一句测试。第二句带 English words 混排。==[1]第三句要做的事==到这里。';

function mkMsg(win, md) {
    const el = win.document.createElement('div');
    el.className = 'msg msg-ai';
    el._rawMarkdown = md;
    el._contentWrap = win.document.createElement('div');
    el._contentWrap.innerHTML = win.renderMarkdown(md);
    el.appendChild(el._contentWrap);
    const btn = win._mkAiSpeakBtn(el);
    el._contentWrap.appendChild(btn);
    win.document.getElementById('messages').appendChild(el);
    return { el, btn };
}

test('_segs：断句 + 超长句切段（≤80 字、连续覆盖全文）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;

    const text = '第一句。第二句！第三句？';
    const segs = S._segs(text);
    assert.strictEqual(segs.length, 3);
    assert.strictEqual(segs[0].s, 0);
    assert.strictEqual(segs[segs.length - 1].e, text.length);
    for (let i = 1; i < segs.length; i++) assert.strictEqual(segs[i].s, segs[i - 1].e, '段必须连续');
    assert.strictEqual(text.slice(segs[0].s, segs[0].e), '第一句。');

    const long = '这是一段没有任何句号的很长很长的句子'.repeat(8);
    const ls = S._segs(long);
    assert.ok(ls.length >= 2, '超长句必须切段：' + ls.length);
    for (const g of ls) assert.ok(g.e - g.s <= 80, '每段 ≤ 80 字：' + JSON.stringify(g));
    assert.strictEqual(ls[0].s, 0);
    assert.strictEqual(ls[ls.length - 1].e, long.length);
    for (let i = 1; i < ls.length; i++) assert.strictEqual(ls[i].s, ls[i - 1].e);
});

test('_timeline / _offAt：逐段实测毫秒 + 段间 gap + 字权重插值', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;

    // 单段：时间轴首尾 = 0 / durMs，单调不减
    const chunk = '一二三四五六七八九十';
    const tl = S._timeline(chunk, { durMs: 1000 });
    assert.strictEqual(tl.dur, 1000);
    assert.strictEqual(tl.t[0], 0);
    assert.strictEqual(Math.round(tl.t[chunk.length]), 1000);
    for (let i = 1; i < tl.t.length; i++) assert.ok(tl.t[i] >= tl.t[i - 1], '时间轴必须单调');
    assert.ok(Math.abs(S._offAt(tl.t, 500) - 5) <= 1.01, '一半时间 ≈ 一半字：' + S._offAt(tl.t, 500));

    // 多段：段界时刻 = 段一毫秒（gap 归下一段前）+ 归一化到 durMs
    const c2 = 'aaabbb';
    const tl2 = S._timeline(c2, { durMs: 3120, gapMs: 120, parts: [{ lang: 'zh', chars: 3, ms: 1000 }, { lang: 'en', chars: 3, ms: 2000 }] });
    assert.strictEqual(Math.round(tl2.t[3]), 1000, '第一段结束 = 实测 1000ms');
    assert.ok(Math.abs(S._offAt(tl2.t, 3119) - 6) < 0.01);

    // 拉丁按音节、数字按位：'strength'(8 字母 1 音节) 总权重 = 1 → 字数法会偏 8 倍
    const w = S._weights('strength');
    let sum = 0;
    for (let i = 0; i < w.length; i++) sum += w[i];
    assert.ok(Math.abs(sum - 1) < 1e-6, '音节权重之和 = 1：' + sum);
    assert.ok(S._weights('2026')[0] === 1.4, '数字按位计权');

    // 没有 durMs / 空文本 → 无时间轴（不高亮，绝不除零）
    assert.strictEqual(S._timeline('abc', { durMs: 0 }), null);
    assert.strictEqual(S._timeline('', { durMs: 500 }), null);
});

test('_domIndex：骨架跳过 UI 壳（View/Roam/图片信息/公式）；代码块与表格进骨架（要读也要高亮）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const win = dom.window;
    const S = win.qqqSpeak;

    const md = '开头文字。\n\n```\ncode_should_be_read\n```\n\n| 列一 | 列二 |\n|---|---|\n| 甲 | 乙 |\n\n==[1]动作标==在末尾。';
    const { el } = mkMsg(win, md);
    const html = el._contentWrap.innerHTML;
    // 真实渲染产物里确实带按钮文字（要被跳过）
    assert.ok(html.indexOf('table-view-btn') >= 0, '样例必须带 View 按钮');
    el._contentWrap.insertAdjacentHTML('beforeend', '<span class="img-info">1.2MB · 1024×768</span><span class="img-act-bar"><span class="img-act-btn">mem</span></span>');

    const idx = S._domIndex(el._contentWrap);
    assert.ok(idx.key.indexOf('codeshouldberead') >= 0, '围栏代码必须进骨架（代码块要朗读）');
    assert.ok(idx.key.indexOf('列一列二甲') >= 0, '表格单元格必须进骨架（跟读不掉）');
    assert.ok(idx.key.indexOf('view') < 0, 'View 按钮文字不进骨架');
    assert.ok(idx.key.indexOf('roam') < 0 && idx.key.indexOf('mem') < 0, '图片按钮文字不进骨架');
    assert.ok(idx.key.indexOf('12mb1024768') < 0, '图片信息不进骨架');

    // 朗读文本的每一段骨架都能在 DOM 骨架里定位，且顺序推进
    const speech = S._mdToSpeech(el._rawMarkdown);
    let cur = 0;
    for (const g of S._segs(speech)) {
        const k = S._skel(speech.slice(g.s, g.e));
        if (!k) continue;
        const at = idx.key.indexOf(k, cur);
        assert.ok(at >= 0, '段必须在 DOM 骨架里找到：' + speech.slice(g.s, g.e));
        cur = at + k.length;
    }
});

test('_mdToSpeech：动作标/有序列表标不出口（与渲染层同口径）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    const s = S._mdToSpeech('1. 第一条\n2. 第二条\n\n==[1]要做的事==和==[3]可选的事==都在。\n\n代码 `a == b` 保留。');
    assert.ok(s.indexOf('1.') < 0 && s.indexOf('2.') < 0, '有序列表标不出口：' + s);
    assert.ok(s.indexOf('==[') < 0 && s.indexOf(']') < 0, '动作标不出口：' + s);
    assert.ok(s.indexOf('要做的事') >= 0 && s.indexOf('可选的事') >= 0, '动作标内文保留');
    assert.ok(s.indexOf('a == b') >= 0, '行内代码里的 == 原样保留');
});

test('端到端：点朗读 → 高亮当前段（不改 DOM）→ speech_progress 校准 → speech_done 清空', async (t) => {
    const br = mkBridge({
        synthCalls: [],
        synth: async () => ({ ok: true, wav: 'x.wav', durMs: 3000 }),
    });
    const dom = load(br, true);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;
    const hl = win.CSS.highlights;
    const { el, btn } = mkMsg(win, MD_TEXT);
    const before = el._contentWrap.querySelector('p').innerHTML;   // 正文 DOM 快照（按钮自身的 on/off 不算）

    btn.click();
    await tick(400);
    assert.ok(br.synthCalls.length === 1, '应合成首块');
    const sent = hl.get('qqq-sp-sent') || hl.get('qqq-sp-read');
    assert.ok(sent && sent.ranges.length === 1, '应已贴上高亮：' + Array.from(hl.keys()).join(','));
    const txt0 = sent.ranges[0].toString();
    assert.ok(txt0.length > 0, '高亮范围必须覆盖真实文字');
    assert.ok(sent.ranges[0].startContainer.ownerDocument === win.document, '同一 document');
    assert.strictEqual(el._contentWrap.querySelector('p').innerHTML, before, '高亮不得改动正文 DOM');
    assert.ok(/第一句|第二句|第三句/.test(MD_TEXT), 'sanity');

    // speech_progress 把播放位置推到末段附近 → 高亮应跟到第三句（动作标内文）
    for (const h of br.handlers) h({ event: 'speech_progress', seq: br.audio.seq, ms: 2700, dur: 3000 });
    await tick(400);
    const all = [];
    for (const k of ['qqq-sp-sent', 'qqq-sp-read']) {
        const v = hl.get(k);
        if (v) for (const r of v.ranges) all.push(r.toString());
    }
    assert.ok(all.join('').indexOf('第三句要做的事') >= 0 || all.join('').indexOf('就在这里') >= 0, '紧跟播放位置到末段：' + all.join('|'));

    // 播完 → 高亮清空 + 按钮复位
    for (const h of br.handlers) h({ event: 'speech_done', seq: br.audio.seq });
    await tick(120);
    assert.strictEqual(hl.size, 0, '读完后高亮必须清空');
    assert.strictEqual(btn.classList.contains('sp-on'), false);
});

test('端到端：没有 CSS.highlights 的环境不报错（朗读照常）', async (t) => {
    const br = mkBridge({ synthCalls: [], synth: async () => ({ ok: true, wav: 'x.wav', durMs: 800 }) });
    const dom = load(br, false);   // 无 CSS / Highlight
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;
    assert.strictEqual(win.qqqSpeak._hlSupported(), false);
    const { btn } = mkMsg(win, MD_TEXT);
    btn.click();
    await tick(300);
    assert.strictEqual(btn.classList.contains('sp-on'), true, '没有高亮能力也必须正常朗读');
    for (const h of br.handlers) h({ event: 'speech_done', seq: br.audio.seq });
    await tick(80);
    assert.strictEqual(btn.classList.contains('sp-on'), false);
});

// 高亮范围在 DOM 正文里的字符偏移（跟读位置对不对的客观量）
function docPos(root, range) {
    let total = 0;
    const tw = root.ownerDocument.createTreeWalker(root, 4);
    let n;
    while ((n = tw.nextNode())) {
        if (n === range.startContainer) return total + range.startOffset;
        total += n.nodeValue.length;
    }
    return -1;
}

test('跨块对齐：下块开头的重复句不倒跳回上一处（骨架游标跨块单调）', async (t) => {
    const br = mkBridge({ synth: async () => ({ ok: true, wav: 'x.wav', durMs: 4000 }) });
    const dom = load(br, true);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;
    const hl = win.CSS.highlights;

    const rep = '重复的一句话。';
    const filler = '先来一段凑字数的填充文字。';
    const md = rep + filler.repeat(4) + rep + '结尾。';
    const pos2 = md.lastIndexOf(rep);
    assert.strictEqual(pos2, 59, '第二处正好在首块（≤60）之后：' + pos2);

    let speaks = 0;
    const orig = br.audio.invoke;
    br.audio.invoke = async (name, arg) => {
        const r = await orig(name, arg);
        if (name === 'speak') {
            speaks++;
            if (speaks === 1) setTimeout(() => { for (const h of br.handlers) h({ event: 'speech_done', seq: arg.seq }); }, 20);
        }
        return r;
    };

    const { el, btn } = mkMsg(win, md);
    btn.click();
    for (let i = 0; i < 60 && br.synthCalls.length < 2; i++) await tick(20);
    assert.ok(br.synthCalls.length >= 2, '长文必须分两块：' + br.synthCalls.length);
    await tick(250);

    const sent = hl.get('qqq-sp-sent') || hl.get('qqq-sp-read');
    assert.ok(sent && sent.ranges.length === 1, '第二块应有高亮');
    const p = docPos(el._contentWrap, sent.ranges[0]);
    assert.ok(p >= pos2 && p < pos2 + rep.length, '高亮必须落在第二处（游标不倒跳）：pos=' + p + ' want=' + pos2);
});

test('节点被换掉（切回去重建 / LRU 驱逐）→ 按朗读全文找回同一消息，高亮不断', async (t) => {
    const br = mkBridge({ synth: async () => ({ ok: true, wav: 'x.wav', durMs: 60000 }) });
    const dom = load(br, true);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;
    const hl = win.CSS.highlights;

    const { el, btn } = mkMsg(win, MD_TEXT);
    btn.click();
    await tick(300);
    assert.ok(hl.get('qqq-sp-sent') || hl.get('qqq-sp-read'), '先有高亮');

    el.parentNode.removeChild(el);                 // 旧节点没了（清卡重载）
    const { el: el2, btn: btn2 } = mkMsg(win, MD_TEXT);   // 同文的新节点
    await tick(400);
    assert.strictEqual(win.qqqSpeak._hlState().el, el2, '必须重绑到新节点');
    assert.strictEqual(btn2.classList.contains('sp-on'), true, '新节点按钮必须点亮');
    assert.ok(hl.get('qqq-sp-sent') || hl.get('qqq-sp-read'), '高亮必须继续');
    win.qqqSpeak.stop();
});

test('上下滚：用户滚走 → 接管（不抢回来），滚回可视区 → 自动恢复跟随', async (t) => {
    const br = mkBridge({ synth: async () => ({ ok: true, wav: 'x.wav', durMs: 1500 }) });
    const dom = load(br, true);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;
    const box = win.document.getElementById('messages');
    let segTop = 300;                              // jsdom 无版式：自己打桩
    box.getBoundingClientRect = () => ({ top: 0, bottom: 100, left: 0, right: 300, width: 300, height: 100 });
    Object.defineProperty(box, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(box, 'clientHeight', { value: 100, configurable: true });
    box.scrollTop = 0;
    const scrolls = [];
    box.scrollTo = (o) => { scrolls.push(o.top); box.scrollTop = o.top; };
    win.Range.prototype.getBoundingClientRect = () => ({ top: segTop, bottom: segTop + 20, left: 0, right: 100, width: 100, height: 20 });

    const { btn } = mkMsg(win, '第一句话在这里。第二句话在那里。第三句话结束。');
    btn.click();
    for (let i = 0; i < 40 && scrolls.length < 1; i++) await tick(20);
    assert.strictEqual(scrolls.length, 1, '首段出视口 → 自动跟随一次');

    win.dispatchEvent(new win.Event('wheel'));     // 用户自己滚了
    for (let i = 0; i < 80 && win.qqqSpeak._hlState().si < 1; i++) await tick(20);
    assert.strictEqual(win.qqqSpeak._hlState().si, 1, '应进入第二段');
    assert.strictEqual(scrolls.length, 1, '用户刚滚过 → 不得抢滚动：' + JSON.stringify(scrolls));
    assert.strictEqual(win.qqqSpeak._hlState().hold, true, '应进入用户接管态');

    segTop = 10;                                   // 用户自己滚回当前段可视区
    for (let i = 0; i < 120 && win.qqqSpeak._hlState().si < 2; i++) await tick(20);
    assert.strictEqual(win.qqqSpeak._hlState().si, 2, '应进入第三段');
    assert.strictEqual(win.qqqSpeak._hlState().hold, false, '回到可视区 → 恢复跟随');
});
