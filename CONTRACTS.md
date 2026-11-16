# CONTRACTS.md — Module boundaries and data shapes

Companion to `DESIGN.md` (what and why). This file defines *where the seams
are* and *what crosses them*. Implementers build one module each from this
document alone. If a shape here is insufficient, extend it here first; never
pass undeclared fields between modules.

Conventions used throughout:

- All engine code: plain ES modules (`.js`, `package.json` has `"type":"module"`
  and **no dependencies**). No DOM, no `window`, no `document`, no `fetch`.
  Allowed globals: `ReadableStream`, `DecompressionStream`, `TextDecoder`,
  `TextEncoder`, `crypto.subtle.digest`, `crypto.getRandomValues`.
  `crypto.subtle` exists only in a secure context, so `tests.html` and the app
  must be served over `http://localhost` or HTTPS (§4 rule 9).
- Paths inside an image are **normalized**: no leading `./` or `/`, no
  trailing `/`, no `//`. Root directory normalizes to `''` and is dropped.
- Indices: `layer` = index into `ImageIndex.layers`; `history` = index into
  `ImageIndex.history`; `file` = index into `ImageIndex.files`;
  `instruction` = index into `DockerfileModel.instructions`;
  `stage` = index into `DockerfileModel.stages`.
- Bytes are JS numbers (safe up to 2^53).
- **Content hashes** are chunked composites, never a plain file digest (§4
  rule 3). Two forms, each 64 lowercase hex characters after the prefix:
  `'sha256c4:<hex>'` — **complete**. SHA-256 over the concatenation of the
  SHA-256 digests of every 4 MiB chunk in order, applied uniformly including
  single-chunk files. Equal complete values prove equal content.
  `'sha256c4p1:<hex>'` — **partial**. The first chunk's digest alone. Differing
  values prove **inequality**. It never proves equality.
  The prefixes differ, so plain string equality is always a safe test.
- Every module is a pure function of its inputs except `image-reader`
  (reads the source) and `pipeline` (orchestrates). Nothing mutates an input.
- Engine errors: `throw new EngineError(code, message, details)`. Codes in §7.
- Non-fatal problems go into `Warning[]` on the module output, never `console`.

---

## 1. Modules

```
engine/
  types.js          JSDoc typedefs only (this file's §2). Exports nothing.
  errors.js         EngineError + code constants.
  tar-reader.js     bytes stream → tar entries (streaming)
  elf-probe.js      entry body chunks → ElfInfo | null
  image-reader.js   ImageSource → ImageIndex (pass 1); hash pass (pass 2)
  dpkg-status.js    dpkg status bytes → DpkgStatusSummary (used by reader and packages)
  history-json.js   `docker history` JSON text → ImageIndex (degraded); config history → HistoryEntry[]
  command-text.js   the normalized command text align compares, for history and Dockerfile (§2.3);
                    recorded COPY flags and build arguments of a history entry
  name-decode.js    file-name bytes → string without losing a byte (tar-reader and pkgdb use it)
  shell-words.js    a RUN's commands as words, options and install commands (ATTRIBUTION-SPEC §3.4, §4)
  path-glob.js      the `**`/`*` path patterns of the junk and program-cache tables
  apt-logs.js       inflates rotated apt history logs before `packages` reads them
  dockerfile-edit.js  edit operations on a DockerfileModel, verified by re-parsing
  base-inspect.js   base image `docker inspect` JSON → BaseImageRef
  dockerfile.js     Dockerfile text → DockerfileModel
  align.js          ImageIndex + DockerfileModel + BaseImageRef → Alignment
  resolve-fs.js     ImageIndex → ResolvedFs
  waste.js          ImageIndex + ResolvedFs (+Alignment) → WasteFinding[]; hash candidates
  elf-sections.js   ElfInfo (or a whole ELF file) → section names, sizes, debug/symbol flags (§2.11)
  pkgdb/            captured package-database bytes → per-format records (§2.11)
    index.js        readCaptured(): the reader for a captured path
    text.js         shared prechecks and the Unparseable shape
    dpkg.js         var/lib/dpkg/status (full) and var/lib/dpkg/info/*.list
    apk.js          lib/apk/db/installed and etc/apk/world
    pip.js          */{site,dist}-packages/*.dist-info/RECORD
    npm.js          package.json, package-lock.json and node_modules/.package-lock.json
    apt-history.js  var/log/apt/history.log (decompressed)
  packages.js       ImageIndex + ResolvedFs → PackageInventory
  attribute.js      → Attribution
  junk.js           → JunkFinding[]
  rules.js          → Recommendation[] and the edit operations behind each rewrite
  report.js         → Report
  pipeline.js       analyze(): the only entry point the UI calls
tests/              §5
fixtures/           §5
tools/              dev CLIs: dump-index, dump-captured, readelf-reference, waste-report, attribution-report
tests.html
fixtures.sh
```

There is no `vendor/` directory and there are no vendored dependencies: hashing
is `crypto.subtle`, gzip is `DecompressionStream`.

| Module | Consumes | Produces | Notes |
|---|---|---|---|
| `tar-reader` | `ReadableStream<Uint8Array>` | `AsyncIterable<TarEntry>` | ustar, PAX, GNU long name/link. Constant memory. |
| `elf-probe` | body chunks of one entry | `ElfInfo \| null` | Bounded retention: ELF header, the section header table captured as the stream passes it, and a bounded buffer for `.shstrtab` (§2.1). |
| `image-reader` | `ImageSource`, `ReaderOptions`, `ReaderHooks` | `ImageIndex`; `HashResult[]` | Two passes, §4. Emits every captured copy to `hooks.onCapture`; retains only what §2.1 allows. |
| `dpkg-status` | `Uint8Array` of one dpkg `status` file | `DpkgStatusSummary` | Pure and synchronous, no index access. Called by the reader during pass 1 and by `packages`. |
| `history-json` | text | `ImageIndex` (`sourceKind:'history-json'`, `files:[]`) | Every size is `docker history` SIZE, disk usage rather than tar bytes (§5): `sizePrecision:'approximate'`, `sizeSource:'history'`, for `--human=false` and human-readable output alike. |
| `command-text` | `HistoryEntry.createdBy` + a shell; `Instruction` | normalized strings; keyword | Pure string functions used by `align` (§2.3). |
| `base-inspect` | text | `BaseImageRef` | Base image `docker inspect` JSON. Diff IDs only; no sizes are read from it. |
| `dockerfile` | text | `DockerfileModel` | No size knowledge. |
| `align` | `ImageIndex`, `DockerfileModel \| null`, `BaseImageRef \| null` | `Alignment` | Sets the base boundary. Never silently matches, never guesses the boundary. |
| `resolve-fs` | `ImageIndex` | `ResolvedFs` | Final visible view + why each hidden entry is hidden. |
| `waste` | `ImageIndex`, `ResolvedFs`, `Alignment` | `WasteFinding[]`; `hashCandidates()` | Exact kinds only. Junk is not here. `WASTE-SPEC.md` is the exact rule set. |
| `elf-sections` | `ElfInfo \| null`, or a whole ELF file's bytes | `ElfSectionsResult \| Unparseable` | Names, sizes, debug and symbol-table flags. Labels only: strip savings stay the §2.8 range. |
| `pkgdb/*` | one captured file's bytes, its path, `truncated` | a per-format record \| `Unparseable` | Pure and synchronous; never throws, never guesses (§2.11). `packages` reads captured files only through these. |
| `packages` | `ImageIndex`, `ResolvedFs` | `PackageInventory` | Parses retained bytes and `index.dpkgSummaries`. §2.6 fixes the per-manager `firstLayer` basis. |
| `attribute` | index, fs, alignment, model, packages | `Attribution` | Package → path-heuristic → unattributed, in that order. |
| `junk` | index, fs, packages, attribution | `JunkFinding[]` | Build junk visible in final fs. Includes strippable ELF bytes. |
| `rules` | `AnalysisContext` | `Recommendation[]` | Resolves double counting. |
| `report` | `AnalysisContext`, `Recommendation[]`, `ReportMeta` | `Report` | JSON-serializable. Computes headline and top-N lists. |
| `pipeline` | `AnalyzeInput` | `Report` | Run order below. Worker-safe. |

Pipeline run order (fixed): `indexImage` or `parseHistoryJson` →
`parseBaseInspect` → `parseDockerfile` → `align` → `resolveFs` →
`hashCandidates` → `hashEntries` (pass 2, skipped when the candidate list is
empty, when `hash:false`, or when `crypto.subtle` is absent) → `detectWaste` →
`parsePackages` → `attribute` → `classifyJunk` → `recommend` → `buildReport`.
Hash results are written into a copy of `ImageIndex.files` before
`detectWaste`; the pre-hash index is not reused. The pipeline passes an
`onCapture` hook that discards; `tools/index-image.mjs` passes one that records.

Exported signatures (JSDoc; the names are part of the contract):

```js
// tar-reader.js
/** @param {ReadableStream<Uint8Array>} stream @returns {AsyncIterable<TarEntry>} */
export function readTar(stream) {}
// Consumer MUST fully read or cancel entry.body before requesting the next entry.
// The returned iterable also has `warnings: Warning[]` (tar-reader codes such as
// TAR_TRAILING_DATA) and `bytesRead: number`, the stream length once fully
// iterated (image-reader's LayerInfo.tarBytes).

// elf-probe.js
/** @param {{ elfTableLimit: number }} limits @returns {ElfProbe} */
export function createElfProbe(limits) {}
/** @typedef {{ push(chunk: Uint8Array): void, finish(): ElfInfo|null }} ElfProbe */

// image-reader.js
/** @param {ImageSource} source @param {ReaderOptions} opts @param {ReaderHooks} [hooks] @returns {Promise<ImageIndex>} */
export async function indexImage(source, opts, hooks) {}
/** @param {ImageSource} source @param {ImageIndex} index @param {number[]} files @param {ProgressFn} [onProgress] @returns {Promise<HashResult[]>} */
export async function hashEntries(source, index, files, onProgress) {}
// hashEntries regroups `files` by (path, size) itself and applies the
// first-chunk early exit of §4 rule 4. It never reads a file not listed.
// The returned array has a non-enumerable `warnings: Warning[]` (HASH_FAILED,
// SUBTLE_CRYPTO_UNAVAILABLE) for the pipeline to collect.

// dpkg-status.js
/** @param {Uint8Array} bytes @param {number} layer @returns {DpkgStatusSummary} */
export function summarizeDpkgStatus(bytes, layer) {}

// history-json.js
/** @param {string} text @returns {ImageIndex} */
export function parseHistoryJson(text) {}
/** @param {unknown} history config.history @returns {HistoryEntry[]} every `layer` null */
export function parseConfigHistory(history) {}
// image-reader builds ImageIndex.history with parseConfigHistory, then links layers.

// command-text.js
/** @param {string} createdBy @param {string[]|null} [shell] default ['/bin/sh','-c'] @returns {string} */
export function normalizeHistoryCommand(createdBy, shell) {}
/** @param {string} text @returns {string} */
export function normalizeDockerfileCommand(text) {}
/** @param {Instruction} ins @returns {string|null} null = not compared by text */
export function dockerfileCommandText(ins) {}
/** @param {Instruction} ins @returns {string[]|null} the shell to pass for this instruction */
export function prefixShell(ins) {}
/** @param {string} createdBy @param {string[]|null} [shell] @returns {string|null} */
export function historyKeyword(createdBy, shell) {}
/** @param {Instruction} ins @param {string} createdBy @returns {'text'|'position-only'} */
export function matchStrategy(ins, createdBy) {}

// base-inspect.js
/** @param {string} text @returns {BaseImageRef} */
export function parseBaseInspect(text) {}

// dockerfile.js
/** @param {string} text @returns {DockerfileModel} */
export function parseDockerfile(text) {}

// align.js
/** @param {ImageIndex} index @param {DockerfileModel|null} model @param {BaseImageRef|null} baseRef @returns {Alignment} */
export function align(index, model, baseRef) {}

// resolve-fs.js
/** @param {ImageIndex} index @returns {ResolvedFs} */
export function resolveFs(index) {}

// waste.js
/** @param {ImageIndex} index @param {ResolvedFs} fs @returns {number[]} file indices to hash */
export function hashCandidates(index, fs) {}
/** @param {ImageIndex} index @param {ResolvedFs} fs @param {Alignment} alignment @returns {WasteFinding[]} */
export function detectWaste(index, fs, alignment) {}

// elf-sections.js
/** @param {ElfInfo|null} elf @returns {ElfSectionsResult|Unparseable} */
export function describeElfSections(elf) {}
/** @param {Uint8Array} bytes a whole ELF file @returns {ElfSectionsResult|Unparseable} */
export function readElfSections(bytes) {}

// pkgdb/index.js
/** @param {string} path normalized @returns {string|null} a reader format, 'none' (captured, no reader yet), or null */
export function pkgdbFormat(path) {}
/** @param {{ path: string, bytes: Uint8Array, truncated: boolean }} captured CapturedFile or CaptureEvent @returns {PkgdbResult} */
export function readCaptured(captured) {}
// Every reader below takes (bytes: Uint8Array, opts: { truncated?: boolean }).
// pkgdb/dpkg.js
export function readDpkgStatus(bytes, opts) {}   // → DpkgStatusDb | Unparseable
export function readDpkgList(bytes, opts) {}     // → DpkgFileList | Unparseable
/** @param {string} path @returns {{ name: string, arch: string|null }|null} owner of var/lib/dpkg/info/<name>[:<arch>].list */
export function dpkgListOwner(path) {}
// pkgdb/apk.js
export function readApkInstalled(bytes, opts) {} // → ApkInstalledDb | Unparseable
export function readApkWorld(bytes, opts) {}     // → ApkWorld | Unparseable
// pkgdb/pip.js: opts.path, the RECORD's normalized image path, is required
export function readPipRecord(bytes, opts) {}    // → PipRecord | Unparseable
// pkgdb/npm.js
export function readPackageJson(bytes, opts) {}  // → PackageJson | Unparseable
// pkgdb/apt-history.js: bytes already decompressed
export function readAptHistory(bytes, opts) {}   // → AptHistory | Unparseable

// packages.js
/** @param {ImageIndex} index @param {ResolvedFs} fs @returns {PackageInventory} */
export function parsePackages(index, fs) {}

// attribute.js
/** @param {AnalysisContext} ctx (index, fs, alignment, model, packages) @returns {Attribution} */
export function attribute(ctx) {}

// junk.js
/** @param {AnalysisContext} ctx (index, fs, packages, attribution) @returns {JunkFinding[]} */
export function classifyJunk(ctx) {}

// rules/index.js
/** @param {AnalysisContext} ctx @returns {Recommendation[]} */
export function recommend(ctx) {}

// report.js
/** @param {AnalysisContext} ctx @param {Recommendation[]} recs @param {ReportMeta} meta @returns {Report} */
export function buildReport(ctx, recs, meta) {}

// pipeline.js
/** @param {AnalyzeInput} input @returns {Promise<Report>} */
export async function analyze(input) {}
```

```js
/**
 * @typedef {Object} ImageSource   Re-openable, range-readable byte source.
 * @property {number} size          total bytes
 * @property {string} name          display name (file name)
 * @property {(start?: number, end?: number) => ReadableStream<Uint8Array>} open
 *           bytes [start, end). Browser: Blob.slice().stream(). Node: fs stream → web stream.
 */

/**
 * @typedef {Object} AnalyzeInput
 * @property {ImageSource|null} source        docker save tar; null in degraded mode
 * @property {string|null} historyJson        docker history output; used only if source is null
 * @property {string|null} dockerfile         Dockerfile text
 * @property {string|null} baseInspect        optional: `docker inspect <base image>` JSON.
 *                                            The only exact source of the base boundary (§2.3).
 * @property {Partial<ReaderOptions>} [options]
 * @property {ProgressFn} [onProgress]
 */

/**
 * @typedef {Object} ReaderOptions
 * @property {number} captureFileLimit    default 16 MiB   per captured file; beyond → truncated
 * @property {number} captureTotalLimit   default 64 MiB   across the bytes the reader *retains*
 *                                                         (§2.1); bytes handed to onCapture and
 *                                                         then dropped are not counted
 * @property {number} elfTableLimit       default 1 MiB    per ELF file: the most section-table bytes captured,
 *                                                         the size of the pre-table `.shstrtab` buffer, and the
 *                                                         most `.shstrtab` bytes captured after the table
 * @property {number} elfTotalLimit       default 64 MiB
 * @property {number} jsonBlobLimit       default 4 MiB    manifest/config/index JSON blobs
 * @property {boolean} hash               default true     run pass 2 for size-collision candidates
 * @property {number} yieldEveryMs        default 50       await a macrotask at least this often
 */

/**
 * @typedef {Object} AnalysisContext   Accumulated by pipeline; every field null until produced.
 * @property {ImageIndex} index
 * @property {BaseImageRef|null} baseRef
 * @property {DockerfileModel|null} model
 * @property {Alignment} alignment
 * @property {ResolvedFs} fs
 * @property {WasteFinding[]} waste
 * @property {PackageInventory} packages
 * @property {Attribution} attribution
 * @property {JunkFinding[]} junk
 */

/**
 * @typedef {Object} TarEntry
 * @property {TarHeader} header
 * @property {ReadableStream<Uint8Array>} body   exactly header.size bytes; padding already stripped
 * @property {number} offset                     byte offset of the header block in the stream
 */
/**
 * @typedef {Object} TarHeader
 * @property {string} name          raw, after PAX/GNU long-name resolution, before normalization
 * @property {'0'|'1'|'2'|'3'|'4'|'5'|'6'|'7'|'S'} typeflag   '7' contiguous → treat as '0'; 'S' sparse
 * @property {number} size
 * @property {number} mode          full 16-bit field
 * @property {number} uid
 * @property {number} gid
 * @property {number} mtime         seconds, may be fractional from PAX
 * @property {string} linkname      raw, after PAX/GNU long-link resolution
 * @property {Object<string,string>} pax   remaining PAX records, if any
 */

/**
 * @typedef {Object} HashResult
 * @property {number} file          FileEntry index
 * @property {string|null} hash     'sha256c4:…' complete or 'sha256c4p1:…' partial, per the
 *                                  conventions at the top. null when the entry could not be
 *                                  re-read; warning HASH_FAILED.
 */

/**
 * @typedef {Object} ReaderHooks
 * @property {ProgressFn} [onProgress]
 * @property {(c: CaptureEvent) => void} [onCapture]   every captured copy in every layer, in
 *           layer then tar order, called before the reader decides what to retain. `bytes` is
 *           only valid during the call; a consumer that keeps it must copy it.
 */
/**
 * @typedef {Object} CaptureEvent
 * @property {string} path          normalized
 * @property {number} layer
 * @property {number} file          FileEntry index
 * @property {Uint8Array} bytes     truncated at captureFileLimit
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} BaseImageRef   Parsed `docker inspect` of the base image.
 * @property {string|null} id            `.Id`
 * @property {string[]} repoTags         `.RepoTags`
 * @property {string[]} diffIds          `.RootFS.Layers`, in order. The only field align() uses.
 * @property {Warning[]} warnings
 */

/** @typedef {(p: Progress) => void} ProgressFn */
/**
 * @typedef {Object} Progress
 * @property {'index'|'hash'|'parse'|'base-inspect'|'align'|'resolve'|'waste'|'packages'|'attribute'|'junk'|'rules'|'report'} phase
 * @property {number} bytesDone
 * @property {number} bytesTotal   0 if unknown
 * @property {string} detail       e.g. current layer digest
 */

/**
 * @typedef {Object} Warning
 * @property {string} code        UPPER_SNAKE, stable, listed per module in its file header
 * @property {'info'|'warn'|'error'} severity
 * @property {string} message     human sentence
 * @property {string} module      producing module name
 * @property {Object} [details]   JSON-safe
 */
```

---

## 2. Data shapes

### 2.1 ImageIndex

```js
/**
 * @typedef {Object} ImageIndex
 * @property {1} schemaVersion
 * @property {'tar'|'history-json'} sourceKind
 * @property {'legacy'|'oci'|null} layout
 * @property {string|null} imageId        'sha256:…' of the config blob
 * @property {string[]} repoTags
 * @property {string|null} architecture
 * @property {string|null} os
 * @property {LayerInfo[]} layers         bottom → top; only layers that have a blob
 * @property {HistoryEntry[]} history     config.history in order, including empty_layer entries
 * @property {FileEntry[]} files          all layers' entries; layer order, then tar order
 * @property {CapturedFile[]} captured    retained copies only, per the retention rules below
 * @property {DpkgStatusSummary[]} dpkgSummaries   one per layer that carried a dpkg status file,
 *                                        in layer order; never dropped by the capture budget
 * @property {ImageConfigSubset} config
 * @property {Warning[]} warnings
 */

/**
 * @typedef {Object} LayerInfo
 * @property {number} index
 * @property {string|null} diffId         config.rootfs.diff_ids[i]
 * @property {string|null} blobDigest     digest of the stored blob (manifest/index), null for legacy layer.tar
 * @property {string} blobPath            path of the blob inside the outer tar
 * @property {number} blobOffset          byte offset of the blob's data in the outer tar (pass 2 uses this)
 * @property {number} blobLength
 * @property {'none'|'gzip'} compression
 * @property {number} tarBytes            uncompressed tar stream length. NOT equal to `docker history` SIZE, which
 *                                        is disk usage in 4 KiB blocks (§5). history-json stores that SIZE here.
 * @property {number} contentBytes        Σ FileEntry.size for type 'file' in this layer  (§3)
 * @property {number} fileStart           files[fileStart, fileEnd) belong to this layer
 * @property {number} fileEnd
 * @property {number|null} history        matching HistoryEntry index; null on *every* layer when the
 *                                        counts do not reconcile (HISTORY_UNRECONCILED, §2.3)
 * @property {'exact'|'approximate'} sizePrecision   'exact' only for sizes read from the layer tar itself
 *                                        (sizeSource 'layer-tar'). Every history-json size is 'approximate',
 *                                        `--human=false` included: it is disk usage (§5).
 * @property {'layer-tar'|'history'} sizeSource   where tarBytes came from: the saved layer blob
 *                                        (image-reader) or `docker history` SIZE (history-json)
 */

/**
 * @typedef {Object} HistoryEntry
 * @property {number} index
 * @property {string|null} created        RFC3339 as stored
 * @property {string} createdBy           verbatim
 * @property {boolean} emptyLayer
 * @property {string|null} comment        e.g. 'buildkit.dockerfile.v0'
 * @property {number|null} layer          LayerInfo index; null when emptyLayer, and null on every
 *                                        entry when unreconciled (HISTORY_UNRECONCILED)
 */

/**
 * @typedef {Object} FileEntry
 * @property {number} layer
 * @property {number} ordinal             position within the layer tar, 0-based
 * @property {string} path                normalized. For whiteout/opaque: the *target* path (see below)
 * @property {'file'|'dir'|'symlink'|'hardlink'|'char'|'block'|'fifo'|'whiteout'|'opaque'} type
 * @property {number} size                header size for 'file'; 0 for every other type
 * @property {number} mode                low 12 bits of tar mode (perm + setuid/setgid/sticky)
 * @property {number} uid
 * @property {number} gid
 * @property {number} mtime               unix seconds, floored
 * @property {string|null} linkTarget     symlink target verbatim; hardlink target normalized; else null
 * @property {string|null} hash           set only by pass 2; complete or partial form, conventions above
 * @property {ElfInfo|null} elf           set in pass 1 whenever the ELF magic matches
 */
// Whiteout mapping (tar name → entry):
//   dir/.wh.name        → { type:'whiteout', path:'dir/name' }
//   dir/.wh..wh..opq    → { type:'opaque',   path:'dir' }
//   dir/.wh..wh.plnk.*  → dropped, warning AUFS_PLINK_IGNORED
// Root entry ('' after normalization) → dropped. Hardlink target in the same layer only.

/**
 * @typedef {Object} ElfInfo
 * @property {32|64} class
 * @property {'LE'|'BE'} endian
 * @property {number} type                e_type
 * @property {number} machine             e_machine
 * @property {ElfSection[]} sections      from the section header table; empty when `truncated`
 * @property {number} shstrndx
 * @property {boolean} namesKnown         true when `.shstrtab` was also captured (see the probe rule
 *                                        below), so every ElfSection.name is resolved. false → all names null.
 * @property {boolean} truncated          the section header table could not be captured: it is larger
 *                                        than `elfTableLimit`, the file ends before it, or it is
 *                                        malformed → `sections` empty and no strip prediction at all.
 *                                        Its position in the file never causes `truncated`.
 * @property {number|null} loadSegmentEnd  largest p_offset + p_filesz over PT_LOAD program headers;
 *                                        null when there are none or they could not be captured
 *                                        (larger than `elfTableLimit`, cut off, malformed, PN_XNUM)
 */
/**
 * @typedef {Object} ElfSection
 * @property {string|null} name           resolved through `.shstrtab`; null when namesKnown is false
 * @property {number} type                sh_type. 0 SHT_NULL, 2 SHT_SYMTAB, 3 SHT_STRTAB, 8 SHT_NOBITS
 * @property {number} flags               sh_flags. 0x2 = SHF_ALLOC
 * @property {number} offset              sh_offset, as stored
 * @property {number} size                sh_size; on-disk size, except SHT_NOBITS which occupies none
 * @property {number} link                sh_link
 */
// ELF probe (binding). The program header table (e_phoff, e_phentsize, e_phnum) is
// captured the same way as the section table, within `elfTableLimit`.
// `e_shoff`, `e_shnum` and `e_shentsize` come from the header,
// so the probe knows where the section header table is before the stream
// reaches it, and captures those bytes as they pass, wherever they are. GNU ld
// puts the table at the end of the file; Go's internal linker puts it near the
// start (offset 400 in fixture c), so a tail-only buffer is wrong. `.shstrtab`
// is located through the captured table: when it lies after the table it is
// captured as it passes (at most `elfTableLimit` bytes); when it lies before the table it must fall inside a
// rolling buffer of at most `elfTableLimit` bytes kept until the stream reaches
// `e_shoff`. Otherwise `namesKnown` is false. The probe never seeks and never
// retains the whole file.

/**
 * @typedef {Object} CapturedFile
 * @property {string} path
 * @property {number} layer               the layer this retained copy came from
 * @property {number} file                FileEntry index
 * @property {Uint8Array} bytes           in fixture JSON: base64 string under key `bytesBase64` instead
 * @property {boolean} truncated
 */

/**
 * @typedef {Object} DpkgStatusSummary    compact; produced on capture, one per layer
 * @property {number} layer
 * @property {DpkgStatusEntry[]} entries
 */
/**
 * @typedef {Object} DpkgStatusEntry      no Description, no dependency fields, no Conffiles
 * @property {string} name                Package
 * @property {string|null} arch           Architecture
 * @property {string|null} version        Version
 * @property {number|null} installedSizeKb   Installed-Size, as stored (KiB)
 * @property {string} state               third word of Status, e.g. 'installed', 'config-files'
 */

/**
 * @typedef {Object} ImageConfigSubset
 * @property {string[]|null} cmd
 * @property {string[]|null} entrypoint
 * @property {string|null} workingDir
 * @property {string|null} user
 * @property {string[]} env
 */
```

**Capture rules.** Pass 1 reads the body of every entry of type `'file'` whose
normalized path matches one of these patterns, in **every layer** in which it
appears. `*` = one path segment, `**` = any segments.

| Manager | Exact patterns |
|---|---|
| dpkg | `var/lib/dpkg/status`, `var/lib/dpkg/info/*.list` |
| apk | `lib/apk/db/installed`, `etc/apk/world` |
| pip | `**/site-packages/*.dist-info/RECORD`, `**/dist-packages/*.dist-info/RECORD` |
| node | `**/node_modules/*/package.json`, `**/node_modules/@*/*/package.json`, `**/node_modules/.package-lock.json`, plus any `package.json` and `package-lock.json` **not** under a `node_modules/` segment |
| apt log | `var/log/apt/history.log`, `var/log/apt/history.log.*` (rotated; may be gzip — captured raw, `packages` decompresses). `var/log/dpkg.log` is not captured (§8) |

Anything else is never read into memory.

**Retention (binding).** Capturing and retaining are separate. Every matched
copy in every layer is handed to `hooks.onCapture` as it streams. What the
reader itself keeps in `ImageIndex` is only:

| Path | Retained |
|---|---|
| `var/lib/dpkg/status` | Parsed on capture by `dpkg-status` into one `DpkgStatusSummary` per layer. Raw bytes kept for the **highest** layer's copy only, which is where `packages` reads Depends and Recommends. |
| `var/log/apt/history.log` and its rotations | Latest copy only: the highest-layer copy of each of those paths, retained raw. `packages` still decompresses gzipped rotations and orders them oldest → newest. |
| every other matched path | The copy from the **highest** layer in which that path appears. Lower copies are released once `onCapture` has seen them. |

`captureTotalLimit` counts retained bytes only. On overflow the reader releases
retained copies from the lowest layers first, emits `CAPTURE_BUDGET_EXCEEDED`
listing the dropped paths, and continues. `DpkgStatusSummary` objects are never
dropped: they are small and `Package.firstLayer` depends on them.

### 2.2 DockerfileModel

```js
/**
 * @typedef {Object} DockerfileModel
 * @property {string} text
 * @property {number} lineCount
 * @property {Stage[]} stages
 * @property {Instruction[]} instructions     document order, all stages, plus pre-FROM ARGs (stage:null)
 * @property {string|null} escapeChar        from `# escape=` directive
 * @property {ParseIssue[]} issues
 */

/**
 * @typedef {Object} Stage
 * @property {number} index
 * @property {string|null} name             `AS name`
 * @property {StageFrom} from
 * @property {number[]} instructions        indices, includes the FROM itself
 * @property {number} lineStart
 * @property {number} lineEnd
 * @property {boolean} isFinal
 */
/**
 * @typedef {Object} StageFrom
 * @property {string} raw                   the image or stage reference as written: flags and `AS name` removed
 * @property {string} rawLine               the whole FROM instruction verbatim (= its Instruction.raw,
 *                                          continuation lines included), for display
 * @property {string|null} image            'debian' — null when raw is a stage name
 * @property {string|null} tag
 * @property {string|null} digest
 * @property {number|null} stageRef         Stage index when FROM names an earlier stage
 * @property {string|null} platform
 */

/**
 * @typedef {Object} Instruction
 * @property {number} index
 * @property {number|null} stage
 * @property {'FROM'|'RUN'|'COPY'|'ADD'|'ENV'|'ARG'|'WORKDIR'|'USER'|'CMD'|'ENTRYPOINT'|'EXPOSE'|'VOLUME'|'LABEL'|'SHELL'|'STOPSIGNAL'|'HEALTHCHECK'|'ONBUILD'|'MAINTAINER'} keyword
 * @property {string} raw                   original source lines verbatim, continuations included
 * @property {string} args                  after keyword and flags; continuations joined; comments removed; heredoc bodies excluded
 * @property {Object<string,string|true>} flags  keys without the leading `--`. `--mount=…` → {mount:'…'};
 *                                          a flag with no value → true (`--link` → {link:true}); repeated
 *                                          values joined with '\n'. A bare occurrence of a flag that also
 *                                          has a value is ignored and reported (FLAG_REPEATED_BARE, warn).
 *                                          Values are never converted: `--link=false` → {link:'false'}.
 * @property {Heredoc[]} heredocs
 * @property {'shell'|'exec'|null} form     RUN/CMD/ENTRYPOINT only
 * @property {string[]|null} argv           exec form only
 * @property {ShellCommand[]|null} commands shell-form RUN only (see split rules)
 * @property {string[]} shell               the SHELL in effect: the stage's last valid SHELL so far (for a
 *                                          SHELL instruction, its own value), inherited through
 *                                          `FROM <stage>`, else ['/bin/sh','-c']. A base image's own SHELL
 *                                          is not known and never assumed. Pre-FROM ARGs: the default.
 * @property {number} lineStart             1-based, inclusive
 * @property {number} lineEnd
 * @property {boolean} producesLayer        RUN, COPY, ADD, WORKDIR → true; everything else false.
 *                                          A static expectation only: `align` uses history to decide
 *                                          which entries are layers and uses this only as a check (§2.3).
 */
/**
 * @typedef {Object} Heredoc
 * @property {string} delimiter
 * @property {string} body                  lines between marker and terminator, each + '\n'; leading tabs
 *                                          removed for `<<-`
 * @property {LineRange|null} bodyRange     line after the `<<EOF` marker line (or after the previous
 *                                          heredoc's terminator) through the line before the terminator;
 *                                          null when the body is empty. Consumers must handle null.
 * @property {LineRange} instructionRange   the instruction's first line through this heredoc's
 *                                          terminator line (for highlighting)
 */
/** @typedef {{ start: number, end: number }} LineRange   1-based, inclusive */
/**
 * @typedef {Object} ShellCommand
 * @property {number} index
 * @property {string} text                  trimmed
 * @property {'&&'|'||'|';'|'\n'|null} joiner   operator that preceded this command
 * @property {string|null} program          first word, or null if it starts with an assignment/keyword
 */
// Split rules: split shell-form RUN args on `&&`, `||`, `;`, and newline when outside
// single/double quotes and outside `$( )`/backticks. A pipeline is one command.
// Heredoc RUN (`RUN <<EOF … EOF`): body lines split on newline only.
// Give up: when the splitter meets a construct it does not model it sets
// `commands: null`, which means the whole RUN is one unit, and adds a ParseIssue
// with code SHELL_SPLIT_UNCERTAIN and severity 'warn'. Giving up is never an error.
// The constructs: `if`, `case … esac` (anywhere, including inside a substitution),
// `for`, `while`, `until`, `select`, `function` or `name()` definitions, a subshell
// `( )`, a `{ }` group, a background `&`, process substitution `<( )`/`>( )`, a
// command substitution (`$( )` or backticks) whose contents contain an unquoted `&&`,
// `||`, `;` or `|`, an unterminated quote or substitution, a stage SHELL that is not
// a POSIX shell (e.g. PowerShell), and a heredoc script whose shebang names a
// non-shell interpreter (e.g. Python). Arithmetic `$(( ))` is not a command
// substitution. Every other Instruction field is still populated.
// A give-up is never silent: every shell-form RUN with `commands: null` has
// exactly one SHELL_SPLIT_UNCERTAIN issue on its first line, whose message
// names the construct, and that code appears on no other line. (Exec-form RUN
// also has `commands: null`; that is not a give-up.) `#!/bin/sh`-style
// heredoc scripts are still split.
// `commands: null` costs only the per-command label; it must never disable
// package-database or apt-history attribution (§2.7).
/**
 * @typedef {Object} ParseIssue
 * @property {string} code                  UPPER_SNAKE, stable; listed in dockerfile.js's header
 * @property {'warn'|'error'} severity
 * @property {string} message               human sentence
 * @property {number} line                  1-based line the issue is about
 * @property {string|null} raw              verbatim source text of that instruction (continuation
 *                                          lines included) or line; null only when there is none
 */
// Non-ARG instructions before the first FROM, and unknown instructions, are
// left out of `instructions` and reported as 'error' issues carrying line and raw.
```

### 2.3 Alignment

```js
/**
 * @typedef {Object} Alignment
 * @property {'aligned'|'partial'|'mismatch'|'no-dockerfile'} status
 * @property {number|null} baseHistoryCount    history[0, n) are base image; null = unknown
 * @property {number|null} baseLayerCount      layers[0, k) are base image; null = unknown.
 *                                             This is the field size accounting uses (§3 rule 5).
 * @property {'diff-id-prefix'|'none'} baseBoundaryMethod
 * @property {number|null} finalStage          Stage index aligned against
 * @property {AlignmentPair[]} pairs           one per history entry; pairs[i].confidence === 'base' exactly when
 *                                             i < baseHistoryCount (boundary known) or the entry precedes the
 *                                             aligned region (boundary unknown, method 'before-window')
 * @property {number[]} unmatchedInstructions  aligned-sequence instruction indices (final stage and its
 *                                             `FROM <stage>` lineage) with no history entry
 * @property {'buildkit'|'legacy'|'mixed'|'unknown'} builder
 * @property {Warning[]} warnings
 */

/**
 * @typedef {Object} AlignmentPair
 * @property {number} history
 * @property {number|null} instruction
 * @property {number|null} layer
 * @property {'normalized'|'positional'|'base'|'none'} confidence   no 'exact' level (§2.3)
 * @property {string} method               short id: 'normalized', 'order', …
 * @property {string|null} note
 */
```

Confidence meanings (binding):

| Level | Meaning |
|---|---|
| `normalized` | A `text`-strategy pair (`matchStrategy`) whose instruction keyword equals `historyKeyword(createdBy, prefixShell(ins))` and whose `normalizeDockerfileCommand(dockerfileCommandText(ins))` equals `normalizeHistoryCommand(createdBy, prefixShell(ins))`. |
| `positional` | Matched by order only: a `position-only` instruction whose keyword agrees, or a `text` instruction whose text differs while keyword sequence and count are consistent. |
| `base` | Entry precedes the aligned region: below `baseHistoryCount` when the boundary is known (method `'diff-id-prefix'`), or before the first aligned pair when it is unknown (method `'before-window'`; the Dockerfile's instructions are the history's tail, so earlier entries are treated as the base's, but no byte is split on that account). Never matched to an instruction. |
| `none` | No match. |

Status rules (binding):

- `aligned`: every non-base history entry paired with a `text`-strategy instruction is `normalized`,
  every other non-base entry is `positional`, and `unmatchedInstructions` is empty.
- `partial`: at least one `text`-strategy pair is `positional`, no `none`, no unmatched.
- `mismatch`: any `none`, any unmatched instruction, or keyword order inconsistent
  with history order. Downstream: `Report.lineAttribution = false`; every `instruction`
  field in findings/recommendations is `null`; layer numbers still reported.
- `no-dockerfile`: model is null. Base pairs are still produced when a boundary
  is known; every other pair is `none`.
- Unreconciled history (`LayerInfo.history` null on every layer) forces
  `mismatch` whatever the text matching found.

**No byte-exact matching (binding).** `docker history` rewrites commands: it
wraps them in the active shell (`/bin/sh -c ` by default), prefixes
`|N VAR=value …` when ARGs are in scope, adds the legacy `#(nop) ` prefix, turns
tabs into spaces, and truncates them to 45 characters plus `…` without
`--no-trunc`. BuildKit also writes `RUN `/`COPY `/`ADD ` in front and
` # buildkit` after. Command text is therefore compared only in normalized form.
The Dockerfile text is the canonical copy of every command; `created_by` is
used only for alignment and is never displayed.

**Normalization algorithm (normative; `command-text.js`).**
`normalizeHistoryCommand(createdBy, shell)`, in exactly this order:

1. BuildKit envelope: when the entry starts with `RUN `, `COPY ` or `ADD `,
   strip that keyword and a trailing ` # buildkit`.
2. Strip a leading `|N VAR=value …` prefix (N = the number of assignments,
   written as digits), but only when `shell` follows the N assignments (with
   `shell` null: always). An ARG value containing whitespace makes the prefix
   ambiguous; the text is then left whole and cannot match.
3. Strip **exactly one** leading `shell.join(' ') + ' '` (skipped when
   `shell` is null). Never repeat it: `RUN /bin/sh -c 'x'` is recorded as
   `/bin/sh -c /bin/sh -c 'x'`, and one strip leaves what the Dockerfile says.
4. Strip a leading `#(nop) ` (legacy builder).
5. Collapse every whitespace run (spaces, tabs, newlines) to one space, then trim.

Order dependencies, which must not be "fixed": step 1 comes first because
BuildKit writes `RUN |2 A=1 /bin/sh -c cmd # buildkit`, so neither the prefix
nor the shell is at the start until `RUN ` is gone. Steps 2 and 3 are
order-dependent because both builders emit `|N …` *before* the shell. Step 4
follows step 3 because the legacy builder writes `<shell> #(nop) …`.

`normalizeDockerfileCommand(text)` is step 5 only, applied to
`dockerfileCommandText(ins)`, which picks the text the builder records
(measured on fixture `g`, below):

| Instruction | Text compared |
|---|---|
| RUN, exec form | `argv.join(' ')` |
| RUN, shell form, no heredoc | `args` |
| RUN whose `args` is a single `<<WORD` and that has one heredoc | the heredoc `body` (after `<<-` tab removal); null (position-only) when the body starts with `#!` |
| RUN, shell form, any other heredoc line | `args`, then for each heredoc `'\n' + body + delimiter` |
| COPY, ADD | `args` (the builders drop flags) |
| every other keyword | null |

`shell` is `prefixShell(ins)`: `Instruction.shell`, or null for an
exec-form RUN, which both builders record as the argv joined with spaces and
nothing in front. `historyKeyword(createdBy, shell)` gives the recorded
keyword: the leading BuildKit keyword; `RUN` for an entry starting with
`|N ` or with the shell; the word after `<shell> #(nop) `; otherwise null
(base-image entries such as `# debian.sh …`). A truncated entry
(history-json warning `HISTORY_TRUNCATED`) cannot match by text.

**Matching strategy per instruction (binding).**

| Strategy | Keywords | Why |
|---|---|---|
| `text` | RUN, COPY, ADD (BuildKit entries) | Layer-producing; a wrong pair misattributes real bytes, so the text must agree. |
| `position-only` | ENV, EXPOSE, CMD, ENTRYPOINT, LABEL, USER, VOLUME, STOPSIGNAL, HEALTHCHECK, SHELL, WORKDIR, ARG, ONBUILD, MAINTAINER | The builder rewrites the text (ENV is expanded, EXPOSE becomes `[80/tcp]`, CMD and SHELL become Go-style lists), so comparing it is meaningless, not merely unreliable. All of them are empty layers except WORKDIR, whose layer holds no file content on any fixture, so a mispair costs nothing in size attribution. |
| `position-only` | a RUN whose heredoc script starts with `#!` | Recorded as `/dev/pipes/<NAME>`; the text is gone. |
| `position-only` | COPY, ADD paired with a legacy-builder entry | Recorded as `#(nop) COPY file:<sha256> in <dest>`: a content hash, not the sources. |

`matchStrategy(ins, createdBy)` applies this table: `'text'` exactly when
`dockerfileCommandText(ins)` is non-null and, for COPY/ADD, `createdBy`
starts with `COPY `/`ADD ` (the BuildKit form). A `position-only` pair is
`positional` by design; it is not a failed text match.

**Measured history forms (fixture `g`, BuildKit, Docker 29.7.2).** With
`ARG GREETING=hello` in scope:

| Dockerfile | Recorded `created_by` |
|---|---|
| `RUN <<EOF` + body | `RUN \|1 GREETING=hello /bin/sh -c <body> # buildkit` (the `<<EOF` line and the terminator are not recorded) |
| `RUN <<-EOF` + tab-indented body | the same, with the leading tabs removed; a tab inside a line stays a tab |
| `RUN <<EOF` + `#!/bin/sh` body | `RUN \|1 GREETING=hello /bin/sh -c /dev/pipes/EOF # buildkit` |
| `RUN cat <<EOF > f` + body | `RUN \|1 … /bin/sh -c cat <<EOF > f\n<body>EOF # buildkit` |
| `RUN sh -e <<EOF` + body | the same shape as the line above |
| `RUN cat <<A > a && cat <<B > b` + two bodies | `RUN \|1 … /bin/sh -c <line>\n<bodyA>A\n<bodyB>B # buildkit` |
| `COPY <<EOF /path` | `COPY <<EOF /path # buildkit` (no `\|N` prefix) |
| `RUN ["/bin/sh", "-c", "echo exec"]` | `RUN \|1 … /bin/sh -c echo exec # buildkit` |
| `RUN /bin/sh -c 'x'` | `RUN \|1 … /bin/sh -c /bin/sh -c 'x' # buildkit` |
| `SHELL ["/bin/sh", "-o", "pipefail", "-c"]` | `SHELL [/bin/sh -o pipefail -c]` |
| a later RUN | `RUN \|1 … /bin/sh -o pipefail -c <cmd> # buildkit` |

The legacy builder (`DOCKER_BUILDKIT=0`, same Docker) parses heredocs but
drops their bodies (it ran `/bin/sh -c cat <<EOF > f` and the build failed),
so heredoc fixtures are BuildKit-only. For the non-heredoc forms it records
`|1 … <shell> <cmd>` for RUN (the argv joined for exec form),
`<active shell> #(nop)  KEYWORD …` for other instructions (the SHELL set by a
SHELL instruction is used here too), and
`/bin/sh -c #(nop) COPY file:<sha256> in <dest> ` for COPY, which names a
content hash instead of the sources and so never matches by text.

**Layer walk (binding).** The aligned instruction sequence is the final
stage's instructions (FROM excluded, since builders never record it),
preceded by the instructions of every stage it derives from through
`FROM <stage>`, whose entries are in the image's history too; pre-FROM ARGs
are never recorded and are left out. `align` first anchors that sequence to
the non-base entries by the longest order-preserving matching on
`normalized` equality (ties prefer later entries), then fills each stretch
between anchors by position: p instructions facing q entries pair
`positional` only when p = q and the keywords agree pairwise; otherwise the
stretch's instructions are unmatched and its entries `none`. In the leading
stretch the instructions claim its last p entries and earlier entries are
`base`; with a known boundary an unclaimed entry that is, or follows, a user
layer is `none`. Nothing is paired across a stretch whose shape is
unexplained, so an edit after the build is reported as a mismatch rather than
shifting later pairs. The history alone decides which entries are
layers: `HistoryEntry.emptyLayer` (config `empty_layer`, or SIZE 0 in
history-json). `Instruction.producesLayer` is a static expectation used only
as a check. When a paired instruction's `producesLayer` disagrees with its
entry's `!emptyLayer`, `align` emits warning `LAYER_EXPECTATION_MISMATCH`
(`details: { history, instruction }`), keeps the pair, and keeps the history's
answer (`AlignmentPair.layer`). It never skips, inserts or shifts a pair
because of `producesLayer`: one missed entry would move every later layer onto
the wrong line. Both builders record one entry for each of RUN, COPY, ADD,
WORKDIR, ENV, ARG, USER, EXPOSE, CMD and SHELL (checked on the fixtures); the
other instructions are assumed to do the same.

**Base boundary (binding).** The boundary is never guessed: not from
`created_by` text, not from timestamps, not from a `FROM` line. Its only source
is `baseRef`, a `docker inspect` of the base image.

- Let `k` be the length of the longest common prefix of `baseRef.diffIds` and
  `index.layers.map(l => l.diffId)`.
- `k === baseRef.diffIds.length` → exact boundary. `baseLayerCount = k`,
  `baseBoundaryMethod = 'diff-id-prefix'`, and `baseHistoryCount` = the smallest
  `i` with `history[i].layer !== null && history[i].layer >= k`, or
  `history.length` when no such `i` exists. Empty-layer entries between the last
  base layer and the first user layer therefore fall on the base side, except
  those the layer walk pairs with the Dockerfile's leading position-only
  instructions (`ARG`, `ENV`, …), over which `baseHistoryCount` moves down so
  that the `base` pairs are exactly the entries below it. Whether such an
  empty entry is the base's own (`CMD`) or the Dockerfile's cannot be read from
  the layers, so a position-only line added before the first command after the
  build is not detected. That never moves a byte, because empty entries carry
  no size.
- `k < baseRef.diffIds.length` → the inspected image is not this image's base.
  Warning `BASE_IMAGE_NOT_PREFIX` with `k`, and no boundary.
- No `baseRef`, or the prefix check failed → `baseHistoryCount` and
  `baseLayerCount` null, `baseBoundaryMethod = 'none'`, warning
  `BASE_BOUNDARY_UNKNOWN`, totals unsplit (§3 rule 5).

### 2.4 ResolvedFs

```js
/**
 * @typedef {Object} ResolvedFs
 * @property {Map<string, number>} visible     path → FileEntry index visible in the final fs (all types except whiteout/opaque)
 * @property {HiddenEntry[]} hidden            every FileEntry (type 'file'|'dir'|'symlink'|'hardlink'|device) not visible
 * @property {HardlinkGroup[]} hardlinks       groups of paths sharing bytes within one layer
 * @property {number} visibleBytes             Σ size of visible 'file' entries
 */
/**
 * @typedef {Object} HiddenEntry
 * @property {number} file
 * @property {'whiteout'|'opaque'|'overwrite'|'parent-hidden'|'type-change'} by
 * @property {number|null} hider              FileEntry index of the whiteout/opaque/overwriting entry; null for parent-hidden
 * @property {number} hiddenInLayer
 */
/** @typedef {{ layer: number, target: number, links: number[] }} HardlinkGroup   FileEntry indices; bytes live at target */
```

### 2.5 WasteFinding

```js
/**
 * @typedef {Object} WasteFinding
 * @property {string} id                       'W<n>'
 * @property {'deleted'|'opaque'|'overwritten'|'modified-copy'} kind
 * @property {'hash'|'unproven'|'n/a'} proof   modified-copy only: 'hash' or 'unproven'; others 'n/a'
 * @property {number} bytes
 * @property {number} storedIn                 layer holding the wasted bytes
 * @property {number} hiddenBy                 layer whose entry hides them
 * @property {'user'|'base-by-user'|'base'} scope
 * @property {number|null} storedInstruction   via Alignment; null if unaligned/base
 * @property {number|null} hidingInstruction
 * @property {number[]} files                  hidden FileEntry indices (all of them)
 * @property {string|null} directory           common prefix of files, for display
 */
```

Kind decision for a lower entry L at path P hidden by upper entry U (binding):

| Condition | kind / proof |
|---|---|
| U is a whiteout of P, or of an ancestor of P | `deleted` |
| U is an opaque marker on an ancestor of P | `opaque` |
| L is under a directory that U replaced with a non-directory | `overwritten` |
| both `'file'`, same size, both hashes **complete** and equal, any of mode/uid/gid/mtime differ | `modified-copy` / `hash` |
| both `'file'`, same size, the hashes prove **inequality** (two differing values of either form) | `overwritten` |
| both `'file'`, same size, no usable hash, any of mode/uid/gid differ | `modified-copy` / `unproven` |
| otherwise: identical re-copy, type change, or an mtime-only difference with no hash | `overwritten` |

`hashCandidates()` returns every `'file'` entry that shares (path, size) with a
`'file'` entry in a different layer. Nothing else is ever hashed in v1.

`overwritten` is the fallback kind and asserts **only** that the path was
written again in a later layer. It never asserts that the content changed, and
never that it stayed the same. No rule may read it as an identical copy (§2.9).

Scope, with `isBase(L) = Alignment.baseLayerCount !== null && L < Alignment.baseLayerCount`:
`isBase(storedIn) && !isBase(hiddenBy)` → `base-by-user`; both base → `base`;
else `user`. `baseLayerCount` null → every finding `user`. The warning
`BASE_BOUNDARY_UNKNOWN` for that case comes from `align` alone: `detectWaste`
returns findings and no warnings, so the report holds the code once.

### 2.6 PackageInventory

```js
/**
 * @typedef {Object} PackageInventory
 * @property {Package[]} packages
 * @property {InstallEvent[]} events
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} Package
 * @property {string} id                       '<manager>:<name>[:<arch>][@<location>]'
 * @property {'dpkg'|'apk'|'pip'|'npm'} manager
 * @property {string} name
 * @property {string|null} version
 * @property {string|null} arch
 * @property {string|null} location            site-packages dir or node_modules parent dir; null for dpkg/apk
 * @property {number|null} declaredBytes       Installed-Size / I: field; null if absent
 * @property {number} measuredBytes            Σ size of owned visible 'file' entries
 * @property {number[]} files                  owned FileEntry indices (visible only)
 * @property {number} firstLayer               see firstLayerBasis
 * @property {'db-diff'|'owned-files'} firstLayerBasis
 *   'db-diff'      dpkg only: the first layer whose DpkgStatusSummary lists it. Exact.
 *   'owned-files'  apk, pip, npm: the lowest layer holding one of its owned files, because
 *                  only the highest-layer copy of those databases is retained (§2.1).
 * @property {number|null} removedLayer         dpkg only ('db-diff'); null for every other manager
 * @property {string[]} depends                names
 * @property {string[]} recommends
 * @property {boolean|null} autoInstalled      dpkg: from apt history `automatic`; apk: not in world; npm: not in root deps; else null
 * @property {boolean|null} dev                npm only. First hit wins, in this order:
 *   `node_modules/.package-lock.json` entry with `dev:true`; then `package-lock.json` entry with
 *   `dev:true`; then membership of the root `package.json` `devDependencies`. A yarn or pnpm
 *   lockfile is not read in v1 → null.
 */
/**
 * @typedef {Object} InstallEvent
 * @property {'apt-history'} source
 * @property {number} layer                    layer whose captured log contains it
 * @property {string|null} commandLine
 * @property {string|null} startDate
 * @property {string[]} installed              package names (arch-stripped)
 * @property {string[]} removed
 * @property {string[]} upgraded
 */
```

Ownership: a file belongs to the package whose list names it. dpkg `.list`
directory lines own nothing. pip RECORD paths resolve relative to `location`.
npm owns every visible file under its `node_modules/<name>/` directory
excluding nested `node_modules/`.

### 2.7 Attribution

```js
/**
 * @typedef {Object} Attribution
 * @property {LayerAttribution[]} layers        one per LayerInfo
 */
/**
 * @typedef {Object} LayerAttribution
 * @property {number} layer
 * @property {number|null} instruction
 * @property {number} totalBytes                = LayerInfo.contentBytes
 * @property {AttributionGroup[]} groups
 * @property {number} unattributedBytes         totalBytes − Σ groups.bytes  (invariant, must hold)
 * @property {{ path: string, bytes: number }[]} unattributedTop   largest directories, ≤ 10
 */
/**
 * @typedef {Object} AttributionGroup
 * @property {Owner} owner
 * @property {number} bytes                     bytes stored in this layer (visible or not)
 * @property {number[]} files
 * @property {'certain'|'probable'|'weak'|'none'} confidence
 * @property {number|null} command              ShellCommand index within the RUN, if known
 * @property {'apt-history'|'path-match'|'order'|null} commandEvidence
 */
/**
 * @typedef {{ kind:'package', packageId: string }
 *         | { kind:'path-heuristic', rule: string, evidence: string }
 *         | { kind:'unattributed', directory: string }} Owner
 */
```

Confidence (binding): `certain` = package DB file list; `probable` = path
appears literally in the command text as a target; `weak` = timestamp or order
tiebreak only; `none` = unattributed group. A file is in exactly one group per
layer.

`Instruction.commands === null` (§2.2) removes only the per-command label:
`AttributionGroup.command` and `commandEvidence` are null. Owner and confidence
are untouched, so package-database and apt-history attribution still produce
`certain` groups. Path-heuristic matching falls back to searching the whole
`Instruction.args` text instead of one command's text, and still yields
`probable`.

### 2.8 JunkFinding

```js
/**
 * @typedef {Object} JunkFinding
 * @property {string} id                        'J<n>'
 * @property {JunkCategory} category
 * @property {number} bytes                     measured; for 'debug-symbols' the strippable bytes,
 *                                              not the file sizes. Lower bound when bytesMax is set.
 * @property {number|null} bytesMax             upper bound when the measurement is a range;
 *                                              null when the measurement is exact
 * @property {boolean} partial                  true when bytes < Σ file sizes (debug-symbols)
 * @property {number[]} files                   visible FileEntry indices
 * @property {number[]} layers                  layers holding those files
 * @property {number|null} instruction          of the layer holding most bytes
 * @property {string|null} packageId            when the whole finding is one package (compilers, dev deps)
 */
/**
 * @typedef {'apt-lists'|'apt-cache'|'apk-cache'|'pip-cache'|'npm-cache'|'pycache'|'docs'|'man'|'locale'
 *         |'headers'|'static-libs'|'compiler-toolchain'|'dev-dependencies'|'git-dir'|'debug-symbols'
 *         |'source-archives'|'test-dirs'|'logs'|'tmp'} JunkCategory
 */
```

A visible file is in at most one junk category (first match in the order
listed). Exact path lists per category live in `RULES-CATALOGUE.md`.
Strippable bytes for `debug-symbols`, per ELF file (binding). Always a
**range**: no sum of section sizes predicts `strip` exactly, because it also
drops alignment padding and writes a new `.shstrtab` and section table.
`SHT_NOBITS` sections (`type === 8`) occupy no file bytes and never count.

- `elf.truncated` → the file contributes nothing and is not listed at all.
- `bytes` (lower bound) = max(0, S − R), where S = Σ `size` over `type === 2`
  (SHT_SYMTAB) sections plus the `type === 3` (SHT_STRTAB) sections they
  reference through `link`, excluding `shstrndx`; and R = the size of the
  section at `shstrndx` + (number of sections × entry size, 64 for 64-bit and
  40 for 32-bit), the most `strip` can write back.
- `bytesMax` (upper bound) = `FileEntry.size` − Σ `size` over sections with
  `flags & 0x2` (SHF_ALLOC) and `type` not 0 or 8. `strip` keeps every
  allocated section's bytes, so it can never save more.
- Section names (`namesKnown`) are not used.

Measured (GNU strip, 102 unstripped ELF files from fixtures a, c and d: Go and
C executables, shared libraries including patchelf-rewritten numpy libraries,
`.o` and `.syso` objects; `fixtures/strip/`): the real saving lies inside
`[bytes, bytesMax]` for all 102. Rejected because each failed on those files:
the old named-section "exact" sum (within 1 % on 19 of 102), the old
non-ALLOC upper bound (94 failures), the old lower bound S (3), and "file size
− end of loaded content" (14: sections to strip can sit before an appended
segment, and `strip` does shorten the last PT_LOAD's p_filesz).

A finding covering several files sums both bounds.

### 2.9 Recommendation

```js
/**
 * @typedef {Object} Recommendation
 * @property {string} id                        'R<n>'
 * @property {string} rule                      catalogue id, table below
 * @property {1|2|3} tier
 * @property {string} title
 * @property {number[]} instructions            targets; [] when lineAttribution false
 * @property {number[]} layers
 * @property {Prediction} prediction
 * @property {Claim[]} claims                   finding ids whose bytes this prediction is built from
 * @property {boolean} countsTowardTotal        false when superseded
 * @property {string|null} supersededBy         Recommendation id
 * @property {'none'|'improves'|'may-slow'} cache
 * @property {string|null} cacheReason          required when cache === 'may-slow'
 * @property {string|null} breakage             known-breakage note, required for tier 2 and 3
 * @property {Rewrite|null} rewrite
 * @property {string[]} evidence                one sentence each, measured facts only
 */
/**
 * @typedef {{ kind:'exact', bytes: number }
 *         | { kind:'range', min: number, max: number, basis: string }
 *         | { kind:'none', reason: string }} Prediction
 */
/** @typedef {{ source:'waste'|'junk', id: string, bytes: number }} Claim */
/** @typedef {{ lineStart: number, lineEnd: number, replacement: string }} Rewrite */
```

Rule catalogue ids fixed for v1 (paths and wording in `RULES-CATALOGUE.md`):

| rule | tier | prediction | cache |
|---|---|---|---|
| `merge-create-delete` | 1 | exact | may-slow |
| `clean-apt-same-run` | 1 | exact | none |
| `clean-apk-cache` | 1 | exact | none |
| `pip-no-cache-dir` | 1 | exact | none |
| `cache-mount` | 1 | exact | improves |
| `copy-chown` | 1 | exact | none |
| `dockerignore-git` | 1 | exact | none |
| `no-install-recommends` | 2 | range | none |
| `remove-docs` | 2 | exact | none |
| `strip-binaries` | 2 | range | none |
| `remove-dev-deps` | 2 | exact | none |
| `multi-stage-split` | 3 | range | may-slow |
| `remove-compilers` | 3 | range | none |
| `base-swap-alpine` | 3 | none | none |
| `base-swap-distroless` | 3 | none | none |
| `reorder-instructions` | 3 | none | improves |

Constraints enforced by tests: tier 1 → `exact`; tier 2 → `exact`|`range`;
tier 3 → `range`|`none`. `strip-binaries` is always a `range` built from the
summed bounds of the `debug-symbols` findings it claims. Double counting: when two recommendations
claim the same finding id, the lower tier keeps it; tie → larger prediction
keeps it; the other gets `countsTowardTotal:false`, `supersededBy` set, and its
prediction recomputed without the lost claims (may become `none`).

Two further binding constraints:

- **No rule may claim an `overwritten` waste finding as an identical copy.**
  `copy-chown` claims `modified-copy` findings only, of either proof.
  `merge-create-delete` claims `deleted` and `opaque` findings only. A rule
  whose logic needs "the same bytes written twice" has no evidence for it in v1
  and must not fire.
- **Degraded mode produces no recommendations.** With `files: []` there are no
  waste and no junk findings, and every `Claim.source` is `'waste'` or
  `'junk'`, so no rule can build a claim. `Report.recommendations` is `[]` and
  every `Headline` number is 0. No `Prediction` is ever derived from
  `sizePrecision: 'approximate'` data.

### 2.10 Report

```js
/**
 * @typedef {Object} Report
 * @property {1} schemaVersion
 * @property {string} generatedAt
 * @property {ReportMeta} meta
 * @property {'full'|'history-only'} mode
 * @property {boolean} lineAttribution         false when Alignment.status is 'mismatch' | 'no-dockerfile'
 * @property {{ id: string|null, tags: string[], architecture: string|null, layout: string|null }} image
 * @property {Totals} totals
 * @property {Alignment} alignment
 * @property {LayerReport[]} layers
 * @property {InstructionReport[]} instructions   final stage only; [] without Dockerfile
 * @property {{ findings: WasteFinding[], byScope: { user: number, baseByUser: number, base: number }, total: number }} waste
 * @property {{ findings: JunkFinding[], total: number }} junk
 * @property {PackageInventory} packages
 * @property {Attribution} attribution
 * @property {Recommendation[]} recommendations   sorted tier asc, then bytes desc
 * @property {Headline} headline
 * @property {Warning[]} warnings                  all modules, in pipeline order
 */
/** @typedef {{ sourceName: string|null, sourceBytes: number|null, dockerfileProvided: boolean,
 *              baseInspectProvided: boolean, hashingRan: boolean, engineVersion: string }} ReportMeta */
/** @typedef {{ contentBytes: number, tarBytes: number, layerCount: number, fileCount: number }} SizeBucket */
/**
 * @typedef {Object} Totals
 * @property {SizeBucket} all
 * @property {SizeBucket|null} base           null when boundary unknown
 * @property {SizeBucket|null} user
 * @property {number} visibleBytes
 * @property {number} wasteBytes              all exact waste kinds
 * @property {boolean} boundaryKnown
 */
/**
 * @typedef {Object} LayerReport
 * @property {number} layer
 * @property {number|null} history
 * @property {number|null} instruction
 * @property {boolean} isBase
 * @property {number} contentBytes
 * @property {number} tarBytes
 * @property {number} wastedHere              bytes stored here that are hidden later
 * @property {{ path: string, bytes: number }[]} topDirs   ≤ 10, depth ≤ 3
 */
/**
 * @typedef {Object} InstructionReport
 * @property {number} instruction
 * @property {number[]} layers
 * @property {number} contentBytes
 * @property {number} wastedBytes
 * @property {AttributionGroup[]} groups      merged across its layers, sorted bytes desc
 */
/**
 * @typedef {Object} Headline
 * @property {number} tier1Bytes              Σ exact predictions, tier 1, countsTowardTotal
 * @property {number} tier2ExactBytes
 * @property {{ min: number, max: number }} tier2Range
 * @property {number} tier3Count
 * @property {string} text                    'Tier 1 changes reach X MB. Further savings need structural changes you must verify.'
 */
```

### 2.11 Package-database and ELF section readers

Pure, synchronous readers of raw bytes. `packages` reads captured files only
through `pkgdb/`. `elf-sections` labels sections; no byte count in a finding
or prediction comes from it (strip savings are the §2.8 range).

Rules (binding):

- A reader never throws, whatever it is given, and never guesses. Input that
  breaks its format is `Unparseable` as a whole: never partly read, never
  repaired. An absent optional field is `null`.
- `opts.truncated` (`CapturedFile.truncated`) → `TRUNCATED`, whatever the bytes.
- Text formats: not a `Uint8Array` → `NOT_BYTES`; gzip magic → `GZIP` (the
  caller decompresses a rotated log first); invalid UTF-8 or a NUL byte →
  `NOT_TEXT`; a leading byte-order mark → `SYNTAX` (package.json drops it, as
  npm does); a non-empty file whose last line is not terminated →
  `NO_FINAL_NEWLINE` (each of these tools ends every line with `\n`;
  package.json excepted). `.list` lines are raw file names and are decoded
  line by line the way tar-reader decodes entry names, so they compare equal
  to `FileEntry.path`.
- Each reader follows what its package manager accepts, and is stricter where
  that is unclear; the per-format rules are in each module's header.
- `Unparseable.reason` codes: `NOT_BYTES`, `TRUNCATED`, `GZIP`, `NOT_TEXT`,
  `NO_FINAL_NEWLINE`, `SYNTAX`, `DUPLICATE`, `MISSING_FIELD`, `BAD_VALUE`,
  `UNKNOWN_FIELD`, `BAD_JSON`, `BAD_SHAPE`, `BAD_PATH`, `NOT_ELF`,
  `ELF_TABLE_NOT_CAPTURED`, and from `readCaptured` `NO_READER` (a captured
  path without a reader in this version: package-lock.json,
  node_modules/.package-lock.json) and `UNKNOWN_FORMAT`. Since §8 both lockfiles have a reader and nothing gives `NO_READER`.
- ELF flags: `debug` is binutils' own test (BFD: a non-allocated section
  named `.debug*`, `.gnu.debuglto_.debug_*`, `.gnu.linkonce.wi.*`,
  `.zdebug*`, `.line*`, `.stab*` or `.gdb_index`); `symbols` is SHT_SYMTAB,
  SHT_SYMTAB_SHNDX and the SHT_STRTAB a SHT_SYMTAB links to (not the
  section-name table). A section is never both. SHT_NULL and the
  section-name table are never debug; any other non-allocated section's
  `debug` is null when names were not captured.

```js
/**
 * @typedef {Object} Unparseable            what every reader returns for input it cannot read
 * @property {'unparseable'} status
 * @property {string} format                 the reader's format ('unknown' from readCaptured)
 * @property {string} reason                 UPPER_SNAKE, one of the codes above
 * @property {string} message                human sentence
 * @property {number|null} line              1-based line of the problem; null when there is none
 */
/** @typedef {DpkgStatusDb|DpkgFileList|ApkInstalledDb|ApkWorld|PipRecord|PackageJson|AptHistory|Unparseable} PkgdbResult */

/**
 * @typedef {Object} DpkgStatusDb
 * @property {'ok'} status
 * @property {'dpkg-status'} format
 * @property {DpkgRecord[]} packages        stanza order
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} DpkgRecord
 * @property {string} name                  Package
 * @property {string|null} arch             Architecture; null when absent or empty
 * @property {string|null} version          required unless the state is not-installed or half-installed
 * @property {string|null} multiArch        'no'|'same'|'foreign'|'allowed'
 * @property {number|null} installedSizeKb  Installed-Size as stored (KiB, not bytes)
 * @property {string} want                  the three words of Status
 * @property {string} flag
 * @property {string} state
 * @property {DpkgRelation[][]} depends     clauses, each a list of `|` alternatives
 * @property {DpkgRelation[][]} preDepends
 * @property {DpkgRelation[][]} recommends
 * @property {string} listName              base name of its info files: 'name:arch' for Multi-Arch: same, else 'name'
 * @property {number} line                  first line of the stanza
 */
/** @typedef {{ name: string, arch: string|null, op: string|null, version: string|null }} DpkgRelation */
/**
 * @typedef {Object} DpkgFileList
 * @property {'ok'} status
 * @property {'dpkg-list'} format
 * @property {string[]} paths               normalized, file order, the root dropped; directories included
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} ApkInstalledDb
 * @property {'ok'} status
 * @property {'apk-installed'} format
 * @property {ApkRecord[]} packages         database order
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} ApkRecord
 * @property {string} name                  P
 * @property {string} version               V
 * @property {string|null} arch             A
 * @property {number|null} installedBytes   I
 * @property {number|null} packageBytes     S, the size of the .apk file
 * @property {string|null} origin           o
 * @property {string[]} depends             D atoms, verbatim
 * @property {string[]} provides            p atoms
 * @property {string[]} replaces            r atoms
 * @property {string[]} files               F + '/' + R, normalized, database order
 * @property {string[]} dirs                F values, normalized ('' = the root)
 * @property {number} line                  first line of the package
 */
/**
 * @typedef {Object} ApkWorld
 * @property {'ok'} status
 * @property {'apk-world'} format
 * @property {{ raw: string, name: string, conflict: boolean }[]} atoms
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} PipRecord
 * @property {'ok'} status
 * @property {'pip-record'} format
 * @property {string} name                  from the dist-info directory name, as written
 * @property {string} normalizedName        PEP 503
 * @property {string} version
 * @property {string} location              the site-packages or dist-packages directory
 * @property {{ path: string, resolved: string, hash: string|null, size: number|null }[]} files
 *                                          path as written; resolved = the image path
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} PackageJson
 * @property {'ok'} status
 * @property {'package-json'} format
 * @property {string|null} name
 * @property {string|null} version
 * @property {NpmDependency[]} dependencies
 * @property {NpmDependency[]} devDependencies
 * @property {NpmDependency[]} optionalDependencies
 * @property {NpmDependency[]} peerDependencies
 * @property {string[]} inBoth              names in both dependencies and devDependencies (npm installs them as production)
 * @property {Warning[]} warnings
 */
/** @typedef {{ name: string, spec: string }} NpmDependency   file order */
/**
 * @typedef {Object} AptHistory
 * @property {'ok'} status
 * @property {'apt-history'} format
 * @property {AptEvent[]} events            file order
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} AptEvent
 * @property {number} line                  line of its Start-Date
 * @property {string} startDate             verbatim
 * @property {string|null} endDate          null when apt did not finish the run
 * @property {string|null} commandLine
 * @property {string|null} requestedBy
 * @property {string|null} error
 * @property {AptChange[]} install
 * @property {AptChange[]} reinstall
 * @property {AptChange[]} upgrade
 * @property {AptChange[]} downgrade
 * @property {AptChange[]} remove
 * @property {AptChange[]} purge
 */
/**
 * @typedef {{ name: string, arch: string|null, version: string, fromVersion: string|null, automatic: boolean }} AptChange
 *   version: the version installed, removed or upgraded to; fromVersion: the old one (Upgrade, Downgrade)
 */
/**
 * @typedef {Object} ElfSectionsResult
 * @property {'ok'} status
 * @property {'elf-sections'} format
 * @property {32|64} class
 * @property {'LE'|'BE'} endian
 * @property {number} type                  e_type
 * @property {number} machine               e_machine
 * @property {boolean} namesKnown
 * @property {ElfSectionRow[]} sections     table order; [] when the file has no section table
 * @property {number|null} debugBytes       Σ fileBytes of debug sections; null when any debug flag is null
 * @property {number} symbolBytes           Σ fileBytes of symbols sections
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} ElfSectionRow
 * @property {number} index
 * @property {string|null} name
 * @property {number} type                  sh_type
 * @property {number} flags                 sh_flags
 * @property {number} size                  sh_size
 * @property {number} fileBytes             sh_size, 0 for SHT_NOBITS
 * @property {boolean|null} debug
 * @property {boolean} symbols
 */
```

---

## 3. Size accounting rules

1. **"Size" is `contentBytes`**: Σ `FileEntry.size` over `type === 'file'`.
   Every other type contributes 0. Sparse files use the logical header size
   (warning `SPARSE_ENTRY`).
2. `tarBytes` is reported alongside for reconciliation with `docker history`
   and is never used in predictions.
3. **Hard links count once**, at `HardlinkGroup.target`. A group's bytes are
   waste only when *every* path in the group is hidden.
4. **Identity (tested on every fixture):**
   `Σ layers.contentBytes === visibleBytes + Σ waste.bytes`.
   Every `'file'` entry is either visible or in exactly one WasteFinding.
5. **Base vs user**: layer *L* is base iff `Alignment.baseLayerCount !== null
   && L < Alignment.baseLayerCount`. The boundary comes only from the aligner,
   which derives it only from a `docker inspect` of the base image (§2.3).
   `baseLayerCount` null → `boundaryKnown:false`, `Totals.base` and
   `Totals.user` null, every `WasteFinding.scope` is `user`; nothing is guessed.
6. Attribution bytes are *stored* bytes per layer (visible or later wasted).
   Junk bytes are *visible* bytes. Waste bytes are *hidden* bytes. The three
   never sum together; recommendations claim from waste and junk only.
7. Predictions are uncompressed. Compressed size never appears in a `Prediction`.

---

## 4. Memory and performance rules

1. **Never** buffer the outer tar, a layer blob, or an entry body, with the
   exceptions in rule 5. `ImageSource.open()` is the only read primitive.
2. **Pass 1** reads the outer tar once, sequentially. Manifest/index JSON may
   appear *after* the blobs, so the reader parses every blob as it passes:
   gzip magic `1f 8b` or `ustar` at offset 257 → layer tar (streamed through
   `DecompressionStream('gzip')` when gzipped, then `readTar`); JSON blobs
   ≤ `jsonBlobLimit` retained; anything else drained. Layer order and identity
   are resolved from manifest + config at end of stream. Unknown magic in
   `blobs/` → `UNSUPPORTED_LAYER_ENCODING` (zstd lands here).
3. **Hashing.** Chunked native SHA-256 through `globalThis.crypto.subtle.digest`,
   the same call in the browser and under Node. No `node:crypto`, no vendored
   hash library. The chunk size is a fixed 4 MiB constant, not an option:
   changing it changes every hash value. A file's complete value is
   `SHA-256(d₀ ‖ d₁ ‖ …)` where `dᵢ = SHA-256(chunk i)`, applied uniformly, so a
   single-chunk file's value is **not** its plain SHA-256 and must never be
   presented as a content digest.
4. **Pass 2** runs only if `hashCandidates()` is non-empty. It reopens only the
   layers holding candidates via `open(blobOffset, blobOffset+blobLength)` and
   streams past non-candidate entries. Within each (path, size) group it
   compares first-chunk digests first: an entry whose first-chunk digest is
   unique in its group is already proven different, so it is not read further
   and its `HashResult` carries the partial form. Only entries sharing a
   first-chunk digest are read to the end and reported complete. A file of
   4 MiB or less has one chunk, so it is always reported complete.
5. Retention caps, all from `ReaderOptions`: retained captured bytes (§2.1),
   the ELF section-table and `.shstrtab` buffers, JSON blobs. Exceeding a cap sets `truncated` or
   releases a retained copy with a warning. It never throws.
6. `FileEntry` objects are plain; strings are not interned. Target: 100k
   entries ≤ 60 MB heap. Above 1M entries emit `LARGE_IMAGE` and continue.
7. Engine yields to the event loop at least every `yieldEveryMs`. The engine
   must run unchanged inside a Web Worker (the UI's problem to spawn one).
8. No module other than `image-reader` and `pipeline` may be async.
9. `crypto.subtle` is undefined outside a secure context. When it is absent the
   pipeline skips pass 2, emits `SUBTLE_CRYPTO_UNAVAILABLE`, and every
   modified-copy finding degrades to `proof:'unproven'`. Analysis still
   completes and `ReportMeta.hashingRan` is false.
10. `ResolvedFs.visible` is a `Map`; per-path lookups are O(1). No module walks
    `files` more than a constant number of times.

---

## 5. Test strategy

Layout (as built; this is what the tests read):

```
tests/
  runner.js         test(name, fn), assert.*, collects results; zero deps
  env.js            FIXTURE_NAMES; readText(path) / readRepoFile(path) (null when absent);
                    loadIndexDump(name) → fixtures/index/<name>.json.
                    browser: fetch relative to the repo; Node: fs. Selected by `typeof process`.
                    (Also gunzip/parseIndexGz/loadFixture for a gzipped layout that no
                    committed fixture uses; only a synthetic harness test calls them.)
  all.js            imports every *.test.js; default export runs them
  node.js           `node tests/node.js [--filter TEXT]` → exit code 1 on failure
  helpers/tar-builder.js    in-memory tar writer (ustar, PAX, GNU long, hardlink, whiteout, gzip)
  helpers/elf-builder.js    synthetic ELF files
  helpers/source.js         bytesToSource(Uint8Array) → ImageSource
  <module>.test.js
tests.html          imports tests/all.js, renders results. The only file with DOM code.
fixtures/
  dockerfiles/<name>.Dockerfile   the Dockerfile each image was built from (a-legacy uses
                                  a.Dockerfile); apps/<app>/ holds the build contexts
  index/<name>.json               ImageIndex of the image, pass 1 (hash null), written by
                                  tools/dump-index.mjs: plain JSON, one array element per
                                  line; captured[].bytes replaced by byteLength, so no file
                                  contents; dpkgSummaries and ElfInfo kept
  history/<name>.json             verbatim `docker history --no-trunc --human=false
                                  --format '{{json .}}'`
  history/<name>.human.json       the same without --human=false
  base-inspect/<name>.json        verbatim `docker image inspect <base image of the final stage>`, as
                                  fixtures.sh writes base-inspect.json; the only source of the base boundary
  expected/<name>.json            hand-verified assertions (fields below); each module's fields are added
                                  when that module lands (alignment fields since step 7)
  strip/<name>.tsv                path, size, size after GNU strip (or FAILED) for every
                                  unstripped ELF file of fixtures a, c and d (§2.8)
  captured/<name>.json            ImageIndex.captured of fixtures a, c, d and e with the bytes
                                  (`bytesBase64`, §2.1), written by tools/dump-captured.mjs; what the
                                  pkgdb tests read
  readelf/<name>.tsv              GNU binutils' view of ELF files of a, c, d and e (every one of c and e;
                                  of a and d the strip/ files plus every 50th): readelf -hW/-tW fields,
                                  objdump -h's DEBUGGING flag, and what strip --strip-debug and
                                  --strip-all remove; written by tools/readelf-reference.mjs; the
                                  reference for elf-probe and elf-sections
fixtures.sh         builds each image and writes ~/diet-fixtures/<name>/ (outside the repo):
                    image.tar, Dockerfile, history.json, history-human.json, inspect.json,
                    base-inspect.json, layers.tsv, build.log, context/; plus c/readelf.txt,
                    c/strip.json, f/markers.txt. tools/dump-index.mjs --fixtures then
                    writes fixtures/index/; history files are copied by hand (README).
```

`fixtures/expected/<name>.json` and `fixtures/base-inspect/<name>.json` were
added with step 7 (align).

Rules:

- A committed index dump never contains file contents. Committed size limit
  20 MB per dump (the largest is 6.6 MB). Package-database bytes are
  committed only under `fixtures/captured/` (fixtures a, c, d, e; 2.7 MB).
- Dumps are regenerated **only** when the index format changes, never as part
  of a normal test run. `fixtures.sh` needs Docker; the committed files under
  `fixtures/` are what CI and `tests.html` read.
- `tools/dump-index.mjs` uses `image-reader` itself. The reader is therefore
  validated separately by: (a) synthetic tars from `tar-builder`, (b)
  `layers.tsv`, which `fixtures.sh` writes from the saved layer blobs
  (per layer: `tarBytes`, `contentBytes`, entry count, blob path), compared
  to `LayerInfo` (exact match).
- **Measured fact:** `docker history` SIZE is disk usage in 4 KiB blocks. On
  every fixture layer it is above the layer's tar length, by 0.08 % (a 9 MiB
  layer of `f`) up to 540 % (small layers: 16 384 vs 2 560 bytes). It is never
  a reference for tar or content sizes, and no accuracy test (the 3 % test
  below included) may be computed from it. Real sizes come from the layer tar:
  `layers.tsv`, or `LayerInfo` with `sizeSource: 'layer-tar'`.
- `expected.json` fields: `alignmentStatus`, `baseHistoryCount`,
  `baseLayerCount`, `baseBoundaryMethod`, `builder`, `totals`, `wasteByKind`,
  `junkByCategory`, `packagesCount`, `mustRecommend[]` (rule ids),
  `mustNotRecommend[]`, and for `a`: `realSizeAfterFix` = Σ `contentBytes`
  in `a-fixed`'s `layers.tsv` (uncompressed). `docker inspect .Size` is not
  used: with the containerd image store it is the compressed size.
- Invariants run on every fixture (`tests/invariants.test.js`): §3 rule 4;
  attribution sum per layer; junk categories disjoint; tier↔prediction table;
  every claim id exists; no finding claimed twice among `countsTowardTotal`.
- Accuracy test: `Σ tier-1 exact predictions on a` within 3 % of
  `a.totals.all.contentBytes − a-fixed.totals.all.contentBytes`, both from
  `sizeSource: 'layer-tar'` indexes, never from history sizes.
- Real multi-GB tar tests are local only: `tests/node.js --tar path.tar`
  runs `analyze` and prints peak RSS; skipped when absent.
- Browser run needs a static server on `localhost`: ES modules do not load from
  `file://` in Chromium, and `crypto.subtle` needs a secure context. Any of
  `python3 -m http.server`, `npx serve`. Document in README.

---

## 6. Build order and acceptance criteria

Each step is independently implementable from this file plus the named spec.
"AC" = acceptance criteria; all must pass in both Node and `tests.html`.

| # | Module | AC |
|---|---|---|
| 0 | `types.js`, `errors.js`, `tests/runner.js`, `env.js`, `all.js`, `node.js`, `tests.html` | One trivial test passes in Node and browser. `env.js` reads repository files (fixtures/index, dockerfiles, history) in both environments; `gunzip` works through `DecompressionStream('gzip')` in both. |
| 1 | `tar-reader` | ustar, PAX (long path, long link, size > 8 GiB, mtime float), GNU longname/longlink, all types, end-of-archive, trailing garbage warning. Truncated → `TRUNCATED_TAR` with byte offset. Synthetic 1 GiB entry streams with heap growth < 10 MB. |
| 2 | `elf-probe` | 32/64-bit, LE/BE headers. Table at the end with `.shstrtab` just before it (GNU ld) → `namesKnown:true` with every `ElfSection.name` resolved. Table near the start with `.shstrtab` at the end (Go internal linker, fixture `c`) → the same, never `truncated`. `.shstrtab` before the table and outside the pre-table buffer → `namesKnown:false`, names null, sections still present. Table larger than `elfTableLimit`, or cut off by the end of the file → `truncated:true`, `sections:[]`. `SHT_NOBITS` contributes 0. `ElfSection.offset` is sh_offset; `loadSegmentEnd` is the largest PT_LOAD end (null without program headers). For every file in `fixtures/strip/` (102 real GNU strip results, `hello-api` of fixture `c` among them) the real saving lies inside the §2.8 range. |
| 3 | `image-reader`, `dpkg-status` | Legacy and OCI layouts; gzip and uncompressed layers; manifest after blobs; whiteout/opaque mapping; capture patterns exact. `onCapture` fires once per matched copy per layer in layer then tar order; `ImageIndex.captured` keeps only the highest-layer copy; `dpkgSummaries` has one entry per layer carrying a dpkg status, and survives a forced `CAPTURE_BUDGET_EXCEEDED`. `blobOffset`/`blobLength` correct, so pass 2 reads back the same entries. Composite hash matches an independently computed value for a file above 4 MiB, and equals `SHA-256(SHA-256(content))` for a single-chunk file. `hashEntries` reads only requested files and returns the partial form for group-unique first chunks. Output equals the committed `fixtures/index/<name>.json` for every fixture, and every LayerInfo has `sizePrecision:'exact'`, `sizeSource:'layer-tar'`. Two images present → `MULTI_IMAGE_TAR`; a normal single-image `docker save` with a BuildKit attestation manifest → one image, accepted; one manifest with several `RepoTags` → accepted; OCI index entries whose blobs are absent → ignored. zstd → `UNSUPPORTED_LAYER_ENCODING`. |
| 4 | `dockerfile` | Continuations, comments inside continuations, `escape` directive, heredocs (incl. `COPY <<EOF`) with both line ranges, exec/shell forms, flags (bare flag → `true`; a bare repeat of a valued flag → `FLAG_REPEATED_BARE`), `AS` stages, `StageFrom.rawLine`, `Instruction.shell` through SHELL and `FROM stage`, `COPY --from`, ONBUILD. Line numbers exact on every fixture Dockerfile. Every ParseIssue has `code`, `line` and `raw`. Shell split cases: quotes, simple `$( )` and backticks, pipes, `\` newline. Every give-up construct in §2.2 → `commands:null` plus exactly one `SHELL_SPLIT_UNCERTAIN` warning naming the construct, with every other field still populated. |
| 5 | `history-json`, `command-text` | Both `{{json .}}` line format and JSON array. Truncated output (no `--no-trunc`) → `HISTORY_TRUNCATED`. For every fixture, every final-stage instruction with a text (`dockerfileCommandText` non-null) meets exactly one history entry of the same keyword after normalization, in the config history and in history-json alike: BuildKit and legacy, ARGs in scope (`f`, `g`), every heredoc form, exec form, the nested `/bin/sh -c` and the custom SHELL (`g`). Fixture `d`'s tab-containing base commands normalize equal between config history and history-json. The legacy-builder strings in §2.3 give the listed keywords and texts. Every size → `sizePrecision:'approximate'`, `sizeSource:'history'`, and `HISTORY_SIZES_APPROXIMATE`, for `--human=false` and human sizes (`12.3MB`, `1.2GB`, `0B`) alike; on every fixture each history size is above the layer tar length and at most 6.4×; `files` empty; `layers` one per non-zero-size entry. |
| 6 | `base-inspect` | `docker inspect` array-of-one and bare-object forms; `.RootFS.Layers` read in order; `.RootFS.Type` not `'layers'` → `BASE_INSPECT_INVALID`; malformed JSON → `BASE_INSPECT_INVALID`. |
| 7 | `align` | Fixtures `a b c d e f` → `aligned`; `a-legacy` → `aligned` with `builder:'legacy'`; `d` multi-stage: final stage chosen, `COPY --from` matched; `a` with an inserted line → `mismatch`; `a` with a reworded RUN → `partial`; `f`'s `|2 …` RUNs → `normalized`; `g`: every heredoc, exec-form and custom-SHELL RUN and the COPY heredoc → `normalized`, the `#!` heredoc RUN and every `position-only` keyword → `positional`, status `aligned`. WORKDIR entries in `b c d d-multistage` pair with their WORKDIR lines without a warning. A synthetic history whose entry for a RUN is empty → `LAYER_EXPECTATION_MISMATCH`, and every later pair keeps its line. With `base-inspect.json`: `baseLayerCount`, `baseHistoryCount` and `baseBoundaryMethod:'diff-id-prefix'` equal `expected.json`. Without it: both null, method `'none'`, warning `BASE_BOUNDARY_UNKNOWN`. Inspect of an unrelated image → `BASE_IMAGE_NOT_PREFIX` and no boundary. All-null `LayerInfo.history` → `mismatch`. No Dockerfile → `no-dockerfile`. |
| 8 | `resolve-fs`, `waste` | §3 identity on every fixture. `f`: deleted exact bytes. Neither BuildKit nor the legacy builder wrote an opaque marker for `f`'s `rm -rf` + `mkdir` (they wrote per-child whiteouts), so every opaque case uses synthetic tars. `b`: `modified-copy/hash` for the `chown -R` tree, `unproven` when hashes are stripped from the index. A pair proven different by first-chunk digests → `overwritten`, never `modified-copy`. An mtime-only difference with no hash → `overwritten`. Synthetic: hardlink group rule, type-change, whiteout of a directory, opaque then re-add. Scope classification on `a` (base files rewritten by the package upgrades of its RUN: 33,466,612 bytes, 991 files; its base has no apt lists) with a base inspect present, and all-`user` without one. |
| 8a | `pkgdb/*`, `elf-sections` | Every captured copy of fixtures a, c, d and e is read. Cross-checks: the dpkg status agrees with the per-layer summaries, and every package has the `.list` its `listName` names; every `.list` path of `a` is in the final fs (of `d`, all but its slim base's dpkg path-excludes); apt history installs are exactly the packages each layer added; every apk file of `c` and `e` is in the final fs; every sized RECORD row of `d` matches its file's size; package.json of `c` and of `b`'s app. Corrupt or unknown input, flagged truncation, random bytes, cut and mutated real files → `Unparseable`, never a throw, and a file cut mid-line never reads as complete. ELF: 32/64-bit, LE/BE; every `fixtures/readelf/` row's name, type, flags, offset, size and link equal the dumped ElfInfo; `debug` equals objdump's DEBUGGING flag and what `strip --strip-debug` removes (the early-debug sections it keeps in LTO objects excepted); in executables and shared libraries `symbols` equals what `strip --strip-all` removes beyond that (relocations excepted); `readElfSections` on real bytes equals `describeElfSections` on pass 1. |
| 9 | `packages` | dpkg from `dpkgSummaries` plus `.list` files incl. `pkg:arch` names, with `depends`/`recommends` read from the retained highest-layer `status`; apk `installed` (P/V/A/I/D/r fields) and `world`; pip RECORD paths resolving to visible entries; npm nested packages; `dev` resolved `node_modules/.package-lock.json` → `package-lock.json` → root `devDependencies`, yarn/pnpm → null; apt history `Install:` with `automatic`; `firstLayerBasis:'db-diff'` for dpkg on `a` and `'owned-files'` for apk on `e`. |
| 10 | `attribute` | `a`: build-essential closure attributed `certain`; command index via apt history when present, `order` otherwise; unattributed remainder lists top directories; per-layer sum invariant. `b`: `COPY . .` bytes `probable` via path match. A RUN with `commands:null` still attributes packages at `certain`, with `command` and `commandEvidence` null. |
| 11 | `junk` | Categories measured on `a b c d e`; disjointness; `debug-symbols` always carries `bytesMax` (§2.8 range); `dev-dependencies` from `Package.dev`; `git-dir` on `b`. |
| 12 | `rules` | Every catalogue id implemented in its own file exporting `{ id, tier, apply(ctx) }`. `mustRecommend`/`mustNotRecommend` on every fixture. Tier↔prediction table. `strip-binaries` is always `range`. No rule claims an `overwritten` finding. Double-count resolution on a synthetic ctx with overlapping claims. `cacheReason` present for `may-slow`; `breakage` present for tier 2/3. Accuracy test §5 within 3 %. |
| 13 | `report`, `pipeline`, `bin/reslim.mjs` | Report for every fixture is JSON-round-trippable; `headline.text` format exact; `lineAttribution` false on mismatch with every `instruction` null; degraded mode from `history.json` produces `mode:'history-only'`, `recommendations:[]` and an all-zero `Headline`; `baseInspectProvided` and `hashingRan` set correctly; `reslim image.tar -f Dockerfile --format json` prints a Report. |

---

## 7. Errors (`errors.js`)

| code | thrown by | when |
|---|---|---|
| `NOT_A_TAR` | image-reader | first block is not a tar header |
| `TRUNCATED_TAR` | tar-reader | stream ends mid-entry; `details.offset` |
| `NO_MANIFEST` | image-reader | stream ended without manifest.json / index.json |
| `MULTI_IMAGE_TAR` | image-reader | more than one image is *present*. Count complete images: a manifest whose config is an image config and whose config blob and all layer blobs exist in the tar. Never count raw files or index entries: `docker save` of one BuildKit image also holds a provenance attestation manifest (annotation `vnd.docker.reference.type: attestation-manifest`, config `application/vnd.oci.empty.v1+json`, blobs present), which is not an image. Manifests found through both `manifest.json` and `index.json` count once. One manifest entry with several `RepoTags` is one image. OCI index entries for platforms whose blobs are absent are ignored. |
| `UNSUPPORTED_LAYER_ENCODING` | image-reader | blob is neither tar nor gzip (zstd); `details.magic` |
| `UNSUPPORTED_LAYOUT` | image-reader | Windows layers, foreign layers |
| `HISTORY_JSON_INVALID` | history-json | unparseable |
| `BASE_INSPECT_INVALID` | base-inspect | unparseable, or `.RootFS.Type` is not `'layers'` |
| `NO_INPUT` | pipeline | neither source nor historyJson |
| `IMAGE_TOO_LARGE` | image-reader | more than `maxEntries` file entries (5,000,000), `maxLayers` layers (1000) or 100,000 members of the outer archive; `details.limit` |

Warning codes this contract relies on, all non-fatal and collected into
`Warning[]`: `HISTORY_UNRECONCILED`, `HISTORY_TRUNCATED`, `HISTORY_SIZES_APPROXIMATE`, `LAYER_EXPECTATION_MISMATCH`, `BASE_BOUNDARY_UNKNOWN`,
`BASE_IMAGE_NOT_PREFIX`, `CAPTURE_BUDGET_EXCEEDED`,
`SUBTLE_CRYPTO_UNAVAILABLE`, `HASH_FAILED`, `SHELL_SPLIT_UNCERTAIN`,
`AUFS_PLINK_IGNORED`, `SPARSE_ENTRY`, `LARGE_IMAGE`, `DPKG_SUMMARY_TRUNCATED`.

---

## 8. Amendments (2026-11-16)

Where an earlier section of this file says otherwise, this section and the
files it names decide. Nothing in the project is left "to be folded in later".

**Sources of truth.** `engine/types.js` is the normative statement of every
data shape, §2.10 (the Report) included; `tools/check-types.mjs` compares it
with the keys the engine really produces, the Report among them. The delta
sections of the companion files (WASTE-SPEC §8, ATTRIBUTION-SPEC §9, JUNK-RULES
§6, RULES-CATALOGUE §6) are binding amendments to §2.4–§2.9 and §3 of this
file; the typedef blocks printed in §2 are the original text and are not
maintained. `engine/rules.js` lists, in its header, where it is stricter than
RULES-CATALOGUE.

**Names (§2.1).** A name that is not valid UTF-8 is decoded byte by byte,
each byte from 0x80 up as the lone surrogate U+DC00 + byte
(`engine/name-decode.js`). Two different byte strings never give one path; the
Latin-1 fallback, which let them collide, is gone. A leading byte-order mark is
part of the name.

**Capture (§2.1).** `var/log/dpkg.log` is not captured and has no reader, and
`InstallEvent.source` is always `'apt-history'`: the per-layer dpkg status
summaries already say which layer changed which package, and the log adds only
the order inside a layer, which nothing uses. `DpkgStatusSummary` is the
lenient reader on purpose (it summarises what is there); `readDpkgStatus` is
the strict one, and on a file both accept they list the same packages.
`Package.declaredBytes` of a dpkg package is Installed-Size × 1024, a multiple
of a KiB and never shown as an exact size.

**Limits (§4).** A sparse file in a layer is counted at its logical size and
its body is never read: no capture, no ELF probe, no hash. ELF section names
are cut at 256 bytes. The dpkg summaries share a budget of 500,000 entries
(`DPKG_SUMMARY_TRUNCATED`). A `.shstrtab` that lies after the section table
and is larger than `elfTableLimit` leaves `namesKnown` false, which sends the
file down the range path of §2.8. The reader reads a compressed layer in time
proportional to its uncompressed size; the command line bounds a run with
`--timeout`.

**Alignment (§2.3).**
- BuildKit records `--chown=`, `--chmod=` and `--parents` in front of a
  COPY/ADD's sources, and not `--from=`, `--link` or `--exclude=`; the JSON
  form is recorded as its elements joined by spaces; a heredoc with a file
  descriptor (`RUN 3<<EOF`) is recorded like any other heredoc line (all
  measured on Docker 29.9, dockerfile 1.28). Recorded flags are dropped from
  the compared text; `--chown` and `--chmod` must also agree in value unless
  the Dockerfile writes the value with a variable.
- `BaseImageRef` gains `shell` (`.Config.Shell`) and `historyCount` (the number
  of entries of `docker history` of the base, set by the caller). The RUNs
  before the Dockerfile's first SHELL are compared with the base's shell; when
  the Dockerfile has no SHELL at all, the image's own `config.Shell` is that
  shell. With `historyCount` the history boundary is exact, so a
  position-only line added or deleted next to the base's entries is a
  mismatch. Without a base inspect nothing separates the base's entries from
  the Dockerfile's; that is a property of the input, and no byte is
  misattributed by it.
- A text-strategy instruction paired by order is one of: `variables` (a
  COPY/ADD written with build variables, recorded expanded), `shell` (the
  same command behind a shell the Dockerfile does not set), or `edited`. Only
  `edited` raises ALIGNMENT_PARTIAL to a warning, is listed in
  `Report.alignment.editedLines`, and stops every rewrite on that line. A RUN
  recorded behind a shell that is not a POSIX shell is never rewritten.
- An entry counts as BuildKit's only with its comment or its `# buildkit`
  suffix. An instruction keyword alone (kaniko records the instruction as
  written) leaves `builder` `'unknown'`, and nothing BuildKit-only is proposed.
- A `SHELL_SPLIT_UNCERTAIN` issue carries `construct`, the phrase its message
  quotes.

**Acceptance criterion 8.** Fixture `a`'s base has no apt lists and `a`
removes none. Its one base-by-user finding is the base files rewritten by the
upgrades in its RUN; the scope test uses that finding.

**Fixtures (§5).** `fixtures/real/` holds two real `docker save` archives and
the script that rebuilds them; one has RUN layers, run by a shell assembled
from `fixtures/real/sh.s`, so the repository ships no third-party binary. The
other dumps (index, captured, readelf, strip) were written by the dev tools
named in README from images that no longer exist. Twenty-one rows of
`fixtures/strip/c.tsv` are FAILED (GNU strip refused 19 relocatable Go test
objects and 2 executables) and are not checked against the range; fixture
`c`'s strip reference is the constant in `tests/elf-probe.test.js`.

## RESOLVED DECISIONS

1. Base boundary without Dockerfile: refuse to guess (baseHistoryCount null,
   totals unsplit). Optional input: base image `docker inspect`; boundary =
   length of the shared diff_id prefix (exact).
2. History/layer count mismatch: null all LayerInfo.history, warning
   HISTORY_UNRECONCILED, alignment mismatch. No order-based mapping.
3. Multi-image tars: count complete images (image config and every layer blob
   present); attestation manifests are not images.
   One manifest with several RepoTags = one image. OCI index entries for
   platforms whose blobs are absent are ignored. Reject with MULTI_IMAGE_TAR
   only if more than one image is present.
4. Hashing: chunked native SHA-256 via globalThis.crypto.subtle. Fixed 4 MB
   chunks, digest of concatenated chunk digests. Compare first-chunk digest
   before hashing further. No vendored hash library.
5. mtime-only difference without hash: classified overwritten. "overwritten"
   asserts only that the path was rewritten, never that content changed or
   matched. No rule that assumes an identical copy may fire on it.
6. Fixtures: stored as the repository has them (§5): plain-JSON index dumps
   under fixtures/index/, Dockerfiles and history files beside them.
   Regenerate only when the index format changes. (Originally index.json.gz;
   that layout was never built.)
7. Dev dependencies: read node_modules/.package-lock.json first, then
   package-lock.json, then root devDependencies. yarn/pnpm → dev:null.
8. Splitter as specified; on any give-up construct listed in §2.2
   (including case … esac and command substitutions containing && || ; |)
   it sets commands:null (the RUN is one unit) plus a SHELL_SPLIT_UNCERTAIN
   warning, never an error. commands:null must not disable package-DB or
   apt-history attribution.
9. Degraded mode: document `docker history --no-trunc --human=false` as the
   preferred input (unrounded numbers, full commands). Every history size is
   labelled approximate with sizeSource 'history', because it is disk usage, not
   layer bytes (§5). Degraded mode never produces a Prediction.
10. ELF: pass 1. Capture the section header table as the stream passes
    it, wherever it lies (bounded by elfTableLimit), and .shstrtab as in
    §2.1. Strip savings are always a range (§2.8, decision 21).
11. Package DB capture: reader emits captured files to a callback. dpkg
    status parsed on capture into a compact per-layer summary; raw bytes kept
    only for the final layer's copy. apt history.log: keep latest copy only.
12. type-change stays folded into overwritten; HiddenEntry.by keeps the
    distinction.
13. WORKDIR produces a layer. History decides which entries are layers;
    the static producesLayer list is only a check (LAYER_EXPECTATION_MISMATCH).
14. No byte-exact command matching. The normalization algorithm in §2.3 is
    normative, including its order; the Dockerfile text is canonical and
    created_by is never shown.
15. Parse problems carry code, line and raw. A bare flag is true; a bare
    repeat of a valued flag is ignored with FLAG_REPEATED_BARE. Heredocs carry
    bodyRange (null when empty) and instructionRange. StageFrom keeps raw
    (reference only) and rawLine (the FROM instruction verbatim).
16. Measured on Docker 29 (containerd store): docker history SIZE is disk
    usage, docker inspect .Size is compressed, Go binaries put the section
    table near the start, and neither builder writes opaque whiteouts. §2.1,
    §5, §6 and §7 follow those measurements.
17. sizePrecision 'exact' is reserved for sizes read from layer tars
    (sizeSource 'layer-tar'); history sizes are 'approximate' (sizeSource 'history').
18. Matching strategy per instruction (§2.3): text for RUN, COPY, ADD;
    position-only for ENV, EXPOSE, CMD, ENTRYPOINT, LABEL, USER, VOLUME,
    STOPSIGNAL, HEALTHCHECK, SHELL, WORKDIR, ARG, ONBUILD, MAINTAINER, for #!
    heredoc scripts, and for COPY/ADD recorded by the legacy builder.
19. The shell prefix stripped from history is the instruction's
    Instruction.shell (none for exec-form RUN), stripped exactly once.
20. A splitter give-up keeps commands:null and always carries a
    SHELL_SPLIT_UNCERTAIN diagnostic naming the construct.
21. Strip savings are always a range: lower = max(0, symtab+strtab −
    (old .shstrtab + old section table)), upper = file size − Σ allocated
    section sizes. Held on 102 real GNU strip results (fixtures/strip/); the
    exact path and the loaded-end bound did not.
