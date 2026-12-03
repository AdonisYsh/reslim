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
// Dockerfile as the supervisor reads it itself (`fixRefusal`), a .dockerignore
// only with the patterns a fix adds at its end (`ignoreRefusal`), and each
// output at most once a run. A refused write is an Error, not an InputError:
// the run ends with exit code 3. A fix or .dockerignore refused for its text
// (`RefusedEdit`) is the exception: the run made it itself, and cli/main.mjs ends
// the run without it, with a FIX_REFUSED warning. The fix and the .dockerignore can each be checked
// once without being written (`check`), so that neither is written unless both
// pass. Every output path is written as the plan resolved it, never through a
// symbolic link put there since.

import { constants as fsConstants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDockerfile } from '../engine/dockerfile.js';
import { nameMatcher, pathMatcher } from '../engine/path-glob.js';
import { installCommand, runSegments, unpackedArgs } from '../engine/shell-words.js';
import { InputError, findEngine, inspectBase, isImageReference, readTextFile, saveImage, writeFileAtomic } from './acquire.mjs';

/**
 * @typedef {Object} Host
 * @property {() => Promise<string|null>} engine           the container engine in use, null when there is none
 * @property {() => Promise<string>} saveImage             saves the plan's image; the path of the archive
 * @property {(ref: string, platform?: string|null) => Promise<{ inspect: string|null, historyCount: number|null, warning?: string, pullWarning?: 'refused'|'failed' }|null>} inspectBase
 * @property {(kind: 'json'|'sarif'|'markdown'|'fix'|'dockerignore', text: string) => Promise<void>} write
 * @property {(kind: 'fix'|'dockerignore', text: string) => Promise<void>} check   the checks of `write`, without writing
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

/**
 * A fix or .dockerignore refused for its text: over its size limit, or not what `fixRefusal` or
 * `ignoreRefusal` lets through. Nothing was written; cli/main.mjs reports it (FIX_REFUSED) and the
 * run goes on. Any other refusal or failure of a write stays an Error.
 */
export class RefusedEdit extends Error {
  constructor(message) {
    super(message);
    this.name = 'RefusedEdit';
  }
}

/** @returns {Host} the operations, carried out in this process */
export function localHost(plan) {
  const o = plan.options;
  let engine;
  /** @type {Promise<Set<string>>|undefined} */
  let bases;
  // cli/main.mjs writes each output once: a second request of a kind is refused, whatever came of
  // the first, and the job summary never grows past SUMMARY_LIMIT in one run.
  const asked = new Set();
  const checked = new Set();
  let summaryBytes = 0;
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
    // The checks a write of the fix or .dockerignore makes, without the write: cli/main.mjs asks
    // for both before it writes either, so a refused Dockerfile never leaves .dockerignore changed.
    async check(kind, text) {
      if (typeof text !== 'string') throw new TypeError('text expected');
      if (kind !== 'fix' && kind !== 'dockerignore') throw new Error('refused to check: only the fix and .dockerignore are checked');
      if (checked.has(kind)) throw new Error(`refused to check the ${kind} output a second time`);
      checked.add(kind);
      await vetEdit(kind, text);
    },
    async write(kind, text) {
      if (typeof text !== 'string') throw new TypeError('text expected');
      if (typeof kind !== 'string' || !KINDS.includes(kind)) throw new Error('refused to write: not an output kind');
      if (asked.has(kind)) throw new Error(`refused to write the ${kind} output a second time`);
      asked.add(kind);
      if (kind === 'fix' || kind === 'dockerignore') {
        // The plan resolved the path to where the file really is: a link there now is never followed.
        await writeFileAtomic(await notLink(await vetEdit(kind, text)), text, { follow: false });
        return;
      }
      const append = kind === 'markdown' && plan.outputs.markdownAppend;
      const limit = append ? SUMMARY_LIMIT : WRITE_LIMITS[kind];
      const bytes = Buffer.byteLength(text);
      if (bytes > limit) {
        throw new Error(`refused to write the ${append ? 'job summary' : `${kind} output`}: ${bytes} bytes, over the limit of ${limit}`);
      }
      if (append) {
        if (summaryBytes + bytes > SUMMARY_LIMIT) {
          throw new Error(`refused to write the job summary: ${summaryBytes + bytes} bytes in this run, over the limit of ${SUMMARY_LIMIT}`);
        }
        summaryBytes += bytes;
      }
      const path = plan.outputs[kind];
      if (!path) throw new InputError(`this run has no ${kind} output`);
      await writeOwn(path, text, append);
    },
  };
  /**
   * Refuses `text` as the fix or .dockerignore unless it passes the checks of `fixRefusal` or
   * `ignoreRefusal` against the file as it is now.
   * @returns {Promise<string>} the path to write it to
   */
  const vetEdit = async (kind, text) => {
    const bytes = Buffer.byteLength(text);
    if (bytes > WRITE_LIMITS[kind]) throw new RefusedEdit(`refused to write the ${kind} output: ${bytes} bytes, over the limit of ${WRITE_LIMITS[kind]}`);
    if (kind === 'dockerignore') {
      if (plan.outputs.fix === null || plan.dockerignore === null) throw new InputError('this run does not write .dockerignore');
      const current = await readTextFile(plan.dockerignore, '.dockerignore', SOURCE_LIMIT).catch((e) => {
        if (/no such file$/.test(e.message)) return '';
        throw e;
      });
      const why = ignoreRefusal(current, text);
      if (why !== null) throw new RefusedEdit(`refused to write ${plan.dockerignore}: ${why}`);
      return plan.dockerignore;
    }
    if (!plan.outputs.fix) throw new InputError('this run has no fix output');
    if (!plan.dockerfile) throw new InputError('this run has no Dockerfile to fix');
    const original = await readTextFile(plan.dockerfile.path, 'Dockerfile', SOURCE_LIMIT);
    const why = fixRefusal(asRead(original), asRead(text));
    if (why !== null) throw new RefusedEdit(`refused to write the fixed Dockerfile: it is not a change reslim's fixes make (${why})`);
    return plan.outputs.fix;
  };
  return host;
}

// O_NOFOLLOW is not there on Windows: there the lstat of `notLink` is the only check.
const NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/**
 * The plan's output path, which the plan resolved to where the file really is, so a symbolic link
 * there now was put there since (by the build, or anything else that writes in the working
 * directory meanwhile). Writing through it could write anywhere: refused.
 */
async function notLink(path) {
  if (await lstat(path).then((s) => s.isSymbolicLink(), () => false)) {
    throw new Error(`refused to write ${path}: it has become a symbolic link since the run started`);
  }
  return path;
}

/** Writes (or adds to) a report file, never through a symbolic link put at its path since the plan was made. */
async function writeOwn(path, text, append) {
  await notLink(path);
  let fh;
  try {
    fh = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | (append ? fsConstants.O_APPEND : fsConstants.O_TRUNC) | NOFOLLOW, 0o666);
  } catch (e) {
    if (e?.code === 'ELOOP') throw new Error(`refused to write ${path}: it has become a symbolic link since the run started`);
    throw e;
  }
  try {
    await fh.writeFile(text);
  } finally {
    await fh.close();
  }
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
  write: ([kind, text]) => (typeof kind === 'string' && KINDS.includes(kind) && typeof text === 'string' ? [kind, text] : null),
  check: ([kind, text]) => ((kind === 'fix' || kind === 'dockerignore') && typeof text === 'string' ? [kind, text] : null),
};

// The flags the engine's `sub` edits insert right after an install or build command
// (engine/rules.js: PIP_INSTALL, APT_INSTALL, GO_BUILD, DEV_SUBS, PY_INSTALLERS), as
// [the command they follow, the flag, a word of the command that may come after the flag].
// A new one there must be added here as well.
const INSERTED = [
  [String.raw`(?:pip[\d.]*|python[\d.]*[ \t]+-m[ \t]+pip)[ \t]+install`, '--no-cache-dir'],
  [String.raw`(?:apt-get|apt|aptitude)(?:[ \t]+-[^\s\\]+)*[ \t]+install`, '--no-install-recommends'],
  [String.raw`go[ \t]+build`, '-ldflags="-s -w"'],
  [String.raw`npm[ \t]+(?:ci|install|i)`, '--omit=dev'],
  // `yarn` and `yarn install` both take the flag: `yarn --production install` is `yarn install` once it is dropped.
  ['yarn', '--production', 'install'],
  [String.raw`pnpm[ \t]+(?:install|i)`, '--prod'],
  [String.raw`uv[ \t]+sync`, '--no-dev'],
  [String.raw`poetry[ \t]+install`, '--without dev'],
  [String.raw`pdm[ \t]+install`, '--prod'],
].map(([command, flag, tail]) => {
  // As DEV_SUBS: only where nothing but the tail and options without a separate value follow.
  const end = tail === undefined ? '' : String.raw`(?=(?:[ \t]+--[\w-]+(?:=[^\s;&|\\]+)?)*[ \t\\]*(?:$|&&|;|\|\|))`;
  const flags = String.raw`(?:[ \t]+${flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[ \t\\]|$))`;
  return {
    flag,
    strip: tail === undefined
      ? [new RegExp(String.raw`((?:^|[\s;&|(])${command})${flags}+`, 'g'), '$1']
      : [new RegExp(String.raw`((?:^|[\s;&|(])${command})${flags}*(?:([ \t]+${tail})${flags}*)?${end}`, 'g'), '$1$2'],
    // Every occurrence of the command, with the run of its flags that follows it (none or more).
    each: new RegExp(String.raw`(?:^|[\s;&|(])${command}${flags}*${tail === undefined ? '' : String.raw`(?:[ \t]+${tail}${flags}*)?`}${end}`, 'g'),
  };
});
const INSERTED_FLAGS = INSERTED.map((x) => x.strip);

/**
 * A command as it reads without the flags a fix may have added to it: each command's run of its
 * inserted flags goes in one pass, in one replace per command. Dropping a flag never makes
 * another command out of the words around it, so nothing is left for a second pass (a pass to a
 * fixpoint, one flag at a time, was quadratic in the number of flags).
 */
const withoutInserted = (text) => INSERTED_FLAGS.reduce((t, [re, keep]) => t.replace(re, keep), text);

/**
 * True when `next`, a command that reads as `prev` without its inserted flags, carries at least
 * the inserted flags `prev` has, at each occurrence of each command: the fixes only add these
 * flags, so `pip install --no-cache-dir` that turns into `pip install` is no fix. Linear: one
 * scan per command, and each flag run is counted once.
 */
const keepsInserted = (next, prev) => INSERTED.every(({ each, flag }) => {
  const count = (text) => Array.from(text.matchAll(each), (m) => m[0].split(flag).length - 1);
  const had = count(prev);
  const has = count(next);
  return has.length === had.length && had.every((c, t) => has[t] >= c);
});

// The commands a fix may add at the end of a RUN, each only with the operands its rule writes
// (engine/rules.js): `apt-get clean`; `rm -rf` of a cache, an emptied package or doc directory or
// the version-control metadata of a RUN that clones; `rm -f` of an archive the same RUN unpacks;
// `strip` of binaries; `find <dir> … __pycache__ …`; `apt-get purge` of the compiler toolchain
// packages the same RUN installs. Every path is an absolute, literal path: no expansion, no quoting
// beyond single quotes, so nothing in it can be a command (`literalPaths`). Each check gets the words after the command and the RUN of the
// Dockerfile the command was added to.
const PATHS = String.raw`((?:[ \t]+(?:[\w@%+=:,./*-]|'[^']*'|\\')+)+)`;
const CLEANUPS = [
  [String.raw`apt-get[ \t]+clean()`, () => true],
  [String.raw`rm[ \t]+-rf${PATHS}`, (text, o) => {
    const ps = literalPaths(text);
    if (ps === null) return false;
    const clone = clones(o);
    return ps.every((p) => removableDir(p, clone)) && docOperands(ps) && vcsOperands(ps);
  }],
  [String.raw`rm[ \t]+-f${PATHS}`, (text, o) => literalPaths(text)?.every((p) => !p.star && isArchive(p.path) && unpacked(o).has(p.path)) ?? false],
  [String.raw`strip${PATHS}`, (text, o) => {
    const ps = literalPaths(text);
    if (ps === null || ps.length > STRIP_OPERANDS || new Set(ps.map((p) => p.path)).size !== ps.length || goBuilds(o)) return false;
    return ps.every((p) => strippable(p) && !NEVER_STRIPPED.test(p.names[p.names.length - 1]));
  }],
  [String.raw`find${PATHS}[ \t]+-name[ \t]+__pycache__[ \t]+-type[ \t]+d[ \t]+-prune[ \t]+-exec[ \t]+rm[ \t]+-rf[ \t]+\{\}[ \t]+\+`,
    (text) => {
      const ps = literalPaths(text);
      return ps !== null && ps.length === 1 && !ps[0].star && ps[0].names.length >= 2 && !neverJunkUnder(ps[0].names);
    }],
  [String.raw`apt-get[ \t]+purge[ \t]+-y[ \t]+--auto-remove((?:[ \t]+[a-z0-9][a-z0-9+.:~-]*)+)`, (text, o) => {
    // A name is compared without its `:<arch>` (engine/shell-words.js installCommand drops it from what an install names).
    const names = words(text).map(withoutArch);
    const installed = new Set([...aptInstalled(o)].map(withoutArch));
    return new Set(names).size === names.length && names.every((n) => installed.has(n) && toolchainPackage(n));
  }],
].map(([s, check]) => [new RegExp(`^${s}$`), check]);

// The paths engine/junk.js never takes for junk (its NEVER list): no rule removes or strips
// anything there. A change there must be made here as well.
export const NEVER_JUNK = Object.freeze(['usr/lib/locale/**', 'usr/share/zoneinfo/**', 'usr/share/ca-certificates/**', 'etc/**',
  'usr/share/python-wheels/**', '**/ensurepip/_bundled/**', '**/*.jar', '**/*.zip', '**/*.egg-info/**',
  '**/*.dist-info/**', '**/node_modules/**/package.json', 'usr/share/terminfo/**', 'lib/apk/db/**',
  'var/lib/dpkg/**', 'var/lib/apt/extended_states', 'usr/lib/*/gconv/**', 'usr/share/misc/magic*',
  'usr/share/mime/**', 'usr/share/fonts/**', 'lib/modules/**', 'usr/share/common-licenses/**']);
const neverJunk = pathMatcher(NEVER_JUNK);
/** True when no file below the directory `names` can be junk. */
const neverJunkUnder = (names) => neverJunk(`${names.join('/')}/f`);

// The caches engine/junk.js finds right under /tmp, by category ('pip-cache', 'npm-cache',
// 'build-cache' rows `tmp/<name>/**`): with no cache marker in their path, engine/rules.js
// cacheRoots takes the directory under /tmp for the cache. A change there must be made here as well.
export const TMP_CACHES = Object.freeze({
  'pip-cache': Object.freeze(['tmp/pip-*']),
  'npm-cache': Object.freeze(['tmp/node-compile-cache', 'tmp/npm-*', 'tmp/yarn-*']),
  'build-cache': Object.freeze(['tmp/go-build*']),
});
// pip-no-cache-dir and cache-mount remove any of them; cache-mount mounts only its own categories'.
const tmpCacheRemoved = pathMatcher(Object.values(TMP_CACHES).flat());
const tmpCacheMounted = pathMatcher([...TMP_CACHES['npm-cache'], ...TMP_CACHES['build-cache']]);

// Version-control metadata (engine/rules.js dockerignoreGit): removed after a clone as a directory
// of exactly one of these names (`/bin/evil.git` is no metadata), kept out of the context as `**/<name>`.
export const VCS_DIRS = Object.freeze(['.git', '.svn', '.hg', '.bzr']);
/** The lines a fix adds to .dockerignore, and nothing else. */
export const IGNORE_LINES = Object.freeze(VCS_DIRS.map((k) => `**/${k}`));

// The archives engine/junk.js finds ('source-archives'), which a fix removes only when a command
// of the same RUN that unpacks it (unpackedArgs, shared with engine/rules.js) names it. A change there must be made here as well.
export const ARCHIVE_SUFFIXES = Object.freeze(['.tar', '.tar.gz', '.tgz', '.tar.xz', '.txz', '.tar.bz2', '.tbz2', '.tar.zst',
  '.deb', '.rpm', '.apk', '.whl', '.gem', '.crate']);
const isArchive = (path) => ARCHIVE_SUFFIXES.some((s) => path.endsWith(s));

// The directories right under / (and the other usual ones): `strip` of a directory is no binary.
const SYSTEM_DIRS = new Set(['bin', 'boot', 'dev', 'etc', 'home', 'lib', 'lib32', 'lib64', 'libx32', 'media', 'mnt', 'opt', 'proc',
  'root', 'run', 'sbin', 'srv', 'sys', 'tmp', 'usr', 'var']);

// The logs a package manager writes, which a fix removes by name in the RUN that ran it
// (engine/rules.js PACKAGE_LOGS). A change there must be made here as well.
export const PACKAGE_LOGS = Object.freeze({
  apt: /^var\/log\/(?:apt\/[^/]+|dpkg\.log|alternatives\.log)$/,
  apk: /^var\/log\/apk\.log$/,
  rpm: /^var\/log\/(?:dnf[\w.-]*\.log|yum\.log)$/,
});
const isPackageLog = (names) => Object.values(PACKAGE_LOGS).some((re) => re.test(names.join('/')));

/** True when the path `names` names a cache directory: one ending in a marker. */
const atMarker = (names) => {
  const path = names.join('/');
  return CACHE_MARKERS.some((m) => path === m || path.endsWith(`/${m}`));
};

/**
 * One `rm -rf` operand a rule writes: a glob of CLEANUP_GLOB_DIRS, a path below a DOC_ROOTS
 * directory (what one RUN added there), a cache, version-control metadata (a directory named
 * exactly one of VCS_DIRS) when the RUN clones (`clone`), or a package manager's log. Nothing
 * junk.js never takes for junk.
 *
 * Below the documentation directories the rule removes only what the RUN's own layer added there
 * (engine/rules.js docRemoval), which only the image shows: the supervisor cannot tell
 * `/usr/share/doc/<a package of the base image>` from one the RUN installed. The shape stays held
 * (below a root, at most DOC_OPERANDS, none inside another); which ones is the residual. The same
 * goes for metadata: the rule removes what the clone's layer holds, wherever the clone put it, so
 * the path is not tied to the clone's destination; a RUN with no clone has none removed.
 */
function removableDir(p, clone) {
  const dir = p.star ? p.names.slice(0, -1) : p.names;
  if (neverJunkUnder(dir)) return false;
  if (p.star) return CLEANUP_GLOB_DIRS.includes(dir.join('/'));
  const path = p.names.join('/');
  if (docRootOf(p) !== undefined) return true;
  return atMarker(p.names) || tmpCacheRemoved(path) || (clone && isVcsDir(p)) || isPackageLog(p.names);
}

const isVcsDir = (p) => !p.star && VCS_DIRS.includes(p.names[p.names.length - 1]);

/** The analyzed commands of the RUN `o`, as engine/rules.js `env.commands` reads them. */
const commandsOf = (o) => runSegments(o).flatMap((s) => s.pipeline);
// git's global options that take the next word as their value, and those after which git runs no
// subcommand (git.c handle_options): `git -C /src -c k=v clone …` clones, `git log clone` and
// `git --version clone` do not. engine/rules.js gitSubcommand reads them the same way: a change
// there must be made here as well.
export const GIT_GLOBAL_VALUED = Object.freeze(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--exec-path']);
export const GIT_NO_SUBCOMMAND = Object.freeze(['-h', '--help', '-v', '--version', '--html-path', '--man-path', '--info-path']);
/** The subcommand of the git command `an`: its first word after git's global options, or undefined. */
function gitSubcommand(an) {
  let k = 0;
  while (k < an.args.length && an.args[k].text.startsWith('-')) {
    if (GIT_NO_SUBCOMMAND.includes(an.args[k].text)) return undefined;
    k += GIT_GLOBAL_VALUED.includes(an.args[k].text) ? 2 : 1;
  }
  return an.args[k]?.text;
}
/** True when the RUN `o` runs `git … clone`: dockerignore-git removes metadata in a RUN only then (engine/rules.js dockerignoreGit). */
const clones = (o) => commandsOf(o).some((an) => an.programName === 'git' && gitSubcommand(an) === 'clone');
/** True when the RUN `o` runs `go build`: strip-binaries then adds -ldflags or nothing, never a `strip` (engine/rules.js stripBinaries). */
const goBuilds = (o) => commandsOf(o).some((an) => an.programName === 'go' && an.args[0]?.text === 'build');

/** The most metadata directories one dockerignore-git `rm -rf` removes (engine/rules.js dockerignoreGit). */
export const VCS_OPERANDS = 5;
/** At most VCS_OPERANDS metadata operands outside the documentation directories, none twice. */
function vcsOperands(ps) {
  const vcs = ps.filter((p) => isVcsDir(p) && docRootOf(p) === undefined).map((p) => p.path);
  return vcs.length <= VCS_OPERANDS && new Set(vcs).size === vcs.length;
}

/** The DOC_ROOTS entry the operand `p` takes out (`/<root>/*`) or takes from (a path below it), or undefined. */
const docRootOf = (p) => (p.star ? DOC_ROOTS.find((r) => p.names.slice(0, -1).join('/') === r)
  : DOC_ROOTS.find((r) => p.names.join('/').startsWith(`${r}/`)));

/**
 * The operands of one `rm -rf` below the documentation directories, as removeDocs (engine/rules.js
 * docRemoval) writes them: at most DOC_OPERANDS of them, none twice and none inside another
 * (a `/<root>/*` takes everything below the root).
 */
function docOperands(ps) {
  const docs = ps.filter((p) => docRootOf(p) !== undefined).map((p) => (p.star ? p.names.slice(0, -1) : p.names).join('/'));
  const all = new Set(docs);
  if (docs.length > DOC_OPERANDS || all.size !== docs.length) return false;
  return docs.every((d) => {
    for (let at = d.indexOf('/'); at >= 0; at = d.indexOf('/', at + 1)) if (all.has(d.slice(0, at))) return false;
    return true;
  });
}

/** One `strip` operand: a file, so no glob, no system directory, nothing junk.js never looks at. */
const strippable = (p) => !p.star && !neverJunk(p.names.join('/')) && !(p.names.length <= 2 && p.names.every((n) => SYSTEM_DIRS.has(n)));

// strip-binaries strips at most this many files in one `strip`, none twice, and never in a RUN
// that runs `go build` (engine/rules.js stripBinaries): each an unstripped ELF file the RUN's own
// layer stores, which only the image shows. No shell, busybox, dynamic loader or C library is
// taken, anywhere: no RUN builds one of its own, and a distribution's are stripped already.
// Residual: any other binary, wherever it is, may be named. The directories the base image's
// programs are in cannot be refused: the rule strips a package's binary there whenever the
// attribution is not certain who installed it (fixture a-fixed: /usr/bin/sq, the gcc sanitizer
// libraries in /usr/lib). `strip` keeps every section a program is loaded from, so what it
// changes of how a binary runs is its symbol table and whatever is appended past its sections.
export const STRIP_OPERANDS = 10;
const NEVER_STRIPPED = /^(?:sh|ash|bash|rbash|dash|ksh|mksh|lksh|zsh|csh|tcsh|yash|posh|fish|busybox|ld-.*\.so(?:\.[\w.]*)?|ld64\.so.*|ld\.so.*|libc\.so.*|libc\.musl-.*|libc-[\d.]+\.so)$/;

// The packages engine/junk.js takes for a compiler toolchain (its TOOLCHAIN_DPKG list):
// remove-compilers purges only those of them the RUN's apt-get install names (engine/rules.js
// removeCompilers). A change there must be made here as well. TOOLCHAIN_PATH_OWNERS are the Debian
// packages that hold files in junk.js TOOLCHAIN_PATHS (usr/lib/gcc, usr/libexec/gcc) under a
// name the list lacks: the other gcc front ends.
// Residual: the rule purges a package only when this RUN's layer has its toolchain files and the
// image's command runs no build (buildsAtRunTime), which only the image shows; and a package of
// another name holding files there has its purge refused, which the rule does not know of.
export const TOOLCHAIN_PACKAGES = Object.freeze(['gcc', 'gcc-[0-9]*', 'g++', 'g++-[0-9]*', 'cpp', 'cpp-[0-9]*', 'gcc-*-linux-gnu*',
  'g++-*-linux-gnu*', 'cpp-*-linux-gnu*', 'gfortran*', 'binutils', 'binutils-*', 'libbinutils', 'libctf0',
  'libctf-nobfd0', 'libgprofng0', 'libsframe1', 'make', 'make-guile', 'dpkg-dev', 'libdpkg-perl', 'build-essential',
  'libc6-dev', 'libc-dev-bin', 'linux-libc-dev', 'libgcc-*-dev', 'libstdc++-*-dev', 'libasan*', 'libtsan*',
  'libubsan*', 'liblsan*', 'libhwasan*', 'libisl*', 'libmpc*', 'libmpfr*', 'libcc1-*', 'patch', 'fakeroot',
  'libfakeroot', 'rpcsvc-proto', 'autoconf', 'automake', 'autotools-dev', 'libtool', 'cmake', 'cmake-data',
  'ninja-build', 'meson', 'pkg-config', 'pkgconf', 'pkgconf-bin', 'libpkgconf3', 'clang', 'clang-*', 'llvm', 'llvm-*',
  'lld', 'lld-*', 'rustc', 'cargo', 'golang', 'golang-*', 'bison', 'flex', 'm4', '*-dev']);
export const TOOLCHAIN_PATH_OWNERS = Object.freeze(['gccgo-*', 'gobjc-*', 'gobjc++-*', 'gnat-*', 'gdc-*', 'gm2-*']);
const toolchainPackage = nameMatcher([...TOOLCHAIN_PACKAGES, ...TOOLCHAIN_PATH_OWNERS]);

/** The words the unpacking commands of the RUN `o` name: the archives a fix may remove. */
function unpacked(o) {
  const out = new Set();
  for (const s of runSegments(o)) {
    for (const an of s.pipeline) for (const t of unpackedArgs(an)) out.add(t);
  }
  return out;
}

/** The Debian package name `n` without an architecture qualifier (`gcc-12:amd64` is gcc-12). */
function withoutArch(n) {
  return n.replace(/:[a-z0-9][a-z0-9-]*$/, '');
}

/** The packages the apt-get install commands of the RUN `o` name: the only ones a fix may purge. */
function aptInstalled(o) {
  const out = new Set();
  for (const s of runSegments(o)) {
    for (const an of s.pipeline) {
      const ic = installCommand(an);
      if (ic !== null && ic.manager === 'dpkg') for (const n of ic.named) out.add(n);
    }
  }
  return out;
}

// The documentation directories removeDocs cleans (engine/rules.js DOC_ROOTS): emptied with a
// glob, or with the paths below one of them that a RUN added. A change there must be made here as well.
export const DOC_ROOTS = Object.freeze(['usr/local/share/locale', 'usr/local/share/doc', 'usr/local/share/info', 'usr/local/share/man',
  'usr/share/doc-base', 'usr/share/gtk-doc', 'usr/share/lintian', 'usr/share/locale', 'usr/share/help', 'usr/share/info',
  'usr/share/i18n', 'usr/share/doc', 'usr/share/man', 'usr/local/man']);
/** The most operands below DOC_ROOTS one removeDocs `rm -rf` has (engine/rules.js DOC_OPERANDS). */
export const DOC_OPERANDS = 50;
// The directories whose content a cleanup removes with a glob, `rm -rf <dir>/*` (engine/rules.js:
// cleanApt, cleanApk, cleanRpm with the rpm-cache paths of engine/junk.js, and DOC_ROOTS for
// removeDocs). Any other unquoted `*` is refused. A new one there must be added here as well.
export const CLEANUP_GLOB_DIRS = Object.freeze([
  'var/lib/apt/lists', 'var/cache/apk',
  'var/cache/dnf', 'var/cache/yum', 'var/cache/libdnf5', 'var/cache/zypp', 'var/cache/PackageKit',
  ...DOC_ROOTS,
]);

/**
 * The paths `text` (the words after the command) is, as { path, names, star }, or null unless it
 * is one or more absolute literal paths with no `.`, `..` or empty name: `/` alone, `//` or `/x/..`
 * is not one. An unquoted `*` stands only as the last name, alone (`star`: `<dir>/*`); `?` and `[`
 * never stand unquoted (PATHS has no room for them), and inside single quotes nothing is a pattern.
 * @returns {{ path: string, names: string[], star: boolean }[]|null}
 */
function literalPaths(text) {
  const ws = text.match(/(?:[\w@%+=:,./*-]|'[^']*'|\\')+/g) ?? [];
  if (ws.length === 0) return null;
  const out = [];
  for (const w of ws) {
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
    if (!path.startsWith('/')) return null;
    const names = path.slice(1).split('/');
    if (names.some((n) => n === '' || n === '.' || n === '..')) return null;
    const star = stars.length > 0;
    if (star && (stars.length !== 1 || stars[0] !== path.length - 1 || names[names.length - 1] !== '*')) return null;
    out.push({ path, names, star });
  }
  return out;
}

/** True when `text` is a command a fix may add at the end of the RUN `o` of the Dockerfile. */
const isCleanup = (text, o) => CLEANUPS.some(([re, check]) => {
  const m = re.exec(text);
  return m !== null && check(m[1], o);
});

// The caches the cache-mount fix mounts (engine/rules.js cacheMount, cacheRoots, CACHE_MARKERS):
// a directory whose path ends in one of these, outside what junk.js never looks at, or a cache of
// TMP_CACHES right under /tmp. A new marker there must be added here as well.
export const CACHE_MARKERS = Object.freeze(['go/pkg/mod/cache/download', '.local/share/pnpm/store', '.gradle/wrapper/dists', '.cache/go-build',
  '.cache/composer', '.cache/pypoetry', '.cargo/registry', '.cache/pdm', '.m2/wrapper', '.composer/cache', '.gradle/caches', '.m2/repository',
  '.cache/ccache', '.cache/yarn', '.cache/pnpm', '.cache/pipx', '.yarn/cache', '.pnpm-store', '.cache/pip', '.cache/uv',
  '.cargo/git', '.ccache', '.npm']);
// A cache mount a fix may add to a RUN. No comma: nothing else (`from=`, `source=`, `id=`) comes with it.
const isCacheMount = (m) => {
  const target = /^type=cache,target=\/([\w./-]+)$/.exec(m)?.[1];
  if (target === undefined) return false;
  const names = target.split('/');
  if (names.some((n) => n === '' || n === '.' || n === '..') || neverJunkUnder(names)) return false;
  return atMarker(names) || tmpCacheMounted(target);
};
// The options a fix drops from a recursive chown or chmod it reduces to the COPY's targets.
const CHOWN_OPTION = /^(?:-[Rfhvc]+|--recursive)$/;
const ARCHIVE = /\.(?:tar|t?gz|tbz2?|bz2|t?xz|zst|tzst|lz4|lzma|zip)$/i;

const editableRun = (ins) => ins.keyword === 'RUN' && ins.form === 'shell' && Array.isArray(ins.commands)
  && ins.commands.length > 0 && ins.heredocs.length === 0 && !ins.raw.includes('\r');
const otherFlags = (ins) => JSON.stringify(Object.entries(ins.flags ?? {}).filter(([k]) => k !== 'mount').sort(([a], [b]) => (a < b ? -1 : 1)));
const mounts = (ins) => (typeof ins.flags?.mount === 'string' ? ins.flags.mount.split('\n') : []);
const words = (text) => text.split(/[ \t]+/).filter((w) => w !== '');
// The most words a RUN a fix changes may have. The longest RUNs of real Dockerfiles (a package
// list of hundreds of names, a build with every option spelt out) have a few thousand; one past
// this many is no RUN a person wrote, and matching its commands against the Dockerfile's (runOf,
// for each way the RUNs it joins can line up) is work the supervisor does outside --timeout.
const RUN_WORDS_MAX = 20_000;
const PRINTABLE = /^[\t\x20-\x7e]*$/;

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
  // --fix-output writes the Dockerfile as it is when no fix applies: that is never a change.
  if (next === original) return null;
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
  // What a fix adds is printable ASCII and tabs. Anything else on a line it changed (a byte-order
  // mark, U+0085, a no-break space, U+2028: space to one reader and not to another) is only in a
  // word the Dockerfile has as it is.
  const knownWords = new Set(oLines.flatMap((line) => line.split(/[ \t]+/)));
  const loose = new Set(outside(om, oLines));
  const nOutside = outside(nm, nLines);
  for (let l = 1; l <= nLines.length; l++) {
    const line = nLines[l - 1];
    if (/[\0-\x08\x0b-\x1f\x7f]/.test(line) && !known.has(line)) return `line ${l} holds a control character`;
    if (!PRINTABLE.test(line) && !known.has(line) && line.split(/[ \t]+/).some((w) => !PRINTABLE.test(w) && !knownWords.has(w))) {
      return `line ${l} holds a character that is not printable ASCII`;
    }
    if (nOutside[l - 1] !== null && !loose.has(line)) return `line ${l} is not from the Dockerfile`;
    // A comment line inside an instruction (a RUN's continuation, a heredoc): builders drop or run it, and no rule writes one.
    if (/^[ \t]*#/.test(line) && !known.has(line)) return `line ${l}: a comment line that is not from the Dockerfile`;
  }

  // copy-chown: the recursive chown/chmod RUNs a COPY flag may stand for, and the COPYs each may flag.
  const chowns = chownRunsOf(om);
  // The COPYs given a flag, each with the RUNs whose owner (mode) it took, and the chown RUNs reduced.
  const flaggedCopies = new Map();
  const reducedRuns = new Set();

  // The RUNs the shell refuses (`a && ; b`): what such a RUN does is no command's to say, so a fix leaves it as it is.
  const emptyAt = new Set(nm.issues.filter((x) => x.code === 'EMPTY_COMMAND').map((x) => x.line));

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
    if (n.keyword === 'RUN') {
      if (emptyAt.has(n.lineStart)) return `line ${n.lineStart}: the RUN has an empty command, which the shell refuses`;
      if ((n.args.match(/\S+/g) ?? []).length > RUN_WORDS_MAX) return `line ${n.lineStart}: the RUN has more than ${RUN_WORDS_MAX} words`;
    }
    const runs = flagged(o, n, chowns);
    if (runs !== null) {
      flaggedCopies.set(j, runs);
      i++;
      j++;
      continue;
    }
    const joined = n.keyword === 'RUN' ? runOf(O, j, n) : null;
    if (joined !== null) {
      for (const k of joined.reduced) reducedRuns.add(k);
      i++;
      j = joined.end;
      continue;
    }
    const moved = reordered(O, j, N, i);
    if (moved !== null) {
      i += moved.copies + moved.runs + 1;
      j += moved.runs + 1;
      continue;
    }
    return `line ${n.lineStart}: ${n.keyword} is not a change a fix makes to the instruction on line ${o.lineStart}`;
  }
  if (j !== O.length) return `the instruction on line ${O[j].lineStart} is gone`;
  // copy-chown changes the COPYs and the chown together: each flag with the chown it stands for
  // reduced, and each reduced chown with the flag on the COPYs right before it, from the first one
  // flagged on (engine/rules.js copyChown: nothing but the re-owned COPYs and inert instructions
  // between them and the chown).
  for (const [c, runs] of flaggedCopies) {
    if (!runs.some((h) => reducedRuns.has(h))) return `line ${O[c].lineStart}: the COPY gets an owner or mode, but no chown or chmod it stands for is reduced`;
  }
  for (const h of reducedRuns) {
    const run = chowns.runs.get(h);
    const flags = run?.copies.map((c) => flaggedCopies.get(c)?.includes(h) ?? false) ?? [];
    const off = flags.indexOf(false);
    if (flags[0] !== true || (off >= 0 && flags.slice(off).some(Boolean))) {
      return `line ${O[h].lineStart}: the ${O[h].commands[0].program} is reduced, but not every COPY right before it gets its ${O[h].commands[0].program === 'chmod' ? 'mode' : 'owner'}`;
    }
  }
  return null;
}

// The instructions that run nothing and write no file at their own step (engine/rules.js INERT):
// only those and the re-owned COPYs may sit between a COPY and the chown its flag stands for. A
// change there must be made here as well.
export const INERT = Object.freeze(['ENV', 'LABEL', 'ARG', 'EXPOSE', 'STOPSIGNAL', 'HEALTHCHECK', 'CMD', 'ENTRYPOINT', 'SHELL', 'MAINTAINER', 'ONBUILD']);
const RECURSIVE = /^(?:-[Rfhvc]*R[Rfhvc]*|--recursive)$/;

/**
 * The RUNs of the Dockerfile `model` copy-chown may reduce (engine/rules.js copyChown, soleChown):
 * one recursive chown/chmod with an owner (mode) and a target, as { key: 'chown=<owner>', copies },
 * `copies` the COPY/ADDs before it in its own stage (never one of the stage it is built FROM, which
 * other stages may build on or copy from) with only INERT instructions and COPY/ADDs between,
 * nearest first; and per COPY/ADD the RUNs it is one of the copies of (`takes`).
 * @returns {{ runs: Map<number, { key: string, copies: number[] }>, takes: Map<number, number[]> }}
 */
function chownRunsOf(model) {
  const O = model.instructions;
  const runs = new Map();
  const takes = new Map();
  for (const h of O) {
    if (h.keyword !== 'RUN' || h.stage === undefined || !Array.isArray(h.commands) || h.commands.length !== 1) continue;
    const c = h.commands[0];
    if (c.program !== 'chown' && c.program !== 'chmod') continue;
    const all = words(c.text);
    const kept = all.filter((w) => !CHOWN_OPTION.test(w));
    if (kept.length < 3 || !all.some((w) => RECURSIVE.test(w))) continue;
    const copies = [];
    for (let k = h.index - 1; k >= 0 && O[k].stage === h.stage; k--) {
      const x = O[k];
      if (x.keyword === 'COPY' || x.keyword === 'ADD') copies.push(x.index);
      else if (!INERT.includes(x.keyword)) break;
    }
    if (copies.length === 0) continue;
    runs.set(h.index, { key: `${c.program}=${kept[1]}`, copies });
    for (const x of copies) takes.set(x, [...(takes.get(x) ?? []), h.index]);
  }
  return { runs, takes };
}

/**
 * The chown RUNs (chownRunsOf) whose owner or mode `n`, the COPY/ADD `o` with one `--chown` or
 * `--chmod` added, takes, or null when it is not that.
 *
 * Residual: whether the chown's targets cover what the COPY writes. The rule flags a COPY only
 * when the chown layer stores its files again (a finding of the image), and the host has no image
 * data to check that against: a COPY of /etc/app/key right before `chmod -R 755 /app` may take
 * --chmod=755 here. Getting there needs a compromised analysis, and the flag can then only carry
 * the owner or mode of the recursive chown/chmod right after the COPY in its stage, the one the
 * same fix reduces: an owner or mode that chown already gives the files it names. The reduced chown
 * also no longer reaches files under its targets that the COPY did not write, which the rule rules
 * out from the image and the host cannot.
 */
function flagged(o, n, chowns) {
  if ((o.keyword !== 'COPY' && o.keyword !== 'ADD') || n.keyword !== o.keyword) return null;
  if (o.heredocs.length > 0 || n.heredocs.length > 0 || n.args !== o.args) return null;
  const of = o.flags ?? {};
  const nf = n.flags ?? {};
  if (Object.keys(of).some((k) => nf[k] !== of[k])) return null;
  const added = Object.keys(nf).filter((k) => !Object.hasOwn(of, k));
  if (added.length !== 1 || (added[0] !== 'chown' && added[0] !== 'chmod')) return null;
  const key = `${added[0]}=${nf[added[0]]}`;
  const runs = (chowns.takes.get(o.index) ?? []).filter((h) => chowns.runs.get(h).key === key);
  return runs.length > 0 ? runs : null;
}

/**
 * The index after the last of the RUNs O[j..] that `n` is made of (each one's commands, as they
 * were or with an inserted flag, or a chown reduced, then cleanups), with the RUNs whose chown is
 * reduced, or null when it is not made so.
 * @returns {{ end: number, reduced: number[] }|null}
 */
function runOf(O, j, n) {
  if (!editableRun(n) || !editableRun(O[j])) return null;
  const nc = n.commands;
  // The commands of `n` from `p` on, where the commands of O[k] start, in the order to try them:
  // each place `n` may go on with O[k + 1] (after O[k]'s commands as they were or with inserted
  // flags, or its reduced chown, then each cleanup added after it), `nc.length` once `n` ends.
  function* nextAt(k, p) {
    const o = O[k];
    // [where the next commands start, whether O[k]'s chown is reduced]
    const starts = [];
    if (o.commands.every((c, t) => nc[p + t] !== undefined && (t === 0 || nc[p + t].joiner === c.joiner)
      && withoutInserted(nc[p + t].text) === withoutInserted(c.text) && keepsInserted(nc[p + t].text, c.text))) {
      starts.push([p + o.commands.length, false]);
    }
    // A recursive chown/chmod reduced to `chown <owner> <targets>` (copy-chown).
    if (o.commands.length === 1 && (o.commands[0].program === 'chown' || o.commands[0].program === 'chmod')) {
      const all = words(o.commands[0].text);
      const kept = all.filter((w) => !CHOWN_OPTION.test(w));
      if (kept.length < all.length && words(nc[p].text).join(' ') === kept.join(' ')) starts.push([p + 1, true]);
    }
    for (let [q, reduced] of starts) {
      for (;;) {
        yield [q, reduced];
        if (q === nc.length || nc[q].joiner !== '&&' || !isCleanup(nc[q].text, o)) break;
        q++;
      }
    }
  }
  // A depth-first search for the first way the RUNs O[j..] line up with `n`, on a stack of its
  // own: one frame per RUN joined, so thousands of RUNs joined into one are no stack overflow.
  // `seen` holds, per RUN k starting at command p, the way found ({ end, reduced }) or null: no way.
  const seen = new Map();
  const stack = [];
  let result;
  const enter = (k, p) => {
    const key = `${k}/${p}`;
    if (seen.has(key)) {
      result = seen.get(key);
      return;
    }
    seen.set(key, null);
    const o = O[k];
    if (!o || !editableRun(o) || o.stage !== O[j].stage || p >= nc.length || nc[p].joiner !== (k === j ? null : '&&')) {
      result = null;
      return;
    }
    stack.push({ key, k, next: nextAt(k, p), reduced: false });
    result = undefined;
  };
  const finish = (way) => {
    seen.set(stack.pop().key, way);
    result = way;
  };
  enter(j, 0);
  while (stack.length > 0) {
    const f = stack[stack.length - 1];
    // The way through the RUN after this one was found: it is this one's too.
    if (result !== undefined && result !== null) {
      finish(f.reduced ? { end: result.end, reduced: [f.k, ...result.reduced] } : result);
      continue;
    }
    const q = f.next.next();
    if (q.done) finish(null);
    else {
      const [at, reduced] = q.value;
      f.reduced = reduced;
      if (at === nc.length) finish({ end: f.k + 1, reduced: reduced ? [f.k] : [] });
      else enter(f.k + 1, at);
    }
  }
  const way = result ?? null;
  if (way === null) return null;
  const { end } = way;
  const members = O.slice(j, end);
  if (members.length === 1 ? otherFlags(n) !== otherFlags(members[0])
    : members.some((m) => otherFlags(m) !== '[]') || otherFlags(n) !== '[]') return null;
  const had = new Set(members.flatMap(mounts));
  const has = new Set(mounts(n));
  if ([...had].some((m) => !has.has(m)) || [...has].some((m) => !had.has(m) && !isCacheMount(m))) return null;
  return way;
}

/**
 * The manifest copy (reorder-instructions): N[i..] copy a few named files from the context to
 * the destination of `COPY . <dest>` (O[j]), one COPY per directory of the context they are in
 * (engine/rules.js reorderInstructions, byDir), the RUNs after O[j] follow unchanged and O[j]
 * itself comes after them. As { copies, runs }: how many COPYs and RUNs, or null.
 */
function reordered(O, j, N, i) {
  const x = O[j];
  if ((x.keyword !== 'COPY' && x.keyword !== 'ADD') || x.heredocs.length > 0 || x.args.trim().startsWith('[') || x.flags?.from !== undefined) return null;
  const xw = words(x.args);
  if (xw.length < 2 || !xw.slice(0, -1).some((s) => s === '.' || s === './' || s === '*')) return null;
  const dest = xw[xw.length - 1];
  const base = dest.endsWith('/') ? dest : `${dest}/`;
  // Each COPY: the files of one directory of the context (none twice), to that directory below the destination.
  const dirs = new Set();
  let c = 0;
  for (let n = N[i]; n !== undefined && n.keyword === x.keyword && n.raw !== x.raw; n = N[i + ++c]) {
    if (n.heredocs.length > 0 || JSON.stringify(n.flags ?? {}) !== JSON.stringify(x.flags ?? {})) return null;
    const nw = words(n.args);
    if (nw.length < 2) return null;
    const sources = nw.slice(0, -1);
    if (sources.some((s) => !/^\w[\w./-]*$/.test(s) || s.split('/').some((d) => d === '' || d === '.' || d === '..')
      || (x.keyword === 'ADD' && ARCHIVE.test(s)))) return null;
    const dir = sources[0].includes('/') ? sources[0].slice(0, sources[0].lastIndexOf('/')) : '';
    if (dirs.has(dir) || sources.some((s) => (s.includes('/') ? s.slice(0, s.lastIndexOf('/')) : '') !== dir)) return null;
    if (nw[nw.length - 1] !== (dir === '' ? base : `${base}${dir}/`)) return null;
    dirs.add(dir);
  }
  if (c === 0) return null;
  // Only RUNs sit between (engine/rules.js reorderInstructions): a WORKDIR, ENV, ARG, USER, … there
  // would apply to the moved COPY, and the context could land in another directory or under another owner.
  let m = 0;
  while (N[i + c + m] !== undefined && O[j + 1 + m]?.keyword === 'RUN' && N[i + c + m].raw === O[j + 1 + m].raw) {
    m++;
    if (N[i + c + m]?.raw === x.raw && N[i + c + m].keyword === x.keyword) return { copies: c, runs: m };
  }
  return null;
}

/**
 * Why `next` is not `current` with patterns of IGNORE_LINES added at its end, or null. Those
 * are the only lines a fix adds: each leaves version-control metadata out of the build context.
 * Any other line could leave out what the build needs (`*`), or bring back in (`!`, also behind
 * a space only Go's TrimSpace removes, U+0085) what the file leaves out.
 */
export function ignoreRefusal(current, next) {
  if (!next.startsWith(current)) return 'it changes what the file already holds';
  let rest = next.slice(current.length);
  if (current !== '' && !current.endsWith('\n')) {
    if (!/^\r?\n/.test(rest)) return 'it does not start the new lines on a line of their own';
    rest = rest.replace(/^\r?\n/, '');
  }
  if (rest === '' || !rest.endsWith('\n')) return 'it adds no whole line';
  const added = rest.replace(/\r?\n$/, '').split(/\r?\n/);
  for (const line of added) {
    if (line.trim().startsWith('!')) return 'it adds an exception (!) that brings files back into the build context';
    if (!IGNORE_LINES.includes(line)) return `it adds a line that is not one of ${IGNORE_LINES.join(', ')}`;
  }
  if (new Set(added).size !== added.length) return 'it adds a line twice';
  return null;
}

/** Answers the analysis process's requests with `host`. Anything that is not a known request is refused. */
export function serve(child, host) {
  child.on('message', (m) => {
    const id = m?.id;
    const reply = (body) => {
      if (child.connected) child.send({ id, ...body }, () => {});
    };
    // Only a string names an operation: anything else would be turned into a property name.
    const args = typeof m?.op === 'string' && Object.hasOwn(OPS, m.op) && Array.isArray(m.args) ? OPS[m.op](m.args) : null;
    if (!Number.isInteger(id) || args === null) {
      reply({ ok: false, message: 'request refused' });
      return;
    }
    host[m.op](...args).then(
      (value) => reply({ ok: true, value: value ?? null }),
      (e) => reply({ ok: false, input: e instanceof InputError, refused: e instanceof RefusedEdit, message: String(e?.message ?? e) }),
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
    else w.reject(m.input ? new InputError(m.message) : m.refused === true ? new RefusedEdit(m.message) : new Error(m.message));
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
  return { engine: ask('engine'), saveImage: ask('saveImage'), inspectBase: ask('inspectBase'), write: ask('write'), check: ask('check') };
}
