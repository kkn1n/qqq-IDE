// ci/tests/panel-speak-fail.test.js — 朗读的「不许静默失败」守卫（panel-speak.js）
// 语义锚：
//   ① 合成失败 → 语速条上有错误文字，按钮复位（不装作在朗读）
//   ② speak 调用失败 / 桥回报 speech_error → 同样上屏（音频设备打不开不许无声挂着）
//   ③ 正常路径：speak 成功 + speech_done → 读完收摊（条子收起）
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', '..', 'server-app', 'ai-panel', 'panel-speak.js'), 'utf8');
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function harness(bridge) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://qqq.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const win = dom.window;
    win.qqqideBridge = bridge;
    win.eval(SRC);
    win.document.body.innerHTML = '';
    const el = win.document.createElement('div');
    el.className = 'msg msg-ai';
    el._rawMarkdown = '这是一段测试文本。';
    const btn = win._mkAiSpeakBtn(el);
    el.appendChild(btn);
    win.document.body.appendChild(el);
    return { dom, win, el, btn };
}

function mkBridge(opts) {
    const handlers = [];
    const br = {
        handlers,
        seq: 0,                       // 最后一次 speak 的 seq（面板的 seq 带面板基值，不是 1）
        tts: {
            synth: opts.synth,
            prepare: opts.prepare || (async () => ({ ok: true })),
            onEvent: () => () => { },
        },
        audio: {
            invoke: async (name, arg) => { if (name === 'speak' && arg) br.seq = arg.seq; return opts.invoke(name, arg); },
            onEvent: (cb) => { handlers.push(cb); return () => { }; },
        },
    };
    return br;
}

const barMsg = (win) => {
    const m = win.document.querySelector('#speak-bar .sp-msg');
    return m ? m.textContent : '';
};

test('朗读：合成失败 → 错误上屏 + 按钮复位（禁静默）', async (t) => {
    const br = mkBridge({
        synth: async () => ({ ok: false, code: 'synth_failed', error: 'boom' }),
        invoke: async () => ({ ok: true }),
    });
    const { dom, win, btn } = harness(br);
    t.after(() => dom.window.close());
    btn.click();
    await tick(60);
    assert.match(barMsg(win), /语音合成失败/);
    assert.strictEqual(btn.classList.contains('sp-on'), false, '失败后按钮必须复位');
});

test('朗读：speak 返回错误（设备打不开）→ 与合成失败同等对待', async (t) => {
    const br = mkBridge({
        synth: async () => ({ ok: true, wav: 'x.wav', durMs: 100 }),
        invoke: async () => ({ ok: false, error: 'device_failed:Boom' }),
    });
    const { dom, win, btn } = harness(br);
    t.after(() => dom.window.close());
    btn.click();
    await tick(80);
    assert.match(barMsg(win), /播放失败/);
    assert.strictEqual(btn.classList.contains('sp-on'), false);
});

test('朗读：桥回报 speech_error → 立刻报错并停读', async (t) => {
    const br = mkBridge({
        synth: async () => ({ ok: true, wav: 'x.wav', durMs: 100 }),
        invoke: async () => ({ ok: true }),
    });
    const { dom, win, btn } = harness(br);
    t.after(() => dom.window.close());
    btn.click();
    await tick(40);
    for (const h of br.handlers) h({ event: 'speech_error', seq: br.seq, error: 'decode_failed' });
    await tick(40);
    assert.match(barMsg(win), /播放失败：decode_failed/);
    assert.strictEqual(btn.classList.contains('sp-on'), false);
});

test('朗读：被别处开始朗读顶掉（stopped）→ 如实上屏（不误报「设备不可用」）并复位', async (t) => {
    const br = mkBridge({
        synth: async () => ({ ok: true, wav: 'x.wav', durMs: 100 }),
        invoke: async () => ({ ok: true }),
    });
    const { dom, win, btn } = harness(br);
    t.after(() => dom.window.close());
    btn.click();
    await tick(40);
    for (const h of br.handlers) h({ event: 'speech_error', seq: br.seq, error: 'stopped' });
    await tick(40);
    assert.match(barMsg(win), /已被中断/);
    assert.strictEqual(btn.classList.contains('sp-on'), false);
});

test('朗读：正常路径 → speech_done 后收摊', async (t) => {
    const br = mkBridge({
        synth: async () => ({ ok: true, wav: 'x.wav', durMs: 100 }),
        invoke: async () => ({ ok: true }),
    });
    const { dom, win, btn } = harness(br);
    t.after(() => dom.window.close());
    btn.click();
    await tick(40);
    assert.strictEqual(btn.classList.contains('sp-on'), true, '朗读中按钮为 on');
    for (const h of br.handlers) h({ event: 'speech_done', seq: br.seq });
    await tick(40);
    assert.strictEqual(btn.classList.contains('sp-on'), false, '读完后按钮复位');
    const bar = win.document.querySelector('#speak-bar');
    assert.strictEqual(bar.className.indexOf('show') < 0, true, '读完后语速条收起');
});
