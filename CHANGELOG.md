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

## [0.1.0] - Unreleased

### Added

- Layer-by-layer measurement of a container image: which bytes are hidden
  in layers that a later layer deletes or rewrites, and how much of the image
  is the base image and how much is the project's own layers. Every layer
  byte counts: the JSON report carries `layers[].markerBytes` and
  `totals.markerBytes`, the bytes carried by entries that are not files
  (whiteout, opaque and root entries with a body, root-level AUFS metadata; 0
  for history-only layers), and `visibleBytes + wasteBytes + markerBytes =
  contentBytes`. They count toward `--max-size` and are not in `totals.base`
  or `totals.user`.
- Recommendations with a level of safe, review or structural. Safe rewrites
  are measured in the layer tars (file bytes: the 512-byte tar header of each
  entry is not counted) and can be applied to the Dockerfile with `--fix`;
  every rewrite is re-parsed and checked before it is written, and one that
  cannot be verified is a review item.
- Rules for package-manager indexes and caches (apt, apk, dnf/yum/zypper,
  pip, uv, poetry, npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer,
  ccache), `.git` in the image, archives left beside what was unpacked from
  them, recommended packages, documentation, unstripped binaries, development
  dependencies, Python bytecode, and compilers or a JDK in a run-time image.
  `copy-chown` is safe only when the chown follows the COPY directly (inert
  `ENV`, `LABEL`, `ARG`, `EXPOSE`, `STOPSIGNAL`, `HEALTHCHECK`, `CMD`,
  `ENTRYPOINT`, `SHELL`, `MAINTAINER` and `ONBUILD` may sit between), else a
  review item; `clean-apt-same-run`, `clean-apk-cache` and `clean-rpm-cache`
  treat any later command of that package manager (`apt-cache`, `apk search`,
  `repoquery`, …) or a mention of the index directory as a reader, merge it
  into the downloading `RUN` when they can, and give no rewrite when another
  stage reads or copies the index; `cache-mount` gives a review item instead
  of removing a cache that a later step resolves packages from, or that holds
  build output (`~/.m2/repository`, `~/.gradle/caches`); `strip-binaries`
  leaves binaries in system directories alone unless the image built them;
  `remove-compilers` purges only toolchain packages by name, else no rewrite;
  `reorder-instructions` places the manifests by their path in
  the build context and names only manifests the COPY brought in; the fix for
  `dockerignore-git` removes a version-control directory (`.git`, `.svn`,
  `.hg`, `.bzr`) only by its exact name.
- Input from an image reference (through docker or podman), a `docker save`
  archive, or stdin.
- Checks with `--max-size`, `--max-compressed-size`, `--max-savings` and
  `--baseline` with `--max-growth`, and `--ignore` for individual findings.
- Output as text, Markdown, JSON, SARIF and GitHub annotations. The job
  summary is capped by bytes, not characters.
- A GitHub Action with a job summary, Dockerfile annotations, pull request
  comments and outputs for the size, savings, report and exit code, and an
  `engine` input.
- A container image for linux/amd64 and linux/arm64 that holds the Node
  binary, the three libraries it loads and this tool, and is built without
  emulation; the release image is built with reproducible layer timestamps
  (`SOURCE_DATE_EPOCH`, `rewrite-timestamp`). The command line runs on Node
  22.22, 24.13, 25.3 or newer with no dependencies; reslim is not on npm.
- A two-process design: the analysis runs under Node's permission model on
  private copies of the tool and its inputs, and the container engine is
  called only by the supervisor.
- A JSON Schema for the report (`schemas/report.v1.schema.json`, which caps
  its lists as the code does) and a field reference (`docs/json.md`). The four
  legacy `headline` fields are marked deprecated.
- SARIF output carries one `error` result per failed check (`check/<name>`),
  so code scanning shows why a job failed.
- Errors and warnings with stable codes, listed in `docs/codes.md`, which a
  test keeps complete together with every option of `--help` and every rule id
  in the README (and a test that every `tests/*.test.js` is registered in
  `tests/all.js`):
  - `WHITEOUT_NAME_INVALID` (exit 2): a whiteout whose name targets nothing,
    `.` or `..`, which containerd refuses to apply; a bare `.wh.` is an error,
    not a whiteout of nothing.
  - `WHITEOUT_INVALID` (warning) is only for whiteout, opaque and root
    entries that carry data; `TAR_PAX_INVALID` lists the first 20 and then one
    warning with `details.unlisted`.
  - `EMPTY_COMMAND` (Dockerfile error): an operator (`&&`, `||`, `;`) with no
    command on one side; no fix edits that `RUN`.
  - `BASE_PULL_REFUSED`, `BASE_PULL_FAILED` and `BASE_INSPECT_TOO_LARGE`
    warnings when `--pull-base` did not pull the base image or its `image
    inspect` reached the 16 MiB cap.
  - `ELF_BUDGET_EXCEEDED` ("memory limit"): the ELF budget (64 MiB) estimates
    the retained heap, not the file sizes.
- Releases run the tests, type check and scanners of `ci.yml` first, create a
  GitHub Release from this file, and move the image's `latest` tag only for
  the highest version. The image corpus is run by hand before tagging. CI
  runs on Node 22.22.0, 22, 24.13.0, 24 and 25.
- CONTRIBUTING.md, a pull request template and a bug report form.
- Limits that are documented: the memory use per entry (about 750 bytes of
  peak resident memory, measured on Linux x86-64 with Node 22: 1,000,000
  entries 734 MB, 2,000,000 1.53 GB, 3,000,000 2.24 GB) and the 2,000,000-entry
  ceiling (`IMAGE_TOO_LARGE`), which keeps a run within 2 GB.
- `--timeout`, SIGINT and SIGTERM also cover staging the inputs (a copy
  across filesystems stops between 4 MiB chunks) and the probes; `main()`
  exits 143 on SIGTERM. An unusable `TMPDIR` ends the run with exit 2.
  `bin/reslim.mjs` installs its SIGINT and SIGTERM handlers first, so a signal
  at any point after Node has started (about 30-40 ms) ends the command with
  130 or 143; before that, Node's own start-up takes it by its default action.
- Each run removes the `TMPDIR/reslim-XXXXXX` directories a killed run left,
  of the same user: one whose run has ended (`owner.json` names a process that
  is gone, same host and PID namespace) at once; one from another host or
  container, or whose owner cannot be checked, 24 hours after its time limit
  (after its start when it has none). An internal error cleans its own.
  On Linux a live PID counts as the run only if that process started no later
  than a minute after the run began (from /proc); otherwise the PID was reused
  and the directory is removed.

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
  summary has a total cap. With a `.dockerignore` change both files are checked
  before either is written, and a `.dockerignore` that is not a regular file
  stops a `--fix` run with exit 2. The check that a fix changed nothing it
  should not have is linear in the size of the file, and no fix is made to a
  `RUN` of more than 20,000 words.
- Report files are written with `O_NOFOLLOW`: a link put at the output path
  after the check is not followed.
- `--pull-base` does not pull from an IP address, localhost, a name without a
  dot, a `.local` or `.internal` name, or a wildcard-DNS name (`*.nip.io`,
  `*.sslip.io`, and others); name such a base with `--base`.
- The Action strips its token and every `INPUT_*` variable before starting the
  command; container engines get an allowlisted environment only; the
  analysis's output cannot issue workflow commands.
- Pattern matching on hostile input (globs, Dockerfile directives, secret
  scrubbing, workflow-command guarding, dpkg relations) runs in linear time.
- The Action's pull request comment is replaced only when it is its own (by
  author and a per-step key). The PR-report workflow checks the listing of the
  artifact's zip before it reads anything from it.
- Every byte of every regular file in a layer counts toward the size checks,
  whatever its name; which files are visible follows containerd. A sparse or
  negative entry size cannot lower the size a `--max-size` check sees: such a
  header is refused.
- The tar reader refuses what it cannot hold (`NOT_A_TAR`): numeric fields
  beyond ±2^53, negative or unsafe sparse sizes and map entries, and extension
  records, sparse maps and old-GNU extension chains over 8 MiB; its memory for
  them is capped. `IMAGE_TOO_LARGE` also covers outer-archive member names
  over 32 Mi (33,554,432) characters, more than 100,000 outer-archive members
  (each counted, also when a name repeats), and byte totals past 2^53 − 1 (the
  regular files' sizes, the layer tars, the layer blobs, or any total of the
  report), where a number stops being exact.
- A PAX global header changes no later entry, as in Go's archive/tar, which
  Docker and containerd read layers with: a global `size` no longer stops a
  layer Docker reads with a checksum error, and a global `path` no longer
  renames every file. Nothing of a global header is kept.
- Checks fail closed: a file that is not a Dockerfile is an input error, a
  Dockerfile that matches none of the image cannot pass `--max-savings`, and
  a flag given twice is an error instead of silently replacing the first.
- `--` ends the options, and the Action passes the image after it; the
  Action's reports go only to the workspace or the runner's temp directory.
