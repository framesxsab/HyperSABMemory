# HyperSABMemory Design Guidelines

**Storage availability.** A read-only FTS5 store can still supply records and health status. A healthy read does not certify write access. Keep unavailable state distinct from an empty list, and direct operators to the permission recovery steps in the workflows guide.

## Retrieval & Storage Efficiency Controls (`v1.11.0-preview.1`)

- **Memories state filter**: Adds `Archived` (`state=archived` and `?includeArchived=1` on `/api/memories`, plus additive `storageBackend` and redacted `archivedReason`). Archived records remain excluded from the default Active view and clearly distinguished from `Superseded` records; forgotten records stay omitted.
- **Diagnostics → Context inspector**: Adds `list_ranked` to the route `<select>` so developers can explain `list --query <q> --rank` decisions and see the redacted `storage.backend` stage alongside existing ranking and delivery observations.
- **Settings → Workspace**: Displays a read-only `Storage: JSON (default)` or `SQLite FTS5 (experimental)` row sourced from additive `/api/status` (`storageBackend`, `counts.archived`). If the workspace migrates underneath an open dashboard server, `/api/status` and `/api/memories` fail closed with HTTP `503` and `code: STORAGE_BACKEND_STALE` (or `STORAGE_MIGRATION_IN_PROGRESS`) rather than serving obsolete data. No layout changes to Overview, Tasks, Continuity, or History.

## Reliability feedback (v1.10.0)

Diagnostics shows swarm coordination as unavailable when the snapshot cannot be read. History displays the server's rollback refusal in the existing status region. Keep the control disabled during the request and preserve keyboard confirmation. The ordinary dashboard layout is unchanged.


## Context Intelligence & Evidence Transparency (v1.10.0)

Diagnostics contains a keyboard-accessible current-read form, a chronological list of expandable observations and a rank table. Keep workspace payloads out of the inspector.

### Memories per-file evidence view

In `src/server/dashboardClient.ts` and `src/server/dashboardStyles.ts`, each record summary in **Memories** appends `(bytes only)` whenever `freshness !== 'unknown'`. Expanding a record's `<details>` row displays:

- **Decision** (or **Record** for non-decision categories) with escaped record text.
- **Supporting evidence** (`.ev-list` / `.ev-row`): each path in `paths` paired with wrapping `code` text and non-color status labels (`Current`, `Modified`, `Missing`, `Unavailable`, `Status omitted` when `checksTruncated` is true for an unmapped index, or `No captured digest`). Uses `ev-current` (`--accent`), `ev-alert` (`--danger`), and `ev-muted` (`--muted`).
- **Decision applicability** (or **Evidence review**): states `"Supporting evidence bytes match. Decision applicability has not been assessed."` when `current`, `"No captured evidence. Decision applicability has not been assessed."` when `unknown`, or `"Requires review because supporting evidence ..."` naming changed/missing/unavailable states (incorporating aggregate `freshness` whenever `!checks.length || x.checksTruncated`).
- **Honest fallback and truncation states**: displays a partial-coverage notice whenever `checksTruncated` is true (whether `fileChecks` is populated or empty), `"No captured evidence."` when `freshness === 'unknown'` without `fileChecks`, and `"Per-file status unavailable from this response (aggregate: <status>)."` when an older server omits `fileChecks`.

![Expanded Memories detail view showing Current, Modified, and No captured digest](docs/dashboard-memories-evidence.png)

## Grounded multi-source answer shape

Implementation results include the symbol, source span, hash, and observed statements. Related test entries cite the assertion and import and mark execution as unverified.

Render each atomic claim with its exact source path, line, and current SHA-256. Render cross-file relationships separately with the source-reference line that establishes the link. Keep direct source recording distinct from semantic truth, and state that implementation compliance was not checked.

The same claim and citation representation is returned by general grounded search and the evidence MCP tool. A recorded statement supports only that the source records it; a task role or runtime behavior needs its own verifier.

## Context header

Keep the always-on header compact and scannable. Its current sections are workspace/branch/checkpoint, active focus, hashline, modified files, structural knowledge, temporal memory, and diff snapshot.

```text
[HYPERSABMEMORY :: CONTEXT HARNESS]
Workspace: hypersabmemory | Branch: main | Checkpoint: <hash or Initial>
Active Focus: src/memory/temporalMemory.ts
Hashline: n/a
Modified Files: [src/memory/sqliteStore.ts]
Structural Knowledge: graph.json source status
Temporal Memory: [CONTEXT BLOCK]
Diff Snapshot: <compact diff or No uncommitted changes>

<STATE_FOCUS>
Preserve workspace state and follow the repository rules.
</STATE_FOCUS>
```

The default budget is 1,500 estimated tokens using a four-characters-per-token heuristic. Keep the cap until a measured, model-tokenizer-aware change demonstrates value.

## Dashboard palette

The current 7-view local dashboard (`src/server/dashboardStyles.ts`) uses calm editorial light and dark themes selected via `data-tone` (`light`, `dark`, or system preference):

| Token | Light (`:root`) | Dark (`:root[data-tone=dark]`) | Usage |
| --- | --- | --- | --- |
| `--bg` | `#fafaf9` | `#171918` | Page background |
| `--paper` | `#fff` | `#202321` | Panels, header, dialogs, inputs |
| `--rail` | `#f3f4f2` | `#131514` | Sidebar rail, code blocks, commands |
| `--ink` | `#1c211f` | `#f2f4f2` | Primary body and heading text |
| `--muted` | `#59635f` | `#adb6b1` | Secondary labels, metadata, neutral evidence notes |
| `--line` | `#dfe3df` | `#353b37` | Borders and horizontal dividers |
| `--accent` | `#086a55` | `#80d8b8` | Active nav, focus rings, primary buttons, `Current` evidence |
| `--tint` | `#e6f2ed` | `#203d32` | Active nav fill and next-action callout background |
| `--track` | `#e8ebe8` | `#3d4541` | Hover fill and unused budget meter segments |
| `--danger` | `#ab342d` | `#ffa29b` | Alerts, destructive rollback action, `Modified`/`Missing` evidence |

## Typography and status labels

- **UI Font**: `"Segoe UI", system-ui, sans-serif` (`14px/1.5`).
- **Code / Monospace**: `ui-monospace, Consolas, monospace` (`13px/1.65`, wrapping long paths with `overflow-wrap: anywhere`).
- **Status classes**: `ev-current` / `prov-observed` / `prov-pass` use `--accent`; `ev-alert` / `prov-fail` use `--danger`; `ev-muted` / `prov-reported` / `prov-unknown` use `--muted`. Always pair color with explicit text labels (`Current`, `Modified`, `Missing`, `Unavailable`, `Status omitted`, `No captured digest`).
