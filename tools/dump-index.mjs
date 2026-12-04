#!/usr/bin/env node
// dump-index.mjs — dev only: docker save tar → ImageIndex JSON, without file contents.
//
//   node tools/dump-index.mjs IMAGE.tar [-o OUT.json]
//   node tools/dump-index.mjs --fixtures DIR --out-dir DIR
//
// The second form indexes every DIR/<name>/image.tar (the layout fixtures/build-fixtures.sh
// writes) into OUT-DIR/<name>.json. Existing output files are never replaced
// unless --force is given: the run then exits 2 before writing anything. Output is pass 1
// only (hash is null everywhere). captured[] keeps path, layer, file and
// truncated; its bytes are replaced by byteLength. dpkgSummaries and ElfInfo
// are metadata and are kept. One array element per line, so dumps diff well.
//
// For every image it prints layers, non-empty history entries and files, and
// exits 1 if any image fails to index or its layer count differs from its
// number of non-empty history entries.

import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { indexImage } from '../engine/image-reader.js';
import { forDump, serializeDump } from './dump-format.mjs';
import { fileSource } from '../cli/file-source.mjs';

const USAGE = `usage:
  node tools/dump-index.mjs IMAGE.tar [-o OUT.json] [--force]
  node tools/dump-index.mjs --fixtures DIR --out-dir DIR [--force]`;

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const jobs = [];
  if (args.fixtures) {
    if (!args.outDir) throw new UsageError('--fixtures needs --out-dir');
    for (const name of (await readdir(args.fixtures)).sort()) {
      const tar = join(args.fixtures, name, 'image.tar');
      if (await isFile(tar)) jobs.push({ name, tar, out: join(args.outDir, `${name}.json`) });
    }
    if (jobs.length === 0) throw new UsageError(`no */image.tar under ${args.fixtures}`);
  } else {
    if (args.positional.length !== 1) throw new UsageError('expected exactly one IMAGE.tar');
    const tar = args.positional[0];
    jobs.push({ name: tar, tar, out: args.out });
  }
  if (!args.force) {
    const existing = [];
    for (const job of jobs) if (job.out && (await exists(job.out))) existing.push(job.out);
    if (existing.length > 0) {
      console.error(`refusing to overwrite existing output (pass --force to replace):\n${existing.map((p) => `  ${p}`).join('\n')}`);
      return 2;
    }
  }
  if (args.outDir) await mkdir(args.outDir, { recursive: true });

  let failures = 0;
  for (const job of jobs) {
    const started = Date.now();
    let index;
    try {
      index = await indexImage(await fileSource(resolve(job.tar)), {});
    } catch (err) {
      failures++;
      console.error(`FAIL ${job.name}: ${err.code ? `${err.code}: ` : ''}${err.message}`);
      continue;
    }
    const text = serializeDump(forDump(index));
    if (job.out) await writeFile(job.out, text);
    else process.stdout.write(text);

    const nonEmpty = index.history.filter((h) => !h.emptyLayer).length;
    const ok = index.layers.length === nonEmpty;
    if (!ok) failures++;
    console.error([
      ok ? 'OK  ' : 'MISMATCH',
      job.name.padEnd(14),
      `layers=${index.layers.length}`,
      `nonEmptyHistory=${nonEmpty}`,
      `history=${index.history.length}`,
      `files=${index.files.length}`,
      `warnings=${index.warnings.length}`,
      `${Date.now() - started}ms`,
      job.out ? `-> ${job.out} (${Buffer.byteLength(text)} bytes)` : '',
    ].join('  '));
  }
  return failures === 0 ? 0 : 1;
}

class UsageError extends Error {}

function parseArgs(argv) {
  const args = { positional: [], out: null, fixtures: null, outDir: null, force: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-o' || a === '--out') args.out = value();
    else if (a === '--force') args.force = true;
    else if (a === '--fixtures') args.fixtures = value();
    else if (a === '--out-dir') args.outDir = value();
    else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
    else args.positional.push(a);
  }
  return args;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err instanceof UsageError ? `${err.message}\n${USAGE}` : err);
    process.exitCode = 2;
  },
);
