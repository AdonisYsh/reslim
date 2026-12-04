# Changelog

All notable changes to reslim are recorded here. The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Compatibility

The following are covered by semantic versioning: a change to any of them
in a way that breaks existing use is a major version change.

- **CLI flags**: names, meanings and defaults of every option `reslim --help` lists.
- **Exit codes**: `0` all checks passed; `1` a check failed; `2` usage or input
  error; `3` the analysis failed; `129`, `130`, `131` and `143` interrupted
  (SIGHUP, SIGINT, SIGQUIT and SIGTERM: 128 + the signal).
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
- A safe saving under 16 KiB and under 1% of the image is left out, unless the
  small ones of its rule are over either together.
- Rules for package-manager indexes and caches (apt, apk, dnf/yum/zypper,
  pip, uv, poetry, npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer,
  ccache), `.git` in the image, archives left beside what was unpacked from
  them, recommended packages, documentation, unstripped binaries, development
  dependencies, Python bytecode, and compilers or a JDK in a run-time image.
  `copy-chown` is safe only when the chown follows the COPY directly (inert
  `ENV`, `LABEL`, `ARG`, `EXPOSE`, `STOPSIGNAL`, `HEALTHCHECK`, `CMD`,
  `ENTRYPOINT`, `SHELL`, `MAINTAINER` and `ONBUILD` may sit between, and the
  COPY and the chown are in one stage), else a review item; `clean-apt-same-run`, `clean-apk-cache` and `clean-rpm-cache`
  treat any later command of that package manager (`apt-cache`, `apk search`,
  `repoquery`, …), a mention of the index directory
  (by a relative path too), a command that reads a directory above
  it (by its path, or from a working directory there), or a program whose steps
  the Dockerfile does not show (a script, `sh file`, `curl … | sh`, `make`,
  `ninja`, `cmake --build`) as a reader, merge it into the downloading `RUN`
  when they can, and give no rewrite when another stage reads or copies the
  index; an `ONBUILD` trigger or a `CMD`, `ENTRYPOINT` or `HEALTHCHECK` that
  runs the tool makes the advice a review item. A merge refuses members that
  may end the shell early (`exit`, `exec`, `return`, `trap`, `eval`, `source`,
  `.`, `kill $$`, also behind `command` or `builtin`, `alias`, `set -n`, or a
  command a variable names); a RUN with a bash `$'…'` quote is not split or edited, and only a RUN
  whose commands are named plainly is merged or appended to; `cache-mount` gives a review item instead
  of removing a cache that a later step resolves packages from, or that holds
  build output (`~/.m2/repository` unless the RUN only fetches and packages and nothing was installed into it, `~/.gradle/caches`; in a cache mount too),
  or when the image's start command or an `ONBUILD` trigger may use it; cache
  roots that are symbolic links in the image get no rewrite; every Maven goal
  reads `~/.m2`; Node's compile cache and ccache stay in place when a later
  `RUN` fills them again; `strip-binaries`
  leaves binaries in system directories alone unless the image built them;
  `remove-compilers` purges only toolchain packages by name, else no rewrite;
  `reorder-instructions` places the manifests by their path in
  the build context and names only manifests the COPY brought in; the fix for
  `dockerignore-git` removes a version-control directory (`.git`, `.svn`,
  `.hg`, `.bzr`) only by its exact name; `git log clone` is no clone, and
  the command a `find -exec … ;` runs is read like a command of its own. An edit
  never makes a `RUN` longer than 20,000 words (the host's bound).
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
  - `FIX_REFUSED` (warning): with `--fix` or `--fix-output`, reslim's own
    check refused the fixed Dockerfile or `.dockerignore` text (it is not a
    change its fixes make, or the file changed since it was read). Nothing is
    written, stderr says `reslim: the fix was not written: <reason>`,
    `fix.applied` is empty and `fix.changed` false, and the exit code is what
    the checks say.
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
  ceiling (`IMAGE_TOO_LARGE`), which keeps a run within 2 GB; the cost grows
  with the length of the paths (2,000,000 files with 130-character paths peak
  at 1.79 GB). Cache mounts persist on the builder and are shared between
  builds on it, so a self-hosted builder shared by untrusted pull request
  builds and trusted builds needs one builder per trust domain.
- The Dockerfile that builds the container image pins its syntax frontend by
  version and digest (`# syntax=docker/dockerfile:1.29.0@sha256:…`).
- The Dockerfile parser's "no FROM instruction" error names a continuation
  line that swallowed the `FROM`.
- `--timeout`, SIGINT, SIGTERM, SIGHUP and SIGQUIT also cover staging the
  inputs (a copy across filesystems stops between 4 MiB chunks) and the probes;
  `main()` exits with 128 plus the signal (129, 130, 131, 143). An unusable
  `TMPDIR` ends the run with exit 2. `bin/reslim.mjs` installs its handlers
  first, so a signal at any point after Node has started (about 30-40 ms), up
  to the moment the command exits, ends it with that code; before that, Node's
  own start-up takes it by its default action.
- Each run removes the `TMPDIR/reslim-XXXXXX` directories a killed run left,
  of the same user: one whose run has ended (`owner.json` names a process that
  is gone, same host and PID namespace) at once; one from another host or
  container, or whose owner cannot be checked, 24 hours after its time limit
  (after its start when it has none). An internal error cleans its own.
  On Linux a live PID counts as the run only if that process's start, in clock
  ticks since boot, is the one `owner.json` recorded for the same boot (from
  /proc), so a change of the wall clock cannot make a live run look gone; for
  an `owner.json` without those, only if it started no later than a minute
  after the run began; otherwise the PID was reused and the directory is
  removed. A `reslim-XXXXXX` directory with nothing in it at all (a run killed
  before it wrote `owner.json`) is removed once it has not changed for 24
  hours.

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
  over 32 Mi (33,554,432) UTF-16 code units, more than 100,000 outer-archive members
  (each counted, also when a name repeats), and byte totals past 2^53 − 1 (the
  regular files' sizes, the layer tars, the layer blobs, or any total of the
  report), where a number stops being exact.
- A later step that reaches a package index or cache through a variable an
  `ENV` or `ARG` sets is a reader; a cleanup the RUN's user may not delete, and
  a `COPY` or `ADD` (from the context, another stage or an archive) that brings
  setuid or setgid files, with a recursive chown after it, get no rewrite.
- A later `RUN` that refreshes a package index (`apt-get update`) ends with the
  cleanup too, or the advice is a review item: removed from the first `RUN`
  alone, the index is only downloaded again into the later layer.
- A cache directory that an earlier layer already filled is not mounted over
  or removed as safe; a pip install that built a wheel from source gets its
  cache removed, since `--no-cache-dir` does not reach the build's own pip.
- The script a `CMD` or `ENTRYPOINT` names is read from the image when it is a
  text file, and counts as a reader of an index or cache it names.
- A later step that reaches a cache through a shell pattern (`/root/.n*`), or
  runs inside it (`WORKDIR`, `cd`), reads it; an `rm -rf` of a cache is proposed
  only when the RUN's user can empty every directory of it.
- `--fix` keeps the Dockerfile's mode whatever the umask, refuses (and leaves the
  file as it was) when no new file can be made beside it instead of writing it in
  place, and adds a command after a RUN's closing comment line on a line of its own.
- Package caches that a `COPY` or `ADD` brings in, and the gems Bundler keeps, are
  reported for review, without a rewrite.
- A run stopped after it wrote a fix says so, and temporary files a killed run left
  beside a file are removed by a later write of that file.
- Releases carry SHA-512 checksums; SECURITY.md says what is and is not safe against
  quantum computers.
- A PAX global header changes no entry, as in Go's archive/tar, which Docker
  and containerd read layers with: a global `size` or `path` is ignored, so
  reslim reads a layer the way they do. Nothing of a global header is kept.
- Checks fail closed: a file that is not a Dockerfile is an input error, a
  Dockerfile that matches none of the image cannot pass `--max-savings`, and
  a flag given twice is an error.
- `--` ends the options, and the Action passes the image after it; the
  Action's reports go only to the workspace or the runner's temp directory.
