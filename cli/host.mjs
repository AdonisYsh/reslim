// host.mjs — the few things a run does outside its own inputs: start the
// container engine, and write the files the command line named.
//
// The analysis process (cli/child.mjs) has no permission for either. It asks
// the supervisor over the process channel, and the supervisor answers from its
// own plan: the engine, the image and every output path come from the command
// line, never from the request. A request can name a base image to inspect
// (the Dockerfile's FROM); it is checked against the reference grammar here.

import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { InputError, findEngine, inspectBase, isImageReference, saveImage, writeFileAtomic } from './acquire.mjs';

/**
 * @typedef {Object} Host
 * @property {() => Promise<string|null>} engine           the container engine in use, null when there is none
 * @property {() => Promise<string>} saveImage             saves the plan's image; the path of the archive
 * @property {(ref: string, platform?: string|null) => Promise<{ inspect: string, historyCount: number|null }|null>} inspectBase
 * @property {(kind: 'json'|'sarif'|'markdown'|'fix'|'dockerignore', text: string) => Promise<void>} write
 */

const KINDS = ['json', 'sarif', 'markdown', 'fix', 'dockerignore'];

/** @returns {Host} the operations, carried out in this process */
export function localHost(plan) {
  const o = plan.options;
  let engine;
  const host = {
    async engine() {
      if (engine === undefined) {
        engine = await findEngine(o.engine);
        if (o.engine !== undefined && engine === null) throw new InputError(`${o.engine} is not available`);
      }
      return engine;
    },
    async saveImage() {
      if (plan.image.kind !== 'ref') throw new InputError('this run has no image to save');
      const tarPath = join(plan.workdir, 'image.tar');
      await saveImage(await host.engine(), plan.image.ref, tarPath);
      return tarPath;
    },
    async inspectBase(ref, platform = null) {
      if (!isImageReference(ref)) return null;
      return inspectBase(await host.engine(), ref, { pull: Boolean(o['pull-base']), platform });
    },
    async write(kind, text) {
      if (typeof text !== 'string') throw new TypeError('text expected');
      if (kind === 'dockerignore') {
        if (plan.outputs.fix === null || plan.dockerignore === null) throw new InputError('this run does not write .dockerignore');
        await writeFileAtomic(plan.dockerignore, text);
        return;
      }
      const path = KINDS.includes(kind) ? plan.outputs[kind] : null;
      if (!path) throw new InputError(`this run has no ${kind} output`);
      if (kind === 'fix') await writeFileAtomic(path, text);
      else if (kind === 'markdown' && plan.outputs.markdownAppend) await appendFile(path, text);
      else await writeFile(path, text);
    },
  };
  return host;
}

const OPS = {
  engine: () => [],
  saveImage: () => [],
  inspectBase: ([ref, platform]) => (typeof ref === 'string' && ref.length <= 512 && (platform == null || (typeof platform === 'string' && platform.length <= 64))
    ? [ref, platform ?? null] : null),
  write: ([kind, text]) => (KINDS.includes(kind) && typeof text === 'string' ? [kind, text] : null),
};

/** Answers the analysis process's requests with `host`. Anything that is not a known request is refused. */
export function serve(child, host) {
  child.on('message', (m) => {
    const id = m?.id;
    const reply = (body) => {
      if (child.connected) child.send({ id, ...body }, () => {});
    };
    const args = Object.hasOwn(OPS, m?.op) && Array.isArray(m.args) ? OPS[m.op](m.args) : null;
    if (!Number.isInteger(id) || args === null) {
      reply({ ok: false, message: 'request refused' });
      return;
    }
    host[m.op](...args).then(
      (value) => reply({ ok: true, value: value ?? null }),
      (e) => reply({ ok: false, input: e instanceof InputError, message: String(e?.message ?? e) }),
    );
  });
}

/** @returns {Host} the operations, asked of the supervisor over the process channel */
export function remoteHost() {
  const waiting = new Map();
  let next = 1;
  process.on('message', (m) => {
    const w = waiting.get(m?.id);
    if (!w) return;
    waiting.delete(m.id);
    if (waiting.size === 0) process.channel?.unref();
    if (m.ok) w.resolve(m.value);
    else w.reject(m.input ? new InputError(m.message) : new Error(m.message));
  });
  // The channel alone must not keep the process alive once the work is done.
  process.channel?.unref();
  const ask = (op) => (...args) => new Promise((resolve, reject) => {
    const id = next++;
    waiting.set(id, { resolve, reject });
    process.channel?.ref();
    process.send({ id, op, args }, (e) => {
      if (e) {
        waiting.delete(id);
        reject(e);
      }
    });
  });
  return { engine: ask('engine'), saveImage: ask('saveImage'), inspectBase: ask('inspectBase'), write: ask('write') };
}
