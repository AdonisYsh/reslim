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
  const workdir = await mkdtemp(join(tmpdir(), 'reslim-'));
  let child;
  let timer = null;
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
      serve(child, localHost(plan));
      if (seconds > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          stopEngines();
          child.kill('SIGKILL');
        }, seconds * 1000);
      }
      child.on('error', (error) => resolve({ code: null, signal: null, error }));
      child.on('exit', (code, signal) => resolve({ code, signal, error: null }));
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
    if ([0, 1, 2, 3].includes(result.code)) return result.code;
    const oom = result.signal === 'SIGABRT' || result.code === 134 || result.signal === 'SIGKILL' || result.code === 137;
    stderr.write(`\nreslim: the analysis process ended abnormally (${result.signal ?? `exit ${result.code}`})`
      + `${oom ? '; it most likely ran out of memory' : ''}. Nothing was checked.\n`);
    return 3;
  } finally {
    if (timer !== null) clearTimeout(timer);
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
    await rm(workdir, { recursive: true, force: true }).catch(() => {});
  }
}
