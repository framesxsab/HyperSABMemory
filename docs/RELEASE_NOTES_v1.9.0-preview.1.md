# HyperSABMemory v1.9.0-preview.1 Release Notes

> **Opt-in Developer Preview (`--tag preview`)** — Install with `npx -y hypersabmemory@1.9.0-preview.1` (do **not** use `latest` for preview builds). Core memory, task tracking, and recovery workflows run completely offline and locally with zero paid services.

## What's New

### 1. One-Command Cross-Agent Recovery (`hypersabmemory recover`)
- Auto-selects the sole active task without requiring a task ID (and lists candidates safely with exit code `2` when multiple tasks are active).
- Supports `--agent <id> --claim`, `--cwd <path>`, `--json`, `--format text|handoff|markdown|json`, `--write <path>` (refuses overwrite without `--force`), `--budget <tokens>`, and `--explain`.
- Clearly distinguishes **`empty`** (no commits/dirty files), **`git_only`** (Git state present, no task/snapshot yet), **`task_only`**, **`partial`**, and **`complete`** — never fabricating missing objectives or next actions.
- Accurately distinguishes a cleanly acquired **`recover --claim` active lease** (`active lease — not yet released` / `ACTIVE LEASE`) from a **genuine prior unclean exit** (`*_after_unclean`, expired leases, unreleased `task_start`/`task_checkpoint` sessions, or watcher crashes).

### 2. Task-Scoped, Secret-Redacted Session Recovery (`schemaVersion: 2`)
- Incrementally persists bounded relative file paths, redacted task metadata, and lifecycle outcomes in `.hypersabmemory/session_recovery.json`, strictly segregated under `tasks[taskId]` and `unscoped`.
- Uses `git status --porcelain -z -uno` and `ls-files -z` without `.trim()`, preserving exact filenames (including leading characters, spaces, and renames).
- Applies `projectTask()` supersession filtering and SHA-256 drift suppression across both authoritative ledger fields and snapshots; backs up corrupt snapshots to `.corrupt.bak`.
- Redacts API keys, tokens, JWTs, passwords, private keys, and credential URLs across CLI, Markdown, JSON, and dashboard APIs; excludes `.env`/`.pem`/`.key` paths.

### 3. Intelligent Context Compression & Faster Hybrid Search
- Fixes `TokenCompressor.compressText()` token overflows at tiny budgets (`0–24`), adds surrogate-pair-safe `sliceUtf16Safe()`, and drops empty headings in `compressStructuredSections()`.
- `recover` prioritizes non-seeded `[decision]`/`[architecture]`/`[bug]` memories over `[seeded]` layout boilerplate.
- `HybridSearchEngine` caches an inverted posting index keyed by `ActiveMemorySnapshotToken` (invalidated on writes, forgets, supersedes, and external rewrites), eliminating double tokenization in fused `search()`.

### 4. Onboarding, Packaging & Documentation Alignment
- Adds `task start` guidance hints on `empty`/`git_only` states in both `recover` and `status`, `--tags <csv>` alias on `remember`, and explicit `${estimatedTokens}/${MAX_CAPSULE_TOKENS}` counts in `CAPSULE_BUDGET_EXCEEDED`.
- Clarifies `setup --mcp-only` single-host default (`Claude Code (.mcp.json)`) and 17 interactive / 18 total `full`-profile MCP tools (`hypersabmemory_lifecycle_event` opt-in).
- Excludes `!dist/eval/relayProof.*` (zero runtime importers) from the published tarball while retaining it locally for tests.
- Reconciles `Rules.md` `R-2` and `watch` help text: periodic auto-checkpoints are **off by default** until `hypersabmemory watch` is started.

## Getting Started & Feedback

- **90-second demo**: [docs/DEMO_V190.md](DEMO_V190.md)
- **5-minute external tester guide**: [docs/PREVIEW_TESTER_GUIDE.md](PREVIEW_TESTER_GUIDE.md)
- **Feedback template**: [.github/ISSUE_TEMPLATE/preview_feedback.md](../.github/ISSUE_TEMPLATE/preview_feedback.md)
- **Known limitations**: [docs/KNOWN_LIMITATIONS.md](KNOWN_LIMITATIONS.md)

## Scope & Known Limitations

- Node.js `>= 20` is required; Python 3 is optional (only for isolated stdlib `ast` parsing inside `--surgical` slices).
- Only Codex warm `mcp_tool` lifecycle hooks (`--native-hooks`) are wired end-to-end; Claude Code and Gemini CLI remain advisory-only and use MCP tools or portable `recover --format handoff`.
- Offline continuity benchmarks compare against actual `5c6ff2d` and manual `HANDOFF.md` on synthetic fixtures (not live multi-model trials).
- `better-sqlite3@12.9.0` emits an upstream `prebuild-install@7.1.3` deprecation warning during npm install; `npm audit --audit-level=moderate` reports `0` vulnerabilities.
- Pre-push local qualification only: hosted CI matrix and OIDC preview publication run only after owner-authorized push/tag.
