# DESIGN.md — Container reslim Tool

Status: design settled, v1 scope fixed. No code yet.
This document is the source of truth for *what* the tool does and *why*.
`CONTRACTS.md` defines module boundaries and data shapes. Spec files
(`WASTE-SPEC.md`, `ATTRIBUTION-SPEC.md`, `RULES-CATALOGUE.md`) define exact rules.
If a spec and this document disagree, raise it — don't silently pick one.

---

## 1. What the tool is

A browser-based, fully offline tool that reads a container image (and optionally
its Dockerfile) and answers three questions:

1. **Where did the size go?** Bytes attributed to the specific Dockerfile line,
   and where possible to the package or file group inside that line.
2. **What's wasted?** Bytes stored in the image that the final filesystem never
   shows, plus build-time junk that shipped to production.
3. **What should change?** Concrete Dockerfile rewrites, each with an honest
   prediction of the saving and a risk tier.

### Constraints

- Browser only. No backend. No Docker daemon.
- Fully offline. No network requests at runtime.
- No build step. Dependencies vendored and committed. Plain ES modules.
- Must work on real images (multi-GB), not toy examples.
- UI is out of scope for this document.

### Core principle

**Measure, don't predict.** Every number shown is labelled with how it was
obtained: measured, estimated with a range, or not predictable. A confident
wrong number is the worst failure this tool can have. An honest "unknown" is
acceptable.

---

## 2. Positioning

Existing tools cover parts of this:

- **dive** already shows per-layer file trees, wasted space, and an efficiency
  score.
- **hadolint** already lints Dockerfiles for bad patterns.
- **SlimToolkit** shrinks images by running them and tracing which files are
  used.

This tool's differentiators:

- Waste and size tied to **specific Dockerfile lines and packages**, not
  anonymous layers.
- **Recommendations with predicted savings and risk tiers**, not just findings.
- **Offline in the browser** — users can analyse proprietary images without
  uploading them anywhere.

---

## 3. Glossary

- **Layer** — a tar archive holding the files one build step added or changed.
  An image is a stack of layers.
- **Whiteout** — a marker file named `.wh.<name>` in a layer that hides a file
  from earlier layers. The hidden file's bytes remain stored.
- **Opaque directory** — marker `.wh..wh..opq` meaning "ignore everything this
  directory contained in earlier layers".
- **Multi-stage build** — a Dockerfile with several `FROM` sections; only the
  last stage becomes the image.
- **BuildKit** — Docker's current build engine. Records build history in a
  different format from the old ("legacy") builder.
- **Config history** — the list of build steps stored inside the image, each
  with the command text (`created_by`) and whether it produced files
  (`empty_layer`).
- **OCI layout** — the standard image format (`index.json` + `blobs/`). Newer
  `docker save` output uses it.
- **ELF** — the format of Linux executables. Its section table lists named
  parts of the binary with exact sizes.
- **DWARF / symbol table** — debug information inside a binary. Removed by
  stripping.
- **Package database** — the package manager's record of which package
  installed which files (dpkg, apk, pip `RECORD`).
- **Build cache** — Docker reuses a step's result if that step and all steps
  before it are unchanged.

---

## 4. Size definition

- The primary size is **uncompressed** (bytes on disk). It is the only size that
  can be computed exactly.
- Compressed (registry pull) size is **not predicted** for rewrites.
- Base-image layers and the user's own layers are **reported separately**.
  Base layers are often shared across many images on a host, so shrinking them
  may save less real disk than the per-image number suggests.
- The tool never promises a target size.

---

## 5. Inputs

| Input | Role | Unlocks | Cannot provide |
|---|---|---|---|
| `docker save` tar | **Primary** | Full file list per layer, whiteouts, ownership/permission changes, file contents for hashing, package databases, ELF headers, config history | Runtime file usage, build times, which lines change often, whether a removal breaks the app |
| Dockerfile | **Strongly recommended companion** | Line numbers, stages, the text of rewrites | Any size on its own |
| `docker history --no-trunc` (JSON) | **Degraded "quick look" mode** | Size per layer, command per layer | Anything inside a layer |
| OCI manifest only | **Not supported in v1** | Little beyond history | — |
| Registry fetch | **Not possible** | — | Needs network; registries block browser cross-site requests |

### Reading large tars

- Stream the file piece by piece. Never load a whole tar or layer into memory.
- Tar is sequential, so streaming parse works.
- Gzip layers: browser built-in `DecompressionStream`. No dependency.
- zstd layers: **not supported in v1**. Fail with a clear message.
- Content hashing only for files whose size collides with another file's.
  Never hash everything.

---

## 6. Where the real difficulty is

In priority order:

1. **Aligning layers to Dockerfile lines.** Must handle base-image history
   entries, multi-stage builds (only final stage present), empty layers,
   legacy vs BuildKit `created_by` formats, `ARG` substitution, heredocs, and a
   Dockerfile edited since the build. Must detect mismatch and say so. A
   wrong silent match is unacceptable.
2. **Attributing bytes inside a multi-command RUN.** Partly principled, partly
   heuristic. See §8.
3. **Honest predictions.** The largest savings (multi-stage, base swap) are the
   least predictable and the riskiest. See §9.

Waste detection itself (§7) is bookkeeping, not research — but it must be
exactly right.

---

## 7. Waste

Waste = bytes stored in some layer that the final filesystem does not show as
that content.

| Kind | Detection | Accuracy |
|---|---|---|
| Deleted | Whiteout in a later layer hides a file | Exact |
| Opaque replacement | Opaque marker hides a directory's earlier contents | Exact |
| Overwritten | Same path written again in a later layer | Exact |
| Modified copy | Same path and content, different owner/mode/mtime in a later layer (e.g. `chown -R`, `chmod -R`) | Exact when content equality is proven (hash); otherwise flagged |
| Build junk | Known paths (caches, docs, headers, compilers, `.git`, bytecode caches, dev dependencies) present in the final image | Exact size; removal safety varies by tier |

Rules:

- Hard-linked bytes count once.
- Waste caused by the user deleting base-image files is reported separately from
  waste inside the user's own layers.
- Modified copies (`chown -R`, `chmod -R`) are a first-class finding. They are
  common and can double an application directory.

Exact rules live in `WASTE-SPEC.md`.

---

## 8. Attribution inside a RUN

It is **partly principled, partly heuristic**. Every attribution carries a
confidence level.

### Principled — package databases

- dpkg per-package file lists and installed sizes.
- apk installed database.
- pip `dist-info/RECORD`.
- `node_modules` directory structure plus `package.json`.

Package → specific command: apt's history log (`/var/log/apt/history.log`)
records each command line and the packages it installed, including dependencies
pulled in automatically. When present, this ties bytes to one command in a
chain. When absent, attribution stops at "this RUN installed these packages".

### Heuristic — files no package owns

- Match paths mentioned in the command text against paths that appeared
  (`tar -C`, `wget -O`, `curl -o`, `cp`/`mv` targets, `make install` prefixes).
- Good for explicit extract/download commands. Poor for build scripts.
- File timestamps: tiebreaker only. Package managers preserve package
  timestamps and reproducible builds reset them.

### Unattributable

Reported honestly as "unattributed within this RUN: N MB", with the largest
directories listed. Never split arbitrarily.

### Framing

The actionable output is attribution to **packages and file groups** ("the
compiler toolchain, 300 MB, still present"). The command index inside a chain is
a label, not the product.

Exact rules live in `ATTRIBUTION-SPEC.md`.

---

## 9. Predictions

| Accuracy | Changes |
|---|---|
| **Exact** (within a few percent, uncompressed) | Merge create-then-delete into one layer; clean caches in the same RUN; `.dockerignore` for files visible in the image; replace `chown -R` with `COPY --chown`; strip binaries (sizes read from ELF section table) |
| **Range** | `--no-install-recommends` (which packages were recommends-only is known, resolver outcome is not); multi-stage split (toolchain size known, which runtime libraries must be copied is not) |
| **None — do not give a number** | Base image swap (Debian → Alpine / distroless); compressed pull size |

Package size catalogues and base-image size tables are **not bundled**. They go
stale, vary by architecture and distro version, and an offline tool cannot
refresh them.

---

## 10. Recommendation tiers

Tiers are ordinal. **No numeric risk scores.** Ranking is by tier first, then
megabytes saved within a tier.

### Tier 1 — stated as fact

Changes that do not alter what the app sees at runtime.

- Delete files in the same layer that creates them.
- Clean package caches and apt lists in the same RUN, or use BuildKit cache
  mounts (`RUN --mount=type=cache`).
- `pip --no-cache-dir`, `apk --no-cache`.
- `COPY --chown` instead of a later `chown -R`.
- `.dockerignore` for `.git` (note: rare apps read git info at runtime).

### Tier 2 — probably safe, test it

- `--no-install-recommends` (known breakage: `curl` without `ca-certificates`
  breaks HTTPS).
- Remove docs and man pages (some organisations must keep license files).
- Strip binaries (harder crash debugging; Go panic traces survive).
- Remove unused dev dependencies.

### Tier 3 — might break the build or the app

Named as options. **No predicted number** unless the prediction is a range per
§9.

- Multi-stage split (known breakage: build needs `libpq-dev`, runtime needs
  `libpq5`).
- Remove compilers (some packages compile at install or first run).
- Base image swap to Alpine (different C library, DNS and compatibility
  differences) or distroless (no shell: shell entrypoints and `curl`
  health checks break).
- Reorder instructions.

### Never recommended

- `docker build --squash` — removes waste but destroys layer sharing.
- UPX binary compression — slower startup, antivirus false positives.

### Double-counting

Two rules claiming the same bytes must never both count toward a total.

### Headline summary

The report always leads with an honest split:
"Tier 1 changes reach X MB. Further savings need structural changes you must
verify."

Exact rules live in `RULES-CATALOGUE.md`.

---

## 11. Build cache tradeoff

The tool does **not** model build times. It cannot know them, and cannot know
which lines change often without the project's git history.

Each recommendation carries one plain label:

- **No cache impact** — e.g. cleanup inside the same RUN.
- **Improves caching** — e.g. cache mounts.
- **May slow rebuilds** — e.g. merging steps X–Y into one RUN; moving a
  frequently edited `COPY` earlier. The reason is stated.

---

## 12. v1 scope

### In

- Input: `docker save` tar (legacy and OCI layouts, gzip or uncompressed
  layers) plus optional Dockerfile.
- Degraded mode: `docker history` JSON paste, layer-level only, clearly
  labelled.
- Layer ↔ instruction alignment with explicit mismatch warning.
- Size per instruction; largest directories per layer; base vs user layers
  separated.
- Exact waste: deleted, opaque, overwritten, modified copy.
- Build-junk classifier with measured sizes.
- Package attribution: dpkg and apk; pip `RECORD`; `package.json`
  dev dependencies; apt history log.
- ELF section reading for strip savings.
- Tier 1 recommendations with exact savings; Tier 2 with labelled estimates;
  Tier 3 as named options.
- Cache labels on every recommendation.

### Out (deliberately)

| Left out | Why |
|---|---|
| Splitting a RUN beyond package ownership and path matching | No principled method without executing commands |
| Compressed size predictions | Not computable without recompressing |
| Base-image size numbers | Needs stale bundled data |
| Numeric cache or risk scores | Fake precision |
| RPM images (Fedora/RHEL) | SQLite package DB needs a vendored WASM SQLite — v1.1 |
| zstd layers | No built-in browser decoder — v1.1 |
| Cross-path duplicate content detection | Real but lower yield than modified copies — v1.1 |
| Runtime usage analysis | Requires running the container (SlimToolkit territory) |
| Registry fetching | Needs network; blocked from browsers |
| Windows images | Different layer format |
| Images built without a Dockerfile (Jib, ko, Nix) | No lines to attribute to |

---

## 13. Architecture principles

- Analysis engine = pure ES modules, **no DOM access**. The same code runs in
  the browser and under Node for tests.
- Each module has one responsibility and communicates only through shapes in
  `CONTRACTS.md`.
- Test fixtures are real images built by `fixtures.sh`, stored as index JSON
  **without file contents** so they can be committed.
- Tests run by opening `tests.html` and by running Node.
- Prediction accuracy is validated against real rebuilt images: fixture `a`
  vs `a-fixed`.

---

## 14. Validation plan

Fixture images (built by `fixtures.sh`, base tags pinned):

| Fixture | Exercises |
|---|---|
| a | Debian, long chained RUN, build-essential, no cleanup |
| a-fixed | Same image with cleanup in the same RUN — checks prediction accuracy |
| a-legacy | Same as `a` via legacy builder, if available — history format variety |
| b | Node app, `COPY . .` with `.git`, later `chown -R` |
| c | Go app, single-stage, unstripped binary |
| d | Python, pip cache, plus multi-stage variant |
| e | Alpine, `apk add` with and without `--no-cache` |
| f | File created then deleted later; directory `rm -rf` then recreated |

v1 is done when:

- Every fixture produces a report.
- Every Tier 1 exact prediction on `a` lands within a few percent of `a-fixed`'s
  real size.
- A final audit finds no wrong, overstated, or double-counted claims.

---

## 15. Open questions

- **Layer compression in `docker save`** across current Docker, containerd image
  store, and Podman — verify with real exports.
- **How often the apt history log survives** in real images. If usually
  deleted, package → command mapping falls back to heuristics more often.
- **Full set of `created_by` formats** (heredocs, `COPY --from`, `ONBUILD`) —
  collect real samples early.
- **Whether dive's CI output** is stable enough to accept as an input — v1.1 at
  earliest.
- **Browser performance** at 100k+ files and multi-GB tars, especially on
  mobile — measure, don't assume.