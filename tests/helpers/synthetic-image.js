// synthetic-image.js — small ImageIndex / DockerfileModel / Alignment /
// PackageInventory builders for the test-vector shorthand (tests/vectors/), shared by
// the attribute, packages and junk tests.

import { assignOwnership } from '../../engine/packages.js';

/**
 * files[i] = [layer, path, type, size, mtime = 0, linkTarget = null]
 * @param {{ layers: number, files: any[][], config?: { workingDir?: string|null, env?: string[] },
 *           dpkgSummaries?: object[], elf?: Object<number, object> }} v
 */
export function buildIndex(v) {
  const ordinals = new Array(v.layers).fill(0);
  const files = v.files.map((row, i) => {
    const [layer, path, type, size, mtime = 0, linkTarget = null] = row;
    return {
      layer, ordinal: ordinals[layer]++, path, type, size, mode: 420, uid: 0, gid: 0, mtime, linkTarget, hash: null,
      elf: v.elf?.[i] ?? null,
    };
  });
  for (let i = 1; i < files.length; i++) {
    if (files[i].layer < files[i - 1].layer) throw new Error('synthetic files must be in layer order');
  }
  const layers = [];
  for (let k = 0; k < v.layers; k++) {
    const fileStart = files.findIndex((f) => f.layer >= k);
    const start = fileStart < 0 ? files.length : fileStart;
    let end = start;
    while (end < files.length && files[end].layer === k) end++;
    const contentBytes = files.slice(start, end).filter((f) => f.type === 'file').reduce((s, f) => s + f.size, 0);
    layers.push({
      index: k, diffId: `sha256:L${k}`, blobDigest: null, blobPath: '', blobOffset: 0, blobLength: 0,
      compression: 'none', tarBytes: 0, contentBytes, fileStart: start, fileEnd: end, history: k,
      sizePrecision: 'exact', sizeSource: 'layer-tar',
    });
  }
  return {
    schemaVersion: 1, sourceKind: 'tar', layout: 'oci', imageId: null, repoTags: [], architecture: 'amd64', os: 'linux',
    layers,
    history: layers.map((l) => ({ index: l.index, created: null, createdBy: '', emptyLayer: false, comment: null, layer: l.index })),
    files,
    captured: [],
    dpkgSummaries: v.dpkgSummaries ?? [],
    config: { cmd: null, entrypoint: null, workingDir: v.config?.workingDir ?? null, user: null, env: v.config?.env ?? [] },
    warnings: [],
  };
}

const LAYER_KEYWORDS = new Set(['RUN', 'COPY', 'ADD', 'WORKDIR']);

/** rows[i] = [index, keyword, line, args, commands|null]; one final stage. */
export function buildModel(rows) {
  const instructions = rows.map(([index, keyword, line, args, commands], i) => {
    if (index !== i) throw new Error(`instruction ${i} has index ${index}`);
    return {
      index, stage: 0, keyword, raw: `${keyword} ${args}`, args, flags: {}, heredocs: [],
      form: ['RUN', 'CMD', 'ENTRYPOINT'].includes(keyword) ? 'shell' : null,
      argv: null,
      commands: keyword === 'RUN' && Array.isArray(commands)
        ? commands.map((text, k) => ({ index: k, text, joiner: k === 0 ? null : '&&', program: text.split(/\s+/)[0] }))
        : null,
      shell: ['/bin/sh', '-c'], lineStart: line, lineEnd: line, producesLayer: LAYER_KEYWORDS.has(keyword),
    };
  });
  const from = instructions[0];
  return {
    text: rows.map(([, keyword, , args]) => `${keyword} ${args}`).join('\n'),
    lineCount: rows.length,
    stages: [{
      index: 0, name: null,
      from: { raw: from.args, rawLine: from.raw, image: from.args, tag: null, digest: null, stageRef: null, platform: null },
      instructions: instructions.map((x) => x.index), lineStart: from.lineStart, lineEnd: instructions.at(-1).lineEnd, isFinal: true,
    }],
    instructions,
    escapeChar: null,
    issues: [],
  };
}

/** pairs = [[layer, instruction]] (normalized); layers below base are base; others none. */
export function buildAlignment(layers, { base = null, status = 'aligned', pairs = [] } = {}) {
  const byLayer = new Map(pairs);
  return {
    status,
    baseHistoryCount: base,
    baseLayerCount: base,
    baseBoundaryMethod: base === null ? 'none' : 'diff-id-prefix',
    finalStage: 0,
    pairs: Array.from({ length: layers }, (_, k) => {
      if (base !== null && k < base) return { history: k, instruction: null, layer: k, confidence: 'base', method: 'diff-id-prefix', note: null };
      if (byLayer.has(k)) return { history: k, instruction: byLayer.get(k), layer: k, confidence: 'normalized', method: 'normalized', note: null };
      return { history: k, instruction: null, layer: k, confidence: 'none', method: 'none', note: null };
    }),
    unmatchedInstructions: [],
    builder: 'buildkit',
    warnings: [],
  };
}

/** `dpkg:name[:arch]`, `apk:name`, `pip:name@location`, `npm:[@scope/]name@location`. */
export function parsePackageId(id) {
  const colon = id.indexOf(':');
  const manager = id.slice(0, colon);
  const rest = id.slice(colon + 1);
  if (manager === 'dpkg') {
    const [name, arch = null] = rest.split(':');
    return { manager, name, arch, location: null };
  }
  if (manager === 'apk') return { manager, name: rest, arch: null, location: null };
  const at = rest.indexOf('@', 1);
  return { manager, name: rest.slice(0, at), arch: null, location: rest.slice(at + 1) };
}

/**
 * packages[i] = { id, paths, changedLayers, removedLayer, depends, recommends, provides, versions: [[layer, version]], dev, version }
 * events[i] = { changeLayer, commandLine, install: [[name, version, automatic]], upgrade: [[name, from, to]], remove: [[name, version]] }
 */
export function buildPackages(index, fs, packages = [], events = []) {
  const drafts = packages.map((p) => {
    const { manager, name, arch, location } = parsePackageId(p.id);
    const changedLayers = p.changedLayers ?? [];
    return {
      pkg: {
        id: p.id, manager, name, version: p.version ?? null, arch, location, declaredBytes: null, measuredBytes: 0,
        files: [], allFiles: [], firstLayer: changedLayers.length > 0 ? changedLayers[0] : null,
        firstLayerBasis: manager === 'dpkg' ? 'db-diff' : 'owned-files', removedLayer: p.removedLayer ?? null,
        changedLayers, versions: (p.versions ?? []).map(([layer, version]) => ({ layer, version })),
        depends: p.depends ?? [], recommends: p.recommends ?? [], provides: p.provides ?? [],
        autoInstalled: null, dev: p.dev ?? null,
      },
      paths: p.paths ?? [],
      dbLayer: 0,
    };
  });
  const { packages: out, warnings } = assignOwnership(index, fs, drafts);
  const change = (kind) => (row) => {
    const [name, a, b, automatic] = row;
    const upgrade = kind === 'upgrade';
    return { kind, name, arch: 'amd64', version: upgrade ? b : a, fromVersion: upgrade ? a : null, automatic: kind === 'install' ? Boolean(b) : Boolean(automatic) };
  };
  const evs = events.map((e) => {
    const changes = [...(e.install ?? []).map(change('install')), ...(e.upgrade ?? []).map(change('upgrade')),
      ...(e.remove ?? []).map(change('remove'))];
    return {
      source: 'apt-history', layer: index.layers.length - 1, commandLine: e.commandLine, startDate: null,
      installed: changes.filter((c) => c.kind === 'install').map((c) => c.name),
      removed: changes.filter((c) => c.kind === 'remove').map((c) => c.name),
      upgraded: changes.filter((c) => c.kind === 'upgrade').map((c) => c.name),
      changeLayer: e.changeLayer ?? null,
      changes,
    };
  });
  return { packages: out, events: evs, warnings };
}
