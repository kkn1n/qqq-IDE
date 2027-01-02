// ci/tests/panel-speak-chunk.test.js — 朗读自适应分块（panel-speak.js）
// 语义锚：
//   ① _takeChunk 吃完全文：每块拿出来的文字与原文逐字一致（只在块边界去空白）
//   ② _nextLimit：下一块的字数 = 本块字数 × 音频时长/合成墙钟（预取只提前一块 → 合成必须塞进播放）
//      追不上实时（rtf ≥ 0.9）→ 直接用上限（少起进程）；量不到 → 上限
//   ③ 多块真的逐块走完（预取 + speech_done 接续），文字一字不丢
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'server-app', 'ai-panel', 'panel-speak.js'), 'utf8');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function load(bridge) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://qqq.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    win.qqqideBridge = bridge;
    win.eval(SRC);
    return dom;
}

test('_takeChunk：循环取块能把全文原样吃完（不丢字、块长 ≤ limit）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    const text = '第一句话在这里。第二句稍微长一点点，带个逗号；然后还有第三句！最后是 English tail with some words. 结束。';
    let rest = text, out = [];
    for (let i = 0; i < 50 && rest; i++) {
        const tk = S._takeChunk(rest, 30);
        assert.ok(tk && tk.chunk.length > 0 && tk.chunk.length <= 30, '块长必须 ≤ limit：' + JSON.stringify(tk));
        out.push(tk.chunk);
        rest = tk.rest;
    }
    assert.strictEqual(rest, '', '必须吃完');
    assert.strictEqual(out.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''), '文字一字不丢');
    assert.strictEqual(S._takeChunk('   ', 30), null, '空文本返回 null');
});

test('_nextLimit：按实测速度算下一块（合成要塞进当前块的播放时长）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    // 本机实测 piper 路径：块 34 字 / 合成 4788ms / 音频 6101ms → 扣掉 3s 启动，每字 52.6ms
    // → 余量公式 (0.9×6101 − 3000) / 52.6 ≈ 47；但小块上 k 被高估，至少 ×1.5（34→51）
    assert.strictEqual(S._nextLimit(34, 6101, 4788), 51);
    // 快模型（合成 2s 出 40s 音频）→ 直接顶到上限 240
    assert.strictEqual(S._nextLimit(60, 40000, 2000), 240);
    // 追不上实时（2s 音频要 4s 合成）→ 上限 240（少起进程，停顿不可避免）
    assert.strictEqual(S._nextLimit(60, 2000, 4000), 240);
    // 刚好追上（6s 合成换 6.1s 音频）→ ×1.5 封顶步进 60→90（不是全部开满）
    assert.strictEqual(S._nextLimit(60, 6100, 6000), 90);
    // 回归：首块 31 字（合成 5681 / 音频 5990）——旧版按比例外推得 29 → 永远 31 字、每块重载一次模型；
    // 加法版算出 27（被高估的 k 压回去）也是原地踏步 → 必须至少 ×1.5（31→47）
    assert.strictEqual(S._nextLimit(31, 5990, 5681), 47);
    // 实测回归（本机 240 字 zh：合成 21036 / 音频 48118）→ 追得上 → 直接开满 240
    assert.strictEqual(S._nextLimit(240, 48118, 21036), 240);
    // 量不到（durMs/wall 缺失）→ 上限
    assert.strictEqual(S._nextLimit(60, 0, 100), 240);
    assert.strictEqual(S._nextLimit(60, 1000, 0), 240);
});

test('超时按值绑定到块：上一块的 6s 保底超时不能打死下一块（闭包 var seq 回归）', async (t) => {
    const handlers = [];
    let seq2 = 0, synthN = 0;
    const bridge = {
        tts: {
            synth: async () => {
                synthN++;
                await tick(1);
                return { ok: true, wav: 'x.wav', durMs: synthN === 1 ? 300 : 30000 };
            },
            prepare: async () => ({ ok: true }),
            onEvent: () => () => { },
        },
        audio: {
            invoke: async (name, arg) => {
                if (name === 'speak') {
                    if (synthN === 1) { setTimeout(() => { for (const h of handlers) h({ event: 'speech_done', seq: arg.seq }); }, 3); }
                    else seq2 = arg.seq;          // 第二块：不给 speech_done（模拟还在播）
                }
                return { ok: true };
            },
            onEvent: (cb) => { handlers.push(cb); return () => { }; },
        },
    };
    const dom = load(bridge);
    t.after(() => dom.window.close());
    const win = dom.window;
    const el = win.document.createElement('div');
    el.className = 'msg msg-ai';
    el._rawMarkdown = '第一句话用来当首块。' + '这是第二段比较长的文字，用来充当第二块的内容。'.repeat(8);
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.body.appendChild(el);

    btn.click();
    await tick(250);                          // 首块播完 → 进入第二块
    assert.ok(btn.classList.contains('sp-on'), '应进入第二块');
    await tick(6600);                         // 越过首块的 300+6000 保底超时
    const msg = win.document.querySelector('#speak-bar .sp-msg');
    assert.ok(btn.classList.contains('sp-on'), '首块的超时不能打死第二块（seq 必须按值锁进闭包）');
    assert.ok(!msg || !msg.textContent, '不能出现「没有声音输出」');
    for (const h of handlers) h({ event: 'speech_done', seq: seq2 });
    await tick(60);
    assert.strictEqual(btn.classList.contains('sp-on'), false, '读完必须收摊');
});

test('多块朗读：逐块合成 + speech_done 接续，全文一字不丢', async (t) => {
    const seen = [];
    const handlers = [];
    const bridge = {
        tts: {
            synth: async (req) => {
                seen.push(req.text);
                await tick(2);
                return { ok: true, wav: 'x.wav', durMs: 60000 };   // 长得离谱 → 下一块直接放开到 240
            },
            prepare: async () => ({ ok: true }),
            onEvent: () => () => { },
        },
        audio: {
            invoke: async () => ({ ok: true }),
            onEvent: (cb) => { handlers.push(cb); return () => { }; },
        },
    };
    const dom = load(bridge);
    t.after(() => dom.window.close());
    const win = dom.window;
    const el = win.document.createElement('div');
    el.className = 'msg msg-ai';
    const body = [];
    for (let i = 0; i < 30; i++) body.push('这是第' + i + '句测试文本，用来凑够多块的长度。');
    const text = body.join('');
    el._rawMarkdown = text;
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.body.appendChild(el);

    // 每次 invoke('speak') 后回一个 speech_done（seq 从参数里拿）
    const origInvoke = bridge.audio.invoke;
    let seqs = [];
    bridge.audio.invoke = async (name, arg) => {
        const r = await origInvoke(name, arg);
        if (name === 'speak') {
            seqs.push(arg.seq);
            setTimeout(() => { for (const h of handlers) h({ event: 'speech_done', seq: arg.seq }); }, 3);
        }
        return r;
    };

    btn.click();
    for (let i = 0; i < 200 && btn.classList.contains('sp-on'); i++) await tick(5);

    assert.strictEqual(btn.classList.contains('sp-on'), false, '读完必须收摊');
    assert.ok(seen.length >= 3, '长文本必须分多块：' + seen.length);
    assert.strictEqual(seen[0].length <= 60, true, '首块 ≤60 字（快出声）：' + seen[0].length);
    assert.strictEqual(seen.slice(1).every((s) => s.length <= 240), true, '后续块 ≤240 字');
    assert.strictEqual(seen.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''), '全文一字不丢');
    assert.strictEqual(seqs.length, seen.length, '每块都真的播了一次');
});
