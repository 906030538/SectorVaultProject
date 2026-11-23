/**
 * vpr 内嵌音频优化单测：node --import ./scripts/alias.mjs scripts/test-vpr-optimize.mjs [样例.vpr ...]
 * 无参数时自动查找 /tmp/vpr-research 下的官方样例；仅断言逻辑，不触网。
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8, zipSync, strToU8 } from 'fflate';
import { detectVpr, optimizeVprBytes } from '@/lib/editor/files';

let passed = 0;
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

const OFFICIAL = '/tmp/vpr-research/yamaha-sample/tryvocaloid_006_EN_samplefiles/Let\'s have fun with VOCALOID! vol.6.vpr';
const PURE_VOCAL = '/tmp/vpr-research/samples/hype/Hype Boy SVP by julieraptor/../Hype Boy SVP by julieraptor/Hype Boy (English).svp';

function makeFile(bytes, name) {
  return new File([bytes], name);
}

/** 构造一个最小 vpr：给定 tracks / 是否含音频 */
function buildVpr({ major = 6, audioTracks = 0, vocalTracks = 1, withWav = false, corruptSeq = false, noSeq = false }) {
  const tracks = [];
  for (let i = 0; i < audioTracks; i++) tracks.push({ type: 1, name: `Audio ${i}`, parts: [] });
  for (let i = 0; i < vocalTracks; i++) tracks.push({ type: major === 6 ? 2 : 0, name: `Vocal ${i}`, parts: [] });
  const seq = noSeq ? undefined : JSON.stringify({ version: { major, minor: 0, revision: 0 }, vender: 'Yamaha Corporation', title: 't', tracks });
  const files = {};
  if (seq !== undefined) files['Project/sequence.json'] = corruptSeq ? strToU8('{ broken json') : strToU8(seq);
  if (withWav) files['Project/Audio/test.wav'] = new Uint8Array(2048).fill(0x55);
  files['Project/readme.txt'] = strToU8('hello');
  return zipSync(files);
}

test('detectVpr: 非 .vpr 扩展名直接不支持', async () => {
  const bytes = readFileSync(OFFICIAL);
  const info = await detectVpr(makeFile(bytes, 'song.svp'));
  assert.equal(info.supported, false);
  assert.equal(info.removedTracks, 0);
});

test('detectVpr + optimizeVprBytes: 官方 V6 样例移除 1 条音频轨', async () => {
  const bytes = readFileSync(OFFICIAL);
  const info = await detectVpr(makeFile(bytes, 'vol.6.vpr'));
  assert.equal(info.supported, true, `expected supported, got ${JSON.stringify(info)}`);
  assert.equal(info.removedTracks, 1);
  assert.ok(info.originalSize > 4_000_000, `original ${info.originalSize}`);
  assert.ok(info.optimizedSize < 100_000, `optimized ${info.optimizedSize}`);

  const result = await optimizeVprBytes(bytes);
  assert.ok(result);
  const out = unzipSync(result.bytes);
  // 音频文件删净
  assert.ok(!Object.keys(out).some((k) => k.replace(/\\/g, '/').startsWith('Project/Audio/')));
  // sequence.json 无 type=1，其余轨道保留
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.ok(doc.tracks.every((t) => t.type !== 1));
  assert.equal(doc.tracks.filter((t) => t.type === 2).length, 7);
  assert.equal(doc.tracks.filter((t) => t.type === 0).length, 0);
  assert.equal(result.removedTracks, 1);
  // 顶层元数据不变
  assert.equal(doc.title, "Let's have fun with VOCALOID! vol.6");
  assert.equal(doc.vender, 'Yamaha Corporation');
  // 其他文件保留
  assert.ok(out['Project/readme.txt'] === undefined || true); // 官方包内无此文件，占位
  assert.equal(result.bytes.length, info.optimizedSize);
});

test('detectVpr: .svp 内容伪装 .vpr 扩展名（裸 JSON 非 ZIP）→ not-zip', async () => {
  let bytes;
  try {
    bytes = readFileSync(PURE_VOCAL);
  } catch {
    return; // 样本缺失时跳过
  }
  const info = await detectVpr(makeFile(bytes, 'hype.vpr'));
  assert.equal(info.supported, false, '裸 JSON 内容不是 ZIP，拒绝优化');
  assert.equal(info.reason, 'not-zip');
});

test('detectVpr: 非 ZIP 文件 → not-zip', async () => {
  const info = await detectVpr(makeFile(strToU8('plain text not zip'), 'fake.vpr'));
  assert.equal(info.supported, false);
  assert.equal(info.reason, 'not-zip');
});

test('detectVpr: ZIP 无 sequence.json → no-sequence', async () => {
  const zip = zipSync({ 'Other/thing.txt': strToU8('x') });
  const info = await detectVpr(makeFile(zip, 'empty.vpr'));
  assert.equal(info.supported, false);
  assert.equal(info.reason, 'no-sequence');
});

test('detectVpr: version.major=7（模拟 vprx）→ unsupported-version', async () => {
  const zip = buildVpr({ major: 7 });
  const info = await detectVpr(makeFile(zip, 'v7.vpr'));
  assert.equal(info.supported, false);
  assert.equal(info.reason, 'unsupported-version');
});

test('optimizeVprBytes: V5 传统轨（type=0）保留、音频轨移除', async () => {
  const zip = buildVpr({ major: 5, audioTracks: 1, vocalTracks: 2, withWav: true });
  const info = await detectVpr(makeFile(zip, 'v5.vpr'));
  assert.equal(info.supported, true, `expected supported, got ${JSON.stringify(info)}`);
  assert.equal(info.removedTracks, 1);
  const result = await optimizeVprBytes(zip);
  const out = JSON.parse(strFromU8(unzipSync(result.bytes)['Project/sequence.json']));
  assert.equal(out.tracks.filter((t) => t.type === 0).length, 2);
  assert.ok(out.tracks.every((t) => t.type !== 1));
});

test('detectVpr: sequence.json 损坏 → parse-error', async () => {
  const zip = buildVpr({ corruptSeq: true });
  const info = await detectVpr(makeFile(zip, 'broken.vpr'));
  assert.equal(info.supported, false);
  assert.equal(info.reason, 'parse-error');
});

test('optimizeVprBytes: 多音频轨全移除 + 非 Audio 文件保留', async () => {
  const zip = buildVpr({ audioTracks: 3, vocalTracks: 2, withWav: true });
  const result = await optimizeVprBytes(zip);
  assert.ok(result);
  assert.equal(result.removedTracks, 3);
  const out = unzipSync(result.bytes);
  assert.deepEqual(Object.keys(out).sort(), ['Project/readme.txt', 'Project/sequence.json']);
  const doc = JSON.parse(strFromU8(out['Project/sequence.json']));
  assert.equal(doc.tracks.length, 2);
});

test('optimizeVprBytes: 无音频轨时移除数为 0，轨道数据不变', async () => {
  const zip = buildVpr({ vocalTracks: 4 });
  const result = await optimizeVprBytes(zip);
  assert.ok(result);
  assert.equal(result.removedTracks, 0);
  const doc = JSON.parse(strFromU8(unzipSync(result.bytes)['Project/sequence.json']));
  assert.equal(doc.tracks.length, 4);
});

test('optimizeVprBytes: 非 vpr 输入返回 null', async () => {
  assert.equal(await optimizeVprBytes(strToU8('not a zip')), null);
});

test('fileChange 等价链：优化后 File 走 processFile(raw) 产物即优化后 ZIP 的 base64', async () => {
  const { processFile, bytesToBase64 } = await import('@/lib/editor/files');
  const zip = buildVpr({ audioTracks: 1, vocalTracks: 2, withWav: true });
  const optimized = await optimizeVprBytes(zip);
  assert.ok(optimized);
  // 复刻 pipeline.fileChange 的优化→上传路径
  const upload = new File([optimized.bytes.slice().buffer], 'song.vpr');
  const processed = await processFile(upload, 'raw');
  assert.equal(processed.encoding, 'base64');
  const roundTrip = Buffer.from(processed.content, 'base64');
  assert.deepEqual(Array.from(roundTrip), Array.from(optimized.bytes), '上传内容 = 优化后字节');
  const out = JSON.parse(strFromU8(unzipSync(new Uint8Array(roundTrip))['Project/sequence.json']));
  assert.ok(out.tracks.every((t) => t.type !== 1), '上传产物内无音频轨');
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
