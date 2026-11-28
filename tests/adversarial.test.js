// Inputs built to mislead the tool or the people reading its output: each of
// these once worked. The image, the Dockerfile and the working directory are
// the attacker's; the command line is not.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { rewriteOf, quotedRanges } from '../engine/dockerfile-edit.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { indexImage } from '../engine/image-reader.js';
import { nameMatcher, pathMatcher } from '../engine/path-glob.js';
import { redactCreatedBy, scrubSecrets } from '../engine/report.js';
import { guardLines, safeJson, safeLog, visible } from '../cli/safe-text.mjs';
import { bytesToSource } from './helpers/source.js';
import { TarBuilder, buildArchive, buildImage, gzip, sha256Hex } from './helpers/tar-builder.js';

const tar = (fn) => {
  const tb = new TarBuilder({ format: 'pax' });
  fn(tb);
  return tb.bytes();
};
const rejected = (promise) => promise.then(() => null, (e) => e);

async function tempDir() {
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'reslim-test-')));
  return { dir, path: (...names) => join(dir, ...names), remove: () => rm(dir, { recursive: true, force: true }) };
}

test('archive: manifest.json and index.json that give one image different layers are refused', async () => {
  const real = [tar((b) => b.file('etc/os-release', 'ID=x\n')), tar((b) => b.file('opt/big.bin', 'B'.repeat(200000)))];
  const honest = await buildArchive([{ layers: real, repoTags: ['t/x:1'] }], { layout: 'oci' });
  assert.equal((await indexImage(bytesToSource(honest.tar), {})).layers.length, 2);

  // Docker's own loader would read the one-byte layer list, containerd's the real one.
  const decoy = await gzip(tar((b) => b.file('opt/tiny', 'x')));
  const decoyPath = `blobs/sha256/${await sha256Hex(decoy)}`;
  const config = `blobs/sha256/${honest.images[0].configDigest.slice(7)}`;
  const manifest = JSON.stringify([{ Config: config, RepoTags: ['t/x:1'], Layers: [decoyPath] }]);
  const both = await buildArchive([{ layers: real, repoTags: ['t/x:1'] }], {
    layout: 'oci',
    extra: [{ name: decoyPath, data: decoy }, { name: 'manifest.json', data: new TextEncoder().encode(manifest) }],
  });
  assert.equal((await rejected(indexImage(bytesToSource(both.tar), {})))?.code, 'INCONSISTENT_IMAGE');

  // The same within manifest.json: one config, listed twice with different layers.
  const twice = JSON.stringify([
    { Config: config, RepoTags: ['t/x:1'], Layers: [decoyPath] },
    { Config: config, RepoTags: ['t/x:2'], Layers: honest.images[0].layerPaths },
  ]);
  const doubled = await buildArchive([{ layers: real, repoTags: ['t/x:1'] }], {
    layout: 'oci',
    extra: [{ name: decoyPath, data: decoy }, { name: 'manifest.json', data: new TextEncoder().encode(twice) }],
  });
  assert.equal((await rejected(indexImage(bytesToSource(doubled.tar), {})))?.code, 'INCONSISTENT_IMAGE');
});

test('archive: a file name longer than a path can be, or names that add up past the limit, stop the run', async () => {
  const long = `opt/${'site-packages/'.repeat(400)}x`;
  const image = await buildImage({ layers: [tar((b) => b.file(long, 'x'))], history: [{ created_by: 'COPY . /' }] });
  const e = await rejected(indexImage(bytesToSource(image.tar), {}));
  assert.equal(e?.code, 'IMAGE_TOO_LARGE');
  assert.match(e.message, /file name of \d+ characters/);

  const many = await buildImage({
    layers: [tar((b) => { for (let i = 0; i < 50; i++) b.file(`d/${'n'.repeat(200)}${i}`, 'x'); })],
    history: [{ created_by: 'COPY . /' }],
  });
  assert.equal((await rejected(indexImage(bytesToSource(many.tar), { maxPathBytesTotal: 5000 })))?.code, 'IMAGE_TOO_LARGE');
  assert.equal((await indexImage(bytesToSource(many.tar), {})).files.length, 50);
});

test('path patterns: matched in time proportional to the path, with the meaning they had', () => {
  const tests = pathMatcher(['**/site-packages/**/tests/**']);
  assert.equal(tests('usr/lib/python3/site-packages/numpy/tests/test_a.py'), true);
  assert.equal(tests('site-packages/tests/x'), true);
  assert.equal(tests('usr/site-packages/a/b/tests'), false);
  assert.equal(tests('usr/site-packagesX/a/tests/x'), false);
  const cases = [
    [['usr/share/doc/**'], 'usr/share/doc/apt/copyright', true], [['usr/share/doc/**'], 'usr/share/doc', false],
    [['**/.git', '**/.git/**'], '.git', true], [['**/.git', '**/.git/**'], 'app/.git/config', true], [['**/.git'], 'app/.gitignore', false],
    [['**/*.pyc'], 'a/b/c.pyc', true], [['**/*.pyc'], 'c.pyc', true], [['**/*.pyc'], 'a/c.pyc/d', false],
    [['tmp/pip-*/**'], 'tmp/pip-abc/x', true], [['tmp/pip-*/**'], 'tmp/pipx/x', false], [['tmp/go-build*/**'], 'tmp/go-build123/a/b', true],
    [['usr/lib/*/pkgconfig/**'], 'usr/lib/x86_64-linux-gnu/pkgconfig/a.pc', true], [['usr/lib/*/pkgconfig/**'], 'usr/lib/a/b/pkgconfig/a.pc', false],
    [['usr/lib/**/*.a'], 'usr/lib/libz.a', true], [['usr/lib/**/*.a'], 'usr/lib/x/y/libz.a', true], [['usr/lib/**/*.a'], 'usr/lib/x/libz.so', false],
    [['etc/ld-musl-*.path'], 'etc/ld-musl-x86_64.path', true], [['etc/ld.so.cache'], 'etc/ld.so.cache', true], [['etc/ld.so.cache'], 'etc/ldXso.cache', false],
    [['a/**/b/**/c'], 'a/b/b/b/c', true], [['a/**/b/**/c'], 'a/x/b/y/z/c', true], [['a/**/b/**/c'], 'a/x/c', false],
  ];
  for (const [patterns, path, expected] of cases) assert.equal(pathMatcher(patterns)(path), expected, `${patterns} on ${path}`);

  // 60,000 repeats of the directory the pattern looks for took minutes as a backtracking expression.
  const hostile = `opt/${'site-packages/'.repeat(60000)}x`;
  const started = Date.now();
  assert.equal(tests(hostile), false);
  assert.equal(pathMatcher(['a/**/b/**/c/**/d'])(`a/${'b/c/'.repeat(20000)}e`), false);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('globs: many stars in one segment or name never backtrack, and keep their meaning', () => {
  const timed = (fn) => {
    const started = Date.now();
    const result = fn();
    const took = Date.now() - started;
    assert.ok(took < 200, `took ${took} ms`);
    return result;
  };
  // `*a*a*a*a*a*a*a*a*a*a*a*a*b` on thirty a's took two seconds as a regular expression.
  const starry = pathMatcher([`${'*a'.repeat(12)}*b`]);
  assert.equal(timed(() => starry('a'.repeat(4096))), false);
  assert.equal(timed(() => starry(`${'a'.repeat(4096)}b`)), true);
  assert.equal(timed(() => pathMatcher(['*a*a*b'])('a'.repeat(4096))), false);
  assert.equal(timed(() => pathMatcher(['**/**/**/**/x'])(`${'a/'.repeat(20000)}y`)), false);
  assert.equal(timed(() => pathMatcher(['**/**/**/**/x'])(`${'a/'.repeat(20000)}x`)), true);
  assert.equal(timed(() => pathMatcher(['**/a*a*a*a*b/**/c'])(`${'a/'.repeat(5000)}${'a'.repeat(3000)}/c`)), false);
  const stars = [
    ['a*b*c', 'abc', true], ['a*b*c', 'aXbYc', true], ['a*b*c', 'acb', false], ['a*b*c', 'ab', false], ['a*b*b', 'abb', true],
    ['a*b*b', 'ab', false], ['*a*', 'a', true], ['*a*', 'b', false], ['a**b', 'ab', true], ['*ab*ab*', 'abab', true], ['*ab*ab*', 'aba', false],
    ['a*a*a', 'aa', false], ['a*a*a', 'aaa', true], ['*.tar.*.gz', 'x.tar.y.gz', true], ['*.tar.*.gz', 'x.tar.gz', false],
  ];
  for (const [pattern, path, expected] of stars) assert.equal(pathMatcher([pattern])(path), expected, `${pattern} on ${path}`);
  assert.equal(pathMatcher(['*a*a*'])('x/aa'), false, 'a star does not cross a slash');

  // Package names: `*` any run (not a line break), `[...]` one character of a class.
  const names = nameMatcher([`${'a*'.repeat(10)}b`, 'gcc-*-linux-gnu*', 'gcc-[0-9]*', 'x[^ab]y']);
  assert.equal(timed(() => names('a'.repeat(4096))), false);
  assert.equal(timed(() => names(`${'a'.repeat(4096)}b`)), true);
  assert.equal(timed(() => names(`gcc-${'x'.repeat(200000)}`)), false);
  for (const [name, expected] of [
    ['gcc-12-x86-64-linux-gnu', true], ['gcc-x-linux-gnu-extra', true], ['gcc-12', true], ['gcc-x', false], ['gcc-', false],
    ['xcy', true], ['xay', false], ['a\nb', false],
  ]) assert.equal(names(name), expected, name);
  assert.equal(nameMatcher(['a*b'])('a\nb'), false, 'a star does not match a line break');
  assert.equal(nameMatcher(['a*b'])('aééb'), true);
  assert.equal(nameMatcher(['a[b'])('a[b'), true, 'an unclosed bracket is literal');
  assert.equal(nameMatcher(['a.c'])('abc'), false, 'a dot is literal');
});

test('dockerfile: forty thousand stages and doubling ARGs are read at once', () => {
  let many = '';
  for (let i = 0; i < 40000; i++) many += `FROM alpine AS s${i}\n`;
  let started = Date.now();
  const model = parseDockerfile(`${many}FROM s17 AS last\nFROM S17\n`);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.equal(model.stages.length, 40002);
  assert.deepEqual([model.stages[40000].from.stageRef, model.stages[40001].from.stageRef], [17, 17]);

  let doubling = 'ARG A0=0123456789abcdef\n';
  for (let i = 1; i <= 40; i++) doubling += `ARG A${i}=\${A${i - 1}}\${A${i - 1}}\n`;
  started = Date.now();
  const grown = parseDockerfile(`${doubling}FROM alpine:\${A2}\nFROM alpine:\${A40}\n`);
  assert.ok(Date.now() - started < 1000);
  assert.equal(grown.stages[0].from.tag.length, 64);
  // Past the limit a value counts as unset, and so does everything built from it.
  assert.equal(grown.stages[1].from.tag, '');
});

test('fix: a file named * is quoted, and words inside a quoted string are not rewritten', async (t) => {
  assert.deepEqual(quotedRanges(`a 'b c' "d \\" e" f`), [[2, 7], [8, 16]]);
  assert.deepEqual(quotedRanges('cat <<EOF > x && pip install y'), [[4, 30]]);
  assert.deepEqual(quotedRanges('a \\\' b'), []);

  const model = parseDockerfile(`FROM x\nRUN printf 'cd /app; pip install -r reqs.txt\\n' > /usr/local/bin/refresh && pip install uvx\nRUN pip install a && pip install b\n`);
  const sub = (ins) => [{ op: 'sub', ins, pattern: /((?:^|[\s;&|(])pip[ \t]+install)(?=[ \t\\]|$)/g, with: '$1 --no-cache-dir' }];
  // The script being written out would have been edited too.
  assert.match(rewriteOf(model, sub(1)).error, /also occurs inside a quoted string/);
  assert.equal(rewriteOf(model, sub(2)).rewrites[0].replacement, 'RUN pip install --no-cache-dir a && pip install --no-cache-dir b');

  if (!isNode) t.skip('Node only');
  const { runRules } = await import('../engine/rules.js');
  const { analyze } = await import('../engine/pipeline.js');
  const image = await buildImage({
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
      tar((b) => b.dir('tmp/').dir('tmp/pip-*/').file('tmp/pip-*/pkg.whl', 'W'.repeat(4000)).dir('usr/').file('usr/uvx', 'u')),
    ],
    history: [
      { created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created_by: 'RUN /bin/sh -c pip install uvx # buildkit', comment: 'buildkit.dockerfile.v0' },
    ],
  });
  const result = await analyze({ source: bytesToSource(image.tar), dockerfile: 'FROM testbase:1\nRUN pip install uvx\n' });
  const texts = runRules(result.ctx).recommendations.flatMap((r) => [r.rewrite, ...r.rewrites]).filter(Boolean).map((r) => r.replacement);
  for (const text of texts) assert.ok(!/rm -rf [^'\n]*\*/.test(text), `an unquoted glob: ${text}`);
  assert.ok(texts.some((text) => text.includes(`'/tmp/pip-*'`)), texts.join('\n---\n'));
});

test('output: no kind of space lets a line start a workflow command, and JSON prints nothing a terminal acts on', () => {
  const spaces = [0xa0, 0x1680, 0x2000, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000, 0x85, 0x2028, 0xfeff].map((c) => String.fromCharCode(c));
  for (const space of spaces) {
    const line = safeLog(`could not read cfg\n${space}::error title=pwned::forged`).split('\n')[1];
    assert.ok(!/^\s*::/u.test(line), `U+${space.charCodeAt(0).toString(16)}: ${JSON.stringify(line)}`);
    assert.ok(!visible(`a${space}b`).includes(space));
  }
  assert.equal(safeLog('   ::error::x'), '   : :error::x');

  const hostile = { name: `a${String.fromCharCode(0x202e)}b${String.fromCharCode(0x2028)}::error::x${String.fromCharCode(0x9b)}31m${String.fromCodePoint(0xe0041)}${String.fromCharCode(0xdc80)}é✓##[x]` };
  const json = safeJson(hostile);
  // Printable ASCII, line breaks and the two harmless non-ASCII characters only.
  assert.match(json, /^[\n\x20-\x7eé✓]*$/);
  assert.ok(!json.includes('##['));
  assert.deepEqual(JSON.parse(json), hostile);
});

test('report: credentials in a recorded command are not shown, whatever shape they have', () => {
  const C = 'CANARYsecret';
  const shown = [
    `RUN |1 DB_PASS=${C} /secret/${C} more /bin/sh -c echo hi # buildkit`,
    `RUN /bin/sh -c export PASSWORD=${C} && make # buildkit`,
    `RUN /bin/sh -c curl -H "Authorization: Bearer ${C}12345" https://user:${C}@host/x # buildkit`,
    `RUN /bin/sh -c docker login -u u --password ${C} && npm config set //r/:_authToken=${C} # buildkit`,
    `RUN /bin/sh -c git clone https://x-access-token:${C}@github.com/o/r # buildkit`,
    `ENV STRIPE_KEY=${C} GH_PAT=${C} DATABASE_URL=postgres://u:${C}@h/db JWT=${C} SSH_KEY=${C} CREDS=${C} PWD_ADMIN=${C}`,
    `ONBUILD ENV  SECRET=${C}`,
    `/bin/sh -c #(nop)  ENV  DB_PASSWORD=${C}`,
    `ARG NPM_TOKEN=${C}`,
    `LABEL com.x.apikey=${C}`,
  ].map(redactCreatedBy);
  for (const text of shown) assert.ok(!text.includes('CANARY'), text);
  // The well-known token formats, put together here so that no scanner takes this file for a leak.
  const body = 'abcdefghijklmnopqrstuvwxyz0123456789';
  for (const token of [`ghp${'_'}${body}`, `github${'_'}pat_11ABCDEFG0${body.slice(0, 12)}_mnop`, `AKIA${'IOSFODNN7EXAMPLE'}`, `glpat${'-'}${body.slice(0, 20)}`,
    `xoxb${'-'}123456789012-${body.slice(0, 10)}`, `sk${'_'}live_${body.slice(0, 20)}`, ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', body.slice(0, 11)].join('.')]) {
    assert.equal(scrubSecrets(`echo ${token} > /tmp/x`), 'echo *** > /tmp/x');
  }
  // What is not a credential stays readable.
  const plain = 'RUN /bin/sh -c apt-get update && apt-get install -y curl=8.5.0 && pip install --index-url https://pypi.org/simple flask==3.0 && A=1 make # buildkit';
  assert.equal(redactCreatedBy(plain), plain);
  assert.equal(redactCreatedBy('ENV PATH=/usr/local/bin:/usr/bin NODE_VERSION=22.1.0'), 'ENV PATH=/usr/local/bin:/usr/bin NODE_VERSION=22.1.0');
});

test('plan: a file in the working directory cannot stand in for the image or the base image', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, symlink, writeFile } = await import('node:fs/promises');
  const { makePlan } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    await mkdir(box.path('t'));
    await mkdir(box.path('.git'));
    for (const name of ['myapp:ci', 't/x:1', 'base:1', 'image.tar', 'inspect.json', 'Dockerfile', '.git/config']) await writeFile(box.path(name), 'FROM scratch\n');
    const plan = (args) => makePlan(readOptions(args), { cwd: box.dir, workdir: box.dir, env: {} });

    for (const name of ['myapp:ci', 't/x:1']) assert.match((await rejected(plan([name])))?.message ?? '', /is the name of an image, and a file of that name/);
    assert.match((await rejected(plan(['image.tar', '--base', 'base:1'])))?.message ?? '', /--base base:1 is the name of an image, and a file of that name/);
    assert.equal((await plan(['other:ci'])).image.kind, 'ref');
    assert.equal((await plan(['./myapp:ci'])).image.kind, 'file');
    assert.equal((await plan(['image.tar'])).image.kind, 'file');
    assert.equal((await plan([box.path('t', 'x:1')])).image.kind, 'file');
    assert.match((await rejected(plan(['missing.tar'])))?.message ?? '', /no such file/);
    const based = await plan(['image.tar', '--base', 'inspect.json']);
    assert.deepEqual([based.baseFile, based.baseRef], [box.path('inspect.json'), null]);
    assert.deepEqual([(await plan(['image.tar', '--base', 'alpine:3.22'])).baseRef], ['alpine:3.22']);

    // Nothing is written into .git, and .dockerignore is not written through a link, wherever it leads.
    assert.match((await rejected(plan(['image.tar', '--json', '.git/config'])))?.message ?? '', /inside a \.git directory/);
    await symlink('.git/config', box.path('.dockerignore'));
    assert.match((await rejected(plan(['image.tar', '--fix'])))?.message ?? '', /\.dockerignore .*: a symbolic link; refusing to write through it/);
  } finally {
    await box.remove();
  }
});

test('cli: a gzip that unpacks to far more than it holds is stopped, not written out', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readdir, stat, writeFile } = await import('node:fs/promises');
  const { resolveImage } = await import('../cli/acquire.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('bomb.tar.gz'), await gzip(new Uint8Array(40 * 1024 * 1024)));
    const packed = (await stat(box.path('bomb.tar.gz'))).size;
    assert.ok(packed < 100000);
    const image = { kind: 'file', path: box.path('bomb.tar.gz'), name: 'bomb.tar.gz' };
    const e = await rejected(resolveImage(image, { workdir: box.dir, host: null, gunzipFloor: 1024 * 1024 }));
    assert.match(e?.message ?? '', /more than 100 times its compressed size/);
    const written = await Promise.all((await readdir(box.dir)).map(async (name) => (await stat(box.path(name))).size));
    assert.ok(Math.max(...written) < 16 * 1024 * 1024, 'the unpacked file stopped growing');
    // The same archive under the real floor is small enough to be a real one.
    assert.equal((await resolveImage(image, { workdir: box.dir, host: null })).tarPath, box.path('gunzipped.tar'));
  } finally {
    await box.remove();
  }
});

test('action: a report directory that is a link out of the working directory is left alone', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, readdir, symlink, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const box = await tempDir();
  try {
    await mkdir(box.path('ws'));
    await mkdir(box.path('victim'));
    for (const name of ['report.json', 'report.md', 'report.sarif']) await writeFile(box.path('victim', name), 'keep\n');
    await symlink('../victim', box.path('ws', 'reports'));
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../action/main.mjs', import.meta.url))], {
        cwd: box.path('ws'),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '', INPUT_IMAGE: 'x.tar', 'INPUT_REPORT-DIR': 'reports', RUNNER_TEMP: box.dir },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('exit', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /^::error title=reslim::report-dir reports: a symbolic link leads out of the working directory/m);
    assert.deepEqual((await readdir(box.path('victim'))).sort(), ['report.json', 'report.md', 'report.sarif']);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 30_000 });

test('scrubSecrets and guardLines: a million parentheses or newlines take no time, and meaning is kept', () => {
  const timed = (fn) => {
    const started = Date.now();
    const result = fn();
    const took = Date.now() - started;
    assert.ok(took < 200, `took ${took} ms`);
    return result;
  };
  // 65,536 "(" took 1.8 s: "(" was both a lead character and part of the key.
  timed(() => scrubSecrets('('.repeat(1 << 20)));
  assert.equal(scrubSecrets('run (API_TOKEN=abc123xyz) && FOO=bar'), 'run (API_TOKEN=***) && FOO=bar');
  assert.equal(scrubSecrets('export DB_PASSWORD=hunter2'), 'export DB_PASSWORD=***');
  // The whitespace before "::" crossed newlines: 65,536 newlines took 2.7 s.
  const guarded = timed(() => guardLines('\n'.repeat(1 << 20) + '::x'));
  assert.ok(guarded.endsWith('\n: :x'));
  // The case that went quadratic: no "::" after the newlines at all.
  timed(() => guardLines('\n'.repeat(1 << 16) + 'x'));
  timed(() => guardLines(' \n'.repeat(1 << 19) + 'x'));
  assert.equal(guardLines('  ::set-output x'), '  : :set-output x');
  assert.equal(guardLines('a\n\t::warning::x'), 'a\n\t: :warning::x');
});
