// name-decode.js — bytes of a file name → string, without losing a byte.
//
// Names in a tar archive and in a package's file list are bytes. Valid UTF-8
// decodes as UTF-8. Anything else is decoded byte by byte: ASCII as itself and
// every byte from 0x80 up as the lone surrogate U+DC00 + byte (Python's
// "surrogateescape"). Valid UTF-8 never produces a lone surrogate, so two
// different byte strings never give the same name: `caf\xe9` (Latin-1) and
// `caf\xc3\xa9` (UTF-8) stay two paths. Every reader of names uses this one
// function, so a path from a package database compares equal to the
// FileEntry.path of the same bytes.

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const CHUNK = 8192;

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function decodeName(bytes) {
  try {
    return utf8.decode(bytes);
  } catch {
    let out = '';
    const codes = new Array(Math.min(bytes.length, CHUNK));
    for (let at = 0; at < bytes.length; at += CHUNK) {
      const end = Math.min(bytes.length, at + CHUNK);
      codes.length = end - at;
      for (let i = at; i < end; i++) codes[i - at] = bytes[i] < 0x80 ? bytes[i] : 0xdc00 + bytes[i];
      out += String.fromCharCode.apply(null, codes);
    }
    return out;
  }
}
