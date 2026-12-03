// align.js — ImageIndex + DockerfileModel + BaseImageRef → Alignment.
//
// Pairs every history entry with the Dockerfile instruction that produced it,
// or says that it cannot. A wrong silent pair is the worst outcome, so the
// algorithm only ever pairs by position inside a stretch whose shape (count
// and keyword order) is fully accounted for; anything else is a mismatch.
//
// Algorithm
//   1. Base boundary. Only `baseRef.diffIds` decides it: k = length of the
//      shared diff-ID prefix. k === diffIds.length → exact boundary; otherwise
//      BASE_IMAGE_NOT_PREFIX or BASE_BOUNDARY_UNKNOWN and no boundary. Never
//      from created_by text, timestamps or the FROM line.
//   2. Instruction sequence. The final stage's instructions, FROM excluded,
//      preceded by the instructions of every stage it derives from through
//      `FROM <stage>` (their entries are in the history too). Pre-FROM ARGs
//      are not recorded by either builder and are left out.
//   3. Region. With a boundary: the entries after the last base layer's entry
//      (empty entries between it and the first user layer are included; their
//      owner cannot be read from the layers). Without one: the whole history.
//   4. Anchors. The longest order-preserving matching between instructions
//      and region entries on `normalized` equality (same
//      keyword, same normalized text, `text` strategy). Ties prefer later
//      entries because the Dockerfile's instructions are the history's tail.
//      Only text-strategy instructions (RUN, BuildKit COPY/ADD) anchor.
//   5. Gaps. Between anchors, p instructions face q entries. p === q with
//      keywords agreeing pairwise → `positional` pairs. Otherwise the gap is
//      inconsistent: its instructions are unmatched and its entries `none`.
//      The leading gap is special: its last p entries are claimed; earlier
//      entries are `base` (below the boundary, or before the aligned region
//      when the boundary is unknown). With a boundary, an unclaimed entry that
//      is or follows a user layer is `none`, never base.
//   6. Status. Unreconciled history (every
//      LayerInfo.history null) forces `mismatch`.
//
// Confidence: `normalized` is a text match; `positional` is order only (a
// position-only keyword, or a text-strategy instruction whose text differs);
// `base` precedes the aligned region; `none` is unmatched.
//
// baseHistoryCount: the smallest i whose entry is a user layer, moved
// down over the empty entries that the leading gap paired with the
// Dockerfile's leading position-only instructions (ARG, ENV, …), so that the
// pairs below it are exactly the `base` ones. It never moves a byte;
// baseLayerCount alone drives size accounting.
//
// Warning codes (module 'align'):
//   BASE_BOUNDARY_UNKNOWN       info  no baseRef, or the image has no diff IDs
//   BASE_IMAGE_NOT_PREFIX       warn  the inspected image is not this image's base; details {k, expected}
//   HISTORY_UNRECONCILED        warn  layers and history do not reconcile; status forced to mismatch
//   NO_FINAL_STAGE              warn  the Dockerfile has no FROM, nothing to align against
//   LAYER_EXPECTATION_MISMATCH  warn  producesLayer disagrees with the entry; details {history, instruction}
//   ALIGNMENT_PARTIAL           warn  text-strategy pairs matched by order only; details {pairs}
//   ALIGNMENT_MISMATCH          warn  why the status is mismatch; details {unmatchedInstructions, unmatchedHistory, reasons}

import { makeWarning, WarningCode } from './errors.js';
import {
  dockerfileCommandText, historyCopyFlags, historyKeyword, matchStrategy, normalizeDockerfileCommand, normalizeHistoryCommand,
  prefixShell,
} from './command-text.js';

const MODULE = 'align';
const BUILDKIT_COMMENT = 'buildkit.dockerfile.v0';
const ELLIPSIS = '…';
// Largest instructions × history-entries table the anchor search builds (2 bytes a cell).
// Real images stay under a few thousand cells; the cap bounds a hostile config.
const ANCHOR_CELL_LIMIT = 4_000_000;
const ANCHOR_SHELL_LIMIT = 16;

/**
 * @param {import('./types.js').ImageIndex} index
 * @param {import('./types.js').DockerfileModel|null} model
 * @param {import('./types.js').BaseImageRef|null} baseRef
 * @returns {import('./types.js').Alignment}
 */
export function align(index, model, baseRef) {
  const warnings = [];
  const history = index.history;
  const boundary = findBaseBoundary(index, baseRef, warnings);
  const unreconciled = index.layers.length > 0 && index.layers.every((l) => l.history === null);
  if (unreconciled) {
    warnings.push(makeWarning(MODULE, WarningCode.HISTORY_UNRECONCILED, 'warn',
      'The image history does not reconcile with its layers, so no history entry can be tied to a layer or a Dockerfile line.'));
  }

  // Region: the entries that may belong to the Dockerfile.
  const regionStart = boundary === null ? 0 : boundary.hardStart;
  const layerRule = boundary === null ? null : boundary.layerRule;

  /** @type {import('./types.js').AlignmentPair[]} */
  const pairs = history.map((h) => ({
    history: h.index, instruction: null, layer: h.layer, confidence: 'none', method: 'none', note: null,
  }));
  for (let i = 0; i < regionStart; i++) markBase(pairs[i], 'diff-id-prefix');

  if (model === null) {
    for (let i = regionStart; i < layerRule; i++) markBase(pairs[i], 'diff-id-prefix');
    for (let i = layerRule ?? regionStart; i < history.length; i++) pairs[i].note = 'no Dockerfile';
    return {
      status: 'no-dockerfile',
      baseHistoryCount: layerRule,
      baseLayerCount: boundary === null ? null : boundary.k,
      baseBoundaryMethod: boundary === null ? 'none' : 'diff-id-prefix',
      finalStage: null,
      pairs,
      unmatchedInstructions: [],
      builder: detectBuilder(history, pairs),
      warnings,
    };
  }

  const finalStage = model.stages.find((s) => s.isFinal) ?? model.stages.at(-1) ?? null;
  if (finalStage === null) {
    warnings.push(makeWarning(MODULE, 'NO_FINAL_STAGE', 'warn',
      'The Dockerfile has no FROM instruction, so there is no stage to align the image against.'));
  }
  const lineage = finalStage === null ? [] : lineageInstructions(model, finalStage);
  const region = history.slice(regionStart);
  const { baseShell, shellOf } = effectiveShells(index, lineage, baseRef);
  // BuildKit keeps ONBUILD in the image config only; the legacy builder records it in the history.
  const onbuildRecorded = region.some((h) => historyKeyword(h.createdBy, baseShell ?? undefined) === 'ONBUILD');
  const instructions = onbuildRecorded ? lineage : lineage.filter((ins) => ins.keyword !== 'ONBUILD');

  const found = anchorMatches(instructions, region, shellOf);
  const anchors = found ?? [];
  const unmatched = [];
  const reasons = [];
  if (found === null) {
    reasons.push(`${instructions.length} instructions and ${region.length} history entries are too many to align.`);
  }
  let firstPaired = null;

  const pair = (ins, h, confidence, method, note) => {
    const p = pairs[h.index];
    p.instruction = ins.index;
    p.confidence = confidence;
    p.method = method;
    p.note = note;
    if (firstPaired === null || h.index < firstPaired) firstPaired = h.index;
    if (ins.producesLayer !== !h.emptyLayer) {
      warnings.push(makeWarning(MODULE, WarningCode.LAYER_EXPECTATION_MISMATCH, 'warn',
        `${ins.keyword} on line ${ins.lineStart} was expected to ${ins.producesLayer ? 'produce' : 'not produce'} a layer, `
        + `but history entry ${h.index} ${h.emptyLayer ? 'is empty' : 'has one'}. The history's answer is kept.`,
        { history: h.index, instruction: ins.index }));
    }
  };

  // Walk the gaps between anchors (and before the first / after the last one).
  let insAt = 0;
  let entAt = 0;
  const stops = anchors.concat([[instructions.length, region.length]]);
  stops.forEach(([ai, ae], stopIndex) => {
    const gapIns = instructions.slice(insAt, ai);
    const gapEnt = region.slice(entAt, ae);
    fillGap(gapIns, gapEnt, stopIndex === 0);
    if (ai < instructions.length) {
      const ins = instructions[ai];
      const h = region[ae];
      pair(ins, h, 'normalized', 'normalized', null);
    }
    insAt = ai + 1;
    entAt = ae + 1;
  });

  function fillGap(gapIns, gapEnt, leading) {
    const p = gapIns.length;
    const q = gapEnt.length;
    // Entries before the claimed ones in the leading gap: base when they lie
    // below the layer-derived boundary or when the boundary is unknown.
    const claimed = leading ? gapEnt.slice(Math.max(0, q - p)) : gapEnt;
    const before = leading ? gapEnt.slice(0, Math.max(0, q - p)) : [];
    for (const h of before) {
      if (layerRule === null) markBase(pairs[h.index], 'before-window');
      else if (h.index < layerRule) markBase(pairs[h.index], 'diff-id-prefix');
      else pairs[h.index].note = 'no Dockerfile instruction for this entry';
    }
    const consistent = claimed.length === p
      && gapIns.every((ins, j) => historyKeyword(claimed[j].createdBy, shellOf(ins)) === ins.keyword);
    if (!consistent) {
      for (const ins of gapIns) unmatched.push(ins.index);
      for (const h of claimed) pairs[h.index].note = 'no Dockerfile instruction for this entry';
      if (p > 0 || claimed.length > 0) {
        reasons.push(`${describe(gapIns, 'instruction')} faced ${describe(claimed, 'history entry')}`
          + `${p === claimed.length ? ' with different keywords' : ''}${leading ? ' before the first matched command' : ''}.`);
      }
      return;
    }
    gapIns.forEach((ins, j) => {
      const h = claimed[j];
      pair(ins, h, 'positional', 'order', positionalNote(ins, h, index));
    });
  }

  const none = pairs.filter((p) => p.confidence === 'none').map((p) => p.history);
  const textPositional = pairs.filter((p) => p.confidence === 'positional'
    && matchStrategy(model.instructions[p.instruction], history[p.history].createdBy) === 'text');

  // A Dockerfile that matched nothing of an image with layers of its own says nothing about it.
  const userLayers = index.layers.length > (boundary === null ? 0 : boundary.k);
  const matchedNothing = userLayers && pairs.every((p) => p.instruction === null);
  if (matchedNothing && reasons.length === 0 && !unreconciled) {
    reasons.push('No Dockerfile instruction matches the image.');
  }

  let status;
  if (matchedNothing || unreconciled || none.length > 0 || unmatched.length > 0 || finalStage === null || found === null) status = 'mismatch';
  else if (textPositional.length > 0) status = 'partial';
  else status = 'aligned';

  if (status === 'mismatch') {
    if (unreconciled) reasons.unshift('The history does not reconcile with the layers.');
    warnings.push(makeWarning(MODULE, 'ALIGNMENT_MISMATCH', 'warn',
      `${found === null ? 'The Dockerfile could not be compared with the image history' : 'The Dockerfile does not match the image history'}, so sizes are reported by layer only, not by line. `
      + (reasons.length > 0 ? reasons.join(' ') : ''),
      {
        unmatchedInstructions: unmatched.map((i) => ({ instruction: i, line: model.instructions[i].lineStart })),
        unmatchedHistory: none,
        reasons,
      }));
  } else if (status === 'partial') {
    const lineOf = (p) => `line ${model.instructions[p.instruction].lineStart}`;
    const list = (ps) => `${ps.slice(0, 10).map(lineOf).join(', ')}${ps.length > 10 ? ` and ${ps.length - 10} more` : ''}`;
    const edited = textPositional.filter((p) => textMismatch(model.instructions[p.instruction], history[p.history].createdBy) === 'edited');
    const details = { pairs: textPositional.map((p) => ({ history: p.history, instruction: p.instruction })) };
    if (edited.length > 0) {
      warnings.push(makeWarning(MODULE, 'ALIGNMENT_PARTIAL', 'warn',
        `The Dockerfile was edited after this image was built: the command on ${list(edited)} differs from the image history `
        + 'and was matched by order only. No automatic fix is offered for those lines; rebuild the image and run again.',
        details));
    } else {
      warnings.push(makeWarning(MODULE, 'ALIGNMENT_PARTIAL', 'info',
        `The history records the command on ${list(textPositional)} in another form (expanded build variables, or a shell `
        + 'set by the base image), so it was matched by order only.',
        details));
    }
  }

  let baseHistoryCount = layerRule;
  if (baseHistoryCount !== null && firstPaired !== null && firstPaired < baseHistoryCount) baseHistoryCount = firstPaired;

  return {
    status,
    baseHistoryCount,
    baseLayerCount: boundary === null ? null : boundary.k,
    baseBoundaryMethod: boundary === null ? 'none' : 'diff-id-prefix',
    finalStage: finalStage === null ? null : finalStage.index,
    pairs,
    unmatchedInstructions: unmatched,
    builder: detectBuilder(history, pairs),
    baseShell,
    warnings,
  };
}

/**
 * The shell each instruction's command was recorded behind. A Dockerfile that
 * has not yet said SHELL inherits the base image's: the base inspect names it,
 * and when the Dockerfile never says SHELL the image's own config still holds it.
 */
function effectiveShells(index, instructions, baseRef) {
  const usable = (s) => (Array.isArray(s) && s.length > 0 && s.every((w) => typeof w === 'string') ? s : null);
  const firstShell = instructions.findIndex((ins) => ins.keyword === 'SHELL');
  const baseShell = usable(baseRef?.shell) ?? (firstShell < 0 ? usable(index.config?.shell) : null);
  const inherited = new Set(baseShell === null ? [] : instructions.slice(0, firstShell < 0 ? instructions.length : firstShell).map((ins) => ins.index));
  const shellOf = (ins) => {
    if (ins.keyword === 'RUN' && ins.form === 'exec') return null;
    return inherited.has(ins.index) ? baseShell : prefixShell(ins);
  };
  return { baseShell, shellOf };
}

function markBase(p, method) {
  p.instruction = null;
  p.confidence = 'base';
  p.method = method;
  p.note = null;
}

/**
 * The base boundary. Returns null (and pushes the warning) when no exact
 * boundary exists.
 * @returns {{ k: number, hardStart: number, layerRule: number }|null}
 *   k: base layer count; hardStart: index after the last base layer's entry;
 *   layerRule: smallest i with a user layer, or history.length.
 */
function findBaseBoundary(index, baseRef, warnings) {
  if (baseRef === null || baseRef === undefined) {
    warnings.push(makeWarning(MODULE, WarningCode.BASE_BOUNDARY_UNKNOWN, 'info',
      'No `docker inspect` of the base image was given, so base and user layers are not separated.'));
    return null;
  }
  const own = index.layers.map((l) => l.diffId);
  if (own.length > 0 && own.every((d) => d === null)) {
    warnings.push(makeWarning(MODULE, WarningCode.BASE_BOUNDARY_UNKNOWN, 'info',
      'The image has no layer diff IDs (history-only input), so the base image inspect cannot be matched to it.'));
    return null;
  }
  const want = baseRef.diffIds;
  let k = 0;
  while (k < want.length && k < own.length && own[k] !== null && own[k] === want[k]) k++;
  if (k < want.length) {
    warnings.push(makeWarning(MODULE, WarningCode.BASE_IMAGE_NOT_PREFIX, 'warn',
      `The inspected image is not this image's base: only ${k} of its ${want.length} layers are shared. `
      + 'Base and user layers are not separated.',
      { k, expected: want.length }));
    return null;
  }
  const history = index.history;
  let hardStart = 0;
  for (let i = 0; i < history.length; i++) {
    if (history[i].layer !== null && history[i].layer < k) hardStart = i + 1;
  }
  let layerRule = history.length;
  for (let i = 0; i < history.length; i++) {
    if (history[i].layer !== null && history[i].layer >= k) {
      layerRule = i;
      break;
    }
  }
  // The base's own history length settles which empty entries are the base's.
  const count = baseRef.historyCount;
  if (Number.isInteger(count) && count >= hardStart && count <= layerRule) return { k, hardStart: count, layerRule: count, exact: true };
  return { k, hardStart, layerRule, exact: false };
}

/**
 * The final stage's instructions after those of the stages it derives from,
 * FROM excluded. Exported for attribute.js (lineage).
 */
export function lineageInstructions(model, finalStage) {
  const chain = [];
  const seen = new Set();
  let stage = finalStage;
  while (stage && !seen.has(stage.index)) {
    seen.add(stage.index);
    chain.unshift(stage);
    const ref = stage.from.stageRef;
    stage = ref === null || ref === undefined ? null : model.stages[ref] ?? null;
  }
  const out = [];
  for (const s of chain) {
    for (const i of s.instructions) {
      const ins = model.instructions[i];
      if (ins && ins.keyword !== 'FROM') out.push(ins);
    }
  }
  return out;
}

/**
 * Longest order-preserving matching on `normalized` equality; ties prefer
 * later entries. Returns [instructionOffset, entryOffset] pairs in order, or
 * null when the two sides are too long to compare (ANCHOR_CELL_LIMIT).
 */
function anchorMatches(instructions, entries, shellOf) {
  let m = instructions.length;
  let n = entries.length;
  if (m === 0 || n === 0) return [];
  // Every text is normalized once and compared as a number: the table below
  // is m × n cells, and neither side's length is ours to choose.
  const ids = new Map();
  const idOf = (text) => {
    if (!ids.has(text)) ids.set(text, ids.size);
    return ids.get(text);
  };
  const byShell = new Map();
  const entriesFor = (shell) => {
    const key = shell === null ? '' : JSON.stringify(shell);
    if (!byShell.has(key)) {
      if (byShell.size >= ANCHOR_SHELL_LIMIT) return null;
      byShell.set(key, entries.map((h) => ({
        keyword: historyKeyword(h.createdBy, shell),
        id: idOf(normalizeHistoryCommand(h.createdBy, shell)),
      })));
    }
    return byShell.get(key);
  };
  const eq = instructions.map((ins) => {
    const text = dockerfileCommandText(ins);
    if (text === null) return () => false;
    const seen = entriesFor(shellOf(ins));
    if (seen === null) return () => false;
    const want = idOf(normalizeDockerfileCommand(text));
    // matchStrategy 'text': a COPY/ADD is compared only with a BuildKit-form entry.
    const copy = ins.keyword === 'COPY' || ins.keyword === 'ADD' ? `${ins.keyword} ` : null;
    return (j) => seen[j].id === want && seen[j].keyword === ins.keyword
      && (copy === null || (entries[j].createdBy.startsWith(copy) && sameOwnerFlags(ins, entries[j].createdBy)));
  });
  // A common tail is matched as it stands, as the walk below would: the table is for what is before it.
  const tail = [];
  while (m > 0 && n > 0 && eq[m - 1](n - 1)) tail.push([--m, --n]);
  tail.reverse();
  if (m * n > ANCHOR_CELL_LIMIT) return null;
  // dp[i][j] = LCS of instructions[0, i) and entries[0, j)
  const dp = [];
  for (let i = 0; i <= m; i++) dp.push(new Uint16Array(n + 1));
  for (let i = 1; i <= m; i++) {
    const row = dp[i];
    const prev = dp[i - 1];
    const isEq = eq[i - 1];
    for (let j = 1; j <= n; j++) {
      row[j] = isEq(j - 1) ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    }
  }
  const out = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (dp[i][j] === dp[i - 1][j - 1] + 1 && eq[i - 1](j - 1)) {
      out.unshift([i - 1, j - 1]);
      i--;
      j--;
    } else if (dp[i - 1][j] === dp[i][j]) {
      i--; // drop the instruction first: earlier instructions then keep the rightmost entries
    } else {
      j--;
    }
  }
  return [...out, ...tail];
}

/**
 * BuildKit records `--chown` and `--chmod` of a COPY/ADD with their values
 * expanded. They must agree with the instruction's, unless the instruction
 * writes its value with a build variable (which cannot be compared).
 */
function sameOwnerFlags(ins, createdBy) {
  const recorded = historyCopyFlags(createdBy).flags;
  for (const name of ['chown', 'chmod']) {
    const written = Object.hasOwn(ins.flags ?? {}, name) ? ins.flags[name] : undefined;
    const seen = Object.hasOwn(recorded, name) ? recorded[name] : undefined;
    if (typeof written === 'string' && written.includes('$')) continue;
    if (written !== seen) return false;
  }
  return true;
}

// `<shell> -c`, as a base image's own SHELL would put in front of a command.
const SHELL_PREFIX = /^[^\s;&|]+(?: [^\s;&|]+){0,6} (?:-[A-Za-z]*c|-Command|\/[cC])$/;

/**
 * Why a text-strategy instruction that was paired by order does not match its
 * entry's text:
 *   'variables'  a COPY/ADD written with build variables, recorded expanded
 *   'shell'      the entry is the same command behind a shell this Dockerfile
 *                does not set (the base image's SHELL is not known)
 *   'edited'     anything else: the line no longer says what was built
 * Only 'edited' means the measurements of the layer no longer describe the line.
 * @param {import('./types.js').Instruction} ins
 * @param {string} createdBy
 * @returns {'variables'|'shell'|'edited'}
 */
export function textMismatch(ins, createdBy) {
  if (ins.keyword === 'COPY' || ins.keyword === 'ADD') return ins.raw.includes('$') ? 'variables' : 'edited';
  const text = dockerfileCommandText(ins);
  if (text === null) return 'edited';
  const want = normalizeDockerfileCommand(text);
  const got = normalizeHistoryCommand(createdBy, null);
  if (want !== '' && got.endsWith(` ${want}`) && SHELL_PREFIX.test(got.slice(0, got.length - want.length - 1))) return 'shell';
  return 'edited';
}

/**
 * For a pair `textMismatch` calls 'shell': the program the entry ran the
 * command with (`/bin/bash`, `powershell`), else null.
 */
export function recordedShell(ins, createdBy) {
  if (textMismatch(ins, createdBy) !== 'shell') return null;
  return normalizeHistoryCommand(createdBy, null).split(' ')[0];
}

/** Why a pair is positional rather than normalized. */
function positionalNote(ins, h, index) {
  if (matchStrategy(ins, h.createdBy) === 'position-only') {
    if (ins.keyword === 'COPY' || ins.keyword === 'ADD') return `legacy builder records ${ins.keyword} as a content hash, not its sources`;
    if (ins.keyword === 'RUN') return 'heredoc script with a shebang is recorded without its text';
    return `${ins.keyword} is matched by position only`;
  }
  if (isTruncated(h, index)) return 'history text is truncated (run docker history with --no-trunc)';
  return 'command text differs from the Dockerfile after normalization';
}

function isTruncated(h, index) {
  const w = index.warnings?.find((x) => x.code === 'HISTORY_TRUNCATED');
  if (w?.details?.entries?.includes(h.index)) return true;
  return h.createdBy.endsWith(ELLIPSIS);
}

/**
 * The builder that wrote the aligned (non-base) entries.
 * @returns {'buildkit'|'legacy'|'mixed'|'unknown'}
 */
function detectBuilder(history, pairs) {
  let buildkit = 0;
  let legacy = 0;
  for (const p of pairs) {
    if (p.confidence === 'base') continue;
    const kind = classifyEntry(history[p.history]);
    if (kind === 'buildkit') buildkit++;
    else if (kind === 'legacy') legacy++;
  }
  if (buildkit > 0 && legacy > 0) return 'mixed';
  if (buildkit > 0) return 'buildkit';
  if (legacy > 0) return 'legacy';
  return 'unknown';
}

function classifyEntry(h) {
  const s = h.createdBy;
  if (h.comment === BUILDKIT_COMMENT || s.endsWith(' # buildkit')) return 'buildkit';
  if (s.includes('#(nop)') || /^\|\d+ /.test(s) || s.startsWith('/')) return 'legacy';
  // An instruction keyword with neither BuildKit mark is another builder's entry (kaniko
  // records the instruction as written): not BuildKit, so nothing BuildKit-only is proposed.
  return 'unknown';
}

function describe(items, noun) {
  if (items.length === 0) return `no ${noun}`;
  const plural = items.length === 1 ? noun : `${noun.replace(/y$/, 'ie')}s`;
  const where = items.map((x) => (x.lineStart !== undefined ? `line ${x.lineStart}` : `#${x.index}`)).join(', ');
  return `${items.length} ${plural} (${where})`;
}
