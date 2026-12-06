# HyperSABMemory

Local-first, git-native context harness and memory engine for AI coding agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![CI](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml/badge.svg)](https://github.com/framesxsab/HyperSABMemory/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hypersabmemory.svg)](https://www.npmjs.com/package/hypersabmemory)

HyperSABMemory stores dated engineering decisions, active task checkpoints, and SHA-256 source-checked references inside your repository, exposed over MCP and CLI with no cloud service, telemetry, or background network calls after install.

## The Problem It Solves

Coding agents lose project context when sessions reset or work moves between tools. Ordinary Markdown memory files help initially, but they lack enforcement:

- **Silent staleness:** Notes stay in Markdown long after the underlying source files change.
- **Unbounded growth:** Unstructured notes expand without size budgets or structured retrieval.
- **No handoff coordination:** Parallel or sequential agent sessions have no lease fencing, revision checks, or verification of which files were current when a decision was recorded.
- **Unclear retirement:** Deleting or editing a line in prose does not guarantee forgotten facts stay out of active search or context headers.

HyperSABMemory replaces ad-hoc Markdown scratchpads with a locked local store, bounded context headers, source-hash verification on task references, and explicit invalidation semantics.

## Key Capabilities

### Available Now (`v1.5.0` on npm)

- **Bounded local memory store:** Records architecture notes, decisions, bug fixes, and symbol facts in `.hypersabmemory/memory_store.json` with file-lock CAS, hybrid BM25 search, and a `<= 1,500`-token context header ceiling.
- **Source-verified task checkpoints:** Durable task capsules (`hypersabmemory_task_create`, `task_claim`, `task_checkpoint`, `task_context`, `task_grounded_query`) with 10-minute exclusive leases, revision checks, SHA-256 source pins, and `<= 600`-token compact handoffs.
- **Explicit forgetting:** `forget` removes invalidated facts from active retrieval, context blocks, and handoff briefs while retaining local audit metadata.
- **Non-destructive workspace setup:** `setup` wires local MCP configs (`.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`) while preserving JSONC comments, sibling MCP servers, and Git-tracked instruction files (`AGENTS.md`, `CLAUDE.md`, etc.) by default, and excludes `.hypersabmemory/` via `.git/info/exclude`.
- **Optional local Git checkpoints:** Manual `checkpoint`, read-only `diff` preview, guarded `rollback`, and opt-in `watch` (off by default; never runs `git push`).
- **Local swarm coordination & optional graph input:** File locks and broadcasts for parallel subagents, plus optional ingestion of an externally generated `graph.json` (HyperSABMemory does not build an AST index itself).

### Upcoming in `v1.6.0-preview.1` (Not yet released)

- **Creation-time evidence pinning & explicit supersession:** `--pin-evidence` SHA-256 file hashes on remembered facts, `supersede` / `supersedesIds`, `memory-history` invalidation lineage, and `.tombstones.ndjson` anti-resurrection enforcement.
- **Scoped brief retrieval & `task` CLI:** `task start/list/show/resume/checkpoint/release`, explicit read-only `brief` file scoping (`includePaths` / `excludePaths`), scoped `rememberItems` promotion, and `recover-lock` stale lock recovery.

## Quick Installation & Getting Started

Requires **Node.js 20+**, **Git**, and a working `better-sqlite3@12.9.0` prebuild or native C++ build toolchain (used for local task lease coordination).

```bash
# Install in a project (published stable v1.5.0)
npm install --save-dev hypersabmemory@1.5.0
npx hypersabmemory setup

# Or run directly without modifying package.json
npx hypersabmemory@latest setup --mcp-only
```

Verify the workspace setup, store containment, JSON/JSONC MCP config syntax, and live stdio MCP handshake:

```bash
npx hypersabmemory doctor
```

Record and recall a project decision from the terminal:

```bash
npx hypersabmemory remember "Use Postgres advisory locks for cron workers" -c decision --artifact src/jobs/lock.ts --next "Add timeout test"
npx hypersabmemory list -q "advisory locks"
```

Generate a paste-ready `<= 600`-token handoff brief for a fresh session, or uninstall cleanly:

```bash
npx hypersabmemory handoff
npx hypersabmemory remove
```

`setup` never creates a Git commit by default and leaves tracked `AGENTS.md` / `CLAUDE.md` files untouched unless `--inject-tracked` is passed. Periodic auto-checkpoints remain off unless you explicitly run `npx hypersabmemory watch`.

## Practical Coding-Agent Workflow

A typical cross-session handoff using published `v1.5.0` MCP tools and CLI:

1. **Session A captures a decision and checkpoints active task state:**
   - Calls `hypersabmemory_scope_sources` to hash relevant project files.
   - Calls `hypersabmemory_task_create` and `hypersabmemory_task_claim` to acquire a 10-minute lease.
   - Records progress, verified file references, and open issues with `hypersabmemory_task_checkpoint`, then releases the lease.
2. **Session B restores state in a fresh context window:**
   - Calls `hypersabmemory_task_context({ compact: true })` to recover the sole active task, next action, decisions, constraints, linked memories, and source hashes in one call without reading `.hypersabmemory/tasks.json`.
   - If a pinned file changed on disk between sessions, HyperSABMemory flags it as `modified` so the agent re-reads current source before relying on earlier conclusions.
   - Uses `hypersabmemory_task_grounded_query` or `hypersabmemory_query_evidence` for source-checked lookups.
3. **Terminal handoff fallback:**
   - Run `npx hypersabmemory handoff` (or `npx hypersabmemory handoff --story`) for a deterministic brief.

For the full 17-tool / 3-resource MCP reference and upcoming `v1.6.0-preview.1` CLI `task` and `--brief --include` examples, see [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and [docs/AGENT_HANDOFF.md](docs/AGENT_HANDOFF.md).

## Live Dashboard

Inspect local memory counts, context budget usage, structural graph nodes (when `graph.json` is present), and local Git checkpoints in a read-only browser view bound strictly to `127.0.0.1`:

```bash
npx hypersabmemory dashboard   # http://127.0.0.1:4321
```

![HyperSABMemory live dashboard: token meter, structural knowledge graph, memory store, and git checkpoint timeline with rollback](docs/dashboard.png)

## Supported Coding Agents & Environments

Tested workspace integrations (no mandatory editor hooks required):

- **Cursor:** Writes `.cursor/mcp.json` (comment-preserving JSONC) and optional `.cursor/rules/hypersabmemory.mdc` while preserving user edits.
- **Claude Code:** Writes `.mcp.json` (or `claude mcp add hypersabmemory -- npx -y hypersabmemory@latest mcp`) and respects tracked `CLAUDE.md`.
- **VS Code:** Writes `.vscode/mcp.json` using `"servers"` and `"type": "stdio"` while preserving existing `"inputs"` and sibling servers.
- **OpenAI Codex CLI:** Connects via `AGENTS.md`, CLI commands, or `codex mcp add hypersabmemory -- npx -y hypersabmemory@latest mcp`.
- **Antigravity / Gemini:** Connects via MCP stdio tools, CLI, and optional workspace skill rules.
- **Windsurf & GitHub Copilot:** Optional untracked rule adapters (`.windsurfrules`, `.github/copilot-instructions.md`) when running `setup` without `--mcp-only`.

Tested in CI on **Linux, macOS, and Windows** across **Node.js 20, 22, and 24**.

## Architecture Overview

```mermaid
flowchart LR
    subgraph Client["Editor / Coding Agent"]
        MCP["MCP stdio server (17 tools, 3 resources)"]
        RULES["Optional untracked rule adapters"]
    end
    subgraph Core["Local .hypersabmemory/ Store"]
        HARNESS["Context harness (<= 1,500 tokens)"]
        MEM["Temporal memory store (memory_store.json + CAS lock)"]
        TASKS["Task ledger (tasks.json + SQLite lease lock)"]
        SEARCH["Hybrid BM25 search + optional graph.json"]
        SWARM["Local swarm locks & broadcasts"]
    end
    subgraph Git["Local Git Repository"]
        SNAP["Optional local checkpoints (never pushed)"]
    end
    MCP --> HARNESS
    MCP --> TASKS
    MCP --> SWARM
    HARNESS --> MEM
    MEM --> SEARCH
    WATCH["Opt-in watch / checkpoint"] --> SNAP
    SNAP --> ROLLBACK["Diff preview & guarded rollback"]
```

- **Default memory backend:** JSON file store (`.hypersabmemory/memory_store.json`) with exclusive file-lock CAS (plus `.tombstones.ndjson` in the upcoming `v1.6.0-preview.1` preview).
- **Task coordination:** `.hypersabmemory/tasks.json` paired with a local SQLite lease lock (`tasks-coordinator.sqlite`).
- **Separate experimental track:** Experimental SQLite V2 memory storage remains separate and unintegrated with the default JSON release path.
- **Privacy:** Local-first by default. Memory stays inside `.hypersabmemory/` (excluded via `.git/info/exclude`), no telemetry is collected, and the dashboard binds strictly to `127.0.0.1`.

## Release Channels & Upcoming Improvements

| Channel | Version | Status | Install |
|---|---|---|---|
| **Stable (`latest`)** | `v1.5.0` | Available on npm | `npx hypersabmemory@latest setup` |
| **Developer Preview (`preview`)** | `v1.5.0-preview.3` | Available on npm | `npx hypersabmemory@preview setup` |
| **Upcoming Developer Preview** | `v1.6.0-preview.1` ([`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e)) | Not yet released — Pending Release Qualification | Local archive only ([guide](docs/EXPERIMENTAL_INSTALL.md)) |

### Validation Status of Upcoming `v1.6.0-preview.1` ([`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e))

The upcoming preview on branch [`release/1.6.0-preview.1-qualification-13f59690`](https://github.com/framesxsab/HyperSABMemory/tree/release/1.6.0-preview.1-qualification-13f59690) has completed development validation:

- **550/550** local serial regression tests passed (`--maxWorkers=1`), including unchanged 5-second repository workload deadlines and exact `v1.5.0` upgrade checks.
- **9/9** cross-platform hosted CI lanes passed across Linux, macOS, and Windows on Node 20, 22, and 24 ([GitHub Actions run 47637474530](https://github.com/framesxsab/HyperSABMemory/actions/runs/47637474530); one Windows Node 20 job passed on a single-job retry without modifying deadlines or runtime code).

`v1.6.0-preview.1` is **not yet released** and remains **Pending Release Qualification** while formal unseen-cohort evaluation, hosted release artifact replay, and independent security acceptance are completed. When published, `v1.6.0-preview.1` will target the npm `preview` tag while `latest` remains on stable `v1.5.0`. Detailed qualification status, archive digests, and local upgrade instructions are documented in [docs/EXPERIMENTAL_INSTALL.md](docs/EXPERIMENTAL_INSTALL.md).

## Documentation, Limitations, Contributing & License

### Documentation

- [docs/WORKFLOWS.md](docs/WORKFLOWS.md) — MCP and CLI workflows, structured checkpoint schemas, and client setup notes.
- [docs/AGENT_HANDOFF.md](docs/AGENT_HANDOFF.md) — Opt-in project handoff policy snippet for agent instructions.
- [docs/EXPERIMENTAL_INSTALL.md](docs/EXPERIMENTAL_INSTALL.md) — Qualification details, local archive SHA-256 digests, and `v1.5.0` upgrade steps for `v1.6.0-preview.1`.
- [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) — Deterministic verification bounds, static test attribution limits, storage boundaries, mixed-version caveats, and lock recovery.
- [scripts/retrieval-baseline.mjs](scripts/retrieval-baseline.mjs) & [docs/SPRINT_3_9_RETRIEVAL_READINESS.md](docs/SPRINT_3_9_RETRIEVAL_READINESS.md) — Local deterministic recall (`npm run eval`) and synthetic retrieval baseline (`npm run eval:baseline`) methodology.
- Design blueprints: [Architecture.md](Architecture.md), [PRD.md](PRD.md), [Rules.md](Rules.md), [Phases.md](Phases.md).

### Known Limitations & Security Status

- Grounded queries intentionally abstain on open-ended conceptual prose rather than synthesizing unverified claims.
- Static test attribution inspects TypeScript/ESM imports without executing tests (`execution: "unverified"`).
- `forget` and supersession are logical removals from active retrieval; audit metadata remains in local store files and prior Git history.
- Independent security acceptance for `v1.6.0-preview.1` is still pending; review [docs/KNOWN_LIMITATIONS.md](docs/KNOWN_LIMITATIONS.md) and [SECURITY.md](SECURITY.md) before adoption.

### Local Development & Contributing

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

See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

### License

MIT © [framesxsab](https://github.com/framesxsab)
