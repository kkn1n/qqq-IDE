// ci/tests/tts-mix.test.js — 朗读：语种切段 / 拉丁判语种 / 英文段净化 / 响度归一 / wav 合并（shell/tts.ts 纯函数）
// 语义锚：
//   ① langRuns：按文字系统切段——汉字 zh（同小句有假名 → ja）/ 假名 ja / 谚文 ko / 阿拉伯 ar / 西里尔 ru …
//              数字标点跟随所在段；拉丁段按停用词判语种；判不出才回落 hint（UI 语种）
//   ② normEn：词法前端 OOV = 整段报错（实测）；数字转英文词、驼峰拆词、生词逐字母
//   ③ boostLoudness：有效语音 RMS 抬到目标附近、峰值守上限（不削穿）
//   ④ mergeWavs：异采样率（zh 22050 / en 16000）合并 → 看齐最高率、段间 120ms 静音
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tts = require(path.join(__dirname, '.build', 'tts.cjs'));

test('langRuns: 中英混排切段（数字标点跟随所在段）', () => {
    const r = tts.langRuns('我们用 qqqide 开发，这个 API 很快。');
    assert.deepStrictEqual(r.map((s) => s.lang), ['zh', 'en', 'zh', 'en', 'zh']);
    assert.strictEqual(r[0].text, '我们用 ');
    assert.strictEqual(r[1].text, 'qqqide ');
    assert.strictEqual(r[2].text, '开发，这个 ');
    assert.strictEqual(r[3].text, 'API ');
    assert.strictEqual(r[4].text, '很快。');
});

test('langRuns: 纯数字 / 纯标点 → 无段（上层回落提示语种）', () => {
    assert.deepStrictEqual(tts.langRuns('2026'), []);
    assert.deepStrictEqual(tts.langRuns('…… ！'), []);
    const n = tts.langRuns('2026 年 12 月');
    assert.strictEqual(n.length, 1);
    assert.strictEqual(n[0].lang, 'zh');
});

test('langRuns: 五语种混排 → zh / ja / ko / en / ar 各归各段', () => {
    const r = tts.langRuns('今天我们聊三件事：まず日本語のテスト、그다음 한국어, and finally English, ثم العربية.');
    assert.deepStrictEqual(r.map((s) => s.lang), ['zh', 'ja', 'ko', 'en', 'ar']);
    assert.strictEqual(r[1].text, 'まず日本語のテスト、');
    // 同小句有假名 → 汉字并入 ja
    const ja = tts.langRuns('日本語のテスト');
    assert.deepStrictEqual(ja.map((s) => s.lang), ['ja']);
    // 同句含拉丁词 → 英文另起一段（不再整段吞掉）
    const mix = tts.langRuns('これは test です');
    assert.deepStrictEqual(mix.map((s) => s.lang), ['ja', 'en', 'ja']);
});

test('langRuns: 拉丁语种靠停用词判（法/德/西），判不出回落 hint', () => {
    assert.strictEqual(tts.detectLatinLang('Bonjour le monde, comment allez vous'), 'fr');
    assert.strictEqual(tts.detectLatinLang('Der Hund ist nicht da'), 'de');
    assert.strictEqual(tts.detectLatinLang('El gato está en la casa'), 'es');
    assert.strictEqual(tts.detectLatinLang('The cat is on the mat'), 'en');
    assert.strictEqual(tts.detectLatinLang('qqqide', 'zh'), 'en');
    // 单字母不当停用词（pt «e»）——否则「Xeon E5」会落到葡语声音
    assert.strictEqual(tts.detectLatinLang('Xeon E5', 'zh'), 'en');
    assert.strictEqual(tts.detectLatinLang('A 100', 'zh'), 'en');
    assert.strictEqual(tts.detectLatinLang('bonjour à tous', 'fr'), 'fr');
    const seg = tts.langRuns('Der Hund ist nicht da.');
    assert.deepStrictEqual(seg.map((s) => s.lang), ['de']);
});

test('langRuns: । ॥（U+0964/0965）是中性句读，不单独切出 hi 段', () => {
    // 回归：旁遮普语句尾的 । 落在天城文区块 → 单独切出 1 个字的 hi 段（多起一次进程、声音换人）
    const r = tts.langRuns('ਸਤ ਸ੍ਰੀ ਅਕਾਲ। ਅੱਜ ਮੌਸਮ ਵਧੀਆ ਹੈ।');
    assert.deepStrictEqual(r.map((s) => s.lang), ['pa']);
    assert.strictEqual(r[0].text.includes('।'), true, '句读要跟着原段走');
});

test('detectLatinLang: 表格 / 语种代码碎片不误判成外语（ca/es 回归）', () => {
    // 真实踩到的串（朗读文本里的「每行预期选声」表格）：3 个停用词命中 / 18 个词 → 曾判成 ca
    const t = 'en，supertonic。4 / 5，ja / ko，supertonic。6 / 7，ar / hi，supertonic。8 / 11 / 12，de / fr / vi，supertonic。9 / 13，el / uk，supertonic。10，th，eSpeak th（';
    assert.strictEqual(tts.detectLatinLang(t, 'zh'), 'en');
    assert.strictEqual(tts.detectLatinLang('zh/en，Supertonic', 'zh'), 'en');
});

test('langRuns: 西里尔 / 阿拉伯 细分（uk、fa、ur）', () => {
    assert.deepStrictEqual(tts.langRuns('Привіт, як справи').map((s) => s.lang), ['uk']);
    assert.deepStrictEqual(tts.langRuns('Привет как дела').map((s) => s.lang), ['ru']);
    assert.deepStrictEqual(tts.langRuns('سلام چطوری').map((s) => s.lang), ['fa']);
    assert.deepStrictEqual(tts.langRuns('مرحبا بالعالم').map((s) => s.lang), ['ar']);
});

test('normEn: 数字转英文词 / 小数 / 千分位', () => {
    assert.strictEqual(tts.normEn('240', null), 'two hundred forty');
    assert.strictEqual(tts.normEn('2026', null), 'two thousand twenty six');
    assert.strictEqual(tts.normEn('3.14', null), 'three point one four');
    assert.strictEqual(tts.normEn('1,234', null), 'one thousand two hundred thirty four');
});

test('normEn: 驼峰拆词 / 生词逐字母 / 收词原样', () => {
    const lex = new Set(['use', 'effect', 'state', 'panel', 'speak', 'hello', 'q', 'i', 'd', 'e', 'j', 's', 'o', 'n']);
    assert.strictEqual(tts.normEn('useEffect', lex), 'use Effect');
    assert.strictEqual(tts.normEn('hello', lex), 'hello');
    assert.strictEqual(tts.normEn('qqqide', lex), 'q q q i d e');
    assert.strictEqual(tts.normEn('js', lex), 'j s');
    assert.strictEqual(tts.normEn('useEffect', null), 'useEffect');
    assert.strictEqual(tts.normEn('panel-speak.js', lex), 'panel-speak.j s');
});

test('boostLoudness: 有效语音 RMS 抬到目标附近，峰值守上限', () => {
    const sr = 22050;
    const n = sr;
    const s = new Int16Array(n);
    for (let i = 0; i < n; i++) s[i] = Math.round(Math.sin(i / sr * 2 * Math.PI * 220) * 2000);
    const rms0 = Math.sqrt(s.reduce((a, v) => a + v * v, 0) / n);
    tts.boostLoudness(s, sr);
    let peak = 0, sq = 0;
    for (let i = 0; i < n; i++) { const a = Math.abs(s[i]); if (a > peak) peak = a; sq += s[i] * s[i]; }
    const rms1 = Math.sqrt(sq / n);
    assert.ok(rms1 > rms0 * 2.5, '有效语音应显著抬升：' + rms0 + ' → ' + rms1);
    assert.ok(peak <= Math.round(32768 * Math.pow(10, -0.59 / 20)), '峰值不得超过上限：' + peak);
    assert.ok(rms1 > 32768 * Math.pow(10, -14 / 20), '抬升后 RMS 应达 −14 dBFS 以上：' + rms1);
});

test('readWav / writeWav16 往返 + mergeWavs 异采样率拼接（段间 120ms 静音）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqq-tts-'));
    try {
        const mk = (sr, secs) => {
            const s = new Int16Array(Math.round(sr * secs));
            for (let i = 0; i < s.length; i++) s[i] = Math.round(Math.sin(i / sr * 2 * Math.PI * 300) * 6000);
            const f = path.join(dir, 'p' + sr + '.wav');
            tts.writeWav16(f, sr, s);
            return f;
        };
        const a = mk(22050, 0.5), b = mk(16000, 0.5);
        const wa = tts.readWav(a), wb = tts.readWav(b);
        assert.strictEqual(wa.sr, 22050);
        assert.strictEqual(wa.samples.length, Math.round(22050 * 0.5));
        assert.strictEqual(wb.sr, 16000);

        const out = path.join(dir, 'm.wav');
        assert.strictEqual(tts.mergeWavs([a, b], out), true);
        const w = tts.readWav(out);
        const gap = Math.round(22050 * 0.12);
        assert.strictEqual(w.sr, 22050, '合并采样率看齐最高');
        assert.strictEqual(w.samples.length, wa.samples.length + Math.round(16000 * 0.5 * 22050 / 16000) + gap, '长度 = 两段之和 + 段间静音');
        let peak = 0;
        for (let i = 0; i < w.samples.length; i++) peak = Math.max(peak, Math.abs(w.samples[i]));
        assert.ok(peak > 0, '合并结果不得是静音');
        let gmax = 0;
        for (let i = wa.samples.length; i < wa.samples.length + gap; i++) gmax = Math.max(gmax, Math.abs(w.samples[i]));
        assert.strictEqual(gmax, 0, '段间应是静音');
    } finally {
        for (const f of fs.readdirSync(dir)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) { } }
        try { fs.rmdirSync(dir); } catch (_) { }
    }
});

test('speedFactor: 后台下载前的速度预测（只有 kokoro 需预测，按在用模型的基准 rtf 折算）', () => {
    // kokoro ← piper-zh 3.14 · piper-en 4.91 · supertonic 5.0
    assert.strictEqual(tts.speedFactor('kokoro', 'vits', 'zh'), 3.14);
    assert.strictEqual(tts.speedFactor('kokoro', 'vits', 'en'), 4.91);
    assert.strictEqual(tts.speedFactor('kokoro', 'supertonic', 'en'), 5.0);
    // 不预测（直接放行）：supertonic 目标 / espeak 源
    assert.strictEqual(tts.speedFactor('supertonic', 'vits', 'en'), 0);
    assert.strictEqual(tts.speedFactor('kokoro', 'espeak', 'zh'), 0);
    // 闸值 = 1.5（2027-01-02 从 1.0 放宽：基准文本只 ~10s 音频，启动开销把 rtf 拉高，长块实际比闸值快）
    assert.strictEqual(tts.RTF_MAX, 1.5);
    // 本机（piper-zh 基准 0.706）→ 预测 kokoro 2.22 > 1.5 → 仍不下 176MB
    assert.ok(0.706 * tts.speedFactor('kokoro', 'vits', 'zh') > tts.RTF_MAX);
    // 基准 0.45 的机器（kokoro ≈ 1.41 ≤ 1.5）→ 允许下载，装完再由速度闸实测复核
    assert.ok(0.45 * tts.speedFactor('kokoro', 'vits', 'zh') <= tts.RTF_MAX);
    // 快 3 倍的机器（基准 0.24）→ 预测 0.75 ≤ 1.5 → 允许下载
    assert.ok(0.24 * tts.speedFactor('kokoro', 'vits', 'zh') <= tts.RTF_MAX);
});
