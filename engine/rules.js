// rules.js — turns the measured findings into recommendations. Pure and synchronous.
//
//   runRules(ctx, { ignore }) → { recommendations, ops }
//
// `ops` maps a recommendation id to the edit operations behind its rewrite
// (engine/dockerfile-edit.js), for `--fix`. Without an aligned Dockerfile no
// rule fires: a recommendation always points at a line.
//
// How the rules decide:
//   - Tier 1 means "a verified mechanical rewrite that leaves the built
//     filesystem and the run-time behaviour as they are, minus the claimed
//     bytes". A tier-1 rule whose rewrite cannot be produced or
//     verified here is reported in tier 2, with the reason in `evidence`.
//   - clean-apt-same-run, clean-apk-cache and clean-rpm-cache treat a later RUN
//     as reading the index when it runs any program of that package manager's
//     family that reads it (apt-cache, apt-mark, apk info, repoquery, …), runs
//     one inside a word (`sh -c '…'`), or names the index directory: they
//     merge it with the RUN that downloads the index, and give no rewrite when
//     it cannot be merged or sits in another stage built from this one (or a
//     COPY --from takes the index out of it).
//   - cache-mount is tier 2 when the image's own CMD/ENTRYPOINT runs the tool
//     that owns the cache, when a later step runs that tool or names the cache
//     directory (laterCacheReader), and for `rm -rf` of a cache that holds the
//     build's own outputs (OUTPUT_CACHES). It uses `rm -rf` instead of a mount
//     when the cache is not root-owned (a cache mount is created root-owned) or
//     the build tool is not visible in the RUN.
//   - merge-create-delete merges only RUNs that leave no shell state behind
//     (`cd`, `export`, bare assignments, …) for the commands that follow.
//   - copy-chown rewrites only when the chown layer holds nothing but copies
//     of the COPY/ADD files; the recursive chown becomes a plain chown of the
//     directory itself, which `COPY --chown` does not cover.
//   - chown-before-run merges the chown into the RUN that creates the files
//     when the two are adjacent (same commands, same order, one layer).
//   - clean-apt-same-run, clean-apk-cache and pip-no-cache-dir fire on any RUN
//     layer holding those files, whichever program wrote them.
//   - clean-apt-same-run, clean-apk-cache and clean-rpm-cache also remove the package manager's own
//     logs (/var/log/apt/*, dpkg.log, apk.log, dnf*.log, …) the RUN left, by name (`rm -rf` of the
//     files), only when the layer's logs are all of that manager and no later instruction names a log.
//     With an index or cache cleanup they ride in its (safe) rewrite; alone they are a review item.
//   - remove-pycache starts its `find` at the directories holding this RUN's bytecode, never above
//     bytecode an earlier layer (the base image) already has.
//   - dockerignore-git is tier 2: builds that read git metadata would change.
//   - base-swap-distroless skips interpreters (node, python, java, …).
//
// Every recommendation also carries `level`: 'safe' (tier 1), 'review'
// (tier 2) or 'structural' (tier 3), and `autoFix` (tier 1 with a rewrite).

import { lineageInstructions, recordedShell, textMismatch } from './align.js';
import { matchStrategy } from './command-text.js';
import { editableRun, endsEarly, isPlainName, rewriteOf } from './dockerfile-edit.js';
import { toolchainDpkgName } from './junk.js';
import { startFileText, startPaths } from './start-files.js';
import { APT_PROGRAMS, analyzeSegment, hasOpt, installCommand, parseArgs, pipArgs, runSegments, tokenize, unpackedArgs } from './shell-words.js';

export const RULE_ORDER = ['merge-create-delete', 'clean-apt-same-run', 'clean-apk-cache', 'clean-rpm-cache', 'pip-no-cache-dir',
  'cache-mount', 'copy-chown', 'chown-before-run', 'dockerignore-git', 'no-install-recommends', 'remove-docs',
  'remove-archive', 'strip-binaries', 'remove-dev-deps', 'remove-pycache', 'multi-stage-split', 'remove-compilers',
  'base-swap-slim', 'base-swap-jre', 'base-swap-distroless', 'reorder-instructions'];
// Below these a recommendation is not worth the line it takes in a review: a safe one under
// SAFE_FLOOR bytes, one with a trade-off under REVIEW_FLOOR, unless it is still SMALL_SHARE of
// a small image. A safe one counts with the other small ones of its rule: `--fix` applies them together.
// The bytes stay in the report's totals.
const SAFE_FLOOR = 16 * 1024;
const REVIEW_FLOOR = 1_000_000;
const SMALL_SHARE = 0.01;
// A merge is proposed for files written twice only from this size on: every package install
// rewrites a few small files of the one before it.
const REWRITTEN_FLOOR = 1_000_000;
// Under this much base image there is little for a distroless stage to save.
const SMALL_BASE = 30_000_000;
const RULE_POS = Object.fromEntries(RULE_ORDER.map((r, i) => [r, i]));
const LEVELS = { 1: 'safe', 2: 'review', 3: 'structural' };

/** Decimal units, as `docker images` prints them. */
export function fmt(bytes) {
  const a = Math.abs(bytes);
  if (a < 1e3) return `${bytes} B`;
  if (a < 1e6) return `${(bytes / 1e3).toFixed(1)} kB`;
  if (a < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e9).toFixed(2)} GB`;
}
const sum = (xs) => xs.reduce((s, x) => s + x, 0);
const cap = (s) => `${s[0].toUpperCase()}${s.slice(1)}`;
const lines = (ins) => (ins.lineStart === ins.lineEnd ? `line ${ins.lineStart}` : `lines ${ins.lineStart}–${ins.lineEnd}`);
// A path as one shell word. `*` is quoted like any other special character: a file may be named `*`.
const quote = (path) => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

// Commands that leave state behind for the rest of a RUN.
const STATEFUL = new Set(['cd', 'export', 'set', 'umask', 'pushd', 'popd', 'source', '.', 'alias', 'ulimit', 'trap',
  'exec', 'exit', 'shopt', 'unset', 'read', 'eval', ':', 'local', 'declare', 'typeset', 'readonly', 'hash', 'getopts', 'shift', 'let',
  'mapfile', 'readarray', 'enable', 'setopt', 'unsetopt', 'unalias', 'disown', 'newgrp', 'return', 'command', 'builtin', '!']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'zsh', 'busybox']);
const INTERPRETERS = /^(?:node|nodejs|deno|bun|python[\d.]*|pypy[\d.]*|java|ruby|php[\d.]*|perl|dotnet|mono|lua[\d.]*|Rscript|erl|elixir|tini|dumb-init|gosu|su-exec)$/;

// Longest first: the directory a cache lives in, as the path up to and including the marker.
const CACHE_MARKERS = ['go/pkg/mod/cache/download', '.local/share/pnpm/store', '.gradle/wrapper/dists', '.cache/go-build',
  '.cache/composer', '.cache/pypoetry', '.cargo/registry', '.cache/pdm', '.m2/wrapper', '.composer/cache', '.gradle/caches', '.m2/repository',
  '.cache/ccache', '.cache/yarn', '.cache/pnpm', '.cache/pipx', '.yarn/cache', '.pnpm-store', '.cache/pip', '.cache/uv',
  '.cargo/git', '.ccache', '.npm'];
const CACHE_TOOLS = {
  'npm-cache': ['npm', 'npx', 'node', 'corepack', 'yarn', 'pnpm'],
  'build-cache': ['go', 'cargo', 'rustup', 'mvn', 'mvnw', 'gradle', 'gradlew', 'composer', 'ccache', 'gcc', 'cc', 'g++', 'clang', 'make'],
};
// The tools that read a category's cache when the image's start command runs them. (node itself
// never reads ~/.npm; npx, npm, yarn and pnpm do: `npx pkg` runs what is in it, offline.)
const CACHE_RUNTIME_TOOLS = {
  'npm-cache': ['npm', 'npx', 'yarn', 'pnpm', 'pnpx', 'corepack'],
  'build-cache': ['go', 'cargo', 'mvn', 'mvnw', 'gradle', 'gradlew', 'composer'],
};
// The tools that read a cache directory during a build, by the cache's marker: a later RUN that runs
// one of them to resolve or fetch packages may need what an earlier RUN left in it (go builds from
// the module cache, `cargo build --offline` from the registry, mvn resolves what `mvn install` put
// in ~/.m2). Which of their sub-commands count: CACHE_FETCHES. node never reads ~/.npm; a compiler
// behind ccache writes the same output with or without a hit, so only ccache itself (its -s
// statistics) reads that cache.
const CACHE_READERS = [
  [['.npm', '.cache/yarn', '.yarn/cache', '.pnpm-store', '.local/share/pnpm/store', '.cache/pnpm'],
    ['npm', 'npx', 'corepack', 'yarn', 'pnpm', 'pnpx']],
  [['go/pkg/mod/cache/download', '.cache/go-build'], ['go']],
  [['.cargo/registry', '.cargo/git'], ['cargo']],
  [['.m2/repository', '.m2/wrapper'], ['mvn', 'mvnw', 'gradle', 'gradlew', 'sbt', 'lein', 'ant']],
  [['.gradle/caches', '.gradle/wrapper/dists'], ['gradle', 'gradlew']],
  [['.composer/cache', '.cache/composer'], ['composer']],
  [['.cache/ccache', '.ccache'], ['ccache']],
];
// The tools of CACHE_READERS by the junk category of a cache of no known marker (tmp/npm-*, tmp/go-build*).
const CATEGORY_READERS = {
  'npm-cache': CACHE_READERS[0][1],
  'build-cache': [...new Set(CACHE_READERS.slice(1).flatMap(([, names]) => names))],
};

/** The first operand of a command (its sub-command), parsed with `spec`: a Word, or null. */
function subcommandOf(an, spec = {}, skip = null) {
  const operands = parseArgs(an.args, spec).operands.filter((o) => skip === null || !skip.test(o.word.text));
  return operands[0]?.word ?? null;
}
// A sub-command named by a variable or a substitution may be any of them.
const unknownWord = (w) => /[$`]/.test(w.text);
/** Reads when the sub-command is one of `names`; a bare command (`bare`) as given. */
const subIn = (names, spec, bare = false) => (an) => {
  const w = subcommandOf(an, spec);
  if (w === null) return bare;
  return unknownWord(w) || names.includes(w.text);
};
/** Reads for every sub-command but `names`; a bare command (`bare`) as given. */
const subNotIn = (names, spec, bare = false, skip = null) => (an) => {
  const w = subcommandOf(an, spec, skip);
  if (w === null) return bare;
  return unknownWord(w) || !names.includes(w.text);
};
const GRADLE_IDLE = new Set(['--version', '-v', '--help', '-h', '-?']);
// Per tool, the commands that resolve or fetch packages, and so read the tool's cache. A tool not
// listed here reads it whatever it runs (npx and pnpx fetch what they run, sbt, lein and ant resolve
// on every start). `npm run build`, `npm test`, `yarn build` and `pnpm exec` run scripts and read nothing.
//   go: every command that loads packages reads the module graph from go/pkg/mod/cache/download (the
//   .mod files), vet, list and fmt as much as build; only version, env, help and telemetry do not.
//   cargo: every command reads Cargo.lock's dependencies (metadata, fmt and tree too) but new, init,
//   help, version, login and logout. mvn: every goal and phase (clean and help:* too resolve their
//   plugins from ~/.m2; goals are the words that are not options, an option's value counts as well:
//   reading wins). gradle: every task, and a
//   bare `gradle` too (configuring the build resolves its plugins); only --version and --help do not.
const NPM_VALUED = { short: 'w', long: ['prefix', 'registry', 'cache', 'userconfig', 'loglevel', 'workspace', 'tag', 'location', 'omit', 'include'] };
const NPM_FETCH = ['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add', 'ci', 'clean-install',
  'ic', 'install-clean', 'isntall-clean', 'install-test', 'it', 'install-ci-test', 'cit', 'update', 'up', 'upgrade', 'udpate', 'exec', 'x',
  'init', 'create', 'innit', 'cache', 'pack', 'dedupe', 'ddp', 'find-dupes'];
// Word lists as one string where they hold the word import: the source scan of tests/sandbox.test.js takes a quoted name after it for an import.
const CACHE_FETCHES = {
  npm: subIn(NPM_FETCH, NPM_VALUED),
  yarn: subIn('install add up upgrade upgrade-interactive dlx create global import cache why info'.split(' '),
    { long: ['cwd', 'cache-folder', 'modules-folder', 'registry', 'network-timeout', 'mutex'] }, true),
  pnpm: subIn('install i add update up upgrade fetch dlx create import store install-test it'.split(' '),
    { short: 'CF', long: ['dir', 'filter', 'store-dir', 'registry', 'reporter', 'workspace-dir'] }),
  composer: subIn(['install', 'i', 'update', 'u', 'upgrade', 'require', 'r', 'create-project', 'reinstall', 'global', 'remove', 'rm', 'clear-cache'],
    { short: 'd', long: ['working-dir'] }),
  go: subNotIn(['version', 'env', 'help', 'telemetry'], { goStyle: true, long: ['C'] }),
  cargo: subNotIn(['new', 'init', 'help', 'version', 'login', 'logout'],
    { short: 'pjFZ', long: ['manifest-path', 'config', 'color', 'target-dir', 'package', 'jobs', 'features', 'bin', 'target', 'profile'] }, false, /^\+/),
  corepack: subNotIn(['enable', 'disable']),
  mvn: (an) => an.args.some((w) => !w.text.startsWith('-')),
  mvnw: (an) => an.args.some((w) => !w.text.startsWith('-')),
  gradle: (an) => an.args.length === 0 || !an.args.every((w) => GRADLE_IDLE.has(w.text)),
  gradlew: (an) => an.args.length === 0 || !an.args.every((w) => GRADLE_IDLE.has(w.text)),
};
// Caches that hold what the build itself produced, not only what it downloaded: `mvn install` puts
// the project's own artifacts in ~/.m2/repository, and Gradle keeps transformed jars, generated
// classes and its local build cache under ~/.gradle/caches. Removed with `rm -rf`, nothing brings
// them back; a step this file does not show (a script, the next build's `mvn -o`) may expect them.
// The other caches are downloads only (registry and git checkouts of cargo, go's module download
// cache, npm, yarn, pnpm, composer, the wrapper distributions) or are rebuilt from the sources
// on demand (go's build cache, ccache): rm -rf of those stays a safe rewrite.
const OUTPUT_CACHES = ['.m2/repository', '.gradle/caches'];
// Maven goals and phases that put nothing of the project into ~/.m2/repository.
const MAVEN_DOWNLOADS = new Set(['validate', 'initialize', 'compile', 'test-compile', 'test', 'package', 'verify', 'clean',
  'dependency:go-offline', 'dependency:resolve', 'dependency:resolve-plugins', 'dependency:copy-dependencies', 'dependency:tree']);

// What may run beside a fetching mvn: commands that write nothing a build reads from ~/.m2 or puts there.
const MAVEN_BESIDE = new Set(['echo', 'printf', 'true', ':', 'ls', 'test', '[', 'pwd']);
// Maven run by another command (timeout, xargs, a string).
const MAVEN_WORD = /(?:^|[\s/"'`(;&|])mvnw?(?=$|[\s"'`;&|)])/;

/** True when the layer of a RUN holds what the install plugin writes beside each artifact, whatever ran it (a pom, a config file). */
function installedArtifacts(env, ins) {
  const layer = env.layerOf.get(ins.index);
  if (layer === undefined) return true;
  const L = env.index.layers[layer];
  for (let i = L.fileStart; i < L.fileEnd; i++) if (env.index.files[i].path.endsWith('/maven-metadata-local.xml')) return true;
  return false;
}

/** True when all a RUN does with Maven is fetch: each mvn runs only such goals, and no step is out of sight. */
function mavenOnlyFetches(env, ins) {
  let maven = false;
  for (const an of env.commands(ins)) {
    if (an.programName === 'mvn' || an.programName === 'mvnw') {
      maven = true;
      const goals = parseArgs(an.args, { short: 'fPpDsgtTlrb', long: ['file', 'activate-profiles', 'projects', 'define', 'settings', 'global-settings', 'threads', 'log-file', 'resume-from', 'builder'] }).operands;
      if (!goals.every((o) => MAVEN_DOWNLOADS.has(o.word.text))) return false;
    } else if (!MAVEN_BESIDE.has(an.programName) || MAVEN_WORD.test(commandText(an))) return false;
    // Nothing written by a redirection either (`echo x > ~/.m2/repository/a.pom`), but to /dev/null.
    if (an.redirects.some((r) => /^>/.test(r.op ?? '>') && r.word.text !== '/dev/null')) return false;
  }
  // Options and goals from elsewhere: the environment, a heredoc.
  return maven && !installedArtifacts(env, ins) && heredocText(ins) === '' && !env.model.instructions.some((i) => (i.keyword === 'ENV' || i.keyword === 'ARG') && /\bMAVEN_(?:ARGS|CMD_LINE_ARGS)\b/.test(i.args))
    && !/\bMAVEN_(?:ARGS|CMD_LINE_ARGS)=/.test(ins.args);
}
// Marker prefixes too general to say which cache a command means.
const GENERIC_CACHE_WORDS = new Set(['.cache', '.local', '.local/share', 'go', 'go/pkg']);
const DOC_ROOTS = ['usr/local/share/locale', 'usr/local/share/doc', 'usr/local/share/info', 'usr/local/share/man',
  'usr/share/doc-base', 'usr/share/gtk-doc', 'usr/share/lintian', 'usr/share/locale', 'usr/share/help', 'usr/share/info',
  'usr/share/i18n', 'usr/share/doc', 'usr/share/man', 'usr/local/man'];
const BUILD_WORDS = [['go', 'build'], ['go', 'install'], ['cargo', 'build'], ['cargo', 'install'], ['make'], ['cmake'],
  ['ninja'], ['gcc'], ['cc'], ['g++'], ['c++'], ['clang'], ['clang++'], ['rustc'], ['javac'], ['mvn'], ['gradle'],
  ['gradlew'], ['configure'], ['meson'], ['npm', 'run', 'build'], ['yarn', 'build'], ['pnpm', 'build'], ['tsc'],
  ['webpack'], ['vite', 'build']];
// Official images published with a `-slim` variant.
const SLIM_FAMILIES = new Set(['python', 'node', 'ruby', 'rust', 'debian', 'perl', 'pypy', 'haskell', 'elixir', 'erlang', 'openjdk']);
const RPM_PROGRAMS = ['dnf', 'dnf5', 'yum', 'microdnf', 'zypper'];
// A start command of one of these names compiles: gcc, make, cargo, build.sh, compile-and-run, …
const BUILDER_NAME = /^(?:(?:build|compile|make|cmake|ninja|bazel)(?:$|[-_.])|(?:gcc|g\+\+|cc|c\+\+|clang(?:\+\+)?|tcc|cargo|rustc|go|javac|mvn|gradlew?|ghc|dotnet)$)/;
const MANIFESTS = [
  { test: (p, sub, ic) => p === 'npm' && (sub === 'ci' || ((sub === 'install' || sub === 'i') && ic?.named.length === 0)), files: ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'] },
  { test: (p, sub, ic) => p === 'yarn' && (sub === undefined || sub === 'install') && (!ic || ic.named.length === 0), files: ['package.json', 'yarn.lock'] },
  { test: (p, sub, ic) => p === 'pnpm' && (sub === 'install' || sub === 'i') && ic?.named.length === 0, files: ['package.json', 'pnpm-lock.yaml'] },
  { test: (p, sub) => p === 'poetry' && sub === 'install', files: ['pyproject.toml', 'poetry.lock'] },
  { test: (p, sub) => p === 'pipenv' && sub === 'install', files: ['Pipfile', 'Pipfile.lock'] },
  { test: (p, sub) => (p === 'bundle' || p === 'bundler') && sub === 'install', files: ['Gemfile', 'Gemfile.lock'] },
  { test: (p, sub, ic, words) => p === 'go' && sub === 'mod' && words[1] === 'download', files: ['go.mod', 'go.sum'] },
  { test: (p, sub) => p === 'cargo' && sub === 'fetch', files: ['Cargo.toml', 'Cargo.lock'] },
  { test: (p, sub) => p === 'composer' && sub === 'install', files: ['composer.json', 'composer.lock'] },
];

// ---------------------------------------------------------------- environment

function makeEnv(ctx) {
  const { index, model, alignment } = ctx;
  const usable = model !== null && (alignment.status === 'aligned' || alignment.status === 'partial');
  const targetByLayer = new Map();
  const layerOf = new Map();
  // Instructions whose text no longer says what the image history recorded: the line was
  // edited after the build, so what was measured in its layer is not what it does now.
  const stale = new Set();
  if (usable) {
    for (const p of alignment.pairs) {
      if (p.instruction !== null && p.confidence === 'positional' && model.instructions[p.instruction]
        && matchStrategy(model.instructions[p.instruction], index.history[p.history]?.createdBy ?? '') === 'text'
        && textMismatch(model.instructions[p.instruction], index.history[p.history]?.createdBy ?? '') === 'edited') stale.add(p.instruction);
      if (p.layer === null || p.instruction === null) continue;
      if (p.confidence !== 'normalized' && p.confidence !== 'positional') continue;
      const ins = model.instructions[p.instruction];
      if (!ins) continue;
      targetByLayer.set(p.layer, ins);
      layerOf.set(ins.index, p.layer);
    }
  }
  const finalStage = usable && alignment.finalStage !== null ? model.stages[alignment.finalStage] ?? null : null;
  const lineage = finalStage ? lineageInstructions(model, finalStage) : [];
  // RUNs recorded behind a shell that is not a POSIX one (a base image's PowerShell or cmd):
  // their text is not shell syntax this file can edit. instruction index → the shell's name.
  const foreign = new Map();
  const shellName = (program) => String(program).split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
  if (usable) {
    const base = alignment.baseShell ?? null;
    if (base !== null && !SHELLS.has(shellName(base[0]))) {
      for (const ins of lineage) {
        if (ins.keyword === 'SHELL') break;
        if (ins.keyword === 'RUN' && ins.form !== 'exec') foreign.set(ins.index, shellName(base[0]));
      }
    }
    for (const p of alignment.pairs) {
      const ins = p.instruction === null ? null : model.instructions[p.instruction];
      if (!ins || ins.keyword !== 'RUN' || p.confidence !== 'positional') continue;
      const program = recordedShell(ins, index.history[p.history]?.createdBy ?? '');
      if (program !== null && !SHELLS.has(shellName(program))) foreign.set(ins.index, shellName(program));
    }
  }
  const pos = new Map(lineage.map((ins, i) => [ins.index, i]));
  const segCache = new Map();
  const segments = (ins) => {
    if (!segCache.has(ins.index)) segCache.set(ins.index, ins.keyword === 'RUN' ? runSegments(ins) : []);
    return segCache.get(ins.index);
  };
  /** Every analyzed pipeline segment of a RUN, in order. */
  const commands = (ins) => segments(ins).flatMap((s) => s.pipeline);
  const programs = (ins) => commands(ins).map((an) => an.programName).filter((p) => p !== null);
  const hasProgram = (ins, names) => programs(ins).some((p) => names.includes(p));
  // The junk findings of each layer they hold files in, looked up rather than filtered per call.
  const junkByLayer = new Map();
  for (const j of ctx.junk) {
    for (const l of new Set(j.layers)) {
      if (!junkByLayer.has(l)) junkByLayer.set(l, []);
      junkByLayer.get(l).push(j);
    }
  }
  const junkIn = (layer, categories) => (junkByLayer.get(layer) ?? []).filter((j) => j.layers[0] === layer && categories.includes(j.category));
  const paths = (finding) => finding.files.map((f) => index.files[f].path);
  const ctxJunkPartial = (layer) => ctx.junk.filter((j) => j.layers[0] === layer && j.category === 'debug-symbols' && j.partial);
  // What is worked out once per analysis (per RUN, or per question over the whole lineage), by key.
  const memo = new Map();
  const once = (key, fn) => {
    if (!memo.has(key)) memo.set(key, fn());
    return memo.get(key);
  };
  return { ...ctx, usable, stale, foreign, targetByLayer, layerOf, finalStage, lineage, pos, segments, commands, programs, hasProgram, junkIn, junkByLayer, paths, ctxJunkPartial, once };
}

const claim = (source, f) => ({ source, id: f.id, bytes: f.bytes });
const exact = (claims) => ({ kind: 'exact', bytes: sum(claims.map((c) => c.bytes)) });

/** RUN layers of the final image with their target instruction, in layer order. */
function* runTargets(env) {
  for (const [layer, ins] of [...env.targetByLayer].sort((a, b) => a[0] - b[0])) {
    if (ins.keyword === 'RUN') yield [layer, ins];
  }
}

/**
 * The later steps of the lineage that read the package index `ins` left behind, as `fam` (an
 * INDEX_FAMILIES entry) tells. A RUN 'needs' it (installs without refreshing it first),
 * 'refreshes' it (and so needs nothing from before, nor does anything after it), runs a program
 * whose steps this file does not show ('opaque': it may need it), or does nothing with it. Up to
 * the first refresh, the RUNs that need or may need it are `readers` (the first and the last,
 * which a merge reaches: a program run in the merged RUN reads the index as it did in its own,
 * and the cleanup comes after it). An ONBUILD trigger that fires before the refresh, or (with no
 * refresh at all) a start command that runs the manager or names the index, is the `blocker`: no
 * merge reaches it. `opaque(run)`: the program a reader runs unseen, or null.
 * Each RUN is read once per analysis (indexScan), so this is constant time per call.
 * @returns {{ readers: object[], blocker: string|null, opaque: (run: object) => string|null }}
 */
function indexReaders(env, ins, fam) {
  const at = env.pos.get(ins.index);
  const scan = indexScan(env, fam);
  const opaque = (run) => (env.pos.has(run.index) ? scan.program[env.pos.get(run.index)] : null);
  if (at === undefined) return { readers: [], blocker: null, opaque };
  const n = env.lineage.length;
  const stop = scan.stop[at + 1];
  const first = scan.nextNeed[at + 1];
  const readers = [];
  if (first < stop) {
    readers.push(env.lineage[first]);
    const last = scan.prevNeed[stop - 1];
    if (last !== first) readers.push(env.lineage[last]);
  }
  let blocker = null;
  const trigger = laterTrigger(env, at, stop);
  if (trigger !== null) blocker = `the ONBUILD on ${lines(trigger)} runs a step in every image built from this stage, which may read ${fam.what}`;
  if (blocker === null && stop === n) blocker = startReader(env, fam.key, (text) => fam.words.test(text) || fam.paths.test(text), fam.what);
  return { readers, blocker, opaque, fam };
}

const NONE = 0;
const NEEDS = 1;
const REFRESHES = 2;
const OPAQUE = 3;
const KINDS = { needs: NEEDS, refreshes: REFRESHES, opaque: OPAQUE };

/** indexUse of every lineage step, and the next stop, next reader and previous reader at each position. */
function indexScan(env, fam) {
  return env.once(`index-scan:${fam.key}`, () => {
    const n = env.lineage.length;
    const kind = new Uint8Array(n);
    const program = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (env.lineage[i].keyword !== 'RUN') continue;
      const u = indexUse(env, env.lineage[i], fam);
      kind[i] = u === null ? NONE : KINDS[u.what];
      program[i] = u?.program ?? null;
    }
    const stop = new Int32Array(n + 1).fill(n);
    const nextNeed = new Int32Array(n + 1).fill(n);
    for (let i = n - 1; i >= 0; i--) {
      stop[i] = kind[i] === REFRESHES ? i : stop[i + 1];
      nextNeed[i] = kind[i] === NEEDS || kind[i] === OPAQUE ? i : nextNeed[i + 1];
    }
    const prevNeed = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) prevNeed[i] = kind[i] === NEEDS || kind[i] === OPAQUE ? i : i > 0 ? prevNeed[i - 1] : -1;
    return { kind, program, stop, nextNeed, prevNeed };
  });
}

/** "the RUN on line N reads the package lists", or for a RUN that runs a program this file does not show, that it may. */
const readsIndex = (found, run, what) => (found.opaque(run) === null ? `the RUN on ${lines(run)} reads ${what}`
  : `the RUN on ${lines(run)} runs ${found.opaque(run)}, a program whose steps this file does not show, which may read ${what}`);

/**
 * How a package index left in the layer of `ins` is taken out: by a cleanup at the end of that
 * RUN, or, when later RUNs install from the same index, by running them all as one RUN with
 * the cleanup at its end.
 * @param {{ readers: object[], blocker: string|null, opaque: (run: object) => string|null }} found   indexReaders
 * @returns {{ ops: object[]|null, why: string|null, last: object, extra: object[], blocked: boolean }}
 *   `extra`: waste the merge removes besides (files one of the merged steps wrote and another replaced or deleted);
 *   `blocked`: a step no merge reaches reads the index
 */
function indexCleanup(env, ins, found, commands, what, outside = null, again = commands) {
  const { readers } = found;
  const cleanup = (at, list = commands) => list.map((command) => ({ op: 'append', ins: at.index, command }));
  const last = readers.length === 0 ? ins : readers[readers.length - 1];
  // A step no merge reaches reads it too: an opaque program, an ONBUILD trigger, the start
  // command (indexReaders), or a step of another stage (outsideReader).
  const blocker = found.blocker ?? outside;
  if (blocker !== null) return { ops: null, why: `${blocker}, so ${what} cannot be removed in this RUN`, last, extra: [], blocked: true };
  // A later RUN that refreshes the index downloads it again into its own layer: removed only
  // here, the bytes move there and nothing is saved. Each such refresh ends with the cleanup
  // too, which holds only when no step after it reads what it downloaded.
  const later = refreshCleanups(env, last, found.fam, what);
  if (later.why !== null) return { ops: null, why: later.why, last, extra: [], blocked: false };
  // A refresh that already ends with the cleanup (`apt-get update && … && rm -rf /var/lib/apt/lists/*`) is left as it is.
  const done = (r, c) => (/^rm -rf /.test(c) ? c.slice(7).split(' ').every((d) => r.args.includes(d.replace(/\/\*$/, ''))) : r.args.includes(c));
  const more = later.runs.flatMap((r) => cleanup(r, again.filter((c) => !done(r, c))));
  if (readers.length === 0) return { ops: [...cleanup(ins), ...more], why: null, last: ins, extra: [], blocked: false, also: later.runs.filter((r) => more.some((o) => o.ins === r.index)) };
  const merged = mergeOps(env, ins, last);
  if (!merged.ops) {
    return { ops: null, why: `${readsIndex(found, readers[0], what)} this RUN downloads, and the two cannot be merged: ${merged.why}`, last, extra: [], blocked: false };
  }
  const from = env.pos.get(ins.index);
  const to = env.pos.get(last.index);
  const inside = (i) => i !== null && env.pos.has(i) && env.pos.get(i) >= from && env.pos.get(i) <= to;
  const extra = env.waste.filter((w) => w.scope === 'user' && w.bytes > 0 && w.storedInstruction !== w.hidingInstruction
    && inside(w.storedInstruction) && inside(w.hidingInstruction));
  return { ops: [...merged.ops, ...cleanup(last), ...more], why: null, last, extra, blocked: false, also: later.runs.filter((r) => more.some((o) => o.ins === r.index)) };
}

/**
 * The later RUNs of the lineage that refresh the index after `last`, each to end with the
 * cleanup too; or why that cannot be done (a step after one of them reads what it downloaded).
 * @returns {{ runs: object[], why: string|null }}
 */
function refreshCleanups(env, last, fam, what) {
  const runs = [];
  if (fam === undefined) return { runs, why: null };
  const scan = indexScan(env, fam);
  const n = env.lineage.length;
  let at = env.pos.get(last.index);
  if (at === undefined) return { runs, why: null };
  for (let s = scan.stop[at + 1]; s < n; s = scan.stop[at + 1]) {
    const run = env.lineage[s];
    const f = indexReaders(env, run, fam);
    if (f.blocker !== null || f.readers.length > 0) {
      return { runs: [], why: `the RUN on ${lines(run)} downloads ${what} again into its own layer, and ${f.blocker ?? readsIndex(f, f.readers[0], what)}: removed in this RUN alone, the bytes only move to that layer` };
    }
    runs.push(run);
    at = s;
  }
  return { runs, why: null };
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A test for a command line that may run one of `programs`: as its program, or as a word inside it
 * (`xargs apt-get …`, `sh -c 'apt-cache policy x'`, `/usr/bin/mvn`). `pattern` is a regex source for
 * names besides the listed ones.
 */
function programWords(programs, pattern = null) {
  const names = [...programs.map(escapeRe), ...(pattern === null ? [] : [pattern])].join('|');
  return new RegExp(`(?:^|[\\s;&|(\`'"/=])(?:${names})(?=$|[\\s;&|)\`'"])`);
}

/** A test for a command line that names one of these paths (relative to /, or a trailing part of one). */
function pathWords(paths) {
  return new RegExp(`(?:^|[\\s;&|(\`'"/=~])(?:${paths.map(escapeRe).join('|')})(?=$|[/\\s;&|)\`'"*])`);
}

// Commands that take a whole directory with what is under it: what counts as reading a cache above
// which they are pointed. The last operand of some is where it goes.
const TREE_READERS = new Set(['tar', 'bsdtar', 'cp', 'mv', 'rsync', 'zip', '7z', 'cpio', 'mksquashfs']);
const TREE_TARGET_LAST = new Set(['cp', 'mv', 'rsync', 'install', 'ln']);
// Commands that read nothing under a directory they name: they make, remove, own or only look at it.
const DIR_ONLY = new Set(['rm', 'rmdir', 'mkdir', 'chown', 'chmod', 'chgrp', 'touch', 'install', 'ln', 'echo', 'printf', 'test', '[', 'stat',
  'cd', 'pushd', 'popd', 'useradd', 'adduser', 'usermod', 'groupadd', 'addgroup', 'unzip', 'curl', 'wget', 'git', 'true', ':', 'set',
  'export', 'mount', 'umount', 'df', 'dirname', 'basename', 'readlink', 'realpath', 'pwd', 'unset', 'umask', 'sleep', 'id', 'whoami']);
// An option with a directory the command writes to or works from.
const DIR_OPTION = /^--?(?:prefix|root|target|destdir|home|home-dir|output|output-dir)$/;
// The directories above a package index, and above the caches of a home directory.
const INDEX_PARENTS = /^\/(?:var(?:\/(?:lib|cache))?)?$/;
const CACHE_PARENTS = /^\/(?:(?:root|go|home(?:\/[^/]+)?)(?:\/(?:\.cache|\.local(?:\/share)?|go(?:\/pkg)?|pkg))?)?$/;
// A directory literal in the code given to an interpreter (`python3 -c "os.walk('/var/lib')"`).
const CODE_INDEX_PARENT = /['"`]\/var(?:\/(?:lib|cache))?\/?\*{0,2}['"`]/;

/** The working directory a RUN of any stage starts in, or null when the base image's decides it. */
function startDir(env, run) {
  return env.once(`start-dir:${run.index}`, () => {
    const stage = env.model.stages[run.stage];
    let dir = null;
    for (const other of stage === undefined ? [] : lineageInstructions(env.model, stage)) {
      if (other.index >= run.index) break;
      if (other.keyword === 'WORKDIR') dir = joinDir(dir, other.args.trim());
    }
    return dir;
  });
}

/** The directories the commands of a RUN may run in, as far as it shows: where it starts and each cd. */
function dirsOf(env, run) {
  return env.once(`run-dirs:${run.index}`, () => {
    let dir = startDir(env, run);
    const dirs = new Set(dir === null ? [] : [dir]);
    for (const an of env.commands(run)) {
      if (an.programName !== 'cd' && an.programName !== 'pushd') continue;
      const to = an.args.find((w) => !w.text.startsWith('-'))?.text;
      dir = to === undefined || /[$`~*]/.test(to) ? null : joinDir(dir, to);
      if (dir !== null) dirs.add(dir);
    }
    return [...dirs];
  });
}

/** True when a RUN starts in, or changes to, a directory a variable names. */
const unknownDir = (env, run) => env.once(`unknown-dir:${run.index}`, () => {
  const stage = env.model.stages[run.stage];
  return (stage === undefined ? [] : lineageInstructions(env.model, stage)).some((i) => i.index < run.index && i.keyword === 'WORKDIR' && i.args.includes('$'))
    || env.commands(run).some((an) => (an.programName === 'cd' || an.programName === 'pushd') && an.args.some((w) => /[$`]/.test(w.text)));
});

// A value that is a directory above, at or in a package index.
const VAR_DIR = /[=\s"']\/*var(?:\/+(?:lib|cache)(?:\/+(?:apt|apk|dnf|yum|libdnf5|zypp)[^\s"';&|]*)?)?\/*(?=["'\s;&|]|$)/;

/** True when an ENV, an ARG or the RUN itself gives such a directory to a variable (or may). */
const namesVarDir = (env, run) => env.once('var-dir-values', () => env.model.instructions.some((i) => (i.keyword === 'ENV' || i.keyword === 'ARG') && VAR_DIR.test(i.args)))
  || env.once(`var-dir:${run.index}`, () => env.commands(run).some((an) => an.assignments.some((w) => VAR_DIR.test(w.text))));

/** A find that only removes or re-owns what it finds. */
const findOnlyChanges = (an) => {
  const words = an.args.map((w) => w.text);
  const acts = words.flatMap((t, i) => (/^-(?:exec|execdir|ok|okdir)$/.test(t) ? [words[i + 1]] : t === '-delete' ? ['rm'] : []));
  return acts.length > 0 && acts.every((p) => ['rm', 'rmdir', 'chown', 'chmod', 'chgrp', 'touch', 'strip'].includes(p)) && !words.some((t) => /^-(?:f?print|f?ls)/.test(t));
};

/**
 * True when the command `an` of `run` reads a directory `parents` names (one above what is to be
 * removed), by an absolute path, or by one relative to a directory the RUN runs in. `any`: any
 * command but those known not to read it, and also one that names no path but runs in such a
 * directory (`cd /var/lib && grep -r x`), / excepted; else only those that take a tree.
 */
function readsParent(env, run, an, parents, any) {
  const name = an.programName;
  if (an.program === null) return false;
  // A variable may hold such a directory, when the Dockerfile gives one anywhere: whatever the
  // command is (`test -s $LISTS/index`), it may read it.
  if (any && an.words.some((w) => /[$`]/.test(w.text)) && namesVarDir(env, run)) return true;
  if (any ? DIR_ONLY.has(name) || (name === 'ls' && !an.args.some((w) => /^-[A-Za-z]*R|^--recursive$/.test(w.text))) : !TREE_READERS.has(name)) return false;
  // An unpacking command writes the directory it names.
  if (unpackedArgs(an).length > 0) return false;
  if (name === 'find' && findOnlyChanges(an)) return false;
  const dirs = dirsOf(env, run);
  if (any && env.once(`dirs-inside:${run.index}:${parents.source}`, () => dirs.some((d) => d !== '/' && (parents.test(d) || /^\/var\/(?:lib\/apt|cache\/apk)(?:\/|$)/.test(d)))
    || (unknownDir(env, run) && namesVarDir(env, run)))) return true;
  const all = an.args.map((w) => w.text);
  if (any && all.some((t) => CODE_INDEX_PARENT.test(t))) return true;
  let words = all.filter((t, i) => (!t.startsWith('-') || /^(?:-C.|--directory=)/.test(t)) && !(i > 0 && DIR_OPTION.test(all[i - 1])));
  if (TREE_TARGET_LAST.has(name) && !all.some((t) => /^(?:-t|--target-directory)/.test(t))) words = words.slice(0, -1);
  return words.some((w) => {
    // A glob stands for what is in the directory before it.
    const given = w.replace(/^(?:-C|--directory=)/, '');
    const glob = given.search(/[*?[]/);
    const t = glob < 0 ? given : `${given.slice(0, given.lastIndexOf('/', glob) + 1)}.`;
    if (t === '' || /[`~]/.test(t)) return false;
    // A variable may hold such a directory, when the Dockerfile gives one anywhere.
    if (t.includes('$')) return any && namesVarDir(env, run);
    if (t.startsWith('/')) return parents.test(joinDir(null, t) ?? t);
    // A relative path is one word of a directory listing, or `.`.
    return /^(?:\.{1,2}|\.?\/?(?:var|lib|cache))(?:\/|$)/.test(t) && env.once(`dirs-word:${run.index}:${parents.source}:${t}`, () => dirs.some((d) => parents.test(joinDir(d, t))));
  });
}

/** The text of an analyzed command, its redirections included. */
const commandText = (an) => [...an.words, ...an.redirects.map((r) => r.word)].map((w) => w.text).join(' ');

/** The heredoc bodies of an instruction: text no analyzed command of it may show (`RUN python3 <<EOF`). */
const heredocText = (ins) => (ins.heredocs ?? []).map((h) => h.body).join('\n');

/** The stage a `--from` / `from=` value names, or null (an image, a build context, a variable). */
function stageNamed(model, ref) {
  const name = String(ref).toLowerCase();
  return model.stages.find((s) => s.name !== null && s.name.toLowerCase() === name)
    ?? (/^\d+$/.test(name) ? model.stages[Number(name)] ?? null : null);
}

/** What a COPY/ADD --from or a RUN --mount from= takes out of another stage: [{ from, source }]. */
function stageTakes(ins) {
  const out = [];
  if ((ins.keyword === 'COPY' || ins.keyword === 'ADD') && typeof ins.flags?.from === 'string') {
    let words = null;
    if (ins.args.trim().startsWith('[')) {
      try {
        const argv = JSON.parse(ins.args);
        if (Array.isArray(argv)) words = argv.map(String);
      } catch {
        words = null;
      }
    }
    if (words === null) words = ins.args.trim().split(/\s+/);
    // Unparsed: everything the stage holds may be taken.
    const sources = words.length > 1 ? words.slice(0, -1) : ['/'];
    for (const source of sources) out.push({ from: ins.flags.from, source });
  }
  if (ins.keyword === 'RUN' && typeof ins.flags?.mount === 'string') {
    for (const spec of ins.flags.mount.split('\n')) {
      const kv = Object.fromEntries(spec.split(',').map((p) => {
        const at = p.indexOf('=');
        return at < 0 ? [p.trim(), ''] : [p.slice(0, at).trim(), p.slice(at + 1).trim()];
      }));
      if (kv.from === undefined) continue;
      out.push({ from: kv.from, source: kv.source ?? kv.src ?? '/' });
    }
  }
  return out;
}

/** True when a path taken from a stage may hold one of `dirs` (paths relative to /), or lie inside one. */
function takesFrom(source, dirs) {
  if (/[$*?[\]{}]/.test(source)) return true;
  const p = source.replace(/^(?:\.?\/)+/, '').replace(/\/+$/, '');
  return dirs.some((d) => p === '' || p === '.' || d === p || d.startsWith(`${p}/`) || p.startsWith(`${d}/`));
}

/** Every stage's chain of instructions (lineageInstructions), with each instruction's position in it. */
function stageChains(env) {
  return env.once('stage-chains', () => env.model.stages.map((stage) => {
    const chain = lineageInstructions(env.model, stage);
    return { stage, chain, at: new Map(chain.map((i, k) => [i.index, k])) };
  }));
}

/** What every COPY/ADD --from and RUN --mount from= of the Dockerfile takes out of a stage. */
function allTakes(env) {
  return env.once('stage-takes', () => env.model.instructions.flatMap((other) => stageTakes(other).map((t) => ({ other, ...t }))));
}

/**
 * A step outside the final image's own lineage that still reads what `ins` leaves in `dirs`, or null.
 * The RUNs of the other stages built FROM the stage of `ins` (directly or through another) start from
 * the filesystem it leaves; `use(run)` says what such a RUN does with it, as indexUse does ('needs',
 * 'refreshes', 'opaque' with the program, or null). Their ONBUILD triggers, and their start commands
 * when `start(text)` says they read it, count as well. A COPY --from or RUN --mount from= of one of
 * those stages (or of the stage of `ins`) takes it out whole. None of them can be merged with `ins`:
 * a cleanup in `ins` changes what they see.
 * Every stage counts, whether or not the final image needs it: `docker build --target` builds it.
 * @returns {string|null} why, for the evidence
 */
function outsideReader(env, ins, dirs, use, start = () => false) {
  const { model } = env;
  if (model === null) return null;
  const own = env.once('own-stages', () => new Set(env.lineage.map((i) => i.stage)));
  const descendants = new Set();
  for (const { stage, chain, at: posIn } of stageChains(env)) {
    const at = posIn.get(ins.index);
    if (at === undefined) continue;
    descendants.add(stage.index);
    if (own.has(stage.index)) continue;
    const where = `in the stage ${stage.name ?? stage.index} built from this one`;
    for (let k = at + 1; k < chain.length; k++) {
      const other = chain[k];
      // A step of the final lineage is read as a lineage step (indexReaders); here only the other stages'.
      if (other.keyword === 'RUN') {
        const u = use(other);
        if (u?.what === 'refreshes') break;
        if (own.has(other.stage)) continue;
        if (u?.what === 'needs') return `the RUN on ${lines(other)}, ${where}, reads it`;
        if (u?.what === 'opaque') return `the RUN on ${lines(other)}, ${where}, runs ${u.program}, a program whose steps this file does not show, and may read it`;
      } else if (own.has(other.stage)) continue;
      else if (other.keyword === 'ONBUILD' && triggerRuns(other)) return `the ONBUILD on ${lines(other)}, ${where}, runs a step in every image built from that stage, which may read it`;
      else if (START_KEYWORDS.has(other.keyword) && start(startText(other))) return `the ${other.keyword} on ${lines(other)}, ${where}, reads it when the container starts`;
    }
  }
  for (const { other, from, source } of allTakes(env)) {
    const stage = stageNamed(model, from);
    if (stage !== null && descendants.has(stage.index) && takesFrom(source, dirs)) {
      return `the ${other.keyword} on ${lines(other)} takes ${source} from the stage ${stage.name ?? stage.index}, which holds it`;
    }
  }
  return null;
}

// ---------------------------------------------------------------- steps this file does not show

// Programs whose steps this file cannot see, and which may therefore run apt-get, npm or go
// themselves: a program a path names (./install.sh, /srv/setup) unless it is a system program
// (/usr/bin, /usr/local/bin, …) or a tool these rules know by name (/opt/venv/bin/pip, ./gradlew);
// a program a COPY or ADD of this image brought in (but such a known tool: COPY --from=composer:2),
// by its path or (in a PATH directory) by its name; a `*.sh` named bare; a shell given a script file or its standard input (`sh x.sh`,
// `curl … | sh`); a file sourced into the shell (`.`, `source`); and the build drivers that run
// what a Makefile or build script says (make, ninja, `cmake --build`, `cmake -P`). The same holds
// for the program a runner starts (xargs, timeout, exec, gosu, find -exec, …) and for the commands
// of a `sh -c` string. An interpreter given a script (`python x.py`, `node build.js`) counts as the
// interpreter, which these rules know: such a script fetching packages itself is not looked for.
// `npm run`, `yarn <script>` and the like run the project's own scripts: opaque only where a
// family says so (cache-mount, for the caches of go, cargo, Maven, Gradle and Composer).
const BUILD_DRIVERS = new Set(['make', 'gmake', 'bmake', 'ninja', 'samu']);
const SYSTEM_PROGRAM = /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$/;
const KNOWN_PROGRAMS = new Set([...APT_PROGRAMS, 'apk', ...RPM_PROGRAMS, 'pip', 'pip3', 'uv', 'uvx', 'poetry', 'pipenv', 'pipx', 'npm', 'npx',
  'yarn', 'pnpm', 'pnpx', 'corepack', 'go', 'cargo', 'rustup', 'rustc', 'mvn', 'mvnw', 'gradle', 'gradlew', 'composer', 'gem', 'bundle',
  'bundler', 'ccache', 'git', 'curl', 'wget', 'tar', 'unzip']);
const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
// Commands that run the program named by an operand: the options of theirs that take a value, and
// how many operands come before the program (timeout's duration, gosu's user).
const RUNNERS = {
  xargs: [['-a', '-d', '-E', '-e', '-I', '-L', '-l', '-n', '-P', '-s', '--arg-file', '--delimiter', '--eof', '--replace', '--max-lines',
    '--max-args', '--max-procs', '--max-chars', '--process-slot-var'], 0],
  timeout: [['-s', '-k', '--signal', '--kill-after'], 1],
  exec: [['-a'], 0],
  command: [[], 0],
  gosu: [[], 1],
  'su-exec': [[], 1],
  chroot: [['--userspec', '--groups', '--skip-chdir'], 1],
  setsid: [[], 0],
  stdbuf: [['-i', '-o', '-e'], 0],
  ionice: [['-c', '-n', '-p'], 0],
  flock: [['-w', '-E', '--timeout', '--conflict-exit-code'], 1],
  unbuffer: [[], 0],
  'dumb-init': [[], 0],
  tini: [[], 0],
};
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const PACKAGE_SCRIPTS = new Set(['npm', 'npx', 'yarn', 'pnpm', 'pnpx', 'bun', 'bunx']);

/** The command a runner (RUNNERS, find -exec) starts, analyzed as a command of its own, or null. */
function innerCommand(an) {
  const name = an.programName;
  let rest = null;
  if (name === 'find') {
    const k = an.args.findIndex((w) => FIND_EXEC.has(w.text));
    if (k >= 0) {
      rest = an.args.slice(k + 1);
      const end = rest.findIndex((w) => w.text === ';' || w.text === '+');
      if (end >= 0) rest = rest.slice(0, end);
    }
  } else if (name !== null && Object.hasOwn(RUNNERS, name)) {
    if (name === 'command' && an.args.some((w) => w.text === '-v' || w.text === '-V')) return null;
    const [valued, skip] = RUNNERS[name];
    let k = 0;
    while (k < an.args.length && an.args[k].text.startsWith('-') && an.args[k].text !== '-') {
      if (an.args[k].text === '--') {
        k++;
        break;
      }
      k += valued.includes(an.args[k].text) ? 2 : 1;
    }
    rest = an.args.slice(k + skip);
  }
  if (rest === null || rest.length === 0) return null;
  return analyzeSegment({ words: rest, redirects: [] });
}

/** The commands of a `sh -c` string: { commands } (analyzed), { broken: true } (unreadable), or null (not one). */
function shellString(an) {
  if (an.programName === null || !SHELLS.has(an.programName) || an.programName === 'busybox') return null;
  const c = an.args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.text));
  if (c < 0 || !an.args[c + 1]) return null;
  try {
    return { commands: tokenize(an.args[c + 1].text).map((seg) => analyzeSegment(seg)) };
  } catch {
    return { broken: true };
  }
}

/** The executables COPY and ADD steps of this image brought in: their paths, and their names in a PATH directory. */
function copiedPrograms(env) {
  return env.once('copied-programs', () => {
    const pathVar = (env.index.config?.env ?? []).find((e) => String(e).startsWith('PATH='));
    const dirs = new Set((pathVar ? String(pathVar).slice(5) : DEFAULT_PATH).split(':').map((d) => d.replace(/\/+$/, '')));
    const paths = new Set();
    const names = new Set();
    for (const [layer, ins] of env.targetByLayer) {
      if (ins.keyword !== 'COPY' && ins.keyword !== 'ADD') continue;
      const L = env.index.layers[layer];
      for (let i = L.fileStart; i < L.fileEnd; i++) {
        const e = env.index.files[i];
        if (e.type !== 'symlink' && !((e.type === 'file' || e.type === 'hardlink') && (e.mode & 0o111) !== 0)) continue;
        const at = e.path.lastIndexOf('/');
        paths.add(`/${e.path}`);
        if (dirs.has(at < 0 ? '' : `/${e.path.slice(0, at)}`)) names.add(e.path.slice(at + 1));
      }
    }
    return { paths, names };
  });
}

/**
 * The program of the command `an` whose steps this file does not show (see BUILD_DRIVERS), as it
 * reads in the Dockerfile, or null. `scripts`: a package manager running the project's scripts counts too.
 */
function opaqueProgram(env, an, scripts) {
  if (an.program === null || an.programName === null) return null;
  const name = an.programName;
  const text = an.program.text;
  const operand = an.args.find((w) => !w.text.startsWith('-'))?.text ?? null;
  if (name === 'source' || name === '.') return `\`${text}${operand === null ? '' : ` ${operand}`}\``;
  if (SHELLS.has(name) && name !== 'busybox') {
    if (an.args.some((w) => /^-[a-z]*c[a-z]*$/.test(w.text) || w.text === '--version' || w.text === '--help')) return null;
    return operand === null || operand === '-' ? `${name} with commands from its standard input` : `\`${name} ${operand}\``;
  }
  if (BUILD_DRIVERS.has(name)) return `\`${name}\``;
  if (name === 'cmake' && an.args.some((w) => w.text === '-P' || w.text === '--build' || w.text.startsWith('--build='))) return '`cmake`';
  if (scripts && PACKAGE_SCRIPTS.has(name)) return `\`${name}\` (the project's scripts)`;
  // A tool these rules know by name is that tool wherever it comes from (COPY --from=composer:2 /usr/bin/composer).
  if (KNOWN_PROGRAMS.has(name) || INTERPRETERS.test(name) || /^(?:pip|python|pypy)[\d.]*$/.test(name)) return null;
  const copied = copiedPrograms(env);
  if (text.includes('/')) return copied.paths.has(text) || !SYSTEM_PROGRAM.test(text) ? `\`${text}\`` : null;
  if (copied.names.has(name) || /\.(?:sh|bash)$/.test(name)) return `\`${text}\``;
  return null;
}

/** The opaque program the command `an` runs, itself, through a runner, or in its `sh -c` string, or null. */
function opaqueIn(env, an, scripts, depth = 0) {
  const own = opaqueProgram(env, an, scripts);
  if (own !== null || depth >= 4) return own;
  const inner = innerCommand(an);
  if (inner !== null) {
    const o = opaqueIn(env, inner, scripts, depth + 1);
    if (o !== null) return o;
  }
  const nested = shellString(an);
  if (nested?.broken) return `\`${an.programName} -c\` with a string this file cannot read`;
  for (const c of nested?.commands ?? []) {
    const o = opaqueIn(env, c, scripts, depth + 1);
    if (o !== null) return o;
  }
  return null;
}

// Instructions whose text the container runs when it starts (HEALTHCHECK: while it runs).
const START_KEYWORDS = new Set(['CMD', 'ENTRYPOINT', 'HEALTHCHECK']);
// What an ONBUILD trigger of these kinds does runs no program (a COPY of the child's context, a
// variable, a label): every other trigger may run anything in the image built from this one.
const INERT_TRIGGERS = new Set(['COPY', 'ADD', 'ENV', 'ARG', 'LABEL', 'EXPOSE', 'WORKDIR', 'USER', 'VOLUME', 'STOPSIGNAL', 'SHELL', 'MAINTAINER']);

/** The command text of a CMD, ENTRYPOINT or HEALTHCHECK instruction. */
const startText = (ins) => (ins.form === 'exec' && Array.isArray(ins.argv) ? ins.argv.join(' ') : ins.args ?? '');
/** True when an ONBUILD's trigger may run a program. */
const triggerRuns = (ins) => !INERT_TRIGGERS.has((/^\S+/.exec(ins.args ?? '')?.[0] ?? '').toUpperCase());

/**
 * The ONBUILD of the lineage whose trigger fires after lineage position `at` and no later than
 * position `stop`, or null. A trigger of a stage fires at the start of the next lineage stage
 * built from it (position: that stage's first step), or in an image built from the final one
 * (position: the lineage's end).
 */
function laterTrigger(env, at, stop) {
  const triggers = env.once('onbuild-triggers', () => {
    const out = [];
    const n = env.lineage.length;
    for (let i = 0; i < n; i++) {
      const ins = env.lineage[i];
      if (ins.keyword !== 'ONBUILD' || !triggerRuns(ins)) continue;
      let fire = i + 1;
      while (fire < n && env.lineage[fire].stage === ins.stage) fire++;
      out.push({ ins, fire });
    }
    return out;
  });
  return triggers.find((t) => t.fire > at && t.fire <= stop)?.ins ?? null;
}

/**
 * The first start command of the final image that `reads(text)` says reads something, as a reason
 * ending in what it reads (`what`), or null: a CMD, ENTRYPOINT or HEALTHCHECK of the lineage (in
 * either form), or the image's own Entrypoint and Cmd (a base image's, when the Dockerfile sets none).
 * Not seen: a start command that runs a script file which then reads it.
 */
function startReader(env, key, reads, what) {
  return env.once(`start-reader:${key}`, () => {
    for (const ins of env.lineage) {
      if (START_KEYWORDS.has(ins.keyword) && reads(startText(ins))) return `the ${ins.keyword} on ${lines(ins)} reads ${what} when the container starts`;
    }
    const config = [...(env.index.config?.entrypoint ?? []), ...(env.index.config?.cmd ?? [])].map(String).join(' ');
    if (config !== '' && reads(config)) return `the image's start command (${config.length > 60 ? `${config.slice(0, 57)}…` : config}) reads ${what}`;
    const script = startScripts(env).find((f) => reads(f.text));
    return script === undefined ? null : `the start script /${script.path} reads ${what} when the container starts`;
  });
}

/** The text of each file the start command may run that the image holds as a script (start-files.js). */
function startScripts(env) {
  return env.once('start-scripts', () => {
    const wanted = startPaths(env.index.config);
    const out = [];
    for (const c of env.index.captured ?? []) {
      if (!wanted.has(c.path) || env.fs.visible.get(c.path) !== c.file) continue;
      const text = startFileText(c);
      if (text !== null) out.push({ path: c.path, text });
    }
    return out;
  });
}

// What reads a package manager's index (package lists, repository metadata). Prefer counting a
// program that does not over missing one that does: a reader left out gets a different answer.
//   apt: every apt-* program reads /var/lib/apt/lists (apt-cache policy/show/search, apt-mark,
//   apt-file, apt-show-versions, …), and so do aptitude, add-apt-repository, unattended-upgrades,
//   gdebi and mk-build-deps; apt-key, apt-config, apt-ftparchive, apt-extracttemplates and
//   apt-sortpkgs read only configuration or the files they are given. dpkg and dpkg-query read
//   /var/lib/dpkg, never the lists.
const APT_INDEX_WORDS = programWords(['apt', 'aptitude', 'add-apt-repository', 'unattended-upgrade', 'unattended-upgrades', 'gdebi', 'mk-build-deps', 'synaptic'],
  'apt-(?!(?:key|config|ftparchive|extracttemplates|sortpkgs)(?=$|[\\s;&|)`\'"]))[\\w.+-]+');
const APT_INDEX_PATHS = pathWords(['var/lib/apt', 'apt/lists', 'cache/apt']);
//   apk: every applet reads /var/cache/apk (add, info, search, policy, list, fetch, dot, version, …)
//   except these, which read only the installed database or the files given.
const APK_INDEX_FREE = new Set(['del', 'audit', 'verify', 'manifest']);
const APK_WORDS = programWords(['apk']);
const APK_INDEX_PATHS = pathWords(['cache/apk', 'apk']);
//   rpm: dnf, yum, microdnf, zypper and the dnf/yum utilities read the metadata cache; rpm itself
//   reads only its database and the files given.
const RPM_INDEX_PROGRAMS = ['dnf', 'dnf5', 'dnf-3', 'yum', 'microdnf', 'zypper', 'tdnf', 'repoquery', 'yumdownloader', 'yum-builddep',
  'yum-config-manager', 'dnf-builddep', 'debuginfo-install', 'package-cleanup'];
const RPM_INDEX_WORDS = programWords(RPM_INDEX_PROGRAMS);
const RPM_INDEX_PATHS = pathWords(['cache/dnf', 'cache/yum', 'cache/libdnf5', 'cache/zypp', 'cache/PackageKit', 'dnf', 'yum', 'libdnf5', 'zypp']);

/**
 * What a RUN does with a package index, command by command, as indexReaders takes it, once per
 * RUN: `fam.own(an)` decides a command of the manager itself ('refreshes', 'needs', 'none' to read
 * on, or undefined when it is not one); any other command that may run the manager (`words`) or
 * names the index (`paths`, other than to remove it) needs it; a command that runs a program
 * whose steps this file does not show is 'opaque' (opaqueIn); a heredoc body naming the manager or
 * the index needs it.
 * @returns {{ what: 'needs'|'refreshes'|'opaque', program?: string }|null}
 */
function indexUse(env, run, fam) {
  return env.once(`index-use:${fam.key}:${run.index}`, () => {
    for (const an of env.commands(run)) {
      const decided = fam.own(an);
      if (decided === 'refreshes' || decided === 'needs') return { what: decided };
      if (decided === 'none') continue;
      const text = commandText(an);
      // A program named by a variable may be the manager.
      if (an.programName === null && an.program !== null && /\$/.test(an.program.text)) return { what: 'needs' };
      if (fam.words.test(text)) return { what: 'needs' };
      if (an.programName !== 'rm' && (fam.paths.test(text) || readsParent(env, run, an, INDEX_PARENTS, true))) return { what: 'needs' };
      const program = opaqueIn(env, an, false);
      if (program !== null) return { what: 'opaque', program };
    }
    const body = heredocText(run);
    return body !== '' && (fam.words.test(body) || fam.paths.test(body)) ? { what: 'needs' } : null;
  });
}

const INDEX_FAMILIES = {
  apt: {
    key: 'apt',
    what: 'the package lists',
    words: APT_INDEX_WORDS,
    paths: APT_INDEX_PATHS,
    own: (an) => {
      if (an.programName === null || !APT_PROGRAMS.has(an.programName)) return undefined;
      const sub = parseArgs(an.args).operands[0]?.word.text;
      // Known residual: an `apt-get update` that cannot reach a repository (an offline build, a mirror
      // down) warns, keeps the lists it had and exits 0, so the RUNs after it read the old lists after
      // all. Taken as a refresh, the lists are removed before it: such a build then fails to install.
      // Counting it as a reader instead would merge every later update into the first RUN; not done.
      if (sub === 'update') return 'refreshes';
      // `clean` only empties /var/cache/apt/archives; every other sub-command (remove and autoremove
      // too) builds apt's cache from the lists.
      return sub === 'clean' ? 'none' : 'needs';
    },
  },
  apk: {
    key: 'apk',
    what: 'the index',
    words: APK_WORDS,
    paths: APK_INDEX_PATHS,
    own: (an) => {
      if (an.programName !== 'apk') return undefined;
      const parsed = parseArgs(an.args);
      const sub = parsed.operands[0]?.word.text;
      if (sub === 'update') return 'refreshes';
      if (sub !== undefined && APK_INDEX_FREE.has(sub)) return 'none';
      // --no-cache reads no index from the cache and writes none: the RUNs after it still read the old one.
      if (hasOpt(parsed, 'no-cache')) return 'none';
      return hasOpt(parsed, 'update-cache', 'U') ? 'refreshes' : 'needs';
    },
  },
  rpm: {
    key: 'rpm',
    what: 'the metadata',
    words: RPM_INDEX_WORDS,
    paths: RPM_INDEX_PATHS,
    own: (an) => (an.programName !== null && RPM_INDEX_PROGRAMS.includes(an.programName) ? 'needs' : undefined),
  },
};

/** outsideReader for a package index: the RUNs, triggers and start commands of the other stages, as the lineage's. */
const indexOutside = (env, ins, dirs, fam) => outsideReader(env, ins, dirs, (run) => indexUse(env, run, fam),
  (text) => fam.words.test(text) || fam.paths.test(text));

// The logs a package manager writes into the RUN that runs it, by manager. A layer's `logs` finding is
// taken out only when every file in it is one of these: its bytes are one number, claimed whole.
const PACKAGE_LOGS = {
  apt: /^var\/log\/(?:apt\/[^/]+|dpkg\.log|alternatives\.log)$/,
  apk: /^var\/log\/apk\.log$/,
  rpm: /^var\/log\/(?:dnf[\w.-]*\.log|yum\.log)$/,
};
// What no rule can see: a start command that runs a script file, which then reads what was removed.
const UNSEEN_START = 'The script a CMD or ENTRYPOINT names was read when the image holds it as text; not looked into: what it runs in turn, or a compiled program, which could still read it then.';
const LOGS_ONLY_NOTE = 'The package manager\'s own history logs are removed, including entries a base image already held; nothing in this Dockerfile reads them.';
// An instruction that mentions /var/log or one of those files may read them.
const LOG_WORDS = /var\/log|\b(?:dpkg|alternatives|apk|yum|dnf[\w.-]*|history|term|eipp)\.log\b/;

/**
 * The package manager's own logs left in the layer of a RUN, and the `rm -rf` that takes them out
 * at the end of the RUN (`last`: the RUN that ends up holding the cleanup), or null: the layer holds
 * other logs too, or a later instruction names a log.
 * @returns {{ claim: object, command: string, evidence: string[] }|null}
 */
function packageLogs(env, layer, kind, last) {
  const found = env.junkIn(layer, ['logs']);
  if (found.length !== 1 || found[0].partial) return null;
  const paths = env.paths(found[0]).sort();
  if (paths.length === 0 || !paths.every((p) => PACKAGE_LOGS[kind].test(p))) return null;
  if (env.lineage.slice(env.pos.get(last.index) + 1).some((later) => LOG_WORDS.test(later.raw))) return null;
  // A log the base image already has is written again by this RUN: its older entries go with the copy.
  const earlier = new Set();
  for (let i = 0; i < env.index.layers[layer].fileStart; i++) {
    const e = env.index.files[i];
    if (e.type === 'file' || e.type === 'hardlink') earlier.add(e.path);
  }
  const existed = paths.filter((p) => earlier.has(p));
  return {
    claim: claim('junk', found[0]),
    command: `rm -rf ${paths.map((p) => quote(`/${p}`)).join(' ')}`,
    evidence: [
      `${fmt(found[0].bytes)} of package manager logs (${paths.slice(0, 3).map((p) => `/${p}`).join(', ')}${paths.length > 3 ? ', …' : ''}) are stored in this layer; nothing later in the Dockerfile names them.`,
      ...(existed.length > 0 ? [`${existed.length === 1 ? `/${existed[0]} is` : `${existed.length} of them are`} also in an earlier layer: removing the copy this RUN wrote drops the earlier entries from the image too.`] : []),
    ],
  };
}

/** The cache directories holding these files, or null when one of them is in no known cache. */
function cacheRoots(paths) {
  const roots = new Set();
  for (const p of paths) {
    let root = null;
    for (const marker of CACHE_MARKERS) {
      const at = `/${p}`.indexOf(`/${marker}/`);
      if (at >= 0) {
        root = p.slice(0, at + marker.length);
        break;
      }
    }
    if (root === null) {
      const m = /^((?:var\/)?tmp\/[^/]+)\//.exec(p);
      if (m) root = m[1];
    }
    if (root === null) return null;
    roots.add(root);
  }
  return [...roots].sort();
}

/** True when the image's own start command names one of these tools. */
function runtimeUses(env, tools) {
  const words = [...(env.index.config?.entrypoint ?? []), ...(env.index.config?.cmd ?? [])]
    .flatMap((w) => String(w).split(/[\s;&|]+/)).map((w) => w.split('/').pop());
  return words.find((w) => tools.includes(w)) ?? null;
}

// A path is looked up, not searched for: every string pathWords([s]) would find in a RUN's text, of
// up to PATH_TOKEN_SEGMENTS segments (the longest cache needle, go/pkg/mod/cache/download, has 5),
// is a token of that RUN. A needle holding a character that ends a path, or more segments, is
// searched for with pathWords instead.
const PATH_TOKEN_SEGMENTS = 6;
const PATH_BREAK = /[\s;&|()`'"=~*]/;
// The characters besides `/` after which pathWords lets a path start, and before which it lets one end.
const PATH_BEFORE = /[\s;&|(`'"=~]/;
const PATH_AFTER = /[\s;&|)`'"*]/;
const tokenNeedle = (n) => n !== '' && !PATH_BREAK.test(n) && n.split('/').length <= PATH_TOKEN_SEGMENTS;

/** Adds to `out` the path tokens of `text` (see PATH_TOKEN_SEGMENTS). */
function addPathTokens(text, out) {
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && PATH_BREAK.test(text[i])) i++;
    let j = i;
    while (j < n && !PATH_BREAK.test(text[j])) j++;
    if (j > i) {
      const startOk = i === 0 || PATH_BEFORE.test(text[i - 1]);
      const endOk = j === n || PATH_AFTER.test(text[j]);
      const segs = text.slice(i, j).split('/');
      for (let a = startOk ? 0 : 1; a < segs.length; a++) {
        let token = '';
        for (let b = a; b < segs.length && b - a < PATH_TOKEN_SEGMENTS; b++) {
          token = b === a ? segs[a] : `${token}/${segs[b]}`;
          if (b === segs.length - 1 && !endOk) break;
          if (token !== '') out.add(token);
        }
      }
    }
    i = j;
  }
  return out;
}

// Every heredoc body is read as text as well, the RUN's own script too: what the split of its
// commands may have missed is still found by name.
const heredocFed = (run) => heredocText(run);

/** The path tokens of a RUN, once: of each of its commands but an `rm`, and of a heredoc body fed to a program. */
function runPathTokens(env, run) {
  return env.once(`path-tokens:${run.index}`, () => {
    const out = new Set();
    for (const an of env.commands(run)) if (an.programName !== 'rm') addPathTokens(commandText(an), out);
    addPathTokens(heredocFed(run), out);
    return out;
  });
}

/** For each path token, the lineage positions of the RUNs holding it, ascending. */
function lineagePathIndex(env) {
  return env.once('lineage-path-index', () => {
    const index = new Map();
    env.lineage.forEach((run, i) => {
      if (run.keyword !== 'RUN') return;
      for (const t of runPathTokens(env, run)) {
        if (!index.has(t)) index.set(t, []);
        index.get(t).push(i);
      }
    });
    return index;
  });
}

/** True when a RUN names one of `needles` other than to remove it (pathWords, looked up where it can be). */
function namesPath(env, run, needles, regex) {
  const tokens = runPathTokens(env, run);
  if (needles.some((n) => tokenNeedle(n) && tokens.has(n))) return true;
  if (needles.every(tokenNeedle)) return false;
  const body = heredocFed(run);
  return env.commands(run).some((an) => an.programName !== 'rm' && regex.test(commandText(an))) || (body !== '' && regex.test(body));
}

/** The cache family readers of a cache's directories (see laterCacheReader). */
function cacheSpec(roots, categories) {
  const tools = new Set();
  const needles = new Set();
  let opaque = false;
  let scripts = false;
  for (const root of roots) {
    const marker = CACHE_MARKERS.find((m) => `/${root}`.endsWith(`/${m}`)) ?? null;
    if (marker === null) {
      needles.add(root);
      for (const c of categories) for (const t of CATEGORY_READERS[c] ?? []) tools.add(t);
      opaque = true;
      if (categories.includes('build-cache')) scripts = true;
      continue;
    }
    const segs = marker.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/');
      if (!GENERIC_CACHE_WORDS.has(prefix)) needles.add(prefix);
    }
    const group = CACHE_READERS.findIndex(([markers]) => markers.includes(marker));
    for (const t of CACHE_READERS[group][1]) tools.add(t);
    // A compiler behind ccache writes the same output with or without a hit: a Makefile or script
    // reaching it changes nothing. Every other cache may be read by a program this file does not
    // show; the caches of go, cargo, Maven, Gradle and Composer also by the project's npm, yarn or
    // pnpm scripts (a napi-rs or esbuild build runs cargo or go), which never read npm's own cache.
    if (!CCACHE_MARKERS.includes(marker)) {
      opaque = true;
      if (group > 0) scripts = true;
    }
  }
  const list = [...tools].sort();
  return {
    tools,
    needles: [...needles].sort(),
    words: list.length > 0 ? programWords(list) : /(?!)/,
    paths: needles.size > 0 ? pathWords([...needles]) : /(?!)/,
    opaque,
    scripts,
    roots: [...roots],
    key: JSON.stringify([list, opaque, scripts]),
  };
}
const CCACHE_MARKERS = ['.cache/ccache', '.ccache'];

/**
 * What a RUN does with a cache by its tools, once per RUN and family: runs a tool of the cache
 * to resolve or fetch packages (CACHE_FETCHES), a program named by a variable, the tool as a word
 * of another command, or a program whose steps this file does not show (opaqueProgram, where the
 * family counts those).
 * @returns {{ what: 'needs'|'opaque', program?: string }|null}
 */
function cacheToolUse(env, run, spec) {
  return env.once(`cache-tool:${spec.key}:${run.index}`, () => {
    const HIT = { what: 'needs' };
    const segmentReads = (an, depth) => {
      // A program named by a variable may be the tool.
      if (an.programName === null) return an.program !== null && /[$`]/.test(an.program.text) ? HIT : null;
      if (spec.tools.has(an.programName)) return (CACHE_FETCHES[an.programName] ?? (() => true))(an) ? HIT : null;
      if (depth < 4) {
        // `sh -c '…'`: the commands of the string, each as its own.
        const nested = shellString(an);
        if (nested?.broken) return HIT;
        if (nested) {
          for (const c of nested.commands) {
            const r = segmentReads(c, depth + 1);
            if (r) return r;
          }
          return null;
        }
        // The program a runner starts (xargs, find -exec, timeout, …), as its own command.
        const inner = innerCommand(an);
        const r = inner === null ? null : segmentReads(inner, depth + 1);
        if (r) return r;
      }
      if (spec.opaque) {
        const program = opaqueProgram(env, an, spec.scripts);
        if (program !== null) return { what: 'opaque', program };
      }
      // The tool as a word of another command (a wrapper this file does not know): its sub-command
      // is not known, so it reads.
      return spec.words.test(commandText(an)) ? HIT : null;
    };
    for (const an of env.commands(run)) {
      const r = segmentReads(an, 0);
      if (r) return r;
    }
    const body = heredocFed(run);
    return body !== '' && spec.words.test(body) ? HIT : null;
  });
}

/** True when a RUN copies or archives a directory above the caches of a home directory. */
const takesCacheTree = (env, run) => env.once(`cache-tree:${run.index}`, () => env.commands(run).some((an) => readsParent(env, run, an, CACHE_PARENTS, false)));

/** cacheToolUse, or a RUN that names the cache's directories, by a pattern too, or runs inside them. */
const cacheUse = (env, run, spec) => cacheToolUse(env, run, spec)
  ?? (namesPath(env, run, spec.needles, spec.paths) || takesCacheTree(env, run) || varCacheRead(env, run, spec)
    || globCacheRead(env, run, spec.roots) || runsInCache(env, run, spec.roots) ? { what: 'needs' } : null);

// A shell pattern in a word (`/root/.n*`, `~/.cache/p?p`, `[.]npm`).
const GLOB_WORD = /[*?[]/;

/** A test for one path segment of a pattern: `*`, `?` and `[…]` within the segment. */
function segmentTest(seg) {
  if (!GLOB_WORD.test(seg)) return (name) => name === seg;
  let src = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '*') src += '[^/]*';
    else if (c === '?') src += '[^/]';
    else if (c === '[') {
      const end = seg.indexOf(']', i + 2);
      if (end < 0) src += '\\[';
      else {
        src += '[^/]';
        i = end;
      }
    } else src += escapeRe(c);
  }
  const re = new RegExp(`^${src}$`);
  return (name) => re.test(name);
}

/**
 * True when the absolute pattern `path` may name a cache root, a directory above one or a path
 * in one: every segment both have matches. A `..` is taken as able to reach anywhere.
 */
function patternReaches(path, roots) {
  const segs = path.split('/').filter((x) => x !== '' && x !== '.');
  if (segs.includes('..')) return true;
  return roots.some((r) => {
    const rs = r.split('/');
    for (let k = 0; k < Math.min(segs.length, rs.length); k++) if (!segmentTest(segs[k])(rs[k])) return false;
    return true;
  });
}

/** True when a command of the RUN (but `rm`) has a pattern word that may name a cache root or a path in it (audit 14, d5i). */
const globCacheRead = (env, run, roots) => env.once(`glob-cache:${run.index}:${roots.join('|')}`, () => {
  const dirs = dirsOf(env, run);
  return env.commands(run).some((an) => an.programName !== 'rm' && [an.program, ...an.args].some((w) => {
    if (w === null || !GLOB_WORD.test(w.text)) return false;
    const t = w.text.replace(/^["']|["']$/g, '');
    const paths = t.startsWith('/') ? [t] : t.startsWith('~') ? [`/root${t.slice(1)}`, `/home/*${t.slice(1).replace(/^[^/]*/, '')}`]
      : dirs.length === 0 ? [`/*/${t}`, `/${t}`] : dirs.map((d) => `${d}/${t}`);
    return paths.some((p) => patternReaches(p, roots));
  }));
});

/** True when the RUN starts in or changes to a directory at or in a cache root (`WORKDIR /root/.npm`, `cd ~/.npm`). */
const runsInCache = (env, run, roots) => dirsOf(env, run).some((d) => roots.some((r) => `${d}/`.startsWith(`/${r}/`)))
  || env.commands(run).some((an) => (an.programName === 'cd' || an.programName === 'pushd')
    && an.args.some((w) => /^~(?:\/|$)/.test(w.text) && patternReaches(`/root${w.text.slice(1)}`, roots)));

/** True when an ENV or ARG names the cache (or a directory above it) and the RUN uses a variable in a path. */
const varCacheRead = (env, run, spec) => env.once(`var-cache:${spec.key}:${spec.needles.join('|')}`, () => env.model.instructions.some((i) => (i.keyword === 'ENV' || i.keyword === 'ARG')
  && (spec.paths.test(i.args) || /[=\s"']\/+(?:root|home(?:\/[^/\s"']+)?)\/*(?=["'\s]|$)/.test(i.args))))
  && (unknownDir(env, run) || env.commands(run).some((an) => an.words.some((w) => /[$`]/.test(w.text))));

/**
 * A later step that may read the cache directories `roots` a RUN leaves (paths relative to /), or
 * null: a later RUN of the lineage, or of another stage built from this one, that runs a tool of
 * the cache (CACHE_READERS; by category for a root of no known marker), names the directory other
 * than to remove it, or runs a program whose steps this file does not show; an ONBUILD trigger;
 * a CMD, ENTRYPOINT or HEALTHCHECK of another stage built from this one that runs the tool or
 * names the directory; or a COPY --from / RUN --mount from= that takes it out of the stage. (The
 * final image's own start command is cacheMount's.) Each RUN is read once per analysis: the
 * first reader after any position is looked up, not searched for.
 * @returns {string|null} what reads it, for the breakage note
 */
function laterCacheReader(env, ins, roots, categories) {
  const spec = cacheSpec(roots, categories);
  const at = env.pos.get(ins.index);
  if (at !== undefined) {
    const n = env.lineage.length;
    const scan = env.once(`cache-scan:${spec.key}:${spec.needles.join('|')}:${spec.roots.join('|')}`, () => {
      const next = new Int32Array(n + 1).fill(n);
      const program = new Array(n).fill(null);
      for (let i = n - 1; i >= 0; i--) {
        const u = env.lineage[i].keyword !== 'RUN' ? null
          : cacheToolUse(env, env.lineage[i], spec)
          ?? (takesCacheTree(env, env.lineage[i]) || varCacheRead(env, env.lineage[i], spec)
            || globCacheRead(env, env.lineage[i], spec.roots) || runsInCache(env, env.lineage[i], spec.roots) ? { what: 'needs' } : null);
        next[i] = u === null ? next[i + 1] : i;
        program[i] = u?.program ?? null;
      }
      return { next, program };
    });
    let first = scan.next[at + 1];
    let program = first < n ? scan.program[first] : null;
    const index = lineagePathIndex(env);
    for (const needle of spec.needles) {
      if (!tokenNeedle(needle)) continue;
      const hits = index.get(needle) ?? [];
      let lo = 0;
      let hi = hits.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (hits[mid] > at) hi = mid;
        else lo = mid + 1;
      }
      if (lo < hits.length && hits[lo] < first) {
        first = hits[lo];
        program = null;
      }
    }
    if (!spec.needles.every(tokenNeedle)) {
      for (let i = at + 1; i < first; i++) {
        if (env.lineage[i].keyword === 'RUN' && namesPath(env, env.lineage[i], spec.needles, spec.paths)) {
          first = i;
          program = null;
          break;
        }
      }
    }
    if (first < n) {
      const run = env.lineage[first];
      return program !== null
        ? `the RUN on ${lines(run)} runs ${program}, a program whose steps this file does not show, and may read what is in it`
        : `the RUN on ${lines(run)} resolves packages with the tool or names the directory, and reads what is in it`;
    }
    const trigger = laterTrigger(env, at, n);
    if (trigger !== null) return `the ONBUILD on ${lines(trigger)} runs a step in every image built from this stage, which may read what is in it`;
  }
  return outsideReader(env, ins, roots, (run) => cacheUse(env, run, spec), (text) => spec.words.test(text) || spec.paths.test(text));
}

// Caches a later RUN fills again by running a program, whatever this RUN left in them: Node's
// compile cache (npm, npx, yarn, pnpm and corepack turn it on for themselves; node does when
// NODE_COMPILE_CACHE is set) and ccache (any compile through it). Taken out of this layer, they are
// written anew into the later RUN's layer and their bytes stay in the image (npm ci, then npm run
// build: 905 kB of the 1.3 MB claimed came back), so such a cache is left where it is.
const REFILLED = [
  { root: /^tmp\/node-compile-cache$/, words: programWords(['node', 'nodejs', 'npm', 'npx', 'yarn', 'pnpm', 'pnpx', 'corepack']) },
  { root: /(?:^|\/)\.(?:cache\/)?ccache$/, words: programWords(['ccache', 'gcc', 'cc', 'g++', 'c++', 'clang', 'clang++', 'cmake', ...BUILD_DRIVERS]) },
];

/** The later lineage RUN that fills the cache directory `root` again (REFILLED), or null. */
function refilledBy(env, ins, root) {
  const k = REFILLED.findIndex((r) => r.root.test(root));
  const at = env.pos.get(ins.index);
  if (k < 0 || at === undefined) return null;
  const next = env.once(`refill:${k}`, () => {
    const n = env.lineage.length;
    const out = new Int32Array(n + 1).fill(n);
    for (let i = n - 1; i >= 0; i--) {
      const run = env.lineage[i];
      const hit = run.keyword === 'RUN' && (env.commands(run).some((an) => REFILLED[k].words.test(commandText(an))
        || (an.programName === null && an.program !== null)) || REFILLED[k].words.test(heredocText(run)));
      out[i] = hit ? i : out[i + 1];
    }
    return out;
  });
  return next[at + 1] < env.lineage.length ? env.lineage[next[at + 1]] : null;
}

/** The first of these cache directories (or a directory above one) that is a symbolic link in the image, or null. */
function linkedRoot(env, roots) {
  for (const root of roots) {
    const segs = root.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const p = segs.slice(0, i).join('/');
      const at = env.fs.visible.get(p);
      if (at !== undefined && env.index.files[at].type === 'symlink') return p;
    }
  }
  return null;
}

const noState = (env, ins) => env.commands(ins).every((an) => an.programName !== null && !STATEFUL.has(an.programName)
  // A program by another word than its name (`{cd,/opt}`), and an expansion that assigns (`${x:=1}`, `$((x=1))`).
  && isPlainName(an.program.text) && !an.words.some((w) => /\$\{\w+:?=|\$\(\(.*=/s.test(w.text)) && !(an.programName === 'printf' && an.args[0]?.text.startsWith('-v'))
  && !(an.program === null && an.assignments.length > 0));

/** Operations merging the lineage RUNs first..last, or the reason there are none. */
function mergeOps(env, first, last) {
  const from = env.pos.get(first.index);
  const to = env.pos.get(last.index);
  const span = env.lineage.slice(from, to + 1);
  const other = span.find((ins) => ins.keyword !== 'RUN');
  if (other) return { why: `a ${other.keyword} instruction sits between them (${lines(other)})` };
  if (span.some((ins) => ins.stage !== first.stage)) return { why: 'the steps are in different build stages' };
  const hard = span.find((ins) => !editableRun(env.model, ins) || Object.keys(ins.flags ?? {}).length > 0);
  if (hard) return { why: `the RUN on ${lines(hard)} uses a form that is not merged mechanically` };
  if (last.index - first.index !== span.length - 1) return { why: 'other instructions sit between them' };
  const stateful = span.slice(0, -1).find((ins) => !noState(env, ins));
  if (stateful) return { why: `the RUN on ${lines(stateful)} changes shell state (cd, export, …) that would leak into the next step` };
  // The last one too: `… && exit 0` (or exec, a trap, …) at its end skips what a merge puts after it (a cleanup).
  for (const ins of span) {
    const early = endsEarly(ins);
    if (early !== null) return { why: `the RUN on ${lines(ins)} runs ${early}, which may end it before the steps after it (or a cleanup added at its end) run` };
  }
  const relinked = relinkedFile(env, span);
  if (relinked) return { why: `the RUN on ${lines(relinked)} changes a hard-linked file: in its own layer the change leaves the other links as they were, in one RUN it would reach them too` };
  return { ops: [{ op: 'merge', from: first.index, to: last.index }] };
}

/**
 * The first RUN of the span whose layer writes a path that an earlier step of
 * the span stored as part of a hard-link group. A later layer stores its own
 * copy of the changed name and the other names keep the old file (owner, mode,
 * content); one RUN changes the shared file, so every name would see it.
 */
function relinkedFile(env, span) {
  const linked = new Set();
  for (const ins of span) {
    const layer = env.layerOf.get(ins.index);
    const L = layer === undefined ? null : env.index.layers[layer];
    if (!L) continue;
    for (let i = L.fileStart; i < L.fileEnd; i++) {
      const e = env.index.files[i];
      if ((e.type === 'file' || e.type === 'hardlink') && linked.has(e.path)) return ins;
    }
    for (let i = L.fileStart; i < L.fileEnd; i++) {
      const e = env.index.files[i];
      if (e.type === 'hardlink' && e.linkTarget) { linked.add(e.path); linked.add(e.linkTarget); }
    }
  }
  return null;
}

// ---------------------------------------------------------------- tier 1

function mergeCreateDelete(env) {
  const between = (w) => w.scope === 'user'
    && w.storedInstruction !== null && w.hidingInstruction !== null && w.storedInstruction !== w.hidingInstruction
    && env.pos.has(w.storedInstruction) && env.pos.has(w.hidingInstruction)
    && env.model.instructions[w.storedInstruction].keyword === 'RUN'
    && env.model.instructions[w.hidingInstruction].keyword === 'RUN'
    && env.pos.get(w.storedInstruction) < env.pos.get(w.hidingInstruction);
  // A deleted hard link or empty file frees nothing: it is no reason to merge, nor to widen a merge.
  const removed = env.waste.filter((w) => (w.kind === 'deleted' || w.kind === 'opaque') && w.bytes > 0 && between(w));
  // Files one RUN writes and a later RUN writes again (an append, an in-place edit, a second
  // download): both versions are stored. Worth a merge only when they are large.
  const rewritten = new Map();
  for (const w of env.waste) {
    // (A copy that differs in owner or mode only is the chown rules' finding.)
    if (w.kind !== 'overwritten' || !between(w)) continue;
    const key = `${w.storedInstruction}:${w.hidingInstruction}`;
    rewritten.set(key, [...(rewritten.get(key) ?? []), w]);
  }
  const large = [...rewritten.values()].filter((ws) => sum(ws.map((w) => w.bytes)) >= REWRITTEN_FLOOR).flat();
  const hits = [...removed, ...large];
  const intervals = [];
  for (const w of hits.sort((a, b) => env.pos.get(a.storedInstruction) - env.pos.get(b.storedInstruction))) {
    const a = env.pos.get(w.storedInstruction);
    const b = env.pos.get(w.hidingInstruction);
    const last = intervals[intervals.length - 1];
    if (last && a <= last.to) {
      last.to = Math.max(last.to, b);
      last.findings.push(w);
    } else intervals.push({ from: a, to: b, findings: [w] });
  }
  // One RUN stores only what it leaves behind: besides the deleted files, a merge also
  // drops every file that one step of the span wrote and a later step of it replaced.
  const inside = (iv, i) => env.pos.has(i) && env.pos.get(i) >= iv.from && env.pos.get(i) <= iv.to && env.model.instructions[i].keyword === 'RUN';
  for (const iv of intervals) {
    const deleted = new Set(iv.findings);
    iv.findings = iv.findings.filter((w) => w.kind === 'deleted' || w.kind === 'opaque');
    iv.replaced = env.waste.filter((w) => (!deleted.has(w) || !iv.findings.includes(w)) && (w.kind === 'overwritten' || w.kind === 'modified-copy') && w.scope === 'user'
      && w.storedInstruction !== null && w.hidingInstruction !== null && w.storedInstruction !== w.hidingInstruction
      && inside(iv, w.storedInstruction) && inside(iv, w.hidingInstruction) && w.bytes > 0);
  }
  // Files a COPY or ADD brings in and a later RUN deletes: there is no RUN to merge into.
  const copied = new Map();
  for (const w of env.waste) {
    if ((w.kind !== 'deleted' && w.kind !== 'opaque') || w.scope !== 'user' || w.storedInstruction === null || w.hidingInstruction === null) continue;
    if (!env.pos.has(w.storedInstruction) || !env.pos.has(w.hidingInstruction)) continue;
    const stored = env.model.instructions[w.storedInstruction];
    if ((stored.keyword !== 'COPY' && stored.keyword !== 'ADD') || env.model.instructions[w.hidingInstruction].keyword !== 'RUN') continue;
    const key = `${w.storedInstruction}:${w.hidingInstruction}`;
    copied.set(key, [...(copied.get(key) ?? []), w]);
  }
  const fromCopies = [...copied.values()].map((ws) => {
    const stored = env.model.instructions[ws[0].storedInstruction];
    const hiding = env.model.instructions[ws[0].hidingInstruction];
    const remote = stored.keyword === 'ADD' && /https?:\/\//.test(stored.args);
    return {
      rule: 'merge-create-delete',
      tier: 1,
      title: `Files ${stored.keyword === 'ADD' ? 'added' : 'copied'} on line ${stored.lineStart} are deleted on line ${hiding.lineStart}, and stay in the layer that brought them`,
      instructions: [stored.index, hiding.index],
      layers: [...new Set(ws.map((w) => w.storedIn))],
      claims: ws.map((w) => claim('waste', w)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: null,
      evidence: [
        ...ws.map((w) => `${fmt(w.bytes)} ${w.directory ? `under /${w.directory} ` : ''}stored by line ${stored.lineStart} is deleted by line ${hiding.lineStart} but still shipped.`),
        remote
          ? 'Download and unpack in one RUN instead (curl or wget piped into tar, or removed at the end of the same RUN), so the download is never a layer.'
          : 'Read the files without storing them: RUN --mount=type=bind,source=…,target=… for the step that needs them, or do the work in a build stage and COPY --from only the result.',
      ],
      ops: null,
      why: `a ${stored.keyword} always stores what it brings in; the change is to how the files arrive`,
    };
  });
  return [...fromCopies, ...intervals.map((iv) => {
    const first = env.lineage[iv.from];
    const last = env.lineage[iv.to];
    const claims = [...iv.findings, ...iv.replaced].map((w) => claim('waste', w));
    const merged = mergeOps(env, first, last);
    return {
      rule: 'merge-create-delete',
      tier: 1,
      title: iv.findings.length > 0
        ? `Merge the steps on lines ${first.lineStart}–${last.lineEnd} into one RUN so the files deleted on line ${last.lineStart} are never stored`
        : `Merge the steps on lines ${first.lineStart}–${last.lineEnd} into one RUN so the files they both write are stored once`,
      instructions: env.lineage.slice(iv.from, iv.to + 1).map((i) => i.index),
      layers: [...new Set([...iv.findings, ...iv.replaced].map((w) => w.storedIn))],
      claims,
      predict: exact,
      cache: 'may-slow',
      cacheReason: `lines ${first.lineStart}–${last.lineEnd} rebuild together whenever any of them changes`,
      breakage: null,
      evidence: [
        ...iv.findings.map((w) => `${fmt(w.bytes)} stored by line ${env.model.instructions[w.storedInstruction].lineStart} `
          + `${w.directory ? `under /${w.directory} ` : ''}is deleted by line ${env.model.instructions[w.hidingInstruction].lineStart} but still shipped in its layer.`),
        ...iv.replaced.map((w) => `${fmt(w.bytes)} stored by line ${env.model.instructions[w.storedInstruction].lineStart} `
          + `${w.directory ? `under /${w.directory} ` : ''}is written again by line ${env.model.instructions[w.hidingInstruction].lineStart}; one RUN stores only the last version.`),
      ],
      ops: merged.ops ?? null,
      why: merged.why ?? null,
    };
  })];
}

function cleanApt(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['apt-lists', 'apt-cache']);
    const listBytes = sum(found.filter((j) => j.category === 'apt-lists').map((j) => j.bytes));
    const cacheBytes = sum(found.filter((j) => j.category === 'apt-cache').map((j) => j.bytes));
    const index = listBytes + cacheBytes > 0;
    const found2 = !index ? { readers: [], blocker: null, opaque: () => null } : indexReaders(env, ins, INDEX_FAMILIES.apt);
    const { readers } = found2;
    const logs = packageLogs(env, layer, 'apt', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = [];
    if (cacheBytes > 0) commands.push('apt-get clean');
    if (listBytes > 0) commands.push('rm -rf /var/lib/apt/lists/*');
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, found2, commands, 'the package lists',
      index ? indexOutside(env, ins, ['var/lib/apt/lists', 'var/cache/apt'], INDEX_FAMILIES.apt) : null, commands.filter((c) => c !== logs?.command));
    const span = env.lineage.slice(env.pos.get(ins.index), env.pos.get(fix.last.index) + 1);
    out.push({
      rule: 'clean-apt-same-run',
      // The logs alone are a review item: nothing here is cache, and a Dockerfile that cleans its index is already safe.
      tier: index ? 1 : 2,
      title: !index
        ? `Remove the apt logs in the RUN that writes them (${lines(ins)})`
        : readers.length === 0
          ? `Remove the apt package lists in the RUN that downloads them (${lines(ins)})`
          : `Run apt-get update and the steps that read the lists as one RUN, and remove the package lists at its end (lines ${ins.lineStart}–${fix.last.lineEnd})`,
      // The files are in this layer whoever ran apt (a wrapper script, `playwright install --with-deps`).
      instructions: [...(fix.ops !== null && readers.length > 0 ? span.map((i) => i.index) : [ins.index]), ...(fix.ops !== null ? fix.also.map((r) => r.index) : [])],
      layers: [layer],
      claims: [...found.map((j) => claim('junk', j)), ...(logs ? [logs.claim] : []), ...fix.extra.map((w) => claim('waste', w))],
      predict: exact,
      cache: fix.ops !== null && readers.length > 0 ? 'may-slow' : 'none',
      cacheReason: fix.ops !== null && readers.length > 0 ? `lines ${ins.lineStart}–${fix.last.lineEnd} rebuild together whenever any of them changes` : null,
      breakage: index ? null : LOGS_ONLY_NOTE,
      evidence: [
        ...(listBytes > 0 ? [`${fmt(listBytes)} of package lists under /var/lib/apt/lists are stored in this layer.`] : []),
        ...(cacheBytes > 0 ? [`${fmt(cacheBytes)} of downloaded packages under /var/cache/apt are stored in this layer.`] : []),
        ...(!index || (readers.length === 0 && fix.blocked) ? [] : [readers.length === 0
          ? `No later step of this Dockerfile reads the lists: no RUN runs apt, names them or runs a program whose steps this file does not show (a script, make), there is no ONBUILD trigger, and no CMD, ENTRYPOINT or HEALTHCHECK runs apt. ${UNSEEN_START} An image built from this one must run apt-get update before it installs.`
          : `${cap(readsIndex(found2, readers[0], 'these lists'))}, so they can only be removed once it has run: in the same RUN. `
            + 'It also stops a cached apt-get update layer from serving an install weeks later.']),
        ...(logs ? logs.evidence : []),
        ...(index && env.alignment.builder === 'buildkit'
          ? ['BuildKit can keep the lists between builds instead with --mount=type=cache,target=/var/lib/apt/lists.'] : []),
      ],
      ops: fix.ops,
      why: fix.why,
    });
  }
  return out;
}

function cleanApk(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['apk-cache']);
    const dirs = ['/var/cache/apk']; // engine/junk.js: apk-cache is var/cache/apk only (etc/** is never junk)
    const index = sum(found.map((j) => j.bytes)) > 0;
    const found2 = !index ? { readers: [], blocker: null, opaque: () => null } : indexReaders(env, ins, INDEX_FAMILIES.apk);
    const { readers } = found2;
    const logs = packageLogs(env, layer, 'apk', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = index ? [`rm -rf ${dirs.map((d) => `${d}/*`).join(' ')}`] : [];
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, found2, commands, 'the index',
      index ? indexOutside(env, ins, ['var/cache/apk'], INDEX_FAMILIES.apk) : null, commands.filter((c) => c !== logs?.command));
    const merged = fix.ops !== null && readers.length > 0;
    out.push({
      rule: 'clean-apk-cache',
      // The logs alone are a review item: nothing here is cache, and a Dockerfile that cleans its index is already safe.
      tier: index ? 1 : 2,
      title: !index
        ? `Remove the apk log in the RUN that writes it (${lines(ins)})`
        : readers.length === 0
          ? `Remove the apk index cache in the RUN that downloads it (${lines(ins)})`
          : `Run apk update and the steps that read the index as one RUN, and remove the index at its end (lines ${ins.lineStart}–${fix.last.lineEnd})`,
      instructions: [...(merged ? env.lineage.slice(env.pos.get(ins.index), env.pos.get(fix.last.index) + 1).map((i) => i.index) : [ins.index]), ...(fix.ops !== null ? fix.also.map((r) => r.index) : [])],
      layers: [layer],
      claims: [...found.map((j) => claim('junk', j)), ...(logs ? [logs.claim] : []), ...fix.extra.map((w) => claim('waste', w))],
      predict: exact,
      cache: merged ? 'may-slow' : 'none',
      cacheReason: merged ? `lines ${ins.lineStart}–${fix.last.lineEnd} rebuild together whenever any of them changes` : null,
      breakage: index ? null : LOGS_ONLY_NOTE,
      evidence: [
        ...(!index ? [] : [
          `${fmt(sum(found.map((j) => j.bytes)))} of apk index files under ${dirs.join(' and ')} are stored in this layer.`,
          readers.length === 0
            ? `${fix.blocked ? '' : `No later step of this Dockerfile reads the index: no RUN, ONBUILD trigger or start command runs apk or names it, and no RUN runs a program whose steps this file does not show. ${UNSEEN_START} `}apk add --no-cache avoids writing the index at all; apk update writes it.`
            : `${cap(readsIndex(found2, readers[0], 'this index'))}, so it can only be removed once that has run: in the same RUN.`]),
        ...(logs ? logs.evidence : []),
      ],
      ops: fix.ops,
      why: fix.why,
    });
  }
  return out;
}

const PIP_INSTALL = /((?:^|[\s;&|(])(?:pip[\d.]*|python[\d.]*[ \t]+-m[ \t]+pip)[ \t]+install)(?=[ \t\\]|$)/g;
// Programs that run pip themselves, or run a command (or script) this file does not see.
const PIP_RUNNERS = new Set(['pipenv', 'pip-compile', 'pip-sync', 'pipx', 'tox', 'nox', 'hatch', 'env', 'xargs', 'sudo', 'su', 'nohup',
  'timeout', 'time', 'nice', 'make', ...SHELLS]);

/** True when the command may run pip without naming it: another tool, a script, `python -m build`. */
function mayRunPip(an) {
  if (an.programName === null) return an.program !== null; // a program named by a variable
  if (PIP_RUNNERS.has(an.programName) || an.programName.endsWith('.sh')
    || (an.program !== null && an.program.text.includes('/') && !/^(?:pip|python|pypy)/.test(an.programName))) return true;
  if (/^(?:python|pypy)/.test(an.programName) && pipArgs(an) === null) {
    const [first, second] = an.args.map((w) => w.text);
    if (first === '-c' || first === '-V' || first === '--version') return false;
    return !(first === '-m' && ['venv', 'compileall', 'site', 'ensurepip'].includes(second));
  }
  return false;
}

/**
 * The first of `roots` that already holds a file or link of an earlier layer when the RUN of
 * `layer` starts (a cache the base image ships, or one an earlier step filled), or null. A cache
 * mount there hides those files from the RUN, and `rm -rf` of the root removes them from the image.
 */
function heldBelow(env, layer, roots) {
  return env.once(`held-below:${layer}:${roots.join('|')}`, () => {
    const L = env.index.layers[layer];
    const gone = new Set();
    let found = null;
    for (let i = L.fileStart - 1; i >= 0 && found === null; i--) {
      const e = env.index.files[i];
      const root = roots.find((r) => e.path.startsWith(`${r}/`));
      if (root === undefined) continue;
      if (e.type === 'whiteout' || e.type === 'opaque') gone.add(e.path);
      else if (e.type !== 'dir' && !gone.has(e.path)) found = root;
    }
    return found;
  });
}

function pipNoCache(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['pip-cache']);
    if (found.length === 0) continue;
    const paths = found.flatMap((j) => env.paths(j));
    const roots = cacheRoots(paths);
    const options = [];
    // --no-cache-dir is the usual fix. It does not reach the pip that builds a source tree's
    // build requirements, so an install from a path, or one that already has the option and
    // left a cache all the same, gets the directory removed instead.
    // Every pip of the RUN writes the cache (`pip wheel`, `pip download`, the version check of
    // `pip list`), and so may a command that runs pip out of sight (a script, `python -m build`,
    // pipenv): the option is the fix only when each pip the RUN runs is an install it reaches.
    const cmds = env.commands(ins);
    const pipCmds = cmds.filter((an) => pipArgs(an) !== null);
    const pips = pipCmds.map((an) => installCommand(an)).filter((ic) => ic !== null);
    const unseen = cmds.some((an) => mayRunPip(an));
    // A wheel pip built from a source archive is in the cache: the build ran a pip of its own
    // (build isolation) that the option does not reach, and that left its downloads too.
    const built = paths.some((p) => `/${p}`.includes('/.cache/pip/wheels/'));
    const direct = !unseen && !built && pips.length > 0 && pips.length === pipCmds.length && pips.every((ic) => !hasOpt(ic.parsed, 'no-cache-dir', 'e', 'editable')
      && !ic.parsed.operands.slice(1).some((o) => /^[./~]/.test(o.word.text)));
    if (direct && paths.every((p) => `/${p}`.includes('/.cache/pip/'))) {
      options.push([{
        op: 'sub', ins: ins.index, pattern: PIP_INSTALL, with: '$1 --no-cache-dir',
        check: (next) => {
          const all = runSegments(next).flatMap((s) => s.pipeline).filter((an) => pipArgs(an) !== null);
          const installs = all.map((an) => installCommand(an)).filter((ic) => ic !== null);
          return installs.length > 0 && installs.length === all.length && installs.every((ic) => hasOpt(ic.parsed, 'no-cache-dir'));
        },
      }]);
    }
    // Through a symbolic link above the cache (or in its place) `rm -rf` of the path reaches something else.
    const linked = roots === null ? null : linkedRoot(env, roots);
    // A cache an earlier layer filled (the base image's) is not this RUN's to remove.
    const held = roots === null || linked !== null ? null : heldBelow(env, layer, roots);
    if (roots !== null && linked === null && held === null) options.push([{ op: 'append', ins: ins.index, command: `rm -rf ${roots.map((r) => quote(`/${r}`)).join(' ')}` }]);
    out.push({
      rule: 'pip-no-cache-dir',
      tier: 1,
      title: `Keep ${paths.every((p) => /(?:^|\/)(?:\.cache\/pip\/|tmp\/pip-)/.test(p)) ? "pip's download cache" : 'the Python package cache (pip, uv, Poetry or pipx)'} out of the layer (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: null,
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)))} of downloaded and built wheels${roots ? ` under ${roots.map((r) => `/${r}`).join(', ')}` : ''} are stored in this layer.`,
        'The cache is only read by a later install, which downloads again without it.',
      ],
      options,
      why: linked !== null ? `/${linked} is a symbolic link in the image: \`rm -rf\` of the path would act on the link or on what it points to, not on the directory holding these files`
        : held !== null ? `/${held} already holds files of an earlier layer when this RUN starts: \`rm -rf\` of it would remove them too, and \`--no-cache-dir\` does not reach every pip this RUN runs`
          : 'the cache directory could not be derived from the files',
    });
  }
  return out;
}

function cacheMount(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['npm-cache', 'build-cache']);
    if (found.length === 0) continue;
    const files = found.flatMap((j) => j.files);
    const all = cacheRoots(files.map((f) => env.index.files[f].path));
    // A cache a later RUN fills again (REFILLED) stays where it is: not claimed, not touched.
    const refilled = all === null ? [] : all.map((root) => ({ root, by: refilledBy(env, ins, root) })).filter((r) => r.by !== null);
    const roots = all === null ? null : all.filter((r) => !refilled.some((k) => k.root === r));
    if (roots !== null && roots.length === 0) continue;
    const inRefilled = (f) => refilled.some((k) => env.index.files[f].path.startsWith(`${k.root}/`));
    const keptOf = new Map(found.map((j) => [j.id, sum(j.files.filter((f) => env.index.files[f].type === 'file' && inRefilled(f)).map((f) => env.index.files[f].size))]));
    const kept = sum([...keptOf.values()]);
    const tools = [...new Set(found.flatMap((j) => CACHE_TOOLS[j.category]))];
    const under = (f) => roots !== null && roots.some((r) => env.index.files[f].path.startsWith(`${r}/`));
    // pnpm and uv link what they install to the file in their store, and identical files of the
    // project share that one inode. A store in a cache mount is another filesystem: each of them
    // becomes a copy of its own (umami: 2,949 files, 18 MB more in node_modules). Removing the
    // store at the end of the RUN keeps the project's files linked to each other.
    let relinked = 0;
    // Bytes a name outside the cache still shows: removing the cache's name for them frees nothing.
    const pinned = new Set();
    for (const g of env.fs.hardlinks ?? []) {
      if (g.layer !== layer) continue;
      const members = [g.target, ...g.links];
      if (!members.some(under)) continue;
      const kept = members.filter((m) => !under(m) && env.fs.visible.get(env.index.files[m].path) === m);
      if (kept.length > 1) relinked += (kept.length - 1) * env.index.files[g.target].size;
      if (kept.length > 0) for (const m of members) pinned.add(m);
    }
    const mountable = env.alignment.builder === 'buildkit' && env.hasProgram(ins, tools) && relinked === 0
      && files.every((f) => env.index.files[f].uid === 0) && roots !== null && roots.every((r) => /^[\w./-]+$/.test(r));
    // The directories are named by their path in the layer: through a symbolic link above them (or
    // one in their place) `rm -rf` or a mount reaches another directory than the one holding the files.
    const linked = roots === null ? null : linkedRoot(env, roots);
    let ops = null;
    // `rm -rf` runs as the RUN's user: one who owns the files but not the directory above them cannot remove them.
    // Every directory it empties, the one above each root included, must be the user's (or open to
    // all, not sticky); files of more than one owner leave the RUN's user unknown.
    const owners = new Set(files.map((f) => env.index.files[f].uid));
    const owner = owners.size === 1 ? [...owners][0] : null;
    const writable = (e) => e.uid === owner || ((e.mode & 0o002) !== 0 && (e.mode & 0o1000) === 0);
    const stuck = roots === null || mountable ? null : roots.find((r) => {
      if (owner === 0) return false;
      if (owner === null) return true;
      const at = env.fs.visible.get(r.slice(0, Math.max(0, r.lastIndexOf('/'))));
      if (at === undefined || !writable(env.index.files[at])) return true;
      for (const [path, i] of env.fs.visible) {
        const e = env.index.files[i];
        if (e.type === 'dir' && (path === r || path.startsWith(`${r}/`)) && !writable(e)) return true;
      }
      return false;
    }) ?? null;
    if (roots !== null && linked === null && stuck === null) {
      ops = mountable
        ? roots.map((r) => ({ op: 'mount', ins: ins.index, value: `type=cache,target=/${r}` }))
        : [{ op: 'append', ins: ins.index, command: `rm -rf ${roots.map((r) => quote(`/${r}`)).join(' ')}` }];
    }
    // A cache directory an earlier layer already filled: a mount hides those files from the RUN
    // (an offline install fails), and `rm -rf` removes them from the image.
    const held = ops === null ? null : heldBelow(env, layer, roots);
    const used = runtimeUses(env, [...new Set(found.flatMap((j) => CACHE_RUNTIME_TOOLS[j.category] ?? []))]);
    // A start command that names the directory reads it too (`sh -c 'ls /root/.npm/_cacache'`).
    const spec = roots === null ? null : cacheSpec(roots, found.map((j) => j.category));
    const started = spec === null ? null : startReader(env, `cache-path:${spec.needles.join('|')}`, (text) => spec.paths.test(text), 'the cache directory');
    // A later step that runs the tool, or names the directory, may read what this RUN left in it:
    // removed (or kept in a mount, which the later step does not see) it fails or does other work.
    const later = roots === null ? null : laterCacheReader(env, ins, roots, found.map((j) => j.category));
    // In a mount as well: the next build on this builder may find them, this image does not hold them.
    const outputs = roots === null ? [] : roots.filter((r) => OUTPUT_CACHES.some((m) => `/${r}`.endsWith(`/${m}`))
      && !(`/${r}`.endsWith('/.m2/repository') && mavenOnlyFetches(env, ins)));
    const breakage = [
      ...(held === null ? [] : [mountable
        ? `/${held} already holds files of an earlier layer: the cache mount hides them while this RUN runs, so a step that needs them (an offline install) fails or downloads again.`
        : `/${held} already holds files of an earlier layer: \`rm -rf\` removes them from the image too, not only what this RUN stored.`]),
      ...(used ? [`The image starts with \`${used}\`, which reads this cache at run time: without it the first start downloads or compiles again.`] : []),
      ...(started ? [`${started[0].toUpperCase()}${started.slice(1)}: without what this RUN left there it finds the directory empty or missing.`] : []),
      ...(later ? [`${later[0].toUpperCase()}${later.slice(1)}: without what this RUN left there it downloads or builds again, or fails (offline, for what only this build produced, or when it lists or reads the directory itself).`] : []),
      ...(outputs.length > 0 ? [`${outputs.map((r) => `/${r}`).join(', ')} also hold${outputs.length === 1 ? 's' : ''} what the build itself put there (${outputs.some((r) => r.endsWith('repository')) ? '\`mvn install\` artifacts, which no download brings back' : 'Gradle\'s transformed jars and build cache'}): a later step built from them builds them again, or fails.`] : []),
    ];
    // The rewrite takes the whole directories out of the layer: besides the cache files,
    // whatever else this layer left in them (a tool's log files) goes too. A file another
    // finding holds is counted by claiming that finding, so no other rule counts it again;
    // `beside` is only what no finding holds.
    let beside = 0;
    const also = [];
    let split = null;
    if (ops !== null) {
      const counted = new Set(files);
      const owner = new Map();
      for (const j of env.junkByLayer.get(layer) ?? []) {
        if (found.includes(j)) continue;
        for (const f of j.files) owner.set(f, j);
      }
      const L = env.index.layers[layer];
      for (let i = L.fileStart; i < L.fileEnd; i++) {
        const e = env.index.files[i];
        if (e.type !== 'file' || counted.has(i) || pinned.has(i) || env.fs.visible.get(e.path) !== i) continue;
        if (!roots.some((r) => e.path.startsWith(`${r}/`))) continue;
        const j = owner.get(i);
        if (j === undefined) beside += e.size;
        else if (!also.includes(j)) also.push(j);
      }
      // A finding only partly inside the directories would be claimed for bytes it keeps.
      split = also.find((j) => !j.files.every((f) => roots.some((r) => env.index.files[f].path.startsWith(`${r}/`)))) ?? null;
      if (split !== null) {
        ops = null;
        beside = 0;
        also.length = 0;
      }
    }
    // Cache files this layer stored and a later step deleted (`npm cache clean` in the next RUN)
    // are still shipped in this layer. Kept out of the layer, they are never stored at all.
    const hidden = ops === null ? [] : env.waste.filter((w) => w.storedIn === layer && (w.kind === 'deleted' || w.kind === 'opaque')
      && w.scope === 'user' && w.bytes > 0 && w.files.length > 0
      && w.files.every((f) => roots.some((r) => env.index.files[f].path.startsWith(`${r}/`))));
    out.push({
      rule: 'cache-mount',
      tier: breakage.length > 0 ? 2 : 1,
      title: mountable
        ? `Keep the build tool's cache in a BuildKit cache mount instead of the layer (${lines(ins)})`
        : `Remove the build tool's cache in the RUN that fills it (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: [...found.map((j) => claim('junk', j)), ...also.map((j) => claim('junk', j)), ...hidden.map((w) => claim('waste', w))],
      predict: (claims) => ({ kind: 'exact', bytes: sum(claims.map((c) => c.bytes - (c.source === 'junk' ? keptOf.get(c.id) ?? 0 : 0))) + beside }),
      cache: mountable ? 'improves' : 'none',
      cacheReason: null,
      breakage: breakage.length > 0 ? breakage.join(' ') : null,
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)) + beside - kept)} of cache files${roots ? ` under ${roots.map((r) => `/${r}`).join(', ')}` : ''} are stored in this layer.`,
        ...refilled.map((k) => `/${k.root} stays (${fmt(sum(files.filter((f) => env.index.files[f].type === 'file' && env.index.files[f].path.startsWith(`${k.root}/`)).map((f) => env.index.files[f].size)))}): the RUN on ${lines(k.by)} fills it again, so removed here its bytes would only move into that layer.`),
        ...also.map((j) => `${fmt(j.bytes)} of ${j.category} in the same directories goes with them.`),
        ...hidden.map((w) => `${fmt(w.bytes)} more is deleted by line ${env.model.instructions[w.hidingInstruction]?.lineStart ?? '?'} but still shipped in this layer.`),
        ...(mountable ? ['A cache mount persists between builds on the same builder and is never part of the image.',
          'RUN --mount is a BuildKit feature (docker build since 23.0, buildx); this image was built with BuildKit. A build with another tool (kaniko, an old buildah) may reject it.'] : []),
        ...(relinked > 0 ? [`The installed files are hard-linked to the cache and to each other: in a cache mount (another filesystem) they would be copied one by one, ${fmt(relinked)} more. Removed in the same RUN, they stay linked.`] : []),
        ...(breakage.length === 0 ? [`No later step of this Dockerfile reads the cache: no RUN resolves packages with its tool, names the directory or runs a program whose steps this file does not show, there is no ONBUILD trigger, and the start command neither runs the tool nor names the directory. ${UNSEEN_START}`] : []),
      ],
      ops,
      why: stuck !== null ? `the RUN's user owns the files but not the directory above /${stuck}, so \`rm -rf\` of it would fail`
        : linked !== null ? `/${linked} is a symbolic link in the image: \`rm -rf\` or a cache mount of the path would act on the link or on what it points to, not on the directory holding these files`
        : split !== null ? `the cache directories also hold part of another finding (${split.category}, for example /${env.index.files[split.files[0]].path}), which the rest of it keeps`
        : 'the cache directory could not be derived from the files',
    });
  }
  return out;
}

/** The single `chown -R OWNER DIR…` (or `chmod -R MODE DIR…`, octal mode) command of a RUN, or null. */
function soleChown(env, ins) {
  const cmds = env.commands(ins);
  if (cmds.length !== 1 || !['chown', 'chgrp', 'chmod'].includes(cmds[0].programName)) return null;
  const an = cmds[0];
  if (an.assignments.length > 0 || an.redirects.length > 0) return null;
  const parsed = parseArgs(an.args);
  if (!hasOpt(parsed, 'R', 'recursive') || parsed.opts.some((o) => !['R', 'recursive', 'f', 'h', 'v', 'c'].includes(o.name))) return null;
  const words = parsed.operands.map((o) => o.word.text);
  if (words.length < 2 || words.some((w) => /[$`*?[\]{}~\s'"\;&|<>()#!]/.test(w))) return null;
  const targets = words.slice(1);
  if (targets.some((t) => !t.startsWith('/'))) return null;
  if (an.programName === 'chmod' && (!/^[0-7]{3,4}$/.test(words[0]) || hasOpt(parsed, 'h'))) return null;
  return { program: an.programName, owner: words[0], targets };
}

const CHOWN_ONLY = new Set(['chown', 'chmod', 'chgrp', 'mkdir', 'cd', 'true']);
// Instructions that run nothing and write no file at their own step (ONBUILD only records a
// trigger for a later build). WORKDIR is not one: it creates its directory, which a chown -R may re-own.
const INERT = new Set(['ENV', 'LABEL', 'ARG', 'EXPOSE', 'STOPSIGNAL', 'HEALTHCHECK', 'CMD', 'ENTRYPOINT', 'SHELL', 'MAINTAINER', 'ONBUILD']);
const ACCOUNT_FILES = new Set(['etc/passwd', 'etc/group']);

/**
 * Where /etc/passwd or /etc/group changes from the first of the layers `from` up to (not
 * including) layer `to` (as "line N", or "layer N"), or null: unchanged, or `owner` names no
 * account (numeric user and group are not looked up).
 */
function accountsChanged(env, from, to, owner) {
  if (/^\d+(?::\d+)?$/.test(owner)) return null;
  const start = Math.min(...from.filter((l) => Number.isInteger(l)));
  if (!Number.isFinite(start)) return 'an unaligned step';
  for (let layer = start; layer < to; layer++) {
    const L = env.index.layers[layer];
    for (let i = L.fileStart; i < L.fileEnd; i++) {
      const e = env.index.files[i];
      if (ACCOUNT_FILES.has(e.path) || ((e.type === 'whiteout' || e.type === 'opaque') && (e.path === 'etc' || e.path === ''))) {
        const ins = env.targetByLayer.get(layer);
        return ins ? `line ${ins.lineStart}` : `layer ${layer}`;
      }
    }
  }
  return null;
}

// git's global options that take the next word as their value, and those after which git runs no
// subcommand (git.c handle_options): `git -C /src -c k=v clone …` clones, `git log clone` and
// `git --version clone` do not. cli/host.mjs gitSubcommand reads them the same way: a change
// here must be made there as well.
const GIT_GLOBAL_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source', '--exec-path'];
const GIT_NO_SUBCOMMAND = ['-h', '--help', '-v', '--version', '--html-path', '--man-path', '--info-path'];
/** The subcommand of the git command `an`: its first word after git's global options, or undefined. */
function gitSubcommand(an) {
  let k = 0;
  while (k < an.args.length && an.args[k].text.startsWith('-')) {
    if (GIT_NO_SUBCOMMAND.includes(an.args[k].text)) return undefined;
    k += GIT_GLOBAL_VALUED.includes(an.args[k].text) ? 2 : 1;
  }
  return an.args[k]?.text;
}

function chownFindings(env, storedKeywords) {
  const groups = new Map();
  for (const w of env.waste) {
    if (w.kind !== 'modified-copy' || w.scope !== 'user' || w.storedInstruction === null || w.hidingInstruction === null) continue;
    const S = env.model.instructions[w.storedInstruction];
    const H = env.model.instructions[w.hidingInstruction];
    if (!storedKeywords.includes(S.keyword) || H.keyword !== 'RUN') continue;
    const programs = env.programs(H);
    if (!programs.some((p) => ['chown', 'chmod', 'chgrp'].includes(p))) continue;
    if (w.proof === 'unproven' && !(programs.length === env.commands(H).length && programs.every((p) => CHOWN_ONLY.has(p)))) continue;
    const key = storedKeywords.includes('RUN') ? `${S.index}/${H.index}` : `${H.index}`;
    if (!groups.has(key)) groups.set(key, { H, findings: [] });
    groups.get(key).findings.push(w);
  }
  return [...groups.values()];
}

/** The absolute path a COPY or ADD writes to, or null when it is not known. */
function copyDestination(env, ins) {
  const words = ins.args.trim().split(/\s+/);
  const dest = words[words.length - 1];
  if (words.length < 2 || ins.heredocs.length > 0 || ins.args.trim().startsWith('[') || /[$'"\\]/.test(dest)) return null;
  return joinDir(env.pos.has(ins.index) ? workdirAt(env, ins) : null, dest);
}

function copyChown(env) {
  return chownFindings(env, ['COPY', 'ADD']).map(({ H, findings }) => {
    const stored = [...new Set(findings.map((w) => w.storedInstruction))].sort((a, b) => a - b).map((i) => env.model.instructions[i]);
    const chown = soleChown(env, H);
    const hLayer = env.layerOf.get(H.index);
    // The flag moves the owner (mode) change back to the COPY: every step between the COPY and
    // the chown would then see the final owner instead of the COPY's, and a step that reads it
    // (git's safe.directory check, a permission test, a listing written to a file) behaves
    // differently. The same build only when nothing but the re-owned COPYs, and instructions that
    // run nothing and write no file, sits in between. (An ENV or ARG there cannot change what the
    // flag says: soleChown takes only an owner and paths with no variable in them.)
    const storedAt = new Set(stored.map((s) => s.index));
    const inLineage = env.pos.has(H.index) && stored.every((s) => env.pos.has(s.index));
    const between = inLineage
      ? env.lineage.slice(Math.min(...stored.map((s) => env.pos.get(s.index))) + 1, env.pos.get(H.index))
        .filter((i) => !storedAt.has(i.index) && !INERT.has(i.keyword))
      : null;
    const adjacent = between !== null && between.length === 0;
    let ops = null;
    let why = 'the later RUN does more than one recursive chown';
    const flag = chown && chown.program !== 'chgrp' ? chown.program : null; // the COPY flag that replaces it
    if (flag === 'chmod' && env.alignment.builder !== 'buildkit') why = 'COPY --chmod needs BuildKit';
    else if (flag !== null && hLayer !== undefined) {
      const copyLayers = new Set(stored.map((s) => env.layerOf.get(s.index)));
      const targets = chown.targets.map((t) => t.replace(/^\/+|\/+$/g, ''));
      // Everything the chown layer holds must be a re-owned copy of a COPY/ADD file,
      // or one of the chown's own target directories and their parents.
      const previous = new Map();
      for (const e of env.index.files) {
        if (e.layer >= hLayer) break;
        previous.set(e.path, e.layer);
      }
      const dirsBefore = new Map();
      for (const e of env.index.files) {
        if (e.layer >= Math.min(...copyLayers)) break;
        if (e.type === 'dir') dirsBefore.set(e.path, e);
      }
      const L = env.index.layers[hLayer];
      let foreign = null;
      for (let i = L.fileStart; i < L.fileEnd && foreign === null; i++) {
        const e = env.index.files[i];
        if (targets.some((t) => t === e.path || t.startsWith(`${e.path}/`))) continue;
        if (!copyLayers.has(previous.get(e.path))) foreign = e.path;
        // A COPY's layer lists the directories that were there before it (a WORKDIR) beside what it
        // writes; the flag does not re-own them, and only the targets themselves stay in the chown.
        else if (e.type === 'dir' && dirsBefore.has(e.path) && !targets.includes(e.path)) foreign = e.path;
      }
      // COPY --chown/--chmod applies to everything the COPY writes, the parent directories it
      // creates included (measured on Docker 29). The rewrite is the same image only when the
      // recursive command reached all of that too: every entry of the COPY layers is either
      // stored again by this layer, or already had the owner (mode) the command gives.
      const given = (e) => (flag === 'chown' ? `${e.uid}:${e.gid}` : String(e.mode & 0o7777));
      const results = new Set();
      const restored = new Set();
      for (let i = L.fileStart; i < L.fileEnd; i++) {
        const e = env.index.files[i];
        // A parent of a target is in the layer only because a tar lists parents; it was not changed.
        if (targets.some((t) => t.startsWith(`${e.path}/`))) continue;
        restored.add(e.path);
        if (copyLayers.has(previous.get(e.path)) && (flag === 'chown' || e.type === 'file' || e.type === 'dir')) results.add(given(e));
      }
      const result = results.size === 1 ? [...results][0] : null;
      let missed = null;
      // The directories above what the COPYs name were there before them: a layer lists them, and the
      // flag leaves them as they are (measured; one the context itself holds it would change).
      const dests = stored.map((s) => copyDestination(env, s));
      const above = (e) => e.type === 'dir' && dests.every((d) => d !== null && d.startsWith(`/${e.path}/`));
      const kept = (e) => above(e) && dirsBefore.has(e.path) && given(dirsBefore.get(e.path)) === given(e);
      if (result !== null) {
        for (const layer of copyLayers) {
          const C = env.index.layers[layer];
          for (let i = C.fileStart; i < C.fileEnd && missed === null; i++) {
            const e = env.index.files[i];
            if (e.type === 'whiteout' || e.type === 'opaque' || restored.has(e.path) || kept(e)) continue;
            if (flag === 'chmod' && e.type !== 'file' && e.type !== 'dir') continue; // a link has no mode of its own
            if (given(e) !== result) missed = e.path;
          }
        }
      }
      // COPY --chown looks a name up in the stage's /etc/passwd and /etc/group as they are at the
      // COPY; the chown read them as they are at its own RUN. The same owner only when no step
      // from the COPY up to the chown changes them (a `useradd` in between defines the name later).
      const lookup = flag === 'chown' ? accountsChanged(env, [...copyLayers], hLayer, chown.owner) : null;
      // The flag changes the files in the COPY's own stage: every other stage built from it, or
      // copying from it (COPY --from), would see the new owner (mode) as well, not only the chown's.
      const elsewhere = stored.find((s) => s.stage !== H.stage) ?? null;
      if (elsewhere !== null) {
        why = `the ${elsewhere.keyword} on ${lines(elsewhere)} is in another build stage than the ${flag} on line ${H.lineStart}: COPY --${flag} there would also `
          + 'change the files every other stage built from that one, or copying from it, sees';
      } else if (stored.some((s) => s.flags?.[flag] !== undefined || s.heredocs.length > 0)) why = `the COPY already sets ${flag === 'chown' ? 'an owner' : 'a mode'}`;
      else if (flag === 'chown' && !/^[^:]+:[^:]+$/.test(chown.owner)) {
        why = 'the chown names no group: it leaves each file\'s group as it is, and COPY --chown without one sets the group as well';
      } else if (lookup !== null) {
        why = `the owner ${chown.owner} is a name, and ${lookup} changes /etc/passwd or /etc/group after the COPY: at the COPY the name `
          + 'may not exist yet or may stand for another user';
      }
      else if ([...copyLayers].some((l) => { const C = env.index.layers[l]; for (let i = C.fileStart; i < C.fileEnd; i++) if (env.index.files[i].mode & 0o6000) return true; return false; })) {
        why = 'the copied files include setuid or setgid ones: the recursive chown clears those bits, and COPY or ADD --chown may keep them';
      }
      else if (foreign !== null) why = `the ${flag} also changes files that no COPY created (for example /${foreign})`;
      else if (result === null) why = `the files do not all end up with one ${flag === 'chown' ? 'owner' : 'mode'}`;
      else if (flag === 'chmod' && result !== String(parseInt(chown.owner, 8))) why = 'the modes in the layer are not the mode the command names';
      else if (missed !== null) why = `the COPY also writes /${missed}, which the recursive ${flag} does not change, and COPY --${flag} would`;
      else if (!adjacent) {
        why = between === null
          ? `the COPY and the ${flag} on line ${H.lineStart} are not consecutive steps of the final stage`
          : `${lines(between[0])}${between.length > 1 ? ` and ${between.length - 1} more step${between.length > 2 ? 's' : ''}` : ''} `
            + `between the COPY and the ${flag} on line ${H.lineStart} would see the files with another ${flag === 'chmod' ? 'mode' : 'owner'}`;
      } else {
        ops = [
          ...stored.map((s) => ({ op: 'flag', ins: s.index, value: `${flag}=${chown.owner}` })),
          { op: 'body', ins: H.index, text: `${flag} ${chown.owner} ${chown.targets.join(' ')}` },
        ];
      }
    }
    return {
      rule: 'copy-chown',
      tier: 1,
      title: flag === 'chmod'
        ? `Set the mode with COPY --chmod instead of a recursive chmod in a later layer (line ${H.lineStart})`
        : `Set the owner with COPY --chown instead of a recursive chown in a later layer (line ${H.lineStart})`,
      instructions: [...stored.map((s) => s.index), H.index],
      layers: [...new Set(findings.map((w) => w.storedIn))],
      claims: findings.map((w) => claim('waste', w)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: adjacent ? null
        : `Steps between the COPY and line ${H.lineStart} would see the copied files with the final ${flag === 'chmod' ? 'mode' : 'owner'} instead of the COPY's: `
          + 'one that reads it (git refusing a repository it calls of dubious ownership, a permission check, a listing kept in the image) '
          + `behaves differently or fails. Use COPY --${flag ?? 'chown'} only once each of those steps works with the final ${flag === 'chmod' ? 'mode' : 'owner'}.`,
      evidence: [
        `The ${flag ?? 'chown'} on line ${H.lineStart} stores a second copy of ${fmt(sum(findings.map((w) => w.bytes)))} that `
          + `${stored.map((s) => `line ${s.lineStart}`).join(', ')} already stored: changing a file's ${flag === 'chmod' ? 'mode' : 'owner'} rewrites the whole file into the new layer.`,
        ...(findings.some((w) => w.proof === 'unproven') ? ['Content equality was not proven (hashing did not run).'] : []),
      ],
      ops,
      why,
    };
  });
}

function chownBeforeRun(env) {
  return chownFindings(env, ['RUN']).map(({ H, findings }) => {
    const S = env.model.instructions[findings[0].storedInstruction];
    const adjacent = env.pos.has(S.index) && env.pos.get(H.index) === env.pos.get(S.index) + 1;
    const merged = adjacent ? mergeOps(env, S, H) : { why: `other steps sit between line ${S.lineStart} and line ${H.lineStart}` };
    return {
      rule: 'chown-before-run',
      tier: 1,
      title: `Change the owner in the RUN that creates the files (${lines(S)}), not in a later layer (line ${H.lineStart})`,
      instructions: [S.index, H.index],
      layers: [...new Set(findings.map((w) => w.storedIn))],
      claims: findings.map((w) => claim('waste', w)),
      predict: exact,
      cache: merged.ops ? 'may-slow' : 'none',
      cacheReason: merged.ops ? `lines ${S.lineStart}–${H.lineEnd} rebuild together whenever either changes` : null,
      breakage: null,
      evidence: [
        `The files line ${S.lineStart} creates (${fmt(sum(findings.map((w) => w.bytes)))}) are stored a second time by the `
          + `chown on line ${H.lineStart}: changing a file's owner rewrites the whole file into the new layer.`,
        'Running both in one RUN stores each file once, with its final owner; running the step as that user (USER) does the same.',
        ...(findings.some((w) => w.proof === 'unproven') ? ['Content equality was not proven (hashing did not run).'] : []),
      ],
      ops: merged.ops ?? null,
      why: merged.why ?? null,
    };
  });
}

// ---------------------------------------------------------------- tier 2

// The version-control directories, by exact name (cli/host.mjs VCS_DIRS is the same list).
const VCS_DIRS = ['.git', '.svn', '.hg', '.bzr'];

function dockerignoreGit(env) {
  const byOrigin = new Map();
  for (const j of env.junk) {
    if (j.category !== 'git-dir') continue;
    const layer = j.layers[0];
    const target = env.targetByLayer.get(layer) ?? null;
    let origin = null;
    if (target && (target.keyword === 'COPY' || target.keyword === 'ADD')) origin = target;
    else {
      // The chown case: the visible copies were first stored by a COPY/ADD.
      const wanted = new Set(env.paths(j));
      let last = null;
      let seen = 0;
      for (const h of env.fs.hidden) {
        const e = env.index.files[h.file];
        if (e.type !== 'file' || !wanted.has(e.path)) continue;
        const t = env.targetByLayer.get(e.layer);
        if (!t || (t.keyword !== 'COPY' && t.keyword !== 'ADD')) continue;
        seen++;
        if (last === null || t.index > last.index) last = t;
      }
      if (last !== null && seen >= wanted.size) origin = last;
      else if (target && target.keyword === 'RUN' && env.commands(target).some((an) => an.programName === 'git' && gitSubcommand(an) === 'clone')) origin = target;
    }
    if (origin === null) continue;
    if (!byOrigin.has(origin.index)) byOrigin.set(origin.index, { origin, findings: [] });
    byOrigin.get(origin.index).findings.push(j);
  }
  return [...byOrigin.values()].map(({ origin, findings }) => {
    const paths = findings.flatMap((j) => env.paths(j));
    const kinds = VCS_DIRS.filter((k) => paths.some((p) => `/${p}/`.includes(`/${k}/`)));
    let ops;
    if (origin.keyword === 'RUN') {
      // The outermost directory named exactly .git/.svn/.hg/.bzr (cli/host.mjs VCS_DIRS):
      // `srv/repo.git/.git/HEAD` is in /srv/repo.git/.git, and /srv/repo.git itself is no metadata.
      const dirs = [...new Set(paths.map((p) => {
        const names = p.split('/');
        const at = names.findIndex((n) => VCS_DIRS.includes(n));
        return at === -1 ? null : `/${names.slice(0, at + 1).join('/')}`;
      }).filter((d) => d !== null))];
      ops = dirs.length > 0 && dirs.length <= 5 ? [{ op: 'append', ins: origin.index, command: `rm -rf ${dirs.map(quote).join(' ')}` }] : null;
    } else ops = [{ op: 'dockerignore', lines: kinds.map((k) => `**/${k}`) }];
    return {
      rule: 'dockerignore-git',
      tier: 2,
      title: origin.keyword === 'RUN'
        ? `Delete the repository metadata after the clone (${lines(origin)})`
        : `Keep ${kinds.join(', ')} out of the build context with .dockerignore (copied on line ${origin.lineStart})`,
      instructions: [origin.index],
      layers: [...new Set(findings.flatMap((j) => j.layers))],
      claims: findings.map((j) => claim('junk', j)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: 'A build step or the app itself may read git metadata (git describe, setuptools-scm, go build -buildvcs, a version stamp): pass the revision as a build ARG instead.',
      evidence: [`${fmt(sum(findings.map((j) => j.bytes)))} of version-control metadata is in the final filesystem.`],
      ops,
      why: 'the directories could not be listed',
    };
  });
}

const APT_INSTALL = /((?:^|[\s;&|(])(?:apt-get|apt|aptitude)(?:[ \t]+-[^\s\\]+)*[ \t]+install)(?=[ \t\\]|$)/g;

function noInstallRecommends(env) {
  const out = [];
  const pkgs = env.packages?.packages ?? [];
  const byId = new Map(pkgs.map((p) => [p.id, p]));
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['recommends-only']);
    if (found.length === 0) continue;
    const top = [...found].sort((a, b) => b.bytes - a.bytes).slice(0, 3).map((j) => byId.get(j.packageId)).filter(Boolean);
    const notes = top.map((p) => {
      const by = pkgs.find((q) => q.manager === 'dpkg' && q.id !== p.id
        && q.recommends.some((clause) => clause.includes(p.name) || p.provides.some((v) => clause.includes(v))));
      return by ? `\`${by.name}\` loses \`${p.name}\`` : `\`${p.name}\` is no longer installed`;
    });
    out.push({
      rule: 'no-install-recommends',
      tier: 2,
      title: `Install only what is requested: add --no-install-recommends (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: (claims, find) => ({
        kind: 'range',
        min: sum(claims.filter((c) => find(c).leaf === true).map((c) => c.bytes)),
        max: sum(claims.map((c) => c.bytes)),
        basis: 'visible bytes of the packages this RUN installed that no requested package depends on; the lower bound counts '
          + 'only packages nothing depends on at all, the upper bound every such package but the compiler toolchain, which remove-compilers counts',
      }),
      cache: 'none',
      cacheReason: null,
      breakage: `${found.length} recommended packages would no longer be installed${notes.length ? ` (largest: ${notes.join('; ')})` : ''}. `
        + 'Add the ones the image really needs to the install line.',
      evidence: [`${found.length} packages (${fmt(sum(found.map((j) => j.bytes)))}) were installed only because another package recommends them.`],
      ops: [{
        op: 'sub', ins: ins.index, pattern: APT_INSTALL, with: '$1 --no-install-recommends',
        check: (next) => {
          const installs = runSegments(next).flatMap((s) => s.pipeline).map((an) => installCommand(an))
            .filter((ic) => ic !== null && ic.manager === 'dpkg' && ic.sub === 'install');
          return installs.length > 0 && installs.every((ic) => ic.noInstallRecommends);
        },
      }],
      why: 'the install command could not be edited mechanically',
    });
  }
  return out;
}

// More `rm -rf` operands than this and the cleanup is not one line a reviewer reads.
const DOC_OPERANDS = 50;

/**
 * The `rm -rf` operands that take out what the layer added under the doc roots and nothing an
 * earlier layer has there: a whole root (`/<root>/*`) when no earlier layer has anything under
 * it, else per path the highest directory under the root that no earlier layer has anything in.
 * A directory is taken whole only when every file this layer stores in it is claimed.
 * @returns {{ paths: string[]|null, why: string|null, replaced: number }}
 *   `replaced`: claimed files that replace a file of an earlier layer (removed from view with them)
 */
function docRemoval(env, layer, found, roots) {
  const claimed = new Set(found.flatMap((j) => env.paths(j)));
  const within = (p) => roots.some((r) => p.startsWith(`${r}/`));
  const ancestors = (p, into) => {
    for (let at = p.indexOf('/'); at >= 0; at = p.indexOf('/', at + 1)) into.add(p.slice(0, at));
    into.add(p);
  };
  // Every path an earlier layer has under the roots, with its directories.
  const earlier = new Set();
  const L = env.index.layers[layer];
  for (let i = 0; i < L.fileStart; i++) {
    const e = env.index.files[i];
    if (e.type !== 'whiteout' && e.type !== 'opaque' && within(e.path)) ancestors(e.path, earlier);
  }
  // Directories holding a file of this layer that is not claimed: never removed whole.
  const blocked = new Set();
  for (let i = L.fileStart; i < L.fileEnd; i++) {
    const e = env.index.files[i];
    if (e.type === 'file' && e.size > 0 && within(e.path) && !claimed.has(e.path)) ancestors(e.path, blocked);
  }
  const whole = roots.filter((r) => !earlier.has(r) && !blocked.has(r)).sort();
  const picked = new Set();
  let replaced = 0;
  for (const p of [...claimed].sort()) {
    const root = roots.find((r) => p.startsWith(`${r}/`));
    if (whole.includes(root)) continue;
    const names = p.split('/');
    const depth = root.split('/').length;
    let take = p;
    for (let k = depth + 1; k < names.length; k++) {
      const dir = names.slice(0, k).join('/');
      if (!earlier.has(dir) && !blocked.has(dir)) {
        take = dir;
        break;
      }
    }
    if (take === p && earlier.has(p)) replaced++;
    picked.add(take);
  }
  // Nothing inside an operand that is already removed.
  const takes = [...picked].sort();
  const paths = [...whole.map((r) => `${quote(`/${r}`)}/*`),
    ...takes.filter((p) => !takes.some((q) => q !== p && p.startsWith(`${q}/`))).map((p) => quote(`/${p}`))];
  if (paths.length > DOC_OPERANDS) {
    return { paths: null, why: `the files are spread over ${paths.length} places that an earlier layer also writes in`, replaced };
  }
  return { paths, why: null, replaced };
}

function removeDocs(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['docs', 'man', 'locale']);
    if (found.length === 0) continue;
    const roots = new Set();
    let unknown = false;
    for (const p of found.flatMap((j) => env.paths(j))) {
      const root = DOC_ROOTS.find((r) => p.startsWith(`${r}/`));
      if (root) roots.add(root);
      else unknown = true;
    }
    const by = (c) => sum(found.filter((j) => j.category === c).map((j) => j.bytes));
    const removal = unknown || roots.size === 0 ? null : docRemoval(env, layer, found, [...roots]);
    out.push({
      rule: 'remove-docs',
      tier: 2,
      title: `Remove documentation, man pages and translations this RUN installs (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: '/usr/share/doc/*/copyright holds the licence texts some organisations must ship with the image; translated program messages disappear.'
        + (removal?.replaced ? ` ${removal.replaced === 1 ? 'One of the files replaces' : `${removal.replaced} of the files replace`} a file an earlier layer has: that file goes as well.` : ''),
      evidence: [
        `This layer stores ${[['docs', 'documentation'], ['man', 'man pages'], ['locale', 'translations']].filter(([c]) => by(c) > 0)
          .map(([c, label]) => `${fmt(by(c))} of ${label}`).join(', ')}.`,
        'Only what this RUN added is removed: the documentation an earlier layer (the base image) has stays.',
        'A dpkg path-exclude rule in /etc/dpkg/dpkg.cfg.d keeps later installs from writing them at all.',
      ],
      ops: removal?.paths ? [{ op: 'append', ins: ins.index, command: `rm -rf ${removal.paths.join(' ')}` }] : null,
      why: removal?.why ?? 'the files are spread over directories that are not removed as a whole',
    });
  }
  return out;
}

const GO_BUILD = /((?:^|[\s;&|(])go[ \t]+build)(?=[ \t\\]|$)/g;

function stripBinaries(env) {
  const out = [];
  for (const [layer, ins] of [...env.targetByLayer].sort((a, b) => a[0] - b[0])) {
    if (!['RUN', 'COPY', 'ADD'].includes(ins.keyword)) continue;
    const found = env.ctxJunkPartial(layer);
    if (found.length === 0) continue;
    const paths = found.flatMap((j) => env.paths(j));
    let ops = null;
    if (ins.keyword === 'RUN') {
      const goBuild = env.commands(ins).filter((an) => an.programName === 'go' && an.args[0]?.text === 'build');
      if (goBuild.length > 0 && goBuild.every((an) => !an.args.some((w) => /^-?-ldflags/.test(w.text)))) {
        ops = [{ op: 'sub', ins: ins.index, pattern: GO_BUILD, with: '$1 -ldflags="-s -w"' }];
      } else if (goBuild.length === 0 && paths.length <= 10 && ['usr/bin/strip', 'bin/strip', 'usr/local/bin/strip'].some((p) => env.fs.visible.has(p))) {
        ops = [{ op: 'append', ins: ins.index, command: `strip ${paths.map((p) => quote(`/${p}`)).join(' ')}` }];
      }
    }
    out.push({
      rule: 'strip-binaries',
      tier: 2,
      title: ins.keyword === 'RUN'
        ? `Strip the binaries this step builds or installs (${lines(ins)})`
        : `Strip the binaries copied on ${lines(ins)} (in the stage that builds them)`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: (claims, find) => ({
        kind: 'range',
        min: sum(claims.map((c) => c.bytes)),
        max: sum(claims.map((c) => find(c).bytesMax ?? c.bytes)),
        basis: 'ELF section tables: symbol tables and their string tables are the lower bound, everything not loaded at run time the upper',
      }),
      cache: 'none',
      cacheReason: null,
      breakage: 'Native stack traces lose symbol names (Go panic traces keep function names); debuggers and profilers need the symbols.',
      evidence: [`${paths.length} unstripped ${paths.length === 1 ? 'binary' : 'binaries'}, for example /${paths[0]}.`],
      ops,
      why: 'stripping belongs in the build command or build stage, which differs per toolchain',
    });
  }
  return out;
}

const DEV_SUBS = [
  [/((?:^|[\s;&|(])npm[ \t]+(?:ci|install|i))(?=[ \t\\]|$)/g, '$1 --omit=dev'],
  [/((?:^|[\s;&|(])yarn(?:[ \t]+install)?)(?=(?:[ \t]+--[\w-]+(?:=[^\s;&|\\]+)?)*[ \t\\]*(?:$|&&|;|\|\|))/g, '$1 --production'],
  [/((?:^|[\s;&|(])pnpm[ \t]+(?:install|i))(?=[ \t\\]|$)/g, '$1 --prod'],
];

// Dockerfile text that brings in a Yarn other than the classic 1.x the Node images ship.
const YARN_BERRY_TEXT = /\byarn[ \t]+set[ \t]+version\b|\bcorepack\b|\byarn@(?:berry|stable|canary|[2-9]|\d{2,})|\byarnPath\b/;

/** What shows the image installs with Yarn 2 or later (Berry), or null. */
function yarnBerry(env) {
  for (const p of env.fs.visible.keys()) {
    if (p.includes('node_modules/')) continue; // a package's own files say nothing of the project's Yarn
    const name = p.slice(p.lastIndexOf('/') + 1);
    if (name === '.yarnrc.yml') return `/${p}`;
    if (name === '.pnp.cjs' || name === '.pnp.loader.mjs') return `/${p}`;
    if (p.includes('.yarn/releases/')) return `/${p}`;
  }
  const line = env.lineage.find((ins) => YARN_BERRY_TEXT.test(ins.raw));
  return line ? `line ${line.lineStart}` : null;
}

/** True for a package manager command that runs a script or a package's program: `npm run lint`, `yarn test`, `npx x`. */
function runsNodeScript(an) {
  const name = an.programName;
  if (['npx', 'pnpx', 'bunx'].includes(name)) return true;
  if (!['npm', 'yarn', 'pnpm'].includes(name)) return false;
  const sub = parseArgs(an.args).operands[0]?.word.text;
  if (name === 'npm') return ['run', 'run-script', 'rum', 'urn', 'test', 't', 'tst', 'start', 'restart', 'exec', 'x', 'it', 'cit', 'install-test', 'pack', 'publish'].includes(sub);
  // yarn and pnpm run a script by its bare name.
  return sub !== undefined && installCommand(an) === null
    && !['config', 'cache', 'global', 'set', 'store', 'prune', 'fetch', 'add', 'remove', 'link', 'setup', 'env', 'info', 'why', 'list', 'audit'].includes(sub);
}

function removeDevDeps(env) {
  const npmInstalls = (ins) => env.commands(ins).map((an) => installCommand(an)).filter((ic) => ic !== null && ic.manager === 'npm');
  // The RUN that installed what a layer shows: the layer's own RUN, or, for a
  // layer that only re-owns files (chown -R), the install RUN that stored them.
  const origin = (layer) => {
    const target = env.targetByLayer.get(layer);
    if (!target || target.keyword !== 'RUN') return null;
    if (npmInstalls(target).length > 0) return target;
    const stored = new Set(env.waste.filter((w) => w.kind === 'modified-copy' && w.hiddenBy === layer && w.storedInstruction !== null)
      .map((w) => w.storedInstruction));
    const runs = [...stored].map((i) => env.model.instructions[i]).filter((i) => i.keyword === 'RUN' && npmInstalls(i).length > 0);
    return runs.length === 1 ? runs[0] : null;
  };
  const groups = new Map();
  for (const j of env.junk) {
    if (j.category !== 'dev-dependencies' || !String(j.packageId).startsWith('npm:')) continue;
    const ins = origin(j.layers[0]);
    if (ins === null) continue;
    if (!groups.has(ins.index)) groups.set(ins.index, { ins, found: [] });
    groups.get(ins.index).found.push(j);
  }
  const out = [];
  for (const { ins, found } of groups.values()) {
    const installs = npmInstalls(ins);
    const program = installs[0].program;
    const sub = DEV_SUBS[program === 'npm' ? 0 : program === 'yarn' ? 1 : 2];
    const builds = env.lineage.some((other) => other.keyword === 'RUN' && env.pos.get(other.index) >= env.pos.get(ins.index)
      && env.commands(other).some((an) => runsNodeScript(an) || (other !== ins && opaqueIn(env, an, false) !== null)
        || ['tsc', 'webpack', 'vite', 'rollup', 'esbuild', 'next', 'ng'].includes(an.programName)));
    const berry = program === 'yarn' ? yarnBerry(env) : null;
    const layers = [...new Set(found.flatMap((j) => j.layers))];
    const elsewhere = layers.some((l) => env.targetByLayer.get(l) !== ins);
    // npm lists every installed package in node_modules/.package-lock.json; without the
    // development ones that file is smaller, by an amount only npm's own output would tell.
    let lockBytes = 0;
    for (const l of layers) {
      const L = env.index.layers[l];
      for (let i = L.fileStart; i < L.fileEnd; i++) {
        const e = env.index.files[i];
        if (e.type === 'file' && e.path.endsWith('node_modules/.package-lock.json') && env.fs.visible.get(e.path) === i) lockBytes += e.size;
      }
    }
    out.push({
      rule: 'remove-dev-deps',
      tier: 2,
      title: `Leave development dependencies out of the image (${lines(ins)})`,
      instructions: [ins.index],
      layers,
      claims: found.map((j) => claim('junk', j)),
      predict: (claims) => {
        const bytes = sum(claims.map((c) => c.bytes));
        return lockBytes === 0 ? { kind: 'exact', bytes }
          : { kind: 'range', min: bytes, max: bytes + lockBytes, basis: 'the packages themselves, measured; node_modules/.package-lock.json shrinks as well, by at most its own size' };
      },
      cache: 'none',
      cacheReason: null,
      breakage: builds
        ? 'A build step in this Dockerfile needs the development tools: keep the install as it is and run `npm prune --omit=dev` after the build, in the same RUN.'
        : 'Anything that runs tests, linters or a build inside the image needs the development tools.',
      evidence: [
        `${found.length} devDependencies packages (${fmt(sum(found.map((j) => j.bytes)))}) are in node_modules.`,
        ...(elsewhere ? ['A later chown stores these files a second time. That second copy is counted under the chown finding, not here: '
          + 'with both changes the savings add up, and this change alone saves about twice this figure.'] : []),
      ],
      ops: builds || berry !== null || installs.length !== 1 ? null : [{ op: 'sub', ins: ins.index, pattern: sub[0], with: sub[1] }],
      why: builds ? 'a later build step needs the development tools'
        : berry !== null ? `this is Yarn 2 or later (${berry}), whose install has no --production: \`yarn workspaces focus --all --production\` installs without them`
          : 'the install command could not be edited mechanically',
    });
  }
  return out;
}

// The Python project installers that put a `dev` dependency group into the environment
// unless told not to, and the flag that tells them. `chosen`: options with which the
// command already picks its groups itself.
const PY_INSTALLERS = {
  uv: { sub: 'sync', pattern: /((?:^|[\s;&|(])uv[ \t]+sync)(?=[ \t\\]|$)/g, with: '$1 --no-dev', flag: '--no-dev',
    chosen: ['--no-dev', '--only-dev', '--dev', '--group', '--only-group', '--all-groups', '--no-default-groups', '--no-group'],
    env: ['UV_NO_DEV', 'UV_NO_DEFAULT_GROUPS', 'UV_ONLY_DEV'] },
  poetry: { sub: 'install', pattern: /((?:^|[\s;&|(])poetry[ \t]+install)(?=[ \t\\]|$)/g, with: '$1 --without dev', flag: '--without dev',
    chosen: ['--without', '--with', '--only', '--no-dev', '--all-groups', '--only-root'], env: [] },
  pdm: { sub: 'install', pattern: /((?:^|[\s;&|(])pdm[ \t]+install)(?=[ \t\\]|$)/g, with: '$1 --prod', flag: '--prod',
    chosen: ['--prod', '--production', '-G', '--group', '--dev', '-d', '--no-default', '--without'], env: [] },
};
// A pin to Poetry before 1.2, which has no --without.
const OLD_POETRY = /\bpoetry(?:[ \t]*(?:==|@)|_VERSION[ \t]*=)[ \t]*["']?(?:0\.|1\.[01](?:\.|\b))/i;

/** The project install a command runs ({program, words, adjacent}), or null. */
function pyInstall(an) {
  const spec = PY_INSTALLERS[an.programName];
  if (!spec) return null;
  const words = an.args.map((w) => w.text);
  const at = words.findIndex((w) => !w.startsWith('-'));
  if (at < 0 || words[at] !== spec.sub) return null;
  return { program: an.programName, words, adjacent: at === 0 };
}

function removePyDevDeps(env) {
  const { model } = env;
  if (!env.usable) return [];
  const installsOf = (ins) => (ins.keyword === 'RUN' ? env.commands(ins).map(pyInstall).filter((x) => x !== null) : []);
  const stageOf = (from) => model.stages.find((s) => s.name !== null && s.name.toLowerCase() === from.toLowerCase())
    ?? (/^\d+$/.test(from) ? model.stages[Number(from)] ?? null : null);
  // Where the packages were installed: the instructions of the stage that ran the install
  // (the final image's own lineage, or the stage a COPY --from took the environment from).
  const scopeOf = (layer) => {
    const target = env.targetByLayer.get(layer);
    if (!target) return null;
    if (target.keyword === 'RUN') {
      if (installsOf(target).length > 0) return { key: 'final', lineage: env.lineage };
      // A layer that only re-owns files (chown -R): the install RUN that stored them.
      const stored = new Set(env.waste.filter((w) => w.kind === 'modified-copy' && w.hiddenBy === layer && w.storedInstruction !== null)
        .map((w) => w.storedInstruction));
      return [...stored].some((i) => installsOf(model.instructions[i]).length > 0) ? { key: 'final', lineage: env.lineage } : null;
    }
    if (target.keyword === 'COPY' && typeof target.flags?.from === 'string') {
      const stage = stageOf(target.flags.from);
      return stage ? { key: `stage:${stage.index}`, lineage: lineageInstructions(model, stage) } : null;
    }
    return null;
  };
  const byId = new Map((env.packages?.packages ?? []).map((p) => [p.id, p]));
  const groups = new Map();
  for (const j of env.junk) {
    if (j.category !== 'dev-dependencies' || !byId.get(j.packageId) || byId.get(j.packageId).manager !== 'pip') continue;
    const scope = scopeOf(j.layers[0]);
    if (scope === null) continue;
    if (!groups.has(scope.key)) groups.set(scope.key, { scope, found: [] });
    groups.get(scope.key).found.push(j);
  }
  const out = [];
  for (const { scope, found } of groups.values()) {
    const runs = scope.lineage.filter((ins) => installsOf(ins).length > 0);
    if (runs.length === 0) continue;
    const installs = runs.flatMap(installsOf);
    const programs = new Set(installs.map((x) => x.program));
    // A command that already picks its groups, or an ENV that does: the dev packages came
    // from a choice this rule cannot second-guess.
    const chosen = installs.some((x) => x.words.some((w) => PY_INSTALLERS[x.program].chosen
      .some((f) => w === f || w.startsWith(`${f}=`) || (f.length === 2 && w.startsWith(f)))));
    const envSet = scope.lineage.some((ins) => ins.keyword === 'ENV' && [...programs].some((p) => PY_INSTALLERS[p].env
      .some((v) => new RegExp(`(?:^|\\s)${v}[=\\s]`).test(ins.args))));
    if (chosen || envSet) continue;
    const pkgs = [...new Set(found.map((j) => j.packageId))].map((id) => byId.get(id));
    const devNames = new Set(pkgs.map((p) => p.name.toLowerCase().replace(/[-_.]+/g, '-')));
    const named = (word) => devNames.has(String(word).toLowerCase().replace(/[-_.]+/g, '-'));
    // A later step or the container's command that runs one of them needs them installed.
    const firstAt = scope.lineage.indexOf(runs[0]);
    const later = scope.lineage.slice(firstAt).filter((ins) => ins.keyword === 'RUN')
      .find((ins) => env.commands(ins).some((an) => named(an.programName ?? '') || (ins !== runs[0] && opaqueIn(env, an, false) !== null)
        || an.args.some((w, k) => k > 0 && ['-m', 'run', 'x', 'exec'].includes(an.args[k - 1].text) && named(w.text))));
    const words = (ins) => (ins.argv ?? ins.args.split(/[\s"',[\]]+/)).filter((w) => w !== '');
    const started = env.lineage.filter((ins) => ins.keyword === 'CMD' || ins.keyword === 'ENTRYPOINT')
      .find((ins) => words(ins).some((w) => named(w.split('/').pop())));
    const user = later ?? started ?? null;
    const sure = user !== later || env.commands(user).every((an) => opaqueIn(env, an, false) === null);
    const program = programs.size === 1 ? [...programs][0] : null;
    const old = program === 'poetry' && OLD_POETRY.test(model.text);
    const bytes = sum(found.map((j) => j.bytes));
    const locations = new Set(pkgs.map((p) => p.location));
    const undecided = (env.packages?.packages ?? []).filter((p) => p.manager === 'pip' && p.dev === null && locations.has(p.location));
    const maybe = sum(undecided.map((p) => p.measuredBytes));
    const where = [...locations].map((l) => `/${l}`).join(', ');
    out.push({
      rule: 'remove-dev-deps',
      tier: 2,
      title: `Leave the development dependency group out of the image (${runs.map(lines).join(', ')})`,
      instructions: runs.map((ins) => ins.index),
      layers: [...new Set(found.flatMap((j) => j.layers))],
      claims: found.map((j) => claim('junk', j)),
      predict: (claims) => {
        const b = sum(claims.map((c) => c.bytes));
        return maybe === 0 ? { kind: 'exact', bytes: b }
          : { kind: 'range', min: b, max: b + maybe, basis: 'the dev group\'s own packages, measured; the upper bound adds every package no pyproject.toml in the image accounts for' };
      },
      cache: 'none',
      cacheReason: null,
      breakage: user !== null
        ? `Line ${user.lineStart} ${sure ? 'runs' : 'may run'} a tool only the dev group installs: keep the group where that step runs, or install the tool there on its own.`
        : 'Anything that runs tests, linters or type checks inside the image needs the dev group.',
      evidence: [
        `${pkgs.length} packages (${fmt(bytes)}) in ${where} are there only because of the dev dependency group, `
          + `for example ${pkgs.sort((a, b) => b.measuredBytes - a.measuredBytes).slice(0, 4).map((p) => p.name).join(', ')}.`,
        ...(program !== null ? [`${program} installs that group by default; ${PY_INSTALLERS[program].flag} leaves it out.`] : []),
        ...(maybe > 0 ? [`${undecided.length} more packages (${fmt(maybe)}) come from requirements no pyproject.toml in the image lists `
          + '(a workspace root, another group); they leave too if they are development tools.'] : []),
      ],
      ops: user !== null || program === null || old || installs.some((x) => !x.adjacent) ? null
        : runs.map((ins) => ({ op: 'sub', ins: ins.index, pattern: PY_INSTALLERS[program].pattern, with: PY_INSTALLERS[program].with })),
      why: user !== null ? `line ${user.lineStart} runs one of the development tools`
        : program === null ? 'the environment is installed by more than one tool'
          : old ? 'the Dockerfile pins a Poetry older than 1.2, which has no --without'
            : 'an install command puts options before its subcommand',
    });
  }
  return out;
}

// The most `find` commands a bytecode cleanup is split into: past that the directories are too scattered to name.
const MAX_PYCACHE_FINDS = 8;
const BYTECODE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$/;

/**
 * The directories whose __pycache__ directories one RUN removes, or why there are none. Each bytecode
 * file the layer holds is covered by the highest directory above its __pycache__ (from the
 * site-packages or dist-packages directory down) that holds no bytecode of an earlier layer: a find
 * over a directory removes all of it, and the base image's bytecode is no gain (it stays in the
 * base layer) and slows the start.
 * @param {string[]} paths   the layer's bytecode files
 * @param {Set<string>} held  every directory above a bytecode file of the earlier layers
 */
function pycacheRoots(paths, held) {
  const unsafe = (dir) => held.has(dir);
  const roots = new Set();
  for (const p of paths) {
    const parts = p.split('/');
    const at = parts.indexOf('__pycache__');
    if (at < 0) return { roots: null, why: 'some of the bytecode is not in a __pycache__ directory' };
    // The cache directory itself is the narrowest directory a find can start from.
    const candidates = [];
    const top = Math.max(parts.lastIndexOf('site-packages', at), parts.lastIndexOf('dist-packages', at));
    for (let k = top >= 0 ? top + 1 : at; k <= at + 1; k++) if (k >= 2) candidates.push(parts.slice(0, k).join('/'));
    const root = candidates.find((c) => !unsafe(c));
    if (root === undefined) return { roots: null, why: 'an earlier layer holds bytecode in the same __pycache__ directory' };
    roots.add(root);
  }
  // A directory inside another one in the set is covered by it.
  const all = [...roots].sort();
  const kept = all.filter((r) => !all.some((o) => o !== r && r.startsWith(`${o}/`)));
  if (kept.length > MAX_PYCACHE_FINDS) return { roots: null, why: 'the base image holds bytecode among this RUN\'s, in too many directories to name' };
  return { roots: kept, why: null };
}

// Commands that import no Python module.
const BYTECODE_FREE = new Set([...DIR_ONLY, 'apt-get', 'apt', 'apk', 'cp', 'mv', 'cat', 'tar', 'ls', 'grep', 'sed', 'find', 'npm', 'yarn', 'pnpm', 'node', 'go', 'cargo']);

function removePycache(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['pycache']);
    if (found.length === 0) continue;
    if (!env.commands(ins).some((an) => pipArgs(an) !== null && installCommand(an) !== null)) continue;
    const paths = found.flatMap((j) => env.paths(j));
    const held = new Set();
    for (let k = 0; k < env.index.layers[layer].fileStart; k++) {
      const e = env.index.files[k];
      if ((e.type !== 'file' && e.type !== 'hardlink' && e.type !== 'symlink') || !BYTECODE.test(e.path)) continue;
      const parts = e.path.split('/');
      for (let n = 1; n < parts.length; n++) held.add(parts.slice(0, n).join('/'));
    }
    const { roots, why } = pycacheRoots(paths, held);
    let common = paths[0].split('/').slice(0, -1);
    for (const p of paths) {
      const parts = p.split('/');
      let k = 0;
      while (k < common.length && common[k] === parts[k]) k++;
      common = common.slice(0, k);
    }
    while (common.length > 0 && common[common.length - 1] === '__pycache__') common.pop();
    const where = `/${common.join('/')}`;
    // A later RUN that runs Python, or a program this file does not know, writes what it imports again.
    const at = env.pos.get(ins.index);
    const rewritten = at === undefined ? undefined : env.lineage.slice(at + 1).find((r) => r.keyword === 'RUN'
      && env.commands(r).some((an) => an.program !== null && !BYTECODE_FREE.has(an.programName)));
    out.push({
      rule: 'remove-pycache',
      tier: 2,
      title: `Remove the compiled Python bytecode this RUN writes (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: rewritten === undefined ? exact : (claims, find) => {
        const p = exact(claims, find);
        return p.kind !== 'exact' ? p : { kind: 'range', min: 0, max: p.bytes,
          basis: `the bytecode, measured; the RUN on ${lines(rewritten)} may import some of it and write that part again` };
      },
      cache: 'none',
      cacheReason: null,
      breakage: 'Python recompiles each module it imports at every container start (slower start, more CPU), and again on every start when the directory is not writable by the run-time user.',
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)))} of .pyc files under ${where} are stored in this layer.`,
        'pip install --no-compile avoids writing them in the first place.',
      ],
      ops: roots === null ? null
        : roots.map((r) => `/${r}`).map((dir) => ({ op: 'append', ins: ins.index, command: `find ${quote(dir)} -name __pycache__ -type d -prune -exec rm -rf {} +` })),
      why: why ?? 'the bytecode is spread over the whole filesystem',
    });
  }
  return out;
}

function cleanRpm(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['rpm-cache']);
    const dirs = [...new Set(found.flatMap((j) => env.paths(j)).map((p) => `/${p.split('/').slice(0, 3).join('/')}`))].sort();
    const program = env.programs(ins).find((p) => RPM_PROGRAMS.includes(p)) ?? null;
    // A later RUN that calls the package manager downloads the metadata again into its own
    // layer: the cache is gone for good only when they run as one RUN that ends by removing it.
    const index = sum(found.map((j) => j.bytes)) > 0;
    const found2 = !index ? { readers: [], blocker: null, opaque: () => null } : indexReaders(env, ins, INDEX_FAMILIES.rpm);
    const { readers } = found2;
    const logs = packageLogs(env, layer, 'rpm', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = index ? [`rm -rf ${dirs.map((d) => `${d}/*`).join(' ')}`] : [];
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, found2, commands, 'the metadata',
      index ? indexOutside(env, ins, dirs.map((d) => d.slice(1)), INDEX_FAMILIES.rpm) : null, commands.filter((c) => c !== logs?.command));
    const merged = fix.ops !== null && readers.length > 0;
    out.push({
      rule: 'clean-rpm-cache',
      // The logs alone are a review item: nothing here is cache, and a Dockerfile that cleans its index is already safe.
      tier: index ? 1 : 2,
      title: !index
        ? `Remove the package manager's log in the RUN that writes it (${lines(ins)})`
        : readers.length === 0
          ? `Remove the package manager's cache in the RUN that fills it (${lines(ins)})`
          : `Run the package manager's steps as one RUN and remove its cache at the end (lines ${ins.lineStart}–${fix.last.lineEnd})`,
      instructions: [...(merged ? env.lineage.slice(env.pos.get(ins.index), env.pos.get(fix.last.index) + 1).map((i) => i.index) : [ins.index]), ...(fix.ops !== null ? fix.also.map((r) => r.index) : [])],
      layers: [layer],
      claims: [...found.map((j) => claim('junk', j)), ...(logs ? [logs.claim] : []), ...fix.extra.map((w) => claim('waste', w))],
      predict: exact,
      cache: merged ? 'may-slow' : 'none',
      cacheReason: merged ? `lines ${ins.lineStart}–${fix.last.lineEnd} rebuild together whenever any of them changes` : null,
      breakage: index ? null : LOGS_ONLY_NOTE,
      evidence: [
        ...(!index ? [] : [
          `${fmt(sum(found.map((j) => j.bytes)))} of repository metadata and downloaded packages under ${dirs.join(', ')} are stored in this layer.`,
          readers.length === 0
            ? `${program ?? 'The package manager'} downloads the metadata again when it next needs it${fix.blocked ? '.' : `; no later step of this Dockerfile reads it: no RUN, ONBUILD trigger or start command runs it or names the cache, and no RUN runs a program whose steps this file does not show. ${UNSEEN_START}`}`
            : `${cap(readsIndex(found2, readers[0], 'the metadata'))}: removed before it, ${program ?? 'the package manager'} would download it a second time into its own layer, and could answer differently.`]),
        ...(logs ? logs.evidence : []),
      ],
      ops: fix.ops,
      why: fix.why,
    });
  }
  return out;
}

// The downloaded gems Bundler and RubyGems keep beside what they installed.
const GEM_CACHE = /(?:^|\/)(?:bundle|gems\/[\d.]+|ruby\/[\d.]+)\/cache\/[^/]+\.gem$/;

/**
 * Package caches no rewrite here reaches: one a COPY or ADD brings in from a build stage or the
 * context, and the gems Bundler keeps. Reported only, never rewritten.
 */
function unreachedCaches(env) {
  const out = [];
  const report = (layer, ins, found, title, why, breakage) => out.push({
    rule: 'cache-mount',
    tier: 2,
    title,
    instructions: [ins.index],
    layers: [layer],
    claims: found.map((j) => claim('junk', j)),
    predict: exact,
    cache: 'none',
    cacheReason: null,
    breakage,
    evidence: [`${fmt(sum(found.map((j) => j.bytes)))} of package cache is stored in this layer, for example /${env.paths(found[0])[0]}.`],
    ops: null,
    why,
  });
  for (const [layer, ins] of [...env.targetByLayer].sort((a, b) => a[0] - b[0])) {
    if (ins.keyword === 'COPY' || ins.keyword === 'ADD') {
      const found = env.junkIn(layer, ['npm-cache', 'build-cache', 'pip-cache']);
      if (found.length > 0) {
        report(layer, ins, found, `Leave the package cache out of what is copied (${lines(ins)})`,
          'what is copied is chosen in the Dockerfile or .dockerignore, and the copy may be wanted',
          'A step or a start command that installs from the copied cache (offline) would miss it.');
      }
    } else if (ins.keyword === 'RUN') {
      const found = env.junkIn(layer, ['source-archives']).filter((j) => env.paths(j).every((p) => GEM_CACHE.test(p)));
      if (found.length > 0) {
        report(layer, ins, found, `Remove the downloaded gems after the install (${lines(ins)})`,
          'which directory holds them depends on the Bundler settings: `rm -rf` it at the end of the same RUN',
          '`gem pristine` and an offline reinstall need the downloaded gems.');
      }
    }
  }
  return out;
}

/** An archive that a RUN unpacks or installs from, and leaves beside the result. */
function removeArchive(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['source-archives']);
    if (found.length === 0) continue;
    const words = new Set(env.commands(ins).flatMap(unpackedArgs));
    if (words.size === 0) continue;
    const named = [];
    const claims = [];
    for (const j of found) {
      const paths = env.paths(j).filter((p) => words.has(`/${p}`));
      // A finding is claimed whole or not at all: its bytes are one number.
      if (paths.length !== j.files.length) continue;
      for (const p of paths) named.push(p);
      claims.push(claim('junk', j));
    }
    if (claims.length === 0) continue;
    out.push({
      rule: 'remove-archive',
      tier: 2,
      title: `Delete the archive once it is unpacked, in the same RUN (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims,
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: 'Anything that reads the archive itself at run time (unpacking it again, verifying its checksum) would miss it.',
      evidence: [`${named.map((p) => `/${p}`).slice(0, 3).join(', ')}${named.length > 3 ? ', …' : ''} ${named.length === 1 ? 'is' : 'are'} unpacked by this RUN and still in the image beside the result.`],
      ops: [{ op: 'append', ins: ins.index, command: `rm -f ${named.sort().map((p) => quote(`/${p}`)).join(' ')}` }],
      why: null,
    });
  }
  return out;
}

// ---------------------------------------------------------------- tier 3

const isBuild = (an) => {
  if (an.programName === null) return false;
  const words = [an.programName, ...an.args.map((w) => w.text)];
  return BUILD_WORDS.some((b) => b.every((w, i) => words[i] === w));
};

/** True when the image's start command is itself a build: the toolchain is what the image is for. */
function buildsAtRunTime(env) {
  const argv = [...(env.index.config?.entrypoint ?? []), ...(env.index.config?.cmd ?? [])];
  return argv.some((w) => BUILDER_NAME.test(String(w).split(/\s+/)[0].split('/').pop()));
}

function multiStageSplit(env) {
  if (!env.finalStage || buildsAtRunTime(env)) return [];
  const toolchain = env.junk.filter((j) => j.category === 'compiler-toolchain' || j.category === 'build-cache');
  if (toolchain.length === 0) return [];
  const toolchainLayers = new Set(toolchain.flatMap((j) => j.layers));
  const builders = env.lineage.filter((ins) => ins.keyword === 'RUN' && env.commands(ins).some((an) => isBuild(an)
    || (pipArgs(an) !== null && installCommand(an) !== null && toolchainLayers.has(env.layerOf.get(ins.index)))));
  if (builders.length === 0) return [];
  const extra = env.junk.filter((j) => ['headers', 'static-libs', 'source-archives'].includes(j.category));
  const from = env.model.instructions[env.finalStage.instructions[0]];
  return [{
    rule: 'multi-stage-split',
    tier: 3,
    title: `Build in one stage and copy only the result into a clean final stage (build on ${lines(builders[builders.length - 1])})`,
    instructions: [from.index, ...builders.map((b) => b.index)],
    layers: [...toolchainLayers].sort((a, b) => a - b),
    claims: [...toolchain, ...extra].map((j) => claim('junk', j)),
    predict: (claims, find) => {
      const min = sum(claims.filter((c) => ['compiler-toolchain', 'build-cache'].includes(find(c).category)).map((c) => c.bytes));
      return {
        kind: 'range',
        min,
        max: sum(claims.map((c) => c.bytes)),
        basis: 'compiler, build cache and build-only files measured in the final filesystem; the size of the run-time base image '
          + 'and the run-time libraries the build needs are not counted, so the real saving can differ in both directions',
      };
    },
    cache: 'may-slow',
    cacheReason: 'the COPY --from step re-runs whenever the build output changes, and the build stage shares no layers with the final image',
    breakage: 'The final stage lacks whatever the build stage installed: shared libraries (libpq-dev → libpq5), CA certificates, users, time zone data. Each run-time dependency must be installed there and the image tested.',
    evidence: [
      `The final image ships ${fmt(sum(toolchain.map((j) => j.bytes)))} of compilers and build caches`
        + `${extra.length ? ` and ${fmt(sum(extra.map((j) => j.bytes)))} of headers, static libraries and archives` : ''}.`,
      `Name the current stage (FROM … AS build), then add a final stage that starts from a run-time base and uses COPY --from=build for the build output.`,
    ],
    ops: null,
    why: null,
  }];
}

function removeCompilers(env) {
  const out = [];
  const byId = new Map((env.packages?.packages ?? []).map((p) => [p.id, p]));
  for (const [layer, ins] of runTargets(env)) {
    const tool = env.junkIn(layer, ['compiler-toolchain']);
    if (tool.length === 0) continue;
    if (buildsAtRunTime(env)) continue;
    const extra = env.junkIn(layer, ['headers', 'static-libs']);
    const installed = new Set(tool.map((j) => byId.get(j.packageId)).filter(Boolean).map((p) => `${p.manager}:${p.name}`));
    // Only the toolchain packages by name (junk.js toolchainDpkgName): a package junk.js counts for
    // holding a file under a toolchain directory (usr/lib/gcc, …) may be anything else as well.
    const named = [...new Set(env.commands(ins).map((an) => installCommand(an)).filter((ic) => ic !== null)
      .flatMap((ic) => ic.named.filter((n) => installed.has(`${ic.manager}:${n}`)).map((n) => `${ic.manager}:${n}`)))];
    // The claim holds the bytes of every one of them: purging only some would remove less than it says.
    const other = named.filter((n) => n.startsWith('dpkg:') && !toolchainDpkgName(n.slice(5)));
    const dpkg = named.filter((n) => n.startsWith('dpkg:')).map((n) => n.slice(5));
    out.push({
      rule: 'remove-compilers',
      tier: 3,
      title: `Remove the compiler toolchain once the build is done (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: [...tool, ...extra].map((j) => claim('junk', j)),
      predict: (claims, find) => ({
        kind: 'range',
        min: sum(claims.filter((c) => find(c).category === 'compiler-toolchain').map((c) => c.bytes)),
        max: sum(claims.map((c) => c.bytes)),
        basis: 'package files measured in this layer; whether headers and static libraries are needed by a later compile is unknown',
      }),
      cache: 'none',
      cacheReason: null,
      breakage: 'Anything that compiles later fails: a later RUN, pip building C extensions, node-gyp, a JIT. --auto-remove also removes libraries only the toolchain depended on.',
      evidence: [`${tool.length} toolchain packages or directories (${fmt(sum(tool.map((j) => j.bytes)))}) installed by this RUN are in the final image.`],
      ops: dpkg.length > 0 && dpkg.length === named.length && other.length === 0
        ? [{ op: 'append', ins: ins.index, command: `apt-get purge -y --auto-remove ${dpkg.join(' ')}` }] : null,
      why: other.length > 0
        ? `${other.map((n) => n.slice(5)).join(', ')} ${other.length === 1 ? 'is' : 'are'} counted for a file under a toolchain directory but ${other.length === 1 ? 'is' : 'are'} no compiler package by name: a purge of the rest removes less than claimed, and of all of them may remove more than a toolchain`
        : null,
    });
  }
  return out;
}

/** The stage the final stage ultimately starts from an image in, and its FROM instruction. */
function rootStage(env) {
  let stage = env.finalStage;
  while (stage.from.stageRef !== null && stage.from.stageRef !== undefined && env.model.stages[stage.from.stageRef]) stage = env.model.stages[stage.from.stageRef];
  return { stage, from: env.model.instructions[stage.instructions[0]] };
}

function baseSwapSlim(env) {
  if (!env.finalStage || !env.fs.visible.has('var/lib/dpkg/status')) return [];
  const { stage, from } = rootStage(env);
  const image = /^(?:(?:docker\.io\/)?library\/)?([a-z0-9._-]+)$/.exec(stage.from.image ?? '')?.[1] ?? null;
  const tag = stage.from.tag ?? 'latest';
  // Already a reduced variant, or an image that has none: nothing to say. A move to Alpine
  // (another C library) is not proposed unasked.
  if (image === null || !SLIM_FAMILIES.has(image) || /slim|alpine|minimal|distroless/.test(tag)) return [];
  const dpkg = (env.packages?.packages ?? []).filter((p) => p.manager === 'dpkg').length;
  const baseCount = env.alignment.baseLayerCount;
  return [{
    rule: 'base-swap-slim',
    tier: 3,
    title: `Consider the slim variant of the ${image} base image (${lines(from)})`,
    instructions: [from.index],
    layers: [],
    claims: [],
    predict: () => ({ kind: 'none', reason: 'base image sizes are not bundled' }),
    cache: 'none',
    cacheReason: null,
    breakage: 'The slim variant leaves out compilers, version-control tools and development libraries (gcc, git, curl, libpq-dev, …): '
      + 'an install that compiles native code, or a RUN that calls one of them, needs them installed first or a build stage.',
    evidence: [
      ...(baseCount !== null ? [`The base image's layers hold ${fmt(sum(env.index.layers.slice(0, baseCount).map((l) => l.contentBytes)))}.`] : []),
      `${dpkg} dpkg packages are installed; ${image}:${tag === 'latest' ? 'slim' : `${tag}-slim`} carries the same ${image} on a minimal Debian.`,
    ],
    ops: null,
    why: null,
  }];
}

function baseSwapJre(env) {
  if (!env.finalStage) return [];
  const found = env.junk.filter((j) => j.category === 'jdk-only');
  if (found.length === 0) return [];
  // An image that compiles or links at run time needs the JDK.
  if (runtimeUses(env, ['javac', 'jlink', 'jshell', 'jpackage', 'mvn', 'gradle', 'gradlew', 'ant', 'sbt']) !== null) return [];
  const { from } = rootStage(env);
  return [{
    rule: 'base-swap-jre',
    tier: 3,
    title: `The image ships a JDK: run on a JRE, or a jlink runtime, in the final stage (${lines(from)})`,
    instructions: [from.index],
    layers: [...new Set(found.flatMap((j) => j.layers))].sort((x, y) => x - y),
    claims: found.map((j) => claim('junk', j)),
    predict: (claims) => ({
      kind: 'range',
      min: sum(claims.map((c) => c.bytes)),
      max: sum(claims.map((c) => c.bytes)),
      basis: 'the JDK-only files measured in the image (jmods, ct.sym, src.zip); the compiler and tools in bin/ and what a JRE image leaves out besides are not counted',
    }),
    cache: 'none',
    cacheReason: null,
    breakage: 'Nothing compiles inside the image any more (javac, jshell, annotation processing at run time), and jcmd, jstack and jmap are missing when debugging a live container.',
    evidence: [
      `${fmt(sum(found.map((j) => j.bytes)))} of files only a JDK holds are in the final image, for example /${env.paths(found[0])[0]}.`,
      'Build with the JDK image in one stage and start the final stage FROM the matching JRE image (eclipse-temurin:<version>-jre), copying the jar across.',
    ],
    ops: null,
    why: null,
  }];
}

function baseSwapDistroless(env) {
  if (!env.finalStage || !env.fs.visible.has('bin/sh')) return [];
  const baseCount = env.alignment.baseLayerCount;
  if (baseCount !== null && sum(env.index.layers.slice(0, baseCount).map((l) => l.contentBytes)) < SMALL_BASE) return [];
  const config = env.index.config ?? {};
  const argv = config.entrypoint?.length ? config.entrypoint : config.cmd ?? [];
  const first = argv[0];
  if (typeof first !== 'string' || first === '') return [];
  const base = first.split('/').pop();
  if (SHELLS.has(base) || INTERPRETERS.test(base)) return [];
  const pathVar = (config.env ?? []).find((e) => e.startsWith('PATH='))?.slice(5) ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  const candidates = first.includes('/') ? [first] : pathVar.split(':').map((d) => `${d}/${first}`);
  let entry = null;
  for (const c of candidates) {
    const i = env.fs.visible.get(c.replace(/^\/+/, ''));
    if (i !== undefined) {
      entry = env.index.files[i];
      break;
    }
  }
  if (!entry || entry.type !== 'file' || !entry.elf) return [];
  const isStatic = entry.elf.namesKnown && !entry.elf.sections.some((s) => s.name === '.interp');
  const from = env.model.instructions[env.finalStage.instructions[0]];
  return [{
    rule: 'base-swap-distroless',
    tier: 3,
    title: `The image runs one ${isStatic ? 'static' : 'compiled'} binary: consider a distroless final stage (${lines(from)})`,
    instructions: [from.index],
    layers: [],
    claims: [],
    predict: () => ({ kind: 'none', reason: 'the distroless base size is not bundled and the shared libraries the binary needs are not resolved' }),
    cache: 'none',
    cacheReason: null,
    breakage: 'No shell in the image: shell-form CMD/ENTRYPOINT, curl or wget health checks and `docker exec … sh` stop working; a dynamically linked binary needs each of its shared libraries copied in.',
    evidence: [
      `The start command is /${entry.path}, an ELF binary of ${fmt(entry.size)}${isStatic ? ' with no dynamic loader' : ''}.`,
      `A final stage FROM ${isStatic ? 'gcr.io/distroless/static-debian12' : 'gcr.io/distroless/base-debian12'} with COPY --from for the binary holds little else.`,
    ],
    ops: null,
    why: null,
  }];
}

// The directory the shell or Docker reaches from `base` by `path`, as an absolute path with no
// trailing slash ('/' for the root); null when `path` is not a plain word, or is relative to an
// unknown `base`.
function joinDir(base, path) {
  if (typeof path !== 'string' || !/^[\w@%+=:,./-]+$/.test(path)) return null;
  if (!path.startsWith('/') && base === null) return null;
  const parts = path.startsWith('/') ? [] : base.split('/').filter(Boolean);
  for (const p of path.split('/')) {
    if (p === '' || p === '.') continue;
    if (p === '..') parts.pop();
    else parts.push(p);
  }
  return `/${parts.join('/')}`;
}

/** The working directory at `ins`, from the WORKDIRs before it in the lineage; null when the base image's decides it. */
function workdirAt(env, ins) {
  let dir = null;
  for (const other of env.lineage.slice(0, env.pos.get(ins.index))) {
    if (other.keyword === 'WORKDIR') dir = joinDir(dir, other.args.trim());
  }
  return dir;
}

// Options with which an install reads its manifests from another directory than the shell's.
const MANIFEST_DIR_OPTS = new Set(['--prefix', '--cwd', '--dir', '--directory', '--working-dir', '--project', '--gemfile',
  '--manifest-path', '-modfile', '--modfile', '-C', '-P', '-d']);

/**
 * The directory the install `an` (in segment `at` of RUN `Y`) reads its manifests in: `start`,
 * then each `cd` of the RUN before it. Null when that is not certain: a cd whose failure may be
 * ignored (`||`), one inside a pipeline, one to a variable, to $HOME or to `-`, any other command
 * that can move the shell (pushd, popd, source, eval), a RUN this file did not split, or an
 * option or variable of the install that names another directory or file.
 */
function installDir(env, Y, at, an, start) {
  if (an.args.some((w) => MANIFEST_DIR_OPTS.has(w.text.split('=')[0]))) return null;
  if (an.assignments.some((w) => /^(?:PIPENV_PIPFILE|BUNDLE_GEMFILE|npm_config_prefix|NPM_CONFIG_PREFIX|COMPOSER|GOFLAGS)=/.test(w.text))) return null;
  const segs = env.segments(Y);
  let dir = start;
  for (let s = 0; s < at; s++) {
    const moves = segs[s].pipeline.filter((p) => ['cd', 'pushd', 'popd', 'source', '.', 'eval', 'exec'].includes(p.programName));
    if (moves.length === 0) continue;
    if (!Array.isArray(Y.commands) || segs[s].pipeline.length > 1 || moves[0].programName !== 'cd') return null;
    if (Y.commands[s]?.joiner === '||' || Y.commands[s + 1]?.joiner === '||') return null;
    const words = moves[0].args.map((w) => w.text);
    while (words.length > 1 && ['-P', '-L', '-e'].includes(words[0])) words.shift();
    if (words[0] === '--') words.shift();
    if (words.length !== 1 || words[0].startsWith('-')) return null;
    dir = joinDir(dir, words[0]);
    if (dir === null) return null;
  }
  return dir;
}

function reorderInstructions(env) {
  const out = [];
  if (!env.finalStage) return out;
  const byStage = new Map();
  for (const ins of env.lineage) {
    if (!byStage.has(ins.stage)) byStage.set(ins.stage, []);
    byStage.get(ins.stage).push(ins);
  }
  for (const stage of byStage.values()) {
    for (let x = 0; x < stage.length; x++) {
      const X = stage[x];
      if (X.keyword !== 'COPY' && X.keyword !== 'ADD') continue;
      if (X.flags?.from !== undefined || X.heredocs.length > 0 || X.args.trim().startsWith('[')) continue;
      const words = tokenize(X.args)[0]?.words.map((w) => w.text) ?? [];
      if (words.length < 2 || !words.slice(0, -1).some((s) => s === '.' || s === './' || s === '*')) continue;
      for (let y = x + 1; y < stage.length; y++) {
        const Y = stage[y];
        if (Y.keyword === 'COPY' || Y.keyword === 'ADD') break;
        if (Y.keyword !== 'RUN') continue;
        let manifest = null;
        let installer = null;
        let at = -1;
        const segs = env.segments(Y);
        for (let s = 0; s < segs.length && manifest === null; s++) {
          for (const an of segs[s].pipeline) {
            if (an.programName === null) continue;
            const args = an.args.map((w) => w.text);
            const ic = installCommand(an);
            const sub = args.find((a) => !a.startsWith('-'));
            manifest = MANIFESTS.find((m) => m.test(an.programName, sub, ic, args.filter((a) => !a.startsWith('-')))) ?? null;
            if (manifest === null && pipArgs(an) !== null && ic !== null) {
              const req = ic.parsed.opts.filter((o) => (o.name === 'r' || o.name === 'requirement') && o.value).map((o) => o.value);
              if (req.length > 0 && req.every((r) => /^[\w./-]+$/.test(r) && !r.startsWith('/'))) manifest = { files: req, all: true };
            }
            if (manifest !== null) {
              installer = an;
              at = s;
              break;
            }
          }
        }
        if (manifest === null) continue;
        // Where the install reads each manifest, as an image path, and so where in the build
        // context it is: the COPY puts the context root at its destination (resolved against the
        // WORKDIR), and the install reads its manifests in the RUN's directory (the WORKDIR, then
        // each `cd` before it).
        const sources = words.slice(0, -1);
        const dest = words[words.length - 1];
        const workdir = workdirAt(env, X);
        const destDir = joinDir(workdir, dest);
        const runDir = installDir(env, Y, at, installer, workdir);
        const wanted = manifest.files.map((f) => {
          const path = runDir === null ? null : joinDir(runDir, f);
          const prefix = destDir === '/' ? '/' : `${destDir}/`;
          return { at: path, ctx: path !== null && destDir !== null && path.startsWith(prefix) ? path.slice(prefix.length) : null };
        });
        // Only manifests the COPY really brought in are named.
        const layer = env.layerOf.get(X.index);
        const L = layer === undefined ? null : env.index.layers[layer];
        const present = new Set();
        if (L) for (let i = L.fileStart; i < L.fileEnd; i++) if (env.index.files[i].type === 'file') present.add(env.index.files[i].path);
        const found = wanted.filter((m) => m.ctx !== null && present.has(m.at.slice(1)));
        let ops = null;
        let why = null;
        // The full COPY moves below everything up to the install: an instruction in between that
        // is not a RUN (WORKDIR, ENV, ARG, USER, …) would then apply to it, and the context could
        // land in another directory or under another name.
        const other = stage.slice(x + 1, y).find((ins) => ins.keyword !== 'RUN');
        if (other) why = `a ${other.keyword} instruction sits between them (${lines(other)}): the moved COPY would come after it`;
        else if (!sources.every((s) => s === '.' || s === './')) {
          why = `line ${X.lineStart} copies ${sources.join(' ')}, not only the context root: where each manifest is in the build context is not known`;
        } else if (X.flags?.parents !== undefined) why = `line ${X.lineStart} uses --parents, which places a copied file by its own path`;
        else if (destDir === null || runDir === null) {
          why = `the directory ${destDir === null ? `line ${X.lineStart} copies into` : `the install on ${lines(Y)} runs in`} is not known `
            + '(a relative path from a WORKDIR the base image sets, a variable, or a cd this file does not follow)';
        } else if (wanted[0].ctx === null) why = `the install reads ${wanted[0].at}, which is not under the COPY's destination ${destDir}`;
        else if (found.length > 0 && found[0] === wanted[0] && (!manifest.all || found.length === wanted.length)) {
          const flags = Object.entries(X.flags ?? {}).map(([k, v]) => (v === true ? `--${k}` : `--${k}=${v}`));
          const text = env.model.text.split('\n');
          const between = text.slice(X.lineEnd, Y.lineEnd);
          const base = dest.endsWith('/') ? dest : `${dest}/`;
          // One COPY per directory of the context: each manifest lands where the full COPY puts it.
          const byDir = new Map();
          for (const m of found) {
            const dir = m.ctx.includes('/') ? m.ctx.slice(0, m.ctx.lastIndexOf('/')) : '';
            if (!byDir.has(dir)) byDir.set(dir, []);
            byDir.get(dir).push(m.ctx);
          }
          const copies = [...byDir].map(([dir, fs]) => [X.keyword, ...flags, ...fs.map(quote), dir === '' ? base : `${base}${quote(dir)}/`].join(' '));
          ops = [{ op: 'lines', lineStart: X.lineStart, lineEnd: Y.lineEnd, text: [...copies, ...between, X.raw].join('\n') }];
        } else {
          const missing = wanted.filter((m) => !found.includes(m)).map((m) => (m.ctx ?? m.at));
          why = `line ${X.lineStart} brought in no ${manifest.all ? missing.join(', ') : missing[0]} from the build context, where the install on ${lines(Y)} reads it`;
        }
        out.push({
          rule: 'reorder-instructions',
          tier: 3,
          title: `Copy the dependency manifest before the rest of the source so the install on ${lines(Y)} stays cached`,
          instructions: [X.index, Y.index],
          layers: [],
          claims: [],
          predict: () => ({ kind: 'none', reason: 'changes build caching, not image size' }),
          cache: 'improves',
          cacheReason: null,
          breakage: 'Install scripts that read other files (postinstall hooks, local path dependencies, workspaces) fail before the full COPY. '
            + 'A directory the install writes (node_modules) that is also in the build context is copied over the installed one: exclude it in .dockerignore.',
          evidence: [`Line ${X.lineStart} copies the whole build context before the dependency install, so every source edit re-runs the install.`],
          ops,
          why,
        });
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- driver

const RULES = [mergeCreateDelete, cleanApt, cleanApk, cleanRpm, pipNoCache, cacheMount, unreachedCaches, copyChown, chownBeforeRun, dockerignoreGit,
  noInstallRecommends, removeDocs, removeArchive, stripBinaries, removeDevDeps, removePyDevDeps, removePycache, multiStageSplit, removeCompilers,
  baseSwapSlim, baseSwapJre, baseSwapDistroless, reorderInstructions];

/** The instruction indices a set of edit operations touches. */
function opInstructions(ops) {
  const out = [];
  for (const op of ops ?? []) {
    if (Number.isInteger(op.ins)) out.push(op.ins);
    if (op.op === 'merge') for (let i = op.from; i <= op.to; i++) out.push(i);
  }
  return out;
}

const bound = (p) => (p.kind === 'exact' ? p.bytes : p.kind === 'range' ? p.max : 0);
const rankBytes = (p) => (p.kind === 'exact' ? p.bytes : p.kind === 'range' ? p.min : -1);

/**
 * @param {import('./types.js').AnalysisContext} ctx
 * @param {{ ignore?: Iterable<string> }} [options]
 * @returns {{ recommendations: import('./types.js').Recommendation[], ops: Map<string, object[]>, edited: number[] }}
 *   `edited`: instructions whose text differs from the image history (changed after the build); no rewrite touches them
 */
export function runRules(ctx, options = {}) {
  const env = makeEnv(ctx);
  if (!env.usable) return { recommendations: [], ops: new Map(), edited: [] };
  const ignore = new Set(options.ignore ?? []);
  const findings = new Map();
  for (const w of ctx.waste) findings.set(`waste/${w.id}`, w);
  for (const j of ctx.junk) findings.set(`junk/${j.id}`, j);
  const find = (c) => findings.get(`${c.source}/${c.id}`);

  const imageBytes = sum(ctx.index.layers.map((l) => l.contentBytes));
  const drafts = [];
  for (const rule of RULES) {
    const found = rule(env).filter((d) => !ignore.has(d.rule));
    for (const d of found) d.prediction = d.predict(d.claims, find);
    const small = (d, bytes) => d.claims.length > 0 && bytes < SMALL_SHARE * imageBytes
      && bytes < (d.floor ?? (d.tier === 2 ? REVIEW_FLOOR : d.tier === 1 ? SAFE_FLOOR : 0));
    // Many small safe savings of one rule may be a large one together: the small ones are judged as one.
    const smallBytes = new Map();
    for (const d of found) if (d.tier === 1 && small(d, bound(d.prediction))) smallBytes.set(d.rule, (smallBytes.get(d.rule) ?? 0) + bound(d.prediction));
    for (const d of found) {
      if (d.claims.length > 0 && bound(d.prediction) === 0) continue; // saves nothing: noise
      if (small(d, bound(d.prediction)) && (d.tier !== 1 || small(d, smallBytes.get(d.rule)))) continue;
      // The first option whose rewrite verifies wins.
      let rewrites = null;
      let failure = d.why;
      const edited = [...new Set([...d.instructions, ...(d.options ?? [d.ops]).flatMap(opInstructions)])]
        .filter((i) => env.stale.has(i)).sort((a, b) => a - b);
      if (edited.length > 0) {
        const at = edited.map((i) => ctx.model.instructions[i].lineStart);
        failure = `${at.length === 1 ? `line ${at[0]} was` : `lines ${at.slice(0, 5).join(', ')}${at.length > 5 ? ', …' : ''} were`} edited after this image was built, `
          + 'so the measurement no longer describes the Dockerfile; rebuild the image and run again';
      }
      const touched = [...new Set((d.options ?? [d.ops]).flatMap(opInstructions))].filter((i) => env.foreign.has(i));
      if (edited.length === 0 && touched.length > 0) {
        failure = `line ${ctx.model.instructions[touched[0]].lineStart} runs under ${env.foreign.get(touched[0])}, set by the base image, not a POSIX shell`;
      }
      for (const ops of edited.length > 0 || touched.length > 0 ? [] : d.options ?? [d.ops]) {
        if (!ops || ops.length === 0) continue;
        const r = rewriteOf(ctx.model, ops);
        if (r.rewrites) {
          rewrites = r.rewrites;
          d.ops = ops;
          break;
        }
        failure = r.error;
      }
      d.rewrites = rewrites;
      if (rewrites === null) {
        d.ops = null;
        if (d.tier === 1) d.tier = 2;
        if (failure) d.evidence = [...d.evidence, `No automatic rewrite: ${failure}.`];
      }
      drafts.push(d);
    }
  }

  // Double counting: one owner per finding.
  const order = (d) => RULE_POS[d.rule];
  const claimants = new Map();
  for (const d of drafts) {
    d.ownBound = bound(d.prediction);
    for (const c of d.claims) {
      const key = `${c.source}/${c.id}`;
      if (!claimants.has(key)) claimants.set(key, []);
      claimants.get(key).push(d);
    }
  }
  for (const [key, ds] of claimants) {
    if (ds.length < 2) continue;
    const winner = [...ds].sort((a, b) => a.tier - b.tier || b.ownBound - a.ownBound || order(a) - order(b))[0];
    for (const d of ds) {
      if (d === winner) continue;
      d.claims = d.claims.filter((c) => `${c.source}/${c.id}` !== key);
      d.lostTo = winner;
      (d.winners ??= new Set()).add(winner);
    }
  }
  for (const d of drafts) {
    if (!d.lostTo) continue;
    d.prediction = d.claims.length > 0 ? d.predict(d.claims, find) : null;
    // Every byte it would remove is counted under rewrites that --fix applies at its level or a
    // safer one: its own rewrite would only add a second change for the same bytes, so it is not
    // offered. (A winner without a rewrite leaves it the only one that removes them.)
    d.spent = d.claims.length === 0 && d.ops !== null && [...d.winners].every((w) => w.ops !== null && w.tier <= d.tier);
  }

  drafts.sort((a, b) => a.tier - b.tier
    || rankBytes(b.prediction ?? { kind: 'none' }) - rankBytes(a.prediction ?? { kind: 'none' })
    || (b.prediction?.kind === 'range' ? b.prediction.max : 0) - (a.prediction?.kind === 'range' ? a.prediction.max : 0)
    || order(a) - order(b) || a.instructions[0] - b.instructions[0]);
  drafts.forEach((d, i) => {
    d.id = `R${i + 1}`;
  });

  const ops = new Map();
  const recommendations = drafts.map((d) => {
    if (d.ops && !d.spent) ops.set(d.id, d.ops);
    const rewrite = d.rewrites?.find((r) => r.file === 'Dockerfile') ?? d.rewrites?.[0] ?? null;
    return {
      id: d.id,
      rule: d.rule,
      tier: d.tier,
      level: LEVELS[d.tier],
      autoFix: d.tier === 1 && d.rewrites !== null && !d.spent,
      title: d.title,
      instructions: d.instructions,
      layers: d.layers,
      prediction: d.prediction ?? { kind: 'none', reason: `every byte here is counted under ${d.lostTo.id}` },
      claims: d.claims,
      countsTowardTotal: !d.lostTo || d.claims.length > 0,
      supersededBy: d.lostTo ? d.lostTo.id : null,
      cache: d.cache,
      cacheReason: d.cacheReason,
      breakage: d.breakage,
      rewrite,
      rewrites: d.rewrites ?? [],
      evidence: d.spent ? [...d.evidence, `--fix does not apply this rewrite: ${[...d.winners].map((w) => w.id).join(', ')} removes the same bytes.`] : d.evidence,
    };
  });
  return { recommendations, ops, edited: [...env.stale].sort((a, b) => a - b) };
}
