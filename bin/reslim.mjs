#!/usr/bin/env node
// The command. The work runs in a child process under a time limit; see cli/supervise.mjs.
// Its exit code is 0, 1, 2 or 3, and 1 only ever means "a check failed": whatever
// goes wrong in this process ends as 3, never as Node's own 1.

// A SIGINT, SIGTERM, SIGHUP or SIGQUIT from this line on ends the run with 130, 143, 129 or 131 (128 + the signal, as a
// shell reports it), never by the signal itself: the 80 ms or so that loading cli/supervise.mjs below takes is a window in
// which Node's default would kill the process. Nothing exists to clean up yet. Once supervise() has installed its own handlers
// (they stop the analysis, remove its temporary directory and end with the same codes) these step aside: they stay installed,
// so that there is no moment with neither, and do nothing while another listener is there. Once supervise() has returned, the
// run is over and a signal no longer changes its result: the result's own code is the exit code. (Before this line runs,
// Node's startup of some 20 ms has the default disposition, which ends the process by the signal; nothing can change that.)
// (Windows has no SIGQUIT.)
/** The run's exit code once supervise() has returned. @type {number|null} */
let finished = null;
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
  if (signal === 'SIGQUIT' && process.platform === 'win32') continue;
  process.on(signal, () => {
    if (process.listenerCount(signal) > 1) return;
    process.exit(finished ?? code);
  });
}

// 22.22, 24.13 and 25.3, January 2026's security releases (CVE-2025-55130): an older permission model lets the analysis
// make a symbolic link to a directory it may read, and climb out of its grants through it (Node 23 never had the fix).
// cli/supervise.mjs's probeLinks is what holds; this says so first. They have module.registerHooks for the analysis
// process's lockdown, and zstd.
const [major, minor] = process.versions.node.split('.').map(Number);
const FIXED = new Map([[22, 22], [24, 13], [25, 3]]);
if (!(major >= 26 || minor >= (FIXED.get(major) ?? Infinity))) {
  process.stderr.write(`reslim: Node 22.22, 24.13, 25.3 or newer is required (this is ${process.versions.node}).\n`);
  process.exit(2);
}

/** @type {((text: string) => string)|null} */
let safeLog = null;
/** @type {(() => void)|null} removes the run's temporary directories at once (cli/supervise.mjs), once it is loaded */
let removeSandboxes = null;

function internal(error) {
  try {
    // Before safe-text.mjs is loaded there is nothing to print the error's text with: its code or name only.
    const name = [error?.code, error?.name].find((s) => typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(s));
    stderr.write(safeLog !== null ? safeLog(`\nreslim: internal error: ${error?.message ?? error}\n`)
      : `\nreslim: internal error${name === undefined ? '' : ` (${name})`}\n`);
  } finally {
    // process.exit runs no finally of the run's: what it put in TMPDIR is removed here, or the next run sweeps it.
    try {
      removeSandboxes?.();
    } finally {
      process.exit(3);
    }
  }
}

/**
 * This process's stdout or stderr. A reader that stops early (`| head`) or a log that is gone
 * closes the pipe: the rest of the output goes nowhere, and the run still ends with its own code.
 * @param {NodeJS.WriteStream} stream
 */
function guarded(stream) {
  let closed = false;
  stream.on('error', (e) => {
    if (e.code === 'EPIPE') closed = true;
    else internal(e);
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
process.on('uncaughtException', internal);
process.on('unhandledRejection', internal);

/** Resolves once what was written to `stream` before is out (or the stream is closed: it goes nowhere then). */
const flushed = (stream) => new Promise((resolve) => {
  if (stream.destroyed || stream.writableEnded) resolve(undefined);
  else stream.write('', () => resolve(undefined));
});

let code = 3;
try {
  const [{ removeSandboxesSync, supervise }, safeText] = await Promise.all([import('../cli/supervise.mjs'), import('../cli/safe-text.mjs')]);
  safeLog = safeText.safeLog;
  removeSandboxes = removeSandboxesSync;
  code = await supervise(process.argv.slice(2), { stdout, stderr });
  finished = code;
} catch (error) {
  stderr.write((safeLog ?? String)(`reslim: internal error\n${error?.stack ?? error}\n`));
  code = 3;
}
// Ended with process.exit, not by letting the event loop run out: after that, Node closes its signal handles while it tears
// itself down, the default disposition is back, and a SIGTERM in those milliseconds ends the process by the signal, with no
// exit code at all. process.exit leaves the handlers above in place to the end. What was written is out first: exit does not
// wait for a pipe still being written (macOS writes to pipes asynchronously).
await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
process.exit(code);
