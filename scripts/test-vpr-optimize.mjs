/**
 * vpr/vprx 内嵌音频优化单测：node --import ./scripts/alias.mjs scripts/test-vpr-optimize.mjs
 * 官方样例缺失时自动跳过对应用例。
 */
import assert from 'node:assert';
import { readFileSync, existsSync } from 'node:fs';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { detectVpr, optimizeVprBytes } from '@/lib/editor/files';

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

const OFFICIAL = "/tmp/vpr-research/yamaha-sample/tryvocaloid_006_EN_samplefiles/Let's have fun with VOCALOID! vol.6.vpr";
const FAKE_SVP_AS_VPR = '/tmp/vpr-research/samples/hype/Hype Boy SVP by julieraptor/Hype Boy (English).svp';

function makeFile(bytes, name) {
  return new File([bytes], name);
}

function bigWav(mb = 2) {
  return new Uint8Array(mb * 1024 * 1024).fill(0x7f);
}

/** 真 RIFF/WAVE 魔数文件（任意体积；用于魔数嗅探用例） */
function riffWav(mb = 1) {
  const data = new Uint8Array(mb * 1024 * 1024).fill(0x11);
  data.set(strToU8('RIFF'), 0);
  data.set(strToU8('WAVE'), 8);
  return data;
}

function buildVpr({ major = 6, audioTracks = 0, vocalTracks = 1, withWav = false, corruptSeq = false, noSeq = false, ext = 'vpr', extra = {} } = {}) {
  const tracks = [];
  for (let i = 0; i < audioTracks; i++) tracks.push({ type: 1, name: `Audio${i}` });
  const kinds = [0, 2];
  for (let i = 0; i < vocalTracks; i++) tracks.push({ type: kinds[major === 6 ? 1 : 0], name: `Vocal${i}` });
  const entries = {};
  if (!noSeq) {
    const seq = JSON.stringify({ version: { major, minor: 0, revision: 0 }, tracks: corruptSeq ? undefined : tracks });
    entries['Project/sequence.json'] = corruptSeq ? strToU8('{ this is not json') : strToU8(seq);
  }
  if (withWav) entries['Project/Audio/test-uuid.wav'] = bigWav(2);
  for (const [name, content] of Object.entries(extra)) {
    entries[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(entries);
}

const OFFICIAL_EXISTS = existsSync(OFFICIAL);

test('detectVpr: 非 vpr/vprx 扩展名直接不支持', async () => {
  const zip = buildVpr({ audioTracks: 1, withWav: true });
  const info = await detectVpr(makeFile(zip, 'song.svp'));
  assert.equal(info.supported, false);
});

test('detectVpr + optimizeVprBytes: 官方 V6 样例移除 1 条音频轨（mode=vpr）', async () => {
  if (!OFFICIAL_EXISTS) return;
  const bytes = readFileSync(OFFICIAL);
  const info = await detectVpr(makeFile(new Uint8Array(bytes), 'official.vpr'));
  assert.equal(info.supported, true);
  assert.equal(info.mode, 'vpr');
  assert.equal(info.removedTracks, 1);
  assert.equal(info.removedFiles, 1);
  assert.ok(info.originalSize > 4_000_000, '官方样例应 >4MB');
  assert.ok(info.optimizedSize < 100_000, '优化后应 <100KB');
  const result = await optimizeVprBytes(new Uint8Array(bytes), 'vpr');
  const out = unzipSync(result.bytes);
  assert.deepEqual(Object.keys(out).sort(), ['Project/sequence.json']);
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.equal(doc.version.major, 6, '版本元数据不变');
  assert.equal(doc.tracks.length, 7, '7 条人声轨保留');
  assert.ok(doc.tracks.every((t) => t.type !== 1));
  assert.ok(doc.voices.length >= 4, '声库表保留');
  assert.equal(result.bytes.length, info.optimizedSize);
});

test('detectVpr: .svp 内容伪装 .vpr 扩展名（裸 JSON 非 ZIP）→ not-zip', async () => {
  if (!existsSync(FAKE_SVP_AS_VPR)) return;
  const info = await detectVpr(makeFile(new Uint8Array(readFileSync(FAKE_SVP_AS_VPR)), 'hype.vpr'));
  assert.equal(info.supported, false, '裸 JSON 内容不是 ZIP，拒绝优化');
  assert.equal(info.reason, 'not-zip');
});

test('detectVpr: 非 ZIP 文件 → not-zip', async () => {
  const info = await detectVpr(makeFile(strToU8('plain text not zip'), 'fake.vpr'));
  assert.equal(info.supported, false);
  assert.equal(info.reason, 'not-zip');
});

test('detectVpr: .vprx + 音频（扩展名/魔数）→ strip-audio（仅删音频，JSON/立绘/大 bin 保留）', async () => {
  const zip = buildVpr({ noSeq: true, ext: 'vprx', extra: {
    'Internal/vocal.wav': bigWav(3),
    'Internal/no-ext-audio': riffWav(1),
    'Internal/melody.json': '{"whatever":"vprx-internal","note":[1,2,3]}',
    'Internal/artwork.png': bigWav(2),
    'Internal/voice-data.bin': bigWav(3),
  } });
  const info = await detectVpr(makeFile(zip, 'song.vprx'));
  assert.equal(info.supported, true, `expected strip-audio support, got ${JSON.stringify(info)}`);
  assert.equal(info.mode, 'strip-audio');
  assert.equal(info.removedFiles, 2, '扩展名 wav + 魔数 RIFF 各删 1 个');
  const result = await optimizeVprBytes(zip, 'strip-audio');
  const out = unzipSync(result.bytes);
  assert.ok(!('Internal/vocal.wav' in out), '.wav 扩展名已删');
  assert.ok(!('Internal/no-ext-audio' in out), 'RIFF 魔数无扩展名也删');
  assert.ok('Internal/melody.json' in out, 'JSON 原样保留');
  const kept = strFromU8(out['Internal/melody.json']);
  assert.equal(JSON.parse(kept).whatever, 'vprx-internal', 'JSON 字节未动');
  assert.ok('Internal/artwork.png' in out, '2MB PNG 立绘保留（非音频不删）');
  assert.ok('Internal/voice-data.bin' in out, '3MB 非 .wav 的 .bin 保留（非音频不删）');
});

test('detectVpr: .vpr 带 version.major=7 → strip-audio 兜底（删音频、JSON 不动）', async () => {
  const zip = buildVpr({ major: 7, audioTracks: 1, withWav: true });
  const info = await detectVpr(makeFile(zip, 'future.vpr'));
  assert.equal(info.supported, true, `expected strip-large, got ${JSON.stringify(info)}`);
  assert.equal(info.mode, 'strip-audio');
  assert.equal(info.removedFiles, 1);
  const result = await optimizeVprBytes(zip, 'strip-audio');
  const out = unzipSync(result.bytes);
  assert.ok(!('Project/Audio/test-uuid.wav' in out), '大音频已删');
  assert.ok('Project/sequence.json' in out, 'sequence.json 原样保留');
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.equal(doc.tracks.length, 2, 'JSON 未被修改（含原音频轨声明）');
});

test('optimizeVprBytes(vpr): 大 JSON 豁免不删（非音频无论体积保留）', async () => {
  const bigJson = JSON.stringify({ version: { major: 6 }, tracks: [{ type: 2, pad: 'x'.repeat(1200 * 1024) }] });
  const zip = buildVpr({ noSeq: true, extra: { 'Project/sequence.json': bigJson, 'Project/Audio/a.wav': bigWav(2) } });
  const result = await optimizeVprBytes(zip, 'vpr');
  const out = unzipSync(result.bytes);
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.equal(doc.tracks[0].pad.length, 1200 * 1024, '大 JSON 完整保留');
  assert.ok(!('Project/Audio/a.wav' in out), '音频删');
});

test('optimizeVprBytes(vpr): 音频走 Project/Audio/ 路径兜底删除', async () => {
  const zip = buildVpr({ major: 6, audioTracks: 1, vocalTracks: 1, extra: { 'Project/Audio/small.wav': new Uint8Array(64 * 1024).fill(0x7f) } });
  const result = await optimizeVprBytes(zip, 'vpr');
  const out = unzipSync(result.bytes);
  assert.ok(!('Project/Audio/small.wav' in out), '小音频按路径删除');
  assert.equal(result.removedFiles, 1);
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.ok(doc.tracks.every((t) => t.type !== 1), '音频轨同步移除');
});

test('detectVpr: ZIP 无 sequence.json 且无音频 → 不支持', async () => {
  const zip = buildVpr({ noSeq: true, extra: { 'readme.txt': 'tiny' } });
  const info = await detectVpr(makeFile(zip, 'nothing.vprx'));
  assert.equal(info.supported, false);
});

test('optimizeVprBytes(vpr): 多音频轨全移除 + 非 Audio 文件保留', async () => {
  const zip = buildVpr({ audioTracks: 2, vocalTracks: 2, withWav: true, extra: { 'Project/readme.txt': 'keep me' } });
  const result = await optimizeVprBytes(zip, 'vpr');
  assert.equal(result.removedTracks, 2);
  assert.equal(result.removedFiles, 1, '仅 1 个 wav entry（轨道声明不产生文件）');
  const out = unzipSync(result.bytes);
  assert.deepEqual(Object.keys(out).sort(), ['Project/readme.txt', 'Project/sequence.json']);
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.equal(doc.tracks.length, 2);
});

test('optimizeVprBytes(vpr): 无音频轨时移除数为 0，轨道数据不变', async () => {
  const zip = buildVpr({ vocalTracks: 4 });
  const result = await optimizeVprBytes(zip, 'vpr');
  assert.ok(result);
  assert.equal(result.removedTracks, 0);
  const doc = JSON.parse(strFromU8(unzipSync(result.bytes)['Project/sequence.json']));
  assert.equal(doc.tracks.length, 4);
});

test('optimizeVprBytes: 非 vpr 输入返回 null', async () => {
  assert.equal(await optimizeVprBytes(strToU8('not a zip'), 'vpr'), null);
});

test('fileChange 等价链：优化后 File 走 processFile(raw) 产物即优化后 ZIP 的 base64', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const zip = buildVpr({ audioTracks: 1, vocalTracks: 2, withWav: true });
  const optimized = await optimizeVprBytes(zip, 'vpr');
  assert.ok(optimized);
  const upload = new File([optimized.bytes.slice().buffer], 'song.vpr');
  const processed = await processFile(upload, 'raw');
  assert.equal(processed.encoding, 'base64');
  const roundTrip = Buffer.from(processed.content, 'base64');
  assert.deepEqual(Array.from(roundTrip), Array.from(optimized.bytes), '上传内容 = 优化后字节');
  const out = JSON.parse(strFromU8(unzipSync(new Uint8Array(roundTrip))['Project/sequence.json']));
  assert.ok(out.tracks.every((t) => t.type !== 1), '上传产物内无音频轨');
});

// ---- svp format：多文档分别格式化 + NUL 拼接 ----

test('processFile(format): 单文档 svp + 尾部 NUL → pretty + 尾部 NUL', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const raw = JSON.stringify({ version: { major: 153 }, time: {}, tracks: [] }) + '\u0000';
  const processed = await processFile(makeFile(strToU8(raw), 'song.svp'), 'format');
  assert.equal(processed.encoding, 'utf-8');
  assert.ok(processed.content.endsWith('\u0000'), '末尾保留 NUL');
  const docs = processed.content.split('\u0000').filter(Boolean);
  assert.equal(docs.length, 1);
  const doc = JSON.parse(docs[0]);
  assert.equal(doc.version.major, 153);
  assert.ok(docs[0].includes('\n  '), 'pretty 缩进生效');
});

test('processFile(format): 多文档 NUL 分隔 → 逐份格式化 NUL 拼接', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const d1 = JSON.stringify({ version: { major: 153 }, noteGroups: 1 });
  const d2 = JSON.stringify({ version: { major: 134 }, noteGroups: 1 });
  const raw = d1 + '\u0000' + d2 + '\u0000';
  const processed = await processFile(makeFile(strToU8(raw), 'multi.svp'), 'format');
  const docs = processed.content.split('\u0000').filter(Boolean);
  assert.equal(docs.length, 2, '两份文档都保留');
  assert.equal(JSON.parse(docs[0]).version.major, 153);
  assert.equal(JSON.parse(docs[1]).version.major, 134);
  assert.ok(processed.content.endsWith('\u0000'));
  // 版本顺序不乱
  assert.ok(processed.content.indexOf('153') < processed.content.indexOf('134'), '文档顺序保持');
});

test('processFile(format): 多文档无分隔直接拼接 → 同样逐份格式化（规范化出 NUL）', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const d1 = JSON.stringify({ version: { major: 153 } });
  const d2 = JSON.stringify({ version: { major: 134 } });
  const raw = d1 + d2; // 无分隔符（utaformatix3 PR #211 真实形态）
  const processed = await processFile(makeFile(strToU8(raw), 'concat.svp'), 'format');
  const docs = processed.content.split('\u0000').filter(Boolean);
  assert.equal(docs.length, 2, 'brace-depth 切出两份');
  assert.equal(JSON.parse(docs[0]).version.major, 153);
  assert.equal(JSON.parse(docs[1]).version.major, 134);
});

test('processFile(format): 字符串内花括号不干扰切分', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const doc1 = { version: { major: 130 }, lyric: '歌詞{あり}' };
  const doc2 = { version: { major: 120 }, path: 'C:\\{weird}\\x' };
  const raw = JSON.stringify(doc1) + '\u0000' + JSON.stringify(doc2) + '\u0000';
  const processed = await processFile(makeFile(strToU8(raw), 'braces.svp'), 'format');
  const docs = processed.content.split('\u0000').filter(Boolean);
  assert.equal(docs.length, 2, '字符串内 {} 不是文档边界');
  assert.equal(JSON.parse(docs[0]).lyric, '歌詞{あり}');
  assert.equal(JSON.parse(docs[1]).path, 'C:\\{weird}\\x');
});

test('processFile(format): .json 不受多文档逻辑影响（单文档 pretty 无 NUL）', async () => {
  const { processFile } = await import('@/lib/editor/files');
  const raw = JSON.stringify({ hello: 'world' }) + '\u0000';
  const processed = await processFile(makeFile(strToU8(raw), 'data.json'), 'format');
  assert.ok(!processed.content.includes('\u0000'), 'json 产物无 NUL');
  assert.equal(JSON.parse(processed.content).hello, 'world');
});

let failed = 0;
for (const [name, fn] of cases) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error('     ', error?.message ?? error);
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
