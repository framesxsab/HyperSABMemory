---
name: hypersabmemory
description: Discover existing project scope, coordinate local agent tasks through MCP (or CLI fallback), and checkpoint evidence-backed state for interrupted, cross-agent, or constraint-heavy engineering work.
---
# HyperSABMemory AI Agent Harness Protocol
- **Selective Use**: Use task tracking when work genuinely benefits from durable context — interrupted engineering work, multi-session migrations, cross-agent handoffs, non-obvious decisions/constraints, or prior unsuccessful approaches. Do **not** create tasks for trivial single-turn edits.
- **State Harness**: Keep context headers under 1500 tokens and task capsules under 600 tokens. Query `hypersabmemory://context-block` or `hypersabmemory_get_context` for authoritative current memory; automatic `Memory.md` projection is retired, `Memory.md` contains historical or potentially outdated material, and any injected Context Block in instruction files is a non-authoritative point-in-time snapshot.
- **Structural Knowledge**: Query the structural knowledge graph (`graph.json`) before writing new modules; re-use existing components.
- **Minimal-Change Rules**: Default to NO for unnecessary features. Use standard libraries. Write minimal code.
- **Checkpoint Safety**: Periodic auto-checkpoints are off by default (no mandatory global hooks, background daemons, or automatic conversation capture).

## MCP-First Task Lifecycle (Preferred for MCP-Capable Agents)

Prefer structured MCP tool calls over shell CLI commands to avoid shell-quoting errors and command-approval friction:

1. **Recover context**: Call `hypersabmemory_task_context({ "compact": true })` (omitting `taskId` auto-restores the sole active task). Pass `{ "adaptive": true, "selection": "lightweight", "focus": "...", "includeExperience": true }` for ordinary adaptive source prioritization, or `"selection": "git"` when tracked changes matter (both are compatible with `focus` and `includeExperience`).
2. **Start + claim atomically (1 call)**: Call `hypersabmemory_task_create({ goal, acceptanceCriteria, sourceRefs, nextAction, agentId, rejectDuplicateGoal: true })` to create and claim at `revision: 1`, `leaseGeneration: 1` without a second claim call.
3. **Checkpoint / release / complete atomically (1 call)**: Call `hypersabmemory_task_checkpoint` with `taskId`, `agentId`, `expectedRevision`, `leaseGeneration`, and updates. Set `release: true` to checkpoint and hand off in one call, or `state: "reported_complete"` with `evidencePaths` and `checks` to finish.
4. **Claim / renew / release existing tasks**: Call `hypersabmemory_task_claim({ taskId, agentId, action: "acquire" | "renew" | "release", leaseGeneration })` with a stable `agentId`.
5. **Deterministic claim verification**: Call `hypersabmemory_task_grounded_query({ taskId, query })` for source-backed cross-file constraints; use `hypersabmemory_scope_sources` when starting in an unfamiliar repo.

## Terminal CLI Fallback (When MCP Is Unavailable)

- `hypersabmemory task start "<goal>" --accept "<criterion>" --source <path> --agent <id>`
- `hypersabmemory task show --adaptive --selection lightweight [--focus "<text>"] [--include-experience]` (read-only; use `--selection git` when tracked changes matter)
- `hypersabmemory task resume --agent <id> [--capsule] [--adaptive --selection lightweight]`
- `hypersabmemory task checkpoint --input <workspace-file|-> --agent <id>` (supports `"release": true` or `"complete": true` in one JSON document)

## Context Budgets & Honest Evidence

- Task capsules are capped at `600` estimated tokens; context headers at `1500`.
- `checks` and `reported_complete` are always **agent-reported**, not independent verification. Hash checks detect byte changes (including same-size rewrites), and stale/missing sources must be re-read and explicitly re-pinned via `sourcePaths`.
- On `TASK_COMMIT_UNCERTAIN`, re-read the authoritative task revision via `hypersabmemory_task_context` (or `task show`) before retrying.
