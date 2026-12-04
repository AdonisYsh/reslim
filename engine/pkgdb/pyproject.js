// pkgdb/pyproject.js — `pyproject.toml` reader: which requirements a Python project
// installs always, and which only through a dependency group.
//
// A TOML 1.0 reader for what pyproject files hold: tables, arrays of tables, dotted
// and quoted keys, basic and literal strings (multi-line too), arrays, inline tables
// (newlines allowed inside, as TOML 1.1 does), and other scalars (numbers, booleans,
// dates) kept as their raw text. Every table is a null-prototype object, so no key
// reaches a prototype. A document this reader cannot follow is SYNTAX; a key
// assigned twice is DUPLICATE.
//
// Requirements are `{ name, extras }`: the PEP 503 normalized distribution and the
// extras asked for with it (normalized the same way), one entry per name.
//   prod     [project] dependencies and every optional-dependencies extra (extras are
//            the project's to ask for; counting them keeps more, never less),
//            [tool.poetry.dependencies] except `python`
//   groups   [dependency-groups] (PEP 735, include-group resolved),
//            [tool.uv] dev-dependencies (group 'dev'),
//            [tool.poetry.group.<g>.dependencies], [tool.poetry.dev-dependencies]
//            (group 'dev'), [tool.pdm.dev-dependencies]
//            One entry per group name, the requirements of every source merged.
//   name     [project] name, else [tool.poetry] name, normalized; null when absent

import { decodeInput, unparseable } from './text.js';

const FORMAT = 'pyproject';
const REQ = /^\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)\s*(?:\[([^\]]*)\])?/;

/** PEP 503: lower case, every run of `-`, `_` and `.` as one `-`. */
export function normalizeDistName(name) {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/**
 * The distribution and extras a PEP 508 requirement names, or null. `onExtras`: the
 * extras of the requiring distribution its marker ties it to (`extra == "x"`), or null
 * when the marker names none.
 * @param {unknown} spec
 * @returns {{ name: string, extras: string[], onExtras: string[]|null }|null}
 */
export function parseRequirement(spec) {
  if (typeof spec !== 'string') return null;
  const m = REQ.exec(spec);
  if (!m) return null;
  const extras = (m[2] ?? '').split(',').map((x) => x.trim()).filter((x) => x !== '').map(normalizeDistName);
  const semi = spec.indexOf(';');
  const marker = semi < 0 ? '' : spec.slice(semi + 1);
  const on = [...marker.matchAll(/\bextra\s*==\s*["']([^"']+)["']/g)].map((x) => normalizeDistName(x[1]));
  return { name: normalizeDistName(m[1]), extras: [...new Set(extras)].sort(), onExtras: on.length > 0 ? [...new Set(on)].sort() : null };
}

/** Merges requirements by name, extras united. */
function merged(reqs) {
  const by = new Map();
  for (const r of reqs) {
    if (!by.has(r.name)) by.set(r.name, new Set());
    for (const e of r.extras) by.get(r.name).add(e);
  }
  return [...by].map(([name, extras]) => ({ name, extras: [...extras].sort() })).sort((a, b) => (a.name < b.name ? -1 : 1));
}

/**
 * @param {Uint8Array} bytes
 * @param {{ truncated?: boolean }} [opts]
 */
export function readPyproject(bytes, opts = {}) {
  const input = decodeInput(FORMAT, bytes, opts, { finalNewline: false, bom: true });
  if (input.error) return input.error;
  let doc;
  try {
    doc = parseToml(input.text);
  } catch (e) {
    if (!(e instanceof TomlError)) throw e;
    return unparseable(FORMAT, e.reason, e.message, e.line);
  }
  const table = (...keys) => {
    let t = doc;
    for (const k of keys) {
      t = isTable(t) ? t[k] : undefined;
    }
    return isTable(t) ? t : null;
  };
  const specs = (v) => (Array.isArray(v) ? v.map(parseRequirement).filter((r) => r !== null) : []);
  // Poetry: `name = "^1.0"` or `name = { version = "…", extras = ["x"] }` (or a list of such tables).
  const poetry = (t) => (t === null ? [] : Object.keys(t).filter((k) => normalizeDistName(k) !== 'python').map((k) => {
    const v = Array.isArray(t[k]) ? t[k] : [t[k]];
    const extras = v.flatMap((x) => (isTable(x) && Array.isArray(x.extras) ? x.extras.filter((e) => typeof e === 'string') : []));
    return { name: normalizeDistName(k), extras: extras.map(normalizeDistName) };
  }));

  const project = table('project');
  const prod = [...specs(project?.dependencies)];
  const optional = project !== null ? table('project', 'optional-dependencies') : null;
  for (const k of Object.keys(optional ?? {})) prod.push(...specs(optional[k]));
  prod.push(...poetry(table('tool', 'poetry', 'dependencies')));

  const groups = new Map();
  const add = (group, list) => {
    const g = normalizeDistName(group);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(...list);
  };
  const pep735 = table('dependency-groups');
  if (pep735 !== null) {
    const resolve = (g, seen) => {
      if (seen.has(g)) return [];
      seen.add(g);
      const out = [];
      for (const item of Array.isArray(pep735[g]) ? pep735[g] : []) {
        if (typeof item === 'string') {
          const r = parseRequirement(item);
          if (r !== null) out.push(r);
        } else if (isTable(item) && typeof item['include-group'] === 'string') {
          const want = normalizeDistName(item['include-group']);
          const key = Object.keys(pep735).find((k) => normalizeDistName(k) === want);
          if (key !== undefined) out.push(...resolve(key, seen));
        }
      }
      return out;
    };
    for (const g of Object.keys(pep735)) add(g, resolve(g, new Set()));
  }
  add('dev', specs(table('tool', 'uv')?.['dev-dependencies']));
  const poetryGroups = table('tool', 'poetry', 'group');
  for (const g of Object.keys(poetryGroups ?? {})) add(g, poetry(table('tool', 'poetry', 'group', g, 'dependencies')));
  add('dev', poetry(table('tool', 'poetry', 'dev-dependencies')));
  const pdm = table('tool', 'pdm', 'dev-dependencies');
  for (const g of Object.keys(pdm ?? {})) add(g, specs(pdm[g]));

  const rawName = typeof project?.name === 'string' ? project.name
    : typeof table('tool', 'poetry')?.name === 'string' ? table('tool', 'poetry').name : null;
  return {
    status: 'ok',
    format: FORMAT,
    name: rawName === null ? null : normalizeDistName(rawName),
    prod: merged(prod),
    groups: [...groups].map(([name, list]) => ({ name, requires: merged(list) })).filter((g) => g.requires.length > 0)
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
    warnings: [],
  };
}

// ---------------------------------------------------------------- TOML

class TomlError extends Error {
  constructor(reason, message, line) {
    super(message);
    this.reason = reason;
    this.line = line;
  }
}

const isTable = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const newTable = () => Object.create(null);
const BARE = /[A-Za-z0-9_-]/;
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };

/** @param {string} text */
export function parseToml(text) {
  let i = 0;
  let line = 1;
  const fail = (message, reason = 'SYNTAX') => { throw new TomlError(reason, message, line); };
  const peek = (s) => text.startsWith(s, i);
  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) if (text[i + k] === '\n') line++;
    i += n;
  };
  const spaces = () => { while (text[i] === ' ' || text[i] === '\t') i++; };
  const comment = () => { if (text[i] === '#') while (i < text.length && text[i] !== '\n') i++; };
  // Whitespace, comments and newlines (inside arrays and inline tables).
  const blank = () => {
    for (;;) {
      spaces();
      comment();
      if (text[i] === '\n') advance();
      else if (text[i] === '\r' && text[i + 1] === '\n') advance(2);
      else return;
    }
  };
  const endOfLine = () => {
    spaces();
    comment();
    if (i >= text.length) return;
    if (text[i] === '\n') advance();
    else if (text[i] === '\r' && text[i + 1] === '\n') advance(2);
    else fail(`Unexpected ${JSON.stringify(text[i])} after a value.`);
  };

  const basic = () => {
    let out = '';
    const multi = peek('"""');
    advance(multi ? 3 : 1);
    if (multi && text[i] === '\n') advance();
    else if (multi && peek('\r\n')) advance(2);
    for (;;) {
      if (i >= text.length) fail('A string is not closed.');
      if (multi && peek('"""')) {
        // Up to two quotes may sit right before the closing three.
        let extra = 0;
        while (extra < 2 && text[i + 3 + extra] === '"') extra++;
        out += '"'.repeat(extra);
        advance(3 + extra);
        return out;
      }
      const c = text[i];
      if (!multi && c === '"') { advance(); return out; }
      if (!multi && c === '\n') fail('A one-line string runs into the next line.');
      if (c === '\\') {
        const e = text[i + 1];
        if (multi && (e === '\n' || e === ' ' || e === '\t' || e === '\r')) {
          // Line-ending backslash: drop it and the whitespace that follows.
          advance();
          while (i < text.length && /[ \t\r\n]/.test(text[i])) advance();
          continue;
        }
        if (e in ESCAPES) { out += ESCAPES[e]; advance(2); continue; }
        if (e === 'u' || e === 'U') {
          const len = e === 'u' ? 4 : 8;
          const hex = text.slice(i + 2, i + 2 + len);
          if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== len) fail('A \\u escape is not hexadecimal.');
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail('A \\u escape is not a Unicode scalar value.');
          out += String.fromCodePoint(cp);
          advance(2 + len);
          continue;
        }
        fail(`Unknown escape \\${e}.`);
      }
      out += c;
      advance();
    }
  };
  const literal = () => {
    const multi = peek("'''");
    advance(multi ? 3 : 1);
    if (multi && text[i] === '\n') advance();
    else if (multi && peek('\r\n')) advance(2);
    const start = i;
    for (;;) {
      if (i >= text.length) fail('A string is not closed.');
      if (multi && peek("'''")) {
        let extra = 0;
        while (extra < 2 && text[i + 3 + extra] === "'") extra++;
        const out = text.slice(start, i + extra);
        advance(3 + extra);
        return out;
      }
      if (!multi && text[i] === "'") { const out = text.slice(start, i); advance(); return out; }
      if (!multi && text[i] === '\n') fail('A one-line string runs into the next line.');
      advance();
    }
  };
  const key = () => {
    const parts = [];
    for (;;) {
      spaces();
      if (text[i] === '"') {
        if (peek('"""')) fail('A key cannot be a multi-line string.');
        parts.push(basic());
      } else if (text[i] === "'") {
        if (peek("'''")) fail('A key cannot be a multi-line string.');
        parts.push(literal());
      } else {
        const start = i;
        while (i < text.length && BARE.test(text[i])) i++;
        if (i === start) fail('A key is missing.');
        parts.push(text.slice(start, i));
      }
      spaces();
      if (text[i] !== '.') return parts;
      i++;
    }
  };
  const value = () => {
    const c = text[i];
    if (c === '"') return basic();
    if (c === "'") return literal();
    if (c === '[') {
      advance();
      const out = [];
      for (;;) {
        blank();
        if (text[i] === ']') { advance(); return out; }
        out.push(value());
        blank();
        if (text[i] === ',') { advance(); continue; }
        if (text[i] === ']') { advance(); return out; }
        fail('An array item is not followed by "," or "]".');
      }
    }
    if (c === '{') {
      advance();
      const out = newTable();
      const defined = new Set();
      blank();
      if (text[i] === '}') { advance(); return out; }
      for (;;) {
        blank();
        const k = key();
        if (text[i] !== '=') fail('An inline-table key is not followed by "=".');
        advance();
        spaces();
        assign(out, k, value(), defined);
        blank();
        if (text[i] === ',') { advance(); continue; }
        if (text[i] === '}') { advance(); return out; }
        fail('An inline-table entry is not followed by "," or "}".');
      }
    }
    // Number, boolean, date or time: kept as its text.
    const start = i;
    while (i < text.length && /[0-9A-Za-z_:+.-]/.test(text[i])) i++;
    // A date and time separated by one space.
    if (/^\d{4}-\d{2}-\d{2}$/.test(text.slice(start, i)) && text[i] === ' ' && /\d/.test(text[i + 1] ?? '')) {
      i++;
      while (i < text.length && /[0-9A-Za-z_:+.-]/.test(text[i])) i++;
    }
    if (i === start) fail('A value is missing.');
    const raw = text.slice(start, i);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return raw;
  };
  // Sets a dotted key below `t`. `defined` holds the dotted paths already set, so the
  // same key twice is DUPLICATE while `a.b = 1` and `a.c = 2` share table `a`.
  const assign = (t, parts, v, defined) => {
    let cur = t;
    for (let k = 0; k < parts.length - 1; k++) {
      const p = parts[k];
      if (cur[p] === undefined) cur[p] = newTable();
      else if (!isTable(cur[p])) fail(`"${parts.slice(0, k + 1).join('.')}" is already a value.`, 'DUPLICATE');
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    const id = JSON.stringify(parts);
    if (cur[last] !== undefined || defined.has(id)) fail(`"${parts.join('.')}" is set twice.`, 'DUPLICATE');
    defined.add(id);
    cur[last] = v;
  };

  const root = newTable();
  let current = root;
  let defined = new Set();
  const headers = new Set();
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (;;) {
    blank();
    if (i >= text.length) return root;
    if (peek('[[')) {
      advance(2);
      const parts = key();
      if (!peek(']]')) fail('An array-of-tables header is not closed.');
      advance(2);
      let cur = root;
      for (let k = 0; k < parts.length - 1; k++) {
        const p = parts[k];
        if (cur[p] === undefined) cur[p] = newTable();
        cur = Array.isArray(cur[p]) ? cur[p][cur[p].length - 1] : cur[p];
        if (!isTable(cur)) fail(`"${parts.slice(0, k + 1).join('.')}" is not a table.`, 'DUPLICATE');
      }
      const last = parts[parts.length - 1];
      if (cur[last] === undefined) cur[last] = [];
      if (!Array.isArray(cur[last])) fail(`"${parts.join('.')}" is not an array of tables.`, 'DUPLICATE');
      current = newTable();
      cur[last].push(current);
      defined = new Set();
      endOfLine();
    } else if (text[i] === '[') {
      advance();
      const parts = key();
      if (text[i] !== ']') fail('A table header is not closed.');
      advance();
      const id = JSON.stringify(parts);
      if (headers.has(id)) fail(`[${parts.join('.')}] appears twice.`, 'DUPLICATE');
      headers.add(id);
      let cur = root;
      for (const p of parts) {
        if (cur[p] === undefined) cur[p] = newTable();
        cur = Array.isArray(cur[p]) ? cur[p][cur[p].length - 1] : cur[p];
        if (!isTable(cur)) fail(`"${parts.join('.')}" is already a value.`, 'DUPLICATE');
      }
      current = cur;
      defined = new Set();
      endOfLine();
    } else {
      const k = key();
      if (text[i] !== '=') fail('A key is not followed by "=".');
      advance();
      spaces();
      assign(current, k, value(), defined);
      endOfLine();
    }
  }
}
