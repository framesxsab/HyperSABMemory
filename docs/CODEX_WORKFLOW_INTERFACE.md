# HyperSABMemory — Codex Adaptive Context & Failure-Memory Interface Contract

Status: **Frictionless Workflow Integration Candidate (`feature/frictionless-agent-workflows` @ `03f1b89a0f685c7713c74066064c5dc12e7c6562`)**

This integration composes `v1.6.0-dev` workflow ergonomics (`04e48f4`) with Codex's single-mutation task lifecycle helpers (`80b575d`), opt-in adaptive context / experience sidecar (`d305ef5`, `fc1faa4`), and frictionless MCP-first lifecycle options (`03f1b89`) while keeping `TaskRecord` strictly at `schemaVersion: 1` (`TASK_KEYS` unchanged) and `src/mcp/server.ts` at `17` tools (`6` task tools).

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

## 5. Frictionless Workflow Handoff (`03f1b89a0f685c7713c74066064c5dc12e7c6562`)

Handoff reference for Codex's upcoming intent-aware context intelligence changes on top of `feature/frictionless-agent-workflows` (`C:/Users/singa/Desktop/hypermemory-frictionless-workflows`).

### Existing CLI and MCP Context Interfaces
- **MCP**: `hypersabmemory_task_context({ taskId?, compact?, adaptive?, includeExperience?, focus? })` in `src/mcp/taskTools.ts`, backed by `restoreTaskContext(workspaceDir, task, options?)` in `src/harness/taskContext.ts`.
- **CLI**:
  - `hypersabmemory task show [id] [--capsule] [--adaptive] [--focus <text>] [--include-experience] [--json]`
  - `hypersabmemory task resume [id] [--agent <id>] [--lease <minutes>] [--capsule] [--adaptive] [--focus <text>] [--include-experience] [--json]`
  - Both CLI commands in `src/cli/taskCommands.ts` + `src/cli/taskWorkflow.ts` route through `loadAdaptiveTaskView` -> `executeTaskTool(..., 'hypersabmemory_task_context', ...)` rather than duplicating adaptive/experience logic.

### Supported `adaptive`, `focus`, and `includeExperience` Parameters
- `adaptive` / `--adaptive`: opt-in boolean (`false` default; default `v1.5.0` compact behavior unchanged).
- `focus` / `--focus <text>`: optional string `<= 512` chars; fails closed unless `adaptive` / `--adaptive` is `true`.
- `includeExperience` / `--include-experience`: opt-in boolean; fails closed unless `adaptive` / `--adaptive` is `true`; independently opts into bounded v2 `.hypersabmemory/experience/<taskId>.json` (`<= 4 KiB`, `agent_reported_unverified`).

### Atomic Lifecycle Options & Backward Compatibility
- `hypersabmemory_task_create`: optional `agentId` invokes `ledger.createAndClaim` (`revision: 1`, `leaseGeneration: 1`); omitting `agentId` preserves `ledger.create`. Optional `leaseMinutes` (`(0, 1440]`, requires `agentId`) and `rejectDuplicateGoal` (boolean, default `false`).
- `hypersabmemory_task_checkpoint`: optional `release` (boolean; `true` invokes `ledger.checkpointAndRelease`, preserving `expectedRevision`, `leaseGeneration`, `NOT_TASK_OWNER`, `EVIDENCE_REQUIRED`, and `TASK_COMMIT_UNCERTAIN` recovery).
- Surface & budget invariants remain unchanged: `17` MCP tools (`6` task tools), `TaskRecord` strictly `schemaVersion: 1` (`TASK_KEYS` unchanged), `600`-token capsule / `1500`-token project header budgets.

### Shared Files Requiring Integration Coordination
- `src/mcp/taskTools.ts`
- `src/harness/taskContext.ts`
- `src/harness/adaptiveTaskContext.ts`
- `src/harness/tokenCompressor.ts`
- `src/cli/taskWorkflow.ts`
- `src/cli/taskCommands.ts`
- `src/memory/taskLedger.ts`

### Actual Client Verification vs. Direct Stdio Smoke Results
- **Client verification**: `codex mcp list` verified Codex CLI MCP configuration support (`hypersabmemory` is not globally registered by default); Antigravity supports `.agents/skills/hypersabmemory/SKILL.md` and workspace MCP config via `setup --mcp-only` / `connect`. Host client approval policies are preserved and not bypassed.
- **Direct stdio MCP smoke** (`node examples/workflows/mcp-atomic-smoke.mjs`): executed `5` real JSON-RPC stdio tool calls (`hypersabmemory_task_create` with `agentId` + `rejectDuplicateGoal: true`, `hypersabmemory_task_checkpoint` with `release: true`, `hypersabmemory_task_context` with `adaptive: true`, `hypersabmemory_task_claim`, `hypersabmemory_task_checkpoint` with `state: 'reported_complete'`), `0` approval prompts in direct stdio transport, ending at `reported_complete` (`revision: 4`).

### Testing the Development Candidate vs. Published `v1.5.0`
- **Do NOT use `npx hypersabmemory` / `npx -y hypersabmemory mcp`** when testing this development candidate—those pull published `v1.5.0` from npm.
- **Local development candidate launch**:
  - Direct stdio: `node C:/Users/singa/Desktop/hypermemory-frictionless-workflows/dist/cli/index.js mcp`
  - Codex CLI: `codex mcp add hypersabmemory-dev -- node C:/Users/singa/Desktop/hypermemory-frictionless-workflows/dist/cli/index.js mcp`
  - Workspace MCP config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`): `"command": "node"`, `"args": ["C:/Users/singa/Desktop/hypermemory-frictionless-workflows/dist/cli/index.js", "mcp"]` (or `node C:/Users/singa/Desktop/hypermemory-frictionless-workflows/dist/cli/index.js setup --mcp-only` after `npm run build`).

## 6. Combined Frictionless Intelligence Integration (`integration/frictionless-intelligence`)

Combines workflow candidate `4395705` with Codex's intent-aware context intelligence (`8c57392`, `92628e2`) in `C:/Users/singa/Desktop/hypermemory-frictionless-intelligence`:
- **Unified MCP + CLI selection**: `hypersabmemory_task_context` (`selection?: 'lightweight' | 'git'`) and CLI `task show` / `task resume` (`--adaptive --selection lightweight|git`) share `loadAdaptiveTaskView` -> `executeTaskTool(..., 'hypersabmemory_task_context', ...)` with zero duplicated ranking logic.
- **Preserved defaults**: `compact: true` / non-adaptive `task show` & `task resume` remain default; omitting `selection` when `adaptive: true` preserves legacy Git-aware behavior.
- **Fail-closed validation**: Invalid `--selection` or `--selection` without `--adaptive` throws `INVALID_INPUT` in `validateAdaptiveOptions` before `resumeTask` acquires or renews any lease.
- **Local candidate launch**: `node C:/Users/singa/Desktop/hypermemory-frictionless-intelligence/dist/cli/index.js mcp` (never `npx hypersabmemory`).
