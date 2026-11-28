# HyperSABMemory — Product Usability & Onboarding Handoff

- **Development Branch & Worktree**: `feature/usability-onboarding` at `C:\Users\singa\Desktop\hypermemory-usability-dev` (branched cleanly from released `v1.5.0-preview.3` commit `de342ae71f4f667510f326fe695ac57b02be17c0`).
- **Release Infrastructure Transition**: Release `v1.5.0-preview.3` is published on npm `--tag preview` ([npmjs.com/package/hypersabmemory/v/1.5.0-preview.3](https://www.npmjs.com/package/hypersabmemory/v/1.5.0-preview.3)) and [GitHub prerelease](https://github.com/framesxsab/HyperSABMemory/releases/tag/v1.5.0-preview.3); `latest` remains `1.4.1`; stable `X.Y.Z` remains `NO-GO`.
- **Preserved Environments**: Primary workspace (`audit/cleanup-20261105`), `hypermemory-preview2-integration`, `hypermemory-sprint2.5`, `hypermemory-cleanup-isolated`, `hypermemory-dependency-review`, and Codex's `hypermemory-next-codex` remain untouched.

---

## 1. Bounded Housekeeping Completed

- **Obsolete `v1.5.0-preview.2` Rerun Cancelled**: Workflow run `46136072784` Attempt 2 is `completed cancelled`. Tag `v1.5.0-preview.2` (`bc4893e`) remains untouched under `protect-version-tags`.
- **No Duplicate Publication**: Run `46167241949` `publish` job (`141093138547`, Attempt 1) stayed `19:05:47Z`–`19:06:05Z` (`success`); Attempt 2 re-ran ONLY `smoke-published` (job `141093137530`, `completed success` at `2026-11-28T19:35:16Z`), uploading `npm-published-verification` artifact `15277799009` (`published.json` `passed: true`, `smoke.json` `outcome: "success"`).
- **Legacy Credential Safety**: `NODE_AUTH_TOKEN` and legacy npm granular token were **not** removed — awaiting explicit owner cleanup authorization.
- **Persistent Release Ledger Closed**: Updated `RELEASE_STATUS.md` with Attempt 2 recovery evidence.

---

## 2. Canonical `main` Branch Reconciliation Plan

- **Measured Divergence**: `git rev-list --left-right --count origin/main...de342ae71f4f667510f326fe695ac57b02be17c0` = `0	70` (`origin/main` at `592f054acb5409d3ee93bc4eb2e7fdeb581fa9fa` is a strict ancestor of `de342ae`, zero diverging commits on `main`, no GitHub branch-protection rule blocking fast-forward).
- **Safe Reconciliation Steps (Owner-Authorized Only)**:
  1. Never reconcile from dirty `C:\Users\singa\Desktop\hypermemory` (currently on `audit/cleanup-20261105` with local edits). Use a clean detached or PR workflow.
  2. Open a PR (or fast-forward merge `de342ae71f4f667510f326fe695ac57b02be17c0` onto `main` via `git merge --ff-only de342ae`) so `main` advances cleanly across the 70 verified commits without squashing historical tags `v1.5.0-preview.1` (`dcfc8bf`), `v1.5.0-preview.2` (`bc4893e`), and `v1.5.0-preview.3` (`de342ae`).
  3. After `feature/usability-onboarding` is reviewed and merged via PR, decide independently whether any curated subset of dirty changes in `hypermemory` (`audit/cleanup-20261105`) or Codex's `hypermemory-next-codex` should follow on separate branches.

---

## 3. Live Audit of Installed `hypersabmemory@1.5.0-preview.3` (Before Fixes)

Reproduced directly against npm `hypersabmemory@1.5.0-preview.3` in fresh temp workspaces:

1. **Preview vs Stable Discovery Gap**: `npm view hypersabmemory dist-tags` returns `latest: "1.4.1"`, `preview: "1.5.0-preview.3"`, while `README.md` instructed `npx hypersabmemory setup` (installing `1.4.1` instead of `1.5.0-preview.3`).
2. **JSONC Configuration Failure (`setup`, `doctor`, `remove`)**: A standard VS Code `.vscode/mcp.json` containing `// Team shared VS Code MCP servers` + trailing commas caused `setup` to fail with exit code `1` (`Cannot merge MCP configuration .vscode/mcp.json: invalid JSON` + raw stack trace) and `doctor` to fail (`mcp-configs: unparseable: .vscode/mcp.json`).
3. **Untracked Rule-File Sprawl & Ghost Leftovers on Uninstall**: Running `setup` in a clean repo created 9 untracked paths (`.agents/`, `.claude.json`, `.cursor/`, `.github/`, `.mcp.json`, `.vscode/`, `.windsurfrules`, `AGENTS.md`, `CLAUDE.md`) with no opt-out flag, printed `✔ Auto-checkpoints configured (3-minute default)` even when `watch` was not running, and `remove` left behind 0-byte `AGENTS.md`, `CLAUDE.md`, `.windsurfrules`, `.github/copilot-instructions.md`, 87-byte `.agents/skills/hypersabmemory/SKILL.md`, and `.claude.json`.
4. **False-Positive `status` & Stale Tool List**: `status` printed `✔ .vscode\mcp.json` solely from `fs.existsSync` even when `.vscode/mcp.json` contained only a third-party server (no `hypersabmemory` entry), and omitted `hypersabmemory_query_evidence` plus all 6 task-continuation tools.
5. **CLI `handoff` vs MCP Task Continuity Split**: After creating, claiming, and checkpointing `task_c1311f0b-cf2b-45e5-8658-8354f316547c` (`summary: "Audited MCP vs CLI gap"`, `nextAction: "Add active tasks section to CLI handoff"`), `hypersabmemory_task_context({ compact: true })` returned both fields, while CLI `hypersabmemory handoff` omitted the active task and its `nextAction` completely.
6. **Unsupported Marketing & Stale Documentation**: `README.md` claimed `"The first ..."`, had broken relative blueprint links when rendered on npmjs.com, and lacked a concise end-to-end Quick-Start showing `@preview`, `doctor`, `remember`, task checkpoints, `handoff`, and `remove`.

---

## 4. Open-Source Usability Takeaways Applied (License-Clean Patterns)

- **Beads (`steveyegge/beads`)**: Emphasizes minimal, stateless CLI commands (`bd ready`, `bd doctor`) and single-call task/dependency restoration without heavy onboarding clutter — applied here by adding `--mcp-only` setup mode, surfacing active MCP tasks inside `hypersabmemory handoff`, and making `doctor` report store containment + active tasks cleanly read-only.
- **Serena (`oraios/serena`)**: Clear client-specific MCP configuration & explicit health-check verification before opening the IDE — applied by making `status` verify actual `hypersabmemory` entry presence (not just file existence), keeping all 17 tools visible, and adding JSONC comment-preserving merging for `.vscode/mcp.json`.
- **Claude-Mem (`thedotmack/claude-mem`)**: Highlights pairing passive lifecycle/memory capture with concrete `doctor` diagnostics and transparent token/state reporting — reflected in accurate `watch` messaging (off until started) and read-only `doctor` store/containment counters.

*(Zero code or subsystems imported; every fix reuses HyperSABMemory's existing zero-dependency architecture.)*

---

## 5. Bounded Usability Improvements Implemented

| Area | Files | Behavior Delivered |
|---|---|---|
| **Comment-Preserving JSONC** | `src/harness/jsonc.ts`, `src/harness/mcpAccess.ts` | Zero-dependency JSONC lexer + surgical `upsertJsoncServerEntry` / `removeJsoncServerEntry` preserving `//` line comments, `/* */` block comments, trailing commas, UTF-8 BOM, and sibling servers while failing closed on malformed syntax, invalid buckets, or symlinks; shared `inspectMcpConfigFile` helper + full 17-tool `MCP_TOOL_FLOW`. |
| **CLI Onboarding & Uninstall** | `src/cli/oneShotSetup.ts`, `src/cli/index.ts`, `src/cli/removeCommand.ts` | Added `setup --mcp-only` (wires MCP + store without creating IDE rule adapters); clarified setup output (`watch` is opt-in, suggest `hypersabmemory doctor`); `status` verifies actual `hypersabmemory` entry + JSONC status + store/task counts; `remove` preserves JSONC comments and deletes empty untracked generated rule files + empty `.agents` parent dirs while keeping tracked files and user text intact. |
| **Doctor Diagnostics** | `src/cli/doctor.ts`, `src/cli/cliUtils.ts` | Added read-only `store-containment` check (`.git/info/exclude`), JSONC-aware `mcp-configs` / `mcp-launch`, and `activeTasks` counter; never creates files/locks on empty workspaces. |
| **Cross-Session CLI Handoff** | `src/cli/handoffCommand.ts`, `src/cli/cliUtils.ts` | Forward `handoff` reads active tasks read-only (via `readActiveTasks`), surfaces `## Active tasks`, and prioritizes open task `nextAction` items inside `## Open next steps` while staying strictly `<= 600` estimated tokens. |
| **Quick-Start Docs** | `README.md`, `docs/KNOWN_LIMITATIONS.md` | Removed unsupported superlative claim, documented `@preview` vs `@latest` install + `--mcp-only`, added 2-Minute Quick-Start covering all 17 tools, updated Mermaid diagram, fixed GitHub doc links, and updated item 7 for JSONC support. |
| **Regression Tests** | `tests/jsonc.test.ts`, `mcpAccess.test.ts`, `doctorVerify.test.ts`, `handoffCommand.test.ts`, `removeCommand.test.ts`, `nonDestructiveSetup.test.ts` | Added targeted unit & CLI integration coverage for JSONC preservation/rollback, `--mcp-only`, `status`, `doctor`, task-aware `handoff`, and clean untracked `remove`. |
