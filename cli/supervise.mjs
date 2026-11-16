// supervise.mjs — runs the command (cli/child.mjs) in a second process and
// stands guard over it.
//
// The image and the Dockerfile are somebody else's data, often a pull
// request's. Whatever they manage to do to the analysis (a loop that does not
// end, memory that runs out, a crash) happens in the child; this process
// keeps three promises to the CI job around it:
//   - it ends within `--timeout` seconds (default 900; 0 = no limit),
//   - its exit code is 0, 1, 2 or 3, and 1 only ever means "a check failed",
//   - the temporary directory with the spooled archive is removed.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TIMEOUT_SECONDS, parseTimeout } from './main.mjs';

const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url));

/** The `--timeout` value on the command line, in seconds; the default when absent or malformed (the child reports that). */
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
 * @param {string[]} argv
 * @param {{ stderr?: { write: (s: string) => void }, stdio?: import('node:child_process').StdioOptions }} [io]
 * @returns {Promise<number>} the exit code
 */
export async function supervise(argv, { stderr = process.stderr, stdio = 'inherit' } = {}) {
  const seconds = timeoutOf(argv);
  const workdir = await mkdtemp(join(tmpdir(), 'reslim-'));
  let child;
  let timer = null;
  let timedOut = false;
  let signalled = null;
  const forward = (signal) => {
    signalled = signal;
    child?.kill(signal);
  };
  const onInt = () => forward('SIGINT');
  const onTerm = () => forward('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  try {
    const result = await new Promise((resolve) => {
      child = spawn(process.execPath, [CHILD, ...argv], {
        stdio,
        env: { ...process.env, RESLIM_WORKDIR: workdir },
        windowsHide: true,
      });
      if (seconds > 0) {
        timer = setTimeout(() => {
          timedOut = true;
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
