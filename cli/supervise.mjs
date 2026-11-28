// supervise.mjs — runs the analysis (cli/child.mjs) in a second process and
// stands guard over it.
//
// The image and the Dockerfile are somebody else's data, often a pull
// request's. This process reads neither. It reads the command line, decides
// from it what the run may touch (cli/plan.mjs), and starts the analysis with
// exactly that:
//   - Node's permission model: read access to the inputs named on the command
//     line and to this tool's own code, write access to one temporary
//     directory, and no permission to start a program, load native code or
//     start a worker;
//   - an environment without the job's variables (tokens, cloud credentials);
//   - a channel to ask this process for the two things it cannot do itself:
//     a container engine command on a checked image reference, and writing
//     the output files the command line named (cli/host.mjs).
//
// Whatever the data manages to do to the analysis (a loop that does not end,
// memory that runs out, a crash) happens in there; this process keeps three
// promises to the CI job around it:
//   - it ends within `--timeout` seconds (default 900; 0 = no limit),
//   - its exit code is 0, 1, 2 or 3, and 1 only ever means "a check failed",
//   - the temporary directory with the spooled archive is removed.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stopEngines } from './acquire.mjs';
import { localHost, serve } from './host.mjs';
import { failure, startup } from './main.mjs';
import { DEFAULT_TIMEOUT_SECONDS, parseTimeout } from './options.mjs';
import { grants, makePlan } from './plan.mjs';
import { safeLog } from './safe-text.mjs';

const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url));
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

/** The Node options that confine the analysis process to `plan`. */
export function confinement(plan) {
  const { read, write } = grants(plan);
  // `--permission` since Node 22.13; before that the same model under its first name.
  const flag = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
  return [flag, ...read.map((p) => `--allow-fs-read=${p}`), ...write.map((p) => `--allow-fs-write=${p}`), '--disable-warning=ExperimentalWarning',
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

/** The message the analysis process sends when run() has returned: `{ op: 'done', code }`. */
const isDone = (m) => m?.op === 'done';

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
 * its 0, 1 or 2 only when it reported the same code in its completion message first. Node ends a
 * process with 1 on its own (code that does not load, an exception nothing caught), and 1 must
 * only ever mean that a check failed.
 * @param {{ code: number|null, signal: string|null }} ended
 * @param {number|null} done the code of the completion message; null when none came
 * @param {{ write: (s: string) => void }} stderr
 * @returns {number}
 */
export function outcome(ended, done, stderr) {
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

/**
 * @param {string[]} argv
 * @param {{ stdout?: { write: (s: string) => void }, stderr?: { write: (s: string) => void }, stdio?: import('node:child_process').StdioOptions }} [io]
 * @returns {Promise<number>} the exit code
 */
export async function supervise(argv, { stdout = process.stdout, stderr = process.stderr, stdio = 'inherit' } = {}) {
  const io = { stdout, stderr };
  const started = await startup(argv, io);
  if (started.code !== undefined) return started.code;

  const seconds = timeoutOf(argv);
  let workdir;
  try {
    workdir = await mkdtemp(join(tmpdir(), 'reslim-'));
  } catch (e) {
    stderr.write(safeLog(`reslim: cannot create a temporary directory in ${tmpdir()} (${e?.code ?? e?.message}); `
      + 'set TMPDIR to a writable directory.\n'));
    return 3;
  }
  let child;
  let timer = null;
  let settle = null;
  let done = null;
  let timedOut = false;
  let signalled = null;
  const forward = (signal) => {
    signalled = signal;
    stopEngines();
    child?.kill(signal);
  };
  const onInt = () => forward('SIGINT');
  const onTerm = () => forward('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    let plan;
    try {
      plan = await makePlan(started.options, { workdir });
    } catch (e) {
      return failure(e, io);
    }
    const result = await new Promise((resolve) => {
      const streams = Array.isArray(stdio) ? stdio.slice(0, 3) : [stdio, stdio, stdio];
      const env = { RESLIM_PLAN: JSON.stringify(plan) };
      for (const key of ENV_KEPT) if (process.env[key] !== undefined) env[key] = process.env[key];
      child = spawn(process.execPath, [...confinement(plan), CHILD], { stdio: [...streams, 'ipc'], env, windowsHide: true });
      child.on('message', (m) => {
        if (isDone(m) && done === null && [0, 1, 2, 3].includes(m.code)) done = m.code;
      });
      serve(requestsOf(child), localHost(plan));
      if (seconds > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          stopEngines();
          child.kill('SIGKILL');
        }, seconds * 1000);
      }
      child.on('error', (error) => resolve({ code: null, signal: null, error }));
      // 'close', not 'exit': it comes once the channel has delivered all the process sent, 'exit' can come before its last message.
      child.on('close', (code, signal) => resolve({ code, signal, error: null }));
      // Something that kept the channel open after the process ended (nothing in there may start a process) does not keep this one waiting.
      child.on('exit', (code, signal) => {
        settle = setTimeout(() => resolve({ code, signal, error: null }), 5000);
      });
    });
    if (timedOut) {
      stderr.write(`\nreslim: stopped after ${seconds} s without a result (--timeout). `
        + 'The image or the Dockerfile may be built to stall the analysis; nothing was checked.\n');
      return 3;
    }
    if (signalled !== null) return signalled === 'SIGINT' ? 130 : 143;
    if (result.error) {
      stderr.write(`\nreslim: could not start the analysis process: ${result.error.message}\n`);
      return 3;
    }
    return outcome(result, done, stderr);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (settle !== null) clearTimeout(settle);
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
