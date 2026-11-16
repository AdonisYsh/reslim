// pkgdb/apk.js — apk database readers (CONTRACTS §2.11): `lib/apk/db/installed`
// and `etc/apk/world`.
//
// readApkInstalled follows apk-tools' installed-database reader
// (apk_db_fdb_read, the v2 text format that apk still writes there):
//   - A package is a run of `X:value` lines (X one ASCII letter) ending at an
//     empty line. Any other line, and a carriage return, is a SYNTAX error.
//   - Index fields: P name, V version, A arch, S package file size, I
//     installed size, o origin, D depends, p provides, r replaces (the last
//     three as space-separated atoms, kept verbatim). S, I, t, k and q must
//     be decimal (apk refuses anything else). Other known fields (C T U L m
//     t c i k q s f) are skipped. An unknown lower-case field is skipped,
//     which is apk's rule for index fields; an unknown upper-case one is
//     UNKNOWN_FIELD, because apk treats it as a feature it does not have.
//   - File list: `F:dir` opens a directory (the value is relative to the
//     root; empty = the root), `R:name` is a file in it, `M:` follows an F,
//     `a:` and `Z:` follow an R. F before P, R or M before F, and a or Z
//     before R are SYNTAX errors, as they are for apk. `files` holds F + '/'
//     + R, `dirs` the F values, both normalized, in database order.
//   - A package without P or V is MISSING_FIELD; a single-valued field given
//     twice, or two packages with one name, is DUPLICATE.
//
// readApkWorld: whitespace-separated dependency atoms
// `[!]name[@tag][op version]`. `name` is the part before the first of
// `<>=~`, without the `@tag`; `conflict` is true for a leading `!`. An atom
// without a name is a SYNTAX error.

import { decodeInput, parseCount, splitLines, unparseable } from './text.js';

const INSTALLED_FORMAT = 'apk-installed';
const WORLD_FORMAT = 'apk-world';
const SKIPPED = new Set(['C', 'T', 'U', 'L', 'm', 'c', 'i', 's', 'f']);
const NUMERIC = new Set(['S', 'I', 't', 'k', 'q']);
const SINGLE = new Set(['P', 'V', 'A', 'S', 'I', 'o']);

/**
 * @param {Uint8Array} bytes   the whole `lib/apk/db/installed` file
 * @param {{ truncated?: boolean }} [opts]
 * @returns {import('../types.js').ApkInstalledDb | import('../types.js').Unparseable}
 */
export function readApkInstalled(bytes, opts = {}) {
  const input = decodeInput(INSTALLED_FORMAT, bytes, opts);
  if (input.error) return input.error;
  if (input.text.includes('\r')) {
    return unparseable(INSTALLED_FORMAT, 'SYNTAX', 'The database contains a carriage return, which apk never writes.',
      input.text.slice(0, input.text.indexOf('\r')).split('\n').length);
  }
  const lines = splitLines(input.text);
  const fail = (reason, message, line) => unparseable(INSTALLED_FORMAT, reason, message, line);
  const packages = [];
  const names = new Map();

  let pkg = null;
  let given = null;
  let dir = null;
  let haveFile = false;

  const finish = () => {
    if (pkg === null) return null;
    if (pkg.name === null) return fail('MISSING_FIELD', `The package starting on line ${pkg.line} has no P: (name) field.`, pkg.line);
    if (pkg.version === null) return fail('MISSING_FIELD', `Package ${pkg.name} has no V: (version) field.`, pkg.line);
    if (names.has(pkg.name)) {
      return fail('DUPLICATE', `Package ${pkg.name} is listed twice (first on line ${names.get(pkg.name)}).`, pkg.line);
    }
    names.set(pkg.name, pkg.line);
    packages.push(pkg);
    pkg = null;
    given = null;
    dir = null;
    haveFile = false;
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line === '') {
      const err = finish();
      if (err) return err;
      continue;
    }
    if (line.length < 2 || line[1] !== ':' || !/^[A-Za-z]$/.test(line[0])) {
      return fail('SYNTAX', 'The line is not a "X:value" database line.', lineNo);
    }
    const key = line[0];
    const value = line.slice(2);
    if (pkg === null) {
      pkg = {
        name: null, version: null, arch: null, installedBytes: null, packageBytes: null, origin: null,
        depends: [], provides: [], replaces: [], files: [], dirs: [], line: lineNo,
      };
      given = new Set();
    }
    if (SINGLE.has(key) || key === 'D' || key === 'p' || key === 'r') {
      if (given.has(key)) return fail('DUPLICATE', `The field ${key}: appears twice in one package.`, lineNo);
      given.add(key);
    }
    if (NUMERIC.has(key) && parseCount(value) === null) {
      return fail('BAD_VALUE', `The field ${key}: must be a whole number, not "${value}".`, lineNo);
    }
    switch (key) {
      case 'P':
        if (value === '') return fail('BAD_VALUE', 'The package name is empty.', lineNo);
        pkg.name = value;
        break;
      case 'V':
        pkg.version = value;
        break;
      case 'A':
        pkg.arch = value;
        break;
      case 'S':
        pkg.packageBytes = parseCount(value);
        break;
      case 'I':
        pkg.installedBytes = parseCount(value);
        break;
      case 'o':
        pkg.origin = value;
        break;
      case 'D':
        pkg.depends = atoms(value);
        break;
      case 'p':
        pkg.provides = atoms(value);
        break;
      case 'r':
        pkg.replaces = atoms(value);
        break;
      case 'F': {
        if (pkg.name === null) return fail('SYNTAX', 'A directory (F:) comes before the package name (P:).', lineNo);
        dir = normalize(value);
        haveFile = false;
        pkg.dirs.push(dir);
        break;
      }
      case 'M':
        if (dir === null) return fail('SYNTAX', 'Directory permissions (M:) come before any directory (F:).', lineNo);
        break;
      case 'R': {
        if (dir === null) return fail('SYNTAX', 'A file (R:) comes before any directory (F:).', lineNo);
        if (value === '' || value.includes('/')) return fail('BAD_VALUE', `"${value}" is not a file name.`, lineNo);
        pkg.files.push(dir === '' ? value : `${dir}/${value}`);
        haveFile = true;
        break;
      }
      case 'a':
      case 'Z':
        if (!haveFile) return fail('SYNTAX', `File metadata (${key}:) comes before any file (R:).`, lineNo);
        break;
      case 't':
      case 'k':
      case 'q':
        break;
      default:
        if (SKIPPED.has(key) || key === key.toLowerCase()) break;
        return unparseable(INSTALLED_FORMAT, 'UNKNOWN_FIELD',
          `The field ${key}: is not one this reader knows, and apk treats unknown upper-case fields as required features.`, lineNo);
    }
  }
  const err = finish();
  if (err) return err;
  return { status: 'ok', format: INSTALLED_FORMAT, packages, warnings: [] };
}

/**
 * @param {Uint8Array} bytes   the whole `etc/apk/world` file
 * @param {{ truncated?: boolean }} [opts]
 * @returns {import('../types.js').ApkWorld | import('../types.js').Unparseable}
 */
export function readApkWorld(bytes, opts = {}) {
  const input = decodeInput(WORLD_FORMAT, bytes, opts);
  if (input.error) return input.error;
  const out = [];
  const lines = splitLines(input.text);
  for (let i = 0; i < lines.length; i++) {
    for (const raw of atoms(lines[i])) {
      const atom = parseAtom(raw);
      if (atom === null) return unparseable(WORLD_FORMAT, 'SYNTAX', `"${raw}" names no package.`, i + 1);
      out.push(atom);
    }
  }
  return { status: 'ok', format: WORLD_FORMAT, atoms: out, warnings: [] };
}

function atoms(value) {
  return value.split(/[ \t\r]+/).filter((a) => a !== '');
}

/** `[!]name[@tag][op version]` → { raw, name, conflict }, or null without a name. */
function parseAtom(raw) {
  const conflict = raw.startsWith('!');
  const body = conflict ? raw.slice(1) : raw;
  const name = body.split(/[<>=~]/)[0].split('@')[0];
  if (name === '') return null;
  return { raw, name, conflict };
}

function normalize(p) {
  return p.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
}
