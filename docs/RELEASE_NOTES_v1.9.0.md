# HyperSABMemory v1.9.0 Release Notes

> **Stable Release (`latest` qualification candidate)**: Promoted from the published `v1.9.0-preview.3` baseline (`fd8bc241f54a9457acc807f0cc98145f498ed525`) with post-preview.3 **recovery consistency and handoff attribution hardening** (`7bb9233`, `1f0ff0c`; `srcChangedFromPreview: true`). Fully local-first and offline-capable with zero telemetry, no mandatory watchers, and no paid APIs.

## Highlights Since `v1.8.0`

### 1. Recovery Consistency & Multi-Task Handoff Attribution (New Since `preview.3`)
- **Unified task-scoped memory projection (`projectMemoryRecord()` in `src/harness/taskProjection.ts`)**: Applies deterministic supersession filtering across `content`, `intent`, `errorsAndFixes`, `artifacts`, and `evidence` paths identically in MCP `task_grounded_query` (`src/mcp/taskTools.ts`), CLI `recover` (`src/cli/recoverCommand.ts`), and CLI `handoff` (`src/cli/handoffCommand.ts`).
- **Surviving-statement projection & explicit acceptance (`splitStatementUnits()` in `src/harness/taskProjection.ts`, `src/cli/handoffCommand.ts`)**: Splits text across line, pipe (`|`), sentence, and semicolon boundaries; evaluates supersession across **all active tasks**; preserves surviving statements with per-task `retiredBy` attribution; and requires **explicit acceptance** (`acceptedBy`) rather than silently attributing non-retired statements in mixed records to a task.
- **Active-pin decision classification (`src/harness/taskContext.ts`)**: `decisionPins` evaluates only `activePins` (excluding `SUPERSEDED` pins).
- **Task-scoped recovery snapshot filtering (`src/harness/sessionRecovery.ts`)**: Filters `activeFile` and `modifiedFiles` through `projection.eligible(...)` when building task-scoped recovery snapshots.
- **Valid JSON stdout with `--write` (`src/cli/program.ts`)**: `recover --format json --write <path>` prints its confirmation notice to `stderr` so `stdout` stays valid JSON; clarifies `--explain` help text (`not a complete retrieval trace`).
- **Regression suite**: Adds `tests/recoveryConsistency.test.ts` (846 lines).

### 2. Modular 7-View Local Dashboard (`preview.3`)
- Standalone `hypersabmemory dashboard` (loopback-only `http://127.0.0.1:4321`, **does not** start `FileWatcherHook` or periodic auto-checkpoints) with `Overview`, `Memories`, `Tasks`, `Continuity`, `History`, `Diagnostics`, and `Settings`.
- Adds bounded, loopback-guarded `/api/memories` (search, category/state filtering, `superseded` visibility, forgotten exclusion, secret redaction) and `/api/diff` (`HEAD` comparison).
- Preserves selected `--task <id>` across all three copyable Continuity commands via `safeTaskId()`, and matches CLI `isFreshCleanActiveClaim` warning semantics.
- **Safety notice**: Inspection endpoints are read-only, except the **History** view exposes a **destructive `Roll back…` operation** (`POST /api/rollback`, guarded by loopback `Host`, `application/json`, `x-hypersabmemory`, and a confirmation dialog).
- Public dashboard screenshots (`docs/dashboard.png`, `docs/dashboard-tasks.png`, `docs/dashboard-continuity.png`) pinned at commit `8b4e1aa3e760966758145b99b686fe41530f694c`.

### 3. Session-Bound Leases, Crash-Consistent Persistence & Supersession Precision (`preview.2`)
- **Session-bound lease credentials (`src/memory/sessionCredentials.ts`, `src/memory/taskLedger.ts`)**: Separates reusable `agentId` from per-session `(sessionId, leaseToken)`. Private 256-bit tokens live outside the repo under OS user-private state (`0o700`/`0o600`); only the SHA-256 hash lives in `tasks-coordinator.sqlite`. Blocks same-`agentId` active takeovers and silent revision/generation adoption across CLI, `recover --claim`, MCP (`full`/`relay`), and `RelayLifecycleEngine`.
- **Crash-consistent persistence (`tasks-journal.sqlite` + `tasks-coordinator.sqlite` + `tasks.json`)**: Writes a durable `synchronous = FULL` journal intent under a `BEGIN IMMEDIATE` writer lock before replacing `tasks.json`, with deterministic roll-forward/rollback and explicit `TASK_COMMIT_UNCERTAIN` / `bindingMode: "uncertain"` surfacing on divergence.
- **Deterministic Unicode-aware supersession (`src/harness/taskProjection.ts`)**: NFC normalization, collapsed whitespace, `\p{L}\p{N}_` boundaries, hyphenated identifier protection, negation and scope-qualifier exemptions, and `filterStatementLines()` mixed-line filtering.
- **Contradictory decision & corrupt graph visibility**: `decisionPins` marks conflicting decisions `DRIFTED`; corrupt/unreadable `graph.json` sets `corrupt: true` with an explicit warning.

### 4. Session Continuity, Compression & Search Performance (`preview.1`)
- **Secret-redacted session recovery (`.hypersabmemory/session_recovery.json`, `schemaVersion: 2`)**: Tracks bounded relative paths, task metadata, and lifecycle outcomes with explicit `observed` / `inferred` / `unknown` provenance, NUL-delimited Git porcelain parsing, and `.corrupt.bak` backup on corrupt snapshots.
- **One-command cross-agent recovery (`hypersabmemory recover`)**: Supports `--agent <id> --claim`, `--format text|handoff|markdown|json`, overwrite-safe `--write <path>` (`flag: 'wx'`), strict `--budget`, `--cwd`, `--json`, and `--explain`.
- **Context compression (`src/harness/tokenCompressor.ts`)**: Fixes `0–24` token overflow, adds surrogate-pair-safe `sliceUtf16Safe()`, and priority-based `compressStructuredSections()`.
- **Snapshot-cached hybrid search (`src/memory/hybridSearch.ts`)**: Inverted posting index keyed by `ActiveMemorySnapshotToken` (`2.27×` BM25 warm avg, `9.47×` fused warm avg on a 500-record corpus).
- **Strict auto-supersession & non-polluting watcher**: Removes the 48-char prefix heuristic from `TemporalMemoryEngine.remember()`; bounds `FileWatcherHook` tracking (`200` files) with trailing-edge debounce (`150 ms`) and stops persisting ephemeral file events as durable `architecture` facts.

### 5. Maintenance & Packaging
- Excludes `!dist/eval/relayProof.*` alongside existing internal eval fixture exclusions in `package.json`.
- Resolves dev-only `vite` advisory `GHSA-p4f5-76q4-ffq7` (`npm audit` = `0` vulnerabilities).
- Aligns GitHub Actions to Node.js 24-native majors (`actions/checkout@v7`, `actions/setup-node@v6`, `actions/upload-artifact@v7`, `actions/download-artifact@v8`).

## Installation

Requires **Node.js `>= 20`**. Python 3 is optional (used only for isolated stdlib `ast` parsing in `--surgical` edit slices).

```bash
npm install --save-dev hypersabmemory
npx hypersabmemory setup --mcp-only
npx hypersabmemory doctor
```

Or run directly:

```bash
npx -y hypersabmemory setup --mcp-only
npx -y hypersabmemory dashboard
```

See [README.md](../README.md), [docs/DEMO_V190.md](DEMO_V190.md), [docs/AGENT_HANDOFF.md](AGENT_HANDOFF.md), and [docs/KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md).

## Compatibility & Known Limitations

- `tasks.json` remains `schemaVersion: 1` with unchanged keys for mixed-version readability; older writers mutating `tasks.json` out-of-band while a session-bound lease exists trigger fail-closed `OWNERSHIP_CONFLICT`.
- Periodic auto-checkpoints remain **off by default** until `hypersabmemory watch` is explicitly started.
- Historical preview notes remain preserved in [RELEASE_NOTES_v1.9.0-preview.1.md](RELEASE_NOTES_v1.9.0-preview.1.md), [RELEASE_NOTES_v1.9.0-preview.2.md](RELEASE_NOTES_v1.9.0-preview.2.md), and [RELEASE_NOTES_v1.9.0-preview.3.md](RELEASE_NOTES_v1.9.0-preview.3.md).
- No new live paid-API or multi-model benchmarks were run for `v1.9.0`; deterministic offline suites and reused `v1.8.0` / `v1.7.0` matched benchmarks are disclosed explicitly in `docs/acceptance/v1.9.0-acceptance.json`.
- See [docs/KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md) for deterministic supersession boundaries, native hook limits, redaction bounds, and static test attribution limits.
