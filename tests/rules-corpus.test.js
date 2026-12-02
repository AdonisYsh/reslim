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
    ctx: result.ctx,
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

test('rules: a merge that would carry a later chmod to the other names of a hard link is not offered as safe', async () => {
  const data = 'D'.repeat(2_000_000);
  const df = 'FROM base:1\nRUN ./make.sh\nRUN rm -rf /opt/tmp\nRUN chmod 644 /a\n';
  const steps = (third) => [
    ['RUN /bin/sh -c ./make.sh', (b) => b.file('a', data, { mode: 0o600 }).hardlink('b', 'a').file('opt/tmp/x', 'T'.repeat(3_000_000))],
    ['RUN /bin/sh -c rm -rf /opt/tmp', (b) => b.whiteout('opt/tmp')],
    ['RUN /bin/sh -c chmod 644 /a', third],
  ];
  // Separate layers: /a gets its own copy with mode 644, /b keeps the old file with 600. One RUN would change both.
  const linked = await advise(df, steps((b) => b.file('a', data, { mode: 0o644 })));
  const r = linked.one('merge-create-delete');
  assert.deepEqual([r.level, r.rewrite?.lineStart, r.rewrite?.lineEnd], ['safe', 2, 3], 'the span stops before the chmod');

  // The chmod inside the span: no rewrite.
  const inside = await advise('FROM base:1\nRUN ./make.sh\nRUN chmod 644 /a\nRUN rm -rf /opt/tmp\n', [
    steps()[0], ['RUN /bin/sh -c chmod 644 /a', (b) => b.file('a', data, { mode: 0o644 })], ['RUN /bin/sh -c rm -rf /opt/tmp', (b) => b.whiteout('opt/tmp')]]);
  const m = inside.one('merge-create-delete');
  assert.equal(m.rewrite, null);
  assert.ok(m.evidence.some((e) => /hard-linked file/.test(e)));
});

test('rules: the base boundary is read off an alignment that is partial only because the history spells variables out', async () => {
  const tar = (fn) => { const tb = new TarBuilder({ format: 'pax' }); fn(tb); return tb.bytes(); };
  const history = (copy) => [
    { created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
    { created_by: 'ENV CATALINA_HOME=/usr/local/tomcat', comment: BUILDKIT, empty_layer: true },
    { created_by: `${copy} # buildkit`, comment: BUILDKIT },
  ];
  const layers = [tar((b) => b.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 })), tar((b) => b.file('usr/local/tomcat/lib/x.jar', 'J'.repeat(5000)))];
  const run = async (dockerfile, copy) => {
    const image = await buildImage({ layers, history: history(copy) });
    return (await analyze({ source: bytesToSource(image.tar), dockerfile })).ctx.alignment;
  };
  // The history records the value of $CATALINA_HOME: matched by order, and the layer below is still the base.
  const vars = await run('FROM base:1\nENV CATALINA_HOME=/usr/local/tomcat\nCOPY --from=tomcat:10 $CATALINA_HOME $CATALINA_HOME\n',
    'COPY /usr/local/tomcat /usr/local/tomcat');
  assert.equal(vars.status, 'partial');
  assert.deepEqual([vars.baseLayerCount, vars.baseBoundaryMethod], [1, 'dockerfile-alignment']);
  // A RUN edited after the build: the history may not be this Dockerfile's, so no boundary is guessed.
  const edited = await run('FROM base:1\nENV CATALINA_HOME=/usr/local/tomcat\nRUN make install-all\n', 'RUN /bin/sh -c make install');
  assert.equal(edited.status, 'partial');
  assert.equal(edited.baseLayerCount, null);
});

test('rules: Corepack\'s downloads and a Plug\'n\'Play project\'s .yarn/cache are what the app runs on, not caches', async () => {
  const df = 'FROM base:1\nRUN corepack enable && yarn install\nCMD ["yarn", "start"]\n';
  const step = (fn) => [['RUN /bin/sh -c corepack enable && yarn install', fn], ['CMD ["yarn" "start"]', null]];
  // Corepack keeps the yarn it runs in ~/.cache/node/corepack: without it `yarn start` downloads yarn again.
  const corepack = await advise(df, step((b) => b.file('root/.cache/node/corepack/v1/yarn/4.5.0/yarn.js', 'Y'.repeat(3_000_000))
    .file('app/node_modules/x/index.js', 'x')));
  assert.deepEqual(corepack.recommendations.filter((r) => r.level !== 'structural').map((r) => r.rule), []);

  // Under Plug'n'Play the zips in app/.yarn/cache are the dependencies themselves.
  const junkOf = async (extra) => {
    const tb = new TarBuilder({ format: 'pax' });
    tb.file('app/.yarn/cache/lodash-npm-4.17.21-6382451519-eb835a2e51.zip', 'Z'.repeat(3_000_000));
    extra(tb);
    const base = new TarBuilder({ format: 'pax' });
    base.dir('bin/').file('bin/sh', 'sh', { mode: 0o755 });
    const image = await buildImage({ layers: [base.bytes(), tb.bytes()], history: [{ created_by: '/bin/sh -c #(nop) ADD file:0123 in / ' },
      { created_by: 'RUN /bin/sh -c yarn install # buildkit', comment: BUILDKIT }] });
    const { ctx } = await analyze({ source: bytesToSource(image.tar), dockerfile: 'FROM base:1\nRUN yarn install\n' });
    return ctx.junk.filter((j) => j.category === 'npm-cache').reduce((n, j) => n + j.bytes, 0);
  };
  assert.equal(await junkOf((b) => b.file('app/.pnp.cjs', 'module.exports = {}')), 0);
});

test('rules: a cache mount also saves the cache files a later step deletes but the layer still ships', async () => {
  const { recommendations } = await advise('FROM base:1\nRUN npm install -g nodemon\nCOPY package.json ./\nRUN npm ci && npm cache clean --force\n', [
    ['RUN /bin/sh -c npm install -g nodemon', (b) => b.file('root/.npm/_cacache/content-v2/sha512/aa/x', 'C'.repeat(3_000_000))
      .file('root/.npm/_cacache/index-v5/aa/y', 'I'.repeat(20_000)).file('usr/local/lib/node_modules/nodemon/index.js', 'n')],
    ['COPY package.json ./', (b) => b.file('package.json', '{}')],
    ['RUN /bin/sh -c npm ci && npm cache clean --force', (b) => b.whiteout('root/.npm/_cacache/content-v2').file('node_modules/x/i.js', 'x')],
  ]);
  const mount = recommendations.find((r) => r.rule === 'cache-mount' && r.instructions.length === 1);
  // The later `npm ci` may read what the first RUN cached: a review item, with the same rewrite and number.
  assert.equal(mount.level, 'review');
  assert.match(mount.breakage, /The RUN on line 4 resolves packages with the tool/);
  assert.deepEqual(mount.prediction, { kind: 'exact', bytes: 3_020_000 });
  assert.ok(mount.evidence.some((e) => /more is deleted by line 4/.test(e)));
  // The merge that would save the same bytes cannot be automated (a COPY sits between): it counts nothing twice.
  const merge = recommendations.find((r) => r.rule === 'merge-create-delete');
  assert.ok(!merge || merge.countsTowardTotal === false || merge.prediction.kind === 'none');
});

test('rules: a pnpm store its project files are hard-linked through is removed in the RUN, not mounted', async () => {
  const store = 'root/.local/share/pnpm/store/v10/files/ab/cdef';
  const steps = (b) => b
    .file(store, 'L'.repeat(400_000))
    // Two identical files of the project share the store's inode: one copy in the layer.
    .hardlink('app/node_modules/.pnpm/a@1/node_modules/a/LICENSE', store)
    .hardlink('app/node_modules/.pnpm/b@1/node_modules/b/LICENSE', store)
    .file('root/.local/share/pnpm/store/v10/index/ab/cdef-index.json', 'I'.repeat(60_000))
    .file('root/.cache/pnpm/v11/metadata/registry.npmjs.org/a.jsonl', 'M'.repeat(2_000_000));
  const { one } = await advise('FROM base:1\nRUN pnpm install --frozen-lockfile\n', [['RUN /bin/sh -c pnpm install --frozen-lockfile', steps]]);
  const r = one('cache-mount');
  // In a cache mount (another filesystem) pnpm would copy both LICENSE files: 400 kB more.
  assert.equal(r.level, 'safe');
  assert.equal(r.rewrite.replacement, 'RUN pnpm install --frozen-lockfile \\\n && rm -rf /root/.cache/pnpm /root/.local/share/pnpm/store');
  assert.deepEqual(r.prediction, { kind: 'exact', bytes: 2_060_000 });
  assert.ok(r.evidence.some((e) => /copied one by one, 400(\.0)? kB more/.test(e)), r.evidence.join(' | '));

  // The tar writer may name a project file first and the store as the link: the same answer.
  const swapped = (b) => b
    .file('app/node_modules/.pnpm/a@1/node_modules/a/LICENSE', 'L'.repeat(400_000))
    .hardlink('app/node_modules/.pnpm/b@1/node_modules/b/LICENSE', 'app/node_modules/.pnpm/a@1/node_modules/a/LICENSE')
    .hardlink(store, 'app/node_modules/.pnpm/a@1/node_modules/a/LICENSE')
    .file('root/.local/share/pnpm/store/v10/index/ab/cdef-index.json', 'I'.repeat(60_000))
    .file('root/.cache/pnpm/v11/metadata/registry.npmjs.org/a.jsonl', 'M'.repeat(2_000_000));
  const other = await advise('FROM base:1\nRUN pnpm install --frozen-lockfile\n', [['RUN /bin/sh -c pnpm install --frozen-lockfile', swapped]]);
  assert.deepEqual(other.one('cache-mount').prediction, { kind: 'exact', bytes: 2_060_000 });
  assert.equal(other.one('cache-mount').rewrite.replacement, r.rewrite.replacement);
});

// One installed distribution: its module, bytecode, METADATA and RECORD. Returns the bytes it adds.
const SP = 'app/.venv/lib/python3.12/site-packages';
function dist(b, name, requires = [], size = 1000) {
  const mod = name.replace(/-/g, '_');
  const di = `${SP}/${mod}-1.0.dist-info`;
  const meta = `Metadata-Version: 2.4\nName: ${name}\nVersion: 1.0\n${requires.map((r) => `Requires-Dist: ${r}\n`).join('')}\n${'D'.repeat(3000)}\n`;
  const record = `${mod}/__init__.py,,${size}\n${mod}-1.0.dist-info/METADATA,,\n${mod}-1.0.dist-info/RECORD,,\n`;
  b.file(`${SP}/${mod}/__init__.py`, 'P'.repeat(size)).file(`${SP}/${mod}/__pycache__/__init__.cpython-312.pyc`, 'C'.repeat(200))
    .file(`${di}/METADATA`, meta).file(`${di}/RECORD`, record);
  return size + 200 + meta.length + record.length;
}
const PYPROJECT = '[project]\nname = "app"\ndependencies = ["psycopg[binary]", "packaging"]\n\n'
  + '[dependency-groups]\ndev = ["pytest", {include-group = "typing"}]\ntyping = ["mypy"]\n';

test('rules: a uv project\'s dev group is left out with --no-dev on every uv sync, extras followed as asked', async () => {
  let dev = 0;
  let unknown = 0;
  const deps = (b) => {
    dist(b, 'psycopg', ['typing-extensions', 'psycopg-binary; extra == "binary"', 'mypy; extra == "dev"', 'psycopg-pool; extra == "pool"']);
    dist(b, 'psycopg-binary', [], 5000);
    dist(b, 'typing-extensions');
    dist(b, 'packaging');
    dev += dist(b, 'pytest', ['pluggy', 'packaging', 'colorama; sys_platform == "win32"'], 20000);
    dev += dist(b, 'pluggy');
    dev += dist(b, 'mypy', ['typing-extensions', 'mypy-extensions'], 40000);
    dev += dist(b, 'mypy-extensions');
    // Installed, but no pyproject.toml in the image says why (a workspace root's own dev group).
    unknown += dist(b, 'zizmor', [], 7000);
  };
  const df = 'FROM base:1\nWORKDIR /app\nCOPY pyproject.toml uv.lock ./\nRUN uv sync --frozen --no-install-project\nCOPY . .\n'
    + 'RUN uv sync --frozen\nCMD ["python", "-m", "app"]\n';
  const steps = [
    ['WORKDIR /app', (b) => b.dir('app/')],
    ['COPY pyproject.toml uv.lock ./', (b) => b.file('app/pyproject.toml', PYPROJECT).file('app/uv.lock', 'version = 1\n')],
    ['RUN /bin/sh -c uv sync --frozen --no-install-project', deps],
    ['COPY . .', (b) => b.file('app/app/__main__.py', 'print(1)\n')],
    ['RUN /bin/sh -c uv sync --frozen', (b) => { dist(b, 'app', ['psycopg[binary]', 'packaging']); }],
    ['CMD ["python" "-m" "app"]', null],
  ];
  const { one, ctx } = await advise(df, steps);
  const flagged = ctx.packages.packages.filter((p) => p.manager === 'pip' && p.dev === true).map((p) => p.name).sort();
  assert.deepEqual(flagged, ['mypy', 'mypy_extensions', 'pluggy', 'pytest']);
  assert.deepEqual(ctx.packages.packages.filter((p) => p.dev === null && p.manager === 'pip').map((p) => p.name), ['zizmor']);
  const r = one('remove-dev-deps');
  assert.equal(r.tier, 2);
  assert.deepEqual(r.prediction, { kind: 'range', min: dev, max: dev + unknown, basis: r.prediction.basis });
  assert.equal(r.rewrite.replacement, 'RUN uv sync --no-dev --frozen --no-install-project\nCOPY . .\nRUN uv sync --no-dev --frozen');

  // A later step that runs one of the tools needs the group: no rewrite.
  const tested = await advise(df.replace('RUN uv sync --frozen\n', 'RUN uv sync --frozen && uv run pytest\n'),
    steps.map(([by, fn]) => [by === 'RUN /bin/sh -c uv sync --frozen' ? `${by} && uv run pytest` : by, fn]));
  const t = tested.one('remove-dev-deps');
  assert.equal(t.rewrite, null);
  assert.match(t.breakage, /^Line 6 runs a tool only the dev group installs/);

  // A command that already picks its groups is its author's choice.
  const chosen = await advise(df.replace('uv sync --frozen --no-install-project', 'uv sync --frozen --group typing --no-install-project'),
    steps.map(([by, fn]) => [by.replace('uv sync --frozen --no-install-project', 'uv sync --frozen --group typing --no-install-project'), fn]));
  chosen.none('remove-dev-deps');
});

test('rules: poetry gets --without dev, and no rewrite when the Dockerfile pins a Poetry before 1.2', async () => {
  const pyproject = '[tool.poetry]\nname = "svc"\n[tool.poetry.dependencies]\npython = "^3.12"\npackaging = "*"\n'
    + '[tool.poetry.group.dev.dependencies]\npytest = "^8"\n';
  const deps = (b) => {
    b.file('app/pyproject.toml', pyproject);
    dist(b, 'packaging');
    dist(b, 'pytest', ['packaging', 'iniconfig']);
    dist(b, 'iniconfig');
  };
  const modern = await advise('FROM base:1\nRUN poetry install --no-root\n', [['RUN /bin/sh -c poetry install --no-root', deps]]);
  assert.equal(modern.one('remove-dev-deps').rewrite.replacement, 'RUN poetry install --without dev --no-root');
  const old = await advise('FROM base:1\nENV POETRY_VERSION=1.1.15\nRUN poetry install --no-root\n',
    [['ENV POETRY_VERSION=1.1.15', null], ['RUN /bin/sh -c poetry install --no-root', deps]]);
  const r = old.one('remove-dev-deps');
  assert.equal(r.rewrite, null);
  assert.ok(r.evidence.includes('No automatic rewrite: the Dockerfile pins a Poetry older than 1.2, which has no --without.'), r.evidence.join(' / '));
});

test('rules: a later RUN that reads the apt lists with any apt program, or by path, is merged with the update; dpkg is not a reader', async () => {
  const install = ['RUN /bin/sh -c apt-get update && apt-get install -y hello', (b) => b.file(LISTS, 'L'.repeat(5000)).file('usr/bin/hello', 'h')];
  const df = (later) => `FROM base:1\nRUN apt-get update && apt-get install -y hello\nRUN ${later}\n`;
  const after = async (later) => (await advise(df(later), [install, [`RUN /bin/sh -c ${later}`, (b) => b.file('policy.txt', 'p')]])).one('clean-apt-same-run');
  // audit a4: `apt-cache policy` answers from the lists (priority 500 with them, 100 without).
  for (const later of ['apt-cache policy hello > /policy.txt', 'apt-mark hold hello > /policy.txt', 'sh -c \'apt-cache show hello\' > /policy.txt',
    'cat /var/lib/apt/lists/*Packages > /policy.txt', 'aptitude search hello > /policy.txt', '$APT show hello > /policy.txt']) {
    const r = await after(later);
    assert.equal(r.level, 'safe', later);
    assert.equal(r.rewrite.replacement, `RUN apt-get update && apt-get install -y hello \\\n && ${later} \\\n && rm -rf /var/lib/apt/lists/*`, later);
    assert.ok(r.evidence.some((e) => /^The RUN on line 3 reads these lists/.test(e)), r.evidence.join(' / '));
  }
  // dpkg reads /var/lib/dpkg, apt-config only configuration, rm reads nothing: the cleanup stays in the first RUN.
  for (const later of ['dpkg-query -W > /policy.txt', 'apt-config dump > /policy.txt', 'echo deb file:/r ./ > /etc/apt/sources.list.d/l.list']) {
    assert.equal((await after(later)).rewrite.replacement, 'RUN apt-get update && apt-get install -y hello \\\n && rm -rf /var/lib/apt/lists/*', later);
  }
  // Not mergeable (a COPY between): reported, not rewritten.
  const apart = await advise('FROM base:1\nRUN apt-get update && apt-get install -y hello\nCOPY a /a\nRUN apt-cache policy hello > /policy.txt\n',
    [install, ['COPY a /a', (b) => b.file('a', 'a')], ['RUN /bin/sh -c apt-cache policy hello > /policy.txt', (b) => b.file('policy.txt', 'p')]]);
  const held = apart.one('clean-apt-same-run');
  assert.deepEqual([held.level, held.rewrite], ['review', null]);
});

test('rules: a stage built FROM the one that downloads the index, or a COPY --from of it, keeps the index cleanup a review item', async () => {
  const install = ['RUN /bin/sh -c apt-get update && apt-get install -y hello', (b) => b.file(LISTS, 'L'.repeat(5000)).file('usr/bin/hello', 'h')];
  const head = 'FROM base:1 AS base\nRUN apt-get update && apt-get install -y hello\n';
  const side = await advise(`${head}FROM base AS test\nRUN apt-get install -y git\nFROM base\n`, [install]);
  const r = side.one('clean-apt-same-run');
  assert.deepEqual([r.level, r.rewrite], ['review', null]);
  assert.ok(r.evidence.some((e) => /the RUN on line 4, in the stage test built from this one, reads it, so the package lists cannot be removed/.test(e)), r.evidence.join(' / '));
  // A side stage that refreshes the lists first needs nothing from this one.
  const fresh = await advise(`${head}FROM base AS test\nRUN apt-get update && apt-get install -y git\nFROM base\n`, [install]);
  assert.equal(fresh.one('clean-apt-same-run').level, 'safe');
  const copied = await advise(`${head}FROM alpine:3 AS other\nCOPY --from=base /var/lib/apt /lists\nFROM base\n`, [install]);
  const c = copied.one('clean-apt-same-run');
  assert.deepEqual([c.level, c.rewrite], ['review', null]);
  assert.ok(c.evidence.some((e) => /the COPY on line 4 takes \/var\/lib\/apt from the stage base/.test(e)), c.evidence.join(' / '));
  const elsewhere = await advise(`${head}FROM alpine:3 AS other\nCOPY --from=base /usr/bin/hello /hello\nFROM base\n`, [install]);
  assert.equal(elsewhere.one('clean-apt-same-run').level, 'safe');
});

test('rules: apk and rpm readers: apk policy and repoquery are merged; apk add --no-cache does not refresh the index for the RUNs after it', async () => {
  const index = (b) => b.file('var/cache/apk/APKINDEX.1.tar.gz', 'I'.repeat(3000));
  const policy = await advise('FROM base:1\nRUN apk update\nRUN apk policy curl > /p\n',
    [['RUN /bin/sh -c apk update', index], ['RUN /bin/sh -c apk policy curl > /p', (b) => b.file('p', 'p')]]);
  assert.equal(policy.one('clean-apk-cache').rewrite.replacement, 'RUN apk update \\\n && apk policy curl > /p \\\n && rm -rf /var/cache/apk/*');
  const nocache = await advise('FROM base:1\nRUN apk update\nRUN apk add --no-cache tini\nRUN apk add curl\n', [['RUN /bin/sh -c apk update', index],
    ['RUN /bin/sh -c apk add --no-cache tini', (b) => b.file('sbin/tini', 't')], ['RUN /bin/sh -c apk add curl', (b) => b.file('usr/bin/curl', 'c')]]);
  assert.equal(nocache.one('clean-apk-cache').rewrite.replacement,
    'RUN apk update \\\n && apk add --no-cache tini \\\n && apk add curl \\\n && rm -rf /var/cache/apk/*');
  // apk del reads only the installed database.
  const del = await advise('FROM base:1\nRUN apk update\nRUN apk del curl\n',
    [['RUN /bin/sh -c apk update', index], ['RUN /bin/sh -c apk del curl', (b) => b.file('etc/apk/world', 'x')]]);
  assert.equal(del.one('clean-apk-cache').rewrite.replacement, 'RUN apk update \\\n && rm -rf /var/cache/apk/*');

  const rpm = await advise('FROM base:1\nRUN dnf -y makecache\nRUN repoquery gcc > /q\n', [
    ['RUN /bin/sh -c dnf -y makecache', (b) => b.file('var/cache/libdnf5/fedora/repodata/primary.xml.zck', 'M'.repeat(6000))],
    ['RUN /bin/sh -c repoquery gcc > /q', (b) => b.file('q', 'q')]]);
  assert.equal(rpm.one('clean-rpm-cache').rewrite.replacement, 'RUN dnf -y makecache \\\n && repoquery gcc > /q \\\n && rm -rf /var/cache/libdnf5/*');
});

test('rules: a cache a later step reads, or one holding the build\'s own outputs, is a review item', async () => {
  // audit m6: an artifact `mvn install` put in ~/.m2/repository, resolved by the next RUN.
  const m2 = (b) => b.file('root/.m2/repository/com/acme/common/1.0/common-1.0.bin', 'A'.repeat(200_000)).file('installed.txt', 'i');
  const installed = 'mkdir -p /root/.m2/repository/com/acme/common/1.0 && head -c 200000 /dev/urandom > /root/.m2/repository/com/acme/common/1.0/common-1.0.bin';
  const resolve = 'cp /root/.m2/repository/com/acme/common/1.0/common-1.0.bin /app.bin';
  const m6 = await advise(`FROM base:1\nRUN ${installed}\nRUN ${resolve}\n`,
    [[`RUN /bin/sh -c ${installed}`, m2], [`RUN /bin/sh -c ${resolve}`, (b) => b.file('app.bin', 'A'.repeat(200_000))]]);
  const r = m6.one('cache-mount');
  assert.equal(r.level, 'review');
  assert.equal(r.autoFix, false);
  assert.match(r.breakage, /The RUN on line 3 resolves packages with the tool or names the directory/);
  assert.match(r.breakage, /\/root\/\.m2\/repository also holds what the build itself put there/);
  // Alone, rm -rf of ~/.m2/repository is still a review item: it may hold what only this build made.
  const alone = await advise(`FROM base:1\nRUN ${installed}\n`, [[`RUN /bin/sh -c ${installed}`, m2]]);
  const a = alone.one('cache-mount');
  assert.equal(a.level, 'review');
  assert.ok(!/line 3/.test(a.breakage), a.breakage);
  // A cache mount keeps the files for the next build on this builder: with mvn in view and nothing reading it later, safe.
  const mounted = await advise('FROM base:1\nRUN mvn -B install\n', [['RUN /bin/sh -c mvn -B install', m2]]);
  assert.equal(mounted.one('cache-mount').level, 'safe');
  const reread = await advise('FROM base:1\nRUN mvn -B install\nRUN mvn -o -B package\n',
    [['RUN /bin/sh -c mvn -B install', m2], ['RUN /bin/sh -c mvn -o -B package', (b) => b.file('app.jar', 'j')]]);
  assert.equal(reread.one('cache-mount').level, 'review');

  const npm = (b) => b.file('root/.npm/_cacache/content-v2/sha512/aa/x', 'C'.repeat(200_000)).file('app/index.js', 'x');
  const later = async (run) => (await advise(`FROM base:1\nRUN npm ci\nRUN ${run}\n`,
    [['RUN /bin/sh -c npm ci', npm], [`RUN /bin/sh -c ${run}`, (b) => b.file('app/dist.js', 'd')]])).one('cache-mount').level;
  // Running scripts reads nothing of the download cache; resolving packages does.
  for (const run of ['npm run build', 'npm test', 'node build.js', 'npm --prefix /app run build', 'sh -c \'npm run build && node x.js\'', 'yarn build']) {
    assert.equal(await later(run), 'safe', run);
  }
  for (const run of ['npm install', 'npm i left-pad', 'npx tsc', 'npm --prefix /app ci', 'sh -c \'npm run build && npm install\'', 'xargs npm < list',
    'npm $CMD', '$NPM run build', 'yarn', 'pnpm add x', 'ls /root/.npm/_cacache > /x']) {
    assert.equal(await later(run), 'review', run);
  }
  // Removing it again later, or a step of another tool, reads nothing of it.
  const other = await advise('FROM base:1\nRUN npm ci\nRUN echo ok > /ok\n', [['RUN /bin/sh -c npm ci', npm], ['RUN /bin/sh -c echo ok > /ok', (b) => b.file('ok', 'o')]]);
  assert.equal(other.one('cache-mount').level, 'safe');
  // Another stage takes it out of this one.
  const taken = await advise('FROM base:1 AS build\nRUN npm ci\nFROM base:1 AS copy\nCOPY --from=build /root /r\nFROM build\n', [['RUN /bin/sh -c npm ci', npm]]);
  const t = taken.one('cache-mount');
  assert.equal(t.level, 'review');
  assert.match(t.breakage, /The COPY on line 4 takes \/root from the stage build/);
});

test('rules: remove-compilers purges toolchain packages by name, and nothing when another package it counts is not one', async () => {
  const status = (names) => names.map((n) => `Package: ${n}\nStatus: install ok installed\nVersion: 1\nArchitecture: amd64\n\n`).join('');
  const files = {
    'gcc-12': ['usr/bin/gcc-12', 'G'],
    'gccgo-12': ['usr/lib/gcc/x86_64-linux-gnu/12/go1', 'O'],
    'libgcc-plugin': ['usr/lib/gcc/x86_64-linux-gnu/12/plugin/p.so', 'P'],
  };
  const purge = async (names) => {
    const run = `apt-get install -y ${names.join(' ')}`;
    const { one } = await advise(`FROM base:1\nRUN ${run}\nCMD ["/app"]\n`, [[`RUN /bin/sh -c ${run}`, (b) => {
      b.file('var/lib/dpkg/status', status(names));
      for (const n of names) b.file(`var/lib/dpkg/info/${n}.list`, `/${files[n][0]}\n`).file(files[n][0], files[n][1].repeat(50_000));
    }], ['CMD ["/app"]', null]]);
    return one('remove-compilers');
  };
  // gccgo-12 is a gcc front end: a toolchain package by name.
  assert.match((await purge(['gcc-12', 'gccgo-12'])).rewrite?.replacement ?? '', / && apt-get purge -y --auto-remove gcc-12 gccgo-12$/);
  // libgcc-plugin is counted for its file under usr/lib/gcc, and its bytes are claimed: a purge without it removes less.
  const r = await purge(['gcc-12', 'gccgo-12', 'libgcc-plugin']);
  assert.equal(r.rewrite, null);
  assert.ok(r.evidence.some((e) => /libgcc-plugin is counted for a file under a toolchain directory but is no compiler package by name/.test(e)), r.evidence.join(' / '));
});
