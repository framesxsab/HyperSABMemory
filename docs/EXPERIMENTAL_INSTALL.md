> **Current stable series (`v1.11.0`):** Use `npx hypersabmemory` (or `npx -y hypersabmemory@1.11.0` once published; prior stable `1.10.0` remains available as `hypersabmemory@1.10.0`). See [WORKFLOWS.md](WORKFLOWS.md) for daily setup and experimental opt-in SQLite FTS5 migration (`HYPERSABMEMORY_STORAGE=fts5`). For verifying a pre-publication local qualification tarball, download the artifact from GitHub Actions, verify its SHA-256 against the acceptance ledger, install into an isolated prefix with `npm install --prefix <dir> --no-audit --no-fund <tarball>`, and invoke `<dir>/node_modules/hypersabmemory/dist/cli/index.js`.
>
> **Historical note:** The remainder of this file preserves the original `v1.6.0-preview.1` qualification instructions verbatim.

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

Install the qualification archive into a dedicated tool prefix to keep the target project's `package.json` untouched. Invoke the installed CLI directly. Registry commands such as `npx hypersabmemory@preview` resolve published releases. In Windows PowerShell, use `npm.cmd` if the execution policy blocks `npm.ps1`.

```powershell
$PreviewArchive = (Resolve-Path -LiteralPath '.\hypersabmemory-1.6.0-preview.1.tgz').Path
$PreviewPrefix = Join-Path $env:USERPROFILE 'HyperSABMemory Preview Tools'
$PreviewHashes = @(
    'cae99923c3f062b4b8aaa1632e2db6af9db0ca4ee378210fa0acda02832ef518'
    'd29565ac32d64a724f7b64a4dfd4231b21ad364a962eb0314f4bc181a2d76065'
)
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $PreviewArchive).Hash -notin $PreviewHashes) {
    throw 'Unexpected preview archive SHA-256'
}
npm.cmd install --prefix "$PreviewPrefix" --no-audit --no-fund "$PreviewArchive"
if ($LASTEXITCODE -ne 0) { throw 'Preview installation failed' }
```

For an offline install, put a verified consumer `package.json` and `package-lock.json` in the prefix. The lock's local archive reference must resolve to the verified tarball. Set `$PreviewNpmCache` to an existing npm cache with the runtime dependencies and a Windows `better-sqlite3` prebuild matching your Node version and architecture.

```powershell
npm.cmd ci --prefix "$PreviewPrefix" --cache "$PreviewNpmCache" --offline --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Offline install failed. Check the verified lock, archive path, and cache.' }
npm.cmd rebuild better-sqlite3 --prefix "$PreviewPrefix" --cache "$PreviewNpmCache" --offline
if ($LASTEXITCODE -ne 0) { throw 'Native task dependency rebuild failed. Check the Node version and cached Windows prebuild.' }
```

---

## 2. Wire Up a Workspace (Fresh or Upgrading From `v1.5.0`)

### Fresh disposable Git workspace

Run the following from the root of a disposable Git repository with a tracked `README.md`. Review team-tracked MCP configuration before setup. `--mcp-only` preserves existing server entries and skips rule adapters. It can add the preview entry to a tracked `.mcp.json`, `.cursor/mcp.json` or `.vscode/mcp.json`. Review the Git diff before committing.

```powershell
$cli = Join-Path $PreviewPrefix 'node_modules\hypersabmemory\dist\cli\index.js'
if ((node "$cli" --version) -ne '1.6.0-preview.1') { throw 'Wrong CLI version' }
node "$cli" setup --mcp-only
if ($LASTEXITCODE -ne 0) { throw 'MCP setup failed' }
node "$cli" doctor
if ($LASTEXITCODE -ne 0) { throw 'MCP launch check failed' }

$PreviewStarted = node "$cli" task start 'Review project setup' --source README.md --accept 'Record one verified next step' --agent preview-author --json | ConvertFrom-Json
if (-not $PreviewStarted.ok) { throw 'Task creation failed' }
$PreviewTaskId = $PreviewStarted.task.id
@{ next = 'Read README.md and verify the setup prerequisites.'; release = $true } |
    ConvertTo-Json -Compress |
    node "$cli" task checkpoint "$PreviewTaskId" --input - --agent preview-author --revision $PreviewStarted.task.revision --json
if ($LASTEXITCODE -ne 0) { throw 'Checkpoint and release failed' }
node "$cli" task show "$PreviewTaskId" --brief --include README.md --json
```

`doctor` checks the configured stdio launch. After reloading your IDE, call `hypersabmemory_get_context({})` to check the connection or `hypersabmemory_task_context({ taskId, brief: true })` with the printed task ID to restore the saved next action. Restore returns `TASK_NOT_FOUND` if there is no active task. The CLI checkpoint JSON field is `next`. The MCP checkpoint field is `nextAction`.

Codex CLI uses its own MCP registration. To opt in, run `codex mcp add hypersabmemory-preview -- node "$cli" mcp`, then check `codex mcp list`. Separate registration names distinguish the server entries. Both servers use the same `.hypersabmemory/` store when launched in the same workspace. Keep stable and preview writers on separate stores. For side-by-side evaluation, use independent checkout copies with separate `.hypersabmemory/` directories.

Omit `--mcp-only` if you also want untracked IDE rule adapters written (`.cursor/rules/`, `.windsurfrules`, `.github/copilot-instructions.md`, `.agents/skills/hypersabmemory/SKILL.md`).

### Upgrading an existing `v1.5.0` workspace

1. Stop all active MCP servers, watchers, and CLI sessions in the workspace.
2. Back up the complete `.hypersabmemory/` directory, `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json`, and any authored `Memory.md`. Test the upgrade in a disposable copy first.
3. Run `node $cli setup --mcp-only` followed by `node $cli doctor`. Verify existing sibling MCP servers and tracked authored files remain intact while the `hypersabmemory` launch path points to the installed preview CLI.
4. Run `node $cli list` to confirm prior active memories remain readable. Note that `list` prints only IDs, categories, and statements; use `node $cli task show --brief --json`, `hypersabmemory_task_context({ brief: true })`, or `hypersabmemory_query_evidence` to inspect `historicalEvidenceStatus` / `evidenceState` (prior `v1.5.0` memories without pinned origin digests report `unknown` / `unknown_unhashed`).
5. **One writer version per store.** Keep all stable MCP servers, watchers and CLI writers off the upgraded store. Alternating versions is unsafe even if only one process writes at a time. Stable `v1.5.0` ignores `.tombstones.ndjson`, so writing from it after preview forgetting or supersession can lose the invalidation guarantee.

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

# Filter brief memory selection to a path (sole active task auto-resolves, or pass <id>)
node $cli task show --brief --include src/api.ts --json

# Or acquire/renew a lease while viewing the scoped brief
node $cli task resume --agent dev-b --brief --include src/api.ts --json
```

Over MCP (`hypersabmemory_task_context`), pass `{ taskId, brief: true, includePaths: ["src/api.ts"], excludePaths: ["src/other.ts"] }`.

- Brief filters apply to that call's memory selection. A subsequent grounded query uses the task's captured source and evidence references and can verify a file excluded from the brief.
- If `coverage.historicalEvidenceStatus` or `staleSources` reports drift, reread the file first. To ground against its current bytes, [refresh the task's captured reference](WORKFLOWS.md#workflow-c--recovering-from-modified-files--stale-evidence) and then query again.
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

Removes `hypersabmemory` entries from `.cursor/mcp.json`, `.mcp.json`, `.vscode/mcp.json` (preserving JSONC comments and user-owned MCP servers), deletes `.hypersabmemory/` (historical `1.6.0-preview.1` behavior; in `1.7.0-preview.1+`, `remove` preserves `.hypersabmemory/` unless `--purge-data` is passed), and restores `.git/info/exclude`.
