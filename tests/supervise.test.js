// The supervisor's own time and space: a signal or --timeout ends a run while
// its inputs are copied and the system probed as well as during the analysis,
// and what a run puts in TMPDIR goes, even when the run is killed outright
// (the next one sweeps it) or ends on an internal error.

import { test, assert } from './runner.js';
import { isNode } from './env.js';

async function tempDir(parent) {
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await realpath(await mkdtemp(join(parent ?? tmpdir(), 'reslim-test-')));
  return { dir, path: (...names) => join(dir, ...names), remove: () => rm(dir, { recursive: true, force: true }) };
}

/** What a sink of this process's stdout or stderr was given. */
const sink = () => {
  const s = { text: '', write: (text) => { s.text += text; } };
  return s;
};

/** A run's own directories in `parent` (as makeSandbox names them). */
async function sandboxesIn(parent) {
  const { readdir } = await import('node:fs/promises');
  return (await readdir(parent)).filter((n) => /^reslim-[A-Za-z0-9]{6}$/.test(n));
}

/**
 * Two new directories on different filesystems, `from` (where a sparse input costs nothing: tmpfs first) and `to`; null
 * when this system has no second filesystem to write to.
 */
async function twoFilesystems() {
  const { stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const made = [];
  for (const parent of [...new Set(['/dev/shm', '/var/tmp', tmpdir()])]) {
    try {
      const dir = await tempDir(parent);
      made.push({ ...dir, dev: (await stat(dir.dir)).dev });
    } catch {
      // Not there, or not writable.
    }
  }
  const to = made.find((d) => d.dev !== made[0]?.dev);
  for (const d of made) if (d !== made[0] && d !== to) await d.remove();
  if (to === undefined) {
    await made[0]?.remove();
    return null;
  }
  return { from: made[0], to };
}

/** A sparse file of `bytes` at `path`: read back, it is zeros, as many as that, and it takes no room where it is. */
async function sparse(path, bytes) {
  const { open } = await import('node:fs/promises');
  const fh = await open(path, 'w');
  await fh.truncate(bytes);
  await fh.close();
}

/** Resolves once a run in `parent` has copied part of its image (its in/image has bytes); `ms` at most. */
async function copying(parent, ms = 20_000) {
  const { readdir, stat } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const until = Date.now() + ms;
  while (Date.now() < until) {
    for (const name of await sandboxesIn(parent)) {
      for (const box of await readdir(join(parent, name)).catch(() => [])) {
        const size = await stat(join(parent, name, box, 'in', 'image')).then((s) => s.size, () => 0);
        if (size > 0) return;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('the copy did not start');
}

/** Runs `fn` with TMPDIR (and TEMP, TMP) set to `dir`. */
async function withTmpdir(dir, fn) {
  const kept = Object.fromEntries(['TMPDIR', 'TEMP', 'TMP'].map((k) => [k, process.env[k]]));
  for (const k of Object.keys(kept)) process.env[k] = dir;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(kept)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('supervise: copying an input from another filesystem stops between two chunks once the run is stopped', async (t) => {
  if (!isNode) t.skip('Node only');
  const dirs = await twoFilesystems();
  if (dirs === null) t.skip('no second filesystem to copy across (/dev/shm, /var/tmp and TMPDIR are one)');
  const { from, to } = /** @type {NonNullable<typeof dirs>} */ (dirs);
  const { readdir, stat } = await import('node:fs/promises');
  const { makeSandbox, removeSandbox } = await import('../cli/supervise.mjs');
  const { stage } = await import('../cli/plan.mjs');
  try {
    const image = from.path('image.tar');
    await sparse(image, 4 * 2 ** 30);
    const plan = { image: { kind: 'file', path: image, name: 'image.tar' }, dockerfile: null, baseFile: null, baseline: null, dockerignore: null,
      options: { image } };
    // Stopped before it starts: nothing is copied.
    const before = await makeSandbox(to.dir);
    const aborted = AbortSignal.abort();
    await assert.rejects(stage(/** @type {any} */ (plan), before.box, { signal: aborted }), (e) => e?.name === 'AbortError');
    assert.ok(!(await readdir(before.box)).includes('in'), 'no input was put');
    await removeSandbox(before.base);
    // Stopped once it is under way: it stops within a chunk, the copy not done.
    const sandbox = await makeSandbox(to.dir);
    const controller = new AbortController();
    const staging = stage(/** @type {any} */ (plan), sandbox.box, { signal: controller.signal });
    await copying(to.dir);
    const stopped = Date.now();
    controller.abort();
    await assert.rejects(staging, (e) => e?.name === 'AbortError');
    const ms = Date.now() - stopped;
    assert.ok(ms < 1000, `it stopped ${ms} ms later`);
    assert.ok((await stat(`${sandbox.box}/in/image`)).size < 4 * 2 ** 30, 'the copy was not finished');
    await removeSandbox(sandbox.base);
    assert.deepEqual(await sandboxesIn(to.dir), []);
  } finally {
    await from.remove();
    await to.remove();
  }
}, { timeoutMs: 60_000 });

test('supervise: SIGINT, SIGTERM and --timeout end a run while its input is still being copied, and nothing is left in TMPDIR', async (t) => {
  if (!isNode) t.skip('Node only');
  const dirs = await twoFilesystems();
  if (dirs === null) t.skip('no second filesystem to copy across (/dev/shm, /var/tmp and TMPDIR are one)');
  const { from, to } = /** @type {NonNullable<typeof dirs>} */ (dirs);
  const { UNWRAPPED, supervise } = await import('../cli/supervise.mjs');
  try {
    const image = from.path('image.tar');
    // More than any disk here copies in the time this takes: the run is stopped while it copies.
    await sparse(image, 8 * 2 ** 30);
    const options = { wrapper: UNWRAPPED, links: { made: false } };
    await withTmpdir(to.dir, async () => {
      for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
        const stderr = sink();
        const run = supervise([image, '--timeout', '600'], { stdout: sink(), stderr, ...options });
        await copying(to.dir);
        const sent = Date.now();
        process.emit(/** @type {any} */ (signal));
        assert.equal(await run, code, `${signal}: ${stderr.text}`);
        const ms = Date.now() - sent;
        assert.ok(ms < 1500, `${signal}: it ended ${ms} ms later`);
        assert.deepEqual(await sandboxesIn(to.dir), [], signal);
      }
      const stderr = sink();
      const begun = Date.now();
      const code = await supervise([image, '--timeout', '0.5'], { stdout: sink(), stderr, ...options });
      const ms = Date.now() - begun;
      assert.equal(code, 3, stderr.text);
      assert.match(stderr.text, /stopped after 0\.5 s without a result \(--timeout\)/);
      assert.ok(ms < 2500, `it ended after ${ms} ms`);
      assert.deepEqual(await sandboxesIn(to.dir), []);
    });
  } finally {
    await from.remove();
    await to.remove();
  }
}, { timeoutMs: 90_000 });

test('supervise: a signal or --timeout while the system is still being probed ends the run, and the probes', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { UNWRAPPED, probeIsolation, probeLinks, supervise } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    // A probe that never answers.
    const stalled = /** @type {any} */ (new Promise(() => {}));
    await withTmpdir(box.dir, async () => {
      // SIGHUP (the terminal gone) and SIGQUIT (Ctrl-\) stop it as SIGTERM does, with 128 + their number; nothing is left.
      const signals = [['SIGTERM', 143], ['SIGHUP', 129], ...(process.platform === 'win32' ? [] : [['SIGQUIT', 131]])];
      for (const [signal, code] of signals) {
        const stderr = sink();
        const before = process.listenerCount(signal);
        const run = supervise([box.path('image.tar')], { stdout: sink(), stderr, wrapper: UNWRAPPED, links: stalled });
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal((await sandboxesIn(box.dir)).length, 1, `${signal}: the run has made its directory`);
        const sent = Date.now();
        process.emit(/** @type {any} */ (signal));
        assert.equal(await run, code, `${signal}: ${stderr.text}`);
        assert.ok(Date.now() - sent < 1000, `${signal}: ${Date.now() - sent} ms`);
        assert.deepEqual(await sandboxesIn(box.dir), [], signal);
        assert.equal(process.listenerCount(signal), before, `${signal}: supervise's listener is gone`);
      }
      const timed = sink();
      const begun = Date.now();
      assert.equal(await supervise([box.path('image.tar'), '--timeout', '0.3'], { stdout: sink(), stderr: timed, links: { made: false }, wrapper: stalled }), 3);
      assert.match(timed.text, /stopped after 0\.3 s without a result/);
      assert.ok(Date.now() - begun < 2000, `${Date.now() - begun} ms`);
      assert.deepEqual(await sandboxesIn(box.dir), []);
    });
    // The real probes, stopped by --timeout: the run waits for them to remove what they made.
    await withTmpdir(box.dir, async () => {
      for (const limit of ['0.01', '0.03', '0.05']) {
        assert.equal(await supervise([box.path('image.tar'), '--timeout', limit], { stdout: sink(), stderr: sink() }), 3, limit);
        assert.deepEqual(await sandboxesIn(box.dir), [], limit);
      }
    });
    // The probes themselves stop, their processes killed: they reject (what they saw then says nothing), and leave nothing.
    const controller = new AbortController();
    const probing = probeLinks({ parent: box.dir, options: () => ['-e', 'setInterval(() => {}, 1000)', '--'], ms: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    let begun = Date.now();
    await assert.rejects(probing, (e) => e?.name === 'AbortError');
    assert.ok(Date.now() - begun < 2000, `${Date.now() - begun} ms`);
    await assert.rejects(probeLinks({ parent: box.dir, signal: AbortSignal.abort() }), (e) => e?.name === 'AbortError');
    assert.deepEqual(await sandboxesIn(box.dir), []);
    if (process.platform === 'linux') {
      await writeFile(box.path('bwrap'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
      const stopping = new AbortController();
      await withTmpdir(box.dir, async () => {
        const wrapping = probeIsolation({ bwrap: [box.path('bwrap')], unshare: [], signal: stopping.signal });
        setTimeout(() => stopping.abort(), 100);
        begun = Date.now();
        await assert.rejects(wrapping, (e) => e?.name === 'AbortError');
        assert.ok(Date.now() - begun < 2000, `${Date.now() - begun} ms`);
      });
      assert.deepEqual(await sandboxesIn(box.dir), []);
    }
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('supervise: a TMPDIR where no directory can be made is exit 2 (the environment is the user\'s to fix), on one line', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { UNWRAPPED, supervise } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    for (const tmp of [box.path('missing'), 'relative/missing', box.path('image.tar')]) {
      const stderr = sink();
      const code = await withTmpdir(tmp, () => supervise([box.path('image.tar')], { stdout: sink(), stderr, wrapper: UNWRAPPED, links: { made: false } }));
      assert.equal(code, 2, `${tmp}: ${stderr.text}`);
      assert.match(stderr.text, /^reslim: cannot create a temporary directory in .+; set TMPDIR to a writable directory\.\n$/);
    }
  } finally {
    await box.remove();
  }
});

test('sweep: only a directory of a run that has ended, as a run lays it out, with its owner file, is removed', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, readFile, readdir, symlink, utimes, writeFile } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { OWNER_FILE, REUSE_SLACK_MS, SWEEP_AFTER_MS, makeSandbox, processStart, startTicks, sweep } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  const elsewhere = await tempDir();
  try {
    // When a process started, from /proc: this one a moment ago (it has run these tests since), one that is gone not at all.
    const self = await processStart(process.pid);
    if (process.platform !== 'linux') assert.equal(self, null);
    else if (self !== null) {
      const ms = Date.now() - self;
      assert.ok(ms > -REUSE_SLACK_MS && ms < process.uptime() * 1000 + REUSE_SLACK_MS, `started ${ms} ms ago, up ${process.uptime()} s`);
    }
    assert.equal(await processStart(spawnSync(process.execPath, ['-e', '']).pid), null);
    const mine = await makeSandbox(box.dir);
    const written = JSON.parse(await readFile(join(mine.base, OWNER_FILE), 'utf8'));
    assert.equal(written.pid, process.pid);
    assert.equal(written.until, null);
    // On Linux, when this process started in clock ticks since boot, and which boot: what no wall-clock step moves.
    const bootId = process.platform === 'linux' ? await readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((t) => t.trim(), () => null) : null;
    assert.equal(written.ticks, await startTicks(process.pid));
    assert.equal(written.boot, bootId);
    if (process.platform === 'linux' && bootId !== null) assert.ok(Number.isSafeInteger(written.ticks), JSON.stringify(written));
    // The directories laid out below have an owner file as one written before `ticks` and `boot` were: the wall clock decides.
    const { ticks: _ticks, boot: _boot, ...owner } = written;
    // A PID that is no process's any more.
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    /** Lays out a directory as a run's, its owner file `says` (null: none), with `extra` entries in it. */
    const lay = async (name, says, extra = []) => {
      const at = box.path(name);
      await mkdir(join(at, 'f'.repeat(32), 'work'), { recursive: true });
      await writeFile(join(at, 'f'.repeat(32), 'work', 'left'), 'x');
      if (says !== null) await writeFile(join(at, OWNER_FILE), typeof says === 'string' ? says : JSON.stringify({ ...owner, ...says }));
      for (const e of extra) await writeFile(join(at, e), '');
      return at;
    };
    const now = Date.now();
    const old = now - SWEEP_AFTER_MS - 1000;
    // On Linux without /proc this process's PID namespace is not known: a PID then says nothing, only the age counts.
    const known = owner.pidns !== null || process.platform !== 'linux';
    const byPid = [
      await lay('reslim-dead01', { pid: ended }, ['outside', `.root-${'0'.repeat(16)}`]),
      // This process's PID, and not one of its directories: an earlier process's with the same PID.
      await lay('reslim-reuse1', {}),
    ];
    // A live process that started after the run said it began is not that run: its PID was used again (Linux, from /proc).
    const parentStart = known ? await processStart(process.ppid) : null;
    if (process.platform === 'linux' && known) assert.ok(parentStart !== null, 'this Linux has /proc');
    const reused = parentStart === null ? [] : [
      await lay('reslim-reuse2', { pid: process.ppid, started: parentStart - 600_000, until: null }),
      await lay('reslim-reuse3', { pid: process.ppid, started: parentStart - REUSE_SLACK_MS - 2000, until: now + 60_000 }),
    ];
    // With `ticks` and `boot`: the same start in ticks of the same boot is the same process, whatever the wall clock says (an
    // NTP step forward makes the run look as if it started an hour later); another start is another process. Of another boot,
    // the wall clock decides.
    const parentTicks = known ? await startTicks(process.ppid) : null;
    const ticked = parentTicks !== null && bootId !== null && parentStart !== null;
    if (process.platform === 'linux' && known && bootId !== null) assert.ok(ticked, 'this Linux has /proc: the ticks are compared');
    const otherBoot = bootId === null ? null : `${bootId.slice(0, -1)}${bootId.endsWith('0') ? '1' : '0'}`;
    const byTicks = ticked ? {
      gone: [await lay('reslim-tick02', { pid: process.ppid, started: parentStart, until: null, ticks: parentTicks + 1, boot: bootId })],
      kept: [
        await lay('reslim-tick01', { pid: process.ppid, started: parentStart - 3_600_000, until: null, ticks: parentTicks, boot: bootId }),
        await lay('reslim-tick03', { pid: process.ppid, started: parentStart, until: null, ticks: parentTicks + 1, boot: otherBoot }),
      ],
    } : { gone: [], kept: [] };
    // A run killed between making its directory and writing its owner file leaves it empty: removed once it is old (mtime).
    const empty = async (name, seconds, entries = []) => {
      const at = box.path(name);
      await mkdir(at);
      for (const e of entries) await writeFile(join(at, e), '');
      await utimes(at, seconds, seconds);
      return at;
    };
    const oldSeconds = Math.floor(old / 1000);
    const gone = [
      ...(known ? byPid : []),
      ...reused,
      ...byTicks.gone,
      await empty('reslim-empty1', oldSeconds),
      await lay('reslim-dead02', { pid: ended, until: old }),
      // Another host's or container's (or one whose namespace is not known) whose time limit ended long ago: its PID says nothing.
      await lay('reslim-stale2', { pid: process.ppid, host: 'elsewhere', started: old }),
      await lay('reslim-stale3', { pid: process.ppid, pidns: 'pid:[1]', until: old }),
      ...(process.platform === 'linux' && owner.pidns !== null ? [await lay('reslim-stale4', { pid: process.ppid, pidns: null, started: old })] : []),
    ];
    const kept = [
      mine.base,
      ...(known ? [] : byPid),
      ...byTicks.kept,
      // Empty, but changed less than SWEEP_AFTER_MS ago (a run between its mkdtemp and its owner file); old, but not empty.
      await empty('reslim-empty2', Math.floor(now / 1000) - 60),
      await empty('reslim-empty3', oldSeconds, ['x']),
      await empty('reslim-empty4', oldSeconds, [OWNER_FILE]),
      await lay('reslim-badow4', { ticks: -1 }),
      await lay('reslim-badow5', { boot: 'not a boot id' }),
      await lay('reslim-alive1', { pid: process.ppid }),
      await lay('reslim-alive2', { pid: process.ppid, until: now - 1000 }),
      // A run of this host still going is kept however old: --timeout 0 (no `until`; the later sweep below), or one past its
      // time limit; its process started before it said it began, or within REUSE_SLACK_MS after (whole seconds in /proc).
      ...(known ? [await lay('reslim-alive3', { pid: process.ppid, until: null }),
        await lay('reslim-alive4', { pid: process.ppid, until: old })] : []),
      ...(parentStart === null ? [] : [await lay('reslim-alive5', { pid: process.ppid, started: parentStart + 3_600_000, until: null }),
        await lay('reslim-alive6', { pid: process.ppid, started: parentStart - REUSE_SLACK_MS + 2000, until: null })]),
      // Another host's or container's: its PID means nothing here.
      await lay('reslim-other1', { pid: ended, host: 'elsewhere' }),
      await lay('reslim-other2', { pid: ended, pidns: 'pid:[1]' }),
      // On Linux, a namespace not known is not this one.
      ...(process.platform === 'linux' && owner.pidns !== null ? [await lay('reslim-other3', { pid: ended, pidns: null })] : []),
      await lay('reslim-noown1', null),
      await lay('reslim-badow1', '{"pid": 1'),
      await lay('reslim-badow2', { pid: -1 }),
      await lay('reslim-badow3', { started: 'yesterday' }),
      await lay('reslim-extra1', { pid: ended }, ['notes.txt']),
      await lay('reslim-test-abc123', { pid: ended }),
      await lay('other-dead01', { pid: ended }),
    ];
    // A link named as a run's directory, to a directory laid out as one: neither is touched.
    const target = join(elsewhere.dir, 'reslim-targt1');
    await mkdir(target);
    await writeFile(join(target, OWNER_FILE), JSON.stringify({ ...owner, pid: ended }));
    await symlink(target, box.path('reslim-link01'));
    kept.push(box.path('reslim-link01'));
    // An owner file that is a link to one that would count.
    const linked = await lay('reslim-olink1', null);
    await writeFile(join(elsewhere.dir, 'owner'), JSON.stringify({ ...owner, pid: ended }));
    await symlink(join(elsewhere.dir, 'owner'), join(linked, OWNER_FILE));
    kept.push(linked);

    assert.deepEqual((await sweep(box.dir, now)).sort(), gone.sort());
    assert.deepEqual((await readdir(box.dir)).sort(), kept.map((p) => p.slice(box.dir.length + 1)).sort());
    assert.deepEqual(await readdir(target), [OWNER_FILE]);
    // Its own directory stays however late it is: this run is still going.
    const later = await sweep(box.dir, now + SWEEP_AFTER_MS + 60_000);
    if (known) {
      for (const at of [mine.base, box.path('reslim-alive1'), box.path('reslim-alive3')]) assert.ok(!later.includes(at), `${at}: ${later.join(', ')}`);
    }
    else assert.ok(later.includes(mine.base));
    assert.deepEqual(await sweep(box.path('missing')), []);
  } finally {
    await box.remove();
    await elsewhere.remove();
  }
});

test('sweep: a supervisor killed outright leaves its directory, the next run removes it; an internal error removes its own', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('SIGKILL');
  const { access, readdir, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { join } = await import('node:path');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
  const box = await tempDir();
  const tmp = box.path('tmp');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(tmp);
  const reslim = (args, env = {}) => spawn(process.execPath, [bin, ...args], { stdio: ['pipe', 'ignore', 'pipe'], env: { PATH: process.env.PATH ?? '', TMPDIR: tmp, ...env } });
  const ended = (child) => new Promise((resolve) => {
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code, signal) => resolve({ code, signal, err }));
  });
  /** Resolves once the run's analysis has started: it is spooling the archive on its standard input to its work directory. */
  const analysing = async () => {
    for (let i = 0; i < 2000; i++) {
      for (const name of await sandboxesIn(tmp)) {
        for (const inner of await readdir(join(tmp, name)).catch(() => [])) {
          if (await access(join(tmp, name, inner, 'work', 'stdin.tar')).then(() => true, () => false)) return join(tmp, name);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the analysis did not start');
  };
  /** @type {import('node:child_process').ChildProcess[]} */
  const runs = [];
  try {
    // An archive on stdin that does not come: the run waits in its analysis (an analysis left without its supervisor waits
    // there too, writing nothing, until its standard input closes, below).
    const killed = reslim(['-', '--timeout', '60']);
    runs.push(killed);
    const done = ended(killed);
    const left = await analysing();
    killed.kill('SIGKILL');
    assert.equal((await done).signal, 'SIGKILL');
    assert.ok(await access(join(left, 'owner.json')).then(() => true, () => false), 'SIGKILL leaves the directory');
    await writeFile(box.path('image.tar'), 'x');
    const next = await ended(reslim([box.path('image.tar')]));
    assert.equal(next.code, 2, next.err);
    assert.deepEqual(await sandboxesIn(tmp), [], 'the next run removed it');

    // An internal error in the supervisor (here: an exception thrown while it copies this tool for the analysis, its probes
    // likely still running) ends it with 3, its directories removed first.
    const thrower = box.path('throw.mjs');
    await writeFile(thrower, `import fs from 'node:fs';
const tmp = ${JSON.stringify(tmp)};
const ready = () => {
  for (const name of fs.readdirSync(tmp)) {
    if (!/^reslim-[A-Za-z0-9]{6}$/.test(name)) continue;
    for (const inner of fs.readdirSync(tmp + '/' + name)) {
      if (fs.existsSync(tmp + '/' + name + '/' + inner + '/tool/package.json')) return true;
    }
  }
  return false;
};
const timer = setInterval(() => {
  let found = false;
  try {
    found = ready();
  } catch {
    // A probe's directory, gone while it was looked at.
  }
  if (!found) return;
  clearInterval(timer);
  setTimeout(() => { throw new Error('boom'); }, 20);
}, 5);
`);
    const crashing = reslim(['-', '--timeout', '60'], { NODE_OPTIONS: `--import=${pathToFileURL(thrower).href}` });
    runs.push(crashing);
    const crashed = await ended(crashing);
    assert.equal(crashed.code, 3, crashed.err);
    assert.match(crashed.err, /internal error: boom/);
    assert.deepEqual(await sandboxesIn(tmp), [], 'the internal error removed it');
  } finally {
    for (const run of runs) run.stdin?.end();
    await box.remove();
  }
}, { timeoutMs: 120_000 });

test('sweep: removeSandboxesSync removes what makeSandbox made and was not removed', async (t) => {
  if (!isNode) t.skip('Node only');
  const { makeSandbox, removeSandboxesSync } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await makeSandbox(box.dir);
    await makeSandbox(box.dir);
    assert.equal((await sandboxesIn(box.dir)).length, 2);
    removeSandboxesSync();
    assert.deepEqual(await sandboxesIn(box.dir), []);
  } finally {
    await box.remove();
  }
});

test('sweep: a directory put where one from makeSandbox was is neither removed nor used (removeSandbox, removeSandboxesSync, sandboxIntact)', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, readdir, rename, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { makeSandbox, removeSandbox, removeSandboxesSync, sandboxIntact } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    assert.equal(await sandboxIntact(box.dir), false, 'not one of makeSandbox\'s');
    await writeFile(box.path('mine'), 'keep\n');
    await removeSandbox(box.dir);
    assert.deepEqual(await readdir(box.dir), ['mine'], 'what makeSandbox did not make is not removed');
    for (const remove of [removeSandbox, async () => removeSandboxesSync()]) {
      const made = await makeSandbox(box.dir);
      assert.equal(await sandboxIntact(made.base), true);
      // Moved away, and another directory put at its path, with something of the user's in it.
      const moved = box.path(`moved-${remove.name || 'sync'}`);
      await rename(made.base, moved);
      await mkdir(made.base);
      await writeFile(join(made.base, 'precious'), 'keep\n');
      assert.equal(await sandboxIntact(made.base), false);
      await remove(made.base);
      assert.deepEqual(await readdir(made.base), ['precious'], 'the directory put in its place is left');
      assert.ok((await readdir(moved)).includes('owner.json'), 'and the moved one is not followed');
      // Once let go of, it is not this process's any more: not removed later either.
      removeSandboxesSync();
      assert.deepEqual(await readdir(made.base), ['precious']);
    }
  } finally {
    await box.remove();
  }
});

test('supervise: a TMPDIR that is not safe to remove from, or whose path has a "*", is refused (exit 2) before anything is probed or swept', async (t) => {
  if (!isNode) t.skip('Node only');
  const { chmod, mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { spawnSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const { OWNER_FILE, UNWRAPPED, makeSandbox, removeSandbox, sharedTmpdir, supervise, tmpdirProblem } = await import('../cli/supervise.mjs');
  // Who else may rename what is put in a directory: anybody it lets write, without the sticky bit.
  for (const mode of [0o40700, 0o40755, 0o41777, 0o41770, 0o41702]) assert.equal(sharedTmpdir(mode), false, mode.toString(8));
  for (const mode of [0o40777, 0o40770, 0o40702, 0o40720]) assert.equal(sharedTmpdir(mode), true, mode.toString(8));
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    assert.equal(await tmpdirProblem(box.dir), null);
    // A directory laid out as a run's that ended: a sweep there would remove it.
    const sample = await makeSandbox(box.dir);
    const owner = JSON.parse(await readFile(join(sample.base, OWNER_FILE), 'utf8'));
    await removeSandbox(sample.base);
    const ended = spawnSync(process.execPath, ['-e', '']).pid;
    const deadIn = async (dir) => {
      await mkdir(join(dir, 'reslim-dead01'));
      await writeFile(join(dir, 'reslim-dead01', OWNER_FILE), JSON.stringify({ ...owner, pid: ended }));
      return join(dir, 'reslim-dead01', OWNER_FILE);
    };
    /** A run with TMPDIR `tmp` (the link probe this Node's own: it is not to be reached), its exit code and what it printed. */
    const run = async (tmp) => {
      const stderr = sink();
      const code = await withTmpdir(tmp, () => supervise([box.path('image.tar')], { stdout: sink(), stderr, wrapper: UNWRAPPED }));
      return { code, err: stderr.text };
    };
    const exists = async (path) => readFile(path).then(() => true, () => false);
    if (process.platform !== 'win32') {
      // Node's permission model reads a "*" as a wildcard: said as it is, not as a probe that failed.
      const starred = box.path('a*b');
      await mkdir(starred);
      const left = await deadIn(starred);
      const r = await run(starred);
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /^reslim: the temporary directory .*a\*b has a "\*" in its path, which Node's permission model reads as a wildcard; set TMPDIR to a directory whose path has none\.\n$/);
      assert.ok(await exists(left), 'nothing swept there');
      // Writable by others without the sticky bit: refused; with it (as /tmp is), used.
      for (const [mode, refused] of [[0o777, true], [0o770, true], [0o702, true], [0o1777, false], [0o1770, false], [0o700, false]]) {
        const dir = box.path(`m${mode.toString(8)}`);
        await mkdir(dir);
        const dead = await deadIn(dir);
        await chmod(dir, mode);
        const got = await run(dir);
        if (refused) {
          assert.equal(got.code, 2, `${mode.toString(8)}: ${got.err}`);
          assert.match(got.err, new RegExp(`^reslim: the temporary directory .*m${mode.toString(8)} can be written by other users \\(mode 0${mode.toString(8)}\\) `
            + 'and has no sticky bit: they could swap what this run removes there for something of yours\\. Set TMPDIR to a private directory '
            + '\\(yours, mode 700\\), or one with the sticky bit such as /tmp\\.\\n$'));
          assert.ok(await exists(dead), `${mode.toString(8)}: nothing swept there`);
        } else {
          assert.ok(!/temporary directory/.test(got.err), `${mode.toString(8)}: ${got.err}`);
          // (A PID says nothing on Linux without /proc: only its age counts there.)
          if (owner.pidns !== null || process.platform !== 'linux') assert.ok(!await exists(dead), `${mode.toString(8)}: swept`);
        }
        await chmod(dir, 0o700);
      }
    }
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('acquire: a temporary file a killed run left is removed by a later write, and nothing else is', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile, utimes, readdir, symlink } = await import('node:fs/promises');
  const { writeFileAtomic } = await import('../cli/acquire.mjs');
  const box = await tempDir();
  try {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const make = async (name, at) => { await writeFile(box.path(name), 'x'); if (at) await utimes(box.path(name), at, at); };
    await make('.Dockerfile.999999999.0123456789ab.tmp', old);
    // Named by a live process (this one): kept.
    await make(`.Dockerfile.${process.pid}.0123456789ad.tmp`, old);
    const kept = [`.Dockerfile.${process.pid}.0123456789ad.tmp`, '.Dockerfile.123.0123456789ac.tmp', '.Dockerfile.x.0123456789ab.tmp', '.Other.123.0123456789ab.tmp', 'notes.tmp'];
    await make(kept[1], null);
    for (const k of kept.slice(2)) await make(k, old);
    if (process.platform !== 'win32') { await symlink('notes.tmp', box.path('.Dockerfile.9.0123456789ab.tmp')); kept.push('.Dockerfile.9.0123456789ab.tmp'); }
    await writeFileAtomic(box.path('Dockerfile'), 'FROM a\n');
    assert.deepEqual((await readdir(box.dir)).sort(), [...kept, 'Dockerfile'].sort());
  } finally {
    await box.remove();
  }
});
