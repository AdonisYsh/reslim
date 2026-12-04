// engine/dockerfile-edit.js: edit operations, their verification and joint application.

import { test, assert } from './runner.js';
import { parseDockerfile, SplitCache } from '../engine/dockerfile.js';
import { RUN_WORDS_MAX, applyAll, applyEdits, editableRun, endsEarly, rewriteOf } from '../engine/dockerfile-edit.js';

const D = (text) => parseDockerfile(text);
const ins = (model, keyword, n = 0) => model.instructions.filter((i) => i.keyword === keyword)[n].index;

test('dockerfile-edit: append adds one command and keeps the rest verbatim', () => {
  const m = D('FROM debian\nRUN apt-get update \\\n && apt-get install -y curl\nCMD ["bash"]\n');
  const r = rewriteOf(m, [{ op: 'append', ins: ins(m, 'RUN'), command: 'rm -rf /var/lib/apt/lists/*' }]);
  assert.equal(r.text, 'FROM debian\nRUN apt-get update \\\n && apt-get install -y curl \\\n && rm -rf /var/lib/apt/lists/*\nCMD ["bash"]\n');
  assert.deepEqual(r.rewrites, [{
    file: 'Dockerfile', lineStart: 2, lineEnd: 3,
    replacement: 'RUN apt-get update \\\n && apt-get install -y curl \\\n && rm -rf /var/lib/apt/lists/*',
  }]);
  assert.equal(D(r.text).instructions[1].commands.length, 3);
});

test('dockerfile-edit: an append that would land in a trailing comment is refused', () => {
  const m = D('FROM debian\nRUN apt-get install -y curl # needed for health checks\n');
  const r = rewriteOf(m, [{ op: 'append', ins: 1, command: 'rm -rf /var/lib/apt/lists/*' }]);
  assert.match(r.error, /expected commands/);
});

test('dockerfile-edit: a RUN whose last line is a comment gets the command on a line after it (audit 14 F3)', () => {
  // Only at the end of the file: before another line, the continuation carries the RUN on to it, as in Docker.
  const m = D('FROM debian\nRUN apt-get update \\\n && apt-get install -y curl \\\n    # the end\n');
  const r = rewriteOf(m, [{ op: 'append', ins: 1, command: 'rm -rf /var/lib/apt/lists/*' }]);
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.rewrites[0].replacement, 'RUN apt-get update \\\n && apt-get install -y curl \\\n    # the end\n && rm -rf /var/lib/apt/lists/*');
  assert.deepEqual(D(r.text).instructions[1].commands.map((c) => c.text), ['apt-get update', 'apt-get install -y curl', 'rm -rf /var/lib/apt/lists/*']);
});

test('dockerfile-edit: RUNs that cannot be edited mechanically are refused', () => {
  for (const text of [
    'FROM a\nRUN ["sh", "-c", "echo hi"]\n',
    'FROM a\nRUN <<EOF\necho hi\nEOF\n',
    'FROM a\nRUN if true; then echo hi; fi\n',
    '# escape=`\nFROM a\nRUN echo hi\n',
  ]) {
    const m = D(text);
    const run = m.instructions.find((i) => i.keyword === 'RUN');
    assert.equal(editableRun(m, run), false, text);
    assert.ok(rewriteOf(m, [{ op: 'append', ins: run.index, command: 'true' }]).error, text);
  }
  // A lone trailing `;` is dropped (`cmd;` runs as `cmd`); `&`, `|`, `\\;` (a backslash, then `;`) and `;;` mean something and are refused.
  assert.equal(rewriteOf(D('FROM a\nRUN echo hi;\n'), [{ op: 'append', ins: 1, command: 'true' }]).rewrites[0].replacement, 'RUN echo hi \\\n && true');
  // `\;` is find's argument, not an operator: a command is appended after it as after any other (audit 8).
  assert.equal(rewriteOf(D('FROM a\nRUN find / -name x -exec rm {} \\;\n'), [{ op: 'append', ins: 1, command: 'true' }]).rewrites[0].replacement,
    'RUN find / -name x -exec rm {} \\; \\\n && true');
  for (const text of ['FROM a\nRUN sleep 1 &\n', 'FROM a\nRUN echo a\\\\;\n', 'FROM a\nRUN echo hi;;\n', 'FROM a\nRUN echo a |\n']) {
    assert.match(rewriteOf(D(text), [{ op: 'append', ins: 1, command: 'true' }]).error ?? '', /operator|cannot be edited/, text);
  }
});

test('dockerfile-edit: a RUN with an empty command (EMPTY_COMMAND) is never edited, the other RUNs still are', () => {
  for (const text of ['FROM a\nRUN apt-get update && ; apt-get install -y curl\nRUN echo ok\n', 'FROM a\nRUN echo hi &&\nRUN echo ok\n',
    'FROM a\nRUN ; echo hi\nRUN echo ok\n', 'FROM a\nRUN echo a ; ; echo b\nRUN echo ok\n']) {
    const m = D(text);
    assert.ok(m.issues.some((x) => x.code === 'EMPTY_COMMAND' && x.line === 2), text);
    const [broken, fine] = m.instructions.filter((i) => i.keyword === 'RUN');
    assert.equal(editableRun(m, broken), false, text);
    assert.equal(editableRun(m, fine), true, text);
    for (const ops of [[{ op: 'append', ins: broken.index, command: 'true' }], [{ op: 'mount', ins: broken.index, value: 'type=cache,target=/root/.npm' }],
      [{ op: 'sub', ins: broken.index, pattern: /echo/g, with: 'echo' }], [{ op: 'merge', from: broken.index, to: fine.index }]]) {
      assert.match(rewriteOf(m, ops).error ?? '', /cannot be edited mechanically/, `${text} ${ops[0].op}`);
    }
    assert.equal(rewriteOf(m, [{ op: 'append', ins: fine.index, command: 'true' }]).rewrites[0].replacement, 'RUN echo ok \\\n && true', text);
  }
});

test('dockerfile-edit: sub must change something and may be checked against the re-parsed RUN', () => {
  const m = D('FROM python\nRUN pip install -r requirements.txt\n');
  const sub = { op: 'sub', ins: 1, pattern: /(pip install)/g, with: '$1 --no-cache-dir' };
  assert.equal(rewriteOf(m, [sub]).rewrites[0].replacement, 'RUN pip install --no-cache-dir -r requirements.txt');
  assert.match(rewriteOf(m, [{ ...sub, pattern: /(npm ci)/g }]).error, /nothing to change/);
  assert.match(rewriteOf(m, [{ ...sub, check: () => false }]).error, /intended effect/);
});

test('dockerfile-edit: mount keeps existing flags and puts the command on its own line', () => {
  const m = D('FROM node\nRUN --network=host npm ci\n');
  const r = rewriteOf(m, [{ op: 'mount', ins: 1, value: 'type=cache,target=/root/.npm' }]);
  assert.equal(r.rewrites[0].replacement, 'RUN --network=host \\\n    --mount=type=cache,target=/root/.npm \\\n    npm ci');
  const again = D(r.text).instructions[1];
  assert.equal(again.flags.mount, 'type=cache,target=/root/.npm');
  assert.equal(again.flags.network, 'host');
  assert.equal(again.commands.length, 1);
});

test('dockerfile-edit: merge joins RUNs with &&, keeps comments, and counts the commands', () => {
  const m = D('FROM a\nRUN wget -O /tmp/x.tgz http://x\n# unpack\nRUN tar -xzf /tmp/x.tgz -C /opt \\\n && ls /opt\n\nRUN rm /tmp/x.tgz\nCMD ["x"]\n');
  const r = rewriteOf(m, [{ op: 'merge', from: 1, to: 3 }]);
  assert.equal(r.text, 'FROM a\n# unpack\nRUN wget -O /tmp/x.tgz http://x \\\n && tar -xzf /tmp/x.tgz -C /opt \\\n && ls /opt \\\n && rm /tmp/x.tgz\nCMD ["x"]\n');
  const again = D(r.text);
  assert.equal(again.instructions.length, 3);
  assert.equal(again.instructions[1].commands.length, 4);
});

test('dockerfile-edit: merge refuses other instructions, other stages and other shells', () => {
  let m = D('FROM a\nRUN a\nENV X=1\nRUN b\n');
  assert.match(rewriteOf(m, [{ op: 'merge', from: 1, to: 3 }]).error, /only RUN/);
  m = D('FROM a AS one\nRUN a\nFROM one\nRUN b\n');
  assert.match(rewriteOf(m, [{ op: 'merge', from: 1, to: 3 }]).error, /one stage/);
  m = D('FROM a\nRUN a\nSHELL ["/bin/bash", "-c"]\nRUN b\n');
  assert.ok(rewriteOf(m, [{ op: 'merge', from: 1, to: 3 }]).error);
});

test('dockerfile-edit: COPY flag, body replacement and removal', () => {
  const m = D('FROM node\nCOPY . .\n\nRUN chown -R node:node /app\n\nUSER node\n');
  const r = rewriteOf(m, [
    { op: 'flag', ins: 1, value: 'chown=node:node' },
    { op: 'body', ins: 2, text: 'chown node:node /app' },
  ]);
  assert.equal(r.text, 'FROM node\nCOPY --chown=node:node . .\n\nRUN chown node:node /app\n\nUSER node\n');
  const removed = rewriteOf(m, [{ op: 'remove', ins: 2 }]);
  assert.equal(removed.text, 'FROM node\nCOPY . .\n\nUSER node\n');
});

test('dockerfile-edit: dockerignore lines become their own rewrite', () => {
  const m = D('FROM a\nCOPY . .\n');
  const r = rewriteOf(m, [{ op: 'dockerignore', lines: ['**/.git'] }]);
  assert.deepEqual(r.rewrites, [{ file: '.dockerignore', lineStart: 0, lineEnd: 0, replacement: '**/.git\n' }]);
  assert.equal(r.text, m.text);
});

test('dockerfile-edit: applyAll combines edits on one RUN and skips a set that conflicts', () => {
  const m = D('FROM node\nRUN npm ci\nRUN chown -R node:node /app\nRUN echo done # note\n');
  const out = applyAll(m, [
    { id: 'R1', ops: [{ op: 'mount', ins: 1, value: 'type=cache,target=/root/.npm' }] },
    { id: 'R2', ops: [{ op: 'merge', from: 1, to: 2 }] },
    { id: 'R3', ops: [{ op: 'append', ins: 3, command: 'true' }] },
    { id: 'R4', ops: [{ op: 'sub', ins: 1, pattern: /(npm ci)/g, with: '$1 --omit=dev' }] },
  ]);
  assert.deepEqual(out.applied, ['R1', 'R2', 'R4']);
  assert.deepEqual(out.skipped.map((s) => s.id), ['R3']);
  assert.equal(out.text, 'FROM node\nRUN --mount=type=cache,target=/root/.npm \\\n    npm ci --omit=dev \\\n && chown -R node:node /app\nRUN echo done # note\n');
});

test('dockerfile-edit: two edits on the same lines are refused, the input model is not changed', () => {
  const m = D('FROM a\nRUN a\nRUN b\n');
  const before = m.text;
  assert.throws(() => applyEdits(m, [{ op: 'lines', lineStart: 2, lineEnd: 3, text: 'RUN c' }, { op: 'append', ins: 1, command: 'x' }]),
    { message: /same lines|whole lines/ });
  assert.throws(() => applyEdits(m, [{ op: 'lines', lineStart: 3, lineEnd: 3, text: 'RUN c' }, { op: 'append', ins: 1, command: 'x' }]), { message: /whole lines/ });
  assert.match(rewriteOf(m, [{ op: 'lines', lineStart: 3, lineEnd: 3, text: 'RUN npm ci &&& (' }]).error, /no longer splits/);
  assert.equal(m.text, before);
});

test('dockerfile-edit: a merge keeps each step failing the build, and a RUN that opens with a comment stays valid', () => {
  const merge = (text) => rewriteOf(D(text), [{ op: 'merge', from: 1, to: 2 }]);
  // `make && mkdir /a || true` would succeed when make fails; `make && a; b` would run b anyway.
  for (const second of ['mkdir /a || true', 'mkdir /a; chown u /a', 'a && b || c']) {
    assert.match(merge(`FROM x\nRUN make\nRUN ${second}\n`).error ?? '', /not joined by &&/, second);
  }
  // The first step may be any list: its own status was the RUN's status, and it still is.
  assert.equal(merge('FROM x\nRUN make; true\nRUN chown u /a\n').rewrites[0].replacement, 'RUN make; true \\\n && chown u /a');
  assert.equal(merge('FROM x\nRUN make\nRUN a | b && c\n').rewrites[0].replacement, 'RUN make \\\n && a | b && c');
  // Comments that open a RUN (mastodon writes every RUN so) keep a line of their own.
  const r = merge('FROM x\nRUN \\\n  # build\n  make;\n\nRUN \\\n  # own it\n  chown -R u /app && \\\n  chmod 755 /app\n');
  assert.equal(r.rewrites[0].replacement, 'RUN \\\n  # build\n  make \\\n && \\\n  # own it\n  chown -R u /app && \\\n  chmod 755 /app');
  const again = D(`FROM x\n${r.rewrites[0].replacement}\n`);
  assert.deepEqual(again.instructions[1].commands.map((c) => c.program), ['make', 'chown', 'chmod']);
});

test('dockerfile-edit: a RUN with 200000 continuation lines is verified without overflowing the stack, and refused for its words', () => {
  const lines = new Array(200000).fill('    echo x \\').join('\n');
  const m = D(`FROM node\nRUN echo start \\\n${lines}\n    echo end\n`);
  const out = applyAll(m, [{ id: 'R1', ops: [{ op: 'append', ins: 1, command: 'true' }] }]);
  assert.deepEqual(out.applied, []);
  assert.match(out.skipped[0].reason, new RegExp(`more than ${RUN_WORDS_MAX} words`));
});

test('dockerfile-edit: no edit writes a RUN of more words than the host lets --fix write (RUN_WORDS_MAX, cli/host.mjs)', async () => {
  const { readFile } = await import('node:fs/promises');
  const host = await readFile(new URL('../cli/host.mjs', import.meta.url), 'utf8');
  assert.equal(Number(/const RUN_WORDS_MAX = ([\d_]+);/.exec(host)?.[1].replace(/_/g, '')), RUN_WORDS_MAX, 'the engine and the host use one bound');
  // Words as the host counts them: the instruction's args (continuations joined) split on white space.
  const run = (n) => `RUN echo start \\\n${new Array(n).fill('    echo x \\').join('\n')}\n    echo end`;
  const under = (RUN_WORDS_MAX - 2 - 2 - 2) / 2; // echo start, n × echo x, echo end, then && true
  const fits = D(`FROM node\n${run(under)}\n`);
  assert.equal(rewriteOf(fits, [{ op: 'append', ins: 1, command: 'true' }]).error, undefined);
  const over = D(`FROM node\n${run(under + 1)}\n`);
  assert.match(rewriteOf(over, [{ op: 'append', ins: 1, command: 'true' }]).error, /more than 20000 words/);
  // A merge of two RUNs that are each under the bound but not together.
  const half = `RUN ${new Array(RUN_WORDS_MAX / 2).fill('a').join(' ')}`;
  const merged = D(`FROM node\n${half}\n${half}\n`);
  assert.match(rewriteOf(merged, [{ op: 'merge', from: 1, to: 2 }]).error, /more than 20000 words/);
});

test('dockerfile-edit: nothing is appended to, or merged after, a RUN that may end early (exit 0, exec, trap, …)', () => {
  const run = (body) => D(`FROM a\nRUN ${body}\n`).instructions[1];
  for (const body of ['apt-get update && exit 0', 'make && exit', 'a && exit $rc', 'exec nginx', 'trap "rm -f /x" EXIT && a', 'eval "$CMD"',
    '. /etc/profile && a', 'source x.sh', 'a; command exit 0', 'a; command -- exit 0', 'a; command -p exit', 'a; builtin exit',
    'c=exit; $c 0', 'a; "$c" 0', 'a; `echo exit`', 'a; command exec b', 'set -n; a', 'set -o noexec; a', 'alias a=exit; a', 'a && exit 256', 'a && exit 0512', 'a && {exit,0}', 'a && ex?t 0', 'echo $(a)#; exit 0', 'echo a\\ #x; exit 0', 'echo a\\;#x; exit 0', 'a && /bin/{x,y}', 'a && kill $$', 'a && return 0']) {
    assert.ok(endsEarly(run(body)) !== null, body);
    assert.match(rewriteOf(D(`FROM a\nRUN ${body}\n`), [{ op: 'append', ins: 1, command: 'rm -rf /x' }]).error ?? '', /may end it before/, body);
    assert.match(rewriteOf(D(`FROM a\nRUN ${body}\nRUN b\n`), [{ op: 'merge', from: 1, to: 2 }]).error ?? '', /may end it before/, body);
  }
  // Inside a compound command too (such a RUN is not edited at all, but the test holds).
  assert.equal(endsEarly(run('if a; then exit 0; fi')), 'exit');
  // `exit 1` fails the build with or without what follows; `sh -c 'exit 0'` ends only that shell.
  for (const body of ['a || exit 1', 'test -f /x || exit 2', 'sh -c "exit 0" && a', 'kill 1 || true', 'echo exit', 'command -v exit', 'a || command exit 1',
    '$HOME/bin/a b', '"$JAVA_HOME/bin/java" -v', '[ -d /x ] || a', './a.sh', 'g++ x', 'set -eux && a']) {
    assert.equal(endsEarly(run(body)), null, body);
    assert.ok(rewriteOf(D(`FROM a\nRUN ${body}\n`), [{ op: 'append', ins: 1, command: 'rm -rf /x' }]).rewrites, body);
  }
});

test('dockerfile-edit: a parse with kept shell splits equals one without, across edits, shells and heredocs', () => {
  const pieces = ['RUN a && b; c', 'RUN a && ; b', 'RUN <<EOF\na && b\nc\nEOF', 'RUN a && b \\\n # note\n | c', 'RUN if x; then y; fi',
    'SHELL ["powershell", "-c"]', 'SHELL ["/bin/bash", "-c"]', 'RUN cat <<EOF >f && a\nx && y\nEOF', 'RUN a\\\n && b', 'FROM alpine AS s',
    'RUN echo "<<EOF" && b', 'RUN ["a", "b"]', 'COPY <<E /x\na && b\nE', 'RUN a "unterminated', 'ONBUILD RUN a && b',
    'RUN <<EOF\na && b', 'RUN __proto__ && constructor'];
  const splits = new SplitCache();
  let seed = 7;
  const next = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const rest = [];
  for (let k = 0; k < 400; k++) {
    if (rest.length > 12) rest.splice(next(rest.length), 2);
    rest.splice(next(rest.length + 1), 0, pieces[next(pieces.length)]);
    const text = ['FROM debian', ...rest].join('\n');
    assert.deepEqual(parseDockerfile(text, splits), parseDockerfile(text));
  }
});

test('dockerfile-edit: kept shell splits are those of the last parse only, and no parse changes another', () => {
  const splits = new SplitCache();
  const one = parseDockerfile('FROM a\nRUN x && y\nRUN p && q\n', splits);
  const two = parseDockerfile('FROM a\nRUN x && y\n', splits);
  assert.equal(splits.last.size, 1);
  assert.equal(splits.now.size, 0);
  two.instructions[1].commands[0].text = 'changed';
  assert.equal(one.instructions[1].commands[0].text, 'x');
  assert.equal(parseDockerfile('FROM a\nRUN x && y\n', splits).instructions[1].commands[0].text, 'x');
});

test("dockerfile-edit: a RUN with an ANSI-C quote ($'…') is not split nor edited; a $ before a closing quote is not one", () => {
  const run = (body) => D(`FROM a\nSHELL ["/bin/bash", "-c"]\nRUN ${body}\n`).instructions[2];
  for (const body of ["echo $'\\'' ; exit 0 ; '$'\\'''", "a && b $'x'", "echo ${x:-$'y'} && b", "echo $(a $'x') && b"]) assert.equal(run(body).commands, null, body);
  for (const body of ["sed -i 's/x$/y/' f && grep 'a$' f", 'grep "a$\'" f && b', "echo '$' && b"]) assert.ok(Array.isArray(run(body).commands), body);
});

test('dockerfile-edit: a sub changes commands only, never an argument that reads like one', () => {
  const sub = (body) => rewriteOf(D(`FROM a\nRUN ${body}\n`), [{ op: 'sub', ins: 1, pattern: /((?:^|[\s;&|(])pip[ \t]+install)(?=[ \t\\]|$)/g, with: '$1 -n' }]);
  for (const body of ['pip install a', 'X=1 pip install a', 'sudo -E pip install a', 'a && \\\n  pip install b', 'a \\\n # note\n && pip install b', 'a;pip install b']) {
    assert.ok(sub(body).rewrites, `${body}: ${sub(body).error}`);
  }
  for (const body of ['pip install a && echo pip install a', 'echo pip install a', `echo ${' '.repeat(600)}pip install a`, `echo =a${' '.repeat(499)}pip install a`, `echo \\;${' '.repeat(499)}pip install a`, `echo \\;${' '.repeat(500)}pip install a`, 'a \\; pip install b']) assert.match(sub(body).error ?? '', /as an argument/, body);
});

test('dockerfile-edit: isPlainName is linear', async () => {
  const { isPlainName } = await import('../engine/dockerfile-edit.js');
  const began = Date.now();
  assert.equal(isPlainName(`/${'$aaaa'.repeat(2000)}!`), false);
  assert.ok(Date.now() - began < 1000, `${Date.now() - began} ms`);
  assert.equal(isPlainName('$HOME/bin/x'), true);
  assert.equal(isPlainName('${JAVA_HOME}/bin/java'), true);
});

test('dockerfile-edit: a line continuation joins a # to the word before it, as the shell does', () => {
  const run = D(`FROM a\nRUN <<EOF\necho a\\\n#x; exit 0\necho after\nEOF\n`).instructions[1];
  assert.equal(endsEarly(run), 'exit');
});

test('dockerfile-edit: after a line continuation a word starts where the backslash would have started one', () => {
  const programs = (body) => D(`FROM a\nRUN <<'EOF'\n${body}\nEOF\n`).instructions[1].commands?.map((c) => c.program);
  assert.deepEqual(programs(`true \\\n#'\ncmdA\n#'`), ['true', 'cmdA'], 'a # after a blank and a continuation is a comment');
  assert.deepEqual(programs(`echo a\\\n#x\ncmdB`), ['echo', 'cmdB'], 'a # right after a word goes on it');
  assert.deepEqual(programs(`true \\\n\\\n#'\ncmdC`), ['true', 'cmdC'], 'two continuations');
  const unsplit = D(`FROM a\nRUN <<'EOF'\ntrue; \\\nif true; then exit 0; fi\nEOF\n`).instructions[1];
  assert.equal(endsEarly(unsplit) !== null, true, 'an unsplit heredoc is read whole');
});
