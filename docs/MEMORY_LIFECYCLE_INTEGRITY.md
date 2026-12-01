# HyperSABMemory — Ordinary Memory Lifecycle Integrity

Status: **Core defect confirmed (`v1.5.0` and `a8f0110`); minimal non-breaking remediation implemented on `maintenance/memory-lifecycle-integrity`**

## 1. Confirmed Findings

Inspection and reproduction confirm that the backup-recovery resurrection weakness documented in `docs/CROSS_TASK_LESSON_READINESS.md` is **not limited to experimental cross-task lessons** — it is a core-product defect affecting **ordinary temporal-memory records** (`SqliteStore` / `TemporalMemoryEngine`), because `src/memory/sqliteStore.ts`, `src/memory/temporalMemory.ts`, and `src/memory/fileLock.ts` are identical between published `v1.5.0` (`4d9b49e`) and `a8f0110`.

### Root Causes in `src/memory/sqliteStore.ts`
1. **Unprotected `.bak` fallback**: `SqliteStore.loadStore()` falls back from unreadable `memory_store.json` to `.tmp` and then `.bak` without any durable tombstone check.
2. **Non-atomic / non-fatal mirror copy**: `SqliteStore.writeRecords()` copies `memory_store.json` to `memory_store.json.bak` via `fs.copyFileSync` inside a silent `catch {}`. If mirror copy fails (or a crash occurs between `renameSync` and `copyFileSync`, or a pre-forget `.bak` is restored), `.bak` retains `status: "active"` for records already `forget()`-ten or `supersede()`-d.
3. **Permanent republication on next write**: Once a stale `.bak` (or abandoned `.tmp`) is loaded, the next ordinary `remember()` writes the resurrected `active` record back into `memory_store.json` and `.bak`, erasing the prior tombstone.

## 2. Exact Reproduction (`v1.5.0` and `a8f0110`)

Using exact published `v1.5.0` (`C:\Users\singa\Desktop\hypermemory-v150-release\dist\cli\index.js`) and `a8f0110` (`C:\Users\singa\Desktop\hypermemory-frictionless-intelligence\dist\cli\index.js`) in a disposable temporary workspace:
1. `node <v150> remember -c decision "SECRET_TOKEN_123 must never be used"` -> creates `mem_1796143316896_ya018`.
2. Snapshot `memory_store.json` as a pre-forget mirror; run `node <v150> forget mem_1796143316896_ya018` (`list --query "SECRET_TOKEN_123"` returns nothing).
3. Restore the pre-forget mirror to `memory_store.json.bak` and corrupt `memory_store.json` (`{corrupt`).
4. **Observed result**:
   - `node <v150> list --query "SECRET_TOKEN_123"` -> **resurrected (`true`)**.
   - `node <a8f0110> list --query "SECRET_TOKEN_123"` -> **resurrected (`true`)**.
   - `node <v150> remember -c general "Unrelated note after recovery"` -> rewrites `memory_store.json` with `status: "active"` for `mem_1796143316896_ya018`; both `v1.5.0` and `a8f0110` continue returning it afterward.

## 3. Minimal Non-Breaking Remediation (Implemented Here)

Implemented in `src/memory/sqliteStore.ts` while keeping `memory_store.json` as a 2-space-indented JSON array (`Array.isArray(data)`), adding zero new databases, and never deleting tombstones:
- **Append-only durable tombstone journal (`memory_store.json.tombstones.ndjson`)**:
  - `forget(id)` appends `{ id, status: "forgotten", invalidAt }` **before** rewriting `memory_store.json` / `.bak` (fail-closed even if the primary write fails).
  - `supersede()` and `setAndSupersede()` append `{ id, status: "superseded", invalidAt, supersededBy }` after committing the primary write.
  - `tryLoadFrom()` applies the tombstone journal on every load path (primary, `.tmp`, and `.bak`) and includes tombstone bytes in its cache-invalidation check, ignoring any truncated trailing line.
  - Tombstones are never pruned or deleted; `'forgotten'` is terminal and cannot be downgraded.
- **Stale mirror cleanup**: When `fs.copyFileSync(this.storagePath, "${this.storagePath}.bak")` fails in `writeRecords()`, `SqliteStore` best-effort removes `${this.storagePath}.bak` rather than leaving an outdated pre-forget mirror behind.

## 4. Compatibility Boundary & Proposed Breaking v2 Migration (Not Implemented)

### Why mixed-version `v1.5.0` writers cannot be fenced non-breakingly
- Published `v1.5.0` ignores `memory_store.json.tombstones.ndjson`. If `v1.5.0` shares a store with a patched writer and recovers a stale `.bak`, `v1.5.0` will still republish the forgotten record into `memory_store.json` (and `v1.5.0` readers will see it). Patched readers will still suppress it via `.tombstones.ndjson` and re-tombstone `memory_store.json` on the next patched write.
- Wrapping `memory_store.json` in a `{ schemaVersion: 2, records: [...] }` object in-place is **unsafe** for mixed `v1.5.0` writers: `v1.5.0` checks `if (!Array.isArray(data)) return false;`, falls back to `.bak` or starts clean, and overwrites `memory_store.json` on its next write.

### Proposed Breaking Migration Design (Pending Explicit Approval)
- **Target format**: Move primary persistence to `memory_store.v2.json` with `{ schemaVersion: 2, writerGeneration: 2, records: MemoryRecord[] }`, paired with `memory_store.v2.json.tombstones.ndjson` (or embedded tombstones + explicit `.bak` envelope).
- **One-way migration**: On first load when `memory_store.v2.json` is absent and legacy `memory_store.json` exists, import records + `.tombstones.ndjson`, write `memory_store.v2.json`, and rename `memory_store.json` (and `.bak`) to `.migrated-v1.bak` so `v1.5.0` cannot silently read/overwrite the active v2 store.
- **Tradeoffs**:
  - **Pros**: Eliminates mixed-version tombstone loss cleanly and supports future `schemaVersion` checks.
  - **Cons**: Published `v1.5.0` (`npx hypersabmemory`) sees an empty store in a migrated workspace unless downgraded/re-exported; breaks tools/tests expecting `.hypersabmemory/memory_store.json`.
