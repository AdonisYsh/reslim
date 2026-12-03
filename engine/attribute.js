// attribute.js — every stored byte of every layer gets an owner, with an honest
// confidence. Pure and synchronous.
//
// Per layer, passes in this order; an entry claimed by one pass is not a
// candidate for a later one:
//   1. package database (`Package.allFiles`)             certain
//   2. maintainer-script outputs, every layer     probable, owner the package
//   3. COPY/ADD layers: every remaining byte (copy-dest)  probable
//   4. RUN write targets named in the command text probable; weak after a tiebreak
//   5. RUN program side-effect directories        probable
//   6. the rest: unattributedBytes + unattributedTop
// Passes 3–5 need a Dockerfile line: an aligned or partial alignment whose pair
// for the layer is normalized or positional. `created_by` is never read.
//
// Command labels on package groups: the apt history log first
// (`apt-history`), then order and the Depends graph (`order`), only for a RUN
// whose splitter produced commands. Heuristic groups carry the command whose
// text matched (`path-match`); a RUN whose `commands` is null has no labels.
//
// File timestamps are read in one place only: two different commands claimed
// one entry in pass 4.

import { historyBuildArgs } from './command-text.js';
import { lineageInstructions } from './align.js';
import { changeMatches, presentBefore } from './packages.js';
import { pathMatcher } from './path-glob.js';
import {
  APT_PROGRAMS, aptEventNorm, aptEventSubcommand, aptNorm, aptSubcommand, expandWord, hasOpt, installCommand,
  lastOpt, parseArgs, pipArgs, runSegments, tokenize,
} from './shell-words.js';

const RULE_ORDER = ['copy-dest', 'tar-extract', 'unpack', 'output-flag', 'cp-mv-target', 'redirect', 'make-install',
  'chown-target', 'mkdir-target', 'program-cache', 'postinst-generated'];
const RULE_POS = Object.fromEntries(RULE_ORDER.map((r, i) => [r, i]));
const CONFIDENCE_RANK = { certain: 0, probable: 1, weak: 2 };

// Program side-effect directories, table order.
const PROGRAM_CACHE_ROWS = [
  [['apt-get', 'apt', 'aptitude', 'apt-cache', 'dpkg', 'dpkg-reconfigure'],
    ['var/lib/apt/**', 'var/cache/apt/**', 'var/lib/dpkg/**', 'var/cache/debconf/**', 'var/log/apt/**', 'var/log/dpkg.log',
      'var/log/alternatives.log', 'etc/ld.so.cache', 'var/cache/ldconfig/**', 'etc/alternatives/**', 'var/lib/systemd/**',
      'var/lib/ucf/**', 'var/cache/man/**']],
  [['apk'], ['lib/apk/db/**', 'etc/apk/world', 'var/cache/apk/**', 'etc/apk/cache/**', 'var/log/apk.log', 'var/cache/misc/**']],
  [['pip', 'pip3', 'python', 'python3', 'uv', 'pipx', 'poetry'],
    ['**/.cache/pip/**', '**/.cache/uv/**', '**/.cache/pypoetry/**', 'tmp/pip-*/**', '**/.cache/pipx/**', '**/__pycache__/**']],
  [['npm', 'npx', 'node', 'corepack', 'yarn', 'pnpm'],
    ['**/.npm/**', '**/.cache/yarn/**', '**/.yarn/**', '**/.cache/node/**', '**/.pnpm-store/**', '**/.local/share/pnpm/**',
      'tmp/node-compile-cache/**', 'tmp/npm-*/**', 'tmp/yarn-*/**']],
  [['go', 'gofmt'], ['**/.cache/go-build/**', '**/go/pkg/mod/**', '**/.config/go/**', 'tmp/go-build*/**']],
  [['cargo', 'rustup'], ['**/.cargo/registry/**', '**/.cargo/git/**', '**/.rustup/**']],
  [['mvn', 'gradle', 'gradlew'], ['**/.m2/**', '**/.gradle/**']],
  [['composer'], ['**/.composer/**', '**/.cache/composer/**']],
  [['gem', 'bundle', 'bundler'], ['**/.gem/**', '**/.bundle/cache/**', 'usr/local/bundle/cache/**']],
  [['ccache', 'gcc', 'cc', 'g++', 'clang', 'make'], ['**/.ccache/**', '**/.cache/ccache/**']],
];
const PROGRAM_CACHE = new Map();
for (const [programs, patterns] of PROGRAM_CACHE_ROWS) {
  const match = pathMatcher(patterns);
  for (const p of programs) if (!PROGRAM_CACHE.has(p)) PROGRAM_CACHE.set(p, { match, order: PROGRAM_CACHE.size });
}

// Maintainer-script outputs, table order (the sibling rule follows).
const POSTINST_ROWS = [
  { names: ['ca-certificates'], managers: ['dpkg', 'apk'], match: pathMatcher(['etc/ssl/certs/**']) },
  { names: ['libc-bin', 'musl'], managers: ['dpkg', 'apk'], match: pathMatcher(['etc/ld.so.cache', 'etc/ld-musl-*.path']) },
  { names: ['locales', 'locales-all'], managers: ['dpkg'], match: pathMatcher(['usr/lib/locale/**']) },
  { names: ['man-db'], managers: ['dpkg'], match: pathMatcher(['var/cache/man/**']) },
  { names: ['install-info'], managers: ['dpkg'], match: pathMatcher(['usr/share/info/dir']) },
  { names: ['fontconfig', 'fontconfig-config'], managers: ['dpkg'], match: pathMatcher(['var/cache/fontconfig/**', 'etc/fonts/conf.d/**']) },
  { names: ['mime-support', 'media-types', 'shared-mime-info'], managers: ['dpkg'],
    match: pathMatcher(['usr/share/mime/**', 'usr/share/applications/mimeinfo.cache']) },
  { names: ['tzdata'], managers: ['dpkg', 'apk'], match: pathMatcher(['etc/localtime']) },
];
const PYCACHE_SIBLING = /^(?:(.*)\/)?__pycache__\/([^/.]+)\.[^/]+\.pyc$/;
const PY_COMPILED = /^(.*)\.py[co]$/;

// Option tables.
const TAR_SPEC = {
  short: 'fCbHKLNTVXgI',
  long: ['file', 'directory', 'exclude', 'exclude-from', 'files-from', 'transform', 'xform', 'use-compress-program',
    'owner', 'group', 'mode', 'format', 'label', 'newer', 'newer-mtime', 'strip-components', 'blocking-factor',
    'index-file', 'info-script', 'new-volume-script', 'record-size', 'occurrence', 'suffix', 'to-command', 'volno-file',
    'rsh-command', 'exclude-tag', 'exclude-tag-all', 'exclude-tag-under'],
};
const TAR_OLD_VALUED = 'fCbHKLNTVXgI';
const TAR_EXTENSIONS = ['.tar.gz', '.tar.xz', '.tar.bz2', '.tar.zst', '.tgz', '.txz', '.tbz2', '.tar'];
const WGET_SPEC = {
  short: 'aBeiIlDoOPQRtTUwXYA',
  long: ['output-document', 'directory-prefix', 'output-file', 'append-output', 'execute', 'input-file', 'tries',
    'timeout', 'user-agent', 'header', 'post-data', 'user', 'password', 'wait', 'level', 'accept', 'reject', 'domains',
    'exclude-directories', 'include-directories', 'quota', 'base', 'ca-certificate', 'certificate', 'private-key'],
};
const CURL_SPEC = {
  short: 'AbcCdDeEFHKmoPQrTuUwxXyYz',
  long: ['output', 'output-dir', 'header', 'data', 'data-binary', 'data-raw', 'data-urlencode', 'user', 'user-agent',
    'request', 'proxy', 'cacert', 'capath', 'cert', 'key', 'max-time', 'connect-timeout', 'retry', 'retry-delay',
    'retry-max-time', 'form', 'referer', 'cookie', 'cookie-jar', 'write-out', 'upload-file', 'range', 'config', 'url',
    'dump-header', 'trace', 'trace-ascii', 'stderr', 'interface', 'resolve', 'connect-to', 'limit-rate',
    'max-filesize', 'speed-limit', 'speed-time', 'time-cond', 'variable'],
};
const GO_VALUED = ['o', 'ldflags', 'gcflags', 'asmflags', 'gccgoflags', 'tags', 'mod', 'modfile', 'p', 'pkgdir',
  'toolexec', 'installsuffix', 'buildmode', 'compiler', 'overlay', 'pgo', 'C', 'covermode', 'coverpkg', 'exec'];
const PIP_SPEC = { short: 'rceiftdC', long: ['requirement', 'constraint', 'editable', 'index-url', 'extra-index-url', 'find-links', 'dest'] };
const GIT_GLOBAL_VALUED = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path'];
const GIT_CLONE_SPEC = {
  short: 'bocju',
  long: ['branch', 'depth', 'origin', 'config', 'jobs', 'reference', 'separate-git-dir', 'template', 'upload-pack',
    'shallow-since', 'shallow-exclude', 'filter', 'server-option', 'bundle-uri', 'ref-format'],
};
const COPY_SPECS = {
  cp: { short: 'tS', long: ['target-directory', 'suffix'] },
  mv: { short: 'tS', long: ['target-directory', 'suffix'] },
  ln: { short: 'tS', long: ['target-directory', 'suffix'] },
  install: { short: 'mogtS', long: ['mode', 'owner', 'group', 'target-directory', 'suffix', 'strip-program'] },
  rsync: {
    short: 'e',
    long: ['rsh', 'exclude', 'include', 'filter', 'exclude-from', 'include-from', 'files-from', 'chown', 'chmod',
      'partial-dir', 'temp-dir', 'log-file', 'password-file', 'rsync-path', 'compare-dest', 'copy-dest', 'link-dest',
      'backup-dir', 'suffix', 'timeout', 'contimeout', 'port', 'sockopts', 'out-format', 'info', 'debug'],
  },
};
const DECOMPRESSORS = new Set(['gunzip', 'bunzip2', 'unxz', 'unzstd']);
const COMPRESSORS = new Set(['gzip', 'xz', 'zstd']);
const COMPRESSED_EXT = [['.tgz', '.tar'], ['.tbz2', '.tar'], ['.txz', '.tar'], ['.gz', ''], ['.bz2', ''], ['.xz', ''],
  ['.zst', ''], ['.lzma', ''], ['.Z', ''], ['.z', '']];
const CC = new Set(['gcc', 'cc', 'g++', 'c++', 'clang', 'clang++', 'ld', 'rustc']);

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * @param {{ index: import('./types.js').ImageIndex, fs?: import('./types.js').ResolvedFs,
 *           alignment: import('./types.js').Alignment|null, model: import('./types.js').DockerfileModel|null,
 *           packages: import('./types.js').PackageInventory }} ctx
 * @returns {import('./types.js').Attribution}
 */
export function attribute(ctx) {
  const { index } = ctx;
  const alignment = ctx.alignment ?? null;
  const model = ctx.model ?? null;
  const files = index.files;
  const pkgs = ctx.packages?.packages ?? [];
  const events = ctx.packages?.events ?? [];

  const ownerOf = new Int32Array(files.length).fill(-1);
  const pyOwners = new Map();
  pkgs.forEach((p, pi) => {
    for (const f of p.allFiles ?? []) {
      ownerOf[f] = pi;
      const path = files[f].path;
      if (!path.endsWith('.py')) continue;
      if (!pyOwners.has(path)) pyOwners.set(path, new Set());
      pyOwners.get(path).add(pi);
    }
  });
  const summaryLayers = (index.dpkgSummaries ?? []).map((s) => s.layer).sort((a, b) => a - b);

  const lineOk = alignment !== null && model !== null && (alignment.status === 'aligned' || alignment.status === 'partial');
  const pairByLayer = new Map();
  for (const p of alignment?.pairs ?? []) {
    if (p.layer !== null && p.layer !== undefined && !pairByLayer.has(p.layer)) pairByLayer.set(p.layer, p);
  }
  const lineage = lineOk ? lineageStates(index, model, alignment) : new Map();
  const eventsByLayer = new Map();
  for (const ev of events) {
    if (ev.changeLayer === null || ev.changeLayer === undefined) continue;
    push(eventsByLayer, ev.changeLayer, ev);
  }
  const env = { files, pkgs, ownerOf, pyOwners, summaryLayers, eventsByLayer, lineage };

  const layers = index.layers.map((layer) => {
    const pair = pairByLayer.get(layer.index);
    const instruction = lineOk && pair && (pair.confidence === 'normalized' || pair.confidence === 'positional')
      && pair.instruction !== null && pair.instruction !== undefined ? pair.instruction : null;
    return attributeLayer(env, layer, instruction === null ? null : model.instructions[instruction], instruction);
  });
  return { layers };
}

function attributeLayer(env, layer, ins, instruction) {
  const { files, pkgs, ownerOf } = env;
  const L = layer.index;
  const entries = [];
  for (let i = layer.fileStart; i < layer.fileEnd; i++) if (files[i].type === 'file') entries.push(i);
  const claimed = new Set();
  const groups = new Map();
  const add = (i, owner, ownerKey, confidence, command, commandEvidence, evidence) => {
    const key = JSON.stringify([ownerKey, confidence, command, commandEvidence]);
    let g = groups.get(key);
    if (!g) {
      g = { owner, ownerKey, bytes: 0, files: [], confidence, command, commandEvidence, evidence };
      groups.set(key, g);
    }
    g.bytes += files[i].size;
    g.files.push(i);
    claimed.add(i);
  };
  const pkgOwner = (pi) => ({ owner: { kind: 'package', packageId: pkgs[pi].id }, key: pkgs[pi].id });
  const heur = (rule, evidence) => ({ owner: { kind: 'path-heuristic', rule, evidence }, key: `${rule}\n${evidence}` });

  const segs = ins !== null && ins.keyword === 'RUN' ? runSegments(ins) : null;
  const present = new Set();
  for (const i of entries) if (ownerOf[i] >= 0) present.add(ownerOf[i]);
  const labels = segs !== null && Array.isArray(ins.commands) ? packageLabels(env, L, segs, present) : new Map();

  // Pass 1: package databases.
  for (const i of entries) {
    const pi = ownerOf[i];
    if (pi < 0) continue;
    const label = labels.get(pi) ?? { command: null, evidence: null };
    const o = pkgOwner(pi);
    add(i, o.owner, o.key, 'certain', label.command, label.evidence, upgradeEvidence(pkgs[pi], L, env.summaryLayers));
  }

  // Pass 2: maintainer-script outputs (every layer).
  postinstPass(env, L, entries, claimed, (i, pi) => {
    const o = pkgOwner(pi);
    add(i, o.owner, o.key, 'probable', null, null, null);
  });

  if (ins !== null && (ins.keyword === 'COPY' || ins.keyword === 'ADD')) {
    // Pass 3: every remaining byte of a COPY/ADD layer.
    const o = heur('copy-dest', `${ins.keyword} ${ins.args}`);
    for (const i of entries) if (!claimed.has(i)) add(i, o.owner, o.key, 'probable', null, null, null);
  } else if (segs !== null) {
    const state = env.lineage.get(instruction) ?? { cwd: null, lookup: () => null };
    targetPass(files, entries, claimed, segs, state, (i, rule, evidence, confidence, command) => {
      const o = heur(rule, evidence);
      add(i, o.owner, o.key, confidence, command, command === null ? null : 'path-match', null);
    });
    cachePass(files, entries, claimed, segs, (i, program, command) => {
      const o = heur('program-cache', program);
      add(i, o.owner, o.key, 'probable', command, command === null ? null : 'path-match', null);
    });
  }

  let groupBytes = 0;
  const out = [...groups.values()];
  for (const g of out) {
    g.files.sort((a, b) => a - b);
    groupBytes += g.bytes;
  }
  out.sort((a, b) => b.bytes - a.bytes
    || byCodeUnit(a.ownerKey, b.ownerKey)
    || (a.command === null ? 1 : 0) - (b.command === null ? 1 : 0)
    || (a.command ?? 0) - (b.command ?? 0)
    || CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence]);

  const top = new Map();
  for (const i of entries) {
    if (claimed.has(i)) continue;
    const key = dirKey(files[i].path);
    top.set(key, (top.get(key) ?? 0) + files[i].size);
  }
  const unattributedTop = [...top].map(([path, bytes]) => ({ path, bytes }))
    .sort((a, b) => b.bytes - a.bytes || byCodeUnit(a.path, b.path))
    .slice(0, 10);

  return {
    layer: L,
    instruction,
    totalBytes: layer.contentBytes,
    groups: out.map((g) => ({
      owner: g.owner,
      bytes: g.bytes,
      files: g.files,
      confidence: g.confidence,
      command: g.command,
      commandEvidence: g.commandEvidence,
      evidence: g.evidence,
    })),
    unattributedBytes: layer.contentBytes - groupBytes,
    unattributedTop,
  };
}

/** The parent directory cut to its first three segments; '' for a root-level file. */
export function dirKey(path) {
  const segs = path.split('/');
  segs.pop();
  return segs.slice(0, 3).join('/');
}

function upgradeEvidence(pkg, L, summaryLayers) {
  if (pkg.manager !== 'dpkg' || !pkg.changedLayers.includes(L)) return null;
  const at = pkg.versions.findIndex((v) => v.layer === L);
  if (at <= 0) return null;
  const prev = pkg.versions[at - 1];
  if (prev.version === pkg.versions[at].version || !presentBefore(pkg, L, summaryLayers)) return null;
  return `upgraded ${prev.version} → ${pkg.versions[at].version}`;
}

function push(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

const pep503 = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

// ---------------------------------------------------------------- maintainer-script outputs

function postinstPass(env, L, entries, claimed, add) {
  const { files, pkgs } = env;
  const changedHere = [];
  pkgs.forEach((p, pi) => {
    if (p.changedLayers.includes(L)) changedHere.push(pi);
  });
  if (changedHere.length === 0) return;
  const changedSet = new Set(changedHere);
  const rows = POSTINST_ROWS.map((row) => ({
    match: row.match,
    owners: row.names.flatMap((n) => changedHere.filter((pi) => pkgs[pi].name === n && row.managers.includes(pkgs[pi].manager))),
  })).filter((row) => row.owners.length > 0);
  for (const i of entries) {
    if (claimed.has(i)) continue;
    const path = files[i].path;
    let owner = -1;
    for (const row of rows) {
      if (row.match(path)) {
        owner = row.owners[0];
        break;
      }
    }
    if (owner < 0) {
      let src = null;
      const m = PYCACHE_SIBLING.exec(path);
      if (m) src = `${m[1] === undefined ? '' : `${m[1]}/`}${m[2]}.py`;
      else {
        const c = PY_COMPILED.exec(path);
        if (c) src = `${c[1]}.py`;
      }
      for (const pi of (src === null ? null : env.pyOwners.get(src)) ?? []) {
        if (changedSet.has(pi) && (owner < 0 || pkgs[pi].id < pkgs[owner].id)) owner = pi;
      }
    }
    if (owner >= 0) add(i, owner);
  }
}

// ---------------------------------------------------------------- command labels

function packageLabels(env, L, segs, present) {
  const { pkgs } = env;
  const labels = new Map();
  const S = [];
  pkgs.forEach((p, pi) => {
    if (p.changedLayers.includes(L)) S.push(pi);
  });

  // The apt history log.
  const events = env.eventsByLayer.get(L) ?? [];
  if (events.length > 0) {
    const cmds = [];
    for (const s of segs) {
      const an = s.pipeline.find((a) => a.programName !== null && APT_PROGRAMS.has(a.programName));
      if (an) cmds.push({ command: s.command, norm: aptNorm(an), sub: aptSubcommand(an) });
    }
    const seen = new Map();
    const eventCommand = events.map((ev) => {
      const norm = aptEventNorm(ev.commandLine);
      const k = seen.get(norm) ?? 0;
      seen.set(norm, k + 1);
      const equal = cmds.filter((c) => c.norm === norm);
      if (equal.length > k) return equal[k].command;
      const sub = aptEventSubcommand(ev.commandLine);
      const same = sub === null ? [] : cmds.filter((c) => c.sub === sub);
      return same.length === 1 ? same[0].command : null;
    });
    for (const pi of S) {
      const p = pkgs[pi];
      if (p.manager !== 'dpkg') continue;
      const version = p.versions.find((v) => v.layer === L)?.version;
      const e = events.findIndex((ev) => ev.changes.some((c) => c.kind !== 'remove' && c.kind !== 'purge'
        && c.version === version && changeMatches(c, p)));
      if (e < 0) continue;
      labels.set(pi, eventCommand[e] === null ? { command: null, evidence: null } : { command: eventCommand[e], evidence: 'apt-history' });
    }
  }

  // Order and the Depends graph.
  const installs = [];
  for (const s of segs) {
    for (const an of s.pipeline) {
      const ic = installCommand(an);
      if (ic !== null) installs.push({ manager: ic.manager, named: ic.named, command: s.command });
    }
  }
  const byManager = new Map();
  for (const pi of S) push(byManager, pkgs[pi].manager, pi);
  for (const [manager, members] of byManager) {
    const mine = installs.filter((ic) => ic.manager === manager);
    const pname = (pi) => (manager === 'pip' ? pep503(pkgs[pi].name) : pkgs[pi].name);
    const byName = new Map();
    const byProvides = new Map();
    for (const pi of members) {
      push(byName, pname(pi), pi);
      for (const v of pkgs[pi].provides) push(byProvides, v, pi);
    }
    const commandFor = new Map();
    const reachFor = new Map();
    const commands = [...new Set(mine.map((ic) => ic.command))].sort((a, b) => a - b);
    for (const k of commands) {
      const namedHere = new Set(mine.filter((ic) => ic.command === k).flatMap((ic) => ic.named));
      const named = members.filter((pi) => namedHere.has(pname(pi)) && !presentBefore(pkgs[pi], L, env.summaryLayers));
      for (const pi of named) if (!commandFor.has(pi)) commandFor.set(pi, k);
      const seen = new Set(named);
      const queue = [...named];
      while (queue.length > 0) {
        const pi = queue.shift();
        for (const clause of pkgs[pi].depends) {
          for (const alt of clause) {
            for (const t of byName.get(alt) ?? byProvides.get(alt) ?? []) {
              if (seen.has(t)) continue;
              seen.add(t);
              queue.push(t);
            }
          }
        }
      }
      for (const pi of seen) if (!reachFor.has(pi)) reachFor.set(pi, k);
    }
    for (const pi of members) {
      if (labels.has(pi)) continue;
      let command = commandFor.get(pi) ?? reachFor.get(pi);
      if (command === undefined && commands.length === 1) command = commands[0];
      labels.set(pi, command === undefined ? { command: null, evidence: null } : { command, evidence: 'order' });
    }
  }
  // A package whose record did not change in this layer but whose files were stored in it
  // again (bytecode an install compiled for a package already there, a reinstall of the
  // same version): when the RUN has one install command of its manager, that command wrote them.
  for (const pi of present) {
    if (labels.has(pi)) continue;
    const commands = [...new Set(installs.filter((ic) => ic.manager === pkgs[pi].manager).map((ic) => ic.command))];
    if (commands.length === 1) labels.set(pi, { command: commands[0], evidence: 'order' });
  }
  return labels;
}

// ---------------------------------------------------------------- lineage state

function lineageStates(index, model, alignment) {
  const states = new Map();
  const stage = model.stages[alignment.finalStage ?? -1] ?? model.stages.find((s) => s.isFinal) ?? null;
  if (stage === null) return states;
  const seq = lineageInstructions(model, stage);
  const globals = new Map();
  for (const ins of model.instructions) {
    if (ins.stage !== null || ins.keyword !== 'ARG') continue;
    for (const [name, value] of argPairs(ins)) globals.set(name, value);
  }
  const definedAnywhere = new Set();
  for (const ins of seq) {
    if (ins.keyword === 'ENV') for (const [name] of envPairs(ins)) definedAnywhere.add(name);
    if (ins.keyword === 'ARG') for (const [name] of argPairs(ins)) definedAnywhere.add(name);
  }
  const configEnv = new Map();
  for (const kv of index.config?.env ?? []) {
    const eq = kv.indexOf('=');
    if (eq > 0) configEnv.set(kv.slice(0, eq), usable(kv.slice(eq + 1)));
  }
  // What the build really passed (a --build-arg overrides an ARG's default): each RUN's
  // history entry records the values in scope. Per stage, since a default belongs to one.
  const built = new Map();
  const entryOf = new Map();
  for (const p of alignment.pairs) {
    if (p.instruction !== null && (p.confidence === 'normalized' || p.confidence === 'positional')) entryOf.set(p.instruction, index.history[p.history]?.createdBy ?? '');
  }
  {
    let names = [];
    let stageNow;
    let shellSeen = false; // a SHELL came before this instruction (one pass, not a rescan of seq per RUN)
    for (const ins of seq) {
      if (ins.stage !== stageNow) {
        names = [];
        stageNow = ins.stage;
      }
      if (ins.keyword === 'SHELL') shellSeen = true;
      else if (ins.keyword === 'ARG') for (const [name] of argPairs(ins)) names.push(name); // not push(...): an input-sized argument list overflows the stack
      else if (ins.keyword === 'RUN' && ins.form !== 'exec' && entryOf.has(ins.index)) {
        const values = historyBuildArgs(entryOf.get(ins.index), names, alignment.baseShell && !shellSeen ? alignment.baseShell : ins.shell);
        if (!built.has(ins.stage)) built.set(ins.stage, new Map());
        for (const [name, value] of values) built.get(ins.stage).set(name, value);
      }
    }
  }
  const envVars = new Map();
  let argVars = new Map();
  let lastStage;
  let cwd = seq.some((ins) => ins.keyword === 'WORKDIR') ? null : normalizeDir(index.config?.workingDir ?? '');
  const lookupWith = (envSnap, argSnap) => (name) => {
    if (argSnap.has(name)) return argSnap.get(name);
    if (envSnap.has(name)) return envSnap.get(name);
    if (definedAnywhere.has(name)) return null;
    return configEnv.get(name) ?? null;
  };
  for (const ins of seq) {
    if (ins.stage !== lastStage) {
      argVars = new Map();
      lastStage = ins.stage;
    }
    if (ins.keyword === 'ENV') {
      for (const [name, value] of envPairs(ins)) envVars.set(name, value);
    } else if (ins.keyword === 'ARG') {
      for (const [name, value, hasDefault] of argPairs(ins)) {
        const used = built.get(ins.stage)?.get(name);
        argVars.set(name, used !== undefined ? usable(used) : hasDefault ? value : (globals.get(name) ?? null));
      }
    } else if (ins.keyword === 'WORKDIR') {
      const word = tokenize(ins.args)[0]?.words[0];
      const text = word ? expandWord(word, lookupWith(envVars, argVars)) : null;
      if (text === null) cwd = null;
      else if (text.startsWith('/')) cwd = resolvePath(text, '')?.path ?? '';
      else cwd = cwd === null ? null : (resolvePath(text, cwd)?.path ?? null);
    } else if (ins.keyword === 'RUN') {
      states.set(ins.index, { cwd, lookup: lookupWith(new Map(envVars), new Map(argVars)) });
    }
  }
  return states;
}

function usable(value) {
  return /[$`]/.test(value) ? null : value;
}

function normalizeDir(dir) {
  return String(dir ?? '').split('/').filter((s) => s !== '' && s !== '.').join('/');
}

/** ENV `K=V …` or legacy `K V`: [name, usable value|null]. */
function envPairs(ins) {
  const words = tokenize(ins.args)[0]?.words ?? [];
  if (words.length === 0) return [];
  if (!words[0].text.includes('=')) {
    const name = words[0].text;
    return [[name, usable(ins.args.trim().slice(name.length).trim())]];
  }
  return words.filter((w) => w.text.includes('=')).map((w) => {
    const eq = w.text.indexOf('=');
    return [w.text.slice(0, eq), usable(w.text.slice(eq + 1))];
  });
}

/** ARG `NAME[=default]`: [name, usable value|null, hasDefault]. */
function argPairs(ins) {
  const words = tokenize(ins.args)[0]?.words ?? [];
  return words.map((w) => {
    const eq = w.text.indexOf('=');
    return eq < 0 ? [w.text, null, false] : [w.text.slice(0, eq), usable(w.text.slice(eq + 1)), true];
  });
}

/** resolve(): an expanded word → { path, dirIntent } or null. */
function resolvePath(text, cwd) {
  if (text === '' || text === '-') return null;
  const dirIntent = text.length > 1 && text.endsWith('/');
  let parts;
  if (text.startsWith('/')) parts = [];
  else if (cwd === null) return null;
  else parts = cwd === '' ? [] : cwd.split('/');
  for (const seg of text.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  const path = parts.join('/');
  if (path === 'dev' || path.startsWith('dev/') || path === 'proc' || path.startsWith('proc/')) return null;
  return { path, dirIntent };
}

const showPath = (path) => (path === '' ? '/' : `/${path}`);

// ---------------------------------------------------------------- pass 4

function targetPass(files, entries, claimed, segs, state, add) {
  const claims = [];
  let cwd = state.cwd;
  const installPrefix = prefixTracker(state.lookup);
  for (const s of segs) {
    s.pipeline.forEach((an, si) => {
      installPrefix.add(an.words);
      collect(an, {
        cwd,
        lookup: state.lookup,
        installPrefix,
        push: (rule, kind, res, evidence, wordPos) => {
          if (res === null || res === undefined) return;
          claims.push({
            rule,
            kind: kind === 'auto' ? (res.dirIntent ? 'dir' : 'file') : kind,
            path: res.path,
            evidence,
            command: s.command,
            position: s.position,
            wordPos: si * 100000 + wordPos,
          });
        },
      });
      if (an.programName === 'cd' && an.args.length > 0) {
        if (an.args.length !== 1) cwd = null;
        else {
          const text = expandWord(an.args[0], state.lookup);
          cwd = text === null ? null : (resolvePath(text, cwd)?.path ?? null);
        }
      }
    });
  }
  if (claims.length === 0) return;

  const byPath = new Map();
  for (const c of claims) push(byPath, c.path, c);
  const perEntry = new Map();
  for (const i of entries) {
    if (claimed.has(i)) continue;
    const path = files[i].path;
    const list = [...(byPath.get(path) ?? [])];
    let p = path;
    while (p !== '') {
      const at = p.lastIndexOf('/');
      p = at < 0 ? '' : p.slice(0, at);
      for (const c of byPath.get(p) ?? []) if (c.kind === 'dir') list.push(c);
    }
    if (list.length > 0) perEntry.set(i, list);
  }
  const cmdKey = (c) => (c.command === null ? -1 : c.command);
  const windows = new Map();
  for (const [i, list] of perEntry) {
    const keys = new Set(list.map(cmdKey));
    if (keys.size !== 1) continue;
    const k = keys.values().next().value;
    const t = files[i].mtime;
    const w = windows.get(k);
    if (!w) windows.set(k, { min: t, max: t });
    else {
      if (t < w.min) w.min = t;
      if (t > w.max) w.max = t;
    }
  }
  const best = (list) => list.slice().sort((a, b) => RULE_POS[a.rule] - RULE_POS[b.rule]
    || b.position - a.position || a.wordPos - b.wordPos)[0];
  for (const i of entries) {
    const list = perEntry.get(i);
    if (!list) continue;
    const keys = [...new Set(list.map(cmdKey))];
    if (keys.length === 1) {
      const c = best(list);
      add(i, c.rule, c.evidence, 'probable', c.command);
      continue;
    }
    const t = files[i].mtime;
    const inWindow = keys.filter((k) => windows.has(k) && windows.get(k).min <= t && t <= windows.get(k).max);
    let winner;
    let suffix;
    if (inWindow.length === 1) {
      winner = inWindow[0];
      suffix = ' (mtime)';
    } else {
      winner = -Infinity;
      for (const k of keys) if (k > winner) winner = k;
      suffix = ' (order)';
    }
    const c = best(list.filter((x) => cmdKey(x) === winner));
    add(i, c.rule, `${c.evidence}${suffix}`, 'weak', c.command);
  }
}

/**
 * The install prefix the words so far set: the last `--prefix=…`, `--prefix …`, `PREFIX=…`, `DESTDIR=…` or
 * `-DCMAKE_INSTALL_PREFIX=…`, else /usr/local. Each word is added once, in order, and the state is a running value,
 * so a RUN of many `make install` costs O(words) in all, not O(words) per install. A trailing `--prefix` with no
 * value yet changes nothing until the next word arrives.
 */
function prefixTracker(lookup) {
  let word = null; // the word holding the current prefix, and the offset where its value starts
  let from = 0;
  let awaiting = false; // the last word was a bare `--prefix`
  let cached = false;
  let text = '/usr/local';
  return {
    add(words) {
      for (let k = 0; k < words.length; k++) {
        const w = words[k];
        if (awaiting) {
          word = w;
          from = 0;
          awaiting = false;
          cached = false;
          continue;
        }
        const t = w.text;
        const m = /^--prefix=/.exec(t) ?? /^(?:PREFIX|DESTDIR)=/.exec(t) ?? /^-DCMAKE_INSTALL_PREFIX(?::[A-Za-z]+)?=/.exec(t);
        if (m) {
          word = w;
          from = m[0].length;
          cached = false;
        } else if (t === '--prefix') awaiting = true;
      }
    },
    /** The expanded prefix text, or null when it cannot be known. */
    value() {
      if (!cached && word !== null) {
        text = expandWord(word, lookup, from);
        cached = true;
      }
      return text;
    },
  };
}

/** Rules for one analyzed pipeline segment. */
function collect(an, ctx) {
  const { lookup, push: claim } = ctx;
  const prog = an.program?.text ?? null;
  const p = an.programName;
  const args = an.args;
  const target = (word, from = 0) => {
    const text = expandWord(word, lookup, from);
    return text === null ? null : resolvePath(text, ctx.cwd);
  };
  const cwdTarget = () => (ctx.cwd === null ? null : { path: ctx.cwd, dirIntent: true });
  const optEv = (words, o) => (o.attached ? `${prog} ${o.word.text}` : `${prog} ${words[o.pos].text} ${o.word.text}`);
  const opEv = (word) => `${prog} ${word.text}`;
  const defEv = (res) => `${prog} (${showPath(res.path)})`;
  const claimCwd = (rule, pos) => {
    const res = cwdTarget();
    if (res) claim(rule, 'dir', res, defEv(res), pos);
  };

  an.redirects.forEach((r, k) => {
    claim('redirect', 'file', target(r.word), prog === null ? `> ${r.word.text}` : `${prog} > ${r.word.text}`, 90000 + k);
  });
  if (p === null) return;

  if (p === 'tar') {
    collectTar(an, ctx, { target, cwdTarget, optEv, defEv });
    return;
  }
  if (p === 'unzip') {
    const parsed = parseArgs(args, { short: 'dP' });
    const d = lastOpt(parsed, 'd');
    if (d) claim('unpack', 'dir', target(d.word, d.from), optEv(args, d), d.pos);
    else claimCwd('unpack', 0);
    return;
  }
  if (DECOMPRESSORS.has(p) || (COMPRESSORS.has(p) && hasOpt(parseArgs(args, { short: 'So' }), 'd', 'decompress'))) {
    const parsed = parseArgs(args, { short: 'So', long: ['suffix'] });
    if (hasOpt(parsed, 'c', 'stdout', 'to-stdout')) return;
    for (const o of parsed.operands) {
      const pair = COMPRESSED_EXT.find(([ext]) => o.word.text.endsWith(ext));
      if (!pair) continue;
      const res = target(o.word);
      if (res === null || !res.path.endsWith(pair[0])) continue;
      claim('unpack', 'file', { path: res.path.slice(0, -pair[0].length) + pair[1], dirIntent: false }, opEv(o.word), o.pos);
    }
    return;
  }
  if (p === '7z') {
    const operands = args.filter((w) => !w.text.startsWith('-'));
    if (operands[0]?.text !== 'x' && operands[0]?.text !== 'e') return;
    const at = args.findIndex((w) => w.text.startsWith('-o') && w.text.length > 2);
    if (at >= 0) claim('unpack', 'dir', target(args[at], 2), opEv(args[at]), at);
    else claimCwd('unpack', 0);
    return;
  }

  if (p === 'wget') {
    const parsed = parseArgs(args, WGET_SPEC);
    const out = lastOpt(parsed, 'O', 'output-document');
    const dir = lastOpt(parsed, 'P', 'directory-prefix');
    if (out && out.value !== '-') claim('output-flag', 'file', target(out.word, out.from), optEv(args, out), out.pos);
    if (dir) claim('output-flag', 'dir', target(dir.word, dir.from), optEv(args, dir), dir.pos);
    if (!out && !dir) {
      for (const o of parsed.operands) {
        const res = urlTarget(o.word, lookup, ctx.cwd, 0, true);
        if (res) claim('output-flag', 'file', res, defEv(res), o.pos);
      }
    }
    return;
  }
  if (p === 'curl') {
    const parsed = parseArgs(args, CURL_SPEC);
    for (const o of parsed.opts) {
      if ((o.name === 'o' || o.name === 'output') && o.value !== null && o.value !== '-') {
        claim('output-flag', 'file', target(o.word, o.from), optEv(args, o), o.pos);
      }
    }
    // With -J the server's Content-Disposition names the file: the URL says nothing about it.
    if (hasOpt(parsed, 'O', 'remote-name') && !hasOpt(parsed, 'J', 'remote-header-name')) {
      const urls = [...parsed.operands.map((o) => ({ word: o.word, pos: o.pos, from: 0 })),
        ...parsed.opts.filter((o) => o.name === 'url' && o.value !== null).map((o) => ({ word: o.word, pos: o.pos, from: o.from }))];
      for (const u of urls) {
        const res = urlTarget(u.word, lookup, ctx.cwd, u.from);
        if (res) claim('output-flag', 'file', res, defEv(res), u.pos);
      }
    }
    const dir = lastOpt(parsed, 'output-dir');
    if (dir) claim('output-flag', 'dir', target(dir.word, dir.from), optEv(args, dir), dir.pos);
    return;
  }
  if (p === 'go') {
    if (args[0]?.text !== 'build') return;
    const words = args.slice(1);
    const o = lastOpt(parseArgs(words, { goStyle: true, long: GO_VALUED }), 'o');
    if (o) claim('output-flag', 'auto', target(o.word, o.from), optEv(words, o), o.pos + 1);
    return;
  }
  if (CC.has(p)) {
    let found = null;
    for (let k = 0; k < args.length; k++) {
      const t = args[k].text;
      if (t === '-o' && k + 1 < args.length) {
        found = { word: args[k + 1], from: 0, ev: `${prog} -o ${args[k + 1].text}`, pos: k };
        k++;
      } else if (t.startsWith('-o') && t.length > 2 && args[k].chunks[0].mode !== 'single') {
        found = { word: args[k], from: 2, ev: `${prog} ${t}`, pos: k };
      }
    }
    if (found) claim('output-flag', 'file', target(found.word, found.from), found.ev, found.pos);
    return;
  }
  if (p === 'dd') {
    args.forEach((w, k) => {
      if (w.text.startsWith('of=')) claim('output-flag', 'file', target(w, 3), opEv(w), k);
    });
    return;
  }
  const pip = pipArgs(an);
  if (pip !== null) {
    const parsed = parseArgs(pip, PIP_SPEC);
    if (parsed.operands[0]?.word.text !== 'download') return;
    const d = lastOpt(parsed, 'd', 'dest');
    if (d) claim('output-flag', 'dir', target(d.word, d.from), optEv(pip, d), d.pos);
    return;
  }
  if (p === 'git') {
    let k = 0;
    while (k < args.length && args[k].text.startsWith('-')) k += GIT_GLOBAL_VALUED.includes(args[k].text) ? 2 : 1;
    if (args[k]?.text !== 'clone') return;
    const words = args.slice(k + 1);
    const [url, dir] = parseArgs(words, GIT_CLONE_SPEC).operands;
    if (dir) claim('output-flag', 'dir', target(dir.word), opEv(dir.word), k + 1 + dir.pos);
    else if (url) {
      const text = expandWord(url.word, lookup);
      if (text === null) return;
      const base = text.replace(/\/+$/, '').split(/[/:]/).pop().replace(/\.git$/, '');
      const res = base === '' ? null : resolvePath(base, ctx.cwd);
      if (res) claim('output-flag', 'dir', res, defEv(res), k + 1 + url.pos);
    }
    return;
  }

  if (COPY_SPECS[p]) {
    const parsed = parseArgs(args, COPY_SPECS[p]);
    if (p === 'install' && hasOpt(parsed, 'd', 'directory')) {
      for (const o of parsed.operands) claim('cp-mv-target', 'dir', target(o.word), opEv(o.word), o.pos);
      return;
    }
    const t = lastOpt(parsed, 't', 'target-directory');
    if (t) claim('cp-mv-target', 'dir', target(t.word, t.from), optEv(args, t), t.pos);
    else if (parsed.operands.length >= 2) {
      const last = parsed.operands[parsed.operands.length - 1];
      claim('cp-mv-target', 'dir', target(last.word), opEv(last.word), last.pos);
    }
    return;
  }
  if (p === 'tee') {
    for (const o of parseArgs(args).operands) claim('redirect', 'file', target(o.word), opEv(o.word), o.pos);
    return;
  }
  if (isMakeInstall(p, args)) {
    const prefix = ctx.installPrefix.value();
    if (prefix === null) return;
    const res = resolvePath(prefix, ctx.cwd);
    if (res) claim('make-install', 'dir', res, `${prog} install (prefix ${showPath(res.path)})`, 0);
    return;
  }
  if (p === 'chown' || p === 'chmod' || p === 'chgrp') {
    const parsed = parseArgs(args);
    const targets = hasOpt(parsed, 'reference') ? parsed.operands : parsed.operands.slice(1);
    for (const o of targets) claim('chown-target', 'dir', target(o.word), opEv(o.word), o.pos);
    return;
  }
  if (p === 'mkdir' || p === 'touch') {
    const spec = p === 'mkdir' ? { short: 'mZ', long: ['mode', 'context'] } : { short: 'drt', long: ['date', 'reference', 'time'] };
    for (const o of parseArgs(args, spec).operands) claim('mkdir-target', 'file', target(o.word), opEv(o.word), o.pos);
  }
}

function isMakeInstall(p, args) {
  const hasInstall = (spec) => parseArgs(args, spec).operands.some((o) => o.word.text === 'install');
  if (p === 'make' || p === 'gmake') return hasInstall({ short: 'CfIoW' });
  if (p === 'ninja') return hasInstall({ short: 'Cfjkltdw' });
  if (p === 'cmake') return hasOpt(parseArgs(args), 'install');
  if (p === 'meson') return parseArgs(args).operands[0]?.word.text === 'install';
  return false;
}

function collectTar(an, ctx, h) {
  const args = an.args;
  const prog = an.program.text;
  let rest = args;
  let oldArchive = null;
  let oldDir = null;
  let extract = false;
  let offset = 0;
  if (args.length > 0 && /^[A-Za-z]+$/.test(args[0].text) && args[0].chunks[0].mode === 'plain') {
    const letters = args[0].text;
    extract = letters.includes('x');
    let next = 1;
    for (const ch of letters) {
      if (!TAR_OLD_VALUED.includes(ch)) continue;
      const w = args[next];
      if (w && ch === 'f') oldArchive = w;
      if (w && ch === 'C') oldDir = w;
      next++;
    }
    rest = args.slice(next);
    offset = next;
  }
  const parsed = parseArgs(rest, TAR_SPEC);
  extract = extract || hasOpt(parsed, 'x', 'extract', 'get');
  if (!extract) return;
  const dirOpt = lastOpt(parsed, 'C', 'directory');
  let res;
  let ev;
  if (dirOpt) {
    res = h.target(dirOpt.word, dirOpt.from);
    ev = h.optEv(rest, dirOpt);
  } else if (oldDir) {
    res = h.target(oldDir);
    ev = `${prog} ${oldDir.text}`;
  } else {
    res = h.cwdTarget();
    ev = res && h.defEv(res);
  }
  if (res === null) return;
  const oneTop = parsed.opts.find((o) => o.name === 'one-top-level');
  if (oneTop) {
    let sub = oneTop.value;
    if (sub === null) {
      const archiveOpt = lastOpt(parsed, 'f', 'file');
      const archiveText = archiveOpt ? archiveOpt.value : (oldArchive?.text ?? null);
      if (archiveText === null) return;
      const base = archiveText.split('/').pop();
      const ext = TAR_EXTENSIONS.find((x) => base.endsWith(x));
      sub = ext ? base.slice(0, -ext.length) : base;
    }
    if (sub === '' || /[$`*?[]/.test(sub)) return;
    res = resolvePath(sub.replace(/^\/+/, ''), res.path);
    if (res === null) return;
  }
  ctx.push('tar-extract', 'dir', res, ev, offset);
}

function urlTarget(word, lookup, cwd, from, keepQuery = false) {
  const text = expandWord(word, lookup, from);
  if (text === null || !text.includes('://')) return null;
  // curl -O names the file after the path alone; wget keeps the query (`a.tgz?sig=1`).
  const clean = keepQuery ? text.split('#')[0] : text.split('#')[0].split('?')[0];
  const afterHost = clean.slice(clean.indexOf('://') + 3);
  const slash = afterHost.indexOf('/');
  let base = slash < 0 ? '' : afterHost.slice(slash + 1).split('/').pop();
  if (base === '') base = 'index.html';
  return resolvePath(base, cwd);
}

// ---------------------------------------------------------------- pass 5

function cachePass(files, entries, claimed, segs, add) {
  const seen = new Map();
  for (const s of segs) {
    for (const an of s.pipeline) {
      const row = an.programName === null ? undefined : PROGRAM_CACHE.get(an.programName);
      if (row) seen.set(an.programName, { ...row, position: s.position, command: s.command });
    }
  }
  if (seen.size === 0) return;
  const programs = [...seen].sort((a, b) => b[1].position - a[1].position || a[1].order - b[1].order);
  for (const i of entries) {
    if (claimed.has(i)) continue;
    const path = files[i].path;
    for (const [name, row] of programs) {
      if (row.match(path)) {
        add(i, name, row.command);
        break;
      }
    }
  }
}
