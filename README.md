# HyperSABMemory

A **local-first, git-native context harness and memory engine for AI coding agents**.

Agents lose project context across chat resets and spend tokens re-reading files every session. HyperSABMemory stores dated decisions, active task checkpoints, and source-checked references inside your workspace (plus optional local git checkpoints you control). Local-first, no telemetry, no cloud APIs, and no network calls after install.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml/badge.svg)](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hypersabmemory.svg)](https://www.npmjs.com/package/hypersabmemory)

![HyperSABMemory live dashboard: token meter, structural knowledge graph, memory store, and git checkpoint timeline with rollback](docs/dashboard.png)

## Release Status & Channels

| Channel / Track | Version / Identity | npm Status | Notes |
|---|---|---|---|
| **Stable (`latest`)** | `1.5.0` | **Published** | Current production release on npm (`hypersabmemory@latest` / `hypersabmemory@1.5.0`). |
| **Published Preview (`preview`)** | `1.5.0-preview.3` | **Published** | Existing npm `preview` tag; recheck the registry before installing `@preview`. |
| **Qualification Candidate** | `1.6.0-preview.1` (`13f5969092aa8debf7df1ed670837d9e1a45e76e`) | **Unpublished (Publication NO-GO)** | Independently accepted for local and hosted development qualification on branch `release/1.6.0-preview.1-qualification-13f59690`. Installable only from digest-verified local archives; `latest` stays on `1.5.0`. |

### Qualification Candidate (`13f59690`) Verification Status

The latest independently accepted development candidate is frozen at commit `13f5969092aa8debf7df1ed670837d9e1a45e76e` (`release/1.6.0-preview.1-qualification-13f59690`, JSON default memory backend; experimental SQLite V2 remains separate):

- **Local development acceptance (passed):** **550/550** serial regression tests passed (`--maxWorkers=1`), including unchanged 5-second repository workload deadlines, snapshot interleaving/mutation probes, write-boundary rejections, and exact `v1.5.0` archive-to-archive upgrade checks.
- **Hosted development CI (passed):** **9/9** lanes passed across Linux, macOS, and Windows on Node 20, 22, and 24 ([GitHub Actions run 47637474530](https://github.com/framesxsab/HyperSABMemory/actions/runs/47637474530); attempt 1 passed 8/9 and a single-job retry on Windows Node 20 passed without changing any deadline or runtime code).
- **Publication remains NO-GO (pending):** Formal Profile 1 preview qualification (1 measured installed setup clean-diff gate and 28 unmeasured unseen retrieval, safety, benchmark, and live continuation criteria), hosted Release workflow replay and exact Linux publication artifact binding, independent security acceptance, and separate owner publication authorization remain outstanding.

## Why it is different

| Capability | Published `1.5.0` (`latest`) | Qualification Candidate `1.6.0-preview.1` (`13f59690`, unpublished) |
|---|---|---|
| Local memory & decision log | Dated architecture notes, bug fixes, and decisions in `.hypersabmemory/memory_store.json` with file-lock CAS, synced across MCP, CLI, and dashboard | Adds `.tombstones.ndjson` anti-resurrection journal, content-verified snapshot caching, and `recover-lock` stale sentinel recovery |
| Evidence continuity & explicit replacement | Source-checked task capsules and grounded queries | Adds creation-time SHA-256 origin pinning (`--pin-evidence` / `evidence`), `supersede` / `supersedesIds`, and `memory-history` invalidation lineage |
| Cross-session task checkpoints | Durable task capsules (`hypersabmemory_task_create`, `task_claim`, `task_checkpoint`, `task_context`, `compact: true`) with lease fencing and SHA-256 source checks | Adds `task` CLI subcommands (`start`, `list`, `show`, `resume`, `checkpoint`, `release`), explicit read-only `brief` file scoping (`includePaths` / `excludePaths`), and scoped `rememberItems` promotion |
| Token-budgeted context block | Capped <= 1,500 estimated tokens for context headers and <= 600 tokens for compact handoffs | Same token budgets, plus lean `brief` continuation views omitting empty boilerplate and current hashes |
| Optional local git checkpoints | Manual snapshots (`checkpoint`) or opt-in watcher (`watch`) with read-only `diff` and safety-checkpointed `rollback` (never pushes) | Unchanged |
| External structural graph & swarm | Consumes local `graph.json` when present (does not build an AST index itself); local swarm file locks & broadcasts | Unchanged |

Automatic checkpoints stage all trackable changes at the repository root when enabled. Review your ignore rules for secrets and generated files before turning on `watch`.

## Install in any project

Requires **Node 20+** and a working `better-sqlite3@12.9.0` prebuild or native C++ build toolchain (used for local task coordination).

### Published Stable (`1.5.0` — `latest`)

```bash
npm install --save-dev hypersabmemory@1.5.0
npx hypersabmemory setup
```

Or run directly without modifying `package.json`:

```bash
npx hypersabmemory@latest setup
```

> **Want only MCP wiring without extra IDE rule files?** Pass `--mcp-only`:
> ```bash
> npx hypersabmemory@latest setup --mcp-only
> ```

### Testing the Unpublished Qualification Candidate (`1.6.0-preview.1` at `13f59690`)

`1.6.0-preview.1` is **not** published on npm yet (do not use unversioned `npx hypersabmemory` for preview-only commands, as npm `latest` resolves to `1.5.0` and `preview` still resolves to `1.5.0-preview.3`).

To evaluate `1.6.0-preview.1` locally from a digest-verified qualification archive in an isolated prefix and invoke its explicit CLI entry (`node <prefix>/node_modules/hypersabmemory/dist/cli/index.js`), see [docs/EXPERIMENTAL_INSTALL.md](docs/EXPERIMENTAL_INSTALL.md).

### What `setup` does

1. **Writes local MCP configs** (`.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`) atomically with rollback while preserving existing servers and **JSONC comments / trailing commas** (rejecting only malformed syntax or symlinks fail-closed).
2. **Preserves Git-tracked instruction files** (`AGENTS.md`, `CLAUDE.md`, `.windsurfrules`, `.github/copilot-instructions.md`, `.claude.json`) by default unless you pass `--inject-tracked`. Untracked or new workspaces receive managed harness rules (unless `--mcp-only` is passed) without overwriting existing custom text.
3. **Initializes local memory** under `.hypersabmemory/` and excludes it automatically via `.git/info/exclude` so memories stay out of your Git commits.
4. **Seeds initial workspace context** from `README.md`, `package.json`, and recent Git history without creating any Git commit. Pass `--checkpoint` if you want one initial local commit (`GENESIS <hash>`). Periodic auto-checkpoints stay **off** until you explicitly run `npx hypersabmemory watch`.

## 2-Minute Quick-Start (Published `1.5.0`)

1. **Setup & verify** (confirms Git worktree, store containment, JSON/JSONC MCP configs, and live stdio MCP handshake):
   ```bash
   npx hypersabmemory@latest setup --mcp-only
   npx hypersabmemory doctor
   ```
   Then reload your IDE or add in Claude Code (`claude mcp add hypersabmemory -- npx -y hypersabmemory@latest mcp`).

2. **Capture & recall a project decision**:
   ```bash
   npx hypersabmemory remember "Use Postgres advisory locks for cron workers" -c decision --artifact src/jobs/lock.ts --next "Add timeout test"
   npx hypersabmemory list -q "advisory locks"
   ```

3. **Create & resume a cross-session task checkpoint (MCP)**:
   - Agent A calls `hypersabmemory_scope_sources` -> `hypersabmemory_task_create` -> `hypersabmemory_task_claim` -> `hypersabmemory_task_checkpoint`.
   - Agent B / Session B restores state in one call with `hypersabmemory_task_context({ compact: true })`.

4. **Generate a cross-agent handoff brief (CLI)**:
   ```bash
   npx hypersabmemory handoff          # paste-ready <= 600-token brief
   npx hypersabmemory handoff --story  # deterministic captain's-log retrospective
   ```
   To teach agents to check `hypersabmemory_task_context` automatically on resume, copy the opt-in block in [docs/AGENT_HANDOFF.md](docs/AGENT_HANDOFF.md).

5. **Clean uninstall**:
   ```bash
   npx hypersabmemory remove
   ```
   Strips HyperSABMemory markers (preserving custom user text), removes `hypersabmemory` from JSON/JSONC MCP files (preserving other servers and comments), deletes empty generated rule files, and removes `.hypersabmemory/`.

## Choosing the Right Retrieval Tool

| Goal | Recommended call |
|---|---|
| Repo-wide orientation & header | `hypersabmemory_get_context` (`hypersabmemory://context` in `1.5.0`, `hypersabmemory://context-block` in `1.6.0-preview.1`) |
| Full task capsule with source SHA-256 hashes | `hypersabmemory_task_context({ compact: true })` |
| Lean file-scoped continuation (`1.6.0-preview.1` candidate) | `hypersabmemory_task_context({ brief: true, includePaths: ["src/target.ts"] })` or `node $cli task show --brief --include src/target.ts` |
| Search active memories + verify file excerpts across repo | `hypersabmemory_query_evidence` |
| Strict deterministic claim/symbol check inside a task | `hypersabmemory_task_grounded_query` |

## Agent tools (17 MCP tools + 3 MCP resources)

| Tool | What it does |
|---|---|
| `hypersabmemory_get_context` | Harness header + Context Block (< 1500 estimated tokens) |
| `hypersabmemory_remember` | Save a decision / architecture / bug / symbol / general fact (`1.6.0-preview.1` candidate adds `evidence`, `supersedesIds`, `invalidationReason`) |
| `hypersabmemory_query` | Search active memories (hybrid BM25 + optional graph hints) |
| `hypersabmemory_query_evidence` | Retrieve bounded active memories and hash-checked source excerpts |
| `hypersabmemory_forget` | Invalidate a fact (dropped from Context Block and active retrieval) |
| `hypersabmemory_context_block` | Packed dated facts for current memory |
| `hypersabmemory_inject_adapters` | Re-sync native IDE rule files with current memory (`preserveTrackedFiles` defaults `true`) |
| `hypersabmemory_checkpoint` | Manual Git snapshot of the working tree (never pushes) |
| `hypersabmemory_scope_sources` | Discover project scope docs with local SHA-256 hashes |
| `hypersabmemory_task_create` | Create a durable task capsule (`1.6.0-preview.1` candidate also supports atomic `agentId` claim) |
| `hypersabmemory_task_claim` | Acquire, renew, or release an exclusive 10-minute task lease |
| `hypersabmemory_task_checkpoint` | Record revision-checked progress, decisions, evidence paths (`1.6.0-preview.1` candidate adds `release: true` and scoped `rememberItems`) |
| `hypersabmemory_task_context` | One-call cross-session restoration (`compact: true` in `1.5.0`; `1.6.0-preview.1` candidate adds `brief: true` + `includePaths`/`excludePaths` and opt-in `adaptive: true`) |
| `hypersabmemory_task_grounded_query` | Search task sources and verify supported exact claims against captured SHA-256 hashes |
| `hypersabmemory_broadcast` | Share a finding with parallel subagents |
| `hypersabmemory_claim_task` | Acquire/release an exclusive swarm file lock |
| `hypersabmemory_sync_swarm` | Pull live file locks, broadcasts, and session ID |

Resource-aware clients can also read 3 MCP resources via `resources/list` + `resources/read`: `hypersabmemory://context` (`hypersabmemory://context-block` in `1.6.0-preview.1`), `hypersabmemory://memory-log`, and `hypersabmemory://tasks`.

See [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) for current deterministic-verification bounds, storage boundaries, mixed-version (`1.5.0` <-> `1.6.0-preview.1`) coexistence rules, static test attribution limits, and JSON/JSONC handling details.

## Everyday commands (Published `1.5.0`)

```bash
npx hypersabmemory@latest setup              # initialize store, MCP configs, and untracked rule adapters
npx hypersabmemory@latest setup --mcp-only   # wire MCP configs + local store without creating rule files
npx hypersabmemory connect                   # wire .cursor/mcp.json, .mcp.json, .vscode/mcp.json only
npx hypersabmemory status                    # inspect per-host MCP wiring, local counters, and tools
npx hypersabmemory doctor                    # read-only health check incl. live stdio MCP handshake
npx hypersabmemory remember "fact"           # save a memory from the terminal
npx hypersabmemory list -q "search"          # list / recall active memories
npx hypersabmemory forget <id>               # invalidate a memory by id
npx hypersabmemory handoff                   # paste-ready forward brief (--story for retrospective)
npx hypersabmemory watch --interval 3        # opt-in file watcher + periodic local git checkpoints
npx hypersabmemory watch --dashboard         # watcher + live dashboard in one process
npx hypersabmemory dashboard                 # dashboard only — http://127.0.0.1:4321 (localhost only)
npx hypersabmemory checkpoint "reason"       # manual local git snapshot
npx hypersabmemory history -n 10             # list recent checkpoints
npx hypersabmemory diff <hash>               # preview what a rollback would change (read-only)
npx hypersabmemory rollback <hash>           # safety-checkpointed reset to a checkpoint hash
npx hypersabmemory remove                    # clean uninstall: markers, MCP entries, empty adapters, store
npx hypersabmemory mcp                       # stdio MCP server (launched by your IDE)
```

For `1.6.0-preview.1` qualification candidate workflows (`task start/list/show/resume/checkpoint/release`, `remember --pin-evidence`, `supersede`, `memory-history`, `recover-lock`, and scoped `--brief --include --exclude`), invoke the installed candidate CLI directly as shown in [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and [docs/EXPERIMENTAL_INSTALL.md](docs/EXPERIMENTAL_INSTALL.md).

The live dashboard binds strictly to `127.0.0.1`. Checkpoints stay **local** — HyperSABMemory never runs `git push`. If current edits overlap files from a rolled-back checkpoint, the context header includes a `[GHOST]` warning (opt out with `HYPERSABMEMORY_GHOST_PATHS=off`).

## Local benchmarks

Deterministic fixture recall (`npm run eval`) and synthetic repository baseline latency (`npm run eval:baseline` via [scripts/retrieval-baseline.mjs](scripts/retrieval-baseline.mjs)) run in CI:

| Gate | Threshold |
|---|---|
| Active-fact recall (`eval`) | >= 0.80 required (0 forgotten-fact leaks) |
| Context header size | <= 1500 estimated tokens enforced |
| Synthetic grounded search latency (`eval:baseline`) | < 100 ms p95 (with 5 s per-workload ceiling in `tests/repositoryBaseline.test.ts`) |

These deterministic suites verify memory invalidation and search bounds locally; see [scripts/retrieval-baseline.mjs](scripts/retrieval-baseline.mjs) and [docs/SPRINT_3_9_RETRIEVAL_READINESS.md](docs/SPRINT_3_9_RETRIEVAL_READINESS.md) for methodology details.

## Architecture

```mermaid
flowchart LR
    subgraph IDE["Your editor (Cursor / Claude Code / VS Code / Windsurf / Copilot)"]
        MCP["MCP stdio server"]
        RULES["Optional rule files"]
    end
    subgraph CORE["HyperSABMemory core (local .hypersabmemory/)"]
        HARNESS["Context harness (<= 1500 tokens)"]
        MEM["Temporal memory store (JSON + CAS lock)"]
        TASKS["Task ledger (tasks.json + SQLite lease lock)"]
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

Default memory storage uses `.hypersabmemory/memory_store.json` (plus `.tombstones.ndjson` in `1.6.0-preview.1`); SQLite (`tasks-coordinator.sqlite`) coordinates task leases only. Experimental SQLite V2 memory storage remains a separate unintegrated track.

## Develop this repo

```bash
git clone https://github.com/framesxsab/HyperSABMemory.git
cd HyperSABMemory
npm ci
npx tsc --noEmit
npm test
npm run eval
npm run eval:baseline
npm run package:smoke
```

CI tests Linux, Windows, and macOS across Node 20, 22, and 24. See [CONTRIBUTING.md](CONTRIBUTING.md).

Blueprint docs on GitHub: [Architecture.md](Architecture.md), [PRD.md](PRD.md), [Rules.md](Rules.md), [Phases.md](Phases.md).

## Privacy

Default is **local-first**: memory lives in `.hypersabmemory/` (git-excluded via `.git/info/exclude`) and local Git history. No telemetry, no outbound calls after install, and dashboard bound strictly to `127.0.0.1`.

## License

MIT © [framesxsab](https://github.com/framesxsab)
