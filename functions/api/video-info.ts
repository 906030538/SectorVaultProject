// Cloudflare Pages Functions / 腾讯云 EdgeOne Pages：视频信息读取接口
// GET /api/video-info?url=<视频链接或编号>
//   支持哔哩哔哩（bilibili.com/video/BV… 或 av… 链接、b23.tv 短链、单独的 BV 号 / AV 号、
//   夹着编号或链接的分享文本）与 YouTube（watch / youtu.be / shorts / embed / live）。
//   返回标题、简介、封面、作者、发布时间、时长、标签，供投稿编辑器「读取信息」填入空着的
//   字段。只读取公开信息，请求里不带任何登录凭据。
//
// 返回码：200 取到；400 无法识别（invalid_url）；404 视频不存在或当前地区不可见
//   （video_not_found）；502 上游拦截或其他上游错误（upstream_blocked / upstream_error）；
//   504 上游超时（upstream_timeout）。
//
// 平台差异：
//   - B 站会拦截 Cloudflare 标准请求附带的标识头（2026-12-28 东京节点实测返回 412）。
//     标准请求拿不到数据时改用 TCP 直连、手写 HTTP 请求（cloudflare:sockets）。
//     EdgeOne 没有 sockets：标准请求可用则正常，被拦则返回 upstream_blocked。
//   - 版权类视频在海外出口不可见（B 站地区限制，接口返回 -404），按 video_not_found
//     返回，前端提示手动填写。
//   - 请求不带首页地址作为 Referer：带上会被 B 站拦截。
//
// 环境绑定（可选）：
//   svp_video   KV 命名空间（Pages → Settings → Bindings，变量名 svp_video）。绑定后同一条
//               视频一天内只向上游请求一次；未绑定时每次请求都读取上游。
//               同时识别变量名 SVP_VIDEO，须具备 get / put。
//   缓存键：B 站一律用 BV 号（video-info-bili-BV…），YouTube 用视频 ID；记录里同时保存
//   BV 号与 AV 号。键名只用字母、数字和连字符，与 ESA 入口共用同一套键名。
//   ESA 的入口见 esa/entry.js，改动本文件的接口契约或缓存键时两处同步。

interface KvBinding {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
}

interface PagesFunctionEnv {
  ASSETS: { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
  svp_video?: KvBinding;
  SVP_VIDEO?: KvBinding;
}

interface FunctionContext {
  request: Request;
  env: PagesFunctionEnv;
  params: Record<string, string | string[]>;
  waitUntil?: (p: Promise<unknown>) => void;
}

declare type PagesFunction<
  E = {
    ASSETS: {
      fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
    };
  },
> = (context: {
  request: Request;
  env: E;
  params: Record<string, string | string[]>;
  waitUntil: (p: Promise<unknown>) => void;
}) => Response | Promise<Response>;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const BILI_API = 'https://api.bilibili.com';
const YOUTUBE_OEMBED = 'https://www.youtube.com/oembed';
const REQUEST_TIMEOUT_MS = 8000;
const CACHE_TTL_SECONDS = 24 * 60 * 60;
const KV_NAMES = ['svp_video', 'SVP_VIDEO'];

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

/** 返回给前端的信息（也是 KV 里缓存的内容） */
interface VideoInfo {
  platform: 'bilibili' | 'youtube';
  /** B 站为 BV 号；YouTube 为视频 ID */
  id: string;
  /** B 站视频的 BV 号与 AV 号；YouTube 为 null */
  bvid: string | null;
  aid: string | null;
  title: string;
  description: string;
  cover: string;
  author: string;
  /** ISO 8601；YouTube oEmbed 不提供 */
  publishedAt: string | null;
  /** 秒；YouTube oEmbed 不提供 */
  durationSec: number | null;
  tags: string[];
}

/** B 站视频可用 BV 号或 AV 号指定，二者只填其一 */
type BiliTarget = { platform: 'bilibili'; bvid?: string; aid?: string };

type VideoTarget = BiliTarget | { platform: 'youtube'; id: string };

/** 上游读取失败的原因，对应不同的返回码 */
class UpstreamError extends Error {
  constructor(readonly kind: 'not_found' | 'blocked' | 'timeout' | 'error') {
    super(kind);
  }
}

const ERROR_STATUS: Record<UpstreamError['kind'], { status: number; error: string }> = {
  not_found: { status: 404, error: 'video_not_found' },
  blocked: { status: 502, error: 'upstream_blocked' },
  timeout: { status: 504, error: 'upstream_timeout' },
  error: { status: 502, error: 'upstream_error' },
};

export const onRequestOptions: PagesFunction<PagesFunctionEnv> = async () =>
  new Response(null, { status: 204, headers: CORS });

export const onRequest: PagesFunction<PagesFunctionEnv> = async () =>
  new Response(JSON.stringify({ ok: false, error: 'method_not_allowed' }), {
    status: 405,
    headers: {
      'content-type': 'application/json',
      allow: 'GET, OPTIONS',
      ...CORS,
    },
  });

export const onRequestGet: PagesFunction<PagesFunctionEnv> = async (context) => {
  const ctx = context as unknown as FunctionContext;
  const input = (new URL(ctx.request.url).searchParams.get('url') ?? '').trim();
  if (!input) return respond(400, { ok: false, error: 'invalid_url' });

  let target: VideoTarget | undefined;
  try {
    target = await resolveTarget(input);
  } catch {
    target = undefined;
  }
  if (!target) return respond(400, { ok: false, error: 'invalid_url' });

  const kv = kvBinding(ctx.env);
  try {
    const loaded = target.platform === 'bilibili' ? await loadBili(target, kv) : await loadYouTube(target.id, kv);
    if (kv && !loaded.cached) {
      const writing = kv
        .put(loaded.key, JSON.stringify(loaded.info), { expirationTtl: CACHE_TTL_SECONDS })
        .catch(() => undefined);
      if (typeof ctx.waitUntil === 'function') ctx.waitUntil(writing);
      else await writing;
    }
    return respond(200, { ok: true, cached: loaded.cached, ...loaded.info });
  } catch (err) {
    const kind = err instanceof UpstreamError ? err.kind : 'error';
    const { status, error } = ERROR_STATUS[kind];
    return respond(status, { ok: false, error });
  }
};

interface Loaded {
  info: VideoInfo;
  cached: boolean;
  key: string;
}

/**
 * 缓存键只含字母、数字和连字符（如 video-info-bili-BV1GJ411x7h7）：
 * ESA 的边缘 KV 不允许冒号等符号，各线路的入口共用同一套键名。B 站视频一律以 BV 号为键。
 */
function cacheKeyFor(platform: 'bilibili' | 'youtube', id: string): string {
  return `video-info-${platform === 'bilibili' ? 'bili' : 'youtube'}-${id}`;
}

async function readCache(kv: KvBinding | undefined, key: string): Promise<VideoInfo | undefined> {
  if (!kv) return undefined;
  const raw = await kv.get(key).catch(() => null);
  const parsed = raw ? (parseJson(raw) as VideoInfo | null) : null;
  return parsed && parsed.title ? parsed : undefined;
}

async function loadYouTube(id: string, kv: KvBinding | undefined): Promise<Loaded> {
  const key = cacheKeyFor('youtube', id);
  const hit = await readCache(kv, key);
  if (hit) return { info: hit, cached: true, key };
  return { info: await fetchYouTubeInfo(id), cached: false, key };
}

function respond(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
    },
  });
}

function kvBinding(env: PagesFunctionEnv): KvBinding | undefined {
  const bag = env as unknown as Record<string, unknown>;
  for (const name of KV_NAMES) {
    const candidate = bag[name] as Partial<KvBinding> | undefined;
    if (candidate && typeof candidate.get === 'function' && typeof candidate.put === 'function') {
      return candidate as KvBinding;
    }
  }
  return undefined;
}

/* ---------- 链接解析 ---------- */

const BILI_HOSTS = new Set(['bilibili.com', 'www.bilibili.com', 'm.bilibili.com', 'b23.tv']);
const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

const BV_PATTERN = /BV[0-9A-Za-z]{10}/;
const AV_PATTERN = /\bav(\d{1,15})\b/i;

/** 从一段文字里找出 B 站视频编号：BV 号优先，其次 AV 号 */
function biliTarget(text: string): BiliTarget | undefined {
  const bvid = text.match(BV_PATTERN);
  if (bvid) return { platform: 'bilibili', bvid: bvid[0] };
  const aid = text.match(AV_PATTERN);
  return aid ? { platform: 'bilibili', aid: aid[1] } : undefined;
}

/**
 * 把用户粘贴的内容解析成视频目标；无法识别返回 undefined。
 * 接受完整链接、单独的 BV 号 / AV 号，以及夹着编号或链接的分享文本。
 */
async function resolveTarget(raw: string): Promise<VideoTarget | undefined> {
  const input = raw.trim();
  if (!input) return undefined;

  let url: URL | undefined;
  try {
    url = new URL(input);
  } catch {
    url = undefined;
  }

  if (!url) {
    // 不是完整链接：先找编号，再取文本里的第一条链接（如分享文本里的 b23.tv 短链）
    const inline = biliTarget(input);
    if (inline) return inline;
    const link = input.match(/https?:\/\/[^\s]+/)?.[0];
    return link ? resolveTarget(link) : undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;

  if (BILI_HOSTS.has(url.hostname)) {
    if (url.hostname === 'b23.tv') {
      const code = url.pathname.split('/').filter(Boolean)[0] ?? '';
      if (!/^[0-9A-Za-z]+$/.test(code)) return undefined;
      const landed = await followShortLink(`https://b23.tv/${code}`);
      return landed ? biliTarget(landed) : undefined;
    }
    // 形如 bilibili.com/video/BV… 或 bilibili.com/video/av…
    return biliTarget(url.pathname);
  }

  if (YOUTUBE_HOSTS.has(url.hostname)) {
    if (url.hostname === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0] ?? '';
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? { platform: 'youtube', id } : undefined;
    }
    const fromQuery = url.searchParams.get('v') ?? '';
    if (/^[A-Za-z0-9_-]{11}$/.test(fromQuery)) return { platform: 'youtube', id: fromQuery };
    const fromPath = url.pathname.match(/^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    return fromPath ? { platform: 'youtube', id: fromPath[1] } : undefined;
  }

  return undefined;
}

/** 解析 b23.tv 短链，返回跳转后的视频地址；只读跳转地址，不下载页面 */
async function followShortLink(shortUrl: string): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    // 视频短链返回 302，地址在 location 里；非视频页面不跳转，视为无法识别
    const manual = await fetch(shortUrl, {
      redirect: 'manual',
      signal: controller.signal,
    });
    void manual.body?.cancel();
    const location = manual.headers.get('location') ?? '';
    const candidates = location ? [location] : [];
    if (!location) {
      // 个别运行时不提供 location：跟随跳转，看最终地址
      const followed = await fetch(shortUrl, {
        redirect: 'follow',
        signal: controller.signal,
      });
      void followed.body?.cancel();
      candidates.push(followed.url ?? '');
    }
    for (const candidate of candidates) {
      if (biliTarget(candidate)) return candidate;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 请求方式一：平台标准请求 ---------- */

interface HttpResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

async function httpViaFetch(url: string, headers: Record<string, string>): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    return { ok: true, status: res.status, text: await res.text() };
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      text: '',
      error: timedOut ? 'timeout' : describeError(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/* ---------- 请求方式二：TCP 直连 + 手写 HTTP 请求（仅 Cloudflare） ---------- */

interface TlsSocket {
  opened: Promise<unknown>;
  readable: ReadableStream;
  writable: WritableStream;
  close(): Promise<unknown>;
}

async function openTlsSocket(hostname: string): Promise<TlsSocket> {
  // 模块名先放进变量再导入：EdgeOne 打包函数时不认识 cloudflare:sockets，写成固定写法
  // 会让它在打包阶段报错、整个接口无法部署。Cloudflare 运行时按名称加载内置模块，不受影响。
  const moduleName = 'cloudflare:sockets';
  const { connect } = (await import(/* @vite-ignore */ moduleName)) as typeof import('cloudflare:sockets');
  const socket = connect({ hostname, port: 443 }, { secureTransport: 'on' });
  await socket.opened;
  return socket as unknown as TlsSocket;
}

function buildRequest(url: URL, headers: Record<string, string>): string {
  const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`, `Host: ${url.host}`];
  for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
  lines.push('Connection: close', '', '');
  return lines.join('\r\n');
}

async function readToEnd(readable: ReadableStream): Promise<Uint8Array> {
  const reader = readable.getReader();
  const parts: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) parts.push(value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer));
  }
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function findSequence(bytes: Uint8Array, sequence: number[], from = 0): number {
  outer: for (let i = from; i <= bytes.length - sequence.length; i += 1) {
    for (let j = 0; j < sequence.length; j += 1) {
      if (bytes[i + j] !== sequence[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** 还原「分块传输」的正文：每段前面有一行十六进制的长度 */
function decodeChunked(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let i = 0;
  for (;;) {
    const lineEnd = findSequence(bytes, [13, 10], i);
    if (lineEnd < 0) break;
    const size = Number.parseInt(decoder.decode(bytes.subarray(i, lineEnd)).trim(), 16);
    if (!size || size < 0) break;
    const start = lineEnd + 2;
    if (start + size > bytes.length) break;
    parts.push(bytes.subarray(start, start + size));
    i = start + size + 2;
  }
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function parseHttpResponse(bytes: Uint8Array): {
  status: number;
  text: string;
} {
  const decoder = new TextDecoder();
  const headerEnd = findSequence(bytes, [13, 10, 13, 10]);
  if (headerEnd < 0) return { status: 0, text: '' };
  const lines = decoder.decode(bytes.subarray(0, headerEnd)).split('\r\n');
  const headers: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  let body = bytes.subarray(headerEnd + 4);
  if ((headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked')) body = decodeChunked(body);
  return {
    status: Number(lines[0]?.split(' ')[1]) || 0,
    text: decoder.decode(body),
  };
}

async function httpViaSocket(url: URL, headers: Record<string, string>): Promise<HttpResult> {
  const started = Date.now();
  let socket: TlsSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = await openTlsSocket(url.hostname);
    timer = setTimeout(() => {
      void socket?.close().catch(() => undefined);
    }, REQUEST_TIMEOUT_MS);
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(buildRequest(url, headers)));
    writer.releaseLock();
    const response = parseHttpResponse(await readToEnd(socket.readable));
    return { ok: true, status: response.status, text: response.text };
  } catch (err) {
    const timedOut = Date.now() - started >= REQUEST_TIMEOUT_MS - 50;
    return {
      ok: false,
      status: 0,
      text: '',
      error: timedOut ? 'timeout' : describeError(err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    void socket?.close().catch(() => undefined);
  }
}

/* ---------- B 站 ---------- */

type Transport = 'fetch' | 'socket';

/** 本实例内记住上次可用的请求方式，避免每次都先用会被拦截的方式试一遍 */
let preferredTransport: Transport | undefined;

interface BiliResponse {
  code: number;
  message?: string;
  data?: unknown;
}

/**
 * 请求 B 站接口，直到拿到 JSON 为止；标准请求被拦时换 TCP 直连。
 * B 站的非零 code（如稿件不存在）也是有效返回，交给调用方判断。
 */
async function biliGet(path: string, cookie?: string): Promise<BiliResponse> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'application/json',
  };
  if (cookie) headers.Cookie = cookie;
  const order: Transport[] = preferredTransport === 'socket' ? ['socket', 'fetch'] : ['fetch', 'socket'];

  let blocked = false;
  let timedOut = false;
  for (const transport of order) {
    const url = new URL(`${BILI_API}${path}`);
    const result = transport === 'socket' ? await httpViaSocket(url, headers) : await httpViaFetch(url.href, headers);
    if (result.error === 'timeout') timedOut = true;
    if (result.ok && result.status === 200) {
      const json = parseJson(result.text) as BiliResponse | null;
      if (json && typeof json.code === 'number') {
        preferredTransport = transport;
        return json;
      }
    }
    // 返回 412 / 403，或返回了网页而不是 JSON：被风控拦截
    if (result.status === 412 || result.status === 403 || (result.ok && result.status === 200)) blocked = true;
    // 其它情况（网络错误、sockets 不可用）：换下一种请求方式
  }
  throw new UpstreamError(blocked ? 'blocked' : timedOut ? 'timeout' : 'error');
}

/** 匿名访问凭证：B 站要求请求带 buvid3 / buvid4，否则会被拦截 */
async function biliCookie(): Promise<string> {
  const spi = await biliGet('/x/frontend/finger/spi');
  const data = (spi.data ?? {}) as Record<string, unknown>;
  const b3 = data.b_3;
  const b4 = data.b_4;
  if (typeof b3 !== 'string' || typeof b4 !== 'string') throw new UpstreamError('blocked');
  return `buvid3=${b3}; buvid4=${b4}`;
}

/**
 * 读取 B 站视频信息。缓存一律以 BV 号为键：用 AV 号请求时先向上游换算出 BV 号，
 * 再按 BV 号查一次缓存，命中就不必再取标签。
 */
async function loadBili(target: BiliTarget, kv: KvBinding | undefined): Promise<Loaded> {
  // 视频接口同时接受 bvid 与 aid 两种编号
  const query = target.bvid ? `bvid=${encodeURIComponent(target.bvid)}` : `aid=${encodeURIComponent(target.aid ?? '')}`;

  if (target.bvid) {
    const key = cacheKeyFor('bilibili', target.bvid);
    const hit = await readCache(kv, key);
    if (hit) return { info: hit, cached: true, key };
  }

  const cookie = await biliCookie();
  const view = await biliGet(`/x/web-interface/view?${query}`, cookie);
  if (view.code === -412 || view.code === -352) throw new UpstreamError('blocked');
  if (view.code !== 0) throw new UpstreamError('not_found');
  const v = (view.data ?? {}) as Record<string, unknown>;
  const bvid = text(v.bvid) || target.bvid;
  if (!bvid) throw new UpstreamError('not_found');

  const key = cacheKeyFor('bilibili', bvid);
  if (!target.bvid) {
    const hit = await readCache(kv, key);
    if (hit) return { info: hit, cached: true, key };
  }

  const owner = (v.owner ?? {}) as Record<string, unknown>;
  const pubdate = typeof v.pubdate === 'number' ? v.pubdate : null;
  return {
    key,
    cached: false,
    info: {
      platform: 'bilibili',
      id: bvid,
      bvid,
      aid: typeof v.aid === 'number' ? String(v.aid) : null,
      title: text(v.title),
      description: text(v.desc),
      cover: text(v.pic),
      author: text(owner.name),
      publishedAt: pubdate ? new Date(pubdate * 1000).toISOString() : null,
      durationSec: typeof v.duration === 'number' ? v.duration : null,
      tags: await fetchBiliTags(query, cookie),
    },
  };
}

/** 视频标签是附加信息：取不到不影响整体结果 */
async function fetchBiliTags(query: string, cookie: string): Promise<string[]> {
  try {
    const tagged = await biliGet(`/x/tag/archive/tags?${query}`, cookie);
    return (Array.isArray(tagged.data) ? tagged.data : [])
      .map((item) => (item as Record<string, unknown> | null)?.tag_name)
      .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
      .slice(0, 12);
  } catch {
    return [];
  }
}

/* ---------- YouTube ---------- */

async function fetchYouTubeInfo(id: string): Promise<VideoInfo> {
  const watchUrl = `https://www.youtube.com/watch?v=${id}`;
  const result = await httpViaFetch(`${YOUTUBE_OEMBED}?url=${encodeURIComponent(watchUrl)}&format=json`, {
    'User-Agent': UA,
    Accept: 'application/json',
  });
  if (!result.ok) throw new UpstreamError(result.error === 'timeout' ? 'timeout' : 'error');
  if (result.status === 400 || result.status === 401 || result.status === 404) throw new UpstreamError('not_found');
  if (result.status !== 200) throw new UpstreamError('error');
  const data = parseJson(result.text) as Record<string, unknown> | null;
  if (typeof data?.title !== 'string' || !data.title) throw new UpstreamError('not_found');
  return {
    platform: 'youtube',
    id,
    bvid: null,
    aid: null,
    title: data.title,
    description: '',
    cover: text(data.thumbnail_url),
    author: text(data.author_name),
    publishedAt: null,
    durationSec: null,
    tags: [],
  };
}

/* ---------- 小工具 ---------- */

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
