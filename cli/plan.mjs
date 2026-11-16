// plan.mjs — decides, from the command line alone, which files one run may
// read and write. Nothing in here reads the image or the Dockerfile.
//
// The working directory is often a pull request's checkout: its author chose
// every name in it, symbolic links included. A path that enters the working
// directory and, through a link, comes out somewhere else (`Dockerfile` →
// `/home/runner/.netrc`, `report.json` → `~/.bashrc`) is refused, for reading
// and for writing. A link that stays inside the working directory is followed,
// and so is any link outside it: those are the system's, not the author's.
// Nothing is written into a `.git` directory, and `.dockerignore` is not
// written through a link at all.
//
// The same author can add a file named like the image (`myapp:ci`) or like the
// base image. A name that is a valid image reference is therefore never read
// as a file: a file is written as a path (`./myapp.tar`, `dir/image.tar`,
// `/abs/base.json`), and a name that could be either stops the run.

import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, isImageReference } from './acquire.mjs';

const inside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * The real location of `path`, which need not exist yet.
 * @param {string} path
 * @param {string} what   for the message: "Dockerfile", "--json", …
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function guardPath(path, what, cwd = process.cwd()) {
  const workspace = await realpath(cwd);
  const lexical = resolve(cwd, path);
  const { root } = parse(lexical);
  const parts = lexical.slice(root.length).split(sep).filter(Boolean);
  let real = root;
  let entered = inside(real, workspace);
  for (let i = 0; i < parts.length; i++) {
    const next = join(real, parts[i]);
    let resolved;
    try {
      resolved = await realpath(next);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw new InputError(`${what} ${path}: ${e.message}`);
      // Not there yet (an output file). A link that points at nothing would be created through.
      if (await lstat(next).then((s) => s.isSymbolicLink(), () => false)) {
        throw new InputError(`${what} ${path}: a symbolic link that leads nowhere`);
      }
      real = join(next, ...parts.slice(i + 1));
      break;
    }
    real = resolved;
    if (inside(real, workspace)) entered = true;
    else if (entered) break;
  }
  if (entered && !inside(real, workspace)) {
    throw new InputError(`${what} ${path}: a symbolic link leads out of the working directory; refusing to follow it`);
  }
  return real;
}

const isFile = (path) => stat(path).then((s) => s.isFile(), () => false);

/** The real location of a file to be written: `guardPath`, and never inside a `.git` directory. */
export async function guardWrite(path, what, cwd = process.cwd()) {
  const real = await guardPath(path, what, cwd);
  if (real.split(sep).includes('.git')) throw new InputError(`${what} ${path}: inside a .git directory; refusing to write there`);
  return real;
}

// Written as a path: starts at /, ./, ../, ~ or a drive, or ends like the file it is.
const PATH_SYNTAX = /^(?:\.{0,2}[\\/]|~|[A-Za-z]:[\\/])/;

/**
 * Whether an argument that may be a file or an image reference is the file.
 * @param {string} value
 * @param {RegExp} suffix   what such a file's name ends with
 * @returns {Promise<boolean>}
 */
async function namesFile(value, what, suffix, cwd) {
  const there = await isFile(resolve(cwd, value));
  if (PATH_SYNTAX.test(value) || suffix.test(value)) {
    if (!there) throw new InputError(`${what} ${value}: no such file`);
    return true;
  }
  if (!isImageReference(value)) return there;
  if (there) {
    throw new InputError(`${what} ${value} is the name of an image, and a file of that name is in the working directory. `
      + `Write ./${value} to read the file, or remove it to use the image.`);
  }
  return false;
}

/** A file this tool adds lines to: where it really is, and never a link to some other file. */
async function ownFile(path, what, cwd) {
  if (await lstat(path).then((s) => s.isSymbolicLink(), () => false)) {
    throw new InputError(`${what} ${path}: a symbolic link; refusing to write through it`);
  }
  return guardWrite(path, what, cwd);
}

/** The tool's version, from its own package.json. */
export async function toolVersion() {
  return JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
}

/**
 * Everything one run is allowed to touch, as plain data: the supervisor turns
 * it into the analysis process's permissions and keeps the output paths to
 * itself; the analysis reads from it where its inputs are.
 * @param {object} o   from `readOptions`
 * @param {{ cwd?: string, workdir: string, env?: NodeJS.ProcessEnv }} where
 */
export async function makePlan(o, { cwd = process.cwd(), workdir, env = process.env }) {
  const guard = (path, what) => guardPath(path, what, cwd);

  const write = (path, what) => guardWrite(path, what, cwd);
  let image;
  if (o.image === '-') image = { kind: 'stdin', name: 'stdin' };
  else if (await namesFile(o.image, 'image', /[\\/]$|\.tar(?:\.gz)?$|\.tgz$/i, cwd)) image = { kind: 'file', path: await guard(o.image, 'image'), name: basename(o.image) };
  else if (!isImageReference(o.image)) throw new InputError(`${o.image}: neither a file nor a valid image reference`);
  else image = { kind: 'ref', ref: o.image, name: o.image };

  const given = o.dockerfile ?? (await isFile(resolve(cwd, 'Dockerfile')) ? 'Dockerfile' : null);
  let dockerfile = null;
  if (given !== null) {
    // Annotations and SARIF want the path relative to the repository root, which is where CI runs.
    const rel = relative(cwd, resolve(cwd, given));
    dockerfile = { given, path: await guard(given, 'Dockerfile'), shown: rel === '' || rel.startsWith('..') ? given : rel };
  }

  const baseIsFile = o.base !== undefined && await namesFile(o.base, '--base', /\.json$/i, cwd);
  const fixing = Boolean(o.fix) || o['fix-output'] !== undefined;
  const markdown = o.markdown === undefined ? null : await write(o.markdown, '--markdown');
  const summary = env.GITHUB_STEP_SUMMARY ? resolve(cwd, env.GITHUB_STEP_SUMMARY) : null;
  return {
    version: await toolVersion(),
    workdir,
    image,
    dockerfile,
    baseFile: baseIsFile ? await guard(o.base, '--base') : null,
    baseRef: o.base !== undefined && !baseIsFile ? o.base : null,
    baseline: o.baseline === undefined ? null : await guard(o.baseline, '--baseline'),
    // Read for --fix, to add only what is missing; written through `outputs.dockerignore`.
    dockerignore: fixing && dockerfile !== null
      ? await ownFile(join(o.context ?? dirname(resolve(cwd, dockerfile.given)), '.dockerignore'), '.dockerignore', cwd) : null,
    outputs: {
      json: o.json === undefined ? null : await write(o.json, '--json'),
      sarif: o.sarif === undefined ? null : await write(o.sarif, '--sarif'),
      markdown,
      // A job summary is shared by the steps of a job: added to, never replaced.
      markdownAppend: markdown !== null && summary !== null && (markdown === summary || resolve(cwd, o.markdown) === summary),
      fix: !fixing || dockerfile === null ? null
        : o['fix-output'] !== undefined ? await write(o['fix-output'], '--fix-output') : await write(dockerfile.given, 'Dockerfile'),
    },
    options: o,
  };
}

/** The files and directories the analysis process reads, and the one directory it writes. */
export function grants(plan) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const read = [join(root, 'cli'), join(root, 'engine'), join(root, 'package.json'), plan.workdir];
  for (const path of [plan.image.path, plan.dockerfile?.path, plan.baseFile, plan.baseline, plan.dockerignore]) {
    if (path) read.push(path);
  }
  return { read, write: [plan.workdir] };
}
