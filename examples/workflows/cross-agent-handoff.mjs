/**
 * Runnable example: demonstrates daily single-task and cross-agent engineering
 * workflows (Codex -> Gemini review, lease conflict fail-closed guard, stale source
 * detection, and failed-approach continuation) in an isolated temp workspace.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

function cli(cwd, args, allowFailure = false) {
  try {
    const stdout = execFileSync(process.execPath, [cliEntry, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe'
    });
    return { status: 0, stdout };
  } catch (err) {
    if (!allowFailure) throw err;
    const e = err;
    return { status: e.status ?? 1, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-workflow-example-'));
try {
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'routes.ts'), 'export const pageSize = 25;\n', 'utf8');

  // 1. Codex starts + claims task in 1 step
  const started = JSON.parse(cli(workspace, [
    'task', 'start', 'Fix cursor pagination off-by-one in src/routes.ts',
    '--source', 'src/routes.ts',
    '--accept', 'GET /items preserves last cursor item',
    '--next', 'Run regression test after fixing boundary slice',
    '--agent', 'codex-impl',
    '--json'
  ]).stdout);
  assert.equal(started.ok, true);
  console.log('[1] Started task:', started.shortId, 'owner:', started.task.owner);

  // 2. Concurrent resume by Gemini fails closed while Codex holds the active lease
  const conflict = cli(workspace, [
    'task', 'resume', started.shortId, '--agent', 'gemini-review', '--json'
  ], true);
  assert.notEqual(conflict.status, 0);
  const conflictJson = JSON.parse(conflict.stdout);
  assert.equal(conflictJson.code, 'CLAIM_CONFLICT');
  console.log('[2] Blocked active lease collision safely:', conflictJson.code);

  // 3. Codex records a failed first attempt, then updates and releases cleanly
  cli(workspace, [
    'task', 'checkpoint', started.shortId,
    '--issue', 'Tried offset-1 workaround; broke empty page cursor',
    '--next', 'Use exclusive cursor ID filter instead',
    '--agent', 'codex-impl',
    '--json'
  ]);
  fs.writeFileSync(path.join(workspace, 'src', 'routes.ts'), 'export const pageSize = 50;\n', 'utf8');
  cli(workspace, [
    'task', 'checkpoint', started.shortId,
    '--done', 'Switched to exclusive cursor filter',
    '--decision', 'Filter items strictly after decoded cursor ID',
    '--check', 'vitest 8/8 passed',
    '--source', 'src/routes.ts',
    '--evidence', 'src/routes.ts',
    '--clear-issues',
    '--remember-decisions',
    '--agent', 'codex-impl',
    '--json'
  ]);
  cli(workspace, [
    'task', 'release', started.shortId,
    '--summary', 'Implemented cursor fix; verified unit tests',
    '--next', 'Gemini review diff and complete task',
    '--agent', 'codex-impl',
    '--json'
  ]);
  console.log('[3] Codex checkpointed, persisted decision, and released lease cleanly.');

  // 4. Simulate edit occurring between handoff and review -> freshness warning triggers
  fs.writeFileSync(path.join(workspace, 'src', 'routes.ts'), 'export const pageSize = 100;\n', 'utf8');
  const resumed = JSON.parse(cli(workspace, [
    'task', 'resume', started.shortId, '--agent', 'gemini-review', '--json'
  ]).stdout);
  assert.equal(resumed.task.owner, 'gemini-review');
  assert.ok(resumed.context.warnings.some((w) => w.includes('src/routes.ts: modified')));
  console.log('[4] Gemini resumed and caught stale file warning:', resumed.context.warnings[0]);

  // 5. Re-pin evidence after reviewing modified file and complete task
  const completed = JSON.parse(cli(workspace, [
    'task', 'checkpoint', started.shortId,
    '--source', 'src/routes.ts',
    '--evidence', 'src/routes.ts',
    '--check', 'review + integration checks pass',
    '--complete',
    '--agent', 'gemini-review',
    '--json'
  ]).stdout);
  assert.equal(completed.task.state, 'reported_complete');
  console.log('[5] Gemini verified modified file and closed task cleanly ->', completed.task.state);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
