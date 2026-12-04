# reslim

Measures a container image layer by layer, says which bytes do not need to be
there, and writes the Dockerfile change that removes them. Built for CI:
offline, no dependencies, one command or one GitHub Action step.

**Status:** no release has been published yet. Everything below about the
container image `ghcr.io/adonisysh/reslim` and about
`uses: AdonisYsh/reslim@<commit SHA of a release>` applies from the first
release (this note will then go). Until then, pin a commit of the default branch
and build the container image yourself with `docker build .`.
reslim is distributed as the GitHub Action and the container image; it is not
published on npm (`package.json` is `"private": true`).

```
$ reslim fixtures/real/run.tar -f fixtures/real/run.Dockerfile
reslim 0.1.0

Image    reslim-fixture/run:1  linux/amd64
Size     28.0 kB in 4 layers, 1.2 kB compressed
Hidden   8.2 kB shipped but not visible in the final filesystem

Layers
   #       size     hidden  source
   0     8.6 kB          -  fixtures/real/run.Dockerfile:4 COPY rootfs/ /
   1    16.4 kB     8.2 kB  fixtures/real/run.Dockerfile:5 RUN /bin/sh -c mk /opt/build/blob && mk /var/lib/apt/lists/index
   3     3.0 kB          -  fixtures/real/run.Dockerfile:7 COPY app /app

16.4 kB (58.5%) can be removed with no change in behaviour.

SAFE: NO CHANGE IN BEHAVIOUR

  R1 merge-create-delete  −8.2 kB  fixtures/real/run.Dockerfile:5-6
      Merge the steps on lines 5–6 into one RUN so the files deleted on line 6 are never stored
      8.2 kB stored by line 5 under /opt/build is deleted by line 6 but still shipped in its layer.
      Dockerfile:
        -RUN mk /opt/build/blob && mk /var/lib/apt/lists/index
        -RUN rm /opt/build/blob
        +RUN mk /opt/build/blob && mk /var/lib/apt/lists/index \
        + && rm /opt/build/blob
```

(Shortened: the full report also says where each layer's bytes come from, by
package, and lists a second safe rewrite for the same bytes.)

`Size` is the uncompressed size of the files in the image's layers. It differs
from what `docker images` shows, which depends on the image store, and from the
registry's compressed size, which is shown as "compressed".

Every recommendation has one of three levels:

- **safe**: a rewrite that leaves the built image's files and its run-time
  behaviour as they are, apart from the bytes removed (package indexes, caches
  and a package manager's own logs, including what the base image held of those
  logs). Images built on top of
  it may need to refresh what was cleaned (for example `apt-get update` before
  `apt-get install`). The number is measured in the layer tars, not estimated,
  and `--fix` applies it. It counts file bytes: the 512-byte tar header of
  each entry is not counted, so a layer's size on disk may shrink by a little
  more.
- **review**: saves space with a stated trade-off (`--no-install-recommends`,
  documentation, development dependencies, `.git`, stripping binaries).
- **structural**: a redesign to test yourself (a build stage, a slim or JRE
  base, distroless), with the measured size of what it would leave out.

What it looks for (the rules, listed below; `reslim --list-rules`): files created in one layer and
deleted or rewritten in a later one; apt, apk, dnf/yum/zypper indexes and
caches; pip, uv, poetry, npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer
and ccache caches; a recursive `chown`/`chmod` that stores files twice; `.git`
in the image; archives left beside what was unpacked from them; recommended
packages nothing asked for; documentation; unstripped binaries; development
dependencies (npm, yarn, pnpm, and the dev group of uv, Poetry and PDM);
Python bytecode; compilers and a JDK in a run-time image.

## Rules

`reslim --list-rules` prints these ids, in the order the rules run; `--ignore`
takes them. The level is the most a rule's recommendation reaches: a safe one
falls back to review when the exact rewrite cannot be verified, with the reason
in its evidence.

| Rule | Level | What it reports |
| --- | --- | --- |
| `merge-create-delete` | safe, else review | Files a step creates and a later step deletes or rewrites: merge the steps into one `RUN`. |
| `clean-apt-same-run` | safe, else review | apt lists and caches (and apt's own logs) left by a `RUN`: clean them in the same `RUN`. A later `RUN` that runs apt, or a program whose steps the Dockerfile does not show, is merged in before the cleanup; an `ONBUILD` trigger or a `CMD`/`ENTRYPOINT`/`HEALTHCHECK` that runs apt makes it review. |
| `clean-apk-cache` | safe, else review | The apk index and cache left by a `RUN`. |
| `clean-rpm-cache` | safe, else review | dnf, yum and zypper metadata and caches left by a `RUN`. |
| `pip-no-cache-dir` | safe, else review | The download cache of pip, uv, Poetry, PDM or pipx kept in the layer: add pip's `--no-cache-dir`, or remove it in the same `RUN`. |
| `cache-mount` | safe, else review | Build caches of npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer and ccache stored in a layer: a cache mount, or removal in the same `RUN`. Review when the image's start command runs the tool or names the cache directory, when a later step resolves packages from the cache, names it, or runs a program whose steps the Dockerfile does not show, when an `ONBUILD` trigger may run, or when the cache holds build output (`~/.m2/repository`, `~/.gradle/caches`; in a cache mount too). Node's compile cache and ccache stay in place when a later `RUN` fills them again. |
| `copy-chown` | safe, else review | A recursive `chown` or `chmod` that stores a copied tree twice: use `COPY --chown` or `--chmod`. Safe only when the `chown` follows the `COPY` directly (inert `ENV`, `LABEL`, `ARG`, `EXPOSE`, `STOPSIGNAL`, `HEALTHCHECK`, `CMD`, `ENTRYPOINT`, `SHELL`, `MAINTAINER` and `ONBUILD` may sit between); otherwise review. |
| `chown-before-run` | safe, else review | A recursive `chown` right after the step that created the files: merge it into that `RUN`. |
| `dockerignore-git` | review | Repository metadata (`.git`) in the image: delete it after a clone in the same `RUN`, or keep it out of the build context with `.dockerignore`. |
| `no-install-recommends` | review | Packages apt installed only as recommendations: add `--no-install-recommends`. |
| `remove-docs` | review | Documentation, man pages and translations a `RUN` installs. |
| `remove-archive` | review | Archives left beside what was unpacked from them: delete the archive in the same `RUN`. |
| `strip-binaries` | review | Unstripped binaries a step builds or installs. |
| `remove-dev-deps` | review | Development dependencies: npm, yarn and pnpm, and the dev group of uv, Poetry and PDM. |
| `remove-pycache` | review | Compiled Python bytecode a `RUN` writes. |
| `multi-stage-split` | structural | Build tools and the build in the final stage: build in one stage and copy only the result into a clean final stage. |
| `remove-compilers` | structural | A compiler toolchain left in the image once the build is done. |
| `base-swap-slim` | structural | Consider the slim variant of the base image. |
| `base-swap-jre` | structural | The image ships a JDK: run on a JRE, or a jlink runtime, in the final stage. |
| `base-swap-distroless` | structural | The image runs one compiled or static binary: consider a distroless final stage (not offered for interpreters such as node, python or java). |
| `reorder-instructions` | structural | Copy the dependency manifest before the source so the install stays cached. Saves build time, not image bytes. |

## Use

```sh
reslim myapp:latest -f Dockerfile                 # report
reslim myapp:latest -f Dockerfile --fix           # write the safe rewrites into the Dockerfile
reslim myapp:latest --max-size 500MB --max-savings 0   # exit 1 when a check fails
docker save myapp:latest | reslim - -f Dockerfile # no container engine needed
reslim ./myapp.tar -f Dockerfile                  # a `docker save` archive
```

The image is an image reference (saved through docker or podman), the path of
a `docker save` archive, or `-` for stdin. A name that could be either is an
image reference; write a file as a path (`./name`, `dir/image.tar`).
### Options

Every option of `reslim --help`:

| Option | Meaning |
| --- | --- |
| `-f`, `--dockerfile <file>` | The Dockerfile that built the image (default: `./Dockerfile` when present). Needed for line-level findings and fixes; without it findings are listed per layer. |
| `--context <dir>` | The build context, where `.dockerignore` fixes go (default: the Dockerfile's directory). |
| `--base <ref\|file>` | The base image: a reference, or a file holding its `docker image inspect` output (default: the Dockerfile's `FROM`, when that image is present locally). |
| `--pull-base` | Pull the base image if it is not present locally (public registries only; see below). |
| `--engine <name>` | `docker`, `podman` or `nerdctl` (default: whichever is installed). |
| `--format <fmt>` | What goes to stdout: `text` (default), `markdown`, `json`, `sarif` or `github` (workflow annotations). |
| `--json <file>` | Also write the JSON report ([docs/json.md](docs/json.md)). |
| `--markdown <file>` | Also write the Markdown report; appended to when the file is `$GITHUB_STEP_SUMMARY`. |
| `--sarif <file>` | Also write SARIF 2.1.0 for code scanning. |
| `-v`, `--verbose` | Include empty layers, every line's contents and the largest files. |
| `--no-color` | Plain text. |
| `--max-size <size>` | Exit 1 when the image's uncompressed size exceeds this (`500MB`). |
| `--max-compressed-size <size>` | The same for the compressed layers (gzip'd here when the archive stores them uncompressed). |
| `--max-savings <size>` | Exit 1 when safe savings left unused exceed this (`0`: none allowed). Counts what is reported: a safe saving under 16 KiB and under 1% of the image is not, unless the small ones of its rule are over either together. |
| `--baseline <report.json>` | An earlier JSON report to compare the size against. |
| `--max-growth <size\|N%>` | Exit 1 when the image grew more than this against the baseline (needs `--baseline`). |
| `--fix` | Write the safe rewrites into the Dockerfile (and `.dockerignore` lines where a rewrite needs them). |
| `--fix-level <level>` | `safe` (default) or `review`: also apply the rewrites that carry a trade-off. |
| `--fix-output <file>` | Write the fixed Dockerfile there instead of in place (a copy of the Dockerfile when nothing applies). |
| `--ignore <rules>` | Comma-separated rule ids to leave out, as `--list-rules` prints them. Given once. |
| `--timeout <seconds>` | Give up after this long (default 900; 0 means no limit). |
| `--no-hash` | Skip the content-hash pass: copies made by chown or chmod stay unproven. |
| `--list-rules` | Print the rule ids `--ignore` takes. |
| `--version`, `-h`, `--help` | Version; usage. |

Sizes are decimal (`MB` is 1,000,000 bytes), as `docker images` prints them;
`KiB`, `MiB` and `GiB` are accepted.

If reslim's own check refuses the fixed text (`--fix` or `--fix-output`),
nothing is written: the report gets a `FIX_REFUSED` warning, stderr says
`reslim: the fix was not written: <reason>`, `fix.applied` is empty, and the
exit code is what the checks say.

Exit codes: 0 all checks passed, 1 a check failed, 2 usage or input error
(including a `TMPDIR` that cannot be used), 3 the analysis itself failed (an
internal error, the `--timeout` of 900 seconds, out of memory), 129, 130, 131
or 143 when interrupted (SIGHUP, SIGINT, SIGQUIT, SIGTERM; 128 + the signal).
Any of these at any point after Node has started (about 30-40 ms), up to the
moment the command exits, ends it with that code; before that, Node's own
start-up takes the signal by its default action. Only 1 means the image is
over a limit. A run
that stops with an error names its code on stderr (`reslim: NOT_A_TAR: …`);
[docs/codes.md](docs/codes.md) lists the error and warning codes.

Needs Node 22.22, 24.13, 25.3 or newer. Nothing to install: clone the repository and run
`bin/reslim.mjs`, or use the container image `ghcr.io/adonisysh/reslim`, tagged
`X.Y.Z` and `latest` (from the first release). It is published from a `vX.Y.Z` git tag by
`.github/workflows/release.yml`, after CI passes on that commit, with a
provenance attestation and an SBOM. Pin the action to the commit SHA of a
release (see the repository's Releases).

### GitHub Actions

```yaml
- run: docker build -t myapp:ci .
- uses: AdonisYsh/reslim@<commit SHA of a release>
  with:
    image: myapp:ci
    dockerfile: Dockerfile
    max-size: 500MB
    max-savings: 0        # fail while a safe saving is unused
    comment: true         # report as a pull request comment (needs pull-requests: write)
```

The action runs on the runner's own Node (`runs.using: node24`): it installs
nothing and uses no other action. `action.yml` lists every input.

The runner's Node must be 24.13 or newer: the Action checks the runner's Node
and stops with a clear error below that.

Pick the event with care. Use `pull_request`. The action comments on both
`pull_request` and `pull_request_target`. On `pull_request`, a fork pull
request gets a read-only token, so no comment is posted. That is fine.

If you use `pull_request_target`, never check out or build the pull request's
code in that job. The job holds a write token, so code from the fork would run
with it. Grant the comment its permission, and only to the job that runs reslim:

```yaml
jobs:
  reslim:
    permissions:
      pull-requests: write
```

The step writes the report to the job summary, annotates the Dockerfile
lines, and exposes `size`, `compressed-size`, `safe-savings`, `json`,
`markdown`, `sarif` and `exit-code` outputs. Keep the JSON of the default branch
as an artifact and pass it as `baseline` with `max-growth: 5%` to stop size
regressions; a missing baseline file fails the step unless
`allow-missing-baseline: true` is set (for the first run).

Upload the SARIF report to code scanning. When the step ends with exit code 2
or 3 it writes no report files, so the upload is guarded with `hashFiles`
(which only sees files inside the workspace, hence the `report-dir`):

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - run: docker build -t myapp:ci .
  - id: reslim
    uses: AdonisYsh/reslim@<commit SHA of a release>
    with:
      image: myapp:ci
      dockerfile: Dockerfile
      report-dir: reslim-reports
  - if: ${{ always() && hashFiles('reslim-reports/report.sarif') != '' && (github.event.pull_request.head.repo.full_name == github.repository || github.event_name != 'pull_request') }}
    uses: github/codeql-action/upload-sarif@33d7b85da1a04171e211befe2c739303b9a4c066 # v4.39.3
    with:
      sarif_file: ${{ steps.reslim.outputs.sarif }}
```

The upload is skipped for fork pull requests: a fork's token cannot write
security events, so the upload would fail.

Size baseline: keep the default branch's JSON report as an artifact, and
compare pull requests against it.

```yaml
# on the default branch
- id: reslim
  uses: AdonisYsh/reslim@<commit SHA of a release>
  with:
    image: myapp:ci
    dockerfile: Dockerfile
    report-dir: reslim-reports
- if: ${{ always() && hashFiles('reslim-reports/report.json') != '' }}
  uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
  with:
    name: reslim-baseline
    path: reslim-reports/report.json
    retention-days: 90

# in a pull request (the job needs `permissions: actions: read`)
- name: Fetch the default branch's report
  env:
    GH_TOKEN: ${{ github.token }}
    BRANCH: ${{ github.event.repository.default_branch }}
    WORKFLOW: ${{ github.workflow }}
  run: |
    run_id="$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$WORKFLOW" --branch "$BRANCH" \
      --event push --status success --limit 1 --json databaseId --jq '.[0].databaseId')"
    if [ -n "$run_id" ]; then
      gh run download "$run_id" --repo "$GITHUB_REPOSITORY" --name reslim-baseline --dir baseline || true
    fi
- uses: AdonisYsh/reslim@<commit SHA of a release>
  with:
    image: myapp:ci
    dockerfile: Dockerfile
    baseline: baseline/report.json
    max-growth: 5%
    allow-missing-baseline: true
```

The fetch step takes the newest successful run of the same workflow on the
default branch. `--event push` limits it to runs from pushes, because only
those are trusted as a baseline: a fork pull request whose head branch is named
like the default branch cannot supply the artifact. The upload step runs even
when the reslim step fails its checks, so the baseline stays current. If the
baseline has expired (after `retention-days`) or was never uploaded, there is
nothing to compare against: with `allow-missing-baseline: true` the check
passes, the step shows a warning annotation, and the job summary says the
growth check was not run.

### Any other CI

```sh
docker build -t reslim .          # this repository's Dockerfile
docker save myapp:ci | docker run --rm -i --network none --read-only --tmpfs /tmp \
  -v "$PWD:/work:ro" reslim - -f Dockerfile --max-size 500MB
```

The image holds the Node binary and this tool, no shell and no package
manager, and needs neither the network nor a writable filesystem.

## Versioning

[Semantic Versioning](https://semver.org/spec/v2.0.0.html). The
Compatibility section of [CHANGELOG.md](CHANGELOG.md) lists what a major
version protects: the CLI flags, the exit codes, the `schemaVersion` of the
JSON report, and the action's inputs and outputs. The JSON report is
described in [docs/json.md](docs/json.md) and fixed by
[schemas/report.v1.schema.json](schemas/report.v1.schema.json). Text,
Markdown and SARIF output and the wording of recommendations may change in
any release.

## Limits and configuration

There is no configuration file: everything is a command-line option (or an
action input).

- **Environment**: `NO_COLOR` turns colour off (as does `--no-color`;
  `FORCE_COLOR`, `TERM`, `COLORTERM`, `LANG`, `LC_ALL`, `LC_CTYPE` and `TZ`
  are also passed to the analysis process, which sees nothing else).
  Temporary files go where Node puts them (`TMPDIR` on Linux and macOS). An
  input on another filesystem than `TMPDIR` is copied there, so `TMPDIR` needs
  room for a copy of the image. A `TMPDIR` that cannot be used (missing, not
  writable) ends the run with exit 2, not 3. The action reads its `INPUT_*` values and `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`,
  `GITHUB_REPOSITORY`, `GITHUB_EVENT_NAME`, `GITHUB_EVENT_PATH`,
  `GITHUB_API_URL` and `RUNNER_TEMP`, which the runner sets.
- **Container engine**: only needed when the image is a reference, not an
  archive. `--engine docker|podman|nerdctl` picks one; without it, docker if
  `docker --version` runs, else podman.
- **Engine environment**: the container engine (docker, podman, nerdctl) is
  started with an allowlisted environment, not the job's. It gets what it needs
  to find its daemon, socket, configuration and credentials files (`PATH`,
  `HOME`, `XDG_*`, `DOCKER_*`, `CONTAINER*`, `REGISTRY_AUTH_FILE`,
  `CONTAINERD_*`), a proxy and CA certificates (`HTTP(S)_PROXY`, `NO_PROXY`,
  `SSL_CERT_FILE`, `SSL_CERT_DIR`), and on Windows the variables a process needs
  to start; the list is `ENGINE_ENV` in `cli/acquire.mjs`. Nothing else is
  passed on, so a credential helper that reads cloud keys from the environment
  (`docker-credential-ecr-login` with `AWS_*`, `gcloud` with
  `GOOGLE_APPLICATION_CREDENTIALS`) does not receive them. Log in to the registry
  before running reslim: `docker login`, or for ECR
  `aws ecr get-login-password | docker login --username AWS --password-stdin <registry>`.
- **`--pull-base`**: pulls a base image only from a registry on the public
  network. A `FROM` line comes from whoever wrote the Dockerfile, so it is not
  pulled from an IP address, `localhost`, a name without a dot or a
  `.local`/`.internal` host unless you name the base yourself with `--base`.
  The report then has a `BASE_PULL_REFUSED` warning (or `BASE_PULL_FAILED`,
  with the engine's last error line, when the pull itself failed).
- **Input sizes**: the Dockerfile and `.dockerignore` up to 1 MiB each, the
  output of `docker image inspect` up to 16 MiB, a baseline report up to
  256 MiB. File names in an archive are capped at 4096 UTF-16 code units (characters
  outside the Basic Multilingual Plane count twice). A gzip'd
  archive may unpack to 1 GiB plus 100 times its size
  ([SECURITY.md](SECURITY.md)). With `--fix` or `--fix-output`, a
  `.dockerignore` that is a symbolic link, a directory or another non-regular
  file stops the run with exit 2, whether or not a fix would touch it; without
  them `.dockerignore` is not read.
- **Development dependencies**: only packages whose files can be attributed with
  certainty are counted. Files hard-linked into a cache or another package (uv,
  esbuild) count where the link's bytes are stored, and an environment shared
  with the installer itself (Poetry with `virtualenvs.create false`) is left undecided.
- **Package lists and settings in between**: two package steps with an `ENV`, `ARG` or
  other setting between them are not merged, since the setting would then apply to
  the earlier step, or not to the later one.
- **What a safe cleanup cannot see**: removing a package index (apt lists, the
  apk index, dnf/yum/zypper metadata) or a build cache is safe only if nothing
  reads it afterwards. reslim checks every later `RUN`, including the programs
  it runs whose steps the Dockerfile does not show (a script, `sh file`,
  `curl … | sh`, `make`, `ninja`, `cmake --build`): such a `RUN` is merged into
  the cleanup when it can be, and otherwise the advice is a review item. It
  also checks `ONBUILD` triggers and the text of `CMD`, `ENTRYPOINT` and
  `HEALTHCHECK`, and reads the script they name when the image holds it as a
  text file. It does not follow what that script runs in turn, or a compiled
  program: an image whose start-up does install packages or read a build cache
  that way would find them gone. Images built `FROM` the result must refresh the index
  (`apt-get update`) before they install.
- **Cache mounts**: they persist on the builder and are shared between builds
  on that builder (BuildKit's design). On a self-hosted builder shared by
  untrusted pull request builds and trusted builds, a pull request build can
  leave content in a cache that a trusted build then reads. Use a builder per
  trust domain, or apply the `cache-mount` rewrite with `--fix-level review`
  and add `id=` and `sharing=private` yourself.
- **Memory**: the analysis keeps one record per tar entry, so memory grows with
  the number of files in the image, not with its size: about 750 bytes of peak
  resident memory per entry, of which about 200 are the entry's own record.
  Measured on Linux x86-64 with Node 22 (other platforms and Node versions
  differ): about 284 MB for a real image of 150,000 entries, and for an image of
  empty files with 50-character names 734 to 865 MB (by Node version) for 1,000,000 entries, 1.53 GB for
  2,000,000 and 2.24 GB for 3,000,000. The cost grows with the length of the
  paths: 2,000,000 files with 130-character paths peaked at 1.79 GB. (The limit
  on the file names of an image, 256 Mi in all, allows about 134 characters on
  average at 2,000,000 entries.) An image of more than 2,000,000 entries
  is refused (`IMAGE_TOO_LARGE`), so a run fits in 2 GB; give the job that much
  memory, or a run of a large image ends as an out-of-memory failure (exit 3).
- **Time**: the run ends after `--timeout` seconds, 900 by default (0 means
  no limit). The limit, SIGINT, SIGTERM, SIGHUP and SIGQUIT hold from the start of the run, not
  only during the analysis: they also stop the staging of the inputs (a copy
  from another filesystem is cut between 4 MiB chunks) and the probes that
  check what the system allows.
- **Leftover temporary directories**: each run works in a new
  `TMPDIR/reslim-XXXXXX` and removes it at the end, also after an internal
  error. A run killed outright (SIGKILL) cannot; the next run removes what it
  left, in `reslim-XXXXXX` directories of the same user. A directory whose run
  has ended (`owner.json` names a process that is gone, on the same host and
  in the same PID namespace) is removed. On Linux a live PID counts as the run
  only if that process's start, in clock ticks since boot, is the one
  `owner.json` recorded for the same boot (from /proc), so a change of the wall
  clock cannot make a live run look gone; for an `owner.json` without those
  (written by an older reslim), only if it started no later than a minute after
  the run began. Otherwise the PID was reused and the directory is removed. One
  from another host or container, or whose owner cannot be checked, is removed
  only 24 hours after its time limit, or after its start when it has none. A
  `reslim-XXXXXX` directory with nothing in it at all (a run killed before it
  wrote `owner.json`) is removed once it has not changed for 24 hours. Anything
  else in `TMPDIR` is left alone.
- **Platforms**: tested on Linux and macOS; Windows is experimental: it runs in CI but is not supported.

## Security

The image, the Dockerfile and the working directory are treated as hostile.
The analysis runs in a second process that can read copies of the tool's code
and of the input files, write a work directory beside those copies, and
nothing else: it cannot start a program, and it does not see the job's
environment. The copies sit in a new temporary directory whose name includes
128 random bits, and no link is in it ([SECURITY.md](SECURITY.md) gives the
reason). A path that enters the working directory and leaves it again through
a symbolic link is refused, nothing from the inputs reaches a log, a pull
request comment or a report unescaped, and credentials in the
image's history are printed as `***`. [SECURITY.md](SECURITY.md) has the
threat model, what is and is not defended, and how to report a problem.

On Linux the analysis also runs in namespaces of its own where the system
allows it, and a lockdown inside the process removes its network and signal
access on Node 22.15 and later. Ubuntu 24.04 runners restrict unprivileged user
namespaces, so install bubblewrap there for the strongest isolation: add a step
`sudo apt-get install -y bubblewrap` before reslim runs. `meta.isolation` in the
JSON report shows what applied. See [SECURITY.md](SECURITY.md).

## How it is tested

```sh
node tests/node.js                  # unit tests: no install step, no network, no docker
node tools/check-types.mjs          # the JSDoc typedefs still name the keys the code writes
node tests/node.js --filter tar     # tests whose name contains "tar"
node tools/corpus.mjs               # 120 real images (needs docker and the network)
```

`corpus/` holds 120 Dockerfiles in three groups: images that are mostly
avoidable bytes, images with one small fault, and images built the way an
expert would build them. `tools/corpus.mjs` builds each one, runs reslim on
it and checks that it found what is there and nothing that is not: an image
of the third group may not get a single safe recommendation. For every safe
rewrite it then builds the fixed Dockerfile and checks that the image shrank
by the predicted number of bytes, that every remaining file has the same
content, owner and mode, and that a second run finds nothing left.

The corpus runs weekly and on demand (`.github/workflows/corpus.yml`), and
is run by hand before a release is tagged. The last full run
passed 118 of 120 from a warm Docker cache; the other two, whose cached
originals held older packages than a fresh build gets, passed when built fresh. Five
cases are marked as known limits: what they contain is only avoidable if one
knows what the image is for.

`tests/adversarial.test.js` and `tests/sandbox.test.js` hold the inputs built
to break the tool: archives that describe two images at once, planted files
and links, names that forge CI commands, and what the analysis process is
denied.

`fixtures/` holds the indexes of ten images built by
`fixtures/build-fixtures.sh` and two real `docker save` archives, with
hand-verified numbers in `fixtures/expected/`.

## Layout

`engine/` is the analysis (tar reader → index → alignment with the
Dockerfile → hidden bytes → packages → attribution → junk → `rules.js` →
`report.js`): plain computation that imports nothing from Node.
`engine/dockerfile-edit.js` produces and verifies every rewrite. `cli/` is the
command line: `supervise.mjs` and `plan.mjs` decide what a run may touch,
`main.mjs` is the run, `render.mjs` the output formats. `action.yml` and
`action/` are the GitHub Action.

## Licence

MIT; see `LICENSE`.
