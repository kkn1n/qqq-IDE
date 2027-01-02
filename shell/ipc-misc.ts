// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// ipc-misc.ts — 杂项 IPC: 窗口 / 对话框 / 资产根 / 磁盘 / 新窗口
// ============================================================================

import { app, ipcMain, BrowserWindow, clipboard, dialog, shell as electronShell, nativeImage } from 'electron';
import { openUrl } from './browser-launcher';
import { isOpenPathAllowed } from './ext-scheme';
import * as path from 'path';
import * as fs from 'fs';
import * as cp from 'child_process';
import { URL } from 'url';
import { BootConfig, getWebappBaseUrl } from './boot';
import { crashNetNoteQuitSource } from './crash-net';
import { mi } from './main-i18n';
import { addAssetRoot, _assetFileWorkspaceRoots, diskFreeBatch } from './asset-protocol';
import { _windowProjectMap, _projectWindowMap, createWindow, editorFontSize, saveEditorFontSize, setEditorFontSize, broadcastEditorFontSize, bypassCloseConfirm, updateWingMinSize, setWindowWingState, recordWindowOpen, openDevToolsTracked, quitAllApp } from './window-manager';
import { revealWindow, sendWindowToTray } from './tray';
import { StateStore } from './state-sqlite';
import { DownloadService } from './download-service';
import { injectDevToolsConsoleButtons } from './devtools-inject';
import { isPyBrokerReady, resolvePythonPath } from './py-broker';
import { titleDevToolsForWindow } from './devtools-title';
import { _consoleBuffer } from './window-manager';
import { refreshWindowEntry } from './squad-manager';
import { claimProject } from './project-lock';
import { applyMenuSchema, MenuSchema } from './menu-builder';
import { HashService } from './hash-service';
import { CacheStore } from './cache-store';
import { getComponentBin } from './component-checker';

// ═══ 跨窗口脏文件快照（主进程内存，所有窗口共享） ═══
const _dirtySnapshots = new Map<string, string>();  // normalizedPath → latest dirty content

export function registerMiscIpc(
    portableRoot: string,
    portableCache: string,
    appVersion: string,
    isDevFlag: boolean,
    downloadService: DownloadService,
    stateStore: StateStore,
    getMainWindow: () => any,
    bootConfig: BootConfig,
    hashService: HashService,
    cacheStore: CacheStore,
): void {
    // ═══ hash:buffer — SHA256/xxh64 fingerprinting ═══
    ipcMain.handle('qqqide:hash:buffer', async (_e, b64: string, mode?: 'fast' | 'strong' | 'both') => {
        try {
            const buf = Buffer.from(b64, 'base64');
            return hashService.hashBuffer(buf, mode || 'fast');
        } catch (e: any) {
            console.warn('[hash:buffer] failed:', e && e.message);
            return null;
        }
    });

    // ═══ hash:file — SHA256/xxh64 file fingerprinting（mtime+size 缓存）═══
    //   2026-09-14: preload 早已暴露 bridge.hash.file（thumbnail-cache / 粘贴去重主路依赖），
    //   但主进程从未注册 handler → 一切调用静默 reject（桥悬空）。此处补全唯一实现。
    ipcMain.handle('qqqide:hash:file', async (_e, p: string, mode?: 'fast' | 'strong' | 'both') => {
        try {
            if (!p || typeof p !== 'string') { return null; }
            return await hashService.hashFile(p, mode || 'fast');
        } catch (e: any) {
            console.warn('[hash:file] failed:', p, e && e.message);
            return null;
        }
    });

    // ═══ cache (KV + bucketed file cache rooted at portable.cache) ═══
    ipcMain.handle('qqqide:cache:get', async (_e, key: string) => {
        return await cacheStore.get(key);
    });
    ipcMain.handle('qqqide:cache:put', async (_e, key: string, value: any, opts?: any) => {
        return await cacheStore.put(key, value, opts);
    });
    ipcMain.handle('qqqide:cache:has', async (_e, key: string) => {
        return await cacheStore.has(key);
    });
    ipcMain.handle('qqqide:cache:delete', async (_e, key: string) => {
        return await cacheStore.del(key);
    });
    ipcMain.handle('qqqide:cache:path', async (_e, key: string) => {
        return await cacheStore.path(key);
    });
    ipcMain.handle('qqqide:cache:bucketPath', async (_e, sig: string, ext?: string) => {
        return cacheStore.bucketPath(sig, ext);
    });

    // ═══ klipzap 中心剪贴板机 ═══
    // probe — 零 spawn，纯 Electron 内置，sub-ms
    ipcMain.handle('qqqide:clipboard:probe', async () => {
        const fmts = clipboard.availableFormats();
        const fmtSet = new Set(fmts.map((f: string) => f.toLowerCase()));
        // ★ Windows 上 Electron 把 CF_HDROP 映射成 'text/uri-list'（实测：资源管理器 Ctrl+C 后
        //   availableFormats() 只有 ["text/uri-list"]——既无 CF_HDROP 也无 FileNameW）。
        //   旧判据只认 hdrop/filenamew/filename → hasFile 在 Windows 恒 false，
        //   于是「DOM 里没有 file item」的粘贴全部静默返回（=用户看到的一切「粘不进去」）。
        const hasFileList = fmtSet.has('text/uri-list') || fmtSet.has('files');
        return {
            hasText: fmtSet.has('text/plain') || fmtSet.has('text/utf8') || fmtSet.has('text'),
            hasHtml: fmtSet.has('text/html'),
            hasImage: fmtSet.has('image/png') || fmtSet.has('image/bmp') || fmtSet.has('image/jpeg') || fmtSet.has('image/tiff') || fmtSet.has('image/webp'),
            hasFile: hasFileList || fmtSet.has('hdrop') || fmtSet.has('cf_hdrop') || fmtSet.has('filenamew') || fmtSet.has('filename'),
            _rawFormats: fmts.slice(0, 20),
        };
    });

    // readHtml
    ipcMain.handle('qqqide:clipboard:readHtml', async () => {
        try { return clipboard.readHTML(); } catch { return ''; }
    });

    // writeText / readText / readImage / hasImage
    ipcMain.handle('qqqide:clipboard:writeText', async (_e, s: string) => clipboard.writeText(String(s)));
    ipcMain.handle('qqqide:clipboard:readText', async () => clipboard.readText());
    ipcMain.handle('qqqide:clipboard:readImage', async () => { var img = clipboard.readImage(); return img.isEmpty() ? null : img.toDataURL(); });
    ipcMain.handle('qqqide:clipboard:hasImage', async () => !clipboard.readImage().isEmpty());

    // readFiles(mac) — NSPasteboard 全量读取（pyobjc 助手）；Electron 原生单文件兜底
    //   对位物 = Win 的 CF_HDROP：Finder 复制文件 → public.file-url / NSFilenamesPboardType
    async function _readFilesMac(): Promise<string[]> {
        try {
            const py = getComponentBin(portableRoot, 'python');
            const script = path.join(__dirname, 'mac-pasteboard.py');
            if (py && fs.existsSync(script)) {
                const out = await new Promise<string>((resolve, reject) => {
                    cp.execFile(py, ['-u', script, 'files'], { timeout: 8000, encoding: 'utf8' }, (err, stdout) => {
                        if (err) { reject(err); return; }
                        resolve(stdout || '');
                    });
                });
                const lines = String(out).split(/\r?\n/).map(s => s.trim())
                    .filter(s => s.length > 0 && fs.existsSync(s));
                if (lines.length > 0) return lines;
            }
        } catch { /* → Electron 原生兜底 */ }
        try {
            const u = String(clipboard.read('public.file-url') || '');
            const m = u.match(/^file:\/\/(?:localhost)?(\/.+)$/);
            if (m) {
                const p = decodeURIComponent(m[1]);
                if (fs.existsSync(p)) return [p];
            }
        } catch { /* ignore */ }
        return [];
    }

    // readFiles — 剪贴板文件列表（唯一真相 = CF_HDROP）
    // ★ 读取主路必须走 CF_HDROP：FileNameW / FileName 是资源管理器遗留的「单条」格式——
    //   多选复制时里面只有一条路径（实锤：45 个文件只粘上 1 个，且恰是资源管理器焦点那个）。
    //   旧实现拿 FileNameW 当快路径 + `if (real.length > 0) return real` 早退 → 永远读不到全量；
    //   qd 自己的 writeFiles 把全量写进 FileNameW，所以只有「Roam 复制」能多选粘贴，假象是
    //   「资源管理器复制不行」。（PS 冷启动 1.5~3s 曾致粘贴假死感，故保留 python 百毫秒快路）
    // 次序：① 内置 Python ctypes 直读 CF_HDROP（全量，~百毫秒）→ ② PS GetFileDropList → ③ FileNameW（legacy 单条，仅前两路全败时兜底）
    // expected（可选）= 渲染层 DOM 侧看到的条目数；仅用于「读少了」告警，绝不截断结果。
    // ★ 链路报告（唯一落点 _lastRead）：渲染层在粘贴失败时取走 → bridge.log → events.log。
    //   没有这份记录，客户端现场只能得到「什么都没发生」——查不出是哪一路断的。
    let _lastRead: any = null;
    // ★ Python 负缓存：解释器缺失/坏包/超时时别让每次粘贴都白等 6s——
    //   连败 2 次起 10 分钟直接跳到 PowerShell（每次尝试仍照常写进报告）。
    let _pyFailN = 0;
    let _pySkipUntil = 0;

    ipcMain.handle('qqqide:clipboard:readFiles', async (_e, expected?: number) => {
        const _t0 = Date.now();
        const _rep: any = { ts: _t0, exp: Number(expected) || 0, n: 0, src: '', ms: 0, errs: [] as string[] };
        const _fin = (arr: string[], src: string) => {
            _rep.n = arr.length; _rep.src = src; _rep.ms = Date.now() - _t0;
            if (_rep.exp > 0 && arr.length > 0 && arr.length < _rep.exp) { _rep.errs.push('short:' + arr.length + '/' + _rep.exp); }
            _lastRead = _rep;
            return arr;
        };
        if (process.platform === 'darwin') return _fin(await _readFilesMac(), 'mac');
        // ★ Linux（2026-10-05）：freedesktop 文件剪贴板——GNOME/Nautilus/KDE 复制文件 = text/uri-list
        //   （GNOME 另置 x-special/gnome-copied-files）；两目标依次尝试，file:// URI → 本地路径
        if (process.platform === 'linux') {
            try {
                const parseUris = (buf: Buffer | null): string[] => {
                    if (!buf || !buf.length) return [];
                    const out: string[] = [];
                    const lines = buf.toString('utf8').split(/\r?\n/);
                    for (const raw of lines) {
                        const s = raw.trim();
                        if (!s || s.charAt(0) === '#') continue;
                        if (s === 'copy' || s === 'cut') continue; // gnome-copied-files 首行语义标记
                        if (s.indexOf('file://') !== 0) continue;
                        let p = s.slice(7);
                        if (p.charAt(0) !== '/') { const sl = p.indexOf('/'); p = sl >= 0 ? p.slice(sl) : ''; }
                        try { p = decodeURIComponent(p); } catch { /* 保持原样 */ }
                        if (!p) continue;
                        try { if (fs.existsSync(p)) out.push(p); } catch { /* skip */ }
                    }
                    return out;
                };
                let found = parseUris(clipboard.readBuffer('text/uri-list'));
                if (found.length === 0) { try { found = parseUris(clipboard.readBuffer('x-special/gnome-copied-files')); } catch { /* ignore */ } }
                return _fin(found, 'linux-uri');
            } catch (e) { console.warn('[klipzap] readFiles(linux) failed:', e); return _fin([], 'linux-error'); }
        }
        if (process.platform !== 'win32') return _fin([], 'unsupported');
        const _expectWarn = (got: string[]) => {
            const exp = Number(expected) || 0;
            if (exp > 0 && got.length > 0 && got.length < exp) {
                console.warn('[klipzap] readFiles: 只读到 ' + got.length + '/' + exp + ' 条（剪贴板格式不全）');
            }
            return got;
        };
        // ① 快路径（全量权威）：内置 Python ctypes 直读 CF_HDROP（与 writeFiles 同一件：win-pasteboard.py）
        if (Date.now() < _pySkipUntil) {
            _rep.errs.push('py:cooldown');
        } else try {
            const py = resolvePythonPath(portableRoot);
            const pyScript = path.join(__dirname, 'win-pasteboard.py');
            if (!py) { _rep.errs.push('py:not-found'); }
            else if (!fs.existsSync(pyScript)) { _rep.errs.push('py:script-missing'); }
            if (py && fs.existsSync(pyScript)) {
                const out = await new Promise<string>((resolve, reject) => {
                    cp.execFile(py, ['-u', pyScript, 'getfiles'], { timeout: 6000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
                        if (err) { reject(err); return; }
                        resolve(stdout || '');
                    });
                });
                const txt = String(out).trim();
                if (txt) {
                    let list: string[] = [];
                    try { list = JSON.parse(Buffer.from(txt, 'base64').toString('utf8')) || []; } catch { list = []; }
                    const real: string[] = [];
                    for (const p of list) {
                        if (typeof p !== 'string' || !p) continue;
                        try { if (fs.existsSync(p)) real.push(p); } catch { /* skip */ }
                    }
                    if (real.length > 0) return _fin(_expectWarn(real), 'python');
                    _rep.errs.push('py:empty');
                }
            }
        } catch (e: any) {
            // python 不可用/非文件剪贴板 → 下一路（原因照实记入报告）
            _pyFailN++;
            if (_pyFailN >= 2) { _pySkipUntil = Date.now() + 10 * 60 * 1000; }
            _rep.errs.push('py:' + String((e && (e.message || e.code)) || e).slice(0, 160));
        }
        try {
            // ★ 2026-08-24: PowerShell 5.1 管道输出默认 ANSI(GBK)——中文路径经 execFile
            //   UTF-8 解码变乱码 → stat ENOENT → copyFile 静默 false → roam "1 copied 假成功"。
            //   脚本首行强制 [Console]::OutputEncoding=UTF8 + execFile 显式 utf8，双保险。
            const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$list = [System.Windows.Forms.Clipboard]::GetFileDropList()
if ($list -and $list.Count -gt 0) {
    foreach ($f in $list) { Write-Output $f }
}
`.trim();
            const result = await new Promise<string>((resolve, reject) => {
                cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
                    timeout: 5000,
                    windowsHide: true,
                    encoding: 'utf8',
                }, (err, stdout) => {
                    if (err) { reject(err); return; }
                    resolve(stdout || '');
                });
            });
            const lines = result.split(/\r?\n/).map(s => s.trim()).filter(s => s.length > 0);
            if (lines.length > 0) return _fin(_expectWarn(lines), 'powershell');
            _rep.errs.push('ps:empty');
        } catch (e: any) {
            console.warn('[klipzap] readFiles(PS) failed:', e);
            _rep.errs.push('ps:' + String((e && (e.message || e.code)) || e).slice(0, 160));
        }
        // ③ 最后兜底：Electron 原生 FileNameW（legacy 单条格式——多选复制只有一条，禁作主路）
        try {
            const rawBuf = clipboard.readBuffer('FileNameW');
            if (rawBuf && rawBuf.length > 0) {
                const parts = rawBuf.toString('utf16le').split('\0').map(s => s.trim()).filter(s => s.length > 0);
                const real: string[] = [];
                for (const p of parts) {
                    try { if (fs.existsSync(p)) real.push(p); } catch { /* skip */ }
                }
                if (real.length > 0) return _fin(_expectWarn(real), 'filenamew');
                _rep.errs.push('fnw:empty');
            } else { _rep.errs.push('fnw:absent'); }
        } catch (e: any) { _rep.errs.push('fnw:' + String((e && e.message) || e).slice(0, 120)); }
        return _fin([], 'none');
    });

    // 最近一次“读文件剪贴板”的链路报告（渲染层粘贴失败时取走 → 写进 events.log）
    ipcMain.handle('qqqide:clipboard:lastRead', () => _lastRead);

    // writeFiles — 剪贴板「文件列表」写入（Win=CF_HDROP / mac=NSPasteboard）
    // ★ 2026-09-27 竞态根治（q292 实测定案）: 原实现仅 PowerShell —— 冷启动实测 3.1~3.2s；
    //   Roam Ctrl+C 是先写「文本路径」（瞬时）再走本机（慢）→ 3 秒窗口内粘贴只拿到文本路径
    //   （用户实测「一会儿好一会儿不行」：秒粘=纯文本 / 等到落地=相框）。
    //   现快路径 = 内置 Python ctypes 原子写（win-pasteboard.py：CF_HDROP + FileNameW +
    //   FileName，实测 ~120ms，快 25 倍）；PowerShell 降为兜底（附重试防剪贴板被短暂占用）。
    ipcMain.handle('qqqide:clipboard:writeFiles', async (_e, paths: string[]) => {
        if (!paths || paths.length === 0) return false;
        // ★ 2027-01-02 存在性闸门（q297 f184 现场）：磁盘上没有的路径写进剪贴板只会得到一条死路径——
        //   粘贴侧 readFiles 按 existsSync 过滤（到处粘不出来）、kope-a 的 hasUrls 分支按 os.path.exists
        //   过滤（卡片不出现）、mem 本来就读不到像素。全灭 → 如实 false（调用方据此自愈或如实报错）；
        //   混着死路径 → 只写活着的那几条。
        const list = paths.filter((p): p is string => {
            if (typeof p !== 'string' || !p) return false;
            try { return fs.existsSync(p); } catch { return false; }
        });
        if (list.length === 0) {
            console.warn('[klipzap] writeFiles: 无一条路径在磁盘上 → 拒绝写入（防假成功）');
            return false;
        }

        // ⓪ mac: pyobjc 助手写 NSPasteboard（writeObjects NSURL + 经典 NSFilenamesPboardType 追加）
        //   对位物 = Win 的 CF_HDROP；py 不可用/失败 → 返回 false（渲染层回退文本路径，零回归）
        if (process.platform === 'darwin') {
            try {
                const py = resolvePythonPath(portableRoot);
                const script = path.join(__dirname, 'mac-pasteboard.py');
                const b64 = Buffer.from(JSON.stringify(list), 'utf8').toString('base64');
                if (py && fs.existsSync(script) && b64.length < 24000) {
                    const rc = await new Promise<number>((resolve) => {
                        let done = false;
                        const finish = (code: number) => { if (!done) { done = true; resolve(code); } };
                        try {
                            const child = cp.spawn(py, [script, 'setfiles', b64], { windowsHide: true, stdio: 'ignore' });
                            const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish(-2); }, 8000);
                            child.on('exit', (code: number | null) => { clearTimeout(timer); finish(code == null ? -1 : code); });
                            child.on('error', () => { clearTimeout(timer); finish(-1); });
                        } catch { finish(-1); }
                    });
                    if (rc === 0) return true;
                    console.warn('[klipzap] writeFiles(mac) rc=' + rc);
                }
            } catch (e) { console.warn('[klipzap] writeFiles(mac) error:', e); }
            return false;
        }
        // ★ Linux（2026-10-05）：写 freedesktop 文件剪贴板——text/uri-list（Nautilus/KDE/GTK 粘贴通用标准；
        //   Electron 单次 writeBuffer 仅能持单格式 → 取覆盖面最广的 uri-list；路径段转义 # ? 防 URI 截断）
        if (process.platform === 'linux') {
            try {
                const uriBuf = Buffer.from(list.map((p) => 'file://' + encodeURI(String(p).replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')).join('\r\n') + '\r\n', 'utf8');
                clipboard.writeBuffer('text/uri-list', uriBuf);
                return true;
            } catch (e) { console.warn('[klipzap] writeFiles(linux) failed:', e); return false; }
        }
        if (process.platform !== 'win32') return false;

        // ① 快路径: 内置 Python ctypes（零依赖，冷启动 ~百毫秒；base64 JSON 传参零转义死角）
        try {
            const py = resolvePythonPath(portableRoot);
            const script = path.join(__dirname, 'win-pasteboard.py');
            const b64 = Buffer.from(JSON.stringify(list), 'utf8').toString('base64');
            if (py && fs.existsSync(script) && b64.length < 24000) {
                const rc = await new Promise<number>((resolve) => {
                    let done = false;
                    const finish = (code: number) => { if (!done) { done = true; resolve(code); } };
                    try {
                        const child = cp.spawn(py, [script, 'setfiles', b64], { windowsHide: true, stdio: 'ignore' });
                        const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } finish(-2); }, 8000);
                        child.on('exit', (code: number | null) => { clearTimeout(timer); finish(code == null ? -1 : code); });
                        child.on('error', () => { clearTimeout(timer); finish(-1); });
                    } catch { finish(-1); }
                });
                if (rc === 0) return true;
                console.warn('[klipzap] writeFiles fast path rc=' + rc + ' → PowerShell fallback');
            }
        } catch (e) { console.warn('[klipzap] writeFiles fast path error:', e); }

        // ② 兜底: PowerShell（冷启动 1.5~3s；SetFileDropList 附重试防剪贴板被短暂占用）
        try {
            const escapedPaths = list.map(p => `$col.Add('${p.replace(/'/g, "''")}')`).join('\n');
            const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$col = New-Object System.Collections.Specialized.StringCollection
${escapedPaths}
$ok = $false
for ($i = 0; $i -lt 10; $i++) {
    try { [System.Windows.Forms.Clipboard]::SetFileDropList($col); $ok = $true; break } catch { Start-Sleep -Milliseconds 80 }
}
if (-not $ok) { throw 'SetFileDropList failed' }
`.trim();
            await new Promise<void>((resolve, reject) => {
                cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
                    timeout: 8000,
                    windowsHide: true,
                }, (err) => {
                    if (err) { reject(err); return; }
                    resolve();
                });
            });
            return true;
        } catch (e) {
            console.warn('[klipzap] writeFiles failed:', e);
            return false;
        }
    });

    // writeImage — 图片进内存（写图像数据到剪贴板，可粘贴到聊天/画布）
    ipcMain.handle('qqqide:clipboard:writeImage', async (_e, payload: { path?: string; dataUrl?: string }) => {
        try {
            let img: Electron.NativeImage | null = null;
            if (payload && typeof payload.path === 'string' && payload.path) {
                img = nativeImage.createFromPath(payload.path);
            } else if (payload && typeof payload.dataUrl === 'string' && payload.dataUrl) {
                img = nativeImage.createFromDataURL(payload.dataUrl);
            }
            if (!img || img.isEmpty()) return false;
            clipboard.writeImage(img);
            return true;
        } catch (e) {
            console.warn('[klipzap] writeImage failed:', e);
            return false;
        }
    });

    // ---- shell (open file / URL) ----
    // ★ v29 通道绝缘（2026-09-09 q209 f76）：electronShell.openPath（ShellExecuteW）把打开目标
    //   拉成主进程直系后代永久入圈（F75 实测 roam w 键开 solar-local.html → chrome×38 收养）
    //   → win32 改 cmd 短命 relay：目标 PPID = 已死 cmd 天然孤儿永不进圈；POSIX（open/xdg-open）
    //   天然同语义。/normal 覆盖 windowsHide 的 SW_HIDE 继承（F148 实测定案）。
    ipcMain.handle('qqqide:shell:openPath', async (_e, p: string) => {
        if (!isOpenPathAllowed(p)) {
            console.warn('[shell:openPath] denied (not an absolute local path)');
            return 'not allowed';
        }
        if (process.platform === 'win32' && typeof p === 'string' && p) {
            try {
                // ★ 转义铁律（2026-09-12）：路径必须双引号包裹 + windowsVerbatimArguments（防 & 等字符被 cmd 当分隔符截断）
                const safePath = String(p).replace(/"/g, '');
                const child = cp.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "" /normal "${safePath}"`], {
                    detached: true,
                    stdio: 'ignore',
                    windowsHide: true,
                    windowsVerbatimArguments: true
                });
                child.unref();
                child.on('error', (e: any) => console.warn('[shell:openPath] relay error', e));
                return '';
            } catch (e) {
                console.warn('[shell:openPath]', e);
                return e instanceof Error ? e.message : String(e);
            }
        }
        try { return await electronShell.openPath(p); } catch (e) { console.warn('[shell:openPath]', e); return ''; }
    });
    // 闸门在 openUrl 里（ext-scheme.ts）；这里只把结果透给渲染层
    ipcMain.handle('qqqide:shell:openExternal', async (_e, url: string) => openUrl(url, _e.sender));

    // ★ 定位文件（下载完成后「打开文件夹」）：SHOpenFolderAndSelectItems 语义，explorer 单例激活零新进程
    //   2026-12-11 现场：载荷传的是正斜杠路径（面板自己拼的），Windows shell API 拿到非原生分隔符会静默什么都不做；
    //   而 electronShell.showItemInFolder 本身不回传成败 —— 旧实现「只要调了就 return true」等于把静默失败写成了成功。
    //   现在：先归一成本机原生路径；文件不在了（尚未生成/已被临时区轮转）就退而打开所在目录；两路都不行如实回 false。
    ipcMain.handle('qqqide:shell:showItemInFolder', async (_e, p: string) => {
        try {
            if (typeof p !== 'string' || !p) return false;
            const target = path.normalize(p);
            if (fs.existsSync(target)) { electronShell.showItemInFolder(target); return true; }
            const dir = path.dirname(target);
            if (dir && fs.existsSync(dir)) { await electronShell.openPath(dir); return true; }
        } catch (e) { console.warn('[shell:showItemInFolder]', e); }
        return false;
    });

    // ★ roam 空白区右键 → 在当前目录打开管理员终端 (CMD / PowerShell)
    // 与 q3 openAdminTerminal 百分百一致
    // ★ roam 盘符区 Recycle Bin 点击 → 打开系统回收站（与 q3 openRecycleBin 一致）
    // ★ 2026-08-24 F148 实测定案：explorer 直启参数转发恒失败 / cmd start+windowsHide 弹窗被隐藏 / shell.openExternal ShellExecuteEx 语义零闪窗 ✅
    ipcMain.handle('qqqide:shell:openRecycleBin', async () => {
        try {
            if (process.platform === 'win32') {
                // ★ 2026-08-24 F148 实测定案（窗口枚举实证）：
                //   ① explorer.exe 直启: CreateProcess 参数转发恒失败（exit=1，单实例桌面 explorer 收不到）
                //   ② cmd /c start: spawn+windowsHide:true 时 ShellExecute 打开的窗口被隐藏（实测 spawn 空串标题 弹窗/隐藏 对照）；exec 可弹但闪 cmd 黑窗
                //   ③ electron shell.openExternal: ShellExecuteEx 语义，零闪窗零 cmd 零转义坑，实测弹『回收站』窗口 ✅
                await electronShell.openExternal('shell:RecycleBinFolder');
            } else if (process.platform === 'darwin') {
                cp.spawn('open', [path.join(require('os').homedir(), '.Trash')], { detached: true }).unref();
            } else {
                const trashPath = path.join(require('os').homedir(), '.local/share/Trash');
                if (fs.existsSync(trashPath)) {
                    cp.spawn('xdg-open', [trashPath], { detached: true }).unref();
                }
            }
        } catch (e) { console.warn('[openRecycleBin]', e); }
        return true;
    });

    // ★ 终端启动探测（唯一机）：只有真起来（'spawn' 事件）才算成功。
    //   ENOENT 是异步 'error' 事件——try/catch 抓不到；旧实现因此有两个病：
    //   ① 找不到命令时 spawned 已被置 true → xterm 兜底永远走不到；
    //   ② 没有 'error' 监听 → 主进程未捕获异常（能带走整个 IDE）。
    //   返回 boolean，调用方按真值决定是否试下一个 / 如实报错（禁静默失败）。
    function _spawnProbe(cmd: string, args: string[], opts: any): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            let child: any;
            try { child = cp.spawn(cmd, args, opts); } catch { resolve(false); return; }
            let settled = false;
            const settle = (okv: boolean) => { if (settled) { return; } settled = true; resolve(okv); };
            child.once('error', () => settle(false));
            child.once('spawn', () => { settle(true); try { child.unref(); } catch { /* detached 失败不影响已起来的终端 */ } });
            // 迟到/后续错误恒有人接（无监听 = uncaught）
            child.on('error', (err: any) => { console.warn('[openTerminal] child:', err && err.message); });
            // 极端情况既无 spawn 也无 error → 别把用户卡在探测里
            setTimeout(() => settle(true), 1200);
        });
    }

    // ★ 终端唯一入口（键 m/p + Roam 空白区右键共用）：
    //   win32 = 管理员 CMD / PowerShell（UAC 提权）；
    //   darwin/linux = 系统终端，普通权限（禁提权：终端必须是用户自己的壳，不是我们的 root 代理）。
    //   返回诚实体 { ok, terminal?, error? }：一条都起不来必须能让界面报出来。
    ipcMain.handle('qqqide:shell:openTerminal', async (_e, p: string, termType: string) => {
        const absPath = path.resolve(p);
        try {
            if (process.platform === 'win32') {
                // ★ 2026-12-10（PR#27 的规则，取规则不取补丁）：路径绝不进「会被再解析一次」的字符串。
                //   旧写法把路径放进 PowerShell 双引号字符串里（外面再包 -LiteralPath 的单引号）——
                //   那层双引号会让 PowerShell 对路径里的 `$` 与反引号做变量/转义插值；cmd 那一支更危险
                //   （路径里的 %VAR% 会被展开）。
                //   现在路径只作为一个 PowerShell 单引号字面量出现在 -WorkingDirectory 参数上（' 已按 '' 加倍），
                //   子进程自己的命令行里根本没有路径 —— 任何一层都没有可插值的位置。
                const safePath = absPath.replace(/'/g, "''");
                if (termType === 'powershell') {
                    const psScript = `Start-Process powershell.exe -ArgumentList '-NoExit' -WorkingDirectory '${safePath}' -Verb RunAs`;
                    const okPs = await _spawnProbe('powershell.exe', ['-NoProfile', '-Command', psScript], { windowsHide: true, shell: false });
                    return okPs ? { ok: true, terminal: 'powershell' } : { ok: false, error: 'spawn-failed' };
                }
                const psScript = `Start-Process cmd.exe -ArgumentList '/k' -WorkingDirectory '${safePath}' -Verb RunAs`;
                const okCmd = await _spawnProbe('powershell.exe', ['-NoProfile', '-Command', psScript], { windowsHide: true, shell: false });
                return okCmd ? { ok: true, terminal: 'cmd' } : { ok: false, error: 'spawn-failed' };
            }
            if (process.platform === 'darwin') {
                // 普通权限 + 已 cd；AppleScript 字面量里 \ 与 " 必须转义（shell 层用单引号）
                const shPath = absPath.replace(/'/g, "'\\''");
                const asLit = (`cd '${shPath}'`).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                const okTerm = await _spawnProbe('osascript', [
                    '-e', `tell application "Terminal" to do script "${asLit}"`,
                    '-e', 'tell application "Terminal" to activate',
                ], { stdio: 'ignore', detached: true });
                if (okTerm) { return { ok: true, terminal: 'Terminal' }; }
                // 兜底：Terminal.app 拒绝 AppleScript（极罕见）→ 直接开一个窗口（无 cd，但可用）
                const okOpen = await _spawnProbe('open', ['-a', 'Terminal', absPath], { stdio: 'ignore', detached: true });
                return okOpen ? { ok: true, terminal: 'Terminal' } : { ok: false, error: 'no-terminal' };
            }
            // linux / 其它 POSIX：按常见终端逐个探测（异步 error 才判失败，禁提前置真）
            const terminals = [
                { cmd: 'gnome-terminal', args: ['--working-directory=' + absPath] },
                { cmd: 'konsole', args: ['--workdir', absPath] },
                { cmd: 'xfce4-terminal', args: ['--working-directory=' + absPath] },
                { cmd: 'mate-terminal', args: ['--working-directory=' + absPath] },
                { cmd: 'tilix', args: ['--working-directory=' + absPath] },
                { cmd: 'lxterminal', args: ['--working-directory=' + absPath] },
                { cmd: 'x-terminal-emulator', args: [] },
            ];
            for (const t of terminals) {
                if (await _spawnProbe(t.cmd, t.args, { cwd: absPath, detached: true, stdio: 'ignore' })) {
                    return { ok: true, terminal: t.cmd };
                }
            }
            const xPath = absPath.replace(/'/g, "'\"'\"'");
            const okX = await _spawnProbe('xterm', ['-e', 'bash', '-c', `cd '${xPath}' ; exec bash`], { cwd: absPath, detached: true, stdio: 'ignore' });
            return okX ? { ok: true, terminal: 'xterm' } : { ok: false, error: 'no-terminal' };
        } catch (e: any) {
            console.warn('[openTerminal]', e && e.message);
            return { ok: false, error: 'spawn-failed' };
        }
    });

    // ---- drives / diskFree ----
    ipcMain.handle('qqqide:fs:drives', async () => {
        const drives: string[] = [];
        if (process.platform === 'win32') {
            for (let i = 65; i <= 90; i++) {
                const d = String.fromCharCode(i) + ':\\';
                try { if (fs.existsSync(d)) drives.push(d); } catch { /* skip */ }
            }
            if (drives.length === 0) drives.push('C:\\');
        } else {
            drives.push('/');
        }
        return drives;
    });

    ipcMain.handle('qqqide:fs:diskFree', async (_e, drives: string[]) => {
        return await diskFreeBatch(portableRoot, drives);
    });

    // ---- dialogs ----
    ipcMain.handle('qqqide:dialog:open', async (_e, opts) => {
        const mainWindow = BrowserWindow.getAllWindows()[0] || null;
        if (!mainWindow) { return null; }
        const result = await dialog.showOpenDialog(mainWindow, opts || {});
        try {
            const wantsDir = !!(opts && Array.isArray(opts.properties) && opts.properties.indexOf('openDirectory') !== -1);
            if (result && Array.isArray(result.filePaths)) {
                for (const p of result.filePaths) {
                    if (!p) { continue; }
                    if (wantsDir) {
                        addAssetRoot(p, stateStore);
                    } else {
                        const dir = path.dirname(p);
                        if (dir) { addAssetRoot(dir, stateStore); }
                    }
                }
            }
        } catch (e) {
            console.warn('[qqqide:dialog:open] asset-root auto-extend failed:', e);
        }
        return result;
    });

    ipcMain.handle('qqqide:dialog:save', async (_e, opts) => {
        const mainWindow = BrowserWindow.getAllWindows()[0] || null;
        if (!mainWindow) { return null; }
        return dialog.showSaveDialog(mainWindow, opts || {});
    });

    ipcMain.handle('qqqide:dialog:message', async (_e, opts) => {
        const mainWindow = BrowserWindow.getAllWindows()[0] || null;
        if (!mainWindow) { return null; }
        return dialog.showMessageBox(mainWindow, opts || {});
    });

    // ---- download（用户可见下载：保存对话框/静默直存 + DownloadService 流式落盘/进度/取消）----
    // ★ 唯一下载机：用户可见下载走 start/cancel/list，程序化取字节走 toFile。禁第二套 HTTP 实现。
    // ★ 2026-09-14：DownloadService 与 preload bridge.download 早已存在，但 IPC 层从未注册（桥悬空）——此处补全。
    // ★ 2026-09-14 v2（目录记忆）：saveAs!==false → 弹保存对话框（defaultPath=dir，记住上次目录）；
    //   saveAs:false + dir 存在 → 静默直存（重名自动「name_1.ext」绝不覆盖——2026-09-26 起 Roam 风格末尾下划线；覆盖仅限对话框路径=用户已确认）；
    //   返回值带 dir/fileName（最终落盘）供渲染层记忆上次目录（download-machine.js qqq.download.lastDir）。
    ipcMain.handle('qqqide:download:start', async (e, opts: any) => {
        try {
            const o = opts || {};
            const url = String(o.url || '');
            if (!/^https?:\/\//i.test(url)) { return { ok: false, error: 'invalid_url' }; }
            let dir = typeof o.dir === 'string' && o.dir ? o.dir : '';
            let fileName = String(o.fileName || o.filename || '').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').trim();
            const wantDialog = o.saveAs !== false;
            const dirOk = (() => { try { return !!dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory(); } catch { return false; } })();
            if (wantDialog || !dirOk) {
                const win = BrowserWindow.fromWebContents(e.sender) || BrowserWindow.getAllWindows()[0] || null;
                let defDir = '';
                if (dirOk) { defDir = dir; }
                else { try { defDir = app.getPath('downloads'); } catch { /* ignore */ } }
                const save = await dialog.showSaveDialog(win as any, {
                    title: mi('main.dlg.saveFile'),
                    defaultPath: fileName ? path.join(defDir, fileName) : (defDir || undefined),
                });
                if (save.canceled || !save.filePath) { return { ok: false, canceled: true }; }
                dir = path.dirname(save.filePath);
                fileName = path.basename(save.filePath);
                // 对话框已确认覆盖 → 先删旧文件（下载服务对已存在文件走续传语义，与「保存覆盖」相撞）
                try {
                    const fp = path.join(dir, fileName);
                    if (fileName && fs.existsSync(fp)) { fs.unlinkSync(fp); }
                } catch { /* ignore */ }
            } else {
                // 静默直存（记住的上次目录）：重名自动唯一化——绝不覆盖用户已有文件
                if (!fileName) { fileName = 'download'; }
                const dot = fileName.lastIndexOf('.');
                const base = dot > 0 ? fileName.slice(0, dot) : fileName;
                const ext = dot > 0 ? fileName.slice(dot) : '';
                let i = 1;
                let fp = path.join(dir, base + ext);
                while (fs.existsSync(fp)) { fp = path.join(dir, base + '_' + (i++) + ext); }
                fileName = path.basename(fp);
            }
            const entry = downloadService.start({ url, dir, fileName: fileName || undefined, sha256: o.sha256, headers: o.headers });
            return { ok: true, id: entry.id, filePath: entry.filePath, totalBytes: entry.totalBytes, dir, fileName };
        } catch (err: any) {
            return { ok: false, error: String((err && err.message) || err) };
        }
    });

    ipcMain.handle('qqqide:download:cancel', async (_e, id: string) => {
        try {
            const ent = downloadService.list().find(x => x.id === id) || null;
            const ok = downloadService.cancel(String(id || ''));
            // 取消 = 清半截文件（用户保存语义：重下即全新；避免目标目录留残体）
            if (ok && ent && ent.filePath) {
                setTimeout(() => { try { if (fs.existsSync(ent.filePath)) { fs.unlinkSync(ent.filePath); } } catch { /* ignore */ } }, 300);
            }
            return ok;
        } catch { return false; }
    });

    ipcMain.handle('qqqide:download:list', async () => {
        try { return downloadService.list(); } catch { return []; }
    });

    // ---- download:toFile（AI 工具/图像资产用：进程内取字节，零外部程序）----
    // ★ 任何「给我把这段 URL 落成文件」的诉求都走这里。禁再 spawn curl。
    ipcMain.handle('qqqide:download:toFile', async (_e, req: any) => {
        try {
            const o = req || {};
            const url = String(o.url || '');
            const target = String(o.path || o.filePath || '');
            if (!url || !target) { return { ok: false, code: 'bad-url', message: 'url and path are required', bytes: 0, status: 0, path: target, elapsedMs: 0 }; }
            if (!path.isAbsolute(target)) { return { ok: false, code: 'write', message: 'path must be absolute', bytes: 0, status: 0, path: target, elapsedMs: 0 }; }
            const r = await downloadService.toFile(url, target, {
                timeoutMs: Number(o.timeoutMs) || 60000,
                maxBytes: Number(o.maxBytes) || undefined,
                headers: o.headers && typeof o.headers === 'object' ? o.headers : undefined,
            });
            return r;
        } catch (err: any) {
            return { ok: false, code: 'net', message: String((err && err.message) || err), bytes: 0, status: 0, path: '', elapsedMs: 0 };
        }
    });

    // ---- asset-roots ----
    ipcMain.handle('qqqide:assetRoots:add', async (_e, absDir: string) => addAssetRoot(absDir, stateStore));
    ipcMain.handle('qqqide:assetRoots:list', async () => Array.from(_assetFileWorkspaceRoots));
    ipcMain.handle('qqqide:assetRoots:remove', async (_e, absDir: string) => {
        if (!absDir) { return false; }
        const ok = _assetFileWorkspaceRoots.delete(path.normalize(absDir));
        if (ok) {
            const arr = Array.from(_assetFileWorkspaceRoots);
            try { stateStore.set('qqqide', 'asset_roots', arr); } catch { /* ignore */ }
        }
        return ok;
    });

    // ---- hard refresh (Ctrl+Shift+R equivalent) ——
    ipcMain.handle('qqqide:shell:hardRefresh', (e) => {
        const wc = e.sender;
        if (wc && !wc.isDestroyed()) { wc.reloadIgnoringCache(); }
    });

    // ---- app quit (退出全部窗口) — 菜单退出，跳过关闭确认 ——
    ipcMain.handle('qqqide:app:quitAll', async () => {
        try { crashNetNoteQuitSource('quit-all-ipc'); } catch { /* ignore */ }
        // ★ 唯一实现 = window-manager.quitAllApp（托盘「退出」同源）：整组快照先写死 →
        //   全窗打旁路 → app.quit()；before-quit (shutdown.ts) 负责快照落盘 + 锁清理
        quitAllApp(stateStore);

    });

    // ---- window management ----
    ipcMain.handle('qqqide:window:minimize', (e) => { BrowserWindow.fromWebContents(e.sender)?.minimize(); });
    // ★ 收进托盘（标题栏 ● 钮唯一入口）：结果诚实回给渲染层——
    //   托盘建不起来时窗口已经亮回，渲染层如实上屏（禁「不见了也没图标」的静默失联）
    ipcMain.handle('qqqide:window:to-tray', (e) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win || win.isDestroyed()) { return { ok: false, reason: 'no-window' }; }
        return sendWindowToTray(win);
    });
    ipcMain.handle('qqqide:window:maximize', (e) => { BrowserWindow.fromWebContents(e.sender)?.maximize(); });
    ipcMain.handle('qqqide:window:unmaximize', (e) => { BrowserWindow.fromWebContents(e.sender)?.unmaximize(); });
    ipcMain.handle('qqqide:window:close', (e) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (win && !win.isDestroyed()) { win.close(); }
    });
    // ★ 关闭确认回调：renderer 弹窗确认后调用，绕过 close 事件
    // ★ close() 而非 destroy()：触发 renderer beforeunload → 面板/视口/草稿持久化刷盘
    //   （destroy() 跳过 beforeunload → 持久化 100% 丢失；bypass 标记让 close 直接放行，只关本窗口）
    ipcMain.handle('qqqide:window:close-confirmed', (e) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (win && !win.isDestroyed()) {
            (win as any).__qqqConfirmArmed = false;
            bypassCloseConfirm(win);
            win.close();
        }
    });

    // ★ 确认框取消/遮罩点击/Esc 实际隐藏后 → 解除键盘武装（防后续 Enter 误关）
    ipcMain.handle('qqqide:window:close-confirm-dismissed', (e) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (win) { (win as any).__qqqConfirmArmed = false; }
    });
    ipcMain.handle('qqqide:window:isMaximized', (e) => BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false);
    // ★ 标题唯一权威 = squad-manager: 自动加编队前缀 x■（无编队窗口纯文件夹名）
    ipcMain.handle('qqqide:window:setTitle', (e, s: string) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win) return;
        const folder = _windowProjectMap.get(win.id) || '';
        refreshWindowEntry(win, folder, String(s));
    });
    ipcMain.handle('qqqide:window:toggleDevTools', (e) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win || win.isDestroyed()) { return; }
        const wc = win.webContents;
        if (wc.isDevToolsOpened()) {
            wc.closeDevTools();
        } else {
            // 唯一打开通道：先落归属配对基准 → 开 → devtools-opened 认领改名
            openDevToolsTracked(win);
        }
    });

    // ---- 新窗口 ----
    ipcMain.handle('qqqide:window:new', async (_e, folderPath?: string) => {
        if (folderPath && typeof folderPath === 'string') {
            const normalized = folderPath.replace(/\\/g, '/').replace(/\/$/, '');
            const existingWinId = _projectWindowMap.get(normalized);
            if (existingWinId != null) {
                const existingWin = BrowserWindow.fromId(existingWinId);
                if (existingWin && !existingWin.isDestroyed()) {
                    // ★ 可能已被收进托盘（隐藏）：只 restore+focus 对隐藏窗无效 → 统一走 revealWindow
                    revealWindow(existingWin);
                    return { ok: false, locked: true, existingWindowId: existingWinId };
                }
                _projectWindowMap.delete(normalized);
                _windowProjectMap.delete(existingWinId);
            }
        }
        const newWin = createWindow(portableRoot, portableCache, appVersion, downloadService, stateStore);
        // 绑定主文件夹
        if (folderPath && typeof folderPath === 'string') {
            const normalized = folderPath.replace(/\\/g, '/').replace(/\/$/, '');
            // ★ 项目锁仲裁（2026-08-10 冠军架构）：主进程原子 wx 仲裁取代旧磁盘读-改-写检查
            const claimRes = claimProject(newWin.id, normalized);
            if (!claimRes.ok) {
                console.warn('[window:new] project locked:', normalized, 'reason=' + claimRes.reason);
                try { newWin.destroy(); } catch (_) { }
                return { ok: false, locked: true, existingWindowId: null, reason: claimRes.reason, holder: claimRes.holder || null };
            }
            _windowProjectMap.set(newWin.id, normalized);
            _projectWindowMap.set(normalized, newWin.id);
            // ★ 打开序记录 + 存活快照即时落盘 (2026-08-16)
            recordWindowOpen(newWin.id, normalized, stateStore);
        }
        // ★ 使用本地 webapp 加载新窗口（与首次启动 bootSequence 一致）
        const baseUrl = getWebappBaseUrl(portableRoot, bootConfig, isDevFlag);
        const cacheBust = '&_v=' + encodeURIComponent(appVersion);
        let url: string;
        if (folderPath && typeof folderPath === 'string') {
            url = baseUrl + '?restore=1&folder=' + encodeURIComponent(folderPath) + cacheBust;
        } else {
            url = baseUrl + '?fresh=1' + cacheBust;
        }
        newWin.loadURL(url).then(() => {
            newWin.show();
        }).catch((err: any) => {
            console.error('[window:new] loadURL FAILED:', err);
        });
        return { ok: true, windowId: newWin.id };
    });

    // ---- sync broadcast relay (handle, not on) ----
    ipcMain.handle('qqqide:sync:broadcast', (e, channel: string, data: any) => {
        for (const win of BrowserWindow.getAllWindows()) {
            if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
            try { win.webContents.send('qqqide:sync:message', channel, data); } catch { /* ignore */ }
        }
    });

    // sync state
    let _currentProjectPath: string | null = null;
    ipcMain.handle('qqqide:sync:get-project-path', () => _currentProjectPath);
    ipcMain.handle('qqqide:sync:set-project-path', (e, p: string) => {
        const senderWin = BrowserWindow.fromWebContents(e.sender);
        const mainWindow = getMainWindow();
        if (senderWin !== mainWindow) return;
        _currentProjectPath = p;
    });
    ipcMain.handle('qqqide:sync:get-theme', () => {
        try {
            const mainWindow = getMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
                return mainWindow.webContents.executeJavaScript(
                    'document.documentElement.getAttribute("data-theme") === "dark"'
                );
            }
        } catch (_) { }
        return false;
    });

    // ---- window claim/release ----
    ipcMain.handle('qqqide:window:claimProject', (_e, projectRoot: string) => {
        const win = BrowserWindow.fromWebContents(_e.sender);
        if (!win) return false;
        const normalized = projectRoot.replace(/\\/g, '/').replace(/\/$/, '');
        const oldProject = _windowProjectMap.get(win.id);
        if (oldProject && oldProject !== normalized) {
            _projectWindowMap.delete(oldProject);
        }
        _windowProjectMap.set(win.id, normalized);
        _projectWindowMap.set(normalized, win.id);
        // ★ 打开序记录 (2026-08-16): renderer 绑定主文件夹 → 记打开序 + 刷存活快照
        recordWindowOpen(win.id, normalized, stateStore);
        // ★ DevTools 可能已用 fallback "qqqide" 改名，项目确认后重新改名
        const projName = path.basename(normalized);
        console.log('[devtools] claimProject: winId=' + win.id + ' normalized=' + normalized + ' projName=' + projName);
        // DevTools 已开且已登记 → 按新项目名改名；未开 = 零开销返回
        setTimeout(() => titleDevToolsForWindow(win), 1500);
        return true;
    });

    ipcMain.handle('qqqide:window:releaseProject', (_e, projectRoot: string) => {
        const win = BrowserWindow.fromWebContents(_e.sender);
        if (!win) return false;
        const normalized = projectRoot.replace(/\\/g, '/').replace(/\/$/, '');
        const currentProject = _windowProjectMap.get(win.id);
        if (currentProject === normalized) {
            _windowProjectMap.delete(win.id);
            _projectWindowMap.delete(normalized);
        }
        return true;
    });

    // ★ renderer 可直接调用改 DevTools 标题（项目绑定完成后立即触发）
    ipcMain.handle('qqqide:devtools:rename', (_e, projectRoot: string) => {
        const win = BrowserWindow.fromWebContents(_e.sender);
        if (!win) return false;
        const normalized = projectRoot.replace(/\\/g, '/').replace(/\/$/, '');
        const projName = path.basename(normalized);
        console.log('[devtools] direct-rename: winId=' + win.id + ' projName=' + projName + ' brokerReady=' + isPyBrokerReady());
        // 不延迟 — renderer 调用时项目已绑定；只认本窗已登记句柄，未登记则差集认领
        titleDevToolsForWindow(win);
        return true;
    });

    ipcMain.handle('qqqide:window:adjust-bounds', async (e, deltaLeft: number, deltaRight: number) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win || win.isDestroyed()) return;
        const b = win.getBounds();
        const newX = b.x - deltaLeft;
        const newW = b.width + deltaLeft + deltaRight;
        win.setBounds({ x: newX, y: b.y, width: newW, height: b.height });
    });

    // ---- resize grip: renderer reports desired w/h per frame; main clamps min/max then setBounds (left-top fixed, q.py semantics) ----
    // fire-and-forget (hot path @60fps): no promise overhead; clamp in main so wing min-width is honored live
    ipcMain.on('qqqide:window:resize-grip', (e, w: number, h: number) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win || win.isDestroyed()) return;
        const b = win.getBounds();
        const [minW, minH] = win.getMinimumSize();
        const [maxW, maxH] = win.getMaximumSize();
        let nw = Math.round(Number(w) || 0);
        let nh = Math.round(Number(h) || 0);
        if (minW) nw = Math.max(nw, minW);
        if (minH) nh = Math.max(nh, minH);
        if (maxW) nw = Math.min(nw, maxW);
        if (maxH) nh = Math.min(nh, maxH);
        if (nw === b.width && nh === b.height) return;
        win.setBounds({ x: b.x, y: b.y, width: nw, height: nh });
    });

    // ---- wing state: renderer tells main process which wings are open → update min size ----
    ipcMain.handle('qqqide:wing:state', async (e, leftOpen: boolean, rightOpen: boolean) => {
        const win = BrowserWindow.fromWebContents(e.sender);
        if (!win || win.isDestroyed()) return;
        // ★ 2026-08-09: 同步持久化翼状态（双写 global.sq3 wings_bulbs + ws.sq3 windowWings）
        setWindowWingState(win, leftOpen, rightOpen, stateStore);
    });

    // ---- editor font size (was zoom — now controls text size, not window scale) ----
    // adjust is the hot path (every repeat tick) — no persist, just memory + broadcast
    ipcMain.handle('qqqide:zoom:get', () => editorFontSize);
    ipcMain.handle('qqqide:zoom:set', (_e, size: number) => {
        const s = Math.max(1, Math.min(128, Math.round(Number(size))));
        setEditorFontSize(s);
        saveEditorFontSize(stateStore);
        broadcastEditorFontSize(s);
        return s;
    });
    ipcMain.handle('qqqide:zoom:adjust', (_e, delta: number) => {
        const next = Math.max(1, Math.min(128, Math.round(editorFontSize + Number(delta))));
        setEditorFontSize(next);
        // ★ no saveEditorFontSize here — every adjust tick must be FAST (memory + broadcast only)
        broadcastEditorFontSize(next);
        return next;
    });

    // ---- menu ----
    ipcMain.handle('qqqide:menu:set', (_e, schema: MenuSchema | null) => {
        applyMenuSchema(schema, getMainWindow());
        return true;
    });

    // ---- update ----
    // ★ 2026-08-10 重构：热更通道整体删除（版本 = versions.json 清单编号，更新只随 r 整包交换）。
    //   本文件不再注册热更 IPC；现存 update IPC = mac-updater.ts（mac-state/check/apply）
    //   + update-health.ts（qqqide:update:health 升级健康快照，2026-09-22 设置面板消费）。

    // ═══ 编辑器脏快照 — 跨窗口共享（Layer 2: IDE 领域内视觉一致） ═══
    ipcMain.handle('qqqide:dirty:set', (_e, filePath: string, content: string) => {
        _dirtySnapshots.set(filePath.replace(/\\/g, '/'), content);
    });
    ipcMain.handle('qqqide:dirty:get', (_e, filePath: string) => {
        return _dirtySnapshots.get(filePath.replace(/\\/g, '/')) || null;
    });
    ipcMain.handle('qqqide:dirty:remove', (_e, filePath: string) => {
        _dirtySnapshots.delete(filePath.replace(/\\/g, '/'));
    });
    ipcMain.handle('qqqide:dirty:list', () => {
        return [..._dirtySnapshots.keys()];
    });
}

