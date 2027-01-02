// ci/tests/activity-dz-surface.test.js — dz 区指令表（D / 1 2 3 / Z 那一格唯一的交互咽喉）
//
// 守的是什么：
//   ① DZ_CMD 每条指令都落到原处理器（不新造第二套状态机）；未知指令 no-op
//   ② 主窗能力（card / notice / doc / url / toast）走 qqqActDoc / qqqSd / 壳层桥，不再写第二套
//   ③ 源码闸：tier 表面皮已下线 —— dz 区外观的唯一真相是内置按钮（面板里不得再有 .dz-doc 挂载点与 sync 调用）
//   ④ 服务端不再下发 tier 皮（campaigns.json 的 surfaces 只剩 dline；tier 文档源与签发件均已删）
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..', '..');
const STRIP = path.join(ROOT, 'server-app', 'core', 'activity-strip.js');
const SD = path.join(ROOT, 'server-app', 'core', 'sd-surface.js');
const DZ = path.join(ROOT, 'server-app', 'ai-panel', 'dz-surface.js');
const PANEL_HTML = path.join(ROOT, 'server-app', 'ai-panel', 'index.html');
const PANEL_INPUT = path.join(ROOT, 'server-app', 'ai-panel', 'panel-input.js');
const BYOK = path.join(ROOT, 'server-app', 'ai-panel', 'byok.js');
const GAEA = path.join(ROOT, '..', 'gaea');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function boot() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="btn-row">
      <div class="tier-group">
        <button class="tier-btn" id="tier-d">D0</button>
        <div class="tier-bar">
          <button class="tier-btn" data-tier="1">1</button>
          <button class="tier-btn" data-tier="3">2</button>
          <button class="tier-btn" data-tier="5">3</button>
        </div>
        <button class="tier-btn" id="byok-btn">Z</button>
      </div>
    </div>
  </body></html>`, { url: 'https://www.gh555.com/qqqide/ai-panel/index.html', runScripts: 'outside-only' });
  const w = dom.window;
  const calls = [], toasts = [], ext = [], opened = [];
  w.qqqideQoast = { show: (m, o) => toasts.push({ m: m, o: o || {} }) };
  w.qqqideBridge = { shell: { openExternal: (u) => ext.push(u) } };
  w.open = (u) => { ext.push(u); return null; };   // 独立跑（无父窗 / 无壳层桥）时的兜底
  w.selectTier = (v) => calls.push(['selectTier', v]);
  w._dSetSelected = (on) => calls.push(['dSetSelected', !!on]);
  w._zSetOff = () => calls.push(['zSetOff']);
  w.qqqByok = { open: () => calls.push(['byokOpen']) };
  w.qqqActDoc = {
    slot: (id) => { calls.push(['slot', id]); return id === 'accel2027'; },
    card: (c) => { calls.push(['card', c && c.t]); return true; },
    notice: (id) => calls.push(['notice', id]),
  };
  w.qqqSd = {
    openDoc: (o) => { opened.push(o); return Promise.resolve({ ok: true }); },
  };
  w.document.getElementById('tier-d').addEventListener('click', () => calls.push(['legacyD']));
  w.document.getElementById('byok-btn').addEventListener('click', () => calls.push(['legacyZ']));
  w.eval(fs.readFileSync(DZ, 'utf8'));
  return { dom, w, calls, toasts, ext, opened };
}

test('DZ_CMD：每条指令落到原处理器；越界 / 未知指令 no-op', () => {
  const env = boot();
  try {
    const cmd = env.w.qqqDzSurface.cmd;
    assert.equal(typeof cmd, 'function', '必须导出 cmd（sd-surface 认的就是它）');

    cmd('tier', { v: 3 });
    assert.ok(env.calls.some((c) => c[0] === 'dSetSelected' && c[1] === false), '选档位必须让出 D');
    assert.ok(env.calls.some((c) => c[0] === 'zSetOff'), '选档位必须关 Z');
    assert.deepEqual(env.calls.filter((c) => c[0] === 'selectTier').pop(), ['selectTier', 3], '档位落到 selectTier');

    const before = env.calls.length;
    cmd('tier', { v: 9 });
    cmd('tier', {});
    assert.equal(env.calls.length, before, '越界档位必须 no-op');

    cmd('dline');
    assert.ok(env.calls.some((c) => c[0] === 'legacyD'), 'dline 落到原 D 按钮处理器');
    cmd('z');
    assert.ok(env.calls.some((c) => c[0] === 'legacyZ'), 'z 落到原 Z 按钮处理器');
    cmd('byok');
    assert.ok(env.calls.some((c) => c[0] === 'byokOpen'), 'byok 落到原 byok 弹层');

    cmd('toast', { s: '已切换', type: 'error' });
    assert.ok(env.toasts.some((t) => t.m === '已切换' && t.o.type === 'error'), 'toast 上屏');

    const n = env.calls.length, t = env.toasts.length, e = env.ext.length;
    cmd('nope', {});
    cmd('', {});
    cmd(null);
    assert.equal(env.calls.length, n, '未知指令零副作用');
    assert.equal(env.toasts.length, t);
    assert.equal(env.ext.length, e);
  } finally { env.w.close(); }
});

test('主窗能力：card / notice / doc / url 走 qqqActDoc / qqqSd / 壳层桥', async () => {
  const env = boot();
  try {
    const cmd = env.w.qqqDzSurface.cmd;
    cmd('card', { id: 'accel2027' });
    assert.ok(env.calls.some((c) => c[0] === 'slot' && c[1] === 'accel2027'), '按 id 开活动槽位卡');
    cmd('card', { card: { t: 'x' } });
    assert.ok(env.calls.some((c) => c[0] === 'card' && c[1] === 'x'), '直接画服务端回的卡');
    cmd('card', { id: 'gone' });
    assert.ok(env.toasts.some((t) => t.m === '活动已结束'), '槽位不在 → 如实上屏');

    cmd('notice', { id: 'n1' });
    assert.ok(env.calls.some((c) => c[0] === 'notice' && c[1] === 'n1'), 'notice 开通知中心并定位');

    cmd('doc', { url: 'https://www.gh555.com/static/qqqide/doc/accel2027/accel2027.json', id: 'accel2027' });
    await sleep(10);
    assert.equal(env.opened.length, 1, 'doc 开独立沙箱文档窗');
    assert.equal(env.opened[0].id, 'accel2027');

    cmd('url', { url: 'http://www.gh555.com/x' });
    assert.equal(env.ext.length, 0, '只放行 https 外链');
    cmd('url', { url: 'https://www.gh555.com/x' });
    assert.deepEqual(env.ext, ['https://www.gh555.com/x'], 'https 外链必须放行（有父窗就走壳层 openExternal）');
    assert.ok(/qqqideBridge\.shell\.openExternal/.test(fs.readFileSync(DZ, 'utf8')), '外链优先经壳层 openExternal，其次 window.open');
  } finally { env.w.close(); }
});

test('源码闸：tier 表面皮已下线 —— 面板里不得再有 dz 区文档挂载点与 sync 调用', () => {
  const dz = fs.readFileSync(DZ, 'utf8');
  assert.ok(!/createElement\('iframe'\)/.test(dz), 'dz 指令表禁再写 iframe 渲染');
  assert.ok(!/innerHTML/.test(dz), '禁 innerHTML（只 textContent）');
  assert.ok(!/DZ_SRC|SURFACE_ID|dz-doc|qqqActDoc\.fill/.test(dz), '表面皮挂载与活数源必须已删净（只留指令表）');
  assert.ok(/window\.qqqDzSurface = \{ cmd: dzCmd \}/.test(dz), '唯一出口 = { cmd }');

  const html = fs.readFileSync(PANEL_HTML, 'utf8');
  assert.ok(/<script src="dz-surface\.js"><\/script>/.test(html), 'AI 面板必须加载 dz-surface.js（指令表）');
  assert.ok(!/\.dz-doc/.test(html) && !/dz-doc-on/.test(html), 'dz-doc 挂载点样式必须已删（外观唯一真相 = 内置按钮）');
  // ★ 2027-01-02 实机坑：面板 CSS 少一道 restrain，横溢就直接长出 5px 竖滚动条（看着像 Send 右边一条子弹形阴影）
  assert.ok(/#btn-row\{[^}]*overflow-y:hidden/.test(html), '#btn-row 纵向必须显式 hidden（横溢不得变出竖滚动条）');

  const pi = fs.readFileSync(PANEL_INPUT, 'utf8');
  const bk = fs.readFileSync(BYOK, 'utf8');
  assert.ok(!/qqqDzSurface\.sync/.test(pi) && !/qqqDzSurface\.sync/.test(bk), '面板里已无表面皮活数可刷（sync 必须已删）');

  const strip = fs.readFileSync(STRIP, 'utf8');
  assert.ok(/surface: function \(id\)/.test(strip), '表面皮出口仍在（dline-card.js 用）');
  assert.ok(!/onSurface|_surfaceCbs|notifySurfaces/.test(strip), '表面皮订阅口必须已删（无订阅者）');

  const sd = fs.readFileSync(SD, 'utf8');
  assert.ok(/qqqDzSurface\.cmd/.test(sd), 'SD 会话的 dz 指令只经 qqqDzSurface.cmd 派');
});

test('服务端：不再下发 tier 皮（surfaces 只剩 dline；tier 文档源与签发件均已删）', () => {
  const cj = path.join(GAEA, 'web', 'static', 'qqqide', 'doc', 'campaigns.json');
  if (!fs.existsSync(cj)) return;   // 只有本机带 gaea 仓时才校验
  const j = JSON.parse(fs.readFileSync(cj, 'utf8'));
  const ids = (j.surfaces || []).map((s) => s && s.id);
  assert.equal(ids.indexOf('tier'), -1, 'campaigns.json 的 surfaces 不得再有 tier（dz 区外观回内置按钮）');
  assert.ok(ids.indexOf('dline') >= 0, 'dline 表面皮仍在（D 线兑换卡换脸）');
  assert.equal(fs.existsSync(path.join(GAEA, 'cf', 'qqqide', 'doc_src', 'tier')), false, 'tier 文档源必须已删');
  assert.equal(fs.existsSync(path.join(GAEA, 'web', 'static', 'qqqide', 'doc', 'tier')), false, 'tier 签发件必须已删');
});
