// pkgdb/apt-history.js — `var/log/apt/history.log` reader (CONTRACTS §2.11).
//
// apt appends one event per run (apt-pkg/deb/dpkgpm.cc): an empty line, then
// `Start-Date:`, `Commandline:`, optionally `Requested-By:`, then after dpkg
// has run the change lists `Install:`, `Reinstall:`, `Upgrade:`,
// `Downgrade:`, `Remove:`, `Purge:`, optionally `Error:`, and `End-Date:`. A
// run that was killed leaves no End-Date (endDate null). Each change list is
// `name:arch (details)` entries joined by ", ": for Install
// `(version[, automatic])`, for Upgrade and Downgrade `(old, new)`, for the
// others `(version)`.
//
// Events are separated by empty lines. Every non-empty line is `Key: value`;
// anything else is a SYNTAX error, as is a carriage return (apt writes none),
// a first key other than Start-Date, a key given twice in one event
// (DUPLICATE), and a change list that does not have exactly the shape above.
// Keys apt may add later are skipped. A rotated log that is still
// gzip-compressed is GZIP (decompress it first); an empty file has no events.

import { decodeInput, splitLines, unparseable } from './text.js';

const FORMAT = 'apt-history';
const LINE = /^([A-Za-z][A-Za-z0-9-]*):(?: ([\s\S]*))?$/;
const ENTRY = /([^\s:(),]+)(?::([^\s:(),]+))? \(([^()]*)\)(, |$)/y;
const VERSION = /^[^\s,()]+$/;
const LISTS = {
  Install: 'install',
  Reinstall: 'reinstall',
  Upgrade: 'upgrade',
  Downgrade: 'downgrade',
  Remove: 'remove',
  Purge: 'purge',
};
const SCALARS = {
  'Start-Date': 'startDate',
  'End-Date': 'endDate',
  Commandline: 'commandLine',
  'Requested-By': 'requestedBy',
  Error: 'error',
};

/**
 * @param {Uint8Array} bytes   the whole log, already decompressed
 * @param {{ truncated?: boolean }} [opts]
 * @returns {import('../types.js').AptHistory | import('../types.js').Unparseable}
 */
export function readAptHistory(bytes, opts = {}) {
  const input = decodeInput(FORMAT, bytes, opts);
  if (input.error) return input.error;
  const cr = input.text.indexOf('\r');
  if (cr >= 0) {
    return unparseable(FORMAT, 'SYNTAX', 'The log contains a carriage return, which apt never writes.',
      input.text.slice(0, cr).split('\n').length);
  }
  const lines = splitLines(input.text);
  const events = [];
  let event = null;
  let keys = null;
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    if (line === '') {
      event = null;
      continue;
    }
    const m = LINE.exec(line);
    if (!m) return unparseable(FORMAT, 'SYNTAX', 'The line is not a "Key: value" line.', lineNo);
    const [, key, value = ''] = m;
    if (event === null) {
      if (key !== 'Start-Date') {
        return unparseable(FORMAT, 'SYNTAX', `An event starts with ${key}: instead of Start-Date:.`, lineNo);
      }
      event = {
        line: lineNo, startDate: null, endDate: null, commandLine: null, requestedBy: null, error: null,
        install: [], reinstall: [], upgrade: [], downgrade: [], remove: [], purge: [],
      };
      keys = new Set();
      events.push(event);
    }
    if (keys.has(key)) return unparseable(FORMAT, 'DUPLICATE', `${key}: appears twice in the event starting on line ${event.line}.`, lineNo);
    keys.add(key);
    if (key in SCALARS) {
      event[SCALARS[key]] = value;
    } else if (key in LISTS) {
      const changes = parseChanges(value, key);
      if (typeof changes === 'string') return unparseable(FORMAT, 'SYNTAX', `${key}: ${changes}`, lineNo);
      event[LISTS[key]] = changes;
    }
  }
  return { status: 'ok', format: FORMAT, events, warnings: [] };
}

/** A change list → entries, or a string saying what is wrong. */
function parseChanges(value, key) {
  const out = [];
  let pos = 0;
  let more = true;
  while (more) {
    ENTRY.lastIndex = pos;
    const m = ENTRY.exec(value);
    if (!m) return `the text at character ${pos + 1} is not a "name:arch (version)" entry.`;
    const [, name, arch = null, details, sep] = m;
    const parts = details.split(', ');
    let entry;
    if (key === 'Install' && (parts.length === 1 || (parts.length === 2 && parts[1] === 'automatic'))) {
      entry = { name, arch, version: parts[0], fromVersion: null, automatic: parts.length === 2 };
    } else if ((key === 'Upgrade' || key === 'Downgrade') && parts.length === 2) {
      entry = { name, arch, version: parts[1], fromVersion: parts[0], automatic: false };
    } else if (key !== 'Install' && key !== 'Upgrade' && key !== 'Downgrade' && parts.length === 1) {
      entry = { name, arch, version: parts[0], fromVersion: null, automatic: false };
    } else {
      return `"(${details})" after ${name} is not a valid ${key} detail.`;
    }
    if (!VERSION.test(entry.version) || (entry.fromVersion !== null && !VERSION.test(entry.fromVersion))) {
      return `"(${details})" after ${name} does not hold valid versions.`;
    }
    out.push(entry);
    pos = ENTRY.lastIndex;
    more = sep === ', ';
    if (more && pos >= value.length) return 'the list ends with a separator.';
  }
  if (pos !== value.length) return `unexpected text at character ${pos + 1}.`;
  return out;
}
