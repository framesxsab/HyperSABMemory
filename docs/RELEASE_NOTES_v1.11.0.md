# HyperSABMemory `v1.11.0` Release Notes

Stable release promoting `v1.11.0-preview.1` (**Retrieval & Storage Efficiency**) with cold-bootstrap SQLite contention hardening, split Windows telemetry tests, and synchronized documentation. Fully local-first and offline-capable with zero telemetry, no cloud service, and no paid inference APIs.

**Defaults preserved:** **JSON (`memory_store.json`)** remains the default backend, **SQLite FTS5** remains experimental and opt-in (`HYPERSABMEMORY_STORAGE=fts5`), and **vocabulary expansion** remains disabled by default (`expandVocabulary: false`).

## Complete Cycle Highlights (`v1.10.0` → `v1.11.0`)

### 1. Faster CLI Startup & Leaner npm Package
- **Lazy CLI loading (`src/cli/index.ts`, `src/cli/program.ts`, `src/cli/taskCommands.ts`):** Handles lone `-V`/`--version` before importing Commander, SQLite, TypeScript, or MCP modules. Measured on published `v1.11.0-preview.1` (Windows Node `22.14.0`, 7 isolated processes): `--version` median **`60.3 ms`** (`[53.55, 69.89] ms`, down from `1,385.2 ms` on `1.10.0`); `--help` median **`136.14 ms`**.
- **Source maps excluded from npm tarballs (`package.json`):** Adds `!dist/**/*.map` (`300 → 164` files, `-45.3%`; `3,370,558 → 2,157,103` unpacked bytes, `-36.0%` vs `1.10.0`) while retaining `sourceMap: true` and `declarationMap: true` in `tsconfig.json` for local debugging. Exact canonical `v1.11.0` tarball digests are recorded in `docs/acceptance/v1.11.0-acceptance.json`.
- **Signature clarity:** Documents CLI (`remember <content> -c <category>`) vs. JS API (`TemporalMemoryEngine.remember(category, content)`) parameter order.

### 2. Retrieval Consistency & Context Inspector
- **Shared retrieval primitives (`src/memory/retrievalPrimitives.ts`):** Unifies camelCase, snake_case, identifier, and path normalization across `HybridSearchEngine` and FTS5.
- **Explicit ranked CLI listing:** Keeps `hypersabmemory list --query <q>` literal substring matching by default and adds `--rank` / `--bm25` plus `--include-archived`.
- **Context Inspector `list_ranked` route (`src/harness/inspectRequest.ts`):** Explains ranked listing decisions and emits a redacted `storage.backend` stage within the existing `16 KiB` cap.
- **Conservative vocabulary expansion stays off:** Held-out 10-repo evaluation on published `v1.11.0-preview.1` (`280` frozen queries) confirmed `expandVocabulary: true` improved `dev` `natural` MRR (`0.5331 → 0.5694`) while **regressing `held` `natural` MRR `0.4308 → 0.3969` (`-0.0339`)** and `R@1` `0.3000 → 0.2667`.

### 3. Experimental Opt-In SQLite FTS5 Backend (`HYPERSABMEMORY_STORAGE=fts5`)
- **Transactional durability & exact parity:** Uses existing `better-sqlite3@12.9.0` (`WAL` + `synchronous=FULL` + `foreign_keys=ON` + `busy_timeout=5000` + `BEGIN IMMEDIATE`), corpus-level `term_stats` IDF parity, immutable `tombstones`, `PRAGMA integrity_check`, and two-phase BM25 candidate sorting. Verified **`280/280` exact top-5 parity** (`v1.10.0` JSON === `v1.11.0-preview.1` JSON === `v1.11.0-preview.1` FTS5) with `0` forgotten/superseded leaks.
- **Canonical 11-state authority & identity enforcement:** `classifyBackendState()` requires **both** valid `ownershipId` and positive safe integer `generation` on `storage-backend.json` and SQLite `meta`. Rejects missing `memories.db` under an `fts5` marker (`conflict_fts5_missing_db`), restored/obsolete DBs alongside newer JSON (`conflict_json_with_fts5_artifacts`), cross-workspace swaps, partial metadata, and corrupt markers without auto-repair or silent fallback.
- **Read-only recovery & sidecar safety:** Existing FTS5 reads and health checks skip schema initialization and journal-mode changes; writes promote and revalidate ownership, generation, retirement, and file identity. Never delete `memories.db-wal` or `memories.db-shm` to force recovery.
- **Reversible migration & backup retention:** `storage migrate --to-fts5|--to-json [--dry-run] [--json]` holds exclusive locks across snapshot, hash verification, verified `.pre-fts5.bak` / `VACUUM INTO` `.pre-json.bak` backups, `storage-migration.json` crash boundaries, atomic promotion, and stale-writer fencing (`STORAGE_BACKEND_STALE` / `STORAGE_MIGRATION_IN_PROGRESS`). Keep backups until migration, `doctor`, counts, and recovery checks succeed.

### 4. Reversible Archival & Dashboard Updates
- Manual, reversible `archive <id> [--reason]`, `unarchive <id>`, `archive-list [--json]`, and read-only `supersession-candidates [--json]`; old valid decisions never expire automatically and forgotten records stay terminally excluded.
- Dashboard adds `Archived` filter in **Memories**, `list_ranked` in **Diagnostics → Context inspector**, a read-only `Storage:` row in **Settings**, and HTTP `503` fail-closed responses when storage migrates underneath an open server.

### 5. Stabilization Fixes Since `v1.11.0-preview.1`
- **Cold-bootstrap contention reduction (`src/memory/ftsStore.ts`):** `better-sqlite3` loads its native `.node` binding lazily on the first `new Database(...)` call. `preloadBetterSqlite3()` warms both the JS wrapper and native binding via an isolated `:memory:` handle strictly *outside* `memory_store.json.lock` during cold bootstrap (never touching on-disk stores outside the lock; `2,000 ms` lock budget and JSON lazy loading unchanged).
  - Balanced rotated `A/B/C` microbenchmark (Windows Node `22.14.0`, `12` rounds each): 4-process `lockHoldMsAll` p50 **`56.90 → 19.34 ms` (`-66.0%`)**, bootstrapper p50 **`142.35 → 100.16 ms` (`-29.6%`)**, `lockAcquireMs` p95 **`352.19 → 177.80 ms` (`-49.5%`)**; 6-process `lockHoldMsAll` p50 **`55.45 → 17.98 ms` (`-67.6%`)**, `lockAcquireMs` p95 **`417.91 → 232.00 ms` (`-44.5%`)**.
  - Compiled `FtsStore` (`15` rounds each): 4-process `firstWriteMs` p50 **`252.79 → 127.20 ms` (`-49.7%`)**, p95 **`385.44 → 236.55 ms` (`-38.6%`)**, max **`505.80 → 248.78 ms` (`-50.8%`)**, `wallMs` p50 **`619.15 → 382.86 ms` (`-38.2%`)**; 6-process `firstWriteMs` p50 **`214.45 → 170.33 ms` (`-20.6%`)**, `wallMs` p50 **`610.13 → 475.40 ms` (`-22.1%`)** (one 6-process OS spike pushed p95 `415.21 → 494.19 ms` / max `560.79 → 605.90 ms`).
- **Windows test reliability (`tests/relayLaunch.test.ts`):** Split the combined telemetry test into 3 independent `it(...)` cases preserving every assertion verbatim with unchanged timeouts.
- **Documentation cleanup & guards:** Removed obsolete `v1.5.0` instructions and author-local filesystem path from `docs/WORKFLOWS.md`, replaced preview-branch links in `README.md`, added backup-retention guidance, and added narrowly scoped automated documentation guards in `tests/releasePreflight.test.ts`.

## Controlled Benchmark Evidence (Not Real-World Productivity Claims)

Sustained mixed read/write workloads on published `v1.11.0-preview.1` (Windows x64, Node `22.14.0`, AMD Ryzen 7 7435HS, `0` leaks, `0` lost acknowledged writes):

| Records | Backend | Cycles | Cold (ms) | Mut med (ms) | Query-pair med (ms) | Peak RSS (MB) | Max / Closed WAL | Disk Closed (MB) |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `1,000` | JSON | 30 | `49.6` | `45.6` | `18.1` | `97.8` | `0 / 0 B` | `0.95` |
| `1,000` | FTS5 | 30 | `27.0` | `10.4` | `15.6` | `60.2` | `3.71 MB / 0 B` | `1.31` |
| `10,000` | JSON | 25 | `275.8` | `121.4` | `298.2` | `331.8` | `0 / 0 B` | `9.30` |
| `10,000` | FTS5 | 25 | `42.8` | `10.0` | `23.4` | `63.4` | `3.84 MB / 0 B` | `12.21` |
| `50,000` | JSON | 15 | `1,529.0` | `641.4` | `1,508.9` | `611.8` | `0 / 0 B` | `46.40` |
| `50,000` | FTS5 | 15 | `65.3` | `11.3` | `50.9` | `70.0` | `4.18 MB / 0 B` | `59.71` |
| `100,000` | JSON | 10 | `3,214.6` | `1,640.8` | `5,416.7` | `900.6` | `0 / 0 B` | `92.78` |
| `100,000` | FTS5 | 10 | `117.5` | `25.2` | `84.6` | `67.2` | `3.28 MB / 0 B` | `115.45` |

*See also the earlier `5d5cf90` AB/BA single-query paired benchmark in [RELEASE_NOTES_v1.11.0-preview.1.md](RELEASE_NOTES_v1.11.0-preview.1.md).*

## Known Trade-Offs, Limits & Outstanding Human Validation

- **Disk usage & backups:** FTS5 uses ~`24–25%` more disk at `10k–100k` records; migration backups (`.pre-fts5.bak`, `.tombstones.ndjson.pre-fts5.bak`, `.pre-json.bak`) keep an extra ~`1×` store copy until manually pruned after verifying migration and recovery.
- **Small corpora:** JSON can be faster on small warm workloads (`100–1,000` records).
- **Absent queries:** On the frozen 10-repo corpus, absent queries still abstain only `15%` of the time (`0.1500`) prior to downstream header/capsule compression.
- **Legacy clients:** Versions `<= 1.10.0` cannot read FTS5-owned workspaces.
- **Windows `cleanup_pending`:** Closing open DB handles and re-running `storage migrate --to-json` completes deferred `memories.db` removal.
- **External human feedback outstanding:** Automated runs across 10 disposable open-source repositories (`TS`/`JS`/`Python`/`Go`/`Rust`) passed `10/10`, but **zero external developers have completed the voluntary 14-day evaluation yet**. Real-world adoption, retention, productivity lifts, and live-agent effectiveness remain unmeasured.
- **Minor non-blocking notes:** `remove` takes no `--all` flag (unlike `setup --all`); `recover --json` nests `uncleanTerminationDetected` under `recovery.uncleanTerminationDetected`; transitive `prebuild-install@7.1.3` deprecation warning during `npm install` (`0` vulnerabilities).

## Upgrade Guidance

```sh
npx hypersabmemory@latest --version
npx hypersabmemory doctor
```

Existing JSON workspaces upgrade cleanly with no mandatory migration. See [WORKFLOWS.md](WORKFLOWS.md) and [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) for opt-in FTS5 migration, rollback, and permission-recovery instructions.
