// child.mjs — the process that does the work; started by cli/supervise.mjs.
// Anything that escapes main() ends here as exit code 3, never as Node's own 1,
// which would read as "a check failed".

import { main } from './main.mjs';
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

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, fatal);
