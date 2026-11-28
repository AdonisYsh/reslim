// pkgdb/pip.js — pip `*.dist-info/RECORD` reader.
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

import { parseRequirement } from './pyproject.js';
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

// ---------------------------------------------------------------- METADATA

const METADATA_PATH = /^(?:(.*)\/)?((?:site|dist)-packages)\/([^/]+)\.dist-info\/METADATA$/;

/**
 * pip `*.dist-info/METADATA` reader: the distribution's name and its `Requires-Dist`
 * headers, each as parseRequirement() reads it: the extras it asks for, and the extras
 * of this distribution its marker ties it to (`extra == "x"`). Other markers (python
 * version, platform) are not evaluated: a requirement they rule out is not installed.
 * Only the header block is read; the image reader keeps nothing past its first blank line.
 * Header lines follow RFC 822: a line starting with a space or a tab continues the one before.
 * @param {Uint8Array} bytes
 * @param {{ path: string, truncated?: boolean }} opts
 */
export function readPipMetadata(bytes, opts = {}) {
  const fmt = 'pip-metadata';
  const path = opts?.path;
  const where = typeof path === 'string' ? METADATA_PATH.exec(path) : null;
  if (!where) return unparseable(fmt, 'BAD_PATH', `${JSON.stringify(path ?? null)} is not a <site|dist>-packages/<name>-<version>.dist-info/METADATA path.`);
  const location = where[1] === undefined ? where[2] : `${where[1]}/${where[2]}`;
  const input = decodeInput(fmt, bytes, opts, { finalNewline: false });
  if (input.error) return input.error;
  const headers = [];
  for (const raw of input.text.split(/\r?\n/)) {
    if (raw === '') break;
    if ((raw[0] === ' ' || raw[0] === '\t') && headers.length > 0) {
      headers[headers.length - 1].value += ` ${raw.trim()}`;
      continue;
    }
    const colon = raw.indexOf(':');
    if (colon <= 0) return unparseable(fmt, 'SYNTAX', `"${raw.slice(0, 60)}" is not a "Name: value" header.`);
    headers.push({ name: raw.slice(0, colon).trim().toLowerCase(), value: raw.slice(colon + 1).trim() });
  }
  const name = headers.find((h) => h.name === 'name')?.value ?? '';
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name)) return unparseable(fmt, 'BAD_VALUE', `The Name header ${JSON.stringify(name)} is not a distribution name.`);
  const requires = headers.filter((h) => h.name === 'requires-dist').map((h) => parseRequirement(h.value)).filter((r) => r !== null);
  return {
    status: 'ok',
    format: fmt,
    name,
    normalizedName: name.toLowerCase().replace(/[-_.]+/g, '-'),
    location,
    distInfo: where[3],
    requires,
    warnings: [],
  };
}

/**
 * What readPipMetadata reads of a METADATA file, as the image reader keeps it: the `Name`
 * and `Requires-Dist` header lines (with their continuation lines), each ended by '\n'.
 * A large environment's headers (summaries, classifiers, project URLs) would otherwise
 * crowd the package databases out of the capture budget. `ended`: the header block's
 * empty line was found, so the lines are all there are.
 * @param {Uint8Array} bytes
 * @returns {{ bytes: Uint8Array, ended: boolean }}
 */
export function metadataEssentials(bytes) {
  const keep = [];
  let size = 0;
  let keeping = false;
  let at = 0;
  while (at < bytes.length) {
    let end = bytes.indexOf(0x0a, at);
    const last = end < 0;
    if (last) end = bytes.length;
    const stop = end > at && bytes[end - 1] === 0x0d ? end - 1 : end;
    if (stop === at) return { bytes: join(keep, size), ended: !last };
    const first = bytes[at];
    if (first === 0x20 || first === 0x09) {
      // A continuation line belongs to the header before it.
    } else {
      keeping = startsWithCi(bytes, at, 'name:') || startsWithCi(bytes, at, 'requires-dist:');
    }
    if (keeping) {
      keep.push(bytes.subarray(at, stop));
      size += stop - at + 1;
    }
    at = end + 1;
  }
  return { bytes: join(keep, size), ended: false };
}

function startsWithCi(bytes, at, ascii) {
  for (let k = 0; k < ascii.length; k++) {
    const b = bytes[at + k];
    if (b === undefined || (b | 0x20) !== ascii.charCodeAt(k)) return false;
  }
  return true;
}

function join(lines, size) {
  const out = new Uint8Array(size);
  let o = 0;
  for (const l of lines) {
    out.set(l, o);
    o += l.length;
    out[o++] = 0x0a;
  }
  return out;
}
