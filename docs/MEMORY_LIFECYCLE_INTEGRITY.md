# HyperSABMemory — Ordinary Memory Lifecycle Integrity

Status: **Core defect confirmed (`v1.5.0` and `a8f0110`); crash-consistent remediation finalized on `maintenance/memory-lifecycle-integrity` and backported to `maintenance/v1.5-memory-integrity`**

## 1. Confirmed Failure Modes (Ordinary Temporal Memory)

Inspection and reproduction confirm that backup-recovery resurrection is a **core-product defect affecting ordinary `SqliteStore` / `TemporalMemoryEngine` records** (`memory_store.json`), not merely experimental cross-task lessons:
1. **Unprotected `.bak` / `.tmp` fallback**: `SqliteStore.loadStore()` falls back from unreadable `memory_store.json` to `.tmp` and `.bak` without a durable invalidation log.
2. **Non-atomic / non-fatal `.bak` mirror copy**: `SqliteStore.writeRecords()` copied `memory_store.json` to `.bak` via `fs.copyFileSync` inside a silent `catch {}`. If mirror copy failed, a crash occurred between `renameSync` and `copyFileSync`, or a pre-forget `.bak` was restored, `.bak` retained `status: "active"` for `forget()`-ten and `supersede()`-d records.
3. **Permanent republication on next write**: Any subsequent `remember()` wrote the recovered `active` record back into `memory_store.json` and `.bak`, erasing the prior tombstone.

### Exact Reproduction (`v1.5.0` @ `4d9b49e` and `a8f0110`)
1. `node <v150> remember -c decision "SECRET_TOKEN_123 must never be used"` -> `mem_1796143316896_ya018`.
2. Snapshot `memory_store.json`; run `node <v150> forget mem_1796143316896_ya018`.
3. Restore snapshot to `memory_store.json.bak` and corrupt `memory_store.json` (`{corrupt`).
4. Both `v150` and `a8f0110` return `SECRET_TOKEN_123` on `list --query`, and `v150 remember` permanently rewrites `status: "active"` into `memory_store.json`.

---

## 2. Crash-Consistent Write Ordering & Journal Integrity

Implemented in `src/memory/sqliteStore.ts` using append-only `memory_store.json.tombstones.ndjson` (preserving `memory_store.json` as a 2-space-indented JSON array and never deleting tombstones):

- **`forget(id)` (journal-first)**:
  1. Reconcile any unjournaled primary tombstones under `memory_store.json.lock`.
  2. Append `{ id, status: "forgotten", invalidAt }` to `memory_store.json.tombstones.ndjson` and `fsyncSync`.
  3. Atomically replace `memory_store.json` (`writePrimary`), then `updateBackup` (or `removeStaleBackup` on copy error).
  - *Failure behavior*: If primary replacement fails, the record remains durably `forgotten` via the journal (terminal forgetting; fail-closed).
- **`supersede()` & `setAndSupersede()` (primary-first)**:
  1. Reconcile any unjournaled primary tombstones under lock.
  2. Atomically replace `memory_store.json` (`writePrimary`) with both the replacement record and `superseded` old record.
  3. Append `{ id, status: "superseded", invalidAt, supersededBy }` to the journal and `fsyncSync`.
  4. Update `.bak` last (`updateBackup`).
  - *Failure behavior*:
    - If step 2 (`writePrimary`) fails, the journal is **not** written, so the previous record is never silently invalidated without its replacement.
    - If step 3 (journal append) fails, `SqliteStore` removes stale `.bak` (`removeStaleBackup()`), throws `MemoryStoreIntegrityError('TOMBSTONE_JOURNAL_WRITE_FAILED')`, and auto-heals the missing journal entry from `memory_store.json` on the next locked write (`reconcileTombstonesUnderLock`).
- **Fail-closed journal integrity**:
  - Unreadable journal (any error other than `ENOENT`) -> throws `MemoryStoreIntegrityError('TOMBSTONE_JOURNAL_UNREADABLE')`.
  - Malformed **interior** newline-terminated entry -> throws `MemoryStoreIntegrityError('TOMBSTONE_JOURNAL_CORRUPT')` (never falls back to `.bak` or empty store).
  - Truncated **final** unterminated line -> warned and ignored on read; truncated cleanly to the last `\n` before the next append.
  - Terminal forgetting -> `'forgotten'` always wins over `'superseded'` and cannot be downgraded.

### Process-Crash Guarantees vs. Power-Loss Limitations
- **Guaranteed (process crash / failed write)**: File-locked serialization (`memory_store.json.lock`), `fsyncSync` on appended journal entries, atomic `.tmp` -> primary `renameSync`, stale `.bak` removal on mirror or journal failure, and fail-closed errors on journal corruption/read failure.
- **Not guaranteed (unplanned OS/hardware power loss)**: Windows NTFS / Node `fs.renameSync` does not perform portable parent-directory `fsync`, and `.bak` uses `fs.copyFileSync` without `fsyncSync`. Power loss during filesystem metadata updates can still require manual store inspection.

---

## 3. Mixed-Version Compatibility & Upgrade Guidance

| Scenario | Patched Reader / Writer | Legacy `v1.5.0` (`4d9b49e`) |
| --- | --- | --- |
| Normal `remember` / `forget` | Reads/writes `memory_store.json` + `.tombstones.ndjson` | Reads/writes `memory_store.json` (ignores `.tombstones.ndjson`) |
| Stale `.bak` recovered by patched process | Suppressed via `.tombstones.ndjson`; re-tombstoned on next write | N/A |
| Stale `.bak` recovered & republished by `v1.5.0` | **Suppressed on read**; re-tombstoned in primary on next patched write | **Resurrected and exposed as `active` in `v1.5.0` reads** |

- **Legacy clients cannot detect or respect `.tombstones.ndjson`**.
- **Unsupported mixed-writer combination**: Concurrent or interleaved operation where a legacy `v1.5.0` writer shares `.hypersabmemory/memory_store.json` with a patched client during fault recovery is **unsupported** for guaranteed forgetting in `v1.5.0` readers.
- **Upgrade guidance**: Upgrade all agents/IDE MCP configs (`codex mcp`, `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`) together to the patched release.

### Design-Only v2 Migration Proposal (Not Implemented)
To fence legacy `v1.5.0` writers completely, a future breaking migration would introduce `memory_store.v2.json` (`{ schemaVersion: 2, writerGeneration: 2, records }`) + one-way import from `memory_store.json` and `.tombstones.ndjson`, renaming legacy files to `.migrated-v1.bak`. Wrapping `memory_store.json` in-place is unsafe because `v1.5.0` rejects non-array JSON, falls back to `.bak` or empty, and overwrites `memory_store.json` on its next write.
