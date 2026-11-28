// tar-builder.js — in-memory tar writer for tests (ustar, PAX, GNU long
// names, hard links, whiteouts, gzip) and docker save archive builders.

const enc = new TextEncoder();
const BLOCK = 512;
const MAX_OCTAL_11 = 0o77777777777;

const MT = {
  index: 'application/vnd.oci.image.index.v1+json',
  manifest: 'application/vnd.oci.image.manifest.v1+json',
  config: 'application/vnd.oci.image.config.v1+json',
  gzipLayer: 'application/vnd.oci.image.layer.v1.tar+gzip',
  tarLayer: 'application/vnd.oci.image.layer.v1.tar',
};

export function bytesOf(data) {
  if (data === undefined || data === null) return new Uint8Array(0);
  return typeof data === 'string' ? enc.encode(data) : data;
}

export function concatBytes(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function putString(b, off, len, s) {
  const bytes = enc.encode(s);
  if (bytes.length > len) throw new Error(`field too long: ${s}`);
  b.set(bytes, off);
}

export function putOctal(b, off, len, value) {
  putString(b, off, len, `${value.toString(8).padStart(len - 1, '0')}\0`);
}

export function putBase256(b, off, len, value) {
  let v = value;
  for (let i = len - 1; i > 0; i--) {
    b[off + i] = v % 256;
    v = Math.floor(v / 256);
  }
  b[off] = 0x80;
}

/**
 * One 512-byte header block.
 * f: { name, mode, uid, gid, size, mtime, typeflag, linkname, magic: 'posix'|'gnu'|'v7',
 *      prefix, base256Size, badChecksum, mutate(block) }
 */
export function headerBlock(f) {
  const b = new Uint8Array(BLOCK);
  putString(b, 0, 100, f.name);
  putOctal(b, 100, 8, f.mode ?? 0o644);
  putOctal(b, 108, 8, f.uid ?? 0);
  putOctal(b, 116, 8, f.gid ?? 0);
  if (f.base256Size) putBase256(b, 124, 12, f.size ?? 0);
  else putOctal(b, 124, 12, f.size ?? 0);
  putOctal(b, 136, 12, Math.floor(f.mtime ?? 0));
  b[156] = (f.typeflag ?? '0').charCodeAt(0);
  putString(b, 157, 100, f.linkname ?? '');
  const magic = f.magic ?? 'posix';
  if (magic === 'posix') {
    putString(b, 257, 6, 'ustar\0');
    putString(b, 263, 2, '00');
    putString(b, 265, 32, 'root');
    putString(b, 297, 32, 'root');
    if (f.prefix) putString(b, 345, 155, f.prefix);
  } else if (magic === 'gnu') {
    putString(b, 257, 8, 'ustar  \0');
    putString(b, 265, 32, 'root');
    putString(b, 297, 32, 'root');
  }
  f.mutate?.(b);
  b.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += b[i];
  if (f.badChecksum) sum += 1;
  putString(b, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `);
  return b;
}

/** PAX extended header body from [key, value] pairs or an object. */
export function paxBody(records) {
  const pairs = Array.isArray(records) ? records : Object.entries(records);
  const parts = pairs.map(([k, v]) => {
    const payload = enc.encode(` ${k}=${v}\n`);
    let len = payload.length + 1;
    while (String(len).length + payload.length !== len) len = String(len).length + payload.length;
    return concatBytes([enc.encode(String(len)), payload]);
  });
  return concatBytes(parts);
}

export function padded(data) {
  const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
  return pad ? concatBytes([data, new Uint8Array(pad)]) : data;
}

export class TarBuilder {
  /** @param {{ format?: 'pax'|'gnu'|'ustar' }} [opts] */
  constructor(opts = {}) {
    this.format = opts.format ?? 'pax';
    this.parts = [];
  }

  /**
   * o: { name, type='0', data, size, mode, uid, gid, mtime, linkname, pax, header }
   * `size` overrides the header size without changing the data written.
   */
  entry(o) {
    const data = bytesOf(o.data);
    const size = o.size ?? data.length;
    const pax = Array.isArray(o.pax) ? [...o.pax] : Object.entries(o.pax ?? {});
    const nameBytes = enc.encode(o.name);
    const h = {
      name: o.name,
      mode: o.mode,
      uid: o.uid,
      gid: o.gid,
      size,
      mtime: o.mtime ?? 1700000000,
      typeflag: o.type ?? '0',
      linkname: o.linkname ?? '',
      magic: this.format === 'gnu' ? 'gnu' : 'posix',
      ...o.header,
    };
    if (!Number.isInteger(h.mtime)) {
      pax.push(['mtime', String(h.mtime)]);
      h.mtime = Math.floor(h.mtime);
    }
    if (nameBytes.length > 100) {
      const cut = this.format === 'gnu' ? -1 : splitForPrefix(o.name);
      if (cut > 0) {
        h.prefix = o.name.slice(0, cut);
        h.name = o.name.slice(cut + 1);
      } else if (this.format === 'gnu') {
        this.gnuLong('L', o.name);
        h.name = o.name.slice(0, 100);
      } else if (this.format === 'pax') {
        pax.push(['path', o.name]);
        h.name = o.name.slice(0, 99);
      } else {
        throw new Error(`name too long for ustar: ${o.name}`);
      }
    }
    if (enc.encode(h.linkname).length > 100) {
      if (this.format === 'gnu') this.gnuLong('K', h.linkname);
      else if (this.format === 'pax') pax.push(['linkpath', h.linkname]);
      else throw new Error('linkname too long for ustar');
      h.linkname = h.linkname.slice(0, 99);
    }
    if (size > MAX_OCTAL_11) {
      if (this.format === 'gnu') h.base256Size = true;
      else {
        pax.push(['size', String(size)]);
        h.size = 0;
      }
    }
    if (pax.length > 0) this.paxHeader('x', pax, o.name);
    this.parts.push(headerBlock(h));
    if (data.length) this.parts.push(padded(data));
    return this;
  }

  paxHeader(flag, records, name = 'x') {
    const body = paxBody(records);
    this.parts.push(headerBlock({ name: `PaxHeaders/${name}`.slice(0, 99), typeflag: flag, size: body.length }));
    this.parts.push(padded(body));
    return this;
  }

  gnuLong(flag, value) {
    const body = concatBytes([enc.encode(value), new Uint8Array(1)]);
    this.parts.push(headerBlock({ name: '././@LongLink', typeflag: flag, size: body.length, magic: 'gnu' }));
    this.parts.push(padded(body));
    return this;
  }

  file(name, data = '', o = {}) { return this.entry({ ...o, name, data, type: o.type ?? '0' }); }
  dir(name, o = {}) { return this.entry({ mode: 0o755, ...o, name, type: '5' }); }
  symlink(name, target, o = {}) { return this.entry({ mode: 0o777, ...o, name, type: '2', linkname: target }); }
  hardlink(name, target, o = {}) { return this.entry({ ...o, name, type: '1', linkname: target }); }
  whiteout(path, o = {}) {
    const i = path.lastIndexOf('/');
    return this.file(i < 0 ? `.wh.${path}` : `${path.slice(0, i)}/.wh.${path.slice(i + 1)}`, '', o);
  }
  opaque(dir, o = {}) { return this.file(dir ? `${dir}/.wh..wh..opq` : '.wh..wh..opq', '', o); }
  raw(bytes) {
    this.parts.push(bytes);
    return this;
  }

  /** @param {{ endBlocks?: number, trailing?: Uint8Array }} [o] */
  bytes(o = {}) {
    const parts = [...this.parts, new Uint8Array(BLOCK * (o.endBlocks ?? 2))];
    if (o.trailing) parts.push(o.trailing);
    return concatBytes(parts);
  }
}

function splitForPrefix(name) {
  for (let i = name.length - 1; i > 0; i--) {
    if (name[i] !== '/') continue;
    if (enc.encode(name.slice(i + 1)).length > 100) return -1;
    if (enc.encode(name.slice(0, i)).length <= 155) return i;
  }
  return -1;
}

export async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function json(v) {
  return enc.encode(JSON.stringify(v));
}

/**
 * Builds one archive holding the given images.
 *
 * image: { layers: Uint8Array[] (uncompressed tars), history?, config?, repoTags?,
 *          gzip?, blobs?: {[i]: Uint8Array} raw blob replacing layer i,
 *          layerMediaType?, attestation?: true (BuildKit) | 'containerd' | 'subject' | 'bare', platform?,
 *          omit?: Array<'config'|`layer:${i}`>, symlinkDuplicates? (legacy) }
 * opts:  { layout: 'docker' (OCI layout + manifest.json, like Docker 25+) | 'oci' | 'legacy',
 *          metadataFirst?, extra?: Array<{name, data}> }
 *
 * Blobs are written sorted by name and the metadata after them, as docker save does.
 * @returns {Promise<{ tar: Uint8Array, images: Array<{ configDigest: string, diffIds: string[], blobDigests: string[], layerPaths: string[] }> }>}
 */
export async function buildArchive(images, opts = {}) {
  const layout = opts.layout ?? 'docker';
  const files = new Map();
  const manifestJson = [];
  const top = [];
  const results = [];

  for (const img of images) {
    const compress = img.gzip ?? layout !== 'legacy';
    const omit = new Set(img.omit ?? []);
    const diffIds = [];
    const blobs = [];
    for (let i = 0; i < img.layers.length; i++) {
      diffIds.push(`sha256:${await sha256Hex(img.layers[i])}`);
      blobs.push(img.blobs?.[i] ?? (compress ? await gzip(img.layers[i]) : img.layers[i]));
    }
    const history = img.history
      ?? img.layers.map((_, i) => ({ created: '2026-01-01T00:00:00Z', created_by: `/bin/sh -c step ${i}` }));
    const config = {
      architecture: 'amd64',
      os: 'linux',
      config: { Env: ['PATH=/usr/bin:/bin'], Cmd: ['sh'], WorkingDir: '/', User: '' },
      rootfs: { type: 'layers', diff_ids: diffIds },
      history,
      ...img.config,
    };
    const configBytes = json(config);
    const configHex = await sha256Hex(configBytes);
    const repoTags = img.repoTags ?? ['test/image:latest'];

    if (layout === 'legacy') {
      const paths = [];
      const firstByDiff = new Map();
      for (let i = 0; i < blobs.length; i++) {
        const id = await sha256Hex(enc.encode(`${configHex}/${i}`));
        const path = `${id}/layer.tar`;
        paths.push(path);
        files.set(`${id}/`, { type: '5' });
        files.set(`${id}/VERSION`, { data: enc.encode('1.0') });
        files.set(`${id}/json`, { data: json({ id }) });
        const first = firstByDiff.get(diffIds[i]);
        if (first && img.symlinkDuplicates) {
          files.set(path, { type: '2', linkname: `../${first}` });
        } else {
          if (!omit.has(`layer:${i}`)) files.set(path, { data: blobs[i] });
          firstByDiff.set(diffIds[i], path);
        }
      }
      if (!omit.has('config')) files.set(`${configHex}.json`, { data: configBytes });
      manifestJson.push({ Config: `${configHex}.json`, RepoTags: repoTags, Layers: paths });
      results.push({ configDigest: `sha256:${configHex}`, diffIds, blobDigests: blobs.map(() => null), layerPaths: paths });
      continue;
    }

    const put = async (bytes) => {
      const hex = await sha256Hex(bytes);
      files.set(`blobs/sha256/${hex}`, { data: bytes });
      return `sha256:${hex}`;
    };
    const blobDigests = [];
    for (let i = 0; i < blobs.length; i++) {
      const hex = await sha256Hex(blobs[i]);
      blobDigests.push(`sha256:${hex}`);
      if (!omit.has(`layer:${i}`)) files.set(`blobs/sha256/${hex}`, { data: blobs[i] });
    }
    if (!omit.has('config')) files.set(`blobs/sha256/${configHex}`, { data: configBytes });
    const layerType = img.layerMediaType ?? (compress ? MT.gzipLayer : MT.tarLayer);
    const manifest = {
      schemaVersion: 2,
      mediaType: MT.manifest,
      config: { mediaType: MT.config, digest: `sha256:${configHex}`, size: configBytes.length },
      layers: blobs.map((b, i) => ({ mediaType: layerType, digest: blobDigests[i], size: b.length })),
    };
    const manifestBytes = json(manifest);
    const manifestDigest = await put(manifestBytes);
    const inner = [{
      mediaType: MT.manifest,
      digest: manifestDigest,
      size: manifestBytes.length,
      platform: img.platform ?? { architecture: 'amd64', os: 'linux' },
    }];
    if (img.attestation && img.attestation !== true) {
      // As Docker 29's containerd store saves one: an image config, in-toto layers, the subject
      // in an annotation ('containerd'), in the manifest ('subject'), or nowhere ('bare').
      const cfg = json({ architecture: 'unknown', os: 'unknown', rootfs: { type: 'layers', diff_ids: [] } });
      const statement = json({ _type: 'https://in-toto.io/Statement/v1', subject: [] });
      const att = json({
        schemaVersion: 2,
        mediaType: MT.manifest,
        config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: await put(cfg), size: cfg.length },
        layers: [{ mediaType: 'application/vnd.in-toto+json', digest: await put(statement), size: statement.length }],
        ...(img.attestation === 'subject' ? { subject: { mediaType: MT.manifest, digest: manifestDigest, size: manifestBytes.length } } : {}),
      });
      inner.push({
        mediaType: MT.manifest,
        digest: await put(att),
        size: att.length,
        ...(img.attestation === 'containerd' ? { annotations: { 'io.containerd.manifest.subject': manifestDigest } } : {}),
      });
    } else if (img.attestation) {
      const empty = enc.encode('{}');
      const statement = json({ _type: 'https://in-toto.io/Statement/v1', subject: [] });
      const att = json({
        schemaVersion: 2,
        mediaType: MT.manifest,
        artifactType: 'application/vnd.docker.attestation.manifest.v1+json',
        config: { mediaType: 'application/vnd.oci.empty.v1+json', digest: await put(empty), size: empty.length },
        layers: [{ mediaType: 'application/vnd.in-toto+json', digest: await put(statement), size: statement.length }],
      });
      inner.push({
        mediaType: MT.manifest,
        digest: await put(att),
        size: att.length,
        annotations: {
          'vnd.docker.reference.digest': manifestDigest,
          'vnd.docker.reference.type': 'attestation-manifest',
        },
        platform: { architecture: 'unknown', os: 'unknown' },
      });
    }
    const nested = json({ schemaVersion: 2, mediaType: MT.index, manifests: inner });
    top.push({
      mediaType: MT.index,
      digest: await put(nested),
      size: nested.length,
      annotations: {
        'io.containerd.image.name': `docker.io/${repoTags[0] ?? 'test/unnamed:latest'}`,
        'org.opencontainers.image.ref.name': (repoTags[0] ?? 'latest').split(':').pop(),
      },
    });
    const layerPaths = blobDigests.map((d) => `blobs/sha256/${d.slice(7)}`);
    if (layout === 'docker') {
      manifestJson.push({ Config: `blobs/sha256/${configHex}`, RepoTags: repoTags, Layers: layerPaths });
    }
    results.push({ configDigest: `sha256:${configHex}`, diffIds, blobDigests, layerPaths });
  }

  const meta = [];
  if (layout !== 'legacy') {
    meta.push(['index.json', json({ schemaVersion: 2, mediaType: MT.index, manifests: top })]);
    meta.push(['oci-layout', json({ imageLayoutVersion: '1.0.0' })]);
  }
  if (layout !== 'oci') meta.push(['manifest.json', json(manifestJson)]);
  if (layout === 'legacy') meta.push(['repositories', json({})]);
  meta.sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const tb = new TarBuilder({ format: 'pax' });
  const writeMeta = () => meta.forEach(([name, data]) => tb.file(name, data, { mode: 0o644 }));
  if (opts.metadataFirst) writeMeta();
  if (layout !== 'legacy' && files.size > 0) {
    tb.dir('blobs/');
    tb.dir('blobs/sha256/');
  }
  for (const name of [...files.keys()].sort()) {
    const f = files.get(name);
    if (f.type === '5') tb.dir(name);
    else if (f.type === '2') tb.symlink(name, f.linkname);
    else tb.file(name, f.data, { mode: 0o444 });
  }
  for (const e of opts.extra ?? []) tb.file(e.name, e.data);
  if (!opts.metadataFirst) writeMeta();
  return { tar: tb.bytes(), images: results };
}

/** Single-image shorthand: buildImage({ layers, ... , layout, metadataFirst }). */
export async function buildImage(o) {
  const { layout, metadataFirst, extra, ...img } = o;
  const { tar, images } = await buildArchive([img], { layout, metadataFirst, extra });
  return { tar, ...images[0] };
}
