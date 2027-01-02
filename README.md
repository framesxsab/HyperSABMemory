# HyperSABMemory

**Local-first, source-verifiable MCP context harness and task-continuation ledger for AI coding agents.**

Coding agents lose context when you switch editors, restart a session, or hand work from one agent to another. Worse, plain markdown notes and generic memory dumps silently go stale: an agent trusts an outdated decision, overwrites another session's work, or guesses from missing evidence.

HyperSABMemory keeps durable decisions, active task ownership, and pinned `SHA-256` source references inside `.hypersabmemory/` in your Git workspace. It packs context within strict token ceilings (`<= 1,500`-token header, `<= 600`-token handoff capsule), **blocks assertions when sources drift**, **fences concurrent agent leases**, and **abstains instead of hallucinating**. Everything runs locally with zero telemetry, no cloud service, and no paid inference APIs.

[Stable series 1.11.x](https://www.npmjs.com/package/hypersabmemory) · [Latest stable (`1.11.0`)](https://github.com/framesxsab/HyperSABMemory/releases/latest) · [Release notes (`v1.11.0`)](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.11.0.md) · [Preview history (`v1.11.0-preview.1`)](https://github.com/framesxsab/HyperSABMemory/blob/v1.11.0-preview.1/docs/RELEASE_NOTES_v1.11.0-preview.1.md) · [Changelog](https://github.com/framesxsab/HyperSABMemory/blob/main/CHANGELOG.md)

![Overview showing the active task, context budget and recent decisions](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard.png)

| Tasks and source changes | Continuity and handoff commands |
| --- | --- |
| ![Tasks with owners, next steps and changed files](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-tasks.png) | ![Continuity showing a drift warning and recovery commands](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/8b4e1aa3e760966758145b99b686fe41530f694c/docs/dashboard-continuity.png) |

## Real use cases (and when to skip it)

This is not a general-purpose note app or a vector memory wrapper. It targets concrete multi-session engineering workflows:

| Workflow problem | What HyperSABMemory actually does |
| --- | --- |
| **Switching agents mid-task** (e.g., Claude Code → Codex / Cursor) | `task start` / `checkpoint` / `release` persist goals, decisions, checks, next steps, and pinned file hashes; `recover --format handoff` resumes in `<= 600` estimated tokens without chat history. |
| **Preventing stale-file hallucinations** | If a pinned file changes, `recover`, `task_grounded_query`, and the dashboard flag `[STALE]`, block grounded assertions (`STALE_EVIDENCE`), and suppress the obsolete `nextAction`. |
| **Two sessions racing on one task** | Session-bound lease credentials (`agentId`, `sessionId`, hashed 256-bit `leaseToken` in `tasks-coordinator.sqlite`) reject same-agent takeovers and stale revision overwrites. |
| **Retiring outdated decisions cleanly** | `supersede` replaces a decision by ID and filters retired statements out of active context, `task_grounded_query`, and handoffs (with `retiredBy` attribution on mixed records) while preserving history separately. |
| **Verifying code & config claims deterministically** | `query_evidence` / `task_grounded_query` verify exact symbols, top-level JSON scalars, exact quotes, `Decision:`/`Decision-Source:` links, and static TypeChecker test links (`execution: "unverified"`). When evidence is missing or conflicting, they abstain. |
| **Debugging why an agent got or missed context** | `explain`, **Diagnostics → Context inspector**, and opt-in `hypersabmemory_inspect` show ranking precedence, missing-memory reason codes, source drift, compression clipping, and final `DELIVERED` vs `NOT_CONFIRMED` membership. |
| **Seeing which pinned file changed & honest handoff scope** | Expanded **Memories** rows show per-file `Current` / `Modified` / `Missing` / `Unavailable` / `No captured digest` / `Status omitted` states (zero extra disk reads); handoffs label `VERIFIED` pins as byte matches with `decision unassessed` and separate task scope from workspace memory. |

**Skip HyperSABMemory if:** you only need single-turn edits (`git diff` is enough), semantic vector search over free-form prose (retrieval is deterministic BM25 + exact checks only), or cloud-synced team memory (state stays local per workspace).

## Reliability contract — what it guarantees vs. what it refuses to claim

- **Fail-closed task persistence:** Durable `synchronous = FULL` journal (`tasks-journal.sqlite`) + `BEGIN IMMEDIATE` coordinator lock before atomic `tasks.json` replacement; divergence surfaces `TASK_COMMIT_UNCERTAIN` rather than silently overwriting.
- **No silent overwrites or secret leaks:** `recover --write` uses exclusive file creation (`flag: 'wx'`). Recovery, handoff, and dashboard APIs redact common secrets/keys/JWTs/credential URLs (private lease tokens stay outside the repo in OS user-private state `0o700`/`0o600`).
- **Strict supersession & forgetting:** `remember()` auto-supersedes only exact trimmed content (preserving case and internal whitespace) and equivalent metadata (no fuzzy prefix heuristic). Forgotten/superseded facts stay excluded from active context and handoffs (`0` leaks enforced on every release).
- **Write-ahead durability & safe rollback:** Ordinary JSON writes flush `memory_store.json.write-intent.json` before touching `.tmp`, preventing rejected writes from resurrecting even under `EIO`+`ENOSPC` (adding ~`8–12 ms` fixed write overhead at `100–10,000` records; see [v1.10.0 release notes](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.10.0.md)). Dirty rollback requires a verified safety checkpoint under lock and refuses NUL-delimited ignored file/directory collisions.
- **Non-semantic honesty:** A matching file `SHA-256` proves byte identity only, never that an engineering decision is still correct or that tests pass. Static test links always report `execution: "unverified"`.
- **No hidden background behavior:** Periodic Git auto-commits are **off by default**. Standalone `hypersabmemory dashboard` does **not** start watchers. `setup` skips tracked instruction files by default and preserves sibling MCP servers.

## Verified progress across releases

Every release is checked against committed acceptance ledgers under [`docs/acceptance/`](https://github.com/framesxsab/HyperSABMemory/tree/main/docs/acceptance), a 9-lane CI matrix (Ubuntu / macOS / Windows × Node 20 / 22 / 24), upgrade regressions against prior published npm versions, and byte-compared canonical tarballs (SLSA v1 provenance on OIDC-published builds).

| Release | Channel | Test suite | Synthetic baseline (`500` records, `eval:baseline`) | Key capability added |
| --- | --- | --- | --- | --- |
| `v1.5.0` | `latest` | `53` files / `418` tests | `p50 1.28 ms` · `p95 2.60 ms` · `0` leaks *(Linux Node 24)* | Non-destructive setup, atomic store, fail-closed release preflight |
| `v1.6.0` | `latest` | `71` files / `574` tests | `p50 2.01 ms` · `p95 3.30 ms` · `0` leaks *(Windows Node 22)* | Grounded evidence verification & multi-source task continuation |
| `v1.7.0` | `latest` | `75` files / `623` tests | `p50 0.97 ms` · `p95 1.60 ms` · `0` leaks *(Linux Node 24)* | Fast zero-dep MCP stdio (`1,236.6 ms → 67.56 ms` cold), `relay` profile (`-79.4%` schema tokens), surgical edit slice |
| `v1.8.0` | `latest` | `80` files / `701` tests | `p50 0.46 ms` · `p95 0.82 ms` · `0` leaks *(Linux Node 24)* | Native Python stdlib AST traversal (`MAX_PYTHON_HOPS = 4`) & active-decision supersession projection |
| `v1.9.0` | `latest` | `87` files / `784` tests | `p50 0.16 ms` · `p95 0.24 ms` · `0` leaks *(Linux Node 24)* | Session-bound lease credentials, journaled task ledger, `recover` continuity, modular 7-view dashboard |
| `v1.9.1` | `latest` | `87` files / `787` tests | `p50 0.73 ms` · `p95 1.31 ms` · `0` leaks *(Windows Node 22)* | README & release documentation gate (no runtime change from `1.9.0`) |
| `v1.10.0-preview.1` | `preview` | `89` files / `889` tests* | `p50 0.083 ms` · `p95 0.150 ms` · `0` leaks *(Linux Node 24)* | Opt-in Context Inspector, request tracing, ranking explanations, rendered membership & task-scope guard |
| `v1.10.0-preview.2` | `preview` | `89` files / `893` tests* | `p50 0.138 ms` · `p95 0.288 ms` · `0` leaks *(Linux Node 24)* | Per-file `/api/memories` `fileChecks`, honest `(bytes only)` relay labels & task-vs-workspace scopes |
| `v1.10.0` | `latest` | `90` files / `915` tests | `p50 0.45 ms` · `p95 0.77 ms` · `0` leaks *(Windows Node 22)* | Stable promotion + write-ahead durability, rollback collision safety, swarm generation fencing, AST declaration checks |
| `v1.11.0-preview.1` | `preview` | `91` files / `950` tests† | `p50 0.11 ms` · `p95 0.19 ms` · `0` leaks *(Linux Node 24)* | Lazy CLI loading, source-map exclusion, shared BM25 `list --rank`, archival, opt-in SQLite FTS5 & 11-state ownership |
| `v1.11.0` | `latest` | `91` files / `953` tests‡ | *(see acceptance ledger)* | Stable promotion + cold-bootstrap SQLite addon preload, split `relayLaunch` telemetry tests, doc guards & cleanup |

*\*`v1.10.0-preview.1`: `888 passed | 1 skipped (889)` on Ubuntu Node 24; `889/889` locally on Windows Node 22.14.0. `v1.10.0-preview.2`: `892 passed | 1 skipped (893)` on Ubuntu Node 24; `893/893` locally on Windows Node 22.14.0. †`v1.11.0-preview.1`: `949 passed | 1 skipped (950)` on Ubuntu/macOS Node 24; `950/950` on Windows Node 22/24. ‡`v1.11.0` splits 1 slow `relayLaunch` test into 3 independent tests (+2 cases) and adds 1 documentation guard (+1 case); exact final counts and `eval:baseline` timings are recorded in `docs/acceptance/v1.11.0-acceptance.json` under [`docs/acceptance/`](https://github.com/framesxsab/HyperSABMemory/tree/main/docs/acceptance). On `v1.10.0` and `v1.11.0-preview.1`, `recallAt5 = 1.0`, `staleLeaks = 0`, and context uses `276 / 1,500` estimated tokens. Every release also passes `eval` (`8/8` MemoryBench, `0` forgotten/superseded leaks) and `test:reliability`.*

### Live coding-agent benchmark evidence (historical, scoped)

Synthetic unit/baseline tests measure harness reliability — not real agent productivity. Separate matched live Codex trials on synthetic fixtures have been run and preserved with mixed outcomes disclosed:

- **`v1.7.0` ParcelDesk Wave 1 Part A** (`4`-arm, `16/16` pass): `full` surgical edit slice reduced tokens by **+12.73%** (`[+2.04%, +22.70%]`) vs `summary-note`. Part B v2 (`6/6` pass): TS/ESM `invoicekit` used `58,880` vs `73,617` tokens; Python `shiftgrid` had `0` AST edges and fell back cleanly with no AST lift on that single trial.
- **`v1.8.0` Phase 1H.4** (`3` synthetic Python multi-hop fixtures, `18/18` strict pass, `0` retries, `gpt-6.3-astra` subscription-only): surgical AST slice (`C`) used **38.73% fewer tokens** than baseline `B` (`289,429` vs `472,389`) and **40.80% fewer** than `A` (`488,865`). Earlier `shiftgrid-python` trials were mixed (`n=6`, `-1,341.33` tokens combined).
- **Not re-run for `v1.9.0`–`v1.11.0`:** No new live AI or paid-API benchmarks were executed for those releases. Voluntary 14-day external human developer evaluation remains outstanding; real-world team retention, productivity gains, and open-ended agent accuracy remain unmeasured.

## Compatibility

| Dimension | Supported |
| --- | --- |
| **Runtime** | Node.js `>= 20` (CI tested on `20`, `22`, `24`), Git, npm (`better-sqlite3@12.9.0` prebuild or native toolchain for task coordination) |
| **Operating systems** | Linux (`ubuntu-latest`), macOS (`macos-latest`), Windows (`windows-latest`) |
| **MCP profiles** | `full` (`18` default tools; `19` with opt-in `HYPERSABMEMORY_INSPECT=1`) · `relay` (`4` tools, under 750 estimated schema tokens) |
| **MCP clients** | Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`), VS Code (`.vscode/mcp.json`), Codex CLI (`codex mcp add`), or any stdio MCP client (`npx hypersabmemory mcp`) |
| **Storage & uninstall** | Local `.hypersabmemory/` JSON default (`memory_store.json`, excluded via `.git/info/exclude`) or opt-in experimental SQLite FTS5 (`HYPERSABMEMORY_STORAGE=fts5`, `storage migrate --to-fts5`); `npx hypersabmemory remove` removes managed integrations and keeps stored data unless `--purge-data` is passed |

## Get started

Run these commands from the root of a Git repository. No global install is required.

```sh
npx hypersabmemory setup
npx hypersabmemory doctor
npx hypersabmemory dashboard  # dashboard only, no watcher
```

Open [the local dashboard](http://127.0.0.1:4321) and stop it with Ctrl+C. Use **Overview** for the active task and budget meter, **Tasks** for owners/checkpoints/drift, and **Continuity** for task-scoped recovery commands.

> **Warning — History → Roll back… is destructive.** Confirming a rollback resets the current Git branch to the selected commit, discards uncommitted tracked changes and removes later commits from that branch. Inspect the diff and back up your work first.

**Rollback & cooperative file-claim contract (`v1.10.0`).** Dirty rollback requires a verified safety checkpoint under lock, inspects NUL-delimited ignored path collisions, and stops if unresolved Git operations exist. For cooperative file locks, retain the original session ID and generation; a renewal cannot recreate a released or expired lock. See [claim and rollback recovery](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md#cooperative-file-claims-v1100).

### Connect your editor

`setup` detects supported clients, initializes `.hypersabmemory/`, and can write project MCP configuration and instruction files (skipping tracked instruction files by default). Review the Git diff before committing.

- **MCP only (no instruction files):** `npx hypersabmemory setup --mcp-only` (defaults to `.mcp.json`; add `--all` or `--targets cursor,vscode,claude` for additional editors)
- **Minimal-token relay profile:** `npx hypersabmemory setup --zero-tax` (wires `--mcp-profile relay` and skips static `AGENTS.md`)
- **Manual stdio:** run `npx hypersabmemory mcp` from the workspace root and restart your client. An agent must call the tools to read stored context.

## Save a decision

```sh
npx hypersabmemory remember "Limit retries to three attempts" -c decision
npx hypersabmemory list --query retries
```

To track both implementation and policy files, pass repeatable `--artifact` flags with `--pin-evidence` to capture immutable `SHA-256` byte hashes at save time:

```sh
npx hypersabmemory remember "Limit each batch to four units" -c decision \
  --artifact src/batch.ts --artifact docs/batch-policy.md --pin-evidence
```

Relative paths passed to `--artifact` are a deliberate disclosure choice because they may appear in local workspace reads and MCP hosts. Matching hashes prove byte identity only — never that the decision still applies — and workspace memory decisions are separate from task checkpoint decisions. See the [selective code + policy pinning walkthrough](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md).

`list` matches literal substrings by default; pass `--rank` (or `--bm25`) for BM25 + path ranking via the shared retrieval primitives, and `--include-archived` to include archived records. Note the signature difference: CLI uses `hypersabmemory remember <content> -c <category>`, whereas the JS API uses `TemporalMemoryEngine.remember(category, content)`. MCP `query` ranks active memories with BM25 + path matching. When a decision changes, replace it by ID with `supersede` — the old decision stays excluded from active retrieval and remains inspectable in `memory-history`. For reversible parking without deletion, use `archive <id> [--reason]`, `unarchive <id>`, `archive-list`, or read-only `supersession-candidates`.

### Retrieval & Storage Efficiency (`v1.11.0`)

Included in stable `v1.11.0` (promoted from `v1.11.0-preview.1`; see [v1.11.0 release notes](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.11.0.md) and the tag-pinned [v1.11.0-preview.1 walkthrough](https://github.com/framesxsab/HyperSABMemory/blob/v1.11.0-preview.1/docs/PREVIEW_TESTER_GUIDE.md)). Defaults remain **JSON (`memory_store.json`)**, **experimental SQLite FTS5 opt-in only**, and **vocabulary expansion disabled (`expandVocabulary: false`)**.

- **Lazy CLI startup & leaner tarball:** `--version` bypasses Commander, SQLite, TypeScript, and MCP initialization (`60.3 ms` median on published `v1.11.0-preview.1`, Windows Node 22.14.0; down from `1,385.2 ms` on `1.10.0`). `package.json` excludes `dist/**/*.map` (`300 → 164` files, `-45.3%`; `3.37 → 2.16 MB` unpacked, `-36.0%` vs `1.10.0`), while local source checkouts retain source maps for debugging.
- **Experimental opt-in SQLite FTS5 backend (`HYPERSABMEMORY_STORAGE=fts5`):** JSON remains the default. Workspaces may opt into transactional SQLite FTS5 via `hypersabmemory storage migrate --to-fts5 [--dry-run]` (and revert safely with `--to-json`). On sustained mixed read/write workloads (Windows Node 22.14.0, published `preview.1`), `100,000`-record FTS5 delivered `117.5 ms` vs `3,214.6 ms` cold open (`27.4×`), `25.2 ms` vs `1,640.8 ms` mutation median (`65.1×`), `84.6 ms` vs `5,416.7 ms` query-pair median (`64.0×`), and `67.2 MB` vs `900.6 MB` peak RSS (`13.4×`) at `+24.4%` disk (`115.45 MB` vs `92.78 MB`), with WAL auto-checkpointing truncated to `0 B` on close. On small warm corpora (`100–1,000` records), JSON can still be faster. Cold FTS5 bootstrap preloads `better-sqlite3` and its native binding via `:memory:` outside `memory_store.json.lock` (preserving the `2,000 ms` lock budget).
- **Ownership, recovery & backup hygiene:** Existing FTS5 reads and health checks skip schema initialization and journal-mode changes. SQLite can still create or access WAL and SHM sidecars; if permissions block access, stop all clients, preserve `memories.db`, `memories.db-wal`, and `memories.db-shm` together, and restore intended directory/file permissions — never delete sidecars to force recovery. A canonical 11-state classifier (`classifyBackendState`) requires **both** valid `ownershipId` and positive-integer `generation` on `storage-backend.json` and SQLite `meta`, rejects missing/obsolete DBs and cross-workspace swaps without auto-repair, and fences stale instances (`STORAGE_BACKEND_STALE` / `STORAGE_MIGRATION_IN_PROGRESS`). On Windows, if another process holds `memories.db` open during `--to-json`, migration enters `cleanup_pending` until handles close and `--to-json` is re-run. Verified backups (`.pre-fts5.bak`, `.tombstones.ndjson.pre-fts5.bak`, `.pre-json.bak`) keep an extra ~`1×` store copy until manually pruned — **never delete backups until migration, `doctor`, and recovery checks succeed**. Clients `<= 1.10.0` cannot read FTS5-owned workspaces.
- **Ranked list, archival & Inspector:** `list --query <q> --rank` / `--bm25` shares exact tokenization and ranking with `HybridSearchEngine` (`src/memory/retrievalPrimitives.ts`, `280/280` exact top-5 parity across `1.10.0` JSON, `1.11.0-preview.1` JSON, and FTS5 with `0` leaks) and adds the `list_ranked` Context Inspector route (`storage.backend` trace field, `16 KiB` cap intact). Reversible `archive`/`unarchive`/`archive-list` and read-only `supersession-candidates` preserve old valid decisions indefinitely with zero automatic expiry. Vocabulary expansion stays disabled (`expandVocabulary: false`) after held-out natural-query MRR regressed (`0.4308 → 0.3969`).
- **Human feedback status:** Automated checks across 10 disposable OSS repositories (`TS`/`JS`/`Python`/`Go`/`Rust`) passed `10/10`, but voluntary 14-day external developer evaluation remains outstanding — do not treat scripted runs as real-world productivity evidence.

## Hand off a task

In a repository with a tracked `package.json`, give the first session a unique ID (PowerShell: `$env:HYPERSABMEMORY_SESSION_ID = 'retry-review-1'`).

```sh
export HYPERSABMEMORY_SESSION_ID=retry-review-1
npx hypersabmemory task start "Review retry policy" --agent reviewer --source package.json --next "Check test scripts"
npx hypersabmemory task checkpoint --agent reviewer --done "Read package metadata" --next "Check test scripts"
npx hypersabmemory task release --agent reviewer
```

In a fresh session in the same workspace, run `npx hypersabmemory recover --format handoff` (or add `--agent codex --claim` under a new session ID). If a pinned source changed, re-read it before trusting earlier notes. Recorded checks describe past work — rerun them before shipping.

See the [cross-agent walkthrough](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/DEMO_V190.md) for claiming a task and exporting a handoff.

## Evidence transparency & Context inspector (`v1.10.0`)

Included in stable `v1.10.0` (promoted from `v1.10.0-preview.1` and `v1.10.0-preview.2`).

- **Per-file evidence status in Memories:** Expanded **Memories → Memory history** items display **Decision**, **Supporting evidence** (`Current`, `Modified`, `Missing`, `Unavailable`, `No captured digest`, `Status omitted` when truncated/ambiguous), and **Decision applicability** (never claiming semantic correctness). `GET /api/memories` reuses its single `evaluateMemoryEvidence()` call (zero extra filesystem reads) and emits additive optional `fileChecks` (capped at `16`) and `checksTruncated`.
- **Qualified handoff scope labels:** Handoffs and `task show` / `checkpoint` / `resume` qualify `VERIFIED` decision pin lines as matching file bytes only (`decision unassessed`), report exact `DRIFTED` causes (`changed`/`missing`/`unavailable`/`conflict`/`no active task pins`), keep `SUPERSEDED` markers compact, and separate `## Active tasks (task-scoped)` from `## Top active facts (workspace memory, unverified)`.

![Expanded Memories detail view showing Current, Modified, and No captured digest](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/40dd36b24dfacce90e8ef37364664c5717d0ac55/docs/dashboard-memories-evidence.png)

- **Inspect any current read locally:** CLI `explain <route> [query] [--expected <id>] [--task-id <id>] [--json]`, Dashboard **Diagnostics → Context inspector**, or opt-in full-profile MCP `hypersabmemory_inspect` (`HYPERSABMEMORY_INSPECT=1`; excluded from `relay`). Uses `AsyncLocalStorage` in-process with zero default trace files, telemetry, network calls, or default MCP schema overhead.
- **Ranking & miss diagnostics:** Shows exact comparator precedence (`exact path > runtime definitions > definitions > adjusted score > stable posting order`), `aheadBy`, per-term BM25 scores, duplicate drops, and structured reason codes (`NO_LEXICAL_MATCH`, `QUERY_TOO_BROAD`, `AMBIGUOUS_IDLE_MATCH`, `RESULT_LIMIT`, `TOKEN_BUDGET`, `STALE_EVIDENCE`, `CONFLICT`, `TASK_SCOPE_UNSUPPORTED`).
- **Delivered evidence membership:** Reports `DELIVERED` vs `NOT_CONFIRMED` from final rendered outputs across `idle`, `full` headers (`complete_facts_only`), and projected `handoff` facts — never from summary mentions or pre-compression lists. Rejects `taskId` on workspace-wide routes (including `handoff`) with `TASK_SCOPE_UNSUPPORTED`.
- **Freshness, compression & privacy bounds:** Separates historical reference state from current verified assertions and pinned task revisions; preserves `1,500`/`600`-token defaults while reporting clipped/omitted items; emits only opaque request-local member ordinals, counts, timings, and scores inside a hard `16 KiB` cap (no retrospective trace archive). Offline vocabulary expansion (`scripts/vocabulary-experiment.mjs`) is **not** shipped (+84.7% warm p95 regression).
- **Paired scaling comparison (`12` balanced pairs vs `v1.10.0-preview.2`):** Cold and warm retrieval latencies match `preview.2` within thresholds (`500`-record cold `+2.94 ms` / `+8.14%`, limit `10%`; `10,000`-record warm p95 `-0.19 ms` / `-2.10%`, limit `5%`). Write-ahead `.write-intent.json` durability adds `+11.46 ms` (`[+3.43, +17.21] ms`) at `100`, `+7.91 ms` (`[+6.61, +11.96] ms`) at `1,000`, `+11.59 ms` (`[+4.53, +16.70] ms`) at `10,000`, and `+18.02 ms` (`[-13.58, +40.57] ms`) at `50,000` memories. See [v1.10.0 release notes](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.10.0.md).

![Full header inspection showing two delivered facts and the expected member](https://raw.githubusercontent.com/framesxsab/HyperSABMemory/aea2a126125831b4233cf14e9c7b84e7b7ff8366/docs/dashboard-inspector.png)

Try it with the [v1.10.0 release notes](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.10.0.md), [workflows](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md), and historical preview notes ([preview.2](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.10.0-preview.2.md), [preview.1](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/RELEASE_NOTES_v1.10.0-preview.1.md), [tester guide](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/PREVIEW_TESTER_GUIDE.md)).

## Data, privacy, and limits

- Project memory lives under `.hypersabmemory/` and is excluded locally from Git; a fresh clone does not carry prior state. Never store secrets in memories, handoffs, or context sent to model providers.
- Review [known limitations](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/KNOWN_LIMITATIONS.md) for deterministic verification scope, static test attribution (`execution: "unverified"`), logical vs. physical forgetting, and JSON store boundaries.
- From a source checkout, `npm run eval` checks recall and forgotten-fact leaks on fixtures, and `npm run eval:baseline` measures synthetic search latency/accuracy. The optional `bench` command uses your Codex account and quota.

[Workflows](https://github.com/framesxsab/HyperSABMemory/blob/main/docs/WORKFLOWS.md) · [Contributing](https://github.com/framesxsab/HyperSABMemory/blob/main/CONTRIBUTING.md) · [Security](https://github.com/framesxsab/HyperSABMemory/blob/main/SECURITY.md) · [MIT license](https://github.com/framesxsab/HyperSABMemory/blob/main/LICENSE)
