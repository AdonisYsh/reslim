import { test, assert } from './runner.js';
import { summarizeDpkgStatus } from '../engine/dpkg-status.js';
import { readDpkgStatus } from '../engine/pkgdb/dpkg.js';

const STATUS = `Package: libc6
Status: install ok installed
Priority: optional
Section: libs
Installed-Size: 12345
Maintainer: GNU Libc Maintainers <debian-glibc@lists.debian.org>
Architecture: amd64
Multi-Arch: same
Source: glibc
Version: 2.41-12
Depends: libgcc-s1
Description: GNU C Library: Shared libraries
 Contains the standard libraries.
 .
 Package: not-a-field-this-is-a-continuation
Conffiles:
 /etc/ld.so.conf 4317c6de8564b68d628c21efa96b37e4

Package: old-tool
Status: deinstall ok config-files
Architecture: all
Version: 1.0

package: lowercase
STATUS: install ok half-installed
installed-size: 7

Description: stanza without a package name
Version: 9
`;

test('dpkg-status: stanzas, fields, continuation lines and states', () => {
  const s = summarizeDpkgStatus(new TextEncoder().encode(STATUS), 4);
  assert.equal(s.layer, 4);
  assert.deepEqual(s.entries, [
    { name: 'libc6', arch: 'amd64', version: '2.41-12', installedSizeKb: 12345, state: 'installed' },
    { name: 'old-tool', arch: 'all', version: '1.0', installedSizeKb: null, state: 'config-files' },
    { name: 'lowercase', arch: null, version: null, installedSizeKb: 7, state: 'half-installed' },
  ]);
});

test('dpkg-status: CRLF, blank-with-spaces separators, missing Status, truncated tail, empty input', () => {
  const text = 'Package: a\r\nVersion: 1\r\n  \r\nPackage: b\r\nInstalled-Size: x1\r\n\r\nPackage: c\r\nStat';
  const s = summarizeDpkgStatus(new TextEncoder().encode(text), 0);
  assert.deepEqual(s.entries, [
    { name: 'a', arch: null, version: '1', installedSizeKb: null, state: '' },
    { name: 'b', arch: null, version: null, installedSizeKb: null, state: '' },
    { name: 'c', arch: null, version: null, installedSizeKb: null, state: '' },
  ]);
  assert.deepEqual(summarizeDpkgStatus(new Uint8Array(0), 2), { layer: 2, entries: [] });
});

test('dpkg-status: a Depends field with a long run of spaces parses in linear time', () => {
  const text = `Package: x\nStatus: install ok installed\nVersion: 1\nDepends: a${' '.repeat(65536)}!\n\n`;
  const start = performance.now();
  const r = readDpkgStatus(new TextEncoder().encode(text));
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 200, `took ${elapsed.toFixed(1)} ms`);
  assert.equal(r.status, 'unparseable');
  assert.equal(r.reason, 'BAD_VALUE');
});

test('dpkg-status: normal relations keep their clauses, alternatives and operators', () => {
  const text = 'Package: x\nStatus: install ok installed\nVersion: 1\nDepends: libc6 (>= 2.36), libfoo | libbar (<< 2)\n\n';
  const r = readDpkgStatus(new TextEncoder().encode(text));
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.packages[0].depends, [
    [{ name: 'libc6', arch: null, op: '>=', version: '2.36' }],
    [{ name: 'libfoo', arch: null, op: null, version: null }, { name: 'libbar', arch: null, op: '<<', version: '2' }],
  ]);
});
