# Adaptive engineering context

Stable task context restores a fenced, revisioned snapshot, hashes captured files, and assembles decision evidence, linked constraints and active memories. Grounded queries distinguish lexical discovery from deterministic claims. The optional structural graph supplies navigation hints. No generated graph was found in the isolated checkout. The bottleneck is deciding what to read first and remembering why prior work stopped.

- [Serena](https://github.com/oraios/serena) demonstrates targeted navigation and on-demand details.
- [Beads](https://github.com/gastownhall/beads) makes blockers and next actions first-class task state.
- [Copilot Memory](https://github.blog/ai-and-ml/github-copilot/building-an-agentic-memory-system-for-github-copilot/) checks citations against the current branch at use time.
- [Context Mode](https://github.com/mksglu/context-mode) separates small initial responses from detailed lookup.
- [ProjectMem](https://github.com/riponcm/projectmem) preserves failed attempts with applicability.

No external code was incorporated. At a77a370 the failed-check experiment avoided one repeat with higher model tokens and wall time. At fc96afa an older writer could erase a tagged check under a valid lease and revision. The v1.6 attribution revision added one exact regression in nine real-repository queries, grew median response size and cold latency, and tied the paired fallback on completion. This experiment leaves static attribution unchanged.

Call hypersabmemory_task_context with adaptive: true and optional focus. Rank captured references by role, path terms and tracked Git changes, inspect a bounded shortlist, and label captured byte freshness. Use ordinary compact restore or task grounded query for detail. Git status is local and restricted to captured paths. There is no history traversal, untracked discovery or repository indexing.

## Separate experience prototype

Save one JSON object at .hypersabmemory/experience/<full-task-id>.json and include it in the existing lease-fenced checkpoint's evidencePaths. The object has version: 1, intent, approach, outcome, applicability, nextAction and sourcePaths. Text fields contain at most 160 characters each. Supply one or two unambiguous current references already captured on the task. An example approach is “Compare raw prefixes”, with outcome “Reported mismatch at a separator boundary”, applicability “Aliases sharing a prefix”, and next action “Check the separator regression”.

The artifact and its support are hash-checked during restore. Keep raw logs, credentials and command arguments out of the author-supplied fields. Promote a reviewed lesson explicitly using hypersabmemory_remember with a scoped statement labeled as reported and current source paths in artifacts. The result is ordinary temporal memory subject to its existing provenance, supersession and forgetting rules.

Existing ledgers need no migration. Stable writers can replace checks without touching the artifact reference. Replacing evidence paths can unlink it. Older readers can see the evidence path and lack the structured view. Invalid, unsupported, stale or ambiguous artifacts withhold the report. Unlink or delete an artifact to stop surfacing it. Unlinked files occupy disk until removed. A separately promoted temporal record has its own forgetting lifecycle.

## Results against npm v1.5.0

The probe ran on Windows x64 and Node 22.14.0 against the installed npm tarball, SHA-256 `02e0509dbfc022adf06d2ae2c7c9326ffb8cc40ddf201fa9b573171e15b20de0`. It used [Pathe at bc7477a](https://github.com/unjs/pathe/tree/bc7477a01f0bd60ada017add8142c9f9d69ccdc5) and [Packaging at d8e3b31](https://github.com/pypa/packaging/tree/d8e3b31b734926ebbcaff654279f6855a73e052f). Candidate stock compact responses matched the published responses on all five cases. Each pair used the same task snapshot and captured references. The stable arm used compact mode; the adaptive arm received the stated focus. Both got a four-reference common reading budget for ranking comparisons.

| Executed scenario | Relevant paths in the first four, stable → adaptive | Evidence text bytes, stable → adaptive | Independent check |
| --- | ---: | ---: | --- |
| Debug alias normalization | 0/2 → 2/2 | 1,948 → 1,292 | Pinned alias cycle becomes a self-reference. The initial exact-alias bug hypothesis was disproved. |
| Resume a partially implemented Python helper | 0/2 → 2/2 | 2,418 → 1,286 | Finished normalization in the disposable draft and ran Packaging's version suite, 18,060 passed, one warning. |
| Review a TypeScript build configuration change | 2/2 → 2/2 | 2,269 → 1,195 | The draft omitted a utility entry while package exports and the utility test still referenced it. |
| Recover an unsuccessful approach | 0/2 → 2/2 | 2,323 → 1,915 | Recovered the reported raw-prefix attempt after the published writer replaced checks. Live separator logic rejected the unrelated alias. |
| Reject stale documentation | 1/1 → 1/1 | 2,374 → 1,216 | Both modes detected the same-length rewrite. |

The fixed probe checks completed 5/5. Both arms can recover the captured paths using full context, and both identified the stale file. First-view non-target paths dropped from 17 to 11. The four-reference budget left six source lookups and one experience artifact read in the stable arm, versus zero in the adaptive arm. This is a lookup proxy. The experiment did not measure autonomous task completion, repeated agent investigations or model input tokens. The cohort is hand-selected with seeded task references and an explicit adaptive focus. It does not establish first-run discovery, a general agent advantage or a patch acceptance rate. No assertion of implementation-to-test coverage follows from a path role.

| Retrieval measurement | Published v1.5.0 | Adaptive |
| --- | ---: | ---: |
| Tool text bytes, median | 2,323 | 1,286 |
| Tool text bytes, total | 11,332 | 6,904 |
| First call p50 / p95 after MCP handshake | 39.93 / 42.59 ms | 200.31 / 259.02 ms |
| Warm p50 / p95 | 15.95 / 19.88 ms | 139.38 / 159.60 ms |
| Local store growth while retrieving | 0 B | 0 B |

There were five first calls and 25 warm calls per arm. Git launch dominates warm overhead on this Windows host. The earlier two-process run measured 203.67 ms adaptive warm p50. One verified process brought a subsequent replay of the same scenarios to 124.35 ms. The expanded draft replay above ran during regression checks and was slower. The experience file occupied 272 B. Incremental task-ledger checkpoint overhead was not isolated from normal ledger writes. The adaptive projection returns at most four sources after inspecting up to six captured references, plus at most two experience support refs. The first response has a 600 estimated-token cap, or an explicit stock-context fallback for an oversized core. The estimate uses the existing character-based compressor.

Full responses and timings are preserved in `scratch/adaptive/results.json`. The previous successful runs are in `two-git-processes.json` and `one-git-process-initial.json` in the same directory. The initial Packaging collection failed because `pretend` was absent. The partial result was retained in `partial-before-python-deps.json`, and the missing test dependency was installed in scratch space. An overlapping package-smoke and suite run had four process/Git-fixture failures, with its log retained as `regression-final.log`.

### Reproduction

Build this worktree with its lockfile. Place the verified published tarball in `scratch/adaptive`, install it under `scratch/adaptive/published`, and check out the pinned repositories in disposable `scratch/adaptive/pathe` and `scratch/adaptive/packaging` directories. This script edits and restores selected files during replay. Put `pretend==1.0.9` in `scratch/adaptive/python-deps` and make pytest available on the Python PATH. Run `node scripts/adaptive-workflow-probe.mjs`. The script writes a new results file and keeps the task ledger and experience fixtures in the disposable checkouts.

Keep adaptive task context opt-in for local pilots. Use it when a seeded task has many competing references or a previous failure worth recovering. Keep the experience document as a separate prototype and require explicit review for promotion. Default enablement needs a broader independently selected cohort and lower Git overhead.

### Local verification

TypeScript build, eight MemoryBench checks, four adaptive tests, packed install and installed MCP smoke passed. The final full suite had 420 passing tests and two failures in legacy child-process tests, one Windows child exit 3221226505 and one MCP connection closure. A five-file rerun passed 35 of 36 with a child exit of the same code in a different concurrency case. The two process-test files then passed in both the stable snapshot and candidate. Logs are retained as regression-serial.log, regression-targeted.log, baseline-process-tests.log and candidate-process-tests.log. There was no single clean final full-suite run.
