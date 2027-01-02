// ci/tests/dline-voucher-single-source.test.js — D 线券状态单点化（2027-01-02）
//
// 守的是什么：
//   ① 面板（panel-input.js）不再自己轮询 /qqqide/voucher（旧写法 3 面板 × 30s = 6 次/分钟/窗口）
//   ② 主窗（activity-strip → dline-card）是唯一收放口：活动清单 ui.voucher → feed() → 广播三个面板
//   ③ 面板只 postMessage {type:'qqq-dline-ask'} 来问；主窗有新鲜状态就直接回，不额外发请求
//   ④ 老服务端（ui 不带 voucher）→ ensureFallback 兜底轮询，功能不丢
//   ⑤ 服务端活动清单里确实带 voucher（buildActivityUI）
//   ⑥ 紧急触发的 activity 拉取配了风暴闸门；已到期/已过去的 next 不再武装（防 1 秒一拉的死循环）
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const STRIP = path.join(ROOT, 'server-app', 'core', 'activity-strip.js');
const DLINE = path.join(ROOT, 'server-app', 'core', 'dline-card.js');
const PANEL = path.join(ROOT, 'server-app', 'ai-panel', 'panel-input.js');
const GOUI = path.join(ROOT, '..', 'gaea', 'internal', 'http', 'handlers_qqqide_activity_ui.go');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkResponse = (obj) => ({ ok: true, status: 200, json: () => Promise.resolve(obj) });

const VOUCHER = { count: 7, active: false, d_until: 0, room_cap: 1000, concurrency: 3, need_ge: 1 };

function bootHub(ui, opts) {
  opts = opts || {};
  const dom = new JSDOM('<!doctype html><html><body>' +
    '<span id="qqq-act-strip"></span>' +
    '<div id="qqq-wing-left"><iframe></iframe></div>' +
    '<div id="qqq-ai-zone"><iframe></iframe></div>' +
    '<div id="qqq-wing-right"><iframe></iframe></div>' +
    '</body></html>', {
    url: 'https://www.gh555.com/qqqide/index.html',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const calls = [];
  w.fetch = (url, init) => {
    const u = String(url);
    calls.push({ url: u, init: init || {} });
    if (u.indexOf('/qqqide/voucher') >= 0) {
      return Promise.resolve(mkResponse({ ok: true, voucher: (opts.voucher || VOUCHER), balance_wge: 50000 }));
    }
    return Promise.resolve(mkResponse({ ok: true, ui: ui }));
  };
  w.qqqLogin = { getAuthToken: () => 'tok' };
  w.qqqBootInfo = { version: '0.4.200' };
  w.qqqideQoast = { show: () => { } };
  w.qqqLvTick = 0;
  w.eval(fs.readFileSync(path.join(ROOT, 'server-app', 'core', 'qqq-icons.js'), 'utf8'));
  w.eval(fs.readFileSync(STRIP, 'utf8'));
  w.bootActivityStrip({});
  w.eval(fs.readFileSync(DLINE, 'utf8'));
  const got = [];
  ['qqq-wing-left', 'qqq-ai-zone', 'qqq-wing-right'].forEach((id, i) => {
    const fr = w.document.querySelector('#' + id + ' iframe');
    fr.contentWindow.addEventListener('message', (e) => { if (e.data && e.data.type) got.push([i, e.data]); });
  });
  return { dom, w, calls, got };
}

test('活动清单 ui.voucher → 主窗收下并广播给三个面板（零额外请求）', async () => {
  const env = bootHub({ v: 1, at: 1, ttl: 60, slots: [], voucher: VOUCHER });
  try {
    await sleep(60);
    const msgs = env.got.filter((x) => x[1].type === 'qqq-dline-voucher');
    const who = new Set(msgs.map((x) => x[0]));
    assert.equal(who.size, 3, '三个面板都要收到券状态广播');
    assert.equal(msgs[0][1].voucher.count, 7, '广播的是服务端下发的券数');
    assert.ok(!env.calls.some((c) => /\/qqqide\/voucher$/.test(c.url)), '清单里带了 voucher 就不得再额外拉 /qqqide/voucher');
  } finally { env.dom.window.close(); }
});

test('面板来问（qqq-dline-ask）：有新鲜状态直接回，不再发请求', async () => {
  const env = bootHub({ v: 1, at: 1, ttl: 60, slots: [], voucher: VOUCHER });
  try {
    await sleep(60);
    const before = env.got.length;
    const fr = env.w.document.querySelector('#qqq-ai-zone iframe');
    env.w.dispatchEvent(new env.w.MessageEvent('message', { data: { type: 'qqq-dline-ask' }, source: fr.contentWindow }));
    await sleep(30);
    const replies = env.got.slice(before).filter((x) => x[1].type === 'qqq-dline-voucher');
    assert.equal(replies.length, 1, '来问必须收到一句回话');
    assert.equal(replies[0][1].voucher.count, 7);
    assert.ok(!env.calls.some((c) => /\/qqqide\/voucher$/.test(c.url)), '新鲜状态下回话零请求');
  } finally { env.dom.window.close(); }
});

test('老服务端（ui 不带 voucher）→ 兜底轮询接管，券数照样下发', async () => {
  const env = bootHub({ v: 1, at: 1, ttl: 60, slots: [] }, { voucher: { count: 4, active: false } });
  try {
    await sleep(80);
    assert.ok(env.calls.some((c) => /\/qqqide\/voucher$/.test(c.url)), '老服务端必须走兜底轮询');
    const msgs = env.got.filter((x) => x[1].type === 'qqq-dline-voucher');
    assert.ok(msgs.length >= 3, '兜底拿到的状态也要广播给三个面板');
    assert.equal(msgs[0][1].voucher.count, 4);
  } finally { env.dom.window.close(); }
});

test('源码闸：面板不得自己轮询 voucher；主窗是唯一收放口', () => {
  const panel = fs.readFileSync(PANEL, 'utf8');
  assert.ok(!/\/api\/qqqide\/voucher/.test(panel), '面板不能再直连 /qqqide/voucher（旧: 3 面板 × 30s）');
  assert.ok(!/_dPollTimer/.test(panel), '面板的 30s 红包轮询必须已删');
  assert.ok(/qqq-dline-ask/.test(panel) && /_dApplyVoucher/.test(panel), '面板只问主窗一句，状态由主窗广播');

  const dl = fs.readFileSync(DLINE, 'utf8');
  assert.ok(/function feed\s*\(/.test(dl) && /function ensureFallback\s*\(/.test(dl) && /function broadcast\s*\(/.test(dl),
    '主窗必须有 feed / broadcast / ensureFallback 三个口');

  const strip = fs.readFileSync(STRIP, 'utf8');
  assert.ok(/ui\.voucher/.test(strip), '活动清单的 voucher 必须接进主窗');
  assert.ok(/URGENT_GAP_MS/.test(strip), '紧急触发也要过风暴闸门（合并尾随一次）');
  assert.ok(/nowMs \+ 1000/.test(strip), '已到期/过去的 next 不得再武装（防 1 秒一拉死循环）');

  const go = fs.readFileSync(GOUI, 'utf8');
  assert.ok(/ui\["voucher"\]\s*=\s*d\.Ledger\.VoucherStateOf/.test(go), '服务端活动清单必须带上 voucher');
});
