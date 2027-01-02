// Copyright (C) 2025-2026 Sichuan Dream Technology Co., Ltd. All Rights Reserved.

// 变更日志已归档：do/change-log/sw-changelog.md（v333 … v1415）。改 server-app 任意 js/css 时把下一行版本号 +1。

const CACHE_NAME = 'qqq-shell-v1512';

const PRECACHE_URLS = [

  './',

  './index.html',

  './core/shell-base.css',

  './core/shell-main.css',

  './core/shell-widgets.css',

  './core/emoji-font.css',
  './assets/frames/al.png',
  './assets/frames/as.png',

  './core/shell.js',

  './core/shell-lang.js',

  // 正版验证唯一真理机器（v721）

  './core/entitlement.js',

  './core/shell-menu.js',

  './core/shell-wings.js',

  './core/media-engine.js',

  './core/shell-overlay.js',

  './core/shell-statusbar.js',

  './core/shell-mem-hover.js',

	'./core/activity-strip.js',
	// D 线兑换卡片（整窗居中 · 用户级；v1469）
	'./core/dline-card.js',

	// SD 系统主窗收发面（独立沙箱窗会话：start/finish + 能力桥转发；v1496）
	'./core/sd-surface.js',

  './core/shell-rpc.js',

  // 页面发布唯一机器（v1285）
  './core/page-deploy.js',

  './core/ipc-bridge.js',

  './core/menu-schema.js',

  './core/editor.js',

  './core/editor-breadcrumb.js',

  './core/guard-meta.js',
  // 菜单行2 help 按钮（v798）
  './core/help-menu.js',

  // 菜单行2「⋯ 收纳机器」（v1081）
  './core/shell-menu-fit.js',

  // 菜单行2 qqq 按钮（老项目侧边按钮组）+ 导出机（v845）+ Savor 机器（v862）
  './core/savor.js',
  './core/qqq-tools.js',
  './core/export-machine.js',

  // 服务器下发超链接 + 首次启动专家确认（v689）

  './core/qqq-links.js',

  './core/first-run.js',

  // 客户端通知（v730）

  './core/qqq-notice.js',

  // mac 应用内更新 UI 机器（v857）
  './core/update-machine.js',

  // 升级健康位（v892）
  './core/update-health.js',

  // gitignore 保障机器（v911）
  './core/ensure-gitignore.js',

  // 恒红目录唯一判定（v1209：Roam 文件列表 + AI 视口目录树共用）
  './core/qqq-reddirs.js',

  // E-Flow 文档地基内核（主窗 index.html 直引；设置面板 E-Flow 行依赖它）
  './eflow/eflow-core.js',

  './core/floor-favs.js',
  // 我的分享（v1395：菜单行2 ★ 右侧图标 → 对话分享 / 页面发布 两域统一清单）
  './core/my-shares.js',

  // wysiwyg paste pipeline (v306)
  './core/__stamp.js',
  './core/klipzap.js',
  './core/wq-stats.js',
  // 用户偏好机器（v789）
  './core/qqq-prefs.js',
  // qqq 设置中心（v1015 补登记：qqq-prefs 已登、同伴 qqq-center 此前漏登）
  './core/qqq-center.js',
  // 应用级界面缩放消费机（v1019 登记：qqq-prefs 消费方）
  './core/ui-zoom.js',

  // 手绘 SVG 图标唯一真源（v1090）
  './core/qqq-icons.js',
  // 本机路径 → file URL 唯一机器（v1268：POSIX 四斜杠=主机名误判根治）
  './core/file-url.js',
  // 媒体分类唯一真理源（v1265：codelens 信息行 + Roam Q 键共消费）
  './core/media-kinds.js',
  // 粘贴锚点协议唯一真理（v1410：格式/解析/候选根 + AI 素材清单投影；主窗与 AI 面板共消费）
  './core/paste-anchor.js',
  './core/frame-renderer.js',

  // 网页/富文本粘贴转换机（v1108：老 q3 SmartPaste 移植）
  './core/html-paste.js',
  './core/paste-router.js',
  // 工作台 Pure 机器（v1123：老 q3 pureCommand 移植）
  './core/qqq-pure.js',
  // iframe 外拖文本提取机（v1120：AI 面板/inbox 共享）
  './core/drag-text.js',
  // 终端拖入机（v1214：kmd/qmd 拖入 = 粘贴——路径按 shell 方言引用 + 统一插入通道）
  './core/term-drop.js',
  // 运行机器（v1220：编辑器右键「运行」唯一机——内置解释器 + kmd 自动执行；引用规则复用 term-drop）
  './core/run-machine.js',
  // WYSIWYG 相框渲染真理机 + codelens 按钮机器（v793 补全：viewport-machine 此前漏登预缓存）
  './core/viewport-machine.js',
  './core/qqq-codelens.js',
  // 编辑器打字爆炸（Power Mode · 原厂内置，无设置项）
  './core/qqq-powermode.js',
  './goods/git/git-diff-window.html',

  './goods/git/git-ui.html',

  './goods/git/git.js',

  './goods/kmd/kmd.js',

  './goods/kmd/kmd-ui.html',

  './goods/qmd/qmd.js',

  './goods/qmd/qmd-ui.html',

  './goods/qmd/vendor/xterm/xterm.js',

  './goods/qmd/vendor/xterm/xterm.css',

  './goods/qmd/vendor/xterm/xterm-addon-fit.js',

  // v747: Solar House v4 读取器化——游戏页面改托管服务器静态目录（见 solar-house.js 头注释）,
  // 本地 solar.html/solar-app.js（v3 遥控杆版）废弃删除, 预缓存仅留 manifest
  './goods/solar-house/solar-house.js',

  // v868: Markdown 实时预览机器——渲染机（唯一真理源，AI 面板与 md 预览共享）+ 主窗口侧栏预览 + mdview iframe
  './core/md-render.js',
  // 本地路径链接机（v1015 补登记：md-render 已登、同类共享模块 lpl 此前漏登）
  './core/lpl.js',
  './core/md-preview.js',
  './goods/mdview/mdview.html',

  // tmp 轮转机器接收器（v1181）
  './core/tmp-machine-ui.js',

];

// ----------------------------------------------------------------------------

// Install: precache critical shell. Failures must NOT block install.

// ----------------------------------------------------------------------------

self.addEventListener('install', evt => {

  evt.waitUntil((async () => {

    try {

      const cache = await caches.open(CACHE_NAME);

      // Use individual put() so a single 404 doesn't fail the whole batch.

      await Promise.all(PRECACHE_URLS.map(async url => {

        try {

          const res = await fetch(url, { cache: 'no-cache' });

          if (res && res.ok) { await cache.put(url, res.clone()); }

        } catch (_) { /* ignore single asset miss */ }

      }));

    } catch (_) { /* ignore */ }

    await self.skipWaiting();

  })());

});

// ----------------------------------------------------------------------------

// Activate: clean old cache versions, claim clients.

// ----------------------------------------------------------------------------

self.addEventListener('activate', evt => {

  evt.waitUntil((async () => {

    const keys = await caches.keys();

    await Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)));

    await self.clients.claim();

  })());

});

// ----------------------------------------------------------------------------

// Helpers

// ----------------------------------------------------------------------------

function isHealth(url) { return url.pathname.endsWith('/health'); }

function isHTML(req) {

  return req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html');

}

function isAssetScheme(url) {

  // Skip our custom electron-served scheme entirely.

  return url.protocol === 'qqqide-asset:' || url.protocol === 'devtools:' || url.protocol === 'chrome:' || url.protocol === 'file:';

}

function isLocalService(url) {

  // Bypass localhost / 127.0.0.1 — these are local goods APIs (kope, etc.), not web assets.

  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';

}

function timeout(ms) {

  return new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms));

}

// network-first with timeout, write-through cache.

async function networkFirst(req, ms) {

  const cache = await caches.open(CACHE_NAME);

  try {

    const res = await Promise.race([fetch(req), timeout(ms)]);

    if (res && res.ok) {

      try { await cache.put(req, res.clone()); } catch (_) { }

    }

    return res;

  } catch (_) {

    const cached = await cache.match(req) || await cache.match('./index.html') || await cache.match('./');

    if (cached) { return cached; }

    return new Response(

      '<!doctype html><meta charset=utf-8><title>offline</title>' +

      '<style>body{background:#fdf6e3;color:#586e75;font-family:sans-serif;padding:40px;text-align:center}</style>' +

      '<h2>qqq-shell · offline</h2><p id="offline-msg">No cache available. Please try again later.</p>' +
      '<script>(function(){try{var D={"zh": "无可用缓存，请稍后再试。", "zh-tw": "無可用快取，請稍後再試。", "en": "No cache available. Please try again later.", "ja": "利用可能なキャッシュがありません。しばらくしてから再試行してください。", "de": "Kein verfügbarer Cache, bitte versuchen Sie es später erneut.", "ko": "사용 가능한 캐시가 없습니다. 잠시 후 다시 시도해 주세요.", "ru": "Кэш недоступен, попробуйте позже.", "ar": "لا توجد ذاكرة تخزين مؤقت متاحة، يرجى المحاولة لاحقاً.", "es": "No hay caché disponible, por favor inténtalo de nuevo más tarde.", "fr": "Aucun cache disponible, veuillez réessayer plus tard.", "pt-BR": "Nenhum cache disponível. Tente novamente mais tarde.", "hi": "कोई उपलब्ध कैश नहीं, कृपया बाद में पुनः प्रयास करें।", "vi": "Không có bộ nhớ đệm khả dụng, vui lòng thử lại sau."};var l=localStorage.getItem("qqq.i18n.lang.v1");if(!D[l]){var n=(navigator.language||"").toLowerCase();if(n.indexOf("zh")===0){l=(n.indexOf("tw")>-1||n.indexOf("hk")>-1)?"zh-tw":"zh";}else{l=n.split("-")[0];}}if(l==="ar"){document.documentElement.dir="rtl";}var e=document.getElementById("offline-msg");if(e&&D[l])e.textContent=D[l];}catch(_){}})();<\/script>',

      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }

    );

  }

}

// ★ Network-first with cache fallback (2026-08-02 fix).

//   旧逻辑 cached || fetched 导致永远返回缓存->开发时改磁盘文件不生效。

//   新: 优先网络->成功后更新缓存; 网络失败->回退缓存(ignoreSearch 去 _v 参数)。

async function staleWhileRevalidate(req) {

  const cache = await caches.open(CACHE_NAME);

  try {

    const res = await fetch(req);

    if (res && res.ok) {

      try { cache.put(req, res.clone()); } catch (_) { }

    }

    return res;

  } catch (_) {

    const cached = await cache.match(req, { ignoreSearch: true });

    if (cached) return cached;

    return new Response('', { status: 502, statusText: 'Gateway Error' });

  }

}

// ----------------------------------------------------------------------------

// Fetch routing

// ----------------------------------------------------------------------------

self.addEventListener('fetch', evt => {

  const req = evt.request;

  if (req.method !== 'GET') { return; }

  let url;

  try { url = new URL(req.url); } catch (_) { return; }

  // Skip schemes we shouldn't touch.

  if (isAssetScheme(url)) { return; }

  // health: never cache.

  if (isHealth(url)) { return; }

  // ★ API 调用：不拦截（登录轮询、AI 网关等）

  if (url.pathname.indexOf('/api/') !== -1) { return; }

  // ★ 构建戳记：永不缓存（百分百稳妥机器）

  if (url.pathname.indexOf('_BUILD_STAMP.json') !== -1) { return; }

  // ★ 本地服务：不拦截（goods 进程 API，如 kope-a:19820-19829）

  if (isLocalService(url)) { return; }

  if (isHTML(req)) {

    evt.respondWith(networkFirst(req, 2500));

    return;

  }

  // Same-origin static -> SWR.

  if (url.origin === self.location.origin) {

    evt.respondWith(staleWhileRevalidate(req));

    return;

  }

  // Cross-origin (e.g. CDN font) -> cache-first best-effort.

  evt.respondWith(staleWhileRevalidate(req));

});

// ----------------------------------------------------------------------------

// Message: allow page to trigger skipWaiting / clear-cache from devtools.

// ----------------------------------------------------------------------------

self.addEventListener('message', evt => {

  const data = evt.data || {};

  if (data.type === 'skipWaiting') { self.skipWaiting(); }

  if (data.type === 'clearCache') {

    evt.waitUntil((async () => {

      const keys = await caches.keys();

      await Promise.all(keys.map(k => caches.delete(k)));

    })());

  }

});
