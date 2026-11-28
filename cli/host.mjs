// host.mjs — the few things a run does outside its own inputs: start the
// container engine, and write the files the command line named.
//
// The analysis process (cli/child.mjs) has no permission for either. It asks
// the supervisor over the process channel, and the supervisor answers from its
// own plan: the engine, the image and every output path come from the command
// line, never from the request. A request can name a base image to inspect,
// and only one the run itself would ask for: the --base image, or without one an
// image a FROM of the Dockerfile names, as the supervisor reads the Dockerfile
// itself (`baseCandidates`). The answer holds only the fields of the inspect the
// analysis reads (`baseInspectFields`), never the image's Env, Labels or Cmd.
//
// What the analysis asks to write is held to what it could be if the analysis
// had not been subverted by the image or Dockerfile it reads: no output over its
// size limit, a Dockerfile fix only of the kinds reslim's fixes make to the
// Dockerfile as the supervisor reads it itself (`fixRefusal`), and a
// .dockerignore only with ignore patterns added at its end (`ignoreRefusal`).
// A refused write is an Error, not an InputError: the run ends with exit code 3.

import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDockerfile } from '../engine/dockerfile.js';
import { InputError, findEngine, inspectBase, isImageReference, readTextFile, saveImage, writeFileAtomic } from './acquire.mjs';

/**
 * @typedef {Object} Host
 * @property {() => Promise<string|null>} engine           the container engine in use, null when there is none
 * @property {() => Promise<string>} saveImage             saves the plan's image; the path of the archive
 * @property {(ref: string, platform?: string|null) => Promise<{ inspect: string|null, historyCount: number|null, warning?: string, pullWarning?: 'refused'|'failed' }|null>} inspectBase
 * @property {(kind: 'json'|'sarif'|'markdown'|'fix'|'dockerignore', text: string) => Promise<void>} write
 */

const KINDS = ['json', 'sarif', 'markdown', 'fix', 'dockerignore'];

const MiB = 1024 * 1024;
/** The most each output may hold, in bytes. A fix or .dockerignore is its input (read up to 1 MiB) and a little more. */
export const WRITE_LIMITS = Object.freeze({ json: 64 * MiB, sarif: 64 * MiB, markdown: 16 * MiB, fix: 2 * MiB, dockerignore: 2 * MiB });
/** GitHub's limit for a step's job summary (action/main.mjs renders within 900 000). */
export const SUMMARY_LIMIT = 1 * MiB;
// What the supervisor reads to check a fix against: the limits cli/main.mjs reads them with.
const SOURCE_LIMIT = 1 * MiB;

/** The text as the engine read it: no byte-order mark, LF line ends (cli/main.mjs normalizeText). */
const asRead = (text) => (text.startsWith('\ufeff') ? text.slice(1) : text).replace(/\r\n/g, '\n');

/** @returns {Host} the operations, carried out in this process */
export function localHost(plan) {
  const o = plan.options;
  let engine;
  /** @type {Promise<Set<string>>|undefined} */
  let bases;
  const host = {
    async engine() {
      if (engine === undefined) {
        engine = await findEngine(o.engine);
        if (o.engine !== undefined && engine === null) throw new InputError(`${o.engine} is not available`);
      }
      return engine;
    },
    async saveImage() {
      if (plan.image.kind !== 'ref') throw new InputError('this run has no image to save');
      const tarPath = join(plan.workdir, 'image.tar');
      await saveImage(await host.engine(), plan.image.ref, tarPath);
      return tarPath;
    },
    async inspectBase(ref, platform = null) {
      bases ??= baseCandidates(plan);
      if (!(await bases).has(baseKey(ref, platform ?? null))) {
        throw new Error(isImageReference(ref)
          ? `refused to inspect ${ref}: it is neither the --base image nor an image a FROM of the Dockerfile names${platform == null ? '' : ' with that platform'}`
          : 'refused to inspect a base image: not an image reference');
      }
      // Only the supervisor's own plan says the ref was given with --base; the child's request carries just the ref.
      const explicit = plan.baseRef != null && ref === plan.baseRef;
      const found = await inspectBase(await host.engine(), ref, { pull: Boolean(o['pull-base']), platform, explicit });
      return found === null || found.inspect === null ? found : { ...found, inspect: baseInspectFields(found.inspect) };
    },
    async write(kind, text) {
      if (typeof text !== 'string') throw new TypeError('text expected');
      const append = kind === 'markdown' && plan.outputs.markdownAppend;
      const limit = append ? SUMMARY_LIMIT : KINDS.includes(kind) ? WRITE_LIMITS[kind] : 0;
      const bytes = Buffer.byteLength(text);
      if (bytes > limit) {
        throw new Error(`refused to write the ${append ? 'job summary' : `${kind} output`}: ${bytes} bytes, over the limit of ${limit}`);
      }
      if (kind === 'dockerignore') {
        if (plan.outputs.fix === null || plan.dockerignore === null) throw new InputError('this run does not write .dockerignore');
        const current = await readTextFile(plan.dockerignore, '.dockerignore', SOURCE_LIMIT).catch((e) => {
          if (/no such file$/.test(e.message)) return '';
          throw e;
        });
        const why = ignoreRefusal(current, text);
        if (why !== null) throw new Error(`refused to write ${plan.dockerignore}: ${why}`);
        await writeFileAtomic(plan.dockerignore, text);
        return;
      }
      const path = KINDS.includes(kind) ? plan.outputs[kind] : null;
      if (!path) throw new InputError(`this run has no ${kind} output`);
      if (kind === 'fix') {
        if (!plan.dockerfile) throw new InputError('this run has no Dockerfile to fix');
        const original = await readTextFile(plan.dockerfile.path, 'Dockerfile', SOURCE_LIMIT);
        const why = fixRefusal(asRead(original), asRead(text));
        if (why !== null) throw new Error(`refused to write the fixed Dockerfile: it is not a change reslim's fixes make (${why})`);
        await writeFileAtomic(path, text);
      } else if (append) await appendFile(path, text);
      else await writeFile(path, text);
    },
  };
  return host;
}

const baseKey = (ref, platform) => JSON.stringify([ref, platform]);

/**
 * The base images the run may inspect, as `baseKey(ref, platform)`: what cli/main.mjs asks for
 * and nothing else. With --base naming an image, that image (no platform); with --base naming a
 * file, none; otherwise each image a FROM of the Dockerfile names (main asks for the one the
 * final stage starts from), with that FROM's --platform when it is literal, as main passes it.
 * The supervisor reads and parses the Dockerfile itself, as the analysis reads it; a FROM whose
 * reference keeps an ARG without a default is not a reference, so main asks for none, and the
 * report has no base boundary (BASE_BOUNDARY_UNKNOWN).
 * @returns {Promise<Set<string>>}
 */
export async function baseCandidates(plan) {
  const bases = new Set();
  if (plan.baseFile != null) return bases;
  if (plan.baseRef != null) return bases.add(baseKey(plan.baseRef, null));
  if (!plan.dockerfile) return bases;
  const text = asRead(await readTextFile(plan.dockerfile.path, 'Dockerfile', SOURCE_LIMIT));
  for (const { from } of parseDockerfile(text).stages) {
    if (from.stageRef != null || !from.raw || from.raw === 'scratch' || !isImageReference(from.raw)) continue;
    bases.add(baseKey(from.raw, from.platform && !/[$]/.test(from.platform) ? from.platform : null));
  }
  return bases;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (a) => a.map((s) => (typeof s === 'string' ? s : null));

/**
 * `docker image inspect` output cut to what engine/base-inspect.js reads: `.Id`, `.RepoTags`,
 * `.RootFS.Type`, `.RootFS.Layers` and `.Config.Shell`. The rest (Config.Env, Labels, Cmd, …)
 * often holds build secrets and never reaches the analysis. What parseBaseInspect makes of the
 * result is what it makes of the whole inspect: a value it refuses stays one it refuses.
 * @param {string} text
 * @returns {string}
 */
export function baseInspectFields(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return '';
  }
  const keep = (o) => {
    if (!isObject(o)) return null;
    const out = {};
    if (typeof o.Id === 'string') out.Id = o.Id;
    if (Array.isArray(o.RepoTags)) out.RepoTags = o.RepoTags.filter((t) => typeof t === 'string');
    if (isObject(o.RootFS)) {
      const t = o.RootFS.Type;
      out.RootFS = {
        ...(t === undefined ? {} : { Type: typeof t === 'object' ? null : t }),
        ...(o.RootFS.Layers === undefined ? {} : { Layers: Array.isArray(o.RootFS.Layers) ? strings(o.RootFS.Layers) : null }),
      };
    }
    if (isObject(o.Config) && Array.isArray(o.Config.Shell)) out.Config = { Shell: strings(o.Config.Shell) };
    return out;
  };
  return JSON.stringify(Array.isArray(raw) ? raw.map(keep) : keep(raw));
}

const OPS = {
  engine: () => [],
  saveImage: () => [],
  inspectBase: ([ref, platform]) => (typeof ref === 'string' && ref.length <= 512 && (platform == null || (typeof platform === 'string' && platform.length <= 64))
    ? [ref, platform ?? null] : null),
  write: ([kind, text]) => (KINDS.includes(kind) && typeof text === 'string' ? [kind, text] : null),
};

// The flags the engine's `sub` edits insert right after an install or build command
// (engine/rules.js: PIP_INSTALL, APT_INSTALL, GO_BUILD, DEV_SUBS, PY_INSTALLERS), as
// [the command they follow, the flag]. A new one there must be added here as well.
const INSERTED_FLAGS = [
  [String.raw`(?:pip[\d.]*|python[\d.]*[ \t]+-m[ \t]+pip)[ \t]+install`, '--no-cache-dir'],
  [String.raw`(?:apt-get|apt|aptitude)(?:[ \t]+-[^\s\\]+)*[ \t]+install`, '--no-install-recommends'],
  [String.raw`go[ \t]+build`, '-ldflags="-s -w"'],
  [String.raw`npm[ \t]+(?:ci|install|i)`, '--omit=dev'],
  [String.raw`yarn(?:[ \t]+install)?`, '--production'],
  [String.raw`pnpm[ \t]+(?:install|i)`, '--prod'],
  [String.raw`uv[ \t]+sync`, '--no-dev'],
  [String.raw`poetry[ \t]+install`, '--without dev'],
  [String.raw`pdm[ \t]+install`, '--prod'],
].map(([command, flag]) => new RegExp(String.raw`((?:^|[\s;&|(])${command})[ \t]+${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[ \t\\]|$)`, 'g'));

/** A command as it reads without the flags a fix may have added to it. */
const withoutInserted = (text) => {
  let t = text;
  for (let before = null; t !== before;) {
    before = t;
    t = INSERTED_FLAGS.reduce((u, re) => u.replace(re, '$1'), t);
  }
  return t;
};

// The commands a fix may add at the end of a RUN: removing a cache or an archive, stripping
// binaries, purging packages. Every path is an absolute, literal path: no expansion, no quoting
// beyond single quotes, so nothing in it can be a command (`literalPaths`).
const PATHS = String.raw`((?:[ \t]+(?:[\w@%+=:,./*-]|'[^']*'|\\')+)+)`;
const CLEANUPS = [
  [String.raw`apt-get[ \t]+clean`, null],
  [String.raw`rm[ \t]+-r?f${PATHS}`, { glob: true }],
  [String.raw`strip${PATHS}`, {}],
  [String.raw`find${PATHS}[ \t]+-name[ \t]+__pycache__[ \t]+-type[ \t]+d[ \t]+-prune[ \t]+-exec[ \t]+rm[ \t]+-rf[ \t]+\{\}[ \t]+\+`, { one: true, depth: 2 }],
  [String.raw`apt-get[ \t]+purge[ \t]+-y[ \t]+--auto-remove(?:[ \t]+[a-z0-9][a-z0-9+.:~-]*)+`, null],
].map(([s, paths]) => [new RegExp(`^${s}$`), paths]);

// The directories whose content a cleanup removes with a glob, `rm -rf <dir>/*` (engine/rules.js:
// cleanApt, cleanApk, cleanRpm with the rpm-cache paths of engine/junk.js, and DOC_ROOTS for
// removeDocs). Any other unquoted `*` is refused. A new one there must be added here as well.
export const CLEANUP_GLOB_DIRS = Object.freeze([
  'var/lib/apt/lists', 'etc/apk/cache', 'var/cache/apk',
  'var/cache/dnf', 'var/cache/yum', 'var/cache/libdnf5', 'var/cache/zypp', 'var/cache/PackageKit',
  'usr/local/share/locale', 'usr/local/share/doc', 'usr/local/share/info', 'usr/local/share/man',
  'usr/share/doc-base', 'usr/share/gtk-doc', 'usr/share/lintian', 'usr/share/locale', 'usr/share/help', 'usr/share/info',
  'usr/share/i18n', 'usr/share/doc', 'usr/share/man', 'usr/local/man',
]);

/**
 * True when `text` (the words after the command) is one or more absolute literal paths, each with
 * at least `depth` names after the `/` and no `.`, `..` or empty name: `/` alone, `//` or `/x/..`
 * is not one. An unquoted `*` is allowed (`glob`) only as `<dir>/*` for a dir of CLEANUP_GLOB_DIRS;
 * `?` and `[` never stand unquoted (PATHS has no room for them), and inside single quotes nothing
 * is a pattern. `one`: exactly one path.
 */
function literalPaths(text, { glob = false, one = false, depth = 1 } = {}) {
  const ws = text.match(/(?:[\w@%+=:,./*-]|'[^']*'|\\')+/g) ?? [];
  if (ws.length === 0 || (one && ws.length > 1)) return false;
  return ws.every((w) => {
    let path = '';
    const stars = [];
    for (const [piece] of w.matchAll(/'[^']*'|\\'|[^'\\]+/g)) {
      if (piece === "\\'") path += "'";
      else if (piece.startsWith("'")) path += piece.slice(1, -1);
      else {
        for (let k = piece.indexOf('*'); k >= 0; k = piece.indexOf('*', k + 1)) stars.push(path.length + k);
        path += piece;
      }
    }
    if (!path.startsWith('/')) return false;
    const names = path.slice(1).split('/');
    if (names.some((n) => n === '' || n === '.' || n === '..')) return false;
    if (stars.length === 0) return names.length >= depth;
    return glob && stars.length === 1 && stars[0] === path.length - 1 && names[names.length - 1] === '*'
      && CLEANUP_GLOB_DIRS.includes(names.slice(0, -1).join('/'));
  });
}

/** True when `text` is a command a fix may add at the end of a RUN. */
const isCleanup = (text) => CLEANUPS.some(([re, paths]) => {
  const m = re.exec(text);
  return m !== null && (paths === null || literalPaths(m[1], paths));
});

// The caches the cache-mount fix mounts (engine/rules.js cacheMount, cacheRoots, CACHE_MARKERS):
// a directory whose path ends in one of these, or one directory right under /tmp or /var/tmp.
// A new marker there must be added here as well.
export const CACHE_MARKERS = Object.freeze(['go/pkg/mod/cache/download', '.local/share/pnpm/store', '.gradle/wrapper/dists', '.cache/go-build',
  '.cache/composer', '.cache/pypoetry', '.cargo/registry', '.composer/cache', '.gradle/caches', '.m2/repository',
  '.cache/ccache', '.cache/yarn', '.cache/pnpm', '.cache/pipx', '.yarn/cache', '.pnpm-store', '.cache/pip', '.cache/uv',
  '.cargo/git', '.ccache', '.npm']);
// A cache mount a fix may add to a RUN. No comma: nothing else (`from=`, `source=`, `id=`) comes with it.
const CACHE_TARGET = new RegExp(String.raw`^type=cache,target=/(?:(?:[\w.-]+/)*(?:${CACHE_MARKERS.map((m) => m.replace(/\./g, '\\.')).join('|')})|(?:var/)?tmp/[\w.-]+)$`);
const isCacheMount = (m) => CACHE_TARGET.test(m) && !m.slice(m.indexOf('=/') + 2).split('/').some((n) => n === '.' || n === '..');
// The options a fix drops from a recursive chown or chmod it reduces to the COPY's targets.
const CHOWN_OPTION = /^(?:-[Rfhvc]+|--recursive)$/;
const ARCHIVE = /\.(?:tar|t?gz|tbz2?|bz2|t?xz|zst|tzst|lz4|lzma|zip)$/i;

const editableRun = (ins) => ins.keyword === 'RUN' && ins.form === 'shell' && Array.isArray(ins.commands)
  && ins.commands.length > 0 && ins.heredocs.length === 0 && !ins.raw.includes('\r');
const otherFlags = (ins) => JSON.stringify(Object.entries(ins.flags ?? {}).filter(([k]) => k !== 'mount').sort(([a], [b]) => (a < b ? -1 : 1)));
const mounts = (ins) => (typeof ins.flags?.mount === 'string' ? ins.flags.mount.split('\n') : []);
const words = (text) => text.split(/[ \t]+/).filter((w) => w !== '');

/**
 * Why `next` is not a Dockerfile reslim's `--fix` could have made from `original`, or null.
 *
 * The fixes only ever: add a cleanup command (CLEANUPS) at the end of a RUN; add a flag from
 * INSERTED_FLAGS after an install or build command; add a cache mount to a RUN; join consecutive
 * RUNs of one stage with `&&`; reduce a recursive chown/chmod RUN to its owner and targets while
 * the COPY it followed gets `--chown`/`--chmod` with that same owner or mode; and copy a dependency
 * manifest ahead of a `COPY . <dest>` that then moves below the install. Every instruction of
 * `original` is still there, in order. Anything else (a new instruction, command, source, URL,
 * stage, directive or flag) is refused. Both texts are parsed with the engine's parser, which
 * only reads the string it is given.
 * @param {string} original  LF line ends, no byte-order mark
 * @param {string} next      the same
 * @returns {string|null}
 */
export function fixRefusal(original, next) {
  const om = parseDockerfile(original);
  const nm = parseDockerfile(next);
  const O = om.instructions;
  const N = nm.instructions;
  if (O.length === 0 || N.length === 0) return 'there is no instruction to fix';
  // No new parse issue of any kind: where the parser is unsure (a bare repeated flag, a split it
  // gave up on), what it reads is no proof of what a builder reads.
  const issues = (m) => m.issues.reduce((c, x) => c.set(x.code, (c.get(x.code) ?? 0) + 1), new Map());
  const had = issues(om);
  for (const [code, count] of issues(nm)) if (count > (had.get(code) ?? 0)) return `it has a parse issue the Dockerfile does not have (${code})`;
  if (nm.escapeChar !== om.escapeChar) return 'it changes the escape character';
  const oLines = original.split('\n');
  const nLines = next.split('\n');
  // The parser directives (syntax, escape, check) and anything else before the first instruction stay as they were.
  if (nLines.slice(0, N[0].lineStart - 1).join('\n') !== oLines.slice(0, O[0].lineStart - 1).join('\n')) {
    return 'it changes the lines before the first instruction';
  }
  // A line outside every instruction (a comment, or what the parser could not read) is one the Dockerfile has outside its instructions too.
  const outside = (m, lines) => {
    const covered = new Array(lines.length + 1).fill(false);
    for (const ins of m.instructions) for (let l = ins.lineStart; l <= ins.lineEnd; l++) covered[l] = true;
    return lines.map((line, k) => (covered[k + 1] || line.trim() === '' ? null : line));
  };
  const known = new Set(oLines);
  const loose = new Set(outside(om, oLines));
  const nOutside = outside(nm, nLines);
  for (let l = 1; l <= nLines.length; l++) {
    const line = nLines[l - 1];
    if (/[\0-\x08\x0b-\x1f\x7f]/.test(line) && !known.has(line)) return `line ${l} holds a control character`;
    if (nOutside[l - 1] !== null && !loose.has(line)) return `line ${l} is not from the Dockerfile`;
  }

  // Owners and modes the Dockerfile's own chown/chmod commands name: the only values a new COPY flag may take.
  const owners = new Set();
  for (const ins of O) {
    for (const c of ins.commands ?? []) {
      if (c.program !== 'chown' && c.program !== 'chmod') continue;
      const w = words(c.text).slice(1).find((x) => !x.startsWith('-'));
      if (w !== undefined) owners.add(`${c.program}=${w}`);
    }
  }

  let j = 0;
  let i = 0;
  while (i < N.length) {
    const n = N[i];
    const o = O[j];
    if (o === undefined) return `line ${n.lineStart}: an instruction the Dockerfile does not have`;
    if (n.raw === o.raw && n.keyword === o.keyword) {
      i++;
      j++;
      continue;
    }
    if (flagged(o, n, owners)) {
      i++;
      j++;
      continue;
    }
    const end = n.keyword === 'RUN' ? runOf(O, j, n) : null;
    if (end !== null) {
      i++;
      j = end;
      continue;
    }
    const moved = reordered(O, j, N, i);
    if (moved !== null) {
      i += moved + 2;
      j += moved + 1;
      continue;
    }
    return `line ${n.lineStart}: ${n.keyword} is not a change a fix makes to the instruction on line ${o.lineStart}`;
  }
  if (j !== O.length) return `the instruction on line ${O[j].lineStart} is gone`;
  return null;
}

/** True when `n` is the COPY/ADD `o` with an added `--chown`/`--chmod` that a chown/chmod of the Dockerfile names. */
function flagged(o, n, owners) {
  if ((o.keyword !== 'COPY' && o.keyword !== 'ADD') || n.keyword !== o.keyword) return false;
  if (o.heredocs.length > 0 || n.heredocs.length > 0 || n.args !== o.args) return false;
  const of = o.flags ?? {};
  const nf = n.flags ?? {};
  if (Object.keys(of).some((k) => nf[k] !== of[k])) return false;
  const added = Object.keys(nf).filter((k) => !Object.hasOwn(of, k));
  return added.length > 0 && added.every((k) => (k === 'chown' || k === 'chmod') && owners.has(`${k}=${nf[k]}`));
}

/**
 * The index after the last of the RUNs O[j..] that `n` is made of (each one's commands, as they
 * were or with an inserted flag, then cleanups), or null when it is not made so.
 */
function runOf(O, j, n) {
  if (!editableRun(n) || !editableRun(O[j])) return null;
  const nc = n.commands;
  const seen = new Map();
  const member = (k, p) => {
    const key = `${k}/${p}`;
    if (seen.has(key)) return seen.get(key);
    seen.set(key, null);
    const o = O[k];
    if (!o || !editableRun(o) || o.stage !== O[j].stage || p >= nc.length) return null;
    if (nc[p].joiner !== (k === j ? null : '&&')) return null;
    const starts = [];
    if (o.commands.every((c, t) => nc[p + t] !== undefined && (t === 0 || nc[p + t].joiner === c.joiner)
      && withoutInserted(nc[p + t].text) === withoutInserted(c.text))) starts.push(p + o.commands.length);
    // A recursive chown/chmod reduced to `chown <owner> <targets>` (copy-chown).
    if (o.commands.length === 1 && (o.commands[0].program === 'chown' || o.commands[0].program === 'chmod')) {
      const kept = words(o.commands[0].text).filter((w) => !CHOWN_OPTION.test(w));
      if (words(nc[p].text).join(' ') === kept.join(' ')) starts.push(p + 1);
    }
    for (let q of starts) {
      for (;;) {
        if (q === nc.length) {
          seen.set(key, k + 1);
          return k + 1;
        }
        const more = member(k + 1, q);
        if (more !== null) {
          seen.set(key, more);
          return more;
        }
        if (nc[q].joiner !== '&&' || !isCleanup(nc[q].text)) break;
        q++;
      }
    }
    return null;
  };
  const end = member(j, 0);
  if (end === null) return null;
  const members = O.slice(j, end);
  if (members.length === 1 ? otherFlags(n) !== otherFlags(members[0])
    : members.some((m) => otherFlags(m) !== '[]') || otherFlags(n) !== '[]') return null;
  const had = new Set(members.flatMap(mounts));
  const has = new Set(mounts(n));
  if ([...had].some((m) => !has.has(m)) || [...has].some((m) => !had.has(m) && !isCacheMount(m))) return null;
  return end;
}

/**
 * The manifest copy (reorder-instructions): N[i] copies a few named files from the context to
 * the destination of `COPY . <dest>` (O[j]), the instructions after it follow unchanged and
 * O[j] itself comes after them. The number of instructions in between, or null.
 */
function reordered(O, j, N, i) {
  const x = O[j];
  const n = N[i];
  if ((x.keyword !== 'COPY' && x.keyword !== 'ADD') || n.keyword !== x.keyword) return null;
  if (x.heredocs.length > 0 || n.heredocs.length > 0 || x.args.trim().startsWith('[') || x.flags?.from !== undefined) return null;
  if (JSON.stringify(n.flags ?? {}) !== JSON.stringify(x.flags ?? {})) return null;
  const xw = words(x.args);
  const nw = words(n.args);
  if (xw.length < 2 || !xw.slice(0, -1).some((s) => s === '.' || s === './' || s === '*')) return null;
  const dest = xw[xw.length - 1];
  if (nw.length < 2 || nw[nw.length - 1] !== (dest.endsWith('/') ? dest : `${dest}/`)) return null;
  const sources = nw.slice(0, -1);
  if (sources.some((s) => !/^\w[\w./-]*$/.test(s) || s.split('/').includes('..') || (x.keyword === 'ADD' && ARCHIVE.test(s)))) return null;
  let m = 0;
  while (N[i + 1 + m] !== undefined && O[j + 1 + m] !== undefined && N[i + 1 + m].raw === O[j + 1 + m].raw
    && O[j + 1 + m].keyword !== 'FROM' && O[j + 1 + m].keyword !== 'COPY' && O[j + 1 + m].keyword !== 'ADD') {
    m++;
    if (N[i + 1 + m]?.raw === x.raw && O[j + m].keyword === 'RUN') return m;
  }
  return null;
}

/**
 * Why `next` is not `current` with ignore patterns added at its end, or null. A pattern
 * only leaves files out of the build context; a `!` line would bring some back in.
 */
export function ignoreRefusal(current, next) {
  if (!next.startsWith(current)) return 'it changes what the file already holds';
  let rest = next.slice(current.length);
  if (current !== '' && !current.endsWith('\n')) {
    if (!/^\r?\n/.test(rest)) return 'it does not start the new lines on a line of their own';
    rest = rest.replace(/^\r?\n/, '');
  }
  if (rest === '' || !rest.endsWith('\n')) return 'it adds no whole line';
  for (const line of rest.replace(/\r?\n$/, '').split(/\r?\n/)) {
    if (line.trim() === '' || /[\0-\x1f\x7f]/.test(line) || line.length > 4096) return 'it adds a line that is not a pattern';
    if (line.trim().startsWith('!')) return 'it adds an exception (!) that brings files back into the build context';
  }
  return null;
}

/** Answers the analysis process's requests with `host`. Anything that is not a known request is refused. */
export function serve(child, host) {
  child.on('message', (m) => {
    const id = m?.id;
    const reply = (body) => {
      if (child.connected) child.send({ id, ...body }, () => {});
    };
    const args = Object.hasOwn(OPS, m?.op) && Array.isArray(m.args) ? OPS[m.op](m.args) : null;
    if (!Number.isInteger(id) || args === null) {
      reply({ ok: false, message: 'request refused' });
      return;
    }
    host[m.op](...args).then(
      (value) => reply({ ok: true, value: value ?? null }),
      (e) => reply({ ok: false, input: e instanceof InputError, message: String(e?.message ?? e) }),
    );
  });
}

/** @returns {Host} the operations, asked of the supervisor over the process channel */
export function remoteHost() {
  const waiting = new Map();
  let next = 1;
  process.on('message', (m) => {
    const w = waiting.get(m?.id);
    if (!w) return;
    waiting.delete(m.id);
    if (waiting.size === 0) process.channel?.unref();
    if (m.ok) w.resolve(m.value);
    else w.reject(m.input ? new InputError(m.message) : new Error(m.message));
  });
  // The channel alone must not keep the process alive once the work is done.
  process.channel?.unref();
  const ask = (op) => (...args) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    process.channel?.ref();
    process.send({ id, op, args }, (e) => {
      if (e) {
        waiting.delete(id);
        reject(e);
      }
    });
  });
  return { engine: ask('engine'), saveImage: ask('saveImage'), inspectBase: ask('inspectBase'), write: ask('write') };
}
