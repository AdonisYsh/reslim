// render.mjs — the Report as terminal text, Markdown (PR comment, job summary),
// SARIF 2.1.0 (code scanning) and GitHub workflow annotations. Pure functions
// of the report; nothing here measures anything.
//
// The report is full of text that is not ours (paths, package names, tags,
// history commands, Dockerfile lines). Every renderer starts from
// `cleanDeep(report)` and ends in the guard of its medium; see safe-text.mjs.

import { fmt } from '../engine/rules.js';
import { cleanDeep, fence, guardLines, md, mdCode, safeJson, visible } from './safe-text.mjs';

export const MARKDOWN_MARKER = '<!-- reslim-report -->';

const LEVEL_TITLES = {
  safe: 'Safe: no change in behaviour',
  review: 'Review: saves space, with a trade-off',
  structural: 'Structural: ideas to test yourself',
};
const RULE_HELP = {
  'merge-create-delete': 'Files created in one layer and deleted in a later one are still shipped.',
  'clean-apt-same-run': 'apt package lists left in the layer that downloaded them.',
  'clean-apk-cache': 'apk index cache left in the layer that downloaded it.',
  'pip-no-cache-dir': 'pip download cache left in the layer.',
  'cache-mount': 'Build tool cache left in the layer.',
  'clean-rpm-cache': 'Package manager cache left in the layer that filled it.',
  'remove-archive': 'An archive left beside the files extracted from it.',
  'copy-chown': 'A recursive chown or chmod stores a second copy of COPY\'d files.',
  'chown-before-run': 'A recursive chown stores a second copy of files a RUN created.',
  'dockerignore-git': 'Version-control metadata copied into the image.',
  'no-install-recommends': 'Packages installed only because another package recommends them.',
  'remove-docs': 'Documentation, man pages and translations installed by a RUN.',
  'strip-binaries': 'Unstripped binaries.',
  'remove-dev-deps': 'Development dependencies: npm devDependencies, the dev group of uv, Poetry and PDM.',
  'remove-pycache': 'Compiled Python bytecode written during the build.',
  'multi-stage-split': 'Compilers and build caches in the final image.',
  'remove-compilers': 'Compiler toolchain installed by a RUN stays in the image.',
  'base-swap-slim': 'The base image has a slim variant.',
  'base-swap-jre': 'A JDK image is used to run a Java program.',
  'base-swap-distroless': 'The image runs a single compiled binary.',
  'reorder-instructions': 'The dependency install is re-run on every source change.',
};

// A diff larger than this many table cells is shown as "all removed, all added".
const DIFF_CELL_LIMIT = 250_000;
const DIFF_SHOWN_LINES = 80;
const OWNERS_SHOWN = 3;

export function saving(prediction) {
  if (prediction.kind === 'exact') return fmt(prediction.bytes);
  if (prediction.kind === 'range') return prediction.min === prediction.max ? fmt(prediction.min) : `${fmt(prediction.min)} to ${fmt(prediction.max)}`;
  return null;
}

/** First and last Dockerfile line of a recommendation; [1, 1] when it names none. */
function span(rec) {
  let start = Infinity;
  let end = 0;
  for (const l of rec.lines ?? []) {
    if (l.start < start) start = l.start;
    if (l.end > end) end = l.end;
  }
  return end === 0 ? null : [start, end];
}

function where(rec, dockerfile) {
  const s = span(rec);
  if (s === null) return dockerfile;
  return `${dockerfile}:${s[0]}${s[1] > s[0] ? `-${s[1]}` : ''}`;
}

/**
 * Line diff of a rewrite: the common head and tail are set aside, and the
 * middle is compared by longest common subsequence. The inputs are a few
 * lines; a middle too large for the table is listed as removed then added.
 */
export function diffLines(original, replacement) {
  const a = original === '' ? [] : original.split('\n');
  const b = replacement === '' ? [] : replacement.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const out = a.slice(0, head).map((l) => ` ${l}`);
  if ((am.length + 1) * (bm.length + 1) > DIFF_CELL_LIMIT) {
    for (const l of am) out.push(`-${l}`);
    for (const l of bm) out.push(`+${l}`);
  } else {
    const width = bm.length + 1;
    const lcs = new Uint32Array((am.length + 1) * width);
    for (let i = am.length - 1; i >= 0; i--) {
      for (let j = bm.length - 1; j >= 0; j--) {
        lcs[i * width + j] = am[i] === bm[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < am.length || j < bm.length) {
      if (i < am.length && j < bm.length && am[i] === bm[j]) {
        out.push(` ${am[i]}`);
        i++;
        j++;
      } else if (i < am.length && (j >= bm.length || lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) out.push(`-${am[i++]}`);
      else out.push(`+${bm[j++]}`);
    }
  }
  for (const l of a.slice(a.length - tail)) out.push(` ${l}`);
  return out;
}

/** The changed lines of a diff with two lines of context around each run of changes. */
export function diffHunks(lines, context = 2) {
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i][0] === ' ') continue;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = 1;
  }
  return lines.filter((_, i) => keep[i] === 1);
}

function clipLines(lines) {
  if (lines.length <= DIFF_SHOWN_LINES) return lines;
  return [...lines.slice(0, DIFF_SHOWN_LINES), ` … ${lines.length - DIFF_SHOWN_LINES} more lines`];
}

function rewriteDiffs(rec) {
  return (rec.rewrites ?? []).map((rw) => ({
    file: rw.file,
    lines: clipLines(rw.file === 'Dockerfile' ? diffLines(rw.original ?? '', rw.replacement) : rw.replacement.trimEnd().split('\n').map((l) => `+${l}`)),
  }));
}

/** Junk the recommendations do not claim, by category: reported, but with no advice attached. */
export function unclaimed(report) {
  const claimed = new Set(report.recommendations.flatMap((r) => r.claims.filter((c) => c.source === 'junk').map((c) => c.id)));
  const rows = new Map();
  for (const j of report.junk.findings) {
    if (claimed.has(j.id) || j.bytes === 0) continue;
    const base = report.layers[j.layers[0]]?.isBase === true;
    const row = rows.get(j.category) ?? { category: j.category, bytes: 0, baseBytes: 0, example: j.files.paths[0] ?? null };
    row.bytes += j.bytes;
    if (base) row.baseBytes += j.bytes;
    rows.set(j.category, row);
  }
  return [...rows.values()].sort((a, b) => b.bytes - a.bytes);
}

function warningLines(report) {
  const groups = new Map();
  for (const w of report.warnings) {
    if (w.severity === 'info') continue;
    const g = groups.get(w.code) ?? { code: w.code, count: 0, message: w.message };
    g.count++;
    groups.set(w.code, g);
  }
  return [...groups.values()].map((g) => `${g.code}${g.count > 1 ? ` (×${g.count})` : ''}: ${g.message}`);
}

function sizeLine(report) {
  const t = report.totals;
  const compressed = t.compressedBytes !== null ? `, ${fmt(t.compressedBytes)} compressed`
    : t.compressedEstimateBytes != null ? `, about ${fmt(t.compressedEstimateBytes)} compressed (gzip estimate)` : '';
  return `${fmt(t.contentBytes)} in ${t.layerCount} ${t.layerCount === 1 ? 'layer' : 'layers'}${compressed}`;
}

function attributionNote(report) {
  if (report.lineAttribution) return null;
  if (!report.meta.dockerfileProvided) return 'No Dockerfile was given, so findings are listed per layer. Pass the Dockerfile (-f) to get line-level fixes.';
  return 'The Dockerfile does not match this image\'s build history, so no line-level fix is proposed. Analyse the image this Dockerfile built.';
}

/** Said next to the headline when lines were edited after the build: the safe list is then incomplete. */
function editedNote(report) {
  const lines = report.alignment?.editedLines ?? [];
  if (lines.length === 0) return null;
  const shown = lines.slice(0, 8).join(', ') + (lines.length > 8 ? ', …' : '');
  return `${lines.length === 1 ? `Line ${shown} of the Dockerfile was` : `Lines ${shown} of the Dockerfile were`} edited after this image was built. `
    + 'Nothing is rewritten on those lines; rebuild the image and run again for a complete result.';
}

const shorten = (text, n) => {
  const one = String(text ?? '').replace(/\s+/g, ' ').replace(/^\/bin\/sh -c /, '').replace(/ # buildkit$/, '').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

function ownerLabel(o) {
  if (o.kind === 'package') return o.name;
  return o.detail ? `${o.name} (${o.detail})` : o.name;
}

/** Rows of the per-line attribution worth showing: the layers the Dockerfile wrote, largest first. */
function attributionRows(report) {
  if (!report.lineAttribution) return [];
  return (report.attribution ?? []).filter((a) => a.isBase !== true && a.line !== null && a.totalBytes > 0)
    .sort((a, b) => b.totalBytes - a.totalBytes || a.layer - b.layer);
}

// ---------------------------------------------------------------- text

export function renderText(raw, { color = false, dockerfile = 'Dockerfile', gates = [], comparison = null, verbose = false } = {}) {
  const report = cleanDeep(raw);
  dockerfile = visible(dockerfile);
  const c = (code, s) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  const bold = (s) => c('1', s);
  const dim = (s) => c('2', s);
  const out = [];
  const t = report.totals;
  const tag = report.image.tags[0] ?? report.meta.sourceName ?? 'image';
  out.push(bold(`reslim ${report.tool.version}`), '');
  out.push(`${bold('Image')}    ${tag}${report.image.os ? `  ${report.image.os}/${report.image.architecture}` : ''}`);
  out.push(`${bold('Size')}     ${sizeLine(report)}`);
  if (t.base && t.user) {
    out.push(`           base image   ${fmt(t.base.contentBytes).padStart(9)}  (${t.base.layerCount} ${t.base.layerCount === 1 ? 'layer' : 'layers'})`);
    out.push(`           your layers  ${fmt(t.user.contentBytes).padStart(9)}  (${t.user.layerCount} ${t.user.layerCount === 1 ? 'layer' : 'layers'})`);
  }
  if (t.wasteBytes > 0) {
    const s = report.waste.byScope;
    const split = s ? ` (${fmt(s.user)} in your layers, ${fmt(s.baseByUser)} of base files your layers replace, ${fmt(s.base)} inside the base image)` : '';
    out.push(`${bold('Hidden')}   ${fmt(t.wasteBytes)} shipped but not visible in the final filesystem${split}`);
  }
  if (comparison) {
    const sign = comparison.deltaBytes >= 0 ? '+' : '−';
    out.push(`${bold('Change')}   ${sign}${fmt(Math.abs(comparison.deltaBytes))} (${sign}${Math.abs(comparison.deltaPercent).toFixed(1)}%) against the baseline of ${fmt(comparison.baselineBytes)}`);
  }
  out.push('', bold('Layers'));
  out.push(dim('   #       size     hidden  source'));
  for (const l of report.layers) {
    if (!verbose && l.contentBytes === 0 && l.wastedHere === 0) continue;
    const src = l.isBase ? 'base' : l.line !== null ? `${dockerfile}:${l.line}` : 'layer';
    out.push(`  ${String(l.layer).padStart(2)}  ${fmt(l.contentBytes).padStart(9)}  ${(l.wastedHere > 0 ? fmt(l.wastedHere) : '-').padStart(9)}  ${src.padEnd(16)} ${dim(shorten(l.createdBy, 70))}`);
  }

  const rows = attributionRows(report);
  if (rows.length > 0) {
    out.push('', bold('Where your layers\' bytes come from'));
    for (const a of rows.slice(0, verbose ? rows.length : 8)) {
      out.push(`  ${`${dockerfile}:${a.line}`.padEnd(18)} ${fmt(a.totalBytes).padStart(9)}  ${dim(a.keyword ?? '')}`);
      const owners = a.owners.slice(0, verbose ? a.owners.length : OWNERS_SHOWN);
      for (const o of owners) {
        out.push(`      ${fmt(o.bytes).padStart(9)}  ${shorten(ownerLabel(o), 70)}${o.confidence === 'certain' ? '' : dim(`  (${o.confidence})`)}`);
      }
      const shownBytes = owners.reduce((s, o) => s + o.bytes, 0);
      const others = a.totalBytes - a.unattributedBytes - shownBytes;
      if (others > 0) out.push(dim(`      ${fmt(others).padStart(9)}  ${a.ownerCount - owners.length} other owners`));
      if (a.unattributedBytes > 0) {
        const top = a.unattributedTop.slice(0, 2).map((d) => d.path).join(', ');
        out.push(dim(`      ${fmt(a.unattributedBytes).padStart(9)}  not tied to a package or command${top ? ` (mostly ${shorten(top, 60)})` : ''}`));
      }
    }
    if (!verbose && rows.length > 8) out.push(dim(`  … ${rows.length - 8} more lines (--verbose lists all)`));
  }

  out.push('', bold(report.headline.text));
  for (const note of [attributionNote(report), editedNote(report)]) if (note) out.push('', c('33', note));

  for (const level of ['safe', 'review', 'structural']) {
    const recs = report.recommendations.filter((r) => r.level === level);
    if (recs.length === 0) continue;
    out.push('', bold(c(level === 'safe' ? '32' : level === 'review' ? '33' : '36', LEVEL_TITLES[level].toUpperCase())));
    for (const r of recs) {
      const s = saving(r.prediction);
      out.push('', `  ${bold(r.id)} ${r.rule}  ${s ? c('32', `−${s}`) : dim('no size estimate')}  ${dim(where(r, dockerfile))}`);
      out.push(`      ${bold(r.title)}`);
      for (const e of r.evidence) out.push(`      ${e}`);
      if (r.prediction.kind === 'range') out.push(dim(`      Estimate basis: ${r.prediction.basis}.`));
      if (r.prediction.kind === 'none') out.push(dim(`      No estimate: ${r.prediction.reason}.`));
      if (r.breakage) out.push(`      ${c('33', 'Trade-off:')} ${r.breakage}`);
      if (r.cache === 'may-slow') out.push(`      ${c('33', 'Build cache:')} ${r.cacheReason}.`);
      if (r.cache === 'improves') out.push(`      ${c('32', 'Build cache:')} builds get faster.`);
      if (r.supersededBy) out.push(dim(`      Part of this is already counted under ${r.supersededBy}.`));
      for (const d of rewriteDiffs(r)) {
        out.push(dim(`      ${d.file}:`));
        for (const line of d.lines) out.push(`        ${line[0] === '+' ? c('32', line) : line[0] === '-' ? c('31', line) : dim(line)}`);
      }
    }
  }

  const rest = unclaimed(report);
  if (rest.length > 0) {
    out.push('', bold('Also in the image (no automatic advice)'));
    for (const r of rest.slice(0, 10)) {
      const inBase = r.baseBytes === r.bytes ? ', all in the base image' : r.baseBytes > 0 ? `, ${fmt(r.baseBytes)} of it in the base image` : '';
      out.push(`  ${fmt(r.bytes).padStart(9)}  ${r.category}${inBase}${r.example ? dim(`  e.g. ${shorten(r.example, 100)}`) : ''}`);
    }
  }
  if (verbose && report.largestFiles.length > 0) {
    out.push('', bold('Largest files'));
    for (const f of report.largestFiles) out.push(`  ${fmt(f.bytes).padStart(9)}  ${f.path}  ${dim(`layer ${f.layer}`)}`);
  }
  const warns = warningLines(report);
  if (warns.length > 0) {
    out.push('', bold('Warnings'));
    for (const w of warns) out.push(`  ${w}`);
  }
  if (gates.length > 0) {
    out.push('', bold('Checks'));
    for (const g of gates) out.push(`  ${g.ok ? c('32', 'PASS') : c('31', 'FAIL')}  ${visible(g.message)}`);
  }
  return guardLines(`${out.join('\n')}\n`);
}

// ---------------------------------------------------------------- markdown

/**
 * @param {object} raw   the report
 * @param {{ dockerfile?: string, gates?: object[], comparison?: object|null, maxLength?: number }} [view]
 *   `maxLength`: the most bytes (UTF-8) to return: a step summary holds 1 MiB, and a comment's
 *   65,536 characters are never more than that many bytes. The detail sections are left out,
 *   least important first, until the text fits, so the text is never cut inside a character.
 */
export function renderMarkdown(raw, { dockerfile = 'Dockerfile', gates = [], comparison = null, maxLength = Infinity } = {}) {
  const report = cleanDeep(raw);
  const t = report.totals;
  const tag = report.image.tags[0] ?? report.meta.sourceName ?? 'image';
  const failed = gates.some((g) => !g.ok);

  const head = [MARKDOWN_MARKER];
  head.push(`## ${gates.length === 0 ? '📦' : failed ? '❌' : '✅'} Image size: ${mdCode(tag)}`, '');
  head.push('| | |', '|---|---|');
  head.push(`| **Size** | ${sizeLine(report)} |`);
  if (t.base && t.user) head.push(`| **Base image / your layers** | ${fmt(t.base.contentBytes)} / ${fmt(t.user.contentBytes)} |`);
  if (comparison) {
    const sign = comparison.deltaBytes >= 0 ? '+' : '−';
    head.push(`| **Change vs baseline** | ${sign}${fmt(Math.abs(comparison.deltaBytes))} (${sign}${Math.abs(comparison.deltaPercent).toFixed(1)}%) |`);
  }
  if (t.wasteBytes > 0) head.push(`| **Shipped but hidden** | ${fmt(t.wasteBytes)} |`);
  head.push(`| **Safe savings** | ${fmt(report.headline.safeBytes)} (${report.headline.safeShare.toFixed(1)}%) |`);
  head.push('', md(report.headline.text));
  for (const note of [attributionNote(report), editedNote(report)]) if (note) head.push('', `> ${md(note)}`);
  if (gates.length > 0) {
    head.push('', '### Checks', '');
    for (const g of gates) head.push(`- ${g.ok ? '✅' : '❌'} ${md(g.message)}`);
  }

  const recommendations = (withDiffs) => {
    const out = [];
    for (const level of ['safe', 'review', 'structural']) {
      const recs = report.recommendations.filter((r) => r.level === level);
      if (recs.length === 0) continue;
      out.push('', `### ${LEVEL_TITLES[level]}`, '');
      for (const r of recs) {
        const s = saving(r.prediction);
        out.push('<details>', `<summary><b>${s ? `−${s}` : 'no size estimate'}</b> · ${md(r.title)} · ${mdCode(where(r, dockerfile))}</summary>`, '');
        for (const e of r.evidence) out.push(`- ${md(e)}`);
        if (r.prediction.kind === 'range') out.push(`- Estimate basis: ${md(r.prediction.basis)}.`);
        if (r.prediction.kind === 'none') out.push(`- No estimate: ${md(r.prediction.reason)}.`);
        if (r.breakage) out.push(`- **Trade-off:** ${md(r.breakage)}`);
        if (r.cache === 'may-slow') out.push(`- **Build cache:** ${md(r.cacheReason)}.`);
        if (r.cache === 'improves') out.push('- **Build cache:** builds get faster.');
        if (withDiffs) for (const d of rewriteDiffs(r)) out.push('', mdCode(d.file), ...fence(d.lines, 'diff'));
        out.push('', '</details>');
      }
    }
    return out;
  };

  const lines = () => {
    const rows = attributionRows(report);
    if (rows.length === 0) return [];
    const out = ['', '<details>', '<summary>Where your layers\' bytes come from</summary>', '', '| Line | Size | Largest contents |', '|---|---|---|'];
    for (const a of rows.slice(0, 40)) {
      const owners = a.owners.slice(0, OWNERS_SHOWN).map((o) => `${mdCode(shorten(ownerLabel(o), 60))} ${fmt(o.bytes)}`);
      if (a.unattributedBytes > 0) owners.push(`${fmt(a.unattributedBytes)} not tied to a package or command`);
      out.push(`| ${mdCode(`${dockerfile}:${a.line}`)} | ${fmt(a.totalBytes)} | ${owners.join(', ')} |`);
    }
    out.push('', '</details>');
    return out;
  };

  const layers = () => {
    const out = ['', '<details>', '<summary>Layers</summary>', '', '| # | Size | Hidden | Source | Created by |', '|---|---|---|---|---|'];
    for (const l of report.layers.slice(0, 200)) {
      const src = l.isBase ? 'base' : l.line !== null ? mdCode(`${dockerfile}:${l.line}`) : '';
      out.push(`| ${l.layer} | ${fmt(l.contentBytes)} | ${l.wastedHere > 0 ? fmt(l.wastedHere) : ''} | ${src} | ${mdCode(shorten(l.createdBy, 80))} |`);
    }
    out.push('', '</details>');
    return out;
  };

  const also = () => {
    const rest = unclaimed(report);
    if (rest.length === 0) return [];
    const out = ['', '<details>', '<summary>Also in the image (no automatic advice)</summary>', '', '| Category | Size | In base image |', '|---|---|---|'];
    for (const r of rest) out.push(`| ${md(r.category)} | ${fmt(r.bytes)} | ${fmt(r.baseBytes)} |`);
    out.push('', '</details>');
    return out;
  };

  const warnings = () => {
    const warns = warningLines(report);
    return warns.length === 0 ? [] : ['', '<details>', '<summary>Warnings</summary>', '', ...warns.map((w) => `- ${md(w)}`), '', '</details>'];
  };

  const foot = (cut) => ['', `<sub>reslim ${md(report.tool.version)} · sizes are uncompressed unless stated${cut ? ' · shortened to fit; the full report is in the job summary' : ''}</sub>`];
  const build = (parts, cut) => guardLines(`${[...head, ...parts.flat(), ...foot(cut)].join('\n')}\n`);

  // Least important sections go first when the text has to fit a limit.
  const variants = [
    () => build([recommendations(true), lines(), layers(), also(), warnings()], false),
    () => build([recommendations(true), lines(), warnings()], true),
    () => build([recommendations(true), warnings()], true),
    () => build([recommendations(false), warnings()], true),
    () => build([warnings()], true),
    () => build([], true),
  ];
  for (const variant of variants) {
    const text = variant();
    if (Buffer.byteLength(text) <= maxLength) return text;
  }
  return `${MARKDOWN_MARKER}\nThe reslim report is too long to show here; see the job summary.\n`;
}

// ---------------------------------------------------------------- SARIF, annotations

function message(r) {
  const s = saving(r.prediction);
  return [
    `${r.title}.${s ? ` Saves ${s}.` : ''}`,
    ...r.evidence,
    ...(r.breakage ? [`Trade-off: ${r.breakage}`] : []),
  ].join(' ');
}

export function renderSarif(raw, { dockerfile = 'Dockerfile', gates = [] } = {}) {
  const report = cleanDeep(raw);
  dockerfile = visible(dockerfile);
  const used = [...new Set(report.recommendations.map((r) => r.rule))];
  const results = report.recommendations.map((r) => {
    const [start, end] = span(r) ?? [1, 1];
    const result = {
      ruleId: r.rule,
      ruleIndex: used.indexOf(r.rule),
      level: r.level === 'safe' ? 'warning' : 'note',
      message: { text: message(r) },
      locations: [{ physicalLocation: { artifactLocation: { uri: dockerfile }, region: { startLine: start, endLine: end } } }],
      partialFingerprints: { 'reslim/v1': `${r.rule}:${start}` },
      properties: { level: r.level, prediction: r.prediction, autoFix: r.autoFix },
    };
    const rw = (r.rewrites ?? []).find((x) => x.file === 'Dockerfile');
    if (rw) {
      result.fixes = [{
        description: { text: r.title },
        artifactChanges: [{
          artifactLocation: { uri: dockerfile },
          replacements: [{ deletedRegion: { startLine: rw.lineStart, endLine: rw.lineEnd }, insertedContent: { text: `${rw.replacement}\n` } }],
        }],
      }];
    }
    return result;
  });
  // A failed check is a result too, on line 1: it belongs to the whole image, not to a line.
  const failed = gates.filter((g) => !g.ok);
  const checkId = (g) => `check/${visible(g.gate)}`;
  for (const [i, g] of failed.entries()) {
    const measured = typeof g.actual === 'number' ? ` (measured ${fmt(g.actual)}, limit ${fmt(g.limit)})` : '';
    results.push({
      ruleId: checkId(g),
      ruleIndex: used.length + i,
      level: 'error',
      message: { text: `Check ${visible(g.gate)} failed: ${visible(g.message)}${measured}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: dockerfile }, region: { startLine: 1, endLine: 1 } } }],
      partialFingerprints: { 'reslim/v1': `${checkId(g)}:1` },
      properties: { gate: g.gate, actual: g.actual, limit: g.limit },
    });
  }
  return safeJson({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: {
        driver: {
          name: 'reslim',
          version: report.tool.version,
          rules: [
            ...used.map((id) => ({ id, shortDescription: { text: RULE_HELP[id] ?? id }, properties: { tags: ['container', 'image-size'] } })),
            ...failed.map((g) => ({ id: checkId(g), shortDescription: { text: `reslim check ${visible(g.gate)}` }, properties: { tags: ['container', 'image-size', 'check'] } })),
          ],
        },
      },
      results,
    }],
  });
}

// Workflow command data and property values, escaped as the runner unescapes them.
const ghEscape = (s) => visible(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const ghProp = (s) => ghEscape(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub workflow commands: one annotation per recommendation, on its Dockerfile lines. */
export function renderGithub(raw, { dockerfile = 'Dockerfile', gates = [] } = {}) {
  const report = cleanDeep(raw);
  const out = [];
  for (const r of report.recommendations) {
    const kind = r.level === 'safe' ? 'warning' : 'notice';
    const [start, end] = span(r) ?? [1, 1];
    const s = saving(r.prediction);
    out.push(`::${kind} file=${ghProp(dockerfile)},line=${start},endLine=${end},title=${ghProp(`reslim: ${s ? `−${s} ` : ''}${r.rule}`)}::${ghEscape(message(r))}`);
  }
  const note = editedNote(report);
  if (note) out.push(`::warning file=${ghProp(dockerfile)},title=${ghProp('reslim: Dockerfile edited after the build')}::${ghEscape(note)}`);
  for (const g of gates) if (!g.ok) out.push(`::error title=${ghProp('reslim check failed')}::${ghEscape(g.message)}`);
  // `##[` is an old-style command wherever it stands in a line.
  return out.length ? `${out.join('\n').replaceAll('##[', '## [')}\n` : '';
}
