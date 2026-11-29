// json-schema.js — a validator for the subset of JSON Schema (draft 2020-12) that
// schemas/report.v1.schema.json uses. Test helper only; no dependency.
//
//   validate(schema, value, root = schema) → string[]   one message per violation, [] when valid
//
// Keywords: type (a name or a list; 'integer'), enum, const, minimum, required, properties,
// additionalProperties (a schema; `true` accepts), items, maxItems, oneOf, $ref to '#/$defs/…' or '#/…'.
// Annotations (title, description, deprecated, $schema, $id, $defs) are ignored. A schema
// that uses any other validating keyword throws, so the schema cannot outgrow this file silently.

const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'deprecated', '$defs', 'default', 'examples']);
const KEYWORDS = new Set([...ANNOTATIONS, 'type', 'enum', 'const', 'minimum', 'required', 'properties',
  'additionalProperties', 'items', 'maxItems', 'oneOf', '$ref']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matches(type, v) {
  const t = typeOf(v);
  if (type === 'integer') return t === 'number' && Number.isInteger(v);
  return type === t;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function resolve(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part];
    if (node === undefined) throw new Error(`unresolved $ref ${ref}`);
  }
  return node;
}

function check(root, schema, value, at, errors) {
  if (schema === true) return;
  if (!isObject(schema)) throw new Error(`unsupported schema at ${at}`);
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error(`unsupported keyword "${key}" at ${at}`);
  }
  if (schema.$ref !== undefined) {
    check(root, resolve(root, schema.$ref), value, at, errors);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matches(t, value))) {
      errors.push(`${at}: expected ${types.join('|')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (schema.const !== undefined && !same(schema.const, value)) errors.push(`${at}: expected ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !schema.enum.some((e) => same(e, value))) errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.minimum !== undefined && typeof value === 'number' && value < schema.minimum) errors.push(`${at}: ${value} is below ${schema.minimum}`);
  if (schema.oneOf !== undefined) {
    const passing = schema.oneOf.filter((s) => {
      const sub = [];
      check(root, s, value, at, sub);
      return sub.length === 0;
    }).length;
    if (passing !== 1) errors.push(`${at}: matches ${passing} of the oneOf alternatives, not exactly one`);
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at}: missing required "${key}"`);
    }
    const props = schema.properties ?? {};
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(props, key)) check(root, props[key], v, `${at}.${key}`, errors);
      else if (schema.additionalProperties !== undefined) check(root, schema.additionalProperties, v, `${at}.${key}`, errors);
    }
  }
  if (Array.isArray(value) && schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: ${value.length} items, over the limit of ${schema.maxItems}`);
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((v, i) => check(root, schema.items, v, `${at}[${i}]`, errors));
  }
}

/**
 * @param {object} schema  the schema to check against
 * @param {unknown} value
 * @param {object} [root]   the schema document `$ref` resolves against; the schema itself by default
 * @returns {string[]}
 */
export function validate(schema, value, root = schema) {
  const errors = [];
  check(root, schema, value, '$', errors);
  return errors;
}
