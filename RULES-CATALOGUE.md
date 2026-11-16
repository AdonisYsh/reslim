# RULES-CATALOGUE.md — every recommendation v1 can make

Companion to `CONTRACTS.md` §2.9 (`Recommendation`) and §2.10 (`Headline`),
`WASTE-SPEC.md`, `ATTRIBUTION-SPEC.md` and `JUNK-RULES.md`. Input:
`AnalysisContext`. Output: `Recommendation[]`. Each rule is one file under
`engine/rules/` exporting `{ id, tier, apply(ctx) }`; `rules/index.js` runs
them in catalogue order (§1), resolves double counting (§3), ranks (§2) and
leaves the headline to `report` (§4). Where this file is stricter than
CONTRACTS, this file wins; §6 lists the deltas.

## 0. Conventions

- **W** = `WasteFinding[]`, **J** = `JunkFinding[]`, **A** = `Attribution`,
  **P** = `PackageInventory`, **M** = `DockerfileModel`, **AL** = `Alignment`.
- **Targetable layer**: a layer whose `AL.pairs` entry is `normalized` or
  `positional`, when `AL.status` is `aligned` or `partial`. Its instruction is
  the **target**. Nothing else can be rewritten, so no in-place rule claims a
  finding stored elsewhere (base layers, mismatched builds). Structural rules
  (§1.14–§1.18) may claim base-layer junk, and say so.
- **Lineage** = the aligned instruction sequence (CONTRACTS §2.3): the final
  stage and the stages it derives from through `FROM <stage>`.
- **Claims** are whole findings: `{ source:'waste'|'junk', id, bytes:
  finding.bytes }`. A rule never claims part of a finding.
- **Prediction kinds**: `exact` when every claimed byte was measured in a
  layer tar and the rewrite removes exactly those bytes; `range` with
  `basis`; `none` with `reason`. Never from history sizes (CONTRACTS §2.9).
- **Install command**, **named packages**: ATTRIBUTION-SPEC §3.4 steps 1–2.
  For a RUN with `commands === null`, "has a command whose program is X"
  means a pseudo-segment of ATTRIBUTION-SPEC §4.2 whose program is X, and
  rewrites that edit one command are `null` (the text still names the change).
- **Rewrite**: `{ file, lineStart, lineEnd, replacement }` over the
  Dockerfile lines `[lineStart, lineEnd]` of `M.text` (`file: 'Dockerfile'`),
  or over `.dockerignore` (`file: '.dockerignore'`, `lineStart = lineEnd = 0`,
  `replacement` = lines to add). A shell-form RUN is rewritten by editing its
  `args`; the replacement keeps `RUN ` + flags + the edited args, one command
  per line joined by ` \` newline ` && ` when the original was chained with
  `&&`, otherwise the original joiners. When the exact edit is not mechanical
  the rule sets `rewrite: null` and `title` carries the instruction.
- **Evidence** sentences are measured facts only, one per sentence, with
  bytes formatted as `fmt(bytes)` = `(bytes / 1e6).toFixed(1) + ' MB'`.
- **Breakage** is required for tier 2 and 3, optional for tier 1.
- `instructions` = the target instruction indices; `layers` = the layers of
  the claimed findings. Both `[]`/`[]` never happen: a rule with no claim does
  not fire, except the `none`-prediction rules, which list the instructions
  they point at.
- A rule whose claimed findings sum to 0 bytes (for a range: whose `max` is
  0) does not fire. Findings exist at 0 bytes (an empty `var/cache/apt`
  lock file); a recommendation that saves nothing is noise.

## 1. Rules, in catalogue order

The order is the tie-break for §2 and §3.

### 1.1 `merge-create-delete` — tier 1, exact, cache may-slow

**Trigger.** W findings with `kind ∈ {deleted, opaque}`, `scope: 'user'`,
`storedInstruction = S` and `hidingInstruction = H` both non-null, `S ≠ H`,
both keyword `RUN`, both in the lineage, `S` before `H`. Intervals `[S, H]`
over lineage positions are merged when they overlap or share an endpoint;
one recommendation per merged interval, claiming every finding whose interval
lies inside it.

**Rewrite.** When every instruction of the lineage from the interval's first
to its last is a shell-form RUN with `commands !== null`, no heredoc, no
flags and the same `shell`:
```
RUN wget -O /tmp/m.tar.gz URL
RUN tar -xzf /tmp/m.tar.gz -C /opt/maven
RUN rm /tmp/m.tar.gz
```
→
```
RUN wget -O /tmp/m.tar.gz URL \
 && tar -xzf /tmp/m.tar.gz -C /opt/maven \
 && rm /tmp/m.tar.gz
```
(`lineStart` = first RUN's `lineStart`, `lineEnd` = last RUN's `lineEnd`).
Otherwise `rewrite: null`; title: "Merge the steps on lines X–Y into one RUN
so the files deleted on line Y are never stored."

**Prediction.** `exact`, Σ claimed `W.bytes` (hidden stored bytes, read from
the layer tars).

**Breakage.** None at run time: the merged RUN runs the same commands in the
same order. Note in evidence when a non-RUN instruction sits inside the
interval (then the rewrite is null).

**Cache.** `may-slow`; `cacheReason`: "lines X–Y rebuild together whenever
any of them changes".

**Conflicts.** None: only this rule claims `deleted`/`opaque` findings.
`copy-chown` and `chown-before-run` claim `modified-copy` only. A `deleted`
finding stored by a COPY/ADD is reported as waste but claimed by nobody
(§5).

### 1.2 `clean-apt-same-run` — tier 1, exact, cache none

**Trigger.** J findings of category `apt-lists` or `apt-cache` whose layer
is targetable and whose target is a RUN with a command whose program is
`apt-get`, `apt` or `aptitude`. One recommendation per target RUN, claiming
all such findings of its layer.

**Rewrite.** Append to the RUN's last command:
```
RUN apt-get update && apt-get install -y curl
```
→
```
RUN apt-get update && apt-get install -y curl \
 && rm -rf /var/lib/apt/lists/*
```
When `apt-cache` bytes are claimed, append ` && apt-get clean` before the
`rm`. Exec-form RUN → `rewrite: null`.

**Prediction.** `exact`, Σ claimed `J.bytes` (visible sizes in that layer).
Measured on fixture `a` versus `a-fixed`: the difference in content bytes is
the `apt-lists` finding of `a` to the byte (21,564,585).

**Breakage.** None at run time. A later RUN calling `apt-get install` must
run `apt-get update` again (build-time only). Evidence adds "BuildKit users
can keep the lists between builds with `--mount=type=cache,target=/var/lib/apt/lists`
instead" as prose; that alternative is not a separate recommendation.

**Cache.** `none`.

**Conflicts.** None (`cache-mount` never claims `apt-*`).

### 1.3 `clean-apk-cache` — tier 1, exact, cache none

**Trigger.** J `apk-cache` findings in a targetable RUN layer whose target
has a command with program `apk`. One recommendation per RUN.

**Rewrite.** Every `apk add` command without `--no-cache` gets `--no-cache`
after `add`; every `apk update` command is removed together with its joiner:
```
RUN apk update && apk add curl ca-certificates
```
→
```
RUN apk add --no-cache curl ca-certificates
```
With `commands === null`: append ` && rm -rf /var/cache/apk/*` instead.

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** None; the next `apk add` fetches the index again.

**Cache.** `none`. **Conflicts.** None.

### 1.4 `pip-no-cache-dir` — tier 1, exact, cache none

**Trigger.** J `pip-cache` findings in a targetable RUN layer whose target
has a command with program `pip`, `pip3`, `python`/`python3` (with `-m pip`),
`uv` or `poetry`. One recommendation per RUN.

**Rewrite.** Insert `--no-cache-dir` after `install` in every pip install
command (uv: `--no-cache`; poetry: prepend `POETRY_CACHE_DIR=/tmp/poetry`
and append ` && rm -rf /tmp/poetry`):
```
RUN pip install -r requirements.txt
```
→
```
RUN pip install --no-cache-dir -r requirements.txt
```
`commands === null`: prepend `PIP_NO_CACHE_DIR=1 ` to the args.

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** None; wheels are downloaded or built again on the next install.

**Cache.** `none`. **Conflicts.** None.

### 1.5 `cache-mount` — tier 1, exact, cache improves

**Trigger.** J findings of category `npm-cache` or `build-cache` in a
targetable RUN layer whose target has a command whose program owns that
cache (ATTRIBUTION-SPEC §4.4). One recommendation per RUN. The **cache
root** of a finding is the fixed prefix of the JUNK-RULES pattern that
matched its files (`root/.npm`, `root/.cache/go-build`,
`tmp/node-compile-cache`), one per distinct root.

**Rewrite.** Add one `--mount` per cache root:
```
RUN npm ci
```
→
```
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/tmp/node-compile-cache \
    npm ci
```
When `AL.builder` is `legacy`, the rewrite appends ` && rm -rf /root/.npm
/tmp/node-compile-cache` instead (the legacy builder ignores `--mount`).

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** None at run time. Needs BuildKit (default since Docker 23);
the legacy form is given otherwise.

**Cache.** `improves` (the cache persists between builds on the same host).

**Conflicts.** None: `npm-cache` and `build-cache` are claimed by this rule
only; apt, apk and pip caches belong to §1.2–§1.4.

### 1.6 `copy-chown` — tier 1, exact, cache none

**Trigger.** W findings with `kind: 'modified-copy'` (either proof),
`scope: 'user'`, `storedInstruction = S` a targetable `COPY` or `ADD`,
`hidingInstruction = H` a targetable RUN, such that `H` has a command with
program `chown`, `chmod` or `chgrp` whose target words (ATTRIBUTION-SPEC
§4.3 `chown-target`, resolved) include an ancestor-or-equal of
`W.directory` (or of every member path when `directory` is null). A
finding with `proof: 'unproven'` is claimed only when every command of `H`
has program `chown`, `chmod`, `chgrp`, `mkdir`, `cd` or `true` (nothing else
could have changed content); with `proof: 'hash'` always. One
recommendation per (`S`, `H`) pair.

**Rewrite.** `S` gains `--chown=<owner>` (the chown's owner word verbatim)
and, for a `chmod` with an octal mode, `--chmod=<mode>`; the chown/chmod
commands leave `H`, and `H` disappears when nothing remains:
```
COPY . .
RUN npm ci
RUN chown -R node:node /usr/src/app
```
→
```
COPY --chown=node:node . .
RUN npm ci
```
`lineStart` = `S.lineStart`, `lineEnd` = `H.lineEnd`, intermediate lines
copied verbatim. A symbolic `chmod` mode → `rewrite: null`.

**Prediction.** `exact`, Σ claimed `W.bytes` (the hidden copies).

**Breakage.** None: the files end up with the same owner and mode. Evidence
adds "content equality was not proven (hashing did not run)" for
`unproven` findings.

**Cache.** `none`.

**Conflicts.** None: `chown-before-run` claims findings whose `S` is a RUN.

### 1.7 `chown-before-run` — tier 2, exact, cache none *(new id, §6)*

**Trigger.** As §1.6 but `S` is a targetable `RUN` (files created by
`npm ci`, `pip install`, `make install` and rewritten by a later `chown -R`).
Same proof rule. One recommendation per (`S`, `H`).

**Rewrite.**
```
RUN npm ci
RUN chown -R node:node /usr/src/app
```
→
```
RUN chown node:node /usr/src/app
USER node
RUN npm ci
```
where the owner and the directory are the chown's words; the `USER` line is
added only when no `USER <owner>` precedes `S` in the lineage; a
`--chmod`-style variant does not exist (`rewrite: null` for chmod). When
§1.6 also fires on the same `H`, both rewrites assume each other (the
COPY gets `--chown`, the RUN runs as the user).

**Prediction.** `exact`, Σ claimed `W.bytes`.

**Breakage.** The RUN then executes as that user: commands needing root
(`apt-get`, writes outside the directory, global installs) fail, and `HOME`
changes (npm's cache moves to the user's home).

**Cache.** `none`. **Conflicts.** None.

### 1.8 `dockerignore-git` — tier 1, exact, cache none

**Trigger.** J `git-dir` findings with an **origin**: for a finding in
layer `L`, origin = `L`'s target when it is a `COPY`/`ADD`; else, when every
member path has an entry in `ResolvedFs.hidden` stored in a targetable
COPY/ADD layer, the last such COPY/ADD (the `chown -R` case of fixture `b`);
else, when `L`'s target is a RUN with a `git clone` command, that RUN. One
recommendation per origin instruction.

**Rewrite.** COPY/ADD origin: `{ file: '.dockerignore', replacement:
'**/.git\n' }` (plus `**/.svn`, `**/.hg` when those matched). RUN origin:
append ` && rm -rf <clone dir>/.git` to the RUN (clone dir from
ATTRIBUTION-SPEC §4.3 `output-flag` for `git clone`).

**Prediction.** `exact`, Σ claimed `J.bytes` (the visible copies). When the
origin is a COPY hidden by a chown copy, evidence adds "an earlier copy of
these files, N MB, is counted under R<copy-chown id>": the two savings are
independent and both real.

**Breakage.** An app that reads git metadata at run time (`git rev-parse`
for a version stamp) fails; pass the revision as a build ARG instead.

**Cache.** `none`.

**Conflicts.** None: junk `git-dir` is claimed by this rule only; the hidden
COPY copy is a `modified-copy` waste finding, claimed by `copy-chown`
(different bytes).

### 1.9 `no-install-recommends` — tier 2, range, cache none

**Trigger.** J `recommends-only` findings in a targetable RUN layer
(JUNK-RULES §4 defines the set and its `leaf` flag). One recommendation per
RUN, claiming every `recommends-only` finding of its layer.

**Rewrite.** Insert `--no-install-recommends` after `install` in every apt
install command of the RUN:
```
RUN apt-get update && apt-get install -y build-essential curl git
```
→
```
RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl git
```

**Prediction.** `range`: `min` = Σ `J.bytes` over findings with `leaf:
true`; `max` = Σ `J.bytes` over all claimed findings. `basis`: "visible
bytes of the packages this RUN installed that no requested package depends
on; the lower bound counts only packages nothing depends on at all, the
upper bound every package apt's resolver could have chosen to leave out".
Both from visible file sizes of the layer's `recommends-only` findings.

**Breakage.** Named per image: the three largest `R` packages and the
package that recommends each (from `P.recommends`), e.g. "`curl` loses
`ca-certificates`: HTTPS downloads fail; `git` loses `ssh-client`: SSH
remotes fail". Add the needed ones to the install line.

**Cache.** `none`.

**Conflicts.** None by construction: the docs, man pages and locale files of
those packages are `docs`/`man`/`locale` findings (JUNK-RULES category
order) and belong to `remove-docs`.

### 1.10 `remove-docs` — tier 2, exact, cache none

**Trigger.** J findings of category `docs`, `man` or `locale` in a
targetable RUN layer. One recommendation per RUN, claiming all three
categories of its layer.

**Rewrite.** Append the directories that carry bytes:
```
RUN apt-get update && apt-get install -y curl
```
→
```
RUN apt-get update && apt-get install -y curl \
 && rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/locale/*
```
Evidence adds, as prose, the dpkg `path-exclude` configuration that keeps
future installs from writing them.

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** `usr/share/doc/*/copyright` holds the licences some
organisations must ship: keep those files (`find /usr/share/doc -name
copyright`) or the licences they name; translated messages disappear.

**Cache.** `none`. **Conflicts.** None.

### 1.11 `strip-binaries` — tier 2, range, cache none

**Trigger.** J `debug-symbols` findings with `partial: true` in a
targetable RUN or COPY/ADD layer. One recommendation per target.

**Rewrite.** RUN target with at most 10 files: append
```
 && strip /usr/local/bin/hello-api
```
(`strip --strip-all`; Debian: `binutils` must be present, note when the
image has no `usr/bin/strip`). A RUN whose command is `go build`: add
`-ldflags="-s -w"` to it instead. More than 10 files, a COPY/ADD target
(binary copied from a build stage) or a `cargo build` → `rewrite: null`;
title: "Strip the binaries built on line X (in the build stage)".

**Prediction.** `range`: `min` = Σ `J.bytes`, `max` = Σ `J.bytesMax`;
`basis`: "ELF section-table sizes: symbol tables and their string tables are
the lower bound, everything not loaded at run time the upper (CONTRACTS
§2.8, held on 102 real strip results)".

**Breakage.** Stack traces lose symbol names; Go panic traces keep function
names; profilers and debuggers need the symbols.

**Cache.** `none`. **Conflicts.** None: `debug-symbols` is claimed only here.

### 1.12 `remove-dev-deps` — tier 2, exact, cache none

**Trigger.** J `dev-dependencies` findings in a targetable RUN layer whose
target has an npm, yarn or pnpm install command. One recommendation per RUN.

**Rewrite.** `npm ci` → `npm ci --omit=dev`; `npm install`/`npm i` →
`npm install --omit=dev`; `yarn install` → `yarn install --production`;
`pnpm install` → `pnpm install --prod`.

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** A build step in the same or a later RUN (`npm run build`,
`tsc`) needs the dev tools; then keep the install and add `npm prune
--omit=dev` after the build.

**Cache.** `none`. **Conflicts.** None.

### 1.13 `remove-pycache` — tier 2, exact, cache none *(new id, §6)*

**Trigger.** J `pycache` findings in a targetable RUN layer whose target has
a pip install command. One recommendation per RUN.

**Rewrite.** Append `&& find <dir> -name __pycache__ -type d -prune -exec rm -rf {} +`
where `<dir>` = the common directory of the claimed files (`/` +
`J.directory`-style prefix; the deepest directory containing every member).
Evidence adds `PYTHONDONTWRITEBYTECODE=1` as the environment alternative.

**Prediction.** `exact`, Σ claimed `J.bytes`.

**Breakage.** Every start recompiles the modules it imports (slower start,
more CPU); where the directory is read-only or not writable by the runtime
user, every start pays the compile again.

**Cache.** `none`. **Conflicts.** None.

### 1.14 `multi-stage-split` — tier 3, range, cache may-slow

**Trigger.** Both: (a) at least one J finding of category
`compiler-toolchain` or `build-cache` in any layer of the final image, base
included; (b) a lineage RUN has a command whose program (and, where given,
first word) is one of `go build`, `go install`, `cargo build`, `cargo
install`, `make`, `cmake`, `ninja`, `gcc`, `cc`, `g++`, `c++`, `clang`,
`clang++`, `rustc`, `javac`, `mvn`, `gradle`, `gradlew`, `./configure`,
`meson`, `npm run build`, `yarn build`, `pnpm build`, `tsc`, `webpack`,
`vite build`, or `pip install` while (a) holds for the same layer. One
recommendation for the final stage.

**Rewrite.**
```
FROM golang:1.27.1-alpine3.24
WORKDIR /src
COPY . .
RUN go build -o /usr/local/bin/hello-api .
CMD ["hello-api"]
```
→
```
FROM golang:1.27.1-alpine3.24 AS build
WORKDIR /src
COPY . .
RUN go build -o /usr/local/bin/hello-api .

FROM alpine:3.24    # UNCERTAIN: pick the runtime base yourself
COPY --from=build /usr/local/bin/hello-api /usr/local/bin/hello-api
CMD ["hello-api"]
```
The build stage is the original stage through its last build RUN; the
runtime stage repeats every non-layer instruction after it. `COPY --from`
paths are the `output-flag`/`make-install` targets of the build RUN
(ATTRIBUTION-SPEC §4.3); when none is known the line reads `COPY --from=build
<build output> <same path>`. The runtime `FROM` is `<image>:<tag>` with a
toolchain suffix removed when the tag has one (`golang:X-alpineY` →
`alpine:Y`, `python:X` unchanged; UNCERTAIN in general) and is marked as a
choice the user makes.

**Prediction.** `range`: `min` = Σ `J.bytes` over `compiler-toolchain` and
`build-cache` findings (all layers); `max` = `min` + Σ over `headers`,
`static-libs` and `source-archives`. `basis`: "compiler, build cache and
build-only files measured in the final filesystem; the runtime base image's
own size and the runtime libraries the build stage's -dev packages pulled
in are not counted, so the real saving can differ in both directions".

**Breakage.** The runtime stage lacks the shared libraries the build's
-dev packages installed (`libpq-dev` → `libpq5`), interpreters, CA
certificates and users; every runtime dependency must be installed in the
final stage and tested.

**Cache.** `may-slow`; `cacheReason`: "the COPY --from step re-runs whenever
the build stage's output changes, and the build stage no longer shares
layers with the final image".

**Conflicts.** Claims `compiler-toolchain`, `headers`, `static-libs`,
`build-cache`, `source-archives`, which `remove-compilers` (§1.15) and
`cache-mount` (§1.5) also claim. Resolution by §3: `cache-mount` (tier 1)
keeps `build-cache`; between the two tier-3 rules the larger prediction
wins and on a tie this rule (earlier in the catalogue).

### 1.15 `remove-compilers` — tier 3, range, cache none

**Trigger.** J `compiler-toolchain` findings in a targetable RUN layer
(installed by that RUN). One recommendation per RUN.

**Rewrite.** dpkg: append
```
 && apt-get purge -y --auto-remove build-essential
```
naming the named packages of the RUN's install commands that JUNK-RULES row
13 matches; apk: turn `apk add gcc musl-dev` into `apk add --virtual
.build-deps gcc musl-dev` and append ` && apk del .build-deps`. A
path-matched toolchain (`usr/local/go`) in a user layer → `rewrite: null`.

**Prediction.** `range`: `min` = Σ `compiler-toolchain` `J.bytes` of the
layer; `max` = `min` + Σ `headers` and `static-libs` `J.bytes` of the
layer. `basis`: "package files measured in this layer; whether headers and
static libraries are needed by a later compile is unknown".

**Breakage.** A later RUN or first-run compile (pip building C extensions,
node-gyp, JITs) fails; `--auto-remove` also removes libraries only the
toolchain depended on, so check for other users.

**Cache.** `none`.

**Conflicts.** With `multi-stage-split` (§1.14) on the same findings; §3
decides.

### 1.16 `base-swap-alpine` — tier 3, none, cache none

**Trigger.** `var/lib/dpkg/status` is visible and `lib/apk/db/installed` is
not. `instructions` = the final stage's FROM. No claims.

**Rewrite.** When `StageFrom.image` is `python`, `node`, `golang`, `ruby`,
`php`, `rust`, `haskell` or `elixir` and the tag has no `alpine` in it:
`FROM python:3.13.15-slim-trixie` → `FROM python:3.13.15-alpine` (UNCERTAIN:
the tag is a guess at the naming convention). Otherwise `rewrite: null`;
title: "Consider an Alpine base and the apk equivalents of the N packages
this image installs".

**Prediction.** `none`; `reason`: "base image sizes are not bundled, and the
musl C library changes what the app needs".

**Evidence.** "The base image's layers hold N MB" (from
`AL.baseLayerCount`, when known); "N dpkg packages are installed".

**Breakage.** musl instead of glibc: prebuilt wheels and native npm modules
may not exist (manylinux → musllinux), DNS resolution and locale behaviour
differ, glibc-only binaries do not run.

**Cache.** `none`. **Conflicts.** None (no claims).

### 1.17 `base-swap-distroless` — tier 3, none, cache none

**Trigger.** The image config's `entrypoint` (else `cmd`) has a first word
whose basename is not a shell (`sh`, `bash`, `dash`, `ash`, `zsh`) and which
resolves to a visible `file` entry with `elf` non-null: an absolute path is
looked up directly, a bare name through the config's `PATH` (default
`usr/local/sbin:usr/local/bin:usr/sbin:usr/bin:sbin:bin`); and `bin/sh` is
visible. `instructions` = the final stage's FROM. No claims.

**Rewrite.** A two-stage template like §1.14 whose runtime `FROM` is
`gcr.io/distroless/static-debian12` when the ELF has no `.interp` section
(static), else `gcr.io/distroless/base-debian12`; `CMD` in exec form
unchanged.

**Prediction.** `none`; `reason`: "the distroless base's size is not
bundled and the dynamic libraries the binary needs are not resolved".

**Breakage.** No shell: shell-form `CMD`/`ENTRYPOINT`, `curl`/`wget`
health checks and `docker exec sh` stop working; a dynamic binary needs
every shared library copied in.

**Cache.** `none`. **Conflicts.** None.

### 1.18 `reorder-instructions` — tier 3, none, cache improves

**Trigger.** In one stage of the lineage: a `COPY`/`ADD` `X` with a source
`.`, `./` or `*` (the whole context), followed later by a RUN `Y` with a
dependency-install command (`npm ci`, `npm install`/`i` without package
arguments, `yarn`/`yarn install`, `pnpm install`, `pip install -r F`,
`poetry install`, `pipenv install`, `bundle install`, `go mod download`,
`cargo fetch`, `composer install`, `mvn dependency:go-offline`), with no
`COPY`/`ADD` between `X` and `Y` whose sources are all manifest files of
that manager. One recommendation per (`X`, `Y`).

**Rewrite.** Manifest files per manager: npm `package.json
package-lock.json`; yarn `package.json yarn.lock`; pnpm `package.json
pnpm-lock.yaml`; pip the `-r` file(s); poetry `pyproject.toml poetry.lock`;
pipenv `Pipfile Pipfile.lock`; bundler `Gemfile Gemfile.lock`; go `go.mod
go.sum`; cargo `Cargo.toml Cargo.lock`; composer `composer.json
composer.lock`; mvn `pom.xml`.
```
COPY . .
RUN npm ci
```
→
```
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
```
(`lineStart` = `X.lineStart`, `lineEnd` = `Y.lineEnd`; lines between them
copied verbatim after the install).

**Prediction.** `none`; `reason`: "changes build caching, not image size".

**Breakage.** Install scripts that read other files (postinstall hooks,
local path dependencies, workspaces) fail before the full COPY.

**Cache.** `improves`; reason in evidence: "dependency installation is
cached until the manifest changes instead of on every source edit".

**Conflicts.** None (no claims).

### 1.19 Rules never included

`docker build --squash`, UPX: DESIGN §10, never recommended.

## 2. Ranking

`Report.recommendations` is sorted by: `tier` ascending; then `rankBytes`
descending where `rankBytes` = `bytes` for `exact`, `min` for `range`, −1
for `none`; then `max` descending for ranges; then catalogue order (§1);
then `id`. A superseded recommendation ranks by its recomputed prediction.
No numeric risk score exists anywhere (DESIGN §10).

## 3. Double counting

Two recommendations claiming the same finding id are resolved, processing
finding ids in ascending order (`J1` before `J2`, waste before junk):

1. The lower tier keeps the claim.
2. Same tier: the larger **bound** keeps it, where bound = `bytes` (exact),
   `max` (range), 0 (none), computed from the rule's own claims before any
   resolution.
3. Same bound: the rule earlier in §1.

The loser drops the claim, recomputes its prediction from its remaining
claims by its own formula (`exact` → Σ remaining; `range` → the rule's
formula on the remaining findings; nothing left → `{ kind:'none', reason:
'every byte here is counted under R<winner>' }`), sets `supersededBy` to
the winner's id, and `countsTowardTotal` = whether any claim remains.
`Headline` and every total sum only recommendations with
`countsTowardTotal: true`, so no byte is counted twice. Rules whose claims
are disjoint by construction never meet here: the only overlaps in v1 are
`multi-stage-split` ↔ `remove-compilers` (compiler-toolchain, headers,
static-libs) and `multi-stage-split` ↔ `cache-mount` (build-cache).

Byte-level overlap between *findings* cannot occur: WASTE-SPEC puts every
hidden `file` entry in exactly one waste finding, JUNK-RULES puts every
visible file in at most one junk finding, and a byte is hidden or visible.

## 4. Headline

```
tier1Bytes       = Σ prediction.bytes over tier 1, exact, countsTowardTotal
tier2ExactBytes  = Σ prediction.bytes over tier 2, exact, countsTowardTotal
tier2Range       = { min: Σ min, max: Σ max } over tier 2, range, countsTowardTotal
tier3Count       = number of tier 3 recommendations (superseded ones included)
text             = `Tier 1 changes reach ${fmt(tier1Bytes)}. Further savings need structural changes you must verify.`
```
with `fmt(b) = (b / 1e6).toFixed(1) + ' MB'`. The sentence is fixed even
when `tier1Bytes` is 0 ("Tier 1 changes reach 0.0 MB. …"). Degraded mode
(`history-json`) has no findings, no recommendations and an all-zero
headline (CONTRACTS §2.9).

## 5. Deliberately not in v1

- A generic `.dockerignore` rule for COPY'd files later deleted or never
  used: only `.git` is recognisable without running the app.
- Bytes stored by a COPY/ADD and deleted by a later RUN: reported as waste,
  claimed by nobody (merging a COPY into a RUN is not a rewrite).
- Avoiding the rewrite of base files by upgrades (fixture `a`: 33 MB of
  `base-by-user` waste from `libc6`, `perl-base`, …): needs a base image
  whose packages match, which an offline tool cannot look up.
- Removing `tmp`, `logs`, `test-dirs` and `source-archives` junk: reported,
  no rewrite; the safe subset is app-specific.
- `-slim` base variants (`python:3.13-slim`, `debian:13-slim`): a base swap
  without a number; v1.1 with `base-swap-alpine`'s mechanics.
- Compressed pull-size predictions (DESIGN §9).
- Go `-trimpath`/`CGO_ENABLED=0` static builds, Rust `strip = true`
  profiles, JDK → JRE/jlink swaps: no measurable prediction in v1.
- Removing `usr/lib/locale` (breaks any `LANG` but C) and time zone data.
- Cache mounts for apt, apk and pip caches as their own recommendation:
  mentioned in the prose of §1.2–§1.4, since the same bytes are claimed there.
- Reordering beyond manifest-first (`COPY` frequency heuristics need git
  history the tool does not have).
- `COPY --link`, `--squash`, history rewriting, UPX.
- Deduplicating identical content across different paths (DESIGN §12,
  v1.1).

## 5.1 Amendments (2026-11-16)

Measured on real builds (fix, rebuild, compare the stored bytes and the final
filesystem path by path); `engine/rules.js` implements them.

- **Every rule.** A line whose text differs from the image history (edited
  after the build) gets no rewrite, and a tier-1 recommendation that needs it
  is reported in tier 2 with the reason. The same holds for a RUN recorded
  behind a shell that is not a POSIX shell.
- **1.1 merge-create-delete** also claims the `overwritten` and
  `modified-copy` findings whose two instructions both lie inside the merged
  span: one RUN stores only the last version of a file.
- **1.5 cache-mount** saves everything the layer left in the directories the
  rewrite empties, a tool's log files beside its cache included. `--mount` is
  offered only for an image BuildKit built; otherwise the cache is removed in
  the same RUN.
- **1.6 copy-chown** also covers `chmod -R MODE` with an octal mode
  (`COPY --chmod=MODE`, BuildKit only). `COPY --chown`/`--chmod` apply to
  everything the COPY writes, the parent directories it creates included. The
  rewrite is therefore offered only when every entry of the COPY's layer is
  stored again by the recursive command's layer or already had the owner
  (mode) it gives; otherwise the recommendation stays, without a rewrite.
- **1.12 remove-dev-deps** counts a development package whole, its
  `package.json` included. When the layer holds
  `node_modules/.package-lock.json` the prediction is a range: the packages
  (measured) up to that plus the lockfile's size, since npm rewrites the
  lockfile smaller. Copies a later chown stored are counted under the chown
  finding.
- **2. Compressed sizes.** Predictions are uncompressed bytes. The
  compressed-size check of the command line uses the stored layer blobs, or,
  for an archive of uncompressed layers, the layers gzip'd at level 6 and
  labelled an estimate.

## 6. Deltas to CONTRACTS.md

1. §2.9 rule table gains `chown-before-run` (2, exact, none) and
   `remove-pycache` (2, exact, none).
2. §2.9 `Rewrite` gains `file: 'Dockerfile' | '.dockerignore'`.
3. §2.9 double counting: `countsTowardTotal` is false only when no claim
   remains (§3); `supersededBy` names the winner of the last lost claim.
4. §2.10 `Headline.text` uses `fmt(b) = (b / 1e6).toFixed(1) + ' MB'`;
   ranking within a tier uses the exact bytes or the range minimum (§2).
5. §2.9 `Recommendation.evidence` may carry prose alternatives (cache
   mounts, `path-exclude`) as sentences that state a fact and name the
   option; they are not predictions.
6. `expected.json` `mustRecommend` / `mustNotRecommend` for the fixtures
   (checked by the rules tests):

| Fixture | mustRecommend | mustNotRecommend |
|---|---|---|
| a | clean-apt-same-run, no-install-recommends, remove-docs, remove-compilers, base-swap-alpine | merge-create-delete, clean-apk-cache, pip-no-cache-dir, cache-mount, copy-chown, chown-before-run, dockerignore-git, multi-stage-split, reorder-instructions, base-swap-distroless |
| a-fixed | no-install-recommends, remove-docs, remove-compilers | clean-apt-same-run, merge-create-delete |
| a-legacy | clean-apt-same-run, remove-compilers | merge-create-delete |
| b | cache-mount, copy-chown, chown-before-run, dockerignore-git, reorder-instructions, base-swap-alpine; remove-dev-deps once `fixtures/captured/b.json` exists (UNCERTAIN until then) | clean-apt-same-run, merge-create-delete, pip-no-cache-dir, multi-stage-split, remove-compilers |
| c | cache-mount, strip-binaries, multi-stage-split, base-swap-distroless | base-swap-alpine, clean-apt-same-run, remove-compilers, merge-create-delete |
| d | pip-no-cache-dir, remove-pycache, base-swap-alpine | clean-apt-same-run, reorder-instructions, multi-stage-split, remove-compilers, no-install-recommends, merge-create-delete |
| d-multistage | base-swap-alpine | pip-no-cache-dir, remove-pycache, reorder-instructions |
| e | clean-apk-cache | clean-apt-same-run, base-swap-alpine, merge-create-delete |
| f | merge-create-delete | clean-apk-cache, copy-chown |
| g | (none) | every tier-1 rule |

`strip-binaries` on `a` and `d` is UNCERTAIN until measured (unstripped
ELF files exist in their user layers but may all be ET_REL objects inside
toolchain paths).
