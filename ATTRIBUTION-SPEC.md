# ATTRIBUTION-SPEC.md — how every stored byte gets an owner

Companion to `CONTRACTS.md` §2.6 (`PackageInventory`) and §2.7
(`Attribution`). Input: `ImageIndex`, `ResolvedFs`, `Alignment`,
`DockerfileModel | null`, `PackageInventory`. Output: `Attribution`. Two
implementations of this file must produce identical groups. Where this file is
stricter than `CONTRACTS.md`, this file wins; §9 lists the deltas. The
build-junk classifier is specified in `JUNK-RULES.md`.

The unit of attribution is the **stored byte**: every `file` entry of every
layer, visible or later hidden (CONTRACTS §3 rule 6). Attribution never reads
visibility; waste and junk do. Every number here is either read from a package
database, read from the command text, or reported as unattributed. Nothing is
split proportionally, ever.

Terms: *layer L*, *entry* = `FileEntry`, *instruction* = the `Instruction`
that `Alignment.pairs` gives for the layer, *RUN* = a paired instruction whose
keyword is `RUN`, *command* = a `ShellCommand` of that RUN, *owned path* = a
path a package database lists. Paths are normalized as in CONTRACTS. `P`
under `D` means `P` starts with `D + '/'`; every path is under `''`.

## 1. Confidence levels

| Level | Meaning (binding) | Produced by |
|---|---|---|
| `certain` | A package database lists the path. | §3 |
| `probable` | The path is a write target that appears in the command text, the layer is a COPY/ADD, or the path is a known side effect of the command's program or of the package's maintainer script. | §4, §5 |
| `weak` | Two `probable` claims from different commands collided and a tiebreaker (§6) chose one. | §6 |
| `none` | No owner. Not a group; reported as `unattributedBytes` and `unattributedTop` (§7). | §7 |

A group's confidence is about its **owner**, never about its `command`. A
`certain` package group whose command label came from an order heuristic is
still `certain`; the label's quality is `commandEvidence`.

## 2. The package inventory this file relies on

`packages.js` builds `PackageInventory` before attribution runs. The fields
below are what attribution reads; the deltas to CONTRACTS §2.6 are in §9.

### 2.1 dpkg

- One `Package` per (`name`, `arch`) that any `DpkgStatusSummary` lists with a
  state other than `not-installed`. `id` = `dpkg:<name>:<arch>`, or
  `dpkg:<name>` when `arch` is null.
- `changedLayers` = every layer whose summary lists the package in a present
  state while the previous summary (the nearest lower layer that has one) did
  not list it in a present state, or listed another `version`.
  `firstLayer` = `changedLayers[0]`, `firstLayerBasis` = `'db-diff'`.
- `removedLayer` = the smallest layer above `firstLayer` whose summary omits
  the package or lists it as `not-installed` or `config-files`; null when none.
  A later re-install adds to `changedLayers` again; `removedLayer` keeps the
  first removal.
- `versions` = `[{ layer, version }]` for every summary that lists it in a
  present state (anything but `not-installed` and `config-files`), in layer
  order (used for the apt-log mapping, §3.3).
- Owned paths: the `.list` file `var/lib/dpkg/info/<listName>.list`, where
  `listName` follows the retained `status` (`name:arch` for `Multi-Arch: same`,
  else `name`). When the retained `status` is `Unparseable` or does not list
  the package (it was removed in a later layer), both spellings are tried,
  `name:arch` first. The `.list` reader gives paths verbatim; lines naming
  directories own nothing (§3.1). A missing or `Unparseable` `.list` leaves
  the package with no paths, warning `PACKAGE_FILES_UNKNOWN` (details
  `{ packageId, reason }`).
- `depends` (Depends followed by Pre-Depends) and `recommends`: clauses, each
  a list of alternative package names (`string[][]`, relation arch and
  version dropped). `provides`: the names of its Provides field
  (`string[]`). All from the retained highest-layer `status`; empty when that
  status is `Unparseable` or does not list the package.
- `declaredBytes` = `installedSizeKb × 1024`, labelled by the reader as KiB
  rounded by dpkg; never presented as exact.
- `autoInstalled`: `true`/`false` from the apt history `Install:` entry that
  names the package with the same version (`automatic` flag); null without one.

### 2.2 apk

- One `Package` per record of the retained `lib/apk/db/installed`.
  `id` = `apk:<name>`. Owned paths = `files` (F + '/' + R). `declaredBytes` =
  `I`. `depends` = one single-name clause per `D` atom, with the version
  operator and everything after it removed (`!conflict` atoms are dropped);
  `provides` = the `p` atoms the same way. `autoInstalled` = the name is not
  in `etc/apk/world`; null when `world` is absent or `Unparseable`.
- `firstLayer` = the lowest layer holding a `file` entry at one of its owned
  paths (`'owned-files'`); `changedLayers` = `[firstLayer]`; packages with no
  such entry get `firstLayer` = the layer of the retained database.
  `removedLayer` null.

### 2.3 pip

- One `Package` per retained `RECORD`. `id` = `pip:<normalizedName>@<location>`.
  Owned paths = the `resolved` paths of its rows, including `__pycache__`
  rows (pip writes them into RECORD). `firstLayer` by `'owned-files'`,
  `changedLayers` = `[firstLayer]`, `declaredBytes` null, `depends` empty,
  `autoInstalled` null, `dev` null.

### 2.4 npm

- One `Package` per **directory** `…/node_modules/<name>` or
  `…/node_modules/@<scope>/<name>` that holds an entry `package.json` in any
  layer. `id` = `npm:<name>@<location>` where `location` is the path of the
  `node_modules` directory's parent (`''` for the root; `usr/src/app` for
  `usr/src/app/node_modules/express`). The directory is the ownership
  evidence; the captured `package.json` bytes only add `version` and the
  dependency lists, and their absence (fixtures without captured bytes,
  `Unparseable`) leaves those null/empty.
- Owned paths: every path under the package directory, excluding paths under
  any deeper `node_modules/` segment (those belong to the nested package).
- `dev` per CONTRACTS decision 7, in order: the nearest `<location>/node_modules/.package-lock.json`
  entry for `node_modules/<name>` with `dev: true`; else `<location>/package-lock.json`
  `packages` entry with `dev: true`; else membership of `<location>/package.json`
  `devDependencies` and not `dependencies`. Any `Unparseable` step is skipped.
  No evidence at all → null. Nested packages (`node_modules/a/node_modules/b`)
  inherit their parent's `dev` when no lockfile entry names them.
- `firstLayer` by `'owned-files'`. `autoInstalled` = not in the root
  `package.json` `dependencies`/`devDependencies`; null without one.

### 2.5 Install events

One `InstallEvent` per `AptEvent` of every retained apt history log
(rotations oldest → newest, the highest number first, then `history.log`; a
rotation that is still gzip → `GZIP`, skipped with warning `APT_LOG_GZIP`).
`layer` = the layer of the retained copy (CONTRACTS). New fields:

- `changes`: every change of the event as `{ kind, name, arch, version,
  fromVersion, automatic }`, `kind` ∈ `install`, `reinstall`, `upgrade`,
  `downgrade`, `remove`, `purge`, in that kind order, then log order.
- `changeLayer`: take the event's `install`, `reinstall`, `upgrade` and
  `downgrade` changes in that order; the first one that **matches** a dpkg
  package's `versions` entry `{ layer, version }` with `layer` in the
  package's `changedLayers` and the same `version` gives that `layer`
  (several such entries: the lowest). Failing every one, the first `remove`
  or `purge` change that matches a dpkg package with a `removedLayer` gives
  that `removedLayer`. Otherwise null.

A change **matches** a dpkg package when the names are equal and the
architectures are compatible: equal, or either is null, or the package's
architecture is `all` (apt writes an `Architecture: all` package under the
native architecture, `manpages-dev:amd64` in fixture `a`). `dpkg.log` is not
captured and has no reader: the source is always `'apt-history'`. `installed`, `removed` and
`upgraded` (CONTRACTS) are the names of the install+reinstall, remove+purge
and upgrade+downgrade changes.

## 3. Principled ownership: package databases

### 3.1 Path map

`claimants(P)` = the packages whose owned paths include `P`, over every
package of every manager. `owner(E)` for a `file` entry `E` at path `P` in
layer `L`:

- dpkg `.list` lines that name a directory (a `dir` entry is visible at that
  path, or the path is a strict prefix of another line in the same list) own
  nothing. Every other line is a claimed path even when no entry exists at it
  (dpkg path-excludes, fixture `d`).
- One claimant → that package, whatever `L` is.
- Several claimants → the one whose greatest `changedLayers` member that is
  `≤ L` is greatest (it wrote the path most recently at or below `L`); when
  none has a member `≤ L`, the one with the lowest `firstLayer`; ties → the
  lexicographically smaller `id`. Warning `OWNERSHIP_CONFLICT` once per
  distinct set of claimants, details `{ path, packageIds }` with the first
  path met. Expected cases: `Multi-Arch: same` packages sharing documentation
  (each copy belongs to the architecture installed in that layer), a pip
  package upgraded in a later layer (old and new `RECORD` both retained), a
  dpkg package and a pip or npm view of the same directory.

`packages.js` applies this rule and publishes the result as
`Package.allFiles` (§9); `attribute.js` reads only that.

### 3.2 Attribution

For every `file` entry `E` of layer `L` with `owner(E.path) = X`: `E` joins
`L`'s group `{ owner: { kind:'package', packageId: X.id }, confidence:'certain' }`.
This holds for base layers, for layers with `Alignment.status` `mismatch`
or `no-dockerfile`, and for entries later hidden (a package installed in `L`
and purged in `M > L` keeps its `L` bytes; `M` holds only whiteouts, which are
not `file` entries and carry nothing). A package upgraded in `M` has entries
in both `L` and `M`; each layer's entries are its own group, both `certain`,
and `M`'s group carries `evidence` `upgraded <from> → <to>` when the
`versions` field shows the change.

Hard links: only `file` entries carry `size`, so a hard-link group's bytes
are counted once, at the target, in whichever group the target's path owner
puts it. `hardlink` entries are in no group (0 bytes, not listed).

### 3.3 Package → command, with the apt history log (`commandEvidence: 'apt-history'`)

Applies when `L`'s instruction is a RUN with `commands !== null` and at least
one `InstallEvent` has `changeLayer === L`.

1. **Event → command.** `norm(c)` for a command = its words (§4.2) with
   leading `VAR=value` assignments and the wrappers `sudo`, `env`, `nice`,
   `nohup`, `time` (and their own options) removed, joined by one space.
   `norm(e)` for an event = `commandLine` with whitespace runs collapsed and
   trimmed. The event's command is the k-th command with `norm(c) === norm(e)`
   where the event is the k-th event of `L` with that `norm(e)`. When there
   is no equal command: the command whose program is `apt-get`, `apt` or
   `aptitude` and whose first non-option word equals the event's first
   non-option word after the program (`install`, `upgrade`, …), if exactly one
   exists; otherwise the event has no command.
2. **Package → event.** A dpkg package with `L ∈ changedLayers` belongs to
   the first event (log order) with `changeLayer === L` that has an
   `install`, `reinstall`, `upgrade` or `downgrade` change matching it (§2.5)
   with the version its `versions` entry for `L` shows. Its group gets that
   event's `command` and `commandEvidence: 'apt-history'`; an event with no
   command gives `command: null`, `commandEvidence: null`.
3. Packages of `L` that no event names fall through to §3.4.

Dependencies pulled in automatically are in the event's `Install:` list with
`automatic`, so they map to the same command as the package that pulled them
without any graph walk. Upgrades are in `Upgrade:` and map the same way.

### 3.4 Package → command, without the log (`commandEvidence: 'order'`)

Applies to every package of `L` not labelled by §3.3, when the RUN has
`commands !== null`. Let `S` = the packages of the manager with
`L ∈ changedLayers`.

1. **Install commands** of the RUN, in order, are the commands whose program
   and first non-option word are one of: `apt-get`/`apt`/`aptitude` +
   `install`|`upgrade`|`dist-upgrade`|`full-upgrade`|`reinstall`|`build-dep`;
   `apk` + `add`|`upgrade`|`fix`; `pip`/`pip3`/`python -m pip`/`python3 -m pip`/`uv pip`
   + `install`; `npm` + `install`|`ci`|`i`|`add`; `yarn` (+ `install`|`add`
   or no word); `pnpm` + `install`|`add`|`i`. The manager of a command is
   dpkg for apt, apk for apk, pip for pip/uv, npm for npm/yarn/pnpm.
2. **Named packages** of an install command: its non-option words after the
   subcommand, each reduced to a name: dpkg `name[:arch][=ver][/suite][+|-]`
   → `name` (a trailing `-` means removal: dropped); apk `name[@tag][op ver]`
   → `name`, and the word after `--virtual`/`-t` dropped; pip
   `name[extras][op ver]` → PEP 503 normalized name, words after `-r`,
   `-c`, `-e`, `--index-url` and words containing `/` or ending in `.txt`,
   `.whl`, `.tar.gz` dropped; npm `[@scope/]name[@ver]` → `[@scope/]name`,
   words containing `/` (except a scope) dropped, and a command with `-g`
   or `--global` names nothing (UNCERTAIN: the global prefix is unknown).
3. **Assignment.** `named(k)` = the packages of `S` whose name is a named
   package of install command `k` (same manager) and that were not present
   before `L` (dpkg: not listed in a present state by the previous summary;
   other managers: always). `reach(k)` = every package of `S` reachable from
   `named(k)` through `depends`, walking only inside `S`: each alternative
   of a clause contributes the packages of `S` with that name, or, when no
   package of `S` has that name, the packages of `S` whose `provides` lists
   it (apk `so:` and `cmd:` atoms, dpkg virtual packages). For each package
   `X ∈ S`, the first rule that fires:
   - `X ∈ named(k)` → the lowest such `k`;
   - `X ∈ reach(k)` → the lowest such `k`;
   - exactly one install command of `X`'s manager in the RUN → it;
   - otherwise `command: null`, `commandEvidence: null`.
4. Every label from this section has `commandEvidence: 'order'`.

`commands === null` (splitter give-up, exec form): §3.2 groups are produced
unchanged with `command: null`, `commandEvidence: null` (CONTRACTS §2.7).

## 4. Heuristic ownership: paths in the command text

§4.1–§4.4 run only for a layer whose `Alignment` pair is `normalized` or
`positional`, whose status is `aligned` or `partial`, and whose instruction
keyword is `RUN`, `COPY` or `ADD`. Base layers, `mismatch`, `no-dockerfile`
and every other keyword get no command-text group; `created_by` text is never
used (CONTRACTS §2.3). §4.5 reads only the package database and runs on
every layer. Only entries not owned by §3 are candidates.

### 4.1 Working directory and variables

The **lineage** is CONTRACTS §2.3's aligned instruction sequence: the final
stage and the stages it derives from through `FROM <stage>`, FROM excluded.

`cwd` at the start of a RUN: the lineage's `WORKDIR`s before it applied in
order (absolute replaces, relative appends, each normalized; a WORKDIR whose
argument is unresolvable makes `cwd` unknown until the next absolute one).
The value before the first lineage WORKDIR is the base image's, which the
tool reads only indirectly: when the lineage has **no** WORKDIR at all it is
the final image's `config.workingDir` normalized (`''` when null or empty,
since nothing in the lineage changed it); otherwise it is unknown. A `cd`
command (program `cd`, exactly one argument) sets `cwd` for the later commands
of the same RUN; `cd` with no argument is ignored; a `cd` whose argument is
unresolvable sets `cwd` to unknown. While `cwd` is unknown every relative
target, and every rule whose default target is `cwd`, adds nothing.

Variables: `$NAME` and `${NAME}` are replaced by, in order: the value of the
last lineage `ENV` or `ARG` (its default) that sets `NAME` before the
instruction; else, when no lineage instruction sets `NAME` at all, the value
in the final image's `config.env` (unchanged since the base set it). A
pre-FROM `ARG` supplies its default only through an `ARG NAME` without value
inside the stage. A value is usable only when it contains no `$` and no
backtick; otherwise `NAME` is unresolvable. UNCERTAIN: a `--build-arg`
overrides an ARG default without leaving a trace the tool reads; a wrong
value almost always names a path with no entries, so it adds nothing. Any
other `$`, backtick, `${NAME:-…}`, `~`, or glob character (`*`, `?`, `[`)
left in a word makes it **unresolvable**: the rule skips that word and adds
nothing. Quotes are removed by the tokenizer (§4.2).

`resolve(word)`: unresolvable → skip; absolute → normalized; relative → joined
to `cwd` (unknown → skip) and normalized (`.` dropped, `..` popped, `..` above
the root → skip); a trailing `/` is dropped and remembered as *directory
intent*. `-` and paths under `dev/` or `proc/` are skipped.

### 4.2 Tokenizing a command

`ShellCommand.text` is split into **segments** on unquoted `|`; each segment
is split into words on unquoted whitespace with POSIX quoting: single quotes
literal, double quotes literal except `\"`, `\` escapes the next character
outside quotes. Redirections `>`, `>>`, `2>`, `&>`, `>|` and `N>` followed by a
word (same word or the next) are removed from the word list and recorded as
redirect targets; `2>&1` and `>/dev/null` are dropped. Leading `VAR=value`
words and the wrappers of §3.3 are dropped. The first remaining word is the
program, compared by its basename (`/usr/bin/tar` = `tar`).

A `commands === null` RUN (splitter give-up, or exec form: `argv` joined by
spaces) is tokenized from `Instruction.args` the same way, then cut into
**pseudo-segments** on the unquoted separators `&&`, `||`, `;`, `|`, `&`,
`(`, `)`, `{`, `}` and newline, whether they stand alone or are attached to a
word (`true;` → `true`, `;`). The leading words `if`, `then`, `else`, `elif`,
`fi`, `do`, `done`, `while`, `until`, `for`, `in`, `case`, `esac`, `!` of a
pseudo-segment are dropped. Every match yields `command: null`,
`commandEvidence: null` and still `probable` (CONTRACTS §2.7); `cd` in a
pseudo-segment is applied in order like a command. The cut is deliberately
cruder than the splitter (which gave up because the text has structure it
does not model); the rules only need the words next to a target. Heredoc
bodies of a RUN whose command line is a consumer (`cat <<EOF > f`) are data,
not commands.

### 4.3 Rule table (all `probable`; owner `{ kind:'path-heuristic', rule, evidence }`)

`evidence` is the matched word or words verbatim (before resolution), prefixed
by the program: `tar -C /opt/maven`, `wget -O /tmp/x.tar.gz`. A rule that
names a **file** claims the `file` entry at that path. A rule that names a
**directory** claims every `file` entry under it (and at it, when an entry
exists there).

| rule | Recognised pattern | Claims | Notes |
|---|---|---|---|
| `copy-dest` | Instruction keyword `COPY` or `ADD` (any form, any flags, `--from` included) | every `file` entry of the layer | The layer holds nothing else. `evidence` = `COPY <args>` first line. UNCERTAIN whether this deserves `certain`; CONTRACTS AC 10 says `probable`, kept. |
| `tar-extract` | program `tar` with an extraction flag (`x` among the letters of a first word without a dash, or of a single-dash cluster, or `--extract`/`--get`); target `-C DIR`, `-CDIR`, `--directory=DIR`, `--directory DIR`; `--one-top-level[=DIR]` narrows it to `<target>/DIR` (DIR default: the `-f`/`--file` archive's basename without `.tar`, `.tar.gz`, `.tgz`, `.tar.xz`, `.txz`, `.tar.bz2`, `.tbz2`, `.tar.zst`) | directory DIR, else `cwd` | `--strip-components` is irrelevant. `-C` after the archive still applies. The `f` letter of a cluster takes the next word as the archive. |
| `unpack` | `unzip [-d DIR] ARCHIVE`; `gunzip|bunzip2|unxz|unzstd FILE.ext` (→ FILE); `gzip -d`, `xz -d`, `zstd -d` the same; `7z x|e [-oDIR]` | DIR or `cwd`; the decompressed file | `-o` for 7z has no space. |
| `output-flag` | `wget -O FILE`, `--output-document=FILE`, `-P DIR`/`--directory-prefix=DIR` (→ DIR); `wget URL` with neither → `cwd/<basename of URL>`; `curl -o FILE`, `--output FILE`, `-O`/`--remote-name` (→ `cwd/<basename>`), `--output-dir DIR` (→ DIR); `go build -o PATH`, `go install` (UNCERTAIN: GOBIN unknown, skipped); `gcc|cc|g++|c++|clang|clang++|ld|rustc -o FILE`; `dd of=FILE`; `pip download -d DIR`; `git clone URL [DIR]` (DIR default: URL basename without `.git`, under cwd) | file or directory | `-o` immediately followed by the value (`-o/tmp/x`) is accepted for curl and the compilers. A `go build -o DIR/` with directory intent claims DIR. |
| `cp-mv-target` | program `cp`, `mv`, `install`, `rsync`, `ln`: the value of `-t DIR`/`--target-directory=DIR` when given, else the last non-option word | the entry at the path and every entry under it | Whether the target is a file or a directory is unknown; both readings are claimed. `install -d DIR…` claims every DIR. Words after `-m`, `-o`, `-g` (`install`) and `-e` (`rsync`) are option values, not operands. |
| `redirect` | a redirect target (§4.2) | file | `tee FILE…` (program `tee`, every non-option word) is the same rule. |
| `make-install` | program `make`, `gmake`, `ninja`, `cmake --install`, `meson install` with a word `install` (make/ninja) | directory PREFIX | PREFIX = the value of the last `--prefix=DIR`, `--prefix DIR`, `PREFIX=DIR`, `DESTDIR=DIR` or `-DCMAKE_INSTALL_PREFIX=DIR` word in **any earlier or same command of the RUN** (`./configure`, `cmake`, the make itself); default `usr/local`. Poor for build scripts, as DESIGN §8 says; still `probable` because the prefix is literal. |
| `chown-target` | program `chown`, `chmod`, `chgrp`: every non-option word after the first (owner/mode) | entry and everything under | Copies made by `chown -R` are stored bytes of this layer; this rule owns them. |
| `mkdir-target` | program `mkdir`, `touch`: non-option words | entry at the path | 0-byte directories; `touch` files. |
| `program-cache` | the program of any command, or of any pseudo-segment when `commands === null` (§4.4 table) | the listed directories | Side effects that no `.list` names. `command` = the **last** command of that program in the RUN (null when `commands === null`). A path matched by several programs goes to the one whose last command is latest; tie → the program listed first in §4.4. |
| `postinst-generated` | §4.5 table: a package of `L` (any `changedLayers`) that the table names | the listed paths | Owner is `{ kind:'package' }` at `probable`. |

Not recognised (listed so nobody adds them silently): bare path mentions
(`ls /x`, `rm /x`), `echo` without a redirect, `sed -i FILE` (rewrites, not
creates; UNCERTAIN, could be `redirect`), `find … -exec`, `xargs`,
`python setup.py install` (RECORD covers it), `cargo build` (target dir
unknown), `mvn package` (`target/` unknown), loops and conditionals (the
splitter gave up), commands inside `$( )`.

### 4.4 Program side-effect directories (`program-cache`)

| Program(s) | Directories (normalized, `**` = everything under) |
|---|---|
| `apt-get`, `apt`, `aptitude`, `apt-cache`, `dpkg`, `dpkg-reconfigure` | `var/lib/apt/**`, `var/cache/apt/**`, `var/lib/dpkg/**`, `var/cache/debconf/**`, `var/log/apt/**`, `var/log/dpkg.log`, `var/log/alternatives.log`, `etc/ld.so.cache`, `var/cache/ldconfig/**`, `etc/alternatives/**`, `var/lib/systemd/**`, `var/lib/ucf/**`, `var/cache/man/**` |
| `apk` | `lib/apk/db/**`, `etc/apk/world`, `var/cache/apk/**`, `etc/apk/cache/**`, `var/log/apk.log`, `var/cache/misc/**` |
| `pip`, `pip3`, `python`, `python3`, `uv`, `pipx`, `poetry` | `**/.cache/pip/**`, `**/.cache/uv/**`, `**/.cache/pypoetry/**`, `tmp/pip-*/**`, `**/.cache/pipx/**`, `**/__pycache__/**` (running Python writes bytecode next to every module it imports; fixture `d`'s `pip install` wrote 2.7 MB of standard-library bytecode no package lists) |
| `npm`, `npx`, `node`, `corepack`, `yarn`, `pnpm` | `**/.npm/**`, `**/.cache/yarn/**`, `**/.yarn/**`, `**/.cache/node/**`, `**/.pnpm-store/**`, `**/.local/share/pnpm/**`, `tmp/node-compile-cache/**`, `tmp/npm-*/**`, `tmp/yarn-*/**` |
| `go`, `gofmt` | `**/.cache/go-build/**`, `**/go/pkg/mod/**`, `**/.config/go/**`, `tmp/go-build*/**` |
| `cargo`, `rustup` | `**/.cargo/registry/**`, `**/.cargo/git/**`, `**/.rustup/**` |
| `mvn`, `gradle`, `gradlew` | `**/.m2/**`, `**/.gradle/**` |
| `composer` | `**/.composer/**`, `**/.cache/composer/**` |
| `gem`, `bundle`, `bundler` | `**/.gem/**`, `**/.bundle/cache/**`, `usr/local/bundle/cache/**` |
| `ccache`, `gcc`, `cc`, `g++`, `clang`, `make` | `**/.ccache/**`, `**/.cache/ccache/**` |

`**/` prefix means the pattern may start at the root or after any directory
(`root/.cache/pip`, `home/app/.cache/pip`). `tmp/pip-*` is a name prefix.
A single path such as `etc/ld.so.cache` matches that path only.

**Evidence strings** (part of the group key, so they are exact):

| rule | `evidence` |
|---|---|
| `copy-dest` | `COPY ` or `ADD ` + `Instruction.args` |
| `tar-extract`, `unpack`, `output-flag`, `cp-mv-target`, `redirect`, `chown-target`, `mkdir-target` | `<program> <word>`: the program as written, one space, the target word as written before resolution (the whole option word when the value is attached, `-C/opt` or `--directory=/opt`; for `-C /opt` the value word alone). A default target (`cwd`, a URL basename, a clone directory) is written `<program> (<resolved path or / for the root>)`. A redirect is `<program> > <word>` whatever the operator. |
| `make-install` | `<program> install (prefix /<resolved prefix>)` |
| `program-cache` | the program's basename |
| `postinst-generated` | the owner's package id (group owner is the package) |

A weak group (§6) appends ` (order)` or ` (mtime)` to the evidence of the
claim that won.

### 4.5 Maintainer-script outputs (`postinst-generated`)

The named package must have `L` in `changedLayers`; otherwise nothing. These
groups have `command: null` and `commandEvidence: null`, and `evidence` null.

| Package (dpkg unless noted) | Paths |
|---|---|
| `ca-certificates` (dpkg and apk) | `etc/ssl/certs/**` |
| `libc-bin`, `musl` (apk) | `etc/ld.so.cache`, `etc/ld-musl-*.path` |
| `locales`, `locales-all` | `usr/lib/locale/**` |
| `man-db` | `var/cache/man/**` |
| `install-info` | `usr/share/info/dir` |
| `fontconfig`, `fontconfig-config` | `var/cache/fontconfig/**`, `etc/fonts/conf.d/**` |
| `mime-support`, `media-types`, `shared-mime-info` | `usr/share/mime/**`, `usr/share/applications/mimeinfo.cache` |
| `tzdata` (dpkg and apk) | `etc/localtime` |
| any package `X` | `D/__pycache__/N.<tag>.pyc` (any `<tag>` without `/`, such as `cpython-313` or `cpython-313.opt-1`) and `D/N.pyc`, `D/N.pyo`, when an entry at `D/N.py` in any layer has owner `X` |

The last row is the general sibling rule; it covers every Debian
`python3-*` package whose `postinst` byte-compiles. When several packages
match one path (a table row and the sibling rule), the table row listed first
wins. UNCERTAIN: other byte-compilers (Ruby `.rbc`, Lua `.luac`, Emacs
`.elc`, which Debian writes elsewhere) are not listed.

## 5. Resolution order and conflicts

For each layer, passes run in this order; a `file` entry claimed by an
earlier pass is not a candidate for a later one:

1. §3 package ownership → `certain`.
2. §4.5 `postinst-generated` → `probable`, owner package.
3. §4.3 `copy-dest` → `probable` (COPY/ADD layers; nothing else runs).
4. §4.3 command-target rules (`tar-extract` … `mkdir-target`) → `probable`,
   conflicts resolved by §6.
5. §4.3 `program-cache` → `probable`.
6. Remainder → unattributed (§7).

Within pass 4, one entry may be claimed several times. Every claim has a
`command` (the `ShellCommand` index; null for every pseudo-segment of a
`commands === null` RUN), a position (the command index, or the
pseudo-segment index), a rule (its row in §4.3) and a word position.

- All claims have the same `command` value: the rule listed first in §4.3
  wins; then the latest position; then the earliest word. Confidence
  `probable`.
- Different `command` values: §6 tiebreaker, confidence `weak`.

Groups are keyed by (`owner` key, `confidence`, `command`, `commandEvidence`)
where the owner key is `packageId` or `rule + '\n' + evidence`. `files`
ascending. Groups are ordered by `bytes` desc, then owner key asc, then
`command` asc (null last). `unattributedBytes = totalBytes − Σ groups.bytes`
holds by construction (every `file` entry is in at most one group).

## 6. Timestamps: the only tiebreaker

`mtime` is read in exactly one situation: pass 4 produced claims on the same
entry from two or more **different commands** at equal confidence. Then:

1. For each claiming command `k`, take the `file` entries of this layer that
   only `k` claims (no conflict). If the contested entry's `mtime` lies
   within `[min mtime, max mtime]` of exactly one claiming command's set (an
   empty set has no window), that command wins; `evidence` gets the suffix
   ` (mtime)`.
2. Otherwise the **last** claiming command in RUN order wins (its write was
   the last); `evidence` gets the suffix ` (order)`.

The winning command's own claim (its rule and evidence, the §5 same-command
rule applied among its claims) becomes the group owner.

Either way the group's confidence is `weak` and `commandEvidence` stays
`'path-match'`. Timestamps are never used to attribute an unclaimed entry,
never to decide between a package and a heuristic, never across layers, and
never when the RUN's `commands` is null (there is one pseudo-command, so no
conflict exists). Reproducible builds reset `mtime` (SOURCE_DATE_EPOCH) and
package managers preserve archive times, so rule 1 is expected to be
indecisive more often than not; rule 2 then decides, and the label says so.

## 7. Unattributed

`unattributedBytes` = Σ `size` of the layer's `file` entries in no group.
`unattributedTop` = up to 10 `{ path, bytes }`: entries are bucketed by
`dirKey(E)` = the parent directory of `E.path` cut to its first three
segments (`usr/lib/x86_64-linux-gnu/foo/bar.so` → `usr/lib/x86_64-linux-gnu`;
a root-level file → `''`), summed, ordered by `bytes` desc then `path` asc.
The report renders `''` as `/` and the line "unattributed within this RUN:
N MB" (DESIGN §8). A layer with no unattributed bytes has `[]`.

Base layers (below `baseLayerCount`) are attributed by §3 and §4.5 only and
usually carry unattributed bytes (`usr/local/**` of a compiled-from-source
base); the report lists them under the base, never under a Dockerfile line.

## 8. Per-command label semantics

`AttributionGroup.command` is a `ShellCommand.index` of the RUN, or null.
`commandEvidence`: `'apt-history'` (§3.3), `'order'` (§3.4),
`'path-match'` (§4, including `program-cache`), null. A `commands === null`
RUN, a COPY/ADD layer, a base layer, or a mismatch has `command: null`.
`Instruction.commands === null` never removes a package group (CONTRACTS
decision 8).

## 9. Deltas to CONTRACTS.md

Fold in when convenient; this file wins meanwhile.

1. §2.6 `Package` gains `changedLayers: number[]`, `versions: { layer,
   version }[]` (dpkg only, else `[]`), `provides: string[]`, `allFiles:
   number[]` (every `file` entry whose §3.1 owner is this package, any layer,
   visible or not, ascending; `files` stays visible-only). `depends` and
   `recommends` become `string[][]` (clauses of alternative names) and
   `depends` folds `Pre-Depends` in. The dpkg status reader gains `provides`
   (`DpkgRelation[][]`, like the other relation fields).
2. §2.6 npm packages are keyed by directory (§2.4); `package.json` bytes are
   optional. `packages.js` gains a reader for `package-lock.json` and
   `node_modules/.package-lock.json` (`readPackageLock` in `pkgdb/npm.js`,
   `packages: { "<path>": { dev?: boolean } }` only; NO_READER is lifted for
   those two paths).
3. §2.6 `InstallEvent` gains `changeLayer: number|null` and `changes`
   (§2.5); `commandLine` keeps the log's text verbatim; `layer` keeps the
   CONTRACTS meaning (the retained copy's layer).
4. §2.7 `LayerAttribution.groups` holds attributed groups only; unattributed
   bytes are `unattributedBytes` plus `unattributedTop`, so the invariant
   `unattributedBytes = totalBytes − Σ groups.bytes` reads literally. The
   `Owner` kind `'unattributed'` and confidence `'none'` are reserved for the
   report's merged `InstructionReport.groups` (one synthesized group per
   `unattributedTop` row).
5. §2.7 `AttributionGroup.evidence` (new, `string|null`): `upgraded a → b`
   for a package group of an upgrade layer, the matched words for
   heuristics, null otherwise.
6. Warnings (module `packages`): `PACKAGE_FILES_UNKNOWN`,
   `OWNERSHIP_CONFLICT`, `APT_LOG_GZIP`, `PACKAGE_DB_UNPARSEABLE` (details
   `{ path, reason }`).

### 9.1 Decisions (2026-11-16)

These settle every reading the text above left open; the implementation and
its tests follow them.

- §2.4 npm: a lockfile entry without `dev` decides `dev: false`; a nested
  package inherits from the package it is nested in before the project's
  `package.json` is consulted; a top-level package in neither dependency list
  is `dev: null`.
- §3.3: the `norm(c)` of a piped command is that of its apt segment; when
  there are fewer equal commands than equal events, the sub-command fallback
  applies.
- §3.4: a package whose record did not change in the layer but whose files
  the layer stores again (bytecode an install compiled for a package already
  present, a reinstall of the same version) is labelled with the RUN's install
  command of its manager when there is exactly one, evidence `order`.
- §3.4, §4.4: a versioned program name is the program: `python3.13` and
  `pip3.13` are `python3` and `pip3`, `python2.7` is `python`, `gcc-13` is
  `gcc`. Evidence strings keep the name as written.
- §4.1: a word is unresolvable for an unknown variable, for a `$` or backtick
  left after replacement outside single quotes, for an unquoted `*`, `?` or
  `[`, and for an unquoted leading `~`. Quoted pattern characters are literal.
  An ARG's value is the one the build used: each RUN's history entry records
  the build arguments in scope (`|N NAME=value …`), so a `--build-arg`
  overrides the default written in the Dockerfile.
- §4.3: `wget URL` names the file after the URL's last segment with its query
  (`a.tgz?sig=1`); `curl -O` drops the query; with `curl -J` the server names
  the file and the URL claims nothing. `unpack` strips the compression
  extension it recognises (`.tgz` → `.tar`) and skips `-c`; `--dest` counts
  as pip download's `-d`; `--url` values count as curl URLs.

## 10. Test vectors

Shorthand. `files[i] = [layer, path, type, size, mtime, linkTarget]`;
`mtime` defaults to 0, `linkTarget` to null; `mode/uid/gid` are fixed. Layer
`k` has `contentBytes` = Σ sizes of its `file` entries and one history entry.
`base` = `Alignment.baseLayerCount`. `status` = `Alignment.status` (default
`aligned`). `config` = `{ workingDir, env }` of the image (default `null`,
`[]`). `instructions` are the final stage in document order:
`[index, keyword, line, args, commands]`, where `commands` is a list of
command texts (`program` = first word) or `null`; `flags` default `{}`, form
`shell`. `pairs` = `[layer, instruction]` for `normalized` pairs; layers
below `base` are `base`, any other layer `none`. `packages` = `{ id, manager,
paths, changedLayers, removedLayer, depends, provides, versions }`
(`name` and `arch` come from the id; `depends` as clauses of alternative
names; defaults empty, `removedLayer` null; `versions` as `[layer, version]`;
`firstLayer` = `changedLayers[0]`). Each package's owned paths go through the
§3.1 owner rule. `events` = `{ changeLayer, commandLine, install, upgrade }`
(`install` items `[name, version, automatic]`, `upgrade` items `[name, from,
to]`, every change with arch `amd64`). `expected[layer]` = `{ groups:
[[ownerKey, bytes, confidence, command, commandEvidence]], unattributed,
top: [[dir, bytes]] }` in the §5 group order; `ownerKey` is the `packageId`,
or `rule` for heuristics. Only the layers listed in `expected` are compared;
every layer is checked against the invariants at the end of this section.
`evidence` (optional) = `{ layer: { ownerKey: AttributionGroup.evidence } }`.

```json
[
{ "name": "A1 package database owns files; the rest is unattributed by top directory",
  "layers": 2, "base": 1,
  "files": [[0,"bin/sh","file",100],
            [1,"usr/bin/curl","file",300], [1,"usr/lib/x/libcurl.so","file",700],
            [1,"var/lib/apt/lists/deb","file",50], [1,"opt/app/a.bin","file",20], [1,"opt/app/b.bin","file",30]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"apt-get install -y curl && ./build.sh",["apt-get install -y curl","./build.sh"]]],
  "pairs": [[1,1]],
  "packages": [{ "id":"dpkg:curl:amd64", "manager":"dpkg", "paths":["usr/bin/curl"], "changedLayers":[1] },
               { "id":"dpkg:libcurl4t64:amd64", "manager":"dpkg", "paths":["usr/lib/x/libcurl.so"], "changedLayers":[1] }],
  "expected": { "1": { "groups": [["dpkg:libcurl4t64:amd64",700,"certain",0,"order"], ["dpkg:curl:amd64",300,"certain",0,"order"], ["program-cache",50,"probable",0,"path-match"]],
                       "unattributed": 50, "top": [["opt/app",50]] } } },

{ "name": "A2 apt history maps each package, dependencies included, to its command",
  "layers": 2, "base": 1,
  "files": [[0,"bin/sh","file",1],
            [1,"usr/bin/gcc","file",500], [1,"usr/lib/libgomp.so","file",200], [1,"usr/bin/git","file",400], [1,"usr/lib/git-core/x","file",100]],
  "instructions": [[0,"FROM",1,"debian",null],
                   [1,"RUN",2,"apt-get update && apt-get install -y build-essential && apt-get install -y git",
                    ["apt-get update","apt-get install -y build-essential","apt-get install -y git"]]],
  "pairs": [[1,1]],
  "packages": [{ "id":"dpkg:gcc:amd64", "manager":"dpkg", "paths":["usr/bin/gcc"], "changedLayers":[1], "versions":[[1,"4:14"]] },
               { "id":"dpkg:libgomp1:amd64", "manager":"dpkg", "paths":["usr/lib/libgomp.so"], "changedLayers":[1], "versions":[[1,"14.2"]] },
               { "id":"dpkg:git:amd64", "manager":"dpkg", "paths":["usr/bin/git","usr/lib/git-core/x"], "changedLayers":[1], "versions":[[1,"1:2.47"]] }],
  "events": [{ "changeLayer":1, "commandLine":"apt-get install -y build-essential", "install":[["gcc","4:14",true],["libgomp1","14.2",true],["build-essential","12.12",false]] },
             { "changeLayer":1, "commandLine":"apt-get install -y git", "install":[["git","1:2.47",false]] }],
  "expected": { "1": { "groups": [["dpkg:gcc:amd64",500,"certain",1,"apt-history"], ["dpkg:git:amd64",500,"certain",2,"apt-history"], ["dpkg:libgomp1:amd64",200,"certain",1,"apt-history"]],
                       "unattributed": 0, "top": [] } } },

{ "name": "A3 no log: named packages by command, dependencies by the Depends walk, the rest by the single-command rule",
  "layers": 1, "base": null,
  "files": [[0,"usr/bin/curl","file",300], [0,"usr/lib/libcurl.so","file",700], [0,"usr/lib/libssl.so","file",900], [0,"usr/bin/jq","file",100], [0,"usr/lib/libonig.so","file",60]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"apt-get install -y curl && apt-get install -y jq",["apt-get install -y curl","apt-get install -y jq"]]],
  "pairs": [[0,1]],
  "packages": [{ "id":"dpkg:curl", "manager":"dpkg", "paths":["usr/bin/curl"], "changedLayers":[0], "depends":[["libcurl4"]] },
               { "id":"dpkg:libcurl4", "manager":"dpkg", "paths":["usr/lib/libcurl.so"], "changedLayers":[0], "depends":[["libssl3"]] },
               { "id":"dpkg:libssl3", "manager":"dpkg", "paths":["usr/lib/libssl.so"], "changedLayers":[0] },
               { "id":"dpkg:jq", "manager":"dpkg", "paths":["usr/bin/jq"], "changedLayers":[0], "depends":[["libjq1"]] },
               { "id":"dpkg:libonig5", "manager":"dpkg", "paths":["usr/lib/libonig.so"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["dpkg:libssl3",900,"certain",0,"order"], ["dpkg:libcurl4",700,"certain",0,"order"], ["dpkg:curl",300,"certain",0,"order"], ["dpkg:jq",100,"certain",1,"order"], ["dpkg:libonig5",60,"certain",null,null]],
                       "unattributed": 0, "top": [] } } },

{ "name": "A4 installed in one layer, purged in a later one: the bytes stay with the package in the install layer",
  "layers": 3, "base": null,
  "files": [[0,"usr/bin/make","file",400], [1,"usr/bin/make","whiteout",0], [1,"var/lib/dpkg/status","file",10], [2,"app/x","file",5]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"apt-get install -y make",["apt-get install -y make"]], [2,"RUN",3,"apt-get purge -y make",["apt-get purge -y make"]], [3,"COPY",4,". /app",null]],
  "pairs": [[0,1],[1,2],[2,3]],
  "packages": [{ "id":"dpkg:make", "manager":"dpkg", "paths":["usr/bin/make"], "changedLayers":[0], "removedLayer":1 }],
  "expected": { "0": { "groups": [["dpkg:make",400,"certain",0,"order"]], "unattributed": 0, "top": [] },
                "1": { "groups": [["program-cache",10,"probable",0,"path-match"]], "unattributed": 0, "top": [] },
                "2": { "groups": [["copy-dest",5,"probable",null,null]], "unattributed": 0, "top": [] } } },

{ "name": "A5 upgraded across layers: both copies belong to the package; the upgrade layer says so",
  "layers": 2, "base": 1,
  "files": [[0,"lib/libc.so.6","file",1000], [1,"lib/libc.so.6","file",1010]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"apt-get install -y curl",["apt-get install -y curl"]]],
  "pairs": [[1,1]],
  "packages": [{ "id":"dpkg:libc6:amd64", "manager":"dpkg", "paths":["lib/libc.so.6"], "changedLayers":[0,1], "versions":[[0,"2.41-3"],[1,"2.41-4"]] }],
  "events": [{ "changeLayer":1, "commandLine":"apt-get install -y curl", "install":[["curl","8.14",false]], "upgrade":[["libc6","2.41-3","2.41-4"]] }],
  "expected": { "0": { "groups": [["dpkg:libc6:amd64",1000,"certain",null,null]], "unattributed": 0, "top": [] },
                "1": { "groups": [["dpkg:libc6:amd64",1010,"certain",0,"apt-history"]], "unattributed": 0, "top": [] } },
  "evidence": { "1": { "dpkg:libc6:amd64": "upgraded 2.41-3 → 2.41-4" } } },

{ "name": "A6 tar -C claims the extraction directory; the download is claimed by wget -O",
  "layers": 1, "base": null,
  "files": [[0,"tmp/m.tar.gz","file",9000], [0,"opt/maven/bin/mvn","file",100], [0,"opt/maven/lib/a.jar","file",600], [0,"opt/other/x","file",7]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"RUN",2,"wget -q -O /tmp/m.tar.gz https://x/m.tar.gz && mkdir -p /opt/maven && tar -xzf /tmp/m.tar.gz -C /opt/maven --strip-components=1",
                    ["wget -q -O /tmp/m.tar.gz https://x/m.tar.gz","mkdir -p /opt/maven","tar -xzf /tmp/m.tar.gz -C /opt/maven --strip-components=1"]]],
  "pairs": [[0,1]],
  "expected": { "0": { "groups": [["output-flag",9000,"probable",0,"path-match"], ["tar-extract",700,"probable",2,"path-match"]], "unattributed": 7, "top": [["opt/other",7]] } } },

{ "name": "A7 curl -o, cp target, redirect and make install prefix",
  "layers": 1, "base": null,
  "files": [[0,"src/app.tgz","file",50], [0,"usr/local/bin/app","file",800], [0,"usr/local/share/app/data","file",40], [0,"etc/app.conf","file",9], [0,"opt/copy/f","file",30], [0,"root/.cache/pip/wheels/w.whl","file",11]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"WORKDIR",2,"/src",null],
                   [2,"RUN",3,"curl -sSL -o app.tgz https://x/app.tgz && ./configure --prefix=/usr/local && make && make install && printf 'a=1\\n' > /etc/app.conf && cp -r /src/extra /opt/copy && pip install .",
                    ["curl -sSL -o app.tgz https://x/app.tgz","./configure --prefix=/usr/local","make","make install","printf 'a=1\\n' > /etc/app.conf","cp -r /src/extra /opt/copy","pip install ."]]],
  "pairs": [[0,2]],
  "expected": { "0": { "groups": [["make-install",840,"probable",3,"path-match"], ["output-flag",50,"probable",0,"path-match"], ["cp-mv-target",30,"probable",5,"path-match"], ["program-cache",11,"probable",6,"path-match"], ["redirect",9,"probable",4,"path-match"]],
                       "unattributed": 0, "top": [] } } },

{ "name": "A8 the same file claimed by two commands: the mtime window decides, at weak",
  "layers": 1, "base": null,
  "files": [[0,"opt/x/a","file",10,100], [0,"opt/x/b","file",20,101], [0,"opt/x/c","file",30,500], [0,"opt/x/shared","file",40,499]],
  "instructions": [[0,"FROM",1,"alpine",null],
                   [1,"RUN",2,"tar -xf /tmp/1.tar -C /opt/x && cp /tmp/c /opt/x/c && cp /tmp/s /opt/x/shared",
                    ["tar -xf /tmp/1.tar -C /opt/x","cp /tmp/c /opt/x/c","cp /tmp/s /opt/x/shared"]]],
  "pairs": [[0,1]],
  "expected": { "0": { "groups": [["cp-mv-target",40,"weak",2,"path-match"], ["cp-mv-target",30,"weak",1,"path-match"], ["tar-extract",30,"probable",0,"path-match"]], "unattributed": 0, "top": [] } },
  "note": "a and b are tar's alone (mtimes 100–101); c is contested by tar and cp #1, mtime 500 is outside tar's window and cp #1 has no uncontested files, so order picks the later command (cp #1); shared is contested by tar and cp #2, its mtime 499 is in no window, order picks cp #2. The two 30-byte groups tie on bytes and sort by owner key, cp-mv-target before tar-extract." },

{ "name": "A9 commands null: packages still certain with no command; heuristics search the whole text",
  "layers": 1, "base": null,
  "files": [[0,"usr/bin/jq","file",100], [0,"opt/out/x","file",5], [0,"var/cache/apk/APKINDEX.tar.gz","file",7]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"RUN",2,"if true; then apk add jq; fi && tar -xf /tmp/a.tar -C /opt/out",null]],
  "pairs": [[0,1]],
  "packages": [{ "id":"apk:jq", "manager":"apk", "paths":["usr/bin/jq"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["apk:jq",100,"certain",null,null], ["program-cache",7,"probable",null,null], ["tar-extract",5,"probable",null,null]], "unattributed": 0, "top": [] } } },

{ "name": "A10 mismatch: packages only, no heuristics, everything else unattributed",
  "layers": 1, "base": null, "status": "mismatch",
  "files": [[0,"usr/bin/jq","file",100], [0,"opt/out/x","file",5]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"RUN",2,"tar -xf /tmp/a.tar -C /opt/out",["tar -xf /tmp/a.tar -C /opt/out"]]],
  "pairs": [],
  "packages": [{ "id":"apk:jq", "manager":"apk", "paths":["usr/bin/jq"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["apk:jq",100,"certain",null,null]], "unattributed": 5, "top": [["opt/out",5]] } } },

{ "name": "A11 COPY layer: every byte is copy-dest, probable",
  "layers": 2, "base": 1,
  "files": [[0,"bin/sh","file",1], [1,"usr/src/app/.git/objects/x","file",900], [1,"usr/src/app/src/server.js","file",100]],
  "instructions": [[0,"FROM",1,"node",null], [1,"WORKDIR",2,"/usr/src/app",null], [2,"COPY",3,". .",null]],
  "pairs": [[1,2]],
  "expected": { "1": { "groups": [["copy-dest",1000,"probable",null,null]], "unattributed": 0, "top": [] } } },

{ "name": "A12 postinst outputs: pycache siblings and ssl certs go to their packages at probable",
  "layers": 1, "base": null,
  "files": [[0,"usr/lib/python3/dist-packages/six.py","file",50], [0,"usr/lib/python3/dist-packages/__pycache__/six.cpython-313.pyc","file",40],
            [0,"usr/share/ca-certificates/mozilla/A.crt","file",30], [0,"etc/ssl/certs/ca-certificates.crt","file",60], [0,"etc/ssl/certs/A.pem","file",0]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"apt-get install -y python3-six ca-certificates",["apt-get install -y python3-six ca-certificates"]]],
  "pairs": [[0,1]],
  "packages": [{ "id":"dpkg:python3-six", "manager":"dpkg", "paths":["usr/lib/python3/dist-packages/six.py"], "changedLayers":[0] },
               { "id":"dpkg:ca-certificates", "manager":"dpkg", "paths":["usr/share/ca-certificates/mozilla/A.crt"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["dpkg:ca-certificates",60,"probable",null,null], ["dpkg:python3-six",50,"certain",0,"order"], ["dpkg:python3-six",40,"probable",null,null], ["dpkg:ca-certificates",30,"certain",0,"order"]],
                       "unattributed": 0, "top": [] } } },

{ "name": "A13 hard links count once, at the target's owner; a redirect inside a pipeline segment still counts",
  "layers": 1, "base": null,
  "files": [[0,"usr/bin/a","file",100], [0,"usr/bin/b","hardlink",0,0,"usr/bin/a"], [0,"out/log","file",8]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"RUN",2,"apk add a && a --version | tee /out/log",["apk add a","a --version | tee /out/log"]]],
  "pairs": [[0,1]],
  "packages": [{ "id":"apk:a", "manager":"apk", "paths":["usr/bin/a","usr/bin/b"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["apk:a",100,"certain",0,"order"], ["redirect",8,"probable",1,"path-match"]], "unattributed": 0, "top": [] } } },

{ "name": "A14 npm packages are directories; the cache is the program's; a global install names nothing",
  "layers": 1, "base": null,
  "files": [[0,"app/node_modules/express/package.json","file",10], [0,"app/node_modules/express/index.js","file",90],
            [0,"app/node_modules/express/node_modules/debug/package.json","file",5], [0,"app/node_modules/express/node_modules/debug/d.js","file",15],
            [0,"root/.npm/_cacache/c","file",70], [0,"app/package-lock.json","file",3]],
  "instructions": [[0,"FROM",1,"node",null], [1,"WORKDIR",2,"/app",null], [2,"RUN",3,"npm ci && npm install -g serve",["npm ci","npm install -g serve"]]],
  "pairs": [[0,2]],
  "packages": [{ "id":"npm:express@app", "manager":"npm", "paths":["app/node_modules/express/package.json","app/node_modules/express/index.js"], "changedLayers":[0] },
               { "id":"npm:debug@app/node_modules/express", "manager":"npm", "paths":["app/node_modules/express/node_modules/debug/package.json","app/node_modules/express/node_modules/debug/d.js"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["npm:express@app",100,"certain",null,null], ["program-cache",70,"probable",1,"path-match"], ["npm:debug@app/node_modules/express",20,"certain",null,null]],
                       "unattributed": 3, "top": [["app",3]] } },
  "note": "two npm install commands, express is named by neither (ci names nothing, -g names nothing), so command is null; the cache goes to the last npm command." },

{ "name": "A15 variables from ENV/ARG resolve; an unknown variable skips the word; cd changes the cwd",
  "layers": 1, "base": null,
  "files": [[0,"opt/tool/bin/t","file",300], [0,"build/out.bin","file",200], [0,"srv/x","file",1]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"ENV",2,"TOOL_HOME=/opt/tool",null], [2,"WORKDIR",3,"/build",null],
                   [3,"RUN",4,"tar -xf t.tar -C $TOOL_HOME && cc -o out.bin main.c && cd /srv && cp $UNKNOWN/x .",
                    ["tar -xf t.tar -C $TOOL_HOME","cc -o out.bin main.c","cd /srv","cp $UNKNOWN/x ."]]],
  "pairs": [[0,3]],
  "expected": { "0": { "groups": [["tar-extract",300,"probable",0,"path-match"], ["output-flag",200,"probable",1,"path-match"], ["cp-mv-target",1,"probable",3,"path-match"]], "unattributed": 0, "top": [] } },
  "note": "cp's source word is unresolvable and skipped, but its target `.` resolves to /srv after the cd." },

{ "name": "A16 base layers get package ownership only; unattributed base bytes are listed by directory",
  "layers": 2, "base": 1,
  "files": [[0,"usr/local/go/bin/go","file",5000], [0,"usr/local/go/src/a.go","file",100], [0,"bin/busybox","file",800], [1,"src/main.go","file",20]],
  "instructions": [[0,"FROM",1,"golang",null], [1,"WORKDIR",2,"/src",null], [2,"COPY",3,". .",null]],
  "pairs": [[1,2]],
  "packages": [{ "id":"apk:busybox", "manager":"apk", "paths":["bin/busybox"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["apk:busybox",800,"certain",null,null]], "unattributed": 5100, "top": [["usr/local/go",5100]] },
                "1": { "groups": [["copy-dest",20,"probable",null,null]], "unattributed": 0, "top": [] } } },

{ "name": "A17 ownership conflict: the claimant installed most recently at or below the layer wins",
  "layers": 2, "base": null,
  "files": [[0,"usr/share/doc/libc6/changelog","file",7], [1,"usr/share/doc/libc6/changelog","file",7]],
  "instructions": [[0,"FROM",1,"debian",null], [1,"RUN",2,"true",["true"]], [2,"RUN",3,"true",["true"]]],
  "pairs": [[0,1],[1,2]],
  "packages": [{ "id":"dpkg:libc6:i386", "manager":"dpkg", "paths":["usr/share/doc/libc6/changelog"], "changedLayers":[1] },
               { "id":"dpkg:libc6:amd64", "manager":"dpkg", "paths":["usr/share/doc/libc6/changelog"], "changedLayers":[0] }],
  "expected": { "0": { "groups": [["dpkg:libc6:amd64",7,"certain",null,null]], "unattributed": 0, "top": [] },
                "1": { "groups": [["dpkg:libc6:i386",7,"certain",null,null]], "unattributed": 0, "top": [] } },
  "note": "layer 0: only amd64 has a changed layer at or below 0; layer 1: i386 (changed at 1) is more recent than amd64 (changed at 0). No install command exists, so no command label." },

{ "name": "A18 unattributedTop: depth-3 buckets, ten at most, bytes desc then path asc; root files bucket to ''",
  "layers": 1, "base": null,
  "files": [[0,"a/b/c/d/1","file",5], [0,"a/b/c/e/2","file",5], [0,"a/b/x/3","file",4], [0,"top","file",3], [0,"z/1","file",3],
            [0,"d1/f","file",1], [0,"d2/f","file",1], [0,"d3/f","file",1], [0,"d4/f","file",1], [0,"d5/f","file",1], [0,"d6/f","file",1], [0,"d7/f","file",1]],
  "instructions": [[0,"FROM",1,"alpine",null], [1,"RUN",2,"./build.sh",["./build.sh"]]],
  "pairs": [[0,1]],
  "expected": { "0": { "groups": [], "unattributed": 27,
                       "top": [["a/b/c",10],["a/b/x",4],["",3],["z",3],["d1",1],["d2",1],["d3",1],["d4",1],["d5",1],["d6",1]] } } },

{ "name": "A19 no WORKDIR in the lineage: cwd and variables come from the image config; python writes bytecode",
  "layers": 1, "base": null,
  "config": { "workingDir": "/w", "env": ["PATH=/usr/bin", "APP_HOME=/srv/app"] },
  "files": [[0,"w/tool/a","file",5], [0,"srv/app/x","file",2], [0,"usr/lib/py/__pycache__/m.cpython-313.pyc","file",3], [0,"srv/other","file",1]],
  "instructions": [[0,"FROM",1,"python",null],
                   [1,"RUN",2,"tar -xf tool.tar && cp x $APP_HOME/ && python3 -c 'import m'",
                    ["tar -xf tool.tar","cp x $APP_HOME/","python3 -c 'import m'"]]],
  "pairs": [[0,1]],
  "expected": { "0": { "groups": [["tar-extract",5,"probable",0,"path-match"], ["program-cache",3,"probable",2,"path-match"], ["cp-mv-target",2,"probable",1,"path-match"]],
                       "unattributed": 1, "top": [["srv",1]] } },
  "note": "tar without -C extracts into /w; APP_HOME is set by no lineage instruction, so the config value applies." },

{ "name": "A20 a WORKDIR exists but the RUN comes before it: relative targets add nothing",
  "layers": 2, "base": null,
  "config": { "workingDir": "/app", "env": [] },
  "files": [[0,"out","file",4], [0,"app/out","file",3], [0,"opt/abs","file",6], [1,"app/y","file",1]],
  "instructions": [[0,"FROM",1,"alpine",null],
                   [1,"RUN",2,"curl -o out https://x/out && curl -o /opt/abs https://x/abs",["curl -o out https://x/out","curl -o /opt/abs https://x/abs"]],
                   [2,"WORKDIR",3,"/app",null], [3,"COPY",4,"y .",null]],
  "pairs": [[0,1],[1,3]],
  "expected": { "0": { "groups": [["output-flag",6,"probable",1,"path-match"]], "unattributed": 7, "top": [["",4],["app",3]] },
                "1": { "groups": [["copy-dest",1,"probable",null,null]], "unattributed": 0, "top": [] } } }
]
```

Every vector also satisfies, for every layer: `Σ groups.bytes +
unattributedBytes = contentBytes`, every `file` entry index appears in at
most one group, and no group has `bytes` 0 unless every member is a 0-byte
file.
