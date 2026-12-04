// align: history entries ↔ Dockerfile instructions.
//
// Fixture assertions read fixtures/expected/<name>.json (hand-verified) and
// fixtures/base-inspect/<name>.json (docker inspect of the base image).
// The tests use engine/base-inspect.js (parseBaseInspect) to read the base image ref.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadIndexDump, readText } from './env.js';
import { align, textMismatch } from '../engine/align.js';
import { parseBaseInspect } from '../engine/base-inspect.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { parseHistoryJson } from '../engine/history-json.js';

const DOCKERFILE = { 'a-legacy': 'a' };

// ---- helpers

async function loadFixture(name) {
  const [index, dockerfile, inspect, expectedText, historyText] = await Promise.all([
    loadIndexDump(name),
    readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`),
    readText(`fixtures/base-inspect/${name}.json`),
    readText(`fixtures/expected/${name}.json`),
    readText(`fixtures/history/${name}.json`),
  ]);
  return {
    index,
    model: parseDockerfile(dockerfile),
    dockerfile,
    baseRef: parseBaseInspect(inspect),
    expected: JSON.parse(expectedText),
    cli: parseHistoryJson(historyText),
  };
}

/**
 * Synthetic ImageIndex from history entries. Each entry: a created_by string
 * (non-empty layer) or { createdBy, empty, comment }. Layer diff IDs are
 * `sha256:L<n>` so a synthetic BaseImageRef can name a prefix of them.
 */
function makeIndex(entries, { comment = 'buildkit.dockerfile.v0', unreconciled = false } = {}) {
  const history = [];
  const layers = [];
  entries.forEach((e, index) => {
    const spec = typeof e === 'string' ? { createdBy: e } : e;
    const emptyLayer = spec.empty === true;
    const entry = {
      index, created: null, createdBy: spec.createdBy, emptyLayer,
      comment: spec.comment === undefined ? comment : spec.comment, layer: null,
    };
    if (!emptyLayer) {
      entry.layer = layers.length;
      layers.push({
        index: layers.length, diffId: `sha256:L${layers.length}`, blobDigest: null, blobPath: '', blobOffset: 0,
        blobLength: 0, compression: 'none', tarBytes: 4096, contentBytes: 1000, fileStart: 0, fileEnd: 0,
        history: index, sizePrecision: 'exact', sizeSource: 'layer-tar',
      });
    }
    history.push(entry);
  });
  if (unreconciled) {
    for (const l of layers) l.history = null;
    for (const h of history) h.layer = null;
  }
  return {
    schemaVersion: 1, sourceKind: 'tar', layout: 'oci', imageId: null, repoTags: [], architecture: null, os: null,
    layers, history, files: [], captured: [], dpkgSummaries: [],
    config: { cmd: null, entrypoint: null, workingDir: null, user: null, env: [] }, warnings: [],
  };
}

function baseRefOf(index, layerCount) {
  return { id: null, repoTags: [], diffIds: index.layers.slice(0, layerCount).map((l) => l.diffId), warnings: [] };
}

/** [confidence, line|null] per history entry, for compact deepEqual assertions. */
function view(alignment, model) {
  return alignment.pairs.map((p) => [p.confidence, p.instruction === null ? null : model.instructions[p.instruction].lineStart]);
}

function codes(alignment) {
  return alignment.warnings.map((w) => w.code);
}

// Alpine-like base: one ADD layer and an empty CMD, both BuildKit.
const ALPINE_BASE = ['ADD alpine-minirootfs-3.24.1-x86_64.tar.gz / # buildkit', { createdBy: 'CMD ["/bin/sh"]', empty: true }];
// Debian-like base: one entry, no builder format at all.
const DEBIAN_BASE = [{ createdBy: "# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'", comment: 'debuerreotype 0.17' }];

// ---- every fixture

for (const name of FIXTURE_NAMES) {
  test(`align fixture ${name}: status, boundary and builder equal expected.json`, async () => {
    const f = await loadFixture(name);
    const a = align(f.index, f.model, f.baseRef);
    assert.equal(a.status, f.expected.alignmentStatus, 'status');
    assert.equal(a.baseHistoryCount, f.expected.baseHistoryCount, 'baseHistoryCount');
    assert.equal(a.baseLayerCount, f.expected.baseLayerCount, 'baseLayerCount');
    assert.equal(a.baseBoundaryMethod, f.expected.baseBoundaryMethod, 'baseBoundaryMethod');
    assert.equal(a.builder, f.expected.builder, 'builder');
    assert.equal(a.finalStage, f.model.stages.find((s) => s.isFinal).index);
    assert.deepEqual(a.unmatchedInstructions, []);
    assert.equal(a.pairs.length, f.index.history.length, 'one pair per history entry');
    a.pairs.forEach((p, i) => {
      assert.equal(p.history, i);
      assert.equal(p.layer, f.index.history[i].layer, `pair ${i} layer`);
      assert.equal(p.confidence === 'base', i < a.baseHistoryCount, `pair ${i} base iff below baseHistoryCount`);
      if (p.confidence === 'base') assert.equal(p.instruction, null);
      else assert.notEqual(p.instruction, null, `pair ${i} has an instruction`);
    });
    // Every layer above the boundary is paired with a final-stage line.
    const final = a.finalStage;
    for (const p of a.pairs) {
      if (p.instruction !== null) assert.equal(f.model.instructions[p.instruction].stage, final, `pair ${p.history} stage`);
    }
    // Every layer-producing instruction of the final stage got a non-empty entry.
    for (const i of f.model.stages[final].instructions) {
      const ins = f.model.instructions[i];
      if (ins.keyword === 'FROM') continue;
      const p = a.pairs.find((x) => x.instruction === i);
      assert.ok(p, `line ${ins.lineStart} paired`);
      assert.equal(p.layer !== null, ins.producesLayer, `line ${ins.lineStart} layer expectation`);
    }
    assert.ok(!codes(a).includes('LAYER_EXPECTATION_MISMATCH'), 'no layer expectation warning');
    assert.ok(!codes(a).includes('BASE_BOUNDARY_UNKNOWN'));
  });

  test(`align fixture ${name}: without base inspect the pairs are the same and the boundary is unknown`, async () => {
    const f = await loadFixture(name);
    const withRef = align(f.index, f.model, f.baseRef);
    const a = align(f.index, f.model, null);
    assert.equal(a.status, withRef.status);
    assert.equal(a.baseHistoryCount, null);
    assert.equal(a.baseLayerCount, null);
    assert.equal(a.baseBoundaryMethod, 'none');
    assert.ok(codes(a).includes('BASE_BOUNDARY_UNKNOWN'));
    assert.deepEqual(view(a, f.model), view(withRef, f.model), 'same confidences and lines');
    for (const p of a.pairs) if (p.confidence === 'base') assert.equal(p.method, 'before-window');
  });

  test(`align fixture ${name}: docker history JSON input aligns like the config history`, async () => {
    const f = await loadFixture(name);
    const fromTar = align(f.index, f.model, null);
    const a = align(f.cli, f.model, f.baseRef);
    assert.equal(a.status, fromTar.status);
    assert.equal(a.baseBoundaryMethod, 'none', 'history-json has no diff IDs, so the inspect cannot be matched');
    assert.equal(a.baseLayerCount, null);
    assert.ok(codes(a).includes('BASE_BOUNDARY_UNKNOWN'));
    assert.ok(!codes(a).includes('BASE_IMAGE_NOT_PREFIX'), 'missing diff IDs are not a wrong base');
    assert.deepEqual(view(a, f.model), view(fromTar, f.model));
  });
}

// ---- specific fixture facts

test('align fixture a-legacy: legacy builder, CMD by position, RUN by text', async () => {
  const f = await loadFixture('a-legacy');
  const a = align(f.index, f.model, f.baseRef);
  assert.equal(a.status, 'aligned');
  assert.equal(a.builder, 'legacy');
  assert.deepEqual(view(a, f.model), [['base', null], ['normalized', 7], ['positional', 12]]);
});

test('align fixture d-multistage: the final stage is chosen and COPY --from matches by text', async () => {
  const f = await loadFixture('d-multistage');
  const a = align(f.index, f.model, f.baseRef);
  assert.equal(a.finalStage, 1);
  const copyFrom = f.model.instructions.find((i) => i.keyword === 'COPY' && i.flags.from === 'build');
  const p = a.pairs.find((x) => x.instruction === copyFrom.index);
  assert.equal(p.confidence, 'normalized');
  assert.equal(p.layer, 4);
  const buildLines = f.model.stages[0].instructions.map((i) => f.model.instructions[i].index);
  assert.ok(a.pairs.every((x) => !buildLines.includes(x.instruction)), 'no build-stage instruction is paired');
  assert.deepEqual(view(a, f.model).slice(9), [
    ['normalized', 15], ['positional', 16], ['positional', 18], ['normalized', 19], ['positional', 21], ['positional', 22],
  ]);
});

test('align fixture f: every |2 … RUN is normalized; the leading ARGs pair by position', async () => {
  const f = await loadFixture('f');
  const a = align(f.index, f.model, f.baseRef);
  const runs = a.pairs.filter((p) => p.instruction !== null && f.model.instructions[p.instruction].keyword === 'RUN');
  assert.equal(runs.length, 6);
  for (const p of runs) assert.equal(p.confidence, 'normalized', `history ${p.history}`);
  assert.deepEqual(view(a, f.model).slice(0, 4), [['base', null], ['base', null], ['positional', 10], ['positional', 11]]);
  assert.equal(a.baseHistoryCount, 2, 'the ARG entries are the Dockerfile\'s, not the base\'s');
});

test('align fixture g: heredocs, exec form and the custom SHELL are normalized; the rest positional', async () => {
  const f = await loadFixture('g');
  const a = align(f.index, f.model, f.baseRef);
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, f.model), [
    ['base', null], ['base', null],
    ['positional', 6],
    ['normalized', 9], ['normalized', 16], ['normalized', 22],
    ['positional', 28],
    ['normalized', 34], ['normalized', 39], ['normalized', 44], ['normalized', 51], ['normalized', 54],
    ['positional', 57], ['normalized', 58], ['normalized', 59],
    ['positional', 63], ['positional', 64],
  ]);
  const shebang = a.pairs.find((p) => p.instruction !== null && f.model.instructions[p.instruction].lineStart === 28);
  assert.match(shebang.note, /shebang/);
  assert.equal(shebang.layer, 4, 'the #! script still owns its layer');
});

test('align fixtures b c d d-multistage: WORKDIR entries pair with WORKDIR lines without a warning', async () => {
  for (const name of ['b', 'c', 'd', 'd-multistage']) {
    const f = await loadFixture(name);
    const a = align(f.index, f.model, f.baseRef);
    const workdirs = f.model.instructions.filter((i) => i.keyword === 'WORKDIR' && i.stage === a.finalStage);
    assert.ok(workdirs.length > 0);
    for (const ins of workdirs) {
      const p = a.pairs.find((x) => x.instruction === ins.index);
      assert.ok(p, `${name} line ${ins.lineStart}`);
      assert.equal(p.confidence, 'positional');
      assert.match(f.index.history[p.history].createdBy, /^WORKDIR /);
      assert.notEqual(p.layer, null, `${name}: WORKDIR produced a layer`);
    }
    assert.ok(!codes(a).includes('LAYER_EXPECTATION_MISMATCH'), name);
  }
});

// ---- an edited Dockerfile (deliberate mismatches)

test('align fixture a: an inserted RUN → mismatch, the original RUN still matches, the new line is unmatched', async () => {
  const f = await loadFixture('a');
  const edited = f.dockerfile.replace('\nCMD ["bash"]', '\nRUN echo inserted after the build\n\nCMD ["bash"]');
  const model = parseDockerfile(edited);
  const inserted = model.instructions.find((i) => i.args.startsWith('echo inserted'));
  const cmd = model.instructions.find((i) => i.keyword === 'CMD');
  for (const ref of [f.baseRef, null]) {
    const a = align(f.index, model, ref);
    assert.equal(a.status, 'mismatch', ref ? 'with base inspect' : 'without');
    // The stretch after the matched RUN holds two instructions and one entry:
    // nothing in it is paired, the CMD included, rather than guessing which line the entry is.
    assert.deepEqual(a.unmatchedInstructions, [inserted.index, cmd.index]);
    assert.deepEqual(view(a, model), [['base', null], ['normalized', 7], ['none', null]]);
    const w = a.warnings.find((x) => x.code === 'ALIGNMENT_MISMATCH');
    assert.ok(w, 'ALIGNMENT_MISMATCH warning');
    assert.deepEqual(w.details.unmatchedInstructions,
      [{ instruction: inserted.index, line: inserted.lineStart }, { instruction: cmd.index, line: cmd.lineStart }]);
    assert.deepEqual(w.details.unmatchedHistory, [2]);
    assert.match(w.message, /2 instructions \(line 12, line 14\) faced 1 history entry/);
  }
});

test('align fixture a: a reworded RUN → partial, matched by order only', async () => {
  const f = await loadFixture('a');
  const edited = f.dockerfile.replace('apt-get install -y git', 'apt-get install -y git vim');
  const model = parseDockerfile(edited);
  for (const ref of [f.baseRef, null]) {
    const a = align(f.index, model, ref);
    assert.equal(a.status, 'partial', ref ? 'with base inspect' : 'without');
    assert.deepEqual(view(a, model), [['base', null], ['positional', 7], ['positional', 12]]);
    assert.equal(a.pairs[1].method, 'order');
    assert.match(a.pairs[1].note, /differs/);
    assert.deepEqual(a.unmatchedInstructions, []);
    const w = a.warnings.find((x) => x.code === 'ALIGNMENT_PARTIAL');
    assert.deepEqual(w.details.pairs, [{ history: 1, instruction: 1 }]);
  }
});

test('align: an instruction deleted after the build → mismatch with the base boundary known', () => {
  // Built from: RUN a / RUN b / RUN c. The Dockerfile now lacks RUN b.
  const index = makeIndex([...ALPINE_BASE,
    'RUN /bin/sh -c echo a # buildkit', 'RUN /bin/sh -c echo b # buildkit', 'RUN /bin/sh -c echo c # buildkit']);
  const model = parseDockerfile('FROM alpine:3.24.1\nRUN echo a\nRUN echo c\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'mismatch');
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['normalized', 2], ['none', null], ['normalized', 3]]);
  assert.deepEqual(a.unmatchedInstructions, []);
  // Without the boundary the leading region absorbs nothing here either: b sits between two anchors.
  const b = align(index, model, null);
  assert.equal(b.status, 'mismatch');
  assert.deepEqual(view(b, model), view(a, model));
});

test('align: instructions reordered after the build → mismatch, never a shifted pair', () => {
  const index = makeIndex([...ALPINE_BASE,
    { createdBy: 'ENV A=1', empty: true }, 'RUN /bin/sh -c echo x # buildkit', 'COPY a /b # buildkit']);
  // The Dockerfile now has COPY before RUN: the anchors cross, so one loses.
  const model = parseDockerfile('FROM alpine:3.24.1\nENV A=1\nCOPY a /b\nRUN echo x\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'mismatch');
  const paired = a.pairs.filter((p) => p.instruction !== null);
  for (const p of paired) {
    const ins = model.instructions[p.instruction];
    if (p.confidence === 'normalized') assert.ok(index.history[p.history].createdBy.startsWith(ins.keyword), 'anchor keyword');
  }
  assert.ok(a.unmatchedInstructions.length >= 1);
  assert.ok(a.pairs.some((p) => p.confidence === 'none'));
  assert.ok(codes(a).includes('ALIGNMENT_MISMATCH'));
});

test('align: known limit — a position-only line added before the first command claims the base\'s empty entry', () => {
  // Built from FROM alpine / RUN echo x. The Dockerfile gained `CMD ["y"]` at
  // the top after the build. The base's own CMD entry is empty and has the
  // same keyword; no layer evidence can tell the two apart, so the pair is
  // accepted. It carries no bytes, so no size is misattributed. The base's own history
  // length (below) is what tells them apart.
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo x # buildkit']);
  const model = parseDockerfile('FROM alpine:3.24.1\nCMD ["y"]\nRUN echo x\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['positional', 2], ['normalized', 3]]);
  assert.equal(a.pairs[1].layer, null, 'the misclaimed entry owns no layer');
  assert.equal(a.baseLayerCount, 1, 'size accounting is unaffected');
  // With the base's history length (2 entries: ADD and CMD) the added line has no entry to claim.
  const exact = align(index, model, { ...baseRefOf(index, 1), historyCount: 2 });
  assert.equal(exact.status, 'mismatch');
  assert.deepEqual(exact.unmatchedInstructions, [1]);
  assert.equal(exact.baseHistoryCount, 2);
  // And the Dockerfile as built aligns, its history boundary exact.
  const builtModel = parseDockerfile('FROM alpine:3.24.1\nRUN echo x\n');
  const built = align(index, builtModel, { ...baseRefOf(index, 1), historyCount: 2 });
  assert.deepEqual([built.status, built.baseHistoryCount], ['aligned', 2]);
  assert.deepEqual(view(built, builtModel), [['base', null], ['base', null], ['normalized', 2]]);
  // A count that contradicts the layers is not believed.
  assert.equal(align(index, builtModel, { ...baseRefOf(index, 1), historyCount: 3 }).status, 'aligned');
  // A *layer-producing* line added before the first command is caught: the
  // entry it would claim is a base layer, below the boundary.
  const model2 = parseDockerfile('FROM alpine:3.24.1\nWORKDIR /w\nRUN echo x\n');
  const b = align(index, model2, baseRefOf(index, 1));
  assert.equal(b.status, 'mismatch');
  assert.deepEqual(b.unmatchedInstructions, [1]);
});

// ---- synthetic cases per requirement

test('align: base-image entries without any Dockerfile instruction are base, not none', () => {
  const index = makeIndex([...DEBIAN_BASE, 'RUN /bin/sh -c apt-get update # buildkit', { createdBy: 'CMD ["bash"]', empty: true }]);
  const model = parseDockerfile('FROM debian:13.6\nRUN apt-get update\nCMD ["bash"]\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['normalized', 2], ['positional', 3]]);
  assert.equal(a.pairs[0].method, 'diff-id-prefix');
  assert.equal(a.baseHistoryCount, 1);
  assert.equal(a.baseLayerCount, 1);
});

test('align: a base image with trailing empty entries keeps them on the base side', () => {
  // node-like base ending in ENTRYPOINT and CMD; the user's Dockerfile starts with WORKDIR.
  const index = makeIndex([...DEBIAN_BASE, 'RUN /bin/sh -c groupadd node # buildkit',
    { createdBy: 'ENTRYPOINT ["docker-entrypoint.sh"]', empty: true }, { createdBy: 'CMD ["node"]', empty: true },
    'WORKDIR /usr/src/app', 'COPY . . # buildkit', { createdBy: 'CMD ["node" "src/server.js"]', empty: true }]);
  const model = parseDockerfile('FROM node\nWORKDIR /usr/src/app\nCOPY . .\nCMD ["node", "src/server.js"]\n');
  const a = align(index, model, baseRefOf(index, 2));
  assert.equal(a.status, 'aligned');
  assert.equal(a.baseHistoryCount, 4);
  assert.equal(a.baseLayerCount, 2);
  assert.deepEqual(view(a, model), [
    ['base', null], ['base', null], ['base', null], ['base', null], ['positional', 2], ['normalized', 3], ['positional', 4],
  ]);
});

test('align: multi-stage — only the final stage is aligned; FROM <stage> lineage is included', () => {
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo base-stage # buildkit',
    'RUN /bin/sh -c echo final # buildkit', { createdBy: 'CMD ["x"]', empty: true }]);
  const model = parseDockerfile([
    'FROM alpine:3.24.1 AS tools', 'RUN echo tools-only', // not in the final image
    'FROM alpine:3.24.1 AS base', 'RUN echo base-stage',
    'FROM base', 'RUN echo final', 'CMD ["x"]', '',
  ].join('\n'));
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.equal(a.finalStage, 2);
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['normalized', 4], ['normalized', 6], ['positional', 7]]);
  // The same image against a Dockerfile whose final stage does not derive from `base`: mismatch.
  const flat = parseDockerfile('FROM alpine:3.24.1 AS build\nRUN echo base-stage\nFROM alpine:3.24.1\nRUN echo final\nCMD ["x"]\n');
  const b = align(index, flat, baseRefOf(index, 1));
  assert.equal(b.status, 'mismatch');
  assert.deepEqual(view(b, flat)[2], ['none', null]);
});

test('align: empty layers (ENV, WORKDIR-less LABEL, USER, EXPOSE) pair by position without layers', () => {
  const index = makeIndex([...ALPINE_BASE,
    { createdBy: 'ENV A=1 B=2', empty: true }, { createdBy: 'LABEL org.example=yes', empty: true },
    'RUN /bin/sh -c echo x # buildkit', { createdBy: 'USER nobody', empty: true }, { createdBy: 'EXPOSE [80/tcp]', empty: true },
    { createdBy: 'CMD ["x"]', empty: true }]);
  const model = parseDockerfile('FROM alpine:3.24.1\nENV A=1 \\\n    B=2\nLABEL org.example=yes\nRUN echo x\nUSER nobody\nEXPOSE 80\nCMD ["x"]\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null],
    ['positional', 2], ['positional', 4], ['normalized', 5], ['positional', 6], ['positional', 7], ['positional', 8]]);
  for (const p of a.pairs.slice(2)) {
    assert.equal(p.layer === null, p.confidence === 'positional');
    if (p.confidence === 'positional') assert.match(p.note, /position only/);
  }
  assert.ok(!codes(a).includes('LAYER_EXPECTATION_MISMATCH'));
});

test('align: legacy COPY file:<hash> is positional; BuildKit COPY is normalized', () => {
  const legacy = makeIndex([...DEBIAN_BASE,
    '/bin/sh -c #(nop) COPY file:d5e01f9ded2658899111c5b8ae11cf0c8ac54b51891d464eb806b666842816ac in /opt/app/hello.txt ',
    '|1 V=1 /bin/sh -c echo x', { createdBy: '/bin/sh -c #(nop)  CMD ["x"]', empty: true }], { comment: null });
  const buildkit = makeIndex([...DEBIAN_BASE, 'COPY hello.txt /opt/app/hello.txt # buildkit',
    'RUN |1 V=1 /bin/sh -c echo x # buildkit', { createdBy: 'CMD ["x"]', empty: true }]);
  const model = parseDockerfile('FROM debian\nARG V=1\nCOPY hello.txt /opt/app/hello.txt\nRUN echo x\nCMD ["x"]\n');
  // The legacy builder records ARG too; here the ARG entry is simply absent → mismatch would be honest.
  // So give both histories an ARG entry.
  legacy.history.splice(1, 0, { index: 1, created: null, createdBy: '/bin/sh -c #(nop)  ARG V=1', emptyLayer: true, comment: null, layer: null });
  buildkit.history.splice(1, 0, { index: 1, created: null, createdBy: 'ARG V=1', emptyLayer: true, comment: 'buildkit.dockerfile.v0', layer: null });
  for (const idx of [legacy, buildkit]) {
    idx.history.forEach((h, i) => { h.index = i; });
    idx.layers.forEach((l) => { l.history = idx.history.findIndex((h) => h.layer === l.index); });
  }
  const l = align(legacy, model, baseRefOf(legacy, 1));
  assert.equal(l.status, 'aligned');
  assert.equal(l.builder, 'legacy');
  assert.deepEqual(view(l, model), [['base', null], ['positional', 2], ['positional', 3], ['normalized', 4], ['positional', 5]]);
  assert.match(l.pairs[2].note, /content hash/);
  const b = align(buildkit, model, baseRefOf(buildkit, 1));
  assert.equal(b.status, 'aligned');
  assert.equal(b.builder, 'buildkit');
  assert.deepEqual(view(b, model), [['base', null], ['positional', 2], ['normalized', 3], ['normalized', 4], ['positional', 5]]);
});

test('align: ARG substitution — the |N prefix is stripped, the Dockerfile keeps $VAR', () => {
  const index = makeIndex([...ALPINE_BASE, { createdBy: 'ARG VERSION=1.2.3', empty: true },
    { createdBy: 'ARG SHA=abc', empty: true },
    'RUN |2 VERSION=1.2.3 SHA=abc /bin/sh -c wget -O /tmp/x "https://example/${VERSION}.tgz" && echo "$SHA" # buildkit']);
  const model = parseDockerfile('FROM alpine:3.24.1\nARG VERSION=1.2.3\nARG SHA=abc\nRUN wget -O /tmp/x "https://example/${VERSION}.tgz" \\\n && echo "$SHA"\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['positional', 2], ['positional', 3], ['normalized', 4]]);
  // An ARG value with a space leaves the prefix ambiguous: honest positional, status partial.
  const spaced = makeIndex([...ALPINE_BASE, { createdBy: 'ARG MSG=hello world', empty: true },
    'RUN |1 MSG=hello world /bin/sh -c echo "$MSG" # buildkit']);
  const m2 = parseDockerfile('FROM alpine:3.24.1\nARG MSG="hello world"\nRUN echo "$MSG"\n');
  const b = align(spaced, m2, baseRefOf(spaced, 1));
  assert.equal(b.status, 'partial');
  assert.deepEqual(view(b, m2), [['base', null], ['base', null], ['positional', 2], ['positional', 3]]);
});

test('align: heredoc and JSON-form RUN match by text; a #! heredoc is positional', () => {
  const index = makeIndex([...ALPINE_BASE,
    'RUN /bin/sh -c set -e\napk add --no-cache curl\n # buildkit',
    'RUN /bin/sh -c cat <<EOF > /etc/app.ini\n[main]\nk=v\nEOF # buildkit',
    'RUN /bin/sh -c /dev/pipes/EOF # buildkit',
    'RUN /usr/bin/env python3 -c print(1) # buildkit',
    'COPY <<EOF /opt/copied.txt # buildkit']);
  const model = parseDockerfile([
    'FROM alpine:3.24.1',
    'RUN <<EOF', 'set -e', 'apk add --no-cache curl', 'EOF',
    'RUN cat <<EOF > /etc/app.ini', '[main]', 'k=v', 'EOF',
    'RUN <<EOF', '#!/bin/sh', 'echo shebang', 'EOF',
    'RUN ["/usr/bin/env", "python3", "-c", "print(1)"]',
    'COPY <<EOF /opt/copied.txt', 'written by COPY', 'EOF', '',
  ].join('\n'));
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null],
    ['normalized', 2], ['normalized', 6], ['positional', 10], ['normalized', 14], ['normalized', 15]]);
});

test('align: a RUN whose entry is empty → LAYER_EXPECTATION_MISMATCH and every later pair keeps its line', () => {
  const index = makeIndex([...ALPINE_BASE,
    'RUN /bin/sh -c echo a # buildkit', { createdBy: 'RUN /bin/sh -c true # buildkit', empty: true },
    'RUN /bin/sh -c echo c # buildkit', 'WORKDIR /app', { createdBy: 'CMD ["x"]', empty: true }]);
  const model = parseDockerfile('FROM alpine:3.24.1\nRUN echo a\nRUN true\nRUN echo c\nWORKDIR /app\nCMD ["x"]\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null],
    ['normalized', 2], ['normalized', 3], ['normalized', 4], ['positional', 5], ['positional', 6]]);
  const w = a.warnings.filter((x) => x.code === 'LAYER_EXPECTATION_MISMATCH');
  assert.equal(w.length, 1);
  assert.deepEqual(w[0].details, { history: 3, instruction: 2 });
  assert.equal(a.pairs[3].layer, null, 'the history decides: no layer');
  assert.equal(a.pairs[4].layer, 2, 'the next RUN keeps its own layer');
  assert.equal(a.pairs[5].layer, 3);
});

test('align: an unrelated base inspect → BASE_IMAGE_NOT_PREFIX and no boundary', () => {
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo x # buildkit']);
  const model = parseDockerfile('FROM alpine:3.24.1\nRUN echo x\n');
  const other = { id: null, repoTags: ['debian:13.6'], diffIds: ['sha256:L0', 'sha256:other'], warnings: [] };
  const a = align(index, model, other);
  assert.equal(a.baseLayerCount, null);
  assert.equal(a.baseHistoryCount, null);
  assert.equal(a.baseBoundaryMethod, 'none');
  const w = a.warnings.find((x) => x.code === 'BASE_IMAGE_NOT_PREFIX');
  assert.deepEqual(w.details, { k: 1, expected: 2 });
  assert.ok(!codes(a).includes('BASE_BOUNDARY_UNKNOWN'));
  assert.equal(a.status, 'aligned', 'text matching still works');
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['normalized', 2]]);
  assert.equal(a.pairs[0].method, 'before-window');
});

test('align: unreconciled history (every LayerInfo.history null) → mismatch', () => {
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo x # buildkit'], { unreconciled: true });
  const model = parseDockerfile('FROM alpine:3.24.1\nRUN echo x\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'mismatch');
  assert.ok(codes(a).includes('HISTORY_UNRECONCILED'));
  for (const p of a.pairs) assert.equal(p.layer, null);
});

test('align: no Dockerfile → no-dockerfile; base pairs only with a boundary', () => {
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo x # buildkit', { createdBy: 'CMD ["x"]', empty: true }]);
  const a = align(index, null, baseRefOf(index, 1));
  assert.equal(a.status, 'no-dockerfile');
  assert.equal(a.finalStage, null);
  assert.equal(a.baseLayerCount, 1);
  assert.equal(a.baseHistoryCount, 2);
  assert.deepEqual(a.pairs.map((p) => p.confidence), ['base', 'base', 'none', 'none']);
  assert.deepEqual(a.unmatchedInstructions, []);
  assert.equal(a.builder, 'buildkit');
  const b = align(index, null, null);
  assert.equal(b.status, 'no-dockerfile');
  assert.deepEqual(b.pairs.map((p) => p.confidence), ['none', 'none', 'none', 'none']);
  assert.equal(b.baseLayerCount, null);
  assert.ok(codes(b).includes('BASE_BOUNDARY_UNKNOWN'));
});

test('align: a truncated history command pairs by order with a note, status partial', () => {
  const cli = parseHistoryJson([
    '{"CreatedBy":"CMD [\\"x\\"]","Size":"0","Comment":"buildkit.dockerfile.v0"}',
    '{"CreatedBy":"RUN /bin/sh -c apt-get update && apt-get inst…","Size":"4096","Comment":"buildkit.dockerfile.v0"}',
    '{"CreatedBy":"# debian.sh --arch amd64 out/ trixie","Size":"4096","Comment":"debuerreotype 0.17"}',
  ].join('\n'));
  const model = parseDockerfile('FROM debian\nRUN apt-get update && apt-get install -y git\nCMD ["x"]\n');
  const a = align(cli, model, null);
  assert.equal(a.status, 'partial');
  assert.deepEqual(view(a, model), [['base', null], ['positional', 2], ['positional', 3]]);
  assert.match(a.pairs[1].note, /truncated/);
});

test('align: a user command identical to a base entry anchors to the later entry', () => {
  const index = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c apk add --no-cache ca-certificates # buildkit',
    { createdBy: 'ENV GOLANG_VERSION=1.27.1', empty: true }, 'COPY /target/ / # buildkit',
    'RUN /bin/sh -c apk add --no-cache ca-certificates # buildkit', { createdBy: 'CMD ["x"]', empty: true }]);
  const model = parseDockerfile('FROM golang:1.27.1-alpine3.24\nRUN apk add --no-cache ca-certificates\nCMD ["x"]\n');
  const a = align(index, model, baseRefOf(index, 3));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['base', null], ['base', null], ['base', null],
    ['normalized', 2], ['positional', 3]]);
  const b = align(index, model, null);
  assert.deepEqual(view(b, model), view(a, model), 'without a boundary the later entry is still preferred');
});

test('align: mixed builder entries are reported as mixed; a Dockerfile without FROM cannot align', () => {
  const index = makeIndex([...DEBIAN_BASE, '/bin/sh -c echo legacy', 'RUN /bin/sh -c echo new # buildkit'], { comment: null });
  const model = parseDockerfile('FROM debian\nRUN echo legacy\nRUN echo new\n');
  const a = align(index, model, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.equal(a.builder, 'mixed');
  const noFrom = align(index, parseDockerfile('ARG X=1\n'), baseRefOf(index, 1));
  assert.equal(noFrom.status, 'mismatch');
  assert.equal(noFrom.finalStage, null);
  assert.ok(codes(noFrom).includes('NO_FINAL_STAGE'));
});

test('align: the result is JSON-round-trippable and pairs are in history order', async () => {
  const f = await loadFixture('g');
  const a = align(f.index, f.model, f.baseRef);
  const again = JSON.parse(JSON.stringify(a));
  assert.deepEqual(again, a);
  a.pairs.forEach((p, i) => assert.equal(p.history, i));
});

// ---- recorded COPY flags, and what "edited after the build" means

test('align: BuildKit records COPY --chown and --chmod; they match by text and by value', () => {
  // Measured on Docker 29: `COPY --chown=1000:1000 app /app # buildkit`; --from is not recorded.
  const index = makeIndex([...ALPINE_BASE, 'COPY --chown=1000:1000 --chmod=755 app /app # buildkit', 'COPY /opt/venv /opt/venv # buildkit']);
  const built = parseDockerfile('FROM alpine:3.24.1\nCOPY --chown=1000:1000 --chmod=755 app /app\nCOPY --from=build /opt/venv /opt/venv\n');
  const a = align(index, built, baseRefOf(index, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, built).slice(2), [['normalized', 2], ['normalized', 3]]);

  // The owner changed after the build: the line is no longer what was built.
  for (const line of ['COPY --chown=0:0 --chmod=755 app /app', 'COPY --chmod=755 app /app', 'COPY --chown=1000:1000 --chmod=755 other /app']) {
    const model = parseDockerfile(`FROM alpine:3.24.1\n${line}\nCOPY --from=build /opt/venv /opt/venv\n`);
    const edited = align(index, model, baseRefOf(index, 1));
    assert.equal(edited.status, 'partial', line);
    assert.equal(textMismatch(model.instructions[1], index.history[2].createdBy), 'edited', line);
    assert.equal(edited.warnings.find((w) => w.code === 'ALIGNMENT_PARTIAL').severity, 'warn', line);
  }
});

test('align: build variables and a base image\'s shell are not mistaken for an edit', () => {
  const index = makeIndex([...ALPINE_BASE,
    'COPY --chown=app:app src /srv/app # buildkit',
    'RUN /bin/bash -o pipefail -c make install # buildkit']);
  const model = parseDockerfile('FROM alpine:3.24.1\nARG DEST=/srv/app\nCOPY --chown=$OWNER src $DEST\nRUN make install\n');
  const a = align(index, model, null);
  const copy = model.instructions.find((i) => i.keyword === 'COPY');
  const run = model.instructions.find((i) => i.keyword === 'RUN');
  assert.equal(textMismatch(copy, index.history[2].createdBy), 'variables');
  assert.equal(textMismatch(run, index.history[3].createdBy), 'shell');
  const partial = a.warnings.find((w) => w.code === 'ALIGNMENT_PARTIAL');
  if (partial) assert.equal(partial.severity, 'info', 'nothing here was edited');
  // A command that lost its first half is an edit, whatever it now ends with.
  assert.equal(textMismatch(run, 'RUN /bin/sh -c make && make install # buildkit'), 'edited');
  assert.equal(textMismatch(run, 'RUN /bin/sh -c make test # buildkit'), 'edited');
});

test('align: a base image\'s SHELL is the shell of the RUNs before the Dockerfile sets its own', () => {
  const entries = ['ADD rootfs.tar / # buildkit', 'RUN /bin/bash -o pipefail -c make install # buildkit', 'RUN /bin/bash -o pipefail -c make clean # buildkit'];
  const model = parseDockerfile('FROM builder-base\nRUN make install\nRUN make clean\n');
  const bash = ['/bin/bash', '-o', 'pipefail', '-c'];
  // From the base inspect.
  const index = makeIndex(entries);
  const a = align(index, model, { ...baseRefOf(index, 1), shell: bash });
  assert.deepEqual([a.status, a.baseShell], ['aligned', bash]);
  assert.deepEqual(view(a, model), [['base', null], ['normalized', 2], ['normalized', 3]]);
  // From the image's own config, when the Dockerfile never says SHELL.
  const configured = { ...makeIndex(entries), config: { shell: bash } };
  assert.equal(align(configured, model, null).status, 'aligned');
  // A Dockerfile that sets SHELL later says nothing about the base through the config.
  const later = parseDockerfile('FROM builder-base\nRUN make install\nSHELL ["/bin/sh", "-c"]\nRUN make clean\n');
  const laterIndex = { ...makeIndex([entries[0], entries[1], { createdBy: 'SHELL [/bin/sh -c]', empty: true }, 'RUN /bin/sh -c make clean # buildkit']), config: { shell: ['/bin/sh', '-c'] } };
  const b = align(laterIndex, later, null);
  assert.equal(b.baseShell, null);
  assert.equal(b.status, 'partial');
  assert.equal(textMismatch(later.instructions[1], entries[1]), 'shell');
});

test('align: BuildKit leaves ONBUILD out of the history; the legacy builder records it', () => {
  const model = parseDockerfile('FROM alpine:3.24.1\nONBUILD RUN echo later\nRUN echo x\nENV A=1\n');
  const bk = makeIndex([...ALPINE_BASE, 'RUN /bin/sh -c echo x # buildkit', { createdBy: 'ENV A=1', empty: true }]);
  const a = align(bk, model, baseRefOf(bk, 1));
  assert.equal(a.status, 'aligned');
  assert.deepEqual(view(a, model), [['base', null], ['base', null], ['normalized', 3], ['positional', 4]]);
  const legacy = makeIndex([...ALPINE_BASE, { createdBy: '/bin/sh -c #(nop)  ONBUILD RUN echo later', empty: true, comment: '' },
    { createdBy: '/bin/sh -c echo x', comment: '' }, { createdBy: '/bin/sh -c #(nop)  ENV A=1', empty: true, comment: '' }], { comment: '' });
  const b = align(legacy, model, baseRefOf(legacy, 1));
  assert.equal(b.status, 'aligned');
  assert.deepEqual(view(b, model).slice(2), [['positional', 2], ['normalized', 3], ['positional', 4]]);
});

test('align: a Dockerfile that matches none of the image\'s instructions is a mismatch, never aligned', () => {
  const index = makeIndex([...DEBIAN_BASE, '/bin/sh -c echo user-one', '/bin/sh -c echo user-two']);
  // The base is known (one layer) and the image has two layers of its own.
  const none = parseDockerfile('FROM debian\n');
  const a = align(index, none, baseRefOf(index, 1));
  assert.equal(a.status, 'mismatch');
  assert.ok(codes(a).includes('ALIGNMENT_MISMATCH'));
  // No base boundary known: still nothing matched, still a mismatch.
  assert.equal(align(index, none, null).status, 'mismatch');
  // The whole image is the base: a bare FROM is the image, and that is aligned.
  const bare = makeIndex([...DEBIAN_BASE]);
  assert.equal(align(bare, parseDockerfile('FROM debian\n'), baseRefOf(bare, 1)).status, 'aligned');
});
