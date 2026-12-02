# HyperSABMemory — Ordinary Memory Lifecycle Integrity & Persistence Protocol

Status: **R3 remediation finalized on isolated maintenance branches (`maintenance/v1.5-memory-integrity-r3` and `maintenance/memory-lifecycle-integrity-r3`) building on accepted R2 baselines (`a3c889f35f2acd219f11f58ea24462c7225114df` / `aeb3d07801ee16ffa5907e0895fce723b7174d81`) and preserving R1 frozen candidates (`83955889ddfdf1b29fbd802ac05cd9cd3956b57e` / `e7abf16929e5d5a02b23b03e7d9301452d444b93`).**

## 1. Confirmed Defects Remediated (R1 -> R2 -> R3)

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
6. **Consistent reader recovery on fallback (`src/memory/sqliteStore.ts`, R3 Fix 1)**:
   - An in-flight reader that observed `ENOENT` on `memory_store.json.pending.json` before pausing could later fall back to stale `.bak` after a crashed supersession. Any `.tmp`/`.bak` fallback now acquires the exclusive writer lock (unless caller already holds it), invalidates cached marker absence, rechecks `pending.json`, authoritative primary, and journal under the lock, and fails closed (`RECOVERY_LOCK_UNAVAILABLE`) if lock ownership cannot safely be acquired.
7. **Journal synchronization before marker removal (`src/memory/sqliteStore.ts`, R3 Fix 2)**:
   - Recovery of a committed pending marker after a pre-`fsyncSync` crash could observe the complete entry in OS page cache (`missing.length === 0`) and clear `pending.json` without issuing `fsyncSync`. Recovery now explicitly opens `memory_store.json.tombstones.ndjson` (`'r+'`) and executes `fsyncSync` before clearing `pending.json` even when no new entries need appending, retaining the marker if synchronization fails.
8. **Accurate uncertain-commit reporting (`src/memory/sqliteStore.ts`, R3 Fix 3)**:
   - A journal-open failure (`EPERM`) after primary replacement previously reported `outcome: 'definite_failure'` even though `memory_store.json` already showed the replacement. Every exception path after primary replacement now reports `outcome: 'uncertain'`, retains `memory_store.json.pending.json`, preserves the original `cause`, attaches `operation` and `txId`, and includes authoritative `recoveryGuidance`.

---

## 2. Writer-Lock Correctness & Explicit Stale-Lock Recovery (`src/memory/fileLock.ts`)

- **Exclusive acquisition & ownership identity**:
  - Locks are acquired via `O_CREAT | O_EXCL` (`fs.openSync(lockPath, 'wx')`), writing a complete byte-counted, `fsyncSync`-flushed JSON sentinel `{ pid, token, acquiredAt, hostname }` where `token` is a per-acquisition UUID (`crypto.randomUUID()`).
- **Ownership-verified release**:
  - `releaseFileLock(lockPath, leaseOrToken)` inspects the on-disk sentinel and only unlinks `lockPath` when `sentinel.pid === process.pid` and `sentinel.token` matches the caller's lease token.
- **Fail-closed stale-lock handling**:
  - Automatic uncoordinated stale-lock eviction is **disabled** in `acquireFileLock()`, `acquireFileLockAsync()`, and `withFileLock()`.
  - Dead owner PIDs or corrupt sentinels throw `LockAcquireError` (`reason: 'stale_dead_owner' | 'stale_corrupt_sentinel'`) with explicit operator recovery guidance.
- **Explicit operator recovery procedure**:
  1. Stop **all** HyperSABMemory writers, CLI commands, watchers, and IDE MCP servers sharing the workspace.
  2. Inspect the lock with `inspectFileLock(lockPath)` to confirm no live writer PID owns it.
  3. Run `recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedPid, expectedToken })` (or `{ allWritersStopped: true, allowCorrupt: true }` for corrupt sentinels).
  4. Restart writers only after recovery completes.

---

## 3. Complete Byte-Counted Journal Writes & Outcome Classification (`src/memory/sqliteStore.ts`)

- **Byte-counted write loop (`writeBufferCompletely`)**:
  - Encodes NDJSON entries to UTF-8 `Buffer`, loops `fs.writeSync(fd, buffer, offset, remaining)` using **byte counts** (never JS string `.length`), retries `EINTR`, continues partial writes, rejects repeated zero-byte writes (`ShortWriteError`), validates `fs.fstatSync(fd).size >= baseByteLength + payloadBuf.length`, and calls `fs.fsyncSync(fd)`.
- **Partial-tail recovery**:
  - Validates all interior newline-terminated lines fail-closed (`TOMBSTONE_JOURNAL_CORRUPT`).
  - Truncates only incomplete unterminated trailing fragments back to `lastNl + 1` (`ftruncateSync` + `fsyncSync`), preserving earlier acknowledged entries byte-for-byte.
- **Outcome classification (`MemoryStoreIntegrityError.outcome`)**:
  - `definite_failure`: used **only** when neither primary nor a full durable tombstone could have taken effect (e.g. `forget()` journal open/short-write confirmed below expected size, or pending-marker creation before touching primary).
  - `uncertain`: used for **every** failure where state may already be visible or partially durable — including `fsyncSync`/`closeSync` failures, **every** journal open/write/sync/marker-clear failure after primary replacement in `supersede()`/`setAndSupersede()`, primary-write failures after journal sync in `forget()`, and locked fallback unavailability (`RECOVERY_LOCK_UNAVAILABLE`). Preserves original `cause`, `txId`, `operation`, and `recoveryGuidance`.

---

## 4. Transaction-Wide State-Transition & Failure-Boundary Checklist

| # | Phase | Reachable Interruption / Error | Reader Visibility | Recovery Outcome |
| :- | :--- | :--- | :--- | :--- |
| 1 | **Lock acquisition** | Contention timeout, dead PID sentinel, corrupt sentinel, or sentinel write failure | Healthy primary reads stay unlocked; fallback readers fail closed (`RECOVERY_LOCK_UNAVAILABLE`) | No auto-eviction; dead/corrupt locks require stopping all writers + `recoverStaleFileLock({ allWritersStopped: true })` |
| 2 | **Pending marker persistence** | Fail/kill before rename to `.pending.json`; kill right after rename | Before rename: pre-op primary (`old` active). After rename: intact primary matches `beforePrimarySha256` (`old` active); unreadable primary fails closed (`PENDING_TRANSACTION_PRIMARY_UNREADABLE`) | Before rename: clean `.pending.json.tmp`, `definite_failure`. After rename: resolve against `beforePrimarySha256`, clear marker without writing superseded tombstones |
| 3 | **Primary replacement** | Kill/fail before rename; rename throws with primary at `before`; rename throws with primary at `after`/unreadable; kill right after rename | Intact `before` -> `old` active; intact `after` -> `replacement` active, `old` superseded; unreadable primary -> fail closed (`PENDING_TRANSACTION_PRIMARY_UNREADABLE`), no `.tmp`/`.bak` fallback | Confirmed `before` -> clear marker, rethrow. `after`/unreadable -> retain marker, throw `SUPERSESSION_COMMIT_UNCERTAIN` (`uncertain`); next locked recovery reconciles if primary intact |
| 4 | **Reader visibility** | Unlocked healthy read; paused reader observed `pending.json` `ENOENT` then primary corrupted; warm `.bak` cache | Healthy primary: fast unlocked read. Any `.tmp`/`.bak` fallback acquires exclusive writer lock (no recursion if already held), invalidates cache, rechecks `pending.json` + primary + journal under lock; fails closed (`RECOVERY_LOCK_UNAVAILABLE` / `PENDING_TRANSACTION_PRIMARY_UNREADABLE`) if unsafe | Read-only; never resurrects stale active records via cached marker absence or cached `.bak` |
| 5 | **Journal append** | Open `EPERM`, 12-byte short write, 0-byte stall, `EINTR`, mid-write `ENOSPC`, or `SIGKILL` mid-partial-write | Earlier acknowledged lines preserved; incomplete trailing fragment ignored with warning; corrupt interior line fails closed (`TOMBSTONE_JOURNAL_CORRUPT`) | `forget()`: rollback partial tail, `definite_failure`, never acknowledged. Post-primary supersession: remove stale `.bak` best-effort, retain marker, report `outcome: 'uncertain'` preserving `cause`, `txId`, `operation`, `recoveryGuidance` |
| 6 | **Journal synchronization** | `SIGKILL` after complete write before `fsyncSync`; `fsyncSync`/`closeSync` throws `EIO` | Written entries not truncated away; unreadable primary during pending tx still fails closed | Recovery verifies all required entries AND explicitly opens journal (`'r+'`) and runs `fsyncSync` even when `missing.length === 0`; retains marker and throws `TOMBSTONE_JOURNAL_SYNC_UNCERTAIN` (`uncertain`) if sync fails; idempotent (no duplicate entries) |
| 7 | **Backup refresh** | `.bak` `copyFileSync` and/or `rmSync` fail (`EPERM`) | Primary authoritative; synced journal suppresses tombstoned records even if stale `.bak` remains | Non-fatal warning logged; committed primary + synced journal intact |
| 8 | **Marker removal** | `SIGKILL` before `unlinkSync(.pending.json)`; `unlinkSync` throws non-`ENOENT` | Intact primary matches `afterPrimarySha256`; unreadable primary fails closed | Throws `PENDING_TRANSACTION_CLEAR_UNCERTAIN` (`uncertain`); next locked write verifies journal, issues `fsyncSync`, refreshes `.bak`, clears marker idempotently |
| 9 | **Operation acknowledgement** | Only returned after complete durable commit (`forget`: synced journal + primary; supersession: primary + synced journal + marker removed) | Consistent durable state visible | `forget()` primary failure after journal sync throws `FORGET_PRIMARY_WRITE_UNCERTAIN` (`uncertain`); record stays durably forgotten |
| 10 | **Lock release** | Normal `finally`; `SIGKILL` before release; stale lease calling `releaseFileLock` | Dead lock blocks writers and fallback readers fail-closed; stale handle cannot unlink live lock | Ownership-verified `{ pid, token }` unlink; dead lock recovered explicitly after stopping all writers |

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

## 6. Mixed-Version Limitations, Upgrade Guidance & Guarantee Boundaries

- **Upgrade-all-writers guidance**: Upgrade **all** agents, CLI installations, and IDE MCP configurations sharing `.hypersabmemory/` together. Mixed-writer operation with legacy `v1.5.0` writers is unsupported because `v1.5.0` ignores `.tombstones.ndjson` and `.pending.json`.
- **No retroactive recovery of lost pre-upgrade invalidation history**: This patch cannot retroactively identify forgotten records whose invalidation history was already lost before upgrading.
- **Not secure physical deletion**: Tombstoning enforces logical invalidation within HyperSABMemory's store lifecycle; it is **not** secure physical deletion or cryptographic erasure of stored bytes.
- **Process-crash safety vs. power-loss durability**:
  - **Process-crash safe**: Exclusive fail-closed file locks, locked fallback recovery re-verification, byte-counted writes with `fsyncSync` on lock sentinel, `.pending.json.tmp`, `memory_store.json.tmp`, and `.tombstones.ndjson` (including explicit `fsyncSync` during recovery before marker clearance), and atomic temp-to-target renames protect against abrupt process termination (`SIGKILL`) and write/sync exceptions.
  - **Power-loss limitations**: Portable Node.js on Windows NTFS / POSIX does not perform parent-directory `fsync` around `renameSync` / `unlinkSync`, and `.bak` uses best-effort `copyFileSync`. Unplanned OS/hardware power loss during filesystem directory metadata updates can still require manual store inspection.
- **No protection against total external rollback/deletion**: Deleting or rolling back all persistence files together (`memory_store.json`, `.tombstones.ndjson`, and `.pending.json`) removes all local invalidation authority.
