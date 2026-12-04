// path-glob.js — the path and name patterns of attribute and junk. Pure.
//
// Path patterns (normalized image paths, no leading '/'):
//   *        any run of characters inside one segment
//   **       zero or more whole segments; a trailing `/**` means "anything
//            below", a leading `**/` means "at the root or below any
//            directory"
// Anything else is literal. Name patterns (package names) use `*` for any run
// of characters and `[...]` for a character class.
//
// A path pattern is matched segment by segment, in time proportional to the
// path: the paths come out of the image, and one of them may be built to make
// a backtracking expression crawl.

// Every pattern list is tried on the same path in turn (junk tries one row after another):
// the path is split once, not once per pattern. The parts are never modified.
let lastPath = null;
let lastParts = [];
function partsOf(path) {
  if (path !== lastPath) {
    lastPath = path;
    lastParts = path.split('/');
  }
  return lastParts;
}


function segmentTest(seg) {
  if (!seg.includes('*')) return (s) => s === seg;
  const parts = seg.split('*');
  const head = parts[0];
  const tail = parts[parts.length - 1];
  const middle = parts.slice(1, -1).filter((p) => p !== '');
  // The first piece must start the segment and the last end it; each piece between takes the
  // earliest place after the one before. The earliest never loses a match, so nothing is tried
  // twice, whatever the number of stars (a regular expression would try every split).
  return (s) => {
    if (s.length < head.length + tail.length || !s.startsWith(head) || !s.endsWith(tail)) return false;
    const end = s.length - tail.length;
    let at = head.length;
    for (const piece of middle) {
      const found = s.indexOf(piece, at);
      if (found < 0 || found + piece.length > end) return false;
      at = found + piece.length;
    }
    return true;
  };
}


/**
 * @param {string} pattern
 * @returns {{ test: (path: string) => boolean }}
 */
export function compilePathGlob(pattern) {
  const segs = pattern.split('/');
  // 'any': zero or more segments; 'rest': one or more, to the end; otherwise one segment.
  const steps = segs.map((seg, i) => (seg !== '**' ? segmentTest(seg) : i === segs.length - 1 ? 'rest' : 'any'));
  return {
    test(path) {
      const parts = partsOf(path);
      let i = 0;
      let j = 0;
      let star = -1;
      let mark = 0;
      while (j < parts.length) {
        const step = i < steps.length ? steps[i] : null;
        if (step === 'rest') return true;
        if (step === 'any') {
          star = i++;
          mark = j;
        } else if (step !== null && step(parts[j])) {
          i++;
          j++;
        } else if (star >= 0) {
          i = star + 1;
          j = ++mark;
        } else return false;
      }
      while (i < steps.length && steps[i] === 'any') i++;
      return i === steps.length;
    },
  };
}

/** A matcher for a list of path patterns. @param {string[]} patterns @returns {(path: string) => boolean} */
export function pathMatcher(patterns) {
  const globs = patterns.map(compilePathGlob);
  return (path) => globs.some((glob) => glob.test(path));
}

const STAR = Symbol('star');
// What `.` does not match in a regular expression, and so what `*` does not match in a name.
const LINE_END = new RegExp("[\\n\\r\\u2028\\u2029]");

/**
 * A name pattern, matched by walking the name once and, on a mismatch, going back to the last
 * `*` only: at worst name length x pattern length, where a regular expression of the same
 * pattern takes a power of the name's length.
 * @param {string} pattern
 * @returns {{ test: (name: string) => boolean }}
 */
export function compileNameGlob(pattern) {
  /** @type {(string | RegExp | symbol)[]} */
  const items = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (items[items.length - 1] !== STAR) items.push(STAR);
    } else if (c === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end < 0) items.push('[');
      else {
        items.push(new RegExp(`^[${pattern.slice(i + 1, end).replace(/\\/g, '\\\\')}]$`));
        i = end;
      }
    } else items.push(c);
  }
  const same = (item, ch) => (typeof item === 'string' ? item === ch : /** @type {RegExp} */ (item).test(ch));
  return {
    test(name) {
      let p = 0;
      let i = 0;
      let star = -1;
      let mark = 0;
      while (i < name.length) {
        const item = p < items.length ? items[p] : null;
        if (item === STAR) {
          star = p++;
          mark = i;
        } else if (item !== null && same(item, name[i])) {
          p++;
          i++;
        } else if (star >= 0 && !LINE_END.test(name[mark])) {
          p = star + 1;
          i = ++mark;
        } else return false;
      }
      while (items[p] === STAR) p++;
      return p === items.length;
    },
  };
}

/** @param {string[]} patterns @returns {(name: string) => boolean} */
export function nameMatcher(patterns) {
  const globs = patterns.map(compileNameGlob);
  return (name) => globs.some((glob) => glob.test(name));
}
