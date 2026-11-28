# Security

reslim runs in CI on images and Dockerfiles it did not write, often a pull
request's. It is built on the assumption that both, and every file in the
working directory, are hostile.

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

## What the tool does about it

**Two processes.** `bin/reslim.mjs` starts a supervisor that reads the command
line and nothing else. It starts the analysis in a second process under Node's
permission model with:

- read access to a copy of the tool's own code (`cli/`, `engine/`, `package.json`)
  and to a copy of each input file the command line named;
- read and write access to a work directory beside those copies, and nothing else;
- no permission to start a process, load native code, start a worker or open the inspector;
- an environment without the job's variables (no `GITHUB_TOKEN`, no cloud credentials).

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
copied, not linked, so it takes its size again in disk space.

The analysis asks the supervisor for the two things it cannot do itself: run
the container engine on an image reference (checked against the reference
grammar, passed after `--`, no shell), and write the output files, whose paths
come from the command line and never from the request. Node's permission model
does not restrict the network before Node 25; the analysis code contains no
network call, and a test fails if one is added.

**Paths.** A path that enters the working directory and leaves it through a
symbolic link is refused, for reading and for writing. Nothing is written into
a `.git` directory. `.dockerignore` is never written through a link. A name
that is a valid image reference is never read as a file: a file named
`myapp:ci` in a pull request stops the run instead of replacing the image.

**Archives.** An archive whose `manifest.json` and `index.json` describe the
same image with different layers is refused, as is one whose layer count does
not match its config. File names are capped at 4096 characters and in total.
A gzip'd archive may unpack to 1 GiB plus 100 times its size. The run ends
after `--timeout` seconds (default 900) whatever the input does.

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
