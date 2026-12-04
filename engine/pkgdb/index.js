// pkgdb/index.js — picks the reader for a captured package-database file
//
//   var/lib/dpkg/status                          dpkg-status    readDpkgStatus
//   var/lib/dpkg/info/*.list                     dpkg-list      readDpkgList
//   lib/apk/db/installed                         apk-installed  readApkInstalled
//   etc/apk/world                                apk-world      readApkWorld
//   **/{site,dist}-packages/*.dist-info/RECORD   pip-record     readPipRecord
//   **/{site,dist}-packages/*.dist-info/METADATA pip-metadata   readPipMetadata
//   pyproject.toml outside site-packages and node_modules
//                                                pyproject      readPyproject
//   package.json (any captured one)              package-json   readPackageJson
//   var/log/apt/history.log, history.log.*       apt-history    readAptHistory
//   package-lock.json, node_modules/.package-lock.json
//                                                package-lock   readPackageLock
// Every captured path has a reader; any other path gives UNKNOWN_FORMAT.
// (var/log/dpkg.log is not captured: the per-layer dpkg status summaries
// already say which layer changed which package, and the log adds only the
// order inside a layer, which nothing uses.) A rotated history log that is
// still gzip-compressed gives GZIP from its reader.

import { readAptHistory } from './apt-history.js';
import { readApkInstalled, readApkWorld } from './apk.js';
import { readDpkgList, readDpkgStatus } from './dpkg.js';
import { readPackageJson, readPackageLock } from './npm.js';
import { readPipMetadata, readPipRecord } from './pip.js';
import { readPyproject } from './pyproject.js';
import { unparseable } from './text.js';

const READERS = {
  'dpkg-status': readDpkgStatus,
  'dpkg-list': readDpkgList,
  'apk-installed': readApkInstalled,
  'apk-world': readApkWorld,
  'pip-record': readPipRecord,
  'pip-metadata': readPipMetadata,
  pyproject: readPyproject,
  'package-json': readPackageJson,
  'apt-history': readAptHistory,
  'package-lock': readPackageLock,
};

/**
 * The reader format for a normalized image path: a key of the table above,
 * 'none' for a captured path without a reader, or null.
 * @param {string} path
 * @returns {string|null}
 */
export function pkgdbFormat(path) {
  if (path === 'var/lib/dpkg/status') return 'dpkg-status';
  if (/^var\/lib\/dpkg\/info\/[^/]+\.list$/.test(path)) return 'dpkg-list';
  if (path === 'lib/apk/db/installed') return 'apk-installed';
  if (path === 'etc/apk/world') return 'apk-world';
  if (/(?:^|\/)(?:site|dist)-packages\/[^/]+\.dist-info\/RECORD$/.test(path)) return 'pip-record';
  if (/(?:^|\/)(?:site|dist)-packages\/[^/]+\.dist-info\/METADATA$/.test(path)) return 'pip-metadata';
  if ((path === 'pyproject.toml' || path.endsWith('/pyproject.toml'))
    && !/(?:^|\/)(?:site-packages|dist-packages|node_modules)\//.test(path)) return 'pyproject';
  if (path === 'package.json' || path.endsWith('/package.json')) return 'package-json';
  if (/^var\/log\/apt\/history\.log(?:\.[^/]+)?$/.test(path)) return 'apt-history';
  if (path === 'package-lock.json' || path.endsWith('/package-lock.json')
    || path === 'node_modules/.package-lock.json' || path.endsWith('/node_modules/.package-lock.json')) return 'package-lock';
  return null;
}

/**
 * Reads one captured copy with the reader its path calls for.
 * @param {{ path: string, bytes: Uint8Array, truncated: boolean }} captured   a CapturedFile or CaptureEvent
 * @returns {import('../types.js').PkgdbResult}
 */
export function readCaptured(captured) {
  const path = captured?.path;
  const format = typeof path === 'string' ? pkgdbFormat(path) : null;
  if (format === null) {
    return unparseable('unknown', 'UNKNOWN_FORMAT', `${JSON.stringify(path ?? null)} is not a package-database path.`);
  }
  return READERS[format](captured.bytes, { path, truncated: captured.truncated === true });
}
