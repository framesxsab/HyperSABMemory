/**
 * Unified practical workflow demonstration (functional demo — not a productivity benchmark).
 * Demonstrates all 7 stages end-to-end in an isolated temporary git repository:
 *   1. Start an engineering task (atomic createAndClaim)
 *   2. Record relevant evidence and an unsuccessful approach (bounded v2 experience sidecar)
 *   3. Checkpoint and release using structured `--input <file>` (atomic checkpointAndRelease)
 *   4. Resume from another agent
 *   5. Request opt-in adaptive context + experience via MCP task tool
 *   6. Inspect selection reasons and stale-evidence withholding after a file change
 *   7. Complete with agent-reported checks via stdin (`--input -`) and confirm suppression
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskLedger } from '../../dist/memory/taskLedger.js';
import { executeTaskTool } from '../../dist/mcp/taskTools.js';
import { experienceSourceFingerprint } from '../../dist/harness/adaptiveTaskContext.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

function cli(cwd, args, stdin) {
  const stdout = execFileSync(process.execPath, [cliEntry, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    ...(stdin !== undefined ? { input: stdin } : {})
  });
  return JSON.parse(stdout);
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unified-workflow-'));
try {
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'pathGuard.ts'), 'export const check = (p) => p.startsWith("src");\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'src', 'design.md'), '# Path Guard\nDecision: Require path separator boundary.\n', 'utf8');
  execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'demo@example.com'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Demo User'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'ignore' });

  // 1. Start task atomically (createAndClaim -> r1, claimed)
  const started = cli(workspace, [
    'task', 'start', 'Fix path prefix boundary check in src/pathGuard.ts',
    '--acceptance', 'Sibling directory src-backup is rejected cleanly',
    '--source', 'src/pathGuard.ts',
    '--source', 'src/design.md',
    '--agent', 'codex-s1',
    '--json'
  ]);
  assert.equal(started.task.revision, 1);
  console.log('[1] Started atomically:', started.shortId, 'rev:', started.task.revision, 'owner:', started.task.owner);

  // 2. Record relevant evidence and an unsuccessful approach (v2 experience sidecar bound by fingerprint)
  const guardRef = started.task.sourceRefs.find((r) => r.path === 'src/pathGuard.ts');
  const expPath = `.hypersabmemory/experience/${started.task.id}.json`;
  const expAbs = path.join(workspace, expPath);
  fs.mkdirSync(path.dirname(expAbs), { recursive: true });
  fs.writeFileSync(expAbs, JSON.stringify({
    version: 2,
    intent: 'fix_defect',
    approach: 'raw_prefix_match',
    outcome: 'regression_observed',
    applicability: 'overlapping_identifiers',
    nextAction: 'check_boundary',
    sourceFingerprints: [experienceSourceFingerprint(guardRef)]
  }, null, 2), 'utf8');
  console.log('[2] Recorded v2 experience sidecar bound to src/pathGuard.ts fingerprint.');

  // 3. Checkpoint + release atomically using structured JSON file (`--input`)
  const handoffFile = path.join(workspace, '.hypersabmemory', 'handoff.json');
  fs.writeFileSync(handoffFile, JSON.stringify({
    summary: 'Raw startsWith("src") matched sibling src-backup; pinned experience for reviewer',
    decisions: ['Enforce explicit path separator boundary in pathGuard.ts'],
    issues: ['raw_prefix_match allowed src-backup sibling directory'],
    evidence: [expPath, 'src/pathGuard.ts'],
    next: 'Review boundary fix, update pathGuard.ts, and complete with checks',
    rememberDecisions: true,
    release: true
  }, null, 2), 'utf8');
  const handedOff = cli(workspace, [
    'task', 'checkpoint', '--input', '.hypersabmemory/handoff.json', '--agent', 'codex-s1', '--json'
  ]);
  assert.equal(handedOff.released, true);
  assert.equal(handedOff.task.revision, 2);
  console.log('[3] Checkpointed + released atomically -> rev:', handedOff.task.revision, 'state:', handedOff.task.state);

  // 4. Resume from another agent
  const resumed = cli(workspace, ['task', 'resume', '--agent', 'antigravity-s2', '--json']);
  assert.equal(resumed.task.owner, 'antigravity-s2');
  console.log('[4] Resumed as:', resumed.task.owner, 'rev:', resumed.task.revision);

  // 5. Request opt-in adaptive context + experience
  const ledger = new TaskLedger(workspace);
  const adaptiveFresh = JSON.parse(executeTaskTool(workspace, ledger, 'hypersabmemory_task_context', {
    taskId: resumed.task.id,
    adaptive: true,
    includeExperience: true,
    focus: 'fix pathGuard boundary defect'
  }).content[0].text);
  assert.equal(adaptiveFresh.experience.status, 'current');
  assert.equal(adaptiveFresh.experience.attribution, 'agent_reported_unverified');
  console.log('[5] Opt-in adaptive context top source:', adaptiveFresh.sources[0].path, 'reasons:', adaptiveFresh.sources[0].reasons, '| experience:', adaptiveFresh.experience.approach, `(${adaptiveFresh.experience.attribution})`);

  // 6. Edit src/pathGuard.ts -> inspect tracked_change reason and stale-evidence withholding
  fs.writeFileSync(path.join(workspace, 'src', 'pathGuard.ts'), 'export const check = (p) => p === "src" || p.startsWith("src/");\n', 'utf8');
  const adaptiveStale = JSON.parse(executeTaskTool(workspace, ledger, 'hypersabmemory_task_context', {
    taskId: resumed.task.id,
    adaptive: true,
    includeExperience: true,
    focus: 'fix pathGuard boundary defect'
  }).content[0].text);
  const guardView = adaptiveStale.sources.find((s) => s.path === 'src/pathGuard.ts');
  assert.equal(guardView.freshness, 'modified');
  assert.ok(guardView.reasons.includes('tracked_change'));
  assert.equal(adaptiveStale.experience.status, 'stale_or_unavailable');
  console.log('[6] After edit -> freshness:', guardView.freshness, 'reasons:', guardView.reasons, '| experience:', adaptiveStale.experience.status);

  // 7. Re-pin updated evidence and complete via stdin (`--input -`) -> experience suppressed
  const completed = cli(
    workspace,
    ['task', 'checkpoint', '--input', '-', '--agent', 'antigravity-s2', '--json'],
    JSON.stringify({
      summary: 'Implemented path separator boundary check and verified sibling rejection',
      done: ['Updated src/pathGuard.ts with explicit boundary check'],
      sources: ['src/pathGuard.ts'],
      evidence: ['src/pathGuard.ts'],
      checks: ['PASS boundary unit checks (agent-reported)'],
      clearIssues: true,
      complete: true
    })
  );
  assert.equal(completed.task.state, 'reported_complete');
  const afterComplete = JSON.parse(executeTaskTool(workspace, ledger, 'hypersabmemory_task_context', {
    taskId: completed.task.id,
    adaptive: true,
    includeExperience: true,
    focus: 'fix pathGuard boundary defect'
  }).content[0].text);
  assert.equal(afterComplete.experience, undefined);
  console.log('[7] Completed -> state:', completed.task.state, 'rev:', completed.task.revision, '| experience suppressed:', afterComplete.experience === undefined);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
