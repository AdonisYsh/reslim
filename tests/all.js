// all.js — imports every *.test.js; the default export runs them.
// The tests run under Node (tests/node.js); new test files are added here by hand.

import './runner.test.js';
import './tar-reader.test.js';
import './elf-probe.test.js';
import './dpkg-status.test.js';
import './image-reader.test.js';
import './fixture-index.test.js';
import './crypto.test.js';
import './dockerfile.test.js';
import './history-json.test.js';
import './command-text.test.js';
import './align.test.js';
import './waste.test.js';
import './pkgdb.test.js';
import './elf-sections.test.js';
import './attribute.test.js';
import './junk.test.js';
import './base-inspect.test.js';
import './pipeline.test.js';
import './dockerfile-edit.test.js';
import './rules.test.js';
import './rules-corpus.test.js';
import './cli.test.js';
import './report-schema.test.js';
import './hardening.test.js';
import './cli-safety.test.js';
import './real-archive.test.js';
import './sandbox.test.js';
import './adversarial.test.js';
import './apt-logs.test.js';
import './zstd.test.js';
import './host.test.js';
import './limits.test.js';
import './start-files.test.js';
import './supervise.test.js';

import { run } from './runner.js';

/** @param {{ filter?: (name: string) => boolean, onResult?: (r: object) => void }} [opts] */
export default function runAll(opts) {
  return run(opts);
}
