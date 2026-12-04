// dockerfile: Dockerfile text → DockerfileModel.

import { test, assert } from './runner.js';
import { isNode, readText } from './env.js';
import { parseDockerfile } from '../engine/dockerfile.js';

const issueCodes = (model) => model.issues.map((i) => `${i.line}:${i.code}`);
const brief = (model) => model.instructions.map((i) => [i.keyword, i.stage, i.lineStart, i.lineEnd]);
const cmds = (ins) => ins.commands?.map((c) => [c.joiner, c.program, c.text]) ?? null;
const lines = (...l) => `${l.join('\n')}\n`;
const SH = ['/bin/sh', '-c'];
const PIPEFAIL = ['/bin/sh', '-o', 'pipefail', '-c'];

/** commands:null on a shell-form RUN is never silent. */
function assertGiveUpsReported(model) {
  for (const ins of model.instructions) {
    if (ins.keyword !== 'RUN' || ins.form !== 'shell' || ins.commands !== null) continue;
    const reasons = model.issues.filter((i) => i.code === 'SHELL_SPLIT_UNCERTAIN' && i.line === ins.lineStart);
    assert.equal(reasons.length, 1, `RUN at line ${ins.lineStart} gave up without exactly one diagnostic`);
    assert.match(reasons[0].message, /^Commands not split because of .+; the RUN is treated as one unit\.$/);
    assert.equal(reasons[0].severity, 'warn');
  }
  const flagged = model.issues.filter((i) => i.code === 'SHELL_SPLIT_UNCERTAIN').map((i) => i.line);
  const nulls = model.instructions.filter((i) => i.keyword === 'RUN' && i.form === 'shell' && i.commands === null)
    .map((i) => i.lineStart);
  assert.deepEqual(flagged, nulls, 'every SHELL_SPLIT_UNCERTAIN belongs to a RUN with commands:null');
}

// ---------------------------------------------------------------- fixtures

// Hand-counted from fixtures/dockerfiles/*.Dockerfile: [keyword, stage, lineStart, lineEnd].
const FIXTURES = {
  a: { lineCount: 12, instructions: [['FROM', 0, 5, 5], ['RUN', 0, 7, 10], ['CMD', 0, 12, 12]] },
  'a-fixed': { lineCount: 13, instructions: [['FROM', 0, 5, 5], ['RUN', 0, 7, 11], ['CMD', 0, 13, 13]] },
  'a-legacy': { file: 'a' },
  b: {
    lineCount: 18,
    instructions: [['FROM', 0, 6, 6], ['WORKDIR', 0, 8, 8], ['COPY', 0, 10, 10], ['RUN', 0, 12, 12],
      ['RUN', 0, 14, 14], ['USER', 0, 16, 16], ['EXPOSE', 0, 17, 17], ['CMD', 0, 18, 18]],
  },
  c: {
    lineCount: 14,
    instructions: [['FROM', 0, 5, 5], ['WORKDIR', 0, 7, 7], ['COPY', 0, 9, 9], ['RUN', 0, 11, 11],
      ['EXPOSE', 0, 13, 13], ['CMD', 0, 14, 14]],
  },
  d: {
    lineCount: 14,
    instructions: [['FROM', 0, 4, 4], ['WORKDIR', 0, 6, 6], ['COPY', 0, 8, 8], ['RUN', 0, 9, 9],
      ['COPY', 0, 11, 11], ['EXPOSE', 0, 13, 13], ['CMD', 0, 14, 14]],
  },
  'd-multistage': {
    lineCount: 22,
    instructions: [['FROM', 0, 4, 4], ['RUN', 0, 6, 6], ['ENV', 0, 7, 7], ['WORKDIR', 0, 9, 9],
      ['COPY', 0, 10, 10], ['RUN', 0, 11, 11], ['FROM', 1, 13, 13], ['COPY', 1, 15, 15], ['ENV', 1, 16, 16],
      ['WORKDIR', 1, 18, 18], ['COPY', 1, 19, 19], ['EXPOSE', 1, 21, 21], ['CMD', 1, 22, 22]],
  },
  e: {
    lineCount: 10,
    instructions: [['FROM', 0, 4, 4], ['RUN', 0, 6, 6], ['RUN', 0, 8, 8], ['CMD', 0, 10, 10]],
  },
  g: {
    lineCount: 64,
    instructions: [['FROM', 0, 4, 4], ['ARG', 0, 6, 6], ['RUN', 0, 9, 13], ['RUN', 0, 16, 19], ['RUN', 0, 22, 25],
      ['RUN', 0, 28, 31], ['COPY', 0, 34, 36], ['RUN', 0, 39, 41], ['RUN', 0, 44, 48], ['RUN', 0, 51, 51],
      ['RUN', 0, 54, 54], ['SHELL', 0, 57, 57], ['RUN', 0, 58, 58], ['RUN', 0, 59, 61], ['WORKDIR', 0, 63, 63],
      ['CMD', 0, 64, 64]],
    shellFrom: 57,
  },
  f: {
    lineCount: 40,
    instructions: [['FROM', 0, 8, 8], ['ARG', 0, 10, 10], ['ARG', 0, 11, 11], ['RUN', 0, 14, 15],
      ['RUN', 0, 18, 19], ['RUN', 0, 22, 22], ['RUN', 0, 25, 25], ['RUN', 0, 29, 33], ['RUN', 0, 36, 38],
      ['ENV', 0, 40, 40]],
  },
};

for (const [name, spec] of Object.entries(FIXTURES)) {
  const file = spec.file ?? name;
  const want = FIXTURES[file];

  test(`dockerfile fixture ${name}: instructions, line numbers and raw text`, async () => {
    const text = await readText(`fixtures/dockerfiles/${file}.Dockerfile`);
    assert.ok(text, `fixtures/dockerfiles/${file}.Dockerfile is missing`);
    const model = parseDockerfile(text);
    assert.equal(model.text, text);
    assert.equal(model.lineCount, want.lineCount, 'lineCount');
    assert.equal(model.escapeChar, null);
    assert.deepEqual(issueCodes(model), want.issues ?? [], 'issues');
    assertGiveUpsReported(model);
    assert.deepEqual(brief(model), want.instructions);

    const src = text.split('\n');
    for (const ins of model.instructions) {
      assert.equal(ins.raw, src.slice(ins.lineStart - 1, ins.lineEnd).join('\n'), `raw of ${ins.index}`);
      assert.ok(ins.raw.startsWith(ins.keyword), `raw of ${ins.index} starts with its keyword`);
      assert.equal(ins.producesLayer, ['RUN', 'COPY', 'ADD', 'WORKDIR'].includes(ins.keyword));
      assert.deepEqual(ins.shell, want.shellFrom && ins.lineStart >= want.shellFrom ? PIPEFAIL : SH, `shell of ${ins.index}`);
      if (ins.heredocs.length > 0) {
        assert.equal(ins.heredocs.at(-1).instructionRange.end, ins.lineEnd);
        assert.ok(ins.heredocs.every((h) => h.instructionRange.start === ins.lineStart));
      }
      assert.ok(!ins.args.includes('\n') && ins.args === ins.args.trim());
      if (ins.keyword === 'RUN' && ins.form === 'shell' && !(want.issues ?? []).includes(`${ins.lineStart}:SHELL_SPLIT_UNCERTAIN`)) {
        assert.ok(ins.commands && ins.commands.length > 0, `RUN ${ins.index} has commands`);
      }
    }
    const final = model.stages[model.stages.length - 1];
    assert.ok(final.isFinal && model.stages.slice(0, -1).every((s) => !s.isFinal));
    for (const s of model.stages) {
      assert.equal(model.instructions[s.instructions[0]].keyword, 'FROM');
      assert.equal(s.lineStart, model.instructions[s.instructions[0]].lineStart);
      assert.equal(s.lineEnd, model.instructions[s.instructions.at(-1)].lineEnd);
      assert.equal(s.from.rawLine, model.instructions[s.instructions[0]].raw);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(model)), model, 'JSON round trip');
  });
}

test('dockerfile fixture a: FROM, the chained RUN and exec-form CMD', async () => {
  const model = parseDockerfile(await readText('fixtures/dockerfiles/a.Dockerfile'));
  assert.deepEqual(model.stages, [{
    index: 0,
    name: null,
    from: { raw: 'debian:13.6', rawLine: 'FROM debian:13.6', image: 'debian', tag: '13.6', digest: null, stageRef: null, platform: null },
    instructions: [0, 1, 2],
    lineStart: 5,
    lineEnd: 12,
    isFinal: true,
  }]);
  const run = model.instructions[1];
  assert.deepEqual(run, {
    index: 1,
    stage: 0,
    keyword: 'RUN',
    raw: 'RUN apt-get update \\\n && apt-get install -y build-essential \\\n && apt-get install -y curl \\\n && apt-get install -y git',
    args: 'apt-get update  && apt-get install -y build-essential  && apt-get install -y curl  && apt-get install -y git',
    flags: {},
    heredocs: [],
    form: 'shell',
    argv: null,
    shell: ['/bin/sh', '-c'],
    commands: [
      { index: 0, text: 'apt-get update', joiner: null, program: 'apt-get' },
      { index: 1, text: 'apt-get install -y build-essential', joiner: '&&', program: 'apt-get' },
      { index: 2, text: 'apt-get install -y curl', joiner: '&&', program: 'apt-get' },
      { index: 3, text: 'apt-get install -y git', joiner: '&&', program: 'apt-get' },
    ],
    lineStart: 7,
    lineEnd: 10,
    producesLayer: true,
  });
  const cmd = model.instructions[2];
  assert.deepEqual([cmd.form, cmd.argv, cmd.args, cmd.commands], ['exec', ['bash'], '["bash"]', null]);
});

test('dockerfile fixture g: heredoc forms, exec form and a custom SHELL', async () => {
  const model = parseDockerfile(await readText('fixtures/dockerfiles/g.Dockerfile'));
  const runs = model.instructions.filter((i) => i.keyword === 'RUN');
  assert.deepEqual(runs.map((r) => [r.lineStart, r.form, r.args, cmds(r)]), [
    [9, 'shell', '<<EOF', [[null, 'set', 'set -e'], ['\n', 'mkdir', 'mkdir -p /opt/g'],
      ['\n', 'echo', 'echo "$GREETING" > /opt/g/greeting.txt']]],
    [16, 'shell', 'cat <<EOF > /opt/g/config.ini', [[null, 'cat', 'cat <<EOF > /opt/g/config.ini']]],
    [22, 'shell', '<<-EOF', [[null, 'echo', 'echo tabbed > /opt/g/tabbed.txt'],
      ['\n', 'echo', 'echo "a\tb" >> /opt/g/tabbed.txt']]],
    // A #!/bin/sh script is still shell and is split; only its history text is lost.
    [28, 'shell', '<<EOF', [[null, 'echo', 'echo shebang > /opt/g/shebang.txt']]],
    [39, 'shell', 'sh -e <<EOF', [[null, 'echo', 'echo stdin > /opt/g/stdin.txt']]],
    [44, 'shell', 'cat <<A > /opt/g/a.txt && cat <<B > /opt/g/b.txt',
      [[null, 'cat', 'cat <<A > /opt/g/a.txt'], ['&&', 'cat', 'cat <<B > /opt/g/b.txt']]],
    [51, 'exec', '["/bin/sh", "-c", "echo exec > /opt/g/exec.txt"]', null],
    [54, 'shell', "/bin/sh -c 'echo nested > /opt/g/nested.txt'", [[null, '/bin/sh', "/bin/sh -c 'echo nested > /opt/g/nested.txt'"]]],
    [58, 'shell', "printf 'a\\nb\\n' | wc -l > /opt/g/lines.txt", [[null, 'printf', "printf 'a\\nb\\n' | wc -l > /opt/g/lines.txt"]]],
    [59, 'shell', '<<EOF', [[null, 'echo', 'echo "under the custom shell" > /opt/g/shell.txt']]],
  ]);
  assert.deepEqual(runs[2].heredocs, [{
    delimiter: 'EOF',
    body: 'echo tabbed > /opt/g/tabbed.txt\necho "a\tb" >> /opt/g/tabbed.txt\n',
    bodyRange: { start: 23, end: 24 },
    instructionRange: { start: 22, end: 25 },
  }]);
  assert.deepEqual(runs[5].heredocs.map((h) => [h.delimiter, h.bodyRange, h.instructionRange]), [
    ['A', { start: 45, end: 45 }, { start: 44, end: 46 }],
    ['B', { start: 47, end: 47 }, { start: 44, end: 48 }],
  ]);
  assert.deepEqual(model.issues, []);
});

test('dockerfile: Instruction.shell follows SHELL within a stage and through FROM <stage>', () => {
  const model = parseDockerfile(lines(
    'ARG X=1',
    'FROM a AS one',
    'RUN echo',
    'SHELL ["/bin/bash", "-c"]',
    'RUN echo',
    'SHELL not-json',
    'RUN echo',
    'FROM one',
    'RUN echo',
    'FROM b',
    'RUN echo',
  ));
  const bash = ['/bin/bash', '-c'];
  assert.deepEqual(model.instructions.map((i) => [i.lineStart, i.shell]), [
    [1, SH], [2, SH], [3, SH], [4, bash], [5, bash], [6, bash], [7, bash], [8, bash], [9, bash], [10, SH], [11, SH],
  ]);
  const [a, b] = [model.instructions[3].shell, model.instructions[4].shell];
  assert.ok(a !== b, 'each instruction has its own array');
  a.push('x');
  assert.deepEqual(model.instructions[4].shell, bash);
});

test('dockerfile fixture d-multistage: named stage and COPY --from', async () => {
  const model = parseDockerfile(await readText('fixtures/dockerfiles/d-multistage.Dockerfile'));
  assert.deepEqual(model.stages.map((s) => [s.index, s.name, s.from.raw, s.from.image, s.from.tag, s.from.stageRef,
    s.instructions, s.lineStart, s.lineEnd, s.isFinal]), [
    [0, 'build', 'python:3.13.15-slim-trixie', 'python', '3.13.15-slim-trixie', null, [0, 1, 2, 3, 4, 5], 4, 11, false],
    [1, null, 'python:3.13.15-slim-trixie', 'python', '3.13.15-slim-trixie', null, [6, 7, 8, 9, 10, 11, 12], 13, 22, true],
  ]);
  const copy = model.instructions[7];
  assert.deepEqual([copy.keyword, copy.flags, copy.args], ['COPY', { from: 'build' }, '/opt/venv /opt/venv']);
  assert.equal(model.instructions[0].args, 'python:3.13.15-slim-trixie AS build');
  assert.equal(model.stages[0].from.rawLine, 'FROM python:3.13.15-slim-trixie AS build');
  assert.deepEqual(model.instructions.filter((i) => i.producesLayer).map((i) => i.keyword),
    ['RUN', 'WORKDIR', 'COPY', 'RUN', 'COPY', 'WORKDIR', 'COPY']);
  assert.equal(model.instructions[2].args, 'PATH="/opt/venv/bin:$PATH"');
  assert.deepEqual(model.instructions[12].argv, ['gunicorn', '--bind', '0.0.0.0:8000', 'app:app']);
});

test('dockerfile fixture f: quoted ${VAR} and pipes split into the right commands', async () => {
  const model = parseDockerfile(await readText('fixtures/dockerfiles/f.Dockerfile'));
  const url = '"https://repo1.maven.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz"';
  assert.deepEqual(cmds(model.instructions[3]), [
    [null, 'wget', `wget -q -O /tmp/apache-maven.tar.gz ${url}`],
    ['&&', 'echo', 'echo "${MAVEN_SHA512}  /tmp/apache-maven.tar.gz" | sha512sum -c -'],
  ]);
  assert.deepEqual(cmds(model.instructions[7]).map(([j, p]) => [j, p]),
    [[null, 'mkdir'], ['&&', 'wget'], ['&&', 'echo'], ['&&', 'tar'], ['&&', 'rm']]);
  assert.deepEqual(cmds(model.instructions[8])[2], ['&&', 'printf', "printf '<settings/>\\n' > /opt/maven/conf/settings.xml"]);
  assert.deepEqual(model.instructions.filter((i) => i.keyword === 'ARG').map((i) => i.stage), [0, 0]);
});

// ---------------------------------------------------------------- continuations and comments

test('dockerfile: continuations skip comment lines and keep leading blanks', () => {
  const model = parseDockerfile(lines(
    'FROM alpine',
    'RUN apk add \\',
    '  # a comment inside the continuation \\',
    '    # another',
    '  curl \\   ',
    '\tjq',
    'RUN echo done',
  ));
  assert.deepEqual(brief(model), [['FROM', 0, 1, 1], ['RUN', 0, 2, 6], ['RUN', 0, 7, 7]]);
  assert.equal(model.instructions[1].args, 'apk add   curl \tjq');
  assert.equal(model.instructions[1].raw.split('\n').length, 5);
  assert.deepEqual(model.issues, []);
});

test('dockerfile: empty continuation lines are skipped with a warning', () => {
  const model = parseDockerfile(lines('FROM alpine', 'RUN echo a \\', '', '   ', ' && echo b', 'USER nobody'));
  assert.deepEqual(brief(model), [['FROM', 0, 1, 1], ['RUN', 0, 2, 5], ['USER', 0, 6, 6]]);
  assert.equal(model.instructions[1].args, 'echo a  && echo b');
  assert.deepEqual(model.issues, [{
    code: 'EMPTY_CONTINUATION_LINE',
    severity: 'warn',
    message: 'An empty line inside a continuation is skipped; newer BuildKit versions reject it.',
    line: 3,
    raw: '',
  }]);
});

test('dockerfile: comments, blank lines, indentation, lowercase keywords, CRLF', () => {
  const text = '# top comment\r\n\r\n   # indented comment\r\n  from alpine:3\r\n\trun echo hi # not a Dockerfile comment\r\nCmd  sh\r\n';
  const model = parseDockerfile(text);
  assert.deepEqual(brief(model), [['FROM', 0, 4, 4], ['RUN', 0, 5, 5], ['CMD', 0, 6, 6]]);
  assert.equal(model.lineCount, 6);
  assert.equal(model.instructions[0].raw, '  from alpine:3');
  assert.equal(model.instructions[1].args, 'echo hi # not a Dockerfile comment');
  assert.deepEqual(cmds(model.instructions[1]), [[null, 'echo', 'echo hi']]);
  assert.deepEqual([model.instructions[2].form, model.instructions[2].args], ['shell', 'sh']);
});

test('dockerfile: line count with and without a final newline, and a file ending mid-continuation', () => {
  assert.equal(parseDockerfile('FROM a').lineCount, 1);
  assert.equal(parseDockerfile('FROM a\n').lineCount, 1);
  assert.equal(parseDockerfile('FROM a\n\n').lineCount, 2);
  const model = parseDockerfile('FROM a\nRUN echo \\\n');
  assert.deepEqual(brief(model), [['FROM', 0, 1, 1], ['RUN', 0, 2, 2]]);
  assert.equal(model.instructions[1].args, 'echo');
  assert.deepEqual(issueCodes(model), ['2:CONTINUATION_AT_EOF']);
  assert.equal(model.issues[0].raw, 'RUN echo \\');
});

test('dockerfile: empty text and text without FROM', () => {
  const empty = parseDockerfile('');
  assert.deepEqual([empty.lineCount, empty.stages, empty.instructions, issueCodes(empty)], [0, [], [], ['1:NO_FROM']]);
  assert.equal(empty.issues[0].raw, null);
  const model = parseDockerfile('# nothing\nRUN echo hi \\\n  there\nFROM a\nEXPOSE 80\n');
  assert.deepEqual(brief(model), [['FROM', 0, 4, 4], ['EXPOSE', 0, 5, 5]]);
  assert.deepEqual(model.issues, [{
    code: 'INSTRUCTION_BEFORE_FROM',
    severity: 'error',
    message: 'RUN appears before the first FROM and is ignored.',
    line: 2,
    raw: 'RUN echo hi \\\n  there',
  }]);
  const none = parseDockerfile('# nothing\nRUN echo hi\n');
  assert.deepEqual(issueCodes(none), ['2:INSTRUCTION_BEFORE_FROM', '2:NO_FROM']);
});

// ---------------------------------------------------------------- escape directive

test('dockerfile: escape directive switches the continuation character', () => {
  const model = parseDockerfile(lines(
    '# escape=`',
    'FROM mcr.microsoft.com/windows/servercore:ltsc2022',
    'COPY testfile.txt c:\\',
    'RUN dir c:\\',
    'RUN echo a `',
    '    && echo b',
  ));
  assert.equal(model.escapeChar, '`');
  assert.deepEqual(brief(model), [['FROM', 0, 2, 2], ['COPY', 0, 3, 3], ['RUN', 0, 4, 4], ['RUN', 0, 5, 6]]);
  assert.equal(model.instructions[1].args, 'testfile.txt c:\\');
  assert.equal(model.instructions[3].args, 'echo a     && echo b');
  assert.equal(model.stages[0].from.image, 'mcr.microsoft.com/windows/servercore');
});

test('dockerfile: directives are read only at the very top', () => {
  const afterBlank = parseDockerfile('\n# escape=`\nFROM a\n');
  assert.equal(afterBlank.escapeChar, null);
  const afterComment = parseDockerfile('# hello\n# escape=`\nFROM a\n');
  assert.equal(afterComment.escapeChar, null);
  const afterUnknown = parseDockerfile('# foo=bar\n# escape=`\nFROM a\n');
  assert.equal(afterUnknown.escapeChar, null);
  const withSyntax = parseDockerfile('# syntax=docker/dockerfile:1\n#ESCAPE = `\nFROM a\n');
  assert.equal(withSyntax.escapeChar, '`');
  assert.deepEqual(brief(withSyntax), [['FROM', 0, 3, 3]]);
  const backslash = parseDockerfile('# escape=\\\nFROM a\nRUN a \\\n b\n');
  assert.equal(backslash.escapeChar, '\\');
  assert.equal(backslash.instructions[1].args, 'a  b');
});

test('dockerfile: duplicate and invalid escape directives', () => {
  const dup = parseDockerfile('# escape=`\n# escape=\\\nFROM a\n');
  assert.equal(dup.escapeChar, '`');
  assert.deepEqual(issueCodes(dup), ['2:DIRECTIVE_DUPLICATE']);
  assert.deepEqual([dup.issues[0].severity, dup.issues[0].raw], ['error', '# escape=\\']);
  const bad = parseDockerfile('# escape=x\nFROM a\nRUN a \\\n b\n');
  assert.equal(bad.escapeChar, null);
  assert.deepEqual(issueCodes(bad), ['1:ESCAPE_INVALID']);
  assert.equal(bad.instructions[1].args, 'a  b');
});

// ---------------------------------------------------------------- forms and flags

test('dockerfile: exec form versus shell form', () => {
  const model = parseDockerfile(lines(
    'FROM a',
    'CMD ["node", "server.js"]',
    'ENTRYPOINT [ "/entry.sh" ]',
    'RUN ["/bin/bash", "-c", "echo hi && echo there"]',
    'RUN [ -f /etc/os-release ] && cat /etc/os-release',
    'CMD ["a", 1]',
    "CMD ['single', 'quotes']",
    'ENTRYPOINT exec nginx -g "daemon off;"',
    'CMD []',
    'COPY ["a b", "/dest/"]',
    'HEALTHCHECK CMD ["curl", "-f", "http://localhost"]',
  ));
  const view = model.instructions.slice(1).map((i) => [i.keyword, i.form, i.argv]);
  assert.deepEqual(view, [
    ['CMD', 'exec', ['node', 'server.js']],
    ['ENTRYPOINT', 'exec', ['/entry.sh']],
    ['RUN', 'exec', ['/bin/bash', '-c', 'echo hi && echo there']],
    ['RUN', 'shell', null],
    ['CMD', 'shell', null],
    ['CMD', 'shell', null],
    ['ENTRYPOINT', 'shell', null],
    ['CMD', 'exec', []],
    ['COPY', null, null],
    ['HEALTHCHECK', null, null],
  ]);
  assert.equal(model.instructions[3].commands, null, 'exec-form RUN has no commands');
  assert.deepEqual(cmds(model.instructions[4]), [
    [null, '[', '[ -f /etc/os-release ]'],
    ['&&', 'cat', 'cat /etc/os-release'],
  ]);
  assert.equal(model.instructions[5].commands, null, 'only RUN is split');
  assert.deepEqual(issueCodes(model), ['6:JSON_NOT_STRING_ARRAY']);
  assert.equal(model.instructions[9].args, '["a b", "/dest/"]');
});

test('dockerfile: flags are removed from args, repeated flags joined', () => {
  const model = parseDockerfile(lines(
    'FROM --platform=$BUILDPLATFORM golang:1.22 AS build',
    'RUN --mount=type=cache,target=/root/.cache/go-build \\',
    '    --mount=type=bind,source=.,target=/src --network=none \\',
    '    go build ./...',
    'COPY --from=build --chown=app:app --link /out /usr/local/bin/',
    'RUN --mount="type=secret,id=npm token" -- npm ci',
    'ADD --checksum=sha256:abc https://example.com/x.tgz /x.tgz',
    'RUN echo --not-a-flag',
    'COPY --link --link=false --link a b',
    'COPY --chmod=644 --link --chmod=755 a b',
  ));
  const [from, run, copy, quoted, add, echo, linkFalse, repeated] = model.instructions;
  assert.deepEqual(linkFalse.flags, { link: 'false' });
  assert.deepEqual(repeated.flags, { chmod: '644\n755', link: true });
  assert.deepEqual(model.issues, [{
    code: 'FLAG_REPEATED_BARE',
    severity: 'warn',
    message: '--link is given both with and without a value; the occurrence without a value is ignored.',
    line: 9,
    raw: 'COPY --link --link=false --link a b',
  }]);
  assert.deepEqual(from.flags, { platform: '$BUILDPLATFORM' });
  assert.equal(from.args, 'golang:1.22 AS build');
  assert.deepEqual(run.flags, {
    mount: 'type=cache,target=/root/.cache/go-build\ntype=bind,source=.,target=/src',
    network: 'none',
  });
  assert.equal(run.args, 'go build ./...');
  assert.deepEqual(cmds(run), [[null, 'go', 'go build ./...']]);
  assert.deepEqual(copy.flags, { from: 'build', chown: 'app:app', link: true });
  assert.ok(copy.flags.link, 'a bare flag is truthy');
  assert.equal(copy.args, '/out /usr/local/bin/');
  assert.deepEqual(quoted.flags, { mount: 'type=secret,id=npm token' });
  assert.equal(quoted.args, 'npm ci');
  assert.deepEqual([add.flags, add.args], [{ checksum: 'sha256:abc' }, 'https://example.com/x.tgz /x.tgz']);
  assert.deepEqual([echo.flags, echo.args], [{}, 'echo --not-a-flag']);
});

// ---------------------------------------------------------------- heredocs

test('dockerfile: RUN heredoc script splits on newlines only', () => {
  const model = parseDockerfile(lines(
    'FROM debian',
    'RUN <<EOF',
    'set -e',
    '# a shell comment',
    'apt-get update && apt-get install -y curl',
    '',
    'echo "a;b" \\',
    '  | tee /x',
    'EOF',
    'CMD ["bash"]',
  ));
  const run = model.instructions[1];
  assert.deepEqual([run.args, run.lineStart, run.lineEnd, run.form], ['<<EOF', 2, 9, 'shell']);
  assert.deepEqual(run.heredocs, [{
    delimiter: 'EOF',
    body: 'set -e\n# a shell comment\napt-get update && apt-get install -y curl\n\necho "a;b" \\\n  | tee /x\n',
    bodyRange: { start: 3, end: 8 },
    instructionRange: { start: 2, end: 9 },
  }]);
  assert.deepEqual(cmds(run), [
    [null, 'set', 'set -e'],
    ['\n', 'apt-get', 'apt-get update && apt-get install -y curl'],
    ['\n', 'echo', 'echo "a;b" \\\n  | tee /x'],
  ]);
  assert.equal(run.raw.split('\n').length, 8);
  assert.deepEqual(brief(model)[2], ['CMD', 0, 10, 10]);
  assert.deepEqual(model.issues, []);
});

test('dockerfile: COPY heredocs, several on one line, quoted and <<- delimiters', () => {
  const model = parseDockerfile(lines(
    'FROM alpine',
    'COPY <<EOF /etc/motd',
    'hello',
    'EOF',
    'COPY <<"A" <<-B /dir/',
    'x $NOT_EXPANDED',
    'A',
    '\tindented',
    '\t\tB',
    'RUN cat << EOF',
    'COPY --chmod=755 <<\'END\' /run.sh',
    '#!/bin/sh',
    'END',
  ));
  assert.deepEqual(brief(model), [['FROM', 0, 1, 1], ['COPY', 0, 2, 4], ['COPY', 0, 5, 9], ['RUN', 0, 10, 10], ['COPY', 0, 11, 13]]);
  const [, motd, two, spaced, script] = model.instructions;
  assert.deepEqual(motd.heredocs, [{
    delimiter: 'EOF', body: 'hello\n', bodyRange: { start: 3, end: 3 }, instructionRange: { start: 2, end: 4 },
  }]);
  assert.equal(motd.args, '<<EOF /etc/motd');
  assert.deepEqual(two.heredocs, [
    { delimiter: 'A', body: 'x $NOT_EXPANDED\n', bodyRange: { start: 6, end: 6 }, instructionRange: { start: 5, end: 7 } },
    { delimiter: 'B', body: 'indented\n', bodyRange: { start: 8, end: 8 }, instructionRange: { start: 5, end: 9 } },
  ]);
  assert.deepEqual(spaced.heredocs, [], '"<< EOF" is not a heredoc');
  assert.deepEqual([script.flags, script.args, script.heredocs[0].delimiter], [{ chmod: '755' }, "<<'END' /run.sh", 'END']);
  assert.equal(script.producesLayer, true);
});

test('dockerfile: RUN heredoc as stdin of a program, and as a shell script', () => {
  const model = parseDockerfile(lines(
    'FROM python',
    'RUN python3 <<EOF > /out.txt',
    'print("a && b")',
    'EOF',
    'RUN bash -ex <<SCRIPT',
    'echo one',
    'echo two',
    'SCRIPT',
    'RUN <<EOF',
    '#!/usr/bin/env python3',
    'print(1)',
    'EOF',
    'RUN <<EOF',
    '#!/bin/bash',
    'echo ok',
    'EOF',
    'RUN cat <<A <<B > /both && echo done',
    'a',
    'A',
    'b',
    'B',
  ));
  const [, py, bash, shebang, bashShebang, two] = model.instructions;
  assert.deepEqual(cmds(py), [[null, 'python3', 'python3 <<EOF > /out.txt']]);
  assert.deepEqual(cmds(bash), [[null, 'echo', 'echo one'], ['\n', 'echo', 'echo two']]);
  assert.equal(shebang.commands, null);
  assert.equal(shebang.heredocs[0].body, '#!/usr/bin/env python3\nprint(1)\n');
  assert.deepEqual(cmds(bashShebang), [[null, 'echo', 'echo ok']]);
  assert.deepEqual(two.heredocs.map((h) => [h.delimiter, h.body, h.bodyRange, h.instructionRange]), [
    ['A', 'a\n', { start: 18, end: 18 }, { start: 17, end: 19 }],
    ['B', 'b\n', { start: 20, end: 20 }, { start: 17, end: 21 }],
  ]);
  assert.deepEqual(cmds(two), [[null, 'cat', 'cat <<A <<B > /both'], ['&&', 'echo', 'echo done']]);
  assert.deepEqual(issueCodes(model), ['9:SHELL_SPLIT_UNCERTAIN']);
});

test('dockerfile: unterminated heredoc runs to the end of the file', () => {
  const model = parseDockerfile('FROM a\nRUN <<EOF\necho hi\nEOF \n');
  const run = model.instructions[1];
  assert.deepEqual([run.lineStart, run.lineEnd], [2, 4]);
  assert.deepEqual(run.heredocs, [{
    delimiter: 'EOF', body: 'echo hi\nEOF \n', bodyRange: { start: 3, end: 4 }, instructionRange: { start: 2, end: 4 },
  }]);
  assert.deepEqual(issueCodes(model), ['2:HEREDOC_UNTERMINATED']);
  assert.equal(model.issues[0].raw, 'RUN <<EOF\necho hi\nEOF ');
});

test('dockerfile: an empty or unreadable heredoc delimiter is HEREDOC_INVALID', () => {
  assert.deepEqual(issueCodes(parseDockerfile('FROM a\nRUN cat <<""\n')), ['2:HEREDOC_INVALID']);
});

test('dockerfile: heredocs only for RUN, COPY and ADD (and ONBUILD of those)', () => {
  const model = parseDockerfile(lines(
    'FROM a',
    'ENV X=<<EOF',
    'ONBUILD RUN <<EOF',
    'echo later',
    'EOF',
    'USER nobody',
  ));
  assert.deepEqual(brief(model), [['FROM', 0, 1, 1], ['ENV', 0, 2, 2], ['ONBUILD', 0, 3, 5], ['USER', 0, 6, 6]]);
  const onbuild = model.instructions[2];
  assert.deepEqual([onbuild.args, onbuild.flags, onbuild.form, onbuild.commands, onbuild.producesLayer],
    ['RUN <<EOF', {}, null, null, false]);
  assert.deepEqual(onbuild.heredocs, [{
    delimiter: 'EOF', body: 'echo later\n', bodyRange: { start: 4, end: 4 }, instructionRange: { start: 3, end: 5 },
  }]);
});

// ---------------------------------------------------------------- stages

test('dockerfile: ARG before FROM, stage references and image references', () => {
  const model = parseDockerfile(lines(
    'ARG BASE=golang',
    'ARG TAG',
    'ARG REG="registry.local:5000"',
    'FROM --platform=linux/arm64 ${BASE}:${TAG:-1.22}@sha256:0123 AS Build',
    'RUN go build',
    'FROM build AS test',
    'FROM $REG/team/app:v2',
    'ARG TAG',
    'FROM scratch',
    'COPY --from=BUILD /out /',
    'FROM ${BASE}:$TAG',
    'FROM localhost:5000/x',
  ));
  assert.deepEqual(brief(model).slice(0, 3), [['ARG', null, 1, 1], ['ARG', null, 2, 2], ['ARG', null, 3, 3]]);
  assert.deepEqual(model.stages.map((s) => s.from.rawLine), [
    'FROM --platform=linux/arm64 ${BASE}:${TAG:-1.22}@sha256:0123 AS Build', 'FROM build AS test',
    'FROM $REG/team/app:v2', 'FROM scratch', 'FROM ${BASE}:$TAG', 'FROM localhost:5000/x',
  ]);
  for (const s of model.stages) delete s.from.rawLine;
  assert.deepEqual(model.stages.map((s) => [s.name, s.from, s.instructions]), [
    ['Build', { raw: '${BASE}:${TAG:-1.22}@sha256:0123', image: 'golang', tag: '1.22', digest: 'sha256:0123', stageRef: null, platform: 'linux/arm64' }, [3, 4]],
    ['test', { raw: 'build', image: null, tag: null, digest: null, stageRef: 0, platform: null }, [5]],
    [null, { raw: '$REG/team/app:v2', image: 'registry.local:5000/team/app', tag: 'v2', digest: null, stageRef: null, platform: null }, [6, 7]],
    [null, { raw: 'scratch', image: 'scratch', tag: null, digest: null, stageRef: null, platform: null }, [8, 9]],
    [null, { raw: '${BASE}:$TAG', image: '${BASE}', tag: '$TAG', digest: null, stageRef: null, platform: null }, [10]],
    [null, { raw: 'localhost:5000/x', image: 'localhost:5000/x', tag: null, digest: null, stageRef: null, platform: null }, [11]],
  ]);
  assert.deepEqual(model.stages.map((s) => s.isFinal), [false, false, false, false, false, true]);
  assert.equal(model.instructions[7].stage, 2, 'ARG after FROM belongs to the stage');
  assert.deepEqual(model.instructions[9].flags, { from: 'BUILD' });
  assert.deepEqual(issueCodes(model), ['11:FROM_ARG_UNRESOLVED']);
  assert.match(model.issues[0].message, /TAG/);
  assert.equal(model.issues[0].raw, 'FROM ${BASE}:$TAG');
});

test('dockerfile: invalid FROM lines and stage names', () => {
  const model = parseDockerfile(lines(
    'FROM a AS one',
    'FROM b AS One',
    'FROM c AS 9bad',
    'FROM d e f g',
    'FROM',
    'FROM a b c',
  ));
  assert.equal(model.stages.length, 6);
  assert.deepEqual(issueCodes(model), ['2:STAGE_NAME_DUPLICATE', '3:STAGE_NAME_INVALID', '4:FROM_INVALID',
    '5:MISSING_ARGUMENTS', '5:FROM_INVALID', '6:FROM_INVALID']);
  assert.deepEqual(model.stages[3].from.image, 'd');
  assert.deepEqual(model.stages[4].from, { raw: '', rawLine: 'FROM', image: '', tag: null, digest: null, stageRef: null, platform: null });
  assert.deepEqual(model.issues.map((i) => i.raw), ['FROM b AS One', 'FROM c AS 9bad', 'FROM d e f g', 'FROM', 'FROM', 'FROM a b c']);
});

test('dockerfile: a FROM can only reference an earlier stage', () => {
  const model = parseDockerfile('FROM later AS first\nFROM alpine AS later\nFROM first\n');
  assert.deepEqual(model.stages.map((s) => [s.from.image, s.from.stageRef]), [['later', null], ['alpine', null], [null, 0]]);
});

// ---------------------------------------------------------------- other instructions

test('dockerfile: every keyword, unknown instructions and missing arguments', () => {
  const model = parseDockerfile(lines(
    'FROM a',
    'MAINTAINER someone',
    'LABEL a=b "c d"=e',
    'ENV A=1 B="two words"',
    'ENV LEGACY value with spaces',
    'EXPOSE 80/tcp 443',
    'VOLUME ["/data"]',
    'WORKDIR /app',
    'USER 1000:1000',
    'STOPSIGNAL SIGTERM',
    'HEALTHCHECK --interval=5s CMD curl -f http://localhost/ || exit 1',
    'HEALTHCHECK NONE',
    'SHELL ["/bin/bash", "-o", "pipefail", "-c"]',
    'ONBUILD ADD . /app/src',
    'FROBNICATE now',
    'WORKDIR',
    'CMD',
    'ONBUILD FROM x',
    'SHELL /bin/bash -c',
  ));
  assert.deepEqual(model.instructions.map((i) => i.keyword), ['FROM', 'MAINTAINER', 'LABEL', 'ENV', 'ENV', 'EXPOSE',
    'VOLUME', 'WORKDIR', 'USER', 'STOPSIGNAL', 'HEALTHCHECK', 'HEALTHCHECK', 'SHELL', 'ONBUILD', 'WORKDIR', 'CMD',
    'ONBUILD', 'SHELL']);
  assert.deepEqual(model.instructions.filter((i) => i.producesLayer).map((i) => i.index), [7, 14]);
  const hc = model.instructions[10];
  assert.deepEqual([hc.flags, hc.args, hc.form], [{ interval: '5s' }, 'CMD curl -f http://localhost/ || exit 1', null]);
  assert.equal(model.instructions[13].args, 'ADD . /app/src');
  assert.equal(model.instructions[4].args, 'LEGACY value with spaces');
  assert.deepEqual(model.instructions[15].args, '');
  assert.deepEqual(issueCodes(model), ['15:UNKNOWN_INSTRUCTION', '16:MISSING_ARGUMENTS', '18:ONBUILD_INVALID', '19:SHELL_NOT_JSON']);
  assert.ok(model.issues.every((i) => i.severity === 'error'));
  assert.deepEqual(model.issues.map((i) => i.raw), ['FROBNICATE now', 'WORKDIR', 'ONBUILD FROM x', 'SHELL /bin/bash -c']);
  model.instructions.forEach((ins, i) => assert.equal(ins.index, i));
});

test('dockerfile: SHELL decides whether RUN can be split, and is inherited by FROM <stage>', () => {
  const model = parseDockerfile(lines(
    'FROM mcr.microsoft.com/powershell AS ps',
    'SHELL ["pwsh", "-Command"]',
    'RUN Get-ChildItem; Write-Host done',
    'SHELL ["/bin/bash", "-o", "pipefail", "-c"]',
    'RUN curl -s x | tar -x && echo ok',
    'SHELL ["cmd", "/S", "/C"]',
    'FROM ps',
    'RUN dir && echo ok',
    'FROM alpine',
    'RUN echo a; echo b',
  ));
  const runs = model.instructions.filter((i) => i.keyword === 'RUN');
  assert.equal(runs[0].commands, null);
  assert.deepEqual(cmds(runs[1]), [[null, 'curl', 'curl -s x | tar -x'], ['&&', 'echo', 'echo ok']]);
  assert.equal(runs[2].commands, null);
  assert.deepEqual(cmds(runs[3]), [[null, 'echo', 'echo a'], [';', 'echo', 'echo b']]);
  assert.deepEqual(issueCodes(model), ['3:SHELL_SPLIT_UNCERTAIN', '8:SHELL_SPLIT_UNCERTAIN']);
  assert.ok(runs.every((r) => r.form === 'shell' && r.args !== ''));
});

// ---------------------------------------------------------------- shell splitting

const splitOf = (args) => {
  const model = parseDockerfile(`FROM a\nRUN ${args}\n`);
  return { run: model.instructions[1], issues: issueCodes(model) };
};

test('dockerfile split: operators, quotes, substitutions and pipelines', () => {
  const cases = [
    ['a && b || c ; d', [[null, 'a', 'a'], ['&&', 'b', 'b'], ['||', 'c', 'c'], [';', 'd', 'd']]],
    [`echo "x && y; z" && echo 'p || q;' ; echo \\; done`,
      [[null, 'echo', 'echo "x && y; z"'], ['&&', 'echo', "echo 'p || q;'"], [';', 'echo', 'echo \\; done']]],
    ['v=$(cat /etc/version) && echo "$(uname -m)" && echo `date +%s`',
      [[null, null, 'v=$(cat /etc/version)'], ['&&', 'echo', 'echo "$(uname -m)"'], ['&&', 'echo', 'echo `date +%s`']]],
    ['echo "${X:-a;b}" && echo $((1 + (2 * 3))) && echo "$(echo "in;ner")" \'a|b\'',
      [[null, 'echo', 'echo "${X:-a;b}"'], ['&&', 'echo', 'echo $((1 + (2 * 3)))'],
        ['&&', 'echo', 'echo "$(echo "in;ner")" \'a|b\'']]],
    ['echo $(( A | B )) $((C||D)) && echo "$(( E && F ))"',
      [[null, 'echo', 'echo $(( A | B )) $((C||D))'], ['&&', 'echo', 'echo "$(( E && F ))"']]],
    ['echo "$(printf \'%s\' "`id -u`")" "`echo "x"`" && true',
      [[null, 'echo', 'echo "$(printf \'%s\' "`id -u`")" "`echo "x"`"'], ['&&', 'true', 'true']]],
    ['echo "$(echo case)" && echo `echo case in`', [[null, 'echo', 'echo "$(echo case)"'], ['&&', 'echo', 'echo `echo case in`']]],
    ['curl -fsSL x | sh -s -- -y |& tee log && ls', [[null, 'curl', 'curl -fsSL x | sh -s -- -y |& tee log'], ['&&', 'ls', 'ls']]],
    ['make >/dev/null 2>&1 && make install &>/log', [[null, 'make', 'make >/dev/null 2>&1'], ['&&', 'make', 'make install &>/log']]],
    ['DEBIAN_FRONTEND=noninteractive apt-get install -y x && A=1 B=2 env', [[null, null, 'DEBIAN_FRONTEND=noninteractive apt-get install -y x'], ['&&', null, 'A=1 B=2 env']]],
    ['[[ -f a && -f b ]] && echo both', [[null, null, '[[ -f a && -f b ]]'], ['&&', 'echo', 'echo both']]],
    ['! grep -q x f || echo missing', [[null, null, '! grep -q x f'], ['||', 'echo', 'echo missing']]],
    ['"/opt/my app/bin/run" --x ; \'/bin/true\'', [[null, '/opt/my app/bin/run', '"/opt/my app/bin/run" --x'], [';', '/bin/true', "'/bin/true'"]]],
    ['set -ex; echo a;', [[null, 'set', 'set -ex'], [';', 'echo', 'echo a']]],
    ['echo ok # trailing && comment', [[null, 'echo', 'echo ok']]],
    ['echo a#b && echo c', [[null, 'echo', 'echo a#b'], ['&&', 'echo', 'echo c']]],
    ['echo {a,b} && echo x{', [[null, 'echo', 'echo {a,b}'], ['&&', 'echo', 'echo x{']]],
    ['echo done && echo fi', [[null, 'echo', 'echo done'], ['&&', 'echo', 'echo fi']]],
    ['iffy && fortune', [[null, 'iffy', 'iffy'], ['&&', 'fortune', 'fortune']]],
  ];
  for (const [args, want] of cases) {
    const { run, issues } = splitOf(args);
    assert.deepEqual(cmds(run), want, args);
    assert.deepEqual(issues, [], args);
    run.commands.forEach((c, i) => assert.equal(c.index, i));
  }
});

test('dockerfile split: an operator with no command on one side is an EMPTY_COMMAND error, and the next command follows the last operator', async () => {
  const cases = [
    ['apt-get update && ; apt-get install -y curl', [[null, 'apt-get', 'apt-get update'], [';', 'apt-get', 'apt-get install -y curl']]],
    ['set -ex; ; echo a;', [[null, 'set', 'set -ex'], [';', 'echo', 'echo a']]],
    ['; echo a', [[null, 'echo', 'echo a']]],
    ['echo a || && echo b', [[null, 'echo', 'echo a'], ['&&', 'echo', 'echo b']]],
    ['echo a &&', [[null, 'echo', 'echo a']]],
    ['echo a || # nothing after it', [[null, 'echo', 'echo a']]],
  ];
  for (const [args, want] of cases) {
    const { run, issues } = splitOf(args);
    assert.deepEqual(cmds(run), want, args);
    assert.deepEqual(issues, ['2:EMPTY_COMMAND'], args);
  }
  const model = parseDockerfile('FROM a\nRUN echo a && \\\n ; echo b\n');
  assert.deepEqual(model.issues.map((i) => [i.code, i.severity, i.line, i.raw]), [['EMPTY_COMMAND', 'error', 2, 'RUN echo a && \\\n ; echo b']]);
  // Valid shell is not: a ; at the end, a comment, blank lines of a heredoc script.
  for (const args of ['echo a;', 'echo a; # done', 'echo a && echo b ;', '# only a comment']) assert.deepEqual(splitOf(args).issues, [], args);
  assert.deepEqual(issueCodes(parseDockerfile('FROM a\nRUN <<EOF\necho a\n\n\necho b\nEOF\n')), []);
  // Where a POSIX shell is at hand, it agrees on each.
  if (!isNode || process.platform === 'win32') return;
  const { spawnSync } = await import('node:child_process');
  const sh = (script) => spawnSync('/bin/sh', ['-n', '-c', script], { stdio: 'ignore' }).status;
  if (sh('true') !== 0) return;
  for (const [args] of cases) assert.notEqual(sh(args), 0, `sh -n refuses ${args}`);
  for (const args of ['echo a;', 'echo a; # done', 'echo a && echo b ;']) assert.equal(sh(args), 0, `sh -n takes ${args}`);
});

test('dockerfile split: continuation lines join before splitting', () => {
  const model = parseDockerfile('FROM a\nRUN set -eux; \\\n\tapk add x \\\n\t\ty; \\\n\trm -rf /var/cache/apk/*\n');
  assert.deepEqual(cmds(model.instructions[1]), [
    [null, 'set', 'set -eux'],
    [';', 'apk', 'apk add x \t\ty'],
    [';', 'rm', 'rm -rf /var/cache/apk/*'],
  ]);
});

test('dockerfile split: constructs it does not model give commands:null and an issue', () => {
  const cases = [
    'if [ -f x ]; then rm x; fi',
    'case "$ARCH" in amd64) A=x ;; esac',
    'for p in a b; do echo $p; done',
    'while read l; do echo $l; done < f',
    'until curl x; do sleep 1; done',
    'function f { echo; }; f',
    'f() { echo; }; f',
    '(cd /tmp && make)',
    'cd /x && (make || true)',
    '{ echo a; echo b; } > f',
    'find . | while read f; do rm "$f"; done',
    'echo a && select x in a b; do break; done',
    'sleep 10 & wait',
    'diff <(sort a) <(sort b)',
    'echo "unterminated',
    'echo $(oops',
    'echo x ) y',
    'VERSION=$(curl -s x | jq -r .tag) && echo $VERSION',
    'v=$(a && b) && echo $v',
    'echo "$(d || e)"',
    'echo "$(cd /x; pwd)"',
    'echo `f && g`',
    'echo "`ls | wc -l`"',
    'x=$(echo $(a; b))',
    'echo $(case "$A" in x) echo 1 ;; esac)',
    'echo "$(case $A in x) echo 1 esac)"',
    'echo `case x in`',
  ];
  for (const args of cases) {
    const { run, issues } = splitOf(args);
    assertGiveUpsReported(parseDockerfile(`FROM a\nRUN ${args}\n`));
    assert.equal(run.commands, null, args);
    assert.deepEqual(issues, ['2:SHELL_SPLIT_UNCERTAIN'], args);
    assert.deepEqual([run.keyword, run.args, run.form, run.lineStart, run.lineEnd, run.producesLayer],
      ['RUN', args, 'shell', 2, 2, true], `${args}: other fields populated`);
  }
  const { run, issues } = splitOf('echo "$(echo if then fi)" && echo "if" && echo $(echo casey) cases');
  assert.deepEqual(cmds(run), [
    [null, 'echo', 'echo "$(echo if then fi)"'],
    ['&&', 'echo', 'echo "if"'],
    ['&&', 'echo', 'echo $(echo casey) cases'],
  ]);
  assert.deepEqual(issues, []);
});

test('dockerfile split: the SHELL_SPLIT_UNCERTAIN issue is a warning on the RUN line', () => {
  const model = parseDockerfile('FROM a\n\nRUN for i in 1 2; do \\\n  echo $i; \\\n done\n');
  assert.deepEqual(model.issues.map((i) => [i.code, i.severity, i.line, i.raw]),
    [['SHELL_SPLIT_UNCERTAIN', 'warn', 3, 'RUN for i in 1 2; do \\\n  echo $i; \\\n done']]);
  assert.match(model.issues[0].message, /"for".*one unit/);
  assert.deepEqual(brief(model)[1], ['RUN', 0, 3, 5]);
});

test('dockerfile: a split give-up names its construct in a field of its own', () => {
  const model = parseDockerfile('FROM a\nRUN if true; then echo hi; fi\nRUN (cd /x && make)\nRUN echo fine\n');
  const issues = model.issues.filter((i) => i.code === 'SHELL_SPLIT_UNCERTAIN');
  assert.deepEqual(issues.map((i) => [i.line, i.construct]), [[2, 'the shell construct "if"'], [3, 'a subshell ( )']]);
  for (const i of issues) assert.ok(i.message.includes(i.construct), 'the message quotes the same phrase');
  assert.ok(model.issues.every((i) => i.code === 'SHELL_SPLIT_UNCERTAIN' || i.construct === undefined));
});

// ---------------------------------------------------------------- quadratic-time inputs

const MIB = 1 << 20;
/**
 * Parses the text `build(bytes)` makes at a quarter of a MiB and at 1 MiB, and returns the larger model. A fixed
 * wall-clock bound flakes under load, so this compares the two: linear is ~4x, the old quadratic ~16x. CPU time
 * keeps other processes out of the measurement; the minimum of five repetitions cuts noise.
 */
function parseLinear(build, what) {
  const cpuMs = (text) => {
    const c0 = process.cpuUsage();
    const model = parseDockerfile(text);
    const c = process.cpuUsage(c0);
    return { model, ms: (c.user + c.system) / 1000 };
  };
  const small = build(MIB / 4);
  const large = build(MIB);
  let tSmall = Infinity;
  let tLarge = Infinity;
  let model;
  for (let rep = 0; rep < 5; rep++) {
    tSmall = Math.min(tSmall, cpuMs(small).ms);
    const r = cpuMs(large);
    tLarge = Math.min(tLarge, r.ms);
    model = r.model;
  }
  const ratio = tLarge / Math.max(tSmall, 25); // below 25 ms the small run is timer and JIT noise
  assert.ok(ratio < 8, `${what}: 4x the input took ${ratio.toFixed(1)}x as long (${tSmall.toFixed(0)} -> ${tLarge.toFixed(0)} ms)`);
  assert.ok(tLarge < 20000, `${what} took ${tLarge.toFixed(0)} ms`); // hang guard
  return model;
}

test('dockerfile: a 1 MiB FROM line of unclosed ${A:- parses in linear time', () => {
  for (const unit of ['${A:-', '${', '${A:-x', '${A:-${B:-']) {
    parseLinear((n) => `FROM ${unit.repeat(Math.ceil(n / unit.length))}\n`, `FROM of ${JSON.stringify(unit)}`);
  }
  // A closing brace at the very end, and one in the middle, still resolve like before.
  parseLinear((n) => `FROM ${'${A:-'.repeat(n / 5)}}\n`, 'FROM of ${A:- closed once');
  parseLinear((n) => `FROM ${'${A:-}'.repeat(n / 6)}\n`, 'FROM of ${A:-}');
});

test('dockerfile: ARG defaults expand in a FROM line as before', () => {
  const from = (text) => parseDockerfile(text).stages[0].from;
  const a = from('ARG BASE=debian\nARG TAG=12\nFROM ${BASE:-alpine}:${TAG}\n');
  assert.deepEqual([a.raw, a.image, a.tag], ['${BASE:-alpine}:${TAG}', 'debian', '12']);
  const b = from('ARG TAG=1\nFROM ${BASE:-alpine}:${TAG}\n');
  assert.deepEqual([b.image, b.tag], ['alpine', '1']);
  const c = from('ARG A=\nFROM ${A:-${A:-d}}:$A${A-z}\n');
  assert.deepEqual([c.image, c.tag], ['${A:-d}', '']);
  const d = from('ARG A=x\nFROM ${B:-${A}}:${A:+yes}\n');
  assert.deepEqual([d.image, d.tag], ['${A}', 'yes']);
  // an unclosed ${ stays literal, a bare $name after the last brace still expands
  const e = from('ARG V=3\nFROM img:${V:-1}$V${X:-\n');
  assert.deepEqual([e.image, e.tag], ['img:33${X', '-']);
});

test('dockerfile: a 1 MiB parser directive line of trailing blanks parses in linear time', () => {
  parseLinear((n) => `# a=b${' '.repeat(n)}x\nFROM a\n`, 'directive then blanks then x');
  parseLinear((n) => `# a=b${' '.repeat(n)}\nFROM a\n`, 'directive then blanks');
  parseLinear((n) => `# escape=\`${'\t'.repeat(n)}x\nFROM a\n`, 'escape then tabs then x');
  parseLinear((n) => `# syntax=${' \t'.repeat(n / 2)}x\nFROM a\n`, 'syntax then blanks then x');
});

test('dockerfile: parser directives ignore trailing blanks and keep the value', () => {
  const syntax = parseDockerfile('# syntax=docker/dockerfile:1   \nFROM a\n');
  assert.deepEqual(issueCodes(syntax), []);
  const tick = parseDockerfile('# escape=`  \t\nFROM a\nRUN a `\n b\n');
  assert.equal(tick.escapeChar, '`');
  assert.deepEqual(issueCodes(tick), []);
  assert.equal(parseDockerfile('# escape=`\nFROM a\n').escapeChar, '`');
  const bad = parseDockerfile('# escape=x  \nFROM a\n');
  assert.match(bad.issues[0].message, /not "x"; using \\/);
  const dup = parseDockerfile('# escape=`\n# escape=\\ \nFROM a\n');
  assert.deepEqual(issueCodes(dup), ['2:DIRECTIVE_DUPLICATE']);
});
