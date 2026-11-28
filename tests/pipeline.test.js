// engine/pipeline.js: analyze and analyzeIndex.
//
// analyzeIndex on the committed index dumps must give what the stage-by-stage
// helper chain (tests/helpers/fixture-pipeline.js) gives. analyze is exercised
// history-only on the committed docker history output, and on a synthetic tar
// for the hash pass.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, readText } from './env.js';
import { analyze, analyzeIndex } from '../engine/pipeline.js';
import { TarBuilder, buildImage, gzip } from './helpers/tar-builder.js';
import { bytesToSource } from './helpers/source.js';
import { loadImage, runPipeline } from './helpers/fixture-pipeline.js';

const DOCKERFILE = { 'a-legacy': 'a' }; // the mapping the helper uses
const sum = (xs) => xs.reduce((s, x) => s + x, 0);

function tar(fn) {
  const tb = new TarBuilder({ format: 'pax' });
  fn(tb);
  return tb.bytes();
}

for (const name of FIXTURE_NAMES) {
  test(`pipeline: analyzeIndex on fixture ${name} matches the stage-by-stage chain`, async () => {
    const ref = await runPipeline(name);
    const { index } = await loadImage(name);
    const dockerfile = await readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`);
    const baseInspect = await readText(`fixtures/base-inspect/${name}.json`);
    // The index is large; one small fixture is enough to prove the input is left alone.
    const before = name === 'a' ? structuredClone(index) : null;

    const res = await analyzeIndex(index, { dockerfile, baseInspect });

    assert.equal(res.mode, 'full');
    assert.equal(res.meta.hashingRan, false);
    assert.equal(res.meta.dockerfileProvided, true);
    assert.equal(res.meta.baseInspectProvided, baseInspect !== null);
    assert.deepEqual(res.ctx.alignment, ref.alignment, 'alignment');
    assert.deepEqual(res.ctx.packages, ref.packages, 'packages');
    assert.deepEqual(res.ctx.attribution, ref.attribution, 'attribution');
    assert.deepEqual(res.ctx.junk, ref.junk, 'junk');

    const contentBytes = sum(index.layers.map((l) => l.contentBytes));
    const wasteBytes = sum(res.ctx.waste.map((f) => f.bytes));
    assert.equal(res.ctx.fs.visibleBytes + wasteBytes, contentBytes, 'visibleBytes + waste = sum of layer contentBytes');

    if (before !== null) assert.deepEqual(index, before, 'the input index is not mutated');
  });
}

test('pipeline: history-only analyze of fixture a runs without an image', async () => {
  const historyJson = await readText('fixtures/history/a.json');
  const dockerfile = await readText('fixtures/dockerfiles/a.Dockerfile');
  const res = await analyze({ historyJson, dockerfile });
  assert.equal(res.mode, 'history-only');
  assert.equal(res.meta.hashingRan, false);
  assert.equal(res.meta.sourceName, null);
  assert.equal(res.meta.dockerfileProvided, true);
  assert.equal(res.ctx.index.sourceKind, 'history-json');
  assert.deepEqual(res.ctx.waste, []);
  assert.deepEqual(res.ctx.junk, []);
  assert.deepEqual(res.ctx.packages.packages, []);
  assert.ok(res.warnings.some((w) => w.code === 'HISTORY_SIZES_APPROXIMATE'), 'sizes from docker history are approximate');

  const bare = await analyze({ historyJson });
  assert.equal(bare.mode, 'history-only');
  assert.equal(bare.meta.dockerfileProvided, false);
});

test('pipeline: history-only analyze of fixture g runs without an image', async () => {
  const historyJson = await readText('fixtures/history/g.json');
  const dockerfile = await readText('fixtures/dockerfiles/g.Dockerfile');
  const res = await analyze({ historyJson, dockerfile });
  assert.equal(res.mode, 'history-only');
  assert.deepEqual(res.ctx.waste, []);
  assert.deepEqual(res.ctx.junk, []);
  assert.deepEqual(res.ctx.packages.packages, []);
});

test('pipeline: analyze without a source or history rejects with NO_INPUT', async () => {
  await assert.rejects(analyze({}), { code: 'NO_INPUT' });
  await assert.rejects(analyze(), { code: 'NO_INPUT' });
  await assert.rejects(analyze({ source: null, historyJson: null }), { code: 'NO_INPUT' });
});

test('pipeline: an empty historyJson goes to the parser and fails there', async () => {
  await assert.rejects(analyze({ historyJson: '' }), { code: 'HISTORY_JSON_INVALID' });
});

test('pipeline: a pre-aborted signal rejects analyze and analyzeIndex', async () => {
  const historyJson = await readText('fixtures/history/a.json');
  const { index } = await loadImage('a');
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(analyze({ historyJson, signal: ac.signal }), (e) => e?.name === 'AbortError');
  await assert.rejects(analyzeIndex(index, { signal: ac.signal }), (e) => e?.name === 'AbortError');

  const custom = new AbortController();
  custom.abort(new Error('custom reason'));
  await assert.rejects(analyze({ historyJson, signal: custom.signal }), { message: /custom reason/ });
});

test('pipeline: analyze on a synthetic tar hashes the size-collision candidates', async (t) => {
  if (typeof crypto === 'undefined' || !crypto.subtle) t.skip('crypto.subtle is unavailable');
  const same = 'x'.repeat(300);
  const built = await buildImage({
    layers: [
      tar((b) => b.dir('app/').file('app/copy.bin', same).file('app/other.bin', 'a'.repeat(300))),
      // copy.bin: same bytes, other mode -> modified copy; other.bin: same size, other bytes.
      tar((b) => b.file('app/copy.bin', same, { mode: 0o755 }).file('app/other.bin', 'b'.repeat(300))),
    ],
  });
  const source = bytesToSource(built.tar, { name: 'synthetic.tar' });

  const res = await analyze({ source });
  assert.equal(res.mode, 'full');
  assert.equal(res.meta.hashingRan, true);
  assert.equal(res.meta.sourceName, 'synthetic.tar');
  assert.equal(res.meta.sourceBytes, built.tar.length);
  const files = res.ctx.index.files;
  const at = (layer, path) => files.find((f) => f.layer === layer && f.path === path);
  for (const path of ['app/copy.bin', 'app/other.bin']) {
    for (const layer of [0, 1]) assert.match(at(layer, path).hash, /^sha256/, `${layer}:${path} is hashed`);
  }
  assert.equal(at(0, 'app/copy.bin').hash, at(1, 'app/copy.bin').hash, 'equal content, equal hash');
  assert.notEqual(at(0, 'app/other.bin').hash, at(1, 'app/other.bin').hash, 'different content, different hash');
  assert.deepEqual(res.ctx.waste.filter((f) => f.kind === 'modified-copy').map((f) => f.proof), ['hash']);

  const unhashed = await analyze({ source, options: { hash: false } });
  assert.equal(unhashed.meta.hashingRan, false);
  assert.ok(unhashed.ctx.index.files.every((f) => f.hash === null), 'no hashes without the hash pass');
  assert.ok(!unhashed.ctx.waste.some((f) => f.proof === 'hash'));
});

// ---------------------------------------------------------------- gzipped apt history logs

const APT_STATUS = 'Package: curl\nStatus: install ok installed\nArchitecture: amd64\nVersion: 7.88\nInstalled-Size: 100\n\n';
const APT_EVENT = 'Start-Date: 2026-01-01  00:00:00\nCommandline: apt-get install -y curl\nInstall: curl:amd64 (7.88)\nEnd-Date: 2026-01-01  00:00:05\n\n';

async function aptImage(logPath, logBytes) {
  const built = await buildImage({
    layers: [tar((b) => b
      .dir('var/').dir('var/lib/').dir('var/lib/dpkg/').dir('var/log/').dir('var/log/apt/')
      .file('var/lib/dpkg/status', APT_STATUS)
      .file(logPath, logBytes))],
  });
  return bytesToSource(built.tar, { name: 'apt.tar' });
}

test('pipeline: a gzipped apt history log gives the same result as the plain history.log', async () => {
  const plain = await analyze({ source: await aptImage('var/log/apt/history.log', APT_EVENT), options: { hash: false } });
  const zipped = await analyze({ source: await aptImage('var/log/apt/history.log.1.gz', await gzip(new TextEncoder().encode(APT_EVENT))), options: { hash: false } });

  const events = zipped.ctx.packages.events;
  assert.equal(events.length, 1, 'the compressed log yields its event');
  assert.equal(events[0].commandLine, 'apt-get install -y curl');
  assert.deepEqual(events[0].installed, ['curl']);
  assert.equal(events[0].changeLayer, 0);
  assert.deepEqual(events, plain.ctx.packages.events, 'same events as the uncompressed log');
  assert.ok(!zipped.warnings.some((w) => /^APT_LOG_GZIP/.test(w.code)), 'no gzip warning');
  assert.ok(!zipped.warnings.some((w) => w.code === 'APT_LOG_GZIP'), 'the log is not skipped as compressed');
});

test('pipeline: a corrupt gzipped apt history log warns APT_LOG_GZIP_FAILED and the run completes', async () => {
  const good = await gzip(new TextEncoder().encode(APT_EVENT));
  const bad = good.slice(0, 10).map((x, i) => (i < 2 ? x : x ^ 0xff)); // keep the magic, break the stream
  const res = await analyze({ source: await aptImage('var/log/apt/history.log.1.gz', bad), options: { hash: false } });
  assert.equal(res.mode, 'full');
  const w = res.warnings.filter((x) => x.code === 'APT_LOG_GZIP_FAILED');
  assert.equal(w.length, 1);
  assert.equal(w[0].details.path, 'var/log/apt/history.log.1.gz');
  assert.deepEqual(res.ctx.packages.events, [], 'no events from an unreadable log');
  assert.ok(res.ctx.packages.packages.some((p) => p.name === 'curl'), 'the dpkg status is still read');
});
