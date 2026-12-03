// main.mjs — the reslim command: one run, from its plan to its exit code.
//
// Exit codes: 0 analysis done and every check passed; 1 a check failed
// (--max-size, --max-compressed-size, --max-savings, --max-growth);
// 2 usage or input error; 3 the analysis itself failed (internal error, time
// limit, out of memory). Only 1 means "the image is over a limit".
//
// `run` reads the image and the Dockerfile and nothing else: where the inputs
// are comes from the plan (cli/plan.mjs), and what needs the container engine
// or writes a file the command line named goes through the host
// (cli/host.mjs). Under the supervisor that is all this process is permitted.

import { applyAll } from '../engine/dockerfile-edit.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { EngineError, WarningCode, makeWarning } from '../engine/errors.js';
import { analyze } from '../engine/pipeline.js';
import { REPORT_SCHEMA_VERSION, buildReport } from '../engine/report.js';
import { RULE_ORDER, fmt } from '../engine/rules.js';
import { InputError, enableZstd, gzipSize, isImageReference, makeWorkdir, readTextFile, resolveImage } from './acquire.mjs';
import { fileSource } from './file-source.mjs';
import { compare, evaluateGates } from './gates.mjs';
import { RefusedEdit, localHost } from './host.mjs';
import { USAGE, UsageError, readOptions } from './options.mjs';
import { makePlan, toolVersion } from './plan.mjs';
import { diffHunks, diffLines, renderGithub, renderMarkdown, renderSarif, renderText } from './render.mjs';
import { safeJson, safeLog, visible } from './safe-text.mjs';

export { DEFAULT_TIMEOUT_SECONDS, parseArgs, parseTimeout } from './options.mjs';

const MiB = 1024 * 1024;
const DOCKERFILE_LIMIT = 1 * MiB;
const DOCKERIGNORE_LIMIT = 1 * MiB;
const INSPECT_LIMIT = 16 * MiB;
const BASELINE_LIMIT = 256 * MiB;
const FIX_DIFF_LINES = 200;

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

/**
 * The warning for a base image that inspectBase could not use. The text carries a reference from the
 * Dockerfile and the engine's stderr: it is capped here and reaches every output through the
 * renderers' escaping, like any other warning.
 * `kind` is inspectBase's `pullWarning`: 'refused' and 'failed' are the two ways a --pull-base pull
 * goes wrong; a warning with no kind is the one case where inspectBase warns without a pull having
 * gone wrong, an `image inspect` output that reached the 16 MiB cap.
 * @returns {import('../engine/types.js').Warning|null}
 */
function baseWarning(text, kind) {
  if (typeof text !== 'string' || text === '') return null;
  const message = text.length > 600 ? `${text.slice(0, 600)}…` : text;
  const code = kind === 'refused' ? WarningCode.BASE_PULL_REFUSED
    : kind === 'failed' ? WarningCode.BASE_PULL_FAILED : WarningCode.BASE_INSPECT_TOO_LARGE;
  return makeWarning('cli', code, 'warn', message);
}

/** The most bytes of markdown appended to the job summary; the supervisor's own limit (SUMMARY_LIMIT) is 1 MiB. */
export const SUMMARY_BYTES = 900_000;

/**
 * Markdown for the job summary: `render(maxLength)` is asked for text of at most SUMMARY_BYTES
 * characters, and again for fewer while the text, counted in bytes, is still over.
 * @param {(maxLength: number) => string} render
 */
export function markdownForSummary(render, limit = SUMMARY_BYTES) {
  let maxLength = limit;
  let text = render(maxLength);
  for (let i = 0; i < 8 && Buffer.byteLength(text) > limit; i++) {
    maxLength = Math.floor((maxLength * limit) / Buffer.byteLength(text)) - 1;
    text = render(maxLength);
  }
  return text;
}

/**
 * Answers --help, --version and --list-rules, or reports a usage error.
 * @returns {Promise<{ code: number }|{ options: object }>}
 */
export async function startup(argv, io) {
  try {
    const o = readOptions(argv);
    if (o.help) io.stdout.write(`${USAGE}\n`);
    else if (o.version) io.stdout.write(`${await toolVersion()}\n`);
    else if (o['list-rules']) io.stdout.write(`${RULE_ORDER.join('\n')}\n`);
    else return { options: o };
    return { code: 0 };
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    io.stderr.write(safeLog(`reslim: ${e.message}\nTry reslim --help\n`));
    return { code: 2 };
  }
}

/** What went wrong, on stderr, and the exit code for it. */
export function failure(e, io) {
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
}

/** The whole command in this process, without the supervisor (bin/reslim.mjs adds it). */
export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const started = await startup(argv, io);
  if (started.code !== undefined) return started.code;
  const work = await makeWorkdir();
  const stop = (signal) => {
    work.cleanup().finally(() => process.exit(SIGNAL_EXIT[signal]));
  };
  const signals = stoppingSignals();
  for (const signal of signals) process.once(signal, stop);
  try {
    const plan = await makePlan(started.options, { workdir: work.dir });
    return await run(plan, io, localHost(plan));
  } catch (e) {
    return failure(e, io);
  } finally {
    for (const signal of signals) process.removeListener(signal, stop);
    await work.cleanup();
  }
}

/**
 * The exit code of a run a signal stopped: 128 + the signal's number, as a shell reports it (the same on every POSIX
 * system for these four). SIGHUP comes when the terminal goes, SIGQUIT from Ctrl-\.
 */
export const SIGNAL_EXIT = Object.freeze({ SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGTERM: 143 });

/** The signals that stop a run (SIGNAL_EXIT); Windows has no SIGQUIT to listen for. */
export function stoppingSignals(platform = process.platform) {
  return /** @type {NodeJS.Signals[]} */ (Object.keys(SIGNAL_EXIT).filter((s) => platform !== 'win32' || s !== 'SIGQUIT'));
}

/** Whether the parsed file opens with a well-formed FROM (after ARGs only). */
function hasFrom(model) {
  const first = model.stages[0];
  if (first === undefined) return false;
  const bad = (i) => i.line < first.lineStart && i.code === 'UNKNOWN_INSTRUCTION' || i.line === first.lineStart && i.code === 'FROM_INVALID';
  return !model.issues.some(bad);
}

/**
 * Why a file without a well-formed FROM first (`hasFrom`) is not taken for a Dockerfile. Most often there is no FROM
 * at all; but a line that starts with FROM can be the second line of an instruction, joined to the line before by a
 * line continuation (`ARG V=1 \` then `FROM alpine`), and then that is what to say.
 */
function noFromReason(model) {
  const lines = model.text.split('\n');
  const esc = model.escapeChar === '`' ? '`' : '\\';
  const continued = (k) => lines[k - 1] !== undefined && lines[k - 1].replace(/[ \t]+$/, '').endsWith(esc);
  // Each instruction's lines: those the model kept, and those it reported and dropped (an unknown instruction, one before FROM).
  const spans = [
    ...model.instructions.map((i) => [i.lineStart, i.lineEnd]),
    ...model.issues.filter((i) => typeof i.raw === 'string' && (i.code === 'UNKNOWN_INSTRUCTION' || i.code === 'INSTRUCTION_BEFORE_FROM'))
      .map((i) => [i.line, i.line + i.raw.split('\n').length - 1]),
  ];
  for (let n = 1; n <= lines.length; n++) {
    if (!/^\s*from(\s|$)/i.test(lines[n - 1])) continue;
    const span = spans.find(([start, end]) => start < n && n <= end);
    if (span === undefined) continue;
    // The line before it that carries the continuation: comment and empty lines inside one are skipped.
    let k = n - 1;
    while (k > span[0] && /^\s*(#|$)/.test(lines[k - 1])) k--;
    if (!continued(k)) continue;
    return `no FROM instruction: line ${n} starts with FROM, but the ${esc} that ends line ${k} makes it part of the instruction on line ${span[0]}`;
  }
  return 'no FROM instruction';
}

/**
 * @param {Awaited<ReturnType<typeof makePlan>>} plan
 * @param {{ stdout: { write: Function, isTTY?: boolean }, stderr: { write: Function, isTTY?: boolean } }} io
 * @param {import('./host.mjs').Host} host
 * @returns {Promise<number>} the exit code
 */
export async function run(plan, io, host) {
  const o = plan.options;
  try {
    enableZstd();
    const dockerfilePath = plan.dockerfile?.given ?? null;
    // Docker reads CRLF and LF alike; the engine sees LF, and --fix puts the file's own line ends back.
    const source = plan.dockerfile === null ? null : normalizeText(await readTextFile(plan.dockerfile.path, 'Dockerfile', DOCKERFILE_LIMIT, dockerfilePath));
    const dockerfile = source === null ? null : source.text;
    // A README or a script is no Dockerfile: nothing in it can be matched to the image, so it is not a result to gate on.
    // Docker wants FROM (or ARG) first: a line of prose that happens to start with "from" does not make one.
    const parsed = dockerfile === null ? null : parseDockerfile(dockerfile);
    if (parsed !== null && !hasFrom(parsed)) throw new InputError(`${dockerfilePath}: not a Dockerfile (${noFromReason(parsed)})`);
    const shownDockerfile = plan.dockerfile?.shown ?? 'Dockerfile';

    const progress = io.stderr.isTTY && o.format === 'text';
    const say = (text) => {
      if (progress) io.stderr.write(`\r\u001b[K${visible(text)}`);
    };
    say(`Reading ${o.image} …`);
    const { tarPath, name } = await resolveImage(plan.image, { workdir: plan.workdir, host });

    let baseInspect = null;
    let baseHistoryCount = null;
    let basePullWarning = null;
    const useBase = (found) => {
      if (found === null) return;
      baseInspect = found.inspect;
      baseHistoryCount = found.historyCount;
      basePullWarning = baseWarning(found.warning, found.pullWarning);
    };
    if (plan.baseFile !== null) baseInspect = await readTextFile(plan.baseFile, 'base inspect', INSPECT_LIMIT, o.base);
    else if (plan.baseRef !== null) {
      const engine = await host.engine();
      useBase(await host.inspectBase(plan.baseRef));
      if (baseInspect === null) {
        throw new InputError(`--base ${o.base}: not a file and not an image ${engine ?? 'a container engine'} can inspect${basePullWarning === null ? '' : ` (${basePullWarning.message})`}`);
      }
    } else if (dockerfile !== null && await host.engine() !== null) {
      const base = baseReference(parseDockerfile(dockerfile));
      if (base !== null) useBase(await host.inspectBase(base.ref, base.platform));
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
    const { report, ops } = buildReport(result, { ignore: o.ignore, toolVersion: plan.version });
    if (basePullWarning !== null) report.warnings.push(basePullWarning);
    report.meta = { ...report.meta, dockerfilePath: dockerfilePath === null ? null : shownDockerfile, isolation: plan.isolation ?? null };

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
    if (plan.baseline !== null) {
      let baseline;
      try {
        baseline = JSON.parse(await readTextFile(plan.baseline, 'baseline', BASELINE_LIMIT, o.baseline));
      } catch (e) {
        if (e instanceof InputError) throw e;
        throw new InputError(`baseline ${o.baseline}: not JSON`);
      }
      comparison = compare(report, baseline);
      if (comparison === null) {
        const v = baseline?.tool?.name === 'reslim' ? baseline.schemaVersion : undefined;
        const why = Number.isInteger(v) && v !== REPORT_SCHEMA_VERSION
          ? `the baseline is a schemaVersion ${v} report; this reslim reads ${REPORT_SCHEMA_VERSION}`
          : 'not a reslim JSON report';
        throw new InputError(`baseline ${o.baseline}: ${why}`);
      }
      report.comparison = comparison;
    }
    const gates = evaluateGates(report, { ...o.limits, comparison });
    report.checks = gates;

    let fixNote = null;
    if (o.fix || o['fix-output'] !== undefined) {
      if (plan.outputs.fix === null || result.ctx.model === null) throw new InputError('--fix needs the Dockerfile (-f)');
      if (source.eol === 'mixed') {
        throw new InputError(`--fix: ${dockerfilePath} mixes CRLF and LF line ends; convert it to one of them first`);
      }
      const levels = o['fix-level'] === 'review' ? ['safe', 'review'] : ['safe'];
      const sets = report.recommendations.filter((r) => levels.includes(r.level) && ops.has(r.id))
        .map((r) => ({ id: r.id, ops: ops.get(r.id) }));
      const fixed = applyAll(result.ctx.model, sets);
      const target = o['fix-output'] ?? dockerfilePath;
      const changed = fixed.text !== result.ctx.model.text;
      // Read and work out everything first; nothing is written unless all of it was readable.
      // --fix-output always leaves its file (a copy of the Dockerfile when nothing applies), so a step that reads it finds it; --fix leaves an unchanged Dockerfile alone.
      const fixText = changed || o['fix-output'] !== undefined ? restoreText(fixed.text, source) : null;
      let ignoreNote = '';
      let ignoreText = null;
      if (fixed.dockerignore.length > 0) {
        const current = await readTextFile(plan.dockerignore, '.dockerignore', DOCKERIGNORE_LIMIT, plan.dockerignoreShown ?? plan.dockerignore).catch((e) => {
          if (/no such file$/.test(e.message)) return '';
          throw e;
        });
        const nl = current.includes('\r\n') ? '\r\n' : '\n';
        const have = new Set(current.split(/\r?\n/).map((l) => l.trim()));
        const add = fixed.dockerignore.filter((l) => !have.has(l));
        if (add.length > 0) {
          ignoreText = `${current}${current === '' || current.endsWith('\n') ? '' : nl}${add.join(nl)}${nl}`;
          ignoreNote = `; added ${add.join(', ')} to ${plan.dockerignoreShown ?? plan.dockerignore}`;
        }
      }
      // Both or neither: the host checks each against the file as it is now before either is
      // written, and the writes check again what was just checked, so the second write can no
      // longer be refused once the first is done (only a file changed on disk meanwhile, or the
      // disk itself, can stop it).
      let ignoreWritten = false;
      /** @type {string|null} why the host would not write the fix (`RefusedEdit`) */
      let refused = null;
      try {
        if (ignoreText !== null && fixText !== null) {
          await host.check('fix', fixText);
          await host.check('dockerignore', ignoreText);
        }
        if (ignoreText !== null) {
          await host.write('dockerignore', ignoreText);
          ignoreWritten = true;
        }
        if (fixText !== null) await host.write('fix', fixText);
      } catch (e) {
        if (!(e instanceof RefusedEdit)) throw e;
        refused = e.message;
      }
      if (refused !== null) {
        // The host refused what the rules made of this Dockerfile (or the Dockerfile changed on disk since it was read):
        // that is not something the image or its checks did wrong, and the analysis itself is whole. So the run finishes,
        // the files are left as they are, and the exit code stays what the checks say (0 or 1), even though --fix or
        // --fix-output was asked for: 1 would say a check failed, and 3 that there is no result, and neither is so. What
        // makes it loud instead: the FIX_REFUSED warning in every report and a line of its own on stderr. A CI step that
        // needs the fix sees the file unchanged, and the warning says why.
        const also = ignoreWritten ? ` (${plan.dockerignoreShown ?? plan.dockerignore} was extended before it)` : '';
        report.warnings.push(makeWarning('cli', WarningCode.FIX_REFUSED, 'warn', `The fix was not written: ${refused}${also}.`, { reason: refused }));
        io.stderr.write(safeLog(`\nreslim: the fix was not written: ${refused}${also}\n`));
        report.fix = {
          target,
          applied: [],
          skipped: [...fixed.applied.map((id) => ({ id, reason: 'the fix was not written (FIX_REFUSED)' })), ...fixed.skipped],
          changed: false,
        };
      } else {
        const saved = report.recommendations.filter((r) => fixed.applied.includes(r.id) && r.countsTowardTotal && r.prediction.kind === 'exact')
          .reduce((s, r) => s + r.prediction.bytes, 0);
        fixNote = changed || ignoreNote
          ? `Fixed ${target}: applied ${fixed.applied.join(', ')} (${fmt(saved)} predicted saving; rebuild to take effect)${ignoreNote}.`
          : `Nothing to fix automatically.${fixText !== null ? ` ${target} is a copy of the Dockerfile.` : ''}`;
        // What a fix with a trade-off may break is said where it is applied, not only in the report.
        for (const r of report.recommendations) {
          if (r.level !== 'safe' && r.breakage && fixed.applied.includes(r.id)) fixNote += `\n${r.id}: ${r.breakage}`;
        }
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
    }

    const view = { dockerfile: shownDockerfile, gates, comparison, verbose: Boolean(o.verbose) };
    const markdown = () => renderMarkdown(report, view);
    // The job summary (GITHUB_STEP_SUMMARY) is appended to, and the supervisor refuses more than 1 MiB of it.
    const summary = () => markdownForSummary((maxLength) => renderMarkdown(report, { ...view, maxLength }));
    const json = () => safeJson(report);
    const sarif = () => renderSarif(report, view);
    if (plan.outputs.json !== null) await host.write('json', json());
    if (plan.outputs.sarif !== null) await host.write('sarif', sarif());
    if (plan.outputs.markdown !== null) await host.write('markdown', plan.outputs.markdownAppend ? summary() : markdown());
    const color = o.format === 'text' && Boolean(io.stdout.isTTY) && !o['no-color'] && !process.env.NO_COLOR;
    if (o.format === 'text') io.stdout.write(renderText(report, { ...view, color }));
    else if (o.format === 'markdown') io.stdout.write(markdown());
    else if (o.format === 'json') io.stdout.write(json());
    else if (o.format === 'sarif') io.stdout.write(sarif());
    else io.stdout.write(renderGithub(report, view));
    if (fixNote !== null) (o.format === 'text' ? io.stdout : io.stderr).write(safeLog(`\n${fixNote}\n`));
    return gates.some((g) => !g.ok) ? 1 : 0;
  } catch (e) {
    return failure(e, io);
  }
}
