# External Tester Guide — HyperSABMemory v1.9.0-preview.3 (5-Minute Workflow)

> **Historical preview guide**: `v1.9.0-preview.3` has been promoted to the stable `v1.9.0` qualification candidate. For stable `v1.9.0` walkthroughs, see [DEMO_V190.md](DEMO_V190.md) and [README.md](../README.md).

Thanks for testing **HyperSABMemory v1.9.0-preview.3**! This **5-minute walkthrough** runs locally in any Git repo with **zero** paid services, API keys, or background watchers.

> Use the exact preview spec `hypersabmemory@1.9.0-preview.3`. Periodic auto-checkpoints remain **off by default**.

## Minute 1 — Setup, Sample File, Health Check & Memory

```bash
# Optional: create a fresh disposable repository
mkdir hypersabmemory-test && cd hypersabmemory-test
git init -b main

# Create a minimal sample source file only if it does not already exist (never overwrites)
node -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); try{fs.writeFileSync('src/client.ts','export async function requestWithRetry(url) { return fetch(url); }\n',{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}"
git add src/client.ts
git -c user.name="Tester" -c user.email="tester@example.invalid" commit -m "chore: initial sample"

npx -y hypersabmemory@1.9.0-preview.3 setup --mcp-only
npx -y hypersabmemory@1.9.0-preview.3 doctor

# Save and recall a durable project decision
npx -y hypersabmemory@1.9.0-preview.3 remember "Never retry HTTP 400 validation errors" \
  -c decision --tags http,retries --artifact src/client.ts
npx -y hypersabmemory@1.9.0-preview.3 list -q "HTTP 400"
```

- `doctor` verifies Git worktree containment, `.hypersabmemory/` exclusion via `.git/info/exclude`, `.mcp.json` wiring, and a live stdio MCP handshake.
- Optional: wire Cursor and VS Code too with `npx -y hypersabmemory@1.9.0-preview.3 setup --all`.

## Minute 2 — Task Continuation & Session Fencing

```bash
export HYPERSABMEMORY_SESSION_ID="tester-claude-s1"      # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='tester-claude-s1'

npx -y hypersabmemory@1.9.0-preview.3 task start "Fix API retry timeout" \
  --source src/client.ts \
  --decision "Cap retries at 3 with jitter" \
  --next "Add timeout unit test" \
  --agent claude-code

npx -y hypersabmemory@1.9.0-preview.3 task checkpoint \
  --agent claude-code \
  --done "Added maxRetries=3 guard in src/client.ts" \
  --source src/client.ts \
  --check "client.test.ts: pass" \
  --next "Codex: review diff and run full suite"
```

- Optional fencing check: run `task checkpoint --agent claude-code --session wrong-session --summary "blocked"` — it must fail closed (`SESSION_OWNERSHIP_REQUIRED` / `SESSION_OWNERSHIP_CONFLICT`).

## Minute 3 — Agent Handoff (Fresh Terminal)

Release cleanly in Session 1:

```bash
npx -y hypersabmemory@1.9.0-preview.3 task release --agent claude-code
```

Open a **new terminal** with a new session ID and recover without chat history:

```bash
export HYPERSABMEMORY_SESSION_ID="tester-codex-s2"       # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='tester-codex-s2'

npx -y hypersabmemory@1.9.0-preview.3 recover --agent codex --claim
npx -y hypersabmemory@1.9.0-preview.3 recover --format handoff --write HANDOFF.md
```

Expected:
- `recover --claim` acquires the lease **without** a false `UNCLEAN EXIT` warning.
- `recover --format handoff` labels the active lease `(active lease — not yet released)`.
- `HANDOFF.md` stays within `<= 600` estimated tokens with zero plaintext lease tokens.

## Minute 4 — Source Drift Detection

Edit `src/client.ts` (for example append a comment) without re-pinning, then re-run:

```bash
npx -y hypersabmemory@1.9.0-preview.3 recover
```

Expected:
- `src/client.ts` is flagged **`[STALE]`**.
- The obsolete `nextAction` is suppressed and replaced with a re-read warning until you re-read and checkpoint the updated file.

## Minute 5 — Redesigned 7-View Local Dashboard

Launch the standalone dashboard (does **not** activate watchers or auto-commits):

```bash
npx -y hypersabmemory@1.9.0-preview.3 dashboard
```

Open `http://127.0.0.1:4321` and verify:
1. **Overview**: Shows the active objective, context budget meter (`1,500`-token ceiling), changed-source alert in **Needs attention**, recent memories, and task activity.
2. **Memories**: Search `"HTTP 400"` and filter by category or state (`active` / `superseded`).
3. **Tasks**: Verify ownership, revision, lease state, and changed-source counts; click **`Handoff →`** on the task.
4. **Continuity**: Confirm `[stale]` source warning appears and **all three copyable commands** carry the selected `--task <id>`:
   - `hypersabmemory recover --format handoff --write HANDOFF.md --task <shortId>`
   - `hypersabmemory recover --task <shortId>`
   - `hypersabmemory handoff --surgical --task <fullId>`
5. **History**: Preview diffs with `Compare with HEAD`. **Caution:** `Roll back…` is a **destructive operation** (`POST /api/rollback`, confirmation dialog required) that resets Git to the chosen commit, discards uncommitted tracked changes, and drops later commits from the current branch.
6. **Diagnostics / Settings**: Check traces, graph summary, swarm state, theme switch, and opt-in `Auto · 10s` refresh.

## Optional Cleanup

```bash
npx -y hypersabmemory@1.9.0-preview.3 task release --agent codex
npx -y hypersabmemory@1.9.0-preview.3 remove
```

`remove` strips HyperSABMemory config entries while preserving `.hypersabmemory/` data (add `--purge-data` only if you want local memory deleted).

## Feedback Questions

Please file feedback with [.github/ISSUE_TEMPLATE/preview_feedback.md](../.github/ISSUE_TEMPLATE/preview_feedback.md):
1. Were `Overview`, `Tasks`, and `Continuity` immediately clear without reading docs?
2. Did all copyable recovery/handoff commands preserve your selected task ID?
3. Did `active lease`, `unclean exit`, `lease expired`, and `[stale]` match what happened?
4. Was the destructive `Roll back…` warning in **History** clear and unmistakable?
5. Could a second agent resume cleanly from `HANDOFF.md` / `recover` without chat history?

## Safety Note

Never paste secrets or credentials into issue reports. Private lease tokens stay outside the repository under your OS user-private directory.
