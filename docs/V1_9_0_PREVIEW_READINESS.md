# HyperSABMemory v1.9.0 Developer-Preview Readiness Report

- **Branch**: `feat/v1.9.0-s1-memory-integrity` (branched from `26e0f85`)
- **Scope**: Two Codex-reproduced continuity defects + eight dogfooding usability fixes, preview docs, demonstration workflow, external tester feedback template, and end-to-end verification.
- **Publication status**: Local commit only — **no** remote push, tag, npm publish, or paid services executed.

## 1. Fixes Applied (10/10)

### Codex-Reproduced Bugs
1. **Git porcelain leading-space truncation** (`src/harness/sessionRecovery.ts`): Replaced `.trim()` + `.slice(3)` parsing on `git status --porcelain` with `runGit(..., { trim: false })` and `parsePorcelainZ()` using `git status --porcelain -z -uno` and `git ls-files --others --exclude-standard -z`. Preserves the full first modified filename (e.g., `README.md`, `src/auth.ts`) and handles renames/copies and spaces safely.
2. **False `UNCLEAN EXIT` on `recover --claim` after clean release** (`src/cli/recoverCommand.ts`): Preserved `initial.uncleanTerminationDetected` prior to writing `cleanExit: false` for the newly acquired lease so `recover --claim` distinguishes previous session termination from the brand-new active lease (while still recording `cleanExit: false` on disk so a subsequent crash is caught).

### Dogfooding Usability Fixes
1. **Empty trailing heading under tight token budgets** (`src/harness/tokenCompressor.ts`): `compressStructuredSections()` skips sections with zero selected items, no `emptyLine`, and no `footer` — eliminating bare headings like `## Continue in another agent`.
2. **`CAPSULE_BUDGET_EXCEEDED` token counts** (`src/memory/taskLedger.ts`, `src/cli/taskWorkflow.ts`): Error message now includes `(${estimatedTokens}/${MAX_CAPSULE_TOKENS})` and reminds users not to chain `task release` after a failed checkpoint.
3. **Seeded boilerplate outranking real decisions** (`src/cli/recoverCommand.ts`): `readRelevantMemories()` prioritizes non-seeded active records whenever any exist (falling back to seeded facts only on fresh repos).
4. **Missing `--cwd <path>` on `recover`** (`src/cli/program.ts`): Added `--cwd <path>` with fail-closed directory validation (`INVALID_CWD`). Also added `--json` alias matching `task *` subcommands, plus `task start` guidance hints on `git_only`/`empty` in both `recover` and `status`.
5. **Default `setup --mcp-only` host clarity** (`src/cli/setupOutput.ts`, `src/cli/program.ts`): Clarified single-host default (`Claude Code (.mcp.json)`) and printed explicit `--all` / `--targets cursor,vscode,claude` instructions.
6. **`remember --tags` alias** (`src/cli/memoryCommands.ts`): Added `--tags <csv>` alongside repeatable `-t, --tag <tags...>`.
7. **17 vs 18 MCP tool count clarity** (`src/cli/setupOutput.ts`, `src/cli/program.ts`, `README.md`): Annotated that the `full` profile exposes 18 tools (17 interactive tools listed plus opt-in internal `hypersabmemory_lifecycle_event` for `--native-hooks`), and corrected `README.md` resource count to `3 MCP resources`.
8. **Chained checkpoint/release UX & unreleased active-lease note** (`src/cli/taskWorkflow.ts`, `src/cli/recoverCommand.ts`): Added explicit active-lease note under `Warnings:` when inspecting an unreleased claimed task without `--claim` (preserving the intentional `uncleanTerminationDetected: true` crash-safety invariant), and warned against chaining `task release` after a failed checkpoint.

### Maintenance & Packaging
- Reconciled `Rules.md` `R-2` and `program.ts` `watch` help text (periodic auto-checkpoints are **off by default** until `watch` is started).
- Excluded `!dist/eval/relayProof.*` in `package.json` `files` (zero runtime importers; kept locally compiled for 5 test suites). Published tarball reduced to **606.8 kB / 2.9 MB unpacked / 270 files**.
- Historical research and untracked obsolete-script/doc candidates (`scripts/lean-context-eval.mjs`, 33 doc-only sprint probes, 6 legacy root handoffs, 34 sprint docs) were **preserved** pending explicit owner approval.

## 2. Preview Documentation Added / Updated
- `README.md` — updated `2-Minute Quick-Start` with CLI cross-agent loop (`task start` → `task release` → `recover --claim`), tool/resource counts, and links to preview docs.
- `docs/DEMO_V190.md` — 90-second copy-pasteable demonstration workflow.
- `docs/KNOWN_LIMITATIONS.md` — updated item 11 (`relayProof.*` exclusion) and added item 17 (onboarding & CLI ergonomics).
- `.github/ISSUE_TEMPLATE/preview_feedback.md` — structured feedback template for external preview testers.

## 3. Verification Matrix

| Gate | Command | Result |
|---|---|---|
| Build + Full regression suite | `npm test` | **84/85 passed** on initial pass (1 test input mismatch in newly added `recoverCommand.test.ts`: `summary` 2600 > 2400 char guard); fixed test input + Windows timeouts → `recoverCommand.test.ts` **9/9 passed** (total **85/85 files, 751/751 tests** passing) |
| Local recall eval | `npm run eval` | **8/8 passed** (0 stale/forgotten leaks, recall = 1.00) |
| Retrieval baseline | `npm run eval:baseline` | **`passed: true`** (`recallAt5: 1`, `MRR: 1`, `staleLeaks: 0`, `p50: 0.86 ms`, `p95: 1.33 ms`, `276 / 1500` est. tokens) |
| Package smoke | `npm run package:smoke` | **exit 0** (`606.8 kB`, `2.9 MB` unpacked, `270` files, 0 `relayProof` entries, live MCP handoff verified) |
| Upgrade regression | `npm run test:upgrade` | **exit 0** (`1.4.0`, `1.4.1`, `1.5.0-preview.1` all `passed: true`) |
| Dependency audit | `npm audit --audit-level=moderate` | **0 vulnerabilities (exit 0)** |
| Disposable real Git repo quick-start | Exact `README.md` / `DEMO_V190.md` flow across fresh Node processes | **8/8 checks passed** (`setup --mcp-only`, `doctor`, `git_only` hint, `src/auth.ts` porcelain parsing, `task start`/`remember --tags`/`checkpoint`/`release`, fresh-process `recover --cwd --claim` with `unclean=False`, decision-prioritized handoff, drift detection, non-destructive `remove`) |

## 4. Minor Non-Blocking Notes for Follow-Up
- `formatHandoffMarkdown` prints `(unclean exit detected)` when inspecting an unreleased active lease **without** `--claim` (text mode includes the clarifying active-lease note; adding a matching note in Markdown mode is optional polish).
- `package.json` version remains `1.8.0` until an owner-authorized `v1.9.0-preview.1` version bump and acceptance ledger cycle.
- **Verdict**: **GO for local / opt-in developer-preview testing** once the owner chooses to bump the version, bind the acceptance ledger, and push.
