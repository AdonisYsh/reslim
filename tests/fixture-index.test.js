// The committed index dumps (fixtures/index/*.json, written by
// tools/dump-index.mjs from the fixtures/build-fixtures.sh images).

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, loadIndexDump } from './env.js';

for (const name of FIXTURE_NAMES) {
  test(`fixture ${name}: non-empty layers equal non-empty history entries`, async () => {
    const index = await loadIndexDump(name);
    assert.ok(index, `fixtures/index/${name}.json is missing; run tools/dump-index.mjs`);
    const nonEmpty = index.history.filter((h) => !h.emptyLayer);
    assert.ok(index.layers.length > 0, 'the image has layers');
    assert.equal(index.layers.length, nonEmpty.length, 'layers vs non-empty history entries');
    assert.ok(!index.warnings.some((w) => w.code === 'HISTORY_UNRECONCILED'));

    index.layers.forEach((layer, i) => {
      assert.equal(layer.index, i);
      const h = index.history[layer.history];
      assert.ok(h && !h.emptyLayer && h.layer === i, `layer ${i} links to non-empty history entry ${layer.history}`);
    });
    for (const h of index.history) {
      if (h.emptyLayer) assert.equal(h.layer, null, `empty history entry ${h.index}`);
    }
    assert.deepEqual(nonEmpty.map((h) => h.layer), index.layers.map((l) => l.index), 'history order matches layer order');
  });

  test(`fixture ${name}: dump is internally consistent and holds no file contents`, async () => {
    const index = await loadIndexDump(name);
    assert.ok(index, `fixtures/index/${name}.json is missing`);
    assert.equal(index.schemaVersion, 1);
    assert.equal(index.sourceKind, 'tar');
    let expectStart = 0;
    for (const layer of index.layers) {
      assert.equal(layer.fileStart, expectStart, `layer ${layer.index} fileStart`);
      assert.ok(layer.fileEnd >= layer.fileStart);
      let content = 0;
      for (let f = layer.fileStart; f < layer.fileEnd; f++) {
        const e = index.files[f];
        if (e.layer !== layer.index) assert.fail(`file ${f} is in layer ${e.layer}, expected ${layer.index}`);
        if (e.type === 'file') content += e.size;
      }
      assert.equal(layer.contentBytes, content, `layer ${layer.index} contentBytes`);
      assert.ok(layer.tarBytes >= content);
      expectStart = layer.fileEnd;
    }
    assert.equal(expectStart, index.files.length);
    for (const c of index.captured) {
      assert.ok(!('bytes' in c) && !('bytesBase64' in c), `captured ${c.path} carries no bytes`);
      assert.equal(index.files[c.file].path, c.path);
      assert.equal(index.files[c.file].layer, c.layer);
    }
  });
}
