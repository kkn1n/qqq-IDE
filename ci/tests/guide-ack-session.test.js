// ci/tests/guide-ack-session.test.js — 引导确认回合的会话落盘铁律（2026-10-29 根治回归守卫）。
// 背景：连发两次引导必中断——确认回复被当普通 assistant 消息写回会话，但它带不回思维链；
//   下一次携带 tools 的请求里，本轮在飞链上缺 reasoning 的 assistant 消息会被上游判 400
//   「reasoning_content must be passed back」。旧实现还把确认指令 pop 掉 → 用户引导原话从上下文消失。
// 三条钉子：① 确认指令只在请求副本（禁写 conversation）；② 引导原文以 [GUIDE] 用户消息永久入会话；
//   ③ 确认回复只有带 reasoning（或思维关档）才入会话；④ auto-repair 预算按次数计而非一击即死。
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const R = path.join(__dirname, '..', '..');
const LOOP = fs.readFileSync(path.join(R, 'server-app', 'ai-panel', 'agent-loop.js'), 'utf8');
const GW = fs.readFileSync(path.join(R, 'server-app', 'ai-panel', 'agent-gateway.js'), 'utf8');
const EXEC = fs.readFileSync(path.join(R, 'server-app', 'ai-panel', 'agent-exec.js'), 'utf8');

function ackBlock() {
  const s = LOOP.indexOf("self._log('⚡ guide ack round: '");
  const e = LOOP.indexOf('// 确认回合结束 → 恢复被延迟的最终回复（若有）', s);
  assert.ok(s > -1 && e > s, '找不到引导确认回合代码段');
  return LOOP.slice(s, e);
}

test('引导确认回合：确认指令只活在请求副本（禁写会话）', () => {
  const seg = ackBlock();
  assert.ok(seg.indexOf('self.conversation.concat(') > -1, '确认回合必须用 conversation.concat 临时视图');
  assert.ok(seg.indexOf('content: _ackPrompt') !== -1, '缺失确认指令装载');
  // 禁把 _ackPrompt 直接 push 进 conversation
  assert.ok(!/conversation\.push\(\{[^}]*_ackPrompt/.test(seg), '确认指令禁写入 conversation（否则硬指令永久污染上下文）');
});

test('引导确认回合：引导原文以 [GUIDE] 用户消息永久入会话（_injected → 恢复渲染引导块）', () => {
  const seg = ackBlock();
  // 对象形态守恒（变量名可重构：内联字面量或 _guideMsg 均可，字段与值必须逐字如此）
  const shape = /\{ role: 'user', content: '\[GUIDE\] ' \+ _guideText, _injected: true/;
  assert.ok(shape.test(seg), "引导原文必须以 { role:'user', content:'[GUIDE] '+_guideText, _injected:true } 形态存在");
  assert.ok(/self\.conversation\.push\(\s*_guideMsg\s*\)/.test(seg) || /self\.conversation\.push\(\{\s*role: 'user', content: '\[GUIDE\] '/.test(seg),
    '引导原文必须 push 进 self.conversation');
  assert.ok(seg.indexOf('self.conversation.pop()') === -1, '确认回合禁再 pop 会话（原实现 pop 掉原文 = 引导语义丢失）');
});

test('引导确认回合：确认回复仅在带 reasoning（或思维关档）时入会话', () => {
  const seg = ackBlock();
  assert.ok(seg.indexOf('_ackResp.reasoning_content || !_thinkOn') > -1, '确认回复入会话必须以 reasoning 或关档为前提');
  assert.ok(seg.indexOf("var _thinkOn = !!(tier && tier.thinking && tier.thinking.type !== 'disabled');") > -1, '缺失思维开关判定');
  // 禁无条件写入（旧回潮形态：push 里直接挂 reasoning || undefined 就完事）
  assert.ok(!/conversation\.push\(\{ role: 'assistant', content: _cleanAck, _guideAck: true, _guideText: _guideText/.test(seg), '禁回潮到无条件写入确认回复');
});

test('引导确认后：下一间 house 请求副本追续行指令（不写会话 · 防确认即完结）', () => {
  // 背景：确认回复入会话后请求尾 = assistant，模型常把「确认」当最终答复 → 纯文本收尾被同一条
  //   final 判据当场收掉楼层（全库 313 例 22 例，q297 f95 典型）。修法（方案 A，2026-12-26）：
  //   确认回复入会话分支置 _guideResumeHint → 下一间 house 调用用 conversation.concat 临时视图
  //   尾追一条 user 续行指令，拿到 response 才清；禁写 conversation。
  assert.ok(LOOP.indexOf('var _guideResumeHint = false;') > -1, '缺失 _guideResumeHint 声明（每层楼局部）');
  const pushIdx = LOOP.indexOf("_guideAck: true, _floor: self._ctx.totalFloors, reasoning_content: _ackResp.reasoning_content || undefined });");
  assert.ok(pushIdx > -1, '找不到确认回复入会话 push');
  assert.ok(LOOP.slice(pushIdx, pushIdx + 200).indexOf('_guideResumeHint = true;') > -1, '确认回复入会话后必须置 _guideResumeHint = true');
  const callIdx = LOOP.indexOf('var response = await self._callGateway(_cwView, {');
  assert.ok(callIdx > -1, 'house 调用必须传 _cwView（禁直接 self.conversation）');
  const seg = LOOP.slice(callIdx - 600, callIdx + 500);
  assert.ok(seg.indexOf("content: '[GUIDE ACK] ") > -1, '续行指令缺失');
  assert.ok(seg.indexOf('_cwView = self.conversation.concat(') > -1, '续行指令必须走 conversation.concat 临时视图（禁写会话）');
  assert.ok(seg.indexOf('if (response) _guideResumeHint = false;') > -1, '拿到响应后必须清标记（一次性）');
  // 续行指令不得单独 push 进会话（会话零改动）
  assert.ok(LOOP.indexOf("conversation.push({ role: 'user', content: '[GUIDE ACK]") === -1, '续行指令禁写入 conversation');
});

test('auto-repair：预算按次数计（非一击即死）+ 推理真因先做非破坏修复', () => {
  assert.ok(GW.indexOf('self._lastUpstreamErrorText = String(msg ||') > -1, '网关必须留上游 400 原文（auto-repair 分真因依据）');
  assert.ok(EXEC.indexOf('_repairReasoninglessAssistants = function') > -1, '缺失 _repairReasoninglessAssistants');
  assert.ok(LOOP.indexOf('(opts._repairCount || 0) < 3') > -1, 'auto-repair 预算必须为计数上限 3');
  assert.ok(!/opts\._repairAttempted\s*=/.test(LOOP), '禁回潮到一击即死布尔 _repairAttempted（旧赋值形态）');
});
