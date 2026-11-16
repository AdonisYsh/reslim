import { test, assert } from './runner.js';
import { createElfProbe } from '../engine/elf-probe.js';
import { buildElf, SAMPLE_SECTIONS } from './helpers/elf-builder.js';
import { FIXTURE_NAMES, isNode, loadIndexDump, readText } from './env.js';

function probe(bytes, limit = 1024 * 1024, chunk = 4096) {
  const p = createElfProbe({ elfTableLimit: limit });
  for (let i = 0; i < bytes.length; i += chunk) p.push(bytes.subarray(i, i + chunk));
  return p.finish();
}

const EXPECTED_NAMES = ['', '.text', '.bss', '.debug_info', '.symtab', '.strtab', '.comment', '.shstrtab'];

test('elf-probe: 32/64-bit, LE/BE headers with names resolved', () => {
  for (const cls of [32, 64]) {
    for (const endian of ['LE', 'BE']) {
      const { bytes, offsets } = buildElf({ cls, endian, type: 3, machine: cls === 64 ? 183 : 40, sections: SAMPLE_SECTIONS });
      const info = probe(bytes);
      const label = `${cls}-bit ${endian}`;
      assert.equal(info.class, cls, label);
      assert.equal(info.endian, endian, label);
      assert.equal(info.type, 3, label);
      assert.equal(info.machine, cls === 64 ? 183 : 40, label);
      assert.equal(info.truncated, false, label);
      assert.equal(info.namesKnown, true, label);
      assert.equal(info.shstrndx, 7, label);
      assert.deepEqual(info.sections.map((s) => s.name), EXPECTED_NAMES, label);
      assert.deepEqual(info.sections[4], { name: '.symtab', type: 2, flags: 0, offset: offsets[4], size: 96, link: 5 }, label);
      assert.deepEqual(info.sections[1], { name: '.text', type: 1, flags: 6, offset: offsets[1], size: 300, link: 0 }, label);
      assert.deepEqual(info.sections.map((s) => s.offset), offsets, label);
      assert.equal(info.loadSegmentEnd, null, `${label}: no program headers`);
    }
  }
});

test('elf-probe: SHT_NOBITS keeps its sh_size and type 8, and occupies no file bytes', () => {
  const { bytes, offsets } = buildElf({ sections: SAMPLE_SECTIONS });
  const info = probe(bytes);
  const bss = info.sections[2];
  assert.deepEqual(bss, { name: '.bss', type: 8, flags: 3, offset: offsets[2], size: 50000, link: 0 });
  assert.ok(bytes.length < 50000, 'the file is smaller than the NOBITS section');
  const onDisk = info.sections.filter((s) => s.type !== 8 && s.type !== 0).reduce((n, s) => n + s.size, 0);
  assert.ok(onDisk < bytes.length);
});

test('elf-probe: .shstrtab before the table and outside the ring buffer → names null, sections kept', () => {
  const { bytes, shnum } = buildElf({ sections: SAMPLE_SECTIONS, gap: 5000 });
  const info = probe(bytes, shnum * 64 + 10, 1000);
  assert.equal(info.truncated, false);
  assert.equal(info.namesKnown, false);
  assert.equal(info.sections.length, shnum);
  assert.ok(info.sections.every((s) => s.name === null));
  assert.deepEqual(info.sections.map((s) => s.type), [0, 1, 8, 1, 2, 3, 1, 3]);
});

test('elf-probe: the table is captured wherever it lies (GNU ld and Go layouts)', () => {
  // Go internal linker: table right after the header, .shstrtab after it, then
  // far more bytes than the limit.
  for (const cls of [32, 64]) {
    for (const endian of ['LE', 'BE']) {
      const goLike = buildElf({ cls, endian, sections: SAMPLE_SECTIONS, tableFirst: true, gap: 100000 });
      assert.equal(goLike.shoff, cls === 64 ? 64 : 52);
      const info = probe(goLike.bytes, 1024, 4096);
      const label = `Go layout, ${cls}-bit ${endian}`;
      assert.equal(info.truncated, false, label);
      assert.equal(info.namesKnown, true, label);
      assert.deepEqual(info.sections.map((s) => s.name), EXPECTED_NAMES, label);
    }
  }
  // GNU ld: table at the end, .shstrtab just before it, bytes after the table.
  const trailing = buildElf({ sections: SAMPLE_SECTIONS, trailer: 100000 });
  const info = probe(trailing.bytes, 2048);
  assert.equal(info.truncated, false);
  assert.equal(info.namesKnown, true);
  assert.deepEqual(info.sections.map((s) => s.name), EXPECTED_NAMES);
});

test('elf-probe: truncated only when the table cannot be captured', () => {
  const { bytes, shoff, shnum } = buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true, gap: 5000 });
  const tableBytes = shnum * 64;
  // Larger than the limit.
  let info = probe(bytes, tableBytes - 1);
  assert.deepEqual([info.truncated, info.sections, info.namesKnown, info.class], [true, [], false, 64]);
  // Exactly the limit is enough.
  info = probe(bytes, tableBytes);
  assert.equal(info.truncated, false);
  // The file ends inside the table.
  info = probe(bytes.subarray(0, shoff + tableBytes - 1));
  assert.deepEqual([info.truncated, info.sections], [true, []]);
  // The table starts inside the header.
  const inside = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  new DataView(inside.buffer).setBigUint64(40, 16n, true);
  assert.equal(probe(inside).truncated, true);
  // Entry size too small.
  const small = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  new DataView(small.buffer).setUint16(58, 32, true);
  assert.equal(probe(small).truncated, true);
  // The table lies beyond the end of the file.
  const beyond = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  new DataView(beyond.buffer).setBigUint64(40, BigInt(beyond.length + 100), true);
  assert.equal(probe(beyond).truncated, true);
});

test('elf-probe: .shstrtab after the table is captured up to the limit', () => {
  const big = buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true, shstrPad: 3000, gap: 100 });
  const tableBytes = big.shnum * 64;
  let info = probe(big.bytes, tableBytes, 500);
  assert.deepEqual([info.truncated, info.namesKnown], [false, false], 'names larger than the limit');
  assert.ok(info.sections.every((s) => s.name === null));
  assert.equal(info.sections.length, big.shnum);
  info = probe(big.bytes, 4096, 500);
  assert.deepEqual(info.sections.map((s) => s.name), EXPECTED_NAMES);
  // Cut off inside .shstrtab: the table is complete, the names are not.
  const cut = buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true });
  info = probe(cut.bytes.subarray(0, cut.bytes.length - 3));
  assert.deepEqual([info.truncated, info.namesKnown, info.sections.length], [false, false, cut.shnum]);
});

test('elf-probe: loadSegmentEnd is the largest PT_LOAD end from the program headers', () => {
  const PT_LOAD = 1;
  const PT_NOTE = 4;
  for (const cls of [32, 64]) {
    for (const endian of ['LE', 'BE']) {
      for (const tableFirst of [false, true]) {
        const label = `${cls}-bit ${endian}${tableFirst ? ' table first' : ''}`;
        const shape = { cls, endian, sections: SAMPLE_SECTIONS, tableFirst, gap: 3000 };
        const dummy = [{ type: 0, offset: 0, filesz: 0 }, { type: 0, offset: 0, filesz: 0 }, { type: 0, offset: 0, filesz: 0 }];
        const { offsets } = buildElf({ ...shape, segments: dummy });
        const textEnd = offsets[1] + 300;
        const segments = [
          { type: PT_LOAD, offset: 0, filesz: textEnd },
          { type: PT_NOTE, offset: 0, filesz: 999999 },
          { type: PT_LOAD, offset: 100, filesz: 50 },
        ];
        const built = buildElf({ ...shape, segments });
        assert.equal(built.phoff, cls === 64 ? 64 : 52);
        assert.deepEqual(built.offsets, offsets);
        const ref = probe(built.bytes);
        assert.equal(ref.loadSegmentEnd, textEnd, label);
        assert.equal(ref.namesKnown, true, label);
        for (const chunk of [1, 5, 52, 53, 64, 65, 120, 4096]) {
          assert.deepEqual(probe(built.bytes, 1024 * 1024, chunk), ref, `${label}, chunk ${chunk}`);
        }
      }
    }
  }
  const segments = [{ type: PT_LOAD, offset: 0, filesz: 500 }, { type: PT_LOAD, offset: 0, filesz: 400 }];
  const built = buildElf({ sections: SAMPLE_SECTIONS, segments });
  // No PT_LOAD entry.
  assert.equal(probe(buildElf({ sections: SAMPLE_SECTIONS, segments: [{ type: PT_NOTE, offset: 0, filesz: 9 }] }).bytes).loadSegmentEnd, null);
  // Program header table larger than the limit (the section table still fits).
  const small = probe(built.bytes, 2 * 56 - 1);
  assert.equal(small.loadSegmentEnd, null);
  // Cut off inside the program headers.
  assert.equal(probe(built.bytes.subarray(0, 64 + 56 + 10)).loadSegmentEnd, null);
  // Entry size too small, and extended numbering.
  const tiny = built.bytes.slice();
  new DataView(tiny.buffer).setUint16(54, 40, true);
  assert.equal(probe(tiny).loadSegmentEnd, null);
  const xnum = built.bytes.slice();
  new DataView(xnum.buffer).setUint16(56, 0xffff, true);
  assert.equal(probe(xnum).loadSegmentEnd, null);
  // Starting inside the ELF header.
  const inside = built.bytes.slice();
  new DataView(inside.buffer).setBigUint64(32, 8n, true);
  assert.equal(probe(inside).loadSegmentEnd, null);
  // Known even when the section table is missing or truncated.
  const noTable = probe(buildElf({ sections: SAMPLE_SECTIONS, segments, noTable: true }).bytes);
  assert.deepEqual([noTable.sections, noTable.loadSegmentEnd], [[], 500]);
  const truncated = probe(built.bytes, 2 * 56);
  assert.deepEqual([truncated.truncated, truncated.loadSegmentEnd], [true, 500]);
});

test('elf-probe: extended numbering, no section table, and non-ELF input', () => {
  const ext = probe(buildElf({ sections: SAMPLE_SECTIONS, extended: true }).bytes);
  assert.equal(ext.shstrndx, 7);
  assert.deepEqual(ext.sections.map((s) => s.name), EXPECTED_NAMES);
  for (const chunk of [1, 7, 64, 100000]) {
    const first = probe(buildElf({ sections: SAMPLE_SECTIONS, extended: true, tableFirst: true, gap: 3000 }).bytes,
      8 * 64, chunk);
    assert.deepEqual([first.shstrndx, first.truncated], [7, false], `chunk ${chunk}`);
    assert.deepEqual(first.sections.map((s) => s.name), EXPECTED_NAMES, `chunk ${chunk}`);
  }
  // Extended count larger than the limit.
  const over = probe(buildElf({ sections: SAMPLE_SECTIONS, extended: true, tableFirst: true }).bytes, 8 * 64 - 1);
  assert.equal(over.truncated, true);

  const none = probe(buildElf({ sections: SAMPLE_SECTIONS, noTable: true }).bytes);
  assert.deepEqual([none.truncated, none.namesKnown, none.sections], [false, false, []]);

  assert.equal(probe(new TextEncoder().encode('#!/bin/sh\necho hi\n'.repeat(10))), null);
  assert.equal(probe(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1])), null, 'shorter than a header');
  const badClass = buildElf({ sections: SAMPLE_SECTIONS }).bytes;
  badClass[4] = 9;
  assert.equal(probe(badClass), null);
  assert.equal(probe(new Uint8Array(0)), null);
});

test('elf-probe: results do not depend on chunking, including ring-buffer wrap-around', () => {
  const layouts = [
    [buildElf({ sections: SAMPLE_SECTIONS, gap: 20000 }), false],
    [buildElf({ sections: SAMPLE_SECTIONS, trailer: 20000 }), true],
    [buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true, gap: 20000 }), true],
    [buildElf({ cls: 32, endian: 'BE', sections: SAMPLE_SECTIONS, tableFirst: true, gap: 20000 }), true],
  ];
  for (const [{ bytes, shnum }, namesKnown] of layouts) {
    const limit = shnum * 64 + 200;
    const ref = probe(bytes, limit, bytes.length);
    for (const chunk of [1, 3, 51, 52, 53, 63, 64, 65, 97, 1000, limit, limit + 1]) {
      assert.deepEqual(probe(bytes, limit, chunk), ref, `chunk ${chunk}`);
    }
    assert.equal(ref.truncated, false);
    assert.equal(ref.namesKnown, namesKnown);
  }
});

test('elf-probe: finish twice throws; a zero limit keeps only the header', () => {
  const p = createElfProbe({ elfTableLimit: 0 });
  p.push(buildElf({ sections: SAMPLE_SECTIONS }).bytes);
  const info = p.finish();
  assert.equal(info.truncated, true);
  assert.throws(() => p.finish());
});

test('elf-probe: retention stays bounded on a 512 MiB binary, table first or last', async (t) => {
  if (!isNode) t.skip('needs process.memoryUsage (Node only)');
  const gc = globalThis.gc ?? globalThis.__testGc;
  if (!gc) t.skip('needs a gc hook (tests/node.js provides one)');
  const MiB = 1024 * 1024;
  const gap = 512 * MiB;
  const zeros = new Uint8Array(MiB);
  // Backing stores are freed asynchronously after gc(), so settle and take the minimum of 3.
  const used = async () => {
    let low = Infinity;
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise((r) => setTimeout(r, 20));
      gc();
      const m = process.memoryUsage();
      low = Math.min(low, m.heapUsed + m.arrayBuffers);
    }
    return low;
  };

  // Go layout: header, table, .shstrtab, then the gap.
  const goLike = buildElf({ sections: SAMPLE_SECTIONS, tableFirst: true }).bytes;
  // GNU layout: header, gap, sections, table; offsets shifted by the gap.
  const gnu = buildElf({ sections: SAMPLE_SECTIONS });
  const view = new DataView(gnu.bytes.buffer);
  view.setBigUint64(40, BigInt(gnu.shoff + gap), true);
  for (let i = 1; i < gnu.shnum; i++) {
    const at = gnu.shoff + i * 64 + 24;
    view.setBigUint64(at, view.getBigUint64(at, true) + BigInt(gap), true);
  }

  for (const [label, parts] of [
    ['table first', [goLike, gap]],
    ['table last', [gnu.bytes.subarray(0, 64), gap, gnu.bytes.subarray(64)]],
  ]) {
    const baseline = await used();
    let peak = 0;
    const p = createElfProbe({ elfTableLimit: MiB });
    for (const part of parts) {
      if (typeof part !== 'number') {
        p.push(part);
        continue;
      }
      for (let done = 0; done < part; done += MiB) {
        p.push(zeros);
        if (done % (64 * MiB) === 0) peak = Math.max(peak, (await used()) - baseline);
      }
    }
    const info = p.finish();
    assert.deepEqual([info.truncated, info.namesKnown], [false, true], label);
    assert.deepEqual(info.sections.map((s) => s.name), EXPECTED_NAMES, label);
    assert.ok(peak < 4 * MiB, `${label}: heap grew by ${(peak / MiB).toFixed(1)} MiB`);
  }
});

// Real `strip` saving for fixture c's binary: stripSavedBytes in
// fixtures/build-fixtures.sh's c/strip.json (fixtures/build-fixtures.sh, measured with GNU strip in
// diet-fixture/a). Kept here until c has an expected.json.
const C_BINARY = 'usr/local/bin/hello-api';
const C_STRIP_SAVED = 3121212;

/** The strippable-bytes range of one ELF file. */
function stripRange(elf, fileSize) {
  const sections = elf.sections.map((s, i) => ({ ...s, i }));
  const linked = new Set(sections.filter((s) => s.type === 2).map((s) => s.link));
  const symbols = sections
    .filter((s) => s.i !== elf.shstrndx && s.type !== 8 && (s.type === 2 || (s.type === 3 && linked.has(s.i))))
    .reduce((n, s) => n + s.size, 0);
  const rewrite = (sections[elf.shstrndx]?.size ?? 0) + sections.length * (elf.class === 64 ? 64 : 40);
  const allocated = sections
    .filter((s) => s.type !== 0 && s.type !== 8 && (s.flags & 0x2))
    .reduce((n, s) => n + s.size, 0);
  return { bytes: Math.max(0, symbols - rewrite), bytesMax: fileSize - allocated };
}

test('elf-probe fixture c: the Go binary resolves and its strip range holds the real saving (AC 2)', async () => {
  const index = await loadIndexDump('c');
  const { elf, size } = index.files.find((f) => f.path === C_BINARY && f.type === 'file');
  assert.equal(size, 9718100);
  assert.deepEqual([elf.truncated, elf.namesKnown, elf.class, elf.loadSegmentEnd], [false, true, 64, 6595712]);
  assert.ok(elf.sections.some((s) => s.name === '.symtab') && elf.sections.some((s) => s.name === '.debug_info'));
  // The section table sits at byte 400 (readelf: "Start of section headers: 400").
  assert.equal(elf.sections.find((s) => s.name === '.text').offset, 0x1000);
  assert.deepEqual(stripRange(elf, size), { bytes: 537312, bytesMax: 3131619 });
  const range = stripRange(elf, size);
  assert.ok(range.bytes <= C_STRIP_SAVED && C_STRIP_SAVED <= range.bytesMax);
});

test('elf-probe fixtures: 102 real strip results all lie inside the strip range', async () => {
  let checked = 0;
  for (const name of ['a', 'c', 'd']) {
    const index = await loadIndexDump(name);
    const byPath = new Map();
    for (const f of index.files) if (f.type === 'file') byPath.set(f.path, f); // the visible copy
    const rows = (await readText(`fixtures/strip/${name}.tsv`)).trim().split('\n').map((l) => l.split('\t'));
    for (const [path, before, after] of rows) {
      const f = byPath.get(path);
      assert.ok(f && f.elf && Number(before) === f.size, `${name} ${path}`);
      if (after === 'FAILED') continue; // strip refused the file; nothing to compare
      const real = Number(before) - Number(after);
      const { bytes, bytesMax } = stripRange(f.elf, f.size);
      assert.ok(bytes <= real && real <= bytesMax, `${name} ${path}: real ${real} outside [${bytes}, ${bytesMax}]`);
      checked++;
    }
  }
  assert.equal(checked, 102);
});

test('elf-probe fixtures: no ELF file in any fixture is truncated or nameless', async () => {
  for (const name of FIXTURE_NAMES) {
    const index = await loadIndexDump(name);
    for (const f of index.files) {
      if (!f.elf || f.elf.sections.length === 0 && !f.elf.truncated) continue;
      assert.ok(!f.elf.truncated && f.elf.namesKnown, `${name} ${f.path}`);
    }
  }
});
