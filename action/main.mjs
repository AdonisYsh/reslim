// action/main.mjs — the GitHub Action: runs the command on the runner's own
// Node (`runs.using: node24`, so nothing is installed and no other action is
// involved), then publishes the report: job summary, outputs, and a pull
// request comment when asked. No dependencies.
//
// The job fails with the command's exit code: 1 when a check failed, 2 when
// the inputs are wrong, 3 when the image could not be analysed. A report is
// published only when this run produced it.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli/acquire.mjs';
import { guardWrite } from '../cli/plan.mjs';
import { MARKDOWN_MARKER, renderMarkdown } from '../cli/render.mjs';
import { visible } from '../cli/safe-text.mjs';

const BIN = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
// A step summary holds 1 MiB, a comment 65,536 characters; renderMarkdown counts both in UTF-8 bytes, which is generous.
const SUMMARY_LIMIT = 900_000;
const COMMENT_LIMIT = 60_000;
const COMMENT_PAGES = 10;

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
const flag = (name) => input(name).toLowerCase() === 'true';

// The token is read once, by `takeToken`, and taken out of this process's environment: nothing this
// action starts (the command, and the container engine the command starts) needs it.
let githubToken = '';
function takeToken() {
  githubToken = input('github-token');
  for (const key of Object.keys(process.env)) if (key.toUpperCase() === 'INPUT_GITHUB-TOKEN') delete process.env[key];
}

// The runner's own credentials (its cache and artifact service, an OIDC token), which no engine command needs.
const RUNNER_SECRETS = new Set(['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN']);

/**
 * The environment the command is started with: this one without the action's inputs (the command is
 * given every input as an option) and without the runner's credentials. The rest (PATH, HOME, DOCKER_*,
 * GITHUB_*) is kept for the command and the container engine it starts.
 */
export function commandEnv(env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('INPUT_') || RUNNER_SECRETS.has(upper)) continue;
    out[key] = value;
  }
  return out;
}

// Workflow command data, escaped as the runner unescapes it.
const escapeData = (s) => visible(s, { newlines: true }).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const annotate = (kind, message) => process.stdout.write(`::${kind} title=reslim::${escapeData(message)}\n`);

/** Whether `path` is `root` or lies under it (both real paths). */
function within(path, root) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function isFile(path) {
  return stat(path).then((s) => s.isFile(), () => false);
}

async function setOutputs(values) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  let text = '';
  for (const [name, value] of Object.entries(values)) {
    // A delimiter no value can hold, so a value cannot add an output of its own.
    const delimiter = `reslim-${randomBytes(16).toString('hex')}`;
    text += `${name}<<${delimiter}\n${String(value ?? '')}\n${delimiter}\n`;
  }
  await appendFile(file, text);
}

const ERROR_CAPTURE = 64 * 1024;

/**
 * The first error line of the command's stderr: the first line that starts with `reslim:`, else the
 * first line with text. Bounded in length.
 */
export function firstErrorLine(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => l.startsWith('reslim:')) ?? lines[0] ?? '';
  return line.length > 500 ? `${line.slice(0, 500)}...` : line;
}

/** Runs the command; its stderr is passed through and the first 64 KiB of it is kept. */
function runCommand(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['inherit', 'inherit', 'pipe'], env: commandEnv(process.env), windowsHide: true });
    let captured = '';
    child.stderr.on('data', (d) => {
      process.stderr.write(d);
      if (captured.length < ERROR_CAPTURE) captured += d.toString('utf8').slice(0, ERROR_CAPTURE - captured.length);
    });
    child.on('error', () => resolve({ code: 3, error: '' }));
    child.on('exit', (code) => resolve({ code: Number.isInteger(code) ? code : 3, error: firstErrorLine(captured) }));
  });
}

/**
 * Whether this Node is older than the command's floor (22.22, 24.13, 25.3 or newer; the rule of
 * bin/reslim.mjs, which a test keeps in step). Returns the message, or null when it is new enough.
 */
export function nodeFloorMessage(version) {
  const [major, minor] = String(version).split('.').map(Number);
  const FIXED = new Map([[22, 22], [24, 13], [25, 3]]);
  if (major >= 26 || minor >= (FIXED.get(major) ?? Infinity)) return null;
  return `the runner's Node is ${version}, and reslim needs 22.22, 24.13, 25.3 or newer`;
}

async function api(method, path, token, body) {
  const base = process.env.GITHUB_API_URL || 'https://api.github.com';
  if (!base.startsWith('https://')) throw new Error('GITHUB_API_URL is not an https URL');
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'reslim',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${method} ${path.split('?')[0]}: HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

/** Posts the report on the pull request, replacing the comment an earlier run of this action left. */
async function comment(body, image) {
  const token = githubToken;
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  if (!token) throw new Error('no github-token');
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  await upsertComment({
    repo, number: event?.pull_request?.number, body, key: commentKey(process.env, image),
    request: (method, path, payload) => api(method, path, token, payload),
  });
}

// The account that posts with a workflow's GITHUB_TOKEN.
const ACTIONS_BOT = 'github-actions[bot]';
// The hidden last line of a report comment, naming the step that posted it.
const KEY_LINE = /\r?\n<!-- reslim-key: ([0-9a-f]{64}) -->\s*$/;

/**
 * The key of the step posting a report: its workflow file (else name), job and step, and the image's
 * name without its tag or digest, which tells matrix legs apart but stays the same from run to run.
 * It tells this step's report from another workflow's; it is not a secret.
 */
export function commentKey(env, image) {
  const workflow = (env.GITHUB_WORKFLOW_REF ?? '').replace(/@.*$/, '') || (env.GITHUB_WORKFLOW ?? '');
  const name = String(image ?? '').replace(/@[^@]*$/, '').replace(/:[^:/]*$/, '');
  return createHash('sha256').update(JSON.stringify([workflow, env.GITHUB_JOB ?? '', env.GITHUB_ACTION ?? '', name])).digest('hex');
}

/**
 * Whether `c` is a report comment this step may replace: it starts with the marker, it was written by
 * the token's user (`viewer`) or, for an installation token (which has no user), by the workflow bot,
 * and it carries `key` or no key at all (a report from before reports carried one).
 * Anyone can post a comment that starts with the marker, and any app's bot one with a key in it.
 */
export function isOwnComment(c, { viewer, key }) {
  if (typeof c?.body !== 'string' || !c.body.startsWith(MARKDOWN_MARKER)) return false;
  const found = KEY_LINE.exec(c.body)?.[1] ?? null;
  if (viewer !== null) return c.user?.login === viewer && (found === null || found === key);
  if (c.user?.type !== 'Bot') return false;
  // The Actions bot: its keyless comments are the ones earlier versions wrote. Another app's bot (an
  // installation token of a GitHub App, which cannot read /user) only with this step's own key.
  if (c.user?.login === ACTIONS_BOT) return found === null || found === key;
  return key !== undefined && found === key;
}

/**
 * Creates the report comment on a pull request, or replaces the one an earlier run of this step left.
 * `key` (from `commentKey`) is written into the comment as a hidden last line.
 * `request(method, path, body?)` performs one GitHub REST call and returns its JSON.
 * @returns {Promise<'created'|'updated'>}
 */
export async function upsertComment({ repo, number, body, key, request }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPOSITORY is not owner/name');
  if (!Number.isInteger(number)) throw new Error('the event has no pull request number');
  if (key !== undefined && !/^[0-9a-f]{64}$/.test(key)) throw new Error('the comment key is not a sha256 hex digest');
  const text = key === undefined ? body : `${body}${body.endsWith('\n') ? '' : '\n'}<!-- reslim-key: ${key} -->\n`;

  const viewer = await request('GET', '/user').then((u) => u?.login ?? null, () => null);
  // A comment with this key is taken over one without (the first found of either).
  let keyed = null;
  let unkeyed = null;
  for (let page = 1; page <= COMMENT_PAGES && keyed === null; page++) {
    const batch = await request('GET', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const c of batch) {
      if (!isOwnComment(c, { viewer, key }) || !Number.isInteger(c.id)) continue;
      if (KEY_LINE.test(c.body)) {
        keyed = c;
        break;
      }
      unkeyed ??= c;
    }
    if (batch.length < 100) break;
  }
  const existing = keyed ?? unkeyed;
  if (existing !== null) {
    await request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body: text });
    return 'updated';
  }
  await request('POST', `/repos/${repo}/issues/${number}/comments`, { body: text });
  return 'created';
}

async function main() {
  takeToken();
  const tooOld = nodeFloorMessage(process.versions.node);
  if (tooOld !== null) {
    annotate('error', tooOld);
    return 2;
  }
  const image = input('image');
  if (!image) {
    annotate('error', 'the `image` input is required');
    return 2;
  }
  // The checkout may hold a link where the reports go: they are written, and old ones removed, where
  // the path really leads, and not at all when that is outside the workspace and the runner's temp
  // directory (where the default is; workflows also name it as ${{ runner.temp }}/…).
  let reportDir;
  try {
    const given = input('report-dir');
    reportDir = await guardWrite(given || join(process.env.RUNNER_TEMP || process.cwd(), 'reslim'), 'report-dir');
    const allowed = [process.env.GITHUB_WORKSPACE || process.cwd(), process.env.RUNNER_TEMP]
      .filter((dir) => typeof dir === 'string' && dir !== '')
      .map((dir) => { try { return realpathSync.native(dir); } catch { return null; } })
      .filter((dir) => dir !== null);
    if (given && !allowed.some((dir) => within(reportDir, dir))) {
      throw new InputError(`report-dir ${given}: is outside the workspace and the runner's temp directory; refusing to write reports there`);
    }
    await mkdir(reportDir, { recursive: true });
    for (const name of ['report.json', 'report.md', 'report.sarif']) await guardWrite(join(reportDir, name), 'report-dir');
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    annotate('error', e.message);
    return 2;
  }
  const paths = { json: join(reportDir, 'report.json'), markdown: join(reportDir, 'report.md'), sarif: join(reportDir, 'report.sarif') };
  // A report left by an earlier step or run must not be taken for this run's.
  for (const p of Object.values(paths)) await rm(p, { force: true });

  const args = ['--format', 'github', '--json', paths.json, '--sarif', paths.sarif];
  const dockerfile = input('dockerfile');
  if (dockerfile) {
    if (!(await isFile(dockerfile))) {
      annotate('error', `dockerfile: ${dockerfile} does not exist`);
      return 2;
    }
    args.push('--dockerfile', dockerfile);
  }
  for (const name of ['context', 'base', 'max-size', 'max-compressed-size', 'max-savings', 'ignore', 'timeout', 'fix-level', 'engine']) {
    if (input(name)) args.push(`--${name}`, input(name));
  }
  if (flag('pull-base')) args.push('--pull-base');
  if (flag('fix')) args.push('--fix');

  let baselineNote = null;
  const baseline = input('baseline');
  const maxGrowth = input('max-growth');
  if (maxGrowth && !baseline) {
    annotate('error', '`max-growth` needs `baseline`: the JSON report of the image to compare against');
    return 2;
  }
  if (baseline) {
    if (await isFile(baseline)) {
      args.push('--baseline', baseline);
      if (maxGrowth) args.push('--max-growth', maxGrowth);
    } else if (flag('allow-missing-baseline')) {
      baselineNote = `no baseline report found at ${baseline}; the growth check was not run`;
      annotate('warning', `baseline ${baseline} does not exist, so the size is not compared`
        + `${maxGrowth ? ' and the max-growth check did not run' : ''} (allow-missing-baseline is set)`);
    } else {
      annotate('error', `baseline ${baseline} does not exist${maxGrowth ? ', so the max-growth check cannot run' : ''}. `
        + 'Set allow-missing-baseline: true to go on without it (for example on the first run).');
      return 2;
    }
  }

  // The image goes last, after `--`: one that begins with a dash is not read as an option.
  const { code, error } = await runCommand([...args, '--', image]);

  let report = null;
  if (code === 0 || code === 1) {
    try {
      report = JSON.parse(await readFile(paths.json, 'utf8'));
    } catch {
      report = null;
    }
  }
  // The output is the code this step returns, which is 3 when the command passed but left no report.
  const final = report === null && (code === 0 || code === 1) ? 3 : code;
  await setOutputs({ 'exit-code': final });
  if (report === null) {
    if (code === 0 || code === 1) {
      annotate('error', 'the command wrote no report; no check was evaluated');
      return 3;
    }
    annotate('error', code === 2
      ? `the image could not be read or an input is wrong${error ? `: ${error}` : ''} (see the log above); no check was evaluated`
      : 'the analysis failed (see the log above); no check was evaluated');
    return code;
  }

  const view = { dockerfile: report.meta?.dockerfilePath ?? 'Dockerfile', gates: report.checks ?? [], comparison: report.comparison ?? null };
  await writeFile(paths.markdown, renderMarkdown(report, view));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, renderMarkdown(report, { ...view, maxLength: SUMMARY_LIMIT }));
    if (baselineNote !== null) await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n> **reslim:** ${visible(baselineNote)}\n`);
  }
  await setOutputs({
    size: report.totals.contentBytes,
    'compressed-size': report.totals.compressedBytes ?? report.totals.compressedEstimateBytes ?? '',
    'safe-savings': report.headline.safeBytes,
    json: paths.json,
    markdown: paths.markdown,
    sarif: paths.sarif,
  });

  const isPullRequest = ['pull_request', 'pull_request_target'].includes(process.env.GITHUB_EVENT_NAME ?? '');
  if (flag('comment') && isPullRequest) {
    try {
      await comment(renderMarkdown(report, { ...view, maxLength: COMMENT_LIMIT }), image);
    } catch (e) {
      // A pull request from a fork has a read-only token: the report is still in the job summary.
      annotate('warning', `could not post the pull request comment (${e.message}); it needs \`pull-requests: write\``);
    }
  }
  return code;
}

// Run as the action's entry point; imported (by a test), it only offers its functions. Both sides are
// real paths: `import.meta.url` is one, `process.argv[1]` is not when the action is reached through a link.
let entry = false;
try {
  entry = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch (error) {
  annotate('error', `cannot tell whether the action was started directly: ${error?.message ?? error}`);
  process.exit(3);
}
if (entry) {
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    annotate('error', `internal error: ${error?.message ?? error}`);
    process.exitCode = 3;
  });
}
