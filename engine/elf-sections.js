// elf-sections.js — ELF section table → names, sizes and debug/symbol flags
// (CONTRACTS §2.11).
//
// describeElfSections reads the ElfInfo that elf-probe captured in pass 1
// (FileEntry.elf); readElfSections runs elf-probe over the bytes of a whole
// file first, so both read 32- and 64-bit files in either byte order with the
// same rules. Neither guesses:
//   NOT_ELF                 the bytes are not an ELF file (ElfInfo null)
//   ELF_TABLE_NOT_CAPTURED  the section header table could not be captured
//                           (ElfInfo.truncated: too large, cut off or malformed)
//   BAD_VALUE               a section's sh_size or sh_flags is beyond 2^53
//                           (elf-probe stores NaN), so no total can be formed
// A file without a section table (e_shoff 0) is read as having no sections.
//
// Per section:
//   fileBytes  sh_size, except SHT_NOBITS (type 8), which occupies no file bytes
//   symbols    the static symbol table: SHT_SYMTAB (2), its extended index
//              table SHT_SYMTAB_SHNDX (18), and the SHT_STRTAB (3) a
//              SHT_SYMTAB links to (never the section-name table). `.dynsym`
//              and `.dynstr` are loaded at run time and are not flagged.
//   debug      what GNU binutils treats as debugging information (BFD,
//              _bfd_elf_make_section_from_shdr): a section without SHF_ALLOC
//              whose name starts with `.debug`, `.gnu.debuglto_.debug_`,
//              `.gnu.linkonce.wi.`, `.zdebug`, `.line` or `.stab`, or is
//              `.gdb_index`. Never debug, names or not: an allocated section,
//              SHT_NULL, the section-name table (e_shstrndx) and a symbols
//              section (so the two totals never overlap). Any other section
//              is null when section names were not captured (namesKnown false).
// debugBytes is null when any section's debug flag is null. Neither total is a
// strip prediction: strip savings are the §2.8 range.

import { createElfProbe } from './elf-probe.js';

const FORMAT = 'elf-sections';
const SHF_ALLOC = 0x2;
const SHT_NULL = 0;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_NOBITS = 8;
const SHT_SYMTAB_SHNDX = 18;
// BFD marks these debugging by type, whatever they are called (`.mdebug`).
const SHT_MIPS_DEBUG = 0x70000005;
const SHT_ALPHA_DEBUG = 0x70000001;
const EM_MIPS = new Set([8, 10]);
const EM_ALPHA = new Set([41, 0x9026]);
const DEBUG_PREFIXES = ['.debug', '.gnu.debuglto_.debug_', '.gnu.linkonce.wi.', '.zdebug', '.line', '.stab'];

/**
 * @param {import('./types.js').ElfInfo|null} elf
 * @returns {import('./types.js').ElfSectionsResult | import('./types.js').Unparseable}
 */
export function describeElfSections(elf) {
  if (elf === null || elf === undefined) {
    return unparseable('NOT_ELF', 'The file is not an ELF file.');
  }
  if (elf.truncated) {
    return unparseable('ELF_TABLE_NOT_CAPTURED',
      'The section header table could not be read (larger than the capture limit, cut off, or malformed).');
  }
  const bad = elf.sections.findIndex((s) => !Number.isSafeInteger(s.size) || !Number.isSafeInteger(s.flags));
  if (bad >= 0) {
    return unparseable('BAD_VALUE', `Section ${bad} has a size or flags value too large to be real (beyond 2^53).`);
  }
  const linked = new Set();
  for (const s of elf.sections) {
    if (s.type === SHT_SYMTAB) linked.add(s.link);
  }
  linked.delete(elf.shstrndx);
  linked.delete(0);

  let debugBytes = 0;
  let symbolBytes = 0;
  const sections = elf.sections.map((s, index) => {
    const fileBytes = s.type === SHT_NOBITS ? 0 : s.size;
    const symbols = s.type === SHT_SYMTAB || s.type === SHT_SYMTAB_SHNDX
      || (s.type === SHT_STRTAB && linked.has(index));
    let debug;
    if (symbols || (s.flags & SHF_ALLOC) !== 0 || s.type === SHT_NULL || index === elf.shstrndx) debug = false;
    else if ((s.type === SHT_MIPS_DEBUG && EM_MIPS.has(elf.machine)) || (s.type === SHT_ALPHA_DEBUG && EM_ALPHA.has(elf.machine))) debug = true;
    else if (!elf.namesKnown || s.name === null) debug = null;
    else debug = isDebugName(s.name);
    if (symbols) symbolBytes += fileBytes;
    if (debug === null) debugBytes = null;
    else if (debug && debugBytes !== null) debugBytes += fileBytes;
    return {
      index,
      name: s.name,
      type: s.type,
      flags: s.flags,
      size: s.size,
      fileBytes,
      debug,
      symbols,
    };
  });
  return {
    status: 'ok',
    format: FORMAT,
    class: elf.class,
    endian: elf.endian,
    type: elf.type,
    machine: elf.machine,
    namesKnown: elf.namesKnown,
    sections,
    debugBytes,
    symbolBytes,
    warnings: [],
  };
}

/**
 * @param {Uint8Array} bytes   a whole ELF file
 * @returns {import('./types.js').ElfSectionsResult | import('./types.js').Unparseable}
 */
export function readElfSections(bytes) {
  if (!(bytes instanceof Uint8Array)) return unparseable('NOT_BYTES', 'The input is not a byte array.');
  const probe = createElfProbe({ elfTableLimit: bytes.length });
  probe.push(bytes);
  return describeElfSections(probe.finish());
}

function isDebugName(name) {
  return name === '.gdb_index' || DEBUG_PREFIXES.some((p) => name.startsWith(p));
}

function unparseable(reason, message) {
  return { status: 'unparseable', format: FORMAT, reason, message, line: null };
}
