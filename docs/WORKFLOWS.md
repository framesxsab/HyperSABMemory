# HyperSABMemory Daily Engineering Workflows

### FTS5 permission recovery (`v1.11.0`)

Existing FTS5 reads and health checks skip schema initialization and journal-mode changes. SQLite can still create or access WAL and SHM sidecars. If permissions block access, stop all clients, preserve the database and sidecars together, and have the owner check the directory, `memories.db`, `memories.db-wal` and `memories.db-shm`. Never delete sidecars to force recovery. After restoring intended access, reopen with `HYPERSABMEMORY_STORAGE=fts5`, run `hypersabmemory doctor` and inspect `hypersabmemory list` before retrying a failed write. For ownership or schema errors, retain all evidence and restore a matching verified backup instead of editing metadata.

## Ranked listing, reversible archival & experimental SQLite FTS5 (`v1.11.0`)

JSON (`memory_store.json`) remains the default backend. Install stable `1.11.0` with `npx hypersabmemory`. Note the `remember` signature difference: CLI accepts `hypersabmemory remember <content> -c <category>`, whereas the JS API accepts `TemporalMemoryEngine.remember(category, content)`.

### Ranked listing and Context Inspector

- `hypersabmemory list --query "retry policy"` preserves literal substring matching in storage order.
- `hypersabmemory list --query "backoff cap" --rank` (alias `--bm25`) runs shared BM25 + path ranking across active records. Pass `--include-archived` only when inspecting parked notes.
- `hypersabmemory explain list_ranked "backoff cap" --json` explains ranking precedence, term contributions, delivery status, and the active `storage.backend` without leaking raw content or paths.

### Reversible archival & supersession review (no auto-expiry)

Old valid decisions remain active indefinitely. Park obsolete scratch notes without deleting history:

```sh
hypersabmemory archive <id> --reason "Completed migration"
hypersabmemory archive-list
hypersabmemory unarchive <id>
hypersabmemory supersession-candidates --json   # read-only grouping by shared artifact or category+intent
```

Forgotten records stay terminally excluded and cannot be archived, unarchived, or superseded.

### Opt-in SQLite FTS5 migration & rollback (`HYPERSABMEMORY_STORAGE=fts5`)

Stop concurrent writers before migrating. JSON remains untouched if a dry-run, integrity check, or promotion (`EIO`/`ENOSPC`) fails.

```sh
# 1. Inspect current ownership and sizes
hypersabmemory storage status --json

# 2. Preview counts and tombstone verification without modifying disk
hypersabmemory storage migrate --to-fts5 --dry-run --json

# 3. Migrate with verified .pre-fts5.bak backup and PRAGMA integrity_check
hypersabmemory storage migrate --to-fts5

# 4. Run commands against SQLite FTS5 (default JSON mode fails closed on FTS5 workspaces)
export HYPERSABMEMORY_STORAGE=fts5      # PowerShell: $env:HYPERSABMEMORY_STORAGE = 'fts5'
hypersabmemory doctor
hypersabmemory list --query "retry" --rank

# 5. Revert safely back to default JSON (preserves .pre-json.bak backup)
hypersabmemory storage migrate --to-json
```

If an interrupted migration leaves `.hypersabmemory/storage-migration.json` (or `.migrating` staging files), all reads and writes fail closed with `STORAGE_MIGRATION_IN_PROGRESS`; re-run the same `storage migrate --to-fts5` or `--to-json` command to finish recovery idempotently. If `storage status` reports `marker_corrupt` (including a `storage-backend.json` missing `ownershipId` or `generation`, or containing invalid values) or DB identity mismatch (`meta.ownership_id` / `meta.ownership_generation`), preserve every file and restore the matching backup — HyperSABMemory will never adopt an unverified database or regenerate replacement ownership metadata automatically. Only a genuinely unmarked legacy SQLite DB (no marker, no JSON, and zero `ownership_id`/`ownership_generation`/`backend_retired` rows in `meta`) qualifies for legacy reads or explicit `storage migrate --to-json`. If `storage status` reports `conflict_fts5_missing_db` (marker says `fts5` while `memories.db` is missing), restore the matching `memories.db` backup — `--to-fts5` will never rebuild from obsolete JSON. If `storage status` reports `conflict_json_with_fts5_artifacts` (marker says `json` while a restored or obsolete `memories.db`/`-wal`/`-shm` is present), inspect ownership and move the obsolete DB outside `.hypersabmemory/` — `--to-json` will never overwrite newer JSON. If an open SQLite handle blocks `memories.db` removal during `--to-json` (for example on Windows), the DB is already retired (`meta.backend_retired`), migration enters `cleanup_pending`, and active handles fail closed with `STORAGE_MIGRATION_IN_PROGRESS` (or `STORAGE_BACKEND_STALE` once the migration marker clears on POSIX ghost inodes) until handles close and you re-run `storage migrate --to-json` (which verifies `backend_retired` matches before unlinking). If an existing CLI, MCP, or Dashboard process was opened before migration, restart it so it binds the new `generation` / `ownershipId`. Repeated migrations against an already-verified authoritative workspace are safe no-ops (`alreadyMigrated: true`).

**Backup retention and safe cleanup:** Migration preserves verified backups (`memory_store.json.pre-fts5.bak`, `memory_store.json.tombstones.ndjson.pre-fts5.bak`, and `memories.db.pre-json.bak`), keeping an extra ~`1×` copy of the store on disk (significant on `50k–100k` corpora). Never delete migration backups until you have confirmed `storage status`, `doctor`, record counts, and retrieval/recovery checks succeed with zero errors after restarting long-lived clients.

## Cooperative file claims (v1.10.0)

Use the full MCP profile. File claims coordinate participating clients only. Task leases use the separate `hypersabmemory_task_claim` tool.

1. For a fresh claim call `hypersabmemory_claim_task` with `{"filePath":"src/demo.ts","action":"acquire"}`. The default lifetime is ten minutes. Save the returned `structuredContent.sessionId` and `generation`.
2. To renew, send the same arguments with the original session and generation, for example `{"filePath":"src/demo.ts","sessionId":"alice","generation":1,"action":"acquire"}` for an explicit session named alice. Use `"action":"release"` to release.
3. On denial stop editing and inspect `hypersabmemory_sync_swarm`. Never retry a failed renewal without its generation. After release or expiry, acquire afresh only if you still intend to take ownership. Keep session IDs unique to each participant.
4. If state is unreadable, stop participating clients, preserve the state file, inspect it and reconcile ownership before resuming. Never replace it with empty state while clients are active.

For compatibility an uninterrupted owner may omit the generation, but only explicit generations distinguish delayed requests after reacquisition. A restarted owner must supply both original values for an existing lock. Use compatible versions across all writers.

### Rollback recovery (v1.10.0)

Stop other editors and back up work first. Inspect `git status`, the target diff and ignored paths. Resolve Git operations separately. After a refusal, inspect HEAD and the index before retrying because a safety commit may already exist. Inspect `git show refs/hypersabmemory/last-pre-rollback` for a saved dirty workspace and `git show refs/hypersabmemory/last-pre-rollback-index` for a separately saved mixed index. Confirm the refs belong to this attempt before recovering files in a disposable copy. They can refer to an earlier rollback and can be replaced by later operations.


## Context inspector & evidence transparency (`v1.10.0`)

Use `explain full --expected <memory-id> --json`. DELIVERED means a complete rendered fact or returned record. Compare retained IDs with header members, clipped and omitted IDs. Summary text alone cannot establish delivery. Handoff reports only projected facts. Task ID is accepted only for `task_grounded_query`. Clear it on other routes to avoid `TASK_SCOPE_UNSUPPORTED`.

Run directly via `npx hypersabmemory` (stable `1.10.0`) or `node dist/cli/index.js` after `npm ci && npm run build` in a source checkout. Vocabulary expansion is **not** shipped (kept offline in `scripts/vocabulary-experiment.mjs`). See the [v1.10.0 release notes](RELEASE_NOTES_v1.10.0.md) and historical [6-minute preview tester guide](PREVIEW_TESTER_GUIDE.md).

```sh
hypersabmemory explain query "retry policy"
hypersabmemory explain list "retry policy" --json
hypersabmemory explain query_evidence "retry policy" --json
hypersabmemory explain full
hypersabmemory explain handoff
```

Pass `--expected <memory-id>` to correlate a known active record. For a pinned task use `explain task_grounded_query "retry policy" --task-id <task-id>`. Inspect `delivered` for result membership. Member numbers are opaque within one request. NOT_CONFIRMED gives no assurance that a record exists. Trace timestamps are elapsed from entry. Unobserved stages remain unknown. No claim is made about host delivery or model behavior.

| Read | Why results differ |
|---|---|
| list | Literal substring in content, category or tag, in storage order |
| memory / query | BM25 and path ranking. Query fills unused slots with graph hits |
| graph | Node name or type substring. An empty graph cannot supply results |
| dashboard | Category and normalized text deduplication, then reciprocal-rank fusion with graph |
| idle / full | Idle can return no text for broad, ambiguous or absent matches. With unfinished work it may build the full header. Full always requests the workspace header |
| query_evidence | Historical references and current source checks are separate. A modified reference may coexist with a verified current value |
| task_grounded_query | Uses the selected revision's projected sources. Prior brief scope filters do not carry over |
| handoff | Prioritized sections under the existing 600 estimated-token budget |

Exact path wins before runtime definitions, definition count, adjusted score and stable order. Adjusted score combines normalized lexical strength, path coverage, enabled context boosts and import links. Raw score alone cannot reconstruct rank. Terms are numeric contributions in token order. Check `aheadBy` against the next candidate. Missing lexical overlap calls for a known identifier. For changed, missing or conflicting evidence, inspect sources and task history before updating a reference. No compliance test is executed.

### Opt-in MCP

Set `HYPERSABMEMORY_INSPECT=1` only in the environment of the built full-profile MCP server and restart it. Call `hypersabmemory_inspect` with `{"route":"query","query":"retry policy"}`. Optional fields are `expected` and `taskId`. Values are strings up to 512 UTF-16 units. Remove the variable and restart to disable. The extra schema and diagnostic result consume context only when enabled and used respectively. Relay profile excludes diagnostics.

### Dashboard

Open Diagnostics, select a read, enter a query and choose Inspect. Expand a stage for its ranking factors or output membership. Changing views discards the panel. No previous CLI or agent call is replayed. Keep secrets out of command arguments, queries and screenshots.

![Full header inspection showing two delivered facts and the expected member](dashboard-inspector.png)

HyperSABMemory pairs **durable local project memory** (`.hypersabmemory/` SQLite + JSON, `<= 1500` token context headers) with **source-verifiable task continuation** (`<= 600` token capsules, SHA-256 source pins, and lease fencing).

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
1. **Recover**: `hypersabmemory_task_context({ compact: true })` (or `{ adaptive: true, selection: "lightweight", focus, includeExperience }`; use `selection: "git"` when tracked changes matter).
2. **Start + claim atomically**: `hypersabmemory_task_create({ goal, acceptanceCriteria, sourceRefs, agentId, rejectDuplicateGoal: true })`.
3. **Checkpoint + release / complete atomically**: `hypersabmemory_task_checkpoint({ taskId, agentId, expectedRevision, leaseGeneration, release: true | state: "reported_complete", evidencePaths, checks, ... })`.

Setup for supported clients (non-destructive, workspace-local):
- **IDE / MCP clients (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`)**: `npx hypersabmemory setup --mcp-only` (add `--all` or `--targets cursor,vscode,claude` for multiple editors) or `npx hypersabmemory connect`.
- **Codex CLI**: `codex mcp add hypersabmemory -- npx -y hypersabmemory mcp` (in addition to `AGENTS.md`).
- **Source checkout development build**: after `npm ci && npm run build`, point `"command": "node"` and `"args": ["<repo-root>/dist/cli/index.js", "mcp"]` (or run `node dist/cli/index.js setup --mcp-only` from the target workspace).
- **Antigravity**: `.agents/skills/hypersabmemory/SKILL.md` + MCP tools via `npx hypersabmemory setup` (or `--mcp-only`).

---

## 1. Six Daily Task Commands (Terminal CLI Fallback)

> **v1.8.0 capabilities (legacy default `handoff` and default MCP `task_context` unchanged)**:
> - **Optional native Python AST in `--surgical` / `surgical: true`**: Isolated stdlib `ast` subprocess (`python -I -B -S`, `800 ms` timeout, never executes repo code), bounded 4-hop bidirectional traversal (`MAX_PYTHON_HOPS = 4`), chain ranking, `(fromPath, toPath, symbol)` deduplication, and graceful fallback when Python 3 is unavailable. Existing `SURGICAL_SLICE_LIMITS` and `<= 600`-token ceiling unchanged.
> - **Active-decision supersession projection (`taskProjection.ts`)**: Deterministic exact-statement filtering excludes superseded decisions/paths across CLI and all MCP modes (`full`, `compact`, `brief`, `adaptive`, `--surgical`, `task_grounded_query`, linked memory `statement`/`rationale`/`guidance`, and numbered excerpts) while preserving active evidence and clearly labelled `SUPERSEDED` history in `_meta` / raw stores. See [RELEASE_NOTES_v1.8.0.md](RELEASE_NOTES_v1.8.0.md) and [KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) (item 14).
>
> **v1.7.0 capabilities**:
> - **Fast zero-dep MCP stdio (`fastStdio.ts`) & `--mcp-profile relay`**: `1,236.6 ms -> 67.56 ms` cold handshake, `0.187 ms` warm p50, `678` est. schema tokens (**-79.4%** vs `3,286` on `full` with 18 tools), verified against official `@modelcontextprotocol/sdk` client (`relay` + `full`), with FIFO stdout backpressure, strict JSON-RPC 2.0 validation, and protocol version allowlist negotiation.
> - **Verified AST edit slice** (`hypersabmemory handoff --task <id> --surgical`, MCP `hypersabmemory_task_context({ surgical: true })`): Defaults to `full` (body-aware excerpts past imports, preserved `decisions`, portable `Reported check` paths, conservative `<= 600` token cap). Use `--slice-mode framing-only` / `sliceMode: "framing-only"` for ablation. `dev-blocks-r3`: `16/16` PASS, +33.3% tools / +24.7% tok vs v1.6.1 (+40.0% tools / +30.0% tok vs cold). Wave 1 Part A: `16/16` PASS, +12.73% [+2.04%, +22.70%] vs `summary-note`. Wave 1 Part B v2 (`6/6` PASS, `oracleModified: false`): TS/ESM `invoicekit-ts-esm` beat `summary-note` (`58,880` vs `73,617` tok); Python `shiftgrid-python` fell back gracefully with **0 AST edges** and showed no AST lift on that single trial (`94,834` tok / `5` resps vs `57,339-58,537` tok / `4` resps).
> - **Mission Control Trace UI**: On-demand `/api/tasks/traces` timeline with XSS escaping, explicit missing-trace empty states, manual Refresh, and opt-in auto-refresh pausing on `visibilitychange`.
> - **Reversible setup & `--zero-tax`**: Transactional `setup` / `remove` preserves user-edited configs and `.hypersabmemory/` task/memory data by default (requiring `remove --purge-data` for destructive deletion). `setup --zero-tax` wires `--mcp-profile relay` and skips static `AGENTS.md`.
> - **Experimental opt-in surfaces**: `--native-hooks` (advisory/no-op without an authenticated `channelToken`; `recordObservedCheckpoint` is library-only) and `HSM_EXPERIMENTAL_WRITE_FENCING=1` (SQLite WAL edit claims, off by default).

Every `task` command operates directly on `.hypersabmemory/tasks.json` via `TaskLedger` and `restoreTaskContext` — never creating a second ledger and never bypassing lease ownership or revision checks.

| Command | Purpose | Repetitive bookkeeping avoided |
|---|---|---|
| `hypersabmemory task start "<goal>" [--source <file>] [--accept "..."]` | Create + claim task in one step (`--acceptance` also accepted; duplicate unfinished goals fail closed unless `--allow-duplicate`) | Combines `create` + `claim`, supplies safe default acceptance criteria if omitted, prints PowerShell + bash `HYPERSABMEMORY_AGENT` reuse hint |
| `hypersabmemory task list [--all]` | List active tasks, owners, lease state, and stale file alerts | Replaces raw `.hypersabmemory/tasks.json` inspection |
| `hypersabmemory task show [id] [--adaptive] [--selection lightweight\|git] [--focus "..."] [--include-experience]` | Inspect sources (`current` / `modified` / `missing`), lease TTL, capsule, or opt-in adaptive ranking (read-only) | Auto-resolves when 1 active task exists or by short prefix (`task_xxxxxxxx`); no custom bridge script needed |
| `hypersabmemory task checkpoint [id] --input <file\|->` (or individual flags) | Record progress, decisions, checks, source/evidence hashes, and optionally `release: true` or `complete: true` | Replaces lengthy multi-flag shell commands with one bounded (`<= 64 KiB`) workspace-local JSON file or stdin document; rejects unknown fields and preserves revision/lease fencing |
| `hypersabmemory task resume [id] [--agent <name>] [--adaptive] [--selection lightweight\|git]` | Acquire an unclaimed/expired task or renew your own active lease (optionally printing adaptive context) | Fails closed on active lease conflicts with the exact release command (never takes over active leases implicitly) |
| `hypersabmemory task release [id] [--summary "..."] [--next "..."]` | Save handoff notes and release your lease for another agent/session | Single-step handoff + lease release with `--revision <n>` fencing and actionable `PARTIAL_RELEASE_FAILURE` recovery |

### Agent relay

Record a failed attempt while its target files still contain the failing revision. For example, pass this document to `hypersabmemory task checkpoint <id> --agent A --input handoff.json` inside the workspace.

```json
{
  "sources": ["src/round.ts", "policy.json"],
  "rejectedApproaches": [{
    "hypothesis": "Apply Math.round directly to signed amounts",
    "targetFiles": ["src/round.ts"],
    "failureSignature": "negative midpoint returned zero"
  }],
  "next": "Check negative ties against the current policy",
  "release": true
}
```

Use `sourcePaths` in MCP. The ledger computes `pinnedHashes` itself. Each checkpoint appends attempts, up to eight per task within the 600-token capsule budget. A changed target lifts the warning on restore. Missing or unreadable files cannot prove a change. Restoring the failing bytes reactivates the warning.

Run `hypersabmemory task resume <id> --agent B --capsule`. The capsule shows exact `path:line` locations from checkpoint notes when the referenced line exists. Otherwise it can point to the first declaration. When space permits, verified locations include up to three surrounding lines on either side, within 360 source characters per excerpt. Record the exact verification command in checks. Both current and prior bytes must pass the snapshot policy. Relay lines explicitly qualify byte-match status and decision uncertainty: source/evidence pins render as `VERIFIED (bytes match) · <path>`, `DRIFTED (bytes changed|missing|unavailable) · <path>`, or `SUPERSEDED · <path>`. Decision pins render as `VERIFIED · task file bytes match · decision unassessed · <decision>` (or `linked task file matches` when linked via `decisionEvidence`), `DRIFTED · task conflict unresolved|no active task pins|task evidence <changed/missing/unavailable> · decision unassessed · <decision>`, or `SUPERSEDED · decision pins for <decision>`. Capsule instructions tell agents to trust `VERIFIED` excerpts as matching file bytes only (`decisions unassessed`), and the receipt reports `pins match` rather than unqualified `verified`. For modified text the first zero-context Git hunk is clipped to 400 characters plus an anchor. Decision labels apply to linked source pins, falling back to the task pins when there is no explicit decision line. To retire pins or decisions, pass the complete `supersededPaths` or `supersededDecisions` list using exact recorded values. An empty list clears that override.

**Local storage.** Eligible text up to 256 KiB is stored as compressed, unencrypted `.hypersabmemory/pin-<sha256>.gz` files. Keep this directory private. Avoid pinning secrets. Snapshots can outlive a replaced pin. Secret-shaped paths such as `.env*`, keys, tokens and credentials, common secret values, workspace exclusions, links and Git-ignored files receive hash-only pins. Git rules also apply to tracked files. Snapshot eligibility is rechecked before showing a diff. These filters cannot detect every secret. Existing compressed files are not automatically purged. Protected memory projections and binary data have no diff. Older pins without a snapshot, unavailable Git, or damaged snapshots still receive a freshness status. Use the same runtime version for all writers because older strict readers can reject new ledger fields.

`hypersabmemory dashboard` shows the last 32 recorded events per task, displaying the latest eight in the relay panel. The visible page polls every ten seconds. CLI and MCP receipts (`_meta.receipt`) measure local context restoration. Token estimates use four characters per token. Estimated savings subtract the capsule from the size of distinct verified source and evidence files, floored at zero. This is a cold-read comparison, not measured billing savings.

### Selective Code + Policy Pinning (8-Step Walkthrough)

Use `--artifact` with `--pin-evidence` on `remember` or `supersede` when a decision depends on both implementation code and a requirement or policy document. Passing a relative path is a deliberate disclosure choice: it may appear in local workspace reads and MCP hosts.

1. **Record the decision.** Decide on the rule you want preserved — for example, `"Limit each batch to four units"` — and identify the specific implementation file (`src/batch.ts`) and requirement/policy file (`docs/batch-policy.md`) that support it.
2. **Pin implementation and requirement files with `--artifact ... --pin-evidence`.** Save the decision and capture immutable `SHA-256` byte hashes for both files in one command (omitting `--pin-evidence` stores only the path label with `No captured digest`):
   ```powershell
   hypersabmemory remember "Limit each batch to four units" -c decision `
     --artifact src/batch.ts --artifact docs/batch-policy.md --pin-evidence
   ```
   *(On POSIX shells, replace backticks with `\`.)*
3. **Both pins match.** Run `hypersabmemory dashboard`, open **Memories**, and expand the decision. `src/batch.ts` shows `Current`, `docs/batch-policy.md` shows `Current`, the summary notes `Evidence current (bytes only)`, and **Decision applicability** states: `"Supporting evidence bytes match. Decision applicability has not been assessed."`
4. **Requirement document changes independently.** Edit `docs/batch-policy.md` without touching `src/batch.ts`. Even an edit to an unrelated paragraph produces the same byte-change observation, because HyperSABMemory checks file bytes rather than semantics.
5. **Dashboard identifies the changed document.** Refresh **Memories** and expand the decision again. `src/batch.ts` remains `Current`, `docs/batch-policy.md` shows `Modified`, and **Decision applicability** states: `"Requires review because supporting evidence changed."` Deleted or unreadable files show `Missing` or `Unavailable`. If a record has more than 16 references or colliding redacted labels, unmapped rows render `Status omitted` alongside a partial-coverage notice while aggregate `freshness` still covers all references.

   ![Expanded Memories detail view showing Current, Modified, and No captured digest](dashboard-memories-evidence.png)
6. **Handoff communicates evidence uncertainty and scope separation.** Run `hypersabmemory handoff` (or inspect `hypersabmemory task show`). Forward briefs label active tasks as `## Active tasks (task-scoped)` separately from `## Top active facts (workspace memory, unverified)`. Task `show` reports `Decisions status: <status> (task-scoped; separate from workspace memory)`. Task relay lines qualify `VERIFIED` as `bytes match` / `decision unassessed` and preserve compact `SUPERSEDED` markers. Replacing a workspace memory never silently withdraws a separately recorded task clause.
7. **Review and explicitly update or supersede.** Re-read `docs/batch-policy.md` (and verify whether a conversation changed the requirement even when both pins still match `Current`). When replacing the workspace decision, explicitly reselect the evidence files:
   ```powershell
   hypersabmemory supersede <memory-id> "Limit each batch to two units" `
     --reason "Updated per docs/batch-policy.md" `
     --artifact src/batch.ts --artifact docs/batch-policy.md --pin-evidence
   ```
   If an active task checkpoint separately recorded the old decision, retire or update that task decision in task scope using its own checkpoint / `supersededDecisions` update.
8. **Historical evidence remains available.** Inspect the replacement chain, invalidation reason, and original record with `hypersabmemory memory-history <memory-id>` (or filter **Memories** by **Superseded**). Forgotten records stay excluded from `/api/memories`, the dashboard UI, and the Context Inspector.

### Reproduce the relay benchmark

Use a signed-in Codex CLI with the stdio app server, ephemeral threads, automatic approval review and `thread/inject_items`. The benchmark uses real account quota. Each pair runs eight fresh sessions in temporary workspaces. The 29-file ParcelDesk project needs Git and Node 22. No package installation is needed in those workspaces.

```sh
hypersabmemory bench                         # one pair, terminal scorecard
hypersabmemory bench --pairs 2 --json > relay.json
```

`--pairs` accepts 1 through 3. The first pair runs Baseline first. The next reverses that order. Within each scenario both cold agents get the same model, user prompt, files, Git history and working changes. Baseline starts with no hint. HSM gets one restored capsule in prior assistant history. Neither arm gets a scripted fix.

- **Blind dead-end.** A reviews a pending order-ID deduplication change. It passes the local test but suppresses real parcel notifications across packages and accounts. A sees the incident replay. Both cold agents receive the original application without that candidate or replay. The external check tests source revisions observed at completed tool boundaries. A retry means a revision passed the local tests and reproduced the incident. Transient edits inside one tool call may be invisible.
- **Code drift.** A traces an incorrect return credit. Then the provider switches from a scalar to a component breakdown. Both cold checkouts expose the same uncommitted Git diff. The external check changes a provider adjustment to catch duplicated billing logic. `alertDelivered` records automatic context delivery. `driftCaught` credits a passing patch that preserves the changed provider and passes the independent adjustment test. It measures compatibility with the changed contract, regardless of wording.
- **One-shot.** The median of eleven in-process MCP calls must be below 25 ms and every response must be empty. This latency excludes server startup and inference. The wall time includes the model turn.

### Read the JSON trace

`rows` counts each shared A session in both totals. The `recovery*` fields isolate B. The terminal scorecard shows B and A+B calls, seconds and tokens side by side. Wall time includes Codex startup and any HSM checkpoint and restore work, excluding fixture preparation and independent grading. `attempts` contains the external verdicts for each distinct observed source revision. A nonzero exit or an incomplete report needs investigation. Retain failed runs.

`traces` records the prompt, context, checkout fingerprint, model, operations in start order, direct read paths, responses and final answer. Read paths come from protocol actions and explicit shell commands. They do not enumerate every filesystem access by a search or subprocess. One command can batch reads, a patch and tests. A tool's token figure is the provider input plus output for the model response that issued it, including cached input exactly once. Parallel calls share a response and have null individual costs. The response covering the final answer is also charged. `injectedTokens` is a separate four-characters-per-token estimate. Session totals are measured. Compare within the same fixture and runner version. Older aggregate-only reports cannot recover individual calls.

### Structured Checkpoint Input (`--input <file|->`)
Instead of chaining 10+ shell flags (which is error-prone across shells and triggers approval friction in coding agents), pass a single workspace-local JSON file or `-` (stdin):

```json
{
  "summary": "Implemented cursor fix and verified tests",
  "done": ["Fixed off-by-one cursor slice"],
  "decisions": ["Keep cursor opaque base64 with limit <= 100"],
  "checks": ["PASS vitest 12/12"],
  "sources": ["src/routes.ts"],
  "evidence": ["src/routes.ts"],
  "clearIssues": true,
  "rememberDecisions": true,
  "next": "Review diff, edge cases, and test coverage",
  "release": true
}
```

```bash
# Single concise invocation (checkpoint + release, or use "complete": true to finish):
hypersabmemory task checkpoint --input .hypersabmemory/handoff.json --agent codex-impl
# Or via stdin:
hypersabmemory task checkpoint --input - --agent codex-impl < .hypersabmemory/handoff.json
```

Allowed fields: `task`, `agent`, `revision`, `state`, `summary`, `next`, `decisions`, `done`, `issues`, `blockers`, `checks`, `sources`, `evidence`, `clearIssues`, `clearBlockers`, `complete`, `replace`, `rememberDecisions`, `release`. Unknown fields, symlinks/escaping paths, oversized inputs (`> 64 KiB`), and conflicting CLI/JSON scalars fail closed (`INVALID_INPUT` / `INPUT_PATH_ESCAPES`). Nothing inside checkpoint JSON is ever executed.

> **Safety, Provenance & Concurrency Guards**:
> - When two or more active tasks exist, omitting `[id]` always fails closed (`AMBIGUOUS_ACTIVE_TASK`).
> - Repeated `task start` with the same unfinished goal fails closed (`DUPLICATE_TASK`) with the exact recovery command rather than creating silent duplicates (pass `--allow-duplicate` only when intended).
> - Independent `start` / `resume` sessions without `--agent` or `HYPERSABMEMORY_AGENT` receive unique session-scoped IDs (`cli:<user>:<hex>`) so concurrent terminals never collide; `checkpoint` and `release` fail closed (`AGENT_ID_REQUIRED`) unless `--agent` or `HYPERSABMEMORY_AGENT` matches the lease owner.
> - Appending `--source` or `--evidence` preserves existing pins while re-hashing any explicitly re-passed path; stale existing pins are never silently re-hashed (`STALE_REF_REFRESH_BLOCKED`).
> - **Single-mutation lifecycle & durability boundary**: `task start` (claimed), `task release`, and `task checkpoint --input <file>` with `"release": true` now execute inside a single `TaskLedger` mutation (`createAndClaim` / `checkpointAndRelease`) under the SQLite writer lock (`BEGIN IMMEDIATE`), including concurrent duplicate-goal rejection. Because JSON file replacement and SQLite commit do not form a distributed transaction, a post-replacement coordinator failure returns `TASK_COMMIT_UNCERTAIN` with the task ID and revision — re-read with `task show` before retrying.
> - **Opt-in adaptive context & experience lifecycle**: Default context restoration (unchanged since the `v1.5.0` contract) stays on by default. Adaptive ranking (`adaptive: true` on `hypersabmemory_task_context`, or `adaptiveContext: true` on `restoreTaskContext`) and engineering experience (`includeExperience: true`, requiring `adaptive: true`) are independently opt-in and never automatically scan, capture, promote, or execute commands. Experience files (`.hypersabmemory/experience/<taskId>.json`, `<= 4 KiB`, schema v2 closed vocabulary + `sourceFingerprints`) are strictly workspace-contained and re-verified on every read; **older writers replacing `evidenceRefs` without the experience path unlink the report while leaving the file on disk**, and **forgetting a promoted memory removes its active projection without physically erasing the original evidence file on disk**.
> - Recorded checks and `--remember-decisions` (`agent-reported` + `agent:<id>` tags, blocked by `STALE_SOURCES_FOR_PROMOTION` when pinned sources drifted) are always labeled as **agent-reported** (`reported_unverified` / `historical_unverified`), never as independently verified engineering facts merely because source hashes are current.

---

## 2. Five End-to-End Engineering Workflows

### Workflow A — Codex Implementation Followed by Gemini Review
1. **Codex session** starts and claims the implementation task cleanly:
   ```bash
   hypersabmemory task start "Fix cursor pagination boundary in routes.ts" \
     --source src/routes.ts --next "Implement fix and run tests" --agent codex-impl
   ```
2. After coding and running tests, **Codex** checkpoints evidence and releases the lease with a clear handoff:
   ```bash
   hypersabmemory task checkpoint --done "Fixed off-by-one cursor slice" \
     --decision "Keep cursor opaque base64 with limit <= 100" \
     --check "vitest 12/12 passed" --source src/routes.ts --evidence src/routes.ts --remember-decisions --agent codex-impl
   hypersabmemory task release --summary "Cursor fix tested and ready for review" \
     --next "Review diff, edge cases, and test coverage" --agent codex-impl
   ```
3. **Gemini/Antigravity session** discovers the task, claims it as reviewer, inspects the SHA-256 freshness of every pinned file, and marks completion only after verification:
   ```bash
   hypersabmemory task list
   hypersabmemory task resume <shortId> --agent gemini-review --capsule
   hypersabmemory task checkpoint <shortId> --clear-issues --check "review + tests verified" \
     --evidence tests/routes.test.ts --complete --agent gemini-review
   ```

### Workflow B — Gemini Investigation Followed by Codex Implementation
1. **Gemini** investigates root cause, pins relevant source modules and engineering decisions (`--remember-decisions`), leaves the concrete next step, and releases:
   ```bash
   hypersabmemory task start "Add idempotency key support to POST /orders" \
     --source src/api/orders.ts --source src/store/db.ts --agent gemini-investigate
   hypersabmemory task checkpoint --decision "Store idempotency key + response hash in SQLite" \
     --done "Verified request schema and retry headers" \
     --next "Implement idempotency middleware and conflict 409 test" \
     --remember-decisions --agent gemini-investigate
   hypersabmemory task release --agent gemini-investigate
   ```
2. **Codex** runs `hypersabmemory task resume <shortId> --agent codex-impl`, receives the compact `< 600`-token capsule without re-discovering `db.ts` and `orders.ts` conventions, implements, and completes with `--evidence` + `--check`.

### Workflow C — Resuming Work in a Fresh Terminal / Session
Run one command at the start of any fresh session:
```bash
hypersabmemory handoff
# or to acquire/inspect a specific task:
hypersabmemory task resume --agent cli-dev --capsule
```
Both commands print active branch/git dirty count, sole/selected task goal, next action, recent decisions, and warnings if any pinned file changed on disk since the last checkpoint.

### Workflow D — Recovering From an Interrupted Schema or Config Migration
If a migration stops mid-flight and its 10-minute lease expires (and another script or developer edited the migration file in between):
```bash
hypersabmemory task show <shortId>
hypersabmemory task resume <shortId> --agent migration-recovery
```
`task show` and `task resume` surface **`<file>: modified; re-read before relying on its recorded conclusions`** and mark `decisionsStatus: "historical_unverified"` until the incoming agent re-reads the modified file and checkpoints updated `--source` / `--evidence` hashes.

### Workflow E — Continuing After an Unsuccessful Test or Approach
Record failed attempts explicitly via `--issue`, `--blocker`, or `--state blocked` rather than leaving undocumented dead ends:
```bash
hypersabmemory task checkpoint --state blocked \
  --issue "Attempted in-memory Set cache; fails across multi-worker processes" \
  --next "Switch to SQLite UNIQUE index on idempotency_key"
```
When the next session resumes and fixes the root cause, clear the resolved issue while recording verification evidence:
```bash
hypersabmemory task checkpoint --state claimed --clear-issues --clear-blockers \
  --decision "Use SQLite UNIQUE constraint instead of in-memory cache" \
  --check "pytest 14/14 passed" --evidence app/main.py --complete
```

---

## 3. Coding Client Compatibility Matrix (Verified vs Optional)

| Client | Verified Support Today | How to Connect Without Mandatory Hooks |
|---|---|---|
| **OpenAI Codex CLI (`codex`)** | Verified (`AGENTS.md`, shell CLI `hypersabmemory task ...`, optional `codex mcp add`) | `hypersabmemory setup --mcp-only` + `AGENTS.md` (or `codex mcp add hypersabmemory -- npx -y hypersabmemory mcp`) |
| **Antigravity / Gemini** | Verified (`.agents/skills/hypersabmemory/SKILL.md`, CLI `hypersabmemory task ...`, MCP tools) | `hypersabmemory setup` wires `.agents/skills/` and workspace rules safely without overwriting tracked files |
| **Claude Code** | Verified MCP config (`.mcp.json`) + `CLAUDE.md` | `hypersabmemory connect` (comment-preserving JSONC). Optional read-only `SessionStart` snippet (`hypersabmemory task list --all` or `hypersabmemory handoff`) can be added manually to `.claude/settings.json` — never installed automatically. |
| **Cursor** | Verified MCP config (`.cursor/mcp.json`) + `.cursor/rules/hypersabmemory.mdc` | `hypersabmemory setup` preserves user `.mdc` edits across setup/uninstall |
| **VS Code** | Verified MCP config (`.vscode/mcp.json` using `"servers"` + `"type": "stdio"`) | `hypersabmemory connect` preserves existing `"inputs"` and sibling servers |
| **Local Dashboard** | 7-view local UI at `http://127.0.0.1:4321` (read-only inspection APIs plus destructive `History` rollback via `POST /api/rollback` with confirmation dialog & loopback/CSRF guards) | `hypersabmemory dashboard` |
