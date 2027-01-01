# HyperSABMemory `v1.11.0-preview.1` Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Prepared on `release/v1.11.0-preview.1` from verified implementation baseline `2cd3e61705841dbd8bab56fd74b29a8ff1176248` (descendant of stable `v1.10.0` / `origin/main` @ `a73285e`). Install explicitly with `npx -y hypersabmemory@1.11.0-preview.1` once published. Stable `latest` remains **`1.10.0`** (`npx hypersabmemory`).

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
- **Exact retrieval parity:** `120/120` exact top-5 match vs JSON across the held-out 10-repository evaluation suite with `0` forgotten, superseded, or archived leaks.
- **Reversible verified migration:** `hypersabmemory storage status [--json]` and `storage migrate --to-fts5|--to-json [--dry-run] [--json]` hold exclusive locks continuously across snapshot/hash verification, verified `.pre-fts5.bak` / `VACUUM INTO` `.pre-json.bak` backups, staging integrity/digest checks, `storage-migration.json` crash boundaries, atomic promotion, and stale-writer fencing (`STORAGE_BACKEND_STALE`, `STORAGE_MIGRATION_IN_PROGRESS`).
- **Canonical 11-state authority & required identity enforcement:** `classifyBackendState()` requires **both** a valid `ownershipId` and a valid positive safe integer `generation` on `storage-backend.json` and SQLite `meta` (`ownership_id`, `ownership_generation`). Rejects missing `memories.db` under an FTS5 marker (`conflict_fts5_missing_db`), obsolete/restored DBs alongside newer JSON (`conflict_json_with_fts5_artifacts`), cross-workspace swaps, partial identity metadata, and corrupt markers without auto-repair or silent fallback. Genuine unmarked legacy DBs (no marker, no JSON, and zero ownership/retirement meta rows) remain explicitly readable/migratable.

### 4. Reversible Archival & Advisory Supersession Review
- Adds `'archived'` status (`archivedAt`, `archivedReason`) on both `SqliteStore` and `FtsStore` with `archive <id> [--reason]`, `unarchive <id>`, `archive-list [--json]`, and read-only `supersession-candidates [--json]`.
- Valid older decisions stay active indefinitely — no automatic age-based expiry, silent deletion, or semantic invalidation. Forgotten records stay terminally excluded.
- Dashboard adds `Archived` state filtering in **Memories**, `list_ranked` in **Diagnostics → Context inspector**, a read-only `Storage:` row in **Settings**, and HTTP `503` fail-closed responses when storage migrates underneath an open server.

## Measured Scaling Performance (`2cd3e61`, Paired Production Benchmark)

Four balanced AB/BA isolated trials per size on `win32 x64`, Node `v22.14.0`, measuring actual OS write I/O via `GetProcessIoCounters` (`0` leaks and `allCanary: true` across every cell; `120/120` exact top-5 parity):

| Corpus | Arm | Cold (ms) | Warm p50 / p95 (ms) | Write p50 / p95 (ms) | OS Write I/O / op | Peak RSS (MB) | Disk (MB) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `100` | JSON | `39.9` | `2.1 / 3.7` | `26.2 / 297.1` | `92.7 KB` | `43.6` | `0.09` |
| `100` | FTS5 | `60.6` | `7.1 / 13.6` | `6.3 / 30.4` | `49.5 KB` | `49.9` | `0.36` |
| `1,000` | JSON | `83.8` | `5.1 / 12.4` | `29.1 / 55.6` | `926.2 KB` | `68.5` | `0.93` |
| `1,000` | FTS5 | `69.5` | `13.1 / 19.5` | `6.7 / 36.1` | `60.4 KB` | `66.8` | `1.43` |
| `10,000` | JSON | `547.1` | `41.0 / 87.3` | `98.2 / 241.5` | `9.25 MB` | `179.6` | `9.28` |
| `10,000` | FTS5 | `76.3` | `21.3 / 32.6` | `6.4 / 28.6` | `67.3 KB` | `72.4` | `11.61` |
| `50,000` | JSON | `2,502.3` | `122.4 / 358.3` | `480.9 / 608.7` | `46.27 MB` | `479.6` | `46.39` |
| `50,000` | FTS5 | `127.2` | `44.1 / 82.2` | `8.6 / 28.8` | `70.1 KB` | `77.6` | `57.96` |
| `100,000` | FTS5 | `190.4` | `76.4 / 136.8` | `6.0 / 30.8` | `61.8 KB` | `79.1` | `115.67` |

*Note: `100,000` JSON was skipped due to the host free-RAM guard (`2.3 GB < 2.5 GB`). Single-host Windows measurements reflect run-to-run variance; FTS5 initial seeding takes `~14.5 s` at `50k` and `~29.2 s` at `100k`. No new live AI/paid-API benchmarks were executed for `v1.11.0-preview.1`.*

## Known Trade-Offs & Compatibility

- **Small-corpus latency:** At `100–1,000` records, JSON remains faster on warm queries (`2.1–5.1 ms` vs `7.1–13.1 ms` p50).
- **Disk overhead & sidecars:** FTS5 uses `+25%` more disk at `50k` (`57.96 MB` vs `46.39 MB`) and may create `-wal`/`-shm` sidecar files while open or after an unclean exit.
- **Legacy clients:** Versions `<= 1.10.0` do not understand `storage-backend.json`, `storage-migration.json`, or `memories.db`. Revert with `--to-json` before running older clients.
- **Windows `cleanup_pending`:** If another process holds `memories.db` open during `--to-json`, the DB is retired (`meta.backend_retired`), migration enters `cleanup_pending`, and active handles fail closed with `STORAGE_MIGRATION_IN_PROGRESS` (or `STORAGE_BACKEND_STALE` on POSIX unlinked handles) until handles close and `--to-json` is re-run.
- **MCP & budgets unchanged:** `full` = `18` default tools (`19` with `HYPERSABMEMORY_INSPECT=1`), `relay` = `4` tools (`722` est. schema tokens), `1,500`-token header, `600`-token capsule, `400`-token context block, `16 KiB` Inspector cap.

## Try It

Follow the [8-minute Preview Tester Guide](PREVIEW_TESTER_GUIDE.md) inside a disposable Git repository. See [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) and [WORKFLOWS.md](WORKFLOWS.md) for full details.
