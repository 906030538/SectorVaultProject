import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { unzipSync } from 'fflate';
import { getAdapterAsync } from '@/lib/adapters/lazy';
import { contentsApiUrl, filePageUrl, rawFileUrl } from '@/lib/remote-url';
import { renderBlockedBox, screenContent, warmupSensitive } from '@/lib/sensitive/gate';
import { LICENSE_OPTIONS, licenseLinks, licenseSummary } from '@/config';
import {
  loadRepoInfo,
  loadReleases,
  loadIssues,
  loadSubmissionContent,
  parseAttrList,
  mediaKind,
  type MediaItem,
  type ProjectFile,
  type SubmissionContent,
} from '@/lib/content';
import { findEntry, forgetSubmissionFromCache } from '@/lib/index/loader';
import { getLineSources, setStoredLine } from '@/lib/index/sources';
import { identifyLicenseText } from '@/lib/utils';
import { bumpRepoEngagementLike, readRepoEngagement } from '@/lib/index/stats';
import { loadMirrorTargets, type MirrorTarget } from '@/lib/index/mirrors';
import { storedProjectFileName } from '@/lib/editor/pipeline';
import { openDeleteSubmissionDialog } from '@/lib/views/delete-submission';
import { getToken, loadSessionBy } from '@/lib/auth';
import { openAuthDialog } from '@/lib/auth-dialog';
import { buildAuthLabels } from '@/lib/labels';
import { normalizeLocale, type Locale } from '@/i18n';
import { applyCover, badgeSvg, fileIconUrl, isRateLimitError, officialStarBadgeUrl, platformRepoUrl, setAvatar, showApiLimitNotice } from '@/lib/ui';
import { routeHref } from '@/lib/router';
import type { IssueCommentInfo, IssueInfo, IssueReactionInfo, Platform, ReleaseInfo, RepoInfo, SubmissionEntry, SubmissionType } from '@/types';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** 源稿件不存在判定：404/Not Found，或空仓库（内容已被清空） */
function isSubmissionMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b404\b|not found|git repository is empty|未找到/i.test(message);
}

/** 源稿件已删除：提示 + 后退/集合/用户/源仓库导航（缓存已由调用方清除） */
function renderDeleted(
  entry: SubmissionEntry,
  labels: DetailLabels,
  els: DetailElements,
): void {
  els.date.textContent = '';
  els.meta.textContent = '';
  els.body.textContent = '';

  const box = el('div', 'card flex flex-col items-center gap-4 p-10 text-center');
  box.dataset.role = 'deleted-notice';
  box.appendChild(el('h2', 'text-xl font-semibold', labels.deleted));
  const buttons = el('div', 'mt-2 flex flex-wrap justify-center gap-2');

  const back = el('button', 'btn', labels.back);
  back.type = 'button';
  back.dataset.action = 'go-back';
  back.addEventListener('click', () => window.history.back());

  const collection = el('a', 'btn', labels.viewCollection);
  collection.href = routeHref(`/view/${entry.owner}/${entry.repo}`);
  collection.dataset.action = 'goto-collection';

  const user = el('a', 'btn', labels.viewUser);
  user.href = routeHref(`/user/${entry.owner}`);
  user.dataset.action = 'goto-user';

  const source = el('a', 'btn btn-primary', labels.sourceRepo);
  source.href = platformRepoUrl(entry.platform, entry.owner, entry.repo);
  source.target = '_blank';
  source.rel = 'noopener';
  source.dataset.action = 'goto-source-repo';

  buttons.append(back, collection, user, source);
  box.appendChild(buttons);
  els.body.appendChild(box);
}

export interface DetailLabels {
  paramsWith: string;
  paramsTuned: string;
  paramsNone: string;
  edit: string;
  date: string;
  tracks: string;
  engines: string;
  voicebanks: string;
  songLanguages: string;
  videos: string;
  media: string;
  mediaLoadPlay: string;
  files: string;
  release: string;
  comments: string;
  download: string;
  decrypt: string;
  password: string;
  encrypted: string;
  decrypted: string;
  compressed: string;
  /** 工程文件试听按钮（内嵌播放器） */
  play: string;
  unplayable: string;
  attachments: string;
  interactions: string;
  like: string;
  liked: string;
  commentsDisabled: string;
  contentBlocked: string;
  contentBlockedHint: string;
  commentsClosed: string;
  noComments: string;
  viewIssue: string;
  issueReopen: string;
  issueClose: string;
  gotoRelease: string;
  delete: string;
  commentPh: string;
  commentSubmit: string;
  commentFailed: string;
  loginToComment: string;
  loadError: string;
  deleted: string;
  back: string;
  viewCollection: string;
  viewUser: string;
  sourceRepo: string;
  license: string;
  licenseCustomName: string;
  stars: string;
}

export interface DetailElements {
  title: HTMLElement;
  /** 标题行操作位（投稿用户本人的编辑/删除入口） */
  actions: HTMLElement;
  date: HTMLElement;
  /** 标题下日期旁的互动区（回复数 / 点赞数 / 点赞按钮） */
  engagement: HTMLElement;
  meta: HTMLElement;
  body: HTMLElement;
  tags: HTMLElement;
  media: HTMLElement;
  author: HTMLElement;
  files: HTMLElement;
  release: HTMLElement;
  /** release 标题行的前往按钮 */
  releaseGoto: HTMLAnchorElement;
  issues: HTMLElement;
  /** 留言标题行的前往原 issue 按钮 */
  issueGoto: HTMLAnchorElement;
}

export interface DetailInit {
  user: string;
  repo: string;
  slug: string;
  locale: string;
  labels: DetailLabels;
  els: DetailElements;
}

function renderTags(tags: string[], els: DetailElements): void {
  els.tags.textContent = '';
  for (const tag of tags) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className =
      'rounded-full bg-slate-100 px-3 py-1 text-sm text-slate-600 hover:bg-emerald-100 hover:text-emerald-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700';
    btn.textContent = `#${tag}`;
    els.tags.appendChild(btn);
  }
}

function renderMedia(items: MediaItem[], els: DetailElements, labels: DetailLabels): void {
  const grid = document.createElement('div');
  grid.className = 'grid grid-cols-2 gap-3 sm:grid-cols-3';
  for (const item of items) {
    const figure = document.createElement('figure');
    figure.className = 'card overflow-hidden';
    // gitee raw 有 Referer 防盗链：策略先于 src 设置，媒体元素不发送 Referer
    // （HTMLMediaElement 无 referrerPolicy DOM 属性类型，用内容属性写法）
    if (item.kind === 'image') {
      const img = document.createElement('img');
      img.referrerPolicy = 'no-referrer';
      img.src = item.url;
      img.alt = item.name;
      img.loading = 'lazy';
      img.className = 'aspect-video w-full object-cover';
      figure.appendChild(img);
    } else if (item.kind === 'audio') {
      // 部分平台 raw 响应缺 MIME 类型，直接渲染 audio 无法播放：
      // 默认只显示播放按钮，点击后先下载到内存、按扩展名补全 MIME 再以 blob url 播放
      const play = document.createElement('button');
      play.type = 'button';
      play.className =
        'flex aspect-video w-full flex-col items-center justify-center gap-1 text-sm text-slate-500 hover:text-emerald-600 dark:text-slate-400 dark:hover:text-emerald-400';
      play.dataset.role = 'audio-load';
      const icon = document.createElement('span');
      icon.className = 'text-2xl leading-none';
      icon.textContent = '▶';
      const text = document.createElement('span');
      text.textContent = labels.mediaLoadPlay;
      play.append(icon, text);
      play.addEventListener('click', () => {
        void (async () => {
          play.disabled = true;
          text.textContent = '…';
          const AUDIO_MIME: Record<string, string> = {
            wav: 'audio/wav',
            mp3: 'audio/mpeg',
            ogg: 'audio/ogg',
            flac: 'audio/flac',
            m4a: 'audio/mp4',
            aiff: 'audio/aiff',
          };
          try {
            const response = await fetch(item.url, { referrerPolicy: 'no-referrer' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const raw = await response.blob();
            const ext = item.name.split('.').pop()?.toLowerCase() ?? '';
            const typed = AUDIO_MIME[ext]
              ? new Blob([raw], { type: AUDIO_MIME[ext] })
              : raw;
            const audio = document.createElement('audio');
            audio.controls = true;
            audio.src = URL.createObjectURL(typed);
            audio.className = 'w-full';
            play.replaceWith(audio);
            void audio.play().catch(() => {
              /* 自动播放被拦截时用户手动点击播放 */
            });
          } catch {
            // 下载失败（如平台 raw 无 CORS 头）：回退直链播放（部分平台可直接播放）
            const audio = document.createElement('audio');
            audio.controls = true;
            audio.setAttribute('referrerpolicy', 'no-referrer');
            audio.src = item.url;
            audio.className = 'w-full';
            play.replaceWith(audio);
          }
        })();
      });
      figure.appendChild(play);
    } else if (item.kind === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.setAttribute('referrerpolicy', 'no-referrer');
      video.src = item.url;
      video.className = 'aspect-video w-full';
      figure.appendChild(video);
    } else {
      const p = document.createElement('p');
      p.className = 'p-3 text-sm text-slate-500';
      p.textContent = item.name;
      figure.appendChild(p);
    }
    const caption = document.createElement('figcaption');
    caption.className =
      'truncate border-t border-slate-100 px-2 py-1 text-xs text-slate-400 dark:border-slate-800';
    caption.textContent = item.name;
    figure.appendChild(caption);
    grid.appendChild(figure);
  }
  els.media.appendChild(grid);
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 可试听的工程文件扩展名（内嵌播放器支持范围；zip 内条目同名匹配） */
const PLAYABLE_EXT = new Set(['svp', 's5p', 'ust', 'ustx', 'vpr', 'vsq', 'vsqx', 'ccs', 'tssln', 'ppsf']);
function isPlayableName(name: string): boolean {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return PLAYABLE_EXT.has(ext);
}

/** 工程文件自动获取途径全部失败（携带源仓库文件页链接，提示区渲染兜底入口） */
class FileFetchError extends Error {
  constructor(
    message: string,
    readonly filePage: string,
  ) {
    super(message);
    this.name = 'FileFetchError';
  }
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const bin = atob(base64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * 拉取文件字节，三步兜底：
 * 1. raw 直链（匿名、无 API 配额）；
 * 2. contents API（base64）——raw 响应链缺 CORS 头时回退（gitee raw 为 302
 *    签名跳转、atomgit raw 为反爬壳，浏览器 fetch 均被拦；API 域带 CORS 头）；
 * 3. 均不可用（含文件过大平台不下发 content）→ 抛 FileFetchError，
 *    由调用方在提示里给出源仓库文件页链接，交由用户在源站下载。
 */
async function fetchFileBytes(
  platform: Platform,
  user: string,
  repo: string,
  path: string,
  loadError: string,
): Promise<Uint8Array> {
  const filePage = filePageUrl(platform, user, repo, path);
  try {
    // gitee raw 有 Referer 防盗链：下载请求不发送 Referer
    const response = await fetch(rawFileUrl(platform, user, repo, path), { referrerPolicy: 'no-referrer' });
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch {
    /* CORS / 网络层失败 → 尝试 API */
  }
  try {
    const response = await fetch(contentsApiUrl(platform, user, repo, path), {
      headers: { Accept: 'application/json' },
    });
    if (response.ok) {
      const data = (await response.json()) as { type?: string; encoding?: string; content?: string };
      if (data.type === 'file' && data.encoding === 'base64' && data.content) {
        return decodeBase64Bytes(data.content);
      }
    }
  } catch {
    /* API 途径失败 → 兜底 */
  }
  throw new FileFetchError(loadError, filePage);
}

/** 文件操作失败提示：自动获取全部失败时附带「跳转源仓库」文件页链接 */
function showFileError(status: HTMLElement, error: unknown, labels: DetailLabels): void {
  status.textContent = '';
  if (error instanceof FileFetchError) {
    status.append(`${error.message} · `);
    const link = document.createElement('a');
    link.href = error.filePage;
    link.target = '_blank';
    link.rel = 'noopener';
    link.className = 'text-emerald-600 hover:underline dark:text-emerald-400';
    link.textContent = labels.sourceRepo;
    status.appendChild(link);
    return;
  }
  status.textContent = error instanceof Error ? error.message : labels.loadError;
}

/** 拉取工程文件字节到内存（不解压落盘）：返回 zip 内全部条目或单文件本身 */
async function fetchProjectBytes(
  init: DetailInit,
  platform: Platform,
  baseDir: string,
  file: ProjectFile,
  password?: string,
): Promise<{ name: string; bytes: Uint8Array }[]> {
  const { user, repo } = init;
  const bytes = await fetchFileBytes(
    platform,
    user,
    repo,
    `${baseDir}/${storedProjectFileName(file)}`,
    labelsOf(init).loadError,
  );
  if (!file.compressed && !file.encrypted) return [{ name: file.name, bytes }];
  if (file.encrypted) {
    const { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } = await import('@zip.js/zip.js');
    const reader = new ZipReader(new Uint8ArrayReader(bytes), { password });
    const out: { name: string; bytes: Uint8Array }[] = [];
    for (const entry of await reader.getEntries()) {
      if (entry.directory) continue;
      out.push({ name: entry.filename, bytes: await entry.getData(new Uint8ArrayWriter(), { password }) });
    }
    await reader.close();
    return out;
  }
  const unzipped = unzipSync(bytes);
  return Object.entries(unzipped).map(([name, data]) => ({ name, bytes: data }));
}

/** 内嵌播放器单例（首次点击懒加载 /svp-player/embed.js） */
type SvpPlayerLike = {
  load(bytes: Uint8Array, name: string): Promise<void>;
  show(): void;
  hide(): void;
};
let playerPromise: Promise<SvpPlayerLike> | null = null;
function ensurePlayer(): Promise<SvpPlayerLike> {
  playerPromise ??= (async () => {
    // 变量路径 import：TS 不做字面量模块解析（产物在 public/，无类型声明）
    const PLAYER_URL = '/svp-player/embed.js';
    const mod = (await import(/* @vite-ignore */ PLAYER_URL)) as { mountSvpPlayer: () => Promise<SvpPlayerLike> };
    return mod.mountSvpPlayer();
  })();
  return playerPromise;
}

/** 试听入口：拉字节 → 弹播放器 → 加载（zip 取第一个可播放条目） */
function playProjectFile(
  init: DetailInit,
  platform: Platform,
  baseDir: string,
  file: ProjectFile,
  status: HTMLElement,
  btn: HTMLElement,
  password?: string,
): void {
  btn.setAttribute('disabled', '');
  status.textContent = '…';
  void (async () => {
    try {
      const entries = await fetchProjectBytes(init, platform, baseDir, file, password);
      const target = file.compressed || file.encrypted ? entries.find((e) => isPlayableName(e.name)) : entries[0];
      if (!target) throw new Error(labelsOf(init).unplayable);
      const player = await ensurePlayer();
      player.show();
      await player.load(target.bytes, target.name);
      status.textContent = '';
    } catch (error) {
      showFileError(status, error, labelsOf(init));
    } finally {
      btn.removeAttribute('disabled');
    }
  })();
}
function labelsOf(init: DetailInit): DetailLabels {
  return init.labels;
}

async function downloadProjectFile(
  init: DetailInit,
  platform: Platform,
  baseDir: string,
  file: ProjectFile,
  password?: string,
): Promise<void> {
  const { user, repo } = init;
  // 物理存储名：压缩/加密文件带 .zip 后缀（显示名保持原名）
  const bytes = await fetchFileBytes(
    platform,
    user,
    repo,
    `${baseDir}/${storedProjectFileName(file)}`,
    labelsOf(init).loadError,
  );

  if (!file.compressed && !file.encrypted) {
    saveBlob(new Blob([bytes as BlobPart]), file.name);
    return;
  }

  // 压缩 / 加密文件：先在前端完整加载，再解压（加密需密码）后返回浏览器
  if (file.encrypted) {
    const { ZipReader, Uint8ArrayReader, Uint8ArrayWriter } = await import('@zip.js/zip.js');
    const reader = new ZipReader(new Uint8ArrayReader(bytes), { password });
    const entries = await reader.getEntries();
    for (const entry of entries) {
      if (entry.directory) continue;
      const data = await entry.getData(new Uint8ArrayWriter(), { password });
      saveBlob(new Blob([data as BlobPart]), entry.filename);
    }
    await reader.close();
    return;
  }

  const unzipped = unzipSync(bytes);
  for (const [name, data] of Object.entries(unzipped)) {
    saveBlob(new Blob([data as BlobPart]), name);
  }
}

function renderFiles(
  init: DetailInit,
  platform: Platform,
  baseDir: string,
  files: ProjectFile[],
  els: DetailElements,
): void {
  const { labels } = init;
  const ul = document.createElement('ul');
  ul.className = 'flex flex-col gap-2';
  for (const file of files) {
    const li = document.createElement('li');
    // 行内布局：名称占满剩余宽度（超长自动换行），控件不挤占名称空间
    li.className = 'card flex flex-wrap items-center gap-x-3 gap-y-2 p-3';

    const status = document.createElement('span');
    status.className = 'w-full text-xs text-slate-400';
    status.dataset.role = 'file-status';

    // 加密文件解密成功后记住密码，再次点击直接复用
    let verifiedPassword: string | undefined;
    const startDownload = (btn: HTMLElement, password?: string): void => {
      btn.setAttribute('disabled', '');
      status.textContent = '…';
      void (async () => {
        try {
          await downloadProjectFile(init, platform, baseDir, file, password);
          status.textContent = '';
        } catch (error) {
          showFileError(status, error, labels);
        } finally {
          btn.removeAttribute('disabled');
        }
      })();
    };

    // 扩展名图标（public/icons 按扩展名自动识别）
    const icon = document.createElement('img');
    icon.src = fileIconUrl(file.name);
    icon.alt = '';
    icon.width = 16;
    icon.height = 16;
    icon.className = 'mt-0.5 h-4 w-4 shrink-0';
    icon.loading = 'lazy';

    // 整框可点的普通文件行；showDecrypted 时附加「已解密」标签（仅加密文件解密后）
    const renderPlainRow = (showDecrypted: boolean): void => {
      li.textContent = '';
      const link = document.createElement('button');
      link.type = 'button';
      link.className =
        'flex min-w-0 flex-1 cursor-pointer self-stretch items-start gap-1.5 break-all text-left font-mono text-sm hover:text-emerald-600 dark:hover:text-emerald-400';
      link.dataset.action = 'download-file';
      link.appendChild(icon);
      const nameRow = document.createElement('span');
      nameRow.className = 'break-all';
      nameRow.textContent = file.name;
      link.appendChild(nameRow);
      if (showDecrypted) link.appendChild(el('span', 'chip', labels.decrypted));
      // 已验证的加密文件复用记住的密码，普通文件密码留空
      link.addEventListener('click', () => startDownload(link, verifiedPassword));
      li.appendChild(link);
      // 可试听文件：行尾试听按钮（内嵌播放器弹层；不触发下载点击）
      if (isPlayableName(file.name) || file.compressed || file.encrypted) {
        const play = document.createElement('button');
        play.type = 'button';
        play.className = 'btn btn-ghost shrink-0 cursor-pointer';
        play.dataset.action = 'play-file';
        play.textContent = labels.play;
        play.addEventListener('click', (e) => {
          e.stopPropagation();
          playProjectFile(init, platform, baseDir, file, status, play, verifiedPassword);
        });
        li.appendChild(play);
      }
      li.appendChild(status);
    };

    if (file.encrypted) {
      // 加密文件：名称行与密码/解密行默认两行；容器级 sm: 才并排一行
      const name = document.createElement('span');
      name.className =
        'flex min-w-0 flex-1 items-start gap-1.5 break-all font-mono text-sm sm:flex-none';
      name.append(
        icon,
        Object.assign(document.createElement('span'), { className: 'break-all', textContent: file.name }),
      );
      li.appendChild(name);

      const badge = document.createElement('span');
      badge.className = 'chip hidden text-rose-600 dark:text-rose-400 sm:inline-flex';
      badge.textContent = labels.encrypted;
      li.appendChild(badge);

      const controls = document.createElement('span');
      controls.className = 'flex w-full items-center gap-2 sm:w-auto';
      controls.dataset.role = 'file-controls';

      const input = document.createElement('input');
      input.type = 'password';
      input.className = 'input w-28 shrink-0';
      input.placeholder = labels.password;
      input.dataset.role = 'file-password';
      controls.appendChild(input);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary shrink-0 cursor-pointer';
      btn.dataset.action = 'download-file';
      btn.textContent = labels.decrypt;
      controls.appendChild(btn);
      li.appendChild(controls);

      btn.addEventListener('click', () => {
        btn.setAttribute('disabled', '');
        status.textContent = '…';
        const password = input.value;
        void (async () => {
          try {
            await downloadProjectFile(init, platform, baseDir, file, password);
            // 解密成功：记住密码并切换为普通文件样式（整框可点再次保存）
            verifiedPassword = password;
            status.textContent = '';
            renderPlainRow(true);
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : labels.loadError;
            btn.removeAttribute('disabled');
          }
        })();
      });
    } else {
      // 非加密文件：整个文件名框即下载按钮（无独立按钮、无标签）
      renderPlainRow(false);
    }
    ul.appendChild(li);
  }
  els.files.appendChild(ul);
}

/** release 表情互动的类型 → emoji */
const REACTION_EMOJI: Record<string, string> = {
  '+1': '👍',
  '-1': '👎',
  laugh: '😄',
  confused: '😕',
  heart: '❤️',
  hooray: '🎉',
  rocket: '🚀',
  eyes: '👀',
};

async function renderRelease(
  init: DetailInit,
  platform: Platform,
  release: ReleaseInfo | null,
  labels: DetailLabels,
  els: DetailElements,
): Promise<void> {
  if (!release) return;
  void init;
  void platform;
  // 前往 release 按钮挂到区块标题行右侧
  els.releaseGoto.href = release.htmlUrl;
  els.releaseGoto.textContent = `${labels.gotoRelease} ↗`;
  els.releaseGoto.dataset.action = 'goto-release';
  els.releaseGoto.classList.remove('hidden');
  const box = document.createElement('div');
  box.className = 'card p-4';

  // release 正文（发布简介 + 链接，Markdown 安全渲染；敏感超分显示已屏蔽框）
  if (release.body.trim()) {
    const body = document.createElement('div');
    body.className = 'text-sm';
    body.dataset.role = 'release-body';
    if (await screenContent(release.body, 'body')) {
      renderBlockedBox(body, labels.contentBlocked, labels.contentBlockedHint);
    } else {
      body.innerHTML = DOMPurify.sanitize(
        marked.parse(release.body, { async: false }),
      ) as string;
    }
    box.appendChild(body);
  }

  if (release.assets.length > 0) {
    if (release.body.trim()) {
      box.appendChild(el('div', 'mt-3 border-t border-slate-100 dark:border-slate-800'));
    }
    const ul = document.createElement('ul');
    ul.className = 'flex flex-col gap-1 text-sm';
    if (release.body.trim()) ul.className = 'mt-3 flex flex-col gap-1 text-sm';
    for (const asset of release.assets) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = asset.downloadUrl;
      a.target = '_blank';
      a.rel = 'noopener';
      a.className = 'text-emerald-600 hover:underline dark:text-emerald-400';
      a.textContent = asset.name;
      li.appendChild(a);
      // 平台未返回大小时（gitee）不显示，避免捏造 0 B
      if (asset.size && asset.size > 0) {
        const size = document.createElement('span');
        size.className = 'ml-2 text-xs text-slate-400';
        size.textContent = formatBytes(asset.size);
        li.appendChild(size);
      }
      ul.appendChild(li);
    }
    box.appendChild(ul);
  }
  els.release.appendChild(box);
}

/** 评论作者头像缓存（平台:用户名 → 头像 URL；null = 无头像） */
const COMMENT_AVATARS = new Map<string, string | null>();

/** 解析评论作者头像：适配器 getUser 拉取，失败（或无头像）缓存 null */
function resolveCommentAvatar(platform: Platform, author: string): Promise<string | null> {
  const key = `${platform}:${author}`;
  const cached = COMMENT_AVATARS.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  return getAdapterAsync(platform)
    .then((adapter) => adapter.getUser(author))
    .then((profile) => {
      const url = profile.avatarUrl ?? null;
      COMMENT_AVATARS.set(key, url);
      return url;
    })
    .catch(() => {
      COMMENT_AVATARS.set(key, null);
      return null;
    });
}

export interface IssueCommentActions {
  /** 评论所属仓库（删除接口定位用） */
  user: string;
  repo: string;
  deleteLabel: string;
  /** 当前用户为本评论作者且已登录时显示删除按钮 */
  deletable: boolean;
  onDeleted?: (comment: IssueCommentInfo) => void;
}

/** 渲染单条 issue 评论：头像（失败回退首字母）+ 作者 + 正文；本人评论带删除。
 *  敏感超分的评论不渲染原文，正文区显示灰色已屏蔽框（头像/作者/日期保留） */
async function renderIssueComment(
  comment: IssueCommentInfo,
  locale: string,
  platform: Platform,
  labels: DetailLabels,
  actions?: IssueCommentActions,
): Promise<HTMLElement> {
  const item = document.createElement('article');
  item.className = 'card flex gap-3 p-3';
  item.dataset.role = 'issue-comment';
  item.dataset.commentId = String(comment.id);

  const avatar = el(
    'div',
    'flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-200 text-sm font-bold text-slate-500 dark:bg-slate-700 dark:text-slate-300',
    (comment.author ?? '?').slice(0, 1).toUpperCase(),
  );
  avatar.dataset.role = 'comment-avatar';
  const avatarUrl = comment.avatarUrl;
  if (avatarUrl) {
    const img = document.createElement('img');
    img.className = 'h-full w-full rounded-full object-cover';
    img.alt = comment.author ?? '';
    setAvatar(img, avatarUrl);
    avatar.textContent = '';
    avatar.appendChild(img);
  } else if (comment.author) {
    // 评论数据未带头像时按作者名异步补齐，失败保留首字母
    void resolveCommentAvatar(platform, comment.author).then((url) => {
      if (!url || !item.isConnected) return;
      const lazy = document.createElement('img');
      lazy.className = 'h-full w-full rounded-full object-cover';
      lazy.alt = comment.author ?? '';
      setAvatar(lazy, url);
      avatar.textContent = '';
      avatar.appendChild(lazy);
    });
  }

  const main = el('div', 'min-w-0 flex-1');
  const head = document.createElement('p');
  head.className = 'flex flex-wrap items-center gap-2 text-sm';
  const author = comment.author
    ? comment.authorUrl
      ? (() => {
        const a = document.createElement('a');
        a.href = comment.authorUrl!;
        a.target = '_blank';
        a.rel = 'noopener';
        a.className = 'font-medium hover:text-emerald-600 dark:hover:text-emerald-400';
        a.textContent = comment.author;
        return a;
      })()
      : el('span', undefined, comment.author)
    : el('span');
  head.append(
    author,
    el('span', 'mx-1 text-slate-400', '·'),
    el(
      'span',
      'text-xs text-slate-400',
      new Date(comment.createdAt).toLocaleDateString(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }),
    ),
  );
  if (actions?.deletable && comment.id > 0) {
    const del = el('button', 'btn ml-auto px-2 py-0.5 text-xs text-rose-600', actions.deleteLabel);
    del.type = 'button';
    del.dataset.action = 'delete-comment';
    del.addEventListener('click', () => {
      void (async () => {
        del.disabled = true;
        try {
          const token = getToken(platform);
          if (!token) return;
          await (await getAdapterAsync(platform)).deleteIssueComment(
            token,
            actions.user,
            actions.repo,
            comment.id,
          );
          item.remove();
          actions.onDeleted?.(comment);
        } catch {
          del.disabled = false;
        }
      })();
    });
    head.appendChild(del);
  }
  if (comment.htmlUrl) {
    const link = el('a', 'ml-auto text-xs text-emerald-600 hover:underline dark:text-emerald-400', '↗');
    link.href = comment.htmlUrl;
    link.target = '_blank';
    link.rel = 'noopener';
    head.appendChild(link);
  }
  main.appendChild(head);
  const body = el('div', 'prose-svp mt-2 text-sm');
  if (await screenContent(comment.body, 'short')) {
    renderBlockedBox(body, labels.contentBlocked, labels.contentBlockedHint);
  } else {
    body.innerHTML = DOMPurify.sanitize(marked.parse(comment.body, { async: false })) as string;
    // 留言内容不保留跳转链接（保留其余排版）
    for (const anchor of Array.from(body.querySelectorAll('a'))) {
      anchor.replaceWith(document.createTextNode(anchor.textContent ?? ''));
    }
  }
  main.appendChild(body);
  item.append(avatar, main);
  return item;
}

/**
 * 评论区：issue 存在时 API 加载回复列表 + 同平台登录显示评论框；
 * issue 已关闭时不加载回复，仅显示「已关闭评论区」提示；
 * 仓库属主（同平台登录）可在留言标题右侧开启/关闭 issue；
 * issue 不存在显示"评论区已禁用"；无该平台登录态提示登录当前平台。
 */
async function renderIssueSection(
  init: DetailInit,
  platform: Platform,
  issue: IssueInfo | null,
  labels: DetailLabels,
  els: DetailElements,
): Promise<void> {
  const { user, repo, locale } = init;
  const box = document.createElement('div');
  box.className = 'card p-4';

  if (!issue) {
    // 未创建关联 issue（发布时未勾选评论区）
    const p = el('p', 'text-sm text-slate-400', labels.commentsDisabled);
    p.dataset.role = 'comments-disabled';
    box.appendChild(p);
    els.issues.appendChild(box);
    return;
  }

  const viewer = loadSessionBy(platform)?.login;
  const token = getToken(platform);
  const adapter = await getAdapterAsync(platform);
  let issueState: 'open' | 'closed' = issue.state === 'closed' ? 'closed' : 'open';

  // 前往原 issue 按钮挂到区块标题行右侧
  els.issueGoto.href = issue.htmlUrl;
  els.issueGoto.textContent = `${labels.viewIssue} ↗`;
  els.issueGoto.dataset.action = 'goto-issue';
  els.issueGoto.classList.remove('hidden');

  // 留言标题右侧：仓库属主（同平台登录）显示 开启/关闭 开关
  const toggle = el('button', 'btn px-2.5 py-1 text-xs');
  toggle.type = 'button';
  toggle.dataset.action = 'toggle-issue-state';
  const syncToggle = (): void => {
    toggle.textContent = issueState === 'closed' ? labels.issueReopen : labels.issueClose;
  };
  const headerRow = els.issueGoto.parentElement;
  if (viewer === user && token && headerRow) {
    headerRow.insertBefore(toggle, els.issueGoto);
    syncToggle();
    toggle.addEventListener('click', () => {
      void (async () => {
        toggle.disabled = true;
        const next: 'open' | 'closed' = issueState === 'closed' ? 'open' : 'closed';
        try {
          await adapter.updateIssueState(token, user, repo, issue.number, next, issue.title);
          issueState = next;
          syncToggle();
          renderCommentsArea();
        } catch (error) {
          // 失败时按钮短暂显示原因后复原
          toggle.textContent = error instanceof Error ? error.message.slice(0, 40) : labels.loadError;
          window.setTimeout(syncToggle, 2000);
        } finally {
          toggle.disabled = false;
        }
      })();
    });
  }

  // 互动数据（回复数 / 点赞数 / 点赞按钮）挂在标题下日期旁
  // 点赞 = 关联 issue 的 👍 表情（gitee/atomgit 无 release 交互，统一走 issue）
  const count = el('span', 'text-xs text-slate-400');
  count.dataset.role = 'comment-count';
  const likeChip = el('span', 'chip');
  likeChip.dataset.role = 'like-count';
  likeChip.textContent = '👍 …';
  const likeBtn = el('button', 'btn px-2.5 py-1 text-xs');
  likeBtn.type = 'button';
  likeBtn.dataset.action = 'like-issue';
  likeBtn.textContent = `👍 ${labels.like}`;
  const likeStatus = el('span', 'text-xs text-slate-400');
  likeStatus.dataset.role = 'like-status';
  els.engagement.append(count, likeChip, likeBtn, likeStatus);

  // 当前用户已点过赞的 reaction id（取消点赞用）
  let myReactionId: number | null = null;
  let likeCount = 0;
  const renderLikeCount = (): void => {
    likeChip.textContent = `👍 ${likeCount}`;
  };
  const refreshLikes = async (): Promise<void> => {
    let reactions: IssueReactionInfo[] = [];
    try {
      reactions = await adapter.listIssueReactions(user, repo, issue.number);
    } catch {
      /* 平台不支持 issue 表情时保持 0 */
    }
    likeCount = reactions.filter((r) => r.content === '+1').length;
    renderLikeCount();
    const mine = reactions.find((r) => r.user === viewer && r.content === '+1');
    myReactionId = mine?.id ?? null;
    likeBtn.textContent = `👍 ${mine ? labels.liked : labels.like}`;
  };
  void refreshLikes();

  likeBtn.addEventListener('click', () => {
    void (async () => {
      const token = getToken(platform);
      if (!token) {
        void openAuthDialog(buildAuthLabels(normalizeLocale(locale) as Locale));
        return;
      }
      likeBtn.disabled = true;
      likeStatus.textContent = '…';
      try {
        // 已点赞则取消，否则点赞；变更后乐观更新（平台 CDN 有读缓存，立即重列可能读到旧值）
        if (myReactionId !== null) {
          await adapter.deleteIssueReaction(token, user, repo, issue.number, myReactionId);
          myReactionId = null;
          likeCount = Math.max(0, likeCount - 1);
          likeBtn.textContent = `👍 ${labels.like}`;
          bumpRepoEngagementLike(platform, user, repo, issue.number, -1);
        } else {
          myReactionId = await adapter.createIssueReaction(token, user, repo, issue.number);
          likeCount += 1;
          likeBtn.textContent = `👍 ${labels.liked}`;
          bumpRepoEngagementLike(platform, user, repo, issue.number, 1);
        }
        renderLikeCount();
        likeStatus.textContent = '';
      } catch (error) {
        likeStatus.textContent = error instanceof Error ? error.message.slice(0, 60) : labels.loadError;
      } finally {
        likeBtn.disabled = false;
      }
    })();
  });

  // 留言主体：closed 时不加载回复、仅显示提示；open 时加载回复列表与评论框
  const renderCommentsArea = (): void => {
    els.issues.textContent = '';
    const box = el('div', 'card p-4');
    if (issueState === 'closed') {
      // 回复数用 issue 记录值（回复列表不加载）
      count.textContent = `💬 ${issue.comments}`;
      const p = el('p', 'text-sm text-slate-400', labels.commentsClosed);
      p.dataset.role = 'comments-closed';
      box.appendChild(p);
      els.issues.appendChild(box);
      return;
    }

    // 回复列表（API 加载）
    const list = el('div', 'flex flex-col gap-2');
    list.dataset.role = 'issue-comments';
    const loading = el('p', 'text-sm text-slate-400', '…');
    box.appendChild(list);
    box.appendChild(loading);

    /** 界面内当前展示的评论数（本地增删同步） */
    let shown = 0;
    const syncCount = (): void => {
      count.textContent = `💬 ${shown}`;
    };
    const emptyHint = (): void => {
      if (shown === 0) list.appendChild(el('p', 'text-sm text-slate-400', labels.noComments));
    };
    const commentActions = (mine: boolean): IssueCommentActions => ({
      user,
      repo,
      deleteLabel: labels.delete,
      deletable: !!token && mine,
      onDeleted: () => {
        shown = Math.max(0, shown - 1);
        syncCount();
        emptyHint();
      },
    });
    const loadComments = async (): Promise<IssueCommentInfo[]> => {
      let comments: IssueCommentInfo[] = [];
      try {
        comments = await adapter.listIssueComments(user, repo, issue.number);
      } catch {
        /* 评论加载失败时保留空列表 */
      }
      loading.remove();
      list.textContent = '';
      shown = comments.length;
      syncCount();
      if (comments.length === 0) {
        list.appendChild(el('p', 'text-sm text-slate-400', labels.noComments));
      } else {
        for (const comment of comments) {
          list.appendChild(
            await renderIssueComment(comment, locale, platform, labels, commentActions(comment.author === viewer)),
          );
        }
      }
      return comments;
    };
    void loadComments();

    // 评论输入：有该平台登录态时显示输入框 + 评论按钮；否则提示登录当前平台
    const footer = el('div', 'mt-3 flex flex-col items-start gap-2');
    footer.dataset.role = 'issue-comment-form';
    if (token) {
      const textarea = el('textarea', 'input min-h-20 w-full');
      textarea.placeholder = labels.commentPh;
      textarea.dataset.field = 'issue-comment';
      const status = el('p', 'hidden text-xs');
      status.dataset.role = 'comment-status';
      const submit = el('button', 'btn btn-primary', labels.commentSubmit);
      submit.type = 'button';
      submit.dataset.action = 'submit-comment';
      submit.addEventListener('click', () => {
        void (async () => {
          const body = textarea.value.trim();
          if (!body) return;
          submit.disabled = true;
          status.classList.add('hidden');
          try {
            const created = await adapter.createIssueComment(token, user, repo, issue.number, body);
            textarea.value = '';
            // 本地追加新评论（优先用接口返回的评论数据，含真实 id 与链接），无需整列刷新
            const placeholder = list.querySelector('p');
            if (shown === 0) placeholder?.remove();
            const mine: IssueCommentInfo =
              created ?? {
                id: -1,
                author: viewer,
                body,
                createdAt: new Date().toISOString(),
              };
            list.appendChild(await renderIssueComment(mine, locale, platform, labels, commentActions(true)));
            shown += 1;
            syncCount();
          } catch (error) {
            status.className = 'text-xs text-rose-600';
            status.textContent = error instanceof Error ? error.message.slice(0, 80) : labels.commentFailed;
            status.classList.remove('hidden');
          } finally {
            submit.disabled = false;
          }
        })();
      });
      footer.append(textarea, status, submit);
    } else {
      footer.appendChild(el('p', 'text-sm text-slate-400', labels.loginToComment));
    }
    box.appendChild(footer);
    els.issues.appendChild(box);
  };
  renderCommentsArea();
}

/**
 * 索引未收录时的兜底（如索引 PR 未合并、镜像仓拒写）：
 * 按当前线路源平台读取稿件正文（README formatter）与内容仓本地索引
 * （svp-archive.json，发布时写入），组装展示用条目。正文不存在时返回 null。
 */
async function findEntryFromRepo(
  user: string,
  repo: string,
  slug: string,
): Promise<{ entry: SubmissionEntry; content: SubmissionContent } | null> {
  const platforms = [...new Set((await getLineSources()).map((source) => source.platform))];
  for (const platform of platforms) {
    let content: SubmissionContent;
    try {
      content = await loadSubmissionContent(platform, user, repo, slug);
    } catch {
      continue; // 正文不存在（或不可读）则尝试下一平台
    }
    let archived: SubmissionEntry | null = null;
    try {
      const raw = await (await getAdapterAsync(platform)).readFile(user, repo, 'svp-archive.json');
      const archive = JSON.parse(raw) as { submissions?: SubmissionEntry[] };
      archived = (archive.submissions ?? []).find((e) => e.slug === slug) ?? null;
    } catch {
      /* 本地索引缺失时仅用 formatter 组装 */
    }
    const attrs = content.parsed.attrs;
    const type = (archived?.type ?? attrs.type ?? 'project') as SubmissionType;
    const submittedAt = archived?.submittedAt || attrs.submittedAt || '';
    const entry: SubmissionEntry = {
      ...(archived ?? {}),
      platform,
      owner: user,
      repo,
      slug,
      type,
      title: archived?.title || attrs.title || slug,
      submittedAt,
      publishedAt: archived?.publishedAt || attrs.publishedAt || submittedAt,
    };
    if (type === 'project') {
      const fromAttrs = (key: string): string[] | undefined => {
        const values = parseAttrList(attrs[key]);
        return values.length ? values : undefined;
      };
      entry.paramState = archived?.paramState ?? (attrs.paramState as SubmissionEntry['paramState'] | undefined);
      entry.songs = archived?.songs ?? fromAttrs('songs');
      entry.engines = archived?.engines ?? fromAttrs('engines');
      entry.voicebanks = archived?.voicebanks ?? fromAttrs('voicebanks');
      entry.languages = archived?.languages ?? fromAttrs('languages');
    }
    return { entry, content };
  }
  return null;
}

export async function initDetail(init: DetailInit): Promise<void> {
  const { slug, locale, labels, els } = init;
  let { user, repo } = init;

  // SPA 路由重进详情：收起上一次打开的试听弹层（播放器单例复用，弹层挂 body 不随路由卸载）
  if (playerPromise) void playerPromise.then((p) => p.hide()).catch(() => {});

  // 词包预热：与内容 API 请求并行加载，正文/评论渲染时通常已就绪
  warmupSensitive();

  let entry = await findEntry(user, repo, slug);
  let preloaded: SubmissionContent | null = null;
  /** 索引/线路兜底均失败时直接命中的镜像目标（跳过源仓库装载） */
  let entryFromMirror: MirrorTarget | null = null;
  if (!entry) {
    // 索引未收录：从当前线路的内容仓兜底（正文 + 本地索引 + formatter）
    const fallback = await findEntryFromRepo(user, repo, slug).catch(() => null);
    if (fallback) {
      entry = fallback.entry;
      preloaded = fallback.content;
    } else {
      // 镜像兜底：镜像仓的 svp-archive.json 构造条目，正文从镜像仓读取
      for (const target of await loadMirrorTargets(user, repo)) {
        try {
          const adapter = await getAdapterAsync(target.platform);
          const raw = await adapter.readFile(target.owner, target.repo, 'svp-archive.json');
          const archive = JSON.parse(raw) as { submissions?: SubmissionEntry[] };
          const archived = (archive.submissions ?? []).find(
            (e) => e.owner === user && e.repo === repo && e.slug === slug,
          );
          if (!archived) continue;
          preloaded = await loadSubmissionContent(target.platform, target.owner, target.repo, slug);
          entry = archived;
          entryFromMirror = target;
          break;
        } catch {
          /* 该镜像不可用，尝试下一个 */
        }
      }
    }
    if (!entry) {
      els.body.textContent = labels.loadError;
      return;
    }
  }

  els.title.textContent = entry.title;
  els.date.textContent = entry.submittedAt
    ? new Date(entry.submittedAt).toLocaleDateString(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    : '';

  let platform: Platform = entry.platform;

  // 投稿用户本人（同平台登录）：标题行显示编辑与删除入口
  if (loadSessionBy(platform)?.login === user) {
    const edit = document.createElement('a');
    edit.href = routeHref(`/edit/${user}/${repo}/${slug}`);
    edit.className = 'btn';
    edit.dataset.action = 'edit-submission';
    edit.textContent = labels.edit;
    els.actions.appendChild(edit);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn text-rose-600';
    del.dataset.action = 'delete-submission';
    del.textContent = labels.delete;
    del.addEventListener('click', () => {
      // 删除成功后跳转集合页（本页内容已不存在）
      void openDeleteSubmissionDialog(entry, locale, {
        onDone: () => {
          window.location.href = routeHref(`/view/${user}/${repo}`);
        },
      });
    });
    els.actions.appendChild(del);
  }

  /** 按指定平台/仓库装载全部数据（issue 优先读互动缓存）；内容失败即整体失败 */
  const loadAll = (
    p: Platform,
    u: string,
    r: string,
    reusePreloaded: boolean,
  ): Promise<[SubmissionContent, RepoInfo | null, ReleaseInfo[], IssueInfo[]]> => {
    const cachedEngagement = readRepoEngagement(p, u, r);
    const cachedIssue = cachedEngagement?.[slug];
    return Promise.all([
      reusePreloaded && preloaded
        ? Promise.resolve(preloaded)
        : loadSubmissionContent(p, u, r, slug).catch((error) => {
          if (isRateLimitError(error)) showApiLimitNotice(p);
          throw error;
        }),
      loadRepoInfo(p, u, r).catch(() => null),
      loadReleases(p, u, r).catch(() => []),
      cachedIssue
        ? Promise.resolve([
          {
            number: cachedIssue.number,
            title: slug,
            htmlUrl: `${platformRepoUrl(p, u, r)}/issues/${cachedIssue.number}`,
            comments: cachedIssue.comments,
            createdAt: '',
            state: 'open' as const,
            likes: cachedIssue.likes,
          },
        ])
        : loadIssues(p, u, r).catch(() => [] as IssueInfo[]),
    ]);
  };

  // 内容仓数据失败（任意原因）：按索引 mirrors 记录依次尝试镜像仓；
  // 镜像成功后线路切换为镜像平台，issue/release 按标题/标签匹配镜像仓数据
  // （索引记录的 id 属源仓库，不适用于镜像）
  let loaded: Awaited<ReturnType<typeof loadAll>> | null = null;
  if (entryFromMirror) {
    // 索引与线路兜底都已失败，条目直接来自镜像：跳过源仓库装载
    platform = entryFromMirror.platform;
    user = entryFromMirror.owner;
    repo = entryFromMirror.repo;
    init.user = user;
    init.repo = repo;
    setStoredLine(platform);
    loaded = await loadAll(platform, user, repo, true);
  } else {
    try {
      loaded = await loadAll(platform, user, repo, true);
    } catch (primaryError) {
      preloaded = null; // 源仓库的兜底内容不适用于镜像重试
      for (const target of await loadMirrorTargets(user, repo)) {
        try {
          loaded = await loadAll(target.platform, target.owner, target.repo, false);
          platform = target.platform;
          user = target.owner;
          repo = target.repo;
          init.user = user;
          init.repo = repo;
          // 线路切换为镜像平台（不重载：索引记录的平台仍是源，重载会被自动切线切回）
          setStoredLine(platform);
          break;
        } catch {
          /* 该镜像不可用，尝试下一个 */
        }
      }
      if (!loaded) {
        // 全部镜像失败：按原始错误处理（404 视为已删除）
        if (isSubmissionMissingError(primaryError)) {
          forgetSubmissionFromCache(entry);
          renderDeleted(entry, labels, els);
          return;
        }
        throw primaryError;
      }
    }
  }
  const [content, repoInfo, releases, issues] = loaded;

  // 封面（有则先于参数显示；相对文件名经 applyCover 解析为 raw 地址）
  const figure = document.createElement('figure');
  figure.dataset.role = 'detail-cover';
  figure.className = 'mt-2 hidden overflow-hidden rounded-xl';
  const coverHolder = document.createElement('div');
  coverHolder.className =
    'flex aspect-video w-full max-w-xl items-center justify-center rounded-xl bg-slate-100 text-4xl text-slate-300 dark:bg-slate-800 dark:text-slate-600';
  coverHolder.textContent = '♪';
  els.meta.before(figure);
  if (entry.cover) {
    figure.classList.remove('hidden');
    void applyCover(entry, figure, coverHolder).then(() => {
      const img = figure.querySelector('img');
      if (img) img.className = 'aspect-video w-full max-w-xl rounded-xl object-cover';
    });
  } else {
    figure.remove();
  }

  // 元数据列表（视频链接来自稿件 README 头部，逗号分隔）
  els.meta.textContent = '';
  const videos = parseAttrList(content.parsed.attrs.videos);
  const metaList = buildMetaList(entry, labels, videos);
  els.meta.appendChild(metaList);

  // 正文（不含文件头属性）；敏感超分时不渲染原文，显示灰色已屏蔽框
  if (await screenContent(content.parsed.body, 'body')) {
    renderBlockedBox(els.body, labels.contentBlocked, labels.contentBlockedHint);
  } else {
    const html = await marked.parse(content.parsed.body);
    els.body.innerHTML = DOMPurify.sanitize(html) as string;
  }

  const tags = parseAttrList(content.parsed.attrs.tags);
  renderTags(tags, els);
  // 媒体分流：工程文件中的明文图片/音频/视频不在文件列表显示，改在仓库媒体区展示
  // （压缩/加密文件无法直接展示，仍留在工程文件区）
  const coverName = entry.cover && !/^https?:/.test(entry.cover) ? entry.cover : null;
  const plainMedia = (file: ProjectFile): boolean =>
    !file.compressed && !file.encrypted && mediaKind(file.name) !== 'other';
  const filesOnly = content.parsed.files.filter((file) => !plainMedia(file));
  // 媒体区展示可显示/播放的媒体：排除封面（已在顶部展示）；明文媒体类工程文件
  // 物理上就在仓库目录里（content.media 含其条目），不再按工程文件名排除
  const displayable = content.media.filter(
    (item) => item.kind !== 'other' && item.name !== coverName,
  );
  if (displayable.length) {
    renderMedia(displayable, els, labels);
  } else {
    // 无可展示媒体时隐藏整个区块（含标题）
    document.querySelector('[data-role="media-section"]')?.setAttribute('hidden', '');
  }

  // 作者卡 + 许可证（稿件级优先，缺省仓库级）
  renderAuthor(entry, repoInfo, content, labels, els, platform, locale);

  renderFiles(init, platform, content.baseDir, filesOnly, els);

  const release = releases.find((r) => r.tag === slug) ?? null;
  await renderRelease(init, platform, release, labels, els);

  const issue = issues.find((i) => i.title === slug) ?? null;
  await renderIssueSection(init, platform, issue, labels, els);
}

function buildMetaList(
  entry: SubmissionEntry,
  labels: DetailLabels,
  videos: string[],
): HTMLUListElement {
  const list = document.createElement('ul');
  list.className = 'flex flex-col gap-1.5 text-sm';
  const row = (label: string, values: string[] | undefined): void => {
    if (!values?.length) return;
    const li = document.createElement('li');
    const strong = document.createElement('span');
    strong.className = 'mr-2 font-medium text-slate-500 dark:text-slate-400';
    strong.textContent = label;
    const span = document.createElement('span');
    span.textContent = values.join('、');
    li.append(strong, span);
    list.appendChild(li);
  };
  row(labels.tracks, entry.songs);
  row(labels.engines, entry.engines);
  row(labels.voicebanks, entry.voicebanks);
  row(labels.songLanguages, entry.languages);
  if (entry.paramState) {
    const label =
      entry.paramState === 'with-params'
        ? labels.paramsWith
        : entry.paramState === 'tuned'
          ? labels.paramsTuned
          : labels.paramsNone;
    row(' ', [label]);
  }
  if (videos.length > 0) {
    const li = document.createElement('li');
    const strong = document.createElement('span');
    strong.className = 'mr-2 font-medium text-slate-500 dark:text-slate-400';
    strong.textContent = labels.videos;
    li.appendChild(strong);
    videos.forEach((url, index) => {
      if (index > 0) li.appendChild(document.createTextNode('、'));
      li.appendChild(renderVideoLink(url));
    });
    list.appendChild(li);
  }
  return list;
}

/** 视频平台的轻量 icon（内联 SVG，避免外链与许可问题） */
const VIDEO_ICONS: Record<string, string> = {
  bilibili:
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M17.813 4.653h.854c2.51.017 4.545 2.086 4.543 4.596v5.176c0 2.51-2.034 4.545-4.545 4.545H5.335c-2.51 0-4.545-2.034-4.545-4.545V9.25c0-2.51 2.034-4.545 4.545-4.545h.804l-1.072-1.88a.86.86 0 0 1 .322-1.176.86.86 0 0 1 1.176.322l1.403 2.458h7.264l1.395-2.443a.86.86 0 0 1 1.176-.322.86.86 0 0 1 .322 1.176l-1.008 1.813zM7.425 7.613v3.974c0 .475.386.86.86.86s.86-.385.86-.86V7.613a.86.86 0 0 0-.86-.86.86.86 0 0 0-.86.86zm7.43 0v3.974c0 .475.386.86.86.86s.86-.385.86-.86V7.613a.86.86 0 0 0-.86-.86.86.86 0 0 0-.86.86z" fill-rule="evenodd"/></svg>',
  youtube:
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M23.5 6.19a3.02 3.02 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.51A3.02 3.02 0 0 0 .5 6.19C0 8.07 0 12 0 12s0 3.93.5 5.81a3.02 3.02 0 0 0 2.123 2.136c1.872.51 9.377.51 9.377.51s7.505 0 9.378-.51A3.02 3.02 0 0 0 23.5 17.8C24 15.93 24 12 24 12s0-3.93-.5-5.81zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"/></svg>',
  nicovideo:
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M7.38 4.01h9.24c1.9 0 2.79.2 3.52.64.74.44 1.07.92 1.36 1.85.28.92.28 1.84.28 3.74v3.52c0 1.9 0 2.82-.28 3.74-.29.93-.62 1.41-1.36 1.85-.73.44-1.62.64-3.52.64H7.38c-1.9 0-2.79-.2-3.52-.64-.74-.44-1.07-.92-1.36-1.85C2.22 16.58 2.2 15.66 2.2 13.76v-3.52c0-1.9.02-2.82.3-3.74.29-.93.62-1.41 1.36-1.85.73-.44 1.62-.64 3.52-.64zm1.36 10.36h1.92l1.76-2.65 1.76 2.65h1.94l-2.7-4.02 2.54-3.78h-1.9l-1.64 2.5-1.64-2.5H8.8l2.53 3.78-2.6 4.02z"/></svg>',
  generic:
    '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="currentColor" aria-hidden="true"><path d="M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zm6 4v8l7-4-7-4z" fill-rule="evenodd"/></svg>',
};

/** 平台识别（按域名） */
function videoIconKey(hostname: string): string {
  if (/(^|\.)bilibili\.com$|(^|\.)b23\.tv$/.test(hostname)) return 'bilibili';
  if (/(^|\.)youtube\.com$|(^|\.)youtu\.be$/.test(hostname)) return 'youtube';
  if (/(^|\.)nicovideo\.jp$|(^|\.)nico\.ms$/.test(hostname)) return 'nicovideo';
  return 'generic';
}

/** 视频链接显示名：平台 icon + 视频 ID（path 末段或 v=/sm 等查询参数） */
function renderVideoLink(url: string): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
  link.title = url;
  link.className = 'inline-flex items-center gap-1 text-emerald-600 hover:underline dark:text-emerald-400';

  let hostname = '';
  let videoId = '';
  try {
    const parsed = new URL(url);
    hostname = parsed.hostname;
    videoId = parsed.searchParams.get('v')
      ?? parsed.pathname.split('/').filter(Boolean).pop()
      ?? '';
  } catch {
    videoId = url;
  }
  const icon = document.createElement('span');
  icon.className = 'inline-flex text-base leading-none';
  icon.innerHTML = VIDEO_ICONS[videoIconKey(hostname)] ?? VIDEO_ICONS.generic!;
  const text = document.createElement('span');
  text.textContent = videoId || hostname;
  link.append(icon, text);
  return link;
}

/** 作者卡的仓库/收藏 badge 配色 */
const PLATFORM_BADGE_BG: Record<Platform, string> = {
  github: '#24292f',
  gitee: '#c71d23',
  atomgit: '#2b6fe0',
};

function renderAuthor(
  entry: SubmissionEntry,
  repoInfo: { stars: number; license?: string; htmlUrl?: string } | null,
  content: SubmissionContent,
  labels: DetailLabels,
  els: DetailElements,
  platform: Platform,
  locale: string,
): void {
  els.author.textContent = '';

  const avatar = document.createElement('div');
  avatar.className =
    'flex h-10 w-10 items-center justify-center rounded-full bg-emerald-100 text-lg font-bold text-emerald-600 dark:bg-emerald-900 dark:text-emerald-300';
  avatar.textContent = entry.owner.slice(0, 1).toUpperCase();
  // 尝试平台头像，失败保留首字母
  void getAdapterAsync(platform)
    .then((adapter) => adapter.getUser(entry.owner))
    .then((profile) => {
      if (!profile.avatarUrl) return;
      avatar.textContent = '';
      const img = document.createElement('img');
      img.className = 'h-full w-full rounded-full object-cover';
      setAvatar(img, profile.avatarUrl);
      avatar.appendChild(img);
    })
    .catch(() => {
      /* 保留首字母图标 */
    });

  const info = document.createElement('div');
  info.className = 'flex flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-sm';

  // 展示名：索引记录的作者名，缺省回退仓库用户名
  const displayName = entry.author?.trim() || entry.owner;
  const userLink = document.createElement('a');
  userLink.href = routeHref(`/user/${entry.owner}`);
  userLink.className = 'font-medium hover:text-emerald-600 dark:hover:text-emerald-400';
  userLink.textContent = displayName;
  if (displayName !== entry.owner) userLink.title = entry.owner;
  info.appendChild(userLink);

  // 用户名后的仓库 badge：仅显示仓库名，点击进入集合详情页（站内路由）
  const repoHome = repoInfo?.htmlUrl?.replace(/\.git$/, '') ?? platformRepoUrl(platform, entry.owner, entry.repo);
  const repoBadge = document.createElement('a');
  repoBadge.href = routeHref(`/view/${entry.owner}/${entry.repo}`);
  repoBadge.title = `${entry.owner}/${entry.repo}`;
  repoBadge.dataset.role = 'repo-badge';
  repoBadge.innerHTML = badgeSvg(entry.repo, '', PLATFORM_BADGE_BG[platform]);
  info.appendChild(repoBadge);

  // 收藏 badge：点击跳转仓库主页（Gitee/AtomGit 为平台官方 star badge 图标，其余为★|数量）
  const officialBadge = officialStarBadgeUrl(platform, entry.owner, entry.repo);
  if (officialBadge) {
    const link = document.createElement('a');
    link.href = repoHome;
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = `${labels.stars} · ${entry.owner}/${entry.repo}`;
    link.dataset.role = 'repo-stars';
    const img = document.createElement('img');
    img.src = officialBadge;
    img.alt = labels.stars;
    img.className = 'h-5 w-auto';
    // 加载失败（平台改版等）时直接隐藏，不留破图
    img.addEventListener('error', () => img.remove());
    link.appendChild(img);
    info.appendChild(link);
  } else if (repoInfo) {
    const starBadge = document.createElement('a');
    starBadge.href = repoHome;
    starBadge.target = '_blank';
    starBadge.rel = 'noopener';
    starBadge.dataset.role = 'repo-stars';
    starBadge.title = labels.stars;
    starBadge.innerHTML = badgeSvg('★', String(repoInfo.stars), '#059669');
    info.appendChild(starBadge);
  }

  // 许可证：优先级为 索引 license 字段 > README 属性 > LICENSE 文件内容识别（指纹哈希/首行）> 仓库级名称。
  // 识别为 SPDX 时显示摘要折叠卡（deed 风格摘要 + spdx.org/CC 当前语言外链）；
  // 自定义显示 LICENSE 全文折叠卡（内容命中指纹时升级为 SPDX 摘要卡）
  const licenseChip = (name: string): void => {
    const span = document.createElement('span');
    span.className =
      'rounded-full bg-slate-100 px-2.5 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300';
    span.dataset.role = 'license';
    span.textContent = `${labels.license}: ${name}`;
    info.appendChild(span);
  };
  /** SPDX 摘要折叠卡元素（deed 风格摘要 + spdx.org/CC 当前语言外链） */
  const spdxCardElement = (spdxId: string): HTMLDetailsElement => {
    const details = document.createElement('details');
    details.className = 'w-full';
    details.dataset.role = 'license';
    details.dataset.license = spdxId;
    const summary = el('summary', 'cursor-pointer select-none text-xs font-medium text-emerald-700 dark:text-emerald-300');
    summary.textContent = `${labels.license}: ${spdxId} ▾`;
    details.appendChild(summary);
    const box = el('div', 'mt-2 w-full rounded-lg bg-slate-100 p-3 text-xs leading-relaxed dark:bg-slate-800');
    const text = licenseSummary(spdxId, locale);
    if (text) box.appendChild(el('p', 'whitespace-pre-wrap', text));
    const links = licenseLinks(spdxId, locale);
    const linkRow = el('p', 'mt-2 flex flex-wrap gap-3');
    const spdxLink = el('a', 'text-emerald-600 hover:underline dark:text-emerald-400', 'spdx.org ↗');
    spdxLink.href = links.spdx;
    spdxLink.target = '_blank';
    spdxLink.rel = 'noopener';
    linkRow.appendChild(spdxLink);
    if (links.deed) {
      const deedLink = el('a', 'text-emerald-600 hover:underline dark:text-emerald-400', 'creativecommons.org ↗');
      deedLink.href = links.deed;
      deedLink.target = '_blank';
      deedLink.rel = 'noopener';
      linkRow.appendChild(deedLink);
    }
    box.appendChild(linkRow);
    details.appendChild(box);
    return details;
  };
  const spdxCard = (spdxId: string): void => {
    info.appendChild(spdxCardElement(spdxId));
  };
  /** 自定义全文折叠卡（内容命中指纹时升级为 SPDX 摘要卡） */
  const customCard = (displayName: string): void => {
    const details = document.createElement('details');
    details.className = 'w-full';
    details.dataset.role = 'license';
    const summary = el('summary', 'cursor-pointer select-none text-xs font-medium text-emerald-700 dark:text-emerald-300');
    summary.textContent = `${labels.license}: ${displayName} ▾`;
    details.appendChild(summary);
    const pre = el(
      'pre',
      'mt-2 max-h-72 w-full overflow-auto whitespace-pre-wrap rounded-lg bg-slate-100 p-3 text-xs leading-relaxed dark:bg-slate-800',
    );
    pre.textContent = '…';
    details.appendChild(pre);
    info.appendChild(details);
    // 首次展开时再拉取全文；命中指纹表则转为 SPDX 摘要展示
    let loaded = false;
    details.addEventListener('toggle', () => {
      if (!details.open || loaded) return;
      loaded = true;
      void getAdapterAsync(platform)
        .then((adapter) => adapter.readFile(entry.owner, entry.repo, `${content.baseDir}/LICENSE`))
        .then(async (text) => {
          const identified = text ? await identifyLicenseText(text) : null;
          if (identified) {
            // 命中指纹表：升级为 SPDX 摘要卡（保持展开状态）
            const upgraded = spdxCardElement(identified);
            upgraded.open = true;
            details.replaceWith(upgraded);
          } else {
            pre.textContent = text || labels.loadError;
          }
        })
        .catch(() => {
          pre.textContent = labels.loadError;
          loaded = false;
        });
    });
  };
  const matchSpdx = (value: string): string | null => {
    const option = LICENSE_OPTIONS.find((item) => item.value.toLowerCase() === value.toLowerCase());
    return option?.value ?? null;
  };
  // 1) 索引 license 字段直接使用（发布管线写入，权威来源）
  const indexLicense = entry.license?.trim() ?? '';
  const licenseAttr = content.parsed.attrs.license?.trim() ?? '';
  const licenseFile = content.media.find((item) => item.name === 'LICENSE');
  const source = indexLicense || licenseAttr;
  const spdxId = source ? matchSpdx(source) : null;
  if (spdxId) {
    spdxCard(spdxId);
  } else if (source && source !== 'custom') {
    // 非 SPDX 标识名称（未知值）：自定义卡并显示该名称
    customCard(source);
  } else if (source === 'custom' || licenseFile) {
    customCard(labels.licenseCustomName);
  } else if (repoInfo?.license) {
    licenseChip(repoInfo.license);
  }

  els.author.append(avatar, info);
}
