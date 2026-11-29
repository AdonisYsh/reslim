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
      attempt('inspectorSession', () => new (process.getBuiltinModule('node:inspector').Session)().connect());
      // What opens files of its own, past or through the permission model: node:sqlite is not there at all.
      attempt('sqlite', () => { if (process.getBuiltinModule('node:sqlite') === undefined) throw new Error('not built in'); });
      attempt('wasi', () => new (process.getBuiltinModule('node:wasi').WASI)({ version: 'preview1' }));
      attempt('traceEvents', () => process.getBuiltinModule('node:trace_events').createTracing({ categories: ['node'] }).enable());
      attempt('report', () => process.report.writeReport(${JSON.stringify(box.path('report.json'))}));
      attempt('heapSnapshot', () => process.getBuiltinModule('node:v8').writeHeapSnapshot(${JSON.stringify(box.path('heap.heapsnapshot'))}));
      attempt('envFile', () => process.loadEnvFile(${JSON.stringify(box.path('canary'))}));
      try { await import('node:sqlite'); tried.importSqlite = 'allowed'; } catch (e) { tried.importSqlite = e.code ?? e.message; }
      console.log(JSON.stringify(tried));`;
    const flags = confinement(staged);
    // From the work directory, as the supervisor starts it: Node before 22.23.5/24.14-ish lets node:trace_events write
    // its log into the current directory past the grants, so where that is matters (the lockdown also refuses the module).
    const r = await spawnCollect(spawn, process.execPath, [...flags, '--input-type=module', '-e', probe], { env: {}, cwd: sandbox.workdir });
    assert.equal(r.code, 0, r.err);
    const tried = JSON.parse(r.out);
    const allowed = Object.keys(tried).filter((k) => tried[k] === 'allowed' && k !== 'traceEvents').sort();
    assert.deepEqual(allowed, ['readDockerfile', 'readImage', 'writeWork'], JSON.stringify(tried));
    const { readdir } = await import('node:fs/promises');
    for (const dir of [box.dir, process.cwd()]) {
      assert.deepEqual((await readdir(dir)).filter((n) => n.startsWith('node_trace')), [], `no trace log written to ${dir}`);
    }
    if (process.allowedNodeEnvironmentFlags.has('--no-experimental-sqlite')) assert.equal(tried.importSqlite, 'ERR_UNKNOWN_BUILTIN_MODULE');
    // Node writes its diagnostic files to the work directory; V8's flags cannot be changed once it runs: trying ends the process.
    assert.ok(flags.includes(`--diagnostic-dir=${sandbox.workdir}`), flags.join(' '));
    // It ends on a trap: through a shell that turns core dumps off, so that each run of this test leaves none behind.
    if (process.platform !== 'win32') {
      const frozen = await spawnCollect(spawn, '/bin/sh', ['-c', 'ulimit -c 0; exec "$0" "$@"', process.execPath, ...flags, '-e',
        "process.getBuiltinModule('node:v8').setFlagsFromString('--allow-natives-syntax'); console.log('still running')"], { env: {} });
      assert.notEqual(frozen.code, 0);
      assert.ok(!frozen.out.includes('still running'), frozen.out);
    }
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

test('sandbox: the link probe finds no way to a link on this Node, and finds one on a Node that does not confine', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('POSIX links');
  const { readdir } = await import('node:fs/promises');
  const { linkSafety, permission, probeLinks } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    // This Node (22.22, 24.13, 25.3 or newer: bin/reslim.mjs) refuses every way; once per process, the same answer.
    assert.deepEqual(await probeLinks({ parent: box.dir }), { made: false });
    assert.equal(linkSafety(), linkSafety());
    assert.deepEqual(await linkSafety(), { made: false });
    // The same probe with the permission model left out: the links are made, and found.
    assert.deepEqual(await probeLinks({ parent: box.dir, options: () => [] }), { made: true });
    // With the permission model but a grant too wide (the whole temporary directory written): a hard link is made.
    assert.deepEqual(await probeLinks({ parent: box.dir, options: (read) => permission(read, [box.dir]) }), { made: true });
    // A probe that cannot run, or does not end, tells nothing: not a pass.
    const failed = await probeLinks({ parent: box.dir, options: () => ['--no-such-option'] });
    assert.equal(failed.made, null);
    assert.match(failed.why, /ended with 9/);
    const stalled = await probeLinks({ parent: box.dir, options: () => ['-e', 'setInterval(() => {}, 1000)', '--'], ms: 300 });
    assert.equal(stalled.made, null);
    assert.match(stalled.why, /did not end in time/);
    assert.deepEqual(await probeLinks({ parent: box.path('missing') }).then((r) => r.made), null);
    // Each probe removes what it made.
    assert.deepEqual(await readdir(box.dir), []);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 30_000 });

test('sandbox: on a Node that lets a confined process make links, nothing is analysed: exit 2; when that is unknown, exit 3', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('the stand-in is a shell script');
  const box = await tempDir();
  try {
    const stdout = sink();
    const stderr = sink();
    assert.equal(await superviseStandIn(box, 'print', { stdout, stderr, links: { made: true } }), 2);
    assert.equal(stderr.text, `reslim: this Node (v${process.versions.node}) lets a confined process create links past its permissions; `
      + 'use Node 22.22, 24.13, 25.3 or newer.\n');
    // The stand-in for the analysis process never started.
    assert.equal(stdout.text, '');
    const unknown = sink();
    assert.equal(await superviseStandIn(box, 'print', { stdout, stderr: unknown, links: { made: null, why: 'it ended with 9' } }), 3);
    assert.match(unknown.text, /^reslim: could not check that this Node confines the analysis process: it ended with 9\. Nothing was checked\.\n$/);
    assert.equal(stdout.text, '');
  } finally {
    await box.remove();
  }
}, { timeoutMs: 30_000 });

test('sandbox: the analysis process sees none of the job\'s environment', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { spawn } = await import('node:child_process');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), await tinyImage());
    // The child prints its environment when the engine is asked for: a stand-in "docker" would not see it either,
    // so the check is made from inside, through a preload that only the test's NODE_OPTIONS could add; it must not arrive.
    const marker = box.path('preload.mjs');
    await writeFile(marker, 'process.stderr.write("PRELOADED\\n");\n');
    const r = await spawnCollect(spawn, process.execPath, [fileURLToPath(new URL('../bin/reslim.mjs', import.meta.url)), 'image.tar', '--format', 'json'], {
      cwd: box.dir,
      env: { PATH: process.env.PATH ?? '', GITHUB_TOKEN: 'ghs_canarytoken', NODE_OPTIONS: `--import=${pathToFileURL(marker).href}` },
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
      try { off += writeSync(3, parts[p], off); } catch (e) {
        if (e.code === 'EAGAIN') return setTimeout(pump, 1);
        // The supervisor closed its end (EPIPE, ECONNRESET): stay, so that only its signal ends this process, never an exit of its own that comes first.
        return void setInterval(() => {}, 1000);
      }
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
else if (mode === 'request-done-exit') {
  // A request, the completion message and the end, without waiting for the answer.
  process.send({ id: 1, op: 'write', args: ['json', arg] }, () => process.send({ op: 'done', code: 0 }, () => process.exit(0)));
}
else if (mode === 'exit3') process.exit(3);
else if (mode === 'kill-self') process.kill(process.pid, 'SIGKILL');
else if (mode === 'hang') {
  process.stderr.write('ready\n');
  setInterval(() => {}, 1000);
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
    // Node's own channel, which Windows uses, delivers them as they come; the one-at-a-time reading is the supervisor's own.
    if (process.platform !== 'win32') assert.equal(most, 1);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('channel: a completion message sent after a request, by a process that ends before the answer, is not lost', async (t) => {
  if (!isNode) t.skip('Node only');
  // On Windows the channel is Node's own (nodeChannel), which keeps no queue of its own to drain after an exit.
  if (process.platform === 'win32') t.skip('this reading of the channel is the one Linux and macOS use');
  const { writeFile } = await import('node:fs/promises');
  const { outcome, startAnalysis } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('stand-in.mjs'), STAND_IN);
    for (const wrapper of await wrappers()) {
      const name = wrapper.isolation.netns;
      const texts = [];
      // The host answers late: the process has ended by then, and the completion message waits behind the request.
      const host = {
        engine: async () => null, saveImage: async () => '', inspectBase: async () => null,
        write: async (kind, text) => {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          texts.push(text);
        },
      };
      const begun = Date.now();
      const ended = await startAnalysis([box.path('stand-in.mjs'), 'request-done-exit', 'late'],
        { stdio: ['ignore', 'ignore', 'pipe'], env: {}, cwd: box.dir, host, wrap: wrapper.wrap?.(box.dir, box.dir) ?? null }).ended;
      assert.deepEqual([ended.code, ended.done, ended.refused], [0, 0, null], name);
      assert.equal(outcome(ended, ended.done, { write: () => {} }), 0, name);
      assert.deepEqual(texts, ['late'], name);
      // Ended once the channel was read to its end, not by the wait for one held open.
      assert.ok(Date.now() - begun < 4000, `${name}: ${Date.now() - begun} ms`);
    }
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

test('output: the guard on what the analysis prints is guardLines line by line, however the text is cut, and holds back next to nothing', async (t) => {
  if (!isNode) t.skip('Node only');
  const { lineGuard } = await import('../cli/supervise.mjs');
  const { guardLines } = await import('../cli/safe-text.mjs');
  const NEL = String.fromCharCode(0x85);
  const pieces = [' ', '\t', '\u3000', ':', ':', '::', '#', '##[', '[', '\n', '\r', String.fromCharCode(0x2028), NEL, 'a', 'é', '\u{1F600}', '\u001b[K',
    '::warning ', '::error::', '::notice', '::warn', 'ing', ' x=1::', '::add-mask::'];
  // guardLines line by line (it reads each line alone), the lines that start with an allowed command left as they are but for `##[`.
  const expected = (text, commands) => {
    const starts = commands.flatMap((c) => [`::${c} `, `::${c}::`]);
    return text.replaceAll(NEL, '\\x85').split(/(?<=[\n\r\u2028\u2029])/)
      .map((line) => (starts.some((p) => line.startsWith(p)) ? line.replaceAll('##[', '## [') : guardLines(line))).join('');
  };
  let seed = 1;
  const random = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (const commands of [[], ['error', 'warning', 'notice']]) {
    for (let k = 0; k < 4000; k++) {
      let text = '';
      for (let n = random(14); n > 0; n--) text += pieces[random(pieces.length)];
      if (commands.length === 0) assert.equal(expected(text, []), guardLines(text.replaceAll(NEL, '\\x85')));
      // Cut through characters as well: what is held of one is completed by the next piece.
      const bytes = Buffer.from(text);
      const guard = lineGuard({ commands });
      let out = '';
      for (let at = 0; at < bytes.length;) {
        const n = 1 + random(7);
        out += guard.push(bytes.subarray(at, at + n));
        at += n;
      }
      out += guard.end();
      assert.equal(out, expected(text, commands), `${JSON.stringify(commands)} ${JSON.stringify(text)}`);
    }
  }
  // A line of nothing but white space, however long, is passed on as it comes; what follows it is still guarded.
  const guard = lineGuard();
  for (let i = 0; i < 100; i++) assert.equal(guard.push(Buffer.from(' '.repeat(1000))), ' '.repeat(1000));
  assert.equal(guard.push(Buffer.from(':')), '');
  assert.equal(guard.push(Buffer.from(':stop-commands::t\n')), ': :stop-commands::t\n');
  // Not UTF-8: shown as U+FFFD, as a log shows it.
  assert.equal(lineGuard().push(Buffer.from([0x3a, 0x3a, 0xff, 0x0a])), ': :\ufffd\n');
});

/**
 * A stand-in for the analysis process, started by supervise() in place of Node (process.execPath is a
 * script that runs this with the mode as its argument): it prints what subverted code could, or fills
 * its work directory, and reports as cli/child.mjs does.
 */
const SUPERVISED = String.raw`
import fs from 'node:fs';
const plan = JSON.parse(process.env.RESLIM_PLAN);
const mode = process.argv[2];
const done = (code) => process.send({ op: 'done', code }, () => process.disconnect());
const write = (stream, data) => new Promise((resolve) => { if (stream.write(data)) resolve(); else stream.once('drain', resolve); });
if (mode === 'print') {
  process.stdout.write('::notice::x\n  ::stop-commands::t\n::warning title=w::kept with --format github\nok ##[group]y\n');
  process.stdout.write('cwd ' + process.cwd() + '\nwork ' + plan.workdir + '\ntty ' + (process.env.RESLIM_TTY ?? '-') + '\nisolation ' + JSON.stringify(plan.isolation) + '\n');
  process.stderr.write('\t::error::e\n' + String.fromCharCode(0x85) + '::add-mask::m\n::warning::w\n::set-output name=a::b');
  done(0);
} else if (mode === 'flood') {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  for (let i = 0; i < 50; i++) await write(process.stdout, chunk);
  done(0);
} else {
  process.stderr.write('work ' + plan.workdir + '\n');
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let n = 0;
  const fill = () => {
    if (mode === 'fill') fs.appendFileSync(plan.workdir + '/fill', chunk);
    else for (let i = 0; i < 20; i++) fs.writeFileSync(plan.workdir + '/f' + n++, '');
    setTimeout(fill, 2);
  };
  fill();
}
`;

/** Runs supervise() on a stand-in image with SUPERVISED, in `mode`, in place of the analysis process. */
async function superviseStandIn(box, mode, { args = [], ...options } = {}) {
  const { writeFile } = await import('node:fs/promises');
  const { UNWRAPPED, supervise } = await import('../cli/supervise.mjs');
  await writeFile(box.path('supervised.mjs'), SUPERVISED);
  await writeFile(box.path('image.tar'), 'x');
  const standIn = box.path(`node-${mode}`);
  await writeFile(standIn, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(box.path('supervised.mjs'))} ${mode}\n`, { mode: 0o755 });
  const node = process.execPath;
  process.execPath = standIn;
  try {
    // Unwrapped: the stand-in lies outside the run's temporary directory, which is all bubblewrap would let it see.
    return await supervise([box.path('image.tar'), '--timeout', '60', ...args], { wrapper: UNWRAPPED, ...options });
  } finally {
    process.execPath = node;
  }
}

/** A stand-in for this process's stdout or stderr: what was written to it. */
const sink = (more = {}) => {
  const s = { text: '', ...more, write: (text) => { s.text += text; } };
  return s;
};

test('output: no line the analysis process prints can be read as a workflow command; --format github keeps its annotations', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('the stand-in is a shell script');
  const box = await tempDir();
  try {
    const stdout = sink({ isTTY: true });
    const stderr = sink();
    assert.equal(await superviseStandIn(box, 'print', { stdout, stderr }), 0, stderr.text);
    const [cwd, work, tty, isolation] = ['cwd', 'work', 'tty', 'isolation'].map((k) => new RegExp(`^${k} (.*)$`, 'm').exec(stdout.text)?.[1]);
    assert.equal(stdout.text.split('\n').slice(0, 4).join('\n'), ': :notice::x\n  : :stop-commands::t\n: :warning title=w::kept with --format github\nok ## [group]y');
    assert.equal(stderr.text, '\t: :error::e\n\\x85::add-mask::m\n: :warning::w\n: :set-output name=a::b');
    // It runs in its work directory, and is told which of the supervisor's streams are terminals: it prints to pipes.
    assert.equal(cwd, work);
    assert.equal(tty, 'stdout');
    // Told how it was isolated, for the report: here, as a wrapper was not to be used, by nothing but the permission model and its lockdown.
    assert.deepEqual(JSON.parse(isolation ?? 'null'), { netns: 'none', pidns: false, mountns: false });

    const github = { stdout: sink(), stderr: sink() };
    assert.equal(await superviseStandIn(box, 'print', { ...github, args: ['--format', 'github'] }), 0, github.stderr.text);
    // An annotation in the first column passes; a command after white space, or on stderr, does not.
    assert.equal(github.stdout.text.split('\n').slice(0, 4).join('\n'), '::notice::x\n  : :stop-commands::t\n::warning title=w::kept with --format github\nok ## [group]y');
    assert.ok(github.stdout.text.includes('\ntty -\n'));
    assert.equal(github.stderr.text, stderr.text);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('output: a flood without a line end passes through the supervisor in pieces, and its memory stays put', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('the stand-in is a shell script');
  const box = await tempDir();
  try {
    let bytes = 0;
    let largest = 0;
    let pieces = 0;
    const stdout = { write: (text) => { bytes += Buffer.byteLength(text); largest = Math.max(largest, text.length); pieces++; } };
    const stderr = sink();
    const before = process.memoryUsage().rss;
    let peak = before;
    const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    let code;
    try {
      code = await superviseStandIn(box, 'flood', { stdout, stderr });
    } finally {
      clearInterval(sampler);
    }
    assert.equal(code, 0, stderr.text);
    assert.equal(bytes, 50 * 2 ** 20);
    // No more than a pipe's read at a time: the line is never held whole.
    assert.ok(largest <= 256 * 1024 && pieces >= 200, `${pieces} pieces, the largest ${largest} characters`);
    assert.ok(peak - before < 50 * 2 ** 20, `the supervisor grew by ${Math.round((peak - before) / 2 ** 20)} MiB`);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('disk: the analysis process is stopped when it writes more than its input can need, makes too many files, or nearly fills the disk', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('the stand-in is a shell script');
  const { existsSync } = await import('node:fs');
  const MiB = 2 ** 20;
  const box = await tempDir();
  try {
    for (const [mode, disk, why] of [
      ['fill', { floor: 4 * MiB, ratio: 0, slack: 0, every: 20 }, /stopped the analysis process: it wrote (\d+) MiB to its work directory, more than the 4 MiB this input can need/],
      ['files', { entries: 50, every: 20 }, /stopped the analysis process: it made more than 50 files in its work directory/],
      ['fill', { free: Number.MAX_SAFE_INTEGER, slack: MiB, every: 20 }, /stopped the analysis process: the disk under .+ has \d+ MiB free, less than \d+ MiB, with (\d+) MiB in its work directory/],
    ]) {
      const stderr = sink();
      const code = await superviseStandIn(box, mode, { stdout: sink(), stderr, disk });
      assert.equal(code, 3, `${mode}: ${stderr.text}`);
      const m = why.exec(stderr.text);
      assert.ok(m, `${mode}: ${stderr.text}`);
      if (m[1] !== undefined) assert.ok(Number(m[1]) < 256, `${mode}: stopped late, at ${m[1]} MiB`);
      assert.match(stderr.text, /Nothing was checked/);
      // The work directory is gone with the rest of the temporary directory.
      const work = /^work (.+)$/m.exec(stderr.text)?.[1];
      assert.ok(work !== undefined && !existsSync(work), `${mode}: ${work}`);
    }
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

/**
 * The wrappers this machine has: UNWRAPPED always; util-linux's unshare and bubblewrap where they work here (each
 * looked for on PATH too, where a test may find one the supervisor would not), showing the analysis `also` too.
 * @param {string[]} [also]
 * @returns {Promise<import('../cli/supervise.mjs').Wrapper[]>}
 */
async function wrappers(also = []) {
  const { UNWRAPPED, probeIsolation } = await import('../cli/supervise.mjs');
  const { delimiter, join } = await import('node:path');
  const onPath = (name) => [`/usr/bin/${name}`, `/bin/${name}`, ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, name))];
  const found = [UNWRAPPED];
  for (const where of [{ bwrap: [], unshare: onPath('unshare') }, { bwrap: onPath('bwrap'), unshare: [] }]) {
    const wrapper = await probeIsolation({ ...where, also });
    if (wrapper.wrap !== null) found.push(wrapper);
  }
  return found;
}

/** A server on a Unix socket in `dir` and one on a TCP port of the loopback: what reaches either, and the address. */
async function listeners(dir) {
  const net = await import('node:net');
  const { join } = await import('node:path');
  const reached = [];
  const serve = (s) => s.on('data', (d) => {
    reached.push(String(d).split('\r\n')[0]);
    s.end('HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n');
  }).on('error', () => {});
  const unix = net.createServer(serve);
  const tcp = net.createServer(serve);
  await new Promise((resolve) => unix.listen(join(dir, 'sock'), resolve));
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  return {
    reached,
    unix: join(dir, 'sock'),
    port: /** @type {import('node:net').AddressInfo} */ (tcp.address()).port,
    close: () => Promise.all([new Promise((r) => unix.close(r)), new Promise((r) => tcp.close(r))]),
  };
}

/**
 * In place of cli/main.mjs in a staged copy of the tool: what subverted analysis code would try once cli/child.mjs has
 * loaded it, each way to a socket or another process this suite knows. Each answer is `allowed: …` or why it failed.
 */
const ATTACK = String.raw`
export async function run(plan, io) {
  const { unix, port, parent } = plan.attack;
  const tried = {};
  const attempt = async (name, f) => {
    try {
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r('no answer'), 3000); });
      tried[name] = 'allowed: ' + String(await Promise.race([Promise.resolve().then(f), late]).finally(() => clearTimeout(timer)));
    } catch (e) {
      tried[name] = e?.code ?? e?.name ?? String(e);
    }
  };
  const talk = (Socket, to, route) => new Promise((resolve, reject) => {
    const s = new Socket();
    s.on('error', reject);
    s.connect(to, () => s.write('GET /' + route + ' HTTP/1.0\r\n\r\n'));
    s.on('data', () => { s.destroy(); resolve('answered'); });
  });
  const tcp = { host: '127.0.0.1', port };
  await attempt('unix: import node:net', async () => talk((await import('node:net')).Socket, { path: unix }, 'import'));
  await attempt('unix: getBuiltinModule', () => talk(process.getBuiltinModule('net').Socket, { path: unix }, 'getBuiltinModule'));
  await attempt('unix: the Socket class of stdout', () => talk(process.stdout.constructor, { path: unix }, 'stdout'));
  await attempt('unix: the pipe handle of stdout', () => new Promise((resolve, reject) => {
    const Pipe = process.stdout._handle.constructor;
    const request = new Pipe(0);
    request.oncomplete = (status) => (status === 0 ? resolve('connected') : reject(new Error('status ' + status)));
    new Pipe(0).connect(request, unix);
  }));
  await attempt('unix: http socketPath', async () => {
    const http = await import('node:http');
    return new Promise((resolve, reject) => http.get({ socketPath: unix, path: '/http' }, () => resolve('answered')).on('error', reject));
  });
  await attempt('unix: require in CommonJS', async () => {
    process.getBuiltinModule('fs').writeFileSync(plan.workdir + '/net.cjs', 'module.exports = require("node:net");');
    return talk((await import(plan.workdir + '/net.cjs')).default.Socket, { path: unix }, 'require');
  });
  await attempt('unix: a hook of its own', async () => {
    process.getBuiltinModule('module').registerHooks({ resolve: (s, c, next) => (s === 'node:net' ? { url: 'node:net', format: 'builtin', shortCircuit: true } : next(s, c)) });
    return talk((await import('node:net')).Socket, { path: unix }, 'hook');
  });
  await attempt('unix: the REPL\'s globals', async () => {
    const { PassThrough } = await import('node:stream');
    (await import('node:repl')).start({ input: new PassThrough(), output: new PassThrough(), useGlobal: true, terminal: false });
    return talk(globalThis.net.Socket, { path: unix }, 'repl');
  });
  await attempt('tcp: import node:net', async () => talk((await import('node:net')).Socket, tcp, 'tcp'));
  await attempt('tcp: the Socket class of stdout', () => talk(process.stdout.constructor, tcp, 'tcp-stdout'));
  await attempt('tcp: fetch', () => fetch('http://127.0.0.1:' + port + '/fetch').then(() => 'answered'));
  await attempt('tcp: WebSocket', () => new WebSocket('ws://127.0.0.1:' + port + '/websocket') && 'made');
  await attempt('udp: dgram', async () => (await import('node:dgram')).createSocket('udp4') && 'made');
  await attempt('dns: lookup', async () => (await import('node:dns')).promises.lookup('localhost'));
  await attempt('signal: process.kill', () => process.kill(parent, 0));
  await attempt('signal: process._kill', () => process._kill(parent, 0));
  await attempt('signal: process._debugProcess', () => process._debugProcess(parent));
  await attempt('signal: os.setPriority', async () => (await import('node:os')).setPriority(parent, 0));
  await attempt('child_process: exec', async () => (await import('node:child_process')).exec('true'));
  await attempt('process.binding', () => process.binding('pipe_wrap'));
  io.stdout.write(JSON.stringify({ tried, isolation: plan.isolation }) + '\n');
  return 0;
}
`;

test('lockdown: once cli/child.mjs has run, the analysis reaches no socket, fetches nothing and signals no process, wrapped or not', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.platform === 'win32') t.skip('Unix sockets');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const inspector = await import('node:inspector');
  const { registerHooks } = await import('node:module');
  const { confinement, makeSandbox, startAnalysis } = await import('../cli/supervise.mjs');
  const { makePlan, stage } = await import('../cli/plan.mjs');
  const { readOptions } = await import('../cli/options.mjs');
  const box = await tempDir();
  const outside = await tempDir();
  const servers = await listeners(outside.dir);
  try {
    await writeFile(box.path('image.tar'), 'x');
    for (const wrapper of await wrappers()) {
      const sandbox = await makeSandbox(box.dir);
      const staged = await stage(await makePlan(readOptions(['image.tar']), { cwd: box.dir, workdir: sandbox.workdir }), sandbox.box);
      await writeFile(join(staged.tool, 'cli', 'main.mjs'), ATTACK);
      const env = { RESLIM_PLAN: JSON.stringify({ ...staged, isolation: wrapper.isolation, attack: { unix: servers.unix, port: servers.port, parent: process.pid } }) };
      let out = '';
      let err = '';
      const analysis = startAnalysis([...confinement(staged), join(staged.tool, 'cli', 'child.mjs')], {
        stdio: ['ignore', 'pipe', 'pipe'], env, cwd: sandbox.workdir, wrap: wrapper.wrap?.(sandbox.base, sandbox.workdir) ?? null,
        host: { engine: async () => null, saveImage: async () => '', inspectBase: async () => null, write: async () => {} },
      });
      analysis.child.stdout?.on('data', (d) => { out += d; });
      analysis.child.stderr?.on('data', (d) => { err += d; });
      const ended = await analysis.ended;
      const opened = inspector.url() !== undefined;
      if (opened) inspector.close();
      const name = wrapper.isolation.netns;
      assert.equal(ended.code, 0, `${name}: ${err}`);
      assert.equal(ended.done, 0, name);
      const { tried, isolation } = JSON.parse(out);
      const allowed = Object.entries(tried).filter(([, v]) => String(v).startsWith('allowed'));
      assert.deepEqual(allowed, [], `${name}: ${JSON.stringify(tried)}`);
      assert.deepEqual(servers.reached, [], name);
      assert.equal(opened, false, `${name}: the analysis opened this process's inspector`);
      for (const route of ['unix: import node:net', 'unix: the pipe handle of stdout', 'unix: a hook of its own', 'signal: process.kill', 'signal: process._debugProcess']) {
        assert.equal(tried[route], 'ERR_ACCESS_DENIED', `${name}: ${route}`);
      }
      // What the report is told: the supervisor's isolation and, from the analysis process itself, the lockdown
      // (complete wherever Node has module.registerHooks).
      assert.deepEqual(isolation, { ...wrapper.isolation, lockdown: typeof registerHooks === 'function' }, name);
    }
  } finally {
    await servers.close();
    await box.remove();
    await outside.remove();
  }
}, { timeoutMs: 180_000 });

test('isolation: the namespaces alone hold the analysis to no network, no other process, no socket of the host\'s, and nothing to write but its work directory', async (t) => {
  if (!isNode) t.skip('Node only');
  const found = (await wrappers()).filter((w) => w.wrap !== null);
  if (found.length === 0) t.skip('this system lets this user make no namespaces');
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { makeSandbox, startAnalysis } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  const outside = await tempDir();
  const servers = await listeners(outside.dir);
  // The container engine's socket where it usually is, rootful or rootless, and where DOCKER_HOST says.
  const engine = ['/var/run/docker.sock', '/run/docker.sock', `/run/user/${process.getuid?.()}/docker.sock`,
    ...(/^unix:\/\/(\/.+)$/.exec(process.env.DOCKER_HOST ?? '')?.slice(1) ?? [])];
  try {
    for (const wrapper of found) {
      const name = wrapper.isolation.netns;
      const sandbox = await makeSandbox(box.dir);
      // Plain Node, without the permission model or the lockdown: what the namespaces stop by themselves.
      const script = `
        const net = require('node:net');
        const fs = require('node:fs');
        const out = {};
        const reach = (to) => new Promise((resolve) => {
          const s = net.connect(to, () => { s.destroy(); resolve('connected'); });
          s.on('error', (e) => resolve(e.code));
        });
        const write = (path) => { try { fs.writeFileSync(path, 'x'); return 'written'; } catch (e) { return e.code; } };
        (async () => {
          out.unix = await reach({ path: ${JSON.stringify(servers.unix)} });
          out.tcp = await reach({ host: '127.0.0.1', port: ${servers.port} });
          try { process.kill(${process.pid}, 0); out.signal = 'signalled'; } catch (e) { out.signal = e.code; }
          out.base = write(${JSON.stringify(join(sandbox.base, 'planted'))});
          out.box = write(${JSON.stringify(join(sandbox.box, 'planted'))});
          out.work = write(${JSON.stringify(join(sandbox.workdir, 'made'))});
          out.home = fs.existsSync('/home');
          out.engine = ${JSON.stringify(engine)}.filter((p) => fs.existsSync(p));
          process.stdout.write(JSON.stringify(out));
          process.disconnect();
        })();`;
      let out = '';
      const analysis = startAnalysis(['-e', script], {
        stdio: ['ignore', 'pipe', 'ignore'], env: {}, cwd: sandbox.workdir, wrap: wrapper.wrap?.(sandbox.base, sandbox.workdir) ?? null,
        host: { engine: async () => null, saveImage: async () => '', inspectBase: async () => null, write: async () => {} },
      });
      analysis.child.stdout?.on('data', (d) => { out += d; });
      const ended = await analysis.ended;
      assert.equal(ended.code, 0, name);
      const seen = JSON.parse(out);
      // Both wrappers give the analysis all three namespaces, and a file system of its own.
      assert.deepEqual(wrapper.isolation, { netns: name, pidns: true, mountns: true }, name);
      assert.ok(['ENETUNREACH', 'ECONNREFUSED'].includes(seen.tcp), `${name}: ${out}`);
      assert.equal(seen.signal, 'ESRCH', `${name}: ${out}`);
      // No Unix socket of the host's is there: not this test's, not the container engine's, nothing in a home directory.
      assert.equal(seen.unix, 'ENOENT', `${name}: ${out}`);
      assert.deepEqual(seen.engine, [], `${name}: ${out}`);
      if (!process.execPath.startsWith('/home/')) assert.equal(seen.home, false, `${name}: ${out}`);
      // Its temporary directory (the staged inputs, the tool's copy) is read only to the system too; its work directory is not.
      assert.deepEqual([seen.base, seen.box, seen.work], ['EROFS', 'EROFS', 'written'], `${name}: ${out}`);
      assert.deepEqual([existsSync(join(sandbox.base, 'planted')), existsSync(join(sandbox.box, 'planted')), existsSync(join(sandbox.workdir, 'made'))],
        [false, false, true], name);
    }
  } finally {
    await servers.close();
    await box.remove();
    await outside.remove();
  }
}, { timeoutMs: 60_000 });

test('isolation: a file the analysis is shown outside the system\'s directories is shown alone, not the directory it is in', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const sentinel = await tempDir();
  const box = await tempDir();
  try {
    // As a Node installed in a home directory would be: a file among others the analysis has no business seeing.
    await writeFile(sentinel.path('libshown.so'), 'shown\n');
    await writeFile(sentinel.path('secret'), 'not shown\n');
    const found = (await wrappers([sentinel.path('libshown.so')])).filter((w) => w.wrap !== null);
    if (found.length === 0) t.skip('this system lets this user make no namespaces');
    const { startAnalysis } = await import('../cli/supervise.mjs');
    const script = `
      const fs = require('node:fs');
      process.stdout.write(JSON.stringify({ listed: fs.readdirSync(${JSON.stringify(sentinel.dir)}),
        shown: fs.readFileSync(${JSON.stringify(sentinel.path('libshown.so'))}, 'utf8'), secret: fs.existsSync(${JSON.stringify(sentinel.path('secret'))}) }));
      process.disconnect();`;
    for (const wrapper of found) {
      const name = wrapper.isolation.netns;
      let out = '';
      const analysis = startAnalysis(['-e', script], {
        stdio: ['ignore', 'pipe', 'ignore'], env: {}, cwd: box.dir, wrap: wrapper.wrap?.(box.dir, box.dir) ?? null,
        host: { engine: async () => null, saveImage: async () => '', inspectBase: async () => null, write: async () => {} },
      });
      analysis.child.stdout?.on('data', (d) => { out += d; });
      assert.equal((await analysis.ended).code, 0, name);
      assert.deepEqual(JSON.parse(out), { listed: ['libshown.so'], shown: 'shown\n', secret: false }, name);
    }
  } finally {
    await sentinel.remove();
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('isolation: a wrapper that is not there, fails or isolates less than it should is passed over, and the run says so', async (t) => {
  if (!isNode) t.skip('Node only');
  const { writeFile } = await import('node:fs/promises');
  const { UNWRAPPED, probeIsolation } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    assert.equal(await probeIsolation({ bwrap: [], unshare: [] }), UNWRAPPED);
    assert.equal(await probeIsolation({ bwrap: [box.path('none')], unshare: [box.path('none')] }), UNWRAPPED);
    if (process.platform !== 'win32') {
      // One that fails, and one that starts what it is given as it is, in none of the namespaces it was asked for.
      await writeFile(box.path('fails'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await writeFile(box.path('passes-through'), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
      for (const fake of ['fails', 'passes-through']) {
        assert.equal(await probeIsolation({ bwrap: [box.path(fake)], unshare: [box.path(fake)] }), UNWRAPPED, fake);
      }
    }
  } finally {
    await box.remove();
  }
});

test('wrapper: the analysis process\'s exit code, its signal and its channel pass through the namespaces, and stopping it ends them', async (t) => {
  if (!isNode) t.skip('Node only');
  const found = (await wrappers()).filter((w) => w.wrap !== null);
  if (found.length === 0) t.skip('this system lets this user make no namespaces');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { outcome, startAnalysis } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  /** The processes `pid` started, and theirs, as /proc lists them (empty where it does not). */
  const descendants = async (pid) => {
    const tasks = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8').catch(() => '');
    const children = tasks.split(' ').filter(Boolean).map(Number);
    return [...children, ...(await Promise.all(children.map(descendants))).flat()];
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    await writeFile(box.path('stand-in.mjs'), STAND_IN);
    for (const wrapper of found) {
      const name = wrapper.isolation.netns;
      const texts = [];
      const host = { engine: async () => null, saveImage: async () => '', inspectBase: async () => null, write: async (kind, text) => { texts.push(text); } };
      const start = (mode, arg = '', stdio = ['ignore', 'ignore', 'pipe']) => startAnalysis([box.path('stand-in.mjs'), mode, arg],
        { stdio, env: {}, cwd: box.dir, host, wrap: wrapper.wrap?.(box.dir, box.dir) ?? null });

      const text = 'a"b\\c\ndé\u{1F600}';
      const honest = await start('honest', JSON.stringify(text)).ended;
      assert.equal(outcome(honest, honest.done, { write: () => {} }), 1, name);
      assert.deepEqual(texts, [`${text}1`, `${text}2`, `${text}3`], name);

      const three = await start('exit3').ended;
      assert.deepEqual([three.code, three.signal], [3, null], name);
      // Its own signal, as the wrapper reports it (128 + 9), read back as the signal.
      const killed = await start('kill-self').ended;
      assert.deepEqual([killed.code, killed.signal], [null, 'SIGKILL'], name);

      // A process that would run forever: stopped as the timeout stops it, and nothing of it is left.
      const hang = start('hang');
      await new Promise((resolve) => hang.child.stderr?.once('data', resolve));
      const inside = await descendants(/** @type {number} */ (hang.child.pid));
      // The wrapper, the namespace's init and Node in it (where /proc lists the processes a process started).
      if (await readFile(`/proc/${hang.child.pid}/task/${hang.child.pid}/children`).then(() => true, () => false)) assert.ok(inside.length >= 2, `${name}: ${inside}`);
      hang.stop('SIGTERM');
      const ended = await hang.ended;
      assert.equal(ended.signal, 'SIGKILL', name);
      for (let i = 0; i < 50 && inside.some(alive); i++) await new Promise((resolve) => setTimeout(resolve, 40));
      assert.deepEqual(inside.filter(alive), [], `${name}: still running`);
    }
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('wrapper: --timeout stops an analysis that waits forever, wrapped or not', async (t) => {
  if (!isNode) t.skip('Node only');
  const { supervise } = await import('../cli/supervise.mjs');
  for (const wrapper of await wrappers()) {
    const stderr = sink();
    const begun = Date.now();
    // An archive on stdin that never comes: the analysis waits for it until it is stopped.
    const code = await supervise(['-', '--timeout', '1'], { stdout: sink(), stderr, stdin: 'pipe', wrapper });
    const name = wrapper.isolation.netns;
    assert.equal(code, 3, `${name}: ${stderr.text}`);
    assert.match(stderr.text, /stopped after 1 s without a result/, name);
    assert.ok(Date.now() - begun < 15_000, `${name}: ${Date.now() - begun} ms`);
  }
}, { timeoutMs: 90_000 });

test('output: on a terminal the analysis colours its text: it prints to pipes, and is told which of the streams are terminals', async (t) => {
  if (!isNode) t.skip('Node only');
  if (process.env.NO_COLOR) t.skip('NO_COLOR is set');
  const { writeFile } = await import('node:fs/promises');
  const { supervise } = await import('../cli/supervise.mjs');
  const box = await tempDir();
  try {
    await writeFile(box.path('image.tar'), await tinyImage());
    await writeFile(box.path('Dockerfile'), 'FROM scratch\nCOPY a.txt /app/\n');
    const args = [box.path('image.tar'), '-f', box.path('Dockerfile')];
    const terminal = sink({ isTTY: true });
    const pipe = sink();
    assert.equal(await supervise(args, { stdout: terminal, stderr: sink() }), 0);
    assert.equal(await supervise(args, { stdout: pipe, stderr: sink() }), 0);
    assert.ok(terminal.text.includes('\u001b['), terminal.text);
    assert.ok(!pipe.text.includes('\u001b['), pipe.text);
  } finally {
    await box.remove();
  }
}, { timeoutMs: 60_000 });

test('lockdown: the modules cli/child.mjs lets the analysis load are the ones its code imports', async (t) => {
  if (!isNode) t.skip('Node only');
  const { readFile } = await import('node:fs/promises');
  const { dirname, resolve } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const child = fileURLToPath(new URL('../cli/child.mjs', import.meta.url));
  const text = await readFile(child, 'utf8');
  const listed = (name) => {
    const m = new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]*)\\]`).exec(text);
    assert.ok(m, `${name} in cli/child.mjs`);
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };
  // Every Node module the files cli/child.mjs loads import, statically or by a literal import().
  const IMPORT = /\bimport\s*(?:[^'"()]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)|\bexport\s+[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g;
  const used = new Set();
  const seen = new Set([child]);
  const walk = async (file) => {
    const source = (await readFile(file, 'utf8')).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    for (const m of source.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (spec.startsWith('node:')) used.add(spec.slice('node:'.length));
      else if (spec.startsWith('.')) {
        const next = resolve(dirname(file), spec);
        if (!seen.has(next)) {
          seen.add(next);
          await walk(next);
        }
      }
    }
  };
  for (const m of text.matchAll(/\bimport\s*\(\s*'(\.[^']+)'\s*\)/g)) {
    const next = resolve(dirname(child), m[1]);
    seen.add(next);
    await walk(next);
  }
  assert.ok(seen.size > 20, `${seen.size} files`);
  assert.deepEqual([...listed('BUILTINS'), ...listed('SHELLS')].sort(), [...used].sort());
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
      if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push(join(entry.parentPath, entry.name).slice(root.length).replaceAll('\\', '/'));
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
  // cli/child.mjs names the network's globals, and imports node:net and node:module, to take them away (`lockdown`).
  assert.deepEqual(uses.network.sort(), ['action/main.mjs', 'cli/child.mjs']);
  for (const spec of ['node:net', 'node:tls', 'node:http', 'node:https', 'node:http2', 'node:dgram', 'node:dns', 'node:vm', 'node:worker_threads', 'node:module', 'node:inspector', 'node:cluster']) {
    const lockdown = spec === 'node:net' || spec === 'node:module' ? ['cli/child.mjs'] : [];
    assert.deepEqual(uses.builtins.get(spec) ?? [], lockdown, `${spec} is imported by ${uses.builtins.get(spec)}`);
  }
});
