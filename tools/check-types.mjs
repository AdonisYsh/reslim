#!/usr/bin/env node
// check-types.mjs — dev only: reports drift between the JSDoc @typedefs in
// engine/types.js and the object keys the engine produces at runtime.
//
//   node tools/check-types.mjs [NAME...]      (default: every fixture)
//   TYPES=path/to/types.js node tools/check-types.mjs   (check another types file)
//
// Runs the engine on each fixture (index dumps, plus captured package
// databases where committed), unions the keys seen per typedef and prints one
// line per finding: UNDECLARED (runtime key not in the typedef), TYPE DRIFT
// (array depth differs), NO TYPEDEF, and ENUM MISSING (a CATEGORY_ORDER value
// absent from the JunkCategory union). Exits 1 when there are findings.
// CapturedFile.byteLength comes from the dump format, not the engine, so
// captured entries without bytes are skipped.

import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { describeElfSections } from '../engine/elf-sections.js';
import { CATEGORY_ORDER } from '../engine/junk.js';
import { readCaptured } from '../engine/pkgdb/index.js';
import { buildReport } from '../engine/report.js';
import { detectWaste } from '../engine/waste.js';
import { runPipeline } from '../tests/helpers/fixture-pipeline.js';
import { FIXTURE_NAMES } from '../tests/env.js';

const ROOT = new URL('../', import.meta.url);
const FIXTURES = FIXTURE_NAMES;
const FORMATS = { 'dpkg-status': 'DpkgStatusDb', 'dpkg-list': 'DpkgFileList', 'apk-installed': 'ApkInstalledDb', 'apk-world': 'ApkWorld', 'pip-record': 'PipRecord', 'package-json': 'PackageJson', 'apt-history': 'AptHistory', 'package-lock': 'PackageLock' };

// ---- typedef parser
const typesPath = process.env.TYPES ?? fileURLToPath(new URL('engine/types.js', ROOT));
const src = await readFile(typesPath, 'utf8');
const typedefs = new Map();
function splitTop(s, sep) {
  const out = []; let d = 0, cur = '', q = null;
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if ('{[(<'.includes(ch)) d++;
    if ('}])>'.includes(ch)) d--;
    if (ch === sep && d === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
for (const m of src.matchAll(/\/\*\*([\s\S]*?)\*\//g)) {
  const body = m[1].replace(/^\s*\* ?/gm, '');
  const th = /@typedef\s+/.exec(body);
  if (!th) continue;
  const rest = body.slice(th.index + 9);
  let d = 0, i = 0;
  for (; i < rest.length; i++) { if (rest[i] === '{') d++; if (rest[i] === '}') { d--; if (d === 0) { i++; break; } } }
  const type = rest.slice(0, i).trim();
  const name = /^\s*(\w+)/.exec(rest.slice(i))[1];
  const props = new Map();
  if (type === '{Object}') {
    for (const pm of body.matchAll(/@property\s+(\{[^\n]*?\})\s+(\[?[\w.]+\]?)/g)) {
      props.set(pm[2].replace(/[\[\]]/g, ''), { type: pm[1].slice(1, -1), optional: pm[2].startsWith('[') });
    }
    typedefs.set(name, { props });
  } else {
    const alts = splitTop(type.slice(1, -1), '|');
    for (const a of alts) {
      if (!a.startsWith('{')) continue;
      for (const f of splitTop(a.slice(1, -1), ',')) {
        const fm = /^(\w+)\s*(\?)?:\s*([\s\S]*)$/.exec(f);
        if (fm) props.set(fm[1], { type: fm[3].trim(), optional: !!fm[2] || alts.length > 1 });
      }
    }
    if (props.size) typedefs.set(name, { props });
  }
}

// ---- runtime collection
const seen = new Map();
function shape(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) { if (!v.length) return 'empty[]'; return shape(v[0]) + '[]'; }
  if (v instanceof Uint8Array) return 'bytes';
  return typeof v;
}
function record(td, obj) {
  if (!obj || typeof obj !== 'object') return;
  let m = seen.get(td); if (!m) seen.set(td, (m = new Map()));
  for (const [k, v] of Object.entries(obj)) {
    let s = m.get(k); if (!s) m.set(k, (s = new Set()));
    s.add(shape(v));
  }
}
const each = (td, arr) => { for (const o of arr ?? []) record(td, o); };

const names = process.argv.slice(2).length ? process.argv.slice(2) : FIXTURES;
for (const name of names) {
  const { index, fs, model, alignment, packages, attribution, junk } = await runPipeline(name);
  const waste = detectWaste(index, fs, alignment);
  record("ImageIndex", index); index.captured = (index.captured ?? []).filter((c) => c.bytes); each('LayerInfo', index.layers); each('FileEntry', index.files);
  each('HistoryEntry', index.history); each('CapturedFile', index.captured); each('DpkgStatusSummary', index.dpkgSummaries);
  for (const s of index.dpkgSummaries ?? []) each('DpkgStatusEntry', s.packages ?? s.entries);
  for (const f of index.files) if (f.elf) { const es = describeElfSections(f.elf); if (es.status === 'ok') { record('ElfSectionsResult', es); each('ElfSectionRow', es.sections); } else record('Unparseable', es); record('ElfInfo', f.elf); each('ElfSection', f.elf.sections); }
  record('Alignment', alignment); each('AlignmentPair', alignment.pairs);
  record('DockerfileModel', model); each('Stage', model.stages);
  for (const st of model.stages ?? []) { record('StageFrom', st.from); each('Instruction', st.instructions); for (const i of st.instructions ?? []) each('ShellCommand', i.commands); }
  record('ResolvedFs', fs); each('HiddenEntry', fs.hidden); each('HardlinkGroup', fs.hardlinks);
  each('WasteFinding', waste);
  record('PackageInventory', packages); each('Package', packages.packages); each('InstallEvent', packages.events);
  record('Attribution', attribution); each('LayerAttribution', attribution.layers);
  for (const l of attribution.layers) each('AttributionGroup', l.groups);
  each('JunkFinding', junk);
  {
    const meta = { sourceName: null, sourceBytes: null, dockerfileProvided: true, baseInspectProvided: true, hashingRan: false, engineVersion: '0' };
    const { report } = buildReport({ mode: 'full', meta, ctx: { index, baseRef: null, model, alignment, fs, waste, packages, attribution, junk }, warnings: [] });
    record('Report', report); record('ReportMeta', report.meta); record('Totals', report.totals); record('AlignmentReport', report.alignment);
    each('LayerReport', report.layers); each('WasteFindingReport', report.waste.findings); each('JunkFindingReport', report.junk.findings);
    each('PackageReport', report.packages.largest); each('LineAttribution', report.attribution);
    for (const a of report.attribution) each('OwnerReport', a.owners);
    each('RecommendationReport', report.recommendations); record('Headline', report.headline);
    for (const r of report.recommendations) each('Rewrite', r.rewrites);
  }
  for (const c of index.captured ?? []) {
    const r = readCaptured(c);
    if (r.status === 'unparseable') { record('Unparseable', r); continue; }
    record(FORMATS[r.format], r);
    if (r.format === 'dpkg-status') each('DpkgRecord', r.packages);
    if (r.format === 'apk-installed') each('ApkRecord', r.packages);
    if (r.format === 'apt-history') { each('AptEvent', r.events); for (const e of r.events) for (const k of ['install', 'reinstall', 'upgrade', 'downgrade', 'remove', 'purge']) each('AptChange', e[k]); }
  }
}

// ---- compare
const lines = [];
for (const [td, m] of [...seen].sort()) {
  const def = typedefs.get(td);
  if (!def) { lines.push(`NO TYPEDEF  ${td}  (keys: ${[...m.keys()].join(', ')})`); continue; }
  for (const [k, shapes] of m) {
    const p = def.props.get(k);
    if (!p) { lines.push(`UNDECLARED  ${td}.${k}  runtime ${[...shapes].join('|')}`); continue; }
    const depthDecl = (p.type.match(/\[\]/g) ?? []).length;
    const plainArray = /^[\w'|]*(\[\])+(\|null)?$/.test(p.type.replace(/\s/g, ''));
    if (plainArray) for (const s of shapes) {
      if (s === 'empty[]' || s === 'null') continue;
      const depth = (s.match(/\[\]/g) ?? []).length;
      if (depth !== depthDecl) lines.push(`TYPE DRIFT  ${td}.${k}  declared ${p.type}, runtime ${s}`);
    }
  }
}

// ---- enum values: CATEGORY_ORDER must all appear in the JunkCategory union
const jc = /@typedef\s+\{([^}]*)\}\s+JunkCategory\b/.exec(src);
const declared = new Set(jc ? [...jc[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]) : []);
for (const c of CATEGORY_ORDER) if (!declared.has(c)) lines.push(`ENUM MISSING  JunkCategory '${c}'`);

if (lines.length) console.log(lines.join('\n'));
console.log(`${lines.length} finding(s)`);
process.exit(lines.length ? 1 : 0);
