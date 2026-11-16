#!/usr/bin/env node
// waste-report.mjs — dev only: plain-text waste findings of a fixture index dump.
//
//   node tools/waste-report.mjs NAME [--files N] [--no-base]
//
// Reads fixtures/index/NAME.json, fixtures/dockerfiles/NAME.Dockerfile
// (a-legacy uses a's) and fixtures/base-inspect/NAME.json, runs align,
// resolveFs and detectWaste, and prints every finding with its largest N
// files (default 5). The dumps hold no content hashes, so modified copies are
// reported as `unproven`. --no-base drops the base inspect (every finding is
// then `user`). The inspect is parsed by engine/base-inspect.js.

import { readFile } from 'node:fs/promises';
import { align } from '../engine/align.js';
import { parseBaseInspect } from '../engine/base-inspect.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { resolveFs } from '../engine/resolve-fs.js';
import { detectWaste } from '../engine/waste.js';

const USAGE = 'usage: node tools/waste-report.mjs NAME [--files N] [--no-base]';
const ROOT = new URL('../', import.meta.url);
const DOCKERFILE = { 'a-legacy': 'a' };

async function main(argv) {
  let name = null;
  let perFinding = 5;
  let useBase = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--files') perFinding = Number(argv[++i]);
    else if (a === '--no-base') useBase = false;
    else if (a === '-h' || a === '--help') {
      console.log(USAGE);
      return 0;
    } else if (!a.startsWith('-') && name === null) name = a;
    else throw new Error(`unexpected argument ${a}\n${USAGE}`);
  }
  if (name === null || !Number.isInteger(perFinding) || perFinding < 0) {
    console.error(USAGE);
    return 2;
  }

  const read = (rel) => readFile(new URL(rel, ROOT), 'utf8');
  const index = JSON.parse(await read(`fixtures/index/${name}.json`));
  const model = parseDockerfile(await read(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`));
  let baseRef = null;
  let baseName = null;
  if (useBase) {
    baseRef = parseBaseInspect(await read(`fixtures/base-inspect/${name}.json`));
    baseName = baseRef.repoTags[0] ?? baseRef.id;
  }
  const alignment = align(index, model, baseRef);
  const fs = resolveFs(index);
  const findings = detectWaste(index, fs, alignment);

  const out = [];
  const n = (x) => x.toLocaleString('en-US');
  const where = (i) => {
    if (i === null) return '';
    const ins = model.instructions[i];
    const text = ins.raw.split('\n')[0].trim();
    return `line ${ins.lineStart}: ${text.length > 60 ? `${text.slice(0, 59)}…` : text}`;
  };
  const isBase = (l) => alignment.baseLayerCount !== null && l < alignment.baseLayerCount;

  out.push(`Waste report: fixture ${name} (${index.repoTags.join(', ') || index.imageId})`);
  out.push(`${index.layers.length} layers, ${n(index.files.length)} entries; no content hashes in the dump`);
  out.push(alignment.baseLayerCount === null
    ? 'Base boundary: unknown (no base inspect), so every finding is user'
    : `Base boundary: ${alignment.baseLayerCount} layer(s), from the inspect of ${baseName}`);
  out.push(`Alignment: ${alignment.status}`);
  out.push('');
  out.push('Layers');
  out.push('  layer  content bytes  entries  base  Dockerfile');
  const pairOf = new Map(alignment.pairs.filter((p) => p.layer !== null).map((p) => [p.layer, p]));
  for (const l of index.layers) {
    const p = pairOf.get(l.index);
    const ins = p && (p.confidence === 'normalized' || p.confidence === 'positional') ? p.instruction : null;
    out.push(`  ${String(l.index).padStart(5)}  ${n(l.contentBytes).padStart(13)}  ${String(l.fileEnd - l.fileStart).padStart(7)}`
      + `  ${isBase(l.index) ? 'yes ' : 'no  '}  ${ins === null && isBase(l.index) ? '(base image)' : where(ins)}`);
  }
  out.push('');
  out.push(`Findings (${findings.length})`);
  if (findings.length === 0) out.push('  none');
  for (const f of findings) {
    const proof = f.proof === 'n/a' ? '' : ` (proof: ${f.proof})`;
    out.push(`  ${f.id}  ${f.kind}${proof}  ${n(f.bytes)} bytes  scope ${f.scope}`);
    out.push(`      stored in layer ${f.storedIn}${f.storedInstruction === null ? '' : ` (${where(f.storedInstruction)})`}`);
    out.push(`      hidden by layer ${f.hiddenBy}${f.hidingInstruction === null ? '' : ` (${where(f.hidingInstruction)})`}`);
    const members = f.files.map((i) => index.files[i]);
    const count = `${members.length} ${members.length === 1 ? 'entry' : 'entries'}`;
    out.push(`      ${count}${f.directory === null ? '' : ` under ${f.directory}/`}${members.length > perFinding ? `, largest ${perFinding}:` : ':'}`);
    const shown = f.files.slice().sort((a, b) => index.files[b].size - index.files[a].size || a - b).slice(0, perFinding);
    for (const i of shown) {
      const e = index.files[i];
      const h = fs.hidden.find((x) => x.file === i);
      const hider = h.hider === null ? 'parent-hidden: a parent path became a non-directory'
        : `${h.by}: entry ${h.hider} (${index.files[h.hider].type} ${index.files[h.hider].path || '/'})`;
      out.push(`        ${n(e.size).padStart(12)}  ${e.type === 'file' ? '' : `[${e.type}] `}${e.path}   ← ${hider}`);
    }
  }
  const content = index.layers.reduce((s, l) => s + l.contentBytes, 0);
  const waste = findings.reduce((s, f) => s + f.bytes, 0);
  const by = (scope) => findings.filter((f) => f.scope === scope).reduce((s, f) => s + f.bytes, 0);
  out.push('');
  out.push('Totals');
  out.push(`  content bytes, all layers  ${n(content).padStart(14)}`);
  out.push(`  visible in the final fs    ${n(fs.visibleBytes).padStart(14)}`);
  out.push(`  waste                      ${n(waste).padStart(14)}   user ${n(by('user'))}, base-by-user ${n(by('base-by-user'))}, base ${n(by('base'))}`);
  out.push(`  visible + waste = content: ${fs.visibleBytes + waste === content ? 'yes' : 'NO'}`);
  console.log(out.join('\n'));
  return fs.visibleBytes + waste === content ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    console.error(err.message ?? err);
    process.exitCode = 2;
  },
);
