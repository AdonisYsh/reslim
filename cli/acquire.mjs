// acquire.mjs — gets the inputs onto disk: an image reference is saved through
// the container engine, stdin and gzip'd archives are spooled to a temporary
// file (the reader needs range reads), and the base image is inspected when it
// is present locally. Nothing is pulled unless asked.
//
// The container engine is the only program this tool starts. It is started
// without a shell, with a fixed argument list; an image reference is checked
// against the reference grammar first and passed after `--`, so a name taken
// from a Dockerfile's FROM line cannot be read as an option.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Duplex, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { registerLayerDecompressor } from '../engine/image-reader.js';

export class InputError extends Error {}

const MiB = 1024 * 1024;
const ENGINE_OUTPUT_LIMIT = 16 * MiB;
// Spooling stops when the temporary directory has less than this left.
const SPOOL_FREE_MARGIN = 256 * MiB;
const SPOOL_CHECK_EVERY = 64 * MiB;

/** zstd layers (containerd image store, registries) need Node's zlib; 22.15 and newer have it. */
export function enableZstd() {
  if (typeof zlib.createZstdDecompress === 'function') {
    registerLayerDecompressor('zstd', () => Duplex.toWeb(zlib.createZstdDecompress()));
  }
}

// repository[:tag][@digest], with an optional registry host and port. Never starts with `-`.
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]+)?(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@[A-Za-z][A-Za-z0-9+._-]*:[A-Fa-f0-9]{32,128})?$/;
const PLATFORM = /^[a-z0-9_]+(?:\/[a-z0-9_.]+){0,2}$/;

/** True when `ref` is an image reference a container engine can be given. */
export function isImageReference(ref) {
  return typeof ref === 'string' && ref.length <= 512 && IMAGE_REFERENCE.test(ref);
}

function run(cmd, args) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (e) {
      resolve({ code: 127, stdout, stderr: String(e.message) });
      return;
    }
    child.stdout.on('data', (d) => {
      if (stdout.length < ENGINE_OUTPUT_LIMIT) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d;
    });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: String(e.message) }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** The container engine to use: the one asked for, else docker, else podman; null when none runs. */
export async function findEngine(preferred) {
  for (const name of preferred ? [preferred] : ['docker', 'podman']) {
    if ((await run(name, ['--version'])).code === 0) return name;
  }
  return null;
}

/**
 * The directory for spooled archives. Under the supervisor (bin/reslim.mjs)
 * it is the supervisor's, which removes it even when this process is killed.
 */
export async function makeWorkdir() {
  const given = process.env.RESLIM_WORKDIR;
  if (given && (await stat(given).then((s) => s.isDirectory(), () => false))) return { dir: given, cleanup: async () => {} };
  const dir = await mkdtemp(join(tmpdir(), 'reslim-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function gzipped(path) {
  const fh = await open(path, 'r');
  try {
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
  } finally {
    await fh.close();
  }
}

/** Passes bytes through and stops when the directory being written to is nearly full. */
function diskGuard(dir, what) {
  let sinceCheck = 0;
  return new Transform({
    transform(chunk, _enc, done) {
      sinceCheck += chunk.length;
      if (sinceCheck < SPOOL_CHECK_EVERY) {
        done(null, chunk);
        return;
      }
      sinceCheck = 0;
      statfs(dir).then((s) => {
        if (s.bavail * s.bsize < SPOOL_FREE_MARGIN) done(new InputError(`${what} does not fit in the temporary directory (${dir} is full)`));
        else done(null, chunk);
      }, () => done(null, chunk));
    },
  });
}

/**
 * @param {string} image   '-' (stdin), a path to a `docker save` archive, or an image reference
 * @returns {Promise<{ tarPath: string, name: string, ref: string|null }>}
 */
export async function resolveImage(image, { engine, workdir }) {
  let tarPath;
  let name;
  let ref = null;
  if (image === '-') {
    tarPath = join(workdir, 'stdin.tar');
    await pipeline(process.stdin, diskGuard(workdir, 'the archive on stdin'), createWriteStream(tarPath, { mode: 0o600 }));
    name = 'stdin';
  } else if (await isFile(image)) {
    tarPath = image;
    name = basename(image);
  } else {
    if (/[\\/]$|\.tar(\.gz)?$|\.tgz$/i.test(image)) throw new InputError(`${image}: no such file`);
    if (!isImageReference(image)) throw new InputError(`${image}: neither a file nor a valid image reference`);
    if (engine === null) {
      throw new InputError(`${image} is not a file, and neither docker nor podman is available to save it as an image. `
        + 'Pass a `docker save` archive instead.');
    }
    tarPath = join(workdir, 'image.tar');
    const saved = await run(engine, ['save', '-o', tarPath, '--', image]);
    if (saved.code !== 0) {
      throw new InputError(`${engine} save ${image} failed: ${saved.stderr.trim().split('\n').pop() || `exit ${saved.code}`}`);
    }
    name = image;
    ref = image;
  }
  if (await gzipped(tarPath)) {
    const plain = join(workdir, 'gunzipped.tar');
    try {
      await pipeline(createReadStream(tarPath), zlib.createGunzip(), diskGuard(workdir, `${name} unpacked`), createWriteStream(plain, { mode: 0o600 }));
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError(`${name}: the gzip data is corrupt or truncated (${e.message})`);
    }
    tarPath = plain;
  }
  return { tarPath, name, ref };
}

/**
 * `docker image inspect` of the base image, when it is present locally (or
 * after a pull, when `pull` is set), and the number of entries in its history;
 * null when the image cannot be inspected. Never throws.
 * @returns {Promise<{ inspect: string, historyCount: number|null }|null>}
 */
export async function inspectBase(engine, ref, { pull = false, platform = null } = {}) {
  if (engine === null || !isImageReference(ref)) return null;
  let r = await run(engine, ['image', 'inspect', '--', ref]);
  if (r.code !== 0 && pull) {
    const args = ['pull', '--quiet', ...(platform && PLATFORM.test(platform) ? ['--platform', platform] : []), '--', ref];
    if ((await run(engine, args)).code === 0) r = await run(engine, ['image', 'inspect', '--', ref]);
  }
  if (r.code !== 0 || r.stdout.length >= ENGINE_OUTPUT_LIMIT) return null;
  const h = await run(engine, ['history', '--format', '{{.ID}}', '--', ref]);
  const entries = h.code === 0 ? h.stdout.split('\n').filter((l) => l.trim() !== '').length : 0;
  return { inspect: r.stdout, historyCount: entries > 0 ? entries : null };
}

/** The size of bytes [start, start + length) of a file after gzip, as a registry would store the layer. */
export async function gzipSize(path, start, length) {
  if (length === 0) return 0;
  let size = 0;
  const counter = new Transform({
    transform(chunk, _enc, done) {
      size += chunk.length;
      done();
    },
  });
  await pipeline(createReadStream(path, { start, end: start + length - 1 }), zlib.createGzip({ level: 6 }), counter);
  return size;
}

/**
 * A text input file, read whole. Refuses anything that is not a regular file
 * (a FIFO or a device never ends) and anything over `limit` bytes.
 */
export async function readTextFile(path, what, limit) {
  let info;
  try {
    info = await stat(path);
  } catch (e) {
    throw new InputError(`${what} ${path}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
  }
  if (!info.isFile()) throw new InputError(`${what} ${path}: not a regular file`);
  if (info.size > limit) throw new InputError(`${what} ${path}: ${info.size} bytes, over the limit of ${limit}`);
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    throw new InputError(`${what} ${path}: ${e.message}`);
  }
}

/**
 * Replaces a file's content in one step: the text goes to a new file beside
 * the target, is flushed, and is renamed over it, so a crash leaves either the
 * old file or the new one. A symbolic link is followed and stays a link; the
 * file's mode is kept. Where the directory does not allow a new file (a
 * single bind-mounted file), the target is written in place.
 */
export async function writeFileAtomic(target, text) {
  let real = target;
  let mode = 0o644;
  try {
    real = await realpath(target);
    mode = (await stat(real)).mode & 0o7777;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const tmp = join(dirname(real), `.${basename(real)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fh;
  try {
    fh = await open(tmp, 'wx', mode);
  } catch (e) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(e.code)) throw e;
    const direct = await open(real, 'w', mode);
    try {
      await direct.writeFile(text);
      await direct.sync();
    } finally {
      await direct.close();
    }
    return;
  }
  try {
    await fh.writeFile(text);
    await fh.sync();
    await fh.close();
    fh = null;
    await rename(tmp, real);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await rm(tmp, { force: true });
    throw e;
  }
}
