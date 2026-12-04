// dockerfile-edit.js — applies edit operations to a parsed Dockerfile and proves
// the result still parses to what the edits meant. Pure and synchronous.
//
//   applyEdits(model, ops) → { text, changes, dockerignore }
//   rewriteOf(model, ops)  → { rewrites: Rewrite[] } | { error: string }
//
// The rules never write Dockerfile text themselves: they emit operations, and
// the same operations serve the per-recommendation rewrite shown in the report
// and the joint `--fix` output, so several recommendations can edit one RUN.
//
// Operations (instruction indices are those of `model.instructions`):
//   { op:'append', ins, command }          add ` && command` at the end of a RUN
//   { op:'sub', ins, pattern, with }       regex replace inside a RUN's command text
//   { op:'body', ins, text }               replace a RUN's command text
//   { op:'mount', ins, value }             add `--mount=value` to a RUN
//   { op:'flag', ins, value }              add `--value` to a COPY/ADD
//   { op:'remove', ins }                   delete an instruction
//   { op:'merge', from, to }               join consecutive RUNs from..to with `&&`
//   { op:'lines', lineStart, lineEnd, text }   replace whole lines (not combinable)
//   { op:'dockerignore', lines }           lines to add to .dockerignore
// Any op may carry `check(newInstruction, newModel) → boolean`, run by the
// verification against the instruction as re-parsed from the edited text.
//
// Only a RUN that `editableRun` accepts is edited: shell form, split by the
// parser (`commands !== null`) with no EMPTY_COMMAND issue, no heredoc, default
// escape character. Anything else throws EditError, and the caller reports the
// recommendation without a rewrite instead of guessing.
//
// Verification (`verify`): the edited text is parsed again. It must not gain
// parse errors, must hold exactly the expected number of instructions, and
// every edited RUN must split into exactly the commands the edits imply (the
// original commands plus one per append). This is what catches an append that
// lands inside a trailing `# comment`, or a merge that changes the splitting.

import { parseDockerfile, SplitCache } from './dockerfile.js';
import { analyzeSegment, tokenize } from './shell-words.js';

export class EditError extends Error {}

// The most words (`args.match(/\S+/g)`) a RUN that --fix writes may have. cli/host.mjs refuses a
// changed RUN past RUN_WORDS_MAX, so an edit that would make one is no rewrite at all: the two
// numbers must stay equal.
export const RUN_WORDS_MAX = 20_000;

/**
 * The first command of a RUN after which the rest of it may not run, or null: `exit` (but for
 * `exit N` of a literal non-zero status, which fails the build with or without what follows),
 * `exec` (the shell is replaced, or its redirections change), `return`, `logout`, a `kill` of the
 * shell itself (`$$`, `$PPID`), `trap` (a trap on EXIT runs after the last command), and `eval`
 * or a sourced file, either of which may be any of these. A command appended to such a RUN, or a
 * RUN merged after it, may never run. Commands inside `sh -c '…'` end only that shell.
 * @returns {string|null} the command's name
 */
export function endsEarly(ins) {
  // Unsplit, the whole text is read, a heredoc's body too.
  if (!Array.isArray(ins.commands)) return earlyEnd([ins.args ?? '', ...(ins.heredocs ?? []).map((h) => h.body)]);
  // Asked again for each combination of edits (applyAll); the parsed commands do not change.
  if (!earlyEnds.has(ins.commands)) earlyEnds.set(ins.commands, earlyEnd(ins.commands.map((c) => c.text)));
  return earlyEnds.get(ins.commands);
}

/** True for a command word no expansion can turn into another command: literal, or a program by its path. */
// (`;`: what the pseudo split leaves of `-exec x {} \;`.)
export const isPlainName = (name) => /^(?:!|;|\[\[?|\]\]?|[\w.+:@%/-]+)$/.test(name) || (name.includes('/') && /^(?:[\w.+:@%/-]|\$\w+(?!\w)|\$\{\w+\}|`[^`]*`|\$\([^()]*\))+$/.test(name));

const earlyEnds = new WeakMap();

function earlyEnd(texts) {
  for (const text of texts) {
    let segments;
    try {
      segments = tokenize(text, { pseudo: true });
    } catch {
      return 'a command this file cannot read';
    }
    for (const seg of segments) {
      const an = analyzeSegment(seg, true);
      let words = an.program === null ? [] : [an.program, ...an.args].map((w) => w.text);
      // `command exit 0` and `builtin exit 0` are `exit 0`; `command -v x` only looks x up.
      while (words[0] === 'command' || words[0] === 'builtin') {
        words = words.slice(1);
        while (words[0] === '-p' || words[0] === '--') words = words.slice(1);
      }
      if (words.length === 0) continue;
      const name = words[0];
      // A command a variable or a substitution names may be any of these; one with a path is a program.
      // So may one the shell builds from a pattern: `{exit,0}` is `exit 0` in bash.
      if (!isPlainName(name)) return name;
      if (name === 'exit') {
        // The status is the number modulo 256: `exit 256` succeeds.
        if (words.length === 2 && /^\d{1,9}$/.test(words[1]) && Number(words[1]) % 256 !== 0) continue;
        return 'exit';
      }
      // Under `set -n` nothing more runs; an alias may stand for any of these.
      if (name === 'alias' || (name === 'set' && words.some((t) => /^-[A-Za-z]*n/.test(t) || t === 'noexec'))) return name;
      if (['exec', 'return', 'logout', 'trap', 'eval', 'source', '.'].includes(name)) return name;
      if (name === 'kill' && an.args.some((w) => /\$(?:\$|\{\$\}|\{?PPID\b)/.test(w.text))) return 'kill $$';
    }
  }
  return null;
}

/** True when a command text ends with an operator (`;`, `&`, `|` not escaped) or a line continuation. */
function endsWithOperator(body) {
  let end = body.length;
  const operator = end > 0 && ';&|'.includes(body[end - 1]);
  if (operator) end--;
  let escapes = 0;
  while (end - escapes > 0 && body[end - escapes - 1] === '\\') escapes++;
  // `find … -exec x {} \;`: an escaped `;` is an argument. `\\;` is a backslash, then the operator.
  return operator ? escapes % 2 === 0 : escapes % 2 === 1;
}

/** @param {import('./types.js').DockerfileModel} model */
export function editableRun(model, ins) {
  return Boolean(ins) && ins.keyword === 'RUN' && ins.form === 'shell' && Array.isArray(ins.commands)
    && ins.commands.length > 0 && ins.heredocs.length === 0
    && (model.escapeChar === null || model.escapeChar === undefined || model.escapeChar === '\\')
    && !ins.raw.includes('\r')
    // `a && ; b`: the shell refuses the RUN, so no edit can say what it does (cli/host.mjs refuses one too).
    && !(model.issues ?? []).some((x) => x.code === 'EMPTY_COMMAND' && x.line === ins.lineStart);
}

// What may stand before a command: nothing, an operator, then assignments, wrappers and their options,
// continuations and comment lines.
const COMMAND_START = /(?:^|(?<!\\)[;&|(])(?:\s|\\\r?\n|#[^\n]*\n|(?:[A-Za-z_]\w*=[^\s;&|()'"]*|sudo|env|time|nice|nohup|-[\w-]+)(?=[\s\\]))*$/;

/** Splits a RUN's raw text into its keyword, its flags and the command text. */
function splitRun(raw) {
  const m = /^([ \t]*RUN)(?=[ \t\\])/i.exec(raw);
  if (!m) throw new EditError('not a RUN instruction');
  let k = m[0].length;
  const flags = [];
  for (;;) {
    const gap = /^(?:[ \t]+|\\[ \t]*\n)*/.exec(raw.slice(k))[0];
    const rest = raw.slice(k + gap.length);
    const flag = /^--[A-Za-z][\w-]*(?:=\S+)?(?=[ \t\\]|$)/.exec(rest);
    if (!flag) {
      k += gap.length;
      break;
    }
    flags.push(flag[0]);
    k += gap.length + flag[0].length;
  }
  return { head: raw.slice(0, k), flags, body: raw.slice(k) };
}

function mergeRanges(ranges) {
  const sorted = ranges.map((r) => [...r]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push(r);
  }
  return out;
}

/**
 * @param {import('./types.js').DockerfileModel} model
 * @param {object[]} ops
 * @returns {{ text: string, changes: { lineStart: number, lineEnd: number, lines: string[] }[],
 *             dockerignore: string[], plan: object }}
 */
export function applyEdits(model, ops) {
  const instructions = model.instructions;
  const state = new Map();
  const get = (i) => {
    if (!instructions[i]) throw new EditError(`no instruction ${i}`);
    if (!state.has(i)) state.set(i, { mounts: [], flags: [], subs: [], appends: [], body: null, removed: false });
    return state.get(i);
  };
  const merges = [];
  const lineOps = [];
  const dockerignore = [];
  for (const op of ops) {
    if (op.op === 'append') {
      // Two recommendations may end one RUN with the same cleanup: it is written once.
      if (!get(op.ins).appends.includes(op.command)) get(op.ins).appends.push(op.command);
    }
    else if (op.op === 'sub') get(op.ins).subs.push(op);
    else if (op.op === 'body') get(op.ins).body = op.text;
    else if (op.op === 'mount') {
      const s = get(op.ins);
      if (!s.mounts.includes(op.value)) s.mounts.push(op.value);
    } else if (op.op === 'flag') {
      const s = get(op.ins);
      if (!s.flags.includes(op.value)) s.flags.push(op.value);
    } else if (op.op === 'remove') get(op.ins).removed = true;
    else if (op.op === 'merge') merges.push([op.from, op.to]);
    else if (op.op === 'lines') lineOps.push(op);
    else if (op.op === 'dockerignore') {
      for (const l of op.lines) if (!dockerignore.includes(l)) dockerignore.push(l);
    } else throw new EditError(`unknown op ${op.op}`);
  }

  const renderRun = (i) => {
    const ins = instructions[i];
    if (!editableRun(model, ins)) throw new EditError(`line ${ins.lineStart}: this RUN cannot be edited mechanically`);
    const s = state.get(i) ?? { mounts: [], flags: [], subs: [], appends: [], body: null };
    const parts = splitRun(ins.raw);
    let body = parts.body;
    if (s.body !== null) body = s.body;
    for (const sub of s.subs) {
      // Only a command is rewritten. The same words inside a quoted string or a here-document
      // are data (a script being written out, an argument of `sh -c`): the edit is refused.
      const data = quotedRanges(body); // in order, as the matches are
      let k = 0;
      const next = body.replace(sub.pattern, (...m) => {
        const at = m[m.length - 2];
        const text = m[0];
        while (k < data.length && data[k][1] <= at) k++;
        if (k < data.length && at + text.length > data[k][0]) {
          throw new EditError(`line ${ins.lineStart}: the text to change also occurs inside a quoted string`);
        }
        // (A window that does not reach back to the start of the RUN does not start a command: `)` fits nothing, and `\` no operator.)
        // An argument is data as well: `echo pip install x`. The match begins with what separates it.
        if (!COMMAND_START.test((at > 500 ? ')\\' : '') + body.slice(Math.max(0, at - 500), at) + (/^[\s;&|(]/.test(text) ? text[0] : ''))) {
          throw new EditError(`line ${ins.lineStart}: the text to change also occurs as an argument`);
        }
        return text.replace(sub.pattern, sub.with);
      });
      if (next === body) throw new EditError(`line ${ins.lineStart}: nothing to change for ${sub.pattern}`);
      body = next;
    }
    body = body.trimEnd();
    // `cmd;` runs as `cmd` does: a lone trailing `;` is a style (mastodon ends every RUN so).
    // Not `\;` (an argument: find -exec … \;), not `;;` (the end of a case branch).
    if (/(?:^|[^;\\]);$/.test(body)) body = body.slice(0, -1).trimEnd();
    if (endsWithOperator(body)) throw new EditError(`line ${ins.lineStart}: the command ends with an operator`);
    if (s.appends.length > 0 && s.body === null) {
      const early = endsEarly(ins);
      if (early !== null) throw new EditError(`line ${ins.lineStart}: the RUN runs ${early}, which may end it before a command added at its end runs`);
    }
    // A command the RUN already ends with is not appended again (a second --fix before a rebuild).
    const tail = s.body !== null ? [] : ins.commands.map((c) => c.text);
    let appended = 0;
    for (const c of s.appends) {
      if (tail.length > 0 && tail[tail.length - 1] === c) continue;
      // A last line that is a comment (Docker drops it, and the line before it ends with `\`)
      // is left as it is: the command goes on a line of its own after it.
      body += /^[ \t]*#/.test(body.slice(body.lastIndexOf('\n') + 1)) ? `\n && ${c}` : ` \\\n && ${c}`;
      tail.push(c);
      appended++;
    }
    const mounts = s.mounts.map((v) => `--mount=${v}`).filter((f) => !parts.flags.includes(f));
    if (s.body === null && s.subs.length === 0 && s.appends.length + s.mounts.length > 0 && appended + mounts.length === 0) {
      throw new EditError(`line ${ins.lineStart}: the change is already in the Dockerfile`);
    }
    return { ins, parts, body, mounts, bodyReplaced: s.body !== null, appends: appended };
  };
  const runText = (r) => {
    if (r.mounts.length === 0) return r.parts.head + r.body;
    const flags = [...r.parts.flags, ...r.mounts];
    return `RUN ${flags.join(' \\\n    ')} \\\n    ${r.body}`;
  };

  const lines = model.text.split('\n');
  const changes = [];
  const plan = { removed: new Set(), groups: [], edited: new Map() };
  const inGroup = new Set();

  for (const [from, to] of mergeRanges(merges)) {
    const members = [];
    for (let i = from; i <= to; i++) {
      const ins = instructions[i];
      if (!ins || ins.stage !== instructions[from].stage) throw new EditError('a merge must stay inside one stage');
      inGroup.add(i);
      if (state.get(i)?.removed) {
        plan.removed.add(i);
        continue;
      }
      if (ins.keyword !== 'RUN') throw new EditError(`line ${ins.lineStart}: only RUN instructions can be merged`);
      if (i < to) {
        const early = endsEarly(ins);
        if (early !== null) throw new EditError(`line ${ins.lineStart}: the RUN runs ${early}, which may end it before the steps merged after it run`);
      }
      members.push(renderRun(i));
    }
    if (members.length === 0) throw new EditError('nothing left to merge');
    const shell = JSON.stringify(members[0].ins.shell);
    if (members.some((m) => JSON.stringify(m.ins.shell) !== shell)) throw new EditError('the RUNs use different shells');
    const flags = [];
    for (const m of members) for (const f of [...m.parts.flags, ...m.mounts]) if (!flags.includes(f)) flags.push(f);
    // Comment lines between the merged RUNs are kept, above the merged instruction.
    const kept = [];
    for (let i = from; i < to; i++) {
      for (let l = instructions[i].lineEnd + 1; l < instructions[i + 1].lineStart; l++) {
        if (lines[l - 1].trim() !== '') kept.push(lines[l - 1]);
      }
    }
    const head = flags.length === 0 ? 'RUN ' : `RUN ${flags.join(' \\\n    ')} \\\n    `;
    const piece = (m, i) => {
      const body = m.body.replace(/^\s+/, '');
      // `x && a; b` runs b when x fails, and `x && a || b` succeeds: a later step that is more than
      // one `&&` chain would no longer stop the build when an earlier step fails.
      if (i > 0 && (m.bodyReplaced || m.ins.commands.slice(1).some((c) => c.joiner !== '&&' && c.joiner !== '|'))) {
        throw new EditError(`line ${m.ins.lineStart}: its commands are not joined by &&, so after a merge a failing earlier step would go unnoticed`);
      }
      // A comment that opens the RUN keeps a line of its own, or it swallows the rest of that line.
      return (i > 0 || flags.length === 0) && body.startsWith('#') ? `\\\n  ${body}` : body;
    };
    const text = head + members.map(piece).join(' \\\n && ');
    changes.push({ lineStart: instructions[from].lineStart, lineEnd: instructions[to].lineEnd, lines: [...kept, ...text.split('\n')] });
    plan.groups.push({
      first: members[0].ins.index,
      members: members.map((m) => m.ins.index),
      commands: members.some((m) => m.bodyReplaced) ? null
        : members.reduce((n, m) => n + m.ins.commands.length + m.appends, 0),
    });
  }

  for (const [i, s] of state) {
    if (inGroup.has(i)) continue;
    const ins = instructions[i];
    if (s.removed) {
      let lineEnd = ins.lineEnd;
      const before = ins.lineStart >= 2 ? lines[ins.lineStart - 2] : '';
      if (before.trim() === '' && lineEnd < lines.length && lines[lineEnd].trim() === '') lineEnd++;
      changes.push({ lineStart: ins.lineStart, lineEnd, lines: [] });
      plan.removed.add(i);
      continue;
    }
    if (ins.keyword === 'RUN') {
      if (s.flags.length > 0) throw new EditError('instruction flags are for COPY and ADD');
      const r = renderRun(i);
      changes.push({ lineStart: ins.lineStart, lineEnd: ins.lineEnd, lines: runText(r).split('\n') });
      plan.edited.set(i, r.bodyReplaced ? null : ins.commands.length + r.appends);
    } else if (ins.keyword === 'COPY' || ins.keyword === 'ADD') {
      if (s.mounts.length + s.subs.length + s.appends.length > 0 || s.body !== null) {
        throw new EditError(`line ${ins.lineStart}: ${ins.keyword} takes flags only`);
      }
      const m = /^([ \t]*(?:COPY|ADD))(?=[ \t])/i.exec(ins.raw);
      if (!m || ins.heredocs.length > 0) throw new EditError(`line ${ins.lineStart}: cannot add a flag here`);
      const present = s.flags.find((f) => Object.hasOwn(ins.flags ?? {}, f.split('=')[0]));
      if (present) throw new EditError(`line ${ins.lineStart}: ${ins.keyword} already has --${present.split('=')[0]}`);
      const text = `${m[1]} ${s.flags.map((f) => `--${f}`).join(' ')}${ins.raw.slice(m[1].length)}`;
      changes.push({ lineStart: ins.lineStart, lineEnd: ins.lineEnd, lines: text.split('\n') });
      plan.edited.set(i, null);
    } else {
      throw new EditError(`line ${ins.lineStart}: ${ins.keyword} cannot be edited`);
    }
  }

  for (const op of lineOps) changes.push({ lineStart: op.lineStart, lineEnd: op.lineEnd, lines: op.text.split('\n'), free: true });
  changes.sort((a, b) => a.lineStart - b.lineStart);
  for (let i = 1; i < changes.length; i++) {
    if (changes[i].lineStart <= changes[i - 1].lineEnd) throw new EditError('two edits touch the same lines');
  }

  const out = [];
  let line = 1;
  for (const c of changes) {
    for (; line < c.lineStart; line++) out.push(lines[line - 1]);
    for (const l of c.lines) out.push(l);
    line = c.lineEnd + 1;
  }
  for (; line <= lines.length; line++) out.push(lines[line - 1]);
  // What whole lines turn into is not checked edit by edit, so they go alone.
  plan.free = lineOps.length > 0;
  if (plan.free && (lineOps.length > 1 || state.size > 0 || merges.length > 0)) throw new EditError('a change of whole lines cannot be combined with another');
  return { text: out.join('\n'), changes, dockerignore, plan };
}

// The shell splits kept between the verifications of one model's edits: one edit changes a few
// RUNs of a file that may hold thousands.
const splitsOf = new WeakMap();

/**
 * Re-parses the edited text and checks it against what the edits meant.
 * @returns {string|null} the reason it failed, or null
 */
export function verify(model, ops, result) {
  let splits = splitsOf.get(model);
  if (splits === undefined) splitsOf.set(model, splits = new SplitCache());
  const next = parseDockerfile(result.text, splits);
  const errors = (m) => m.issues.filter((i) => i.severity === 'error').length;
  if (errors(next) > errors(model)) return 'the edited Dockerfile has a parse error';
  const { plan } = result;
  // Whole lines are checked by their own rule, and alone (applyEdits); they must still split.
  const unsplit = (m) => m.instructions.filter((i) => i.keyword === 'RUN' && i.form === 'shell' && i.commands === null).length;
  if (plan.free) return unsplit(next) > unsplit(model) ? 'an edited RUN no longer splits into commands' : null;
  const newIndex = new Map();
  const absorbed = new Map();
  for (const g of plan.groups) for (const m of g.members) if (m !== g.first) absorbed.set(m, g.first);
  let n = 0;
  for (const ins of model.instructions) {
    if (plan.removed.has(ins.index)) continue;
    if (absorbed.has(ins.index)) {
      newIndex.set(ins.index, newIndex.get(absorbed.get(ins.index)));
      continue;
    }
    newIndex.set(ins.index, n++);
  }
  if (next.instructions.length !== n) return 'the edit changed the number of instructions unexpectedly';
  const expectRun = (oldIndex, commands) => {
    const ins = next.instructions[newIndex.get(oldIndex)];
    if (!ins || ins.keyword !== 'RUN' || !Array.isArray(ins.commands)) return 'an edited RUN no longer splits into commands';
    if (commands !== null && ins.commands.length !== commands) return 'an edited RUN does not hold the expected commands';
    if ((ins.args.match(/\S+/g) ?? []).length > RUN_WORDS_MAX) return `the edited RUN would have more than ${RUN_WORDS_MAX} words, more than --fix writes`;
    return null;
  };
  for (const g of plan.groups) {
    const bad = expectRun(g.first, g.commands);
    if (bad) return bad;
  }
  for (const [i, commands] of plan.edited) {
    if (model.instructions[i].keyword !== 'RUN') continue;
    const bad = expectRun(i, commands);
    if (bad) return bad;
  }
  for (const op of ops) {
    if (typeof op.check !== 'function') continue;
    const at = op.ins ?? op.from;
    if (plan.removed.has(at)) continue;
    const ins = next.instructions[newIndex.get(at)];
    if (!ins || !op.check(ins, next)) return 'the edit did not have the intended effect';
  }
  return null;
}

/**
 * The rewrites one set of operations stands for, verified.
 * @returns {{ rewrites: import('./types.js').Rewrite[], text: string } | { error: string }}
 */
export function rewriteOf(model, ops) {
  if (!ops || ops.length === 0) return { error: 'no mechanical edit exists for this change' };
  let result;
  try {
    result = applyEdits(model, ops);
  } catch (e) {
    if (e instanceof EditError) return { error: e.message };
    throw e;
  }
  const bad = verify(model, ops, result);
  if (bad) return { error: bad };
  const rewrites = [];
  if (result.changes.length > 0) {
    const lines = model.text.split('\n');
    const lineStart = result.changes[0].lineStart;
    let lineEnd = 0;
    for (const c of result.changes) if (c.lineEnd > lineEnd) lineEnd = c.lineEnd;
    const out = [];
    let line = lineStart;
    for (const c of result.changes) {
      for (; line < c.lineStart; line++) out.push(lines[line - 1]);
      for (const l of c.lines) out.push(l);
      line = c.lineEnd + 1;
    }
    for (; line <= lineEnd; line++) out.push(lines[line - 1]);
    rewrites.push({ file: 'Dockerfile', lineStart, lineEnd, replacement: out.join('\n') });
  }
  if (result.dockerignore.length > 0) {
    rewrites.push({ file: '.dockerignore', lineStart: 0, lineEnd: 0, replacement: `${result.dockerignore.join('\n')}\n` });
  }
  return { rewrites, text: result.text };
}

/**
 * The stretches of a shell command that are data, not commands: single- and
 * double-quoted strings, and everything after a here-document operator.
 * @param {string} text
 * @returns {[number, number][]} [start, end) offsets
 */
export function quotedRanges(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      out.push([i, end < 0 ? text.length : end + 1]);
      i = end < 0 ? text.length : end;
    } else if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out.push([i, Math.min(j + 1, text.length)]);
      i = j;
    } else if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      out.push([i, text.length]);
      break;
    }
  }
  return out;
}

/**
 * Applies the operations of several recommendations together, in the order
 * given. A set that cannot be combined with the ones already accepted (or that
 * fails verification in combination) is skipped, never half-applied.
 * @param {import('./types.js').DockerfileModel} model
 * @param {{ id: string, ops: object[] }[]} sets
 * @returns {{ text: string, dockerignore: string[], applied: string[], skipped: { id: string, reason: string }[] }}
 */
export function applyAll(model, sets) {
  let accepted = [];
  let best = { text: model.text, dockerignore: [] };
  const applied = [];
  const skipped = [];
  for (const set of sets) {
    const trial = [...accepted, ...set.ops];
    let reason = null;
    let result = null;
    try {
      result = applyEdits(model, trial);
      reason = verify(model, trial, result);
    } catch (e) {
      if (!(e instanceof EditError)) throw e;
      reason = e.message;
    }
    if (reason !== null) {
      skipped.push({ id: set.id, reason });
      continue;
    }
    accepted = trial;
    best = result;
    applied.push(set.id);
  }
  return { text: best.text, dockerignore: best.dockerignore, applied, skipped };
}
