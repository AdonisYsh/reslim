# Security

reslim runs in CI on images and Dockerfiles it did not write, often a pull
request's. It is built on the assumption that both, and every file in the
working directory, are hostile.

## Supported versions

| Version           | Security fixes                   |
| ----------------- | -------------------------------- |
| 0.1.x             | Yes, the latest minor release line |
| Older minor lines | No                               |

Before 1.0, fixes go only into the newest release.

## Reporting a vulnerability

Use GitHub's private reporting: **Security → Report a vulnerability** on this
repository. Please do not open a public issue. Include the command line, the
input (or a script that builds it) and what happened.

A report is in scope when an image, a Dockerfile or the contents of the
working directory can make reslim

- read a file that is not one of its inputs, or write one the command line did not name;
- start a program, or pass an option of its choosing to the container engine;
- print something a terminal, a CI log, a pull request comment or a SARIF
  viewer acts on (escape sequences, workflow commands, Markdown, mentions, links);
- exit 0 for an image that is over a limit given on the command line;
- propose, as **safe**, a Dockerfile change that alters what the image contains or does;
- run past `--timeout`.

We aim to acknowledge a report within 7 days, and fix high and critical ones
first. There is no guaranteed time to a fix.
We credit the reporter in the release notes unless they ask otherwise.

## What the tool does about it

**Two processes.** `bin/reslim.mjs` starts a supervisor that reads the command
line and nothing else. It starts the analysis in a second process under Node's
permission model with:

- read access to a copy of the tool's own code (`cli/`, `engine/`, `package.json`)
  and to a copy of each input file the command line named;
- read and write access to a work directory beside those copies, and nothing else;
- no permission to start a process, load native code, start a worker or open the inspector;
- an environment without the job's variables (no `GITHUB_TOKEN`, no cloud credentials).

Two more layers sit on top of that. Both apply to the analysis only:

- **Linux namespaces.** Where the system lets this user make them, the
  analysis starts in namespaces of its own. With `bwrap` (bubblewrap) it has
  its own network (loopback only), its own process list and its own file
  system, so no Unix socket of the host, Docker's included, is reachable. With
  `unshare` it gets the same: reslim builds a minimal root of its own (the
  system directories read only, the run directory read only apart from the work
  directory) and starts Node without capabilities; `unshare` is offered only when
  the tools for that are installed. Neither is used on macOS or Windows, or where the system restricts
  user namespaces. GitHub's Ubuntu 24.04 runners restrict them. Install the
  bubblewrap package there (`sudo apt-get install -y bubblewrap`) for the
  strongest isolation: Ubuntu's own bubblewrap should be allowed through that
  restriction.
- **Lockdown (Node 22.15 or later).** Before it reads any input, the analysis
  removes the ways JavaScript offers to open a network socket, call `fetch` or
  a WebSocket, signal another process or reach native bindings. Only the
  built-in modules it needs can be loaded. The supervisor also refuses to open
  its own debugger on `SIGUSR1`, so the analysis cannot use that signal to run
  code in it.

`meta.isolation` in the JSON report says which of these applied on a run.

The supervisor makes the copies in one new temporary directory whose path
includes 128 random bits. Each input is a hard link or a copy, under a fixed
name. It refuses to start if any of the sources holds a symbolic link or a
special file. The reason is that Node's permission model checks a path as it is
written, while the system follows every link on the way. A link the analysis
could reach from a granted path, or a granted path that someone could rebuild
with a link in it, would let it past those permissions. `fs.cp` keeps a link
it copies, so a copy made that way could carry one in. The copies hold no link,
and the random name stops the path from being guessed.

Operational consequence: an input on a different filesystem from `TMPDIR` is
copied, not linked, so it takes its size again in disk space. The copy stops
between 4 MiB chunks when `--timeout`, SIGINT, SIGTERM, SIGHUP or SIGQUIT arrives. A run killed
outright (SIGKILL) leaves its directory; each later run removes the
`TMPDIR/reslim-XXXXXX` directories of the same user, and nothing else. A
directory whose run has ended (`owner.json` names a process that is gone, on
the same host and in the same PID namespace) is removed. On Linux a live PID
counts as the run only if that process's start, in clock ticks since boot, is
the one `owner.json` recorded for the same boot (from /proc), so a change of
the wall clock cannot make a live run look gone; for an `owner.json` without
those (written by an older reslim), only if it started no later than a minute
after the run began. Otherwise the PID was reused and the directory is
removed. One from another host or container, or whose owner cannot be checked,
is removed only 24 hours after its time limit, or after its start when it has
none. A `reslim-XXXXXX` directory with nothing in it at all (a run killed
before it wrote `owner.json`) is removed once it has not changed for 24 hours.
A sandbox directory of another host or container sharing `TMPDIR` is removed
by age only (24 hours after its limit or start), so do not share `TMPDIR`
between hosts for runs longer than that.

The analysis asks the supervisor for the two things it cannot do itself: run
the container engine on an image reference (checked against the reference
grammar, passed after `--`, no shell), and write the output files, whose paths
come from the command line and never from the request. Node's permission model
does not restrict the network before Node 25, so the lockdown and the
namespaces do that job; the analysis code contains no network call, and a test
fails if one is added.

**Paths.** A path that enters the working directory and leaves it through a
symbolic link is refused, for reading and for writing. Nothing is written into
a `.git` directory. `.dockerignore` is never written through a link. A name
that is a valid image reference is never read as a file: a file named
`myapp:ci` in a pull request stops the run instead of replacing the image.

**Archives.** An archive whose `manifest.json` and `index.json` describe the
same image with different layers is refused, as is one whose layer count does
not match its config. File names are capped at 4096 and in total, and the member names of the outer
archive at 32 Mi (33,554,432), counted in UTF-16 code units (characters outside
the Basic Multilingual Plane count twice). A tar header
with a number beyond 2^53, a negative or unsafe size, an inconsistent sparse
map, or an extension record, sparse map or old-GNU extension chain over 8 MiB
is refused (`NOT_A_TAR`): a size that was taken as negative could lower the
size a `--max-size` check sees. A PAX global header changes no entry's name,
size or owner, as in Go's archive/tar that Docker and containerd read layers
with, so it cannot make reslim read a layer differently from them. Byte totals
past 2^53 − 1, where a JavaScript number stops being exact, are refused
(`IMAGE_TOO_LARGE`) rather than rounded. Memory grows with the number of
entries, about 750 bytes each at peak: more than 2,000,000 entries (about
1.5 GB) or more than 100,000 outer-archive members is refused
(`IMAGE_TOO_LARGE`). A whiteout that names nothing,
`.` or `..` is refused (`WHITEOUT_NAME_INVALID`), as containerd refuses it.
Bytes carried by whiteout, opaque, root and AUFS entries count toward the size
gate. A gzip'd archive may unpack to 1 GiB plus 100 times its size. The run
ends after `--timeout` seconds (default 900) whatever the input does; the limit
holds from the start, while inputs are staged and the system probed too, as do
SIGINT, SIGTERM, SIGHUP and SIGQUIT (exit 130, 143, 129, 131).
Report files are written without following a link at the final path (`O_NOFOLLOW`; Windows has none and checks the path just before).

**Output.** Every string from the image or the Dockerfile is escaped before it
reaches a terminal, a log, Markdown, SARIF or JSON: control characters,
bidirectional and zero-width characters, every non-ASCII space, HTML, Markdown
syntax, mentions, autolinks and GitHub workflow commands. Build-argument
values, credential-named `ENV`/`ARG`/`LABEL` values and credential-shaped text
in recorded commands are printed as `***`.

**Fixes.** A rewrite is produced only for a line whose text matches what the
image's history recorded, is re-parsed after the edit, and is refused when the
instruction count or the commands outside the edit changed. Words inside
quoted strings and here-documents are not edited. `tools/corpus.mjs` applies
the safe rewrites to real images, rebuilds them and compares the result file
by file with the original.

**Supply chain.** No dependencies: `package.json` has none and a test keeps it
so. The action runs on the runner's own Node and uses no other action. CI pins
every action to a commit and every scanner to an image digest. The published
image holds the Node binary, the three libraries it loads and this tool: no
shell, no package manager.

**Limits.**

- The analysis process's verdict is trusted. An analysis process taken over by
  a hostile image can report a pass and write a misleading report and job
  summary. The sandbox limits what it can read, write and run; it cannot make
  its answer honest. A gate result is only as trustworthy as the analysis.
- Native-code flaws. The lockdown and the permission model are checks in
  JavaScript. A flaw in V8 or Node that gets past them leaves only the
  namespaces. With `bwrap` or `unshare` the host's Unix sockets, the
  container engine's included, stay out of reach. With no namespaces, everything the runner's user can reach is.
- Windows and macOS have no namespaces. There only the permission model and
  the lockdown apply.
- Before Node 22.15 there is no lockdown. Then the network is not closed in
  the process, and a compromised analysis could send what it can read (its own
  copies of the inputs) over it, unless a namespace stops it.
- Check `meta.isolation` in the JSON report to see what applied on your runner.
  If `netns` is `none` and `lockdown` is `false`, the analysis ran on the
  permission model alone.
- `--timeout 0` removes the time limit. The default is 900 s.
- Windows is experimental: it runs in CI but is not supported. On Windows the channel between the two processes has
  only a message-count limit, not the size limits it has on Linux and macOS, and
  the requests are not taken one at a time.
- The host cannot check that a recursive `chown` covers what the flagged
  `COPY` writes: that needs image data, which only the analysis has. A
  compromised analysis could give a `COPY` right before such a `chown` that
  `chown`'s owner and mode, and make the `chown` not recursive, so files under
  its targets that the `COPY` did not write keep their owner.
- The report a `workflow_run` job posts (`.github/workflows/pr-report.yml`) was
  written by the pull request's own run. reslim escapes what it prints, but that
  run can replace the file: the comment may hold any Markdown its author chose.
- `--pull-base` decides from the reference's spelling, without DNS, whether a
  registry is local or private. A registry name whose DNS points at a private
  address is not caught. Name such a base with `--base` only if you mean it.

## Cryptography and quantum computers

reslim has no public-key cryptography, no encryption, no signatures and no keys,
so it has nothing Shor's algorithm breaks. It uses:

- SHA-256, to compare file contents and name a pull request comment. Grover's
  algorithm leaves about 128 bits against a preimage; a collision takes about
  2^128 work, or in theory 2^85 with a quantum computer and memory of that size.
  A test (tests/crypto.test.js) fails on other hashes, ciphers, keys or signatures
  in the tool's code: it reads the source text, so it guards against mistakes, not
  against code written to hide from it.
- the operating system's random bytes, for names nobody may guess: 128 bits for the
  directory the analysis works in, about 36 bits (Node's `mkdtemp`) for the directory
  around it, which is made with no access for anyone else.

What surrounds it is not all quantum-safe, and reslim cannot make it so:

- **Release attestations** are signed through Sigstore with elliptic curves (ECDSA),
  which a large quantum computer would break. Each release also lists SHA-512
  checksums of its source archive and image manifest. They are published beside those files, so they show
  nothing on their own: they are useful against a copy of the list obtained
  another way, or against a rebuild of the image from the tagged commit (the
  release workflow builds it to be reproducible; no test checks that yet).
- **TLS** to registries and to GitHub belongs to the container engine and Node.
  Whether a connection uses a post-quantum key exchange depends on both ends.
- **Git** names commits on GitHub by SHA-1, also in a pin of this Action. That is weak
  against collisions without any quantum computer.

## What it does not defend against

- **The command line and the workflow file.** Whoever writes them decides
  what is read and written.
- **The baseline.** `--baseline` is trusted: take it from the default branch's
  artifact, not from the pull request's tree.
- **`--pull-base`** pulls whatever the Dockerfile's `FROM` names, as
  `docker build` did before it.
- **Secrets written into commands.** `RUN curl -H "X-Key: abc"` is in the
  image's history for anyone who has the image. reslim hides the shapes it
  knows; use build secrets (`RUN --mount=type=secret`).
- **Node itself and the container engine.**
