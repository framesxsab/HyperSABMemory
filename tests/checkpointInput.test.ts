import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import {
  applyStructuredCheckpoint,
  decodeCheckpointBytes,
  MAX_CHECKPOINT_INPUT_BYTES,
  parseCheckpointInput,
  readCheckpointInput
} from '../src/cli/checkpointInput.js';
import { listTasks, resumeTask, showTask, startTask, TaskWorkflowError } from '../src/cli/taskWorkflow.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];
function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cp-input-'));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('structured checkpoint input & low-friction lifecycle ergonomics', () => {
  it('validates schema strictly: rejects unknown fields, non-objects, bad types, and oversized input', () => {
    expect(() => parseCheckpointInput('[]')).toThrowError(/JSON object/);
    expect(() => parseCheckpointInput('{broken')).toThrowError(/not valid JSON/);

    let unknownErr: unknown;
    try {
      parseCheckpointInput(JSON.stringify({ summary: 'ok', exec: 'rm -rf /', extraFlag: true }));
    } catch (err) {
      unknownErr = err;
    }
    expect(unknownErr).toBeInstanceOf(TaskWorkflowError);
    expect((unknownErr as TaskWorkflowError).code).toBe('INVALID_INPUT');
    expect((unknownErr as TaskWorkflowError).details.unknownFields).toEqual(['exec', 'extraFlag']);

    expect(() => parseCheckpointInput(JSON.stringify({ revision: 0 }))).toThrowError(/positive integer/);
    expect(() => parseCheckpointInput(JSON.stringify({ state: 'unknown' }))).toThrowError(/state/);
    expect(() => parseCheckpointInput(JSON.stringify({ done: [''] }))).toThrowError(/non-empty string/);
    expect(() => parseCheckpointInput(JSON.stringify({ complete: 'yes' }))).toThrowError(/true or false/);

    // UTF-8 BOM and UTF-16LE BOM (Windows PowerShell Out-File default) decode cleanly
    const json = '{"summary":"bom-ok"}';
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(json, 'utf8')]);
    expect(parseCheckpointInput(decodeCheckpointBytes(utf8Bom)).input.summary).toBe('bom-ok');
    const utf16LeBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')]);
    expect(parseCheckpointInput(decodeCheckpointBytes(utf16LeBom)).input.summary).toBe('bom-ok');

    // Stdin reader enforces 64 KiB cap
    const ws = makeWorkspace();
    expect(() =>
      readCheckpointInput(ws, '-', { readStdin: () => Buffer.alloc(MAX_CHECKPOINT_INPUT_BYTES + 1, 0x20) })
    ).toThrowError(/exceeds/);
  });

  it('enforces workspace containment and rejects escaping paths, directories, and symlinks', () => {
    const ws = makeWorkspace();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cp-outside-'));
    tempDirs.push(outsideDir);
    const outsideFile = path.join(outsideDir, 'escape.json');
    fs.writeFileSync(outsideFile, '{"summary":"escaped"}', 'utf8');

    // Relative traversal and absolute external path fail closed
    for (const bad of ['../outside.json', outsideFile, 'src']) {
      let err: unknown;
      try {
        readCheckpointInput(ws, bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(TaskWorkflowError);
      expect((err as TaskWorkflowError).code).toBe('INPUT_PATH_ESCAPES');
    }

    // Missing file inside workspace reports INPUT_NOT_FOUND
    let missingErr: unknown;
    try {
      readCheckpointInput(ws, 'missing.json');
    } catch (e) {
      missingErr = e;
    }
    expect((missingErr as TaskWorkflowError).code).toBe('INPUT_NOT_FOUND');

    // Symlink inside workspace pointing outside fails closed (skip if Windows symlink privilege unavailable)
    const linkPath = path.join(ws, 'link.json');
    let linkCreated = false;
    try {
      fs.symlinkSync(outsideFile, linkPath, 'file');
      linkCreated = true;
    } catch {
      linkCreated = false;
    }
    if (linkCreated) {
      let linkErr: unknown;
      try {
        readCheckpointInput(ws, 'link.json');
      } catch (e) {
        linkErr = e;
      }
      expect((linkErr as TaskWorkflowError).code).toBe('INPUT_PATH_ESCAPES');
    }
  });

  it('preserves revision/lease fencing, stale-ref guards, honest provenance, and partial-release recovery', () => {
    const ws = makeWorkspace();
    fs.writeFileSync(path.join(ws, 'src', 'other.ts'), 'export const o = 1;\n', 'utf8');
    const started = startTask(ws, {
      goal: 'Structured checkpoint safety',
      sourcePaths: ['src/app.ts'],
      agent: 'codex-1'
    });

    // Conflicting flag vs JSON agent fails closed
    const badConflict = parseCheckpointInput(JSON.stringify({ agent: 'codex-1', summary: 'x' }));
    expect(() =>
      applyStructuredCheckpoint(ws, badConflict, { selector: started.shortId, agent: 'other-agent' })
    ).toThrowError(/differs between command-line flag/);

    // Wrong lease owner fails closed
    const hijack = parseCheckpointInput(JSON.stringify({ agent: 'intruder', summary: 'hijack' }));
    expect(() => applyStructuredCheckpoint(ws, hijack, { selector: started.shortId })).toThrowError(/current task owner/i);

    // Stale revision fails closed
    const staleRev = parseCheckpointInput(JSON.stringify({ revision: 99, summary: 'old rev' }));
    expect(() =>
      applyStructuredCheckpoint(ws, staleRev, { selector: started.shortId, agent: 'codex-1', sessionId: started.sessionId })
    ).toThrowError(/revision changed/i);

    // Stale source silent-refresh guard still fires via structured input
    fs.writeFileSync(path.join(ws, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    const staleAppend = parseCheckpointInput(JSON.stringify({ sources: ['src/other.ts'] }));
    let staleErr: unknown;
    try {
      applyStructuredCheckpoint(ws, staleAppend, { selector: started.shortId, agent: 'codex-1', sessionId: started.sessionId });
    } catch (e) {
      staleErr = e;
    }
    expect((staleErr as TaskWorkflowError).code).toBe('STALE_REF_REFRESH_BLOCKED');

    // Explicit source refresh + explicit decision promotion + release in one call
    const handoff = parseCheckpointInput(JSON.stringify({
      summary: 'Phase 1 done',
      done: ['Updated app.ts'],
      decisions: ['Keep parser data-only'],
      sources: ['src/app.ts'],
      rememberDecisions: true,
      next: 'Session 2 review and finish',
      release: true
    }));
    const applied = applyStructuredCheckpoint(ws, handoff, { selector: started.shortId, agent: 'codex-1', sessionId: started.sessionId });
    expect(applied.released).toBe(true);
    expect(applied.task.state).toBe('ready');
    expect(applied.task.owner).toBeUndefined();
    // Single-mutation checkpointAndRelease bumps revision once (r1 -> r2)
    expect(applied.task.revision).toBe(2);
    // Honest provenance: current hashes still stay reported_unverified, never verified
    expect(applied.context.decisionsStatus).toBe('reported_unverified');
    const rec = new TemporalMemoryEngine(ws).getActive().find((m) => m.content === 'Keep parser data-only');
    expect(rec?.tags).toContain('agent-reported');
    expect(rec?.tags).toContain('agent:codex-1');
    expect(rec?.intent).toContain('reported_unverified');

    // Partial decision-promotion failure still reports persisted revision cleanly after atomic release
    const resumed = resumeTask(ws, started.shortId, { agent: 'gemini-2' });
    const rememberSpy = vi.spyOn(TemporalMemoryEngine.prototype, 'remember').mockImplementationOnce(() => {
      throw new Error('Simulated memory store disk full');
    });
    try {
      let partialErr: unknown;
      try {
        applyStructuredCheckpoint(
          ws,
          parseCheckpointInput(JSON.stringify({
            summary: 'Saved before memory fail',
            decisions: ['Decision not persisted in memory'],
            rememberDecisions: true,
            release: true
          })),
          { selector: started.shortId, agent: 'gemini-2', sessionId: resumed.sessionId }
        );
      } catch (e) {
        partialErr = e;
      }
      expect(partialErr).toBeInstanceOf(TaskWorkflowError);
      expect((partialErr as TaskWorkflowError).code).toBe('PARTIAL_DECISION_PROMOTION');
      expect((partialErr as TaskWorkflowError).details.persistedRevision).toBe(4);
      expect(showTask(ws, started.shortId).task.state).toBe('ready');
    } finally {
      rememberSpy.mockRestore();
    }
  });

  it('prevents silent duplicate task starts unless --allow-duplicate is explicit', () => {
    const ws = makeWorkspace();
    const first = startTask(ws, { goal: 'Fix   login   timeout', agent: 'codex-1' });

    let dupErr: unknown;
    try {
      startTask(ws, { goal: 'fix login timeout', agent: 'codex-2' });
    } catch (e) {
      dupErr = e;
    }
    expect(dupErr).toBeInstanceOf(TaskWorkflowError);
    expect((dupErr as TaskWorkflowError).code).toBe('DUPLICATE_TASK');
    expect((dupErr as TaskWorkflowError).details.shortId).toBe(first.shortId);
    expect(listTasks(ws)).toHaveLength(1);

    // Explicit opt-in still permits creating a second task
    const second = startTask(ws, { goal: 'fix login timeout', agent: 'codex-2', allowDuplicate: true });
    expect(second.task.id).not.toBe(first.task.id);
    expect(listTasks(ws)).toHaveLength(2);
  });

  it('supports CLI --acceptance alias, --input <file>, --input - stdin, and rejects mixed content flags', () => {
    const ws = makeWorkspace();
    const runCli = (args: string[], input?: string) =>
      execFileSync(process.execPath, [cliEntry, ...args], {
        cwd: ws,
        encoding: 'utf8',
        stdio: 'pipe',
        ...(input !== undefined ? { input } : {})
      });

    // --acceptance alias works identically to --accept
    const started = JSON.parse(runCli([
      'task', 'start', 'CLI structured input check',
      '--acceptance', 'All structured tests pass',
      '--source', 'src/app.ts',
      '--agent', 'codex-cli',
      '--json'
    ])) as { ok: boolean; shortId: string; sessionId: string; task: { acceptanceCriteria: string[]; revision: number } };
    expect(started.ok).toBe(true);
    expect(started.task.acceptanceCriteria).toEqual(['All structured tests pass']);

    // Duplicate start via CLI fails closed with DUPLICATE_TASK and structured details.recovery
    let dupStdout = '';
    try {
      runCli(['task', 'start', 'CLI structured input check', '--agent', 'codex-cli', '--json']);
    } catch (err) {
      dupStdout = String((err as { stdout?: unknown }).stdout ?? '');
    }
    const dupJson = JSON.parse(dupStdout) as { ok: boolean; code: string; details?: { recovery?: string } };
    expect(dupJson.ok).toBe(false);
    expect(dupJson.code).toBe('DUPLICATE_TASK');
    expect(dupJson.details?.recovery).toContain(started.shortId);

    // Workspace-local JSON file checkpoint + release
    fs.mkdirSync(path.join(ws, '.hypersabmemory'), { recursive: true });
    fs.writeFileSync(
      path.join(ws, '.hypersabmemory', 'handoff.json'),
      JSON.stringify({
        summary: 'Implemented fix',
        done: ['Patched src/app.ts'],
        next: 'Reviewer complete via stdin',
        release: true
      }),
      'utf8'
    );
    const cpFile = JSON.parse(runCli([
      'task', 'checkpoint', started.shortId,
      '--input', '.hypersabmemory/handoff.json',
      '--agent', 'codex-cli',
      '--session', started.sessionId,
      '--json'
    ])) as { ok: boolean; released: boolean; task: { state: string } };
    expect(cpFile.ok).toBe(true);
    expect(cpFile.released).toBe(true);
    expect(cpFile.task.state).toBe('ready');

    // Mixing --input with content flags fails closed
    expect(() =>
      runCli(['task', 'checkpoint', started.shortId, '--input', '.hypersabmemory/handoff.json', '--summary', 'mixed', '--agent', 'codex-cli', '--json'])
    ).toThrow();

    // Reviewer resumes and completes cleanly via stdin (`--input -`)
    const res2 = JSON.parse(runCli(['task', 'resume', started.shortId, '--agent', 'gemini-cli', '--json'])) as { sessionId: string };
    const cpStdin = JSON.parse(runCli(
      ['task', 'checkpoint', started.shortId, '--input', '-', '--agent', 'gemini-cli', '--session', res2.sessionId, '--json'],
      JSON.stringify({
        summary: 'Reviewed and verified',
        evidence: ['src/app.ts'],
        checks: ['PASS vitest'],
        complete: true
      })
    )) as { ok: boolean; released: boolean; task: { state: string } };
    expect(cpStdin.ok).toBe(true);
    expect(cpStdin.released).toBe(true);
    expect(cpStdin.task.state).toBe('reported_complete');
    expect(showTask(ws, started.shortId).task.state).toBe('reported_complete');
  }, 30_000);
});
