# HyperSABMemory v1.9.0-preview.2 Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Local preparation candidate branched from `v1.9.0-preview.1` (`e6c78e5356ad3e417af12ed47c057b7981362576`). Not yet pushed, tagged, or published to npm.

## Highlights

### 1. P0 — Session-Bound Lease Ownership
- Separates reusable **agent identity** (`agentId`) from per-session **ownership identity** (`sessionId` + 256-bit `leaseToken`).
- Persists only the domain-separated SHA-256 hash of `leaseToken` in `tasks-coordinator.sqlite` (`task_leases`) atomically inside the same `BEGIN IMMEDIATE` transaction as `tasks.json` — **zero `tasks.json` schema break** and **zero plaintext tokens** in repositories, recovery snapshots, or dashboard APIs.
- Blocks same-`agentId` active lease takeovers (`CLAIM_CONFLICT`) across `TaskLedger`, CLI, `recover --claim`, and MCP.
- Eliminates silent adoption of newer `revision` / `leaseGeneration` in `checkpointTask()`, `releaseTask()`, `resumeTask()`, and `RelayLifecycleEngine.recordObservedCheckpoint()`.
- Stores private credentials per `(canonicalWorkspace, taskId, sessionId)` under the OS user-private state root (`0o700`/`0o600`). Setting `HYPERSABMEMORY_SESSION_ID` once per session enables automatic credential tracking with zero token copy-paste.

### 2. P1 — Supersession Precision Semantics
- Replaces ASCII `\w` substring filtering with deterministic Unicode-aware statement semantics (`src/harness/taskProjection.ts`):
  - **Preserves legitimate evidence**: post-qualified rules (`Use old cache only in fixtures`, `Use old cache except when offline`, `Use old cache unless invalidated`, `Use old cache for testing`, `Use old cache (fixtures only)`), direct inline negation (`Do not use old cache`, `Never use old cache`), hyphenated/version identifiers (`cache-v2`, `v10`, `v1beta`), and Unicode word boundaries (`café`, `caféキャッシュ`).
  - **Preserves zero-leak protections**: exact standalone statements, wrapped/numbered excerpts (`Decision:`, `Rationale:`, `1|`, `L2:`), whitespace variants, and verbatim reference quotes (`Supersedes <retired>`, `Do not revert to <retired>`, `Replaced <retired> because ...`).
  - Adds `filterStatementLines()` for mixed multi-line evidence while leaving original stores and source bytes untouched.

### 3. P1 — Context Reliability & Upgrade Coverage
- Prevents `decisionPins` from classifying decisions `VERIFIED` when unresolved conflicts exist.
- Surfaces corrupt/unreadable `graph.json` explicitly in `StructuralGraphEngine.getGraphSummary()` (`corrupt: true`) instead of silently reporting `0 nodes mapped`.
- Filters `SUPERSEDED` sources and retired `nextAction` in dashboard `/api/tasks`.
- Adds published `1.9.0-preview.1` to `scripts/upgrade-regression.mjs` alongside `1.4.0`, `1.4.1`, `1.5.0-preview.1`, and `1.8.0`.

## Compatibility & Migration
- `tasks.json` remains `schemaVersion: 1` with unchanged keys (`v1.8.0` and `v1.9.0-preview.1` readers remain compatible).
- Legacy unbound leases require explicit `--revision <n> --lease-gen <n>` on CLI `checkpoint`/`release` and never silently adopt ledger values.
- If an older writer mutates `tasks.json` out-of-band while a session-bound lease is active, `preview.2` detects the mismatch and fails closed with `OWNERSHIP_CONFLICT`.
