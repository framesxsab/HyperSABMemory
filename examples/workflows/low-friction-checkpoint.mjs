/**
 * Short deterministic demonstration of the simplified v1.6.0-dev checkpoint workflow:
 * compares multi-flag CLI ergonomics against structured `--input <file|->` handoff and completion.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-low-friction-demo-'));
try {
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'doctor.ts'), 'export const check = 1;\n', 'utf8');

  // 1. Session 1 starts using `--acceptance` alias
  const started = cli(workspace, [
    'task', 'start', 'Add task-ledger check to runDoctor',
    '--acceptance', 'Passes absent, fails corrupt, reports active/expired/stale',
    '--source', 'src/doctor.ts',
    '--agent', 'codex-s1',
    '--json'
  ]);
  assert.equal(started.ok, true);
  console.log('[1] Started:', started.shortId, 'rev:', started.task.revision);

  // 2. Session 1 edits source, writes one local JSON handoff file, and runs 1 concise checkpoint+release command
  fs.writeFileSync(path.join(workspace, 'src', 'doctor.ts'), 'export const check = 2;\n', 'utf8');
  fs.writeFileSync(
    path.join(workspace, '.hypersabmemory', 'handoff.json'),
    JSON.stringify({
      summary: 'Implemented checkTaskLedger in src/doctor.ts; tsc clean',
      done: ['Added checkTaskLedger read-only validation'],
      decisions: ['Use TaskLedger.list() without mutating schema'],
      checks: ['PASS npx tsc --noEmit'],
      sources: ['src/doctor.ts'],
      issues: ['Review legacy partial fixture in doctorVerify.test.ts'],
      next: 'Session 2: review diff, add regression tests, and complete',
      release: true
    }, null, 2),
    'utf8'
  );
  const handedOff = cli(workspace, [
    'task', 'checkpoint', '--input', '.hypersabmemory/handoff.json', '--agent', 'codex-s1', '--json'
  ]);
  assert.equal(handedOff.released, true);
  assert.equal(handedOff.task.state, 'ready');
  console.log('[2] Handed off in 1 concise command -> state:', handedOff.task.state, 'tokens:', handedOff.context.estimatedTokens);

  // 3. Session 2 resumes with compact capsule and completes cleanly via stdin (`--input -`)
  const resumed = cli(workspace, ['task', 'resume', '--agent', 'antigravity-s2', '--json']);
  assert.equal(resumed.task.owner, 'antigravity-s2');
  const completed = cli(
    workspace,
    ['task', 'checkpoint', '--input', '-', '--agent', 'antigravity-s2', '--json'],
    JSON.stringify({
      summary: 'Reviewed diff, added 4 regression tests, verified tsc + vitest',
      done: ['Added tests/doctorTaskLedger.test.ts'],
      evidence: ['src/doctor.ts'],
      checks: ['PASS npx tsc --noEmit', 'PASS vitest 20/20'],
      clearIssues: true,
      complete: true
    })
  );
  assert.equal(completed.task.state, 'reported_complete');
  assert.equal(completed.released, true);
  console.log('[3] Completed via stdin in 1 concise command -> state:', completed.task.state, 'rev:', completed.task.revision);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
