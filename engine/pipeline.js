// pipeline.js — the one entry point that chains every engine module.
//
// It returns the `AnalysisResult` below: the accumulated `AnalysisContext` plus
// the warnings and the `ReportMeta` fields; engine/report.js turns it into the
// Report.
//
// Run order
//   indexImage | parseHistoryJson → parseBaseInspect → parseDockerfile → align →
//   resolveFs → hashCandidates → hashEntries → detectWaste →
//   [apt-log gunzip seam] → parsePackages → attribute → classifyJunk
//
//   - A tar `source` is indexed with indexImage; its history comes from the
//     tar's config and `historyJson` is ignored. Without a source, `historyJson`
//     builds a history-only index (mode 'history-only'). Neither → NO_INPUT.
//   - The hash pass (pass 2) runs only with a source, unless options.hash is
//     false, and only when hashCandidates is non-empty. waste is the only stage
//     that reads FileEntry.hash, so the hashes are written into a copy of the
//     index (the input index is never mutated) before detectWaste; resolveFs
//     and align do not read hashes and run on the pre-hash index. FileEntry
//     numbers are identical in both, so `fs` stays valid for the copy.
//   - Only parsePackages reads `index.captured`, so the apt-log gunzip seam
//     hands it `{ ...index, captured }`; every other stage, and ctx.index, see
//     the index as hashed.
//   - `signal?.throwIfAborted()` runs before each stage. indexImage and
//     hashEntries are not interruptible mid-stage yet.
//
// Warnings (flat, in this order): index, baseRef, gunzip, hash, alignment,
// packages. resolveFs, detectWaste, attribute and classifyJunk produce none;
// the DockerfileModel carries its own `issues` instead.

import { align } from './align.js';
import { attribute } from './attribute.js';
import { gunzipAptLogs } from './apt-logs.js';
import { parseBaseInspect } from './base-inspect.js';
import { parseDockerfile } from './dockerfile.js';
import { EngineError, ErrorCode, WarningCode } from './errors.js';
import { parseHistoryJson } from './history-json.js';
import { hashEntries, indexImage } from './image-reader.js';
import { classifyJunk } from './junk.js';
import { parsePackages } from './packages.js';
import { resolveFs } from './resolve-fs.js';
import { detectWaste, hashCandidates } from './waste.js';

const ENGINE_VERSION = '0.1.0';

/**
 * @typedef {import('./types.js').AnalyzeInput & { signal?: AbortSignal }} AnalyzeRequest
 */

/**
 * @typedef {Object} AnalysisContext
 * @property {import('./types.js').ImageIndex} index          with hashes written in; the input index is untouched
 * @property {import('./types.js').BaseImageRef|null} baseRef
 * @property {import('./types.js').DockerfileModel|null} model
 * @property {import('./types.js').Alignment} alignment
 * @property {import('./types.js').ResolvedFs} fs
 * @property {import('./types.js').WasteFinding[]} waste
 * @property {import('./types.js').PackageInventory} packages
 * @property {import('./types.js').Attribution} attribution
 * @property {import('./types.js').JunkFinding[]} junk
 */

/**
 * Raw result of the pipeline: the analysis context, the warnings and the findings of every module, before buildReport() shapes them into a `Report`.
 * @typedef {Object} AnalysisResult
 * @property {'full'|'history-only'} mode
 * @property {import('./types.js').ReportMeta} meta
 * @property {AnalysisContext} ctx
 * @property {import('./types.js').Warning[]} warnings   all modules, in pipeline order
 */

/**
 * @typedef {Object} AnalyzeIndexInput
 * @property {string|null} [dockerfile]
 * @property {string|null} [baseInspect]
 * @property {number|null} [baseHistoryCount]
 * @property {import('./types.js').ImageSource|null} [source]   needed only for the hash pass and meta
 * @property {Partial<import('./types.js').ReaderOptions>} [options]
 * @property {import('./types.js').ProgressFn} [onProgress]
 * @property {AbortSignal} [signal]
 */

/**
 * Index the input, then run every later stage.
 * @param {AnalyzeRequest} input
 * @returns {Promise<AnalysisResult>}
 * @throws {EngineError} NO_INPUT when neither `source` nor `historyJson` is given; the
 *         reader, history-json and base-inspect errors from their stages
 */
export async function analyze(input) {
  const { source, historyJson, dockerfile, baseInspect, baseHistoryCount, options, onProgress, signal } = input ?? {};
  signal?.throwIfAborted();
  let index;
  if (source != null) {
    // The pipeline's onCapture hook discards; only the index's retained copies matter.
    index = await indexImage(source, options, { onProgress, onCapture() {} });
  } else if (historyJson != null) {
    index = parseHistoryJson(historyJson);
  } else {
    throw new EngineError(ErrorCode.NO_INPUT,
      'Nothing to analyze: give a docker save tar or the output of docker history.');
  }
  return analyzeIndex(index, { dockerfile, baseInspect, baseHistoryCount, source, options, onProgress, signal });
}

/**
 * Every stage after the index exists. Tests run it on committed index dumps.
 * @param {import('./types.js').ImageIndex} index   not mutated
 * @param {AnalyzeIndexInput} [input]
 * @returns {Promise<AnalysisResult>}
 */
export async function analyzeIndex(index, input) {
  const { dockerfile, baseInspect, baseHistoryCount, source, options, onProgress, signal } = input ?? {};

  signal?.throwIfAborted();
  const baseRef = baseInspect == null ? null : parseBaseInspect(baseInspect);
  if (baseRef !== null && Number.isInteger(baseHistoryCount) && baseHistoryCount >= 0) baseRef.historyCount = baseHistoryCount;

  signal?.throwIfAborted();
  const model = dockerfile == null ? null : parseDockerfile(dockerfile);

  signal?.throwIfAborted();
  const alignment = alignWithFallback(index, model, baseRef);

  signal?.throwIfAborted();
  const fs = resolveFs(index);

  // Pass 2: hash the size-collision candidates, only for a tar we can re-open.
  signal?.throwIfAborted();
  let hashedIndex = index;
  let hashWarnings = [];
  let hashingRan = false;
  if (source != null && options?.hash !== false) {
    const candidates = hashCandidates(index, fs);
    if (candidates.length > 0) {
      const results = await hashEntries(source, index, candidates, onProgress);
      hashWarnings = [...(results.warnings ?? [])];
      hashedIndex = withHashes(index, results);
      hashingRan = !hashWarnings.some((w) => w.code === WarningCode.SUBTLE_CRYPTO_UNAVAILABLE);
    }
  }

  signal?.throwIfAborted();
  const waste = detectWaste(hashedIndex, fs, alignment);

  // Rotated apt logs (`*.gz`) among the captured files are inflated here, so
  // `packages` stays synchronous.
  signal?.throwIfAborted();
  const gunzipped = await gunzipAptLogs(hashedIndex.captured, { signal });
  const packagesIndex = { ...hashedIndex, captured: gunzipped.captured };

  signal?.throwIfAborted();
  const packages = parsePackages(packagesIndex, fs);

  signal?.throwIfAborted();
  const attribution = attribute({ index: hashedIndex, fs, alignment, model, packages });

  signal?.throwIfAborted();
  const junk = classifyJunk({ index: hashedIndex, fs, packages, attribution, model, alignment });

  const warnings = [
    ...(hashedIndex.warnings ?? []),
    ...(baseRef?.warnings ?? []),
    ...gunzipped.warnings,
    ...hashWarnings,
    ...(alignment.warnings ?? []),
    ...(packages.warnings ?? []),
  ];

  return {
    mode: index.sourceKind === 'history-json' ? 'history-only' : 'full',
    meta: {
      sourceName: typeof source?.name === 'string' ? source.name : null,
      sourceBytes: typeof source?.size === 'number' ? source.size : null,
      dockerfileProvided: model !== null,
      baseInspectProvided: baseRef !== null,
      hashingRan,
      engineVersion: ENGINE_VERSION,
    },
    ctx: { index: hashedIndex, baseRef, model, alignment, fs, waste, packages, attribution, junk },
    warnings,
  };
}

/**
 * align(), plus a base boundary read off the alignment itself when no base
 * inspect was given: with every final-stage instruction matched to history
 * (status 'aligned', or 'partial' only because the history spells build variables
 * out — never when a line was edited after the build), the layers below the first matched instruction can only
 * be the base image's. The boundary is then fed back as a diff-id prefix so
 * every consumer sees one consistent Alignment; `baseBoundaryMethod` says
 * 'dockerfile-alignment' and BASE_BOUNDARY_UNKNOWN is dropped.
 */
function alignWithFallback(index, model, baseRef) {
  const first = align(index, model, baseRef);
  const edited = first.warnings.some((w) => w.code === 'ALIGNMENT_PARTIAL' && w.severity !== 'info');
  const usable = first.status === 'aligned' || (first.status === 'partial' && !edited);
  if (model === null || !usable || first.baseLayerCount !== null) return first;
  const firstOwn = first.pairs.find((p) => p.instruction !== null);
  if (!firstOwn) return first;
  let k = 0;
  for (const p of first.pairs) {
    if (p.history >= firstOwn.history) break;
    if (p.layer !== null) k++;
  }
  const diffIds = index.layers.slice(0, k).map((l) => l.diffId);
  if (k === 0 || diffIds.some((d) => typeof d !== 'string')) return first;
  const second = align(index, model, { id: null, repoTags: [], diffIds, shell: null, historyCount: null, warnings: [] });
  if (second.status !== first.status || second.baseLayerCount !== k) return first;
  return {
    ...second,
    baseBoundaryMethod: 'dockerfile-alignment',
    warnings: second.warnings.filter((w) => w.code !== WarningCode.BASE_BOUNDARY_UNKNOWN),
  };
}

/**
 * A copy of `index` whose file entries carry the pass-2 hashes. Entries without
 * a result (or with a null one) are shared with the input, not copied.
 * @param {import('./types.js').ImageIndex} index
 * @param {import('./types.js').HashResult[]} results
 * @returns {import('./types.js').ImageIndex}
 */
function withHashes(index, results) {
  const byFile = new Map();
  for (const r of results) if (typeof r.hash === 'string') byFile.set(r.file, r.hash);
  if (byFile.size === 0) return { ...index };
  return { ...index, files: index.files.map((e, i) => (byFile.has(i) ? { ...e, hash: byFile.get(i) } : e)) };
}
