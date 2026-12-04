// apt-logs.js — gunzips rotated apt history logs before `packages` reads them
// (plan decision D5 → a: the pipeline decompresses, so `packages` stays
// synchronous and needs no inflate code of its own).
//
//   gunzipAptLogs(index.captured, { signal, maxBytes }) → { captured, warnings }
//
// Which entries: the ones `packages` reads as apt history (pkgdbFormat(path)
// === 'apt-history': var/log/apt/history.log and every var/log/apt/history.log.*)
// whose bytes start with the gzip magic 1f 8b. A copy captured with
// `truncated: true` is passed through as it is: its gzip stream is cut, and
// `packages` reports it TRUNCATED either way. Nothing else is touched. The result is a new array. A decompressed log
// is a new object `{ ...entry, bytes }`; every other entry is the same object.
// Neither the array nor any entry is modified. Each log is decompressed once,
// so a log gzipped twice still reaches `packages` as GZIP.
//
// Hostile input (D2). A gzip bomb must neither hang nor exhaust memory:
//   - At most `maxBytes` per log (default: the reader's captureFileLimit,
//     16 MiB). A log that inflates to more is left compressed and gets
//     APT_LOG_GZIP_TOO_LARGE. It is not cut to a prefix: readAptHistory
//     rejects a copy flagged truncated, and an unflagged prefix would read as
//     a complete log that silently lacks its newest events (a cut event looks
//     like a run that was killed, with no End-Date).
//   - At most 4 × maxBytes across all logs (by default 64 MiB, the reader's
//     captureTotalLimit), counting every byte inflated, including the bytes of
//     logs that failed or were too large; and at most MAX_GZIP_LOGS attempts
//     (apt's logrotate keeps 12 rotations; one attempt costs about 50 µs even
//     when it fails). Logs past either limit are left compressed and listed in
//     one APT_LOG_GZIP_BUDGET_EXCEEDED.
//   - The compressed bytes are fed to DecompressionStream in INPUT_CHUNK
//     pieces, not through Blob.stream(). Measured in Node 22.23 and Firefox
//     157: Blob.stream() hands over the whole blob as one chunk, and Firefox
//     inflates each input chunk completely before the reader sees any output
//     (a 512 MiB bomb fed whole took 392 ms to its first read; in 1 KiB
//     pieces, 2 ms). Deflate expands at most about 1032:1, so one piece
//     inflates to about 1 MiB, and reader.cancel() stops the stream as soon
//     as a cap is crossed. Nothing past a cap is kept.
// A corrupt or cut gzip stream is left compressed with APT_LOG_GZIP_FAILED;
// this function never throws for bad bytes.
//
// Multi-member gzip (members concatenated, valid per RFC 1952 and read in full
// by gzip -d; logrotate writes one member) is NOT supported, and fails the same
// way in every environment: APT_LOG_GZIP_FAILED, the log left compressed. The
// WHATWG Compression Streams spec treats bytes after the first member as an
// error, and Node 24 and Firefox 157 do ("Trailing junk found after the end of
// the compressed stream" / "Unexpected input after the end of stream"). Node
// 22.23 is lenient and inflates every member, so inflate() checks the gzip
// trailer's ISIZE (the last four bytes, the member's output length mod 2^32)
// against the bytes produced: they differ whenever an earlier member produced
// output, which makes Node 22 reject what Node 24 rejects. (When every earlier
// member is empty the check passes and the output is the same as for one
// member.) Trailing zero padding fails in all of them.
//
// `signal?.throwIfAborted()` runs before the first log and between logs; it
// rejects with the signal's reason.
//
// Warning codes (module 'apt-logs'), all left for `packages` to report as
// APT_LOG_GZIP as well:
//   APT_LOG_GZIP_FAILED           warn  not decompressible (corrupt, cut, padded or multi-member); details {path, cause}
//   APT_LOG_GZIP_TOO_LARGE        warn  inflates to more than maxBytes; details {path, limit}
//   APT_LOG_GZIP_BUDGET_EXCEEDED  warn  the total or the attempt limit was reached; details {limit, maxLogs, count, paths}

import { WarningCode, makeWarning } from './errors.js';
import { DEFAULT_READER_OPTIONS } from './image-reader.js';
import { pkgdbFormat } from './pkgdb/index.js';

const MODULE = 'apt-logs';
const INPUT_CHUNK = 1024;
const TOTAL_FACTOR = 4;
const PATH_LIST_MAX = 1000;

/** The most gzip logs one call decompresses. */
export const MAX_GZIP_LOGS = 1000;

/**
 * @param {import('./types.js').CapturedFile[]} captured   `index.captured`
 * @param {{ signal?: AbortSignal, maxBytes?: number }} [options]
 *        maxBytes: the most bytes one log may inflate to (default captureFileLimit)
 * @returns {Promise<{ captured: import('./types.js').CapturedFile[], warnings: import('./types.js').Warning[] }>}
 */
export async function gunzipAptLogs(captured, { signal, maxBytes = DEFAULT_READER_OPTIONS.captureFileLimit } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new TypeError(`gunzipAptLogs: maxBytes must be a non-negative integer, got ${maxBytes}`);
  }
  const list = captured ?? [];
  if (!Array.isArray(list)) throw new TypeError('gunzipAptLogs: captured must be an array');
  signal?.throwIfAborted();

  const totalLimit = TOTAL_FACTOR * maxBytes;
  const out = [];
  const warnings = [];
  const overBudget = [];
  let spent = 0;
  let attempts = 0;
  for (const entry of list) {
    if (!isGzipAptLog(entry)) {
      out.push(entry);
      continue;
    }
    const limit = Math.min(maxBytes, totalLimit - spent);
    if (attempts >= MAX_GZIP_LOGS || limit < 0) {
      overBudget.push(entry.path);
      out.push(entry);
      continue;
    }
    signal?.throwIfAborted();
    attempts++;
    const result = await inflate(entry.bytes, limit);
    spent += result.produced;
    if (result.status === 'ok') {
      out.push({ ...entry, bytes: result.bytes });
      continue;
    }
    out.push(entry);
    if (result.status === 'failed') {
      warnings.push(makeWarning(MODULE, WarningCode.APT_LOG_GZIP_FAILED, 'warn',
        `${entry.path} could not be decompressed (${result.cause}); it was left compressed.`,
        { path: entry.path, cause: result.cause }));
    } else if (limit === maxBytes) {
      warnings.push(makeWarning(MODULE, WarningCode.APT_LOG_GZIP_TOO_LARGE, 'warn',
        `${entry.path} decompresses to more than ${maxBytes} bytes; it was left compressed.`,
        { path: entry.path, limit: maxBytes }));
    } else {
      overBudget.push(entry.path);
    }
  }
  if (overBudget.length > 0) {
    warnings.push(makeWarning(MODULE, WarningCode.APT_LOG_GZIP_BUDGET_EXCEEDED, 'warn',
      `${overBudget.length} gzip-compressed apt logs were left compressed: decompressing them would pass `
      + `the ${totalLimit}-byte total or the ${MAX_GZIP_LOGS}-log limit.`,
      { limit: totalLimit, maxLogs: MAX_GZIP_LOGS, count: overBudget.length, paths: overBudget.slice(0, PATH_LIST_MAX) }));
  }
  return { captured: out, warnings };
}

/** A whole captured apt history log whose bytes carry the gzip magic. */
function isGzipAptLog(entry) {
  const bytes = entry?.bytes;
  return typeof entry?.path === 'string'
    && pkgdbFormat(entry.path) === 'apt-history'
    && entry.truncated !== true
    && bytes instanceof Uint8Array
    && bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/**
 * Inflates `bytes` while the output stays within `limit` bytes. `produced`
 * counts every output byte read, also on failure.
 * @returns {Promise<{ status: 'ok', bytes: Uint8Array, produced: number }
 *   | { status: 'too-large', produced: number }
 *   | { status: 'failed', cause: string, produced: number }>}
 */
async function inflate(bytes, limit) {
  let offset = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + INPUT_CHUNK, bytes.length);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
  const reader = source.pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks = [];
  let produced = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      produced += value.byteLength;
      if (produced > limit) {
        await reader.cancel().catch(() => {});
        return { status: 'too-large', produced };
      }
      chunks.push(value);
    }
  } catch (err) {
    return { status: 'failed', cause: String(err?.message || err), produced };
  }
  if (produced % 2 ** 32 !== readIsize(bytes)) {
    // Only a multi-member stream gets here: one valid member always ends with
    // the length of its output (the inflater has verified it).
    return { status: 'failed', cause: 'bytes follow the first gzip member (multi-member gzip is not supported)', produced };
  }
  const result = new Uint8Array(produced);
  let at = 0;
  for (const c of chunks) {
    result.set(c, at);
    at += c.byteLength;
  }
  return { status: 'ok', bytes: result, produced };
}

/** The gzip trailer's ISIZE: the last four bytes, little-endian. */
function readIsize(bytes) {
  const n = bytes.length;
  return (bytes[n - 4] | (bytes[n - 3] << 8) | (bytes[n - 2] << 16) | (bytes[n - 1] << 24)) >>> 0;
}
