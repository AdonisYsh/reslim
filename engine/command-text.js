// command-text.js — what a history entry and a Dockerfile instruction say the
// command was, in the one normalized form align compares.
//
// History side, normalizeHistoryCommand(createdBy, shell), in this order:
//   1. BuildKit envelope: strip a leading `RUN `/`COPY `/`ADD ` together with
//      the trailing ` # buildkit` BuildKit adds to exactly those entries
//   2. strip a leading `|N VAR=value …` prefix (N assignments)
//   3. strip exactly ONE leading `<shell> ` prefix — never a loop (see below)
//   4. strip a leading `#(nop) ` (legacy builder)
//   5. collapse every whitespace run to one space, then trim
// Step 1 must come first: BuildKit writes `RUN |2 A=1 /bin/sh -c cmd # buildkit`,
// so neither the prefix nor the shell is at the start until `RUN ` is gone.
// Steps 2 and 3 are order-dependent because both builders write `|N …`
// *before* the shell. Step 3 strips one occurrence only: a RUN whose own
// command starts with `/bin/sh -c` is recorded as `/bin/sh -c /bin/sh -c …`,
// and the Dockerfile side keeps its own `/bin/sh -c`.
//
// `shell` is the argv the builder put in front of the command: the
// instruction's Instruction.shell (the stage's SHELL, default /bin/sh -c) —
// or null for an exec-form RUN, which the builders record as argv joined with
// spaces and nothing in front (prefixShell() picks the right one). Legacy
// `#(nop)` entries also start with the active shell. The `|N` prefix is
// removed only when that shell follows the N assignments (with shell null:
// always), because an ARG value containing whitespace makes it ambiguous.
//
// Dockerfile side: dockerfileCommandText(ins) chooses the text the builder
// recorded (measured on fixture g), then normalizeDockerfileCommand() applies
// step 5 only.
//   RUN exec form                         argv joined with ' '
//   RUN shell form, no heredoc            args
//   RUN `<<EOF` alone (script)            the heredoc body; null when the body
//                                         starts with `#!` (recorded as
//                                         `/dev/pipes/EOF`, text not kept)
//   RUN with heredocs, any other line     args, then for each heredoc
//                                         '\n' + body + delimiter; an
//                                         fd-numbered heredoc (`RUN 3<<EOF`)
//                                         is recorded like any other
//   COPY, ADD                             args. BuildKit records some flags in
//                                         front of the sources (`--chown=`,
//                                         `--chmod=`, `--parents`; not `--from=`,
//                                         `--link` or `--exclude=`), measured on
//                                         Docker 29 / dockerfile 1.28: step 1
//                                         drops them from the text and
//                                         historyCopyFlags() returns them. The
//                                         JSON form is recorded as its elements
//                                         joined by spaces.
//   anything else                         null: not compared by text
// matchStrategy() also makes COPY/ADD position-only against a legacy entry.

const DEFAULT_SHELL = Object.freeze(['/bin/sh', '-c']);
const KEYWORDS = new Set(['FROM', 'RUN', 'COPY', 'ADD', 'ENV', 'ARG', 'WORKDIR', 'USER', 'CMD',
  'ENTRYPOINT', 'EXPOSE', 'VOLUME', 'LABEL', 'SHELL', 'STOPSIGNAL', 'HEALTHCHECK', 'ONBUILD', 'MAINTAINER']);

const BUILDKIT_TEXT_ENTRY = /^(?:RUN|COPY|ADD) ([\s\S]*?)(?: # buildkit)?$/;
const COPY_ENTRY = /^(?:COPY|ADD) /;
const COPY_FLAG = /^--([a-z][a-z-]*)(?:=(.*))?$/;
const BUILDKIT_KEYWORD = /^([A-Z]+)(?: |$)/;
const ARG_COUNT = /^\|(\d+)/;
const ARG_ASSIGNMENT = /\s+[A-Za-z_][A-Za-z0-9_]*=\S*/y;
const NOP = /^#\(nop\)\s*/;
const HEREDOC_ALONE = /^<<-?(["']?)([^\s"'<]+)\1$/;

/**
 * The shell a builder put in front of this instruction's command.
 * @param {import('./types.js').Instruction} ins
 * @returns {string[]|null}
 */
export function prefixShell(ins) {
  return ins.keyword === 'RUN' && ins.form === 'exec' ? null : ins.shell;
}

/**
 * @param {string} createdBy       HistoryEntry.createdBy
 * @param {string[]|null} [shell]  see the header; default /bin/sh -c
 * @returns {string}
 */
export function normalizeHistoryCommand(createdBy, shell = DEFAULT_SHELL) {
  let s = createdBy;
  const bk = BUILDKIT_TEXT_ENTRY.exec(s);
  if (bk) s = COPY_ENTRY.test(createdBy) ? historyCopyFlags(createdBy).rest : bk[1];
  s = stripArgPrefix(s, shell);
  const prefix = shell === null ? null : `${shell.join(' ')} `;
  if (prefix !== null && s.startsWith(prefix)) s = s.slice(prefix.length); // once, never a loop
  s = s.replace(NOP, '');
  return normalizeDockerfileCommand(s);
}

/**
 * The flags BuildKit wrote in front of a COPY/ADD entry's sources, and the
 * text after them. Entries of any other kind have no flags and `rest` null.
 * @param {string} createdBy
 * @returns {{ flags: Object<string, string|true>, rest: string|null }}
 */
export function historyCopyFlags(createdBy) {
  const flags = {};
  const bk = COPY_ENTRY.test(createdBy) ? BUILDKIT_TEXT_ENTRY.exec(createdBy) : null;
  if (!bk) return { flags, rest: null };
  const words = bk[1].split(' ');
  let at = 0;
  for (; at < words.length - 1; at++) {
    const m = COPY_FLAG.exec(words[at]);
    if (!m) break;
    // The last one of a repeated flag holds, as in BuildKit. Not an assignment: a flag may be named __proto__.
    Object.defineProperty(flags, m[1], { value: m[2] ?? true, enumerable: true, configurable: true });
  }
  return { flags, rest: words.slice(at).join(' ') };
}

/**
 * Step 5 alone: collapse whitespace runs to one space and trim.
 * @param {string} text
 * @returns {string}
 */
export function normalizeDockerfileCommand(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The instruction's command as the builder records it, before normalization;
 * null when the instruction is not compared by text.
 * @param {import('./types.js').Instruction} ins
 * @returns {string|null}
 */
export function dockerfileCommandText(ins) {
  if (ins.keyword === 'COPY' || ins.keyword === 'ADD') return jsonCopyArgs(ins.args) ?? ins.args;
  if (ins.keyword !== 'RUN') return null;
  if (ins.form === 'exec') return ins.argv.join(' ');
  if (ins.heredocs.length === 0) return ins.args;
  const alone = HEREDOC_ALONE.exec(ins.args);
  if (alone && ins.heredocs.length === 1 && ins.heredocs[0].delimiter === alone[2]) {
    const { body } = ins.heredocs[0];
    return body.startsWith('#!') ? null : body;
  }
  return ins.args + ins.heredocs.map((h) => `\n${h.body}${h.delimiter}`).join('');
}

/**
 * Matching strategy for one candidate pair: 'text' when the
 * instruction has a recorded text and, for COPY/ADD, the entry is in BuildKit
 * form (the legacy builder records a content hash instead of the sources).
 * @param {import('./types.js').Instruction} ins
 * @param {string} createdBy
 * @returns {'text'|'position-only'}
 */
export function matchStrategy(ins, createdBy) {
  if (dockerfileCommandText(ins) === null) return 'position-only';
  if ((ins.keyword === 'COPY' || ins.keyword === 'ADD') && !createdBy.startsWith(`${ins.keyword} `)) {
    return 'position-only';
  }
  return 'text';
}

/**
 * The Dockerfile keyword a history entry records, or null when the entry fits
 * no builder format (base-image entries such as `# debian.sh …`).
 * @param {string} createdBy
 * @param {string[]|null} [shell]
 * @returns {string|null}
 */
export function historyKeyword(createdBy, shell = DEFAULT_SHELL) {
  const bk = BUILDKIT_KEYWORD.exec(createdBy);
  if (bk && KEYWORDS.has(bk[1])) return bk[1];
  if (ARG_COUNT.test(createdBy)) return 'RUN';
  if (shell === null) return null;
  const prefix = `${shell.join(' ')} `;
  if (!createdBy.startsWith(prefix)) return null;
  const rest = createdBy.slice(prefix.length);
  const nop = NOP.exec(rest);
  if (!nop) return 'RUN';
  const word = /^\S+/.exec(rest.slice(nop[0].length))?.[0]?.toUpperCase() ?? '';
  return KEYWORDS.has(word) ? word : null;
}

/**
 * The build arguments a RUN entry records in front of its command
 * (`RUN |2 A=1 B=two words /bin/sh -c …`): the values the build really used,
 * a `--build-arg` included. `names` are the ARGs in scope, in any order; a
 * value runs up to the next of them, the last one up to the shell. Names whose
 * value cannot be delimited are left out.
 * @param {string} createdBy
 * @param {string[]} names
 * @param {string[]|null} [shell]
 * @returns {Map<string, string>}
 */
export function historyBuildArgs(createdBy, names, shell = DEFAULT_SHELL) {
  const out = new Map();
  let s = createdBy;
  const bk = BUILDKIT_TEXT_ENTRY.exec(s);
  if (bk && !COPY_ENTRY.test(createdBy)) s = bk[1];
  const count = ARG_COUNT.exec(s);
  if (!count || names.length === 0) return out;
  const body = s.slice(count[0].length);
  const end = shell === null ? -1 : body.indexOf(` ${shell.join(' ')} `);
  if (end < 0) return out;
  const args = body.slice(0, end);
  // Where each known name starts: after a space, followed by `=`.
  const starts = [];
  for (const name of new Set(names)) {
    let at = args.indexOf(` ${name}=`);
    while (at >= 0) {
      starts.push([at, name]);
      at = args.indexOf(` ${name}=`, at + 1);
    }
  }
  starts.sort((a, b) => a[0] - b[0]);
  if (starts.length !== Number(count[1]) || (starts[0]?.[0] ?? -1) !== 0) return out; // a value holds something that looks like a name
  starts.forEach(([at, name], i) => {
    out.set(name, args.slice(at + name.length + 2, i + 1 < starts.length ? starts[i + 1][0] : args.length));
  });
  return out;
}

/** `COPY ["a b", "/dest/"]` is recorded as its elements joined by spaces (measured on Docker 29). */
function jsonCopyArgs(args) {
  const text = args.trim();
  if (!text.startsWith('[')) return null;
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) && list.length >= 2 && list.every((x) => typeof x === 'string') ? list.join(' ') : null;
  } catch {
    return null;
  }
}

function stripArgPrefix(s, shell) {
  const count = ARG_COUNT.exec(s);
  if (!count) return s;
  const want = Number(count[1]);
  let pos = count[0].length;
  for (let found = 0; found < want; found++) {
    ARG_ASSIGNMENT.lastIndex = pos;
    if (!ARG_ASSIGNMENT.exec(s)) return s;
    pos = ARG_ASSIGNMENT.lastIndex;
  }
  const rest = s.slice(pos).replace(/^\s+/, '');
  if (rest === s.slice(pos)) return s;
  if (shell !== null && !rest.startsWith(`${shell.join(' ')} `)) return s;
  return rest;
}
