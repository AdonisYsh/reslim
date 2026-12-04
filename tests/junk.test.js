// junk: build junk found in the final filesystem.
//
// Synthetic cases cover every table row, the never-junk list, the category
// order, the package rows and the recommends-only closure. Fixture checks use
// numbers measured independently of the classifier: a − a-fixed content bytes,
// the strip range and GNU strip result of fixture c's binary, and the layer
// entries of the index dumps.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadExpected } from './env.js';
import { attribute } from '../engine/attribute.js';
import { CATEGORY_ORDER, classifyJunk, stripRange } from '../engine/junk.js';
import { resolveFs } from '../engine/resolve-fs.js';
import { buildAlignment, buildIndex, buildModel, buildPackages } from './helpers/synthetic-image.js';
import { loadImage, runPipeline } from './helpers/fixture-pipeline.js';

function classify(v) {
  const index = buildIndex(v);
  const fs = resolveFs(index);
  const packages = buildPackages(index, fs, v.packages ?? []);
  const model = buildModel(v.instructions ?? [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, 'true', ['true']]]);
  const alignment = buildAlignment(v.layers, { base: v.base ?? null, pairs: v.pairs ?? [] });
  const attribution = attribute({ index, fs, alignment, model, packages });
  const junk = classifyJunk({ index, fs, packages, attribution, model, alignment });
  checkShape(index, fs, attribution, junk, 'synthetic');
  return { index, junk, show: junk.map((j) => [j.id, j.category, j.layers[0], j.packageId, j.partial, j.bytes, j.bytesMax, j.files.map((f) => index.files[f].path)]) };
}

function checkShape(index, fs, attribution, junk, label) {
  const seen = new Set();
  let prev = null;
  junk.forEach((j, n) => {
    const where = `${label} ${j.id}`;
    assert.equal(j.id, `J${n + 1}`, `${where}: ids follow the order`);
    assert.ok(CATEGORY_ORDER.includes(j.category), `${where}: category`);
    assert.equal(j.layers.length, 1, `${where}: one layer`);
    assert.equal(j.instruction, attribution.layers[j.layers[0]].instruction, `${where}: instruction of its layer`);
    const rows = ['compiler-toolchain', 'dev-dependencies', 'recommends-only'];
    if (!rows.includes(j.category)) assert.equal(j.packageId, null, `${where}: packageId only for package rows`);
    if (j.category !== 'compiler-toolchain' && rows.includes(j.category)) assert.ok(j.packageId !== null, `${where}: package row`);
    assert.equal(j.leaf === null, j.category !== 'recommends-only', `${where}: leaf only for recommends-only`);
    const sizes = j.files.filter((f) => index.files[f].type === 'file').reduce((s, f) => s + index.files[f].size, 0);
    if (j.partial) {
      assert.equal(j.category, 'debug-symbols', `${where}: only debug-symbols is partial`);
      assert.ok(j.bytesMax !== null && j.bytes <= j.bytesMax && j.bytesMax <= sizes, `${where}: range within the files`);
    } else {
      assert.equal(j.bytesMax, null, `${where}: exact findings have no bytesMax`);
      assert.equal(j.bytes, sizes, `${where}: bytes = file sizes`);
    }
    for (let k = 0; k < j.files.length; k++) {
      const f = j.files[k];
      const e = index.files[f];
      if (k > 0) assert.ok(j.files[k - 1] < f, `${where}: files ascending`);
      assert.equal(fs.visible.get(e.path), f, `${where}: junk files are visible`);
      assert.equal(e.layer, j.layers[0], `${where}: files of its layer`);
      assert.ok(!seen.has(f), `${where}: file ${f} in one finding only`);
      seen.add(f);
    }
    if (prev !== null) {
      const key = (x) => [CATEGORY_ORDER.indexOf(x.category), x.layers[0], x.packageId === null ? '' : `~${x.packageId}`, Number(x.partial)];
      const [a, b] = [key(prev), key(j)];
      const cmp = a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0) || a[3] - b[3];
      assert.ok(cmp < 0, `${where}: order after ${prev.id}`);
    }
    prev = j;
  });
}

test('junk: path rows, category order and the never-junk list', () => {
  const paths = [
    ['var/lib/apt/lists/deb_Packages', 10], ['var/cache/apt/archives/lock', 0], ['var/cache/apk/APKINDEX.1.tar.gz', 11],
    ['root/.cache/pip/http/x', 12], ['home/u/.npm/_cacache/y', 13], ['tmp/node-compile-cache/v1/z', 14],
    ['root/.cache/go-build/ab/c', 15], ['app/__pycache__/m.cpython-313.pyc', 16], ['usr/share/doc/p/src.tar.gz', 17],
    ['usr/share/man/man1/ls.1.gz', 18], ['usr/share/locale/de/LC_MESSAGES/p.mo', 19], ['usr/local/include/node/v8.h', 20],
    ['usr/lib/x86_64-linux-gnu/libz.a', 21], ['w/.git', 22], ['src/.git/objects/pack/p.pack', 23],
    ['usr/lib/debug/.build-id/ab/c.debug', 24], ['usr/src/app/vendor.tar', 25], ['usr/src/app/main.js', 26],
    ['app/node_modules/x/test/t.js', 27], ['app/node_modules/x/package.json', 28], ['var/log/app.log', 29],
    ['var/tmp/t', 30], ['lib/apk/db/scripts.tar.gz', 31], ['usr/local/lib/python3.13/ensurepip/_bundled/pip.whl', 32],
    ['etc/ssl/certs/ca.pem', 33], ['usr/lib/locale/C.utf8/LC_CTYPE', 34], ['opt/app/app.jar', 35], ['tmp/gone', 36],
  ];
  const { show } = classify({
    layers: 2,
    files: [[0, 'tmp/gone', 'file', 99], [1, 'tmp/gone', 'whiteout', 0], ...paths.filter(([p]) => p !== 'tmp/gone').map(([p, s]) => [1, p, 'file', s])],
  });
  const at = (cat, bytes, files) => [cat, 1, null, false, bytes, null, files];
  assert.deepEqual(show.map((row) => row.slice(1)), [
    at('apt-lists', 10, ['var/lib/apt/lists/deb_Packages']),
    at('apt-cache', 0, ['var/cache/apt/archives/lock']),
    at('apk-cache', 11, ['var/cache/apk/APKINDEX.1.tar.gz']),
    at('pip-cache', 12, ['root/.cache/pip/http/x']),
    at('npm-cache', 27, ['home/u/.npm/_cacache/y', 'tmp/node-compile-cache/v1/z']),
    at('build-cache', 15, ['root/.cache/go-build/ab/c']),
    at('pycache', 16, ['app/__pycache__/m.cpython-313.pyc']),
    at('docs', 17, ['usr/share/doc/p/src.tar.gz']),
    at('man', 18, ['usr/share/man/man1/ls.1.gz']),
    at('locale', 19, ['usr/share/locale/de/LC_MESSAGES/p.mo']),
    at('headers', 20, ['usr/local/include/node/v8.h']),
    at('static-libs', 21, ['usr/lib/x86_64-linux-gnu/libz.a']),
    at('git-dir', 45, ['w/.git', 'src/.git/objects/pack/p.pack']),
    at('debug-symbols', 24, ['usr/lib/debug/.build-id/ab/c.debug']),
    at('source-archives', 25, ['usr/src/app/vendor.tar']),
    at('test-dirs', 27, ['app/node_modules/x/test/t.js']),
    at('logs', 29, ['var/log/app.log']),
    at('tmp', 30, ['var/tmp/t']),
  ]);
});

test('junk: package rows match through the certain owner; a toolchain path without an owner has no packageId', () => {
  const { show } = classify({
    layers: 1,
    files: [[0, 'usr/libexec/gcc/x86_64-linux-gnu/14/cc1', 'file', 50], [0, 'usr/lib/x86_64-linux-gnu/libssl.so', 'file', 5],
      [0, 'usr/include/openssl/ssl.h', 'file', 7], [0, 'usr/local/go/bin/go', 'file', 70],
      [0, 'usr/lib/gcc/x86_64-linux-gnu/14/liblto_plugin.so', 'file', 3], [0, 'usr/bin/busybox', 'file', 9],
      [0, 'usr/bin/cc-wrapper', 'file', 4], [0, 'app/node_modules/eslint/lib/api.js', 'file', 11],
      [0, 'app/node_modules/express/index.js', 'file', 12], [0, 'app/node_modules/unknown/index.js', 'file', 13]],
    packages: [
      { id: 'dpkg:gcc-14:amd64', paths: ['usr/libexec/gcc/x86_64-linux-gnu/14/cc1'], changedLayers: [0] },
      { id: 'dpkg:libssl-dev:amd64', paths: ['usr/lib/x86_64-linux-gnu/libssl.so', 'usr/include/openssl/ssl.h'], changedLayers: [0] },
      { id: 'dpkg:libgcc-s1:amd64', paths: ['usr/lib/gcc/x86_64-linux-gnu/14/liblto_plugin.so'], changedLayers: [0] },
      { id: 'dpkg:busybox:amd64', paths: ['usr/bin/busybox'], changedLayers: [0] },
      { id: 'apk:build-base', paths: ['usr/bin/cc-wrapper'], changedLayers: [0] },
      { id: 'npm:eslint@app', paths: ['app/node_modules/eslint/lib/api.js'], changedLayers: [0], dev: true },
      { id: 'npm:express@app', paths: ['app/node_modules/express/index.js'], changedLayers: [0], dev: false },
      { id: 'npm:unknown@app', paths: ['app/node_modules/unknown/index.js'], changedLayers: [0], dev: null },
    ],
  });
  assert.deepEqual(show.map((r) => [r[1], r[3], r[5], r[7]]), [
    ['headers', null, 7, ['usr/include/openssl/ssl.h']],
    ['compiler-toolchain', null, 70, ['usr/local/go/bin/go']],
    ['compiler-toolchain', 'apk:build-base', 4, ['usr/bin/cc-wrapper']],
    ['compiler-toolchain', 'dpkg:gcc-14:amd64', 50, ['usr/libexec/gcc/x86_64-linux-gnu/14/cc1']],
    ['compiler-toolchain', 'dpkg:libgcc-s1:amd64', 3, ['usr/lib/gcc/x86_64-linux-gnu/14/liblto_plugin.so']],
    ['compiler-toolchain', 'dpkg:libssl-dev:amd64', 5, ['usr/lib/x86_64-linux-gnu/libssl.so']],
    ['dev-dependencies', 'npm:eslint@app', 11, ['app/node_modules/eslint/lib/api.js']],
  ]);
});

const section = (name, type, flags, size, link = 0) => ({ name, type, flags, offset: 0, size, link });
const elfWith = (type, sections, extra = {}) => ({
  class: 64, endian: 'LE', type, machine: 62, sections, shstrndx: sections.length - 1, namesKnown: true, truncated: false,
  loadSegmentEnd: null, ...extra,
});
const UNSTRIPPED = [section('', 0, 0, 0), section('.text', 1, 6, 1000), section('.bss', 8, 3, 4096),
  section('.symtab', 2, 0, 500, 4), section('.strtab', 3, 0, 300), section('.shstrtab', 3, 0, 40)];

test('junk: stripRange is the strip range', () => {
  // symbols 500 + 300; rewrite 40 + 6 × 64; allocated .text only (NOBITS never counts).
  assert.deepEqual(stripRange(elfWith(2, UNSTRIPPED), 2000), { bytes: 800 - (40 + 6 * 64), bytesMax: 1000 });
  assert.deepEqual(stripRange({ ...elfWith(3, UNSTRIPPED), class: 32 }, 2000), { bytes: 800 - (40 + 6 * 40), bytesMax: 1000 });
});

test('junk: unstripped executables and libraries are partial debug-symbols; objects and stripped files are not', () => {
  const debugOnly = [section('', 0, 0, 0), section('.text', 1, 6, 100), section('.debug_info', 1, 0, 50), section('.shstrtab', 3, 0, 30)];
  const stripped = [section('', 0, 0, 0), section('.text', 1, 6, 100), section('.shstrtab', 3, 0, 30)];
  const { show } = classify({
    layers: 1,
    files: [[0, 'usr/local/bin/app', 'file', 2000], [0, 'opt/x/lib/libx.so', 'file', 300], [0, 'opt/x/lib/obj.o', 'file', 2000],
      [0, 'usr/bin/stripped', 'file', 200], [0, 'usr/bin/cut', 'file', 2000], [0, 'usr/bin/nameless', 'file', 300]],
    elf: {
      0: elfWith(2, UNSTRIPPED), 1: elfWith(3, debugOnly), 2: elfWith(1, UNSTRIPPED), 3: elfWith(3, stripped),
      4: elfWith(2, [], { truncated: true }), 5: elfWith(3, debugOnly.map((s) => ({ ...s, name: null })), { namesKnown: false }),
    },
  });
  assert.deepEqual(show.map((r) => r.slice(1)), [
    ['debug-symbols', 0, null, true, 800 - (40 + 6 * 64) + 0, 1000 + 200, ['usr/local/bin/app', 'opt/x/lib/libx.so']],
  ]);
});

test('junk: an unstripped binary under the system directories is junk only when the RUN built it there', () => {
  const run = 'gcc -o /usr/bin/app app.c';
  const { show } = classify({
    layers: 2,
    files: [[0, 'bin/sh', 'file', 10], [1, 'usr/bin/app', 'file', 2000], [1, 'usr/bin/sq', 'file', 2000],
      [1, 'usr/lib/x86_64-linux-gnu/libasan.so.8', 'file', 2000], [1, 'lib64/libz.so', 'file', 2000], [1, 'sbin/tool', 'file', 2000],
      [1, 'usr/libexec/helper', 'file', 2000], [1, 'usr/local/bin/mine', 'file', 2000]],
    elf: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((i) => [i, elfWith(2, UNSTRIPPED)])),
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, run, [run]]],
    pairs: [[1, 1]],
  });
  // No certain package owner for the others (no package database in the layer): a package's file all the same.
  assert.deepEqual(show.map((r) => [r[1], r[7]]), [['debug-symbols', ['usr/bin/app', 'usr/local/bin/mine']]]);
});

test('junk: a visible hard link joins its target\'s finding at 0 bytes', () => {
  const { show } = classify({
    layers: 1,
    files: [[0, 'usr/share/doc/a/x', 'file', 10], [0, 'usr/share/doc/b/x', 'hardlink', 0, 0, 'usr/share/doc/a/x'],
      [0, 'usr/bin/y', 'file', 5], [0, 'usr/share/doc/c/y', 'hardlink', 0, 0, 'usr/bin/y']],
  });
  assert.deepEqual(show.map((r) => [r[1], r[5], r[7]]), [['docs', 10, ['usr/share/doc/a/x', 'usr/share/doc/b/x']]]);
});

test('junk: recommends-only is what no named package reaches through Depends; leaves are named by nobody', () => {
  const pkg = (name, extra = {}) => ({ id: `dpkg:${name}`, paths: [`usr/bin/${name}`], changedLayers: [1], versions: [[1, '1']], ...extra });
  const v = (command) => ({
    layers: 2,
    files: ['libc6', 'curl', 'libcurl4', 'libpsl5', 'mawk', 'libzstd1', 'ca-certificates', 'openssl', 'publicsuffix']
      .map((n) => [n === 'libc6' ? 0 : 1, `usr/bin/${n}`, 'file', n.length]),
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, command, [command]]],
    pairs: [[1, 1]],
    packages: [
      { id: 'dpkg:libc6', paths: ['usr/bin/libc6'], changedLayers: [0], versions: [[0, '1'], [1, '1']] },
      pkg('curl', { depends: [['libcurl4'], ['libc6']] }),
      pkg('libcurl4', { depends: [['libpsl5'], ['awk-virtual'], ['libzstd1', 'libc6']] }),
      pkg('libpsl5', { depends: [['libc6']] }),
      pkg('mawk', { provides: ['awk-virtual'] }),
      pkg('libzstd1'),
      pkg('ca-certificates', { depends: [['openssl']] }),
      pkg('openssl'),
      pkg('publicsuffix'),
    ],
  });
  const { junk } = classify(v('apt-get install -y curl'));
  assert.deepEqual(junk.map((j) => [j.category, j.packageId, j.leaf, j.bytes, j.layers[0]]), [
    ['recommends-only', 'dpkg:ca-certificates', true, 15, 1],
    ['recommends-only', 'dpkg:libzstd1', false, 8, 1],
    ['recommends-only', 'dpkg:openssl', false, 7, 1],
    ['recommends-only', 'dpkg:publicsuffix', true, 12, 1],
  ]);
  assert.deepEqual(classify(v('apt-get install -y --no-install-recommends curl')).junk, []);
  assert.deepEqual(classify(v('apt-get -o APT::Install-Recommends=false install -y curl')).junk, []);
  assert.deepEqual(classify(v('apk add curl')).junk, []);
});

// ---- real fixtures

const loaded = new Map();
const pipeline = (name) => {
  if (!loaded.has(name)) loaded.set(name, runPipeline(name));
  return loaded.get(name);
};
const total = (junk, category, layer) => junk.filter((j) => j.category === category && (layer === undefined || j.layers[0] === layer))
  .reduce((s, j) => s + j.bytes, 0);

for (const name of FIXTURE_NAMES) {
  test(`junk fixture ${name}: disjoint, ordered, measured`, async () => {
    const { index, fs, attribution, junk } = await pipeline(name);
    checkShape(index, fs, attribution, junk, name);
  });
}

test('junk fixture a: the apt lists are exactly what a-fixed removed', async () => {
  const a = await pipeline('a');
  const fixed = await loadImage('a-fixed');
  const content = (index) => index.layers.reduce((s, l) => s + l.contentBytes, 0);
  assert.equal(total(a.junk, 'apt-lists'), content(a.index) - content(fixed.index));
  assert.equal(total(a.junk, 'apt-lists', 1), (await loadExpected('a')).checks.junk.aptListsLayer1Bytes);
  assert.equal(total((await pipeline('a-fixed')).junk, 'apt-lists'), 0);
});

test('junk fixture a: compilers by package, and the recommends apt pulled in', async () => {
  const { junk } = await pipeline('a');
  const expected = await loadExpected('a');
  const toolchain = new Set(junk.filter((j) => j.category === 'compiler-toolchain').map((j) => j.packageId));
  // trixie's gcc-14 ships only documentation (docs row first); the compiler is gcc-14-x86-64-linux-gnu.
  for (const id of ['dpkg:gcc-14-x86-64-linux-gnu:amd64', 'dpkg:build-essential:amd64', 'dpkg:libc6-dev:amd64',
    'dpkg:make:amd64', 'dpkg:dpkg-dev:all']) {
    assert.ok(toolchain.has(id), `${id} is compiler-toolchain`);
  }
  assert.ok(!toolchain.has('dpkg:gcc-14:amd64'), 'gcc-14 has nothing left after the docs row');
  assert.ok(![...toolchain].includes(null), 'every toolchain file of a has an owner');
  const recommends = new Map(junk.filter((j) => j.category === 'recommends-only').map((j) => [j.packageId, j.leaf]));
  assert.equal(recommends.get('dpkg:ca-certificates:all'), true);
  assert.equal(recommends.get('dpkg:openssh-client:amd64'), true);
  assert.equal(recommends.get('dpkg:sq:amd64'), true);
  assert.equal(recommends.get('dpkg:libx11-6:amd64'), false);
  for (const id of ['dpkg:curl:amd64', 'dpkg:git:amd64', 'dpkg:libcurl4t64:amd64', 'dpkg:git-man:all', 'dpkg:patch:amd64',
    'dpkg:perl:amd64', 'dpkg:libc6:amd64']) {
    assert.ok(!recommends.has(id), `${id} is required, not a recommend`);
  }
  assert.equal(total(junk, 'recommends-only'), expected.junkByCategory['recommends-only']);
  assert.equal(junk.filter((j) => j.category === 'recommends-only' && j.leaf).reduce((s, j) => s + j.bytes, 0), expected.checks.junk.recommendsOnlyLeafBytes);
});

test('junk fixture c: the build cache, the Go toolchain and the binary\'s strip range', async () => {
  const { index, junk } = await pipeline('c');
  const cj = (await loadExpected('c')).checks.junk;
  assert.equal(total(junk, 'build-cache', 7), cj.buildCacheLayer7Bytes);
  const toolchain = junk.filter((j) => j.category === 'compiler-toolchain');
  assert.deepEqual(toolchain.map((j) => [j.layers[0], j.packageId]), [[2, null]]);
  const l2 = index.layers[2];
  const zips = index.files.slice(l2.fileStart, l2.fileEnd).filter((e) => e.type === 'file' && e.path.endsWith('.zip'))
    .reduce((s, e) => s + e.size, 0);
  assert.equal(toolchain[0].bytes + zips, l2.contentBytes, 'everything in the Go tree but its zip files');
  const debug = junk.filter((j) => j.category === 'debug-symbols');
  assert.deepEqual(debug.map((j) => [j.layers[0], j.bytes, j.bytesMax, j.files.map((f) => index.files[f].path)]),
    [[7, cj.debugSymbolsLayer7.bytes, cj.debugSymbolsLayer7.bytesMax, ['usr/local/bin/hello-api']]]);
  assert.ok(debug[0].bytes <= cj.gnuStripSavingBytes && cj.gnuStripSavingBytes <= debug[0].bytesMax, `GNU strip saved ${cj.gnuStripSavingBytes} bytes`);
});

test('junk fixtures b, d, e: caches, .git and bytecode where the path profile puts them', async () => {
  const b = (await pipeline('b')).junk;
  const eb = await loadExpected('b');
  assert.equal(total(b, 'git-dir', 8), eb.checks.junk.gitDirLayer8Bytes);
  assert.equal(total(b, 'npm-cache', 7), eb.checks.junk.npmCacheLayer7Bytes.reduce((s, n) => s + n, 0));
  assert.equal(total(b, 'dev-dependencies'), eb.junkByCategory['dev-dependencies'], 'b has no captured lockfile, so dev is unknown');
  const d = (await pipeline('d')).junk;
  const ed = (await loadExpected('d')).checks.junk;
  assert.equal(total(d, 'pip-cache', 6), ed.pipCacheLayer6Bytes);
  assert.equal(total(d, 'pycache', 6), ed.pycacheLayer6Bytes);
  assert.ok(!d.some((j) => j.category === 'source-archives'), 'the ensurepip wheel is never junk');
  const e = (await pipeline('e')).junk;
  const ee = (await loadExpected('e')).checks.junk;
  assert.deepEqual(e.map((j) => [j.category, j.layers[0], j.bytes]), [['apk-cache', 1, ee.apkCacheLayer1Bytes], ['logs', 2, ee.logsLayer2Bytes]]);
  for (const name of ['f', 'g']) assert.deepEqual((await pipeline(name)).junk, [], `${name} has no junk`);
});
