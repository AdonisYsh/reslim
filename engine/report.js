// report.js — the JSON-safe Report of one analysis, built from
// the pipeline's AnalysisResult. Pure and synchronous.
//
//   buildReport(result, { ignore, now }) → { report, ops }
//
// `ops` (recommendation id → edit operations) is for engine/dockerfile-edit.js and is not
// part of the report. The report holds no Map, typed array or FileEntry index:
// file lists become `{ count, paths }` with the first PATH_CAP paths.
//
// Sizes. `contentBytes` is the sum of the regular files' sizes over all layers
// (what the layers hold uncompressed); `visibleBytes` what the final filesystem
// shows; `wasteBytes`, bytes shipped but hidden by a later layer; `markerBytes`,
// data carried by whiteout, opaque, root and AUFS entries, which no file holds.
// visibleBytes + wasteBytes + markerBytes = contentBytes, and markerBytes stays in
// contentBytes (and so in the size gate). `compressedBytes` is the sum of the
// stored layer blobs when every non-empty layer in the archive is compressed
// (what a registry transfers), else null. All predictions are uncompressed bytes.
//
// Secrets. A history entry records the values of the build arguments in scope
// (`RUN |1 TOKEN=… /bin/sh -c …`) and the expanded values of ENV, ARG and
// LABEL. The report goes into CI logs and pull request comments, so
// `redactCreatedBy` replaces with `***`: every build-argument value; the
// value of any ENV/ARG/LABEL key that looks like a credential; and, anywhere
// in a command, what has the shape of a credential (`scrubSecrets`: a
// password in a URL, an Authorization value, a `NAME=value` or `--option
// value` with a credential's name, the well-known token formats). A secret
// written into a command in some other shape is not recognised: it is in the
// image's history for anyone who has the image, and the fix is a build secret.

import { EngineError, ErrorCode } from './errors.js';
import { RULE_ORDER, fmt, runRules } from './rules.js';

export const REPORT_SCHEMA_VERSION = 1;
const PATH_CAP = 20;
const OWNER_CAP = 8;
const TEXT_CAP = 2000;

/**
 * Every byte total of the report. The image reader already refuses an image whose bytes add up
 * past 2^53 - 1; this holds for any other index too (docker history sizes): a total past it
 * would be inexact, so the run stops with IMAGE_TOO_LARGE instead.
 */
function sum(xs) {
  let s = 0;
  for (const x of xs) {
    if (x > Number.MAX_SAFE_INTEGER - s) {
      throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
        `The image's sizes add up to more than ${Number.MAX_SAFE_INTEGER} bytes, past which they are not exact.`,
        { limit: Number.MAX_SAFE_INTEGER });
    }
    s += x;
  }
  return s;
}

function filesOf(index, files) {
  return { count: files.length, paths: files.slice(0, PATH_CAP).map((i) => `/${index.files[i].path}`) };
}

const SECRET_KEY = /pass(?:word|wd|phrase)?|pwd|secret|token|cred|private|auth|cookie|session|signature|npmrc|netrc|pypirc|(?:^|[-_.])(?:key|pat|jwt|dsn|sas)(?:$|[-_.])|api[-_.]?key|access[-_.]?key|(?:database|db|redis|mongo(?:db)?|amqp|broker|postgres|mysql|sentry)[-_.]?(?:ur[il]|dsn)/i;
const SHELL_WORD = /^(?:\/[^\s=]*|[A-Za-z]:\\[^\s=]*|cmd|powershell|pwsh)$/;
// What follows the shell in a recorded RUN: `-c`, `-ec`, `-Command`, `/S`, `/C`.
const SHELL_FLAG = /^(?:-[A-Za-z]+|\/[A-Za-z])$/;
const TOKEN_SHAPES = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abeprs]-[A-Za-z0-9-]{10,}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,}|A[KS]IA[0-9A-Z]{16}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{32,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g;

/**
 * A command with what has the shape of a credential replaced by `***`.
 * @param {string} text
 */
export function scrubSecrets(text) {
  return text
    .replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@:'"]*:[^\s/@'"]+@/gi, '$1***@')
    .replace(/\b(Bearer|Basic|token)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2***')
    .replace(/(^|[\s;&|("'])([^\s=;&|("']+)=("[^"]*"|'[^']*'|[^\s;&|)"']+)/g,
      (all, lead, key) => (SECRET_KEY.test(key) ? `${lead}${key}=***` : all))
    .replace(/(--?(?:pass(?:word|wd)?|token|secret|api-?key|access-?key|auth)(?:=|\s+))("[^"]*"|'[^']*'|[^\s;&|)]+)/gi, '$1***')
    .replace(TOKEN_SHAPES, '***');
}
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_.-]*=/;
const cap = (text) => (text.length > TEXT_CAP ? `${text.slice(0, TEXT_CAP)}…` : text);

/**
 * A history entry's `created_by` with the values of build arguments, and of
 * credential-looking ENV/ARG/LABEL keys, replaced by `***`.
 * @param {string|null} createdBy
 * @returns {string|null}
 */
export function redactCreatedBy(createdBy) {
  if (typeof createdBy !== 'string') return null;
  const text = cap(createdBy);
  const args = /^(RUN )?\|(\d+) /.exec(text);
  if (args) {
    // `|N K=V … shell -c command`: values may hold spaces, so everything up to
    // the shell word is the arguments. No shell word found: nothing after is shown.
    const words = text.slice(args[0].length).split(' ');
    const names = [];
    let at = 0;
    const shellAt = (i) => SHELL_WORD.test(words[i]) && SHELL_FLAG.test(words[i + 1] ?? '') && names.length >= Number(args[2]);
    while (at < words.length && !shellAt(at)) {
      if (ASSIGNMENT.test(words[at])) names.push(words[at].slice(0, words[at].indexOf('=')));
      at++;
    }
    const shown = names.slice(0, 50).map((n) => `${n}=***`).join(' ');
    const rest = at < words.length ? ` ${scrubSecrets(words.slice(at).join(' '))}` : ' [command hidden: it could not be told apart from the build arguments]';
    return `${args[1] ?? ''}|${args[2]}${shown ? ` ${shown}` : ''}${rest}`;
  }
  const kv = /^(?:\/bin\/sh -c #\(nop\) +)?(?:ONBUILD +)?(ENV|ARG|LABEL) +/.exec(text);
  if (kv) {
    const words = text.slice(kv[0].length).split(' ');
    // The legacy `ENV KEY value` form has no `=`: the first word is the key.
    if (!ASSIGNMENT.test(words[0])) return SECRET_KEY.test(words[0]) ? `${kv[0]}${words[0]} ***` : scrubSecrets(text);
    const out = [];
    let hiding = false;
    for (const word of words) {
      if (ASSIGNMENT.test(word)) {
        const key = word.slice(0, word.indexOf('='));
        hiding = SECRET_KEY.test(key);
        out.push(hiding ? `${key}=***` : word);
      } else if (!hiding) out.push(word); // the rest of a hidden value that holds spaces is dropped
    }
    return scrubSecrets(kv[0] + out.join(' '));
  }
  return scrubSecrets(text);
}

function bucket(index, layers) {
  return {
    contentBytes: sum(layers.map((l) => l.contentBytes)),
    tarBytes: sum(layers.map((l) => l.tarBytes)),
    layerCount: layers.length,
    fileCount: sum(layers.map((l) => l.fileEnd - l.fileStart)),
  };
}

/** Largest directories of one layer, at most `depth` segments deep. */
function topDirs(index, layer, depth = 3, limit = 5) {
  const dirs = new Map();
  for (let i = layer.fileStart; i < layer.fileEnd; i++) {
    const e = index.files[i];
    if (e.type !== 'file' || e.size === 0) continue;
    const parts = e.path.split('/');
    const dir = parts.slice(0, Math.min(depth, parts.length - 1)).join('/');
    dirs.set(dir, (dirs.get(dir) ?? 0) + e.size);
  }
  return [...dirs].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, limit)
    .map(([path, bytes]) => ({ path: `/${path}`, bytes }));
}

/**
 * Why the savings cannot be trusted to be complete, or null when they can: the
 * Dockerfile does not match the image (or was not given, or was edited after
 * the build) AND the image hides bytes a rule could have acted on. An image
 * that hides nothing has nothing to save, whatever the Dockerfile says.
 * @param {{ status?: string, editedLines?: number[] }|null|undefined} alignment  the report's `alignment`
 * @param {{ total?: number, byScope?: { user: number, baseByUser: number }|null }|null|undefined} waste  the report's `waste`
 * @returns {{ code: string, reason: string, hiddenBytes: number }|null}
 */
export function unverifiedSavings(alignment, waste) {
  const status = alignment?.status;
  let code = null;
  let reason = null;
  if (status === 'mismatch') {
    code = 'ALIGNMENT_MISMATCH';
    reason = 'the Dockerfile does not match the image (ALIGNMENT_MISMATCH); pass the Dockerfile the image was built from';
  } else if (status === 'no-dockerfile') {
    code = 'NO_DOCKERFILE';
    reason = 'no Dockerfile was given; pass the Dockerfile the image was built from (-f)';
  } else if (status === 'partial' && (alignment.editedLines?.length ?? 0) > 0) {
    code = 'ALIGNMENT_PARTIAL';
    reason = 'the Dockerfile was edited after the image was built (ALIGNMENT_PARTIAL); rebuild the image and run again';
  }
  if (code === null) return null;
  // Bytes the Dockerfile's own lines hid; with no base boundary all hidden bytes count.
  const hiddenBytes = waste?.byScope ? waste.byScope.user + waste.byScope.baseByUser : (waste?.total ?? 0);
  return hiddenBytes > 0 ? { code, reason, hiddenBytes } : null;
}

function headline(recommendations, totals, unverified) {
  const counted = recommendations.filter((r) => r.countsTowardTotal);
  const exact = (tier) => sum(counted.filter((r) => r.tier === tier && r.prediction.kind === 'exact').map((r) => r.prediction.bytes));
  const ranges = counted.filter((r) => r.tier === 2 && r.prediction.kind === 'range');
  const safeBytes = exact(1);
  const reviewExactBytes = exact(2);
  const reviewRange = { min: sum(ranges.map((r) => r.prediction.min)), max: sum(ranges.map((r) => r.prediction.max)) };
  const structuralCount = recommendations.filter((r) => r.tier === 3).length;
  const share = totals.contentBytes > 0 ? (100 * safeBytes) / totals.contentBytes : 0;
  const reviewMin = sum([reviewExactBytes, reviewRange.min]);
  const reviewMax = sum([reviewExactBytes, reviewRange.max]);
  const parts = [];
  if (safeBytes > 0) parts.push(`${fmt(safeBytes)} (${share.toFixed(1)}%) can be removed with no change in behaviour.`);
  else if (unverified !== null) {
    parts.push(`The saving could not be checked: ${unverified.reason}. ${fmt(unverified.hiddenBytes)} is stored but hidden by later layers, so a risk-free saving may exist.`);
  } else parts.push('No risk-free saving was found.');
  if (reviewMax > 0) {
    parts.push(`A further ${reviewMin === reviewMax ? fmt(reviewMin) : `${fmt(reviewMin)} to ${fmt(reviewMax)}`} is possible with trade-offs to review.`);
  }
  if (structuralCount > 0) parts.push(`${structuralCount} structural ${structuralCount === 1 ? 'idea needs' : 'ideas need'} your own testing.`);
  return {
    safeBytes,
    safeShare: Number(share.toFixed(2)),
    reviewExactBytes,
    reviewRange,
    structuralCount,
    // Original names, kept for consumers of the original shape.
    tier1Bytes: safeBytes,
    tier2ExactBytes: reviewExactBytes,
    tier2Range: reviewRange,
    tier3Count: structuralCount,
    text: parts.join(' '),
  };
}

/**
 * Where each layer's stored bytes come from, by the Dockerfile line that wrote
 * the layer: the largest owners (a package, or a path rule such as a cache
 * directory) with the confidence of the label. Base layers are one row each.
 */
function lineAttribution(ctx, k) {
  const { index, model, attribution, packages } = ctx;
  const byId = new Map((packages?.packages ?? []).map((p) => [p.id, p]));
  return (attribution?.layers ?? []).map((la) => {
    const ins = la.instruction === null || !model ? null : model.instructions[la.instruction] ?? null;
    const commands = ins !== null && Array.isArray(ins.commands) ? ins.commands : null;
    const byConfidence = { certain: 0, probable: 0, weak: 0, none: la.unattributedBytes };
    for (const g of la.groups) byConfidence[g.confidence] += g.bytes;
    const groups = [...la.groups].sort((a, b) => b.bytes - a.bytes);
    return {
      layer: la.layer,
      isBase: k === null ? null : la.layer < k,
      line: ins === null ? null : ins.lineStart,
      lineEnd: ins === null ? null : ins.lineEnd,
      keyword: ins === null ? null : ins.keyword,
      totalBytes: la.totalBytes,
      unattributedBytes: la.unattributedBytes,
      byConfidence,
      ownerCount: groups.length,
      owners: groups.slice(0, OWNER_CAP).map((g) => {
        const pkg = g.owner.kind === 'package' ? byId.get(g.owner.packageId) ?? null : null;
        return {
          kind: g.owner.kind,
          name: g.owner.kind === 'package' ? g.owner.packageId : g.owner.rule,
          detail: g.owner.kind === 'package' ? pkg?.version ?? null : g.owner.evidence,
          bytes: g.bytes,
          fileCount: g.files.length,
          confidence: g.confidence,
          command: g.command === null || commands === null ? null : cap(commands[g.command]?.text ?? '') || null,
        };
      }),
      unattributedTop: la.unattributedTop.slice(0, 5).map((d) => ({ path: `/${d.path}`, bytes: d.bytes })),
    };
  });
}

/**
 * @param {import('./pipeline.js').AnalysisResult} result
 * @param {{ ignore?: Iterable<string>, now?: Date, toolVersion?: string }} [options]
 */
export function buildReport(result, options = {}) {
  const { mode, meta, ctx, warnings } = result;
  const { index, alignment, fs, model } = ctx;
  const { recommendations, ops, edited } = runRules(ctx, { ignore: options.ignore });

  const pairOfLayer = new Map();
  // Lines only from an alignment that holds: under a mismatch a pairing is a guess (reported by layer only).
  if (alignment.status === 'aligned' || alignment.status === 'partial') {
    for (const p of alignment.pairs) if (p.layer !== null) pairOfLayer.set(p.layer, p);
  }
  const k = alignment.baseLayerCount;
  const wastedHere = new Map();
  for (const w of ctx.waste) wastedHere.set(w.storedIn, (wastedHere.get(w.storedIn) ?? 0) + w.bytes);

  const compressedKnown = index.sourceKind === 'tar' && index.layers.length > 0
    && index.layers.every((l) => l.compression !== 'none' || l.tarBytes <= 1024);
  const layers = index.layers.map((l) => {
    const pair = pairOfLayer.get(l.index) ?? null;
    const ins = pair !== null && pair.instruction !== null && model ? model.instructions[pair.instruction] ?? null : null;
    const h = l.history === null ? null : index.history[l.history] ?? null;
    return {
      layer: l.index,
      isBase: k === null ? null : l.index < k,
      contentBytes: l.contentBytes,
      tarBytes: l.tarBytes,
      compressedBytes: compressedKnown ? l.blobLength : null,
      sizePrecision: l.sizePrecision,
      wastedHere: wastedHere.get(l.index) ?? 0,
      markerBytes: l.markerBytes ?? 0,
      entryCount: l.entryCount ?? l.fileEnd - l.fileStart,
      createdBy: h === null ? null : redactCreatedBy(h.createdBy),
      instruction: ins === null ? null : ins.index,
      line: ins === null ? null : ins.lineStart,
      lineEnd: ins === null ? null : ins.lineEnd,
      keyword: ins === null ? null : ins.keyword,
      alignConfidence: pair === null ? null : pair.confidence,
      topDirs: topDirs(index, l),
    };
  });

  const all = bucket(index, index.layers);
  const wasteBytes = sum(ctx.waste.map((w) => w.bytes));
  const totals = {
    ...all,
    compressedBytes: compressedKnown ? sum(index.layers.map((l) => l.blobLength)) : null,
    // Set by the CLI when a compressed-size check runs on an archive of uncompressed layers.
    compressedEstimateBytes: null,
    visibleBytes: fs.visibleBytes,
    wasteBytes,
    markerBytes: sum(index.layers.map((l) => l.markerBytes ?? 0)),
    boundaryKnown: k !== null,
    base: k === null ? null : bucket(index, index.layers.slice(0, k)),
    user: k === null ? null : bucket(index, index.layers.slice(k)),
  };

  const byScope = { user: 0, baseByUser: 0, base: 0 };
  for (const w of ctx.waste) byScope[w.scope === 'base-by-user' ? 'baseByUser' : w.scope] += w.bytes;
  const byCategory = {};
  for (const j of ctx.junk) byCategory[j.category] = (byCategory[j.category] ?? 0) + j.bytes;

  const largestFiles = [];
  for (const [path, i] of fs.visible) {
    const e = index.files[i];
    if (e.type === 'file' && e.size >= 1e6) largestFiles.push({ path: `/${path}`, bytes: e.size, layer: e.layer });
  }
  largestFiles.sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : 1));

  const pkgs = ctx.packages?.packages ?? [];
  const managers = {};
  for (const p of pkgs) {
    managers[p.manager] ??= { count: 0, bytes: 0 };
    managers[p.manager].count++;
    managers[p.manager].bytes = sum([managers[p.manager].bytes, p.measuredBytes]);
  }

  const sourceLines = model ? model.text.split('\n') : [];
  const withOriginal = (rw) => (rw.file === 'Dockerfile'
    ? { ...rw, original: sourceLines.slice(rw.lineStart - 1, rw.lineEnd).join('\n') } : rw);
  const lineOf = (i) => (i === null || !model ? null : model.instructions[i]?.lineStart ?? null);
  const report = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: { name: 'reslim', version: options.toolVersion ?? meta.engineVersion },
    generatedAt: (options.now ?? new Date()).toISOString(),
    meta,
    mode,
    lineAttribution: model !== null && (alignment.status === 'aligned' || alignment.status === 'partial'),
    image: { id: index.imageId, tags: index.repoTags, architecture: index.architecture, os: index.os, layout: index.layout },
    totals,
    alignment: {
      status: alignment.status,
      builder: alignment.builder,
      baseLayerCount: alignment.baseLayerCount,
      baseBoundaryMethod: alignment.baseBoundaryMethod,
      unmatchedInstructions: alignment.unmatchedInstructions,
      editedLines: edited.map((i) => model.instructions[i].lineStart),
    },
    layers,
    waste: {
      total: wasteBytes,
      byScope: k === null ? null : byScope,
      findings: ctx.waste.map(({ files, ...w }) => ({
        ...w,
        storedLine: lineOf(w.storedInstruction),
        hidingLine: lineOf(w.hidingInstruction),
        directory: w.directory === null ? null : `/${w.directory}`,
        files: filesOf(index, files),
      })),
    },
    junk: {
      total: sum(ctx.junk.map((j) => j.bytes)),
      byCategory,
      findings: ctx.junk.map(({ files, ...j }) => ({ ...j, line: lineOf(j.instruction), files: filesOf(index, files) })),
    },
    packages: {
      managers,
      largest: [...pkgs].sort((a, b) => b.measuredBytes - a.measuredBytes).slice(0, 25)
        .map((p) => ({ id: p.id, manager: p.manager, name: p.name, version: p.version, bytes: p.measuredBytes, layer: p.firstLayer })),
    },
    attribution: lineAttribution(ctx, k),
    largestFiles: largestFiles.slice(0, 15),
    recommendations: recommendations.map((r) => ({
      ...r,
      rewrite: r.rewrite === null ? null : withOriginal(r.rewrite),
      rewrites: r.rewrites.map(withOriginal),
      lines: r.instructions.map((i) => model.instructions[i]).filter(Boolean).map((ins) => ({ start: ins.lineStart, end: ins.lineEnd })),
    })),
    headline: headline(recommendations, totals, unverifiedSavings(alignment, { total: wasteBytes, byScope: k === null ? null : byScope })),
    rules: RULE_ORDER,
    warnings,
  };
  return { report, ops };
}
