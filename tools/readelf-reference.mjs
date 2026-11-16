#!/usr/bin/env node
// readelf-reference.mjs — dev only: GNU binutils' view of fixture ELF files,
// the independent reference for elf-probe and elf-sections.
//
//   node tools/readelf-reference.mjs --fixtures DIR --out-dir fixtures/readelf [--force] NAME...
//
// For each NAME it takes the ELF files that fixtures/index/NAME.json lists
// (every one when there are at most 150; otherwise the files in
// fixtures/strip/NAME.tsv plus every 50th other one, in index order), pulls
// them out of DIR/NAME/image.tar with GNU tar (not with this engine), and
// writes one TSV row per section:
//   path layer class endian index name type flags offset size link
//   bfdDebugging removedByStripDebug removedByStripAll
// class, endian, type and the section fields come from `readelf -hW` and
// `readelf -tW` (type is readelf's name for it; flags, offset, size and link
// are decimal). bfdDebugging is 1 when `objdump -h` shows the section with
// the DEBUGGING flag, 0 when it shows it without, `x` when objdump lists no
// such section (symbol, string, relocation tables) and `-` when objdump
// cannot read the file. removedByStripDebug and removedByStripAll are 1 when
// `strip --strip-debug` / `strip --strip-all` drop the section, 0 when they
// keep it, and `-` when strip refuses the file. Any column is `?` when the
// name occurs several times and its copies disagree.
// Needs GNU tar, readelf, objdump and strip on PATH. Existing output files are not replaced unless --force
// is given (exit 2 before writing).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const USAGE = 'usage: node tools/readelf-reference.mjs --fixtures DIR --out-dir DIR [--force] NAME...';
const ROOT = new URL('../', import.meta.url);
const ALL_UP_TO = 150;
const EVERY = 50;

function main(argv) {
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
    const existing = names.map((n) => join(outDir, `${n}.tsv`)).filter((p) => existsSync(p));
    if (existing.length > 0) {
      console.error(`refusing to overwrite existing output (pass --force to replace):\n${existing.map((p) => `  ${p}`).join('\n')}`);
      process.exitCode = 2;
      return;
    }
  }
  const binutils = run('readelf', ['--version']).stdout.split('\n')[0];
  mkdirSync(outDir, { recursive: true });
  for (const name of names) {
    const rows = reference(name, join(fixtures, name, 'image.tar'));
    const head = [
      `# ${binutils}; readelf, objdump -h and strip on ELF files of fixture ${name} (tools/readelf-reference.mjs)`,
      '# path\tlayer\tclass\tendian\tindex\tname\ttype\tflags\toffset\tsize\tlink\tbfdDebugging\tremovedByStripDebug\tremovedByStripAll',
    ];
    writeFileSync(join(outDir, `${name}.tsv`), `${[...head, ...rows].join('\n')}\n`);
    console.error(`${name}: ${rows.length} sections -> ${join(outDir, `${name}.tsv`)}`);
  }
}

function reference(name, tarPath) {
  const index = JSON.parse(readFileSync(new URL(`fixtures/index/${name}.json`, ROOT), 'utf8'));
  const elfs = index.files.map((f, i) => ({ ...f, i })).filter((f) => f.elf);
  let chosen = elfs;
  if (elfs.length > ALL_UP_TO) {
    const stripUrl = new URL(`fixtures/strip/${name}.tsv`, ROOT);
    const listed = new Set(existsSync(stripUrl)
      ? readFileSync(stripUrl, 'utf8').trim().split('\n').map((l) => l.split('\t')[0]) : []);
    let k = 0;
    chosen = elfs.filter((f) => listed.has(f.path) || (k++ % EVERY === 0));
  }
  const work = mkdtempSync(join(tmpdir(), `readelf-${name}-`));
  try {
    const byLayer = new Map();
    for (const f of chosen) {
      if (!byLayer.has(f.layer)) byLayer.set(f.layer, []);
      byLayer.get(f.layer).push(f);
    }
    for (const [layer, files] of byLayer) {
      const dir = join(work, String(layer));
      mkdirSync(dir);
      const list = join(work, `${layer}.list`);
      writeFileSync(list, `${[...new Set(files.map((f) => f.path))].join('\n')}\n`);
      const info = index.layers[layer];
      const z = info.compression === 'gzip' ? 'z' : '';
      const cmd = `tar -xOf "$1" "$2" | tar -x${z}f - -C "$3" --no-same-owner --no-same-permissions -T "$4"`;
      run('sh', ['-c', cmd, 'sh', tarPath, info.blobPath, dir, list]);
    }
    const rows = [];
    for (const f of chosen) {
      const file = join(work, String(f.layer), f.path);
      const header = run('readelf', ['-hW', file]).stdout;
      const cls = /Class:\s+ELF(32|64)/.exec(header)?.[1];
      const endian = /Data:.*(little|big) endian/.exec(header)?.[1] === 'little' ? 'LE' : 'BE';
      const sections = parseSections(run('readelf', ['-tW', file]).stdout);
      const total = new Map();
      for (const sec of sections) total.set(sec.name, (total.get(sec.name) ?? 0) + 1);
      const debugging = bfdDebugging(file, total);
      const stripDebug = removedBy(work, file, '--strip-debug', total);
      const stripAll = removedBy(work, file, '--strip-all', total);
      for (const sec of sections) {
        rows.push([f.path, f.layer, cls, endian, sec.index, sec.name, sec.type, sec.flags, sec.offset, sec.size, sec.link,
          debugging(sec.name), stripDebug(sec.name), stripAll(sec.name)].join('\t'));
      }
    }
    return rows;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** name → '1' | '0' | '?' | '-' : does `strip OPTION` drop every / no copy of the name? */
function removedBy(work, file, option, total) {
  const out = join(work, 'stripped');
  const s = spawnSync('strip', [option, '-o', out, file], { encoding: 'utf8' });
  if (s.status !== 0) return () => '-';
  const kept = new Map();
  for (const sec of parseSections(run('readelf', ['-tW', out]).stdout)) kept.set(sec.name, (kept.get(sec.name) ?? 0) + 1);
  rmSync(out, { force: true });
  return (name) => {
    const left = kept.get(name) ?? 0;
    if (left === 0) return '1';
    return left === total.get(name) ? '0' : '?';
  };
}

/** name → '1' | '0' | '?' | 'x' | '-' : BFD's DEBUGGING flag as `objdump -h` prints it. */
function bfdDebugging(file, total) {
  const r = spawnSync('objdump', ['-h', file], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return () => '-';
  const seen = new Map();
  const lines = r.stdout.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\d+ (\S+)\s+[0-9a-f]+\s/.exec(lines[i]);
    if (!m) continue;
    const flag = /\bDEBUGGING\b/.test(lines[i + 1] ?? '') ? '1' : '0';
    const prev = seen.get(m[1]);
    seen.set(m[1], prev === undefined || prev.flag === flag ? { flag, count: (prev?.count ?? 0) + 1 } : { flag: '?', count: prev.count + 1 });
  }
  return (name) => {
    const e = seen.get(name);
    if (e === undefined) return 'x';
    return e.count === total.get(name) ? e.flag : '?';
  };
}

/** `readelf -tW` → [{ index, name, type, flags, offset, size, link }] */
function parseSections(text) {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*\[\s*(\d+)\] ?(.*)$/.exec(lines[i]);
    if (!head || head[1] === 'Nr') continue;
    const tokens = lines[i + 1].trim().split(/\s+/);
    const flags = /^\s*\[([0-9a-f]+)\]/.exec(lines[i + 2]);
    if (tokens.length < 8 || !flags) throw new Error(`cannot parse readelf section ${head[1]}: ${lines[i + 1]}`);
    const [off, size, , link] = tokens.slice(-6);
    out.push({
      index: Number(head[1]),
      name: head[2],
      type: tokens.slice(0, -7).join(' '),
      flags: Number(BigInt(`0x${flags[1]}`)),
      offset: Number(BigInt(`0x${off}`)),
      size: Number(BigInt(`0x${size}`)),
      link: Number(link),
    });
    i += 2;
  }
  return out;
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr || r.error}`);
  return r;
}

try {
  main(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 2;
}
