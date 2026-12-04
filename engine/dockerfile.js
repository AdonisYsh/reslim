// dockerfile.js — Dockerfile text → DockerfileModel. No size knowledge.
//
// Lines follow BuildKit's parser (moby/buildkit frontend/dockerfile/parser):
//   - Parser directives (`# escape=`, `# syntax=`, `# check=`) are read only
//     from the leading run of directive-shaped comment lines. The first other
//     line (blank, comment, unknown directive, instruction) ends that run.
//   - A line whose first non-blank character is `#` is a comment, at the top
//     level and inside a continuation. Blank lines inside a continuation are
//     skipped too (EMPTY_CONTINUATION_LINE).
//   - A line ending in the escape character plus optional spaces/tabs
//     continues; the escape and those blanks are removed and the pieces are
//     concatenated with nothing in between. Leading blanks of continuation
//     lines are kept.
//   - Flags are the leading `--name[=value]` words, with BuildKit's quote
//     handling. A bare flag is `true`. A bare occurrence of a flag that also
//     has a value is ignored and reported (FLAG_REPEATED_BARE).
//   - RUN, COPY, ADD (also under ONBUILD) take heredocs: every shell word of
//     the joined line matching `^\d*<<-?WORD` opens one, in order, and its body
//     is read from the following lines up to a line equal to WORD (leading
//     tabs ignored for `<<-`). Heredoc.body is those lines, each followed by
//     '\n', with leading tabs removed for `<<-`. Heredoc.bodyRange runs from
//     the line after the marker line (or after the previous heredoc's
//     terminator) to the line before the terminator, null when empty;
//     instructionRange runs from the instruction's first line to the
//     terminator. An unterminated heredoc runs to the last line.
// Lines are split on '\n' with one trailing '\r' removed, so `raw` never
// holds '\r'. A leading byte-order mark is ignored.
//
// Field choices the contract leaves open:
//   - Instruction.args is trimmed. For ONBUILD it is the whole inner
//     instruction text (keyword included); flags are ONBUILD's own; form,
//     argv and commands are null.
//   - StageFrom.raw is the image or stage reference as written, without
//     flags and without `AS name`; StageFrom.rawLine is the FROM verbatim. Pre-FROM ARG defaults are substituted into
//     it before image/tag/digest are read; a variable with no default leaves
//     the reference unexpanded (FROM_ARG_UNRESOLVED). Stage names compare
//     case-insensitively, as in BuildKit; Stage.name keeps the written case.
//   - Stage.lineEnd is the last line of the stage's last instruction.
//   - Non-ARG instructions before the first FROM, and unknown keywords, are
//     reported and left out of `instructions`.
//   - producesLayer (RUN, COPY, ADD, WORKDIR) is a static expectation only;
//     align lets the history decide.
//   - Instruction.shell is the SHELL in effect: the stage's last valid SHELL
//     so far (for a SHELL instruction, its own value), inherited through
//     `FROM <stage>`, else /bin/sh -c. A base image's own SHELL is unknown and
//     not assumed. Each instruction gets its own copy.
//
// Shell splitting assumes a POSIX shell. Giving up sets
// commands:null (the RUN is one unit) with a SHELL_SPLIT_UNCERTAIN warning,
// never an error. It gives up on these constructs: if, case … esac
// (also inside a substitution), for, while, until, select, function and
// name() definitions, subshells, `{ }` groups, a background `&`,
// `<( )`/`>( )`, a `$( )` or backtick substitution containing an unquoted
// `&&`, `||`, `;` or `|`, unterminated quotes or substitutions, a stage SHELL
// that is not a POSIX shell (bash, sh, ash, dash, zsh, ksh, mksh), and a
// heredoc script whose shebang is not one. `$(( ))` is arithmetic, not a
// substitution. `[[ … ]]` is kept as one span. Shell comments are left out of
// ShellCommand.text. Heredoc RUN: the body is split on newlines only (a
// backslash-newline does not split) when the command line is just the
// heredoc marker, or a POSIX shell reading it (`RUN bash -e <<EOF`); any
// other command line (`RUN cat <<EOF >f`) is split itself and the body is
// data.
//
// ParseIssue { code, severity, message, line, raw } codes:
//   warn:  SHELL_SPLIT_UNCERTAIN, EMPTY_CONTINUATION_LINE, CONTINUATION_AT_EOF,
//          FROM_ARG_UNRESOLVED, FLAG_REPEATED_BARE
//   error: UNKNOWN_INSTRUCTION, INSTRUCTION_BEFORE_FROM, NO_FROM,
//          MISSING_ARGUMENTS, DIRECTIVE_DUPLICATE, ESCAPE_INVALID,
//          HEREDOC_UNTERMINATED, HEREDOC_INVALID, JSON_NOT_STRING_ARRAY,
//          SHELL_NOT_JSON, FROM_INVALID, STAGE_NAME_INVALID,
//          STAGE_NAME_DUPLICATE, ONBUILD_INVALID, EMPTY_COMMAND (an operator with no
//          command on one side, `a && ; b`: the commands are still split, the
//          next one following the last operator written)

import { WarningCode } from './errors.js';

const KEYWORDS = new Set(['FROM', 'RUN', 'COPY', 'ADD', 'ENV', 'ARG', 'WORKDIR', 'USER', 'CMD',
  'ENTRYPOINT', 'EXPOSE', 'VOLUME', 'LABEL', 'SHELL', 'STOPSIGNAL', 'HEALTHCHECK', 'ONBUILD', 'MAINTAINER']);
const LAYER_KEYWORDS = new Set(['RUN', 'COPY', 'ADD', 'WORKDIR']);
const FORM_KEYWORDS = new Set(['RUN', 'CMD', 'ENTRYPOINT']);
const HEREDOC_KEYWORDS = new Set(['RUN', 'COPY', 'ADD']);
const ARGS_OPTIONAL = new Set(['CMD', 'ENTRYPOINT']);
const ONBUILD_FORBIDDEN = new Set(['ONBUILD', 'FROM', 'MAINTAINER']);

// The value's trailing blanks are trimmed in code (directiveMatch): `(.+?)[ \t]*$` backtracks
// quadratically on a long run of blanks.
const DIRECTIVE = /^#[ \t]*([a-zA-Z][a-zA-Z0-9]*)[ \t]*=[ \t]*(.+)$/;
const KNOWN_DIRECTIVES = new Set(['escape', 'syntax', 'check']);
const HEREDOC_WORD = /^(\d*)<<(-?)([^<]*)$/;
const STAGE_NAME = /^[a-z][a-z0-9-_.]*$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const DEFAULT_SHELL = Object.freeze(['/bin/sh', '-c']);
const POSIX_SHELLS = new Set(['sh', 'bash', 'ash', 'dash', 'zsh', 'ksh', 'mksh']);
const SPLIT_BAIL_WORDS = new Set(['if', 'case', 'for', 'while', 'until', 'function', 'select',
  'then', 'else', 'elif', 'fi', 'do', 'done', 'esac', '{', '}']);
const PROGRAM_NULL_WORDS = new Set(['!', 'time', 'coproc', '[[']);

/**
 * The shell splits of one parse, for the next parse of nearly the same text (the verification of
 * each edit parses the whole edited file). A split depends on the script alone, so a parse with
 * this cache gives what one without it gives. It holds what the last parse used and nothing else.
 */
export class SplitCache {
  constructor() {
    this.last = new Map();
    this.now = new Map();
  }

  split(script, byLine) {
    const key = `${byLine ? 'l' : 'o'}${script}`;
    const found = this.now.get(key) ?? this.last.get(key) ?? splitCommands(script, byLine);
    this.now.set(key, found);
    return found;
  }

  /** Ends a parse: what it did not use is dropped. */
  turn() {
    this.last = this.now;
    this.now = new Map();
  }
}

/**
 * @param {string} text
 * @param {SplitCache|null} [splits]  splits kept from an earlier parse
 * @returns {import('./types.js').DockerfileModel}
 */
export function parseDockerfile(text, splits = null) {
  const src = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = src === '' ? [] : src.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  if (src.endsWith('\n')) lines.pop();

  const p = new Parser(text, lines, splits);
  p.readDirectives();
  p.readInstructions();
  splits?.turn();
  return p.finish();
}

class Parser {
  constructor(text, lines, splits) {
    this.text = text;
    this.splits = splits;
    this.lines = lines;
    this.escapeChar = null;
    this.escape = '\\';
    this.issues = [];
    this.instructions = [];
    this.stages = [];
    this.stageByName = new Map();
    /** pre-FROM ARG name → default value, or null when it has none */
    this.metaArgs = new Map();
    this.stageShells = [];
  }

  /** @param {string|null} raw  verbatim text of the instruction or line concerned */
  issue(code, severity, line, message, raw, extra) {
    this.issues.push({ code, severity, message, line, raw, ...extra });
  }

  readDirectives() {
    const seen = new Set();
    for (let n = 0; n < this.lines.length; n++) {
      const m = directiveMatch(this.lines[n].replace(/^\s+/, ''));
      if (!m) return;
      const key = m[1].toLowerCase();
      if (!KNOWN_DIRECTIVES.has(key)) return;
      if (seen.has(key)) {
        this.issue('DIRECTIVE_DUPLICATE', 'error', n + 1,
          `Only one "${key}" parser directive may be used; this one is ignored.`, this.lines[n]);
        continue;
      }
      seen.add(key);
      if (key !== 'escape') continue;
      if (m[2] === '\\' || m[2] === '`') {
        this.escapeChar = m[2];
        this.escape = m[2];
      } else {
        this.issue('ESCAPE_INVALID', 'error', n + 1,
          `The escape directive must be \\ or \`, not ${JSON.stringify(m[2])}; using \\.`, this.lines[n]);
      }
    }
  }

  readInstructions() {
    const { lines } = this;
    const cont = new RegExp(`${this.escape === '\\' ? '\\\\' : '`'}[ \\t]*$`);
    const trimCont = (s) => {
      const m = cont.exec(s);
      return m ? { piece: s.slice(0, m.index), more: true } : { piece: s, more: false };
    };
    let n = 0;
    while (n < lines.length) {
      const lineStart = n + 1;
      const first = lines[n++].replace(/^\s+/, '');
      if (first.startsWith('#')) continue;
      let { piece: line, more } = trimCont(first);
      if (!more && line === '') continue;
      let emptyContinuation = 0;
      while (more && n < lines.length) {
        const next = lines[n++];
        const lead = next.replace(/^\s+/, '');
        if (lead.startsWith('#')) continue;
        if (lead === '') {
          emptyContinuation = emptyContinuation || n;
          continue;
        }
        const t = trimCont(next);
        line += t.piece;
        more = t.more;
      }
      if (emptyContinuation) {
        this.issue('EMPTY_CONTINUATION_LINE', 'warn', emptyContinuation,
          'An empty line inside a continuation is skipped; newer BuildKit versions reject it.',
          lines[emptyContinuation - 1]);
      }
      if (more) {
        this.issue('CONTINUATION_AT_EOF', 'warn', n, 'The file ends inside a line continuation.',
          lines.slice(lineStart - 1, n).join('\n'));
      }
      if (line.trim() === '') continue;
      n = this.addInstruction(line, lineStart, n);
    }
  }

  /** @returns {number} index of the next unread line */
  addInstruction(line, lineStart, next) {
    const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(line.trim());
    const keyword = m[1].toUpperCase();
    const { rest, words } = extractBuilderFlags(m[2] ?? '');
    const args = rest.trim();
    const flags = {};
    const bare = new Set();
    for (const w of words) {
      const eq = w.indexOf('=');
      if (eq < 0) {
        bare.add(w.slice(2));
        if (!(w.slice(2) in flags)) flags[w.slice(2)] = true;
        continue;
      }
      const name = w.slice(2, eq);
      const value = w.slice(eq + 1);
      flags[name] = typeof flags[name] === 'string' ? `${flags[name]}\n${value}` : value;
    }
    const droppedBare = [...bare].filter((name) => typeof flags[name] === 'string');

    let innerKeyword = null;
    if (keyword === 'ONBUILD') innerKeyword = (/^\S+/.exec(args)?.[0] ?? '').toUpperCase();

    const heredocs = [];
    const heredocProblems = [];
    if (HEREDOC_KEYWORDS.has(keyword) || HEREDOC_KEYWORDS.has(innerKeyword)) {
      next = this.readHeredocs(line, lineStart, next, heredocs, heredocProblems);
    }
    const lineEnd = next;
    const raw = this.lines.slice(lineStart - 1, lineEnd).join('\n');
    const problem = (code, severity, message) => this.issue(code, severity, lineStart, message, raw);

    if (!KEYWORDS.has(keyword)) {
      problem('UNKNOWN_INSTRUCTION', 'error', `Unknown instruction ${m[1]}; it is ignored.`);
      return next;
    }
    if (keyword !== 'FROM' && keyword !== 'ARG' && this.stages.length === 0) {
      problem('INSTRUCTION_BEFORE_FROM', 'error', `${keyword} appears before the first FROM and is ignored.`);
      return next;
    }
    for (const [code, message] of heredocProblems) problem(code, 'error', message);
    for (const name of droppedBare) {
      problem('FLAG_REPEATED_BARE', 'warn',
        `--${name} is given both with and without a value; the occurrence without a value is ignored.`);
    }
    if (args === '' && heredocs.length === 0 && !ARGS_OPTIONAL.has(keyword)) {
      problem('MISSING_ARGUMENTS', 'error', `${keyword} requires at least one argument.`);
    }

    const ins = {
      index: this.instructions.length,
      stage: null,
      keyword,
      raw,
      args,
      flags,
      heredocs,
      form: null,
      argv: null,
      commands: null,
      shell: null,
      lineStart,
      lineEnd,
      producesLayer: LAYER_KEYWORDS.has(keyword),
    };

    if (keyword === 'FROM') this.startStage(ins);
    const stage = this.stages.length - 1;
    if (stage >= 0) {
      ins.stage = stage;
      this.stages[stage].instructions.push(ins.index);
      this.stages[stage].lineEnd = lineEnd;
    }
    this.instructions.push(ins);

    if (FORM_KEYWORDS.has(keyword)) this.setForm(ins);
    if (keyword === 'ARG' && stage < 0) this.addMetaArgs(args);
    if (keyword === 'SHELL') {
      const argv = parseJsonArray(args);
      if (argv && argv.length > 0) this.stageShells[stage] = argv;
      else problem('SHELL_NOT_JSON', 'error', 'SHELL requires a non-empty JSON array of strings.');
    }
    ins.shell = [...(stage >= 0 ? this.stageShells[stage] : DEFAULT_SHELL)];
    if (keyword === 'ONBUILD' && args !== '') {
      if (!KEYWORDS.has(innerKeyword) || ONBUILD_FORBIDDEN.has(innerKeyword)) {
        problem('ONBUILD_INVALID', 'error', `ONBUILD cannot run ${innerKeyword || 'nothing'}.`);
      }
    }
    if (keyword === 'RUN' && ins.form === 'shell') this.splitRun(ins);
    return next;
  }

  readHeredocs(line, lineStart, next, out, problems) {
    const { lines } = this;
    if (!line.includes('<<')) return next;
    for (const word of rawWords(line)) {
      const m = HEREDOC_WORD.exec(word);
      if (!m || m[3] === '') continue;
      const words = rawWords(m[3]);
      const name = words.length === 1 ? dequote(words[0]) : null;
      if (name === null || name === '') {
        problems.push(['HEREDOC_INVALID', `Cannot read the heredoc delimiter in ${JSON.stringify(word)}.`]);
        continue;
      }
      const chomp = m[2] === '-';
      const bodyStart = next + 1;
      let body = '';
      let terminated = false;
      while (next < lines.length) {
        const l = lines[next++];
        if ((chomp ? l.replace(/^\t+/, '') : l) === name) {
          terminated = true;
          break;
        }
        body += `${chomp ? l.replace(/^\t+/, '') : l}\n`;
      }
      if (!terminated) {
        problems.push(['HEREDOC_UNTERMINATED', `Heredoc ${name} has no terminating line; it runs to the end of the file.`]);
      }
      const bodyEnd = terminated ? next - 1 : next;
      out.push({
        delimiter: name,
        body,
        bodyRange: bodyEnd >= bodyStart ? { start: bodyStart, end: bodyEnd } : null,
        instructionRange: { start: lineStart, end: next },
      });
    }
    return next;
  }

  startStage(ins) {
    const words = ins.args.split(/\s+/).filter(Boolean);
    let name = null;
    if (words.length === 3 && words[1].toLowerCase() === 'as') {
      name = words[2];
    } else if (words.length !== 1) {
      this.issue('FROM_INVALID', 'error', ins.lineStart, 'FROM takes an image reference and an optional "AS name".', ins.raw);
    }
    const ref = words[0] ?? '';
    const platform = typeof ins.flags.platform === 'string' ? ins.flags.platform : null;
    const from = { raw: ref, rawLine: ins.raw, image: null, tag: null, digest: null, stageRef: null, platform };

    let resolved = ref;
    if (ref.includes('$')) {
      const { value, unresolved } = expandVars(ref, this.metaArgs);
      if (unresolved.length > 0) {
        this.issue('FROM_ARG_UNRESOLVED', 'warn', ins.lineStart,
          `FROM uses ${unresolved.join(', ')} with no default value; the reference is left unexpanded.`, ins.raw);
      } else {
        resolved = value;
      }
    }
    const lower = resolved.toLowerCase();
    const earlier = this.stageByName.get(lower) ?? -1;
    if (earlier >= 0) {
      from.stageRef = earlier;
    } else {
      Object.assign(from, splitImageRef(resolved));
    }

    if (name !== null) {
      if (!STAGE_NAME.test(name.toLowerCase())) {
        this.issue('STAGE_NAME_INVALID', 'error', ins.lineStart, `Invalid stage name ${JSON.stringify(name)}.`, ins.raw);
      }
      if (this.stageByName.has(name.toLowerCase())) {
        this.issue('STAGE_NAME_DUPLICATE', 'error', ins.lineStart, `Stage name ${JSON.stringify(name)} is already used.`, ins.raw);
      }
    }

    const index = this.stages.length;
    // The first stage of a name keeps it, as when the names were searched in order.
    if (name !== null && !this.stageByName.has(name.toLowerCase())) this.stageByName.set(name.toLowerCase(), index);
    this.stages.push({
      index,
      name,
      from,
      instructions: [],
      lineStart: ins.lineStart,
      lineEnd: ins.lineEnd,
      isFinal: false,
    });
    this.stageShells[index] = from.stageRef !== null ? this.stageShells[from.stageRef] : DEFAULT_SHELL;
  }

  setForm(ins) {
    const argv = parseJsonArray(ins.args);
    if (argv) {
      ins.form = 'exec';
      ins.argv = argv;
      return;
    }
    if (argv === false) {
      this.issue('JSON_NOT_STRING_ARRAY', 'error', ins.lineStart,
        `${ins.keyword} JSON form must be an array of strings; treated as shell form.`, ins.raw);
    }
    ins.form = 'shell';
  }

  addMetaArgs(args) {
    for (const word of rawWords(args)) {
      const eq = word.indexOf('=');
      const name = eq < 0 ? word : word.slice(0, eq);
      const value = eq < 0 ? null : expandVars(dequote(word.slice(eq + 1)) ?? '', this.metaArgs).value;
      this.metaArgs.set(name, value);
    }
  }

  splitRun(ins) {
    const uncertain = (why) => {
      ins.commands = null;
      this.issue(WarningCode.SHELL_SPLIT_UNCERTAIN, 'warn', ins.lineStart,
        `Commands not split because of ${why}; the RUN is treated as one unit.`, ins.raw, { construct: why });
    };
    const shell = this.stageShells[ins.stage];
    const shellName = basename(shell[0]);
    if (!POSIX_SHELLS.has(shellName)) {
      uncertain(`SHELL ${JSON.stringify(shell)} is not a POSIX shell`);
      return;
    }

    let script = ins.args;
    let byLine = false;
    if (ins.heredocs.length > 0) {
      const words = rawWords(ins.args);
      const markers = words.filter((w) => HEREDOC_WORD.test(w) && !w.endsWith('<<') && !w.endsWith('<<-'));
      const plain = words.filter((w) => !markers.includes(w));
      const readsScript = plain.length === 0
        || (POSIX_SHELLS.has(basename(dequote(plain[0]) ?? ''))
          && plain.slice(1).every((w) => /^-[a-zA-Z]+$/.test(w) && !w.includes('c')));
      if (readsScript) {
        if (ins.heredocs.length !== 1) {
          uncertain('more than one heredoc script');
          return;
        }
        script = ins.heredocs[0].body;
        byLine = true;
        const shebang = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(script);
        if (shebang) {
          const interp = basename(shebang[1]) === 'env' ? basename(shebang[2] ?? '') : basename(shebang[1]);
          if (!POSIX_SHELLS.has(interp)) {
            uncertain(`the heredoc script runs under ${interp || 'an unknown interpreter'}`);
            return;
          }
        }
      }
    }

    const result = this.splits === null ? splitCommands(script, byLine) : this.splits.split(script, byLine);
    if (result.bail) {
      uncertain(result.bail);
      return;
    }
    if (result.empty) {
      this.issue('EMPTY_COMMAND', 'error', ins.lineStart,
        'An operator (&&, ||, ;) has no command on one side; the shell refuses this RUN and the build fails.', ins.raw);
    }
    ins.commands = result.commands.map((c, index) => ({
      index,
      text: c.text,
      joiner: index === 0 ? null : c.joiner,
      program: c.program,
    }));
  }

  finish() {
    if (this.stages.length === 0) {
      this.issue('NO_FROM', 'error', Math.max(this.lines.length, 1), 'The Dockerfile has no FROM instruction.', null);
    } else {
      this.stages[this.stages.length - 1].isFinal = true;
    }
    this.issues.sort((a, b) => a.line - b.line);
    return {
      text: this.text,
      lineCount: this.lines.length,
      stages: this.stages,
      instructions: this.instructions,
      escapeChar: this.escapeChar,
      issues: this.issues,
    };
  }
}

// ---------------------------------------------------------------- words

/** BuildKit's extractBuilderFlags: leading `--flag` words, quotes removed. */
function extractBuilderFlags(line) {
  const words = [];
  let phase = 'spaces';
  let word = '';
  let quote = '';
  let blankOk = false;
  for (let pos = 0; pos <= line.length; pos++) {
    let ch = pos < line.length ? line[pos] : '';
    if (phase === 'spaces') {
      if (pos === line.length) break;
      if (/\s/.test(ch)) continue;
      if (ch !== '-' || pos + 1 === line.length || line[pos + 1] !== '-') {
        return { rest: line.slice(pos), words };
      }
      phase = 'word';
    }
    if (pos === line.length) {
      if (word !== '--' && (blankOk || word.length > 0)) words.push(word);
      break;
    }
    if (phase === 'word') {
      if (/\s/.test(ch)) {
        phase = 'spaces';
        if (word === '--') return { rest: line.slice(pos), words };
        if (blankOk || word.length > 0) words.push(word);
        word = '';
        blankOk = false;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        blankOk = true;
        phase = 'quote';
        continue;
      }
      if (ch === '\\') {
        if (pos + 1 === line.length) continue;
        ch = line[++pos];
      }
      word += ch;
      continue;
    }
    // phase === 'quote'
    if (ch === quote) {
      phase = 'word';
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      if (pos + 1 === line.length) {
        phase = 'word';
        continue;
      }
      ch = line[++pos];
    }
    word += ch;
  }
  return { rest: '', words };
}

/** Whitespace-separated shell words with quotes and backslashes kept as written. */
function rawWords(s) {
  const words = [];
  let word = '';
  let inWord = false;
  let quote = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      word += ch;
      if (ch === quote) quote = '';
      else if (ch === '\\' && quote === '"' && i + 1 < s.length) word += s[++i];
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
      continue;
    }
    inWord = true;
    word += ch;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '\\' && i + 1 < s.length) word += s[++i];
  }
  if (inWord) words.push(word);
  return words;
}

/** Shell quote removal on one word; null when a quote is unterminated. */
function dequote(word) {
  let out = '';
  for (let i = 0; i < word.length; i++) {
    const ch = word[i];
    if (ch === "'") {
      const end = word.indexOf("'", i + 1);
      if (end < 0) return null;
      out += word.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < word.length && word[j] !== '"'; j++) {
        if (word[j] === '\\' && '"\\$`'.includes(word[j + 1] ?? '')) j++;
        out += word[j];
      }
      if (j >= word.length) return null;
      i = j;
    } else if (ch === '\\') {
      if (i + 1 < word.length) out += word[++i];
    } else {
      out += ch;
    }
  }
  return out;
}

/** Array of strings → it; `[`-prefixed valid JSON of another shape → false; otherwise null. */
function parseJsonArray(args) {
  if (!args.startsWith('[')) return null;
  let v;
  try {
    v = JSON.parse(args);
  } catch {
    return null;
  }
  if (!Array.isArray(v)) return null;
  return v.every((x) => typeof x === 'string') ? v : false;
}

/** DIRECTIVE match as [whole, key, value] with the value's trailing blanks removed, or null. */
function directiveMatch(line) {
  const m = DIRECTIVE.exec(line);
  if (!m) return null;
  const v = m[2];
  let end = v.length;
  while (end > 1 && (v[end - 1] === ' ' || v[end - 1] === '\t')) end--;
  return [m[0], m[1], v.slice(0, end)];
}

const EXPANSION_MAX = 65536;
const BRACED_OR_BARE_VAR = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+])([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const BARE_VAR = /\$([A-Za-z_][A-Za-z0-9_]*)/g;

/** $X, ${X}, ${X:-w}, ${X-w}, ${X:+w}, ${X+w} against ARG defaults. */
function expandVars(s, vars) {
  const unresolved = [];
  // ARG A=x, ARG B=${A}${A}, ARG C=${B}${B} … doubles with every line: past EXPANSION_MAX
  // characters a value counts as having no default.
  let room = EXPANSION_MAX;
  const within = (text) => {
    room -= text.length;
    return room >= 0 ? text : '';
  };
  const substitute = (braced, op, word, bare) => {
    const name = braced ?? bare;
    const v = vars.get(name) ?? null;
    if (!op) {
      if (v === null) unresolved.push(name);
      return within(v ?? '');
    }
    const set = v !== null && (op[0] !== ':' || v !== '');
    if (op.endsWith('-')) return within(set ? v : word);
    return within(set ? word : '');
  };
  // A `${…` can only match up to a `}` after it, so only text up to the last `}` can hold a
  // braced form. Past it only a bare `$name` can match; trying the braced form there rescans
  // `[^}]*` to the end of the line from every `${A:-`, which is quadratic on a long line.
  const cut = s.lastIndexOf('}') + 1;
  const value = s.slice(0, cut).replace(BRACED_OR_BARE_VAR, (_, braced, op, word, bare) => substitute(braced, op, word, bare))
    + s.slice(cut).replace(BARE_VAR, (_, bare) => substitute(undefined, undefined, undefined, bare));
  if (room < 0 || value.length > EXPANSION_MAX) return { value: null, unresolved: ['a value too long to expand'] };
  return { value, unresolved };
}

/** 'registry:5000/ns/img:tag@sha256:…' → image / tag / digest. */
function splitImageRef(ref) {
  let rest = ref;
  let digest = null;
  const at = rest.indexOf('@');
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  let tag = null;
  const colon = rest.lastIndexOf(':');
  if (colon > rest.lastIndexOf('/')) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  return { image: rest, tag, digest };
}

function basename(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

function programOf(text) {
  const first = rawWords(text)[0];
  if (first === undefined || ASSIGNMENT.test(first) || PROGRAM_NULL_WORDS.has(first)) return null;
  if (/^\d*[<>]/.test(first)) return null;
  return dequote(first);
}

// ---------------------------------------------------------------- shell split

const WORD_AHEAD = /[^\s;&|()<>'"`\\$]+/y;

const SUBSTITUTION_WORD_START = /[\s;&|()`]/;
// `case WORD in`: a plain word "case" (e.g. `echo case`) is not the construct.
const CASE_START = /^case\s+\S+\s+in(?=[\s;)`]|$)/;

/** splitShell with the program of each command. */
function splitCommands(script, byLine) {
  const result = splitShell(script, byLine);
  if (!result.bail) for (const c of result.commands) c.program = programOf(c.text);
  return result;
}

/**
 * Splits a POSIX shell script into commands.
 * byLine: split on newlines only (heredoc script); otherwise also on && || ;.
 * @returns {{ commands: { text: string, joiner: string|null }[], bail: string|null, empty?: boolean }}
 *   `empty`: an operator has no command on one side (EMPTY_COMMAND)
 */
function splitShell(src, byLine) {
  const commands = [];
  const stack = [];
  let pieces = '';
  let pieceStart = 0;
  let joiner = null;
  let cmdPos = true;
  let afterOp = false;
  // An operator with no command before it (`; a`, `a && ; b`, `a ; ; b`) or after it (`a &&` at
  // the end): the shell refuses the script.
  let empty = false;
  // Where the last escaped character is: an escaped blank or operator is part of a word.
  let escaped = -2;
  // Where the last line continuation ended (its newline), and whether a word could start at its backslash.
  let joined = -2;
  let joined2 = -2;
  let joinedStart = true;

  const emit = (end, nextJoiner) => {
    const text = (pieces + src.slice(pieceStart, end)).trim();
    if (text !== '') {
      commands.push({ text, joiner });
      joiner = nextJoiner;
    } else if (nextJoiner === null ? joiner === '&&' || joiner === '||' : nextJoiner !== '\n') {
      empty = true;
      // The operator the next command follows is the last one written.
      if (nextJoiner !== null) joiner = nextJoiner;
    }
    pieces = '';
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const top = stack.length === 0 ? null : stack[stack.length - 1];
    // $'…' is a quote of its own in bash, zsh and ksh (\' does not end it), and a plain one after a $
    // in dash: what it hides depends on the shell.
    if (ch === '$' && src[i + 1] === "'" && top !== "'" && top !== '"') return { commands, bail: "an ANSI-C quote ($'…')" };

    if (top === "'") {
      if (ch === "'") stack.pop();
      continue;
    }
    if (top === '"') {
      if (ch === '\\') i++;
      else if (ch === '"') stack.pop();
      else if (ch === '`' && stack[stack.length - 2] === '`') stack.length -= 2;
      else if (ch === '`') stack.push('`');
      else i += openExpansion(src, i, stack);
      continue;
    }
    if (top === '${') {
      if (ch === '\\') i++;
      else if (ch === "'" || ch === '"' || ch === '`') stack.push(ch);
      else if (ch === '}') stack.pop();
      else i += openExpansion(src, i, stack);
      continue;
    }
    if (top === '$((' || top === '((') {
      // Arithmetic: operators here are not command separators.
      if (ch === '(') stack.push('((');
      else if (ch === ')') {
        if (top === '$((' && src[i + 1] === ')') i++;
        stack.pop();
      } else if (ch === '`' || ch === '"' || ch === "'") stack.push(ch);
      else i += openExpansion(src, i, stack);
      continue;
    }
    if (top === '$(' || top === '(' || top === '`') {
      // Inside a command substitution.
      if (ch === '\\') i++;
      else if (ch === "'" || ch === '"') stack.push(ch);
      else if (ch === '`') {
        if (top === '`') stack.pop();
        else stack.push('`');
      } else if (ch === '(') stack.push('(');
      else if (ch === ')') {
        if (top !== '`') stack.pop();
      } else if (ch === ';' || ch === '|' || (ch === '&' && src[i + 1] === '&')) {
        const op = ch === ';' ? ';' : src[i + 1] === ch ? ch + ch : ch;
        return { commands, bail: `a command substitution containing "${op}"` };
      } else if (ch === '$') {
        i += openExpansion(src, i, stack);
      } else if (i > 0 && SUBSTITUTION_WORD_START.test(src[i - 1])) {
        if (CASE_START.test(src.slice(i, i + 256))) return { commands, bail: 'the shell construct "case"' };
      }
      continue;
    }

    // Top level, or inside [[ ]] (which never splits).
    const inTest = top === '[[';
    if (ch === ' ' || ch === '\t') continue;
    if (ch === '\\') {
      if (src[i + 1] === '\n') {
        i++;
        // A line continuation joins the lines: what follows it starts a word only where the backslash would
        // have (`a\\\n#b` is `a#b`, `a \\\n#b` a comment).
        joined = i;
        joinedStart = i - 1 === 0 || (escaped !== i - 2 && (joined2 === i - 2 ? joinedStart : /[\s;&|(]/.test(src[i - 2])));
        joined2 = i;
        continue;
      }
      i++;
      escaped = i;
      cmdPos = false;
      afterOp = false;
      continue;
    }
    if (ch === '\n') {
      if (inTest) return { commands, bail: 'a newline inside [[ ]]' };
      if (!afterOp) {
        emit(i, '\n');
        pieceStart = i + 1;
        cmdPos = true;
      }
      continue;
    }
    // Not after `)`: what ends with one here is a substitution, and `$(a)#b` is one word.
    const wordStart = i === 0 || (joined === i - 1 ? joinedStart : escaped !== i - 1 && /[\s;&|(]/.test(src[i - 1]));
    if (ch === '#' && wordStart) {
      const end = src.indexOf('\n', i);
      pieces += src.slice(pieceStart, i);
      i = (end < 0 ? src.length : end) - 1;
      pieceStart = i + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      stack.push(ch);
      cmdPos = false;
      afterOp = false;
      continue;
    }
    if (ch === '$' && (src[i + 1] === '(' || src[i + 1] === '{')) {
      i += openExpansion(src, i, stack);
      cmdPos = false;
      afterOp = false;
      continue;
    }
    if (ch === '(' || ch === ')') {
      if (inTest) continue;
      if (ch === '(' && (src[i - 1] === '<' || src[i - 1] === '>')) return { commands, bail: 'process substitution' };
      if (ch === '(' && cmdPos) return { commands, bail: 'a subshell ( )' };
      return { commands, bail: ch === '(' ? 'a function definition or unquoted (' : 'an unquoted )' };
    }
    if (ch === ';') {
      if (src[i + 1] === ';') return { commands, bail: 'a case branch (;;)' };
      if (inTest) return { commands, bail: 'a ; inside [[ ]]' };
      if (!byLine) {
        emit(i, ';');
        pieceStart = i + 1;
      }
      cmdPos = true;
      afterOp = false;
      continue;
    }
    if (ch === '&' || ch === '|') {
      const op2 = src[i + 1] === ch;
      if (inTest) {
        if (op2) i++;
        continue;
      }
      if (op2) {
        if (!byLine) {
          emit(i, ch + ch);
          pieceStart = i + 2;
        }
        i++;
        cmdPos = true;
        afterOp = true;
        continue;
      }
      if (ch === '|') {
        if (src[i + 1] === '&') i++;
        cmdPos = true;
        afterOp = true;
        continue;
      }
      // A single &: redirection (>&, <&, &>) or a background job.
      if (src[i - 1] === '>' || src[i - 1] === '<') continue;
      if (src[i + 1] === '>') {
        i++;
        continue;
      }
      return { commands, bail: 'a background job (&)' };
    }
    if (ch === '<' || ch === '>') {
      afterOp = false;
      cmdPos = false;
      continue;
    }

    // A word character.
    afterOp = false;
    if (wordStart) {
      WORD_AHEAD.lastIndex = i;
      const word = WORD_AHEAD.exec(src)?.[0] ?? '';
      const nextCh = src[i + word.length];
      const whole = nextCh === undefined || /[\s;&|()<>]/.test(nextCh);
      if (inTest) {
        if (word === ']]' && whole) stack.pop();
      } else if (cmdPos && whole) {
        if (SPLIT_BAIL_WORDS.has(word)) return { commands, bail: `the shell construct "${word}"` };
        if (word === '[[') stack.push('[[');
        if (word === '!' || word === 'time') {
          i += word.length - 1;
          continue;
        }
      }
      if (!(cmdPos && ASSIGNMENT.test(src.slice(i, i + word.length + 1)))) cmdPos = false;
      i += Math.max(word.length, 1) - 1;
      continue;
    }
  }

  if (stack.length > 0) {
    return { commands, bail: stack[stack.length - 1] === '[[' ? 'an unterminated [[' : 'an unterminated quote or substitution' };
  }
  emit(src.length, null);
  return { commands, bail: null, empty };
}

/**
 * At src[i] === '$': pushes '$((' , '$(' or '${' when one opens here.
 * @returns {number} extra characters consumed beyond src[i]
 */
function openExpansion(src, i, stack) {
  if (src[i] !== '$') return 0;
  if (src.startsWith('$((', i)) {
    stack.push('$((');
    return 2;
  }
  if (src[i + 1] === '(' || src[i + 1] === '{') {
    stack.push(`$${src[i + 1]}`);
    return 1;
  }
  return 0;
}
