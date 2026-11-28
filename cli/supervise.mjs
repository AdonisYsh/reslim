// supervise.mjs — runs the analysis (cli/child.mjs) in a second process and
// stands guard over it.
//
// The image and the Dockerfile are somebody else's data, often a pull
// request's. This process parses neither (it copies them, unread, for the
// analysis). It reads the command line, decides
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
//     fs.symlink needs permission for everything, and fs.cp only copies the
//     links it can read;
//   - an environment without the job's variables (tokens, cloud credentials);
//   - a channel to ask this process for the two things it cannot do itself:
//     a container engine command on a checked image reference, and writing
//     the output files the command line named (cli/host.mjs). This process
//     reads that channel itself (`readChannel`), one message at a time and
//     each only up to a fixed size, so that what the analysis sends cannot
//     make it run out of memory either.
//
// Whatever the data manages to do to the analysis (a loop that does not end,
// memory that runs out, a crash) happens in there; this process keeps three
// promises to the CI job around it:
//   - it ends within `--timeout` seconds (default 900; 0 = no limit),
//   - its exit code is 0, 1, 2 or 3, and 1 only ever means "a check failed",
//   - the temporary directory with the spooled archive is removed.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { stopEngines } from './acquire.mjs';
import { WRITE_LIMITS, localHost, serve } from './host.mjs';
import { failure, startup } from './main.mjs';
import { DEFAULT_TIMEOUT_SECONDS, parseTimeout } from './options.mjs';
import { SandboxError, grants, makePlan, stage } from './plan.mjs';
import { safeLog } from './safe-text.mjs';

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
 * A new temporary directory for one run, spelled as it really is: `work` in it is the work
 * directory, and `stage` puts the rest there. Its second name is 128 random bits, so that
 * nobody can lay out the same path, links included, anywhere else.
 * @returns {Promise<{ base: string, box: string, workdir: string }>}   `base` is what to remove
 */
export async function makeSandbox(parent = tmpdir()) {
  const made = await mkdtemp(join(parent, 'reslim-'));
  try {
    const base = await realpath(made);
    const box = join(base, randomBytes(16).toString('hex'));
    await mkdir(join(box, 'work'), { recursive: true });
    return { base, box, workdir: join(box, 'work') };
  } catch (e) {
    await rm(made, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

/** The Node options that confine the analysis process to `plan`, a plan from `stage`. */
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
 * Every message but the completion message gets exactly one answer (cli/host.mjs `serve`).
 * @param {import('node:stream').Duplex} socket
 * @param {(why: string) => void} refuse
 * @returns {{ on: (event: string, listener: (m: any) => void) => void, readonly connected: boolean, send: (m: unknown, callback?: (e: Error|null) => void) => boolean }}
 */
export function readChannel(socket, refuse) {
  /** @type {((m: any) => void)[]} */
  const listeners = [];
  let open = true;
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
    if (!open) return;
    // Paused, the socket reads no more than its buffer's worth ahead.
    if (waiting) socket.pause();
    else socket.resume();
  };
  socket.on('data', (chunk) => {
    rest = chunk;
    pump();
  });
  const close = () => {
    open = false;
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
      return open && socket.writable;
    },
    send: (m, callback) => {
      if (!open) return false;
      socket.write(`${JSON.stringify(m)}\n`, (e) => {
        waiting = false;
        callback?.(e ?? null);
        pump();
      });
      return true;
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
  };
}

/** Where this process reads the channel itself: everywhere but on Windows (see `nodeChannel`). */
const OWN_CHANNEL = process.platform !== 'win32';

/**
 * Starts the analysis process, Node with `args`, and answers its requests with `host` until it ends.
 * @param {string[]} args
 * @param {{ stdio: import('node:child_process').IOType[], env: Record<string, string>, host: import('./host.mjs').Host, onRefused?: () => void }} options
 *   `stdio` its standard streams; `onRefused` is called when it breaks the channel's rules, just before it is stopped
 * @returns {{ child: import('node:child_process').ChildProcess, ended: Promise<{ code: number|null, signal: NodeJS.Signals|null, error: Error|null, done: number|null, refused: string|null }> }}
 *   `done` the code of its completion message, null when none came; `refused` why it was stopped for what it sent, or null
 */
export function startAnalysis(args, { stdio, env, host, onRefused = () => {} }) {
  const child = spawn(process.execPath, args, {
    stdio: [...stdio, OWN_CHANNEL ? 'pipe' : 'ipc'],
    env: OWN_CHANNEL ? { ...env, NODE_CHANNEL_FD: '3', NODE_CHANNEL_SERIALIZATION_MODE: 'json' } : env,
    windowsHide: true,
  });
  let done = null;
  /** @type {string|null} */
  let refused = null;
  const refuse = (why) => {
    if (refused !== null) return;
    refused = why;
    onRefused();
    child.kill('SIGKILL');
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
    const end = (code, signal, error) => {
      if (settle !== null) clearTimeout(settle);
      resolve({ code, signal, error, done, refused });
    };
    child.on('error', (error) => end(null, null, error));
    // 'close', not 'exit': it comes once the channel has delivered all the process sent, 'exit' can come before its last message.
    child.on('close', (code, signal) => end(code, signal, null));
    // Something that kept the channel open after the process ended (nothing in there may start a process) does not keep this one waiting.
    child.on('exit', (code, signal) => {
      settle = setTimeout(() => end(code, signal, null), 5000);
    });
  });
  return { child, ended };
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
 * its 0, 1 or 2 only when it reported the same code in its completion message first. Node ends a
 * process with 1 on its own (code that does not load, an exception nothing caught), and 1 must
 * only ever mean that a check failed.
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
  const begun = Date.now();
  let sandbox;
  try {
    sandbox = await makeSandbox();
  } catch (e) {
    stderr.write(safeLog(`reslim: cannot create a temporary directory in ${tmpdir()} (${e?.code ?? e?.message}); `
      + 'set TMPDIR to a writable directory.\n'));
    return 3;
  }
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
    // `plan` is this process's: the paths it writes. The analysis gets `staged`, and the options that confine it to that.
    let plan;
    let staged;
    let confined;
    try {
      plan = await makePlan(started.options, { workdir: sandbox.workdir });
      staged = await stage(plan, sandbox.box);
      confined = confinement(staged);
    } catch (e) {
      if (!(e instanceof SandboxError)) return failure(e, io);
      stderr.write(safeLog(`\nreslim: ${e.message}\n`));
      return 3;
    }
    if (signalled !== null) return signalled === 'SIGINT' ? 130 : 143;
    const streams = /** @type {import('node:child_process').IOType[]} */ (Array.isArray(stdio) ? stdio.slice(0, 3) : [stdio, stdio, stdio]);
    /** @type {Record<string, string>} */
    const env = { RESLIM_PLAN: JSON.stringify(staged) };
    for (const key of ENV_KEPT) if (process.env[key] !== undefined) env[key] = process.env[key];
    const analysis = startAnalysis([...confined, join(staged.tool, 'cli', 'child.mjs')], { stdio: streams, env, host: localHost(plan), onRefused: stopEngines });
    child = analysis.child;
    if (seconds > 0) {
      // Copying the inputs counted: the run ends within --timeout of its start.
      timer = setTimeout(() => {
        timedOut = true;
        stopEngines();
        child.kill('SIGKILL');
      }, Math.max(0, seconds * 1000 - (Date.now() - begun)));
    }
    const result = await analysis.ended;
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
    return outcome(result, result.done, stderr);
  } finally {
    if (timer !== null) clearTimeout(timer);
    process.removeListener('SIGINT', onInt);
    process.removeListener('SIGTERM', onTerm);
    await rm(sandbox.base, { recursive: true, force: true }).catch(() => {});
  }
}
