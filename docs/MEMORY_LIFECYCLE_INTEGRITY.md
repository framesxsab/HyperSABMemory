# HyperSABMemory — Ordinary Memory Lifecycle Integrity & Persistence Protocol

Status: **R7 legacy projection closure finalized on isolated maintenance branches (`maintenance/v1.5-memory-integrity-r7` and `maintenance/memory-lifecycle-integrity-r7`) building on frozen R6 baselines (`4a1677239825a68bde0516d6eb4ff9495e21b6b7` / `d679ceb117d7ff2832c0e552cabc9bd54c8accbb`), R5 baselines (`4b17a0379bfa93654df4e11a08c5919b821cfa11` / `67fbf387bf7e80b6049b48f25dc3522fa42669c8`), R4 baselines (`ed734c08224b89525db62998d81eb83e5a62fee7` / `46a5d8f2041be55e377b2cd33fee436718e4faa2`), R3 baselines (`192c0dbfd0d2e6ab56441c23da804f84ebaaf796` / `94c5ea5fc954e528fc788ac3c477ed6a71a5f27f`), R2 baselines (`a3c889f35f2acd219f11f58ea24462c7225114df` / `aeb3d07801ee16ffa5907e0895fce723b7174d81`), and R1 candidates (`83955889ddfdf1b29fbd802ac05cd9cd3956b57e` / `e7abf16929e5d5a02b23b03e7d9301452d444b93`).**

## 1. Confirmed Defects Remediated (R1 -> R2 -> R3 -> R4 -> R5 -> R6 -> R7)

1. **Forgotten-memory backup-recovery resurrection (`v1.5.0`)**:
   - Unprotected fallback from unreadable `memory_store.json` to `.tmp` or stale `.bak` allowed previously `forget()`-ten or `supersede()`-d records to reappear as `active` and be permanently republished on the next ordinary write.
2. **Stale-lock eviction race (`src/memory/fileLock.ts`, R2)**:
   - Automatic dead-PID lock eviction used uncoordinated `unlinkSync(lockPath)`. A contender that observed a dead PID could pause before `unlinkSync`, let a second contender acquire a live lock, and then unlink the live owner's lock — admitting two concurrent writers.
3. **Short-write journal acknowledgement (`src/memory/sqliteStore.ts`, R2)**:
   - `fs.writeSync` ignored the returned byte count. A 12-byte short write could succeed without throwing, acknowledging `forget()` while leaving only a truncated fragment on disk.
4. **Post-rename, pre-journal supersession crash window (`src/memory/sqliteStore.ts`, R2)**:
   - `supersede()` and `setAndSupersede()` had no pending transaction marker before replacing `memory_store.json`. A crash (`SIGKILL`) between primary replacement and tombstone journal sync left `.bak` stale with no journal record; if primary later became unreadable, recovery resurrected the superseded record from `.bak`.
5. **Compatibility test control provenance (`tests/memoryLifecycleIntegrity.test.ts`, R2)**:
   - Replaced local-checkout path lookup and `it.skipIf(...)` with exact digest-verified `hypersabmemory@1.5.0` published npm tarball verification.
6. **Consistent reader recovery on fallback (`src/memory/sqliteStore.ts`, R3 Fix 1 -> unified in R4)**:
   - An in-flight reader that observed `ENOENT` on `memory_store.json.pending.json` before pausing could later fall back to stale `.bak` after a crashed supersession.
7. **Journal synchronization before marker removal (`src/memory/sqliteStore.ts`, R3 Fix 2)**:
   - Recovery of a committed pending marker after a pre-`fsyncSync` crash could observe the complete entry in OS page cache (`missing.length === 0`) and clear `pending.json` without issuing `fsyncSync`. Recovery now explicitly opens `memory_store.json.tombstones.ndjson` (`'r+'`) and executes `fsyncSync` before clearing `pending.json` even when no new entries need appending, retaining the marker if synchronization fails.
8. **Accurate uncertain-commit reporting (`src/memory/sqliteStore.ts`, R3 Fix 3)**:
   - A journal-open failure (`EPERM`) after primary replacement previously reported `outcome: 'definite_failure'` even though `memory_store.json` already showed the replacement. Every exception path after primary replacement now reports `outcome: 'uncertain'`, retains `memory_store.json.pending.json`, preserves the original `cause`, attaches `operation` and `txId`, and includes authoritative `recoveryGuidance`.
9. **Multi-file healthy-primary read anomalies (`src/memory/sqliteStore.ts`, R4)**:
   - R3 consistency verification confirmed three concurrent read anomalies on the unlocked healthy-primary read path because `pending.json`, `memory_store.json`, and `.tombstones.ndjson` were sampled separately without mutual exclusion:
     1. **Torn cold and warm-cache supersession snapshots**: reading pre-op primary (`old`) and post-op journal (`old -> superseded-by:replacement`) produced `active: []` with a dangling replacement tag.
     2. **Phantom-empty snapshots across `set('y')` + `forget('x')`**: reading pre-op primary (`x`) and post-op journal (`x -> forgotten`) produced `active: []` even though `y` was already active before `x` was forgotten.
     3. **False `PENDING_TRANSACTION_STATE_AMBIGUOUS` errors**: reading a newly created `pending.json` after a concurrent supersession finished and rotated primary caused a healthy concurrent reader to fail with an ambiguous transaction error.
   - **R4 Remediation**: Authoritative reads and writes now execute through a single unified locked `loadStore()` path under the existing exclusive file lock (`memory_store.json.lock`), retaining `fsyncSync` on the lock sentinel, with no unlocked double-read or optimistic read bypasses.
10. **Stale `saveStore()` overwrite (`src/memory/sqliteStore.ts`, R5 Fix 1)**:
   - An already-initialized `SqliteStore` instance skipped `loadStore()` inside `saveStore()`, overwriting newer acknowledged writes from another instance with stale cached `memoryMap` state. `saveStore()` now unconditionally reloads authoritative state (pending marker, primary/fallback, and durable tombstones) under the exclusive lock before reconciling tombstones and persisting.
11. **CLI `handoff` & production caller boundary bypasses (`src/cli/cliUtils.ts`, `src/cli/index.ts`, `src/cli/doctor.ts`, `src/mcp/taskTools.ts`, R5 Fix 2 & Boundary Audit)**:
   - `cliUtils.readStoreRecords()` previously read raw `memory_store.json` directly without locking, ignored `.tombstones.ndjson` and `.pending.json`, and swallowed errors as `[]` for `handoff`, `status`, and `doctor`; `taskTools.ts` also skipped authoritative reads when primary and `.bak` were absent even if `.tmp`, `.tombstones.ndjson`, `.pending.json`, or `.lock` existed.
   - All production memory callers now route through authoritative locked `TemporalMemoryEngine` / `SqliteStore` APIs (`getAll()`, `getActive()`, `inspectHealth()`, `hasMemoryStoreArtifacts()`), exiting non-zero without misleading stdout on CLI integrity/lock errors (`handoff`, `status`, `init`, `inject`, `doctor`, `list`, `forget`).
   - Automated architectural regression guard (`tests/persistenceBoundaryGuard.test.ts`) fails the test suite if any new unauthorized `src/` file directly accesses `memory_store.json*` persistence files or invokes `saveStore()`.
12. **Unreadable storage misclassified as empty store (`src/memory/sqliteStore.ts`, `src/cli/memoryCommands.ts`, R6 Fix 1)**:
   - Previously, malformed `memory_store.json` without a readable fallback fell through `loadStoreLocked()` and initialized cleanly as `[]`, causing `status` to report `0` active records, `handoff` to exit `0`, and `init` to overwrite the user's corrupt file.
   - `loadStoreLocked()` now explicitly classifies storage under the exclusive lock into `uninitialized`, `valid_primary` (including valid `[]`), `recoverable_fallback` (`.tmp`/`.bak` with durable tombstone filtering), `pending_transaction`, or `unreadable_or_corrupt` (`MemoryStoreIntegrityError('MEMORY_STORE_UNREADABLE')`), preserving original bytes untouched across all public read/mutation methods, CLI (`remember`, `list`, `forget`, `init`, `status`, `handoff`, `doctor`, `inject`, `setup`), MCP tools/resources, and Dashboard HTTP (`503`).
   - Valid journal-only states and post-recovery lock-only states remain cleanly classified (`uninitialized`), never mislabeled as corrupt.
13. **Non-authoritative generated `Memory.md` projection in `memory-log` (`src/memory/temporalMemory.ts`, `src/mcp/server.ts`, `src/harness/universalAdapters.ts`, R6 Fix 2)**:
   - If syncing the generated `## Persistent Memory Index` in `Memory.md` failed (`EACCES`/`EPERM`), `forget()` and supersession stayed acknowledged while `hypersabmemory://memory-log` (and `hypersabmemory_get_context({ activeFile: 'Memory.md' })`) kept returning the stale generated index from disk.
   - `syncToMemoryFile()` now wraps the generated index in `<!-- HYPERSABMEMORY:MEMORY_INDEX:START -->` ... `<!-- HYPERSABMEMORY:MEMORY_INDEX:END -->` (preserving existing `## Persistent Memory Index` structure); `sanitizeMemoryLogProjection()` omits both well-formed bounded blocks and legacy/malformed generated sections conservatively without touching user-authored history or mutating `Memory.md` on disk, directing agents to `hypersabmemory://context-block` for authoritative current memory.
   - Opt-in `inject` output (`UniversalAdaptersEngine`) explicitly labels the embedded block as a point-in-time non-authoritative snapshot that may become outdated after memory mutations.
14. **Legacy unmarked `Memory.md` projection ambiguity, overwrite hazard & unified retrieval sanitization (R7)**:
   - Unmarked legacy `## Persistent Memory Index` sections (e.g., R5 format) cannot be separated safely via line-level or heading-level heuristics: multiline generated entries or embedded headings can survive partial stripping, while overwriting through the next heading can delete authored paragraphs mixed into that section.
   - `analyzeMemoryProjection()` classifies boundaries deterministically without heuristic line/heading reconstruction (`clean`, `single_bounded`, `ambiguous_legacy`, `malformed_or_duplicate`):
     - **Unified read sanitization across ALL agent-facing retrieval surfaces** (`hypersabmemory://memory-log`, `hypersabmemory_get_context({ activeFile: 'Memory.md' })`, `hypersabmemory_query_evidence` / `searchGrounded()`, `hypersabmemory_task_grounded_query`, `hypersabmemory_task_context`, and `findDecisionClaims()` via shared `sanitizeWorkspaceMarkdownSource()`): withholds validated bounded blocks, ambiguous legacy sections (from `## Persistent Memory Index` through EOF or the next explicit marker boundary), and malformed/duplicate spans in full with explicit notices directing agents to `hypersabmemory://context-block`, while keeping `Memory.md` bytes and SHA-256 hashes untouched on disk.
     - **Healthy synchronization** (`syncToMemoryFile()`): rewrites ONLY validated `START`..`END` spans (or appends cleanly to marker-free files without `## Persistent Memory Index`); ambiguous legacy sections and malformed/duplicate markers are preserved byte-for-byte unchanged with a warning and no duplicate section appends.
   - Tracked skills, adapters, harness headers, MCP metadata, CLI messages, `README.md`, and `Rules.md` explicitly state that `Memory.md` holds historical or potentially outdated material, `Context Block` is the authoritative current memory, and injected snapshots are non-authoritative point-in-time copies.

---

## 2. Unified Lock Protocol, Read Permissions & Stale-Lock Recovery (`src/memory/fileLock.ts`, `src/cli/memoryCommands.ts`)

- **Serialized authoritative reads and writes**:
  - Every authoritative memory read (`loadStore(warnWhenMissing, false)`) and every write (`set`, `forget`, `supersede`, `setAndSupersede`, `archiveOld`) acquires `.hypersabmemory/memory_store.json.lock` exclusively via `O_CREAT | O_EXCL` (`fs.openSync(lockPath, 'wx')`), writing a complete byte-counted, `fsyncSync`-flushed JSON sentinel `{ pid, token, acquiredAt, hostname }` (`token = crypto.randomUUID()`).
  - Locked writers pass `holdingLock = true` into `loadStore()` so they never recursively re-acquire the lock.
  - Warm-cache reads (`SqliteStore` instances reused across calls) always acquire the lock and verify primary, pending marker, and journal state; warm caches never bypass consistency checks.
  - High-level callers capture a single coherent snapshot under lock before performing downstream BM25 ranking, compression, formatting, or HTTP serialization (`getContextSnapshot()`, `getDashboardSnapshot()`, `selectQueryRecords()` + `searchGraph()`).
  - **Strict read-only read semantics**: Acquiring the lock for a read never creates, promotes, modifies, repairs, or deletes `memory_store.json`, `.tombstones.ndjson`, `.pending.json`, `.tmp`, or `.bak`.
- **Filesystem permission requirement for reads**:
  - Because authoritative reads create and release `.hypersabmemory/memory_store.json.lock`, **memory reads require filesystem write/create permission in `.hypersabmemory/`** (the directory containing `memory_store.json`).
  - In read-only workspaces (`EACCES`, `EROFS`, `EPERM`), reads fail closed with `MemoryStoreIntegrityError('RECOVERY_LOCK_UNAVAILABLE', { outcome: 'uncertain', operation: 'read', reason: 'permission_denied' })` instead of returning an empty store or serving an unverified unlocked read.
  - Callers propagate integrity and lock failures explicitly rather than converting them to empty success:
    - **CLI** (`hypersabmemory list`, `forget`, `handoff`, `status`, `init`, `inject`, `doctor`): logs the error (`[CODE]`) to `stderr` (with no misleading success output on `stdout`) and exits with non-zero exit code (`1`).
    - **MCP** (`hypersabmemory_query`, `hypersabmemory_get_context`, `hypersabmemory_context_block`, `hypersabmemory_query_evidence`, etc.): returns `isError: true` containing `[<error.code>]` and recovery details.
    - **Dashboard HTTP API** (`/api/status`, `/api/search`, `/api/history`, `/api/context`): returns HTTP `503 Service Unavailable` JSON `{ ok: false, error, code, outcome, reason }` (and never sends HTTP `200` before snapshot reads succeed).
- **Ownership-verified release & fail-closed stale locks**:
  - `releaseFileLock(lockPath, leaseOrToken)` verifies on-disk `sentinel.pid === process.pid` and `sentinel.token === lease.token` before unlinking.
  - Automatic uncoordinated stale-lock eviction remains **disabled**. Dead owner PIDs or corrupt sentinels throw `LockAcquireError` (`reason: 'stale_dead_owner' | 'stale_corrupt_sentinel'`), surfaced by reads as `MemoryStoreIntegrityError('RECOVERY_LOCK_UNAVAILABLE')`.
- **Supported operator stale-lock recovery procedure**:
  1. Stop **all** HyperSABMemory writers **and** readers (CLI commands, watchers, dashboard servers, and IDE MCP servers) accessing the workspace.
  2. Inspect the lock without modifying anything:
     ```bash
     npx hypersabmemory recover-lock --inspect
     ```
     Confirm that no live process owns the lock. `recover-lock` refuses recovery whenever the recorded PID is still alive (`live_owner`).
  3. Recover the stale lock sentinel (use `--expected-pid <pid>` / `--expected-token <token>` when known, or `--allow-corrupt` only if the lock sentinel JSON itself is corrupt):
     ```bash
     npx hypersabmemory recover-lock --all-writers-and-readers-stopped --expected-pid <pid> --expected-token <token>
     ```
     Programmatic callers may invoke `recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedPid, expectedToken })`.
  4. Restart readers and writers only after `recover-lock` succeeds. The next locked write will safely reconcile any remaining `memory_store.json.pending.json`.
  - **NEVER delete persistence files**: `recover-lock` removes **only** `.hypersabmemory/memory_store.json.lock`. Never delete `memory_store.json`, `memory_store.json.tombstones.ndjson`, or `memory_store.json.pending.json` — doing so discards pending transaction state and durable invalidation history.

---

## 3. Complete Byte-Counted Journal Writes & Outcome Classification (`src/memory/sqliteStore.ts`)

- **Byte-counted write loop (`writeBufferCompletely`)**:
  - Encodes NDJSON entries to UTF-8 `Buffer`, loops `fs.writeSync(fd, buffer, offset, remaining)` using **byte counts** (never JS string `.length`), retries `EINTR`, continues partial writes, rejects repeated zero-byte writes (`ShortWriteError`), validates `fs.fstatSync(fd).size >= baseByteLength + payloadBuf.length`, and calls `fs.fsyncSync(fd)`.
- **Partial-tail recovery**:
  - Validates all interior newline-terminated lines fail-closed (`TOMBSTONE_JOURNAL_CORRUPT`).
  - Truncates only incomplete unterminated trailing fragments back to `lastNl + 1` (`ftruncateSync` + `fsyncSync`), preserving earlier acknowledged entries byte-for-byte.
- **Outcome classification (`MemoryStoreIntegrityError.outcome`)**:
  - `definite_failure`: used **only** when neither primary nor a full durable tombstone could have taken effect (e.g. `forget()` journal open/short-write confirmed below expected size, or pending-marker creation before touching primary).
  - `uncertain`: used for **every** failure where state may already be visible or partially durable — including `fsyncSync`/`closeSync` failures, **every** journal open/write/sync/marker-clear failure after primary replacement in `supersede()`/`setAndSupersede()`, primary-write failures after journal sync in `forget()`, and locked read/recovery unavailability (`RECOVERY_LOCK_UNAVAILABLE`). Preserves original `cause`, `txId`, `operation`, and `recoveryGuidance`.

---

## 4. Transaction-Wide State-Transition & Failure-Boundary Checklist

| # | Phase | Reachable Interruption / Error | Reader Visibility | Recovery Outcome |
| :- | :--- | :--- | :--- | :--- |
| 1 | **Lock acquisition** | Contention timeout, dead PID sentinel, corrupt sentinel, read-only directory (`EACCES`/`EROFS`/`EPERM`), or sentinel write failure | All authoritative reads and writes acquire the exclusive lock; failures throw `RECOVERY_LOCK_UNAVAILABLE` (`uncertain`) / `LockAcquireError` and never return empty success | No auto-eviction; dead/corrupt locks require stopping all writers **and** readers + `hypersabmemory recover-lock --all-writers-and-readers-stopped` |
| 2 | **Pending marker persistence** | Fail/kill before rename to `.pending.json`; kill right after rename | Serialized behind writer's lock while writer runs. After crash + lock recovery: intact primary matches `beforePrimarySha256` (`old` active); unreadable primary fails closed (`PENDING_TRANSACTION_PRIMARY_UNREADABLE`) | Before rename: clean `.pending.json.tmp`, `definite_failure`. After rename: resolve against `beforePrimarySha256`, clear marker without writing superseded tombstones |
| 3 | **Primary replacement** | Kill/fail before rename; rename throws with primary at `before`; rename throws with primary at `after`/unreadable; kill right after rename | Serialized behind lock during live write (no torn reads). After crash + lock recovery: intact `before` -> `old` active; intact `after` -> `replacement` active, `old` superseded; unreadable primary -> fail closed (`PENDING_TRANSACTION_PRIMARY_UNREADABLE`), no `.tmp`/`.bak` fallback | Confirmed `before` -> clear marker, rethrow. `after`/unreadable -> retain marker, throw `SUPERSESSION_COMMIT_UNCERTAIN` (`uncertain`); next locked write reconciles if primary intact |
| 4 | **Authoritative read & warm-cache snapshot** | Concurrent `setAndSupersede()`, concurrent `set`+`forget`, warm-cache reuse, concurrent first-store init, or `.tmp`/`.bak` fallback | Unified locked `loadStore()` serializes pending marker + primary + journal + fallback under exclusive lock; warm cache re-verifies under lock; cloned snapshot returned before downstream ranking/compression | Read-only (zero writes/deletes to persistence files); eliminates torn supersession, phantom-empty snapshots, spurious `PENDING_TRANSACTION_STATE_AMBIGUOUS`, and stale `.bak` resurrection |
| 5 | **Journal append** | Open `EPERM`, 12-byte short write, 0-byte stall, `EINTR`, mid-write `ENOSPC`, or `SIGKILL` mid-partial-write | Earlier acknowledged lines preserved; incomplete trailing fragment ignored with warning; corrupt interior line fails closed (`TOMBSTONE_JOURNAL_CORRUPT`) | `forget()`: rollback partial tail, `definite_failure`, never acknowledged. Post-primary supersession: remove stale `.bak` best-effort, retain marker, report `outcome: 'uncertain'` preserving `cause`, `txId`, `operation`, `recoveryGuidance` |
| 6 | **Journal synchronization** | `SIGKILL` after complete write before `fsyncSync`; `fsyncSync`/`closeSync` throws `EIO` | Written entries not truncated away; unreadable primary during pending tx still fails closed | Recovery verifies all required entries AND explicitly opens journal (`'r+'`) and runs `fsyncSync` even when `missing.length === 0`; retains marker and throws `TOMBSTONE_JOURNAL_SYNC_UNCERTAIN` (`uncertain`) if sync fails; idempotent (no duplicate entries) |
| 7 | **Backup refresh** | `.bak` `copyFileSync` and/or `rmSync` fail (`EPERM`) | Primary authoritative; synced journal suppresses tombstoned records even if stale `.bak` remains | Non-fatal warning logged; committed primary + synced journal intact |
| 8 | **Marker removal** | `SIGKILL` before `unlinkSync(.pending.json)`; `unlinkSync` throws non-`ENOENT` | Intact primary matches `afterPrimarySha256`; unreadable primary fails closed | Throws `PENDING_TRANSACTION_CLEAR_UNCERTAIN` (`uncertain`); next locked write verifies journal, issues `fsyncSync`, refreshes `.bak`, clears marker idempotently |
| 9 | **Operation acknowledgement** | Only returned after complete durable commit (`forget`: synced journal + primary; supersession: primary + synced journal + marker removed) | Consistent durable state visible | `forget()` primary failure after journal sync throws `FORGET_PRIMARY_WRITE_UNCERTAIN` (`uncertain`); record stays durably forgotten |
| 10 | **Lock release** | Normal `finally`; `SIGKILL` before release; stale lease calling `releaseFileLock` | Dead lock blocks subsequent readers and writers fail-closed; stale handle cannot unlink live lock | Ownership-verified `{ pid, token }` unlink; dead lock recovered explicitly after stopping all writers and readers |

---

## 5. Exact Published `hypersabmemory@1.5.0` Compatibility & Provenance

- **Artifact provenance** (cross-checked against `docs/acceptance/v1.5.0-acceptance.json`):
  - Package: `hypersabmemory@1.5.0`
  - Immutable tarball URL: `https://registry.npmjs.org/hypersabmemory/-/hypersabmemory-1.5.0.tgz`
  - Expected SHA-256: `02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0`
  - Expected npm SRI: `sha512-2mB52md/X2shstlzNlWT96nt4UchaLyL5y20xHGcm4ksyWlNSpd54eJL29yw1r69zSkH8QQNzpZu1EVDXTtEGQ==`
- **Test-environment requirements (`tests/memoryLifecycleIntegrity.test.ts`)**:
  - Local checkout builds are never accepted as a substitute; unavailable or digest-mismatched artifacts fail rather than pass/skip.
  - Offline environments must set `HYPERSABMEMORY_V150_TARBALL=/path/to/hypersabmemory-1.5.0.tgz`.

---

## 6. Mixed-Version Limitations, Operational Tradeoffs & Guarantee Boundaries

- **Upgrade-all-writers guidance**: Upgrade **all** agents, CLI installations, and IDE MCP configurations sharing `.hypersabmemory/` together. Mixed-writer operation with legacy `v1.5.0` writers is unsupported because `v1.5.0` ignores `.tombstones.ndjson` and `.pending.json`.
- **Read-only workspace behavior**: Authoritative reads require creating `.hypersabmemory/memory_store.json.lock`. Running in a read-only directory fails closed (`RECOVERY_LOCK_UNAVAILABLE`, `reason: 'permission_denied'`) rather than silently degrading consistency or returning empty memory.
- **Ordinary concurrent MCP activity**: Reads and writes serialize cleanly on the lock sentinel with `fsyncSync` retained and default `2000ms` lock acquisition budget; single-snapshot helpers (`getContextSnapshot`, `getDashboardSnapshot`, `selectQueryRecords` + `searchGraph`) keep each MCP tool call to at most one memory lock acquisition.
- **No retroactive recovery of lost pre-upgrade invalidation history**: This patch cannot retroactively identify forgotten records whose invalidation history was already lost before upgrading.
- **Not secure physical deletion**: Tombstoning enforces logical invalidation within HyperSABMemory's store lifecycle; it is **not** secure physical deletion or cryptographic erasure of stored bytes.
- **Process-crash safety vs. power-loss durability**:
  - **Process-crash safe**: Exclusive fail-closed file locks serializing all authoritative reads and writes, byte-counted writes with `fsyncSync` on lock sentinel, `.pending.json.tmp`, `memory_store.json.tmp`, and `.tombstones.ndjson` (including explicit `fsyncSync` during recovery before marker clearance), and atomic temp-to-target renames protect against abrupt process termination (`SIGKILL`) and write/sync exceptions.
  - **Power-loss limitations**: Portable Node.js on Windows NTFS / POSIX does not perform parent-directory `fsync` around `renameSync` / `unlinkSync`, and `.bak` uses best-effort `copyFileSync`. Unplanned OS/hardware power loss during filesystem directory metadata updates can still require manual store inspection.
- **No protection against total external rollback/deletion**: Deleting or rolling back all persistence files together (`memory_store.json`, `.tombstones.ndjson`, and `.pending.json`) removes all local invalidation authority.
