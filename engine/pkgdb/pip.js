// pkgdb/pip.js — pip `*.dist-info/RECORD` reader (CONTRACTS §2.11).
//
// The package comes from the path: `<location>/<name>-<version>.dist-info/RECORD`
// with <location> a `site-packages` or `dist-packages` directory. Installers
// escape both components so that exactly one '-' separates them; any other
// directory name is BAD_PATH, since splitting it would be a guess.
// `normalizedName` is the PEP 503 form (lower case, runs of `-_.` → `-`).
//
// The body is CSV as Python's csv module writes it: rows of exactly three
// fields (path, hash, size) separated by ',', a field containing ',', '"',
// CR or LF quoted with '"' and inner quotes doubled, rows ended by LF or
// CRLF. This reader is stricter than csv.reader: a quote inside an unquoted
// field, text after a closing quote, an empty row, or an unterminated quote
// is a SYNTAX error. The consumers of RECORD (importlib.metadata, pip)
// refuse a hash without `algorithm=` and a size that is not an integer, so
// those are BAD_VALUE; an empty hash or size is allowed (RECORD itself and
// compiled .pyc files have none). The same path twice is DUPLICATE.
//
// `resolved` is the image path of a row: relative paths are joined to
// <location> with `..` resolved, absolute ones are taken from the root. A
// path that climbs above the root, or names the root, is BAD_VALUE.

import { decodeInput, parseCount, resolveImagePath, unparseable } from './text.js';

const FORMAT = 'pip-record';
const RECORD_PATH = /^(?:(.*)\/)?((?:site|dist)-packages)\/([^/]+)\.dist-info\/RECORD$/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._]*[A-Za-z0-9])?$/;
const VERSION = /^[A-Za-z0-9.+!_]+$/;
const HASH = /^[A-Za-z0-9_]+=[A-Za-z0-9_+/=-]+$/;

/**
 * @param {Uint8Array} bytes
 * @param {{ path: string, truncated?: boolean }} opts   path: the RECORD's normalized image path
 * @returns {import('../types.js').PipRecord | import('../types.js').Unparseable}
 */
export function readPipRecord(bytes, opts = {}) {
  const path = opts?.path;
  const where = typeof path === 'string' ? RECORD_PATH.exec(path) : null;
  if (!where) {
    return unparseable(FORMAT, 'BAD_PATH',
      `${JSON.stringify(path ?? null)} is not a <site|dist>-packages/<name>-<version>.dist-info/RECORD path.`);
  }
  const location = where[1] === undefined ? where[2] : `${where[1]}/${where[2]}`;
  const parts = where[3].split('-');
  if (parts.length !== 2 || !NAME.test(parts[0]) || !VERSION.test(parts[1])) {
    return unparseable(FORMAT, 'BAD_PATH',
      `The directory name "${where[3]}.dist-info" does not split into one name and one version.`);
  }
  const [name, version] = parts;

  const input = decodeInput(FORMAT, bytes, opts);
  if (input.error) return input.error;
  const rows = parseCsv(input.text);
  if (rows.error) return unparseable(FORMAT, 'SYNTAX', rows.error, rows.line);

  const files = [];
  const seen = new Map();
  for (const { fields, line } of rows) {
    if (fields.length !== 3) {
      return unparseable(FORMAT, 'SYNTAX', `The row has ${fields.length} fields; RECORD rows have 3 (path, hash, size).`, line);
    }
    const [path, hash, sizeText] = fields;
    if (path === '') return unparseable(FORMAT, 'BAD_VALUE', 'The row has an empty path.', line);
    if (hash !== '' && !HASH.test(hash)) {
      return unparseable(FORMAT, 'BAD_VALUE', `"${hash}" is not an "algorithm=digest" hash.`, line);
    }
    const size = sizeText === '' ? null : parseCount(sizeText);
    if (sizeText !== '' && size === null) {
      return unparseable(FORMAT, 'BAD_VALUE', `"${sizeText}" is not a size in bytes.`, line);
    }
    if (seen.has(path)) {
      return unparseable(FORMAT, 'DUPLICATE', `The path ${path} is listed twice (first on line ${seen.get(path)}).`, line);
    }
    seen.set(path, line);
    const resolved = resolveImagePath(location, path);
    if (resolved === null) {
      return unparseable(FORMAT, 'BAD_VALUE', `The path ${path} does not name a file inside the image.`, line);
    }
    files.push({ path, resolved, hash: hash === '' ? null : hash, size });
  }
  return {
    status: 'ok',
    format: FORMAT,
    name,
    normalizedName: name.toLowerCase().replace(/[-_.]+/g, '-'),
    version,
    location,
    files,
    warnings: [],
  };
}

/**
 * Strict CSV (see the header). Returns rows with their 1-based first line, or
 * { error, line }. `text` ends with a line terminator (decodeInput checks).
 */
function parseCsv(text) {
  const rows = [];
  const n = text.length;
  const atEnd = (k) => text[k] === '\n' || (text[k] === '\r' && text[k + 1] === '\n');
  let i = 0;
  let line = 1;
  while (i < n) {
    if (atEnd(i)) return { error: 'The line is empty.', line };
    const rowLine = line;
    const fields = [];
    for (;;) {
      let value = '';
      if (text[i] === '"') {
        i++;
        for (;;) {
          if (i >= n) return { error: 'A quoted field is not closed.', line: rowLine };
          const c = text[i];
          if (c === '"') {
            if (text[i + 1] !== '"') break;
            value += '"';
            i += 2;
            continue;
          }
          if (c === '\n') line++;
          value += c;
          i++;
        }
        i++;
        if (i < n && text[i] !== ',' && !atEnd(i)) return { error: 'Text follows a closing quote.', line };
      } else {
        const from = i;
        while (i < n && text[i] !== ',' && !atEnd(i)) {
          if (text[i] === '"') return { error: 'A quote appears inside an unquoted field.', line };
          if (text[i] === '\r') return { error: 'A carriage return appears inside an unquoted field.', line };
          i++;
        }
        value = text.slice(from, i);
      }
      fields.push(value);
      if (text[i] !== ',') break;
      i++;
    }
    if (text[i] === '\r') i++;
    i++;
    line++;
    rows.push({ fields, line: rowLine });
  }
  return rows;
}
