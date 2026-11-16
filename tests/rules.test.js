// engine/rules.js and engine/report.js on the committed fixtures: which rules
// fire (fixtures/expected/*.json), the invariants every report must hold, and
// that every proposed rewrite is what the edit module verified.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadExpected, readText } from './env.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { applyAll } from '../engine/dockerfile-edit.js';
import { analyzeIndex } from '../engine/pipeline.js';
import { buildReport } from '../engine/report.js';
import { RULE_ORDER, fmt, runRules } from '../engine/rules.js';
import { loadImage } from './helpers/fixture-pipeline.js';

const DOCKERFILE = { 'a-legacy': 'a' };
const cache = new Map();

async function analyzed(name, dockerfileText) {
  const key = dockerfileText === undefined ? name : null;
  if (key !== null && cache.has(key)) return cache.get(key);
  const promise = (async () => {
    const { index } = await loadImage(name);
    const dockerfile = dockerfileText ?? await readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`);
    const baseInspect = await readText(`fixtures/base-inspect/${name}.json`);
    const result = await analyzeIndex(index, { dockerfile, baseInspect });
    return { result, ...buildReport(result, { now: new Date(0) }) };
  })();
  if (key !== null) cache.set(key, promise);
  return promise;
}

const sum = (xs) => xs.reduce((s, x) => s + x, 0);
// Tier-1 rules that drop to tier 2 when no rewrite could be verified.
const DEMOTABLE = ['merge-create-delete', 'clean-apt-same-run', 'clean-apk-cache', 'pip-no-cache-dir', 'cache-mount', 'copy-chown', 'chown-before-run'];

for (const name of FIXTURE_NAMES) {
  test(`rules: fixture ${name} fires the expected rules and the expected safe saving`, async () => {
    const expected = await loadExpected(name);
    const { report } = await analyzed(name);
    const fired = new Set(report.recommendations.map((r) => r.rule));
    for (const rule of expected.mustRecommend) assert.ok(fired.has(rule), `${rule} must fire`);
    for (const rule of expected.mustNotRecommend) assert.ok(!fired.has(rule), `${rule} must not fire`);
    assert.equal(report.headline.safeBytes, expected.safeBytes, 'safe bytes');
  });

  test(`rules: fixture ${name} report invariants`, async () => {
    const { report, result, ops } = await analyzed(name);
    const { ctx } = result;
    // JSON-safe: a round trip changes nothing.
    assert.deepEqual(JSON.parse(JSON.stringify(report)), report, 'the report survives JSON');
    assert.equal(report.totals.visibleBytes + report.totals.wasteBytes, report.totals.contentBytes, 'visible + hidden = content');

    const findings = new Map([...ctx.waste.map((w) => [`waste/${w.id}`, w]), ...ctx.junk.map((j) => [`junk/${j.id}`, j])]);
    const seen = new Set();
    let last = null;
    for (const r of report.recommendations) {
      assert.ok(RULE_ORDER.includes(r.rule), `${r.rule} is a known rule`);
      assert.equal(r.level, { 1: 'safe', 2: 'review', 3: 'structural' }[r.tier]);
      assert.ok(r.instructions.length > 0 && r.lines.length === r.instructions.length, `${r.id} points at lines`);
      assert.ok(r.evidence.length > 0 && r.evidence.every((e) => typeof e === 'string' && e.length > 0), `${r.id} has evidence`);
      // A recommendation that was never safe by design names its trade-off.
      if (r.tier === 3 || (r.tier === 2 && !DEMOTABLE.includes(r.rule))) {
        assert.ok(typeof r.breakage === 'string' && r.breakage.length > 0, `${r.id} (${r.rule}) names its trade-off`);
      }
      if (r.cache === 'may-slow') assert.ok(r.cacheReason, `${r.id} says why builds may slow`);
      // Safe means: exact, verified rewrite, no stated breakage.
      if (r.tier === 1) {
        assert.equal(r.prediction.kind, 'exact', `${r.id} is exact`);
        assert.ok(r.rewrite !== null && r.autoFix && ops.has(r.id), `${r.id} has a verified rewrite`);
        assert.equal(r.breakage, null, `${r.id} has no trade-off`);
      } else assert.equal(r.autoFix, false);
      // Claims are whole findings, each counted once across the report.
      for (const c of r.claims) {
        const f = findings.get(`${c.source}/${c.id}`);
        assert.ok(f, `${r.id} claims an existing finding`);
        assert.equal(c.bytes, f.bytes, `${r.id} claims the whole finding`);
        assert.ok(!seen.has(`${c.source}/${c.id}`), `${c.source} ${c.id} is claimed once`);
        seen.add(`${c.source}/${c.id}`);
      }
      if (r.prediction.kind === 'exact') assert.equal(r.prediction.bytes, sum(r.claims.map((c) => c.bytes)), `${r.id} exact = its claims`);
      if (r.prediction.kind === 'range') {
        assert.ok(r.prediction.min <= r.prediction.max && r.prediction.max <= sum(r.claims.map((c) => f(findings, c))), `${r.id} range within its claims`);
      }
      for (const rw of r.rewrites) {
        if (rw.file !== 'Dockerfile') continue;
        assert.equal(rw.original, ctx.model.text.split('\n').slice(rw.lineStart - 1, rw.lineEnd).join('\n'), `${r.id} original lines`);
        const lines = ctx.model.text.split('\n');
        lines.splice(rw.lineStart - 1, rw.lineEnd - rw.lineStart + 1, ...rw.replacement.split('\n'));
        const again = parseDockerfile(lines.join('\n'));
        assert.equal(again.issues.filter((i) => i.severity === 'error').length, 0, `${r.id} rewrite parses`);
      }
      if (last !== null) assert.ok(last.tier <= r.tier, 'sorted by tier');
      last = r;
    }
    // The safe total can never exceed what is actually stored in the user's layers.
    assert.ok(report.headline.safeBytes <= (report.totals.user?.contentBytes ?? report.totals.contentBytes), 'safe ≤ user bytes');
    assert.equal(report.headline.safeBytes,
      sum(report.recommendations.filter((r) => r.tier === 1 && r.countsTowardTotal).map((r) => r.prediction.bytes)));

    // All safe rewrites apply together and the result still parses.
    const sets = report.recommendations.filter((r) => r.autoFix).map((r) => ({ id: r.id, ops: ops.get(r.id) }));
    const fixed = applyAll(ctx.model, sets);
    assert.deepEqual(fixed.skipped, [], 'every safe rewrite combines');
    assert.equal(parseDockerfile(fixed.text).issues.filter((i) => i.severity === 'error').length, 0);
  });
}

function f(findings, c) {
  const finding = findings.get(`${c.source}/${c.id}`);
  return finding.bytesMax ?? finding.bytes;
}

test('rules: fixture a rewrite is the fix a-fixed was built with, to the byte', async () => {
  const { report } = await analyzed('a');
  const r = report.recommendations.find((x) => x.rule === 'clean-apt-same-run');
  assert.equal(r.rewrite.replacement, 'RUN apt-get update \\\n && apt-get install -y build-essential \\\n && apt-get install -y curl \\\n && apt-get install -y git \\\n && rm -rf /var/lib/apt/lists/*');
  // a-fixed is the same Dockerfile with that line added; its real content is smaller by exactly the prediction.
  const a = (await loadImage('a')).index.layers.reduce((s, l) => s + l.contentBytes, 0);
  const fixed = (await loadImage('a-fixed')).index.layers.reduce((s, l) => s + l.contentBytes, 0);
  assert.equal(a - fixed, r.prediction.bytes);
});

test('rules: fixture b merges the chown into the RUN and mounts the npm cache, together', async () => {
  const { report, ops, result } = await analyzed('b');
  const safe = report.recommendations.filter((r) => r.autoFix);
  assert.deepEqual(safe.map((r) => r.rule).sort(), ['cache-mount', 'chown-before-run']);
  const fixed = applyAll(result.ctx.model, safe.map((r) => ({ id: r.id, ops: ops.get(r.id) })));
  assert.match(fixed.text, /RUN --mount=type=cache,target=\/root\/\.npm \\\n {4}--mount=type=cache,target=\/tmp\/node-compile-cache \\\n {4}npm ci \\\n && chown -R node:node \/usr\/src\/app\n/);
  // The COPY --chown rewrite is withheld: the chown also re-owns what npm ci created.
  const copy = report.recommendations.find((r) => r.rule === 'copy-chown');
  assert.equal(copy.tier, 2);
  assert.equal(copy.rewrite, null);
  assert.ok(copy.evidence.some((e) => /No automatic rewrite/.test(e)));
});

test('rules: fixture f merges exactly the RUNs between creation and deletion', async () => {
  const { report } = await analyzed('f');
  const [first] = report.recommendations.filter((r) => r.rule === 'merge-create-delete');
  assert.equal(first.rewrite.lineStart, 14);
  assert.equal(first.rewrite.lineEnd, 25);
  assert.equal(first.cache, 'may-slow');
  assert.equal(parseDockerfile(`FROM x\n${first.rewrite.replacement}`).instructions.filter((i) => i.keyword === 'RUN').length, 1);
});

test('rules: a RUN that leaves shell state behind is not merged', async () => {
  const text = (await readText('fixtures/dockerfiles/f.Dockerfile'))
    .replace('RUN rm /tmp/apache-maven.tar.gz', 'RUN  rm /tmp/apache-maven.tar.gz')
    .replace('RUN mkdir -p /opt/maven \\\n && tar', 'RUN cd /opt && mkdir -p /opt/maven \\\n && tar');
  const { report } = await analyzed('f', text);
  const merge = report.recommendations.filter((r) => r.rule === 'merge-create-delete');
  assert.ok(merge.length > 0);
  for (const r of merge) {
    if (r.rewrite !== null) continue;
    assert.equal(r.tier, 2);
    assert.ok(r.evidence.some((e) => /shell state|No automatic rewrite/.test(e)));
  }
  assert.ok(merge.some((r) => r.rewrite === null), 'the stateful span has no rewrite');
});

test('rules: apt lists are not removed when a later RUN installs without apt-get update', async () => {
  const text = `${(await readText('fixtures/dockerfiles/a.Dockerfile')).replace('CMD ["bash"]', '')}RUN apt-get install -y jq\nCMD ["bash"]\n`;
  const { result } = await analyzed('a', text);
  // The extra RUN has no layer, so alignment is partial at best; rules must not offer the unsafe rewrite either way.
  const { recommendations } = runRules(result.ctx);
  const r = recommendations.find((x) => x.rule === 'clean-apt-same-run');
  if (r) {
    assert.equal(r.rewrite, null);
    assert.equal(r.tier, 2);
  }
});

test('rules: no Dockerfile, or one that does not match, gives findings but no recommendations', async () => {
  const { index } = await loadImage('a');
  const none = buildReport(await analyzeIndex(index, {}), { now: new Date(0) }).report;
  assert.equal(none.lineAttribution, false);
  assert.deepEqual(none.recommendations, []);
  assert.ok(none.junk.findings.length > 0);
  assert.equal(none.headline.safeBytes, 0);
  const other = buildReport(await analyzeIndex(index, { dockerfile: await readText('fixtures/dockerfiles/c.Dockerfile') }), { now: new Date(0) }).report;
  assert.deepEqual(other.recommendations, []);
});

test('rules: ignore drops a rule', async () => {
  const { result } = await analyzed('a');
  const { recommendations } = runRules(result.ctx, { ignore: ['clean-apt-same-run'] });
  assert.ok(!recommendations.some((r) => r.rule === 'clean-apt-same-run'));
  assert.ok(recommendations.length > 0);
});

test('rules: the base boundary is read off the alignment when no base inspect is given', async () => {
  for (const name of ['a', 'b', 'd-multistage']) {
    const expected = await loadExpected(name);
    const { index } = await loadImage(name);
    const dockerfile = await readText(`fixtures/dockerfiles/${name}.Dockerfile`);
    const res = await analyzeIndex(index, { dockerfile });
    assert.equal(res.ctx.alignment.baseLayerCount, expected.baseLayerCount, name);
    assert.equal(res.ctx.alignment.baseBoundaryMethod, 'dockerfile-alignment');
    assert.ok(!res.warnings.some((w) => w.code === 'BASE_BOUNDARY_UNKNOWN'));
  }
});

test('rules: fmt uses decimal units', () => {
  assert.equal(fmt(0), '0 B');
  assert.equal(fmt(999), '999 B');
  assert.equal(fmt(1500), '1.5 kB');
  assert.equal(fmt(21564585), '21.6 MB');
  assert.equal(fmt(1400000000), '1.40 GB');
});
