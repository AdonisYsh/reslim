#!/usr/bin/env node
// dump-captured.mjs — dev only: the retained package-database copies of fixture
// images, with their bytes, for the pkgdb reader tests.
//
//   node tools/dump-captured.mjs --fixtures DIR --out-dir fixtures/captured [--force] NAME...
//
// Indexes DIR/NAME/image.tar with default ReaderOptions and writes
// OUT-DIR/NAME.json: { schemaVersion, fixture, imageId, captured }, where
// captured is ImageIndex.captured (the highest-layer copy of each path, as
// packages sees it) in CapturedFile fixture form, bytes under `bytesBase64`
// (CONTRACTS §2.1). One array element per line. Existing files are not replaced unless --force is given (exit 2 before writing).
// These are the only committed file contents; the index dumps carry none.

import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { indexImage } from '../engine/image-reader.js';
import { serializeDump } from './dump-format.mjs';
import { fileSource } from '../cli/file-source.mjs';

const USAGE = 'usage: node tools/dump-captured.mjs --fixtures DIR --out-dir DIR [--force] NAME...';

async function main(argv) {
  let fixtures = null;
  let outDir = null;
  let force = false;
  const names = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--fixtures') fixtures = argv[++i];
    else if (argv[i] === '--out-dir') outDir = argv[++i];
    else if (argv[i] === '--force') force = true;
    else if (argv[i].startsWith('-')) throw new Error(`unknown option ${argv[i]}\n${USAGE}`);
    else names.push(argv[i]);
  }
  if (!fixtures || !outDir || names.length === 0) throw new Error(USAGE);
  if (!force) {
    const existing = names.map((n) => join(outDir, `${n}.json`)).filter((p) => existsSync(p));
    if (existing.length > 0) {
      console.error(`refusing to overwrite existing output (pass --force to replace):\n${existing.map((p) => `  ${p}`).join('\n')}`);
      process.exitCode = 2;
      return;
    }
  }
  await mkdir(outDir, { recursive: true });
  for (const name of names) {
    const index = await indexImage(await fileSource(resolve(fixtures, name, 'image.tar')), {});
    const text = serializeDump(capturedDump(name, index));
    const out = join(outDir, `${name}.json`);
    await writeFile(out, text);
    const bytes = index.captured.reduce((s, c) => s + c.bytes.length, 0);
    console.error(`${name}: ${index.captured.length} captured files, ${bytes} bytes -> ${out} (${Buffer.byteLength(text)} bytes)`);
  }
}

/** The committed form: CapturedFile with bytesBase64 instead of bytes. */
export function capturedDump(name, index) {
  return {
    schemaVersion: 1,
    fixture: name,
    imageId: index.imageId,
    captured: index.captured.map(({ bytes, ...rest }) => ({ ...rest, bytesBase64: Buffer.from(bytes).toString('base64') })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.message ?? err);
    process.exitCode = 2;
  });
}
