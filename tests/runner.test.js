import { test, assert, run } from './runner.js';
import { isNode } from './env.js';
import { EngineError, ErrorCode } from '../engine/errors.js';

test('harness: a trivial test passes', () => {
  assert.equal(1 + 1, 2);
});

test('harness: environment is detected', () => {
  assert.equal(isNode, typeof process !== 'undefined');
  assert.equal(typeof DecompressionStream, 'function');
});

test('harness: assert.deepEqual compares typed arrays, maps and nested objects', () => {
  assert.deepEqual({ a: [1, new Uint8Array([2])], m: new Map([['k', { x: 1 }]]) },
    { a: [1, new Uint8Array([2])], m: new Map([['k', { x: 1 }]]) });
  assert.throws(() => assert.deepEqual({ a: 1 }, { a: 2 }), { message: /\$\.a: expected 2, got 1/ });
  assert.throws(() => assert.deepEqual({ a: 1, b: 1 }, { a: 1 }), { message: /\$\.b: unexpected/ });
});

test('harness: EngineError carries code and details', () => {
  const e = new EngineError(ErrorCode.NOT_A_TAR, 'nope', { offset: 3 });
  assert.ok(e instanceof Error);
  assert.equal(e.code, 'NOT_A_TAR');
  assert.deepEqual(e.details, { offset: 3 });
});

// Sub-suites: run({ tests }) runs a private list, so these never touch the real registry.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const by = (summary) => Object.fromEntries(summary.results.map((r) => [r.name, r]));

test('runner: a test that never settles fails with "timed out" and the run continues', async () => {
  const s = await run({
    tests: [
      { name: 'hang', fn: () => new Promise(() => {}), timeoutMs: 50 },
      { name: 'after', fn: () => {} },
    ],
  });
  const r = by(s);
  assert.equal(r.hang.status, 'fail');
  assert.match(r.hang.message, /timed out after 50 ms/);
  assert.equal(r.after.status, 'pass');
  assert.deepEqual([s.passed, s.failed, s.skipped], [1, 1, 0]);
});

test('runner: timeoutMs is set per test through test(name, fn, { timeoutMs }) and run({ timeoutMs }) is the default', async () => {
  assert.throws(() => test('bad', () => {}, { timeoutMs: 0 }), { message: /timeoutMs must be a positive number/ });
  const slow = () => sleep(80);
  const s = await run({
    timeoutMs: 20,
    tests: [
      { name: 'default limit', fn: slow },
      { name: 'own limit', fn: slow, timeoutMs: 1000 },
      { name: 'no limit', fn: slow, timeoutMs: Infinity },
    ],
  });
  const r = by(s);
  assert.equal(r['default limit'].status, 'fail');
  assert.equal(r['own limit'].status, 'pass');
  assert.equal(r['no limit'].status, 'pass');
});

test('runner: a throwing test (sync or async) fails and the next test still runs', async () => {
  const s = await run({
    tests: [
      { name: 'sync throw', fn: () => { throw new Error('sync boom'); } },
      { name: 'async throw', fn: async () => { await sleep(1); throw new Error('async boom'); } },
      { name: 'next', fn: () => {} },
    ],
  });
  const r = by(s);
  assert.match(r['sync throw'].message, /sync boom/);
  assert.match(r['async throw'].message, /async boom/);
  assert.equal(r['sync throw'].status, 'fail');
  assert.equal(r.next.status, 'pass');
});

test('runner: skip and filter still work in a sub-suite', async () => {
  const seen = [];
  const s = await run({
    filter: (name) => name !== 'filtered out',
    onResult: (r) => seen.push(r.name),
    tests: [
      { name: 'skipped', fn: (t) => t.skip('not today') },
      { name: 'filtered out', fn: () => assert.fail('must not run') },
      { name: 'kept', fn: () => {} },
    ],
  });
  assert.deepEqual(seen, ['skipped', 'kept']);
  assert.equal(by(s).skipped.status, 'skip');
  assert.equal(by(s).skipped.reason, 'not today');
  assert.deepEqual([s.passed, s.failed, s.skipped], [1, 0, 1]);
});

test('runner: a floating rejection is charged to the running test and the run continues', async () => {
  const s = await run({
    tests: [
      { name: 'floats', fn: async () => { Promise.reject(new Error('floating boom')); await sleep(40); } },
      { name: 'next', fn: () => {} },
    ],
  });
  const r = by(s);
  assert.equal(r.floats.status, 'fail');
  assert.match(r.floats.message, /floating boom/);
  assert.equal(r.next.status, 'pass');
  assert.equal(s.stray.length, 0);
});

test('runner: a body that rejects after its timeout is not charged to a later test', async () => {
  const s = await run({
    tests: [
      { name: 'late', timeoutMs: 20, fn: () => new Promise((_, reject) => setTimeout(() => reject(new Error('late boom')), 40)) },
      { name: 'bystander', fn: () => sleep(80) },
    ],
  });
  const r = by(s);
  assert.match(r.late.message, /timed out/);
  assert.equal(r.bystander.status, 'pass');
});
