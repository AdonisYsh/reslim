// child.mjs — the process that does the work; started by cli/supervise.mjs
// with the run's plan and with permission for nothing beyond it.
// Anything that escapes run() ends here as exit code 3, never as Node's own 1,
// which would read as "a check failed". The handlers are in place before any
// of this tool's code is loaded, so code that cannot be read or does not load
// ends as 3 as well; and the exit code counts only after the message that says
// run() returned it ({ op: 'done', code }, read by cli/supervise.mjs).
// Next, still before the input or any more of this tool's code is loaded,
// `lockdown` takes away what Node's permission model leaves this process: the
// network, and signals to other processes.

import module from 'node:module';
import net from 'node:net';

/** @type {((text: string) => string)|null} */
let safeLog = null;
let finished = false;

/** Which of the supervisor's streams are terminals (`RESLIM_TTY`: `stdout`, `stderr`, comma-separated); this process prints to pipes. */
const terminals = (process.env.RESLIM_TTY ?? '').split(',');

/**
 * This process's stdout or stderr. A reader that stops early (`| head`) closes the pipe.
 * The rest of the output goes nowhere, and the run still ends with its own code: a check
 * that failed is 1 whether or not anybody read the report or the notes on stderr.
 * @param {NodeJS.WriteStream} stream
 * @param {'stdout'|'stderr'} name
 */
function guarded(stream, name) {
  let closed = false;
  stream.on('error', (e) => {
    if (e.code === 'EPIPE') closed = true;
    else fatal(e);
  });
  return {
    get isTTY() {
      return terminals.includes(name) || stream.isTTY === true;
    },
    write(text) {
      if (!closed) stream.write(text);
      return true;
    },
  };
}
const stdout = guarded(process.stdout, 'stdout');
const stderr = guarded(process.stderr, 'stderr');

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
// Ctrl-\ sends SIGQUIT to the terminal's whole process group, this process too: by its default it would dump its
// memory, the image's files among it, to wherever the system keeps core files. It ends as 131 (128 + 3), like the
// supervisor, which stops the run on the same signal.
if (process.platform !== 'win32') process.on('SIGQUIT', () => process.exit(131));

/** Node's own modules the analysis loads (cli/ and engine/, from here on); no other can be loaded once `lockdown` has run. */
const BUILTINS = new Set(['crypto', 'fs', 'fs/promises', 'path', 'stream', 'stream/promises', 'url', 'zlib']);
/**
 * Two more that cli/acquire.mjs imports for what the supervisor does with it (start the container
 * engine, make a temporary directory). An import of either gets a shell, a module of the same names
 * whose every one throws; nothing gets the module itself.
 */
const SHELLS = ['child_process', 'os'];

const denied = (what) => Object.assign(new Error(`reslim: the analysis process may not use ${what}`), { code: 'ERR_ACCESS_DENIED' });

/**
 * Takes away, for the rest of this process's life, what Node's permission model does not
 * (cli/supervise.mjs): every connection, server and name lookup, TCP, UDP or Unix socket, and
 * every signal to another process. Each way there is replaced where it lives, by a function that
 * throws, and made non-writable and non-configurable: code that runs later can neither put it
 * back nor reach the original, which nothing else holds. The objects themselves stay unfrozen:
 * Node's own code assigns to the sockets and the process object, and a frozen prototype would
 * make those assignments fail.
 *   - Node's modules: only BUILTINS load, by import, require or process.getBuiltinModule, and
 *     the SHELLS in their place (module.registerHooks, whose resolve hook comes before Node's
 *     own; module.registerHooks itself then refuses, as a hook added later would come first).
 *     The CommonJS loader goes through the same hooks, and node:module is refused with the rest.
 *   - Sockets: this process's stdout, stderr and stdin are net.Sockets (a tty stream is one
 *     too), and from any of them come the Socket class and its handle's, libuv's pipe; given the
 *     handle class alone, code can connect to any Unix socket by its path, the container
 *     engine's among them. Socket#connect, Server#listen and the handles' connect, bind and
 *     listen (a pipe's and a TCP socket's: Node makes the handle before it checks a socket's
 *     options, so one of each is made here and dropped unused) are taken. Their `open`, which
 *     takes a descriptor this process already has, stays: stdin is opened when first read.
 *   - fetch, WebSocket and EventSource are gone, and undici's dispatcher, through which they and
 *     anything else of undici connect, is one that refuses (undici makes its own only when there
 *     is none).
 *   - process.kill and process._kill, which signal any process of this user, the supervisor
 *     included, and process._debugProcess, which signals one to open its inspector; os.setPriority
 *     is in a shell. process.binding and process._linkedBinding refuse as well.
 * @returns {boolean} whether all of it is in place: false on a Node without module.registerHooks
 *   (before 22.15) or process.getBuiltinModule (before 22.3), where an import of a module refused
 *   here would still load it
 */
function lockdown() {
  const fix = (object, key, value) => Object.defineProperty(object, key, { value, writable: false, enumerable: false, configurable: false });
  const refuse = (what) => function refused() {
    throw denied(what);
  };
  const network = refuse('the network');

  /** @type {Set<Function|undefined>} */
  const handles = new Set([process.stdout, process.stderr].map((s) => /** @type {any} */ (s)._handle?.constructor));
  for (const options of [{ path: 1 }, { port: -1 }]) {
    const socket = new net.Socket();
    try {
      socket.connect(/** @type {any} */ (options));
    } catch {
      // Expected: the options are refused once the handle is made.
    }
    handles.add(/** @type {any} */ (socket)._handle?.constructor);
    socket.destroy();
  }
  const kinds = new Set();
  for (const handle of handles) {
    if (typeof handle !== 'function') continue;
    kinds.add(handle.name);
    for (const key of ['connect', 'connect6', 'bind', 'bind6', 'listen']) {
      if (Object.hasOwn(handle.prototype, key)) fix(handle.prototype, key, network);
    }
  }
  fix(net.Socket.prototype, 'connect', network);
  fix(net.Server.prototype, 'listen', network);

  fix(globalThis, Symbol.for('undici.globalDispatcher.1'), Object.freeze({ dispatch: network, close: network, destroy: network }));
  for (const name of ['fetch', 'WebSocket', 'EventSource', 'WebSocketStream']) fix(globalThis, name, undefined);

  const builtin = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule : null;
  /** @type {Map<string, { url: string, object: object }>} */
  const shells = new Map();
  for (const name of builtin === null ? [] : SHELLS) {
    const names = Object.keys(builtin(name)).filter((key) => key !== 'default' && /^[A-Za-z_$][\w$]*$/.test(key));
    const source = 'const refuse = (what) => function refused() { throw Object.assign(new Error(`reslim: the analysis process may not use ${what}`), { code: \'ERR_ACCESS_DENIED\' }); };\n'
      + names.map((key) => `export const ${key} = refuse(${JSON.stringify(`${name}.${key}`)});\n`).join('')
      + `export default Object.freeze({ ${names.join(', ')} });\n`;
    shells.set(name, {
      url: `data:text/javascript,${encodeURIComponent(source)}`,
      object: Object.freeze(Object.fromEntries(names.map((key) => [key, refuse(`${name}.${key}`)]))),
    });
  }
  if (builtin !== null) {
    fix(process, 'getBuiltinModule', function getBuiltinModule(id) {
      const name = typeof id === 'string' ? id.replace(/^node:/, '') : '';
      if (BUILTINS.has(name)) return builtin(id);
      const shell = shells.get(name);
      if (shell !== undefined) return shell.object;
      throw denied(`node:${name}`);
    });
  }
  const hooked = typeof module.registerHooks === 'function' && builtin !== null;
  if (hooked) {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (!resolved.url.startsWith('node:')) return resolved;
        const name = resolved.url.slice('node:'.length);
        if (BUILTINS.has(name)) return resolved;
        const shell = shells.get(name);
        if (shell !== undefined && !context.conditions?.includes('require')) return { url: shell.url, format: 'module', shortCircuit: true };
        throw denied(resolved.url);
      },
      load(url, context, nextLoad) {
        if (url.startsWith('node:') && !BUILTINS.has(url.slice('node:'.length))) throw denied(url);
        return nextLoad(url, context);
      },
    });
  }
  fix(module, 'registerHooks', refuse('module hooks'));
  fix(module, 'register', refuse('module hooks'));
  module.syncBuiltinESMExports();

  for (const key of ['kill', '_kill', '_debugProcess']) fix(process, key, refuse('signals to other processes'));
  for (const key of ['binding', '_linkedBinding', 'dlopen']) fix(process, key, refuse(`process.${key}`));
  return hooked && kinds.has('Pipe') && kinds.has('TCP');
}
const locked = lockdown();

let plan;
try {
  plan = JSON.parse(process.env.RESLIM_PLAN ?? '');
  if (typeof process.send !== 'function') throw new Error('no channel');
  // For the report: how the supervisor isolated this process, and whether the lockdown is in place.
  plan.isolation = { ...plan.isolation, lockdown: locked };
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
