// engine/start-files.js: the files a start command may run.

import { test, assert } from './runner.js';
import { startFileText, startPaths } from '../engine/start-files.js';

test('start files: absolute paths, paths inside a shell string, relative paths and a bare program in PATH', () => {
  assert.deepEqual([...startPaths({ entrypoint: ['/entrypoint.sh'], cmd: ['nginx', '-g', 'daemon off;'], workingDir: '/app' })], ['entrypoint.sh']);
  assert.deepEqual([...startPaths({ entrypoint: null, cmd: ['sh', '-c', '/opt/a.sh && exec /usr/bin/b'], workingDir: null })],
    ['opt/a.sh', 'usr/bin/b', 'usr/local/sbin/sh', 'usr/local/bin/sh', 'usr/sbin/sh', 'usr/bin/sh', 'sbin/sh', 'bin/sh']);
  assert.deepEqual([...startPaths({ entrypoint: ['./start.sh'], cmd: null, workingDir: '/srv/app' })], ['srv/app/start.sh']);
  assert.deepEqual([...startPaths({ entrypoint: ['bin/run'], cmd: null, workingDir: '/srv/app/' })], ['srv/app/bin/run']);
  // Nothing above the root, nothing from a missing config.
  assert.deepEqual([...startPaths({ entrypoint: ['../../x'], cmd: null, workingDir: '/' })], []);
  assert.deepEqual([...startPaths(null)], []);
});

test('start files: only text is read, and only when whole', () => {
  const enc = new TextEncoder();
  assert.equal(startFileText({ bytes: enc.encode('#!/bin/sh\napt-get update\n'), truncated: false }), 'apt-get update\n');
  // Comment lines are not read; a # after a command is kept.
  assert.equal(startFileText({ bytes: enc.encode('# So the initial ~/.m2 is set\n  # more\necho "a # b" # c\n'), truncated: false }), 'echo "a # b" # c\n');
  assert.equal(startFileText({ bytes: new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1]), truncated: false }), null);
  assert.equal(startFileText({ bytes: enc.encode('#!/bin/sh\n'), truncated: true }), null);
});
