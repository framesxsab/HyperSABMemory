# Adaptive intelligence integration handoff

The accepted experiment is `d305ef5c8728cc3cd4bf7f4760c08de7051d8be2`. Its report, five-case script and raw replay remain intact. The raw replay SHA-256 is `193738a89d6e71115277fd10c6237f71e68e1df9cc01b38d9c3c8bdd1f0d6a97`. Reproduce that experiment from the accepted commit because its experience format predates this revision.

## Windows retrieval profile

The accepted implementation already collected tracked changes with one path-limited Git status call. The optimized implementation keeps that one-call bound, resolves and verifies the worktree on every request, and uses the contained native Git for Windows executable when the first applicable PATH installation has that peer. Other installations use the normal launcher. Source freshness still hashes current file bytes. No Git status, source bytes, ownership, or lease state is cached across requests.

Same-session interleaved profiling on Windows x64, Node 22.14.0, with 32 stage samples per implementation. Values are milliseconds and independently computed percentiles.

| Stage | Accepted p50 / p95 | Optimized p50 / p95 |
| --- | ---: | ---: |
| Candidate collection | 0.040 / 0.272 | 0.038 / 0.140 |
| Git setup and verified worktree resolution | 2.679 / 3.614 | 2.438 / 4.195 |
| One Git status call, including launch and parsing input | 86.481 / 104.657 | 66.627 / 74.491 |
| Intent and path ranking | 0.189 / 0.383 | 0.196 / 0.709 |
| Freshness verification | 4.367 / 6.838 | 4.259 / 6.206 |
| SHA-256 within freshness verification | 0.297 / 0.368 | 0.282 / 0.398 |
| Budget checks and reserialization | 0.039 / 0.082 | 0.037 / 0.067 |
| Final projection JSON serialization | 0.009 / 0.022 | 0.009 / 0.025 |
| Total local projection | 94.030 / 113.519 | 74.857 / 83.480 |

The separate 12-sample launch proxy (`git --version`) was 70.65 / 81.86 ms for the launcher and 50.22 / 56.23 ms for the native peer. This includes startup and version handling. It does not isolate startup inside the status process. Process launch dominates, while ranking and serialization are already below 1 ms at p95.

Over the actual MCP tool, first-call latency after handshake was 145.06 / 167.87 ms and warm latency was 90.59 / 104.06 ms. The cold target was achieved, and the warm p95 missed by 4.06 ms. There were four cold and 24 warm requests. The first profile hit the normal launcher because PATH contained an empty entry ahead of Git. Its warm p95 was 123.26 ms and the raw output is retained. The corrected selection skips empty entries when there is no current-directory Git, while other ambiguous lookup cases still use Windows resolution.

Final instrumented results are in `scratch/adaptive/readiness/run-K5mkxw/results.json`. The first profile is in `scratch/adaptive/readiness/run-1lKSWa/results.json`. Run `node scripts/adaptive-readiness-probe.mjs` after building and preparing the same published tarball and pinned repos used by the earlier replay. It creates a new result directory and two disposable checkouts. It never rewrites the original replay.

## Bounded ranking ablation

The four cases use the prior pinned Pathe and Packaging repositories with different engineering questions. All arms have the same sorted candidate pool and task-goal wording. The lexical and adaptive arms receive the identical explicit focus and project first-four references after freshness handling. The lexical arm uses unique path-token overlap with the same deterministic tie break. Published v1.5.0 uses ordinary compact restore and has no focus-ranking input.

| Scenario | Published 1.5.0 | Path only | Adaptive |
| --- | ---: | ---: | ---: |
| Pathe glob semantics | 1/2 | 2/2 | 2/2 |
| Pathe build wiring | 1/2 | 1/2 | 1/2 |
| Packaging requirement parser | 0/2 | 2/2 | 2/2 |
| Packaging tracked implementation change | 1/2 | 1/2 | 2/2 |
| Total | 3/8 | 6/8 | 7/8 |

Most observed improvement came from explicit focus and the seeded paths. The incremental adaptive hit came from the tracked change to `markers.py`. Every arm missed `vite.config.ts` in the first four for the build question. This measures retrieval in selected fixtures. Agent completion, token use and generalization remain unmeasured. The path-only arm did not spawn Git; the observed incremental hit has a measured process cost.

## Sidecar lifecycle

Opt in explicitly with `{ adaptive: true, includeExperience: true }` on the existing task context MCP tool. The sidecar remains `.hypersabmemory/experience/<full-task-id>.json`, captured through existing checkpoint evidence paths. Version 2 accepts five closed-vocabulary codes and one or two `sourceFingerprints` produced by `experienceSourceFingerprint(TaskSource)`. A fingerprint binds the canonical task path and captured SHA-256. Same-byte replacements at another path, conflicting captures, stale bytes, unsupported versions, missing files, escaping paths and oversized artifacts withhold the report. Reads are limited to 4 KiB plus one overflow byte, including during capture by this build.

The supported payload has no field for a raw command, log, credential, free-text explanation, or filename. The prototype supplies no automatic disk writer. A manual filesystem edit can still put arbitrary bytes on disk, and older writers can hash artifacts under their original limits. Such writes are outside the format guarantee. Version 1 artifacts remain available as historical files, and this build withholds their contents. Both a current artifact and current support are required, and the result is always `agent_reported_unverified`.

Using the published package as the writer verified that replacing checks preserves the sidecar reference, while replacing evidence paths without it unlinks the report and leaves the file on disk. An explicit checkpoint with the new artifact hash replaces the report, and task completion suppresses it even with the reference retained. Existing temporal memory controls any lesson explicitly promoted by an agent. Forgetting removes its active projection. Independently checkpointed attempts can still appear as unverified reports until unlinked, replaced, or completed. There is no second database and no task schema change.

## Core workflow integration

`createAndClaim` and `checkpointAndRelease` share the existing mutation, revision, ownership, lease-generation and validation code. Create-and-claim starts with revision 1 and generation 1. Checkpoint-and-release increments the revision once, clears ownership, converts claimed to ready and preserves blocked or reported-complete state. It uses one JSON replacement under the SQLite writer lock. If the coordinator commit fails after replacement, `TASK_COMMIT_UNCERTAIN` carries the task ID and persisted revision. Reread the authoritative JSON before retrying. JSON and SQLite do not form a distributed transaction.

`RestoreTaskContextOptions` matches the workflow contract's optional fields. The existing two-argument call, callback third argument and ordinary options restore keep deterministic stock output. `adaptiveContext: true` returns the adaptive projection, using mode, agent role and captured focus paths as ranking signals, and preserves the content callback. This overload does not opt into experience. No CLI flags or structured checkpoint input fields are required.

Apply the atomic commit first and update workflow callers in a separate change. The integration points are `src/cli/taskWorkflow.ts` and `src/cli/checkpointInput.ts`. Keep the existing duplicate-goal, ownership, source-refresh and uncertain-commit handling. Then apply the accepted adaptive baseline d305ef5 before the optimization commit. Opt in from a workflow after reviewing the cost. Against workflow baseline `04e48f4bb55ced3040dc14dfc7a8ec6d964b4a60`, there are zero overlapping changed paths from the shared stable commit. Workflow caller changes remain Gemini-owned.

## Verification and original failures

The final Windows run of node node_modules/vitest/vitest.mjs run --dir tests --maxWorkers=1 passed 428 tests in 54 files in 236.86 seconds. Typecheck, build, 28 focused tests, eight candidate-only MemoryBench tests and packed install/MCP smoke passed. Packed smoke first exposed a retrieval tie caused by the new TaskLedger declarations. The original claim method now precedes new helpers in tied lexical results, and the original assertion passed on rerun with its cap and checks intact.

The original 420/422 log is retained in scratch/adaptive/regression-serial.log. Its process failures were a Windows child exit 3221226505 (0xC0000409) and an MCP child connection closure. Both original tests passed on each of three targeted sequential replays of the accepted snapshot. The earlier symptoms remain intermittent, and the termination causes remain unconfirmed. Replay logs are in scratch/adaptive/readiness/accepted-process-replay-{1,2,3}.log. The first packed-smoke failure is retained as packed-smoke-final.log, with the passing result in packed-smoke-rerun.log.

A disposable archive of Gemini's exact 04e48f4 workflow baseline composed with the local core sources typechecked and passed all 40 focused workflow, structured checkpoint, ledger and adaptive tests. This used existing workflow callers and their stock behavior. The stable, accepted and Gemini worktrees stayed intact.
