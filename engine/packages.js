// packages.js — ImageIndex + ResolvedFs → PackageInventory.
//
//   dpkg  one package per (name, arch) any per-layer DpkgStatusSummary lists
//         (not-installed excluded). changedLayers, versions and removedLayer
//         come from comparing each summary with the previous one; depends,
//         recommends and provides from the retained highest-layer status;
//         owned paths from var/lib/dpkg/info/<listName>.list.
//   apk   one package per record of the retained lib/apk/db/installed.
//   pip   one package per retained dist-info RECORD.
//   npm   one package per node_modules/<name> (or @scope/name) directory that
//         holds a package.json entry in any layer; dev from the lockfiles, then
//         the project's package.json.
//   events  one InstallEvent per apt history event, with changeLayer.
//
// Owner rule: a file entry whose path several packages claim belongs to
// the claimant whose latest changed layer at or below the entry's layer is
// greatest; none → the lowest firstLayer; ties → the smaller id.
// `Package.allFiles` publishes the result; attribute.js reads only that.
//
// Warning codes (module 'packages'):
//   PACKAGE_DB_UNPARSEABLE  warn  a captured database could not be read; details {path, reason}
//   PACKAGE_FILES_UNKNOWN   warn  a dpkg package has no readable .list; details {packageId, reason}
//   OWNERSHIP_CONFLICT      info  several packages list one path; details {path, packageIds}
//   APT_LOG_GZIP            info  a rotated apt log is still compressed and was skipped; details {path}
//
// Pure and synchronous.

import { makeWarning } from './errors.js';
import { pkgdbFormat, readCaptured } from './pkgdb/index.js';

const MODULE = 'packages';
const ABSENT_STATES = new Set(['not-installed', 'config-files']);

/**
 * @param {import('./types.js').ImageIndex} index
 * @param {import('./types.js').ResolvedFs} fs
 * @returns {import('./types.js').PackageInventory}
 */
export function parsePackages(index, fs) {
  const warnings = [];
  const reads = readAll(index, warnings);
  const drafts = [
    ...dpkgDrafts(index, fs, reads, warnings),
    ...apkDrafts(reads),
    ...pipDrafts(index, reads),
    ...npmDrafts(index, reads),
  ];
  const owned = assignOwnership(index, fs, drafts);
  warnings.push(...owned.warnings);
  const packages = owned.packages;
  const events = aptEvents(reads, packages, warnings);
  for (const p of packages) {
    if (p.manager !== 'dpkg') continue;
    for (const ev of events) {
      const hit = ev.changes.find((c) => c.kind === 'install' && c.version === p.version && changeMatches(c, p));
      if (hit) {
        p.autoInstalled = hit.automatic;
        break;
      }
    }
  }
  return { packages, events, warnings };
}

/** Every captured database read once, by path. */
function readAll(index, warnings) {
  const reads = new Map();
  for (const c of index.captured ?? []) {
    if (pkgdbFormat(c.path) === null) continue;
    const result = readCaptured(c);
    reads.set(c.path, { captured: c, result });
    if (result.status === 'ok') continue;
    if (result.format === 'pyproject' || result.format === 'pip-metadata') {
      // Read only to tell development packages apart; without it they stay undecided.
      warnings.push(makeWarning(MODULE, 'PACKAGE_DB_UNPARSEABLE', 'info',
        `${c.path} could not be read (${result.reason}): ${result.message}`, { path: c.path, reason: result.reason }));
    } else if (result.reason === 'GZIP' && result.format === 'apt-history') {
      warnings.push(makeWarning(MODULE, 'APT_LOG_GZIP', 'info',
        `${c.path} is still gzip-compressed, so its apt history events were not read.`, { path: c.path }));
    } else {
      warnings.push(makeWarning(MODULE, 'PACKAGE_DB_UNPARSEABLE', 'warn',
        `${c.path} could not be read (${result.reason}): ${result.message}`, { path: c.path, reason: result.reason }));
    }
  }
  return reads;
}

const okRead = (reads, path) => {
  const r = reads.get(path);
  return r && r.result.status === 'ok' ? r : null;
};

function basePackage(fields) {
  return {
    id: fields.id,
    manager: fields.manager,
    name: fields.name,
    version: fields.version ?? null,
    arch: fields.arch ?? null,
    location: fields.location ?? null,
    declaredBytes: fields.declaredBytes ?? null,
    measuredBytes: 0,
    files: [],
    allFiles: [],
    firstLayer: fields.firstLayer ?? null,
    firstLayerBasis: fields.manager === 'dpkg' ? 'db-diff' : 'owned-files',
    removedLayer: fields.removedLayer ?? null,
    changedLayers: fields.changedLayers ?? [],
    versions: fields.versions ?? [],
    depends: fields.depends ?? [],
    recommends: fields.recommends ?? [],
    provides: fields.provides ?? [],
    autoInstalled: fields.autoInstalled ?? null,
    dev: fields.dev ?? null,
    requires: fields.requires ?? [],
  };
}

// ---------------------------------------------------------------- dpkg

function dpkgDrafts(index, fs, reads, warnings) {
  const summaries = [...(index.dpkgSummaries ?? [])].sort((a, b) => a.layer - b.layer);
  const info = new Map();
  let prev = new Map();
  for (const s of summaries) {
    const cur = new Map();
    for (const e of s.entries) {
      if (e.state === 'not-installed') continue;
      const key = `${e.name}\n${e.arch ?? ''}`;
      let rec = info.get(key);
      if (!rec) {
        rec = { name: e.name, arch: e.arch ?? null, versions: [], changedLayers: [], removedLayer: null, firstSeen: s.layer, sizeKb: null, version: null };
        info.set(key, rec);
      }
      if (ABSENT_STATES.has(e.state)) continue;
      cur.set(key, e);
      rec.versions.push({ layer: s.layer, version: e.version });
      rec.sizeKb = e.installedSizeKb;
      rec.version = e.version;
      const p = prev.get(key);
      if (!p || p.version !== e.version) rec.changedLayers.push(s.layer);
    }
    for (const key of prev.keys()) {
      if (cur.has(key)) continue;
      const rec = info.get(key);
      if (rec.removedLayer === null && rec.changedLayers.length > 0 && s.layer > rec.changedLayers[0]) rec.removedLayer = s.layer;
    }
    prev = cur;
  }

  const status = okRead(reads, 'var/lib/dpkg/status');
  const records = new Map();
  if (status) for (const r of status.result.packages) records.set(`${r.name}\n${r.arch ?? ''}`, r);

  const drafts = [];
  for (const [key, rec] of info) {
    const id = rec.arch === null ? `dpkg:${rec.name}` : `dpkg:${rec.name}:${rec.arch}`;
    const sr = records.get(key) ?? null;
    const names = (clauses) => clauses.map((clause) => clause.map((r) => r.name));
    const pkg = basePackage({
      id,
      manager: 'dpkg',
      name: rec.name,
      version: rec.version,
      arch: rec.arch,
      declaredBytes: rec.sizeKb === null ? null : rec.sizeKb * 1024,
      firstLayer: rec.changedLayers[0] ?? rec.firstSeen,
      removedLayer: rec.removedLayer,
      changedLayers: rec.changedLayers,
      versions: rec.versions,
      depends: sr ? [...names(sr.depends), ...names(sr.preDepends)] : [],
      recommends: sr ? names(sr.recommends) : [],
      provides: sr ? sr.provides.flat().map((r) => r.name) : [],
    });
    const candidates = sr ? [sr.listName] : (rec.arch === null ? [rec.name] : [`${rec.name}:${rec.arch}`, rec.name]);
    let list = null;
    for (const c of candidates) {
      list = reads.get(`var/lib/dpkg/info/${c}.list`) ?? null;
      if (list) break;
    }
    let paths = [];
    if (list === null) {
      warnings.push(makeWarning(MODULE, 'PACKAGE_FILES_UNKNOWN', 'warn',
        `No file list was captured for ${id}, so its files are not attributed to it.`, { packageId: id, reason: 'MISSING' }));
    } else if (list.result.status !== 'ok') {
      warnings.push(makeWarning(MODULE, 'PACKAGE_FILES_UNKNOWN', 'warn',
        `The file list of ${id} could not be read (${list.result.reason}).`, { packageId: id, reason: list.result.reason }));
    } else {
      paths = withoutDirectories(list.result.paths, index, fs);
    }
    drafts.push({ pkg, paths, dbLayer: null });
  }
  return drafts;
}

/** .list lines naming a directory own nothing. */
function withoutDirectories(paths, index, fs) {
  const parents = new Set();
  for (const p of paths) {
    let at = p.lastIndexOf('/');
    while (at > 0) {
      const parent = p.slice(0, at);
      if (parents.has(parent)) break;
      parents.add(parent);
      at = parent.lastIndexOf('/');
    }
  }
  return paths.filter((p) => {
    if (parents.has(p)) return false;
    const v = fs?.visible?.get(p);
    return v === undefined || index.files[v].type !== 'dir';
  });
}

// ---------------------------------------------------------------- apk

const stripApkOp = (atom) => atom.split(/[<>=~]/)[0];

function apkDrafts(reads) {
  const db = okRead(reads, 'lib/apk/db/installed');
  if (!db) return [];
  const world = okRead(reads, 'etc/apk/world');
  const inWorld = world ? new Set(world.result.atoms.filter((a) => !a.conflict).map((a) => a.name)) : null;
  return db.result.packages.map((r) => ({
    pkg: basePackage({
      id: `apk:${r.name}`,
      manager: 'apk',
      name: r.name,
      version: r.version,
      arch: r.arch,
      declaredBytes: r.installedBytes,
      depends: r.depends.filter((a) => !a.startsWith('!')).map((a) => [stripApkOp(a)]),
      provides: r.provides.map(stripApkOp),
      autoInstalled: inWorld === null ? null : !inWorld.has(r.name),
    }),
    paths: r.files,
    dbLayer: db.captured.layer,
  }));
}

// ---------------------------------------------------------------- pip

const PYC = /^(.*)\/__pycache__\/([^/.]+)\.[^/]*pyc$/;

function pipDrafts(index, reads) {
  const out = [];
  // Bytecode an installer compiled after writing RECORD (uv's --compile-bytecode, pip's
  // own compile step on older versions) is the package's too: <dir>/<module>.py owns
  // <dir>/__pycache__/<module>.*.pyc.
  let pycOf = null;
  const compiled = (py) => {
    if (pycOf === null) {
      pycOf = new Map();
      for (const e of index.files) {
        if (e.type !== 'file' || !e.path.endsWith('.pyc')) continue;
        const m = PYC.exec(e.path);
        if (!m) continue;
        const key = `${m[1]}/${m[2]}`;
        if (!pycOf.has(key)) pycOf.set(key, new Set());
        pycOf.get(key).add(e.path);
      }
    }
    return pycOf.get(py.slice(0, -3)) ?? [];
  };
  for (const [path, r] of reads) {
    if (r.result.status !== 'ok' || r.result.format !== 'pip-record') continue;
    const rec = r.result;
    const meta = okRead(reads, `${path.slice(0, -'RECORD'.length)}METADATA`)?.result ?? null;
    const paths = new Set(rec.files.map((f) => f.resolved));
    for (const f of rec.files) if (f.resolved.endsWith('.py')) for (const p of compiled(f.resolved)) paths.add(p);
    out.push({
      pkg: basePackage({
        id: `pip:${rec.normalizedName}@${rec.location}`,
        manager: 'pip',
        name: rec.name,
        version: rec.version,
        location: rec.location,
        requires: meta?.requires ?? [],
      }),
      paths: [...paths],
      dbLayer: r.captured.layer,
      recordPath: path,
      normalizedName: rec.normalizedName,
      requiresKnown: meta !== null,
    });
  }
  markPipDev(out, reads);
  return out;
}

/**
 * Sets `dev` on the pip drafts of every environment where a dependency group named `dev`
 * (in any pyproject.toml of the image) reaches an installed distribution:
 *   false  reached from a project's own requirements (or the project itself)
 *   true   reached from the `dev` group only, and needed by nothing else installed there
 *   null   anything else: another group, or no pyproject.toml lists what installed it
 * Requirements are followed with their extras: a `Requires-Dist` tied to an extra
 * (`extra == "dev"`, as psycopg lists mypy) counts only where that extra was asked for.
 * "Needed by nothing else" counts every distribution not reached from `dev` as needed,
 * and one no pyproject.toml accounts for as needed with all its extras. An environment
 * where one distribution's METADATA could not be read is left undecided: what it
 * requires is unknown.
 */
function markPipDev(drafts, reads) {
  const projects = [...reads.values()].filter((r) => r.result.status === 'ok' && r.result.format === 'pyproject').map((r) => r.result);
  if (projects.length === 0) return;
  const keepRoots = [];
  const devRoots = [];
  const otherRoots = [];
  for (const p of projects) {
    if (p.name !== null) keepRoots.push({ name: p.name, extras: [] });
    keepRoots.push(...p.prod);
    const dev = new Set(p.groups.filter((g) => g.name === 'dev').flatMap((g) => g.requires.map((r) => r.name)));
    for (const g of p.groups) {
      if (g.name === 'dev') devRoots.push(...g.requires);
      // A group `dev` includes whole (include-group) brings nothing of its own.
      else if (!g.requires.every((r) => dev.has(r.name))) otherRoots.push(...g.requires);
    }
  }
  if (devRoots.length === 0) return;
  const byLocation = new Map();
  for (const d of drafts) {
    if (!byLocation.has(d.pkg.location)) byLocation.set(d.pkg.location, new Map());
    byLocation.get(d.pkg.location).set(d.normalizedName, d);
  }
  const ALL = '*';
  for (const inst of byLocation.values()) {
    if ([...inst.values()].some((d) => !d.requiresKnown)) continue;
    // name → the extras it was reached with (ALL: every one).
    const closure = (seeds) => {
      const on = new Map();
      const queue = [];
      const reach = (name, extras) => {
        if (!inst.has(name)) return;
        const first = !on.has(name);
        if (first) on.set(name, new Set());
        const have = on.get(name);
        const fresh = extras.filter((e) => !have.has(e));
        if (!first && fresh.length === 0) return;
        for (const e of fresh) have.add(e);
        queue.push(name);
      };
      for (const s of seeds) reach(s.name, s.extras);
      while (queue.length > 0) {
        const name = queue.shift();
        const have = on.get(name);
        for (const r of inst.get(name).pkg.requires) {
          if (r.onExtras !== null && !have.has(ALL) && !r.onExtras.some((e) => have.has(e))) continue;
          reach(r.name, r.extras);
        }
      }
      return on;
    };
    const D = closure(devRoots);
    if (D.size === 0) continue;
    const K = closure(keepRoots);
    const O = closure(otherRoots);
    const seeds = [];
    for (const n of inst.keys()) {
      if (K.has(n)) seeds.push({ name: n, extras: [...K.get(n)] });
      if (O.has(n)) seeds.push({ name: n, extras: [...O.get(n)] });
      if (!K.has(n) && !O.has(n) && !D.has(n)) seeds.push({ name: n, extras: [ALL] });
    }
    const keepAll = closure(seeds);
    for (const [n, d] of inst) d.pkg.dev = K.has(n) ? false : keepAll.has(n) ? null : true;
  }
}

// ---------------------------------------------------------------- npm

const NM = 'node_modules/';

/** The package directory an npm path belongs to, or null. `selfOk`: the directory itself counts. */
function npmOwnerDir(path, selfOk = false) {
  let idx = path.lastIndexOf(NM);
  while (idx > 0 && path[idx - 1] !== '/') idx = path.lastIndexOf(NM, idx - 1);
  if (idx < 0) return null;
  const parts = path.slice(idx + NM.length).split('/');
  const nameLen = parts[0].startsWith('@') ? 2 : 1;
  if (parts[0] === '' || parts[0].startsWith('.') || parts.length < nameLen) return null;
  if (nameLen === 2 && (parts[1] === undefined || parts[1] === '')) return null;
  if (parts.length === nameLen && !selfOk) return null;
  return { dir: path.slice(0, idx + NM.length) + parts.slice(0, nameLen).join('/'), name: parts.slice(0, nameLen).join('/'),
    location: idx === 0 ? '' : path.slice(0, idx - 1) };
}

function npmDrafts(index, reads) {
  const dirs = new Map();
  for (const e of index.files) {
    if (e.type !== 'file' || !e.path.endsWith('/package.json')) continue;
    const owner = npmOwnerDir(e.path.slice(0, -'/package.json'.length), true);
    if (owner && !dirs.has(owner.dir)) dirs.set(owner.dir, { ...owner, paths: new Set() });
  }
  if (dirs.size === 0) return [];
  for (const e of index.files) {
    if (e.type === 'dir' || !e.path.includes(NM)) continue;
    const owner = npmOwnerDir(e.path);
    if (owner && dirs.has(owner.dir)) dirs.get(owner.dir).paths.add(e.path);
  }

  // Lockfiles by project root: <root>/node_modules/.package-lock.json and <root>/package-lock.json.
  const hidden = new Map();
  const rootLock = new Map();
  for (const [path, r] of reads) {
    if (r.result.status !== 'ok' || r.result.format !== 'package-lock') continue;
    const entries = new Map(r.result.packages.map((p) => [p.key, p.dev]));
    if (path === 'node_modules/.package-lock.json' || path.endsWith('/node_modules/.package-lock.json')) {
      hidden.set(path.slice(0, Math.max(0, path.length - '/node_modules/.package-lock.json'.length)), entries);
    } else {
      rootLock.set(path === 'package-lock.json' ? '' : path.slice(0, -'/package-lock.json'.length), entries);
    }
  }
  const lockRoots = [...new Set([...hidden.keys(), ...rootLock.keys()])];
  const packageJson = (root) => okRead(reads, root === '' ? 'package.json' : `${root}/package.json`)?.result ?? null;
  const projectRoot = (dir) => {
    const at = dir.startsWith(NM) ? 0 : dir.indexOf(`/${NM}`) + 1;
    return at === 0 ? '' : dir.slice(0, at - 1);
  };

  const sorted = [...dirs.values()].sort((a, b) => a.dir.length - b.dir.length || (a.dir < b.dir ? -1 : 1));
  const devOf = new Map();
  const drafts = [];
  // First entry per path, as `find` over index.files returned it.
  const firstFile = new Map();
  for (const e of index.files) if (e.type === 'file' && !firstFile.has(e.path)) firstFile.set(e.path, e);
  for (const d of sorted) {
    let dev;
    let root = null;
    for (const x of lockRoots) {
      const prefix = x === '' ? NM : `${x}/${NM}`;
      if (d.dir.startsWith(prefix) && (root === null || x.length > root.length)) root = x;
    }
    const key = root === null ? null : d.dir.slice(root === '' ? 0 : root.length + 1);
    if (root !== null && hidden.get(root)?.has(key)) dev = hidden.get(root).get(key);
    else if (root !== null && rootLock.get(root)?.has(key)) dev = rootLock.get(root).get(key);
    else if (dirs.has(d.location)) dev = devOf.get(d.location) ?? null;
    else {
      const pj = packageJson(d.location);
      if (pj === null) dev = null;
      else if (pj.devDependencies.some((x) => x.name === d.name) && !pj.dependencies.some((x) => x.name === d.name)) dev = true;
      else if (pj.dependencies.some((x) => x.name === d.name) || pj.optionalDependencies.some((x) => x.name === d.name)) dev = false;
      else dev = null;
    }
    devOf.set(d.dir, dev);

    const own = okRead(reads, `${d.dir}/package.json`)?.result ?? null;
    const project = packageJson(projectRoot(d.dir));
    const autoInstalled = project === null ? null
      : !(project.dependencies.some((x) => x.name === d.name) || project.devDependencies.some((x) => x.name === d.name));
    const lowest = firstFile.get(`${d.dir}/package.json`);
    drafts.push({
      pkg: basePackage({
        id: `npm:${d.name}@${d.location}`,
        manager: 'npm',
        name: d.name,
        version: own?.version ?? null,
        location: d.location,
        depends: own ? [...own.dependencies, ...own.optionalDependencies].map((x) => [x.name]) : [],
        autoInstalled,
        dev,
      }),
      paths: [...d.paths],
      dbLayer: lowest?.layer ?? 0,
    });
  }
  return drafts;
}

// ---------------------------------------------------------------- ownership

/**
 * Owner rule. `drafts`: [{ pkg, paths, dbLayer }]; a pkg whose
 * firstLayer is null gets the lowest layer holding one of its paths (else
 * dbLayer) and changedLayers [firstLayer]. Returns the packages sorted by id
 * with allFiles, files and measuredBytes filled in.
 * @returns {{ packages: import('./types.js').Package[], warnings: import('./types.js').Warning[] }}
 */
export function assignOwnership(index, fs, drafts) {
  const files = index.files;
  const claims = new Map();
  drafts.forEach((d, di) => {
    for (const p of d.paths) {
      let a = claims.get(p);
      if (!a) claims.set(p, (a = []));
      if (a[a.length - 1] !== di) a.push(di);
    }
  });
  const low = new Array(drafts.length).fill(Infinity);
  for (const e of files) {
    if (e.type !== 'file') continue;
    const a = claims.get(e.path);
    if (a) for (const di of a) if (e.layer < low[di]) low[di] = e.layer;
  }
  drafts.forEach((d, di) => {
    if (d.pkg.firstLayer === null || d.pkg.firstLayer === undefined) {
      const first = low[di] === Infinity ? (d.dbLayer ?? 0) : low[di];
      d.pkg.firstLayer = first;
      d.pkg.changedLayers = [first];
    }
  });

  const warnings = [];
  const warned = new Set();
  const pick = (a, layer, path) => {
    if (a.length === 1) return a[0];
    const setKey = a.map((di) => drafts[di].pkg.id).sort().join('\n');
    if (!warned.has(setKey)) {
      warned.add(setKey);
      warnings.push(makeWarning(MODULE, 'OWNERSHIP_CONFLICT', 'info',
        `${path} is listed by ${a.length} packages; each copy goes to the one installed most recently at or below its layer.`,
        { path, packageIds: setKey.split('\n') }));
    }
    let best = null;
    let bestAt = -1;
    for (const di of a) {
      let at = -1;
      for (const x of drafts[di].pkg.changedLayers) if (x <= layer && x > at) at = x;
      if (at < 0) continue;
      if (best === null || at > bestAt || (at === bestAt && drafts[di].pkg.id < drafts[best].pkg.id)) {
        best = di;
        bestAt = at;
      }
    }
    if (best !== null) return best;
    for (const di of a) {
      const p = drafts[di].pkg;
      if (best === null || p.firstLayer < drafts[best].pkg.firstLayer
        || (p.firstLayer === drafts[best].pkg.firstLayer && p.id < drafts[best].pkg.id)) best = di;
    }
    return best;
  };

  for (let i = 0; i < files.length; i++) {
    const e = files[i];
    if (e.type === 'dir') continue;
    const a = claims.get(e.path);
    if (!a) continue;
    const pkg = drafts[pick(a, e.layer, e.path)].pkg;
    if (e.type === 'file') pkg.allFiles.push(i);
    if (fs?.visible?.get(e.path) === i) {
      pkg.files.push(i);
      if (e.type === 'file') pkg.measuredBytes += e.size;
    }
  }
  const packages = drafts.map((d) => d.pkg).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return { packages, warnings };
}

// ---------------------------------------------------------------- apt history

/** A change matches a dpkg package by name and compatible architecture. */
export function changeMatches(change, pkg) {
  return change.name === pkg.name
    && (change.arch === pkg.arch || change.arch === null || pkg.arch === null || pkg.arch === 'all');
}

const CHANGE_KINDS = ['install', 'reinstall', 'upgrade', 'downgrade', 'remove', 'purge'];

function aptEvents(reads, packages, warnings) {
  const logs = [];
  for (const [path, r] of reads) {
    const m = /^var\/log\/apt\/history\.log(?:\.(\d+)(?:\.gz)?)?$/.exec(path);
    if (!m || r.result.status !== 'ok' || r.result.format !== 'apt-history') continue;
    logs.push({ rank: m[1] === undefined ? -1 : Number(m[1]), r });
  }
  logs.sort((a, b) => b.rank - a.rank);
  const dpkg = packages.filter((p) => p.manager === 'dpkg');
  const byName = new Map();
  for (const p of dpkg) {
    if (!byName.has(p.name)) byName.set(p.name, []);
    byName.get(p.name).push(p);
  }
  const events = [];
  for (const { r } of logs) {
    for (const ev of r.result.events) {
      const changes = [];
      for (const kind of CHANGE_KINDS) {
        for (const c of ev[kind]) {
          changes.push({ kind, name: c.name, arch: c.arch, version: c.version, fromVersion: c.fromVersion, automatic: c.automatic });
        }
      }
      events.push({
        source: 'apt-history',
        layer: r.captured.layer,
        commandLine: ev.commandLine,
        startDate: ev.startDate,
        installed: changes.filter((c) => c.kind === 'install' || c.kind === 'reinstall').map((c) => c.name),
        removed: changes.filter((c) => c.kind === 'remove' || c.kind === 'purge').map((c) => c.name),
        upgraded: changes.filter((c) => c.kind === 'upgrade' || c.kind === 'downgrade').map((c) => c.name),
        changeLayer: changeLayerOf(changes, byName),
        changes,
      });
    }
  }
  return events;
}

/** The layer a change lands in. */
export function changeLayerOf(changes, byName) {
  for (const c of changes) {
    if (c.kind === 'remove' || c.kind === 'purge') continue;
    for (const p of byName.get(c.name) ?? []) {
      if (!changeMatches(c, p)) continue;
      const layers = p.versions.filter((v) => v.version === c.version && p.changedLayers.includes(v.layer)).map((v) => v.layer);
      if (layers.length > 0) return Math.min(...layers);
    }
  }
  for (const c of changes) {
    if (c.kind !== 'remove' && c.kind !== 'purge') continue;
    for (const p of byName.get(c.name) ?? []) if (changeMatches(c, p) && p.removedLayer !== null) return p.removedLayer;
  }
  return null;
}

/**
 * Whether a package was present before layer `layer`: dpkg — listed in a
 * present state by the nearest summary below the layer (without summaries,
 * by any `versions` entry below it); other managers — never.
 * @param {import('./types.js').Package} pkg
 * @param {number} layer
 * @param {number[]} summaryLayers ascending
 */
export function presentBefore(pkg, layer, summaryLayers) {
  if (pkg.manager !== 'dpkg') return false;
  let prev;
  for (const s of summaryLayers) if (s < layer) prev = s;
  if (summaryLayers.length === 0) return pkg.versions.some((v) => v.layer < layer);
  return prev !== undefined && pkg.versions.some((v) => v.layer === prev);
}
