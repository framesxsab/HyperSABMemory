# HyperSABMemory v1.9.0-preview.3 — 90-Second Demo Workflow

Demonstrates local-first memory, session-bound task tracking, drift detection, clean cross-agent handoff, and the redesigned **7-view local dashboard** with zero paid services or external APIs.

## Prerequisites

- Node.js `>= 20`
- A local directory (Git repo with a commit recommended; also works in an empty directory)

## Steps

All commands below use the preview package version `hypersabmemory@1.9.0-preview.3`:

```bash
# 0. Optional: start in a fresh disposable repository (creates src/auth.ts only if missing)
mkdir hypersabmemory-demo && cd hypersabmemory-demo
git init -b main
node -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); try{fs.writeFileSync('src/auth.ts','export async function fetchWithRetry(url) { return fetch(url); }\n',{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}"
git add src/auth.ts
git -c user.name="Demo" -c user.email="demo@example.invalid" commit -m "chore: initial sample"

# 1. Configure MCP + local store (no commits created, auto-checkpoints stay off)
npx -y hypersabmemory@1.9.0-preview.3 setup --mcp-only
npx -y hypersabmemory@1.9.0-preview.3 doctor

# 2. Check initial recovery state
npx -y hypersabmemory@1.9.0-preview.3 recover

# 3. Set a session identity once for Session 1 (private lease token stays outside the repo)
export HYPERSABMEMORY_SESSION_ID="demo-claude-s1"        # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='demo-claude-s1'

# Ensure src/auth.ts exists if running inside an existing repo (never overwrites existing files)
node -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); try{fs.writeFileSync('src/auth.ts','export async function fetchWithRetry(url) { return fetch(url); }\n',{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;}"

npx -y hypersabmemory@1.9.0-preview.3 task start "Fix auth timeout" \
  --source src/auth.ts \
  --decision "Cap retries at 3 with exponential backoff" \
  --next "Add timeout regression test" \
  --agent claude-code

# 4. Save an additional searchable decision
npx -y hypersabmemory@1.9.0-preview.3 remember "Keep session cookies HttpOnly and SameSite=Lax" \
  -c decision --tags auth,security

# 5. Checkpoint & release cleanly for the next agent
npx -y hypersabmemory@1.9.0-preview.3 task checkpoint \
  --agent claude-code \
  --done "Capped retry loop in src/auth.ts" \
  --source src/auth.ts \
  --check "auth.test.ts: 12/12 pass" \
  --next "Codex: run full suite and review diff"

npx -y hypersabmemory@1.9.0-preview.3 task release --agent claude-code

# 6. Recover in a fresh terminal / second agent
export HYPERSABMEMORY_SESSION_ID="demo-codex-s2"         # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='demo-codex-s2'

npx -y hypersabmemory@1.9.0-preview.3 recover --agent codex --claim
npx -y hypersabmemory@1.9.0-preview.3 recover --format handoff --write HANDOFF.md

# 7. Launch the redesigned 7-view local dashboard (standalone — no watcher started)
npx -y hypersabmemory@1.9.0-preview.3 dashboard
```

Open `http://127.0.0.1:4321` to inspect:
- **Overview**: `Active lease held — not yet released.` (no false `unclean exit` alarm after a clean release + `recover --claim`), current objective, context budget meter, recent memories, and task activity.
- **Tasks**: Click `Handoff →` on any task to open **Continuity** scoped to that exact task ID.
- **Continuity**: Copy task-scoped `recover`, `recover --format handoff --write HANDOFF.md`, and `handoff --surgical` commands and review `[stale]` file warnings.
- **History**: Compare checkpoints against `HEAD`. **Warning:** the `Roll back…` button performs a destructive Git reset (`POST /api/rollback`) that discards uncommitted tracked changes and removes later commits from the current branch.

## Expected Initial States & Highlights

- **Step 2 initial states**: `empty` in a brand-new directory without commits/dirty files, or `git_only` inside a Git repository. Both keep `objective` and `next_action` honestly `unknown`.
- **Session-bound ownership**: Each claimed lease binds `agentId` + `sessionId` + a private 256-bit `leaseToken` stored outside the repository (`0o700`/`0o600`). Only its SHA-256 hash is stored in `tasks-coordinator.sqlite`.
- **Source drift**: Editing `src/auth.ts` without re-pinning marks it `[STALE]` in `recover`, **Tasks**, and **Continuity** and suppresses obsolete `nextAction` advice.
- **Clean uninstall**: Run `npx -y hypersabmemory@1.9.0-preview.3 remove` to remove generated config entries while preserving `.hypersabmemory/` data.
