// elf-probe.js — entry body chunks → ElfInfo | null.
//
// The ELF header is read as soon as its bytes arrive. Its e_shoff,
// e_shentsize and e_shnum say where the section header table is, and the
// probe copies exactly those bytes as the stream passes them, wherever they
// lie: GNU ld puts the table at the end of the file, Go's internal linker
// right after the program headers. `.shstrtab` is then located through the
// captured table:
//   after the table   → copied as the stream passes it
//   before the table  → read from a ring buffer holding the last
//                       `elfTableLimit` bytes before e_shoff, kept only until
//                       the stream reaches e_shoff
// The program header table (e_phoff, e_phentsize, e_phnum) is copied the same
// way, and ElfInfo.loadSegmentEnd is the largest p_offset + p_filesz of its
// PT_LOAD entries: where the file's loaded content ends, which strip never
// moves back.
// Retained per file: the header, and at most `elfTableLimit` bytes each of
// section table, ring buffer, `.shstrtab` and program header table. The
// probe never seeks and never retains the whole file.
//
// finish() returns null when the bytes are not an ELF file (bad magic, unknown
// class or byte order, shorter than its header). Otherwise:
//   e_shoff == 0 (no section table)             → sections [], truncated false, namesKnown false
//   table larger than elfTableLimit, cut off by
//   the end of the file, starting inside the
//   header, or with an entry size too small    → sections [], truncated true
//   `.shstrtab` not captured (before the table
//   and outside the ring buffer, larger than
//   elfTableLimit, overlapping the table,
//   SHT_NOBITS, or a bad index)                → names null, namesKnown false
// The table's position never causes `truncated`. ElfSection.size is sh_size
// as stored, SHT_NOBITS included; consumers treat type 8 as occupying no file
// bytes. Extended numbering (e_shnum 0, e_shstrndx SHN_XINDEX) is read from
// section 0, which is the first table entry to arrive. ElfSection.offset is
// sh_offset as stored. loadSegmentEnd is null when there are no program
// headers or no PT_LOAD entry, when the program header table is larger than
// elfTableLimit, starts inside the ELF header, is cut off by the end of the
// file, has an entry size too small, or uses extended numbering (PN_XNUM).

const IDENT_BYTES = 5;
const INITIAL_RING = 64 * 1024;
const SHN_XINDEX = 0xffff;
const SHT_NOBITS = 8;
const PT_LOAD = 1;
const PN_XNUM = 0xffff;

/**
 * @param {{ elfTableLimit: number }} limits
 * @returns {import('./types.js').ElfProbe}
 */
export function createElfProbe(limits) {
  const limit = Math.max(0, Math.floor(limits.elfTableLimit));
  const head = new Uint8Array(64);
  let headLen = 0;
  let headNeed = IDENT_BYTES;
  let pos = 0;
  let finished = false;
  /** null until the header is complete; false when the input is not ELF */
  let layout = null;
  const ring = new Ring(limit);
  const table = { len: 0, have: 0, buf: null, failed: false, needCount: false, done: false };
  /** .shstrtab: where it is and, when it lies after the table, its bytes */
  let names = null;
  /** program header table bytes, or null when they cannot be captured */
  let phdrs = null;

  function push(chunk) {
    if (finished || chunk.length === 0) return;
    let i = 0;
    while (layout === null && i < chunk.length) {
      const n = Math.min(headNeed - headLen, chunk.length - i);
      head.set(chunk.subarray(i, i + n), headLen);
      headLen += n;
      i += n;
      pos += n;
      if (headLen < headNeed) break;
      if (headNeed === IDENT_BYTES) {
        const cls = identClass(head);
        if (cls === 0) layout = false;
        else headNeed = cls === 64 ? 64 : 52;
      } else {
        layout = readLayout(head.subarray(0, headLen));
        if (layout) planPhdrs();
        if (layout && layout.shoff !== 0 && !layout.malformed) planTable();
      }
    }
    if (i < chunk.length) scan(chunk.subarray(i));
  }

  function planTable() {
    const { shnum, entsize } = layout;
    table.needCount = shnum === 0;
    table.len = table.needCount ? entsize : shnum * entsize;
    if (table.len > limit) {
      table.failed = true;
      return;
    }
    table.buf = new Uint8Array(table.len);
  }

  function planPhdrs() {
    const { phoff, phnum, phentsize, is64 } = layout;
    const len = phnum * phentsize;
    if (phoff === 0 || phnum === 0 || phnum === PN_XNUM || phentsize < (is64 ? 56 : 32)) return;
    if (!Number.isSafeInteger(phoff) || phoff < pos || len > limit) return;
    phdrs = { offset: phoff, len, have: 0, buf: new Uint8Array(len) };
  }

  function scan(bytes) {
    const start = pos;
    const end = pos + bytes.length;
    pos = end;
    if (phdrs && phdrs.have < phdrs.len) {
      const from = Math.max(start, phdrs.offset + phdrs.have);
      const to = Math.min(end, phdrs.offset + phdrs.len);
      if (from < to) {
        phdrs.buf.set(bytes.subarray(from - start, to - start), phdrs.have);
        phdrs.have += to - from;
      }
    }
    if (!layout || layout.shoff === 0 || layout.malformed || table.failed) return;
    const { shoff } = layout;

    if (start < shoff) ring.push(bytes.subarray(0, Math.min(end, shoff) - start));

    while (!table.failed && !table.done) {
      const from = Math.max(start, shoff + table.have);
      const to = Math.min(end, shoff + table.len);
      if (from >= to) break;
      table.buf.set(bytes.subarray(from - start, to - start), table.have);
      table.have += to - from;
      if (table.have < table.len) break;
      tableFilled();
    }

    if (names && names.buf && names.have < names.size) {
      const from = Math.max(start, names.offset + names.have);
      const to = Math.min(end, names.offset + names.size);
      if (from < to) {
        names.buf.set(bytes.subarray(from - start, to - start), names.have);
        names.have += to - from;
      }
    }
  }

  function tableFilled() {
    const { entsize, is64, le } = layout;
    const view = new DataView(table.buf.buffer, table.buf.byteOffset, table.buf.byteLength);
    if (table.needCount) {
      table.needCount = false;
      const count = readEntry(view, 0, is64, le).size;
      const len = count * entsize;
      if (!Number.isSafeInteger(len) || len > limit) {
        table.failed = true;
        return;
      }
      layout.shnum = count;
      if (len > table.len) {
        const grown = new Uint8Array(len);
        grown.set(table.buf);
        table.buf = grown;
        table.len = len;
        return; // keep copying
      }
      table.len = len;
    }
    table.done = true;
    const entries = table.len / entsize;
    const zero = entries > 0 ? readEntry(view, 0, is64, le) : null;
    if (layout.shstrndx === SHN_XINDEX && zero) layout.shstrndx = zero.link;
    const idx = layout.shstrndx;
    if (idx <= 0 || idx >= entries) return;
    const s = readEntry(view, idx * entsize, is64, le);
    if (s.type === SHT_NOBITS || !Number.isSafeInteger(s.offset) || !Number.isSafeInteger(s.size)) return;
    const tableEnd = layout.shoff + table.len;
    if (s.offset >= tableEnd) {
      if (s.size <= limit) names = { offset: s.offset, size: s.size, have: 0, buf: new Uint8Array(s.size) };
    } else if (s.offset + s.size <= layout.shoff) {
      names = { offset: s.offset, size: s.size, have: 0, buf: null };
    }
  }

  function finish() {
    if (finished) throw new Error('ElfProbe.finish() called twice');
    finished = true;
    if (!layout) return null;
    const { is64, le } = layout;
    const info = {
      class: is64 ? 64 : 32,
      endian: le ? 'LE' : 'BE',
      type: layout.type,
      machine: layout.machine,
      sections: [],
      shstrndx: layout.shstrndx,
      namesKnown: false,
      truncated: false,
      loadSegmentEnd: loadSegmentEnd(),
    };
    if (layout.shoff === 0) return info;
    if (layout.malformed || table.failed || !table.done) return { ...info, truncated: true };

    const view = new DataView(table.buf.buffer, table.buf.byteOffset, table.buf.byteLength);
    const raw = [];
    for (let at = 0; at < table.len; at += layout.entsize) raw.push(readEntry(view, at, is64, le));

    let strings = null;
    if (names && names.buf) {
      if (names.have === names.size) strings = names.buf;
    } else if (names) {
      const ringStart = layout.shoff - ring.len;
      if (names.offset >= ringStart) {
        const from = names.offset - ringStart;
        strings = ring.linear().subarray(from, from + names.size);
      }
    }
    info.namesKnown = strings !== null;
    // Sections that point at the same string share one decoded name, so a table of many
    // entries naming one long string holds that string once.
    const decoded = new Map();
    const nameAt = (at) => {
      let name = decoded.get(at);
      if (name === undefined) {
        name = cString(strings, at);
        decoded.set(at, name);
      }
      return name;
    };
    info.sections = raw.map((s) => ({
      name: strings ? nameAt(s.name) : null,
      type: s.type,
      flags: s.flags,
      offset: s.offset,
      size: s.size,
      link: s.link,
    }));
    return info;
  }

  function loadSegmentEnd() {
    if (!phdrs || phdrs.have < phdrs.len) return null;
    const { is64, le, phentsize } = layout;
    const view = new DataView(phdrs.buf.buffer, phdrs.buf.byteOffset, phdrs.buf.byteLength);
    let max = null;
    for (let at = 0; at < phdrs.len; at += phentsize) {
      if (view.getUint32(at, le) !== PT_LOAD) continue;
      const offset = is64 ? u64(view, at + 8, le) : view.getUint32(at + 4, le);
      const filesz = is64 ? u64(view, at + 32, le) : view.getUint32(at + 16, le);
      const segEnd = offset + filesz;
      if (!Number.isSafeInteger(segEnd)) return null;
      if (max === null || segEnd > max) max = segEnd;
    }
    return max;
  }

  return { push, finish };
}

/** 32 or 64 for a valid ELF ident, else 0. */
function identClass(b) {
  if (b[0] !== 0x7f || b[1] !== 0x45 || b[2] !== 0x4c || b[3] !== 0x46) return 0;
  return b[4] === 1 ? 32 : b[4] === 2 ? 64 : 0;
}

function readLayout(head) {
  const is64 = head[4] === 2;
  if (head[5] !== 1 && head[5] !== 2) return false;
  const le = head[5] === 1;
  const hv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const shoff = is64 ? u64(hv, 40, le) : hv.getUint32(32, le);
  const entsize = hv.getUint16(is64 ? 58 : 46, le);
  const headerSize = is64 ? 64 : 52;
  return {
    is64,
    le,
    type: hv.getUint16(16, le),
    machine: hv.getUint16(18, le),
    shoff,
    entsize,
    phoff: is64 ? u64(hv, 32, le) : hv.getUint32(28, le),
    phentsize: hv.getUint16(is64 ? 54 : 42, le),
    phnum: hv.getUint16(is64 ? 56 : 44, le),
    shnum: hv.getUint16(is64 ? 60 : 48, le),
    shstrndx: hv.getUint16(is64 ? 62 : 50, le),
    malformed: shoff !== 0
      && (!Number.isSafeInteger(shoff) || shoff < headerSize || entsize < (is64 ? 64 : 40)),
  };
}

function readEntry(view, at, is64, le) {
  return is64
    ? {
      name: view.getUint32(at, le),
      type: view.getUint32(at + 4, le),
      flags: u64(view, at + 8, le),
      offset: u64(view, at + 24, le),
      size: u64(view, at + 32, le),
      link: view.getUint32(at + 40, le),
    }
    : {
      name: view.getUint32(at, le),
      type: view.getUint32(at + 4, le),
      flags: view.getUint32(at + 8, le),
      offset: view.getUint32(at + 16, le),
      size: view.getUint32(at + 20, le),
      link: view.getUint32(at + 24, le),
    };
}

/** The last `capacity` bytes pushed. */
class Ring {
  constructor(capacity) {
    this.capacity = capacity;
    this.buf = new Uint8Array(Math.min(capacity, INITIAL_RING));
    this.start = 0;
    this.len = 0;
  }

  push(chunk) {
    const { capacity } = this;
    if (capacity === 0 || chunk.length === 0) return;
    if (chunk.length >= capacity) {
      if (this.buf.length < capacity) this.buf = new Uint8Array(capacity);
      this.buf.set(chunk.subarray(chunk.length - capacity));
      this.start = 0;
      this.len = capacity;
      return;
    }
    if (this.len + chunk.length > this.buf.length && this.buf.length < capacity) {
      const grown = new Uint8Array(Math.min(capacity, Math.max(this.buf.length * 2, this.len + chunk.length)));
      grown.set(this.linear());
      this.buf = grown;
      this.start = 0;
    }
    const cap = this.buf.length;
    const write = (this.start + this.len) % cap;
    const first = Math.min(chunk.length, cap - write);
    this.buf.set(chunk.subarray(0, first), write);
    if (first < chunk.length) this.buf.set(chunk.subarray(first), 0);
    this.len += chunk.length;
    if (this.len > cap) {
      this.start = (this.start + this.len - cap) % cap;
      this.len = cap;
    }
  }

  linear() {
    const { buf, start, len } = this;
    const first = Math.min(len, buf.length - start);
    if (first === len) return buf.subarray(start, start + len);
    const out = new Uint8Array(len);
    out.set(buf.subarray(start, start + first), 0);
    out.set(buf.subarray(0, len - first), first);
    return out;
  }
}

function u64(view, at, le) {
  const v = view.getBigUint64(at, le);
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : Number.NaN;
}

const decoder = new TextDecoder('latin1');

// Longest section name kept. Every entry of a table may point at the same
// unterminated megabyte of `.shstrtab`, so an uncapped name costs table × strings.
const NAME_MAX = 256;

function cString(bytes, from) {
  if (from >= bytes.length) return '';
  let stop = from;
  const limit = Math.min(bytes.length, from + NAME_MAX);
  while (stop < limit && bytes[stop] !== 0) stop++;
  return decoder.decode(bytes.subarray(from, stop));
}
