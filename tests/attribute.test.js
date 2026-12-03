// attribute + packages.
//
// The test vectors are read from tests/vectors/attribution.json. Real-data checks compare the engine with numbers read
// independently of it: the .list and RECORD files through the pkgdb readers,
// and the layer entries of the index dumps.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, readText, loadExpected } from './env.js';
import { attribute, dirKey } from '../engine/attribute.js';
import { assignOwnership, parsePackages } from '../engine/packages.js';
import { readCaptured } from '../engine/pkgdb/index.js';
import { resolveFs } from '../engine/resolve-fs.js';
import { buildAlignment, buildIndex, buildModel, buildPackages } from './helpers/synthetic-image.js';
import { loadImage, runPipeline } from './helpers/fixture-pipeline.js';

async function loadVectors() {
  const text = await readText('tests/vectors/attribution.json');
  assert.ok(text, 'tests/vectors/attribution.json is readable');
  return JSON.parse(text);
}

function runVector(v) {
  const index = buildIndex(v);
  const fs = resolveFs(index);
  const packages = buildPackages(index, fs, v.packages, v.events);
  const model = buildModel(v.instructions);
  const alignment = buildAlignment(v.layers, { base: v.base, status: v.status ?? 'aligned', pairs: v.pairs });
  return { index, attribution: attribute({ index, fs, alignment, model, packages }) };
}

const ownerKey = (g) => (g.owner.kind === 'package' ? g.owner.packageId : g.owner.rule);

/** Invariants that hold on every input. */
function checkInvariants(index, attribution, label) {
  assert.equal(attribution.layers.length, index.layers.length, `${label}: one LayerAttribution per layer`);
  const seen = new Set();
  attribution.layers.forEach((la, k) => {
    const layer = index.layers[k];
    const where = `${label} layer ${k}`;
    assert.equal(la.layer, k, where);
    assert.equal(la.totalBytes, layer.contentBytes, `${where}: totalBytes`);
    const groupBytes = la.groups.reduce((s, g) => s + g.bytes, 0);
    assert.equal(groupBytes + la.unattributedBytes, la.totalBytes, `${where}: groups + unattributed = total`);
    let unclaimed = layer.contentBytes;
    for (const g of la.groups) {
      assert.ok(['certain', 'probable', 'weak'].includes(g.confidence), `${where}: confidence ${g.confidence}`);
      assert.equal(g.bytes, g.files.reduce((s, f) => s + index.files[f].size, 0), `${where}: group bytes = file sizes`);
      for (let n = 0; n < g.files.length; n++) {
        const f = g.files[n];
        if (n > 0) assert.ok(g.files[n - 1] < f, `${where}: files ascending`);
        assert.equal(index.files[f].layer, k, `${where}: a group holds its own layer's entries`);
        assert.equal(index.files[f].type, 'file', `${where}: only file entries are attributed`);
        assert.ok(!seen.has(f), `${where}: entry ${f} is in one group only`);
        seen.add(f);
      }
      unclaimed -= g.bytes;
      if (g.command === null) assert.equal(g.commandEvidence, null, `${where}: no evidence without a command`);
      if (g.owner.kind !== 'package') {
        assert.ok(g.confidence !== 'certain', `${where}: a heuristic is never certain`);
        assert.equal(la.instruction !== null, true, `${where}: heuristics need a Dockerfile line`);
      }
    }
    assert.equal(la.unattributedBytes, unclaimed, `${where}: unattributed = unclaimed file bytes`);
    assert.ok(la.unattributedTop.length <= 10, `${where}: at most 10 top directories`);
    const topSum = la.unattributedTop.reduce((s, x) => s + x.bytes, 0);
    assert.ok(topSum <= la.unattributedBytes, `${where}: top directories within the unattributed bytes`);
    for (let n = 1; n < la.unattributedTop.length; n++) {
      const [a, b] = [la.unattributedTop[n - 1], la.unattributedTop[n]];
      assert.ok(a.bytes > b.bytes || (a.bytes === b.bytes && a.path < b.path), `${where}: top order`);
    }
    for (let n = 1; n < la.groups.length; n++) {
      assert.ok(la.groups[n - 1].bytes >= la.groups[n].bytes, `${where}: groups by bytes`);
    }
  });
}

let vectors = [];
test('attribute: load the test vectors', async () => {
  vectors = await loadVectors();
});

test('attribute: tests/vectors/attribution.json holds the 20 vectors this file was written against', () => {
  assert.deepEqual(vectors.map((v) => v.name.split(' ')[0]), Array.from({ length: 20 }, (_, i) => `A${i + 1}`));
});

test('attribute: every vector gives its expected groups, unattributed bytes and top directories', () => {
  assert.ok(vectors.length > 0, 'vectors loaded');
  for (const v of vectors) {
    const { index, attribution } = runVector(v);
    checkInvariants(index, attribution, v.name);
    for (const [layer, want] of Object.entries(v.expected)) {
      const la = attribution.layers[Number(layer)];
      const label = `${v.name} layer ${layer}`;
      assert.deepEqual(la.groups.map((g) => [ownerKey(g), g.bytes, g.confidence, g.command, g.commandEvidence]), want.groups, `${label} groups`);
      assert.equal(la.unattributedBytes, want.unattributed, `${label} unattributed`);
      assert.deepEqual(la.unattributedTop.map((x) => [x.path, x.bytes]), want.top, `${label} top`);
    }
    for (const [layer, byOwner] of Object.entries(v.evidence ?? {})) {
      for (const [key, text] of Object.entries(byOwner)) {
        const g = attribution.layers[Number(layer)].groups.find((x) => ownerKey(x) === key && x.confidence === 'certain');
        assert.equal(g?.evidence, text, `${v.name} layer ${layer} ${key} evidence`);
      }
    }
  }
});

test('attribute: vector A8 evidence names the tiebreak; A6 evidence names the option and its value', () => {
  const byName = (prefix) => vectors.find((v) => v.name.startsWith(prefix));
  const a8 = runVector(byName('A8 ')).attribution.layers[0].groups.map((g) => [g.owner.evidence, g.confidence]);
  assert.deepEqual(a8, [['cp /opt/x/shared (order)', 'weak'], ['cp /opt/x/c (order)', 'weak'], ['tar -C /opt/x', 'probable']]);
  const a6 = runVector(byName('A6 ')).attribution.layers[0].groups.map((g) => g.owner.evidence);
  assert.deepEqual(a6, ['wget -O /tmp/m.tar.gz', 'tar -C /opt/maven']);
  const a19 = runVector(byName('A19 ')).attribution.layers[0].groups.map((g) => g.owner.evidence);
  assert.deepEqual(a19, ['tar (/w)', 'python3', 'cp $APP_HOME/']);
});

test('attribute: the mtime window picks the command whose own files bracket the contested one', () => {
  const v = {
    layers: 1, base: null,
    files: [[0, 'opt/x/a', 'file', 1, 100], [0, 'opt/x/b', 'file', 1, 110], [0, 'opt/y/c', 'file', 1, 500],
      [0, 'opt/x/y/c', 'file', 5, 105]],
    instructions: [[0, 'FROM', 1, 'alpine', null],
      [1, 'RUN', 2, 'x', ['tar -xf a.tar -C /opt/x', 'cp /tmp/y /opt/x/y', 'touch /opt/y/c']]],
    pairs: [[0, 1]],
  };
  // opt/x/y/c: tar (window 100–110) and cp (no uncontested files) → tar by mtime, weak.
  const groups = runVector(v).attribution.layers[0].groups.map((g) => [g.owner.evidence, g.bytes, g.confidence, g.command]);
  assert.deepEqual(groups, [['tar -C /opt/x (mtime)', 5, 'weak', 0], ['tar -C /opt/x', 2, 'probable', 0], ['touch /opt/y/c', 1, 'probable', 2]]);
});

test('attribute: command-text rules recognise the listed forms and skip the rest', () => {
  const rules = (text, files, extra = {}) => {
    const v = {
      layers: 1, base: null, files: files.map((f) => [0, f, 'file', 1]),
      instructions: [[0, 'FROM', 1, 'debian', null], [1, 'WORKDIR', 2, '/work', null], [2, 'RUN', 3, text, [text]]],
      pairs: [[0, 2]], ...extra,
    };
    return runVector(v).attribution.layers[0].groups.map((g) => `${g.owner.rule}:${g.owner.evidence ?? g.owner.packageId}`);
  };
  assert.deepEqual(rules('tar xzf /tmp/a.tgz -C /opt/a', ['opt/a/x']), ['tar-extract:tar -C /opt/a']);
  assert.deepEqual(rules('tar --extract --file=/tmp/a.tgz --directory=/opt/b', ['opt/b/x']), ['tar-extract:tar --directory=/opt/b']);
  assert.deepEqual(rules('tar -xf /tmp/node-v1.tar.gz --one-top-level -C /opt', ['opt/node-v1/bin/node', 'opt/other']),
    ['tar-extract:tar -C /opt']);
  assert.deepEqual(rules('tar -cf /tmp/out.tar /etc', ['work/x']), []);
  assert.deepEqual(rules('unzip -q /tmp/a.zip -d /opt/z', ['opt/z/f']), ['unpack:unzip -d /opt/z']);
  assert.deepEqual(rules('gunzip data.json.gz', ['work/data.json']), ['unpack:gunzip data.json.gz']);
  assert.deepEqual(rules('gzip -dc x.gz', ['work/x']), []);
  assert.deepEqual(rules('7z x /tmp/a.7z -o/opt/s', ['opt/s/f']), ['unpack:7z -o/opt/s']);
  assert.deepEqual(rules('wget -q https://h/dl/tool-1.0.tgz', ['work/tool-1.0.tgz']), ['output-flag:wget (/work/tool-1.0.tgz)']);
  // A `?` makes the word unresolvable, quoted or not.
  assert.deepEqual(rules('wget -q "https://h/dl/tool-1.0.tgz?sig=1"', ['work/tool-1.0.tgz']), []);
  assert.deepEqual(rules('wget -qO- https://h/x | tar -xz -C /opt/w', ['opt/w/f']), ['tar-extract:tar -C /opt/w']);
  assert.deepEqual(rules('wget -P /downloads https://h/x.bin', ['downloads/x.bin']), ['output-flag:wget -P /downloads']);
  assert.deepEqual(rules('curl -fsSLo /usr/local/bin/k https://h/k', ['usr/local/bin/k']), ['output-flag:curl -fsSLo /usr/local/bin/k']);
  assert.deepEqual(rules('curl -H "Accept: x" -O https://h/a/b.deb', ['work/b.deb']), ['output-flag:curl (/work/b.deb)']);
  // -O names the URL's basename even with -J (the server's name is unknown).
  // -J: the server names the file, so the URL claims nothing.
  assert.deepEqual(rules('curl -OJ https://h/a/b.deb', ['work/b.deb']), []);
  assert.deepEqual(rules('curl --remote-name --remote-header-name https://h/a/b.deb', ['work/b.deb']), []);
  // A quoted `?` is literal: curl drops the query from the name, wget keeps it.
  assert.deepEqual(rules('curl -O "https://h/a/b.deb?raw=1"', ['work/b.deb']), ['output-flag:curl (/work/b.deb)']);
  assert.deepEqual(rules('wget -q "https://h/dl/tool-1.0.tgz?sig=1"', ['work/tool-1.0.tgz?sig=1']), ['output-flag:wget (/work/tool-1.0.tgz?sig=1)']);
  assert.deepEqual(rules('wget https://h/dl/*.tgz', ['work/a.tgz']), []);
  // Versioned interpreters are the interpreter.
  assert.deepEqual(rules('pip3.13 download -d /wheels flask', ['wheels/flask.whl']), ['output-flag:pip3.13 -d /wheels']);
  assert.deepEqual(rules('bunzip2 x.bz2', ['work/x']), ['unpack:bunzip2 x.bz2']);
  assert.deepEqual(rules('unlzma x.lzma && 7za x a.7z -o/opt/s', ['work/x', 'opt/s/f']), []);
  assert.deepEqual(rules('go build -ldflags "-s -w" -o /out/ ./cmd/...', ['out/app']), ['output-flag:go -o /out/']);
  assert.deepEqual(rules('gcc -O2 -o/usr/bin/hello hello.c', ['usr/bin/hello']), ['output-flag:gcc -o/usr/bin/hello']);
  assert.deepEqual(rules('dd if=/dev/zero of=/swap bs=1M count=1', ['swap']), ['output-flag:dd of=/swap']);
  assert.deepEqual(rules('pip download -d /wheels flask', ['wheels/flask.whl']), ['output-flag:pip -d /wheels']);
  assert.deepEqual(rules('git clone --depth 1 https://h/org/repo.git', ['work/repo/README']), ['output-flag:git (/work/repo)']);
  assert.deepEqual(rules('git -C /src clone https://h/r.git /opt/r', ['opt/r/x']), ['output-flag:git /opt/r']);
  assert.deepEqual(rules('cp -t /opt/t a b', ['opt/t/a']), ['cp-mv-target:cp -t /opt/t']);
  assert.deepEqual(rules('install -m 0755 tool /usr/local/bin/tool', ['usr/local/bin/tool']), ['cp-mv-target:install /usr/local/bin/tool']);
  assert.deepEqual(rules('install -d /var/app /var/log/app', ['var/app/x']), ['cp-mv-target:install /var/app']);
  assert.deepEqual(rules('ln -s /opt/a', ['work/a']), []);
  assert.deepEqual(rules('echo hi | tee -a /etc/motd /etc/issue >/dev/null', ['etc/motd', 'etc/issue']),
    ['redirect:tee /etc/issue', 'redirect:tee /etc/motd']);
  assert.deepEqual(rules('cmake -DCMAKE_INSTALL_PREFIX=/opt/c . && make install', ['opt/c/lib/x'], {
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'WORKDIR', 2, '/work', null],
      [2, 'RUN', 3, 'x', ['cmake -DCMAKE_INSTALL_PREFIX=/opt/c .', 'make install']]],
  }), ['make-install:make install (prefix /opt/c)']);
  assert.deepEqual(rules('PREFIX=/opt/p make install', ['opt/p/bin/x']), ['make-install:make install (prefix /opt/p)']);
  assert.deepEqual(rules('make -j4 all', ['usr/local/bin/x']), []);
  assert.deepEqual(rules('chmod -R 755 /srv/www', ['srv/www/i.html']), ['chown-target:chmod /srv/www']);
  assert.deepEqual(rules('mkdir -p -m 700 /data && touch /data/.keep', ['data/.keep']), ['mkdir-target:touch /data/.keep']);
  assert.deepEqual(rules('sed -i s/a/b/ /etc/x.conf && ls /opt', ['etc/x.conf', 'opt/f']), []);
  assert.deepEqual(rules('cp /a "/opt/with space"', ['opt/with space/a']), ['cp-mv-target:cp /opt/with space']);
  assert.deepEqual(rules('cp /a /opt/*/', ['opt/q/a']), []);
  assert.deepEqual(rules('cp /a ~/x', ['root/x']), []);
  assert.deepEqual(rules('cp /a ../../../x', ['x']), []);
  assert.deepEqual(rules('cp /a /dev/null', ['dev/null']), []);
});

test('attribute: variables, WORKDIR and cd are followed', () => {
  const run = (instructions, files, config) => runVector({
    layers: 1, base: null, files: files.map((f) => [0, f, 'file', 1]), config, instructions,
    pairs: [[0, instructions.length - 1]],
  }).attribution.layers[0].groups.map((g) => g.owner.evidence);
  // ARG default, ENV built from a variable (unusable), pre-FROM ARG only when redeclared.
  const rows = [[0, 'FROM', 2, 'debian', null], [1, 'ARG', 3, 'V=1.2', null], [2, 'ENV', 4, 'HOME_DIR=/opt/$V', null],
    [3, 'RUN', 5, 'x', ['cp a /opt/v$V', 'cp b $HOME_DIR/', 'cp c /opt/${V}/c']]];
  assert.deepEqual(run(rows, ['opt/v1.2/a', 'opt/1.2/b', 'opt/1.2/c/x']), ['cp /opt/${V}/c', 'cp /opt/v$V']);
  // An ENV set anywhere in the lineage hides the config value before it.
  const later = [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, 'x', ['cp a $APP/']], [2, 'ENV', 3, 'APP=/srv', null]];
  assert.deepEqual(runVector({ layers: 1, base: null, files: [[0, 'srv/a', 'file', 1]], config: { env: ['APP=/srv'] },
    instructions: later, pairs: [[0, 1]] }).attribution.layers[0].groups, []);
  // Relative WORKDIR appends; cd with two words makes cwd unknown.
  const wd = [[0, 'FROM', 1, 'debian', null], [1, 'WORKDIR', 2, '/a', null], [2, 'WORKDIR', 3, 'b', null],
    [3, 'RUN', 4, 'x', ['cp x y', 'cd -P /c', 'cp x z']]];
  assert.deepEqual(run(wd, ['a/b/y', 'c/z', 'a/b/z']), ['cp y']);
  // A WORKDIR later in the lineage makes the RUN before it cwd-unknown.
  const before = [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, 'x', ['cp x y']], [2, 'WORKDIR', 3, '/app', null]];
  assert.deepEqual(runVector({ layers: 1, base: null, files: [[0, 'y', 'file', 1], [0, 'app/y', 'file', 1]],
    config: { workingDir: '/app' }, instructions: before, pairs: [[0, 1]] }).attribution.layers[0].groups, []);
});

test('attribute: apt history maps an event by sub-command when no command is equal, and only a unique one', () => {
  const base = {
    layers: 1, base: null,
    files: [[0, 'usr/bin/jq', 'file', 10]],
    packages: [{ id: 'dpkg:jq:amd64', paths: ['usr/bin/jq'], changedLayers: [0], versions: [[0, '1.7']] }],
    pairs: [[0, 1]],
  };
  const labels = (commands, commandLine) => runVector({
    ...base,
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, 'x', commands]],
    events: [{ changeLayer: 0, commandLine, install: [['jq', '1.7', false]] }],
  }).attribution.layers[0].groups.map((g) => [g.command, g.commandEvidence]);
  assert.deepEqual(labels(['apt-get update', 'DEBIAN_FRONTEND=noninteractive apt-get install -y "jq"'], 'apt-get install -y jq'), [[1, 'apt-history']]);
  assert.deepEqual(labels(['apt-get update', 'apt-get -q install --yes jq'], 'apt-get install -y jq'), [[1, 'apt-history']]);
  assert.deepEqual(labels(['apt-get install -y a', 'apt-get install -y jq'], 'apt-get install --yes jq'), [[null, null]]);
  assert.deepEqual(labels(['./install.sh'], 'apt-get install -y jq'), [[null, null]]);
  // The Architecture: all rule: apt writes the native architecture.
  const all = runVector({
    ...base,
    packages: [{ id: 'dpkg:jq:all', paths: ['usr/bin/jq'], changedLayers: [0], versions: [[0, '1.7']] }],
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, 'x', ['apt-get install -y jq']]],
    events: [{ changeLayer: 0, commandLine: 'apt-get install -y jq', install: [['jq', '1.7', false]] }],
  });
  assert.deepEqual(all.attribution.layers[0].groups.map((g) => g.commandEvidence), ['apt-history']);
});

test('attribute: without the log, apk provides and pip names resolve', () => {
  const v = {
    layers: 1, base: null,
    files: [[0, 'usr/bin/curl', 'file', 5], [0, 'usr/lib/libcurl.so.4', 'file', 4], [0, 'site/flask/app.py', 'file', 3],
      [0, 'site/markupsafe/x.py', 'file', 2]],
    instructions: [[0, 'FROM', 1, 'alpine', null],
      [1, 'RUN', 2, 'x', ['apk add --no-cache curl', 'python3 -m pip install Flask==3.0']]],
    pairs: [[0, 1]],
    packages: [
      { id: 'apk:curl', paths: ['usr/bin/curl'], changedLayers: [0], depends: [['so:libcurl.so.4'], ['so:libc.musl-x86_64.so.1']] },
      { id: 'apk:libcurl', paths: ['usr/lib/libcurl.so.4'], changedLayers: [0], provides: ['so:libcurl.so.4'] },
      { id: 'pip:flask@site', paths: ['site/flask/app.py'], changedLayers: [0] },
      { id: 'pip:markupsafe@site', paths: ['site/markupsafe/x.py'], changedLayers: [0] },
    ],
  };
  const groups = runVector(v).attribution.layers[0].groups.map((g) => [g.owner.packageId, g.command, g.commandEvidence]);
  assert.deepEqual(groups, [['apk:curl', 0, 'order'], ['apk:libcurl', 0, 'order'], ['pip:flask@site', 1, 'order'],
    ['pip:markupsafe@site', 1, 'order']]);
});

test('packages: owner rule, dpkg layer history and npm dev resolution', () => {
  const index = buildIndex({
    layers: 3,
    files: [[0, 'usr/share/doc/x/c', 'file', 1], [1, 'usr/share/doc/x/c', 'file', 1], [2, 'usr/share/doc/x/c', 'file', 1],
      [2, 'lib/only-b', 'file', 1]],
    dpkgSummaries: [
      { layer: 0, entries: [{ name: 'x', arch: 'amd64', version: '1', installedSizeKb: 1, state: 'installed' }] },
      { layer: 1, entries: [{ name: 'x', arch: 'amd64', version: '2', installedSizeKb: 1, state: 'installed' },
        { name: 'y', arch: 'all', version: '1', installedSizeKb: 1, state: 'installed' }] },
      { layer: 2, entries: [{ name: 'x', arch: 'amd64', version: '2', installedSizeKb: 1, state: 'config-files' },
        { name: 'y', arch: 'all', version: '1', installedSizeKb: 1, state: 'installed' },
        { name: 'z', arch: 'all', version: '9', installedSizeKb: 1, state: 'not-installed' }] },
    ],
  });
  const inv = parsePackages(index, resolveFs(index));
  assert.deepEqual(inv.packages.map((p) => [p.id, p.changedLayers, p.firstLayer, p.removedLayer, p.versions.map((v) => `${v.layer}:${v.version}`)]), [
    ['dpkg:x:amd64', [0, 1], 0, 2, ['0:1', '1:2']],
    ['dpkg:y:all', [1], 1, null, ['1:1', '2:1']],
  ]);
  assert.deepEqual(inv.warnings.map((w) => w.code), ['PACKAGE_FILES_UNKNOWN', 'PACKAGE_FILES_UNKNOWN']);

  const fs = resolveFs(index);
  const draft = (id, first, changed, paths) => ({
    pkg: { id, manager: 'dpkg', name: id, firstLayer: first, changedLayers: changed, allFiles: [], files: [], measuredBytes: 0 },
    paths, dbLayer: 0,
  });
  const owned = assignOwnership(index, fs, [draft('b', 1, [1], ['usr/share/doc/x/c', 'lib/only-b']), draft('a', 0, [0, 2], ['usr/share/doc/x/c'])]);
  assert.deepEqual(owned.packages.map((p) => [p.id, p.allFiles, p.files, p.measuredBytes]), [['a', [0, 2], [2], 1], ['b', [1, 3], [3], 1]]);
  assert.deepEqual(owned.warnings.map((w) => [w.code, w.details.packageIds]), [['OWNERSHIP_CONFLICT', ['a', 'b']]]);
});

test('packages: npm packages are directories; dev comes from the lockfiles, the parent, then package.json', () => {
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  const files = ['app/package.json', 'app/node_modules/.package-lock.json', 'app/node_modules/a/package.json', 'app/node_modules/a/i.js',
    'app/node_modules/a/node_modules/b/package.json', 'app/node_modules/@s/c/package.json', 'app/node_modules/@s/c/x/y.js',
    'app/node_modules/d/package.json', 'app/node_modules/.bin/tool', 'lib/node_modules/g/package.json',
    'app/node_modules/a/node_modules/.bin/z'];
  const index = buildIndex({ layers: 1, files: files.map((f) => [0, f, 'file', 1]) });
  index.captured = [
    { path: 'app/package.json', layer: 0, file: 0, truncated: false,
      bytes: enc({ dependencies: { a: '1' }, devDependencies: { '@s/c': '1', d: '1' } }) },
    { path: 'app/node_modules/.package-lock.json', layer: 0, file: 1, truncated: false,
      bytes: enc({ lockfileVersion: 3, packages: { 'node_modules/a': {}, 'node_modules/@s/c': { dev: true } } }) },
    { path: 'app/node_modules/a/package.json', layer: 0, file: 2, truncated: false, bytes: enc({ name: 'a', version: '1.0.0', dependencies: { b: '2' } }) },
  ];
  const inv = parsePackages(index, resolveFs(index));
  assert.deepEqual(inv.packages.map((p) => [p.id, p.version, p.dev, p.autoInstalled, p.allFiles.map((f) => files[f]), p.depends]), [
    ['npm:@s/c@app', null, true, false, ['app/node_modules/@s/c/package.json', 'app/node_modules/@s/c/x/y.js'], []],
    ['npm:a@app', '1.0.0', false, false, ['app/node_modules/a/package.json', 'app/node_modules/a/i.js'], [['b']]],
    ['npm:b@app/node_modules/a', null, false, true, ['app/node_modules/a/node_modules/b/package.json'], []],
    ['npm:d@app', null, true, false, ['app/node_modules/d/package.json'], []],
    ['npm:g@lib', null, null, null, ['lib/node_modules/g/package.json'], []],
  ]);
});

// Builds an index of n npm packages (a package.json and an index.js each), plus one duplicate path.
const npmIndex = (n) => {
  const files = [];
  for (let i = 0; i < n; i++) files.push([0, `app/node_modules/pkg${i}/package.json`, 'file', 1]);
  for (let i = 0; i < n; i++) files.push([1, `app/node_modules/pkg${i}/index.js`, 'file', 1]);
  files.push([1, 'app/node_modules/pkg0/package.json', 'file', 1]); // duplicate path, later layer
  const index = buildIndex({ layers: 2, files });
  return { files, index, fs: resolveFs(index) };
};

test('packages: npm packages are listed in linear time, duplicate paths keep the first entry', () => {
  // An absolute wall-clock bound flakes under load, so compare 4N against N (linear is ~4x, quadratic ~16x).
  // CPU time rather than wall time keeps other processes on the machine out of the measurement.
  const N = 10000;
  const small = npmIndex(N);
  const large = npmIndex(4 * N);
  const timeOf = ({ index, fs }) => {
    const c0 = process.cpuUsage();
    parsePackages(index, fs);
    const c = process.cpuUsage(c0);
    return (c.user + c.system) / 1000;
  };
  timeOf(small); // warm-up
  let tSmall = Infinity;
  let tLarge = Infinity;
  for (let rep = 0; rep < 3; rep++) { // minimum of three, interleaved, to cut noise
    tSmall = Math.min(tSmall, timeOf(small));
    tLarge = Math.min(tLarge, timeOf(large));
  }
  const ratio = tLarge / Math.max(tSmall, 1);
  assert.ok(ratio < 8, `4x the packages took ${ratio.toFixed(1)}x as long (${tSmall.toFixed(0)} ms -> ${tLarge.toFixed(0)} ms)`);
  assert.ok(tLarge < 30000, `${4 * N} npm packages took ${tLarge.toFixed(0)} ms`); // hang guard

  const { files, index, fs } = large;
  const inv = parsePackages(index, fs);
  const npm = inv.packages.filter((p) => p.manager === 'npm');
  assert.equal(npm.length, 4 * N);
  const byId = new Map(npm.map((p) => [p.id, p]));
  assert.deepEqual(byId.get('npm:pkg1@app').allFiles.map((f) => files[f][1]).sort(), ['app/node_modules/pkg1/index.js', 'app/node_modules/pkg1/package.json']);
  assert.equal(byId.get('npm:pkg0@app').firstLayer, 0);
});

// ---- real fixtures

const loaded = new Map();
const pipeline = (name) => {
  if (!loaded.has(name)) loaded.set(name, runPipeline(name));
  return loaded.get(name);
};

for (const name of FIXTURE_NAMES) {
  test(`attribute fixture ${name}: invariants on every layer`, async () => {
    const { index, attribution } = await pipeline(name);
    checkInvariants(index, attribution, name);
  });
}

/** Σ sizes of a layer's file entries whose path a package database lists, read with the pkgdb readers only. */
async function independentlyOwnedBytes(name, layer) {
  const { index } = await loadImage(name);
  const owned = new Set();
  for (const c of index.captured) {
    const r = readCaptured(c);
    if (r.status !== 'ok') continue;
    if (r.format === 'dpkg-list') r.paths.forEach((p) => owned.add(p));
    if (r.format === 'pip-record') r.files.forEach((f) => owned.add(f.resolved));
    if (r.format === 'apk-installed') r.packages.forEach((p) => p.files.forEach((f) => owned.add(f)));
  }
  const l = index.layers[layer];
  let bytes = 0;
  for (let i = l.fileStart; i < l.fileEnd; i++) {
    if (index.files[i].type === 'file' && owned.has(index.files[i].path)) bytes += index.files[i].size;
  }
  return bytes;
}

const sum = (groups) => groups.reduce((s, g) => s + g.bytes, 0);
const certainOf = (la) => la.groups.filter((g) => g.confidence === 'certain');

test('attribute fixture a: the build-essential closure is certain, and apt history names each command', async () => {
  const { attribution } = await pipeline('a');
  const [base, run] = attribution.layers;
  const ea = (await loadExpected('a')).checks.attribution;
  assert.equal(sum(certainOf(base)), await independentlyOwnedBytes('a', 0));
  assert.equal(sum(certainOf(run)), await independentlyOwnedBytes('a', 1));
  assert.equal(sum(certainOf(run)), ea.layer1CertainBytes);
  assert.ok(base.groups.every((g) => g.command === null && g.owner.kind === 'package'), 'no command labels or heuristics in the base');
  assert.ok(certainOf(run).every((g) => g.commandEvidence === 'apt-history'), 'the log labels every package of the RUN');
  const cmd = (id) => run.groups.find((g) => g.owner.packageId === id && g.confidence === 'certain');
  // Commands: 0 apt-get update, 1 build-essential, 2 curl, 3 git.
  assert.deepEqual(['gcc-14', 'build-essential', 'libc6-dev', 'curl', 'libcurl4t64', 'git', 'git-man', 'openssh-client']
    .map((n) => cmd(`dpkg:${n}:${n === 'git-man' ? 'all' : 'amd64'}`)?.command), [1, 1, 1, 2, 2, 3, 3, 3]);
  // Upgrades are in the log's Upgrade: lines of the event that caused them.
  assert.deepEqual([cmd('dpkg:libc6:amd64').command, cmd('dpkg:libc6:amd64').evidence], [1, 'upgraded 2.41-12+deb13u3 → 2.41-12+deb13u4']);
  assert.equal(cmd('dpkg:libssl3t64:amd64').command, 2);
  const byCommand = {};
  for (const g of certainOf(run)) byCommand[g.command] = (byCommand[g.command] ?? 0) + g.bytes;
  assert.deepEqual(byCommand, ea.layer1CertainBytesByCommand);
  // apt's own state goes to the last apt-get command; nothing but a few etc files is left.
  const cache = run.groups.filter((g) => g.owner.kind === 'path-heuristic');
  assert.deepEqual(cache.map((g) => [g.owner.rule, g.owner.evidence, g.command]), [['program-cache', 'apt-get', 3]]);
  assert.deepEqual(run.unattributedTop.map((x) => x.path), ['etc', 'run']);
  assert.equal(run.unattributedBytes, ea.layer1UnattributedBytes);
});

test('attribute fixture a: program-cache files are apt state, and postinst outputs belong to their packages', async () => {
  const { index, attribution } = await pipeline('a');
  const run = attribution.layers[1];
  const cache = run.groups.find((g) => g.owner.rule === 'program-cache');
  const prefixes = ['var/lib/apt/', 'var/lib/dpkg/', 'var/cache/debconf/', 'var/log/apt/', 'var/cache/apt/', 'etc/alternatives/',
    'var/cache/ldconfig/', 'var/lib/systemd/'];
  const exact = ['var/log/dpkg.log', 'var/log/alternatives.log', 'etc/ld.so.cache'];
  assert.ok(cache.files.every((f) => prefixes.some((p) => index.files[f].path.startsWith(p)) || exact.includes(index.files[f].path)),
    'program-cache holds only apt paths');
  const probable = run.groups.filter((g) => g.owner.kind === 'package' && g.confidence === 'probable');
  assert.deepEqual(probable.map((g) => g.owner.packageId).sort(), ['dpkg:ca-certificates:all', 'dpkg:libc-bin:amd64']);
  assert.ok(probable.flatMap((g) => g.files).every((f) => /^etc\/(ssl\/certs\/|ld\.so\.cache$)/.test(index.files[f].path)));
});

test('attribute fixture a: a RUN whose splitter gives up keeps its certain groups, without command labels (AC 10)', async () => {
  const text = (await readText('fixtures/dockerfiles/a.Dockerfile')).replace('RUN apt-get update \\',
    'RUN if true; then apt-get update; fi \\');
  const { model, alignment, attribution } = await runPipeline('a', { dockerfile: text });
  assert.equal(model.instructions[1].commands, null);
  assert.equal(alignment.status, 'partial');
  const run = attribution.layers[1];
  assert.equal(run.instruction, 1);
  assert.equal(sum(certainOf(run)), (await loadExpected('a')).checks.attribution.layer1CertainBytes);
  assert.ok(run.groups.every((g) => g.command === null && g.commandEvidence === null));
  assert.deepEqual(run.groups.filter((g) => g.owner.kind !== 'package').map((g) => g.owner.evidence), ['apt-get']);
});

test('attribute fixture a: with a mismatched Dockerfile only package ownership remains', async () => {
  const text = (await readText('fixtures/dockerfiles/a.Dockerfile')).replace('CMD ["bash"]', 'RUN true\nCMD ["bash"]');
  const { alignment, attribution } = await runPipeline('a', { dockerfile: text });
  const mm = (await loadExpected('a')).checks.attribution.mismatchedDockerfile;
  assert.equal(alignment.status, 'mismatch');
  for (const la of attribution.layers) {
    assert.equal(la.instruction, null);
    assert.ok(la.groups.every((g) => g.owner.kind === 'package' && g.command === null));
  }
  assert.equal(attribution.layers[1].unattributedBytes, mm.layer1ContentBytes - mm.layer1CertainBytes - mm.layer1NonCertainBytes);
});

test('attribute fixture d: pip RECORDs own the install; the cache and stdlib bytecode go to pip', async () => {
  const { index, attribution } = await pipeline('d');
  const pip = attribution.layers[6];
  const ed = (await loadExpected('d')).checks.attribution;
  assert.equal(pip.instruction, 3);
  assert.equal(sum(certainOf(pip)), await independentlyOwnedBytes('d', 6));
  assert.equal(sum(certainOf(pip)), ed.pipLayer6.certainBytes);
  // The packages this RUN installed get its only command; pip itself (installed in the base) had its bytecode written by that same command.
  for (const g of certainOf(pip)) {
    if (g.owner.packageId.startsWith('pip:pip@')) assert.deepEqual([g.command, g.commandEvidence], [0, 'order']); // pip's own bytecode, compiled by the one pip install
    else assert.deepEqual([g.command, g.commandEvidence], [0, 'order'], g.owner.packageId);
  }
  const cache = pip.groups.filter((g) => g.owner.kind === 'path-heuristic');
  assert.deepEqual(cache.map((g) => [g.owner.rule, g.owner.evidence, g.bytes, g.command]), [['program-cache', 'pip', ed.pipLayer6.programCacheBytes, 0]]);
  const cacheFiles = cache[0].files.map((f) => index.files[f].path);
  const pipCacheBytes = cache[0].files.filter((f) => index.files[f].path.startsWith('root/.cache/pip/'))
    .reduce((s, f) => s + index.files[f].size, 0);
  assert.equal(pipCacheBytes, ed.pipLayer6.pipCacheDirBytes);
  assert.ok(cacheFiles.every((p) => p.startsWith('root/.cache/pip/') || p.includes('/__pycache__/')));
  assert.equal(pip.unattributedBytes, 0);
  // COPY layers are copy-dest; base layers have no Dockerfile line.
  assert.deepEqual([5, 7].map((k) => attribution.layers[k].groups.map((g) => [g.owner.rule, g.owner.evidence, g.bytes])),
    [[['copy-dest', ed.copyDest[5].evidence, ed.copyDest[5].bytes]], [['copy-dest', ed.copyDest[7].evidence, ed.copyDest[7].bytes]]]);
  for (const k of [0, 1, 2, 3]) assert.equal(attribution.layers[k].instruction, null);
  assert.deepEqual(attribution.layers[2].unattributedTop.slice(0, 2).map((x) => x.path), ['usr/local/lib', 'usr/local/include']);
});

test('attribute fixture b: COPY . . is copy-dest, npm packages are directories, chown -R copies stay with them', async () => {
  const { attribution } = await pipeline('b');
  const eb = (await loadExpected('b')).checks.attribution;
  assert.deepEqual(attribution.layers[6].groups.map((g) => [g.owner.rule, g.confidence, g.bytes]), [['copy-dest', 'probable', eb.copyDestLayer6Bytes]]);
  const npm = attribution.layers[7];
  assert.ok(certainOf(npm).length > 150);
  assert.ok(certainOf(npm).every((g) => g.owner.packageId.startsWith('npm:') && g.command === 0 && g.commandEvidence === 'order'));
  assert.deepEqual(npm.groups.filter((g) => g.owner.kind !== 'package').map((g) => g.owner.evidence), ['npm']);
  const chown = attribution.layers[8];
  assert.equal(sum(certainOf(chown)), sum(certainOf(npm)), 'the chown copies of the packages are the same files');
  assert.ok(certainOf(chown).every((g) => g.command === null));
  assert.deepEqual(chown.groups.filter((g) => g.owner.kind !== 'package').map((g) => [g.owner.rule, g.owner.evidence, g.bytes]),
    [['chown-target', 'chown /usr/src/app', eb.chownTargetLayer8Bytes]]);
  assert.equal(chown.unattributedBytes, 0);
});

test('attribute fixtures c, e, f: output and extraction targets, apk databases', async () => {
  const c = (await pipeline('c')).attribution.layers[7];
  const ec = (await loadExpected('c')).checks.attribution;
  assert.deepEqual(c.groups.map((g) => [g.owner.rule, g.owner.evidence, g.bytes, g.command]), [
    ...ec.layer7Groups.map((x) => [x.rule, x.evidence, x.bytes, 0])]);
  const e = (await pipeline('e')).attribution.layers;
  assert.equal(sum(certainOf(e[1])), await independentlyOwnedBytes('e', 1));
  assert.deepEqual(certainOf(e[1]).filter((g) => g.command !== null).map((g) => g.command).filter((x, i, a) => a.indexOf(x) === i), [1]);
  assert.equal(e[1].unattributedBytes + e[2].unattributedBytes, 0);
  const f = (await pipeline('f')).attribution.layers;
  const ef = (await loadExpected('f')).checks.attribution.layerGroups;
  assert.deepEqual([1, 2, 5, 6].map((k) => f[k].groups.map((g) => [g.owner.rule, g.owner.evidence, g.command, g.bytes])),
    [1, 2, 5, 6].map((k) => [[ef[k].rule, ef[k].evidence, ef[k].command, ef[k].bytes]]));
});

test('attribute: dirKey cuts parents to three segments', () => {
  assert.deepEqual(['a', 'a/b', 'a/b/c/d/e', 'usr/lib/x86_64-linux-gnu/libc.so.6'].map(dirKey), ['', 'a', 'a/b/c', 'usr/lib/x86_64-linux-gnu']);
});

// One RUN of `words` commands, run through attribute(): the groups' owner rule and evidence.
const bigRun = (text, files) => {
  const v = {
    layers: 1, base: null, files: files.map((f) => [0, f, 'file', 1]),
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'RUN', 2, text, [text]]],
    pairs: [[0, 1]],
  };
  return runVector(v).attribution.layers[0].groups.map((g) => `${g.owner.rule}:${g.owner.evidence ?? g.owner.packageId}`);
};

test('attribute: the install prefix is the last one given, a bare --prefix takes the next word', () => {
  const f = ['opt/a/x', 'opt/b/x', 'opt/c/x', 'usr/local/x'];
  assert.deepEqual(bigRun('./configure --prefix=/opt/a --prefix /opt/b && make install', f), ['make-install:make install (prefix /opt/b)']);
  assert.deepEqual(bigRun('./configure --prefix /opt/b --prefix=/opt/a && make install', f), ['make-install:make install (prefix /opt/a)']);
  assert.deepEqual(bigRun('make install DESTDIR=/opt/c PREFIX=/opt/a', f), ['make-install:make install (prefix /opt/a)']);
  assert.deepEqual(bigRun('make install', f), ['make-install:make install (prefix /usr/local)']);
  // The bare --prefix is the command's last word: it has no value yet, so the earlier prefix stands ...
  assert.deepEqual(bigRun('./configure --prefix=/opt/a && make install --prefix', f), ['make-install:make install (prefix /opt/a)']);
  // ... until a later word supplies it (here `echo`, in the next command), and then --prefix=/opt/a is read as usual.
  assert.deepEqual(bigRun('make install --prefix && echo --prefix=/opt/a && make install', f).sort(),
    ['make-install:make install (prefix /opt/a)', 'make-install:make install (prefix /usr/local)']);
  // An unknowable prefix claims nothing, and a later known one replaces it.
  assert.deepEqual(bigRun('./configure --prefix=$UNSET && make install', f), []);
  assert.deepEqual(bigRun('./configure --prefix=$UNSET --prefix=/opt/c && make install', f), ['make-install:make install (prefix /opt/c)']);
});

test('attribute: a command of 200000 words is analysed, not a stack overflow', () => {
  const text = `echo ${'w '.repeat(200000)}&& ./configure --prefix=/opt/a && make install`;
  assert.deepEqual(bigRun(text, ['opt/a/x']), ['make-install:make install (prefix /opt/a)']);
  // The same through ARG and through many commands that all touch one file (the latest wins by order).
  const args = `ARG ${'a '.repeat(200000)}`;
  const v = {
    layers: 1, base: null, files: [[0, 'opt/a/x', 'file', 1]],
    instructions: [[0, 'FROM', 1, 'debian', null], [1, 'ARG', 2, args, null], [2, 'RUN', 3, 'make install PREFIX=/opt/a', ['make install PREFIX=/opt/a']]],
    pairs: [[0, 2]],
  };
  assert.deepEqual(runVector(v).attribution.layers[0].groups.map((g) => g.owner.rule), ['make-install']);
});

test('attribute: many make installs in one RUN are analysed in linear time', () => {
  // CPU time, and 4N against N (linear is ~4x, quadratic ~16x), as in the npm listing test above.
  const scenario = (n) => {
    const text = `./configure --prefix=/opt/a && ${'make install && '.repeat(n)}make install`;
    return () => {
      const c0 = process.cpuUsage();
      const got = bigRun(text, ['opt/a/x']);
      const c = process.cpuUsage(c0);
      assert.deepEqual(got, ['make-install:make install (prefix /opt/a)']);
      return (c.user + c.system) / 1000;
    };
  };
  const small = scenario(4000);
  const large = scenario(16000);
  small(); // warm-up
  let tSmall = Infinity;
  let tLarge = Infinity;
  for (let rep = 0; rep < 3; rep++) {
    tSmall = Math.min(tSmall, small());
    tLarge = Math.min(tLarge, large());
  }
  const ratio = tLarge / Math.max(tSmall, 25); // below 25 ms the small run is timer and JIT noise
  assert.ok(ratio < 8, `4x the make installs took ${ratio.toFixed(1)}x as long (${tSmall.toFixed(0)} -> ${tLarge.toFixed(0)} ms)`);
  assert.ok(tLarge < 30000, `16000 make installs took ${tLarge.toFixed(0)} ms`); // hang guard
});

test('attribute: a Dockerfile of many aligned RUNs is analysed in linear time', () => {
  // The base image's SHELL is consulted per RUN, so each RUN must not rescan the instructions before it.
  const scenario = (n) => {
    const instructions = [[0, 'FROM', 1, 'debian', null]];
    const pairs = [];
    for (let i = 0; i < n; i++) {
      instructions.push([i + 1, 'RUN', i + 2, `echo ${i}`, [`echo ${i}`]]);
      pairs.push([i, i + 1]);
    }
    const index = buildIndex({ layers: n, base: null, files: [], instructions, pairs });
    const fs = resolveFs(index);
    const packages = buildPackages(index, fs, [], undefined);
    const model = buildModel(instructions);
    const alignment = buildAlignment(n, { base: null, status: 'aligned', pairs });
    alignment.baseShell = ['/bin/sh', '-c'];
    return () => {
      const c0 = process.cpuUsage();
      const got = attribute({ index, fs, alignment, model, packages });
      const c = process.cpuUsage(c0);
      assert.equal(got.layers.length, n);
      return (c.user + c.system) / 1000;
    };
  };
  const small = scenario(10000);
  const large = scenario(40000);
  small(); // warm-up
  let tSmall = Infinity;
  let tLarge = Infinity;
  for (let rep = 0; rep < 3; rep++) {
    tSmall = Math.min(tSmall, small());
    tLarge = Math.min(tLarge, large());
  }
  const ratio = tLarge / Math.max(tSmall, 25);
  assert.ok(ratio < 8, `4x the RUNs took ${ratio.toFixed(1)}x as long (${tSmall.toFixed(0)} -> ${tLarge.toFixed(0)} ms)`);
  assert.ok(tLarge < 30000, `40000 RUNs took ${tLarge.toFixed(0)} ms`); // hang guard
});
