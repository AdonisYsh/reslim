# Error and warning codes

reslim names what went wrong with a stable `UPPER_SNAKE` code. The codes are
for programs; the sentences next to them are for people and may change in any
release (see [Compatibility](json.md#compatibility)).

- **Errors** stop the run: exit code 2 and a line `reslim: CODE: message` on
  stderr. Nothing is written to the report files.
- **Warnings** are in `warnings[]` of the [JSON report](json.md#warnings) and
  in the text and Markdown reports. The run goes on; the warning says what was
  not done or had to be assumed. A warning never changes the exit code.
- **Dockerfile issues** are what the parser found in the Dockerfile. They are
  not report warnings; they decide whether a rewrite is offered.

## Errors (exit code 2)

| Code | When |
| --- | --- |
| `NOT_A_TAR` | A tar header is malformed: the checksum fails, a numeric field is beyond ±2^53, a size is negative or unsafe, a sparse map or sparse logical size is negative, unsafe or inconsistent. Also when a record is too large to hold: a PAX or GNU long-name extension record (a PAX global header too), a sparse map or an old GNU sparse extension chain over 8 MiB. `details.offset` is where; 0 means the stream is not a tar at all. |
| `TRUNCATED_TAR` | The archive ends inside a header, an extension record or an entry's data. |
| `NO_MANIFEST` | The archive holds no image (no `manifest.json` or `index.json` entry whose config and layers are all present). |
| `MULTI_IMAGE_TAR` | The archive holds more than one image. Save one image per archive. |
| `INCONSISTENT_IMAGE` | `manifest.json` and `index.json` describe the same image with different layers, or the layer count differs from the config's diff IDs. |
| `UNSUPPORTED_LAYER_ENCODING` | A layer blob is neither a tar nor gzip, or is zstd on a Node that cannot inflate it (22.15 and newer can). |
| `UNSUPPORTED_LAYOUT` | A Windows image, foreign (non-distributable) layers, or a sparse entry in the outer archive. |
| `HISTORY_JSON_INVALID` | The `docker history` listing given as input is not usable. |
| `BASE_INSPECT_INVALID` | The base image inspect (`--base`) is not the `docker image inspect` output of an image. When the base was found from the Dockerfile's `FROM`, the run goes on without it. |
| `NO_INPUT` | Neither an image archive nor a history listing was given to the engine. |
| `IMAGE_TOO_LARGE` | A bound was passed: an image config over 4 MiB, more than 2,000,000 file entries over all layers (a run takes about 750 bytes of memory per entry, so this keeps it within 2 GB), more than 1000 layers, more than 100,000 members in the outer archive (each member counts, also when a name repeats), outer member names adding up to more than 32 Mi (33,554,432) characters, a file name over 4096 characters, or file names adding up to more than 256 Mi characters (characters here are UTF-16 code units: one outside the Basic Multilingual Plane counts twice). Also a byte total past 2^53 − 1 (9,007,199,254,740,991), where a number stops being exact: the regular files' sizes over the image, the layer tars, the layer blobs, or any total of the report. `details.limit` is the bound. |
| `WHITEOUT_NAME_INVALID` | A whiteout whose name targets nothing, `.` or `..` (`.wh.`, `.wh..`, `.wh...`). containerd refuses to apply such a layer, so no image built from the archive runs. `details`: `offset`, `name`, `layer`, `blob`. |

Errors that come from the command line, the input files or the sandbox (an
unreadable file, a Dockerfile that is not one, an unusable `TMPDIR`, a
`--baseline` that is not a reslim report) are plain messages without a code and
also exit with 2. Exit code 3 is an internal error, the `--timeout`, or out of
memory.

These are the codes reslim gives. A Node error code is not one of them, and no
`reslim: CODE:` line carries one: `ERR_ACCESS_DENIED` (Node's permission model,
or the lockdown of the analysis process, refused something it tried) ends the
run as an internal error with exit 3, and
`Z_BUF_ERROR` (zlib: a gzip'd input that ends too early) is reported as
`TRUNCATED_TAR` for a layer, and for a gzip'd archive as an input error, "the
gzip data is corrupt or truncated", exit 2.

## Warnings

Every warning has `code`, `severity` (`info`, `warn`), `message`, `module` and
sometimes `details`.

### Reading the archive

| Code | Meaning |
| --- | --- |
| `TAR_TRAILING_DATA` | Non-zero bytes follow the end-of-archive marker. |
| `TAR_NO_END_MARKER` | The stream ended without the two zero blocks. |
| `TAR_PAX_INVALID` | A malformed PAX record; the rest of that PAX header is ignored. A PAX global header is read only for this check: as in Go's archive/tar, which Docker and containerd use, its records change no entry. The first 20 are listed, then one more warning with `details.unlisted` (how many were not). |
| `WHITEOUT_INVALID` | Whiteout, opaque or root entries that carry file data (`details.count`, `details.bytes`, `details.examples`). The bytes count toward the layer's size (`markerBytes`) but are no file in the image. |
| `AUFS_PLINK_IGNORED` | Root-level `.wh..wh.aufs`, `.wh..wh.plnk` or `.wh..wh.orph` entries were dropped; their data still counts (`markerBytes`). |
| `SPARSE_ENTRY` | Sparse files are counted at their logical size. |
| `HARDLINK_TARGET_MISSING` | A hard link names a path that is not earlier in the same layer. |
| `JSON_BLOB_TOO_LARGE`, `JSON_BLOB_INVALID` | A manifest, index or config document is over its size limit or not JSON; it is treated as absent. |
| `MANIFEST_ENTRY_INVALID` | A `manifest.json` entry lacks `Config` or `Layers`; it is skipped. |
| `LARGE_IMAGE` | More than 1,000,000 entries: the run goes on but may be slow. |
| `CAPTURE_BUDGET_EXCEEDED` | Copies of package databases over the capture budget were released, lowest layers first; some package data is missing. |
| `ELF_BUDGET_EXCEEDED` | The ELF section tables kept reached the 64 MiB memory limit (an estimate of the heap they hold, not their size on disk); later ELF files are marked truncated, so stripping findings for them are less complete. |
| `DPKG_SUMMARY_TRUNCATED` | The dpkg status files list more than 500,000 packages; the summaries stop there. |
| `HASH_FAILED`, `SUBTLE_CRYPTO_UNAVAILABLE` | A file could not be hashed, or hashing is not available; waste that needs a hash stays `unproven`. |

### Packages

| Code | Meaning |
| --- | --- |
| `PACKAGE_DB_UNPARSEABLE` | A package database could not be read. `details.reason` says why: `SYNTAX`, `BAD_VALUE`, `BAD_SHAPE`, `BAD_JSON`, `BAD_PATH`, `MISSING_FIELD`, `UNKNOWN_FIELD`, `DUPLICATE`, `NO_FINAL_NEWLINE` (the last line is not terminated, so the file was cut short), `NOT_TEXT`, `NOT_BYTES`, `TRUNCATED` (the copy kept was cut at its size limit), `GZIP` and `UNKNOWN_FORMAT`. |
| `PACKAGE_FILES_UNKNOWN` | No file list was captured for a package, so its files are not attributed to it. |
| `OWNERSHIP_CONFLICT` | A path is listed by more than one package. |
| `APT_LOG_GZIP`, `APT_LOG_GZIP_FAILED`, `APT_LOG_GZIP_TOO_LARGE`, `APT_LOG_GZIP_BUDGET_EXCEEDED` | A gzip-compressed apt log was left compressed (it was not read at all, could not be decompressed, was over its size limit, or the total budget was used). |

### Dockerfile and history

| Code | Meaning |
| --- | --- |
| `HISTORY_UNRECONCILED` | The image history does not match its layers, so no Dockerfile line can be tied to a layer. |
| `HISTORY_TRUNCATED` | Some commands in the `docker history` listing are cut short (`details.entries`), so they cannot be matched to Dockerfile lines by text. Use `docker history --no-trunc`. |
| `HISTORY_SIZES_APPROXIMATE` | Layer sizes come from `docker history`, which rounds to 4 KiB blocks. |
| `ALIGNMENT_MISMATCH`, `ALIGNMENT_PARTIAL` | The Dockerfile does not match the image history (no line-level findings), or only partly (lines edited after the build; those lines are left alone). |
| `NO_DOCKERFILE` | No Dockerfile was given. This is no entry of `warnings[]`: it is the reason `--max-savings` and the headline give when the image hides bytes a rule could have acted on, so a saving may exist that reslim could not verify. |
| `NO_FINAL_STAGE` | The Dockerfile has no `FROM`. |
| `LAYER_EXPECTATION_MISMATCH` | An instruction was expected to produce (or not produce) a layer and the history says otherwise; the history is kept. |
| `SHELL_SPLIT_UNCERTAIN` | A `RUN` uses a construct that is not split into commands; it is treated as one unit and no fix edits it. |
| `FIX_REFUSED` | With `--fix` or `--fix-output`, the fix was not written: the Dockerfile or `.dockerignore` text was refused (it is not a change reslim's fixes make, or the file changed since it was read). Nothing was written; `details.reason` says why. The exit code is still what the checks say. |

### Base image

| Code | Meaning |
| --- | --- |
| `BASE_BOUNDARY_UNKNOWN` | No base image inspect was available, so base and user layers are not told apart. |
| `BASE_IMAGE_NOT_PREFIX` | The inspected image is not this image's base. |
| `BASE_PULL_REFUSED` | `--pull-base` did not pull the base: its registry is a local or private address and it came from the Dockerfile, not from `--base`. |
| `BASE_PULL_FAILED` | The pull failed; the message ends with the engine's last error line. |
| `BASE_INSPECT_TOO_LARGE` | `image inspect` of the base printed 16 MiB or more, so it was not used (a cut-off output is not JSON). Without it the base boundary comes from the Dockerfile alignment, else it is unknown (`BASE_BOUNDARY_UNKNOWN`). |

## Dockerfile issues

Found while parsing the Dockerfile; each has a `severity` and a line.

- Warnings: `SHELL_SPLIT_UNCERTAIN`, `EMPTY_CONTINUATION_LINE`,
  `CONTINUATION_AT_EOF`, `FROM_ARG_UNRESOLVED`, `FLAG_REPEATED_BARE`.
- Errors: `UNKNOWN_INSTRUCTION`, `INSTRUCTION_BEFORE_FROM`, `NO_FROM`,
  `MISSING_ARGUMENTS`, `DIRECTIVE_DUPLICATE`, `ESCAPE_INVALID`,
  `HEREDOC_UNTERMINATED`, `HEREDOC_INVALID`, `JSON_NOT_STRING_ARRAY`,
  `SHELL_NOT_JSON`, `FROM_INVALID`, `STAGE_NAME_INVALID`,
  `STAGE_NAME_DUPLICATE`, `ONBUILD_INVALID`, `EMPTY_COMMAND`.

`EMPTY_COMMAND` (error): an operator (`&&`, `||`, `;`) has no command on one
side, as in `RUN a && ; b`. reslim does not rewrite that `RUN`: a fix that
needed to split or merge it would have to guess what was meant.

A file whose first instruction is not a well-formed `FROM` (after `ARG`s) is
not taken for a Dockerfile: the run stops with exit code 2.
