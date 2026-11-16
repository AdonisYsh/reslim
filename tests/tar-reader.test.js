import { test, assert } from './runner.js';
import { readTar } from '../engine/tar-reader.js';
import { TarBuilder, headerBlock, paxBody, padded, concatBytes, putOctal } from './helpers/tar-builder.js';
import { streamOf, collect } from './helpers/source.js';
import { isNode } from './env.js';

const text = (b) => new TextDecoder().decode(b);
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

async function readAll(bytes, { chunkSize = 64 * 1024, bodies = true } = {}) {
  const tar = readTar(streamOf(bytes, chunkSize));
  const entries = [];
  for await (const e of tar) {
    entries.push({ header: e.header, offset: e.offset, body: bodies ? await collect(e.body) : null });
  }
  return { entries, warnings: tar.warnings, bytesRead: tar.bytesRead };
}

/**
 * Stream of parts; { zeros: n } parts are produced lazily, in fresh chunks, or
 * by re-enqueueing one shared zero chunk when `reuse` is set.
 */
function lazyStream(parts, chunk = 16 * MiB, reuse = false) {
  const shared = reuse ? new Uint8Array(chunk) : null;
  let i = 0;
  let left = -1;
  return new ReadableStream({
    pull(controller) {
      for (;;) {
        if (i >= parts.length) {
          controller.close();
          return;
        }
        const p = parts[i];
        if (p instanceof Uint8Array) {
          i++;
          controller.enqueue(p);
          return;
        }
        if (left < 0) left = p.zeros;
        if (left === 0) {
          left = -1;
          i++;
          continue;
        }
        const n = Math.min(chunk, left);
        left -= n;
        controller.enqueue(shared ? shared.subarray(0, n) : new Uint8Array(n));
        return;
      }
    },
  }, { highWaterMark: 0 });
}

test('tar-reader: ustar entry types, fields, bodies and offsets', async () => {
  const tb = new TarBuilder({ format: 'ustar' })
    .dir('etc/', { mtime: 1700000001 })
    .file('etc/hosts', '127.0.0.1 localhost\n', { mode: 0o100644, uid: 1000, gid: 1001 })
    .symlink('etc/localtime', '/usr/share/zoneinfo/UTC')
    .hardlink('etc/hosts.bak', 'etc/hosts')
    .entry({ name: 'dev/null', type: '3', mode: 0o666 })
    .entry({ name: 'dev/sda', type: '4', mode: 0o660 })
    .entry({ name: 'run/fifo', type: '6' })
    .entry({ name: 'bin/tool', type: '7', data: 'contiguous', mode: 0o4755 });
  const { entries, warnings, bytesRead } = await readAll(tb.bytes());
  assert.deepEqual(entries.map((e) => [e.header.name, e.header.typeflag, e.header.size]), [
    ['etc/', '5', 0],
    ['etc/hosts', '0', 20],
    ['etc/localtime', '2', 0],
    ['etc/hosts.bak', '1', 0],
    ['dev/null', '3', 0],
    ['dev/sda', '4', 0],
    ['run/fifo', '6', 0],
    ['bin/tool', '7', 10],
  ]);
  assert.equal(text(entries[1].body), '127.0.0.1 localhost\n');
  assert.equal(entries[1].header.mode, 0o100644, 'full 16-bit mode');
  assert.equal(entries[1].header.uid, 1000);
  assert.equal(entries[1].header.gid, 1001);
  assert.equal(entries[0].header.mtime, 1700000001);
  assert.equal(entries[2].header.linkname, '/usr/share/zoneinfo/UTC');
  assert.equal(entries[3].header.linkname, 'etc/hosts');
  assert.equal(entries[7].header.mode, 0o4755);
  assert.equal(text(entries[7].body), 'contiguous');
  assert.deepEqual(entries.map((e) => e.offset), [0, 512, 1536, 2048, 2560, 3072, 3584, 4096]);
  assert.deepEqual(entries[0].header.pax, {});
  assert.deepEqual(warnings, []);
  assert.equal(bytesRead, 4096 + 1024 + 1024);
});

test('tar-reader: ustar prefix field joins long names', async () => {
  const dir = `${'d'.repeat(60)}/${'e'.repeat(60)}`;
  const name = `${dir}/${'f'.repeat(90)}`;
  const { entries } = await readAll(new TarBuilder({ format: 'ustar' }).file(name, 'x').bytes());
  assert.equal(entries[0].header.name, name);
});

test('tar-reader: PAX path, linkpath, mtime, uid/gid, other records, global headers', async () => {
  const long = `${'p/'.repeat(20)}${'q'.repeat(120)}`;
  const target = `${'t/'.repeat(80)}target`;
  const tb = new TarBuilder({ format: 'pax' });
  tb.paxHeader('g', { comment: 'global note', 'SCHILY.xattr.user.a': 'g' });
  tb.file(long, 'hello', { mtime: 1700000000.25, pax: { uid: '4294967296', gid: '70000', uname: 'someone' } });
  tb.symlink('link', target);
  tb.paxHeader('g', { comment: '' });
  tb.file('plain', 'z', { pax: { 'SCHILY.xattr.user.a': '' } });
  const { entries, warnings } = await readAll(tb.bytes());
  assert.equal(entries.length, 3);
  const [a, b, c] = entries;
  assert.equal(a.header.name, long);
  assert.equal(text(a.body), 'hello');
  assert.equal(a.header.mtime, 1700000000.25);
  assert.equal(a.header.uid, 4294967296);
  assert.equal(a.header.gid, 70000);
  assert.deepEqual(a.header.pax, { comment: 'global note', 'SCHILY.xattr.user.a': 'g', uname: 'someone' });
  assert.equal(b.header.linkname, target);
  assert.deepEqual(b.header.pax, { comment: 'global note', 'SCHILY.xattr.user.a': 'g' });
  assert.deepEqual(c.header.pax, {}, 'empty values unset global records');
  assert.equal(a.offset, 1024 + 1024, 'offset is the entry header after the PAX blocks');
  assert.deepEqual(warnings, []);
});

test('tar-reader: PAX size above 8 GiB streams and skips without buffering', async () => {
  const size = 8 * GiB + 3;
  const pax = paxBody({ size: String(size), path: 'huge.bin' });
  const stream = lazyStream([
    headerBlock({ name: 'PaxHeaders/huge', typeflag: 'x', size: pax.length }),
    padded(pax),
    headerBlock({ name: 'huge.bin', size: 0 }),
    { zeros: size + ((512 - (size % 512)) % 512) },
    new TarBuilder().file('after', 'ok').bytes(),
  ], 16 * MiB, true);
  const tar = readTar(stream);
  const seen = [];
  for await (const e of tar) {
    seen.push([e.header.name, e.header.size]);
    if (e.header.name === 'huge.bin') {
      const reader = e.body.getReader();
      const first = await reader.read();
      assert.ok(first.value.length > 0 && first.value.length <= MiB);
      await reader.cancel();
    } else {
      assert.equal(text(await collect(e.body)), 'ok');
    }
  }
  assert.deepEqual(seen, [['huge.bin', size], ['after', 2]]);
});

test('tar-reader: GNU base-256 size above 8 GiB', async () => {
  const size = 9 * GiB;
  const stream = lazyStream([
    headerBlock({ name: 'big', size, base256Size: true, magic: 'gnu' }),
    { zeros: size },
    new TarBuilder({ format: 'gnu' }).file('next', 'n').bytes(),
  ], 16 * MiB, true);
  const seen = [];
  for await (const e of readTar(stream)) seen.push([e.header.name, e.header.size]);
  assert.deepEqual(seen, [['big', size], ['next', 1]]);
});

test('tar-reader: GNU long name and long link', async () => {
  const name = `${'n'.repeat(150)}/file`;
  const link = `${'l'.repeat(130)}/target`;
  const tb = new TarBuilder({ format: 'gnu' }).file(name, 'data').symlink('short', link).hardlink(`${name}.2`, name);
  const { entries } = await readAll(tb.bytes());
  assert.deepEqual(entries.map((e) => [e.header.name, e.header.typeflag, e.header.linkname]), [
    [name, '0', ''],
    ['short', '2', link],
    [`${name}.2`, '1', name],
  ]);
  assert.equal(text(entries[0].body), 'data');
});

test('tar-reader: end of archive, trailing data and missing end marker', async () => {
  const tb = () => new TarBuilder().file('a', 'A');
  const clean = await readAll(tb().bytes({ trailing: new Uint8Array(10240 - 2048) }));
  assert.deepEqual(clean.warnings, []);
  assert.equal(clean.bytesRead, 10240);

  const junk = await readAll(tb().bytes({ trailing: new TextEncoder().encode('garbage') }));
  assert.deepEqual(junk.entries.map((e) => e.header.name), ['a']);
  assert.deepEqual(junk.warnings.map((w) => w.code), ['TAR_TRAILING_DATA']);
  assert.equal(junk.warnings[0].module, 'tar-reader');

  const none = await readAll(tb().bytes({ endBlocks: 0 }));
  assert.deepEqual(none.entries.map((e) => e.header.name), ['a']);
  assert.deepEqual(none.warnings.map((w) => w.code), ['TAR_NO_END_MARKER']);

  const lone = await readAll(tb().bytes({ endBlocks: 1 }));
  assert.deepEqual(lone.warnings.map((w) => w.code), ['TAR_NO_END_MARKER']);

  const empty = await readAll(new Uint8Array(1024));
  assert.deepEqual(empty.entries, []);
  assert.deepEqual(empty.warnings, []);
});

test('tar-reader: truncated streams throw TRUNCATED_TAR with the offset', async () => {
  const full = new TarBuilder().file('a', 'x'.repeat(1000)).file('b', 'y').bytes();
  const midBody = full.subarray(0, 512 + 300);
  let err = await assert.rejects(readAll(midBody), { code: 'TRUNCATED_TAR' });
  assert.equal(err.details.offset, 812);
  assert.equal(err.details.entryOffset, 0);

  const midHeader = full.subarray(0, 1536 + 100);
  err = await assert.rejects(readAll(midHeader), { code: 'TRUNCATED_TAR' });
  assert.equal(err.details.offset, 1636);

  const pax = new TarBuilder().file('p'.repeat(200), 'z').bytes();
  err = await assert.rejects(readAll(pax.subarray(0, 600)), { code: 'TRUNCATED_TAR' });
  assert.equal(err.details.offset, 600);

  // Consumer reading the body sees the error too.
  const tar = readTar(streamOf(midBody));
  const it = tar[Symbol.asyncIterator]();
  const { value } = await it.next();
  await assert.rejects(collect(value.body), { code: 'TRUNCATED_TAR' });
});

test('tar-reader: an invalid header throws NOT_A_TAR', async () => {
  const garbage = new Uint8Array(2048).fill(0x41);
  let err = await assert.rejects(readAll(garbage), { code: 'NOT_A_TAR', message: /first block/ });
  assert.equal(err.details.offset, 0);

  const good = new TarBuilder().file('a', 'A').bytes({ endBlocks: 0 });
  const bad = headerBlock({ name: 'b', size: 1, badChecksum: true });
  err = await assert.rejects(readAll(concatBytes([good, bad, new Uint8Array(1536)])), { code: 'NOT_A_TAR' });
  assert.equal(err.details.offset, 1024);
});

test('tar-reader: chunk boundaries do not change the result', async () => {
  const tb = new TarBuilder({ format: 'pax' })
    .file(`dir/${'x'.repeat(150)}`, 'x'.repeat(700))
    .symlink('s', `${'t'.repeat(120)}`)
    .file('b', 'y'.repeat(513));
  const bytes = tb.bytes();
  const ref = await readAll(bytes);
  for (const chunkSize of [1, 7, 511, 513]) {
    const got = await readAll(bytes, { chunkSize });
    assert.deepEqual(got.entries, ref.entries, `chunkSize ${chunkSize}`);
    assert.equal(got.bytesRead, ref.bytesRead);
  }
});

test('tar-reader: unread and cancelled bodies are skipped', async () => {
  const bytes = new TarBuilder().file('a', 'A'.repeat(2000)).file('b', 'B'.repeat(10)).file('c', 'C').bytes();
  const names = [];
  let last = '';
  for await (const e of readTar(streamOf(bytes, 100))) {
    names.push(e.header.name);
    if (e.header.name === 'a') {
      const r = e.body.getReader();
      await r.read();
      await r.cancel();
    }
    if (e.header.name === 'c') last = text(await collect(e.body));
  }
  assert.deepEqual(names, ['a', 'b', 'c']);
  assert.equal(last, 'C');
});

test('tar-reader: leaving the loop early cancels the source stream', async () => {
  let cancelled = false;
  const bytes = new TarBuilder().file('a', 'A').file('b', 'B').bytes();
  const inner = streamOf(bytes, 512).getReader();
  const stream = new ReadableStream({
    async pull(c) {
      const { done, value } = await inner.read();
      if (done) c.close(); else c.enqueue(value);
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  for await (const e of readTar(stream)) {
    assert.equal(e.header.name, 'a');
    break;
  }
  assert.ok(cancelled);
});

test('tar-reader: header-only types ignore their size field', async () => {
  const bytes = concatBytes([
    headerBlock({ name: 'link', typeflag: '1', linkname: 'a', size: 700 }),
    headerBlock({ name: 'dir/', typeflag: '5', size: 5000 }),
    new TarBuilder().file('after', 'ok').bytes(),
  ]);
  const { entries } = await readAll(bytes);
  assert.deepEqual(entries.map((e) => [e.header.name, e.header.size]), [['link', 0], ['dir/', 0], ['after', 2]]);
  assert.equal(text(entries[2].body), 'ok');
});

test('tar-reader: unknown typeflags, V labels and D dumpdirs', async () => {
  const tb = new TarBuilder()
    .entry({ name: 'label', type: 'V' })
    .entry({ name: 'vendor', type: 'Z', data: 'vvv' })
    .entry({ name: 'dump/', type: 'D', data: 'Yfile\0\0' })
    .file('end', 'e');
  const { entries } = await readAll(tb.bytes());
  assert.deepEqual(entries.map((e) => [e.header.name, e.header.typeflag, text(e.body)]), [
    ['vendor', '0', 'vvv'],
    ['dump/', '5', 'Yfile\0\0'],
    ['end', '0', 'e'],
  ]);
});

test('tar-reader: negative base-256 mtime', async () => {
  const h = headerBlock({ name: 'old', mutate: (b) => b.fill(0xff, 136, 148) });
  const { entries } = await readAll(concatBytes([h, new Uint8Array(1024)]));
  assert.equal(entries[0].header.mtime, -1);
});

function oldGnuSparse(name, realSize, map, data) {
  const blocks = [];
  blocks.push(headerBlock({
    name,
    typeflag: 'S',
    size: data.length,
    magic: 'gnu',
    mutate(b) {
      map.slice(0, 4).forEach(([off, len], i) => {
        putOctal(b, 386 + i * 24, 12, off);
        putOctal(b, 398 + i * 24, 12, len);
      });
      b[482] = map.length > 4 ? 1 : 0;
      putOctal(b, 483, 12, realSize);
    },
  }));
  for (let i = 4; i < map.length; i += 21) {
    const ext = new Uint8Array(512);
    map.slice(i, i + 21).forEach(([off, len], j) => {
      putOctal(ext, j * 24, 12, off);
      putOctal(ext, j * 24 + 12, 12, len);
    });
    ext[504] = i + 21 < map.length ? 1 : 0;
    blocks.push(ext);
  }
  blocks.push(padded(data));
  return concatBytes(blocks);
}

function expectedSparse(realSize, map, data) {
  const out = new Uint8Array(realSize);
  let pos = 0;
  for (const [off, len] of map) {
    out.set(data.subarray(pos, pos + len), off);
    pos += len;
  }
  return out;
}

test('tar-reader: old GNU sparse files (with extended headers) read as their logical content', async () => {
  const map = [];
  for (let i = 0; i < 30; i++) map.push([i * 1000 + 100, 10]);
  const data = new Uint8Array(300).map((_, i) => (i % 250) + 1);
  const realSize = 40000;
  const bytes = concatBytes([oldGnuSparse('sparse.img', realSize, map, data), new TarBuilder().file('z', 'Z').bytes()]);
  const { entries } = await readAll(bytes, { chunkSize: 333 });
  assert.equal(entries[0].header.typeflag, 'S');
  assert.equal(entries[0].header.size, realSize);
  assert.deepEqual(entries[0].body, expectedSparse(realSize, map, data));
  assert.equal(text(entries[1].body), 'Z');
});

test('tar-reader: PAX sparse 1.0 and 0.1 read as their logical content', async () => {
  const map = [[0, 5], [5000, 3], [9000, 2]];
  const data = new TextEncoder().encode('AAAAABBBCC');
  const realSize = 12000;
  const mapText = `${map.length}\n${map.map(([o, l]) => `${o}\n${l}\n`).join('')}`;
  const mapBlock = padded(new TextEncoder().encode(mapText));
  const v10 = paxBody({
    'GNU.sparse.major': '1', 'GNU.sparse.minor': '0', 'GNU.sparse.name': 'real/name.img', 'GNU.sparse.realsize': String(realSize),
  });
  const v01 = paxBody({
    'GNU.sparse.size': String(realSize), 'GNU.sparse.numblocks': '3', 'GNU.sparse.map': map.flat().join(','), 'GNU.sparse.name': 'other.img',
  });
  const bytes = concatBytes([
    headerBlock({ name: 'PaxHeaders/x', typeflag: 'x', size: v10.length }), padded(v10),
    headerBlock({ name: 'GNUSparseFile.0/name.img', size: mapBlock.length + data.length }), mapBlock, padded(data),
    headerBlock({ name: 'PaxHeaders/y', typeflag: 'x', size: v01.length }), padded(v01),
    headerBlock({ name: 'GNUSparseFile.0/other.img', size: data.length }), padded(data),
    new Uint8Array(1024),
  ]);
  const { entries } = await readAll(bytes, { chunkSize: 100 });
  const want = expectedSparse(realSize, map, data);
  assert.deepEqual(entries.map((e) => [e.header.name, e.header.typeflag, e.header.size]), [
    ['real/name.img', 'S', realSize],
    ['other.img', 'S', realSize],
  ]);
  assert.deepEqual(entries[0].body, want);
  assert.deepEqual(entries[1].body, want);
  assert.deepEqual(entries[0].header.pax, {});
});

test('tar-reader: a 1 GiB entry streams with heap growth under 10 MB', async (t) => {
  if (!isNode) t.skip('needs process.memoryUsage (Node only)');
  const gc = globalThis.gc ?? globalThis.__testGc;
  if (!gc) t.skip('needs a gc hook (tests/node.js provides one)');
  const size = GiB;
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
  const baseline = await used();
  let peak = 0;
  const stream = lazyStream([
    headerBlock({ name: 'one-gib.bin', size }),
    { zeros: size },
    new Uint8Array(1024),
  ], MiB);
  let got = 0;
  let next = 64 * MiB;
  for await (const e of readTar(stream)) {
    const reader = e.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (got >= next) {
        next += 128 * MiB;
        peak = Math.max(peak, (await used()) - baseline);
      }
    }
  }
  assert.equal(got, size);
  assert.ok(peak < 10 * MiB, `heap grew by ${(peak / MiB).toFixed(1)} MiB`);
});

test('tar-reader: a negative PAX size is ignored and the header size stands', async () => {
  const tb = new TarBuilder({ format: 'pax' });
  tb.entry({ name: 'a.txt', data: 'hello', pax: { size: '-512' } });
  tb.entry({ name: 'b.txt', data: 'x' });
  const seen = [];
  for await (const e of readTar(streamOf(tb.bytes()))) {
    seen.push([e.header.name, e.header.size]);
    await collect(e.body);
  }
  assert.deepEqual(seen, [['a.txt', 5], ['b.txt', 1]]);
});

test('tar-reader: a name that is not UTF-8 keeps every byte, and never equals a UTF-8 name', async () => {
  const latin = new Uint8Array(512);
  latin.set([0x63, 0x61, 0x66, 0xe9]);            // "caf" + 0xE9 (Latin-1 é)
  const bytes = concatBytes([
    headerBlock({ name: 'x', size: 0 }).map((b, i) => (i < 100 ? latin[i] : b)),
    new TarBuilder().file('caf' + String.fromCharCode(0xe9), '').bytes(),
  ]);
  // The first header's checksum covered the name 'x'; write the right one.
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : bytes[i];
  putOctal(bytes, 148, 7, sum);
  bytes[155] = 0x20;
  const { entries } = await readAll(bytes);
  assert.equal(entries[0].header.name, 'caf' + String.fromCharCode(0xdce9));
  assert.equal(entries[1].header.name, 'caf' + String.fromCharCode(0xe9));
  assert.notEqual(entries[0].header.name, entries[1].header.name);
});
