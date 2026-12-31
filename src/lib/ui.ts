import type { EngagementStats, Platform, SubmissionEntry } from '@/types';
import faviconUrl from '../../favicon.svg?url';
import logoSmallUrl from '../../logo-small.svg?url';
import { POSTS_DIR } from '@/config';
import { getAdapterAsync } from '@/lib/adapters/lazy';
import { withBase } from '@/lib/base';
import { rawFileUrl } from '@/lib/remote-url';
import { routeHref } from '@/lib/router';
import { getClientLocale } from '@/lib/i18n-client';
import { t } from '@/i18n';

/** 设置头像 src；加载失败时回退为站点 favicon 占位 */
export function setAvatar(img: HTMLImageElement, url: string): void {
  img.addEventListener(
    'error',
    () => {
      img.src = faviconUrl;
    },
    { once: true },
  );
  img.src = url;
}

/** XML 转义（内联 SVG badge 文本用） */
export function escXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * 文件扩展名 → /icons/[ext].svg 静态图标。
 * 图标目录自动识别：存在对应扩展名的 SVG 即用，缺省回退通用文件图标。
 */
const KNOWN_FILE_ICONS = new Set<string>(
  [
    'ccs', 'svp', 'vsqx', 'vsq', 'vpr', 'ust', 'ustx', 'dv', 'ccst', 'tssln', 'dvtb', 'ppsf', 'ppdb',
    'sf2', 'midi', 'mid', 'smf',
    'wav', 'mp3', 'flac', 'ogg', 'm4a', 'aiff',
    'musicxml', 'mxl', 'mscz',
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp',
    'mp4', 'mov', 'webm', 'avi', 'mkv',
    'zip', '7z', 'rar', 'tar', 'gz',
    'txt', 'md', 'pdf', 'json', 'xml',
  ].map((e) => `${e}.svg`),
);

/** 文件图标地址：按扩展名匹配 public/icons；未知类型用通用图标 */
export function fileIconUrl(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return withBase(`/icons/${KNOWN_FILE_ICONS.has(`${ext}.svg`) ? ext : 'file'}.svg`);
}

/**
 * shields 风格两段式内联 SVG badge（11px Verdana 近似字宽估算）。
 * 站内介绍页索引仓 badges 与详情页作者卡共用。
 */
export function badgeSvg(label: string, value: string, labelBg = '#334155', valueBg = '#059669'): string {
  const labelW = Math.round(label.length * 6.3 + 14);
  const font = `fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11"`;
  // value 为空时渲染单段 badge（如仅平台名的仓库跳转按钮）
  if (!value) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${labelW}" height="20" role="img" aria-label="${escXml(label)}"><title>${escXml(label)}</title><rect width="${labelW}" height="20" rx="3" fill="${labelBg}"/><g ${font}><text x="${labelW / 2}" y="14">${escXml(label)}</text></g></svg>`;
  }
  const valueW = Math.round(value.length * 6.6 + 16);
  const total = labelW + valueW;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${escXml(label)}: ${escXml(value)}"><title>${escXml(label)} ${escXml(value)}</title><rect width="${labelW}" height="20" rx="3" fill="${labelBg}"/><rect x="${labelW}" width="${valueW}" height="20" rx="3" fill="${valueBg}"/><g ${font}><text x="${labelW / 2}" y="14">${escXml(label)}</text><text x="${labelW + valueW / 2}" y="14">${escXml(value)}</text></g></svg>`;
}

/** 各平台站点根地址 */
const PLATFORM_WEB_BASE: Record<Platform, string> = {
  github: 'https://github.com',
  gitee: 'https://gitee.com',
  atomgit: 'https://atomgit.com',
};

/** 元仓库官方 star badge 路径（无官方 badge 的平台不在此列） */
const OFFICIAL_STAR_BADGE: Partial<Record<Platform, string>> = {
  gitee: '/badge/star.svg',
  atomgit: '/star/badge.svg',
};

/** 仓库 web 地址（去除 .git 后缀） */
export function platformRepoUrl(platform: Platform, owner: string, repo: string): string {
  return `${PLATFORM_WEB_BASE[platform]}/${owner}/${repo}`.replace(/\.git$/, '');
}

/** 平台官方 star badge 图片地址；平台未提供时返回 null（img 加载不受 CORS 限制） */
export function officialStarBadgeUrl(platform: Platform, owner: string, repo: string): string | null {
  const path = OFFICIAL_STAR_BADGE[platform];
  return path ? `${platformRepoUrl(platform, owner, repo)}${path}` : null;
}

/** 无封面/加载失败时的默认占位：logo-small.svg */
export function coverPlaceholder(): HTMLDivElement {
  const div = document.createElement('div');
  div.className =
    'flex aspect-video w-full items-center justify-center rounded-lg bg-slate-100 dark:bg-slate-800';
  const logo = document.createElement('img');
  logo.src = logoSmallUrl;
  logo.alt = '';
  logo.className = 'h-8 w-auto opacity-70';
  div.appendChild(logo);
  return div;
}

/** 封面图：解析索引 cover（完整 URL 或相对文件名）为 raw 地址后插入；无封面或加载失败时保留 logo 占位 */
export async function applyCover(entry: SubmissionEntry, coverLink: HTMLElement, placeholder: HTMLDivElement): Promise<void> {
  if (!entry.cover) {
    if (placeholder) coverLink.appendChild(placeholder);
    return;
  }
  let src: string | null = entry.cover.startsWith('http') ? entry.cover : null;
  if (!src) {
    // 相对文件名：拼内容仓 raw 地址（共享地址规则，无需装配平台适配器）
    src = rawFileUrl(entry.platform, entry.owner, entry.repo, `${POSTS_DIR}/${entry.slug}/${entry.cover}`);
  }
  const img = document.createElement('img');
  // gitee raw 有 Referer 防盗链（跨站引用一律 403），外站图片同理：不向图片服务器发送本站地址。
  // 用 setAttribute 而不是属性赋值：构建期的模拟 DOM 不会把属性赋值反映到标签上，序列化后会丢失
  img.setAttribute('referrerpolicy', 'no-referrer');
  img.src = src;
  img.alt = entry.title;
  img.setAttribute('loading', 'lazy');
  img.className = 'aspect-video w-full rounded-lg object-cover';
  // 封面成功加载后移除 ♪ 占位；加载失败则移除图片保留占位
  img.addEventListener('error', () => {
    img.src = logoSmallUrl;
    img.className = 'aspect-video w-full rounded-lg';
  });
  coverLink.appendChild(img);
}

/** 接口配额超限判定（403/429 且报文含 rate limit） */
export function isRateLimitError(error: unknown): boolean {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: number }).status;
    if (status === 429) return true;
    if (status !== 403) return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /rate limit/i.test(message);
}

/** 配额超限提示横幅（幂等单例）：登录该平台提高配额，或切换其他线路 */
export function showApiLimitNotice(platform: string): void {
  if (document.getElementById('svp-rate-limit-notice')) return;
  const locale = getClientLocale();
  const banner = document.createElement('div');
  banner.id = 'svp-rate-limit-notice';
  banner.dataset.role = 'rate-limit-notice';
  banner.className =
    'fixed inset-x-0 top-16 z-50 mx-auto flex max-w-2xl items-start gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 shadow-lg dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200';
  const text = document.createElement('div');
  text.className = 'flex-1';
  const title = document.createElement('p');
  title.className = 'font-medium';
  title.textContent = `${t(locale, 'ratelimit.title')}（${platform}）`;
  const hint = document.createElement('p');
  hint.className = 'mt-0.5 text-xs';
  hint.textContent = t(locale, 'ratelimit.hint');
  text.append(title, hint);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn px-2 py-0.5 text-xs';
  close.dataset.action = 'dismiss-rate-limit';
  close.textContent = '×';
  close.addEventListener('click', () => banner.remove());
  banner.append(text, close);
  document.body.appendChild(banner);
}

/** 客户端列表渲染所需的文案（由页面内联 JSON 注入） */
export interface CardLabels {
  paramsWith: string;
  paramsTuned: string;
  paramsNone: string;
}

/** 卡片渲染选项 */
export interface CardOptions {
  compact?: boolean;
  /** 登录用户为稿件所有者时显示编辑/删除按钮 */
  owner?: { editLabel: string; deleteLabel: string };
  engagement?: EngagementStats;
  /** 预解析封面地址（SSG 构建期同步渲染）：string=封面 raw/完整地址，null=无封面占位；
   *  缺省走异步 applyCover（运行期行为不变） */
  coverUrl?: string | null;
}

function chip(text: string): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'chip';
  span.textContent = text;
  return span;
}

/** 以 DOM API 构建稿件卡片（避免 XSS） */
export function renderCard(
  entry: SubmissionEntry,
  locale: string,
  labels: CardLabels,
  opts: CardOptions = {},
): HTMLElement {
  const article = document.createElement('article');
  article.className = 'card flex gap-4 p-4';

  const coverLink = document.createElement('a');
  coverLink.href = routeHref(`/view/${entry.owner}/${entry.repo}/${entry.slug}`);
  coverLink.className = 'block w-32 shrink-0';
  if (opts.coverUrl !== undefined) {
    // SSG 构建期：封面地址已预解析，同步直出（序列化时无异步竞争）
    if (opts.coverUrl) {
      const img = document.createElement('img');
      // 外部图片（含外链封面）不发送本站地址；用 setAttribute 保证序列化后的页面里保留该属性
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.src = opts.coverUrl;
      img.alt = entry.title;
      img.setAttribute('loading', 'lazy');
      img.className = 'aspect-video w-full rounded-lg object-cover';
      coverLink.appendChild(img);
    } else {
      coverLink.appendChild(coverPlaceholder());
    }
  } else {
    // 运行期：有封面时异步解析并插入（完整 URL 或内容仓相对路径）
    void applyCover(entry, coverLink, coverPlaceholder());
  }

  const body = document.createElement('div');
  body.className = 'min-w-0 flex-1';

  const h3 = document.createElement('h3');
  h3.className = 'truncate font-medium';
  const titleLink = document.createElement('a');
  titleLink.href = coverLink.href;
  titleLink.className = 'hover:text-emerald-600 dark:hover:text-emerald-400';
  titleLink.textContent = entry.title;
  h3.appendChild(titleLink);

  const meta = document.createElement('p');
  meta.className = 'mt-1 text-sm text-slate-500 dark:text-slate-400';
  const userLink = document.createElement('a');
  userLink.href = routeHref(`/user/${entry.owner}`);
  userLink.className = 'hover:text-emerald-600 dark:hover:text-emerald-400';
  userLink.textContent = entry.owner;
  const date = document.createElement('time');
  date.dateTime = entry.submittedAt;
  date.textContent = new Date(entry.submittedAt).toLocaleDateString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const sep = document.createElement('span');
  sep.className = 'mx-1.5';
  sep.textContent = '·';
  meta.append(userLink, sep, date);

  body.append(h3, meta);

  if (!opts.compact) {
    const chips = document.createElement('div');
    chips.className = 'mt-2 flex flex-wrap gap-1.5';
    for (const v of entry.songs ?? []) chips.appendChild(chip(`♪ ${v}`));
    for (const v of entry.engines ?? []) chips.appendChild(chip(v));
    for (const v of entry.voicebanks ?? []) chips.appendChild(chip(v));
    for (const v of entry.languages ?? []) chips.appendChild(chip(v));
    if (entry.type === 'project') {
      const paramsChip = chip(
        entry.paramState === 'with-params'
          ? labels.paramsWith
          : entry.paramState === 'tuned'
            ? labels.paramsTuned
            : labels.paramsNone,
      );
      paramsChip.classList.add('font-medium', 'text-emerald-600', 'dark:text-emerald-400');
      chips.appendChild(paramsChip);
    }
    body.appendChild(chips);
  }

  if (opts.engagement) {
    const stats = document.createElement('p');
    stats.className = 'mt-1.5 text-xs text-slate-400 dark:text-slate-500';
    stats.dataset.role = 'engagement';
    stats.textContent = `💬 ${opts.engagement.comments} · ★ ${opts.engagement.reactions}`;
    body.appendChild(stats);
  }

  if (opts.owner) {
    const actions = document.createElement('div');
    actions.className = 'mt-2 flex gap-2';
    const editBtn = document.createElement('a');
    editBtn.href = routeHref(`/edit/${entry.owner}/${entry.repo}/${entry.slug}`);
    editBtn.className =
      'rounded-md border border-slate-300 px-2 py-0.5 text-xs hover:border-emerald-500 hover:text-emerald-600 dark:border-slate-600';
    editBtn.dataset.action = 'edit-submission';
    editBtn.textContent = opts.owner.editLabel;
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className =
      'rounded-md border border-slate-300 px-2 py-0.5 text-xs text-rose-600 hover:border-rose-500 dark:border-slate-600';
    deleteBtn.dataset.action = 'delete-submission';
    deleteBtn.textContent = opts.owner.deleteLabel;
    deleteBtn.addEventListener('click', () => {
      article.dispatchEvent(
        new CustomEvent('svp:delete-submission', { bubbles: true, detail: entry }),
      );
    });
    actions.append(editBtn, deleteBtn);
    body.appendChild(actions);
  }

  article.append(coverLink, body);
  return article;
}
