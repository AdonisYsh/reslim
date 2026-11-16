#!/usr/bin/env node
// The command. The work runs in a child process under a time limit; see cli/supervise.mjs.

const major = Number(process.versions.node.split('.')[0]);
if (!(major >= 22)) {
  process.stderr.write(`reslim: Node 22 or newer is required (this is ${process.versions.node}).\n`);
  process.exit(2);
}

try {
  const { supervise } = await import('../cli/supervise.mjs');
  process.exitCode = await supervise(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`reslim: internal error\n${error?.stack ?? error}\n`);
  process.exitCode = 3;
}
