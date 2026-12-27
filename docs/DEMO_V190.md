# HyperSABMemory v1.9.0 Preview — 90-Second Demo Workflow

Demonstrates local-first task tracking, drift detection, clean release, and fresh-process cross-agent recovery with zero paid services or external APIs.

## Prerequisites

- Node.js `>= 20`
- A local Git repository (with at least one commit)

## Steps

```bash
# 1. Configure MCP + local store (no commits created, auto-checkpoints stay off)
npx -y hypersabmemory@preview setup --mcp-only
npx hypersabmemory doctor

# 2. Check initial recovery state (reports git_only with a task start hint)
npx hypersabmemory recover

# 3. Start a tracked task with source hash pinning
npx hypersabmemory task start "Fix auth timeout" \
  --source src/auth.ts \
  --decision "Cap retries at 3 with exponential backoff" \
  --next "Add timeout regression test" \
  --agent claude-code

# 4. Save an additional searchable decision (CSV --tags or repeatable --tag)
npx hypersabmemory remember "Keep session cookies HttpOnly and SameSite=Lax" \
  -c decision --tags auth,security

# 5. Checkpoint progress & release cleanly for the next agent
npx hypersabmemory task checkpoint \
  --agent claude-code \
  --done "Capped retry loop in src/auth.ts" \
  --source src/auth.ts \
  --check "auth.test.ts: 12/12 pass" \
  --next "Codex: run full suite and review diff"

npx hypersabmemory task release --agent claude-code

# 6. Recover in a fresh terminal / second agent (no chat history required)
npx hypersabmemory recover --agent codex --claim
npx hypersabmemory recover --format handoff --write HANDOFF.md
```

## Expected Highlights

- Step 2 returns `git_only` and points you to `hypersabmemory task start`.
- If `src/auth.ts` changes between steps 3 and 5 without re-pinning, `recover` marks it `[STALE]` and suppresses obsolete `nextAction` advice.
- Step 6 acquires the cleanly released task **without** a false `UNCLEAN EXIT` warning and prints a compact `<= 600`-token handoff brief with zero dangling empty headings.
- Pass `--cwd <other-worktree>` to inspect a sibling checkout without `cd`.
- Run `npx hypersabmemory remove` to uninstall cleanly while preserving `.hypersabmemory/` data.
