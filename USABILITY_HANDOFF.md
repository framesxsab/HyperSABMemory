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

---

## 6. Adversarial Review Fixes Applied (Post-`3adc619`)

1. **JSONC Strictness & Duplicate-Key Fail-Closed Validation (`src/harness/jsonc.ts`, `src/harness/mcpAccess.ts`)**:
   - Guarded trailing-comma stripping (`stripJsoncComments`) so leading/stray/double commas (`{,}`, `[,]`, `{"a": 1, , }`, `{"a": ,}`) are never repaired and fail closed with `SyntaxError`.
   - Added recursive `validateNoDuplicateKeys` inside `parseJsonc` so duplicate keys in plain JSON or JSONC (root, `servers`/`mcpServers`, or nested entries) fail closed across `inspectMcpConfigFile`, `upsertJsoncServerEntry`, and `removeJsoncServerEntry`, surfacing the specific duplicate-key error in `status`/`doctor`/`setup`.
   - Fixed single-line empty bucket insertion formatting (`{ /* c */ "servers": {} }`) and preserved UTF-8 BOM, CRLF line endings, escaped trailing backslashes (`"C:\\repo\\"`), and VS Code top-level `"inputs"` alongside `"servers"`.
   - **Parser Trade-Off Rationale**: Evaluated `jsonc-parser` (MIT) vs extending `src/harness/jsonc.ts`; retained the zero-dependency custom implementation because its mutation surface is strictly bounded to flat client MCP configuration objects (`mcpServers` / `servers`), avoids adding a new runtime package to clean installs, and now covers comments, trailing/leading/double commas, duplicate keys, escaped strings, BOM/CRLF, and sibling `"inputs"` with direct unit + CLI tests.

2. **Uninstall Pre-Existing Empty File Protection, Symlink Guards, and Atomic Writes (`src/harness/universalAdapters.ts`, `src/cli/removeCommand.ts`)**:
   - `UniversalAdaptersEngine.syncAllAdapters` now records files created from non-existence (`!fs.existsSync(...)`) into `.hypersabmemory/managed_files.json` (idempotently merged across repeated runs when `.hypersabmemory/` exists).
   - `removeInjection` reads `managed_files.json` before deleting `.hypersabmemory/` and ONLY deletes an emptied untracked rule file if it appears in `managed_files.json`. Pre-existing 0-byte untracked `AGENTS.md` / `CLAUDE.md` files only have HyperSABMemory marker sections stripped and are **never deleted**.
   - Added `lstatSync` regular-file (`!isSymbolicLink() && isFile()`) guards and sibling temp + `renameSync` atomic writes in `removeCommand.ts`.

3. **Strict `--mcp-only` Workspace Isolation (`src/memory/temporalMemory.ts`, `src/cli/oneShotSetup.ts`)**:
   - Added `{ syncMemoryFile?: boolean }` to `TemporalMemoryEngine.remember`; `setup --mcp-only` sets `syncMemoryFile: false` and skips `StructuralGraphEngine.updateGraph()`, leaving pre-existing tracked or untracked `Memory.md` and root files untouched.

4. **Freshness & Stale-Source Guards in CLI Handoff (`src/cli/handoffCommand.ts`)**:
   - `buildHandoffBrief` checks `task.leaseExpiresAt` (showing `(lease expired)` instead of a stale owner name) and inspects `[...task.sourceRefs, ...task.evidenceRefs]` read-only via `inspectTaskSources`; modified or missing sources suppress stale `summary` / `nextAction` text and emit explicit `[stale sources: ... — re-read before relying]` warnings while remaining strictly read-only and `<= 600` tokens.

---

## 7. Measured Verification & Before/After Reproduction

### Local Verification Suite (Post-Final Edit)
- `npx tsc --noEmit`: passed (0 errors)
- `npm test`: `53/53` test files passed, `407/407` tests passed (`147.41s`)
- `npm run eval`: `8/8` MemoryBench tests passed (`4.28s`, recall >= 0.8 and 0 forgotten leaks across all three retrieval paths)
- `npm run eval:baseline`: `passed: true` (`recallAt5: 1`, `staleLeaks: 0`, `latencyMs p50: 1.54 ms`, `p95: 2.90 ms`, `estimatedTokens: 243 <= 1500`)
- `npm run package:smoke`: `Packed install smoke passed: hypersabmemory@1.5.0-preview.3` (`176` files, `213.2 kB` packed; Sprint 3.1 installed MCP handoff passed)
- Canonical `main` fast-forward reconciliation: `main` updated to `de342ae71f4f667510f326fe695ac57b02be17c0`, hosted `ci.yml` run `46186061905` passed `9/9`.

### Side-by-Side Before (`hypersabmemory@1.5.0-preview.3` on npm) vs After (`feature/usability-onboarding`)

| Scenario Checked (`compare-before-after-ux.mjs`) | Before (`1.5.0-preview.3`) | After (`feature/usability-onboarding`) |
|---|---|---|
| JSONC `.vscode/mcp.json` (`// comment`, trailing commas, `"inputs"`) `setup` | **Exit 1** (failed on JSONC) | **Exit 0** (preserves comments & `"inputs"`) |
| JSONC `.vscode/mcp.json` `doctor` & `remove` | **Exit 1** (`unparseable`) | **Exit 0**; `remove` preserves comments & `"inputs"` |
| `status` on `.vscode/mcp.json` missing `hypersabmemory` entry | **False positive** (`✔ .vscode\mcp.json`) | Accurate (`○ .vscode/mcp.json (exists, hypersabmemory not configured)`) |
| `setup --mcp-only` on repo with tracked `Memory.md` & `AGENTS.md` | Unsupported CLI flag | **Exit 0**, `git diff` empty, zero `Memory.md`/rule changes |
| `remove` with pre-existing 0-byte `AGENTS.md` + generated files | Left empty `CLAUDE.md`/`.windsurfrules`/`SKILL.md` | Preserves `AGENTS.md` (0 bytes); removes generated `CLAUDE.md`, `.windsurfrules`, `SKILL.md` |
| `setup` watcher messaging | Claimed auto-checkpoints configured | Explicitly notes periodic auto-checkpoints are off by default |
| Active MCP task (`Verify cross-session handoff continuity`) in `cli handoff` | Omitted (`handoffFreshHasTask: false`) | Included with summary (`<= 600` tokens) |
| Task whose `sourceRefs` (`src-spec.md`) changed after checkpoint | Ignored (`handoffStaleWarnsStaleSource: false`) | Flags `stale sources: src-spec.md` & suppresses stale summary/nextAction |

---

## 8. Phase 3 — Product Readiness Gaps & Proposed Stable Acceptance Plan

### Remaining Onboarding & Workflow Gaps
1. **First-Time Memory Capture**: Capturing architectural facts/decisions via `hypersabmemory remember` or MCP `hypersabmemory_remember` is still mostly manual outside watcher heuristics; `Memory.md` synchronization occurs only when `Memory.md` already exists on disk (which can surprise users looking for a human-readable log after `setup`), and there is no CLI `task` subcommand yet to inspect/create tasks quickly from the terminal.
2. **Task Checkpointing Ergonomics**: Multi-session task persistence (`hypersabmemory_task_create` → `hypersabmemory_task_claim` → `hypersabmemory_task_checkpoint`) is currently MCP-only and requires three sequential calls plus explicit revision and lease-generation tracking, creating friction for simple single-agent checkpoints.
3. **Cross-Session Recovery Discoverability**: Automatic resumption via `hypersabmemory_task_context` still depends on IDE agents loading optional instructions (`docs/AGENT_HANDOFF.md` or adapter sections); MCP clients without resource subscriptions must supply an explicit `taskId` whenever more than one task is active.

### Proposed Stable (`1.5.0`) Acceptance Plan *(PROPOSED ONLY — NOT ACTIVATED)*
- *(Note: No new acceptance thresholds are activated by this document; this proposal defines candidate graduation checks once usability work is reviewed for `main` integration.)*
1. **Clean Install & Multi-Client Setup**: Verify packed install from `@latest` candidate into clean and messy consumer repos across VS Code JSONC (comments + `"inputs"`), Cursor, and Claude Code using both `setup` and `setup --mcp-only`, confirming `status` and `doctor` live MCP handshake pass with zero manual file edits.
2. **Non-Destructive Setup & Uninstall Idempotency**: Verify Git-tracked instruction files are skipped by default, pre-existing empty untracked user files are never deleted on `remove`, repeated `setup`/`remove` cycles stay idempotent, and malformed/duplicate-key MCP configs trigger full atomic rollback without side effects.
3. **Real End-to-End Multi-Session Recovery**: Exercise memory capture -> fresh process recall -> MCP task create/claim/checkpoint -> `task_context` & CLI `handoff` recovery (`<= 600` tokens), plus automatic stale-source / expired-lease invalidation and zero forgotten/superseded leaks.
4. **Release Matrix & Safety Preservation**: Pass `9/9` hosted cross-platform CI (`ubuntu`/`macos`/`windows` × Node `20`/`22`/`24`), upgrade checks from `1.4.0` / `1.4.1` / `1.5.0-preview.3`, `npm run package:smoke`, and all existing zero-leak / zero-unsupported-assertion guards (repeating full Gate 5.5 only if core retrieval/memory engine behavior is changed).

---

## 9. Final Source-Review Hardening (Post-`5af7622`)

1. **Canonical Workspace Containment (`src/harness/gitWorktree.ts`, `universalAdapters.ts`, `mcpAccess.ts`, `removeCommand.ts`)**: Added `checkContainedWorkspacePath` reusing `canonicalPath` (`fs.realpathSync.native` on Windows) and `isPathContained` to walk every path segment via `lstatSync` and reject symlinks and Windows NTFS junctions across adapter ingest/write, `.hypersabmemory/managed_files.json`, MCP inspection/merge, and `remove` cleanup/parent pruning.
2. **Cursor Rule User Content Preservation (`src/harness/universalAdapters.ts`, `src/cli/removeCommand.ts`)**: Switched `.cursor/rules/hypersabmemory.mdc` to marker-based merging (`injectHypersabmemorySection`) and `DEFAULT_CURSOR_MDC_FRONTMATTER` checking so pre-existing rules and post-generation user edits survive both `setup` and `remove`.
3. **Accurate Uninstall Failure Reporting (`src/cli/removeCommand.ts`, `src/cli/index.ts`)**: `removeInjection` returns structured `errors: RemoveError[]` whenever a path is rejected or an MCP/`.claude.json`/rule/store operation fails, and `hypersabmemory remove` exits `1` with explicit error lines instead of claiming full cleanup.
4. **JSONC Maintenance Simplification (`src/harness/jsonc.ts`)**: Consolidated the separate duplicate-key validator walker into `scanValue` / `scanObject` (`527 → 456` lines) while keeping zero runtime dependencies and full duplicate-key / stray-comma rejection.
5. **Accurate Injected Checkpoint Copy (`src/harness/universalAdapters.ts`)**: Updated `PROTOCOL` (`Checkpoint Safety`) to state that periodic auto-checkpoints are off by default unless `hypersabmemory watch` is run.
