// pkgdb/npm.js — `package.json` reader (CONTRACTS §2.11).
//
// Reads the dependency sections npm installs from: dependencies,
// devDependencies, optionalDependencies and peerDependencies, each as
// `{ name, spec }` pairs in file order (pairs, not an object, so no key can
// reach a prototype). A leading UTF-8 byte-order mark is dropped, as npm
// does; JSON.parse decides everything else, including that a repeated key
// keeps its last value, which is also npm's behaviour.
//
//   BAD_JSON    not JSON (or cut short)
//   BAD_SHAPE   the top level is not an object; `name` or `version` is
//               not a string; a dependency section is not an object; a
//               dependency spec is not a string
// A field or section that is absent or JSON null is read as absent.
//
// Which list a package belongs to is reported as written. npm's rule that a
// name in both `dependencies` and `devDependencies` is a production
// dependency is left to the consumer; `inBoth` lists such names.

import { decodeInput, lineAt, unparseable } from './text.js';

const FORMAT = 'package-json';
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/**
 * @param {Uint8Array} bytes
 * @param {{ truncated?: boolean }} [opts]
 * @returns {import('../types.js').PackageJson | import('../types.js').Unparseable}
 */
export function readPackageJson(bytes, opts = {}) {
  const input = decodeInput(FORMAT, bytes, opts, { finalNewline: false, bom: true });
  if (input.error) return input.error;
  let doc;
  try {
    doc = JSON.parse(input.text);
  } catch (e) {
    // Engines word this differently: V8 gives "position N" (and sometimes a
    // line), Firefox "line N column M".
    const message = String(e?.message ?? e);
    const lineNo = /line (\d+)/.exec(message)?.[1];
    const position = /position (\d+)/.exec(message)?.[1];
    let line = null;
    if (lineNo !== undefined) line = Number(lineNo);
    else if (position !== undefined) line = lineAt(input.text, Number(position));
    return unparseable(FORMAT, 'BAD_JSON', `The file is not valid JSON (${message}).`, line);
  }
  if (!isPlainObject(doc)) {
    return unparseable(FORMAT, 'BAD_SHAPE', `The top level is ${describe(doc)}, not an object.`);
  }
  for (const key of ['name', 'version']) {
    const value = own(doc, key);
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return unparseable(FORMAT, 'BAD_SHAPE', `"${key}" is ${describe(value)}, not a string.`);
    }
  }
  const out = {
    status: 'ok',
    format: FORMAT,
    name: own(doc, 'name') ?? null,
    version: own(doc, 'version') ?? null,
    dependencies: [],
    devDependencies: [],
    optionalDependencies: [],
    peerDependencies: [],
    inBoth: [],
    warnings: [],
  };
  for (const section of SECTIONS) {
    const value = own(doc, section);
    if (value === undefined || value === null) continue;
    if (!isPlainObject(value)) {
      return unparseable(FORMAT, 'BAD_SHAPE', `"${section}" is ${describe(value)}, not an object of name → version range.`);
    }
    for (const [name, spec] of Object.entries(value)) {
      if (typeof spec !== 'string') {
        return unparseable(FORMAT, 'BAD_SHAPE', `"${section}" gives ${describe(spec)} for ${name}, not a version string.`);
      }
      out[section].push({ name, spec });
    }
  }
  const prod = new Set(out.dependencies.map((d) => d.name));
  out.inBoth = out.devDependencies.filter((d) => prod.has(d.name)).map((d) => d.name);
  return out;
}

/** An own property of a parsed JSON object (never one from its prototype). */
function own(doc, key) {
  return Object.prototype.hasOwnProperty.call(doc, key) ? doc[key] : undefined;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function describe(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  return typeof v === 'object' ? 'an object' : `a ${typeof v}`;
}

const LOCK_FORMAT = 'package-lock';
const LOCK_KEY_LIMIT = 4096;

/**
 * `package-lock.json` or `node_modules/.package-lock.json` (ATTRIBUTION-SPEC
 * §2.4, §9 delta 2). Only what dev resolution needs: every installed
 * package's lockfile key (`node_modules/a`, `node_modules/a/node_modules/b`)
 * and whether it is dev-only. lockfileVersion 2 and 3 carry a flat
 * `packages` object, which is read when present; lockfileVersion 1 has only
 * the nested `dependencies` tree, whose keys are rebuilt the way npm lays
 * them out. `dev` is true exactly when the entry says `"dev": true` (npm
 * omits the flag for production packages; `devOptional` is not dev-only).
 *
 *   BAD_JSON    not JSON (or cut short)
 *   BAD_SHAPE   the top level is not an object; `packages` or `dependencies`
 *               is not an object; an entry is not an object; `dev` is not a
 *               boolean
 *
 * @param {Uint8Array} bytes
 * @param {{ truncated?: boolean }} [opts]
 * @returns {{ status: 'ok', format: 'package-lock', lockfileVersion: number|null,
 *             packages: { key: string, dev: boolean }[], warnings: object[] }
 *           | import('../types.js').Unparseable}
 */
export function readPackageLock(bytes, opts = {}) {
  const input = decodeInput(LOCK_FORMAT, bytes, opts, { finalNewline: false, bom: true });
  if (input.error) return input.error;
  let doc;
  try {
    doc = JSON.parse(input.text);
  } catch (e) {
    return unparseable(LOCK_FORMAT, 'BAD_JSON', `The file is not valid JSON (${String(e?.message ?? e)}).`);
  }
  if (!isPlainObject(doc)) return unparseable(LOCK_FORMAT, 'BAD_SHAPE', `The top level is ${describe(doc)}, not an object.`);
  const version = own(doc, 'lockfileVersion');
  const out = [];
  const bad = (what) => unparseable(LOCK_FORMAT, 'BAD_SHAPE', what);
  const packages = own(doc, 'packages');
  if (packages !== undefined && packages !== null) {
    if (!isPlainObject(packages)) return bad(`"packages" is ${describe(packages)}, not an object.`);
    for (const [key, entry] of Object.entries(packages)) {
      if (!isPlainObject(entry)) return bad(`The entry "${key}" is ${describe(entry)}, not an object.`);
      const dev = own(entry, 'dev');
      if (dev !== undefined && typeof dev !== 'boolean') return bad(`"dev" of "${key}" is ${describe(dev)}, not a boolean.`);
      if (key === '') continue; // the root project itself
      out.push({ key, dev: dev === true });
    }
  } else {
    // An explicit stack, depth first in document order: the nesting depth is the file's to choose.
    const stack = [{ deps: own(doc, 'dependencies'), prefix: '', where: 'the lockfile', entries: null, at: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top.entries === null) {
        if (top.deps === undefined || top.deps === null) {
          stack.pop();
          continue;
        }
        if (!isPlainObject(top.deps)) return bad(`"dependencies" of ${top.where} is ${describe(top.deps)}, not an object.`);
        top.entries = Object.entries(top.deps);
      }
      if (top.at >= top.entries.length) {
        stack.pop();
        continue;
      }
      const [name, entry] = top.entries[top.at++];
      if (!isPlainObject(entry)) return bad(`The dependency "${name}" of ${top.where} is ${describe(entry)}, not an object.`);
      const dev = own(entry, 'dev');
      if (dev !== undefined && typeof dev !== 'boolean') return bad(`"dev" of "${name}" is ${describe(dev)}, not a boolean.`);
      const key = `${top.prefix}node_modules/${name}`;
      // Keys grow with the depth, so their total is quadratic in it; no real tree nests this far.
      if (key.length > LOCK_KEY_LIMIT) return bad(`The dependency "${name.slice(0, 40)}" is nested too deeply.`);
      out.push({ key, dev: dev === true });
      stack.push({ deps: own(entry, 'dependencies'), prefix: `${key}/`, where: `"${key}"`, entries: null, at: 0 });
    }
  }
  return {
    status: 'ok',
    format: LOCK_FORMAT,
    lockfileVersion: typeof version === 'number' ? version : null,
    packages: out,
    warnings: [],
  };
}
