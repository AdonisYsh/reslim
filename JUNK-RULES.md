# JUNK-RULES.md — the build-junk classifier

Companion to `CONTRACTS.md` §2.8 (`JunkFinding`) and `ATTRIBUTION-SPEC.md`.
Input: `ImageIndex`, `ResolvedFs`, `PackageInventory`, `Attribution`. Output:
`JunkFinding[]`. Junk is **visible** bytes (CONTRACTS §3 rule 6): a file
that the final filesystem shows and that no process needs at run time. Waste
(hidden bytes) is never junk, and junk is never waste.

## 1. Rules of the table

- A visible `file` entry that matches §5 is never junk. Any other visible
  `file` entry is tested against the rows in **category order** (the order
  of §3, which is CONTRACTS §2.8's list with `build-cache` and
  `recommends-only` added, see §6); the first row whose pattern matches
  decides the category. A file is in at most one category.
- Patterns are over normalized paths. `*` = one segment (or, inside a file
  name, any run of characters), `**` = zero or more segments, `**/` at the
  start = the pattern may begin at the root or after any directory. A
  pattern ending in `/**` matches every file under that directory. Patterns
  without `**/` are anchored at the root. `name*` is a prefix.
- Package rows match by **owner**: the package of the `certain` group that
  holds the file in the layer storing the visible entry (ATTRIBUTION-SPEC §3).
  Names match the listed globs against `Package.name` (`gcc-14` for
  `dpkg:gcc-14:amd64`); `*` matches any run of characters.
- **Bytes** = Σ `size` of the matched `file` entries. A hard-link group counts
  once, at its target: a `hardlink` entry matches only as a member of a
  finding whose target also matched, and contributes 0.
- **Tier** is the removal risk of the row's files *when they are stored in
  a user layer*: tier 1 changes nothing a process can observe at run time,
  tier 2 probably nothing but is worth a test, tier 3 can break a later
  build step or the app. Files stored in a **base layer** cannot be removed
  in place at all: deleting them in a user layer adds whiteouts and keeps
  the bytes. Only a base swap or a multi-stage split removes base junk. The
  classifier still lists it (junk is a fact about the final filesystem); the
  rules in `RULES-CATALOGUE.md` decide what is claimable.
- **Findings**: one per (`category`, `layer`, `packageId`, `partial`), where
  `layer` is the layer storing the visible entry and `packageId` is the
  file's owner (as above) for rows 13–15, null for every other row (and for
  a row-13 path match on a file no package owns). Order:
  category order, then `layer`, then `packageId` ascending (null first),
  then `partial` false before true. `id` = `J` + 1-based position. `files`
  ascending; `layers` = `[layer]`; `instruction` = the layer's instruction
  through `Alignment.pairs` when the pair is `normalized`/`positional` and
  the status is `aligned`/`partial`, else null. `bytesMax` null and
  `partial` false except for the ELF row of `debug-symbols`.

## 2. Table

Ecosystem: `deb` (dpkg/apt), `apk`, `py` (pip, Python), `node` (npm, yarn,
pnpm), `go`, `rust`, `jvm`, `php`, `ruby`, `c` (compilers), `any`.

| # | Path pattern or owner | Category | Eco | Tier | Breakage if removed (one line) |
|---|---|---|---|---|---|
| 1 | `var/lib/apt/lists/**` | `apt-lists` | deb | 1 | None at run time; a later `apt-get install` in the image must `apt-get update` first. |
| 2 | `var/cache/apt/**` (`archives/*.deb`, `pkgcache.bin`, `srcpkgcache.bin`) | `apt-cache` | deb | 1 | None; apt regenerates the caches on its next run. |
| 3 | `var/cache/apk/**`, `etc/apk/cache/**` | `apk-cache` | apk | 1 | None; the next `apk add` re-downloads the index. |
| 4 | `**/.cache/pip/**`, `**/.cache/uv/**`, `**/.cache/pypoetry/**`, `**/.cache/pipx/**`, `tmp/pip-*/**` | `pip-cache` | py | 1 | None; the next `pip install` re-downloads or rebuilds wheels. |
| 5 | `**/.npm/**`, `**/.cache/yarn/**`, `**/.yarn/cache/**`, `**/.pnpm-store/**`, `**/.local/share/pnpm/store/**`, `**/.cache/node/**`, `tmp/node-compile-cache/**`, `tmp/npm-*/**`, `tmp/yarn-*/**` | `npm-cache` | node | 1 | None; the next install re-downloads, and Node rebuilds its compile cache on first run. |
| 6 | `**/.cache/go-build/**`, `**/go/pkg/mod/cache/download/**`, `tmp/go-build*/**`, `**/.cargo/registry/**`, `**/.cargo/git/**`, `**/.ccache/**`, `**/.cache/ccache/**`, `**/.gradle/caches/**`, `**/.gradle/wrapper/dists/**`, `**/.composer/cache/**`, `**/.cache/composer/**`, `**/.m2/repository/**` | `build-cache` | go, rust, c, jvm, php | 1 | None at run time; a later build step in the image re-fetches or recompiles. UNCERTAIN for `.m2/repository`: an app launched through `mvn exec` reads it. |
| 7 | `**/__pycache__/**`, `**/*.pyc`, `**/*.pyo` | `pycache` | py | 2 | Python recompiles each imported module at start; where the directory is not writable (read-only root, non-root user) every start pays the compile. |
| 8 | `usr/share/doc/**`, `usr/share/doc-base/**`, `usr/share/info/**`, `usr/share/gtk-doc/**`, `usr/share/lintian/**`, `usr/share/help/**`, `usr/local/share/doc/**`, `usr/local/share/info/**` | `docs` | deb, apk, any | 2 | `usr/share/doc/*/copyright` is what licence compliance reads; keep those files or the licences they name. |
| 9 | `usr/share/man/**`, `usr/local/share/man/**`, `usr/local/man/**` | `man` | deb, apk, any | 2 | `man` shows nothing; nothing else reads them. |
| 10 | `usr/share/locale/**`, `usr/local/share/locale/**`, `usr/share/i18n/**` | `locale` | deb, apk, any | 2 | Translated messages disappear (programs fall back to English); `locale-gen` cannot build new locales without `i18n`. |
| 11 | `usr/include/**`, `usr/local/include/**`, `usr/lib/pkgconfig/**`, `usr/lib/*/pkgconfig/**`, `usr/local/lib/pkgconfig/**`, `usr/share/pkgconfig/**`, `usr/share/aclocal/**`, `usr/lib/*/cmake/**`, `usr/lib/cmake/**`, `usr/local/lib/cmake/**` | `headers` | c, deb, apk | 3 | Anything that compiles inside the image later (pip building a C extension, node-gyp, a JIT that includes headers) fails. |
| 12 | `usr/lib/**/*.a`, `usr/lib/**/*.la`, `usr/local/lib/**/*.a`, `usr/local/lib/**/*.la`, `**/site-packages/**/*.a`, `**/dist-packages/**/*.a` | `static-libs` | c, py | 3 | Linking inside the image later fails; nothing loads a `.a` at run time. |
| 13 | **dpkg packages** named `gcc`, `gcc-[0-9]*`, `g++`, `g++-[0-9]*`, `cpp`, `cpp-[0-9]*`, `gcc-*-linux-gnu*`, `g++-*-linux-gnu*`, `cpp-*-linux-gnu*`, `gfortran*`, `binutils`, `binutils-*`, `libbinutils`, `libctf0`, `libctf-nobfd0`, `libgprofng0`, `libsframe1`, `make`, `make-guile`, `dpkg-dev`, `libdpkg-perl`, `build-essential`, `libc6-dev`, `libc-dev-bin`, `linux-libc-dev`, `libgcc-*-dev`, `libstdc++-*-dev`, `libasan*`, `libtsan*`, `libubsan*`, `liblsan*`, `libhwasan*`, `libisl*`, `libmpc*`, `libmpfr*`, `libcc1-*`, `patch`, `fakeroot`, `libfakeroot`, `rpcsvc-proto`, `autoconf`, `automake`, `autotools-dev`, `libtool`, `cmake`, `cmake-data`, `ninja-build`, `meson`, `pkg-config`, `pkgconf`, `pkgconf-bin`, `libpkgconf3`, `clang`, `clang-*`, `llvm`, `llvm-*`, `lld`, `lld-*`, `rustc`, `cargo`, `golang`, `golang-*`, `bison`, `flex`, `m4`, `*-dev`; **apk packages** named `build-base`, `gcc`, `g++`, `musl-dev`, `libc-dev`, `make`, `binutils`, `cmake`, `pkgconf`, `pkgconfig`, `clang*`, `llvm*`, `lld*`, `go`, `rust`, `cargo`, `linux-headers`, `patch`, `autoconf`, `automake`, `libtool`, `m4`, `bison`, `flex`, `*-dev`; **paths** `usr/local/go/**`, `usr/local/rustup/**`, `usr/local/cargo/**`, `usr/lib/gcc/**`, `usr/libexec/gcc/**`, `usr/lib/go-*/**` | `compiler-toolchain` | c, go, rust, deb, apk | 3 | A later RUN or first-run step that compiles (pip C extensions, node-gyp, numba and other JITs) fails; some packages compile at install time. |
| 14 | **npm packages** with `dev === true` (ATTRIBUTION-SPEC §2.4) | `dev-dependencies` | node | 2 | Build scripts in the same or a later RUN (`npm run build`, `tsc`) need them; prune after building instead of omitting. |
| 15 | **dpkg packages** in the recommends-only set of a layer (§4) | `recommends-only` | deb | 2 | `curl` and `git` lose `ca-certificates` (HTTPS fails); `git` loses `ssh-client`; `gcc` loses `libc6-dev` unless it is named. |
| 16 | `**/.git/**`, `**/.git` (a file: worktree pointer), `**/.svn/**`, `**/.hg/**`, `**/.bzr/**` | `git-dir` | any | 1 | An app that reads git metadata at run time (`git describe` for a version stamp) fails; pass the revision as a build ARG instead. |
| 17 | `usr/lib/debug/**`, `usr/lib/debug/.build-id/**` (whole files, `partial` false) | `debug-symbols` | deb | 2 | Debuggers and crash tools lose the separate symbols; nothing else reads them. |
| 18 | **ELF rule**: a visible `file` with `elf` non-null, `elf.truncated` false, `elf.type` 2 (ET_EXEC) or 3 (ET_DYN), that has a section with `type === 2` (SHT_SYMTAB) or (`namesKnown` and a section whose `name` starts with `.debug`, `.zdebug` or `.gnu.debuglto_`), and whose CONTRACTS §2.8 upper bound is above 0. `bytes`/`bytesMax` = the §2.8 range summed, `partial` true. ET_REL objects (`.o`, `.ko`) never match: stripping them breaks linking. | `debug-symbols` | c, go, rust, any | 2 | Stack traces lose symbol names; Go panic traces keep function names (`pclntab` is allocated, not stripped); profilers and debuggers need the symbols. |
| 19 | `**/*.tar`, `**/*.tar.gz`, `**/*.tgz`, `**/*.tar.xz`, `**/*.txz`, `**/*.tar.bz2`, `**/*.tbz2`, `**/*.tar.zst`, `**/*.deb`, `**/*.rpm`, `**/*.apk`, `**/*.whl`, `**/*.gem`, `**/*.crate`; never `**/*.zip` or `**/*.jar` (data and runtime formats). Source trees (`usr/src/**`) are not matched: `/usr/src/app` is a common application directory (fixture `b`). | `source-archives` | any | 2 | An archive the app extracts or serves at run time vanishes; check that nothing reads it. |
| 20 | `**/site-packages/**/tests/**`, `**/site-packages/**/test/**`, `**/dist-packages/**/tests/**`, `**/dist-packages/**/test/**`, `usr/lib/python3*/test/**`, `usr/local/lib/python3*/test/**`, `usr/lib/python3*/**/idle_test/**`, `usr/local/lib/python3*/**/idle_test/**`, `**/node_modules/**/test/**`, `**/node_modules/**/tests/**`, `**/node_modules/**/__tests__/**`, `**/node_modules/**/*.test.js`, `**/node_modules/**/*.spec.js`, `usr/lib/ruby/gems/*/gems/*/test/**`, `usr/lib/ruby/gems/*/gems/*/spec/**` | `test-dirs` | py, node, ruby | 2 | A package importing its own test helpers at run time (pytest plugins) breaks; `numpy.testing` is not under `tests/` and stays. Remove per package after checking. |
| 21 | `var/log/**` | `logs` | any | 1 | Nothing reads old logs; `var/log/apt/history.log` is this tool's own evidence for per-command attribution, so remove it last in the RUN. |
| 22 | `tmp/**`, `var/tmp/**` | `tmp` | any | 1 | A file the app expects under `/tmp` at start (rare: pre-seeded sockets, seed data) vanishes; the directories themselves are 0 bytes. |

Rows 13–15 are package rows; they run after every path row above them, so
a compiler package's manual pages are `man`, its docs `docs`, its headers
`headers`. Their findings therefore hold the package's remaining files only.
That is what keeps categories disjoint and lets `RULES-CATALOGUE.md` sum
claims without double counting.

## 3. Category order (binding)

`apt-lists`, `apt-cache`, `apk-cache`, `pip-cache`, `npm-cache`,
`build-cache`, `pycache`, `docs`, `man`, `locale`, `headers`, `static-libs`,
`compiler-toolchain`, `dev-dependencies`, `recommends-only`, `git-dir`,
`debug-symbols`, `source-archives`, `test-dirs`, `logs`, `tmp`.

## 4. The recommends-only set (row 15)

Computed per layer `L` whose instruction is a RUN (`aligned`/`partial`
only) with at least one apt install command (ATTRIBUTION-SPEC §3.4 step 1,
manager dpkg) that has neither `--no-install-recommends` nor an
`-o`/`--option` word setting `APT::Install-Recommends` to `false`/`0`/`no`.

- `S` = dpkg packages with `L ∈ changedLayers` whose `firstLayer === L`
  (upgrades are not recommends).
- `Q` = the named packages of every apt install command of the RUN
  (§3.4 step 2) that are in `S`.
- `B` = dpkg packages listed in a present state by the nearest summary
  below `L`.
- `C` = closure of `Q` over `depends` (Depends and Pre-Depends), walking
  only through packages of `S`. A clause is **satisfied by B** when one of
  its alternatives names a package of `B` or a name some package of `B`
  provides; such a clause adds nothing. Any other clause adds, for each
  alternative, the packages of `S` with that name, or, when `S` has none,
  the packages of `S` that provide it. The result does not depend on the
  walk order. Version constraints are ignored.
- `R` = `S \ C`: installed by this RUN, requested by nobody, reachable from
  nothing requested. These are the packages `--no-install-recommends` would
  have left out.
- `Rleaf` = the members of `R` that no package of `S ∪ B` names in any
  `depends` clause (by name or through `provides`). Nothing could have
  pulled them but a Recommends.

The classifier emits one `recommends-only` finding per package of `R` (its
files stored in `L` that no earlier row took; `packageId` set). The `Rleaf`
subset is recorded in the finding as `leaf: true` (a new field, §6) for the
range in `RULES-CATALOGUE.md`.

UNCERTAIN: `Provides` on packages installed before `L` are read from the
same retained status, so virtual packages provided by the base resolve;
diversions and `Breaks`/`Conflicts` do not affect membership.

## 5. Never junk (listed so nobody adds them)

Checked before the table; a match here ends the test.

`usr/lib/locale/**` (locale-archive; any non-C `LANG` needs it),
`usr/share/zoneinfo/**`, `usr/share/ca-certificates/**`, `etc/**`,
`usr/share/python-wheels/**` and `**/ensurepip/_bundled/**` (pip and venv
need them), `**/*.jar`, `**/*.zip`, `**/*.egg-info/**`, `**/*.dist-info/**`,
`**/node_modules/**/package.json`, `usr/share/terminfo/**`,
`lib/apk/db/**` (its `scripts.tar.gz` is apk's own database),
`var/lib/dpkg/**` (the package manager needs it),
`var/lib/apt/extended_states`, `usr/lib/*/gconv/**`,
`usr/share/misc/magic*`, `usr/share/mime/**`, `usr/share/fonts/**`,
`lib/modules/**`, `usr/share/common-licenses/**`.

One exception: a file owned by an npm package with `dev: true` is
`dev-dependencies` even when it matches this list (its own `package.json`),
because the package leaves as a whole.

## 6. Deltas to CONTRACTS.md

1. §2.8 `JunkCategory` gains `'build-cache'` (after `npm-cache`) and
   `'recommends-only'` (after `dev-dependencies`).
2. §2.8 `JunkFinding` gains `leaf: boolean|null` (recommends-only only,
   §4) and the grouping key is (category, layer, packageId, partial);
   `layers` therefore always has one element.
3. §2.8 "exact path lists per category live in `RULES-CATALOGUE.md`" now
   reads "in `JUNK-RULES.md`".
4. The ELF row restricts `debug-symbols` to ET_EXEC and ET_DYN files.
