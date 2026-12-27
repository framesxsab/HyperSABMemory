# HyperSABMemory v1.9.0-preview.1 — 90-Second Demo Workflow

Demonstrates local-first task tracking, drift detection, clean release, and fresh-process cross-agent recovery with zero paid services or external APIs.

## Prerequisites

- Node.js `>= 20`
- A local directory (Git repo with a commit recommended; also works in a brand-new empty directory)

## Steps

All commands below use the exact preview package version `hypersabmemory@1.9.0-preview.1`:

```bash
# 1. Configure MCP + local store (no commits created, auto-checkpoints stay off)
npx -y hypersabmemory@1.9.0-preview.1 setup --mcp-only
npx -y hypersabmemory@1.9.0-preview.1 doctor

# 2. Check initial recovery state
npx -y hypersabmemory@1.9.0-preview.1 recover

# 3. Start a tracked task with source hash pinning
npx -y hypersabmemory@1.9.0-preview.1 task start "Fix auth timeout" \
  --source src/auth.ts \
  --decision "Cap retries at 3 with exponential backoff" \
  --next "Add timeout regression test" \
  --agent claude-code

# 4. Save an additional searchable decision (CSV --tags or repeatable --tag)
npx -y hypersabmemory@1.9.0-preview.1 remember "Keep session cookies HttpOnly and SameSite=Lax" \
  -c decision --tags auth,security

# 5. Checkpoint progress & release cleanly for the next agent
npx -y hypersabmemory@1.9.0-preview.1 task checkpoint \
  --agent claude-code \
  --done "Capped retry loop in src/auth.ts" \
  --source src/auth.ts \
  --check "auth.test.ts: 12/12 pass" \
  --next "Codex: run full suite and review diff"

npx -y hypersabmemory@1.9.0-preview.1 task release --agent claude-code

# 6. Recover in a fresh terminal / second agent (no chat history required)
npx -y hypersabmemory@1.9.0-preview.1 recover --agent codex --claim
npx -y hypersabmemory@1.9.0-preview.1 recover --format handoff --write HANDOFF.md
```

## Expected Initial States & Highlights

- **Step 2 initial states**:
  - In a **brand-new directory without Git commits or dirty files**, `recover` reports **`empty`**.
  - In a **Git repository with commits or dirty files** (for example right after `setup` writes `.mcp.json`), `recover` reports **`git_only`**.
  - In **both** states, `objective` and `next_action` stay honestly `unknown`, and `recover` prints a `Tip:` pointing to `task start`.
- If `src/auth.ts` changes between steps 3 and 5 without re-pinning, `recover` marks it `[STALE]` and suppresses obsolete `nextAction` advice.
- Step 6 acquires the cleanly released task **without** a false `UNCLEAN EXIT` warning. Subsequent `recover --format handoff` calls while that lease remains active label it `(active lease — not yet released)` rather than claiming the previous session crashed; if the prior session genuinely ended uncleanly (or the lease expires), `UNCLEAN EXIT` is still reported.
- Pass `--cwd <other-worktree>` to inspect a sibling checkout without `cd`.
- Run `npx -y hypersabmemory@1.9.0-preview.1 remove` to uninstall cleanly while preserving `.hypersabmemory/` data.
