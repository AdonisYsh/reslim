import { test, assert } from './runner.js';
import { indexImage, hashEntries, matchesCapture, normalizePath, layerDecompressor, registerLayerDecompressor, unregisterLayerDecompressor } from '../engine/image-reader.js';
import { TarBuilder, buildImage, buildArchive, gzip, sha256Hex, concatBytes, headerBlock, putOctal, padded } from './helpers/tar-builder.js';
import { buildElf, SAMPLE_SECTIONS } from './helpers/elf-builder.js';
import { analyze } from '../engine/pipeline.js';
import { buildReport } from '../engine/report.js';
import { bytesToSource } from './helpers/source.js';

const enc = new TextEncoder();
const MiB = 1024 * 1024;

function tar(fn, format = 'pax') {
  const tb = new TarBuilder({ format });
  fn(tb);
  return tb.bytes();
}

const listing = (index) => index.files.map((f) => `${f.layer}:${f.ordinal}:${f.type}:${f.path}`);
const codes = (index) => index.warnings.map((w) => w.code);

const HISTORY_5 = [
  { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:abc in / ' },
  { created: '2026-01-01T00:00:01Z', created_by: '/bin/sh -c #(nop)  CMD ["sh"]', empty_layer: true },
  { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c apk add x # buildkit', comment: 'buildkit.dockerfile.v0' },
  { created: '2026-01-02T00:00:01Z', created_by: 'ENV A=b', comment: 'buildkit.dockerfile.v0', empty_layer: true },
  { created: '2026-01-02T00:00:02Z', created_by: 'COPY . . # buildkit', comment: 'buildkit.dockerfile.v0' },
];

function threeLayers() {
  return [
    tar((t) => t.dir('./').dir('etc/').file('etc/os-release', 'ID=test\n').dir('bin/').file('bin/sh', 'x'.repeat(2000), { mode: 0o755 })),
    tar((t) => t.file('etc/motd', 'hello\n').whiteout('bin/sh')),
    tar((t) => t.dir('app/').file('app/main.js', 'console.log(1)\n', { uid: 1000, gid: 1000 })),
  ];
}

/** Orders layers so that their gzip blob digests are descending, i.e. the reverse of docker save's order. */
async function reverseDigestOrder(layers) {
  const blobs = await Promise.all(layers.map(gzip));
  const digests = await Promise.all(blobs.map(sha256Hex));
  const order = layers.map((_, i) => i).sort((a, b) => (digests[a] < digests[b] ? 1 : -1));
  return { layers: order.map((i) => layers[i]), blobs: Object.fromEntries(order.map((i, k) => [k, blobs[i]])) };
}

test('image-reader: Docker 29 archive (digest-ordered blobs, metadata last, attestation) keeps layer order', async () => {
  const { layers, blobs } = await reverseDigestOrder(threeLayers());
  const built = await buildImage({
    layers, blobs, history: HISTORY_5, attestation: true, repoTags: ['demo/app:1', 'demo/app:latest'],
    config: { config: { Cmd: ['node', 'x.js'], Entrypoint: null, Env: ['A=b'], WorkingDir: '/app', User: 'node' } },
  });
  const source = bytesToSource(built.tar, { chunkSize: 1000 });
  const index = await indexImage(source, {});

  assert.equal(index.schemaVersion, 1);
  assert.equal(index.sourceKind, 'tar');
  assert.equal(index.layout, 'oci');
  assert.equal(index.imageId, built.configDigest);
  assert.deepEqual(index.repoTags, ['demo/app:1', 'demo/app:latest']);
  assert.equal(index.architecture, 'amd64');
  assert.equal(index.os, 'linux');
  assert.deepEqual(index.config, { cmd: ['node', 'x.js'], entrypoint: null, workingDir: '/app', user: 'node', env: ['A=b'], shell: null });
  assert.deepEqual(codes(index), []);

  assert.equal(index.layers.length, 3);
  const blobOrder = [...built.blobDigests].sort();
  assert.notEqual(blobOrder.join(), built.blobDigests.join(), 'the archive stores blobs out of layer order');
  index.layers.forEach((l, i) => {
    assert.equal(l.index, i);
    assert.equal(l.diffId, built.diffIds[i]);
    assert.equal(l.blobDigest, built.blobDigests[i]);
    assert.equal(l.blobPath, `blobs/sha256/${built.blobDigests[i].slice(7)}`);
    assert.equal(l.blobLength, blobs[i].length);
    assert.deepEqual(built.tar.subarray(l.blobOffset, l.blobOffset + l.blobLength), blobs[i]);
    assert.equal(l.compression, 'gzip');
    assert.equal(l.tarBytes, layers[i].length);
    assert.equal(l.sizePrecision, 'exact');
  });
  assert.deepEqual(index.layers.map((l) => l.history), [0, 2, 4]);
  assert.deepEqual(index.history.map((h) => [h.index, h.emptyLayer, h.layer]),
    [[0, false, 0], [1, true, null], [2, false, 1], [3, true, null], [4, false, 2]]);
  assert.deepEqual(index.history[2], {
    index: 2, created: '2026-01-02T00:00:00Z', createdBy: 'RUN /bin/sh -c apk add x # buildkit',
    emptyLayer: false, comment: 'buildkit.dockerfile.v0', layer: 1,
  });
  assert.equal(index.history[0].comment, null);

  const perLayer = index.layers.map((l) => index.files.slice(l.fileStart, l.fileEnd).map((f) => f.path));
  assert.equal(index.layers[0].fileStart, 0);
  assert.equal(index.layers[2].fileEnd, index.files.length);
  for (let i = 1; i < 3; i++) assert.equal(index.layers[i].fileStart, index.layers[i - 1].fileEnd);
  index.layers.forEach((l) => {
    const files = index.files.slice(l.fileStart, l.fileEnd);
    assert.ok(files.every((f) => f.layer === l.index));
    assert.equal(l.contentBytes, files.filter((f) => f.type === 'file').reduce((n, f) => n + f.size, 0));
  });
  assert.ok(perLayer.flat().includes('app/main.js'));
  assert.deepEqual(index.captured, []);
  assert.deepEqual(index.dpkgSummaries, []);
});

test('image-reader: legacy layout with uncompressed layer.tar and a symlinked duplicate layer', async () => {
  const base = tar((t) => t.dir('./').dir('usr/').file('usr/a', 'aaaa'), 'gnu');
  const mid = tar((t) => t.file('usr/b', 'bb'), 'gnu');
  const built = await buildImage({ layout: 'legacy', layers: [base, mid, base], symlinkDuplicates: true });
  const index = await indexImage(bytesToSource(built.tar), {});
  assert.equal(index.layout, 'legacy');
  assert.equal(index.imageId, built.configDigest);
  assert.deepEqual(index.repoTags, ['test/image:latest']);
  assert.deepEqual(index.layers.map((l) => [l.compression, l.blobDigest, l.tarBytes]),
    [['none', null, base.length], ['none', null, mid.length], ['none', null, base.length]]);
  assert.equal(index.layers[2].blobOffset, index.layers[0].blobOffset);
  assert.equal(index.layers[2].blobPath, built.layerPaths[0]);
  assert.equal(index.layers[0].blobPath, built.layerPaths[0]);
  assert.deepEqual(listing(index), [
    '0:1:dir:usr', '0:2:file:usr/a',
    '1:0:file:usr/b',
    '2:1:dir:usr', '2:2:file:usr/a',
  ]);
  assert.deepEqual(codes(index), []);
});

test('image-reader: OCI-only layout, and metadata before the blobs, give the same index', async () => {
  const layers = threeLayers();
  const last = await buildImage({ layout: 'oci', layers, repoTags: ['registry.example/team/app:2'] });
  const first = await buildImage({ layout: 'oci', layers, repoTags: ['registry.example/team/app:2'], metadataFirst: true });
  const a = await indexImage(bytesToSource(last.tar), {});
  const b = await indexImage(bytesToSource(first.tar), {});
  assert.equal(a.layout, 'oci');
  assert.deepEqual(a.repoTags, ['registry.example/team/app:2']);
  const strip = (index) => ({ ...index, layers: index.layers.map(({ blobOffset, ...rest }) => rest) });
  assert.deepEqual(strip(a), strip(b));
  assert.notEqual(a.layers[0].blobOffset, b.layers[0].blobOffset);

  const hub = await buildImage({ layout: 'oci', layers, repoTags: ['library-less:1'] });
  assert.deepEqual((await indexImage(bytesToSource(hub.tar), {})).repoTags, ['library-less:1']);
});

test('image-reader: whiteouts, opaque markers, AUFS metadata and the root entry', async () => {
  const layer = tar((t) => t
    .dir('./')                                  // 0 root: dropped
    .whiteout('etc/hosts')                      // 1
    .opaque('var/cache')                        // 2
    .opaque('')                                 // 3 opaque at the image root
    .whiteout('tmp')                            // 4 root-level whiteout
    .dir('.wh..wh.plnk/')                       // 5 AUFS: dropped
    .file('.wh..wh.plnk/123.456', 'x')          // 6 a file under it: containerd extracts it
    .file('.wh..wh.aufs', '')                   // 7 AUFS: dropped
    .file('x/.wh.y', '')                        // 8 a whiteout written as an empty file
    .dir('opt/.wh.gone/')                       // 9 whiteout of a directory, written as a dir entry
    .file('usr/bin/not.wh.file', 'ok')          // 10 ordinary
    .file('./srv//data/./f', 'f'));             // 11 normalized
  const built = await buildImage({ layers: [layer] });
  const index = await indexImage(bytesToSource(built.tar), {});
  assert.deepEqual(listing(index), [
    '0:1:whiteout:etc/hosts',
    '0:2:opaque:var/cache',
    '0:3:opaque:',
    '0:4:whiteout:tmp',
    '0:6:file:.wh..wh.plnk/123.456',
    '0:8:whiteout:x/y',
    '0:9:whiteout:opt/gone',
    '0:10:file:usr/bin/not.wh.file',
    '0:11:file:srv/data/f',
  ]);
  const wo = index.files[0];
  assert.deepEqual([wo.size, wo.linkTarget, wo.hash, wo.elf], [0, null, null, null]);
  assert.deepEqual(codes(index), ['AUFS_PLINK_IGNORED']);
  assert.equal(index.warnings[0].details.count, 2);
  assert.equal(index.warnings[0].details.bytes, 0);
  assert.equal(index.warnings[0].severity, 'info');
  assert.equal(index.warnings[0].module, 'image-reader');
  assert.equal(index.layers[0].contentBytes, 1 + 2 + 1);
  assert.equal(index.layers[0].markerBytes, 0);
});

// The security probe's two layers: a 5 MiB file under `visible-dir` and the same file under
// `.wh..wh.plnk`. containerd tests only base names, so both are ordinary files.
function probeLayer(dirName) {
  return tar((t) => t
    .dir('app/')
    .file('app/small.txt', 'hello\n')
    .dir(`app/${dirName}/`)
    .file(`app/${dirName}/payload.bin`, new Uint8Array(5 * MiB).fill(0x41)), 'ustar');
}

test('image-reader: a file under a .wh..wh. directory is counted and indexed like any other', async () => {
  const read = async (dirName) => indexImage(bytesToSource((await buildImage({ layers: [probeLayer(dirName)] })).tar), {});
  const control = await read('visible-dir');
  const aufs = await read('.wh..wh.plnk');
  assert.equal(control.layers[0].contentBytes, 5 * MiB + 6);
  assert.equal(aufs.layers[0].contentBytes, 5 * MiB + 6);
  assert.deepEqual(listing(aufs), ['0:0:dir:app', '0:1:file:app/small.txt', '0:2:whiteout:app/.wh.plnk', '0:3:file:app/.wh..wh.plnk/payload.bin']);
  assert.equal(aufs.files[3].size, 5 * MiB);
  assert.deepEqual(codes(aufs), []);
  assert.deepEqual(codes(control), []);
});

test('image-reader: AUFS root metadata follows containerd; its data is counted', async () => {
  const layer = tar((t) => t
    .file('.wh..wh.aufs', 'abc')                // 0 AUFS metadata: dropped, 3 bytes counted
    .dir('.wh..wh.plnk/')                       // 1 AUFS metadata: dropped
    .file('.wh..wh.plnk/123.456', 'linked!')    // 2 containerd extracts it: visible
    .dir('.wh..wh.orph/')                       // 3 AUFS metadata: dropped
    .hardlink('usr/bin/tool', '.wh..wh.plnk/123.456') // 4 its target is in the layer
    .dir('sub/.wh..wh.plnk/')                   // 5 not at the root: a whiteout of sub/.wh.plnk
    .file('sub/.wh..wh.aufs', 'zz'));           // 6 not at the root: a whiteout carrying data
  const index = await indexImage(bytesToSource((await buildImage({ layers: [layer] })).tar), {});
  assert.deepEqual(listing(index), [
    '0:2:file:.wh..wh.plnk/123.456',
    '0:4:hardlink:usr/bin/tool',
    '0:5:whiteout:sub/.wh.plnk',
    '0:6:whiteout:sub/.wh.aufs',
  ]);
  assert.equal(index.layers[0].contentBytes, 3 + 7 + 2);
  assert.equal(index.layers[0].markerBytes, 3 + 2);
  assert.deepEqual(codes(index), ['AUFS_PLINK_IGNORED', 'WHITEOUT_INVALID']);
  const [aufs, marker] = index.warnings;
  assert.deepEqual([aufs.severity, aufs.details.count, aufs.details.bytes, aufs.details.examples],
    ['warn', 3, 3, ['.wh..wh.aufs', '.wh..wh.plnk', '.wh..wh.orph']]);
  assert.deepEqual([marker.details.count, marker.details.bytes, marker.details.examples], [1, 2, ['sub/.wh..wh.aufs']]);
});

test('image-reader: data in a whiteout, an opaque marker or the root entry is counted as markerBytes', async () => {
  const layer = tar((t) => t
    .file('etc/.wh.hosts', 'bbbbb')             // 0 whiteout with 5 bytes
    .file('var/.wh..wh..opq', 'cccccc')         // 1 opaque with 6 bytes
    .file('.', 'ddddddd')                       // 2 a regular file at the root: dropped, 7 bytes
    .file('ok', 'e'), 'ustar');                 // 3 ordinary
  const index = await indexImage(bytesToSource((await buildImage({ layers: [layer] })).tar), {});
  assert.deepEqual(listing(index), ['0:0:whiteout:etc/hosts', '0:1:opaque:var', '0:3:file:ok']);
  assert.equal(index.layers[0].contentBytes, 5 + 6 + 7 + 1);
  assert.equal(index.layers[0].markerBytes, 5 + 6 + 7);
  assert.deepEqual(index.files.map((f) => f.size), [0, 0, 1]);
  assert.deepEqual(codes(index), ['WHITEOUT_INVALID']);
  const [marker] = index.warnings;
  assert.deepEqual([marker.severity, marker.details.count, marker.details.bytes, marker.details.examples],
    ['warn', 3, 18, ['etc/.wh.hosts', 'var/.wh..wh..opq', '.']]);
});

test('image-reader: a whiteout of no name, "." or ".." stops the run, as it stops containerd', async () => {
  for (const name of ['.wh.', 'x/.wh.', 'x/y/.wh..', '.wh..', 'x/.wh...', '.wh...']) {
    for (const body of ['', 'data']) {
      const layer = tar((t) => t.file('ok', 'e').file(name, body).file('after', 'f'), 'ustar');
      const built = await buildImage({ layers: [layer] });
      const err = await indexImage(bytesToSource(built.tar), {}).then(() => null, (e) => e);
      assert.equal(err?.name, 'EngineError', name);
      assert.equal(err.code, 'WHITEOUT_NAME_INVALID', name);
      assert.equal(err.details.layer, 0);
      assert.equal(err.details.name, name);
      assert.equal(err.details.offset, 512 * 2);
    }
  }
  // Names that only look alike are ordinary whiteouts.
  const layer = tar((t) => t.whiteout('x/....').whiteout('x/.a').whiteout('x/..b'), 'ustar');
  const index = await indexImage(bytesToSource((await buildImage({ layers: [layer] })).tar), {});
  assert.deepEqual(listing(index), ['0:0:whiteout:x/....', '0:1:whiteout:x/.a', '0:2:whiteout:x/..b']);
});

test('image-reader: visible + waste + markerBytes = content, in each layer and in the totals', async () => {
  const layers = [
    tar((t) => t
      .file('.wh..wh.aufs', 'abc')              // AUFS metadata with 3 bytes
      .file('app/a', 'a'.repeat(100))
      .file('app/b', 'b'.repeat(200))
      .file('app/.wh.ghost', 'gg')              // a whiteout carrying 2 bytes
      .file('.', 'rrrr'), 'ustar'),             // the root entry carrying 4 bytes
    tar((t) => t
      .file('app/.wh.a', '')                    // hides app/a: 100 bytes of waste
      .file('var/.wh..wh..opq', 'oooooo')       // an opaque marker carrying 6 bytes
      .file('app/c', 'c'.repeat(50)), 'ustar'),
  ];
  const built = await buildImage({ layers });
  const { report } = buildReport(await analyze({ source: bytesToSource(built.tar) }), { now: new Date(0) });
  const t = report.totals;
  assert.deepEqual(report.layers.map((l) => [l.contentBytes, l.markerBytes, l.wastedHere]), [[309, 9, 100], [56, 6, 0]]);
  assert.deepEqual([t.contentBytes, t.visibleBytes, t.wasteBytes, t.markerBytes], [365, 250, 100, 15]);
  assert.equal(t.visibleBytes + t.wasteBytes + t.markerBytes, t.contentBytes);
});

test('image-reader: entry fields, link targets, sparse files and missing hard link targets', async () => {
  const sparseData = enc.encode('DATA');
  const sparse = concatBytes([
    headerBlock({
      name: 'var/sparse.img', typeflag: 'S', size: sparseData.length, magic: 'gnu',
      mutate(b) {
        putOctal(b, 386, 12, 100);
        putOctal(b, 398, 12, 4);
        putOctal(b, 483, 12, 1000);
      },
    }),
    padded(sparseData),
  ]);
  const layer = concatBytes([
    tar((t) => t
      .file('usr/bin/su', 'su', { mode: 0o104755, uid: 0, gid: 0, mtime: 1700000000.9 })
      .symlink('usr/lib/libx.so', '../lib64/libx.so.1')
      .hardlink('usr/bin/su2', './usr/bin/su')
      .hardlink('usr/bin/ghost', 'usr/bin/missing')
      .entry({ name: 'dev/null', type: '3', mode: 0o666 })
      .entry({ name: 'dev/loop0', type: '4' })
      .entry({ name: 'run/pipe', type: '6' })
      .dir('home/user/', { uid: 1000, gid: 1000, mode: 0o2750 })
      .entry({ name: 'opt/contig', type: '7', data: 'seven' })).subarray(0, -1024),
    sparse,
    new Uint8Array(1024),
  ]);
  const built = await buildImage({ layers: [layer], gzip: false });
  const index = await indexImage(bytesToSource(built.tar), {});
  const f = Object.fromEntries(index.files.map((e) => [e.path, e]));
  assert.deepEqual(f['usr/bin/su'], {
    layer: 0, ordinal: 0, path: 'usr/bin/su', type: 'file', size: 2, mode: 0o4755, uid: 0, gid: 0,
    mtime: 1700000000, linkTarget: null, hash: null, elf: null,
  });
  assert.equal(f['usr/lib/libx.so'].linkTarget, '../lib64/libx.so.1');
  assert.equal(f['usr/lib/libx.so'].type, 'symlink');
  assert.deepEqual([f['usr/bin/su2'].type, f['usr/bin/su2'].linkTarget, f['usr/bin/su2'].size], ['hardlink', 'usr/bin/su', 0]);
  assert.deepEqual(['dev/null', 'dev/loop0', 'run/pipe', 'home/user', 'opt/contig'].map((p) => [f[p].type, f[p].size]),
    [['char', 0], ['block', 0], ['fifo', 0], ['dir', 0], ['file', 5]]);
  assert.equal(f['home/user'].mode, 0o2750);
  assert.deepEqual([f['var/sparse.img'].type, f['var/sparse.img'].size], ['file', 1000]);
  assert.equal(index.layers[0].contentBytes, 2 + 5 + 1000);
  assert.equal(index.layers[0].compression, 'none');
  assert.equal(index.layers[0].blobDigest, built.blobDigests[0]);
  assert.deepEqual(codes(index), ['SPARSE_ENTRY', 'HARDLINK_TARGET_MISSING']);
  assert.deepEqual(index.warnings[1].details.examples, ['usr/bin/ghost']);
});

test('image-reader: capture patterns are exact', () => {
  const yes = [
    'var/lib/dpkg/status', 'var/lib/dpkg/info/libc6:amd64.list', 'var/lib/dpkg/info/bash.list',
    'lib/apk/db/installed', 'etc/apk/world',
    'usr/lib/python3/dist-packages/six-1.16.dist-info/RECORD',
    'usr/local/lib/python3.13/site-packages/flask-3.1.dist-info/RECORD', 'site-packages/x.dist-info/RECORD',
    'usr/src/app/node_modules/express/package.json', 'node_modules/@types/node/package.json',
    'a/node_modules/b/node_modules/c/package.json', 'usr/src/app/node_modules/.package-lock.json',
    'node_modules/.package-lock.json', 'usr/src/app/package.json', 'package.json', 'usr/src/app/package-lock.json',
    'var/log/apt/history.log', 'var/log/apt/history.log.1.gz',
    'usr/lib/python3/dist-packages/six-1.16.dist-info/METADATA', 'pyproject.toml', 'app/backend/pyproject.toml',
  ];
  const no = [
    'var/lib/dpkg/status-old', 'var/lib/dpkg/info/bash.md5sums', 'var/lib/dpkg/info/sub/x.list', 'etc/var/lib/dpkg/status',
    'lib/apk/db/scripts.tar', 'usr/lib/python3/site-packages/six/RECORD', 'x/site-packages/a/b.dist-info/RECORD',
    'usr/lib/python3/six-1.16.dist-info/METADATA', 'node_modules/express/lib/package.json',
    'app/.venv/lib/python3.12/site-packages/foo/pyproject.toml', 'node_modules/x/pyproject.toml', 'app/pyproject.toml.bak',
    'node_modules/package.json', 'node_modules/express/node_modules/package-lock.json', 'app/.package-lock.json',
    'var/log/apt/term.log', 'var/log/apt/history.log1', 'var/log/dpkg.log', 'var/log/dpkg.log.1', 'usr/src/app/package.json5',
    'node_modules/@scope/package.json.bak',
  ];
  for (const p of yes) assert.ok(matchesCapture(p), `should capture ${p}`);
  for (const p of no) assert.ok(!matchesCapture(p), `should not capture ${p}`);
});

const status = (...names) => names.map((n) => `Package: ${n}\nStatus: install ok installed\nVersion: 1\n`).join('\n');

test('image-reader: onCapture order, highest-layer retention and one dpkg summary per layer', async () => {
  const layers = [
    tar((t) => t
      .file('var/lib/dpkg/status', status('a', 'b'))
      .file('etc/passwd', 'root:x:0:0\n')
      .file('var/lib/dpkg/info/a.list', '/usr/bin/a\n')
      .file('usr/src/app/package.json', '{"v":1}')
      .file('var/log/apt/history.log', 'Start-Date: x\n')),
    tar((t) => t
      .file('var/lib/dpkg/status', status('a', 'b', 'c'))
      .file('var/lib/dpkg/info/c.list', '/usr/bin/c\n')
      .file('usr/src/app/node_modules/x/package.json', '{"name":"x"}')),
    tar((t) => t.file('usr/src/app/package.json', '{"v":2}').whiteout('var/log/apt/history.log')),
  ];
  const built = await buildImage({ layers });
  const events = [];
  const index = await indexImage(bytesToSource(built.tar), {}, {
    onCapture: (c) => events.push({ ...c, text: new TextDecoder().decode(c.bytes) }),
  });
  assert.deepEqual(events.map((e) => [e.layer, e.path, e.file, e.truncated]), [
    [0, 'var/lib/dpkg/status', 0, false],
    [0, 'var/lib/dpkg/info/a.list', 2, false],
    [0, 'usr/src/app/package.json', 3, false],
    [0, 'var/log/apt/history.log', 4, false],
    [1, 'var/lib/dpkg/status', 5, false],
    [1, 'var/lib/dpkg/info/c.list', 6, false],
    [1, 'usr/src/app/node_modules/x/package.json', 7, false],
    [2, 'usr/src/app/package.json', 8, false],
  ]);
  for (const e of events) assert.equal(index.files[e.file].path, e.path);
  assert.equal(events[2].text, '{"v":1}');

  assert.deepEqual(index.captured.map((c) => [c.layer, c.path, c.file, new TextDecoder().decode(c.bytes)]), [
    [0, 'var/lib/dpkg/info/a.list', 2, '/usr/bin/a\n'],
    [0, 'var/log/apt/history.log', 4, 'Start-Date: x\n'],
    [1, 'var/lib/dpkg/status', 5, status('a', 'b', 'c')],
    [1, 'var/lib/dpkg/info/c.list', 6, '/usr/bin/c\n'],
    [1, 'usr/src/app/node_modules/x/package.json', 7, '{"name":"x"}'],
    [2, 'usr/src/app/package.json', 8, '{"v":2}'],
  ]);
  assert.deepEqual(index.dpkgSummaries.map((s) => [s.layer, s.entries.map((e) => e.name)]),
    [[0, ['a', 'b']], [1, ['a', 'b', 'c']]]);
  assert.deepEqual(index.dpkgSummaries[0].entries[0],
    { name: 'a', arch: null, version: '1', installedSizeKb: null, state: 'installed' });
  assert.deepEqual(codes(index), []);
});

test('image-reader: capture limits truncate, release lowest layers first, and keep dpkg summaries', async () => {
  const pad = (s, n) => s + ' '.repeat(n - s.length);
  const layers = [
    tar((t) => t.file('var/lib/dpkg/status', pad(status('a'), 120))),
    tar((t) => t.file('etc/apk/world', pad('curl\n', 120)).file('lib/apk/db/installed', 'P:curl\n'.repeat(40))),
    tar((t) => t.file('var/lib/dpkg/status', pad(status('a', 'b'), 120))),
  ];
  const built = await buildImage({ layers });
  const seen = [];
  const index = await indexImage(bytesToSource(built.tar), { captureTotalLimit: 270, captureFileLimit: 150 }, {
    onCapture: (c) => seen.push([c.path, c.layer, c.bytes.length, c.truncated]),
  });
  assert.deepEqual(seen, [
    ['var/lib/dpkg/status', 0, 120, false],
    ['etc/apk/world', 1, 120, false],
    ['lib/apk/db/installed', 1, 150, true],
    ['var/lib/dpkg/status', 2, 120, false],
  ]);
  assert.deepEqual(index.captured.map((c) => [c.path, c.layer, c.bytes.length, c.truncated]), [
    ['lib/apk/db/installed', 1, 150, true],
    ['var/lib/dpkg/status', 2, 120, false],
  ]);
  assert.deepEqual(index.dpkgSummaries.map((s) => [s.layer, s.entries.length]), [[0, 1], [2, 2]]);
  const w = index.warnings.find((x) => x.code === 'CAPTURE_BUDGET_EXCEEDED');
  assert.ok(w, 'CAPTURE_BUDGET_EXCEEDED emitted');
  assert.deepEqual(w.details.dropped.map((d) => [d.path, d.layer]),
    [['var/lib/dpkg/status', 0], ['etc/apk/world', 1]]);
  assert.equal(w.details.droppedCount, 2);
});

test('image-reader: ELF files get ElfInfo, others do not, and elfTotalLimit marks later ones truncated', async () => {
  const elf = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  const layer = tar((t) => t
    .file('usr/bin/tool', elf, { mode: 0o755 })
    .file('usr/bin/script', '#!/bin/sh\n')
    .file('usr/bin/tiny', new Uint8Array([0x7f, 0x45, 0x4c]))
    .file('usr/lib/other.so', elf)
    .file('var/lib/dpkg/status', status('z')));
  const built = await buildImage({ layers: [layer] });
  const index = await indexImage(bytesToSource(built.tar, { chunkSize: 7 }), {});
  const byPath = Object.fromEntries(index.files.map((f) => [f.path, f]));
  assert.equal(byPath['usr/bin/tool'].elf.namesKnown, true);
  assert.deepEqual(byPath['usr/bin/tool'].elf.sections.map((s) => s.name).slice(1, 3), ['.text', '.bss']);
  assert.equal(byPath['usr/bin/script'].elf, null);
  assert.equal(byPath['usr/bin/tiny'].elf, null);
  assert.equal(index.dpkgSummaries.length, 1, 'captures after ELF files still work');

  const limited = await indexImage(bytesToSource(built.tar), { elfTotalLimit: 100 });
  const lp = Object.fromEntries(limited.files.map((f) => [f.path, f]));
  assert.equal(lp['usr/bin/tool'].elf.truncated, false);
  assert.deepEqual([lp['usr/lib/other.so'].elf.truncated, lp['usr/lib/other.so'].elf.sections], [true, []]);
  assert.equal(lp['usr/lib/other.so'].elf.class, 64);
  assert.deepEqual(codes(limited), ['ELF_BUDGET_EXCEEDED']);
});

/** Content that is identical in chunks 1.. but differs in chunk 0 when `tag` differs. */
function bigContent(size, tag, seed = 7) {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  out.set(enc.encode(tag), 10);
  return out;
}

async function compositeHash(bytes) {
  const digests = [];
  for (let i = 0; i < Math.max(bytes.length, 1); i += 4 * MiB) {
    digests.push(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.subarray(i, i + 4 * MiB))));
  }
  return { complete: `sha256c4:${await sha256Hex(concatBytes(digests))}`, partial: `sha256c4p1:${[...digests[0]].map((b) => b.toString(16).padStart(2, '0')).join('')}` };
}

test('image-reader: hashEntries re-reads by blob offset, stops at a unique first chunk, and skips other layers', async () => {
  const size = 9 * MiB + 5;
  const same = bigContent(size, 'AAAA');
  const other = bigContent(size, 'BBBB');
  const layers = [
    tar((t) => t.file('data/big.bin', same).file('data/small.txt', 'hello').file('data/x', 'x')),
    tar((t) => t.file('data/big.bin', same, { uid: 1000 }).file('data/small.txt', 'hello', { mode: 0o600 })),
    tar((t) => t.file('data/big.bin', other).file('data/after', 'tail'.repeat(1000))),
    tar((t) => t.file('data/unrelated.bin', bigContent(MiB, 'C'))),
  ];
  const built = await buildImage({ layers, gzip: false });
  const source = bytesToSource(built.tar, { chunkSize: 256 * 1024 });
  const index = await indexImage(source, { hash: true });
  const find = (layer, path) => index.files.findIndex((f) => f.layer === layer && f.path === path);
  const files = [find(0, 'data/big.bin'), find(1, 'data/big.bin'), find(2, 'data/big.bin'),
    find(0, 'data/small.txt'), find(1, 'data/small.txt'), find(1, 'data/big.bin')];

  source.opened.length = 0;
  const progress = [];
  const results = await hashEntries(source, index, files, (p) => progress.push(p));
  const want = await compositeHash(same);
  const wantOther = await compositeHash(other);
  const small = `sha256c4:${await sha256Hex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('hello'))))}`;
  assert.deepEqual(results, [
    { file: files[0], hash: want.complete },
    { file: files[1], hash: want.complete },
    { file: files[2], hash: wantOther.partial },
    { file: files[3], hash: small },
    { file: files[4], hash: small },
  ]);
  assert.deepEqual(results.warnings, []);
  assert.ok(want.complete !== wantOther.partial && !want.complete.startsWith('sha256c4p1:'));

  const opened = source.opened.map((o) => o.start);
  assert.deepEqual(opened, [0, 1, 2].map((l) => index.layers[l].blobOffset), 'only layers with candidates are opened');
  const pulledL2 = source.opened[2].pulled;
  assert.ok(pulledL2 < 5 * MiB, `layer 2 stopped after the first chunk (pulled ${pulledL2})`);
  assert.ok(source.opened[0].pulled > 9 * MiB, 'layer 0 had to be read in full');
  assert.ok(progress.length > 0 && progress.every((p) => p.phase === 'hash'));
});

test('image-reader: a group whose first chunks all differ reports only partial hashes', async () => {
  const size = 5 * MiB;
  const a = bigContent(size, 'one');
  const b = bigContent(size, 'two');
  const built = await buildImage({ layers: [tar((t) => t.file('f', a)), tar((t) => t.file('f', b))] });
  const source = bytesToSource(built.tar);
  const index = await indexImage(source, {});
  const results = await hashEntries(source, index, [0, 1]);
  assert.deepEqual(results.map((r) => r.hash), [(await compositeHash(a)).partial, (await compositeHash(b)).partial]);
});

test('image-reader: hashEntries reports HASH_FAILED for entries it cannot hash', async () => {
  const built = await buildImage({ layers: [tar((t) => t.dir('d/').file('d/f', 'content'))] });
  const source = bytesToSource(built.tar);
  const index = await indexImage(source, {});
  const moved = { ...index, files: index.files.map((f) => ({ ...f })) };
  moved.files[1].ordinal = 7;
  const results = await hashEntries(source, moved, [0, 1, 99]);
  assert.deepEqual(results.map((r) => r.hash), [null, null, null]);
  assert.deepEqual(results.warnings.map((w) => [w.code, w.details.file]),
    [['HASH_FAILED', 0], ['HASH_FAILED', 99], ['HASH_FAILED', 1]]);
});

test('image-reader: MULTI_IMAGE_TAR only when more than one complete image is present', async () => {
  const one = { layers: [tar((t) => t.file('a', '1'))], repoTags: ['one:1'] };
  const two = { layers: [tar((t) => t.file('b', '2'))], repoTags: ['two:1'] };
  const both = await buildArchive([one, two]);
  const err = await assert.rejects(indexImage(bytesToSource(both.tar), {}), { code: 'MULTI_IMAGE_TAR' });
  assert.equal(err.details.images.length, 2);

  const legacyBoth = await buildArchive([one, two], { layout: 'legacy' });
  await assert.rejects(indexImage(bytesToSource(legacyBoth.tar), {}), { code: 'MULTI_IMAGE_TAR' });

  const sameTwice = await buildArchive([one, { ...one, repoTags: ['one:alias'] }], { layout: 'legacy' });
  const merged = await indexImage(bytesToSource(sameTwice.tar), {});
  assert.deepEqual(merged.repoTags, ['one:1', 'one:alias']);

  for (const layout of ['docker', 'oci']) {
    const absent = await buildArchive([
      { ...one, attestation: true },
      { ...two, platform: { architecture: 'arm64', os: 'linux' }, omit: ['config', 'layer:0'] },
    ], { layout });
    const index = await indexImage(bytesToSource(absent.tar), {});
    assert.equal(index.imageId, absent.images[0].configDigest, layout);
    assert.equal(index.layers.length, 1);
  }

  const partial = await buildArchive([one, { ...two, omit: ['layer:0'] }]);
  assert.equal((await indexImage(bytesToSource(partial.tar), {})).imageId, partial.images[0].configDigest);
});

test('image-reader: an attestation saved by the containerd store is not a second image', async () => {
  const layer = tar((t) => t.file('a', 'a'));
  for (const attestation of ['containerd', 'subject', 'bare']) {
    for (const layout of ['docker', 'oci']) {
      const built = await buildArchive([{ layers: [layer], repoTags: ['alpine:3.20'], attestation }], { layout });
      const index = await indexImage(bytesToSource(built.tar), {});
      assert.equal(index.imageId, built.images[0].configDigest, `${attestation} ${layout}`);
    }
  }
});

test('image-reader: zstd and unknown layer encodings stop before any layer is read', async () => {
  const big = tar((t) => t.file('big', bigContent(64 * 1024, 'z')));
  const zstd = concatBytes([new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]), new Uint8Array(600).fill(1)]);
  const built = await buildImage({
    layers: [big, tar((t) => t.file('b', 'b'))],
    blobs: { 1: zstd },
    layerMediaType: 'application/vnd.oci.image.layer.v1.tar+zstd',
  });
  const source = bytesToSource(built.tar);
  // The registry is process-wide (the CLI registers zstd); this test is about an environment without it.
  const registered = layerDecompressor('zstd');
  unregisterLayerDecompressor('zstd');
  let err;
  try {
    err = await assert.rejects(indexImage(source, {}),
      { code: 'UNSUPPORTED_LAYER_ENCODING', message: /zstd-compressed, which this environment cannot inflate/ });
  } finally {
    if (registered) registerLayerDecompressor('zstd', registered);
  }
  assert.deepEqual([err.details.magic, err.details.layer], ['28b52ffd', 1]);
  const fullReads = source.opened.filter((o) => o.end - o.start > 64 * 1024);
  assert.deepEqual(fullReads, [], 'no layer blob was streamed');

  const weird = await buildImage({ layers: [tar((t) => t.file('a', 'a'))], blobs: { 0: new Uint8Array(700).fill(0x42) } });
  await assert.rejects(indexImage(bytesToSource(weird.tar), {}),
    { code: 'UNSUPPORTED_LAYER_ENCODING', message: /neither a tar nor gzip/ });
});

/** A hand-laid docker-save archive whose layer and config sit under names too long for a plain header. */
async function longNamedImage(format, { padPax = 0 } = {}) {
  const layer = tar((t) => t.file('etc/os-release', 'ID=long\n'));
  const diffId = await sha256Hex(layer);
  const config = enc.encode(JSON.stringify({
    architecture: 'amd64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [`sha256:${diffId}`] },
    history: [{ created: '2026-01-01T00:00:00Z', created_by: 'ADD x' }],
  }));
  const deep = (tag) => `blobs/${('d'.repeat(60) + '/').repeat(20)}${tag}`;
  const layerPath = deep('layer.tar');
  const configPath = deep('config.json');
  const pad = padPax ? { pax: [['comment', 'p'.repeat(padPax)]] } : {};
  const tb = new TarBuilder({ format });
  tb.file(layerPath, layer, pad);
  tb.file(configPath, config, pad);
  // The layer is reached through a symlink whose target is long too (a GNU 'K' entry in gnu format).
  tb.symlink('layer.tar', layerPath);
  tb.file('manifest.json', JSON.stringify([{ Config: configPath, RepoTags: ['long/name:1'], Layers: ['layer.tar'] }]));
  return { archive: tb.bytes(), layerPath, configPath, length: layerPath.length };
}

test('image-reader: PAX and GNU long names over 1 KiB in the outer tar index correctly', async () => {
  for (const [format, padPax] of [['pax', 0], ['pax', 40_000], ['gnu', 0]]) {
    const { archive, length } = await longNamedImage(format, { padPax });
    assert.ok(length > 1024, 'the name is longer than the first header window');
    const source = bytesToSource(archive, { chunkSize: 4096 });
    const index = await indexImage(source, {});
    assert.deepEqual(listing(index), ['0:0:file:etc/os-release'], `${format} pad ${padPax}`);
    assert.deepEqual(index.repoTags, ['long/name:1']);
    assert.deepEqual(codes(index), []);
  }
});

test('image-reader: an extension header that outgrows every window still fails as truncated', async () => {
  const { archive } = await longNamedImage('pax', { padPax: 40_000 });
  const cut = archive.subarray(0, 512 + 20_000);
  await assert.rejects(indexImage(bytesToSource(cut), {}), { code: 'TRUNCATED_TAR', message: /inside a tar header/ });
});

test('image-reader: walking an archive of many small members reads about as much as the archive holds', async () => {
  const layer = tar((t) => t.file('a', 'a'));
  const extra = [];
  for (let i = 0; i < 5000; i++) extra.push({ name: `extra/m${i}`, data: '' });
  const built = await buildImage({ layers: [layer], extra });
  const source = bytesToSource(built.tar);
  const index = await indexImage(source, {});
  assert.equal(index.files.length, 1);
  const pulled = source.opened.reduce((n, o) => n + o.pulled, 0);
  assert.ok(pulled < 4 * built.tar.length, `read ${pulled} bytes of a ${built.tar.length}-byte archive`);
});

test('image-reader: NOT_A_TAR, NO_MANIFEST, TRUNCATED_TAR and UNSUPPORTED_LAYOUT', async () => {
  await assert.rejects(indexImage(bytesToSource(new Uint8Array(4096).fill(7)), {}), { code: 'NOT_A_TAR' });
  await assert.rejects(indexImage(bytesToSource(new Uint8Array(100)), {}), { code: 'NOT_A_TAR' });
  await assert.rejects(indexImage(bytesToSource(new Uint8Array(1024)), {}), { code: 'NO_MANIFEST' });
  await assert.rejects(indexImage(bytesToSource(tar((t) => t.file('readme', 'hi'))), {}),
    { code: 'NO_MANIFEST', message: /neither manifest\.json nor index\.json/ });

  const missing = tar((t) => t.file('manifest.json', JSON.stringify([{ Config: 'c.json', RepoTags: [], Layers: ['l/layer.tar'] }])));
  await assert.rejects(indexImage(bytesToSource(missing), {}), { code: 'NO_MANIFEST', message: /all of its layer blobs/ });

  const built = await buildImage({ layers: threeLayers() });
  const whole = await indexImage(bytesToSource(built.tar), {});
  const blobAt = whole.layers[0].blobOffset;
  const cut = built.tar.subarray(0, blobAt + 10);
  let err = await assert.rejects(indexImage(bytesToSource(cut), {}), { code: 'TRUNCATED_TAR' });
  assert.equal(err.details.entryOffset, blobAt - 512);
  const midHeader = built.tar.subarray(0, blobAt - 300);
  err = await assert.rejects(indexImage(bytesToSource(midHeader), {}), { code: 'TRUNCATED_TAR', message: /inside a tar header/ });
  const padding = concatBytes([built.tar.subarray(0, whole.layers[0].blobOffset - 512), new Uint8Array(100)]);
  await assert.rejects(indexImage(bytesToSource(padding), {}), { code: 'NO_MANIFEST' });

  const windows = await buildImage({ layers: [tar((t) => t.file('a', 'a'))], config: { os: 'windows' } });
  await assert.rejects(indexImage(bytesToSource(windows.tar), {}), { code: 'UNSUPPORTED_LAYOUT', message: /Windows/ });

  const foreign = await buildImage({
    layers: [tar((t) => t.file('a', 'a'))],
    layout: 'oci',
    layerMediaType: 'application/vnd.docker.image.rootfs.foreign.diff.tar.gzip',
  });
  await assert.rejects(indexImage(bytesToSource(foreign.tar), {}), { code: 'UNSUPPORTED_LAYOUT', message: /foreign/ });

  const badHeader = built.tar.slice();
  badHeader[blobAt - 512 + 10] ^= 0xff;
  err = await assert.rejects(indexImage(bytesToSource(badHeader), {}), { code: 'NOT_A_TAR', message: /Invalid tar header at offset/ });
  assert.equal(err.details.offset, blobAt - 512);
});

test('image-reader: unreconciled history nulls every link; a diff_id count mismatch is refused', async () => {
  const layers = [tar((t) => t.file('a', 'a')), tar((t) => t.file('b', 'b'))];
  const built = await buildImage({
    layers,
    history: [{ created_by: 'only one' }, { created_by: 'meta', empty_layer: true }],
  });
  const index = await indexImage(bytesToSource(built.tar), {});
  assert.deepEqual(index.layers.map((l) => l.history), [null, null]);
  assert.deepEqual(index.history.map((h) => h.layer), [null, null]);
  assert.deepEqual(index.history[0].created, null);
  assert.deepEqual(codes(index), ['HISTORY_UNRECONCILED']);
  assert.deepEqual(index.warnings[0].details, { nonEmptyHistory: 1, layers: 2 });

  const noHistory = await buildImage({ layers, history: undefined, config: { history: undefined, rootfs: { type: 'layers', diff_ids: ['sha256:x'] } } });
  // The layers listed are not the layers of the image the config describes: nothing is measured.
  const mismatch = await indexImage(bytesToSource(noHistory.tar), {}).then(() => null, (e) => e);
  assert.equal(mismatch?.code, 'INCONSISTENT_IMAGE');
});

test('image-reader: progress reports, corrupt gzip, and an empty layer', async () => {
  const good = tar((t) => t.file('a', bigContent(200 * 1024, 'p')));
  const built = await buildImage({ layers: [good, new Uint8Array(1024)] });
  const progress = [];
  const index = await indexImage(bytesToSource(built.tar, { chunkSize: 4096 }), { yieldEveryMs: 0 },
    { onProgress: (p) => progress.push(p) });
  assert.ok(progress.length > 2);
  assert.ok(progress.every((p) => p.phase === 'index' && p.bytesTotal === built.tar.length));
  assert.ok(progress.at(-1).bytesDone > 0);
  assert.deepEqual([index.layers[1].tarBytes, index.layers[1].contentBytes, index.layers[1].fileStart, index.layers[1].fileEnd],
    [1024, 0, 1, 1]);

  const corrupt = (await gzip(good)).slice();
  corrupt[2] = 0x55;                      // unknown compression method
  const broken = await buildImage({ layers: [good], blobs: { 0: corrupt } });
  await assert.rejects(indexImage(bytesToSource(broken.tar), {}),
    { code: 'TRUNCATED_TAR', message: /layer 0 .*gzip data is corrupt or truncated/ });
});

test('image-reader: normalizePath', () => {
  const cases = {
    'a/b': 'a/b', './a/b': 'a/b', '/a/b/': 'a/b', 'a//b': 'a/b', './': '', '.': '', '/': '', 'a/./b': 'a/b',
    'a/.': 'a', '../x': '../x', '.wh..wh..opq': '.wh..wh..opq', './.hidden': '.hidden',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(normalizePath(input), want, input);
});

test('image-reader: files kept from pass 1 hash to what a second read of their layer gives', async () => {
  const data = new Uint8Array(70000).map((_, i) => i % 251);
  const layers = [
    new TarBuilder().file('etc/app.conf', 'one\n').file('var/lib/dpkg/status', data).file('opt/big.bin', data).file('var/lib/dpkg/lock', '').bytes(),
    new TarBuilder().file('etc/app.conf', 'one\n', { uid: 7 }).file('var/lib/dpkg/status', data, { uid: 7 }).file('opt/big.bin', data, { uid: 7 })
      .file('var/lib/dpkg/lock', '', { uid: 7 }).bytes(),
  ];
  const built = await buildImage({ layers, history: [{ created_by: 'a' }, { created_by: 'b' }] });
  const hashes = async (opts) => {
    const source = bytesToSource(built.tar);
    const opened = [];
    const index = await indexImage(source, opts);
    const counting = { ...source, open: (start, end) => { opened.push(start); return source.open(start, end); } };
    const files = index.files.map((e, i) => (e.type === 'file' ? i : -1)).filter((i) => i >= 0);
    return { result: (await hashEntries(counting, index, files)).map((r) => r.hash), opened: opened.length };
  };
  const reread = await hashes({ keepTotalLimit: 0 });
  const kept = await hashes({});
  assert.deepEqual(kept.result, reread.result);
  assert.ok(kept.result.every((h) => typeof h === 'string'));
  // opt/big.bin is outside the kept directories and over the small-file size: its layers are read again, the others' are not.
  assert.equal(reread.opened, 2);
  assert.equal(kept.opened, 2);
  const small = await buildImage({ layers: layers.map(() => new TarBuilder().file('etc/app.conf', 'one\n').file('var/lib/dpkg/lock', '').bytes()), history: [{ created_by: 'a' }, { created_by: 'b' }] });
  const source = bytesToSource(small.tar);
  const index = await indexImage(source, {});
  let opens = 0;
  await hashEntries({ ...source, open: (s, e) => { opens++; return source.open(s, e); } }, index, index.files.map((_, i) => i));
  assert.equal(opens, 0, 'nothing is read a second time');
});

test('image-reader: a layer\'s entryCount is every tar entry, the root directory and a hard link included', async () => {
  const data = 'x'.repeat(1000);
  const layer = tar((t) => t.dir('./').dir('usr/').dir('usr/bin/').file('usr/bin/perl', data, { mode: 0o755 })
    .hardlink('usr/bin/perl5', 'usr/bin/perl').symlink('bin', 'usr/bin').file('etc/motd', 'hi\n'));
  const built = await buildImage({ layers: [layer, tar((t) => t.file('app/x', 'y'))] });
  const index = await indexImage(bytesToSource(built.tar), {});
  assert.deepEqual(index.layers.map((l) => l.entryCount), [7, 1]);
  const link = index.files.find((f) => f.path === 'usr/bin/perl5');
  assert.deepEqual([link.type, link.size, link.linkTarget], ['hardlink', 0, 'usr/bin/perl'], 'the hard link is indexed, with no bytes of its own');
  assert.equal(index.layers[0].contentBytes, 1000 + 3, 'the target\'s bytes are counted once');
  assert.equal(index.layers[0].fileEnd - index.layers[0].fileStart, 6, 'the index leaves out the root directory only');
  const { report } = buildReport(await analyze({ source: bytesToSource(built.tar) }), { now: new Date(0) });
  assert.deepEqual(report.layers.map((l) => l.entryCount), [7, 1]);
});

test('image-reader: a warning about dropped entries counts them all and names only the first 20', async () => {
  const t = new TarBuilder({ format: 'ustar' });
  for (let i = 0; i < 50; i++) t.file('.wh..wh.aufs', '').file('.', 'r');
  const index = await indexImage(bytesToSource((await buildImage({ layers: [t.bytes()] })).tar), {});
  const [aufs, marker] = index.warnings;
  assert.deepEqual([aufs.code, aufs.details.count, aufs.details.examples.length], ['AUFS_PLINK_IGNORED', 50, 20]);
  assert.deepEqual([marker.code, marker.details.count, marker.details.bytes, marker.details.examples.length], ['WHITEOUT_INVALID', 50, 50, 20]);
  assert.equal(index.layers[0].markerBytes, 50);
});

test('image-reader: the outer tar\'s member names are bounded in total', async () => {
  // Five members named by 7 MiB PAX paths: 35 Mi characters, over the 32 Mi bound.
  const outer = new TarBuilder({ format: 'pax' });
  for (let i = 0; i < 5; i++) outer.entry({ name: `m${i}`, data: '', pax: { path: `${i}`.padEnd(7 * MiB, 'n') } });
  const err = await indexImage(bytesToSource(outer.bytes()), {}).then(() => null, (e) => e);
  assert.equal(err?.code, 'IMAGE_TOO_LARGE');
  assert.match(err.message, /member names/);
}, { timeoutMs: 60_000 });

test('image-reader: the outer tar\'s members are counted, not their distinct names', async () => {
  // A name written again replaces its earlier entry, but each member is still a header to read.
  const block = headerBlock({ name: 'same', size: 0 });
  const members = (n) => {
    const bytes = new Uint8Array((n + 2) * 512);
    for (let i = 0; i < n; i++) bytes.set(block, i * 512);
    return bytesToSource(bytes, { chunkSize: 1024 });
  };
  const over = await indexImage(members(100_001), {}).then(() => null, (e) => e);
  assert.deepEqual([over?.code, over?.details.limit], ['IMAGE_TOO_LARGE', 100_000]);
  assert.match(over.message, /more than 100000 archive members/);
  const at = await indexImage(members(100_000), {}).then(() => null, (e) => e);
  assert.equal(at?.code, 'NO_MANIFEST', '100,000 members are within the bound');
}, { timeoutMs: 120_000 });
