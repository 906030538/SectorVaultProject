import type { Platform } from '@/types';

/**
 * 平台文件/仓库地址规则（唯一事实源）：运行期适配器 rawUrl、封面解析、
 * 构建期 SSG 数据拉取与外链渲染共用，避免多处各维护一份。
 */

/** 平台站点根（web 地址基） */
const WEB_BASE: Record<Platform, string> = {
  github: 'https://github.com',
  gitee: 'https://gitee.com',
  atomgit: 'https://atomgit.com',
};

export function webBase(platform: Platform): string {
  return WEB_BASE[platform];
}

/** 仓库内文件的 raw 直连地址（匿名可读、无 API 配额） */
export function rawFileUrl(platform: Platform, user: string, repo: string, path: string): string {
  if (platform === 'github') {
    return `https://raw.githubusercontent.com/${user}/${repo}/HEAD/${path}`;
  }
  return `${WEB_BASE[platform]}/${user}/${repo}/raw/HEAD/${path}`;
}

/** 仓库 web 主页 */
export function repoUrl(platform: Platform, user: string, repo: string): string {
  return `${WEB_BASE[platform]}/${user}/${repo}`;
}

/** 各平台 REST API 基址（匿名 contents 读取直连官方域；适配器 apiBase 另可配置，用途不同） */
const API_BASE: Record<Platform, string> = {
  github: 'https://api.github.com',
  gitee: 'https://gitee.com/api/v5',
  atomgit: 'https://api.atomgit.com/api/v5',
};

/** 逐段编码（slug 含 CJK；文件名含空格等字符） */
function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

/**
 * contents API 单文件读取地址（base64 响应）：raw 直链无法跨域读取时的回退。
 * 三平台均带 CORS 头（匿名可读）；文件过大时平台不下发 content，调用方须兜底。
 */
export function contentsApiUrl(platform: Platform, user: string, repo: string, path: string): string {
  const base = API_BASE[platform];
  return `${base}/repos/${encodeURIComponent(user)}/${encodeURIComponent(repo)}/contents/${encodePath(path)}`;
}

/**
 * 仓库内文件的 web 页面（人工查看/下载）：自动获取途径全部失败时的兜底跳转。
 * atomgit 的文件页带 /-/ 段（/blob/HEAD 返回 404）。
 */
export function filePageUrl(platform: Platform, user: string, repo: string, path: string): string {
  const blob = platform === 'atomgit' ? '/-/blob/HEAD/' : '/blob/HEAD/';
  const base = `${WEB_BASE[platform]}/${encodeURIComponent(user)}/${encodeURIComponent(repo)}`;
  return `${base}${blob}${encodePath(path)}`;
}
