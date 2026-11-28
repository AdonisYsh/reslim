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
async function wastefulImage() {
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
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, { timeoutMs: 60_000 });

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
