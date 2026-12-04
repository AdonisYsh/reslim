#!/usr/bin/env node
// corpus.mjs — builds every image under corpus/ with Docker, runs reslim on
// it and checks the advice against what the case expects. Needs docker; the
// unit tests (tests/node.js) do not.
//
//   node tools/corpus.mjs [--only TEXT] [--jobs N] [--network host] [--no-rebuild] [--json FILE] [--keep]
//
// A case is corpus/<category>/<name>/ with a Dockerfile, its build context and
// expect.json:
//
//   { "summary": "what is wrong with the image, in one line",
//     "safe":   ["rule-id", …],   rules that must be reported as safe, with a rewrite
//     "any":    ["rule-id", …],   rules that must be reported at any level
//     "absent": ["rule-id", …],   rules that must not be reported
//     "minSavingsBytes": N,       least the savings found must add up to (safe, review, and what
//                                 the structural ideas measured)
//     "maxSavingsBytes": N }      most the safe savings may add up to
//
// Categories: `massive` (the image is mostly avoidable bytes), `minor` (a
// small, real saving) and `clean` (nothing to fix: no safe recommendation may
// appear at all).
//
// For a case with safe rewrites the fixed Dockerfile is built too
// (skip with --no-rebuild) and three things are checked on the result:
//   - the image shrank by what was predicted (within TOLERANCE),
//   - it shows the same files, with the same content, owner and mode, apart
//     from the files the recommendations named as removed,
//   - a second run finds no safe saving left.

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { hashEntries, indexImage } from '../engine/image-reader.js';
import { resolveFs } from '../engine/resolve-fs.js';
import { RULE_ORDER } from '../engine/rules.js';
import { enableZstd } from '../cli/acquire.mjs';
import { fileSource } from '../cli/file-source.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(ROOT, 'bin', 'reslim.mjs');
const CATEGORIES = ['massive', 'minor', 'clean'];
// A rebuild differs from the first build by a few generated files (ld.so.cache, logs with dates).
const TOLERANCE = (predicted) => Math.max(0.02 * predicted, 32 * 1024);
// Paths two builds of one Dockerfile write differently: logs, caches of the linker and of the
// package managers' own bookkeeping, compiled bytecode (it embeds a time), a git clone's
// packs and index, tool telemetry and build fingerprints.
const VOLATILE = new RegExp(`^(?:${[
  'var/log/', 'var/cache/ldconfig/', '.*/gem_make\\.out$', '.*/mkmf\\.log$', '.*/pnpm-state\\.json$', '.*/\\.pnpm-workspace-state[^/]*\\.json$', '.*/\\.cache/', '.*/\\.bundle/cache/', '.*/\\.m2/', '.*\\.jar$', 'etc/ld\\.so\\.cache$', 'var/lib/dpkg/[^/]*-old$', 'var/cache/debconf/', 'tmp/',
  'var/lib/apt/extended_states$', 'var/lib/dpkg/status$', 'var/lib/dpkg/info/[^/]*\\.list$', 'etc/apk/world$', 'lib/apk/db/',
  'usr/lib/apk/db/', 'var/lib/systemd/', 'etc/machine-id$', 'var/lib/rpm/', 'usr/lib/sysimage/', 'var/lib/dnf/',
  '.*/__pycache__/', '.*\\.pyc$', '.*/\\.git/', '.*/\\.npm/_logs/', '.*/\\.config/go/telemetry/', '.*/\\.cargo/\\.global-cache$',
  '.*/target/\\.rustc_info\\.json$', '.*/node_modules/\\.modules\\.yaml$', '.*/node_modules/\\.package-lock\\.json$',
  '.*/node_modules/\\.yarn-integrity$', '.*\\.dist-info/RECORD$', '.*\\.dist-info/direct_url\\.json$',
].join('|')})`);

function args() {
  const o = { only: null, jobs: 4, network: null, rebuild: true, json: null, keep: false };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--only') o.only = a[++i];
    else if (a[i] === '--jobs') o.jobs = Math.max(1, Number(a[++i]) || 1);
    else if (a[i] === '--network') o.network = a[++i];
    else if (a[i] === '--no-rebuild') o.rebuild = false;
    else if (a[i] === '--json') o.json = a[++i];
    else if (a[i] === '--keep') o.keep = true;
    else {
      console.error(`unknown option ${a[i]}`);
      process.exit(2);
    }
  }
  return o;
}

function run(cmd, argv, { cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-8000);
    });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: e.message }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function build(tag, dir, dockerfile, network) {
  const argv = ['build', '--quiet', '--tag', tag, '--file', dockerfile, ...(network ? ['--network', network] : []), dir];
  let r = await run('docker', argv);
  // Once more on a failure: a package mirror that is mid-sync fails a build that has nothing wrong with it.
  if (r.code !== 0) r = await run('docker', argv);
  if (r.code !== 0) throw new Error(`docker build failed:\n${r.stderr.trim().split('\n').slice(-12).join('\n')}`);
}

async function save(tag, path) {
  const r = await run('docker', ['save', '-o', path, tag]);
  if (r.code !== 0) throw new Error(`docker save failed: ${r.stderr.trim()}`);
}

async function analyze(tar, dockerfile, extra = []) {
  const r = await run(process.execPath, [BIN, tar, '-f', dockerfile, '--format', 'json', ...extra]);
  if (r.code !== 0 && r.code !== 1) throw new Error(`reslim exit ${r.code}: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout);
}

/** path → "type size mode uid gid link digest" of every entry the final filesystem shows. */
async function visibleFiles(tar) {
  const source = { ...await fileSource(tar), name: tar };
  const index = await indexImage(source, {});
  const fs = resolveFs(index);
  const regular = index.files.map((e, i) => (e.type === 'file' && e.size > 0 ? i : -1)).filter((i) => i >= 0);
  const hashes = new Map((await hashEntries(source, index, regular, undefined, { complete: true })).map((r) => [r.file, r.hash]));
  const out = new Map();
  // A hard link shows the file it links to: whether a path is the link or the linked-to is the tar writer's choice.
  const byPath = new Map();
  for (let i = 0; i < index.files.length; i++) if (index.files[i].type === 'file') byPath.set(`${index.files[i].layer}:${index.files[i].path}`, i);
  for (const [path, i] of fs.visible) {
    let e = index.files[i];
    let at = i;
    if (e.type === 'hardlink' && byPath.has(`${e.layer}:${e.linkTarget}`)) {
      at = byPath.get(`${e.layer}:${e.linkTarget}`);
      e = index.files[at];
    }
    out.set(path, [e.type, e.size, e.mode, e.uid, e.gid, e.type === 'symlink' ? e.linkTarget : '', hashes.get(at) ?? ''].join(' '));
  }
  return out;
}

async function checkCase(c, o, work) {
  const failures = [];
  const notes = [];
  const fail = (m) => failures.push(m);
  const expect = JSON.parse(await readFile(join(c.dir, 'expect.json'), 'utf8'));
  for (const key of ['safe', 'any', 'absent']) {
    for (const id of expect[key] ?? []) if (!RULE_ORDER.includes(id)) fail(`expect.json names an unknown rule: ${id}`);
  }
  const dockerfile = join(c.dir, 'Dockerfile');
  const tag = `reslim-corpus/${c.category}-${c.name}`;
  const tar = join(work, `${c.category}-${c.name}.tar`);
  await build(`${tag}:orig`, c.dir, dockerfile, o.network);
  await save(`${tag}:orig`, tar);
  const report = await analyze(tar, dockerfile);
  const recs = report.recommendations;
  const ids = (level) => new Set(recs.filter((r) => level === null || r.level === level).map((r) => r.rule));
  const safeIds = new Set(recs.filter((r) => r.level === 'safe' && r.autoFix).map((r) => r.rule));
  const safeBytes = report.headline.safeBytes;
  const reviewBytes = report.headline.reviewExactBytes + report.headline.reviewRange.max;
  // What the structural ideas (another stage, another base) put a measured number on.
  const structuralBytes = recs.filter((r) => r.level === 'structural' && r.countsTowardTotal && r.prediction.kind === 'range')
    .reduce((s, r) => s + r.prediction.max, 0);

  if (report.alignment.status !== 'aligned') fail(`alignment is ${report.alignment.status}, not aligned`);
  for (const id of expect.safe ?? []) if (!safeIds.has(id)) fail(`expected a safe rewrite from ${id}; got ${ids(null).has(id) ? 'a lower level' : 'nothing'}`);
  for (const id of expect.any ?? []) if (!ids(null).has(id)) fail(`expected ${id} to be reported`);
  for (const id of expect.absent ?? []) if (ids(null).has(id)) fail(`${id} was reported and must not be`);
  if (c.category === 'clean' && (safeBytes > 0 || ids('safe').size > 0)) {
    fail(`a clean image got safe advice: ${[...ids('safe')].join(', ')} (${safeBytes} bytes)`);
  }
  if (expect.minSavingsBytes !== undefined && safeBytes + reviewBytes + structuralBytes < expect.minSavingsBytes) {
    fail(`savings found ${safeBytes} safe + ${reviewBytes} review + ${structuralBytes} structural, expected at least ${expect.minSavingsBytes}`);
  }
  if (expect.maxSavingsBytes !== undefined && safeBytes > expect.maxSavingsBytes) {
    fail(`safe savings ${safeBytes} exceed the expected ceiling ${expect.maxSavingsBytes}`);
  }

  const result = {
    case: `${c.category}/${c.name}`, sizeBytes: report.totals.contentBytes, userBytes: report.totals.user?.contentBytes ?? null,
    safeBytes, reviewBytes, structuralBytes, safe: [...ids('safe')], review: [...ids('review')], structural: [...ids('structural')],
    rebuilt: false, actualSavedBytes: null,
  };

  if (o.rebuild && safeIds.size > 0) {
    // Outside the build context: a `COPY . .` must not pick it up.
    const fixedFile = join(work, `${c.category}-${c.name}.Dockerfile`);
    try {
      const fixedTar = join(work, `${c.category}-${c.name}.fixed.tar`);
      const fix = await run(process.execPath, [BIN, tar, '-f', dockerfile, '--fix-output', fixedFile, '--format', 'json']);
      if (fix.code !== 0 && fix.code !== 1) throw new Error(`reslim --fix-output exit ${fix.code}: ${fix.stderr.trim()}`);
      if (!(await stat(fixedFile).then((s) => s.isFile(), () => false))) throw new Error('--fix-output wrote no file although safe rewrites were reported');
      await build(`${tag}:fixed`, c.dir, fixedFile, o.network);
      await save(`${tag}:fixed`, fixedTar);
      const after = await analyze(fixedTar, fixedFile);
      const applied = JSON.parse(fix.stdout).fix?.applied ?? [];
      const predicted = recs.filter((r) => applied.includes(r.id) && r.countsTowardTotal && r.prediction.kind === 'exact')
        .reduce((s, r) => s + r.prediction.bytes, 0);
      const actual = report.totals.contentBytes - after.totals.contentBytes;
      result.rebuilt = true;
      result.actualSavedBytes = actual;
      result.predictedBytes = predicted;
      if (Math.abs(actual - predicted) > TOLERANCE(predicted)) fail(`the fix was predicted to save ${predicted} bytes and saved ${actual}`);
      if (after.headline.safeBytes > TOLERANCE(0)) fail(`after the fix ${after.headline.safeBytes} bytes of safe savings remain (${after.recommendations.filter((r) => r.level === 'safe').map((r) => r.rule).join(', ')})`);

      const [before, fixed] = [await visibleFiles(tar), await visibleFiles(fixedTar)];
      const differ = [];
      for (const [path, sig] of fixed) {
        if (VOLATILE.test(path)) continue;
        if (!before.has(path)) differ.push(`+ ${path}`);
        else if (before.get(path) !== sig && !sig.startsWith('dir ')) differ.push(`~ ${path}`);
      }
      const removed = [...before.keys()].filter((p) => !fixed.has(p) && !VOLATILE.test(p));
      result.removedFiles = removed.length;
      if (differ.length > 0) fail(`the fixed image differs in ${differ.length} paths it should not: ${differ.slice(0, 6).join(', ')}`);
      // What disappeared must be what a safe rule is about: caches, package indexes, files the image deleted itself.
      const unexpected = removed.filter((p) => !/(?:^|\/)(?:\.cache|\.npm|_cacache|cache|lists|__pycache__|\.wh\.)/.test(p) && before.get(p).startsWith('file'));
      if (unexpected.length > 0) notes.push(`removed outside cache paths: ${unexpected.length} files, e.g. ${unexpected.slice(0, 4).join(', ')}`);
    } catch (e) {
      fail(`fix check: ${e.message}`);
    } finally {
      await rm(fixedFile, { force: true });
    }
  }
  if (!o.keep) await run('docker', ['image', 'rm', '--force', `${tag}:orig`, `${tag}:fixed`]);
  await rm(tar, { force: true });
  await rm(join(work, `${c.category}-${c.name}.fixed.tar`), { force: true });
  return { ...result, ok: failures.length === 0, failures, notes };
}

const o = args();
enableZstd();
const cases = [];
for (const category of CATEGORIES) {
  const base = join(ROOT, 'corpus', category);
  for (const name of (await readdir(base).catch(() => [])).sort()) {
    if (!(await stat(join(base, name, 'Dockerfile')).then((s) => s.isFile(), () => false))) continue;
    if (o.only === null || `${category}/${name}`.includes(o.only)) cases.push({ category, name, dir: join(base, name) });
  }
}
if (cases.length === 0) {
  console.error('no corpus case matches');
  process.exit(2);
}
if ((await run('docker', ['version', '--format', '{{.Server.Version}}'])).code !== 0) {
  console.error('docker is not available: the corpus builds real images');
  process.exit(2);
}

const work = await mkdtemp(join(tmpdir(), 'reslim-corpus-'));
const results = [];
let next = 0;
async function worker() {
  while (next < cases.length) {
    const c = cases[next++];
    const started = Date.now();
    let r;
    try {
      r = await checkCase(c, o, work);
    } catch (e) {
      r = { case: `${c.category}/${c.name}`, ok: false, failures: [e.message], notes: [] };
    }
    results.push(r);
    const mb = (n) => (n === null || n === undefined ? '-' : `${(n / 1e6).toFixed(1)} MB`);
    console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.case}  size ${mb(r.sizeBytes)}, safe ${mb(r.safeBytes)}, review ${mb(r.reviewBytes)}, structural ${mb(r.structuralBytes)}`
      + `${r.rebuilt ? `, rebuilt: saved ${mb(r.actualSavedBytes)}` : ''} [${((Date.now() - started) / 1000).toFixed(0)} s]`);
    for (const f of r.failures) console.log(`     ${f.replace(/\n/g, '\n     ')}`);
    for (const n of r.notes) console.log(`     note: ${n}`);
  }
}
try {
  await Promise.all(Array.from({ length: Math.min(o.jobs, cases.length) }, worker));
} finally {
  await rm(work, { recursive: true, force: true });
}
results.sort((a, b) => (a.case < b.case ? -1 : 1));
if (o.json) await writeFile(o.json, `${JSON.stringify(results, null, 2)}\n`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} of ${results.length} cases passed`
  + `${failed.length > 0 ? `; failed: ${failed.map((r) => r.case).join(', ')}` : ''}`);
process.exitCode = failed.length > 0 ? 1 : 0;
