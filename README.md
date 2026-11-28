# reslim

Measures a container image layer by layer, says which bytes do not need to be
there, and writes the Dockerfile change that removes them. Built for CI:
offline, no dependencies, one command or one GitHub Action step.

```
$ reslim myapp:ci -f Dockerfile

Image    myapp:ci  linux/amd64
Size     142.7 MB in 4 layers, 72.3 MB compressed
           base image     78.2 MB  (1 layer)
           your layers    64.5 MB  (3 layers)

Layers
   #       size     hidden  source
   0    78.2 MB   788.5 kB  base             #(nop) ADD file:eed88e94d6aa7c9da62836e137f889e03988c1a6b237b0cedb6ca…
   1    55.3 MB          -  Dockerfile:2     RUN /bin/sh -c apt-get update
   2     9.2 MB          -  Dockerfile:3     RUN /bin/sh -c apt-get install -y curl
   3       21 B          -  Dockerfile:4     COPY hello.sh /usr/local/bin/hello.sh

55.3 MB (38.7%) can be removed with no change in behaviour. A further 582.8 kB to 1.6 MB is possible with trade-offs to review.

SAFE: NO CHANGE IN BEHAVIOUR

  R1  −55.3 MB  Dockerfile:2-3
      Run apt-get update and the installs that use it as one RUN, and remove the package lists at its end (lines 2–3)
      55.3 MB of package lists under /var/lib/apt/lists are stored in this layer.
      Dockerfile:
        -RUN apt-get update
        -RUN apt-get install -y curl
        +RUN apt-get update \
        + && apt-get install -y curl \
        + && rm -rf /var/lib/apt/lists/*
```

(Shortened: the full report also says where each layer's bytes come from, by
package. Rebuilt with that change, the image is 55.3 MB smaller.)

Every recommendation has one of three levels:

- **safe**: a rewrite that leaves the built filesystem and the run-time
  behaviour as they are, minus the bytes named. The number is measured in the
  layer tars, not estimated, and `--fix` applies it.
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
out of memory). Only 1 means the image is over a limit.

Needs Node 22 or newer. Nothing to install: clone the repository and run
`bin/reslim.mjs`, or use the container image.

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
docker save myapp:ci | docker run --rm -i --network none --read-only --tmpfs /tmp \
  -v "$PWD:/work:ro" reslim - -f Dockerfile --max-size 500MB
```

The image holds the Node binary and this tool, no shell and no package
manager, and needs neither the network nor a writable filesystem.

## Security

The image, the Dockerfile and the working directory are treated as hostile.
The analysis runs in a second process that can read the files named on the
command line, write one temporary directory, and nothing else: it cannot start
a program, and it does not see the job's environment. Symbolic links that lead
out of the working directory are refused, nothing from the inputs reaches a
log, a pull request comment or a report unescaped, and credentials in the
image's history are printed as `***`. [SECURITY.md](SECURITY.md) has the
threat model, what is and is not defended, and how to report a problem.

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

On the last full run all 101 passed. 45 images had safe rewrites: rebuilt,
they were 1,351.0 MB smaller in total against a predicted 1,350.8 MB, and no
image of the third group got safe advice. Five cases are marked as known
limits: what they contain is only avoidable if one knows what the image is for.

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
