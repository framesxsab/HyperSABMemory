# HyperSABMemory — Upcoming Developer Preview (`v1.6.0-preview.1`) Technical & Install Guide

This guide covers qualification status, local archive verification, upgrading, and testing for the **upcoming JSON-backed developer preview** (`hypersabmemory@1.6.0-preview.1` at commit [`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e) on branch [`release/1.6.0-preview.1-qualification-13f59690`](https://github.com/framesxsab/HyperSABMemory/tree/release/1.6.0-preview.1-qualification-13f59690)), kept strictly distinct from published npm releases.

## Package Identity & Current npm Tags

| Package identity | Status | How to select it |
|---|---|---|
| **Stable (`v1.5.0`)** | Available on npm (`latest`) | `npx hypersabmemory@latest` or exact `hypersabmemory@1.5.0`. |
| **Developer Preview (`v1.5.0-preview.3`)** | Available on npm (`preview`) | Existing npm `preview` tag. Recheck the registry before using `@preview`. |
| **Upcoming Developer Preview (`v1.6.0-preview.1` at [`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e))** | **Not yet released — Pending Release Qualification** | Install a digest-verified local qualification archive into an isolated prefix and invoke its explicit CLI entry. |

Verified local qualification archive digests for [`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e) (`13f5969092aa8debf7df1ed670837d9e1a45e76e`):

| Local archive | Verified SHA-256 |
|---|---|
| Linux x64 Node 24.14.1 / npm 11.11.0 archive | `cae99923c3f062b4b8aaa1632e2db6af9db0ca4ee378210fa0acda02832ef518` |
| Windows qualification archive | `d29565ac32d64a724f7b64a4dfd4231b21ad364a962eb0314f4bc181a2d76065` |

## Release Qualification Status & Remaining Gates

- **Development validation (passed on [`13f5969`](https://github.com/framesxsab/HyperSABMemory/commit/13f5969092aa8debf7df1ed670837d9e1a45e76e)):**
  - **550/550** local serial regression tests passed (`--maxWorkers=1`), including unchanged 5-second repository workload deadlines, snapshot interleaving/mutation probes, write-boundary rejections, and exact `v1.5.0` archive-to-archive upgrade checks.
  - **9/9** hosted CI lanes passed across Linux, macOS, and Windows on Node 20, 22, and 24 ([GitHub Actions run 47637474530](https://github.com/framesxsab/HyperSABMemory/actions/runs/47637474530); attempt 1 passed 8/9 and a single-job retry on Windows Node 20 passed without changing any deadline or runtime code).
- **Pending Release Qualification (blocking npm publication):**
  - Formal Profile 1 preview qualification: 1 gate measured (installed setup clean diff) and **28 criteria unmeasured** across unseen retrieval, safety, benchmark, and live continuation cohorts.
  - Hosted Release workflow replay and exact Linux Node 24 publication artifact binding.
  - Independent security acceptance bound to the final release identity.
  - Separate owner authorization for release tag and npm `preview` publication (preserving `latest` on stable `v1.5.0`).
- **Default Storage Backend:** JSON store (`.hypersabmemory/memory_store.json`, `.tmp`/`.bak`/`.pending.json`/`.tombstones.ndjson` + `.lock`). Experimental SQLite V2 memory storage remains a separate unintegrated track.
- **Requirements:** **Node.js >= 20**, **Git**, and a working `better-sqlite3@12.9.0` prebuild or native C++ build toolchain for task coordination (`tasks-coordinator.sqlite`).

---

## 1. Install From Local Qualification Tarball

Verify the archive SHA-256 digest before installing, install into an isolated tool prefix so your target project's `package.json` stays untouched, and invoke the installed `dist/cli/index.js` directly (never unversioned `npx hypersabmemory`, which resolves published `latest` = `1.5.0`):

```powershell
# 1. Verify archive digest against the table above
Get-FileHash -Algorithm SHA256 .\hypersabmemory-1.6.0-preview.1.tgz

# 2. Install into an isolated tool prefix
mkdir $env:USERPROFILE\hm-preview
npm install --prefix $env:USERPROFILE\hm-preview --no-audit --no-fund .\hypersabmemory-1.6.0-preview.1.tgz

# 3. Verify distinct identity
$cli = "$env:USERPROFILE\hm-preview\node_modules\hypersabmemory\dist\cli\index.js"
node $cli --version
# Expected output: 1.6.0-preview.1
```

In an **offline** environment, pass `--offline --ignore-scripts --no-audit --no-fund` with a locked `package-lock.json` and populated npm cache containing runtime dependencies plus the matching `better-sqlite3` prebuild, then run `npm rebuild better-sqlite3 --offline --prefix <install-dir>`.

---

## 2. Wire Up a Workspace (Fresh or Upgrading From `v1.5.0`)

### Fresh disposable Git workspace

```powershell
# Wire MCP servers (.cursor/mcp.json, .mcp.json, .vscode/mcp.json) without creating rule files
node $cli setup --mcp-only

# Verify store integrity, containment, JSON/JSONC MCP syntax, and live stdio handshake
node $cli doctor
```

Omit `--mcp-only` if you also want untracked IDE rule adapters written (`.cursor/rules/`, `.windsurfrules`, `.github/copilot-instructions.md`, `.agents/skills/hypersabmemory/SKILL.md`).

### Upgrading an existing `v1.5.0` workspace

1. Stop all active MCP servers, watchers, and CLI sessions in the workspace.
2. Back up the complete `.hypersabmemory/` directory, `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`, and any authored `Memory.md`. Test the upgrade in a disposable copy first.
3. Run `node $cli setup --mcp-only` followed by `node $cli doctor`. Verify existing sibling MCP servers and tracked authored files remain intact while the `hypersabmemory` launch path points to the installed preview CLI.
4. Run `node $cli list` to confirm prior active memories remain readable. Note that `list` prints only IDs, categories, and statements; use `node $cli task show --brief --json`, `hypersabmemory_task_context({ brief: true })`, or `hypersabmemory_query_evidence` to inspect `historicalEvidenceStatus` / `evidenceState` (prior `v1.5.0` memories without pinned origin digests report `unknown` / `unknown_unhashed`).
5. **Single-writer coexistence caveat:** Do not continue mutating the same store with older `v1.5.0` binaries after forgetting or superseding records with `1.6.0-preview.1`, because `v1.5.0` does not read `.tombstones.ndjson` and does not expose `task` CLI subcommands.

---

## 3. Core Candidate Workflows (`node $cli ...`)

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

You can also pass `--supersede <ids...>` and `--reason <text>` directly on `remember`.

### Resume tasks with scoped brief retrieval & drift checks

```powershell
# Start a tracked task pinning current source files
node $cli task start "Audit request timeouts" --source src/api.ts --accept "Keep handler non-blocking"

# View lean brief context scoped strictly to selected files (sole active task auto-resolves, or pass <id>)
node $cli task show --brief --include src/api.ts --json

# Or acquire/renew a lease while viewing the scoped brief
node $cli task resume --agent dev-b --brief --include src/api.ts --json
```

Over MCP (`hypersabmemory_task_context`), pass `{ taskId, brief: true, includePaths: ["src/api.ts"], excludePaths: ["src/other.ts"] }`:
- If `coverage.historicalEvidenceStatus` is `"modified"`, `"missing"`, or `"unavailable"` (or if tracked task sources appear in `staleSources`), re-read or verify the changed file via `hypersabmemory_task_grounded_query` before relying on older guidance.
- Use `hypersabmemory_task_checkpoint` (or `node $cli task checkpoint --input <file|->`) with `rememberItems` (`statement`, `rationale`, `errorsAndFixes`, `evidencePaths`, optional `supersedesIds` / `invalidationReason`) to promote scoped lessons with creation-time SHA-256 provenance. Task checkpoint persistence and durable memory promotion execute in **separate persistence steps**; if promotion fails after checkpointing, inspect the reported `persistedRevision`, `ownershipState`, and `completedPromotions` before retrying.

### Recovering from a crashed process holding `.lock`

If a process is terminated while holding `.hypersabmemory/memory_store.json.lock`, reads and writes fail closed with `RECOVERY_LOCK_UNAVAILABLE` rather than risking corruption. Stop all MCP servers/CLI readers and writers in the workspace, inspect the sentinel, and clear only the lock:

```powershell
node $cli recover-lock --inspect
node $cli recover-lock --all-writers-and-readers-stopped --expected-pid <pid>
```

Never delete `memory_store.json`, `.tombstones.ndjson`, or `.pending.json`.

---

## 4. Clean Uninstall

Back up any memory and task history you want to keep before removing the workspace integration:

```powershell
node $cli remove
```

Removes `hypersabmemory` entries from `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json` (preserving JSONC comments and user-owned MCP servers), deletes `.hypersabmemory/`, and restores `.git/info/exclude`.
