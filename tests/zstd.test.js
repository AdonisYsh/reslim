// zstd layers: the success path of cli/acquire.mjs enableZstd(). enableZstd() registers
// decompressors in a module-level table the engine cannot unregister from, so the
// indexing runs in a child process and leaves this process's table untouched.
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

const HAS_ZSTD = typeof zlib.zstdCompressSync === 'function' && typeof zlib.createZstdDecompress === 'function';
const URL_OF = (p) => new URL(p, import.meta.url).href;
const OCI_ZSTD = 'application/vnd.oci.image.layer.v1.tar+zstd';

const CHILD = `
import { enableZstd } from ${JSON.stringify(URL_OF('../cli/acquire.mjs'))};
import { indexImage } from ${JSON.stringify(URL_OF('../engine/image-reader.js'))};
import { bytesToSource } from ${JSON.stringify(URL_OF('./helpers/source.js'))};
import { readFileSync } from 'node:fs';
enableZstd();
const bytes = new Uint8Array(readFileSync(process.argv[1]));
try {
  const index = await indexImage(bytesToSource(bytes), {});
  console.log(JSON.stringify({ ok: true, files: index.files.map((f) => f.layer + ':' + f.path), compression: index.layers.map((l) => l.compression),
    warnings: index.warnings.map((w) => w.code) }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, code: e.code, message: String(e.message) }));
}
`;

function tarOf(fn) {
  const tb = new TarBuilder({ format: 'pax' });
  fn(tb);
  return tb.bytes();
}

async function indexInChild(t, archive) {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'reslim-zstd-'));
  try {
    const file = join(dir, 'image.tar');
    writeFileSync(file, archive);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD, file], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n').at(-1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const zstd = (b) => new Uint8Array(zlib.zstdCompressSync(b));

test('zstd: an OCI archive with zstd layers indexes with the right files once enableZstd() ran', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layers = [
    tarOf((tb) => tb.dir('etc/').file('etc/os-release', 'ID=test\n')),
    tarOf((tb) => tb.dir('app/').file('app/main.js', 'x'.repeat(100_000))),
  ];
  const built = await buildImage({ layers, blobs: { 0: zstd(layers[0]), 1: zstd(layers[1]) }, layerMediaType: OCI_ZSTD });
  const r = await indexInChild(t, built.tar);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.compression, ['zstd', 'zstd']);
  assert.deepEqual(r.files, ['0:etc', '0:etc/os-release', '1:app', '1:app/main.js']);
  assert.deepEqual(r.warnings, []);
});

test('zstd: a gzip layer still indexes beside a zstd one after enableZstd()', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layers = [tarOf((tb) => tb.file('a', 'one')), tarOf((tb) => tb.file('b', 'two'))];
  const built = await buildImage({ layers, blobs: { 1: zstd(layers[1]) }, layerMediaType: OCI_ZSTD });
  // layer 0 stays gzip (the builder's default blob) although the manifest says zstd; the reader goes by magic.
  const r = await indexInChild(t, built.tar);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.compression, ['gzip', 'zstd']);
  assert.deepEqual(r.files, ['0:a', '1:b']);
});

// A frame that ends in a 4-byte content checksum.
const zstdSum = (b) => new Uint8Array(zlib.zstdCompressSync(b, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }));
// A skippable frame (0x184D2A5A), which a zstd file may carry between its frames.
const SKIPPABLE = Uint8Array.from([0x5a, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 0x61, 0x62, 0x63]);
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
// A layer of two blocks of 128 KiB or less, so that a cut lands inside a block.
const noisyLayer = () => tarOf((tb) => tb.file('big', Uint8Array.from({ length: 200_000 }, (_, i) => (i * 2654435761) >>> 24)));

// A cut gzip layer is the control: node:zlib raises "unexpected end of file" for it, and
// node:zlib's zstd decompressor does not on Node before 24.22 (cli/acquire.mjs zstdFrameWalker).
test('zstd: a truncated zstd layer is rejected like a truncated gzip layer', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layer = noisyLayer();
  const blob = zstd(layer);
  const cut = blob.slice(0, Math.floor(blob.length / 2));
  const z = await indexInChild(t, (await buildImage({ layers: [layer], blobs: { 0: cut }, layerMediaType: OCI_ZSTD })).tar);
  const gzBlob = new Uint8Array(zlib.gzipSync(layer));
  const g = await indexInChild(t, (await buildImage({ layers: [layer], blobs: { 0: gzBlob.slice(0, gzBlob.length >> 1) } })).tar);
  assert.equal(g.ok, false, 'the gzip control fails');
  assert.equal(z.ok, false, JSON.stringify(z));
  assert.equal(z.code, g.code);
  assert.match(z.message, /layer 0/);
  assert.match(z.message, /the zstd data is corrupt or truncated \(unexpected end of file\)/);
  assert.match(g.message, /the gzip data is corrupt or truncated \(unexpected end of file\)/);
});

test('zstd: a zstd layer cut inside its header, one byte short, or inside its checksum is rejected', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layer = noisyLayer();
  const plain = zstd(layer);
  const summed = zstdSum(layer);
  for (const [what, blob] of [
    ['inside the frame header', plain.slice(0, 6)],
    ['one byte short', plain.slice(0, -1)],
    ['inside the checksum', summed.slice(0, -2)],
    ['inside the next frame\'s magic', join(plain, plain.slice(0, 2))],
  ]) {
    const r = await indexInChild(t, (await buildImage({ layers: [layer], blobs: { 0: blob }, layerMediaType: OCI_ZSTD })).tar);
    assert.equal(r.ok, false, `${what}: ${JSON.stringify(r)}`);
    assert.equal(r.code, 'TRUNCATED_TAR', what);
    assert.match(r.message, /layer 0/, what);
  }
  // The same bytes, whole, index.
  const ok = await indexInChild(t, (await buildImage({ layers: [layer], blobs: { 0: summed }, layerMediaType: OCI_ZSTD })).tar);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.files, ['0:big']);
});

test('zstd: a layer of several zstd frames (one with a checksum, a skippable one between) indexes whole', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layer = tarOf((tb) => tb.dir('app/').file('app/a.txt', 'a'.repeat(3000)).file('app/b.txt', 'b'.repeat(3000)).file('app/c.txt', 'c'.repeat(3000)));
  // Cut the tar anywhere, not at an entry: a frame holds bytes, not files. The frames are small
  // enough to arrive in one read, which node:zlib (before 24.22) drops all but the first of.
  const frames = [zstd(layer.slice(0, 1000)), zstdSum(layer.slice(1000, 5000)), zstd(layer.slice(5000))];
  const blob = join(frames[0], SKIPPABLE, frames[1], frames[2]);
  assert.ok(blob.length < 64 * 1024);
  const built = await buildImage({ layers: [layer], blobs: { 0: blob }, layerMediaType: OCI_ZSTD });
  const r = await indexInChild(t, built.tar);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.compression, ['zstd']);
  assert.deepEqual(r.files, ['0:app', '0:app/a.txt', '0:app/b.txt', '0:app/c.txt']);
  assert.deepEqual(r.warnings, []);
});

test('zstd: zero padding after the last frame, and a tar padded inside the layer, still index', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const layer = tarOf((tb) => tb.dir('etc/').file('etc/os-release', 'ID=test\n'));
  // 10240 bytes of tar blocks after the end marker: the padding a tar writer adds, inside the frame.
  const padded = join(layer, new Uint8Array(10240 - (layer.length % 10240)));
  for (const [what, blob] of [
    ['a tar padded to a record', zstd(padded)],
    ['zeros after the frame', join(zstd(layer), new Uint8Array(512))],
    ['zeros after two frames', join(zstd(layer.slice(0, 700)), zstd(layer.slice(700)), new Uint8Array(3))],
  ]) {
    const r = await indexInChild(t, (await buildImage({ layers: [layer], blobs: { 0: blob }, layerMediaType: OCI_ZSTD })).tar);
    assert.equal(r.ok, true, `${what}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.files, ['0:etc', '0:etc/os-release'], what);
  }
});

// The walker and the pair, in this process: neither registers anything.
test('zstd: the frame walker reports a cut at every byte of a multi-frame stream except at a frame end', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const { zstdFrameWalker } = await import('../cli/acquire.mjs');
  const parts = [zstd(Uint8Array.from({ length: 300 }, (_, i) => i)), SKIPPABLE, zstdSum(new Uint8Array(70_000)), zstd(new Uint8Array(0))];
  const stream = join(...parts);
  const ends = new Set();
  let at = 0;
  for (const p of parts) ends.add((at += p.length));
  ends.add(0);
  for (let n = 0; n <= stream.length; n++) {
    const w = zstdFrameWalker();
    w.split(stream.subarray(0, n));
    assert.equal(w.cut, !ends.has(n), `after ${n} of ${stream.length} bytes`);
  }
  // In one chunk the stream comes back in one piece per frame, the bytes unchanged; zero padding is dropped.
  const w = zstdFrameWalker();
  const pieces = w.split(join(stream, new Uint8Array(9)));
  assert.deepEqual(pieces.map((p) => p.length), parts.map((p) => p.length));
  assert.deepEqual(join(...pieces), stream);
  assert.equal(w.cut, false);
  // Bytes that are no frame make no claim about a cut: the decompressor says what is wrong.
  const bad = zstdFrameWalker();
  bad.split(Uint8Array.from([1, 2, 3, 4, 5]));
  assert.equal(bad.cut, false);
});

test('zstd: zlibPair over a zstd decompressor fails a cut stream and passes every frame of a whole one', async (t) => {
  if (!isNode || !HAS_ZSTD) t.skip('needs Node with zlib zstd support');
  const { zlibPair, zstdFrameWalker } = await import('../cli/acquire.mjs');
  const first = Uint8Array.from({ length: 5000 }, (_, i) => i * 31);
  const second = Uint8Array.from({ length: 4000 }, (_, i) => i * 17);
  const run = async (bytes, chunk) => {
    const source = new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += chunk) c.enqueue(bytes.slice(i, i + chunk));
        c.close();
      },
    });
    const r = source.pipeThrough(zlibPair(zlib.createZstdDecompress(), zstdFrameWalker())).getReader();
    const parts = [];
    for (;;) {
      const { done, value } = await r.read();
      if (done) return join(...parts);
      parts.push(value);
    }
  };
  const whole = join(zstd(first), SKIPPABLE, zstdSum(second));
  for (const chunk of [whole.length, 1000, 7]) {
    assert.deepEqual(await run(whole, chunk), join(first, second), `chunks of ${chunk}`);
  }
  for (const chunk of [whole.length, 1000]) {
    await assert.rejects(() => run(whole.slice(0, -3), chunk), /unexpected end of file/);
  }
});
