// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// tts.ts — 朗读（离线 TTS）
//   · 引擎 = sherpa-onnx 离线命令行（kokoro / supertonic / vits 共用）+ eSpeak NG（python ctypes 调 DLL）
//   · 模型 = 全部按需下载（{engines}/tts/models/<id>/）；基础包不含任何模型
//   · 语种 = langRuns() 按文字系统切段（汉字/假名/谚文/阿拉伯/西里尔/天城…）+ 拉丁停用词判语种
//   · 选声 = 同一语种按 tier：kokoro(0) → supertonic(1) → vits(2) → espeak(3)
//            先用已装的最好的；缺更好的 → 静默后台补（下次点击自动换）
//   · 响度 = 合成后统一归一 + 限幅（朗读音量固定，不跟设置主音量）
// ============================================================================

import { ipcMain, BrowserWindow, net } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { enginesRoot, getComponentBin } from './component-checker';
import { QzSpawn } from './qz-spawn';
import { synthKey, TtsCache } from './tts-cache';

// 朗读资产只走 ¥0 自出源（与安装包同一链）：dlcn（老轻量，反代 R2 + 盘缓存）→ dl.gh555.com（R2 自定义域，出口免费）
// → dl.qqqide.com（老轻量第二域名）。cdn.gh555.com 是付费边缘（0.24 元/GB 外网 + 回源），400MB 级资产禁走它。
const TTS_BASES = ['https://dlcn.gh555.com/tts', 'https://dl.gh555.com/tts', 'https://dl.qqqide.com/tts'];
function ttsAsset(rel: string): string[] { return TTS_BASES.map(b => `${b}/${rel}`); }
const RELEASE = 'https://github.com/k2-fsa/sherpa-onnx/releases/download';
const SHERPA_VER = '2.0.4';
const ENGINE_ARCHIVE = `sherpa-onnx-v${SHERPA_VER}-win-x64-shared-MD-Release.tar.bz2`;
const ENGINE_URLS = [...ttsAsset(`engine/${ENGINE_ARCHIVE}`), `${RELEASE}/v${SHERPA_VER}/${ENGINE_ARCHIVE}`];
const ENGINE_BINARIES = ['sherpa-onnx-offline-tts.exe', 'onnxruntime.dll', 'onnxruntime_providers_shared.dll'];
const UPSTREAM_MODEL_BASE = `${RELEASE}/tts-models`;

// ── 模型定义 ──
type ModelKind = 'vits' | 'kokoro' | 'supertonic' | 'espeak';

interface FileSpec { name: string; urls: string[]; size?: number }

interface ModelDef {
    id: string;
    kind: ModelKind;
    tier: number;           // 同语种优先级（小者先）
    langs: string[];
    archive?: string;
    urls?: string[];
    extras?: { name: string; urls: string[] }[];
    files?: FileSpec[];
    sid?: number;
}

const HF_KOKORO = [
    'https://hf-mirror.com/csukuangfj/kokoro-int8-multi-lang-v1_1/resolve/main',
    'https://huggingface.co/csukuangfj/kokoro-int8-multi-lang-v1_1/resolve/main',
];
const HF_SUPER = [
    'https://hf-mirror.com/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/resolve/main',
    'https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/resolve/main',
];

function _files(relDir: string, bases: string[], list: [string, string, number][]): FileSpec[] {
    return list.map(([name, remote, size]) => ({
        name: name,
        urls: [...ttsAsset(`${relDir}/${name}`), ...bases.map(b => `${b}/${remote}`)],
        size: size,
    }));
}

// Kokoro v1.1-zh int8（Apache-2.0）：中英双语一个声音（103 音色，24kHz）
const KOKORO_FILES: FileSpec[] = _files('models/kokoro', HF_KOKORO, [
    ['model.onnx', 'model.int8.onnx', 114261456],
    ['voices.bin', 'voices.bin', 53790720],
    ['tokens.txt', 'tokens.txt', 1111],
    ['lexicon-us-en.txt', 'lexicon-us-en.txt', 5956885],
    ['lexicon-zh.txt', 'lexicon-zh.txt', 2122145],
    ['phone-zh.fst', 'phone-zh.fst', 88630],
    ['date-zh.fst', 'date-zh.fst', 59154],
    ['number-zh.fst', 'number-zh.fst', 64482],
]);

// Supertonic 3 int8：31 语种（日/韩/阿/德/法/西/俄/越…），7 个文件 145MB
const SUPER_LANGS = ['en', 'ko', 'ja', 'ar', 'bg', 'cs', 'da', 'de', 'el', 'es', 'et', 'fi', 'fr', 'hi', 'hr',
    'hu', 'id', 'it', 'lt', 'lv', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'sv', 'tr', 'uk', 'vi'];
const SUPER_FILES: FileSpec[] = _files('models/supertonic', HF_SUPER, [
    ['duration_predictor.int8.onnx', 'duration_predictor.int8.onnx', 3700147],
    ['text_encoder.int8.onnx', 'text_encoder.int8.onnx', 36416150],
    ['vector_estimator.int8.onnx', 'vector_estimator.int8.onnx', 78400833],
    ['vocoder.int8.onnx', 'vocoder.int8.onnx', 25991073],
    ['tts.json', 'tts.json', 8253],
    ['unicode_indexer.bin', 'unicode_indexer.bin', 262144],
    ['voice.bin', 'voice.bin', 517168],
]);

// eSpeak NG：114 个字典（≈110 个现实语种），兜底
const ESPEAK_VOICES = ('af am an ar as az ba be bg bn bpy bs ca chr cmn cs cv cy da de el en eo es et eu fa fi fr ga gd gn grc gu '
    + 'hak haw he hi hr ht hu hy ia id io is it ja jbo ka kk kl kn ko kok ku ky la lb lfn lt lv mi mk ml mr ms mt mto my nci '
    + 'ne nl no nog om or pa pap piqd pl pt py qdb qu quc qya ro ru sd shn si sjn sk sl smj sq sr sv sw ta te th ti tk tn tr '
    + 'tt ug uk ur uz vi yue').split(' ');
const ESPEAK_WHEEL_URLS = [
    ...ttsAsset('models/espeak/espeakng_loader.whl'),
    'https://files.pythonhosted.org/packages/9d/ed/a3d872fbad4f3a3f3db0e8c31768ab14e77cd77306de16b8b20b1e1df7ea/espeakng_loader-0.2.4-py3-none-win_amd64.whl',
    'https://pypi.tuna.tsinghua.edu.cn/packages/9d/ed/a3d872fbad4f3a3f3db0e8c31768ab14e77cd77306de16b8b20b1e1df7ea/espeakng_loader-0.2.4-py3-none-win_amd64.whl',
];

const MODELS: ModelDef[] = [
    {
        id: 'zh', kind: 'vits', tier: 2, langs: ['zh'], archive: 'vits-piper-zh_CN-chaowen-medium-int8',
        urls: [...ttsAsset('models/vits-piper-zh_CN-chaowen-medium-int8.tar.bz2'), `${UPSTREAM_MODEL_BASE}/vits-piper-zh_CN-chaowen-medium-int8.tar.bz2`],
    },
    {
        id: 'en', kind: 'vits', tier: 2, langs: ['en'], archive: 'vits-piper-en_US-amy-low',
        urls: [...ttsAsset('models/vits-piper-en_US-amy-low.tar.bz2'), `${UPSTREAM_MODEL_BASE}/vits-piper-en_US-amy-low.tar.bz2`],
        extras: [{ name: 'lexicon.txt', urls: [...ttsAsset('models/lexicon-en-us.txt'), `${UPSTREAM_MODEL_BASE}/lexicon-en-us.txt`] }],
    },
    { id: 'kokoro', kind: 'kokoro', tier: 0, langs: ['zh', 'en'], files: KOKORO_FILES, sid: 3 },
    { id: 'supertonic', kind: 'supertonic', tier: 1, langs: SUPER_LANGS, files: SUPER_FILES, sid: 0 },
    { id: 'espeak', kind: 'espeak', tier: 3, langs: [], files: [{ name: 'espeakng_loader.whl', urls: ESPEAK_WHEEL_URLS, size: 9437292 }] },
];

function _espeakVoice(lang: string): string { return lang === 'zh' ? 'cmn' : lang; }
function _isEspeakLang(lang: string): boolean { return ESPEAK_VOICES.indexOf(_espeakVoice(lang)) >= 0; }

function _installRank(m: ModelDef): number {
    if (m.kind === 'vits') return 0;
    if (m.kind === 'espeak') return 1;
    if (m.kind === 'supertonic') return 2;
    return 3;
}

// ── 模型文件定位 ──
interface ModelFiles { model: string; tokens: string; lexicon?: string; fsts: string[]; }

function _broadcast(channel: string, payload: any): void {
    try {
        for (const w of BrowserWindow.getAllWindows()) {
            if (!w.isDestroyed() && !w.webContents.isDestroyed()) {
                try { w.webContents.send(channel, payload); } catch { /* ignore */ }
            }
        }
    } catch { /* ignore */ }
}

function _rmrf(p: string): void {
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ }
}

function _walkFiles(dir: string, depth: number, out: string[]): void {
    if (depth > 3) return;
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) _walkFiles(p, depth + 1, out);
        else out.push(p);
    }
}

function _scanModel(dir: string): ModelFiles | null {
    if (!fs.existsSync(dir)) return null;
    const files: string[] = [];
    _walkFiles(dir, 0, files);
    let model = '', tokens = '', lexicon = '', biggest = -1;
    const fsts: string[] = [];
    for (const p of files) {
        const n = path.basename(p).toLowerCase();
        if (n.endsWith('.onnx')) {
            let sz = 0;
            try { sz = fs.statSync(p).size; } catch { /* ignore */ }
            if (sz > biggest) { biggest = sz; model = p; }
        } else if (n === 'tokens.txt' && !tokens) {
            tokens = p;
        } else if (n.startsWith('lexicon') && n.endsWith('.txt') && !lexicon) {
            lexicon = p;
        } else if (n.endsWith('.fst')) {
            fsts.push(p);
        }
    }
    if (!model || !tokens) return null;
    const rank = (p: string): number => {
        const n = path.basename(p).toLowerCase();
        return n.indexOf('phone') === 0 ? 0 : n.indexOf('date') === 0 ? 1 : n.indexOf('number') === 0 ? 2 : 3;
    };
    fsts.sort((a, b) => rank(a) - rank(b));
    return { model, tokens, lexicon: lexicon || undefined, fsts };
}

interface KokoroFiles { model: string; voices: string; tokens: string; lexicon: string; fsts: string[] }

function _kokoroFiles(dir: string): KokoroFiles | null {
    const f = (n: string): string => path.join(dir, n);
    const model = f('model.onnx'), voices = f('voices.bin'), tokens = f('tokens.txt');
    const lxEn = f('lexicon-us-en.txt'), lxZh = f('lexicon-zh.txt');
    for (const p of [model, voices, tokens, lxEn, lxZh]) { if (!fs.existsSync(p)) return null; }
    const fsts = ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst'].map(f).filter(p => fs.existsSync(p));
    return { model, voices, tokens, lexicon: lxEn + ',' + lxZh, fsts };
}

interface SuperFiles { duration: string; encoder: string; vector: string; vocoder: string; json: string; indexer: string; voice: string }

function _superFiles(dir: string): SuperFiles | null {
    const f = (n: string): string => path.join(dir, n);
    const s: SuperFiles = {
        duration: f('duration_predictor.int8.onnx'), encoder: f('text_encoder.int8.onnx'),
        vector: f('vector_estimator.int8.onnx'), vocoder: f('vocoder.int8.onnx'),
        json: f('tts.json'), indexer: f('unicode_indexer.bin'), voice: f('voice.bin'),
    };
    for (const p of [s.duration, s.encoder, s.vector, s.vocoder, s.json, s.indexer, s.voice]) {
        if (!fs.existsSync(p)) return null;
    }
    return s;
}

function _wavDurationMs(file: string): number {
    try {
        const size = fs.statSync(file).size;
        const fd = fs.openSync(file, 'r');
        const hdr = Buffer.alloc(16);
        fs.readSync(fd, hdr, 0, 12, 0);
        if (hdr.toString('ascii', 0, 4) !== 'RIFF') { fs.closeSync(fd); return 0; }
        let pos = 12, sampleRate = 0, channels = 0, bits = 0, dataBytes = 0;
        while (pos + 8 <= size) {
            fs.readSync(fd, hdr, 0, 8, pos);
            const id = hdr.toString('ascii', 0, 4);
            const sz = hdr.readUInt32LE(4);
            if (id === 'fmt ') {
                const fmt = Buffer.alloc(Math.min(Math.max(sz, 16), 40));
                fs.readSync(fd, fmt, 0, fmt.length, pos + 8);
                channels = fmt.readUInt16LE(2);
                sampleRate = fmt.readUInt32LE(4);
                bits = fmt.readUInt16LE(14);
            } else if (id === 'data') {
                dataBytes = Math.min(sz, size - (pos + 8));
                break;
            }
            pos += 8 + sz + (sz & 1);
        }
        fs.closeSync(fd);
        if (!sampleRate || !channels || !bits) return 0;
        return Math.round(dataBytes / (sampleRate * channels * (bits / 8)) * 1000);
    } catch { return 0; }
}

// 并发上限：一段文字可能切出十几段，不能一口气起十几个进程（每个都要真加载模型）
async function _mapLimit<T, R>(items: T[], limit: number, fn: (it: T) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        for (;;) {
            const i = next++;
            if (i >= items.length) return;
            out[i] = await fn(items[i]);
        }
    };
    const ws: Promise<void>[] = [];
    for (let k = 0; k < Math.min(limit, items.length); k++) ws.push(worker());
    await Promise.all(ws);
    return out;
}

// ── 语种切段 ──
export interface LangSeg { lang: string; text: string }

function _scriptOf(cp: number): string {
    // । ॥（U+0964/0965）是天城文区块里的「句号」，旁遮普、印地等共用 → 判中性标点，跟着上一段走
    if (cp === 0x0964 || cp === 0x0965) return '';
    if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x31f0 && cp <= 0x31ff)) return 'kana';
    if ((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f)) return 'hangul';
    if ((cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x2ebef)) return 'han';
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0xd6)
        || (cp >= 0xd8 && cp <= 0xf6) || (cp >= 0xf8 && cp <= 0x24f) || (cp >= 0x1e00 && cp <= 0x1eff)) return 'latin';
    if (cp >= 0x400 && cp <= 0x52f) return 'cyrillic';
    if ((cp >= 0x600 && cp <= 0x6ff) || (cp >= 0x750 && cp <= 0x77f) || (cp >= 0x8a0 && cp <= 0x8ff)
        || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfeff)) return 'arabic';
    if (cp >= 0x590 && cp <= 0x5ff) return 'hebrew';
    if (cp >= 0x370 && cp <= 0x3ff) return 'greek';
    if (cp >= 0x900 && cp <= 0x97f) return 'devanagari';
    if (cp >= 0xe00 && cp <= 0xe7f) return 'thai';
    if (cp >= 0xe80 && cp <= 0xeff) return 'lao';
    if (cp >= 0x530 && cp <= 0x58f) return 'armenian';
    if ((cp >= 0x10a0 && cp <= 0x10ff) || (cp >= 0x2d00 && cp <= 0x2d2f)) return 'georgian';
    if ((cp >= 0x1200 && cp <= 0x139f)) return 'ethiopic';
    if (cp >= 0x1000 && cp <= 0x109f) return 'myanmar';
    if (cp >= 0x1780 && cp <= 0x17ff) return 'khmer';
    if (cp >= 0xd80 && cp <= 0xdff) return 'sinhala';
    if (cp >= 0xb80 && cp <= 0xbff) return 'tamil';
    if (cp >= 0xc00 && cp <= 0xc7f) return 'telugu';
    if (cp >= 0xc80 && cp <= 0xcff) return 'kannada';
    if (cp >= 0xd00 && cp <= 0xd7f) return 'malayalam';
    if (cp >= 0xa80 && cp <= 0xaff) return 'gujarati';
    if (cp >= 0xa00 && cp <= 0xa7f) return 'gurmukhi';
    if (cp >= 0x980 && cp <= 0x9ff) return 'bengali';
    if (cp >= 0xb00 && cp <= 0xb7f) return 'oriya';
    return '';
}

const _SCRIPT_LANG: Record<string, string> = {
    kana: 'ja', hangul: 'ko', hebrew: 'he', greek: 'el', devanagari: 'hi', thai: 'th', lao: 'lo',
    armenian: 'hy', georgian: 'ka', ethiopic: 'am', myanmar: 'my', khmer: 'km', sinhala: 'si',
    tamil: 'ta', telugu: 'te', kannada: 'kn', malayalam: 'ml', gujarati: 'gu', gurmukhi: 'pa',
    bengali: 'bn', oriya: 'or',
};

function _isClausePunct(c: number): boolean {
    return c === 0x3002 || c === 0xff0c || c === 0x3001 || c === 0xff01 || c === 0xff1f || c === 0xff1b
        || c === 0xff1a || c === 0x21 || c === 0x3f || c === 0x3b || c === 0x3a || c === 0x2c
        || c === 0x2e || c === 0x0a || c === 0x300b || c === 0x300d;
}

function _normLang(l: string): string {
    const s = String(l || '').trim().toLowerCase().replace(/_/g, '-');
    if (!s) return '';
    return s.split('-')[0];
}

// 拉丁字母多语种：停用词打分（同脚本 → 只能靠常用词）
const _LATIN_STOP: Record<string, string> = {
    en: 'the and is are was were of to in that it for on with as this be you he she they we not at by from but have has had '
        + 'will would can could should their there what when which who how all any more most other some such only own same so '
        + 'than too very just also about into over after before between because if or him her his its our your my me do does '
        + 'did done been being a i',
    fr: 'le la les des du un une et est sont pour dans que qui avec sur pas plus par mais ou comme leur leurs nous vous ils '
        + 'elles je tu cette ces aux au ce il elle avoir fait être aussi bien dont entre sous vers chez sans très tout tous '
        + 'toute quand alors donc',
    de: 'der die das und ist sind nicht ein eine einen einem einer mit von zu auf für im am aus bei nach wie aber auch wir '
        + 'sie ich du er es hat haben wird werden kann dass den dem des sich noch nur über unter zwischen durch gegen ohne '
        + 'sehr mehr schon wenn dann als',
    es: 'el la los las que y en un una por para con no se su sus es son está están este esta estos estas como pero más muy '
        + 'lo le les ha han del al fue ser hay cuando donde también sobre entre hasta desde todo todos',
    pt: 'os as de do da dos das que e em um uma por para com não se seu sua ao é são está estão este esta como mas mais '
        + 'muito foi ser tem têm quando onde também sobre entre até desde todo todos',
    it: 'il lo la gli le di della dei delle che e è un una per con non si sono questo questa come ma più molto nel nella '
        + 'da del al anche se quando dove essere stato ha hanno',
    nl: 'de het een en van is dat niet op te met voor zijn er ook als maar om bij door naar uit dan nog wel wordt worden '
        + 'heeft hebben kan kunnen dit deze',
    sv: 'och att det som en på är av för med till den har inte om ett men var jag sig från eller också efter under mellan '
        + 'utan mycket alla',
    da: 'og at det som en på er af for med til den har ikke om et men var jeg sig fra eller også efter under mellem uden '
        + 'meget alle',
    no: 'og at det som en på er av for med til den har ikke om et men var jeg seg fra eller også etter under mellom uten '
        + 'mye alle',
    fi: 'ja on ei se että hän oli ovat mutta kun niin myös minä sinä me te he tämä tuo nämä ne jos joka jotka kanssa '
        + 'ilman jälkeen ennen hyvin paljon kaikki',
    pl: 'i w na nie się z do jest że to jak ale po od za przez dla są był było być ma mają tak tylko jeszcze już bardzo '
        + 'wszystko oraz',
    cs: 'a v na se je že to s z do pro jako ale po od za jsou byl bylo být má mají tak jen ještě už velmi vše nebo',
    tr: 've bir bu da de için ile çok ne değil var yok olarak gibi daha sonra kadar ama veya her kendi',
    vi: 'của và các là có không được một những người này đã cho trong với để khi từ đến nhưng hoặc rất nhiều cũng như về',
    id: 'dan yang di ini itu dengan untuk dari ke dalam pada adalah tidak akan bisa ada juga atau karena sudah telah '
        + 'sebagai oleh',
    ro: 'și în de la cu pe nu este sunt un o din pentru care ca mai dar sau foarte toate acest această',
    hu: 'és a az hogy nem is egy van vannak de ha csak már még mint vagy ez ezt azt minden nagyon',
    sk: 'a v na sa je že to s z do pre ako ale po od za sú bol bolo byť má majú tak len ešte už veľmi',
    hr: 'i u na se je da to s za od do su bio bila biti ima imaju ali kao još samo vrlo sve',
    ca: 'el la els les de del que i en un una per amb no es són està com però més molt aquest aquesta',
    sw: 'na ya wa kwa ni la katika za kuwa hii hiyo yake kama lakini pia sana wote baada',
};

let _LATIN_SETS: Record<string, Set<string>> | null = null;
function _latinSets(): Record<string, Set<string>> {
    if (_LATIN_SETS) return _LATIN_SETS;
    const m: Record<string, Set<string>> = {};
    for (const k of Object.keys(_LATIN_STOP)) m[k] = new Set(_LATIN_STOP[k].split(' '));
    _LATIN_SETS = m;
    return m;
}

export function detectLatinLang(text: string, hint?: string): string {
    const sets = _latinSets();
    // 单字母不算命中：pt/it 的 e、es 的 y、fr 的 à 这类噪声会把「Xeon E5」「A 股」直接判成外语
    const words = (String(text || '').toLowerCase().match(/[\p{L}']+/gu) || []).filter(w => w.length >= 2);
    const h = _normLang(hint || '');
    const hintOk = !!h && Object.prototype.hasOwnProperty.call(sets, h);
    if (!words.length) return hintOk ? h : 'en';
    let best = '', bestScore = 0;
    const ties: string[] = [];
    for (const lang of Object.keys(sets)) {
        const set = sets[lang];
        let sc = 0;
        for (const w of words) if (set.has(w)) sc++;
        if (sc > bestScore) { bestScore = sc; best = lang; ties.length = 0; ties.push(lang); }
        else if (sc === bestScore && sc > 0) ties.push(lang);
    }
    // 至少 2 个停用词命中、且命中 ≥ 全段词数的 1/4：『en，supertonic。4 / 5，ja / ko…』这种表格式/
    // 语种代码碎片，en+de+el 能凑 3 分 → 判成加泰罗尼亚语，读出来是错的嗓音。
    if (bestScore >= 2 && bestScore * 4 >= words.length) {
        if (ties.indexOf(best) < 0) ties.push(best);
        if (hintOk && ties.indexOf(h) >= 0) return h;
        return best;
    }
    // 没把握（如单个生词）→ 短句按 UI 语言兜底，孤词一律按英文（产品名/代码词）
    return (hintOk && words.length >= 2) ? h : 'en';
}

export function langRuns(text: string, hint?: string): LangSeg[] {
    const src = String(text || '');
    const n = src.length;
    const h = _normLang(hint || '');
    // 小句（标点切开）里有没有假名 → 汉字读 zh 还是 ja
    const kanaClause = new Uint8Array(n);
    for (let i = 0; i < n;) {
        let j = i, has = 0;
        while (j < n && !_isClausePunct(src.charCodeAt(j))) {
            const c = src.charCodeAt(j);
            if (c >= 0x3040 && c <= 0x30ff) has = 1;
            j++;
        }
        const end = Math.min(n, j + 1);
        for (let k = i; k < end; k++) kanaClause[k] = has;
        i = end;
    }

    const runs: { lang: string; text: string }[] = [];
    let cur: { lang: string; text: string } | null = null;
    let lead = '';
    for (let i = 0; i < n;) {
        const cp = src.codePointAt(i) as number;
        const ch = String.fromCodePoint(cp);
        const sc = _scriptOf(cp);
        if (!sc) { if (cur) cur.text += ch; else lead += ch; i += ch.length; continue; }
        let lang: string;
        if (sc === 'han') lang = kanaClause[i] ? 'ja' : 'zh';
        else if (sc === 'latin') lang = 'latin';
        else if (sc === 'arabic') lang = 'arabic';
        else if (sc === 'cyrillic') lang = 'cyrillic';
        else lang = _SCRIPT_LANG[sc] || sc;
        if (cur && cur.lang === lang) cur.text += ch;
        else {
            if (cur) runs.push(cur);
            cur = { lang: lang, text: lead + ch };
            lead = '';
        }
        i += ch.length;
    }
    if (cur) runs.push(cur);

    const out: LangSeg[] = [];
    for (const r of runs) {
        let lang = r.lang;
        if (lang === 'latin') lang = detectLatinLang(r.text, h);
        else if (lang === 'arabic') lang = /[\u067e\u0686\u0698\u06af]/.test(r.text) ? 'fa' : /[\u0679\u0688\u0691\u06ba\u06d2\u06be]/.test(r.text) ? 'ur' : 'ar';
        else if (lang === 'cyrillic') lang = /[\u0456\u0457\u0454\u0491]/.test(r.text) ? 'uk' : /[\u0452\u045b\u045f\u0459\u045a]/.test(r.text) ? 'sr' : 'ru';
        if (out.length && out[out.length - 1].lang === lang) out[out.length - 1].text += r.text;
        else out.push({ lang: lang, text: r.text });
    }
    return out.filter(s => !!s.text.trim());
}

// ── 英文段净化（vits 词法前端用；Kokoro 自带 6MB 词典不走这里）──
const _EN_ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
    'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const _EN_TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function _enInt(n: number): string {
    if (n < 20) return _EN_ONES[n];
    if (n < 100) return _EN_TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + _EN_ONES[n % 10] : '');
    if (n < 1000) return _EN_ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + _enInt(n % 100) : '');
    const scales: [number, string][] = [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']];
    for (const sc of scales) {
        if (n >= sc[0]) {
            const q = Math.floor(n / sc[0]);
            const r = n % sc[0];
            return _enInt(q) + ' ' + sc[1] + (r ? ' ' + _enInt(r) : '');
        }
    }
    return String(n);
}

function _enNum(tok: string): string {
    const s = tok.replace(/,/g, '');
    const dot = s.indexOf('.');
    const a = dot < 0 ? s : s.slice(0, dot);
    const b = dot < 0 ? '' : s.slice(dot + 1);
    if (a.length > 12) return a.split('').map(c => _EN_ONES[Number(c)] || '').join(' ').trim();
    let out = _enInt(Number(a) || 0);
    if (b) {
        out += ' point';
        for (const c of b) out += ' ' + (_EN_ONES[Number(c)] || '');
    }
    return out;
}

function _enSpell(tok: string): string {
    const out: string[] = [];
    for (const ch of tok) {
        if (ch >= 'A' && ch <= 'Z') out.push(ch.toLowerCase());
        else if (ch >= 'a' && ch <= 'z') out.push(ch);
        else if (ch >= '0' && ch <= '9') out.push(_EN_ONES[Number(ch)]);
    }
    return out.join(' ');
}

// 英文段净化：词法前端遇纯生词 = 「OOV word skipped」→ 整段报错（实测 qqqide / 2026 都炸）。
export function normEn(text: string, lex: Set<string> | null): string {
    return text.replace(/[A-Za-z]+(?:['\u2019][A-Za-z]+)?|\d+(?:[.,]\d+)*/g, (tok: string) => {
        if (/^\d/.test(tok)) return _enNum(tok);
        if (!lex) return tok;
        if (lex.has(tok.toLowerCase())) return tok;
        const parts = tok.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').split(/\s+/).filter(Boolean);
        if (parts.length > 1 && parts.every(pp => lex.has(pp.toLowerCase()))) return parts.join(' ');
        return _enSpell(tok);
    });
}

// ── wav 读写 / 重采样 / 响度归一（一切 16bit 单声道 PCM） ──
export interface Pcm { sr: number; samples: Int16Array }

export function readWav(file: string): Pcm | null {
    try {
        const buf = fs.readFileSync(file);
        if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
        let pos = 12, sr = 0, ch = 0, bits = 0, dataOff = -1, dataLen = 0;
        while (pos + 8 <= buf.length) {
            const id = buf.toString('ascii', pos, pos + 4);
            const sz = buf.readUInt32LE(pos + 4);
            if (id === 'fmt ') {
                ch = buf.readUInt16LE(pos + 10);
                sr = buf.readUInt32LE(pos + 12);
                bits = buf.readUInt16LE(pos + 22);
            } else if (id === 'data') {
                dataOff = pos + 8;
                dataLen = Math.min(sz, buf.length - dataOff);
                break;
            }
            pos += 8 + sz + (sz & 1);
        }
        if (!sr || !ch || bits !== 16 || dataOff < 0) return null;
        const n = Math.floor(dataLen / 2);
        const raw = new Int16Array(n);
        for (let i = 0; i < n; i++) raw[i] = buf.readInt16LE(dataOff + i * 2);
        if (ch === 1) return { sr: sr, samples: raw };
        const m = Math.floor(n / ch);
        const mono = new Int16Array(m);
        for (let i = 0; i < m; i++) {
            let acc = 0;
            for (let c = 0; c < ch; c++) acc += raw[i * ch + c];
            mono[i] = Math.round(acc / ch);
        }
        return { sr: sr, samples: mono };
    } catch { return null; }
}

export function writeWav16(file: string, sr: number, samples: Int16Array): void {
    const dataBytes = samples.length * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVE', 8, 'ascii');
    buf.write('fmt ', 12, 'ascii');
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(sr, 24);
    buf.writeUInt32LE(sr * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataBytes, 40);
    for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + i * 2);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
}

export function resamplePcm(src: Int16Array, from: number, to: number): Int16Array {
    if (from === to || !src.length) return src;
    const n = Math.max(1, Math.round(src.length * to / from));
    const out = new Int16Array(n);
    const step = from / to;
    const last = Math.max(0, src.length - 1);
    for (let i = 0; i < n; i++) {
        const p = i * step;
        const i0 = Math.floor(p);
        if (i0 >= last) { out[i] = src[last]; continue; }
        const f = p - i0;
        out[i] = Math.round(src[i0] + (src[i0 + 1] - src[i0]) * f);
    }
    return out;
}

// 响度归一 + 限幅：目标 = 有效语音 RMS −9.5 dBFS，峰值上限 −0.6 dBFS（瞬时压 / 60ms 放）。
const LOUD_TARGET_DB = -9.5;
const LOUD_CEIL_DB = -0.6;

export function boostLoudness(samples: Int16Array, sr: number): void {
    const fl = Math.max(1, Math.round(sr * 0.02));
    let sum = 0, cnt = 0;
    for (let i = 0; i + fl <= samples.length; i += fl) {
        let sq = 0;
        for (let j = i; j < i + fl; j++) { const v = samples[j]; sq += v * v; }
        if (sq > 250 * 250 * fl) { sum += sq; cnt += fl; }
    }
    if (!cnt) return;
    const arms = Math.sqrt(sum / cnt);
    if (!(arms > 0)) return;
    let gain = (32768 * Math.pow(10, LOUD_TARGET_DB / 20)) / arms;
    if (!isFinite(gain) || gain < 1) gain = 1;
    if (gain > 8) gain = 8;
    const ceil = 32768 * Math.pow(10, LOUD_CEIL_DB / 20);
    const rel = 1 - Math.exp(-1 / (0.06 * sr));
    let env = 1;
    for (let i = 0; i < samples.length; i++) {
        const v = samples[i] * gain;
        const av = v < 0 ? -v : v;
        const need = av > ceil ? ceil / av : 1;
        if (need < env) env = need; else env += (1 - env) * rel;
        let y = Math.round(v * env);
        if (y > 32767) y = 32767; else if (y < -32768) y = -32768;
        samples[i] = y;
    }
}

// 多段合并：重采样到最高采样率 → 段间插 120ms 静音（不同音色不硬切）→ 整段响度归一
export function mergeWavs(paths: string[], out: string, gapMs = 120): boolean {
    const parts: Pcm[] = [];
    let sr = 0;
    for (const p of paths) {
        const w = readWav(p);
        if (!w) return false;
        parts.push(w);
        if (w.sr > sr) sr = w.sr;
    }
    const gap = Math.round(sr * gapMs / 1000);
    let total = gap * Math.max(0, parts.length - 1);
    const res: Int16Array[] = [];
    for (const p of parts) {
        const a = resamplePcm(p.samples, p.sr, sr);
        res.push(a);
        total += a.length;
    }
    const all = new Int16Array(total);
    let off = 0;
    for (let i = 0; i < res.length; i++) {
        if (i > 0) off += gap;
        all.set(res[i], off);
        off += res[i].length;
    }
    boostLoudness(all, sr);
    writeWav16(out, sr, all);
    return true;
}

// 空闲看门狗：建连/下数据任一阶段超过 IDLE_MS 无进展即断掉重试
const IDLE_MS = 45000;

// 速度闸：rtf = 合成墙钟 / 音频时长（含模型加载）。基准文本只有 ~10s 音频，进程启动（~4s）被整段摊进来，
// 长块（≤240 字 ≈ 40s 音频）的实际 rtf 明显低于闸值 → 闸放 1.5：略慢于实时的机器也用上好声音（代价是块间会有停顿）。
// 本机（16 核 / 4 线程）基准实测：kokoro(zh) 2.22 · kokoro(en) 2.39 · piper-zh 0.71 · piper-en 0.49 · supertonic(en) 0.48 · espeak 0.05
export const RTF_MAX = 1.5;
const BENCH_ZH = '你好，这是一次朗读速度测试，用来测量模型在普通电脑上的合成速度。我们再来一句长一点的文本，让测量更准确一些。';
const BENCH_EN = 'This is a short speech speed test for this voice model. We add one more sentence so the measurement is more accurate.';

// 后台下载前的速度预测系数：目标模型 rtf ≈ 当前在用模型的基准 rtf × 系数（同文本 / 同线程标定）。
//   kokoro ← piper-zh 3.14（2.216/0.706）· kokoro ← piper-en 4.91（2.393/0.487）· kokoro ← supertonic 5.00（2.393/0.479）
// 0 = 不预测（直接放行）：只有 kokoro 慢到值得预测，supertonic ≈ piper 同级（普通机器都过闸）。
export function speedFactor(targetKind: string, srcKind: string, lang: string): number {
    if (targetKind !== 'kokoro' || srcKind === 'espeak' || srcKind === 'kokoro') return 0;
    if (lang === 'zh') return srcKind === 'vits' ? 3.14 : 0;
    return srcKind === 'supertonic' ? 5.0 : 4.91;
}

// 下载走 Electron net（Chromium 网络栈）：认系统代理（Node https.get 直连 = ETIMEDOUT）
// 断点续传：目标文件已存在则发 Range，206 追加 / 200 重写
function _httpGet(url: string, dest: string, onProgress?: (got: number, total: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        let dead = false;
        let tm: NodeJS.Timeout | null = null;
        let req: any = null;
        let ws: fs.WriteStream | null = null;
        let have = 0;
        try { have = fs.existsSync(dest) ? fs.statSync(dest).size : 0; } catch { have = 0; }
        const fail = (e: any): void => {
            if (dead) return;
            dead = true;
            if (tm) clearTimeout(tm);
            try { req && req.abort && req.abort(); } catch { /* ignore */ }
            try { ws && ws.destroy(); } catch { /* ignore */ }
            reject(e);
        };
        const touch = (): void => {
            if (tm) clearTimeout(tm);
            tm = setTimeout(() => fail(new Error('idle_timeout')), IDLE_MS);
        };
        touch();
        try {
            req = net.request({ method: 'GET', url, redirect: 'follow' });
        } catch (e: any) { fail(e); return; }
        req.setHeader('User-Agent', 'qd-tts');
        if (have > 0) { try { req.setHeader('Range', 'bytes=' + have + '-'); } catch { /* ignore */ } }
        req.on('response', (res: any) => {
            const sc = Number(res.statusCode || 0);
            if (sc === 416) { try { res.resume(); } catch { /* ignore */ } fail(new Error('http_416')); return; }
            if (sc !== 200 && sc !== 206) { try { res.resume(); } catch { /* ignore */ } fail(new Error('http_' + sc)); return; }
            const start = sc === 206 ? have : 0;
            const cl = parseInt(String((res.headers && (res.headers as any)['content-length']) || '0'), 10) || 0;
            const total = cl ? (sc === 206 ? start + cl : cl) : 0;
            let got = start, last = 0;
            ws = fs.createWriteStream(dest, { flags: start > 0 ? 'a' : 'w' });
            ws.on('error', fail);
            res.on('data', (c: Buffer) => {
                got += c.length;
                touch();
                const now = Date.now();
                if (onProgress && now - last >= 200) { last = now; onProgress(got, total); }
                try { ws!.write(c); } catch (e) { fail(e); }
            });
            res.on('error', fail);
            res.on('end', () => {
                if (dead) return;
                try { onProgress && onProgress(got, total || got); } catch { /* ignore */ }
                ws!.end(() => {
                    if (dead) return;
                    dead = true;
                    if (tm) clearTimeout(tm);
                    resolve();
                });
            });
        });
        req.on('error', fail);
        req.end();
    });
}

// ── 并行分片下载（大文件单连接实测限速 ~100KB/s，4 条能叠加）──
const LANE_MIN = 4 * 1024 * 1024;
const LANE_N = 4;

function _clearLanes(dest: string): void {
    try { fs.unlinkSync(dest + '.part'); } catch { /* ignore */ }
    for (let i = 0; i < LANE_N; i++) {
        try { fs.unlinkSync(`${dest}.L${i}`); } catch { /* ignore */ }
    }
}

// 单条 Range 下载：[start,end] 追加进 file（已有前缀按字节续传）；服务器回 200 = 不支持 Range
function _httpGetRange(url: string, file: string, start: number, end: number, onGot?: (got: number) => void): Promise<void> {
    return new Promise((resolve, reject) => {
        const want = end - start + 1;
        let have = 0;
        try { have = fs.existsSync(file) ? fs.statSync(file).size : 0; } catch { have = 0; }
        if (have >= want) { try { onGot && onGot(want); } catch { /* ignore */ } resolve(); return; }
        let dead = false;
        let tm: NodeJS.Timeout | null = null;
        let req: any = null;
        let ws: fs.WriteStream | null = null;
        const fail = (e: any): void => {
            if (dead) return;
            dead = true;
            if (tm) clearTimeout(tm);
            try { req && req.abort && req.abort(); } catch { /* ignore */ }
            try { ws && ws.destroy(); } catch { /* ignore */ }
            reject(e);
        };
        const touch = (): void => {
            if (tm) clearTimeout(tm);
            tm = setTimeout(() => fail(new Error('idle_timeout')), IDLE_MS);
        };
        touch();
        try {
            req = net.request({ method: 'GET', url, redirect: 'follow' });
        } catch (e: any) { fail(e); return; }
        req.setHeader('User-Agent', 'qd-tts');
        try { req.setHeader('Range', `bytes=${start + have}-${end}`); } catch { /* ignore */ }
        req.on('response', (res: any) => {
            const sc = Number(res.statusCode || 0);
            if (sc === 200) { try { res.resume(); } catch { /* ignore */ } fail(new Error('range_unsupported')); return; }
            if (sc !== 206) { try { res.resume(); } catch { /* ignore */ } fail(new Error('http_' + sc)); return; }
            ws = fs.createWriteStream(file, { flags: have > 0 ? 'a' : 'w' });
            ws.on('error', fail);
            let got = have, last = 0;
            res.on('data', (c: Buffer) => {
                got += c.length;
                touch();
                const now = Date.now();
                if (now - last >= 200) { last = now; try { onGot && onGot(Math.min(got, want)); } catch { /* ignore */ } }
                try { ws!.write(c); } catch (e) { fail(e); }
            });
            res.on('error', fail);
            res.on('end', () => {
                if (dead) return;
                if (got < want) { fail(new Error('short_read')); return; }
                try { onGot && onGot(want); } catch { /* ignore */ }
                ws!.end(() => {
                    if (dead) return;
                    dead = true;
                    if (tm) clearTimeout(tm);
                    resolve();
                });
            });
        });
        req.on('error', fail);
        req.end();
    });
}

async function _downloadLanes(url: string, dest: string, size: number, onProgress?: (got: number, total: number) => void): Promise<void> {
    const per = Math.ceil(size / LANE_N);
    const got: number[] = [];
    let lastEmit = 0;
    const emit = (): void => {
        const now = Date.now();
        if (now - lastEmit < 200) return;
        lastEmit = now;
        let sum = 0;
        for (const g of got) sum += g;
        if (onProgress) onProgress(Math.min(sum, size), size);
    };
    const jobs: Promise<void>[] = [];
    for (let i = 0; i < LANE_N; i++) {
        const start = i * per;
        const end = Math.min(size - 1, start + per - 1);
        if (start > end) break;
        const want = end - start + 1;
        const file = `${dest}.L${i}`;
        let have = 0;
        try { have = fs.existsSync(file) ? Math.min(want, fs.statSync(file).size) : 0; } catch { have = 0; }
        got[i] = have;
        // 分片自己续传重试（断流从已有字节继续，不从头来）
        const lane = async (): Promise<void> => {
            let lastErr: any = null;
            for (let a = 0; a < 4; a++) {
                try {
                    await _httpGetRange(url, file, start, end, (g) => { got[i] = g; emit(); });
                    got[i] = want;
                    emit();
                    return;
                } catch (e: any) {
                    lastErr = e;
                    const m = String((e && e.message) || e);
                    if (m === 'range_unsupported' || /^http_4/.test(m)) throw e;
                    await new Promise<void>(r => setTimeout(r, 400));
                }
            }
            throw lastErr;
        };
        jobs.push(lane());
    }
    const settled = await Promise.allSettled(jobs);
    const bad = settled.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
    if (bad) throw bad.reason;
    const part = dest + '.part';
    const fd = fs.openSync(part, 'w');
    try {
        for (let i = 0; i < got.length; i++) {
            const buf = fs.readFileSync(`${dest}.L${i}`);
            fs.writeSync(fd, buf, 0, buf.length);
        }
    } finally { fs.closeSync(fd); }
    let total = -1;
    try { total = fs.statSync(part).size; } catch { total = -1; }
    if (total !== size) throw new Error('size_mismatch_' + total);
    for (let i = 0; i < got.length; i++) { try { fs.unlinkSync(`${dest}.L${i}`); } catch { /* ignore */ } }
    if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch { /* ignore */ } }
    fs.renameSync(part, dest);
    if (onProgress) onProgress(size, size);
}

export class TtsService {
    private _inflight = new Map<string, Promise<void>>();
    private _seq = 0;
    private _wavDir: string;
    private _cache: TtsCache;
    private _lexCache = new Map<string, Set<string>>();
    private _rtf = new Map<string, number>();
    private _rtfLoaded = false;
    private _benchQueued = new Set<string>();
    private _bgQueued = new Set<string>();
    private _bgSkip = new Set<string>();
    private _bgFailAt = new Map<string, number>();
    private _bgChain: Promise<void> = Promise.resolve();

    constructor(private portableRoot: string, cacheDir: string, private qz: QzSpawn) {
        this._wavDir = path.join(cacheDir, 'tts');
        this._cache = new TtsCache(path.join(cacheDir, 'tts-cache'));
        this._sweepWavs();
    }

    // ── 路径 ──
    private _root(): string { return path.join(enginesRoot(this.portableRoot), 'engines', 'tts'); }
    private _binDir(): string { return path.join(this._root(), 'bin'); }
    private _exe(): string { return path.join(this._binDir(), 'sherpa-onnx-offline-tts.exe'); }
    private _modelDir(id: string): string { return path.join(this._root(), 'models', id); }
    private _cacheDir(): string { return path.join(this._root(), 'cache'); }
    private _wavPath(): string {
        fs.mkdirSync(this._wavDir, { recursive: true });
        return path.join(this._wavDir, `${process.pid}-${++this._seq}.wav`);
    }

    private _sweepWavs(): void {
        try {
            if (!fs.existsSync(this._wavDir)) return;
            const now = Date.now();
            for (const n of fs.readdirSync(this._wavDir)) {
                const p = path.join(this._wavDir, n);
                try { if (now - fs.statSync(p).mtimeMs > 3600 * 1000) fs.unlinkSync(p); } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
    }


    engineReady(): boolean {
        try {
            for (const f of ENGINE_BINARIES) {
                if (!fs.existsSync(path.join(this._binDir(), f))) return false;
            }
            return true;
        } catch { return false; }
    }

    private _espeakPkg(): string | null {
        const dir = this._modelDir('espeak');
        if (!fs.existsSync(dir)) return null;
        const all: string[] = [];
        _walkFiles(dir, 0, all);
        const dll = all.find(p => path.basename(p).toLowerCase() === 'espeak-ng.dll');
        if (!dll) return null;
        const pkg = path.dirname(dll);
        if (!fs.existsSync(path.join(pkg, 'espeak-ng-data'))) return null;
        return pkg;
    }

    private _isReady(m: ModelDef): boolean {
        const dir = this._modelDir(m.id);
        if (!fs.existsSync(dir)) return false;
        if (m.kind === 'vits') return !!_scanModel(dir);
        if (m.kind === 'kokoro') return !!_kokoroFiles(dir);
        if (m.kind === 'supertonic') return !!_superFiles(dir);
        if (m.kind === 'espeak') return !!this._espeakPkg();
        return false;
    }

    private _candidates(lang: string): ModelDef[] {
        const out: ModelDef[] = [];
        for (const m of MODELS) {
            if (m.kind === 'espeak') { if (_isEspeakLang(lang)) out.push(m); }
            else if (m.langs.indexOf(lang) >= 0) out.push(m);
        }
        out.sort((a, b) => a.tier - b.tier);
        return out;
    }

    private _pickInstalled(lang: string): ModelDef | null {
        this._loadRtf();
        let anyReady: ModelDef | null = null;
        for (const m of this._candidates(lang)) {
            if (!this._isReady(m)) continue;
            if (!anyReady) anyReady = m;
            // 闸只管重的神经模型；vits/espeak 本来就快，不参与
            if (m.kind === 'kokoro' || m.kind === 'supertonic') {
                if (!this._rtf.has(m.id)) { this._benchIfNeeded(m); continue; }   // 未实测 → 先当慢的
                if ((this._rtf.get(m.id) as number) > RTF_MAX) continue;
            }
            return m;
        }
        return anyReady;
    }

    private _loadRtf(): void {
        if (this._rtfLoaded) return;
        this._rtfLoaded = true;
        try {
            const j = JSON.parse(fs.readFileSync(path.join(this._root(), 'rtf.json'), 'utf8'));
            for (const k of Object.keys(j)) {
                const v = Number(j[k]);
                if (isFinite(v) && v > 0) this._rtf.set(k, v);
            }
        } catch { /* ignore */ }
    }

    private _recordRtf(id: string, wallMs: number, audioMs: number): void {
        if (!id || !(wallMs > 0) || !(audioMs > 0)) return;
        if (audioMs < 3000) return;   // 短句被进程启动/模型加载主导，量不准 → 不采
        this._loadRtf();
        const v = wallMs / audioMs;
        const old = this._rtf.get(id);
        this._setRtf(id, old === undefined ? v : (old * 0.6 + v * 0.4));
    }

    private _setRtf(id: string, v: number): void {
        this._loadRtf();
        this._rtf.set(id, v);
        try {
            const o: any = {};
            for (const [k, val] of this._rtf) o[k] = Math.round(val * 100) / 100;
            fs.mkdirSync(this._root(), { recursive: true });
            const p = path.join(this._root(), 'rtf.json');
            fs.writeFileSync(p + '.tmp', JSON.stringify(o));
            fs.renameSync(p + '.tmp', p);
        } catch { /* ignore */ }
    }

    private _benchIfNeeded(m: ModelDef): void {
        if (m.kind !== 'kokoro' && m.kind !== 'supertonic') return;
        if (this._rtf.has(m.id) || this._benchQueued.has(m.id)) return;
        this._benchQueued.add(m.id);
        this._bgChain = this._bgChain.then(async () => {
            try { await this._benchModel(m); } finally { this._benchQueued.delete(m.id); }
        });
    }

    private async _benchModel(m: ModelDef): Promise<void> {
        if (this._rtf.has(m.id) || !this._isReady(m) || !this.engineReady()) return;
        const text = m.kind === 'kokoro' ? BENCH_ZH : BENCH_EN;
        const callLang = m.kind === 'kokoro' ? '' : (m.langs.indexOf('en') >= 0 ? 'en' : (m.langs[0] || 'en'));
        const cores = (os.cpus() || []).length || 2;
        const t0 = Date.now();
        const r = await this._synthGroup(m, callLang, text, 1, Math.max(1, Math.min(4, cores - 1)));
        if (r && r.ok && r.wav) {
            const dur = _wavDurationMs(r.wav);
            if (dur > 0) this._recordRtf(m.id, Date.now() - t0, dur);
            _rmrf(r.wav);
        }
    }

    // 「第一声」装哪个：vits(13MB 单语) → espeak(9MB 共享) → supertonic(145MB) → kokoro(176MB)
    private _pickInstall(lang: string): ModelDef | null {
        const c = this._candidates(lang).slice();
        c.sort((a, b) => _installRank(a) - _installRank(b) || a.tier - b.tier);
        return c[0] || null;
    }

    private _lexiconFor(m: ModelDef): Set<string> | null {
        const hit = this._lexCache.get(m.id);
        if (hit) return hit;
        const files = _scanModel(this._modelDir(m.id));
        if (!files || !files.lexicon) return null;
        const set = new Set<string>();
        try {
            const raw = fs.readFileSync(files.lexicon, 'utf8');
            for (const line of raw.split('\n')) {
                const w = line.split(' ')[0].trim().toLowerCase();
                if (w) set.add(w);
            }
        } catch { return null; }
        this._lexCache.set(m.id, set);
        return set;
    }

    // ── 对外：状态 ──
    async status(): Promise<any> {
        const models: any = {};
        for (const m of MODELS) models[m.id] = { installed: this._isReady(m), kind: m.kind };
        return { ok: true, engine: this.engineReady(), platform: process.platform, arch: process.arch, models };
    }

    // ── 对外：准备（装「第一声」要用的模型 + 引擎）──
    async prepare(req: any): Promise<any> {
        const langs: string[] = [];
        const add = (l: any): void => {
            const k = _normLang(String(l || ''));
            if (k && langs.indexOf(k) < 0) langs.push(k);
        };
        const text = String((req && req.text) || '').trim();
        if (text) for (const s of langRuns(text, req && req.lang)) add(s.lang);
        if (req && Array.isArray(req.langs)) for (const l of req.langs) add(l);
        if (req && req.lang) add(req.lang);
        if (!langs.length) add('zh');
        for (const l of langs) {
            if (!this._candidates(l).length) return { ok: false, code: 'unsupported_lang', lang: l };
        }
        const install: ModelDef[] = [];
        for (const l of langs) {
            if (this._pickInstalled(l)) continue;
            const m = this._pickInstall(l);
            if (m && install.indexOf(m) < 0) install.push(m);
        }
        let needSherpa = false;
        for (const l of langs) {
            const defs = this._candidates(l).filter(m => this._isReady(m) || install.indexOf(m) >= 0);
            if (defs.length && defs[0].kind !== 'espeak') needSherpa = true;
        }
        try {
            if (needSherpa) await this._ensureEngine();
            for (const m of install) await this._ensureModel(m);
            return { ok: true, langs: langs, installed: install.map(m => m.id) };
        } catch (e: any) {
            return { ok: false, code: 'prepare_failed', error: String((e && e.message) || e) };
        }
    }

    // ── 对外：合成 → 一条 wav（切段 → 各段走最好模型 → 合并 → 响度归一）──
    async synth(req: any): Promise<any> {
        const raw = String((req && req.text) || '').trim();
        if (!raw) return { ok: false, code: 'empty' };
        const hint = _normLang(String((req && req.lang) || '')) || 'zh';
        const rawSpeed = Number(req && req.speed);
        const speed = Math.max(0.5, Math.min(3, isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : 1));

        let segs = langRuns(raw, hint);
        if (!segs.length) segs = [{ lang: hint, text: raw }];

        const chosen: { def: ModelDef; lang: string; callLang: string; text: string }[] = [];
        for (const s of segs) {
            const def = this._pickInstalled(s.lang);
            if (!def) {
                const want = this._pickInstall(s.lang);
                if (!want) return { ok: false, code: 'unsupported_lang', lang: s.lang };
                return { ok: false, code: 'need_voice', lang: s.lang, voice: want.id };
            }
            chosen.push({ def: def, lang: s.lang, text: s.text, callLang: this._callLang(def, s.lang) });
        }
        if (chosen.some(c => c.def.kind !== 'espeak') && !this.engineReady()) {
            return { ok: false, code: 'need_engine', lang: segs[0].lang };
        }
        // 缓存：文本 + 语速 + 选声方案（换装了更好的模型 → 方案变 → 自然不命中）
        const t0 = Date.now();
        const key = synthKey(raw, speed, hint, chosen.map(c => c.def.id + ':' + c.callLang).join(','));
        const hit = this._cache.get(key);
        if (hit) return hit;
        for (const s of segs) this._bgUpgrade(s.lang);

        const groups: { def: ModelDef; callLang: string; text: string; lang: string }[] = [];
        for (const c of chosen) {
            const g = groups[groups.length - 1];
            if (g && g.def === c.def && g.callLang === c.callLang) g.text += c.text;
            else groups.push({ def: c.def, callLang: c.callLang, text: c.text, lang: c.lang });
        }

        const cores = (os.cpus() || []).length || 2;
        const threads = groups.length > 1 ? 1 : Math.max(1, Math.min(4, cores - 1));
        const parts = await _mapLimit(groups, 4, g => this._synthGroup(g.def, g.callLang, g.text, speed, threads));
        const bad = parts.find(p => !p.ok);
        if (bad) {
            for (const p of parts) if (p && p.wav) _rmrf(p.wav);
            return bad;
        }
        const wavs = parts.map(p => p.wav as string);
        // 逐段实测吋长：渲染层拿它把「播放位置 → 文本位置」插值（各语种段速率不同，必须逐段）
        const partInfo: { lang: string; chars: number; ms: number }[] = [];
        for (let i = 0; i < groups.length; i++) {
            partInfo.push({ lang: groups[i].lang, chars: groups[i].text.length, ms: _wavDurationMs(wavs[i]) });
        }
        let out = wavs[0];
        let gapMs = 0;
        if (wavs.length === 1) {
            const w = readWav(out);
            if (w) { boostLoudness(w.samples, w.sr); writeWav16(out, w.sr, w.samples); }
        } else {
            out = this._wavPath();
            gapMs = 120;
            const ok = mergeWavs(wavs, out, gapMs);
            for (const p of wavs) _rmrf(p);
            if (!ok) { _rmrf(out); return { ok: false, code: 'merge_failed' }; }
        }
        const langs: string[] = [];
        for (const s of segs) if (langs.indexOf(s.lang) < 0) langs.push(s.lang);
        return this._cache.put(key, {
            ok: true, wav: out, durMs: _wavDurationMs(out),
            lang: segs.length === 1 ? segs[0].lang : 'mix',
            langs: langs,
            voice: parts.length === 1 ? parts[0].voice : 'mix',
            parts: partInfo, gapMs: gapMs,
        }, Date.now() - t0);
    }

    private _callLang(m: ModelDef, lang: string): string {
        if (m.kind === 'kokoro') return '';           // 中英混排一次合成（同一嗓子）
        if (m.kind === 'espeak') return _espeakVoice(lang);
        return lang;
    }

    private _synthGroup(m: ModelDef, callLang: string, text: string, speed: number, threads: number): Promise<any> {
        if (m.kind === 'espeak') return this._synthEspeak(callLang, text, speed);
        if (m.kind === 'kokoro') return this._synthKokoro(m, text, speed, threads);
        if (m.kind === 'supertonic') return this._synthSupertonic(m, callLang, text, speed, threads);
        return this._synthVits(m, callLang, text, speed, threads);
    }

    private async _runSherpa(args: string[], out: string, voice: string): Promise<any> {
        const r = await this.qz.spawn({
            cmd: this._exe(), args, cwd: this._binDir(),
            timeout: 240000, stallMs: 180000, noCapGate: true,
        });
        if (r.exitCode !== 0 || !fs.existsSync(out)) {
            _rmrf(out);
            return { ok: false, code: 'synth_failed', error: String(r.stderr || r.stdout || ('exit ' + r.exitCode)).slice(0, 400) };
        }
        const dur = _wavDurationMs(out);
        if (dur > 0 && r.durationMs > 0) this._recordRtf(voice, r.durationMs, dur);
        return { ok: true, wav: out, voice: voice };
    }

    private async _synthVits(m: ModelDef, lang: string, text: string, speed: number, threads: number): Promise<any> {
        const files = _scanModel(this._modelDir(m.id));
        if (!files) return { ok: false, code: 'need_voice', lang: lang, voice: m.id };
        const out = this._wavPath();
        const body = lang === 'en' ? normEn(text, this._lexiconFor(m)) : text;
        const args = [`--vits-model=${files.model}`, `--vits-tokens=${files.tokens}`];
        if (files.lexicon) args.push(`--vits-lexicon=${files.lexicon}`);
        if (files.fsts.length) args.push(`--tts-rule-fsts=${files.fsts.join(',')}`);
        args.push(`--output-filename=${out}`, `--speed=${speed}`, `--num-threads=${threads}`, body);
        return this._runSherpa(args, out, m.id);
    }

    private async _synthKokoro(m: ModelDef, text: string, speed: number, threads: number): Promise<any> {
        const k = _kokoroFiles(this._modelDir(m.id));
        if (!k) return { ok: false, code: 'need_voice', lang: 'zh', voice: m.id };
        const out = this._wavPath();
        const hasHan = /[\u3400-\u9fff]/.test(text);
        const args = [
            `--kokoro-model=${k.model}`,
            `--kokoro-voices=${k.voices}`,
            `--kokoro-tokens=${k.tokens}`,
            `--kokoro-lexicon=${k.lexicon}`,
            `--sid=${hasHan ? (m.sid || 0) : 0}`,
            `--kokoro-length-scale=${(1 / speed).toFixed(3)}`,
            `--num-threads=${threads}`,
        ];
        if (hasHan && k.fsts.length) args.push(`--tts-rule-fsts=${k.fsts.join(',')}`);
        args.push(`--output-filename=${out}`, text);
        return this._runSherpa(args, out, m.id);
    }

    private async _synthSupertonic(m: ModelDef, lang: string, text: string, speed: number, threads: number): Promise<any> {
        const s = _superFiles(this._modelDir(m.id));
        if (!s) return { ok: false, code: 'need_voice', lang: lang, voice: m.id };
        const out = this._wavPath();
        const args = [
            `--supertonic-duration-predictor=${s.duration}`,
            `--supertonic-text-encoder=${s.encoder}`,
            `--supertonic-vector-estimator=${s.vector}`,
            `--supertonic-vocoder=${s.vocoder}`,
            `--supertonic-tts-json=${s.json}`,
            `--supertonic-unicode-indexer=${s.indexer}`,
            `--supertonic-voice-style=${s.voice}`,
            `--lang=${lang}`,
            `--num-steps=8`,
            `--sid=${m.sid || 0}`,
            `--speed=${speed}`,
            `--num-threads=${threads}`,
            `--output-filename=${out}`,
            text,
        ];
        return this._runSherpa(args, out, m.id);
    }

    private async _synthEspeak(voice: string, text: string, speed: number): Promise<any> {
        const pkg = this._espeakPkg();
        if (!pkg) return { ok: false, code: 'need_voice', voice: 'espeak' };
        const py = getComponentBin(this.portableRoot, 'python');
        if (!py) return { ok: false, code: 'synth_failed', error: 'python_missing' };
        const script = path.join(path.dirname(this._root()), 'espeak_tts.py');
        const out = this._wavPath();
        const r = await this.qz.spawn({
            cmd: py,
            args: [script, pkg, voice, String(speed), out, text],
            timeout: 120000, stallMs: 60000, noCapGate: true,
        });
        if (r.exitCode !== 0 || !fs.existsSync(out)) {
            _rmrf(out);
            return { ok: false, code: 'synth_failed', error: String(r.stderr || r.stdout || ('exit ' + r.exitCode)).slice(0, 400) };
        }
        const dur = _wavDurationMs(out);
        if (dur > 0 && r.durationMs > 0) this._recordRtf('espeak', r.durationMs, dur);
        return { ok: true, wav: out, voice: 'espeak' };
    }

    // 静默升级：本语种还有更好的模型没装 → 后台排队下（先做速度预测：本机跑不动的模型不下，避免白下 176MB）
    private _bgUpgrade(lang: string): void {
        const cands = this._candidates(lang);
        if (!cands.length) return;
        const cur = this._pickInstalled(lang);
        const curTier = cur ? cur.tier : 99;
        const want = cands.filter(m => m.tier < curTier);
        const now = Date.now();
        for (const m of want) {
            if (this._isReady(m) || this._bgQueued.has(m.id) || this._bgSkip.has(m.id)) continue;
            if (now - (this._bgFailAt.get(m.id) || 0) < 10 * 60 * 1000) continue;
            this._bgQueued.add(m.id);
            this._bgChain = this._bgChain.then(async () => {
                try {
                    if (this._isReady(m)) return;
                    if (!(await this._passesForecast(m, lang))) { this._bgSkip.add(m.id); return; }
                    await this._ensureModel(m, true);
                    this._benchIfNeeded(m);
                } catch {
                    this._bgFailAt.set(m.id, Date.now());
                } finally {
                    this._bgQueued.delete(m.id);
                }
            });
        }
    }

    // 速度预测：目标模型在本机过得了速度闸吗？过不了就别在后台默默下它。
    private async _passesForecast(target: ModelDef, lang: string): Promise<boolean> {
        const src = this._pickInstalled(lang);
        const f = src ? speedFactor(target.kind, src.kind, lang) : 0;
        if (!f) return true;
        const b = await this._benchOf(src as ModelDef, lang);
        if (b === undefined) return false;
        return b * f <= RTF_MAX;
    }

    // 当前在用模型在同一基准文本上的实测 rtf（存 rtf.json 的 bench:<id>:<lang>，一次就够）
    private async _benchOf(m: ModelDef, lang: string): Promise<number | undefined> {
        this._loadRtf();
        const key = 'bench:' + m.id + ':' + lang;
        const hit = this._rtf.get(key);
        if (hit !== undefined) return hit;
        if (!this._isReady(m) || (m.kind !== 'espeak' && !this.engineReady())) return undefined;
        const cores = (os.cpus() || []).length || 2;
        const t0 = Date.now();
        const r = await this._synthGroup(m, this._callLang(m, lang), lang === 'zh' ? BENCH_ZH : BENCH_EN, 1, Math.max(1, Math.min(4, cores - 1)));
        if (!r || !r.ok || !r.wav) return undefined;
        const dur = _wavDurationMs(r.wav);
        _rmrf(r.wav);
        if (!(dur > 0)) return undefined;
        const v = (Date.now() - t0) / dur;
        this._setRtf(key, v);
        return v;
    }

    // ── 下载 / 解包 / 安装 ──
    private _once(key: string, fn: () => Promise<void>): Promise<void> {
        const cur = this._inflight.get(key);
        if (cur) return cur;
        const p = fn().finally(() => { this._inflight.delete(key); });
        this._inflight.set(key, p);
        return p;
    }

    private _emit(evt: any): void { _broadcast('qqqide:tts:event', evt); }

    private _ensureEngine(): Promise<void> {
        if (this.engineReady()) return Promise.resolve();
        return this._once('engine', async () => {
            const cache = this._cacheDir();
            fs.mkdirSync(cache, { recursive: true });
            const arc = path.join(cache, ENGINE_ARCHIVE);
            await this._fetch(ENGINE_URLS, arc, (got, total) => this._emit({ type: 'progress', phase: 'engine', id: 'engine', got, total }));
            const tmp = path.join(cache, '_engine_x');
            _rmrf(tmp);
            fs.mkdirSync(tmp, { recursive: true });
            try {
                await this._extract(arc, tmp);
                const all: string[] = [];
                _walkFiles(tmp, 0, all);
                const bin = this._binDir();
                fs.mkdirSync(bin, { recursive: true });
                for (const name of ENGINE_BINARIES) {
                    const hit = all.find(p => path.basename(p).toLowerCase() === name.toLowerCase());
                    if (!hit) throw new Error('engine_missing_' + name);
                    fs.copyFileSync(hit, path.join(bin, name));
                }
            } finally {
                _rmrf(tmp);
                _rmrf(arc);
            }
            if (!this.engineReady()) throw new Error('engine_verify_failed');
        });
    }

    private _ensureModel(m: ModelDef, bg = false): Promise<void> {
        if (this._isReady(m)) return Promise.resolve();
        return this._once('model:' + m.id, async () => {
            if (m.kind === 'vits') await this._installVits(m, bg);
            else if (m.kind === 'espeak') await this._installEspeak(m, bg);
            else await this._installFiles(m, bg);
            if (!this._isReady(m)) throw new Error('verify_failed_' + m.id);
        });
    }

    private async _installVits(m: ModelDef, bg: boolean): Promise<void> {
        const cache = this._cacheDir();
        fs.mkdirSync(cache, { recursive: true });
        const arc = path.join(cache, m.archive + '.tar.bz2');
        await this._fetch(m.urls || [], arc, (got, total) => this._emit({ type: 'progress', phase: 'voice', id: m.id, got: got, total: total, bg: bg }));
        const dst = this._modelDir(m.id);
        _rmrf(dst);
        fs.mkdirSync(dst, { recursive: true });
        try {
            await this._extract(arc, dst);
            for (const ex of (m.extras || [])) {
                await this._fetch(ex.urls, path.join(dst, ex.name));
            }
        } finally {
            _rmrf(arc);
        }
    }

    private async _installFiles(m: ModelDef, bg: boolean): Promise<void> {
        const dst = this._modelDir(m.id);
        fs.mkdirSync(dst, { recursive: true });
        const files = m.files || [];
        let total = 0;
        for (const f of files) total += f.size || 0;
        let base = 0;
        for (const f of files) {
            const target = path.join(dst, f.name);
            let done = false;
            try { done = fs.existsSync(target) && (!f.size || fs.statSync(target).size === f.size); } catch { done = false; }
            if (!done) {
                const off = base;
                await this._fetch(f.urls, target, (got) => {
                    this._emit({ type: 'progress', phase: 'voice', id: m.id, got: off + Math.min(got, f.size || got), total: total, bg: bg });
                }, f.size);
            }
            base += f.size || 0;
        }
    }

    private async _installEspeak(m: ModelDef, bg: boolean): Promise<void> {
        const cache = this._cacheDir();
        fs.mkdirSync(cache, { recursive: true });
        const f = (m.files || [])[0];
        const wheel = path.join(cache, f.name);
        await this._fetch(f.urls, wheel, (got, total) => this._emit({ type: 'progress', phase: 'voice', id: m.id, got: got, total: total, bg: bg }), f.size);
        const dst = this._modelDir(m.id);
        fs.mkdirSync(dst, { recursive: true });
        await this._extract(wheel, dst);
        _rmrf(wheel);
    }

    private async _fetch(urls: string[], dest: string, onProgress?: (got: number, total: number) => void, expected?: number): Promise<void> {
        const part = dest + '.part';
        let lastErr: any = new Error('no_source');
        for (const u of urls) {
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    if (expected && expected >= LANE_MIN) {
                        try {
                            await _downloadLanes(u, dest, expected, onProgress);
                            return;
                        } catch (e: any) {
                            const m = String((e && e.message) || e);
                            if (m !== 'range_unsupported') throw e;
                            _clearLanes(dest);
                        }
                    }
                    await _httpGet(u, part, onProgress);
                    if (expected) {
                        let sz = -1;
                        try { sz = fs.statSync(part).size; } catch { sz = -1; }
                        if (sz !== expected) throw new Error('size_mismatch_' + sz);
                    }
                    if (fs.existsSync(dest)) { try { fs.unlinkSync(dest); } catch { /* ignore */ } }
                    fs.renameSync(part, dest);
                    return;
                } catch (e: any) {
                    lastErr = e;
                    const msg = String((e && e.message) || e);
                    if (/^http_4/.test(msg) || /^size_mismatch/.test(msg)) {
                        try { fs.unlinkSync(part); } catch { /* ignore */ }
                        _clearLanes(dest);
                    }
                }
            }
        }
        throw lastErr;
    }

    private async _extract(archive: string, destDir: string): Promise<void> {
        const py = getComponentBin(this.portableRoot, 'python');
        if (!py) throw new Error('python_missing');
        const script = [
            'import sys',
            'p, d = sys.argv[1], sys.argv[2]',
            'if p.lower().endswith((".zip", ".whl")):',
            '    import zipfile',
            '    zipfile.ZipFile(p).extractall(d)',
            'else:',
            '    import tarfile',
            '    tarfile.open(p).extractall(d)',
        ].join('\n');
        const r = await this.qz.spawn({
            cmd: py, args: ['-c', script, archive, destDir],
            timeout: 600000, stallMs: 600000, noCapGate: true,
        });
        if (r.exitCode !== 0) throw new Error('extract_failed ' + String(r.stderr || '').slice(0, 200));
    }
}

export function registerTtsIpc(svc: TtsService): void {
    ipcMain.handle('qqqide:tts:status', () => svc.status());
    ipcMain.handle('qqqide:tts:prepare', (_e, req) => svc.prepare(req));
    ipcMain.handle('qqqide:tts:synth', (_e, req) => svc.synth(req));
}
