// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// tts-cache.ts — 朗读合成缓存（磁盘 LRU）
//   每一块朗读都是新起进程（载模型 2–4s）+ 重算：同一条消息再点、变速再改回都是全量重付。
//   缓存 = {cacheDir}/tts-cache/<sha1>.wav + <sha1>.json（带 durMs / parts / wallMs）。
//   · key 由 文本 + 语速 + 语种提示 + 选声方案 组成（换装了更好的模型 → 方案变 → 自然不命中）
//   · 命中时把上次实测墙钟（wallMs）带回，面板据此重放分块节奏 → 整段重读全命中
//   · 总量 256MB 上限，超了按 mtime 挑最旧的删
// ============================================================================

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export const SYN_CACHE_MAX = 256 * 1024 * 1024;

export function synthKey(text: string, speed: number, hint: string, plan: string): string {
    return crypto.createHash('sha1').update(hint).update('|').update(String(speed)).update('|')
        .update(plan).update('|').update(text).digest('hex');
}

export class TtsCache {
    constructor(private dir: string) { }

    get(key: string): any | null {
        try {
            const wav = path.join(this.dir, key + '.wav');
            const meta = JSON.parse(fs.readFileSync(path.join(this.dir, key + '.json'), 'utf8'));
            if (!fs.existsSync(wav)) return null;
            try { const now = new Date(); fs.utimesSync(wav, now, now); } catch { /* ignore */ }
            return {
                ok: true, wav: wav, durMs: meta.durMs, lang: meta.lang, langs: meta.langs,
                voice: meta.voice, parts: meta.parts, gapMs: meta.gapMs,
                cached: true, wallMs: meta.wallMs,
            };
        } catch { return null; }
    }

    put(key: string, res: any, wallMs: number): any {
        try {
            fs.mkdirSync(this.dir, { recursive: true });
            const wav = path.join(this.dir, key + '.wav');
            try { if (fs.existsSync(wav)) fs.unlinkSync(wav); } catch { /* ignore */ }
            fs.renameSync(res.wav, wav);                      // 同在 Data/Cache 下 → 原子换名
            const mp = path.join(this.dir, key + '.json');
            fs.writeFileSync(mp + '.tmp', JSON.stringify({
                durMs: res.durMs, lang: res.lang, langs: res.langs, voice: res.voice,
                parts: res.parts, gapMs: res.gapMs, wallMs: Math.round(wallMs),
            }));
            fs.renameSync(mp + '.tmp', mp);
            this.prune();
            res.wav = wav;
            res.wallMs = Math.round(wallMs);
            return res;
        } catch { return res; }                              // 写缓存失败不影响本次朗读
    }

    private prune(): void {
        try {
            const list: { p: string; s: number; t: number }[] = [];
            let total = 0;
            for (const n of fs.readdirSync(this.dir)) {
                const p = path.join(this.dir, n);
                try { const st = fs.statSync(p); list.push({ p: p, s: st.size, t: st.mtimeMs }); total += st.size; } catch { /* ignore */ }
            }
            if (total <= SYN_CACHE_MAX) return;
            list.sort((a, b) => a.t - b.t);
            for (const f of list) {
                if (total <= SYN_CACHE_MAX * 0.9) break;
                try { fs.unlinkSync(f.p); total -= f.s; } catch { /* ignore */ }
            }
        } catch { /* ignore */ }
    }
}
