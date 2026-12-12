// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// ============================================================================
// component-checker.ts — 运行时组件管理器（唯一真理源: engines/manifest.json）
// 启动时读 manifest → 检查 rank0 组件 → 缺了自动下载 → 服务器改 install_to 客户端自动重组目录
// ============================================================================

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { execSync, spawn } from 'child_process';
import { getDataDir } from './portable-paths';
import { extractZipToDir } from './zip-read';

// ── 类型 ──
interface SrcEntry { url: string; kind: 'zip' | 'tar.gz' | 'binary' | 'sfx7z'; sha256?: string; }

interface ComponentDef {
    bundled?: boolean;
    bg_download?: boolean;
    kind?: string;            // 'files' = 纯文件组件（无二进制，如 vc_runtime）
    install_to: string;
    _platform_subdir?: boolean;
    bin_win?: string | null;
    bin_unix?: string | null;
    verify_args: string[];
    version: string;
    srcs: Record<string, SrcEntry[]>;
    files?: string[];         // kind='files' 时校验的文件清单
    prune?: string[];         // 解压后删除的相对路径清单（零能力项，如文档）
}

interface Manifest {
    _version: number;
    rank0: string[];
    rank1: string[];
    download_cooldown_ms: number;
    components: Record<string, ComponentDef>;
}

interface VersionRecord {
    version: string;
    install_to: string;
    verified_at: number;
}

type VersionsFile = Record<string, VersionRecord>;
interface DownloadLog { [name: string]: { last_fail: number; last_success: number; }; }

// ── 缓存（避免每次查询重读磁盘） ──
let _manifestCache: Manifest | null = null;
let _manifestRoot: string = '';

// ── 工具 ──

function _platformKey(): string {
    const p = process.platform;
    const a = process.arch === 'x64' ? 'x64' : 'arm64';
    if (p === 'win32') return 'win32-x64';
    if (p === 'darwin') return a === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
    return 'linux-x64';
}

function _readJson<T>(filePath: string, fallback: T): T {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

function _writeJson(filePath: string, obj: any): void {
    try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); } catch { }
    const tmp = filePath + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8'); } catch { return; }
    try { fs.renameSync(tmp, filePath); } catch { try { fs.unlinkSync(tmp); } catch {} }
}

/** 异步命令探测（2026-09-24 启动减负）: spawnSync → spawn——组件验证不再阻塞主进程
 *  事件循环（python smoke/self_heal 慢机单次 1~3s，曾在 UI 就绪后与新交互抢帧）。 */
function _cmdOkAsync(binPath: string, args: string[]): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        try {
            const child = spawn(binPath, args, { timeout: 15000, windowsHide: true, stdio: 'ignore' });
            child.on('error', () => resolve(false));
            child.on('close', (code: number | null) => resolve(code === 0));
        } catch { resolve(false); }
    });
}

// ── engines 根目录解析（packaged 模式下 engines 在 resources/app/ 下，dev 模式下在项目根） ──

function _enginesRoot(portableRoot: string): string {
    const resApp = path.join(portableRoot, 'resources', 'app');
    if (fs.existsSync(path.join(resApp, 'engines'))) { return resApp; }
    // ★ mac .app 布局（2026-09-14）: resources/app 挂在 Contents/Resources/app →
    //   portableRoot(= Contents/MacOS) 拼接全线落空 → 组件系统静默跳过、python 永不可见。
    //   app.getAppPath() 全平台通用（win 同源），静态兜底放最后。
    try {
        const ap = require('electron').app.getAppPath();
        if (ap && fs.existsSync(path.join(ap, 'engines'))) { return ap; }
    } catch { /* electron 不可用忽略 */ }
    return portableRoot;
}

// ── 有效完整性阈值 — min_size_mb 的语义 = Windows PortableGit 全量树（≥180MB）。
//    unix 二进制是精简形态（mac git ~37MB / linux ~12MB），拿 180 判必然失败 →
//    误判「missing」→ 触发 CDN 恢复 → 破坏性重建（mac 实测事故 2026-09-14）。
//    unix 走 min_size_mb_unix（可缺省 = 不检查）；linux 制品与 mac 树尺寸不同（扁平单二进制 vs mac 版），
//    有 min_size_mb_linux 时优先（防阈值不符 → 每启动误判 missing 重复下载，2026-10-05 VM 实锤）。
function _effMinMB(def: any): number | undefined {
    if (process.platform === 'win32') { return def.min_size_mb; }
    if (process.platform === 'linux' && def.min_size_mb_linux !== undefined) { return def.min_size_mb_linux; }
    return def.min_size_mb_unix;
}

// ── 清单加载（缓存） ──

function _loadManifest(portableRoot: string): Manifest | null {
    if (_manifestCache && _manifestRoot === portableRoot) return _manifestCache;
    const engRoot = _enginesRoot(portableRoot);
    const p = path.join(engRoot, 'engines', 'manifest.json');
    const m = _readJson<Manifest | null>(p, null);
    if (m && m._version >= 3) {
        _manifestCache = m;
        _manifestRoot = portableRoot;
        return m;
    }
    return null;
}

function _getDef(portableRoot: string, name: string): ComponentDef | null {
    const m = _loadManifest(portableRoot);
    return m?.components[name] || null;
}

function _binRel(def: ComponentDef): string | null {
    return process.platform === 'win32' ? (def.bin_win || def.bin_unix || null) : (def.bin_unix || def.bin_win || null);
}

function _binPath(portableRoot: string, def: ComponentDef): string | null {
    const br = _binRel(def);
    if (!br) return null;
    const engRoot = _enginesRoot(portableRoot);
    const baseDir = def.install_to ? path.join(engRoot, 'engines', def.install_to) : path.join(engRoot, 'engines');
    // Platform subdirectory (ffmpeg etc.)
    if (def._platform_subdir) {
        const platDir = path.join(baseDir, _platformKey());
        const platBin = path.join(platDir, br);
        if (fs.existsSync(platBin)) return platBin;
    }
    return path.join(baseDir, br);
}

// kind='files' 纯文件组件：目录 + 清单校验
function _componentDir(portableRoot: string, def: ComponentDef): string | null {
    const engRoot = _enginesRoot(portableRoot);
    const baseDir = def.install_to ? path.join(engRoot, 'engines', def.install_to) : path.join(engRoot, 'engines');
    if (def._platform_subdir) return path.join(baseDir, _platformKey());
    return baseDir;
}

function _filesOk(dir: string, def: ComponentDef): boolean {
    if (!dir || !fs.existsSync(dir)) return false;
    const files = def.files || [];
    for (const f of files) {
        if (!fs.existsSync(path.join(dir, f))) return false;
    }
    return true;
}

// ── 下载冷却 ──

function _dlLogPath(portableRoot: string): string {
    const engRoot = _enginesRoot(portableRoot);
    return path.join(engRoot, 'engines', '.downloads.json');
}

function _isInCooldown(portableRoot: string, name: string, manifest: Manifest): boolean {
    const cooldownMs = manifest.download_cooldown_ms || 300000;
    const log = _readJson<DownloadLog>(_dlLogPath(portableRoot), {});
    const entry = log[name];
    if (!entry) return false;
    const now = Date.now();
    // 上次成功 → 永不再下载（除非版本升级或 install_to 变更）
    if (entry.last_success > 0) return true;
    // 上次失败在冷却期内 → 跳过
    if (entry.last_fail > 0 && (now - entry.last_fail) < cooldownMs) return true;
    return false;
}

function _recordDlSuccess(portableRoot: string, name: string): void {
    const log = _readJson<DownloadLog>(_dlLogPath(portableRoot), {});
    log[name] = { last_fail: 0, last_success: Date.now() };
    _writeJson(_dlLogPath(portableRoot), log);
}

function _recordDlFail(portableRoot: string, name: string): void {
    const log = _readJson<DownloadLog>(_dlLogPath(portableRoot), {});
    if (!log[name]) log[name] = { last_fail: 0, last_success: 0 };
    log[name].last_fail = Date.now();
    _writeJson(_dlLogPath(portableRoot), log);
}

// ── git 凭据助手静音 — 预置 wincred（2026-09-12）──

/**
 * 幂等自愈: 包内 etc/gitconfig 的 credential.helper 由 helper-selector（Git for Windows 出厂默认
 * → 任何 HTTPS 凭据需求弹英文 GUI 选择器打扰用户）改为 wincred（Windows 系统凭据管理器）。
 * 仅在值精确等于 helper-selector 时替换（用户显式选择的其它助手不动），非目标状态零写入。
 * 覆盖三路径: 新装 / 存量升级 / 灾备重装 —— 每次启动跑一次。
 */
function _healGitCredentialHelper(portableRoot: string): void {
    const def = _getDef(portableRoot, 'git');
    if (!def) return;
    const dir = _componentDir(portableRoot, def);
    if (!dir) return;
    const cfgPath = path.join(dir, 'etc', 'gitconfig');
    let content: string;
    try {
        if (!fs.existsSync(cfgPath)) return;
        content = fs.readFileSync(cfgPath, 'utf8');
    } catch { return; }

    let changed = false;
    const lines = content.split('\n').map(line => {
        const m = /^([ \t]*helper[ \t]*=[ \t]*)helper-selector([ \t]*)(\r?)$/.exec(line);
        if (!m) return line;
        changed = true;
        return m[1] + 'wincred' + m[3];
    });
    if (!changed) return;

    const next = lines.join('\n');
    const tmp = cfgPath + '.tmp';
    let ok = false;
    try {
        fs.writeFileSync(tmp, next, 'utf8');
        fs.renameSync(tmp, cfgPath);
        ok = true;
    } catch { try { fs.unlinkSync(tmp); } catch { } }
    if (!ok) {
        // rename 失败降级复制替换（绝不先删目标）
        try { fs.writeFileSync(cfgPath, next, 'utf8'); ok = true; } catch (e: any) {
            console.log('[components] git: credential helper heal failed — ' + (e.message || e));
        }
    }
    if (ok) console.log('[components] git: credential helper preset → wincred');
}

// ── 主入口 ──

let _checked = false;

export function checkRank0Components(portableRoot: string): void {
    if (_checked) return;
    _checked = true;

    const manifest = _loadManifest(portableRoot);
    if (!manifest) {
        console.log('[components] manifest.json not found or invalid, skipping');
        return;
    }

    const engRoot = _enginesRoot(portableRoot);
    const versPath = path.join(engRoot, 'engines', '.versions.json');
    _dirSizeCachePath = path.join(engRoot, 'engines', '.dirsize-cache.json');
    const versions = _readJson<VersionsFile>(versPath, {});

    _checkAll(portableRoot, manifest, versions, versPath).then(() => {
        // After rank0 check completes, verify integrity of bundled components
        return _verifyAllBundled(portableRoot, manifest, versions, versPath);
    }).then(() => {
        // git 凭据助手静音（幂等自愈: 新装/存量/灾备三路径一处收敛）
        _healGitCredentialHelper(portableRoot);
    }).then(() => {
        // After bundled verification, kick off background download of rank1 bg_download components
        _checkRank1BgDownload(portableRoot, manifest, versions, versPath);
    }).catch(e => {
        console.log('[components] rank0 check error:', e.message || e);
    });
}

async function _checkAll(
    portableRoot: string,
    manifest: Manifest,
    versions: VersionsFile,
    versPath: string,
): Promise<void> {
    const pk = _platformKey();
    for (const name of manifest.rank0) {
        const def = manifest.components[name];
        if (!def) { console.log('[components] ' + name + ': not in manifest'); continue; }
        // bundled: 绿色包自带。若本地不存在 → fall through 到下载逻辑（旧客户端升级场景）
        if (def.bundled) {
            let ok: boolean;
            if (def.kind === 'files') {
                ok = _filesOk(_componentDir(portableRoot, def) || '', def);
            } else {
                const bp = _binPath(portableRoot, def);
                ok = !!bp && fs.existsSync(bp);
                if (ok && _effMinMB(def) !== undefined) {
                    ok = (await _dirSizeMB(_componentDir(portableRoot, def) || '', name + '@' + def.version)) >= _effMinMB(def)!;
                }
            }
            if (ok) continue;
            console.log('[components] ' + name + ': bundled but missing on disk, downloading...');
        }

        try {
            await _ensureOne(portableRoot, name, def, pk, versions, manifest, versPath);
        } catch (e: any) {
            console.log('[components] ' + name + ': FAILED — ' + (e.message || e));
        }
    }
    _writeJson(versPath, versions);
}

// ── Rank1 后台静默下载 — bg_download 组件在 IDE 跑时自动拉取，不阻塞启动 ──

async function _checkRank1BgDownload(
    portableRoot: string,
    manifest: Manifest,
    versions: VersionsFile,
    versPath: string,
): Promise<void> {
    const pk = _platformKey();
    for (const name of manifest.rank1) {
        const def = manifest.components[name];
        if (!def || !def.bg_download) continue;

        // Already present and verified → skip
        const bp = _binPath(portableRoot, def);
        const verifyArgs = def.verify_args || ['--version'];
        if (bp && fs.existsSync(bp) && (await _cmdOkAsync(bp, verifyArgs))) {
            // Update version record
            const effectiveInstallTo = def._platform_subdir ? (def.install_to + '/' + pk) : def.install_to;
            versions[name] = { version: def.version, install_to: effectiveInstallTo, verified_at: Date.now() };
            _writeJson(versPath, versions);
            continue;
        }

        console.log('[components] ' + name + ': bg_download starting...');
        try {
            await _ensureOne(portableRoot, name, def, pk, versions, manifest, versPath);
            _writeJson(versPath, versions);
            // 重新验证 — 防止假成功（_ensureOne 内部冷却跳过/下载失败会被吞掉）
            const bp2 = _binPath(portableRoot, def);
            if (bp2 && fs.existsSync(bp2) && (await _cmdOkAsync(bp2, verifyArgs))) {
                console.log('[components] ' + name + ': bg_download complete ✓');
            } else {
                console.log('[components] ' + name + ': bg_download FAILED — binary still missing');
            }
        } catch (e: any) {
            console.log('[components] ' + name + ': bg_download FAILED — ' + (e.message || e));
        }
    }
}

// ── 启动完整性校验 — 自愈能力为唯一真理（2026-07-30 §65）──

interface VerifyResult { status: 'ok' | 'degraded' | 'broken'; detail: string; }

/** 校验单个组件完整性。两级: ① self_heal(能自愈吗?) → ok/degraded ② smoke(能跑吗?) → broken */
async function _verifyComponent(portableRoot: string, name: string, def: ComponentDef): Promise<VerifyResult> {
    if (def.kind === 'files') {
        const dir = _componentDir(portableRoot, def);
        if (!dir || !_filesOk(dir, def)) return { status: 'broken', detail: 'files missing' };
        return { status: 'ok', detail: '' };
    }
    const bp = _binPath(portableRoot, def);
    if (!bp || !fs.existsSync(bp)) return { status: 'broken', detail: 'binary missing' };

    const verify = (def as any).verify;
    const smokeArgs = verify?.smoke || def.verify_args;
    if (!(await _cmdOkAsync(bp, smokeArgs))) return { status: 'broken', detail: 'smoke test failed' };

    // self_heal: 若定义了 → 必须通过。未定义 → smoke 即充分（单二进制组件）。
    const selfHealArgs = verify?.self_heal;
    if (selfHealArgs && !(await _cmdOkAsync(bp, selfHealArgs))) {
        return { status: 'degraded', detail: 'self-heal failed — binary runs but cannot self-repair' };
    }
    return { status: 'ok', detail: '' };
}

/** 启动时对全部 bundled 组件跑两级校验。degraded → 组件特定修复。broken → CDN 恢复。 */
async function _verifyAllBundled(
    portableRoot: string,
    manifest: Manifest,
    versions: VersionsFile,
    versPath: string,
): Promise<void> {
    const pk = _platformKey();
    for (const name of manifest.rank0) {
        const def = manifest.components[name];
        if (!def?.bundled) continue;

        const r = await _verifyComponent(portableRoot, name, def);
        if (r.status === 'ok') continue;

        console.log(`[components] ${name}: INTEGRITY ${r.status.toUpperCase()} — ${r.detail}`);

        if (r.status === 'degraded') {
            // 尝试组件特定修复（如 Python → _bootstrapPip）
            const repaired = await _tryRepairDegraded(portableRoot, name, def);
            if (repaired) {
                console.log(`[components] ${name}: self-healed ✓`);
                continue;
            }
            console.log(`[components] ${name}: repair failed, falling back to CDN recovery`);
        }

        // degraded 修复失败 或 broken → 清除版本记录 + 冷却记录 → 触发 CDN 灾备下载（broken 恢复不受冷却限制）
        delete versions[name];
        const dlLog = _readJson<DownloadLog>(_dlLogPath(portableRoot), {});
        if (dlLog[name]) { dlLog[name].last_success = 0; dlLog[name].last_fail = 0; }
        _writeJson(_dlLogPath(portableRoot), dlLog);

        try {
            await _ensureOne(portableRoot, name, def, pk, versions, manifest, versPath);
            _writeJson(versPath, versions);
            // 重新验证 — 防止假成功（_ensureOne 内部冷却跳过/下载失败会被吞掉）
            const r2 = await _verifyComponent(portableRoot, name, def);
            if (r2.status === 'ok') {
                console.log(`[components] ${name}: CDN recovery ✓`);
            } else {
                console.log(`[components] ${name}: CDN recovery FAILED — ${r2.detail}`);
            }
        } catch (e: any) {
            console.log(`[components] ${name}: CDN recovery FAILED — ${e.message || e}`);
        }
    }
}

/** 组件特定修复 — 仅对 degraded 态（二进制能跑但自愈能力受损）。返回 true=修复成功。 */
async function _tryRepairDegraded(portableRoot: string, name: string, def: ComponentDef): Promise<boolean> {
    if (name === 'python') {
        const bp = _binPath(portableRoot, def);
        if (!bp) return false;
        const targetDir = path.dirname(bp);
        try {
            await _bootstrapPip(targetDir);
            // 重检 self_heal
            const verify = (def as any).verify;
            if (verify?.self_heal && (await _cmdOkAsync(bp, verify.self_heal))) return true;
        } catch { /* fall through */ }
        // pip 修复失败 → 尝试 .pyd 补全
        try { await _ensureCorePyds(targetDir); await _bootstrapPip(targetDir); } catch {}
        const verify = (def as any).verify;
        return !!(verify?.self_heal && (await _cmdOkAsync(bp, verify.self_heal)));
    }
    // 其他组件暂无特定修复逻辑
    return false;
}

// ── 单个组件保证 ──

async function _ensureOne(
    portableRoot: string,
    name: string,
    def: ComponentDef,
    pk: string,
    versions: VersionsFile,
    manifest: Manifest,
    versPath: string,
): Promise<void> {
    const engRoot = _enginesRoot(portableRoot);
    const enginesDir = path.join(engRoot, 'engines');
    const isFiles = def.kind === 'files';
    const binRel = _binRel(def);
    if (!binRel && !isFiles) { console.log('[components] ' + name + ': no binary for this platform'); return; }

    const targetDir = def.install_to ? path.join(enginesDir, def.install_to) : enginesDir;
    // Platform subdirectory for multi-platform components (ffmpeg etc.)
    const finalDir = def._platform_subdir ? path.join(targetDir, pk) : targetDir;
    const effectiveInstallTo = def._platform_subdir ? (def.install_to + '/' + pk) : def.install_to;
    const binPath = isFiles ? path.join(finalDir, '__files__') : path.join(finalDir, binRel!);
    const verifyArgs = def.verify_args || ['--version'];

    // ── ① 当前位置已安装且验证通过 → 检查版本升级 + 目录迁移 ──
    let installedOk = isFiles ? _filesOk(finalDir, def) : (fs.existsSync(binPath) && (await _cmdOkAsync(binPath, verifyArgs)));
    if (installedOk && !isFiles && _effMinMB(def) !== undefined) {
        installedOk = (await _dirSizeMB(finalDir, name + '@' + def.version)) >= _effMinMB(def)!;
    }
    if (installedOk) {
        const old = versions[name];

        // 版本升级 → 删除旧版，触发重新下载
        if (old && old.version !== def.version) {
            console.log('[components] ' + name + ': version changed ' + old.version + ' → ' + def.version + ', reinstalling');
            // For platform-subdir components, only wipe the platform-specific subdir
            _safeRmDir(def._platform_subdir ? finalDir : targetDir);
            // fall through to download
        } else if (old && old.install_to !== effectiveInstallTo) {
            // 目录迁移
            console.log('[components] ' + name + ': migrating from ' + old.install_to + ' → ' + effectiveInstallTo);
            _migrateDir(enginesDir, old.install_to, effectiveInstallTo, name);
            versions[name] = { version: def.version, install_to: effectiveInstallTo, verified_at: Date.now() };
            return;
        } else {
            versions[name] = { version: def.version, install_to: effectiveInstallTo, verified_at: Date.now() };
            return;
        }
    }

    // ── ② 旧位置有有效安装 → 迁移到新位置 ──
    const oldRec = versions[name];
    if (oldRec && oldRec.install_to !== effectiveInstallTo && oldRec.install_to) {
        const oldDir = path.join(enginesDir, oldRec.install_to);
        const oldBin = path.join(oldDir, binRel!);
        if (fs.existsSync(oldBin) && (await _cmdOkAsync(oldBin, verifyArgs))) {
            _migrateDir(enginesDir, oldRec.install_to, effectiveInstallTo, name);
            versions[name] = { version: def.version, install_to: effectiveInstallTo, verified_at: Date.now() };
            return;
        }
    }

    // ── ③ 冷却检查 ──
    if (_isInCooldown(portableRoot, name, manifest)) {
        console.log('[components] ' + name + ': in cooldown, skipping download');
        return;
    }

    // ── ④ 下载 ──
    console.log('[components] ' + name + ': not found, downloading...');
    let srcs = (def.srcs[pk] || []) as SrcEntry[];
    // Win7/8 (6.1/6.2/6.3): git ≥2.47 已放弃 Win7/8 → 用 Win7 兼容版 2.46.0
    if (name === 'git' && process.platform === 'win32' && /^6\.[123]\./.test(os.release())) {
        const w7 = (def as any).win7_srcs?.[pk] as SrcEntry[] | undefined;
        if (w7 && w7.length) srcs = w7;
    }
    if (srcs.length === 0) {
        console.log('[components] ' + name + ': no sources for platform ' + pk);
        return;
    }

    let ok = false;
    for (const src of srcs) {
        try {
            await _downloadAndInstall(name, def, src, finalDir, binPath, verifyArgs, portableRoot);
            ok = true;
            break;
        } catch (e: any) {
            console.log('[components] ' + name + ' src failed: ' + (e.message || e));
        }
    }

    if (ok) {
        _recordDlSuccess(portableRoot, name);
        versions[name] = { version: def.version, install_to: effectiveInstallTo, verified_at: Date.now() };
        _writeJson(versPath, versions); // 立即持久化
    } else {
        _recordDlFail(portableRoot, name);
        console.log('[components] ' + name + ': all sources exhausted');
    }
}

// ── 下载 + 安装 ──

async function _downloadAndInstall(
    name: string,
    def: ComponentDef,
    src: SrcEntry,
    targetDir: string,
    binPath: string,
    verifyArgs: string[],
    portableRoot: string,
): Promise<void> {
    const dlDir = getDataDir();
    const ext = src.kind === 'tar.gz' ? '.tar.gz' : (src.kind === 'sfx7z' ? '.7z.exe' : '.zip');
    const dlFile = path.join(dlDir, '_dl_' + name + ext);

    console.log('[components] ' + name + ': downloading ' + src.url.slice(0, 80) + ' ...');
    await _download(src.url, dlFile, src.kind === 'sfx7z' ? 300000 : 120000, src.sha256);

    const size = fs.statSync(dlFile).size;
    if (size < 512) throw new Error('Download too small: ' + size + ' bytes');
    console.log('[components] ' + name + ': ' + (size / 1024 / 1024).toFixed(1) + 'MB');

    // 清空目标目录（全新安装）— ★ 非破坏模式（2026-09-14 mac 事故）: 旧树先改名保底，
    //   解压/验证失败自动还原（坏下载 + 无条件清场 → 完好旧树被删，永不重犯）。
    const oldDir = targetDir + '.replacing';
    let hadOld = false;
    try {
        _safeRmDir(oldDir);
        if (fs.existsSync(targetDir)) { fs.renameSync(targetDir, oldDir); hadOld = true; }
    } catch { /* rename 失败 → 保持原状走原有逻辑 */ }
    fs.mkdirSync(targetDir, { recursive: true });
    try {

    // 解压
    if (src.kind === 'binary') {
        const dest = path.join(targetDir, path.basename(binPath));
        fs.copyFileSync(dlFile, dest);
        try { fs.chmodSync(dest, 0o755); } catch {}
    } else if (src.kind === 'zip') {
        // ★ 解包走内置纯 JS 实现（shell/zip-read.ts）：组件（python/node/ripgrep）正是这台机器上
        //   还没有的东西，解包不能反过来依赖它们；Win7 更是既无 Expand-Archive（PS2）也无 unzip。
        //   契约：失败直接抛错（半成品由上方「旧树 .replacing 回滚」承接），禁静默半解。
        const zr = extractZipToDir(dlFile, targetDir);
        console.log('[components] ' + name + ': unzipped ' + zr.files + ' files / ' +
            (zr.bytes / 1024 / 1024).toFixed(1) + 'MB');
    } else if (src.kind === 'tar.gz') {
        // ★ 扁平制品兼容（2026-09-14 mac 实测）: mac/linux git 制品是扁平树（顶层直接
        //   是 git/git-shell…，无包裹目录）——--strip-components=1 会把每条目唯一路径段
        //   剥光 → 解压 0MB → 断言失败 → 所有源码耗尽。先探测：顶层条目含 '/' 才 strip。
        let stripArgs = '--strip-components=1';
        try {
            const listing = execSync(`tar -tzf "${dlFile}"`, { encoding: 'utf8', timeout: 60000 });
            const first = (listing.split('\n').find(l => l.trim().length > 0) || '').trim();
            if (first && first.indexOf('/') === -1) { stripArgs = ''; }
        } catch { stripArgs = ''; }
        execSync(`tar -xzf "${dlFile}" -C "${targetDir}" ${stripArgs}`.trim(), { timeout: 120000 });
    } else if (src.kind === 'sfx7z') {
        // 7-Zip SFX 自解压制品（Git for Windows PortableGit 官方 .7z.exe）: -y 静默 + -o 目标目录。
        // execSync 等待 GUI 子系统进程退出（cmd 不等待，Node spawnSync 会），退出码非 0 即抛错。
        execSync(`"${dlFile}" -y -o"${targetDir}"`, { windowsHide: true, timeout: 300000, maxBuffer: 16 * 1024 * 1024 });
    }

    try { fs.unlinkSync(dlFile); } catch {}

    // manifest prune 清单（2026-08-11 git portable）: 解压后删除零能力项（文档等），磁盘税从 408MB → ~387MB
    const pruneList = (def as any).prune as string[] | undefined;
    if (pruneList && pruneList.length) {
        for (const rel of pruneList) {
            const p = path.join(targetDir, rel);
            if (fs.existsSync(p)) { _safeRmDir(p); console.log('[components] ' + name + ': pruned ' + rel); }
        }
    }

    // min_size_mb 完整性断言（2026-08-11 防半成品: SFX 解压被锁/中断残留残缺目录 → 骗过 bundled 检查 → 每启动重下重装循环 + 闪 SFX 窗口）
    const minMB = _effMinMB(def);
    if (minMB) {
        const gotMB = await _dirSizeMB(targetDir);
        if (gotMB < minMB) {
            throw new Error('Extract incomplete: ' + gotMB.toFixed(0) + 'MB < required ' + minMB + 'MB');
        }
    }

    // Python 特殊处理（解压后、验证前）
    if (name === 'python' && process.platform === 'win32') {
        _patchPythonPth(targetDir);
        // 自动补全缺失的 .pyd 文件（从官方 embed 包提取）
        _ensureCorePyds(targetDir).catch(e => {
            console.log('[components] python pyd supplement: ' + (e.message || e));
        });
        // 自动引导 pip（若 CDN zip 未预装）
        _bootstrapPip(targetDir).catch(e => {
            console.log('[components] python pip bootstrap: ' + (e.message || e));
        });
    }

    // 验证 — 用二进制路径直接调，不走 shell
    if (def.kind === 'files') {
        if (!_filesOk(targetDir, def)) throw new Error('Files missing after extract: ' + targetDir);
    } else {
        if (!fs.existsSync(binPath)) {
            const found = _findBinParent(targetDir, path.basename(binPath));
            if (found) {
                _flattenDir(found, targetDir);
            }
        }

        if (!fs.existsSync(binPath)) throw new Error('Binary not found after extract: ' + binPath);
        // ★ unix 解压可能丢可执行位（zip 无 unix 属性 / tar 权限丢失）→ chmod 后再验（防 EACCES 假"Verification failed"）
        if (process.platform !== 'win32') { try { fs.chmodSync(binPath, 0o755); } catch { /* ignore */ } }
        if (!(await _cmdOkAsync(binPath, verifyArgs))) throw new Error('Verification failed');
    }

    } catch (e) {
        // 半成品清掉防骗过下轮检查；★ 新装失败 → 旧树还原（非破坏）
        _safeRmDir(targetDir);
        if (hadOld) { try { fs.renameSync(oldDir, targetDir); console.log('[components] ' + name + ': install failed — previous tree restored'); } catch { /* ignore */ } }
        throw e;
    }

    if (hadOld) { _safeRmDir(oldDir); }
    console.log('[components] ' + name + ': installed ✓');
}

// ── 辅助 ──

function _patchPythonPth(dir: string): void {
    try {
        for (const f of fs.readdirSync(dir).filter(x => x.endsWith('._pth'))) {
            const p = path.join(dir, f);
            let c = fs.readFileSync(p, 'utf8');
            c = c.replace('#import site', 'import site');
            const lines = c.split('\n').filter(Boolean);
            if (!lines.some(l => l.trim() === './Lib' || l.trim() === 'Lib')) lines.unshift('./Lib');
            if (!lines.some(l => l.includes('site-packages'))) lines.push('./site-packages');
            fs.writeFileSync(p, lines.join('\n'), 'utf8');
        }
    } catch (e: any) {
        console.log('[components] python _pth patch warning: ' + (e.message || e));
    }
}

// 自动补全缺失的 .pyd 文件（从官方 Python embed 包提取，解决 pip 依赖 pyexpat 等问题）
const PYTHON_EMBED_URL = 'https://www.python.org/ftp/python/3.8.10/python-3.8.10-embed-amd64.zip';
async function _ensureCorePyds(targetDir: string): Promise<void> {
    // 快速检查：pyexpat.pyd 是 pip 运行的必要条件
    if (fs.existsSync(path.join(targetDir, 'pyexpat.pyd'))) return;

    console.log('[components] python: missing core .pyd files, supplementing from python.org...');
    const https = require('https') as typeof import('https');
    const dlDir = path.join(targetDir, '..', '_pyd_supplement');
    const zipPath = path.join(dlDir, 'embed.zip');
    try { fs.mkdirSync(dlDir, { recursive: true }); } catch {}

    // 下载官方 embed zip
    await new Promise<void>((resolve, reject) => {
        const u = new URL(PYTHON_EMBED_URL);
        const req = https.get({
            hostname: u.hostname, port: 443, path: u.pathname,
            timeout: 60000, headers: { 'User-Agent': 'Mozilla/5.0 (qqqide)' },
        }, (res) => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
            const file = fs.createWriteStream(zipPath);
            res.pipe(file);
            file.on('finish', () => { file.close(); resolve(); });
            file.on('error', (e: any) => reject(e));
            res.on('error', (e: any) => reject(e));
        });
        req.on('error', (e: any) => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    });

    // 补全缺失的 .pyd/.dll（官方 embed 包里有些条目要和主包合并）
    // ★ 走内置解包器（选择性解包）：不再起一个 python 去解 zip ——
    //   解包内核全场唯一，才不会在「python 还没装好」时又卡在依赖上。
    try {
        const present = new Set(fs.readdirSync(targetDir));
        const r2 = extractZipToDir(zipPath, targetDir, {
            only: (rel) => /\.(pyd|dll)$/i.test(rel) && present.has(rel) === false,
        });
        console.log('[components] python pyd supplement: +' + r2.files);
    } catch (e: any) {
        console.log('[components] python pyd supplement failed: ' + (e.message || e));
    }

    // 清理
    try { fs.unlinkSync(zipPath); fs.rmdirSync(dlDir); } catch {}
}

// 自动引导 pip（若 CDN zip 未预装 pip）
async function _bootstrapPip(targetDir: string): Promise<void> {
    const pyBin = path.join(targetDir, 'python.exe');

    // 先检查 pip 是否已可用
    try {
        execSync(`"${pyBin}" -m pip --version`, { encoding: 'utf8', timeout: 15000, windowsHide: true });
        return; // pip 已存在
    } catch { /* pip 未安装 */ }

    console.log('[components] python: pip not found, bootstrapping...');

    // 下载 get-pip.py
    const getPipPath = path.join(targetDir, 'get-pip.py');
    const https = require('https') as typeof import('https');
    await new Promise<void>((resolve, reject) => {
        const u = new URL('https://bootstrap.pypa.io/pip/3.8/get-pip.py');
        const req = https.get({
            hostname: u.hostname, port: 443, path: u.pathname,
            timeout: 30000, headers: { 'User-Agent': 'Mozilla/5.0 (qqqide)' },
        }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (d: string) => { data += d; });
            res.on('end', () => {
                if (res.statusCode === 200 && data.length > 1000) {
                    try { fs.writeFileSync(getPipPath, data, 'utf8'); resolve(); }
                    catch (e: any) { reject(e); }
                } else { reject(new Error('HTTP ' + res.statusCode)); }
            });
            res.on('error', (e: any) => reject(e));
        });
        req.on('error', (e: any) => reject(e));
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    });

    // 运行 get-pip.py
    try {
        execSync(`"${pyBin}" "${getPipPath}" --no-warn-script-location`,
            { encoding: 'utf8', timeout: 120000, windowsHide: true });
        console.log('[components] python pip bootstrapped ✓');
    } catch (e: any) {
        console.log('[components] python pip bootstrap failed: ' + (e.message || e));
        // 失败不阻塞 — Python 仍可正常使用（只是没 pip）
    } finally {
        try { fs.unlinkSync(getPipPath); } catch {}
    }
}

function _findBinParent(dir: string, binName: string): string | null {
    function _walk(d: string, depth: number): string | null {
        if (depth > 4) return null;
        try {
            for (const f of fs.readdirSync(d)) {
                const fp = path.join(d, f);
                if (f === binName) return d;
                try { if (fs.statSync(fp).isDirectory()) { const r = _walk(fp, depth + 1); if (r) return r; } } catch {}
            }
        } catch {}
        return null;
    }
    return _walk(dir, 0);
}

function _flattenDir(srcDir: string, dstDir: string): void {
    const tmpDir = dstDir + '_flatten_tmp';
    fs.renameSync(srcDir, tmpDir);
    for (const f of fs.readdirSync(tmpDir)) {
        const sp = path.join(tmpDir, f);
        const dp = path.join(dstDir, f);
        try { fs.renameSync(sp, dp); } catch { try { fs.rmSync(dp, { recursive: true, force: true }); fs.renameSync(sp, dp); } catch {} }
    }
    fs.rmdirSync(tmpDir);
}

/** 目录迁移: oldSub → newSub。新目录已存在→合并（移入不移出），旧删。 */
function _migrateDir(enginesDir: string, oldSub: string, newSub: string, name: string): void {
    if (!oldSub || oldSub === newSub) return;
    const oldDir = path.join(enginesDir, oldSub);
    const newDir = path.join(enginesDir, newSub);
    if (!fs.existsSync(oldDir)) return;
    try {
        fs.mkdirSync(path.dirname(newDir), { recursive: true });
        if (fs.existsSync(newDir)) {
            // 目标已存在 → 旧目录移入新目录下（保留旧内容，避免覆盖）
            for (const f of fs.readdirSync(oldDir)) {
                const sp = path.join(oldDir, f);
                const dp = path.join(newDir, f);
                try { fs.renameSync(sp, dp); } catch { /* 冲突跳过 */ }
            }
            // 清理空的旧目录
            try { if (fs.readdirSync(oldDir).length === 0) fs.rmdirSync(oldDir); } catch {}
        } else {
            fs.renameSync(oldDir, newDir);
        }
        console.log('[components] ' + name + ': migrated ' + oldSub + ' → ' + newSub);
    } catch (e: any) {
        console.log('[components] ' + name + ': migration failed: ' + (e.message || e));
    }
}

// ── 目录体积缓存（2026-09-24 启动减负 + 异步分片）──
// git（2.7 万文件）全树遍历曾每次启动同步跑；现: 内存 + 磁盘缓存（.dirsize-cache.json），
// key = name@version（版本升级天然失效），TTL 24h；扫描走 fs.promises，256/批 + 每批
// setImmediate 让路（慢机首日 cache miss 不再吞 1~3s 同步阻塞主进程）。解压后断言恒真算。
const _DIRSIZE_TTL_MS = 24 * 3600 * 1000;
let _dirSizeMemo: Record<string, { mb: number; ts: number }> | null = null;
let _dirSizeCachePath = '';
function _dirSizeCacheGet(key: string): number | null {
    if (!_dirSizeCachePath) return null;
    if (_dirSizeMemo === null) { _dirSizeMemo = _readJson(_dirSizeCachePath, {}); }
    const rec = _dirSizeMemo[key];
    if (rec && typeof rec.mb === 'number' && (Date.now() - rec.ts) < _DIRSIZE_TTL_MS) return rec.mb;
    return null;
}
function _dirSizeCacheSet(key: string, mb: number): void {
    if (!_dirSizeCachePath) return;
    if (_dirSizeMemo === null) { _dirSizeMemo = _readJson(_dirSizeCachePath, {}); }
    _dirSizeMemo[key] = { mb, ts: Date.now() };
    _writeJson(_dirSizeCachePath, _dirSizeMemo);
}
async function _dirSizeMB(dir: string, cacheKey?: string): Promise<number> {
    if (cacheKey) { const hit = _dirSizeCacheGet(cacheKey); if (hit !== null) return hit; }
    let total = 0;
    const stack: string[] = [dir];
    let batch: Array<Promise<void>> = [];
    const flush = async () => {
        if (!batch.length) return;
        const b = batch; batch = [];
        await Promise.all(b);
        await new Promise<void>(r => setImmediate(r));   // 分片让路：事件循环不被连续吞
    };
    try {
        while (stack.length) {
            const round = stack.splice(0, stack.length);   // 本层全部目录
            for (const d of round) {
                let ents: fs.Dirent[];
                try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
                for (const e of ents) {
                    const p = path.join(d, e.name);
                    batch.push(fs.promises.stat(p).then(st => {
                        if (st.isDirectory()) { stack.push(p); } else { total += st.size; }
                    }).catch(() => { }));
                    if (batch.length >= 256) { await flush(); }
                }
            }
            await flush();   // 保证本层 then 全部生效（下一层目录已入 stack）→ 继续
        }
    } catch { }
    const mb = total / 1024 / 1024;
    if (cacheKey) { _dirSizeCacheSet(cacheKey, mb); }
    return mb;
}

function _safeRmDir(dir: string): void {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ── 下载（Node.js https 流式，零依赖，带重定向） ──

function _download(url: string, dest: string, timeoutMs: number, expectedSha256?: string): Promise<void> {
    const https = require('https') as typeof import('https');

    const doReq = (targetUrl: string, redirects: number): Promise<void> => {
        if (redirects > 5) return Promise.reject(new Error('Too many redirects'));
        return new Promise<void>((resolve, reject) => {
            const u = new URL(targetUrl);
            // ★ 组件下载链强制 https（含重定向目标）：明文 http 可被本机/网络中间人替换二进制
            if (u.protocol !== 'https:') { return reject(new Error('insecure download URL (https required): ' + u.protocol)); }
            const transport = https;
            const req = transport.get({
                hostname: u.hostname,
                port: u.port || 443,
                path: u.pathname + u.search,
                timeout: timeoutMs,
                headers: { 'User-Agent': 'Mozilla/5.0 (qqqide)' },
            }, (res) => {
                if ([301, 302, 303, 307, 308].includes(res.statusCode || 0)) {
                    res.resume();
                    const loc = res.headers.location || '';
                    doReq(new URL(loc, targetUrl).href, redirects + 1).then(resolve, reject);
                    return;
                }
                if (res.statusCode !== 200) {
                    res.resume();
                    return reject(new Error('HTTP ' + res.statusCode));
                }
                const file = fs.createWriteStream(dest);
                res.pipe(file);
                file.on('finish', () => {
                    file.close();
                    // ★ 完整性：长度 + 可选 sha256（manifest src.sha256 提供时强制校验）
                    try {
                        const expectedLen = Number(res.headers['content-length'] || 0);
                        if (expectedLen > 0 && fs.statSync(dest).size !== expectedLen) {
                            try { fs.unlinkSync(dest); } catch { }
                            return reject(new Error('download size mismatch'));
                        }
                        if (expectedSha256) {
                            const h = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
                            if (h.toLowerCase() !== String(expectedSha256).toLowerCase()) {
                                try { fs.unlinkSync(dest); } catch { }
                                return reject(new Error('download sha256 mismatch'));
                            }
                        }
                    } catch (e: any) {
                        try { fs.unlinkSync(dest); } catch { }
                        return reject(e);
                    }
                    resolve();
                });
                file.on('error', (e: any) => { try { fs.unlinkSync(dest); } catch {} reject(e); });
                res.on('error', (e: any) => { try { fs.unlinkSync(dest); } catch {} reject(e); });
            });
            req.on('error', (e: any) => reject(new Error(e.message || 'network')));
            req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        });
    };
    return doReq(url, 0);
}

// ── 公开查询 ──

/** 获取组件的可执行文件路径（从缓存 manifest 读，不反复读磁盘）。未安装返回 null。 */
export function getComponentBin(portableRoot: string, name: string): string | null {
    const def = _getDef(portableRoot, name);
    if (!def) return null;
    const bp = _binPath(portableRoot, def);
    return bp && fs.existsSync(bp) ? bp : null;
}

/** 获取组件的安装目录（从缓存 manifest 读）。 */
export function getComponentDir(portableRoot: string, name: string): string | null {
    const def = _getDef(portableRoot, name);
    if (!def) return null;
    const bp = _binPath(portableRoot, def);
    return bp && fs.existsSync(bp) ? path.dirname(bp) : null;
}

// ── 按需安装（用户显式触发：网页粘贴「安装组件」按钮等；绕过冷却；同组件并发去重）──

const _installInFlight = new Map<string, Promise<{ ok: boolean; bin?: string; already?: boolean; error?: string }>>();

/**
 * 手动安装/修复单个组件（幂等）。
 * 与启动链的区别：① 绕过下载冷却（用户显式意图）② last_success>0 的「永不再下」记录先清
 * （否则重装永远被跳过）③ 安装后真实验证防假成功 ④ 同组件并发共享同一 promise。
 */
export function installComponent(
    portableRoot: string,
    name: string,
): Promise<{ ok: boolean; bin?: string; already?: boolean; error?: string }> {
    const key = String(portableRoot) + '|' + String(name);
    const inflight = _installInFlight.get(key);
    if (inflight) return inflight;
    const job = (async () => {
        try {
            const manifest = _loadManifest(portableRoot);
            if (!manifest) return { ok: false, error: 'manifest_missing' };
            const def = manifest.components[name];
            if (!def) return { ok: false, error: 'unknown_component' };
            const engRoot = _enginesRoot(portableRoot);
            const versPath = path.join(engRoot, 'engines', '.versions.json');
            const versions = _readJson<VersionsFile>(versPath, {});
            const verifyArgs = def.verify_args || ['--version'];

            // 幂等：已装且验证通过 → 直接成功
            const bp0 = _binPath(portableRoot, def);
            if (bp0 && fs.existsSync(bp0) && (await _cmdOkAsync(bp0, verifyArgs))) {
                return { ok: true, bin: bp0, already: true };
            }

            // 手动安装 = 显式用户意图 → 清下载日志（last_success>0 会令 _ensureOne 永久跳过）
            const dlLog = _readJson<DownloadLog>(_dlLogPath(portableRoot), {});
            if (dlLog[name]) { delete dlLog[name]; _writeJson(_dlLogPath(portableRoot), dlLog); }

            await _ensureOne(portableRoot, name, def, _platformKey(), versions, manifest, versPath);
            _writeJson(versPath, versions);

            // 真验证（防 _ensureOne 内部冷却跳过/下载失败被吞掉的假成功）
            const bp = _binPath(portableRoot, def);
            if (bp && fs.existsSync(bp) && (await _cmdOkAsync(bp, verifyArgs))) return { ok: true, bin: bp };
            return { ok: false, error: 'install_failed' };
        } catch (e: any) {
            return { ok: false, error: String((e && e.message) || e) };
        } finally {
            _installInFlight.delete(key);
        }
    })();
    _installInFlight.set(key, job);
    return job;
}
