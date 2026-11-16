// pkgdb/text.js — pieces shared by the package-database readers (CONTRACTS §2.11).
//
// Every reader returns either `{ status: 'ok', format, …, warnings }` or an
// Unparseable result built here. The checks every text reader runs first:
//   NOT_BYTES         the input is not a Uint8Array
//   TRUNCATED         the captured copy was cut at captureFileLimit (opts.truncated)
//   GZIP              gzip-compressed bytes (a rotated log); decompress first
//   NOT_TEXT          not valid UTF-8, or a NUL byte
//   SYNTAX            a leading byte-order mark (none of these tools writes one)
//   NO_FINAL_NEWLINE  a non-empty file whose last line is not terminated; every
//                     one of these tools ends each line with '\n', so the file
//                     was cut short

import { decodeName as decodeBytes } from '../name-decode.js';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * @param {string} format
 * @param {string} reason
 * @param {string} message
 * @param {number|null} [line]
 * @returns {import('../types.js').Unparseable}
 */
export function unparseable(format, reason, message, line = null) {
  return { status: 'unparseable', format, reason, message, line };
}

/**
 * The shared prechecks. Returns the decoded text, or an Unparseable result.
 * @param {string} format
 * @param {unknown} bytes
 * @param {{ truncated?: boolean }} [opts]
 * @param {{ finalNewline?: boolean, bom?: boolean }} [rules]  bom: strip a leading BOM instead of rejecting it
 * @returns {{ text: string } | { error: import('../types.js').Unparseable }}
 */
export function decodeInput(format, bytes, opts, rules = {}) {
  if (!(bytes instanceof Uint8Array)) {
    return { error: unparseable(format, 'NOT_BYTES', 'The input is not a byte array.') };
  }
  if (opts?.truncated) {
    return {
      error: unparseable(format, 'TRUNCATED',
        'Only the first part of this file was captured (it is larger than the capture limit), so it cannot be read completely.'),
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return { error: unparseable(format, 'GZIP', 'The file is gzip-compressed; it must be decompressed before it can be read.') };
  }
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    return { error: unparseable(format, 'NOT_TEXT', 'The file is not valid UTF-8 text.') };
  }
  const nul = text.indexOf('\0');
  if (nul >= 0) {
    return { error: unparseable(format, 'NOT_TEXT', 'The file contains a NUL byte, so it is not a text file.', lineAt(text, nul)) };
  }
  if (text.charCodeAt(0) === 0xfeff) {
    if (!rules.bom) return { error: unparseable(format, 'SYNTAX', 'The file starts with a byte-order mark, which this format never has.', 1) };
    text = text.slice(1);
  }
  if (rules.finalNewline !== false && text.length > 0 && !text.endsWith('\n')) {
    return {
      error: unparseable(format, 'NO_FINAL_NEWLINE',
        'The last line is not terminated, so the file was cut short.', lineAt(text, text.length)),
    };
  }
  return { text };
}


/**
 * A raw file name, decoded the way tar-reader decodes entry names
 * (engine/name-decode.js: UTF-8, else byte by byte without loss). Paths read
 * from a package database then compare equal to FileEntry.path for the same bytes.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeName(bytes) {
  return decodeBytes(bytes);
}

/** 1-based line number of character offset `at`. */
export function lineAt(text, at) {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line++;
  return line;
}

/** Lines of a text that ends with '\n' (the terminator yields no extra line). */
export function splitLines(text) {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Non-negative decimal integer without sign or leading '+', within 2^53; else null. */
export function parseCount(value) {
  if (!/^[0-9]+$/.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Normalized image path of an absolute or relative path (CONTRACTS conventions:
 * no leading '/', no '.' or empty segments). `..` is resolved against `base`;
 * null when it climbs above the root or nothing remains.
 * @param {string} base  normalized directory the path is relative to ('' = root)
 * @param {string} path
 * @returns {string|null}
 */
export function resolveImagePath(base, path) {
  const parts = path.startsWith('/') || base === '' ? [] : base.split('/');
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length === 0 ? null : parts.join('/');
}
