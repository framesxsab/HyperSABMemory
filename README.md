# HyperSABMemory

Keep project decisions and unfinished work in your Git workspace across coding sessions. When you switch editors or hand a task to another agent, HyperSABMemory shows what changed, which checks were recorded and where to resume.

[Stable series 1.9.x](https://www.npmjs.com/package/hypersabmemory) · [Latest release](https://github.com/framesxsab/HyperSABMemory/releases/latest) · [Changelog](https://github.com/framesxsab/HyperSABMemory/blob/main/CHANGELOG.md)

![Overview showing the active task, context budget and recent decisions](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard.png)

| Tasks and source changes | Continuity and handoff commands |
| --- | --- |
| ![Tasks with owners, next steps and changed files](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-tasks.png) | ![Continuity showing a drift warning and recovery commands](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-continuity.png) |

## Get started

Run these commands from the root of a Git repository with Git, Node.js 20 or newer and npm installed. No global install is required.

```sh
npx hypersabmemory setup
npx hypersabmemory doctor
npx hypersabmemory dashboard  # dashboard only, no watcher
```

Open [the local dashboard](http://127.0.0.1:4321) and stop it with Ctrl+C. Use **Overview** to find the active task, **Tasks** to inspect checkpoints and **Continuity** to copy a recovery command.

> **Warning — History → Roll back… is destructive.** Confirming a rollback resets the current Git branch to the selected commit, discards uncommitted tracked changes and removes later commits from that branch. Inspect the diff and back up your work first.

### Connect your editor

Setup detects supported clients, initializes `.hypersabmemory/` and can write project configuration and instruction files. It skips tracked instruction files by default. Review the Git diff before committing. Automatic Git checkpoints are off by default. The optional watcher can stage all trackable changes in the repository.

For Model Context Protocol (MCP) access alone, use `npx hypersabmemory setup --mcp-only` instead of regular setup. Cursor, Claude Code and VS Code use project MCP configuration. Restart your client after setup. For manual stdio configuration, run `npx hypersabmemory mcp` from the workspace root. An agent must call the tools to use the stored context.

## Save a decision

```sh
npx hypersabmemory remember "Limit retries to three attempts" -c decision
npx hypersabmemory list --query retries
```

The list command matches literal substrings. MCP query ranks active memories. When a decision changes, use `supersede` to replace it by ID. The old decision remains available in `memory-history` and may appear as explicitly superseded history in a handoff.

## Hand off a task

In a repository with a tracked `package.json`, give the first session a unique identity. In PowerShell use `$env:HYPERSABMEMORY_SESSION_ID = 'retry-review-1'` in place of the export below.

```sh
export HYPERSABMEMORY_SESSION_ID=retry-review-1
npx hypersabmemory task start "Review retry policy" --agent reviewer --source package.json --next "Check test scripts"
```

Read the file, record your progress and release the task so another agent can claim it. A task checkpoint saves progress without creating a Git commit.

```sh
npx hypersabmemory task checkpoint --agent reviewer --done "Read package metadata" --next "Check test scripts"
npx hypersabmemory task release --agent reviewer
```

In a fresh session in the same workspace, run `npx hypersabmemory recover --format handoff`. If a tracked source changed, re-read it before relying on earlier conclusions. Recorded checks describe past work. Rerun them before shipping.

See the [cross-agent walkthrough](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/DEMO_V190.md) for claiming a task and exporting a handoff.

## Context inspector (v1.10.0-preview.1)

Try the opt-in developer preview (`--tag preview`) with `npx -y hypersabmemory@1.10.0-preview.1` — stable `latest` remains `1.9.1`, which does not include this feature.

- **Context inspector & local tracing:** Run `explain <route> [query] [--expected <id>] [--task-id <id>] [--json]` from the CLI, open **Diagnostics → Context inspector** in the local dashboard, or set `HYPERSABMEMORY_INSPECT=1` on a full-profile MCP server for `hypersabmemory_inspect` (`relay` excludes diagnostics). Requests are traced in-process via `AsyncLocalStorage` with zero default trace files, telemetry, network calls, or default MCP schema overhead.
- **Ranking explanations:** Shows exact comparator precedence (`exact path > runtime definitions > definitions > adjusted score > stable posting order`), `aheadBy`, per-term BM25 contributions, duplicate drops, and structured reason codes (`NO_LEXICAL_MATCH`, `QUERY_TOO_BROAD`, `AMBIGUOUS_IDLE_MATCH`, `RESULT_LIMIT`, `TOKEN_BUDGET`, `TASK_SCOPE_UNSUPPORTED`).
- **Delivered evidence membership:** Reports `DELIVERED` vs `NOT_CONFIRMED` from final rendered/serialized outputs across `idle`, `full` headers (`complete_facts_only`), and projected `handoff` facts — never from summary mentions or pre-compression lists.
- **Freshness & supersession diagnostics:** Separates historical reference state (`modified`, `missing`, `unavailable`) from current independently verified assertions and pinned task revisions. A matching file digest proves byte identity only, not semantic correctness.
- **Compression accounting:** Preserves existing `1,500`-token header and `600`-token handoff defaults while reporting original/used estimates, dropped reads, clipped memory, omitted sections, and protected-section `TOKEN_BUDGET` warnings.
- **Privacy & performance boundaries:** Outputs only opaque request-local member ordinals, counts, timings, and scores inside a hard 16 KiB JSON cap — no raw prompts, source payloads, secrets, or filesystem paths, and no retrospective cross-process trace archive. Offline vocabulary expansion is **not** shipped.

![Full header inspection showing two delivered facts and the expected member](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/aea2a126125831b4233cf14e9c7b84e7b7ff8366/docs/dashboard-inspector.png)

See the [5-minute preview guide](docs/PREVIEW_TESTER_GUIDE.md), [release notes](docs/RELEASE_NOTES_v1.10.0-preview.1.md), and [inspector workflow](docs/WORKFLOWS.md).

## Data and limits

- Project memory stays under `.hypersabmemory/` and setup excludes it locally from Git. A fresh clone does not carry that state. Keep secrets out of memories, exported handoffs and context shared with model providers.
- `npx hypersabmemory remove` removes managed integrations and keeps stored data by default. Review [known limitations](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/KNOWN_LIMITATIONS.md) for recovery and supersession boundaries.
- From a source checkout, `npm run eval` checks recall and forgotten facts on fixtures. `npm run eval:baseline` measures synthetic search behavior. Neither establishes real-world agent accuracy or token savings. The optional `bench` command uses your Codex account and quota.

[Workflows](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md) · [Contributing](https://github.com/framesxsab/HyperSABMemory/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/framesxsab/HyperSABMemory/blob/main/LICENSE)
