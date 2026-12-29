# HyperSABMemory v1.9.0-preview.3 Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Local preparation candidate on `feature/preview3-dashboard` (baseline `31fd452`). Not yet pushed, tagged, merged, or published to npm.

## Highlights

### 1. Redesigned 7-View Local Dashboard
- Rebuilds `hypersabmemory dashboard` into modular browser views (`Overview`, `Memories`, `Tasks`, `Continuity`, `History`, `Diagnostics`, `Settings`) while keeping all assets zero-dependency, local-only, and strictly bound to `127.0.0.1` (no telemetry).
- Adds bounded, loopback-guarded `/api/memories` (search, category/state filtering, `superseded` visibility, forgotten exclusion, secret redaction) and `/api/diff` (`HEAD` comparison).
- Includes responsive navigation, keyboard focus handling, `System`/`Light`/`Dark` theme selection, and opt-in 10s auto-refresh that pauses automatically when the tab is hidden.

### 2. Recovery & Handoff Task-ID Fidelity
- Ensures **all three copyable recovery and handoff commands** on the **Continuity** view preserve the explicitly selected task ID via `safeTaskId()` (`/^task_[a-f0-9-]+$/i`):
  - `hypersabmemory recover --format handoff --write HANDOFF.md --task <shortId>`
  - `hypersabmemory recover --task <shortId>`
  - `hypersabmemory handoff --surgical --task <fullId>` (emitted only when the resolved task matches the selected task ID)
- Rejects unsafe/injection selector strings and drops `--task` when selection is ambiguous and unselected.

### 3. CLI `isFreshCleanActiveClaim` Warning Parity
- Reconciles dashboard recovery pills, warnings, and Overview subtitles with `src/cli/recoverCommand.ts`:
  - **Fresh clean active claim** (`release` followed by `recover --claim`): displays `active lease` (`prov-unknown`) and `Active lease held — not yet released.` without a false `unclean exit` alarm, while keeping any non-exit warnings (stale sources, corrupt snapshot).
  - **Genuine interruption** (`after_unclean` or unreleased session without clean `recover_claim`): preserves `prov-fail`, `· unclean exit`, and `Previous session ended without a clean exit` warnings.
  - **Expired lease**: preserves `prov-fail`, `· lease expired`, and `lease: expired` metadata.

### 4. Standalone Launch & Destructive Rollback Documentation
- Updates launch guidance to use standalone `hypersabmemory dashboard` without activating `FileWatcherHook` or periodic auto-checkpoints.
- Corrects prior "read-only dashboard" phrasing: inspection endpoints are read-only, **except** the **History** view exposes a **destructive `Roll back…` operation (`POST /api/rollback`)** that resets Git to the selected commit, discards uncommitted tracked changes, and removes later commits from the current branch (behind loopback `Host`, `application/json`, `x-hypersabmemory`, and confirmation dialog guards).
- Replaces outdated `docs/dashboard.png` and adds `docs/dashboard-tasks.png` and `docs/dashboard-continuity.png` captured from realistic sample data.

## Compatibility & Migration
- Preserves all `v1.9.0-preview.2` storage formats, session-bound lease credentials, MCP tool contracts, and CLI commands with zero breaking changes.
- Periodic auto-checkpoints remain **off by default** until `hypersabmemory watch` is explicitly started.
