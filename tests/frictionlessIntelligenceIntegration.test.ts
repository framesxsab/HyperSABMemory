import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { experienceSourceFingerprint } from '../src/harness/adaptiveTaskContext.js';
import { applyStructuredCheckpoint } from '../src/cli/checkpointInput.js';
import { resumeTask, showTask } from '../src/cli/taskWorkflow.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-fi-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('frictionless intelligence integration', () => {
  it('supports CLI show/resume with --selection lightweight|git, preserves defaults, and fails closed before lease mutation', () => {
    const root = makeWorkspace();
    mkdirSync(join(root, 'packages', 'core', 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"name":"demo","exports":{"./api":"./packages/core/src/index.ts"}}\n');
    writeFileSync(join(root, 'packages', 'core', 'src', 'index.ts'), 'export const api = 1;\n');
    writeFileSync(join(root, 'packages', 'core', 'src', 'handler.ts'), 'export function handle() { return 1; }\n');
    writeFileSync(join(root, 'packages', 'core', 'src', 'handler.test.ts'), 'it("works", () => {});\n');

    const ledger = new TaskLedger(root);
    const created = ledger.createAndClaim({
      goal: 'Verify public API exports and handler config',
      nextAction: 'Check package.json exports and index.ts entry point',
      agentId: 'agent-a',
      acceptanceCriteria: ['Entry point and config checked'],
      sourceRefs: [
        'package.json',
        'packages/core/src/index.ts',
        'packages/core/src/handler.ts',
        'packages/core/src/handler.test.ts'
      ]
    });

    const expPath = `.hypersabmemory/experience/${created.id}.json`;
    mkdirSync(join(root, '.hypersabmemory', 'experience'), { recursive: true });
    writeFileSync(join(root, expPath), JSON.stringify({
      version: 2,
      intent: 'fix_defect',
      approach: 'raw_prefix_match',
      outcome: 'regression_observed',
      applicability: 'overlapping_identifiers',
      nextAction: 'check_boundary',
      sourceFingerprints: [experienceSourceFingerprint(created.sourceRefs[1])]
    }));

    const released = ledger.checkpointAndRelease({
      taskId: created.id,
      agentId: 'agent-a',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      summary: 'Pinned entry point and configuration',
      evidencePaths: [expPath]
    });
    expect(released.state).toBe('ready');
    expect(released.revision).toBe(2);

    // 1. Default showTask (no adaptive) stays compact/standard
    const defaultShow = showTask(root, created.id);
    expect(defaultShow.adaptive).toBeUndefined();
    expect(defaultShow.context.estimatedTokens).toBeLessThanOrEqual(600);

    // 2. Legacy adaptive without selection preserves legacy shape
    const legacyShow = showTask(root, created.id, { adaptive: true, focus: 'public API' });
    expect(legacyShow.adaptive).toMatchObject({ adaptive: true, git: { status: 'unavailable' } });
    expect(legacyShow.adaptive).not.toHaveProperty('selection');

    // 3. Explicit lightweight & git selection modes with focus + includeExperience
    for (const selection of ['lightweight', 'git'] as const) {
      const shown = showTask(root, created.id, {
        adaptive: true,
        selection,
        focus: 'package.json index.ts entry point',
        includeExperience: true
      });
      expect(shown.adaptive).toMatchObject({
        adaptive: true,
        selection,
        experience: { status: 'current', attribution: 'agent_reported_unverified' }
      });
      const rankedPaths = (shown.adaptive?.sources as Array<{ path: string }>).map(s => s.path);
      const sourceRoot = typeof shown.adaptive?.sourceRoot === 'string' ? shown.adaptive.sourceRoot : '';
      const resolvedPaths = rankedPaths.map(p => (sourceRoot && p.startsWith('./') ? `${sourceRoot}${p.slice(2)}` : p));
      expect(resolvedPaths).toContain('packages/core/src/index.ts');
      expect(resolvedPaths).toContain('package.json');
    }

    // 4. Invalid selection on resumeTask fails closed BEFORE acquiring a lease
    expect(() => resumeTask(root, created.id, {
      agent: 'agent-b',
      adaptive: false,
      selection: 'lightweight'
    })).toThrow(/--selection requires --adaptive/);
    expect(() => resumeTask(root, created.id, {
      agent: 'agent-b',
      adaptive: true,
      selection: 'invalid' as 'lightweight'
    })).toThrow(/--selection must be/);
    const afterInvalid = ledger.get(created.id)!;
    expect(afterInvalid.state).toBe('ready');
    expect(afterInvalid.owner).toBeUndefined();
    expect(afterInvalid.revision).toBe(2);

    // 5. Valid resumeTask with --adaptive --selection git acquires lease and returns ranked view
    const resumed = resumeTask(root, created.id, {
      agent: 'agent-b',
      adaptive: true,
      selection: 'git',
      focus: 'handler',
      includeExperience: true
    });
    expect(resumed.action).toBe('acquired');
    expect(resumed.task.owner).toBe('agent-b');
    expect(resumed.task.revision).toBe(3);
    expect(resumed.adaptive).toMatchObject({ selection: 'git', adaptive: true });

    // 6. Structured checkpoint with release: true preserves ownership + revision fencing
    const structured = applyStructuredCheckpoint(root, {
      summary: 'Verified entry point and handler',
      nextAction: 'Complete task',
      checks: ['PASS entry point check'],
      evidence: ['packages/core/src/index.ts'],
      release: true
    }, { selector: created.id, agent: 'agent-b', sessionId: resumed.sessionId, revision: 3 });
    expect(structured.task.state).toBe('ready');
    expect(structured.task.owner).toBeUndefined();
    expect(structured.task.revision).toBe(4);
  });

  it('renders sourceRoot aliases, warnings, uncheckedSources, and followUp in CLI output and omits experience on completion', () => {
    const root = makeWorkspace('hm-fi-cli-');
    const cli = resolve('dist/cli/index.js');
    mkdirSync(join(root, 'packages', 'deep', 'module', 'sub'), { recursive: true });
    const sourcePaths: string[] = [];
    for (let i = 1; i <= 14; i++) {
      const rel = `packages/deep/module/sub/file_${String(i).padStart(2, '0')}.ts`;
      writeFileSync(join(root, rel), `export const v${i} = ${i};\n`);
      sourcePaths.push(rel);
    }

    const ledger = new TaskLedger(root);
    const created = executeTaskTool(root, ledger, 'hypersabmemory_task_create', {
      goal: 'Investigate deep module files',
      acceptanceCriteria: ['Inspect ranked deep module files'],
      sourceRefs: sourcePaths,
      nextAction: 'Check file_01.ts and file_02.ts',
      agentId: 'cli-agent',
      rejectDuplicateGoal: true
    });
    const createdPayload = created!.structuredContent as { taskId: string; revision: number; leaseGeneration: number };

    // Modify file_01.ts so it triggers a freshness warning
    writeFileSync(join(root, sourcePaths[0]), 'export const v1 = 999;\n');

    const output = execFileSync(
      process.execPath,
      [cli, 'task', 'show', createdPayload.taskId, '--adaptive', '--selection', 'lightweight', '--focus', 'file_02'],
      { cwd: root, encoding: 'utf8', windowsHide: true }
    );
    expect(output).toContain('Selection: lightweight');
    expect(output).toContain('Source root: packages/deep/module/sub/');
    expect(output).toContain('(alias: ./');
    expect(output).toContain('Adaptive freshness warnings:');
    expect(output).toContain('packages/deep/module/sub/file_01.ts [modified]');
    expect(output).toContain('Unchecked sources: 2');
    expect(output).toContain('Recommended follow-up (advisory): compact');

    // Complete task and verify experience boundary: completed tasks omit experience sidecar
    const expPath = `.hypersabmemory/experience/${createdPayload.taskId}.json`;
    mkdirSync(join(root, '.hypersabmemory', 'experience'), { recursive: true });
    writeFileSync(join(root, expPath), JSON.stringify({
      version: 2,
      intent: 'fix_defect',
      approach: 'raw_prefix_match',
      outcome: 'regression_observed',
      applicability: 'overlapping_identifiers',
      nextAction: 'check_boundary',
      sourceFingerprints: [experienceSourceFingerprint(ledger.get(createdPayload.taskId)!.sourceRefs[1])]
    }));

    const completed = executeTaskTool(root, ledger, 'hypersabmemory_task_checkpoint', {
      taskId: createdPayload.taskId,
      agentId: 'cli-agent',
      expectedRevision: createdPayload.revision,
      leaseGeneration: createdPayload.leaseGeneration,
      state: 'reported_complete',
      evidencePaths: [sourcePaths[1], expPath],
      checks: ['PASS verified']
    });
    expect(completed!.isError).not.toBe(true);

    const completedCtx = executeTaskTool(root, ledger, 'hypersabmemory_task_context', {
      taskId: createdPayload.taskId,
      adaptive: true,
      selection: 'lightweight',
      includeExperience: true
    });
    expect(completedCtx!.isError).not.toBe(true);
    expect(completedCtx!.structuredContent).not.toHaveProperty('experience');
  }, 30_000);
});
