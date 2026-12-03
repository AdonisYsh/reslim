// junk.js — build junk visible in the final filesystem. Pure and synchronous.
//
// Every visible `file` entry is tested once: the never-junk list first,
// then the table rows in category order; the first match decides. Package
// rows (compiler-toolchain, dev-dependencies, recommends-only) match through the
// file's `certain` owner in the attribution of the layer that stores it.
// Findings are keyed by (category, layer, packageId, partial) and ordered by
// category, layer, packageId (null first), partial (false first); ids J1, J2, …
//
// debug-symbols has two rows: whole files under usr/lib/debug (exact bytes),
// and unstripped ET_EXEC/ET_DYN ELF files, whose bytes are the
// strip range (`bytes` lower bound, `bytesMax` upper bound, `partial` true).
//
// `leaf` (recommends-only only): the package is one no package installed by
// the same RUN or present before it names in a Depends clause.

import { presentBefore } from './packages.js';
import { nameMatcher, pathMatcher } from './path-glob.js';
import { installCommand, runSegments } from './shell-words.js';

export const CATEGORY_ORDER = ['apt-lists', 'apt-cache', 'apk-cache', 'rpm-cache', 'pip-cache', 'npm-cache', 'build-cache', 'pycache',
  'docs', 'man', 'locale', 'headers', 'static-libs', 'compiler-toolchain', 'dev-dependencies', 'recommends-only',
  'jdk-only', 'git-dir', 'debug-symbols', 'source-archives', 'test-dirs', 'logs', 'tmp'];
const CATEGORY_RANK = Object.fromEntries(CATEGORY_ORDER.map((c, i) => [c, i]));

const NEVER = pathMatcher(['usr/lib/locale/**', 'usr/share/zoneinfo/**', 'usr/share/ca-certificates/**', 'etc/**',
  'usr/share/python-wheels/**', '**/ensurepip/_bundled/**', '**/*.jar', '**/*.zip', '**/*.egg-info/**',
  '**/*.dist-info/**', '**/node_modules/**/package.json', 'usr/share/terminfo/**', 'lib/apk/db/**',
  'var/lib/dpkg/**', 'var/lib/apt/extended_states', 'usr/lib/*/gconv/**', 'usr/share/misc/magic*',
  'usr/share/mime/**', 'usr/share/fonts/**', 'lib/modules/**', 'usr/share/common-licenses/**']);

const PATH_ROWS = {
  'apt-lists': pathMatcher(['var/lib/apt/lists/**']),
  'apt-cache': pathMatcher(['var/cache/apt/**']),
  'apk-cache': pathMatcher(['var/cache/apk/**']),
  'rpm-cache': pathMatcher(['var/cache/dnf/**', 'var/cache/yum/**', 'var/cache/libdnf5/**', 'var/cache/zypp/**', 'var/cache/PackageKit/**']),
  'pip-cache': pathMatcher(['**/.cache/pip/**', '**/.cache/uv/**', '**/.cache/pypoetry/**', '**/.cache/pdm/**', '**/.cache/pipx/**', 'tmp/pip-*/**']),
  'npm-cache': pathMatcher(['**/.npm/**', '**/.cache/yarn/**', '**/.yarn/cache/**', '**/.pnpm-store/**',
    '**/.local/share/pnpm/store/**', '**/.cache/pnpm/**', 'tmp/node-compile-cache/**', 'tmp/npm-*/**', 'tmp/yarn-*/**']),
  'build-cache': pathMatcher(['**/.cache/go-build/**', '**/go/pkg/mod/cache/download/**', 'tmp/go-build*/**',
    '**/.cargo/registry/**', '**/.cargo/git/**', '**/.ccache/**', '**/.cache/ccache/**', '**/.gradle/caches/**',
    '**/.gradle/wrapper/dists/**', '**/.composer/cache/**', '**/.cache/composer/**', '**/.m2/repository/**', '**/.m2/wrapper/**']),
  pycache: pathMatcher(['**/__pycache__/**', '**/*.pyc', '**/*.pyo']),
  docs: pathMatcher(['usr/share/doc/**', 'usr/share/doc-base/**', 'usr/share/info/**', 'usr/share/gtk-doc/**',
    'usr/share/lintian/**', 'usr/share/help/**', 'usr/local/share/doc/**', 'usr/local/share/info/**']),
  man: pathMatcher(['usr/share/man/**', 'usr/local/share/man/**', 'usr/local/man/**']),
  locale: pathMatcher(['usr/share/locale/**', 'usr/local/share/locale/**', 'usr/share/i18n/**']),
  headers: pathMatcher(['usr/include/**', 'usr/local/include/**', 'usr/lib/pkgconfig/**', 'usr/lib/*/pkgconfig/**',
    'usr/local/lib/pkgconfig/**', 'usr/share/pkgconfig/**', 'usr/share/aclocal/**', 'usr/lib/*/cmake/**',
    'usr/lib/cmake/**', 'usr/local/lib/cmake/**']),
  'static-libs': pathMatcher(['usr/lib/**/*.a', 'usr/lib/**/*.la', 'usr/local/lib/**/*.a', 'usr/local/lib/**/*.la',
    '**/site-packages/**/*.a', '**/dist-packages/**/*.a']),
  // What a JDK holds and a JRE does not: the modules to link new runtimes from, and javac's symbol table.
  'jdk-only': pathMatcher(['**/jmods/*.jmod', '**/lib/ct.sym', '**/lib/src.zip']),
  'git-dir': pathMatcher(['**/.git/**', '**/.git', '**/.svn/**', '**/.hg/**', '**/.bzr/**']),
  'source-archives': pathMatcher(['**/*.tar', '**/*.tar.gz', '**/*.tgz', '**/*.tar.xz', '**/*.txz', '**/*.tar.bz2',
    '**/*.tbz2', '**/*.tar.zst', '**/*.deb', '**/*.rpm', '**/*.apk', '**/*.whl', '**/*.gem', '**/*.crate']),
  'test-dirs': pathMatcher(['**/site-packages/**/tests/**', '**/site-packages/**/test/**', '**/dist-packages/**/tests/**',
    '**/dist-packages/**/test/**', 'usr/lib/python3*/test/**', 'usr/local/lib/python3*/test/**',
    'usr/lib/python3*/**/idle_test/**', 'usr/local/lib/python3*/**/idle_test/**', '**/node_modules/**/test/**',
    '**/node_modules/**/tests/**', '**/node_modules/**/__tests__/**', '**/node_modules/**/*.test.js',
    '**/node_modules/**/*.spec.js', 'usr/lib/ruby/gems/*/gems/*/test/**', 'usr/lib/ruby/gems/*/gems/*/spec/**']),
  logs: pathMatcher(['var/log/**']),
  tmp: pathMatcher(['tmp/**', 'var/tmp/**']),
};

const TOOLCHAIN_DPKG = nameMatcher(['gcc', 'gcc-[0-9]*', 'g++', 'g++-[0-9]*', 'cpp', 'cpp-[0-9]*', 'gcc-*-linux-gnu*',
  'g++-*-linux-gnu*', 'cpp-*-linux-gnu*', 'gfortran*', 'binutils', 'binutils-*', 'libbinutils', 'libctf0',
  'libctf-nobfd0', 'libgprofng0', 'libsframe1', 'make', 'make-guile', 'dpkg-dev', 'libdpkg-perl', 'build-essential',
  'libc6-dev', 'libc-dev-bin', 'linux-libc-dev', 'libgcc-*-dev', 'libstdc++-*-dev', 'libasan*', 'libtsan*',
  'libubsan*', 'liblsan*', 'libhwasan*', 'libisl*', 'libmpc*', 'libmpfr*', 'libcc1-*', 'patch', 'fakeroot',
  'libfakeroot', 'rpcsvc-proto', 'autoconf', 'automake', 'autotools-dev', 'libtool', 'cmake', 'cmake-data',
  'ninja-build', 'meson', 'pkg-config', 'pkgconf', 'pkgconf-bin', 'libpkgconf3', 'clang', 'clang-*', 'llvm', 'llvm-*',
  'lld', 'lld-*', 'rustc', 'cargo', 'golang', 'golang-*', 'bison', 'flex', 'm4', '*-dev']);
const TOOLCHAIN_APK = nameMatcher(['build-base', 'gcc', 'g++', 'musl-dev', 'libc-dev', 'make', 'binutils', 'cmake',
  'pkgconf', 'pkgconfig', 'clang*', 'llvm*', 'lld*', 'go', 'rust', 'cargo', 'linux-headers', 'patch', 'autoconf',
  'automake', 'libtool', 'm4', 'bison', 'flex', '*-dev']);
const TOOLCHAIN_PATHS = pathMatcher(['usr/local/go/**', 'usr/local/rustup/**', 'usr/local/cargo/**', 'usr/lib/gcc/**',
  'usr/libexec/gcc/**', 'usr/lib/go-*/**']);
const DEBUG_FILES = pathMatcher(['usr/lib/debug/**']);
// The system's program and library directories (/bin, /sbin, /lib*, /usr/bin, /usr/sbin, /usr/lib*):
// a binary there is a package's unless the attribution shows the RUN itself wrote it (BUILT_RULES).
// Stripping a package's file breaks its checksums and the next upgrade puts the symbols back; and
// when the layer's package database gives no certain owner, a package's file looks like any other.
const SYSTEM_BINARY_DIRS = /^(?:usr\/)?(?:s?bin|lib[^/]*)\//;
// What a build tool downloaded for itself is not a binary the RUN built.
const TOOL_CACHES = /(?:^|\/)(?:\.gradle|\.m2|\.cache|\.cargo\/registry|go\/pkg\/mod)\//;
// Attribution rules (engine/attribute.js) that name a file a command of the RUN built: a compiler's
// or linker's -o, and `make install`.
const BUILT_RULES = new Set(['output-flag', 'make-install']);
// The gcc front ends of other languages: their packages hold compilers under usr/lib/gcc.
const GCC_FRONT_ENDS = nameMatcher(['gccgo-*', 'gobjc-*', 'gobjc++-*', 'gnat-*', 'gdc-*', 'gm2-*']);

/** True for a dpkg package name remove-compilers may purge: a toolchain package, or a gcc front end. */
export function toolchainDpkgName(name) {
  return TOOLCHAIN_DPKG(name) || GCC_FRONT_ENDS(name);
}
const DEBUG_NAME = /^(?:\.debug|\.zdebug|\.gnu\.debuglto_)/;

/**
 * The strippable-bytes range of one ELF file.
 * @param {import('./types.js').ElfInfo} elf
 * @param {number} fileSize
 * @returns {{ bytes: number, bytesMax: number }}
 */
export function stripRange(elf, fileSize) {
  const sections = elf.sections;
  const linked = new Set(sections.filter((s) => s.type === 2).map((s) => s.link));
  let symbols = 0;
  let allocated = 0;
  sections.forEach((s, i) => {
    if (i !== elf.shstrndx && s.type !== 8 && (s.type === 2 || (s.type === 3 && linked.has(i)))) symbols += s.size;
    if (s.type !== 0 && s.type !== 8 && (s.flags & 0x2)) allocated += s.size;
  });
  const rewrite = (sections[elf.shstrndx]?.size ?? 0) + sections.length * (elf.class === 64 ? 64 : 40);
  return { bytes: Math.max(0, symbols - rewrite), bytesMax: fileSize - allocated };
}

/** An unstripped executable or shared library with a positive range, or null. */
function unstrippedRange(e) {
  const elf = e.elf;
  if (!elf || elf.truncated || (elf.type !== 2 && elf.type !== 3)) return null;
  const unstripped = elf.sections.some((s) => s.type === 2)
    || (elf.namesKnown && elf.sections.some((s) => DEBUG_NAME.test(s.name ?? '')));
  if (!unstripped) return null;
  const range = stripRange(elf, e.size);
  return range.bytesMax > 0 ? range : null;
}

/**
 * @param {{ index: import('./types.js').ImageIndex, fs: import('./types.js').ResolvedFs,
 *           packages: import('./types.js').PackageInventory, attribution: import('./types.js').Attribution,
 *           model?: import('./types.js').DockerfileModel|null }} ctx
 * @returns {import('./types.js').JunkFinding[]}
 */
export function classifyJunk(ctx) {
  const { index, fs, attribution } = ctx;
  const files = index.files;
  const pkgs = ctx.packages?.packages ?? [];
  const pkgById = new Map(pkgs.map((p) => [p.id, p]));
  const owner = new Map();
  const built = new Set();
  const instructionOf = new Map();
  for (const la of attribution?.layers ?? []) {
    instructionOf.set(la.layer, la.instruction);
    for (const g of la.groups) {
      if (g.owner.kind === 'path-heuristic' && BUILT_RULES.has(g.owner.rule) && g.confidence !== 'weak') {
        for (const f of g.files) built.add(f);
      }
      if (g.confidence !== 'certain' || g.owner.kind !== 'package') continue;
      for (const f of g.files) owner.set(f, g.owner.packageId);
    }
  }
  const recommends = recommendsOnlySets(ctx, pkgs);

  const classify = (path, e, i) => {
    for (const category of CATEGORY_ORDER) {
      const row = PATH_ROWS[category];
      if (row) {
        if (!row(path)) continue;
        return { category, packageId: null };
      }
      const pid = owner.get(i) ?? null;
      const pkg = pid === null ? null : pkgById.get(pid);
      if (category === 'compiler-toolchain') {
        if (pkg && ((pkg.manager === 'dpkg' && TOOLCHAIN_DPKG(pkg.name)) || (pkg.manager === 'apk' && TOOLCHAIN_APK(pkg.name)))) {
          return { category, packageId: pid };
        }
        if (TOOLCHAIN_PATHS(path)) return { category, packageId: pid };
      } else if (category === 'dev-dependencies') {
        if (pkg && (pkg.manager === 'npm' || pkg.manager === 'pip') && pkg.dev === true) return { category, packageId: pid };
      } else if (category === 'recommends-only') {
        const set = recommends.get(e.layer);
        if (pkg && pkg.manager === 'dpkg' && set?.R.has(pid)) return { category, packageId: pid, leaf: set.leaf.has(pid) };
      } else if (category === 'debug-symbols') {
        if (DEBUG_FILES(path)) return { category, packageId: null };
        // A binary a package manager installed is the distribution's to strip: the next upgrade
        // would put the symbols back, and the package's checksums no longer match meanwhile.
        if (pkg && ['dpkg', 'apk', 'rpm'].includes(pkg.manager)) continue;
        if ((SYSTEM_BINARY_DIRS.test(path) || TOOL_CACHES.test(path)) && !built.has(i)) continue;
        const range = unstrippedRange(e);
        if (range) return { category, packageId: null, range };
      }
    }
    return null;
  };
  // A development package leaves as a whole: its package.json or dist-info (never junk on
  // their own) and, for pip, its bytecode and static libraries, which other rows would take.
  const categoryOf = (path, e, i) => {
    const pid = owner.get(i) ?? null;
    const pkg = pid === null ? null : pkgById.get(pid);
    if (pkg && pkg.dev === true && (pkg.manager === 'pip' || (pkg.manager === 'npm' && NEVER(path)))) {
      return { category: 'dev-dependencies', packageId: pid };
    }
    return NEVER(path) ? null : classify(path, e, i);
  };

  // The visible hard links to each file. Its bytes leave the image only when every name for
  // them does: a cache whose files are also linked into site-packages or node_modules (uv,
  // pnpm) frees nothing when the cache directory is removed.
  const linksOf = new Map();
  for (const g of fs.hardlinks ?? []) {
    linksOf.set(g.target, g.links.filter((l) => fs.visible.get(files[l].path) === l));
  }
  const buckets = new Map();
  const bucketOf = new Map();
  for (const [path, i] of fs.visible) {
    const e = files[i];
    if (e.type !== 'file') continue;
    const hit = categoryOf(path, e, i);
    if (hit === null) continue;
    const { category } = hit;
    if ((linksOf.get(i) ?? []).some((l) => categoryOf(files[l].path, e, l)?.category !== category)) continue;
    const partial = hit.range !== undefined;
    const key = JSON.stringify([hit.category, e.layer, hit.packageId, partial]);
    let b = buckets.get(key);
    if (!b) {
      b = {
        id: '',
        category: hit.category,
        bytes: 0,
        bytesMax: partial ? 0 : null,
        partial,
        files: [],
        layers: [e.layer],
        instruction: instructionOf.get(e.layer) ?? null,
        packageId: hit.packageId,
        leaf: hit.category === 'recommends-only' ? hit.leaf : null,
      };
      buckets.set(key, b);
    }
    if (partial) {
      b.bytes += hit.range.bytes;
      b.bytesMax += hit.range.bytesMax;
    } else {
      b.bytes += e.size;
    }
    b.files.push(i);
    bucketOf.set(i, b);
  }
  for (const g of fs.hardlinks ?? []) {
    const b = bucketOf.get(g.target);
    if (!b) continue;
    for (const l of g.links) if (fs.visible.get(files[l].path) === l) b.files.push(l);
  }

  const out = [...buckets.values()].sort((a, b) => CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category]
    || a.layers[0] - b.layers[0]
    || (a.packageId === null ? -1 : 0) - (b.packageId === null ? -1 : 0)
    || (a.packageId !== null && b.packageId !== null && a.packageId !== b.packageId ? (a.packageId < b.packageId ? -1 : 1) : 0)
    || Number(a.partial) - Number(b.partial));
  out.forEach((f, n) => {
    f.id = `J${n + 1}`;
    f.files.sort((a, b) => a - b);
  });
  return out;
}

/** Per RUN layer, the packages --no-install-recommends would have left out. */
function recommendsOnlySets(ctx, pkgs) {
  const out = new Map();
  const model = ctx.model ?? null;
  if (model === null) return out;
  const summaryLayers = (ctx.index.dpkgSummaries ?? []).map((s) => s.layer).sort((a, b) => a - b);
  const dpkg = pkgs.filter((p) => p.manager === 'dpkg');
  for (const la of ctx.attribution?.layers ?? []) {
    if (la.instruction === null) continue;
    const ins = model.instructions[la.instruction];
    if (!ins || ins.keyword !== 'RUN') continue;
    const L = la.layer;
    const apt = [];
    for (const s of runSegments(ins)) {
      for (const an of s.pipeline) {
        const ic = installCommand(an);
        if (ic !== null && ic.manager === 'dpkg') apt.push(ic);
      }
    }
    if (!apt.some((ic) => !ic.noInstallRecommends)) continue;
    const S = dpkg.filter((p) => p.changedLayers.includes(L) && p.firstLayer === L);
    if (S.length === 0) continue;
    const B = dpkg.filter((p) => presentBefore(p, L, summaryLayers));
    const inB = new Set();
    for (const p of B) {
      inB.add(p.name);
      for (const v of p.provides) inB.add(v);
    }
    const byName = new Map();
    const byProvides = new Map();
    for (const p of S) {
      if (!byName.has(p.name)) byName.set(p.name, []);
      byName.get(p.name).push(p);
      for (const v of p.provides) {
        if (!byProvides.has(v)) byProvides.set(v, []);
        byProvides.get(v).push(p);
      }
    }
    const named = new Set(apt.flatMap((ic) => ic.named));
    const closure = new Set();
    const queue = [];
    for (const p of S) {
      if (named.has(p.name)) {
        closure.add(p.id);
        queue.push(p);
      }
    }
    while (queue.length > 0) {
      const p = queue.shift();
      for (const clause of p.depends) {
        if (clause.some((alt) => inB.has(alt))) continue;
        for (const alt of clause) {
          for (const t of byName.get(alt) ?? byProvides.get(alt) ?? []) {
            if (closure.has(t.id)) continue;
            closure.add(t.id);
            queue.push(t);
          }
        }
      }
    }
    const R = S.filter((p) => !closure.has(p.id));
    if (R.length === 0) continue;
    const mentioned = new Set();
    for (const p of [...S, ...B]) for (const clause of p.depends) for (const alt of clause) mentioned.add(alt);
    const leaf = R.filter((p) => !mentioned.has(p.name) && !p.provides.some((v) => mentioned.has(v)));
    out.set(L, { R: new Set(R.map((p) => p.id)), leaf: new Set(leaf.map((p) => p.id)) });
  }
  return out;
}
