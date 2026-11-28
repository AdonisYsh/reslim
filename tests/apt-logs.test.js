import zlib from 'node:zlib';
import { test, assert } from './runner.js';
import { gunzipAptLogs, MAX_GZIP_LOGS } from '../engine/apt-logs.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const HISTORY = 'var/log/apt/history.log.1.gz';

const gz = (text) => new Uint8Array(zlib.gzipSync(typeof text === 'string' ? enc.encode(text) : text));
const log = (path, bytes, extra = {}) => ({ path, layer: 0, bytes, truncated: false, ...extra });
// The codes live in WarningCode; the helpers below classify by details so the other tests do not depend on them.
const kind = (w) => (w.details.cause !== undefined ? 'failed' : w.details.paths ? 'budget' : 'too-large');
const kinds = (r) => r.warnings.map(kind);

const EVENT = 'Start-Date: 2026-01-01  00:00:00\nCommandline: apt-get install -y curl\nInstall: curl:amd64 (7.88)\nEnd-Date: 2026-01-01  00:00:05\n\n';

test('apt-logs: a gzipped history log is inflated; other entries and the input are untouched', async () => {
  const plain = log('var/log/apt/history.log', enc.encode(EVENT));
  const other = log('var/lib/dpkg/status', gz('Package: x\n'));
  const zipped = log(HISTORY, gz(EVENT));
  const input = [plain, zipped, other];
  const before = zipped.bytes.length;
  const r = await gunzipAptLogs(input);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.captured.length, 3);
  assert.equal(r.captured[0], plain);
  assert.equal(r.captured[2], other, 'a gzip file that is not an apt history log is left alone');
  assert.equal(dec.decode(r.captured[1].bytes), EVENT);
  assert.equal(r.captured[1].path, HISTORY);
  assert.equal(input[1], zipped);
  assert.equal(zipped.bytes.length, before, 'the input entry is not modified');
  assert.deepEqual(await gunzipAptLogs([]), { captured: [], warnings: [] });
});

test('apt-logs: truncated-flagged and non-gzip-magic logs pass through as they are', async () => {
  const cut = log(HISTORY, gz(EVENT).slice(0, 10), { truncated: true });
  const notGz = log(HISTORY, enc.encode('plain text'));
  const r = await gunzipAptLogs([cut, notGz]);
  assert.equal(r.captured[0], cut);
  assert.equal(r.captured[1], notGz);
  assert.deepEqual(r.warnings, []);
});

test('apt-logs: a log that inflates past the per-log cap is left compressed with APT_LOG_GZIP_TOO_LARGE', async () => {
  const bomb = gz(new Uint8Array(8 * 1024 * 1024));          // 8 MiB of zeros, a few KiB gzipped
  const small = gz(EVENT);
  const entry = log(HISTORY, bomb);
  const r = await gunzipAptLogs([entry, log('var/log/apt/history.log.2.gz', small)], { maxBytes: 1024 * 1024 });
  assert.equal(r.captured[0], entry, 'not cut to a prefix');
  assert.equal(r.captured[0].bytes, bomb);
  assert.equal(dec.decode(r.captured[1].bytes), EVENT, 'the next log is still inflated');
  assert.deepEqual(kinds(r), ['too-large']);
  assert.deepEqual([r.warnings[0].details.path, r.warnings[0].details.limit], [HISTORY, 1024 * 1024]);

  const exact = gz(new Uint8Array(1000));
  const ok = await gunzipAptLogs([log(HISTORY, exact)], { maxBytes: 1000 });
  assert.equal(ok.captured[0].bytes.length, 1000, 'exactly maxBytes is allowed');
  const over = await gunzipAptLogs([log(HISTORY, exact)], { maxBytes: 999 });
  assert.deepEqual(kinds(over), ['too-large']);
});

test('apt-logs: logs that together pass the 4 x maxBytes total are left compressed in one APT_LOG_GZIP_BUDGET_EXCEEDED', async () => {
  const maxBytes = 1000;
  const entries = Array.from({ length: 7 }, (_, i) => log(`var/log/apt/history.log.${i + 1}.gz`, gz(new Uint8Array(900).fill(65 + i))));
  const r = await gunzipAptLogs(entries, { maxBytes });
  const inflated = r.captured.map((c, i) => c.bytes !== entries[i].bytes);
  assert.deepEqual(inflated.slice(0, 4), [true, true, true, true]);
  assert.ok(inflated.slice(4).some((x) => !x), 'later logs hit the total');
  assert.ok(!inflated.slice(5).includes(true), 'once the budget is gone no later log is inflated');
  assert.deepEqual(kinds(r), ['budget']);
  const w = r.warnings[0];
  assert.equal(w.details.limit, 4 * maxBytes);
  assert.equal(w.details.maxLogs, MAX_GZIP_LOGS);
  assert.deepEqual(w.details.paths, entries.filter((_, i) => !inflated[i]).map((e) => e.path));
  assert.equal(w.details.count, w.details.paths.length);
});

test('apt-logs: more than MAX_GZIP_LOGS gzip logs stop at the attempt limit', async () => {
  const one = gz('x\n');
  const entries = Array.from({ length: MAX_GZIP_LOGS + 3 }, (_, i) => log(`var/log/apt/history.log.${i}.gz`, one));
  const r = await gunzipAptLogs(entries);
  assert.equal(r.captured.filter((c, i) => c.bytes !== entries[i].bytes).length, MAX_GZIP_LOGS);
  assert.deepEqual(kinds(r), ['budget']);
  assert.equal(r.warnings[0].details.count, 3);
});

test('apt-logs: a multi-member gzip is left compressed with APT_LOG_GZIP_FAILED on every Node version', async () => {
  // Node 22 inflates every member, Node 24 and Firefox reject the second one;
  // the module makes them agree (see the header of apt-logs.js).
  const two = new Uint8Array([...gz('first\n'), ...gz('second\n')]);
  const entry = log(HISTORY, two);
  const r = await gunzipAptLogs([entry]);
  assert.deepEqual(kinds(r), ['failed']);
  assert.equal(r.captured[0], entry);
  assert.equal(r.warnings[0].details.path, HISTORY);
  assert.ok(r.warnings[0].details.cause.length > 0);
});

test('apt-logs: corrupt, cut and padded gzip are left compressed with APT_LOG_GZIP_FAILED, never thrown', async () => {
  const good = gz(EVENT);
  const corrupt = good.slice(); corrupt[2] = 0x55;                     // unknown method
  const flipped = good.slice(); flipped[flipped.length - 8] ^= 0xff;    // CRC mismatch
  const cut = good.slice(0, good.length - 12);
  const padded = new Uint8Array([...good, 0, 0, 0, 0]);
  const magicOnly = new Uint8Array([0x1f, 0x8b]);
  const entries = [corrupt, flipped, cut, padded, magicOnly].map((b, i) => log(`var/log/apt/history.log.${i}.gz`, b));
  const r = await gunzipAptLogs([...entries, log('var/log/apt/history.log.9.gz', good)]);
  assert.deepEqual(kinds(r), Array(5).fill('failed'));
  entries.forEach((e, i) => assert.equal(r.captured[i], e));
  assert.deepEqual(r.warnings.map((w) => w.details.path), entries.map((e) => e.path));
  assert.ok(r.warnings.every((w) => typeof w.details.cause === 'string' && w.details.cause.length > 0));
  assert.equal(dec.decode(r.captured[5].bytes), EVENT, 'a good log after the bad ones is inflated');
});

test('apt-logs: bad arguments throw and an aborted signal rejects', async () => {
  await assert.rejects(gunzipAptLogs([], { maxBytes: -1 }), { name: 'TypeError' });
  await assert.rejects(gunzipAptLogs([], { maxBytes: 1.5 }), { name: 'TypeError' });
  await assert.rejects(gunzipAptLogs({}), { name: 'TypeError' });
  const ctl = new AbortController();
  ctl.abort(new Error('stop'));
  await assert.rejects(gunzipAptLogs([log(HISTORY, gz(EVENT))], { signal: ctl.signal }), (e) => e.message === 'stop');
});

test('apt-logs: warnings carry the codes the header documents', async () => {
  const r = await gunzipAptLogs([log(HISTORY, gz(EVENT).slice(0, 8))]);
  assert.equal(r.warnings[0].code, 'APT_LOG_GZIP_FAILED');
  assert.equal(r.warnings[0].module, 'apt-logs');
  const big = await gunzipAptLogs([log(HISTORY, gz(new Uint8Array(5000)))], { maxBytes: 100 });
  assert.equal(big.warnings[0].code, 'APT_LOG_GZIP_TOO_LARGE');
  const many = await gunzipAptLogs([1, 2, 3, 4, 5].map((i) => log(`var/log/apt/history.log.${i}.gz`, gz(new Uint8Array(100)))), { maxBytes: 100 });
  assert.equal(many.warnings.at(-1).code, 'APT_LOG_GZIP_BUDGET_EXCEEDED');
});
