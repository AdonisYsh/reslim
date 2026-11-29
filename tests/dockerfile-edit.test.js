// engine/dockerfile-edit.js: edit operations, their verification and joint application.

import { test, assert } from './runner.js';
import { parseDockerfile } from '../engine/dockerfile.js';
import { applyAll, applyEdits, editableRun, rewriteOf } from '../engine/dockerfile-edit.js';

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
  // A lone trailing `;` is dropped (`cmd;` runs as `cmd`); `&`, `\;` and `;;` mean something and are refused.
  assert.equal(rewriteOf(D('FROM a\nRUN echo hi;\n'), [{ op: 'append', ins: 1, command: 'true' }]).rewrites[0].replacement, 'RUN echo hi \\\n && true');
  for (const text of ['FROM a\nRUN sleep 1 &\n', 'FROM a\nRUN find / -name x -exec rm {} \\;\n', 'FROM a\nRUN echo hi;;\n']) {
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
    { message: /same lines/ });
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

test('dockerfile-edit: a RUN with 200000 continuation lines is rewritten without overflowing the stack', () => {
  const lines = new Array(200000).fill('    echo x \\').join('\n');
  const m = D(`FROM node\nRUN echo start \\\n${lines}\n    echo end\n`);
  const out = applyAll(m, [{ id: 'R1', ops: [{ op: 'append', ins: 1, command: 'true' }] }]);
  assert.deepEqual(out.applied, ['R1']);
});
