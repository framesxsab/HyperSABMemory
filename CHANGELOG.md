# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.11.0] - 2027-01-02

Stable release promoting `v1.11.0-preview.1` (**Retrieval & Storage Efficiency**) with targeted cold-bootstrap SQLite contention hardening, split Windows telemetry test reliability, and documentation synchronization. Keeps **JSON (`memory_store.json`) as the default backend**, experimental **SQLite FTS5 strictly opt-in (`HYPERSABMEMORY_STORAGE=fts5`)**, and **vocabulary expansion disabled (`expandVocabulary: false`)**. Zero new runtime dependencies, zero telemetry, zero paid APIs. External 14-day human developer feedback remains outstanding.

### Changed (Since `v1.11.0-preview.1`)

- **Cold FTS5 bootstrap contention (`src/memory/ftsStore.ts`)**: Added `preloadBetterSqlite3()` to warm `better-sqlite3`'s JS wrapper and native `.node` binding via an isolated `:memory:` handle strictly *outside* `memory_store.json.lock` during cold bootstrap (never opening or modifying any on-disk database outside the lock; `2,000 ms` lock budget and JSON lazy loading preserved). In balanced rotated `A/B/C` trials (Windows Node `22.14.0`, `12` rounds/size), `lockHoldMsAll` p50 fell `56.90 → 19.34 ms` (`-66.0%`, 4 procs) and `55.45 → 17.98 ms` (`-67.6%`, 6 procs); compiled `FtsStore` 4-process `firstWriteMs` p50 fell `252.79 → 127.20 ms` (`-49.7%`, p95 `385.44 → 236.55 ms`, `-38.6%`).
- **Split slow Windows telemetry test (`tests/relayLaunch.test.ts`)**: Separated the combined telemetry test into 3 independent `it(...)` cases (missing terminal usage/retry refusal, custom runner unverified telemetry, and imported unverified bootstrap exclusion) with zero assertions removed and zero timeout changes.
- **Documentation & stable-doc guards (`README.md`, `docs/WORKFLOWS.md`, `docs/RELEASE_NOTES_v1.11.0.md`, `tests/releasePreflight.test.ts`, core docs)**: Removed stale `v1.5.0` setup instructions and author-local filesystem paths from `docs/WORKFLOWS.md`, replaced preview-branch links in `README.md` with stable/tag-pinned links, added migration backup retention and safe-cleanup guidance, synchronized release metadata, and added narrowly scoped automated documentation guards rejecting author-local paths, stale `v1.5.0` active instructions, and preview-branch links in stable docs without flagging valid historical references.

### Summary of Cumulative Changes Since `v1.10.0`

See [`[1.11.0-preview.1]`](CHANGELOG.md) below for the complete engineering breakdown of lazy CLI startup (`1,385.2 ms → 60.3 ms` `--version` median), npm source-map exclusion (`300 → 164` files, `-36.0%` unpacked bytes), shared BM25 primitives and explicit `list --rank`/`--bm25`, `list_ranked` Context Inspector tracing, reversible `archive`/`unarchive`/`archive-list` and advisory `supersession-candidates`, experimental opt-in SQLite FTS5 (`HYPERSABMEMORY_STORAGE=fts5`), canonical 11-state backend authority and required identity enforcement, read-only connection lifecycle recovery, and Dashboard `Archived`/`Storage` UI updates.

## [1.11.0-preview.1] - 2027-01-01

Opt-in developer preview (`--tag preview`) delivering **Retrieval & Storage Efficiency** on top of stable `v1.10.0`. Keeps JSON (`memory_store.json`) as the default backend, keeps experimental SQLite FTS5 strictly opt-in (`HYPERSABMEMORY_STORAGE=fts5`), keeps vocabulary expansion disabled by default (`expandVocabulary: false`), and keeps MCP tool profiles, token budgets (`1,500`/`600`/`400`), and Context Inspector privacy caps (`16 KiB`) unchanged. Stable `latest` remains `1.10.0`.

### Fixed

- Existing FTS5 stores open for reading without DDL or metadata writes. A later write reopens and rechecks the file and ownership before mutating it. Incompatible schema or permission failures require explicit recovery.
- Split the backend identity matrix into independent tests without changing timeouts. The release notes report the corrected build's measurements.

### Added

- **Shared retrieval primitives (`src/memory/retrievalPrimitives.ts`)**: Consolidated `COMMON_QUERY_TERMS`, `normalizeToken`, `tokenizeSearchText`, `tokenizeSearchQuery`, `buildFtsNormalizedText`, `collectRecordPaths`, `recordSearchText`, `queryIdentifiers`, `normalizePathKey`, and opt-in-only `expandQueryConservative` (default `false` because held-out natural-query MRR regressed from `0.4485` to `0.4226`).
- **Explicit ranked CLI listing & Context Inspector route**: Added `--rank` / `--bm25` and `--include-archived` to `hypersabmemory list` while preserving literal substring matching by default; added `list_ranked` and a redacted `storage.backend` trace stage to `src/harness/inspectRequest.ts`.
- **Backend identity integrity closure (fixes Codex P0-3 & P1)**:
  - Required complete ownership identity (`src/memory/storageBackend.ts`, `src/memory/ftsStore.ts`, `src/memory/storageMigration.ts`): `StorageBackendMarker` now requires both `ownershipId` (non-empty trimmed control-char-free string, `<= 256` chars) and `generation` (positive safe integer via `parsePositiveIntGeneration`, rejecting `0`, negatives, floats, leading zeros, empty, and non-numeric strings). Eliminated optional-identity bypasses in `readBackendMarker`, `FtsStore.assertOwnershipAndFile`, `validateMarkerMatchesDbExpectation`, `inspectAndVerifyFtsDb`, reverse `promoting` recovery, and `BEGIN IMMEDIATE` re-checks.
  - Strict legacy compatibility & zero silent repair: `FtsStore.openDb()` only initializes `ownership_id`/`ownership_generation`/`storage-backend.json` when creating a brand-new database on an empty workspace; existing unmarked databases carrying any of `ownership_id`, `ownership_generation`, or `backend_retired` never qualify as legacy and never receive auto-generated replacement markers.
  - Exhaustive identity matrix regression covering exact Codex P0-3 (cross-workspace DB swap with removed `ownershipId`), exact Codex P1 (deleted `meta.ownership_generation`), missing/invalid/malformed marker and DB meta fields, retired DBs, interrupted forward/reverse migrations, genuine legacy unmarked DBs, and CLI/API/MCP/Dashboard fail-closed enforcement.
- **Backend authority audit closure (fixes Codex P0-1 & P0-2 missing/obsolete DB migrations)**:
  - Canonical 11-state backend classifier (`classifyBackendState()` in `src/memory/storageBackend.ts`) shared across `resolveStorageBackend`, `assertBackendOwned`, `getStorageStatus` (adds `authorityState` and `walOrShmPresent`), `migrateJsonToFts5`, and `migrateFts5ToJson`.
  - Rejects `conflict_fts5_missing_db` (never reconstructs SQLite from obsolete JSON or initializes an empty DB when `storage-backend.json` specifies `fts5` and `memories.db` is missing), `conflict_json_with_fts5_artifacts` (never accepts obsolete/restored SQLite over newer JSON), `conflict_unmarked_both`, `conflict_unmarked_orphan_wal`, corrupt backend/migration markers, and `unmarked_fts5_only` databases carrying ownership or retirement metadata.
  - Validates `meta.ownership_id`, `meta.ownership_generation`, `meta.backend_retired`, and `storage-migration.json` generation before accepting any DB for reads, writes, idempotent repeats, reverse migrations, or `cleanup_pending` deletion (re-verified inside `BEGIN IMMEDIATE`), preserving every file on refusal.
  - Added child-process-isolated installed-tarball fault harness covering both Codex authority P0s, snapshot locking, ownership fencing, `ENOSPC` rollback, and CLI recovery with clean exit `0` including full temp-dir teardown.
- **Storage integrity closure (fixes Codex P0-1 & P0-2)**:
  - Single-lock atomic forward migration snapshot (`SqliteStore.inspectHealthUnderLock()` in `src/memory/sqliteStore.ts` + `src/memory/storageMigration.ts`): holds `memory_store.json.lock` continuously from raw primary/tombstone read through SHA-256 verification, fsynced backup creation, staging integrity/digest parity check, atomic DB promotion, and backend marker installation — eliminating TOCTOU omission of concurrent writes and blocking `.pending.json` / non-authoritative fallbacks.
  - Cross-instance & cross-process backend ownership fencing (`STORAGE_BACKEND_STALE`, `STORAGE_MIGRATION_IN_PROGRESS` in `src/memory/storageBackend.ts`, `src/memory/sqliteStore.ts`, `src/memory/ftsStore.ts`): `storage-backend.json` now carries monotonic `generation` and `ownershipId`; every JSON read/write (including `getActiveSnapshot` cache reuse) revalidates ownership under `memory_store.json.lock`, and every FTS5 read/write revalidates marker, `storage-migration.json`, `(dev, ino)` file identity, `meta.ownership_id`, and `meta.backend_retired` inside `BEGIN IMMEDIATE` (with first-time FTS5 bootstrap serialized under `memory_store.json.lock`). Covers existing instances, CLI, MCP (`isError: true` / resource rejection), and Dashboard (HTTP `503`).
  - Crash-safe reverse migration & recovery (`storage-migration.json`): `migrateFts5ToJson` holds `memory_store.json.lock` + SQLite `BEGIN IMMEDIATE`, stages and SHA-256 verifies JSON/backup/tombstones, commits `meta.backend_retired` before switching markers, creates a self-contained WAL-consistent backup via `VACUUM INTO` (`memories.db.pre-json.bak`), enters fail-closed `cleanup_pending` if open Windows handles block `unlinkSync`, and recovers idempotently at every promotion boundary.
  - Two-phase SQLite FTS5 candidate subquery (`src/memory/ftsStore.ts`): sorts only `(rowid, bm25(memories_fts))` in the inner subquery (`LIMIT cap + 40`) before joining `memories.payload_json` and `tombstones`, cutting `50k` cold query `216.1 ms → 92.2 ms`, warm p50/p95 `114.7/182.2 ms → 38.0/62.3 ms`, and `100k` warm p50/p95 `252.5/347.2 ms → 72.6/117.8 ms` in the `closure` run while preserving `120/120` exact top-5 parity and zero leaks. Paired production benchmark on earlier baseline `2cd3e61` (`4` AB/BA trials/size, Windows Node `22.14.0`): at `50k`, FTS5 `127.2 ms` cold / `44.1/82.2 ms` warm p50/p95 / `8.6 ms` write p50 / `70.1 KB` OS write I/O / `77.6 MB` peak RSS vs JSON `2,502.3 ms` / `122.4/358.3 ms` / `480.9 ms` / `46.27 MB` / `479.6 MB` (`+25%` disk); at `100k`, FTS5 `190.4 ms` cold / `76.4/136.8 ms` warm p50/p95 / `6.0 ms` write p50 / `61.8 KB` OS write I/O / `79.1 MB` peak RSS (`100k` JSON skipped for host RAM).
- **Experimental opt-in SQLite FTS5 backend (`HYPERSABMEMORY_STORAGE=fts5`)**: Added `src/memory/storageBackend.ts`, `src/memory/ftsStore.ts`, and `src/memory/storageMigration.ts` using existing `better-sqlite3@12.9.0` (loaded lazily via `createRequire` so JSON startup never loads native SQLite). Includes `WAL` + `synchronous=FULL` + `BEGIN IMMEDIATE` transactions, `idx_memories_dedupe` expression index, exact corpus-level `term_stats`/`meta` IDF parity (`120/120` exact top-5 match vs JSON on the held-out 10-repo suite), immutable `tombstones`, `PRAGMA integrity_check`, `openDb()` handle cleanup on error, backend ownership guard failing closed on mismatch or orphaned `memories.db`, `storage status [--json]`, and reversible verified `storage migrate --to-fts5|--to-json [--dry-run] [--json]`. JSON (`memory_store.json`) remains the default.
- **Reversible archival & advisory supersession candidates**: Extended `MemoryStatus` with `'archived'` (`archivedAt`, `archivedReason`) on both `SqliteStore` and `FtsStore`; added `archive <id> [--reason]`, `unarchive <id>`, `archive-list [--json]`, and read-only `supersession-candidates [--json]`. Preserves old valid decisions indefinitely with zero automatic age-based expiry, deletion, or semantic invalidation.
- **Additive Dashboard & Doctor awareness**: `doctor` reports `valid SQLite FTS5 (experimental)` when active; `/api/memories` supports `?includeArchived=1` and `state=archived` with additive `storageBackend` and redacted `archivedReason`; `/api/status` adds `storageBackend` and `counts.archived`; **Memories** adds `Archived` state filtering, **Diagnostics → Context inspector** adds `list_ranked`, and **Settings** displays `Storage: JSON (default) / SQLite FTS5 (experimental)`.
- **Regression & fault-injection suite (`tests/retrievalAndFts5.test.ts`)**: Covers shared tokenization, literal vs `--rank`/`--bm25`, `list_ranked` privacy, `--version` fast-path, JSON-vs-FTS5 top-5 and corpus-IDF parity, zero forgotten/superseded/archived leaks, terminal forgetting refusal, migration dry-run/mismatch/rollback under injected `EIO`/`ENOSPC`, orphaned `memories.db` fail-closed guard, corrupt DB rejection, 4-process concurrent writes, `SIGKILL` durability, read-only DB write refusal, and dashboard API fields.

### Changed

- **CLI lazy loading & `--version` fast-path (`src/cli/index.ts`, `src/cli/program.ts`, `src/cli/taskCommands.ts`)**: Bypassed Commander, SQLite, TypeScript, and MCP initialization for lone `-V`/`--version` (`1,385.2 ms → 83.3 ms` median on Windows Node 22; `16.6×` faster) and converted heavy action imports in `program.ts` and `taskCommands.ts` to dynamic `await import(...)`. Kept `memoryCommands.ts` synchronous to preserve `program.parse(...)` callers.
- **NPM tarball packaging (`package.json`, `tests/packageMetadata.test.ts`)**: Excluded `dist/**/*.map` from published tarballs (removing 144 `.map` files while keeping `sourceMap: true` and `declarationMap: true` in `tsconfig.json` for local source debugging; see release verification artifacts for exact packed tarball digests/sizes).
- **CLI `remember` help clarity**: Documented the CLI (`remember <content> -c <category>`) vs. JS (`TemporalMemoryEngine.remember(category, content)`) argument order.

## [1.10.0] - 2026-12-31

Stable release promoting `v1.10.0-preview.1` (**Context Intelligence**) and `v1.10.0-preview.2` (**Evidence Transparency**) together with comprehensive **reliability, durability, rollback protection, and multi-agent coordination** hardening on top of `v1.9.1`. Fully local-first and offline-capable with zero telemetry, no cloud service, and no paid inference APIs.

### Added (Cumulative Since `v1.9.1`)

- **Context Inspector & Request Tracing (`preview.1`)**: Local current-read explanations via CLI `explain`, **Diagnostics → Context inspector**, and opt-in full-profile MCP `hypersabmemory_inspect` (`HYPERSABMEMORY_INSPECT=1`). Uses in-process `AsyncLocalStorage` (`src/harness/requestTrace.ts`) with opaque request-local ordinals, a hard 16 KiB serialized ceiling, comparator precedence explanations, per-term BM25 contributions, route-specific reason codes, and rendered `DELIVERED` / `NOT_CONFIRMED` membership.
- **Evidence Transparency (`preview.2`)**: Additive optional `fileChecks` (capped at `16`) and `checksTruncated` on loopback `GET /api/memories` (`buildMemoryFileChecks`, zero extra filesystem reads), expanded **Memories** per-file byte status rows (`Current`, `Modified`, `Missing`, `Unavailable`, `Status omitted`, `No captured digest`), `(bytes only)` summaries, qualified `VERIFIED (bytes match)` / `decision unassessed` relay/capsule lines, and separate task-vs-workspace handoff scopes.
- **Authoritative Task Ledger Health API (`src/cli/cliUtils.ts`)**: `readTaskLedgerState()` distinguishes `EMPTY`, `HEALTHY`, `RECOVERABLE`, `CORRUPT`, and `UNCERTAIN` across CLI, handoff, and recovery surfaces.

### Fixed

- Swarm renewals carrying a generation now require a matching live lock, including after restart. Both MCP transports expose and validate `generation` and return ownership details. `sync_swarm` uses the same default session ID as claims.
- Dashboard Diagnostics reports unreadable swarm state as HTTP `503` (unavailable) and History displays actionable rollback refusal guidance.

- **Rollback safety (`src/hooks/autoCommit.ts`, `src/server/dashboardServer.ts`)**: Hold `hypersabmemory-checkpoint.lock` continuously across validation, safety checkpoint creation, checkpoint verification, and `git reset --hard`. Use NUL-delimited (`-z`) collision detection covering exact paths, file-vs-directory ancestor/descendant collisions (e.g. `cache` vs `cache/local.txt`), ignored directories/symlinks, unusual filenames, and platform-appropriate casing. Refuse rollback if the safety checkpoint throws, returns a non-clean/failed/invalid hash, does not match `HEAD`, workspace changes occur after checkpointing, or any unresolved Git operation (`MERGE_HEAD`, `rebase-merge`, `rebase-apply`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`) is active. Preserve GC-safe refs `refs/hypersabmemory/last-pre-rollback` (and `refs/hypersabmemory/last-pre-rollback-index` for mixed staged+unstaged changes). Return actionable error text from `POST /api/rollback` on rejection.
- **Swarm ownership & persistence (`src/memory/swarmMesh.ts`, `src/mcp/server.ts`)**: Use stable instance-level session identity, stop swallowing `saveState()` write failures, strictly validate full persisted swarm state structure and entries (throwing `SWARM_STATE_CORRUPT` on malformed shapes, dates, duplicates, or invalid generations), add monotonic generation fencing (`stale-generation` / `generation-required` rejection on cross-instance or post-restart generation-less release and renewal), track instance-owned lock generations so same-instance callers remain compatible, and forward optional `sessionId`/`generation` through MCP handlers.
- **Memory write durability (`src/memory/sqliteStore.ts`)**: Persist a write-ahead `memory_store.json.write-intent.json` marker (written directly and fsynced **before** creating or renaming `.tmp`) plus best-effort `.rejected-tmp.json`, so fresh readers and subsequent saves never resurrect definitely rejected `.tmp` payloads even when post-failure writes hit `ENOSPC`. Keeps unmarked legacy crash-fallback compatibility.
- **Task journal & recovery consistency (`src/memory/taskLedger.ts`)**: Re-read pending journal entries after acquiring `BEGIN IMMEDIATE` in `recoverPending()`, and add `reconcilePendingUnderLock()` inside `mutate()` so no mutation advances past an unresolved journal entry.
- **Consistent state readers & diagnostics (`src/cli/cliUtils.ts`, `src/cli/handoffCommand.ts`, `src/harness/sessionRecovery.ts`, `src/cli/doctor.ts`, `src/mcp/server.ts`)**: Added `readTaskLedgerState()` distinguishing `EMPTY`, `HEALTHY`, `RECOVERABLE`, `CORRUPT`, and `UNCERTAIN`; updated `handoff` to warn and withhold un-scoped workspace facts when the ledger is untrusted and note omitted active tasks; prevented `sessionRecovery` from reporting `empty`/`not_found` when primary `tasks.json` is missing with a backup or corrupt; rejected MCP JSON-RPC errors and empty `tools` arrays in `doctor`; reported non-clean `hypersabmemory_checkpoint` statuses honestly (`isError: true`).
- **Retry safety & partial operation receipts (`src/cli/recoverCommand.ts`, `src/cli/taskWorkflow.ts`)**: Prevalidate handoff destination and minimum JSON budget before `recover --claim`, retain `safeClaimed` in compact JSON fallback candidates when it fits, and wrap post-commit `saveSessionCredential` failures in `CREDENTIAL_PERSISTENCE_FAILED` with a committed receipt (without plaintext `leaseToken`).
- **Grounded verification & warning preservation (`src/memory/implementationEvidence.ts`, `src/memory/groundedSearch.ts`, `src/harness/taskContext.ts`, `src/mcp/server.ts`)**: Use the cached TypeScript AST (`findDeclarationLineIndex`) for JS/TS/JSX/TSX declaration verification; preserve `DRIFTED` status and `Prior plan (recheck):` when `renderTaskCapsule` exceeds the 600-token ceiling; append stale/changed evidence warnings on idle MCP context hits.
- **Conservative auto-supersession (`src/memory/temporalMemory.ts`)**: Preserve case and internal whitespace in `shouldAutoSupersede()` so code-sensitive identifiers, paths, and quoted literals are not silently merged.

## [1.10.0-preview.2] - 2026-12-30

Opt-in developer preview (`--tag preview`) delivering **Evidence Transparency & Trustworthy Handoffs** on top of `v1.10.0-preview.1` — clarifying that matching file hashes prove byte identity only, separating task-scoped decisions from workspace memory in handoffs, and adding per-file evidence status inside the local dashboard **Memories** view with zero schema changes, zero extra disk reads, and unchanged token budgets.

### Added

- Additive optional `fileChecks` and `checksTruncated` fields on loopback `GET /api/memories` (`buildMemoryFileChecks` in `src/server/dashboardServer.ts`), reusing the single `evaluateMemoryEvidence` result per returned row with zero extra filesystem reads, a 16-reference cap (`MAX_DASHBOARD_FILE_CHECKS`), and omission on ambiguous redaction-label collisions or conflicting statuses while preserving aggregate `freshness` over all references.
- Expanded **Memories** per-file evidence view (`src/server/dashboardClient.ts`, `src/server/dashboardStyles.ts`) displaying `Decision` / `Record`, `Supporting evidence` rows (`Current`, `Modified`, `Missing`, `Unavailable`, `Status omitted` for unmapped indices when `checksTruncated` is true, `No captured digest`), `(bytes only)` summary qualifier, partial-coverage notices, honest `Decision applicability` / `Evidence review` text (incorporating aggregate `freshness` when `!checks.length || x.checksTruncated`), legacy server fallback when `fileChecks` is absent, and screenshot `docs/dashboard-memories-evidence.png`.

### Changed

- Qualified task relay and capsule rendering (`formatPinLine`, `formatDecisionPinLine`, `formatRelay`, `renderTaskCapsule` in `src/harness/taskContext.ts`) so `VERIFIED` lines state matching file bytes only (`VERIFIED (bytes match) · <path>`, `decision unassessed`), `DRIFTED` lines report the specific conflict/missing/unavailable/changed reason (`DRIFTED (bytes changed|missing|unavailable) · <path>`), receipt counts report `pins match`, and `SUPERSEDED · <path>` / `SUPERSEDED · decision pins for <decision>` keep compact exact prefixes for the 600-token handoff ceiling.
- Clarified separate task vs. workspace decision scopes in `buildForwardBrief` (`## Active tasks (task-scoped)` in `src/cli/handoffCommand.ts`), `task show` decisions status output (`src/cli/taskCommands.ts`), and `--pin-evidence` CLI help text for `remember` and `supersede` (`src/cli/memoryCommands.ts`).
- Updated documentation (`README.md`, `CHANGELOG.md`, `docs/WORKFLOWS.md`, `docs/KNOWN_LIMITATIONS.md`, `docs/AGENT_HANDOFF.md`, `Architecture.md`, `Design.md`) with the 8-step selective code+policy pinning walkthrough, updated `agent relay` wording, evidence-transparency limitations, `buildMemoryFileChecks` contract, and current light/dark editorial dashboard design tokens.

## [1.10.0-preview.1] - 2026-12-30

Opt-in developer preview (`--tag preview`) adding **Context Intelligence**: local request-scoped tracing, deterministic ranking explanations, rendered evidence membership, source/decision validity inspection, and compression accounting — with zero default context tokens, zero default MCP schema overhead, and no default trace persistence. Offline vocabulary expansion remains unshipped.

### Added

- Local current-read explanations through CLI `explain`, opt-in full-profile MCP `hypersabmemory_inspect` (`HYPERSABMEMORY_INSPECT=1`), and **Diagnostics → Context inspector** in the local dashboard.
- Request-scoped `AsyncLocalStorage` observer (`src/harness/requestTrace.ts`) enforcing opaque request-local ordinals, bounded stages, observer failure isolation, and a hard 16 KiB serialized ceiling.
- Deterministic comparator explanations (`exact path > runtime definitions > definitions > adjusted score > stable posting order`), per-term BM25 contributions, duplicate tracking, route-specific reason codes, source/task-revision inspection, and token-budget accounting across existing 1,500-token headers and 600-token handoffs.
- Offline three-domain vocabulary experiment (`scripts/vocabulary-experiment.mjs`, kept strictly outside production due to +84.7% warm p95 latency regression) and published `v1.9.1` upgrade regression fixture.
- Preview tester guide (`docs/PREVIEW_TESTER_GUIDE.md`), release notes (`docs/RELEASE_NOTES_v1.10.0-preview.1.md`), and packaged dashboard capture (`docs/dashboard-inspector.png`).

### Fixed

- Report delivered `idle`, full context header, and projected `handoff` facts from final rendering/serialization; distinguish clipped, omitted, and unavailable provenance instead of inferring membership from summaries or pre-compression lists.
- Reject task selectors on workspace-wide routes (including `handoff`) with `INVALID_REQUEST` / `TASK_SCOPE_UNSUPPORTED` instead of silently ignoring them.

### Changed

- Corrected `list`/`recall` CLI help and documentation to describe literal substring matching rather than BM25 ranking.

## [1.9.1] - 2026-12-29

### Documentation and release checks

- Put dashboard screenshots, rollback safety, setup and task handoff examples in the package README.
- Require a recorded README review and test the stable series, documentation links and dashboard image paths during releases.
- No runtime changes since 1.9.0.

## [1.9.0] - 2026-12-29

Promotes HyperSABMemory `1.9.0` to stable release (`latest` candidate) from the published `v1.9.0-preview.3` baseline (`fd8bc241f54a9457acc807f0cc98145f498ed525`) with post-preview.3 **recovery consistency and handoff attribution hardening** (`7bb9233`, `1f0ff0c`; `srcChangedFromPreview: true`). Combines every improvement delivered across `preview.1`, `preview.2`, and `preview.3` — fully local-first and offline-capable with zero telemetry, no mandatory watchers, and no paid APIs.

### Added (Cumulative Since `v1.8.0`)

- **Modular 7-view local dashboard (`preview.3`, `src/server/dashboard*.ts`)**: `Overview`, `Memories` (paginated, searchable, active/superseded filtering via `/api/memories`), `Tasks`, `Continuity` (task-scoped copyable commands and drift status), `History` (`/api/diff` vs `HEAD` plus guarded destructive `Roll back…` via `POST /api/rollback`), `Diagnostics` (context budget, traces, graph, swarm), and `Settings` (theme + opt-in 10s auto-refresh). Strictly bound to `127.0.0.1`; standalone `hypersabmemory dashboard` does not start watchers or auto-checkpoints.
- **One-command cross-agent session continuity (`preview.1`, `src/harness/sessionRecovery.ts`, `src/cli/recoverCommand.ts`)**: Automatic secret-redacted task-scoped snapshots (`.hypersabmemory/session_recovery.json`, `schemaVersion: 2`) distinguishing **observed**, **inferred**, and **unknown** fields; `hypersabmemory recover` with `--agent <id> --claim`, `--format text|handoff|markdown|json`, overwrite-safe `--write <path>` (`flag: 'wx'`), strict `--budget`, `--cwd`, `--json`, and `--explain`.
- **Session-bound lease credentials (`preview.2`, `src/memory/sessionCredentials.ts`, `src/memory/taskLedger.ts`)**: Binds leases to `(agentId, sessionId, sha256(leaseToken))` inside `tasks-coordinator.sqlite` while keeping private 256-bit tokens outside the repository under OS user-private state (`0o700`/`0o600`). Blocks same-`agentId` takeovers and silent revision/generation adoption across CLI, `recover --claim`, MCP (`full` and `relay`), and `RelayLifecycleEngine`.
- **Crash-consistent recoverable task persistence (`preview.2`, `src/memory/taskLedger.ts`)**: Durable `synchronous = FULL` journal (`tasks-journal.sqlite`) + `BEGIN IMMEDIATE` coordinator lock before replacing `tasks.json`, deterministic roll-forward/rollback recovery, and explicit `TASK_COMMIT_UNCERTAIN` / `bindingMode: "uncertain"` surfacing on divergence.
- **Snapshot-cached hybrid search (`preview.1`, `src/memory/hybridSearch.ts`)**: Inverted posting index keyed by `ActiveMemorySnapshotToken` with redundant tokenization eliminated in fused `search()` (`2.27×` BM25 warm avg, `9.47×` fused warm avg on a 500-record corpus).
- **Priority-based Unicode-safe context compression (`preview.1`, `src/harness/tokenCompressor.ts`)**: Fixes `0–24` token budget overflow, adds surrogate-pair-safe `sliceUtf16Safe()`, and preserves objectives, blockers, next actions, warnings, and delimiters via `compressStructuredSections()`.
- **Updated public dashboard screenshots (`preview.3`)**: `docs/dashboard.png`, `docs/dashboard-tasks.png`, and `docs/dashboard-continuity.png` pinned to commit `8b4e1aa3e760966758145b99b686fe41530f694c`.

### Fixed (Post-`v1.9.0-preview.3` Recovery Consistency Hardening — `7bb9233`, `1f0ff0c`)

- **Unified task-scoped memory projection (`projectMemoryRecord()` in `src/harness/taskProjection.ts`)**: Enforces deterministic supersession filtering across `content`, `intent`, `errorsAndFixes`, `artifacts`, and `evidence` paths identically in `src/mcp/taskTools.ts` (`task_grounded_query`), `src/cli/recoverCommand.ts`, and `src/cli/handoffCommand.ts`.
- **Multi-task handoff attribution & surviving-statement projection (`splitStatementUnits()` in `src/harness/taskProjection.ts`, `src/cli/handoffCommand.ts`)**: Splits statements across line, pipe (`|`), sentence, and semicolon boundaries; evaluates supersession against **all active tasks**; preserves surviving statements with per-task `retiredBy` attribution; and requires **explicit acceptance** (`acceptedBy`) rather than silently attributing non-retired statements in mixed records to a task.
- **Active-pin decision classification (`src/harness/taskContext.ts`)**: `decisionPins` evaluates only non-`SUPERSEDED` pins (`activePins`) so retired pins do not distort `VERIFIED`/`DRIFTED` status.
- **Task-scoped recovery file filtering (`src/harness/sessionRecovery.ts`)**: Filters `activeFile` and `modifiedFiles` through `projection.eligible(...)` when building task-scoped recovery snapshots.
- **Clean JSON stdout on `recover --format json --write` (`src/cli/program.ts`)**: Routes the `✔ Wrote portable handoff` confirmation message to `stderr` in JSON mode so `stdout` remains strictly valid JSON; clarifies `--explain` help text (`not a complete retrieval trace`).
- **Regression coverage (`tests/recoveryConsistency.test.ts`)**: Adds 846 lines of deterministic tests covering task-scoped projection, mixed-statement surviving attribution, multi-task supersession scoping, active-pin filtering, and JSON stdout purity.

### Changed (Intentional Behavior Changes Since `v1.8.0`)

- **Strict automatic supersession (`src/memory/temporalMemory.ts`)**: `remember()` auto-supersedes an active record only on normalized content equality **and** equivalent structured metadata; the legacy 48-character shared-prefix heuristic is removed. Use explicit `supersedeDecision()` / `supersedesIds` for replacement.
- **Non-polluting, bounded, debounced watcher (`src/hooks/fileWatcher.ts`)**: File events no longer persist ephemeral `architecture` records into `memory_store.json`; tracking is bounded (`MAX_TRACKED_FILES = 200`) with trailing-edge debounce (`150 ms`).
- **Tarball & maintenance hygiene**: Excludes `!dist/eval/relayProof.*` from published npm packages; upgrades dev-only `vite` to resolve `GHSA-p4f5-76q4-ffq7` (`npm audit` = `0`); aligns GitHub Actions to Node.js 24-native majors (`checkout@v7`, `setup-node@v6`, `upload-artifact@v7`, `download-artifact@v8`).

## [1.9.0-preview.3] - 2026-12-29

Modular **7-view local dashboard redesign**, recovery/handoff task-ID fidelity, CLI active-claim warning parity, and onboarding/documentation updates on top of `v1.9.0-preview.2`.

### Added

- **Modular 7-view local dashboard (`src/server/dashboardPage.ts`, `dashboardStyles.ts`, `dashboardRenderers.ts`, `dashboardClient.ts`, `dashboardServer.ts`)**: Replaces the single-page legacy UI with `Overview`, `Memories`, `Tasks`, `Continuity`, `History`, `Diagnostics`, and `Settings` views — strictly loopback-bound (`127.0.0.1`), local-only, no telemetry, accessible navigation, light/dark/system theme, and opt-in 10s auto-refresh that pauses when the tab is hidden.
- **Paginated `/api/memories` and `/api/diff` endpoints**: Supports bounded search, category/state filtering (including `superseded` while excluding forgotten records), secret redaction, and `HEAD` diff preview with loopback `Host` and `GET`-only guards.
- **Updated dashboard screenshots**: Replaced outdated `docs/dashboard.png` (Overview) and added `docs/dashboard-tasks.png` (Tasks) and `docs/dashboard-continuity.png` (Continuity) captured from realistic sample data (`acme-payments`).

### Fixed

- **Copyable command task-ID preservation (`src/server/dashboardRenderers.ts`, `src/server/dashboardClient.ts`)**: All three copyable recovery/handoff commands (`recover --format handoff --write HANDOFF.md`, `recover`, `handoff --surgical`) now preserve the explicitly selected `--task <id>` validated via `safeTaskId()`, and guard `handoff --surgical` against mismatched recovery payloads.
- **Recovery warning parity with CLI `isFreshCleanActiveClaim` (`src/server/dashboardRenderers.ts`, `src/server/dashboardClient.ts`)**: Cleanly released and re-claimed tasks display `active lease` (`prov-unknown`) and `Active lease held — not yet released.` instead of false `unclean exit` alarms, while genuine interruptions, corrupt snapshots, stale-source warnings, and expired leases (`lease expired` / `prov-fail`) remain preserved.
- **Launch & safety documentation (`README.md`, `docs/WORKFLOWS.md`, `docs/DEMO_V190.md`, `docs/PREVIEW_TESTER_GUIDE.md`)**: Corrected launch docs to use standalone `hypersabmemory dashboard` without activating watchers (removing `(or watch -d)` from `docs/WORKFLOWS.md`), and explicitly documented that the **History** view exposes a destructive `Roll back…` operation (`POST /api/rollback`) rather than describing the entire dashboard as read-only.

## [1.9.0-preview.2] - 2026-12-28

Coordination integrity and reliability hardening release addressing two independent Codex reviews of `v1.9.0-preview.1`.

### Fixed (P0 — Session Ownership Integrity)

- **Session-bound lease credentials (`src/memory/sessionCredentials.ts`, `src/memory/taskLedger.ts`)**: Separates reusable agent identity (`agentId`) from per-session ownership identity (`sessionId` + 256-bit `leaseToken`). Only the domain-separated SHA-256 hash of `leaseToken` is stored in the `task_leases` table inside `tasks-coordinator.sqlite` (same `BEGIN IMMEDIATE` transaction as `tasks.json`, zero `tasks.json` schema break, zero plaintext tokens in ledgers or logs). Private credentials are stored under OS user-private state (`0o700`/`0o600`, keyed by `(canonicalWorkspace, taskId, sessionId)` — never by `agentId` alone).
- **Eliminated same-name takeover & silent credential adoption (`src/memory/taskLedger.ts`, `src/cli/taskWorkflow.ts`, `src/cli/recoverCommand.ts`, `src/hooks/relayLifecycle.ts`, `src/mcp/taskTools.ts`)**:
  - `TaskLedger.claim(action: 'acquire')` now rejects **every** active unexpired lease with `CLAIM_CONFLICT`, including same-`agentId` attempts.
  - `checkpointTask()` and `releaseTask()` never silently adopt `current.revision` or `current.leaseGeneration` from `tasks.json`. Session-bound leases require matching `sessionId` + `leaseToken` (`SESSION_OWNERSHIP_REQUIRED` / `SESSION_OWNERSHIP_CONFLICT`); unbound legacy leases require explicit `--revision` and `--lease-gen`.
  - `resumeTask()` and `recover --claim` renew an active lease only when the caller holds the matching session credential.
  - Added `--session <id>`, `--lease-token <token>`, and `--lease-gen <n>` across CLI `task` and `recover` commands (`HYPERSABMEMORY_SESSION_ID` / `HYPERSABMEMORY_LEASE_TOKEN` env support) and optional `sessionId` / `leaseToken` in MCP `full` and `relay` task tool schemas.
  - `RelayLifecycleEngine.recordObservedCheckpoint()` enforces session credentials instead of silently adopting ledger revision/generation.
  - Coordinator/ledger mismatches (`task_leases` vs `tasks.json`) fail closed with `OWNERSHIP_CONFLICT`.

### Fixed (P1 — Supersession Precision)

- **Deterministic Unicode-aware statement semantics (`src/harness/taskProjection.ts`)**: Replaces ASCII `\w` substring matching with Unicode NFC normalization, collapsed whitespace matching, `\p{L}\p{N}_` boundaries, hyphenated identifier protection (`cache-v2`), direct inline negation exemption (`Do not use old cache`, `Never use old cache`), and post-qualified/exception exemption (`Use old cache only in fixtures`, `Use old cache except when offline`, `Use old cache unless invalidated`, `Use old cache for testing`, `Use old cache (fixtures only)`). Adds `filterStatementLines()` for mixed multi-line evidence while preserving all previous leak protections (`Decision:`, `Rationale:`, `1|`, `L2:`, `Supersedes <retired>`, `Do not revert to <retired>`, `Replaced <retired> because ...`), historical records, and source bytes.

### Fixed (P1 — Context Reliability)

- **Contradictory decision classification (`src/harness/taskContext.ts`)**: `decisionPins` no longer marks decisions `VERIFIED` when unresolved conflicts exist.
- **Corrupt graph visibility (`src/memory/structuralGraph.ts`)**: Corrupt or unreadable `graph.json` now sets `corrupt: true` / `error` and surfaces an explicit warning in `getGraphSummary()` instead of silently reporting `0 nodes mapped | Graph active`.
- **Dashboard supersession & drift filtering (`src/server/dashboardServer.ts`)**: Excludes `SUPERSEDED` sources from `staleSources` and filters `nextAction` via `projectTask()`.
- **Upgrade regression baseline (`scripts/upgrade-regression.mjs`)**: Added published `1.9.0-preview.1` alongside `1.4.0`, `1.4.1`, `1.5.0-preview.1`, and `1.8.0`.

## [1.9.0-preview.1] - 2026-12-27

Opt-in developer preview (`--tag preview`) delivering **intelligent session continuity**, **task-scoped secret-redacted recovery**, **one-command cross-agent handoffs**, **priority-based context compression**, and **snapshot-cached hybrid search** — fully local-first and offline-capable with zero paid services required.

### Fixed (v1.9.0-preview.1 Distribution & Dogfooding Hardening)

- **Git porcelain filename parsing (`src/harness/sessionRecovery.ts`)**: Switched `readGitState()` to NUL-delimited `git status --porcelain -z -uno` and `git ls-files --others --exclude-standard -z` without `.trim()`, preventing the leading character of the first modified filename from being dropped and handling spaces/renames cleanly.
- **Active-lease vs unclean-exit accuracy (`src/cli/recoverCommand.ts`)**: `recover --claim` now preserves the pre-claim termination state (never reporting a false `UNCLEAN EXIT` after a clean `task release`). Subsequent `recover --format handoff` / text reads while that cleanly acquired lease remains active display `(active lease — not yet released)` / `ACTIVE LEASE` instead of warning that the prior session crashed; claiming an actually interrupted task tags `*_after_unclean` so genuine interruption warnings remain visible until a clean release (and expired leases always warn).
- **Compression & recovery UX (`src/harness/tokenCompressor.ts`, `src/cli/recoverCommand.ts`, `src/cli/program.ts`, `src/memory/taskLedger.ts`, `src/cli/taskWorkflow.ts`, `src/cli/memoryCommands.ts`, `src/cli/setupOutput.ts`)**: Eliminated empty trailing headings under tight budgets, interpolated `${estimatedTokens}/${MAX_CAPSULE_TOKENS}` in `CAPSULE_BUDGET_EXCEEDED`, prioritized non-seeded decisions over `[seeded]` layout facts in `recover`, added `--cwd <path>` and `--json` aliases on `recover`, added `task start` guidance on `empty`/`git_only` states in `recover`/`status`, added `--tags <csv>` alias on `remember`, clarified single-host default and 17 interactive / 18 total `full`-profile MCP tools, reconciled `Rules.md` `R-2` and `watch` help text, and excluded `!dist/eval/relayProof.*` from published npm tarballs.
- **Upgrade regression baseline (`scripts/upgrade-regression.mjs`)**: Added published `1.8.0` alongside `1.4.0`, `1.4.1`, and `1.5.0-preview.1`.

### Fixed (v1.9.0 Hardening — Codex Review Defects 1–9)

- **Task-scoped, revision-aware recovery (`schemaVersion: 2`, `src/harness/sessionRecovery.ts`)**: Segregated snapshots strictly under `tasks[taskId]` and `unscoped`, preventing cross-task leakage of decisions, checks, files, blockers, or next actions (preserving original path casing). Added `withFileLock` + `writeAtomicText` concurrency safety, corrupt-snapshot backup/warning (`.corrupt.bak`), and in-memory migration of legacy `v1` snapshots.
- **Supersession & drift suppression**: Applied `projectTask()` to both authoritative task fields and task-scoped snapshot fields so superseded decisions/paths never reappear. When pinned sources drift, obsolete task and snapshot next actions are suppressed completely rather than coexisting with drift warnings.
- **Single next-action slot & clean release lifecycle (`src/cli/taskWorkflow.ts`)**: Replaced accumulating `nextActions` arrays with a single current `nextAction` slot so replaced actions retire immediately. Explicit `releaseTask()` now records `cleanExit: true` (no false `UNCLEAN EXIT`). `checkpointTask()` replaces task-scoped lists atomically from projected authoritative state (`replaceLists: true`).
- **Centralized secret redaction across CLI, Markdown, JSON, and dashboard (`sessionRecovery.ts`, `recoverCommand.ts`, `dashboardServer.ts`)**: Scrubbed task objectives, `openIssues`, candidate tasks, git subjects/branches, owners, memory facts, and `/api/tasks` + `/api/recovery` responses (covering `sk-`/`ghp_`/`glpat-`/`AIza`/`hf_`/JWTs/`*_API_KEY`/`*_SECRET`/`*_TOKEN`/`*_PASSWORD`/credential URLs).
- **Fail-closed CLI safety (`src/cli/recoverCommand.ts`, `src/cli/program.ts`)**: Unknown `--task` IDs fail closed (`TASK_NOT_FOUND`, exit `1`) without returning unrelated snapshot data; `--write <path>` refuses to overwrite existing files (`HANDOFF_FILE_EXISTS`, `flag: 'wx'`) unless `--force` is passed explicitly; constrained `--format json --budget <n>` only emits valid JSON or exits `1` with `BUDGET_TOO_SMALL` (never truncating JSON mid-string); completed tasks reject `--claim` (`TASK_COMPLETE`).
- **Fair baseline comparison (`scripts/validate-continuity.mjs`)**: Compares current hardened `v1.9.0` against the actual compiled `5c6ff2d` commit (via `git archive`) and manual `HANDOFF.md`, labelling metrics as `measured`, `simulated`, or `unavailable`.

### Added (v1.9.0 — Intelligent Session Continuity, Unpublished)

- **Automatic secret-redacted session recovery (`src/harness/sessionRecovery.ts`)**: Atomically persists bounded observable session state (`.hypersabmemory/session_recovery.json`) incrementally from `FileWatcherHook` (paths only, never file contents or durable memory facts), authenticated `RelayLifecycleEngine` transitions (`after` pass checks, `compact`), and `taskWorkflow` (`startTask`, `checkpointTask`). Distinguishes **observed**, **inferred**, and **unknown** fields explicitly — never fabricates missing objectives or next actions, redacts credentials/keys/tokens/URL passwords, and excludes `.env`/`.pem`/`.key` paths. Marks clean exit on watcher `stop()` and task release/completion so unclean terminations are detected automatically.
- **One-command cross-agent continuity (`hypersabmemory recover`, `src/cli/recoverCommand.ts`)**: Auto-selects the sole active task without requiring a task ID, lists candidates safely (exit code `2`) and blocks blind `--claim` when multiple tasks are active, switches ownership with `--agent <id> --claim`, detects SHA-256 workspace drift and invalidates stale evidence/next-actions, supports `--format text|handoff|markdown|json`, `--write <path>` (workspace-contained portable `HANDOFF.md`), strict `--budget <tokens>`, and `--explain` (retained vs excluded data policy).
- **Dashboard Session Continuity & `/api/recovery` (`src/server/dashboardServer.ts`)**: Adds loopback/GET-guarded read-only `/api/recovery` and an XSS-escaped **Session Continuity** card surfacing recovery status, unclean-exit warning, active objective, next action, blockers, stale files, unknown fields, and privacy policy. CLI `status` and `setup` next-steps now surface recovery status and `recover` commands.
- **Offline 9-scenario validation & comparison (`tests/continuityValidation.test.ts`, `scripts/validate-continuity.mjs`)**: Deterministic offline evaluation comparing legacy blind-truncation baseline vs improved v1.9.0 vs manual `HANDOFF.md` across `order-service` and a HyperSABMemory dogfood fixture (not live model evidence).

### Fixed (v1.9.0 — Intelligent Session Continuity)

- **Token overflow at budgets 0–24 & priority-based compression (`src/harness/tokenCompressor.ts`, `src/memory/contextBlock.ts`, `src/harness/contextHarness.ts`, `src/cli/handoffCommand.ts`)**: Fixed the negative-slice bug (`maxChars - 100`) and oversized truncation banner in `TokenCompressor.compressText()`, ensuring `estimateTokens(out) <= maxTokens` for all budgets including `0–24`. Added surrogate-pair-safe `sliceUtf16Safe()` and `compressStructuredSections()` to protect objectives, blockers, next actions, warnings, and delimiters over unrelated noise. Deduplicated identical normalized facts in `buildContextBlock()` and added optional active-path / verified-evidence / task-term ranking boosts.
- **CLI `recover --format json` truncation**: Removed the hardcoded `'600'` commander default so JSON output stays valid by default, and added progressive JSON compaction when an explicit `--budget` is supplied.

### Performance (v1.9.0)

- **Snapshot-cached inverted posting index in `HybridSearchEngine` (`src/memory/hybridSearch.ts`)**: Caches document postings keyed by `ActiveMemorySnapshotToken` (`epoch`, `storeSha256`, `tombstoneSha256`) so mutations/forgets/supersedes and external same-size/same-mtime rewrites invalidate immediately. Refactored `scoreMemoryLeg()` to reuse `searchRecordsWithScores()`, eliminating double tokenization in fused `search()` and deduplicating duplicate memory hits. On a 500-record corpus: BM25 warm avg `4.69 ms → 2.07 ms` (`2.27×`), fused `search()` warm avg `21.41 ms → 2.26 ms` (`9.47×`).

### Changed (Intentional Behavior Changes — v1.9.0 Sprint 1)

- **Strict automatic supersession (`src/memory/temporalMemory.ts`)**: `TemporalMemoryEngine.remember()` now auto-supersedes an active record in the same category **only** when normalized content (`lowercase`, collapsed whitespace, trimmed) matches identically **and** structured metadata (`tags`, `intent`, case-sensitive `artifacts` and `evidence` paths, `evidence` SHA-256/`sourceKind`, `errorsAndFixes`, `nextSteps`) is equivalent. Removed the legacy 48-character shared-prefix / embedded-substring heuristic that caused false auto-supersession across distinct decisions. Materially different facts now remain active alongside each other until explicitly replaced via `supersedeDecision()` / `supersedesIds` (preserving tombstones, `superseded-by` links, `invalidAt`, and invalidation history).
- **Non-polluting, bounded, debounced file watcher (`src/hooks/fileWatcher.ts`)**: `FileWatcherHook` no longer persists ephemeral `change`/`add`/`unlink` events as durable `architecture` records in `memory_store.json`. `modifiedFiles` tracking state is bounded (`MAX_TRACKED_FILES = 200`, refreshing recency on touch and removing unlinked paths), header re-synthesis is trailing-edge debounced (`DEFAULT_HEADER_DEBOUNCE_MS = 150`, with `workspaceDir` forwarded and unref'd timer cleanly cancelled on idempotent `stop()`), dead `lastRememberAt` state is removed, and `getSummary()` failures degrade gracefully without crashing the watcher. Historical file-event records in existing stores remain down-ranked by `contextBlock.ts`.
- **Adversarial `superseded-stale` fixture chaining (`src/eval/memoryBench.ts`)**: `seedAdversarialClasses()` now links `A ← B ← C` chains explicitly via `supersedesIds` instead of relying on the removed 48-character prefix heuristic.

### Maintenance

- **Dev-only `vite` security bump (Issue #6)**: Updated `package-lock.json` via `npm audit fix` (`vite` `8.3.5` → `8.4.6`, compatible with `vitest@4.1.12`) to resolve `GHSA-p4f5-76q4-ffq7`. Both `npm audit` and `npm audit --omit=dev` report `0` vulnerabilities. `better-sqlite3@12.9.0` / `prebuild-install@7.1.3` notice remains tracked upstream.
- **GitHub Actions Node.js 24 runtime alignment (Issue #7)**: Upgraded `actions/checkout` (`v7`), `actions/setup-node` in `ci.yml` (`v6`, matching `release.yml`), `actions/upload-artifact` (`v7`), and `actions/download-artifact` (`v8`) to verified Node.js 24-native major versions.

## [1.8.0] - 2026-12-27

Promotes HyperSABMemory `1.8.0` to stable qualification from the published `1.8.0-preview.1` baseline (`srcChangedFromPreview: true` due to the supersession projection backport below). Adds optional native Python AST dependency resolution inside `--surgical` / `surgical: true` edit slices, bounded 4-hop bidirectional traversal with dependency-chain prioritization, exact per-edge oracle provenance validation, sanitized per-tool telemetry, hardened sandbox preflight teardown, and deterministic active-decision supersession projection across CLI and all MCP modes. Python 3 is **optional** with graceful fallback. Existing CLI/MCP APIs, JS/TS behavior, resource limits, and the `<= 600`-token handoff ceiling are preserved.

### Added

- **Optional native Python AST extractor (`src/harness/pythonAst.ts`)**: Parses Python source files via stdlib `ast` in an isolated subprocess (`python -I -B -S`, `800 ms` timeout) over JSON stdin/stdout without importing, compiling, or executing repository code.
- **Bounded 4-hop bidirectional Python traversal & chain ranking (`src/harness/surgicalSlice.ts`)**: Deterministic forward/reverse BFS up to `MAX_PYTHON_HOPS = 4` with cycle detection, cross-package import discovery, transitive alias/`__all__` resolution, chain prioritization, and `(fromPath, toPath, symbol)` deduplication within `<= 600` tokens.
- **Exact per-edge provenance validation (`src/eval/relayProof.ts`)**: Binds sensitive symbol/path exemptions outside non-oracle `sourceRefs` strictly to anchored SHA-256-verified rendered `Caller`/`Dep` lines.
- **Sanitized per-tool telemetry & sandbox preflight hardening (`src/eval/relayCodex.ts`)**: Adds `summarizeToolTelemetry()` (zero raw command strings, paths, or aggregated outputs) and bounded retry/backoff cleanup (`maxCleanupRetries: 6`) in `probeCodexSandbox()` with separate non-fatal cleanup diagnostics.

### Benchmark Results (Scope Disclosed)

- **Three-fixture, 18-assignment balanced live Codex pilot on synthetic fixtures (Phase 1H.4: `multihop-payroll-py`, `crosspkg-ledger-py`, `largerepo-telemetry-py`; `gpt-6.3-astra`, `18/18` strict acceptance, zero retries, subscription-only):** `38.73%` ratio-of-sums total token reduction vs structured no-AST (`C`: `289,429` vs `B`: `472,389`) and `40.80%` vs prose summary-note (`A`: `488,865`); `B` vs `A`: `3.37%`. Applies strictly to these three synthetic fixtures (not independent real-world repositories).
- **Earlier mixed `shiftgrid-python` results**: Phase 1G.3 (`n = 2`) `C − B` mean `+262` tok (`0W/0T/2L`); Phase 1G.6 (`n = 4`) `C − B` mean `−2,143` tok (`2W/0T/2L`); combined descriptive (`n = 6`, `7,533 s` complete-block end-to-start gap) `C − B` mean `−1,341.33` tok (`2W/0T/4L`).

### Fixed

- **Active-decision supersession projection across CLI and all MCP modes (`src/harness/taskProjection.ts`, `taskContext.ts`, `adaptiveTaskContext.ts`, `surgicalSlice.ts`, `mcp/taskTools.ts`, `memory/groundedSearch.ts`, `cli/taskWorkflow.ts`)**: Backports deterministic `projectTask()` active projection and word-boundary exact-statement matching (`hasExactStatement`, no semantic inference) across `full`, `compact`, `brief` (including `explicitScope`), `adaptive`, `--surgical` (including `Prior notes(data)` ordering, `excerptLines`, `readmeInfo.lines`, and `Diff(data)`), `task_grounded_query`, `recorded_rationale` / `recorded_constraint` claims, linked memory `statement` / `rationale` / `guidance`, numbered source excerpts (`1| Decision: ...`, `L2: ...`), and CLI `task show` / `task show --json`. Preserves legitimate active evidence (omitting only leaking `rationale` / `guidance` / `excerpt` fields), clearly labelled `SUPERSEDED` history in `_meta` / `restoreTaskContext()` / CLI relay output, and untouched raw ledger and memory stores.

### Known Issues & Limitations

- **Supersession matching boundaries**: Matching is deterministic exact-text with word boundaries (paraphrases, rewordings, and case-altered variants are intentionally not inferred). Free-form user-authored task fields (`summary`, `nextAction`, `openIssues`, `blockers`, `completedWork`, `checks`) are not rewritten if they repeat a superseded statement verbatim. The historical eval harness (`src/eval/relayProof.ts`) is left unchanged to keep frozen benchmark code/hashes intact. See `docs/KNOWN_LIMITATIONS.md` item 14 and `docs/RELEASE_NOTES_v1.8.0.md`.
- **Non-fatal Windows sandbox temp-dir cleanup (`EBUSY`)**: In Phase 1H.4, 3 of 18 `sandbox-preflight-cleanup` probes logged non-fatal `EBUSY` after 7 attempts (`pathRetained: true`, isolated from task verdicts).
- **Dev-only advisory**: `npm audit --omit=dev` reports `0` production vulnerabilities. Dev-only `vite` (`8.3.0-8.3.6`, `GHSA-p4f5-76q4-ffq7`) is not shipped in the runtime tarball.

## [1.8.0-preview.1] - 2026-12-26

> **Developer Preview (`--tag preview`)**: Pre-release qualification candidate for `1.8.0`; stable `latest` remains `1.7.0`.

Adds opt-in native Python AST dependency resolution inside `--surgical` / `surgical: true` edit slices, bounded 4-hop bidirectional traversal with dependency-chain prioritization, exact per-edge oracle provenance validation, sanitized per-tool telemetry, and hardened sandbox preflight teardown. Python 3 is **optional** with graceful fallback. Existing CLI/MCP APIs, JS/TS behavior, resource limits, and the 600-token handoff ceiling are preserved.

### Added

- **Optional native Python AST extractor (`src/harness/pythonAst.ts`)**: Parses Python source files using Python's stdlib `ast` module inside an isolated subprocess (`python -I -B -S`) over JSON stdin/stdout. Never imports, compiles, or executes analyzed repository code. Extracts `def`, `async def`, `class`, absolute/relative/aliased imports, explicit `__all__` and `__init__.py` re-exports, scoped calls (with shadowing/reassignment tracking), and assertions. Syntax errors are reported separately (`syntaxErrorCount` / `syntaxErrorFiles`) with sanitized warnings.
- **Bounded 4-hop bidirectional Python traversal & chain ranking (`src/harness/surgicalSlice.ts`)**: Adds deterministic forward and reverse BFS up to `MAX_PYTHON_HOPS = 4` with explicit cycle detection, cross-package import discovery (existence-checked before batched git-ignore checks for both git and non-git workspaces), and transitive alias/`__all__` resolution. Ranks non-leaf dependency-chain call edges ahead of direct imports, facade re-exports, and redundant package `__init__.py` re-exports, and deduplicates rendered `Caller`/`Dep` lines by `(fromPath, toPath, symbol)` within the `<= 600`-token ceiling.
- **Exact per-edge provenance validation (`src/eval/relayProof.ts`)**: `screenDeliveredPayloadAgainstOracle` accepts optional `verifiedEdges` (`OracleProvenanceEdge[]`) and binds sensitive symbol/path exemptions outside non-oracle `sourceRefs` strictly to the specific anchored rendered `Caller`/`Dep` line, independently re-verified against live non-oracle disk files by SHA-256, containment, non-symlink/single-link checks, line bounds, call/import syntax, enclosing symbol definition, and symbol occurrence. Fabricated relationships, wrong line numbers, wrong enclosing symbols, arbitrary prose leaks, trailing text, forged provenance, oracle file references, assertions, hidden hints, and numeric values remain rejected.
- **Sanitized per-tool telemetry (`src/eval/relayCodex.ts`)**: Adds `summarizeToolTelemetry()` capturing `toolCount`, `totalResultBytes`, `resultBytesObservableCount`, `totalFileReads`, `uniqueFilesRead`, and `repeatedFileReads` without retaining raw command strings, paths, or aggregated outputs.
- **Self-contained Python AST & hardening test suites**: Adds `tests/pythonAstSlice.test.ts` (with `tests/fixtures/pythonAstPilotFixtures.json`), `tests/toolTelemetry.test.ts`, `tests/sandboxPreflight.test.ts`, `tests/executionReadiness.test.ts`, `tests/relayLaunch.test.ts`, and `tests/fixtures/sandboxAppServer.mjs`. Zero runtime or test dependencies on scratch directories or new paid services.

### Fixed

- **Python AST cache isolation**: Passing `pythonExecutable: null` now returns `python-disabled` immediately before cold, warm, partial, or empty LRU cache lookups, preventing cross-arm cache bleed without manual cache clearing.
- **Hardened sandbox preflight teardown (`probeCodexSandbox`)**: Adds bounded exponential retry/backoff temp-dir cleanup (`maxCleanupRetries: 6`), separate non-fatal cleanup diagnostics (`onCleanupFailure` / `error.cleanupFailure`), preserved primary errors, and explicit malformed-RPC errors while leaving all sandbox/drift checks intact.

### Resource Limits & Fallback Behavior

- `SURGICAL_SLICE_LIMITS` remain unchanged: `maxCandidatePaths: 64`, `maxParsedFiles: 20`, `maxFileBytes: 256 KiB`, `maxTotalBytes: 1 MiB`, `maxImportDepth: 2` (JS/TS), `deadlineMs: 150`.
- Python traversal adds `MAX_PYTHON_HOPS = 4` and an `800 ms` isolated subprocess timeout (gracefully falls back to source-pinned framing with a warning when Python 3 is missing, disabled, or times out).
- Handoff budget remains capped at `<= 600` estimated and conservative tokens.

### Benchmark Results (Scope Disclosed)

- **Three-fixture, 18-assignment balanced live Codex pilot on synthetic fixtures (Phase 1H.4: `multihop-payroll-py` `ABC`/`CBA`, `crosspkg-ledger-py` `BCA`/`ACB`, `largerepo-telemetry-py` `CAB`/`BAC`; `gpt-6.3-astra`, `18/18` strict acceptance across A/B/C, zero retries, subscription-only):**
  - Ratio-of-sums total token reduction strictly within this 3-fixture, 18-assignment pilot: **`38.73%`** vs structured no-AST (`C`: `289,429` vs `B`: `472,389`) and **`40.80%`** vs prose summary-note (`A`: `488,865`); `B` vs `A`: `3.37%`.
  - Per-fixture ratio-of-sums (`C` vs `B` / `C` vs `A`): `multihop-payroll-py` `29.45%` / `44.55%`, `crosspkg-ledger-py` `46.38%` / `35.83%`, `largerepo-telemetry-py` `38.20%` / `41.28%`.
  - Mean deltas across 6 blocks: `C − B` `−30,493.33` tok / `−1.67` tool calls / `−1.0` file reads / `−5.98 s`; `C − A` `−33,239.33` tok / `−1.67` tool calls / `−2.0` file reads / `−8.83 s`. Repeated reads were `0` across all 18 runs.
  - All 3 fixtures achieved `100%` discovered and rendered edge recall offline within the `<= 600`-token ceiling (non-Python JS/TS output unchanged).
  - These numbers apply **only** to these live Codex trials on three synthetic fixtures (18 assignments) and should not be generalized without larger independent repositories.
- **Earlier mixed `shiftgrid-python` results (disclosed for completeness):**
  - **Wave 1 Part B single-trial (v1.7.0, pre-Python AST):** fell back gracefully with `0` AST edges and showed no AST lift (`94,834` tok / `5` resps vs `57,339–58,537` tok / `4` resps).
  - **Phase 1G.3 Cohort 1 live run (`ABC`, `ACB`, `n = 2`; registered in 1G.2):** `C − B` mean **`+262`** total tokens (**0W / 0T / 2L**), uncached `+88.5`, `wallMs` `−501 ms`; `C − A` mean `+3,211.5` (**0W / 0T / 2L**).
  - **Phase 1G.6 Cohort 2 recovery live run (`BAC`, `BCA`, `CAB`, `CBA`, `n = 4`; registered in 1G.5):** `C − B` mean **`−2,143`** total tokens (**2W / 0T / 2L**), uncached `−2,639.5`, `wallMs` `−327 ms`; `C − A` mean `−5,793.75` (**2W / 0T / 2L**).
  - **Combined descriptive (`n = 6`, `7,533 s` complete-block end-to-start gap; archived incomplete `BAC` slots `sg-3-1`/`sg-3-2` excluded):** `C − B` mean **`−1,341.33`** total tokens (**2W / 0T / 4L**), uncached `−1,730.17`, `wallMs` `−385 ms`; `C − A` mean `−2,792` (**2W / 0T / 4L**).

## [1.7.0] - 2026-12-22

Promotes HyperSABMemory `1.7.0` to stable `latest` with fast zero-dependency MCP stdio startup, the `--mcp-profile relay` profile, opt-in verified AST edit slices, live Mission Control trace timelines, and hardened proof/preflight tooling. Legacy default `handoff` and default MCP `task_context` remain unchanged.

### Added

- **Fast zero-dependency MCP stdio transport (`fastStdio.ts`) & `--mcp-profile relay`**: Serves `initialize`, `ping`, `tools/list`, and `resources/list` from static zero-dependency schemas before lazy-loading heavy modules. Cold handshake improved from `1,236.6 ms` to `67.56 ms` (warm `p50: 0.187 ms`). `--mcp-profile relay` exposes 4 surgical tools (`678` est. schema tokens, **-79.4%** vs `3,286` on `full` with 18 tools), verified against the official `@modelcontextprotocol/sdk` `Client` + `StdioClientTransport` for both `relay` and `full`. Includes FIFO stdout backpressure/`drain` queueing with EOF flush, strict JSON-RPC 2.0 validation (`-32600` / `-32602` / `-32601` / `-32700`), and `initialize.protocolVersion` allowlist negotiation (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`).
- **Live Mission Control Trace UI**: On-demand `/api/tasks/traces` timeline in `hypersabmemory dashboard` with full XSS escaping, explicit missing-trace empty states (`No trace recorded for this task.`), manual Refresh, and opt-in 10s auto-refresh that pauses on `visibilitychange`.
- **Hardened proof & multi-repo benchmark harness (`relayProof.ts`)**: Resumable manifest-driven evaluation with content-bound manifest hashing (including oracle, injected, and handoff contents), conservative token capping (`max(ceil(chars/3.2), ceil(words*1.35)) <= 600`), fail-closed oracle-term/assertion leak screening across hints and `acceptanceCriteria`, strict fail-before (rejecting spawn errors, timeouts, signals, and setup/dependency failures), external immutable oracle snapshot+restore, distinct `capsule-1.6.1` vs `framing-only` arms, `repoId`-scoped resume/pairing keys, and first-attempt freeze with unconditional pass rates.

### Changed

- **Opt-in verified AST edit slice (`handoff --task <id> --surgical`, MCP `hypersabmemory_task_context({ surgical: true })`)**: Defaults to `full` (verified AST slice, SHA-256 pinned edges, `execution: "unverified"`). Includes body-aware target excerpts past leading import/require boilerplate, preserved `decisions` (`Prior notes(data)`), degenerate README label suppression, portable host-path normalization in `Reported check`, and a conservative `<= 600` token ceiling.
  - **Development benchmark (`dev-blocks-r3`, 2 blocks x 2 scenarios x 4 arms, 16/16 oracle pass on `gpt-6.3-astra`)**: **+33.3% fewer tools** and **+24.7% fewer tokens** vs v1.6.1 capsules (**+40.0% fewer tools** and **+30.0% fewer tokens** vs cold).
  - **Wave 1 Part A (ParcelDesk 4-arm, 16/16 oracle pass on `gpt-6.3-astra`, seed `1700` whole-block bootstrap)**: `full` vs `summary-note` **+12.73% `[+2.04%, +22.70%]`**; vs `cold` `+7.87% [-2.00%, +17.34%]`; vs `capsule-1.6.1` `+6.08% [-19.06%, +24.83%]`.
  - **Wave 1 Part B (multi-repo generalization, 6/6 oracle pass, `oracleModified: false` in v2)**: On TS/ESM `invoicekit-ts-esm` (11 AST edges, tightened non-spoiling manifest at `6f43f67`), `full` (`58,880` tok) beat `summary-note` (`73,617` tok, `-20.0%`) and matched `cold` tool count (`3`). Non-JS Python `shiftgrid-python` fell back gracefully with **0 AST edges** and showed **no AST lift** on the single trial (`94,834` tok / `5` resps vs `57,339–58,537` tok / `4` resps).
- **Experimental / opt-in surfaces** (remain explicitly labeled experimental): `--native-hooks` (advisory/no-op without an authenticated `channelToken`; `recordObservedCheckpoint` is library-only) and `HSM_EXPERIMENTAL_WRITE_FENCING=1` (SQLite WAL edit claims, off by default).

## [1.7.0-preview.1] - 2026-12-21

> **Developer Preview (`--tag preview`)**: Promotes verified AST edit slicing (`full`) to the default inside opt-in `--surgical` / `surgical: true`, hardens reversible setup/remove, and adds opt-in experimental preview surfaces. Legacy default `handoff` and default MCP `task_context` remain unchanged.

### Changed

- **Opt-in verified AST edit slice (`handoff --task <id> --surgical`, MCP `hypersabmemory_task_context({ surgical: true })`)**: Default mode inside opt-in surgical slices is now `full` (verified AST slice with SHA-256 pinned edges, `execution: "unverified"`). Explicit `--slice-mode framing-only` / `sliceMode: "framing-only"` remains available for ablation and comparison. Strict `<= 600` estimated token caps, dynamic MCP wrapper parity, current-target excerpt retention on Drift, and safety/ignore guards are preserved. `experimentalAst` / `--experimental-ast` is retained as a deprecated compatibility flag.
  - **Development benchmark (`dev-blocks-r3`)**: 2 counterbalanced development blocks (16 trials on `gpt-6.3-astra`): **+33.3% fewer tools**, **+27.3% fewer responses**, **+24.7% fewer tokens**, and **+17.3% faster** vs v1.6.1 capsules (**+40.0% fewer tools / +30.0% fewer tokens** vs cold, **16/16 oracle pass**). Held-out multi-repo validation is scheduled before stable `v1.7.0`.
- **Reversible `setup` / `remove`**: Transactional setup and uninstall preserve user-edited configs and `.hypersabmemory/` task/memory data by default. Destructive store deletion now requires explicit `hypersabmemory remove --purge-data`. Legacy cold Codex Node->npx hooks are removed.
- **CLI `--help` surfacing**: Added top-level and subcommand help entries for `--zero-tax`, `--native-hooks`, `--surgical`, `--slice-mode`, and `--purge-data`.

### Added

- **`setup --zero-tax`**: Skips static rule files (`AGENTS.md`) and transparently reports overhead. Zero-tax boundary: warm MCP dispatch is `<= 20 ms` / `0` idle text, while cold MCP startup (~1.2-1.3s) and `3,286` est. tool-schema tokens require a persistent connection plus host-deferred schema discovery.
- **Experimental / opt-in preview surfaces** (explicitly preview-only):
  - `--native-hooks`: Opt-in warm Codex `mcp_tool` lifecycle hook contract (no plaintext `channelToken` in `.codex/hooks.json`; `hypersabmemory_lifecycle_event` is strictly advisory/no-op without an authenticated `channelToken`; `recordObservedCheckpoint` is library-only).
  - Experimental SQLite WAL edit claims (`HSM_EXPERIMENTAL_WRITE_FENCING=1`, disabled by default).
  - Persisted `/api/tasks/traces` dashboard endpoint for bounded read-only task-trace inspection.

## [1.6.1] - 2026-12-21

Patch release fixing three issues found in the `1.6.0` post-release audit.

### Fixed

- Preserved leading status whitespace when parsing `git status --porcelain` in `hypersabmemory handoff` so the first modified file (e.g. ` M calc.ts`) is no longer clipped to `alc.ts`.
- Updated `verifyFix` in `src/eval/relayFixture.ts` to use `realpathSync(dir)` (fixing macOS `/var` → `/private/var` permission checks) and `--permission` when supported with `--experimental-permission` fallback (fixing Node 24 CI across all OSes).
- Switched `README.md` image links (`docs/agent-teleportation.gif`, `docs/agent-relay.png`) to raw GitHub URLs so both visuals render on npmjs.com as well as GitHub.

## [1.6.0] - 2026-12-21

Promotes the verified `1.6.0-preview.3` relay engine (`3136363`, byte-identical `src/`) to stable `latest`.

### Added

- **Time-Travel Drift Engine** checking SHA-256 source pins (`VERIFIED`, `DRIFTED`, `SUPERSEDED`) with bounded Git diffs on eligible drifted files.
- **Active Dead-End Quarantine** flagging rejected approaches with failure signatures and automatically lifting warnings when the target file hash changes.
- **2 ms Zero-Tax Gate** returning zero injected tokens on unrelated requests (measured MCP medians 2.18 ms and 1.86 ms).
- **Session ROI Receipt + Relay Dashboard** (`hypersabmemory dashboard`) displaying handoffs, pin status, quarantine counts, recovery time, and estimated cold-read savings.
- **Live Research Radar demonstration** (`docs/agent-teleportation.gif`, `docs/agent-relay.png`) and matched Codex benchmark (`hypersabmemory bench --pairs 2 --json`): 12/12 arms passed, recovery averaged 17.2% faster on Dead-End and 24.2% faster on Drift.
- **Explicit task-brief scope, creation-time evidence provenance, explicit decision supersession, and scoped experience reuse** carried forward from `1.6.0-preview.1` and `1.6.0-preview.2`.

### Fixed

- Non-destructive setup/remove tracking (`managed_files.json`), workspace tool auto-detection (`--targets` / `--all`), cross-platform `.codex/hooks.json` snippets, and clean ASCII templates.
- Exact-duplicate auto-supersession preserved for unhashed baseline records while keeping materially distinct evidence digests intact.

## [1.6.0-preview.3] - 2026-12-21

Resume work across coding agents with a compact handoff that identifies the edit target, failed approaches, and changes since the previous checkpoint.

- **Time-Travel Drift Engine** checks SHA-256 pins and labels them VERIFIED, DRIFTED, or SUPERSEDED. Eligible changed files include a bounded Git diff.
- **Active Dead-End Quarantine** flags rejected approaches with their failure signatures. A changed target hash lifts the warning.
- **2 ms Zero-Tax Gate** returned zero injected tokens on unrelated requests. The two measured MCP medians were 2.18 and 1.86 ms, below the 25 ms gate.
- **Session ROI Receipt + Relay Dashboard** shows handoffs, pin status, quarantine counts, recovery time and estimated cold-read savings. Open it with `hypersabmemory dashboard`.

### Matched Codex benchmark

Two counterbalanced pairs per scenario on the 29-file ParcelDesk fixture at [602e630](https://github.com/framesxsab/HyperSABMemory/commit/602e63016aaf552b5c43f0bebb5798389ce336cd). All 12 arms passed. Each cell gives mean calls / wall seconds / total input and output tokens, with tokens rounded to whole numbers.

| Scenario | Arm | Agent B recovery | Full A+B |
|---|---|---|---|
| Dead-End | Baseline | 5.5 / 46.93 / 141,825 | 7.5 / 70.93 / 217,074 |
| Dead-End | HSM | 4.5 / 38.87 / 135,267 | 6.5 / 63.09 / 210,516 |
| Drift | Baseline | 5 / 51.05 / 151,699 | 8 / 79.74 / 250,403 |
| Drift | HSM | 4.5 / 38.70 / 135,781 | 7.5 / 67.55 / 234,486 |

Recovery averaged 17.2% faster on Dead-End and 24.2% faster on Drift. These are small synthetic comparisons using real Codex sessions. Results may vary. Run `hypersabmemory bench --pairs 2 --json` with a signed-in Codex CLI to reproduce the comparison using your quota.

## [1.6.0-preview.2] - 2026-12-10

### Fixed

- Pinned prerelease npm specs (`hypersabmemory@1.6.0-preview.2`) in generated `online_npx` MCP configs, CLI fallback commands (`AGENTS.md`, `SKILL.md`), and `.codex/hooks.json`, while keeping stable releases untagged.
- Recorded all setup-created and setup-modified files (including `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `AGENTS.md`, and `.codex/hooks.json`) in `.hypersabmemory/managed_files.json` so `hypersabmemory remove` restores a clean git status.
- Replaced blind multi-IDE adapter dumping in `setup` / `inject` with workspace tool marker auto-detection plus minimal default (`.mcp.json` + `AGENTS.md`) and explicit `--targets <csv>` / `--all` opt-in flags.
- Replaced bash/python3 `.codex/hooks.json` snippets with a cross-platform `node -e` one-liner safe on Windows and POSIX.
- Removed the dummy `"Initialized HyperSABMemory ..."` setup record from injected context blocks and normalized generated templates and seeded facts to plain ASCII (`--`, `...`).

## [1.6.0-preview.1] - 2026-12-06

> **Experimental Release Candidate (`--tag preview`)**: Distinct from published npm `hypersabmemory@1.5.0`. Keeps `.hypersabmemory/memory_store.json` (JSON backend) as the default persistence engine. Experimental SQLite Schema V2 (`research/sqlite-v2-integration-v1`) is tracked separately and remains non-blocking for this JSON-backed preview candidate.

### Added

- Explicit task-brief retrieval scope (`includePaths` / `excludePaths` on `hypersabmemory_task_context({ brief: true })` and CLI `task show/resume --brief --include --exclude`) separating explicit, inferred, and unspecified coverage guarantees.
- Creation-time memory evidence provenance (`MemoryEvidenceRef` with immutable origin `path`, `sha256`, `capturedAt`, `sourceKind`) distinguishing `current`, `modified`, `missing`, `unavailable`, and `unknown` across cross-task drift without backfilling origin digests.
- Explicit decision supersession (`supersedesIds`, `invalidationReason`, `supersededBy`, `TemporalMemoryEngine.supersedeDecision`, `getInvalidationHistory`, CLI `supersede`, `remember --supersede --reason --pin-evidence`, and `memory-history`) with lock-validated exclusive target selection and terminal successor rejection.
- Scoped engineering experience reuse (`rememberItems` with `decision | bug | architecture`, `rationale`, `errorsAndFixes`, explicit `evidencePaths`, creation-time hash pinning, corrupt-store pre-checkpoint refusal, partial-promotion state disclosure, and unlinked fallback when no file citation confirms support).
- Practical installation guide at `docs/EXPERIMENTAL_INSTALL.md`.

### Fixed

- Preserved exact-duplicate auto-supersession for unhashed baseline records while keeping materially distinct creation-time evidence digests and guidance intact across active queries.

## [1.5.0] - 2026-11-29

### Added

- Non-destructive default `setup` and `inject` behavior (`preserveTrackedFiles: true` default plus `--mcp-only` and `--inject-tracked` opt-ins) that keeps Git-tracked repository instruction files unchanged, backed by comment-preserving JSONC MCP configuration merges (`.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`) and `managed_files.json` safe empty-file tracking across `setup` and `hypersabmemory remove`.
- Source-verifiable compact task continuation (`hypersabmemory_task_context({ compact: true })` and CLI `handoff`), active-only memory projection with atomic transaction persistence, single-owner lease fencing, SHA-256 source freshness checks, and canonical workspace symlink/Windows NTFS junction containment guards.
- Dual-channel OIDC Trusted Publishing workflow (`.github/workflows/release.yml` separating `npm-preview` and `npm-stable` environments) with isolated empty temp `--userconfig`/`--globalconfig` files, fail-closed `HyperSABMemory Stable Release` acceptance ledger verification (`scripts/release-preflight.mjs`, `scripts/release-candidate.mjs`), and upgrade coverage across `1.4.0`, `1.4.1`, `1.5.0-preview.1`, and `1.5.0-preview.3`.

### Fixed

- Hardened atomic MCP configuration replacement with rollback on late write failure, preserved user edits to `.cursor/rules/hypersabmemory.mdc` across `setup`/`remove`, reported cleanup errors transparently on uninstall, and settled concurrent child `git` subprocesses in `AutoCommitEngine` via `Promise.allSettled` to eliminate Windows cleanup races.

## [1.5.0-preview.3] - 2026-11-28

> **Developer Preview (`--tag preview`)**: Infrastructure-only release recovery over the unpublished `v1.5.0-preview.2` Git tag (`bc4893e`). Runtime `src/` code, dependencies, build configuration, and acceptance thresholds are byte-identical to `v1.5.0-preview.2` (`5e6093d`); `latest` remains `1.4.1` and stable `X.Y.Z` remains fail-closed `NO-GO`.

### Fixed

- Fixed npm OIDC Trusted Publishing workflow failure (`double-loading config "/dev/null" as "global", previously loaded as "user"`) by adding a shared isolated publish helper (`scripts/release-candidate.mjs` `runIsolatedNpmPublish`) that passes two distinct, empty temporary configuration files to `--userconfig` and `--globalconfig`.

### Added

- Executed the exact isolated `npm publish --dry-run` configuration path inside `release.yml` (`publish-dry-run`) and added cross-platform regression coverage in `tests/releaseCandidate.test.ts` and `tests/releasePreflight.test.ts`.

## [1.5.0-preview.2] - 2026-11-28

> **Developer Preview (Git tag `v1.5.0-preview.2` at `bc4893e` — unpublished on npm, superseded by `1.5.0-preview.3`)**: Scoped delta preview over the Gate 5.5 `v1.5.0-preview.1` baseline (`fc0d3c6`) hardening MCP setup atomicity/rollback, upgrade verification, reliability stress harnesses, and OIDC Trusted Publishing workflow scaffolding. The npm publish job exited prior to authentication due to passing `/dev/null` to both `--userconfig` and `--globalconfig`.

### Added

- GitHub Actions OIDC Trusted Publishing workflow (`publish` job bound to `npm-preview` environment with `id-token: write`, zero long-lived `NODE_AUTH_TOKEN`/`NPM_TOKEN`, and `smoke-published` registry byte-comparison verification) plus `scripts/release-candidate.mjs` (`pack`, `prepare`, `verify`, `published`).
- Historical upgrade regression suite (`npm run test:upgrade`) verifying upgrades from `1.4.0`, `1.4.1`, and `1.5.0-preview.1` across linked Git worktrees, `.bak`/`.tmp` recovery, interrupted task lease reclamation, tracked `AGENTS.md`/`Memory.md` preservation, and failed MCP setup rollback.
- Configurable multi-iteration reliability stress runner (`npm run test:reliability` + `tests/reliabilityIndex.test.ts`).
- Fail-closed Path B scoped delta governance in `scripts/release-preflight.mjs` and `scripts/release-candidate.mjs` binding unchanged protected runtime subtrees (`src/memory/*`, `src/mcp/*`, `src/harness/task*`, `src/hooks/*`, `src/server/*`, `src/eval/*`) to the Gate 5.5 baseline alongside verified CLI/MCP setup changes.

### Fixed

- `McpAccessEngine.connect()` now pre-validates `.cursor/mcp.json`, `.mcp.json`, and `.vscode/mcp.json` (JSON object roots/buckets, regular files/dirs) and stages atomic replacements with rollback on late write failure rather than silently overwriting malformed configs.
- `OneShotSetupEngine.setup()` validates and applies MCP configuration fail-fast before seeding or adapter injection, and `hypersabmemory setup` now sets exit code `1` on failure with a clean BOM-free CLI shebang.

## [1.5.0-preview.1] - 2026-11-26

> **Developer Preview (`--tag preview`)**: Verified under Option B Profile 1 across three unseen MIT repositories (`mswjs/headers-polyfill`, `nodeca/js-yaml`, `fastify/fast-json-stringify`) with `3/3` live Codex Session A -> Session B continuation tasks passing. See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) for explicit scope boundaries.

### Added

- Non-destructive default `setup` and `inject` behavior (`preserveTrackedFiles: true` default with `--inject-tracked` / `injectTracked` opt-in), leaving Git-tracked repository instruction files clean across repeated runs while configuring local MCP servers and `.hypersabmemory/` state.
- Compact task-continuation projection (`hypersabmemory_task_context({ compact: true })`) with active-only memory filtering, single-owner lease fencing, SHA-256 freshness validation, and same-size / mid-verification mutation invalidation (`STALE_EVIDENCE`).
- Profile-scoped Option B Profile 1 release preflight verification (`scripts/release-preflight.mjs` + `docs/acceptance/v1.5.0-preview.1-acceptance.json` bound to live `src/` tree SHA-256) and `--tag preview` publishing path in `.github/workflows/release.yml`, keeping stable `X.Y.Z` releases fail-closed `NO-GO`.
- Package/lockfile metadata checks, a packed-install CLI smoke check, repository-grounded retrieval/context baseline, and non-destructive setup test suite.

### Fixed

- Memory writes now surface persistence errors, and remember-plus-supersede persists as one locked transaction with active-only `Memory.md` and resource projection.
- Checkpoint requests serialize across engines/processes; overlapping requests on one engine share an in-flight commit.
- Background file watching reports persistence failures and retries subsequent events.
- Builds clear generated output before compilation so removed source modules cannot remain in the package.
- Updated existing MCP SDK v1 and Vitest dependencies plus compatible transitive patches; the clean install reports zero npm advisories.
- Doctor launches MCP checks in the requested workspace and waits for the child process to close.

## [1.4.1] - 2026-08-23

### Changed

- Bumped the package version to 1.4.1; this release contained no runtime behavior changes.

## [1.4.0] - 2026-08-23

### Fixed

- Checkpoints no longer overwrite the repo-local git identity; committer identity is passed per-invocation via `-c` flags, so your own commits are never reattributed to the bot
- The memory store is now truly contained: `.hypersabmemory/` is added to `.git/info/exclude` on setup, legacy tracked stores are untracked, and staging can never sweep the decision log into your commits
- Auto-commit logs no longer corrupt the MCP stdio JSON-RPC stream when the checkpoint tool runs inside an IDE
- Generated MCP configs wrap `npx` in `cmd /c` on Windows, fixing ENOENT first-run failures in Cursor/VS Code
- Checkpoints now refuse to fire during a conflicted merge or rebase (`operation-in-progress`) and refuse monorepo subdirectory sweeps (`subdir-of-repo`)
- Dashboard POST endpoints are hardened against CSRF and DNS rebinding (Host allowlist, JSON content-type, custom header)
- Concurrent engines (MCP + dashboard + CLI) no longer suffer last-writer-wins memory loss: all store mutations serialize through a file-lock CAS with atomic tmp+rename writes, dead-holder eviction, and a golden format safety net
- Swarm mesh locks close the check-then-act race: claim/release/broadcast reload under lock, `sync()` is read-only, sessions are garbage-collected, and lock keys are case-folded on Windows
- `remember()` performs one batched store save instead of one per superseded duplicate; watcher ignores `.venv/target/build/out/coverage/vendor` and debounces rapid writes
- README benchmark wording now matches CI reality (the recall gate runs inside the blocking matrix job)

### Added

- Cold-start bootstrap seeding: `setup` derives 5-10 facts from your README/package.json/git history with visible `[seeded]` provenance, never-supersede semantics, and a GENESIS ritual that prints the baseline checkpoint hash
- `handoff` command: paste-ready forward session brief (<=600 tokens) plus deterministic `--story` retrospective mode
- `doctor` now verifies the configured MCP launch command end-to-end via a real stdio handshake and reports measured counters (active/forgotten facts, checkpoints)
- Adversarial eval classes in MemoryBench: negation, superseded-stale, and artifact-linked query fixtures gated at >=0.80 recall with zero leaks across all retrieval paths
- MCP resources: context block and memory log exposed via resources/list + resources/read for resource-aware clients
- `remove` command for clean uninstall of injected sections, MCP entries, and the local store
- Swarm visibility cards on the dashboard: live file-lock TTLs and recent broadcasts via `/api/swarm`
- Ghost Paths: the header warns `[GHOST]` when current edits collide with files from rolled-back checkpoints (opt-out via `HYPERSABMEMORY_GHOST_PATHS=off`)
- Setup success output now prints per-host enable steps; funding file and tag-triggered release workflow added

## [1.3.0] - 2026-08-22

### Changed

- Rebranded to HyperSABMemory: npm package `hypersabmemory`, repository `framesxsab/HyperSABMemory`
- The `publish` command now performs real pre-flight checks instead of a dry pass
- Removed internal codenames from CLI output and generated templates

### Added

- Structured memory record fields: optional `intent`, `artifacts`, `errorsAndFixes`, and `nextSteps` dimensions on remember records, accepted by the MCP tool schema and new CLI flags (`--intent`, `--artifact` (repeatable), `--fixes`, `--next`), rendered in the context block and Memory.md, and indexed by hybrid search
- Community files: security policy, code of conduct, changelog, contributing guide, issue templates, and pull request template

## [1.2.0]

- One-shot `setup` command for new projects and the local MemoryBench recall eval (`npm run eval`)

## [1.1.0]

- Editor adapters (Cursor, Claude Code, Windsurf, Copilot) and the live local dashboard on port 4321

## [1.0.0]

- Initial public release: context harness, persistent memory store, MCP server, and git auto-checkpointing
