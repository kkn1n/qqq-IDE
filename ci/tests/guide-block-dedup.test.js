// ci/tests/guide-block-dedup.test.js — 引导块重复显示（两层叠块）回归守卫（2026-12-26，q297 f95 实锤）。
// 现场：把楼层切到后台再切回，楼层里出现两对「引导信息 / 已收到引导」。
// 根因：data-guide-idx 存的是「会话下标」，但两个调用点的会话基准不同 ——
//   onDone 传整段任务会话（全局下标 12，被焙进 ai_html），_buildFloorDOM 传楼层切片（本地下标 9）。
//   旧实现按下标去重（querySelector('[data-guide-idx="9"]') 查不到就补一对）→ 必然叠成两对。
// 铁律：下标不可当身份。恢复 = 先摘掉所有带 data-guide-idx 的旧块，再按本次 conv 重建（幂等自愈）；
//   现场块（无 data-guide-idx）与「conv 里没有引导条目」的旧楼层一个字都不动。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const R = path.join(__dirname, '..', '..');
const SEND = fs.readFileSync(path.join(R, 'server-app', 'ai-panel', 'panel-send.js'), 'utf8');

// 花括号配平抽函数本体（被删/改名 → 直接炸，测试不会静默通过）
function grab(src, header) {
  const start = src.indexOf(header);
  assert.notStrictEqual(start, -1, '未找到 ' + header);
  let depth = 0, opened = false;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '{') { depth++; opened = true; }
    else if (c === '}') { depth--; if (opened && depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(header + ' 花括号不配平');
}
const FN = grab(SEND, 'function _restoreGuideBlocksToContentWrap(');

function makeDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="wrap"></div></body></html>',
    { url: 'https://qqq.test/', runScripts: 'outside-only' });
  const ctx = dom.getInternalVMContext();
  vm.runInContext('window._escHtml = function (s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };\n'
    + 'window._qq = function (k, d) { return d; };', ctx);
  vm.runInContext(FN + '\nwindow._restoreGuideBlocksToContentWrap = _restoreGuideBlocksToContentWrap;', ctx);
  return dom;
}

// 现场快照：ai_html 里那样一对（下标来自整段会话）+ 终稿正文
const STALE_HTML = '<div class="msg-flow-guide-inject" data-guide-idx="12">old-inject</div>'
  + '<div class="msg-flow-guide-ack" data-guide-idx="12a">old-ack</div>'
  + '<p class="final">收到，我不打开 hub 的充值窗口。</p>';
// 落盘 conversation = 楼层切片（引导本地下标与快照差 _floorStartIdx）
const LOCAL_CONV = [
  { role: 'user', content: '打开， 充一个50', _floor: 95 },
  { role: 'assistant', content: '', _floor: 95 },
  { role: 'user', content: '[GUIDE] 像那样做一个充值工具', _injected: true, _guideAckText: '收到——你不需要我打开 hub 充值窗口', _floor: 95 },
  { role: 'assistant', content: '收到——你不需要我打开 hub 充值窗口', _guideAck: true, _floor: 95 },
  { role: 'assistant', content: '收到，我不打开 hub 的充值窗口。', _floor: 95 },
];

test('引导块：不得按会话下标去重（跨基准下标必然漏 → 两层叠块）', () => {
  assert.ok(!/querySelector\([^)]*\[data-guide-idx="/.test(FN),
    '按下标查重必漏（onDone 全局下标 vs 切回本地下标），禁回潮');
  assert.ok(FN.indexOf("querySelectorAll('[data-guide-idx]')") > -1, '必须先摘掉所有带下标的旧引导块');
});

test('引导块：快照下标失配时只留一对（叠块根治）', () => {
  const dom = makeDom();
  const doc = dom.window.document;
  const wrap = doc.getElementById('wrap');
  wrap.innerHTML = STALE_HTML;
  dom.window._restoreGuideBlocksToContentWrap(wrap, LOCAL_CONV, 95);

  const inj = wrap.querySelectorAll('.msg-flow-guide-inject');
  const ack = wrap.querySelectorAll('.msg-flow-guide-ack');
  assert.strictEqual(inj.length, 1, '引导块必须只有一对（叠块回归）：inject=' + inj.length);
  assert.strictEqual(ack.length, 1, '确认块必须只有一对（叠块回归）：ack=' + ack.length);
  assert.strictEqual(inj[0].getAttribute('data-guide-idx'), '2', '下标以本次传入的 conv 为准');
  assert.strictEqual(ack[0].getAttribute('data-guide-idx'), '2a', '绿条与红条同源成对');
  assert.ok(inj[0].textContent.indexOf('像那样做一个充值工具') > -1, '引导原文必须还原');
  assert.ok(ack[0].textContent.indexOf('收到——你不需要我打开 hub 充值窗口') > -1, '确认回复必须还原');
  assert.strictEqual(wrap.querySelectorAll('p.final').length, 1, '终稿正文不受影响');
  assert.strictEqual(wrap.firstChild, inj[0], '引导恒在终稿正文之前');
});

test('引导块：反复调用幂等（切来切去不叠块）', () => {
  const dom = makeDom();
  const wrap = dom.window.document.getElementById('wrap');
  wrap.innerHTML = STALE_HTML;
  for (let k = 0; k < 4; k++) dom.window._restoreGuideBlocksToContentWrap(wrap, LOCAL_CONV, 95);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-inject').length, 1);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-ack').length, 1);
});

test('引导块：现场块（无 data-guide-idx）原样保留，不被重建顶掉', () => {
  const dom = makeDom();
  const wrap = dom.window.document.getElementById('wrap');
  wrap.innerHTML = '<div class="msg-flow-guide-inject">现场块</div><p class="final">正文</p>';
  dom.window._restoreGuideBlocksToContentWrap(wrap, LOCAL_CONV, 95);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-inject').length, 1);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-ack').length, 0);
  assert.strictEqual(wrap.firstChild.textContent, '现场块', '现场块必须原样留在原处');
});

test('引导块：conv 里没有引导条目（旧楼层只存 ai_html）→ 一个字都不动', () => {
  const dom = makeDom();
  const wrap = dom.window.document.getElementById('wrap');
  wrap.innerHTML = STALE_HTML;
  const conv = [{ role: 'user', content: '你好', _floor: 95 }, { role: 'assistant', content: '你好', _floor: 95 }];
  dom.window._restoreGuideBlocksToContentWrap(wrap, conv, 95);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-inject').length, 1, '旧楼层快照里的引导块不得被清掉');
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-ack').length, 1);
  assert.strictEqual(wrap.querySelector('.msg-flow-guide-inject').getAttribute('data-guide-idx'), '12', '旧块原样保留');
});

test('引导块：别层的引导条目不串层（_floor 过滤）', () => {
  const dom = makeDom();
  const wrap = dom.window.document.getElementById('wrap');
  wrap.innerHTML = '<p class="final">正文</p>';
  const conv = [
    { role: 'user', content: '[GUIDE] 别层引导', _injected: true, _floor: 94 },
    { role: 'user', content: '[GUIDE] 本层引导', _injected: true, _guideAckText: '收到', _floor: 95 },
  ];
  dom.window._restoreGuideBlocksToContentWrap(wrap, conv, 95);
  assert.strictEqual(wrap.querySelectorAll('.msg-flow-guide-inject').length, 1);
  assert.ok(wrap.querySelector('.msg-flow-guide-inject').textContent.indexOf('本层引导') > -1);
});

test('引导块：重建后留在旧首块原来的位置（对话顺序不搬家）', () => {
  const dom = makeDom();
  const wrap = dom.window.document.getElementById('wrap');
  wrap.innerHTML = '<p class="h1">house1</p>'
    + '<div class="msg-flow-guide-inject" data-guide-idx="12">old-inject</div>'
    + '<div class="msg-flow-guide-ack" data-guide-idx="12a">old-ack</div>'
    + '<p class="final">尾</p>';
  dom.window._restoreGuideBlocksToContentWrap(wrap, LOCAL_CONV, 95);
  const order = Array.prototype.map.call(wrap.children, function (el) { return el.className; });
  assert.deepStrictEqual(order, ['h1', 'msg-flow-guide-inject', 'msg-flow-guide-ack', 'final'],
    '新块必须插在旧首块原位（既不多一块，也不被挪到最前）');
});
