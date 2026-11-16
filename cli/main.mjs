// main.mjs — the reslim command line.
//
// Exit codes: 0 analysis done and every check passed; 1 a check failed
// (--max-size, --max-compressed-size, --max-savings, --max-growth);
// 2 usage or input error; 3 the analysis itself failed (internal error, time
// limit, out of memory). Only 1 means "the image is over a limit".

import { appendFile, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyAll } from '../engine/dockerfile-edit.js';
import { EngineError } from '../engine/errors.js';
import { analyze } from '../engine/pipeline.js';
import { buildReport } from '../engine/report.js';
import { RULE_ORDER, fmt } from '../engine/rules.js';
import {
  InputError, enableZstd, findEngine, gzipSize, inspectBase, isImageReference, makeWorkdir, readTextFile, resolveImage,
  writeFileAtomic,
} from './acquire.mjs';
import { fileSource } from './file-source.mjs';
import { compare, evaluateGates, parseGrowth, parseSize } from './gates.mjs';
import { diffHunks, diffLines, renderGithub, renderMarkdown, renderSarif, renderText } from './render.mjs';
import { safeJson, safeLog, visible } from './safe-text.mjs';

export const DEFAULT_TIMEOUT_SECONDS = 900;

const USAGE = `reslim: measures a container image, layer by layer, and says what can come out.

Usage
  reslim <image> [options]

  <image>   an image reference (saved through docker or podman), the path of a
            \`docker save\` archive (.tar, optionally gzip'd), or - for stdin

Inputs
  -f, --dockerfile <file>   the Dockerfile that built the image (default: ./Dockerfile when present).
                            Needed for line-level fixes; without it findings are listed per layer.
      --context <dir>       build context, for .dockerignore fixes (default: the Dockerfile's directory)
      --base <ref|file>     base image reference, or a file holding its \`docker image inspect\` output
                            (default: the Dockerfile's FROM, when that image is present locally)
      --pull-base           pull the base image if it is not present locally
      --engine <name>       docker or podman (default: whichever is installed)

Output
      --format <fmt>        text (default), markdown, json, sarif or github (workflow annotations)
      --json <file>         also write the JSON report
      --markdown <file>     also write the Markdown report (appends when the file is $GITHUB_STEP_SUMMARY)
      --sarif <file>        also write SARIF 2.1.0 for code scanning
  -v, --verbose             include empty layers, every line's contents and the largest files
      --no-color            plain text

Checks (exit code 1 when one fails)
      --max-size <size>             the image's uncompressed size may not exceed this (e.g. 500MB)
      --max-compressed-size <size>  the same for the compressed layers (gzip'd here when the
                                    archive stores them uncompressed)
      --max-savings <size>          safe savings left unused may not exceed this (0 = none allowed)
      --baseline <report.json>      an earlier JSON report to compare the size against
      --max-growth <size|N%>        the image may not grow more than this against the baseline

Fixes
      --fix                 write the safe rewrites into the Dockerfile
      --fix-level <level>   safe (default) or review: also apply the rewrites that carry a trade-off
      --fix-output <file>   write the fixed Dockerfile here instead of in place
      --ignore <rules>      comma-separated rule ids to leave out (see --list-rules)

Other
      --timeout <seconds>   give up after this long (default ${DEFAULT_TIMEOUT_SECONDS}; 0 = no limit)
      --no-hash             skip the content-hash pass (copies made by chown/chmod stay unproven)
      --list-rules          print the rule ids
      --version, -h, --help

Exit codes: 0 all checks passed, 1 a check failed, 2 usage or input error, 3 the analysis failed.
Sizes are decimal (MB = 1,000,000 bytes), as \`docker images\` prints them; KiB/MiB/GiB are accepted.`;

class UsageError extends Error {}

const VALUE_FLAGS = new Set(['dockerfile', 'context', 'base', 'engine', 'format', 'json', 'markdown', 'sarif', 'max-size',
  'max-compressed-size', 'max-savings', 'baseline', 'max-growth', 'fix-level', 'fix-output', 'ignore', 'timeout']);
const BOOL_FLAGS = new Set(['pull-base', 'verbose', 'no-color', 'fix', 'no-hash', 'list-rules', 'version', 'help']);
const SHORT = new Map([['f', 'dockerfile'], ['v', 'verbose'], ['h', 'help']]);

const MiB = 1024 * 1024;
const DOCKERFILE_LIMIT = 1 * MiB;
const DOCKERIGNORE_LIMIT = 1 * MiB;
const INSPECT_LIMIT = 16 * MiB;
const BASELINE_LIMIT = 256 * MiB;
const FIX_DIFF_LINES = 200;

export function parseArgs(argv) {
  const o = { image: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let name = null;
    let value = null;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      if (eq >= 0) value = a.slice(eq + 1);
    } else if (a.startsWith('-') && a.length === 2 && SHORT.has(a[1])) name = SHORT.get(a[1]);
    else if (a.startsWith('-') && a !== '-') throw new UsageError(`unknown option ${a}`);
    if (name === null) {
      if (o.image !== null) throw new UsageError(`two images given: ${o.image} and ${a}`);
      o.image = a;
      continue;
    }
    if (BOOL_FLAGS.has(name)) {
      if (value !== null) throw new UsageError(`--${name} takes no value`);
      o[name] = true;
    } else if (VALUE_FLAGS.has(name)) {
      if (value === null) {
        if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value`);
        value = argv[++i];
      }
      o[name] = value;
    } else throw new UsageError(`unknown option --${name}`);
  }
  return o;
}

/** `--timeout` in seconds: a number from 0 (no limit) up; null when it is not one. */
export function parseTimeout(text) {
  if (!/^\d+(?:\.\d+)?$/.test(String(text).trim())) return null;
  const seconds = Number(text);
  return Number.isFinite(seconds) && seconds <= 7 * 24 * 3600 ? seconds : null;
}

function sizeOption(o, name) {
  if (o[name] === undefined) return null;
  const bytes = parseSize(o[name]);
  if (bytes === null) throw new UsageError(`--${name}: "${o[name]}" is not a size (examples: 500MB, 1.5GB, 200MiB)`);
  return bytes;
}

async function exists(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * A text file as the engine wants it (LF line ends, no byte-order mark) and
 * what to put back when it is written again.
 */
export function normalizeText(raw) {
  const bom = raw.startsWith('\ufeff');
  const body = bom ? raw.slice(1) : raw;
  const crlf = body.split('\r\n').length - 1;
  const lf = body.split('\n').length - 1;
  const eol = crlf === 0 ? 'lf' : crlf === lf ? 'crlf' : 'mixed';
  return { text: body.replace(/\r\n/g, '\n'), bom, eol };
}

/** The inverse of `normalizeText` for a file whose line ends were all alike. */
export function restoreText(text, { bom, eol }) {
  return (bom ? '\ufeff' : '') + (eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text);
}

/** The base image the final stage ultimately starts from, as written, or null when it cannot be named. */
function baseReference(model) {
  let stage = model.stages.find((s) => s.isFinal) ?? null;
  const seen = new Set();
  while (stage && stage.from.stageRef !== null && stage.from.stageRef !== undefined && !seen.has(stage.index)) {
    seen.add(stage.index);
    stage = model.stages[stage.from.stageRef] ?? null;
  }
  const raw = stage?.from.raw ?? null;
  // The FROM line is the Dockerfile author's: only a plain reference goes anywhere near the engine.
  if (!raw || raw === 'scratch' || !isImageReference(raw)) return null;
  return { ref: raw, platform: stage.from.platform && !/[$]/.test(stage.from.platform) ? stage.from.platform : null };
}

async function version() {
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  return pkg.version;
}

export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let o;
  try {
    o = parseArgs(argv);
    if (o.help) {
      io.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (o.version) {
      io.stdout.write(`${await version()}\n`);
      return 0;
    }
    if (o['list-rules']) {
      io.stdout.write(`${RULE_ORDER.join('\n')}\n`);
      return 0;
    }
    if (o.image === null) throw new UsageError('no image given');
    o.format ??= 'text';
    if (!['text', 'markdown', 'json', 'sarif', 'github'].includes(o.format)) throw new UsageError(`--format: unknown format "${o.format}"`);
    o['fix-level'] ??= 'safe';
    if (!['safe', 'review'].includes(o['fix-level'])) throw new UsageError('--fix-level is safe or review');
    if (o.engine !== undefined && !['docker', 'podman', 'nerdctl'].includes(o.engine)) throw new UsageError('--engine is docker or podman');
    if (o.timeout !== undefined && parseTimeout(o.timeout) === null) throw new UsageError(`--timeout: "${o.timeout}" is not a number of seconds`);
    o.ignore = o.ignore === undefined ? [] : o.ignore.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = o.ignore.filter((r) => !RULE_ORDER.includes(r));
    if (unknown.length > 0) throw new UsageError(`--ignore: unknown rule ${unknown.join(', ')} (see --list-rules)`);
    o.limits = {
      maxSize: sizeOption(o, 'max-size'),
      maxCompressedSize: sizeOption(o, 'max-compressed-size'),
      maxSavings: sizeOption(o, 'max-savings'),
      maxGrowth: null,
    };
    if (o['max-growth'] !== undefined) {
      o.limits.maxGrowth = parseGrowth(o['max-growth']);
      if (o.limits.maxGrowth === null) throw new UsageError(`--max-growth: "${o['max-growth']}" is neither a size nor a percentage`);
      if (o.baseline === undefined) throw new UsageError('--max-growth needs --baseline');
    }
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(safeLog(`reslim: ${e.message}\nTry reslim --help\n`));
    return 2;
  }

  const work = await makeWorkdir();
  const stop = () => {
    work.cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    enableZstd();
    const toolVersion = await version();
    const engine = await findEngine(o.engine);
    if (o.engine !== undefined && engine === null) throw new InputError(`${o.engine} is not available`);

    let dockerfilePath = o.dockerfile ?? null;
    if (dockerfilePath === null && await exists('Dockerfile')) dockerfilePath = 'Dockerfile';
    // Docker reads CRLF and LF alike; the engine sees LF, and --fix puts the file's own line ends back.
    const source = dockerfilePath === null ? null : normalizeText(await readTextFile(dockerfilePath, 'Dockerfile', DOCKERFILE_LIMIT));
    const dockerfile = source === null ? null : source.text;
    // Annotations and SARIF want the path relative to the repository root, which is where CI runs.
    const rel = dockerfilePath === null ? 'Dockerfile' : relative(process.cwd(), resolve(dockerfilePath));
    const shownDockerfile = rel === '' || rel.startsWith('..') ? dockerfilePath ?? 'Dockerfile' : rel;

    const progress = io.stderr.isTTY && o.format === 'text';
    const say = (text) => {
      if (progress) io.stderr.write(`\r\u001b[K${visible(text)}`);
    };
    say(`Reading ${o.image} …`);
    const { tarPath, name } = await resolveImage(o.image, { engine, workdir: work.dir });

    let baseInspect = null;
    let baseHistoryCount = null;
    const useBase = (found) => {
      if (found === null) return;
      baseInspect = found.inspect;
      baseHistoryCount = found.historyCount;
    };
    if (o.base !== undefined) {
      if (await exists(o.base)) baseInspect = await readTextFile(o.base, 'base inspect', INSPECT_LIMIT);
      else useBase(await inspectBase(engine, o.base, { pull: Boolean(o['pull-base']) }));
      if (baseInspect === null) throw new InputError(`--base ${o.base}: not a file and not an image ${engine ?? 'a container engine'} can inspect`);
    } else if (dockerfile !== null && engine !== null) {
      const { parseDockerfile } = await import('../engine/dockerfile.js');
      const base = baseReference(parseDockerfile(dockerfile));
      if (base !== null) useBase(await inspectBase(engine, base.ref, { pull: Boolean(o['pull-base']), platform: base.platform }));
    }

    const input = {
      source: { ...await fileSource(tarPath), name },
      dockerfile,
      baseInspect,
      baseHistoryCount,
      options: o['no-hash'] ? { hash: false } : undefined,
      onProgress: progress ? (p) => say(`${p.phase} ${p.bytesTotal > 0 ? `${Math.floor((100 * p.bytesDone) / p.bytesTotal)}%` : ''}`) : undefined,
    };
    let result;
    try {
      result = await analyze(input);
    } catch (e) {
      // A base inspect that is not this image's base must not stop the run.
      if (!(e instanceof EngineError) || e.code !== 'BASE_INSPECT_INVALID' || o.base !== undefined) throw e;
      result = await analyze({ ...input, baseInspect: null, baseHistoryCount: null });
    }
    const { report, ops } = buildReport(result, { ignore: o.ignore, toolVersion });
    report.meta = { ...report.meta, dockerfilePath: dockerfilePath === null ? null : shownDockerfile };

    if (o.limits.maxCompressedSize !== null && report.totals.compressedBytes === null && result.mode === 'full') {
      say('Compressing the layers to measure the transfer size …');
      let total = 0;
      for (const l of result.ctx.index.layers) {
        total += l.compression === 'none' ? await gzipSize(tarPath, l.blobOffset, l.blobLength) : l.blobLength;
      }
      report.totals.compressedEstimateBytes = total;
    }
    say('');

    let comparison = null;
    if (o.baseline !== undefined) {
      let baseline;
      try {
        baseline = JSON.parse(await readTextFile(o.baseline, 'baseline', BASELINE_LIMIT));
      } catch (e) {
        if (e instanceof InputError) throw e;
        throw new InputError(`baseline ${o.baseline}: not JSON`);
      }
      comparison = compare(report, baseline);
      if (comparison === null) throw new InputError(`baseline ${o.baseline}: not an reslim JSON report`);
      report.comparison = comparison;
    }
    const gates = evaluateGates(report, { ...o.limits, comparison });
    report.checks = gates;

    let fixNote = null;
    if (o.fix || o['fix-output'] !== undefined) {
      if (dockerfilePath === null || result.ctx.model === null) throw new InputError('--fix needs the Dockerfile (-f)');
      if (source.eol === 'mixed') {
        throw new InputError(`--fix: ${dockerfilePath} mixes CRLF and LF line ends; convert it to one of them first`);
      }
      const levels = o['fix-level'] === 'review' ? ['safe', 'review'] : ['safe'];
      const sets = report.recommendations.filter((r) => levels.includes(r.level) && ops.has(r.id))
        .map((r) => ({ id: r.id, ops: ops.get(r.id) }));
      const fixed = applyAll(result.ctx.model, sets);
      const target = o['fix-output'] ?? dockerfilePath;
      const changed = fixed.text !== result.ctx.model.text;
      if (changed) await writeFileAtomic(target, restoreText(fixed.text, source));
      let ignoreNote = '';
      if (fixed.dockerignore.length > 0) {
        const ignorePath = join(o.context ?? dirname(resolve(dockerfilePath)), '.dockerignore');
        const current = await exists(ignorePath) ? await readTextFile(ignorePath, '.dockerignore', DOCKERIGNORE_LIMIT) : '';
        const nl = current.includes('\r\n') ? '\r\n' : '\n';
        const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
        const add = fixed.dockerignore.filter((l) => !have.has(l));
        if (add.length > 0) {
          await writeFileAtomic(ignorePath, `${current}${current === '' || current.endsWith('\n') ? '' : nl}${add.join(nl)}${nl}`);
          ignoreNote = `; added ${add.join(', ')} to ${ignorePath}`;
        }
      }
      const saved = report.recommendations.filter((r) => fixed.applied.includes(r.id) && r.countsTowardTotal && r.prediction.kind === 'exact')
        .reduce((s, r) => s + r.prediction.bytes, 0);
      fixNote = changed || ignoreNote
        ? `Fixed ${target}: applied ${fixed.applied.join(', ')} (${fmt(saved)} measured saving; rebuild to take effect)${ignoreNote}.`
        : 'Nothing to fix automatically.';
      for (const s of fixed.skipped) fixNote += `\nNot applied: ${s.id} (${s.reason}).`;
      const edited = report.alignment.editedLines;
      if (edited.length > 0) {
        fixNote += `\nLeft alone: ${edited.length === 1 ? 'line' : 'lines'} ${edited.slice(0, 10).join(', ')}${edited.length > 10 ? ', …' : ''}, `
          + 'edited after this image was built. Rebuild the image and run again.';
      }
      if (changed && o.format === 'text') {
        const diff = diffHunks(diffLines(result.ctx.model.text, fixed.text));
        fixNote += `\n${diff.slice(0, FIX_DIFF_LINES).join('\n')}${diff.length > FIX_DIFF_LINES ? `\n … ${diff.length - FIX_DIFF_LINES} more lines` : ''}`;
      }
      report.fix = { target, applied: fixed.applied, skipped: fixed.skipped, changed };
    }

    const view = { dockerfile: shownDockerfile, gates, comparison, verbose: Boolean(o.verbose) };
    const markdown = () => renderMarkdown(report, view);
    const json = () => safeJson(report);
    const sarif = () => renderSarif(report, view);
    if (o.json !== undefined) await writeFile(o.json, json());
    if (o.sarif !== undefined) await writeFile(o.sarif, sarif());
    if (o.markdown !== undefined) {
      if (process.env.GITHUB_STEP_SUMMARY && resolve(o.markdown) === resolve(process.env.GITHUB_STEP_SUMMARY)) await appendFile(o.markdown, markdown());
      else await writeFile(o.markdown, markdown());
    }
    const color = o.format === 'text' && Boolean(io.stdout.isTTY) && !o['no-color'] && !process.env.NO_COLOR;
    if (o.format === 'text') io.stdout.write(renderText(report, { ...view, color }));
    else if (o.format === 'markdown') io.stdout.write(markdown());
    else if (o.format === 'json') io.stdout.write(json());
    else if (o.format === 'sarif') io.stdout.write(sarif());
    else io.stdout.write(renderGithub(report, view));
    if (fixNote !== null) (o.format === 'text' ? io.stdout : io.stderr).write(safeLog(`\n${fixNote}\n`));
    return gates.some((g) => !g.ok) ? 1 : 0;
  } catch (e) {
    if (e instanceof InputError) {
      io.stderr.write(safeLog(`\nreslim: ${e.message}\n`));
      return 2;
    }
    if (e instanceof EngineError) {
      io.stderr.write(safeLog(`\nreslim: ${e.code}: ${e.message}\n`));
      return 2;
    }
    io.stderr.write(safeLog(`\nreslim: internal error\n${e?.stack ?? e}\n`));
    return 3;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await work.cleanup();
  }
}
