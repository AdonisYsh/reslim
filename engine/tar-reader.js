// tar-reader.js — bytes stream → tar entries, streaming, constant memory.
//
// readTar(stream) returns an AsyncIterable<TarEntry>. The iterable also has:
//   .warnings   Warning[]  appended while iterating; complete once iteration ends
//   .bytesRead  number     bytes consumed from `stream`. After a full iteration
//                          this is the whole stream length, trailing data included.
// It can be iterated once. Leaving the loop early (break/return/throw) cancels
// `stream`. A consumer MUST fully read or cancel entry.body before asking for
// the next entry; a body left unread is skipped when the next entry is requested.
//
// Formats: POSIX ustar (with name prefix), old GNU, v7. PAX 'x' and 'g'
// records: path, linkpath, size, uid, gid, mtime are applied; every other
// record is returned in header.pax (a record with an empty value unsets it).
// GNU 'L'/'K' long name and long link. Numeric fields in octal or GNU base-256.
// Precedence for the name: PAX path > GNU long name > header (prefix + name).
//
// Types: '\0' is reported as '0'. '1'-'6' carry no data (as in Go's
// archive/tar, which writes Docker layers), whatever the size field says, and
// are reported with size 0. '7' is passed through (consumers treat it as '0').
// GNU sparse files (old 'S' headers, PAX GNU.sparse 0.0/0.1/1.0) are reported
// as 'S' with the logical size; their body is the logical content with the
// holes filled with zeros. 'D' (GNU dumpdir) is reported as '5'. 'V' (volume
// label) entries are skipped. Any other typeflag is reported as '0', as
// POSIX says to extract unknown types as regular files.
//
// TarEntry.offset is the offset of the entry's own ustar header block, after
// any PAX/GNU extension blocks, so its stored data starts at offset + 512.
//
// Errors:
//   NOT_A_TAR      a header block fails its checksum or is malformed (a numeric
//                  field beyond 2^53, a negative size, a sparse map or logical size
//                  that is negative, unsafe or inconsistent), or too large to hold:
//                  an extension record, an old GNU sparse extension chain or a PAX 1.0
//                  sparse map over 8 MiB, PAX global records over 256 or 8 MiB;
//                  details.offset (0 → the stream is not a tar at all)
//   TRUNCATED_TAR  the stream ends inside a header, an extension record or an
//                  entry's data; details.offset = where it ended,
//                  details.entryOffset = header offset of the entry
// Errors raised by the underlying stream (e.g. a gzip decoder) propagate as is.
//
// Warning codes (module 'tar-reader'):
//   TAR_TRAILING_DATA  non-zero bytes follow the end-of-archive marker
//   TAR_NO_END_MARKER  the stream ended without two zero blocks
//   TAR_PAX_INVALID    a malformed PAX record; the rest of that PAX header is ignored.
//                      The first 20 are listed; one more then gives details.unlisted

import { EngineError, ErrorCode, makeWarning } from './errors.js';
import { decodeName } from './name-decode.js';

const MODULE = 'tar-reader';
const BLOCK = 512;
const CHUNK_MAX = 1 << 20;          // largest body chunk handed out
const EXT_BODY_MAX = 8 << 20;       // largest PAX / GNU long-name record accepted; also the bound
                                    // of a sparse map and of the PAX global records together
const GLOBAL_PAX_MAX = 256;         // PAX global records in force at once
const PAX_WARN_MAX = 20;            // TAR_PAX_INVALID warnings listed; the rest are counted in one
const EMPTY = new Uint8Array(0);
const HEADER_ONLY = new Set(['1', '2', '3', '4', '5', '6']);
const PASS_THROUGH = new Set(['0', '1', '2', '3', '4', '5', '6', '7']);
const APPLIED_PAX = new Set(['path', 'linkpath', 'size', 'uid', 'gid', 'mtime']);

const latin1 = new TextDecoder('latin1');

/**
 * @param {ReadableStream<Uint8Array>} stream
 * @returns {AsyncIterable<import('./types.js').TarEntry> & { warnings: import('./types.js').Warning[], readonly bytesRead: number }}
 */
export function readTar(stream) {
  const src = new ByteSource(stream);
  const warnings = [];
  let used = false;
  return {
    warnings,
    get bytesRead() { return src.bytesRead; },
    [Symbol.asyncIterator]() {
      if (used) throw new Error('readTar: the entries can only be iterated once');
      used = true;
      return iterate(src, warnings);
    },
  };
}

// ------------------------------------------------------------------ source

class ByteSource {
  constructor(stream) {
    this.reader = stream.getReader();
    this.chunk = EMPTY;
    this.pos = 0;
    this.bytesRead = 0;
    this.eof = false;
  }

  async fill() {
    while (this.pos >= this.chunk.length) {
      if (this.eof) return false;
      const { done, value } = await this.reader.read();
      if (done) {
        this.eof = true;
        this.chunk = EMPTY;
        this.pos = 0;
        return false;
      }
      this.chunk = value instanceof Uint8Array
        ? value
        : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength);
      this.pos = 0;
    }
    return true;
  }

  /** Up to `max` bytes as a view of the current chunk; empty at end of stream. */
  async readSome(max) {
    if (!(await this.fill())) return EMPTY;
    const n = Math.min(max, this.chunk.length - this.pos);
    const out = this.chunk.subarray(this.pos, this.pos + n);
    this.pos += n;
    this.bytesRead += n;
    return out;
  }

  /** Exactly `n` bytes, or fewer when the stream ends first. */
  async readExact(n) {
    if (this.chunk.length - this.pos >= n) return this.readSome(n);
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const part = await this.readSome(n - off);
      if (part.length === 0) return out.subarray(0, off);
      out.set(part, off);
      off += part.length;
    }
    return out;
  }

  /** Skips up to `n` bytes; returns how many were skipped. */
  async skip(n) {
    let left = n;
    while (left > 0 && (await this.fill())) {
      const k = Math.min(left, this.chunk.length - this.pos);
      this.pos += k;
      this.bytesRead += k;
      left -= k;
    }
    return n - left;
  }

  async cancel() {
    try { await this.reader.cancel(); } catch { /* already closed or errored */ }
  }
}

// ----------------------------------------------------------------- entries

async function* iterate(src, warnings) {
  const globalPax = new Map();
  let globalBytes = 0;
  let completed = false;
  try {
    let ext = newExt();
    for (;;) {
      const headerOffset = src.bytesRead;
      const block = await src.readExact(BLOCK);
      if (block.length === 0) {
        if (ext.used) throw truncated(src, headerOffset, 'an extension header is not followed by its entry');
        warnings.push(makeWarning(MODULE, 'TAR_NO_END_MARKER', 'info',
          'The tar stream ends without an end-of-archive marker.', { offset: headerOffset }));
        break;
      }
      if (block.length < BLOCK) throw truncated(src, headerOffset, 'the stream ends inside a header block');
      if (isZero(block)) {
        if (ext.used) throw truncated(src, headerOffset, 'an extension header is not followed by its entry');
        await endOfArchive(src, warnings, headerOffset);
        break;
      }

      const h = parseHeaderBlock(block, headerOffset);
      const flag = h.typeflag;
      if (flag === 'x' || flag === 'g' || flag === 'L' || flag === 'K') {
        const body = await readExtBody(src, h.size, headerOffset);
        if (flag === 'x') {
          ext.pax = parsePax(body, headerOffset, warnings);
        } else if (flag === 'g') {
          for (const [k, v] of parsePax(body, headerOffset, warnings)) {
            globalBytes -= globalPax.has(k) ? k.length + globalPax.get(k).length : 0;
            if (v === '') globalPax.delete(k); else globalPax.set(k, v);
            globalBytes += v === '' ? 0 : k.length + v.length;
          }
          // Every later entry copies the global records: their number and size are bounded.
          if (globalPax.size > GLOBAL_PAX_MAX || globalBytes > EXT_BODY_MAX) {
            throw new EngineError(ErrorCode.NOT_A_TAR,
              `The PAX global headers up to offset ${headerOffset} hold more than ${GLOBAL_PAX_MAX} records or ${EXT_BODY_MAX} bytes.`,
              { offset: headerOffset });
          }
          continue;
        } else if (flag === 'L') {
          ext.longName = decodeString(body, 0, body.length);
        } else {
          ext.longLink = decodeString(body, 0, body.length);
        }
        ext.used = true;
        continue;
      }
      if (flag === 'V') {
        await skipData(src, h.size, headerOffset);
        ext = newExt();
        continue;
      }

      const { header, dataSize, sparse } = await buildHeader(src, h, ext, globalPax, block, headerOffset, warnings);
      ext = newExt();
      const body = new EntryBody(src, header.size, dataSize, sparse, headerOffset);
      yield {
        header,
        get body() { return body.stream(); },
        offset: headerOffset,
      };
      await body.finish();
    }
    completed = true;
  } finally {
    listUnlistedPax(warnings);
    if (!completed) await src.cancel();
  }
}

function newExt() {
  return { used: false, pax: null, longName: null, longLink: null };
}

async function endOfArchive(src, warnings, offset) {
  const second = await src.readExact(BLOCK);
  let dirty = second.length === BLOCK ? !isZero(second) : second.some((b) => b !== 0);
  if (second.length < BLOCK) {
    warnings.push(makeWarning(MODULE, 'TAR_NO_END_MARKER', 'info',
      'The tar stream ends after a single zero block.', { offset }));
  }
  for (;;) {
    const part = await src.readSome(CHUNK_MAX);
    if (part.length === 0) break;
    if (!dirty && part.some((b) => b !== 0)) dirty = true;
  }
  if (dirty) {
    warnings.push(makeWarning(MODULE, 'TAR_TRAILING_DATA', 'warn',
      'Non-zero data follows the end of the tar archive; it was ignored.',
      { offset: offset + BLOCK, bytes: src.bytesRead - offset - BLOCK }));
  }
}

async function readExtBody(src, size, headerOffset) {
  if (size > EXT_BODY_MAX) {
    throw new EngineError(ErrorCode.NOT_A_TAR,
      `Tar extension header at offset ${headerOffset} claims ${size} bytes; the limit is ${EXT_BODY_MAX}.`,
      { offset: headerOffset });
  }
  const body = await src.readExact(size);
  if (body.length < size) throw truncated(src, headerOffset, 'the stream ends inside an extension header');
  const pad = padding(size);
  if ((await src.skip(pad)) < pad) throw truncated(src, headerOffset, 'the stream ends inside an extension header');
  return body;
}

async function skipData(src, size, headerOffset) {
  const want = size + padding(size);
  if ((await src.skip(want)) < size) throw truncated(src, headerOffset, 'the stream ends inside an entry');
}

async function buildHeader(src, h, ext, globalPax, block, headerOffset, warnings) {
  const pax = new Map(globalPax);
  const sparseOffsets = [];
  const sparseSizes = [];
  if (ext.pax) {
    for (const [k, v] of ext.pax) {
      if (k === 'GNU.sparse.offset') sparseOffsets.push(v);
      else if (k === 'GNU.sparse.numbytes') sparseSizes.push(v);
      else if (v === '') pax.delete(k);
      else pax.set(k, v);
    }
  }

  let name = pax.get('path') ?? ext.longName ?? h.name;
  const linkname = pax.get('linkpath') ?? ext.longLink ?? h.linkname;
  let size = h.size;
  let uid = h.uid;
  let gid = h.gid;
  let mtime = h.mtime;
  if (pax.has('size')) size = paxInt(pax.get('size'), size, 'size', headerOffset, warnings);
  if (pax.has('uid')) uid = paxInt(pax.get('uid'), uid, 'uid', headerOffset, warnings);
  if (pax.has('gid')) gid = paxInt(pax.get('gid'), gid, 'gid', headerOffset, warnings);
  if (pax.has('mtime')) {
    const t = Number(pax.get('mtime'));
    if (Number.isFinite(t)) mtime = t;
    else paxWarn(warnings, headerOffset, 'mtime');
  }

  let typeflag = h.typeflag;
  let dataSize = size;
  let sparse = null;

  if (typeflag === 'S') {
    sparse = await readOldGnuSparse(src, block, headerOffset);
    dataSize = size;
    size = sparse.realSize;
  } else if (pax.has('GNU.sparse.major') || pax.has('GNU.sparse.size') || pax.has('GNU.sparse.realsize')
             || pax.has('GNU.sparse.map') || sparseOffsets.length > 0) {
    const major = pax.get('GNU.sparse.major');
    const realSize = paxInt(pax.get('GNU.sparse.realsize') ?? pax.get('GNU.sparse.size') ?? '', -1,
      'GNU.sparse.realsize', headerOffset, warnings);
    if (realSize < 0) throw badSparse(headerOffset);
    typeflag = 'S';
    dataSize = size;
    if (major === '1') {
      const map = await readSparse10Map(src, headerOffset);
      dataSize = size - map.bytes;
      sparse = { realSize, map: map.map };
    } else if (pax.has('GNU.sparse.map')) {
      sparse = { realSize, map: pairs(pax.get('GNU.sparse.map').split(','), headerOffset) };
    } else {
      if (sparseOffsets.length !== sparseSizes.length) throw badSparse(headerOffset);
      const flat = [];
      sparseOffsets.forEach((o, i) => flat.push(o, sparseSizes[i]));
      sparse = { realSize, map: pairs(flat, headerOffset) };
    }
    if (pax.has('GNU.sparse.name')) name = pax.get('GNU.sparse.name');
    size = realSize;
  }
  if (sparse) {
    validateSparse(sparse, dataSize, headerOffset);
    for (const k of [...pax.keys()]) if (k.startsWith('GNU.sparse.')) pax.delete(k);
  }

  if (typeflag === 'D') {
    typeflag = '5';
  } else if (typeflag !== 'S' && !PASS_THROUGH.has(typeflag)) {
    typeflag = '0';
  }
  if (HEADER_ONLY.has(h.typeflag)) {
    // Header-only types store no data, whatever the size field says.
    size = 0;
    dataSize = 0;
  }

  const rest = {};
  for (const [k, v] of pax) if (!APPLIED_PAX.has(k)) rest[k] = v;

  return {
    header: { name, typeflag, size, mode: h.mode & 0xffff, uid, gid, mtime, linkname, pax: rest },
    dataSize,
    sparse,
  };
}

// -------------------------------------------------------------- body stream

class EntryBody {
  constructor(src, logicalSize, dataSize, sparse, entryOffset) {
    this.src = src;
    this.logicalLeft = logicalSize;
    this.storedLeft = dataSize;
    this.pad = padding(dataSize);
    this.sparse = sparse;
    this.pos = 0;
    this.seg = 0;
    this.entryOffset = entryOffset;
    this.busy = null;
    this.done = false;
    this._stream = null;
  }

  stream() {
    if (this._stream) return this._stream;
    this._stream = new ReadableStream({
      start: (controller) => {
        if (this.logicalLeft === 0) {
          this.done = true;
          controller.close();
        }
      },
      pull: (controller) => {
        const work = this.pull(controller);
        this.busy = work.catch(() => {});
        return work;
      },
      cancel: () => {
        this.done = true;
      },
    }, { highWaterMark: 0 });
    return this._stream;
  }

  async pull(controller) {
    if (this.done || this.logicalLeft === 0) {
      this.done = true;
      controller.close();
      return;
    }
    const chunk = this.sparse ? await this.sparseChunk() : await this.plainChunk();
    if (this.done) return;            // cancelled while the chunk was being read
    controller.enqueue(chunk);
    if (this.logicalLeft === 0) {
      this.done = true;
      controller.close();
    }
  }

  async plainChunk() {
    const part = await this.src.readSome(Math.min(CHUNK_MAX, this.logicalLeft));
    if (part.length === 0) throw truncated(this.src, this.entryOffset, 'the stream ends inside an entry');
    this.logicalLeft -= part.length;
    this.storedLeft -= part.length;
    return part;
  }

  async sparseChunk() {
    const { map, realSize } = this.sparse;
    while (this.seg < map.length && this.pos >= map[this.seg][0] + map[this.seg][1]) this.seg++;
    const seg = map[this.seg];
    if (seg && this.pos >= seg[0]) {
      const end = seg[0] + seg[1];
      const part = await this.src.readSome(Math.min(CHUNK_MAX, end - this.pos));
      if (part.length === 0) throw truncated(this.src, this.entryOffset, 'the stream ends inside an entry');
      this.storedLeft -= part.length;
      this.pos += part.length;
      this.logicalLeft -= part.length;
      return part;
    }
    const holeEnd = seg ? seg[0] : realSize;
    const n = Math.min(CHUNK_MAX, holeEnd - this.pos);
    this.pos += n;
    this.logicalLeft -= n;
    return new Uint8Array(n);
  }

  async finish() {
    if (this.busy) await this.busy;
    this.done = true;
    const stored = this.storedLeft;
    const skipped = await this.src.skip(stored + this.pad);
    if (skipped < stored) throw truncated(this.src, this.entryOffset, 'the stream ends inside an entry');
    this.storedLeft = 0;
    this.pad = 0;
    this.logicalLeft = 0;
  }
}

// ------------------------------------------------------------------ sparse

async function readOldGnuSparse(src, block, headerOffset) {
  const map = [];
  const addEntries = (b, start, count) => {
    for (let i = 0; i < count; i++) {
      const at = start + i * 24;
      if (b[at] === 0) break;
      const off = parseNumeric(b, at, 12);
      const len = parseNumeric(b, at + 12, 12);
      if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0) throw badSparse(headerOffset);
      map.push([off, len]);
    }
  };
  addEntries(block, 386, 4);
  let extended = block[482] !== 0;
  let extBytes = 0;
  while (extended) {
    // Each block adds 21 map entries to the heap: the chain gets the same bound as any
    // other extension record, so its memory never grows with the stream.
    extBytes += BLOCK;
    if (extBytes > EXT_BODY_MAX) {
      throw new EngineError(ErrorCode.NOT_A_TAR,
        `The sparse header of the tar entry at offset ${headerOffset} runs past ${EXT_BODY_MAX} bytes of extension blocks.`,
        { offset: headerOffset });
    }
    const ext = await src.readExact(BLOCK);
    if (ext.length < BLOCK) throw truncated(src, headerOffset, 'the stream ends inside a sparse header');
    addEntries(ext, 0, 21);
    extended = ext[504] !== 0;
  }
  // A negative logical size would be subtracted from every byte count downstream.
  const realSize = parseNumeric(block, 483, 12);
  if (!Number.isSafeInteger(realSize) || realSize < 0) throw badSparse(headerOffset);
  return { realSize, map };
}

async function readSparse10Map(src, headerOffset) {
  // Decimal numbers, one per line: count, then offset/size pairs; padded to a block.
  const numbers = [];
  let needed = 1;
  let consumed = 0;
  let line = '';
  while (numbers.length < needed) {
    const b = await src.readExact(BLOCK);
    if (b.length < BLOCK) throw truncated(src, headerOffset, 'the stream ends inside a sparse map');
    consumed += BLOCK;
    // The map is held in memory: it gets the bound of any other extension record.
    if (consumed > EXT_BODY_MAX) throw sparseMapTooLarge(headerOffset);
    for (let i = 0; i < BLOCK && numbers.length < needed; i++) {
      if (b[i] === 0x0a) {
        const n = Number(line);
        if (line === '' || !Number.isSafeInteger(n) || n < 0) throw badSparse(headerOffset);
        numbers.push(n);
        if (numbers.length === 1) {
          // 2 × n more lines of at least two bytes each ("0\n") must fit within the bound.
          if (4 * n > EXT_BODY_MAX) throw sparseMapTooLarge(headerOffset);
          needed = 1 + 2 * n;
        }
        line = '';
      } else {
        line += String.fromCharCode(b[i]);
        if (line.length > 32) throw badSparse(headerOffset);
      }
    }
  }
  return { map: pairs(numbers.slice(1), headerOffset), bytes: consumed };
}

function sparseMapTooLarge(offset) {
  return new EngineError(ErrorCode.NOT_A_TAR,
    `The sparse map of the tar entry at offset ${offset} is larger than ${EXT_BODY_MAX} bytes.`, { offset });
}

function pairs(flat, headerOffset) {
  if (flat.length % 2 !== 0) throw badSparse(headerOffset);
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    const off = Number(flat[i]);
    const len = Number(flat[i + 1]);
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0) throw badSparse(headerOffset);
    out.push([off, len]);
  }
  return out;
}

function validateSparse(sparse, dataSize, headerOffset) {
  let end = 0;
  let total = 0;
  for (const [off, len] of sparse.map) {
    if (off < end || off + len > sparse.realSize) throw badSparse(headerOffset);
    end = off + len;
    total += len;
  }
  if (total !== dataSize) throw badSparse(headerOffset);
}

function badSparse(offset) {
  return new EngineError(ErrorCode.NOT_A_TAR, `Invalid sparse file map in the tar entry at offset ${offset}.`, { offset });
}

// ------------------------------------------------------------------ header

function parseHeaderBlock(b, offset) {
  const stored = parseNumeric(b, 148, 8);
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const v = i >= 148 && i < 156 ? 32 : b[i];
    unsigned += v;
    signed += v > 127 ? v - 256 : v;
  }
  if (!Number.isFinite(stored) || (stored !== unsigned && stored !== signed)) {
    throw new EngineError(ErrorCode.NOT_A_TAR,
      offset === 0
        ? 'Not a tar archive: the first block is not a valid tar header.'
        : `Invalid tar header at offset ${offset} (checksum mismatch).`,
      { offset });
  }

  const posix = b[257] === 0x75 && b[258] === 0x73 && b[259] === 0x74 && b[260] === 0x61
    && b[261] === 0x72 && b[262] === 0;                       // "ustar\0"
  let name = decodeField(b, 0, 100);
  if (posix && b[345] !== 0) name = `${decodeField(b, 345, 155)}/${name}`;

  const mode = parseNumeric(b, 100, 8);
  const uid = parseNumeric(b, 108, 8);
  const gid = parseNumeric(b, 116, 8);
  const size = parseNumeric(b, 124, 12);
  const mtime = parseNumeric(b, 136, 12);
  if (![mode, uid, gid, size, mtime].every(Number.isFinite) || size < 0) {
    throw new EngineError(ErrorCode.NOT_A_TAR, `Invalid numeric field in the tar header at offset ${offset}.`, { offset });
  }
  const typeflag = b[156] === 0 ? '0' : String.fromCharCode(b[156]);
  return { name, typeflag, size, mode, uid, gid, mtime, linkname: decodeField(b, 157, 100) };
}

/** Octal (NUL/space terminated) or GNU base-256. NaN when malformed or not a safe integer. */
function parseNumeric(b, off, len) {
  const first = b[off];
  if (first & 0x80) {
    // A base-256 field holds up to 95 bits; past 2^53 the sum is no longer exact,
    // so such a value is malformed rather than rounded.
    if (first === 0xff) {
      // Negative: two's complement over the remaining bytes.
      let inv = 0;
      for (let i = 1; i < len; i++) {
        inv = inv * 256 + (255 - b[off + i]);
        if (inv >= Number.MAX_SAFE_INTEGER) return NaN;
      }
      return -(inv + 1);
    }
    let v = first & 0x7f;
    for (let i = 1; i < len; i++) {
      v = v * 256 + b[off + i];
      if (v > Number.MAX_SAFE_INTEGER) return NaN;
    }
    return v;
  }
  let i = off;
  const end = off + len;
  while (i < end && b[i] === 0x20) i++;
  let v = 0;
  let digits = 0;
  for (; i < end; i++) {
    const c = b[i];
    if (c >= 0x30 && c <= 0x37) {
      v = v * 8 + (c - 0x30);
      digits++;
    } else if (c === 0x20 || c === 0) {
      break;
    } else {
      return NaN;
    }
  }
  for (; i < end; i++) if (b[i] !== 0x20 && b[i] !== 0) return NaN;
  return digits === 0 ? 0 : v;
}

function decodeField(b, off, len) {
  let end = off;
  const max = off + len;
  while (end < max && b[end] !== 0) end++;
  return decodeString(b, off, end);
}

function decodeString(b, start, end) {
  while (end > start && b[end - 1] === 0) end--;
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (b[i] > 0x7f) {
      ascii = false;
      break;
    }
  }
  const view = b.subarray(start, end);
  return ascii ? latin1.decode(view) : decodeName(view);
}

// --------------------------------------------------------------------- PAX

/** @returns {Array<[string, string]>} records in order */
function parsePax(bytes, offset, warnings) {
  const records = [];
  let pos = 0;
  while (pos < bytes.length) {
    if (bytes[pos] === 0) break;
    let sp = pos;
    while (sp < bytes.length && sp - pos < 20 && bytes[sp] >= 0x30 && bytes[sp] <= 0x39) sp++;
    const len = sp > pos && bytes[sp] === 0x20 ? Number(latin1.decode(bytes.subarray(pos, sp))) : NaN;
    if (!(len > sp - pos + 1) || pos + len > bytes.length || bytes[pos + len - 1] !== 0x0a) {
      paxInvalid(warnings, makeWarning(MODULE, 'TAR_PAX_INVALID', 'warn',
        `Malformed PAX record in the header at offset ${offset}; the rest of that header was ignored.`,
        { offset }));
      break;
    }
    const rec = bytes.subarray(sp + 1, pos + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq <= 0) {
      paxInvalid(warnings, makeWarning(MODULE, 'TAR_PAX_INVALID', 'warn',
        `PAX record without a key in the header at offset ${offset}; the rest of that header was ignored.`,
        { offset }));
      break;
    }
    records.push([decodeString(rec, 0, eq), decodeRaw(rec.subarray(eq + 1))]);
    pos += len;
  }
  return records;
}

function decodeRaw(view) {
  return decodeName(view);
}

function paxInt(value, fallback, key, offset, warnings) {
  const n = Number(value);
  // Sizes, ids and sparse lengths are never negative; a negative size would walk the reader backwards.
  if (value !== '' && /^\d+$/.test(value) && Number.isSafeInteger(n)) return n;
  paxWarn(warnings, offset, key);
  return fallback;
}

function paxWarn(warnings, offset, key) {
  paxInvalid(warnings, makeWarning(MODULE, 'TAR_PAX_INVALID', 'warn',
    `Ignored the invalid PAX ${key} value in the header at offset ${offset}.`, { offset, key }));
}

/** warnings → TAR_PAX_INVALID warnings not listed. One per header could otherwise grow with the stream. */
const paxUnlisted = new WeakMap();

function paxInvalid(warnings, w) {
  let listed = 0;
  for (const x of warnings) if (x.code === 'TAR_PAX_INVALID') listed++;
  if (listed < PAX_WARN_MAX) warnings.push(w);
  else paxUnlisted.set(warnings, (paxUnlisted.get(warnings) ?? 0) + 1);
}

function listUnlistedPax(warnings) {
  const n = paxUnlisted.get(warnings) ?? 0;
  if (n === 0) return;
  paxUnlisted.delete(warnings);
  warnings.push(makeWarning(MODULE, 'TAR_PAX_INVALID', 'warn',
    `${n} more invalid PAX records were ignored and are not listed.`, { unlisted: n }));
}

// ----------------------------------------------------------------- helpers

function padding(size) {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function isZero(b) {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false;
  return true;
}

function truncated(src, entryOffset, why) {
  return new EngineError(ErrorCode.TRUNCATED_TAR,
    `Truncated tar: ${why} (stream ended at byte ${src.bytesRead}).`,
    { offset: src.bytesRead, entryOffset });
}
