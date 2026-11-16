# WASTE-SPEC.md — exact rules for wasted bytes

Companion to `CONTRACTS.md` §2.4 (`ResolvedFs`), §2.5 (`WasteFinding`) and
§3. Input: an `ImageIndex` plus `Alignment.baseLayerCount`. Output:
`ResolvedFs` and `WasteFinding[]`. Two implementations of this file must
produce identical findings, ids included. Where this file is stricter than
`CONTRACTS.md`, this file wins (§8 lists the deltas).

Terms: *entry* = `FileEntry`; *lower* = from an earlier layer; *marker* =
an entry of type `whiteout` or `opaque`; *content entry* = any other type.
Paths are compared literally after the reader's normalization. Symlinks are
never followed. `P` is under `D` when `P` starts with `D + '/'`; every path
is under `''` (the root).

## 1. Replay

Keep a tree `T`: path → entry index, empty at start. For each layer `L` in
order, in two phases:

**Phase A — markers**, in tar order, against `T` as it stands at the end of
layer `L−1` (markers never hide entries of `L`):

- `whiteout` of `P`: hides `T[P]` and every `T[Q]` with `Q` under `P`,
  `by:'whiteout'`, `hider` = the marker's index.
- `opaque` on `D`: hides every `T[Q]` with `Q` under `D`; `T[D]` itself is
  not hidden. `by:'opaque'`, `hider` = the marker's index.
- An entry already hidden in this layer is not hidden again (the first
  applicable marker in tar order wins). Hidden entries leave `T`.
- A marker with nothing to hide has no effect. Markers are never in `T`,
  never visible, never in `hidden`, never in a finding.

**Phase B — content entries**, in tar order. For entry `U` at path `P`:

1. If `T[P]` exists (a lower entry or an earlier entry of `L` at the same
   path), it is hidden with `hider` = `U`, `by:'type-change'` when the types
   differ, else `by:'overwrite'`. A `dir` over a `dir` is hidden too (the
   entry is superseded even though the directory merges).
2. If `U` is not a `dir`, every `T[Q]` with `Q` under `P` is hidden,
   `by:'parent-hidden'`, `hider:null`.
3. `T[P] = U`.

`hiddenInLayer` is `L` in every case. After the last layer, `visible` is `T`
and `hidden` is every content entry not in `T`, in ascending index order.
Every content entry is in exactly one of the two.

## 2. Bytes

`size(E)` is `FileEntry.size`: the header size for type `file` (the logical
size for sparse entries), 0 for every other type. Tar headers, padding and
compression never count.

**Hard links.** A `HardlinkGroup` is one layer's `file` entry `T` plus
every `hardlink` entry of the same layer whose `linkTarget` is `T`'s path
(when the layer writes that path more than once, `T` is the entry the path named at the link's position in tar order, the one tar extraction links to; a `hardlink` whose target is not a `file` of the same layer is in no group
and carries 0 bytes). The group's bytes are `size(T)`, counted once:

- visible while any member is in `T` (the final tree);
- waste when every member is hidden, in the finding of the member hidden
  last: greatest `hiddenInLayer`, tie → greatest entry index. Every other
  member contributes 0 to its own finding.

`contentBytes(L)` = Σ `size` over `file` entries of `L` (§3 rule 1).
`visibleBytes` = Σ `size(F)` over `file` entries `F` that are visible or
whose hardlink group has a visible member.

**Identity (tested on every fixture and every vector):**
`Σ contentBytes = visibleBytes + Σ finding.bytes`.

## 3. Kind and proof

For a hidden content entry `H` with hider `U` (or `hider:null`):

| `by` | kind / proof |
|---|---|
| `whiteout` | `deleted` / `n/a` |
| `opaque` | `opaque` / `n/a` |
| `parent-hidden` | `overwritten` / `n/a` |
| `type-change` | `overwritten` / `n/a` |
| `overwrite`, `H` and `U` both `file`, same `size` | table below |
| `overwrite`, otherwise | `overwritten` / `n/a` |

Same path, both `file`, same size. `meta` = (`mode`, `uid`, `gid`);
`hash` strings are compared byte for byte:

| Hashes | Metadata | kind / proof |
|---|---|---|
| both `sha256c4:`, equal | any of `meta` or `mtime` differs | `modified-copy` / `hash` |
| both `sha256c4:`, equal | all four equal | `overwritten` / `n/a` (identical re-copy) |
| both `sha256c4:`, different | any | `overwritten` / `n/a` |
| both hashed, either is `sha256c4p1:` | any | `overwritten` / `n/a` (a partial form exists only when its first chunk is unique among the hashed members of its (path, size) group, §4 rule 4, so inequality with another hashed member is proven) |
| either is `null` | any of `meta` differs | `modified-copy` / `unproven` (also when the other is partial: a member that could not be hashed, HASH_FAILED, was left out of the comparison that made it partial) |
| either is `null` | `meta` equal (`mtime` may differ) | `overwritten` / `n/a` |

`hashCandidates` = every `file` entry sharing (path, size) with a `file`
entry in a different layer. The kind table is the only consumer of hashes.
`overwritten` asserts only that the path was written again.

## 4. Findings

Members: hidden entries of type `file` or `hardlink` only. Hidden `dir`,
`symlink`, `char`, `block` and `fifo` entries are in `hidden` and in no
finding.

One finding per distinct (`kind`, `proof`, `storedIn`, `hiddenBy`), where
`storedIn` = the member's layer and `hiddenBy` = its `hiddenInLayer`. A
finding exists when it has at least one member, even at 0 bytes.

- `files`: member indices ascending.
- `bytes`: Σ contributions (§2).
- `directory`: the longest common directory prefix of the members' paths
  (the parent for one member); `null` when it is `''`.
- `scope` (§2.5): `isBase(L) = baseLayerCount !== null && L < baseLayerCount`;
  `isBase(storedIn) && !isBase(hiddenBy)` → `base-by-user`; both → `base`;
  else `user`. `baseLayerCount` null → every finding `user`.
- `storedInstruction`, `hidingInstruction`: `Alignment.pairs` lookup by
  layer; `null` when the pair is not `normalized`/`positional` or the status
  is `mismatch`/`no-dockerfile`.
- Order: (`storedIn`, `hiddenBy`, kind rank `deleted`<`opaque`<`overwritten`
  <`modified-copy`, proof rank `n/a`<`hash`<`unproven`). `id` = `W` + 1-based
  position.

## 5. Base versus user

A finding's scope is decided by layers alone (§4). `base-by-user` is the
user's layers hiding base bytes (`rm -rf /var/lib/apt/lists/*` after the
image's own install), `base` is waste inside the base image's own layers,
`user` is everything else. The three are reported separately and never
summed across scopes without the label. Without a base inspect, nothing is
split and nothing is guessed.

## 6. Never waste

- Bytes of a visible `file`, or of a hardlink group with any visible member.
- Markers themselves; a marker that hides nothing.
- Entries of layer `L` at or under a path a marker of `L` names (markers act
  on lower layers only).
- `dir`, `symlink`, device and `fifo` entries (0 bytes by definition).
- Tar overhead, `tarBytes`, compressed sizes, `docker history` sizes.
- A `file` hidden and re-created with identical content: the hidden copy is
  waste (it is stored twice); the visible copy never is.
- Files that are visible but useless (caches, docs, `.git`): that is junk
  (`junk.js`), never waste.
- A lower directory merged into by an upper directory (0 bytes; the entry
  is `hidden` but in no finding).

## 7. Test vectors

Shorthand. `files[i]` = `[layer, path, type, size, mode, uid, gid, mtime,
linkTarget, hash]`; omitted trailing columns default to
`420, 0, 0, 0, null, null`. `ordinal` = position within its layer. Layer
`k` has `contentBytes` = Σ `size` of its `file` entries and `diffId`
`"sha256:L<k>"`; every other index field is irrelevant here. `base` is
`Alignment.baseLayerCount`. Expected `findings[i]` =
`[kind, proof, bytes, storedIn, hiddenBy, scope, files, directory]` in
final order, so `id` = `W<i+1>`. `hidden` lists `[file, by, hider]` where
it matters. The identity of §2 holds on every vector.

```json
[
{ "name": "V1 whiteout deletes a file; an empty file joins the same finding",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100], [0,"e","file",0], [1,"a","whiteout",0], [1,"e","whiteout",0]],
  "visibleBytes": 0,
  "findings": [["deleted","n/a",100,0,1,"user",[0,1],null]] },

{ "name": "V2 whiteout of a directory hides the tree; dir and symlink are hidden but not members",
  "layers": 2, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",10], [0,"d/y","file",20], [0,"d/l","symlink",0,420,0,0,0,"x"], [1,"d","whiteout",0]],
  "visibleBytes": 0,
  "hidden": [[0,"whiteout",4],[1,"whiteout",4],[2,"whiteout",4],[3,"whiteout",4]],
  "findings": [["deleted","n/a",30,0,1,"user",[1,2],"d"]] },

{ "name": "V3 opaque hides lower children only; the same-layer re-add is visible; the lower dir entry stays",
  "layers": 2, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",10], [0,"d/y","file",20], [1,"d","opaque",0], [1,"d/x","file",5]],
  "visibleBytes": 5,
  "hidden": [[1,"opaque",3],[2,"opaque",3]],
  "findings": [["opaque","n/a",30,0,1,"user",[1,2],"d"]] },

{ "name": "V4 overwrite with a different size",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100], [1,"a","file",200]],
  "visibleBytes": 200,
  "findings": [["overwritten","n/a",100,0,1,"user",[0],null]] },

{ "name": "V5 same size, mtime-only difference, no hash → overwritten",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100,420,0,0,100], [1,"a","file",100,420,0,0,200]],
  "visibleBytes": 100,
  "findings": [["overwritten","n/a",100,0,1,"user",[0],null]] },

{ "name": "V6 same size, uid differs, no hash → modified-copy unproven (chown copy-up)",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100,420,0,0,0], [1,"a","file",100,420,1000,1000,0]],
  "visibleBytes": 100,
  "findings": [["modified-copy","unproven",100,0,1,"user",[0],null]] },

{ "name": "V7 same size, complete hashes equal, mode differs → modified-copy hash (chmod copy-up)",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100,420,0,0,0,null,"sha256c4:h1"], [1,"a","file",100,493,0,0,0,null,"sha256c4:h1"]],
  "visibleBytes": 100,
  "findings": [["modified-copy","hash",100,0,1,"user",[0],null]] },

{ "name": "V8 identical re-copy and proven-different content are both overwritten and share one finding",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100,420,0,0,0,null,"sha256c4:h1"], [0,"b","file",100,420,0,0,0,null,"sha256c4:h2"],
            [1,"a","file",100,420,0,0,0,null,"sha256c4:h1"], [1,"b","file",100,420,1000,0,0,null,"sha256c4:h3"]],
  "visibleBytes": 200,
  "findings": [["overwritten","n/a",200,0,1,"user",[0,1],null]] },

{ "name": "V9 partial hashes prove inequality even though uid differs",
  "layers": 2, "base": null,
  "files": [[0,"a","file",8388608,420,0,0,0,null,"sha256c4p1:p1"], [1,"a","file",8388608,420,1000,0,0,null,"sha256c4p1:p2"]],
  "visibleBytes": 8388608,
  "findings": [["overwritten","n/a",8388608,0,1,"user",[0],null]] },

{ "name": "V10 hardlink target deleted, link survives: bytes stay visible, the finding has 0 bytes",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100], [0,"b","hardlink",0,420,0,0,0,"a"], [1,"a","whiteout",0]],
  "visibleBytes": 100,
  "findings": [["deleted","n/a",0,0,1,"user",[0],null]] },

{ "name": "V11 the last group member dies: bytes go to that member's finding",
  "layers": 3, "base": null,
  "files": [[0,"a","file",100], [0,"b","hardlink",0,420,0,0,0,"a"], [1,"a","whiteout",0], [2,"b","whiteout",0]],
  "visibleBytes": 0,
  "findings": [["deleted","n/a",0,0,1,"user",[0],null], ["deleted","n/a",100,0,2,"user",[1],null]] },

{ "name": "V12 directory replaced by a file: children parent-hidden → overwritten; the dir entry is not a member",
  "layers": 2, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",10], [1,"d","file",5]],
  "visibleBytes": 5,
  "hidden": [[0,"type-change",2],[1,"parent-hidden",null]],
  "findings": [["overwritten","n/a",10,0,1,"user",[1],"d"]] },

{ "name": "V13 whiteout and re-create in one layer is deleted, not overwritten; a no-op whiteout does nothing",
  "layers": 2, "base": null,
  "files": [[0,"a","file",100], [1,"a","whiteout",0], [1,"a","file",100], [1,"zzz","whiteout",0]],
  "visibleBytes": 100,
  "hidden": [[0,"whiteout",1]],
  "findings": [["deleted","n/a",100,0,1,"user",[0],null]] },

{ "name": "V14 the same path twice in one layer: the earlier entry is overwritten within the layer",
  "layers": 1, "base": null,
  "files": [[0,"a","file",100], [0,"a","file",100]],
  "visibleBytes": 100,
  "hidden": [[0,"overwrite",1]],
  "findings": [["overwritten","n/a",100,0,0,"user",[0],null]] },

{ "name": "V15 user layer deleting a base file → base-by-user; without a boundary → user",
  "layers": 2, "base": 1,
  "files": [[0,"a","file",100], [0,"b","file",50], [1,"a","whiteout",0]],
  "visibleBytes": 50,
  "findings": [["deleted","n/a",100,0,1,"base-by-user",[0],null]],
  "alsoWith": { "base": null, "findings": [["deleted","n/a",100,0,1,"user",[0],null]] } },

{ "name": "V16 waste inside the base image's own layers → base",
  "layers": 3, "base": 2,
  "files": [[0,"a","file",100], [1,"a","whiteout",0], [2,"c","file",7]],
  "visibleBytes": 7,
  "findings": [["deleted","n/a",100,0,1,"base",[0],null]] },

{ "name": "V17 delete, recreate, chown: two findings, the whiteout decides the first, the hash the second",
  "layers": 4, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",100,420,0,0,0,null,"sha256c4:h1"],
            [1,"d","whiteout",0],
            [2,"d","dir",0], [2,"d/x","file",100,420,0,0,0,null,"sha256c4:h1"],
            [3,"d/x","file",100,420,1000,1000,0,null,"sha256c4:h1"]],
  "visibleBytes": 100,
  "hidden": [[0,"whiteout",2],[1,"whiteout",2],[4,"overwrite",5]],
  "findings": [["deleted","n/a",100,0,1,"user",[1],"d"], ["modified-copy","hash",100,2,3,"user",[4],"d"]] },

{ "name": "V18 opaque, identical re-add, then whiteout: opaque first, deleted second",
  "layers": 3, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",10], [1,"d","opaque",0], [1,"d/x","file",10], [2,"d/x","whiteout",0]],
  "visibleBytes": 0,
  "findings": [["opaque","n/a",10,0,1,"user",[1],"d"], ["deleted","n/a",10,1,2,"user",[3],"d"]] },

{ "name": "V19 two markers cover one file in one layer: the first in tar order is the hider",
  "layers": 2, "base": null,
  "files": [[0,"d","dir",0], [0,"d/x","file",10], [1,"d/x","whiteout",0], [1,"d","whiteout",0]],
  "visibleBytes": 0,
  "hidden": [[0,"whiteout",3],[1,"whiteout",2]],
  "findings": [["deleted","n/a",10,0,1,"user",[1],"d"]] },

{ "name": "V20 symlinks are not followed and carry no bytes: no finding at all",
  "layers": 2, "base": null,
  "files": [[0,"real","file",100], [0,"link","symlink",0,420,0,0,0,"real"], [1,"link","whiteout",0]],
  "visibleBytes": 100,
  "hidden": [[1,"whiteout",2]],
  "findings": [] },

{ "name": "V21 chain: chown copy then a bigger rewrite: one finding per layer pair",
  "layers": 3, "base": null,
  "files": [[0,"a","file",100,420,0,0,0], [1,"a","file",100,420,1000,0,0], [2,"a","file",200]],
  "visibleBytes": 200,
  "findings": [["modified-copy","unproven",100,0,1,"user",[0],null], ["overwritten","n/a",100,1,2,"user",[1],null]] },

{ "name": "V22 root opaque hides everything lower; directory is null",
  "layers": 2, "base": null,
  "files": [[0,"a","file",1], [0,"d/x","file",2], [1,"","opaque",0], [1,"a","file",3]],
  "visibleBytes": 3,
  "findings": [["opaque","n/a",3,0,1,"user",[0,1],null]] },

{ "name": "V23 file replaced by a directory, then the directory's child deleted by the user over a base boundary",
  "layers": 3, "base": 1,
  "files": [[0,"p","file",40], [1,"p","dir",0], [1,"p/c","file",8], [2,"p/c","whiteout",0]],
  "visibleBytes": 0,
  "hidden": [[0,"type-change",1],[2,"whiteout",3]],
  "findings": [["overwritten","n/a",40,0,1,"base-by-user",[0],null], ["deleted","n/a",8,1,2,"user",[2],"p"]] }
]
```

Nothing above depends on tar order across layers, on `mtime` except in the
kind table, or on `hash` values beyond string equality and their prefix.

## 8. Deltas to CONTRACTS.md

This file fixes what §2.4, §2.5 and §3 leave open. Fold in when convenient:

1. §2.4 `visibleBytes` includes a hidden hardlink target whose group still
   has a visible member (§2 here); without it the §3 rule 4 identity fails.
2. §2.5 `files` holds `file` and `hardlink` members only; other hidden types
   are in `ResolvedFs.hidden` and in no finding.
3. §2.5 grouping key is (`kind`, `proof`, `storedIn`, `hiddenBy`); order and
   ids as §4 here.
4. §2.5 kind table: a partial hash on either side proves inequality; a
   `null` on either side is "no usable hash".
5. §3 rule 4 reads: every hidden `file` or `hardlink` entry is in exactly one
   finding; a hardlink group's bytes are in exactly one finding or visible.
6. Same-layer duplicates: the later tar entry hides the earlier one
   (`hiddenBy === storedIn`).
