// cli/: what the command promises a CI job. Text from the image cannot speak
// as the tool, a line edited after the build is never rewritten, --fix keeps
// the file's line ends and replaces it in one step, the exit code says what
// happened, and the GitHub Action publishes only what its own run produced.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { renderGithub, renderMarkdown, renderSarif, renderText } from '../cli/render.mjs';
import { cleanDeep, fence, guardLines, md, mdCode, safeJson, visible } from '../cli/safe-text.mjs';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

const BUILDKIT = 'buildkit.dockerfile.v0';
const ESC = String.fromCharCode(27);
const RLO = String.fromCharCode(0x202e);
const DOCKERFILE = `FROM testbase:1
RUN apt-get update && apt-get install -y curl
COPY . /app
RUN chown -R 1000:1000 /app
CMD ["curl"]
`;

function tar(fn) {
  const tb = new TarBuilder({ format: 'pax' });
  fn(tb);
  return tb.bytes();
}

/** The image of cli.test.js: apt lists left behind and a chown -R that stores the COPY twice. */
async function wastefulImage(extra = {}) {
  const data = 'd'.repeat(3000);
  const own = { uid: 1000, gid: 1000 };
  return buildImage({
    repoTags: ['test/wasteful:1'],
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
      tar((b) => b.dir('var/').dir('var/lib/').dir('var/lib/apt/').dir('var/lib/apt/lists/')
        .file('var/lib/apt/lists/deb.debian.org_dists_stable_InRelease', 'L'.repeat(5000))
        .dir('usr/').dir('usr/bin/').file('usr/bin/curl', 'curl-binary', { mode: 0o755 })),
      tar((b) => b.dir('app/').file('app/data.bin', data).file('app/main.py', 'print(1)\n')),
      tar((b) => b.dir('app/', own).file('app/data.bin', data, own).file('app/main.py', 'print(1)\n', own)),
    ],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c apt-get update && apt-get install -y curl # buildkit', comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: 'COPY . /app # buildkit', comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c chown -R 1000:1000 /app # buildkit', comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: 'CMD ["curl"]', comment: BUILDKIT, empty_layer: true },
    ],
    ...extra,
  });
}

/** A temporary directory, and the command run in this process with its output captured. */
async function sandbox() {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { main } = await import('../cli/main.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  const run = async (args) => {
    let out = '';
    let err = '';
    const code = await main(args, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  return { dir, run, path: (name) => join(dir, name), remove: () => rm(dir, { recursive: true, force: true }) };
}

/** Runs a script of this repository as a child process; `started` gets the process as soon as it is spawned. */
async function spawnNode(script, args, { env = {}, stdin = 'ignore', ipc = false, started = () => {} } = {}) {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL(`../${script}`, import.meta.url)), ...args], {
      stdio: [stdin, 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])],
      env: { PATH: process.env.PATH ?? '', ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code, signal) => resolve({ code, signal, out, err }));
    started(child);
  });
}

test('safe-text: control characters are shown, not sent', () => {
  assert.equal(visible(`a${ESC}[31mb\r\nc${RLO}d`), 'a\\x1b[31mb\\x0d\\x0ac\\u{202e}d');
  assert.equal(visible('a\nb\tc', { newlines: true }), 'a\nb\\x09c');
  assert.equal(visible('plain ünïcode ✓'), 'plain ünïcode ✓');
  const cleaned = cleanDeep({ [`k${ESC}`]: [`v\n1`, 2, null], replacement: 'l1\nl2', long: 'x'.repeat(5000) });
  assert.deepEqual(Object.keys(cleaned), ['k\\x1b', 'replacement', 'long']);
  assert.deepEqual(cleaned['k\\x1b'], ['v\\x0a1', 2, null]);
  assert.equal(cleaned.replacement, 'l1\nl2');
  assert.equal(cleaned.long.length, 2001);
  assert.deepEqual(Object.keys(cleanDeep(JSON.parse('{"__proto__":{"polluted":1}}'))), ['__proto__']);
  assert.equal({}.polluted, undefined);
});

test('safe-text: no line can be read as a workflow command', () => {
  assert.equal(guardLines('::error::x\n  ::warning::y\nok ::set-output\na ##[error]b'), ': :error::x\n  : :warning::y\nok ::set-output\na ## [error]b');
  const json = safeJson({ path: '/tmp/##[error]boom' });
  assert.ok(!json.includes('##['));
  assert.equal(JSON.parse(json).path, '/tmp/##[error]boom');
});

test('safe-text: Markdown text renders as itself and links nothing', () => {
  const hostile = 'x <img src=x onerror=alert(1)> [a](https://evil.example) @octocat #12 GH-7 www.evil.example `code` **b** | cell';
  const out = md(hostile);
  for (const live of ['<img', '](', '@octocat', '://', ' #12', 'GH-7', 'www.evil', '`code`', '**b**', ' | ']) {
    assert.ok(!out.includes(live), `${live} is neutralised in ${out}`);
  }
  assert.equal(mdCode('a<b'), '<code>a&lt;b</code>');
  const block = fence(['+ok', '+``` then ````', ' end'], 'diff');
  assert.equal(block[0], '`````diff');
  assert.equal(block[block.length - 1], '`````');
});

/** An image whose every string is an attack on the reader of the report. */
async function hostileImage() {
  const evil = `x\n::error title=pwned::owned ##[error]boom ${ESC}[2J @octocat www.evil.example <img src=x> [l](javascript:alert) \`\`\``;
  return buildImage({
    repoTags: [`evil\`</code><script>alert(1)</script>@octocat https://evil.example/x:1`],
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
      tar((b) => b.dir('tmp/').dir(`tmp/${evil}/`).file(`tmp/${evil}/blob`, 'B'.repeat(4000))
        .dir('var/').dir('var/lib/').dir('var/lib/apt/').dir('var/lib/apt/lists/').file('var/lib/apt/lists/deb.debian.org_dists_stable_InRelease', 'L'.repeat(500))),
      tar((b) => b.dir('tmp/').whiteout(`tmp/${evil}`)),
    ],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'ARG TOKEN', comment: BUILDKIT, empty_layer: true },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN |1 TOKEN=hunter2 /bin/sh -c mk # buildkit', comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN |1 TOKEN=hunter2 /bin/sh -c rm -rf /tmp/* # buildkit', comment: BUILDKIT },
    ],
  });
}

test('cli: a hostile image cannot forge log commands, markup, links, mentions or leak build arguments', async () => {
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const built = await hostileImage();
  const result = await analyze({ source: bytesToSource(built.tar, { name: 'image.tar' }), dockerfile: 'FROM base\nARG TOKEN\nRUN mk\nRUN rm -rf /tmp/*\n' });
  const { report } = buildReport(result, { now: new Date(0), toolVersion: '9.9.9' });
  assert.ok(report.recommendations.length >= 2, 'the hostile paths are in the evidence of real recommendations');
  assert.ok(JSON.stringify(report).includes('::error title=pwned'), 'the raw report does hold the hostile text');

  const view = { dockerfile: `Docker\nfile${ESC}`, gates: [{ gate: 'max-size', ok: false, actual: 1, limit: 0, message: 'too big' }] };
  const text = renderText(report, { ...view, verbose: true, color: false });
  const markdown = renderMarkdown(report, view);
  const github = renderGithub(report, view);
  const sarif = renderSarif(report, view);
  const json = safeJson(report);
  for (const [name, out] of Object.entries({ text, markdown, github, sarif, json })) {
    assert.ok(!out.includes('hunter2'), `${name}: the build argument is hidden`);
    assert.ok(!out.includes('##['), `${name}: no old-style command`);
    assert.ok(!out.includes(ESC), `${name}: no escape character`);
  }
  for (const [name, out] of Object.entries({ text, markdown, sarif, json })) {
    assert.ok(out.split('\n').every((l) => !/^\s*::/.test(l)), `${name}: no line starts a workflow command`);
  }
  const commands = github.split('\n').filter(Boolean);
  assert.ok(commands.every((l) => /^::(warning|notice|error) /.test(l)), 'github: every line is one of our own annotations');
  assert.equal(commands.length, report.recommendations.length + 1, 'github: one annotation per recommendation and one per failed check');
  for (const live of ['<img', '<script', '@octocat', 'https://evil', 'www.evil', '](javascript']) {
    assert.ok(!markdown.includes(live), `markdown: ${live} is neutralised`);
  }
  assert.ok(markdown.split('\n').filter((l) => /^`{3,}/.test(l)).length % 2 === 0, 'markdown: every fence is closed');
  assert.equal(JSON.parse(sarif).runs[0].results.length, report.recommendations.length + 1, 'sarif: one result per recommendation and one per failed check');
});

test('cli: a RUN reworded after the build is reported, never rewritten; --fix twice changes nothing more', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile, writeFile } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    const dockerfile = box.path('Dockerfile');
    await writeFile(image, (await wastefulImage()).tar);
    const edited = DOCKERFILE.replace('install -y curl', 'install -y curl wget');
    await writeFile(dockerfile, edited);

    const report = JSON.parse((await box.run([image, '-f', dockerfile, '--format', 'json'])).out);
    assert.equal(report.alignment.status, 'partial');
    assert.deepEqual(report.alignment.editedLines, [2]);
    const apt = report.recommendations.find((r) => r.rule === 'clean-apt-same-run');
    assert.deepEqual([apt.level, apt.autoFix, apt.rewrites.length], ['review', false, 0]);
    assert.match(apt.evidence.join(' '), /line 2 was edited after this image was built/);
    assert.equal(report.headline.safeBytes, 3009, 'only the unedited lines count as safe');

    const text = await box.run([image, '-f', dockerfile]);
    assert.match(text.out, /Line 2 of the Dockerfile was edited after this image was built/);
    assert.match(text.out, /ALIGNMENT_PARTIAL/);
    const annotations = await box.run([image, '-f', dockerfile, '--format', 'github']);
    assert.match(annotations.out, /^::warning file=.*title=reslim%3A Dockerfile edited after the build::/m);

    const fixed = await box.run([image, '-f', dockerfile, '--fix']);
    assert.equal(fixed.code, 0, fixed.err);
    assert.match(fixed.out, /Left alone: line 2/);
    const after = await readFile(dockerfile, 'utf8');
    assert.ok(after.includes('RUN apt-get update && apt-get install -y curl wget\n'), 'line 2 is as the user left it');
    assert.ok(after.includes('COPY --chown=1000:1000 . /app\n'), 'the unedited lines are still fixed');

    // The same image again: every line it could fix now differs from the history.
    const again = await box.run([image, '-f', dockerfile, '--fix']);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /Nothing to fix automatically/);
    assert.equal(await readFile(dockerfile, 'utf8'), after, 'a second --fix adds nothing');

    // And from a clean start: fix, then fix again without rebuilding.
    await writeFile(dockerfile, DOCKERFILE);
    await box.run([image, '-f', dockerfile, '--fix']);
    const once = await readFile(dockerfile, 'utf8');
    assert.equal(once.split('rm -rf /var/lib/apt/lists/*').length - 1, 1);
    await box.run([image, '-f', dockerfile, '--fix']);
    assert.equal(await readFile(dockerfile, 'utf8'), once, 'the cleanup is not appended twice');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: --fix keeps CRLF line ends and a byte-order mark, and refuses mixed line ends', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { normalizeText, restoreText } = await import('../cli/main.mjs');
  const BOM = String.fromCharCode(0xfeff);
  assert.deepEqual(normalizeText(`${BOM}a\r\nb\r\n`), { text: 'a\nb\n', bom: true, eol: 'crlf' });
  assert.equal(normalizeText('a\nb\r\n').eol, 'mixed');
  assert.equal(restoreText('a\nb\n', { bom: true, eol: 'crlf' }), `${BOM}a\r\nb\r\n`);

  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    const dockerfile = box.path('Dockerfile');
    await writeFile(image, (await wastefulImage()).tar);
    await writeFile(dockerfile, BOM + DOCKERFILE.replace(/\n/g, '\r\n'));
    const fixed = await box.run([image, '-f', dockerfile, '--fix']);
    assert.equal(fixed.code, 0, fixed.err);
    const after = await readFile(dockerfile, 'utf8');
    assert.ok(after.startsWith(`${BOM}FROM testbase:1\r\n`));
    assert.ok(after.includes('RUN apt-get update && apt-get install -y curl \\\r\n && rm -rf /var/lib/apt/lists/*\r\n'));
    assert.equal(after.replace(/\r\n/g, '').includes('\n') || after.replace(/\r\n/g, '').includes('\r'), false, 'every line end is CRLF');
    assert.equal(after.replace(/\r\n/g, '\n').slice(1), `FROM testbase:1
RUN apt-get update && apt-get install -y curl \\
 && rm -rf /var/lib/apt/lists/*
COPY --chown=1000:1000 . /app
RUN chown 1000:1000 /app
CMD ["curl"]
`);

    const mixed = DOCKERFILE.replace('FROM testbase:1\n', 'FROM testbase:1\r\n');
    await writeFile(dockerfile, mixed);
    const refused = await box.run([image, '-f', dockerfile, '--fix']);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /mixes CRLF and LF/);
    assert.equal(await readFile(dockerfile, 'utf8'), mixed, 'the file is untouched');
    assert.equal((await box.run([image, '-f', dockerfile])).code, 0, 'the report itself does not mind');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: --fix replaces the file in one step, keeping its mode and a symbolic link', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('modes and links differ on Windows');
  const { chmod, lstat, readFile, readdir, stat, symlink, writeFile } = await import('node:fs/promises');
  const { writeFileAtomic } = await import('../cli/acquire.mjs');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    const dockerfile = box.path('Dockerfile');
    const link = box.path('Dockerfile.link');
    await writeFile(image, (await wastefulImage()).tar);
    await writeFile(dockerfile, DOCKERFILE);
    await chmod(dockerfile, 0o640);
    await symlink(dockerfile, link);
    const fixed = await box.run([image, '-f', link, '--fix']);
    assert.equal(fixed.code, 0, fixed.err);
    assert.ok((await lstat(link)).isSymbolicLink(), 'the link is still a link');
    assert.match(await readFile(dockerfile, 'utf8'), /COPY --chown=1000:1000/);
    assert.equal((await stat(dockerfile)).mode & 0o777, 0o640, 'the mode is kept');
    assert.deepEqual((await readdir(box.dir)).sort(), ['Dockerfile', 'Dockerfile.link', 'image.tar'], 'no temporary file is left');

    await writeFileAtomic(box.path('new.txt'), 'made\n');
    assert.equal(await readFile(box.path('new.txt'), 'utf8'), 'made\n');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: --max-compressed-size measures an archive whose layers are stored uncompressed', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    await writeFile(image, (await wastefulImage({ gzip: false })).tar);
    const plain = JSON.parse((await box.run([image, '--format', 'json'])).out);
    assert.deepEqual([plain.totals.compressedBytes, plain.totals.compressedEstimateBytes], [null, null], 'not measured unless asked');

    const within = await box.run([image, '--max-compressed-size', '1MB', '--format', 'json']);
    assert.equal(within.code, 0, within.err);
    const report = JSON.parse(within.out);
    assert.equal(report.totals.compressedBytes, null);
    assert.ok(report.totals.compressedEstimateBytes > 100 && report.totals.compressedEstimateBytes < report.totals.tarBytes, 'the layers were gzip\'d');
    assert.match(report.checks[0].message, /about .* is within the limit of 1\.0 MB \(gzip estimate/);

    const over = await box.run([image, '--max-compressed-size', '10B']);
    assert.equal(over.code, 1);
    assert.match(over.out, /FAIL {2}compressed size of about/);
    assert.match(over.out, /compressed \(gzip estimate\)/);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: image references are checked before a container engine sees them', async (t) => {
  if (!isNode) t.skip('Node only');
  const { isImageReference } = await import('../cli/acquire.mjs');
  for (const ok of ['alpine', 'alpine:3.20', 'ghcr.io/owner/app:1.2.3', 'localhost:5000/app', `registry.example/a/b@sha256:${'a'.repeat(64)}`, 'sha256:0123abcd']) {
    assert.equal(isImageReference(ok), true, ok);
  }
  for (const bad of ['', '-v', '--output=/etc/passwd', 'a b', 'a;b', '$(id)', '`id`', 'a\nb', '../x', 'a'.repeat(600), null]) {
    assert.equal(isImageReference(bad), false, String(bad));
  }
  const box = await sandbox();
  try {
    const refused = await box.run(['bad;name']);
    assert.equal(refused.code, 2);
    assert.match(refused.err, /neither a file nor a valid image reference/);
    assert.equal((await box.run([box.dir])).code, 2, 'a directory is not an image');
    assert.equal((await box.run(['x.tar', '--timeout', 'soon'])).code, 2);
  } finally {
    await box.remove();
  }
});

/**
 * A stand-in container engine: a shell script that logs each call's arguments and
 * environment, answers `image inspect` once the image is "present", and pulls (or fails to).
 */
async function fakeEngine() {
  const { chmod, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-engine-'));
  const engine = join(dir, 'docker');
  const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;
  await writeFile(engine, `#!/bin/sh
printf '%s\\n' "$*" >> ${q(join(dir, 'calls'))}
env > ${q(join(dir, 'env'))}
case "$1" in
  image) if [ -f ${q(join(dir, 'present'))} ]; then echo '[{"Id":"sha256:0"}]'; exit 0; fi
         echo 'Error: No such image' >&2; exit 1 ;;
  pull) if [ -f ${q(join(dir, 'pull-fails'))} ]; then
          echo 'pulling' >&2; echo 'Error response from daemon: unauthorized: authentication required' >&2; exit 1
        fi
        : > ${q(join(dir, 'present'))}; exit 0 ;;
  history) echo a; echo b; exit 0 ;;
esac
exit 0
`);
  await chmod(engine, 0o755);
  const read = async (name) => readFile(join(dir, name), 'utf8').catch(() => '');
  return {
    engine,
    calls: async () => (await read('calls')).split('\n').filter(Boolean),
    env: () => read('env'),
    reset: async () => {
      for (const name of ['calls', 'env', 'present', 'pull-fails']) await rm(join(dir, name), { force: true });
    },
    set: (name) => writeFile(join(dir, name), ''),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}

test('cli: a container engine is started with its own variables, not the job\'s secrets', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { ENGINE_ENV, engineEnv, findEngine } = await import('../cli/acquire.mjs');
  assert.deepEqual(engineEnv({ PATH: '/bin', GITHUB_TOKEN: 't', DOCKER_HOST: 'unix:///d', AWS_SECRET_ACCESS_KEY: 'k', https_proxy: 'p' }, 'linux'),
    { PATH: '/bin', DOCKER_HOST: 'unix:///d', https_proxy: 'p' });
  assert.deepEqual(engineEnv({ Path: 'C:\\w', SYSTEMROOT: 'C:\\Windows', NPM_TOKEN: 'n' }, 'win32'), { Path: 'C:\\w', SYSTEMROOT: 'C:\\Windows' });
  assert.deepEqual(engineEnv({ Path: '/bin' }, 'linux'), {}, 'case matters outside Windows');
  for (const name of ENGINE_ENV) assert.ok(!/TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL/i.test(name), name);

  const fake = await fakeEngine();
  const saved = { SOME_SECRET_TOKEN: process.env.SOME_SECRET_TOKEN, DOCKER_HOST: process.env.DOCKER_HOST, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  try {
    process.env.SOME_SECRET_TOKEN = 'canary';
    process.env.GITHUB_TOKEN = 'canary';
    process.env.DOCKER_HOST = 'unix:///run/fake-docker.sock';
    assert.equal(await findEngine(fake.engine), fake.engine);
    const env = await fake.env();
    assert.ok(!env.includes('canary'), 'no secret reached the engine');
    assert.match(env, /^DOCKER_HOST=unix:\/\/\/run\/fake-docker\.sock$/m);
    assert.match(env, /^PATH=/m);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fake.remove();
  }
});

test('cli: --pull-base does not pull from a local or private registry a Dockerfile names', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { inspectBase, localRegistry } = await import('../cli/acquire.mjs');
  const local = {
    '10.0.0.5:5000/x:1': '10.0.0.5:5000', '10.0.0.5/x': '10.0.0.5', 'localhost/x': 'localhost', 'localhost:5000/x': 'localhost:5000',
    '[::1]:5000/x': '[::1]:5000', 'registry:5000/x': 'registry:5000', 'Registry/x': 'Registry', '127.1/x': '127.1', '0x7f.1/x': '0x7f.1',
    'reg.localhost/x': 'reg.localhost', 'nas.local:5000/x': 'nas.local:5000', 'localhost./x': 'localhost.',
    // Public names that resolve to a private address: wildcard DNS, loopback aliases, an address spelled in the name.
    '127.0.0.1.nip.io/app': '127.0.0.1.nip.io', '10.0.0.5.sslip.io/x': '10.0.0.5.sslip.io',
    '169.254.169.254.nip.io/x': '169.254.169.254.nip.io', '10-0-0-5.sslip.io/x': '10-0-0-5.sslip.io',
    '0a000005.nip.io/x': '0a000005.nip.io', '--1.sslip.io/x': '--1.sslip.io', 'fe80--1.sslip.io:5000/x': 'fe80--1.sslip.io:5000',
    'localtest.me/x': 'localtest.me', 'app.lvh.me/x': 'app.lvh.me', 'x.vcap.me/x': 'x.vcap.me', 'a.traefik.me/x': 'a.traefik.me',
    'LocalTest.ME/x': 'LocalTest.ME', 'nip.io/x': 'nip.io', 'ip-10-0-0-5.ec2.internal/x': 'ip-10-0-0-5.ec2.internal',
    'reg.10.0.0.5.example.com/x': 'reg.10.0.0.5.example.com', 'reg-192-168-1-9.example.com:5000/x': 'reg-192-168-1-9.example.com:5000',
  };
  for (const [ref, registry] of Object.entries(local)) assert.equal(localRegistry(ref), registry, ref);
  // Docker reads a first component without `.` or `:` as a Docker Hub namespace, not a host.
  for (const ref of ['alpine', 'alpine:3', 'registry/x', 'library/alpine', 'docker.io/library/alpine:3', 'ghcr.io/o/x', 'registry.example:5000/a/b', 'localhost:5000',
    // An AWS account id is twelve digits, not an address; octets above 255, three octets and lookalike suffixes are not either.
    '123456789012.dkr.ecr.us-east-1.amazonaws.com/x', 'registry.gitlab.com/x', 'quay.io/x', 'us-docker.pkg.dev/p/r/x',
    'xn--80ak6aa92e.example/x', 'reg.300.0.0.5.example.com/x', 'reg.1.2.3.example.com/x', 'notnip.io/x', 'mynip.io/x', 'reg.example.com/x']) {
    assert.equal(localRegistry(ref), null, ref);
  }

  const fake = await fakeEngine();
  try {
    const pulls = async () => (await fake.calls()).filter((c) => c.startsWith('pull'));
    for (const ref of ['10.0.0.5:5000/x:1', 'localhost/x', 'registry:5000/x']) {
      await fake.reset();
      const r = await inspectBase(fake.engine, ref, { pull: true });
      assert.deepEqual(await pulls(), [], `${ref} was not pulled`);
      assert.equal(r?.inspect, null, ref);
      assert.match(r?.warning ?? '', /was not pulled: its registry .* is a local or private address/, ref);
      assert.ok(r.warning.includes(ref), ref);
    }
    // Not a reference the engine is given at all.
    await fake.reset();
    assert.equal(await inspectBase(fake.engine, '[::1]:5000/x', { pull: true }), null);
    assert.deepEqual(await fake.calls(), []);

    for (const ref of ['docker.io/library/alpine:3', 'ghcr.io/o/x', 'registry/x']) {
      await fake.reset();
      const r = await inspectBase(fake.engine, ref, { pull: true, platform: 'linux/arm64' });
      assert.deepEqual(await pulls(), [`pull --quiet --platform linux/arm64 -- ${ref}`], ref);
      assert.equal(r?.inspect, '[{"Id":"sha256:0"}]\n', ref);
      assert.equal(r.historyCount, 2);
      assert.equal(r.warning, undefined);
    }

    // Named with --base, a local registry is the user's own choice.
    await fake.reset();
    const explicit = await inspectBase(fake.engine, '10.0.0.5:5000/x:1', { pull: true, explicit: true });
    assert.deepEqual(await pulls(), ['pull --quiet -- 10.0.0.5:5000/x:1']);
    assert.equal(explicit?.warning, undefined);
    assert.ok(explicit.inspect !== null);

    // An image already present is inspected wherever it came from; nothing is pulled.
    await fake.reset();
    await fake.set('present');
    assert.ok((await inspectBase(fake.engine, '10.0.0.5:5000/x:1', { pull: true }))?.inspect);
    assert.deepEqual(await pulls(), []);

    // Without --pull-base nothing is pulled and nothing is said.
    await fake.reset();
    assert.equal(await inspectBase(fake.engine, 'ghcr.io/o/x'), null);
    assert.deepEqual(await pulls(), []);

    // A pull that fails says so, with the engine's last line.
    await fake.reset();
    await fake.set('pull-fails');
    const failed = await inspectBase(fake.engine, 'ghcr.io/o/x', { pull: true });
    assert.equal(failed?.inspect, null);
    assert.equal(failed.warning, `--pull-base: ${fake.engine} pull ghcr.io/o/x failed: Error response from daemon: unauthorized: authentication required`);
  } finally {
    await fake.remove();
  }
});

test('cli: the supervised command ends on time and never exits 1 for a failure of its own', async (t) => {
  if (!isNode) t.skip('Node only');
  const { timeoutOf } = await import('../cli/supervise.mjs');
  assert.equal(timeoutOf(['x.tar']), 900);
  assert.equal(timeoutOf(['x.tar', '--timeout', '30']), 30);
  assert.equal(timeoutOf(['--timeout=0', 'x.tar']), 0);
  assert.equal(timeoutOf(['x.tar', '--timeout', 'soon']), 900);
  assert.equal(timeoutOf(['--baseline', '--timeout=0', 'x.tar']), 900, 'the value of --baseline');
  assert.equal(timeoutOf(['--timeout', '60', '--', '--timeout=0']), 60, 'a word after --');

  assert.deepEqual([(await spawnNode('bin/reslim.mjs', ['--version'])).code], [0]);
  const usage = await spawnNode('bin/reslim.mjs', ['--no-such-option']);
  assert.equal(usage.code, 2);
  // An archive on stdin that never arrives: the child waits, the supervisor does not.
  const started = Date.now();
  const stalled = await spawnNode('bin/reslim.mjs', ['-', '--timeout', '1'], { stdin: 'pipe' });
  assert.equal(stalled.code, 3);
  assert.match(stalled.err, /stopped after 1 s without a result/);
  assert.ok(Date.now() - started < 20000);
  // A crash inside the analysis process is 3 as well. (Run without its supervisor, so it is lent a plan and a work directory.)
  const box = await sandbox();
  try {
    const plan = {
      version: '0', workdir: box.dir, image: { kind: 'stdin', name: 'stdin' }, dockerfile: null, baseFile: null, baseRef: null,
      baseline: null, dockerignore: null, outputs: { json: null, sarif: null, markdown: null, markdownAppend: false, fix: null },
      options: { image: '-', format: 'text', ignore: [], limits: {} },
    };
    const crashed = await spawnNode('cli/child.mjs', [], {
      stdin: 'pipe',
      ipc: true,
      env: { RESLIM_PLAN: JSON.stringify(plan), NODE_OPTIONS: `--import=${new URL('./helpers/crash.mjs', import.meta.url).href}` },
    });
    assert.equal(crashed.code, 3, crashed.err);
    assert.match(crashed.err, /internal error/);
    // So is code it cannot load (here: it may read cli/child.mjs and nothing else), which Node itself would end with 1.
    const { fileURLToPath } = await import('node:url');
    const permission = '--permission';
    const unloadable = await spawnNode('cli/child.mjs', [], {
      ipc: true,
      env: {
        RESLIM_PLAN: JSON.stringify(plan),
        NODE_OPTIONS: `${permission} --allow-fs-read=${JSON.stringify(fileURLToPath(new URL('../cli/child.mjs', import.meta.url)))}`,
      },
    });
    assert.equal(unloadable.code, 3, unloadable.err);
    assert.match(unloadable.err, /internal error \(ERR_ACCESS_DENIED\)/);
    // Started by hand, without a plan, it does nothing.
    const bare = await spawnNode('cli/child.mjs', ['x.tar']);
    assert.equal(bare.code, 3);
    assert.match(bare.err, /started by the reslim command/);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: a reader that stops early (| head) changes nothing about the exit code', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    // `reslim … | head -c 0`: the pipe is closed before the report is written to it.
    const closed = { started: (child) => child.stdout.destroy() };
    for (const format of ['markdown', 'text', 'json']) {
      const failed = await spawnNode('bin/reslim.mjs', [image, '--max-size', '1KB', '--format', format], closed);
      assert.equal(failed.code, 1, `${format}: ${failed.err}`);
      const passed = await spawnNode('bin/reslim.mjs', [image, '--format', format], closed);
      assert.equal(passed.code, 0, `${format}: ${passed.err}`);
    }
    assert.equal((await spawnNode('bin/reslim.mjs', [image, '--max-size', '1KB'])).code, 1);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: a closed stderr changes nothing about the exit code either', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    // `reslim … 2>&1 >/dev/null | head -c 0`: the supervisor and the analysis process share the closed pipe.
    const closed = { started: (child) => child.stderr.destroy() };
    // The supervisor's own messages: a usage error, an input error.
    assert.equal((await spawnNode('bin/reslim.mjs', ['--no-such-option'], closed)).code, 2);
    assert.equal((await spawnNode('bin/reslim.mjs', [box.path('nosuch.tar')], closed)).code, 2);
    assert.equal((await spawnNode('bin/reslim.mjs', [image, '--max-size', '1KB'], closed)).code, 1);
    // The analysis process writes the --fix note to stderr when the report is JSON.
    const dockerfile = box.path('Dockerfile');
    const fixing = [image, '-f', dockerfile, '--fix', '--format', 'json', '--max-size', '1KB'];
    await writeFile(dockerfile, DOCKERFILE);
    const open = await spawnNode('bin/reslim.mjs', fixing);
    assert.equal(open.code, 1, open.err);
    assert.match(open.err, /Fixed /, 'the analysis process does write to stderr here');
    await writeFile(dockerfile, DOCKERFILE);
    const failed = await spawnNode('bin/reslim.mjs', fixing, closed);
    assert.equal(failed.code, 1, failed.err);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: a temporary directory that cannot be made is one line and exit 2 (TMPDIR is the environment\'s to fix)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    const missing = box.path('no-such-dir');
    const r = await spawnNode('bin/reslim.mjs', [image], { env: { TMPDIR: missing, TEMP: missing, TMP: missing } });
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /cannot create a temporary directory in .*no-such-dir.*set TMPDIR to a writable directory/);
    assert.ok(!/^\s+at /m.test(r.err), `no stack trace: ${r.err}`);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: an exit code of the analysis process counts only once the process has reported it', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { UNWRAPPED, outcome, supervise } = await import('../cli/supervise.mjs');
  let said = '';
  const stderr = { write: (s) => { said += s; } };
  assert.equal(outcome({ code: 0, signal: null }, 0, stderr), 0);
  assert.equal(outcome({ code: 1, signal: null }, 1, stderr), 1);
  assert.equal(outcome({ code: 2, signal: null }, 2, stderr), 2);
  assert.equal(outcome({ code: 3, signal: null }, null, stderr), 3);
  assert.equal(said, '');
  // Node's own 1 (an exception nothing caught, code that did not load) comes without a report.
  assert.equal(outcome({ code: 1, signal: null }, null, stderr), 3);
  assert.equal(outcome({ code: 0, signal: null }, null, stderr), 3);
  assert.equal(outcome({ code: 2, signal: null }, null, stderr), 3);
  assert.equal(outcome({ code: 1, signal: null }, 0, stderr), 3);
  assert.match(said, /ended \(exit 1\) without reporting that result/);
  assert.equal(outcome({ code: null, signal: 'SIGKILL' }, 1, stderr), 3);
  assert.equal(outcome({ code: 7, signal: null }, 7, stderr), 3);
  assert.match(said, /ended abnormally \(SIGKILL\); it most likely ran out of memory/);

  // The same through supervise(), with a stand-in for Node that ends with or without its report.
  if (process.platform === 'win32') t.skip('the stand-in is a shell script');
  const box = await sandbox();
  const node = process.execPath;
  try {
    const image = box.path('image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    const report = (code) => `printf '%s\\n' '{"op":"done","code":${code}}' >&"$NODE_CHANNEL_FD"`;
    const cases = [['exit 1', 3], ['exit 0', 3], [`${report(1)}\nexit 1`, 1], [`${report(0)}\nexit 1`, 3], [`${report(0)}\nexit 0`, 0]];
    for (const [i, [script, expected]] of cases.entries()) {
      const standIn = box.path(`node-${i}`);
      await writeFile(standIn, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      let err = '';
      let code;
      process.execPath = standIn;
      try {
        code = await supervise([image, '--timeout', '30'], { stdout: { write: () => {} }, stderr: { write: (s) => { err += s; } }, wrapper: UNWRAPPED });
      } finally {
        process.execPath = node;
      }
      assert.equal(code, expected, `${JSON.stringify(script)}: ${err}`);
    }
  } finally {
    process.execPath = node;
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('cli: the analysis process stops when its supervisor is gone', async (t) => {
  if (!isNode) t.skip('Node only');
  const box = await sandbox();
  try {
    // An archive on stdin that never arrives keeps it waiting; the supervisor's end of the channel closes
    // (as when it is killed) at once, or once the analysis is under way.
    const plan = {
      version: '0', workdir: box.dir, image: { kind: 'stdin', name: 'stdin' }, dockerfile: null, baseFile: null, baseRef: null,
      baseline: null, dockerignore: null, outputs: { json: null, sarif: null, markdown: null, markdownAppend: false, fix: null },
      options: { image: '-', format: 'text', ignore: [], limits: {} },
    };
    for (const delay of [0, 1000]) {
      const orphan = await spawnNode('cli/child.mjs', [], {
        stdin: 'pipe',
        ipc: true,
        env: { RESLIM_PLAN: JSON.stringify(plan) },
        started: (child) => {
          setTimeout(() => child.disconnect(), delay);
          setTimeout(() => child.kill('SIGKILL'), 20_000).unref();
        },
      });
      assert.deepEqual([orphan.code, orphan.signal], [3, null], `after ${delay} ms: ${orphan.err}`);
      assert.match(orphan.err, /the supervising process is gone/);
    }
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('action: publishes its own run only, fails on a missing baseline, and keeps the exit codes apart', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { existsSync } = await import('node:fs');
  const box = await sandbox();
  try {
    const image = box.path('image.tar');
    const dockerfile = box.path('Dockerfile');
    await writeFile(image, (await wastefulImage()).tar);
    await writeFile(dockerfile, DOCKERFILE);
    let n = 0;
    const action = async (inputs) => {
      const id = ++n;
      const env = { RUNNER_TEMP: box.dir, GITHUB_WORKSPACE: box.dir, GITHUB_OUTPUT: box.path(`output-${id}`), GITHUB_STEP_SUMMARY: box.path(`summary-${id}`), GITHUB_EVENT_NAME: 'push' };
      for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
      await writeFile(env.GITHUB_OUTPUT, '');
      await writeFile(env.GITHUB_STEP_SUMMARY, '');
      const r = await spawnNode('action/main.mjs', [], { env });
      const outputs = {};
      const text = await readFile(env.GITHUB_OUTPUT, 'utf8');
      for (const m of text.matchAll(/^([\w-]+)<<(\S+)\n([\s\S]*?)\n\2$/gm)) outputs[m[1]] = m[3];
      return { ...r, outputs, summary: await readFile(env.GITHUB_STEP_SUMMARY, 'utf8') };
    };
    const reportDir = box.path('reports');

    const failed = await action({ image, dockerfile, 'max-savings': '0', 'report-dir': reportDir });
    assert.equal(failed.code, 1, failed.err);
    assert.match(failed.out, /^::error title=reslim check failed::/m);
    assert.equal(failed.outputs['exit-code'], '1');
    assert.equal(failed.outputs['safe-savings'], '8009');
    assert.ok(Number(failed.outputs.size) > 8000);
    assert.equal(JSON.parse(await readFile(failed.outputs.json, 'utf8')).schemaVersion, 1);
    assert.ok(failed.summary.startsWith('<!-- reslim-report -->'));
    assert.ok((await readFile(failed.outputs.markdown, 'utf8')).includes('### Checks'));

    // A broken image afterwards: the earlier report in the same directory is not published again.
    await writeFile(box.path('junk.tar'), 'this is not a tar archive at all');
    const broken = await action({ image: box.path('junk.tar'), 'report-dir': reportDir });
    assert.equal(broken.code, 2);
    assert.match(broken.out, /^::error title=reslim::the image could not be read/m);
    assert.deepEqual(Object.keys(broken.outputs), ['exit-code']);
    assert.equal(broken.summary, '');
    assert.equal(existsSync(`${reportDir}/report.json`), false, 'the stale report is gone');

    // A missing baseline stops the step, unless the workflow says it may be missing.
    const baseline = box.path('no-baseline.json');
    const missing = await action({ image, baseline, 'max-growth': '5%', 'report-dir': reportDir });
    assert.equal(missing.code, 2);
    assert.match(missing.out, /^::error title=reslim::baseline .* does not exist, so the max-growth check cannot run/m);
    const allowed = await action({ image, baseline, 'max-growth': '5%', 'allow-missing-baseline': 'true', 'report-dir': reportDir });
    assert.equal(allowed.code, 0, allowed.err);
    assert.match(allowed.out, /^::warning title=reslim::baseline .* the max-growth check did not run/m);

    // With the baseline in place the growth check runs.
    await mkdir(box.path('base'), { recursive: true });
    await writeFile(box.path('base/report.json'), JSON.stringify({ schemaVersion: 1, tool: { name: 'reslim' }, totals: { contentBytes: 100 } }));
    const grew = await action({ image, baseline: box.path('base/report.json'), 'max-growth': '5%', 'report-dir': reportDir });
    assert.equal(grew.code, 1);
    assert.match(grew.out, /image grew by/);

    assert.equal((await action({ image, dockerfile: box.path('NoSuchDockerfile') })).code, 2);
    assert.equal((await action({})).code, 2);

    // The default report directory is under RUNNER_TEMP, outside the workspace by design: it is accepted.
    await mkdir(box.path('ws'));
    const dflt = await action({ image });
    assert.equal(dflt.code, 0, dflt.err);
    // The default is where RUNNER_TEMP really is (macOS: /var is /private/var).
    const { realpathSync } = await import('node:fs');
    assert.equal(dflt.outputs.json, join(realpathSync.native(box.dir), 'reslim', 'report.json'));
    assert.equal(existsSync(join(box.dir, 'reslim', 'report.json')), true);
    // A report-dir outside both the workspace and the runner's temp directory is not.
    const wsOnly = { GITHUB_WORKSPACE: box.path('ws') };
    await mkdir(box.path('runner-temp'));
    const out = await spawnNode('action/main.mjs', [], {
      env: { ...wsOnly, RUNNER_TEMP: box.path('runner-temp'), INPUT_IMAGE: image, 'INPUT_REPORT-DIR': box.path('elsewhere2') },
    });
    assert.equal(out.code, 2, out.err);
    assert.match(out.out, /^::error title=reslim::report-dir .*elsewhere2: is outside the workspace and the runner's temp directory/m);
    // One the workflow names under the runner's temp directory (${{ runner.temp }}/…) is accepted.
    const underTemp = await spawnNode('action/main.mjs', [], {
      env: { ...wsOnly, RUNNER_TEMP: box.path('runner-temp'), INPUT_IMAGE: image, 'INPUT_REPORT-DIR': join(box.path('runner-temp'), 'reports') },
    });
    assert.equal(underTemp.code, 0, underTemp.err);
    assert.equal(existsSync(box.path('elsewhere2')), false, 'nothing was created there');
    // ...and one inside it is.
    const inside = await spawnNode('action/main.mjs', [], {
      env: { ...wsOnly, RUNNER_TEMP: box.dir, INPUT_IMAGE: image, 'INPUT_REPORT-DIR': join(box.dir, 'ws', 'reports') },
    });
    assert.equal(inside.code, 0, inside.err);
    assert.equal(existsSync(join(box.dir, 'ws', 'reports', 'report.json')), true);

    // The image goes after `--`, so one that begins with a dash is an image, not an option.
    const dashed = await action({ image: '-x.tar' });
    assert.equal(dashed.code, 2);
    assert.match(dashed.err, /image -x\.tar: no such file/);
    assert.ok(!/unknown option/.test(dashed.err));
  } finally {
    await box.remove();
  }
}, { timeoutMs: 120_000 });

/** base, a COPY layer and a recursive chown/chmod layer, analysed against its Dockerfile. */
async function copyThenRecursive({ copyLayer, changeLayer, command, copyLine = 'COPY . /srv/app' }) {
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const built = await buildImage({
    layers: [tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })), tar(copyLayer), tar(changeLayer)],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: `${copyLine} # buildkit`, comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: `RUN /bin/sh -c ${command} # buildkit`, comment: BUILDKIT },
    ],
  });
  const result = await analyze({ source: bytesToSource(built.tar), dockerfile: `FROM base\n${copyLine}\nRUN ${command}\n` });
  return buildReport(result, { now: new Date(0) }).report.recommendations.find((r) => r.rule === 'copy-chown');
}

test('rules: COPY --chown is offered only when the recursive chown reached everything the COPY wrote', async () => {
  const own = { uid: 1000, gid: 1000 };
  const data = 'd'.repeat(2000);
  // COPY . /srv/app creates /srv as root; `chown -R /srv/app` leaves it root, COPY --chown would not.
  const partial = await copyThenRecursive({
    copyLayer: (b) => b.dir('srv/').dir('srv/app/').file('srv/app/data', data),
    changeLayer: (b) => b.dir('srv/').dir('srv/app/', own).file('srv/app/data', data, own),
    command: 'chown -R 1000:1000 /srv/app',
  });
  assert.deepEqual([partial.level, partial.autoFix, partial.rewrites.length], ['review', false, 0]);
  assert.match(partial.evidence.join(' '), /the COPY also writes \/srv, which the recursive chown does not change/);
  // When /srv was already there (the base has it), the COPY wrote nothing else: same image either way.
  const whole = await copyThenRecursive({
    copyLayer: (b) => b.dir('srv/', own).dir('srv/app/').file('srv/app/data', data),
    changeLayer: (b) => b.dir('srv/', own).dir('srv/app/', own).file('srv/app/data', data, own),
    command: 'chown -R 1000:1000 /srv/app',
  });
  assert.deepEqual([whole.level, whole.autoFix], ['safe', true]);
  assert.equal(whole.rewrites[0].replacement, 'COPY --chown=1000:1000 . /srv/app\nRUN chown 1000:1000 /srv/app');
});

test('rules: a recursive chmod after a COPY becomes COPY --chmod, under the same conditions', async () => {
  const data = 'd'.repeat(2000);
  const x = { mode: 0o755 };
  const chmod = await copyThenRecursive({
    copyLayer: (b) => b.dir('app/', x).dir('app/bin/', x).file('app/bin/tool', data, { mode: 0o644 }).file('app/run', 'r', x),
    changeLayer: (b) => b.dir('app/', x).dir('app/bin/', x).file('app/bin/tool', data, x),
    command: 'chmod -R 755 /app',
    copyLine: 'COPY . /app',
  });
  assert.deepEqual([chmod.level, chmod.autoFix, chmod.prediction], ['safe', true, { kind: 'exact', bytes: 2000 }]);
  assert.match(chmod.title, /COPY --chmod instead of a recursive chmod/);
  assert.equal(chmod.rewrites[0].replacement, 'COPY --chmod=755 . /app\nRUN chmod 755 /app');
  // Only part of the tree was changed: COPY --chmod would change the rest too.
  const part = await copyThenRecursive({
    copyLayer: (b) => b.dir('app/', x).dir('app/bin/', x).file('app/bin/tool', data, { mode: 0o644 }).file('app/notes', 'n', { mode: 0o600 }),
    changeLayer: (b) => b.dir('app/', x).dir('app/bin/', x).file('app/bin/tool', data, x),
    command: 'chmod -R 755 /app/bin',
    copyLine: 'COPY . /app',
  });
  assert.equal(part.autoFix, false);
  assert.match(part.evidence.join(' '), /also writes \/app\/notes/);
  // A symbolic mode is not something COPY --chmod is given here.
  const symbolic = await copyThenRecursive({
    copyLayer: (b) => b.dir('app/', x).file('app/tool', data, { mode: 0o644 }),
    changeLayer: (b) => b.dir('app/', x).file('app/tool', data, x),
    command: 'chmod -R a+x /app',
    copyLine: 'COPY . /app',
  });
  assert.equal(symbolic.autoFix, false);
});

test('rules: a RUN recorded behind a base image\'s non-POSIX shell is measured but not edited', async () => {
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const image = (shell) => buildImage({
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
      tar((b) => b.dir('var/').dir('var/lib/').dir('var/lib/apt/').dir('var/lib/apt/lists/').file('var/lib/apt/lists/deb_InRelease', 'L'.repeat(4000))),
    ],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: `RUN ${shell.join(' ')} apt-get update # buildkit`, comment: BUILDKIT },
    ],
    config: { config: { Shell: shell } },
  });
  const recOf = async (shell) => {
    const built = await image(shell);
    const result = await analyze({ source: bytesToSource(built.tar), dockerfile: 'FROM base\nRUN apt-get update\n' });
    const { report } = buildReport(result, { now: new Date(0) });
    return { report, apt: report.recommendations.find((r) => r.rule === 'clean-apt-same-run') };
  };
  // bash set by the base image: the same command, a POSIX shell, so the fix stands.
  const bash = await recOf(['/bin/bash', '-o', 'pipefail', '-c']);
  assert.deepEqual([bash.report.alignment.status, bash.report.alignment.editedLines, bash.apt.autoFix], ['aligned', [], true]);
  // PowerShell: the finding is reported, the line is left alone, and it is not called "edited".
  const pwsh = await recOf(['powershell', '-Command']);
  assert.deepEqual([pwsh.report.alignment.status, pwsh.report.alignment.editedLines], ['aligned', []]);
  assert.deepEqual([pwsh.apt.level, pwsh.apt.autoFix, pwsh.apt.rewrites.length], ['review', false, 0]);
  assert.match(pwsh.apt.evidence.join(' '), /line 2 runs under powershell, set by the base image, not a POSIX shell/);
});

test('rules: images from other builders align by their own history forms, and get nothing BuildKit-only', async () => {
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const layers = [
    tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
    tar((b) => b.dir('root/').dir('root/.npm/').dir('root/.npm/_cacache/').file('root/.npm/_cacache/blob', 'c'.repeat(6000))
      .dir('app/').dir('app/node_modules/').file('app/node_modules/x.js', 'x')),
    tar((b) => b.dir('app/').file('app/main.js', 'm')),
  ];
  const dockerfile = 'FROM node:22\nRUN npm ci\nCOPY . /app\n';
  const run = async (history) => {
    const built = await buildImage({ layers, history: history.map((h) => ({ created: '2026-01-01T00:00:00Z', ...h })) });
    const { report } = buildReport(await analyze({ source: bytesToSource(built.tar), dockerfile }), { now: new Date(0) });
    return report;
  };
  // kaniko: the instruction as written, no shell, no BuildKit mark.
  const kaniko = await run([{ created_by: 'ADD rootfs.tar /', author: 'kaniko' }, { created_by: 'RUN npm ci', author: 'kaniko' }, { created_by: 'COPY . /app', author: 'kaniko' }]);
  assert.deepEqual([kaniko.alignment.status, kaniko.alignment.builder], ['aligned', 'unknown']);
  const cache = kaniko.recommendations.find((r) => r.rule === 'cache-mount');
  assert.equal(cache.autoFix, true);
  assert.equal(cache.rewrites[0].replacement, 'RUN npm ci \\\n && rm -rf /root/.npm', 'no --mount for a builder that is not BuildKit');
  // buildah and the legacy docker builder: the shell form and #(nop).
  const legacy = await run([{ created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' }, { created_by: '/bin/sh -c npm ci' }, { created_by: '/bin/sh -c #(nop) COPY dir:abcd in /app ' }]);
  assert.deepEqual([legacy.alignment.status, legacy.alignment.builder], ['aligned', 'legacy']);
  assert.match(legacy.recommendations.find((r) => r.rule === 'cache-mount').rewrites[0].replacement, /rm -rf \/root\/\.npm/);
  // BuildKit: the cache mount.
  const buildkit = await run([{ created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' }, { created_by: 'RUN /bin/sh -c npm ci # buildkit', comment: BUILDKIT }, { created_by: 'COPY . /app # buildkit', comment: BUILDKIT }]);
  assert.equal(buildkit.alignment.builder, 'buildkit');
  assert.match(buildkit.recommendations.find((r) => r.rule === 'cache-mount').rewrites[0].replacement, /--mount=type=cache,target=\/root\/\.npm/);
});

test('rules: a development package is counted whole, and the lockfile npm rewrites makes the saving a range', async () => {
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const project = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { 'left-pad': '1.3.0' } });
  const lock = JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { 'node_modules/ms': { version: '2.1.3' }, 'node_modules/left-pad': { version: '1.3.0', dev: true } } });
  const devJson = JSON.stringify({ name: 'left-pad', version: '1.3.0' });
  const built = await buildImage({
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })),
      tar((b) => b.dir('app/').file('app/package.json', project)),
      tar((b) => b.dir('app/').dir('app/node_modules/').file('app/node_modules/.package-lock.json', lock)
        .dir('app/node_modules/ms/').file('app/node_modules/ms/package.json', '{"name":"ms","version":"2.1.3"}').file('app/node_modules/ms/index.js', 'm'.repeat(700))
        .dir('app/node_modules/left-pad/').file('app/node_modules/left-pad/package.json', devJson).file('app/node_modules/left-pad/index.js', 'p'.repeat(900))),
    ],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'COPY package.json /app/ # buildkit', comment: BUILDKIT },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c cd /app && npm ci # buildkit', comment: BUILDKIT },
    ],
  });
  const result = await analyze({ source: bytesToSource(built.tar), dockerfile: 'FROM node\nCOPY package.json /app/\nRUN cd /app && npm ci\n' });
  const { report } = buildReport(result, { now: new Date(0) });
  const dev = report.recommendations.find((r) => r.rule === 'remove-dev-deps');
  const packageBytes = 900 + devJson.length;
  assert.deepEqual([dev.level, dev.prediction.kind, dev.prediction.min, dev.prediction.max], ['review', 'range', packageBytes, packageBytes + lock.length]);
  assert.match(dev.prediction.basis, /\.package-lock\.json shrinks as well/);
  assert.deepEqual(report.headline.reviewRange, { min: packageBytes, max: packageBytes + lock.length });
});

test('action: the pull request comment replaces only a comment of its own', async (t) => {
  if (!isNode) t.skip('Node only');
  const { upsertComment } = await import('../action/main.mjs');
  const marker = '<!-- reslim-report -->';
  const github = (comments, user) => {
    const calls = [];
    const request = async (method, path, body) => {
      calls.push([method, path.split('?')[0], body?.body ?? null]);
      if (path === '/user') {
        if (user === null) throw new Error('GET /user: HTTP 403');
        return { login: user };
      }
      if (method === 'GET') {
        const page = Number(/[?&]page=(\d+)/.exec(path)[1]);
        return comments.slice((page - 1) * 100, page * 100);
      }
      return { id: 999 };
    };
    return { calls, request };
  };
  const filler = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, body: 'chatter', user: { login: 'someone', type: 'User' } }));
  const forged = { id: 500, body: marker + ' forged by a visitor', user: { login: 'mallory', type: 'User' } };
  const bots = { id: 600, body: marker + ' old report', user: { login: 'github-actions[bot]', type: 'Bot' } };

  // An installation token (no user): a bot's earlier report on the second page is replaced, the forged one is not.
  const a = github([...filler, forged, bots], null);
  assert.equal(await upsertComment({ repo: 'o/r', number: 7, body: 'new', request: a.request }), 'updated');
  assert.deepEqual(a.calls[a.calls.length - 1], ['PATCH', '/repos/o/r/issues/comments/600', 'new']);
  // Only a forged comment there: a new comment is created, the visitor's is left alone.
  const b = github([forged], null);
  assert.equal(await upsertComment({ repo: 'o/r', number: 7, body: 'new', request: b.request }), 'created');
  assert.deepEqual(b.calls[b.calls.length - 1], ['POST', '/repos/o/r/issues/7/comments', 'new']);
  // A user token replaces that user's own report only.
  const mine = { id: 700, body: marker + ' mine', user: { login: 'ci-user', type: 'User' } };
  const c = github([bots, mine], 'ci-user');
  assert.equal(await upsertComment({ repo: 'o/r', number: 7, body: 'new', request: c.request }), 'updated');
  assert.deepEqual(c.calls[c.calls.length - 1], ['PATCH', '/repos/o/r/issues/comments/700', 'new']);
  // Nothing is sent for a repository or number that is not one.
  await assert.rejects(upsertComment({ repo: 'o/r/../../x', number: 7, body: 'b', request: a.request }), { message: /owner\/name/ });
  await assert.rejects(upsertComment({ repo: 'o/r', number: '7; rm', body: 'b', request: a.request }), { message: /pull request number/ });
});

test('cli: a pulled multi-platform image the containerd store holds one platform of is saved by that platform', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { saveImage, savePlatforms } = await import('../cli/acquire.mjs');
  const { readFile, writeFile, chmod } = await import('node:fs/promises');
  const box = await sandbox();
  try {
    // A stand-in engine: the plain save fails as Docker 29 does, only linux/arm64 is present.
    const engine = box.path('docker');
    const log = box.path('calls.log');
    await writeFile(engine, [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'if [ "$2" != "--platform" ]; then echo "Error response from daemon: unable to create manifests file: NotFound: content digest sha256:c64c not found" >&2; exit 1; fi',
      'if [ "$3" != "linux/arm64" ]; then echo "does not provide the specified platform ($3)" >&2; exit 1; fi',
      'echo saved > "$5"',
    ].join('\n'));
    await chmod(engine, 0o755);
    const out = box.path('image.tar');
    await saveImage(engine, 'alpine:3.20', out);
    assert.equal(await readFile(out, 'utf8'), 'saved\n');
    const calls = (await readFile(log, 'utf8')).trim().split('\n');
    assert.equal(calls[0], `save -o ${out} -- alpine:3.20`);
    assert.ok(calls.includes(`save --platform linux/arm64 -o ${out} -- alpine:3.20`));
    assert.deepEqual(savePlatforms('arm64').slice(0, 2), ['linux/arm64', 'linux/amd64']);
    assert.equal(savePlatforms('x64')[0], 'linux/amd64');
    // Any other failure is reported as it is, without retries.
    await writeFile(engine, `#!/bin/sh\necho "$*" >> '${log}'\necho "No such image: nope:1" >&2\nexit 1\n`);
    await writeFile(log, '');
    await assert.rejects(() => saveImage(engine, 'nope:1', out), /No such image/);
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
  } finally {
    await box.remove();
  }
});

test('cli: a layer is inflated as it is read, never read whole ahead of the inflate', async (t) => {
  if (!isNode) t.skip('Node only');
  const { zlibPair } = await import('../cli/acquire.mjs');
  const { randomBytes } = await import('node:crypto');
  const zlib = await import('node:zlib');
  // 32 MiB that does not compress: the compressed blob is as large as the content.
  const blob = zlib.gzipSync(randomBytes(32 * 2 ** 20), { level: 1 });
  let pulled = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (pulled >= blob.length) {
        controller.close();
        return;
      }
      const chunk = blob.subarray(pulled, pulled + 2 ** 20);
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  const reader = source.pipeThrough(zlibPair(zlib.createGunzip({ chunkSize: 4 * 2 ** 20 }))).getReader();
  await reader.read();
  await new Promise((resolve) => setTimeout(resolve, 300));
  // Through Duplex.toWeb the whole blob was pulled by now (a 3.3 GB layer sat in memory whole).
  assert.ok(pulled <= 12 * 2 ** 20, `read ${pulled} bytes ahead of a reader that took one chunk`);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
  }
  assert.ok(total > 0 && pulled === blob.length);
  // A corrupt stream fails the read instead of hanging it.
  const bad = new ReadableStream({ start(c) { c.enqueue(blob.subarray(0, 100)); c.enqueue(new Uint8Array(100).fill(7)); c.close(); } });
  await assert.rejects(async () => {
    const r = bad.pipeThrough(zlibPair(zlib.createGunzip())).getReader();
    for (;;) if ((await r.read()).done) break;
  });
});

test('cli: SIGINT, SIGTERM, SIGHUP and SIGQUIT while the command is still loading end with 130, 143, 129 and 131, not by the signal', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
  const archive = fileURLToPath(new URL('../fixtures/real/run.tar', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    // Node's own start-up (before any script) takes a signal by its default: nothing in bin/reslim.mjs can hold that. This
    // preload says so when bin/reslim.mjs is about to import cli/supervise.mjs (it installs its error handlers just before),
    // and the signals go out at fixed delays after that: while that is imported, and then while it starts.
    const ready = join(dir, 'ready.mjs');
    await writeFile(ready, "let said = false;\nprocess.on('newListener', (name) => { if (name === 'unhandledRejection' && !said) { said = true; process.stderr.write('\\u0001'); } });\n");
    const run = (signal, delay) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', ready, bin, archive], {
        cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
      });
      let err = '';
      let sent = false;
      let timer = null;
      child.stdout.resume();
      child.stderr.on('data', (d) => {
        err += d;
        if (!sent && err.includes('\u0001')) {
          sent = true;
          timer = setTimeout(() => child.kill(signal), delay);
        }
      });
      // A run that was over before the signal was sent says nothing about it.
      child.on('close', (code, by) => { clearTimeout(timer); resolve({ code, by, err, sent }); });
    });
    let checked = 0;
    const plan = [['SIGINT', 130, [0, 5, 20, 50, 100]], ['SIGTERM', 143, [0, 5, 20, 50, 100]], ['SIGHUP', 129, [0, 20, 100]], ['SIGQUIT', 131, [0, 20, 100]]];
    for (const [signal, want, delays] of plan) {
      for (const delay of delays) {
        const r = await run(signal, delay);
        assert.ok(r.sent, `${signal} +${delay} ms: the command never started: ${r.err}`);
        assert.equal(r.by, null, `${signal} +${delay} ms: killed by ${r.by}`);
        // A run that was over before the signal arrived says nothing about it.
        if (r.code !== want && delay > 0) continue;
        assert.equal(r.code, want, `${signal} +${delay} ms: ${r.err}`);
        checked++;
      }
    }
    assert.ok(checked >= 10, `only ${checked} of 16 runs were stopped by their signal`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 120_000 });

test('cli: a SIGTERM while the command ends ends it with an exit code, never by the signal', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { spawn } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    // A process left to end when its event loop runs out closes its signal handles as Node tears itself down, and a signal
    // in that time takes the default: the process ends by it, with no exit code. A large heap makes that time long enough
    // to hit every time (tens of milliseconds); the command must end by process.exit, which keeps its handlers to the end.
    const heavy = join(dir, 'heavy.mjs');
    await writeFile(heavy, 'const keep = []; for (let i = 0; i < 1.5e6; i++) keep.push({ i, s: `x${i}` }); globalThis.__keep = keep;\n');
    const run = (delay) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--import', heavy, bin, '--version'], {
        cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
      });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      // The version is printed: the command is ending.
      child.stdout.once('data', () => setTimeout(() => child.kill('SIGTERM'), delay));
      child.on('close', (code, by) => resolve({ code, by, err }));
    });
    for (const delay of [0, 1, 2, 4, 8]) {
      const r = await run(delay);
      assert.equal(r.by, null, `+${delay} ms: ended by ${r.by}, with no exit code`);
      assert.ok(r.code === 0 || r.code === 143, `+${delay} ms: exit ${r.code}: ${r.err}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: the work directory of the in-process main() is one sweep() never takes for its own', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, mkdtemp, rm, stat, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { basename, dirname, join } = await import('node:path');
  const { makeWorkdir } = await import('../cli/acquire.mjs');
  const { sweep } = await import('../cli/supervise.mjs');
  const parent = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  const saved = process.env.TMPDIR;
  try {
    // Windows takes its temporary directory from TEMP and TMP, not TMPDIR: the directory's own parent is swept below.
    process.env.TMPDIR = parent;
    const work = await makeWorkdir();
    assert.equal(basename(work.dir).startsWith('reslim-main-'), true, work.dir);
    // Not a name sweep() goes by, so that even an owner file for a dead process in it does not get it removed.
    await mkdir(join(work.dir, 'work'));
    await writeFile(join(work.dir, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 1, host: 'x', pidns: null, started: 0, until: 1 }));
    assert.equal((await sweep(dirname(work.dir), Date.now() + 10 ** 9)).includes(work.dir), false);
    assert.ok((await stat(work.dir)).isDirectory());
    await work.cleanup();
    await assert.rejects(() => stat(work.dir), /ENOENT/);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(parent, { recursive: true, force: true });
  }
});
