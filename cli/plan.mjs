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
//
// The analysis process is not given those paths, nor this tool's own: Node's
// permission model checks a path as it is spelled, and the system then follows
// every link on the way. `x/link/../Dockerfile` is spelled as the granted
// Dockerfile, yet the system reads `x/<where link points>/../Dockerfile`, which
// the author of the working directory can make a link to anything; and any
// granted path that can be guessed (this tool's own directory, a runner's
// workspace) can be rebuilt, link included, under a directory that author
// writes, and reached the same way. A directory copied through such a link
// (fs.cp keeps links and is not held to the rule that denies fs.symlink) puts
// the link into the work directory, and from there everything is open, for
// reading and for writing. So `stage` copies what the analysis reads into a
// new directory whose name cannot be guessed and which holds no link, and
// `grants` gives the analysis that directory's paths only.

import { constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { access, copyFile, link, lstat, mkdir, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, isImageReference } from './acquire.mjs';

/** `what path` for a message, and `what` alone when the path given is that very word ("Dockerfile Dockerfile" reads wrongly). */
const named = (what, path) => (path === what ? what : `${what} ${path}`);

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
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw new InputError(`${named(what, path)}: ${e.message}`);
      // Not there yet (an output file). A link that points at nothing would be created through.
      if (await lstat(next).then((s) => s.isSymbolicLink(), () => false)) {
        throw new InputError(`${named(what, path)}: a symbolic link that leads nowhere`);
      }
      real = join(next, ...parts.slice(i + 1));
      break;
    }
    real = resolved;
    if (inside(real, workspace)) entered = true;
    else if (entered) break;
  }
  if (entered && !inside(real, workspace)) {
    throw new InputError(`${named(what, path)}: a symbolic link leads out of the working directory; refusing to follow it`);
  }
  return real;
}

const isFile = (path) => stat(path).then((s) => s.isFile(), () => false);

/** The real location of a file to be written: `guardPath`, and never inside a `.git` directory. */
export async function guardWrite(path, what, cwd = process.cwd()) {
  const real = await guardPath(path, what, cwd);
  if (real.split(sep).includes('.git')) throw new InputError(`${named(what, path)}: inside a .git directory; refusing to write there`);
  return real;
}

/** An output path that can be written: its directory exists and is writable, and the target, if there, is not a directory. */
async function checkWritable(abs, given, what) {
  const dir = dirname(abs);
  const dirInfo = await stat(dir).catch((e) => {
    if (e.code === 'ENOENT') throw new InputError(`${named(what, given)}: the directory ${dir} does not exist`);
    if (e.code === 'ENOTDIR') throw new InputError(`${named(what, given)}: ${dir} is not a directory`);
    throw new InputError(`${named(what, given)}: ${e.message}`);
  });
  if (!dirInfo.isDirectory()) throw new InputError(`${named(what, given)}: ${dir} is not a directory`);
  await access(dir, constants.W_OK).catch(() => {
    throw new InputError(`${named(what, given)}: the directory ${dir} is not writable`);
  });
  const target = await stat(abs).catch(() => null);
  if (target !== null && target.isDirectory()) throw new InputError(`${named(what, given)}: is a directory`);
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
    if (!there) {
      const dir = await stat(resolve(cwd, value)).then((s) => s.isDirectory(), () => false);
      if (dir) throw new InputError(`${named(what, value)}: is a directory, not ${what === 'image' ? 'a `docker save` archive' : 'a file'}`);
      const other = await stat(resolve(cwd, value)).then(() => true, () => false);
      throw new InputError(`${named(what, value)}: ${other ? 'not a regular file' : 'no such file'}`);
    }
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
    throw new InputError(`${named(what, path)}: a symbolic link; refusing to write through it`);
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

  const write = async (path, what) => {
    await checkWritable(resolve(cwd, path), path, what);
    return guardWrite(path, what, cwd);
  };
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
    dockerfile = { given, path: await guard(given, 'Dockerfile'), shown: (rel === '' || rel.startsWith('..') ? given : rel).split(sep).join('/') };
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

/** Where this tool is installed. */
export const TOOL_ROOT = fileURLToPath(new URL('..', import.meta.url));
// What of it the analysis process runs: its code, and package.json for the module type and the version.
const TOOL_PARTS = ['cli', 'engine', 'package.json'];

/** The analysis process cannot be confined as it must be: the installation or the temporary directory is not as expected (exit 3). */
export class SandboxError extends Error {}

const kindOf = (info) => (info.isSymbolicLink() ? 'a symbolic link' : 'neither a file nor a directory');

/**
 * Copies `from` to `to`, directories and plain files only; a link or anything else in this tool's own files stops the run.
 * @param {string} from
 * @param {string} to
 * @param {AbortSignal} [signal]
 */
async function copyTree(from, to, signal) {
  signal?.throwIfAborted();
  const info = await lstat(from).catch((e) => {
    throw new SandboxError(`reslim's own files are incomplete: ${from} (${e.code ?? e.message}). Reinstall reslim.`);
  });
  if (info.isDirectory()) {
    await mkdir(to);
    for (const name of await readdir(from)) await copyTree(join(from, name), join(to, name), signal);
  } else if (info.isFile()) {
    await copyFile(from, to);
  } else {
    throw new SandboxError(`reslim's own files are not as shipped: ${from} is ${kindOf(info)}. `
      + 'The analysis could read through it to wherever it leads, so it is not started. Reinstall reslim.');
  }
}

/** How much of an input is copied between two looks at the signal that stops the run. */
const CHUNK = 4 * 2 ** 20;
// Opened without following a link, and without waiting on a FIFO put in its place.
const NO_FOLLOW = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Copies the input `from` (as `info` found it) to `to`: the same blocks shared at once where the filesystem can (a reflink),
 * else CHUNK at a time, stopping between two once `signal` aborts (an input on another filesystem than TMPDIR can be
 * gigabytes). False when `from` is no longer the file `info` describes.
 * @param {string} from
 * @param {string} to
 * @param {import('node:fs').Stats} info
 * @param {AbortSignal} [signal]
 */
async function copyInput(from, to, info, signal) {
  signal?.throwIfAborted();
  try {
    await copyFile(from, to, constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    // Not a filesystem that shares blocks, or another one: copied.
  }
  const source = await open(from, constants.O_RDONLY | NO_FOLLOW);
  try {
    const opened = await source.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) return false;
    const target = await open(to, 'w');
    try {
      const buffer = Buffer.allocUnsafe(CHUNK);
      for (let at = 0; ;) {
        signal?.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, CHUNK, at);
        if (bytesRead === 0) break;
        for (let written = 0; written < bytesRead;) {
          written += (await target.write(buffer, written, bytesRead - written, at + written)).bytesWritten;
        }
        at += bytesRead;
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
  return true;
}

/**
 * Puts the input file `from` at `to`: the same file when the system allows a hard link there, a copy otherwise (`signal`
 * stops the copy). Nothing is put for a file that is not there.
 * @param {string} from
 * @param {string} to
 * @param {string} what
 * @param {string} shown
 * @param {AbortSignal} [signal]
 */
async function stageInput(from, to, what, shown, signal) {
  signal?.throwIfAborted();
  let info;
  try {
    info = await lstat(from);
  } catch (e) {
    // Not there: the analysis reports it as missing, under the name it was given.
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
    throw new InputError(`${named(what, shown)}: ${e.message}`);
  }
  // `from` is where guardPath found the file to really be; a link here was put there since.
  if (!info.isFile()) throw new InputError(`${named(what, shown)}: not a regular file`);
  try {
    await access(from, constants.R_OK);
  } catch (e) {
    throw new InputError(`${named(what, shown)}: ${e.message}`);
  }
  try {
    await link(from, to);
  } catch {
    let copied;
    try {
      copied = await copyInput(from, to, info, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new SandboxError(`${named(what, shown)}: cannot be copied into ${dirname(to)} (${e.code ?? e.message}); `
        + 'set TMPDIR to a directory with room for it, on the same filesystem if it is large');
    }
    if (!copied) throw new InputError(`${named(what, shown)}: changed while it was being read`);
  }
  const staged = await lstat(to);
  if (!staged.isFile() || staged.size !== info.size) throw new InputError(`${named(what, shown)}: changed while it was being read`);
}

/**
 * Copies what the analysis process reads into `dir` and returns the plan it is given: the same
 * plan, with `tool` (its copy of this tool's code, cli/child.mjs the program to start) and the
 * input files at their copies (a hard link where the system allows it). The work directory stays
 * where it is; the supervisor keeps the original plan, the one with the paths it writes.
 * @param {Awaited<ReturnType<typeof makePlan>>} plan
 * @param {string} dir   new and empty, spelled as it really is, under a name that cannot be guessed; holds plan.workdir
 * @param {{ root?: string, signal?: AbortSignal }} [from]   the installation to copy the code from (TOOL_ROOT); `signal`
 *   stops the copying (stage rejects with its reason then)
 */
export async function stage(plan, dir, { root = TOOL_ROOT, signal } = {}) {
  const tool = join(dir, 'tool');
  const inputs = join(dir, 'in');
  await mkdir(tool);
  for (const part of TOOL_PARTS) await copyTree(join(root, part), join(tool, part), signal);
  await mkdir(inputs);
  // `what` and `shown` as the analysis names each file when it reads it.
  const put = async (path, name, what, shown) => {
    if (path === null) return null;
    await stageInput(path, join(inputs, name), what, shown, signal);
    return join(inputs, name);
  };
  const o = plan.options;
  return {
    ...plan,
    tool,
    image: plan.image.kind === 'file' ? { ...plan.image, path: await put(plan.image.path, 'image', 'image', o.image) } : plan.image,
    dockerfile: plan.dockerfile === null ? null
      : { ...plan.dockerfile, path: await put(plan.dockerfile.path, 'Dockerfile', 'Dockerfile', plan.dockerfile.given) },
    baseFile: await put(plan.baseFile, 'base.json', 'base inspect', o.base),
    baseline: await put(plan.baseline, 'baseline.json', 'baseline', o.baseline),
    dockerignore: await put(plan.dockerignore, '.dockerignore', '.dockerignore', plan.dockerignore),
    // Where the supervisor writes .dockerignore, for the analysis to name it.
    dockerignoreShown: plan.dockerignore,
  };
}

/** What, at or below `path`, is neither a plain file nor a directory. Links are reported, never followed. */
function oddEntries(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined || info.isFile()) return [];
  if (!info.isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => oddEntries(join(path, name)));
}

/**
 * The files and directories the analysis process reads, and the one directory it writes, for a
 * plan from `stage`. Each is checked as the permission model will use it: inside the staged
 * directory, spelled as it really is (no link on the way, no `..`), without `*` (a wildcard to
 * Node), and with no link or special file at or below it. Anything else is a SandboxError.
 * @param {Awaited<ReturnType<typeof stage>>} plan
 * @returns {{ read: string[], write: string[] }}
 */
export function grants(plan) {
  if (typeof plan.tool !== 'string') throw new SandboxError('the analysis process is only started on a staged plan');
  const box = dirname(plan.tool);
  const code = TOOL_PARTS.map((part) => join(plan.tool, part));
  const inputs = [plan.image.kind === 'file' ? plan.image.path : null, plan.dockerfile?.path ?? null, plan.baseFile, plan.baseline, plan.dockerignore]
    .filter((path) => path !== null);
  const read = [...code, plan.workdir, ...inputs];
  let real;
  try {
    real = realpathSync.native(box);
  } catch (e) {
    throw new SandboxError(`${box}: ${e.code ?? e.message}`);
  }
  for (const path of read) {
    if (path.includes('*')) {
      throw new SandboxError(`${path}: Node's permission model reads "*" as a wildcard; set TMPDIR to a directory whose path has none`);
    }
    if (real !== box || resolve(path) !== path || path === box || !inside(path, box)) {
      throw new SandboxError(`${path}: not a path in the staged directory ${box} as it really is`);
    }
  }
  for (const path of [...code, plan.workdir]) {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) throw new SandboxError(`${path}: missing from the staged directory`);
  }
  const odd = read.flatMap(oddEntries);
  if (odd.length > 0) {
    throw new SandboxError(`${odd[0]}: a symbolic link or a special file where the analysis process reads; it would lead past its permissions`);
  }
  return { read, write: [plan.workdir] };
}
