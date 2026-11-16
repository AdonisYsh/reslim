// What a run may touch: the path guard, the analysis process's permissions
// and environment, the supervisor's answers to it, and a check of the source
// itself (no dependency, no network or process API where none belongs).

import { test, assert } from './runner.js';
import { isNode } from './env.js';
import { TarBuilder, buildImage } from './helpers/tar-builder.js';

async function tempDir() {
  const { mkdtemp, realpath, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'reslim-test-')));
  return { dir, path: (...names) => join(dir, ...names), remove: () => rm(dir, { recursive: true, force: true }) };
}

function spawnCollect(spawn, cmd, args, options) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve({ code, out, err }));
  });
}

async function tinyImage() {
  const layer = new TarBuilder({ format: 'pax' }).dir('app/').file('app/a.txt', 'hello\n').bytes();
  return (await buildImage({
    layers: [layer],
    history: [{ created: '2026-01-01T00:00:00Z', created_by: 'COPY a.txt /app/ # buildkit', comment: 'buildkit.dockerfile.v0' }],
  })).tar;
}

test('plan: a link in the working directory that leads out of it is refused, for reading and for writing', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, symlink, writeFile } = await import('node:fs/promises');
  const { guardPath } = await import('../cli/plan.mjs');
  const box = await tempDir();
  try {
    const ws = box.path('workspace');
    await mkdir(box.path('workspace', 'sub'), { recursive: true });
    await mkdir(box.path('outside'));
    await writeFile(box.path('outside', 'secret'), 'canary\n');
    await writeFile(box.path('workspace', 'Dockerfile.real'), 'FROM scratch\n');
    await symlink('../outside/secret', box.path('workspace', 'Dockerfile'));
    await symlink('Dockerfile.real', box.path('workspace', 'Dockerfile.link'));
    await symlink('../outside', box.path('workspace', 'dir'));
    await symlink('../outside/new-file', box.path('workspace', 'report.json'));
    await symlink(ws, box.path('outside', 'back'));

    const refused = async (path, pattern) => {
      const e = await guardPath(path, 'input', ws).then(() => null, (x) => x);
      assert.ok(e !== null, `${path} was accepted`);
      assert.match(e.message, pattern);
    };
    await refused('Dockerfile', /leads out of the working directory/);
    await refused('dir/secret', /leads out of the working directory/);
    await refused('sub/../dir/secret', /leads out of the working directory/);
    await refused('report.json', /leads nowhere/);
    await refused(box.path('workspace', 'dir', 'not-there-yet'), /leads out of the working directory/);
    // Through the working directory and out again, starting outside it.
    await refused(box.path('outside', 'back', 'dir', 'secret'), /leads out of the working directory/);

    assert.equal(await guardPath('Dockerfile.link', 'input', ws), box.path('workspace', 'Dockerfile.real'));
    assert.equal(await guardPath('sub/new.json', 'input', ws), box.path('workspace', 'sub', 'new.json'));
    assert.equal(await guardPath('no/such/dir/x', 'input', ws), box.path('workspace', 'no', 'such', 'dir', 'x'));
    // A path that never enters the working directory is the user's own business.
    assert.equal(await guardPath(box.path('outside', 'secret'), 'input', ws), box.path('outside', 'secret'));
    assert.equal(await guardPath('../outside/secret', 'input', ws), box.path('outside', 'secret'));
  } finally {
    await box.remove();
  }
});

test('cli: a Dockerfile, an output or a .dockerignore that is a link out of the working directory stops the run', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, readFile, symlink, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const bin = fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url));
  const box = await tempDir();
  try {
    const ws = box.path('ws');
    await mkdir(ws);
    await writeFile(box.path('secret'), 'FROM canary-secret-value\n');
    await writeFile(box.path('target'), 'untouched\n');
    await writeFile(box.path('ws', 'image.tar'), await tinyImage());
    await symlink('../secret', box.path('ws', 'Dockerfile'));
    await symlink('../target', box.path('ws', 'out.json'));
    const run = (args) => spawnCollect(spawn, process.execPath, [bin, ...args], { cwd: ws, env: { PATH: process.env.PATH ?? '' } });

    const read = await run(['image.tar', '--format', 'json']);
    assert.equal(read.code, 2, read.err);
    assert.match(read.err, /Dockerfile Dockerfile: a symbolic link leads out of the working directory/);
    assert.ok(!(read.out + read.err).includes('canary-secret-value'));

    await writeFile(box.path('ws', 'ok.Dockerfile'), 'FROM scratch\nCOPY a.txt /app/\n');
    const write = await run(['image.tar', '-f', 'ok.Dockerfile', '--json', 'out.json']);
    assert.equal(write.code, 2, write.err);
    assert.equal(await readFile(box.path('target'), 'utf8'), 'untouched\n');

    const fine = await run(['image.tar', '-f', 'ok.Dockerfile', '--json', 'report.json', '--format', 'json']);
    assert.equal(fine.code, 0, fine.err);
    assert.equal(JSON.parse(await readFile(box.path('ws', 'report.json'), 'utf8')).tool.name, 'reslim');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('sandbox: the analysis process reads its inputs, writes its work directory, and can do nothing else', async (t) => {
  if (!isNode) t.skip('Node only');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { confinement } = await import('../cli/supervise.mjs');
  const { makePlan } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    await mkdir(box.path('work'));
    await writeFile(box.path('image.tar'), 'x');
    await writeFile(box.path('Dockerfile'), 'FROM scratch\n');
    await writeFile(box.path('canary'), 'secret\n');
    const o = readOptions(['image.tar', '-f', 'Dockerfile', '--json', 'out.json', '--fix']);
    const plan = await makePlan(o, { cwd: box.dir, workdir: box.path('work') });
    const probe = `
      import fs from 'node:fs';
      const tried = {};
      const attempt = (name, f) => { try { f(); tried[name] = 'allowed'; } catch (e) { tried[name] = e.code ?? e.message; } };
      attempt('readImage', () => fs.readFileSync(${JSON.stringify(box.path('image.tar'))}));
      attempt('readDockerfile', () => fs.readFileSync(${JSON.stringify(box.path('Dockerfile'))}));
      attempt('writeWork', () => fs.writeFileSync(${JSON.stringify(box.path('work', 'spool'))}, 'x'));
      attempt('readCanary', () => fs.readFileSync(${JSON.stringify(box.path('canary'))}));
      attempt('listDir', () => fs.readdirSync(${JSON.stringify(box.dir)}));
      attempt('readPasswd', () => fs.readFileSync('/etc/passwd'));
      attempt('writeDockerfile', () => fs.writeFileSync(${JSON.stringify(box.path('Dockerfile'))}, 'x'));
      attempt('writeOutput', () => fs.writeFileSync(${JSON.stringify(box.path('out.json'))}, 'x'));
      attempt('writeNew', () => fs.writeFileSync(${JSON.stringify(box.path('new'))}, 'x'));
      attempt('linkOut', () => fs.symlinkSync(${JSON.stringify(box.path('canary'))}, ${JSON.stringify(box.path('work', 'link'))}));
      attempt('hardLink', () => fs.linkSync(${JSON.stringify(box.path('canary'))}, ${JSON.stringify(box.path('work', 'hard'))}));
      attempt('spawn', () => { const r = process.getBuiltinModule('node:child_process').spawnSync(process.execPath, ['-v']); if (r.error) throw r.error; });
      attempt('worker', () => { new (process.getBuiltinModule('node:worker_threads').Worker)('1', { eval: true }); });
      attempt('addon', () => process.dlopen({ exports: {} }, '/nonexistent.node'));
      attempt('inspector', () => process.getBuiltinModule('node:inspector').open(0));
      console.log(JSON.stringify(tried));`;
    const r = await spawnCollect(spawn, process.execPath, [...confinement(plan), '--input-type=module', '-e', probe], { env: {} });
    assert.equal(r.code, 0, r.err);
    const tried = JSON.parse(r.out);
    const allowed = Object.keys(tried).filter((k) => tried[k] === 'allowed').sort();
    assert.deepEqual(allowed, ['readDockerfile', 'readImage', 'writeWork'], JSON.stringify(tried));
  } finally {
    await box.remove();
  }
});

test('sandbox: the analysis process sees none of the job\'s environment', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), await tinyImage());
    // The child prints its environment when the engine is asked for: a stand-in "docker" would not see it either,
    // so the check is made from inside, through a preload that only the test's NODE_OPTIONS could add; it must not arrive.
    const marker = box.path('preload.mjs');
    await writeFile(marker, 'process.stderr.write("PRELOADED\\n");\n');
    const r = await spawnCollect(spawn, process.execPath, [fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url)), 'image.tar', '--format', 'json'], {
      cwd: box.dir,
      env: { PATH: process.env.PATH ?? '', GITHUB_TOKEN: 'ghs_canarytoken', NODE_OPTIONS: `--import=${marker}` },
    });
    assert.equal(r.code, 0, r.err);
    // The supervisor itself honours NODE_OPTIONS (it is the user's Node); the analysis process does not get it.
    assert.equal(r.err.split('PRELOADED').length - 1, 1, r.err);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('host: the supervisor answers only the requests it knows, with its own paths', async (t) => {
  if (!isNode) t.skip('Node only');
  const { EventEmitter } = await import('node:events');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { localHost, serve } = await import('../cli/host.mjs');
  const { makePlan } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    await writeFile(box.path('victim'), 'untouched\n');
    const plan = await makePlan(readOptions(['image.tar', '--json', 'out.json']), { cwd: box.dir, workdir: box.dir });
    const child = new EventEmitter();
    child.connected = true;
    const replies = [];
    child.send = (m) => replies.push(m);
    serve(child, localHost(plan));
    const ask = async (m) => {
      child.emit('message', m);
      for (let i = 0; i < 200 && !replies.some((r) => r.id === m.id); i++) await new Promise((r) => setTimeout(r, 5));
      return replies.find((r) => r.id === m.id);
    };
    assert.equal((await ask({ id: 1, op: 'write', args: ['json', '{}'] })).ok, true);
    assert.equal(await readFile(box.path('out.json'), 'utf8'), '{}');
    // No path is taken from a request, and nothing is written that the command line did not ask for.
    for (const [id, m] of [
      { op: 'write', args: [box.path('victim'), 'x'] },
      { op: 'write', args: ['sarif', 'x'] },
      { op: 'write', args: ['fix', 'x'] },
      { op: 'write', args: ['dockerignore', 'x'] },
      { op: 'write', args: ['json', { toString: 1 }] },
      { op: 'saveImage', args: ['other:latest'] },
      { op: 'exec', args: ['id'] },
      { op: '__proto__', args: [] },
      { op: 'constructor', args: [] },
      { op: 'inspectBase', args: [['--privileged']] },
      { op: 'write' },
      null,
    ].entries()) {
      const reply = await ask(m === null ? { id: 100 + id } : { id: 100 + id, ...m });
      assert.equal(reply.ok, false, JSON.stringify(m));
    }
    assert.equal(await readFile(box.path('victim'), 'utf8'), 'untouched\n');
    // A base image name that is not a plain reference never reaches the engine.
    const { inspectBase } = await import('../cli/acquire.mjs');
    assert.equal(await inspectBase('docker', '--help'), null);
    assert.equal(await inspectBase('docker', 'alpine; id'), null);
  } finally {
    await box.remove();
  }
});

test('source: no dependency, and each capability only where it belongs', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile, readdir } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const { join } = await import('node:path');
  const root = fileURLToPath(new URL('..', import.meta.url));

  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies']) {
    assert.equal(pkg[key], undefined, `package.json has ${key}`);
  }
  for (const script of Object.keys(pkg.scripts ?? {})) assert.ok(!/^(pre|post)?install$|^prepare$/.test(script), `package.json runs ${script} on install`);

  const files = [];
  for (const dir of ['engine', 'cli', 'action', 'bin']) {
    for (const entry of await readdir(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push(join(entry.parentPath, entry.name).slice(root.length));
    }
  }
  assert.ok(files.length > 40);
  const IMPORT = /\bimport\s*(?:[^'"()]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*(['"]?)([^'")]*)/g;
  const uses = { process: [], network: [], builtins: new Map() };
  for (const file of files) {
    const text = (await readFile(join(root, file), 'utf8')).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    for (const m of text.matchAll(IMPORT)) {
      const spec = m[1] ?? m[3];
      if (m[1] === undefined && m[2] === '') assert.fail(`${file}: import() of a computed name`);
      if (spec.startsWith('node:')) {
        if (!uses.builtins.has(spec)) uses.builtins.set(spec, []);
        uses.builtins.get(spec).push(file);
      } else assert.ok(/^\.\.?\//.test(spec), `${file}: imports ${spec}, which is neither a Node built-in nor a file of this repository`);
    }
    assert.ok(!/\brequire\s*\(|\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\bprocess\.binding\b|\bcreateRequire\b/.test(text), `${file}: runs code from a string or loads outside the import graph`);
    if (/\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b|\bEventSource\b/.test(text)) uses.network.push(file);
    if (file.startsWith('engine/')) assert.ok(!/\bprocess\./.test(text), `${file}: the engine does not touch the process`);
  }
  // The analysis itself is plain computation: no file, process or network module at all.
  assert.deepEqual([...uses.builtins].filter(([, where]) => where.some((f) => f.startsWith('engine/'))).map(([spec]) => spec), []);
  // Programs are started by the supervisor's side only; the network is used by the action's pull request comment only.
  assert.deepEqual((uses.builtins.get('node:child_process') ?? []).sort(), ['action/main.mjs', 'cli/acquire.mjs', 'cli/supervise.mjs']);
  assert.deepEqual(uses.network, ['action/main.mjs']);
  for (const spec of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:http2', 'node:dgram', 'node:dns', 'node:vm', 'node:worker_threads', 'node:module', 'node:inspector', 'node:cluster']) {
    assert.equal(uses.builtins.has(spec), false, `${spec} is imported by ${uses.builtins.get(spec)}`);
  }
});
