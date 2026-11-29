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
- Releases run the whole of CI first, create a GitHub Release from this
  file, and move the image's `latest` tag only for the highest version.
- CONTRIBUTING.md, a pull request template and a bug report form.
- An `engine` input for the Action.
- `BASE_PULL_REFUSED` and `BASE_PULL_FAILED` warnings when `--pull-base`
  did not pull the base image.

### Security

- Under `unshare` the analysis now gets a file system of its own too (a
  minimal root, no host socket reachable) and runs without capabilities;
  under both wrappers the run directory is read only apart from the work
  directory, and only the files Node maps are shown, not their directories.
- A `--fix` or `.dockerignore` change is written only when it is exactly a
  shape reslim's rules make (cleanups of the paths they name, the packages
  the same RUN installed, the ignore lines they add), in printable ASCII,
  once per output; the job summary has a total cap.
- The analysis process is locked down before it reads any input: only the
  built-in modules it needs can load, and sockets, `fetch`, process signals
  and native bindings are gone. On Linux it also runs in its own namespaces
  when the system allows it: bubblewrap (own network, processes and file
  system, so no host socket such as Docker's is reachable), else `unshare`
  (network and processes). The report says what applied in `meta.isolation`.
- The supervisor ignores SIGUSR1, so the analysis cannot open the
  supervisor's debugger and run code outside the sandbox.
- `node:sqlite`, V8 flags changed at run time and diagnostic files no longer
  get past the permission model; the analysis's own output cannot issue
  workflow commands; a disk guard stops an analysis that fills the disk.
- The supervisor inspects only the base images the Dockerfile or `--base`
  names, and passes on only the fields the analysis reads.
- A `--fix` may add cache mounts and cleanups only of the kinds reslim's
  rules make.
- `--pull-base` also refuses wildcard-DNS names (`*.nip.io`, `*.sslip.io`,
  and others) and names with an IP address in them.
- Node 22.22, 24.13, 25.3 or newer is required (CVE-2025-55130): older
  permission models let the analysis create links past its grants. Before each
  run reslim also tries to make one under the permission model, and refuses to
  run (exit 2) on a Node that lets it.
- The analysis process no longer reads the input files or the tool's code
  where they are. Node's permission model checks a path as it is written
  while the system follows the links on the way, so a link in the working
  directory, or a granted path rebuilt with a link in it, let a compromised
  analysis read and write anything the runner could. The supervisor now
  copies what the analysis reads into a temporary directory with a random
  name and no links, and grants only that.
- The supervisor reads the analysis process's channel itself, with a size
  limit per message, a limit on nesting and on the number of messages, and
  one request at a time (Linux and macOS).
- The supervisor writes a `--fix` only when it is a change reslim's own
  rules make (cleanups, flags, merges, cache mounts), and caps the size of
  every file it writes for the analysis.
- The Action strips its token and every `INPUT_*` variable before starting
  the command; container engines get an allowlisted environment only.
- `--pull-base` does not pull from an IP address, localhost, a name without
  a dot or a `.local`/`.internal` name taken from a Dockerfile's FROM line;
  name such a base with `--base`.
- Regular expressions that took quadratic or exponential time on hostile
  input (globs, Dockerfile directives and variables, secret scrubbing,
  workflow-command guarding, dpkg relations) are now linear.
- The Action's pull request comment is replaced only when it is its own (by
  author and a per-step key). This repository's own CI posts it from a
  separate workflow that runs no pull request code, and not for forks.

### Fixed

- A layer's `entryCount` counts every tar entry; it was one short (the root
  directory was left out).
- `--fix-output` always writes its file, a copy of the Dockerfile when no
  fix applies.
- Package-manager logs (apt, dpkg, apk, dnf/yum) written by a RUN are
  removed together with that RUN's index cleanup, and offered for review
  when they are all that is left.
- The `__pycache__` cleanup no longer reaches bytecode the base image ships.
- A `done` message sent just before the analysis process exits is no
  longer lost.
- `--max-savings` fails, instead of passing, when the Dockerfile does not
  match the image (or none was given, or it was edited after the build) and
  the image hides bytes a rule could act on; the headline says the saving
  could not be checked.
- An output path in a directory that does not exist or cannot be written is
  an input error (exit 2) before the analysis runs, not exit 3 after it.
- A failed check now exits 1 even when the reader closes the pipe early
  (`| head`); it used to exit 0. A closed stderr, on either process, no
  longer changes the exit code either.
- Exit 1 now always means a check failed: code that does not load, a crash
  of either process, or an analysis process that ends without reporting its
  result all exit 3.
- The analysis process stops when its supervisor is killed instead of
  running on.
- The Action ran nothing and passed when its path went through a symbolic
  link; its `exit-code` output now matches the step's result.
- A Dockerfile with a few hundred thousand continuation lines no longer
  overflows the stack.
- A baseline written by a different report version is refused instead of
  compared.
- `--json -` (and the other output options) is refused instead of writing a
  file named `-`; text output shows the rule name `--ignore` takes; `--help`
  lists nerdctl, the `./name` rule and exit codes 130 and 143.
- An unusable TMPDIR is one line of error and exit 3, not a stack trace.
- A truncated zstd layer is rejected like a truncated gzip one, and a zstd
  layer of several frames is read whole (Node 22 and early Node 24 stopped
  after the first frame).
- Reading a `docker save` archive's headers no longer reads about 128 times
  the archive's size.
- `--fix` writes nothing when the `.dockerignore` it extends cannot be read.
- The job summary stays under GitHub's size limit.
- A multi-member gzip apt log is handled the same on Node 22 and 24.
- Apt-log warnings carried no code.
- On Windows, the Dockerfile path in SARIF and annotations uses `/`.
