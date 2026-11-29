// options.mjs — the command line: its text, its grammar and the checks every
// option gets before anything is read. Used by the supervisor (which decides
// from it what the analysis process may touch) and by the command itself.

import { RULE_ORDER } from '../engine/rules.js';
import { parseGrowth, parseSize } from './gates.mjs';

export const DEFAULT_TIMEOUT_SECONDS = 900;

export const USAGE = `reslim: measures a container image, layer by layer, and says what can come out.

Usage
  reslim <image> [options]

  <image>   an image reference (saved through docker or podman), the path of a
            \`docker save\` archive (.tar, optionally gzip'd), or - for stdin.
            A name that could be either is an image reference; write a file
            as a path (\`./name\`, \`dir/image.tar\`).

Inputs
  -f, --dockerfile <file>   the Dockerfile that built the image (default: ./Dockerfile when present).
                            Needed for line-level fixes; without it findings are listed per layer.
      --context <dir>       build context, for .dockerignore fixes (default: the Dockerfile's directory)
      --base <ref|file>     base image reference, or a file holding its \`docker image inspect\` output
                            (default: the Dockerfile's FROM, when that image is present locally)
      --pull-base           pull the base image if it is not present locally
      --engine <name>       docker, podman or nerdctl (default: whichever is installed)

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
      --ignore <rules>      comma-separated rule names to leave out, as --list-rules prints them (e.g. clean-apt-same-run)

Other
      --timeout <seconds>   give up after this long (default ${DEFAULT_TIMEOUT_SECONDS}; 0 = no limit)
      --no-hash             skip the content-hash pass (copies made by chown/chmod stay unproven)
      --list-rules          print the rule names --ignore takes
      --version, -h, --help

Exit codes: 0 all checks passed, 1 a check failed, 2 usage or input error, 3 the analysis failed,
130 or 143 when interrupted.
Sizes are decimal (MB = 1,000,000 bytes), as \`docker images\` prints them; KiB/MiB/GiB are accepted.`;

export class UsageError extends Error {}

const VALUE_FLAGS = new Set(['dockerfile', 'context', 'base', 'engine', 'format', 'json', 'markdown', 'sarif', 'max-size',
  'max-compressed-size', 'max-savings', 'baseline', 'max-growth', 'fix-level', 'fix-output', 'ignore', 'timeout']);
const OUTPUT_FILE_FLAGS = ['json', 'markdown', 'sarif', 'fix-output'];
const BOOL_FLAGS = new Set(['pull-base', 'verbose', 'no-color', 'fix', 'no-hash', 'list-rules', 'version', 'help']);
const SHORT = new Map([['f', 'dockerfile'], ['v', 'verbose'], ['h', 'help']]);


export function parseArgs(argv) {
  const o = { image: null };
  const given = new Set();
  let optionsEnded = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    let name = null;
    let value = null;
    // A bare `--` ends the options: what follows is the image, even when it begins with a dash.
    if (!optionsEnded && a === '--') {
      optionsEnded = true;
      continue;
    }
    if (optionsEnded) {
      // positional: name stays null
    } else if (a.startsWith('--')) {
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
      // A value given twice would silently keep the last one, and a gate given earlier would be dropped unnoticed.
      if (given.has(name)) throw new UsageError(`--${name} is given more than once; give it once${name === 'ignore' ? ' with a comma-separated list' : ''}`);
      given.add(name);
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

/**
 * The options of one run, checked: every value is of its kind, or a
 * `UsageError` says which is not. `--help`, `--version` and `--list-rules`
 * come back as they are; the caller answers them.
 */
export function readOptions(argv) {
  const o = parseArgs(argv);
  if (o.help || o.version || o['list-rules']) return o;
  if (o.image === null) throw new UsageError('no image given');
  for (const name of OUTPUT_FILE_FLAGS) {
    if (o[name] === '-') throw new UsageError(`--${name} - would write a file named "-"; output goes to stdout with --format (text, markdown, json, sarif or github)`);
  }
  o.format ??= 'text';
  if (!['text', 'markdown', 'json', 'sarif', 'github'].includes(o.format)) throw new UsageError(`--format: unknown format "${o.format}"`);
  o['fix-level'] ??= 'safe';
  if (!['safe', 'review'].includes(o['fix-level'])) throw new UsageError('--fix-level is safe or review');
  if (o.engine !== undefined && !['docker', 'podman', 'nerdctl'].includes(o.engine)) throw new UsageError('--engine is docker, podman or nerdctl');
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
  return o;
}
