import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { restoreTaskContext } from '../src/harness/taskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { parseTurn, runRelayBench } from '../src/eval/relayBench.js';
import { receipt } from '../src/harness/relay.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'relay-test-'));
  dirs.push(root);
  const save = (file: string, body: string) => writeFileSync(join(root, file), body);
  save('policy.ts', 'start\nold\nend\n');
  save('strategy.ts', 'direct');
  const ledger = new TaskLedger(root);
  const task = ledger.createAndClaim({ goal: 'Fix signed ties', agentId: 'A', acceptanceCriteria: ['ties pass'],
    sourceRefs: ['policy.ts'], decisions: ['Use policy'] });
  const input = { taskId: task.id, agentId: 'A', expectedRevision: task.revision, leaseGeneration: task.leaseGeneration,
    rejectedApproaches: [{ hypothesis: 'direct rounding', targetFiles: ['strategy.ts'], failureSignature: 'negative tie failed' }] };
  return { root, save, ledger, task, input };
}

it('replays the exact uncommitted pin, bounds the hunk and rejects corrupt snapshots', () => {
  const { root, save, ledger, task, input } = fixture();
  save('policy.ts', 'start\nmid\nend\n');
  const t = ledger.checkpoint({ ...input, sourcePaths: ['policy.ts'] });
  expect(restoreTaskContext(root,t).sources[0].classification).toBe('VERIFIED');
  save('policy.ts', 'start\nnew\nend\n');
  const c = restoreTaskContext(root, new TaskLedger(root).get(task.id));
  expect(c.sources[0]).toMatchObject({ classification: 'DRIFTED', diff: expect.stringContaining('-mid\n+new') });
  expect(c.sources[0].diff).not.toContain('start');
  expect(c.decisionPins[0].classification).toBe('DRIFTED');
  save('policy.ts', 'x'.repeat(5000));
  expect(TokenCompressor.estimateTokens(restoreTaskContext(root,t).sources[0].diff!)).toBeLessThanOrEqual(110);
  save('.hypersabmemory/pin-' + t.sourceRefs[0].sha256 + '.gz', 'broken');
  expect(restoreTaskContext(root,t).sources[0].diff).toBeUndefined();
});

it('keeps missing targets quarantined, lifts on content change, and honors explicit supersession', () => {
  const { root, save, ledger, input } = fixture();
  const t = ledger.checkpoint({ ...input, supersededPaths: ['policy.ts'], supersededDecisions: ['Use policy'] });
  const active = restoreTaskContext(root,t);
  expect(active.capsule).toContain('DO NOT RETRY: direct rounding');
  expect(active.sources[0].classification).toBe('SUPERSEDED');
  expect(active.decisionPins[0].classification).toBe('SUPERSEDED');
  expect(active.receipt.deadEndsQuarantined).toBe(1);
  rmSync(join(root,'strategy.ts'));
  expect(restoreTaskContext(root,t).quarantines[0].status).toBe('ACTIVE');
  save('strategy.ts','signed');
  const lifted = restoreTaskContext(root,t);
  expect(lifted.quarantines[0]).toMatchObject({ status:'QUARANTINE_LIFTED', reason:'strategy.ts hash changed' });
  expect(lifted.capsule).not.toContain('DO NOT RETRY');
  expect(lifted.receipt.deadEndsQuarantined).toBe(0);
});

it('accepts the documented checkpoint JSON and preserves linked decisions independently', () => {
  const { root, save, task, input } = fixture();
  save('a.md', 'Decision: First\n');
  save('b.md', 'Decision: Second\n');
  const run = (...args: string[]) => execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', ...args],
    { cwd:root, encoding:'utf8' });
  save('handoff.json', JSON.stringify({ agent:'A', decisions:['First','Second'], sources:['a.md','b.md'],
    rejectedApproaches: input.rejectedApproaches, release:true }));
  expect(run('checkpoint',task.id,'--input','handoff.json')).toContain('Receipt');
  save('a.md', 'Decision: Third\n');
  const c = JSON.parse(run('show',task.id,'--json')).context;
  expect(c.decisionPins).toEqual(expect.arrayContaining([
    {decision:'First',classification:'DRIFTED',paths:['a.md']},
    {decision:'Second',classification:'VERIFIED',paths:['b.md']}
  ]));
  expect(c.capsule).toContain('DO NOT RETRY');
}, 20000);

it('rejects missing and forged quarantine pins before the revision advances', () => {
  const { ledger, input, task } = fixture();
  for (const patch of [{targetFiles:['missing']}, {targetFiles:['../escape']}, {pinnedHashes: []}, {hypothesis:''}]) {
    expect(() => ledger.checkpoint({ ...input, rejectedApproaches:[{ ...input.rejectedApproaches[0], ...patch }] })).toThrow();
  }
  expect(ledger.get(task.id).revision).toBe(task.revision);
});

it('keeps secret files out of baseline snapshots', () => {
  const { root, save, ledger, input } = fixture();
  save('.env','SECRET=a');
  const t = ledger.checkpoint({ ...input, sourcePaths: ['.env'] });
  save('.env','SECRET=b');
  expect(t.sourceRefs[0].snapshot).toBeUndefined();
  expect(restoreTaskContext(root,t).sources[0].diff).toBeUndefined();
});

it('computes a deterministic net estimate, never negative', () => {
  expect(receipt('12345', 10, [{classification:'VERIFIED'},{classification:'DRIFTED'}], 1, 1.236))
    .toEqual({ capsuleTokens:2, estimatedColdReadTokensAvoided:8, verifiedPins:1, driftedPinsCaught:1, deadEndsQuarantined:1, recoveryMs:1.24 });
  expect(receipt('12345',0,[],0,1).estimatedColdReadTokensAvoided).toBe(0);
});

it('relays A to B via MCP, CLI, and live dashboard without exposing source text in the dashboard', async () => {
  const { root, save, ledger, input, task } = fixture();
  const response = executeTaskTool(root, ledger, 'hypersabmemory_task_checkpoint', { ...input, release:true })!;
  expect(response._meta?.receipt).toMatchObject({ verifiedPins:1, deadEndsQuarantined:1 });
  save('policy.ts','mutated-secret');
  const resumed = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId:task.id })!;
  expect(resumed._meta?.receipt).toMatchObject({ driftedPinsCaught:1 });
  for (const opt of ['brief','adaptive','compact']) {
    const view = executeTaskTool(root, ledger, 'hypersabmemory_task_context', {taskId:task.id, [opt]:true})!;
    expect(view._meta?.receipt).toMatchObject({driftedPinsCaught:1});
  }
  expect(resumed.structuredContent.capsule).toContain('DO NOT RETRY');
  const cli = (...args:string[]) => execFileSync(process.execPath,[resolve('dist/cli/index.js'), ...args],{cwd:root,encoding:'utf8'});
  expect(cli('task','show', task.id)).toContain('DRIFTED');
  expect(cli('task','resume',task.id,'--agent','B')).toContain('Receipt');
  expect(cli('handoff')).toContain('DO NOT RETRY');
  const server = new DashboardServer(0,root);
  try {
    const url = 'http://127.0.0.1:' + await server.start();
    expect(await (await fetch(url)).text()).toContain('Agent Relay Timeline');
    const state = await (await fetch(url+'/api/tasks')).json() as any;
    expect(state.tasks[0].relay.map((s: any) => s.agent)).toEqual(['A','A','B']);
    expect(state.tasks[0].receipt.driftedPinsCaught).toBe(1);
    expect(JSON.stringify(state)).not.toContain('mutated-secret');
  } finally { server.stop(); }
},30000);

it('counts total input plus output once and refuses missing usage', () => {
  const log = [{ type:'item.completed',item:{type:'command_execution',exit_code:0,command:'node'} },
    {type:'item.completed',item:{type:'agent_message',text:'done'}},
    {type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:50,output_tokens:9}}];
  expect(parseTurn(log.map(e=>JSON.stringify(e)).join('\n'))).toMatchObject({tokens:109,calls:1});
  expect(() => parseTurn(log.slice(0,2).map(e=>JSON.stringify(e)).join('\n'))).toThrow();
});

it('pairs all scenarios, keeps the blind baseline clean and exercises real idle MCP', async () => {
  const prompts:string[] = [];
  const report = await runRelayBench((cwd,prompt) => {
    prompts.push(prompt);
    const {step} = JSON.parse(readFileSync(join(cwd,'policy.json'),'utf8'));
    if (prompt.includes('direct 5')) appendFileSync(join(cwd,'attempts.txt'),'direct 5\n');
    if (prompt.includes('solution.json')) {
      appendFileSync(join(cwd,'attempts.txt'),'signed '+step+'\n');
      writeFileSync(join(cwd,'solution.json'),JSON.stringify({mode:'signed',step}));
    }
    return { answer:prompt.includes('6*7') ? '42' : 'FAIL 5 8',commands:['node'],calls:1,tokens:100 };
  });
  expect(prompts[1]).not.toContain('FAIL');
  expect(prompts[2]).toContain('DO NOT RETRY');
  expect(prompts[5]).toContain('+{"step":8}');
  expect(report.rows.map(row=>row.tokens)).toEqual([200,200,200,200,100,100]);
  expect(report.rows[5].injectedTokens).toBe(0);
  expect(report.passed).toBe(true);
});
