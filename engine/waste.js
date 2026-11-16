// waste.js — ImageIndex + ResolvedFs (+ Alignment) → WasteFinding[]; hash candidates
// (CONTRACTS §2.5, WASTE-SPEC.md §2–§4; WASTE-SPEC wins where it is stricter).
//
// Members are the hidden entries of type `file` or `hardlink`. Each member
// gets a kind and proof from how it was hidden (WASTE-SPEC §3):
//   whiteout                 → deleted / n/a
//   opaque                   → opaque / n/a
//   parent-hidden, type-change → overwritten / n/a
//   overwrite, both `file`, same size → the hash table below
//   overwrite, otherwise     → overwritten / n/a
// Same path, both `file`, same size; the rows are applied top to bottom:
//   both complete, equal, any of mode/uid/gid/mtime differs → modified-copy / hash
//   both complete, equal, all four equal                    → overwritten / n/a
//   both complete, different                                → overwritten / n/a
//   both hashed, either partial                             → overwritten / n/a
//   otherwise (one or both without a hash), mode/uid/gid differ → modified-copy / unproven
//   otherwise                                               → overwritten / n/a
// A hash is complete when it starts with 'sha256c4:' and partial when it
// starts with 'sha256c4p1:'. Only the prefix and string equality are used; any
// other value counts as no usable hash, like null.
//
// Bytes (WASTE-SPEC §2): a member outside every hard-link group contributes
// its size (0 for a hardlink). A group's bytes (its target's size) go to one
// member only, and only when every member is hidden: the member hidden last
// (greatest hiddenInLayer, tie → greatest entry index). Every other member
// contributes 0.
//
// One finding per (kind, proof, storedIn, hiddenBy), even at 0 bytes, ordered
// by (storedIn, hiddenBy, kind deleted<opaque<overwritten<modified-copy,
// proof n/a<hash<unproven); ids W1, W2, … follow that order. Scope comes from
// Alignment.baseLayerCount alone. Instructions come from the Alignment pair of
// each layer, and are null unless that pair is normalized or positional and
// the status is neither mismatch nor no-dockerfile.
//
// No warnings: BASE_BOUNDARY_UNKNOWN is already reported by align. Pure.

const KIND_RANK = { deleted: 0, opaque: 1, overwritten: 2, 'modified-copy': 3 };
const PROOF_RANK = { 'n/a': 0, hash: 1, unproven: 2 };
const COMPLETE = 'sha256c4:';
const PARTIAL = 'sha256c4p1:';

/**
 * Every `file` entry that shares (path, size) with a `file` entry in a
 * different layer, ascending. `fs` is part of the contract signature; the
 * rule does not depend on visibility.
 * @param {import('./types.js').ImageIndex} index
 * @param {import('./types.js').ResolvedFs} fs
 * @returns {number[]}
 */
export function hashCandidates(index, fs) {
  const groups = new Map();
  index.files.forEach((e, i) => {
    if (e.type !== 'file') return;
    const key = `${e.size}/${e.path}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { layer: e.layer, spans: false, members: [i] });
    else {
      g.members.push(i);
      if (e.layer !== g.layer) g.spans = true;
    }
  });
  const out = [];
  for (const g of groups.values()) if (g.spans) for (const m of g.members) out.push(m);
  return out.sort((a, b) => a - b);
}

/**
 * @param {import('./types.js').ImageIndex} index
 * @param {import('./types.js').ResolvedFs} fs
 * @param {import('./types.js').Alignment} alignment
 * @returns {import('./types.js').WasteFinding[]}
 */
export function detectWaste(index, fs, alignment) {
  const files = index.files;
  /** @type {Map<number, import('./types.js').HiddenEntry>} */
  const hiddenOf = new Map();
  for (const h of fs.hidden) hiddenOf.set(h.file, h);

  /** member file index → { target, members, owner } */
  const groupOf = new Map();
  for (const g of fs.hardlinks) {
    const group = { target: g.target, members: [g.target, ...g.links], owner: undefined };
    for (const m of group.members) groupOf.set(m, group);
  }
  const contribution = (i) => {
    const group = groupOf.get(i);
    if (group === undefined) return files[i].type === 'file' ? files[i].size : 0;
    if (group.owner === undefined) group.owner = lastHidden(group.members, hiddenOf);
    return group.owner === i ? files[group.target].size : 0;
  };

  const base = alignment?.baseLayerCount ?? null;
  const isBase = (layer) => base !== null && layer < base;
  const instructionOf = instructionLookup(alignment);

  const buckets = new Map();
  for (const h of fs.hidden) {
    const e = files[h.file];
    if (e.type !== 'file' && e.type !== 'hardlink') continue;
    const [kind, proof] = classify(h, e, files);
    const storedIn = e.layer;
    const hiddenBy = h.hiddenInLayer;
    const key = `${kind}/${proof}/${storedIn}/${hiddenBy}`;
    let f = buckets.get(key);
    if (!f) {
      let scope = 'user';
      if (isBase(storedIn)) scope = isBase(hiddenBy) ? 'base' : 'base-by-user';
      f = {
        id: '',
        kind,
        proof,
        bytes: 0,
        storedIn,
        hiddenBy,
        scope,
        storedInstruction: instructionOf(storedIn),
        hidingInstruction: instructionOf(hiddenBy),
        files: [],
        directory: null,
      };
      buckets.set(key, f);
    }
    f.bytes += contribution(h.file);
    f.files.push(h.file);
  }

  const findings = [...buckets.values()].sort((a, b) => a.storedIn - b.storedIn
    || a.hiddenBy - b.hiddenBy
    || KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || PROOF_RANK[a.proof] - PROOF_RANK[b.proof]);
  findings.forEach((f, i) => {
    f.id = `W${i + 1}`;
    f.files.sort((a, b) => a - b);
    f.directory = commonDirectory(f.files.map((i2) => files[i2].path));
  });
  return findings;
}

/** @returns {[string, string]} kind, proof */
function classify(h, e, files) {
  switch (h.by) {
    case 'whiteout':
      return ['deleted', 'n/a'];
    case 'opaque':
      return ['opaque', 'n/a'];
    case 'overwrite': {
      const u = files[h.hider];
      if (e.type === 'file' && u.type === 'file' && e.size === u.size) return sameSizeCopy(e, u);
      return ['overwritten', 'n/a'];
    }
    default: // parent-hidden, type-change
      return ['overwritten', 'n/a'];
  }
}

function sameSizeCopy(lower, upper) {
  const lf = hashForm(lower.hash);
  const uf = hashForm(upper.hash);
  const metaDiffers = lower.mode !== upper.mode || lower.uid !== upper.uid || lower.gid !== upper.gid;
  if (lf === 'complete' && uf === 'complete') {
    if (lower.hash !== upper.hash) return ['overwritten', 'n/a'];
    return metaDiffers || lower.mtime !== upper.mtime ? ['modified-copy', 'hash'] : ['overwritten', 'n/a'];
  }
  // A partial hash is a first chunk no other hashed member shares: against a member
  // that has a hash it proves a difference; against one that could not be hashed, nothing.
  if (lf !== null && uf !== null) return ['overwritten', 'n/a'];
  return metaDiffers ? ['modified-copy', 'unproven'] : ['overwritten', 'n/a'];
}

function hashForm(hash) {
  if (typeof hash !== 'string') return null;
  if (hash.startsWith(COMPLETE)) return 'complete';
  if (hash.startsWith(PARTIAL)) return 'partial';
  return null;
}

/** The member whose finding carries the group's bytes, or -1 while any member is visible. */
function lastHidden(members, hiddenOf) {
  let best = -1;
  let bestLayer = -1;
  for (const m of members) {
    const h = hiddenOf.get(m);
    if (!h) return -1;
    if (h.hiddenInLayer > bestLayer || (h.hiddenInLayer === bestLayer && m > best)) {
      best = m;
      bestLayer = h.hiddenInLayer;
    }
  }
  return best;
}

/** layer → Instruction index, or null (WASTE-SPEC §4). */
function instructionLookup(alignment) {
  const byLayer = new Map();
  if (alignment && alignment.status !== 'mismatch' && alignment.status !== 'no-dockerfile') {
    for (const p of alignment.pairs ?? []) {
      if (p.layer !== null && p.layer !== undefined && !byLayer.has(p.layer)) byLayer.set(p.layer, p);
    }
  }
  return (layer) => {
    const p = byLayer.get(layer);
    if (!p || (p.confidence !== 'normalized' && p.confidence !== 'positional')) return null;
    return p.instruction ?? null;
  };
}

/** Longest common directory of the paths (the parent for one path); null for ''. */
function commonDirectory(paths) {
  let common = null;
  for (const p of paths) {
    const segs = p.split('/');
    segs.pop();
    if (common === null) {
      common = segs;
    } else {
      let k = 0;
      while (k < common.length && k < segs.length && common[k] === segs[k]) k++;
      common.length = k;
    }
    if (common.length === 0) break;
  }
  return common === null || common.length === 0 ? null : common.join('/');
}
