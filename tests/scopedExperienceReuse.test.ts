import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyStructuredCheckpoint, parseCheckpointInput } from '../src/cli/checkpointInput.js';
import { checkpointTask, startTask } from '../src/cli/taskWorkflow.js';
import { TemporalMemoryEngine } from '../src/index.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-scoped-exp-'): string {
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

describe('Scoped Engineering Experience Reuse (Backlog Item 4)', () => {
  it('scopes checkpoint --remember-decisions to cited files so disjoint tasks sharing helper files never import unrelated guidance', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/tls.ts': 'export const tlsMin = "1.3";\n',
      'src/csv.ts': 'export function parseCsv(x: string) { return x; }\n',
      'src/shared.ts': 'export const sharedVersion = 1;\n'
    });

    const taskA = startTask(ws, {
      goal: 'Harden TLS handshake settings in src/tls.ts',
      acceptanceCriteria: ['Require TLS 1.3'],
      sourcePaths: ['src/tls.ts', 'src/shared.ts'],
      agent: 'gemini-a'
    });
    checkpointTask(ws, taskA.shortId, {
      agent: 'gemini-a',
      sessionId: taskA.sessionId,
      decisions: ['Enforce TLS 1.3 cipher suites in src/tls.ts and reject TLS 1.1', 'Reject deprecated handshake defaults'],
      evidencePaths: ['src/shared.ts'],
      rememberDecisions: true,
      release: true
    });

    const mem = new TemporalMemoryEngine(ws);
    const active = mem.getActive();
    expect(active).toHaveLength(2);
    expect(active.find(record => record.content.startsWith('Enforce TLS'))?.artifacts).toEqual(['src/tls.ts']);
    const uncited = active.find(record => record.content === 'Reject deprecated handshake defaults');
    expect(uncited?.artifacts).toBeUndefined();
    expect(uncited?.evidence).toBeUndefined();

    // Unrelated Task B shares src/shared.ts but works on src/csv.ts — must NOT import TLS guidance
    const ledger = new TaskLedger(ws);
    const taskB = ledger.create({
      goal: 'Fix multiline escaping in src/csv.ts',
      acceptanceCriteria: ['Handle quoted newlines in src/csv.ts'],
      sourceRefs: ['src/csv.ts', 'src/shared.ts']
    });
    const briefB = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: taskB.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(briefB.memories).toBeUndefined();
  });

  it('retrieves applicable failed approaches and rationale while excluding zero-overlap unrelated guidance in small stores', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/parser.ts': 'export function parseFrame(s: string) { return s; }\n',
      'src/logger.ts': 'export function logInfo(m: string) { return m; }\n'
    });

    const mem = new TemporalMemoryEngine(ws);
    mem.remember(
      'bug',
      'Failed approach: RegExp backtracking in src/parser.ts hung on nested brackets.',
      ['rejected-approach'],
      {
        intent: 'Iterative stack parser runs in linear O(n) time without catastrophic backtracking.',
        artifacts: ['src/parser.ts'],
        errorsAndFixes: 'Avoid greedy nested quantifier regexes; use an explicit bracket depth counter.'
      }
    );
    mem.remember(
      'general',
      'Always format debug timestamp strings in lowercase.',
      [],
      {
        intent: 'Consistency preference for terminal debug output.',
        artifacts: ['src/logger.ts']
      }
    );

    const ledger = new TaskLedger(ws);
    const genericParserTask = ledger.create({
      goal: 'Fix nested bracket parsing timeouts',
      acceptanceCriteria: ['Avoid catastrophic regex backtracking'],
      sourceRefs: ['src/parser.ts', 'src/logger.ts'],
      nextAction: 'Implement bracket depth parser'
    });

    // Unspecified scope in small store (2 records): retrieves failed approach + genuine rationale, excludes zero-overlap logger note!
    const brief = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: genericParserTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(brief.memories).toHaveLength(1);
    expect(brief.memories[0]).toMatchObject({
      category: 'bug',
      statement: 'Failed approach: RegExp backtracking in src/parser.ts hung on nested brackets.',
      rationale: 'Iterative stack parser runs in linear O(n) time without catastrophic backtracking.',
      guidance: 'Avoid greedy nested quantifier regexes; use an explicit bracket depth counter.'
    });
  });

  it('supports scoped rememberItems via CLI structured checkpoint and live MCP checkpoint + query_evidence with fail-closed stale guards', async () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/cache.ts': 'export const maxAge = 60;\n',
      'src/util.ts': 'export const util = true;\n'
    });

    // CLI structured checkpoint promotes scoped failed approach + rationale bound only to src/cache.ts
    const s1 = startTask(ws, {
      goal: 'Eliminate cache stampede in src/cache.ts',
      acceptanceCriteria: ['Prevent concurrent misses triggering duplicate upstream reads'],
      sourcePaths: ['src/cache.ts', 'src/util.ts'],
      agent: 'agent-cli'
    });

    // Reject uncaptured path cleanly BEFORE mutating ledger revision
    expect(() =>
      applyStructuredCheckpoint(
        ws,
        parseCheckpointInput(
          JSON.stringify({
            summary: 'Should fail on uncaptured path',
            rememberItems: [
              {
                category: 'bug',
                statement: 'Rejected stampede attempt',
                evidencePaths: ['src/not-captured.ts']
              }
            ]
          })
        ),
        { selector: s1.shortId, agent: 'agent-cli', sessionId: s1.sessionId }
      )
    ).toThrow(/must match a captured current task source/i);

    const ledgerCheck = new TaskLedger(ws);
    expect(ledgerCheck.get(s1.task.id).revision).toBe(s1.task.revision);

    const applied = applyStructuredCheckpoint(
      ws,
      parseCheckpointInput(
        JSON.stringify({
          summary: 'Single-flight coalescing resolves cache stampede',
          rememberItems: [
            {
              category: 'bug',
              statement: 'Failed approach: Double-checked locking without promise coalescing failed under burst traffic.',
              rationale: 'Coalescing in-flight promises in src/cache.ts limits origin calls to 1 per key.',
              errorsAndFixes: 'Share the in-flight Promise per key instead of checking a boolean flag.',
              evidencePaths: ['src/cache.ts']
            }
          ],
          release: true
        })
      ),
      { selector: s1.shortId, agent: 'agent-cli', sessionId: s1.sessionId }
    );
    expect(applied.rememberedItems).toHaveLength(1);
    expect(applied.rememberedItems![0].artifacts).toEqual(['src/cache.ts']);

    // Stale source blocks promotion before advancing task revision via MCP too
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli/index.js'), 'mcp'],
      cwd: ws,
      stderr: 'pipe'
    });
    const client = new Client({ name: 'scoped-exp-mcp-test', version: '1.0.0' });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      const cpSchema = listed.tools.find(t => t.name === 'hypersabmemory_task_checkpoint')?.inputSchema as any;
      expect(cpSchema?.properties).toHaveProperty('rememberDecisions');
      expect(cpSchema?.properties).toHaveProperty('rememberItems');

      // Claim via MCP, edit src/cache.ts -> MCP promotion must fail closed with STALE_SOURCES_FOR_PROMOTION
      const claimed = await client.callTool({
        name: 'hypersabmemory_task_claim',
        arguments: { taskId: s1.task.id, agentId: 'mcp-agent', action: 'acquire' }
      });
      const claimedData = JSON.parse((claimed.content as Array<{ text: string }>)[0].text);
      writeFiles(ws, { 'src/cache.ts': 'export const maxAge = 120;\n' });

      const staleAttempt = await client.callTool({
        name: 'hypersabmemory_task_checkpoint',
        arguments: {
          taskId: s1.task.id,
          agentId: 'mcp-agent',
          expectedRevision: claimedData.revision,
          leaseGeneration: claimedData.leaseGeneration,
          summary: 'Stale promotion test',
          rememberItems: [
            { category: 'decision', statement: 'Stale decision', evidencePaths: ['src/cache.ts'] }
          ]
        }
      });
      expect(staleAttempt.isError).toBe(true);
      expect(JSON.parse((staleAttempt.content as Array<{ text: string }>)[0].text).error.code).toBe(
        'STALE_SOURCES_FOR_PROMOTION'
      );

      // Re-pin src/cache.ts and promote another scoped architecture rationale via MCP
      const goodCp = await client.callTool({
        name: 'hypersabmemory_task_checkpoint',
        arguments: {
          taskId: s1.task.id,
          agentId: 'mcp-agent',
          expectedRevision: claimedData.revision,
          leaseGeneration: claimedData.leaseGeneration,
          sourcePaths: ['src/cache.ts'],
          rememberItems: [
            {
              category: 'architecture',
              statement: 'Cap TTL to 120s with promise coalescing in src/cache.ts',
              rationale: 'Balances hit ratio against upstream staleness SLA.',
              evidencePaths: ['src/cache.ts']
            }
          ],
          release: true
        }
      });
      expect(goodCp.isError).not.toBe(true);
      const cpJson = JSON.parse((goodCp.content as Array<{ text: string }>)[0].text);
      expect(cpJson.rememberedItems[0].artifacts).toEqual(['src/cache.ts']);

      // query_evidence surfaces both guidance & genuine rationale cleanly
      const ev = await client.callTool({
        name: 'hypersabmemory_query_evidence',
        arguments: { query: 'cache stampede promise coalescing', limit: 5 }
      });
      const evJson = JSON.parse((ev.content as Array<{ text: string }>)[0].text);
      const bugRec = evJson.records.find((r: Record<string, unknown>) => r.category === 'bug');
      expect(bugRec).toMatchObject({
        rationale: 'Coalescing in-flight promises in src/cache.ts limits origin calls to 1 per key.',
        guidance: 'Share the in-flight Promise per key instead of checking a boolean flag.',
        artifacts: ['src/cache.ts']
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it('closes E1-E2 review blockers: rejects corrupt stores before checkpointing, discloses partial state on second promotion failure, and leaves uncited decisions unlinked from shared helpers', () => {
    const ws = makeWorkspace('hm-exp-v2-');
    writeFiles(ws, {
      'src/scanner.ts': 'export function scanCode(v: string) { return v.trim(); }\n',
      'src/pricing.ts': 'export function priceItem(n: number) { return n * 10; }\n',
      'src/helper.ts': 'export const sharedHelper = 1;\n'
    });

    // E2: Scanner task captures both src/scanner.ts and shared src/helper.ts, then promotes an uncited scanner decision
    const scanTask = startTask(ws, {
      goal: 'Fix scanner trimming behavior',
      acceptanceCriteria: ['Avoid trimming significant suffixes'],
      sourcePaths: ['src/scanner.ts', 'src/helper.ts'],
      agent: 'scanner-agent'
    });
    checkpointTask(ws, scanTask.shortId, {
      agent: 'scanner-agent',
      sessionId: scanTask.sessionId,
      decisions: ['Scanner must preserve trailing markers without mutating token length'],
      rememberDecisions: true,
      release: true
    });

    const active = new TemporalMemoryEngine(ws).getActive();
    expect(active).toHaveLength(1);
    expect(active[0].artifacts).toBeUndefined();

    // Unrelated pricing task uses src/pricing.ts and shared src/helper.ts: must NOT receive uncited scanner decision via shared helper
    const ledger = new TaskLedger(ws);
    const pricingTask = ledger.create({
      goal: 'Adjust pricing rounding',
      acceptanceCriteria: ['Deterministic integer cents'],
      sourceRefs: ['src/pricing.ts', 'src/helper.ts']
    });
    const briefPricing = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: pricingTask.id,
      brief: true
    })!.structuredContent as Record<string, any>;
    expect(briefPricing.memories).toBeUndefined();

    // E1: With a corrupt memory store and release=true, MCP task_checkpoint with rememberItems rejects BEFORE advancing revision or releasing ownership
    const claimBefore = ledger.claim({ taskId: pricingTask.id, agentId: 'pricing-agent' });
    const revBefore = claimBefore.revision;
    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json'), '{corrupt json', 'utf8');
    fs.writeFileSync(path.join(ws, '.hypersabmemory', 'memory_store.json.bak'), '{corrupt bak', 'utf8');
    const corruptAttempt = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId: pricingTask.id,
      agentId: 'pricing-agent',
      expectedRevision: revBefore,
      leaseGeneration: claimBefore.leaseGeneration,
      release: true,
      rememberItems: [{ statement: 'Keep pricing deterministic', evidencePaths: ['src/pricing.ts'] }]
    });
    expect(corruptAttempt?.isError).toBe(true);
    expect(corruptAttempt?.structuredContent?.error).toMatchObject({ code: 'MEMORY_STORE_UNREADABLE' });
    const afterReject = ledger.get(pricingTask.id);
    expect(afterReject.revision).toBe(revBefore);
    expect(afterReject.owner).toBe('pricing-agent');

    // E1b: Second-promotion failure discloses committed revision, released owner, and completedPromotions
    const ws2 = makeWorkspace('hm-exp-partial-');
    writeFiles(ws2, { 'src/a.ts': 'export const a = 1;\n', 'src/b.ts': 'export const b = 2;\n' });
    const ledger2 = new TaskLedger(ws2);
    const t2 = ledger2.create({
      goal: 'Test partial promotion disclosure',
      acceptanceCriteria: ['Verify partial promotion metadata'],
      sourceRefs: ['src/a.ts', 'src/b.ts']
    });
    const c2 = ledger2.claim({ taskId: t2.id, agentId: 'agent-p' });
    const origRemember = TemporalMemoryEngine.prototype.remember;
    let callCount = 0;
    const spy = vi.spyOn(TemporalMemoryEngine.prototype, 'remember').mockImplementation(function (this: TemporalMemoryEngine, ...args) {
      callCount += 1;
      if (callCount === 2) {
        throw new Error('simulated mid-promotion disk error');
      }
      return origRemember.apply(this, args);
    });
    try {
      const partialRes = executeTaskTool(ws2, ledger2, 'hypersabmemory_task_checkpoint', {
        taskId: t2.id,
        agentId: 'agent-p',
        expectedRevision: c2.revision,
        leaseGeneration: c2.leaseGeneration,
        release: true,
        rememberItems: [
          { statement: 'First valid decision in src/a.ts', evidencePaths: ['src/a.ts'] },
          { statement: 'Second item fails mid-promotion in src/b.ts', evidencePaths: ['src/b.ts'] }
        ]
      });
      expect(partialRes?.isError).toBe(true);
      expect(partialRes?.structuredContent?.error).toMatchObject({
        code: 'PARTIAL_DECISION_PROMOTION',
        details: {
          persistedRevision: c2.revision + 1,
          ownershipState: 'released'
        }
      });
      const details = (partialRes?.structuredContent?.error as Record<string, any>).details;
      expect(details.completedPromotions).toHaveLength(1);
      expect(details.completedPromotions[0].statement).toBe('First valid decision in src/a.ts');
      const postTask = ledger2.get(t2.id);
      expect(postTask.revision).toBe(c2.revision + 1);
      expect(postTask.owner).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
