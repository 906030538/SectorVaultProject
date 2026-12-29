// SVP 阿里云 ESA Pages 边缘函数入口（零依赖）
//
// ESA Pages 没有 Cloudflare 式 functions/ 目录路由：所有「未命中静态资源」的请求
// 都进本文件，由这里的路由实现 DEPLOY-FC.md 的 OAuth 代理契约（4 类请求 + CORS）。
// 配合 esa.jsonc 的 notFoundStrategy:404Page——导航请求由静态回退处理、不进本函数
//（官方文档：同时配置函数与 notFoundStrategy 时导航请求不触发函数），到这里的
// 都是 fetch/XHR 类请求，正好是 OAuth 端点的形态。
//
// 入口格式（2026-09-30 线上实测，报 599 时的原文）：
//   Error: Load user script error: the JavaScript script does not conform to the
//   expected ES module format, where an object with a function named "fetch" or
//   "bypass" is expected to be default exported.
// 即 ESA Pages 要求 ES module **默认导出**带 fetch 方法的对象——不是 CDN
// EdgeRoutine 控制台的 addEventListener('fetch') Service-Worker 风格。
//
// 密钥策略（ESA 侧零密钥，secret 永不进本文件/仓库）：
//   GET  /oauth/env                内嵌公开 clientId（见 ENV_CONFIG）
//   POST /gh-oauth/device/code     中继到 RELAY_BASE（EdgeOne）——2026-09-30 实测 ESA
//                                  边缘节点直连 github.com 超时 504，EdgeOne 出方向可达
//   POST /gh-oauth/access_token    同上，中继到 RELAY_BASE
//   POST /oauth/{platform}/token   中继到 RELAY_BASE（EdgeOne 持有全套 OAUTH_* 密钥），
//                                  浏览器仍只与本站通信（同源中继）
//   GET  /api/video-info           视频信息读取（供投稿编辑器「读取信息」自动填入）。
//                                  B 站链接由 ESA 节点直连（国内出口，无地区限制），结果写入
//                                  边缘 KV 存储空间 svp_video；YouTube 及 B 站直连失败时中继到
//                                  RELAY_BASE。契约与 functions/api/video-info.ts 一致。

// token 交换中继目标：EdgeOne 部署（eo.svp.lyoko.cn 已配 OAUTH_* 环境变量）
const RELAY_BASE = 'https://eo.svp.lyoko.cn';

// 公开 clientId（可安全下发浏览器；与 public/deployment.json 的 oauth 段同源，
// 轮换/新增平台时两处同步——github.appClientId 只在此处与 EdgeOne 环境变量出现）
const ENV_CONFIG = {
  github: {
    appClientId: 'Iv23liK3bFBaofC58xLg', // GitHub App 设备流
    clientId: 'Ov23liHaS6KYboeULvpf', // OAuth App 网页流
  },
  gitee: { clientId: '0715c0c7ff892ba18c797963ee9771d53e537d1be5a2a72d7d475937cd873537' },
  atomgit: { clientId: 'f1b16bb0456241ed920113c33ad7edc2' },
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

// GitHub 设备流路径：ESA 边缘节点直连 github.com 超时（实测 504），与 token 交换
// 一并经 EdgeOne 中继（其出方向可达 GitHub，且设备流无需 secret）
const GH_PATHS = ['/gh-oauth/device/code', '/gh-oauth/access_token'];

// 视频信息读取路径（契约见 functions/api/video-info.ts）
const VIDEO_INFO_PATH = '/api/video-info';
const VIDEO_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// ESA Pages 入口约定：默认导出 { fetch }，所有未命中静态资源的请求由此处理
export default {
  async fetch(request) {
    return handle(request);
  },
};

async function handle(request) {
  const url = new URL(request.url);

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (request.method === 'GET' && url.pathname === '/oauth/env') {
    return new Response(JSON.stringify(ENV_CONFIG), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS },
    });
  }

  // GitHub 设备流：经 EdgeOne 中继（ESA 节点直连 github.com 超时）
  if (request.method === 'POST' && GH_PATHS.indexOf(url.pathname) !== -1) {
    return forward(request, `${RELAY_BASE}${url.pathname}`);
  }

  // token 交换：secret 只在 RELAY_BASE——服务端转发无 CORS 限制，响应加回本站 CORS
  const tokenMatch = url.pathname.match(/^\/oauth\/(github|gitee|atomgit)\/token$/);
  if (request.method === 'POST' && tokenMatch) {
    return forward(request, `${RELAY_BASE}/oauth/${tokenMatch[1]}/token`);
  }

  // 视频信息读取：B 站直连，YouTube 与直连失败时中继到 RELAY_BASE
  if (request.method === 'GET' && url.pathname === VIDEO_INFO_PATH) {
    return videoInfo(url);
  }

  return new Response(JSON.stringify({ error: 'not_found', path: url.pathname }), {
    status: 404,
    headers: { 'content-type': 'application/json', ...CORS },
  });
}

/** 转发 POST（body 原样透传），透传上游响应并附加 CORS 与 no-store */
async function forward(request, target) {
  const upstream = await fetch(target, {
    method: 'POST',
    headers: {
      'content-type': request.headers.get('content-type') ?? 'application/x-www-form-urlencoded',
      accept: request.headers.get('accept') ?? 'application/json',
      'user-agent': 'svp-esa-oauth-entry',
    },
    body: await request.text(),
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? 'application/json',
      'cache-control': 'no-store',
      ...CORS,
    },
  });
}

/* ---------- 视频信息读取 ---------- */

function videoJson(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS },
  });
}

const BV_PATTERN = /BV[0-9A-Za-z]{10}/;
const AV_PATTERN = /\bav(\d{1,15})\b/i;

/** 从一段文字里找出 B 站视频编号：BV 号优先，其次 AV 号。找不到返回 null */
function biliTarget(text) {
  const bvid = text.match(BV_PATTERN);
  if (bvid) return { platform: 'bilibili', bvid: bvid[0] };
  const aid = text.match(AV_PATTERN);
  return aid ? { platform: 'bilibili', aid: aid[1] } : null;
}

/**
 * 识别内容指向哪个视频：接受完整链接、单独的 BV 号 / AV 号，以及夹着编号或链接的分享文本；
 * b23.tv 短链需跟随跳转。无法识别返回 null
 */
async function resolveVideoTarget(input) {
  const link = String(input || '').trim();
  if (!link) return null;
  let url;
  try {
    url = new URL(link);
  } catch {
    url = null;
  }
  if (!url) {
    // 不是完整链接：先找编号，再取文本里的第一条链接（如分享文本里的 b23.tv 短链）
    const inline = biliTarget(link);
    if (inline) return inline;
    const first = link.match(/https?:\/\/[^\s]+/);
    return first ? resolveVideoTarget(first[0]) : null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const isBili = /(^|\.)bilibili\.com$/.test(url.hostname) || url.hostname === 'b23.tv';
  if (isBili) {
    if (url.hostname !== 'b23.tv') return biliTarget(url.pathname);
    const code = url.pathname.split('/').filter(Boolean)[0] || '';
    if (!/^[0-9A-Za-z]+$/.test(code)) return null;
    // 视频短链返回 302，地址在 location 里；非视频页面不跳转，视为无法识别
    try {
      const manual = await fetch(`https://b23.tv/${code}`, { redirect: 'manual' });
      if (manual.body) await manual.body.cancel();
      let landed = String(manual.headers.get('location') || '');
      if (!landed) {
        const followed = await fetch(`https://b23.tv/${code}`, { redirect: 'follow' });
        if (followed.body) await followed.body.cancel();
        landed = String(followed.url || '');
      }
      return biliTarget(landed);
    } catch {
      return null;
    }
  }
  const isYouTube = /(^|\.)youtube\.com$/.test(url.hostname) || url.hostname === 'youtu.be';
  if (!isYouTube) return null;
  let id = url.hostname === 'youtu.be' ? url.pathname.split('/').filter(Boolean)[0] || '' : url.searchParams.get('v') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
    id = (url.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/) || [])[1] || '';
  }
  return /^[A-Za-z0-9_-]{11}$/.test(id) ? { platform: 'youtube', id } : null;
}

/**
 * ESA 节点直连 B 站读取视频信息：匿名访问凭证 → 视频信息（+ 标签）。不带 Referer，带上会被拦截。
 * 结果写入边缘 KV；缓存一律以 BV 号为键，用 AV 号请求时先换算出 BV 号再查缓存。
 * 返回 { info, cached }
 */
async function biliVideoInfo(target) {
  // 视频接口同时接受 bvid 与 aid 两种编号
  const query = target.bvid ? `bvid=${encodeURIComponent(target.bvid)}` : `aid=${encodeURIComponent(target.aid)}`;
  if (target.bvid) {
    const hit = await readVideoCache(videoCacheKey(target.bvid));
    if (hit) return { info: hit, cached: true };
  }

  const headers = { 'User-Agent': VIDEO_UA, accept: 'application/json' };
  const spiRes = await fetch('https://api.bilibili.com/x/frontend/finger/spi', { headers });
  const spi = await spiRes.json().catch(() => null);
  const b3 = spi && spi.data && spi.data.b_3;
  const b4 = spi && spi.data && spi.data.b_4;
  if (!b3 || !b4) throw new Error('blocked');
  headers.cookie = `buvid3=${b3}; buvid4=${b4}`;
  const viewRes = await fetch(`https://api.bilibili.com/x/web-interface/view?${query}`, {
    headers,
  });
  const view = await viewRes.json().catch(() => null);
  if (!view || typeof view.code !== 'number') throw new Error('blocked');
  if (view.code !== 0) {
    const err = new Error('bili_code');
    err.kind = view.code === -412 || view.code === -352 ? 'blocked' : 'not_found';
    throw err;
  }
  const v = view.data || {};
  // 用 AV 号请求时，接口返回里带有对应的 BV 号；对不上视为视频不存在
  const bvid = (typeof v.bvid === 'string' && v.bvid) || target.bvid;
  if (!bvid) {
    const err = new Error('no_bvid');
    err.kind = 'not_found';
    throw err;
  }
  if (!target.bvid) {
    const hit = await readVideoCache(videoCacheKey(bvid));
    if (hit) return { info: hit, cached: true };
  }

  const owner = v.owner || {};
  const pubdate = typeof v.pubdate === 'number' ? v.pubdate : null;

  // 标签是附加信息：取不到不影响整体结果
  let tags = [];
  try {
    const tagsRes = await fetch(`https://api.bilibili.com/x/tag/archive/tags?${query}`, {
      headers,
    });
    const tagged = await tagsRes.json().catch(() => null);
    tags = (Array.isArray(tagged && tagged.data) ? tagged.data : [])
      .map((item) => item && item.tag_name)
      .filter((tag) => typeof tag === 'string' && tag)
      .slice(0, 12);
  } catch {
    tags = [];
  }

  const info = {
    platform: 'bilibili',
    id: bvid,
    bvid,
    aid: typeof v.aid === 'number' ? String(v.aid) : null,
    title: typeof v.title === 'string' ? v.title : '',
    description: typeof v.desc === 'string' ? v.desc : '',
    cover: typeof v.pic === 'string' ? v.pic : '',
    author: typeof owner.name === 'string' ? owner.name : '',
    publishedAt: pubdate ? new Date(pubdate * 1000).toISOString() : null,
    durationSec: typeof v.duration === 'number' ? v.duration : null,
    tags,
  };
  await writeVideoCache(videoCacheKey(bvid), info);
  return { info, cached: false };
}

/* ---------- 视频信息缓存：边缘 KV ---------- */

// 存储空间在 ESA 控制台「边缘计算和 AI → KV 存储」里创建，名称须与此处一致
const VIDEO_KV_NAMESPACE = 'svp_video';
// 边缘 KV 的写入接口不能设置过期时间：在数据里记下保存时间，超过这个时长视为过期并重新读取
const VIDEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// undefined 表示尚未初始化，null 表示当前环境不可用
let videoKvStore;

/** 键名与 functions/api/video-info.ts 共用：只用字母、数字和连字符（边缘 KV 不允许冒号），B 站一律用 BV 号 */
function videoCacheKey(bvid) {
  return 'video-info-bili-' + bvid;
}

function edgeVideoKv() {
  if (videoKvStore !== undefined) return videoKvStore;
  try {
    videoKvStore = typeof EdgeKV === 'function' ? new EdgeKV({ namespace: VIDEO_KV_NAMESPACE }) : null;
  } catch {
    videoKvStore = null;
  }
  return videoKvStore;
}

async function readVideoCache(key) {
  const store = edgeVideoKv();
  if (!store) return null;
  try {
    const entry = await store.get(key, { type: 'json' });
    if (!entry || typeof entry.savedAt !== 'number' || !entry.info || !entry.info.title) return null;
    if (Date.now() - entry.savedAt > VIDEO_CACHE_TTL_MS) return null;
    return entry.info;
  } catch {
    // 存储空间尚未创建或读取失败时按未命中处理，不影响读取结果
    return null;
  }
}

async function writeVideoCache(key, info) {
  const store = edgeVideoKv();
  if (!store) return;
  try {
    await store.put(key, JSON.stringify({ savedAt: Date.now(), info }));
  } catch {
    // 写入失败只影响下一次的缓存命中，不影响本次结果
  }
}

async function videoInfo(url) {
  const link = (url.searchParams.get('url') || '').trim();
  const target = link ? await resolveVideoTarget(link) : null;
  if (!target) return videoJson(400, { ok: false, error: 'invalid_url' });

  if (target.platform === 'bilibili') {
    try {
      const loaded = await biliVideoInfo(target);
      return videoJson(200, { ok: true, cached: loaded.cached, ...loaded.info });
    } catch (err) {
      if (err && err.kind === 'not_found') return videoJson(404, { ok: false, error: 'video_not_found' });
      // 直连被拦或网络不通：转交 RELAY_BASE 再试一次
    }
  }

  // YouTube 与 B 站直连失败：中继到 RELAY_BASE，原样带回状态码与内容
  try {
    const upstream = await fetch(`${RELAY_BASE}${VIDEO_INFO_PATH}?url=${encodeURIComponent(link)}`, {
      headers: { accept: 'application/json', 'user-agent': 'svp-esa-oauth-entry' },
    });
    // 中继目标未部署该接口时会返回页面外壳：不把网页当成结果交给浏览器
    if (!(upstream.headers.get('content-type') || '').includes('json')) {
      if (upstream.body) await upstream.body.cancel();
      return videoJson(502, { ok: false, error: 'upstream_error' });
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
        ...CORS,
      },
    });
  } catch {
    return videoJson(502, { ok: false, error: 'upstream_error' });
  }
}
