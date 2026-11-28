// safe-text.mjs — everything the tool prints is built from text it does not
// control: file paths, package names, image tags and history commands come out
// of the image, and the Dockerfile comes out of a pull request. The output goes
// to terminals, CI logs and pull request comments, each of which gives some
// byte sequences a meaning. These helpers take that meaning away.
//
//   visible     control, bidirectional and zero-width characters → `\xNN` / `\uNNNN`
//   cleanDeep   `visible` over every string of a report, with a length cap
//   guardLines  a line may not be read as a GitHub Actions workflow command
//   safeJson    JSON whose text cannot hold a workflow command
//   md, mdCode  inert inside GitHub-flavoured Markdown: no HTML, no markup,
//               no @mention, no autolink, no issue reference
//   fence       a code fence longer than any backtick run inside it

const STRING_CAP = 2000;

// C0 and C1 controls, DEL, line/paragraph separators, bidirectional controls,
// zero-width characters, BOM, the interlinear annotation and tag blocks, and
// every space that is not the ASCII one: a log reader that trims "white space"
// before looking for a command trims those too.
const UNSAFE = /[\u0000-\u001f\u007f-\u00a0\u061c\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
const UNSAFE_KEEP_NL = /[\u0000-\u0009\u000b-\u001f\u007f-\u00a0\u061c\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;
// The same set without what JSON.stringify already writes as an escape.
const UNSAFE_IN_JSON = /[\u007f-\u00a0\u061c\u1680\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff\ufff9-\ufffb]|\udb40[\udc00-\udc7f]/g;

// A lone surrogate: U+DC80–U+DCFF stands for one byte of a file name that was not UTF-8
// (engine/name-decode.js); any other one is shown as its code.
const LONE_SURROGATE = /\p{Cs}/gu;

function escapeSurrogate(ch) {
  const code = ch.charCodeAt(0);
  return code >= 0xdc80 && code <= 0xdcff ? `\\x${(code - 0xdc00).toString(16)}` : `\\u{${code.toString(16)}}`;
}

function escapeChar(ch) {
  const code = ch.codePointAt(0);
  return code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u{${code.toString(16)}}`;
}

/**
 * The text with every character that a terminal, a log viewer or a renderer
 * would act on, rather than show, written out as an escape.
 * @param {unknown} text
 * @param {{ newlines?: boolean }} [options]  keep `\n` (multi-line content that is split into lines later)
 */
export function visible(text, { newlines = false } = {}) {
  return String(text ?? '').replace(newlines ? UNSAFE_KEEP_NL : UNSAFE, escapeChar).replace(LONE_SURROGATE, escapeSurrogate);
}

const MULTILINE_KEYS = new Set(['replacement', 'original']);

/**
 * A copy of a JSON value with `visible` applied to every string and every
 * string cut to a sane length. Rewrite texts keep their line breaks.
 */
export function cleanDeep(value, key = '') {
  if (typeof value === 'string') {
    const multiline = MULTILINE_KEYS.has(key);
    const text = visible(value, { newlines: multiline });
    return multiline || text.length <= STRING_CAP ? text : `${text.slice(0, STRING_CAP)}…`;
  }
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, key));
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, visible(k), { value: cleanDeep(v, k), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

/**
 * GitHub Actions reads a log line that starts (after spaces) with `::` as a
 * workflow command, and one holding `##[name]` anywhere as an old-style one.
 * Neither may be formed by text of ours that carries data.
 */
export function guardLines(text) {
  return String(text).replace(/^([^\S\n\r\u2028\u2029]*):(?=:)/gm, '$1: ').replaceAll('##[', '## [');
}

/** One safe log line (or several, when `text` has line breaks of our own making). */
export function safeLog(text) {
  return guardLines(visible(text, { newlines: true }));
}

/**
 * Pretty JSON that is safe to print: `##[` cannot occur, and every character a
 * terminal or a log viewer would act on is written as a `\uXXXX` escape. The
 * values are unchanged: a JSON parser gives back the original strings.
 */
export function safeJson(value) {
  const escape = (ch) => ch.split('').map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  return `${JSON.stringify(value, null, 2).replace(UNSAFE_IN_JSON, escape).replace(LONE_SURROGATE, escape).replaceAll('##[', '#\\u0023[')}\n`;
}

const MD_SPECIAL = /[\\`*_{}[\]()#+!|~-]/g;
const ZWSP = '&#8203;';

/**
 * Text that renders as itself in a GitHub comment or job summary: HTML and
 * Markdown syntax are escaped, and the patterns GitHub links on its own
 * (@mentions, URLs, `#123`, `GH-123`) are broken with a zero-width space.
 */
export function md(text) {
  return visible(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(MD_SPECIAL, '\\$&')
    .replace(/@/g, `@${ZWSP}`)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/\b(www)\./gi, `$1${ZWSP}.`)
    .replace(/\\#/g, `\\#${ZWSP}`)
    .replace(/\b(GH)\\-/gi, `$1${ZWSP}\\-`);
}

/** `md` inside a code element (GitHub links nothing inside one). */
export function mdCode(text) {
  return `<code>${md(text)}</code>`;
}

/** A fenced block: `lines` are shown verbatim, and no line can close the fence. */
export function fence(lines, language = '') {
  let longest = 2;
  for (const line of lines) {
    for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  }
  const ticks = '`'.repeat(longest + 1);
  return [`${ticks}${language}`, ...lines.map((l) => visible(l)), ticks];
}
