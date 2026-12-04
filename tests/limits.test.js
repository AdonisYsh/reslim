// Limits and guards: every test file is registered in all.js, the markdown size cap counts bytes,
// an oversized base inspect is reported instead of read as "not an image", and the wording of the
// input-file size error.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { renderMarkdown } from '../cli/render.mjs';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

test('tests: every tests/*.test.js is registered in all.js', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readdir, readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const all = await readFile(new URL('./all.js', import.meta.url), 'utf8');
  const registered = new Set([...all.matchAll(/^import '\.\/([^']+\.test\.js)';$/gm)].map((m) => m[1]));
  const files = (await readdir(dir)).filter((n) => n.endsWith('.test.js')).sort();
  assert.ok(files.length > 20, 'the test files were found');
  assert.deepEqual(files.filter((n) => !registered.has(n)), [], 'a test file that is not imported by tests/all.js never runs');
  assert.deepEqual([...registered].filter((n) => !files.includes(n)), [], 'all.js imports a file that does not exist');
});

async function smallReport(tag) {
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { main } = await import('../cli/main.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    const layer = new TarBuilder({ format: 'pax' }).dir('bin/').file('bin/sh', 'sh', { mode: 0o755 }).bytes();
    const image = await buildImage({
      repoTags: [tag],
      layers: [layer],
      history: [{ created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' }],
    });
    await writeFile(join(dir, 'image.tar'), image.tar);
    const jsonPath = join(dir, 'r.json');
    const sink = { write() {} };
    const code = await main([join(dir, 'image.tar'), '--json', jsonPath], { stdout: sink, stderr: sink });
    assert.equal(code, 0);
    return JSON.parse(await readFile(jsonPath, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('render: the markdown limit counts UTF-8 bytes, so multi-byte names cannot push it over', async (t) => {
  if (!isNode) t.skip('Node only');
  const report = await smallReport(`test/${'日本語'.repeat(20)}:1`);
  const full = renderMarkdown(report, {});
  assert.ok(Buffer.byteLength(full) > full.length, 'the report holds multi-byte characters');
  assert.equal(renderMarkdown(report, { maxLength: Buffer.byteLength(full) }), full, 'a limit that fits in bytes keeps the text');
  // The text fits in characters but not in bytes: it has to be shortened.
  for (const limit of [full.length, Buffer.byteLength(full) - 1]) {
    const text = renderMarkdown(report, { maxLength: limit });
    assert.notEqual(text, full, `${limit}: shortened`);
    assert.ok(Buffer.byteLength(text) <= limit, `${limit}: ${Buffer.byteLength(text)} bytes`);
    assert.ok(!text.includes('�'), `${limit}: no character cut in half`);
  }
  // Every cut is a whole text: the multi-byte name is never split.
  for (let limit = 100; limit < Buffer.byteLength(full); limit += 37) {
    const text = renderMarkdown(report, { maxLength: limit });
    assert.ok(Buffer.byteLength(text) <= Math.max(limit, 200), `${limit}: ${Buffer.byteLength(text)} bytes`);
    assert.equal(Buffer.from(text, 'utf8').toString('utf8'), text, `${limit}: valid UTF-8`);
  }
});

test('cli: a base inspect that reaches the engine output cap is reported, not read as "not an image"', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { chmod, mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { inspectBase } = await import('../cli/acquire.mjs');
  const { main } = await import('../cli/main.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  const savedPath = process.env.PATH;
  try {
    const bin = join(dir, 'bin');
    await mkdir(bin);
    // `image inspect` prints more than the cap (16 MiB) allows.
    await writeFile(join(bin, 'docker'), `#!/bin/sh
case "$1" in
  --version) echo 'Docker version 0'; exit 0 ;;
  image) head -c 17000000 /dev/zero | tr '\\0' ' '; exit 0 ;;
esac
exit 1
`);
    await chmod(join(bin, 'docker'), 0o755);

    const found = await inspectBase(join(bin, 'docker'), 'registry.example/big:1');
    assert.equal(found?.inspect, null);
    assert.match(found?.warning ?? '', /image inspect registry\.example\/big:1: the output reached the limit of 16 MiB and was not used/);

    // As --base, which is an error when the image cannot be used, the reason is in the message.
    process.env.PATH = `${bin}:${savedPath}`;
    const layer = new TarBuilder({ format: 'pax' }).dir('bin/').file('bin/sh', 'sh', { mode: 0o755 }).bytes();
    const image = await buildImage({ repoTags: ['test/x:1'], layers: [layer], history: [{ created: '2026-01-01T00:00:00Z', created_by: 'ADD' }] });
    await writeFile(join(dir, 'image.tar'), image.tar);
    let err = '';
    const code = await main([join(dir, 'image.tar'), '--base', 'registry.example/big:1'], { stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
    assert.equal(code, 2, err);
    assert.match(err, /--base registry\.example\/big:1: not a file and not an image .* can inspect \(.*the output reached the limit of 16 MiB/);

    // From the Dockerfile's FROM the run goes on, with a warning of its own (not BASE_PULL_FAILED).
    await writeFile(join(dir, 'Dockerfile'), 'FROM registry.example/big:1\nCOPY bin /bin\n');
    let out = '';
    err = '';
    const ok = await main([join(dir, 'image.tar'), '-f', join(dir, 'Dockerfile'), '--format', 'json'], { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    assert.equal(ok, 0, err);
    const warnings = JSON.parse(out).warnings.filter((w) => w.module === 'cli');
    assert.deepEqual(warnings.map((w) => [w.code, w.severity, w.module]), [['BASE_INSPECT_TOO_LARGE', 'warn', 'cli']]);
    assert.match(warnings[0].message, /the output reached the limit of 16 MiB and was not used/);
  } finally {
    process.env.PATH = savedPath;
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: the size error of an input file names it once', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { readTextFile } = await import('../cli/acquire.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    const f = join(dir, 'Dockerfile');
    await writeFile(f, 'FROM scratch\n'.repeat(10));
    await assert.rejects(readTextFile(f, 'Dockerfile', 20, 'Dockerfile'), { message: /^Dockerfile: 130 bytes, over the limit of 20$/ });
    await assert.rejects(readTextFile(f, 'Dockerfile', 20, 'sub/Dockerfile'), { message: /^Dockerfile sub\/Dockerfile: 130 bytes, over the limit of 20$/ });
    await assert.rejects(readTextFile(join(dir, 'none'), 'baseline', 20, 'b.json'), { message: /^baseline b\.json: no such file$/ });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('docs: README.md names every option of --help and every rule id', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile } = await import('node:fs/promises');
  const { USAGE } = await import('../cli/options.mjs');
  const { RULE_ORDER } = await import('../engine/rules.js');
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  // An option line of the usage text: indented, starting with a dash; its names end where the description begins.
  const flags = new Set();
  for (const line of USAGE.split('\n')) {
    if (!/^\s+-/.test(line)) continue;
    for (const name of line.trim().split(/\s{2,}/)[0].match(/--?[a-zA-Z][\w-]*/g) ?? []) flags.add(name);
  }
  assert.ok(flags.size >= 25 && flags.has('--no-hash') && flags.has('-f') && flags.has('--help'), `the usage text was read: ${[...flags].join(' ')}`);
  assert.deepEqual([...flags].filter((f) => !readme.includes(`\`${f}`)), [], 'an option of --help that README.md does not document');
  assert.ok(RULE_ORDER.length >= 20);
  assert.deepEqual(RULE_ORDER.filter((r) => !readme.includes(`\`${r}\``)), [], 'a rule id of --list-rules that README.md does not list');
});

test('docs: docs/codes.md lists every error and warning code of the engine', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile } = await import('node:fs/promises');
  const { ErrorCode, WarningCode } = await import('../engine/errors.js');
  const codes = await readFile(new URL('../docs/codes.md', import.meta.url), 'utf8');
  assert.deepEqual([...Object.values(ErrorCode), ...Object.values(WarningCode)].filter((c) => !codes.includes(`\`${c}\``)), [],
    'a code in engine/errors.js that docs/codes.md does not list');
  // Codes written as literals where they are emitted (a warning made on the spot, a package-database reason, the
  // savings check's NO_DOCKERFILE) have no entry in errors.js: every UPPER_SNAKE string literal of the engine is a
  // code. rules.js holds environment variable names, and elf-sections.js reasons no report carries.
  const { readdir } = await import('node:fs/promises');
  const files = [];
  for (const dir of ['../engine/', '../engine/pkgdb/']) {
    for (const f of await readdir(new URL(dir, import.meta.url))) {
      if (f.endsWith('.js') && !['rules.js', 'elf-sections.js'].includes(f)) files.push(new URL(dir + f, import.meta.url));
    }
  }
  const emitted = new Set();
  for (const file of files) {
    for (const m of (await readFile(file, 'utf8')).matchAll(/'([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)'/g)) emitted.add(m[1]);
  }
  assert.ok(emitted.size >= 60 && emitted.has('HISTORY_TRUNCATED') && emitted.has('NO_DOCKERFILE'), `the engine's code literals were read: ${emitted.size}`);
  assert.deepEqual([...emitted].filter((c) => !codes.includes(`\`${c}\``)), [],
    'a code the engine emits that docs/codes.md does not list');
});

test('Dockerfile: the image runs no command, so linux/arm64 builds on an amd64 runner with no emulation', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.deepEqual(text.split('\n').filter((line) => /^\s*RUN\b/i.test(line)), [],
    'a RUN needs QEMU for linux/arm64 in release.yml; copy files with COPY --from instead');
});
