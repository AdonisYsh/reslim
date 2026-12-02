// types.js — JSDoc typedefs only. Exports nothing.
//
// Hand-maintained.
// The code wins on any difference; `node tools/check-types.mjs` checks this
// file against the runtime.

// ---- 1. Modules

/** @typedef {{ push(chunk: Uint8Array): void, finish(): ElfInfo|null }} ElfProbe */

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
 *                                            The only exact source of the base boundary.
 * @property {number|null} [baseHistoryCount] optional: how many history entries the base image has
 * @property {Partial<ReaderOptions>} [options]
 * @property {ProgressFn} [onProgress]
 * @property {AbortSignal} [signal]           checked between pipeline stages
 */

/**
 * @typedef {Object} ReaderOptions
 * @property {number} captureFileLimit    default 16 MiB   per captured file; beyond → truncated
 * @property {number} captureTotalLimit   default 64 MiB   across the bytes the reader *retains*;
 *                                                         bytes handed to onCapture and
 *                                                         then dropped are not counted
 * @property {number} elfTableLimit       default 1 MiB    per ELF file: the most section-table bytes captured,
 *                                                         the size of the pre-table `.shstrtab` buffer, and the
 *                                                         most `.shstrtab` bytes captured after the table
 * @property {number} elfTotalLimit       default 64 MiB   heap kept by ElfInfo sections across all files: 128 bytes
 *                                                         per section, plus 64 bytes and its length per distinct
 *                                                         section name; beyond → later ELF files `truncated`
 * @property {number} jsonBlobLimit       default 4 MiB    manifest/config/index JSON blobs
 * @property {number} maxEntries          default 2,000,000  file entries across all layers; beyond → IMAGE_TOO_LARGE
 * @property {number} maxLayers           default 1000     layers; beyond → IMAGE_TOO_LARGE
 * @property {boolean} hash               default true     ignored by the reader; engine/pipeline.js skips hashing pass 2 when false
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
 * @property {string[]} diffIds          `.RootFS.Layers`, in order. Decides the base layer boundary.
 * @property {string[]|null} [shell]     `.Config.Shell`: the SHELL the base image leaves set; null when it sets none
 * @property {number|null} [historyCount]  number of history entries of the base image (`docker history`), when the
 *                                       caller knows it: makes the history boundary exact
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

// ---- 2.1 ImageIndex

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
 * @property {'none'|'gzip'|'zstd'} compression   'zstd' only where a decompressor is registered
 * @property {number} tarBytes            uncompressed tar stream length. NOT equal to `docker history` SIZE, which
 *                                        is disk usage in 4 KiB blocks. history-json stores that SIZE here.
 * @property {number} contentBytes        Σ h.size over the layer tar's regular-file entries: Σ FileEntry.size for
 *                                        type 'file' in this layer, plus markerBytes
 * @property {number} [markerBytes]       file data carried by entries that are no 'file' FileEntry (a whiteout,
 *                                        opaque or root entry with a body, AUFS metadata); absent for
 *                                        history-json layers
 * @property {number} [entryCount]        every entry of the layer tar, also those the index leaves out (the root
 *                                        directory, AUFS metadata); absent for history-json layers
 * @property {number} fileStart           files[fileStart, fileEnd) belong to this layer
 * @property {number} fileEnd
 * @property {number|null} history        matching HistoryEntry index; null on *every* layer when the
 *                                        counts do not reconcile (HISTORY_UNRECONCILED)
 * @property {'exact'|'approximate'} sizePrecision   'exact' only for sizes read from the layer tar itself
 *                                        (sizeSource 'layer-tar'). Every history-json size is 'approximate',
 *                                        `--human=false` included: it is disk usage.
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
//   .wh..wh.aufs, .wh..wh.plnk, .wh..wh.orph at the layer root → dropped, warning AUFS_PLINK_IGNORED;
//   entries under them are ordinary files (containerd reads base names only)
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
 * @property {string[]|null} [shell]       `Config.Shell`: the SHELL in effect at the end of the build
 */

// ---- 2.2 DockerfileModel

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
 *                                          which entries are layers and uses this only as a check.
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
// package-database or apt-history attribution.
/**
 * @typedef {Object} ParseIssue
 * @property {string} code                  UPPER_SNAKE, stable; listed in dockerfile.js's header
 * @property {'warn'|'error'} severity
 * @property {string} message               human sentence
 * @property {number} line                  1-based line the issue is about
 * @property {string|null} raw              verbatim source text of that instruction (continuation
 *                                          lines included) or line; null only when there is none
 * @property {string} [construct]           SHELL_SPLIT_UNCERTAIN only: what the splitter gave up on
 *                                          (the phrase the message quotes), for consumers that group by it
 */
// Non-ARG instructions before the first FROM, and unknown instructions, are
// left out of `instructions` and reported as 'error' issues carrying line and raw.

// ---- 2.3 Alignment

/**
 * @typedef {Object} Alignment
 * @property {'aligned'|'partial'|'mismatch'|'no-dockerfile'} status
 * @property {number|null} baseHistoryCount    history[0, n) are base image; null = unknown
 * @property {number|null} baseLayerCount      layers[0, k) are base image; null = unknown.
 *                                             This is the field size accounting uses.
 * @property {'diff-id-prefix'|'dockerfile-alignment'|'none'} baseBoundaryMethod   'dockerfile-alignment': no base
 *                                             inspect matched; the layers below the first aligned instruction (pipeline.js)
 * @property {number|null} finalStage          Stage index aligned against
 * @property {AlignmentPair[]} pairs           one per history entry (base entries: instruction null, confidence 'base')
 * @property {number[]} unmatchedInstructions  final-stage instruction indices with no history entry
 * @property {'buildkit'|'legacy'|'mixed'|'unknown'} builder
 * @property {string[]|null} [baseShell]       the SHELL the base image left set, when known (base inspect, or the
 *                                             image's own config when the Dockerfile sets none); the RUNs before
 *                                             the Dockerfile's first SHELL were recorded with it
 * @property {Warning[]} warnings
 */

/**
 * @typedef {Object} AlignmentPair
 * @property {number} history
 * @property {number|null} instruction
 * @property {number|null} layer
 * @property {'normalized'|'positional'|'base'|'none'} confidence   no 'exact' level
 * @property {string} method               short id: 'normalized', 'order', …
 * @property {string|null} note
 */

// ---- 2.4 ResolvedFs

/**
 * @typedef {Object} ResolvedFs
 * @property {Map<string, number>} visible     path → FileEntry index visible in the final fs (all types except whiteout/opaque)
 * @property {HiddenEntry[]} hidden            every FileEntry (type 'file'|'dir'|'symlink'|'hardlink'|device) not visible
 * @property {HardlinkGroup[]} hardlinks       groups of paths sharing bytes within one layer
 * @property {number} visibleBytes             Σ size of visible 'file' entries, plus a hidden hardlink
 *                                             target whose group still has a visible member
 */
/**
 * @typedef {Object} HiddenEntry
 * @property {number} file
 * @property {'whiteout'|'opaque'|'overwrite'|'parent-hidden'|'type-change'} by
 * @property {number|null} hider              FileEntry index of the whiteout/opaque/overwriting entry; null for parent-hidden
 * @property {number} hiddenInLayer
 */
/** @typedef {{ layer: number, target: number, links: number[] }} HardlinkGroup   FileEntry indices; bytes live at target */

// ---- 2.5 WasteFinding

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
 * @property {number[]} files                  hidden FileEntry indices: the hidden 'file' and 'hardlink' entries only
 * @property {string|null} directory           common prefix of files, for display
 */

// ---- 2.6 PackageInventory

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
 * @property {number|null} declaredBytes       Installed-Size / I: field; null if absent. dpkg stores KiB, so for
 *                                             dpkg this is a multiple of 1024, never an exact size; nothing shows it as one
 * @property {number} measuredBytes            Σ size of owned visible 'file' entries
 * @property {number[]} files                  owned FileEntry indices (visible only)
 * @property {number[]} allFiles               every type==='file' entry owned under the owner rule, any
 *                                             layer, visible or not, ascending
 * @property {number} firstLayer               see firstLayerBasis
 * @property {'db-diff'|'owned-files'} firstLayerBasis
 *   'db-diff'      dpkg only: the first layer whose DpkgStatusSummary lists it. Exact.
 *   'owned-files'  apk, pip, npm: the lowest layer holding one of its owned files, because
 *                  only the highest-layer copy of those databases is retained.
 * @property {number|null} removedLayer         dpkg only ('db-diff'); null for every other manager
 * @property {number[]} changedLayers          layers in which its database record changed
 * @property {{ layer: number, version: string }[]} versions   only dpkg fills it; other managers give []
 * @property {string[][]} depends              clauses of alternative names; dpkg folds Pre-Depends in
 * @property {string[][]} recommends           clauses of alternative names
 * @property {string[]} provides               flattened names
 * @property {boolean|null} autoInstalled      dpkg: from apt history `automatic`; apk: not in world; npm: not in root deps; else null
 * @property {boolean|null} dev                npm: first hit wins, in this order:
 *   `node_modules/.package-lock.json` entry with `dev:true`; then `package-lock.json` entry with
 *   `dev:true`; then membership of the root `package.json` `devDependencies`. A yarn or pnpm
 *   lockfile is not read in v1 → null.
 *   pip: from the `dev` dependency groups of the image's pyproject.toml files and every
 *   installed distribution's METADATA (packages.js markPipDev); else null.
 * @property {PythonRequirement[]} requires     pip only: the METADATA `Requires-Dist` entries; else []
 */
/**
 * @typedef {Object} PythonRequirement
 * @property {string} name                     PEP 503 normalized
 * @property {string[]} extras                 the extras asked for, normalized
 * @property {string[]|null} [onExtras]        the requiring distribution's extras its marker ties it to; null: none
 */
/**
 * @typedef {Object} InstallEvent
 * @property {'apt-history'} source
 * @property {number} layer                    layer whose captured log contains it
 * @property {string|null} commandLine
 * @property {string|null} startDate
 * @property {string[]} installed              package names (arch-stripped); includes reinstalls
 * @property {string[]} removed
 * @property {string[]} upgraded               includes downgrades
 * @property {number|null} changeLayer
 * @property {InstallChange[]} changes
 */
/**
 * @typedef {Object} InstallChange
 * @property {'install'|'reinstall'|'upgrade'|'downgrade'|'remove'|'purge'} kind
 * @property {string} name
 * @property {string|null} arch
 * @property {string} version
 * @property {string|null} fromVersion
 * @property {boolean} automatic
 */

// ---- 2.7 Attribution

/**
 * @typedef {Object} Attribution
 * @property {LayerAttribution[]} layers        one per LayerInfo
 */
/**
 * @typedef {Object} LayerAttribution
 * @property {number} layer
 * @property {number|null} instruction
 * @property {number} totalBytes                = LayerInfo.contentBytes
 * @property {AttributionGroup[]} groups        attributed groups only; unattributedBytes/unattributedTop are separate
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
 * @property {string|null} evidence
 */
/**
 * @typedef {{ kind:'package', packageId: string }
 *         | { kind:'path-heuristic', rule: string, evidence: string }
 *         | { kind:'unattributed', directory: string }} Owner
 */

// ---- 2.8 JunkFinding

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
 * @property {boolean|null} leaf                non-null only for 'recommends-only'
 */
/**
 * @typedef {'apt-lists'|'apt-cache'|'apk-cache'|'rpm-cache'|'pip-cache'|'npm-cache'|'build-cache'|'pycache'|'docs'|'man'|'locale'
 *         |'headers'|'static-libs'|'compiler-toolchain'|'dev-dependencies'|'recommends-only'|'jdk-only'|'git-dir'|'debug-symbols'
 *         |'source-archives'|'test-dirs'|'logs'|'tmp'} JunkCategory
 */

// ---- 2.9 Recommendation

/**
 * @typedef {Object} Recommendation
 * @property {string} id                        'R<n>'
 * @property {string} rule                      rule id, table below
 * @property {1|2|3} tier                    as reported: a tier-1 rule without a verified rewrite is tier 2
 * @property {'safe'|'review'|'structural'} level   tier 1 | 2 | 3
 * @property {boolean} autoFix                tier 1 with a verified rewrite; what `--fix` applies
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
 * @property {Rewrite|null} rewrite          the Dockerfile rewrite, else the first of `rewrites`
 * @property {Rewrite[]} rewrites            every verified rewrite (Dockerfile and/or .dockerignore); [] when none
 * @property {string[]} evidence                one sentence each, measured facts only
 */
/**
 * @typedef {{ kind:'exact', bytes: number }
 *         | { kind:'range', min: number, max: number, basis: string }
 *         | { kind:'none', reason: string }} Prediction
 */
/** @typedef {{ source:'waste'|'junk', id: string, bytes: number }} Claim */
/** @typedef {{ file: 'Dockerfile'|'.dockerignore', lineStart: number, lineEnd: number, replacement: string,
 *              original?: string }} Rewrite   `original`: the replaced lines, set by report.js for Dockerfile rewrites */

// ---- 2.10 Report

/**
 * @typedef {Object} Report   What engine/report.js emits and `--json` writes: JSON-safe, no Map, no
 *                             FileEntry index (file lists are FileList). tools/check-types.mjs compares
 *                             these typedefs with the keys of real reports.
 * @property {1} schemaVersion
 * @property {{ name: string, version: string }} tool
 * @property {string} generatedAt               ISO 8601
 * @property {ReportMeta} meta
 * @property {'full'|'history-only'} mode
 * @property {boolean} lineAttribution          false when Alignment.status is 'mismatch' | 'no-dockerfile'
 * @property {{ id: string|null, tags: string[], architecture: string|null, os: string|null, layout: string|null }} image
 * @property {Totals} totals
 * @property {AlignmentReport} alignment
 * @property {LayerReport[]} layers
 * @property {{ total: number, byScope: { user: number, baseByUser: number, base: number }|null, findings: WasteFindingReport[] }} waste
 * @property {{ total: number, byCategory: Object<string, number>, findings: JunkFindingReport[] }} junk
 * @property {{ managers: Object<string, { count: number, bytes: number }>, largest: PackageReport[] }} packages
 * @property {LineAttribution[]} attribution    one per layer, layer order
 * @property {{ path: string, bytes: number, layer: number }[]} largestFiles   visible files of 1 MB and more, ≤ 15
 * @property {RecommendationReport[]} recommendations   sorted tier asc, then bytes desc
 * @property {Headline} headline
 * @property {string[]} rules                   every rule id, in rule order
 * @property {Warning[]} warnings               all modules, in pipeline order
 * @property {Comparison} [comparison]          CLI, with --baseline
 * @property {Check[]} [checks]                 CLI: one per limit given
 * @property {FixResult} [fix]                  CLI, with --fix or --fix-output
 */
/**
 * @typedef {Object} ReportMeta
 * @property {string|null} sourceName
 * @property {number|null} sourceBytes
 * @property {boolean} dockerfileProvided
 * @property {boolean} baseInspectProvided
 * @property {boolean} hashingRan
 * @property {string} engineVersion
 * @property {string|null} [dockerfilePath]     CLI: the Dockerfile as named in annotations, relative to the working directory
 */
/** @typedef {{ contentBytes: number, tarBytes: number, layerCount: number, fileCount: number }} SizeBucket */
/** @typedef {{ count: number, paths: string[] }} FileList   `paths`: the first 20, absolute */
/**
 * @typedef {Object} Totals                      the SizeBucket of all layers, plus:
 * @property {number} contentBytes
 * @property {number} tarBytes
 * @property {number} layerCount
 * @property {number} fileCount
 * @property {number|null} compressedBytes        Σ stored layer blobs when the archive stores them compressed, else null
 * @property {number|null} compressedEstimateBytes   CLI: the layers gzip'd here, when a compressed-size check
 *                                                runs on an archive of uncompressed layers; else null
 * @property {number} visibleBytes
 * @property {number} wasteBytes                  all exact waste kinds
 * @property {number} markerBytes                 Σ LayerInfo.markerBytes: data of whiteout, opaque, root and AUFS
 *                                                entries, in contentBytes but in no file;
 *                                                visibleBytes + wasteBytes + markerBytes = contentBytes
 * @property {boolean} boundaryKnown
 * @property {SizeBucket|null} base               null when the boundary is unknown
 * @property {SizeBucket|null} user
 */
/**
 * @typedef {Object} AlignmentReport
 * @property {'aligned'|'partial'|'mismatch'|'no-dockerfile'} status
 * @property {'buildkit'|'legacy'|'mixed'|'unknown'} builder
 * @property {number|null} baseLayerCount
 * @property {'diff-id-prefix'|'dockerfile-alignment'|'none'} baseBoundaryMethod
 * @property {number[]} unmatchedInstructions
 * @property {number[]} editedLines               first lines of the instructions whose text differs from the image
 *                                                history (edited after the build); no rewrite touches them
 */
/**
 * @typedef {Object} LayerReport
 * @property {number} layer
 * @property {boolean|null} isBase                null when the boundary is unknown
 * @property {number} contentBytes
 * @property {number} tarBytes
 * @property {number|null} compressedBytes
 * @property {'exact'|'approximate'} sizePrecision
 * @property {number} wastedHere                  bytes stored here that are hidden later
 * @property {number} markerBytes                 LayerInfo.markerBytes (0 for history-json layers)
 * @property {number} entryCount
 * @property {string|null} createdBy              the history command, build-argument and credential values replaced by `***`
 * @property {number|null} instruction
 * @property {number|null} line
 * @property {number|null} lineEnd
 * @property {string|null} keyword
 * @property {'normalized'|'positional'|'base'|'none'|null} alignConfidence
 * @property {{ path: string, bytes: number }[]} topDirs   ≤ 5, depth ≤ 3
 */
/**
 * @typedef {Object} WasteFindingReport           a WasteFinding with:
 * @property {string} id
 * @property {'deleted'|'opaque'|'overwritten'|'modified-copy'} kind
 * @property {'hash'|'unproven'|'n/a'} proof
 * @property {number} bytes
 * @property {number} storedIn
 * @property {number} hiddenBy
 * @property {'user'|'base-by-user'|'base'} scope
 * @property {number|null} storedInstruction
 * @property {number|null} hidingInstruction
 * @property {number|null} storedLine
 * @property {number|null} hidingLine
 * @property {string|null} directory              absolute
 * @property {FileList} files
 */
/**
 * @typedef {Object} JunkFindingReport            a JunkFinding with:
 * @property {string} id
 * @property {JunkCategory} category
 * @property {number} bytes
 * @property {number|null} bytesMax
 * @property {boolean} partial
 * @property {number[]} layers
 * @property {number|null} instruction
 * @property {number|null} line
 * @property {string|null} packageId
 * @property {boolean|null} leaf
 * @property {FileList} files
 */
/** @typedef {{ id: string, manager: string, name: string, version: string|null, bytes: number, layer: number }} PackageReport */
/**
 * @typedef {Object} LineAttribution              where one layer's stored bytes come from
 * @property {number} layer
 * @property {boolean|null} isBase
 * @property {number|null} line                   the Dockerfile line that wrote the layer; null for base and unaligned layers
 * @property {number|null} lineEnd
 * @property {string|null} keyword
 * @property {number} totalBytes                  = LayerInfo.contentBytes
 * @property {number} unattributedBytes
 * @property {{ certain: number, probable: number, weak: number, none: number }} byConfidence   sums to totalBytes
 * @property {number} ownerCount
 * @property {OwnerReport[]} owners               the largest, ≤ 8
 * @property {{ path: string, bytes: number }[]} unattributedTop   ≤ 5
 */
/**
 * @typedef {Object} OwnerReport
 * @property {'package'|'path-heuristic'} kind
 * @property {string} name                        package id, or the path rule
 * @property {string|null} detail                 package version, or the rule's evidence
 * @property {number} bytes
 * @property {number} fileCount
 * @property {'certain'|'probable'|'weak'|'none'} confidence
 * @property {string|null} command                the command of the RUN it is tied to, when known
 */
/**
 * @typedef {Object} RecommendationReport         a Recommendation with:
 * @property {string} id
 * @property {string} rule
 * @property {1|2|3} tier
 * @property {'safe'|'review'|'structural'} level
 * @property {boolean} autoFix
 * @property {string} title
 * @property {number[]} instructions
 * @property {number[]} layers
 * @property {Prediction} prediction
 * @property {Claim[]} claims
 * @property {boolean} countsTowardTotal
 * @property {string|null} supersededBy
 * @property {'none'|'improves'|'may-slow'} cache
 * @property {string|null} cacheReason
 * @property {string|null} breakage
 * @property {Rewrite|null} rewrite
 * @property {Rewrite[]} rewrites
 * @property {string[]} evidence
 * @property {{ start: number, end: number }[]} lines   the Dockerfile lines of `instructions`
 */
/**
 * @typedef {Object} Headline
 * @property {number} safeBytes               Σ exact predictions, tier 1, countsTowardTotal
 * @property {number} safeShare               safeBytes as a percentage of contentBytes, two decimals
 * @property {number} reviewExactBytes
 * @property {{ min: number, max: number }} reviewRange
 * @property {number} structuralCount
 * @property {number} tier1Bytes              = safeBytes (the original name, kept)
 * @property {number} tier2ExactBytes         = reviewExactBytes
 * @property {{ min: number, max: number }} tier2Range   = reviewRange
 * @property {number} tier3Count              = structuralCount
 * @property {string} text
 */
/** @typedef {{ baselineBytes: number, deltaBytes: number, deltaPercent: number }} Comparison */
/** @typedef {{ gate: string, ok: boolean, actual: number|null, limit: number, message: string }} Check */
/** @typedef {{ target: string, applied: string[], skipped: { id: string, reason: string }[], changed: boolean }} FixResult */

// ---- 2.11 Package-database and ELF section readers

/**
 * @typedef {Object} Unparseable            what every reader returns for input it cannot read
 * @property {'unparseable'} status
 * @property {string} format                 the reader's format ('unknown' from readCaptured)
 * @property {string} reason                 UPPER_SNAKE, one of the codes above
 * @property {string} message                human sentence
 * @property {number|null} line              1-based line of the problem; null when there is none
 */
/** @typedef {DpkgStatusDb|DpkgFileList|ApkInstalledDb|ApkWorld|PipRecord|PipMetadata|Pyproject|PackageJson|PackageLock|AptHistory|Unparseable} PkgdbResult */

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
 * @property {DpkgRelation[][]} provides
 * @property {string} listName              base name of its info files: 'name:arch' for Multi-Arch: same, else 'name'
 * @property {number} line                  first line of the stanza
 */
/** @typedef {{ name: string, arch: string|null, op: string|null, version: string|null }} DpkgRelation */
/**
 * @typedef {Object} PackageLock
 * @property {'ok'} status
 * @property {'package-lock'} format
 * @property {number|null} lockfileVersion
 * @property {{ key: string, dev: boolean }[]} packages
 * @property {Warning[]} warnings
 */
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
 * @typedef {Object} PipMetadata
 * @property {'ok'} status
 * @property {'pip-metadata'} format
 * @property {string} name                  the Name header
 * @property {string} normalizedName        PEP 503
 * @property {string} location              the site-packages or dist-packages directory
 * @property {string} distInfo              the dist-info directory name without `.dist-info`
 * @property {PythonRequirement[]} requires
 * @property {Warning[]} warnings
 */
/**
 * @typedef {Object} Pyproject
 * @property {'ok'} status
 * @property {'pyproject'} format
 * @property {string|null} name             [project] or [tool.poetry] name, normalized
 * @property {PythonRequirement[]} prod     what installing the project always brings
 * @property {{ name: string, requires: PythonRequirement[] }[]} groups   dependency groups by normalized name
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

export {};
