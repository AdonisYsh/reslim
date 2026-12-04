// start-files.js — the files an image's start command may run, as paths in the layers.
//
// The image reader captures them (small ones, as text) so the rules can read what a start
// script does: a CMD or ENTRYPOINT that names `/entrypoint.sh` says nothing of what it runs.
// Candidates, from the config's Entrypoint and Cmd:
//   - every word that is an absolute path, and every absolute path inside a word (`sh -c "/x.sh && y"`);
//   - a relative word that names a file (`./start.sh`, `bin/run`), against the working directory;
//   - the program word itself when it is a bare name, in the usual PATH directories.
// A word that is a symbolic link in the image is not followed.

const PATH_DIRS = ['usr/local/sbin', 'usr/local/bin', 'usr/sbin', 'usr/bin', 'sbin', 'bin'];
const MAX_PATHS = 32;
/** Bytes captured of one start file: a script is small, a program is not read past this. */
export const START_FILE_LIMIT = 256 * 1024;

/** `/a/./b//c/../d` → `a/b/d`; null when it climbs above the root or is empty. */
function normalize(path) {
  const out = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.length === 0 ? null : out.join('/');
}

/**
 * The layer paths (no leading slash) the start command of `config` may run.
 * @param {{ entrypoint: string[]|null, cmd: string[]|null, workingDir: string|null }|null|undefined} config
 * @returns {Set<string>}
 */
export function startPaths(config) {
  const paths = new Set();
  if (!config) return paths;
  const words = [...(config.entrypoint ?? []), ...(config.cmd ?? [])].filter((w) => typeof w === 'string');
  const program = words[0] ?? null;
  const dir = typeof config.workingDir === 'string' && config.workingDir.startsWith('/') ? config.workingDir : '/';
  const add = (p) => {
    const n = normalize(p);
    if (n !== null && paths.size < MAX_PATHS) paths.add(n);
  };
  for (const w of words) {
    for (const m of w.matchAll(/(?:^|[\s;&|('"=`])(\/[\w.@+/-]+)/g)) add(m[1]);
    if (/^\.{1,2}\/[\w.@+/-]+$/.test(w) || (/^[\w.@+-]+\/[\w.@+/-]+$/.test(w))) add(`${dir}/${w}`);
  }
  if (program !== null && /^[\w.@+-]+$/.test(program)) for (const d of PATH_DIRS) add(`${d}/${program}`);
  return paths;
}

/**
 * The text of a captured start file without its comment lines (the Maven image's entrypoint
 * names `~/.m2` only in one), or null when it is not text (a program: a NUL byte in its first
 * 4 KiB) or was cut at START_FILE_LIMIT. A `#` after a command is left: in a quoted string it
 * is no comment, and what follows it may be a command.
 * @param {{ bytes: Uint8Array, truncated: boolean }} captured
 */
export function startFileText(captured) {
  if (captured.truncated) return null;
  const head = captured.bytes.subarray(0, 4096);
  if (head.includes(0)) return null;
  return new TextDecoder('utf-8', { fatal: false }).decode(captured.bytes)
    .split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
}
