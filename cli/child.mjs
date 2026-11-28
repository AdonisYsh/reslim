// child.mjs — the process that does the work; started by cli/supervise.mjs
// with the run's plan and with permission for nothing beyond it.
// Anything that escapes run() ends here as exit code 3, never as Node's own 1,
// which would read as "a check failed". The handlers are in place before any
// of this tool's code is loaded, so code that cannot be read or does not load
// ends as 3 as well; and the exit code counts only after the message that says
// run() returned it ({ op: 'done', code }, read by cli/supervise.mjs).

/** @type {((text: string) => string)|null} */
let safeLog = null;
let finished = false;

/**
 * This process's stdout or stderr. A reader that stops early (`| head`) closes the pipe.
 * The rest of the output goes nowhere, and the run still ends with its own code: a check
 * that failed is 1 whether or not anybody read the report or the notes on stderr.
 * @param {NodeJS.WriteStream} stream
 */
function guarded(stream) {
  let closed = false;
  stream.on('error', (e) => {
    if (e.code === 'EPIPE') closed = true;
    else fatal(e);
  });
  return {
    get isTTY() {
      return stream.isTTY;
    },
    write(text) {
      if (!closed) stream.write(text);
      return true;
    },
  };
}
const stdout = guarded(process.stdout);
const stderr = guarded(process.stderr);

function fatal(error) {
  try {
    // Before safe-text.mjs is loaded there is nothing to print the error's text with: its code or name only.
    const name = [error?.code, error?.name].find((s) => typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(s));
    stderr.write(safeLog !== null ? safeLog(`\nreslim: internal error\n${error?.stack ?? error}\n`)
      : `\nreslim: internal error${name === undefined ? '' : ` (${name})`}\n`);
  } finally {
    process.exit(3);
  }
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', fatal);

let plan;
try {
  plan = JSON.parse(process.env.RESLIM_PLAN ?? '');
  if (typeof process.send !== 'function') throw new Error('no channel');
} catch {
  stderr.write('reslim: cli/child.mjs is started by the reslim command, not by hand\n');
  process.exit(3);
}

// The supervisor gone (killed, say): nobody is left to read the result or to stop this process.
// It may have gone while this module was still loading, before the event had a listener.
function orphaned() {
  if (finished) return;
  stderr.write('\nreslim: the supervising process is gone; the analysis stops.\n');
  process.exit(3);
}
process.on('disconnect', orphaned);
if (!process.connected) orphaned();

async function start() {
  ({ safeLog } = await import('./safe-text.mjs'));
  const [{ remoteHost }, { run }] = await Promise.all([import('./host.mjs'), import('./main.mjs')]);
  return run(plan, { stdout, stderr }, remoteHost());
}

start().then((code) => {
  finished = true;
  // Set, not exit(): what was written to a pipe is still on its way.
  process.exitCode = code;
  // The channel is held until the message is out, then left to close with the process.
  process.channel?.ref();
  process.send({ op: 'done', code }, () => process.channel?.unref());
}, fatal);
