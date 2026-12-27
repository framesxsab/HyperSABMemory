# HyperSABMemory v1.8.0 Release Notes

> **Stable Qualification (`latest` candidate)**: Promoted from the published `v1.8.0-preview.1` baseline (`4a0650563b971bb998308c0a78bff1b101dc2190`) with the reviewed active-decision supersession backport (`srcChangedFromPreview: true`).

Release `1.8.0` adds **optional native Python AST resolution**, **bounded 4-hop bidirectional traversal**, **exact per-edge provenance validation**, **sanitized per-tool telemetry**, and **hardened sandbox preflight teardown** — while preserving existing CLI/MCP compatibility, JS/TS behavior, resource limits, and the `<= 600`-token handoff ceiling.

## Highlights

- **Optional Native Python AST Extractor (`src/harness/pythonAst.ts`)**: Parses Python files using Python's stdlib `ast` module inside an isolated subprocess (`python -I -B -S`) communicating over JSON stdin/stdout. Never executes, compiles, or imports analyzed repository code. Handles `def`, `async def`, `class`, absolute/relative/aliased imports, explicit `__all__` and `__init__.py` re-exports, scoped shadowing/reassignment tracking, and isolated syntax-error reporting (`syntaxErrorCount` / `syntaxErrorFiles`).
- **Bounded 4-Hop Bidirectional Traversal & Ranking (`src/harness/surgicalSlice.ts`)**: Performs deterministic forward and reverse BFS up to `MAX_PYTHON_HOPS = 4` with cycle detection and cross-package import discovery (existence-checked before batched git-ignore checks so both git and non-git repos stay fast and safe). Prioritizes active non-leaf call chains ahead of direct imports, facade re-exports, and redundant package `__init__.py` re-exports, deduplicating rendered `Caller`/`Dep` lines by `(fromPath, toPath, symbol)` inside the `<= 600`-token handoff budget. Non-Python JS/TS output is preserved byte-identically.
- **Cache Isolation Fix**: `pythonExecutable: null` now returns `python-disabled` before cold, warm, partial, or empty LRU cache lookups, eliminating cross-arm cache bleed without manual cache clearing.
- **Exact Per-Edge Provenance Validation (`src/eval/relayProof.ts`)**: `screenDeliveredPayloadAgainstOracle` binds sensitive symbol/path exemptions outside non-oracle `sourceRefs` strictly to anchored rendered `Caller`/`Dep` lines, independently re-verified against live non-oracle disk files by SHA-256, containment, non-symlink/single-link checks, line bounds, call/import syntax, enclosing symbol definition, and symbol occurrence. Fabricated relationships, incorrect line numbers or enclosing symbols, arbitrary prose leaks, trailing text, forged provenance, oracle file references, assertions, hidden hints, and numeric values remain rejected.
- **Sanitized Per-Tool Telemetry & Sandbox Hardening (`src/eval/relayCodex.ts`)**: Adds `summarizeToolTelemetry()` (`toolCount`, `totalResultBytes`, `resultBytesObservableCount`, `totalFileReads`, `uniqueFilesRead`, `repeatedFileReads`, zero raw outputs/paths/commands) and hardens `probeCodexSandbox()` with bounded retry/backoff cleanup (`maxCleanupRetries: 6`), separate non-fatal cleanup diagnostics (`onCleanupFailure`), preserved primary errors, and explicit malformed-RPC errors.

## Optional Python Requirements & Fallback Behavior

- **Node.js `>= 20`** is required.
- **Python 3** is **optional**. When `python` / `python3` is missing, disabled (`pythonExecutable: null`), returns invalid JSON, or exceeds the `800 ms` subprocess timeout, HyperSABMemory degrades gracefully to source-pinned framing (`0` Python edges) with a sanitized warning and continues to enforce the `<= 600`-token budget.
- Dynamic imports (`importlib`), `from pkg import *`, and runtime monkey-patching are intentionally skipped rather than speculated.

## Resource Limits

All existing `SURGICAL_SLICE_LIMITS` remain unchanged:

| Limit | Value |
|---|---|
| `maxCandidatePaths` | `64` |
| `maxParsedFiles` | `20` |
| `maxFileBytes` | `256 KiB` |
| `maxTotalBytes` | `1 MiB` |
| `maxImportDepth` (JS/TS) | `2` |
| `MAX_PYTHON_HOPS` (Python) | `4` |
| `deadlineMs` (synchronous read/parse) | `150 ms` |
| `PYTHON_SUBPROCESS_TIMEOUT_MS` | `800 ms` |
| Handoff token ceiling | `<= 600` estimated and conservative tokens |

## Benchmark Methodology & Results

**Methodology:** Balanced counterbalanced blocks across three arms (`A`: `summary-note` prose ≤600 tok; `B`: `structured-no-python-ast` with `pythonExecutable: null`; `C`: `structured-with-python-ast`), frozen `gpt-6.3-astra`, zero retries, isolated `CODEX_HOME`, `probeCodexSandbox()` preflight before reservation, registered handoff SHA-256 enforced before launch and at `thread/inject_items` wire injection, exact per-edge provenance screening, immutable external oracle restore for `pass-after`, and sanitized per-tool telemetry.

### Three-Fixture, 18-Assignment Live Codex Trials on Synthetic Fixtures (Phase 1H.4: `multihop-payroll-py`, `crosspkg-ledger-py`, `largerepo-telemetry-py`)

> **Scope warning:** The `38.73%` and `40.80%` token reductions below come **strictly from live Codex trials on three synthetic fixtures (18 balanced assignments, Phase 1H.4)** (`18/18` strict acceptance across `A=6/6`, `B=6/6`, `C=6/6`). Do not generalize beyond these synthetic fixtures without larger independent repositories.

- **Ratio-of-sums total token reduction (6 blocks combined):**
  - `C` vs `B` (structured AST vs structured no-AST): **`38.73%`** (`289,429` vs `472,389`)
  - `C` vs `A` (structured AST vs prose): **`40.80%`** (`289,429` vs `488,865`)
  - `B` vs `A`: `3.37%` (`472,389` vs `488,865`)
- **Per-fixture ratio-of-sums:**
  - `multihop-payroll-py` (`ABC`, `CBA`): `C` vs `B` **`29.45%`** (`96,360` vs `136,586`), `C` vs `A` **`44.55%`** (`173,771`)
  - `crosspkg-ledger-py` (`BCA`, `ACB`): `C` vs `B` **`46.38%`** (`94,722` vs `176,653`), `C` vs `A` **`35.83%`** (`147,608`)
  - `largerepo-telemetry-py` (`CAB`, `BAC`): `C` vs `B` **`38.20%`** (`98,347` vs `159,150`), `C` vs `A` **`41.28%`** (`167,486`)
- **Combined mean deltas (`C − B` / `C − A`):** total tokens `−30,493.33` / `−33,239.33`, tool calls `−1.67` / `−1.67`, observed file reads `−1.0` / `−2.0` (`0` repeated reads across all 18 runs), result bytes `−1,545.0` / `−1,492.33`, latency `−5,984.17 ms` / `−8,828.33 ms`.

### Earlier Mixed `shiftgrid-python` Results

- **Wave 1 Part B single-trial (v1.7.0, pre-Python AST):** Fell back gracefully with `0` AST edges and showed **no AST lift** (`94,834` tok / `5` resps vs `57,339–58,537` tok / `4` resps).
- **Phase 1G.3 Cohort 1 live run (`ABC`, `ACB`, `n = 2`; registered in 1G.2):** `C − B` mean **`+262`** total tokens (**0W / 0T / 2L**), uncached `+88.5`, `wallMs` `−501 ms`; `C − A` mean `+3,211.5` (**0W / 0T / 2L**).
- **Phase 1G.6 Cohort 2 recovery live run (`BAC`, `BCA`, `CAB`, `CBA`, `n = 4`; registered in 1G.5):** `C − B` mean **`−2,143`** total tokens (**2W / 0T / 2L**), uncached `−2,639.5`, `wallMs` `−327 ms`; `C − A` mean `−5,793.75` (**2W / 0T / 2L**).
- **Combined descriptive (`n = 6`, `7,533 s` complete-block end-to-start gap disclosed; archived incomplete `BAC` slots `sg-3-1`/`sg-3-2` excluded):** `C − B` mean **`−1,341.33`** total tokens (**2W / 0T / 4L**), uncached `−1,730.17`, `wallMs` `−385 ms`; `C − A` mean `−2,792` (**2W / 0T / 4L**).
- Note: On `shiftgrid-python` (a small 5-module package where most symbols fit in minimal file reads), Python AST results were mixed across blocks — demonstrating that lift is strongest on multi-hop, cross-package, and larger-repo dependency chains.

## Known Issues & Release Impact Assessment

### 1. Active-Decision Supersession Projection Fix & Remaining Boundaries

- **Fix applied (`35a49d8`, `33b31fd`):** Introduces `src/harness/taskProjection.ts` (`projectTask()` + deterministic `\w`-bounded `hasExactStatement()`, zero semantic inference) and wires active filtering across:
  - `src/harness/taskContext.ts` (`renderTaskCapsule`, `restoreTaskContext` anchors/excerpts, `decisionEvidence` rationale omission, `reread`, `changed`, `decisionsStatus`)
  - `src/mcp/taskTools.ts` (`full`, `compact`, `brief` incl. `explicitScope`, `linkedConstraints`, `briefMemories` rationale/guidance omission, `crossFileAnswer`, `evidenceBundle`, and `hypersabmemory_task_grounded_query`)
  - `src/harness/adaptiveTaskContext.ts` (active `decisions` and linked `lesson` filtering)
  - `src/harness/surgicalSlice.ts` (`Prior notes(data)` ordering, `excerptLines`, `readmeInfo.lines`, `Diff(data)`, candidate/import discovery)
  - `src/memory/groundedSearch.ts` (`allowsDecision` and `allowsStatement` filtering for `recorded_rationale` / `recorded_constraint` claims and `relationships`)
  - `src/cli/taskWorkflow.ts` (`startTask`, `listTasks`, `showTask`, `checkpointTask`, `resumeTask`, `releaseTask` active `task` projection while preserving raw `restoreTaskContext()` labelled `SUPERSEDED` history)
- **Preservation guarantees:** Legitimate active evidence is preserved (only leaking `rationale` / `guidance` / `excerpt` fields are omitted); clearly labelled `classification: 'SUPERSEDED'` records remain in `_meta`, `restoreTaskContext()`, CLI relay output, and original stores; payloads for tasks with no supersession stay byte-identical.
- **Remaining limitations:**
  1. Exact-text deterministic matching only (paraphrases, rewordings, and case-altered variants are not inferred).
  2. Free-form user-authored fields (`summary`, `nextAction`, `openIssues`, `blockers`, `completedWork`, `checks`) are not rewritten if they repeat a superseded statement verbatim.
  3. Eval harness (`src/eval/relayProof.ts`) is untouched so historical benchmark code and hashes remain frozen.

### 2. Non-Fatal Windows Sandbox Temp-Dir Cleanup (`EBUSY`)

- In Phase 1H.4 (`scratch/launch-audit-phase5-h4/evidence-1h4/live/stage-diagnostics.jsonl`), 3 of 18 `sandbox-preflight-cleanup` calls logged non-fatal `EBUSY` after 7 attempts (`pathRetained: true`, isolated from task execution; all 18/18 pilot slots passed strict acceptance).

### 3. Production Dependency Audit & Dev-Only Advisory

- `npm audit --omit=dev --json` reports **`0` production vulnerabilities**.
- Disclosed dev-only advisory: `vite` `8.3.0-8.3.6` (`GHSA-p4f5-76q4-ffq7`, critical, `fixAvailable: true`) — dev dependency only, not shipped in the published npm tarball.
