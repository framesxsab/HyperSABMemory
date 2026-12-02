# HyperSABMemory — Ordinary Memory Lifecycle Integrity & Persistence Protocol

Status: **Remediated in successor maintenance branches (`maintenance/v1.5-memory-integrity-r2` and `maintenance/memory-lifecycle-integrity-r2`) following independent Windows persistence review of frozen candidates `83955889ddfdf1b29fbd802ac05cd9cd3956b57e` and `e7abf16929e5d5a02b23b03e7d9301452d444b93`.**

## 1. Confirmed Defects Remediated

1. **Forgotten-memory backup-recovery resurrection (`v1.5.0`)**:
   - Unprotected fallback from unreadable `memory_store.json` to `.tmp` or stale `.bak` allowed previously `forget()`-ten or `supersede()`-d records to reappear as `active` and be permanently republished on the next ordinary write.
2. **Stale-lock eviction race (`src/memory/fileLock.ts`)**:
   - Automatic dead-PID lock eviction used uncoordinated `unlinkSync(lockPath)`. A contender that observed a dead PID could pause before `unlinkSync`, let a second contender acquire a live lock, and then unlink the live owner's lock — admitting two concurrent writers.
3. **Short-write journal acknowledgement (`src/memory/sqliteStore.ts`)**:
   - `fs.writeSync(fd, lines, undefined, 'utf-8')` ignored the returned byte count. A 12-byte short write could succeed without throwing, acknowledging `forget()` while leaving only a truncated fragment on disk.
4. **Post-rename, pre-journal supersession crash window (`src/memory/sqliteStore.ts`)**:
   - `supersede()` and `setAndSupersede()` had no pending transaction marker before replacing `memory_store.json`. A crash (`SIGKILL`) between primary replacement and tombstone journal sync left `.bak` stale with no journal record; if primary later became unreadable, recovery resurrected the superseded record from `.bak`.
5. **Compatibility test control provenance (`tests/memoryLifecycleIntegrity.test.ts`)**:
   - Replaced local-checkout path lookup and `it.skipIf(...)` with exact digest-verified `hypersabmemory@1.5.0` published npm tarball verification.

---

## 2. Writer-Lock Correctness & Explicit Stale-Lock Recovery (`src/memory/fileLock.ts`)

- **Exclusive acquisition & ownership identity**:
  - Locks are acquired via `O_CREAT | O_EXCL` (`fs.openSync(lockPath, 'wx')`), writing a complete byte-counted, `fsyncSync`-flushed JSON sentinel `{ pid, token, acquiredAt, hostname }` where `token` is a per-acquisition UUID (`crypto.randomUUID()`).
- **Ownership-verified release**:
  - `releaseFileLock(lockPath, leaseOrToken)` inspects the on-disk sentinel and only unlinks `lockPath` when `sentinel.pid === process.pid` and `sentinel.token` matches the caller's lease token. A contender or stale handle never unlinks a subsequently acquired live owner's lock.
- **Fail-closed stale-lock handling**:
  - Automatic uncoordinated stale-lock eviction is **disabled** in `acquireFileLock()`, `acquireFileLockAsync()`, and `withFileLock()`. Passing legacy `allowUnsafeEviction = true` throws `LockRecoveryError('LOCK_UNSAFE_EVICTION_DISABLED')`.
  - When a dead owner PID or corrupt sentinel blocks acquisition until timeout, acquisition throws `LockAcquireError` (`reason: 'stale_dead_owner' | 'stale_corrupt_sentinel'`) with observed sentinel details and explicit operator recovery guidance.
- **Explicit operator recovery procedure**:
  1. Stop **all** HyperSABMemory writers, CLI commands, watchers, and IDE MCP servers sharing the workspace.
  2. Inspect the lock with `inspectFileLock(lockPath)` to confirm no live writer PID owns it.
  3. Run explicit recovery:
     - Dead PID sentinel: `recoverStaleFileLock(lockPath, { allWritersStopped: true, expectedPid, expectedToken })` (refuses unless `allWritersStopped === true`, refuses live owners with `LOCK_OWNER_ALIVE`, refuses identity mismatches with `LOCK_IDENTITY_MISMATCH`).
     - Corrupt sentinel: `recoverStaleFileLock(lockPath, { allWritersStopped: true, allowCorrupt: true })` (refuses unless both flags are explicitly true).
  4. Restart writers only after recovery completes.

---

## 3. Complete Byte-Counted Journal Writes (`src/memory/sqliteStore.ts`)

All durable invalidations are appended to `memory_store.json.tombstones.ndjson` (preserving `memory_store.json` as a standard JSON array of `MemoryRecord` objects):

- **Byte-counted write loop (`writeBufferCompletely`)**:
  - Serializes entries to UTF-8 `Buffer` and loops `fs.writeSync(fd, buffer, offset, remaining)` using **byte counts** (never JS string character counts) until `offset === buffer.length`.
  - Retries `EINTR` up to bounded attempts; continues partial writes; rejects negative/out-of-range byte counts and repeated zero-byte writes (`ShortWriteError`).
  - Verifies on-disk byte size via `fs.fstatSync(fd).size >= baseByteLength + payloadBuf.length` before calling `fs.fsyncSync(fd)`.
- **Partial-tail recovery preserving earlier entries**:
  - Before appending, interior newline-terminated lines are validated fail-closed (`TOMBSTONE_JOURNAL_CORRUPT` on any malformed interior line).
  - If an earlier crash left an incomplete unterminated trailing fragment, only that trailing fragment is truncated cleanly to `lastNl + 1` (`ftruncateSync` + `fsyncSync`), preserving all earlier acknowledged entries byte-for-byte.
  - If a new write fails mid-append before all bytes land, best-effort rollback truncates back to `baseByteLength` (`ftruncateSync` + `fsyncSync`).
- **Definite failure vs. uncertain persistence outcomes**:
  - `MemoryStoreIntegrityError` carries `outcome: 'definite_failure' | 'uncertain'`:
    - `TOMBSTONE_JOURNAL_WRITE_FAILED` (`outcome: 'definite_failure'`): `openSync` failure, zero-byte stall, partial write / append exception confirmed below expected byte length. `forget()` is **never** acknowledged.
    - `TOMBSTONE_JOURNAL_SYNC_UNCERTAIN` (`outcome: 'uncertain'`): all entry bytes were written to the OS (or final byte count cannot be disproved) and `fsyncSync()` or `closeSync()` failed. Written bytes are **not** truncated away, and `forget()` is **never** acknowledged as cleanly persisted.
- **Terminal forgetting invariant**:
  - `forget()` remains strictly **journal-first**: complete byte-counted journal append + `fsyncSync` must succeed before updating primary or returning.
  - `'forgotten'` always takes precedence over `'superseded'` and cannot be downgraded.

---

## 4. Recoverable Supersession Protocol (`supersede()` & `setAndSupersede()`)

When superseding one or more active records under the exclusive writer lock:

1. **Resolve any prior pending transaction** (`resolvePendingTransactionUnderLock()`).
2. **Load authoritative store & reconcile any unjournaled tombstones** already in primary.
3. **Persist bounded pending transaction marker** (`memory_store.json.pending.json`, hard cap 1 MiB, written via `writeAtomicText` with `writeBufferCompletely` + `fsyncSync` + `renameSync`):
   ```json
   {
     "schemaVersion": 1,
     "txId": "<uuid>",
     "operation": "supersede | setAndSupersede",
     "createdAt": "<iso8601>",
     "beforePrimarySha256": "<64-hex sha256 or ABSENT>",
     "afterPrimarySha256": "<64-hex sha256>",
     "tombstones": [{ "id": "...", "status": "superseded", "invalidAt": "...", "supersededBy": "..." }]
   }
   ```
4. **Replace authoritative primary** (`memory_store.json`) via `writeAtomicText` (`writeBufferCompletely` + `fsyncSync` + `renameSync`).
   - If primary replacement fails and authoritative primary still matches `beforePrimarySha256`, the pending marker is cleared cleanly without invalidating the old record.
5. **Append and `fsyncSync` all required tombstones** into `memory_store.json.tombstones.ndjson`.
   - If journal append/sync fails, stale `.bak` is removed best-effort and the pending marker **remains on disk**.
6. **Refresh `memory_store.json.bak`** best-effort (on failure, warns and removes stale `.bak`; if both copy and cleanup fail with e.g. `EPERM`, the synced tombstone journal still protects against stale `.bak` resurrection).
7. **Clear `memory_store.json.pending.json`** only after complete required journal entries are synchronized.

### Recovery State Transitions (When `memory_store.json.pending.json` Exists)

| Observed State on Recovery | Reader Behavior | Locked Writer Recovery |
| :--- | :--- | :--- |
| Marker unreadable or schema-invalid / >1 MiB | **Fail closed** (`PENDING_TRANSACTION_UNREADABLE` / `PENDING_TRANSACTION_CORRUPT`) | **Fail closed**; marker untouched |
| Authoritative primary unreadable / corrupt / missing (`!= ABSENT`) | **Fail closed** (`PENDING_TRANSACTION_PRIMARY_UNREADABLE`); **never** falls back to `.tmp` or `.bak` | **Fail closed**; marker untouched |
| Primary matches `beforePrimarySha256` (uncommitted) | Loads authoritative primary + existing journal; old record remains `active` | Removes orphaned `.tmp`, clears marker without writing superseded tombstones |
| Primary matches `afterPrimarySha256` (committed) | Loads authoritative primary + existing journal + marker tombstones | Reconciles missing marker tombstones into journal (`fsyncSync`), refreshes `.bak`, then clears marker |
| Primary matches neither `beforePrimarySha256` nor `afterPrimarySha256` | **Fail closed** (`PENDING_TRANSACTION_STATE_AMBIGUOUS`) | **Fail closed**; marker untouched |

---

## 5. Exact Published `hypersabmemory@1.5.0` Compatibility & Provenance

- **Artifact provenance** (cross-checked against `docs/acceptance/v1.5.0-acceptance.json`):
  - Package: `hypersabmemory@1.5.0`
  - Immutable tarball URL: `https://registry.npmjs.org/hypersabmemory/-/hypersabmemory-1.5.0.tgz`
  - Expected SHA-256: `02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0`
  - Expected npm SRI: `sha512-2mB52md/X2shstlzNlWT96nt4UchaLyL5y20xHGcm4ksyWlNSpd54eJL29yw1r69zSkH8QQNzpZu1EVDXTtEGQ==`
- **Test-environment requirements (`tests/memoryLifecycleIntegrity.test.ts`)**:
  - A local git checkout build is **never** accepted as a substitute.
  - An unavailable or digest-mismatched tarball **fails** the test (never silently skipped or treated as passing).
  - Online environments fetch the immutable `1.5.0` tarball directly from `registry.npmjs.org` and verify both SHA-256 and SHA-512 SRI before extraction.
  - Offline/air-gapped environments must supply the pre-fetched verified tarball via `HYPERSABMEMORY_V150_TARBALL=/path/to/hypersabmemory-1.5.0.tgz`.

---

## 6. Mixed-Version Limitations, Upgrade Guidance & Guarantee Boundaries

| Scenario | Patched Reader / Writer | Published `v1.5.0` Client |
| :--- | :--- | :--- |
| Normal `remember` / `forget` | Reads/writes `memory_store.json`, `.tombstones.ndjson`, `.pending.json` | Reads/writes `memory_store.json` only (ignores journal & pending marker) |
| Stale `.bak` recovered & republished by `v1.5.0` | **Suppressed on read** via `.tombstones.ndjson`; re-tombstoned on next patched write | **Resurrected and exposed as `active` in `v1.5.0` reads** |
| Legacy `v1.5.0` writes concurrently during pending supersession | Next patched load/write detects digest mismatch (`PENDING_TRANSACTION_STATE_AMBIGUOUS`) and fails closed | Unaware of `.pending.json` |

- **Upgrade-all-writers guidance**: Upgrade **all** agents, CLI installations, and IDE MCP configurations (`codex mcp`, `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`) sharing `.hypersabmemory/` together. Mixed-writer operation with legacy `v1.5.0` writers is unsupported.
- **No retroactive recovery of lost pre-upgrade invalidation history**: This patch cannot retroactively identify or re-suppress previously forgotten records whose invalidation history was already lost or overwritten before upgrading.
- **Not secure physical deletion**: Tombstoning enforces logical invalidation and prevents backup-recovery resurrection within HyperSABMemory's store lifecycle; it is **not** secure physical deletion or cryptographic erasure of stored information (prior text may still exist in pre-existing files, backups, git history, or disk blocks).
- **Process-crash safety vs. power-loss durability**:
  - **Process-crash safe**: Exclusive fail-closed file locks, byte-counted writes with `fsyncSync` on lock sentinel, `.pending.json.tmp`, `memory_store.json.tmp`, and `.tombstones.ndjson`, atomic temp-to-target `renameSync`, and deterministic pending-marker recovery protect against abrupt process termination (`SIGKILL`) and write/sync exceptions.
  - **Power-loss limitations**: Portable Node.js on Windows NTFS / POSIX does not perform parent-directory `fsync` around `renameSync` / `unlinkSync`, and `.bak` uses best-effort `copyFileSync`. Unplanned OS/hardware power loss during directory metadata updates can still require manual store inspection.
- **No protection against total external rollback/deletion**: If an external actor deletes or rolls back **all** persistence files together (`memory_store.json`, `.tombstones.ndjson`, and `.pending.json`), HyperSABMemory has no out-of-band authority to reconstruct deleted invalidation history.
