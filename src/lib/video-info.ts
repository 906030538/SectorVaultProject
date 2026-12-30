// 视频信息读取：把 B 站 / YouTube 的视频链接交给服务端接口 /api/video-info，
// 换回标题、简介、发布时间、标签等信息，供投稿编辑器「读取信息」填入空着的字段。
//
// 接口由各部署线路的函数提供（functions/api/video-info.ts，ESA 为 esa/entry.js）；
// 所在线址复用 OAuth 代理的探测结果：本站有函数就走本站，否则走配置的代理基址。
// 纯静态托管没有这个接口，调用方按「暂不可用」处理并回退到手动填写。

import { getOauthBase } from './index/sources';

export interface VideoInfo {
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
  /** ISO 8601；YouTube 不提供 */
  publishedAt: string | null;
  /** 秒；YouTube 不提供 */
  durationSec: number | null;
  tags: string[];
}

/** 没取到信息的原因 */
export type VideoInfoFailure = 'invalid_url' | 'not_found' | 'unavailable';

export type VideoInfoResult = { ok: true; info: VideoInfo } | { ok: false; reason: VideoInfoFailure };

/** 视频的规范链接：去掉分享参数，短链和 AV 号统一成 BV 号的网页地址 */
export function canonicalVideoUrl(info: VideoInfo): string {
  if (info.platform === 'youtube') return info.id ? `https://www.youtube.com/watch?v=${info.id}` : '';
  const bvid = info.bvid || info.id;
  return bvid ? `https://www.bilibili.com/video/${bvid}` : '';
}

/** 读取可能经过多次上游请求（含短链跳转），超时放宽到 20 秒 */
const REQUEST_TIMEOUT_MS = 20000;

export async function fetchVideoInfo(link: string): Promise<VideoInfoResult> {
  const base = (await getOauthBase()) ?? '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${base}/api/video-info?url=${encodeURIComponent(link)}`, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    // 纯静态托管对未知路径返回 404 页面：只有接口自己的 JSON 才算明确的业务结果
    if (!(response.headers.get('content-type') ?? '').includes('json')) return { ok: false, reason: 'unavailable' };
    const data = (await response.json()) as Record<string, unknown>;
    const error = typeof data.error === 'string' ? data.error : '';
    if (error === 'invalid_url') return { ok: false, reason: 'invalid_url' };
    if (error === 'video_not_found') return { ok: false, reason: 'not_found' };
    if (!response.ok || data.ok !== true || typeof data.title !== 'string' || !data.title) {
      return { ok: false, reason: 'unavailable' };
    }
    return { ok: true, info: normalize(data) };
  } catch {
    return { ok: false, reason: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

function normalize(data: Record<string, unknown>): VideoInfo {
  return {
    platform: data.platform === 'youtube' ? 'youtube' : 'bilibili',
    id: typeof data.id === 'string' ? data.id : '',
    bvid: typeof data.bvid === 'string' ? data.bvid : null,
    aid: typeof data.aid === 'string' ? data.aid : null,
    title: data.title as string,
    description: typeof data.description === 'string' ? data.description : '',
    cover: typeof data.cover === 'string' ? data.cover : '',
    author: typeof data.author === 'string' ? data.author : '',
    publishedAt: typeof data.publishedAt === 'string' ? data.publishedAt : null,
    durationSec: typeof data.durationSec === 'number' ? data.durationSec : null,
    tags: Array.isArray(data.tags) ? data.tags.filter((tag): tag is string => typeof tag === 'string' && !!tag) : [],
  };
}
