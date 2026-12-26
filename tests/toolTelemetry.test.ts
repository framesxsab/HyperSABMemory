import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RelayTrace, summarizeToolTelemetry } from '../src/eval/relayCodex.js';

describe('Phase 1H.1 sanitized per-tool telemetry', () => {
  it('tracks result byte sizes, file-read counts, and repeated reads without retaining raw contents or paths', () => {
    const secretPayload = 'SECRET_RAW_FILE_BODY_MUST_NOT_LEAK_XYZ_987';
    const cwd = path.resolve(os.tmpdir(), 'hsm-telemetry-repo');
    const fileA = path.join(cwd, 'pkg', 'a.py');
    const fileB = path.join(cwd, 'pkg', 'b.py');
    const trace = new RelayTrace({
      cwd,
      context: '',
      prompt: 'Fix bug',
      model: 'gpt-6.3-astra',
      files: ['pkg/a.py', 'pkg/b.py'],
      transport: { executable: process.execPath }
    });

    trace.item({
      id: 't1',
      type: 'commandExecution',
      command: 'Get-Content pkg/a.py',
      commandActions: [{ type: 'read', path: fileA }],
      exitCode: 0,
      durationMs: 42.4,
      aggregatedOutput: secretPayload
    }, true, 'turn-1');
    trace.usage(
      { inputTokens: 100, outputTokens: 20, cachedInputTokens: 50 },
      { inputTokens: 100, outputTokens: 20, cachedInputTokens: 50 },
      'turn-1'
    );

    trace.item({
      id: 't2',
      type: 'commandExecution',
      command: 'Get-Content pkg/a.py; Get-Content pkg/b.py',
      commandActions: [
        { type: 'read', path: fileA },
        { type: 'read', path: fileB }
      ],
      exitCode: 0,
      durationMs: 18.2
    }, true, 'turn-1');
    trace.usage(
      { inputTokens: 220, outputTokens: 45, cachedInputTokens: 120 },
      { inputTokens: 120, outputTokens: 25, cachedInputTokens: 70 },
      'turn-1'
    );

    trace.item({ id: 'm1', type: 'agentMessage', text: 'Done', phase: 'final_answer' }, true, 'turn-1');
    trace.usage(
      { inputTokens: 300, outputTokens: 55, cachedInputTokens: 180 },
      { inputTokens: 80, outputTokens: 10, cachedInputTokens: 60 },
      'turn-1'
    );

    const turn = trace.finish('gpt-6.3-astra');
    const summary = turn.toolTelemetry!;
    expect(summary.toolCount).toBe(2);
    expect(summary.totalResultBytes).toBe(Buffer.byteLength(secretPayload, 'utf8'));
    expect(summary.resultBytesObservableCount).toBe(1);
    expect(summary.totalFileReads).toBe(3);
    expect(summary.uniqueFilesRead).toBe(2);
    expect(summary.repeatedFileReads).toBe(1);
    expect(summary.tools[0]).toMatchObject({
      index: 1,
      type: 'commandExecution',
      response: 1,
      exitCode: 0,
      durationMs: 42,
      resultBytes: Buffer.byteLength(secretPayload, 'utf8'),
      fileReadCount: 1,
      repeatedReadCount: 0,
      writeCount: 0
    });
    expect(summary.tools[1]).toMatchObject({
      index: 2,
      response: 2,
      exitCode: 0,
      durationMs: 18,
      resultBytes: null,
      fileReadCount: 2,
      repeatedReadCount: 1,
      writeCount: 0
    });

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain(secretPayload);
    expect(serialized).not.toContain('pkg/a.py');
    expect(serialized).not.toContain('Get-Content');
  });

  it('handles empty tool lists and missing/unobservable byte sizes cleanly', () => {
    expect(summarizeToolTelemetry([])).toEqual({
      toolCount: 0,
      totalResultBytes: 0,
      resultBytesObservableCount: 0,
      totalFileReads: 0,
      uniqueFilesRead: 0,
      repeatedFileReads: 0,
      tools: []
    });
  });
});
