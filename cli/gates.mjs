// gates.mjs — the pass/fail checks a CI run can set, and the size arguments they take.

import { REPORT_SCHEMA_VERSION, unverifiedSavings } from '../engine/report.js';
import { fmt } from '../engine/rules.js';

const UNITS = Object.freeze({
  b: 1, k: 1e3, kb: 1e3, m: 1e6, mb: 1e6, g: 1e9, gb: 1e9, t: 1e12, tb: 1e12,
  kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4,
});

/** '500MB', '1.5GiB', '200m', '1048576' → bytes; null when it is not a size. */
export function parseSize(text) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([A-Za-z]*)\s*$/.exec(String(text));
  if (!m) return null;
  const key = m[2].toLowerCase() || 'b';
  if (!Object.hasOwn(UNITS, key)) return null;
  const bytes = Math.round(Number(m[1]) * UNITS[key]);
  return Number.isSafeInteger(bytes) ? bytes : null;
}

/** '5%' → { percent: 5 }; '10MB' → { bytes: 10000000 }; null when it is neither. */
export function parseGrowth(text) {
  const p = /^\s*(\d+(?:\.\d+)?)\s*%\s*$/.exec(String(text));
  if (p) return Number.isFinite(Number(p[1])) ? { percent: Number(p[1]) } : null;
  const bytes = parseSize(text);
  return bytes === null ? null : { bytes };
}

/** @returns {{ baselineBytes: number, deltaBytes: number, deltaPercent: number }|null} */
export function compare(report, baseline) {
  const totals = baseline !== null && typeof baseline === 'object' && Object.hasOwn(baseline, 'totals') ? baseline.totals : null;
  const baselineBytes = totals !== null && typeof totals === 'object' && Object.hasOwn(totals, 'contentBytes') ? totals.contentBytes : undefined;
  // A size no image has is not a baseline: with it, any growth would pass.
  if (!Number.isSafeInteger(baselineBytes) || baselineBytes < 0) return null;
  if (baseline.tool?.name !== 'reslim' || baseline.schemaVersion !== REPORT_SCHEMA_VERSION) return null;
  const deltaBytes = report.totals.contentBytes - baselineBytes;
  return { baselineBytes, deltaBytes, deltaPercent: baselineBytes === 0 ? 0 : (100 * deltaBytes) / baselineBytes };
}

/**
 * @param {object} report
 * @param {{ maxSize?: number|null, maxCompressedSize?: number|null, maxSavings?: number|null,
 *           maxGrowth?: { percent?: number, bytes?: number }|null, comparison?: object|null }} limits
 * @returns {{ gate: string, ok: boolean, actual: number|null, limit: number, message: string }[]}
 */
export function evaluateGates(report, limits) {
  const gates = [];
  const t = report.totals;
  if (limits.maxSize != null) {
    const ok = t.contentBytes <= limits.maxSize;
    gates.push({ gate: 'max-size', ok, actual: t.contentBytes, limit: limits.maxSize,
      message: `image size ${fmt(t.contentBytes)} ${ok ? 'is within' : 'exceeds'} the limit of ${fmt(limits.maxSize)}` });
  }
  if (limits.maxCompressedSize != null) {
    // An archive of uncompressed layers (the classic docker image store) has no
    // compressed size of its own; the CLI then gzips the layers and sets the estimate.
    const estimated = t.compressedBytes === null && t.compressedEstimateBytes != null;
    const actual = t.compressedBytes ?? t.compressedEstimateBytes ?? null;
    const ok = actual !== null && actual <= limits.maxCompressedSize;
    gates.push({ gate: 'max-compressed-size', ok, actual, limit: limits.maxCompressedSize,
      message: actual === null
        ? 'the compressed size could not be measured: this archive stores its layers uncompressed'
        : `compressed size ${estimated ? 'of about ' : ''}${fmt(actual)} ${ok ? 'is within' : 'exceeds'} the limit of ${fmt(limits.maxCompressedSize)}`
          + (estimated ? ' (gzip estimate: the archive stores its layers uncompressed)' : '') });
  }
  if (limits.maxSavings != null) {
    const actual = report.headline.safeBytes;
    const unverified = unverifiedSavings(report.alignment, report.waste);
    if (actual > limits.maxSavings) {
      gates.push({ gate: 'max-savings', ok: false, actual, limit: limits.maxSavings,
        message: `${fmt(actual)} can be removed with no change in behaviour (allowed: ${fmt(limits.maxSavings)}); run with --fix` });
    } else if (unverified !== null) {
      // Fail closed: a Dockerfile that does not match the image hides every saving, so 0 measured is not 0 available.
      gates.push({ gate: 'max-savings', ok: false, actual: null, limit: limits.maxSavings,
        message: `the savings cannot be checked: ${unverified.reason}` });
    } else {
      gates.push({ gate: 'max-savings', ok: true, actual, limit: limits.maxSavings,
        message: `safe savings left on the table: ${fmt(actual)} (allowed: ${fmt(limits.maxSavings)})` });
    }
  }
  if (limits.maxGrowth != null) {
    const cmp = limits.comparison;
    if (!cmp) {
      gates.push({ gate: 'max-growth', ok: false, actual: null, limit: 0, message: '--max-growth needs a --baseline report with a size in it' });
    } else {
      const limit = limits.maxGrowth.percent !== undefined ? (cmp.baselineBytes * limits.maxGrowth.percent) / 100 : limits.maxGrowth.bytes;
      const ok = cmp.deltaBytes <= limit;
      const shown = limits.maxGrowth.percent !== undefined ? `${limits.maxGrowth.percent}%` : fmt(limit);
      gates.push({ gate: 'max-growth', ok, actual: cmp.deltaBytes, limit,
        message: `image ${cmp.deltaBytes >= 0 ? 'grew' : 'shrank'} by ${fmt(Math.abs(cmp.deltaBytes))} (${Math.abs(cmp.deltaPercent).toFixed(1)}%) `
          + `against the baseline; allowed growth: ${shown}` });
    }
  }
  return gates;
}
