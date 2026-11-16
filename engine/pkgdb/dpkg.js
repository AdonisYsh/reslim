// pkgdb/dpkg.js — dpkg database readers (CONTRACTS §2.11): the `status` file and
// `info/<package>.list` files.
//
// Rule for every reader in pkgdb/: input that breaks the format is
// unparseable as a whole, never partly read and never repaired. An absent
// optional field is null.
//
// readDpkgStatus follows dpkg's own parser (lib/dpkg/parse.c):
//   - Stanzas are separated by empty lines (a line of only spaces and tabs
//     counts as empty, as Debian policy allows). Field names are
//     case-insensitive, may be followed by spaces before ':', and may not
//     start with '-'. A line starting with a space or tab continues the
//     previous field; at the start of a stanza it is a SYNTAX error, as is a
//     line without ':' and a carriage return (dpkg writes none). Values are
//     trimmed; a continued field of the relation kind is joined with spaces.
//   - Unparseable: a field given twice in a stanza, or two stanzas for one
//     (name, arch) (DUPLICATE); a stanza without Package or Status, or an
//     installed one (state other than not-installed or half-installed)
//     without Version (MISSING_FIELD); an invalid package name, Status words
//     dpkg does not know, a Version or Architecture with characters a Debian
//     version or architecture cannot have, a Multi-Arch value other than
//     no/same/foreign/allowed, an Installed-Size that is not a whole number,
//     or a Depends, Pre-Depends or Recommends value dpkg would refuse
//     (BAD_VALUE). An empty Architecture is null (dpkg's own rule for old
//     status files).
//   Relations are `name[:arch] [(op version)]` alternatives joined by '|',
//   in clauses joined by ','. dpkg refuses architecture restrictions and
//   build profiles in binary packages, and so does this reader. Provides is
//   read with the same grammar (ATTRIBUTION-SPEC §9: one clause per name).
//   listName is the base name of the package's info files: dpkg arch-qualifies
//   it (`name:arch`) exactly when the package is Multi-Arch: same.
//
// readDpkgList: one absolute path per line, as dpkg writes it. dpkg refuses
// a list with an empty line or without a final newline, and so does this
// reader; a line not starting with '/' is a SYNTAX error. Each line is
// decoded like a tar entry name (text.js decodeName) and normalized like an
// entry path (empty and '.' segments dropped, `..` kept as a name); `/.`
// (the root) is dropped. Directory lines stay: only the image knows which
// lines are directories.

import { decodeInput, decodeName, lineAt, parseCount, splitLines, unparseable } from './text.js';

const STATUS_FORMAT = 'dpkg-status';
const LIST_FORMAT = 'dpkg-list';

const WANT = new Set(['unknown', 'install', 'hold', 'deinstall', 'purge']);
const FLAG = new Set(['ok', 'reinstreq']);
// The last two are dpkg's read-only compatibility names.
const STATE = new Set(['not-installed', 'config-files', 'half-installed', 'unpacked', 'half-configured',
  'triggers-awaited', 'triggers-pending', 'installed', 'post-inst-failed', 'removal-failed']);
const MULTI_ARCH = new Set(['no', 'same', 'foreign', 'allowed']);
const PACKAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9+._-]*$/;
const ARCH_NAME = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const VERSION = /^[A-Za-z0-9.+~:-]+$/;
const RELATION = /^\s*([A-Za-z0-9][A-Za-z0-9+._-]*)(?::([A-Za-z0-9][A-Za-z0-9-]*))?\s*(?:\(\s*(<<|<=|>=|>>|=|<|>)\s*([A-Za-z0-9.+~:-]+)\s*\))?\s*$/;
const RELATION_FIELDS = { depends: 'depends', 'pre-depends': 'preDepends', recommends: 'recommends', provides: 'provides' };

/**
 * @param {Uint8Array} bytes   the whole `var/lib/dpkg/status` file
 * @param {{ truncated?: boolean }} [opts]   CapturedFile.truncated
 * @returns {import('../types.js').DpkgStatusDb | import('../types.js').Unparseable}
 */
export function readDpkgStatus(bytes, opts = {}) {
  const input = decodeInput(STATUS_FORMAT, bytes, opts);
  if (input.error) return input.error;
  const cr = input.text.indexOf('\r');
  if (cr >= 0) {
    return unparseable(STATUS_FORMAT, 'SYNTAX', 'The file contains a carriage return, which dpkg never writes.', lineAt(input.text, cr));
  }
  const lines = splitLines(input.text);
  const packages = [];
  const seen = new Map();

  let fields = null;
  let startLine = 0;
  let current = null;
  const fail = (reason, message, line) => unparseable(STATUS_FORMAT, reason, message, line);

  const finish = () => {
    if (fields === null) return null;
    const get = (name) => fields.get(name) ?? null;
    const pkg = get('package');
    if (pkg === null) return fail('MISSING_FIELD', `The stanza starting on line ${startLine} has no Package field.`, startLine);
    const name = pkg.value;
    if (!PACKAGE_NAME.test(name)) return fail('BAD_VALUE', `"${name}" is not a valid package name.`, pkg.line);

    const status = get('status');
    if (status === null) return fail('MISSING_FIELD', `Package ${name} has no Status field.`, startLine);
    const words = status.value.split(/[ \t]+/);
    if (words.length !== 3 || !WANT.has(words[0]) || !FLAG.has(words[1]) || !STATE.has(words[2])) {
      return fail('BAD_VALUE', `Package ${name} has a Status dpkg does not accept: "${status.value}".`, status.line);
    }
    const [want, flag, state] = words;

    const version = get('version');
    if (version !== null && !VERSION.test(version.value)) {
      return fail('BAD_VALUE', `Package ${name} has an invalid Version "${version.value}".`, version.line);
    }
    if (version === null && state !== 'not-installed' && state !== 'half-installed') {
      return fail('MISSING_FIELD', `Package ${name} is ${state} but has no Version field.`, startLine);
    }

    const arch = get('architecture');
    if (arch !== null && arch.value !== '' && !ARCH_NAME.test(arch.value)) {
      return fail('BAD_VALUE', `Package ${name} has an invalid Architecture "${arch.value}".`, arch.line);
    }
    const archValue = arch === null || arch.value === '' ? null : arch.value;

    const multi = get('multi-arch');
    if (multi !== null && !MULTI_ARCH.has(multi.value)) {
      return fail('BAD_VALUE', `Package ${name} has an unknown Multi-Arch value "${multi.value}".`, multi.line);
    }
    const multiArch = multi === null ? null : multi.value;

    let installedSizeKb = null;
    const size = get('installed-size');
    if (size !== null) {
      installedSizeKb = parseCount(size.value);
      if (installedSizeKb === null) {
        return fail('BAD_VALUE', `Package ${name} has Installed-Size "${size.value}", which is not a whole number of KiB.`, size.line);
      }
    }

    const record = {
      name,
      arch: archValue,
      version: version === null ? null : version.value,
      multiArch,
      installedSizeKb,
      want,
      flag,
      state,
      depends: [],
      preDepends: [],
      recommends: [],
      provides: [],
      listName: multiArch === 'same' && archValue !== null ? `${name}:${archValue}` : name,
      line: startLine,
    };
    for (const [field, key] of Object.entries(RELATION_FIELDS)) {
      const f = get(field);
      if (f === null) continue;
      const parsed = parseRelations(f.value);
      if (parsed === null) {
        return fail('BAD_VALUE', `Package ${name} has a ${f.label} field dpkg would refuse: "${f.value}".`, f.line);
      }
      record[key] = parsed;
    }

    const key = `${name}\n${archValue ?? ''}`;
    if (seen.has(key)) {
      return fail('DUPLICATE', `Package ${name}${archValue ? `:${archValue}` : ''} has a second stanza (first on line ${seen.get(key)}).`, startLine);
    }
    seen.set(key, startLine);
    packages.push(record);
    fields = null;
    current = null;
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (/^[ \t]*$/.test(line)) {
      const err = finish();
      if (err) return err;
      continue;
    }
    const first = line.charCodeAt(0);
    if (first === 32 || first === 9) {
      if (current === null) return fail('SYNTAX', 'A continuation line starts a stanza.', lineNo);
      current.value = current.relation ? `${current.value} ${line.trim()}` : `${current.value}\n${line}`;
      continue;
    }
    const m = /^([^\s:]+)[ \t]*:([\s\S]*)$/.exec(line);
    if (!m) return fail('SYNTAX', 'The line is neither a "Field: value" line nor a continuation line.', lineNo);
    if (m[1].startsWith('-')) return fail('SYNTAX', `The field name "${m[1]}" starts with a hyphen.`, lineNo);
    const key = m[1].toLowerCase();
    if (fields === null) {
      fields = new Map();
      startLine = lineNo;
    }
    if (fields.has(key)) {
      return fail('DUPLICATE', `The field ${m[1]} appears twice in the stanza starting on line ${startLine}.`, lineNo);
    }
    current = { label: m[1], value: m[2].trim(), line: lineNo, relation: key in RELATION_FIELDS };
    fields.set(key, current);
  }
  const err = finish();
  if (err) return err;
  return { status: 'ok', format: STATUS_FORMAT, packages, warnings: [] };
}

/** Relation field → clauses of alternatives, or null when dpkg would refuse it. */
function parseRelations(value) {
  if (value.trim() === '') return [];
  const clauses = [];
  for (const clause of value.split(',')) {
    const alternatives = [];
    for (const alt of clause.split('|')) {
      const m = RELATION.exec(alt);
      if (!m) return null;
      alternatives.push({ name: m[1], arch: m[2] ?? null, op: m[3] ?? null, version: m[4] ?? null });
    }
    clauses.push(alternatives);
  }
  return clauses;
}

/**
 * @param {Uint8Array} bytes   one `var/lib/dpkg/info/*.list` file
 * @param {{ truncated?: boolean }} [opts]
 * @returns {import('../types.js').DpkgFileList | import('../types.js').Unparseable}
 */
export function readDpkgList(bytes, opts = {}) {
  if (!(bytes instanceof Uint8Array)) return unparseable(LIST_FORMAT, 'NOT_BYTES', 'The input is not a byte array.');
  if (opts?.truncated) {
    return unparseable(LIST_FORMAT, 'TRUNCATED',
      'Only the first part of this file was captured (it is larger than the capture limit), so it cannot be read completely.');
  }
  if (bytes.length === 0) return { status: 'ok', format: LIST_FORMAT, paths: [], warnings: [] };
  if (bytes[bytes.length - 1] !== 0x0a) {
    return unparseable(LIST_FORMAT, 'NO_FINAL_NEWLINE', 'The last line is not terminated, so the file was cut short.');
  }
  const paths = [];
  let start = 0;
  let lineNo = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start);
    lineNo++;
    const raw = bytes.subarray(start, end);
    start = end + 1;
    if (raw.length === 0) return unparseable(LIST_FORMAT, 'SYNTAX', 'An empty line names no file.', lineNo);
    if (raw.includes(0)) return unparseable(LIST_FORMAT, 'NOT_TEXT', 'The line contains a NUL byte.', lineNo);
    if (raw[0] !== 0x2f) return unparseable(LIST_FORMAT, 'SYNTAX', 'The line is not an absolute path.', lineNo);
    const path = normalizeListPath(decodeName(raw));
    if (path !== '') paths.push(path);
  }
  return { status: 'ok', format: LIST_FORMAT, paths, warnings: [] };
}

/** The image-reader normalization: '' and '.' segments go, `..` stays a literal name. */
function normalizeListPath(p) {
  return p.split('/').filter((seg) => seg !== '' && seg !== '.').join('/');
}

/**
 * The package a `.list` file belongs to, from its path, or null when the
 * path is not `var/lib/dpkg/info/<name>[:<arch>].list`.
 * @param {string} path   normalized image path
 * @returns {{ name: string, arch: string|null }|null}
 */
export function dpkgListOwner(path) {
  const m = /^var\/lib\/dpkg\/info\/([^/]+)\.list$/.exec(path);
  if (!m) return null;
  const [name, arch, extra] = m[1].split(':');
  if (extra !== undefined || !PACKAGE_NAME.test(name)) return null;
  if (arch !== undefined && !ARCH_NAME.test(arch)) return null;
  return { name, arch: arch ?? null };
}
