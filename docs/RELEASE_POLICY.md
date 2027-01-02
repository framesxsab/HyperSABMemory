# HyperSABMemory — Release Policy & Unified Release Workflow

**Preview.1 recovery gate.** Confirm live WAL reads, denied writes, permission restoration and verified promotion on the same engine. Keep POSIX open-handle and Windows cleanup checks synchronized. Require the Windows nested preflight and all identity cases with unchanged timeouts. Preserve failed attempts alongside qualification evidence.

## Stable Release Gate (`v1.11.0`)

Promote from verified `v1.11.0-preview.1` (`7459984c3100e0ee734ed5d84bbb7798f78d2b14`) via a fresh candidate-specific `docs/acceptance/v1.11.0-acceptance.json` (`schemaVersion: 2`). Keep JSON as the default backend, experimental SQLite FTS5 opt-in (`HYPERSABMEMORY_STORAGE=fts5`), and `expandVocabulary` disabled by default. Verify cold-bootstrap preload contention reduction with the unchanged `2,000 ms` lock budget, independent `tests/relayLaunch.test.ts` telemetry cases without timeout inflation, documentation guards blocking author-local paths / obsolete `v1.5.0` active instructions / preview-branch links in stable docs, 280-query retrieval parity, cross-platform 9-lane CI + 3-OS release qualification, canonical Linux artifact verification, and explicit owner authorization before tagging or publishing. External human developer feedback remains outstanding and must not be represented as complete.

## Retrieval & Storage Efficiency Preview (`v1.11.0-preview.1`, historical)

Keep JSON as the default backend, experimental SQLite FTS5 opt-in (`HYPERSABMEMORY_STORAGE=fts5`), and `expandVocabulary` disabled by default. Verify lazy `--version` startup, exclusion of `dist/**/*.map` from npm tarballs (without embedding circular tarball byte sizes inside packaged docs), 120-query JSON-vs-FTS5 exact top-5 parity, the 11-state backend authority and required ownership identity matrix, child-process-synchronized open-handle migration/recovery behavior across POSIX and Windows, and clean `package:smoke` + installed-tarball fault injection. Existing gates, historical ledgers, and owner publication authorization remain mandatory.

## Reliability candidate checks (v1.10.0)

Record the intentional full-profile changes to file claims, broadcast and swarm sync. Verify every other default schema and the entire relay profile against published preview.2. Test expired and delayed renewal on both transports, repeat installed-package failure cases and report paired latency, memory and storage comparisons. Keep existing thresholds, approval requirements and historical ledgers intact.


## Context Intelligence & Evidence Transparency (v1.10.0-preview.2)

Review the inspector example and dashboard screenshot against the installed candidate. Compare default full and relay schemas byte for byte, run canary and membership checks and record latency against the published baseline. Existing gates and owner authorization remain mandatory.

## 1. SemVer, Tags, and Distribution Channels

- **Versioning**: Adheres to [Semantic Versioning 2.0.0](https://semver.org/).
- **Preview Releases (`-preview.N`)**:
  - Publish strictly under the npm dist-tag **`preview`** (`npm publish --tag preview`), **never** `--tag latest`.
  - Git tag format: `v<major>.<minor>.<patch>-preview.<n>` (e.g., `v1.5.0-preview.1`) matching `package.json` `version` byte-for-byte.
- **Stable Releases (`X.Y.Z`)**:
  - Publish to `latest` only after passing Profile 2 Stable acceptance criteria and explicit owner sign-off.
- **Pre-Release Verification Rule**: Before assigning any new target version, run `npm view hypersabmemory versions --json` and `git tag -l` to confirm availability.

### Required README review before qualification

For every preview and stable release, record the reviewer, candidate commit and outcome in the release PR or qualification record. Resolve discrepancies before packing. A recorded review with no README changes is valid.

- [ ] Check the stable series, npm dist-tags, Node requirement and release links. Keep previews clearly separate. Put version history in the changelog and release notes.
- [ ] In a disposable Git repository, try the documented commands with the candidate package. Verify setup side effects, supported clients, recovery, uninstall and the dashboard rollback warning.
- [ ] Compare Overview, Tasks and Continuity with the running dashboard. Inspect GitHub and npm rendering, including public image URLs, alt text and sample data privacy. Check external links and anchors manually.
- [ ] Match capability, privacy, benchmark and limitation claims to source and evidence. Distinguish fixture measurements from live agent results.
- [ ] Run `npx vitest run tests/releasePreflight.test.ts -t "release README"`. This also runs through `npm test` in CI, release gates and prepublishOnly. It checks the stable series against the package (latest stable changelog entry during previews), inline local files, GitHub main blob links and the three dashboard image paths. It does not fetch URLs, parse arbitrary Markdown or judge visual or factual accuracy.

## 2. Fail-Closed Governance Contract

1. **Profile-Scoped Release Gate**: `scripts/release-preflight.mjs` routes previews and stable releases to their respective acceptance checks using `docs/acceptance/v<version>-acceptance.json`. Stable releases require their own evidence and source verification.
2. **Threshold Anti-Relaxation Rule**: Safety gates (`0` unsupported assertions, `0` forgotten/stale leaks, `0` workspace escapes, `0` false test links, atomic rename integrity) are permanent and immutable. Acceptance thresholds cannot be lowered after observing evaluation scores.
3. **Permanent Corpus Separation**: Any repository cohort used during acceptance evaluation (`ni`, `commander`, `p-queue`, `ufo`, `nanostores`, `neverthrow`, `picomatch`, `marked`, `headers-polyfill`, `js-yaml`, `fast-json-stringify`, `rou3`, `tinybench`, `path-to-regexp`, `uuid`) cannot be tuned against and re-submitted as "unseen"; future acceptance cycles require freshly pinned unseen cohorts.

## 3. Unified Release Workflow (`.github/workflows/release.yml`)

| Stage | Mechanism / Owner | Checks Executed | Fail-Closed Guard |
|---|---|---|---|
| **1. Checkout and tag** | `gates` job | Pristine checkout, `npm ci`, tag matches package version on tag runs | Mismatches block the build |
| **2. Cross-Platform Build & Regression** | Shared 3x1 matrix (`ubuntu`, `windows`, `macos` × Node `24`) | `npx tsc --noEmit`, `npm test` (includes README checks), `npm run eval`, `npm run eval:baseline` | `fail-fast: false`; any lane failure blocks release |
| **3. Package smoke and acceptance** | All three runners | `npm run package:smoke`, `npm run release:preflight` | Installation, MCP or acceptance failures block qualification |
| **4. Canonical artifact** | Linux | Prepare the qualification tarball or verify the prebuilt candidate, smoke test and dry-run publication | Tag runs require the qualified artifact and cannot repack it |
| **5. Authorized OIDC publication** | `publish-preview` / `npm-preview` or `publish-stable` / `npm-stable` | Verify toolchain, registry and candidate, then publish to `preview` or `latest` respectively | Requires the matching tag and protected environment approval |
| **6. Post-Publish Integrity Verify** | `.github/workflows/release.yml` (`smoke-published` job) | Polls registry propagation, `release:candidate -- published`, byte `cmp` against candidate `.tgz`, `package:smoke` | Fails release workflow if registry bytes or `latest` diverge |

## 4. Product-Owner Authorization Boundaries

- **Routine Autonomous Execution (Once Version Cycle Is Authorized)**: Engineering edits, RED→GREEN tests, code review, docs updates, local evaluations, `npm pack` smoke runs, and `docs/RELEASE_STATUS.md` updates.
- **Explicit Owner Approval Required Before Execution**: Pushing git tags, creating public GitHub Releases, or running `npm publish`.
