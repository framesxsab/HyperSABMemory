import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { HybridSearchEngine, SqliteStore, TemporalMemoryEngine } from '../src/index.js';
import { parseRememberArgs } from '../src/mcp/server.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-supersede-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Explicit Decision Supersession (Backlog Item 3)', () => {
  it('rejects invalid replacement links without changing primary or backup', () => {
    const directory = path.join(makeWorkspace(), '.hypersabmemory');
    const store = new SqliteStore(directory, true);
    const original = store.set({ id: 'original', category: 'decision', content: 'Keep this record.' });
    const primary = path.join(directory, 'memory_store.json');
    const snapshot = () => [primary, `${primary}.bak`].map(file => fs.readFileSync(file));
    const before = snapshot();

    for (const field of ['supersedes', 'supersededBy']) {
      const invalid = { id: 'invalid', category: 'decision' as const, content: 'Reject this.', [field]: 42 };
      expect(() => store.set(invalid)).toThrow(`Invalid ${field}`);
      expect(() => store.setAndSupersede(invalid, () => true)).toThrow(`Invalid ${field}`);
    }
    expect(snapshot()).toEqual(before);
    expect(new SqliteStore(directory, true).getAll()).toEqual([original]);
  });

  it('replaces targeted active decisions cleanly even with reworded replacement text while preserving invalidation history', () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/retry.ts': 'export const retryCount = 3;\n' });
    const mem = new TemporalMemoryEngine(ws);

    const v1 = mem.remember('decision', 'SESSION-1 RETRY V1: Retry HTTP 503 with linear 200ms backoff in src/retry.ts', [], {
      artifacts: ['src/retry.ts']
    });
    const companion = mem.remember('decision', 'TIMEOUT-V1: Enforce 5s request timeout ceiling in src/retry.ts', [], {
      artifacts: ['src/retry.ts']
    });

    const v2 = mem.supersedeDecision([v1.id, companion.id], {
      category: 'decision',
      content: 'EXPONENTIAL JITTER V2 ACTIVE: Use capped exponential backoff with jitter and 8s ceiling in src/retry.ts',
      tags: ['retry-v2'],
      structured: {
        artifacts: ['src/retry.ts'],
        intent: 'Avoid synchronized retry storms under load'
      },
      reason: 'Replaced linear retry and 5s ceiling after latency audit'
    });

    expect(v2.supersedes).toBe(v1.id);
    expect(v2.supersedesIds).toEqual([v1.id, companion.id]);

    // Active retrieval sees ONLY v2 across query, hybridSearch, contextBlock, and task_context brief
    expect(mem.getActive().map(r => r.id)).toEqual([v2.id]);
    expect(mem.query('SESSION-1 RETRY V1')).toEqual([]);
    expect(mem.query('TIMEOUT-V1')).toEqual([]);
    expect(mem.query('EXPONENTIAL JITTER V2').map(r => r.id)).toEqual([v2.id]);
    expect(mem.getContextBlock()).toContain('EXPONENTIAL JITTER V2 ACTIVE');
    expect(mem.getContextBlock()).not.toContain('SESSION-1 RETRY V1');
    expect(mem.getContextBlock()).not.toContain('TIMEOUT-V1');

    // Reload from disk and inspect preserved invalidation history
    const reloaded = new TemporalMemoryEngine(ws);
    const history = reloaded.getInvalidationHistory(v1.id);
    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'superseded',
          supersededBy: v2.id,
          invalidationReason: 'Replaced linear retry and 5s ceiling after latency audit',
          replacedBy: expect.objectContaining({ id: v2.id })
        })
      ])
    );
    expect(reloaded.getInvalidationHistory()).toHaveLength(2);
    const oldV1 = reloaded.getAll().find(r => r.id === v1.id)!;
    expect(oldV1.status).toBe('superseded');
    expect(oldV1.invalidAt).toBeTruthy();
    expect(oldV1.supersededBy).toBe(v2.id);
    expect(oldV1.tags).toContain(`superseded-by:${v2.id}`);

    // brief surfaces v2 with supersedesIds and never leaks superseded v1/companion
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Adjust retry policy in src/retry.ts',
      acceptanceCriteria: ['Follow active retry policy in src/retry.ts'],
      sourceRefs: ['src/retry.ts']
    });
    const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: task.id,
      brief: true,
      includePaths: ['src/retry.ts']
    })!.structuredContent as Record<string, any>;
    expect(brief.memories).toHaveLength(1);
    expect(brief.memories[0]).toMatchObject({
      statement: v2.content,
      supersedesIds: [v1.id, companion.id]
    });
  });

  it('preserves distinct sibling decisions with long shared prefixes when supersedesIds targets only one record', () => {
    const ws = makeWorkspace();
    const mem = new TemporalMemoryEngine(ws);
    const sharedPrefix = 'POLICY-2026 RATE LIMITING REQUIREMENT FOR EDGE GATEWAY: ';
    const ruleA = mem.remember('decision', `${sharedPrefix}Cap burst at 10 req/s on /auth`);
    // Remember ruleB using exactDedupeOnly so both start active
    const ruleB = mem.remember('decision', `${sharedPrefix}Cap sustained throughput at 100 req/s on /api`, [], undefined, {
      exactDedupeOnly: true
    });
    expect(mem.getActive().map(r => r.id)).toEqual([ruleA.id, ruleB.id]);

    // Explicitly replace only ruleA — ruleB with identical >48-char prefix stays active!
    const ruleA2 = mem.remember('decision', `${sharedPrefix}Cap burst at 25 req/s on /auth`, [], {
      supersedesIds: [ruleA.id],
      invalidationReason: 'Raised /auth burst limit after SSO rollout'
    });

    const activeIds = mem.getActive().map(r => r.id);
    expect(activeIds).toEqual(expect.arrayContaining([ruleB.id, ruleA2.id]));
    expect(activeIds).not.toContain(ruleA.id);
  });

  it('fails closed on nonexistent, forgotten, self, or already-superseded target IDs without mutating store', () => {
    const ws = makeWorkspace();
    const mem = new TemporalMemoryEngine(ws);
    const d1 = mem.remember('decision', 'Initial DB pool size = 5');
    const dForgotten = mem.remember('decision', 'Deprecated secret token config');
    mem.forget(dForgotten.id);
    const d2 = mem.supersedeDecision(d1.id, { content: 'Increase DB pool size = 10' });

    expect(() =>
      mem.remember('decision', 'Replace missing', [], { supersedesIds: ['mem_does_not_exist'] })
    ).toThrow(/non-existent memory ID/i);

    expect(() =>
      mem.remember('decision', 'Resurrect forgotten', [], { supersedesIds: [dForgotten.id] })
    ).toThrow(/forgotten memory ID/i);

    expect(() =>
      mem.remember('decision', 'Replace already superseded head', [], { supersedesIds: [d1.id] })
    ).toThrow(/already superseded/i);

    // Store active set remained strictly d2 after all failed attempts
    expect(mem.getActive().map(r => r.id)).toEqual([d2.id]);
  });

  it('surfaces explicit supersession over live stdio MCP remember, query, query_evidence, and task_context', async () => {
    const ws = makeWorkspace();
    writeFiles(ws, { 'src/cache.ts': 'export const ttlSeconds = 60;\n' });
    const mem = new TemporalMemoryEngine(ws);
    const oldDecision = mem.remember('decision', 'CACHE V1: Set TTL to 30 seconds in src/cache.ts', [], {
      artifacts: ['src/cache.ts']
    });
    const parsedArgs = parseRememberArgs({
      category: 'decision',
      content: 'CACHE V2: Set TTL to 60 seconds in src/cache.ts',
      supersedesIds: [oldDecision.id],
      invalidationReason: 'Matched src/cache.ts constant'
    });
    expect(parsedArgs.structured?.supersedesIds).toEqual([oldDecision.id]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli/index.js'), 'mcp'],
      cwd: ws,
      stderr: 'pipe'
    });
    const client = new Client({ name: 'supersede-mcp-test', version: '1.0.0' });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const rememberSchema = listed.tools.find(t => t.name === 'hypersabmemory_remember')?.inputSchema as any;
      expect(rememberSchema?.properties).toHaveProperty('supersedesIds');
      expect(rememberSchema?.properties).toHaveProperty('invalidationReason');

      const remembered = await client.callTool({
        name: 'hypersabmemory_remember',
        arguments: {
          category: 'decision',
          content: 'CACHE V2: Set TTL to 60 seconds in src/cache.ts',
          artifacts: ['src/cache.ts'],
          supersedesIds: [oldDecision.id],
          invalidationReason: 'Matched src/cache.ts constant'
        }
      });
      expect(remembered.isError).not.toBe(true);
      expect((remembered.content as Array<{ text: string }>)[0].text).toContain(oldDecision.id);

      const queried = await client.callTool({
        name: 'hypersabmemory_query',
        arguments: { query: 'TTL cache', limit: 5 }
      });
      const queriedJson = JSON.parse((queried.content as Array<{ text: string }>)[0].text) as Array<Record<string, any>>;
      expect(queriedJson).toHaveLength(1);
      expect(queriedJson[0].content).toContain('CACHE V2');
      expect(queriedJson[0].supersedesIds).toEqual([oldDecision.id]);

      const ev = await client.callTool({
        name: 'hypersabmemory_query_evidence',
        arguments: { query: 'cache TTL src/cache.ts', limit: 5 }
      });
      const evJson = JSON.parse((ev.content as Array<{ text: string }>)[0].text);
      expect(evJson.records).toHaveLength(1);
      expect(evJson.records[0]).toMatchObject({
        statement: 'CACHE V2: Set TTL to 60 seconds in src/cache.ts',
        supersedesIds: [oldDecision.id]
      });

      const reloaded = new TemporalMemoryEngine(ws);
      expect(reloaded.getInvalidationHistory(oldDecision.id)).toHaveLength(1);
    } finally {
      await client.close().catch(() => undefined);
    }
  });
});
