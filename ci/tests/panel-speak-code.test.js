// ci/tests/panel-speak-code.test.js — 表格 / 代码块可朗读 + 未写完的回复排队（panel-speak.js）
// 语义锚：
//   ① 围栏代码块不再被丢掉：内容要念（只动符号/空白 → 骨架与 DOM <pre> 一致，跟读高亮不掉）
//   ② 表格：一行一句（单元格逗号、行间句号），分隔行不出字
//   ③ 还在写的回复（.card-building）点朗读 = 排队：不合成；onDone 后自动读终稿
//   ④ 没写成的回复（无终稿）：不读，且在语速条上如实告知（静默失败 = 事故）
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

function load(bridge) {
    const dom = new JSDOM('<!doctype html><html><body><div id="messages"></div></body></html>', { url: 'https://qqq.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    win.qqqideBridge = bridge;
    win.eval(MD);
    win.eval(SRC);
    return dom;
}

function mkBridge(synth) {
    const handlers = [];
    const calls = [];
    return {
        handlers,
        synthCalls: calls,
        tts: {
            synth: async (req) => { calls.push(req.text); return synth(req); },
            prepare: async () => ({ ok: true }),
            onEvent: () => () => { },
        },
        audio: {
            invoke: async () => ({ ok: true }),
            onEvent: (cb) => { handlers.push(cb); return () => { }; },
        },
    };
}

const CODE_MD = '开头一句。\n\n```js\n// 初始化配置\nconst name = "qqqide";\nfunction hello(x) {\n  return x + 1;\n}\n```\n\n结尾一句。';

test('_mdToSpeech：代码块要念（注释文字 + 标识符 + 数字，一个不少）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    const s = S._mdToSpeech(CODE_MD);
    for (const w of ['开头一句', '初始化配置', 'const', 'name', 'qqqide', 'function', 'hello', 'return', '结尾一句']) {
        assert.ok(s.indexOf(w) >= 0, '代码块内容必须出口：' + w + ' in ' + s);
    }
    assert.ok(s.indexOf('```') < 0, '围栏符号不出口');
    // 骨架（字母/数字）必须与源码逐字一致 —— 只动了符号和空白
    const want = '开头一句初始化配置constnameqqqidefunctionhelloxreturnx1结尾一句';
    assert.strictEqual(S._skel(s), want, '骨架变了 → 跟读高亮会掉：' + S._skel(s));
});

test('_mdToSpeech：未闭合的围栏（历史残楼）也按代码念，不吞字', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    const s = S._mdToSpeech('说明。\n\n```python\nprint("hi")\n');
    assert.ok(s.indexOf('print') >= 0 && s.indexOf('说明') >= 0, '未闭合围栏也要念出来：' + s);
});

test('_mdToSpeech：表格一行一句（单元格逗号、行间句号，分隔行/竖线不出字）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const S = dom.window.qqqSpeak;
    const md = '| 项 | 结果 |\n|---|---|\n| 中文合成 | 3748ms |\n| 英文合成 | 2128ms |';
    const s = S._mdToSpeech(md);
    assert.strictEqual(s, '项，结果。中文合成，3748ms。英文合成，2128ms。');
    assert.ok(s.indexOf('|') < 0 && s.indexOf('---') < 0, '竖线与分隔行不得出口');
});

test('代码块 / 表格：朗读文本的每一段都能在渲染 DOM 的骨架里定位（跟读高亮不掉）', (t) => {
    const dom = load({ tts: {}, audio: {} });
    t.after(() => dom.window.close());
    const win = dom.window;
    const S = win.qqqSpeak;
    const md = CODE_MD + '\n\n| 列一 | 列二 |\n|---|---|\n| 甲 | 乙 |\n';
    const el = win.document.createElement('div');
    el.className = 'msg msg-ai';
    el._rawMarkdown = md;
    el._contentWrap = win.document.createElement('div');
    el._contentWrap.innerHTML = win.renderMarkdown(md);
    el.appendChild(el._contentWrap);
    win.document.getElementById('messages').appendChild(el);

    const idx = S._domIndex(el._contentWrap);
    const speech = S._mdToSpeech(md);
    let cur = 0;
    for (const g of S._segs(speech)) {
        const k = S._skel(speech.slice(g.s, g.e));
        if (!k) continue;
        const at = idx.key.indexOf(k, cur);
        assert.ok(at >= 0, '段必须在 DOM 骨架里找到：' + speech.slice(g.s, g.e));
        cur = at + k.length;
    }
    assert.ok(cur > 0, '至少有一段被定位');
});

test('还未写完（.card-building）：点朗读只排队不合成 → onDone 后自动读终稿', async (t) => {
    const br = mkBridge(async () => ({ ok: true, wav: 'x.wav', durMs: 3000 }));
    const dom = load(br);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;

    const el = win.document.createElement('div');
    el.className = 'msg msg-ai card-building';
    el._contentWrap = win.document.createElement('div');
    el._contentWrap.innerHTML = win.renderMarkdown('写了一半的');
    el.appendChild(el._contentWrap);
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.getElementById('messages').appendChild(el);

    btn.click();
    await tick(60);
    assert.strictEqual(br.synthCalls.length, 0, '没写完 → 不得开始合成');
    assert.strictEqual(btn.classList.contains('sp-wait'), true, '按钮应进入排队态');
    assert.strictEqual(win.qqqSpeak._building(el), true);

    // onDone：终稿落盘 + 封顶标记去掉 + 通知朗读
    el._rawMarkdown = '写完了的第一句。写完了的第二句。';
    el._contentWrap.innerHTML = win.renderMarkdown(el._rawMarkdown);
    el.classList.remove('card-building');
    win.qqqSpeak._onFloorDone(el);
    await tick(80);
    assert.strictEqual(br.synthCalls.length, 1, '写完 → 自动读终稿');
    assert.ok(br.synthCalls[0].indexOf('写完了的第一句') >= 0, '读的必须是终稿：' + br.synthCalls[0]);
    assert.strictEqual(btn.classList.contains('sp-wait'), false, '排队态要撤掉');
    assert.strictEqual(btn.classList.contains('sp-on'), true, '应已在朗读');

    for (const h of br.handlers) h({ event: 'speech_done', seq: 1 });
    win.qqqSpeak.stop();
});

test('排队中再点一次 = 取消排队（之后 onDone 也不读）', async (t) => {
    const br = mkBridge(async () => ({ ok: true, wav: 'x.wav', durMs: 1000 }));
    const dom = load(br);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;

    const el = win.document.createElement('div');
    el.className = 'msg msg-ai card-building';
    el._contentWrap = win.document.createElement('div');
    el.appendChild(el._contentWrap);
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.getElementById('messages').appendChild(el);

    btn.click();
    await tick(30);
    assert.strictEqual(btn.classList.contains('sp-wait'), true);
    btn.click();
    await tick(30);
    assert.strictEqual(btn.classList.contains('sp-wait'), false, '再点应取消排队');

    el._rawMarkdown = '终稿内容。';
    el.classList.remove('card-building');
    win.qqqSpeak._onFloorDone(el);
    await tick(60);
    assert.strictEqual(br.synthCalls.length, 0, '取消后不得再自动朗读');
});

test('没写成（无终稿）：不朗读，且在条子上如实告知', async (t) => {
    const br = mkBridge(async () => ({ ok: true, wav: 'x.wav', durMs: 1000 }));
    const dom = load(br);
    t.after(() => { try { dom.window.qqqSpeak.stop(); } catch (_) { } dom.window.close(); });
    const win = dom.window;

    const el = win.document.createElement('div');
    el.className = 'msg msg-ai card-building';
    el._contentWrap = win.document.createElement('div');
    el._contentWrap.innerHTML = win.renderMarkdown('只写了半句');
    el.appendChild(el._contentWrap);
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.getElementById('messages').appendChild(el);

    btn.click();
    await tick(30);
    el.classList.remove('card-building');      // 生成失败/被中止：封顶标记撤了，但没有终稿
    await tick(800);                            // 等看门狗轮询
    assert.strictEqual(br.synthCalls.length, 0, '没写完 → 不得朗读半截');
    const msg = win.document.querySelector('#speak-bar .sp-msg');
    assert.ok(msg && /没写完/.test(msg.textContent), '必须如实告知（静默失败 = 事故）：' + (msg && msg.textContent));
    assert.strictEqual(btn.classList.contains('sp-wait'), false, '排队态要撤掉');
});
