# HyperSABMemory `v1.10.0` Release Notes

**Release Date:** 2026-12-31
**Channel:** `latest` (stable)
**Baseline Commit:** `d7a16195a35cbb4e80fdfb19c80a685f6228f64e` (preview baseline: `v1.10.0-preview.2` at `b4af9316da2d1557540f4404c7f097db132253b3`)
**Previous Stable:** `v1.9.1`

HyperSABMemory `v1.10.0` promotes the **Context Intelligence** (`v1.10.0-preview.1`) and **Evidence Transparency** (`v1.10.0-preview.2`) features together with comprehensive **reliability, write durability, rollback protection, grounded AST verification, and multi-agent coordination** hardening.

Everything runs locally with zero telemetry, no cloud service, and no paid inference APIs. Default context budgets (`<= 1,500`-token header, `<= 600`-token task capsule, `16 KiB` inspector cap) and default MCP tool counts (`full`: `18` tools, `19` with opt-in `HYPERSABMEMORY_INSPECT=1`; `relay`: `4` tools, `722` est. schema tokens) are preserved.

---

## Highlights Since `v1.9.1`

### 1. Context Intelligence (`v1.10.0-preview.1`)
- Inspect current reads locally via `hypersabmemory explain <route> [query]`, Dashboard **Diagnostics → Context inspector**, or opt-in full-profile MCP `hypersabmemory_inspect` (`HYPERSABMEMORY_INSPECT=1`).
- Reports exact comparator precedence, per-term BM25 contributions, duplicate tracking, structured reason codes (`NO_LEXICAL_MATCH`, `QUERY_TOO_BROAD`, `AMBIGUOUS_IDLE_MATCH`, `RESULT_LIMIT`, `TOKEN_BUDGET`, `STALE_EVIDENCE`, `CONFLICT`, `TASK_SCOPE_UNSUPPORTED`), and rendered `DELIVERED` vs `NOT_CONFIRMED` membership inside a hard `16 KiB` cap.
- Offline vocabulary expansion (`scripts/vocabulary-experiment.mjs`) remains unshipped due to its +84.7% warm p95 latency regression.

### 2. Evidence Transparency & Trustworthy Handoffs (`v1.10.0-preview.2`)
- Loopback `GET /api/memories` adds optional `fileChecks` (up to `16` unambiguous entries, zero extra filesystem reads) and `checksTruncated`.
- Expanded **Memories** rows render `Current`, `Modified`, `Missing`, `Unavailable`, `Status omitted`, and `No captured digest` alongside non-semantic review guidance.
- Task relay and capsule lines qualify `VERIFIED` as byte identity only (`decision unassessed`), report explicit `DRIFTED` causes, and separate `## Active tasks (task-scoped)` from `## Top active facts (workspace memory, unverified)`.

### 3. Reliability, Durability & Recovery Hardening
- **Write-ahead intent durability (`src/memory/sqliteStore.ts`)**: Ordinary JSON writes flush `memory_store.json.write-intent.json` before creating or renaming `.tmp`, ensuring rejected writes never resurrect in fresh readers even when post-failure writes hit `ENOSPC`. Legacy unmarked `.tmp` fallback compatibility is preserved.
- **Rollback safety (`src/hooks/autoCommit.ts`, `src/server/dashboardServer.ts`)**: Holds `hypersabmemory-checkpoint.lock` continuously across validation, safety checkpointing, commit/`HEAD` verification, and `git reset --hard`. Performs NUL-delimited (`-z`) exact, ancestor, and descendant collision detection (including file-vs-directory swaps such as `cache` vs `cache/local.txt`, ignored dirs/symlinks, unusual filenames, and platform casing) before mutating state. Refuses rollback during unresolved Git ops or after checkpoint failure. Preserves GC-safe refs `refs/hypersabmemory/last-pre-rollback` and `refs/hypersabmemory/last-pre-rollback-index` (for mixed staged+unstaged edits).
- **Cooperative swarm coordination & fencing (`src/memory/swarmMesh.ts`, `src/mcp/server.ts`, `src/mcp/toolSchemas.ts`)**: Stable instance-level session identity, strict persisted-state validation (`SWARM_STATE_CORRUPT`), explicit write-error propagation, monotonic `generation` fencing, and rejection of delayed generation-bound renewals/releases after expiry or release across direct API, SDK MCP, and fast stdio MCP. Dashboard Diagnostics surfaces unreadable swarm state as HTTP `503`.
- **Task journal & recovery consistency (`src/memory/taskLedger.ts`)**: Re-reads pending journal entries inside `BEGIN IMMEDIATE` and runs `reconcilePendingUnderLock()` inside `mutate()` so no mutation advances past an unresolved journal entry.
- **Consistent state readers & retry-safe CLI (`src/cli/cliUtils.ts`, `src/cli/handoffCommand.ts`, `src/harness/sessionRecovery.ts`, `src/cli/recoverCommand.ts`, `src/cli/taskWorkflow.ts`, `src/cli/doctor.ts`)**: Shared `readTaskLedgerState()` distinguishes `EMPTY`, `HEALTHY`, `RECOVERABLE`, `CORRUPT`, and `UNCERTAIN`. Handoffs warn and withhold un-scoped workspace facts when the ledger is untrusted and note omitted active tasks. Recovery never reports `empty`/`not_found` when primary `tasks.json` is missing with a backup or corrupt. `recover --claim` prevalidates output paths and minimum JSON budgets before claiming; credential persistence failures return `CREDENTIAL_PERSISTENCE_FAILED` with a committed receipt (without plaintext `leaseToken`). `doctor` rejects MCP errors and empty tool arrays; `hypersabmemory_checkpoint` reports non-clean statuses honestly (`isError: true`).
- **AST declaration verification, warning preservation & exact auto-supersession (`src/memory/implementationEvidence.ts`, `src/memory/groundedSearch.ts`, `src/harness/taskContext.ts`, `src/memory/temporalMemory.ts`)**: Uses the cached TypeScript AST (`findDeclarationLineIndex`) for JS/TS/JSX/TSX declaration checks; preserves `DRIFTED` and `Prior plan (recheck):` when a task capsule exceeds `600` tokens; appends stale-evidence warnings on idle MCP hits; preserves case and internal whitespace in `shouldAutoSupersede()`.

---

## Measured Performance (Paired vs `v1.10.0-preview.2`)

12 balanced isolated pairs per corpus size (`48` runs on `win32 x64`, Node `v22.14.0`, AMD Ryzen 7 7435HS; identical retrieval IDs and SHA-256 digests on every pair):

| Memories | Bytes | Cold Query (ms) Base / Cand | Warm p50 (ms) Base / Cand | Warm p95 (ms) Base / Cand | Write Δ (ms, 95% CI) | Write Δ% (95% CI) | RSS Δ (MB) Base / Cand | Storage Δ |
| ---: | ---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: |
| `100` | `29,861` | `17.67 / 15.11` | `0.66 / 0.80` | `1.18 / 1.36` | **`+11.46`** (`[+3.43, +17.21]`) | `+71.98%` (`[+15.23%, +146.04%]`) | `4.18 / 4.18` | `0` |
| `1,000` | `301,901` | `33.10 / 29.67` | `2.03 / 2.00` | `3.95 / 3.65` | **`+7.91`** (`[+6.61, +11.96]`) | `+54.76%` (`[+25.80%, +67.73%]`) | `21.76 / 22.12` | `0` |
| `10,000` | `3,038,981` | `189.27 / 194.41` | `16.52 / 16.50` | `24.37 / 25.12` | **`+11.59`** (`[+4.53, +16.70]`) | `+34.22%` (`[+11.40%, +51.31%]`) | `122.0 / 127.0` | `0` |
| `50,000` | `15,283,784` | `1489.19 / 1495.69` | `112.33 / 111.90` | `145.65 / 140.74` | **`+18.02`** (`[-13.58, +40.57]`) | `+8.92%` (`[-6.19%, +22.76%]`) | `540.2 / 555.0` | `0` |

- **Official threshold checks (16 balanced pairs each):** `500`-record cold `+2.94 ms` (`+8.14%`, limit `10%`) **PASS**; `10,000`-record warm p95 `-0.19 ms` (`-2.10%`, limit `5%`) **PASS**.
- **Write overhead disclosure:** Persisting and `fsync`ing `memory_store.json.write-intent.json` before `.tmp` adds a fixed `~8–12 ms` per write at `100–10,000` memories (confidence intervals above zero); at `50,000` memories the `+18.02 ms` delta overlaps zero (`[-13.58, +40.57] ms`). This durability cost eliminates `EIO`+`ENOSPC` rejected-write resurrection.
- **50k RSS & cold query (pre-existing, not a regression):** Post-GC `heapUsed` (`155.17` vs `155.18 MB`), `external` (`60.41` vs `60.41 MB`), and inverted-index structure (`50,000` docs, `50,918` terms, `997,750` postings) are identical to `v1.10.0-preview.2`.

---

## Upgrade & Compatibility

- Tested upgrade path: `1.9.1`, `1.10.0-preview.1`, and `1.10.0-preview.2` → `1.10.0` (all `published task ledger` fixtures passed).
- Storage stays `.hypersabmemory/memory_store.json` + `.hypersabmemory/tasks.json` (`schemaVersion: 1`) + `tasks-coordinator.sqlite` / `tasks-journal.sqlite`. Stop concurrent writers before upgrading.
- **Breaking behavior note for cooperative swarm callers:** Cross-instance or post-restart generation-less `releaseFile()` calls now fail with `generation-required` instead of silently adopting newer ownership; explicitly generation-bound renewals fail when the original lock no longer exists.
- **Live AI benchmarks:** No new live AI or paid-API benchmarks were run for `v1.10.0` (historical `v1.7.0`/`v1.8.0` Codex results remain clearly scoped in `README.md`).

---

## Known Boundaries

See [`docs/KNOWN_LIMITATIONS.md`](KNOWN_LIMITATIONS.md). In particular: software-only fault injection cannot certify physical hardware power-loss durability, cooperative file locks cannot block external tools that ignore the protocol, and semantic decision validation remains out of scope.
