# External Tester Guide — HyperSABMemory v1.9.0-preview.2

Thanks for testing the **v1.9.0 developer preview**! This guide takes **~5 minutes** in any local Git repo and requires **zero** paid services or API keys.

> Always use the exact preview spec `hypersabmemory@1.9.0-preview.2` during preview testing. Your existing files and Git history stay safe — periodic auto-checkpoints are **off by default**.

## 5-Minute Walkthrough (Session-Bound Bugfix Handoff)

Suppose you start fixing a timeout bug in **Session 1 (Claude Code)** and hand it off cleanly to **Session 2 (Codex / fresh terminal)**:

### Minute 1 — Setup & Health Check
```bash
cd path/to/your-repo
npx -y hypersabmemory@1.9.0-preview.2 setup --mcp-only
npx -y hypersabmemory@1.9.0-preview.2 doctor
```
- Confirms Git worktree, `.hypersabmemory/` containment (excluded via `.git/info/exclude`), `.mcp.json` wiring, and a live 18-tool MCP handshake.
- Want Cursor and VS Code wired too? Run `npx -y hypersabmemory@1.9.0-preview.2 setup --all` (or `--targets cursor,vscode,claude`).

### Minute 2 — Check Initial State & Start a Session-Bound Task
```bash
npx -y hypersabmemory@1.9.0-preview.2 recover
```
- Expected: `empty` (no commits/dirty files yet) or `git_only` (commits/dirty files exist), with a `Tip:` pointing to `task start`.
- Set your Session 1 identity once (your private lease credential is stored outside the repo under your OS user-private directory — never printed or committed):
```bash
export HYPERSABMEMORY_SESSION_ID="tester-claude-s1"      # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='tester-claude-s1'

npx -y hypersabmemory@1.9.0-preview.2 task start "Fix API retry timeout" \
  --source src/client.ts \
  --decision "Cap retries at 3 with jitter" \
  --next "Add timeout unit test" \
  --agent claude-code
```

### Minute 3 — Record a Decision, Verify Session Fencing & Release
```bash
npx -y hypersabmemory@1.9.0-preview.2 remember "Never retry HTTP 400 validation errors" \
  -c decision --tags http,retries

npx -y hypersabmemory@1.9.0-preview.2 task checkpoint \
  --agent claude-code \
  --done "Added maxRetries=3 guard in src/client.ts" \
  --source src/client.ts \
  --check "client.test.ts: pass" \
  --next "Codex: review diff and run full suite"

npx -y hypersabmemory@1.9.0-preview.2 task release --agent claude-code
```
- Optional safety check before `release`: try running `task checkpoint --agent claude-code --session other-session --summary "nope"`. It must fail closed with `SESSION_OWNERSHIP_REQUIRED` / `SESSION_OWNERSHIP_CONFLICT` without modifying the task!

### Minute 4 — Recover in a Fresh Terminal (No Chat History)
Open a **brand-new terminal** (with a new session ID) and run:
```bash
export HYPERSABMEMORY_SESSION_ID="tester-codex-s2"       # bash/zsh
# PowerShell: $env:HYPERSABMEMORY_SESSION_ID='tester-codex-s2'

npx -y hypersabmemory@1.9.0-preview.2 recover --agent codex --claim
npx -y hypersabmemory@1.9.0-preview.2 recover --format handoff --write HANDOFF.md
```
Check what you see:
- `recover --claim` acquires the task under `tester-codex-s2` **without** a false `UNCLEAN EXIT` warning.
- `recover --format handoff` labels your active lease `(active lease — not yet released)` — not a crash!
- `HANDOFF.md` is compact (`<= 600` est. tokens), lists your decision ahead of seeded boilerplate, never leaks any plaintext lease token, and has zero empty trailing headings.
- Optional: edit `src/client.ts` and re-run `recover` to see `[STALE]` drift detection in action.
- Clean up Session 2 when done: `npx -y hypersabmemory@1.9.0-preview.2 task release --agent codex`.

### Minute 5 — Optional Uninstall (Safe)
```bash
npx -y hypersabmemory@1.9.0-preview.2 remove
```
Strips HyperSABMemory config entries while **preserving** `.hypersabmemory/` data (pass `--purge-data` only if you want local memory deleted).

## Feedback Questions

Please open an issue using [.github/ISSUE_TEMPLATE/preview_feedback.md](../.github/ISSUE_TEMPLATE/preview_feedback.md) and answer whichever apply:

1. **First-time clarity**: Was it immediately obvious why `recover` showed `empty` or `git_only` and what to run next?
2. **Session ergonomics**: Did `HYPERSABMEMORY_SESSION_ID` (or `--session <id>`) feel natural without copy-pasting tokens?
3. **Trust in warnings**: Did `UNCLEAN EXIT`, `ACTIVE LEASE`, `SESSION_OWNERSHIP_*`, and `[STALE]` match what actually happened?
4. **Handoff usefulness**: Could a second agent or teammate resume from `HANDOFF.md` / `recover` without reading your chat history?
5. **Missing vs noise**: Was anything important dropped or any noisy line included inside the 600-token budget?

## Safety Note

Do not paste secrets or credentials into issue reports. HyperSABMemory keeps private lease tokens outside the repository, scrubs common key/token patterns locally, and you should still double-check shared outputs.
