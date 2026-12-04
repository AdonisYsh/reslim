// base-inspect: `docker inspect` of the base image → BaseImageRef.
// Real inputs: fixtures/base-inspect/<name>.json (verbatim fixtures/build-fixtures.sh output).

import { test, assert } from './runner.js';
import { FIXTURE_NAMES, readText } from './env.js';
import { parseBaseInspect } from '../engine/base-inspect.js';
import { ErrorCode } from '../engine/errors.js';

// What the hand-built stand-ins (tests/helpers/fixture-pipeline.js) derive.
function standIn(text) {
  const raw = JSON.parse(text);
  const o = Array.isArray(raw) ? raw[0] : raw;
  return { id: o.Id ?? null, repoTags: o.RepoTags ?? [], diffIds: o.RootFS.Layers, shell: o.Config?.Shell ?? null, historyCount: null, warnings: [] };
}

const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
const image = (extra) => ({ Id: 'sha256:' + 'a'.repeat(64), RepoTags: ['x:1'], RootFS: { Type: 'layers', Layers: [D1, D2] }, ...extra });
const invalid = (input) => assert.throws(() => parseBaseInspect(input), (e) => e.name === 'EngineError' && e.code === ErrorCode.BASE_INSPECT_INVALID);

for (const name of FIXTURE_NAMES) {
  test(`base-inspect: fixture ${name} parses like the stand-in`, async () => {
    const text = await readText(`fixtures/base-inspect/${name}.json`);
    assert.ok(text !== null, `fixtures/base-inspect/${name}.json missing`);
    const ref = parseBaseInspect(text);
    const expected = standIn(text);
    assert.ok(ref.diffIds.length > 0);
    assert.equal(ref.diffIds.length, expected.diffIds.length);
    assert.deepEqual(ref, expected);
  });
}

test('base-inspect: array-of-one and bare-object forms agree', () => {
  const expected = { id: 'sha256:' + 'a'.repeat(64), repoTags: ["x:1"], diffIds: [D1, D2], shell: null, historyCount: null, warnings: [] };
  assert.deepEqual(parseBaseInspect(JSON.stringify([image()])), expected);
  assert.deepEqual(parseBaseInspect(JSON.stringify(image())), expected);
});

test('base-inspect: missing Id and RepoTags default to null and []', () => {
  const ref = parseBaseInspect(JSON.stringify({ RootFS: { Type: 'layers', Layers: [D1] } }));
  assert.deepEqual(ref, { id: null, repoTags: [], diffIds: [D1], shell: null, historyCount: null, warnings: [] });
});

test('base-inspect: malformed input throws BASE_INSPECT_INVALID', () => {
  invalid(JSON.stringify(image({ RootFS: { Type: 'windows', Layers: [D1] } })));
  invalid(JSON.stringify(image({ RootFS: { Layers: [D1] } })));
  const noRoot = image(); delete noRoot.RootFS;
  invalid(JSON.stringify(noRoot));
  invalid(JSON.stringify(image({ RootFS: { Type: 'layers' } })));
  invalid(JSON.stringify(image({ RootFS: { Type: 'layers', Layers: [1] } })));
  invalid('not json');
  invalid('');
  invalid('[]');
  invalid(JSON.stringify([image(), image()]));
  invalid('null');
  invalid('42');
  invalid('[null]');
  invalid(undefined);
  invalid(null);
  invalid(image());
  invalid(new Uint8Array(3));
});

test('base-inspect: Config.Shell is read when the base image sets one', () => {
  const inspect = (config) => JSON.stringify({ RootFS: { Type: 'layers', Layers: ['sha256:' + 'd'.repeat(64)] }, Config: config });
  assert.deepEqual(parseBaseInspect(inspect({ Shell: ['/bin/bash', '-o', 'pipefail', '-c'] })).shell, ['/bin/bash', '-o', 'pipefail', '-c']);
  for (const none of [{}, { Shell: null }, { Shell: [] }, { Shell: 'bash' }, { Shell: ['bash', 1] }, null]) {
    assert.equal(parseBaseInspect(inspect(none)).shell, null, JSON.stringify(none));
  }
});
