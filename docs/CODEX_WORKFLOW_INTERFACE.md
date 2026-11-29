# HyperSABMemory — Codex Adaptive Context & Failure-Memory Interface Contract

Status: **Finalized Integration Contract (v1.5+ Workflows <-> Codex Adaptive Context)**

This branch (`feature/engineering-workflows`) intentionally kept `src/memory/taskLedger.ts` (`schemaVersion: 1`), `src/mcp/server.ts` (`17` tools), and Codex-owned retrieval modules (`hybridSearch.ts`, `groundedSearch.ts`, `claimVerification.ts`, `implementationEvidence.ts`, `sqliteStore.ts`) unmodified so Codex's adaptive context intelligence workstream can evolve independently without merge conflicts.

## 1. Strict `TASK_KEYS` Allowlist & Schema Compatibility Constraint

`TaskLedger.validate()` in `src/memory/taskLedger.ts` enforces a strict `TASK_KEYS` allowlist (`keys(record, TASK_KEYS)`). Consequently:
- **Additive fields on `TaskRecord` are NOT backward-compatible** with `v1.5.0` readers or writers:
  - Older readers/validators reject any record containing unknown keys (`INVALID_INPUT` / `CORRUPT_TASK_LEDGER`).
  - Older writers cannot safely preserve extended fields unless all writers sharing the same ledger upgrade together.
- **Required integration design**: Any Codex failed-check observations, adaptive telemetry, or execution traces **must** either:
  1. Persist in a separate optional sidecar file (leaving `.hypersabmemory/tasks.json` strictly `schemaVersion: 1`), **or**
  2. Bump `schemaVersion` explicitly with a documented homogeneous-writer compatibility rule (no mixed `v1.5.0` and `schemaVersion: 2` writers on the same `.hypersabmemory/tasks.json`).
- **Workflow E bridge today**: Until coordinated integration lands, `hypersabmemory task checkpoint` records unsuccessful attempts safely in existing `openIssues` / `blockers` fields (`--issue`, `--blocker`, `--state blocked`, `--clear-issues`, `--clear-blockers`) within `schemaVersion: 1`.

## 2. Optional Adaptive Context & Capsule Budget Boundary

`restoreTaskContext(workspaceDir, task, onContent?)` deterministically builds the `<= 600`-token `TASK_CAPSULE_TOKEN_BUDGET` capsule and SHA-256 source freshness inspection table.
- **No CLI flag churn**: Codex adaptive context experiments must remain optional and decoupled so every experiment does not require changing `hypersabmemory task` CLI flags (`start`, `list`, `show`, `checkpoint`, `resume`, `release`).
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
- **Hard `600`-token capsule invariant**: Any adaptive ranking or contextual snippet added behind `RestoreTaskContextOptions` **must** remain strictly bounded by `TASK_CAPSULE_TOKEN_BUDGET` (`600` tokens) and preserve `stale` / `missing` warning lines above optional detail.

## 3. Optional Single-Write Atomic `TaskLedger` Primitives

Today, `src/cli/taskWorkflow.ts` pre-validates lease inputs and wraps two-step operations (`create` + `claim` in `startTask`, `checkpoint` + `claim('release')` in `releaseTask`) with `PARTIAL_START_FAILURE` and `PARTIAL_RELEASE_FAILURE` recovery errors.
- During unified integration, `TaskLedger` may optionally expose atomic single-transaction helpers:
  - `createAndClaim(createInput, claimInput)`
  - `checkpointAndRelease(checkpointInput)`
- `src/cli/taskWorkflow.ts` can adopt those helpers internally without changing CLI flags or JSON outputs once available.

## 4. Non-Negotiable Safety & Provenance Invariants

Any adaptive retrieval, failure memory, or experience store integrated alongside `feature/engineering-workflows` must preserve all enforced safety invariants:
- **Active-only memory projection**: `forgotten === 0` and `superseded === 0` leakage in retrieval and context headers.
- **Strict lease & revision fencing**: `CLAIM_CONFLICT`, `NOT_TASK_OWNER`, `LEASE_EXPIRED`, `REVISION_CONFLICT`, session-scoped `resolveAgentIdentity`, and `AGENT_ID_REQUIRED` on `checkpoint`/`release`.
- **Anti-stale silent refresh guard**: `STALE_REF_REFRESH_BLOCKED` prevents `--source` / `--evidence` appends from silently re-hashing modified files without explicit re-acknowledgment.
- **Agent-reported provenance & staleness gating**: `checks`, `evidenceRefs`, and `--remember-decisions` (`agent-reported` + `agent:<id>` tags, blocked by `STALE_SOURCES_FOR_PROMOTION` when pinned sources drifted) never impersonate independent tool verification.
- **Localhost dashboard hardening**: `/api/tasks` enforces loopback `Host` validation (`403` on rebinding), `GET`-only (`405`), bounded/truncated read-only fields without raw summaries or absolute paths, and TTL snapshot caching.
