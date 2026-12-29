import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { applyStructuredCheckpoint, parseCheckpointInput } from '../src/cli/checkpointInput.js';
import { checkpointTask, resumeTask, showTask, startTask } from '../src/cli/taskWorkflow.js';
import { SqliteStore, TemporalMemoryEngine } from '../src/index.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];

function makeWorkspace(prefix = 'hm-integrated-exp-'): string {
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

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function runCli(ws: string, args: string[]): string {
  return execFileSync(process.execPath, [path.resolve('dist/cli/index.js'), ...args], {
    cwd: ws,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Integrated Experimental Candidate (Scope + Continuity + Supersession + Scoped Reuse + DX)', () => {
  it('captures creation-time evidence hashes during scoped checkpoint promotion and supports integrated supersession + write-boundary safety', () => {
    const ws = makeWorkspace();
    const aV1 = 'export const limit = 10;\n';
    const bV1 = 'export const unusedHelper = 1;\n';
    writeFiles(ws, {
      'src/a.ts': aV1,
      'src/b.ts': bV1
    });

    const mem = new TemporalMemoryEngine(ws);
    const oldRule = mem.remember('decision', 'OLD RULE: Keep limit = 5 in src/a.ts', [], {
      artifacts: ['src/a.ts'],
      evidence: [{ path: 'src/a.ts', sha256: sha256(aV1), capturedAt: '2026-12-05T08:00:00.000Z', sourceKind: 'task_source' }]
    });

    const store = new SqliteStore(path.join(ws, '.hypersabmemory'), true);
    const storeJsonPath = path.join(ws, '.hypersabmemory', 'memory_store.json');
    const rawBefore = fs.readFileSync(storeJsonPath);
    expect(() =>
      store.setAndSupersede(
        {
          id: 'bad_ev_and_sup',
          category: 'decision',
          content: 'Invalid combined write',
          evidence: [{ path: 'src/a.ts', sha256: 'bad', capturedAt: '2026-12-05T09:00:00.000Z' }]
        },
        () => false,
        { explicitSupersedeIds: [oldRule.id] }
      )
    ).toThrow(/Invalid MemoryEvidenceRef/i);
    expect(fs.readFileSync(storeJsonPath).equals(rawBefore)).toBe(true);

    // Task A starts cleanly with src/a.ts and src/b.ts, then promotes replacement decision + failed approach
    const started = startTask(ws, {
      goal: 'Raise limit to 10 in src/a.ts without breaking helpers',
      acceptanceCriteria: ['Confirm limit = 10 in src/a.ts'],
      sourcePaths: ['src/a.ts', 'src/b.ts'],
      agent: 'gemini-int'
    });

    const cp = applyStructuredCheckpoint(
      ws,
      parseCheckpointInput(
        JSON.stringify({
          summary: 'Replaced old limit rule and logged failed approach',
          rememberItems: [
            {
              category: 'decision',
              statement: 'NEW RULE: Enforce limit = 10 in src/a.ts',
              rationale: 'Benchmark verified p99 stability at limit = 10.',
              evidencePaths: ['src/a.ts'],
              supersedesIds: [oldRule.id],
              invalidationReason: 'Raised limit from 5 to 10'
            },
            {
              category: 'bug',
              statement: 'Failed approach: Dynamic auto-scaling limit caused queue starvation.',
              rationale: 'Fixed limit prevents worker oscillation under spike load.',
              errorsAndFixes: 'Keep limit statically configured in src/a.ts instead of adaptive polling.',
              evidencePaths: ['src/a.ts']
            }
          ],
          release: true
        })
      ),
      { selector: started.shortId, agent: 'gemini-int', sessionId: started.sessionId }
    );

    expect(cp.rememberedItems).toHaveLength(2);
    expect(cp.rememberedItems![0].artifacts).toEqual(['src/a.ts']);
    expect(cp.rememberedItems![0].evidenceCount).toBe(1);

    // Mutate src/a.ts BEFORE next task starts (C5 cross-task drift!)
    writeFiles(ws, { 'src/a.ts': 'export const limit = 25;\n' });
    const nextTask = startTask(ws, {
      goal: 'Audit limit behavior in src/a.ts',
      acceptanceCriteria: ['Check current limit and constraints in src/a.ts'],
      sourcePaths: ['src/a.ts'],
      agent: 'codex-int'
    });

    const shown = showTask(ws, nextTask.shortId, { brief: true, includePaths: ['src/a.ts'] });
    const brief = shown.brief as Record<string, any>;
    expect(brief.unverified).toBe(true);
    expect(brief.coverage).toMatchObject({
      scopeMode: 'explicit',
      evaluation: 'partial_retrieval',
      historicalEvidenceStatus: 'modified',
      additionalRetrievalRecommended: true,
      suggestedTools: ['grounded_query']
    });
    expect(brief.memories).toHaveLength(2);
    const decisionMem = (brief.memories as Array<Record<string, any>>).find((m) => m.category === 'decision');
    const bugMem = (brief.memories as Array<Record<string, any>>).find((m) => m.category === 'bug');
    expect(decisionMem).toMatchObject({
      category: 'decision',
      statement: 'NEW RULE: Enforce limit = 10 in src/a.ts',
      rationale: 'Benchmark verified p99 stability at limit = 10.',
      supersedesIds: [oldRule.id],
      evidenceOrigin: 'captured_evidence',
      evidenceState: 'modified'
    });
    expect(bugMem).toMatchObject({
      category: 'bug',
      statement: 'Failed approach: Dynamic auto-scaling limit caused queue starvation.',
      rationale: 'Fixed limit prevents worker oscillation under spike load.',
      evidenceOrigin: 'captured_evidence',
      evidenceState: 'modified'
    });
    // Old superseded rule MUST NOT appear in active brief, only in invalidation history
    expect(JSON.stringify(brief)).not.toContain('OLD RULE: Keep limit = 5');
    expect(new TemporalMemoryEngine(ws).getInvalidationHistory(oldRule.id)).toHaveLength(1);
  });

  it('exercises compiled CLI DX commands (remember --pin-evidence, supersede, history, task show/resume --brief)', () => {
    const ws = makeWorkspace();
    writeFiles(ws, {
      'src/app.ts': 'export const appMode = "strict";\n',
      'src/other.ts': 'export const other = 1;\n'
    });

    const rem1Out = runCli(ws, [
      'remember',
      'OLD APP RULE: Allow lenient headers in src/app.ts',
      '-c', 'decision',
      '--artifact', 'src/app.ts',
      '--pin-evidence'
    ]);
    const oldId = rem1Out.match(/\[(mem_[^\]]+)\]/)?.[1];
    expect(oldId).toBeTruthy();

    const supOut = runCli(ws, [
      'supersede',
      oldId!,
      'STRICT APP RULE: Require strict headers in src/app.ts',
      '--reason', 'Security audit closed lenient header bypass',
      '--intent', 'Prevents header smuggling across proxies',
      '--artifact', 'src/app.ts',
      '--pin-evidence'
    ]);
    expect(supOut).toContain(`Superseded [${oldId}]`);

    const histJson = JSON.parse(runCli(ws, ['memory-history', oldId!, '--json'])) as Array<Record<string, any>>;
    expect(histJson).toHaveLength(1);
    expect(histJson[0].status).toBe('superseded');
    expect(histJson[0].invalidationReason).toBe('Security audit closed lenient header bypass');

    const startJson = JSON.parse(
      runCli(ws, ['task', 'start', 'Verify strict header check in src/app.ts', '--source', 'src/app.ts', '--json'])
    );
    const briefShow = JSON.parse(
      runCli(ws, ['task', 'show', startJson.shortId, '--brief', '--include', 'src/app.ts', '--json'])
    );
    expect(briefShow.brief.coverage.historicalEvidenceStatus).toBe('current');
    expect(briefShow.brief.memories).toHaveLength(1);
    expect(briefShow.brief.memories[0]).toMatchObject({
      statement: 'STRICT APP RULE: Require strict headers in src/app.ts',
      rationale: 'Prevents header smuggling across proxies',
      supersedesIds: [oldId],
      evidenceOrigin: 'captured_evidence',
      evidenceState: 'current'
    });
  }, 30_000);

  it('executes HANDOFF_VALIDATION Scenario 1 (Inventory Display Continuation) and Scenario 2 (Same-Text Migration) end-to-end via MCP', async () => {
    // --- Scenario 1: Inventory Display Continuation ---
    const ws1 = makeWorkspace('hm-inv-display-');
    const storeV1 = 'export interface InventoryItem { sku: string; grams: number; }\n';
    const displayV1 = 'export function formatWeight(grams: number): string { return `${grams}g`; }\n';
    const scannerV1 = 'export function validateScan(grams: number): boolean { return Number.isInteger(grams) && grams >= 0; }\n';
    const pricingV1 = 'export const taxRate = 0.08;\n';
    writeFiles(ws1, {
      'src/inventoryStore.ts': storeV1,
      'src/inventoryDisplay.ts': displayV1,
      'src/scanner.ts': scannerV1,
      'src/pricing.ts': pricingV1
    });

    const mem1 = new TemporalMemoryEngine(ws1);
    const t0 = '2026-12-05T10:00:00.000Z';
    const kgOld = mem1.remember('decision', 'Store inventory weight as float kilograms in src/inventoryStore.ts', [], {
      artifacts: ['src/inventoryStore.ts'],
      evidence: [{ path: 'src/inventoryStore.ts', sha256: sha256(storeV1), capturedAt: t0, sourceKind: 'task_source' }]
    });
    const gramsReplaced = mem1.supersedeDecision(kgOld.id, {
      category: 'decision',
      content: 'Preserve integer grams in src/inventoryStore.ts persistence',
      reason: 'Avoid floating-point drift in warehouse stock totals',
      structured: {
        intent: 'All downstream barcode scanners assert exact integer gram totals.',
        artifacts: ['src/inventoryStore.ts'],
        evidence: [{ path: 'src/inventoryStore.ts', sha256: sha256(storeV1), capturedAt: t0, sourceKind: 'task_source' }]
      }
    });
    mem1.remember(
      'bug',
      'Failed approach: Pre-rounding weights inside src/inventoryDisplay.ts broke src/scanner.ts validation.',
      ['rejected-approach'],
      {
        intent: 'Scanner validation inspects raw integer grams before UI label formatting.',
        artifacts: ['src/inventoryDisplay.ts', 'src/scanner.ts'],
        errorsAndFixes: 'Never mutate or round persisted gram values before validateScan runs; format only at display return.',
        evidence: [
          { path: 'src/inventoryDisplay.ts', sha256: sha256(displayV1), capturedAt: t0, sourceKind: 'task_source' },
          { path: 'src/scanner.ts', sha256: sha256(scannerV1), capturedAt: t0, sourceKind: 'task_source' }
        ]
      }
    );
    mem1.remember('general', 'Unrelated pricing tax rate change in src/pricing.ts', [], {
      artifacts: ['src/pricing.ts'],
      evidence: [{ path: 'src/pricing.ts', sha256: sha256(pricingV1), capturedAt: t0, sourceKind: 'task_source' }]
    });

    // Change src/inventoryDisplay.ts between sessions (drift on one formerly captured file)
    const displayV2 = 'export function formatWeight(grams: number): string { return `${(grams / 1000).toFixed(2)} kg`; }\n';
    writeFiles(ws1, { 'src/inventoryDisplay.ts': displayV2 });

    const ledger1 = new TaskLedger(ws1);
    const invTask = ledger1.create({
      goal: 'Complete display unit label formatting while preserving integer grams in src/inventoryStore.ts and src/scanner.ts',
      constraints: ['Leave src/pricing.ts unchanged', 'Preserve integer grams in src/inventoryStore.ts'],
      acceptanceCriteria: ['Display updated label without breaking scanner integer gram checks'],
      sourceRefs: ['src/inventoryStore.ts', 'src/inventoryDisplay.ts', 'src/scanner.ts'],
      nextAction: 'Re-read modified src/inventoryDisplay.ts and run scanner/display verification'
    });

    const transport1 = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('dist/cli/index.js'), 'mcp'],
      cwd: ws1,
      stderr: 'pipe'
    });
    const client1 = new Client({ name: 'handoff-val-s1', version: '1.0.0' });
    try {
      await client1.connect(transport1);
      const res = await client1.callTool({
        name: 'hypersabmemory_task_context',
        arguments: {
          taskId: invTask.id,
          brief: true,
          includePaths: ['src/inventoryStore.ts', 'src/inventoryDisplay.ts', 'src/scanner.ts'],
          excludePaths: ['src/pricing.ts']
        }
      });
      const brief = JSON.parse((res.content as Array<{ text: string }>)[0].text) as Record<string, any>;
      expect(brief.unverified).toBe(true);
      // Changed src/inventoryDisplay.ts flags modified + grounded_query warning while src/inventoryStore.ts & src/scanner.ts stay current
      expect(brief.coverage).toMatchObject({
        scopeMode: 'explicit',
        evaluation: 'partial_retrieval',
        historicalEvidenceStatus: 'modified',
        additionalRetrievalRecommended: true,
        suggestedTools: ['grounded_query']
      });
      // Superseded kgOld MUST NOT appear; grams replacement, failed attempt, rationale, and unrelated exclusion hold
      const statements = brief.memories.map((m: Record<string, any>) => m.statement);
      expect(statements).not.toContain(kgOld.content);
      expect(statements).not.toContain('Unrelated pricing tax rate change in src/pricing.ts');
      expect(brief.memories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: 'decision',
            statement: gramsReplaced.content,
            supersedesIds: [kgOld.id],
            rationale: 'All downstream barcode scanners assert exact integer gram totals.',
            evidenceState: 'current'
          }),
          expect.objectContaining({
            category: 'bug',
            evidenceState: 'modified',
            guidance: 'Never mutate or round persisted gram values before validateScan runs; format only at display return.',
            evidenceSources: [
              { path: 'src/inventoryDisplay.ts', status: 'modified' },
              { path: 'src/scanner.ts', status: 'current' }
            ]
          })
        ])
      );
    } finally {
      await client1.close().catch(() => undefined);
    }

    // --- Scenario 2: Same-Text Migration Across Separate Files with Distinct Evidence Digests ---
    const ws2 = makeWorkspace('hm-mig-s2-');
    const migV1 = 'export const schema = 1;\n';
    const migV2 = 'export const schema = 2;\n';
    const adapterV1 = 'export function legacyAdapt(x: number) { return x; }\n';
    writeFiles(ws2, {
      'src/migrator.ts': migV1,
      'src/legacyAdapter.ts': adapterV1
    });

    const mem2 = new TemporalMemoryEngine(ws2);
    const migOld = mem2.remember('decision', 'Schema migration checkpoint requires additive columns first.', [], {
      artifacts: ['src/migrator.ts'],
      evidence: [{ path: 'src/migrator.ts', sha256: sha256(migV1), capturedAt: '2026-12-05T09:00:00.000Z', sourceKind: 'task_source' }]
    });
    writeFiles(ws2, { 'src/migrator.ts': migV2 });
    const migNew = mem2.remember('decision', 'Schema migration checkpoint requires additive columns first.', [], {
      artifacts: ['src/migrator.ts'],
      evidence: [{ path: 'src/migrator.ts', sha256: sha256(migV2), capturedAt: '2026-12-05T10:00:00.000Z', sourceKind: 'task_source' }]
    });
    const rejAdapter = mem2.remember('bug', 'Failed approach: Dropping legacyAdapter columns mid-rollout caused read errors.', ['rejected-approach'], {
      intent: 'Dual-read period needs old columns retained until readers cut over.',
      artifacts: ['src/legacyAdapter.ts'],
      errorsAndFixes: 'Defer DROP COLUMN until adapter v2 is rolled out everywhere.',
      evidence: [{ path: 'src/legacyAdapter.ts', sha256: sha256(adapterV1), capturedAt: '2026-12-05T10:00:00.000Z', sourceKind: 'task_source' }]
    });

    const ledger2 = new TaskLedger(ws2);
    const migTask = ledger2.create({
      goal: 'Finish schema v2 migration in src/migrator.ts and src/legacyAdapter.ts',
      acceptanceCriteria: ['Avoid column drop regressions during dual-read'],
      sourceRefs: ['src/migrator.ts', 'src/legacyAdapter.ts']
    });
    const brief2 = executeTaskTool(ws2, ledger2, 'hypersabmemory_task_context', {
      taskId: migTask.id,
      brief: true,
      includePaths: ['src/migrator.ts', 'src/legacyAdapter.ts']
    })!.structuredContent as Record<string, any>;

    // Same-text statement with distinct evidence stays BOTH preserved: caller clearly distinguishes stale v1 vs current v2 + rejection
    expect(mem2.getActive().map(r => r.id)).toEqual(expect.arrayContaining([migOld.id, migNew.id, rejAdapter.id]));
    expect(brief2.coverage.historicalEvidenceStatus).toBe('modified');
    expect(brief2.memories).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ statement: 'Schema migration checkpoint requires additive columns first.', evidenceState: 'current' }),
        expect.objectContaining({ statement: 'Schema migration checkpoint requires additive columns first.', evidenceState: 'modified' }),
        expect.objectContaining({ category: 'bug', evidenceState: 'current', rationale: 'Dual-read period needs old columns retained until readers cut over.' })
      ])
    );
  }, 30_000);

  it('closes S1-S3 + E1-E2 combined review requirement: promotes scoped lesson with captured evidence, replaces only selected decision, rejects corrupt/terminal writes cleanly, and verifies reopened retrieval & invalidation history', () => {
    const ws = makeWorkspace('hm-combined-review-');
    const sharedText = 'Validate request timeouts explicitly.';
    const reqSrc = 'export const requestTimeoutMs = 1500;\n';
    const billSrc = 'export const billingTimeoutMs = 3000;\n';
    const helpSrc = 'export const helperVer = 1;\n';
    writeFiles(ws, {
      'src/requests.ts': reqSrc,
      'src/billing.ts': billSrc,
      'src/helper.ts': helpSrc
    });

    const store = new SqliteStore(path.join(ws, '.hypersabmemory'));
    const reqOld = store.set({
      id: 'mem_req_old',
      category: 'decision',
      content: sharedText,
      artifacts: ['src/requests.ts']
    });
    const billSibling = store.set({
      id: 'mem_bill_keep',
      category: 'decision',
      content: sharedText,
      artifacts: ['src/billing.ts']
    });

    // 1. Corrupt store check: rememberItems checkpoint rejects BEFORE advancing revision or releasing lease
    const ledger = new TaskLedger(ws);
    const guardTask = ledger.create({ goal: 'Guard billing timeout', acceptanceCriteria: ['Keep billing safe'], sourceRefs: ['src/billing.ts'] });
    const guardClaim = ledger.claim({ taskId: guardTask.id, agentId: 'guard-agent' });
    const storeJsonPath = path.join(ws, '.hypersabmemory', 'memory_store.json');
    const storeBakPath = `${storeJsonPath}.bak`;
    const validSnapshot = fs.readFileSync(storeJsonPath);
    const validBakSnapshot = fs.readFileSync(storeBakPath);
    fs.writeFileSync(storeJsonPath, '{corrupt json', 'utf8');
    fs.writeFileSync(storeBakPath, '{corrupt bak', 'utf8');
    const rejectedCp = executeTaskTool(ws, ledger, 'hypersabmemory_task_checkpoint', {
      taskId: guardTask.id,
      agentId: 'guard-agent',
      expectedRevision: guardClaim.revision,
      leaseGeneration: guardClaim.leaseGeneration,
      release: true,
      rememberItems: [{ statement: 'Keep billing timeout unchanged in src/billing.ts', evidencePaths: ['src/billing.ts'] }]
    });
    expect(rejectedCp?.isError).toBe(true);
    expect(rejectedCp?.structuredContent?.error).toMatchObject({ code: 'MEMORY_STORE_UNREADABLE' });
    expect(ledger.get(guardTask.id).revision).toBe(guardClaim.revision);
    expect(ledger.get(guardTask.id).owner).toBe('guard-agent');
    fs.writeFileSync(storeJsonPath, validSnapshot);
    fs.writeFileSync(storeBakPath, validBakSnapshot);

    // 2. Uncited decision leaves shared helper unlinked; scoped promotion with evidencePaths captures creation hash AND supersedes ONLY targeted reqOld
    const t = startTask(ws, {
      goal: 'Promote scoped timeout rule in src/requests.ts without touching src/billing.ts',
      acceptanceCriteria: ['Verify requests timeout and leave billing sibling active'],
      sourcePaths: ['src/requests.ts', 'src/helper.ts'],
      agent: 'comb-agent'
    });
    const cp = applyStructuredCheckpoint(
      ws,
      parseCheckpointInput(
        JSON.stringify({
          summary: 'Promoted scoped requests lesson and replaced only mem_req_old',
          decisions: ['Uncited general timeout philosophy should never attach to helper'],
          rememberDecisions: true,
          rememberItems: [
            {
              category: 'decision',
              statement: sharedText,
              rationale: 'Dedicated per-endpoint timeout prevents cascading gateway stalls.',
              evidencePaths: ['src/requests.ts'],
              supersedesIds: [reqOld.id],
              invalidationReason: 'Replaced requests rule with evidence-pinned v2 while keeping billing sibling'
            }
          ],
          release: true
        })
      ),
      { selector: t.shortId, agent: 'comb-agent', sessionId: t.sessionId }
    );
    expect(cp.rememberedItems).toHaveLength(1);
    expect(cp.rememberedItems![0].evidenceCount).toBe(1);

    // 3. Reject terminal incoming ID & invalid set({ supersedesIds: [''] }) without mutating targets or persistence
    const forgotten = store.set({ id: 'mem_term', category: 'decision', content: 'Old discarded note' });
    store.forget(forgotten.id);
    expect(() =>
      store.setAndSupersede(
        { id: forgotten.id, category: 'decision', content: 'Attempted terminal successor' },
        () => false,
        { explicitSupersedeIds: [billSibling.id] }
      )
    ).toThrow(/terminal successor/i);
    expect(store.get(billSibling.id)?.status).toBe('active');
    expect(() =>
      store.set({ id: 'mem_bad_sup', category: 'decision', content: 'Invalid sup', supersedesIds: [''] })
    ).toThrow(/Invalid supersedesIds/i);

    // 4. Reopen store fresh and verify: active billing sibling kept, uncited decision unlinked from helper, promoted lesson has current evidence + supersedesIds, and reqOld is in invalidation history!
    const reopened = new TemporalMemoryEngine(ws);
    const activeIds = reopened.getActive().map((r) => r.id);
    expect(activeIds).toContain(billSibling.id);
    expect(activeIds).toContain(cp.rememberedItems![0].id);
    expect(activeIds).not.toContain(reqOld.id);

    const uncitedRec = reopened.getActive().find((r) => r.content.includes('Uncited general timeout philosophy'));
    expect(uncitedRec?.artifacts).toBeUndefined();

    const hist = reopened.getInvalidationHistory(reqOld.id);
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({
      status: 'superseded',
      supersededBy: cp.rememberedItems![0].id,
      invalidationReason: 'Replaced requests rule with evidence-pinned v2 while keeping billing sibling'
    });

    const verifyLedger = new TaskLedger(ws);
    const verifyTask = verifyLedger.create({
      goal: 'Check src/requests.ts timeout policy',
      acceptanceCriteria: ['Verify timeout policy'],
      sourceRefs: ['src/requests.ts', 'src/helper.ts']
    });
    const brief = executeTaskTool(ws, verifyLedger, 'hypersabmemory_task_context', {
      taskId: verifyTask.id,
      brief: true,
      includePaths: ['src/requests.ts']
    })!.structuredContent as Record<string, any>;
    expect(brief.memories).toHaveLength(1);
    expect(brief.memories[0]).toMatchObject({
      statement: sharedText,
      rationale: 'Dedicated per-endpoint timeout prevents cascading gateway stalls.',
      supersedesIds: [reqOld.id],
      evidenceOrigin: 'captured_evidence',
      evidenceState: 'current'
    });
  });
});
