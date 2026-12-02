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
import { editableRun, rewriteOf } from './dockerfile-edit.js';
import { toolchainDpkgName } from './junk.js';
import { APT_PROGRAMS, analyzeSegment, hasOpt, installCommand, parseArgs, pipArgs, runSegments, tokenize } from './shell-words.js';

export const RULE_ORDER = ['merge-create-delete', 'clean-apt-same-run', 'clean-apk-cache', 'clean-rpm-cache', 'pip-no-cache-dir',
  'cache-mount', 'copy-chown', 'chown-before-run', 'dockerignore-git', 'no-install-recommends', 'remove-docs',
  'remove-archive', 'strip-binaries', 'remove-dev-deps', 'remove-pycache', 'multi-stage-split', 'remove-compilers',
  'base-swap-slim', 'base-swap-jre', 'base-swap-distroless', 'reorder-instructions'];
// Below these a recommendation is not worth the line it takes in a review: a safe one under
// SAFE_FLOOR bytes, one with a trade-off under REVIEW_FLOOR, unless it is still SMALL_SHARE of
// a small image. The bytes stay in the report's totals.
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
const lines = (ins) => (ins.lineStart === ins.lineEnd ? `line ${ins.lineStart}` : `lines ${ins.lineStart}–${ins.lineEnd}`);
// A path as one shell word. `*` is quoted like any other special character: a file may be named `*`.
const quote = (path) => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

// Commands that leave state behind for the rest of a RUN.
const STATEFUL = new Set(['cd', 'export', 'set', 'umask', 'pushd', 'popd', 'source', '.', 'alias', 'ulimit', 'trap',
  'exec', 'exit', 'shopt', 'unset', 'read', 'eval']);
const SHELLS = new Set(['sh', 'bash', 'dash', 'ash', 'zsh', 'busybox']);
const INTERPRETERS = /^(?:node|nodejs|deno|bun|python[\d.]*|pypy[\d.]*|java|ruby|php[\d.]*|perl|dotnet|mono|lua[\d.]*|Rscript|erl|elixir|tini|dumb-init|gosu|su-exec)$/;

// Longest first: the directory a cache lives in, as the path up to and including the marker.
const CACHE_MARKERS = ['go/pkg/mod/cache/download', '.local/share/pnpm/store', '.gradle/wrapper/dists', '.cache/go-build',
  '.cache/composer', '.cache/pypoetry', '.cargo/registry', '.composer/cache', '.gradle/caches', '.m2/repository',
  '.cache/ccache', '.cache/yarn', '.cache/pnpm', '.cache/pipx', '.yarn/cache', '.pnpm-store', '.cache/pip', '.cache/uv',
  '.cargo/git', '.ccache', '.npm'];
const CACHE_TOOLS = {
  'npm-cache': ['npm', 'npx', 'node', 'corepack', 'yarn', 'pnpm'],
  'build-cache': ['go', 'cargo', 'rustup', 'mvn', 'gradle', 'gradlew', 'composer', 'ccache', 'gcc', 'cc', 'g++', 'clang', 'make'],
};
// The tools that read a category's cache when the image's start command runs them. (node itself
// never reads ~/.npm; npx, npm, yarn and pnpm do: `npx pkg` runs what is in it, offline.)
const CACHE_RUNTIME_TOOLS = {
  'npm-cache': ['npm', 'npx', 'yarn', 'pnpm', 'pnpx', 'corepack'],
  'build-cache': ['go', 'cargo', 'mvn', 'gradle', 'gradlew', 'composer'],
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
  [['.m2/repository'], ['mvn', 'mvnw', 'gradle', 'gradlew', 'sbt', 'lein', 'ant']],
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
const MVN_IDLE = (an) => {
  // Goals and phases are the words that are not options (an option's value counts too: reading wins).
  const goals = an.args.map((w) => w.text).filter((t) => !t.startsWith('-'));
  return goals.length > 0 && goals.every((g) => g === 'clean' || g.startsWith('help:'));
};
const GRADLE_IDLE = new Set(['--version', '-v', '--help', '-h', '-?']);
// Per tool, the commands that resolve or fetch packages, and so read the tool's cache. A tool not
// listed here reads it whatever it runs (npx and pnpx fetch what they run, sbt, lein and ant resolve
// on every start). `npm run build`, `npm test`, `yarn build` and `pnpm exec` run scripts and read nothing.
//   go: every command that loads packages reads the module graph from go/pkg/mod/cache/download (the
//   .mod files), vet, list and fmt as much as build; only version, env, help and telemetry do not.
//   cargo: every command reads Cargo.lock's dependencies (metadata, fmt and tree too) but new, init,
//   help, version, login and logout. mvn: every phase but clean and help:*. gradle: every task, and a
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
  mvn: (an) => !MVN_IDLE(an) && an.args.some((w) => !w.text.startsWith('-')),
  mvnw: (an) => !MVN_IDLE(an) && an.args.some((w) => !w.text.startsWith('-')),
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
  const junkIn = (layer, categories) => ctx.junk.filter((j) => j.layers[0] === layer && categories.includes(j.category));
  const paths = (finding) => finding.files.map((f) => index.files[f].path);
  const ctxJunkPartial = (layer) => ctx.junk.filter((j) => j.layers[0] === layer && j.category === 'debug-symbols' && j.partial);
  return { ...ctx, usable, stale, foreign, targetByLayer, layerOf, finalStage, lineage, pos, segments, commands, programs, hasProgram, junkIn, paths, ctxJunkPartial };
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
 * The later RUNs of the lineage that still read the package index `ins` left behind.
 * `reads(run)` says what a RUN does with the index: 'needs' it (installs without refreshing it
 * first), 'refreshes' it (and so needs nothing from before, nor do the RUNs after it), or null.
 */
function indexReaders(env, ins, reads) {
  const out = [];
  const at = env.pos.get(ins.index);
  if (at === undefined) return out;
  for (let i = at + 1; i < env.lineage.length; i++) {
    const other = env.lineage[i];
    if (other.keyword !== 'RUN') continue;
    const what = reads(other);
    if (what === 'needs') out.push(other);
    else if (what === 'refreshes') break;
  }
  return out;
}

/**
 * How a package index left in the layer of `ins` is taken out: by a cleanup at the end of that
 * RUN, or, when later RUNs install from the same index, by running them all as one RUN with
 * the cleanup at its end.
 * @returns {{ ops: object[]|null, why: string|null, last: object, extra: object[] }}
 *   `extra`: waste the merge removes besides (files one of the merged steps wrote and another replaced or deleted)
 */
function indexCleanup(env, ins, readers, commands, what, outside = null) {
  const cleanup = (at) => commands.map((command) => ({ op: 'append', ins: at.index, command }));
  const last = readers.length === 0 ? ins : readers[readers.length - 1];
  // A step of another stage reads it too, and no merge reaches it (outsideReader).
  if (outside !== null) return { ops: null, why: `${outside}, so ${what} cannot be removed in this RUN`, last, extra: [] };
  if (readers.length === 0) return { ops: cleanup(ins), why: null, last: ins, extra: [] };
  const merged = mergeOps(env, ins, last);
  if (!merged.ops) {
    return { ops: null, why: `the RUN on ${lines(readers[0])} reads ${what} this RUN downloads, and the two cannot be merged: ${merged.why}`, last, extra: [] };
  }
  const from = env.pos.get(ins.index);
  const to = env.pos.get(last.index);
  const inside = (i) => i !== null && env.pos.has(i) && env.pos.get(i) >= from && env.pos.get(i) <= to;
  const extra = env.waste.filter((w) => w.scope === 'user' && w.bytes > 0 && w.storedInstruction !== w.hidingInstruction
    && inside(w.storedInstruction) && inside(w.hidingInstruction));
  return { ops: [...merged.ops, ...cleanup(last)], why: null, last, extra };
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

/**
 * A step outside the final image's own lineage that still reads what `ins` leaves in `dirs`, or null.
 * The RUNs of the other stages built FROM the stage of `ins` (directly or through another) start from
 * the filesystem it leaves; `reads(run)` says what such a RUN does with it, as for indexReaders. A
 * COPY --from or RUN --mount from= of one of those stages (or of the stage of `ins`) takes it out
 * whole. None of them can be merged with `ins`: a cleanup in `ins` changes what they see.
 * Every stage counts, whether or not the final image needs it: `docker build --target` builds it.
 * @returns {string|null} why, for the evidence
 */
function outsideReader(env, ins, dirs, reads) {
  const { model } = env;
  if (model === null) return null;
  const own = new Set(env.lineage.map((i) => i.stage));
  const descendants = new Set();
  for (const stage of model.stages) {
    const chain = lineageInstructions(model, stage);
    const at = chain.findIndex((i) => i.index === ins.index);
    if (at < 0) continue;
    descendants.add(stage.index);
    if (own.has(stage.index)) continue;
    for (const other of chain.slice(at + 1)) {
      if (other.keyword !== 'RUN') continue;
      const what = reads(other);
      if (what === 'refreshes') break;
      // A RUN of the final lineage is read as a lineage step (indexReaders); here only the other stages'.
      if (what === 'needs' && !own.has(other.stage)) {
        return `the RUN on ${lines(other)}, in the stage ${stage.name ?? stage.index} built from this one, reads it`;
      }
    }
  }
  for (const other of model.instructions) {
    for (const { from, source } of stageTakes(other)) {
      const stage = stageNamed(model, from);
      if (stage !== null && descendants.has(stage.index) && takesFrom(source, dirs)) {
        return `the ${other.keyword} on ${lines(other)} takes ${source} from the stage ${stage.name ?? stage.index}, which holds it`;
      }
    }
  }
  return null;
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
const APT_INDEX_PATHS = pathWords(['var/lib/apt/lists', 'var/cache/apt']);
//   apk: every applet reads /var/cache/apk (add, info, search, policy, list, fetch, dot, version, …)
//   except these, which read only the installed database or the files given.
const APK_INDEX_FREE = new Set(['del', 'audit', 'verify', 'manifest']);
const APK_WORDS = programWords(['apk']);
const APK_INDEX_PATHS = pathWords(['var/cache/apk']);
//   rpm: dnf, yum, microdnf, zypper and the dnf/yum utilities read the metadata cache; rpm itself
//   reads only its database and the files given.
const RPM_INDEX_PROGRAMS = ['dnf', 'dnf5', 'dnf-3', 'yum', 'microdnf', 'zypper', 'tdnf', 'repoquery', 'yumdownloader', 'yum-builddep',
  'yum-config-manager', 'dnf-builddep', 'debuginfo-install', 'package-cleanup'];
const RPM_INDEX_WORDS = programWords(RPM_INDEX_PROGRAMS);
const RPM_INDEX_PATHS = pathWords(['var/cache/dnf', 'var/cache/yum', 'var/cache/libdnf5', 'var/cache/zypp', 'var/cache/PackageKit']);

/**
 * What a RUN does with a package index, command by command, as indexReaders takes it:
 * `own(an)` decides a command of the manager itself ('refreshes', 'needs', 'none' to read on,
 * or undefined when it is not one); any other command that may run the manager (`words`) or
 * names the index (`paths`, other than to remove it) needs it; so does a heredoc body naming either.
 */
function indexUse(env, run, own, words, paths) {
  for (const an of env.commands(run)) {
    const decided = own(an);
    if (decided === 'refreshes' || decided === 'needs') return decided;
    if (decided === 'none') continue;
    const text = commandText(an);
    // A program named by a variable may be the manager.
    if (an.programName === null && an.program !== null && /\$/.test(an.program.text)) return 'needs';
    if (words.test(text)) return 'needs';
    if (an.programName !== 'rm' && paths.test(text)) return 'needs';
  }
  const body = heredocText(run);
  return body !== '' && (words.test(body) || paths.test(body)) ? 'needs' : null;
}

const aptIndexUse = (env, run) => indexUse(env, run, (an) => {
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
}, APT_INDEX_WORDS, APT_INDEX_PATHS);

const apkIndexUse = (env, run) => indexUse(env, run, (an) => {
  if (an.programName !== 'apk') return undefined;
  const parsed = parseArgs(an.args);
  const sub = parsed.operands[0]?.word.text;
  if (sub === 'update') return 'refreshes';
  if (sub !== undefined && APK_INDEX_FREE.has(sub)) return 'none';
  // --no-cache reads no index from the cache and writes none: the RUNs after it still read the old one.
  if (hasOpt(parsed, 'no-cache')) return 'none';
  return hasOpt(parsed, 'update-cache', 'U') ? 'refreshes' : 'needs';
}, APK_WORDS, APK_INDEX_PATHS);

const rpmIndexUse = (env, run) => indexUse(env, run, (an) => (an.programName !== null && RPM_INDEX_PROGRAMS.includes(an.programName) ? 'needs' : undefined),
  RPM_INDEX_WORDS, RPM_INDEX_PATHS);

// The logs a package manager writes into the RUN that runs it, by manager. A layer's `logs` finding is
// taken out only when every file in it is one of these: its bytes are one number, claimed whole.
const PACKAGE_LOGS = {
  apt: /^var\/log\/(?:apt\/[^/]+|dpkg\.log|alternatives\.log)$/,
  apk: /^var\/log\/apk\.log$/,
  rpm: /^var\/log\/(?:dnf[\w.-]*\.log|yum\.log)$/,
};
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

/**
 * A later step that may read the cache directories `roots` a RUN leaves (paths relative to /), or
 * null: a later RUN of the lineage, or of another stage built from this one, that runs a tool of
 * the cache (CACHE_READERS; by category for a root of no known marker) or names the directory
 * other than to remove it, or a COPY --from / RUN --mount from= that takes it out of the stage.
 * @returns {string|null} what reads it, for the breakage note
 */
function laterCacheReader(env, ins, roots, categories) {
  const tools = new Set();
  const needles = new Set();
  for (const root of roots) {
    const marker = CACHE_MARKERS.find((m) => `/${root}`.endsWith(`/${m}`)) ?? null;
    if (marker === null) {
      needles.add(root);
      for (const c of categories) for (const t of CATEGORY_READERS[c] ?? []) tools.add(t);
      continue;
    }
    const segs = marker.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/');
      if (!GENERIC_CACHE_WORDS.has(prefix)) needles.add(prefix);
    }
    for (const [markers, names] of CACHE_READERS) if (markers.includes(marker)) for (const t of names) tools.add(t);
  }
  const words = programWords([...tools]);
  const paths = pathWords([...needles]);
  const segmentReads = (an, depth) => {
    // A program named by a variable may be the tool.
    if (an.programName === null) return an.program !== null && /[$`]/.test(an.program.text);
    const text = commandText(an);
    if (an.programName !== 'rm' && paths.test(text)) return true;
    if (tools.has(an.programName)) return (CACHE_FETCHES[an.programName] ?? (() => true))(an);
    // `sh -c '…'`: the commands of the string, each as its own.
    const c = SHELLS.has(an.programName) ? an.args.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.text)) : -1;
    if (c >= 0 && an.args[c + 1] && depth < 4) {
      try {
        return tokenize(an.args[c + 1].text).some((seg) => segmentReads(analyzeSegment(seg), depth + 1));
      } catch {
        return true;
      }
    }
    // The tool as a word of another command (xargs, find -exec, a wrapper this file does not
    // know): its sub-command is not known, so it reads.
    return words.test(text);
  };
  const reads = (run) => {
    // A heredoc that is the RUN's script is already among its commands; one fed to another
    // program (`python3 <<EOF`) is only text.
    const script = /^\s*<<-?\s*["']?[\w-]+["']?\s*$/.test(run.args ?? '');
    const body = script ? '' : heredocText(run);
    const hit = env.commands(run).some((an) => segmentReads(an, 0)) || (body !== '' && (words.test(body) || paths.test(body)));
    return hit ? 'needs' : null;
  };
  const at = env.pos.get(ins.index);
  if (at !== undefined) {
    const run = env.lineage.slice(at + 1).find((other) => other.keyword === 'RUN' && reads(other) === 'needs');
    if (run) return `the RUN on ${lines(run)} resolves packages with the tool or names the directory, and reads what is in it`;
  }
  return outsideReader(env, ins, roots, reads);
}

const noState = (env, ins) => env.commands(ins).every((an) => an.programName !== null && !STATEFUL.has(an.programName)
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
    const readers = !index ? [] : indexReaders(env, ins, (other) => aptIndexUse(env, other));
    const logs = packageLogs(env, layer, 'apt', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = [];
    if (cacheBytes > 0) commands.push('apt-get clean');
    if (listBytes > 0) commands.push('rm -rf /var/lib/apt/lists/*');
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, readers, commands, 'the package lists',
      index ? outsideReader(env, ins, ['var/lib/apt/lists', 'var/cache/apt'], (other) => aptIndexUse(env, other)) : null);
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
      instructions: fix.ops !== null && readers.length > 0 ? span.map((i) => i.index) : [ins.index],
      layers: [layer],
      claims: [...found.map((j) => claim('junk', j)), ...(logs ? [logs.claim] : []), ...fix.extra.map((w) => claim('waste', w))],
      predict: exact,
      cache: fix.ops !== null && readers.length > 0 ? 'may-slow' : 'none',
      cacheReason: fix.ops !== null && readers.length > 0 ? `lines ${ins.lineStart}–${fix.last.lineEnd} rebuild together whenever any of them changes` : null,
      breakage: index ? null : LOGS_ONLY_NOTE,
      evidence: [
        ...(listBytes > 0 ? [`${fmt(listBytes)} of package lists under /var/lib/apt/lists are stored in this layer.`] : []),
        ...(cacheBytes > 0 ? [`${fmt(cacheBytes)} of downloaded packages under /var/cache/apt are stored in this layer.`] : []),
        ...(!index ? [] : [readers.length === 0
          ? 'Nothing later in this Dockerfile reads the lists; a later install must run apt-get update first.'
          : `The RUN on ${lines(readers[0])} reads these lists, so they can only be removed once it has run: in the same RUN. `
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
    const readers = !index ? [] : indexReaders(env, ins, (other) => apkIndexUse(env, other));
    const logs = packageLogs(env, layer, 'apk', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = index ? [`rm -rf ${dirs.map((d) => `${d}/*`).join(' ')}`] : [];
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, readers, commands, 'the index',
      index ? outsideReader(env, ins, ['var/cache/apk'], (other) => apkIndexUse(env, other)) : null);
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
      instructions: merged ? env.lineage.slice(env.pos.get(ins.index), env.pos.get(fix.last.index) + 1).map((i) => i.index) : [ins.index],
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
            ? 'apk add --no-cache avoids writing the index at all; apk update writes it.'
            : `The RUN on ${lines(readers[0])} reads this index, so it can only be removed once that has run: in the same RUN.`]),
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
    const direct = !unseen && pips.length > 0 && pips.length === pipCmds.length && pips.every((ic) => !hasOpt(ic.parsed, 'no-cache-dir', 'e', 'editable')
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
    if (roots !== null) options.push([{ op: 'append', ins: ins.index, command: `rm -rf ${roots.map((r) => quote(`/${r}`)).join(' ')}` }]);
    out.push({
      rule: 'pip-no-cache-dir',
      tier: 1,
      title: `Keep pip's download cache out of the layer (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: null,
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)))} of downloaded and built wheels${roots ? ` under ${roots.map((r) => `/${r}`).join(', ')}` : ''} are stored in this layer.`,
        'The cache is only read by a later pip install, which downloads again without it.',
      ],
      options,
      why: 'the cache directory could not be derived from the files',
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
    const roots = cacheRoots(files.map((f) => env.index.files[f].path));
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
    let ops = null;
    if (roots !== null) {
      ops = mountable
        ? roots.map((r) => ({ op: 'mount', ins: ins.index, value: `type=cache,target=/${r}` }))
        : [{ op: 'append', ins: ins.index, command: `rm -rf ${roots.map((r) => quote(`/${r}`)).join(' ')}` }];
    }
    const used = runtimeUses(env, [...new Set(found.flatMap((j) => CACHE_RUNTIME_TOOLS[j.category] ?? []))]);
    // A later step that runs the tool, or names the directory, may read what this RUN left in it:
    // removed (or kept in a mount, which the later step does not see) it fails or does other work.
    const later = roots === null ? null : laterCacheReader(env, ins, roots, found.map((j) => j.category));
    const outputs = roots === null || mountable ? [] : roots.filter((r) => OUTPUT_CACHES.some((m) => `/${r}`.endsWith(`/${m}`)));
    const breakage = [
      ...(used ? [`The image starts with \`${used}\`, which reads this cache at run time: without it the first start downloads or compiles again.`] : []),
      ...(later ? [`${later[0].toUpperCase()}${later.slice(1)}: without what this RUN left there it downloads or builds again, or fails (offline, or for what only this build produced).`] : []),
      ...(outputs.length > 0 ? [`${outputs.map((r) => `/${r}`).join(', ')} also hold${outputs.length === 1 ? 's' : ''} what the build itself put there (\`mvn install\` artifacts, Gradle's transformed jars and build cache), which no download brings back.`] : []),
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
      for (const j of env.junk) {
        if (found.includes(j) || !j.layers.includes(layer)) continue;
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
      predict: (claims) => ({ kind: 'exact', bytes: sum(claims.map((c) => c.bytes)) + beside }),
      cache: mountable ? 'improves' : 'none',
      cacheReason: null,
      breakage: breakage.length > 0 ? breakage.join(' ') : null,
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)) + beside)} of cache files${roots ? ` under ${roots.map((r) => `/${r}`).join(', ')}` : ''} are stored in this layer.`,
        ...also.map((j) => `${fmt(j.bytes)} of ${j.category} in the same directories goes with them.`),
        ...hidden.map((w) => `${fmt(w.bytes)} more is deleted by line ${env.model.instructions[w.hidingInstruction]?.lineStart ?? '?'} but still shipped in this layer.`),
        ...(mountable ? ['A cache mount persists between builds on the same builder and is never part of the image.',
          'RUN --mount is a BuildKit feature (docker build since 23.0, buildx); this image was built with BuildKit. A build with another tool (kaniko, an old buildah) may reject it.'] : []),
        ...(relinked > 0 ? [`The installed files are hard-linked to the cache and to each other: in a cache mount (another filesystem) they would be copied one by one, ${fmt(relinked)} more. Removed in the same RUN, they stay linked.`] : []),
      ],
      ops,
      why: split !== null ? `the cache directories also hold part of another finding (${split.category}, for example /${env.index.files[split.files[0]].path}), which the rest of it keeps`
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
  if (words.length < 2 || words.some((w) => /[$`*?[\]{}~\s'"\\]/.test(w))) return null;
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
      const L = env.index.layers[hLayer];
      let foreign = null;
      for (let i = L.fileStart; i < L.fileEnd && foreign === null; i++) {
        const e = env.index.files[i];
        if (targets.some((t) => t === e.path || t.startsWith(`${e.path}/`))) continue;
        if (!copyLayers.has(previous.get(e.path))) foreign = e.path;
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
      if (result !== null) {
        for (const layer of copyLayers) {
          const C = env.index.layers[layer];
          for (let i = C.fileStart; i < C.fileEnd && missed === null; i++) {
            const e = env.index.files[i];
            if (e.type === 'whiteout' || e.type === 'opaque' || restored.has(e.path)) continue;
            if (flag === 'chmod' && e.type !== 'file' && e.type !== 'dir') continue; // a link has no mode of its own
            if (given(e) !== result) missed = e.path;
          }
        }
      }
      // COPY --chown looks a name up in the stage's /etc/passwd and /etc/group as they are at the
      // COPY; the chown read them as they are at its own RUN. The same owner only when no step
      // from the COPY up to the chown changes them (a `useradd` in between defines the name later).
      const lookup = flag === 'chown' ? accountsChanged(env, [...copyLayers], hLayer, chown.owner) : null;
      if (stored.some((s) => s.flags?.[flag] !== undefined || s.heredocs.length > 0)) why = `the COPY already sets ${flag === 'chown' ? 'an owner' : 'a mode'}`;
      else if (flag === 'chown' && !/^[^:]+:[^:]+$/.test(chown.owner)) {
        why = 'the chown names no group: it leaves each file\'s group as it is, and COPY --chown without one sets the group as well';
      } else if (lookup !== null) {
        why = `the owner ${chown.owner} is a name, and ${lookup} changes /etc/passwd or /etc/group after the COPY: at the COPY the name `
          + 'may not exist yet or may stand for another user';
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
      else if (target && target.keyword === 'RUN' && env.commands(target).some((an) => an.programName === 'git' && an.args.some((w) => w.text === 'clone'))) origin = target;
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
          + 'only packages nothing depends on at all, the upper bound every package apt could have left out',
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
  [/((?:^|[\s;&|(])yarn(?:[ \t]+install)?)(?=[ \t\\]*(?:$|&&|;|\|\||--))/g, '$1 --production'],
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
      && env.commands(other).some((an) => (['npm', 'yarn', 'pnpm'].includes(an.programName) && an.args.some((w) => w.text === 'build'))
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
      .find((ins) => env.commands(ins).some((an) => named(an.programName ?? '')
        || an.args.some((w, k) => k > 0 && ['-m', 'run', 'x', 'exec'].includes(an.args[k - 1].text) && named(w.text))));
    const words = (ins) => (ins.argv ?? ins.args.split(/[\s"',[\]]+/)).filter((w) => w !== '');
    const started = env.lineage.filter((ins) => ins.keyword === 'CMD' || ins.keyword === 'ENTRYPOINT')
      .find((ins) => words(ins).some((w) => named(w.split('/').pop())));
    const user = later ?? started ?? null;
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
        ? `Line ${user.lineStart} runs a tool only the dev group installs: keep the group where that step runs, or install the tool there on its own.`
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
    out.push({
      rule: 'remove-pycache',
      tier: 2,
      title: `Remove the compiled Python bytecode this RUN writes (${lines(ins)})`,
      instructions: [ins.index],
      layers: [layer],
      claims: found.map((j) => claim('junk', j)),
      predict: exact,
      cache: 'none',
      cacheReason: null,
      breakage: 'Python recompiles each module it imports at every container start (slower start, more CPU), and again on every start when the directory is not writable by the run-time user.',
      evidence: [
        `${fmt(sum(found.map((j) => j.bytes)))} of .pyc files under ${where} are stored in this layer.`,
        'PYTHONDONTWRITEBYTECODE=1 during the install avoids writing them in the first place.',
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
    const readers = !index ? [] : indexReaders(env, ins, (other) => rpmIndexUse(env, other));
    const logs = packageLogs(env, layer, 'rpm', readers.length > 0 ? readers[readers.length - 1] : ins);
    if (!index && logs === null) continue;
    const commands = index ? [`rm -rf ${dirs.map((d) => `${d}/*`).join(' ')}`] : [];
    if (logs !== null) commands.push(logs.command);
    const fix = indexCleanup(env, ins, readers, commands, 'the metadata',
      index ? outsideReader(env, ins, dirs.map((d) => d.slice(1)), (other) => rpmIndexUse(env, other)) : null);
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
      instructions: merged ? env.lineage.slice(env.pos.get(ins.index), env.pos.get(fix.last.index) + 1).map((i) => i.index) : [ins.index],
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
            ? `${program ?? 'The package manager'} downloads the metadata again when it next needs it.`
            : `The RUN on ${lines(readers[0])} reads the metadata: removed before it, ${program ?? 'the package manager'} would download it a second time into its own layer, and could answer differently.`]),
        ...(logs ? logs.evidence : []),
      ],
      ops: fix.ops,
      why: fix.why,
    });
  }
  return out;
}

const UNPACKERS = new Set(['tar', 'bsdtar', 'unzip', 'gunzip', 'dpkg', 'rpm', 'apk', 'pip', 'pip3', 'gem', 'unxz', '7z']);

/** An archive that a RUN unpacks or installs from, and leaves beside the result. */
function removeArchive(env) {
  const out = [];
  for (const [layer, ins] of runTargets(env)) {
    const found = env.junkIn(layer, ['source-archives']);
    if (found.length === 0) continue;
    const words = new Set(env.commands(ins).filter((an) => UNPACKERS.has(an.programName)).flatMap((an) => an.args.map((w) => w.text)));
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
          breakage: 'Install scripts that read other files (postinstall hooks, local path dependencies, workspaces) fail before the full COPY.',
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

const RULES = [mergeCreateDelete, cleanApt, cleanApk, cleanRpm, pipNoCache, cacheMount, copyChown, chownBeforeRun, dockerignoreGit,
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
    for (const d of rule(env)) {
      if (ignore.has(d.rule)) continue;
      d.prediction = d.predict(d.claims, find);
      if (d.claims.length > 0 && bound(d.prediction) === 0) continue; // saves nothing: noise
      const floor = d.floor ?? (d.tier === 2 ? REVIEW_FLOOR : d.tier === 1 ? SAFE_FLOOR : 0);
      if (d.claims.length > 0 && bound(d.prediction) < floor && bound(d.prediction) < SMALL_SHARE * imageBytes) continue;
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
