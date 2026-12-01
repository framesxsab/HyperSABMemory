# Intent-aware context selection and integration contract

This work starts at the accepted integrated commit `371dbd9ca12a32f031d238e6348a089b9c59c137`. The archived Click arms each passed 221 focused tests. In Antigravity's archived comparison, compact restore held eight references at 593 estimated tokens and took 23.18 ms. The old adaptive view took 225.52 ms and omitted the authoritative regression file. Its path matches gave the shared Click directory too much weight. The archived numbers describe that pilot. The measurements below are a fresh local comparison on the archived task state.

## Opt-in core interface

Call `restoreTaskContext(workspaceDir, task, options)` with `adaptiveContext: true` and `selection: 'lightweight'` or `selection: 'git'`. Optional `focus`, `focusPaths`, `mode`, `agentRole` and `onContent` work through the existing options overload. Omit `adaptiveContext` to keep the stock restore and its full capsule. Existing callers using `adaptiveContext: true` alone retain Git-aware execution and the legacy response shape, with the improved ranker. This change is core-only. No CLI, MCP, discovery, onboarding or storage changes are required.

The ranker takes the union of task goal, next action and focus terms. Next action and focus terms get twice the weight of goal-only terms. Repeated terms take their highest applicable weight. Candidate frequency downweights common words and removes dominant directory-only matches. Exact captured paths and a captured path named in recorded progress contribute direct path signals. Matching test and implementation stems provide ranking hints. A public export or entry-point request can lift a genuine barrel candidate, and configuration and architectural requests retain their own role signals. Ties preserve capture order. These signals rank paths. They do not verify correctness, test execution or a dependency relationship.

Both explicit selection modes hash-check up to twelve captured paths and return up to four current references. The lightweight mode skips the Git probe. The Git mode reuses the bounded tracked-change probe. Captures with conflicting hashes surface as warnings. Unknown freshness beyond the check limit is explicit through `uncheckedSources`. Warnings keep full workspace-relative paths. The projection retains goal, acceptance, constraints, next action, unresolved issues, blockers and reported decisions ahead of optional evidence. Stock restore holds the full progress narrative and checks.

Use compact JSON to keep the 600 estimated-token bound. `sourceRoot` appears only when a shared prefix saves serialized space. If it appears, resolve a selected path beginning with `./` by concatenating `sourceRoot` and the remainder. Unmarked paths are already workspace-relative. The capture hash stays full length and the response keeps agent-reported provenance. If essential state or warnings exceed the budget, the status `use_standard_context_for_full_task` requests stock restore and reports warning and unchecked counts. Lease acquisition and writes remain owned by the existing task lifecycle.

`followUp` is advisory. `compact` covers source warnings, unchecked paths, an unrepresented requested role or absent ranking signals. `git` is possible in the lightweight view when weak paths tie at the cutoff during a change review. `none` means the selector found no condition requiring another request. `more` still signals available omitted references or a recommendation. The selector performs no automatic escalation.

## Archived replay and holdout

The Click checkout at `8abb77a8432e03ed14a95f972b44f905279415a7` was reconstructed with Antigravity's B1 patch. All eight captured hashes matched the archive. The UFO and Packaging holdouts are pinned at `7959de5b49f52e7eb2919a33a9bfe30911e05712` and `d8e3b31b734926ebbcaff654279f6855a73e052f`. They use investigator-selected references and expected paths. All three modes received the same candidates per case. The Click query included broad explicit project focus to stress the previous overwrite behavior.

Each result shows hits in the first four visible paths, presentation bytes, and warm p50/p95 milliseconds. Stock compact still exposes all captured sources in its full capsule. Byte counts use capsule text plus warnings for stock, and compact JSON for the two projections. Each mode has eight calls per case with interleaved order. Warm metrics use seven samples. These are local core calls on Windows and Node 22.14.0.

| Snapshot | Stock compact | Lightweight | Git-aware |
| --- | --- | --- | --- |
| Click | 2/2 · 2,370 B · 6.34/9.55 ms | 2/2 · 2,182 B · 8.88/21.79 ms | 2/2 · 2,245 B · 84.48/89.02 ms |
| UFO public wiring | 0/4 · 515 B · 5.46/7.81 ms | 3/4 · 1,184 B · 5.66/5.86 ms | 3/4 · 1,230 B · 81.22/85.33 ms |
| Packaging specifiers | 0/2 · 566 B · 5.88/7.61 ms | 2/2 · 1,221 B · 7.02/10.48 ms | 2/2 · 1,267 B · 81.49/131.80 ms |

Click keeps the implementation and regression in both ranked views. Lightweight puts the unfinished test first. Git puts the changed implementation first, with equal first-four coverage. The lightweight projection uses 546 estimated tokens versus stock's 593. The UFO barrel and regression are recovered, but both ranked modes miss `package.json` in the first four and recommend compact. Both ranked modes also return larger presentations than stock on the shorter holdouts. Git offered no additional target hit across these cases.

The initial replay remains in `scratch/intent/run-tK9tQS/results.json`. That version used 591 estimated tokens for the lightweight Click projection and recommended Git on a lower-priority tie after selecting both target paths. The final replay is in `scratch/intent/run-AensFJ/results.json`. Run `node scripts/intent-context-probe.mjs` after building and preparing the three pinned workspaces under `scratch/intent`, with the archived Click tasks, comparison JSON and B1 patch. The probe checks the pins and captured hashes before sampling.

TypeScript build and 51 focused tests passed across intent selection, legacy adaptive behavior, task answers, integrated workflow, task ledger, and MemoryBench. The corpus is small and the holdouts use existing file references. Live agent outcomes and broader rank quality remain unmeasured. Keep stock compact as the default, adopt lightweight only through the core opt-in, and let the user or client explicitly request Git.
