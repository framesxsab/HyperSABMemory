# HyperSABMemory Daily Engineering Workflows

HyperSABMemory pairs **durable local project memory** (`.hypersabmemory/memory_store.json` + file-lock CAS, plus `.tombstones.ndjson` in `1.6.0-preview.1`, `<= 1500` token context headers) with **source-verifiable task continuation** (`.hypersabmemory/tasks.json` + `tasks-coordinator.sqlite` lease lock, `<= 600` token capsules, SHA-256 source pins). *(Experimental SQLite V2 memory storage remains a separate unintegrated track.)*

> **Version note:** Published **`v1.5.0`** (`latest`) supports MCP task tools (`hypersabmemory_task_create`, `task_claim`, `task_checkpoint`, `task_context({ compact: true })`, `task_grounded_query`) and CLI `setup`, `doctor`, `remember`, `list`, `forget`, `handoff`, `remove`. The **`task` CLI subcommands**, **`brief` + `includePaths`/`excludePaths`**, **`--pin-evidence`**, **`supersede`**, **`memory-history`**, **`rememberItems`**, and **`recover-lock`** belong to the unpublished **`1.6.0-preview.1` qualification candidate (`13f59690`)** — invoke them via the installed candidate CLI path (`node $cli ...`) rather than unversioned `npx hypersabmemory`. See [docs/EXPERIMENTAL_INSTALL.md](EXPERIMENTAL_INSTALL.md).

Periodic Git auto-commits are **off by default**. No cloud service, telemetry, mandatory global configuration, automatic conversation capture, or background processes are required.

## When to Use vs. Skip Tasks

Use HyperSABMemory task workflows when work genuinely benefits from persistent engineering context:
- Interrupted multi-step engineering work or multi-session migrations.
- Cross-agent handoffs (e.g., Codex -> Antigravity / Cursor / Claude Code).
- Non-obvious architectural decisions, constraints, or prior unsuccessful approaches.

**Skip task creation** for trivial single-turn edits where ordinary git diff and test output are sufficient.

---

## 0. MCP-First Lifecycle (Recommended for MCP-Capable Agents)

When your agent client has HyperSABMemory MCP wired (Antigravity, Codex CLI, Cursor, Claude Code, VS Code), prefer structured MCP tools over shell commands to avoid shell quoting issues and per-command approval friction:

1. **Recover**:
   - **Published `1.5.0` compact capsule**: `hypersabmemory_task_context({ compact: true })`.
   - **`1.6.0-preview.1` candidate scoped brief**: `hypersabmemory_task_context({ brief: true, includePaths: ["src/target.ts"] })`. Use `excludePaths` to filter out unrelated memories for this call. The `sources` list may still show captured files outside the brief's selection. Check `coverage.historicalEvidenceStatus` and `staleSources` before relying on the handoff. See [Workflow C](#workflow-c--recovering-from-modified-files--stale-evidence) for scope and refresh steps.
   - **`1.6.0-preview.1` candidate opt-in adaptive ranking**: `hypersabmemory_task_context({ adaptive: true, selection: "lightweight", focus, includeExperience: true })` (use `selection: "git"` when tracked git changes matter).
2. **Start + claim**:
   - Published `1.5.0`: `hypersabmemory_task_create` followed by `hypersabmemory_task_claim`.
   - `1.6.0-preview.1` candidate: `hypersabmemory_task_create({ goal, acceptanceCriteria, sourceRefs, agentId, rejectDuplicateGoal: true })`.
3. **Checkpoint + release / complete**:
   - `hypersabmemory_task_checkpoint({ taskId, agentId, expectedRevision, leaseGeneration, release: true | state: "reported_complete", evidencePaths, checks, rememberItems, ... })` (`release: true` and `rememberItems` are `1.6.0-preview.1` candidate features; checkpoint persistence and durable memory promotion execute as **separate persistence steps** — if promotion fails after the task checkpoint commits, inspect the reported `persistedRevision`, `ownershipState`, and `completedPromotions` before retrying).
4. **Explicitly replace outdated decisions (`1.6.0-preview.1` candidate)**:
   - `hypersabmemory_remember({ category: "decision", content, artifacts, evidence, supersedesIds: [oldId], invalidationReason })` (or pass `supersedesIds` inside `rememberItems` on `hypersabmemory_task_checkpoint`).

Setup for supported clients (non-destructive, workspace-local):
- **Published `v1.5.0` IDE / MCP clients**: `npx hypersabmemory@latest setup --mcp-only` (or `npx hypersabmemory@latest connect` for `.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`).
- **Published `v1.5.0` Codex CLI**: `codex mcp add hypersabmemory -- npx -y hypersabmemory@latest mcp` (in addition to `AGENTS.md`).
- **Testing the unpublished `1.6.0-preview.1` qualification archive** (do **not** use unversioned `npx hypersabmemory`):
  - **Codex CLI**: `codex mcp add hypersabmemory-preview -- node <install-prefix>/node_modules/hypersabmemory/dist/cli/index.js mcp`
  - **IDE / MCP config (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`)**: run `node <install-prefix>/node_modules/hypersabmemory/dist/cli/index.js setup --mcp-only` inside a disposable workspace.
  - **Storage**: Different MCP names still use the same store in the same workspace. Run stable and preview writers in separate workspace copies with independent `.hypersabmemory/` directories. [Upgrade and mixed-version guidance](EXPERIMENTAL_INSTALL.md#upgrading-an-existing-v150-workspace)
- **Antigravity**: `.agents/skills/hypersabmemory/SKILL.md` + MCP tools via `setup` (or `--mcp-only` for MCP configs only).

---

## 1. Daily Task & Memory CLI Commands (`1.6.0-preview.1` Candidate)

In the `1.6.0-preview.1` qualification candidate (`$cli = <install-prefix>/node_modules/hypersabmemory/dist/cli/index.js`), every `task` command operates directly on `.hypersabmemory/tasks.json` via `TaskLedger` and `restoreTaskContext` without bypassing lease ownership or revision checks:

| Command (`node $cli ...`) | Purpose | Repetitive bookkeeping avoided |
|---|---|---|
| `task start "<goal>" [--source <file>] [--accept "..."]` | Create + claim task in one step (`--acceptance` alias accepted; duplicate unfinished goals fail closed unless `--allow-duplicate`) | Combines `create` + `claim`, supplies default acceptance criteria if omitted, prints PowerShell + bash `HYPERSABMEMORY_AGENT` reuse hint |
| `task list [--all]` | List active tasks, owners, lease state, and stale file alerts | Replaces raw `.hypersabmemory/tasks.json` inspection |
| `task show [id] [--brief] [--include <path>] [--exclude <path>] [--capsule] [--adaptive ...]` | Inspect sources (`current` / `modified` / `missing`), lease TTL, brief/capsule, or opt-in adaptive ranking (read-only) | Auto-resolves sole active task or short prefix (`task_xxxxxxxx`); `--brief --include` filters linked memories to selected files |
| `task checkpoint [id] --input <file\|->` (or individual flags) | Record progress, decisions, checks, source/evidence hashes, `rememberItems`, and optionally `release: true` or `complete: true` | Replaces multi-flag shell commands with one bounded (`<= 64 KiB`) JSON file or stdin document; rejects unknown fields and preserves revision/lease fencing |
| `task resume [id] [--agent <name>] [--brief --include <p>] [--adaptive ...]` | Acquire an unclaimed/expired task or renew your own active lease | Fails closed on active lease conflicts (`CLAIM_CONFLICT`) with recovery guidance |
| `task release [id] [--summary "..."] [--next "..."]` | Save handoff notes and release your lease for another agent/session | Single-step handoff + lease release with `--revision <n>` fencing |
| `remember "<text>" -c decision --artifact <p> --pin-evidence [--supersede <ids...>]` | Save a memory with optional creation-time SHA-256 origin hash and explicit supersession | Preserves distinct evidence/guidance while explicitly retiring replaced records |
| `supersede <ids> "<new>" --reason "..." [--artifact <p> --pin-evidence]` | Explicitly replace outdated active memory ID(s) and record invalidation history | Keeps audit chain queryable via `node $cli memory-history [id]` |

### Structured Checkpoint Input (`--input <file|->`)

Instead of chaining many shell flags, pass a single workspace-local JSON file or `-` (stdin):

```json
{
  "summary": "Implemented cursor fix and verified tests",
  "done": ["Fixed off-by-one cursor slice"],
  "decisions": ["Keep cursor opaque base64 with limit <= 100"],
  "checks": ["PASS vitest 12/12"],
  "sources": ["src/routes.ts"],
  "evidence": ["src/routes.ts"],
  "rememberItems": [
    {
      "category": "decision",
      "statement": "Cursor offset uses exclusive keyset pagination in src/routes.ts",
      "rationale": "Prevents duplicate row at page boundary",
      "evidencePaths": ["src/routes.ts"]
    }
  ],
  "clearIssues": true,
  "next": "Review diff, edge cases, and test coverage",
  "release": true
}
```

```bash
# Single concise invocation (checkpoint + release, or use "complete": true to finish):
node $cli task checkpoint --input .hypersabmemory/handoff.json --agent codex-impl
# Or via stdin:
node $cli task checkpoint --input - --agent codex-impl < .hypersabmemory/handoff.json
```

Allowed fields: `task`, `agent`, `revision`, `state`, `summary`, `next`, `decisions`, `done`, `issues`, `blockers`, `checks`, `sources`, `evidence`, `clearIssues`, `clearBlockers`, `complete`, `replace`, `rememberDecisions`, `rememberItems`, `release`. Unknown fields, symlinks/escaping paths, oversized inputs (`> 64 KiB`), and conflicting CLI/JSON scalars fail closed (`INVALID_INPUT` / `INPUT_PATH_ESCAPES`). Nothing inside checkpoint JSON is ever executed.

> **Safety, Provenance & Persistence Boundaries**:
> - When two or more active tasks exist, omitting `[id]` fails closed (`AMBIGUOUS_ACTIVE_TASK`).
> - Repeated `task start` with the same unfinished goal fails closed (`DUPLICATE_TASK`) unless `--allow-duplicate` is passed.
> - Independent `start` / `resume` sessions without `--agent` or `HYPERSABMEMORY_AGENT` receive unique session-scoped IDs (`cli:<user>:<hex>`); `checkpoint` and `release` fail closed (`AGENT_ID_REQUIRED`) unless `--agent` or `HYPERSABMEMORY_AGENT` matches the lease owner.
> - Appending `--source` or `--evidence` preserves existing pins while re-hashing explicitly re-passed paths; stale existing pins are never silently re-hashed (`STALE_REF_REFRESH_BLOCKED`).
> - **Task ledger vs. memory promotion persistence boundary:** `task start` (claimed), `task release`, and `task checkpoint` with `"release": true` perform a single `TaskLedger` mutation (`createAndClaim` / `checkpointAndRelease`) under the SQLite writer lock (`BEGIN IMMEDIATE`). Structured checkpoint `"state"` accepts `"claimed"`, `"blocked"`, or `"reported_complete"`, and passing `"release": true` releases the lease and returns an active task to `"ready"` (unless `"state": "blocked"`, `"state": "reported_complete"`, or `"complete": true` is supplied). Durable memory promotion (`--remember-decisions` / `rememberItems`) runs in a **separate persistence step** after the task checkpoint commits (after a pre-check rejects known unreadable stores); if promotion fails after checkpointing, inspect the returned `persistedRevision`, `ownershipState`, and `completedPromotions` before retrying. Similarly, a post-replacement coordinator failure returns `TASK_COMMIT_UNCERTAIN` — re-read with `task show` before retrying.
> - **Scoped `rememberItems` provenance:** Any path listed in `evidencePaths` must match a captured current task `sources` or `evidence` reference (`INVALID_INPUT` otherwise). Items without `evidencePaths` or citations remain unlinked in general memory rather than inheriting unrelated shared helper paths.
> - Recorded checks, `--remember-decisions`, and `rememberItems` are always labeled as **agent-reported** (`reported_unverified` / `historical_unverified`), never as independently verified engineering facts merely because source hashes are current.

---

## 2. Practical End-to-End Engineering Workflows (`1.6.0-preview.1` Candidate)

### Workflow A — Implementation Followed by Cross-Agent Review
1. **Implementer** starts and claims the task:
   ```bash
   node $cli task start "Fix cursor pagination boundary in routes.ts" \
     --source src/routes.ts --next "Implement fix and run tests" --agent codex-impl
   ```
2. After coding and running tests, **Implementer** checkpoints evidence and releases the lease:
   ```bash
   node $cli task checkpoint --done "Fixed off-by-one cursor slice" \
     --decision "Keep cursor opaque base64 with limit <= 100" \
     --check "vitest 12/12 passed" --source src/routes.ts --evidence src/routes.ts --remember-decisions --agent codex-impl
   node $cli task release --summary "Cursor fix tested and ready for review" \
     --next "Review diff, edge cases, and test coverage" --agent codex-impl
   ```
3. **Reviewer** discovers the task, claims it with a scoped `--brief` view, inspects SHA-256 freshness, and marks completion only after verification:
   ```bash
   node $cli task list
   node $cli task resume <shortId> --agent gemini-review --brief --include src/routes.ts
   node $cli task checkpoint <shortId> --clear-issues --check "review + tests verified" \
     --evidence tests/routes.test.ts --complete --agent gemini-review
   ```

### Workflow B — Resuming Work in a Fresh Terminal / Session
Run one command at the start of any fresh session:
```bash
# 1.6.0-preview.1 candidate handoff or scoped brief resume:
node $cli handoff
node $cli task resume --agent cli-dev --brief --include src/routes.ts
# (For published 1.5.0 workspaces, use: npx hypersabmemory@latest handoff)
```

### Workflow C — Recovering From Modified Files / Stale Evidence
Brief scope applies only to `hypersabmemory_task_context`. A follow-up `hypersabmemory_task_grounded_query` uses the task's captured source and evidence refs. It can verify an excluded file and rejects `includePaths` or `excludePaths` as unsupported arguments. `conflictingPaths` declares conflicts. Treat retrieval scope and edit permission separately.

When a source changes, reread it and check the historical decision against current code or documentation. Rereading alone leaves the task's captured hash unchanged, so grounding may continue to report `STALE_EVIDENCE` until a checkpoint refreshes the reference.

**CLI.** Resume the task and save the returned revision. Re-pass the reviewed stale file with `--source` or `--evidence`. By default the CLI refreshes that pin and keeps the other pins. If it reports `STALE_REF_REFRESH_BLOCKED`, review and explicitly re-pass each remaining stale pin.

```powershell
$PreviewAgent = 'migration-recovery'
$PreviewTaskId = '<task ID>'
$PreviewResumed = node "$cli" task resume "$PreviewTaskId" --agent "$PreviewAgent" --json | ConvertFrom-Json
if (-not $PreviewResumed.ok) { throw 'Task claim failed' }
node "$cli" task checkpoint "$PreviewTaskId" --agent "$PreviewAgent" --revision $PreviewResumed.task.revision --source src/routes.ts --json
```

**MCP.** Claim the task and pass the returned `taskId`, `revision` as `expectedRevision`, and `leaseGeneration` to `hypersabmemory_task_checkpoint` with your `agentId`. `sourcePaths` replaces the full source list. Include every source you reviewed and intend to keep. Omit `evidencePaths` to leave evidence refs alone. If refreshing evidence too, supply the full intended evidence list. Set `release: true` if handing off the task.

Retry grounding after the checkpoint. A refreshed pin lets the verifier inspect the current source. Check its status and citations before relying on an assertion. A checkpoint does not change a memory's historical provenance.

### Workflow D — Recording Rejected Approaches Explicitly
Record failed attempts explicitly via `--issue`, `--blocker`, or `--state blocked`:
```bash
node $cli task checkpoint --state blocked \
  --issue "Attempted in-memory Set cache; fails across multi-worker processes" \
  --next "Switch to SQLite UNIQUE index on idempotency_key"
```
When the root cause is fixed, clear the resolved issue while recording verification evidence (and optionally supersede any prior outdated decision via `node $cli supersede <oldId> ...`).

---

## 3. Coding Client Compatibility Matrix (Verified vs Optional)

| Client | Verified Support | How to Connect Without Mandatory Hooks |
|---|---|---|
| **OpenAI Codex CLI (`codex`)** | Verified (`AGENTS.md`, CLI, optional `codex mcp add`) | `npx hypersabmemory@latest setup --mcp-only` + `AGENTS.md` (or `codex mcp add hypersabmemory -- npx -y hypersabmemory@latest mcp`) |
| **Antigravity / Gemini** | Verified (`.agents/skills/hypersabmemory/SKILL.md`, CLI, MCP tools) | `npx hypersabmemory@latest setup` wires `.agents/skills/` and untracked workspace rules safely |
| **Claude Code** | Verified MCP config (`.mcp.json`) + `CLAUDE.md` | `npx hypersabmemory@latest connect` (comment-preserving JSONC). Optional read-only `SessionStart` snippet (`npx hypersabmemory handoff`) can be added manually — never installed automatically. |
| **Cursor** | Verified MCP config (`.cursor/mcp.json`) + `.cursor/rules/hypersabmemory.mdc` | `npx hypersabmemory@latest setup` preserves user `.mdc` edits across setup/uninstall |
| **VS Code** | Verified MCP config (`.vscode/mcp.json` using `"servers"` + `"type": "stdio"`) | `npx hypersabmemory@latest connect` preserves existing `"inputs"` and sibling servers |
| **Local Dashboard** | Read-only dashboard at `http://127.0.0.1:4321` | `npx hypersabmemory dashboard` (or `watch -d`) |
