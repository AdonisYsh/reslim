// The JSON report against schemas/report.v1.schema.json: the real CLI is run on the committed
// archives and a synthetic one, and every report it writes (stdout and --json FILE) must
// validate, with no key the schema does not list. Node only.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { validate } from './helpers/json-schema.js';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

const REAL = 'fixtures/real/run.tar';
const REAL_DOCKERFILE = 'fixtures/real/run.Dockerfile';

const DOCKERFILE = `FROM testbase:1
RUN apt-get update && apt-get install -y curl
COPY . /app
RUN chown -R 1000:1000 /app
CMD ["curl"]
`;

const tar = (fn) => {
  const tb = new TarBuilder({ format: 'pax' });
  fn(tb);
  return tb.bytes();
};

/** A base layer, an apt RUN that leaves its lists, a COPY, and a chown -R that re-stores the copy. */
function wastefulImage() {
  const data = 'd'.repeat(3000);
  const own = { uid: 1000, gid: 1000 };
  return buildImage({
    repoTags: ['test/wasteful:1'],
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 }).dir('etc/').file('etc/passwd', 'root:x:0:0::/:/bin/sh\n')),
      tar((b) => b.dir('var/').dir('var/lib/').dir('var/lib/apt/').dir('var/lib/apt/lists/')
        .file('var/lib/apt/lists/deb.debian.org_dists_stable_InRelease', 'L'.repeat(5000))
        .dir('usr/').dir('usr/bin/').file('usr/bin/curl', 'curl-binary', { mode: 0o755 })),
      tar((b) => b.dir('app/').file('app/data.bin', data).file('app/main.py', 'print(1)\n')),
      tar((b) => b.dir('app/', own).file('app/data.bin', data, own).file('app/main.py', 'print(1)\n', own)),
    ],
    history: [
      { created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c apt-get update && apt-get install -y curl # buildkit', comment: 'buildkit.dockerfile.v0' },
      { created: '2026-01-02T00:00:00Z', created_by: 'COPY . /app # buildkit', comment: 'buildkit.dockerfile.v0' },
      { created: '2026-01-02T00:00:00Z', created_by: 'RUN /bin/sh -c chown -R 1000:1000 /app # buildkit', comment: 'buildkit.dockerfile.v0' },
      { created: '2026-01-02T00:00:00Z', created_by: 'CMD ["curl"]', comment: 'buildkit.dockerfile.v0', empty_layer: true },
    ],
  });
}

/** Runs bin/reslim.mjs as a child process. */
async function reslim(args) {
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url)), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '' },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

async function loadSchema() {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(new URL('../schemas/report.v1.schema.json', import.meta.url), 'utf8'));
}

/** Keys of `value` that no `properties` (or `additionalProperties`) of the schema names. */
function undeclared(root, schema, value, at = '$') {
  if (schema.$ref !== undefined) {
    return undeclared(root, schema.$ref.slice(2).split('/').reduce((n, p) => n[p], root), value, at);
  }
  if (schema.oneOf !== undefined) {
    const pick = schema.oneOf.find((s) => validate(s, value, root).length === 0);
    return pick === undefined ? [] : undeclared(root, pick, value, at);
  }
  const out = [];
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((v, i) => out.push(...undeclared(root, schema.items, v, `${at}[${i}]`)));
  } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key] ?? (typeof schema.additionalProperties === 'object' ? schema.additionalProperties : undefined);
      if (sub === undefined) {
        // Only the root may be open ended by design; every nested object is fully described.
        if (schema.properties !== undefined) out.push(`${at}.${key}`);
      } else out.push(...undeclared(root, sub, v, `${at}.${key}`));
    }
  }
  return out;
}

async function expectValid(schema, label, report) {
  assert.equal(validate(schema, report).join('; '), '', `${label}: schema violations`);
  assert.equal(undeclared(schema, schema, report).join('; '), '', `${label}: keys the schema does not list`);
}

test('report schema: the CLI reports validate against schemas/report.v1.schema.json', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, rm, writeFile, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const repo = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
  const schema = await loadSchema();
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-schema-'));
  try {
    const parse = (r, label) => {
      assert.ok(r.out.length > 0, `${label}: no output (${r.err})`);
      return JSON.parse(r.out);
    };

    // A real archive: stdout and the --json file are the same valid report.
    const file = join(dir, 'real.json');
    const real = await reslim([repo(REAL), '-f', repo(REAL_DOCKERFILE), '--format', 'json', '--json', file]);
    assert.equal(real.code, 0, real.err);
    const base = parse(real, 'run.tar');
    await expectValid(schema, 'run.tar', base);
    assert.equal(base.schemaVersion, 1);
    assert.equal(await readFile(file, 'utf8'), real.out, '--json FILE holds the stdout report');
    assert.deepEqual(base.checks, []);
    assert.equal(base.comparison, undefined);
    assert.equal(base.fix, undefined);
    assert.ok(base.recommendations.length > 0, 'the fixture yields recommendations to validate');

    // A failing check.
    const failing = await reslim([repo(REAL), '-f', repo(REAL_DOCKERFILE), '--format', 'json', '--max-size', '1KB']);
    assert.equal(failing.code, 1);
    const failed = parse(failing, '--max-size');
    await expectValid(schema, '--max-size', failed);
    assert.deepEqual(failed.checks.map((c) => [c.gate, c.ok]), [['max-size', false]]);

    // Every check kind, and a comparison against the first report.
    const all = await reslim([repo(REAL), '-f', repo(REAL_DOCKERFILE), '--format', 'json', '--baseline', file, '--max-growth', '5%',
      '--max-size', '1GB', '--max-compressed-size', '1GB', '--max-savings', '1GB']);
    assert.equal(all.code, 0, all.err);
    const compared = parse(all, '--baseline');
    await expectValid(schema, '--baseline', compared);
    assert.deepEqual(compared.comparison, { baselineBytes: base.totals.contentBytes, deltaBytes: 0, deltaPercent: 0 });
    assert.deepEqual(compared.checks.map((c) => c.gate).sort(), ['max-compressed-size', 'max-growth', 'max-savings', 'max-size']);

    // --fix-output adds `fix`.
    const fixed = await reslim([repo(REAL), '-f', repo(REAL_DOCKERFILE), '--format', 'json', '--fix-output', join(dir, 'Dockerfile.fixed')]);
    assert.equal(fixed.code, 0, fixed.err);
    const withFix = parse(fixed, '--fix-output');
    await expectValid(schema, '--fix-output', withFix);
    assert.ok(withFix.fix !== undefined, 'the fix key is present');

    // No Dockerfile: lineAttribution false, nulls where a line would be.
    const bare = await reslim([repo(REAL), '--format', 'json']);
    await expectValid(schema, 'no Dockerfile', parse(bare, 'no Dockerfile'));
    assert.equal(JSON.parse(bare.out).lineAttribution, false);

    // The other committed archive.
    const scratch = await reslim([repo('fixtures/real/scratch.tar'), '-f', repo('fixtures/real/scratch.Dockerfile'), '--format', 'json']);
    await expectValid(schema, 'scratch.tar', parse(scratch, 'scratch.tar'));

    // A synthetic image with waste, junk and rewrites.
    const wasteful = join(dir, 'wasteful.tar');
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(wasteful, (await wastefulImage()).tar);
    await writeFile(dockerfile, DOCKERFILE);
    const synthetic = await reslim([wasteful, '-f', dockerfile, '--format', 'json']);
    const sample = parse(synthetic, 'wasteful');
    await expectValid(schema, 'wasteful', sample);
    assert.ok(sample.waste.findings.length > 0 && sample.junk.findings.length > 0, 'waste and junk findings are exercised');
    assert.ok(sample.recommendations.some((r) => r.rewrite !== null), 'a rewrite is exercised');

    // The size identity the schema and docs/json.md state, for every report written above.
    for (const [label, r] of [['wasteful', sample], ['scratch.tar', JSON.parse(scratch.out)], ['no Dockerfile', JSON.parse(bare.out)]]) {
      assert.equal(r.totals.visibleBytes + r.totals.wasteBytes + r.totals.markerBytes, r.totals.contentBytes, `${label}: visible + waste + marker = content`);
      assert.equal(r.layers.reduce((s, l) => s + l.markerBytes, 0), r.totals.markerBytes, `${label}: the layers' markerBytes sum to the total`);
      for (const f of [...r.junk.findings, ...r.waste.findings]) assert.ok(f.files.paths.length <= 20, `${label}: a file list is capped at 20`);
      for (const f of r.junk.findings) assert.ok(f.leaf === null || f.category === 'recommends-only', `${label}: leaf is null outside recommends-only`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 180_000 });

test('report schema: a missing key, a wrong type, a wrong value fail validation', async (t) => {
  if (!isNode) t.skip('Node only');
  const { fileURLToPath } = await import('node:url');
  const repo = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
  const schema = await loadSchema();
  const good = JSON.parse((await reslim([repo(REAL), '-f', repo(REAL_DOCKERFILE), '--format', 'json'])).out);
  assert.deepEqual(validate(schema, good), []);
  const mutate = (fn) => {
    const copy = structuredClone(good);
    fn(copy);
    return validate(schema, copy);
  };
  const rejects = (label, fn, pattern) => {
    const errors = mutate(fn);
    assert.ok(errors.some((e) => pattern.test(e)), `${label}: ${JSON.stringify(errors)}`);
  };
  rejects('required top-level key', (r) => { delete r.totals; }, /missing required "totals"/);
  rejects('required nested key', (r) => { delete r.totals.contentBytes; }, /\$\.totals: missing required "contentBytes"/);
  rejects('required key in an array item', (r) => { delete r.layers[0].contentBytes; }, /\$\.layers\[0\]: missing required "contentBytes"/);
  rejects('markerBytes is required in a layer', (r) => { delete r.layers[0].markerBytes; }, /\$\.layers\[0\]: missing required "markerBytes"/);
  rejects('markerBytes is required in the totals', (r) => { delete r.totals.markerBytes; }, /\$\.totals: missing required "markerBytes"/);
  rejects('a capped list over its cap', (r) => { r.largestFiles = Array.from({ length: 16 }, () => ({ path: '/x', bytes: 1, layer: 0 })); }, /\$\.largestFiles: 16 items, over the limit of 15/);
  rejects('required key of the recommendation', (r) => { delete r.recommendations[0].prediction; }, /recommendations\[0\]: missing required "prediction"/);
  rejects('type', (r) => { r.totals.contentBytes = '5'; }, /\$\.totals\.contentBytes: expected integer, got string/);
  rejects('non-integer bytes', (r) => { r.totals.contentBytes = 1.5; }, /expected integer/);
  rejects('negative bytes', (r) => { r.totals.wasteBytes = -1; }, /below 0/);
  rejects('null where a value is required', (r) => { r.mode = null; }, /\$\.mode/);
  rejects('array became object', (r) => { r.layers = {}; }, /\$\.layers: expected array/);
  rejects('schemaVersion', (r) => { r.schemaVersion = 2; }, /\$\.schemaVersion: expected 1/);
  rejects('enum', (r) => { r.mode = 'partial'; }, /\$\.mode/);
  rejects('oneOf (prediction)', (r) => { r.recommendations[0].prediction = { kind: 'exact' }; }, /prediction/);
  rejects('legacy field type', (r) => { r.headline.tier1Bytes = 'x'; }, /headline\.tier1Bytes/);
  // Added fields are not a violation.
  assert.deepEqual(mutate((r) => { r.somethingNew = 1; r.totals.somethingNew = 2; }), []);
  // The test's own check for unlisted keys does find one.
  assert.deepEqual(undeclared(schema, schema, { ...good, extra: 1, layers: [{ ...good.layers[0], extra: 1 }] }), ['$.layers[0].extra', '$.extra']);
  // The validator refuses a keyword it does not implement instead of passing everything.
  assert.throws(() => validate({ pattern: 'x' }, 'x'), /unsupported keyword "pattern"/);
}, { timeoutMs: 60_000 });
