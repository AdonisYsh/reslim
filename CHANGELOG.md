# Changelog

All notable changes to reslim are recorded here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Compatibility

The following are covered by semantic versioning: a change to any of them
in a way that breaks existing use is a major version change.

- **CLI flags**: names, meanings and defaults of every option `reslim --help` lists.
- **Exit codes**: `0` all checks passed; `1` a check failed; `2` usage or input
  error; `3` the analysis failed; `130` and `143` interrupted (SIGINT and SIGTERM).
- **JSON report**: the `schemaVersion` field. Its value changes when a field is
  removed or changes meaning; fields may be added without a change.
- **GitHub Action**: the inputs and outputs listed in `action.yml`.

Text output, Markdown, SARIF and the wording of recommendations are not
covered and may change in any release.

## [Unreleased]

### Added

- JSON report: `layers[].markerBytes` and `totals.markerBytes`, the bytes
  carried by entries that are not files (whiteout, opaque and root entries
  with a body, root-level AUFS metadata; 0 for history-only layers).
  `visibleBytes + wasteBytes + markerBytes = contentBytes`; the bytes count
  toward `--max-size` and are not in `totals.base` or `totals.user`. The
  schema now caps its lists (`maxItems`: 5, 8, 15, 20, 25) as the code does.
- Error `WHITEOUT_NAME_INVALID` (exit 2): a whiteout whose name targets
  nothing, `.` or `..`, which containerd refuses to apply. A bare `.wh.` is
  now an error, not a whiteout of nothing.
- Dockerfile issue `EMPTY_COMMAND` (error): an operator (`&&`, `||`, `;`) with
  no command on one side; no fix edits that `RUN`.
- Warning `BASE_INSPECT_TOO_LARGE`: a base `image inspect` that reached the
  16 MiB cap was reported as `BASE_PULL_FAILED`.
- `docs/codes.md`, the list of error and warning codes; README documents every
  option of `--help` and every rule id, and a test keeps both complete.
- A test that every `tests/*.test.js` is registered in `tests/all.js`.

### Changed

- `NOT_A_TAR` also covers numeric fields beyond ±2^53, negative or unsafe
  sparse sizes and map entries, sparse maps and old-GNU extension chains over
  8 MiB, and PAX global records over 256 records or 8 MiB.
  `IMAGE_TOO_LARGE` also covers outer-archive member names over 32 Mi
  characters.
- `WHITEOUT_INVALID` is now only for whiteout, opaque and root entries that
  carry data. `TAR_PAX_INVALID` lists the first 20 and then one warning with
  `details.unlisted`.
- The ELF budget (64 MiB) estimates the retained heap, not the file sizes;
  `ELF_BUDGET_EXCEEDED` says "memory limit".
- An unusable `TMPDIR` ends the run with exit 2 (it was 3).
- `--timeout`, SIGINT and SIGTERM also cover staging the inputs (a copy
  across filesystems stops between 4 MiB chunks) and the probes. `main()`
  exits 143 on SIGTERM.
- Each run removes the `TMPDIR/reslim-XXXXXX` directories a killed run left
  (`owner.json` names a dead process, or 24 hours past its deadline); an
  internal error cleans its own.
- `copy-chown` is safe only when the chown follows the COPY directly (inert
  `ENV`, `LABEL`, `ARG`, `EXPOSE`, `STOPSIGNAL`, `HEALTHCHECK`, `CMD`,
  `ENTRYPOINT`, `SHELL`, `MAINTAINER` and `ONBUILD` may sit between);
  otherwise it is a review item.
- `reorder-instructions` places the manifests by their path in the build
  context and names only manifests the COPY brought in.
- The fix for `dockerignore-git` removes a version-control directory (`.git`,
  `.svn`, `.hg`, `.bzr`) only by its exact name: `/bin/evil.git` is no metadata.
- The job summary is capped by bytes, not characters.
- A path message no longer repeats its label ("Dockerfile Dockerfile: …").
- The tar reader's memory is capped (extension records, sparse maps, global
  PAX records).
- README: not released yet, so the image and Action instructions apply from
  the first release; reslim is not on npm. The memory use per entry (150,000
  entries about 284 MB, 600,000 about 711 MB, 2,000,000 about 1.3 GB) and the
  5,000,000-entry ceiling are documented, and a `.dockerignore` that is not a
  regular file stops a `--fix` run with exit 2. `tools/check-types.mjs` is
  described as the typedef drift check it is.
- CI runs on Node 22.22.0, 22, 24.13.0, 24 and 25; the release image is built
  with reproducible layer timestamps (`SOURCE_DATE_EPOCH`, `rewrite-timestamp`).

### Fixed

- A sparse or negative entry size could lower the size a `--max-size` check
  saw; every layer byte is now counted and such a header is refused.
- The check that a fix changed nothing it should not have is linear in the
  size of the file, and no fix is made to a `RUN` of more than 20,000 words.
- With `--fix` and a `.dockerignore` change, both files are checked before
  either is written, so a refused Dockerfile no longer leaves `.dockerignore`
  changed.

### Security

- Report files are written with `O_NOFOLLOW`: a link put at the output path
  after the check is not followed.
- The PR-report workflow checks the listing of the artifact's zip before it
  reads anything from it.

## [0.1.0] - 2026-11-28

### Added

- Layer-by-layer measurement of a container image: which bytes are hidden
  in layers that a later layer deletes or rewrites, and how much of the image
  is the base image and how much is the project's own layers.
- Recommendations with a level of safe, review or structural. Safe rewrites
  are measured in the layer tars and can be applied to the Dockerfile with
  `--fix`; every rewrite is re-parsed and checked before it is written.
- Rules for package-manager indexes and caches (apt, apk, dnf/yum/zypper,
  pip, uv, poetry, npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer,
  ccache), `.git` in the image, archives left beside what was unpacked from
  them, recommended packages, documentation, unstripped binaries, development
  dependencies, Python bytecode, and compilers or a JDK in a run-time image.
- Input from an image reference (through docker or podman), a `docker save`
  archive, or stdin.
- Checks with `--max-size`, `--max-compressed-size`, `--max-savings` and
  `--baseline` with `--max-growth`, and `--ignore` for individual findings.
- Output as text, Markdown, JSON, SARIF and GitHub annotations.
- A GitHub Action with a job summary, Dockerfile annotations, pull request
  comments and outputs for the size, savings, report and exit code.
- A container image, and a command line that runs on Node 22.22, 24.13, 25.3 or
  newer with no dependencies.
- A two-process design: the analysis runs under Node's permission model on
  private copies of the tool and its inputs, and the container engine is
  called only by the supervisor.
- A JSON Schema for the report (`schemas/report.v1.schema.json`) and a field
  reference (`docs/json.md`). The four legacy `headline` fields are marked
  deprecated.
- SARIF output carries one `error` result per failed check (`check/<name>`),
  so code scanning shows why a job failed.
- Releases run the tests, type check and scanners of `ci.yml` first, create a
  GitHub Release from this file, and move the image's `latest` tag only for
  the highest version. The image corpus is run by hand before tagging.
- CONTRIBUTING.md, a pull request template and a bug report form.
- An `engine` input for the Action.
- `BASE_PULL_REFUSED` and `BASE_PULL_FAILED` warnings when `--pull-base`
  did not pull the base image.

### Security

- The analysis runs in a separate process under Node's permission model,
  on private copies of the tool and its inputs in a temporary directory with a
  random name and no links; only the supervisor calls the container engine.
- Before it reads any input the analysis process is locked down: only the
  built-in modules it needs can load, and sockets, `fetch`, process signals,
  native bindings, `node:sqlite`, run-time V8 flags and diagnostic files are
  unavailable.
- On Linux the analysis also runs in its own namespaces when the system
  allows it: bubblewrap (own network, processes and file system), else
  `unshare` (own network, processes and a minimal root). The report says what
  applied in `meta.isolation`.
- Node 22.22, 24.13, 25.3 or newer is required (CVE-2025-55130). Before each
  run reslim tries to make a link past its grants under the permission model
  and refuses to run (exit 2) on a Node that lets it.
- The supervisor reads the analysis process's channel with limits on message
  size, nesting and count, one request at a time (Linux and macOS), and
  ignores SIGUSR1 so the debugger cannot be opened.
- The supervisor inspects only the base images the Dockerfile or `--base`
  names, passes on only the fields the analysis reads, caps the size of every
  file it writes for the analysis, and stops an analysis that fills the disk.
- A `--fix` or `.dockerignore` change is written only when it is exactly a
  shape reslim's rules make, in printable ASCII, once per output; the job
  summary has a total cap.
- `--pull-base` does not pull from an IP address, localhost, a name without a
  dot, a `.local` or `.internal` name, or a wildcard-DNS name (`*.nip.io`,
  `*.sslip.io`, and others); name such a base with `--base`.
- The Action strips its token and every `INPUT_*` variable before starting the
  command; container engines get an allowlisted environment only; the
  analysis's output cannot issue workflow commands.
- Pattern matching on hostile input (globs, Dockerfile directives, secret
  scrubbing, workflow-command guarding, dpkg relations) runs in linear time.
- The Action's pull request comment is replaced only when it is its own (by
  author and a per-step key).
- Every byte of every regular file in a layer counts toward the size checks,
  whatever its name; which files are visible follows containerd.
- Checks fail closed: a file that is not a Dockerfile is an input error, a
  Dockerfile that matches none of the image cannot pass `--max-savings`, and
  a flag given twice is an error instead of silently replacing the first.
- `--` ends the options, and the Action passes the image after it; the
  Action's reports go only to the workspace or the runner's temp directory.
