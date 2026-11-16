// fixtures/real/scratch.tar is a real `docker save` archive (Docker 29,
// containerd image store, BuildKit; written by fixtures/real/build.sh), read
// here from end to end: OCI layout with a nested index and an attestation
// manifest, gzip layers, digest-ordered blobs. The image is FROM scratch and
// runs nothing, so a rebuild gives the same file sizes.

import { test, assert } from './runner.js';
import { readRepoFile, readText } from './env.js';
import { analyze } from '../engine/pipeline.js';
import { buildReport } from '../engine/report.js';
import { renderMarkdown, renderText } from '../cli/render.mjs';
import { bytesToSource } from './helpers/source.js';

async function analyzed() {
  const tar = await readRepoFile('fixtures/real/scratch.tar');
  const dockerfile = await readText('fixtures/real/scratch.Dockerfile');
  assert.ok(tar !== null && dockerfile !== null, 'the committed archive and its Dockerfile are present');
  const result = await analyze({ source: bytesToSource(tar, { name: 'scratch.tar' }), dockerfile });
  return { result, dockerfile, ...buildReport(result, { now: new Date(0) }) };
}

test('real archive: a docker save of a BuildKit image is read and aligned with its Dockerfile', async (t) => {
  if (typeof crypto === 'undefined' || !crypto.subtle) t.skip('crypto.subtle is unavailable');
  const { result, report, dockerfile } = await analyzed();
  const { index } = result.ctx;
  assert.equal(index.layout, 'oci');
  assert.deepEqual(index.repoTags, ['reslim-fixture/scratch:1']);
  assert.deepEqual([index.architecture, index.os], ['amd64', 'linux']);
  assert.deepEqual(index.layers.map((l) => l.compression), ['gzip', 'gzip', 'gzip'], 'the containerd store saves gzip layers');
  assert.ok(index.layers.every((l) => /^sha256:[0-9a-f]{64}$/.test(l.diffId) && /^sha256:[0-9a-f]{64}$/.test(l.blobDigest)));
  assert.deepEqual(index.history.map((h) => [h.createdBy, h.emptyLayer]), [
    ['WORKDIR /app', false],
    ['COPY . /app # buildkit', false],
    ['COPY override/config.json /app/config.json # buildkit', false],
    ['ENV APP_ENV=production', true],
    ['CMD ["/app/run"]', true],
  ]);

  assert.deepEqual([report.alignment.status, report.alignment.builder, report.alignment.editedLines], ['aligned', 'buildkit', []]);
  assert.deepEqual(report.layers.map((l) => [l.line, l.keyword, l.alignConfidence]), [[3, 'WORKDIR', 'positional'], [4, 'COPY', 'normalized'], [5, 'COPY', 'normalized']]);

  // Sizes: the context files of build.sh, plus the Dockerfile itself (COPY . takes it along).
  const context = 30 + 200 + 260 + 10000 + 21 + 5000 + 6 + new TextEncoder().encode(dockerfile).length;
  assert.deepEqual(report.layers.map((l) => l.contentBytes), [0, context, 260]);
  assert.equal(report.totals.contentBytes, context + 260);
  assert.equal(report.totals.wasteBytes, 200, 'config.json of the first COPY is hidden by the second');
  assert.equal(report.totals.visibleBytes + report.totals.wasteBytes, report.totals.contentBytes);
  assert.equal(report.totals.compressedBytes, index.layers.reduce((s, l) => s + l.blobLength, 0));
  assert.ok(report.totals.compressedBytes > 0 && report.totals.compressedBytes < report.totals.tarBytes);
  assert.deepEqual(report.waste.findings.map((w) => [w.kind, w.bytes, w.storedLine, w.hidingLine, w.files.paths]), [
    ['overwritten', 200, 4, 5, ['/app/config.json']],
  ]);

  // The one piece of advice: .git came along with COPY . (a trade-off, so not "safe").
  assert.deepEqual(report.recommendations.map((r) => [r.rule, r.level, r.prediction]), [
    ['dockerignore-git', 'review', { kind: 'exact', bytes: 5021 }],
  ]);
  assert.equal(report.headline.safeBytes, 0);
  assert.deepEqual(report.attribution.map((a) => [a.line, a.totalBytes]), [[3, 0], [4, context], [5, 260]]);
  assert.match(renderText(report, {}), /reslim-fixture\/scratch:1 {2}linux\/amd64/);
  assert.match(renderMarkdown(report, {}), /\*\*Size\*\* \| 16\.0 kB in 3 layers, \d+ B compressed/);
});

test('real archive: RUN layers of a real build give the safe fixes, and applying them is what the report says', async (t) => {
  if (typeof crypto === 'undefined' || !crypto.subtle) t.skip('crypto.subtle is unavailable');
  const tar = await readRepoFile('fixtures/real/run.tar');
  const dockerfile = await readText('fixtures/real/run.Dockerfile');
  assert.ok(tar !== null && dockerfile !== null, 'the committed archive and its Dockerfile are present');
  const result = await analyze({ source: bytesToSource(tar, { name: 'run.tar' }), dockerfile });
  const { report, ops } = buildReport(result, { now: new Date(0) });

  assert.deepEqual(result.ctx.index.history.map((h) => h.createdBy), [
    'COPY rootfs/ / # buildkit',
    'RUN /bin/sh -c mk /opt/build/blob && mk /var/lib/apt/lists/index # buildkit',
    'RUN /bin/sh -c rm /opt/build/blob # buildkit',
    'COPY app /app # buildkit',
    'CMD ["/bin/sh" "-c" "mk /tmp/ran"]',
  ]);
  assert.deepEqual([report.alignment.status, report.alignment.builder, report.alignment.editedLines], ['aligned', 'buildkit', []]);
  assert.deepEqual(report.layers.map((l) => [l.line, l.keyword, l.alignConfidence]),
    [[4, 'COPY', 'normalized'], [5, 'RUN', 'normalized'], [6, 'RUN', 'normalized'], [7, 'COPY', 'normalized']]);
  // sh.s writes 8192 bytes per `mk`: one file deleted by the next RUN, one left in the apt lists.
  assert.deepEqual(report.layers.map((l) => l.contentBytes).slice(1), [16384, 0, 3000]);
  assert.equal(report.totals.wasteBytes, 8192);
  assert.deepEqual(report.waste.findings.map((w) => [w.kind, w.bytes, w.storedLine, w.hidingLine, w.files.paths]),
    [['deleted', 8192, 5, 6, ['/opt/build/blob']]]);
  assert.deepEqual(report.recommendations.map((r) => [r.rule, r.level, r.autoFix, r.prediction]), [
    ['merge-create-delete', 'safe', true, { kind: 'exact', bytes: 8192 }],
    ['clean-apt-same-run', 'safe', true, { kind: 'exact', bytes: 8192 }],
  ]);
  assert.equal(report.headline.safeBytes, 16384);

  const { applyAll } = await import('../engine/dockerfile-edit.js');
  const fixed = applyAll(result.ctx.model, report.recommendations.map((r) => ({ id: r.id, ops: ops.get(r.id) })));
  assert.deepEqual([fixed.applied, fixed.skipped], [['R1', 'R2'], []]);
  assert.equal(fixed.text, dockerfile.replace(
    'RUN mk /opt/build/blob && mk /var/lib/apt/lists/index\nRUN rm /opt/build/blob\n',
    'RUN mk /opt/build/blob && mk /var/lib/apt/lists/index \\\n && rm -rf /var/lib/apt/lists/* \\\n && rm /opt/build/blob\n',
  ));
});
