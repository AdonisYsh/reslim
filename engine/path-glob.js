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

const SPECIAL = /[.+^${}()|\\?[\]]/g;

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
  // One star, the common case: a prefix and a suffix.
  if (parts.length === 2) {
    const [head, tail] = parts;
    return (s) => s.length >= head.length + tail.length && s.startsWith(head) && s.endsWith(tail);
  }
  const re = new RegExp(`^${parts.map((p) => p.replace(SPECIAL, '\\$&')).join('[^/]*')}$`);
  return (s) => re.test(s);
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

/** @param {string} pattern @returns {RegExp} */
export function compileNameGlob(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') out += '.*';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end < 0) out += '\\[';
      else {
        out += `[${pattern.slice(i + 1, end).replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else out += c.replace(SPECIAL, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** @param {string[]} patterns @returns {(name: string) => boolean} */
export function nameMatcher(patterns) {
  const res = patterns.map(compileNameGlob);
  return (name) => res.some((re) => re.test(name));
}
