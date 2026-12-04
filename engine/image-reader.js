// image-reader.js — ImageSource → ImageIndex (pass 1); hash pass (pass 2).
//
// Pass 1 (indexImage):
//   1. Walks the outer tar's headers with range reads; blob bodies are not read.
//      At most 100,000 members whose names add up to at most 32 Mi characters
//      (beyond either → IMAGE_TOO_LARGE).
//   2. Reads the small JSON documents it needs (manifest.json, index.json,
//      nested indexes, image manifests, the config), each ≤ jsonBlobLimit.
//   3. Picks the image (MULTI_IMAGE_TAR rules below) and checks the magic of
//      every layer blob, so a zstd layer stops the run before any layer is read.
//   4. Streams the layer blobs in layer order (gzip through
//      DecompressionStream) and records every entry.
//   Every blob byte is read at most once, and nothing is buffered beyond the
//   retention caps. Layers are read in layer order rather than outer-tar order
//   because `docker save` writes blobs sorted by digest with index.json and
//   manifest.json last; only layer order lets onCapture report
//   (layer, file) in layer-then-tar order while the bytes stream.
//
// Images: an image is *present* when its config blob and every layer blob are
// in the tar. Candidates come from manifest.json entries and from index.json
// (nested indexes followed). Descriptors marked
// `vnd.docker.reference.type: attestation-manifest` or `io.containerd.manifest.subject`,
// manifests with a `subject`, manifests whose layers are none of them a filesystem
// layer (in-toto statements), and manifests whose config is not an image config
// (attestations, other OCI artifacts), are not images. Candidates are identified by config digest, so manifest.json and
// index.json describing the same image count once. 0 present → NO_MANIFEST;
// more than 1 → MULTI_IMAGE_TAR. Windows images, and present images with
// foreign/non-distributable layers → UNSUPPORTED_LAYOUT.
//
// Entries: FileEntry.ordinal is the entry's position among the layer tar's
// entries (PAX/GNU extension headers folded). Dropped entries (the root
// directory, AUFS metadata) still use up a position, so ordinals can skip.
// LayerInfo.contentBytes is the sum of h.size over every regular-file entry
// in the layer tar, whatever its name: whiteout and AUFS rules decide what
// is visible, never what is counted. Data held by an entry that is not a
// FileEntry of type 'file' (a marker or dropped entry with a body) is
// LayerInfo.markerBytes, and reported in the AUFS_PLINK_IGNORED /
// WHITEOUT_INVALID warnings' bytes: contentBytes = Σ FileEntry.size + markerBytes.
// A whiteout of no name, `.` or `..` stops the run (WHITEOUT_NAME_INVALID), as
// it stops containerd's apply; so does an entry size that is negative or not a
// safe integer (NOT_A_TAR). An opaque marker at the image root keeps path ''.
//
// ElfInfo: a probe runs on every regular file whose first bytes are the ELF
// magic. elfTotalLimit caps the heap the kept ElfInfo sections take, counted
// as ELF_SECTION_BYTES per section plus, for each distinct section name (names
// are shared across files), ELF_NAME_BYTES and its length. Once it is reached,
// later ELF files are read only as far as their header and get `truncated: true`;
// the file that crosses it is kept whole, so it can overshoot by one file's tables.
//
// Pass 2 (hashEntries) returns HashResult[] in the order of `files`
// (duplicates dropped). The array carries a non-enumerable `warnings`
// property with HASH_FAILED / SUBTLE_CRYPTO_UNAVAILABLE entries.
//
// Warning codes (module 'image-reader'):
//   HISTORY_UNRECONCILED, CAPTURE_BUDGET_EXCEEDED, SPARSE_ENTRY, LARGE_IMAGE,
//   HASH_FAILED, SUBTLE_CRYPTO_UNAVAILABLE, and
//   AUFS_PLINK_IGNORED    root-level .wh..wh.aufs/.wh..wh.plnk/.wh..wh.orph entries; dropped
//                         (details.bytes: their data, which still counts toward contentBytes
//                         and markerBytes)
//   JSON_BLOB_TOO_LARGE   a manifest/index/config document exceeds jsonBlobLimit; treated as absent
//   JSON_BLOB_INVALID     a manifest/index/config document is not valid JSON; treated as absent
//   MANIFEST_ENTRY_INVALID  a manifest.json entry lacks Config or Layers; skipped
//   HARDLINK_TARGET_MISSING  a hard link names a path not earlier in the same layer
//   WHITEOUT_INVALID      a whiteout, opaque or root entry that carries file data; details.bytes
//                         is that data, which counts toward contentBytes and markerBytes but
//                         is in no FileEntry
//   ELF_BUDGET_EXCEEDED   elfTotalLimit reached; later ELF files are `truncated`
// tar-reader warnings from a layer are passed on with details.layer added.

import { EngineError, ErrorCode, WarningCode, makeWarning } from './errors.js';
import { readTar } from './tar-reader.js';
import { createElfProbe } from './elf-probe.js';
import { summarizeDpkgStatus } from './dpkg-status.js';
import { parseConfigHistory } from './history-json.js';
import { metadataEssentials } from './pkgdb/pip.js';
import { START_FILE_LIMIT, startPaths } from './start-files.js';

const MODULE = 'image-reader';
const MiB = 1024 * 1024;
const HASH_CHUNK = 4 * MiB;
const LARGE_IMAGE_ENTRIES = 1_000_000;
const WARN_EXAMPLES = 20;
const DROPPED_LIST_MAX = 1000;
const MAX_DESCRIPTORS = 1000;
const MAX_OUTER_ENTRIES = 100_000;
const MAX_OUTER_NAME_CHARS = 32 * MiB;
const DPKG_SUMMARY_ENTRIES = 500_000;

// Layer decompressors by LayerInfo.compression. gzip is built in (DecompressionStream);
// an environment that can inflate zstd registers it (the CLI does, with node:zlib).
const DECOMPRESSORS = new Map([['gzip', () => new DecompressionStream('gzip')]]);

/**
 * @param {'zstd'} name
 * @param {() => { readable: ReadableStream<Uint8Array>, writable: WritableStream<Uint8Array> }} factory
 */
export function registerLayerDecompressor(name, factory) {
  DECOMPRESSORS.set(name, factory);
}

/** Removes a registered decompressor (gzip stays); for tests that must not depend on what else registered one. */
export function unregisterLayerDecompressor(name) {
  if (name !== 'gzip') DECOMPRESSORS.delete(name);
}

/** The decompressor registered for `name`, or undefined; tests save it to restore it afterwards. */
export function layerDecompressor(name) {
  return DECOMPRESSORS.get(name);
}

export const DEFAULT_READER_OPTIONS = Object.freeze({
  captureFileLimit: 16 * MiB,
  captureTotalLimit: 64 * MiB,
  elfTableLimit: 1 * MiB,
  elfTotalLimit: 64 * MiB,
  jsonBlobLimit: 4 * MiB,
  // Small files of the directories package managers rewrite are kept from pass 1, so that
  // comparing them with a later layer's copy does not mean inflating their whole layer again.
  keepFileLimit: 4 * MiB,
  keepTotalLimit: 96 * MiB,
  // A run costs about 750 bytes of peak resident memory per entry (measured with the CLI on
  // Linux x86-64, Node 22: 734 MB for 1,000,000 entries, 1.53 GB for 2,000,000, 2.24 GB for
  // 3,000,000; 50-character names), about 200 of them the FileEntry itself. The cost grows with
  // the path length (1.79 GB for 2,000,000 entries with 130-character paths), so this cap keeps a
  // run under about 1.8 GB within the path budget below.
  maxEntries: 2_000_000,
  maxLayers: 1000,
  // Linux's PATH_MAX: a longer name cannot be created when the layer is unpacked.
  maxPathLength: 4096,
  maxPathBytesTotal: 256 * MiB,
  hash: true,
  yieldEveryMs: 50,
});

const INDEX_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);
const MANIFEST_TYPES = new Set([
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
]);
const CONFIG_TYPES = new Set([
  'application/vnd.oci.image.config.v1+json',
  'application/vnd.docker.container.image.v1+json',
]);
const FOREIGN_LAYER = /foreign|nondistributable/;
// Filesystem layers: docker (image.rootfs.diff.tar…) and OCI (image.layer.v1.tar…, nondistributable ones too).
const FS_LAYER = /\.image\.rootfs\.|\.image\.layer\./;

const utf8 = new TextDecoder('utf-8');

// ================================================================== pass 1

/**
 * @param {import('./types.js').ImageSource} source
 * @param {Partial<import('./types.js').ReaderOptions>} opts
 * @param {import('./types.js').ReaderHooks} [hooks]
 * @returns {Promise<import('./types.js').ImageIndex>}
 */
export async function indexImage(source, opts, hooks) {
  const o = { ...DEFAULT_READER_OPTIONS };
  for (const [k, v] of Object.entries(opts ?? {})) if (v !== undefined) o[k] = v;
  const run = new Run(source, o, hooks ?? {});

  const outer = await listOuterTar(source);
  run.bytesDone = 0;
  const image = await selectImage(run, outer);
  const layers = await planLayers(run, outer, image);

  const index = {
    schemaVersion: 1,
    sourceKind: 'tar',
    layout: image.layout,
    imageId: image.imageId,
    repoTags: image.repoTags,
    architecture: str(image.config.architecture),
    os: str(image.config.os),
    layers: [],
    history: parseConfigHistory(image.config.history),
    files: run.files,
    captured: [],
    dpkgSummaries: run.dpkgSummaries,
    config: configSubset(image.config),
    warnings: run.warnings,
  };
  // The files the start command may run are captured too, for the rules to read (start-files.js).
  run.startPaths = startPaths(index.config);

  for (const plan of layers) {
    index.layers.push(await readLayer(run, plan));
  }
  run.progress('done');

  KEPT.set(index, run.kept);
  reconcileHistory(index, run);
  index.captured = [...run.retained.values()];
  if (run.dropped.length > 0) {
    run.warn(WarningCode.CAPTURE_BUDGET_EXCEEDED, 'warn',
      `Package database copies over the ${o.captureTotalLimit}-byte capture budget were released, lowest layers first.`,
      {
        limit: o.captureTotalLimit,
        droppedCount: run.dropped.length,
        dropped: run.dropped.slice(0, DROPPED_LIST_MAX),
      });
  }
  return index;
}

class Run {
  constructor(source, opts, hooks) {
    this.source = source;
    this.opts = opts;
    this.hooks = hooks;
    this.warnings = [];
    this.files = [];
    this.dpkgSummaries = [];
    this.dpkgSummaryEntries = 0;
    this.dpkgSummaryWarned = false;
    this.retained = new Map();   // path → CapturedFile, ascending (layer, file) order
    this.retainedBytes = 0;
    this.dropped = [];
    this.pathBytes = 0;
    this.contentBytes = 0;       // over all layers; see addBytes
    this.tarBytes = 0;
    this.kept = new Map();      // file index → its bytes (see keepFileLimit)
    this.keptBytes = 0;
    this.elfBytes = 0;
    this.elfNames = new Map();   // section name → the one string every ElfSection with it shares
    this.elfBudgetWarned = false;
    this.largeWarned = false;
    this.bytesDone = 0;
    this.lastYield = Date.now();
    this.detail = '';
  }

  warn(code, severity, message, details) {
    this.warnings.push(makeWarning(MODULE, code, severity, message, details));
  }

  progress(detail = this.detail) {
    this.hooks.onProgress?.({
      phase: 'index',
      bytesDone: this.bytesDone,
      bytesTotal: this.source.size,
      detail,
    });
  }

  async tick() {
    const now = Date.now();
    if (now - this.lastYield < this.opts.yieldEveryMs) return;
    this.lastYield = now;
    this.progress();
    await macrotask();
  }

  capture(entry, fileIndex, bytes, truncated) {
    const { path, layer } = entry;
    this.hooks.onCapture?.({ path, layer, file: fileIndex, bytes, truncated });

    if (path === 'var/lib/dpkg/status') {
      const last = this.dpkgSummaries[this.dpkgSummaries.length - 1];
      const replaces = Boolean(last) && last.layer === layer;
      if (replaces) this.dpkgSummaryEntries -= last.entries.length;
      // Every layer may rewrite the file, so the summaries share one budget.
      const room = Math.max(0, DPKG_SUMMARY_ENTRIES - this.dpkgSummaryEntries);
      const summary = summarizeDpkgStatus(bytes, layer, room + 1);
      if (summary.entries.length > room) {
        summary.entries.length = room;
        if (!this.dpkgSummaryWarned) {
          this.dpkgSummaryWarned = true;
          this.warn('DPKG_SUMMARY_TRUNCATED', 'warn',
            `The dpkg status files list more than ${DPKG_SUMMARY_ENTRIES} packages across the layers; the summaries stop there.`,
            { limit: DPKG_SUMMARY_ENTRIES, layer });
        }
      }
      this.dpkgSummaryEntries += summary.entries.length;
      if (replaces) this.dpkgSummaries[this.dpkgSummaries.length - 1] = summary;
      else this.dpkgSummaries.push(summary);
    }

    const previous = this.retained.get(path);
    if (previous) {
      this.retained.delete(path);
      this.retainedBytes -= previous.bytes.length;
    }
    this.retained.set(path, { path, layer, file: fileIndex, bytes, truncated });
    this.retainedBytes += bytes.length;
    while (this.retainedBytes > this.opts.captureTotalLimit) {
      const [lowestPath, lowest] = this.retained.entries().next().value;
      this.retained.delete(lowestPath);
      this.retainedBytes -= lowest.bytes.length;
      this.dropped.push({ path: lowest.path, layer: lowest.layer, file: lowest.file, bytes: lowest.bytes.length });
    }
  }
}

// ------------------------------------------------------------- outer tar

/**
 * Header-only walk of the outer tar.
 * @returns {Promise<Map<string, {name: string, kind: string, size: number, dataOffset: number, linkname: string}>>}
 */
async function listOuterTar(source) {
  const entries = new Map();
  let nameChars = 0;
  // Members, not names: a name written again replaces its entry, but each header still costs a read.
  let members = 0;
  if (source.size < 512) {
    throw new EngineError(ErrorCode.NOT_A_TAR, `Not a tar archive: ${source.name} is only ${source.size} bytes.`, { offset: 0 });
  }
  let offset = 0;
  while (offset < source.size) {
    if (source.size - offset < 512) {
      const rest = await readRange(source, offset, source.size);
      if (rest.some((b) => b !== 0)) {
        throw new EngineError(ErrorCode.TRUNCATED_TAR,
          `${source.name} is truncated: it ends at byte ${source.size}, inside a tar header.`,
          { offset: source.size, entryOffset: offset });
      }
      break;
    }
    const entry = await headerAt(source, offset);
    if (!entry) break;
    const { header } = entry;
    if (header.typeflag === 'S') {
      throw new EngineError(ErrorCode.UNSUPPORTED_LAYOUT,
        `The outer tar has a sparse entry (${header.name}); docker save never writes one.`,
        { offset: offset + entry.offset });
    }
    const dataOffset = offset + entry.offset + 512;
    if (dataOffset + header.size > source.size) {
      throw new EngineError(ErrorCode.TRUNCATED_TAR,
        `${source.name} is truncated: ${header.name} needs ${header.size} bytes from offset ${dataOffset}, `
        + `but the file ends at ${source.size}.`,
        { offset: source.size, entryOffset: offset + entry.offset });
    }
    if (++members > MAX_OUTER_ENTRIES) {
      throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
        `${source.name} holds more than ${MAX_OUTER_ENTRIES} archive members; an image archive holds one per blob.`,
        { limit: MAX_OUTER_ENTRIES });
    }
    // A PAX or GNU long name can run to 8 MiB, and every member's name is kept.
    nameChars += header.name.length + header.linkname.length;
    if (nameChars > MAX_OUTER_NAME_CHARS) {
      throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
        `The member names of ${source.name} add up to more than ${MAX_OUTER_NAME_CHARS} characters; `
        + 'an image archive names its blobs in well under a hundred each.',
        { limit: MAX_OUTER_NAME_CHARS });
    }
    const name = normalizePath(header.name);
    const kind = header.typeflag === '2' ? 'symlink'
      : header.typeflag === '1' ? 'hardlink'
        : header.typeflag === '5' ? 'dir'
          : header.typeflag === '0' || header.typeflag === '7' ? 'file' : 'other';
    if (name !== '') {
      entries.set(name, { name, kind, size: header.size, dataOffset, linkname: header.linkname });
    }
    offset = dataOffset + Math.ceil(header.size / 512) * 512;
  }
  return entries;
}

// A plain header is 512 bytes; the window grows (x16) only for a PAX or GNU long-name record
// that does not fit. The source reads the whole window it is asked for, so a large starting
// window costs that much per member.
const HEADER_WINDOW = 1024;

async function headerAt(source, offset) {
  let window = HEADER_WINDOW;
  for (;;) {
    const end = Math.min(source.size, offset + window);
    const tar = readTar(source.open(offset, end));
    const it = tar[Symbol.asyncIterator]();
    try {
      const { done, value } = await it.next();
      return done ? null : value;
    } catch (err) {
      if (err.code === ErrorCode.TRUNCATED_TAR && end < source.size) {
        window *= 16;
        continue;
      }
      if (err.code === ErrorCode.NOT_A_TAR && offset > 0) {
        const at = offset + (err.details?.offset ?? 0);
        throw new EngineError(ErrorCode.NOT_A_TAR, `Invalid tar header at offset ${at} of ${source.name}.`, { offset: at });
      }
      if (err.code === ErrorCode.TRUNCATED_TAR) {
        const at = offset + (err.details?.offset ?? 0);
        throw new EngineError(ErrorCode.TRUNCATED_TAR, `${source.name} is truncated: it ends at byte ${at}, inside a tar header.`,
          { offset: at, entryOffset: offset + (err.details?.entryOffset ?? 0) });
      }
      throw err;
    } finally {
      await it.return?.();
    }
  }
}

function resolveOuter(outer, path) {
  let name = normalizePath(path);
  for (let hops = 0; hops < 16; hops++) {
    const e = outer.get(name);
    if (!e) return null;
    if (e.kind === 'file') return e;
    if (e.kind === 'symlink') {
      name = joinPath(dirname(name), e.linkname);
    } else if (e.kind === 'hardlink') {
      name = normalizePath(e.linkname);
    } else {
      return null;
    }
  }
  return null;
}

async function readRange(source, start, end) {
  const out = new Uint8Array(end - start);
  let off = 0;
  const reader = source.open(start, end).getReader();
  try {
    while (off < out.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const n = Math.min(value.length, out.length - off);
      out.set(value.subarray(0, n), off);
      off += n;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (off < out.length) {
    throw new EngineError(ErrorCode.TRUNCATED_TAR,
      `${source.name} ended at byte ${start + off}, inside data that should end at ${end}.`,
      { offset: start + off });
  }
  return out;
}

// --------------------------------------------------------- image selection

async function selectImage(run, outer) {
  const { opts } = run;
  const has = (p) => typeof p === 'string' && resolveOuter(outer, p) !== null;
  const readJson = async (p) => {
    const e = resolveOuter(outer, p);
    if (!e) return null;
    if (e.size > opts.jsonBlobLimit) {
      run.warn('JSON_BLOB_TOO_LARGE', 'warn',
        `${p} is ${e.size} bytes, over the ${opts.jsonBlobLimit}-byte JSON limit; it was not read.`,
        { path: p, size: e.size, limit: opts.jsonBlobLimit });
      return null;
    }
    const bytes = await readRange(run.source, e.dataOffset, e.dataOffset + e.size);
    run.bytesDone += bytes.length;
    try {
      return JSON.parse(utf8.decode(bytes));
    } catch {
      run.warn('JSON_BLOB_INVALID', 'warn', `${p} is not valid JSON; it was ignored.`, { path: p });
      return null;
    }
  };

  // One archive, read by two loaders: Docker's own reads manifest.json, containerd's reads
  // index.json. When the two give one image different layers, what would be measured here is
  // not what will be loaded there, so nothing is measured.
  const inconsistent = (config) => new EngineError(ErrorCode.INCONSISTENT_IMAGE,
    'This archive describes the same image twice, with different layers (manifest.json and index.json disagree).',
    { config });
  const images = new Map();
  const hasManifestJson = outer.has('manifest.json');
  const hasIndexJson = outer.has('index.json');

  const manifestJson = hasManifestJson ? await readJson('manifest.json') : null;
  if (Array.isArray(manifestJson)) {
    for (const m of manifestJson) {
      if (!m || typeof m.Config !== 'string' || !Array.isArray(m.Layers)) {
        run.warn('MANIFEST_ENTRY_INVALID', 'warn', 'A manifest.json entry has no Config or Layers; it was skipped.');
        continue;
      }
      if (!has(m.Config) || !m.Layers.every(has)) continue;
      if (m.LayerSources && Object.keys(m.LayerSources).length > 0) {
        throw new EngineError(ErrorCode.UNSUPPORTED_LAYOUT,
          'This image has foreign layers (manifest.json LayerSources), which are not supported.',
          { config: m.Config });
      }
      const key = digestFromPath(m.Config) ?? `path:${normalizePath(m.Config)}`;
      const found = images.get(key);
      if (found) {
        if (!sameList(found.layerPaths.map(normalizePath), m.Layers.map(normalizePath))) throw inconsistent(m.Config);
        for (const t of Array.isArray(m.RepoTags) ? m.RepoTags : []) {
          if (typeof t === 'string' && !found.repoTags.includes(t)) found.repoTags.push(t);
        }
        continue;
      }
      images.set(key, {
        key,
        imageId: digestFromPath(m.Config),
        configPath: m.Config,
        layerPaths: m.Layers.slice(),
        layerDigests: m.Layers.map(digestFromPath),
        repoTags: Array.isArray(m.RepoTags) ? m.RepoTags.filter((t) => typeof t === 'string') : [],
      });
    }
  }

  const indexJson = hasIndexJson ? await readJson('index.json') : null;
  // An index may list itself or one blob many times: each digest is read once, and at most MAX_DESCRIPTORS in all.
  const visited = new Set();
  let descriptors = 0;
  const walk = async (idx, inherited, depth) => {
    if (!idx || !Array.isArray(idx.manifests) || depth > 8) return;
    for (const desc of idx.manifests) {
      if (!desc || typeof desc.digest !== 'string') continue;
      if (visited.has(desc.digest) || ++descriptors > MAX_DESCRIPTORS) continue;
      visited.add(desc.digest);
      const annotations = { ...inherited, ...(desc.annotations ?? {}) };
      if (desc.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest') continue;
      // A manifest about another one (containerd records the subject of an attestation or a signature).
      if (typeof desc.annotations?.['io.containerd.manifest.subject'] === 'string') continue;
      const path = blobPath(desc.digest);
      if (!path || !has(path)) continue;
      if (INDEX_TYPES.has(desc.mediaType)) {
        await walk(await readJson(path), annotations, depth + 1);
        continue;
      }
      if (desc.mediaType !== undefined && !MANIFEST_TYPES.has(desc.mediaType)) continue;
      const manifest = await readJson(path);
      if (!manifest) continue;
      if (INDEX_TYPES.has(manifest.mediaType)) {
        await walk(manifest, annotations, depth + 1);
        continue;
      }
      await addOciImage(manifest, annotations);
    }
  };
  const addOciImage = async (manifest, annotations) => {
    const config = manifest.config;
    if (!config || typeof config.digest !== 'string') return;
    if (config.mediaType !== undefined && !CONFIG_TYPES.has(config.mediaType)) return;
    const layers = Array.isArray(manifest.layers) ? manifest.layers : [];
    // An artifact (an attestation: in-toto statements) refers to its subject or carries no filesystem layer.
    if (manifest.subject && typeof manifest.subject.digest === 'string') return;
    if (layers.length > 0 && layers.every((l) => typeof l?.mediaType === 'string' && !FS_LAYER.test(l.mediaType))) return;
    const configPath = blobPath(config.digest);
    if (!has(configPath)) return;
    if (layers.some((l) => FOREIGN_LAYER.test(l?.mediaType ?? ''))) {
      throw new EngineError(ErrorCode.UNSUPPORTED_LAYOUT,
        'This image has foreign (non-distributable) layers, which are not supported.',
        { config: config.digest });
    }
    const layerPaths = layers.map((l) => blobPath(l?.digest));
    if (!layerPaths.every(has)) return;
    const key = config.digest;
    const found = images.get(key);
    if (found) {
      if (!sameList(found.layerPaths.map(normalizePath), layerPaths.map(normalizePath))) throw inconsistent(config.digest);
      found.layerDigests = layers.map((l) => l.digest);
      return;
    }
    images.set(key, {
      key,
      imageId: config.digest,
      configPath,
      layerPaths,
      layerDigests: layers.map((l) => l.digest),
      repoTags: repoTagsFromAnnotations(annotations),
    });
  };
  await walk(indexJson, {}, 0);

  if (images.size === 0) {
    if (!hasManifestJson && !hasIndexJson) {
      throw new EngineError(ErrorCode.NO_MANIFEST,
        'This tar has neither manifest.json nor index.json, so it is not a docker save / OCI image archive.',
        { entries: outer.size });
    }
    throw new EngineError(ErrorCode.NO_MANIFEST,
      'No image in this tar has its config and all of its layer blobs present.',
      { manifestJson: hasManifestJson, indexJson: hasIndexJson });
  }
  if (images.size > 1) {
    const list = [...images.values()].map((i) => ({ config: i.imageId ?? i.configPath, repoTags: i.repoTags }));
    throw new EngineError(ErrorCode.MULTI_IMAGE_TAR,
      `This tar holds ${images.size} complete images; save one image at a time.`,
      { images: list });
  }

  const image = images.values().next().value;
  const config = await readJson(image.configPath);
  const configSize = resolveOuter(outer, image.configPath)?.size ?? 0;
  if (config === null && configSize > opts.jsonBlobLimit) {
    throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
      `The image config ${image.configPath} is ${configSize} bytes, over the ${opts.jsonBlobLimit}-byte limit.`, { config: image.configPath, size: configSize, limit: opts.jsonBlobLimit });
  }
  if (!config || typeof config !== 'object') {
    throw new EngineError(ErrorCode.NO_MANIFEST,
      `The image config ${image.configPath} could not be read.`, { config: image.configPath });
  }
  if (String(config.os).toLowerCase() === 'windows') {
    throw new EngineError(ErrorCode.UNSUPPORTED_LAYOUT, 'Windows images are not supported.', { os: config.os });
  }
  image.config = config;
  image.layout = hasIndexJson ? 'oci' : 'legacy';
  return image;
}

async function planLayers(run, outer, image) {
  const diffIds = Array.isArray(image.config.rootfs?.diff_ids) ? image.config.rootfs.diff_ids : [];
  // No loader accepts this: the layers listed are not the layers of the image the config describes.
  if (diffIds.length !== image.layerPaths.length) {
    throw new EngineError(ErrorCode.INCONSISTENT_IMAGE,
      `The image lists ${image.layerPaths.length} layer blobs but its config has ${diffIds.length} diff IDs.`,
      { layers: image.layerPaths.length, diffIds: diffIds.length });
  }
  if (image.layerPaths.length > run.opts.maxLayers) {
    throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
      `The image has ${image.layerPaths.length} layers; the limit is ${run.opts.maxLayers}.`,
      { layers: image.layerPaths.length, limit: run.opts.maxLayers });
  }
  const plans = [];
  let blobBytes = 0;
  for (let i = 0; i < image.layerPaths.length; i++) {
    const e = resolveOuter(outer, image.layerPaths[i]);
    // A blob listed more than once is counted each time, as compressedBytes counts it.
    blobBytes = addBytes(blobBytes, e.size, 'The layer blobs of this image');
    const compression = await sniffLayer(run, e, i);
    plans.push({
      index: i,
      diffId: typeof diffIds[i] === 'string' ? diffIds[i] : null,
      blobDigest: image.layerDigests?.[i] ?? null,
      blobPath: e.name,
      blobOffset: e.dataOffset,
      blobLength: e.size,
      compression,
    });
  }
  return plans;
}

async function sniffLayer(run, e, index) {
  if (e.size === 0) return 'none';
  const head = await readRange(run.source, e.dataOffset, e.dataOffset + Math.min(e.size, 512));
  const magic = hex(head.subarray(0, 4));
  if (head[0] === 0x1f && head[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') {
      throw new EngineError(ErrorCode.UNSUPPORTED_LAYER_ENCODING,
        'Layer blobs are gzip-compressed, but this environment has no DecompressionStream.',
        { magic, layer: index, blob: e.name });
    }
    return 'gzip';
  }
  if (magic === '28b52ffd') {
    if (DECOMPRESSORS.has('zstd')) return 'zstd';
    throw new EngineError(ErrorCode.UNSUPPORTED_LAYER_ENCODING,
      `Layer ${index} (${e.name}) is zstd-compressed, which this environment cannot inflate (Node 22.15 or newer can).`,
      { magic, layer: index, blob: e.name });
  }
  if (looksLikeTar(head)) return 'none';
  throw new EngineError(ErrorCode.UNSUPPORTED_LAYER_ENCODING,
    `Layer ${index} (${e.name}) is neither a tar nor gzip (first bytes ${magic}).`,
    { magic, layer: index, blob: e.name });
}

function looksLikeTar(head) {
  if (head.length < 512) return false;
  if (head[257] === 0x75 && head[258] === 0x73 && head[259] === 0x74 && head[260] === 0x61 && head[261] === 0x72) return true;
  if (head.every((b) => b === 0)) return true;
  const stored = parseInt(utf8.decode(head.subarray(148, 156)).replace(/\0.*$/s, '').trim(), 8);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : head[i];
  return stored === sum;
}

// ----------------------------------------------------------------- layers

async function readLayer(run, plan) {
  const { opts, files } = run;
  const layer = plan.index;
  run.detail = `layer ${layer} ${plan.blobDigest ?? plan.blobPath}`;
  run.progress();

  const info = {
    index: layer,
    diffId: plan.diffId,
    blobDigest: plan.blobDigest,
    blobPath: plan.blobPath,
    blobOffset: plan.blobOffset,
    blobLength: plan.blobLength,
    compression: plan.compression,
    tarBytes: 0,
    contentBytes: 0,
    markerBytes: 0,
    fileStart: files.length,
    fileEnd: files.length,
    entryCount: 0,
    history: null,
    sizePrecision: 'exact',
    sizeSource: 'layer-tar',
  };

  const tar = readTar(layerStream(run, plan));
  const seen = new Set();
  const plinks = noted();
  const sparse = noted();
  const missingLinks = noted();
  const markerData = noted();
  let plinkBytes = 0;
  let markerDataBytes = 0;
  let ordinal = -1;
  try {
    for await (const entry of tar) {
      ordinal++;
      if ((ordinal & 63) === 0) await run.tick();
      const h = entry.header;
      if (h.name.length > run.opts.maxPathLength || h.linkname.length > run.opts.maxPathLength) {
        throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
          `Layer ${layer} has a file name of ${Math.max(h.name.length, h.linkname.length)} characters; the limit is ${run.opts.maxPathLength}.`,
          { layer, limit: run.opts.maxPathLength });
      }
      run.pathBytes += h.name.length + h.linkname.length;
      if (run.pathBytes > run.opts.maxPathBytesTotal) {
        throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
          `The file names of this image add up to more than ${run.opts.maxPathBytesTotal} characters, which is over the limit.`,
          { limit: run.opts.maxPathBytesTotal });
      }
      const name = normalizePath(h.name);
      let type = entryType(h.typeflag);
      let path = name;
      // The tar reader never hands out a negative or unsafe size; checked again here because
      // one would be subtracted from contentBytes and so from the size gate.
      if (!Number.isSafeInteger(h.size) || h.size < 0) {
        throw new EngineError(ErrorCode.NOT_A_TAR,
          `Invalid size ${h.size} in the tar entry at offset ${entry.offset}.`, { offset: entry.offset });
      }
      // Counted before any rule below can drop the entry or turn it into a marker,
      // so no name keeps a regular file's bytes out of the size gate.
      const data = type === 'file' ? h.size : 0;
      // The image-wide sum bounds the layer's, and every total made of these bytes (visible,
      // waste, marker): none of them can pass 2^53 - 1 and stop being exact.
      run.contentBytes = addBytes(run.contentBytes, data, 'The files of this image');
      info.contentBytes += data;

      const slash = name.lastIndexOf('/');
      const base = slash < 0 ? name : name.slice(slash + 1);
      if (name.includes('.wh.')) {
        if (isAufsMeta(name)) {
          note(plinks, name);
          plinkBytes += data;
          continue;
        }
        if (base === '.wh..wh..opq') {
          type = 'opaque';
          path = slash < 0 ? '' : name.slice(0, slash);
        } else if (base.startsWith('.wh.')) {
          if (INVALID_WHITEOUTS.has(base)) {
            // containerd's validateWhiteout refuses the whole layer: it would remove the
            // directory itself or its parent. No image built from this archive runs.
            throw new EngineError(ErrorCode.WHITEOUT_NAME_INVALID,
              `the tar entry ${JSON.stringify(h.name.slice(0, 200))} at offset ${entry.offset} whites out `
              + `${base.length === 4 ? 'an empty name' : `"${base.slice(4)}"`}; containerd refuses to apply such a layer.`,
              { offset: entry.offset, name: h.name.slice(0, 200) });
          }
          type = 'whiteout';
          path = (slash < 0 ? '' : name.slice(0, slash + 1)) + base.slice(4);
        }
      }
      if (data > 0 && type !== 'file') {
        note(markerData, name);
        markerDataBytes += data;
      } else if (data > 0 && path === '') {
        note(markerData, h.name);
        markerDataBytes += data;
      }
      if (path === '' && type !== 'opaque') continue;

      const isFile = type === 'file';
      const fe = {
        layer,
        ordinal,
        path,
        type,
        size: isFile ? h.size : 0,
        mode: h.mode & 0o7777,
        uid: h.uid,
        gid: h.gid,
        mtime: Math.floor(h.mtime),
        linkTarget: type === 'symlink' ? h.linkname
          : type === 'hardlink' ? normalizePath(h.linkname) : null,
        hash: null,
        elf: null,
      };
      if (type === 'hardlink' && !seen.has(fe.linkTarget)) note(missingLinks, path);
      if (h.typeflag === 'S') note(sparse, path);
      if (type !== 'whiteout' && type !== 'opaque') seen.add(path);

      if (files.length >= run.opts.maxEntries) {
        throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
          `The image has more than ${run.opts.maxEntries} file entries, which is over the limit.`,
          { limit: run.opts.maxEntries });
      }
      const fileIndex = files.length;
      files.push(fe);
      // A sparse file's logical size is its header's to claim, far beyond the bytes
      // stored: its body is never read (no capture, no ELF probe, no hash).
      if (isFile && fe.size > 0 && h.typeflag !== 'S') await readBody(run, entry, fe, fileIndex);

      if (files.length > LARGE_IMAGE_ENTRIES && !run.largeWarned) {
        run.largeWarned = true;
        run.warn(WarningCode.LARGE_IMAGE, 'warn',
          `This image has more than ${LARGE_IMAGE_ENTRIES} entries; analysis continues but may be slow.`,
          { entries: files.length });
      }
    }
  } catch (err) {
    throw layerError(err, plan);
  }

  info.tarBytes = tar.bytesRead;
  run.tarBytes = addBytes(run.tarBytes, info.tarBytes, 'The layer tars of this image');
  info.fileEnd = files.length;
  // Every entry the tar holds, also those the index leaves out (the root directory, AUFS
  // metadata): the number `tar -t` lists.
  info.entryCount = ordinal + 1;
  for (const w of tar.warnings) {
    run.warnings.push({ ...w, details: { ...(w.details ?? {}), layer } });
  }
  if (plinks.count) {
    run.warn(WarningCode.AUFS_PLINK_IGNORED, plinkBytes > 0 ? 'warn' : 'info',
      `Layer ${layer}: ${plinks.count} AUFS metadata entries were ignored${heldBytes(plinkBytes)}.`,
      { layer, count: plinks.count, bytes: plinkBytes, examples: plinks.examples });
  }
  if (sparse.count) {
    run.warn(WarningCode.SPARSE_ENTRY, 'info',
      `Layer ${layer}: ${sparse.count} sparse files are counted at their logical size.`,
      { layer, count: sparse.count, examples: sparse.examples });
  }
  if (missingLinks.count) {
    run.warn('HARDLINK_TARGET_MISSING', 'warn',
      `Layer ${layer}: ${missingLinks.count} hard links name a target that is not earlier in the same layer.`,
      { layer, count: missingLinks.count, examples: missingLinks.examples });
  }
  // Data no FileEntry holds: counted in contentBytes, so visible + waste + marker = content.
  info.markerBytes = plinkBytes + markerDataBytes;
  if (markerData.count) {
    run.warn(WarningCode.WHITEOUT_INVALID, 'warn',
      `Layer ${layer}: ${markerData.count} whiteout, opaque or root entries carry ${markerDataBytes} bytes of file data; `
      + 'the bytes count toward the layer\'s size but are not a file in the image.',
      { layer, count: markerData.count, bytes: markerDataBytes, examples: markerData.examples });
  }
  return info;
}

function layerStream(run, plan) {
  const counted = countBytes(run.source.open(plan.blobOffset, plan.blobOffset + plan.blobLength), (n) => {
    run.bytesDone += n;
  });
  return plan.compression === 'none' ? counted : counted.pipeThrough(DECOMPRESSORS.get(plan.compression)());
}

function layerError(err, plan) {
  const where = `layer ${plan.index} (${plan.blobPath})`;
  if (err instanceof EngineError) {
    return new EngineError(err.code, `${where}: ${err.message}`,
      { ...err.details, layer: plan.index, blob: plan.blobPath });
  }
  if (plan.compression !== 'none' && err instanceof Error && !sourceErrors.has(err)) {
    return new EngineError(ErrorCode.TRUNCATED_TAR,
      `${where}: the ${plan.compression} data is corrupt or truncated (${err.message}).`,
      { layer: plan.index, blob: plan.blobPath, cause: String(err.message) });
  }
  return err;
}

// Where one layer's file is most often written again by a later one: configuration, the
// package managers' own state, logs. Elsewhere only very small files are kept.
const REWRITTEN = /^(?:etc|var\/lib|var\/cache\/debconf|var\/log|lib\/apk|usr\/lib\/sysimage|usr\/local\/etc|run)\//;
const KEEP_ANYWHERE = 16 * 1024;
// What one kept ElfSection costs on the heap (64-bit V8, measured: about 80 bytes with small
// numbers, 130 when offset, size and flags need heap numbers), and what a distinct section name
// costs on top of its characters (string header, array slot, its entry in run.elfNames).
const ELF_SECTION_BYTES = 128;
const ELF_NAME_BYTES = 64;
/** index → Map(file index → bytes) of the bodies pass 1 kept for pass 2. Not part of the index. */
const KEPT = new WeakMap();

async function readBody(run, entry, fe, fileIndex) {
  const { opts } = run;
  const keep = fe.size <= (REWRITTEN.test(fe.path) ? opts.keepFileLimit : KEEP_ANYWHERE)
    && run.keptBytes + fe.size <= opts.keepTotalLimit * (REWRITTEN.test(fe.path) ? 1 : 0.5)
    ? new Uint8Array(fe.size) : null;
  let keepLen = 0;
  const startFile = run.startPaths?.has(fe.path) === true;
  const captureWanted = matchesCapture(fe.path) || startFile;
  const capLimit = startFile && !matchesCapture(fe.path) ? Math.min(START_FILE_LIMIT, opts.captureFileLimit) : opts.captureFileLimit;
  const capSize = captureWanted ? Math.min(fe.size, capLimit) : 0;
  const cap = captureWanted ? new Uint8Array(capSize) : null;
  let capLen = 0;

  const reader = entry.body.getReader();
  const early = [];
  let seen = 0;
  let decided = false;
  let probe = null;
  let elfHeaderOnly = false;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.length;
    if (keep && keepLen < keep.length) {
      const n = Math.min(keep.length - keepLen, value.length);
      keep.set(value.subarray(0, n), keepLen);
      keepLen += n;
    }
    if (cap && capLen < capSize) {
      const n = Math.min(capSize - capLen, value.length);
      cap.set(value.subarray(0, n), capLen);
      capLen += n;
    }
    if (!decided) {
      early.push(value);
      if (seen < 4 && seen < fe.size) continue;
      decided = true;
      const head = early.length === 1 ? value : concat(early);
      if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
        elfHeaderOnly = run.elfBytes >= opts.elfTotalLimit;
        if (elfHeaderOnly && !run.elfBudgetWarned) {
          run.elfBudgetWarned = true;
          run.warn('ELF_BUDGET_EXCEEDED', 'warn',
            `The ELF section tables kept reached the ${opts.elfTotalLimit}-byte memory limit; later ELF files are marked truncated.`,
            { limit: opts.elfTotalLimit, file: fileIndex });
        }
        probe = createElfProbe({ elfTableLimit: elfHeaderOnly ? 0 : opts.elfTableLimit });
        for (const c of early) probe.push(c);
      }
      early.length = 0;
    } else if (probe && !elfHeaderOnly) {
      probe.push(value);
    }
    const needMore = (probe && !elfHeaderOnly && seen < fe.size) || (cap && capLen < capSize) || (keep && keepLen < keep.length);
    if (!needMore) {
      if (seen < fe.size) await reader.cancel();
      break;
    }
  }

  if (keep && keepLen === keep.length) {
    run.kept.set(fileIndex, keep);
    run.keptBytes += keep.length;
  }
  if (probe) {
    let elf = probe.finish();
    if (elf && elfHeaderOnly) elf = { ...elf, sections: [], namesKnown: false, truncated: true };
    if (elf) retainElf(run, elf);
    fe.elf = elf;
  }
  if (cap) {
    let kept = capLen === capSize ? cap : cap.subarray(0, capLen);
    let cut = fe.size > capSize;
    // METADATA: only its Name and Requires-Dist headers are read; the rest (a long
    // description can run to megabytes) is not kept.
    if (fe.path.endsWith('.dist-info/METADATA')) {
      const essentials = metadataEssentials(kept);
      kept = essentials.bytes;
      if (essentials.ended) cut = false;
    }
    run.capture(fe, fileIndex, kept, cut);
  }
}

/**
 * Counts what `elf` keeps on the heap toward elfTotalLimit. Section names are shared across
 * files (`.text` is one string however many binaries have it), so a name is counted once,
 * when it is first seen; a repeat is replaced by that first string and costs nothing.
 */
function retainElf(run, elf) {
  let bytes = elf.sections.length * ELF_SECTION_BYTES;
  for (const s of elf.sections) {
    if (s.name === null) continue;
    const known = run.elfNames.get(s.name);
    if (known === undefined) {
      run.elfNames.set(s.name, s.name);
      bytes += ELF_NAME_BYTES + s.name.length;
    } else {
      s.name = known;
    }
  }
  run.elfBytes += bytes;
}

// ---------------------------------------------------------------- capture

/** Capture patterns. `path` is normalized. */
export function matchesCapture(path) {
  const slash = path.lastIndexOf('/');
  const base = slash < 0 ? path : path.slice(slash + 1);
  const dir = slash < 0 ? '' : path.slice(0, slash);
  switch (base) {
    case 'status':
      return path === 'var/lib/dpkg/status';
    case 'installed':
      return path === 'lib/apk/db/installed';
    case 'world':
      return path === 'etc/apk/world';
    case 'history.log':
      return path === 'var/log/apt/history.log';
    case 'RECORD':
    case 'METADATA': {
      const segs = path.split('/');
      const n = segs.length;
      return n >= 3 && segs[n - 2].endsWith('.dist-info')
        && (segs[n - 3] === 'site-packages' || segs[n - 3] === 'dist-packages');
    }
    case 'pyproject.toml':
      return !path.split('/').slice(0, -1).some((s) => s === 'site-packages' || s === 'dist-packages' || s === 'node_modules');
    case 'package.json': {
      const segs = path.split('/');
      const n = segs.length;
      if (n >= 3 && segs[n - 3] === 'node_modules') return true;
      if (n >= 4 && segs[n - 4] === 'node_modules' && segs[n - 3].startsWith('@')) return true;
      return !segs.slice(0, -1).includes('node_modules');
    }
    case 'package-lock.json':
      return !path.split('/').slice(0, -1).includes('node_modules');
    case '.package-lock.json':
      return dir === 'node_modules' || dir.endsWith('/node_modules');
    default:
      if (base.endsWith('.list')) return dir === 'var/lib/dpkg/info';
      if (base.startsWith('history.log.')) return dir === 'var/log/apt';
      return false;
  }
}

// ---------------------------------------------------------------- history

function reconcileHistory(index, run) {
  const nonEmpty = index.history.filter((h) => !h.emptyLayer);
  if (nonEmpty.length !== index.layers.length) {
    run.warn(WarningCode.HISTORY_UNRECONCILED, 'warn',
      `The config history has ${nonEmpty.length} non-empty entries but the image has ${index.layers.length} layers; `
      + 'history is not matched to layers.',
      { nonEmptyHistory: nonEmpty.length, layers: index.layers.length });
    return;
  }
  nonEmpty.forEach((h, i) => {
    h.layer = i;
    index.layers[i].history = h.index;
  });
}

function configSubset(config) {
  const c = config.config ?? {};
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : null);
  return {
    cmd: strings(c.Cmd),
    entrypoint: strings(c.Entrypoint),
    workingDir: str(c.WorkingDir),
    user: str(c.User),
    env: strings(c.Env) ?? [],
    shell: strings(c.Shell),
  };
}

// ----------------------------------------------------------------- helpers

function entryType(flag) {
  switch (flag) {
    case '1': return 'hardlink';
    case '2': return 'symlink';
    case '3': return 'char';
    case '4': return 'block';
    case '5': return 'dir';
    case '6': return 'fifo';
    default: return 'file';     // '0', '7', 'S'
  }
}

// Visibility follows containerd's applier (pkg/archive/tar.go, applyNaive and the
// overlay ConvertWhiteout), which Docker's containerd image store uses: only an
// entry's base name is tested. `.wh..wh..opq` marks its directory opaque; any other
// base starting `.wh.` is not written and whites out base.slice(4); `.wh.`, `.wh..` and
// `.wh...` (no name, `.` or `..`) fail validateWhiteout, which stops the whole apply
// (here: WHITEOUT_NAME_INVALID). containerd has no
// AUFS rule: `.wh..wh.plnk/123` or `app/.wh..wh.x/f` is extracted as an ordinary
// file (its parent is created), so it is a visible FileEntry here too. (Moby's
// graphdriver UnpackLayer instead skips names starting `.wh..wh.` at the root and
// keeps `.wh..wh.plnk/*` only as hard link sources.) The three root-level names
// AUFS writes are reported as AUFS metadata; containerd would treat them as
// whiteouts of `.wh.aufs`/`.wh.plnk`/`.wh.orph`, names no visible file can have
// (they are whiteouts themselves), so dropping them gives the same filesystem.
const AUFS_META = new Set(['.wh..wh.aufs', '.wh..wh.plnk', '.wh..wh.orph']);
const INVALID_WHITEOUTS = new Set(['.wh.', '.wh..', '.wh...']);
function isAufsMeta(name) {
  return AUFS_META.has(name);
}

/**
 * `total + add`, refused with IMAGE_TOO_LARGE when the sum would pass Number.MAX_SAFE_INTEGER:
 * past it a byte count is no longer exact and visible + waste + marker = content can break.
 * Sizes are safe integers each (the tar reader refuses any other), so only a sum can overflow.
 */
function addBytes(total, add, what) {
  if (add > Number.MAX_SAFE_INTEGER - total) {
    throw new EngineError(ErrorCode.IMAGE_TOO_LARGE,
      `${what} add up to more than ${Number.MAX_SAFE_INTEGER} bytes, past which sizes are not exact.`,
      { limit: Number.MAX_SAFE_INTEGER });
  }
  return total + add;
}

function heldBytes(n) {
  return n > 0 ? ` (they hold ${n} bytes, counted in the layer's size)` : '';
}

/** A warning's entries: how many, and the first WARN_EXAMPLES names. Entries the index drops
 *  (AUFS metadata, root entries) are bound by no entry limit, so the names are not all kept. */
function noted() {
  return { count: 0, examples: [] };
}

function note(acc, name) {
  acc.count++;
  if (acc.examples.length < WARN_EXAMPLES) acc.examples.push(name);
}

/** No leading './' or '/', no trailing '/', no empty or '.' segments. */
export function normalizePath(p) {
  if (!p.includes('//') && !p.startsWith('/') && !p.startsWith('./') && !p.endsWith('/')
      && !p.includes('/./') && !p.endsWith('/.') && p !== '.') {
    return p;
  }
  return p.split('/').filter((s) => s !== '' && s !== '.').join('/');
}

function joinPath(dir, rel) {
  const parts = rel.startsWith('/') ? [] : dir.split('/').filter(Boolean);
  for (const s of rel.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') parts.pop();
    else parts.push(s);
  }
  return parts.join('/');
}

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

function digestFromPath(p) {
  if (typeof p !== 'string') return null;
  const n = normalizePath(p);
  let m = /(?:^|\/)blobs\/([a-z0-9]+)\/([a-f0-9]{32,})$/.exec(n);
  if (m) return `${m[1]}:${m[2]}`;
  m = /(?:^|\/)([a-f0-9]{64})\.json$/.exec(n);
  return m ? `sha256:${m[1]}` : null;
}

function blobPath(digest) {
  if (typeof digest !== 'string') return null;
  const m = /^([a-z0-9]+(?:[.+_-][a-z0-9]+)*):([a-zA-Z0-9=_-]+)$/.exec(digest);
  return m ? `blobs/${m[1]}/${m[2]}` : null;
}

function repoTagsFromAnnotations(a) {
  const name = a['io.containerd.image.name'];
  if (typeof name === 'string' && name) {
    return [name.replace(/^docker\.io\/library\//, '').replace(/^docker\.io\//, '')];
  }
  const ref = a['org.opencontainers.image.ref.name'];
  return typeof ref === 'string' && /[:/]/.test(ref) ? [ref] : [];
}

function sameList(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function str(v) {
  return typeof v === 'string' && v !== '' ? v : null;
}

const HEX = Array.from({ length: 256 }, (_, b) => b.toString(16).padStart(2, '0'));

// Joined, not concatenated: a string grown piece by piece stays a tree of its
// pieces, and one is kept for every hashed file.
function hex(bytes) {
  const parts = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) parts[i] = HEX[bytes[i]];
  return parts.join('');
}

function concat(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Errors raised by ImageSource streams, so they are not mistaken for gzip corruption. */
const sourceErrors = new WeakSet();

function countBytes(stream, onBytes) {
  const reader = stream.getReader();
  return new ReadableStream({
    async pull(controller) {
      let result;
      try {
        result = await reader.read();
      } catch (err) {
        if (err !== null && typeof err === 'object') sourceErrors.add(err);
        throw err;
      }
      const { done, value } = result;
      if (done) {
        controller.close();
        return;
      }
      onBytes(value.length);
      controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

function macrotask() {
  return typeof setTimeout === 'function' ? new Promise((r) => setTimeout(r, 0)) : Promise.resolve();
}

// ================================================================== pass 2

/**
 * @param {import('./types.js').ImageSource} source
 * @param {import('./types.js').ImageIndex} index
 * @param {number[]} files
 * @param {import('./types.js').ProgressFn} [onProgress]
 * @param {{ complete?: boolean }} [options]   hash every file to its end, also one no other file could equal
 * @returns {Promise<import('./types.js').HashResult[]>}
 */
export async function hashEntries(source, index, files, onProgress, options = {}) {
  const warnings = [];
  const order = [];
  const hashes = new Map();
  for (const f of files) {
    if (!hashes.has(f)) {
      hashes.set(f, null);
      order.push(f);
    }
  }
  const result = () => {
    const out = order.map((file) => ({ file, hash: hashes.get(file) }));
    Object.defineProperty(out, 'warnings', { value: warnings, enumerable: false });
    return out;
  };

  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    warnings.push(makeWarning(MODULE, WarningCode.SUBTLE_CRYPTO_UNAVAILABLE, 'warn',
      'crypto.subtle is unavailable (the page is not a secure context), so no file was hashed.'));
    return result();
  }

  // Groups by (path, size); per-layer targets sorted by tar position.
  const groups = new Map();
  const groupOf = new Map();
  const byLayer = new Map();
  const failed = (file, reason) => {
    const fe = index.files[file];
    warnings.push(makeWarning(MODULE, WarningCode.HASH_FAILED, 'warn',
      `Could not hash ${fe?.path ?? `file ${file}`}: ${reason}.`, { file, reason }));
    groupOf.get(file)?.failed.add(file);
  };
  for (const file of order) {
    const fe = index.files[file];
    if (!fe || fe.type !== 'file' || !index.layers[fe.layer]) {
      failed(file, 'it is not a regular file entry of this index');
      continue;
    }
    const key = `${fe.size}:${fe.path}`;
    let g = groups.get(key);
    if (!g) {
      g = { members: [], firstSeen: new Map(), results: new Map(), failed: new Set(), complete: options.complete === true };
      groups.set(key, g);
    }
    g.members.push(file);
    groupOf.set(file, g);
    if (!byLayer.has(fe.layer)) byLayer.set(fe.layer, []);
    byLayer.get(fe.layer).push({ file, ordinal: fe.ordinal });
  }

  // What pass 1 kept is hashed from memory; a layer is read again only for the rest.
  const kept = KEPT.get(index) ?? new Map();
  for (const [layerIndex, targets] of byLayer) {
    const rest = [];
    for (const target of targets) {
      const fe = index.files[target.file];
      // An empty file has no body to keep, and none to read again.
      const bytes = fe.size === 0 ? new Uint8Array(0) : kept.get(target.file);
      if (!bytes || bytes.length !== fe.size) {
        rest.push(target);
        continue;
      }
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      await hashOne(subtle, body, fe, target.file, groupOf.get(target.file));
    }
    if (rest.length === 0) byLayer.delete(layerIndex);
    else byLayer.set(layerIndex, rest);
  }
  const layerOrder = [...byLayer.keys()].sort((a, b) => a - b);
  const bytesTotal = layerOrder.reduce((n, l) => n + index.layers[l].blobLength, 0);
  let bytesDone = 0;
  let lastYield = Date.now();
  const tick = async (detail) => {
    const now = Date.now();
    if (now - lastYield < DEFAULT_READER_OPTIONS.yieldEveryMs) return;
    lastYield = now;
    onProgress?.({ phase: 'hash', bytesDone, bytesTotal, detail });
    await macrotask();
  };

  for (const layerIndex of layerOrder) {
    const layer = index.layers[layerIndex];
    const targets = byLayer.get(layerIndex).sort((a, b) => a.ordinal - b.ordinal);
    const detail = `layer ${layerIndex} ${layer.blobDigest ?? layer.blobPath}`;
    let t = 0;
    let current = null;
    try {
      let stream = countBytes(source.open(layer.blobOffset, layer.blobOffset + layer.blobLength), (n) => {
        bytesDone += n;
      });
      if (layer.compression !== 'none') stream = stream.pipeThrough(DECOMPRESSORS.get(layer.compression)());
      let ordinal = -1;
      for await (const entry of readTar(stream)) {
        ordinal++;
        if ((ordinal & 63) === 0) await tick(detail);
        while (t < targets.length && targets[t].ordinal < ordinal) {
          failed(targets[t].file, `layer ${layerIndex} has no entry at position ${targets[t].ordinal}`);
          t++;
        }
        if (t >= targets.length) break;
        if (targets[t].ordinal !== ordinal) continue;
        current = targets[t++].file;
        const fe = index.files[current];
        const h = entry.header;
        if (normalizePath(h.name) !== fe.path || h.size !== fe.size || !['0', '7', 'S'].includes(h.typeflag)) {
          failed(current, `the entry at position ${ordinal} of layer ${layerIndex} no longer matches the index`);
        } else if (h.typeflag === 'S') {
          failed(current, 'sparse files are not hashed');
        } else {
          await hashOne(subtle, entry.body, fe, current, groupOf.get(current));
        }
        current = null;
        if (t >= targets.length) break;
      }
    } catch (err) {
      const reason = `layer ${layerIndex} could not be re-read (${err?.message ?? err})`;
      if (current !== null) failed(current, reason);
      for (; t < targets.length; t++) failed(targets[t].file, reason);
    }
    for (; t < targets.length; t++) {
      failed(targets[t].file, `layer ${layerIndex} ended before position ${targets[t].ordinal}`);
    }
  }
  onProgress?.({ phase: 'hash', bytesDone, bytesTotal, detail: 'done' });

  for (const g of groups.values()) {
    for (const file of g.members) {
      const r = g.results.get(file);
      if (!r || g.failed.has(file)) continue;
      if (r.chunks <= 1) {
        hashes.set(file, `sha256c4:${r.complete}`);
        continue;
      }
      const shared = g.members.some((o) => o !== file && !g.failed.has(o) && g.results.get(o)?.first === r.first);
      hashes.set(file, (shared || g.complete) && r.complete ? `sha256c4:${r.complete}` : `sha256c4p1:${r.first}`);
    }
  }
  return result();
}

/** Streams one body through the 4 MiB chunk digests; records the result in the group. */
async function hashOne(subtle, body, fe, file, g) {
  const reader = body.getReader();
  const buf = new Uint8Array(Math.min(HASH_CHUNK, fe.size));
  const digests = [];
  let fill = 0;
  let total = 0;
  let stopped = false;
  while (!stopped) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    let off = 0;
    while (off < value.length) {
      const n = Math.min(HASH_CHUNK - fill, value.length - off);
      buf.set(value.subarray(off, off + n), fill);
      fill += n;
      off += n;
      if (fill === HASH_CHUNK) {
        digests.push(new Uint8Array(await subtle.digest('SHA-256', buf)));
        fill = 0;
        if (digests.length === 1 && fe.size > HASH_CHUNK) {
          const first = hex(digests[0]);
          g.firstSeen.set(file, first);
          if (!g.complete && !mayMatch(g, file, first)) {
            stopped = true;
            break;
          }
        }
      }
    }
  }
  if (stopped) {
    await reader.cancel();
    g.results.set(file, { first: hex(digests[0]), complete: null, chunks: Math.ceil(fe.size / HASH_CHUNK) });
    return;
  }
  if (total !== fe.size) throw new Error(`read ${total} of ${fe.size} bytes`);
  if (fill > 0 || digests.length === 0) {
    digests.push(new Uint8Array(await subtle.digest('SHA-256', buf.subarray(0, fill))));
  }
  const first = hex(digests[0]);
  if (!g.firstSeen.has(file)) g.firstSeen.set(file, first);
  const complete = hex(new Uint8Array(await subtle.digest('SHA-256', concat(digests))));
  g.results.set(file, { first, complete, chunks: digests.length });
}

/** True while another member of the group could still share this first-chunk digest. */
function mayMatch(g, file, first) {
  return g.members.some((o) => o !== file && !g.failed.has(o)
    && (!g.firstSeen.has(o) || g.firstSeen.get(o) === first));
}
