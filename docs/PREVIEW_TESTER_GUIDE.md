# External Tester Guide — HyperSABMemory v1.9.0-preview.1

Thanks for testing the **v1.9.0 developer preview**! This guide takes **~5 minutes** in any local Git repo and requires **zero** paid services or API keys.

> Always use the exact preview spec `hypersabmemory@1.9.0-preview.1` during preview testing. Your existing files and Git history stay safe — periodic auto-checkpoints are **off by default**.

## 5-Minute Walkthrough (Realistic Bugfix Handoff)

Suppose you start fixing a timeout bug in **Session 1 (Claude Code)** and hand it off cleanly to **Session 2 (Codex / fresh terminal)**:

### Minute 1 — Setup & Health Check
```bash
cd path/to/your-repo
npx -y hypersabmemory@1.9.0-preview.1 setup --mcp-only
npx -y hypersabmemory@1.9.0-preview.1 doctor
```
- Confirms Git worktree, `.hypersabmemory/` containment (excluded via `.git/info/exclude`), `.mcp.json` wiring, and a live 18-tool MCP handshake.
- Want Cursor and VS Code wired too? Run `npx -y hypersabmemory@1.9.0-preview.1 setup --all` (or `--targets cursor,vscode,claude`).

### Minute 2 — Check Initial State & Start a Task
```bash
npx -y hypersabmemory@1.9.0-preview.1 recover
```
- Expected: `empty` (no commits/dirty files yet) or `git_only` (commits/dirty files exist), with a `Tip:` pointing to `task start`.
- Start tracking your bugfix:
```bash
npx -y hypersabmemory@1.9.0-preview.1 task start "Fix API retry timeout" \
  --source src/client.ts \
  --decision "Cap retries at 3 with jitter" \
  --next "Add timeout unit test" \
  --agent claude-code
```

### Minute 3 — Record a Decision & Checkpoint Progress
```bash
npx -y hypersabmemory@1.9.0-preview.1 remember "Never retry HTTP 400 validation errors" \
  -c decision --tags http,retries

npx -y hypersabmemory@1.9.0-preview.1 task checkpoint \
  --agent claude-code \
  --done "Added maxRetries=3 guard in src/client.ts" \
  --source src/client.ts \
  --check "client.test.ts: pass" \
  --next "Codex: review diff and run full suite"

npx -y hypersabmemory@1.9.0-preview.1 task release --agent claude-code
```

### Minute 4 — Recover in a Fresh Terminal (No Chat History)
Open a **brand-new terminal** and run:
```bash
npx -y hypersabmemory@1.9.0-preview.1 recover --agent codex --claim
npx -y hypersabmemory@1.9.0-preview.1 recover --format handoff --write HANDOFF.md
```
Check what you see:
- `recover --claim` acquires the task **without** a false `UNCLEAN EXIT` warning.
- `recover --format handoff` labels your active lease `(active lease — not yet released)` — not a crash!
- `HANDOFF.md` is compact (`<= 600` est. tokens), lists your decision ahead of seeded boilerplate, and has zero empty trailing headings.
- Optional: edit `src/client.ts` and re-run `recover` to see `[STALE]` drift detection in action.

### Minute 5 — Optional Uninstall (Safe)
```bash
npx -y hypersabmemory@1.9.0-preview.1 remove
```
Strips HyperSABMemory config entries while **preserving** `.hypersabmemory/` data (pass `--purge-data` only if you want local memory deleted).

## Feedback Questions

Please open an issue using [.github/ISSUE_TEMPLATE/preview_feedback.md](../.github/ISSUE_TEMPLATE/preview_feedback.md) and answer whichever apply:

1. **First-time clarity**: Was it immediately obvious why `recover` showed `empty` or `git_only` and what to run next?
2. **Trust in warnings**: Did `UNCLEAN EXIT`, `ACTIVE LEASE`, and `[STALE]` match what actually happened?
3. **Handoff usefulness**: Could a second agent or teammate resume from `HANDOFF.md` / `recover` without reading your chat history?
4. **Command friction**: Which command, flag, or error message slowed you down or surprised you?
5. **Missing vs noise**: Was anything important dropped or any noisy line included inside the 600-token budget?

## Safety Note

Do not paste secrets into issue reports. HyperSABMemory scrubs common key/token patterns locally, and you should still double-check shared outputs.
