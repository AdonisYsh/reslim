// path-glob.js — the path and name patterns of ATTRIBUTION-SPEC §4.4/§4.5 and
// JUNK-RULES §1, compiled to regular expressions. Pure.
//
// Path patterns (normalized image paths, no leading '/'):
//   *        any run of characters inside one segment
//   **       zero or more whole segments; a trailing `/**` means "anything
//            below", a leading `**/` means "at the root or below any
//            directory"
// Anything else is literal. Name patterns (package names) use `*` for any run
// of characters and `[...]` for a character class.

const SPECIAL = /[.+^${}()|\\?[\]]/g;

/** @param {string} pattern @returns {RegExp} */
export function compilePathGlob(pattern) {
  let p = pattern;
  let head = '^';
  if (p.startsWith('**/')) {
    head = '^(?:.*/)?';
    p = p.slice(3);
  }
  const segs = p.split('/');
  let body = '';
  segs.forEach((seg, i) => {
    const last = i === segs.length - 1;
    if (seg === '**') {
      body += last ? '.+' : '(?:[^/]+/)*';
      return;
    }
    body += seg.split('*').map((s) => s.replace(SPECIAL, '\\$&')).join('[^/]*');
    if (!last) body += '/';
  });
  return new RegExp(`${head}${body}$`);
}

/** A matcher for a list of path patterns. @param {string[]} patterns @returns {(path: string) => boolean} */
export function pathMatcher(patterns) {
  const res = patterns.map(compilePathGlob);
  return (path) => res.some((re) => re.test(path));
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
