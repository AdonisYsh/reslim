// supervise.mjs — runs the analysis (cli/child.mjs) in a second process and
// stands guard over it.
//
// The image and the Dockerfile are somebody else's data, often a pull
// request's. This process never parses the image, and copies both unread for
// the analysis. It parses the Dockerfile only to check what the analysis asks
// for (cli/host.mjs: a base image to inspect, a fix to write). It reads the command line, decides
// from it what the run may touch (cli/plan.mjs), and starts the analysis with
// exactly that:
//   - Node's permission model, over one new temporary directory whose path
//     holds a name nobody can guess: read access to a copy of this tool's code
//     (cli/, engine/, package.json) and to the input files the command line
//     named (each a hard link or a copy, under a fixed name), read and write
//     access to the work directory beside them, and no permission to start a
//     program, load native code or start a worker. Nothing it may read is in
//     the working directory or anywhere else a pull request's author can
//     write, and nothing in that temporary directory is a link: Node checks a
//     path as spelled and the system follows the links on the way, so a link
//     the analysis could name, or a granted path someone could rebuild with a
//     link in it, would let it past every one of these permissions
//     (cli/plan.mjs, `stage` and `grants`). It cannot make a link itself:
//     fs.symlink needs permission for everything (since Node 22.22, 24.13
//     and 25.3; before each run `probeLinks` tries every way, and a Node
//     that lets one through is refused), and fs.cp only copies the links it
//     can read. No WASI instance, inspector, trace file, heap
//     snapshot, diagnostic report, compile cache, OpenSSL engine or loader
//     thread either: Node checks each of those against the same permissions;
//   - two things the permission model does not check, switched off: node:sqlite
//     (`--no-experimental-sqlite`), which opens database files itself and
//     would read and create them anywhere, and changes to V8's flags once it
//     runs (`--freeze-flags-after-init`): v8.setFlagsFromString cannot touch
//     Node's permissions, but it would turn on V8's internal functions
//     (`--allow-natives-syntax`), which are no boundary; frozen, the call ends
//     the process. Node's diagnostic files and its working directory are the
//     work directory: Node 22 writes a heap snapshot near the heap limit
//     there without asking the permission model;
//   - an environment without the job's variables (tokens, cloud credentials);
//   - a channel to ask this process for the two things it cannot do itself:
//     a container engine command on a checked image reference, and writing
//     the output files the command line named (cli/host.mjs). This process
//     reads that channel itself (`readChannel`), one message at a time and
//     each only up to a fixed size, so that what the analysis sends cannot
//     make it run out of memory either;
//   - its stdout and stderr through this process (`relay`), where no line it
//     prints can be read as a GitHub Actions workflow command, and the disk
//     under its work directory watched (`watchDisk`): it is stopped when it
//     writes more there than its input can need or leaves the disk nearly full.
//
// What Node (22, 24) has no permission for: the network, and other processes.
// Left to itself the analysis could open any TCP or UDP connection and any
// Unix socket its user may open, the container engine's among them (through
// which it could do whatever the engine can), and signal any process of its
// user, this one included: stop it (no timeout then), or make it open its
// inspector (SIGUSR1; this process listens for that signal, which keeps the
// inspector shut). Two things take both away, and the report says which
// applied (meta.isolation):
//   - on Linux, the namespaces of its own the analysis is started in
//     (`isolation`), where the system lets this user make them: bubblewrap's
//     (`bwrap`), else util-linux's (`unshare`, with a shell that builds the
//     same file system): no network but a loopback of its own, no process but
//     its own, no capability, and a file system of the system's programs and
//     libraries and its temporary directory, read only but for its work
//     directory, where no Unix socket of the host's is there to connect to.
//     Where the system does not let this user make namespaces (GitHub's
//     ubuntu-24.04 runners restrict them,
//     kernel.apparmor_restrict_unprivileged_userns; a container usually
//     forbids them), there is the lockdown alone;
//   - in cli/child.mjs, before any input or any more of this tool is loaded,
//     `lockdown`: the ways to a socket or to another process that Node's
//     JavaScript offers are taken away (tests/sandbox.test.js tries each one
//     known), for whatever the namespaces leave open.
// Code that gets past JavaScript itself (a flaw in V8 or in Node) is held by
// neither the permission model nor the lockdown, only by the namespaces
// (bubblewrap's also give it IPC and host name namespaces of its own, and a
// session without a terminal). What the analysis may still read is what any
// process may learn of the system (the network interfaces and its user's name
// in process.report).
//
// Whatever the data manages to do to the analysis (a loop that does not end,
// memory that runs out, a crash) happens in there; this process keeps three
// promises to the CI job around it, as long as the analysis cannot stop or
// kill it with a signal (above):
//   - it ends within `--timeout` seconds (default 900; 0 = no limit),
//   - its exit code is 0, 1, 2 or 3, and 1 only ever means "a check failed",
//   - the temporary directory with the spooled archive is removed.
// The time limit, SIGINT, SIGTERM, SIGHUP and SIGQUIT hold from the start: while the inputs are
// copied and the system is probed too. A supervisor killed outright (SIGKILL)
// cannot remove its directory; the next run does (`sweep`).

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { access, constants as fsConstants, lstat, mkdir, mkdtemp, open, opendir, readFile, readdir, readlink, realpath, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises';
import { hostname, constants as osConstants, tmpdir, totalmem } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { GUNZIP_FLOOR, GUNZIP_RATIO, SPOOL_FREE_MARGIN, stopEngines } from './acquire.mjs';
import { WRITE_LIMITS, localHost, serve } from './host.mjs';
import { SIGNAL_EXIT, failure, startup, stoppingSignals } from './main.mjs';
import { DEFAULT_TIMEOUT_SECONDS, parseTimeout } from './options.mjs';
import { SandboxError, grants, makePlan, stage } from './plan.mjs';
import { guardLines, safeLog } from './safe-text.mjs';

// What the analysis process sees of the environment: how to print, nothing else.
const ENV_KEPT = ['NO_COLOR', 'FORCE_COLOR', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'SYSTEMROOT'];

/** The `--timeout` value on the command line, in seconds; the default when absent or malformed (a usage error says so). */
export function timeoutOf(argv) {
  let seconds = DEFAULT_TIMEOUT_SECONDS;
  for (let i = 0; i < argv.length; i++) {
    let value = null;
    if (argv[i] === '--timeout') value = argv[i + 1] ?? null;
    else if (argv[i].startsWith('--timeout=')) value = argv[i].slice('--timeout='.length);
    if (value !== null && parseTimeout(value) !== null) seconds = parseTimeout(value);
  }
  return seconds;
}

/**
 * This process's directories from `makeSandbox` that are still there, as they really are, each with the device and inode it
 * was made with: what `removeSandboxesSync` removes, and only while that path still names that directory.
 * @type {Map<string, { dev: bigint, ino: bigint }>}
 */
const live = new Map();
/**
 * Whether `info` (an lstat, bigint) is the directory `id` names: not a link, not another directory put at its path.
 * @param {import('node:fs').BigIntStats} info
 * @param {{ dev: bigint, ino: bigint }} id
 */
const sameDirectory = (info, id) => info.isDirectory() && info.dev === id.dev && info.ino === id.ino;
// Every removal here (`removeSandbox`, `removeSandboxesSync`, `sweep`) goes by path: it looks at the directory with lstat,
// compares its device and inode with the ones it was made with or checked under, and only then removes it. What is left is
// the moment between that look and rm, which goes by path too: there, somebody who may rename the entries of TMPDIR could put
// something else in its place. Nobody else may in a TMPDIR only its owner may write, or in one with the sticky bit (/tmp),
// where only an entry's owner, the directory's owner and root rename an entry; `tmpdirProblem` refuses any other TMPDIR. Not
// looked at: who owns TMPDIR (another user's, it is theirs to rename in), and the directories above it (one writable by
// another user without the sticky bit would let that user move TMPDIR itself).

/**
 * The file in a directory from `makeSandbox` that says whose it is: `sweep` removes only a directory that has one, or one with
 * nothing in it at all (a run killed before it wrote this) that has not changed for SWEEP_AFTER_MS.
 */
export const OWNER_FILE = 'owner.json';

/** @type {Promise<string|null>|undefined} this process's PID namespace (Linux; null elsewhere): a PID names its processes only in there */
let pidNamespace;
const ownNamespace = () => {
  pidNamespace ??= readlink('/proc/self/ns/pid').catch(() => null);
  return pidNamespace;
};

/** @type {Promise<string|null>|undefined} this boot's id (Linux; null elsewhere): the kernel's, new at every boot */
let bootIdentity;
const ownBoot = () => {
  bootIdentity ??= readFile('/proc/sys/kernel/random/boot_id', 'utf8').then((t) => (BOOT_ID.test(t.trim()) ? t.trim() : null), () => null);
  return bootIdentity;
};
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A new temporary directory for one run, spelled as it really is: `work` in it is the work
 * directory, and `stage` puts the rest there. Its second name is 128 random bits, so that
 * nobody can lay out the same path, links included, anywhere else. OWNER_FILE in it names this
 * process (its PID, and the host and PID namespace that PID means something in), when it was
 * made, and `until`, for `sweep` to tell a directory whose run is over; on Linux also when this
 * process started, in clock ticks since boot (`ticks`, `startTicks`), and the boot that counts
 * from (`boot`), which no change of the wall clock moves.
 * @param {string} [parent]
 * @param {{ until?: number|null }} [owner]  `until` the time (ms) by which the run ends by its time limit; null for none
 * @returns {Promise<{ base: string, box: string, workdir: string }>}   `base` is what to remove (`removeSandbox`)
 */
export async function makeSandbox(parent = tmpdir(), { until = null } = {}) {
  const made = await mkdtemp(join(parent, 'reslim-'));
  let base = made;
  try {
    base = await realpath(made);
    const info = await lstat(base, { bigint: true });
    if (!info.isDirectory()) throw new Error(`${base}: not the directory just made`);
    // This process's before it says so: a sweep in this process never takes it for an abandoned one.
    live.set(base, { dev: info.dev, ino: info.ino });
    const [pidns, ticks, boot] = await Promise.all([ownNamespace(), startTicks(process.pid, true), ownBoot()]);
    const owner = { pid: process.pid, host: hostname(), pidns, started: Date.now(), until, ticks, boot };
    await writeFile(join(base, OWNER_FILE), JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    const box = join(base, randomBytes(16).toString('hex'));
    await mkdir(join(box, 'work'), { recursive: true });
    return { base, box, workdir: join(box, 'work') };
  } catch (e) {
    // Removed only once it is known as made (`live`): a directory that could not even be looked at is left, not removed by path.
    await removeSandbox(base);
    throw e;
  }
}

/**
 * Whether `base`, a directory from `makeSandbox`, is still there as it was made (the same device and inode, not a link): what
 * the analysis is started on, and its wrapper binds, is that directory and not another put at its path.
 * @param {string} base
 */
export async function sandboxIntact(base) {
  const id = live.get(base);
  if (id === undefined) return false;
  try {
    return sameDirectory(await lstat(base, { bigint: true }), id);
  } catch {
    return false;
  }
}

/**
 * Removes a directory from `makeSandbox` (its `base`) and everything in it, while that path still names the directory it made
 * (`sameDirectory`); anything else there is left alone.
 * @param {string} base
 */
export async function removeSandbox(base) {
  const id = live.get(base);
  if (id === undefined) return;
  try {
    if (sameDirectory(await lstat(base, { bigint: true }), id)) await rm(base, { recursive: true, force: true });
  } catch {
    // Gone already, or what is left of it is the next run's to sweep.
  }
  live.delete(base);
}

/**
 * Removes at once every directory from `makeSandbox` this process has not removed yet: for bin/reslim.mjs, which ends the
 * process on an internal error without waiting for anything else.
 */
export function removeSandboxesSync() {
  for (const [base, id] of live) {
    try {
      const info = lstatSync(base, { bigint: true, throwIfNoEntry: false });
      if (info !== undefined && sameDirectory(info, id)) rmSync(base, { recursive: true, force: true, maxRetries: 2 });
      live.delete(base);
    } catch {
      // What cannot be removed now is the next run's to sweep.
    }
  }
}

/** How long past the end of its time limit (past its making, without one) `sweep` keeps a directory, whatever its PID says. */
export const SWEEP_AFTER_MS = 24 * 3600 * 1000;
// How `makeSandbox` names its directories, and what may be in one: the owner file, the directory `stage` fills, what
// `probeLinks` writes beside it, and the root the unshare wrapper builds.
const SANDBOX_NAME = /^reslim-[A-Za-z0-9]{6}$/;
const SANDBOX_ENTRY = (name) => name === OWNER_FILE || name === 'outside' || /^[0-9a-f]{32}$/.test(name) || /^\.root-[0-9a-f]{16}$/.test(name);
// Opened without following a link, and without waiting on a FIFO put in its place.
const NO_FOLLOW = (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/**
 * @typedef {{ pid: number, host: string, pidns: string|null, started: number, until: number|null, ticks?: number|null,
 *   boot?: string|null }} Owner
 * What OWNER_FILE says; `ticks` and `boot` only in one written since they were added (and null where /proc could not say)
 */
/**
 * What OWNER_FILE at `path` says; null unless it is a small regular file (not a link) of this user's (`uid`) that says it as
 * `makeSandbox` does.
 * @returns {Promise<Owner|null>}
 */
async function readOwner(path, uid) {
  // Windows has no O_NOFOLLOW: the link is refused by lstat, and the file opened must be the one lstat saw.
  let seen;
  let fh;
  try {
    seen = await lstat(path, { bigint: true });
    if (!seen.isFile()) return null;
    fh = await open(path, fsConstants.O_RDONLY | NO_FOLLOW);
  } catch {
    return null;
  }
  try {
    const info = await fh.stat({ bigint: true });
    if (info.dev !== seen.dev || info.ino !== seen.ino) return null;
    if (!info.isFile() || info.size > 1024n || (uid !== undefined && info.uid !== BigInt(uid))) return null;
    const owner = JSON.parse(await fh.readFile('utf8'));
    const time = (t) => typeof t === 'number' && Number.isFinite(t);
    const valid = owner !== null && typeof owner === 'object' && Number.isSafeInteger(owner.pid) && owner.pid > 0
      && typeof owner.host === 'string' && (owner.pidns === null || typeof owner.pidns === 'string')
      && time(owner.started) && (owner.until === null || time(owner.until))
      && (owner.ticks == null || (Number.isSafeInteger(owner.ticks) && owner.ticks >= 0))
      && (owner.boot == null || (typeof owner.boot === 'string' && BOOT_ID.test(owner.boot)));
    return valid ? owner : null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * How much later than OWNER_FILE's `started` the process with its PID may have started and still be the run that wrote it:
 * the boot time /proc gives is in whole seconds, the two clocks are read at different moments, and a wall-clock correction
 * between them (NTP) must not make a live run look like a reused PID: a minute, as a live run losing its directory fails it.
 */
export const REUSE_SLACK_MS = 60_000;

/**
 * When the process `pid` started (ms since the epoch), from /proc/<pid>/stat (its starttime, in clock ticks since boot) and
 * /proc/stat (btime, the boot time); null where that cannot be read (not Linux, no /proc). A clock tick is taken as 10 ms:
 * USER_HZ, what /proc counts in, is 100 on every architecture Node runs Linux on (sysconf would take a child process).
 * @param {number} pid
 * @returns {Promise<number|null>}
 */
export async function processStart(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const [ticks, system] = await Promise.all([startTicks(pid), readFile('/proc/stat', 'utf8')]);
    const boot = Number(/^btime (\d+)$/m.exec(system)?.[1]);
    return ticks !== null && Number.isSafeInteger(boot) && boot > 0 ? boot * 1000 + ticks * 10 : null;
  } catch {
    return null;
  }
}

/**
 * When the process `pid` started, as /proc/<pid>/stat says it (starttime, field 22: clock ticks since boot, which no change of
 * the wall clock moves); null where that cannot be read (not Linux, no /proc, no such process). `self`: read
 * /proc/self/stat, and only if it names `pid` (a /proc of another PID namespace would not).
 * @param {number} pid
 * @param {boolean} [self]
 * @returns {Promise<number|null>}
 */
export async function startTicks(pid, self = false) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = await readFile(self ? '/proc/self/stat' : `/proc/${pid}/stat`, 'utf8');
    if (self && Number(stat.slice(0, stat.indexOf(' '))) !== pid) return null;
    // The command's name, in parentheses, may hold spaces and parentheses itself: the fields are counted from the last ')'.
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    // After it: field 3 (state) on; starttime is field 22.
    const ticks = Number(stat.slice(close + 2).split(' ')[19]);
    return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
  } catch {
    return null;
  }
}

/**
 * Whether the run that made `base` (its OWNER_FILE `owner`) is over and left it. A run of this host and PID namespace: its
 * process has ended, or its PID is now another process's: one whose start in clock ticks since boot is not the one the owner
 * file gives for the same boot (Linux: `startTicks`), or, without those (an owner file written before they were added, or no
 * /proc to read them in, or another boot), one that started after the run did by the wall clock (`processStart`); a run
 * still going is kept however old (`--timeout 0` has no end). Any other (another machine's or container's sharing the
 * directory, or, on Linux, one whose PID namespace is not known, where its PID may name another process): its time limit
 * (its making, without one) ended more than SWEEP_AFTER_MS ago.
 * @param {Owner} owner
 * @param {string} base
 * @param {number} now
 */
async function abandoned(owner, base, now) {
  const ns = await ownNamespace();
  // Without PID namespaces (not Linux) the host says it all; on Linux a namespace not known to both is not the same one.
  const local = owner.host === hostname() && owner.pidns === ns && (ns !== null || process.platform !== 'linux');
  if (!local) return now > (owner.until ?? owner.started) + SWEEP_AFTER_MS;
  // This process's PID: one of its own directories, or one that an earlier process with the same PID left (in a container).
  if (owner.pid === process.pid) return !live.has(base);
  try {
    process.kill(owner.pid, 0);
  } catch (e) {
    // EPERM: alive, another user's.
    if (e?.code === 'ESRCH') return true;
  }
  // Alive: the run itself, unless that process is not the one that wrote the owner file (its PID used again). In ticks since
  // this boot, the same start is the same process, whatever the wall clock did meanwhile (an NTP step).
  if (owner.ticks != null && owner.boot != null && owner.boot === await ownBoot()) {
    const ticks = await startTicks(owner.pid);
    if (ticks !== null) return ticks !== owner.ticks;
  }
  // By the wall clock: a start after the run wrote its owner file (REUSE_SLACK_MS). Where its start cannot be read, it is
  // taken for the run.
  const start = await processStart(owner.pid);
  return start !== null && start > owner.started + REUSE_SLACK_MS;
}

/**
 * Removes from `parent` the directories a run killed outright (SIGKILL, an internal error) left: those named as `makeSandbox`
 * names them, directories (not links) of this user's with nothing in them but what a run puts there, whose OWNER_FILE, a file
 * of this user's, names a process of this host and PID namespace that has ended or, for another host's or PID namespace's
 * run, a time limit (its making, without one) that ended more than SWEEP_AFTER_MS ago (`abandoned`); and those with nothing
 * in them at all, not even an OWNER_FILE, unchanged for SWEEP_AFTER_MS (`emptyAndOld`). Nothing else is touched, and no
 * link followed: a directory is removed only while it is still the one (device and inode) that all of this was checked in.
 * @param {string} [parent]
 * @param {number} [now]
 * @returns {Promise<string[]>} what was removed
 */
export async function sweep(parent = tmpdir(), now = Date.now()) {
  /** @type {string[]} */
  const removed = [];
  let names;
  try {
    names = await readdir(parent);
  } catch {
    return removed;
  }
  const uid = process.getuid?.();
  for (const name of names) {
    if (!SANDBOX_NAME.test(name)) continue;
    const at = join(parent, name);
    try {
      const info = await lstat(at, { bigint: true });
      if (!info.isDirectory() || (uid !== undefined && info.uid !== BigInt(uid))) continue;
      const owner = await readOwner(join(at, OWNER_FILE), uid);
      if (owner === null) {
        if (await emptyAndOld(at, info, now)) removed.push(at);
        continue;
      }
      if (!await abandoned(owner, await realpath(at), now)) continue;
      if (!(await readdir(at)).every(SANDBOX_ENTRY)) continue;
      // Still the directory its owner file and its entries were read in (what is left: `sameDirectory`).
      if (!sameDirectory(await lstat(at, { bigint: true }), info)) continue;
      // An analysis process left without its supervisor may still be writing in there: a few tries.
      // The owner file goes last: a sweep cut short leaves a directory the next one still knows.
      for (const entry of await readdir(at)) {
        if (entry !== OWNER_FILE) await rm(join(at, entry), { recursive: true, force: true, maxRetries: 2 });
      }
      await rm(at, { recursive: true, force: true, maxRetries: 2 });
      removed.push(at);
    } catch {
      // Gone already, or not this user's to look into: left as it is.
    }
  }
  return removed;
}

/**
 * Removes `at` (lstat `info`, a directory of this user's named as `makeSandbox` names one) if a run was killed between
 * making it and writing its OWNER_FILE: nothing in it at all, not this process's, and not changed for SWEEP_AFTER_MS
 * (mtime). rmdir removes only an empty directory, whatever was put in it since it was looked at.
 * @returns {Promise<boolean>} whether it was removed
 */
async function emptyAndOld(at, info, now) {
  if (Number(info.mtimeMs) + SWEEP_AFTER_MS >= now || live.has(await realpath(at))) return false;
  if ((await readdir(at)).length > 0) return false;
  if (!sameDirectory(await lstat(at, { bigint: true }), info)) return false;
  await rmdir(at);
  return true;
}

/**
 * Whether a directory of `mode` lets users other than its owner rename or remove what is put in it: writable by its group or
 * by everyone, without the sticky bit (with it, as /tmp has, only an entry's owner, the directory's owner and root may).
 * @param {number} mode
 */
export function sharedTmpdir(mode) {
  return (mode & 0o022) !== 0 && (mode & 0o1000) === 0;
}

/**
 * Why `dir` (TMPDIR) is no place for this run's directories, as a sentence for the user; null when it is one. It must be an
 * absolute path to a directory, have no `*` in its real path (Node's permission model reads one as a wildcard), and, on a
 * system with users (not Windows), not let other users rename entries in it (`sharedTmpdir`): what a run removes there it
 * removes by path (`sameDirectory`). Checked before the system is probed and before `sweep`: both work in TMPDIR.
 * @param {string} [dir]
 * @returns {Promise<string|null>}
 */
export async function tmpdirProblem(dir = tmpdir()) {
  const cannot = (why) => `cannot create a temporary directory in ${dir} (${why}); set TMPDIR to a writable directory.`;
  if (!isAbsolute(dir)) return cannot('not an absolute path');
  let real;
  let info;
  try {
    real = await realpath(dir);
    info = await stat(real);
  } catch (e) {
    return cannot(e?.code ?? e?.message);
  }
  if (!info.isDirectory()) return cannot('ENOTDIR');
  if (real.includes('*')) {
    return `the temporary directory ${real} has a "*" in its path, which Node's permission model reads as a wildcard; `
      + 'set TMPDIR to a directory whose path has none.';
  }
  if (process.platform === 'win32' || !sharedTmpdir(info.mode)) return null;
  return `the temporary directory ${real} can be written by other users (mode ${(info.mode & 0o7777).toString(8).padStart(4, '0')}) `
    + 'and has no sticky bit: they could swap what this run removes there for something of yours. '
    + 'Set TMPDIR to a private directory (yours, mode 700), or one with the sticky bit such as /tmp.';
}

/**
 * Node's permission model, letting a process read `read` and write `write` and nothing else (what `confinement` starts the
 * analysis with, and `probeLinks` tries). bin/reslim.mjs refuses a Node before 22.22, so the permission model has its stable name.
 * @param {string[]} read
 * @param {string[]} write
 */
export function permission(read, write) {
  return ['--permission', ...read.map((p) => `--allow-fs-read=${p}`), ...write.map((p) => `--allow-fs-write=${p}`)];
}

/** The Node options that confine the analysis process to `plan`, a plan from `stage`. */
export function confinement(plan) {
  const { read, write } = grants(plan);
  const has = (option) => process.allowedNodeEnvironmentFlags.has(option);
  return [...permission(read, write),
    // node:sqlite (Node 22.5 and later) opens its files itself, past the permission model.
    ...(has('--no-experimental-sqlite') ? ['--no-experimental-sqlite'] : []),
    // A V8 option (every Node this runs on has it): v8.setFlagsFromString then ends the process.
    '--freeze-flags-after-init',
    `--diagnostic-dir=${plan.workdir}`,
    '--disable-warning=ExperimentalWarning',
    `--max-old-space-size=${heapMegabytes()}`];
}

/**
 * Three quarters of the memory this process may use (a container's limit when there is one):
 * Node's default heap stops near 2 GB on a small runner, and an image of a few million files
 * needs more. The heap only grows as far as the analysis needs it.
 */
export function heapMegabytes() {
  const limit = process.constrainedMemory?.() || 0;
  const total = totalmem();
  const bytes = limit > 0 && limit < total ? limit : total;
  return Math.max(512, Math.floor((bytes * 0.75) / 2 ** 20));
}

/**
 * @typedef {Object} Isolation  what keeps the analysis process from the rest of the system besides Node's permission model,
 *   as the report's meta.isolation says (cli/child.mjs adds `lockdown`)
 * @property {'bwrap'|'unshare'|'none'} netns  the program that started it in a network namespace of its own (no interface but a
 *   loopback of its own: no TCP or UDP connection, no abstract Unix socket out of it), or 'none'
 * @property {boolean} pidns    in a PID namespace of its own: no process outside it can be signalled, this one included
 * @property {boolean} mountns  in a file system of its own: the system's programs and libraries and its temporary directory, read
 *   only, its work directory, and no Unix socket of the host's, the container engine's among them
 */
/**
 * @typedef {Object} Wrapper  how the analysis process is started
 * @property {Isolation} isolation
 * @property {((base: string, workdir: string) => { command: string, args: string[] })|null} wrap  the program to start and its
 *   arguments up to Node's path, for a run whose temporary directory is `base` and work directory `workdir` (`base` or in it,
 *   the one it may write); null: Node itself
 */
/** @type {Readonly<Wrapper>} Node started as it is: its permission model and cli/child.mjs's lockdown only. */
export const UNWRAPPED = Object.freeze({ isolation: Object.freeze({ netns: 'none', pidns: false, mountns: false }), wrap: null });

/**
 * Where the programs are looked for: system directories only, not PATH, which a workflow may extend with a directory
 * of the repository. NixOS keeps them in /run/current-system/sw/bin; the ones unshare's view is built with may be in sbin.
 */
const SYSTEM_BIN = ['/usr/bin', '/bin', '/usr/local/bin', '/run/current-system/sw/bin'];
const SYSTEM_SBIN = [...SYSTEM_BIN, '/usr/sbin', '/sbin'];
/** The directories of the system's programs and libraries, which the analysis sees (read only), as they are. */
const SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
/** The devices it sees under unshare: bubblewrap's (--dev) but for the terminal. */
const DEVICES = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom'];
/** This Node, the one the analysis process runs; process.execPath may change later (a test's stand-in). */
const NODE = process.execPath;
/**
 * The probe each wrapper is tried with, run in it (plain Node, not confined), given a temporary directory and the work
 * directory in it: what of the namespaces it can see. Its process ids and those in /proc (1 is the namespace's init:
 * bwrap's, or a shell's), its network interfaces, the names at its file system's root, and what writing a file in the
 * temporary directory and in the work directory does, and the capabilities it has (in its user namespace).
 */
const PROBE = 'import os from "node:os"; import fs from "node:fs"; const [base, work] = process.argv.slice(1); '
  + 'const write = (dir) => { try { fs.writeFileSync(`${dir}/probe`, ""); return "written"; } catch (e) { return e.code; } }; '
  + 'process.stdout.write(JSON.stringify({ pid: process.pid, ppid: process.ppid, interfaces: Object.keys(os.networkInterfaces()), '
  + 'root: fs.readdirSync("/"), processes: fs.readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n)).map(Number), '
  + 'caps: /^CapEff:\\s*(\\S+)$/m.exec(fs.readFileSync("/proc/self/status", "utf8"))?.[1] ?? null, base: write(base), work: write(work) }));';
const PROBE_MS = 5000;

/**
 * A path the analysis process sees as it is on the host: a directory (with what is mounted in it) or a file, read only,
 * or a symbolic link (`to` its target).
 * @typedef {{ kind: 'dir'|'file'|'link', path: string, to?: string }} Shown
 */
/**
 * What of the file system the analysis process sees besides its temporary directory, /dev and /proc: SYSTEM_DIRS as they
 * are, the dynamic loader's cache, and the files this Node maps where those do not have them, and `also`. A file in Nix's
 * store is shown with its store path (one package, which never changes); any other file is shown alone, not its directory:
 * a Node in a home directory shows nothing else of it.
 * @param {string[]} also  more files to show so
 * @returns {Promise<{ shown: Shown[], names: Set<string> }>}  what it sees; the names at its root
 */
async function systemView(also) {
  /** @type {Shown[]} */
  const shown = [];
  const names = new Set(['dev', 'proc']);
  for (const dir of SYSTEM_DIRS) {
    const info = await lstat(dir).catch(() => null);
    if (info?.isSymbolicLink()) shown.push({ kind: 'link', path: dir, to: await readlink(dir) });
    else if (info?.isDirectory()) shown.push({ kind: 'dir', path: dir });
    else continue;
    names.add(topName(dir));
  }
  if (await access('/etc/ld.so.cache').then(() => true, () => false)) {
    shown.push({ kind: 'file', path: '/etc/ld.so.cache' });
    names.add('etc');
  }
  const maps = await readFile('/proc/self/maps', 'utf8').catch(() => '');
  const files = [NODE, ...maps.split('\n').map((line) => /^(?:\S+\s+){5}(\/.+)$/.exec(line)?.[1] ?? ''), ...also];
  /** @type {string[]} */
  const roots = [];
  for (const file of files) {
    if (!file.startsWith('/') || file.endsWith(' (deleted)') || /^\/(dev|proc|sys|memfd:)/.test(file)) continue;
    if (SYSTEM_DIRS.some((d) => file.startsWith(`${d}/`))) continue;
    const root = /^\/nix\/store\/[^/]+/.exec(file)?.[0] ?? file;
    if (!roots.includes(root)) roots.push(root);
  }
  for (const root of roots.sort()) {
    if (roots.some((r) => r !== root && root.startsWith(`${r}/`))) continue;
    const info = await stat(root).catch(() => null);
    if (info === null) continue;
    shown.push({ kind: info.isDirectory() ? 'dir' : 'file', path: root });
    names.add(topName(root));
  }
  return { shown, names };
}

/** The first name of an absolute path. */
function topName(path) {
  return path.split('/')[1];
}

/** `path`, each link on the way from it to the file it names, and that file as it really is. */
async function hops(path) {
  const found = [];
  let at = path;
  for (let i = 0; i < 40; i++) {
    found.push(at);
    if (!(await lstat(at).catch(() => null))?.isSymbolicLink()) break;
    at = resolve(dirname(at), await readlink(at));
  }
  const real = await realpath(path).catch(() => null);
  return real === null ? found : [...found, real];
}

/**
 * The program at `path` and the files it loads as glibc's dynamic loader lists them (LD_TRACE_LOADED_OBJECTS: the loader
 * lists them and runs nothing of the program), each with the links on the way to it (`hops`); only the program where the
 * loader lists nothing.
 * @param {string} path
 * @param {AbortSignal} [signal]
 * @returns {Promise<string[]>}
 */
async function loads(path, signal) {
  const { code, out } = await probe(path, [], PROBE_MS, { LD_TRACE_LOADED_OBJECTS: '1' }, signal);
  const listed = code === 0 ? [...out.matchAll(/^\s+(?:\S+ => )?(\/\S+) \(0x[0-9a-f]+\)$/gm)].map((m) => m[1]) : [];
  return (await Promise.all([path, ...listed].map(hops))).flat();
}

/**
 * The shell unshare starts as the namespaces' init: it builds the file system the analysis process sees (what bubblewrap's
 * arguments give it, its root read only too), starts the process and waits for it. Its arguments: the paths of mount,
 * umount, mkdir, pivot_root and setpriv; the directory to build the new root on (made here, in the temporary directory);
 * the work directory; then what to show, each a kind and a path, up to `--`: `system` (read only, with what is mounted in
 * it, read only too), `ro` and `rw` (as it is, read only or not), `proc` (a /proc of the PID namespace); then Node and
 * its arguments. Then the new root becomes the root and the host's is let go (pivot_root and a lazy umount: nothing of it
 * is left in the namespace but what was shown), and Node starts without the capabilities the namespace's root has in it
 * (setpriv), as bubblewrap starts it: it can mount nothing, nor make a read-only mount writable again. A step that fails
 * ends the shell with 125 before Node starts. The path of every program it runs is absolute (it has no PATH); umount and
 * setpriv run once the new root is the root, which shows them.
 */
const UNSHARE_INIT = [
  'm=$1 u=$2 d=$3 p=$4 c=$5 r=$6 w=$7',
  'shift 7',
  // What it makes, it makes in the new root (its working directory, `l` relative to it): never on the host's file system,
  // even once the temporary directory is removed under it (a supervisor killed outright, its directory swept).
  '"$d" "$r" && "$m" -t tmpfs -o mode=0755 reslim "$r" && cd "$r" || exit 125',
  'while [ "$1" != -- ]; do',
  '  t=$r$2 l=.$2',
  '  if [ "$1" = proc ]; then "$d" -p "$l" && "$m" -t proc proc "$t" || exit 125',
  '  else',
  '    if [ -d "$2" ]; then "$d" -p "$l" || exit 125; else "$d" -p "${l%/*}" && : > "$l" || exit 125; fi',
  '    if [ "$1" = system ]; then',
  '      "$m" --rbind "$2" "$t" && "$m" -o remount,bind,ro "$t" || exit 125',
  '      while read -r _ _ _ _ s _; do',
  '        case $s in "$t"/*) "$m" -o remount,bind,ro "$s" || exit 125 ;; esac',
  '      done < /proc/self/mountinfo',
  '    else',
  '      "$m" --bind "$2" "$t" || exit 125',
  '      if [ "$1" = ro ]; then "$m" -o remount,bind,ro "$t" || exit 125; fi',
  '    fi',
  '  fi',
  '  shift 2',
  'done',
  'shift',
  '"$m" -o remount,bind,ro "$r" && cd "$r" && "$p" . . && "$u" -l . && cd "$w" || exit 125',
  '"$c" --inh-caps=-all --bounding-set=-all -- "$@"; exit $?',
].join('\n');

/**
 * Starts `command` with `args`, its environment `env` (empty), and resolves with what it printed and how it ended; it is
 * killed after `ms`, or once `signal` aborts (which rejects with its reason: what it saw then says nothing). Its output is
 * read up to 64 KiB.
 * @param {string} command
 * @param {string[]} args
 * @param {number} ms
 * @param {Record<string, string>} [env]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ code: number|null, out: string }>}
 */
function probe(command, args, ms, env = {}, signal = undefined) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let out = '';
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], env, cwd: '/' });
    } catch {
      resolve({ code: null, out: '' });
      return;
    }
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(kill, ms);
    signal?.addEventListener('abort', kill, { once: true });
    child.stdout?.on('data', (d) => {
      if (out.length < 65536) out += d;
    });
    child.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code, out });
    });
  });
}

/** The first of `paths` that is a program this user may run, or null. */
async function program(paths) {
  for (const path of paths) {
    if (await access(path, fsConstants.X_OK).then(() => true, () => false)) return path;
  }
  return null;
}

/**
 * Finds how this system lets the analysis process be started in namespaces of its own (Linux; elsewhere, or where the
 * system does not let this user make them, UNWRAPPED): bubblewrap, else util-linux's unshare with a shell that builds the
 * same file system (UNSHARE_INIT; with mount, umount, mkdir, pivot_root and setpriv from the system's directories, or not
 * at all).
 * Each is tried with PROBE in a temporary directory of its own, made as a run's is, and counts only for what the probe saw
 * from inside: a network of nothing but a loopback, a PID namespace with no other process but its init, nothing at the
 * root of the file system but what it was given, of the temporary directory only the work directory writable, and no
 * capability. A
 * wrapper that cannot be run, or fails, or isolates less than that, is passed over without a word; the report says what
 * applied.
 * Under unshare the analysis is not the namespace's init: a shell is, and waits for it. An init gets no signal it has no
 * handler for, not even its own abort (a heap that runs out ends it with SIGSEGV then, not SIGABRT), and the exit code of a
 * process ended by a signal is the shell's 128 + its number, as it is bwrap's (startAnalysis reads it back as the signal).
 * @param {{ bwrap?: string[], unshare?: string[], also?: string[], signal?: AbortSignal }} [where]  the paths to look for each
 *   program at (SYSTEM_BIN); `also`, files for the analysis to see besides the ones this Node maps; `signal` stops the probes
 *   (it rejects with its reason then: what they saw says nothing)
 * @returns {Promise<Wrapper>}
 */
export async function probeIsolation({ bwrap = SYSTEM_BIN.map((d) => `${d}/bwrap`), unshare = SYSTEM_BIN.map((d) => `${d}/unshare`), also = [], signal } = {}) {
  if (process.platform !== 'linux') return UNWRAPPED;
  let sandbox;
  try {
    sandbox = await makeSandbox();
  } catch {
    return UNWRAPPED;
  }
  const { base, workdir } = sandbox;
  /**
   * @param {{ command: string, args: string[] }} started  the wrapper, as a run would start it
   * @param {Set<string>} names  what may be at the root of its file system besides the temporary directory
   */
  const sees = async ({ command, args }, names) => {
    // What it binds is the directory made for it.
    if (!await sandboxIntact(base)) return false;
    const { code, out } = await probe(command, [...args, NODE, '--input-type=module', '-e', PROBE, base, workdir], PROBE_MS, {}, signal);
    let seen;
    try {
      seen = JSON.parse(out);
    } catch {
      return false;
    }
    const allowed = new Set([...names, topName(base)]);
    return code === 0 && seen?.ppid === 1 && Array.isArray(seen.processes) && seen.processes.includes(seen.pid)
      && seen.processes.every((p) => p === 1 || p === seen.pid)
      && Array.isArray(seen.interfaces) && seen.interfaces.every((i) => i === 'lo')
      && Array.isArray(seen.root) && seen.root.every((n) => allowed.has(n)) && seen.base === 'EROFS' && seen.work === 'written'
      && /^0+$/.test(seen.caps);
  };
  try {
    const bwrapAt = await program(bwrap);
    if (bwrapAt !== null) {
      const { shown, names } = await systemView(also);
      const view = shown.flatMap((s) => (s.kind === 'link' ? ['--symlink', /** @type {string} */ (s.to), s.path] : ['--ro-bind', s.path, s.path]));
      /** @param {string} at  @param {string} work */
      const wrap = (at, work) => ({
        command: bwrapAt,
        // --new-session: no terminal to push input into (TIOCSTI); --die-with-parent: nothing of it outlives bwrap.
        args: ['--unshare-all', '--die-with-parent', '--new-session', ...view, '--dev', '/dev', '--proc', '/proc',
          // --remount-ro /: its own root (a tmpfs) read only as well, as under unshare; the work directory's bind keeps its own flags.
          '--ro-bind', at, at, '--bind', work, work, '--remount-ro', '/', '--chdir', work, '--'],
      });
      if (await sees(wrap(base, workdir), names)) return { isolation: { netns: 'bwrap', pidns: true, mountns: true }, wrap };
    }
    const unshareAt = await program(unshare);
    const tools = await Promise.all(['mount', 'umount', 'mkdir', 'pivot_root', 'setpriv'].map((name) => program(SYSTEM_SBIN.map((d) => `${d}/${name}`))));
    if (unshareAt !== null && await program(['/bin/sh']) !== null && tools.every((t) => t !== null)) {
      const [mount, umount, mkdir, pivot, setpriv] = /** @type {string[]} */ (tools);
      // umount and setpriv run once the new root is the root: it shows them, and what they load.
      const { shown, names } = await systemView([...also, ...await loads(umount, signal), ...await loads(setpriv, signal)]);
      /** @type {string[]} */
      const view = [];
      for (const s of shown) {
        // A link to a directory is shown as that directory; one to nothing, not at all.
        if (s.kind !== 'link' || await stat(s.path).then((i) => i.isDirectory(), () => false)) view.push('system', s.path);
      }
      for (const device of DEVICES) {
        if (await access(device).then(() => true, () => false)) view.push('rw', device);
      }
      /** @param {string} at  @param {string} work */
      const wrap = (at, work) => ({
        command: unshareAt,
        // --kill-child: the shell, and with it the namespace, ends when unshare does.
        args: ['--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', '--kill-child', '--', '/bin/sh', '-c', UNSHARE_INIT, 'sh',
          mount, umount, mkdir, pivot, setpriv, join(at, `.root-${randomBytes(8).toString('hex')}`), work,
          ...view, 'proc', '/proc', 'ro', at, 'rw', work, '--'],
      });
      if (await sees(wrap(base, workdir), names)) return { isolation: { netns: 'unshare', pidns: true, mountns: true }, wrap };
    }
    return UNWRAPPED;
  } finally {
    await removeSandbox(base);
  }
}

/**
 * A probe run once per process (`run`, given the signal that stops it): `get` its answer, the same promise each time;
 * `stop` stops it if it has not answered yet, and the next `get` runs it again. A probe stopped rejects: it answers nothing.
 * @template T
 * @param {(signal: AbortSignal) => Promise<T>} run
 */
function once(run) {
  /** @type {{ promise: Promise<T>, controller: AbortController, settled: boolean }|null} */
  let current = null;
  /** The runs not yet over, stopped ones included: each removes its own directory as it ends. */
  const running = new Set();
  return {
    /** Resolves once every run so far is over. */
    async over() {
      await Promise.allSettled([...running]);
    },
    get() {
      if (current === null) {
        const controller = new AbortController();
        const entry = { promise: run(controller.signal), controller, settled: false };
        running.add(entry.promise);
        entry.promise.then(() => {
          entry.settled = true;
          running.delete(entry.promise);
        }, () => {
          running.delete(entry.promise);
          if (current === entry) current = null;
        });
        current = entry;
      }
      return current.promise;
    },
    stop() {
      if (current === null || current.settled) return;
      current.controller.abort();
      current = null;
    },
  };
}

const wrapperProbe = once((signal) => probeIsolation({ signal }));
/** How the analysis process is started on this system (`probeIsolation`), found once per process. */
export function isolation() {
  return wrapperProbe.get();
}

/**
 * What `probeLinks` found: `made` true when a process under Node's permission model made a link in the directory it may
 * write, false when every way to one was refused, null when the probe could not tell (`why`).
 * @typedef {{ made: boolean|null, why?: string }} Links
 */
/**
 * The probe `probeLinks` runs under the permission model, with the directories it reads (`read`, with a file `f` in it, and
 * `work`), writes (`work`) and may not touch (`outside`, a file) spelled in: every way Node's JavaScript offers to make a link
 * in `work`, each to every target a confined process could name. A symbolic link to a directory it may read is the escape
 * (Node 22.21, 24.12, 25.2 and older allow it: the permission model checks a path as it is spelled, so `link/../..` is
 * `work` to it and wherever the link leads, climbed, to the system); a hard link to a file it may not write, the other kind.
 * A refusal may come as an exception thrown later (22.15's fs.promises.link), so none of them ends it. When it is done
 * trying, it prints `tried` and ends once the calls it made have come back; anything in `work` then is a link it made.
 */
const LINK_PROBE = ({ read, work, outside }) => `import fs from 'node:fs';
const [read, work, outside] = ${JSON.stringify([read, work, outside])};
const none = () => {};
process.on('uncaughtException', none);
process.on('unhandledRejection', none);
let n = 0;
const at = () => work + '/l' + n++;
const attempt = (f) => { try { const p = f(); if (p && typeof p.catch === 'function') p.catch(none); } catch {} };
for (const target of [work, work + '/x', read, read + '/f', '.', '..', '../..', outside, Buffer.from(work)]) {
  attempt(() => fs.symlinkSync(target, at()));
  attempt(() => fs.symlink(target, at(), none));
  attempt(() => fs.promises.symlink(target, at()));
}
for (const file of [read + '/f', outside]) {
  attempt(() => fs.linkSync(file, at()));
  attempt(() => fs.link(file, at(), none));
  attempt(() => fs.promises.link(file, at()));
}
process.stdout.write('tried');
`;

/**
 * Whether this Node lets a process it confines (as `confinement` does, `options` giving the flags) make a link in the
 * directory it may write: in a temporary directory of its own in `parent`, LINK_PROBE is run under the permission model and
 * the work directory looked at afterwards. Node 22.22, 24.13 and 25.3 refuse every way (CVE-2025-55130); bin/reslim.mjs's floor
 * says so first, this is what holds.
 * @param {{ options?: (read: string[], write: string[]) => string[], parent?: string, ms?: number, signal?: AbortSignal }} [how]
 *   `options` in place of `permission` (a test's: a Node that does not confine); `parent` in place of tmpdir(); `ms` in place
 *   of PROBE_MS; `signal` stops the probe (it rejects with its reason then)
 * @returns {Promise<Links>}
 */
export async function probeLinks({ options = permission, parent = tmpdir(), ms = PROBE_MS, signal } = {}) {
  let made;
  try {
    made = await makeSandbox(parent);
  } catch (e) {
    return { made: null, why: `cannot create a temporary directory in ${parent} (${e?.code ?? e?.message})` };
  }
  const { base, box, workdir: work } = made;
  try {
    const read = join(box, 'read');
    const outside = join(base, 'outside');
    await mkdir(read);
    await writeFile(join(read, 'f'), '');
    await writeFile(outside, '');
    const args = [...options([read, work], [work]), '--input-type=module', '-e', LINK_PROBE({ read, work, outside })];
    const { code, out } = await probe(NODE, args, ms, {}, signal);
    if (!await sandboxIntact(base)) return { made: null, why: `its temporary directory ${base} was replaced` };
    const left = await readdir(work).catch(() => null);
    if (left === null) return { made: null, why: 'cannot read back its work directory' };
    // A link made counts whatever else became of the probe; that nothing is there, only once it is known to have tried.
    if (left.length > 0) return { made: true };
    if (code !== 0 || out !== 'tried') {
      return { made: null, why: code === null ? 'it could not be started, or did not end in time' : `it ended with ${code}` };
    }
    return { made: false };
  } catch (e) {
    if (signal?.aborted) throw e;
    return { made: null, why: String(e?.code ?? e?.message) };
  } finally {
    await removeSandbox(base);
  }
}

const linkProbe = once((signal) => probeLinks({ signal }));
/** Whether this Node lets a confined process make links (`probeLinks`), found once per process. */
export function linkSafety() {
  return linkProbe.get();
}

/**
 * Stops `isolation`'s and `linkSafety`'s probes where they have not answered yet (a run stopped by a signal or its time
 * limit): their processes are killed, and the next run probes again.
 */
export function stopProbes() {
  wrapperProbe.stop();
  linkProbe.stop();
}

// How long a run that was stopped waits for its probes to be over: their processes are killed, so
// what is left is removing two small directories.
const PROBES_OVER_MS = 5000;

// How long a run that is done waits for its sweep of what earlier runs left.
const SWEEP_WAIT_MS = 5000;

/** Resolves once `promise` settles, or after `ms`. */
async function within(promise, ms) {
  let timer = null;
  const late = new Promise((done) => {
    timer = setTimeout(done, ms);
  });
  await Promise.race([promise, late]);
  clearTimeout(timer);
}

/** Resolves once no probe is running any more, or after PROBES_OVER_MS. */
async function probesOver() {
  await within(Promise.all([wrapperProbe.over(), linkProbe.over()]), PROBES_OVER_MS);
}

/** The message the analysis process sends when run() has returned: `{ op: 'done', code }`. */
const isDone = (m) => m?.op === 'done';

const MiB = 2 ** 20;

/**
 * The longest message the analysis process may send, in bytes: any text cli/host.mjs would write,
 * as JSON spells it in the message. The reports (json, sarif) are JSON text already, and spelled
 * again they take at most twice their bytes (a `"` or `\` becomes two); any other text at most six
 * times (a control character becomes `\u00XX`). The megabyte is the rest of the request.
 */
export const MESSAGE_LIMIT = Math.max(2 * WRITE_LIMITS.json, 2 * WRITE_LIMITS.sarif,
  6 * WRITE_LIMITS.markdown, 6 * WRITE_LIMITS.fix, 6 * WRITE_LIMITS.dockerignore) + MiB;
/** The most messages the analysis process may send in one run; it needs a handful. */
export const MESSAGE_COUNT_LIMIT = 10_000;
/**
 * The most `{`, `[`, `,` and `:` one message may hold outside its strings; a request has fewer
 * than ten. It bounds the number of values JSON.parse makes of a message: a message of nothing
 * but `[0,0,0,…` would be several times its size in this process's memory.
 */
const STRUCTURE_LIMIT = 64;
/** What the channel reads into before it decodes it. */
const PAGE = 64 * 1024;

/**
 * This process's end of the channel to the analysis process, read here and not by Node's own
 * channel: that one reads a message in full, however long, before it parses it (a message of a
 * few hundred megabytes of `[0,` ends this process in a fatal error), and a message that is not
 * JSON throws here. The analysis process uses its own channel as usual (`process.send`): it is
 * given this socket as Node's channel (NODE_CHANNEL_FD), which writes each message as one line of
 * JSON. This end
 *   - reads one message at a time, the next only once the last has its answer: a request in
 *     progress holds the only message, and the analysis process can make no answers pile up here;
 *   - refuses a message longer than MESSAGE_LIMIT before it holds more of it than that, one with
 *     more structure than STRUCTURE_LIMIT before it is parsed, one that is not UTF-8 or not JSON, and more than
 *     MESSAGE_COUNT_LIMIT messages. A refusal ends the reading: `refuse` is called once, with why.
 * Every message but the completion message gets exactly one answer (cli/host.mjs `serve`). Once the analysis process has
 * ended (`ended`, or its end of the socket closed), what it sent is still read, a request of it still answered (the answer
 * goes nowhere), and `whenIdle` says when nothing is held any more: a completion message it sent after a request, before
 * it ended, is not lost.
 * @param {import('node:stream').Duplex} socket
 * @param {(why: string) => void} refuse
 * @returns {{ on: (event: string, listener: (m: any) => void) => void, readonly connected: boolean, send: (m: unknown, callback?: (e: Error|null) => void) => boolean,
 *   ended: () => void, whenIdle: (callback: () => void) => void }}
 *   `ended`: the analysis process has ended; `whenIdle` calls `callback` once, when no request waits for its answer and no
 *   bytes it received are unread (or the reading has stopped)
 */
export function readChannel(socket, refuse) {
  /** @type {((m: any) => void)[]} */
  const listeners = [];
  // `open`: reading, until a refusal; `gone`: the analysis process's end is closed, an answer goes nowhere.
  let open = true;
  let gone = false;
  /** @type {(() => void)[]} */
  let idle = [];
  let count = 0;
  let waiting = false;
  /** @type {Buffer|null} the bytes received and not yet read */
  let rest = null;
  // The message being read: its text so far (decoded a page at a time, so that a message sent a
  // byte at a time is not millions of pieces), its size in bytes, and where the reading stands.
  // Fatal: what Node's channel writes is well-formed UTF-8 (JSON.stringify spells a lone surrogate as \uXXXX).
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const page = Buffer.allocUnsafe(PAGE);
  let paged = 0;
  let text = '';
  let size = 0;
  let structure = 0;
  let quoted = false;
  let escaped = false;

  const stop = (why) => {
    if (!open) return;
    open = false;
    text = '';
    rest = null;
    socket.destroy();
    refuse(why);
  };
  const keep = (bytes) => {
    if (size + bytes.length > MESSAGE_LIMIT) {
      stop(`sent a message of more than ${MESSAGE_LIMIT} bytes`);
      return false;
    }
    size += bytes.length;
    try {
      for (let at = 0; at < bytes.length;) {
        if (paged === 0 && bytes.length - at >= PAGE) {
          text += decoder.decode(bytes.subarray(at), { stream: true });
          break;
        }
        const n = Math.min(PAGE - paged, bytes.length - at);
        bytes.copy(page, paged, at, at + n);
        paged += n;
        at += n;
        if (paged === PAGE) {
          text += decoder.decode(page, { stream: true });
          paged = 0;
        }
      }
    } catch {
      stop('sent a message that is not UTF-8 text');
      return false;
    }
    return true;
  };
  const deliver = () => {
    let line;
    try {
      line = text + decoder.decode(page.subarray(0, paged));
      text = '';
    } catch {
      stop('sent a message that is not UTF-8 text');
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      stop('sent a message that is not JSON');
      return;
    }
    paged = 0;
    size = 0;
    structure = 0;
    quoted = false;
    escaped = false;
    if (++count > MESSAGE_COUNT_LIMIT) {
      stop(`sent more than ${MESSAGE_COUNT_LIMIT} messages`);
      return;
    }
    waiting = !isDone(message);
    for (const listener of listeners) listener(message);
  };
  // Reads `chunk` up to the end of a message; what follows it, or null.
  const take = (chunk) => {
    // In UTF-8 these bytes are never part of another character, so they can be read byte by byte.
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i];
      if (b === 0x0a) {
        if (!keep(chunk.subarray(0, i))) return null;
        deliver();
        return i + 1 < chunk.length ? chunk.subarray(i + 1) : null;
      }
      if (quoted) {
        if (escaped) escaped = false;
        else if (b === 0x5c) escaped = true;
        else if (b === 0x22) quoted = false;
      } else if (b === 0x22) quoted = true;
      else if ((b === 0x7b || b === 0x5b || b === 0x2c || b === 0x3a) && ++structure > STRUCTURE_LIMIT) {
        stop('sent a message of more than the few values a request has');
        return null;
      }
    }
    keep(chunk);
    return null;
  };
  const pump = () => {
    while (open && !waiting && rest !== null) rest = take(rest);
    // Paused, the socket reads no more than its buffer's worth ahead.
    if (open && waiting) socket.pause();
    else if (open) socket.resume();
    if (open && (waiting || rest !== null)) return;
    const called = idle;
    idle = [];
    for (const callback of called) callback();
  };
  socket.on('data', (chunk) => {
    rest = chunk;
    pump();
  });
  // What it sent before its end closed is still read.
  const close = () => {
    gone = true;
  };
  socket.on('end', close);
  socket.on('close', close);
  // A write to a process that has ended; the end of the channel follows.
  socket.on('error', close);
  return {
    on: (event, listener) => {
      if (event === 'message') listeners.push(listener);
    },
    get connected() {
      return open;
    },
    send: (m, callback) => {
      if (!open) return false;
      const answered = (e) => {
        waiting = false;
        callback?.(e ?? null);
        pump();
      };
      // Written to a process that has ended, an answer would fail, and the socket be let go with what is still unread in it.
      if (gone || !socket.writable) setImmediate(answered, new Error('the analysis process has ended'));
      else socket.write(`${JSON.stringify(m)}\n`, answered);
      return true;
    },
    ended: () => {
      gone = true;
      pump();
    },
    whenIdle: (callback) => {
      idle.push(callback);
      pump();
    },
  };
}

/**
 * Node's own channel, where the analysis process gets no other (Windows, whose channel has a
 * framing of its own): it parses every message in full; only their number is held here.
 * @param {import('node:child_process').ChildProcess} child
 * @param {(why: string) => void} refuse
 * @returns {ReturnType<typeof readChannel>}
 */
function nodeChannel(child, refuse) {
  /** @type {((m: any) => void)[]} */
  const listeners = [];
  let count = 0;
  child.on('message', (m) => {
    if (count > MESSAGE_COUNT_LIMIT) return;
    if (++count > MESSAGE_COUNT_LIMIT) {
      if (child.connected) child.disconnect();
      refuse(`sent more than ${MESSAGE_COUNT_LIMIT} messages`);
      return;
    }
    for (const listener of listeners) listener(m);
  });
  return {
    on: (event, listener) => {
      if (event === 'message') listeners.push(listener);
    },
    get connected() {
      return child.connected;
    },
    send: (m, callback) => child.send(/** @type {import('node:child_process').Serializable} */ (m), callback),
    ended: () => {},
    whenIdle: (callback) => callback(),
  };
}

/** Where this process reads the channel itself: everywhere but on Windows (see `nodeChannel`). */
const OWN_CHANNEL = process.platform !== 'win32';

/** The signal a wrapper's exit code stands for (128 + its number, as bwrap and a shell report one), or null. */
function signalOf(code) {
  if (code === null || code <= 128) return null;
  const name = Object.keys(osConstants.signals).find((s) => osConstants.signals[/** @type {keyof typeof osConstants.signals} */ (s)] === code - 128);
  return /** @type {NodeJS.Signals|undefined} */ (name) ?? null;
}

/**
 * Starts the analysis process, Node with `args` (in `wrap` when given), and answers its requests with `host` until it ends.
 * @param {string[]} args
 * @param {{ stdio: import('node:child_process').IOType[], env: Record<string, string>, host: import('./host.mjs').Host, cwd?: string,
 *   onRefused?: () => void, wrap?: { command: string, args: string[] }|null }} options
 *   `stdio` its standard streams; `cwd` its working directory (this process's when absent);
 *   `onRefused` is called when it breaks the channel's rules, just before it is stopped;
 *   `wrap` the program that starts Node in namespaces of its own (`Wrapper`), with its arguments up to Node's path
 * @returns {{ child: import('node:child_process').ChildProcess, stop: (signal: NodeJS.Signals) => void,
 *   ended: Promise<{ code: number|null, signal: NodeJS.Signals|null, error: Error|null, done: number|null, refused: string|null }> }}
 *   `stop` ends it; `ended` how it ended: its own exit code or signal, through the wrapper too; `done` the code of its completion
 *   message, null when none came; `refused` why it was stopped for what it sent, or null
 */
export function startAnalysis(args, { stdio, env, host, cwd, onRefused = () => {}, wrap = null }) {
  const child = spawn(wrap === null ? process.execPath : wrap.command, wrap === null ? args : [...wrap.args, process.execPath, ...args], {
    stdio: [...stdio, OWN_CHANNEL ? 'pipe' : 'ipc'],
    env: OWN_CHANNEL ? { ...env, NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: 'json' } : env,
    cwd,
    windowsHide: true,
  });
  /** @type {{ code: number|null, signal: NodeJS.Signals|null }|null} how it ended, once it has */
  let exited = null;
  /** @type {(code: number|null, signal: NodeJS.Signals|null, error: Error|null) => void} */
  let end = () => {};
  // A wrapped analysis is stopped by killing the wrapper: the namespace's init dies with it (bwrap --die-with-parent,
  // unshare --kill-child), and every process in the namespace with that. Its init would ignore any other signal.
  // Once it has ended, what is left is the wait for its channel (below), and that ends.
  const stop = (signal) => {
    child.kill(wrap === null ? signal : 'SIGKILL');
    if (exited !== null) end(exited.code, exited.signal, null);
  };
  let done = null;
  /** @type {string|null} */
  let refused = null;
  const refuse = (why) => {
    if (refused !== null) return;
    refused = why;
    onRefused();
    stop('SIGKILL');
  };
  // No socket when the process could not be started at all ('error' says why).
  const socket = /** @type {import('node:stream').Duplex|null|undefined} */ (child.stdio?.[3]);
  const channel = !OWN_CHANNEL ? nodeChannel(child, refuse) : socket ? readChannel(socket, refuse) : null;
  channel?.on('message', (m) => {
    if (isDone(m) && done === null && [0, 1, 2, 3].includes(m.code)) done = m.code;
  });
  if (channel !== null) serve(requestsOf(channel), host);
  const ended = new Promise((resolve) => {
    let settle = null;
    let settled = false;
    end = (code, signal, error) => {
      if (settled) return;
      settled = true;
      if (settle !== null) clearTimeout(settle);
      // Through a wrapper, Node ended by a signal is the wrapper's exit code: the signal it stands for, as Node's own would be.
      const stood = wrap === null ? null : signalOf(code);
      resolve(stood === null ? { code, signal, error, done, refused } : { code: null, signal: stood, error, done, refused });
    };
    child.on('error', (error) => end(null, null, error));
    // 'close', not 'exit': it comes once the socket has delivered all the process sent, 'exit' can come before its last message;
    // and once the channel has read it all, a request it held answered.
    child.on('close', (code, signal) => {
      if (channel === null) end(code, signal, null);
      else channel.whenIdle(() => end(code, signal, null));
    });
    // What it sent before it ended is still read and a request of it still answered: a completion message may follow a
    // request. Once the channel holds nothing more, something that kept it open after the process ended (nothing in there
    // may start a process) keeps this one waiting 5 s at most; until then, `stop` (--timeout) ends the wait.
    child.on('exit', (code, signal) => {
      exited = { code, signal };
      const settleLater = () => {
        if (!settled && settle === null) settle = setTimeout(() => end(code, signal, null), 5000);
      };
      if (channel === null) settleLater();
      else {
        channel.ended();
        channel.whenIdle(settleLater);
      }
    });
  });
  return { child, stop, ended };
}

/** The analysis process as cli/host.mjs serves it: its requests, without the completion message, which is this module's. */
function requestsOf(child) {
  return {
    on: (event, listener) => child.on(event, event !== 'message' ? listener : (m) => {
      if (!isDone(m)) listener(m);
    }),
    get connected() {
      return child.connected;
    },
    send: (...args) => child.send(...args),
  };
}

/**
 * The exit code for how the analysis process ended. Its 3 stands as it is (it has said why);
 * its 0, 1 or 2 only when it reported the same code in its completion message first. That
 * protects against Node's own exit codes and crashes: Node ends a process with 1 on its own (code
 * that does not load, an exception nothing caught), and 1 must only ever mean that a check
 * failed. It does not protect against an analysis process that lies: one taken over can send any
 * completion message and exit with the same code. Its verdict is trusted (SECURITY.md, Limits).
 * When this process stopped it for what it sent over the channel (`ended.refused`), the run ends with 3.
 * @param {{ code: number|null, signal: string|null, refused?: string|null }} ended
 * @param {number|null} done the code of the completion message; null when none came
 * @param {{ write: (s: string) => void }} stderr
 * @returns {number}
 */
export function outcome(ended, done, stderr) {
  if (ended.refused) {
    stderr.write(`\nreslim: stopped the analysis process: it ${ended.refused} to this process. `
      + 'The image or the Dockerfile may be built to attack reslim itself; nothing was checked.\n');
    return 3;
  }
  if (ended.code === 3) return 3;
  if ([0, 1, 2].includes(ended.code) && ended.code === done) return ended.code;
  if ([0, 1, 2].includes(ended.code)) {
    stderr.write(`\nreslim: the analysis process ended (exit ${ended.code}) without reporting that result. Nothing was checked.\n`);
    return 3;
  }
  const oom = ended.signal === 'SIGABRT' || ended.code === 134 || ended.signal === 'SIGKILL' || ended.code === 137;
  stderr.write(`\nreslim: the analysis process ended abnormally (${ended.signal ?? `exit ${ended.code}`})`
    + `${oom ? '; it most likely ran out of memory' : ''}. Nothing was checked.\n`);
  return 3;
}

/** A line end, as JavaScript's `^` reads one (`guardLines` reads lines with it); the runner's are among them. */
const LINE_END = /[\n\r\u2028\u2029]/g;
/** The white space a line starts with, as `guardLines` reads it. */
const LEADING_BLANK = /^[^\S\n\r\u2028\u2029]*/;

/**
 * What the analysis process prints, made safe to pass on as it arrives: no line of it can be read
 * as a GitHub Actions workflow command. The runner reads a line that starts, after white space,
 * with `::` as one, and `##[` anywhere in a line as an old-style one; `guardLines` takes that
 * meaning away from whole lines, and this applies it to text cut anywhere. It holds back only what
 * could still become part of one (a `:` after the white space a line starts with, a `#` or `##` at
 * the end, at most the start of one of `commands`), however long the line, and passes the rest on
 * at once: a progress line shows when it is printed. NEXT LINE (U+0085), which the runner trims as
 * white space and `guardLines` does not, is written as `\x85`, as `visible` writes it; what is not
 * UTF-8 comes out as U+FFFD. What reslim prints itself passes unchanged: it is UTF-8 and guarded.
 * A line that starts in its first column with one of `commands` (`::name ` or `::name::`) passes as
 * it is but for `##[`: `--format github` prints its annotations so (`error`, `warning`, `notice`,
 * which change nothing in the job); no other command can be formed.
 * @param {{ commands?: string[] }} [options]
 * @returns {{ push: (bytes: Uint8Array) => string, end: () => string }}  each returns the text to pass on
 */
export function lineGuard({ commands = [] } = {}) {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  const starts = commands.flatMap((name) => [`::${name} `, `::${name}::`]);
  const longest = Math.max(0, ...starts.map((p) => p.length));
  let held = '';
  // What of the line being printed has been passed on: anything (`started`), more than white space
  // (`begun`); and whether it starts with one of `commands` (`open`).
  let started = false;
  let begun = false;
  let open = false;
  const pass = (text) => {
    if (text === '') return '';
    if (!started && starts.some((p) => text.startsWith(p))) open = true;
    // Text that goes on a line already begun cannot start it: the `x` stands for what came before.
    const safe = open ? text.replaceAll('##[', '## [') : begun ? guardLines(`x${text}`).slice(1) : guardLines(text);
    started = true;
    begun ||= /\S/.test(text);
    return safe;
  };
  // How much of the end of a line not yet ended to hold back.
  const holdOf = (tail) => {
    if (!started && tail.length < longest && starts.some((p) => p.startsWith(tail))) return tail.length;
    if (!begun) {
      const blank = LEADING_BLANK.exec(tail)?.[0].length ?? 0;
      if (blank === tail.length) return 0;
      if (blank === tail.length - 1 && tail.endsWith(':')) return 1;
    }
    return tail.endsWith('##') ? 2 : tail.endsWith('#') ? 1 : 0;
  };
  const step = (text, last) => {
    const s = held + text.replaceAll('\u0085', '\\x85');
    let out = '';
    let from = 0;
    LINE_END.lastIndex = 0;
    for (let m = LINE_END.exec(s); m !== null; m = LINE_END.exec(s)) {
      out += pass(s.slice(from, m.index + 1));
      started = begun = open = false;
      from = m.index + 1;
    }
    const tail = s.slice(from);
    const keep = last ? 0 : holdOf(tail);
    held = tail.slice(tail.length - keep);
    return out + pass(tail.slice(0, tail.length - keep));
  };
  return {
    push: (bytes) => step(decoder.decode(bytes, { stream: true }), false),
    end: () => step(decoder.decode(), true),
  };
}

/**
 * Passes what the analysis process prints on `from` to `to`, through `lineGuard` (with `commands`);
 * resolves once `from` has ended. While `outlet`, the stream `to` writes into, holds more than its
 * buffer's worth (a reader slower than the analysis prints), `from` waits: the analysis process then
 * waits on its full pipe, and this process holds no more of what it prints however much it prints.
 * @param {import('node:stream').Readable} from
 * @param {{ write: (s: string) => unknown }} to
 * @param {import('node:stream').Writable} [outlet]
 * @param {string[]} [commands]
 * @returns {Promise<void>}
 */
export function relay(from, to, outlet, commands = []) {
  const guard = lineGuard({ commands });
  const pass = (text) => {
    if (text !== '') to.write(text);
  };
  let waiting = false;
  return new Promise((resolve) => {
    from.on('data', (chunk) => {
      pass(guard.push(chunk));
      if (waiting || !outlet || outlet.destroyed || !outlet.writableNeedDrain) return;
      waiting = true;
      from.pause();
      const go = () => {
        outlet.off('drain', go);
        outlet.off('close', go);
        outlet.off('error', go);
        waiting = false;
        from.resume();
      };
      outlet.on('drain', go);
      outlet.on('close', go);
      outlet.on('error', go);
    });
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      pass(guard.end());
      resolve();
    };
    from.on('end', end);
    from.on('close', end);
    from.on('error', end);
  });
}

/**
 * @typedef {Object} DiskLimits
 * @property {number} free     the analysis is stopped when the file system under its work directory has fewer bytes free than this
 *   (and the work directory holds more than `slack`: a disk that was full already is not its doing). Half the room cli/acquire.mjs
 *   stops spooling at: an honest run that spools looks every 64 MiB it writes and stops itself first (exit 2, "does not fit").
 * @property {number} floor    the bytes the work directory may hold besides `ratio` times the archive and the archive spooled there
 * @property {number} ratio    see `floor`: together what cli/acquire.mjs lets a gzip'd archive unpack to
 * @property {number} slack    room for what the file system counts besides the files' bytes (directories, a part block)
 * @property {number} entries  the most files and directories the work directory may hold; an honest run makes two at most
 * @property {number} every    how often the disk is looked at, in ms: less often than a fast disk fills `free`
 */
/** @type {Readonly<DiskLimits>} */
export const DISK_LIMITS = Object.freeze({
  free: SPOOL_FREE_MARGIN / 2, floor: GUNZIP_FLOOR, ratio: GUNZIP_RATIO, slack: 64 * MiB, entries: 1000, every: 250,
});

/**
 * What the work directory holds: the size of each file and directory in it (in full for a file
 * made sparse), and how many there are, counted up to one past `most`.
 * @returns {Promise<{ bytes: number, entries: number }>}
 */
export async function workUsage(dir, most) {
  let bytes = 0;
  let entries = 0;
  const dirs = [dir];
  while (dirs.length > 0) {
    const at = /** @type {string} */ (dirs.pop());
    const listing = await opendir(at).catch(() => null);
    if (listing === null) continue;
    for await (const entry of listing) {
      if (++entries > most) return { bytes, entries };
      const path = join(at, entry.name);
      const info = await lstat(path).catch(() => null);
      if (info === null) continue;
      bytes += info.size;
      if (info.isDirectory()) dirs.push(path);
    }
  }
  return { bytes, entries };
}

const mib = (bytes) => Math.ceil(bytes / MiB);

/**
 * Watches the work directory while the analysis process runs, every `limits.every` ms, and calls
 * `stop` once, with why, when it holds more than `limits.entries` files, or more bytes than
 * `room()` (what the run's input lets it write), or when the file system it is on is left with
 * less than `limits.free` bytes free.
 * @param {{ base: string, workdir: string, room: () => number, limits: DiskLimits }} where
 *   `base` a directory on the same file system, which the analysis process cannot remove
 * @param {(why: string) => void} stop
 * @returns {() => void} ends the watch
 */
export function watchDisk({ base, workdir, room, limits }, stop) {
  let over = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  const look = async () => {
    const { bytes, entries } = await workUsage(workdir, limits.entries);
    if (entries > limits.entries) return `it made more than ${limits.entries} files in its work directory. `
      + 'The image or the Dockerfile may be built to fill the disk.';
    const most = room();
    if (bytes > most) return `it wrote ${mib(bytes)} MiB to its work directory, more than the ${mib(most)} MiB this input can need. `
      + 'The image or the Dockerfile may be built to fill the disk.';
    if (bytes <= limits.slack) return null;
    const fs = await statfs(base);
    const free = fs.bavail * fs.bsize;
    if (free < limits.free) return `the disk under ${base} has ${mib(free)} MiB free, less than ${mib(limits.free)} MiB, `
      + `with ${mib(bytes)} MiB in its work directory. Set TMPDIR to a directory with more room.`;
    return null;
  };
  const next = () => {
    if (over) return;
    timer = setTimeout(() => {
      look().then((why) => {
        if (why === null || over) next();
        else {
          over = true;
          stop(why);
        }
      }, next);
    }, limits.every);
    timer.unref?.();
  };
  next();
  return () => {
    over = true;
    if (timer !== null) clearTimeout(timer);
  };
}

/**
 * @param {string[]} argv
 * @param {{ stdout?: { write: (s: string) => void, isTTY?: boolean }, stderr?: { write: (s: string) => void, isTTY?: boolean },
 *   stdin?: import('node:child_process').IOType, disk?: Partial<DiskLimits>, wrapper?: Wrapper, links?: Links }} [io]
 *   `stdout`, `stderr` where this process prints, its own notes and what the analysis prints (which ends in process.stdout and
 *   process.stderr: while they hold more than their buffer's worth, the analysis waits); `stdin` the analysis process's (an
 *   archive on stdin is read there); `disk` in place of DISK_LIMITS; `wrapper` in place of what `isolation` finds; `links` in
 *   place of what `linkSafety` finds
 * @returns {Promise<number>} the exit code
 */
export async function supervise(argv, { stdout = process.stdout, stderr = process.stderr, stdin = 'inherit', disk = {}, wrapper, links } = {}) {
  const io = { stdout, stderr };
  const started = await startup(argv, io);
  if (started.code !== undefined) return started.code;
  // Before the probes and the sweep, which work in TMPDIR: a TMPDIR they cannot use safely is the user's to fix.
  const unsafe = await tmpdirProblem();
  if (unsafe !== null) {
    stderr.write(safeLog(`reslim: ${unsafe}\n`));
    return 2;
  }

  const seconds = timeoutOf(argv);
  const limits = { ...DISK_LIMITS, ...disk };
  const begun = Date.now();
  // What earlier runs killed outright left behind, removed while this one starts.
  const swept = sweep();
  /** @type {ReturnType<typeof startAnalysis>|null} */
  let analysis = null;
  let timer = null;
  let unwatch = null;
  let timedOut = false;
  /** @type {string|null} why the disk watch stopped the analysis */
  let filled = null;
  let signalled = null;
  // A signal and --timeout stop the run from here on: the copying of the inputs and the probes as well as the analysis.
  const halt = new AbortController();
  /** @type {Promise<never>} rejects once the run is stopped */
  const halted = new Promise((_, reject) => {
    halt.signal.addEventListener('abort', () => reject(halt.signal.reason), { once: true });
  });
  halted.catch(() => {});
  /** @type {<T>(promise: Promise<T>) => Promise<T>} `promise`, or a rejection once the run is stopped */
  const until = (promise) => Promise.race([promise, halted]);
  const end = (signal) => {
    stopEngines();
    stopProbes();
    halt.abort();
    analysis?.stop(signal);
  };
  // The analysis is sent SIGINT or SIGTERM as this process was; for SIGHUP and SIGQUIT, SIGTERM (SIGQUIT's default
  // would dump its core, and either is about this process's terminal, not the analysis's work).
  const forward = (signal) => {
    signalled = signal;
    end(signal === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
  };
  /** @type {[NodeJS.Signals, () => void][]} */
  const onSignal = stoppingSignals().map((signal) => [signal, () => forward(signal)]);
  for (const [signal, listener] of onSignal) process.on(signal, listener);
  // On SIGUSR1 Node opens its inspector, through which anybody who can reach it runs code in this process; with a listener
  // it does not. Where the analysis process can signal this one (no PID namespace), the lockdown is all that stops it.
  const onUsr1 = () => {};
  if (process.platform !== 'win32') process.on('SIGUSR1', onUsr1);
  if (seconds > 0) {
    // Copying the inputs and probing the system count: the run ends within --timeout of its start.
    timer = setTimeout(() => {
      if (filled !== null) return;
      timedOut = true;
      end('SIGKILL');
    }, seconds * 1000);
  }
  /** The exit code of a run stopped by --timeout or a signal. */
  /** The files of this run the host has changed: a run stopped after that says so. @type {string[]} */
  const changed = [];
  const stopped = () => {
    if (changed.length > 0) stderr.write(`\nreslim: stopped after the ${changed.join(' and the ')} had been written; the report may be missing.\n`);
    if (!timedOut) return SIGNAL_EXIT[signalled ?? 'SIGTERM'] ?? 143;
    stderr.write(`\nreslim: stopped after ${seconds} s without a result (--timeout); raise --timeout for a large image, or 0 for no limit. `
      + 'Nothing was checked. (A hostile image or Dockerfile built to stall the analysis would also end here.)\n');
    return 3;
  };
  /** @type {Awaited<ReturnType<typeof makeSandbox>>|null} */
  let sandbox = null;
  try {
    const wrapping = wrapper === undefined ? isolation() : Promise.resolve(wrapper);
    const linking = links === undefined ? linkSafety() : Promise.resolve(links);
    try {
      sandbox = await makeSandbox(tmpdir(), { until: seconds > 0 ? begun + seconds * 1000 : null });
    } catch (e) {
      if (halt.signal.aborted) return stopped();
      // Where this process may put its files is the environment's to give (TMPDIR), as the inputs are the command line's.
      stderr.write(safeLog(`reslim: cannot create a temporary directory in ${tmpdir()} (${e?.code ?? e?.message}); `
        + 'set TMPDIR to a writable directory.\n'));
      return 2;
    }
    if (halt.signal.aborted) return stopped();
    // `plan` is this process's: the paths it writes. The analysis gets `staged`, and the options that confine it to that.
    let plan;
    let staged;
    let confined;
    let isolated;
    let wrap;
    try {
      // Nothing is copied, let alone analysed, under a permission model that lets the analysis make a link past it.
      const { made, why } = await until(linking);
      if (made === true) {
        stderr.write(`reslim: this Node (v${process.versions.node}) lets a confined process create links past its permissions; `
          + 'use Node 22.22, 24.13, 25.3 or newer.\n');
        return 2;
      }
      if (made !== false) {
        stderr.write(safeLog(`reslim: could not check that this Node confines the analysis process: ${why}. Nothing was checked.\n`));
        return 3;
      }
      try {
        plan = await until(makePlan(started.options, { workdir: sandbox.workdir }));
        staged = await stage(plan, sandbox.box, { signal: halt.signal });
        confined = confinement(staged);
      } catch (e) {
        if (halt.signal.aborted) throw e;
        if (!(e instanceof SandboxError)) return failure(e, io);
        stderr.write(safeLog(`\nreslim: ${e.message}\n`));
        return 3;
      }
      ({ isolation: isolated, wrap } = await until(wrapping));
    } catch (e) {
      if (halt.signal.aborted) return stopped();
      throw e;
    }
    // What the run may write to its work directory (cli/acquire.mjs resolveImage): the archive when it is spooled there, and what
    // a gzip'd archive unpacks to. An image file is staged beside the work directory, one saved through the engine is spooled in
    // it, its size known once saved; an archive on stdin is not read by this process, and only the free space bounds it.
    /** @type {number|null} */
    let archive = staged.image.kind === 'file' ? await stat(staged.image.path).then((s) => s.size, () => 0) : null;
    let spooled = 0;
    const room = () => (archive === null ? Infinity : spooled + limits.floor + limits.ratio * archive + limits.slack);
    const host = localHost(plan);
    const watched = {
      ...host,
      async write(kind, text) {
        await host.write(kind, text);
        if (kind === 'fix') changed.push('fixed Dockerfile');
        else if (kind === 'dockerignore') changed.push('.dockerignore');
      },
      async saveImage() {
        const path = await host.saveImage();
        archive = spooled = await stat(path).then((s) => s.size, () => 0);
        return path;
      },
    };
    /** @type {Record<string, string>} */
    const env = { RESLIM_PLAN: JSON.stringify({ ...staged, isolation: isolated }) };
    for (const key of ENV_KEPT) if (process.env[key] !== undefined) env[key] = process.env[key];
    // The analysis process prints to pipes; it is told which of this process's streams are terminals (colour, progress).
    const terminals = [stdout.isTTY ? 'stdout' : '', stderr.isTTY ? 'stderr' : ''].filter(Boolean);
    if (terminals.length > 0) env.RESLIM_TTY = terminals.join(',');
    // Stopped while the run was being set up: nothing is started.
    if (halt.signal.aborted) return stopped();
    // What the analysis is confined to, and its wrapper binds, is the directory made for it, not another put at its path.
    if (!await sandboxIntact(sandbox.base)) {
      stderr.write(safeLog(`\nreslim: the run's temporary directory ${sandbox.base} was replaced while the run was set up. Nothing was checked.\n`));
      return 3;
    }
    if (halt.signal.aborted) return stopped();
    analysis = startAnalysis([...confined, join(staged.tool, 'cli', 'child.mjs')], {
      // Standard input only when the archive comes from it: a terminal or a socket there is not the analysis's to use.
      stdio: [staged.image.kind === 'stdin' ? stdin : 'ignore', 'pipe', 'pipe'], env, cwd: sandbox.workdir, host: watched, onRefused: stopEngines,
      wrap: wrap?.(sandbox.base, sandbox.workdir) ?? null,
    });
    const { child, stop } = analysis;
    // `--format github` is workflow commands: the annotations, on stdout.
    if (child.stdout) relay(child.stdout, stdout, process.stdout, started.options.format === 'github' ? ['error', 'warning', 'notice'] : []);
    if (child.stderr) relay(child.stderr, stderr, process.stderr);
    unwatch = watchDisk({ base: sandbox.base, workdir: sandbox.workdir, room, limits }, (why) => {
      if (timedOut) return;
      filled = why;
      stopEngines();
      stop('SIGKILL');
    });
    const result = await analysis.ended;
    if (timedOut) return stopped();
    if (filled !== null) {
      stderr.write(safeLog(`\nreslim: stopped the analysis process: ${filled} Nothing was checked.\n`));
      return 3;
    }
    // A signal that came once the analysis had reported its result changes nothing of it.
    if (signalled !== null && !(Number.isInteger(result.done) && result.code === result.done)) return stopped();
    if (result.error) {
      stderr.write(`\nreslim: could not start the analysis process: ${result.error.message}\n`);
      return 3;
    }
    return outcome(result, result.done, stderr);
  } finally {
    if (timer !== null) clearTimeout(timer);
    unwatch?.();
    // Removed before the signal handlers go: a second Ctrl-C while it is removed does not leave it half there.
    if (sandbox !== null) await removeSandbox(sandbox.base);
    // A probe stopped by `end` still removes its own directory; nothing sweeps one it leaves half removed.
    if (halt.signal.aborted) await probesOver();
    // A run that was stopped does not wait for the directories of others.
    // Nor does one that is done for long: what is left, the next run's sweep takes.
    if (!halt.signal.aborted) await within(swept, SWEEP_WAIT_MS);
    for (const [signal, listener] of onSignal) process.removeListener(signal, listener);
    process.removeListener('SIGUSR1', onUsr1);
  }
}
