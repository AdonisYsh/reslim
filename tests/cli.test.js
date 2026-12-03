// cli/: size arguments, checks, the renderers, and the whole command on a
// synthetic image archive (Node only): exit codes, report files and --fix.

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { compare, evaluateGates, parseGrowth, parseSize } from '../cli/gates.mjs';
import { MARKDOWN_MARKER, diffHunks, diffLines, renderGithub, renderMarkdown, renderSarif, renderText } from '../cli/render.mjs';
import { md } from '../cli/safe-text.mjs';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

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

/** Base layer, an apt RUN that leaves its lists, a COPY, and a chown -R that re-stores the copy. */
async function wastefulImage({ git = false } = {}) {
  const lists = 'L'.repeat(5000);
  const data = 'd'.repeat(3000);
  const own = { uid: 1000, gid: 1000 };
  return buildImage({
    repoTags: ['test/wasteful:1'],
    layers: [
      tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 }).dir('etc/').file('etc/passwd', 'root:x:0:0::/:/bin/sh\n')),
      tar((b) => b.dir('var/').dir('var/lib/').dir('var/lib/apt/').dir('var/lib/apt/lists/')
        .file('var/lib/apt/lists/deb.debian.org_dists_stable_InRelease', lists)
        .dir('usr/').dir('usr/bin/').file('usr/bin/curl', 'curl-binary', { mode: 0o755 })),
      tar((b) => {
        b.dir('app/').file('app/data.bin', data).file('app/main.py', 'print(1)\n');
        if (git) b.dir('app/.git/').file('app/.git/HEAD', 'ref: refs/heads/main\n').file('app/.git/pack', 'p'.repeat(4000));
      }),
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

test('cli: parseSize and parseGrowth', () => {
  assert.equal(parseSize('500MB'), 500e6);
  assert.equal(parseSize('1.5 GB'), 1.5e9);
  assert.equal(parseSize('200m'), 200e6);
  assert.equal(parseSize('1MiB'), 1048576);
  assert.equal(parseSize('1048576'), 1048576);
  assert.equal(parseSize('0'), 0);
  for (const bad of ['', 'big', '-5MB', '5XB', '1e3', '5constructor', '1__proto__', '2toString', '9'.repeat(30)]) assert.equal(parseSize(bad), null, bad);
  assert.deepEqual(parseGrowth('5%'), { percent: 5 });
  assert.deepEqual(parseGrowth('10MB'), { bytes: 10e6 });
  assert.equal(parseGrowth('lots'), null);
});

test('cli: checks pass and fail on the limits, and say why', () => {
  const report = { totals: { contentBytes: 600e6, compressedBytes: null }, headline: { safeBytes: 20e6 } };
  assert.deepEqual(evaluateGates(report, {}), []);
  assert.deepEqual(evaluateGates(report, { maxSize: 600e6, maxSavings: 20e6 }).map((g) => g.ok), [true, true]);
  const failed = evaluateGates(report, { maxSize: 500e6, maxSavings: 0, maxCompressedSize: 1 });
  assert.deepEqual(failed.map((g) => [g.gate, g.ok]), [['max-size', false], ['max-compressed-size', false], ['max-savings', false]]);
  assert.match(failed[0].message, /600\.0 MB exceeds the limit of 500\.0 MB/);
  assert.match(failed[1].message, /could not be measured/);
  const estimated = evaluateGates({ totals: { contentBytes: 1, compressedBytes: null, compressedEstimateBytes: 400 }, headline: { safeBytes: 0 } },
    { maxCompressedSize: 500 })[0];
  assert.deepEqual([estimated.ok, estimated.actual], [true, 400]);
  assert.match(estimated.message, /about 400 B is within.*gzip estimate/);

  const earlier = { schemaVersion: 1, tool: { name: 'reslim' }, totals: { contentBytes: 500e6 } };
  const comparison = compare(report, earlier);
  // Not a report of this tool, or a size no image has: no baseline, so no growth check can pass on it.
  assert.equal(compare(report, { totals: { contentBytes: 500e6 } }), null);
  assert.equal(compare(report, { ...earlier, totals: { contentBytes: 1e300 } }), null);
  assert.equal(compare(report, { ...earlier, totals: { contentBytes: -1 } }), null);
  assert.deepEqual(comparison, { baselineBytes: 500e6, deltaBytes: 100e6, deltaPercent: 20 });
  assert.equal(compare(report, { nothing: true }), null);
  // A report of another format is not compared: its totals may not mean the same thing.
  assert.equal(compare(report, { ...earlier, schemaVersion: 2 }), null);
  assert.equal(compare(report, { ...earlier, schemaVersion: 1 })?.baselineBytes, 500e6);
  assert.equal(evaluateGates(report, { maxGrowth: { percent: 25 }, comparison })[0].ok, true);
  assert.equal(evaluateGates(report, { maxGrowth: { percent: 5 }, comparison })[0].ok, false);
  assert.equal(evaluateGates(report, { maxGrowth: { bytes: 100e6 }, comparison })[0].ok, true);
  assert.equal(evaluateGates(report, { maxGrowth: { bytes: 1 }, comparison: null })[0].ok, false);
});

test('cli: diffLines marks only what changed', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nB\nc\nd'), [' a', '-b', '+B', ' c', '+d']);
  assert.deepEqual(diffLines('', 'x'), ['+x']);
  assert.deepEqual(diffLines('x', ''), ['-x']);
  assert.deepEqual(diffHunks([' a', ' b', ' c', ' d', '-e', '+E', ' f', ' g', ' h', ' i']), [' c', ' d', '-e', '+E', ' f', ' g']);
});

test('cli: diffLines stays cheap on inputs of any size', () => {
  // 40,000 lines that differ in one place: the common head and tail cost nothing.
  const a = Array.from({ length: 40000 }, (_, i) => `line ${i}`);
  const b = [...a];
  b[20000] = 'changed';
  const started = Date.now();
  const d = diffLines(a.join('\n'), b.join('\n'));
  assert.equal(d.filter((l) => l[0] !== ' ').join('|'), '-line 20000|+changed');
  // Nothing in common: listed as removed then added, without the quadratic table.
  const far = diffLines(a.join('\n'), a.map((l) => `other ${l}`).join('\n'));
  assert.equal(far.length, 80000);
  assert.ok(far[0].startsWith('-') && far[79999].startsWith('+'));
  assert.ok(Date.now() - started < 5000, 'both diffs finish at once');
});

test('cli: the whole command on a wasteful image: report, checks, exit codes and --fix', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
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
  try {
    const image = join(dir, 'image.tar');
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(image, (await wastefulImage()).tar);
    await writeFile(dockerfile, DOCKERFILE);
    const jsonPath = join(dir, 'report.json');

    const first = await run([image, '-f', dockerfile, '--json', jsonPath, '--sarif', join(dir, 'r.sarif'), '--markdown', join(dir, 'r.md')]);
    assert.equal(first.code, 0, first.err);
    assert.match(first.out, /test\/wasteful:1/);
    assert.match(first.out, /8\.0 kB \(\d+\.\d%\) can be removed with no change in behaviour/);
    const report = JSON.parse(await readFile(jsonPath, 'utf8'));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.alignment.status, 'aligned');
    assert.equal(report.totals.base.layerCount, 1);
    assert.equal(report.headline.safeBytes, 5000 + 3000 + 9, 'apt lists + the re-stored copy');
    assert.deepEqual(report.recommendations.filter((r) => r.autoFix).map((r) => r.rule).sort(), ['clean-apt-same-run', 'copy-chown']);
    assert.ok(report.waste.findings.some((w) => w.kind === 'modified-copy' && w.proof === 'hash'), 'the copy is proven by hash');

    const sarif = JSON.parse(await readFile(join(dir, 'r.sarif'), 'utf8'));
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, report.recommendations.length);
    assert.ok(sarif.runs[0].results.every((r) => r.locations[0].physicalLocation.region.startLine >= 1));
    assert.ok((await readFile(join(dir, 'r.md'), 'utf8')).startsWith(MARKDOWN_MARKER));

    // Checks.
    assert.equal((await run([image, '-f', dockerfile, '--max-size', '1MB', '--max-savings', '1MB'])).code, 0);
    const tooBig = await run([image, '-f', dockerfile, '--max-size', '1kB']);
    assert.equal(tooBig.code, 1);
    assert.match(tooBig.out, /FAIL {2}image size/);
    assert.equal((await run([image, '-f', dockerfile, '--max-savings', '0'])).code, 1);
    assert.equal((await run([image, '-f', dockerfile, '--baseline', jsonPath, '--max-growth', '0%'])).code, 0);
    const annotations = await run([image, '-f', dockerfile, '--format', 'github', '--max-savings', '0']);
    assert.match(annotations.out, /^::warning file=.*Dockerfile,line=2,endLine=2,title=reslim%3A −5\.0 kB clean-apt-same-run::/m);
    assert.match(annotations.out, /^::error title=reslim check failed::/m);

    // Ignoring the rules leaves nothing safe to do.
    const ignored = await run([image, '-f', dockerfile, '--ignore', 'clean-apt-same-run,copy-chown', '--max-savings', '0']);
    assert.equal(ignored.code, 0);

    // Usage and input errors.
    assert.equal((await run([])).code, 2);
    assert.equal((await run([image, '--max-size', 'huge'])).code, 2);
    assert.equal((await run([image, '--ignore', 'no-such-rule'])).code, 2);
    assert.equal((await run([image, '--max-growth', '5%'])).code, 2);
    assert.equal((await run([join(dir, 'missing.tar')])).code, 2);
    const notTar = join(dir, 'junk.tar');
    await writeFile(notTar, 'this is not a tar archive at all');
    const bad = await run([notTar]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /reslim: [A-Z_]+:/);
    assert.equal((await run(['--help'])).code, 0);

    // Without a Dockerfile: findings, no recommendations, still exit 0.
    const bare = await run([image, '--format', 'json']);
    assert.equal(bare.code, 0);
    assert.deepEqual(JSON.parse(bare.out).recommendations, []);

    // --fix rewrites the Dockerfile with the safe changes only.
    const out = join(dir, 'Dockerfile.fixed');
    const fixed = await run([image, '-f', dockerfile, '--fix-output', out]);
    assert.equal(fixed.code, 0, fixed.err);
    assert.equal(await readFile(dockerfile, 'utf8'), DOCKERFILE, 'the input is untouched with --fix-output');
    assert.equal(await readFile(out, 'utf8'), `FROM testbase:1
RUN apt-get update && apt-get install -y curl \\
 && rm -rf /var/lib/apt/lists/*
COPY --chown=1000:1000 . /app
RUN chown 1000:1000 /app
CMD ["curl"]
`);
    assert.match(fixed.out, /Fixed .*Dockerfile\.fixed: applied R1, R2/);

    // Nothing to fix: --fix-output still leaves its file, the Dockerfile as it was; --fix leaves the Dockerfile alone.
    const clean = 'FROM testbase:1\nRUN apt-get update && apt-get install -y curl\nCMD ["curl"]\n';
    const cleanFile = join(dir, 'Clean.Dockerfile');
    const cleanOut = join(dir, 'Clean.fixed');
    await writeFile(cleanFile, clean);
    const none = await run([image, '-f', cleanFile, '--ignore', 'clean-apt-same-run,copy-chown', '--fix-output', cleanOut]);
    assert.equal(none.code, 0, none.err);
    assert.match(none.out, /Nothing to fix automatically/);
    assert.equal(await readFile(cleanOut, 'utf8'), clean, '--fix-output writes the unchanged Dockerfile');
    assert.equal(await readFile(cleanFile, 'utf8'), clean);
    await rm(cleanOut);
    assert.equal((await run([image, '-f', cleanFile, '--ignore', 'clean-apt-same-run,copy-chown', '--fix'])).code, 0);
    assert.equal(await readFile(cleanFile, 'utf8'), clean, '--fix leaves an unchanged Dockerfile alone');
    await assert.rejects(readFile(cleanOut, 'utf8'), 'in-place --fix writes no other file');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: --max-savings fails closed when the Dockerfile cannot be matched to an image that hides bytes', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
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
  try {
    const UNRELATED = 'FROM alpine:3\nRUN echo something-else\nCOPY nothing /nowhere\nCMD ["true"]\n';
    const wasteful = join(dir, 'wasteful.tar');
    const matched = join(dir, 'Dockerfile');
    const unrelated = join(dir, 'Unrelated.Dockerfile');
    await writeFile(wasteful, (await wastefulImage()).tar);
    await writeFile(matched, DOCKERFILE);
    await writeFile(unrelated, UNRELATED);

    // The right Dockerfile: the saving is measured and the check fails on it.
    const rightOne = await run([wasteful, "-f", matched, "--max-savings", "0"]);
    assert.equal(rightOne.code, 1, rightOne.err);

    // An unrelated Dockerfile: the image still hides bytes, so 0 measured is not 0 available.
    const mismatch = await run([wasteful, '-f', unrelated, '--max-savings', '0', '--json', join(dir, 'm.json')]);
    assert.equal(mismatch.code, 1, mismatch.err);
    assert.match(mismatch.out, /FAIL {2}the savings cannot be checked: the Dockerfile does not match the image \(ALIGNMENT_MISMATCH\); pass the Dockerfile the image was built from/);
    assert.ok(!/No risk-free saving was found/.test(mismatch.out), 'the headline does not claim there is no saving');
    assert.match(mismatch.out, /The saving could not be checked: the Dockerfile does not match the image/);
    const rep = JSON.parse(await readFile(join(dir, 'm.json'), 'utf8'));
    assert.equal(rep.alignment.status, 'mismatch');
    assert.deepEqual(rep.checks.map((c) => [c.gate, c.ok, c.actual]), [['max-savings', false, null]]);
    assert.match(rep.headline.text, /could not be checked/);
    const md = await run([wasteful, '-f', unrelated, '--format', 'markdown', '--max-savings', '0']);
    assert.match(md.out, /The saving could not be checked/);
    // The same unrelated Dockerfile without the check is still not an error.
    assert.equal((await run([wasteful, '-f', unrelated])).code, 0);
    // The checks that do not depend on the Dockerfile are unchanged.
    assert.equal((await run([wasteful, '-f', unrelated, '--max-size', '1MB'])).code, 0);

    // No Dockerfile at all: the same rule (the library call, since the CLI picks up ./Dockerfile of its working directory).
    const { analyze } = await import('../engine/pipeline.js');
    const { buildReport } = await import('../engine/report.js');
    const { bytesToSource } = await import('./helpers/source.js');
    const { report: bare } = buildReport(await analyze({ source: bytesToSource((await wastefulImage()).tar, { name: 'image.tar' }) }), { now: new Date(0) });
    assert.equal(bare.alignment.status, 'no-dockerfile');
    const bareGate = evaluateGates(bare, { maxSavings: 0 })[0];
    assert.deepEqual([bareGate.ok, bareGate.actual], [false, null]);
    assert.match(bareGate.message, /the savings cannot be checked: no Dockerfile was given/);
    assert.match(bare.headline.text, /The saving could not be checked: no Dockerfile was given/);

    // Nothing hidden: nothing to save, so a mismatched or missing Dockerfile passes.
    const plain = await buildImage({
      repoTags: ['test/plain:1'],
      layers: [tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 }))],
      history: [{ created: '2026-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' }],
    });
    const plainTar = join(dir, 'plain.tar');
    await writeFile(plainTar, plain.tar);
    const clean = await run([plainTar, '-f', unrelated, '--max-savings', '0', '--format', 'json']);
    assert.equal(clean.code, 0, clean.err);
    assert.notEqual(JSON.parse(clean.out).alignment.status, 'aligned');
    assert.deepEqual(JSON.parse(clean.out).checks.map((c) => [c.gate, c.ok, c.actual]), [['max-savings', true, 0]]);
    assert.match(JSON.parse(clean.out).headline.text, /No risk-free saving was found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cli: the savings check judges the report it is given: alignment and hidden bytes decide', () => {
  const base = { totals: { contentBytes: 1 }, headline: { safeBytes: 0 } };
  const gate = (alignment, waste, limits = { maxSavings: 0 }) => evaluateGates({ ...base, alignment, waste }, limits)[0];
  const hidden = { total: 100, byScope: null };
  assert.equal(gate({ status: 'aligned', editedLines: [] }, hidden).ok, true);
  assert.equal(gate({ status: 'partial', editedLines: [] }, hidden).ok, true, 'build variables expanded: still trustworthy');
  assert.equal(gate({ status: 'partial', editedLines: [3] }, hidden).ok, false);
  assert.equal(gate({ status: 'mismatch' }, hidden).ok, false);
  assert.equal(gate({ status: 'no-dockerfile' }, hidden).ok, false);
  assert.equal(gate({ status: 'mismatch' }, { total: 0, byScope: null }).ok, true, 'nothing hidden, nothing to save');
  assert.equal(gate({ status: 'mismatch' }, { total: 900, byScope: { user: 0, baseByUser: 0, base: 900 } }).ok, true, 'only the base image hides bytes');
  assert.equal(gate({ status: 'mismatch' }, { total: 900, byScope: { user: 0, baseByUser: 50, base: 850 } }).ok, false);
  // A measured saving over the limit fails with its own message, aligned or not.
  const over = evaluateGates({ ...base, headline: { safeBytes: 10 }, alignment: { status: 'mismatch' }, waste: hidden }, { maxSavings: 0 })[0];
  assert.deepEqual([over.ok, over.actual], [false, 10]);
  assert.match(over.message, /can be removed with no change in behaviour/);
});

test('cli: renderers show every recommendation with its saving and trade-off', async (t) => {
  if (!isNode) t.skip('Node only');
  const { analyze } = await import('../engine/pipeline.js');
  const { buildReport } = await import('../engine/report.js');
  const { bytesToSource } = await import('./helpers/source.js');
  const built = await wastefulImage();
  const result = await analyze({ source: bytesToSource(built.tar, { name: 'image.tar' }), dockerfile: DOCKERFILE });
  const { report } = buildReport(result, { now: new Date(0), toolVersion: '9.9.9' });
  const gates = evaluateGates(report, { maxSavings: 0 });
  const text = renderText(report, { gates });
  const markdown = renderMarkdown(report, { gates });
  for (const r of report.recommendations) {
    assert.ok(text.includes(r.title), `text has ${r.id}`);
    assert.ok(markdown.includes(md(r.title)), `markdown has ${r.id}`);
    if (r.breakage) assert.ok(text.includes(r.breakage) && markdown.includes(md(r.breakage)), `${r.id} trade-off is shown`);
  }
  assert.ok(!text.includes('\u001b['), 'no colour unless asked');
  assert.match(text, /\+ && rm -rf \/var\/lib\/apt\/lists\/\*/);
  assert.match(markdown, /```diff\n/);
  assert.match(markdown, /❌/);
  assert.match(text, /Where your layers' bytes come from/);
  assert.match(markdown, /Where your layers' bytes come from/);
  assert.ok(renderMarkdown(report, { gates, maxLength: 1500 }).length <= 1500, 'a length limit is kept');
  assert.match(renderMarkdown(report, { gates, maxLength: 1500 }), /shortened to fit/);
  assert.match(text, /FAIL/);
  assert.equal(renderGithub(report, {}).split('\n').filter(Boolean).length, report.recommendations.length);
  assert.equal(JSON.parse(renderSarif(report, {})).runs[0].tool.driver.version, '9.9.9');

  // The text shows the rule name --ignore takes, not only the id.
  for (const r of report.recommendations) assert.ok(text.includes(`${r.id} ${r.rule}`), `text names ${r.id} as ${r.rule}`);

  // A failed check is a SARIF error result with a rule entry; a passing one adds nothing.
  const failing = evaluateGates(report, { maxSize: 1, maxSavings: 1e12 });
  assert.deepEqual(failing.map((g) => g.ok), [false, true]);
  const sarif = JSON.parse(renderSarif(report, { gates: failing }));
  const checks = sarif.runs[0].results.filter((r) => r.ruleId.startsWith('check/'));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].ruleId, 'check/max-size');
  assert.equal(checks[0].level, 'error');
  assert.match(checks[0].message.text, /max-size/);
  assert.match(checks[0].message.text, /measured .*limit /);
  assert.equal(checks[0].locations[0].physicalLocation.region.startLine, 1);
  assert.equal(sarif.runs[0].tool.driver.rules[checks[0].ruleIndex].id, 'check/max-size');
  for (const r of sarif.runs[0].results) assert.equal(sarif.runs[0].tool.driver.rules[r.ruleIndex].id, r.ruleId);
  const passing = JSON.parse(renderSarif(report, { gates: evaluateGates(report, { maxSize: 1e12 }) }));
  assert.equal(passing.runs[0].results.filter((r) => r.ruleId.startsWith('check/')).length, 0);
  assert.equal(passing.runs[0].results.length, report.recommendations.length);
});

test('action.yml: every unquoted value is a plain scalar a YAML parser reads as one string', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile, access } = await import('node:fs/promises');
  const root = new URL('../', import.meta.url);
  const lines = (await readFile(new URL('action.yml', root), 'utf8')).split('\n');
  assert.ok(lines.length > 20);
  for (const [i, line] of lines.entries()) {
    const m = /^\s*[A-Za-z][\w-]*:\s+(.+)$/.exec(line);
    if (!m || /^["'|>]/.test(m[1])) continue;
    // `: ` starts a mapping and ` #` a comment inside a plain scalar: the runner rejects the file or drops text.
    assert.ok(!/: |:$| #/.test(m[1]), `action.yml:${i + 1} needs quotes: ${m[1]}`);
  }
  const main = /^\s*main:\s+(\S+)$/m.exec(lines.join('\n'));
  assert.ok(main, 'runs.main is set');
  await access(new URL(main[1], root));
});

test('cli: --fix writes nothing when the .dockerignore it has to extend cannot be read', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import('node:fs/promises');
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
  try {
    // COPY . brought .git along: the review-level fix adds it to .dockerignore, and the safe ones rewrite the Dockerfile.
    const text = DOCKERFILE;
    await writeFile(join(dir, 'image.tar'), (await wastefulImage({ git: true })).tar);
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(dockerfile, text);
    const args = [join(dir, 'image.tar'), '-f', dockerfile, '--fix', '--fix-level', 'review'];

    await mkdir(join(dir, '.dockerignore'));
    const broken = await run(args);
    assert.equal(broken.code, 2, broken.out + broken.err);
    assert.match(broken.err, /\.dockerignore/);
    assert.equal(await readFile(dockerfile, 'utf8'), text, 'the Dockerfile is as it was');

    // The same run with a readable .dockerignore does apply the fix.
    await rm(join(dir, '.dockerignore'), { recursive: true });
    const ok = await run(args);
    assert.equal(ok.code, 0, ok.err);
    assert.match(await readFile(join(dir, '.dockerignore'), 'utf8'), /\*\*\/\.git/);
    assert.match(ok.out, /predicted saving/);
    assert.notEqual(await readFile(dockerfile, 'utf8'), text, 'the same run does rewrite the Dockerfile');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: supervised --fix --fix-level review names the real .dockerignore, never the staging directory', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const dir = await mkdtemp(join(tmpdir(), 'ws-'));
  try {
    await writeFile(join(dir, 'image.tar'), (await wastefulImage({ git: true })).tar);
    await writeFile(join(dir, 'Dockerfile'), DOCKERFILE);
    const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [bin, 'image.tar', '-f', 'Dockerfile', '--fix', '--fix-level', 'review'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stderr.on('data', (d) => { out += d; });
      c.on('close', (code) => resolve({ code, out }));
    });
    assert.equal(r.code, 0, r.out);
    const note = r.out.split('\n').find((l) => /added \*\*\/\.git/.test(l));
    assert.ok(note, r.out);
    // reslim names the file as it really is (on Windows the long form of an 8.3 temp path).
    const { realpathSync } = await import('node:fs');
    assert.ok(note.includes(join(realpathSync.native(dir), '.dockerignore')), note);
    assert.ok(!r.out.includes('/reslim-'), r.out);
    assert.match(await readFile(join(dir, '.dockerignore'), 'utf8'), /\*\*\/\.git/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: --pull-base says when a base image was not pulled, and the text it carries is escaped', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { chmod, mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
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
  // A `docker` that has no image and fails every pull with a line an attacker could have chosen.
  const bin = join(dir, 'bin');
  const hostile = '::error::pwned @someone <img src=x onerror=alert(1)> [x](https://evil.example) #123';
  await (await import('node:fs/promises')).mkdir(bin);
  await writeFile(join(bin, 'docker'), `#!/bin/sh
case "$1" in
  --version) echo 'Docker version 0'; exit 0 ;;
  pull) echo 'trying' >&2; echo '${hostile}' >&2; exit 1 ;;
esac
echo 'Error: No such image' >&2; exit 1
`);
  await chmod(join(bin, 'docker'), 0o755);
  const savedPath = process.env.PATH;
  try {
    process.env.PATH = `${bin}:${savedPath}`;
    const image = join(dir, 'image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    const withFrom = async (from) => {
      const f = join(dir, 'Dockerfile');
      await writeFile(f, DOCKERFILE.replace('FROM testbase:1', from));
      return f;
    };
    const warnings = (report) => report.warnings.filter((w) => w.code.startsWith('BASE_PULL_'));

    // Refused: the registry is an IP address, and the Dockerfile (not --base) named it.
    let f = await withFrom('FROM 10.0.0.5:5000/x:1');
    const refused = await run([image, '-f', f, '--pull-base', '--format', 'json']);
    assert.equal(refused.code, 0, refused.err);
    const refusedReport = JSON.parse(refused.out);
    assert.deepEqual(warnings(refusedReport).map((w) => [w.code, w.severity, w.module]), [['BASE_PULL_REFUSED', 'warn', 'cli']]);
    assert.match(warnings(refusedReport)[0].message, /10\.0\.0\.5:5000\/x:1 was not pulled: its registry 10\.0\.0\.5:5000 is a local or private address/);
    assert.match((await run([image, '-f', f, '--pull-base'])).out, /BASE_PULL_REFUSED: --pull-base: 10\.0\.0\.5:5000\/x:1 was not pulled/);

    // Without --pull-base, nothing is said about a pull.
    assert.deepEqual(warnings(JSON.parse((await run([image, '-f', f, '--format', 'json'])).out)), []);

    // Failed: a public registry, an engine that errors; its last stderr line is in the warning.
    f = await withFrom('FROM registry.example/x:1');
    const failedJson = await run([image, '-f', f, '--pull-base', '--format', 'json']);
    assert.equal(failedJson.code, 0, failedJson.err);
    const failedReport = JSON.parse(failedJson.out);
    assert.deepEqual(warnings(failedReport).map((w) => w.code), ['BASE_PULL_FAILED']);
    assert.ok(warnings(failedReport)[0].message.includes('docker pull registry.example/x:1 failed: '));

    // The schema accepts the new warnings (report-schema.test.js validates the full report).
    const schema = JSON.parse(await readFile(new URL('../schemas/report.v1.schema.json', import.meta.url), 'utf8'));
    assert.equal(schema.$defs.warning.properties.code.type, 'string');

    // The stderr line reaches no output as markup, a mention, a link or a workflow command.
    const text = await run([image, '-f', f, '--pull-base']);
    assert.match(text.out, /BASE_PULL_FAILED: /);
    assert.ok(!/^\s*::/m.test(text.out), 'no workflow command at a line start of the text report');
    for (const format of ['markdown', 'github']) {
      const r = await run([image, '-f', f, '--pull-base', '--format', format]);
      assert.equal(r.code, 0, r.err);
      // The github format is annotations for the Dockerfile's lines: it carries no report warnings at all.
      if (format === 'markdown') assert.match(r.out, /BASE\\_PULL\\_FAILED/);
      assert.ok(!r.out.includes('<img'), `${format}: no raw HTML`);
      assert.ok(!/@someone/.test(r.out), `${format}: no live mention`);
      assert.ok(!/^::error::/m.test(r.out), `${format}: no workflow command at a line start`);
      assert.ok(!r.out.includes('https://evil.example'), `${format}: no live link`);
      assert.ok(!/(?<!\\)#123/.test(r.out), `${format}: no issue link`);
    }
    const sarif = await run([image, '-f', f, '--pull-base', '--format', 'sarif']);
    assert.equal(sarif.code, 0, sarif.err);
    assert.equal(JSON.parse(sarif.out).version, '2.1.0');

    // --base names the image on purpose: when it still cannot be inspected the error says why.
    const base = await run([image, '-f', f, '--base', 'registry.example/x:1', '--pull-base']);
    assert.equal(base.code, 2, base.out + base.err);
    assert.match(base.err, /--base registry\.example\/x:1: not a file and not an image docker can inspect \(--pull-base: docker pull registry\.example\/x:1 failed: /);
    assert.ok(!/^::error::/m.test(base.err), 'no workflow command on stderr');
  } finally {
    process.env.PATH = savedPath;
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: markdown appended to the job summary is rendered within the summary limit, in bytes', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { main, markdownForSummary, SUMMARY_BYTES } = await import('../cli/main.mjs');
  const { SUMMARY_LIMIT } = await import('../cli/host.mjs');
  assert.ok(SUMMARY_BYTES <= 900_000 && SUMMARY_BYTES < SUMMARY_LIMIT);
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  const saved = process.env.GITHUB_STEP_SUMMARY;
  const run = async (args) => {
    let out = '';
    let err = '';
    const code = await main(args, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  };
  try {
    const image = join(dir, 'image.tar');
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(image, (await wastefulImage()).tar);
    await writeFile(dockerfile, DOCKERFILE);

    // The run itself: the summary is appended to (never replaced) and is within the limit.
    const summary = join(dir, 'summary.md');
    await writeFile(summary, 'earlier step\n');
    process.env.GITHUB_STEP_SUMMARY = summary;
    const r = await run([image, '-f', dockerfile, '--markdown', summary]);
    assert.equal(r.code, 0, r.err);
    const written = await readFile(summary, 'utf8');
    assert.ok(written.startsWith('earlier step\n'));
    assert.ok(Buffer.byteLength(written) <= SUMMARY_LIMIT);
    assert.ok(written.includes(MARKDOWN_MARKER));

    // The limit is applied: a small one drops detail sections, then falls back to a one-line note.
    const jsonPath = join(dir, 'r.json');
    assert.equal((await run([image, '-f', dockerfile, '--json', jsonPath])).code, 0);
    const report = JSON.parse(await readFile(jsonPath, 'utf8'));
    const full = renderMarkdown(report, {});
    for (const limit of [full.length - 1, Math.floor(full.length / 2), 1200, 300].filter((n) => n < full.length)) {
      const text = markdownForSummary((maxLength) => renderMarkdown(report, { maxLength }), limit);
      assert.ok(Buffer.byteLength(text) <= Math.max(limit, 200), `${limit}: ${Buffer.byteLength(text)} bytes`);
      assert.ok(text.length < full.length, `${limit}: shortened`);
    }
    // Characters are counted in bytes: text of three-byte characters is rendered again, shorter, until it fits.
    const wide = (maxLength) => `${'日'.repeat(Math.min(maxLength, 1000))}`;
    assert.ok(Buffer.byteLength(markdownForSummary(wide, 900)) <= 900);
    assert.equal(markdownForSummary((n) => 'x'.repeat(Math.min(n, 50)), 100).length, 50);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = saved;
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: a file that is not a Dockerfile is an input error (exit 2); a Dockerfile that matches nothing fails --max-savings', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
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
  try {
    const image = join(dir, 'image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    // Prose that happens to start a line with "from", a file with no instruction at all, an empty file.
    for (const [name, text] of [
      ['README.md', '# Title\n\nSome words.\nfrom what `docker images` shows, which differs.\n'],
      ['script.sh', '#!/bin/sh\necho hi\n'],
      ['empty', ''],
      ['args-only', 'ARG X=1\nRUN true\n'],
    ]) {
      const file = join(dir, name);
      await writeFile(file, text);
      const r = await run([image, '-f', file, '--max-savings', '0']);
      assert.equal(r.code, 2, `${name}: ${r.err}`);
      assert.ok(r.err.includes(`${file}: not a Dockerfile (no FROM instruction)`), `${name}: ${r.err}`);
      assert.equal(r.out, '');
    }
    // A real Dockerfile with a FROM but none of the image's instructions says nothing about it: mismatch, never aligned.
    const bare = join(dir, 'Dockerfile');
    await writeFile(bare, 'FROM testbase:1\nENV A=1\n');
    const r = await run([image, '-f', bare, '--max-savings', '0', '--format', 'json']);
    assert.equal(r.code, 1, r.err);
    const report = JSON.parse(r.out);
    assert.equal(report.alignment.status, 'mismatch');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: input errors say what to do next (directory as image, missing image, --timeout)', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { chmod, mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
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
  const savedPath = process.env.PATH;
  const savedCwd = process.cwd();
  try {
    // A directory is not "no such file".
    await mkdir(join(dir, 'some-dir'));
    const d = await run([`${join(dir, 'some-dir')}/`]);
    assert.equal(d.code, 2);
    assert.match(d.err, /some-dir\/: is a directory, not a `docker save` archive/);
    assert.ok(!/no such file/.test(d.err));
    const gone = await run([join(dir, 'gone.tar')]);
    assert.equal(gone.code, 2);
    assert.match(gone.err, /gone\.tar: no such file/);
    if (process.platform !== 'win32') {
      const dev = await run(['/dev/null']);
      assert.deepEqual([dev.code, /\/dev\/null: not a regular file/.test(dev.err)], [2, true], dev.err);
    }

    // An image the engine does not have.
    const bin = join(dir, 'bin');
    await mkdir(bin);
    await writeFile(join(bin, 'docker'), '#!/bin/sh\n[ "$1" = --version ] && { echo "Docker version 0"; exit 0; }\necho "Error response from daemon: No such image: myapp:nope" >&2\nexit 1\n');
    await chmod(join(bin, 'docker'), 0o755);
    process.env.PATH = `${bin}:${savedPath}`;
    const missing = await run(['myapp:nope']);
    assert.equal(missing.code, 2);
    assert.match(missing.err, /docker save myapp:nope failed: .*No such image: myapp:nope; build or pull it first, or pass a `docker save` archive/);
    assert.equal(missing.err.trim().split('\n').length, 1);
    process.env.PATH = savedPath;

    // --timeout: an archive on stdin that never arrives.
    const child = spawn(process.execPath, [join(savedCwd, 'bin/reslim.mjs'), '-', '--timeout', '1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 3);
    assert.match(err, /stopped after 1 s without a result \(--timeout\); raise --timeout for a large image, or 0 for no limit\. Nothing was checked\./);
    assert.match(err, /hostile/);
  } finally {
    process.env.PATH = savedPath;
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: --fix writes neither the .dockerignore nor the Dockerfile when the host refuses the Dockerfile, and the run finishes (FIX_REFUSED)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { run } = await import('../cli/main.mjs');
  const { RefusedEdit, localHost } = await import('../cli/host.mjs');
  const { makePlan } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    await writeFile(join(dir, 'image.tar'), (await wastefulImage({ git: true })).tar);
    const dockerfile = join(dir, 'Dockerfile');
    await writeFile(dockerfile, DOCKERFILE);
    const o = readOptions([join(dir, 'image.tar'), '-f', dockerfile, '--fix', '--fix-level', 'review', '--json', join(dir, 'report.json')]);
    const plan = await makePlan(o, { cwd: dir, workdir: dir });
    // The Dockerfile changes on disk once the analysis has read it: the host refuses the fix made from the old one.
    const changed = DOCKERFILE.replace('install -y curl', 'install -y wget');
    const real = localHost(plan);
    const calls = [];
    const host = {
      ...real,
      check: async (kind, text) => {
        calls.push(`check ${kind}`);
        if (kind === 'fix') await writeFile(dockerfile, changed);
        return real.check(kind, text);
      },
      write: async (kind, text) => {
        calls.push(`write ${kind}`);
        return real.write(kind, text);
      },
    };
    let err = '';
    let out = '';
    const code = await run(plan, { stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } }, host);
    // Not an internal error: the analysis is whole, and the exit code is what the checks say (none here).
    assert.equal(code, 0, err);
    assert.doesNotMatch(err, /internal error/);
    assert.match(err, /^reslim: the fix was not written: refused to write the fixed Dockerfile: it is not a change reslim's fixes make \(/m);
    assert.deepEqual(calls, ['check fix', 'write json'], 'nothing written once a check fails');
    assert.ok(!existsSync(join(dir, '.dockerignore')), '.dockerignore is not written');
    assert.equal(await readFile(dockerfile, 'utf8'), changed);
    assert.match(out, /FIX_REFUSED/);
    assert.doesNotMatch(out, /Fixed /);
    const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'));
    const refusal = report.warnings.filter((w) => w.code === 'FIX_REFUSED');
    assert.equal(refusal.length, 1);
    assert.equal(refusal[0].severity, 'warn');
    assert.equal(refusal[0].module, 'cli');
    assert.match(refusal[0].details.reason, /^refused to write the fixed Dockerfile: /);
    assert.equal(refusal[0].message, `The fix was not written: ${refusal[0].details.reason}.`);
    assert.deepEqual(report.fix.applied, []);
    assert.equal(report.fix.changed, false);
    assert.ok(report.fix.skipped.some((s) => s.reason === 'the fix was not written (FIX_REFUSED)'), JSON.stringify(report.fix));

    // A check that fails, with --max-size: still the checks' exit code, 1.
    await writeFile(dockerfile, DOCKERFILE);
    const strict = await makePlan(readOptions([join(dir, 'image.tar'), '-f', dockerfile, '--fix', '--max-size', '1']), { cwd: dir, workdir: dir });
    const realStrict = localHost(strict);
    let strictErr = '';
    const refuse = { ...realStrict, write: async (kind, text) => {
      if (kind === 'fix') throw new RefusedEdit('refused to write the fixed Dockerfile: forced');
      return realStrict.write(kind, text);
    } };
    assert.equal(await run(strict, { stdout: { write: () => {} }, stderr: { write: (s) => { strictErr += s; } } }, refuse), 1, strictErr);
    assert.match(strictErr, /reslim: the fix was not written: refused to write the fixed Dockerfile: forced\n/);
    assert.equal(await readFile(dockerfile, 'utf8'), DOCKERFILE);

    // A write that fails for any other reason (the disk, permissions) is still an error the run ends on.
    const broken = { ...realStrict, write: async (kind) => {
      if (kind === 'fix') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    } };
    let brokenErr = '';
    const again = await makePlan(readOptions([join(dir, 'image.tar'), '-f', dockerfile, '--fix']), { cwd: dir, workdir: dir });
    assert.equal(await run(again, { stdout: { write: () => {} }, stderr: { write: (s) => { brokenErr += s; } } }, { ...localHost(again), write: broken.write }), 3);
    assert.match(brokenErr, /internal error\n.*EACCES/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

test('cli: an interrupted run exits 130 for SIGINT and 143 for SIGTERM', async (t) => {
  if (!isNode || process.platform === 'win32') t.skip('Node on a POSIX system only');
  const { spawn } = await import('node:child_process');
  const main = new URL('../cli/main.mjs', import.meta.url).href;
  // An archive on stdin that never arrives keeps main waiting; "ready" once its handlers are in place.
  const script = `const { main } = await import(${JSON.stringify(main)});
const before = process.listenerCount('SIGTERM');
const at = setInterval(() => { if (process.listenerCount('SIGTERM') > before) { clearInterval(at); process.stdout.write('ready\\n'); } }, 5);
await main(['-'], { stdout: { write: () => {} }, stderr: { write: () => {} } });`;
  for (const [signal, want] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    child.stdout.on('data', (c) => { if (String(c).includes('ready')) child.kill(signal); });
    const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    const [code, sig] = await new Promise((resolve) => child.on('close', (c, s) => resolve([c, s])));
    clearTimeout(killer);
    assert.deepEqual([code, sig], [want, null], `${signal}: ${err}`);
  }
}, { timeoutMs: 60_000 });

test('cli: a refused fix crosses the process channel as a RefusedEdit; other refusals and failures stay what they were', async (t) => {
  if (!isNode) t.skip('Node only');
  const { spawn } = await import('node:child_process');
  const { InputError } = await import('../cli/acquire.mjs');
  const { RefusedEdit, serve } = await import('../cli/host.mjs');
  const host = new URL('../cli/host.mjs', import.meta.url).href;
  // The analysis side: asks for each write, and prints what each one rejected with.
  const script = `const { RefusedEdit, remoteHost } = await import(${JSON.stringify(host)});
const { InputError } = await import(${JSON.stringify(new URL('../cli/acquire.mjs', import.meta.url).href)});
const h = remoteHost();
for (const kind of ['fix', 'dockerignore', 'json']) {
  await h.write(kind, 'x').then(() => console.log(kind, 'written'), (e) => console.log(kind, e.name, e instanceof RefusedEdit, e instanceof InputError, e.message));
}
process.disconnect();`;
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  serve(proc, /** @type {any} */ ({
    write: async (kind) => {
      if (kind === 'fix') throw new RefusedEdit('refused to write the fixed Dockerfile: forced');
      if (kind === 'dockerignore') throw new InputError('this run does not write .dockerignore');
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    },
  }));
  let out = '';
  let err = '';
  proc.stdout.on('data', (c) => { out += c; });
  proc.stderr.on('data', (c) => { err += c; });
  const code = await new Promise((resolve) => proc.on('close', resolve));
  assert.equal(code, 0, err);
  assert.deepEqual(out.trim().split('\n'), [
    'fix RefusedEdit true false refused to write the fixed Dockerfile: forced',
    'dockerignore Error false true this run does not write .dockerignore',
    'json Error false false EACCES: permission denied',
  ]);
}, { timeoutMs: 30_000 });

test('cli: a FROM that a line continuation joins to the instruction before it is named in the input error', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { main } = await import('../cli/main.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'reslim-test-'));
  try {
    const image = join(dir, 'image.tar');
    await writeFile(image, (await wastefulImage()).tar);
    for (const [name, text, why] of [
      ['arg', 'ARG V=1 \\\nFROM testbase:1\nRUN true\n', 'line 2 starts with FROM, but the \\ that ends line 1 makes it part of the instruction on line 1'],
      ['comment', 'RUN echo hi \\\n# a note\n\nFROM testbase:1\n', 'line 4 starts with FROM, but the \\ that ends line 1 makes it part of the instruction on line 1'],
      ['from', 'FROM testbase:1 \\\n  FROM other:2\n', 'line 2 starts with FROM, but the \\ that ends line 1 makes it part of the instruction on line 1'],
      ['backtick', '# escape=`\nARG V=1 `\nFROM testbase:1\n', 'line 3 starts with FROM, but the ` that ends line 2 makes it part of the instruction on line 2'],
      // A FROM in a heredoc's body is no continuation: the plain message.
      ['heredoc', 'RUN <<EOF\nFROM testbase:1\nEOF\n', null],
    ]) {
      const file = join(dir, name);
      await writeFile(file, text);
      let err = '';
      const code = await main([image, '-f', file], { stdout: { write: () => {} }, stderr: { write: (s) => { err += s; } } });
      assert.equal(code, 2, `${name}: ${err}`);
      assert.ok(err.includes(`${file}: not a Dockerfile (no FROM instruction${why === null ? ')' : `: ${why})`}`), `${name}: ${err}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });
