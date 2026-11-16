// command-text: the normalized command text align compares (CONTRACTS §2.3).
// These tests look for each instruction's text among the history entries; they
// do not pair entries with instructions (that is align's job).

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadIndexDump, readText } from './env.js';
import {
  dockerfileCommandText, historyKeyword, matchStrategy, normalizeDockerfileCommand, historyBuildArgs, normalizeHistoryCommand,
  prefixShell,
} from '../engine/command-text.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { parseHistoryJson } from '../engine/history-json.js';

const DOCKERFILE = { 'a-legacy': 'a' };
const PIPEFAIL = ['/bin/sh', '-o', 'pipefail', '-c'];

// Recorded by the legacy builder (DOCKER_BUILDKIT=0, Docker 29.7.2) for
//   FROM alpine:3.24.1 / ARG GREETING=hello / COPY hello.txt /opt/g/hello.txt /
//   RUN ["/bin/sh", "-c", "echo exec > /opt/g/exec.txt"] /
//   RUN /bin/sh -c 'echo nested > /opt/g/nested.txt' /
//   SHELL ["/bin/sh", "-o", "pipefail", "-c"] /
//   RUN printf 'a\nb\n' | wc -l > /opt/g/lines.txt / ENV X=1 / WORKDIR /opt/g
// It is not a committed fixture: the legacy builder cannot build heredocs.
const LEGACY_PROBE = [
  ['/bin/sh -c #(nop)  ARG GREETING=hello', null, 'ARG', 'ARG GREETING=hello'],
  ['/bin/sh -c #(nop) COPY file:d5e01f9ded2658899111c5b8ae11cf0c8ac54b51891d464eb806b666842816ac in /opt/g/hello.txt ', null,
    'COPY', 'COPY file:d5e01f9ded2658899111c5b8ae11cf0c8ac54b51891d464eb806b666842816ac in /opt/g/hello.txt'],
  ['|1 GREETING=hello /bin/sh -c echo exec > /opt/g/exec.txt', 'exec', 'RUN', '/bin/sh -c echo exec > /opt/g/exec.txt'],
  ["|1 GREETING=hello /bin/sh -c /bin/sh -c 'echo nested > /opt/g/nested.txt'", null, 'RUN', "/bin/sh -c 'echo nested > /opt/g/nested.txt'"],
  ['/bin/sh -o pipefail -c #(nop)  SHELL [/bin/sh -o pipefail -c]', PIPEFAIL, 'SHELL', 'SHELL [/bin/sh -o pipefail -c]'],
  ["|1 GREETING=hello /bin/sh -o pipefail -c printf 'a\\nb\\n' | wc -l > /opt/g/lines.txt", PIPEFAIL, 'RUN', "printf 'a\\nb\\n' | wc -l > /opt/g/lines.txt"],
  ['/bin/sh -o pipefail -c #(nop)  ENV X=1', PIPEFAIL, 'ENV', 'ENV X=1'],
  ['/bin/sh -o pipefail -c #(nop) WORKDIR /opt/g', PIPEFAIL, 'WORKDIR', 'WORKDIR /opt/g'],
];

test('command-text: legacy builder entries, default and custom SHELL', () => {
  for (const [createdBy, shellArg, keyword, text] of LEGACY_PROBE) {
    const shell = shellArg === 'exec' ? null : shellArg ?? undefined;
    assert.equal(historyKeyword(createdBy, shell), keyword, createdBy);
    assert.equal(normalizeHistoryCommand(createdBy, shell), text, createdBy);
  }
  // Under the default shell the pipefail entries are not recognized as shell-prefixed.
  assert.equal(historyKeyword('/bin/sh -o pipefail -c #(nop)  ENV X=1'), null);
  assert.equal(normalizeHistoryCommand('/bin/sh -o pipefail -c #(nop)  ENV X=1'), '/bin/sh -o pipefail -c #(nop) ENV X=1');
});

test('command-text: BuildKit entries, envelope first, then |N, then one shell prefix', () => {
  const cases = [
    ['RUN /bin/sh -c apt-get update # buildkit', undefined, 'apt-get update'],
    ['RUN |2 A=1 B=x/y /bin/sh -c echo "$A" # buildkit', undefined, 'echo "$A"'],
    ['RUN |1 GREETING=hello /bin/sh -c set -e\nmkdir -p /opt/g\n # buildkit', undefined, 'set -e mkdir -p /opt/g'],
    ["RUN |1 GREETING=hello /bin/sh -o pipefail -c printf 'a\\nb\\n' | wc -l > /x # buildkit", PIPEFAIL, "printf 'a\\nb\\n' | wc -l > /x"],
    ['RUN |1 GREETING=hello /bin/sh -c echo exec > /opt/g/exec.txt # buildkit', null, '/bin/sh -c echo exec > /opt/g/exec.txt'],
    ['COPY /opt/venv /opt/venv # buildkit', undefined, '/opt/venv /opt/venv'],
    ['COPY <<EOF /opt/g/copied.txt # buildkit', PIPEFAIL, '<<EOF /opt/g/copied.txt'],
    ['ADD alpine-minirootfs-3.24.1-x86_64.tar.gz / # buildkit', undefined, 'alpine-minirootfs-3.24.1-x86_64.tar.gz /'],
    // Not text-compared; the keyword stays, which is harmless.
    ['WORKDIR /usr/src/app', undefined, 'WORKDIR /usr/src/app'],
    ['CMD ["node" "src/server.js"]', undefined, 'CMD ["node" "src/server.js"]'],
    ["# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'", undefined, "# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'"],
    // The order matters: with `RUN ` still in front neither |N nor the shell is at the start.
    ['RUN |0 /bin/sh -c true # buildkit', undefined, 'true'],
  ];
  for (const [createdBy, shell, want] of cases) {
    assert.equal(normalizeHistoryCommand(createdBy, shell), want, JSON.stringify(createdBy));
  }
  assert.deepEqual(
    ['RUN /bin/sh -c x # buildkit', 'COPY a b # buildkit', 'WORKDIR /x', 'EXPOSE [3000/tcp]', 'USER',
      '# debian.sh', 'mkdir /x', '', 'RUN|x'].map((c) => historyKeyword(c)),
    ['RUN', 'COPY', 'WORKDIR', 'EXPOSE', 'USER', null, null, null, null]);
});

test('command-text: the shell prefix is stripped exactly once, never in a loop', () => {
  // `RUN /bin/sh -c 'echo nested'` is recorded with the builder's own prefix in
  // front of the user's: `/bin/sh -c /bin/sh -c 'echo nested'` (fixture g).
  // Stripping once leaves exactly what the Dockerfile says. A loop would also
  // eat the user's prefix and the texts would no longer be equal, so the
  // single strip is deliberate, not a bug.
  const recorded = "RUN |1 GREETING=hello /bin/sh -c /bin/sh -c 'echo nested > /opt/g/nested.txt' # buildkit";
  const dockerfile = "/bin/sh -c 'echo nested > /opt/g/nested.txt'";
  assert.equal(normalizeHistoryCommand(recorded), normalizeDockerfileCommand(dockerfile));
  assert.equal(normalizeHistoryCommand('/bin/sh -c /bin/sh -c /bin/sh -c x'), '/bin/sh -c /bin/sh -c x');
});

test('command-text: the |N prefix is removed only when the shell follows it', () => {
  const cases = [
    ['|2 MAVEN_VERSION=3.9.11 MAVEN_SHA512=bcfe /bin/sh -c rm /tmp/x', undefined, 'rm /tmp/x'],
    ['|1 EMPTY= /bin/sh -c true', undefined, 'true'],
    ['|2 ONLY=one /bin/sh -c x', undefined, '|2 ONLY=one /bin/sh -c x'],
    ['|1 V=has space /bin/sh -c x', undefined, '|1 V=has space /bin/sh -c x'],
    ['|1 V=1 /bin/bash -c make', undefined, '|1 V=1 /bin/bash -c make'],
    ['|1 V=1 /bin/bash -c make', ['/bin/bash', '-c'], 'make'],
    ['|1 V=1 /usr/bin/env python3 x.py', null, '/usr/bin/env python3 x.py'],
  ];
  for (const [createdBy, shell, want] of cases) {
    assert.equal(normalizeHistoryCommand(createdBy, shell), want, createdBy);
  }
});

test('command-text: the Dockerfile side only collapses whitespace', () => {
  assert.equal(normalizeDockerfileCommand('  a   b\n\nc\t'), 'a b c');
  assert.equal(normalizeDockerfileCommand('/bin/sh -c x'), '/bin/sh -c x');
  assert.equal(normalizeDockerfileCommand('|1 A=1 x'), '|1 A=1 x');
  assert.equal(normalizeDockerfileCommand("RUN x # buildkit"), 'RUN x # buildkit');
});

test('command-text: which text each instruction form is compared by (fixture g)', async () => {
  const model = parseDockerfile(await readText('fixtures/dockerfiles/g.Dockerfile'));
  const view = model.instructions.map((i) => [i.lineStart, i.keyword, dockerfileCommandText(i), prefixShell(i)]);
  const sh = ['/bin/sh', '-c'];
  assert.deepEqual(view, [
    [4, 'FROM', null, sh],
    [6, 'ARG', null, sh],
    [9, 'RUN', 'set -e\nmkdir -p /opt/g\necho "$GREETING" > /opt/g/greeting.txt\n', sh],
    [16, 'RUN', 'cat <<EOF > /opt/g/config.ini\n[main]\nname=g\nEOF', sh],
    [22, 'RUN', 'echo tabbed > /opt/g/tabbed.txt\necho "a\tb" >> /opt/g/tabbed.txt\n', sh],
    [28, 'RUN', null, sh],
    [34, 'COPY', '<<EOF /opt/g/copied.txt', sh],
    [39, 'RUN', 'sh -e <<EOF\necho stdin > /opt/g/stdin.txt\nEOF', sh],
    [44, 'RUN', 'cat <<A > /opt/g/a.txt && cat <<B > /opt/g/b.txt\nfirst\nA\nsecond\nB', sh],
    [51, 'RUN', '/bin/sh -c echo exec > /opt/g/exec.txt', null],
    [54, 'RUN', "/bin/sh -c 'echo nested > /opt/g/nested.txt'", sh],
    [57, 'SHELL', null, PIPEFAIL],
    [58, 'RUN', "printf 'a\\nb\\n' | wc -l > /opt/g/lines.txt", PIPEFAIL],
    [59, 'RUN', 'echo "under the custom shell" > /opt/g/shell.txt\n', PIPEFAIL],
    [63, 'WORKDIR', null, PIPEFAIL],
    [64, 'CMD', null, PIPEFAIL],
  ]);
});

test('command-text: matching strategy per instruction and entry', () => {
  const model = parseDockerfile([
    'FROM a',
    'RUN echo hi',
    'RUN <<END',
    '#!/usr/bin/env python3',
    'print(1)',
    'END',
    'COPY a /b',
    'ADD x.tgz /y',
    'ENV A=1', 'EXPOSE 80', 'CMD ["x"]', 'ENTRYPOINT ["x"]', 'LABEL a=b', 'USER u', 'VOLUME /v',
    'STOPSIGNAL TERM', 'HEALTHCHECK NONE', 'SHELL ["/bin/sh", "-c"]', 'WORKDIR /w', 'ARG B=2',
    'ONBUILD RUN x', 'MAINTAINER m',
  ].join('\n'));
  const buildkit = { COPY: 'COPY a /b # buildkit', ADD: 'ADD x.tgz /y # buildkit' };
  const view = model.instructions.slice(1)
    .map((i) => [i.keyword, matchStrategy(i, buildkit[i.keyword] ?? 'RUN /bin/sh -c echo hi # buildkit')]);
  assert.deepEqual(view, [
    ['RUN', 'text'], ['RUN', 'position-only'], ['COPY', 'text'], ['ADD', 'text'],
    ...['ENV', 'EXPOSE', 'CMD', 'ENTRYPOINT', 'LABEL', 'USER', 'VOLUME', 'STOPSIGNAL', 'HEALTHCHECK', 'SHELL',
      'WORKDIR', 'ARG', 'ONBUILD', 'MAINTAINER'].map((k) => [k, 'position-only']),
  ]);
  // Legacy-builder COPY/ADD entries name a content hash, not the sources.
  const copy = model.instructions.find((i) => i.keyword === 'COPY');
  const add = model.instructions.find((i) => i.keyword === 'ADD');
  assert.equal(matchStrategy(copy, LEGACY_PROBE[1][0]), 'position-only');
  assert.equal(matchStrategy(add, '/bin/sh -c #(nop) ADD file:0f3a in /y '), 'position-only');
  assert.equal(matchStrategy(model.instructions[1], '|1 A=1 /bin/sh -c echo hi'), 'text', 'legacy RUN is still text');
});

for (const name of FIXTURE_NAMES) {
  test(`command-text fixture ${name}: every text-compared instruction meets its history entry`, async () => {
    const model = parseDockerfile(await readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`));
    const index = await loadIndexDump(name);
    const cli = parseHistoryJson(await readText(`fixtures/history/${name}.json`));
    const final = model.stages.at(-1).index;
    let checked = 0;
    for (const ins of model.instructions) {
      const text = ins.stage === final ? dockerfileCommandText(ins) : null;
      if (text === null) continue;
      const shell = prefixShell(ins);
      const want = normalizeDockerfileCommand(text);
      for (const [label, entries] of [['config', index.history], ['docker history', cli.history]]) {
        const found = entries.filter((h) => historyKeyword(h.createdBy, shell) === ins.keyword
          && matchStrategy(ins, h.createdBy) === 'text'
          && normalizeHistoryCommand(h.createdBy, shell) === want);
        assert.equal(found.length, 1, `${label}, line ${ins.lineStart}: ${JSON.stringify(want)}`);
      }
      checked++;
    }
    assert.ok(checked > 0);
  });
}

test('command-text fixture g: a shebang heredoc is recorded without its text', async () => {
  const index = await loadIndexDump('g');
  assert.ok(index.history.some((h) => h.createdBy === 'RUN |1 GREETING=hello /bin/sh -c /dev/pipes/EOF # buildkit'));
  const model = parseDockerfile(await readText('fixtures/dockerfiles/g.Dockerfile'));
  const shebang = model.instructions.find((i) => i.lineStart === 28);
  assert.equal(dockerfileCommandText(shebang), null);
});

test('command-text fixture d: tabs turned into spaces by `docker history` normalize away', async () => {
  const index = await loadIndexDump('d');
  const cli = parseHistoryJson(await readText('fixtures/history/d.json'));
  let tabbed = 0;
  index.history.forEach((h, i) => {
    const fromCli = cli.history[i].createdBy;
    if (h.createdBy.includes('\t')) {
      tabbed++;
      assert.notEqual(fromCli, h.createdBy);
    }
    assert.equal(normalizeHistoryCommand(fromCli), normalizeHistoryCommand(h.createdBy), `entry ${i}`);
  });
  assert.equal(tabbed, 3);
});

test('command-text: a truncated history command never meets its full form', () => {
  assert.notEqual(normalizeHistoryCommand('RUN /bin/sh -c apt-get update  && apt-get in…'),
    normalizeDockerfileCommand('apt-get update  && apt-get install -y git'));
});

test('command-text: historyBuildArgs reads the values a build really used', () => {
  const m = (createdBy, names, shell) => Object.fromEntries(historyBuildArgs(createdBy, names, shell));
  assert.deepEqual(m('RUN |2 VERSION=1.2.3 DEST=/opt/app /bin/sh -c make # buildkit', ['VERSION', 'DEST']), { VERSION: '1.2.3', DEST: '/opt/app' });
  assert.deepEqual(m('|1 MSG=two words /bin/sh -c echo', ['MSG']), { MSG: 'two words' });
  assert.deepEqual(m('RUN |2 A=x y B= /bin/bash -c make # buildkit', ['B', 'A'], ['/bin/bash', '-c']), { A: 'x y', B: '' });
  // Nothing recorded, an unknown shell, or a value that looks like another argument: no guess.
  assert.deepEqual(m('RUN /bin/sh -c make # buildkit', ['A']), {});
  assert.deepEqual(m('RUN |1 A=1 /bin/zsh -c make # buildkit', ['A']), {});
  assert.deepEqual(m('RUN |1 A=1 B=2 /bin/sh -c make # buildkit', ['A', 'B']), {});
  assert.deepEqual(m('RUN |2 A=1 C=2 /bin/sh -c make # buildkit', ['A', 'B']), {});
});
