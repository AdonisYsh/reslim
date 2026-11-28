// acquire.mjs — gets the inputs onto disk: an image reference is saved through
// the container engine, stdin and gzip'd archives are spooled to a temporary
// file (the reader needs range reads), and the base image is inspected when it
// is present locally. Nothing is pulled unless asked.
//
// The container engine is the only program this tool starts, and only the
// supervisor starts it (cli/host.mjs); the analysis process has no permission
// to. It is started without a shell, with a fixed argument list; an image
// reference is checked against the reference grammar first and passed after
// `--`, so a name taken from a Dockerfile's FROM line cannot be read as an
// option.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { registerLayerDecompressor } from '../engine/image-reader.js';

export class InputError extends Error {}

const MiB = 1024 * 1024;
const ENGINE_OUTPUT_LIMIT = 16 * MiB;
// Spooling stops when the temporary directory has less than this left.
const SPOOL_FREE_MARGIN = 1024 * MiB;
// A gzip'd archive may unpack to this much and this many times its size, and no further: an
// archive of layers is a few times its gzip, a file made to fill the disk is a thousand times.
const GUNZIP_FLOOR = 1024 * MiB;
const GUNZIP_RATIO = 100;
const SPOOL_CHECK_EVERY = 64 * MiB;

// zlib hands back its output in pieces of this size; its default, 16 KiB, makes a
// gigabyte layer a hundred thousand trips to the thread pool.
const INFLATE_CHUNK = 4 * MiB;

/**
 * Node's own decompressors for the layers: gzip with large output pieces
 * (several times faster than the engine's portable default), and zstd
 * (containerd image store, registries), which needs Node 22.15 or newer.
 */
export function enableZstd() {
  registerLayerDecompressor('gzip', () => zlibPair(zlib.createGunzip({ chunkSize: INFLATE_CHUNK })));
  if (typeof zlib.createZstdDecompress === 'function') {
    registerLayerDecompressor('zstd', () => zlibPair(zlib.createZstdDecompress({ chunkSize: INFLATE_CHUNK })));
  }
}

/**
 * A { writable, readable } pair over a node zlib stream, back-pressured on both sides. The
 * next compressed chunk is taken once zlib has consumed the last, and zlib is paused while
 * the reader has not taken what it already produced. Through Duplex.toWeb (and Node's own
 * DecompressionStream) the file was read far ahead of the inflate: a 3.3 GB layer blob sat
 * in memory whole (measured on pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel, Node 22.23).
 * @param {import('node:zlib').Gunzip | import('node:stream').Transform} z
 */
export function zlibPair(z) {
  let out;
  const readable = new ReadableStream({
    start(controller) {
      out = controller;
      z.on('data', (d) => {
        controller.enqueue(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
        if (controller.desiredSize <= 0) z.pause();
      });
      z.on('end', () => controller.close());
      z.on('error', (e) => controller.error(e));
    },
    pull() {
      z.resume();
    },
    cancel(reason) {
      z.destroy(reason instanceof Error ? reason : undefined);
    },
  }, { highWaterMark: 2 });
  const writable = new WritableStream({
    write(chunk) {
      return new Promise((resolve, reject) => {
        z.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        z.end((err) => (err ? reject(err) : resolve()));
      });
    },
    abort(reason) {
      z.destroy(reason instanceof Error ? reason : undefined);
      out.error(reason);
    },
  });
  return { writable, readable };
}

// repository[:tag][@digest], with an optional registry host and port. Never starts with `-`.
const IMAGE_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]+)?(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@[A-Za-z][A-Za-z0-9+._-]*:[A-Fa-f0-9]{32,128})?$/;
const PLATFORM = /^[a-z0-9_]+(?:\/[a-z0-9_.]+){0,2}$/;

/** True when `ref` is an image reference a container engine can be given. */
export function isImageReference(ref) {
  return typeof ref === 'string' && ref.length <= 512 && IMAGE_REFERENCE.test(ref);
}

const running = new Set();

/** Ends the container engine commands still running (the run was stopped). */
export function stopEngines() {
  for (const child of running) child.kill('SIGKILL');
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
    running.add(child);
    child.on('close', () => running.delete(child));
    child.on('error', () => running.delete(child));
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

/** A directory for spooled archives, for a run without the supervisor (which makes and removes its own). */
export async function makeWorkdir() {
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

/** Passes bytes through and stops past `limit` bytes, or when the directory being written to is nearly full. */
function diskGuard(dir, what, limit = Infinity) {
  let sinceCheck = 0;
  let total = 0;
  return new Transform({
    transform(chunk, _enc, done) {
      total += chunk.length;
      if (total > limit) {
        done(new InputError(`${what} is over ${Math.floor(limit / MiB)} MiB, more than ${GUNZIP_RATIO} times its compressed size; `
          + 'unpack the archive yourself and pass the .tar if this is a real image'));
        return;
      }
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

const PLATFORMS = ['linux/amd64', 'linux/arm64', 'linux/arm/v7', 'linux/arm/v6', 'linux/386', 'linux/ppc64le', 'linux/s390x', 'linux/riscv64'];
const HOST_PLATFORM = { x64: 'linux/amd64', arm64: 'linux/arm64', arm: 'linux/arm/v7', ia32: 'linux/386', ppc64: 'linux/ppc64le', s390x: 'linux/s390x', riscv64: 'linux/riscv64' };

/** The platforms to try saving one at a time, the host's first. */
export function savePlatforms(arch = process.arch) {
  const host = HOST_PLATFORM[arch];
  return host ? [host, ...PLATFORMS.filter((p) => p !== host)] : PLATFORMS;
}

/** Saves an image through the container engine to `tarPath`. */
export async function saveImage(engine, ref, tarPath) {
  if (!isImageReference(ref)) throw new InputError(`${ref}: not a valid image reference`);
  let saved = await run(engine, ['save', '-o', tarPath, '--', ref]);
  // The containerd image store keeps a pulled multi-platform image as its index plus the
  // platforms that were pulled; a plain save asks for every platform and fails on the missing
  // ones. Then the platform that is present is saved: the host's first, as `docker run` would
  // pick it (`docker save --platform`, Docker 28+). A platform that is absent fails at once.
  if (saved.code !== 0 && /content digest \S+ not found/i.test(saved.stderr)) {
    for (const platform of savePlatforms()) {
      const retry = await run(engine, ['save', '--platform', platform, '-o', tarPath, '--', ref]);
      if (retry.code === 0) {
        saved = retry;
        break;
      }
    }
  }
  if (saved.code !== 0) {
    throw new InputError(`${engine} save ${ref} failed: ${saved.stderr.trim().split('\n').pop() || `exit ${saved.code}`}`);
  }
}

/**
 * The archive to analyse, as a plain tar on disk.
 * @param {{ kind: 'stdin'|'file'|'ref', path?: string, ref?: string, name: string }} image   from the plan
 * @param {{ workdir: string, host: import('./host.mjs').Host, gunzipFloor?: number }} where
 * @returns {Promise<{ tarPath: string, name: string }>}
 */
export async function resolveImage(image, { workdir, host, gunzipFloor = GUNZIP_FLOOR }) {
  const { name } = image;
  let tarPath;
  if (image.kind === 'stdin') {
    tarPath = join(workdir, 'stdin.tar');
    await pipeline(process.stdin, diskGuard(workdir, 'the archive on stdin'), createWriteStream(tarPath, { mode: 0o600 }));
  } else if (image.kind === 'file') {
    tarPath = image.path;
  } else {
    if (await host.engine() === null) {
      throw new InputError(`${image.ref} is not a file, and neither docker nor podman is available to save it as an image. `
        + 'Pass a `docker save` archive instead.');
    }
    tarPath = await host.saveImage();
  }
  if (await gzipped(tarPath)) {
    const plain = join(workdir, 'gunzipped.tar');
    try {
      const limit = gunzipFloor + GUNZIP_RATIO * (await stat(tarPath)).size;
      await pipeline(createReadStream(tarPath), zlib.createGunzip(), diskGuard(workdir, `${name} unpacked`, limit), createWriteStream(plain, { mode: 0o600 }));
    } catch (e) {
      if (e instanceof InputError) throw e;
      throw new InputError(`${name}: the gzip data is corrupt or truncated (${e.message})`);
    }
    tarPath = plain;
  }
  return { tarPath, name };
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
 * (a FIFO or a device never ends) and anything over `limit` bytes. `shown` is
 * the path as the user gave it, for the messages.
 */
export async function readTextFile(path, what, limit, shown = path) {
  let info;
  try {
    info = await stat(path);
  } catch (e) {
    throw new InputError(`${what} ${shown}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
  }
  if (!info.isFile()) throw new InputError(`${what} ${shown}: not a regular file`);
  if (info.size > limit) throw new InputError(`${what} ${shown}: ${info.size} bytes, over the limit of ${limit}`);
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    throw new InputError(`${what} ${shown}: ${e.message}`);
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
