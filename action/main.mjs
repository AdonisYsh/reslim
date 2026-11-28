// action/main.mjs — the GitHub Action: runs the command on the runner's own
// Node (`runs.using: node24`, so nothing is installed and no other action is
// involved), then publishes the report: job summary, outputs, and a pull
// request comment when asked. No dependencies.
//
// The job fails with the command's exit code: 1 when a check failed, 2 when
// the inputs are wrong, 3 when the image could not be analysed. A report is
// published only when this run produced it.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError } from '../cli/acquire.mjs';
import { guardWrite } from '../cli/plan.mjs';
import { MARKDOWN_MARKER, renderMarkdown } from '../cli/render.mjs';
import { visible } from '../cli/safe-text.mjs';

const BIN = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
// A step summary holds 1 MiB, a comment 65,536 characters; both are counted generously.
const SUMMARY_LIMIT = 900_000;
const COMMENT_LIMIT = 60_000;
const COMMENT_PAGES = 10;

const input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
const flag = (name) => input(name).toLowerCase() === 'true';

// Workflow command data, escaped as the runner unescapes it.
const escapeData = (s) => visible(s, { newlines: true }).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const annotate = (kind, message) => process.stdout.write(`::${kind} title=reslim::${escapeData(message)}\n`);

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

function runCommand(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: 'inherit', windowsHide: true });
    child.on('error', () => resolve(3));
    child.on('exit', (code) => resolve(Number.isInteger(code) ? code : 3));
  });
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
async function comment(body) {
  const token = input('github-token');
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  if (!token) throw new Error('no github-token');
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  await upsertComment({ repo, number: event?.pull_request?.number, body, request: (method, path, payload) => api(method, path, token, payload) });
}

/**
 * Creates the report comment on a pull request, or replaces the one an earlier run left.
 * `request(method, path, body?)` performs one GitHub REST call and returns its JSON.
 * @returns {Promise<'created'|'updated'>}
 */
export async function upsertComment({ repo, number, body, request }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('GITHUB_REPOSITORY is not owner/name');
  if (!Number.isInteger(number)) throw new Error('the event has no pull request number');

  // Anyone can post a comment that starts with the marker. Only one written by this token's user is
  // replaced, or, for an installation token (which has no user), one written by a bot.
  const viewer = await request('GET', '/user').then((u) => u?.login ?? null, () => null);
  const ours = (c) => typeof c?.body === 'string' && c.body.startsWith(MARKDOWN_MARKER)
    && (viewer !== null ? c.user?.login === viewer : c.user?.type === 'Bot');
  let existing = null;
  for (let page = 1; page <= COMMENT_PAGES && existing === null; page++) {
    const batch = await request('GET', `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || batch.length === 0) break;
    existing = batch.find(ours) ?? null;
    if (batch.length < 100) break;
  }
  if (existing !== null && Number.isInteger(existing.id)) {
    await request('PATCH', `/repos/${repo}/issues/comments/${existing.id}`, { body });
    return 'updated';
  }
  await request('POST', `/repos/${repo}/issues/${number}/comments`, { body });
  return 'created';
}

async function main() {
  const image = input('image');
  if (!image) {
    annotate('error', 'the `image` input is required');
    return 2;
  }
  // The checkout may hold a link where the reports go: they are written, and old ones removed, where
  // the path really leads, and not at all when that is out of the working directory.
  let reportDir;
  try {
    reportDir = await guardWrite(input('report-dir') || join(process.env.RUNNER_TEMP || process.cwd(), 'reslim'), 'report-dir');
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

  const args = [image, '--format', 'github', '--json', paths.json, '--sarif', paths.sarif];
  const dockerfile = input('dockerfile');
  if (dockerfile) {
    if (!(await isFile(dockerfile))) {
      annotate('error', `dockerfile: ${dockerfile} does not exist`);
      return 2;
    }
    args.push('--dockerfile', dockerfile);
  }
  for (const name of ['context', 'base', 'max-size', 'max-compressed-size', 'max-savings', 'ignore', 'timeout', 'fix-level']) {
    if (input(name)) args.push(`--${name}`, input(name));
  }
  if (flag('pull-base')) args.push('--pull-base');
  if (flag('fix')) args.push('--fix');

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
      annotate('warning', `baseline ${baseline} does not exist, so the size is not compared`
        + `${maxGrowth ? ' and the max-growth check did not run' : ''} (allow-missing-baseline is set)`);
    } else {
      annotate('error', `baseline ${baseline} does not exist${maxGrowth ? ', so the max-growth check cannot run' : ''}. `
        + 'Set allow-missing-baseline: true to go on without it (for example on the first run).');
      return 2;
    }
  }

  const code = await runCommand(args);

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
      ? 'the image could not be read or an input is wrong (see the log above); no check was evaluated'
      : 'the analysis failed (see the log above); no check was evaluated');
    return code;
  }

  const view = { dockerfile: report.meta?.dockerfilePath ?? 'Dockerfile', gates: report.checks ?? [], comparison: report.comparison ?? null };
  await writeFile(paths.markdown, renderMarkdown(report, view));
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, renderMarkdown(report, { ...view, maxLength: SUMMARY_LIMIT }));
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
      await comment(renderMarkdown(report, { ...view, maxLength: COMMENT_LIMIT }));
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
