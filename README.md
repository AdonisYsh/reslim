# reslim

Measures a container image layer by layer and says what can come out of it,
with the Dockerfile change for each saving. Built to run in CI. Offline, no
dependencies, Node 22 or newer.

Every recommendation is one of three levels:

- **safe**: a rewrite that leaves the built filesystem and the run-time
  behaviour as they are, minus the bytes named. The number is measured in the
  layer tars, not estimated, and `--fix` applies it.
- **review**: saves space with a stated trade-off (for example
  `--no-install-recommends`, removing docs, dev dependencies, `.git`).
- **structural**: a redesign to test yourself (multi-stage, another base).

## Use

```sh
reslim myapp:latest -f Dockerfile                 # report
reslim myapp:latest -f Dockerfile --fix           # write the safe rewrites into the Dockerfile
reslim myapp:latest --max-size 500MB --max-savings 0   # exit 1 when a check fails
docker save myapp:latest | reslim - -f Dockerfile # no container engine needed
```

The image is an image reference (saved through docker or podman), a
`docker save` archive, or `-` for stdin. `reslim --help` lists every
option: output formats (text, Markdown, JSON, SARIF, GitHub annotations),
checks (`--max-size`, `--max-compressed-size`, `--max-savings`,
`--baseline` with `--max-growth`) and `--ignore`.

Exit codes: 0 all checks passed, 1 a check failed, 2 usage or input error, 3 the
analysis itself failed (an internal error, the `--timeout` of 900 seconds, out of
memory). Only 1 means the image is over a limit.

The image and the Dockerfile are treated as untrusted input: the analysis runs
in a child process under that time limit, and nothing from them reaches a log,
a pull request comment or a report without being escaped. Build-argument values
recorded in the image history are shown as `***`. The tool has no dependencies.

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

The step writes the report to the job summary, annotates the Dockerfile
lines, and exposes `size`, `compressed-size`, `safe-savings`, `json`,
`markdown`, `sarif` and `exit-code` outputs. Keep the JSON of the default branch
as an artifact and pass it as `baseline` with `max-growth: 5%` to stop size
regressions; a missing baseline file fails the step unless
`allow-missing-baseline: true` is set (for the first run).

### Any other CI

```sh
docker build -t reslim .          # this repository's Dockerfile
docker save myapp:ci | docker run --rm -i -v "$PWD:/work" reslim - -f Dockerfile --max-size 500MB
```

## Layout

`engine/` is the analysis (tar reader → index → alignment with the
Dockerfile → hidden bytes → packages → attribution → junk → `rules.js` →
`report.js`), pure and browser-compatible; `engine/dockerfile-edit.js`
produces and verifies every rewrite. `cli/` is the command line and the
renderers; `action.yml` and `action/` the GitHub Action. `DESIGN.md`, `CONTRACTS.md` and
`RULES-CATALOGUE.md` are the specifications; where `engine/rules.js` is
stricter than the catalogue, its header says how.

## Waste report

`node tools/waste-report.mjs f` prints the waste findings of a fixture in
plain text: every finding with its layers, Dockerfile lines and largest
files, and the check that visible plus wasted bytes equal the content bytes.
`--files N` lists more files per finding; `--no-base` drops the base inspect.
The dumps hold no content hashes, so modified copies show as `unproven`.

## Attribution report

`node tools/attribution-report.mjs a` prints where a fixture's stored bytes
went: per Dockerfile line, per command of a chained RUN, per owner (package
or command-text rule), in MB, with the confidence and the evidence for the
command label. Base layers are listed first, attributed by package databases
only. `--owners N` lists more owners per command, `--junk` adds the build-junk
totals, `--no-base` drops the base inspect. Package databases are committed
for fixtures a, c, d and e only (`fixtures/captured/`); the others show
command-text attribution alone.

## Running the tests

Node 22 or newer, no install step (on NixOS: `nix-shell --run 'node tests/node.js'`):

```sh
node tests/node.js                  # all tests
node tests/node.js --filter tar     # tests whose name contains "tar"
```

The tests read only committed files. In a browser, serve the repository over
`http://localhost` (ES modules do not load from `file://`) and open
`tests.html`; `node tools/serve.mjs --port 8000` is a dependency-free server.
The CLI and memory tests run only under Node.

## Fixtures

`fixtures.sh` builds the fixture images with Docker and writes them, with
their history, inspect output and `layers.tsv`, to `~/diet-fixtures`
(`DIET_FIXTURES_OUT` overrides it). The repository commits what the tests
need from that output:

| Directory | Contents | Written by |
|---|---|---|
| `fixtures/dockerfiles/` | the Dockerfiles and app sources | by hand |
| `fixtures/index/` | the `ImageIndex` of each image, without file contents | `tools/dump-index.mjs` |
| `fixtures/captured/` | package-database bytes of a, c, d and e (base64) | `tools/dump-captured.mjs` |
| `fixtures/history/` | `docker history --no-trunc` JSON, raw and human | copied |
| `fixtures/base-inspect/` | `docker image inspect` of each final stage's base | copied |
| `fixtures/readelf/` | GNU binutils' view of ELF files of a, c, d and e | `tools/readelf-reference.mjs` |
| `fixtures/strip/` | sizes before and after GNU `strip` | one-off measurement |
| `fixtures/expected/` | hand-verified numbers and the rules each fixture must and must not trigger | by hand |
| `fixtures/real/` | two real `docker save` archives (one with RUN layers), their Dockerfiles, and the shell source the second one runs | `fixtures/real/build.sh` |

The dump tools refuse to overwrite without `--force`, which protects the
hand-verified files. A rebuild pulls newer base packages, so regenerated dumps
will differ and the expected numbers must be re-verified.

Fixture `g` (heredocs, exec form, a custom SHELL) builds on `alpine:3.24.1`
without network access and is BuildKit-only: the legacy builder drops
heredoc bodies.

## Licence

MIT; see `LICENSE`.
