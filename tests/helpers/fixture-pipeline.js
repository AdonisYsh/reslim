// fixture-pipeline.js — runs align → resolveFs → parsePackages → attribute →
// classifyJunk on a committed fixture, in Node and in the browser, with the
// captured package databases where fixtures/captured/<name>.json exists.

import { base64ToBytes, loadIndexDump, readText } from '../env.js';
import { align } from '../../engine/align.js';
import { attribute } from '../../engine/attribute.js';
import { parseBaseInspect } from '../../engine/base-inspect.js';
import { parseDockerfile } from '../../engine/dockerfile.js';
import { classifyJunk } from '../../engine/junk.js';
import { parsePackages } from '../../engine/packages.js';
import { resolveFs } from '../../engine/resolve-fs.js';

const DOCKERFILE = { 'a-legacy': 'a' };
const cache = new Map();

/** The fixture's index with its captured bytes (when committed) and its resolved filesystem. */
export async function loadImage(name) {
  const key = `image:${name}`;
  if (!cache.has(key)) {
    cache.set(key, (async () => {
      const index = await loadIndexDump(name);
      if (index === null) throw new Error(`fixtures/index/${name}.json is missing`);
      const capturedText = await readText(`fixtures/captured/${name}.json`);
      if (capturedText !== null) {
        index.captured = JSON.parse(capturedText).captured.map(({ bytesBase64, ...rest }) => ({ ...rest, bytes: base64ToBytes(bytesBase64) }));
      }
      const fs = resolveFs(index);
      const inspect = await readText(`fixtures/base-inspect/${name}.json`);
      return { index, fs, hasCaptured: capturedText !== null, baseRef: inspect === null ? null : parseBaseInspect(inspect) };
    })());
  }
  return cache.get(key);
}

/**
 * The whole chain. `dockerfile` replaces the committed Dockerfile text.
 * @returns {Promise<{ index, fs, model, alignment, packages, attribution, junk, hasCaptured }>}
 */
export async function runPipeline(name, { dockerfile = null } = {}) {
  const key = dockerfile === null ? `run:${name}` : null;
  if (key !== null && cache.has(key)) return cache.get(key);
  const promise = (async () => {
    const { index, fs, hasCaptured, baseRef } = await loadImage(name);
    const text = dockerfile ?? await readText(`fixtures/dockerfiles/${DOCKERFILE[name] ?? name}.Dockerfile`);
    const model = parseDockerfile(text);
    const alignment = align(index, model, baseRef);
    const packages = parsePackages(index, fs);
    const attribution = attribute({ index, fs, alignment, model, packages });
    const junk = classifyJunk({ index, fs, packages, attribution, model, alignment });
    return { index, fs, model, alignment, packages, attribution, junk, hasCaptured };
  })();
  if (key !== null) cache.set(key, promise);
  return promise;
}
