# HyperSABMemory Experimental Preview (`1.6.0-preview.1`) — Installation & Usage Guide

This guide covers installing and testing the **experimental JSON-backed preview candidate** (`hypersabmemory@1.6.0-preview.1`), kept strictly distinct from the published npm `1.5.0` (`latest`) release.

## Identity & Scope

- **Package & Version:** `hypersabmemory@1.6.0-preview.1` (`preview` channel; packed archive `hypersabmemory-1.6.0-preview.1.tgz`).
- **Default Storage Backend:** JSON store (`.hypersabmemory/memory_store.json`, crash-safe `.tmp`/`.bak`/`.pending.json`/`.tombstones.ndjson` + file lock).
- **Requirements:** **Node.js >= 20** (tested locally on Node `v22.14.0`), **Git**, and a prebuilt/compilable `better-sqlite3@12.9.0` addon for the coordination task ledger (`tasks-coordinator.sqlite`).
- **Workspace Safety:** `setup` never modifies Git history, never overwrites tracked `AGENTS.md` / `Memory.md` by default, and excludes `.hypersabmemory/` via `.git/info/exclude`.

---

## 1. Install From Local Packed Tarball

Build and pack in the candidate checkout, or obtain `hypersabmemory-1.6.0-preview.1.tgz` and verify its SHA-256 digest before installing into a clean directory:

```powershell
# 1. Verify archive digest (compare against the release decision packet)
Get-FileHash -Algorithm SHA256 .\hypersabmemory-1.6.0-preview.1.tgz

# 2. Install into an isolated tool prefix (keeps your target repo dependencies untouched)
mkdir $env:USERPROFILE\hm-preview
npm install --prefix $env:USERPROFILE\hm-preview --no-audit --no-fund .\hypersabmemory-1.6.0-preview.1.tgz

# 3. Verify distinct identity
node "$env:USERPROFILE\hm-preview\node_modules\hypersabmemory\dist\cli\index.js" --version
# Expected output: 1.6.0-preview.1
```

If installing in an **offline** environment, pass `--offline --ignore-scripts` against a populated local npm cache containing the runtime dependencies plus the matching `better-sqlite3` prebuild, then run `npm rebuild better-sqlite3 --offline --prefix <install-dir>`.

---

## 2. Wire Up a Git Workspace

Inside any target Git repository (use a disposable copy or branch for preview validation):

```powershell
$cli = "$env:USERPROFILE\hm-preview\node_modules\hypersabmemory\dist\cli\index.js"

# Wire MCP servers (.cursor/mcp.json, .mcp.json, .vscode/mcp.json) without touching instruction files
node $cli setup --mcp-only

# Verify store integrity, containment, MCP config syntax, and live stdio handshake
node $cli doctor
```

Omit `--mcp-only` if you also want untracked IDE rule adapters written (`.cursor/rules/`, `.windsurfrules`, `.github/copilot-instructions.md`).

---

## 3. Core Preview Workflows

### Pin creation-time evidence hashes & explicitly supersede decisions

```powershell
# Record a decision pinned to current canonical file SHA-256 hashes
node $cli remember "LEGACY: Allow lenient timeouts in src/api.ts" -c decision --artifact src/api.ts --pin-evidence

# Explicitly replace an outdated decision while preserving audit history
$oldId = 'mem_replace_with_the_id_printed_above'
node $cli supersede $oldId "STRICT: Require 1500ms timeout in src/api.ts" `
  --reason "Close cascading slow-loris risk" `
  --intent "Bound slow upstream retries" `
  --artifact src/api.ts --pin-evidence

# Inspect preserved invalidation history (superseded + forgotten chain)
node $cli memory-history $oldId --json
```

### Resume tasks with scoped brief retrieval & drift checks

```powershell
# Start a tracked task pinning current source files
node $cli task start "Audit request timeouts" --source src/api.ts --acceptance "Keep handler non-blocking"

# View lean brief context scoped strictly to selected files
$shortId = 'task_replace_with_the_id_printed_above'
node $cli task show $shortId --brief --include src/api.ts --json
```

Over MCP (`hypersabmemory_task_context`), pass `{ taskId, brief: true, includePaths: ["src/api.ts"], excludePaths: ["src/other.ts"] }`:
- If `coverage.historicalEvidenceStatus` is `"modified"`, re-verify the changed file via `hypersabmemory_task_grounded_query` before relying on older guidance.
- Use `hypersabmemory_task_checkpoint` with `rememberItems` (`statement`, `rationale`, `evidencePaths`, optional `supersedesIds` / `invalidationReason`) to promote scoped lessons with creation-time SHA-256 provenance.

---

## 4. Clean Uninstall

Back up any memory and task history you want to keep before removing the workspace integration.

```powershell
node $cli remove
```

Removes `hypersabmemory` entries from `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json` (preserving JSONC comments and user-owned MCP servers), deletes `.hypersabmemory/`, and restores `.git/info/exclude`.
