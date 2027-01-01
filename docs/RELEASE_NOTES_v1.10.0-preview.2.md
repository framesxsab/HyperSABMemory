# HyperSABMemory v1.10.0-preview.2 Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Prepared on `release/v1.10.0-preview.2` from verified implementation baseline `40dd36b24dfacce90e8ef37364664c5717d0ac55` (branched from `ba1a312` on `release/v1.10.0-preview.1`, descendant of `v1.10.0-preview.1` @ `d9a33e63fd1ec000d5c02106825f11cc024750f6`). Install explicitly with `npx -y hypersabmemory@1.10.0-preview.2` once published; stable `latest` remains `1.9.1`.

## Highlights

### 1. Qualified Verification Scope Labels in Handoffs & Task Relays
- Qualifies every active decision pin line in the shared `formatRelay()` renderer (`src/harness/taskContext.ts`, used by `handoff`, `task show`, `task checkpoint`, and `task resume`):
  - `VERIFIED · linked task file matches | task file bytes match · decision unassessed · <decision>`
  - `DRIFTED · <task conflict unresolved | no active task pins | task evidence changed/missing/unavailable> · decision unassessed · <decision>`
  - `VERIFIED (bytes match) · <path>` / `DRIFTED (bytes changed|missing|unavailable) · <path>`
  - `Receipt · ... · <n> pins match · <m> drifted · <k> quarantined · <ms> ms`
- Preserves the compact `SUPERSEDED · <path>` and `SUPERSEDED · decision pins for <decision>` prefix/width so multi-task handoffs stay inside the 600-token ceiling.
- Separates task scope from workspace memory once in handoff headings (`## Active tasks (task-scoped)` vs `## Top active facts (workspace memory, unverified)`) and in `task show` (`task-scoped; separate from workspace memory`).
- Updates capsule guidance to `Trust VERIFIED excerpts as matching file bytes only (decisions unassessed)`.
- Preserves all machine-readable classifications (`VERIFIED` / `DRIFTED` / `SUPERSEDED`), JSON contracts, task ownership checks, and historical records. Never auto-retires an independently maintained task copy by textual similarity.

### 2. Per-File Evidence Transparency in Dashboard Memories
- Reuses the single `evaluateMemoryEvidence()` call already executed per returned row in `GET /api/memories` (zero extra filesystem reads, opens, stats, or lstats; no new route, database, worker, or network request).
- Adds optional additive row fields `fileChecks?: Array<{ pathIndex: number; status: 'current' | 'modified' | 'missing' | 'unavailable' }>` and `checksTruncated?: boolean`, capped at `16` entries, omitting ambiguous redaction collisions and conflicting duplicate statuses while keeping aggregate `freshness` across all references.
- Expands **Memories → Memory history** items to display **Decision** / **Supporting evidence** (`Current`, `Modified`, `Missing`, `Unavailable`, `No captured digest`, `Status omitted`) / **Decision applicability** (never claiming semantic validity; using aggregate `freshness` when truncated or when no individual checks are emitted) with safe fallback for older server responses.
- Keeps **Diagnostics → Context inspector** and MCP wire behavior unchanged (ordinal-only, rejects `includeProvenance: true` with HTTP 400).

### 3. Selective Code + Policy Pinning Workflow & Docs
- Clarifies `remember --pin-evidence` and `supersede --pin-evidence` help text for selectively pinning both implementation and requirement/policy documents via repeatable `--artifact <path>` flags.
- Adds an 8-step selective code+policy pinning walkthrough in `docs/WORKFLOWS.md`, refreshed `docs/dashboard-memories-evidence.png` screenshot, updated editorial theme tokens in `Design.md`, and aligned `README.md`, `Architecture.md`, `docs/KNOWN_LIMITATIONS.md`, and `docs/AGENT_HANDOFF.md`.

### Explicit Non-Goals (Not Implemented)
- No automated semantic decision validation, automatic cross-scope supersession, detection of unrecorded requirement changes, storage schema migrations, knowledge graph rewrites, mandatory Git provenance, embeddings, vocabulary expansion, CLI startup refactoring, source-map removal, or default token budget increases.

## Try It
See [PREVIEW_TESTER_GUIDE.md](PREVIEW_TESTER_GUIDE.md) for the disposable-repo walkthrough covering both the Context Inspector (`v1.10.0-preview.1`) and Evidence Transparency (`v1.10.0-preview.2`).

## Compatibility & Migration
- Fully backward compatible with `v1.9.1` and `v1.10.0-preview.1` stores, task ledgers, session-bound leases, CLI JSON contracts, MCP schemas (`full`: 18 default / 19 opt-in tools; `relay`: 4 tools), and token budgets (`1,500` header / `600` capsule / `400` context block / `16 KiB` Inspector).
- Periodic Git auto-commits remain **off by default**.
