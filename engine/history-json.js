// history-json.js — build history → HistoryEntry[]; `docker history` JSON → ImageIndex (degraded).
//
// parseConfigHistory(history) turns an image config's `history` array
// (oldest first) into HistoryEntry[]. image-reader uses it for the tar path.
// `created_by` is kept verbatim in every format: BuildKit
// (`RUN /bin/sh -c … # buildkit`, `RUN |2 K=V … /bin/sh -c …`, bare `WORKDIR /x`),
// legacy (`/bin/sh -c #(nop)  CMD […]`, `/bin/sh -c apt-get …`) and base-image
// entries (`# debian.sh …`, `/bin/sh -c #(nop) ADD file:… in /`). Nothing here
// interprets it: command-text.js extracts and normalizes the command, and
// matching entries to instructions is align's job.
//
// parseHistoryJson(text) accepts:
//   - `docker history --no-trunc [--human=false] --format '{{json .}}'`: one
//     object per line, keys ID, CreatedAt, CreatedBy, Size, Comment, …
//   - a JSON array of those objects, or of Engine API `/images/{name}/history`
//     objects (keys Id, Created as unix seconds, CreatedBy, Size as a number,
//     Comment).
// Both list the newest entry first; HistoryEntry order is oldest first, as in
// the config. The format carries no `empty_layer` flag, so an entry is empty
// exactly when its Size is 0 (true for every fixture image), and every other
// entry gets one LayerInfo.
//
// What the format loses, and how the output reflects it:
//   - Size is `docker history`'s SIZE, stored in LayerInfo.tarBytes with
//     sizeSource 'history' and sizePrecision 'approximate', always: it is disk
//     usage in 4 KiB blocks, not the tar length (0.08 % to 540 % above it on the
//     fixtures), whether printed as an integer (--human=false) or rounded
//     (`532MB`, `16.4kB`, `0B`; decimal units, binary `KiB`… also accepted).
//     contentBytes is 0: it is Σ FileEntry.size and `files` is empty (§3).
//   - The CLI prints CreatedBy with tabs replaced by spaces, so createdBy can
//     differ from the config's created_by in whitespace. Without --no-trunc it
//     also cuts CreatedBy to 45 characters ending in '…' (HISTORY_TRUNCATED).
//   - Comment `""` (legacy builder) → null, as for a config entry without one.
//   - ID is not read. Under the containerd image store it is not the config
//     digest, so imageId is null.
//
// Warning codes (module 'history-json'):
//   HISTORY_SIZES_APPROXIMATE   always (info): the sizes are disk usage;
//                               details.humanReadable counts rounded Sizes
//   HISTORY_TRUNCATED           at least one CreatedBy was cut short (warn); those
//                               entries cannot be matched by command text
// Throws HISTORY_JSON_INVALID (§7) when the text is not one of the accepted
// forms, holds no entries, or an entry lacks a usable CreatedBy or Size.

import { EngineError, ErrorCode, makeWarning } from './errors.js';

const MODULE = 'history-json';

// go-units prints decimal units (kB, MB, …); binary units are accepted too.
const HUMAN_SIZE = /^([0-9]+(?:\.[0-9]*)?(?:e[+-]?[0-9]+)?)\s*([kKMGTPEZY]?)(i?)[bB]$/;
// docker CLI's formatter.Ellipsis(createdBy, 45) without --no-trunc.
const TRUNC_WIDTH = 45;
const ELLIPSIS = '\u2026';
const UNIT_POWER = { '': 0, k: 1, K: 1, M: 2, G: 3, T: 4, P: 5, E: 6, Z: 7, Y: 8 };

/**
 * @param {unknown} history   config.history; anything but an array → []
 * @returns {import('./types.js').HistoryEntry[]}  `layer` is null on every entry;
 *          the caller links entries to layers once it knows the layer count.
 */
export function parseConfigHistory(history) {
  const raw = Array.isArray(history) ? history : [];
  return raw.map((h, index) => ({
    index,
    created: typeof h?.created === 'string' ? h.created : null,
    createdBy: typeof h?.created_by === 'string' ? h.created_by : '',
    emptyLayer: h?.empty_layer === true,
    comment: typeof h?.comment === 'string' ? h.comment : null,
    layer: null,
  }));
}

/**
 * @param {string} text
 * @returns {import('./types.js').ImageIndex}
 */
export function parseHistoryJson(text) {
  if (typeof text !== 'string') invalid('History input is not text.');
  const rows = readRows(text);
  if (rows.length === 0) invalid('The history input holds no entries.');

  const warnings = [];
  const history = [];
  const layers = [];
  let humanReadable = 0;
  const truncated = [];
  // Newest first in the input; oldest first in the index.
  for (let i = rows.length - 1; i >= 0; i--) {
    const { row, where } = rows[i];
    const createdBy = row.CreatedBy;
    if (typeof createdBy !== 'string') invalid(`History ${where} has no CreatedBy string.`, { entry: where });
    const size = readSize(row.Size, where);
    if (size.rounded) humanReadable++;
    if (createdBy.endsWith(ELLIPSIS) && [...createdBy].length <= TRUNC_WIDTH) truncated.push(history.length);

    const entry = {
      index: history.length,
      created: readCreated(row),
      createdBy,
      emptyLayer: size.bytes === 0,
      comment: typeof row.Comment === 'string' && row.Comment !== '' ? row.Comment : null,
      layer: null,
    };
    if (!entry.emptyLayer) {
      entry.layer = layers.length;
      layers.push({
        index: layers.length,
        diffId: null,
        blobDigest: null,
        blobPath: '',
        blobOffset: 0,
        blobLength: 0,
        compression: 'none',
        tarBytes: size.bytes,
        contentBytes: 0,
        fileStart: 0,
        fileEnd: 0,
        history: entry.index,
        sizePrecision: 'approximate',
        sizeSource: 'history',
      });
    }
    history.push(entry);
  }

  warnings.push(makeWarning(MODULE, 'HISTORY_SIZES_APPROXIMATE', 'info',
    'Layer sizes come from `docker history`, which reports disk usage in 4 KiB blocks, not layer bytes; '
    + 'on the test images they ran 0.08 % to 540 % above the real layer size. Use a `docker save` archive for real sizes.',
    { humanReadable }));

  if (truncated.length > 0) {
    warnings.push(makeWarning(MODULE, 'HISTORY_TRUNCATED', 'warn',
      'Some history commands are cut short, so they cannot be matched to Dockerfile lines by text. '
      + 'Use `docker history --no-trunc`.',
      { entries: truncated }));
  }

  return {
    schemaVersion: 1,
    sourceKind: 'history-json',
    layout: null,
    imageId: null,
    repoTags: [],
    architecture: null,
    os: null,
    layers,
    history,
    files: [],
    captured: [],
    dpkgSummaries: [],
    config: { cmd: null, entrypoint: null, workingDir: null, user: null, env: [] },
    warnings,
  };
}

/** @returns {{ row: Object, where: string }[]} in input order (newest first) */
function readRows(text) {
  const body = text.trim(); // trim() also drops a byte-order mark
  if (body.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      invalid(`The history JSON array does not parse: ${e.message}`);
    }
    if (!Array.isArray(parsed)) invalid('The history JSON is not an array.');
    return parsed.map((row, i) => checkRow(row, `entry ${i + 1}`));
  }
  const rows = [];
  body.split(/\r?\n/).forEach((line, i) => {
    if (line.trim() === '') return;
    const where = `line ${i + 1}`;
    let row;
    try {
      row = JSON.parse(line);
    } catch (e) {
      invalid(`History ${where} is not JSON: ${e.message}`, { line: i + 1 });
    }
    rows.push(checkRow(row, where));
  });
  return rows;
}

function checkRow(row, where) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    invalid(`History ${where} is not a JSON object.`, { entry: where });
  }
  return { row, where };
}

/** @returns {{ bytes: number, rounded: boolean }} */
function readSize(value, where) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { bytes: value, rounded: false };
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^[0-9]+$/.test(s)) {
      const bytes = Number(s);
      if (Number.isSafeInteger(bytes)) return { bytes, rounded: false };
    }
    const m = HUMAN_SIZE.exec(s);
    if (m) {
      const base = m[3] === 'i' ? 1024 : 1000;
      const bytes = Math.round(Number(m[1]) * base ** UNIT_POWER[m[2]]);
      if (Number.isSafeInteger(bytes)) return { bytes, rounded: true };
    }
  }
  invalid(`History ${where} has an unreadable Size ${JSON.stringify(value)}.`, { entry: where, size: value ?? null });
}

function readCreated(row) {
  if (typeof row.CreatedAt === 'string') return row.CreatedAt;
  if (typeof row.Created === 'string') return row.Created;
  if (typeof row.Created === 'number' && Number.isFinite(row.Created)) {
    const date = new Date(row.Created * 1000);
    if (!Number.isNaN(date.getTime())) return date.toISOString().replace(/\.000Z$/, 'Z');
  }
  return null;
}

function invalid(message, details) {
  throw new EngineError(ErrorCode.HISTORY_JSON_INVALID, message, details);
}
