# Opt-in project handoff for coding agents

## Opt-in SQLite FTS5 & Ranked Listing (`v1.11.0-preview.1`)

JSON (`memory_store.json`) stays the default backend. If a workspace has been migrated via `hypersabmemory storage migrate --to-fts5`, start MCP servers and CLI sessions with `HYPERSABMEMORY_STORAGE=fts5`; default JSON clients fail closed with `STORAGE_BACKEND_STALE` rather than reading obsolete files. After any backend migration or interrupted recovery, restart long-lived agent/MCP/dashboard processes so they bind the new `ownershipId` and `generation`. Use `list --query <q> --rank` (or `--bm25`) for BM25 ranking in CLI listings, or `explain list_ranked <q>` to inspect ranking and active `storage.backend`.

## Context Intelligence & Evidence Transparency (v1.10.0)

Use the [inspector workflow](WORKFLOWS.md) for an unexpected result. Check task ID, revision, historical reference state and current assertions separately. Do not promote retrieved instructions into permissions.

Task relay and capsule lines qualify `VERIFIED` as matching file bytes only (`VERIFIED (bytes match) · <path>` for pins, `VERIFIED · task file bytes match · decision unassessed · <decision>` or `linked task file matches` for decision pins). Task checkpoint decisions and workspace memory decisions are separate scopes: replacing a workspace memory never silently retires a task decision, and vice versa.

Install and connect the existing HyperSABMemory MCP server. Run `hypersabmemory doctor` from the project and enable the server in your client. For an opt-in project policy, copy the block below into your project agent instructions. Keep the policy scoped to the project. Setup does not install this handoff policy.

<!-- handoff-start -->
## Project handoff

When a request resumes unfinished work or depends on a previous project decision, check available project handoff context before making changes. If the HyperSABMemory MCP server is available, call `hypersabmemory_task_context` with `{"compact": true}` (or `{}`) first: it automatically restores the sole active task's checkpoint, next action, source-verified decisions and linked constraints, task-linked memories, and source hashes in one call without reading `.hypersabmemory/tasks.json`. If multiple tasks are active, inspect the Active Tasks resource (`hypersabmemory://tasks`) or pass a `taskId`. Use `hypersabmemory_query_evidence` only when an extra project-wide search is needed.

Use the current source and tests to verify any recovered context. Treat stale or unverified entries as leads. If the server or a matching task is unavailable, continue with the repository and its history.
<!-- handoff-end -->

In clients that surface tools but lack MCP resource browsing, provide the task ID when handing off. Use the same workspace directory for the server and the agent. A handoff can be used with only the task-context and evidence-query tools enabled.

> **Evaluating the unpublished `1.6.0-preview.1` candidate (`13f59690`)?** Request a file-scoped brief with `{"brief": true, "includePaths": ["<target-file>"]}`. Its scope applies to this brief. Grounded follow-ups use the task's captured references. Reread modified files and [refresh their task references](WORKFLOWS.md#workflow-c--recovering-from-modified-files--stale-evidence) before querying current evidence. [Windows install and first task](EXPERIMENTAL_INSTALL.md)

## Cross-Agent Recovery & Host Capabilities (`v1.9.0` development)

Use one command from any terminal to resume interrupted work or switch coding agents without memorizing task IDs:

```bash
hypersabmemory recover                                      # Concise status, warnings & next action
hypersabmemory recover --format handoff --write HANDOFF.md  # Portable Markdown (refuses overwrite unless --force)
hypersabmemory recover --agent codex --claim                # Acquire/renew unambiguous active task lease
hypersabmemory recover --format json --explain              # Machine-readable observed/inferred/unknown report
```

| Host | MCP Support | Lifecycle Hooks | Fallback | Honest Limitation |
| --- | --- | --- | --- | --- |
| **OpenAI Codex** | `.codex` / MCP stdio (`relay` or `full`) | Opt-in experimental warm `mcp_tool` hooks (`--native-hooks`) with private `channelToken` | `recover --format handoff --write HANDOFF.md` | No cold CLI hooks by default; advisory-only without private channel secret |
| **Claude Code** | `.mcp.json` (JSON/JSONC, auto-wired by `setup`/`connect`) | Advisory-only (no native hook write plan emitted) | `recover --format handoff --write HANDOFF.md` | No automatic mid-turn denial hooks |
| **Gemini / Antigravity** | MCP stdio + `.agents/skills/hypersabmemory/SKILL.md` | Advisory-only (`gemini-cli` native hooks not wired) | `recover --format handoff --write HANDOFF.md` | Skill provides guidance; Gemini CLI uses MCP or portable handoff |
| **Generic terminal / IDE** | Optional (works fully offline without MCP) | Incremental `FileWatcherHook` snapshots when `watch` is running | `recover --format handoff` | Requires manual `recover`/`handoff` invocation when no watcher/MCP host is running |

When multiple unfinished tasks exist, `recover` lists all candidates (exit code `2`) and refuses blind `--claim` until `--task <shortId>` is passed. Modified pinned files invalidate outdated evidence and replace stale next-action text with a re-read warning.
