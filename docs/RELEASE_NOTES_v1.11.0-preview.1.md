# HyperSABMemory `v1.11.0-preview.1` Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Prepared on `release/v1.11.0-preview.1` with read-only recovery correction `5d5cf90` on implementation baseline `2cd3e61705841dbd8bab56fd74b29a8ff1176248` (descendant of stable `v1.10.0` / `origin/main` @ `a73285e`). Install explicitly with `npx -y hypersabmemory@1.11.0-preview.1` once published. Stable `latest` remains **`1.10.0`** (`npx hypersabmemory`).

All features run locally with zero telemetry, no cloud service, and no paid inference APIs. Default storage remains **JSON (`memory_store.json`)**, experimental **SQLite FTS5** is strictly opt-in (`HYPERSABMEMORY_STORAGE=fts5`), and **vocabulary expansion remains disabled by default** (`expandVocabulary: false`).

## Highlights

### 1. Lazy CLI Loading & Leaner Distribution
- **Fast `--version` path (`src/cli/index.ts`, `src/cli/program.ts`, `src/cli/taskCommands.ts`):** Handles lone `-V`/`--version` before importing Commander, SQLite, TypeScript, or MCP modules (`1,385.2 ms → 83.3 ms` median on Windows Node 22.14.0; `16.6×` faster). `--help` median is `174.5 ms`.
- **Source maps excluded from npm tarballs (`package.json`):** Adds `!dist/**/*.map` (`0` `.map` files in packed tarballs) while keeping `sourceMap: true` and `declarationMap: true` in `tsconfig.json` for local source debugging. Exact tarball byte sizes and SHA-256/SHA-512 digests are recorded in qualification artifacts and the acceptance ledger rather than embedded here.
- **Signature clarity:** CLI help and README document the CLI (`remember <content> -c <category>`) vs. JS API (`TemporalMemoryEngine.remember(category, content)`) parameter order.

### 2. Retrieval Consistency & Context Inspector
- **Shared retrieval primitives (`src/memory/retrievalPrimitives.ts`):** Unifies camelCase, snake_case, identifier, and path normalization (`tokenizeSearchText`, `tokenizeSearchQuery`, `buildFtsNormalizedText`, `collectRecordPaths`, `recordSearchText`, `queryIdentifiers`, `normalizePathKey`) across `HybridSearchEngine` and FTS5.
- **Explicit ranked CLI listing:** Preserves literal substring matching for `hypersabmemory list --query <q>` and adds `--rank` / `--bm25` plus `--include-archived`.
- **Context Inspector `list_ranked` route (`src/harness/inspectRequest.ts`):** Explains ranked listing decisions and emits a redacted `storage.backend` trace field inside the existing `16 KiB` cap with zero raw content or path leakage.
- **Conservative vocabulary expansion kept off:** `expandQueryConservative` stays opt-in only (`expandVocabulary: false`) because held-out 10-repo natural-query MRR regressed (`0.4485 → 0.4226`) and nDCG@5 regressed (`0.3942 → 0.3783`).

### 3. Experimental Opt-In SQLite FTS5 Backend & Reversible Migration
- **Opt-in backend (`HYPERSABMEMORY_STORAGE=fts5`):** Uses existing `better-sqlite3@12.9.0` loaded lazily via `createRequire` so default JSON operations never load native SQLite. Includes `WAL` + `synchronous=FULL` + `foreign_keys=ON` + `busy_timeout=5000` + `BEGIN IMMEDIATE` write transactions, `idx_memories_dedupe` expression index, exact corpus-level `term_stats` IDF parity, immutable `tombstones`, `PRAGMA integrity_check`, and two-phase BM25 candidate sorting (`LIMIT cap + 40` before joining JSON payloads).
- **Exact retrieval parity:** `120/120` exact top-5 match vs JSON on the five held-out repositories from a ten-repository suite with `0` forgotten, superseded, or archived leaks.
- **Reversible verified migration:** `hypersabmemory storage status [--json]` and `storage migrate --to-fts5|--to-json [--dry-run] [--json]` hold exclusive locks continuously across snapshot/hash verification, verified `.pre-fts5.bak` / `VACUUM INTO` `.pre-json.bak` backups, staging integrity/digest checks, `storage-migration.json` crash boundaries, atomic promotion, and stale-writer fencing (`STORAGE_BACKEND_STALE`, `STORAGE_MIGRATION_IN_PROGRESS`).
- **Canonical 11-state authority & required identity enforcement:** `classifyBackendState()` requires **both** a valid `ownershipId` and a valid positive safe integer `generation` on `storage-backend.json` and SQLite `meta` (`ownership_id`, `ownership_generation`). Rejects missing `memories.db` under an FTS5 marker (`conflict_fts5_missing_db`), obsolete/restored DBs alongside newer JSON (`conflict_json_with_fts5_artifacts`), cross-workspace swaps, partial identity metadata, and corrupt markers without auto-repair or silent fallback. Genuine unmarked legacy DBs (no marker, no JSON, and zero ownership/retirement meta rows) remain explicitly readable/migratable.

### 4. Reversible Archival & Advisory Supersession Review
- Adds `'archived'` status (`archivedAt`, `archivedReason`) on both `SqliteStore` and `FtsStore` with `archive <id> [--reason]`, `unarchive <id>`, `archive-list [--json]`, and read-only `supersession-candidates [--json]`.
- Valid older decisions stay active indefinitely — no automatic age-based expiry, silent deletion, or semantic invalidation. Forgotten records stay terminally excluded.
- Dashboard adds `Archived` state filtering in **Memories**, `list_ranked` in **Diagnostics → Context inspector**, a read-only `Storage:` row in **Settings**, and HTTP `503` fail-closed responses when storage migrates underneath an open server.

## Existing database recovery

Existing FTS5 reads and health checks skip schema initialization and journal-mode changes. SQLite can still create or access WAL and SHM sidecars. If permissions block access, stop all clients, preserve the database and sidecars together, and have the owner check the directory, `memories.db`, `memories.db-wal` and `memories.db-shm`. Never delete sidecars to force recovery. A cached read-only connection is reopened and fenced for a later write. Reads include committed WAL frames. Missing schema components are reported rather than recreated.

## Measured scaling after the correction (`5d5cf90`)

Windows x64, Node 22.14.0. Isolated processes alternated JSON and FTS5 order. Cold is median first search after constructing the engines, excluding seed and process startup. Warm and write percentiles pool 20 queries and three writes per process. I/O is median Windows process bytes per write, not device traffic. Disk includes store files after mutation. No terminal canary leaks were observed.

| Records | Backend | Trials | Cold ms | Warm p50 / p95 ms | Write p50 / p95 ms | I/O B/op | Peak RSS MiB | Disk MB |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | JSON | 4 | 31.5 | 1.4 / 2.2 | 23.0 / 28.0 | 92725 | 43.7 | 0.09 |
| 100 | FTS5 | 4 | 39.7 | 5.5 / 8.2 | 6.8 / 33.9 | 49451 | 49.9 | 0.36 |
| 1,000 | JSON | 4 | 75.6 | 4.6 / 10.5 | 29.0 / 43.0 | 926249 | 68.7 | 0.93 |
| 1,000 | FTS5 | 4 | 55.1 | 9.9 / 14.1 | 7.5 / 48.7 | 60437 | 67.2 | 1.43 |
| 10,000 | JSON | 4 | 365.7 | 27.3 / 67.6 | 86.2 / 130.7 | 9254541 | 179.4 | 9.28 |
| 10,000 | FTS5 | 4 | 73.6 | 15.3 / 23.8 | 5.9 / 44.6 | 67304 | 72.7 | 11.61 |
| 50,000 | JSON | 4 | 1,778.6 | 107.3 / 258.5 | 381.2 / 543.2 | 46271807 | 488.6 | 46.39 |
| 50,000 | FTS5 | 4 | 81.0 | 27.2 / 47.5 | 5.9 / 39.6 | 70051 | 76.4 | 57.96 |
| 100,000 | JSON | 4 | 3,891.6 | 306.3 / 482.6 | 948.6 / 1,180.1 | 92542769 | 862.5 | 92.78 |
| 100,000 | FTS5 | 4 | 129.7 | 50.5 / 84.3 | 5.8 / 33.0 | 61811 | 80.7 | 115.67 |

These synthetic measurements describe one host. Initial indexing, filesystem caching and runner load can affect results. No live model trial was run.

## Known Trade-Offs & Compatibility

- At 50,000 records on Windows (Node 22.14.0, four trials per backend), median first query was 81.0 ms with FTS5 and 1,778.6 ms with JSON. Warm p50/p95 was 27.2 / 47.5 ms versus 107.3 / 258.5 ms. FTS5 used 25% more disk. JSON can be faster on small warm workloads.
- **Legacy clients:** Versions `<= 1.10.0` do not understand `storage-backend.json`, `storage-migration.json`, or `memories.db`. Revert with `--to-json` before running older clients.
- **Windows `cleanup_pending`:** If another process holds `memories.db` open during `--to-json`, the DB is retired (`meta.backend_retired`), migration enters `cleanup_pending`, and active handles fail closed with `STORAGE_MIGRATION_IN_PROGRESS` (or `STORAGE_BACKEND_STALE` on POSIX unlinked handles) until handles close and `--to-json` is re-run.
- **MCP & budgets unchanged:** `full` = `18` default tools (`19` with `HYPERSABMEMORY_INSPECT=1`), `relay` = `4` tools (`722` est. schema tokens), `1,500`-token header, `600`-token capsule, `400`-token context block, `16 KiB` Inspector cap.

## Try It

Follow the [8-minute Preview Tester Guide](PREVIEW_TESTER_GUIDE.md) inside a disposable Git repository. See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) and [WORKFLOWS.md](WORKFLOWS.md) for full details.
