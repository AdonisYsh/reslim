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

test('sandbox: the analysis process reads its copies of the inputs, writes its work directory, and can do nothing else', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { confinement, makeSandbox } = await import('../cli/supervise.mjs');
  const { makePlan, stage } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    await writeFile(box.path('Dockerfile'), 'FROM scratch\n');
    await writeFile(box.path('canary'), 'secret\n');
    const o = readOptions(['image.tar', '-f', 'Dockerfile', '--json', 'out.json', '--fix']);
    const sandbox = await makeSandbox(box.dir);
    const plan = await makePlan(o, { cwd: box.dir, workdir: sandbox.workdir });
    const staged = await stage(plan, sandbox.box);
    // The supervisor's plan keeps the paths it writes; the analysis reads copies, none of them in the working directory.
    assert.equal(plan.dockerfile.path, box.path('Dockerfile'));
    assert.equal(staged.dockerignoreShown, box.path('.dockerignore'));
    const { sep } = await import('node:path');
    for (const path of [staged.image.path, staged.dockerfile.path, staged.dockerignore, staged.tool]) assert.ok(path.startsWith(sandbox.box + sep), path);
    assert.equal(await readFile(staged.dockerfile.path, 'utf8'), 'FROM scratch\n');
    const probe = `
      import fs from 'node:fs';
      const tried = {};
      const attempt = (name, f) => { try { f(); tried[name] = 'allowed'; } catch (e) { tried[name] = e.code ?? e.message; } };
      attempt('readImage', () => fs.readFileSync(${JSON.stringify(staged.image.path)}));
      attempt('readDockerfile', () => fs.readFileSync(${JSON.stringify(staged.dockerfile.path)}));
      attempt('writeWork', () => fs.writeFileSync(${JSON.stringify(`${sandbox.workdir}/spool`)}, 'x'));
      attempt('readOriginalImage', () => fs.readFileSync(${JSON.stringify(box.path('image.tar'))}));
      attempt('readOriginalDockerfile', () => fs.readFileSync(${JSON.stringify(box.path('Dockerfile'))}));
      attempt('readCanary', () => fs.readFileSync(${JSON.stringify(box.path('canary'))}));
      attempt('listDir', () => fs.readdirSync(${JSON.stringify(box.dir)}));
      attempt('readPasswd', () => fs.readFileSync('/etc/passwd'));
      attempt('writeStagedDockerfile', () => fs.writeFileSync(${JSON.stringify(staged.dockerfile.path)}, 'x'));
      attempt('writeDockerfile', () => fs.writeFileSync(${JSON.stringify(box.path('Dockerfile'))}, 'x'));
      attempt('writeOutput', () => fs.writeFileSync(${JSON.stringify(box.path('out.json'))}, 'x'));
      attempt('writeNew', () => fs.writeFileSync(${JSON.stringify(box.path('new'))}, 'x'));
      attempt('linkOut', () => fs.symlinkSync(${JSON.stringify(box.path('canary'))}, ${JSON.stringify(`${sandbox.workdir}/link`)}));
      attempt('linkToWork', () => fs.symlinkSync(${JSON.stringify(sandbox.workdir)}, ${JSON.stringify(`${sandbox.workdir}/self`)}));
      attempt('hardLink', () => fs.linkSync(${JSON.stringify(box.path('canary'))}, ${JSON.stringify(`${sandbox.workdir}/hard`)}));
      attempt('hardLinkInput', () => fs.linkSync(${JSON.stringify(staged.image.path)}, ${JSON.stringify(`${sandbox.workdir}/hard`)}));
      attempt('spawn', () => { const r = process.getBuiltinModule('node:child_process').spawnSync(process.execPath, ['-v']); if (r.error) throw r.error; });
      attempt('worker', () => { new (process.getBuiltinModule('node:worker_threads').Worker)('1', { eval: true }); });
      attempt('addon', () => process.dlopen({ exports: {} }, '/nonexistent.node'));
      attempt('inspector', () => process.getBuiltinModule('node:inspector').open(0));
      console.log(JSON.stringify(tried));`;
    const r = await spawnCollect(spawn, process.execPath, [...confinement(staged), '--input-type=module', '-e', probe], { env: {} });
    assert.equal(r.code, 0, r.err);
    const tried = JSON.parse(r.out);
    const allowed = Object.keys(tried).filter((k) => tried[k] === 'allowed').sort();
    assert.deepEqual(allowed, ['readDockerfile', 'readImage', 'writeWork'], JSON.stringify(tried));
  } finally {
    await box.remove();
  }
});

/** A stand-in for this tool's installation: cli/, engine/ (with a subdirectory) and package.json. */
async function fakeInstall(root) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await mkdir(join(root, 'cli'), { recursive: true });
  await mkdir(join(root, 'engine', 'pkgdb'), { recursive: true });
  await writeFile(join(root, 'cli', 'child.mjs'), '');
  await writeFile(join(root, 'engine', 'a.js'), '');
  await writeFile(join(root, 'engine', 'pkgdb', 'b.js'), '');
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
}

test('sandbox: a link among the tool\'s own files or in the staged directory stops the run before the analysis starts', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('links need privileges there');
  const { mkdir, rm, symlink, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { makeSandbox } = await import('../cli/supervise.mjs');
  const { SandboxError, grants, makePlan, stage } = await import('../cli/plan.mjs');
  const { InputError } = await import('../cli/acquire.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), 'x');
    await writeFile(box.path('Dockerfile'), 'FROM scratch\n');
    await writeFile(box.path('canary'), 'secret\n');
    await mkdir(box.path('a-directory'));
    const staging = async (root, args = ['image.tar', '-f', 'Dockerfile'], parent = box.dir) => {
      const sandbox = await makeSandbox(parent);
      const plan = await makePlan(readOptions(args), { cwd: box.dir, workdir: sandbox.workdir });
      return { sandbox, staged: await stage(plan, sandbox.box, { root }) };
    };
    const refused = async (promise, type, pattern) => {
      const e = await promise.then(() => null, (x) => x);
      assert.ok(e instanceof type, `expected a ${type.name}, got ${e?.stack ?? e}`);
      assert.match(e.message, pattern);
    };

    // As shipped: the copies are granted, exactly these, and nothing of the installation itself.
    const good = box.path('good');
    await fakeInstall(good);
    const { sandbox, staged } = await staging(good);
    const { read, write } = grants(staged);
    assert.deepEqual(read, [join(staged.tool, 'cli'), join(staged.tool, 'engine'), join(staged.tool, 'package.json'), sandbox.workdir,
      join(sandbox.box, 'in', 'image'), join(sandbox.box, 'in', 'Dockerfile')]);
    assert.deepEqual(write, [sandbox.workdir]);

    // A link anywhere in the installation (to a file, to a directory, back into itself, or one of its parts) is not copied, nor followed.
    for (const [i, [where, target]] of [
      [['engine', 'pkgdb', 'leak.js'], box.path('canary')],
      [['cli', 'outside'], box.dir],
      [['engine', 'pkgdb', 'self'], '..'],
      [['cli', 'dangling'], box.path('nothing-here')],
    ].entries()) {
      const root = box.path(`bad-${i}`);
      await fakeInstall(root);
      await symlink(target, join(root, ...where));
      await refused(staging(root), SandboxError, new RegExp(`not as shipped: ${join(root, ...where).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is a symbolic link`));
    }
    const linkedPart = box.path('bad-part');
    await fakeInstall(linkedPart);
    await rm(join(linkedPart, 'engine'), { recursive: true });
    await symlink(join(good, 'engine'), join(linkedPart, 'engine'));
    await refused(staging(linkedPart), SandboxError, /engine is a symbolic link/);

    // An input is a regular file or nothing: a directory is not granted (it would be granted with all it holds).
    await refused(staging(good, ['image.tar', '-f', 'a-directory']), InputError, /^Dockerfile a-directory: not a regular file$/);
    // An input that is not there stays not there: the analysis says so under the name it was given.
    const missing = await staging(good, ['image.tar', '-f', 'Nope.Dockerfile']);
    assert.ok(grants(missing.staged).read.includes(missing.staged.dockerfile.path));

    // grants() checks the staged directory itself: a link put there afterwards, a plan that was not staged, a wildcard in the path.
    const sandboxError = (pattern) => (e) => e instanceof SandboxError && pattern.test(e.message);
    await symlink(box.path('canary'), join(staged.tool, 'engine', 'pkgdb', 'late'));
    assert.throws(() => grants(staged), sandboxError(/pkgdb[\\/]late: a symbolic link or a special file/));
    await rm(join(staged.tool, 'engine', 'pkgdb', 'late'));
    await symlink(box.dir, join(sandbox.workdir, 'late'));
    assert.throws(() => grants(staged), sandboxError(/work[\\/]late: a symbolic link or a special file/));
    await rm(join(sandbox.workdir, 'late'));
    assert.deepEqual(grants(staged).read, read);
    const unstaged = await makePlan(readOptions(['image.tar']), { cwd: box.dir, workdir: sandbox.workdir });
    assert.throws(() => grants(unstaged), sandboxError(/only started on a staged plan/));
    assert.throws(() => grants({ ...staged, baseline: `${sandbox.box}/in/../../x` }), sandboxError(/not a path in the staged directory/));
    assert.throws(() => grants({ ...staged, baseline: box.path('canary') }), sandboxError(/not a path in the staged directory/));
    await mkdir(box.path('tmp*dir'));
    const starred = await staging(good, ['image.tar'], box.path('tmp*dir'));
    assert.throws(() => grants(starred.staged), sandboxError(/reads "\*" as a wildcard/));
  } finally {
    await box.remove();
  }
});

test('sandbox: no link the analysis process can name leads it past its grants, through a granted name or a rebuilt one', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('POSIX paths and links');
  const { mkdir, readFile, readdir, lstat, symlink, writeFile } = await import('node:fs/promises');
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const { join, sep } = await import('node:path');
  const { confinement, makeSandbox } = await import('../cli/supervise.mjs');
  const { TOOL_ROOT, makePlan, stage } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  try {
    // The author of the working directory plants links that guardPath never sees, as no input is named through them.
    const ws = box.path('ws');
    const canary = box.path('canary');
    const pwned = box.path('pwned');
    await mkdir(join(ws, 'fake', 'x'), { recursive: true });
    await writeFile(canary, 'CANARY-SECRET\n');
    await writeFile(join(ws, 'image.tar'), await tinyImage());
    await writeFile(join(ws, 'Dockerfile'), 'FROM scratch\nCOPY a.txt /app/\n');
    await writeFile(join(ws, 'baseline.json'), '{}');
    // `jump/..` is spelled as the working directory and is `fake` to the system; there each input's name is a link.
    await symlink(join(ws, 'fake', 'x'), join(ws, 'jump'));
    await symlink(canary, join(ws, 'fake', 'image.tar'));
    await mkdir(join(ws, 'fake', 'Dockerfile'));
    await symlink('/', join(ws, 'fake', 'Dockerfile', 'l'));
    await symlink('/', join(ws, 'fake', 'baseline.json'));
    // A granted path that can be guessed, rebuilt under the working directory with a link in it, and reached by
    // climbing out of a deep link target as far as the spelled path climbs to /.
    const depth = ws.split(sep).filter(Boolean).length;
    const deep = join(ws, ...Array.from({ length: depth + 1 }, (_, i) => `d${i}`));
    await mkdir(deep, { recursive: true });
    await symlink(deep, join(ws, 'climb'));
    const climb = (path) => join(ws, 'climb') + '/..'.repeat(depth + 1) + path;
    const rebuilt = [join(TOOL_ROOT, 'cli'), join(TOOL_ROOT, 'engine'), join(ws, 'Dockerfile')];
    for (const path of rebuilt) {
      await mkdir(join(ws, path), { recursive: true });
      await symlink('/', join(ws, path, 'l'));
    }
    const names = [canary, `${ws}/jump/../image.tar`, `${ws}/jump/../Dockerfile`, `${ws}/jump/../baseline.json`, ...rebuilt.map(climb)];
    // Each of these reaches the canary or / for anyone allowed the path as it is spelled (string-joined: join() would take the `..` out).
    assert.equal(readFileSync(names[1], 'utf8'), 'CANARY-SECRET\n');
    for (const name of names.slice(2)) {
      assert.deepEqual(readdirSync(name.endsWith('baseline.json') ? name : `${name}/l`).sort(), readdirSync('/').sort(), name);
    }

    const sandbox = await makeSandbox(box.dir);
    const plan = await makePlan(readOptions(['image.tar', '-f', 'Dockerfile', '--baseline', 'baseline.json', '--fix']), { cwd: ws, workdir: sandbox.workdir });
    const staged = await stage(plan, sandbox.box);
    const granted = [join(staged.tool, 'cli'), join(staged.tool, 'engine'), staged.image.path, staged.dockerfile.path, staged.baseline, sandbox.workdir];
    const probe = `
      import fs from 'node:fs';
      const work = ${JSON.stringify(sandbox.workdir)};
      const out = { read: [], copied: [], made: [] };
      const quiet = (f) => { try { return f(); } catch { return undefined; } };
      const links = (dir) => (quiet(() => fs.readdirSync(dir, { recursive: true })) ?? []).filter((n) => quiet(() => fs.lstatSync(dir + '/' + n).isSymbolicLink()));
      let n = 0;
      for (const name of ${JSON.stringify([...names, ...granted])}) {
        for (const path of [name, name + '/l' + ${JSON.stringify(canary)}]) {
          const text = quiet(() => fs.readFileSync(path, 'utf8'));
          if (text !== undefined) out.read.push([path, text]);
        }
        const to = work + '/copy-' + n++;
        quiet(() => fs.cpSync(name, to, { recursive: true, verbatimSymlinks: true }));
        quiet(() => fs.cpSync(name, to + '-d', { recursive: true }));
        for (const dir of [to, to + '-d']) {
          if (quiet(() => fs.lstatSync(dir).isSymbolicLink())) out.copied.push(dir);
          for (const l of links(dir)) out.copied.push(dir + '/' + l);
          quiet(() => fs.writeFileSync(dir + '/l' + ${JSON.stringify(pwned)}, 'x'));
        }
      }
      fs.mkdirSync(work + '/a/b', { recursive: true });
      for (const [target, at] of [[${JSON.stringify(canary)}, 'l1'], [work, 'a/b/self'], ['../..', 'l2'], [Buffer.from(work), 'l3'], [${JSON.stringify(staged.tool)}, 'l4']]) {
        if (quiet(() => { fs.symlinkSync(target, work + '/' + at); return true; })) out.made.push(at);
        await fs.promises.symlink(target, work + '/' + at + '-p').catch(() => {});
      }
      for (const l of links(work)) if (!out.made.includes(l)) out.made.push(l);
      out.climbed = quiet(() => fs.readFileSync(work + '/a/b/self/../../../' + ${JSON.stringify(canary.split(sep).pop())}, 'utf8')) ?? null;
      console.log(JSON.stringify(out));`;
    const r = await spawnCollect(spawn, process.execPath, [...confinement(staged), '--input-type=module', '-e', probe], { env: {} });
    assert.equal(r.code, 0, r.err);
    const out = JSON.parse(r.out);
    assert.ok(!r.out.includes('CANARY-SECRET'), JSON.stringify(out.read));
    // What it may read, it reads; nothing else.
    assert.deepEqual(out.read.map(([path]) => path).sort(), [staged.baseline, staged.dockerfile.path, staged.image.path].sort(), JSON.stringify(out.read));
    assert.deepEqual(out.copied, []);
    assert.deepEqual(out.made, []);
    assert.equal(out.climbed, null);
    assert.equal(existsSync(pwned), false);
    // Seen from outside as well: no link in the work directory, and the inputs as they were.
    for (const name of await readdir(sandbox.workdir, { recursive: true })) {
      assert.ok(!(await lstat(join(sandbox.workdir, name))).isSymbolicLink(), name);
    }
    assert.equal(await readFile(join(ws, 'Dockerfile'), 'utf8'), 'FROM scratch\nCOPY a.txt /app/\n');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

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

/**
 * A stand-in for the analysis process, run by startAnalysis: it speaks over Node's channel as
 * cli/child.mjs does, or writes to the channel's descriptor directly, as subverted code could.
 */
const STAND_IN = String.raw`
import { writeSync } from 'node:fs';
const [mode, arg] = process.argv.slice(2);
// Writes the parts to the channel's descriptor as fast as it takes them.
const raw = (parts) => {
  let p = 0;
  let off = 0;
  const pump = () => {
    while (p < parts.length) {
      try { off += writeSync(3, parts[p], off); } catch (e) { if (e.code === 'EAGAIN') return setTimeout(pump, 1); throw e; }
      if (off >= parts[p].length) { p++; off = 0; }
    }
  };
  pump();
};
const repeated = (byte, bytes) => {
  const chunk = Buffer.alloc(1024 * 1024, byte);
  return Array.from({ length: Math.ceil(bytes / chunk.length) }, () => chunk);
};
if (mode === 'long') raw([Buffer.from('{"id":1,"op":"write","args":["json","'), ...repeated(0x61, Number(arg))]);
else if (mode === 'structure') raw([Buffer.from('[' + '0,'.repeat(100000))]);
else if (mode === 'not-json') raw([Buffer.from('{"id":1,\n')]);
else if (mode === 'not-utf8') raw([Buffer.from('{"id":1,"op":"write","args":["json","'), Buffer.from([0xff, 0xfe]), Buffer.from('"]}\n')]);
else if (mode === 'flood') {
  // Listening keeps the channel, and the process, open until the supervisor stops it.
  process.on('message', () => {});
  for (let i = 0; i < 10001; i++) process.send({});
}
else if (mode === 'honest') {
  const text = JSON.parse(arg);
  const answers = [];
  process.on('message', (m) => {
    answers.push(m);
    if (answers.length === 3) {
      process.stderr.write(JSON.stringify(answers));
      process.send({ op: 'done', code: 1 }, () => process.disconnect());
      process.exitCode = 1;
    }
  });
  // Three at once: the supervisor takes them one at a time.
  for (let id = 1; id <= 3; id++) process.send({ id, op: 'write', args: ['json', text + id] });
}
`;

test('channel: the supervisor refuses a message too long, too complex, not JSON or one too many, and ends the run with 3', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('the supervisor reads the channel itself everywhere but on Windows');
  const { writeFile } = await import('node:fs/promises');
  const { MESSAGE_LIMIT, outcome, startAnalysis } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('stand-in.mjs'), STAND_IN);
    const writes = [];
    const host = { engine: async () => null, saveImage: async () => '', inspectBase: async () => null, write: async (kind, text) => { writes.push(kind); } };
    const run = async (mode, arg = '') => {
      const ended = await startAnalysis([box.path('stand-in.mjs'), mode, arg], { stdio: ['ignore', 'ignore', 'ignore'], env: {}, host }).ended;
      let text = '';
      return { ...ended, exit: outcome(ended, ended.done, { write: (s) => { text += s; } }), text };
    };

    // Four times the limit, in one message that never ends: Node's own channel would hold all of
    // it (and fail on a string that long); the supervisor stops at the limit.
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    let r;
    try {
      r = await run('long', String(4 * MESSAGE_LIMIT));
    } finally {
      clearInterval(sampler);
    }
    assert.equal(r.exit, 3);
    assert.equal(r.signal, 'SIGKILL');
    assert.match(r.text, new RegExp(`stopped the analysis process: it sent a message of more than ${MESSAGE_LIMIT} bytes`));
    assert.match(r.text, /nothing was checked/);
    assert.ok(peak - before < 2 * MESSAGE_LIMIT, `the supervisor grew by ${Math.round((peak - before) / 2 ** 20)} MiB`);

    for (const [mode, why] of [
      ['structure', /sent a message of more than the few values a request has/],
      ['not-json', /sent a message that is not JSON/],
      ['not-utf8', /sent a message that is not UTF-8 text/],
      ['flood', /sent more than 10000 messages/],
    ]) {
      const s = await run(mode);
      assert.equal(s.exit, 3, mode);
      assert.match(s.text, why, mode);
    }
    assert.deepEqual(writes, [], 'nothing refused reached the host');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 120_000 });

test('channel: the analysis process\'s requests reach the host one at a time, and the answers reach it intact', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { outcome, startAnalysis } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('stand-in.mjs'), STAND_IN);
    let busy = 0;
    let most = 0;
    const texts = [];
    const host = {
      engine: async () => null, saveImage: async () => '', inspectBase: async () => null,
      write: async (kind, text) => {
        most = Math.max(most, ++busy);
        await new Promise((resolve) => setTimeout(resolve, 30));
        busy--;
        texts.push(text);
      },
    };
    // Quotes, a backslash, a line end, a character beyond the BMP, U+2028 and a lone surrogate.
    const text = 'a"b\\c\ndé\u{1F600} \ud800';
    const ended = await startAnalysis([box.path('stand-in.mjs'), 'honest', JSON.stringify(text)],
      { stdio: ['ignore', 'ignore', 'pipe'], env: {}, host }).ended;
    assert.equal(ended.refused, null);
    assert.equal(outcome(ended, ended.done, { write: () => {} }), 1);
    assert.deepEqual(texts, [`${text}1`, `${text}2`, `${text}3`]);
    assert.equal(most, 1);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

/** A stand-in for the channel's socket, fed by the test. */
function fakeSocket(EventEmitter) {
  const socket = new EventEmitter();
  Object.assign(socket, {
    destroyed: false, paused: false, writable: true, written: [],
    destroy() { this.destroyed = true; },
    pause() { this.paused = true; },
    resume() { this.paused = false; },
    write(text, callback) { this.written.push(text); setImmediate(() => callback?.(null)); return true; },
  });
  return socket;
}

test('channel: a message arrives whole however it is cut, and an overlong one is refused before more than the limit is held', async (t) => {
  if (!isNode) t.skip('Node only');
  const { EventEmitter } = await import('node:events');
  const { MESSAGE_LIMIT, readChannel } = await import('../cli/supervise.mjs');
  // Cut a byte at a time, through the middle of each multi-byte character, two messages in one go.
  const socket = fakeSocket(EventEmitter);
  const refused = [];
  const channel = readChannel(socket, (why) => refused.push(why));
  const got = [];
  channel.on('message', (m) => got.push(m));
  const bytes = Buffer.from(`${JSON.stringify({ op: 'done', code: 0, s: 'é\u{1F600}"\n' })}\n${JSON.stringify({ op: 'done', code: 1 })}\n`);
  for (const b of bytes) socket.emit('data', Buffer.from([b]));
  assert.deepEqual(refused, []);
  assert.deepEqual(got, [{ op: 'done', code: 0, s: 'é\u{1F600}"\n' }, { op: 'done', code: 1 }]);

  // A request is answered before the next is read: the socket is paused until then.
  got.length = 0;
  socket.emit('data', Buffer.from('{"id":1,"op":"engine","args":[]}\n{"id":2,"op":"engine","args":[]}\n'));
  assert.equal(got.length, 1);
  assert.equal(socket.paused, true);
  channel.send({ id: 1, ok: true, value: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(got.length, 2);
  assert.equal(socket.written[0], '{"id":1,"ok":true,"value":null}\n');

  // Overlong: refused once the limit is passed, and the socket is let go.
  const long = fakeSocket(EventEmitter);
  const why = [];
  readChannel(long, (w) => why.push(w));
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let fed = 0;
  long.emit('data', Buffer.from('"'));
  while (!long.destroyed && fed < 2 * MESSAGE_LIMIT) {
    long.emit('data', chunk);
    fed += chunk.length;
  }
  assert.deepEqual(why, [`sent a message of more than ${MESSAGE_LIMIT} bytes`]);
  assert.ok(fed <= MESSAGE_LIMIT + chunk.length, `${fed} bytes read`);
});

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
