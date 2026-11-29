// Inputs built to hurt: an image or a Dockerfile from an untrusted pull
// request must cost time and memory in proportion to its size, never more, and
// must not be able to say anything in the tool's voice.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { align } from '../engine/align.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { rewriteOf } from '../engine/dockerfile-edit.js';
import { summarizeDpkgStatus } from '../engine/dpkg-status.js';
import { createElfProbe } from '../engine/elf-probe.js';
import { hashEntries, indexImage } from '../engine/image-reader.js';
import { analyze } from '../engine/pipeline.js';
import { readPackageLock } from '../engine/pkgdb/npm.js';
import { buildReport, redactCreatedBy } from '../engine/report.js';
import { buildElf } from './helpers/elf-builder.js';
import { bytesToSource } from './helpers/source.js';
import { TarBuilder, buildImage, concatBytes, headerBlock, padded, paxBody } from './helpers/tar-builder.js';

const enc = new TextEncoder();
const BUILDKIT = 'buildkit.dockerfile.v0';
const timed = async (fn) => {
  const started = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - started };
};

function historyIndex(commands) {
  return {
    schemaVersion: 1, sourceKind: 'tar', layout: 'oci', imageId: null, repoTags: [], architecture: null, os: null,
    layers: commands.map((_, i) => ({ index: i, diffId: `sha256:${i}`, history: i })),
    history: commands.map((c, i) => ({ index: i, created: null, createdBy: `RUN /bin/sh -c ${c} # buildkit`, emptyLayer: false, comment: BUILDKIT, layer: i })),
    files: [], captured: [], dpkgSummaries: [], config: {}, warnings: [],
  };
}

test('hardening: a RUN padded with 200,000 spaces is edited in linear time', async () => {
  const model = parseDockerfile(`FROM a\nRUN pip install${' '.repeat(200000)}x${'\t'.repeat(200000)}\n`);
  const { value, ms } = await timed(() => rewriteOf(model, [{ op: 'append', ins: 1, command: 'true' }]));
  assert.ok(value.rewrites, 'the rewrite is produced');
  assert.ok(ms < 5000, `took ${ms} ms`);
});

test('hardening: aligning many equal commands does not renormalize per cell', async () => {
  const commands = Array.from({ length: 1500 }, (_, i) => (i % 2 ? 'true' : `echo ${'x'.repeat(2000)}`));
  const model = parseDockerfile(`FROM scratch\n${commands.map((c) => `RUN ${c}`).join('\n')}\n`);
  const { value, ms } = await timed(() => align(historyIndex(commands), model, null));
  assert.equal(value.status, 'aligned');
  assert.ok(ms < 10000, `took ${ms} ms`);
});

test('hardening: a Dockerfile and a history too long to compare end in a mismatch, not in a table', async () => {
  const commands = Array.from({ length: 2500 }, (_, i) => `echo ${i}`);
  const model = parseDockerfile(`FROM scratch\n${commands.map((c) => `RUN ${c}`).join('\n')}\n`);
  const { value, ms } = await timed(() => align(historyIndex(commands), model, null));
  assert.equal(value.status, 'mismatch');
  assert.match(value.warnings.find((w) => w.code === 'ALIGNMENT_MISMATCH').message, /too many to align/);
  assert.ok(ms < 10000, `took ${ms} ms`);
});

test('hardening: a lockfile nested 50,000 deep is refused, not recursed into', () => {
  const depth = 50000;
  const text = `{"lockfileVersion":1,"dependencies":${'{"a":{"version":"1","dependencies":'.repeat(depth)}{}${'}}'.repeat(depth)}}`;
  const r = readPackageLock(enc.encode(text));
  assert.equal(r.status, 'unparseable');
  assert.match(r.message, /nested too deeply/);
  const ok = readPackageLock(enc.encode('{"lockfileVersion":1,"dependencies":{"a":{"version":"1","dependencies":{"b":{"version":"2","dev":true}}},"c":{"version":"3"}}}'));
  assert.deepEqual(ok.packages, [
    { key: 'node_modules/a', dev: false }, { key: 'node_modules/a/node_modules/b', dev: true }, { key: 'node_modules/c', dev: false },
  ]);
});

test('hardening: ELF section names are cut off, however long the string table says they are', () => {
  const count = 3000;
  const pad = 200000;
  const built = buildElf({ sections: Array.from({ length: count }, () => ({ name: 'a', type: 1, flags: 0, size: 0 })), shstrPad: pad });
  // Fill the whole string table with non-NUL bytes, so every name runs to its end unterminated.
  const at = built.offsets[built.shstrndx];
  built.bytes.fill(0x41, at, at + 11 + 2 * count + pad);
  const probe = createElfProbe({ elfTableLimit: 1 << 20 });
  probe.push(built.bytes);
  const info = probe.finish();
  assert.equal(info.sections.length, count + 2);
  assert.ok(info.sections.every((s) => s.name === null || s.name.length <= 256), 'no name is longer than 256 characters');
  assert.equal(info.sections[1].name.length, 256);
});

/** A PAX 1.0 sparse entry: `data` stored at offset 0 of a file that claims `realSize` bytes. */
function sparseEntry(name, realSize, data) {
  const map = padded(enc.encode(`1\n0\n${data.length}\n`));
  const pax = paxBody({ 'GNU.sparse.major': '1', 'GNU.sparse.minor': '0', 'GNU.sparse.name': name, 'GNU.sparse.realsize': String(realSize) });
  return concatBytes([
    headerBlock({ name: 'PaxHeaders/x', typeflag: 'x', size: pax.length }), padded(pax),
    headerBlock({ name: `GNUSparseFile.0/${name}`, size: map.length + data.length }), map, padded(data),
  ]);
}

test('hardening: a sparse file claiming a petabyte is counted but never read', async (t) => {
  if (typeof crypto === 'undefined' || !crypto.subtle) t.skip('crypto.subtle is unavailable');
  const realSize = 2 ** 50;
  const elfMagic = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  const layer = () => new TarBuilder().dir('opt/').raw(sparseEntry('opt/huge.img', realSize, elfMagic)).file('opt/after', 'x').bytes();
  const built = await buildImage({ layers: [layer(), layer()] });
  const source = bytesToSource(built.tar);
  const { value: index, ms } = await timed(() => indexImage(source, {}));
  const huge = index.files.filter((f) => f.path === 'opt/huge.img');
  assert.deepEqual(huge.map((f) => [f.size, f.elf]), [[realSize, null], [realSize, null]]);
  assert.ok(index.files.some((f) => f.path === 'opt/after'), 'the entries after it are read');
  const hashed = await hashEntries(source, index, huge.map((f) => index.files.indexOf(f)));
  assert.deepEqual(hashed.map((h) => h.hash), [null, null]);
  assert.ok(hashed.warnings.every((w) => /sparse files are not hashed/.test(w.message)));
  assert.ok(ms < 10000, `took ${ms} ms`);
});

test('hardening: entry, layer and dpkg-summary limits', async () => {
  const many = new TarBuilder();
  for (let i = 0; i < 20; i++) many.file(`f${i}`, 'x');
  const built = await buildImage({ layers: [many.bytes(), new TarBuilder().file('g', 'y').bytes()] });
  await assert.rejects(indexImage(bytesToSource(built.tar), { maxEntries: 10 }), { code: 'IMAGE_TOO_LARGE' });
  await assert.rejects(indexImage(bytesToSource(built.tar), { maxLayers: 1 }), { code: 'IMAGE_TOO_LARGE' });
  assert.equal((await indexImage(bytesToSource(built.tar), { maxEntries: 21 })).files.length, 21);

  const status = Array.from({ length: 10 }, (_, i) => `Package: p${i}\nStatus: install ok installed\n`).join('\n');
  assert.equal(summarizeDpkgStatus(enc.encode(status), 0).entries.length, 10);
  assert.equal(summarizeDpkgStatus(enc.encode(status), 0, 3).entries.length, 3);
});

test('hardening: build arguments and credentials are not repeated from the image history', () => {
  const r = redactCreatedBy;
  assert.equal(r('RUN |2 NPM_TOKEN=abc def OTHER=x /bin/sh -c npm ci # buildkit'), 'RUN |2 NPM_TOKEN=*** OTHER=*** /bin/sh -c npm ci # buildkit');
  assert.equal(r('|1 TOKEN=s3cret /bin/sh -c echo'), '|1 TOKEN=*** /bin/sh -c echo');
  assert.equal(r('RUN |1 DIR=/usr/x y /bin/bash -o pipefail -c make'), 'RUN |1 DIR=*** /bin/bash -o pipefail -c make');
  assert.ok(!/secret|value/.test(r('RUN |3 A=1 B=secret value /bin/sh -c x')), 'an argument list that cannot be delimited hides the rest');
  assert.equal(r('ENV API_KEY=xx yy PATH=/bin'), 'ENV API_KEY=*** PATH=/bin');
  assert.equal(r('/bin/sh -c #(nop)  ENV DB_PASSWORD hunter2 two'), '/bin/sh -c #(nop)  ENV DB_PASSWORD ***');
  assert.equal(r('ARG GITHUB_TOKEN=ghp_123'), 'ARG GITHUB_TOKEN=***');
  for (const same of ['LABEL version=1.2', 'RUN /bin/sh -c echo hi # buildkit', 'ENV PATH=/usr/bin', 'RUN |0 /bin/sh -c x']) assert.equal(r(same), same);
  assert.equal(r(null), null);
});

test('hardening: a build-argument value never reaches the report', async () => {
  const built = await buildImage({
    layers: [new TarBuilder().file('bin/sh', 'sh').bytes(), new TarBuilder().file('app/x', 'data').bytes()],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'ARG TOKEN', comment: BUILDKIT, empty_layer: true },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN |1 TOKEN=hunter2-swordfish /bin/sh -c make install # buildkit', comment: BUILDKIT },
    ],
  });
  const result = await analyze({ source: bytesToSource(built.tar), dockerfile: 'FROM base\nARG TOKEN\nRUN make install\n' });
  const { report } = buildReport(result, { now: new Date(0) });
  assert.equal(report.alignment.status, 'aligned', 'the argument prefix does not disturb alignment');
  assert.ok(!/hunter2|swordfish/.test(JSON.stringify(report)), 'the value is nowhere in the report');
  assert.equal(report.layers[1].createdBy, 'RUN |1 TOKEN=*** /bin/sh -c make install # buildkit');
});

test('hardening: the report says where each layer\'s bytes come from, and the parts add up', async () => {
  const built = await buildImage({
    layers: [new TarBuilder().file('bin/sh', 'sh').bytes(), new TarBuilder().file('app/a', 'aaaa').file('app/b', 'bb').bytes()],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'COPY . /app # buildkit', comment: BUILDKIT },
    ],
  });
  const result = await analyze({ source: bytesToSource(built.tar), dockerfile: 'FROM base\nCOPY . /app\n' });
  const { report } = buildReport(result, { now: new Date(0) });
  assert.equal(report.attribution.length, report.layers.length);
  for (const a of report.attribution) {
    const c = a.byConfidence;
    assert.equal(c.certain + c.probable + c.weak + c.none, a.totalBytes, `layer ${a.layer} adds up`);
    assert.ok(a.owners.length <= 8);
  }
  const copy = report.attribution[1];
  assert.deepEqual([copy.line, copy.keyword, copy.totalBytes], [2, 'COPY', 6]);
  assert.equal(copy.owners[0].bytes, 6);
});

test('attribution: a --build-arg value from the history resolves the paths a RUN wrote', async () => {
  const built = await buildImage({
    layers: [new TarBuilder().file('bin/sh', 'sh').bytes(), new TarBuilder().dir('srv/').dir('srv/real/').file('srv/real/blob', 'b'.repeat(500)).bytes()],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'ARG DEST=/srv/real', comment: BUILDKIT, empty_layer: true },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN |1 DEST=/srv/real /bin/sh -c dd if=/dev/zero of=$DEST/blob bs=500 count=1 # buildkit', comment: BUILDKIT },
    ],
  });
  // The Dockerfile's default is another directory; the build passed --build-arg DEST=/srv/real.
  const dockerfile = 'FROM base\nARG DEST=/opt/default\nRUN dd if=/dev/zero of=$DEST/blob bs=500 count=1\n';
  const result = await analyze({ source: bytesToSource(built.tar), dockerfile });
  const { report } = buildReport(result, { now: new Date(0) });
  assert.equal(report.alignment.status, 'aligned');
  const owner = report.attribution[1].owners[0];
  assert.deepEqual([owner.name, owner.bytes, owner.detail], ['output-flag', 500, 'dd of=$DEST/blob']);
});

test('action: started through a symbolic link, it still runs (a missing image input is exit 2, not a silent pass)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, realpath, rm, symlink } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'reslim-test-')));
  try {
    await symlink(fileURLToPath(new URL('../action/main.mjs', import.meta.url)), join(dir, 'link.mjs'));
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [join(dir, 'link.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '', INPUT_IMAGE: '', RUNNER_TEMP: dir },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('exit', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /^::error title=reslim::the `image` input is required/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 30_000 });

test('action: the github-token, the other inputs and the runner credentials do not reach the container engine', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only (the engine is a shell script)');
  const { mkdtemp, readFile, realpath, rm, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { delimiter, join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'reslim-test-')));
  try {
    const dump = join(dir, 'engine-env');
    // A docker that answers --version, records its environment on every call and has no image.
    await writeFile(join(dir, 'docker'), `#!/bin/sh\nenv >> '${dump}'\n[ "$1" = --version ] && exit 0\necho 'Error: No such image: example:latest' >&2\nexit 1\n`, { mode: 0o755 });
    await writeFile(join(dir, 'output'), '');
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../action/main.mjs', import.meta.url))], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'output'),
          DOCKER_HOST: 'unix:///kept-canary.sock', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_NAME: 'push',
          INPUT_IMAGE: 'example:latest', 'INPUT_GITHUB-TOKEN': 'canary-token', INPUT_COMMENT: 'true', INPUT_TIMEOUT: '60',
          ACTIONS_RUNTIME_TOKEN: 'canary-runtime', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'canary-oidc',
        },
      });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { out += d; });
      child.on('exit', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 2, r.out);
    const env = await readFile(dump, 'utf8');
    assert.match(env, /^DOCKER_HOST=unix:\/\/\/kept-canary\.sock$/m, 'the engine is started, with the environment it needs');
    assert.match(env, /^HOME=/m);
    assert.ok(!env.includes('canary-token'), 'the github-token reaches the engine');
    assert.ok(!/^INPUT_/m.test(env), 'an action input reaches the engine');
    assert.ok(!env.includes('canary-runtime') && !env.includes('canary-oidc'), 'a runner credential reaches the engine');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('action: the command environment drops every input and the runner credentials, whatever their case', async (t) => {
  if (!isNode) t.skip('Node only');
  const { commandEnv } = await import('../action/main.mjs');
  const env = commandEnv({
    PATH: '/bin', HOME: '/h', DOCKER_CONFIG: '/d', GITHUB_STEP_SUMMARY: '/s', 'INPUT_GITHUB-TOKEN': 't', input_image: 'i',
    ACTIONS_RUNTIME_TOKEN: 'r', actions_id_token_request_token: 'o', ACTIONS_RUNTIME_URL: 'u',
  });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', DOCKER_CONFIG: '/d', GITHUB_STEP_SUMMARY: '/s', ACTIONS_RUNTIME_URL: 'u' });
});

test('action: only the workflow bot\'s report from this step, or one without a key, is a comment to replace', async (t) => {
  if (!isNode) t.skip('Node only');
  const { commentKey, isOwnComment } = await import('../action/main.mjs');
  const marker = '<!-- reslim-report -->';
  const env = { GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/pull/7/merge', GITHUB_JOB: 'size', GITHUB_ACTION: 'reslim' };
  const key = commentKey(env, 'ghcr.io/o/app:pr-7');
  assert.match(key, /^[0-9a-f]{64}$/);
  // Another run of the same step, with a new tag or a digest: the same key.
  assert.equal(commentKey({ ...env, GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/pull/8/merge' }, 'ghcr.io/o/app@sha256:ab'), key);
  assert.equal(commentKey({ ...env, GITHUB_JOB: 'size' }, 'localhost:5000/o/app:1'), commentKey(env, 'localhost:5000/o/app'));
  // Another workflow, job, step or image: another key.
  const other = commentKey({ ...env, GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/nightly.yml@refs/heads/main' }, 'ghcr.io/o/app:pr-7');
  for (const k of [other, commentKey({ ...env, GITHUB_JOB: 'lint' }, 'ghcr.io/o/app'), commentKey({ ...env, GITHUB_ACTION: 'reslim_2' }, 'ghcr.io/o/app'), commentKey(env, 'ghcr.io/o/web')]) {
    assert.notEqual(k, key);
  }

  const bot = { login: 'github-actions[bot]', type: 'Bot' };
  const report = (k) => `${marker}\n### reslim\nbody\n<!-- reslim-key: ${k} -->\n`;
  const installation = { viewer: null, key };
  assert.ok(isOwnComment({ body: report(key), user: bot }, installation), 'our bot comment with our key');
  assert.ok(isOwnComment({ body: report(key).replace(/\n/g, '\r\n'), user: bot }, installation), 'line endings rewritten');
  assert.ok(isOwnComment({ body: `${marker}\nan old report\n`, user: bot }, installation), 'a report from before keys');
  assert.ok(!isOwnComment({ body: report(other), user: bot }, installation), 'another workflow\'s report');
  const app = { login: 'my-app[bot]', type: 'Bot' };
  assert.ok(isOwnComment({ body: report(key), user: app }, installation), 'a GitHub App token: its own bot, with this step\'s key');
  assert.ok(!isOwnComment({ body: report(other), user: app }, installation), 'another app\'s bot with another key');
  assert.ok(!isOwnComment({ body: `${marker}\nno key\n`, user: app }, installation), 'another app\'s bot without a key');
  assert.ok(!isOwnComment({ body: report(key), user: { login: 'github-actions[bot]', type: 'User' } }, installation), 'a user named like the bot');
  assert.ok(!isOwnComment({ body: report(key), user: { login: 'mallory', type: 'User' } }, installation), 'a person copying the text');
  assert.ok(!isOwnComment({ body: `quoted: ${report(key)}`, user: bot }, installation), 'the marker not at the start');
  // A user token: that user's report with this key or none, nobody else's.
  assert.ok(isOwnComment({ body: report(key), user: { login: 'ci-user', type: 'User' } }, { viewer: 'ci-user', key }));
  assert.ok(!isOwnComment({ body: report(other), user: { login: 'ci-user', type: 'User' } }, { viewer: 'ci-user', key }));
  assert.ok(!isOwnComment({ body: report(key), user: bot }, { viewer: 'ci-user', key }));
});

test('action: the comment carries its key, and the report with this key is replaced before one without', async (t) => {
  if (!isNode) t.skip('Node only');
  const { commentKey, upsertComment } = await import('../action/main.mjs');
  const marker = '<!-- reslim-report -->';
  const key = commentKey({ GITHUB_WORKFLOW: 'CI', GITHUB_JOB: 'size' }, 'app:1');
  const other = commentKey({ GITHUB_WORKFLOW: 'Nightly', GITHUB_JOB: 'size' }, 'app:1');
  const bot = { login: 'github-actions[bot]', type: 'Bot' };
  const run = async (comments) => {
    const calls = [];
    const request = async (method, path, body) => {
      calls.push([method, path.split('?')[0], body?.body ?? null]);
      if (path === '/user') throw new Error('GET /user: HTTP 403');
      if (method === 'GET') return comments.slice((Number(/[?&]page=(\d+)/.exec(path)[1]) - 1) * 100).slice(0, 100);
      return { id: 999 };
    };
    const result = await upsertComment({ repo: 'o/r', number: 7, body: `${marker}\nnew\n`, key, request });
    return { result, last: calls[calls.length - 1] };
  };
  const legacy = { id: 1, body: `${marker}\nold\n`, user: bot };
  const theirs = { id: 2, body: `${marker}\nnightly\n<!-- reslim-key: ${other} -->\n`, user: bot };
  const ours = { id: 3, body: `${marker}\nold\n<!-- reslim-key: ${key} -->\n`, user: bot };
  const sent = `${marker}\nnew\n<!-- reslim-key: ${key} -->\n`;
  assert.deepEqual(await run([legacy, theirs, ours]), { result: 'updated', last: ['PATCH', '/repos/o/r/issues/comments/3', sent] });
  assert.deepEqual(await run([theirs, legacy]), { result: 'updated', last: ['PATCH', '/repos/o/r/issues/comments/1', sent] });
  assert.deepEqual(await run([theirs]), { result: 'created', last: ['POST', '/repos/o/r/issues/7/comments', sent] });
  await assert.rejects(upsertComment({ repo: 'o/r', number: 7, body: 'b', key: 'not-a-key', request: async () => [] }), { message: /sha256/ });
});

test('options: an output option given - is a usage error, not a file named -', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readOptions, UsageError } = await import('../cli/options.mjs');
  for (const flag of ['json', 'markdown', 'sarif', 'fix-output']) {
    assert.throws(() => readOptions(['img.tar', `--${flag}`, '-']), (e) => e instanceof UsageError && /--format/.test(e.message));
  }
});

test('options: the help names nerdctl, the interrupt exit codes and the ./name rule', async (t) => {
  if (!isNode) t.skip('Node only');
  const { USAGE } = await import('../cli/options.mjs');
  assert.match(USAGE, /nerdctl/);
  assert.match(USAGE, /130/);
  assert.match(USAGE, /\.\/name/);
});

test('output paths: a bad --json path is exit 2 on one line, before any analysis', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, chmod, mkdir, rm } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
  const tar = fileURLToPath(new URL('../fixtures/real/run.tar', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'reslim-out-'));
  const run = (out) => spawnSync(process.execPath, [bin, tar, '--json', out], { encoding: 'utf8', timeout: 60_000 });
  const oneLine = (r) => {
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr.trim().split('\n').length, 1, r.stderr);
    assert.ok(!/^\s+at /m.test(r.stderr), r.stderr);
  };
  try {
    const missing = run(join(dir, 'nonexist', 'r.json'));
    oneLine(missing);
    assert.match(missing.stderr, /does not exist/);
    await mkdir(join(dir, 'asdir'));
    const d = run(join(dir, 'asdir'));
    oneLine(d);
    assert.match(d.stderr, /is a directory/);
    // Windows has no directory that chmod makes read-only: the write goes through there.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await mkdir(join(dir, 'ro'));
      await chmod(join(dir, 'ro'), 0o555);
      const ro = run(join(dir, 'ro', 'r.json'));
      oneLine(ro);
      assert.match(ro.stderr, /not writable/);
    }
    const ok = run(join(dir, 'r.json'));
    assert.ok(ok.status === 0 || ok.status === 1, ok.stdout + ok.stderr);
  } finally {
    await chmod(join(dir, 'ro'), 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 120_000 });
