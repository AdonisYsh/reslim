// engine/rules.js and engine/report.js on the committed fixtures: which rules
// fire (fixtures/expected/*.json), the invariants every report must hold, and
// that every proposed rewrite is what the edit module verified.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadExpected, readText } from './env.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { applyAll } from '../engine/dockerfile-edit.js';
import { analyze, analyzeIndex } from '../engine/pipeline.js';
import { buildReport } from '../engine/report.js';
import { RULE_ORDER, fmt, runRules } from '../engine/rules.js';
import { loadImage } from './helpers/fixture-pipeline.js';
import { bytesToSource } from './helpers/source.js';
import { buildIndex } from './helpers/synthetic-image.js';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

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
    // `reviewOnly`: may fire, but never at the safe level (what an already-clean Dockerfile still leaves: the package manager's logs).
    for (const rule of expected.reviewOnly ?? []) {
      assert.ok(report.recommendations.filter((r) => r.rule === rule).every((r) => r.level === 'review' && !r.autoFix), `${rule} only at review`);
    }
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
      // Safe means: exact, verified rewrite, no stated breakage (unless every byte is counted under another rewrite).
      if (r.tier === 1 && r.countsTowardTotal) {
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

test('rules: fixture a rewrite is the fix a-fixed was built with, plus the package logs, to the byte', async () => {
  const { report, result } = await analyzed('a');
  const r = report.recommendations.find((x) => x.rule === 'clean-apt-same-run');
  const lists = 'RUN apt-get update \\\n && apt-get install -y build-essential \\\n && apt-get install -y curl \\\n && apt-get install -y git \\\n && rm -rf /var/lib/apt/lists/*';
  // a-fixed is the same Dockerfile with the first line added: the apt logs the RUN also leaves go in the same rewrite.
  const logs = '\n && rm -rf /var/log/alternatives.log /var/log/apt/eipp.log.xz /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log';
  assert.equal(r.rewrite.replacement, lists.replace(/\/\*$/, '/* \\') + logs);
  const junk = r.claims.map((c) => result.ctx.junk.find((j) => j.id === c.id));
  const logBytes = junk.find((j) => j.category === 'logs').bytes;
  const a = (await loadImage('a')).index.layers.reduce((s, l) => s + l.contentBytes, 0);
  const fixed = (await loadImage('a-fixed')).index.layers.reduce((s, l) => s + l.contentBytes, 0);
  assert.equal(a - fixed, r.prediction.bytes - logBytes, 'the real image shrank by the lists; the logs are the new part');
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

// ---------------------------------------------------------------- synthetic images

const DEBIAN_BASE = "# debian.sh --arch 'amd64' out/ 'bookworm' '@1787529600'";
const ALPINE_BASE = 'ADD alpine-minirootfs-3.24.1-x86_64.tar.gz / # buildkit';

/**
 * A base layer plus one RUN layer, analyzed and run through the rules. `files`: [layer, path, type, size];
 * `after`: instructions that follow the RUN in the Dockerfile (they build no layer).
 */
async function synthetic({ base = DEBIAN_BASE, from = 'debian:bookworm', files, run, after = '' }) {
  const index = buildIndex({ layers: 2, files });
  index.history = [
    { index: 0, created: null, createdBy: base, emptyLayer: false, comment: null, layer: 0 },
    { index: 1, created: null, createdBy: `RUN /bin/sh -c ${run} # buildkit`, emptyLayer: false, comment: 'buildkit.dockerfile.v0', layer: 1 },
  ];
  const dockerfile = `FROM ${from}\nRUN ${run}\n${after}`;
  const result = await analyzeIndex(index, { dockerfile });
  return { result, junk: result.ctx.junk, ...buildReport(result, { now: new Date(0) }) };
}

const appended = (r) => r.rewrite.replacement.split('\n').join(' ');

test('rules: apt logs alone (lists already cleaned) are a review item, removed by name in that RUN, to the byte', async () => {
  const run = 'apt-get update && apt-get install -y jq && rm -rf /var/lib/apt/lists/*';
  const { report, ops } = await synthetic({
    run,
    files: [
      [0, 'usr/bin/base', 'file', 1_000_000],
      [1, 'var/log/apt/history.log', 'file', 2_000],
      [1, 'var/log/apt/term.log', 'file', 100_000],
      [1, 'var/log/apt/eipp.log.xz', 'file', 9_581],
      [1, 'var/log/dpkg.log', 'file', 30_000],
      [1, 'usr/bin/jq', 'file', 5_000],
    ],
  });
  const r = report.recommendations.find((x) => x.rule === 'clean-apt-same-run');
  assert.ok(r, 'the logs get a recommendation');
  assert.equal(r.level, 'review');
  assert.equal(r.autoFix, false, 'never applied by default');
  assert.equal(report.headline.safeBytes, 0, 'and not counted as a safe saving');
  assert.ok(r.breakage, 'it names its trade-off');
  assert.equal(r.prediction.kind, 'exact');
  assert.equal(r.prediction.bytes, 141_581);
  assert.ok(ops.has(r.id));
  assert.equal(r.rewrite.replacement,
    `RUN ${run} \\\n && rm -rf /var/log/apt/eipp.log.xz /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log`);
  assert.equal(r.claims.length, 1);
  assert.equal(r.claims[0].bytes, 141_581);
  assert.ok(r.evidence.some((e) => /package manager logs/.test(e)));
});

test('rules: the logs join the lists cleanup in one recommendation, and a log the base has is said so', async () => {
  const { report } = await synthetic({
    run: 'apt-get update && apt-get install -y jq',
    files: [
      [0, 'var/log/dpkg.log', 'file', 400],
      [1, 'var/lib/apt/lists/deb.debian.org_dists_bookworm_InRelease', 'file', 150_000],
      [1, 'var/log/dpkg.log', 'file', 30_400],
      [1, 'usr/bin/jq', 'file', 5_000],
    ],
  });
  const apt = report.recommendations.filter((x) => x.rule === 'clean-apt-same-run');
  assert.equal(apt.length, 1);
  assert.equal(apt[0].level, 'safe', 'the logs ride along with the lists cleanup');
  assert.equal(apt[0].autoFix, true);
  assert.equal(apt[0].breakage, null);
  assert.equal(report.headline.safeBytes, 180_400);
  assert.equal(apt[0].prediction.bytes, 180_400);
  assert.ok(apt[0].rewrite.replacement.endsWith(' && rm -rf /var/lib/apt/lists/* \\\n && rm -rf /var/log/dpkg.log'), apt[0].rewrite.replacement);
  assert.ok(apt[0].evidence.some((e) => /also in an earlier layer/.test(e)), 'the earlier copy is named');
});

test('rules: logs are left alone when a later instruction names them or the layer holds other logs', async () => {
  const files = [
    [0, 'usr/bin/base', 'file', 1_000_000],
    [1, 'var/log/apt/term.log', 'file', 100_000],
    [1, 'usr/bin/jq', 'file', 5_000],
  ];
  const run = 'apt-get update && apt-get install -y jq && rm -rf /var/lib/apt/lists/*';
  const read = await synthetic({ run, files, after: 'COPY --from=0 /var/log/apt/term.log /build.log\n' });
  assert.ok(!read.report.recommendations.some((x) => x.rule === 'clean-apt-same-run'), 'a later COPY of /var/log');
  const other = await synthetic({ run, files: [...files.slice(0, 3), [1, 'var/log/myapp/app.log', 'file', 50_000]] });
  assert.ok(!other.report.recommendations.some((x) => x.rule === 'clean-apt-same-run'), 'a log of another program');
  const plain = await synthetic({ run, files });
  assert.ok(plain.report.recommendations.some((x) => x.rule === 'clean-apt-same-run'), 'control: without them it fires');
});

test('rules: the apk log is removed in the RUN that wrote it', async () => {
  const run = 'apk add --no-cache jq';
  const { report } = await synthetic({
    base: ALPINE_BASE, from: 'alpine:3.20', run,
    files: [
      [0, 'bin/busybox', 'file', 800_000],
      [1, 'var/log/apk.log', 'file', 15_084],
      [1, 'usr/bin/jq', 'file', 300_000],
    ],
  });
  const r = report.recommendations.find((x) => x.rule === 'clean-apk-cache');
  // 15,084 B is under the 16 KiB floor of a safe rule; it stays because it is over 1% of this small image.
  assert.ok(r, 'the apk log gets a recommendation');
  assert.equal(r.level, 'review', 'the log alone is a review item');
  assert.equal(r.prediction.bytes, 15_084);
  assert.equal(r.rewrite.replacement, `RUN ${run} \\\n && rm -rf /var/log/apk.log`);
});

test('rules: dnf and yum logs are removed with the metadata cache', async () => {
  const run = 'dnf install -y jq';
  const { report } = await synthetic({
    base: 'ADD rootfs.tar.xz / # buildkit', from: 'fedora:40', run,
    files: [
      [0, 'usr/bin/base', 'file', 1_000_000],
      [1, 'var/cache/dnf/fedora-abc/repodata/primary.xml.gz', 'file', 400_000],
      [1, 'var/log/dnf.log', 'file', 20_000],
      [1, 'var/log/dnf.rpm.log', 'file', 5_000],
      [1, 'var/log/hawkey.log', 'file', 1_000],
    ],
  });
  // hawkey.log is not on the list: the layer's logs are not all the package manager's, so none are taken.
  const r = report.recommendations.find((x) => x.rule === 'clean-rpm-cache');
  assert.ok(r);
  assert.equal(r.prediction.bytes, 400_000);
  const ok = await synthetic({
    base: 'ADD rootfs.tar.xz / # buildkit', from: 'fedora:40', run,
    files: [
      [0, 'usr/bin/base', 'file', 1_000_000],
      [1, 'var/cache/dnf/fedora-abc/repodata/primary.xml.gz', 'file', 400_000],
      [1, 'var/log/dnf.log', 'file', 20_000],
      [1, 'var/log/dnf.rpm.log', 'file', 5_000],
    ],
  });
  const r2 = ok.report.recommendations.find((x) => x.rule === 'clean-rpm-cache');
  assert.equal(r2.prediction.bytes, 425_000);
  assert.ok(appended(r2).includes('rm -rf /var/log/dnf.log /var/log/dnf.rpm.log'));
  assert.equal(r2.level, 'safe', 'with the cache cleanup the logs are safe too');
});

test('rules: remove-pycache starts its find at the bytecode the RUN wrote, not above the base image\'s', async () => {
  const run = 'pip install flask';
  const pyc = (dir, name) => `${dir}/__pycache__/${name}.cpython-312.pyc`;
  const site = 'usr/local/lib/python3.12/site-packages';
  const files = [
    [0, 'usr/local/bin/python3', 'file', 5_000_000],
    [0, pyc('usr/local/lib/python3.12', 'os'), 'file', 40_000],
    [0, pyc(`${site}/pip`, '__init__'), 'file', 30_000],
    [1, `${site}/flask/__init__.py`, 'file', 3_000],
    [1, pyc(`${site}/flask`, '__init__'), 'file', 600_000],
    [1, pyc(`${site}/flask/json`, 'provider'), 'file', 500_000],
    [1, pyc(`${site}/click`, 'core'), 'file', 400_000],
  ];
  const { report, ops } = await synthetic({ from: 'python:3.12', run, files, base: 'CMD ["python3"]' });
  const r = report.recommendations.find((x) => x.rule === 'remove-pycache');
  assert.ok(r, 'fires');
  assert.equal(r.prediction.bytes, 1_500_000);
  assert.equal(r.rewrite.replacement.split('\n').filter((l) => /find /.test(l)).length, 2);
  const text = r.rewrite.replacement;
  // The base ships bytecode in site-packages (pip) and in python3.12: neither is a find root.
  assert.ok(text.includes(`find /${site}/flask -name __pycache__ -type d -prune -exec rm -rf {} +`));
  assert.ok(text.includes(`find /${site}/click -name __pycache__ -type d -prune -exec rm -rf {} +`));
  assert.ok(!/find \/usr\/local\/lib\/python3\.12 /.test(text));
  assert.ok(!new RegExp(`find /${site} `).test(text));
  assert.ok(!text.includes(`${site}/pip`));
  assert.ok(ops.has(r.id));
});

test('rules: remove-pycache over a base without bytecode is one find over site-packages', async () => {
  const site = 'usr/local/lib/python3.12/site-packages';
  const { report } = await synthetic({
    from: 'python:3.12', run: 'pip install flask', base: 'CMD ["python3"]',
    files: [
      [0, 'usr/local/bin/python3', 'file', 5_000_000],
      [1, `${site}/flask/__pycache__/__init__.cpython-312.pyc`, 'file', 600_000],
      [1, `${site}/click/__pycache__/core.cpython-312.pyc`, 'file', 500_000],
    ],
  });
  const r = report.recommendations.find((x) => x.rule === 'remove-pycache');
  assert.ok(r);
  assert.equal(r.rewrite.replacement, `RUN pip install flask \\\n && find /${site} -name __pycache__ -type d -prune -exec rm -rf {} +`);
});

test('rules: remove-pycache gives no rewrite when the base holds bytecode in the same __pycache__', async () => {
  const site = 'usr/local/lib/python3.12/site-packages';
  const { report } = await synthetic({
    from: 'python:3.12', run: 'pip install flask', base: 'CMD ["python3"]',
    files: [
      [0, `${site}/flask/__pycache__/old.cpython-312.pyc`, 'file', 1_000],
      [1, `${site}/flask/__pycache__/__init__.cpython-312.pyc`, 'file', 2_000_000],
    ],
  });
  const r = report.recommendations.find((x) => x.rule === 'remove-pycache');
  assert.ok(r);
  assert.equal(r.rewrite, null);
  assert.ok(r.evidence.some((e) => /No automatic rewrite: an earlier layer holds bytecode in the same __pycache__/.test(e)));
});

// ---------------------------------------------------------------- images built layer by layer

const BUILDKIT = 'buildkit.dockerfile.v0';

/**
 * An image of a base layer (/bin/sh) and one layer per step, analyzed (hashes included) and
 * reported. `steps`: [created_by, (b: TarBuilder) => void | null for a step without a layer].
 */
async function imaged(dockerfile, steps, config = {}) {
  const tar = (fn) => {
    const tb = new TarBuilder({ format: 'pax' });
    fn(tb);
    return tb.bytes();
  };
  const image = await buildImage({
    layers: [tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })), ...steps.filter(([, fn]) => fn !== null).map(([, fn]) => tar(fn))],
    history: [
      { created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      ...steps.map(([by, fn]) => ({ created_by: `${by} # buildkit`, comment: BUILDKIT, ...(fn === null ? { empty_layer: true } : {}) })),
    ],
    config,
  });
  const result = await analyze({ source: bytesToSource(image.tar), dockerfile });
  assert.equal(result.ctx.alignment.status, 'aligned');
  const built = buildReport(result, { now: new Date(0) });
  const of = (rule) => built.report.recommendations.filter((r) => r.rule === rule);
  return { result, ...built, of };
}

const PASSWD = 'root:x:0:0:root:/root:/bin/sh\napp:x:1000:1000::/home/app:/bin/sh\n';
const GROUP = 'root:x:0:\napp:x:1000:\n';
const BIG = 'B'.repeat(2_000_000);
const useradd = (b) => b.dir('etc/').file('etc/passwd', PASSWD).file('etc/group', GROUP).dir('home/app/', { uid: 1000, gid: 1000 });
const copied = (b) => b.dir('app/').file('app/big.bin', BIG);
const chowned = (uid, gid) => (b) => b.dir('app/', { uid, gid }).file('app/big.bin', BIG, { uid, gid });

test('rules: after a clone only a directory named exactly .git (.svn, .hg, .bzr) is removed', async () => {
  const OBJECT = 'G'.repeat(200_000);
  const clone = async (run, files) => {
    const built = await imaged(`FROM debian:12\nRUN ${run}\n`, [[`RUN /bin/sh -c ${run}`, (b) => {
      for (const [path, text] of files) b.file(path, text);
    }]]);
    return { built, recs: built.of('dockerignore-git') };
  };
  // A repository cloned into a directory whose own name ends in .git: that directory is the project.
  const named = await clone('git clone https://example.com/r.git /srv/repo.git', [
    ['srv/repo.git/.git/HEAD', 'ref: refs/heads/main\n'], ['srv/repo.git/.git/objects/pack/p.pack', OBJECT], ['srv/repo.git/main.go', 'package main\n'],
    ['opt/x.git/file', OBJECT]]);
  assert.equal(named.recs.length, 1);
  assert.deepEqual(named.built.ops.get(named.recs[0].id), [{ op: 'append', ins: 1, command: 'rm -rf /srv/repo.git/.git' }]);
  assert.equal(named.recs[0].rewrites[0].replacement, 'RUN git clone https://example.com/r.git /srv/repo.git \\\n && rm -rf /srv/repo.git/.git');
  // A directory only named like one (x.git, .gitx) holds no metadata: nothing to report, nothing removed.
  const none = await clone('git clone https://example.com/r.git /opt/x.git', [['opt/x.git/file', OBJECT], ['opt/x.git/.gitx/y', OBJECT]]);
  assert.deepEqual(none.recs, []);
  // A RUN the shell refuses (an empty command) is reported, with no edit: --fix would be refused.
  const broken = await clone('git clone https://example.com/r.git /srv/app && ; true', [['srv/app/.git/objects/pack/p.pack', OBJECT]]);
  assert.equal(broken.recs.length, 1);
  assert.equal(broken.recs[0].rewrite, null);
  assert.ok(!broken.built.ops.has(broken.recs[0].id));
});

test('rules: COPY --chown keeps a name only where the COPY can look it up as the chown did', async () => {
  // The user is created after the COPY: at the COPY the name is not in /etc/passwd yet.
  const late = await imaged('FROM debian:12\nCOPY big.bin /app/big.bin\nRUN useradd -m app\nRUN chown -R app:app /app\n', [
    ['COPY big.bin /app/big.bin', copied], ['RUN /bin/sh -c useradd -m app', useradd], ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [r] = late.of('copy-chown');
  assert.ok(r, 'the double copy is reported');
  assert.equal(r.rewrite, null);
  assert.equal(r.level, 'review');
  assert.ok(!late.ops.has(r.id));
  assert.ok(r.evidence.some((e) => /No automatic rewrite: the owner app:app is a name, and line 3 changes \/etc\/passwd or \/etc\/group after the COPY/.test(e)), r.evidence.join(' / '));

  // Created before the COPY: the name means the same user at both steps.
  const early = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied], ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [s] = early.of('copy-chown');
  assert.equal(s.level, 'safe');
  assert.equal(s.rewrites[0].replacement, 'COPY --chown=app:app big.bin /app/big.bin\nRUN chown app:app /app');

  // A numeric owner is not looked up: what withholds the rewrite is only the step between.
  const numeric = await imaged('FROM debian:12\nCOPY big.bin /app/big.bin\nRUN useradd -m app\nRUN chown -R 1000:1000 /app\n', [
    ['COPY big.bin /app/big.bin', copied], ['RUN /bin/sh -c useradd -m app', useradd], ['RUN /bin/sh -c chown -R 1000:1000 /app', chowned(1000, 1000)]]);
  const [n] = numeric.of('copy-chown');
  assert.equal(n.level, 'review');
  assert.ok(n.evidence.some((e) => /No automatic rewrite: line 3 between the COPY and the chown on line 4 would see the files with another owner/.test(e)), n.evidence.join(' / '));

  // `chown app` leaves the group; `COPY --chown=app` would set it too.
  const bare = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nRUN chown -R app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied], ['RUN /bin/sh -c chown -R app /app', chowned(1000, 0)]]);
  const [g] = bare.of('copy-chown');
  assert.equal(g.rewrite, null);
  assert.ok(g.evidence.some((e) => /the chown names no group/.test(e)), g.evidence.join(' / '));
});

test('rules: COPY --chown is a rewrite only when the chown directly follows the COPY', async () => {
  // A step between reads the owner the COPY gave: git refuses a repository owned by another
  // user ("dubious ownership"); with COPY --chown it would see app instead of root.
  const git = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nRUN git -C /app rev-parse HEAD > /etc/rev\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied],
    ['RUN /bin/sh -c git -C /app rev-parse HEAD > /etc/rev', (b) => b.file('etc/rev', 'abc\n')],
    ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [r] = git.of('copy-chown');
  assert.ok(r, 'the double copy is still reported');
  assert.equal(r.level, 'review');
  assert.equal(r.autoFix, false);
  assert.equal(r.rewrite, null);
  assert.ok(!git.ops.has(r.id), 'no edit --fix could apply');
  assert.match(r.breakage, /dubious ownership/);
  assert.ok(r.evidence.some((e) => /No automatic rewrite: line 4 between the COPY and the chown on line 5 would see the files with another owner/.test(e)), r.evidence.join(' / '));
  assert.equal(git.report.headline.safeBytes, 0);

  // Instructions that run nothing and write nothing (ENV, LABEL, …) do not separate them.
  const env = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nENV GIT_DIR=/app/.git\nLABEL a=b\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied], ['ENV GIT_DIR=/app/.git', null], ['LABEL a=b', null],
    ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [e] = env.of('copy-chown');
  assert.equal(e.level, 'safe');
  assert.equal(e.breakage, null);
  assert.equal(e.rewrites[0].replacement, 'COPY --chown=app:app big.bin /app/big.bin\nENV GIT_DIR=/app/.git\nLABEL a=b\nRUN chown app:app /app');

  // An owner the chown takes from an ENV between is not moved to the COPY.
  const named = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nENV OWNER=app:app\nRUN chown -R $OWNER /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied], ['ENV OWNER=app:app', null],
    ['RUN /bin/sh -c chown -R $OWNER /app', chowned(1000, 1000)]]);
  assert.equal(named.of('copy-chown')[0].rewrite, null);

  // A WORKDIR is a step: it creates its directory (here one that exists, so no layer) before the chown.
  const wd = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nWORKDIR /app\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied], ['WORKDIR /app', null],
    ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [w] = wd.of('copy-chown');
  assert.equal(w.level, 'review');
  assert.equal(w.rewrite, null);
  assert.ok(w.evidence.some((x) => /No automatic rewrite: line 4 between the COPY and the chown on line 5/.test(x)), w.evidence.join(' / '));

  // Two COPYs the chown re-owns, then the chown: both get the flag.
  const both = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY big.bin /app/big.bin\nCOPY more.bin /app/more.bin\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY big.bin /app/big.bin', copied],
    ['COPY more.bin /app/more.bin', (b) => b.file('app/more.bin', BIG)],
    ['RUN /bin/sh -c chown -R app:app /app', (b) => chowned(1000, 1000)(b).file('app/more.bin', BIG, { uid: 1000, gid: 1000 })]]);
  const [t] = both.of('copy-chown');
  assert.equal(t.level, 'safe');
  assert.equal(t.rewrites[0].replacement, 'COPY --chown=app:app big.bin /app/big.bin\nCOPY --chown=app:app more.bin /app/more.bin\nRUN chown app:app /app');

  // COPY --from directly before the chown stays a rewrite.
  const from = await imaged('FROM debian:12\nRUN useradd -m app\nCOPY --from=builder:1 /out/big.bin /app/big.bin\nRUN chown -R app:app /app\n', [
    ['RUN /bin/sh -c useradd -m app', useradd], ['COPY /out/big.bin /app/big.bin', copied], ['RUN /bin/sh -c chown -R app:app /app', chowned(1000, 1000)]]);
  const [f] = from.of('copy-chown');
  assert.equal(f.level, 'safe');
  assert.equal(f.breakage, null);
  assert.equal(f.rewrites[0].replacement, 'COPY --chown=app:app --from=builder:1 /out/big.bin /app/big.bin\nRUN chown app:app /app');
});

test('rules: reorder-instructions names each manifest by its path in the build context', async () => {
  const svc = (b) => b.dir('app/').dir('app/svc/').file('app/svc/requirements.txt', 'flask\n').file('app/svc/app.py', 'print(1)\n');
  const install = (b) => b.file('usr/local/lib/python3.12/site-packages/flask/__init__.py', 'f');
  const reorder = async (dockerfile, run, copy = svc) => {
    const lines = dockerfile.split('\n');
    const steps = [['WORKDIR /app', (b) => b.dir('app/')], [lines[2], copy], [`RUN /bin/sh -c ${run}`, install]];
    return (await imaged(`${dockerfile}\n`, steps)).of('reorder-instructions')[0];
  };
  // The install runs in /app/svc: the manifest is svc/requirements.txt, and it goes to /app/svc/.
  const cd = await reorder('FROM python:3.12\nWORKDIR /app\nCOPY . /app/\nRUN cd /app/svc && pip install -r requirements.txt',
    'cd /app/svc && pip install -r requirements.txt');
  assert.equal(cd.rewrite.replacement, 'COPY svc/requirements.txt /app/svc/\nRUN cd /app/svc && pip install -r requirements.txt\nCOPY . /app/');
  // A relative cd from the WORKDIR, and a relative destination.
  const rel = await reorder('FROM python:3.12\nWORKDIR /app\nCOPY . .\nRUN cd svc && pip install -r requirements.txt', 'cd svc && pip install -r requirements.txt');
  assert.equal(rel.rewrite.replacement, 'COPY svc/requirements.txt ./svc/\nRUN cd svc && pip install -r requirements.txt\nCOPY . .');
  // The install reads /app/requirements.txt, which the context does not have (only svc/requirements.txt): no rewrite.
  const root = await reorder('FROM python:3.12\nWORKDIR /app\nCOPY . /app/\nRUN pip install -r requirements.txt', 'pip install -r requirements.txt');
  assert.ok(root, 'still reported');
  assert.equal(root.rewrite, null);
  assert.ok(root.evidence.some((e) => /No automatic rewrite: line 3 brought in no requirements\.txt from the build context/.test(e)), root.evidence.join(' / '));
  // A cd whose failure is ignored leaves the directory unknown.
  const maybe = await reorder('FROM python:3.12\nWORKDIR /app\nCOPY . /app/\nRUN cd /app/svc || true; pip install -r requirements.txt',
    'cd /app/svc || true; pip install -r requirements.txt');
  assert.equal(maybe.rewrite, null);
  assert.ok(maybe.evidence.some((e) => /the directory the install on line 4 runs in is not known/.test(e)), maybe.evidence.join(' / '));
  // Outside the COPY's destination.
  const out = await reorder('FROM python:3.12\nWORKDIR /app\nCOPY . /app/\nRUN cd /srv && pip install -r requirements.txt', 'cd /srv && pip install -r requirements.txt');
  assert.equal(out.rewrite, null);
  assert.ok(out.evidence.some((e) => /reads \/srv\/requirements\.txt, which is not under the COPY's destination \/app/.test(e)), out.evidence.join(' / '));
});

test('rules: --no-cache-dir is the pip fix only when every pip of the RUN is an install it reaches', async () => {
  const files = [[0, 'usr/local/bin/python3', 'file', 5_000_000], [1, 'root/.cache/pip/http-v2/a/b/c', 'file', 2_000_000]];
  const pip = async (run) => (await synthetic({ from: 'python:3.12', base: 'CMD ["python3"]', run, files })).report.recommendations
    .find((x) => x.rule === 'pip-no-cache-dir');
  const plain = await pip('pip install flask');
  assert.equal(plain.rewrite.replacement, 'RUN pip install --no-cache-dir flask');
  assert.equal(plain.level, 'safe');
  for (const run of ['pip install flask && pip wheel -w /wheels foo', 'pip download -d /d foo && pip install flask',
    'pip install flask && python -m build', 'pip install flask && ./install.sh', 'pip install flask && pipenv install']) {
    const r = await pip(run);
    assert.equal(r.rewrite.replacement, `RUN ${run} \\\n && rm -rf /root/.cache/pip`, run);
    assert.equal(r.prediction.bytes, 2_000_000);
  }
});

test('rules: the npm cache is a review item when the image starts with npx or npm', async () => {
  const steps = [['RUN /bin/sh -c npm ci', (b) => b.file('root/.npm/_cacache/content-v2/sha512/aa/x', 'C'.repeat(2_000_000)).file('app/index.js', 'x')]];
  const served = await imaged('FROM node:22\nRUN npm ci\n', steps, { config: { Cmd: ['npx', 'serve', 'dist'] } });
  const [r] = served.of('cache-mount');
  assert.equal(r.level, 'review');
  assert.match(r.breakage, /starts with `npx`, which reads this cache at run time/);
  const shell = await imaged('FROM node:22\nRUN npm ci\n', steps, { config: { Cmd: ['sh', '-c', 'npm start'] } });
  assert.equal(shell.of('cache-mount')[0].level, 'review');
  // node itself never reads ~/.npm.
  const node = await imaged('FROM node:22\nRUN npm ci\n', steps, { config: { Cmd: ['node', 'index.js'] } });
  assert.equal(node.of('cache-mount')[0].level, 'safe');
});

test('rules: remove-docs removes what the RUN added, not the documentation the base image has', async () => {
  const run = 'apt-get install -y x';
  const { report } = await synthetic({
    run,
    files: [
      [0, 'usr/bin/base', 'file', 1_000_000],
      [0, 'usr/share/man/man5', 'dir', 0],
      [0, 'usr/share/man/man5/a.5.gz', 'file', 1_000],
      [0, 'usr/share/man/man1', 'dir', 0],
      [0, 'usr/share/doc/base/copyright', 'file', 100],
      [1, 'usr/share/man/man1/x.1.gz', 'file', 3_000_000],
      [1, 'usr/share/man/man8/y.8.gz', 'file', 200_000],
      [1, 'usr/share/doc/x/README', 'file', 1_000_000],
      [1, 'usr/share/doc/x/changelog.gz', 'file', 50_000],
      [1, 'usr/share/locale/fr/LC_MESSAGES/x.mo', 'file', 500_000],
      [1, 'usr/bin/x', 'file', 10_000],
    ],
  });
  const r = report.recommendations.find((x) => x.rule === 'remove-docs');
  assert.ok(r);
  assert.equal(r.prediction.bytes, 4_750_000);
  assert.equal(r.rewrite.replacement,
    `RUN ${run} \\\n && rm -rf /usr/share/locale/* /usr/share/doc/x /usr/share/man/man1/x.1.gz /usr/share/man/man8`);
  assert.ok(!/\/usr\/share\/(?:man|doc)\/\*/.test(r.rewrite.replacement), 'no root of the base image is emptied');
});

test('rules: reorder-instructions does not move the COPY past a WORKDIR (or any other non-RUN)', async () => {
  const app = (b) => b.dir('app/').file('app/requirements.txt', 'flask\n').file('app/app.py', 'print(1)\n');
  const install = (b) => b.file('usr/local/lib/python3.12/site-packages/flask/__init__.py', 'f');
  const moved = await imaged('FROM python:3.12\nWORKDIR /app\nCOPY . .\nWORKDIR /srv\nRUN cd /app && pip install -r requirements.txt\n', [
    ['WORKDIR /app', (b) => b.dir('app/')], ['COPY . .', app], ['WORKDIR /srv', (b) => b.dir('srv/')],
    ['RUN /bin/sh -c cd /app && pip install -r requirements.txt', install]]);
  const [r] = moved.of('reorder-instructions');
  assert.ok(r, 'still reported');
  assert.equal(r.rewrite, null);
  assert.ok(r.evidence.some((e) => /No automatic rewrite: a WORKDIR instruction sits between them \(line 4\)/.test(e)), r.evidence.join(' / '));
  const plain = await imaged('FROM python:3.12\nWORKDIR /app\nCOPY . .\nRUN pip install -r requirements.txt\n', [
    ['WORKDIR /app', (b) => b.dir('app/')], ['COPY . .', app], ['RUN /bin/sh -c pip install -r requirements.txt', install]]);
  assert.equal(plain.of('reorder-instructions')[0].rewrite.replacement, 'COPY requirements.txt ./\nRUN pip install -r requirements.txt\nCOPY . .');
});

test('rules: a finding inside a cache directory is claimed by cache-mount, and the rule it beats is not applied', async () => {
  // pip's cache inside npm's temporary directory: pip-no-cache-dir finds it, and cache-mount removes it with the directory.
  const run = 'npm ci && pip install flask';
  const { report, ops, result } = await synthetic({
    run, from: 'node:22',
    files: [
      [0, 'usr/bin/base', 'file', 1_000_000],
      [1, 'tmp/npm-1/a/index.js', 'file', 2_000_000],
      [1, 'tmp/npm-1/.cache/pip/http-v2/a', 'file', 1_000_000],
    ],
  });
  const mount = report.recommendations.find((x) => x.rule === 'cache-mount');
  const pip = report.recommendations.find((x) => x.rule === 'pip-no-cache-dir');
  assert.equal(mount.prediction.bytes, 3_000_000);
  assert.equal(mount.claims.length, 2, 'the pip cache is a claim, not a byte count beside the claims');
  assert.equal(report.headline.safeBytes, 3_000_000, 'counted once');
  assert.equal(pip.supersededBy, mount.id);
  assert.equal(pip.autoFix, false, 'its bytes are all counted under the cache mount');
  assert.ok(!ops.has(pip.id), '--fix gets no ops for it');
  const sets = report.recommendations.filter((r) => r.level === 'safe' && ops.has(r.id)).map((r) => ({ id: r.id, ops: ops.get(r.id) }));
  const fixed = applyAll(result.ctx.model, sets);
  assert.deepEqual(fixed.applied, [mount.id]);
  assert.ok(!fixed.text.includes('--no-cache-dir'));
});

test('rules: no yarn --production for Yarn 2 and later', async () => {
  const project = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { 'left-pad': '1.3.0' } });
  const steps = (extra) => [
    ['COPY . /app/', (b) => { b.dir('app/').file('app/package.json', project).file('app/yarn.lock', '# lock\n'); extra(b); }],
    ['RUN /bin/sh -c cd /app && yarn install --frozen-lockfile', (b) => b.dir('app/').dir('app/node_modules/')
      .dir('app/node_modules/ms/').file('app/node_modules/ms/package.json', '{"name":"ms","version":"2.1.3"}').file('app/node_modules/ms/index.js', 'm'.repeat(700))
      .dir('app/node_modules/left-pad/').file('app/node_modules/left-pad/package.json', '{"name":"left-pad","version":"1.3.0"}')
      .file('app/node_modules/left-pad/index.js', 'p'.repeat(900))],
  ];
  const df = 'FROM node:22\nCOPY . /app/\nRUN cd /app && yarn install --frozen-lockfile\n';
  const classic = (await imaged(df, steps(() => {}))).of('remove-dev-deps')[0];
  assert.ok(classic, 'the development package is reported');
  assert.equal(classic.rewrite.replacement, 'RUN cd /app && yarn install --production --frozen-lockfile');
  const berry = (await imaged(df, steps((b) => b.file('app/.yarnrc.yml', 'nodeLinker: node-modules\n')))).of('remove-dev-deps')[0];
  assert.equal(berry.rewrite, null);
  assert.ok(berry.evidence.some((e) => /Yarn 2 or later \(\/app\/\.yarnrc\.yml\)/.test(e)), berry.evidence.join(' / '));
});

test('rules: remove-dev-deps has no rewrite when a later step runs a script, or a program whose steps are not shown', async () => {
  const run = async (later) => {
    const df = `FROM node:22\nCOPY . /app/\nRUN cd /app && npm ci\nRUN ${later}\n`;
    const project = JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { ms: '2.1.3' }, devDependencies: { 'left-pad': '1.3.0' } });
    const pkg = (b, n, v) => b.dir(`app/node_modules/${n}/`).file(`app/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: v }))
      .file(`app/node_modules/${n}/index.js`, 'p'.repeat(900));
    const r = (await imaged(df, [
      ['COPY . /app/', (b) => { b.dir('app/').file('app/package.json', project); }],
      ['RUN /bin/sh -c cd /app && npm ci', (b) => { b.dir('app/').dir('app/node_modules/'); pkg(b, 'ms', '2.1.3'); pkg(b, 'left-pad', '1.3.0'); }],
      [`RUN /bin/sh -c ${later}`, (b) => b.file('app/out', 'x')],
    ])).of('remove-dev-deps')[0];
    return r.rewrite === null ? r.evidence.find((e) => /^No automatic rewrite/.test(e)) : 'rewrite';
  };
  for (const later of ['npm run build:prod', 'npm test', 'npm run lint', 'npx tsc', 'make', './build.sh']) assert.match(await run(later), /later build step/, later);
  for (const later of ['npm cache clean --force', 'echo a', 'npm config set x y']) assert.equal(await run(later), 'rewrite', later);
});
