// pkgdb readers: dpkg status and lists, apk installed and
// world, pip RECORD, package.json, apt history.
//
// Real data: fixtures/captured/<name>.json holds the retained captured copies
// of fixtures a, c, d and e with their bytes (tools/dump-captured.mjs). The
// readers' output is cross-checked against things read independently of
// them: the per-layer dpkg summaries in the index dumps, the final
// filesystem (resolve-fs), and the Dockerfiles.

import { test, assert } from './runner.js';
import { base64ToBytes, loadIndexDump, readRepoFile, readText } from './env.js';
import { pkgdbFormat, readCaptured } from '../engine/pkgdb/index.js';
import { dpkgListOwner, readDpkgList, readDpkgStatus } from '../engine/pkgdb/dpkg.js';
import { readApkInstalled, readApkWorld } from '../engine/pkgdb/apk.js';
import { metadataEssentials, readPipMetadata, readPipRecord } from '../engine/pkgdb/pip.js';
import { parseToml, readPyproject } from '../engine/pkgdb/pyproject.js';
import { readPackageJson, readPackageLock } from '../engine/pkgdb/npm.js';
import { readAptHistory } from '../engine/pkgdb/apt-history.js';
import { summarizeDpkgStatus } from '../engine/dpkg-status.js';
import { resolveFs } from '../engine/resolve-fs.js';

const CAPTURED_FIXTURES = ['a', 'c', 'd', 'e'];
const enc = (s) => new TextEncoder().encode(s);
const SITE = 'usr/local/lib/python3.13/site-packages';

// ---- helpers

const cache = new Map();
function loadFixture(name) {
  if (!cache.has(name)) {
    cache.set(name, (async () => {
      const [text, index] = await Promise.all([readText(`fixtures/captured/${name}.json`), loadIndexDump(name)]);
      assert.ok(text, `fixtures/captured/${name}.json is missing; run tools/dump-captured.mjs`);
      const dump = JSON.parse(text);
      const captured = dump.captured.map(({ bytesBase64, ...rest }) => ({ ...rest, bytes: base64ToBytes(bytesBase64) }));
      const byPath = new Map(captured.map((c) => [c.path, c]));
      return { dump, captured, byPath, index, fs: resolveFs(index) };
    })());
  }
  return cache.get(name);
}

function ok(result, label = 'result') {
  assert.equal(result.status, 'ok', `${label}: ${result.reason ?? ''} ${result.message ?? ''} (line ${result.line ?? '-'})`);
  return result;
}

function bad(result, reason, line) {
  assert.equal(result.status, 'unparseable', `expected ${reason}, got an ok result`);
  assert.equal(result.reason, reason, `reason (${result.message})`);
  if (line !== undefined) assert.equal(result.line, line, `line of ${reason} (${result.message})`);
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length > 0);
  return result;
}

function names(list) {
  return list.map((d) => d.name);
}

/** Deterministic PRNG (mulberry32). */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- committed captured bytes

test('pkgdb fixtures: the committed captured bytes are the ones the index dumps describe', async () => {
  for (const name of CAPTURED_FIXTURES) {
    const { dump, captured, index } = await loadFixture(name);
    assert.equal(dump.schemaVersion, 1);
    assert.equal(dump.fixture, name);
    assert.equal(dump.imageId, index.imageId, `${name} imageId`);
    assert.deepEqual(captured.map((c) => [c.path, c.layer, c.file, c.truncated, c.bytes.length]),
      index.captured.map((c) => [c.path, c.layer, c.file, c.truncated, c.byteLength]), `${name} captured`);
    const status = captured.find((c) => c.path === 'var/lib/dpkg/status');
    if (status) {
      const last = index.dpkgSummaries[index.dpkgSummaries.length - 1];
      assert.deepEqual(summarizeDpkgStatus(status.bytes, status.layer), last, `${name}: status bytes give the dumped summary`);
    }
  }
});

test('pkgdb fixtures: every captured copy is read', async () => {
  const seen = {};
  for (const name of CAPTURED_FIXTURES) {
    const { captured } = await loadFixture(name);
    for (const c of captured) {
      const r = readCaptured(c);
      const key = `${name} ${r.format} ${r.status}${r.reason ? ` ${r.reason}` : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
      assert.equal(r.status, 'ok', `${name} ${c.path}: ${r.message}`);
    }
  }
  assert.deepEqual(seen, {
    'a dpkg-list ok': 193,
    'a dpkg-status ok': 1,
    'a apt-history ok': 1,
    'c apk-world ok': 1,
    'c apk-installed ok': 1,
    'c package-lock ok': 1, // the Go tree's package-lock.json
    'c package-json ok': 1,
    'd dpkg-list ok': 87,
    'd dpkg-status ok': 1,
    'd apt-history ok': 1,
    'd pip-record ok': 15,
    'e apk-world ok': 1,
    'e apk-installed ok': 1,
  });
});

// ---- fixture a: dpkg and apt history

test('pkgdb fixture a: the dpkg status database', async () => {
  const { byPath, index } = await loadFixture('a');
  const bytes = byPath.get('var/lib/dpkg/status').bytes;
  const db = ok(readDpkgStatus(bytes));
  assert.equal(db.packages.length, 193);
  assert.deepEqual(db.warnings, []);
  assert.ok(db.packages.every((p) => p.want === 'install' && p.flag === 'ok' && p.state === 'installed'));
  // Same identity fields as the lenient per-layer summary of the same bytes.
  assert.deepEqual(db.packages.map((p) => ({
    name: p.name, arch: p.arch, version: p.version, installedSizeKb: p.installedSizeKb, state: p.state,
  })), index.dpkgSummaries[1].entries);
  // Field counts of the raw file (grep '^Depends:' etc.).
  assert.equal(db.packages.filter((p) => p.depends.length > 0).length, 158);
  assert.equal(db.packages.filter((p) => p.preDepends.length > 0).length, 22);
  assert.equal(db.packages.filter((p) => p.recommends.length > 0).length, 31);

  const get = (n) => db.packages.find((p) => p.name === n);
  const git = get('git');
  assert.deepEqual([git.version, git.arch, git.installedSizeKb, git.multiArch, git.listName],
    ['1:2.47.3-0+deb13u1', 'amd64', 49154, 'foreign', 'git']);
  assert.deepEqual(git.recommends.map((c) => names(c)), [['ca-certificates'], ['patch'], ['less'], ['ssh-client']]);
  assert.deepEqual(git.depends.at(-1), [{ name: 'git-man', arch: null, op: '<<', version: '1:2.47.3-.' }]);
  assert.deepEqual(get('gcc').recommends, [[
    { name: 'libc6-dev', arch: null, op: null, version: null },
    { name: 'libc-dev', arch: null, op: null, version: null },
  ]]);
  assert.deepEqual(get('build-essential').depends.map((c) => names(c)),
    [['libc6-dev', 'libc-dev'], ['gcc'], ['g++'], ['make'], ['dpkg-dev']]);
  assert.deepEqual(get('build-essential').recommends, []);
  const libc = get('libc6');
  assert.deepEqual([libc.version, libc.multiArch, libc.listName, libc.installedSizeKb], ['2.41-12+deb13u4', 'same', 'libc6:amd64', 13226]);
  assert.deepEqual([get('adduser').arch, get('adduser').listName, get('adduser').line], ['all', 'adduser', 1]);
});

test('pkgdb fixture a: each installed package has exactly the .list file dpkg names it by', async () => {
  const { captured } = await loadFixture('a');
  const db = ok(readDpkgStatus(captured.find((c) => c.path === 'var/lib/dpkg/status').bytes));
  const owners = captured.filter((c) => c.path.endsWith('.list')).map((c) => {
    const o = dpkgListOwner(c.path);
    assert.ok(o, c.path);
    return o.arch === null ? o.name : `${o.name}:${o.arch}`;
  });
  assert.deepEqual([...owners].sort(), db.packages.map((p) => p.listName).sort());
});

test('pkgdb fixture a: every path of every .list file is in the final image', async () => {
  const { captured, fs, index } = await loadFixture('a');
  let paths = 0;
  const types = {};
  for (const c of captured.filter((x) => x.path.endsWith('.list'))) {
    const list = ok(readDpkgList(c.bytes), c.path);
    assert.ok(list.paths.length > 0, `${c.path} lists files`);
    for (const p of list.paths) {
      paths++;
      const i = fs.visible.get(p);
      assert.ok(i !== undefined, `${c.path}: ${p} is not in the final image`);
      types[index.files[i].type] = (types[index.files[i].type] ?? 0) + 1;
    }
  }
  assert.equal(paths, 22337);
  assert.deepEqual(types, { dir: 4401, file: 13934, symlink: 4000, hardlink: 2 });
  const git = ok(readDpkgList(captured.find((c) => c.path === 'var/lib/dpkg/info/git.list').bytes));
  assert.deepEqual(git.paths.slice(0, 3), ['etc', 'etc/bash_completion.d', 'etc/bash_completion.d/git-prompt']);
});

test('pkgdb fixture a: apt history is the three installs of the RUN, and exactly the packages layer 1 added', async () => {
  const { byPath, index } = await loadFixture('a');
  const log = byPath.get('var/log/apt/history.log');
  assert.equal(log.layer, 1);
  const h = ok(readAptHistory(log.bytes));
  assert.deepEqual(h.events.map((e) => [e.line, e.startDate, e.endDate, e.commandLine]), [
    [2, '2026-09-16  12:11:00', '2026-09-16  12:11:17', 'apt-get install -y build-essential'],
    [8, '2026-09-16  12:11:45', '2026-09-16  12:11:51', 'apt-get install -y curl'],
    [14, '2026-09-16  12:12:29', '2026-09-16  12:12:32', 'apt-get install -y git'],
  ]);
  assert.deepEqual(h.events.map((e) => e.install.filter((x) => !x.automatic).map((x) => x.name)),
    [['build-essential'], ['curl'], ['git']]);
  assert.deepEqual(h.events.map((e) => e.install.length), [64, 30, 21]);
  assert.deepEqual(h.events.flatMap((e) => e.upgrade.map((u) => `${u.name}:${u.arch} ${u.fromVersion} → ${u.version}`)), [
    'libc6:amd64 2.41-12+deb13u3 → 2.41-12+deb13u4',
    'perl-base:amd64 5.40.1-6 → 5.40.1-6+deb13u1',
    'libc-bin:amd64 2.41-12+deb13u3 → 2.41-12+deb13u4',
    'openssl-provider-legacy:amd64 3.5.6-1~deb13u2 → 3.5.7-1~deb13u2',
    'libssl3t64:amd64 3.5.6-1~deb13u2 → 3.5.7-1~deb13u2',
  ]);
  assert.ok(h.events.every((e) => e.remove.length + e.purge.length + e.reinstall.length + e.downgrade.length === 0));
  assert.ok(h.events.every((e) => e.requestedBy === null && e.error === null));

  // The installs are exactly the packages that the dpkg summaries show appearing in layer 1.
  const [base, top] = index.dpkgSummaries;
  const before = new Set(base.entries.map((e) => e.name));
  const added = top.entries.filter((e) => !before.has(e.name)).map((e) => e.name).sort();
  assert.deepEqual(h.events.flatMap((e) => e.install.map((x) => x.name)).sort(), added);
  // Every install and upgrade left the version the status file records.
  const version = new Map(top.entries.map((e) => [e.name, e.version]));
  for (const x of h.events.flatMap((e) => [...e.install, ...e.upgrade])) {
    assert.equal(x.arch, 'amd64');
    assert.equal(x.version, version.get(x.name), x.name);
  }
});

// ---- fixture d: dpkg on a slim base, apt history with a purge, pip

test('pkgdb fixture d: status and history agree with the per-layer summaries', async () => {
  const { byPath, index } = await loadFixture('d');
  const db = ok(readDpkgStatus(byPath.get('var/lib/dpkg/status').bytes));
  assert.equal(db.packages.length, 87);
  const log = byPath.get('var/log/apt/history.log');
  assert.equal(log.layer, 2);
  const h = ok(readAptHistory(log.bytes));
  assert.deepEqual(h.events.map((e) => [e.commandLine.split(' ').slice(0, 3).join(' '), e.install.length, e.upgrade.length,
    e.purge.length]), [
    ['apt-get install -y', 3, 2, 0],
    ['apt-get install -y', 144, 0, 0],
    ['apt-get purge -y', 0, 0, 138],
  ]);
  assert.deepEqual(names(h.events[0].install), ['netbase', 'ca-certificates', 'openssl']);
  assert.deepEqual(h.events[0].install.map((x) => x.automatic), [false, false, true]);
  // layer 1 = base + event 1; layer 2 = layer 1 + event 2 − event 3.
  const [s0, s1, s2] = index.dpkgSummaries.map((s) => new Set(s.entries.map((e) => e.name)));
  const plus = (set, xs) => new Set([...set, ...names(xs)]);
  const minus = (set, xs) => new Set([...set].filter((n) => !names(xs).includes(n)));
  const sorted = (set) => [...set].sort();
  assert.deepEqual(sorted(plus(s0, h.events[0].install)), sorted(s1));
  assert.deepEqual(sorted(minus(plus(s1, h.events[1].install), h.events[2].purge)), sorted(s2));
  assert.deepEqual(sorted(s2), db.packages.map((p) => p.name).sort());
});

test('pkgdb fixture d: .list paths missing from the image are exactly the slim base\'s dpkg path-excludes', async () => {
  const { captured, fs, index } = await loadFixture('d');
  const excluded = ['usr/share/doc/', 'usr/share/man/', 'usr/share/locale/', 'usr/share/info/', 'usr/share/lintian/'];
  let present = 0;
  let missing = 0;
  for (const c of captured.filter((x) => x.path.endsWith('.list'))) {
    for (const p of ok(readDpkgList(c.bytes), c.path).paths) {
      if (fs.visible.has(p)) {
        present++;
      } else {
        missing++;
        assert.ok(excluded.some((d) => p.startsWith(d)), `${c.path}: ${p} is missing and not path-excluded`);
      }
    }
  }
  // 7322 paths in the 87 lists, root lines not counted.
  assert.deepEqual([present, missing], [3671, 3651]);
  assert.ok(index.files.some((f) => f.path === 'etc/dpkg/dpkg.cfg.d/docker' && f.layer === 0), 'the slim dpkg filter exists');
});

test('pkgdb fixture d: pip RECORDs name the installed distributions and match the files byte for byte', async () => {
  const { captured, fs, index } = await loadFixture('d');
  const records = captured.filter((c) => pkgdbFormat(c.path) === 'pip-record')
    .map((c) => ({ c, r: ok(readPipRecord(c.bytes, { path: c.path }), c.path) }));
  assert.deepEqual(records.map(({ c, r }) => `${c.layer} ${r.name} ${r.version}`), [
    '2 pip 26.2.1',
    '6 blinker 1.9.0', '6 certifi 2026.7.22', '6 charset_normalizer 3.5.1', '6 click 8.5.0', '6 flask 3.1.3',
    '6 gunicorn 26.2.0', '6 idna 3.19', '6 itsdangerous 2.2.0', '6 jinja2 3.1.6', '6 markupsafe 3.0.3',
    '6 numpy 2.5.3', '6 requests 2.34.2', '6 urllib3 2.8.0', '6 werkzeug 3.1.8',
  ]);
  for (const { r } of records) {
    assert.equal(r.location, SITE);
    assert.deepEqual(r.warnings, []);
  }
  assert.equal(records.find(({ r }) => r.name === 'charset_normalizer').r.normalizedName, 'charset-normalizer');

  // requirements.txt names what layer 6 installed (the rest are its dependencies).
  const req = (await readText('fixtures/dockerfiles/apps/python/requirements.txt'))
    .split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('=='));
  const installed = new Map(records.map(({ r }) => [r.normalizedName, r.version]));
  assert.equal(req.length, 14);
  for (const [n, v] of req) {
    assert.equal(installed.get(n.toLowerCase().replace(/[-_.]+/g, '-')), v, `requirement ${n}==${v}`);
  }

  let sized = 0;
  const missing = [];
  for (const { r } of records) {
    const pyc = r.files.filter((f) => f.path.endsWith('.pyc'));
    assert.ok(pyc.every((f) => f.size === null && f.hash === null), `${r.name}: compiled files carry no hash or size`);
    for (const f of r.files) {
      assert.ok(f.resolved !== null, f.path);
      const i = fs.visible.get(f.resolved);
      if (i === undefined) {
        missing.push(`${r.name} ${f.path}`);
        continue;
      }
      if (f.size !== null) {
        sized++;
        assert.equal(index.files[i].size, f.size, `${r.name}: ${f.path}`);
        assert.equal(index.files[i].type, 'file');
      }
    }
  }
  assert.equal(sized, 1796);
  // pip's own compiled files were removed in the same RUN of the base image: never in any layer.
  assert.equal(missing.length, 84);
  const ever = new Set(index.files.map((f) => f.path));
  assert.ok(missing.every((m) => m.startsWith('pip ') && m.endsWith('.pyc') && !ever.has(`${SITE}/${m.slice(4)}`)));
  const flask = records.find(({ r }) => r.name === 'flask').r;
  assert.deepEqual(flask.files[0], {
    path: '../../../bin/flask', resolved: 'usr/local/bin/flask',
    hash: 'sha256=-i6VwANZs49zF9usB0TLNvMwL4sP5wCGW6lh9MqS9x4', size: 165,
  });
  assert.deepEqual(flask.files.find((f) => f.path.endsWith('/RECORD')), {
    path: 'flask-3.1.3.dist-info/RECORD', resolved: `${SITE}/flask-3.1.3.dist-info/RECORD`, hash: null, size: null,
  });
});

// ---- fixtures c and e: apk; c: package.json

test('pkgdb fixture e: apk database and world against the Dockerfile and the image', async () => {
  const { byPath, fs, index } = await loadFixture('e');
  const db = ok(readApkInstalled(byPath.get('lib/apk/db/installed').bytes));
  assert.equal(db.packages.length, 32);
  const world = ok(readApkWorld(byPath.get('etc/apk/world').bytes));
  assert.deepEqual(names(world.atoms), ['alpine-baselayout', 'alpine-keys', 'alpine-release', 'apk-tools', 'bash',
    'busybox', 'ca-certificates', 'curl', 'jq', 'musl-utils']);
  assert.ok(world.atoms.every((a) => !a.conflict && a.raw === a.name));
  const installed = new Set(names(db.packages));
  for (const n of names(world.atoms)) assert.ok(installed.has(n), `world names ${n}, which is installed`);
  // The Dockerfile's apk add lines.
  for (const n of ['curl', 'ca-certificates', 'jq', 'bash']) assert.ok(names(world.atoms).includes(n));

  const curl = db.packages.find((p) => p.name === 'curl');
  assert.deepEqual({ ...curl, line: undefined }, {
    name: 'curl', version: '8.22.0-r0', arch: 'x86_64', installedBytes: 285023, packageBytes: 178668, origin: 'curl',
    depends: ['libcurl=8.22.0-r0', 'so:libc.musl-x86_64.so.1', 'so:libcurl.so.4', 'so:libz.so.1'],
    provides: ['wcurl=8.22.0-r0', 'cmd:curl=8.22.0-r0', 'cmd:wcurl=8.22.0-r0'],
    replaces: ['wcurl'],
    files: ['usr/bin/curl', 'usr/bin/wcurl'],
    dirs: ['usr', 'usr/bin'],
    line: undefined,
  });
  assert.deepEqual(db.packages.find((p) => p.name === 'bash').depends, ['/bin/sh', 'so:libc.musl-x86_64.so.1', 'so:libreadline.so.8']);

  let files = 0;
  const missingDirs = [];
  for (const p of db.packages) {
    assert.ok(p.installedBytes !== null && p.packageBytes !== null, p.name);
    for (const f of p.files) {
      files++;
      const i = fs.visible.get(f);
      assert.ok(i !== undefined, `${p.name}: ${f} is not in the final image`);
      assert.ok(['file', 'symlink'].includes(index.files[i].type), f);
    }
    for (const d of p.dirs) {
      const i = fs.visible.get(d);
      if (i === undefined) missingDirs.push(`${p.name} ${d}`);
      else assert.equal(index.files[i].type, 'dir', `${p.name}: ${d}`);
    }
  }
  // Mount points the minirootfs does not ship; no layer has them.
  assert.deepEqual(missingDirs, ['alpine-baselayout dev/pts', 'alpine-baselayout dev/shm']);
  assert.ok(!index.files.some((f) => f.path === 'dev/pts' || f.path === 'dev/shm'));
  assert.equal(files, 350);
  // Nobody owns a path twice.
  const all = db.packages.flatMap((p) => p.files);
  assert.equal(new Set(all).size, all.length);
});

test('pkgdb fixture c: apk database of the golang base and the Go tree\'s package.json', async () => {
  const { byPath, fs } = await loadFixture('c');
  const db = ok(readApkInstalled(byPath.get('lib/apk/db/installed').bytes));
  assert.equal(db.packages.length, 17);
  assert.equal(db.packages.flatMap((p) => p.files).length, 234);
  for (const f of db.packages.flatMap((p) => p.files)) assert.ok(fs.visible.has(f), f);
  assert.deepEqual(db.packages.flatMap((p) => p.dirs.filter((d) => !fs.visible.has(d))), ['dev/pts', 'dev/shm']);
  const world = ok(readApkWorld(byPath.get('etc/apk/world').bytes));
  assert.deepEqual(names(world.atoms), ['alpine-baselayout', 'alpine-keys', 'alpine-release', 'apk-tools', 'busybox',
    'ca-certificates', 'musl-utils']);

  const path = 'usr/local/go/src/cmd/vendor/golang.org/x/telemetry/package.json';
  const pj = ok(readCaptured(byPath.get(path)));
  assert.deepEqual([pj.format, pj.name, pj.version], ['package-json', null, null]);
  assert.deepEqual(pj.dependencies, [{ name: '@observablehq/plot', spec: '0.6.9' }, { name: 'd3', spec: '7.8.5' }]);
  assert.deepEqual(names(pj.devDependencies), ['@typescript-eslint/eslint-plugin', '@typescript-eslint/parser', 'eslint',
    'eslint-config-prettier', 'npm-run-all', 'prettier', 'stylelint', 'stylelint-config-standard', 'typescript']);
  assert.deepEqual([pj.optionalDependencies, pj.peerDependencies, pj.inBoth, pj.warnings], [[], [], [], []]);
  const lock = ok(readCaptured(byPath.get('usr/local/go/src/cmd/vendor/golang.org/x/telemetry/package-lock.json')));
  // Counted with JSON.parse: 367 `packages` keys including the root "", 324 with "dev": true.
  assert.deepEqual([lock.format, lock.lockfileVersion, lock.packages.length, lock.packages.filter((p) => p.dev).length],
    ['package-lock', 3, 366, 324]);
  assert.deepEqual(lock.packages[0], { key: 'node_modules/@aashutoshrathi/word-wrap', dev: true });
});

test('pkgdb: package-lock.json of fixture b\'s app, and the lockfile v1 tree', async () => {
  const lock = ok(readPackageLock(await readRepoFile('fixtures/dockerfiles/apps/node/package-lock.json')));
  const get = (key) => lock.packages.find((p) => p.key === key);
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual([get('node_modules/express').dev, get('node_modules/eslint').dev], [false, true]);
  assert.ok(lock.packages.every((p) => p.key.startsWith('node_modules/')));
  const v1 = ok(readPackageLock(enc(JSON.stringify({
    lockfileVersion: 1,
    dependencies: { a: { version: '1', dependencies: { b: { version: '2', dev: true } } }, c: { version: '3', dev: true } },
  }))));
  assert.deepEqual(v1.packages, [
    { key: 'node_modules/a', dev: false }, { key: 'node_modules/a/node_modules/b', dev: true }, { key: 'node_modules/c', dev: true },
  ]);
  assert.deepEqual(ok(readPackageLock(enc('﻿{"packages":{"":{},"node_modules/x":{"devOptional":true}}}'))).packages,
    [{ key: 'node_modules/x', dev: false }]);
  bad(readPackageLock(enc('{"packages":')), 'BAD_JSON');
  bad(readPackageLock(enc('[]')), 'BAD_SHAPE');
  bad(readPackageLock(enc('{"packages":[]}')), 'BAD_SHAPE');
  bad(readPackageLock(enc('{"packages":{"node_modules/x":1}}')), 'BAD_SHAPE');
  bad(readPackageLock(enc('{"packages":{"node_modules/x":{"dev":"yes"}}}')), 'BAD_SHAPE');
  bad(readPackageLock(enc('{"dependencies":{"a":{"dependencies":5}}}')), 'BAD_SHAPE');
  assert.equal(readCaptured({ path: 'app/package-lock.json', bytes: enc('{}'), truncated: false }).format, 'package-lock');
});

test('pkgdb: package.json of fixture b\'s app (the COPY . . source)', async () => {
  const pj = ok(readPackageJson(await readRepoFile('fixtures/dockerfiles/apps/node/package.json')));
  assert.deepEqual([pj.name, pj.version], ['notes-api', '1.4.0']);
  assert.deepEqual(pj.dependencies, [{ name: 'express', spec: '5.2.1' }, { name: 'morgan', spec: '1.12.1' }]);
  assert.deepEqual(names(pj.devDependencies), ['@eslint/js', 'eslint', 'globals', 'nodemon']);
});

test('pkgdb fixture b: the app package.json in the image has the committed one\'s size', async () => {
  const index = await loadIndexDump('b');
  const inImage = index.captured.find((c) => c.path === 'usr/src/app/package.json');
  const repo = await readRepoFile('fixtures/dockerfiles/apps/node/package.json');
  assert.equal(inImage.byteLength, repo.length);
});

// ---- dispatcher

test('pkgdb: pkgdbFormat follows the capture patterns', () => {
  const cases = {
    'var/lib/dpkg/status': 'dpkg-status',
    'var/lib/dpkg/info/libc6:amd64.list': 'dpkg-list',
    'var/lib/dpkg/info/x.md5sums': null,
    'var/lib/dpkg/info/sub/x.list': null,
    'lib/apk/db/installed': 'apk-installed',
    'etc/apk/world': 'apk-world',
    'usr/lib/python3/dist-packages/six-1.16.0.dist-info/RECORD': 'pip-record',
    'site-packages/a-1.dist-info/RECORD': 'pip-record',
    'usr/lib/python3/site-packages/a-1.egg-info/RECORD': null,
    'package.json': 'package-json',
    'app/node_modules/@scope/pkg/package.json': 'package-json',
    'var/log/apt/history.log': 'apt-history',
    'var/log/apt/history.log.1.gz': 'apt-history',
    'var/log/apt/term.log': null,
    'var/log/dpkg.log': null,
    'app/package-lock.json': 'package-lock',
    'package-lock.json': 'package-lock',
    'app/node_modules/.package-lock.json': 'package-lock',
    'node_modules/.package-lock.json': 'package-lock',
    'app/x.package-lock.json': null,
    'etc/passwd': null,
  };
  for (const [path, format] of Object.entries(cases)) assert.equal(pkgdbFormat(path), format, path);
});

test('pkgdb: readCaptured passes the path and the truncated flag, and names what it cannot read', () => {
  const rec = enc('a/__init__.py,sha256=abc,0\n');
  const path = 'x/site-packages/a-1.0.dist-info/RECORD';
  assert.equal(ok(readCaptured({ path, bytes: rec, truncated: false })).name, 'a');
  bad(readCaptured({ path, bytes: rec, truncated: true }), 'TRUNCATED');
  bad(readCaptured({ path: 'etc/passwd', bytes: rec, truncated: false }), 'UNKNOWN_FORMAT');
  bad(readCaptured({ path: 'var/log/dpkg.log', bytes: rec, truncated: false }), 'UNKNOWN_FORMAT');
  bad(readCaptured(null), 'UNKNOWN_FORMAT');
  bad(readCaptured({ path: 42 }), 'UNKNOWN_FORMAT');
  bad(readCaptured({ path: 'etc/apk/world' }), 'NOT_BYTES');
});

// ---- shared prechecks

const TEXT_READERS = {
  'dpkg-status': (b, o) => readDpkgStatus(b, o),
  'apk-installed': (b, o) => readApkInstalled(b, o),
  'apk-world': (b, o) => readApkWorld(b, o),
  'pip-record': (b, o) => readPipRecord(b, { path: `${SITE}/a-1.dist-info/RECORD`, ...o }),
  'apt-history': (b, o) => readAptHistory(b, o),
};
const ALL_READERS = {
  ...TEXT_READERS,
  'dpkg-list': (b, o) => readDpkgList(b, o),
  'package-json': (b, o) => readPackageJson(b, o),
  'package-lock': (b, o) => readPackageLock(b, o),
};

test('pkgdb: every reader refuses non-bytes and truncated captures', () => {
  for (const [format, read] of Object.entries(ALL_READERS)) {
    for (const input of [null, undefined, 'text', 42, new ArrayBuffer(4), [1, 2]]) {
      const r = bad(read(input), 'NOT_BYTES');
      assert.equal(r.format, format);
      assert.equal(r.line, null);
    }
    bad(read(enc('anything\n'), { truncated: true }), 'TRUNCATED');
    for (const opts of [null, 5, 'x', []]) {
      const r = read(new Uint8Array(0), opts);
      assert.ok(r.status === 'ok' || r.reason === 'BAD_PATH' || r.reason === 'BAD_JSON', `${format} with opts ${JSON.stringify(opts)}`);
    }
    bad(read(new Uint8Array(0), { truncated: true }), 'TRUNCATED');
  }
});

test('pkgdb: text readers refuse gzip, non-UTF-8, NUL, a BOM and a missing final newline', () => {
  for (const [format, read] of Object.entries(TEXT_READERS)) {
    bad(read(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])), 'GZIP');
    bad(read(new Uint8Array([0x50, 0x3a, 0xff, 0x0a])), 'NOT_TEXT');
    bad(read(enc('P:x\nV:1\0\n')), 'NOT_TEXT', 2);
    bad(read(enc('\ufeffPackage: x\n')), 'SYNTAX', 1);
    bad(read(enc('first line\nsecond')), 'NO_FINAL_NEWLINE', 2);
    const empty = ok(read(new Uint8Array(0)), `${format} empty`);
    assert.equal(empty.format, format);
  }
  // The byte-level readers make their own versions of these checks.
  bad(readDpkgList(new Uint8Array([0x1f, 0x8b, 0x0a])), 'SYNTAX', 1);
  bad(readDpkgList(enc('/usr\n/usr/bin')), 'NO_FINAL_NEWLINE');
  bad(readPackageJson(new Uint8Array([0x1f, 0x8b, 8, 0])), 'GZIP');
  bad(readPackageJson(new Uint8Array([0x7b, 0xff, 0x7d])), 'NOT_TEXT');
});

test('pkgdb: no reader throws, and a cut that is not at a line end is never read as complete', async () => {
  const random = rng(20260917);
  const samples = {};
  for (const name of CAPTURED_FIXTURES) {
    const { captured } = await loadFixture(name);
    for (const c of captured) {
      const f = pkgdbFormat(c.path);
      if (f && f !== 'none' && !samples[f]) samples[f] = c;
    }
  }
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(ALL_READERS).sort());
  const readers = {
    ...ALL_READERS,
    'pip-record': (b, o) => readPipRecord(b, { path: samples['pip-record'].path, ...o }),
  };
  let calls = 0;
  const check = (format, bytes, opts, label) => {
    let r;
    try {
      r = readers[format](bytes, opts);
    } catch (e) {
      assert.fail(`${format} threw on ${label}: ${e?.stack ?? e}`);
    }
    calls++;
    assert.ok(r.status === 'ok' || r.status === 'unparseable', `${format} ${label}: status ${r.status}`);
    assert.equal(r.format, format);
    if (r.status === 'unparseable') {
      assert.ok(/^[A-Z_]+$/.test(r.reason), `${format} ${label}: reason ${r.reason}`);
      assert.ok(r.line === null || (Number.isInteger(r.line) && r.line >= 1), `${format} ${label}: line ${r.line}`);
    } else {
      assert.ok(Array.isArray(r.warnings));
    }
    return r;
  };
  for (const [format, sample] of Object.entries(samples)) {
    const full = sample.bytes;
    check(format, full, {}, 'the real file');
    for (let k = 0; k < 40; k++) {
      const noise = new Uint8Array(Math.floor(random() * 300));
      for (let i = 0; i < noise.length; i++) noise[i] = Math.floor(random() * 256);
      check(format, noise, {}, 'random bytes');
      const cut = Math.floor(random() * full.length);
      const prefix = full.subarray(0, cut);
      const r = check(format, prefix, {}, `a cut at ${cut}`);
      if (format !== 'package-json' && cut > 0 && prefix[cut - 1] !== 0x0a) {
        assert.equal(r.status, 'unparseable', `${format}: a cut at byte ${cut} must not read as a whole file`);
      }
      assert.equal(check(format, prefix, { truncated: true }, 'a flagged cut').reason, 'TRUNCATED');
      const end = full.length <= 20000 ? full.length : full.lastIndexOf(0x0a, 19999) + 1;
      const flipped = full.slice(0, end);
      for (let m = 0; m < 5; m++) flipped[Math.floor(random() * flipped.length)] = Math.floor(random() * 256);
      check(format, flipped, {}, 'flipped bytes');
    }
  }
  assert.ok(calls > 1000);
});

// ---- dpkg status (synthetic)

const STATUS = `Package: libfoo1
Status: install ok installed
Priority: optional
Installed-Size: 42
Architecture: amd64
Multi-Arch: same
Version: 1:2.0-1
Depends: libc6 (>= 2.34),
 libbar | libbaz:any (<< 3), libqux (>>1.0)
Pre-Depends: dpkg (>= 1.15)
Recommends: foo-data (= 1:2.0-1), old (< 2) | older (> 1)
Description: a library
 with a long description
 .
 Package: not-a-field
Conffiles:
 /etc/foo.conf 0123456789abcdef

package: tool
STATUS: deinstall ok config-files
architecture: all
version: 3
depends:

Package: nover
Status: purge ok not-installed
Architecture:

Package: odd
Status: install reinstreq half-installed
`;

test('dpkg status: fields, folded relations, case-insensitive names, states', () => {
  const db = ok(readDpkgStatus(enc(STATUS)));
  assert.deepEqual(db.packages.map((p) => [p.name, p.arch, p.version, p.multiArch, p.installedSizeKb, p.want, p.flag, p.state,
    p.listName, p.line]), [
    ['libfoo1', 'amd64', '1:2.0-1', 'same', 42, 'install', 'ok', 'installed', 'libfoo1:amd64', 1],
    ['tool', 'all', '3', null, null, 'deinstall', 'ok', 'config-files', 'tool', 19],
    ['nover', null, null, null, null, 'purge', 'ok', 'not-installed', 'nover', 25],
    ['odd', null, null, null, null, 'install', 'reinstreq', 'half-installed', 'odd', 29],
  ]);
  const [foo, tool] = db.packages;
  assert.deepEqual(foo.depends, [
    [{ name: 'libc6', arch: null, op: '>=', version: '2.34' }],
    [{ name: 'libbar', arch: null, op: null, version: null }, { name: 'libbaz', arch: 'any', op: '<<', version: '3' }],
    [{ name: 'libqux', arch: null, op: '>>', version: '1.0' }],
  ]);
  assert.deepEqual(foo.preDepends, [[{ name: 'dpkg', arch: null, op: '>=', version: '1.15' }]]);
  assert.deepEqual(foo.recommends, [
    [{ name: 'foo-data', arch: null, op: '=', version: '1:2.0-1' }],
    [{ name: 'old', arch: null, op: '<', version: '2' }, { name: 'older', arch: null, op: '>', version: '1' }],
  ]);
  assert.deepEqual([tool.depends, tool.recommends], [[], []]);
  assert.deepEqual(db.warnings, []);
});

test('dpkg status: separators, spacing and unusual characters in values', () => {
  const db = ok(readDpkgStatus(enc('\n\nPackage: a\nStatus: install ok installed\nVersion: 1 \n \t\n'
    + 'Package: b\nStatus:  purge  ok  not-installed\nDescription: line\u2028separator\n\n\n')));
  assert.deepEqual(db.packages.map((p) => [p.name, p.version, p.want, p.state, p.line]),
    [['a', '1', 'install', 'installed', 3], ['b', null, 'purge', 'not-installed', 7]]);
  assert.equal(ok(readDpkgStatus(enc('Package  : spaced\nStatus: install ok installed\nVersion: 2\n'))).packages[0].name, 'spaced');
  bad(readDpkgStatus(enc('Package: a\r\nStatus: install ok installed\r\n')), 'SYNTAX', 1);
  bad(readDpkgStatus(enc('Package: a\nStatus: install ok installed\nVersion: 1\n\r\n')), 'SYNTAX', 4);
});

test('dpkg status: what dpkg refuses is unparseable', () => {
  const S = 'Status: install ok installed\nVersion: 1\n';
  const cases = [
    [' Package: a\n', 'SYNTAX', 1],
    ['Package: a\nnot a field\n', 'SYNTAX', 2],
    ['Package: a\n-Weird: x\n', 'SYNTAX', 2],
    ['Package: a\nVersion: 1\nversion: 2\n', 'DUPLICATE', 3],
    [`Package: a\n${S}\nPackage: a\n${S}`, 'DUPLICATE', 5],
    [`Package: a\n${S}\nPackage: a\n${S}Architecture: amd64\n`, 'OK'],
    ['Package: a\nVersion: 1\n', 'MISSING_FIELD', 1],
    ['Version: 1\nStatus: install ok installed\n', 'MISSING_FIELD', 1],
    ['Package: a\nStatus: install ok installed\n', 'MISSING_FIELD', 1],
    ['Package: a\nStatus: install ok unpacked\nArchitecture: all\n', 'MISSING_FIELD', 1],
    [`Package: -a\n${S}`, 'BAD_VALUE', 1],
    [`Package: a b\n${S}`, 'BAD_VALUE', 1],
    ['Package: a\nStatus: install ok\nVersion: 1\n', 'BAD_VALUE', 2],
    ['Package: a\nStatus: install ok installed now\nVersion: 1\n', 'BAD_VALUE', 2],
    ['Package: a\nStatus: want ok installed\nVersion: 1\n', 'BAD_VALUE', 2],
    ['Package: a\nStatus: install bad installed\nVersion: 1\n', 'BAD_VALUE', 2],
    ['Package: a\nStatus: install ok\n installed\nVersion: 1\n', 'BAD_VALUE', 2],
    ['Package: a\nStatus: install ok installed\nVersion: 1 2\n', 'BAD_VALUE', 3],
    ['Package: a\nStatus: install ok installed\nVersion:\n', 'BAD_VALUE', 3],
    ['Package: a\nStatus: install ok installed\nVersion: 1_0\n', 'BAD_VALUE', 3],
    [`Package: a\n${S}Installed-Size: 1.5\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Installed-Size: -1\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Installed-Size:\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b (>= 1_0)\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b (=>1)\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Architecture: amd 64\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Multi-Arch: maybe\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b [amd64]\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b <!nocheck>\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b,\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b, , c\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Recommends: b |\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Pre-Depends: b (=> 1)\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b (>= 1\n`, 'BAD_VALUE', 4],
    [`Package: a\n${S}Depends: b (>= 1 2)\n`, 'BAD_VALUE', 4],
  ];
  for (const [text, reason, line] of cases) {
    if (reason === 'OK') ok(readDpkgStatus(enc(text)), 'one name on two architectures');
    else bad(readDpkgStatus(enc(text)), reason, line);
  }
});

// ---- dpkg lists (synthetic)

test('dpkg list: normalized paths, the root dropped, dpkg\'s own refusals', () => {
  const list = ok(readDpkgList(enc('/.\n/usr\n/usr//share/./doc/\n/opt/../x\n/usr/bin/a b\n')));
  assert.deepEqual(list.paths, ['usr', 'usr/share/doc', 'opt/../x', 'usr/bin/a b']);
  assert.deepEqual(ok(readDpkgList(new Uint8Array(0))).paths, []);
  // A name that is not UTF-8 decodes the way tar-reader decodes entry names: byte by byte,
  // without loss, so it never equals the UTF-8 name that looks the same.
  const latin = new Uint8Array([0x2f, 0x63, 0x61, 0x66, 0xe9, 0x0a]);
  assert.deepEqual(ok(readDpkgList(latin)).paths, [`caf${String.fromCharCode(0xdce9)}`]);
  assert.deepEqual(ok(readDpkgList(enc('/caf\u00e9\n'))).paths, ['caf\u00e9']);
  bad(readDpkgList(enc('/usr\n\n/usr/bin\n')), 'SYNTAX', 2);
  bad(readDpkgList(enc('/usr\nusr/bin\n')), 'SYNTAX', 2);
  bad(readDpkgList(enc('/usr\n/usr/b\0in\n')), 'NOT_TEXT', 2);
  bad(readDpkgList(enc('/usr\n/usr/bin')), 'NO_FINAL_NEWLINE');
  bad(readDpkgList(enc('/usr\n'), { truncated: true }), 'TRUNCATED');
});

test('dpkg list: the owning package comes from the file name', () => {
  assert.deepEqual(dpkgListOwner('var/lib/dpkg/info/libc6:amd64.list'), { name: 'libc6', arch: 'amd64' });
  assert.deepEqual(dpkgListOwner('var/lib/dpkg/info/g++-14.list'), { name: 'g++-14', arch: null });
  assert.deepEqual(dpkgListOwner('var/lib/dpkg/info/libstdc++6:i386.list'), { name: 'libstdc++6', arch: 'i386' });
  for (const p of ['var/lib/dpkg/info/a:b:c.list', 'var/lib/dpkg/info/-x.list', 'var/lib/dpkg/info/x:.list',
    'var/lib/dpkg/info/x.md5sums', 'var/lib/dpkg/x.list', 'var/lib/dpkg/info/.list', 'var/lib/dpkg/info/a b.list']) {
    assert.equal(dpkgListOwner(p), null, p);
  }
});

// ---- apk (synthetic)

const APK = `C:Q1abc=
P:tool
V:1.0-r0
A:x86_64
S:100
I:250
T:a tool
o:tool-src
D:so:libc.musl-x86_64.so.1 /bin/sh !other
p:cmd:tool=1.0-r0
r:oldtool
q:100
k:5
x:ignored lower-case field
F:
R:rootfile
F:usr/bin
M:0:0:755
R:tool
a:0:0:755
Z:Q1def=
R:tool2
F:etc/tool

P:empty
V:2


`;

test('apk installed: fields, file list and directories', () => {
  const db = ok(readApkInstalled(enc(APK)));
  assert.deepEqual(db.packages, [
    {
      name: 'tool', version: '1.0-r0', arch: 'x86_64', installedBytes: 250, packageBytes: 100, origin: 'tool-src',
      depends: ['so:libc.musl-x86_64.so.1', '/bin/sh', '!other'], provides: ['cmd:tool=1.0-r0'], replaces: ['oldtool'],
      files: ['rootfile', 'usr/bin/tool', 'usr/bin/tool2'], dirs: ['', 'usr/bin', 'etc/tool'], line: 1,
    },
    {
      name: 'empty', version: '2', arch: null, installedBytes: null, packageBytes: null, origin: null,
      depends: [], provides: [], replaces: [], files: [], dirs: [], line: 25,
    },
  ]);
});

test('apk installed: what apk refuses is unparseable', () => {
  const H = 'P:a\nV:1\n';
  const cases = [
    ['P:a\nno colon\n', 'SYNTAX', 2],
    ['P:a\nPP:x\n', 'SYNTAX', 2],
    ['P:a\n1:x\n', 'SYNTAX', 2],
    ['P:a\nx\n', 'SYNTAX', 2],
    ['P:a\r\nV:1\r\n', 'SYNTAX', 1],
    ['F:usr\nP:a\nV:1\n', 'SYNTAX', 1],
    [`${H}R:x\n`, 'SYNTAX', 3],
    [`${H}M:0:0:755\n`, 'SYNTAX', 3],
    [`${H}F:usr\nZ:Q1=\n`, 'SYNTAX', 4],
    [`${H}F:usr\nR:x\nF:bin\na:0:0:755\n`, 'SYNTAX', 6],
    [`${H}X:new feature\n`, 'UNKNOWN_FIELD', 3],
    [`${H}S:12k\n`, 'BAD_VALUE', 3],
    [`${H}I:-1\n`, 'BAD_VALUE', 3],
    [`${H}t:soon\n`, 'BAD_VALUE', 3],
    [`${H}F:usr\nR:a/b\n`, 'BAD_VALUE', 4],
    [`${H}F:usr\nR:\n`, 'BAD_VALUE', 4],
    ['P:\nV:1\n', 'BAD_VALUE', 1],
    ['V:1\nA:x86\n', 'MISSING_FIELD', 1],
    ['P:a\nA:x86\n', 'MISSING_FIELD', 1],
    ['P:a\nV:1\nP:b\n', 'DUPLICATE', 3],
    [`${H}D:x\nD:y\n`, 'DUPLICATE', 4],
    [`${H}\n${H}`, 'DUPLICATE', 4],
  ];
  for (const [text, reason, line] of cases) bad(readApkInstalled(enc(text)), reason, line);
});

test('apk world: atoms, names and conflicts', () => {
  const w = ok(readApkWorld(enc('curl\nbash>=5.2 jq@edge  !busybox-extras\nso:libz.so.1\n/bin/sh\nfoo~1.2\npinned><Q1xyz=\n')));
  assert.deepEqual(w.atoms.map((a) => [a.raw, a.name, a.conflict]), [
    ['curl', 'curl', false],
    ['bash>=5.2', 'bash', false],
    ['jq@edge', 'jq', false],
    ['!busybox-extras', 'busybox-extras', true],
    ['so:libz.so.1', 'so:libz.so.1', false],
    ['/bin/sh', '/bin/sh', false],
    ['foo~1.2', 'foo', false],
    ['pinned><Q1xyz=', 'pinned', false],
  ]);
  bad(readApkWorld(enc('curl\n!\n')), 'SYNTAX', 2);
  bad(readApkWorld(enc('>=1.0\n')), 'SYNTAX', 1);
  bad(readApkWorld(enc('@edge\n')), 'SYNTAX', 1);
  assert.deepEqual(ok(readApkWorld(enc('\n\n'))).atoms, []);
});

// ---- pip RECORD (synthetic)

test('pip RECORD: the package comes from the path, and only an unambiguous one', () => {
  const body = enc('x.py,,\n');
  const r = ok(readPipRecord(body, { path: 'opt/venv/lib/python3.12/site-packages/Foo.Bar_baz-2.0.post1+local.dist-info/RECORD' }));
  assert.deepEqual([r.name, r.normalizedName, r.version, r.location],
    ['Foo.Bar_baz', 'foo-bar-baz', '2.0.post1+local', 'opt/venv/lib/python3.12/site-packages']);
  assert.equal(ok(readPipRecord(body, { path: 'usr/lib/python3/dist-packages/six-1.16.0.dist-info/RECORD' })).location,
    'usr/lib/python3/dist-packages');
  assert.equal(ok(readPipRecord(body, { path: 'site-packages/a-1.dist-info/RECORD' })).location, 'site-packages');
  for (const path of [
    undefined, null, 42, '',
    'usr/lib/python3/site-packages/a-b-1.0.dist-info/RECORD',
    'usr/lib/python3/site-packages/a.dist-info/RECORD',
    'usr/lib/python3/site-packages/-1.0.dist-info/RECORD',
    'usr/lib/python3/site-packages/a-.dist-info/RECORD',
    'usr/lib/python3/site-packages/a-1 0.dist-info/RECORD',
    'usr/lib/python3/packages/a-1.0.dist-info/RECORD',
    'usr/lib/python3/site-packages/a-1.0.egg-info/RECORD',
    'usr/lib/python3/site-packages/a-1.0.dist-info/METADATA',
  ]) {
    bad(readPipRecord(body, { path }), 'BAD_PATH');
  }
  bad(readPipRecord(body), 'BAD_PATH');
});

test('pip RECORD: CSV rows, hashes, sizes and resolved paths', () => {
  const text = [
    'pkg/__init__.py,sha256=AbC-_x,1234',
    '"pkg/with,comma.py",sha256=q,0',
    '"pkg/with ""quote"".py",,',
    '"pkg/multi',
    'line.py",md5=abc+/=,7',
    '../../../bin/tool,sha256=t,10',
    '/etc/pkg.conf,,5',
    'pkg-1.0.dist-info/RECORD,,',
  ].join('\r\n');
  const r = ok(readPipRecord(enc(`${text}\r\n`), { path: 'usr/lib/python3.12/site-packages/pkg-1.0.dist-info/RECORD' }));
  assert.deepEqual(r.files, [
    { path: 'pkg/__init__.py', resolved: 'usr/lib/python3.12/site-packages/pkg/__init__.py', hash: 'sha256=AbC-_x', size: 1234 },
    { path: 'pkg/with,comma.py', resolved: 'usr/lib/python3.12/site-packages/pkg/with,comma.py', hash: 'sha256=q', size: 0 },
    { path: 'pkg/with "quote".py', resolved: 'usr/lib/python3.12/site-packages/pkg/with "quote".py', hash: null, size: null },
    { path: 'pkg/multi\r\nline.py', resolved: 'usr/lib/python3.12/site-packages/pkg/multi\r\nline.py', hash: 'md5=abc+/=', size: 7 },
    { path: '../../../bin/tool', resolved: 'usr/bin/tool', hash: 'sha256=t', size: 10 },
    { path: '/etc/pkg.conf', resolved: 'etc/pkg.conf', hash: null, size: 5 },
    { path: 'pkg-1.0.dist-info/RECORD', resolved: 'usr/lib/python3.12/site-packages/pkg-1.0.dist-info/RECORD', hash: null, size: null },
  ]);
  assert.deepEqual(r.warnings, []);
});

test('pip RECORD: malformed rows are unparseable', () => {
  const path = `${SITE}/a-1.dist-info/RECORD`;
  const cases = [
    ['a.py,,\n\nb.py,,\n', 'SYNTAX', 2],
    ['a.py,,\nb.py,\n', 'SYNTAX', 2],
    ['a.py,,,\n', 'SYNTAX', 1],
    ['a.py\n', 'SYNTAX', 1],
    ['a"b.py,,\n', 'SYNTAX', 1],
    ['"a.py"x,,\n', 'SYNTAX', 1],
    ['"a.py,,\n', 'SYNTAX', 1],
    ['a.py\r,,\n', 'SYNTAX', 1],
    ['a.py,sha256,1\n', 'BAD_VALUE', 1],
    ['a.py,=abc,1\n', 'BAD_VALUE', 1],
    ['a.py,sha256=,1\n', 'BAD_VALUE', 1],
    ['a.py,,-1\n', 'BAD_VALUE', 1],
    ['a.py,,1.5\n', 'BAD_VALUE', 1],
    ['a.py,, 1\n', 'BAD_VALUE', 1],
    [',,\n', 'BAD_VALUE', 1],
    ['a.py,,\nb.py,,\na.py,,\n', 'DUPLICATE', 3],
    ['a.py,,\n../../../../../../../../escape,,\n', 'BAD_VALUE', 2],
    ['a.py,,\n/,,\n', 'BAD_VALUE', 2],
    ['../../../../..,,\n', 'BAD_VALUE', 1],
  ];
  for (const [text, reason, line] of cases) bad(readPipRecord(enc(text), { path }), reason, line);
});

// ---- package.json (synthetic)

test('package.json: dependency sections in order, safely', () => {
  const r = ok(readPackageJson(enc('\ufeff{"name":"x","version":"1.0.0","dependencies":{"b":"^1","a":"2","__proto__":"3"},'
    + '"devDependencies":{"a":"2","jest":"29"},"optionalDependencies":{"fsevents":"*"},"peerDependencies":{"react":">=18"},'
    + '"dependencies2":5}')));
  assert.deepEqual([r.name, r.version], ['x', '1.0.0']);
  assert.deepEqual(r.dependencies, [{ name: 'b', spec: '^1' }, { name: 'a', spec: '2' }, { name: '__proto__', spec: '3' }]);
  assert.deepEqual(names(r.devDependencies), ['a', 'jest']);
  assert.deepEqual(r.optionalDependencies, [{ name: 'fsevents', spec: '*' }]);
  assert.deepEqual(r.peerDependencies, [{ name: 'react', spec: '>=18' }]);
  assert.deepEqual(r.inBoth, ['a']);
  assert.equal(Object.getPrototypeOf(r.dependencies[2]), Object.prototype);

  const odd = ok(readPackageJson(enc('{"name":null,"version":null,"dependencies":null,"devDependencies":{"a":"1","a":"2"}}')));
  assert.deepEqual([odd.name, odd.version, odd.dependencies, odd.devDependencies, odd.warnings],
    [null, null, [], [{ name: 'a', spec: '2' }], []]);
  const bare = ok(readPackageJson(enc('{}')));
  assert.deepEqual([bare.name, bare.dependencies, bare.devDependencies, bare.warnings], [null, [], [], []]);
});

test('package.json: what is not a package manifest is unparseable', () => {
  const r = bad(readPackageJson(enc('{\n  "name": "x",\n  "dependencies": {\n    "a": "1"\n    "b": "2"\n  }\n}\n')), 'BAD_JSON');
  assert.ok(r.line === null || r.line === 5, `line ${r.line}`);
  for (const text of ['', '   ', '{"a":1', 'null x', "{'a':1}"]) bad(readPackageJson(enc(text)), 'BAD_JSON');
  for (const text of ['[]', 'null', '"x"', '42', '{"dependencies":[]}', '{"devDependencies":"a"}',
    '{"dependencies":{"a":1}}', '{"peerDependencies":{"a":null}}', '{"optionalDependencies":true}',
    '{"dependencies":{"a":{"version":"1"}}}', '{"name":5}', '{"version":[1]}', '{"name":{}}']) {
    bad(readPackageJson(enc(text)), 'BAD_SHAPE');
  }
});

// ---- apt history (synthetic)

const HISTORY = `
Start-Date: 2026-01-01  10:00:00
Commandline: apt-get install -y foo
Requested-By: builder (1000)
Install: foo:amd64 (1.0-1), libfoo:amd64 (1.0-1, automatic), noarch (2)
Reinstall: bar:all (3)
Upgrade: libc6:amd64 (2.41-1, 2.41-2)
Downgrade: baz:amd64 (2:1.0, 1:9.9)
Remove: old:amd64 (0.1)
Purge: gone:i386 (1~beta)
Comment: a key apt may add later
Error: Sub-process /usr/bin/dpkg returned an error code (1)
End-Date: 2026-01-01  10:00:05

Start-Date: 2026-01-02  11:00:00
Commandline: apt-get install -y killed
`;

test('apt history: every key and change list, and an event cut short by a kill', () => {
  const h = ok(readAptHistory(enc(HISTORY)));
  assert.equal(h.events.length, 2);
  const [e1, e2] = h.events;
  assert.deepEqual([e1.line, e1.startDate, e1.endDate, e1.commandLine, e1.requestedBy, e1.error], [
    2, '2026-01-01  10:00:00', '2026-01-01  10:00:05', 'apt-get install -y foo', 'builder (1000)',
    'Sub-process /usr/bin/dpkg returned an error code (1)',
  ]);
  const change = (name, arch, version, fromVersion = null, automatic = false) => ({ name, arch, version, fromVersion, automatic });
  assert.deepEqual(e1.install, [change('foo', 'amd64', '1.0-1'), change('libfoo', 'amd64', '1.0-1', null, true),
    change('noarch', null, '2')]);
  assert.deepEqual(e1.reinstall, [change('bar', 'all', '3')]);
  assert.deepEqual(e1.upgrade, [change('libc6', 'amd64', '2.41-2', '2.41-1')]);
  assert.deepEqual(e1.downgrade, [change('baz', 'amd64', '1:9.9', '2:1.0')]);
  assert.deepEqual(e1.remove, [change('old', 'amd64', '0.1')]);
  assert.deepEqual(e1.purge, [change('gone', 'i386', '1~beta')]);
  assert.deepEqual([e2.line, e2.commandLine, e2.endDate, e2.install], [15, 'apt-get install -y killed', null, []]);
  assert.deepEqual(ok(readAptHistory(enc('\n\n'))).events, []);
  assert.deepEqual(ok(readAptHistory(enc('Start-Date: x\nCommandline:\n'))).events[0].commandLine, '');
});

test('apt history: what apt does not write is unparseable', () => {
  const S = 'Start-Date: 2026-01-01  10:00:00\n';
  const cases = [
    ['Commandline: apt-get install x\n', 'SYNTAX', 1],
    [`\n${S}\nInstall: a:amd64 (1)\n`, 'SYNTAX', 4],
    [`${S}this is not a field\n`, 'SYNTAX', 2],
    [`${S}Commandline:apt\n`, 'SYNTAX', 2],
    [`${S}Commandline: a\r\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1)\nInstall: b:amd64 (1)\n`, 'DUPLICATE', 3],
    [`${S}Start-Date: again\n`, 'DUPLICATE', 2],
    [`${S}Install: \n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1), \n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1),b:amd64 (1)\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64(1)\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1) b\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1, manual)\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1, automatic, x)\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 ()\n`, 'SYNTAX', 2],
    [`${S}Install: a:amd64 (1 2)\n`, 'SYNTAX', 2],
    [`${S}Upgrade: a:amd64 (1)\n`, 'SYNTAX', 2],
    [`${S}Downgrade: a:amd64 (1, 2, 3)\n`, 'SYNTAX', 2],
    [`${S}Remove: a:amd64 (1, automatic)\n`, 'SYNTAX', 2],
    [`${S}Purge: a:b:c (1)\n`, 'SYNTAX', 2],
  ];
  for (const [text, reason, line] of cases) bad(readAptHistory(enc(text)), reason, line);
});

test('pkgdb: pyproject.toml gives the project requirements and each dependency group, extras kept', () => {
  const text = `# a uv workspace member
[project]
name = "My_App"
dependencies = [
  "fastapi[standard] >=0.110",  # with extras
  'psycopg[Binary,pool]',
  "pydantic>=2; python_version >= '3.9'",
]
[project.optional-dependencies]
s3 = ["boto3"]

[dependency-groups]
lint = ["ruff"]
dev = [
  "pytest>=8",
  { include-group = "lint" },
  { include-group = "Typing" },
]
typing = ["mypy"]

[tool.uv]
dev-dependencies = ["coverage"]
"default-groups" = ["dev"]

[tool.poetry.dependencies]
python = "^3.12"
Django = { version = "^5", extras = ["argon2"] }
[tool.poetry.group.dev.dependencies]
black = "*"
[tool.pdm.dev-dependencies]
docs = ["sphinx"]
[[tool.something.list]]
a = 1979-05-27 07:32:00Z
b = """multi
line"""
c = '''lit\\eral'''
`;
  const r = readPyproject(enc(text));
  assert.equal(r.status, 'ok', r.message);
  assert.equal(r.name, 'my-app');
  assert.deepEqual(r.prod, [
    { name: 'boto3', extras: [] }, { name: 'django', extras: ['argon2'] }, { name: 'fastapi', extras: ['standard'] },
    { name: 'psycopg', extras: ['binary', 'pool'] }, { name: 'pydantic', extras: [] },
  ]);
  assert.deepEqual(r.groups.map((g) => [g.name, g.requires.map((x) => x.name)]), [
    ['dev', ['black', 'coverage', 'mypy', 'pytest', 'ruff']], ['docs', ['sphinx']], ['lint', ['ruff']], ['typing', ['mypy']],
  ]);
  const doc = parseToml(text);
  assert.equal(doc.tool.something.list[0].b, 'multi\nline');
  assert.equal(doc.tool.something.list[0].c, 'lit\\eral');
  assert.equal(Object.getPrototypeOf(doc), null);
  // A group that includes itself ends; an unknown include is skipped.
  const loop = readPyproject(enc('[dependency-groups]\ndev = [{include-group = "dev"}, {include-group = "nope"}, "x"]\n'));
  assert.deepEqual(loop.groups, [{ name: 'dev', requires: [{ name: 'x', extras: [] }] }]);
  const cases = [
    ['a = 1\na = 2\n', 'DUPLICATE', 2],
    ['[t]\n[t]\n', 'DUPLICATE', 2],
    ['a = "x\n', 'SYNTAX', 1],
    ['a = [1, 2\nb = 3\n', 'SYNTAX', 2],
    ['a = 1 b\n', 'SYNTAX', 1],
    ['[a\n', 'SYNTAX', 1],
    ['a = "\\q"\n', 'SYNTAX', 1],
    ['__proto__ = 1\n[__proto__]\n', 'DUPLICATE', 2],
  ];
  for (const [t, reason, line] of cases) bad(readPyproject(enc(t)), reason, line);
});

test('pkgdb: METADATA gives the requirements with their extras and the extras their markers tie them to', () => {
  const path = 'app/.venv/lib/python3.12/site-packages/psycopg-3.2.dist-info/METADATA';
  const text = 'Metadata-Version: 2.4\nName: psycopg\nVersion: 3.2\nSummary: a\n  long summary\n'
    + 'Requires-Dist: typing-extensions>=4.6\nRequires-Dist: psycopg-binary==3.2; implementation_name != "pypy" and extra == "binary"\n'
    + 'Requires-Dist: mypy>=1.14; extra == \'dev\' or extra == "test"\nRequires-Dist: Psycopg_Pool[X]; extra == "pool"\n\n'
    + 'Requires-Dist: not-a-header\n';
  const r = readPipMetadata(enc(text), { path });
  assert.equal(r.status, 'ok', r.message);
  assert.equal(r.normalizedName, 'psycopg');
  assert.equal(r.location, 'app/.venv/lib/python3.12/site-packages');
  assert.deepEqual(r.requires, [
    { name: 'typing-extensions', extras: [], onExtras: null },
    { name: 'psycopg-binary', extras: [], onExtras: ['binary'] },
    { name: 'mypy', extras: [], onExtras: ['dev', 'test'] },
    { name: 'psycopg-pool', extras: ['x'], onExtras: ['pool'] },
  ]);
  // The image reader keeps only what is read here; parsing that gives the same answer.
  const kept = metadataEssentials(enc(text));
  assert.equal(kept.ended, true);
  assert.equal(new TextDecoder().decode(kept.bytes), 'Name: psycopg\nRequires-Dist: typing-extensions>=4.6\n'
    + 'Requires-Dist: psycopg-binary==3.2; implementation_name != "pypy" and extra == "binary"\n'
    + 'Requires-Dist: mypy>=1.14; extra == \'dev\' or extra == "test"\nRequires-Dist: Psycopg_Pool[X]; extra == "pool"\n');
  assert.deepEqual(readPipMetadata(kept.bytes, { path }).requires, r.requires);
  const crlf = metadataEssentials(enc('NAME: a\r\nRequires-Dist: b;\r\n  extra == "x"\r\nSummary: s\r\n'));
  assert.deepEqual([new TextDecoder().decode(crlf.bytes), crlf.ended], ['NAME: a\nRequires-Dist: b;\n  extra == "x"\n', false]);
  assert.deepEqual(readPipMetadata(crlf.bytes, { path }).requires, [{ name: 'b', extras: [], onExtras: ['x'] }]);
  bad(readPipMetadata(enc('Name: a\nno colon here\n'), { path }), 'SYNTAX', null);
  bad(readPipMetadata(enc('Name: -a\n'), { path }), 'BAD_VALUE', null);
  bad(readPipMetadata(enc('Name: a\n'), { path: 'usr/lib/a.dist-info/METADATA' }), 'BAD_PATH', null);
  assert.equal(pkgdbFormat(path), 'pip-metadata');
  assert.equal(pkgdbFormat('app/pyproject.toml'), 'pyproject');
  assert.equal(pkgdbFormat('app/.venv/lib/python3.12/site-packages/x/pyproject.toml'), null);
});
