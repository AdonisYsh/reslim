// base-inspect.js — base image `docker inspect` JSON → BaseImageRef (CONTRACTS §2.3, §6 step 6).
//
// parseBaseInspect(text) accepts the output of `docker inspect <image>` /
// `docker image inspect <image>`: a JSON array holding one object, or that
// bare object. Only `.Id`, `.RepoTags`, `.RootFS.Layers` (the diff IDs, in
// order) and `.Config.Shell` are read; no sizes are. `historyCount` is not in
// an inspect: the pipeline sets it when the caller knows it (`docker history`). `.RootFS.Type` must be 'layers'.
//
// Throws BASE_INSPECT_INVALID (§7) when the input is not a string, is not JSON,
// is not an array of exactly one object or a bare object, lacks `.RootFS`, has a
// `.RootFS.Type` other than 'layers', or has a `.RootFS.Layers` that is not an
// array of strings. No warnings are produced today (`warnings` is always []).

import { EngineError, ErrorCode } from './errors.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {string} text
 * @returns {import('./types.js').BaseImageRef}
 */
export function parseBaseInspect(text) {
  const fail = (message, details) => { throw new EngineError(ErrorCode.BASE_INSPECT_INVALID, message, details); };
  if (typeof text !== 'string') fail('base image inspect must be given as text', { type: typeof text });
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return fail(`base image inspect is not valid JSON: ${e.message}`);
  }
  let o = raw;
  if (Array.isArray(raw)) {
    if (raw.length !== 1) fail(`base image inspect array must hold exactly one image, found ${raw.length}`, { count: raw.length });
    o = raw[0];
  }
  if (!isObject(o)) fail('base image inspect must be an object or an array of one object');
  if (!isObject(o.RootFS)) fail('base image inspect has no RootFS object');
  if (o.RootFS.Type !== 'layers') fail(`base image RootFS.Type is ${JSON.stringify(o.RootFS.Type)}, expected "layers"`, { type: o.RootFS.Type ?? null });
  const layers = o.RootFS.Layers;
  if (!Array.isArray(layers) || layers.some((d) => typeof d !== 'string')) fail('base image RootFS.Layers must be an array of diff ID strings');
  return {
    id: typeof o.Id === 'string' ? o.Id : null,
    repoTags: Array.isArray(o.RepoTags) ? o.RepoTags.filter((t) => typeof t === 'string') : [],
    diffIds: layers.slice(),
    shell: isObject(o.Config) && Array.isArray(o.Config.Shell) && o.Config.Shell.length > 0
      && o.Config.Shell.every((w) => typeof w === 'string') ? o.Config.Shell.slice() : null,
    historyCount: null,
    warnings: [],
  };
}
