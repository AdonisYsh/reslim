// resolve-fs + waste (CONTRACTS §2.4, §2.5, §6 step 8; WASTE-SPEC.md).
//
// The §7 test vectors are read from WASTE-SPEC.md itself, so the spec stays
// the only copy. Fixture tests use the committed index dumps (no hashes).

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadExpected, loadIndexDump, readText } from './env.js';
import { resolveFs } from '../engine/resolve-fs.js';
import { detectWaste, hashCandidates } from '../engine/waste.js';
import { align } from '../engine/align.js';
import { parseBaseInspect } from '../engine/base-inspect.js';
import { parseDockerfile } from '../engine/dockerfile.js';

const DOCKERFILE = { 'a-legacy': 'a' };
const KIND_RANK = { deleted: 0, opaque: 1, overwritten: 2, 'modified-copy': 3 };
const PROOF_RANK = { 'n/a': 0, hash: 1, unproven: 2 };

// ---- helpers

/** The JSON block of WASTE-SPEC.md §7. */
async function loadVectors() {
  const md = await readText('WASTE-SPEC.md');
  assert.ok(md, 'WASTE-SPEC.md is readable');
  const section = md.slice(md.indexOf('## 7. Test vectors'));
  const open = section.indexOf('```json');
  const close = section.indexOf('```', open + 7);
  assert.ok(open >= 0 && close > open, 'WASTE-SPEC.md §7 has a ```json block');
  return JSON.parse(section.slice(open + 7, close));
}

const COLUMN_DEFAULTS = [420, 0, 0, 0, null, null];

/** §7 shorthand → ImageIndex (only the fields the shorthand defines). */
function vectorIndex(v) {
  const ordinals = new Map();
  const files = v.files.map((row) => {
    const [layer, path, type, size, ...rest] = row;
    const [mode, uid, gid, mtime, linkTarget, hash] = COLUMN_DEFAULTS.map((d, i) => (i < rest.length ? rest[i] : d));
    const ordinal = (ordinals.get(layer) ?? -1) + 1;
    ordinals.set(layer, ordinal);
    return { layer, ordinal, path, type, size, mode, uid, gid, mtime, linkTarget, hash, elf: null };
  });
  const layers = [];
  for (let k = 0; k < v.layers; k++) {
    const own = files.map((f, i) => [f, i]).filter(([f]) => f.layer === k);
    layers.push({
      index: k, diffId: `sha256:L${k}`, blobDigest: null, blobPath: '', blobOffset: 0, blobLength: 0,
      compression: 'none', tarBytes: 0,
      contentBytes: own.reduce((s, [f]) => s + (f.type === 'file' ? f.size : 0), 0),
      fileStart: own.length ? own[0][1] : 0, fileEnd: own.length ? own[own.length - 1][1] + 1 : 0,
      history: null, sizePrecision: 'exact', sizeSource: 'layer-tar',
    });
  }
  return { schemaVersion: 1, sourceKind: 'tar', layers, history: [], files, captured: [], dpkgSummaries: [], warnings: [] };
}

function alignmentFor(base, status = 'no-dockerfile', pairs = []) {
  return {
    status, baseHistoryCount: null, baseLayerCount: base, baseBoundaryMethod: base === null ? 'none' : 'diff-id-prefix',
    finalStage: null, pairs, unmatchedInstructions: [], builder: 'unknown', warnings: [],
  };
}

const tuple = (f) => [f.kind, f.proof, f.bytes, f.storedIn, f.hiddenBy, f.scope, f.files, f.directory];

/**
 * Invariants of WASTE-SPEC §1, §2 and §4 that hold on every input.
 * Returns Σ finding bytes.
 */
function checkInvariants(index, fs, findings, label) {
  const files = index.files;
  const content = files.filter((f) => f.type !== 'whiteout' && f.type !== 'opaque').length;
  const visibleSet = new Set(fs.visible.values());
  const hiddenSet = new Set(fs.hidden.map((h) => h.file));
  assert.equal(visibleSet.size + hiddenSet.size, content, `${label}: every content entry is visible or hidden`);
  for (const i of visibleSet) assert.ok(!hiddenSet.has(i), `${label}: entry ${i} is both visible and hidden`);
  for (const [path, i] of fs.visible) assert.equal(files[i].path, path, `${label}: visible key of entry ${i}`);
  for (let k = 1; k < fs.hidden.length; k++) {
    assert.ok(fs.hidden[k - 1].file < fs.hidden[k].file, `${label}: hidden is in ascending order`);
  }
  for (const h of fs.hidden) {
    const e = files[h.file];
    assert.ok(e.type !== 'whiteout' && e.type !== 'opaque', `${label}: marker ${h.file} is hidden`);
    assert.ok(h.hiddenInLayer >= e.layer, `${label}: entry ${h.file} hidden below its own layer`);
    if (h.hider !== null) {
      assert.equal(files[h.hider].layer, h.hiddenInLayer, `${label}: hider of ${h.file} is in the hiding layer`);
    }
    assert.equal(h.hider === null, h.by === 'parent-hidden', `${label}: hider null exactly for parent-hidden`);
  }

  // Every hidden file/hardlink is in exactly one finding; nothing else is.
  const seen = new Map();
  findings.forEach((f, n) => {
    assert.equal(f.id, `W${n + 1}`, `${label}: id`);
    assert.ok(f.files.length > 0, `${label}: ${f.id} has members`);
    for (let k = 1; k < f.files.length; k++) assert.ok(f.files[k - 1] < f.files[k], `${label}: ${f.id} files ascending`);
    for (const i of f.files) {
      assert.ok(!seen.has(i), `${label}: entry ${i} is in two findings`);
      seen.set(i, f);
      assert.ok(files[i].type === 'file' || files[i].type === 'hardlink', `${label}: ${f.id} member ${i} type`);
      assert.ok(hiddenSet.has(i), `${label}: ${f.id} member ${i} is hidden`);
      assert.equal(files[i].layer, f.storedIn, `${label}: ${f.id} storedIn`);
    }
    assert.equal(f.proof === 'n/a', f.kind !== 'modified-copy', `${label}: ${f.id} proof`);
    if (n > 0) {
      const p = findings[n - 1];
      const order = p.storedIn - f.storedIn || p.hiddenBy - f.hiddenBy
        || KIND_RANK[p.kind] - KIND_RANK[f.kind] || PROOF_RANK[p.proof] - PROOF_RANK[f.proof];
      assert.ok(order < 0, `${label}: ${p.id} sorts before ${f.id} and keys are distinct`);
    }
  });
  for (const h of fs.hidden) {
    const t = files[h.file].type;
    if (t === 'file' || t === 'hardlink') {
      assert.ok(seen.has(h.file), `${label}: hidden ${t} ${h.file} is in a finding`);
      assert.equal(seen.get(h.file).hiddenBy, h.hiddenInLayer, `${label}: hiddenBy of ${h.file}`);
    }
  }

  // Identity (WASTE-SPEC §2).
  const contentBytes = index.layers.reduce((s, l) => s + l.contentBytes, 0);
  const wasteBytes = findings.reduce((s, f) => s + f.bytes, 0);
  assert.equal(fs.visibleBytes + wasteBytes, contentBytes, `${label}: Σ contentBytes = visibleBytes + Σ finding.bytes`);
  return wasteBytes;
}

const fixtureCache = new Map();
function loadFixture(name) {
  if (!fixtureCache.has(name)) {
    fixtureCache.set(name, (async () => {
      const [index, dockerfile, inspect] = await Promise.all([
        loadIndexDump(name),
        readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`),
        readText(`fixtures/base-inspect/${name}.json`),
      ]);
      assert.ok(index, `fixtures/index/${name}.json is missing`);
      const model = parseDockerfile(dockerfile);
      const alignment = align(index, model, parseBaseInspect(inspect));
      return { index, model, alignment, fs: resolveFs(index) };
    })());
  }
  return fixtureCache.get(name);
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// ---- WASTE-SPEC §7 vectors

let vectors = [];
let vectorError = null;
try {
  vectors = await loadVectors();
} catch (e) {
  vectorError = e;
}

test('waste: WASTE-SPEC.md §7 holds the 23 vectors this file was written against', () => {
  if (vectorError) throw vectorError;
  assert.ok(vectors.length >= 23, `found ${vectors.length} vectors`);
  const names = vectors.map((v) => v.name.split(' ')[0]);
  assert.deepEqual(names.slice(0, 23), Array.from({ length: 23 }, (_, i) => `V${i + 1}`));
});

for (const v of vectors) {
  test(`waste vector ${v.name}`, () => {
    const index = vectorIndex(v);
    const fs = resolveFs(index);
    const findings = detectWaste(index, fs, alignmentFor(v.base));
    assert.deepEqual(findings.map(tuple), v.findings, 'findings');
    assert.equal(fs.visibleBytes, v.visibleBytes, 'visibleBytes');
    for (const [file, by, hider] of v.hidden ?? []) {
      const h = fs.hidden.find((x) => x.file === file);
      assert.ok(h, `entry ${file} is hidden`);
      assert.deepEqual([h.file, h.by, h.hider], [file, by, hider], `hidden entry ${file}`);
    }
    for (const f of findings) {
      assert.equal(f.storedInstruction, null, `${f.id} storedInstruction`);
      assert.equal(f.hidingInstruction, null, `${f.id} hidingInstruction`);
    }
    checkInvariants(index, fs, findings, v.name.split(' ')[0]);
    if (v.alsoWith) {
      const again = detectWaste(index, fs, alignmentFor(v.alsoWith.base));
      assert.deepEqual(again.map(tuple), v.alsoWith.findings, 'findings with alsoWith.base');
    }
  });
}

// Complete hidden lists [file, by, hider, hiddenInLayer] for every vector,
// worked out by hand from WASTE-SPEC §1 (the spec lists them only where it
// matters), plus the visible map.
const FULL_HIDDEN = {
  V1: [[[0, 'whiteout', 2, 1], [1, 'whiteout', 3, 1]], []],
  V2: [[[0, 'whiteout', 4, 1], [1, 'whiteout', 4, 1], [2, 'whiteout', 4, 1], [3, 'whiteout', 4, 1]], []],
  V3: [[[1, 'opaque', 3, 1], [2, 'opaque', 3, 1]], [['d', 0], ['d/x', 4]]],
  V4: [[[0, 'overwrite', 1, 1]], [['a', 1]]],
  V5: [[[0, 'overwrite', 1, 1]], [['a', 1]]],
  V6: [[[0, 'overwrite', 1, 1]], [['a', 1]]],
  V7: [[[0, 'overwrite', 1, 1]], [['a', 1]]],
  V8: [[[0, 'overwrite', 2, 1], [1, 'overwrite', 3, 1]], [['a', 2], ['b', 3]]],
  V9: [[[0, 'overwrite', 1, 1]], [['a', 1]]],
  V10: [[[0, 'whiteout', 2, 1]], [['b', 1]]],
  V11: [[[0, 'whiteout', 2, 1], [1, 'whiteout', 3, 2]], []],
  V12: [[[0, 'type-change', 2, 1], [1, 'parent-hidden', null, 1]], [['d', 2]]],
  V13: [[[0, 'whiteout', 1, 1]], [['a', 2]]],
  V14: [[[0, 'overwrite', 1, 0]], [['a', 1]]],
  V15: [[[0, 'whiteout', 2, 1]], [['b', 1]]],
  V16: [[[0, 'whiteout', 1, 1]], [['c', 2]]],
  V17: [[[0, 'whiteout', 2, 1], [1, 'whiteout', 2, 1], [4, 'overwrite', 5, 3]], [['d', 3], ['d/x', 5]]],
  V18: [[[1, 'opaque', 2, 1], [3, 'whiteout', 4, 2]], [['d', 0]]],
  V19: [[[0, 'whiteout', 3, 1], [1, 'whiteout', 2, 1]], []],
  V20: [[[1, 'whiteout', 2, 1]], [['real', 0]]],
  V21: [[[0, 'overwrite', 1, 1], [1, 'overwrite', 2, 2]], [['a', 2]]],
  V22: [[[0, 'opaque', 2, 1], [1, 'opaque', 2, 1]], [['a', 3]]],
  V23: [[[0, 'type-change', 1, 1], [2, 'whiteout', 3, 2]], [['p', 1]]],
};

test('resolve-fs: complete hidden lists and visible maps of every §7 vector', () => {
  for (const v of vectors) {
    const id = v.name.split(' ')[0];
    if (!FULL_HIDDEN[id]) continue;
    const fs = resolveFs(vectorIndex(v));
    const [hidden, visible] = FULL_HIDDEN[id];
    assert.deepEqual(fs.hidden.map((h) => [h.file, h.by, h.hider, h.hiddenInLayer]), hidden, `${id} hidden`);
    assert.deepEqual([...fs.visible], visible, `${id} visible`);
  }
});

test('resolve-fs: hard-link groups of V10/V11 and none elsewhere', () => {
  for (const v of vectors) {
    const id = v.name.split(' ')[0];
    const fs = resolveFs(vectorIndex(v));
    const want = id === 'V10' || id === 'V11' ? [{ layer: 0, target: 0, links: [1] }] : [];
    assert.deepEqual(fs.hardlinks, want, `${id} hardlinks`);
  }
});

// ---- synthetic cases beyond §7

/** rows: [layer, path, type, size?, {mode, uid, gid, mtime, linkTarget, hash}?] */
function makeIndex(layerCount, rows) {
  const files = rows.map(([layer, path, type, size = 0, extra = {}]) => [layer, path, type, size,
    extra.mode ?? 420, extra.uid ?? 0, extra.gid ?? 0, extra.mtime ?? 0, extra.linkTarget ?? null, extra.hash ?? null]);
  return vectorIndex({ layers: layerCount, files });
}

function run(index, alignment = alignmentFor(null)) {
  const fs = resolveFs(index);
  const findings = detectWaste(index, fs, alignment);
  checkInvariants(index, fs, findings, 'synthetic');
  return { fs, findings };
}

test('waste: hash table rows apply top to bottom (a partial hash proves nothing against a missing one; unknown prefixes count as null)', () => {
  const pair = (lowerHash, upperHash, upperExtra = {}) => run(makeIndex(2, [
    [0, 'a', 'file', 5 * 1024 * 1024, { hash: lowerHash }],
    [1, 'a', 'file', 5 * 1024 * 1024, { hash: upperHash, ...upperExtra }],
  ])).findings.map((f) => `${f.kind}/${f.proof}`);
  // Partial on one side, nothing on the other (the other could not be hashed): unproven either way.
  assert.deepEqual(pair('sha256c4p1:x', null, { uid: 1000 }), ['modified-copy/unproven']);
  assert.deepEqual(pair(null, 'sha256c4p1:x', { uid: 1000 }), ['modified-copy/unproven']);
  assert.deepEqual(pair(null, 'sha256c4p1:x'), ['overwritten/n/a']);
  // One complete hash is not enough to prove anything.
  assert.deepEqual(pair('sha256c4:x', null, { uid: 1000 }), ['modified-copy/unproven']);
  assert.deepEqual(pair('sha256c4:x', null, { mtime: 9 }), ['overwritten/n/a']);
  // Complete and partial: proven different.
  assert.deepEqual(pair('sha256c4:x', 'sha256c4p1:y', { gid: 5 }), ['overwritten/n/a']);
  // Equal complete hashes: an mtime difference alone makes a modified copy.
  assert.deepEqual(pair('sha256c4:x', 'sha256c4:x', { mtime: 9 }), ['modified-copy/hash']);
  assert.deepEqual(pair('sha256c4:x', 'sha256c4:x'), ['overwritten/n/a']);
  // Equal partial strings never prove equality.
  assert.deepEqual(pair('sha256c4p1:x', 'sha256c4p1:x', { mode: 493 }), ['overwritten/n/a']);
  // A value with neither prefix is no usable hash, even when both are equal.
  assert.deepEqual(pair('md5:x', 'md5:x', { mode: 493 }), ['modified-copy/unproven']);
  assert.deepEqual(pair('sha256c4x', 'sha256c4x'), ['overwritten/n/a']);
});

test('waste: only overwrite by a same-size file reaches the hash table', () => {
  const kinds = (rows) => run(makeIndex(2, rows)).findings.map((f) => `${f.kind}/${f.proof}:${f.files}`);
  // hardlink over hardlink (same type, 'overwrite') → overwritten, 0 bytes, no group.
  assert.deepEqual(kinds([
    [0, 't', 'file', 10], [0, 'l', 'hardlink', 0, { linkTarget: 't' }],
    [1, 'l', 'hardlink', 0, { linkTarget: 'x' }],
  ]), ['overwritten/n/a:1']);
  // file replaced by a symlink of another uid → type-change → overwritten.
  assert.deepEqual(kinds([[0, 'a', 'file', 10], [1, 'a', 'symlink', 0, { uid: 7, linkTarget: 'b' }]]), ['overwritten/n/a:0']);
  // hardlink replaced by a file of the target's size → type-change → overwritten.
  assert.deepEqual(kinds([
    [0, 't', 'file', 10], [0, 'l', 'hardlink', 0, { linkTarget: 't' }], [1, 'l', 'file', 10, { uid: 3 }],
  ]), ['overwritten/n/a:1']);
});

test('resolve-fs: a hard link joins the entry its target named at that point of the layer', () => {
  // x twice in layer 0: the link made between the two points at the first copy.
  const { fs, findings } = run(makeIndex(1, [
    [0, 'x', 'file', 100], [0, 'y', 'hardlink', 0, { linkTarget: 'x' }], [0, 'x', 'file', 30],
  ]));
  assert.deepEqual(fs.hardlinks, [{ layer: 0, target: 0, links: [1] }]);
  assert.equal(fs.visibleBytes, 130, 'the first x stays reachable through y');
  assert.deepEqual(findings.map(tuple), [['overwritten', 'n/a', 0, 0, 0, 'user', [0], null]]);

  // Targets that are not a file of the same layer: no group, no bytes.
  const none = run(makeIndex(2, [
    [0, 'lower', 'file', 50],
    [1, 'd', 'dir'], [1, 's', 'symlink', 0, { linkTarget: 'lower' }],
    [1, 'h1', 'hardlink', 0, { linkTarget: 'lower' }], // lower layer
    [1, 'h2', 'hardlink', 0, { linkTarget: 's' }], // a symlink
    [1, 'h3', 'hardlink', 0, { linkTarget: 'd' }], // a directory
    [1, 'h4', 'hardlink', 0, { linkTarget: 'later' }], // not earlier in the layer
    [1, 'later', 'file', 7],
    [1, 'h5', 'hardlink', 0, { linkTarget: 'h4' }], // a hard link
  ]));
  assert.deepEqual(none.fs.hardlinks, []);
  assert.equal(none.fs.visibleBytes, 57);
});

test('resolve-fs: several links; the member hidden last, then the greatest index, carries the bytes', () => {
  const rows = [
    [0, 't', 'file', 100],
    [0, 'l1', 'hardlink', 0, { linkTarget: 't' }],
    [0, 'l2', 'hardlink', 0, { linkTarget: 't' }],
    [1, 't', 'whiteout'], [1, 'l2', 'whiteout'], [1, 'l1', 'whiteout'],
  ];
  const { fs, findings } = run(makeIndex(2, rows));
  assert.deepEqual(fs.hardlinks, [{ layer: 0, target: 0, links: [1, 2] }]);
  // All three hidden in layer 1: entry 2 (greatest index) carries the bytes; one finding anyway.
  assert.deepEqual(findings.map(tuple), [['deleted', 'n/a', 100, 0, 1, 'user', [0, 1, 2], null]]);

  // Hidden in different layers and by different kinds: the later layer's finding gets the bytes.
  const later = run(makeIndex(3, [
    [0, 't', 'file', 100],
    [0, 'l1', 'hardlink', 0, { linkTarget: 't' }],
    [1, 't', 'file', 4],
    [2, 'l1', 'whiteout'],
  ]));
  assert.deepEqual(later.findings.map(tuple), [
    ['overwritten', 'n/a', 0, 0, 1, 'user', [0], null],
    ['deleted', 'n/a', 100, 0, 2, 'user', [1], null],
  ]);
  assert.equal(later.fs.visibleBytes, 4);
  // Both hidden in layer 1, by different kinds: the greater index (entry 1, l1) wins.
  const tie = run(makeIndex(2, [
    [0, 't', 'file', 100],
    [0, 'l1', 'hardlink', 0, { linkTarget: 't' }],
    [1, 'l1', 'file', 4], [1, 't', 'whiteout'],
  ]));
  assert.deepEqual(tie.findings.map(tuple), [
    ['deleted', 'n/a', 0, 0, 1, 'user', [0], null],
    ['overwritten', 'n/a', 100, 0, 1, 'user', [1], null],
  ]);
});

test('resolve-fs: whiteout of a missing path, opaque on a file path, nested replay', () => {
  const { fs, findings } = run(makeIndex(3, [
    [0, 'a/b/c', 'file', 3], [0, 'a/bc', 'file', 4], [0, 'ab', 'file', 5],
    [1, 'a/b', 'opaque'], // hides a/b/c only
    [1, 'nothing/here', 'whiteout'],
    [1, 'ab', 'opaque'], // opaque on a file path: nothing under it
    [2, 'a', 'file', 1], // replaces the implicit directory a
  ]));
  assert.deepEqual(fs.hidden.map((h) => [h.file, h.by, h.hider, h.hiddenInLayer]), [
    [0, 'opaque', 3, 1],
    [1, 'parent-hidden', null, 2],
  ]);
  assert.deepEqual([...fs.visible], [['ab', 2], ['a', 6]]);
  assert.deepEqual(findings.map(tuple), [
    ['opaque', 'n/a', 3, 0, 1, 'user', [0], 'a/b'],
    ['overwritten', 'n/a', 4, 0, 2, 'user', [1], 'a'],
  ]);
});

test('resolve-fs: markers of a layer never touch that layer, wherever they sit in tar order', () => {
  const { fs } = run(makeIndex(2, [
    [0, 'd/old', 'file', 9],
    [1, 'd/new', 'file', 2], [1, 'd', 'opaque'], [1, 'd/new2', 'file', 3], [1, 'd/new', 'whiteout'],
  ]));
  assert.deepEqual([...fs.visible], [['d/new', 1], ['d/new2', 3]]);
  assert.deepEqual(fs.hidden.map((h) => [h.file, h.by, h.hider]), [[0, 'opaque', 2]]);
});

test('resolve-fs: an index whose files are not in layer order is rejected', () => {
  const index = makeIndex(2, [[1, 'a', 'file', 1], [0, 'b', 'file', 1]]);
  assert.throws(() => resolveFs(index), (e) => e instanceof TypeError && /layer order/.test(e.message));
});

test('waste: inputs are not mutated and the output is JSON-round-trippable', () => {
  const v = vectors.find((x) => x.name.startsWith('V17 '));
  const index = deepFreeze(vectorIndex(v));
  const fs = resolveFs(index);
  const before = JSON.stringify({ hidden: fs.hidden, visible: [...fs.visible], hardlinks: fs.hardlinks });
  deepFreeze(fs.hidden);
  deepFreeze(fs.hardlinks);
  const alignment = deepFreeze(alignmentFor(1));
  const findings = detectWaste(index, fs, alignment);
  assert.equal(JSON.stringify({ hidden: fs.hidden, visible: [...fs.visible], hardlinks: fs.hardlinks }), before);
  assert.deepEqual(JSON.parse(JSON.stringify(findings)), findings);
  assert.deepEqual(detectWaste(index, fs, alignment), findings, 'deterministic');
});

test('waste: instructions come from normalized/positional pairs and vanish on mismatch', () => {
  const index = makeIndex(3, [
    [0, 'a', 'file', 10], [1, 'a', 'whiteout'], [1, 'b', 'file', 1], [2, 'b', 'whiteout'],
  ]);
  const fs = resolveFs(index);
  const pairs = [
    { history: 0, instruction: null, layer: 0, confidence: 'base', method: 'diff-id-prefix', note: null },
    { history: 1, instruction: 4, layer: null, confidence: 'positional', method: 'order', note: null },
    { history: 2, instruction: 5, layer: 1, confidence: 'normalized', method: 'normalized', note: null },
    { history: 3, instruction: 6, layer: 2, confidence: 'positional', method: 'order', note: null },
  ];
  const pick = (a) => detectWaste(index, fs, a).map((f) => [f.id, f.scope, f.storedInstruction, f.hidingInstruction]);
  assert.deepEqual(pick(alignmentFor(1, 'aligned', pairs)), [['W1', 'base-by-user', null, 5], ['W2', 'user', 5, 6]]);
  assert.deepEqual(pick(alignmentFor(1, 'partial', pairs)), [['W1', 'base-by-user', null, 5], ['W2', 'user', 5, 6]]);
  assert.deepEqual(pick(alignmentFor(1, 'mismatch', pairs)), [['W1', 'base-by-user', null, null], ['W2', 'user', null, null]]);
  const none = pairs.map((p) => (p.layer === 2 ? { ...p, instruction: null, confidence: 'none' } : p));
  assert.deepEqual(pick(alignmentFor(null, 'mismatch', none)), [['W1', 'user', null, null], ['W2', 'user', null, null]]);
  assert.deepEqual(pick(alignmentFor(null, 'aligned', none)), [['W1', 'user', null, 5], ['W2', 'user', 5, null]]);
  assert.deepEqual(pick(null), [['W1', 'user', null, null], ['W2', 'user', null, null]], 'no alignment at all');
});

test('waste: hashCandidates takes (path, size) groups that span layers, files only', () => {
  const index = makeIndex(3, [
    [0, 'a', 'file', 10], [0, 'a', 'file', 10], // 0, 1: with 8 the group spans layers
    [0, 'b', 'file', 10], [0, 'b', 'file', 10], // 2, 3: one layer only
    [0, 'c', 'file', 10], // 4: 9 has another size
    [0, 'd', 'symlink', 0, { linkTarget: 'x' }], // 5: not a file
    [0, 'f', 'file', 0], // 6: empty files count too
    [0, '0x', 'file', 1], // 7: size 1 + '0x' must not meet size 10 + 'x' (12)
    [1, 'a', 'file', 10], // 8
    [1, 'c', 'file', 11], // 9
    [1, 'd', 'symlink', 0, { linkTarget: 'x' }], // 10
    [1, 'e', 'hardlink', 0, { linkTarget: 'a' }], // 11: not a file
    [1, 'x', 'file', 10], // 12
    [2, 'e', 'file', 0], // 13: alone as a file
    [2, 'f', 'file', 0], // 14
  ]);
  assert.deepEqual(hashCandidates(index, resolveFs(index)), [0, 1, 6, 8, 14]);
});

test('waste: 120k entries over 60 layers replay in linear time', () => {
  const rows = [];
  for (let layer = 0; layer < 60; layer++) {
    if (layer % 2 === 1) {
      rows.push([layer, 'data', 'whiteout']);
      continue;
    }
    for (let k = 0; k < 4000; k++) rows.push([layer, `data/d${k % 50}/f${k}`, 'file', 1]);
  }
  const index = makeIndex(60, rows);
  const started = Date.now();
  const { findings } = run(index);
  const ms = Date.now() - started;
  assert.equal(findings.length, 30);
  assert.equal(findings.reduce((s, f) => s + f.bytes, 0), 30 * 4000);
  assert.ok(ms < 5000, `took ${ms} ms`);
});

// ---- fixtures

for (const name of FIXTURE_NAMES) {
  test(`waste fixture ${name}: identity, partition, one finding per hidden file`, async () => {
    const { index, alignment, fs } = await loadFixture(name);
    const findings = detectWaste(index, fs, alignment);
    checkInvariants(index, fs, findings, name);
    for (const g of fs.hardlinks) {
      assert.equal(index.files[g.target].type, 'file', `${name}: group target ${g.target}`);
      for (const l of g.links) {
        assert.equal(index.files[l].type, 'hardlink');
        assert.equal(index.files[l].layer, g.layer);
        assert.equal(index.files[l].linkTarget, index.files[g.target].path);
      }
    }
    const unbounded = detectWaste(index, fs, { ...alignment, baseLayerCount: null });
    assert.ok(unbounded.every((f) => f.scope === 'user'), `${name}: no boundary → every finding user`);
    assert.deepEqual(unbounded.map((f) => [f.id, f.bytes, f.files]), findings.map((f) => [f.id, f.bytes, f.files]));
  });
}

test('waste fixture f: the downloads and removals, byte for byte', async () => {
  const { index, model, alignment, fs } = await loadFixture('f');
  const exp = await loadExpected('f');
  const W = exp.checks.waste.findings;
  assert.equal(W.length, 4);
  assert.equal(alignment.baseLayerCount, exp.baseLayerCount);
  const findings = detectWaste(index, fs, alignment);
  const line = (i) => (i === null ? null : model.instructions[i].lineStart);
  const path = (i) => index.files[i].path;
  assert.deepEqual(findings.map((f) => [f.id, f.kind, f.proof, f.bytes, f.storedIn, f.hiddenBy, f.scope,
    line(f.storedInstruction), line(f.hidingInstruction), f.files.length, f.directory]), [
    [W[0].id, W[0].kind, 'n/a', W[0].bytes, 1, 3, 'user', 14, 22, 1, 'tmp'],
    [W[1].id, W[1].kind, 'n/a', W[1].bytes, 2, 4, 'user', 18, 25, 96, 'opt/maven'],
    [W[2].id, W[2].kind, 'n/a', W[2].bytes, 5, 6, 'user', 29, 36, 2, 'opt/maven/conf'],
    [W[3].id, W[3].kind, 'n/a', W[3].bytes, 5, 6, 'user', 29, 36, 1, 'opt/maven/conf'],
  ]);
  assert.deepEqual(findings[0].files.map(path), ['tmp/apache-maven.tar.gz']);
  assert.deepEqual(findings[2].files.map(path),
    ['opt/maven/conf/logging/simplelogger.properties', 'opt/maven/conf/toolchains.xml']);
  assert.deepEqual(findings[3].files.map(path), ['opt/maven/conf/settings.xml']);
  // The deleted layers are wasted whole: W1 and W2 equal their layers' content.
  assert.equal(findings[0].bytes, index.layers[1].contentBytes);
  assert.equal(findings[1].bytes, index.layers[2].contentBytes);
  assert.ok(findings[1].files.every((i) => index.files[i].layer === 2 && path(i).startsWith('opt/maven/')));
  assert.equal(fs.visibleBytes, exp.checks.waste.visibleBytes);
});

// Dockerfile line numbers (stored, hiding) for the two chown copies; test-only data.
const B_CHOWN_LINES = [[10, 14], [12, 14]];

// [storedIn, hiddenBy, files, bytes, directory, stored line, hiding line]
async function bChown() {
  const { chownCopies } = (await loadExpected('b')).checks.waste;
  assert.equal(chownCopies.length, B_CHOWN_LINES.length);
  return chownCopies.map((c, i) => [c.storedIn, c.hiddenBy, c.files, c.bytes, c.directory, ...B_CHOWN_LINES[i]]);
}

function chownFindings(findings, model) {
  const line = (i) => (i === null ? null : model.instructions[i].lineStart);
  return findings.filter((f) => f.scope === 'user')
    .map((f) => [f.kind, f.proof, f.storedIn, f.hiddenBy, f.files.length, f.bytes, f.directory,
      line(f.storedInstruction), line(f.hidingInstruction)]);
}

test('waste fixture b: chown -R copies are modified-copy/unproven without hashes', async () => {
  const { index, model, alignment, fs } = await loadFixture('b');
  const findings = detectWaste(index, fs, alignment);
  assert.deepEqual(chownFindings(findings, model),
    (await bChown()).map(([s, h, n, b, d, ls, lh]) => ['modified-copy', 'unproven', s, h, n, b, d, ls, lh]));
  const candidates = new Set(hashCandidates(index, fs));
  for (const f of findings.filter((x) => x.scope === 'user')) {
    assert.ok(f.files.every((i) => candidates.has(i)), `${f.id}: every chown copy is a hash candidate`);
  }
});

test('waste fixture a: rewritten base files are base-by-user with a base inspect, user without', async () => {
  const { index, model, alignment, fs } = await loadFixture('a');
  const expA = await loadExpected('a');
  const ob = expA.checks.waste.overwrittenBaseByUser;
  assert.equal(alignment.baseLayerCount, expA.baseLayerCount);
  const findings = detectWaste(index, fs, alignment);
  const run1 = model.instructions.find((i) => i.keyword === 'RUN');
  assert.deepEqual(findings.map((f) => [f.kind, f.proof, f.bytes, f.storedIn, f.hiddenBy, f.scope,
    f.storedInstruction, f.hidingInstruction, f.files.length]),
  [['overwritten', 'n/a', ob.bytes, 0, 1, 'base-by-user', null, run1.index, ob.files]]);
  assert.ok(findings[0].files.some((i) => index.files[i].path === 'var/lib/dpkg/status'));
  const without = detectWaste(index, fs, align(index, model, null));
  assert.deepEqual(without.map((f) => [f.bytes, f.scope, f.storedInstruction, f.hidingInstruction]),
    [[ob.bytes, 'user', null, run1.index]]);
  // a-legacy and a-fixed rewrite the same base files.
  for (const other of ['a-legacy', 'a-fixed']) {
    const o = await loadFixture(other);
    const ob2 = (await loadExpected(other)).checks.waste.overwrittenBaseByUser;
    assert.deepEqual(detectWaste(o.index, o.fs, o.alignment).map((f) => [f.bytes, f.scope]), [[ob2.bytes, 'base-by-user']]);
  }
});

test('waste fixture g: no waste at all', async () => {
  const { index, alignment, fs } = await loadFixture('g');
  assert.deepEqual(detectWaste(index, fs, alignment), []);
  assert.equal(fs.visibleBytes, index.layers.reduce((s, l) => s + l.contentBytes, 0));
});
