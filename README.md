# HyperSABMemory

A **local-first, git-native context harness and memory engine for AI coding agents**.

Agents lose project context across chat resets and spend tokens re-reading files every session. HyperSABMemory stores dated decisions, active task checkpoints, and source-checked references inside your workspace (plus optional local git checkpoints you control). Core memory operations run locally. The optional Codex benchmark uses your account and network.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml/badge.svg)](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hypersabmemory.svg)](https://www.npmjs.com/package/hypersabmemory)

![Codex to Gemini on Research Radar](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/main/docs/agent-teleportation.gif)

**45-second edited replay** from an isolated Research Radar checkout. The CLI showed the changed pytest setting. Gemini received a drift warning, checked the file and fixed three missed deadline checks. Seven tests passed on its first pytest run.

![Agent Relay Timeline after the patch](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/main/docs/agent-relay.png)

Use a separate workspace for each storage version. See [Windows setup and migration notes](docs/EXPERIMENTAL_INSTALL.md).

## What's new in 1.9.0

Stable release (`latest` candidate — promoted from `v1.9.0-preview.3` with post-preview.3 recovery consistency and handoff attribution hardening, `srcChangedFromPreview: true`). Combines **session-bound task continuity**, **crash-consistent recoverable persistence**, **Unicode-aware supersession precision**, **task-scoped handoff attribution**, **snapshot-cached hybrid search**, and a **modular 7-view local dashboard** — with zero telemetry, no mandatory watchers, and no paid APIs.

- **Start here**: [Release notes](docs/RELEASE_NOTES_v1.9.0.md) | [90-second demo](docs/DEMO_V190.md) | [Known limitations](docs/KNOWN_LIMITATIONS.md) | [Agent handoff guide](docs/AGENT_HANDOFF.md)

![HyperSABMemory Overview Dashboard](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard.png)

Launch the standalone dashboard at any time (no watcher activated, strictly bound to `127.0.0.1`):

```bash
npx -y hypersabmemory dashboard
```

- **Hardened recovery & handoff consistency (new since `preview.3`)**:
  - **Unified task-scoped memory projection (`projectMemoryRecord()`)** enforces deterministic supersession filtering across `content`, `intent`, `errorsAndFixes`, `artifacts`, and `evidence` paths identically in MCP `task_grounded_query`, CLI `recover`, and CLI `handoff`.
  - **Surviving-statement projection & multi-task attribution (`splitStatementUnits()`)** evaluates statements across line, pipe, sentence, and semicolon boundaries against all active tasks, preserves surviving statements with `retiredBy` attribution, and requires explicit acceptance (`acceptedBy`) for mixed records.
  - **Active-pin classification & clean JSON output**: `decisionPins` ignores `SUPERSEDED` pins; `sessionRecovery` filters `activeFile`/`modifiedFiles` by task eligibility; `recover --format json --write` routes its write confirmation to `stderr` so `stdout` stays valid JSON.
- **Modular 7-view local dashboard (`preview.3`)**:
  - **Overview**, **Memories** (paginated, searchable, active/superseded filtering via `/api/memories`), **Tasks** (multi-task ownership & `Handoff →`), **Continuity** (task-scoped copyable commands preserving `--task <id>`, `isFreshCleanActiveClaim` active-lease warning parity, `[stale]` drift alerts), **History** (`/api/diff` vs `HEAD` plus guarded destructive `Roll back…`), **Diagnostics** (context budget, relay traces, graph, swarm), and **Settings** (theme + opt-in 10s auto-refresh).
- **Session-bound lease ownership & crash-consistent persistence (`preview.2`)**:
  - Set `HYPERSABMEMORY_SESSION_ID` once per terminal/session (or pass `--session <id>`). Binds `agentId` + `sessionId` + SHA-256 hash of a private 256-bit `leaseToken` (kept outside the repo at `0o700`/`0o600`) in `tasks-coordinator.sqlite`.
  - Durable `synchronous = FULL` journal (`tasks-journal.sqlite`) + `BEGIN IMMEDIATE` coordinator lock before replacing `tasks.json`, with deterministic roll-forward/rollback and explicit `TASK_COMMIT_UNCERTAIN` reporting.
- **One-command cross-agent recovery, compression & search (`preview.1`)**:
  - Automatic secret-redacted task-scoped snapshots (`.hypersabmemory/session_recovery.json`, `schemaVersion: 2`), `hypersabmemory recover` (`--claim`, `--format text|handoff|markdown|json`, overwrite-safe `--write`), `0–24` token compression overflow fix, and snapshot-cached hybrid search (`2.27×` BM25 warm avg, `9.47×` fused warm avg on a 500-record corpus).
  - Strict automatic supersession (normalized content + equivalent structured metadata only) and non-polluting, bounded (`200` files), debounced (`150 ms`) `FileWatcherHook`.

| Tasks view (multi-task selection & drift) | Continuity view (task-scoped handoff & recovery) |
| --- | --- |
| ![Tasks view](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-tasks.png) | ![Continuity view](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-continuity.png) |

> **Safety notice (not strictly read-only):** Dashboard inspection endpoints (`/api/status`, `/api/memories`, `/api/tasks`, `/api/tasks/traces`, `/api/recovery`, `/api/context`, `/api/graph`, `/api/swarm`, `/api/history`, `/api/diff`) are read-only. However, the **History** view exposes a **destructive `Roll back…` action** (`POST /api/rollback`, guarded by loopback `Host`, `application/json`, `x-hypersabmemory`, and a confirmation dialog) that resets Git to the selected commit, discards uncommitted tracked changes, and removes later commits from the current branch.

## What's new in 1.9.0-preview.3 (historical preview)

Prior preview release that introduced the redesigned modular 7-view local dashboard (`Overview`, `Memories`, `Tasks`, `Continuity`, `History`, `Diagnostics`, `Settings`), task-ID preservation across all three copyable Continuity commands, and CLI `isFreshCleanActiveClaim` active-claim warning parity. See [Release notes](docs/RELEASE_NOTES_v1.9.0-preview.3.md) | [5-minute testing workflow](docs/PREVIEW_TESTER_GUIDE.md) | [Feedback template](.github/ISSUE_TEMPLATE/preview_feedback.md).

## What's new in 1.9.0-preview.2

Hardens **session-bound lease ownership**, **supersession precision & mixed-statement preservation**, and **crash-consistent recoverable persistence** on top of `v1.9.0-preview.1` — fully local-first and offline-capable (no mandatory cloud/paid APIs).

- **Start here**: [90-second demo](docs/DEMO_V190.md) | [5-minute external tester guide](docs/PREVIEW_TESTER_GUIDE.md) | [Release notes](docs/RELEASE_NOTES_v1.9.0-preview.2.md) | [Feedback template](.github/ISSUE_TEMPLATE/preview_feedback.md)

- **Session-bound lease ownership (zero plaintext tokens in repos)**:
  - Set `HYPERSABMEMORY_SESSION_ID` once per terminal/session (or pass `--session <id>`). Each lease binds `agentId` + `sessionId` + a private 256-bit `leaseToken` stored under your OS user-private state root (`0o700`/`0o600`). Only its SHA-256 hash lives in `tasks-coordinator.sqlite`.
  - Blocks same-`agentId` active takeovers (`CLAIM_CONFLICT`) and prevents silent adoption of newer `revision` / `leaseGeneration` across CLI, `recover --claim`, MCP, and `RelayLifecycleEngine`.
- **Crash-consistent recoverable persistence (`tasks-journal.sqlite` + `tasks-coordinator.sqlite` + `tasks.json`)**:
  - Writes a durable `synchronous = FULL` prepared journal intent before replacing `tasks.json`, holding the OS-kernel-enforced SQLite `BEGIN IMMEDIATE` writer lock across the entire mutation. Reopening after interruption deterministically rolls forward or rolls back, surfaces explicit `TASK_COMMIT_UNCERTAIN` / `bindingMode: "uncertain"` outcomes on divergence, and never silently downgrades interrupted session-bound claims to legacy leases.
- **Retired next-action & mixed-statement supersession precision**:
  - Centralizes projected `nextAction` handling inside `projectTask()` across all 5 MCP context modes (`standard`, `brief`, `compact`, `adaptive`, `surgical`), CLI, `recover`, `handoff`, hooks, and dashboard.
  - Preserves independently meaningful neighboring statements within the same line (`Use old cache. Keep timeout at 5s.` → `Keep timeout at 5s.`) and across multiple lines, covering punctuation, exceptions, negations, and Unicode while keeping raw stores and source bytes untouched.
- **One-command cross-agent recovery (`hypersabmemory recover`)**:
  ```bash
  export HYPERSABMEMORY_SESSION_ID="codex-s2"                 # Or PowerShell: $env:HYPERSABMEMORY_SESSION_ID='codex-s2'
  hypersabmemory recover                                      # Concise status, warnings & next action
  hypersabmemory recover --format handoff --write HANDOFF.md  # Portable Markdown for non-MCP hosts
  hypersabmemory recover --agent codex --claim                # Safe session-bound lease switch
  hypersabmemory recover --format json --explain              # Observed/inferred/unknown + retention policy
  ```
- **Automatic secret-redacted session recovery (`.hypersabmemory/session_recovery.json`)**: Incrementally records bounded relative file paths, redacted task metadata, and lifecycle outcomes from `FileWatcherHook`, authenticated `RelayLifecycleEngine` transitions, and `taskWorkflow`. Distinguishes **observed**, **inferred**, and **unknown** fields honestly — never fabricates missing objectives or stores secrets/transcripts.
- **Intelligent context compression**: Fixes the reproduced `TokenCompressor.compressText()` token overflow at budgets `0–24`, adds surrogate-pair-safe `sliceUtf16Safe()` and priority-based `compressStructuredSections()`, and protects objectives, blockers, next actions, warnings, and delimiters in `contextBlock`, `contextHarness`, `handoff`, and `recover`.
- **Faster snapshot-cached hybrid search**: `HybridSearchEngine` caches an inverted posting index keyed by `ActiveMemorySnapshotToken` (invalidated immediately on writes, forgets, supersedes, and external same-size/same-mtime rewrites) and eliminates double tokenization in fused `search()`. On a 500-record corpus: BM25 warm avg `4.69 ms → 2.07 ms` (`2.27×`), fused `search()` warm avg `21.41 ms → 2.26 ms` (`9.47×`).
- **Dashboard Session Continuity**: Adds read-only loopback-guarded `GET /api/recovery` and an XSS-escaped **Session Continuity** card in `hypersabmemory dashboard`. See [docs/AGENT_HANDOFF.md](docs/AGENT_HANDOFF.md) for host capability limits across Codex, Claude Code, and Gemini/Antigravity.

## What's new in 1.8.0

Stable release (`latest` candidate — promoted from published `1.8.0-preview.1` with the supersession correctness backport, `srcChangedFromPreview: true`). Adds **optional native Python AST resolution** inside opt-in `--surgical` / `surgical: true` edit slices, bounded 4-hop bidirectional traversal, exact per-edge provenance validation, sanitized per-tool telemetry, hardened sandbox preflight teardown, and deterministic active-decision supersession projection across CLI and all MCP modes. Python 3 is **optional** with graceful fallback to source-pinned framing. Existing CLI/MCP APIs, JS/TS behavior, resource limits, and the `<= 600`-token handoff budget are preserved.

- **Safe optional Python AST (`src/harness/pythonAst.ts`)**: Uses Python's stdlib `ast` module inside an isolated `python -I -B -S` subprocess (`800 ms` timeout); never executes or imports repository code.
- **Bounded 4-hop bidirectional traversal & chain ranking**: Forward/reverse BFS up to `MAX_PYTHON_HOPS = 4` with cycle detection, cross-package import discovery, chain prioritization, and `(fromPath, toPath, symbol)` deduplication inside `<= 600` tokens.
- **Exact provenance, cache isolation & telemetry**: Binds sensitive symbol/path exemptions strictly to anchored SHA-256-verified rendered `Caller`/`Dep` lines (`relayProof.ts`); isolates `pythonExecutable: null` before cache lookups; captures sanitized per-tool metrics (`relayCodex.ts`).
- **Benchmark results (pilot scope only)**:
  - **Phase 1H.4 (3 synthetic fixtures, 18 balanced assignments, `gpt-6.3-astra`, `18/18` strict acceptance, zero retries)**: `38.73%` ratio-of-sums token reduction vs structured no-AST (`289,429` vs `472,389`) and `40.80%` vs prose summary-note (`488,865`). Applies strictly to these three synthetic fixtures.
  - **Earlier mixed `shiftgrid-python` results**: `1G.3` (`n = 2`) `C − B` mean `+262` tok (`0W/0T/2L`); `1G.6` (`n = 4`) `C − B` mean `−2,143` tok (`2W/0T/2L`); combined descriptive (`n = 6`, `7,533 s` gap) `C − B` mean `−1,341.33` tok (`2W/0T/4L`).
- **Supersession projection fix & remaining boundaries**: Deterministic exact-statement filtering (`src/harness/taskProjection.ts`) excludes superseded decisions and paths across CLI and all MCP modes (`full`, `compact`, `brief`, `adaptive`, `--surgical`, `task_grounded_query`, linked memory `statement`/`rationale`/`guidance`, and numbered excerpts) while preserving legitimate active evidence and clearly labelled `SUPERSEDED` history in `_meta` / raw stores. Paraphrases are not inferred, free-form task fields (`summary`/`nextAction`/`openIssues`/`blockers`/`completedWork`/`checks`) are not rewritten, and the frozen eval harness is unchanged. See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) (item 14) and [docs/RELEASE_NOTES_v1.8.0.md](docs/RELEASE_NOTES_v1.8.0.md).

## What's new in 1.8.0-preview.1

Opt-in developer preview (`--tag preview`; baseline for `1.8.0`). Adds **optional native Python AST resolution** inside opt-in `--surgical` / `surgical: true` edit slices, preserving existing CLI/MCP compatibility, JS/TS behavior, resource limits, and the `<= 600`-token handoff budget.

- **Safe optional Python AST (`src/harness/pythonAst.ts`)**: Uses Python's stdlib `ast` module in an isolated `python -I -B -S` subprocess (never executes or imports repository code). Supports `def`, `async def`, `class`, absolute/relative/aliased imports, `__all__` and `__init__.py` re-exports, scoped call shadowing checks, and syntax-error isolation. Python 3 is **optional** — if missing, disabled (`pythonExecutable: null`), or timed out (`800 ms`), slices fall back gracefully to source-pinned framing with a warning.
- **Bounded 4-hop bidirectional traversal & chain ranking**: Traverses forward and reverse dependencies up to `MAX_PYTHON_HOPS = 4` with cycle detection and cross-package discovery (existence-checked before batched git-ignore checks). Ranks active non-leaf call chains ahead of direct imports, facade re-exports, and redundant `__init__.py` re-exports, with deduplicated rendered lines. Existing `SURGICAL_SLICE_LIMITS` are unchanged (`maxCandidatePaths: 64`, `maxParsedFiles: 20`, `maxFileBytes: 256 KiB`, `maxTotalBytes: 1 MiB`, `maxImportDepth: 2` for JS/TS, `deadlineMs: 150`).
- **Exact per-edge provenance validation, cache isolation & sanitized telemetry**: Binds sensitive symbol/path exemptions strictly to exact SHA-256-verified rendered `Caller`/`Dep` lines (`relayProof.ts`); isolates `pythonExecutable: null` before cache lookups (`pythonAst.ts`); captures sanitized per-tool byte/read/repeat counts without raw contents or paths (`relayCodex.ts`); and hardens `probeCodexSandbox()` teardown with bounded retries.
- **Benchmark results (pilot scope only)**:
  - **Live Codex trials on synthetic fixtures (Phase 1H.4, 3 fixtures, 18 balanced assignments)** (`multihop-payroll-py`: `ABC`/`CBA`, `crosspkg-ledger-py`: `BCA`/`ACB`, `largerepo-telemetry-py`: `CAB`/`BAC`; `gpt-6.3-astra`, `18/18` strict acceptance, zero retries): **`38.73%`** ratio-of-sums token reduction vs structured no-AST (`289,429` vs `472,389`) and **`40.80%`** vs prose summary-note (`488,865`). Per-fixture `C` vs `B` / `C` vs `A`: payroll `29.45%` / `44.55%`, ledger `46.38%` / `35.83%`, telemetry `38.20%` / `41.28%`. Applies **strictly** to these live Codex trials on three synthetic fixtures.
  - **Earlier mixed `shiftgrid-python` results**: Phase 1G.3 Cohort 1 live run (`ABC`/`ACB`, `n = 2`) `C − B` mean **`+262`** tok (`0W/0T/2L`); Phase 1G.6 Cohort 2 recovery live run (`BAC`/`BCA`/`CAB`/`CBA`, `n = 4`) `C − B` mean **`−2,143`** tok (`2W/0T/2L`); combined descriptive (`n = 6`, `7,533 s` complete-block end-to-start gap, incomplete `BAC` `sg-3-1`/`sg-3-2` excluded) `C − B` mean **`−1,341.33`** tok (`2W/0T/4L`). Earlier v1.7.0 single-trial `shiftgrid-python` (0 AST edges) showed no AST lift.

See [docs/RELEASE_NOTES_v1.8.0.md](docs/RELEASE_NOTES_v1.8.0.md) for full methodology, limits, and fallback details.

## What's new in 1.7.0

Prior stable release. Legacy default `handoff` and default MCP `task_context` remain unchanged.

- **Fast zero-dep MCP stdio (`fastStdio.ts`) & `--mcp-profile relay`**: Cold handshake drops from **`1,236.6 ms` to `67.56 ms`** (`0.187 ms` warm p50). `--mcp-profile relay` exposes 4 surgical tools (**`678` est. schema tokens**, **-79.4%** vs `3,286` on `full` with 18 tools), verified against the official `@modelcontextprotocol/sdk` client (`relay` + `full`), with FIFO stdout backpressure/`drain` queueing, JSON-RPC 2.0 validation, and `initialize.protocolVersion` allowlist negotiation.
- **Opt-in verified AST edit slice** (`hypersabmemory handoff --task <id> --surgical`, MCP `hypersabmemory_task_context({ surgical: true })`): Defaults to `full` (SHA-256 pinned edges, body-aware target excerpts past leading imports, preserved `decisions`, portable `Reported check` paths, conservative `<= 600` token cap). Pass `--slice-mode framing-only` for ablation.
  - **`dev-blocks-r3` (`16/16` PASS, `gpt-6.3-astra`)**: **+33.3% fewer tools / +24.7% fewer tokens** vs v1.6.1 (**+40.0% tools / +30.0% tokens** vs cold).
  - **Wave 1 Part A (`16/16` PASS, seed `1700` whole-block 95% CI)**: **+12.73% `[+2.04%, +22.70%]`** vs `summary-note` (`+7.87% [-2.00%, +17.34%]` vs `cold`; `+6.08% [-19.06%, +24.83%]` vs `capsule-1.6.1`).
  - **Wave 1 Part B (`6/6` PASS, v2 immutable oracle `oracleModified: false`)**: TS/ESM `invoicekit-ts-esm` (11 AST edges) beat `summary-note` (`58,880` vs `73,617` tok, 3 tools each); Python `shiftgrid-python` fell back gracefully with **0 AST edges** and showed **no AST lift** on single-trial `shiftgrid-python` (`94,834` tok / `5` resps vs `57,339–58,537` tok / `4` resps).
- **Mission Control Trace UI**: On-demand `/api/tasks/traces` timeline in `hypersabmemory dashboard` with XSS escaping, explicit missing-trace empty states, manual Refresh, and opt-in auto-refresh pausing on `visibilitychange`.
- **Reversible setup & `--zero-tax`**: Transactional `setup`/`remove` preserves user-edited configs and `.hypersabmemory/` data by default (`remove --purge-data` for store deletion). `setup --zero-tax` wires `--mcp-profile relay` and skips static `AGENTS.md`.
- **Experimental opt-in surfaces**: `--native-hooks` (advisory/no-op without authenticated `channelToken`; `recordObservedCheckpoint` is library-only) and `HSM_EXPERIMENTAL_WRITE_FENCING=1` (SQLite WAL edit claims, off by default).

## What's new in 1.7.0-preview.1

Opt-in developer preview (`--tag preview`). Legacy default `handoff` and default MCP `task_context` remain unchanged.

- **Opt-in verified AST edit slice** (`hypersabmemory handoff --task <id> --surgical`, MCP `hypersabmemory_task_context({ surgical: true })`): Now defaults to `full` (verified AST slice, `<= 600` est. tokens, dynamic MCP wrapper parity, current-target excerpt retention on Drift). Pass `--slice-mode framing-only` / `sliceMode: "framing-only"` for ablation and comparison. On `dev-blocks-r3` (2 counterbalanced development blocks, 16 trials on `gpt-6.3-astra`), AST slices measured **+33.3% fewer tools**, **+27.3% fewer responses**, **+24.7% fewer tokens**, and **+17.3% faster** vs v1.6.1 capsules (**+40.0% tools / +30.0% tokens** vs cold, **16/16 oracle pass**). Held-out multi-repo validation is scheduled before stable `v1.7.0`.
- **Reversible setup & `--zero-tax`**: Transactional `setup`/`remove` preserves user-edited configs and `.hypersabmemory/` task/memory data by default (pass `remove --purge-data` for destructive store deletion) and removes legacy cold Codex Node->npx hooks. `setup --zero-tax` skips static `AGENTS.md`. **Zero-tax boundary**: warm MCP dispatch is `<= 20 ms` / `0` idle text, while cold MCP startup (~1.2-1.3s) and `3,286` est. tool-schema tokens require a persistent connection + host-deferred schema discovery.
- **Experimental / opt-in preview surfaces**:
  - `--native-hooks`: warm Codex `mcp_tool` lifecycle hook contract (`hypersabmemory_lifecycle_event` is advisory/no-op without an authenticated `channelToken`; `recordObservedCheckpoint` is library-only).
  - Experimental SQLite WAL edit claims (`HSM_EXPERIMENTAL_WRITE_FENCING=1`, off by default).
  - Persisted `/api/tasks/traces` dashboard endpoint.

## What's new in 1.6.0

Resume work across coding agents with a compact handoff that identifies the edit target, failed approaches, and changes since the previous checkpoint.

- **Time-Travel Drift Engine** checks SHA-256 pins and labels them VERIFIED, DRIFTED, or SUPERSEDED. Eligible changed files include a bounded Git diff.
- **Active Dead-End Quarantine** flags rejected approaches with their failure signatures. A changed target hash lifts the warning.
- **2 ms Zero-Tax Gate** returned zero injected tokens on unrelated requests. The two measured MCP medians were 2.18 and 1.86 ms, below the 25 ms gate.
- **Session ROI Receipt + Relay Dashboard** shows handoffs, pin status, quarantine counts, recovery time and estimated cold-read savings. Open it with `hypersabmemory dashboard`.

### Matched Codex benchmark

Two counterbalanced pairs per scenario on the 29-file ParcelDesk fixture at [602e630](https://github.com/framesxsab/HyperSABMemory/commit/602e63016aaf552b5c43f0bebb5798389ce336cd). All 12 arms passed. Each cell gives mean calls / wall seconds / total input and output tokens, with tokens rounded to whole numbers.

| Scenario | Arm | Agent B recovery | Full A+B |
|---|---|---|---|
| Dead-End | Baseline | 5.5 / 46.93 / 141,825 | 7.5 / 70.93 / 217,074 |
| Dead-End | HSM | 4.5 / 38.87 / 135,267 | 6.5 / 63.09 / 210,516 |
| Drift | Baseline | 5 / 51.05 / 151,699 | 8 / 79.74 / 250,403 |
| Drift | HSM | 4.5 / 38.70 / 135,781 | 7.5 / 67.55 / 234,486 |

Recovery averaged 17.2% faster on Dead-End and 24.2% faster on Drift. These are small synthetic comparisons using real Codex sessions. Results may vary. Run `hypersabmemory bench --pairs 2 --json` with a signed-in Codex CLI to reproduce the comparison using your quota.

## Why it is different

| Capability | What you get |
|---|---|
| Local memory & decision log | Dated architecture notes, bug fixes, and decisions persisted locally in `.hypersabmemory/` and synced across MCP, CLI, and dashboard via file-lock CAS |
| Cross-session task checkpoints | Durable task capsules (`hypersabmemory_task_create`, `task_claim`, `task_checkpoint`, `task_context`) with lease fencing and SHA-256 source freshness checks |
| Token-budgeted context block | Capped <= 1,500 estimated tokens for the context header and <= 600 tokens for compact task/CLI handoffs |
| Optional local git checkpoints | Manual snapshots (`checkpoint`) or opt-in watcher (`watch`) with read-only `diff` preview and safety-checkpointed `rollback` (never pushes) |
| External structural graph support | Consumes a local `graph.json` when present; it does not build an AST index of source code by itself |
| Swarm coordination | Local file locks and broadcasts for parallel subagents sharing a repository |

Automatic checkpoints stage all trackable changes at the repository root when enabled. Review your ignore rules for secrets and generated files before turning on `watch`.

## Install in any project

Requires **Node 20+**. **Python 3** is optional (used solely for isolated stdlib `ast` parsing of `.py` files in `--surgical` edit slices; gracefully falls back when absent).

### Release channels (`latest` vs `preview`)

- **Stable channel** (`latest`, recommended):
  ```bash
  npm install --save-dev hypersabmemory
  npx hypersabmemory setup
  ```
  Or run directly without modifying `package.json`:
  ```bash
  npx -y hypersabmemory setup
  ```
- **Developer preview** (check the published version with `npm view hypersabmemory dist-tags.preview`):
  ```bash
  npx -y hypersabmemory@preview setup
  ```

> **Want only MCP wiring without extra IDE rule files?** Pass `--mcp-only`:
> ```bash
> npx -y hypersabmemory setup --mcp-only
> ```

### What `setup` does

1. **Writes local MCP configs** (`.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`) atomically with rollback while preserving existing servers and **JSONC comments / trailing commas** (rejecting only malformed syntax or symlinks fail-closed).
2. **Preserves Git-tracked instruction files** (`AGENTS.md`, `CLAUDE.md`, `.windsurfrules`, `.github/copilot-instructions.md`, `.claude.json`) by default unless you pass `--inject-tracked`. Untracked or new workspaces receive managed harness rules (unless `--mcp-only` is passed) without overwriting existing custom text.
3. **Initializes local memory** under `.hypersabmemory/` and excludes it automatically via `.git/info/exclude` so memories stay out of your Git commits.
4. **Seeds initial workspace context** from `README.md`, `package.json`, and recent Git history without creating any Git commit. Pass `--checkpoint` if you want one initial local commit (`GENESIS <hash>`). Periodic auto-checkpoints stay **off** until you explicitly run `npx hypersabmemory watch`.

## 2-Minute Quick-Start

1. **Setup & verify** (confirms Git worktree, store containment, JSON/JSONC MCP configs, and live stdio MCP handshake):
   ```bash
   npx -y hypersabmemory setup --mcp-only
   npx hypersabmemory doctor
   ```
   Then reload your IDE or add in Claude Code (`claude mcp add hypersabmemory -- npx -y hypersabmemory mcp`).

2. **Capture & recall a project decision**:
   ```bash
   npx hypersabmemory remember "Use Postgres advisory locks for cron workers" -c decision --artifact src/jobs/lock.ts --next "Add timeout test"
   npx hypersabmemory list -q "advisory locks"
   ```

3. **Start a tracked task & recover cleanly across sessions (CLI or MCP)**:
   - CLI:
     ```bash
     npx hypersabmemory task start "Fix auth timeout" --source src/auth.ts --next "Add retry test" --agent claude-code
     npx hypersabmemory task release --next "Codex: run auth tests" --agent claude-code
     npx hypersabmemory recover --agent codex --claim
     ```
     Note: `recover` reports `git_only` (or `empty`) until a task is created with `task start` (or MCP `task_create`) or a watcher snapshot exists. Releasing a task records a clean handoff; checking `recover` while a lease is still active shows an active-lease note rather than hiding the unreleased state.
   - MCP: Agent A calls `hypersabmemory_scope_sources` -> `hypersabmemory_task_create` -> `hypersabmemory_task_checkpoint`; Agent B restores state in one call with `hypersabmemory_task_context({ compact: true })`.

4. **Inspect everything in the local dashboard** (standalone — no watcher or auto-commits started):
   ```bash
   npx hypersabmemory dashboard               # opens http://127.0.0.1:4321 (loopback only)
   ```
   Check **Overview** for the active objective and context budget, **Tasks** to switch between multiple tasks via `Handoff →`, and **Continuity** to copy task-scoped `recover` / `handoff --surgical` commands and review `[stale]` drift warnings.

5. **Generate a cross-agent handoff brief (CLI)**:
   ```bash
   npx hypersabmemory handoff          # paste-ready <= 600-token brief (active focus, tasks, facts, next steps, checkpoints)
   npx hypersabmemory handoff --story  # deterministic captain's-log retrospective
   ```
   To teach agents to check `hypersabmemory_task_context` automatically on resume, copy the snippet in [docs/AGENT_HANDOFF.md](docs/AGENT_HANDOFF.md).

6. **Clean uninstall**:
   ```bash
   npx hypersabmemory remove
   ```
   Strips HyperSABMemory markers (preserving custom user text), removes `hypersabmemory` from JSON/JSONC MCP files (preserving other servers and comments), deletes unmodified empty generated rule files, and **preserves `.hypersabmemory/` task and memory data by default**. Pass `--purge-data` to explicitly delete `.hypersabmemory/`.

## Agent tools (18 MCP tools + 3 MCP resources)

The `full` MCP profile exposes **18 tools** (17 interactive tools listed below plus the internal opt-in `hypersabmemory_lifecycle_event` hook receiver used with `--native-hooks`); `--mcp-profile relay` exposes 4 tools.

| Tool | What it does |
|---|---|
| `hypersabmemory_get_context` | Idle calls return empty text unless `query` matches one short active memory by exact phrase with two distinct search terms. Use `full: true` for the header. Open tasks and explicit file requests retain the header. |
| `hypersabmemory_remember` | Save a decision / architecture / bug fact (with optional `intent`, `artifacts`, `errorsAndFixes`, `nextSteps`) |
| `hypersabmemory_query` | Search active memories (hybrid BM25 + optional graph hints) |
| `hypersabmemory_query_evidence` | Retrieve bounded recorded memories and hash-checked source excerpts |
| `hypersabmemory_forget` | Invalidate a fact (dropped from Context Block) |
| `hypersabmemory_context_block` | Authoritative live packed dated facts for current memory |
| `hypersabmemory_inject_adapters` | Re-sync native IDE rule files with non-authoritative point-in-time snapshot (`preserveTrackedFiles` defaults `true`) |
| `hypersabmemory_checkpoint` | Manual Git snapshot of the working tree (never pushes) |
| `hypersabmemory_scope_sources` | Discover project scope docs with local SHA-256 hashes |
| `hypersabmemory_task_create` | Create a durable task capsule with goal, constraints, acceptance criteria, and source refs |
| `hypersabmemory_task_claim` | Acquire, renew, or release an exclusive 10-minute task lease |
| `hypersabmemory_task_checkpoint` | Record revision-checked task progress, decisions, and evidence paths |
| `hypersabmemory_task_context` | One-call cross-session task restoration (`compact: true` for <= 600-token projection) |
| `hypersabmemory_task_grounded_query` | Search task sources and verify supported exact claims against captured SHA-256 hashes |
| `hypersabmemory_broadcast` | Share a finding with parallel subagents |
| `hypersabmemory_claim_task` | Acquire/release an exclusive swarm file lock |
| `hypersabmemory_sync_swarm` | Pull live file locks, broadcasts, and session ID |

Resource-aware clients can also read `hypersabmemory://context-block` (authoritative live current memory), `hypersabmemory://memory-log` (historical/outdated `Memory.md` notes with stale/ambiguous index sections withheld), and `hypersabmemory://tasks` via MCP `resources/list` + `resources/read`.

See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) for current deterministic-verification bounds, static test attribution limits, and JSON/JSONC handling details.

## Everyday commands

```bash
npx -y hypersabmemory setup            # initialize store, MCP configs, and untracked rule adapters
npx -y hypersabmemory setup --mcp-only # wire MCP configs + local store without creating rule files
npx hypersabmemory connect                 # wire .cursor/mcp.json, .mcp.json, .vscode/mcp.json only
npx hypersabmemory status                  # inspect per-host MCP wiring, local counters, and tools
npx hypersabmemory doctor                  # read-only health check incl. live stdio MCP handshake
npx hypersabmemory remember "fact"         # save a memory from the terminal
npx hypersabmemory list -q "search"        # list / recall active memories
npx hypersabmemory forget <id>              # invalidate a memory by id
npx hypersabmemory handoff                 # paste-ready forward brief (--story for retrospective)
npx hypersabmemory dashboard               # dashboard only — http://127.0.0.1:4321 (no watcher)
npx hypersabmemory watch --interval 3      # opt-in file watcher + periodic local git checkpoints
npx hypersabmemory watch --dashboard       # opt-in watcher + periodic checkpoints + live dashboard
npx hypersabmemory checkpoint "reason"     # manual local git snapshot
npx hypersabmemory history -n 10           # list recent checkpoints
npx hypersabmemory diff <hash>             # preview what a rollback would change (read-only)
npx hypersabmemory rollback <hash>         # safety-checkpointed reset to a checkpoint hash
npx hypersabmemory remove                  # clean uninstall: markers, MCP entries, generated adapters (preserves .hypersabmemory/; add --purge-data to delete)
npx hypersabmemory handoff --task <id> --surgical # opt-in <=600-token verified AST slice (add --slice-mode framing-only for ablation)
npx hypersabmemory setup --zero-tax        # skip static AGENTS.md and report schema/rule token overhead
npx hypersabmemory mcp                     # stdio MCP server (launched by your IDE)
```

The live dashboard binds strictly to `127.0.0.1`. Checkpoints stay **local** — HyperSABMemory never runs `git push`. If current edits overlap files from a rolled-back checkpoint, the context header includes a `[GHOST]` warning (opt out with `HYPERSABMEMORY_GHOST_PATHS=off`).

## Local benchmarks

`hypersabmemory bench --pairs 2 --json` compares cold Codex sessions on a shipment retry, a changed payment provider and an unrelated one-shot request. It uses your signed-in Codex account and quota. Omit `--json` for a terminal scorecard. See [measurement definitions and trace limits](docs/WORKFLOWS.md#reproduce-the-relay-benchmark).

Deterministic fixture recall (`npm run eval`) and synthetic repository baseline latency (`npm run eval:baseline`) run in CI:

| Gate | Threshold |
|---|---|
| Active-fact recall (`eval`) | >= 0.80 required (0 forgotten-fact leaks) |
| Context header size | <= 1500 estimated tokens enforced |
| Synthetic grounded search latency (`eval:baseline`) | < 100 ms p95 |

These deterministic suites verify memory invalidation and search bounds locally; see [docs/V2_BASELINE.md](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/V2_BASELINE.md) for methodology details.

## Architecture

```mermaid
flowchart LR
    subgraph IDE["Your editor (Cursor / Claude Code / VS Code / Windsurf / Copilot)"]
        MCP["MCP stdio server"]
        RULES["Optional rule files"]
    end
    subgraph CORE["HyperSABMemory core (local .hypersabmemory/)"]
        HARNESS["Context harness (<= 1500 tokens)"]
        MEM["Temporal memory store (CAS lock)"]
        TASKS["Task ledger (leases + SHA-256 sources)"]
        FUSION["Hybrid search + optional graph.json"]
        SWARM["Swarm locks & broadcasts"]
    end
    subgraph GIT["Your repository"]
        SNAP["Manual / watch git checkpoints (never pushed)"]
    end
    MCP --> HARNESS
    MCP --> TASKS
    MCP --> SWARM
    HARNESS --> MEM
    MEM --> FUSION
    WATCHER["Opt-in watch command"] --> SNAP
    SNAP --> ROLLBACK["Diff preview + guarded rollback"]
```

## Daily engineering task workflows

Coordinate multi-step work across sessions, Codex CLI, and Gemini/Antigravity without reading raw ledger files:

```bash
hypersabmemory task start "Fix cursor pagination" --source src/routes.ts
hypersabmemory task checkpoint --done "Fixed slice boundary" --check "vitest 12/12 passed"
hypersabmemory task release --summary "Ready for review" --next "Verify diff and close"
hypersabmemory task resume <id> --capsule
```

See [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and the runnable script [examples/workflows/cross-agent-handoff.mjs](examples/workflows/cross-agent-handoff.mjs).

## Develop this repo

```bash
git clone https://github.com/framesxsab/HyperSABMemory.git
cd HyperSABMemory
npm ci
npx tsc --noEmit
npm test
npm run eval
npm run package:smoke
```

CI tests Linux, Windows, and macOS across Node 20, 22, and 24. See [CONTRIBUTING.md](https://github.com/framesxsab/HyperSABMemory/blob/main/CONTRIBUTING.md).

Blueprint docs on GitHub: [Architecture.md](https://github.com/framesxsab/HyperSABMemory/blob/main/Architecture.md), [PRD.md](https://github.com/framesxsab/HyperSABMemory/blob/main/PRD.md), [Rules.md](https://github.com/framesxsab/HyperSABMemory/blob/main/Rules.md), [Phases.md](https://github.com/framesxsab/HyperSABMemory/blob/main/Phases.md).

## Privacy

Default is **local-first**: memory lives in `.hypersabmemory/` (git-excluded via `.git/info/exclude`) and local Git history. No telemetry, no outbound calls after install, and dashboard bound strictly to `127.0.0.1`.

## License

MIT © [framesxsab](https://github.com/framesxsab)
