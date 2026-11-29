# reslim

Measures a container image layer by layer, says which bytes do not need to be
there, and writes the Dockerfile change that removes them. Built for CI:
offline, no dependencies, one command or one GitHub Action step.

**Status:** no release has been published yet. Until the first release (this
note will then go), pin a commit of the default branch, and build the container
image yourself with `docker build .`: it is not on ghcr.io yet.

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
  behaviour as they are, apart from the bytes removed. Images built on top of
  it may need to refresh what was cleaned (for example `apt-get update` before
  `apt-get install`). The number is measured in the layer tars, not estimated,
  and `--fix` applies it.
- **review**: saves space with a stated trade-off (`--no-install-recommends`,
  documentation, development dependencies, `.git`, stripping binaries).
- **structural**: a redesign to test yourself (a build stage, a slim or JRE
  base, distroless), with the measured size of what it would leave out.

What it looks for (`reslim --list-rules`): files created in one layer and
deleted or rewritten in a later one; apt, apk, dnf/yum/zypper indexes and
caches; pip, uv, poetry, npm, yarn, pnpm, Go, Cargo, Maven, Gradle, Composer
and ccache caches; a recursive `chown`/`chmod` that stores files twice; `.git`
in the image; archives left beside what was unpacked from them; recommended
packages nothing asked for; documentation; unstripped binaries; development
dependencies (npm, yarn, pnpm, and the dev group of uv, Poetry and PDM);
Python bytecode; compilers and a JDK in a run-time image.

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
`reslim --help` lists every option: output formats (text, Markdown, JSON,
SARIF, GitHub annotations), checks (`--max-size`, `--max-compressed-size`,
`--max-savings`, `--baseline` with `--max-growth`) and `--ignore`.

Exit codes: 0 all checks passed, 1 a check failed, 2 usage or input error, 3
the analysis itself failed (an internal error, the `--timeout` of 900 seconds,
out of memory), 130 or 143 when interrupted (SIGINT, SIGTERM). Only 1 means
the image is over a limit.

Needs Node 22.22, 24.13, 25.3 or newer. Nothing to install: clone the repository and run
`bin/reslim.mjs`, or use the container image `ghcr.io/adonisysh/reslim`, tagged
`X.Y.Z` and `latest`. It is published from a `vX.Y.Z` git tag by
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

The runner's Node must be 24.13 or newer. GitHub's node24 runtime is; a
self-hosted runner must have it too.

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
  room for a copy of the image. The action reads its `INPUT_*` values and `GITHUB_OUTPUT`, `GITHUB_STEP_SUMMARY`,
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
  256 MiB. File names in an archive are capped at 4096 characters. A gzip'd
  archive may unpack to 1 GiB plus 100 times its size
  ([SECURITY.md](SECURITY.md)). A `.dockerignore` that is a directory or
  another non-regular file stops the run with exit 2.
- **Time**: the run ends after `--timeout` seconds, 900 by default (0 means
  no limit).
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
node tests/node.js --filter tar     # tests whose name contains "tar"
node tools/corpus.mjs               # 101 real images (needs docker and the network)
```

`corpus/` holds 101 Dockerfiles in three groups: images that are mostly
avoidable bytes, images with one small fault, and images built the way an
expert would build them. `tools/corpus.mjs` builds each one, runs reslim on
it and checks that it found what is there and nothing that is not: an image
of the third group may not get a single safe recommendation. For every safe
rewrite it then builds the fixed Dockerfile and checks that the image shrank
by the predicted number of bytes, that every remaining file has the same
content, owner and mode, and that a second run finds nothing left.

The corpus runs weekly and on demand (`.github/workflows/corpus.yml`), and
is run by hand before a release is tagged. The last full run passed 101 of 101. Five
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
