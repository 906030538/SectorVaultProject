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

/** VOCALOID 5/6 工程（.vpr）内嵌音频优化结果 */
export interface VprOptimizeInfo {
  supported: boolean;
  /** 不支持原因 */
  reason?: 'not-zip' | 'no-sequence' | 'unsupported-version' | 'parse-error';
  /** 预估移除的音频轨数（type=1） */
  removedTracks: number;
  originalSize: number;
  /** 优化后体积（supported 时存在） */
  optimizedSize?: number;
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
 * 探测 .vpr 工程并预跑优化。
 * 仅接受 VOCALOID 5/6（sequence.json version.major ∈ {5,6}）；
 * vprx（VOCALOID7）结构未公开，一律不动。
 */
export async function detectVpr(file: File): Promise<VprOptimizeInfo> {
  const base: VprOptimizeInfo = { supported: false, removedTracks: 0, originalSize: file.size };
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (ext !== 'vpr') return base;
  const bytes = await readFileBytes(file);
  if (!isZipMagic(bytes)) return { ...base, reason: 'not-zip' };
  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipAsync(bytes);
  } catch {
    return { ...base, reason: 'not-zip' };
  }
  const seqKey = Object.keys(entries).find((k) => k.replace(/\\/g, '/') === 'Project/sequence.json');
  if (!seqKey) return { ...base, reason: 'no-sequence' };
  let major: unknown;
  try {
    major = JSON.parse(strFromU8(entries[seqKey]))?.version?.major;
  } catch {
    return { ...base, reason: 'parse-error' };
  }
  if (major !== 5 && major !== 6) return { ...base, reason: 'unsupported-version' };
  const result = await optimizeVprBytes(bytes);
  if (!result) return { ...base, reason: 'no-sequence' };
  return {
    supported: true,
    removedTracks: result.removedTracks,
    originalSize: bytes.length,
    optimizedSize: result.bytes.length,
  };
}

/**
 * 移除 .vpr 内嵌音频（方案 B，数据自洽）：
 * ZIP 内删净 Project/Audio/* + sequence.json 的 tracks 过滤掉 type===1（音频轨），
 * 其余条目（sequence.json/音符/参数/声库表）原样保留。
 * 返回 null 表示输入不是可处理的 vpr。
 */
export async function optimizeVprBytes(
  bytes: Uint8Array,
): Promise<{ bytes: Uint8Array; removedTracks: number } | null> {
  let entries: Record<string, Uint8Array>;
  try {
    entries = await unzipAsync(bytes);
  } catch {
    return null;
  }
  const seqKey = Object.keys(entries).find((k) => k.replace(/\\/g, '/') === 'Project/sequence.json');
  if (!seqKey) return null;
  let doc: { tracks?: Array<{ type?: number } | Record<string, unknown>> };
  try {
    doc = JSON.parse(strFromU8(entries[seqKey]));
  } catch {
    return null;
  }
  const tracks = Array.isArray(doc.tracks) ? doc.tracks : [];
  const kept = tracks.filter((t) => (t as { type?: number })?.type !== 1);
  doc.tracks = kept as never;
  const out: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) {
    const normalized = name.replace(/\\/g, '/');
    if (normalized === 'Project/sequence.json') {
      out[normalized] = strToU8(JSON.stringify(doc));
    } else if (!normalized.startsWith('Project/Audio/')) {
      out[normalized] = content;
    }
  }
  return { bytes: zipSync(out), removedTracks: tracks.length - kept.length };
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

/** 按方案产出可写入仓库的内容 */
export async function processFile(
  file: File,
  scheme: UploadScheme,
  password?: string,
): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
  const bytes = await readFileBytes(file);

  if (scheme === 'format') {
    // 部分工程文件（svp 等）末尾带 NUL 填充字节：解析前去除，否则 JSON.parse 失败
    const text = new TextDecoder().decode(bytes).replace(/\0+$/, '');
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    // svp 与 json 同为 JSON 文本，按 JSON 可读打印；其余（xml）走折行缩进
    const pretty = ext === 'json' || ext === 'svp' ? prettyJson(text) : prettyXml(text);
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
