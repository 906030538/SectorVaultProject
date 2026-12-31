import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { CONTENT_REPO_PREFIX, EDITOR_LIMITS, LIST_CANDIDATES, SLUG_PATTERN, POSTS_DIR } from '@/config';
import { routeHref } from '@/lib/router';
import { getAdapterAsync } from '@/lib/adapters/lazy';
import { openAuthDialog } from '@/lib/auth-dialog';
import { buildAuthLabels, buildUserLabels } from '@/lib/labels';
import { getClientLocale } from '@/lib/i18n-client';
import { openCreateDialog } from '@/lib/views/user';
import { getToken, loadSession, loadSessionBy } from '@/lib/auth';
import { loadReleases, loadSubmissionContent, parseAttrList, type ProjectFile } from '@/lib/content';
import {
  defaultScheme,
  detectTextLike,
  detectVpr,
  formatBytes,
  isOversize,
  newEditorFileId,
  type EditorFile,
  type UploadScheme,
} from '@/lib/editor/files';
import {
  isCoverUrl,
  publishSubmission,
  updateSubmission,
  type EditContext,
  type OnStep,
  type PublishProgress,
  type StepId,
  type SubmissionDraft,
} from '@/lib/editor/pipeline';
import { findEntry } from '@/lib/index/loader';
import { getLineSources } from '@/lib/index/sources';
import { canonicalVideoUrl, fetchVideoInfo } from '@/lib/video-info';
import type { ParamStatus, Platform, ReleaseAsset, SubmissionEntry, SubmissionType } from '@/types';

export interface EditorLabels {
  repo: string;
  slug: string;
  typeLabel: string;
  titleLabel: string;
  author: string;
  email: string;
  titlePh: string;
  videos: string;
  add: string;
  remove: string;
  limitHint: string;
  /** 标题旁的「从视频获取」按钮、弹窗与结果提示 */
  videoFetch: string;
  videoDialogHint: string;
  videoDialogPh: string;
  videoDialogOk: string;
  cancel: string;
  videoFetching: string;
  videoFilledPrefix: string;
  videoNothingToFill: string;
  videoInvalid: string;
  videoNotFound: string;
  videoUnavailable: string;
  params: string;
  cover: string;
  coverChoose: string;
  coverReplace: string;
  coverRemove: string;
  /** 封面的「使用外链」按钮与弹窗 */
  coverExternal: string;
  coverExternalTitle: string;
  coverExternalHint: string;
  coverExternalPh: string;
  coverUrlInvalid: string;
  coverLoading: string;
  coverLoadFailed: string;
  body: string;
  write: string;
  preview: string;
  tagsLabel: string;
  tagsPh: string;
  files: string;
  filesHint: string;
  fileTooLarge: string;
  vprOptimize: string;
  vprOptimizeHint: string;
  vprOptimized: string;
  vprStripped: string;
  vprUnsupported: string;
  scheme: string;
  schemeRaw: string;
  schemeFormat: string;
  schemeZip: string;
  schemeEncrypt: string;
  attachments: string;
  attachmentChoose: string;
  attachmentsGithubHint: string;
  attachmentsGithubSummaryHint: string;
  summary: string;
  commentSection: string;
  submittedAt: string;
  /** 提示语里用的简短叫法 */
  submittedAtShort: string;
  publishedAt: string;
  existing: string;
  license: string;
  licenseNone: string;
  licenseCustom: string;
  licenseCustomPh: string;
  authRequired: string;
  platform: string;
  tokenPh: string;
  tokenSave: string;
  tokenBad: string;
  submit: string;
  save: string;
  publishing: string;
  stepIssue: string;
  stepFiles: string;
  stepReadme: string;
  stepRelease: string;
  stepAssets: string;
  stepIndex: string;
  stepCover: string;
  stepSkipped: string;
  retry: string;
  skipStep: string;
  redirectIn: string;
  goNow: string;
  cancelRedirect: string;
  doneNew: string;
  doneEdit: string;
  gotoCollection: string;
  gotoSubmission: string;
  errTitle: string;
  errSlug: string;
  errSlugPattern: string;
  errRepo: string;
  errPassword: string;
  errCoverType: string;
  errLoad: string;
  typeProject: string;
  typeArticle: string;
  paramsWith: string;
  paramsTuned: string;
  paramsNone: string;
  tracks: string;
  engines: string;
  voicebanks: string;
  songLanguages: string;
}

export interface EditorConfig {
  mode: 'new' | 'edit';
  user?: string;
  repo?: string;
  slug?: string;
  licenseOptions: { value: string; label: string }[];
}

type ListKind = 'videos' | 'tracks' | 'engines' | 'voicebanks' | 'songLanguages';
const LIST_KINDS: ListKind[] = ['videos', 'tracks', 'engines', 'voicebanks', 'songLanguages'];

type VideoStatusTone = 'pending' | 'ok' | 'error';

/** 读取视频信息时在界面上显示的提示文字 */
type VideoReport = (message: string, tone: VideoStatusTone) => void;

interface EditorState {
  user: string;
  repo: string;
  platform: Platform;
  slug: string;
  type: SubmissionType;
  title: string;
  /** git 提交作者名（默认登录用户） */
  author: string;
  /** git 提交作者邮箱 */
  email: string;
  params: ParamStatus;
  lists: Record<ListKind, string[]>;
  body: string;
  tags: string[];
  license: string;
  licenseText: string;
  summary: string;
  createIssue: boolean;
  submittedAt: string;
  publishedAt: string;
  cover: File | null;
  coverName: string;
  /** 外部图片地址作为封面（与 cover 文件二选一）；空串表示未设置 */
  coverUrl: string;
  coverRemoved: boolean;
  files: EditorFile[];
  attachments: File[];
  removedAssets: ReleaseAsset[];
}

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

function todaySlug(): string {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

function section(title: string): { box: HTMLElement; content: HTMLElement } {
  const box = el('section', 'card flex flex-col gap-3 p-5');
  box.appendChild(el('h2', 'text-sm font-semibold', title));
  const content = el('div', 'flex flex-col gap-2');
  box.appendChild(content);
  return { box, content };
}

function renderListInput(kind: ListKind, label: string, labels: EditorLabels, state: EditorState): HTMLElement {
  const box = el('div', 'flex flex-col gap-1');
  box.setAttribute('data-role', `list-${kind}`);
  box.appendChild(el('label', 'text-xs text-slate-500', label));
  const rows = el('div', 'flex flex-col gap-1');
  box.appendChild(rows);

  // 候选下拉（datalist）：不限制输入，仅提供建议
  const candidates = LIST_CANDIDATES[kind as keyof typeof LIST_CANDIDATES];
  if (candidates) {
    const datalist = el('datalist');
    datalist.id = `svp-candidates-${kind}`;
    for (const value of candidates) {
      const option = document.createElement('option');
      option.value = value;
      datalist.appendChild(option);
    }
    box.appendChild(datalist);
  }

  // 超限提示：仅在尝试添加超过上限时短暂显示
  const hint = el('p', 'hidden text-xs text-amber-600', labels.limitHint);
  let hintTimer = 0;
  const showLimitHint = (): void => {
    hint.classList.remove('hidden');
    window.clearTimeout(hintTimer);
    hintTimer = window.setTimeout(() => hint.classList.add('hidden'), 3000);
  };

  const sync = (): void => {
    const inputs = rows.querySelectorAll<HTMLInputElement>('input');
    state.lists[kind] = Array.from(inputs).map((input) => input.value);
  };

  // 添加按钮跟随最后一行，与删除按钮同排
  const addBtn = el('button', 'btn px-2.5', '+');
  addBtn.type = 'button';
  addBtn.title = labels.add;
  addBtn.setAttribute('aria-label', labels.add);
  addBtn.setAttribute('data-action', 'add');
  addBtn.addEventListener('click', () => {
    if (rows.children.length >= EDITOR_LIMITS.listValues) {
      showLimitHint();
      return;
    }
    addRow();
    const inputs = rows.querySelectorAll('input');
    inputs[inputs.length - 1]?.focus();
  });

  const addRow = (value = ''): void => {
    if (rows.children.length >= EDITOR_LIMITS.listValues) return;
    const row = el('div', 'flex gap-2');
    const input = el('input', 'input flex-1');
    if (candidates) input.setAttribute('list', `svp-candidates-${kind}`);
    input.value = value;
    input.addEventListener('input', sync);
    const removeBtn = el('button', 'btn px-2.5', '×');
    removeBtn.type = 'button';
    removeBtn.setAttribute('data-action', 'remove');
    removeBtn.addEventListener('click', () => {
      row.remove();
      if (rows.children.length === 0) addRow();
      sync();
    });
    row.append(input, removeBtn);
    rows.appendChild(row);
    row.appendChild(addBtn);
    sync();
  };

  for (const value of state.lists[kind]) addRow(value);
  if (rows.children.length === 0) addRow();
  box.appendChild(hint);
  return box;
}

function renderTagEditor(
  labels: EditorLabels,
  state: EditorState,
): { box: HTMLElement; refresh: () => void } {
  const box = el('div', 'flex flex-col gap-1');
  box.appendChild(el('label', 'text-xs text-slate-500', labels.tagsLabel));
  const chips = el('div', 'flex flex-wrap gap-2');
  chips.setAttribute('data-role', 'tag-chips');
  const input = el('input', 'input');
  input.placeholder = labels.tagsPh;
  input.setAttribute('data-field', 'tags');

  const render = (): void => {
    chips.textContent = '';
    for (const tag of state.tags) {
      const chip = el('span', 'chip flex items-center gap-1', `#${tag}`);
      const x = el('button', 'text-slate-400 hover:text-rose-500', '×');
      x.type = 'button';
      x.addEventListener('click', () => {
        state.tags = state.tags.filter((t) => t !== tag);
        render();
      });
      chip.appendChild(x);
      chips.appendChild(chip);
    }
  };

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const value = input.value.trim();
    if (!value || state.tags.includes(value) || state.tags.length >= EDITOR_LIMITS.tags) return;
    state.tags.push(value);
    input.value = '';
    render();
  });

  box.append(input, chips);
  return { box, refresh: render };
}

/** 可视化 Markdown 编辑器：工具栏 + 编写/预览双 tab */
function renderMarkdownEditor(labels: EditorLabels, state: EditorState): HTMLElement {
  const box = el('div', 'flex flex-col gap-1');
  box.appendChild(el('label', 'text-xs text-slate-500', labels.body));

  const toolbar = el('div', 'flex flex-wrap gap-1');
  const textarea = el('textarea', 'input min-h-48 font-mono text-sm');
  textarea.placeholder = 'Markdown';
  textarea.setAttribute('data-field', 'body');
  textarea.value = state.body;
  textarea.addEventListener('input', () => {
    state.body = textarea.value;
  });

  const preview = el('div', 'prose-svp hidden min-h-48 rounded-lg border border-slate-200 p-3 dark:border-slate-700');
  preview.setAttribute('data-role', 'preview');

  const writeTab = el('button', 'btn btn-primary', labels.write);
  const previewTab = el('button', 'btn', labels.preview);
  writeTab.type = 'button';
  previewTab.type = 'button';
  writeTab.setAttribute('data-action', 'write');
  previewTab.setAttribute('data-action', 'preview');

  const show = (mode: 'write' | 'preview'): void => {
    const writing = mode === 'write';
    textarea.classList.toggle('hidden', !writing);
    preview.classList.toggle('hidden', writing);
    writeTab.classList.toggle('btn-primary', writing);
    previewTab.classList.toggle('btn-primary', !writing);
    if (!writing) {
      const html = marked.parse(state.body);
      if (html instanceof Promise) {
        void html.then((text) => {
          preview.innerHTML = DOMPurify.sanitize(text) as string;
        });
      } else {
        preview.innerHTML = DOMPurify.sanitize(html) as string;
      }
    }
  };
  writeTab.addEventListener('click', () => show('write'));
  previewTab.addEventListener('click', () => show('preview'));

  const apply = (before: string, after = before, linePrefix?: string): void => {
    const start = textarea.selectionStart ?? 0;
    const end = textarea.selectionEnd ?? 0;
    const selected = textarea.value.slice(start, end) || 'text';
    let next: string;
    if (linePrefix) {
      const lines = textarea.value.split('\n');
      let pos = 0;
      for (let i = 0; i < lines.length; i += 1) {
        const lineEnd = pos + lines[i].length;
        if (start >= pos && start <= lineEnd) {
          lines[i] = `${linePrefix}${lines[i]}`;
          break;
        }
        pos = lineEnd + 1;
      }
      next = lines.join('\n');
    } else {
      next = textarea.value.slice(0, start) + before + selected + after + textarea.value.slice(end);
    }
    textarea.value = next;
    state.body = next;
    textarea.focus();
  };

  const tools: [string, () => void][] = [
    ['B', () => apply('**')],
    ['I', () => apply('*')],
    ['H', () => apply('', undefined, '## ')],
    ['🔗', () => apply('[', '](https://)')],
    ['•', () => apply('', undefined, '- ')],
    ['<>', () => apply('```\n', '\n```')],
    ['❝', () => apply('', undefined, '> ')],
  ];
  for (const [text, fn] of tools) {
    const btn = el('button', 'btn px-2', text);
    btn.type = 'button';
    btn.addEventListener('click', fn);
    toolbar.appendChild(btn);
  }

  box.append(toolbar, el('div', 'flex gap-2', undefined), writeTab, previewTab, textarea, preview);
  // 将 tab 按钮放进同一行
  const tabs = box.children[2] as HTMLElement;
  tabs.append(writeTab, previewTab);
  return box;
}

function schemeOptions(labels: EditorLabels): [UploadScheme, string][] {
  return [
    ['raw', labels.schemeRaw],
    ['format', labels.schemeFormat],
    ['zip', labels.schemeZip],
    ['encrypt', labels.schemeEncrypt],
  ];
}

function renderFileRows(
  labels: EditorLabels,
  state: EditorState,
  rows: HTMLElement,
): void {
  rows.textContent = '';
  for (const item of state.files) {
    const showOptimized = Boolean(item.vprOptimize && item.vprInfo?.supported && item.vprInfo.optimizedSize != null);
    const size = item.file ? formatBytes(showOptimized ? item.vprInfo!.optimizedSize! : item.file.size) : '';
    const row = el('div', 'flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-700');
    row.appendChild(el('span', 'font-medium', `${item.name}${size ? ` · ${size}` : ''}`));
    if (item.existing) row.appendChild(el('span', 'chip', labels.existing));
    if (item.file && isOversize(item.file)) {
      row.appendChild(el('span', 'text-xs text-amber-600', labels.fileTooLarge));
    }
    if (item.vprInfo && !item.vprInfo.supported) {
      row.appendChild(el('span', 'text-xs text-slate-400', labels.vprUnsupported));
    }
    if (item.vprInfo?.supported) {
      const wrap = el('div', 'flex basis-full flex-col gap-1 pl-1');
      const check = el('input');
      check.type = 'checkbox';
      check.checked = item.vprOptimize ?? false;
      check.setAttribute('data-role', 'vpr-optimize');
      check.addEventListener('change', () => {
        item.vprOptimize = check.checked;
        renderFileRows(labels, state, rows);
      });
      const toggle = el('label', 'flex cursor-pointer items-center gap-2 font-medium');
      toggle.appendChild(check);
      toggle.appendChild(el('span', undefined, labels.vprOptimize));
      wrap.appendChild(toggle);
      wrap.appendChild(el('span', 'text-xs text-slate-400', labels.vprOptimizeHint));
      const info = item.vprInfo;
      if (showOptimized && info) {
        const summary =
          info.mode === 'strip-audio'
            ? labels.vprStripped
                .replace('{m}', String(info.removedFiles ?? 0))
                .replace('{before}', formatBytes(info.originalSize))
                .replace('{after}', formatBytes(info.optimizedSize!))
            : labels.vprOptimized
                .replace('{n}', String(info.removedTracks ?? 0))
                .replace('{m}', String(info.removedFiles ?? 0))
                .replace('{before}', formatBytes(info.originalSize))
                .replace('{after}', formatBytes(info.optimizedSize!));
        wrap.appendChild(el('span', 'text-xs text-emerald-600 dark:text-emerald-400', summary));
      }
      row.appendChild(wrap);
    }

    const select = el('select', 'input w-32');
    select.setAttribute('data-role', 'select-scheme');
    if (item.existing) select.disabled = true;
    const effective: UploadScheme = item.existing
      ? item.existing.encrypted
        ? 'encrypt'
        : item.existing.compressed
          ? 'zip'
          : 'raw'
      : item.scheme;
    for (const [value, label] of schemeOptions(labels)) {
      const option = el('option', undefined, label);
      option.value = value;
      option.selected = value === effective;
      select.appendChild(option);
    }
    select.value = effective;
    select.addEventListener('change', () => {
      item.scheme = select.value as UploadScheme;
      passwordInput.classList.toggle('hidden', item.scheme !== 'encrypt');
    });

    const passwordInput = el('input', `input w-32${item.scheme === 'encrypt' ? '' : ' hidden'}`);
    passwordInput.type = 'password';
    passwordInput.placeholder = labels.schemeEncrypt;
    passwordInput.setAttribute('data-role', 'file-password');
    passwordInput.value = item.password;
    passwordInput.addEventListener('input', () => {
      item.password = passwordInput.value;
    });

    const removeBtn = el('button', 'btn', '×');
    removeBtn.type = 'button';
    removeBtn.setAttribute('data-action', 'remove-file');
    removeBtn.addEventListener('click', () => {
      state.files = state.files.filter((f) => f.id !== item.id);
      renderFileRows(labels, state, rows);
    });

    row.append(select, passwordInput, removeBtn);
    rows.appendChild(row);
  }
}

function renderFileControl(labels: EditorLabels, state: EditorState): HTMLElement {
  const { box, content } = section(labels.files);
  content.appendChild(el('p', 'text-xs text-slate-400', labels.filesHint));

  const rows = el('div', 'flex flex-col gap-2');
  rows.setAttribute('data-role', 'file-rows');

  const input = el('input');
  input.type = 'file';
  input.multiple = true;
  input.setAttribute('data-field', 'files');
  input.addEventListener('change', async () => {
    const picked = Array.from(input.files ?? []);
    for (const file of picked) {
      const textLike = await detectTextLike(file);
      const vprInfo = await detectVpr(file);
      state.files.push({
        id: newEditorFileId(),
        file,
        name: file.name,
        scheme: defaultScheme(textLike),
        password: '',
        textLike,
        vprOptimize: vprInfo.supported,
        vprInfo,
      });
    }
    input.value = '';
    renderFileRows(labels, state, rows);
  });

  renderFileRows(labels, state, rows);
  content.append(input, rows);
  return box;
}

/** 发布简介：默认单行，输入换行时自动增高；新建投稿时写入 release 正文 */
function renderSummaryControl(labels: EditorLabels, state: EditorState): HTMLElement {
  const box = el('div', 'flex flex-col gap-1');
  box.appendChild(el('label', 'text-xs text-slate-500', labels.summary));
  const input = el('textarea', 'input resize-none');
  input.rows = 1;
  input.setAttribute('data-field', 'summary');
  const resize = (): void => {
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight}px`;
  };
  input.addEventListener('input', () => {
    state.summary = input.value;
    resize();
  });
  box.appendChild(input);
  return box;
}

function renderAttachmentControl(
  labels: EditorLabels,
  state: EditorState,
  getOldAssets: () => ReleaseAsset[],
): { box: HTMLElement; refresh: () => void } {
  const { box, content } = section(labels.attachments);
  const rows = el('div', 'flex flex-col gap-2');
  rows.setAttribute('data-role', 'attachment-rows');

  const render = (): void => {
    rows.textContent = '';
    for (const asset of getOldAssets()) {
      if (state.removedAssets.some((a) => a.name === asset.name)) continue;
      const row = el('div', 'flex items-center gap-2 rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-700');
      // 平台未返回大小时（gitee）只显示文件名
      row.appendChild(el('span', 'flex-1', asset.size ? `${asset.name} · ${formatBytes(asset.size)}` : asset.name));
      const removeBtn = el('button', 'btn', '×');
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', () => {
        state.removedAssets.push(asset);
        render();
      });
      row.appendChild(removeBtn);
      rows.appendChild(row);
    }
    for (const file of state.attachments) {
      const row = el('div', 'flex items-center gap-2 rounded-lg border border-slate-200 p-2 text-sm dark:border-slate-700');
      row.appendChild(el('span', 'flex-1', `${file.name} · ${formatBytes(file.size)}`));
      const removeBtn = el('button', 'btn', '×');
      removeBtn.type = 'button';
      removeBtn.addEventListener('click', () => {
        state.attachments = state.attachments.filter((f) => f !== file);
        render();
      });
      row.appendChild(removeBtn);
      rows.appendChild(row);
    }
  };

  const input = el('input');
  input.type = 'file';
  input.multiple = true;
  input.setAttribute('data-field', 'attachments');
  input.addEventListener('change', () => {
    state.attachments.push(...Array.from(input.files ?? []));
    input.value = '';
    render();
  });

  render();
  content.append(el('label', 'text-xs text-slate-500', labels.attachmentChoose), input, rows);
  return { box, refresh: render };
}

/** 封面控件返回值：el 为整个区块，refresh 按当前状态刷新提示、预览与移除按钮 */
interface CoverControl {
  el: HTMLElement;
  refresh: () => void;
}

/**
 * 封面：上传图片文件，或用「使用外链」填写图片地址（两者只取其一）。
 * 外链封面不上传到仓库，列表与详情页直接从该地址加载；预览与显示都不发送本站地址
 * （no-referrer）：既不会触发外站的防盗链拦截，也不向图片服务器透露访问来源。
 */
function renderCoverControl(labels: EditorLabels, state: EditorState, editable: boolean): CoverControl {
  const { box, content } = section(labels.cover);
  const info = el('p', 'break-all text-sm text-slate-500');
  info.setAttribute('data-role', 'cover-info');

  const input = el('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.setAttribute('data-field', 'cover');

  // 已选封面预览（本地文件用 object URL，外链直接用图片地址；更换或移除时回收 object URL）。
  // self-start 抵消父级 flex 列的 stretch 拉伸，保持原图比例：高最多 192px、宽最多容器宽
  const preview = el('img', 'mt-2 h-auto max-h-48 w-auto max-w-full self-start rounded-lg border border-slate-200 dark:border-slate-700');
  preview.alt = '';
  // 外链封面的预览同样不发送本站地址
  preview.setAttribute('referrerpolicy', 'no-referrer');
  preview.setAttribute('data-role', 'cover-preview');
  preview.hidden = true;
  let previewUrl = '';
  const showPreview = (src: string): void => {
    if (src) {
      preview.src = src;
      preview.hidden = false;
    } else {
      preview.removeAttribute('src');
      preview.hidden = true;
    }
  };
  const showFilePreview = (file: File | null): void => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = file ? URL.createObjectURL(file) : '';
    showPreview(previewUrl);
  };
  const showLinkPreview = (url: string): void => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    showPreview(url);
  };

  const removeBtn = el('button', 'btn hidden', labels.coverRemove);
  removeBtn.type = 'button';
  removeBtn.setAttribute('data-action', 'remove-cover');
  removeBtn.addEventListener('click', () => {
    state.cover = null;
    state.coverName = '';
    state.coverUrl = '';
    state.coverRemoved = editable;
    input.value = '';
    showFilePreview(null);
    refresh();
    // 通知表单：草稿自动保存监听的是表单内的输入事件
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  const refresh = (): void => {
    if (state.cover) showFilePreview(state.cover);
    else if (state.coverUrl) showLinkPreview(state.coverUrl);
    else showFilePreview(null);
    info.textContent = state.coverName || state.coverUrl || labels.coverChoose;
    // 只要设了封面（文件或外链）就可以移除，新建与编辑两种模式一致
    removeBtn.classList.toggle('hidden', !(state.coverName || state.coverUrl));
  };

  input.addEventListener('change', () => {
    const file = input.files?.[0];
    if (!file) return;
    state.cover = file;
    state.coverName = file.name;
    // 选了文件就不再保留外链封面
    state.coverUrl = '';
    state.coverRemoved = false;
    refresh();
  });

  // 「使用外链」：弹窗里填写图片地址，确认后显示预览
  const linkBtn = el('button', 'btn', labels.coverExternal);
  linkBtn.type = 'button';
  linkBtn.setAttribute('data-action', 'cover-external');
  linkBtn.addEventListener('click', () => {
    openCoverLinkDialog(labels, (url) => {
      // 设了外链封面就不再保留已选的文件
      state.cover = null;
      state.coverName = '';
      input.value = '';
      state.coverUrl = url;
      state.coverRemoved = false;
      refresh();
      // 通知表单：草稿自动保存监听的是表单内的输入事件
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  });

  const row = el('div', 'flex flex-wrap items-center gap-2');
  row.append(input, linkBtn);
  refresh();
  content.append(info, row, removeBtn, preview);
  return { el: box, refresh };
}

/**
 * 「使用外链」的图片地址输入框：确认前先试着加载图片，加载成功才交给 onConfirm 并关闭，
 * 失败时在框内提示。回车确认，Esc 关闭。
 */
function openCoverLinkDialog(labels: EditorLabels, onConfirm: (url: string) => void): void {
  const overlay = el('div', 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4');
  overlay.dataset.role = 'cover-dialog';
  const card = el('div', 'card w-full max-w-lg p-6');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'svp-cover-dialog-title');
  const heading = el('h2', 'text-lg font-semibold', labels.coverExternalTitle);
  heading.id = 'svp-cover-dialog-title';
  const hint = el('p', 'mt-1 text-sm text-slate-500 dark:text-slate-400', labels.coverExternalHint);
  const input = el('input', 'input mt-3 w-full');
  input.placeholder = labels.coverExternalPh;
  input.setAttribute('data-field', 'cover-url');
  input.setAttribute('aria-label', labels.coverExternalTitle);
  const status = el('p', 'hidden mt-2 text-xs');
  status.setAttribute('role', 'status');
  status.dataset.role = 'cover-dialog-status';
  const report = (message: string, tone: 'pending' | 'error'): void => {
    status.textContent = message;
    status.className = `mt-2 text-xs ${tone === 'error' ? 'text-rose-600' : 'text-slate-500'}`;
  };
  const buttons = el('div', 'mt-4 flex justify-end gap-2');
  const cancel = el('button', 'btn', labels.cancel);
  cancel.type = 'button';
  cancel.dataset.action = 'cover-dialog-cancel';
  const ok = el('button', 'btn btn-primary', labels.coverExternal);
  ok.type = 'button';
  ok.dataset.action = 'cover-dialog-ok';

  let busy = false;
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || busy) return;
    event.preventDefault();
    close();
  };
  const close = (): void => {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
  };
  const submit = (): void => {
    if (busy) return;
    const value = input.value.trim();
    if (!/^https?:\/\//i.test(value)) {
      report(labels.coverUrlInvalid, 'error');
      input.focus();
      return;
    }
    // 站点以 https 提供，http 图片会被浏览器当作不安全内容拦截：统一按 https 加载
    const url = value.replace(/^http:\/\//i, 'https://');
    busy = true;
    ok.disabled = true;
    report(labels.coverLoading, 'pending');
    const image = new Image();
    image.referrerPolicy = 'no-referrer';
    let timer = 0;
    const finish = (loaded: boolean): void => {
      window.clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      busy = false;
      ok.disabled = false;
      if (!loaded) {
        report(labels.coverLoadFailed, 'error');
        return;
      }
      onConfirm(url);
      close();
    };
    timer = window.setTimeout(() => finish(false), 15000);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  };

  cancel.addEventListener('click', close);
  ok.addEventListener('click', submit);
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    submit();
  });
  buttons.append(cancel, ok);
  card.append(heading, hint, input, status, buttons);
  overlay.appendChild(card);
  document.addEventListener('keydown', onKeydown);
  document.body.appendChild(overlay);
  input.focus();
}

const STEP_LABEL_KEYS: Record<StepId, keyof EditorLabels> = {
  issue: 'stepIssue',
  files: 'stepFiles',
  readme: 'stepReadme',
  release: 'stepRelease',
  assets: 'stepAssets',
  index: 'stepIndex',
  cover: 'stepCover',
};

function renderProgress(labels: EditorLabels, steps: StepId[]): HTMLElement {
  const box = el('div', 'card flex flex-col gap-2 p-5');
  box.setAttribute('data-role', 'progress');
  for (const id of steps) {
    const row = el('div', 'flex items-center gap-2 text-sm');
    row.setAttribute('data-step', id);
    row.setAttribute('data-state', 'pending');
    const dot = el('span', 'inline-block h-2 w-2 rounded-full bg-slate-300');
    dot.setAttribute('data-role', 'step-dot');
    row.append(dot, el('span', undefined, labels[STEP_LABEL_KEYS[id]]), el('span', 'text-xs text-slate-400'));
    box.appendChild(row);
  }
  return box;
}

const DOT_COLOR: Record<string, string> = {
  pending: 'bg-slate-300',
  running: 'bg-emerald-500 animate-pulse',
  done: 'bg-indigo-500',
  warning: 'bg-amber-500',
  error: 'bg-rose-500',
};

function makeOnStep(progress: HTMLElement, labels: EditorLabels): { onStep: OnStep; fail: (message: string) => void } {
  const update = (id: StepId, stateName: string, detail?: string): void => {
    const row = progress.querySelector<HTMLElement>(`[data-step="${id}"]`);
    if (!row) return;
    row.setAttribute('data-state', stateName);
    const dot = row.querySelector<HTMLElement>('[data-role="step-dot"]');
    if (dot) dot.className = `inline-block h-2 w-2 rounded-full ${DOT_COLOR[stateName] ?? DOT_COLOR.pending}`;
    const detailEl = row.children[2];
    if (detailEl) {
      // done 且 detail 为链接（如索引 PR 地址）时渲染为可点击链接
      if (stateName === 'done' && detail && /^https?:\/\//.test(detail)) {
        detailEl.textContent = '';
        const link = el('a', 'ml-1 break-all text-emerald-600 hover:underline dark:text-emerald-400', detail);
        link.href = detail;
        link.target = '_blank';
        link.rel = 'noopener';
        detailEl.appendChild(link);
      } else {
        detailEl.textContent =
          stateName === 'warning' ? `${labels.stepSkipped}${detail ? `：${detail}` : ''}` : detail ?? '';
      }
    }
  };
  const onStep: OnStep = (id, stateName, detail) => update(id, stateName, detail);
  const fail = (message: string): void => {
    const running = progress.querySelector<HTMLElement>('[data-state="running"]');
    if (running) update(running.getAttribute('data-step') as StepId, 'error', message);
  };
  return { onStep, fail };
}

/** 新投稿草稿与发布断点的 localStorage 键 */
const DRAFT_KEY = 'svp-draft-new';
const PROGRESS_KEY = 'svp-publish-progress';

/** 草稿快照：可序列化的表单状态（文件与附件不可序列化，不保存） */
interface DraftSnapshot {
  platform: Platform;
  user: string;
  repo: string;
  slug: string;
  type: SubmissionType;
  title: string;
  author: string;
  email: string;
  params: ParamStatus;
  lists: Record<ListKind, string[]>;
  body: string;
  tags: string[];
  license: string;
  licenseText: string;
  summary: string;
  createIssue: boolean;
  submittedAt: string;
  publishedAt: string;
  /** 外链封面地址（本地文件无法写进草稿，不保存） */
  coverUrl: string;
}

function readDraft(): DraftSnapshot | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as Partial<DraftSnapshot>;
    return {
      platform: d.platform ?? 'github',
      user: d.user ?? '',
      repo: d.repo ?? '',
      slug: d.slug ?? '',
      type: d.type === 'article' ? 'article' : 'project',
      title: d.title ?? '',
      author: d.author ?? '',
      email: d.email ?? '',
      params: d.params ?? 'with-params',
      lists: {
        videos: d.lists?.videos ?? [],
        tracks: d.lists?.tracks ?? [],
        engines: d.lists?.engines ?? [],
        voicebanks: d.lists?.voicebanks ?? [],
        songLanguages: d.lists?.songLanguages ?? [],
      },
      body: d.body ?? '',
      tags: d.tags ?? [],
      license: d.license ?? '',
      licenseText: d.licenseText ?? '',
      summary: d.summary ?? '',
      createIssue: d.createIssue !== false,
      submittedAt: d.submittedAt ?? '',
      publishedAt: d.publishedAt ?? '',
      coverUrl: typeof d.coverUrl === 'string' && isCoverUrl(d.coverUrl) ? d.coverUrl : '',
    };
  } catch {
    return null;
  }
}

/**
 * 「从视频获取」的链接输入框：填写视频链接并读取信息。读取成功（onSubmit 返回 true）后关闭；
 * 失败时在框内显示原因，修改后可以重试。回车提交，Esc 关闭。
 */
function openVideoLinkDialog(labels: EditorLabels, onSubmit: (link: string, report: VideoReport) => Promise<boolean>): void {
  const overlay = el('div', 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4');
  overlay.dataset.role = 'video-dialog';
  const card = el('div', 'card w-full max-w-lg p-6');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.setAttribute('aria-labelledby', 'svp-video-dialog-title');
  const heading = el('h2', 'text-lg font-semibold', labels.videoFetch);
  heading.id = 'svp-video-dialog-title';
  const hint = el('p', 'mt-1 text-sm text-slate-500 dark:text-slate-400', labels.videoDialogHint);
  // 链接框用普通文本类型：允许只填 BV 号 / AV 号，不看做网址格式
  const input = el('input', 'input mt-3 w-full');
  input.placeholder = labels.videoDialogPh;
  input.setAttribute('data-field', 'video-link');
  input.setAttribute('aria-label', labels.videos);
  const status = el('p', 'hidden mt-2 text-xs');
  status.setAttribute('role', 'status');
  status.dataset.role = 'video-dialog-status';
  const report: VideoReport = (message, tone) => {
    status.textContent = message;
    status.className = `mt-2 text-xs ${tone === 'error' ? 'text-rose-600' : tone === 'pending' ? 'text-slate-500' : 'text-emerald-600'}`;
  };
  const buttons = el('div', 'mt-4 flex justify-end gap-2');
  const cancel = el('button', 'btn', labels.cancel);
  cancel.type = 'button';
  cancel.dataset.action = 'video-dialog-cancel';
  const ok = el('button', 'btn btn-primary', labels.videoDialogOk);
  ok.type = 'button';
  ok.dataset.action = 'video-dialog-ok';

  let busy = false;
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape' || busy) return;
    event.preventDefault();
    close();
  };
  const close = (): void => {
    document.removeEventListener('keydown', onKeydown);
    overlay.remove();
  };
  const submit = async (): Promise<void> => {
    if (busy) return;
    const link = input.value.trim();
    if (!link) {
      report(labels.videoInvalid, 'error');
      input.focus();
      return;
    }
    busy = true;
    ok.disabled = true;
    report(labels.videoFetching, 'pending');
    try {
      if (await onSubmit(link, report)) close();
    } catch {
      report(labels.videoUnavailable, 'error');
    } finally {
      busy = false;
      ok.disabled = false;
    }
  };

  cancel.addEventListener('click', close);
  ok.addEventListener('click', () => void submit());
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void submit();
  });
  buttons.append(cancel, ok);
  card.append(heading, hint, input, status, buttons);
  overlay.appendChild(card);
  document.addEventListener('keydown', onKeydown);
  document.body.appendChild(overlay);
  input.focus();
}

/** 发布成功提示框：5 秒倒计时后跳转详情页，可取消（取消后展示完成链接面板） */
function showSuccessDialog(labels: EditorLabels, href: string, onCancel: () => void): void {
  const overlay = el('div', 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4');
  overlay.dataset.role = 'success-dialog';
  const card = el('div', 'card w-full max-w-sm p-6');
  card.appendChild(el('h2', 'text-lg font-semibold', labels.doneNew));
  const hint = el('p', 'mt-1 text-sm text-slate-500 dark:text-slate-400');
  card.appendChild(hint);
  const buttons = el('div', 'mt-4 flex justify-end gap-2');
  const cancel = el('button', 'btn', labels.cancelRedirect);
  cancel.type = 'button';
  cancel.dataset.action = 'cancel-redirect';
  const goNow = el('a', 'btn btn-primary', labels.goNow);
  goNow.href = href;
  goNow.dataset.action = 'goto-submission';
  buttons.append(cancel, goNow);
  card.appendChild(buttons);
  overlay.appendChild(card);

  let seconds = 5;
  let timer = 0;
  const tick = (): void => {
    hint.textContent = `${seconds} ${labels.redirectIn}`;
  };
  const stop = (): void => {
    window.clearInterval(timer);
    overlay.remove();
    onCancel();
  };
  cancel.addEventListener('click', stop);
  tick();
  timer = window.setInterval(() => {
    seconds -= 1;
    if (seconds <= 0) {
      window.clearInterval(timer);
      window.location.href = href;
      return;
    }
    tick();
  }, 1000);
  document.body.appendChild(overlay);
}

function renderDone(root: HTMLElement, labels: EditorLabels, config: EditorConfig, mode: 'new' | 'edit'): void {
  const panel = el('div', 'card flex flex-col gap-3 p-6');
  panel.setAttribute('data-role', 'done');
  panel.appendChild(el('h2', 'text-lg font-semibold', mode === 'new' ? labels.doneNew : labels.doneEdit));
  const links = el('div', 'flex gap-2');
  const collection = el('a', 'btn', labels.gotoCollection);
  collection.href = routeHref(`/view/${config.user}/${config.repo}`);
  collection.setAttribute('data-action', 'goto-collection');
  const submission = el('a', 'btn btn-primary', labels.gotoSubmission);
  submission.href = routeHref(`/view/${config.user}/${config.repo}/${config.slug}`);
  submission.setAttribute('data-action', 'goto-submission');
  links.append(collection, submission);
  panel.appendChild(links);
  const progress = root.querySelector('[data-role="progress"]');
  root.textContent = '';
  if (progress) root.appendChild(progress);
  root.appendChild(panel);
}

/** ISO 时间 → datetime-local 输入值（本地时区，分钟精度） */
function toLocalInputValue(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** datetime-local 输入值 → ISO 时间；空值返回 undefined */
function inputValueToIso(value: string): string | undefined {
  return value ? new Date(value).toISOString() : undefined;
}

function buildDraft(state: EditorState): SubmissionDraft {
  return {
    platform: state.platform,
    user: state.user,
    repo: state.repo,
    slug: state.slug,
    type: state.type,
    title: state.title,
    author: state.author || undefined,
    // 邮箱留空时缺省取当前平台登录用户的邮箱（而非留空）
    email: state.email.trim() || loadSessionBy(state.platform)?.email || undefined,
    params: state.params,
    videos: state.lists.videos.filter(Boolean),
    tracks: state.lists.tracks.filter(Boolean),
    engines: state.lists.engines.filter(Boolean),
    voicebanks: state.lists.voicebanks.filter(Boolean),
    songLanguages: state.lists.songLanguages.filter(Boolean),
    body: state.body,
    tags: state.tags,
    license: state.license === 'custom' ? '' : state.license,
    licenseText: state.license === 'custom' ? state.licenseText || undefined : undefined,
    summary: state.summary,
    createIssue: state.createIssue,
    submittedAt: inputValueToIso(state.submittedAt),
    publishedAt: inputValueToIso(state.publishedAt),
    cover: state.cover,
    coverUrl: state.coverUrl || undefined,
    files: state.files,
    attachments: state.attachments,
  };
}

function validate(state: EditorState, labels: EditorLabels, mode: 'new' | 'edit'): string[] {
  const errors: string[] = [];
  if (!state.title.trim()) errors.push(labels.errTitle);
  if (mode === 'new') {
    if (!state.repo) errors.push(labels.errRepo);
    if (!state.slug) errors.push(labels.errSlug);
    // 与索引仓 schema 的 slug pattern 一致（回退生成的 日期-标题 也一并在发布时校验）
    else if (!SLUG_PATTERN.test(state.slug)) errors.push(labels.errSlugPattern);
  }
  if (state.cover && !state.cover.type.startsWith('image/')) errors.push(labels.errCoverType);
  if (state.coverUrl && !isCoverUrl(state.coverUrl)) errors.push(labels.coverUrlInvalid);
  for (const file of state.files) {
    if (!file.existing && file.scheme === 'encrypt' && !file.password) errors.push(labels.errPassword);
  }
  return errors;
}

export async function initEditor(
  config: EditorConfig,
  labels: EditorLabels,
  root: HTMLElement,
): Promise<void> {
  root.textContent = '';
  const isEdit = config.mode === 'edit';
  // 当前线路的平台集合：新建模式的仓库下拉只看这些平台（线路切换后随线路走）
  const linePlatforms = [...new Set((await getLineSources()).map((source) => source.platform))];
  // 未登录不再拦截表单：直接展示投稿界面，同时弹出与导航栏登录按钮相同的授权对话框
  if (!isEdit && !linePlatforms.some((platform) => getToken(platform))) {
    void openAuthDialog(
      buildAuthLabels(getClientLocale()),
      (linePlatforms[0] as 'github' | 'gitee' | 'atomgit') ?? undefined,
    );
  }

  const form = el('form', 'flex max-w-3xl flex-col gap-5');
  form.addEventListener('submit', (event) => event.preventDefault());
  root.appendChild(form);

  // ---- 状态初始化 ----
  // 作者输入默认留空（占位提示登录用户；发布时 git 提交作者名缺省回退仓库属主）
  const defaultAuthor = loadSession()?.name ?? loadSession()?.login ?? '';
  // 平台切换时需要同步的提示元素回调（发布简介后的 GitHub 附件指引等）
  const summaryHintSyncs: Array<() => void> = [];
  // 平台切换时需要同步的默认值回调（邮箱缺省取当前平台登录用户邮箱）
  const defaultEmailSyncs: Array<() => void> = [];

  const state: EditorState = {
    user: config.user ?? '',
    repo: config.repo ?? '',
    platform: 'github',
    slug: config.slug ?? todaySlug(),
    type: 'project',
    title: '',
    author: '',
    email: '',
    params: 'with-params',
    lists: { videos: [], tracks: [], engines: [], voicebanks: [], songLanguages: [] },
    body: '',
    tags: [],
    license: '',
    licenseText: '',
    summary: '',
    createIssue: true,
    submittedAt: '',
    publishedAt: '',
    cover: null,
    coverName: '',
    coverUrl: '',
    coverRemoved: false,
    files: [],
    attachments: [],
    removedAssets: [],
  };

  // 草稿恢复时期望选中的仓库（fillRepoOptions 加载后应用；须在其定义前初始化避免 TDZ）
  let pendingRepoChoice = '';

  let oldFiles: ProjectFile[] = [];
  let oldAssets: ReleaseAsset[] = [];
  let oldSummary = '';
  let issueAttr = '';
  let releaseId: number | null = null;
  let entryForCtx: SubmissionEntry | null = null;
  let oldCoverAttr: string | undefined;

  // ---- 投稿时间（新建可选：留空取发布点击时刻；编辑时隐藏不可变） ----
  const submittedAtBox = el('div', 'flex flex-col gap-1');
  submittedAtBox.appendChild(el('label', 'text-xs text-slate-500', labels.submittedAt));
  const submittedAtInput = el('input', 'input w-52');
  submittedAtInput.type = 'datetime-local';
  submittedAtInput.setAttribute('data-field', 'submittedAt');
  if (isEdit) submittedAtBox.hidden = true;
  submittedAtInput.addEventListener('input', () => {
    state.submittedAt = submittedAtInput.value;
    if (!isEdit) slugInput.placeholder = slugFallback();
  });
  submittedAtBox.appendChild(submittedAtInput);

  // ---- slug 回退值：投稿时间的日期 + 标题（未填投稿时间则今天）；用户输入后以输入为准 ----
  const dateSlug = todaySlug();
  const submittedSlug = (): string => {
    const value = submittedAtInput.value;
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
      return `${value.slice(2, 4)}${value.slice(5, 7)}${value.slice(8, 10)}`;
    }
    return dateSlug;
  };
  const slugFallback = (): string => {
    const title = state.title.trim();
    return title ? `${submittedSlug()}-${title}` : submittedSlug();
  };
  const resolveSlug = (): string => {
    if (isEdit) return state.slug;
    return slugInput.value.trim() || slugFallback();
  };

  // ---- 仓库 / 投稿时间 / slug / 类型（同一行） ----
  const row1 = el('div', 'flex flex-wrap items-end gap-3');
  const repoBox = el('div', 'flex flex-col gap-1');
  repoBox.appendChild(el('label', 'text-xs text-slate-500', labels.repo));
  const repoSelect = el('select', 'input w-56');
  repoSelect.setAttribute('data-field', 'repo');
  if (isEdit) repoSelect.disabled = true;
  repoBox.appendChild(repoSelect);

  const slugBox = el('div', 'flex flex-col gap-1');
  slugBox.appendChild(el('label', 'text-xs text-slate-500', labels.slug));
  const slugInput = el('input', 'input w-44');
  slugInput.setAttribute('data-field', 'slug');
  if (isEdit) {
    slugInput.value = state.slug;
    slugInput.readOnly = true;
  } else {
    slugInput.value = '';
  }
  slugInput.addEventListener('input', () => {
    state.slug = slugInput.value.trim();
    // 实时模式校验：非空且不符时标红并提示（空值沿用回退，发布时统一校验）
    const invalid = state.slug !== '' && !SLUG_PATTERN.test(state.slug);
    slugInput.classList.toggle('border-rose-500', invalid);
    slugHint.classList.toggle('hidden', !invalid);
  });
  slugBox.appendChild(slugInput);
  const slugHint = el('p', 'hidden text-xs text-rose-600', labels.errSlugPattern);
  slugHint.dataset.role = 'slug-hint';
  slugBox.appendChild(slugHint);
  if (!isEdit) slugInput.placeholder = slugFallback();
  form.appendChild(row1);

  interface RepoOption {
    user: string;
    repo: string;
    platform: Platform;
  }
  const repoOptions: RepoOption[] = [];

  const applyRepoSelection = (): void => {
    const match = repoOptions.find((o) => `${o.user}/${o.repo}` === repoSelect.value);
    if (match) {
      state.user = match.user;
      state.repo = match.repo;
      state.platform = match.platform;
      config.user = match.user;
      config.repo = match.repo;
      syncAttachmentVisibility();
      for (const sync of summaryHintSyncs) sync();
      for (const sync of defaultEmailSyncs) sync();
    }
  };
  repoSelect.addEventListener('change', applyRepoSelection);

  const fillRepoOptions = async (): Promise<void> => {
    if (isEdit) {
      const option = el('option', undefined, `${config.user}/${config.repo}`);
      option.value = `${config.user}/${config.repo}`;
      option.selected = true;
      repoSelect.appendChild(option);
      repoSelect.value = option.value;
      repoSelect.disabled = true;
      return;
    }
    // 合并当前线路平台已登录账号的仓库（会话按平台分别读取，缺失时实时校验令牌获取）
    for (const platform of linePlatforms) {
      const token = getToken(platform);
      if (!token) continue;
      let login = loadSessionBy(platform)?.login;
      if (!login) {
        try {
          login = (await (await getAdapterAsync(platform)).getViewer(token)).login;
        } catch {
          continue; // 令牌失效的平台跳过
        }
      }
      const repos = await (await getAdapterAsync(platform)).listRepos(login, CONTENT_REPO_PREFIX);
      for (const repo of repos) {
        repoOptions.push({ user: login, repo: repo.name, platform });
      }
    }
    for (const option of repoOptions) {
      const node = el('option', undefined, `${option.user}/${option.repo}`);
      node.value = `${option.user}/${option.repo}`;
      repoSelect.appendChild(node);
    }
    if (repoOptions.length) {
      const first = `${repoOptions[0].user}/${repoOptions[0].repo}`;
      const wanted =
        pendingRepoChoice && repoOptions.some((o) => `${o.user}/${o.repo}` === pendingRepoChoice)
          ? pendingRepoChoice
          : first;
      repoSelect.value = wanted;
      applyRepoSelection();
    } else if (!isEdit) {
      // 已登录但没有任何可用集合仓库：弹出创建集合对话框，成功后补入下拉并选中
      const platform = linePlatforms.find((p) => getToken(p));
      const session = platform ? loadSessionBy(platform) : null;
      if (platform && session) {
        void openCreateDialog({ labels: buildUserLabels(getClientLocale()) }, platform, (fullRepoName) => {
          const [owner, name] = fullRepoName.split('/');
          if (!owner || !name) return;
          const option = { user: owner, repo: name, platform };
          if (!repoOptions.some((o) => `${o.user}/${o.repo}` === fullRepoName)) {
            repoOptions.push(option);
            const node = el('option', undefined, fullRepoName);
            node.value = fullRepoName;
            repoSelect.appendChild(node);
          }
          repoSelect.value = fullRepoName;
          applyRepoSelection();
        });
      }
    }
  };

  // ---- 类型 + 标题：按钮并入仓库/slug 行，标题独占一整行 ----
  const typeBox = el('div', 'flex flex-col gap-1');
  typeBox.appendChild(el('label', 'text-xs text-slate-500', labels.typeLabel));
  const typeControls = el('div', 'flex gap-2');
  typeBox.appendChild(typeControls);
  row1.append(repoBox, submittedAtBox, slugBox, typeBox);

  const projectBtn = el('button', 'btn btn-primary', labels.typeProject);
  const articleBtn = el('button', 'btn', labels.typeArticle);
  projectBtn.type = 'button';
  articleBtn.type = 'button';
  projectBtn.setAttribute('data-field', 'type-project');
  articleBtn.setAttribute('data-field', 'type-article');
  const setType = (type: SubmissionType): void => {
    state.type = type;
    projectBtn.className = `btn${type === 'project' ? ' btn-primary' : ''}`;
    articleBtn.className = `btn${type === 'article' ? ' btn-primary' : ''}`;
    for (const node of projectOnly) node.hidden = type !== 'project';
  };
  projectBtn.addEventListener('click', () => setType('project'));
  articleBtn.addEventListener('click', () => setType('article'));

  const typeChip = el('span', 'hidden text-sm text-slate-500');
  typeChip.setAttribute('data-role', 'type-chip');

  const titleBox = el('div', 'flex flex-col gap-1');
  titleBox.appendChild(el('label', 'text-xs text-slate-500', labels.titleLabel));
  const titleRow = el('div', 'flex gap-2');
  const titleInput = el('input', 'input flex-1');
  titleInput.placeholder = labels.titlePh;
  titleInput.setAttribute('data-field', 'title');
  titleInput.addEventListener('input', () => {
    state.title = titleInput.value;
    if (!isEdit) slugInput.placeholder = slugFallback();
  });
  // 「从视频获取」：弹窗里填写视频链接，读取后填入空着的字段
  const videoFetchBtn = el('button', 'btn whitespace-nowrap', labels.videoFetch);
  videoFetchBtn.type = 'button';
  videoFetchBtn.setAttribute('data-action', 'video-fetch');
  // 读取结果提示：成功后短暂显示在标题下方
  const videoStatus = el('p', 'hidden text-xs');
  videoStatus.setAttribute('data-role', 'video-info-status');
  videoStatus.setAttribute('role', 'status');
  let videoStatusTimer = 0;
  const showVideoStatus = (message: string, tone: VideoStatusTone): void => {
    videoStatus.textContent = message;
    videoStatus.className = `text-xs ${tone === 'error' ? 'text-rose-600' : tone === 'pending' ? 'text-slate-500' : 'text-emerald-600'}`;
    window.clearTimeout(videoStatusTimer);
    if (tone === 'ok') videoStatusTimer = window.setTimeout(() => videoStatus.classList.add('hidden'), 8000);
  };
  videoFetchBtn.addEventListener('click', () => {
    openVideoLinkDialog(labels, async (link, report) => {
      const filled = await applyVideoInfo(link, report);
      if (!filled) return false;
      showVideoStatus(filled.length ? `${labels.videoFilledPrefix}${filled.join(' / ')}` : labels.videoNothingToFill, 'ok');
      return true;
    });
  });
  titleRow.append(titleInput, videoFetchBtn);
  titleBox.append(titleRow, videoStatus);
  form.appendChild(titleBox);

  // ---- 作者 / 邮箱（git 提交作者信息；作者默认登录用户） ----
  const authorRow = el('div', 'flex flex-wrap gap-3');
  const authorBox = el('div', 'flex min-w-40 flex-1 flex-col gap-1');
  authorBox.appendChild(el('label', 'text-xs text-slate-500', labels.author));
  const authorInput = el('input', 'input');
  authorInput.value = state.author;
  authorInput.placeholder = defaultAuthor;
  authorInput.setAttribute('data-field', 'author');
  authorInput.addEventListener('input', () => {
    state.author = authorInput.value;
  });
  authorBox.appendChild(authorInput);
  const emailBox = el('div', 'flex min-w-40 flex-1 flex-col gap-1');
  emailBox.appendChild(el('label', 'text-xs text-slate-500', labels.email));
  const emailInput = el('input', 'input');
  emailInput.type = 'email';
  emailInput.value = state.email;
  emailInput.placeholder = 'name@example.com';
  emailInput.setAttribute('data-field', 'email');
  // 用户手动改过邮箱后不再自动填充；留空时缺省取当前平台登录用户的邮箱
  let emailTouched = false;
  const syncDefaultEmail = (): void => {
    if (emailTouched || emailInput.value) return;
    const fallback = loadSessionBy(state.platform)?.email ?? '';
    if (fallback) {
      emailInput.value = fallback;
      state.email = fallback;
    }
  };
  emailInput.addEventListener('input', () => {
    emailTouched = true;
    state.email = emailInput.value;
  });
  defaultEmailSyncs.push(syncDefaultEmail);
  emailBox.appendChild(emailInput);
  authorRow.append(authorBox, emailBox);
  form.appendChild(authorRow);

  // ---- 参数状态 + 发布时间（同一行；发布时间新建留空取发布点击时刻，编辑可修改） ----
  const paramsBox = el('div', 'flex flex-col gap-1');
  paramsBox.appendChild(el('label', 'text-xs text-slate-500', labels.params));
  const paramsRow = el('div', 'flex gap-4 text-sm');
  const paramOptions: [ParamStatus, string][] = [
    ['with-params', labels.paramsWith],
    ['tuned', labels.paramsTuned],
    ['no-params', labels.paramsNone],
  ];
  for (const [value, label] of paramOptions) {
    const item = el('label', 'flex items-center gap-1');
    const radio = el('input');
    radio.type = 'radio';
    radio.name = 'editor-params';
    radio.value = value;
    radio.checked = value === state.params;
    radio.setAttribute('data-field', 'params');
    radio.addEventListener('change', () => {
      state.params = value;
    });
    item.append(radio, el('span', undefined, label));
    paramsRow.appendChild(item);
  }
  paramsBox.appendChild(paramsRow);

  const publishedAtBox = el('div', 'flex flex-col gap-1');
  publishedAtBox.appendChild(el('label', 'text-xs text-slate-500', labels.publishedAt));
  const publishedAtInput = el('input', 'input w-52');
  publishedAtInput.type = 'datetime-local';
  publishedAtInput.setAttribute('data-field', 'publishedAt');
  publishedAtInput.addEventListener('input', () => {
    state.publishedAt = publishedAtInput.value;
  });
  publishedAtBox.appendChild(publishedAtInput);

  // 发布总是创建关联 issue（评论区固定启用，不再提供开关）

  const metaRow = el('div', 'flex flex-wrap items-end gap-3');
  metaRow.append(paramsBox, publishedAtBox);
  form.appendChild(metaRow);

  // ---- 工程专属区块（article 时隐藏；paramsBox 已随 metaRow 挂载，仅参与隐藏切换） ----
  const projectOnly: HTMLElement[] = [];
  projectOnly.push(paramsBox);

  const listContainer = el('div', 'grid gap-3 sm:grid-cols-2');
  projectOnly.push(listContainer);
  form.appendChild(listContainer);

  // 封面控件两种类型均显示（专栏也可配图）
  const coverControl = renderCoverControl(labels, state, isEdit);
  form.appendChild(coverControl.el);

  const fileControl = renderFileControl(labels, state);
  projectOnly.push(fileControl);
  form.appendChild(fileControl);

  // ---- 正文 / 标签 / 许可证 / 附件 ----
  form.appendChild(renderMarkdownEditor(labels, state));
  const { box: tagBox, refresh: refreshTags } = renderTagEditor(labels, state);
  form.appendChild(tagBox);

  const licenseBox = el('div', 'flex flex-col gap-1');
  licenseBox.appendChild(el('label', 'text-xs text-slate-500', labels.license));
  const licenseSelect = el('select', 'input w-72');
  licenseSelect.setAttribute('data-field', 'license');
  // 留空选项（不写入 LICENSE 文件）
  const noneOption = el('option', undefined, labels.licenseNone);
  noneOption.value = '';
  licenseSelect.appendChild(noneOption);
  for (const option of config.licenseOptions) {
    if (!option.value) continue;
    const node = el('option', undefined, option.label);
    node.value = option.value;
    licenseSelect.appendChild(node);
  }
  // 自定义许可证选项
  const customOption = el('option', undefined, labels.licenseCustom);
  customOption.value = 'custom';
  licenseSelect.appendChild(customOption);
  const licenseTextarea = el('textarea', 'input mt-2 min-h-28 w-full font-mono text-xs');
  licenseTextarea.placeholder = labels.licenseCustomPh;
  licenseTextarea.setAttribute('data-field', 'license-text');
  licenseTextarea.addEventListener('input', () => {
    state.licenseText = licenseTextarea.value;
  });
  const syncLicenseTextarea = (): void => {
    const isCustom = licenseSelect.value === 'custom';
    licenseTextarea.classList.toggle('hidden', !isCustom);
  };
  licenseSelect.addEventListener('change', () => {
    state.license = licenseSelect.value;
    if (licenseSelect.value !== 'custom') state.licenseText = '';
    syncLicenseTextarea();
  });
  licenseBox.append(licenseSelect, licenseTextarea);
  form.appendChild(licenseBox);
  syncLicenseTextarea();

  // 发布简介（新建随 release 正文发布；编辑回填并同步更新关联 release）
  // GitHub 时在发布简介后追加附件上传指引（仅新建）
  let summaryBox: HTMLElement | null = null;
  if (!isEdit) {
    summaryBox = renderSummaryControl(labels, state);
    form.appendChild(summaryBox);
    const summaryHint = el(
      'p',
      'hidden text-xs text-amber-600 dark:text-amber-400',
      labels.attachmentsGithubSummaryHint,
    );
    summaryHint.dataset.role = 'attachments-summary-hint';
    summaryBox.appendChild(summaryHint);
    const syncSummaryHint = (): void => {
      summaryHint.hidden = state.platform !== 'github';
    };
    summaryHintSyncs.push(syncSummaryHint);
    syncSummaryHint();
  } else {
    // 编辑模式：同样显示发布简介（修改后同步更新关联 release 正文）
    summaryBox = renderSummaryControl(labels, state);
    form.appendChild(summaryBox);
  }

  const { box: attachmentControl, refresh: refreshAttachments } = renderAttachmentControl(
    labels,
    state,
    () => oldAssets,
  );
  form.appendChild(attachmentControl);
  // GitHub 上传域不支持浏览器跨域：隐藏附件上传控件，以文本提示代替
  // （新建提示随发布简介，编辑提示在附件区）
  const attachmentHint = el(
    'p',
    'hidden rounded-lg bg-amber-50 p-3 text-sm text-amber-700 dark:bg-amber-950 dark:text-amber-300',
    labels.attachmentsGithubHint,
  );
  attachmentHint.dataset.role = 'attachments-hint';
  form.insertBefore(attachmentHint, attachmentControl);
  const syncAttachmentVisibility = (): void => {
    const hide = state.platform === 'github';
    attachmentControl.hidden = hide;
    attachmentHint.hidden = !hide;
  };
  syncAttachmentVisibility();

  // ---- 校验与提交 ----
  const validation = el('ul', 'hidden flex-col gap-1 text-sm text-rose-600');
  validation.setAttribute('data-role', 'validation');
  const submitBtn = el('button', 'btn btn-primary self-start', isEdit ? labels.save : labels.submit);
  submitBtn.type = 'submit';
  submitBtn.setAttribute('data-action', 'submit');
  form.append(validation, submitBtn);

  if (isEdit) {
    setTypeChip();
    typeControls.classList.add('hidden');
  } else {
    typeControls.append(projectBtn, articleBtn);
    typeChip.classList.add('hidden');
  }
  typeBox.append(typeControls, typeChip);

  function setTypeChip(): void {
    typeChip.textContent = state.type === 'project' ? labels.typeProject : labels.typeArticle;
    typeChip.classList.remove('hidden');
  }

  setType(state.type);

  // ---- 编辑模式回填 ----
  if (isEdit) {
    const entry = await findEntry(config.user!, config.repo!, config.slug!);
    if (!entry) {
      form.appendChild(el('p', 'text-sm text-rose-600', labels.errLoad));
      submitBtn.disabled = true;
      return;
    }
    entryForCtx = entry;
    state.platform = entry.platform;
    state.type = entry.type;
    state.title = entry.title;
    titleInput.value = entry.title;
    // 作者信息回填（索引记录；缺省沿用登录用户默认值）
    if (entry.author) {
      state.author = entry.author;
      authorInput.value = entry.author;
    }
    if (entry.email) {
      state.email = entry.email;
      emailInput.value = entry.email;
    } else {
      // 原稿无邮箱：缺省取当前平台登录用户的邮箱
      syncDefaultEmail();
    }
    // paramState 回填：索引记录优先；README formatter 属性在 content 加载后补齐（见下）
    state.params = entry.paramState ?? 'with-params';
    let paramsFromAttrs = !entry.paramState;
    const radio = paramsRow.querySelector<HTMLInputElement>(`input[value="${state.params}"]`);
    if (radio) radio.checked = true;
    state.lists.videos = [];
    state.lists.tracks = entry.songs ?? [];
    state.lists.engines = entry.engines ?? [];
    state.lists.voicebanks = entry.voicebanks ?? [];
    state.lists.songLanguages = entry.languages ?? [];
    // 发布时间回填（可修改）；投稿时间编辑时不可变，输入框已隐藏
    if (entry.publishedAt ?? entry.submittedAt) {
      publishedAtInput.value = toLocalInputValue(entry.publishedAt ?? entry.submittedAt);
      state.publishedAt = publishedAtInput.value;
    }

    try {
      const content = await loadSubmissionContent(entry.platform, config.user!, config.repo!, config.slug!);
      state.body = content.parsed.body;
      state.license = content.parsed.attrs.license ?? '';
      // 索引缺 paramState 时读 README formatter 属性补齐
      if (paramsFromAttrs && content.parsed.attrs.paramState) {
        state.params = content.parsed.attrs.paramState as typeof state.params;
        paramsFromAttrs = false;
        const attrRadio = paramsRow.querySelector<HTMLInputElement>(`input[value="${state.params}"]`);
        if (attrRadio) attrRadio.checked = true;
      }
      // README 不再记录 license；回填从 slug 目录 LICENSE 文件内容推断
      try {
        const licenseRaw = await (await getAdapterAsync(entry.platform)).readFile(
          config.user!, config.repo!, `${POSTS_DIR}/${config.slug}/LICENSE`,
        );
        if (licenseRaw) state.licenseText = licenseRaw;
      } catch {
        /* LICENSE 文件缺失时无自定义文本 */
      }
      // SPDX 匹配则选对应项（大小写不敏感，README 可能存小写形式，命中归一化为规范值），否则视为自定义
      const spdxMatch = config.licenseOptions.find(
        (o) => o.value.toLowerCase() === state.license.toLowerCase(),
      );
      if (!spdxMatch && state.license) {
        licenseSelect.value = 'custom';
        state.license = 'custom';
        if (state.licenseText) licenseTextarea.value = state.licenseText;
      } else if (spdxMatch) {
        state.license = spdxMatch.value;
        licenseSelect.value = spdxMatch.value;
      } else {
        licenseSelect.value = state.license;
      }
      syncLicenseTextarea();
      issueAttr = content.parsed.attrs.issue ?? '';
      // 封面可能是仓库里的文件名，也可能是外部图片地址
      const coverAttr = content.parsed.attrs.cover;
      state.coverName = isCoverUrl(coverAttr) ? '' : (coverAttr ?? '');
      state.coverUrl = isCoverUrl(coverAttr) ? coverAttr : '';
      oldCoverAttr = coverAttr || undefined;
      // 显示现有封面：外链封面带预览，仓库里的文件只显示文件名
      coverControl.refresh();
      oldFiles = content.parsed.files;
      const videosAttr = content.parsed.attrs.videos;
      if (videosAttr) state.lists.videos = parseAttrList(videosAttr);
      const tagsAttr = content.parsed.attrs.tags;
      if (tagsAttr) state.tags = parseAttrList(tagsAttr);
      state.files = oldFiles.map((f) => ({
        id: newEditorFileId(),
        file: null,
        name: f.name,
        scheme: f.encrypted ? 'encrypt' : f.compressed ? 'zip' : 'raw',
        password: '',
        textLike: false,
        existing: { compressed: f.compressed, encrypted: f.encrypted },
      }));
      // 正文编辑器需回填后的值
      const bodyArea = form.querySelector<HTMLTextAreaElement>('[data-field="body"]');
      if (bodyArea) bodyArea.value = state.body;
      // 标签与文件行重渲染
      const chips = form.querySelector<HTMLElement>('[data-role="tag-chips"]');
      if (chips) {
        chips.textContent = '';
        for (const tag of state.tags) {
          const chip = el('span', 'chip flex items-center gap-1', `#${tag}`);
          const x = el('button', 'text-slate-400 hover:text-rose-500', '×');
          x.type = 'button';
          x.addEventListener('click', () => {
            state.tags = state.tags.filter((t) => t !== tag);
            x.parentElement?.remove();
          });
          chip.appendChild(x);
          chips.appendChild(chip);
        }
      }
      const fileRows = form.querySelector<HTMLElement>('[data-role="file-rows"]');
      if (fileRows) renderFileRows(labels, state, fileRows);
      // 封面控件刷新（外链封面可以恢复出预览；本地文件选择无法跨页面保存）
      coverControl.refresh();
    } catch {
      form.appendChild(el('p', 'text-sm text-rose-600', labels.errLoad));
      submitBtn.disabled = true;
      return;
    }

    try {
      const releases = await loadReleases(entry.platform, config.user!, config.repo!);
      const release = releases.find((r) => r.tag === config.slug) ?? null;
      releaseId = release?.id ?? null;
      oldAssets = release?.assets ?? [];
      // 从 release 正文中提取发布简介（链接行之前的内容）回填编辑框
      if (release?.body) {
        const bodyLines = release.body.split('\n');
        const summaryLines: string[] = [];
        for (const line of bodyLines) {
          if (/^https?:\/\//.test(line.trim())) break;
          summaryLines.push(line);
        }
        // 去掉末尾空行
        while (summaryLines.length && !summaryLines[summaryLines.length - 1].trim()) summaryLines.pop();
        oldSummary = summaryLines.join('\n');
        state.summary = oldSummary;
        const summaryInput = form.querySelector<HTMLTextAreaElement>('[data-field="summary"]');
        if (summaryInput) {
          summaryInput.value = oldSummary;
          summaryInput.dispatchEvent(new Event('input'));
        }
      }
      refreshAttachments();
    } catch {
      /* release 缺失时附件区仅显示新增 */
    }

    // 重渲染列表输入（回填值）
    listContainer.textContent = '';
    buildListInputs();
    setType(state.type);
    setTypeChip();
  } else {
    // 新建模式：恢复上次未发布的草稿（发布成功时清除）
    const restored = restoreDraftIntoState();
    applyRestoredInputs(restored);
    buildListInputs();
    setupDraftAutosave();
  }
  await fillRepoOptions();

  /**
   * 「从视频获取」：向服务端换取视频信息，只填空着的字段，不覆盖已填写的内容。
   * 成功时把视频的规范链接加入「视频站链接」，返回被填入的字段名；失败时显示原因并返回 null。
   */
  async function applyVideoInfo(link: string, report: VideoReport): Promise<string[] | null> {
    if (!link) {
      report(labels.videoInvalid, 'error');
      return null;
    }
    report(labels.videoFetching, 'pending');
    const result = await fetchVideoInfo(link);
    if (!result.ok) {
      const message =
        result.reason === 'invalid_url'
          ? labels.videoInvalid
          : result.reason === 'not_found'
            ? labels.videoNotFound
            : labels.videoUnavailable;
      report(message, 'error');
      return null;
    }

    const info = result.info;
    const description = info.description.trim();
    const filled: string[] = [];

    if (info.title && !state.title.trim()) {
      state.title = info.title;
      titleInput.value = info.title;
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
      filled.push(labels.titleLabel);
    }

    // 视频的发布时间填入空着的投稿时间（按本地时区显示）。编辑已有稿件时投稿时间不可修改，不填。
    // 输入框里已有的内容一律保留：以输入框当前显示的值为准，不只看尚未同步的状态
    const videoPublished = info.publishedAt ? new Date(info.publishedAt) : null;
    const submittedAtEmpty = !(submittedAtInput.value || state.submittedAt).trim();
    if (videoPublished && !isEdit && submittedAtEmpty && !Number.isNaN(videoPublished.getTime())) {
      const published = toLocalInputValue(videoPublished.toISOString());
      state.submittedAt = published;
      submittedAtInput.value = published;
      submittedAtInput.dispatchEvent(new Event('input', { bubbles: true }));
      filled.push(labels.submittedAtShort);
    }

    // 视频简介填入正文与发布简介；触发 input 事件让草稿自动保存
    const fillArea = (field: 'body' | 'summary', name: string): void => {
      if (!description || state[field].trim()) return;
      const area = form.querySelector<HTMLTextAreaElement>(`[data-field="${field}"]`);
      if (!area) return;
      state[field] = description;
      area.value = description;
      area.dispatchEvent(new Event('input', { bubbles: true }));
      filled.push(name);
    };
    fillArea('body', labels.body);
    fillArea('summary', labels.summary);

    let addedTags = 0;
    for (const tag of info.tags) {
      if (state.tags.length >= EDITOR_LIMITS.tags) break;
      if (state.tags.includes(tag)) continue;
      state.tags.push(tag);
      addedTags += 1;
    }
    if (addedTags) {
      refreshTags();
      filled.push(labels.tagsLabel);
    }

    // 视频的规范链接（去掉分享参数、短链换成 BV 号地址）加入「视频站链接」，已有则不重复
    const canonical = canonicalVideoUrl(info);
    if (canonical && !state.lists.videos.includes(canonical)) {
      state.lists.videos.push(canonical);
      buildListInputs();
      filled.push(labels.videos);
    }
    return filled;
  }

  function buildListInputs(): void {
    listContainer.textContent = '';
    const kindLabels: Record<ListKind, string> = {
      videos: labels.videos,
      tracks: labels.tracks,
      engines: labels.engines,
      voicebanks: labels.voicebanks,
      songLanguages: labels.songLanguages,
    };
    for (const kind of LIST_KINDS) {
      listContainer.appendChild(renderListInput(kind, kindLabels[kind], labels, state));
    }
  }

  // ---- 新投稿草稿：自动保存 / 恢复 / 发布成功清除 ----

  function restoreDraftIntoState(): DraftSnapshot | null {
    const draft = readDraft();
    if (!draft) return null;
    state.type = draft.type;
    state.title = draft.title;
    state.params = draft.params;
    state.slug = draft.slug;
    state.license = draft.license;
    state.summary = draft.summary;
    state.createIssue = draft.createIssue;
    state.body = draft.body;
    state.submittedAt = draft.submittedAt;
    state.publishedAt = draft.publishedAt;
    state.coverUrl = draft.coverUrl;
    state.tags = [...draft.tags];
    for (const kind of LIST_KINDS) state.lists[kind] = [...draft.lists[kind]];
    return draft;
  }

  function applyRestoredInputs(draft: DraftSnapshot | null): void {
    if (!draft) return;
    titleInput.value = draft.title;
    slugInput.value = draft.slug;
    authorInput.value = draft.author;
    state.author = draft.author;
    emailInput.value = draft.email;
    state.email = draft.email;
    submittedAtInput.value = draft.submittedAt;
    publishedAtInput.value = draft.publishedAt;
    licenseSelect.value = draft.license;
    const radio = paramsRow.querySelector<HTMLInputElement>(`input[value="${draft.params}"]`);
    if (radio) radio.checked = true;
    const bodyArea = form.querySelector<HTMLTextAreaElement>('[data-field="body"]');
    if (bodyArea) bodyArea.value = draft.body;
    setType(draft.type);
    refreshTags();
    slugInput.placeholder = slugFallback();
    pendingRepoChoice = `${draft.user}/${draft.repo}`;
    // 外链封面写在草稿里，可以恢复出预览（本地文件选择无法跨页面保存）
    coverControl.refresh();
  }

  function collectDraft(): DraftSnapshot {
    return {
      platform: state.platform,
      user: state.user,
      repo: state.repo,
      slug: slugInput.value.trim(),
      type: state.type,
      title: state.title,
      author: state.author,
      email: state.email,
      params: state.params,
      lists: { ...state.lists },
      body: state.body,
      tags: [...state.tags],
      license: state.license,
      licenseText: state.licenseText,
      summary: state.summary,
      createIssue: state.createIssue,
      submittedAt: state.submittedAt,
      publishedAt: state.publishedAt,
      coverUrl: state.coverUrl,
    };
  }

  function setupDraftAutosave(): void {
    let timer = 0;
    const save = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        try {
          localStorage.setItem(DRAFT_KEY, JSON.stringify(collectDraft()));
        } catch {
          /* 存储配额不足时放弃本次保存 */
        }
      }, 500);
    };
    form.addEventListener('input', save);
    form.addEventListener('change', save);
    form.addEventListener('click', save);
  }

  // ---- 发布断点：进度持久化 + 失败步骤重试/跳过 ----

  let progressCard: HTMLElement | null = null;
  let currentProgress: PublishProgress | null = null;

  function persistProgress(): void {
    if (!currentProgress) return;
    currentProgress.user = state.user;
    currentProgress.repo = state.repo;
    currentProgress.slug = state.slug;
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(currentProgress));
    } catch {
      /* 忽略存储失败 */
    }
  }

  function loadProgress(): PublishProgress {
    try {
      const raw = localStorage.getItem(PROGRESS_KEY);
      if (!raw) return {};
      const saved = JSON.parse(raw) as PublishProgress;
      if (saved.user === state.user && saved.repo === state.repo && saved.slug === state.slug) {
        return saved;
      }
    } catch {
      /* 损坏的进度视为无进度 */
    }
    return {};
  }

  function attachStepControls(row: HTMLElement): void {
    if (row.querySelector('[data-action="retry-step"]')) return;
    const retry = el('button', 'btn px-2 py-0.5 text-xs', labels.retry);
    retry.type = 'button';
    retry.dataset.action = 'retry-step';
    retry.addEventListener('click', () => {
      void runPublish();
    });
    const skip = el('button', 'btn px-2 py-0.5 text-xs', labels.skipStep);
    skip.type = 'button';
    skip.dataset.action = 'skip-step';
    skip.addEventListener('click', () => {
      const failed = progressCard?.querySelector('[data-state="error"]')?.getAttribute('data-step');
      if (failed && currentProgress) {
        currentProgress.skipped = [...new Set([...(currentProgress.skipped ?? []), failed])];
        persistProgress();
      }
      void runPublish();
    });
    row.append(retry, skip);
  }

  async function runPublish(): Promise<void> {
    validation.textContent = '';
    // 新建模式：slug 未输入时回退为 日期-标题
    if (config.mode === 'new') state.slug = resolveSlug();
    const errors = validate(state, labels, config.mode);
    if (errors.length) {
      validation.classList.remove('hidden');
      validation.classList.add('flex');
      for (const message of errors) validation.appendChild(el('li', undefined, message));
      return;
    }
    validation.classList.add('hidden');
    validation.classList.remove('flex');

    submitBtn.disabled = true;
    submitBtn.textContent = labels.publishing;

    const steps: StepId[] = isEdit
      ? ['cover', 'files', 'readme', 'assets', 'index']
      : ['issue', 'files', 'release', 'assets', 'index'];
    if (!progressCard) {
      progressCard = renderProgress(labels, steps);
      form.appendChild(progressCard);
    }
    progressCard
      .querySelectorAll('[data-action="retry-step"], [data-action="skip-step"]')
      .forEach((node) => node.remove());
    const { onStep: onStepInner, fail } = makeOnStep(progressCard, labels);
    // 步骤落定（done/warning）时持久化断点，重试时从失败处续传
    const onStep: OnStep = (id, stateName, detail) => {
      onStepInner(id, stateName, detail);
      if (stateName === 'done' || stateName === 'warning') persistProgress();
    };
    // 互动（发布/保存）按稿件所在平台取对应令牌；缺失时提示登录
    const token = getToken(state.platform);
    if (!token) {
      validation.classList.remove('hidden');
      validation.classList.add('flex');
      validation.appendChild(el('li', undefined, labels.authRequired));
      submitBtn.disabled = false;
      submitBtn.textContent = isEdit ? labels.save : labels.submit;
      return;
    }
    const draft = buildDraft(state);
    if (!isEdit) currentProgress = loadProgress();

    try {
      if (isEdit) {
        const ctx: EditContext = {
          entry: entryForCtx!,
          issue: issueAttr,
          oldCover: oldCoverAttr,
          oldFiles,
          releaseId,
          oldSummary,
          coverRemoved: state.coverRemoved,
          removedAssets: state.removedAssets,
        };
        await updateSubmission(draft, ctx, token, onStep);
        config.user = draft.user;
        config.repo = draft.repo;
        config.slug = draft.slug;
        renderDone(root, labels, config, config.mode);
      } else {
        await publishSubmission(draft, token, onStep, currentProgress ?? {});
        config.user = draft.user;
        config.repo = draft.repo;
        config.slug = draft.slug;
        // 发布成功：清除草稿与断点进度，弹 5 秒跳转提示
        try {
          localStorage.removeItem(DRAFT_KEY);
          localStorage.removeItem(PROGRESS_KEY);
        } catch {
          /* 忽略清除失败 */
        }
        currentProgress = null;
        showSuccessDialog(labels, routeHref(`/view/${draft.user}/${draft.repo}/${draft.slug}`), () => {
          renderDone(root, labels, config, 'new');
        });
      }
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
      const failedRow = progressCard.querySelector<HTMLElement>('[data-state="error"]');
      if (failedRow) attachStepControls(failedRow);
      submitBtn.disabled = false;
      submitBtn.textContent = isEdit ? labels.save : labels.submit;
    }
  }

  form.addEventListener('submit', () => {
    void runPublish();
  });
}
