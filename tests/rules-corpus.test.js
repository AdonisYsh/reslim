// The advice the corpus (corpus/, tools/corpus.mjs) proved on real builds,
// pinned here on small synthetic images so that it is checked on every push:
// which rule fires, at which level, with which rewrite and which number.

import { test, assert } from './runner.js';
import { analyze } from '../engine/pipeline.js';
import { runRules } from '../engine/rules.js';
import { bytesToSource } from './helpers/source.js';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

const BUILDKIT = 'buildkit.dockerfile.v0';

/**
 * An image of one base layer and one layer per step, and the rules' answer to it.
 * @param {string} dockerfile
 * @param {[string, (b: TarBuilder) => void][]} steps   created_by text and the layer's entries; null for a step without a layer
 */
async function advise(dockerfile, steps, config = {}) {
  const tar = (fn) => {
    const tb = new TarBuilder({ format: 'pax' });
    fn(tb);
    return tb.bytes();
  };
  const image = await buildImage({
    layers: [tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })), ...steps.filter(([, fn]) => fn !== null).map(([, fn]) => tar(fn))],
    history: [
      { created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      ...steps.map(([by, fn]) => ({ created_by: `${by} # buildkit`, comment: BUILDKIT, ...(fn === null ? { empty_layer: true } : {}) })),
    ],
    config,
  });
  const result = await analyze({ source: bytesToSource(image.tar), dockerfile });
  assert.equal(result.ctx.alignment.status, 'aligned');
  const { recommendations } = runRules(result.ctx);
  return {
    recommendations,
    one: (rule) => {
      const found = recommendations.filter((r) => r.rule === rule);
      assert.equal(found.length, 1, `${rule}: ${recommendations.map((r) => r.rule).join(', ') || 'nothing'}`);
      return found[0];
    },
    none: (rule) => assert.ok(!recommendations.some((r) => r.rule === rule), `${rule} was reported`),
  };
}

const LISTS = 'var/lib/apt/lists/deb.debian.org_dists_stable_InRelease';

test('rules: apt-get update in a RUN of its own is merged with the installs that use it, and cleaned at the end', async () => {
  const steps = [
    ['RUN /bin/sh -c apt-get update', (b) => b.file(LISTS, 'L'.repeat(5000))],
    ['RUN /bin/sh -c apt-get install -y curl', (b) => b.file('usr/bin/curl', 'curl')],
    ['RUN /bin/sh -c apt-get install -y git', (b) => b.file('usr/bin/git', 'git')],
  ];
  const { one } = await advise('FROM base:1\nRUN apt-get update\nRUN apt-get install -y curl\nRUN apt-get install -y git\n', steps);
  const r = one('clean-apt-same-run');
  assert.deepEqual([r.level, r.autoFix, r.prediction], ['safe', true, { kind: 'exact', bytes: 5000 }]);
  assert.equal(r.rewrite.replacement, 'RUN apt-get update \\\n && apt-get install -y curl \\\n && apt-get install -y git \\\n && rm -rf /var/lib/apt/lists/*');
  assert.equal(r.cache, 'may-slow');

  // A RUN that refreshes the lists itself needs nothing from before: only the RUNs up to it are merged.
  const own = await advise('FROM base:1\nRUN apt-get update\nRUN apt-get install -y curl\nRUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*\n',
    [steps[0], steps[1], ['RUN /bin/sh -c apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*', (b) => b.file('usr/bin/git', 'git')]]);
  assert.equal(own.one('clean-apt-same-run').rewrite.replacement, 'RUN apt-get update \\\n && apt-get install -y curl \\\n && rm -rf /var/lib/apt/lists/*');

  // With something between them that is not a RUN there is no mechanical merge: reported, not rewritten.
  const apart = await advise('FROM base:1\nRUN apt-get update\nCOPY a /a\nRUN apt-get install -y curl\n',
    [steps[0], ['COPY a /a', (b) => b.file('a', 'a')], steps[1]]);
  const held = apart.one('clean-apt-same-run');
  assert.deepEqual([held.level, held.rewrite], ['review', null]);
  assert.ok(held.evidence.some((e) => /cannot be merged: a COPY instruction sits between them/.test(e)), held.evidence.join('\n'));
});

test('rules: apk update in a RUN of its own is merged the same way', async () => {
  const { one } = await advise('FROM base:1\nRUN apk update\nRUN apk add curl\n', [
    ['RUN /bin/sh -c apk update', (b) => b.file('var/cache/apk/APKINDEX.1.tar.gz', 'I'.repeat(3000))],
    ['RUN /bin/sh -c apk add curl', (b) => b.file('usr/bin/curl', 'curl')],
  ]);
  const r = one('clean-apk-cache');
  assert.equal(r.level, 'safe');
  assert.equal(r.rewrite.replacement, 'RUN apk update \\\n && apk add curl \\\n && rm -rf /var/cache/apk/*');
});

test('rules: a dnf cache is removed at the end of the last RUN that calls dnf, not in the middle', async () => {
  const steps = [
    ['RUN /bin/sh -c dnf -y update', (b) => b.file('var/cache/libdnf5/fedora/repodata/primary.xml.zck', 'M'.repeat(6000))],
    ['RUN /bin/sh -c dnf -y install gcc', (b) => b.file('var/cache/libdnf5/updates/solv/updates.solv', 'S'.repeat(3000)).file('usr/bin/gcc', 'gcc')],
  ];
  const { recommendations } = await advise('FROM base:1\nRUN dnf -y update\nRUN dnf -y install gcc\n', steps);
  const rpm = recommendations.filter((r) => r.rule === 'clean-rpm-cache');
  assert.deepEqual(rpm.map((r) => [r.level, r.prediction.bytes]).sort(), [['safe', 3000], ['safe', 6000]]);
  const first = rpm.find((r) => r.prediction.bytes === 6000);
  assert.equal(first.rewrite.replacement, 'RUN dnf -y update \\\n && dnf -y install gcc \\\n && rm -rf /var/cache/libdnf5/*');

  const alone = await advise('FROM base:1\nRUN dnf -y install gcc\n', [steps[1]]);
  assert.equal(alone.one('clean-rpm-cache').rewrite.replacement, 'RUN dnf -y install gcc \\\n && rm -rf /var/cache/libdnf5/*');
});

test('rules: a cache whose files are hard-linked into the installed tree frees only what is not linked', async () => {
  const { one } = await advise('FROM base:1\nRUN uv pip install --system numpy\n', [
    ['RUN /bin/sh -c uv pip install --system numpy', (b) => b
      .file('root/.cache/uv/archive-v0/x/numpy/core.so', 'N'.repeat(50000))
      .file('root/.cache/uv/simple-v27/pypi/numpy.rkyv', 'I'.repeat(2000))
      .hardlink('usr/local/lib/python3.12/site-packages/numpy/core.so', 'root/.cache/uv/archive-v0/x/numpy/core.so')],
  ]);
  const r = one('pip-no-cache-dir');
  // 50,000 bytes stay in the image under their other name whatever happens to the cache.
  assert.deepEqual(r.prediction, { kind: 'exact', bytes: 2000 });
  assert.equal(r.rewrite.replacement, 'RUN uv pip install --system numpy \\\n && rm -rf /root/.cache/uv');
});

test('rules: pip --no-cache-dir is not added twice, nor to an install from a source tree', async () => {
  const cache = (b) => b.file('root/.cache/pip/http-v2/0/d/0da2.body', 'C'.repeat(4000)).file('usr/lib/python3/site-packages/click/__init__.py', 'x');
  const again = await advise('FROM base:1\nRUN pip install --no-cache-dir .\n', [['RUN /bin/sh -c pip install --no-cache-dir .', cache]]);
  assert.equal(again.one('pip-no-cache-dir').rewrite.replacement, 'RUN pip install --no-cache-dir . \\\n && rm -rf /root/.cache/pip');
  const source = await advise('FROM base:1\nRUN pip install .\n', [['RUN /bin/sh -c pip install .', cache]]);
  assert.equal(source.one('pip-no-cache-dir').rewrite.replacement, 'RUN pip install . \\\n && rm -rf /root/.cache/pip');
  const plain = await advise('FROM base:1\nRUN pip install click\n', [['RUN /bin/sh -c pip install click', cache]]);
  assert.equal(plain.one('pip-no-cache-dir').rewrite.replacement, 'RUN pip install --no-cache-dir click');
});

test('rules: an archive left beside what was unpacked from it is a review finding with its removal', async () => {
  const { one } = await advise('FROM base:1\nRUN curl -o /opt/data.tar.gz https://example.com/d && tar -xzf /opt/data.tar.gz -C /opt/data\n', [
    ['RUN /bin/sh -c curl -o /opt/data.tar.gz https://example.com/d && tar -xzf /opt/data.tar.gz -C /opt/data',
      (b) => b.file('opt/data.tar.gz', 'Z'.repeat(3000)).file('opt/data/a.txt', 'a')],
  ]);
  const r = one('remove-archive');
  assert.deepEqual([r.level, r.prediction], ['review', { kind: 'exact', bytes: 3000 }]);
  assert.match(r.rewrite.replacement, / && rm -f \/opt\/data\.tar\.gz$/);
  // An archive no command of the RUN names is not this rule's business.
  const kept = await advise('FROM base:1\nRUN ./fetch-models.sh\n', [['RUN /bin/sh -c ./fetch-models.sh', (b) => b.file('opt/model.tar.gz', 'Z'.repeat(3000))]]);
  kept.none('remove-archive');
});

test('rules: files an ADD brings in and a later RUN deletes are reported, without a rewrite', async () => {
  const { one } = await advise('FROM base:1\nADD https://example.com/go.tgz /tmp/go.tgz\nRUN tar -C /opt -xzf /tmp/go.tgz\nRUN rm -f /tmp/go.tgz\n', [
    ['ADD https://example.com/go.tgz /tmp/go.tgz', (b) => b.file('tmp/go.tgz', 'G'.repeat(7000))],
    ['RUN /bin/sh -c tar -C /opt -xzf /tmp/go.tgz', (b) => b.file('opt/go/bin/go', 'go')],
    ['RUN /bin/sh -c rm -f /tmp/go.tgz', (b) => b.whiteout('tmp/go.tgz')],
  ]);
  const r = one('merge-create-delete');
  assert.deepEqual([r.level, r.rewrite, r.prediction], ['review', null, { kind: 'exact', bytes: 7000 }]);
  assert.match(r.title, /Files added on line 2 are deleted on line 4/);
  assert.ok(r.evidence.some((e) => /Download and unpack in one RUN/.test(e)));
});

test('rules: a large file written by two RUNs is stored once after a merge; small rewrites are left alone', async () => {
  const big = 'M'.repeat(1_200_000);
  const { one } = await advise('FROM base:1\nRUN ./train.sh > /models/m.bin\nRUN echo done >> /models/m.bin\n', [
    ['RUN /bin/sh -c ./train.sh > /models/m.bin', (b) => b.file('models/m.bin', big)],
    ['RUN /bin/sh -c echo done >> /models/m.bin', (b) => b.file('models/m.bin', `${big}done\n`)],
  ]);
  const r = one('merge-create-delete');
  assert.deepEqual([r.level, r.prediction], ['safe', { kind: 'exact', bytes: 1_200_000 }]);
  assert.equal(r.rewrite.replacement, 'RUN ./train.sh > /models/m.bin \\\n && echo done >> /models/m.bin');
  assert.match(r.title, /so the files they both write are stored once/);

  const small = await advise('FROM base:1\nRUN ./a.sh\nRUN ./b.sh\n', [
    ['RUN /bin/sh -c ./a.sh', (b) => b.file('etc/app.conf', 'a'.repeat(900)).file('opt/blob', 'B'.repeat(3_000_000))],
    ['RUN /bin/sh -c ./b.sh', (b) => b.file('etc/app.conf', 'b'.repeat(900))],
  ]);
  small.none('merge-create-delete');
});

test('rules: findings too small to be worth a line are not reported on an image of real size', async () => {
  const blob = (b) => b.file('opt/app/blob.bin', 'B'.repeat(4_000_000));
  const big = await advise('FROM base:1\nRUN apt-get update && apt-get install -y curl\n', [
    ['RUN /bin/sh -c apt-get update && apt-get install -y curl', (b) => blob(b).file(LISTS, 'L'.repeat(900)).file('usr/share/doc/curl/copyright', 'D'.repeat(30000))],
  ]);
  assert.deepEqual(big.recommendations.filter((r) => r.level !== 'structural').map((r) => r.rule), []);
  // The same bytes in an image they are a real share of are reported.
  const tiny = await advise('FROM base:1\nRUN apt-get update && apt-get install -y curl\n', [
    ['RUN /bin/sh -c apt-get update && apt-get install -y curl', (b) => b.file(LISTS, 'L'.repeat(900))],
  ]);
  assert.equal(tiny.one('clean-apt-same-run').level, 'safe');
});

test('rules: base image advice is the slim variant where there is one, a JRE for a JDK, and never Alpine unasked', async () => {
  const dpkg = (b) => b.file('var/lib/dpkg/status', 'Package: libc6\nStatus: install ok installed\nVersion: 2\nArchitecture: amd64\n\n').file('app/main.py', 'print(1)\n');
  const step = [['COPY . /app', dpkg]];
  const full = await advise('FROM python:3.12\nCOPY . /app\n', step);
  assert.deepEqual([full.one('base-swap-slim').level, full.one('base-swap-slim').prediction.kind], ['structural', 'none']);
  assert.match(full.one('base-swap-slim').evidence.join(' '), /python:3\.12-slim/);
  for (const from of ['python:3.12-slim', 'python:3.12-alpine', 'ubuntu:24.04', 'ghcr.io/acme/python:3.12', 'debian:bookworm-slim']) {
    (await advise(`FROM ${from}\nCOPY . /app\n`, step)).none('base-swap-slim');
  }
  assert.equal((await advise('FROM debian:bookworm\nCOPY . /app\n', step)).one('base-swap-slim').level, 'structural');

  const jdk = [['COPY app.jar /app.jar', (b) => b.file('app.jar', 'J').file('opt/java/openjdk/jmods/java.base.jmod', 'M'.repeat(80000)).file('opt/java/openjdk/lib/ct.sym', 'S'.repeat(9000))]];
  const java = await advise('FROM eclipse-temurin:21-jdk\nCOPY app.jar /app.jar\n', jdk, { config: { Cmd: ['java', '-jar', '/app.jar'] } });
  assert.deepEqual(java.one('base-swap-jre').prediction.min, 89000);
  // An image that compiles at run time needs its JDK.
  (await advise('FROM eclipse-temurin:21-jdk\nCOPY app.jar /app.jar\n', jdk, { config: { Cmd: ['javac', 'Main.java'] } })).none('base-swap-jre');
});
