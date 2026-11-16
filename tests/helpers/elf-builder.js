// elf-builder.js — synthetic ELF files for tests.

const enc = new TextEncoder();

/**
 * Layout: header, [program headers if segments], [table if tableFirst], section contents (the last one is
 * .shstrtab), `gap` zero bytes, [table], `trailer` bytes.
 *
 * o: { cls: 32|64, endian: 'LE'|'BE', type, machine, tableFirst, gap, trailer,
 *      extended (e_shnum 0 / SHN_XINDEX), noTable (e_shoff 0),
 *      shstrPad (extra zero bytes at the end of .shstrtab),
 *      segments: [{ type, offset, filesz }] (program headers; the layout does
 *      not depend on their values, so build once to learn offsets),
 *      sections: [{ name, type, flags, size, link }] }   (section 0 and .shstrtab are added)
 * @returns {{ bytes: Uint8Array, shoff: number, shnum: number, shstrndx: number, offsets: number[], phoff: number }}
 */
export function buildElf(o = {}) {
  const is64 = (o.cls ?? 64) === 64;
  const le = (o.endian ?? 'LE') === 'LE';
  const ehsize = is64 ? 64 : 52;
  const shentsize = is64 ? 64 : 40;
  const phentsize = is64 ? 56 : 32;
  const segments = o.segments ?? [];
  const user = o.sections ?? [];
  const names = ['', ...user.map((s) => s.name), '.shstrtab'];
  const nameOff = [];
  let strLen = 0;
  for (const n of names) {
    nameOff.push(strLen);
    strLen += enc.encode(n).length + 1;
  }
  const shstr = new Uint8Array(strLen + (o.shstrPad ?? 0));
  names.forEach((n, i) => shstr.set(enc.encode(n), nameOff[i]));
  const all = [
    { type: 0, flags: 0, size: 0, link: 0 },
    ...user,
    { type: 3, flags: 0, size: shstr.length, link: 0, data: shstr },
  ];
  const shnum = all.length;
  const shstrndx = shnum - 1;

  const phoff = segments.length > 0 ? ehsize : 0;
  let off = ehsize + segments.length * phentsize;
  let shoff = 0;
  if (o.tableFirst) {
    shoff = off;
    off += shnum * shentsize;
  }
  const offsets = all.map((s) => {
    if (s.type === 0) return 0;
    const at = off;
    if (s.type !== 8) off += s.size;
    return at;
  });
  off += o.gap ?? 0;
  if (!o.tableFirst) {
    shoff = off;
    off += shnum * shentsize;
  }
  off += o.trailer ?? 0;

  const buf = new Uint8Array(off);
  const dv = new DataView(buf.buffer);
  buf.set([0x7f, 0x45, 0x4c, 0x46, is64 ? 2 : 1, le ? 1 : 2, 1]);
  dv.setUint16(16, o.type ?? 2, le);
  dv.setUint16(18, o.machine ?? 62, le);
  const eShoff = o.noTable ? 0 : shoff;
  const eShnum = o.extended ? 0 : shnum;
  const eShstrndx = o.extended ? 0xffff : shstrndx;
  if (is64) {
    dv.setBigUint64(32, BigInt(phoff), le);
    dv.setUint16(54, phentsize, le);
    dv.setUint16(56, segments.length, le);
    dv.setBigUint64(40, BigInt(eShoff), le);
    dv.setUint16(52, ehsize, le);
    dv.setUint16(58, shentsize, le);
    dv.setUint16(60, eShnum, le);
    dv.setUint16(62, eShstrndx, le);
  } else {
    dv.setUint32(28, phoff, le);
    dv.setUint16(42, phentsize, le);
    dv.setUint16(44, segments.length, le);
    dv.setUint32(32, eShoff, le);
    dv.setUint16(40, ehsize, le);
    dv.setUint16(46, shentsize, le);
    dv.setUint16(48, eShnum, le);
    dv.setUint16(50, eShstrndx, le);
  }
  segments.forEach((g, i) => {
    const at = phoff + i * phentsize;
    dv.setUint32(at, g.type, le);
    if (is64) {
      dv.setBigUint64(at + 8, BigInt(g.offset), le);
      dv.setBigUint64(at + 32, BigInt(g.filesz), le);
    } else {
      dv.setUint32(at + 4, g.offset, le);
      dv.setUint32(at + 16, g.filesz, le);
    }
  });
  all.forEach((s, i) => {
    if (s.data) buf.set(s.data, offsets[i]);
    else if (s.type !== 0 && s.type !== 8) buf.fill(0xaa, offsets[i], offsets[i] + s.size);
  });
  all.forEach((s, i) => {
    const at = shoff + i * shentsize;
    const size = i === 0 && o.extended ? shnum : s.size;
    const link = i === 0 && o.extended ? shstrndx : (s.link ?? 0);
    dv.setUint32(at, nameOff[i], le);
    dv.setUint32(at + 4, s.type, le);
    if (is64) {
      dv.setBigUint64(at + 8, BigInt(s.flags ?? 0), le);
      dv.setBigUint64(at + 24, BigInt(offsets[i]), le);
      dv.setBigUint64(at + 32, BigInt(size), le);
      dv.setUint32(at + 40, link, le);
    } else {
      dv.setUint32(at + 8, s.flags ?? 0, le);
      dv.setUint32(at + 16, offsets[i], le);
      dv.setUint32(at + 20, size, le);
      dv.setUint32(at + 24, link, le);
    }
  });
  return { bytes: buf, shoff, shnum, shstrndx, offsets, phoff };
}

/** A typical unstripped binary's sections (indices 1..6). */
export const SAMPLE_SECTIONS = Object.freeze([
  { name: '.text', type: 1, flags: 0x6, size: 300 },
  { name: '.bss', type: 8, flags: 0x3, size: 50000 },
  { name: '.debug_info', type: 1, flags: 0, size: 120 },
  { name: '.symtab', type: 2, flags: 0, size: 96, link: 5 },
  { name: '.strtab', type: 3, flags: 0, size: 40 },
  { name: '.comment', type: 1, flags: 0x30, size: 12 },
]);
