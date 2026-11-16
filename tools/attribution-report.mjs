#!/usr/bin/env node
// attribution-report.mjs — dev only: where each fixture's bytes went, per
// Dockerfile line → command → owner → MB → confidence (ATTRIBUTION-SPEC.md).
//
//   node tools/attribution-report.mjs NAME [--owners N] [--junk] [--no-base]
//
// Reads fixtures/index/NAME.json, fixtures/captured/NAME.json when it exists
// (the package databases; without it only command-text rules can attribute),
// fixtures/dockerfiles/NAME.Dockerfile (a-legacy uses a's) and
// fixtures/base-inspect/NAME.json, then runs align, resolveFs, parsePackages,
// attribute and (with --junk) classifyJunk. Bytes are stored bytes per layer,
// uncompressed, in MB (10^6 bytes). --owners N lists N owners per command
// (default 6); the rest are summed on one line.

import { readFile } from 'node:fs/promises';
import { align } from '../engine/align.js';
import { attribute } from '../engine/attribute.js';
import { parseBaseInspect } from '../engine/base-inspect.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { classifyJunk } from '../engine/junk.js';
import { parsePackages } from '../engine/packages.js';
import { resolveFs } from '../engine/resolve-fs.js';

const USAGE = 'usage: node tools/attribution-report.mjs NAME [--owners N] [--junk] [--no-base]';
const ROOT = new URL('../', import.meta.url);
const DOCKERFILE = { 'a-legacy': 'a' };

const mb = (bytes) => (bytes > 0 && bytes < 5000 ? '<0.01' : (bytes / 1e6).toFixed(2));
const pad = (s, n) => String(s).padEnd(n);
const lpad = (s, n) => String(s).padStart(n);

async function main(argv) {
  let name = null;
  let perCommand = 6;
  let withJunk = false;
  let useBase = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owners') perCommand = Number(argv[++i]);
    else if (a === '--junk') withJunk = true;
    else if (a === '--no-base') useBase = false;
    else if (a === '-h' || a === '--help') {
      console.log(USAGE);
      return 0;
    } else if (!a.startsWith('-') && name === null) name = a;
    else throw new Error(`unexpected argument ${a}\n${USAGE}`);
  }
  if (name === null || !Number.isInteger(perCommand) || perCommand < 0) {
    console.error(USAGE);
    return 2;
  }

  const read = (rel) => readFile(new URL(rel, ROOT), 'utf8');
  const index = JSON.parse(await read(`fixtures/index/${name}.json`));
  let captured = false;
  try {
    const dump = JSON.parse(await read(`fixtures/captured/${name}.json`));
    index.captured = dump.captured.map(({ bytesBase64, ...rest }) => ({ ...rest, bytes: new Uint8Array(Buffer.from(bytesBase64, 'base64')) }));
    captured = true;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const model = parseDockerfile(await read(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`));
  let baseRef = null;
  if (useBase) {
    baseRef = parseBaseInspect(await read(`fixtures/base-inspect/${name}.json`));
  }
  const alignment = align(index, model, baseRef);
  const fs = resolveFs(index);
  const packages = parsePackages(index, fs);
  const attribution = attribute({ index, fs, alignment, model, packages });

  const out = [];
  const content = index.layers.reduce((s, l) => s + l.contentBytes, 0);
  out.push(`Attribution report: fixture ${name} (${index.repoTags.join(', ') || index.imageId})`);
  out.push(`Alignment ${alignment.status}; base boundary ${alignment.baseLayerCount === null ? 'unknown' : `${alignment.baseLayerCount} layer(s)`}; `
    + `package databases ${captured ? 'captured' : 'not committed for this fixture (command-text rules only)'}; `
    + `${packages.packages.length} packages, ${packages.events.length} apt history events.`);
  out.push(`Stored bytes, uncompressed, in MB. ${index.layers.length} layers, ${mb(content)} MB in all.`);

  const isBase = (k) => alignment.baseLayerCount !== null && k < alignment.baseLayerCount;
  const owner = (g) => (g.owner.kind === 'package' ? g.owner.packageId : `${g.owner.rule}: ${g.owner.evidence}`);
  const how = (g) => [g.confidence, g.commandEvidence, g.evidence].filter(Boolean).join(', ');

  const renderGroups = (groups, indent) => {
    const shown = groups.slice(0, perCommand);
    for (const g of shown) out.push(`${indent}${pad(owner(g), 58)} ${lpad(mb(g.bytes), 9)}  ${how(g)}`);
    const rest = groups.slice(perCommand);
    if (rest.length > 0) {
      const byConf = {};
      for (const g of rest) byConf[g.confidence] = (byConf[g.confidence] ?? 0) + g.bytes;
      const parts = Object.entries(byConf).map(([c, b]) => `${c} ${mb(b)}`).join(', ');
      out.push(`${indent}${pad(`… ${rest.length} more owner group(s)`, 58)} ${lpad(mb(rest.reduce((s, g) => s + g.bytes, 0)), 9)}  ${parts}`);
    }
  };
  const renderLayer = (la, ins) => {
    const conf = { certain: 0, probable: 0, weak: 0 };
    for (const g of la.groups) conf[g.confidence] += g.bytes;
    out.push(`    certain ${mb(conf.certain)} · probable ${mb(conf.probable)} · weak ${mb(conf.weak)} · unattributed ${mb(la.unattributedBytes)}`);
    const commands = ins?.keyword === 'RUN' && Array.isArray(ins.commands) ? ins.commands : null;
    const buckets = new Map();
    for (const g of la.groups) {
      const k = g.command ?? -1;
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(g);
    }
    const keys = [...buckets.keys()].sort((a, b) => (a < 0) - (b < 0) || a - b);
    for (const k of keys) {
      const groups = buckets.get(k);
      const bytes = groups.reduce((s, g) => s + g.bytes, 0);
      let label;
      if (k >= 0) label = `command ${k}: ${commands?.[k]?.text ?? '?'}`;
      else if (commands !== null) label = 'no command label';
      else label = ins === null ? 'owners (package databases only)' : `owners (${ins.keyword}${ins.keyword === 'RUN' ? ', not split into commands' : ''})`;
      out.push(`    ${pad(label.length > 62 ? `${label.slice(0, 61)}…` : label, 62)} ${lpad(mb(bytes), 9)}`);
      renderGroups(groups, '      ');
    }
    if (la.unattributedBytes > 0 || la.unattributedTop.length > 0) {
      const top = la.unattributedTop.slice(0, 5).map((x) => `${x.path === '' ? '/' : `/${x.path}`} ${mb(x.bytes)}`).join(', ');
      out.push(`    ${pad('unattributed (confidence none)', 62)} ${lpad(mb(la.unattributedBytes), 9)}  largest: ${top}`);
    }
  };

  const baseLayers = attribution.layers.filter((la) => isBase(la.layer));
  if (baseLayers.length > 0) {
    const bytes = baseLayers.reduce((s, la) => s + la.totalBytes, 0);
    out.push('');
    const span = baseLayers.length === 1 ? 'layer 0' : `layers 0–${baseLayers.length - 1}`;
    out.push(`Base image: ${span}${baseRef ? ` of ${baseRef.repoTags[0] ?? baseRef.id}` : ''}   ${mb(bytes)} MB`);
    for (const la of baseLayers) {
      out.push(`  layer ${la.layer}   ${mb(la.totalBytes)} MB`);
      if (la.totalBytes > 0) renderLayer(la, null);
    }
  }
  for (const la of attribution.layers) {
    if (isBase(la.layer)) continue;
    out.push('');
    const ins = la.instruction === null ? null : model.instructions[la.instruction];
    const text = ins === null ? '(no Dockerfile line: alignment does not tie this layer to one)'
      : ins.raw.replace(/\s*\\\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const where = ins === null ? `layer ${la.layer}` : `line ${ins.lineStart}${ins.lineEnd > ins.lineStart ? `–${ins.lineEnd}` : ''}`;
    out.push(`${where}  ${text.length > 70 ? `${text.slice(0, 69)}…` : text}   layer ${la.layer}   ${mb(la.totalBytes)} MB`);
    if (la.totalBytes > 0) renderLayer(la, ins);
  }

  const sums = { certain: 0, probable: 0, weak: 0, none: 0 };
  const userSums = { certain: 0, probable: 0, weak: 0, none: 0 };
  for (const la of attribution.layers) {
    const target = isBase(la.layer) ? null : userSums;
    for (const g of la.groups) {
      sums[g.confidence] += g.bytes;
      if (target) target[g.confidence] += g.bytes;
    }
    sums.none += la.unattributedBytes;
    if (target) target.none += la.unattributedBytes;
  }
  out.push('');
  out.push('Totals by confidence (MB)       certain   probable       weak       none');
  const row = (label, s) => `  ${pad(label, 26)} ${lpad(mb(s.certain), 10)} ${lpad(mb(s.probable), 10)} ${lpad(mb(s.weak), 10)} ${lpad(mb(s.none), 10)}`;
  out.push(row('all layers', sums));
  if (alignment.baseLayerCount !== null) out.push(row('user layers', userSums));

  if (withJunk) {
    const junk = classifyJunk({ index, fs, packages, attribution, model, alignment });
    out.push('');
    out.push(`Build junk visible in the final filesystem (${junk.length} findings, MB)`);
    const byCat = new Map();
    for (const j of junk) {
      const k = `${j.category}${isBase(j.layers[0]) ? ' (base)' : ''}`;
      const v = byCat.get(k) ?? { bytes: 0, max: 0, partial: false, n: 0 };
      v.bytes += j.bytes;
      v.max += j.bytesMax ?? j.bytes;
      v.partial ||= j.partial;
      v.n++;
      byCat.set(k, v);
    }
    for (const [k, v] of byCat) {
      out.push(`  ${pad(k, 32)} ${lpad(mb(v.bytes), 9)}${v.partial ? ` – ${mb(v.max)}` : ''}  (${v.n} finding${v.n === 1 ? '' : 's'})`);
    }
  }
  const sanity = attribution.layers.every((la) => la.groups.reduce((s, g) => s + g.bytes, 0) + la.unattributedBytes === la.totalBytes);
  out.push('');
  out.push(`Every layer: owners + unattributed = stored bytes: ${sanity ? 'yes' : 'NO'}`);
  console.log(out.join('\n'));
  return sanity ? 0 : 1;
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
