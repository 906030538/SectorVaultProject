import { zipSync, unzip, strFromU8, strToU8 } from 'fflate';
import { EDITOR_LIMITS } from '@/config';

/** 工程文件上传方案（DESIGN §编辑器 8） */
export type UploadScheme = 'raw' | 'format' | 'zip' | 'encrypt';

/** 编辑器中的一个工程文件条目 */
export interface EditorFile {
  id: string;
  file: File | null;
  name: string;
  scheme: UploadScheme;
  /** 仅 encrypt 方案使用 */
  password: string;
  /** json/xml 探测结果（决定默认方案） */
  textLike: boolean;
  /** VOCALOID 工程（.vpr）内嵌音频优化开关；detectVpr 通过时默认开启 */
  vprOptimize?: boolean;
  /** 选择文件时的 vpr 探测/预优化结果 */
  vprInfo?: VprOptimizeInfo;
  /** 编辑模式下来自旧 README 的行；方案不可再修改 */
  existing?: { compressed: boolean; encrypted: boolean };
}

/** VOCALOID 工程（.vpr/.vprx）内嵌音频优化结果 */
export interface VprOptimizeInfo {
  supported: boolean;
  /**
   * 优化模式：
   * - vpr：VOCALOID 5/6 结构已知，删音频文件 + 移除音频轨（type=1），数据自洽
   * - strip-audio：结构未知（vprx 等），按音频特征（扩展名/魔数）删音频文件，其余一律不动
   */
  mode?: 'vpr' | 'strip-audio';
  /** 不支持原因 */
  reason?: 'not-zip' | 'parse-error';
  /** vpr 模式：预估移除的音频轨数（type=1） */
  removedTracks?: number;
  /** 移除的音频文件总数（两模式通用） */
  removedFiles?: number;
  originalSize: number;
  /** 优化后体积（supported 时存在） */
  optimizedSize?: number;
}

/** 音频扩展名（大小写不敏感；无论体积一律移除） */
const AUDIO_EXTS = new Set(['wav', 'wave', 'mp3', 'ogg', 'oga', 'flac', 'aiff', 'aif', 'm4a', 'aac', 'wma', 'opus']);

function fileExt(name: string): string {
  return name.split('.').pop()?.toLowerCase() ?? '';
}

/**
 * 音频内容魔数嗅探（扩展名缺失/被改名时的兜底）。
 * 仅用强特征（≥4 字节），避免 2 字节弱特征（如 MP3 frame sync）误伤随机二进制。
 */
function looksLikeAudio(c: Uint8Array): boolean {
  if (c.length < 12) return false;
  // RIFF....WAVE（wav）
  if (c[0] === 0x52 && c[1] === 0x49 && c[2] === 0x46 && c[3] === 0x46 && c[8] === 0x57 && c[9] === 0x41 && c[10] === 0x56 && c[11] === 0x45) return true;
  // fLaC
  if (c[0] === 0x66 && c[1] === 0x4c && c[2] === 0x61 && c[3] === 0x43) return true;
  // OggS（ogg/opus）
  if (c[0] === 0x4f && c[1] === 0x67 && c[2] === 0x67 && c[3] === 0x53) return true;
  // ID3（mp3 带 ID3v2 标签）
  if (c[0] === 0x49 && c[1] === 0x44 && c[2] === 0x33) return true;
  // ftyp @偏移 4（m4a/mp4 容器）
  if (c[4] === 0x66 && c[5] === 0x74 && c[6] === 0x79 && c[7] === 0x70) return true;
  return false;
}

/** 是否为音频文件（扩展名或强魔数命中；非音频一律保留，无论多大） */
function isAudioFile(name: string, content: Uint8Array): boolean {
  return AUDIO_EXTS.has(fileExt(name)) || looksLikeAudio(content);
}

/** fflate 异步解包（Promise 化，避免大 ZIP 阻塞 UI） */
function unzipAsync(data: Uint8Array): Promise<Record<string, Uint8Array>> {
  return new Promise((resolve, reject) => {
    unzip(data, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

/** ZIP 本地文件头魔数（PK\x03\x04；空包 PK\x05\x06） */
function isZipMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const pk = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!pk) return false;
  return (bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06);
}

/**
 * 探测 VOCALOID 工程（.vpr/.vprx）并预跑优化。
 * - .vpr + sequence.json major ∈ {5,6}：vpr 精确模式（删音频+移除音频轨）
 * - .vprx（VOCALOID7）或结构未知的 .vpr：strip-audio 模式（按音频特征删文件，不动 JSON）
 */
export async function detectVpr(file: File): Promise<VprOptimizeInfo> {
  const base: VprOptimizeInfo = { supported: false, originalSize: file.size };
  const ext = fileExt(file.name);
  if (ext !== 'vpr' && ext !== 'vprx') return base;
  const bytes = await readFileBytes(file);
  if (!isZipMagic(bytes)) return { ...base, reason: 'not-zip' };
  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipAsync(bytes);
  } catch {
    return { ...base, reason: 'not-zip' };
  }
  const seqKey = Object.keys(entries).find((k) => k.replace(/\\/g, '/') === 'Project/sequence.json');
  // vprx 或未含 sequence.json：结构未知 → 按音频特征删（内部 JSON 一概不动）
  if (!seqKey) return await previewStripAudio(entries, bytes.length);
  let major: unknown;
  try {
    major = JSON.parse(strFromU8(entries[seqKey]))?.version?.major;
  } catch {
    // sequence.json 损坏：音频文件删除不受影响 → strip-audio 兜底
    return await previewStripAudio(entries, bytes.length);
  }
  if (major !== 5 && major !== 6) return await previewStripAudio(entries, bytes.length);
  const result = await optimizeVprBytes(bytes, 'vpr');
  if (!result) return { ...base, reason: 'parse-error' };
  return {
    supported: true,
    mode: 'vpr',
    removedTracks: result.removedTracks,
    removedFiles: result.removedFiles,
    originalSize: bytes.length,
    optimizedSize: result.bytes.length,
  };
}

/** strip-audio 预览：无可删音频时视为不支持（保持原样上传） */
async function previewStripAudio(
  entries: Record<string, Uint8Array>,
  originalSize: number,
): Promise<VprOptimizeInfo> {
  const removedFiles = Object.entries(entries).filter(([name, content]) =>
    isAudioFile(name, content),
  ).length;
  if (removedFiles === 0) {
    return { supported: false, originalSize };
  }
  const result = optimizeVprBytesFromEntries(entries, 'strip-audio');
  return {
    supported: true,
    mode: 'strip-audio',
    removedFiles,
    originalSize,
    optimizedSize: result.bytes.length,
  };
}

/**
 * 移除 VOCALOID 工程内嵌音频。
 * - vpr 模式：删音频文件（特征判定）+ Project/Audio/* 路径兜底 + sequence.json 移除音频轨（type=1），数据自洽
 * - strip-audio 模式：仅删音频文件（扩展名/魔数），其余（JSON/立绘等）一律不动（未知 schema 不盲改）
 * 返回 null 表示输入不可解包。
 */
export async function optimizeVprBytes(
  bytes: Uint8Array,
  mode: 'vpr' | 'strip-audio' = 'vpr',
): Promise<{ bytes: Uint8Array; removedTracks: number; removedFiles: number } | null> {
  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipAsync(bytes);
  } catch {
    return null;
  }
  return optimizeVprBytesFromEntries(entries, mode);
}

function optimizeVprBytesFromEntries(
  entries: Record<string, Uint8Array>,
  mode: 'vpr' | 'strip-audio',
): { bytes: Uint8Array; removedTracks: number; removedFiles: number } {
  const seqKey = Object.keys(entries).find((k) => k.replace(/\\/g, '/') === 'Project/sequence.json');
  const out: Record<string, Uint8Array> = {};
  let removedFiles = 0;
  let removedTracks = 0;
  for (const [name, content] of Object.entries(entries)) {
    const normalized = name.replace(/\\/g, '/');
    if (normalized !== seqKey && isAudioFile(normalized, content)) {
      // 音频判定（扩展名/魔数）：无论体积、无论路径（vprx 音频位置未知）一律移除
      removedFiles++;
      continue;
    }
    if (mode === 'vpr' && normalized !== 'Project/sequence.json' && normalized.startsWith('Project/Audio/')) {
      // Project/Audio/ 路径兜底（音频轨已移除，孤儿文件无意义）
      removedFiles++;
      continue;
    }
    out[normalized] = content;
  }
  if (mode === 'vpr' && seqKey && entries[seqKey]) {
    try {
      const doc = JSON.parse(strFromU8(entries[seqKey]));
      const tracks = Array.isArray(doc.tracks) ? doc.tracks : [];
      const kept = tracks.filter((t: { type?: number }) => t?.type !== 1);
      doc.tracks = kept;
      removedTracks = tracks.length - kept.length;
      out[seqKey] = strToU8(JSON.stringify(doc));
    } catch {
      // JSON 损坏：保留原样（文件级删除已生效）
    }
  }
  return { bytes: zipSync(out), removedTracks, removedFiles };
}

export function newEditorFileId(): string {
  return crypto.randomUUID();
}

/** json/xml/svp 探测：扩展名 + 首部非空白字符嗅探（svp 为 JSON 格式工程） */
export async function detectTextLike(file: File): Promise<boolean> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext !== 'json' && ext !== 'xml' && ext !== 'svp') return false;
  try {
    const head = (await file.slice(0, 512).text()).trimStart();
    return head.startsWith('{') || head.startsWith('<');
  } catch {
    return ext === 'json' || ext === 'xml' || ext === 'svp';
  }
}

export function defaultScheme(textLike: boolean): UploadScheme {
  return textLike ? 'format' : 'raw';
}

export async function readFileBytes(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

/** base64 编码（分块，避免大文件栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function prettyJson(text: string): string {
  return JSON.stringify(JSON.parse(text), null, 2);
}

/**
 * 最小 XML 折行缩进器（演示级：按标签切分维护深度；
 * 属性值内含 > 会误切，<?...?> 与 <!-- --> 不加深缩）。
 */
export function prettyXml(text: string): string {
  // 用字符串方法而非正则切分标签（happy-dom 的模块编译器无法解析正则字面量）
  const tokens: string[] = [];
  for (const piece of text.split('\n').join(' ').split('><')) {
    tokens.push(piece.startsWith('<') ? piece : piece.endsWith('>') ? piece : `<${piece}>`);
  }
  const out: string[] = [];
  let depth = 0;
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    const isClosing = token.startsWith('</');
    const isSelfContained =
      token.endsWith('/>') ||
      token.startsWith('<?') ||
      token.startsWith('<!--') ||
      token.startsWith('<![CDATA[');
    if (isClosing) depth = Math.max(0, depth - 1);
    out.push(`${'  '.repeat(depth)}${token}`);
    const isOpening =
      token.startsWith('<') &&
      !isClosing &&
      !isSelfContained &&
      !token.startsWith('<!') &&
      !token.startsWith('<?');
    if (isOpening) depth += 1;
  }
  return out.join('\n');
}

/**
 * 按顶层 JSON 对象切分文本（跳过字符串内的花括号）。
 * svp 实际存在多种多文档形态：NUL 分隔多文档、甚至无分隔符直接拼接
 * （utaformatix3 PR #211 实证：version 153+134+134 三份 JSON 相连）。
 * 因此不用字面 NUL split（无分隔形态会炸），统一走大括号深度切分，兼容全部形态。
 */
function splitTopLevelJsonObjects(text: string): string[] {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, index + 1));
        start = -1;
      }
    }
  }
  return objects;
}

/** 按方案产出可写入仓库的内容 */
export async function processFile(
  file: File,
  scheme: UploadScheme,
  password?: string,
): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
  const bytes = await readFileBytes(file);

  if (scheme === 'format') {
    const text = new TextDecoder().decode(bytes);
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (ext === 'svp') {
      // svp 可含多版本 JSON 副本（NUL 分隔或直接拼接）：按顶层对象切分后逐份格式化，
      // 再以 NUL 拼接还原（保留编辑器的多文档结构；末尾补 NUL 与编辑器写出形态一致）
      const docs = splitTopLevelJsonObjects(text);
      if (docs.length === 0) {
        // 无有效 JSON：按单文档原样尝试（让 prettyJson 抛出明确错误）
        return { content: prettyJson(text.replace(/\0+$/, '')), encoding: 'utf-8' };
      }
      const prettyDocs = docs.map((doc) => JSON.stringify(JSON.parse(doc), null, 2));
      return { content: `${prettyDocs.join('\u0000')}\u0000`, encoding: 'utf-8' };
    }
    // json 同为 JSON 文本，按 JSON 可读打印；其余（xml）走折行缩进
    const pretty = ext === 'json' ? prettyJson(text.replace(/\0+$/, '')) : prettyXml(text);
    return { content: pretty, encoding: 'utf-8' };
  }

  if (scheme === 'zip') {
    const zipped = zipSync({ [file.name]: bytes });
    return { content: bytesToBase64(zipped), encoding: 'base64' };
  }

  if (scheme === 'encrypt') {
    if (!password) throw new Error('Encryption password is required');
    // @zip.js/zip.js 只能在函数体内动态导入（模块级 import.meta.url 破坏 happy-dom）
    const { ZipWriter, Uint8ArrayReader, Uint8ArrayWriter } = await import('@zip.js/zip.js');
    const writer = new Uint8ArrayWriter();
    const zipWriter = new ZipWriter(writer, { password, zipCrypto: true });
    await zipWriter.add(file.name, new Uint8ArrayReader(bytes), { password });
    const zipped = await zipWriter.close();
    return { content: bytesToBase64(zipped), encoding: 'base64' };
  }

  return { content: bytesToBase64(bytes), encoding: 'base64' };
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function isOversize(file: File): boolean {
  return file.size > EDITOR_LIMITS.fileSoftLimitBytes;
}
