// history-json: config history → HistoryEntry[], and `docker history` JSON → degraded ImageIndex.
// Real inputs: fixtures/history/<name>.json (--human=false) and <name>.human.json,
// copied from the fixtures/build-fixtures.sh output, checked against fixtures/index/<name>.json.

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadIndexDump, readText } from './env.js';
import { parseConfigHistory, parseHistoryJson } from '../engine/history-json.js';
import { ErrorCode } from '../engine/errors.js';

const history = (name, human) => readText(`fixtures/history/${name}${human ? '.human' : ''}.json`);

// ---------------------------------------------------------------- config history

test('history: config history keeps every field verbatim, oldest first', () => {
  const entries = parseConfigHistory([
    { created: '2026-08-24T00:00:00Z', created_by: "# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'", comment: 'debuerreotype 0.17' },
    { created: '2026-09-16T12:12:32Z', created_by: 'RUN |2 A=1 B=2 /bin/sh -c echo "$A" # buildkit', comment: 'buildkit.dockerfile.v0' },
    { created: '2026-09-16T12:12:33Z', created_by: 'WORKDIR /app', comment: 'buildkit.dockerfile.v0' },
    { created: '2026-09-16T12:12:34Z', created_by: '/bin/sh -c #(nop)  CMD ["bash"]', empty_layer: true },
    { created_by: '/bin/sh -c #(nop) ADD file:0f3a in / ' },
  ]);
  assert.deepEqual(entries, [
    { index: 0, created: '2026-08-24T00:00:00Z', createdBy: "# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'", emptyLayer: false, comment: 'debuerreotype 0.17', layer: null },
    { index: 1, created: '2026-09-16T12:12:32Z', createdBy: 'RUN |2 A=1 B=2 /bin/sh -c echo "$A" # buildkit', emptyLayer: false, comment: 'buildkit.dockerfile.v0', layer: null },
    { index: 2, created: '2026-09-16T12:12:33Z', createdBy: 'WORKDIR /app', emptyLayer: false, comment: 'buildkit.dockerfile.v0', layer: null },
    { index: 3, created: '2026-09-16T12:12:34Z', createdBy: '/bin/sh -c #(nop)  CMD ["bash"]', emptyLayer: true, comment: null, layer: null },
    { index: 4, created: null, createdBy: '/bin/sh -c #(nop) ADD file:0f3a in / ', emptyLayer: false, comment: null, layer: null },
  ]);
});

test('history: config history tolerates odd shapes', () => {
  assert.deepEqual(parseConfigHistory(undefined), []);
  assert.deepEqual(parseConfigHistory({ created_by: 'x' }), []);
  assert.deepEqual(parseConfigHistory([null, { created_by: 7, empty_layer: 'true', created: 5, comment: 1 }]), [
    { index: 0, created: null, createdBy: '', emptyLayer: false, comment: null, layer: null },
    { index: 1, created: null, createdBy: '', emptyLayer: false, comment: null, layer: null },
  ]);
});

// ---------------------------------------------------------------- fixtures

for (const name of FIXTURE_NAMES) {
  test(`history-json fixture ${name}: --human=false matches the image's config history`, async () => {
    const [text, dump] = [await history(name, false), await loadIndexDump(name)];
    assert.ok(text, `fixtures/history/${name}.json is missing`);
    const index = parseHistoryJson(text);

    assert.equal(index.schemaVersion, 1);
    assert.equal(index.sourceKind, 'history-json');
    assert.deepEqual([index.layout, index.imageId, index.repoTags, index.architecture, index.os],
      [null, null, [], null, null]);
    assert.deepEqual([index.files, index.captured, index.dpkgSummaries], [[], [], []]);
    assert.deepEqual(index.warnings.map((w) => [w.code, w.severity, w.module, w.details]),
      [['HISTORY_SIZES_APPROXIMATE', 'info', 'history-json', { humanReadable: 0 }]]);

    assert.equal(index.history.length, dump.history.length, 'history entries');
    index.history.forEach((h, i) => {
      const want = dump.history[i];
      assert.equal(h.index, i);
      // The CLI prints CreatedBy with tabs turned into spaces (fixture d's base layers).
      assert.equal(h.createdBy, want.createdBy.replace(/\t/g, ' '), `entry ${i} createdBy`);
      assert.equal(h.emptyLayer, want.emptyLayer, `entry ${i} emptyLayer`);
      assert.equal(h.comment, want.comment, `entry ${i} comment`);
      assert.equal(h.layer, want.layer, `entry ${i} layer`);
      assert.match(h.created, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(Z|[+-]\d\d:\d\d)$/, `entry ${i} created`);
    });

    assert.equal(index.layers.length, dump.layers.length, 'layers');
    const sizes = text.trim().split('\n').map((l) => Number(JSON.parse(l).Size)).reverse();
    index.layers.forEach((l, i) => {
      assert.equal(l.index, i);
      assert.equal(l.history, dump.layers[i].history, `layer ${i} history`);
      // --human=false prints integers, but they are disk usage: never 'exact'.
      assert.deepEqual([l.sizePrecision, l.sizeSource], ['approximate', 'history']);
      assert.equal(l.tarBytes, sizes[l.history], `layer ${i} tarBytes`);
      assert.ok(l.tarBytes > 0);
      assert.deepEqual([l.contentBytes, l.fileStart, l.fileEnd, l.diffId, l.blobDigest, l.compression],
        [0, 0, 0, null, null, 'none']);
    });
    assert.deepEqual(JSON.parse(JSON.stringify(index)), index, 'JSON round trip');
  });

  test(`history-json fixture ${name}: history sizes are 0.08 % to 540 % above the real layer tar`, async () => {
    // Measured fact: SIZE is disk usage in 4 KiB blocks. The
    // real length comes from the saved layer (image-reader, layers.tsv).
    const history = parseHistoryJson(await readText(`fixtures/history/${name}.json`));
    const real = await loadIndexDump(name);
    real.layers.forEach((l, i) => {
      assert.deepEqual([l.sizePrecision, l.sizeSource], ['exact', 'layer-tar']);
      const ratio = history.layers[i].tarBytes / l.tarBytes;
      assert.ok(ratio > 1 && ratio <= 6.4, `${name} layer ${i}: history ${history.layers[i].tarBytes} vs tar ${l.tarBytes}`);
    });
  });

  test(`history-json fixture ${name}: human-readable sizes round the --human=false ones within 5 %`, async () => {
    const exact = parseHistoryJson(await history(name, false));
    const human = parseHistoryJson(await history(name, true));
    assert.deepEqual(human.history.map(({ created, ...h }) => h), exact.history.map(({ created, ...h }) => h));
    assert.equal(human.layers.length, exact.layers.length);
    human.layers.forEach((l, i) => {
      assert.deepEqual([l.sizePrecision, l.sizeSource], ['approximate', 'history']);
      const want = exact.layers[i].tarBytes;
      assert.ok(Math.abs(l.tarBytes - want) <= want * 0.05, `layer ${i}: ${l.tarBytes} vs ${want}`);
    });
    assert.deepEqual(human.warnings.map((w) => [w.code, w.details]),
      [['HISTORY_SIZES_APPROXIMATE', { humanReadable: human.history.length }]]);
  });
}

test('history-json: BuildKit, legacy and base-image entries of a and a-legacy', async () => {
  const bk = parseHistoryJson(await history('a', false)).history;
  const legacy = parseHistoryJson(await history('a-legacy', false)).history;
  const base = {
    createdBy: "# debian.sh --arch 'amd64' out/ 'trixie' '@1787529600'",
    emptyLayer: false,
    comment: 'debuerreotype 0.17',
    layer: 0,
  };
  for (const h of [bk[0], legacy[0]]) {
    const { index, created, ...rest } = h;
    assert.deepEqual(rest, base, 'base-image entry');
  }
  const cmd = 'apt-get update  && apt-get install -y build-essential  && apt-get install -y curl  && apt-get install -y git';
  assert.deepEqual(bk.slice(1).map((h) => [h.createdBy, h.comment, h.emptyLayer, h.layer]), [
    [`RUN /bin/sh -c ${cmd} # buildkit`, 'buildkit.dockerfile.v0', false, 1],
    ['CMD ["bash"]', 'buildkit.dockerfile.v0', true, null],
  ]);
  assert.deepEqual(legacy.slice(1).map((h) => [h.createdBy, h.comment, h.emptyLayer, h.layer]), [
    [`/bin/sh -c ${cmd}`, null, false, 1],
    ['/bin/sh -c #(nop)  CMD ["bash"]', null, true, null],
  ]);
});

test('history-json: BuildKit RUN with ARGs in scope (fixture f) is kept verbatim', async () => {
  const index = parseHistoryJson(await history('f', false));
  const runs = index.history.filter((h) => h.createdBy.startsWith('RUN |2 MAVEN_VERSION=3.9.11 MAVEN_SHA512='));
  assert.equal(runs.length, 6);
  assert.ok(runs.every((h) => h.createdBy.endsWith(' # buildkit') && !h.emptyLayer));
});

test('history-json: a JSON array of the same objects gives the same index', async () => {
  const text = await history('b', false);
  const array = `[\n${text.trim().split('\n').join(',\n')}\n]`;
  assert.deepEqual(parseHistoryJson(array), parseHistoryJson(text));
});

test('history-json: Engine API history array (Id, numeric Created and Size)', () => {
  const index = parseHistoryJson(JSON.stringify([
    { Id: 'sha256:aaa', Created: 1789617764, CreatedBy: 'CMD ["sh"]', Tags: ['x:1'], Size: 0, Comment: 'buildkit.dockerfile.v0' },
    { Id: '<missing>', Created: 1789617760, CreatedBy: 'RUN /bin/sh -c apk add jq # buildkit', Tags: null, Size: 1234567, Comment: 'buildkit.dockerfile.v0' },
    { Id: '<missing>', Created: 1789000000, CreatedBy: '/bin/sh -c #(nop) ADD file:abc in / ', Tags: null, Size: 8000000, Comment: '' },
  ]));
  assert.deepEqual(index.history, [
    { index: 0, created: '2026-09-10T00:26:40Z', createdBy: '/bin/sh -c #(nop) ADD file:abc in / ', emptyLayer: false, comment: null, layer: 0 },
    { index: 1, created: '2026-09-17T04:02:40Z', createdBy: 'RUN /bin/sh -c apk add jq # buildkit', emptyLayer: false, comment: 'buildkit.dockerfile.v0', layer: 1 },
    { index: 2, created: '2026-09-17T04:02:44Z', createdBy: 'CMD ["sh"]', emptyLayer: true, comment: 'buildkit.dockerfile.v0', layer: null },
  ]);
  assert.deepEqual(index.layers.map((l) => [l.index, l.history, l.tarBytes, l.sizePrecision, l.sizeSource]),
    [[0, 0, 8000000, 'approximate', 'history'], [1, 1, 1234567, 'approximate', 'history']]);
  assert.equal(index.imageId, null);
  assert.deepEqual(index.warnings.map((w) => [w.code, w.details]), [['HISTORY_SIZES_APPROXIMATE', { humanReadable: 0 }]]);
});

test('history-json: human-readable size units', () => {
  const cases = [
    ['0B', 0], ['512B', 512], ['16.4kB', 16400], ['1.56MB', 1560000], ['532MB', 532000000],
    ['1.2GB', 1200000000], ['12.3MB', 12300000], ['12.3 MB', 12300000], ['1e+03kB', 1000000],
    ['2KB', 2000], ['1.5KiB', 1536], ['3MiB', 3145728], ['1TB', 1e12],
  ];
  const lines = cases.map(([size], i) => JSON.stringify({ CreatedBy: `step ${i}`, Size: size }));
  const index = parseHistoryJson(lines.reverse().join('\n'));
  assert.deepEqual(index.history.map((h) => h.emptyLayer), cases.map(([, bytes]) => bytes === 0));
  assert.deepEqual(index.layers.map((l) => l.tarBytes), cases.filter(([, b]) => b > 0).map(([, b]) => b));
  assert.ok(index.layers.every((l) => l.sizePrecision === 'approximate'));
  assert.deepEqual(index.warnings[0].details, { humanReadable: cases.length });
});

test('history-json: blank lines, CRLF and a byte-order mark are accepted', () => {
  const text = '\uFEFF{"CreatedBy":"CMD x","Size":"0"}\r\n\r\n{"CreatedBy":"RUN y","Size":"42"}\r\n';
  const index = parseHistoryJson(text);
  assert.deepEqual(index.history.map((h) => [h.createdBy, h.layer, h.created, h.comment]),
    [['RUN y', 0, null, null], ['CMD x', null, null, null]]);
  assert.equal(index.layers[0].tarBytes, 42);
});

test('history-json: output without --no-trunc is flagged HISTORY_TRUNCATED', async () => {
  // docker history cuts CreatedBy to 45 characters, the last being '…'.
  const full = (await history('a', false)).trim().split('\n').map((l) => JSON.parse(l));
  const cut = full.map((r) => ({ ...r, CreatedBy: [...r.CreatedBy].length > 45 ? `${[...r.CreatedBy].slice(0, 44).join('')}…` : r.CreatedBy }));
  const index = parseHistoryJson(cut.map((r) => JSON.stringify(r)).join('\n'));
  assert.equal(index.history[1].createdBy, 'RUN /bin/sh -c apt-get update  && apt-get in…');
  const truncation = (i) => i.warnings.filter((w) => w.code === 'HISTORY_TRUNCATED');
  assert.deepEqual(truncation(index).map((w) => [w.severity, w.details]), [['warn', { entries: [0, 1] }]]);
  assert.deepEqual(truncation(parseHistoryJson(await history('a', false))), []);
  const long = JSON.stringify({ CreatedBy: `RUN echo ${'x'.repeat(60)}…`, Size: '1' });
  assert.deepEqual(truncation(parseHistoryJson(long)), [], 'a long command that happens to end in … is not truncated');
});

test('history-json: unreadable input throws HISTORY_JSON_INVALID', () => {
  const bad = [
    '',
    '   \n ',
    'IMAGE          CREATED        CREATED BY   SIZE',
    '{"CreatedBy":"x","Size":"1"}\nnot json',
    '[]',
    '{"a":1}',
    '[1, 2]',
    '"text"',
    '[{"CreatedBy":"x","Size":"1"}',
    '{"CreatedBy":"x"}',
    '{"Size":"12"}',
    '{"CreatedBy":"x","Size":"12 parsecs"}',
    '{"CreatedBy":"x","Size":-5}',
    '{"CreatedBy":"x","Size":1.5}',
    '{"CreatedBy":"x","Size":"99999999999999999999"}',
  ];
  for (const text of bad) {
    assert.throws(() => parseHistoryJson(text), { code: ErrorCode.HISTORY_JSON_INVALID }, JSON.stringify(text));
  }
  assert.throws(() => parseHistoryJson(null), { code: ErrorCode.HISTORY_JSON_INVALID });
});
