# HyperSABMemory — Codex Adaptive Context & Failure-Memory Interface Contract

Status: **Interface Requirement for Cross-Workstream Integration**

This branch (`feature/engineering-workflows`) intentionally kept `src/memory/taskLedger.ts` (`schemaVersion: 1`), `src/mcp/server.ts` (`17` tools), and core retrieval modules unmodified so Codex's adaptive context intelligence workstream can evolve independently without merge conflicts.

When coordinating the next integration between the workflow CLI/UX layer and Codex's adaptive context workstream, the following **backward-compatible interfaces** are requested:

## 1. Failed-Check / Unsuccessful-Approach Observation Extension
Today, Workflow E records unsuccessful attempts inside `openIssues` / `blockers` strings on `TaskRecord`. When Codex's failed-check memory lands cleanly in `TaskLedger`:
- **Backward Compatibility Guarantee**: `TaskRecord` schema changes **MUST** treat `failedChecks` (or equivalent field) as optional (`undefined` tolerated when reading/writing `v1.5.0` `tasks.json`), and older `taskWorkflow.ts` commands must preserve unknown/extended `TaskRecord` fields cleanly (or coordinate a shared `TaskLedger` helper rather than resetting unknown keys).
- **CLI Flag Exposure**: Expose an optional structured flag on `task checkpoint` (e.g., `--failed-check "<command>: <reason>"` + `--clear-failed-checks`) backed by the same `TaskLedger.checkpoint` revision/lease checks, without inflating the 600-token capsule when cleared.

## 2. Adaptive Retrieval / Context-Selection Intent Hint
Today, `restoreTaskContext(workspaceDir, task, onContent?)` deterministically renders the 600-token capsule and source freshness table.
- **Additive Signature Option**: Add an optional trailing options parameter rather than changing existing positional arguments:
  ```ts
  export interface RestoreTaskContextOptions {
    onContent?: (source: TaskSourceContentInspection) => void;
    agentRole?: string;       // e.g. "implementer" | "reviewer" | "debugger"
    focusPaths?: string[];    // workspace-relative paths under investigation
    mode?: 'resume' | 'show' | 'review';
  }
  ```
- **Contract Guarantee**: `taskWorkflow.ts` (`showTask`, `resumeTask`) can pass `{ agentRole, focusPaths, mode }` once available while all existing 3-argument callers (`restoreTaskContext(workspaceDir, task, onContent)`) continue working unchanged and stay within `TASK_CAPSULE_TOKEN_BUDGET` (`600` tokens).

## 3. Shared Non-Destructive Safety Invariants
Any adaptive ranking or experience persistence merged alongside workflow UX must continue to satisfy:
- Active-only memory projection (`forgotten === 0` and `superseded === 0` leaks).
- Explicit lease ownership + `expectedRevision` conflict fail-closed behavior (`CLAIM_CONFLICT`, `REVISION_CONFLICT`, `NOT_TASK_OWNER`, `LEASE_EXPIRED`).
- SHA-256 content freshness invalidation (modified/missing/symlink-escaping paths always trigger `historical_unverified` + warnings).
- Execution evidence remains explicitly agent-reported (`checks`, `evidenceRefs`).
