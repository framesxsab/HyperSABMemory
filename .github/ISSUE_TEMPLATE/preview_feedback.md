---
name: v1.9.0 Preview Feedback
about: Share dogfooding results, friction, or recovery issues from v1.9.0 developer preview
title: '[v1.9.0-preview] '
labels: feedback, preview
assignees: ''
---

**What workflow did you test?**

- [ ] First-time onboarding (`setup --mcp-only` -> `doctor` -> `task start`)
- [ ] Cross-agent recovery (`task release` -> `recover --claim` / `--format handoff`)
- [ ] Drift detection (editing pinned files between sessions)
- [ ] Dashboard Session Continuity card (`/api/recovery`)
- [ ] MCP tools inside IDE (Cursor / Claude Code / VS Code / Antigravity)

**What worked well?**

Brief notes on commands or handoffs that saved time.

**What felt confusing or broke?**

Exact command, expected result, and actual output (redact any secrets).

**Measured recovery metrics (optional)**

- Manual commands needed for a full handoff:
- Approximate handoff token size (`recover --format handoff`):
- Was `UNCLEAN EXIT` accurate or misleading?

**Environment**

- OS:
- Node version (`node --version`):
- Git version (`git --version`):
- Package version / commit:
- Output of `hypersabmemory doctor`:

```
(paste doctor output here)
```
