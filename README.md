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

## Context inspector (unreleased)

Use `explain full --expected <memory-id>` to check complete facts. Handoff covers the workspace. Only `task_grounded_query` accepts a task ID.

In a development checkout after `npm run build`, try `node dist/cli/index.js explain query "retry policy" --json` or open **Diagnostics > Context inspector**. Inspect a fresh read, ranking factors, current evidence and budget decisions locally. Published 1.9.1 does not include this feature. See the [inspector workflow](docs/WORKFLOWS.md) for opt-in MCP and limitations.

## Data and limits

- Project memory stays under `.hypersabmemory/` and setup excludes it locally from Git. A fresh clone does not carry that state. Keep secrets out of memories, exported handoffs and context shared with model providers.
- `npx hypersabmemory remove` removes managed integrations and keeps stored data by default. Review [known limitations](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/KNOWN_LIMITATIONS.md) for recovery and supersession boundaries.
- From a source checkout, `npm run eval` checks recall and forgotten facts on fixtures. `npm run eval:baseline` measures synthetic search behavior. Neither establishes real-world agent accuracy or token savings. The optional `bench` command uses your Codex account and quota.

[Workflows](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md) · [Contributing](https://github.com/framesxsab/HyperSABMemory/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/framesxsab/HyperSABMemory/blob/main/LICENSE)
