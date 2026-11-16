// resolve-fs.js — ImageIndex → ResolvedFs (CONTRACTS §2.4, WASTE-SPEC.md §1–§2).
//
// Replays the layers bottom to top over a path tree T (path → entry index).
// Each layer runs in two phases (WASTE-SPEC §1):
//   A. Markers, in tar order, against T as it stood at the end of the layer
//      below. A whiteout of P hides T[P] and everything under P; an opaque
//      marker on D hides everything under D but not T[D]. Markers never touch
//      entries of their own layer, and a marker with nothing to hide does
//      nothing.
//   B. Content entries, in tar order. An existing T[P] is hidden by the new
//      entry: 'type-change' when the types differ, else 'overwrite', a
//      directory over a directory included. A non-directory also hides
//      everything under P ('parent-hidden', hider null). Then T[P] = entry.
// Hidden entries leave T, so no entry is hidden twice and the first marker in
// tar order wins. After the last layer `visible` is T, and `hidden` is every
// other content entry in ascending index order. `hiddenInLayer` is the layer
// being replayed when the entry was hidden.
//
// Hard links (WASTE-SPEC §2). A `hardlink` entry joins the group of the
// entry its target path named at that point of the same layer's tar order,
// which is the entry a tar extractor links to, when that entry is a `file`.
// Otherwise it is in no group and carries no bytes. `hardlinks` lists only
// groups with at least one link, ascending by target. `visibleBytes` counts a
// `file` entry that is visible or whose group has a visible member; this is
// WASTE-SPEC §2, stricter than the CONTRACTS §2.4 comment (WASTE-SPEC §8.1).
//
// Layer membership and tar order come from FileEntry.layer and the order of
// `index.files`; no LayerInfo field is read. Pure. Throws a TypeError only for
// an index whose files are not in layer order (a broken contract, not input).

const WHITEOUT = 1;
const OPAQUE = 2;
const OVERWRITE = 3;
const PARENT_HIDDEN = 4;
const TYPE_CHANGE = 5;
const BY_NAME = [null, 'whiteout', 'opaque', 'overwrite', 'parent-hidden', 'type-change'];

class Node {
  constructor() {
    /** FileEntry index at this exact path, or -1 */
    this.entry = -1;
    /** @type {Map<string, Node>|null} */
    this.children = null;
  }
}

/**
 * @param {import('./types.js').ImageIndex} index
 * @returns {import('./types.js').ResolvedFs}
 */
export function resolveFs(index) {
  const files = index.files;
  const n = files.length;
  const by = new Uint8Array(n);
  const hider = new Int32Array(n).fill(-1);
  const hiddenIn = new Int32Array(n).fill(-1);
  const inTree = new Uint8Array(n);
  const root = new Node();
  /** target file index → hardlink indices */
  const groups = new Map();

  let hidingLayer = -1;
  let hidingBy = 0;
  let hidingHider = -1;
  const hide = (i) => {
    by[i] = hidingBy;
    hider[i] = hidingHider;
    hiddenIn[i] = hidingLayer;
    inTree[i] = 0;
  };

  let start = 0;
  while (start < n) {
    const layer = files[start].layer;
    let end = start + 1;
    while (end < n && files[end].layer === layer) end++;
    if (end < n && files[end].layer < layer) {
      throw new TypeError(`index.files is not in layer order: entry ${end} (layer ${files[end].layer}) follows layer ${layer}`);
    }
    hidingLayer = layer;

    // Phase A: markers against the tree as it stood below this layer.
    for (let i = start; i < end; i++) {
      const e = files[i];
      if (e.type === 'whiteout') {
        hidingBy = WHITEOUT;
        hidingHider = i;
        const segs = split(e.path);
        if (segs.length === 0) {
          if (root.entry >= 0) {
            hide(root.entry);
            root.entry = -1;
          }
          hideBelow(root, hide);
          continue;
        }
        const parent = find(root, segs, segs.length - 1);
        const name = segs[segs.length - 1];
        const node = parent?.children?.get(name);
        if (!node) continue;
        parent.children.delete(name);
        if (node.entry >= 0) hide(node.entry);
        hideBelow(node, hide);
      } else if (e.type === 'opaque') {
        hidingBy = OPAQUE;
        hidingHider = i;
        const segs = split(e.path);
        const node = find(root, segs, segs.length);
        if (node) hideBelow(node, hide);
      }
    }

    // Phase B: content entries in tar order.
    const lastAt = new Map();
    for (let i = start; i < end; i++) {
      const e = files[i];
      if (e.type === 'whiteout' || e.type === 'opaque') continue;
      if (e.type === 'hardlink') {
        const target = lastAt.get(e.linkTarget);
        if (target !== undefined && files[target].type === 'file') {
          const links = groups.get(target);
          if (links) links.push(i);
          else groups.set(target, [i]);
        }
      }
      lastAt.set(e.path, i);

      const node = ensure(root, split(e.path));
      if (node.entry >= 0) {
        hidingBy = files[node.entry].type === e.type ? OVERWRITE : TYPE_CHANGE;
        hidingHider = i;
        hide(node.entry);
      }
      if (e.type !== 'dir') {
        hidingBy = PARENT_HIDDEN;
        hidingHider = -1;
        hideBelow(node, hide);
      }
      node.entry = i;
      inTree[i] = 1;
    }
    start = end;
  }

  /** @type {Map<string, number>} */
  const visible = new Map();
  /** @type {import('./types.js').HiddenEntry[]} */
  const hidden = [];
  for (let i = 0; i < n; i++) {
    const e = files[i];
    if (e.type === 'whiteout' || e.type === 'opaque') continue;
    if (inTree[i]) visible.set(e.path, i);
    else hidden.push({ file: i, by: BY_NAME[by[i]], hider: hider[i] < 0 ? null : hider[i], hiddenInLayer: hiddenIn[i] });
  }

  /** @type {import('./types.js').HardlinkGroup[]} */
  const hardlinks = [...groups.keys()].sort((a, b) => a - b)
    .map((target) => ({ layer: files[target].layer, target, links: groups.get(target) }));

  let visibleBytes = 0;
  for (let i = 0; i < n; i++) {
    const e = files[i];
    if (e.type !== 'file') continue;
    if (inTree[i] || groups.get(i)?.some((l) => inTree[l])) visibleBytes += e.size;
  }

  return { visible, hidden, hardlinks, visibleBytes };
}

/** Normalized path → segments; the root '' has none. */
function split(path) {
  return path === '' ? [] : path.split('/');
}

/** The node at segs[0, count), or null. */
function find(root, segs, count) {
  let node = root;
  for (let k = 0; k < count; k++) {
    node = node.children?.get(segs[k]);
    if (!node) return null;
  }
  return node;
}

function ensure(root, segs) {
  let node = root;
  for (const s of segs) {
    node.children ??= new Map();
    let next = node.children.get(s);
    if (!next) {
      next = new Node();
      node.children.set(s, next);
    }
    node = next;
  }
  return node;
}

/** Hides every entry strictly under `node` and drops those subtrees from the tree. */
function hideBelow(node, hide) {
  if (!node.children) return;
  const stack = [...node.children.values()];
  node.children = null;
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur.entry >= 0) hide(cur.entry);
    if (cur.children) for (const c of cur.children.values()) stack.push(c);
  }
}
