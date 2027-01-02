# Developer Preview Guide — HyperSABMemory v1.11.0-preview.1 (8-Minute Walkthrough)

> **Historical Preview Walkthrough (`v1.11.0-preview.1`, published under `--tag preview`):** Retained verbatim as the reproducible 8-minute walkthrough for `hypersabmemory@1.11.0-preview.1`. For current stable usage, see [README.md](../README.md) and [WORKFLOWS.md](WORKFLOWS.md) (`npx hypersabmemory`). For the earlier `v1.9.0` cross-agent task handoff walkthrough, see [DEMO_V190.md](DEMO_V190.md).

This **8-minute reproducible walkthrough** runs locally inside a disposable Git repository with **zero** paid services, API keys, telemetry, or background watchers. It exercises **Retrieval & Storage Efficiency** (`v1.11.0-preview.1`), **Context Inspector** (`v1.10.0-preview.1`), and **Evidence Transparency** (`v1.10.0-preview.2`). Vocabulary expansion remains **disabled by default**.

In PowerShell, replace `export VAR=value` with `$env:VAR='value'` and `cat <<'EOF'` with equivalent Node file writes.

## Minute 1 — Setup & Why an Expected Memory Was Missing

Create a fresh disposable repository, wire MCP (optional for CLI-only checks), save a decision, and inspect why `list` and `idle` can miss a memory that `query` finds:

```bash
mkdir hsm-preview-walkthrough && cd hsm-preview-walkthrough
git init -b main
node -e "const fs=require('node:fs'); fs.writeFileSync('config.json', JSON.stringify({ retryLimit: 3 })); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/order.ts', 'export const retry = true;\n');"
git add config.json src/order.ts
git -c user.name="Tester" -c user.email="tester@example.invalid" commit -m "chore: initial sample"

npx -y hypersabmemory@1.11.0-preview.1 --version
npx -y hypersabmemory@1.11.0-preview.1 setup --mcp-only
npx -y hypersabmemory@1.11.0-preview.1 remember "webhook retry policy" -c decision

# Separated words miss literal substring matching in `list`, but succeed in BM25 `query` and explicit `list --rank`
npx -y hypersabmemory@1.11.0-preview.1 explain list "webhook policy" --json
npx -y hypersabmemory@1.11.0-preview.1 list --query "webhook policy" --rank
npx -y hypersabmemory@1.11.0-preview.1 explain list_ranked "webhook policy" --json
npx -y hypersabmemory@1.11.0-preview.1 explain query "webhook policy" --json

# Single-word idle reads are rejected as too broad
npx -y hypersabmemory@1.11.0-preview.1 explain idle "webhook" --json
```

Expected:
- `explain list "webhook policy"` reports `NO_LEXICAL_MATCH` (literal substring matching only).
- `explain query "webhook policy"` reports `SELECTED` with a `BM25` stage and ranked member.
- `explain idle "webhook"` reports `QUERY_TOO_BROAD` in the `idle` stage.

## Minute 2 — Why One Result Outranked Another

Add a short exact-path record and a wordier higher-raw-score record, then compare their comparator order:

```bash
npx -y hypersabmemory@1.11.0-preview.1 remember "Timeout." -c decision --artifact src/order.ts
npx -y hypersabmemory@1.11.0-preview.1 remember "order order retry retry retry src order ts retry" -c decision
npx -y hypersabmemory@1.11.0-preview.1 explain query "src/order.ts retry" --json
```

Expected:
- In the `BM25` stage, `precedence` reads `exact path > runtime definitions > definitions > adjusted score > stable posting order`.
- Row 1 has `exactPath: true`, `aheadBy: "exact path"`, and a lower `raw` score than Row 2.

## Minute 3 — Detect Changed Source Evidence

Pin a task to `config.json`, verify a fresh assertion, modify the file, and re-inspect:

```bash
export HYPERSABMEMORY_SESSION_ID="preview-walk-s1"
TASK_ID=$(npx -y hypersabmemory@1.11.0-preview.1 task start "Check retry limit" --source config.json --agent tester --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.task.id);")

npx -y hypersabmemory@1.11.0-preview.1 explain task_grounded_query 'What is the value of `retryLimit` in `config.json`?' --task-id "$TASK_ID" --json
node -e "require('node:fs').writeFileSync('config.json', JSON.stringify({ retryLimit: 7 }))"
npx -y hypersabmemory@1.11.0-preview.1 explain task_grounded_query 'What is the value of `retryLimit` in `config.json`?' --task-id "$TASK_ID" --json
```

Expected:
- Before edit: `outcome: "VERIFIED_ASSERTION"` with `task projection` recording the selected `revision`.
- After edit: `outcome: "STALE_EVIDENCE"` — changing the source blocks grounded assertions until reviewed and re-pinned.
- Note: a matching file digest proves byte identity only, never semantic correctness.

## Minute 4 — Inspect Delivered Evidence, Omitted Context & Task-Scope Guard

Record the ID printed by `list`, inspect actual delivery on `full` and `handoff`, and verify task selectors are rejected on workspace-wide reads:

```bash
MEM_ID=$(npx -y hypersabmemory@1.11.0-preview.1 list --query "webhook retry policy" | node -e "const m=require('fs').readFileSync(0,'utf8').match(/mem_[A-Za-z0-9_]+/); console.log(m?m[0]:'');")

npx -y hypersabmemory@1.11.0-preview.1 explain full --expected "$MEM_ID" --json
npx -y hypersabmemory@1.11.0-preview.1 explain handoff --expected "$MEM_ID" --json
npx -y hypersabmemory@1.11.0-preview.1 explain handoff --task-id "$TASK_ID" --json
```

Expected:
- `explain full`: `delivered.provenance: "complete_facts_only"`, `delivered.target: "DELIVERED"`, and `header` stage shows `budget: 1500`, `original`, `used`, `droppedRead`, `clippedMemory`, and `omittedStructure`.
- `explain handoff`: `sections` stage reports section budgets under the `600`-token ceiling and any `TOKEN_BUDGET` warning if protected content was excluded.
- `explain handoff --task-id "$TASK_ID"`: exits `1` with `outcome: "INVALID_REQUEST"` and `reason: "TASK_SCOPE_UNSUPPORTED"` (handoff is workspace-wide and never silently ignores a task ID).

## Minute 5 — Dashboard Context Inspector & Opt-In MCP

Launch the standalone local dashboard (no watcher or auto-commits):

```bash
npx -y hypersabmemory@1.11.0-preview.1 dashboard
```

Open `http://127.0.0.1:4321`, select **Diagnostics → Context inspector**, choose `full` (optional Expected ID = `$MEM_ID`), and click **Inspect**. Confirm:
- Chronological stage list (`facts`, `full`, `header`) and expandable **Output membership** JSON.
- Opaque numeric member IDs only (no raw secrets, prompts, or workspace paths).
- Switching to `handoff` with a non-empty **Task ID** shows the task-scope error inline.
- **Opt-in MCP:** default `full` (18 tools) and `relay` (4 tools) omit diagnostics; set `HYPERSABMEMORY_INSPECT=1` on a full-profile MCP server and restart to enable `hypersabmemory_inspect`.

Stop the dashboard with Ctrl+C and clean up if desired:

```bash
npx -y hypersabmemory@1.11.0-preview.1 remove
```

(`remove` removes managed integrations while preserving `.hypersabmemory/` unless `--purge-data` is passed.)

## Minute 6 — Selective Code + Policy Pinning & Evidence Transparency (`v1.10.0-preview.2`)

Pin both an implementation file and a policy document to a decision, modify only the policy document, and confirm the dashboard and handoff report byte drift honestly without claiming semantic validity:

```bash
mkdir -p docs src
node -e "const fs=require('node:fs'); fs.writeFileSync('src/batch.ts', 'export const batchSize = 4;\n'); fs.writeFileSync('docs/batch-policy.md', 'Limit each batch to four units.\n');"
npx -y hypersabmemory@1.11.0-preview.1 remember "Limit each batch to four units" -c decision --artifact src/batch.ts --artifact docs/batch-policy.md --pin-evidence
node -e "require('node:fs').writeFileSync('docs/batch-policy.md', 'Limit each batch to eight units.\n');"
```

1. Open **Memories → Memory history** in `hypersabmemory dashboard` and expand the decision: `src/batch.ts` shows **Current**, `docs/batch-policy.md` shows **Modified**, and **Decision applicability** reads `Requires review because supporting evidence changed.`
2. Run `npx -y hypersabmemory@1.11.0-preview.1 handoff` (or `task show <id>`): `VERIFIED` decision lines explicitly state `decision unassessed`, `DRIFTED` lines name the reason (`changed`/`missing`/`unavailable`/`conflict`), and `## Active tasks (task-scoped)` is kept separate from `## Top active facts (workspace memory, unverified)`.
3. After reviewing, replace the outdated memory with `supersede` (`--pin-evidence`) and confirm `memory-history --json` retains the original superseded record and hashes.

See the complete 8-step walkthrough in [WORKFLOWS.md](WORKFLOWS.md).

### If the experimental store reports a permission error

Existing FTS5 reads and health checks skip schema initialization and journal-mode changes. SQLite can still create or access WAL and SHM sidecars. If permissions block access, stop all clients, preserve the database and sidecars together, and have the owner check the directory, `memories.db`, `memories.db-wal` and `memories.db-shm`. Never delete sidecars to force recovery. Resume only after checking the stored facts with `doctor` and `list`. Do not change permissions on a real workspace to exercise this guide.

## Minutes 7–8 — Archival & Experimental SQLite FTS5 Migration (`v1.11.0-preview.1`)

Test reversible archival and the opt-in SQLite FTS5 backend with safe round-trip back to default JSON:

```bash
# Reversible archival (zero automatic expiry or deletion)
npx -y hypersabmemory@1.11.0-preview.1 archive "$MEM_ID" --reason "preview walkthrough"
npx -y hypersabmemory@1.11.0-preview.1 archive-list
npx -y hypersabmemory@1.11.0-preview.1 unarchive "$MEM_ID"
npx -y hypersabmemory@1.11.0-preview.1 supersession-candidates --json

# Inspect and migrate to opt-in SQLite FTS5 (keep JSON as default unless opting in)
npx -y hypersabmemory@1.11.0-preview.1 storage status --json
npx -y hypersabmemory@1.11.0-preview.1 storage migrate --to-fts5 --dry-run --json
npx -y hypersabmemory@1.11.0-preview.1 storage migrate --to-fts5 --json

export HYPERSABMEMORY_STORAGE=fts5
npx -y hypersabmemory@1.11.0-preview.1 doctor
npx -y hypersabmemory@1.11.0-preview.1 list --query "webhook policy" --rank
npx -y hypersabmemory@1.11.0-preview.1 explain list_ranked "webhook policy" --json

# Revert safely back to default JSON (writes verified .pre-json.bak backup)
npx -y hypersabmemory@1.11.0-preview.1 storage migrate --to-json --json
unset HYPERSABMEMORY_STORAGE
npx -y hypersabmemory@1.11.0-preview.1 storage status --json
```

Expected:
- `archive` hides `$MEM_ID` from active `list`/`query` while `archive-list` retains it; `unarchive` restores it cleanly.
- `storage migrate --to-fts5 --dry-run` reports exact counts without creating `memories.db`.
- After `--to-fts5`, running without `HYPERSABMEMORY_STORAGE=fts5` fails closed (`STORAGE_BACKEND_STALE` / mismatch) rather than reading obsolete JSON; running with `HYPERSABMEMORY_STORAGE=fts5` passes `doctor` and reports `"backend":"fts5"` in `explain list_ranked`.
- After `--to-json`, `storage status --json` reports `activeBackend: "json"` and `authorityState: "json_authoritative"` with all active and archived records preserved.
- Note: Do not run `<= 1.10.0` against an FTS5-owned workspace. On Windows, close any open dashboard/MCP process before `--to-json` or re-run `--to-json` to clear `cleanup_pending`.

## Feedback Questionnaire

If you try this preview, please report observations using [.github/ISSUE_TEMPLATE/preview_feedback.md](../.github/ISSUE_TEMPLATE/preview_feedback.md) (never paste secrets or private paths):

1. Could you tell why an expected memory was missing (e.g., `list` substring vs `query` BM25 vs `idle` breadth)?
2. Did the `BM25` comparator table and `aheadBy` make it clear why one result outranked another even with a lower raw score?
3. Was the distinction between historical reference state, `STALE_EVIDENCE`, and current verified assertions clear?
4. Could you confirm whether a specific memory actually reached the rendered `full` header or `handoff` output (vs being clipped or omitted)?
5. Did any stage, reason code, or error (`TASK_SCOPE_UNSUPPORTED`, `NO_LEXICAL_MATCH`, `TOKEN_BUDGET`) feel confusing or incomplete?
6. Did running `explain` or the Dashboard inspector change your normal workflow friction positively or negatively?
