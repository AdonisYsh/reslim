// node.js — `node tests/node.js [--filter TEXT]`; exit code 1 on failure, a timed-out test or an
// unhandled rejection / uncaught exception (charged to the running test, else fails the run).

import v8 from 'node:v8';
import vm from 'node:vm';
import { reportUnhandled } from './runner.js';

// A gc hook for the memory test, without needing --expose-gc on the command line.
if (typeof globalThis.gc !== 'function') {
  v8.setFlagsFromString('--expose-gc');
  globalThis.__testGc = vm.runInNewContext('gc');
}

// Unhandled rejections and uncaught exceptions are charged to the running test;
// with no test running they are reported here and fail the run at the end.
let strayErrors = 0;
function onUnhandled(kind) {
  return (error) => {
    if (reportUnhandled(error)) return;
    strayErrors++;
    console.log(`FAIL ${kind} outside any test: ${error?.stack ?? error}`);
    process.exitCode = 1;
  };
}
process.on('unhandledRejection', onUnhandled('unhandled rejection'));
process.on('uncaughtException', onUnhandled('uncaught exception'));

const args = process.argv.slice(2);
const at = args.indexOf('--filter');
const needle = at >= 0 ? args[at + 1] : null;

const { default: runAll } = await import('./all.js');
const started = Date.now();
const summary = await runAll({
  filter: needle ? (name) => name.includes(needle) : undefined,
  onResult(r) {
    const mark = r.status === 'pass' ? 'ok  ' : r.status === 'skip' ? 'skip' : 'FAIL';
    const extra = r.status === 'skip' ? ` (${r.reason})` : '';
    console.log(`${mark} ${r.name}${extra} [${r.ms} ms]`);
    if (r.status === 'fail') console.log(`     ${r.error.replace(/\n/g, '\n     ')}`);
  },
});
console.log(`\n${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped `
  + `${strayErrors > 0 ? `(and ${strayErrors} error${strayErrors === 1 ? '' : 's'} outside any test) ` : ''}`
  + `in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exitCode = summary.failed > 0 || summary.passed === 0 || strayErrors > 0 ? 1 : 0;
