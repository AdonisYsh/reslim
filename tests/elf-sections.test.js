// elf-sections: section names, sizes, debug and symbol-table flags (CONTRACTS §2.11).
//
// Real data: fixtures/readelf/<name>.tsv is GNU binutils' view of ELF files
// of fixtures a, c, d and e (tools/readelf-reference.mjs): readelf for the
// section table, objdump -h for BFD's DEBUGGING flag, strip for what
// --strip-debug and --strip-all remove. Fixture c's Go testdata covers
// 32- and 64-bit files in both byte orders.

import { test, assert } from './runner.js';
import { loadIndexDump, readText } from './env.js';
import { createElfProbe } from '../engine/elf-probe.js';
import { describeElfSections, readElfSections } from '../engine/elf-sections.js';
import { buildElf, SAMPLE_SECTIONS } from './helpers/elf-builder.js';

const MiB = 1024 * 1024;
const TYPES = {
  NULL: 0, PROGBITS: 1, SYMTAB: 2, STRTAB: 3, RELA: 4, HASH: 5, DYNAMIC: 6, NOTE: 7, NOBITS: 8, REL: 9, DYNSYM: 11,
  INIT_ARRAY: 14, FINI_ARRAY: 15, PREINIT_ARRAY: 16, GROUP: 17, 'SYMTAB SECTION INDICES': 18, RELR: 19,
  GNU_ATTRIBUTES: 0x6ffffff5, GNU_HASH: 0x6ffffff6, LLVM_ADDRSIG: 0x6fff4c03,
  VERDEF: 0x6ffffffd, VERNEED: 0x6ffffffe, VERSYM: 0x6fffffff,
  X86_64_UNWIND: 0x70000001, ARM_EXIDX: 0x70000001, ARM_ATTRIBUTES: 0x70000003, RISCV_ATTRIBUTES: 0x70000003,
  MIPS_REGINFO: 0x70000006, MIPS_OPTIONS: 0x7000000d, MIPS_DWARF: 0x7000001e, MIPS_ABIFLAGS: 0x7000002a,
};

function probe(bytes, limit = MiB, chunk = 4096) {
  const p = createElfProbe({ elfTableLimit: limit });
  for (let i = 0; i < bytes.length; i += chunk) p.push(bytes.subarray(i, i + chunk));
  return p.finish();
}

const view = (r) => r.sections.map((s) => [s.index, s.name, s.fileBytes, s.debug, s.symbols]);

// ---- synthetic

test('elf-sections: 32/64-bit, LE/BE — names, sizes and flags', () => {
  for (const cls of [32, 64]) {
    for (const endian of ['LE', 'BE']) {
      const label = `${cls}-bit ${endian}`;
      const { bytes } = buildElf({ cls, endian, type: 3, machine: 40, sections: SAMPLE_SECTIONS });
      const r = describeElfSections(probe(bytes));
      assert.equal(r.status, 'ok', label);
      assert.deepEqual([r.format, r.class, r.endian, r.type, r.machine, r.namesKnown], ['elf-sections', cls, endian, 3, 40, true], label);
      assert.deepEqual(view(r), [
        [0, '', 0, false, false],
        [1, '.text', 300, false, false],
        [2, '.bss', 0, false, false],
        [3, '.debug_info', 120, true, false],
        [4, '.symtab', 96, false, true],
        [5, '.strtab', 40, false, true],
        [6, '.comment', 12, false, false],
        [7, '.shstrtab', r.sections[7].size, false, false],
      ], label);
      assert.deepEqual(r.sections[2], { index: 2, name: '.bss', type: 8, flags: 3, size: 50000, fileBytes: 0, debug: false, symbols: false });
      assert.deepEqual([r.debugBytes, r.symbolBytes, r.warnings], [120, 136, []], label);
      assert.deepEqual(readElfSections(bytes), r, `${label}: whole-file reader`);
      assert.deepEqual(JSON.parse(JSON.stringify(r)), r);
    }
  }
});

test('elf-sections: the debug names are binutils\' (BFD) list, for non-allocated sections only', () => {
  const debug = ['.debug_info', '.debugfoo', '.zdebug_info', '.gnu.debuglto_.debug_info', '.gnu.linkonce.wi.x',
    '.line', '.lineinfo', '.stab', '.stabstr', '.gdb_index'];
  const other = ['.gnu_debuglink', '.gnu_debugaltlink', '.gdb_index2', 'debug_info', '.note.debug', '.gnu.debuglto_x',
    '.zdebu', '.comment', '.rodata'];
  const sections = [
    ...debug.map((name) => ({ name, type: 1, flags: 0, size: 10 })),
    ...other.map((name) => ({ name, type: 1, flags: 0, size: 1 })),
    { name: '.debug_alloc', type: 1, flags: 0x2, size: 100 },
    { name: '.debug_nobits', type: 8, flags: 0, size: 5000 },
  ];
  const r = readElfSections(buildElf({ sections }).bytes);
  const flag = Object.fromEntries(r.sections.map((s) => [s.name, s.debug]));
  for (const n of debug) assert.equal(flag[n], true, n);
  for (const n of other) assert.equal(flag[n], false, n);
  assert.equal(flag['.debug_alloc'], false, 'allocated sections are never debug');
  assert.equal(flag['.debug_nobits'], true, 'a NOBITS debug section is debug but occupies no bytes');
  assert.equal(r.debugBytes, debug.length * 10);
});

test('elf-sections: the static symbol table and its strings are symbols; .dynsym is not', () => {
  const sections = [
    { name: '.dynsym', type: 11, flags: 0x2, size: 48, link: 2 }, // 1
    { name: '.dynstr', type: 3, flags: 0x2, size: 20 }, // 2
    { name: '.symtab', type: 2, flags: 0, size: 72, link: 4 }, // 3
    { name: '.strtab', type: 3, flags: 0, size: 30 }, // 4
    { name: '.symtab_shndx', type: 18, flags: 0, size: 12, link: 3 }, // 5
    { name: '.other_str', type: 3, flags: 0, size: 7 }, // 6
    { name: '.symtab2', type: 2, flags: 0, size: 24, link: 8 }, // 7 → links the section-name table
  ];
  const r = readElfSections(buildElf({ sections }).bytes);
  assert.equal(r.sections.length, 9);
  assert.deepEqual(r.sections.map((s) => [s.name, s.symbols, s.debug]), [
    ['', false, false],
    ['.dynsym', false, false],
    ['.dynstr', false, false],
    ['.symtab', true, false],
    ['.strtab', true, false],
    ['.symtab_shndx', true, false],
    ['.other_str', false, false],
    ['.symtab2', true, false],
    ['.shstrtab', false, false],
  ]);
  assert.deepEqual([r.symbolBytes, r.debugBytes], [72 + 30 + 12 + 24, 0]);
});

test('elf-sections: without section names only what the table alone proves is flagged', () => {
  const { bytes, shnum } = buildElf({ sections: SAMPLE_SECTIONS, gap: 5000 });
  const elf = probe(bytes, shnum * 64 + 10, 1000);
  assert.equal(elf.namesKnown, false);
  const r = describeElfSections(elf);
  assert.deepEqual(view(r), [
    [0, null, 0, false, false],
    [1, null, 300, false, false],
    [2, null, 0, false, false],
    [3, null, 120, null, false],
    [4, null, 96, false, true],
    [5, null, 40, false, true],
    [6, null, 12, null, false],
    [7, null, r.sections[7].size, false, false],
  ]);
  assert.deepEqual([r.namesKnown, r.debugBytes, r.symbolBytes], [false, null, 136]);
});

test('elf-sections: no section table is an empty table; anything unreadable is unparseable', () => {
  const none = readElfSections(buildElf({ sections: SAMPLE_SECTIONS, noTable: true }).bytes);
  assert.deepEqual([none.status, none.sections, none.debugBytes, none.symbolBytes, none.namesKnown], ['ok', [], 0, 0, false]);

  const expectBad = (r, reason) => {
    assert.deepEqual([r.status, r.format, r.reason, r.line], ['unparseable', 'elf-sections', reason, null]);
    assert.ok(r.message.length > 0);
  };
  expectBad(describeElfSections(null), 'NOT_ELF');
  expectBad(describeElfSections(undefined), 'NOT_ELF');
  expectBad(readElfSections(new TextEncoder().encode('#!/bin/sh\necho not an ELF file\n')), 'NOT_ELF');
  expectBad(readElfSections(new Uint8Array(0)), 'NOT_ELF');
  expectBad(readElfSections(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1])), 'NOT_ELF');
  expectBad(readElfSections('ELF'), 'NOT_BYTES');
  expectBad(readElfSections(null), 'NOT_BYTES');

  const { bytes, shoff, shnum } = buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true, gap: 5000 });
  expectBad(describeElfSections(probe(bytes, shnum * 64 - 1)), 'ELF_TABLE_NOT_CAPTURED');
  expectBad(readElfSections(bytes.subarray(0, shoff + shnum * 64 - 1)), 'ELF_TABLE_NOT_CAPTURED');
  const small = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  new DataView(small.buffer).setUint16(58, 32, true);
  expectBad(readElfSections(small), 'ELF_TABLE_NOT_CAPTURED');
  // 64-bit values beyond 2^53 (elf-probe stores NaN) make no total.
  expectBad(readElfSections(buildElf({ sections: [{ name: '.huge', type: 8, flags: 3, size: 2 ** 60 }] }).bytes), 'BAD_VALUE');
  expectBad(readElfSections(buildElf({ sections: [{ name: '.odd', type: 1, flags: 2 ** 60, size: 4 }] }).bytes), 'BAD_VALUE');
  // The truncated ElfInfo the reader stores when the ELF budget is spent.
  expectBad(describeElfSections({ class: 64, endian: 'LE', type: 2, machine: 62, sections: [], shstrndx: 0,
    namesKnown: false, truncated: true, loadSegmentEnd: null }), 'ELF_TABLE_NOT_CAPTURED');
});

test('elf-sections: the input ElfInfo is not changed', () => {
  const elf = probe(buildElf({ sections: SAMPLE_SECTIONS }).bytes);
  const before = JSON.stringify(elf);
  Object.freeze(elf);
  elf.sections.forEach(Object.freeze);
  describeElfSections(elf);
  assert.equal(JSON.stringify(elf), before);
});

// ---- fixtures against GNU binutils

async function loadReference(name) {
  const text = await readText(`fixtures/readelf/${name}.tsv`);
  assert.ok(text, `fixtures/readelf/${name}.tsv is missing; run tools/readelf-reference.mjs`);
  const files = new Map();
  for (const line of text.split('\n')) {
    if (line === '' || line.startsWith('#')) continue;
    const c = line.split('\t');
    assert.equal(c.length, 14, line);
    const key = `${c[1]}\t${c[0]}`;
    if (!files.has(key)) files.set(key, { path: c[0], layer: Number(c[1]), class: Number(c[2]), endian: c[3], rows: [] });
    files.get(key).rows.push({
      index: Number(c[4]), name: c[5], type: c[6], flags: Number(c[7]), offset: Number(c[8]), size: Number(c[9]),
      link: Number(c[10]), bfdDebugging: c[11], stripDebug: c[12], stripAll: c[13],
    });
  }
  return files;
}

const REFERENCE = { a: [55, 1356], c: [88, 4622], d: [41, 1222], e: [76, 1764] };

for (const [name, [fileCount, sectionCount]] of Object.entries(REFERENCE)) {
  test(`elf-sections fixture ${name}: the dumped ElfInfo and the flags agree with GNU binutils`, async () => {
    const [ref, index] = await Promise.all([loadReference(name), loadIndexDump(name)]);
    const byKey = new Map(index.files.map((f) => [`${f.layer}\t${f.path}`, f]));
    assert.equal(ref.size, fileCount, 'files');
    const tally = { sections: 0, bfd: 0, bfdAbsent: 0, stripDebug: 0, ltoKept: 0, symbols: 0, types: 0 };
    const layouts = new Set();
    for (const [key, file] of ref) {
      const entry = byKey.get(key);
      assert.ok(entry && entry.elf, `${key} is an ELF file of the dump`);
      const { elf } = entry;
      layouts.add(`${file.class}${file.endian}`);
      assert.deepEqual([elf.class, elf.endian, elf.truncated, elf.namesKnown], [file.class, file.endian, false, true], key);
      assert.equal(elf.sections.length, file.rows.length, `${key} section count`);
      const r = describeElfSections(elf);
      assert.equal(r.status, 'ok', key);
      const lto = file.rows.some((row) => row.name.startsWith('.gnu.lto_'));
      file.rows.forEach((row, i) => {
        const s = elf.sections[i];
        const got = r.sections[i];
        const label = `${key} [${i}] ${row.name}`;
        tally.sections++;
        assert.equal(row.index, i, label);
        assert.deepEqual([s.name, s.flags, s.offset, s.size, s.link], [row.name, row.flags, row.offset, row.size, row.link], label);
        assert.ok(row.type in TYPES, `${label}: readelf type ${row.type} is mapped`);
        assert.equal(s.type, TYPES[row.type], `${label} type`);
        tally.types++;
        assert.equal(got.fileBytes, row.type === 'NOBITS' ? 0 : row.size, label);

        // debug ⇔ BFD's DEBUGGING flag; sections objdump does not list are never debug.
        if (row.bfdDebugging === '1' || row.bfdDebugging === '0') {
          assert.equal(got.debug, row.bfdDebugging === '1', `${label}: debug vs objdump -h`);
          tally.bfd++;
        } else if (row.bfdDebugging === 'x') {
          assert.equal(got.debug, false, `${label}: not a BFD section`);
          tally.bfdAbsent++;
        }
        // strip --strip-debug drops exactly the debug sections (relocation and
        // group sections go with what they belong to), except that it keeps the
        // early-debug sections of LTO objects.
        if ((row.stripDebug === '1' || row.stripDebug === '0') && !['REL', 'RELA', 'GROUP'].includes(row.type)) {
          if (lto && row.name.startsWith('.gnu.debuglto_')) {
            assert.deepEqual([got.debug, row.stripDebug], [true, '0'], label);
            tally.ltoKept++;
          } else {
            assert.equal(got.debug, row.stripDebug === '1', `${label}: debug vs strip --strip-debug`);
            tally.stripDebug++;
          }
        }
        // In executables and shared libraries, --strip-all removes beyond
        // --strip-debug exactly the symbols sections (and static relocations).
        if ((elf.type === 2 || elf.type === 3) && ['0', '1'].includes(row.stripAll) && ['0', '1'].includes(row.stripDebug)
          && !['REL', 'RELA'].includes(row.type)) {
          assert.equal(got.symbols, row.stripAll === '1' && row.stripDebug === '0', `${label}: symbols vs strip --strip-all`);
          tally.symbols++;
        }
      });
    }
    assert.equal(tally.sections, sectionCount, 'sections');
    assert.equal(tally.types, sectionCount, 'every type compared');
    assert.ok(tally.bfd + tally.bfdAbsent >= sectionCount - 36, `objdump covered ${tally.bfd + tally.bfdAbsent}`);
    assert.ok(tally.stripDebug > 0 && tally.symbols > 0, JSON.stringify(tally));
    assert.equal(tally.ltoKept, name === 'd' ? 5 : 0, 'LTO early-debug sections');
    if (name === 'c') assert.deepEqual([...layouts].sort(), ['32BE', '32LE', '64BE', '64LE']);
  });
}

test('elf-sections fixture c: hello-api, the unstripped Go binary', async () => {
  const index = await loadIndexDump('c');
  const file = index.files.find((f) => f.path === 'usr/local/bin/hello-api');
  const r = describeElfSections(file.elf);
  assert.deepEqual(r.sections.filter((s) => s.debug).map((s) => [s.name, s.fileBytes]), [
    ['.debug_abbrev', 368], ['.debug_line', 594542], ['.debug_frame', 117087], ['.debug_gdb_scripts', 42],
    ['.debug_info', 1030323], ['.debug_loclists', 582291], ['.debug_rnglists', 236598], ['.debug_addr', 18630],
  ]);
  assert.deepEqual(r.sections.filter((s) => s.symbols).map((s) => [s.name, s.fileBytes]), [['.symtab', 216864], ['.strtab', 322402]]);
  assert.deepEqual([r.debugBytes, r.symbolBytes], [2579881, 539266]);
  // GNU strip measured on this file (fixtures.sh's c/strip.json): --strip-debug saved 2,582,380 bytes and
  // --strip-all 3,121,212. The flagged sections account for all but the rewritten tables and padding.
  assert.ok(2582380 - r.debugBytes < 0.001 * 2582380);
  assert.ok(3121212 - (r.debugBytes + r.symbolBytes) < 0.001 * 3121212);
});

test('elf-sections fixtures: every ELF file of a, c, d and e reads, and the totals fit in the file', async () => {
  const counts = {};
  for (const name of Object.keys(REFERENCE)) {
    const index = await loadIndexDump(name);
    let n = 0;
    let debug = 0;
    let symbols = 0;
    for (const f of index.files) {
      if (!f.elf) continue;
      const r = describeElfSections(f.elf);
      assert.equal(r.status, 'ok', `${name} ${f.path}`);
      assert.ok(r.debugBytes !== null && r.debugBytes + r.symbolBytes <= f.size, `${name} ${f.path}`);
      n++;
      debug += r.debugBytes;
      symbols += r.symbolBytes;
    }
    counts[name] = [n, debug, symbols];
  }
  assert.deepEqual(Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v[0]])), { a: 1195, c: 88, d: 777, e: 76 });
  assert.equal(counts.e[1] + counts.e[2], 0, 'Alpine ships stripped files');
});

test('elf-sections: MIPS and Alpha debug sections are debugging by type, whatever their name', () => {
  const SHT_MIPS_DEBUG = 0x70000005;
  const SHT_ALPHA_DEBUG = 0x70000001;
  const sections = [{ name: '.mdebug', type: SHT_MIPS_DEBUG, flags: 0, size: 64 }, { name: '.odd', type: SHT_ALPHA_DEBUG, flags: 0, size: 32 }];
  const debugOf = (machine) => readElfSections(buildElf({ machine, sections }).bytes).sections.slice(1, 3).map((s) => s.debug);
  assert.deepEqual(debugOf(8), [true, false], 'MIPS');
  assert.deepEqual(debugOf(0x9026), [false, true], 'Alpha');
  assert.deepEqual(debugOf(62), [false, false], 'x86-64: the same numbers mean nothing');
  assert.equal(readElfSections(buildElf({ machine: 8, sections }).bytes).debugBytes, 64);
});
