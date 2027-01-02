# HyperSABMemory Architecture

**Connection lifecycle (`v1.11.0`).** Existing FTS5 databases open read-only for inspection. Validate the v1 metadata, indexes and required query columns without schema repair. A write promotes a cached reader by closing it, retaining the file identity fence and reopening an existing file for writing. Recheck ownership, generation, retirement and file identity before WAL setup and again inside the mutation transaction. Writers retain FULL synchronization and can serve later reads. Only fresh bootstrap or explicit migration creates schema. A permission failure drops the cached writer so a later operation can reopen after operator recovery.

## Retrieval & Storage Efficiency (`v1.11.0` on `1.10.0` baseline)

- **Shared retrieval primitives (`src/memory/retrievalPrimitives.ts`)**: Single source of truth for `COMMON_QUERY_TERMS`, `normalizeToken`, `tokenizeSearchText`, `tokenizeSearchQuery`, `buildFtsNormalizedText`, `collectRecordPaths`, `recordSearchText`, `queryIdentifiers`, `normalizePathKey`, and opt-in-only `expandQueryConservative` (default `false`; held-out natural-query MRR regressed).
- **Opt-in experimental SQLite FTS5 backend (`src/memory/storageBackend.ts`, `src/memory/ftsStore.ts`, `src/memory/storageMigration.ts`)**: Activated only with `HYPERSABMEMORY_STORAGE=fts5`; JSON (`memory_store.json`) remains the default. Uses existing `better-sqlite3@12.9.0` loaded lazily inside `openDb()` via `createRequire(import.meta.url)` so default JSON commands never load native SQLite. On cold FTS5 bootstrap only, `preloadBetterSqlite3()` warms the JS wrapper and native `.node` binding via an isolated `:memory:` handle strictly *outside* `memory_store.json.lock` (never touching any on-disk database outside the lock), cutting 4-process concurrent bootstrap lock-hold p50 from `56.90 ms` to `19.34 ms` (`-66.0%`) and compiled `firstWriteMs` p50 from `252.79 ms` to `127.20 ms` (`-49.7%`) without increasing the `2,000 ms` lock budget.
  - Schema: `meta` (`schema_version`, `active_doc_count`, `total_token_len`, `mutation_seq`), `memories`, immutable `tombstones`, exact corpus-level `term_stats` (document frequency per term), and `memories_fts` (`unicode61` over `buildFtsNormalizedText()` tokens).
  - Durability & concurrency: `WAL` + `synchronous=FULL` + `foreign_keys=ON` + `busy_timeout=5000` + `BEGIN IMMEDIATE` write transactions + `PRAGMA integrity_check`.
  - Canonical 11-state backend authority classifier (`classifyBackendState()` in `src/memory/storageBackend.ts`): partitions disk state into mutually exclusive `empty`, `json_authoritative`, `fts5_authoritative`, `unmarked_fts5_only`, `migration_active`, `migration_corrupt`, `marker_corrupt`, `conflict_fts5_missing_db`, `conflict_json_with_fts5_artifacts`, `conflict_unmarked_both`, and `conflict_unmarked_orphan_wal`. Every conflict/corrupt/missing state fails closed without mutating or deleting evidence. SQLite stores persist both `meta.ownership_id` and `meta.ownership_generation`, re-checked inside `BEGIN IMMEDIATE` and before `cleanup_pending` deletion (`mustBeRetiredBy`).
  - Ownership identity & legacy policy (`isValidOwnershipId`, `parsePositiveIntGeneration`, `assertBackendOwned`, `storage-backend.json`, `storage-migration.json`): Every `storage-backend.json` (`schemaVersion: 1`) requires **both** a valid `ownershipId` and a valid positive safe integer `generation`; missing, empty, whitespace-padded, control-char, or non-canonical values classify as `marker_corrupt` and fail closed. Every JSON read/write (including `getActiveSnapshot` cache reuse) revalidates ownership under `memory_store.json.lock`; every FTS5 read/write revalidates `storage-migration.json`, `storage-backend.json`, `(dev, ino)` file identity, `meta.ownership_id`, `meta.ownership_generation`, and `meta.backend_retired` inside `BEGIN IMMEDIATE`. Only brand-new DB creation on an empty workspace writes initial ownership metadata; existing unmarked DBs carrying any ownership/retirement metadata fail closed and never receive auto-generated replacement markers. A genuine unmarked legacy DB has no marker, no JSON artifacts, and none of `ownership_id`/`ownership_generation`/`backend_retired` in `meta`. Stale instances fail closed with `STORAGE_BACKEND_STALE` (HTTP `503` on Dashboard, `isError: true` on MCP); interrupted migrations fail closed with `STORAGE_MIGRATION_IN_PROGRESS`.
  - Reversible crash-safe migration: `migrateJsonToFts5` holds `memory_store.json.lock` continuously from `SqliteStore.inspectHealthUnderLock()` (single-lock raw bytes, tombstones, pending check, SHA-256) through fsynced `.pre-fts5.bak` / `.tombstones.ndjson.pre-fts5.bak` verification, `memories.db.migrating` build + payload-digest parity check, `storage-migration.json` promotion marker, atomic DB rename, and `storage-backend.json` install (rolling back on pre-marker `EIO`/`ENOSPC`). `migrateFts5ToJson` holds `memory_store.json.lock` + SQLite `BEGIN IMMEDIATE`, stages and SHA-256 verifies JSON/backup/tombstones, commits `meta.backend_retired` before switching markers, exports a WAL-consistent self-contained backup via `VACUUM INTO` (`memories.db.pre-json.bak`), transitions to `cleanup_pending` if open handles block unlink (`EBUSY`), and recovers idempotently across every crash boundary.
  - Two-phase FTS5 candidate query: `searchCandidates()` sorts only `(rowid, bm25(memories_fts))` in a subquery (`LIMIT cap + 40`) before joining `memories.payload_json` and `tombstones` (`WHERE m.status = 'active' AND t.id IS NULL LIMIT cap`), avoiding unnecessary JSON deserialization for broad `OR` unions.
- **Reversible archival lifecycle**: `MemoryStatus` adds `'archived'` (`archivedAt`, `archivedReason`) in both `SqliteStore` and `FtsStore`. Archived records stay excluded from active retrieval and inspectable via `archive-list` / `?includeArchived=1` with zero automatic age-based expiry, deletion, or semantic invalidation. `findSupersessionCandidates()` is strictly read-only/advisory.
- **CLI lazy loading & `list_ranked` tracing**: `src/cli/index.ts` handles lone `-V`/`--version` before importing Commander or storage; `src/cli/program.ts` and `src/cli/taskCommands.ts` dynamically import heavy action handlers. `src/cli/memoryCommands.ts` remains synchronous for `program.parse(...)` compatibility. `src/harness/inspectRequest.ts` adds `'list_ranked'` and a redacted `storage: { backend }` observation stage. MCP tool schemas (`src/mcp/toolSchemas.ts`) are unchanged (`full` = 18 default tools, `relay` = 4 tools).

## Reliability changes (v1.10.0)

Ordinary JSON writes flush an intent before touching the temporary payload. A marked temporary file is excluded from fallback. Existing unmarked legacy files retain their recovery behavior. Process interruption tests do not establish physical power-loss guarantees.

Swarm mutations reload state under the file lock. A bound acquisition can only renew a live matching session and generation. New generations are allocated only for fresh acquisitions. The instance remembers ownership after persistence succeeds. Both MCP transports expose `generation` as the wire field for the engine's `expectedGeneration`. This cooperative protocol is separate from SQLite task leases.


## Context Intelligence & Evidence Transparency (v1.10.0)

The idle renderer reports its returned record. Full headers use request-local fact ranges and the retained prefix length. Handoff uses the final selected facts section. Minimal line reassembly has unavailable provenance. Task selectors fail validation before workspace-wide reads.

AsyncLocalStorage binds one RequestObserver to an explicit inspector call. Existing CLI selectors, SDK and fast stdio dispatch, dashboard fusion, evidence checks and compact rendering emit bounded observations. The inspector serializes counts and numeric identities, never raw evidence. Storage and normal tool contracts stay unchanged. See [workflow](docs/WORKFLOWS.md).

### Evidence transparency on loopback `/api/memories` and relay rendering

`buildMemoryFileChecks` in `src/server/dashboardServer.ts` reuses the single existing `evaluateMemoryEvidence` assessment per returned row in `GET /api/memories` with **zero extra filesystem reads**, no new HTTP route, no storage migration, and no changes to `src/harness/inspectRequest.ts`, `src/harness/requestTrace.ts`, `src/mcp/server.ts`, or `src/mcp/toolSchemas.ts`.

- **Additive optional row contract**: memory rows may include `fileChecks?: Array<{ pathIndex: number; status: 'current' | 'modified' | 'missing' | 'unavailable' }>` and `checksTruncated?: boolean`. `pathIndex` is zero-based in the same row's redacted `paths` array (resolved internally while raw paths are available).
- **Safety and bounds**: at most 16 unambiguous entries are emitted per row (`MAX_DASHBOARD_FILE_CHECKS = 16`). References whose redacted display labels collide, duplicate paths with conflicting statuses, unmapped paths, and overflow entries are omitted and set `checksTruncated: true`. Aggregate `freshness` continues to cover **all** references. Older clients ignore the additive fields; the dashboard client falls back cleanly when `fileChecks` is absent.
- **Qualified relay and scope headings**: `formatRelay`, `formatPinLine`, `formatDecisionPinLine`, and `renderTaskCapsule` (`src/harness/taskContext.ts`) qualify `VERIFIED` lines as matching file bytes only (`VERIFIED (bytes match) · <path>`, `decision unassessed`), report specific `DRIFTED` causes (`bytes changed`, `missing`, `unavailable`, or task conflict/evidence reason), report `pins match` in the receipt, and keep compact `SUPERSEDED · <path>` / `SUPERSEDED · decision pins for <decision>` prefixes so 600-token handoff budgets stay intact. `buildForwardBrief` (`## Active tasks (task-scoped)` in `src/cli/handoffCommand.ts`) and `task show` (`src/cli/taskCommands.ts`) clarify task-vs-workspace separation without altering `restoreTaskContext` or `src/harness/taskProjection.ts` classification semantics.

### Task lease transitions

Creation starts at revision 1 and generation 0. Every acquisition increments both, including reacquisition by the same agent. Renewal keeps the generation and increments revision; release clears ownership and increments revision. A checkpoint requires the current unexpired owner, generation and revision, then increments revision. Reported completion also clears ownership and requires evidence and checks. Expiry alone changes no persisted fields; the next acquisition advances the generation. The ledger is distinct from the restored capsule, and unrepresentable capsule state is rejected rather than truncated.

Task mutations hold a `BEGIN IMMEDIATE` transaction in `.hypersabmemory/tasks-coordinator.sqlite` while reading, changing, and atomically replacing `tasks.json`. The temporary ledger file is flushed before replacement; the directory entry is flushed on POSIX. SQLite's OS-managed database locks serialize processes and release ownership when a process exits; recovery rolls back SQLite coordination state before the next transaction. `tasks.json` remains authoritative. The JSON rename and SQLite commit are not a distributed atomic commit: if SQLite commit fails after JSON replacement, the call returns `TASK_COMMIT_UNCERTAIN` and the caller must reread the task revision before retrying. Failures before replacement return an error and leave the ledger unchanged. This coordinator is separate from the existing swarm and memory file locks.

## Current implementation

HyperSABMemory is a local-first TypeScript CLI and MCP server. The existing v1 core remains the foundation for v2.

| Component | Current behavior |
|---|---|
| `ContextHarness` / `TokenCompressor` | Builds a compact state header. The default 1,500-token ceiling uses a four-characters-per-token estimate, not a model tokenizer. |
| `TemporalMemoryEngine` / `SqliteStore` | Stores structured records in `.hypersabmemory/memory_store.json`; `SqliteStore` is a legacy class name. Writes use a shared file lock, temp-file rename, and backup. |
| `HybridSearchEngine` | Runs BM25 over active memory records. Its graph leg matches external graph node names/types and fuses results with RRF. There is no vector index or built-in source-code indexer. |
| `StructuralGraphEngine` | Reads external `graph.json` / `GRAPH_REPORT.md`; graph refresh is performed only by an optional configured external command. |
| `FileWatcherHook` | Observes workspace changes, tracks modified paths, refreshes the local header, and records rate-limited file events. These generated observations must not be treated as user-confirmed architecture. |
| `AutoCommitEngine` | Creates Git checkpoints over the workspace, with merge/rebase and subdirectory guards. A repository lock serializes separate MCP/CLI processes; requests on one engine share an in-flight attempt. |
| `HyperSABMemoryMcpServer` | Exposes tools and resources over MCP stdio. Setup configures the local server for supported agent hosts. |
| `claimVerification` (`src/memory/claimVerification.ts`) | Shares deterministic JSON scalar, exact quotation, recorded Markdown decision/rationale, and explicit source-link verification between general grounded search and task-grounded queries. |
| CLI output | Uses `picocolors` for the terminal colors used by commands, including color opt-out and force settings. |

## Data flow

Implementation evidence parses bounded, ranked source snapshots with the existing TypeScript compiler. Grounded search rechecks the hashes of every returned code and test source before the MCP tool returns the packet.
Test files enter the TypeScript binding step only when a relative named import can link to a selected implementation. Binding still verifies aliases and shadowing before an assertion link is returned.

1. The watcher receives a filesystem event and updates transient modified-file state.
2. Explicit memories and current store mutations are serialized through the local file lock. `remember()` writes its new record and any duplicate supersedes as one transaction; persistence errors reach the caller.
3. At request time, the harness combines current workspace/Git state with the compact memory context and compresses to the configured default limit.
4. MCP memory queries rank active JSON records with BM25. Optional graph results come from the external graph input; context is not cached across workspace changes.
5. Authored `Memory.md` is historical. Automatic projection is retired. The JSON store is authoritative for persisted records.

Active-record reads refresh from the JSON store so another process's changes are visible. BM25 reuses bounded, workspace-keyed tokenization derived from exact record text; source evidence is independently re-read and hashed for every grounded query. General grounded queries may assert narrowly verified declarations, exact quotations, unambiguous top-level JSON scalar values, and exact source-recorded decision/rationale lines; lexical similarity alone never verifies a claim.

Captured task sources can supply response-only `source_ref:` candidates without a separate memory record. Natural questions still return candidate evidence unless an exact deterministic claim class applies; lexical similarity alone does not establish entailment. Duplicate normalized paths with different captured hashes block assertions; source containment and freshness are still checked before evidence is returned.

The general evidence query adds `claims`, `relationships`, and `compoundAnswer` fields without changing its input schema. The general grounder and task-scoped cross-file query use the shared verifier in `src/memory/claimVerification.ts`. A compound answer requires a unique explicit `Decision-Source:` reference; its source lines are hashed and rechecked before return. Source text still does not prove implementation compliance.

Task context also exposes a bounded evidence bundle: an agent-reported ledger snapshot and up to five explicitly source-linked constraints. Links reuse the cross-file verifier and require current captured hashes. The association between a ledger decision and source decision is an exact-text match, not a verified identity; these records do not establish implementation compliance. Missing links remain unverified and truncation is reported.

Static relative imports found in indexed JavaScript or TypeScript record text can rerank existing lexical candidates using links to the top three results. Parsed import hints are cached by workspace and exact record text; file paths are resolved against the current candidate paths on each query. The hints are not a current-source dependency proof, and dynamic or unusually long imports are not supported. Grounding independently rechecks captured source hashes.

English lexical tokens use the Porter algorithm from pinned MIT dependency `stemmer@2.0.1`. Common query words and tokens containing digits are preserved. A pure word-to-stem cache holds at most 8,192 words of at most 128 characters each; longer words are processed without memoization. Exact identifiers, file paths, source hashes, and deterministic assertions continue to use original values.

Source inspection resolves the workspace root once per batch and revalidates each file's containment and hash. Grounding may reuse query-independent source token sets only after confirming the current SHA-256; this cache is workspace-scoped with an 8 MiB input/key budget. Final evidence rechecks still read and hash source bytes.

## Compatibility and safety boundaries

- Keep the existing JSON record format, CLI commands, MCP tool names/default response shapes, setup configuration, and local-first behavior backward compatible.
- Keep the 1,500 estimated-token header limit by default. Improve selection and freshness before considering a larger explicit profile.
- Do not add remote services, a required vector database, or a second graph/memory engine without measured user need and a migration plan.
- Any derived-data cache must be bounded, workspace-scoped, and invalidated on writes and graph-source changes. Git/workspace freshness is read for each context build.
- Checkpointing stages the repository workspace. Setup and doctor must make this behavior clear; checkpoint operations must stay serialized.

## Quality evidence

- `npm test` covers unit/integration regressions, including multi-process store behavior and the 1,500 estimated-token limit.
- `npm run eval` gates synthetic memory-retrieval cases on direct, BM25, and fused paths.
- `npm run eval:baseline` reports repository-grounded precision/recall@5, stale leakage, latency p50/p95, corpus size, and estimated context size. Its fixture uses synthetic distractors; it is not a real-user study.
- `npm run package:smoke` packs, installs, and runs the CLI from the tarball.
