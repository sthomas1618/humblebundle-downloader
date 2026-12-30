# Cross-command decision matrix

Phase 6A baseline: `fe3df39` (PR #36). This documents the TypeScript CLI, not
the original Python implementation. It changes no behavior. Update the relevant
row and tests together when a policy changes.

**Commands should agree on what a file is. They need not agree on what to do
with it.** A local EPUB can cover a reading need without being the requested
PDF, a valid PDF archive copy, or a file whose bytes can be compared to a PDF
checksum. Keep those decisions separate.

## Shared decisions

Use the same inputs and definitions wherever these questions arise. Not every
command asks every question, and some implementations still differ (see below).

| Question                          | Facts to preserve                                                                                                                                                                                                      | Existing implementation                                                                                              |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| What is in scope?                 | Active library, purchase keys, scan roots, platform and extension filters, explicit overrides, ordinary purchases vs. Trove.                                                                                           | [Configuration](../src/config/index.ts), [CLI resolution](../src/cli/utils/config.ts)                                |
| Which remote files are preferred? | Filter candidates, route by tier, apply each library's ordered preferences, then resolve competing routes by order. If no preferred extension is available, retain eligible candidates rather than inventing a format. | [Downloader](../src/download/downloader.ts): `selectRoutedDownloadCandidates`, `selectPreferredDownloadCandidates`   |
| What exists locally?              | Distinguish expected destination, actual path and library, exact filename, alias, different extension, ambiguous match and absence. A cache key is not proof of a file.                                                | [Downloader](../src/download/downloader.ts): `buildAuditCandidatePaths`, `findAuditFile`, `buildLocalDirectoryIndex` |
| What does it represent?           | Track the remote product, source PDF, native download, generated output and observed legacy or staged evidence separately. Matching a path does not establish source ownership.                                        | [Transform cache](../src/download/cache.ts): `findPdfCbzEntryByCbzPath`, `isPdfCbzTransformForSource`                |
| What is verified?                 | Filename, format rank, structural validity, Humble checksum, observed fingerprint and trusted generation hashes answer different questions. File changes can invalidate earlier evidence.                              | [Stable reads](../src/utils/safe-files.ts), [legacy verification](../src/tools/verify-legacy.ts)                     |

## Intentional policy differences

Treat these as constraints on a refactor. The links point to existing evidence,
not a claim that every combination already has a test.

| Operation                                        | Decision to preserve                                                                                                                                                                        | Effect and limits                                                                                                                                                                                                                                              | Evidence                                                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `download`                                       | An acceptable local file can satisfy a primary selection. A cached timestamp alone cannot satisfy a missing file.                                                                           | Stage transfers and check available validators before publishing. Do not infer replacement permission from format priority.                                                                                                                                    | [Synchronization](../tests/synchronization.test.ts)                                                       |
| `download --update`                              | Check exact filenames in the destination library for changes. Leave qualifying equivalents and tracked conversions alone.                                                                   | Restore missing files; do not update an alias or another library's copy in place as if it were the original.                                                                                                                                                   | [Synchronization](../tests/synchronization.test.ts)                                                       |
| Archive download, audit and deep inspection      | After a preferred primary selection, choose the first eligible configured archive format in the same routed library, excluding primary extensions. No archive selection on fallback-to-all. | Match in the mirror with format substitution disabled. Same-extension aliases may qualify. Keep archive cache keys separate.                                                                                                                                   | [Format priority](../tests/format-priority.test.ts), [audit layout](../tests/audit-layout.test.ts)        |
| `audit`                                          | Discover existing files across scan roots and rebuild associations. A match outside the destination library can still count.                                                                | Writes cache and catalog, not media. Preserve transforms, unrelated purchases and shared links in scoped audits. Full unfiltered purchase rebuilds and Trove have separate scopes. `--offline` skips per-file HEAD checks, not authentication.                 | [Audit layout](../tests/audit-layout.test.ts), [synchronization](../tests/synchronization.test.ts)        |
| `doctor` / `--deep` / `--hash`                   | Check local setup by default. Deep inspection compares selected downloads with cache and disk; hashing implies deep inspection. A found file can still be misplaced.                        | Report discrepancies, not repairs. An expected archive mirror is not a misplaced primary. Do not compare a generated CBZ to its source PDF's bytes.                                                                                                            | [Doctor](../tests/doctor.test.ts)                                                                         |
| `organize`                                       | Route existing files from saved metadata. Normal placement accepts files already in the routed library. Canonical or flat placement may reorganize within it.                               | Preview by default. Preserve the actual extension. Consider existing non-selected alternates separately, requiring their own extension and not treating absent alternates as missing preferred downloads. Canonical discovery can search aliases more broadly. | [Organization](../tests/organize.test.ts): alternate formats, equivalent filenames, canonical matches     |
| `cleanup`                                        | Empty folders by default. Legacy matching may rank by aliases, title, format and size. An ambiguous order needs review.                                                                     | Preview by default. Duplicate removal checks retained content; a format match alone is insufficient. Explicit `--legacy-folders --resolve-conflicts prefer-canonical --apply` can discard different content.                                                   | [Cleanup](../tests/cleanup.test.ts), [applyCleanupActions](../src/cleanup/cleanup.ts)                     |
| `enrich-metadata`                                | Inspect supported local files, including eligible archive mirrors, not just the preferred download.                                                                                         | Write a separate evidence sidecar. Conflicting metadata is not permission to rename, delete or download media.                                                                                                                                                 | [Enrichment](../tests/enriched-metadata.test.ts)                                                          |
| `pdf2cbz`                                        | Explicit transformation is independent of download priority. A CBZ preference is not a conversion request.                                                                                  | Render pages. Protect reconciled native targets even with `--overwrite` when using the same cache. Source archiving requires verified output and an eligible source.                                                                                           | [Conversion safety](../tests/pdf-correctness.test.ts)                                                     |
| `pdf2cbz --validate` / `--repair`                | Require a generated render and matching trusted PDF and CBZ hashes. Missing evidence is not an instruction to rebuild.                                                                      | Validation does not write. Repair can rerender eligible outputs; `--force` does not bypass ownership checks. Repair does not archive sources.                                                                                                                  | [PDF command](../src/cli/commands/pdf2cbz.ts): `runPdf2CbzRepairMode`                                     |
| `pdf2cbz --verify-legacy` / `--reconcile-legacy` | Verification can inspect untrusted historical pairs. Reconciliation requires a complete audit and checks freshness.                                                                         | Verification writes a resumable report only. Reconciliation previews by default; `--apply` records provenance and can publish verified staged recoveries only to missing targets. Observations never become trusted generation hashes.                         | [Reconciliation](../src/tools/reconcile-legacy.ts), [conversion safety](../tests/pdf-correctness.test.ts) |

## Phase 6B characterization cases

Use the [library scenario harness](../tests/helpers/README.md) for shared fixtures
and examples of running real command functions against an offline catalog.

### Phase 6B.4: File identity findings

The [file identity tests](../tests/file-identity.test.ts) distinguish local
satisfaction, byte validation and permission to overwrite:

- Doctor compares publisher size and MD5 only for the same format. An accepted
  EPUB is not a copy of the PDF. Missing-file and routing checks still apply.
- Audit counts tracked conversions as matches without creating ordinary download
  or flat-index associations. Reconciled native editions remain native.
- A failed conversion alone cannot exempt a later CBZ from validation. With
  `--hash`, a matching recorded SHA-256 identifies a prior output left by a
  failed retry. Checking a file does not authorize replacing it.

Canonical organization can keep the local filename and return early, so an
unchanged path alone does not establish that a CBZ came from the selected PDF.

### Scenario matrix

Use temporary libraries and mocked order data. Assert the selected candidate,
actual local match, cache and flat-index changes, diagnostic category and files
left on disk. A shared final count alone can hide different decisions.

| Fixture                                                                               | Expected distinction to preserve                                                                                                                      |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Configured books prefer EPUB, then PDF. Only PDF offered, local EPUB present.         | Primary discovery may accept the EPUB. Organization keeps its extension. An explicit PDF archive requirement still needs a PDF.                       |
| EPUB offered, only lower-ranked PDF local.                                            | The PDF does not satisfy the preferred EPUB. It can still be organized as an existing alternate.                                                      |
| No configured libraries; remote PDF and local EPUB or MOBI.                           | Preserve the legacy ebook exception in `canLocalFormatSatisfyRemote`. Do not silently extend it to configured libraries, archive matching or cleanup. |
| Same product in two orders; refresh only one.                                         | Preserve the other order's shared flat link and transform record. Test purchase-key scope separately from filtered and Trove audits.                  |
| PDF in another scan root; destination missing.                                        | Discovery can report presence, doctor can report wrong placement, and organize can propose a move. Update must not overwrite the out-of-library copy. |
| Native CBZ, trusted render, legacy extraction and staged recovery with similar names. | Test all four independently. Only the trusted render can qualify for automatic repair. No preference setting authorizes replacing a native file.      |

## Phase 6C.1: Format ranking

[Catalog extension parsing and ranking](../src/utils/filename.ts) are shared.
Download and cleanup accept exact extensions even when unranked. For different
extensions, `ranksAtLeastAsHigh` requires both to be listed and compares their
first positions. The caller chooses the relevant library and decides whether
substitution is allowed. Archive matching stays exact, and the legacy
EPUB/MOBI-for-PDF exception does not apply to cleanup.

See the [ranking tests](../tests/format-priority.test.ts) and the
[cross-command matrix](../tests/format-routing-matrix.test.ts).

## Phase 6C.2: Local file matching

Download, audit, deep inspection and organize use the same
[primary search](../src/download/downloader.ts) (`findLocalCandidate`).
Exact candidate paths precede a unique eligible directory alias, then a
unique eligible broader alias, then indexed filename matches. Canonical
organization can opt into global aliases. Archive searches use the archive
root and reject equivalent formats.

Download checks the expected destination and eligible flat-index path before
the indexed search. A match alone does not authorize an update: the filename
must match exactly and the path must be inside the routed library. Transform
protection and source ownership checks remain separate from path discovery.

## Phase 6C.3: Transform identity and ownership

The [transform cache](../src/download/cache.ts) exposes evidence, not permission
to replace a file. The [identity tests](../tests/pdf2cbz-cache.test.ts) and
[recovery scenarios](../tests/recovery-scope.test.ts) cover these distinctions:

- Discovery uses the first matching output record. A reconciled native record
  is not a conversion. Conversion and repair protect a path if **any** record
  marks it native, regardless of cache order.
- A path match alone does not establish PDF ownership. Organize checks the
  source key, original path or archive path in its extension-conflict branch.
  Repair can use an archived source only after a move or duplicate removal,
  falling back to the original PDF when available.
- A successful render with both generation hashes is evidence to check, not
  proof that current bytes match. Repair verifies both files. Observed hashes
  from legacy reconciliation or staged recovery cannot replace those hashes.
  Doctor can use an observed digest to recognize prior output after a failed
  retry without granting repair permission.

### Deferred: Conflicting CBZ records

**Priority: medium.** If multiple transform records point at one CBZ, insertion
order may affect discovery, validation and download decisions. Before choosing
precedence, count duplicate output paths in real caches using a read-only scan
and platform path comparison. Distinguish identical records from conflicting
source keys, statuses or reconciliation evidence.

Test both insertion orders for native, generated, reconciled and failed records.
Compare download, audit, doctor and organize outcomes. Any proposed rule must
be deterministic and retain native overwrite protection in conversion and repair.

## Phase 6C.4: Cache associations

[Cache writes](../src/download/cache.ts) associate a matched or successfully
transferred file with its purchase keys and, for flat libraries, the shared key
and purchase locations. Retrying a failed transfer must not require clearing
phantom links. Archive purchases can share a transfer without joining the
primary flat index.

- Download preserves cached metadata for local matches. Audit refreshes the
  selected associations and removes only links within its scope. Both count
  tracked conversions without publishing ordinary download associations.
- Organize uses the same flat link builder with its own destination folder
  inference and action eligibility checks.
- See [library lifecycles](../tests/library-lifecycle.test.ts) and
  [scoped recovery](../tests/recovery-scope.test.ts).

## Phase 6C.5: Remaining decisions

Reviewed at `fa7e0d5`. Sharing a selector does not guarantee that callers
provide it with the same evidence.

### Resolved: publisher evidence in legacy cleanup

[Cleanup](../src/cleanup/cleanup.ts) now passes known publisher folders and
publisher media scores to the shared router, as download, deep inspection and
[organize](../src/organize/organize.ts) do. It still routes one saved download
at a time and retains its own size, ambiguity and conflict safeguards.

Reproduced with the [offline scenario harness](../tests/helpers/library-scenario.ts):

1. Configure Books (default) and Comics, each with an EPUB extension route,
   Books first. Seed metadata for both orders below.
2. In `Humble Comics Bundle: Long Run by Fictional Press`, include
   `Space Adventure Issue 1` with `issue1.pdf`.
3. In `Reference Bundle by Fictional Press`, include `Ambiguous` with
   `ambiguous.epub`. Place its catalog bytes at `Books/REFERENCE/ambiguous.epub`.
4. Deep doctor for the second purchase routes it to Comics. Canonical organize
   and legacy cleanup both propose Comics. Previously, cleanup proposed Books.

The [routing matrix](../tests/format-routing-matrix.test.ts) compares preview
destinations and verifies the applied move. When the comics history belongs
to an unrelated publisher, the EPUB stays in Books.

### Shared media scoring

Download and organize share [media scoring helpers](../src/utils/media.ts)
for library identification, signal parsing and selecting a unique positive
leader. A tied score does not choose a library. Download still assigns routing
weights; organize adds its own publisher and library weights when deciding
which duplicate to retain. See the [scoring tests](../tests/media.test.ts)
and [publisher-focused duplicate scenario](../tests/organize.test.ts).

### Shared product planning

Download, audit and deep inspection use
[`planProductDownloads`](../src/download/downloader.ts) for web candidates.
It selects primary formats first, derives eligible archive alternates from
that selection and builds purchase and flat-library keys. It does not access
the filesystem, transfer files or update the cache.

Download and deep inspection use `resolveProductDestination` to resolve
publisher spelling independently under each root. Audit searches for existing
files without requiring an expected destination. The [routing matrix](../tests/format-routing-matrix.test.ts)
checks doctor predictions against actual downloads and subsequent audits for
both flat and bundle layouts.

### Phase 6 boundaries

Keep audit counters, non-web downloads, network requests, conflict handling
and writes in their callers. Path and scan unification remains deferred:
cleanup folds case when deduplicating roots while download uses exact strings.
Organize infers bundle folders from all saved filenames, while remote commands
use eligible web filenames. These differences need separate policy decisions.
