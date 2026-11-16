// env.js — fixture access that works in Node and in the browser.
//
// The environment is chosen by `typeof process`: Node reads files with fs,
// the browser fetches them relative to this module (tests.html must be served
// over http://localhost, not opened from file://).

export const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);

const ROOT = new URL('../', import.meta.url);

/** Fixture images built by fixtures.sh and dumped into fixtures/index/. */
export const FIXTURE_NAMES = Object.freeze(['a', 'a-fixed', 'a-legacy', 'b', 'c', 'd', 'd-multistage', 'e', 'f', 'g']);

/** Bytes of a repository file; null when it does not exist. */
export async function readRepoFile(relPath) {
  const url = new URL(relPath, ROOT);
  if (isNode) {
    const { readFile } = await import('node:fs/promises');
    try {
      return new Uint8Array(await readFile(url));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${relPath}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Text of a repository file; null when it does not exist. */
export async function readText(relPath) {
  const bytes = await readRepoFile(relPath);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

export function base64ToBytes(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** fixtures/expected/<name>.json: the hand-verified oracles of one fixture (CONTRACTS §5). */
export async function loadExpected(name) {
  const text = await readText(`fixtures/expected/${name}.json`);
  if (text === null) throw new Error(`fixtures/expected/${name}.json is missing`);
  return JSON.parse(text);
}

/** fixtures/index/<name>.json as written by tools/dump-index.mjs; null when absent. */
export async function loadIndexDump(name) {
  const text = await readText(`fixtures/index/${name}.json`);
  return text === null ? null : JSON.parse(text);
}
