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

- A JSON Schema for the report (`schemas/report.v1.schema.json`) and a field
  reference (`docs/json.md`). The four legacy `headline` fields are marked
  deprecated.
- SARIF output carries one `error` result per failed check (`check/<name>`),
  so code scanning shows why a job failed.
- Releases run the whole of CI first, create a GitHub Release from this
  file, and move the image's `latest` tag only for the highest version.
- CONTRIBUTING.md, a pull request template and a bug report form.

### Fixed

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
- A container image, and a command line that runs on Node 22 or newer with no
  dependencies.
- A two-process design: the analysis runs under Node's permission model and
  reads only the named inputs, and the container engine is called only by the
  supervisor.
