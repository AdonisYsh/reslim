// child.mjs — the process that does the work; started by cli/supervise.mjs
// with the run's plan and with permission for nothing beyond it.
// Anything that escapes run() ends here as exit code 3, never as Node's own 1,
// which would read as "a check failed".

import { remoteHost } from './host.mjs';
import { run } from './main.mjs';
import { safeLog } from './safe-text.mjs';

function fatal(error) {
  try {
    process.stderr.write(safeLog(`\nreslim: internal error\n${error?.stack ?? error}\n`));
  } finally {
    process.exit(3);
  }
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  fatal(e);
});

let plan;
try {
  plan = JSON.parse(process.env.RESLIM_PLAN ?? '');
  if (typeof process.send !== 'function') throw new Error('no channel');
} catch {
  process.stderr.write('reslim: cli/child.mjs is started by the reslim command, not by hand\n');
  process.exit(3);
}

run(plan, { stdout: process.stdout, stderr: process.stderr }, remoteHost()).then((code) => {
  // Set, not exit(): what was written to a pipe is still on its way.
  process.exitCode = code;
  process.channel?.unref();
}, fatal);
