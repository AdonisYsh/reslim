# The JSON report

`reslim IMAGE.tar --format json` prints, and `--json FILE` writes, one JSON
document describing the run. Its shape is fixed by
[`schemas/report.v1.schema.json`](../schemas/report.v1.schema.json) (JSON Schema,
draft 2020-12); this page explains the fields. The schema is the contract, and
`tests/report-schema.test.js` checks real reports against it.

Every size is in **bytes**, uncompressed unless the field says otherwise.
Dockerfile lines are 1-based. File paths are absolute paths inside the image.
Instruction, layer and history indices are 0-based. A field marked `null` is
always present and holds `null` when the value is unknown or does not apply.

## Compatibility

- `schemaVersion` is `1`.
- **Fields may be added** to any object without a version change. Read the
  fields you need and ignore the rest; do not reject a report for an unknown key.
- **Removing a field or changing its meaning** (type, unit, how it is computed)
  changes `schemaVersion`. A reader should check `schemaVersion` and stop on a
  value it does not know.
- The `enum` lists in the schema are the values reslim writes today. A new value
  comes with a new release of the schema file.
- The wording of `headline.text`, `warnings[].message`, `checks[].message`,
  recommendation titles and evidence is for people and may change at any time.
  Machine logic should use ids, codes, numbers and enums.
- Fields marked **deprecated** are still written, with the same value as their
  replacement, and are removed no earlier than the next `schemaVersion`.

## Deprecated fields

`headline` keeps the names the first version used. Use the new names.

| Deprecated | Use instead | Type |
| --- | --- | --- |
| `headline.tier1Bytes` | `headline.safeBytes` | bytes |
| `headline.tier2ExactBytes` | `headline.reviewExactBytes` | bytes |
| `headline.tier2Range` | `headline.reviewRange` | `{ min, max }` bytes |
| `headline.tier3Count` | `headline.structuralCount` | count |

## Top level

| Field | Type | Meaning |
| --- | --- | --- |
| `schemaVersion` | `1` | Version of the schema. |
| `tool` | object | `name` (`"reslim"`) and `version` (string) of the program. |
| `generatedAt` | string | When the report was built, ISO 8601 UTC. |
| `meta` | object | What the run was given; see below. |
| `mode` | `"full"` \| `"history-only"` | `full`: an image archive was read. `history-only`: only a `docker history` listing, so sizes are approximate. |
| `lineAttribution` | boolean | `false` when the Dockerfile is missing or does not match the image; findings then carry no Dockerfile line. |
| `image` | object | `id` (string or null), `tags` (strings), `architecture`, `os`, `layout` (`"oci"` or `"legacy"`; each string or null). |
| `totals` | object | Sizes of the whole image; see below. |
| `alignment` | object | How the Dockerfile was matched to the layers; see below. |
| `layers` | array | One entry per layer, bottom first. |
| `waste` | object | Bytes a layer stores that a later layer hides. |
| `junk` | object | Files in the final image that are usually not needed at run time. |
| `packages` | object | Installed packages. |
| `attribution` | array | Per layer, who owns its bytes. |
| `largestFiles` | array | Visible files of 1 MB and more, largest first, at most 15: `path`, `bytes`, `layer`. |
| `recommendations` | array | What to change; sorted by tier, then by bytes saved. |
| `headline` | object | The summary of the recommendations that count; see below. |
| `rules` | array of strings | Every rule id, in the order the rules run. |
| `warnings` | array | What the analysis could not do or had to assume. |
| `checks` | array | One entry per limit given on the command line; `[]` when none. |
| `comparison` | object, optional | Only with `--baseline`. |
| `fix` | object, optional | Only with `--fix` or `--fix-output`. |

## `meta`

| Field | Type | Meaning |
| --- | --- | --- |
| `sourceName` | string or null | File name of the archive. |
| `sourceBytes` | bytes or null | Size of the archive file. |
| `dockerfileProvided` | boolean | A Dockerfile was given. |
| `baseInspectProvided` | boolean | A base image inspect was available (`--base`, or fetched from the local engine). |
| `hashingRan` | boolean | File contents were hashed (off with `--no-hash`). Without hashes some waste is `unproven`. |
| `engineVersion` | string | Version of the analysis engine. |
| `dockerfilePath` | string or null | The Dockerfile as named in annotations, relative to the working directory. |
| `isolation` | object or null | What kept the analysis process from the rest of the system, as the four fields below. Null when the analysis ran without the supervisor. |
| `isolation.netns` | `"bwrap"`, `"unshare"` or `"none"` | The wrapper that gave the analysis its own network namespace. Both also give it a file system of its own, without the host's Unix sockets (see `mountns`); `none` means no namespace. |
| `isolation.pidns` | boolean | The analysis has its own process namespace, so no process outside it can be signalled. |
| `isolation.mountns` | boolean | The analysis has its own file system view, so no host Unix socket (the container engine's) is reachable. |
| `isolation.lockdown` | boolean | The in-process lockdown is in place: network, signals and native bindings removed. False before Node 22.15. |

## `totals`

| Field | Type | Meaning |
| --- | --- | --- |
| `contentBytes` | bytes | What the layers hold uncompressed: the regular files' sizes over all layers plus `markerBytes`. The value `--max-size`, `--max-growth` and `comparison` use. `visibleBytes + wasteBytes + markerBytes = contentBytes`. |
| `tarBytes` | bytes | Sum of the layers' uncompressed tar sizes. |
| `layerCount` | integer | Number of layers. |
| `fileCount` | integer | Tar entries over all layers (files, directories, links, whiteouts). |
| `compressedBytes` | bytes or null | Sum of the stored layer blobs when the archive stores them compressed (what a registry transfers). |
| `compressedEstimateBytes` | bytes or null | The layers gzipped by reslim; set only when `--max-compressed-size` runs on an archive of uncompressed layers. |
| `visibleBytes` | bytes | What the final filesystem shows. |
| `wasteBytes` | bytes | Bytes shipped but hidden by a later layer. |
| `markerBytes` | bytes | Bytes carried by entries that are not files: whiteout, opaque and root entries that have a body, and root-level AUFS metadata. 0 when the sizes come from `docker history`. They are in `contentBytes` and so in `--max-size`, but in no file (and not in `base` or `user`, which have no such field). |
| `boundaryKnown` | boolean | The base image's layers could be told from the user's. |
| `base`, `user` | object or null | `contentBytes`, `tarBytes`, `layerCount`, `fileCount` of the base layers and of the layers the Dockerfile added; null when `boundaryKnown` is false. |

## `alignment`

| Field | Type | Meaning |
| --- | --- | --- |
| `status` | `"aligned"` \| `"partial"` \| `"mismatch"` \| `"no-dockerfile"` | How well instructions and layers match. |
| `builder` | `"buildkit"` \| `"legacy"` \| `"mixed"` \| `"unknown"` | Which builder wrote the image history. |
| `baseLayerCount` | integer or null | Layers below this index are the base image. |
| `baseBoundaryMethod` | `"diff-id-prefix"` \| `"dockerfile-alignment"` \| `"none"` | How `baseLayerCount` was found. |
| `unmatchedInstructions` | integer array | Final-stage instruction indices with no history entry. |
| `editedLines` | integer array | First lines of instructions whose text differs from the image history (edited after the build). No rewrite touches them. |

## `layers[]`

| Field | Type | Meaning |
| --- | --- | --- |
| `layer` | integer | Layer index, 0 is the bottom. |
| `isBase` | boolean or null | Belongs to the base image; null when the boundary is unknown. |
| `contentBytes`, `tarBytes` | bytes | As in `totals`, for this layer. |
| `markerBytes` | bytes | As in `totals`, for this layer; the layers' values sum to `totals.markerBytes`. Part of this layer's `contentBytes`. |
| `compressedBytes` | bytes or null | Stored blob size; null unless `totals.compressedBytes` is set. |
| `sizePrecision` | `"exact"` \| `"approximate"` | `approximate` for sizes taken from `docker history`. |
| `wastedHere` | bytes | Stored in this layer and hidden by a later one. |
| `entryCount` | integer | Every entry in the layer's tar, as `tar -t` lists them: the root directory `./`, hard links and metadata entries included. 0 when the sizes come from `docker history`. |
| `createdBy` | string or null | The history command; build-argument values and credential-looking values are replaced by `***`. |
| `instruction`, `line`, `lineEnd`, `keyword` | integer or null, string or null | The Dockerfile instruction that made the layer: index, first and last line, keyword. |
| `alignConfidence` | `"normalized"` \| `"positional"` \| `"base"` \| `"none"` or null | How the layer was matched to its instruction. |
| `topDirs` | array | Largest directories, at most 5, at most 3 segments deep: `path`, `bytes`. |

## `waste`

`total` (bytes, equals `totals.wasteBytes`), `byScope` and `findings`.

`byScope` is null when the base boundary is unknown, else `user`, `baseByUser`
and `base` (bytes): hidden and hiding layer both the user's; stored by the base
and hidden by a user layer; both in the base.

Each `findings[]` entry:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `W1`, `W2`, ... |
| `kind` | `"deleted"` \| `"opaque"` \| `"overwritten"` \| `"modified-copy"` | How the bytes were hidden. |
| `proof` | `"hash"` \| `"unproven"` \| `"n/a"` | For `modified-copy`: whether hashes show the contents equal. |
| `bytes` | bytes | Bytes stored and hidden. |
| `storedIn`, `hiddenBy` | integer | Layer that stores the bytes; layer that hides them. |
| `scope` | `"user"` \| `"base-by-user"` \| `"base"` | Who wrote the two layers. |
| `storedInstruction`, `hidingInstruction`, `storedLine`, `hidingLine` | integer or null | Dockerfile instruction index and first line of each layer. |
| `directory` | string or null | Directory, for opaque-directory findings. |
| `files` | object | `count` and `paths` (the first 20; `count` is how many there are). |

## `junk`

`total` (bytes), `byCategory` (category name to bytes) and `findings`.

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `J1`, `J2`, ... |
| `category` | string | `apt-lists`, `apt-cache`, `apk-cache`, `rpm-cache`, `pip-cache`, `npm-cache`, `build-cache`, `pycache`, `docs`, `man`, `locale`, `headers`, `static-libs`, `compiler-toolchain`, `dev-dependencies`, `recommends-only`, `jdk-only`, `git-dir`, `debug-symbols`, `source-archives`, `test-dirs`, `logs`, `tmp`. Accept other values. |
| `bytes` | bytes | Measured bytes; the lower bound when `bytesMax` is set. |
| `bytesMax` | bytes or null | Upper bound when the measure is a range. |
| `partial` | boolean | `bytes` is less than the sum of the file sizes (`debug-symbols`). |
| `layers` | integer array | Layers holding the files. |
| `instruction`, `line` | integer or null | Instruction (and its first line) of the layer holding most of the bytes. |
| `packageId` | string or null | Set when the whole finding is one package. |
| `leaf` | boolean or null | Always present. For `recommends-only`: nothing else depends on the package. `null` for every other category. |
| `files` | object | `count` and `paths` (the first 20). |

## `packages`

`managers` maps a package manager name (`dpkg`, `apk`, `pip`, `npm`, ...) to
`{ count, bytes }`. `largest` lists the 25 largest packages: `id`, `manager`,
`name`, `version` (string or null), `bytes`, `layer` (first layer holding it).

## `attribution[]`

One entry per layer. `layer`, `isBase`, `line`, `lineEnd`, `keyword` as in
`layers[]` (line fields are null for base and unaligned layers); `totalBytes`
(equals the layer's `contentBytes`); `unattributedBytes`; `byConfidence`
(`certain`, `probable`, `weak`, `none`, in bytes, summing to `totalBytes`);
`ownerCount`; `owners` (the largest 8) and `unattributedTop` (largest 5
directories, `path` and `bytes`).

Each `owners[]` entry: `kind` (`"package"` or `"path-heuristic"`), `name`
(package id or path rule), `detail` (version or rule evidence, string or null),
`bytes`, `fileCount`, `confidence` (`certain`, `probable`, `weak`, `none`) and
`command` (the RUN command the owner is tied to, or null).

## `recommendations[]`

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | `R1`, `R2`, ... |
| `rule` | string | Rule id; one of the top-level `rules`. |
| `tier` | `1` \| `2` \| `3` | 1 safe, 2 review, 3 structural. |
| `level` | `"safe"` \| `"review"` \| `"structural"` | The name of the tier. |
| `autoFix` | boolean | Tier 1, with a verified rewrite, and no other recommendation already removes the same bytes: what `--fix` applies. |
| `title` | string | One line for people. |
| `instructions` | integer array | Dockerfile instruction indices targeted; empty when `lineAttribution` is false. |
| `lines` | array | `{ start, end }` Dockerfile lines of `instructions`. |
| `layers` | integer array | Layers involved. |
| `prediction` | object | The saving. `{ kind: "exact", bytes }` (file bytes; the 512-byte tar header of each entry is not counted), `{ kind: "range", min, max, basis }` or `{ kind: "none", reason }`. |
| `claims` | array | The findings the prediction is built from: `{ source: "waste" \| "junk", id, bytes }`. |
| `countsTowardTotal` | boolean | `false` when another recommendation covers the same bytes. |
| `supersededBy` | string or null | Id of that recommendation. |
| `cache` | `"none"` \| `"improves"` \| `"may-slow"` | Effect on the build cache. |
| `cacheReason` | string or null | Set when `cache` is `may-slow`. |
| `breakage` | string or null | Known way the change can break something (tiers 2 and 3). |
| `rewrite` | object or null | The Dockerfile rewrite, else the first of `rewrites`. |
| `rewrites` | array | The rewrites that make the change, as the Dockerfile and/or `.dockerignore` edits of the first way of editing that was verified (the edited Dockerfile is parsed again and checked to have the intended effect). `[]` when no rewrite was verified: the recommendation is then advice only, and its `evidence` says why. |
| `evidence` | string array | Measured facts, one sentence each. |

A rewrite is `{ file, lineStart, lineEnd, replacement, original? }`: lines
`lineStart` to `lineEnd` of `file` (`"Dockerfile"` or `".dockerignore"`) are
replaced by `replacement`; `original` holds the replaced text and is present
for Dockerfile rewrites. A `.dockerignore` rewrite has `lineStart` and
`lineEnd` 0 and means "append these lines".

## `headline`

| Field | Type | Meaning |
| --- | --- | --- |
| `safeBytes` | bytes | Exact savings of tier 1 recommendations that count toward the total. Exact means file bytes: the 512-byte tar header of each entry is not counted. |
| `safeShare` | number | `safeBytes` as a percentage of `totals.contentBytes`, two decimals. |
| `reviewExactBytes` | bytes | Exact savings of tier 2 recommendations (file bytes, as `safeBytes`). |
| `reviewRange` | `{ min, max }` | Summed range predictions of tier 2 recommendations (bytes). |
| `structuralCount` | integer | Number of tier 3 recommendations. |
| `text` | string | A sentence for people. |
| `tier1Bytes`, `tier2ExactBytes`, `tier2Range`, `tier3Count` | | Deprecated; see above. |

## `warnings[]`

`code` (stable `UPPER_SNAKE`), `severity` (`"info"`, `"warn"`, `"error"`),
`message` (for people), `module` (the engine module) and, when present,
`details` (an object). [codes.md](codes.md) lists every code, with the errors
that stop a run.

## `checks[]`

One entry per limit given. `gate` is `max-size`, `max-compressed-size`,
`max-savings` or `max-growth`; `ok` is the verdict; `actual` is the measured
value in bytes (null when it could not be measured); `limit` is the limit in
bytes (a `--max-growth` percentage is converted to bytes and may be
fractional); `message` is for people. The exit code is 1 when any entry is not
`ok`.

## `comparison`

Only with `--baseline`: `baselineBytes` (the baseline's `totals.contentBytes`),
`deltaBytes` (this run minus the baseline; negative when the image shrank) and
`deltaPercent` (`deltaBytes` as a percentage of `baselineBytes`, 0 when that is 0).

## `fix`

Only with `--fix` or `--fix-output`: `target` (the file written), `applied`
(recommendation ids), `skipped` (`{ id, reason }` entries) and `changed`
(`false` when the Dockerfile text came out unchanged: `--fix-output` then still writes `target`, a copy of the Dockerfile, while `--fix` leaves the Dockerfile alone).
When the fix was refused (`FIX_REFUSED`), `applied` is empty, `changed` is
false, nothing was written, and each recommendation that would have applied is
in `skipped` with reason `the fix was not written (FIX_REFUSED)`.
