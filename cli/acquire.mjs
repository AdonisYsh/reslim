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
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, win32 } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { registerLayerDecompressor } from '../engine/image-reader.js';

export class InputError extends Error {}

const MiB = 1024 * 1024;
const ENGINE_OUTPUT_LIMIT = 16 * MiB;
// Spooling stops when the temporary directory has less than this left. cli/supervise.mjs watches
// the disk by this and the two below.
export const SPOOL_FREE_MARGIN = 1024 * MiB;
// A gzip'd archive may unpack to this much and this many times its size, and no further: an
// archive of layers is a few times its gzip, a file made to fill the disk is a thousand times.
export const GUNZIP_FLOOR = 1024 * MiB;
export const GUNZIP_RATIO = 100;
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
    registerLayerDecompressor('zstd', () => zlibPair(zlib.createZstdDecompress({ chunkSize: INFLATE_CHUNK }), zstdFrameWalker()));
  }
}

// The states of a zstd stream's frame structure (RFC 8878 section 3), see zstdFrameWalker().
const Z_MAGIC = 0; // between frames, or reading the 4 bytes that open one
const Z_DESCRIPTOR = 1; // the Frame_Header_Descriptor byte
const Z_SKIP = 2; // over `remaining` bytes, then on to `then`
const Z_BLOCK = 3; // the 3-byte Block_Header
const Z_SKIPPABLE_SIZE = 4; // the 4-byte size of a skippable frame
const Z_CHECKSUM = 5; // the 4-byte Content_Checksum that closes a frame (only ever entered, never rested in)
const Z_PADDING = 6; // zero bytes after the last frame, which are dropped like gzip's trailing zeros
const Z_BAD = 7; // not a frame structure; the decompressor reports that itself
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const SKIPPABLE_MAGIC = [0x50, 0x2a, 0x4d, 0x18]; // 0x184D2A5? little-endian; the low nibble of the first byte is free
const ZSTD_BLOCK_MAX = 128 * 1024;

/**
 * Follows the frame structure of a zstd stream without decoding it. node:zlib's zstd decompressor
 * has two faults here, measured on Node 22.23 and 24.19 (Node 24.22 has neither):
 *   - input that ends inside a frame ends the stream without an error (a cut gzip stream raises
 *     "unexpected end of file"), so a layer cut in half indexes as the files whose bytes arrived;
 *   - when one write holds the end of a frame and the start of the next, the rest of the write is
 *     dropped: a layer of several frames (pzstd, concatenated .zst files) comes out as its first.
 * `split(chunk)` returns the chunk in pieces, none of which has a frame end before its last
 * byte, so that each can be written on its own, and without zero bytes that follow a frame
 * (padding; gzip ignores trailing zeros too, and Node 24.22 does for zstd); `cut` tells whether
 * the input so far stops inside a frame. A byte that does not fit the frame format puts the
 * walker in a state that never splits and never reports a cut: the decompressor's own error is
 * the one to show.
 * @returns {{ split(chunk: Uint8Array): Uint8Array[], readonly cut: boolean }}
 */
export function zstdFrameWalker() {
  let state = Z_MAGIC;
  let have = 0; // bytes taken of the field being read (magic, block header, size)
  let acc = 0;
  let skippable = false;
  let remaining = 0;
  let then = Z_MAGIC;
  let checksum = false;
  let frameEnded = false;
  let sawFrame = false;

  function enter(next) {
    state = next;
    have = 0;
    acc = 0;
    if (next === Z_MAGIC) frameEnded = sawFrame = true;
    else if (next === Z_CHECKSUM) skip(4, Z_MAGIC);
  }
  function skip(count, next) {
    if (count === 0) {
      enter(next);
      return;
    }
    state = Z_SKIP;
    remaining = count;
    then = next;
  }

  return {
    split(chunk) {
      const pieces = [];
      let start = 0;
      let i = 0;
      while (i < chunk.length && state !== Z_BAD) {
        switch (state) {
          case Z_SKIP: {
            const n = Math.min(remaining, chunk.length - i);
            i += n;
            remaining -= n;
            if (remaining === 0) enter(then);
            break;
          }
          case Z_MAGIC: {
            const b = chunk[i++];
            if (have === 0 && b === 0 && sawFrame) {
              state = Z_PADDING;
              start = i;
              break;
            }
            if (have === 0) skippable = (b & 0xf0) === SKIPPABLE_MAGIC[0];
            if (have === 0 ? !skippable && b !== ZSTD_MAGIC[0] : b !== (skippable ? SKIPPABLE_MAGIC : ZSTD_MAGIC)[have]) {
              state = Z_BAD;
            } else if (++have === 4) {
              enter(skippable ? Z_SKIPPABLE_SIZE : Z_DESCRIPTOR);
            }
            break;
          }
          case Z_DESCRIPTOR: {
            const d = chunk[i++];
            if (d & 0x08) { // the reserved bit
              state = Z_BAD;
              break;
            }
            const single = (d & 0x20) !== 0;
            const sizeFlag = d >> 6;
            const contentSize = sizeFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][sizeFlag];
            checksum = (d & 0x04) !== 0;
            skip((single ? 0 : 1) + [0, 1, 2, 4][d & 3] + contentSize, Z_BLOCK);
            break;
          }
          case Z_BLOCK: {
            acc |= chunk[i++] << (8 * have);
            if (++have < 3) break;
            const last = (acc & 1) !== 0;
            const type = (acc >> 1) & 3;
            const size = acc >> 3;
            if (type === 3 || size > ZSTD_BLOCK_MAX) {
              state = Z_BAD;
              break;
            }
            // An RLE block's size is what it unpacks to; it is stored as one byte.
            skip(type === 1 ? 1 : size, !last ? Z_BLOCK : checksum ? Z_CHECKSUM : Z_MAGIC);
            break;
          }
          case Z_SKIPPABLE_SIZE:
            acc += chunk[i++] * 2 ** (8 * have);
            if (++have === 4) skip(acc, Z_MAGIC);
            break;
          case Z_PADDING:
            while (i < chunk.length && chunk[i] === 0) i++;
            start = i;
            if (i < chunk.length) state = Z_BAD; // not padding: the rest goes to the decompressor, which says what it is
            break;
          default:
            state = Z_BAD;
        }
        if (frameEnded) {
          frameEnded = false;
          if (i < chunk.length) {
            pieces.push(chunk.subarray(start, i));
            start = i;
          }
        }
      }
      if (start < chunk.length) pieces.push(chunk.subarray(start));
      return pieces;
    },
    /** True when the bytes pushed end inside a frame (or inside the 4 bytes that open one): more are missing. */
    get cut() {
      return state !== Z_BAD && state !== Z_PADDING && !(state === Z_MAGIC && have === 0);
    },
  };
}

/**
 * A { writable, readable } pair over a node zlib stream, back-pressured on both sides. The
 * next compressed chunk is taken once zlib has consumed the last, and zlib is paused while
 * the reader has not taken what it already produced. Through Duplex.toWeb (and Node's own
 * DecompressionStream) the file was read far ahead of the inflate: a 3.3 GB layer blob sat
 * in memory whole (measured on pytorch/pytorch:2.5.1-cuda12.4-cudnn9-devel, Node 22.23).
 *
 * `framing`, when given, sees every compressed chunk before zlib does: zlib is written the pieces
 * it splits a chunk into, one at a time, and when the input has ended with `cut` the stream fails
 * with zlib's own "unexpected end of file" error. That is for decompressors that make neither
 * of those themselves (zstd, see zstdFrameWalker).
 * @param {import('node:zlib').Gunzip | import('node:stream').Transform} z
 * @param {{ split(chunk: Uint8Array): Uint8Array[], readonly cut: boolean }} [framing]
 */
export function zlibPair(z, framing) {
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
    async write(chunk) {
      for (const piece of framing ? framing.split(chunk) : [chunk]) {
        await new Promise((resolve, reject) => {
          z.write(piece, (err) => (err ? reject(err) : resolve()));
        });
      }
    },
    close() {
      if (framing?.cut) {
        const err = Object.assign(new Error('unexpected end of file'), { code: 'Z_BUF_ERROR', errno: -5 });
        z.destroy(err);
        return Promise.reject(err);
      }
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

// The only variables a container engine command is started with. In CI the supervisor's
// environment carries the job's tokens and cloud keys (GITHUB_TOKEN, CI_JOB_TOKEN, AWS_*,
// NPM_TOKEN, ...); none of that is the engine's business, and docker's CLI plugins and
// credential helpers would be handed it too. What is kept is what docker, podman and nerdctl
// read to find their daemon or socket, their configuration and credentials files, a proxy and
// CA certificates, plus what any program needs to start. A credential helper that reads cloud
// keys from the environment (docker-credential-ecr-login, -gcloud) gets none: log in first.
export const ENGINE_ENV = Object.freeze([
  // Any program: where to find executables, the user and home (docker and podman find
  // ~/.docker, ~/.config/containers and rootless storage from these), temporary files, locale.
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE',
  // Rootless podman, docker and nerdctl: the runtime directory holds the socket, and
  // XDG_CONFIG_HOME / XDG_DATA_HOME move the configuration and the image storage;
  // podman's systemd cgroup manager talks to the user's bus.
  'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'DBUS_SESSION_BUS_ADDRESS',
  // docker: the daemon and context, the config directory (credentials), TLS to a remote
  // daemon, the API version, the platform a pull picks, content trust. An ssh:// DOCKER_HOST
  // starts ssh, which needs the agent.
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY',
  'DOCKER_API_VERSION', 'DOCKER_DEFAULT_PLATFORM', 'DOCKER_CONTENT_TRUST', 'DOCKER_CONTENT_TRUST_SERVER', 'SSH_AUTH_SOCK',
  // podman: a remote service or named connection, its configuration, storage and registries
  // files, the registry credentials file.
  'CONTAINER_HOST', 'CONTAINER_CONNECTION', 'CONTAINER_SSHKEY', 'CONTAINERS_CONF', 'CONTAINERS_CONF_OVERRIDE',
  'CONTAINERS_STORAGE_CONF', 'CONTAINERS_REGISTRIES_CONF', 'REGISTRY_AUTH_FILE',
  // nerdctl: the containerd socket, namespace and snapshotter, its configuration file.
  'CONTAINERD_ADDRESS', 'CONTAINERD_NAMESPACE', 'CONTAINERD_SNAPSHOTTER', 'NERDCTL_TOML',
  // A pull through a proxy (Go reads either case) and a private CA.
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Windows: what a process needs to start and Go needs to find the profile and its folders.
  'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'USERNAME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'ProgramData', 'ProgramFiles',
]);

/**
 * The environment for a container engine command: the ENGINE_ENV variables that `env` has.
 * Windows names are matched without regard to case, as Windows does.
 * @returns {Record<string, string>}
 */
export function engineEnv(env = process.env, platform = process.platform) {
  const fold = platform === 'win32' ? (k) => k.toUpperCase() : (k) => k;
  const keep = new Set(ENGINE_ENV.map(fold));
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string' && keep.has(fold(k))) out[k] = v;
  }
  // The engine is looked up in PATH: never in the working directory, which a relative or empty entry stands for.
  const path = Object.keys(out).find((k) => fold(k) === 'PATH');
  if (path !== undefined) {
    const p = platform === 'win32' ? win32 : posix;
    out[path] = out[path].split(p.delimiter).filter((d) => p.isAbsolute(d)).join(p.delimiter);
    // An empty PATH means the working directory as well.
    if (out[path] === '' && platform !== 'win32') out[path] = '/usr/local/bin:/usr/bin:/bin';
  }
  return out;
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
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, env: engineEnv() });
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

/**
 * A directory for spooled archives, for a run without the supervisor (which makes and removes its own, with an owner file
 * that cli/supervise.mjs sweep() goes by). Only the in-process main() of cli/main.mjs uses this one, and removes it in its
 * finally and on SIGINT or SIGTERM. It has no owner file and a name sweep() does not match (`reslim-` and six characters),
 * so that sweep() never mistakes it for one of its own.
 */
export async function makeWorkdir() {
  const dir = await mkdtemp(join(tmpdir(), 'reslim-main-'));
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
    const why = saved.stderr.trim().split('\n').pop() || `exit ${saved.code}`;
    const next = /no such image/i.test(why) ? '; build or pull it first, or pass a `docker save` archive' : '';
    throw new InputError(`${engine} save ${ref} failed: ${why}${next}`);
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

// Domain suffixes reserved for names that never resolve on the public internet: loopback
// (RFC 6761), multicast DNS (RFC 6762), home networks (RFC 8375), private use (ICANN, 2024).
const LOCAL_SUFFIXES = ['.localhost', '.local', '.home.arpa', '.internal'];

// Public wildcard-DNS and loopback-alias domains: a name under them resolves to the address it
// spells (nip.io, sslip.io, xip.io, traefik.me: `10.0.0.5.nip.io`, `10-0-0-5.sslip.io`,
// `0a000005.nip.io`, `--1.sslip.io`) or always to loopback (localtest.me, lvh.me, vcap.me,
// lacolhost.com, local.gd). Each is a way to name a private address with a public name.
// (`localhost.run` is left out: it is a tunnel service that publishes local servers, it does
// not resolve to a private address.)
const WILDCARD_DNS_DOMAINS = [
  'nip.io', 'sslip.io', 'xip.io', 'traefik.me', 'localtest.me', 'lvh.me', 'vcap.me', 'lacolhost.com', 'local.gd',
];

const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
// Four octets joined by dots or by dashes, on label boundaries or inside a label
// (`10.0.0.5.example.com`, `10-0-0-5.sslip.io`, `ip-10-0-0-5.ec2.internal`).
const EMBEDDED_IPV4 = new RegExp(`(?:^|[.-])${OCTET}([.-])${OCTET}\\1${OCTET}\\1${OCTET}(?:$|[.-])`);
// A label holding an IPv4 as eight hex digits (`0a000005.nip.io`).
const HEX_IPV4_LABEL = /^[0-9a-f]{8}$/;
// A label holding an IPv6 with dashes for colons: `--1`, `fe80--1`, `2001-db8--1`, or all eight
// groups. Hex digits and dashes only, so an `xn--` (punycode) label is not one.
const DASHED_IPV6_LABEL = /^(?:(?:[0-9a-f]{1,4}-){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}(?:-[0-9a-f]{1,4}){0,6})?--(?:[0-9a-f]{1,4}(?:-[0-9a-f]{1,4}){0,6})?)$/;

/**
 * The registry host of an image reference when it names a local or private network
 * address, else null (Docker Hub, or a public name). The registry is the first path
 * component when it has a `.` or `:`, is `localhost` or has a capital letter, as docker
 * reads a reference; otherwise the image is on Docker Hub. A host is local when it is an
 * IP literal (v6 in brackets; v4 in any form a resolver accepts, so any name whose last
 * label is a number), `localhost`, a single label without a dot, under a reserved
 * suffix, under a wildcard-DNS or loopback-alias domain (`127.0.0.1.nip.io`,
 * `localtest.me`), or when the name spells an address (`10.0.0.5.example.com`,
 * `10-0-0-5.sslip.io`, `ip-10-0-0-5.ec2.internal`, an eight-digit hex label, dashed IPv6).
 *
 * This reads the name only and never asks DNS: a lookup would itself contact whatever name
 * a Dockerfile picked, and its answer can change between the check and the pull. The
 * residual risk is a custom domain whose DNS points at a private address, which no syntax
 * check can see. Naming the registry with --base (`explicit`) is how to opt in to a
 * private registry.
 */
export function localRegistry(ref) {
  if (typeof ref !== 'string') return null;
  const slash = ref.indexOf('/');
  if (slash < 0) return null;
  const first = ref.slice(0, slash);
  if (!/[.:]/.test(first) && first !== 'localhost' && first === first.toLowerCase()) return null;
  if (first.startsWith('[')) return first;
  const host = first.replace(/:[0-9]*$/, '').toLowerCase().replace(/\.+$/, '');
  const labels = host.split('.');
  if (labels.length < 2 || /^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])
    || LOCAL_SUFFIXES.some((s) => host.endsWith(s))
    || WILDCARD_DNS_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))
    || EMBEDDED_IPV4.test(host)
    || labels.some((l) => HEX_IPV4_LABEL.test(l) || DASHED_IPV6_LABEL.test(l))) return first;
  return null;
}

/** The last line an engine wrote to stderr, made short, or its exit code. */
function engineMessage(r) {
  const line = r.stderr.trim().split('\n').pop()?.trim() || `exit ${r.code}`;
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/**
 * `docker image inspect` of the base image, when it is present locally (or
 * after a pull, when `pull` is set), and the number of entries in its history.
 * A base image on a local or private registry is pulled only when it was named
 * with --base (`explicit`): a FROM line comes from whoever wrote the Dockerfile,
 * a pull request's included, and must not make the runner reach into its network.
 * Null when the image cannot be inspected and there is nothing to say; when a
 * pull was refused or failed, `inspect` is null and `warning` says why. Never throws.
 * @returns {Promise<{ inspect: string|null, historyCount: number|null, warning?: string, pullWarning?: 'refused'|'failed' }|null>}
 */
export async function inspectBase(engine, ref, { pull = false, platform = null, explicit = false } = {}) {
  if (engine === null || !isImageReference(ref)) return null;
  let r = await run(engine, ['image', 'inspect', '--', ref]);
  let warning;
  /** @type {'refused'|'failed'|undefined} */
  let pullWarning;
  if (r.code !== 0 && pull) {
    const local = explicit ? null : localRegistry(ref);
    if (local !== null) {
      pullWarning = 'refused';
      warning = `--pull-base: ${ref} was not pulled: its registry ${local} is a local or private address `
        + '(an IP address, localhost or a name without a dot). Pull it before the run, or name it with --base.';
    } else {
      const args = ['pull', '--quiet', ...(platform && PLATFORM.test(platform) ? ['--platform', platform] : []), '--', ref];
      const pulled = await run(engine, args);
      if (pulled.code === 0) r = await run(engine, ['image', 'inspect', '--', ref]);
      else {
        pullWarning = 'failed';
        warning = `--pull-base: ${engine} pull ${ref} failed: ${engineMessage(pulled)}`;
      }
    }
  }
  if (r.code === 0 && r.stdout.length >= ENGINE_OUTPUT_LIMIT) {
    // The output was cut at the cap, so it is not JSON any more: say so, instead of letting the image look missing.
    warning = `${engine} image inspect ${ref}: the output reached the limit of ${ENGINE_OUTPUT_LIMIT / MiB} MiB and was not used`;
  }
  if (r.code !== 0 || r.stdout.length >= ENGINE_OUTPUT_LIMIT) {
    return warning === undefined ? null : { inspect: null, historyCount: null, warning, pullWarning };
  }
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
  // "Dockerfile" given for the Dockerfile reads "Dockerfile: …", not "Dockerfile Dockerfile: …".
  const label = shown === what ? what : `${what} ${shown}`;
  let info;
  try {
    info = await stat(path);
  } catch (e) {
    throw new InputError(`${label}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
  }
  if (!info.isFile()) throw new InputError(`${label}: not a regular file`);
  if (info.size > limit) throw new InputError(`${label}: ${info.size} bytes, over the limit of ${limit}`);
  try {
    return await readFile(path, 'utf8');
  } catch (e) {
    throw new InputError(`${label}: ${e.message}`);
  }
}

const STALE_TEMP_MS = 60 * 60 * 1000;

/** True when a process of this number exists (EPERM: another user's). */
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/**
 * Removes the temporary files a killed run left beside a file it was writing: named as
 * writeFileAtomic names them, regular, this user's, an hour old (a write takes milliseconds), and
 * named by a process that no longer runs.
 */
async function removeStaleTemps(dir, name, now = Date.now()) {
  const uid = process.getuid?.();
  for (const entry of await readdir(dir).catch(() => [])) {
    if (!entry.startsWith(`.${name}.`) || !/^\d+\.[0-9a-f]{12}\.tmp$/.test(entry.slice(name.length + 2))) continue;
    const at = join(dir, entry);
    const info = await lstat(at).catch(() => null);
    if (info === null || !info.isFile() || (uid !== undefined && info.uid !== uid) || info.mtimeMs + STALE_TEMP_MS > now) continue;
    // The process that named it is gone (a live one, or one with that number now, keeps it).
    const pid = Number(entry.slice(name.length + 2).split('.')[0]);
    if (processAlive(pid)) continue;
    await unlink(at).catch(() => {});
  }
}

/**
 * Replaces a file's content in one step: the text goes to a new file beside
 * the target, is flushed, and is renamed over it, so a crash leaves either the
 * old file or the new one. The file's mode is kept. Where the directory does
 * not allow a new file (a single bind-mounted file), the target is written in
 * place.
 *
 * `follow` (the default): a symbolic link at `target` is followed and stays a
 * link. `follow: false` is for a path already resolved to where the file really
 * is (cli/plan.mjs guardWrite, which also checked it is in the working
 * directory): a symbolic link there now was put there since, and is refused.
 *
 * Either way the file written is the resolved path, and right before the
 * rename its directory must still resolve to itself (no directory on the way
 * became a link since) and the file must not be a link. `rename` never follows
 * a link at its destination: one planted after that check is replaced, not
 * written through. What stays open is a directory on the way swapped for a
 * link between that check and the rename: Node has no rename relative to an
 * open directory (renameat), and it takes a concurrent writer inside the
 * working directory, timed to a few system calls, which could as well rewrite
 * the file itself. Accepted for that reason.
 */
export async function writeFileAtomic(target, text, { follow = true } = {}) {
  const real = !follow ? target : await realpath(target).catch(async (e) => {
    if (e.code !== 'ENOENT') throw e;
    // Not there yet (or a link that leads nowhere, refused below): the name in its real directory.
    return join(await realpath(dirname(target)), basename(target));
  });
  const dir = dirname(real);
  const refuse = (why) => new Error(`refused to write ${real}: ${why}`);
  const info = await lstat(real).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (info?.isSymbolicLink()) throw refuse('it is a symbolic link');
  const mode = info === null ? 0o644 : info.mode & 0o7777;
  const unchanged = async () => {
    if (await realpath(dir) !== dir) throw refuse('a directory on the way to it has become a symbolic link');
    if (await lstat(real).then((x) => x.isSymbolicLink(), () => false)) throw refuse('it has become a symbolic link');
  };
  await removeStaleTemps(dir, basename(real));
  const tmp = join(dir, `.${basename(real)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fh;
  try {
    fh = await open(tmp, 'wx', mode);
  } catch (e) {
    if (!['EACCES', 'EPERM', 'EROFS'].includes(e.code)) throw e;
    await unchanged();
    // O_NOFOLLOW is not there on Windows: there the check just made is the only one.
    const direct = await open(real, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0), mode)
      .catch((err) => {
        throw err?.code === 'ELOOP' ? refuse('it has become a symbolic link') : err;
      });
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
    await unchanged();
    await rename(tmp, real);
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await rm(tmp, { force: true });
    throw e;
  }
}
