// runner.js — test registry, assertions and a sequential runner. Zero dependencies.
//
//   test(name, async (t) => { ... t.skip('reason') ... }, { timeoutMs })
//   run({ filter, onResult, timeoutMs, tests }) → { results, passed, failed, skipped, stray }
//
// Every test body is raced against a timeout (DEFAULT_TIMEOUT_MS unless the
// test passes { timeoutMs }; Infinity disables it). A rejection or uncaught
// exception that nobody handled is charged to the test running at that moment
// via reportUnhandled(); one that arrives with no test running is recorded in
// summary.stray. The Node entry point (node.js) forwards process-level events
// to reportUnhandled(); run() also listens for 'unhandledrejection' and 'error'
// when a browser-style global scope is present. This file stays free of Node-only APIs.

export const DEFAULT_TIMEOUT_MS = 30_000;

const tests = [];
/** Stack of tests currently executing (nested runs push on top). */
const active = [];
/** Unhandled errors that arrived while no test was running. */
const strays = [];
let runDepth = 0;

class SkipSignal {
  constructor(reason) {
    this.reason = reason;
  }
}

/** @param {{ timeoutMs?: number }} [options] timeoutMs: per-test limit in ms (default 30 s, Infinity = none) */
export function test(name, fn, options = {}) {
  const { timeoutMs } = options;
  if (timeoutMs !== undefined && !(timeoutMs > 0)) {
    throw new TypeError(`test "${name}": timeoutMs must be a positive number, got ${timeoutMs}`);
  }
  tests.push({ name, fn, timeoutMs });
}

/**
 * Charge an unhandled rejection / uncaught exception to the running test.
 * Returns true when a test took it (it fails with this error), false when no
 * test was running (recorded as a stray; the caller should fail the run).
 */
export function reportUnhandled(error) {
  const current = active[active.length - 1];
  if (current) {
    current.reject(error);
    return true;
  }
  strays.push(error);
  return false;
}

export class AssertionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AssertionError';
  }
}

export const assert = {
  ok(value, message = 'expected a truthy value') {
    if (!value) throw new AssertionError(message);
  },
  equal(actual, expected, message) {
    if (!Object.is(actual, expected)) {
      throw new AssertionError(`${message ? `${message}: ` : ''}expected ${show(expected)}, got ${show(actual)}`);
    }
  },
  notEqual(actual, expected, message) {
    if (Object.is(actual, expected)) {
      throw new AssertionError(`${message ? `${message}: ` : ''}did not expect ${show(actual)}`);
    }
  },
  deepEqual(actual, expected, message) {
    const diff = difference(actual, expected, '$');
    if (diff) throw new AssertionError(`${message ? `${message}: ` : ''}${diff}`);
  },
  match(actual, pattern, message) {
    if (typeof actual !== 'string' || !pattern.test(actual)) {
      throw new AssertionError(`${message ? `${message}: ` : ''}${show(actual)} does not match ${pattern}`);
    }
  },
  doesNotMatch(actual, pattern, message) {
    if (typeof actual !== 'string' || pattern.test(actual)) {
      throw new AssertionError(`${message ? `${message}: ` : ''}${show(actual)} matches ${pattern}`);
    }
  },
  fail(message = 'failed') {
    throw new AssertionError(message);
  },
  /** expected: { code, message: RegExp } (any subset) or a predicate. Returns the error. */
  async rejects(promiseOrFn, expected = {}, message) {
    let error = null;
    try {
      await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
    } catch (e) {
      error = e;
    }
    if (!error) throw new AssertionError(`${message ? `${message}: ` : ''}expected a rejection`);
    checkError(error, expected, message);
    return error;
  },
  throws(fn, expected = {}, message) {
    let error = null;
    try {
      fn();
    } catch (e) {
      error = e;
    }
    if (!error) throw new AssertionError(`${message ? `${message}: ` : ''}expected an exception`);
    checkError(error, expected, message);
    return error;
  },
};

function checkError(error, expected, message) {
  const prefix = message ? `${message}: ` : '';
  if (typeof expected === 'function') {
    if (!expected(error)) throw new AssertionError(`${prefix}unexpected error ${error?.code ?? ''} ${error?.message}`);
    return;
  }
  if (expected.code !== undefined && error?.code !== expected.code) {
    throw new AssertionError(`${prefix}expected error code ${expected.code}, got ${error?.code} (${error?.message})`);
  }
  if (expected.message && !expected.message.test(String(error?.message))) {
    throw new AssertionError(`${prefix}error message ${show(error?.message)} does not match ${expected.message}`);
  }
}

function show(v) {
  if (v instanceof Uint8Array) return `Uint8Array(${v.length})`;
  if (typeof v === 'string') return JSON.stringify(v.length > 200 ? `${v.slice(0, 200)}…` : v);
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s.length > 300 ? `${s.slice(0, 300)}…` : s;
  } catch {
    return String(v);
  }
}

/** First difference as a sentence, or null when deeply equal. */
function difference(a, b, path) {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return `${path}: expected ${show(b)}, got ${show(a)}`;
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.constructor !== b.constructor) {
      return `${path}: expected ${show(b)}, got ${show(a)}`;
    }
    if (a.length !== b.length) return `${path}: expected length ${b.length}, got ${a.length}`;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return `${path}[${i}]: expected ${b[i]}, got ${a[i]}`;
    }
    return null;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: expected ${show(b)}, got ${show(a)}`;
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map)) return `${path}: expected ${show(b)}, got ${show(a)}`;
    if (a.size !== b.size) return `${path}: expected Map of ${b.size}, got ${a.size}`;
    for (const [k, v] of b) {
      if (!a.has(k)) return `${path}: missing key ${show(k)}`;
      const d = difference(a.get(k), v, `${path}.get(${show(k)})`);
      if (d) return d;
    }
    return null;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${path}: expected length ${b.length}, got ${a.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = difference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  for (const k of kb) if (!Object.prototype.hasOwnProperty.call(a, k)) return `${path}.${k}: missing`;
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k)) return `${path}.${k}: unexpected`;
  for (const k of kb) {
    const d = difference(a[k], b[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

function errorResult(name, e) {
  return { name, status: 'fail', error: e?.stack ?? String(e), message: e?.message ?? String(e) };
}

/** Runs one test body; settles with its outcome, a timeout, or an unhandled error charged to it. */
function execute(t, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const entry = { reject: null };
    const finish = (settle) => (value) => {
      if (timer !== null) clearTimeout(timer);
      const at = active.lastIndexOf(entry);
      if (at >= 0) active.splice(at, 1);
      settle(value);
    };
    const ok = finish(resolve);
    const bad = finish(reject);
    entry.reject = bad;
    active.push(entry);
    if (Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => bad(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    }
    const ctx = {
      skip(reason = '') {
        throw new SkipSignal(reason);
      },
    };
    let body;
    try {
      body = Promise.resolve(t.fn(ctx));
    } catch (e) {
      body = Promise.reject(e);
    }
    // Attaching handlers here also means a late rejection after a timeout is not "unhandled".
    // Whichever of body, timer or reportUnhandled settles first wins; later calls are no-ops.
    body.then(ok, bad);
  });
}

/**
 * @param {{ filter?: (name: string) => boolean, onResult?: (r: object) => void,
 *           timeoutMs?: number, tests?: Array<{ name: string, fn: Function, timeoutMs?: number }> }} [opts]
 *   opts.tests replaces the global registry (used to run a sub-suite); opts.timeoutMs is the default limit.
 */
export async function run(opts = {}) {
  const results = [];
  const list = opts.tests ?? tests;
  const strayFrom = strays.length;
  const detach = runDepth === 0 ? listenInBrowser() : null;
  runDepth++;
  try {
    for (const t of list) {
      if (opts.filter && !opts.filter(t.name)) continue;
      const started = Date.now();
      let r;
      try {
        await execute(t, t.timeoutMs ?? opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
        r = { name: t.name, status: 'pass' };
      } catch (e) {
        r = e instanceof SkipSignal ? { name: t.name, status: 'skip', reason: e.reason } : errorResult(t.name, e);
      }
      r.ms = Date.now() - started;
      results.push(r);
      opts.onResult?.(r);
    }
  } finally {
    runDepth--;
    detach?.();
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  return {
    results, passed: count('pass'), failed: count('fail'), skipped: count('skip'),
    stray: strays.slice(strayFrom),
  };
}

/** Where the global scope has addEventListener, route unhandled rejections and uncaught errors to reportUnhandled(). Node does this in node.js. */
function listenInBrowser() {
  if (typeof globalThis.addEventListener !== 'function') return null;
  const onRejection = (ev) => { reportUnhandled(ev.reason ?? new Error('unhandled rejection')); };
  const onError = (ev) => { reportUnhandled(ev.error ?? new Error(ev.message ?? 'uncaught error')); };
  globalThis.addEventListener('unhandledrejection', onRejection);
  globalThis.addEventListener('error', onError);
  return () => {
    globalThis.removeEventListener('unhandledrejection', onRejection);
    globalThis.removeEventListener('error', onError);
  };
}
