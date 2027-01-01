# HyperSABMemory v1.10.0-preview.1 Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Prepared on `release/v1.10.0-preview.1` from verified implementation baseline `f9fa8a54116fe694cada7e3f25a44ba01761e67c` (branched from `origin/main` `fd4fa2b`, `v1.9.1` stable). Install explicitly with `npx -y hypersabmemory@1.10.0-preview.1`; stable `latest` remains `1.9.1`.

## Highlights

### 1. Context Inspector & Request-Scoped Tracing
- Adds read-only local inspection across **CLI** (`explain <route> [query] [--expected <id>] [--task-id <id>] [--json]`), **opt-in full-profile MCP** (`hypersabmemory_inspect`, gated behind `HYPERSABMEMORY_INSPECT=1`; excluded from `relay`), and **Dashboard Diagnostics → Context inspector** (`POST /api/inspect`, same-origin + 4 KiB request limit + `Cache-Control: no-store`).
- Powered by a Node `AsyncLocalStorage` observer (`src/harness/requestTrace.ts`) wired directly into live production decision points across `query`, `memory`, `graph`, `idle`, `full`, `query_evidence`, `task_grounded_query`, `dashboard`, `list`, and `handoff` (including fast stdio and SDK MCP dispatch).
- Disabled by default: zero added default context tokens, zero added default MCP schema bytes (`full`: 18 tools / `relay`: 4 tools), zero default trace files, zero telemetry, zero network calls, and observer failures cannot alter normal reads.

### 2. Deterministic Ranking Explanations & Reason Codes
- Exposes exact comparator precedence (`exact path > runtime definitions > definitions > adjusted score > stable posting order`), `aheadBy` against the next candidate, up to 8 per-term BM25 contributions, duplicate provenance drops, graph fallback/corruption state, and reciprocal-rank fusion metadata.
- Reports structured decisive reason codes (`NO_LEXICAL_MATCH`, `AMBIGUOUS_IDLE_MATCH`, `QUERY_TOO_BROAD`, `CONTENT_LIMIT`, `DUPLICATE`, `RESULT_LIMIT`, `TOKEN_BUDGET`, `STALE_EVIDENCE`, `CONFLICT`, `NO_STORE`, `TASK_SCOPE_UNSUPPORTED`, `INVALID_REQUEST`, `READ_FAILED`).
- Corrects `list`/`recall` CLI help and documentation to describe literal substring matching rather than BM25.

### 3. Rendered Evidence Membership & Task-Scope Safety
- Derives delivered membership (`DELIVERED` vs `NOT_CONFIRMED`) from final rendered/serialized outputs across `idle`, full context headers (fact boundaries vs retained prefix), and projected `handoff` facts. Summary mentions, receipts, and clipped lines never establish delivery; minimal headers with unreliable boundaries report unavailable provenance.
- Rejects `taskId` on workspace-wide reads (including `handoff`) with `INVALID_REQUEST` / `TASK_SCOPE_UNSUPPORTED` rather than silently falling back to a workspace read. Only `task_grounded_query` accepts a task selector.

### 4. Freshness, Supersession & Compression Accounting
- Separates historical saved-reference state (`modified`, `missing`, `unavailable`) from current independently verified assertions and pinned task revisions (edits, deletions, renames, exact restorations). A matching file digest proves byte identity only, never semantic correctness or implementation compliance (`compliance: 'not_verified'`).
- Instruments existing `1,500`-token header and `600`-token compact handoff renderers without changing default budgets, reporting original/used estimates, dropped reads, clipped memory, omitted sections, and protected-section `TOKEN_BUDGET` warnings.

### 5. Privacy & Performance Boundaries
- Serializes only opaque request-local member ordinals (max 256), counts, timings, and numeric scores inside a hard **16 KiB** JSON cap (with explicit `truncated` / `droppedStages` flags). No raw prompts, source payloads, secrets, private filesystem paths, forgotten/superseded IDs, or quarantine contents are emitted.
- No retrospective cross-process trace storage exists; each inspection executes a fresh local read.
- **Not shipped:** Offline vocabulary expansion (`scripts/vocabulary-experiment.mjs`) remains strictly outside production after measuring an +84.7% overall warm p95 latency regression against the 10% experimental gate.

## Try It in 5 Minutes
See [PREVIEW_TESTER_GUIDE.md](PREVIEW_TESTER_GUIDE.md) for a self-contained disposable-repo walkthrough and feedback questionnaire.

## Compatibility & Migration
- Preserves `v1.9.1` storage formats, task ledgers, session-bound lease credentials, MCP default tool listings/schemas, CLI defaults, context budgets, and `eval` / `eval:baseline` behavior with zero breaking changes.
- Periodic Git auto-commits remain **off by default**.
