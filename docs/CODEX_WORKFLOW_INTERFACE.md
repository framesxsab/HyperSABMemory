# HyperSABMemory — Codex Adaptive Context & Failure-Memory Interface Contract

Status: **Integrated Contract (`integration/adaptive-engineering` — Workflows + Atomic Helpers + Opt-in Adaptive Context)**

This integration composes `v1.6.0-dev` workflow ergonomics (`04e48f4`) with Codex's single-mutation task lifecycle helpers (`80b575d`) and opt-in adaptive context / experience sidecar (`d305ef5`, `fc1faa4`) while keeping `TaskRecord` strictly at `schemaVersion: 1` (`TASK_KEYS` unchanged) and `src/mcp/server.ts` at `17` tools.

## 1. Strict `TASK_KEYS` Allowlist & Schema Compatibility Constraint

`TaskLedger.validate()` in `src/memory/taskLedger.ts` enforces a strict `TASK_KEYS` allowlist (`keys(record, TASK_KEYS)`). Consequently:
- **Additive fields on `TaskRecord` are NOT backward-compatible** with `v1.5.0` readers or writers:
  - Older readers/validators reject any record containing unknown keys (`INVALID_INPUT` / `CORRUPT_TASK_LEDGER`).
  - Older writers cannot safely preserve extended fields unless all writers sharing the same ledger upgrade together.
- **Required integration design**: Any Codex failed-check observations, adaptive telemetry, or execution traces **must** either:
  1. Persist in a separate optional sidecar file (leaving `.hypersabmemory/tasks.json` strictly `schemaVersion: 1`), **or**
  2. Bump `schemaVersion` explicitly with a documented homogeneous-writer compatibility rule (no mixed `v1.5.0` and `schemaVersion: 2` writers on the same `.hypersabmemory/tasks.json`).
- **Workflow E bridge today**: Until coordinated integration lands, `hypersabmemory task checkpoint` (including `--input <file|->`) records unsuccessful attempts safely in existing `openIssues` / `blockers` fields within `schemaVersion: 1`.

## 2. Optional Adaptive Context & Capsule Budget Boundary

`restoreTaskContext(workspaceDir, task, onContent?)` deterministically builds the `<= 600`-token `TASK_CAPSULE_TOKEN_BUDGET` capsule and SHA-256 source freshness inspection table.
- **No CLI flag churn**: Codex adaptive context experiments must remain optional and decoupled so every experiment does not require changing `hypersabmemory task` CLI flags (`start`, `list`, `show`, `checkpoint`, `resume`, `release`) or the `--input` JSON schema.
- **Additive trailing options signature**: Extend `restoreTaskContext` only via an optional trailing or overloaded options argument while keeping existing 3-argument callers unchanged:
  ```ts
  export interface RestoreTaskContextOptions {
    onContent?: (source: TaskSourceContentInspection) => void;
    agentRole?: string;       // e.g. "implementer" | "reviewer" | "debugger"
    focusPaths?: string[];    // workspace-relative paths under investigation
    mode?: 'resume' | 'show' | 'review';
    adaptiveContext?: boolean; // opt-in without mutating default deterministic output
  }
  ```
- **Hard compact context budget invariants**:
  - Task capsules remain strictly bounded by `TASK_CAPSULE_TOKEN_BUDGET` (`<= 600` tokens), preserving `stale` / `missing` warning lines above optional adaptive detail.
  - Project context headers (`ContextHarness` / `hypersabmemory_get_context` / `/api/context`) remain strictly bounded at `<= 1500` tokens.
  - Handoff briefs (`buildHandoffBrief`) remain strictly bounded at `<= 600` tokens.

## 3. Atomic Task Operations Assessment (`createAndClaim` & `checkpointAndRelease`)

### Feasibility under existing locking primitives
Inspecting `TaskLedger.mutate(fn)` (`src/memory/taskLedger.ts:287-312`) confirms that existing coordination primitives **already support** single-write atomic `createAndClaim` and `checkpointAndRelease` without changing `schemaVersion: 1`, `TASK_KEYS`, or SQLite locking semantics:
- `TaskLedger.mutate()` acquires an exclusive SQLite `BEGIN IMMEDIATE` lock (`task_coordinator.db`, `synchronous = FULL`), loads `tasks.json`, runs `fn(state)`, validates the mutated `TaskRecord`, atomically replaces `tasks.json` via `.tmp` + `fsync` + `renameSync`, and refreshes `.bak` in one call.
- Today, single-command lifecycle operations (`startTask`, `releaseTask` with `--summary`/`--next`, and `applyStructuredCheckpoint` with `"release": true`) are **not yet single-transaction operations**: they execute **two** separate `mutate()` calls (`create` then `claim`; `checkpoint` then `claim('release')`), relying on fail-closed recovery errors (`PARTIAL_START_FAILURE`, `PARTIAL_RELEASE_FAILURE`) and causing an extra revision increment on start/handoff.

### Requested Codex/Core interface (when ready to coordinate)
```ts
export interface CreateAndClaimTaskInput extends CreateTaskInput {
  agentId: string;
  leaseMinutes?: number;
}

export interface CheckpointAndReleaseTaskInput extends CheckpointTaskInput {
  // Applies checkpoint fields under expectedRevision + leaseGeneration + requireOwner,
  // then clears owner/leaseExpiresAt and transitions claimed -> ready (preserving blocked)
  // in the same mutate() transaction.
}
```
- **`createAndClaim(input)`**: Validates all create + claim inputs (`agentId`, `leaseMinutes` in `(0, 1440]`, source capture) **before** writing; persists `state: 'claimed'`, `owner`, `leaseExpiresAt`, `leaseGeneration: 1`, `revision: 1` inside a single `mutate()` call. Eliminates orphaned unclaimed tasks on claim failure.
- **`checkpointAndRelease(input)`**: Validates `expectedRevision`, `requireOwner`, `leaseGeneration`, and all checkpoint fields inside a single `mutate()` call; updates task fields, clears `owner`/`leaseExpiresAt`, transitions `claimed -> ready` (keeping `blocked` if `state: 'blocked'`; no-op lease release if `state: 'reported_complete'` since completion already ends the lease), and increments `revision` once. Eliminates `PARTIAL_RELEASE_FAILURE` for `task release --summary/--next` and `task checkpoint --input <file> (release: true)`.
- **Preserved durability boundary**: Like existing `create`/`claim`/`checkpoint`, JSON replacement and SQLite commit remain non-distributed-atomic across a crash between `renameSync` and commit (`TASK_COMMIT_UNCERTAIN`), so callers continue re-reading revision on uncertain commit.
- **Implemented in `integration/adaptive-engineering`**: `startTask` (claimed), `releaseTask`, and `applyStructuredCheckpoint` (`release: true`) now call `TaskLedger.createAndClaim` and `TaskLedger.checkpointAndRelease` directly inside single SQLite-coordinated mutations, and `create`/`createAndClaim` enforce optional `rejectDuplicateGoal` inside `mutate()` for concurrent OS-process duplicate-start safety.
- **Experience sidecar & forgetting limitations**: Older writers replacing `evidenceRefs` without retaining `.hypersabmemory/experience/<taskId>.json` unlink the experience report while leaving the file on disk. Forgetting a promoted durable memory removes its active projection (`forgotten === 0` leakage) and does **not** physically erase the original evidence or experience file on disk.

## 4. Non-Negotiable Safety & Honest Provenance Invariants

Any adaptive retrieval, failure memory, or experience store integrated alongside workflow commands must preserve all enforced safety invariants:
- **Active-only memory projection**: `forgotten === 0` and `superseded === 0` leakage in retrieval and context headers.
- **Strict lease & revision fencing**: `CLAIM_CONFLICT`, `NOT_TASK_OWNER`, `LEASE_EXPIRED`, `REVISION_CONFLICT`, session-scoped `resolveAgentIdentity`, `AGENT_ID_REQUIRED` on `checkpoint`/`release`, and zero implicit lease takeover.
- **Duplicate start safety**: Repeated `task start` with the same normalized goal fails closed (`DUPLICATE_TASK`) unless `--allow-duplicate` is passed explicitly.
- **Structured input containment & data-only parsing**: `task checkpoint --input <file|->` enforces workspace containment (rejecting escapes, symlinks, and directories), 64 KiB cap, strict field allowlist, and pure JSON data parsing (never executing commands from checkpoint data or bypassing agent tool approval).
- **Anti-stale silent refresh guard**: `STALE_REF_REFRESH_BLOCKED` prevents `--source` / `--evidence` appends from silently re-hashing modified files without explicit re-acknowledgment.
- **Honest agent-reported provenance**: `checks`, `evidenceRefs`, capsule `decisionsStatus` (`reported_unverified` / `historical_unverified` — never `verified`), and explicit `--remember-decisions` (`agent-reported` + `agent:<id>` tags, blocked by `STALE_SOURCES_FOR_PROMOTION` when pinned sources drifted) never represent agent-reported observations as independently verified engineering facts merely because source SHA-256 hashes match disk.
- **Localhost dashboard hardening**: `/api/tasks` enforces loopback `Host` validation (`403` on rebinding), `GET`-only (`405`), bounded/truncated read-only fields without raw summaries or absolute paths, and TTL snapshot caching.
