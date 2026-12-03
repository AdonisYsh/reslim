// shell-words.js — shell words of RUN commands, as attribute reads them. Pure string functions shared by attribute, junk and the
// rules; no image or size knowledge.
//
//   tokenize(text, { pseudo })  → segments of words and redirect targets
//   analyzeSegment(seg, pseudo) → leading assignments, wrappers, program, args
//   runSegments(ins)            → every command (or pseudo-segment) of a RUN
//   parseArgs(words, spec)      → options and operands
//   installCommand(an)          → the install command a segment is, or null
//   aptNorm(an), aptEventNorm(commandLine), aptSubcommand(...)  → apt history matching
//   expandWord(word, lookup, from) → the word with variables replaced, or null
//
// A word is { chunks: [{ text, mode }], text }: `mode` is 'plain' (unquoted),
// 'double' (inside "…") or 'single' (inside '…', or a backslash-escaped
// character). `text` is the dequoted concatenation. Command substitutions
// `$( )`, backticks and `${…}` are kept verbatim in their chunk, so a word
// holding one is unresolvable.
//
// Tokenizing (POSIX quoting): unquoted blanks end a word; `\` escapes the next
// character, `\`+newline disappears; `#` at the start of a word starts a
// comment. Unquoted `|` ends a pipeline segment. Redirections `>`, `>>`, `>|`,
// `&>`, `&>>` record their target word; `<`, `<<`, `<<-`, `<<<`, `<>`, `<&`,
// `>&` consume their word and record nothing. A word of digits directly
// before `>`/`<` is a file-descriptor number and is dropped. In pseudo mode
// (the text of a RUN whose splitter gave up) `&&`, `||`, `;`, `&`, `(`, `)`,
// `{`, `}` and newline also end a segment, attached or not, and the shell
// keywords at the start of a segment are dropped.

const PSEUDO_KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'in',
  'case', 'esac', '!']);
const WRAPPERS = new Set(['sudo', 'env', 'nice', 'nohup', 'time']);
const WRAPPER_VALUED = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T']),
  nice: new Set(['-n']),
  env: new Set(['-u', '-C', '-S']),
  nohup: new Set(),
  time: new Set(['-f', '-o']),
};
const OUTPUT_OPS = new Set(['>', '>>', '>|', '&>', '&>>']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export const APT_PROGRAMS = new Set(['apt-get', 'apt', 'aptitude']);
const APT_SUBS = new Set(['install', 'upgrade', 'dist-upgrade', 'full-upgrade', 'reinstall', 'build-dep']);
const APT_SPEC = { short: 'oct', long: ['option', 'config-file', 'target-release', 'default-release'] };
const APK_SUBS = new Set(['add', 'upgrade', 'fix']);
const APK_SPEC = {
  short: 'Xpt',
  long: ['repository', 'root', 'virtual', 'arch', 'cache-dir', 'keys-dir', 'repositories-file', 'cache-max-age',
    'timeout', 'wait'],
};
const PIP_SPEC = {
  short: 'rceiftdC',
  long: ['requirement', 'constraint', 'editable', 'index-url', 'extra-index-url', 'find-links', 'target', 'prefix',
    'root', 'src', 'upgrade-strategy', 'platform', 'python-version', 'implementation', 'abi', 'no-binary',
    'only-binary', 'progress-bar', 'trusted-host', 'cache-dir', 'log', 'proxy', 'retries', 'timeout',
    'exists-action', 'cert', 'client-cert', 'report', 'config-settings', 'global-option', 'use-feature', 'python',
    'dest', 'root-user-action', 'build-dir', 'install-option'],
};
const NPM_SUBS = new Set(['install', 'ci', 'i', 'add']);
const NPM_SPEC = {
  short: 'w',
  long: ['prefix', 'registry', 'cache', 'omit', 'include', 'workspace', 'userconfig', 'loglevel', 'tag',
    'save-prefix', 'location'],
};
const PNPM_SUBS = new Set(['install', 'add', 'i']);

// ---------------------------------------------------------------- tokenizer

/**
 * @param {string} text
 * @param {{ pseudo?: boolean }} [opts]
 * @returns {{ words: Word[], redirects: { op: string, word: Word }[] }[]}
 */
export function tokenize(text, { pseudo = false } = {}) {
  const segments = [];
  let seg = { words: [], redirects: [] };
  let chunks = null;
  let pending = null;
  const n = text.length;
  let i = 0;

  const add = (t, mode) => {
    chunks ??= [];
    const last = chunks[chunks.length - 1];
    if (last && last.mode === mode) last.text += t;
    else chunks.push({ text: t, mode });
  };
  const endWord = () => {
    if (chunks === null) return;
    const word = makeWord(chunks);
    chunks = null;
    if (pending !== null) {
      if (OUTPUT_OPS.has(pending)) seg.redirects.push({ op: pending, word });
      pending = null;
    } else {
      seg.words.push(word);
    }
  };
  const endSegment = () => {
    endWord();
    pending = null;
    if (seg.words.length > 0 || seg.redirects.length > 0) segments.push(seg);
    seg = { words: [], redirects: [] };
  };

  while (i < n) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n') {
      if (pseudo) endSegment();
      else endWord();
      i++;
    } else if (c === '#' && chunks === null) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? n : nl;
    } else if (c === '\\') {
      if (text[i + 1] !== '\n' && i + 1 < n) add(text[i + 1], 'single');
      i += 2;
    } else if (c === "'") {
      const j = text.indexOf("'", i + 1);
      const end = j < 0 ? n : j;
      add(text.slice(i + 1, end), 'single');
      i = end + 1;
    } else if (c === '"') {
      add('', 'double');
      let j = i + 1;
      let buf = '';
      while (j < n && text[j] !== '"') {
        if (text[j] === '\\' && j + 1 < n && '$`"\\\n'.includes(text[j + 1])) {
          if (text[j + 1] !== '\n') {
            if (buf) add(buf, 'double');
            buf = '';
            add(text[j + 1], 'single');
          }
          j += 2;
        } else if (text[j] === '$' && text[j + 1] === '(') {
          const e = skipParens(text, j + 1);
          buf += text.slice(j, e);
          j = e;
        } else if (text[j] === '`') {
          const e = skipBacktick(text, j);
          buf += text.slice(j, e);
          j = e;
        } else {
          buf += text[j];
          j++;
        }
      }
      if (buf) add(buf, 'double');
      i = j + 1;
    } else if (c === '$' && text[i + 1] === '(') {
      const e = skipParens(text, i + 1);
      add(text.slice(i, e), 'plain');
      i = e;
    } else if (c === '$' && text[i + 1] === '{') {
      const e = text.indexOf('}', i);
      const end = e < 0 ? n : e + 1;
      add(text.slice(i, end), 'plain');
      i = end;
    } else if (c === '`') {
      const e = skipBacktick(text, i);
      add(text.slice(i, e), 'plain');
      i = e;
    } else if (c === '>' || c === '<' || (c === '&' && text[i + 1] === '>')) {
      if (chunks !== null && chunks.length === 1 && chunks[0].mode === 'plain' && /^\d+$/.test(chunks[0].text)) {
        chunks = null;
      } else {
        endWord();
      }
      let op;
      if (c === '&') {
        op = '&>';
        i += 2;
        if (text[i] === '>') {
          op = '&>>';
          i++;
        }
      } else if (c === '>') {
        op = '>';
        i++;
        if (text[i] === '>' || text[i] === '|' || text[i] === '&') op += text[i++];
      } else {
        op = '<';
        i++;
        if (text[i] === '<') {
          op = '<<';
          i++;
          if (text[i] === '<' || text[i] === '-') op += text[i++];
        } else if (text[i] === '>' || text[i] === '&') {
          op += text[i++];
        }
      }
      pending = op;
    } else if (c === '|') {
      endSegment();
      i += text[i + 1] === '|' ? 2 : 1;
    } else if (c === ';' || c === '&' || (pseudo && (c === '(' || c === ')' || c === '{' || c === '}'))) {
      endSegment();
      i++;
    } else {
      add(c, 'plain');
      i++;
    }
  }
  endSegment();
  return segments;
}

function makeWord(chunks) {
  return { chunks, text: chunks.map((ch) => ch.text).join('') };
}

/** Index just after the `)` matching the `(` at `open`, quotes respected. */
function skipParens(text, open) {
  let depth = 0;
  for (let j = open; j < text.length; j++) {
    const c = text[j];
    if (c === '\\') j++;
    else if (c === "'") {
      const e = text.indexOf("'", j + 1);
      j = e < 0 ? text.length : e;
    } else if (c === '"') {
      let k = j + 1;
      while (k < text.length && text[k] !== '"') k += text[k] === '\\' ? 2 : 1;
      j = k;
    } else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return text.length;
}

function skipBacktick(text, at) {
  for (let j = at + 1; j < text.length; j++) {
    if (text[j] === '\\') j++;
    else if (text[j] === '`') return j + 1;
  }
  return text.length;
}

// ---------------------------------------------------------------- segments

function isAssignment(word) {
  return word.chunks.length > 0 && word.chunks[0].mode === 'plain' && ASSIGNMENT.test(word.chunks[0].text);
}

export function basename(text) {
  const parts = text.split('/');
  return parts[parts.length - 1];
}

/**
 * @returns {{ assignments: Word[], program: Word|null, programName: string|null, args: Word[],
 *             redirects: { op: string, word: Word }[], words: Word[] }}
 *   `words` = every word of the segment in order (assignments included), for prefix scans.
 */
export function analyzeSegment(seg, pseudo = false) {
  const words = seg.words;
  let k = 0;
  const assignments = [];
  const skipKeywords = () => {
    while (pseudo && k < words.length && PSEUDO_KEYWORDS.has(words[k].text) && words[k].chunks.every((c) => c.mode === 'plain')) k++;
  };
  skipKeywords();
  while (k < words.length && isAssignment(words[k])) assignments.push(words[k++]);
  while (k < words.length && WRAPPERS.has(basename(words[k].text)) && words[k].chunks.every((c) => c.mode === 'plain')) {
    const w = basename(words[k].text);
    k++;
    while (k < words.length) {
      const t = words[k].text;
      if (t === '--') {
        k++;
        break;
      }
      if (w === 'env' && isAssignment(words[k])) {
        assignments.push(words[k++]);
        continue;
      }
      if (t.startsWith('-') && t.length > 1) {
        k++;
        if (WRAPPER_VALUED[w].has(t)) k++;
        continue;
      }
      break;
    }
  }
  const program = k < words.length ? words[k] : null;
  let programName = null;
  if (program !== null && !/[$`]/.test(program.text)) programName = canonicalProgram(basename(program.text));
  return { assignments, program, programName, args: words.slice(k + 1), redirects: seg.redirects, words };
}

/**
 * Every command of a RUN instruction, in order. A split RUN gives one entry
 * per ShellCommand (its pipeline segments inside); a RUN whose `commands` is
 * null gives one entry per pseudo-segment of its text, each with
 * `command: null`.
 * @param {import('./types.js').Instruction} ins
 * @returns {{ command: number|null, position: number, pipeline: ReturnType<typeof analyzeSegment>[] }[]}
 */
export function runSegments(ins) {
  if (Array.isArray(ins.commands)) {
    return ins.commands.map((c) => ({
      command: c.index,
      position: c.index,
      pipeline: tokenize(c.text).map((s) => analyzeSegment(s, false)),
    }));
  }
  const text = ins.form === 'exec' && Array.isArray(ins.argv) ? ins.argv.join(' ') : (ins.args ?? '');
  return tokenize(text, { pseudo: true }).map((s, i) => ({ command: null, position: i, pipeline: [analyzeSegment(s, true)] }));
}

// ---------------------------------------------------------------- archives

/** The programs that unpack or install an archive their arguments name (unpackedArgs). */
export const UNPACKERS = Object.freeze(['tar', 'bsdtar', 'unzip', 'gunzip', 'dpkg', 'rpm', 'apk', 'pip', 'pip3', 'gem', 'unxz', '7z']);

/** True when a tar command line extracts, and does not create, append to, compare or list. */
function tarExtracts(args) {
  let extracts = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') break;
    if (t.startsWith('--')) {
      if (/^--(?:create|append|update|catenate|concatenate|delete|list|diff|compare)$/.test(t)) return false;
      if (t === '--extract' || t === '--get') extracts = true;
      continue;
    }
    // A first word of letters is an old-style bundle (`tar xzf`). A letter that takes a value ends it.
    const bundle = t.startsWith('-') ? t.slice(1) : i === 0 && /^[A-Za-z]+$/.test(t) ? t : '';
    const letters = /^[^fCbTXIKNVgHLF]*/.exec(bundle)[0];
    if (/[cruAtd]/.test(letters)) return false;
    // An old-style bundle keeps its letters after one that takes a value: `tar fx a.tar`.
    if (letters.includes('x') || (!t.startsWith('-') && bundle.includes('x') && !/[cruAtd]/.test(bundle))) extracts = true;
  }
  return extracts;
}

/**
 * The arguments of a command that unpacks or installs archives, or none: one that creates, lists
 * or downloads them (`tar -czf`, `unzip -l`, `pip download`) has not used them up.
 * @param {ReturnType<typeof analyzeSegment>} an
 * @returns {string[]}
 */
export function unpackedArgs(an) {
  const args = an.args.map((w) => w.text);
  const first = args.find((t) => !t.startsWith('-'));
  const short = (letters) => args.some((t) => new RegExp(`^-[A-Za-z]*[${letters}]`).test(t) && !t.startsWith('--'));
  const uses = {
    tar: () => tarExtracts(args),
    bsdtar: () => tarExtracts(args),
    unzip: () => !short('ltvZz'),
    gunzip: () => !short('lt') && !args.includes('--list') && !args.includes('--test'),
    unxz: () => !short('lt') && !args.includes('--list') && !args.includes('--test'),
    dpkg: () => args.some((t) => ['-i', '--install', '-x', '--extract', '-X', '--vextract', '--unpack'].includes(t)),
    rpm: () => !short('qVe') && (short('iUF') || args.some((t) => ['--install', '--upgrade', '--freshen'].includes(t))),
    apk: () => first === 'add',
    pip: () => first === 'install',
    pip3: () => first === 'install',
    gem: () => first === 'install',
    '7z': () => args[0] === 'x' || args[0] === 'e',
  };
  return UNPACKERS.includes(an.programName) && uses[an.programName]() ? args : [];
}

// ---------------------------------------------------------------- options

/**
 * Splits words into options and operands. `spec.short` lists the one-letter
 * options that take a value (attached `-Cdir` or the next word); `spec.long`
 * the long ones taking the next word when no `=value` is attached.
 * `spec.goStyle`: single-dash long names (`-ldflags x`, `-o=x`), for go.
 * @returns {{ opts: { name: string, value: string|null, word: Word, from: number, attached: boolean, pos: number }[],
 *             operands: { word: Word, pos: number }[] }}
 *   For a value, `word` is the word holding it and `from` the offset of the value inside that word.
 */
export function parseArgs(words, spec = {}) {
  const short = spec.short ?? '';
  const long = new Set(spec.long ?? []);
  const opts = [];
  const operands = [];
  let done = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const t = w.text;
    const optionLike = t.startsWith('-') && t.length > 1 && w.chunks[0]?.mode !== 'single';
    if (done || !optionLike) {
      operands.push({ word: w, pos: i });
      continue;
    }
    if (t === '--') {
      done = true;
      continue;
    }
    if (spec.goStyle || t.startsWith('--')) {
      const dashes = t.startsWith('--') ? 2 : 1;
      const eq = t.indexOf('=');
      const name = eq < 0 ? t.slice(dashes) : t.slice(dashes, eq);
      if (eq >= 0) opts.push({ name, value: t.slice(eq + 1), word: w, from: eq + 1, attached: true, pos: i });
      else if (long.has(name) && i + 1 < words.length) {
        opts.push({ name, value: words[i + 1].text, word: words[i + 1], from: 0, attached: false, pos: i });
        i++;
      } else opts.push({ name, value: null, word: w, from: 0, attached: false, pos: i });
      continue;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k];
      if (short.includes(ch)) {
        if (k + 1 < t.length) opts.push({ name: ch, value: t.slice(k + 1), word: w, from: k + 1, attached: true, pos: i });
        else if (i + 1 < words.length) {
          opts.push({ name: ch, value: words[i + 1].text, word: words[i + 1], from: 0, attached: false, pos: i });
          i++;
        } else opts.push({ name: ch, value: null, word: w, from: 0, attached: false, pos: i });
        break;
      }
      opts.push({ name: ch, value: null, word: w, from: 0, attached: false, pos: i });
    }
  }
  return { opts, operands };
}

export function hasOpt(parsed, ...names) {
  return parsed.opts.some((o) => names.includes(o.name));
}

export function lastOpt(parsed, ...names) {
  let found = null;
  for (const o of parsed.opts) if (names.includes(o.name) && o.value !== null) found = o;
  return found;
}

// ---------------------------------------------------------------- variables

const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * The word's text from character `from` on, with `$NAME`/`${NAME}` replaced
 * through `lookup` (a string, or null when unknown) outside single quotes, or
 * null when the word is unresolvable: an unknown
 * variable; a `$` or backtick left after replacement outside single quotes;
 * an unquoted `*`, `?` or `[`; or an unquoted leading `~`.
 * @param {Word} word
 * @param {(name: string) => string|null} lookup
 * @param {number} [from]
 * @returns {string|null}
 */
export function expandWord(word, lookup, from = 0) {
  let skip = from;
  let out = '';
  for (const ch of word.chunks) {
    let t = ch.text;
    if (skip > 0) {
      const cut = Math.min(skip, t.length);
      t = t.slice(cut);
      skip -= cut;
    }
    if (ch.mode === 'single') {
      out += t;
      continue;
    }
    let failed = false;
    const expanded = t.replace(VAR_REF, (_, a, b) => {
      const v = lookup(a ?? b);
      if (v === null || v === undefined) failed = true;
      return v ?? '';
    });
    if (failed) return null;
    // Left after replacement: `$` and a backtick still expand inside double quotes;
    // `*`, `?` and `[` are patterns only where nothing quotes them.
    if ((ch.mode === 'double' ? /[$`]/ : /[$`*?[]/).test(expanded)) return null;
    if (ch.mode === 'plain' && out === '' && expanded.startsWith('~')) return null;
    out += expanded;
  }
  return out;
}

// ---------------------------------------------------------------- install commands

const pep503 = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

// Each reduction keeps exactly what it names and drops what it drops, nothing more (a word that names no package matches nothing).
function reduceApt(word) {
  let t = word.text;
  if (t.endsWith('-')) return null; // `name-` asks apt to remove the package
  if (t.endsWith('+')) t = t.slice(0, -1);
  const name = t.split('=')[0].split('/')[0].split(':')[0];
  return name === '' ? null : name;
}

function reduceApk(word) {
  const name = word.text.split(/[<>=~]/)[0].split('@')[0];
  return name === '' ? null : name;
}

function reducePip(word) {
  const t = word.text;
  if (t.includes('/') || /\.(txt|whl|tar\.gz)$/.test(t)) return null;
  const name = t.split(/[[<>=!~;@ ]/)[0];
  return name === '' ? null : pep503(name);
}

function reduceNpm(word) {
  const t = word.text;
  if (t.startsWith('@')) {
    const parts = t.split('/');
    if (parts.length !== 2) return null;
    const rest = parts[1].split('@')[0];
    return rest === '' ? null : `${parts[0]}/${rest}`;
  }
  if (t.includes('/')) return null;
  const name = t.split('@')[0];
  return name === '' ? null : name;
}

const VERSIONED_PYTHON = /^(python|pip)(\d+)(?:\.\d+)*$/;
const VERSIONED_COMPILER = /^(gcc|g\+\+|cc|c\+\+|cpp|clang|clang\+\+)-\d+(?:\.\d+)*$/;

/**
 * A program's name without its version: `python3.13` and `pip3.13` are
 * `python3` and `pip3`, `python2.7` is `python`, `gcc-13` is `gcc`. Every
 * program list (attribute, the rules) names the unversioned forms.
 */
export function canonicalProgram(name) {
  const py = VERSIONED_PYTHON.exec(name);
  if (py) return py[2] === '3' ? `${py[1]}3` : py[1];
  const cc = VERSIONED_COMPILER.exec(name);
  return cc ? cc[1] : name;
}

/**
 * The pip sub-command words of a segment (`pip …`, `pip3 …`,
 * `python -m pip …`, `python3 -m pip …`, `uv pip …`), or null when the
 * segment does not run pip.
 */
export function pipArgs(an) {
  const p = an.programName;
  if (p === 'pip' || p === 'pip3') return an.args;
  if ((p === 'python' || p === 'python3') && an.args[0]?.text === '-m' && an.args[1]?.text === 'pip') return an.args.slice(2);
  if (p === 'uv' && an.args[0]?.text === 'pip') return an.args.slice(1);
  return null;
}

/**
 * The install command a segment is.
 * @returns {{ manager: 'dpkg'|'apk'|'pip'|'npm', program: string, sub: string, named: string[],
 *             parsed: ReturnType<typeof parseArgs>, noInstallRecommends: boolean }|null}
 */
export function installCommand(an) {
  const p = an.programName;
  if (p === null) return null;
  if (APT_PROGRAMS.has(p)) {
    const parsed = parseArgs(an.args, APT_SPEC);
    const sub = parsed.operands[0]?.word.text;
    if (!APT_SUBS.has(sub)) return null;
    const noInstallRecommends = hasOpt(parsed, 'no-install-recommends') || parsed.opts.some((o) => (o.name === 'o'
      || o.name === 'option') && o.value !== null && /^APT::Install-Recommends=(false|0|no)$/i.test(o.value));
    return {
      manager: 'dpkg', program: p, sub, parsed, noInstallRecommends,
      named: parsed.operands.slice(1).map((o) => reduceApt(o.word)).filter((x) => x !== null),
    };
  }
  if (p === 'apk') {
    const parsed = parseArgs(an.args, APK_SPEC);
    const sub = parsed.operands[0]?.word.text;
    if (!APK_SUBS.has(sub)) return null;
    return {
      manager: 'apk', program: p, sub, parsed, noInstallRecommends: false,
      named: parsed.operands.slice(1).map((o) => reduceApk(o.word)).filter((x) => x !== null),
    };
  }
  const pip = pipArgs(an);
  if (pip !== null) {
    const parsed = parseArgs(pip, PIP_SPEC);
    const sub = parsed.operands[0]?.word.text;
    if (sub !== 'install') return null;
    return {
      manager: 'pip', program: p, sub, parsed, noInstallRecommends: false,
      named: parsed.operands.slice(1).map((o) => reducePip(o.word)).filter((x) => x !== null),
    };
  }
  if (p === 'npm' || p === 'pnpm' || p === 'yarn') {
    const parsed = parseArgs(an.args, NPM_SPEC);
    const first = parsed.operands[0]?.word.text;
    let sub;
    if (p === 'npm') sub = NPM_SUBS.has(first) ? first : null;
    else if (p === 'pnpm') sub = PNPM_SUBS.has(first) ? first : null;
    else sub = first === undefined ? 'install' : (first === 'install' || first === 'add' ? first : null);
    if (sub === null) return null;
    const global = hasOpt(parsed, 'g', 'global')
      || parsed.opts.some((o) => o.name === 'location' && o.value === 'global');
    const operands = first === undefined ? [] : parsed.operands.slice(1);
    return {
      manager: 'npm', program: p, sub, parsed, noInstallRecommends: false,
      named: global || sub === 'ci' ? [] : operands.map((o) => reduceNpm(o.word)).filter((x) => x !== null),
    };
  }
  return null;
}

/** norm(c) for an analyzed segment that runs apt; null otherwise. */
export function aptNorm(an) {
  if (an.programName === null || !APT_PROGRAMS.has(an.programName)) return null;
  return [an.program, ...an.args].map((w) => w.text).join(' ');
}

/** norm(e): an apt history Commandline with whitespace runs collapsed. */
export function aptEventNorm(commandLine) {
  return String(commandLine ?? '').replace(/\s+/g, ' ').trim();
}

/** First non-option word after the program: of an analyzed apt segment. */
export function aptSubcommand(an) {
  return parseArgs(an.args, APT_SPEC).operands[0]?.word.text ?? null;
}

/** First non-option word after the program: of an apt history Commandline. */
export function aptEventSubcommand(commandLine) {
  const segs = tokenize(aptEventNorm(commandLine));
  if (segs.length === 0) return null;
  const an = analyzeSegment(segs[0]);
  return an.programName !== null && APT_PROGRAMS.has(an.programName) ? aptSubcommand(an) : null;
}

/** @typedef {{ chunks: { text: string, mode: 'plain'|'double'|'single' }[], text: string }} Word */
