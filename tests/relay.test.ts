import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { restoreTaskContext } from '../src/harness/taskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { gzipSync } from 'node:zlib';
import { receipt } from '../src/harness/relay.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { projectTask } from '../src/harness/taskProjection.js';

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
  expect(run('checkpoint',task.id,'--input','handoff.json','--revision',String(input.expectedRevision),'--lease-gen',String(input.leaseGeneration))).toContain('Receipt');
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
    expect(await (await fetch(url)).text()).toContain('Relay Trace Timeline');
    const state = await (await fetch(url+'/api/tasks')).json() as any;
    expect(state.tasks[0].relay.map((s: any) => s.agent)).toEqual(['A','A','B']);
    expect(state.tasks[0].receipt.driftedPinsCaught).toBe(1);
    expect(JSON.stringify(state)).not.toContain('mutated-secret');
  } finally { server.stop(); }
},30000);

it('shows precise active and changed locations, signed failure and only the first moved hunk', () => {
  const { root, save, ledger, input } = fixture();
  save('strategy.ts', 'export function apply() {\n  return 5\n}\n');
  const t = ledger.checkpoint({ ...input, sourcePaths: ['strategy.ts','policy.ts'], nextAction: 'Update strategy.ts:2' });
  save('policy.ts', 'start\nnew\nend\nextra\n');
  const c = restoreTaskContext(root,t);
  expect(c.capsule).toContain('VERIFIED strategy.ts:2#');
  expect(c.capsule).toContain('strategy.ts:2\n1| export function apply() {\n2|   return 5\n3| }');
  expect(c.capsule).toContain('Trust VERIFIED excerpts');
  expect(c.capsule).toContain('patch directly');
  expect(c.capsule).toContain('DRIFTED policy.ts:2#');
  expect(c.capsule).toContain('DO NOT RETRY: direct rounding [negative tie failed]');
  expect(c.capsule).toContain('-old\n+new');
  expect(c.capsule).not.toContain('+extra');
  expect(c.capsule).not.toContain('re-read before acting');
  expect(c.estimatedTokens).toBe(TokenCompressor.estimateTokens(c.capsule));
  expect(c.receipt.capsuleTokens).toBe(c.estimatedTokens);
});

it('bounds verified excerpts on both sides without leaking clipped lines or stale code', () => {
  const { root, ledger, save, input } = fixture();
  save('edit.ts', Array.from({length:12}, (_, i) => 'line-' + (i+1)).join('\n'));
  const task = ledger.checkpoint({...input, sourcePaths:['edit.ts'], nextAction:'edit.ts:6', checks:['node --test']});
  const c = restoreTaskContext(root,task);
  expect(c.capsule).toContain('3| line-3');
  expect(c.capsule).toContain('9| line-9');
  expect(c.capsule).not.toMatch(/2\| line-2|10\| line-10/);
  expect(c.capsule).toContain('node --test');
  expect(c.estimatedTokens).toBeLessThanOrEqual(600);
  save('edit.ts','changed');
  expect(restoreTaskContext(root,task).capsule).not.toContain('6| line-6');
});

it('preserves facts and criteria when the hunk does not fit the capsule', () => {
  const { root, task, save } = fixture();
  const heavy = { ...task, summary: 'x'.repeat(2010) };
  save('policy.ts', 'x'.repeat(3000));
  const ctx = restoreTaskContext(root, heavy);
  expect(ctx.capsule).toContain(heavy.summary);
  expect(ctx.capsule).toContain('ties pass');
  expect(ctx.estimatedTokens).toBeLessThanOrEqual(600);
  expect(ctx.sources[0].diff).toBeDefined();
  expect(ctx.capsule).not.toContain('@@');
});

it('never writes compressed secrets from sources, evidence, quarantine targets, or aliases', () => {
  const { root, ledger, save, input } = fixture();
  for (const dir of ['.ssh','keys','credentials','tokens','node_modules','vendor','build']) mkdirSync(join(root,dir));
  const denied = ['.envrc','.ENV.staging','.environment','keys/public.txt','firebase-credentials.json',
    'tokens/list.json','credentials/db.json','auth.token','id_ed25519','.ssh/host','cert.pfx','deploy.key','secrets.yml','id_rsa.pub','myTokenStore.js','backup.env.prod','credentialsBackup.json',
    'service-account.json','node_modules/pkg.js','vendor/lib.js','build/output.js','.npmrc','client.pem','apikey.json'];
  denied.forEach((file,i) => save(file,'value_' + i));
  linkSync(join(root,'.envrc'), join(root,'alias.txt'));
  save('ordinary.json','{"access_token":"sample_credential"}');
  save('note.md','-----BEGIN OPENSSH PRIVATE KEY-----\nfake');
  save('connection.txt','https://name:example@localhost');
  save('header.txt','Authorization: Bearer this-is-a-fixture');
  save('deploy.json','{"credentials": "example-only"}');
  save('config.ts','AWS_SECRET_ACCESS_KEY=sample_value');
  save('refresh.txt','GITHUB_TOKEN=sample_value');
  save('monkey.ts','export const sample = true;');
  const t = ledger.checkpoint({ ...input, sourcePaths: denied.concat('alias.txt','ordinary.json'),
    evidencePaths: ['note.md','connection.txt','deploy.json','config.ts','refresh.txt'], rejectedApproaches: [{...input.rejectedApproaches[0], targetFiles:['header.txt']}] });
  const allowed = ledger.create({goal:'read source',acceptanceCriteria:['available'],sourceRefs:['monkey.ts']});
  expect(allowed.sourceRefs[0].snapshot).toBe(allowed.sourceRefs[0].sha256);
  for (const pin of [...t.sourceRefs, ...t.evidenceRefs, ...t.quarantines![0].pinnedHashes]) {
    expect(pin.sha256).toHaveLength(64);
    expect(pin.snapshot, pin.path).toBeUndefined();
    expect(existsSync(join(root,'.hypersabmemory','pin-' + pin.sha256 + '.gz')), pin.path).toBe(false);
  }
});

it.each([false,true])('respects nested gitignore, exceptions and later changes (repository %s)', repo => {
  const { root, ledger, save, input } = fixture();
  const git = (...args: string[]) => execFileSync('git', args, { cwd:root, stdio:'pipe' });
  if (repo) git('init','-q');
  mkdirSync(join(root,'nested'));
  save('nested/.gitignore','*.json\n!ok.json\n');
  save('nested/no.json','hidden');
  save('nested/ok.json','visible');
  save('space file.txt','sensitive');
  save('.gitignore','space file.txt\n');
  if (repo) {
    git('add','-f','nested/no.json');
    save('.git/info/exclude','internal.txt\n');
    save('internal.txt','excluded');
  }
  const t = ledger.checkpoint({ ...input, nextAction:'Inspect nested/ok.json:1', sourcePaths:['nested/ok.json','nested/no.json','space file.txt',...(repo ? ['internal.txt'] : [])] });
  expect(t.sourceRefs[0].snapshot).toBe(t.sourceRefs[0].sha256);
  for (const pin of t.sourceRefs.slice(1)) {
    expect(pin.snapshot, pin.path).toBeUndefined();
    expect(existsSync(join(root,'.hypersabmemory','pin-' + pin.sha256 + '.gz'))).toBe(false);
  }
  save('nested/.gitignore','*.json\n');
  expect(restoreTaskContext(root,t).capsule).not.toContain('visible');
  save('nested/ok.json','sensitive change');
  const changed = restoreTaskContext(root,t);
  expect(changed.sources[0].classification).toBe('DRIFTED');
  expect(changed.sources[0].diff).toBeUndefined();
  expect(JSON.stringify(changed)).not.toContain('sensitive change');
},15000);

it('suppresses both newly sensitive content and a pre-guard secret snapshot on restore', () => {
  const { root, save, task, ledger, input } = fixture();
  const value = 'API_KEY=example-value';
  save('policy.ts', value);
  const changed = restoreTaskContext(root,task);
  expect(changed.sources[0].diff).toBeUndefined();
  const t = ledger.checkpoint({ ...input, sourcePaths:['policy.ts'] });
  const pin = t.sourceRefs[0];
  expect(pin.snapshot).toBeUndefined();
  pin.snapshot = pin.sha256;
  writeFileSync(join(root,'.hypersabmemory','pin-' + pin.sha256 + '.gz'),gzipSync(value));
  save('policy.ts','new');
  const restored = restoreTaskContext(root,t);
  expect(restored.sources[0].diff).toBeUndefined();
  expect(JSON.stringify(restored)).not.toContain(value);
});

it('keeps superseded decisions and current-but-retired pins out of every active view while preserving labeled history', () => {
  const { root, save, ledger, input } = fixture();
  save('retired.md', 'Decision: Use policy\nRationale: obsolete\n');
  save('active.ts', 'export const keep = true;\n');
  const task = ledger.checkpoint({
    ...input,
    decisions: ['Use policy', 'Keep current'],
    sourcePaths: ['policy.ts', 'active.ts'],
    evidencePaths: ['retired.md'],
    supersededPaths: ['policy.ts', 'retired.md'],
    supersededDecisions: ['Use policy']
  });
  const before = readFileSync(join(root, '.hypersabmemory/tasks.json'));
  const c = restoreTaskContext(root, task);
  expect(c.decisionPins).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: 'Use policy', classification: 'SUPERSEDED' }),
    expect.objectContaining({ decision: 'Keep current', classification: 'VERIFIED' })
  ]));
  expect(c.sources[0].classification).toBe('SUPERSEDED');
  expect(c.decisionEvidence).toEqual([]);
  expect(c.capsule).not.toContain('Use policy');
  expect(c.capsule).toContain('Keep current');

  const tool = (opts: object) => executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...opts })!;
  for (const opts of [
    {},
    { compact: true },
    { brief: true },
    { brief: true, includePaths: ['active.ts'] },
    { adaptive: true },
    { adaptive: true, selection: 'lightweight' },
    { surgical: true },
    { surgical: true, sliceMode: 'framing-only' }
  ]) {
    const response = tool(opts);
    expect(response.isError).not.toBe(true);
    const visible = JSON.stringify(response.content);
    const structured = JSON.stringify(response.structuredContent);
    expect(visible).toContain('Keep current');
    expect(visible).not.toContain('Use policy');
    expect(structured).not.toContain('Use policy');
    if (!('surgical' in opts) && !('includePaths' in opts)) {
      const metaPins = (response._meta?.decisionPins ?? []) as Array<{ decision: string; classification: string }>;
      expect(metaPins).toEqual(expect.arrayContaining([
        expect.objectContaining({ decision: 'Use policy', classification: 'SUPERSEDED' })
      ]));
    }
  }

  const query = executeTaskTool(root, ledger, 'hypersabmemory_task_grounded_query', {
    taskId: task.id,
    query: 'Does `retired.md` contain `Use policy`?'
  })!;
  expect(query.structuredContent.canAssert).toBe(false);

  const cli = (...args: string[]) => execFileSync(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd: root, encoding: 'utf8' });
  expect(cli('task', 'show', task.id)).not.toMatch(/^\s*Decisions:.*Use policy/m);
  const showJson = JSON.parse(cli('task', 'show', task.id, '--json'));
  expect(showJson.task.decisions).toEqual(['Keep current']);
  expect(showJson.context.decisionPins).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: 'Use policy', classification: 'SUPERSEDED' })
  ]));
  const handoff = cli('handoff', '--surgical', '--task', task.id);
  expect(handoff).toContain('Keep current');
  expect(handoff).not.toContain('Use policy');
  expect(readFileSync(join(root, '.hypersabmemory/tasks.json'))).toEqual(before);
  expect(ledger.get(task.id).decisions).toEqual(['Use policy', 'Keep current']);
}, 30000);

it('rejects a superseded decision even when both supporting files are current', () => {
  const { root, save, ledger, input } = fixture();
  save('decision.md', 'Decision: Use policy\n');
  save('constraint.md', 'Decision-Source: decision.md\nConstraint: Keep the original policy.\n');
  const task = ledger.checkpoint({
    ...input,
    sourcePaths: ['decision.md', 'constraint.md'],
    decisions: ['Use policy', 'Keep current'],
    supersededDecisions: ['Use policy']
  });
  const answer = executeTaskTool(root, ledger, 'hypersabmemory_task_grounded_query', {
    taskId: task.id,
    query: 'What constraint in `constraint.md` is recorded for the decision in `decision.md`?'
  })!;
  expect(answer.structuredContent).toMatchObject({ canAssert: false, status: 'INSUFFICIENT_EVIDENCE' });
  const restored = restoreTaskContext(root, task);
  expect(restored.decisionEvidence).toEqual([]);
  expect(restored.decisionPins[0].classification).toBe('SUPERSEDED');
  expect(restored.estimatedTokens).toBeLessThanOrEqual(600);
  const read = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: task.id, adaptive: true })!;
  expect(read.structuredContent.decisions).toEqual(['Keep current']);
  save('constraint.md', 'changed');
  expect(restoreTaskContext(root, task).sources[1].classification).toBe('DRIFTED');
});

it('does not reintroduce a retired decision through linked memories or numbered source excerpts', () => {
  const { root, save, ledger, input } = fixture();
  const prior = 'Use SQLite for task coordination.';
  save('Architecture.md', 'Decision: ' + prior + '\nRationale: Preserve atomic task transitions.\n');
  const memory = new TemporalMemoryEngine(root);
  memory.remember('decision', prior, [], { artifacts: ['Architecture.md'] });
  const task = ledger.checkpoint({
    ...input,
    sourcePaths: ['Architecture.md'],
    decisions: [prior, 'Keep current'],
    supersededDecisions: [prior],
    nextAction: 'Review Architecture.md:1'
  });
  const projection = projectTask(task);
  expect(projection.allowsStatement(`1| Decision: ${prior}`)).toBe(false);
  expect(projection.allowsStatement(`L2: ${prior}`)).toBe(false);
  expect(projection.allowsStatement(`1| Keep current`)).toBe(true);

  const restored = restoreTaskContext(root, task);
  expect(restored.capsule).not.toContain(prior);

  for (const opts of [{}, { compact: true }, { brief: true }, { adaptive: true }, { surgical: true }]) {
    const view = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...opts })!;
    expect(view.isError).not.toBe(true);
    expect(JSON.stringify(view.content)).not.toContain(prior);
    expect(JSON.stringify(view.structuredContent)).not.toContain(prior);
  }
  const answer = executeTaskTool(root, ledger, 'hypersabmemory_task_grounded_query', {
    taskId: task.id,
    query: 'What decision was recorded for task coordination?'
  })!;
  expect(answer.structuredContent.canAssert).toBe(false);
  expect(JSON.stringify(answer.content)).not.toContain(prior);
  expect(memory.getActive().some((r) => r.content === prior)).toBe(true);
});

it('filters superseded decisions before slicing surgical Prior notes and handles all-superseded clearing', () => {
  const { root, save, ledger, input } = fixture();
  save('active.ts', 'export const ok = 1;\n');
  const t1 = ledger.checkpoint({
    ...input,
    sourcePaths: ['active.ts'],
    decisions: ['Old one', 'Old two', 'Third active'],
    supersededDecisions: ['Old one', 'Old two']
  });
  const surgical = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: t1.id, surgical: true })!;
  expect(JSON.stringify(surgical.content)).toContain('Third active');
  expect(JSON.stringify(surgical.content)).not.toContain('Old one');
  expect(JSON.stringify(surgical.content)).not.toContain('Old two');

  const t2 = ledger.checkpoint({
    ...input,
    expectedRevision: t1.revision,
    leaseGeneration: t1.leaseGeneration,
    decisions: ['Only old'],
    supersededDecisions: ['Only old']
  });
  const briefAllRetired = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: t2.id, brief: true })!;
  expect(briefAllRetired.structuredContent.decisions).toBeUndefined();
  expect(briefAllRetired.structuredContent.decisionsStatus).toBeUndefined();
  const adaptiveAllRetired = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: t2.id, adaptive: true })!;
  expect(adaptiveAllRetired.structuredContent.decisions).toBeUndefined();

  const t3 = ledger.checkpoint({
    ...input,
    expectedRevision: t2.revision,
    leaseGeneration: t2.leaseGeneration,
    supersededDecisions: []
  });
  const briefCleared = executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: t3.id, brief: true })!;
  expect(briefCleared.structuredContent.decisions).toEqual(['Only old']);
});

it('suppresses exact superseded statements inside active Rationale, surgical excerpts, and linked memory rationale/guidance while preserving active evidence', () => {
  const { root, save, ledger, input } = fixture();
  const retired = 'Use SQLite for task coordination.';
  const active = 'Keep JSON task ledger';
  const activeMem = 'Validate lease generation before checkpoints.';
  save(
    'Architecture.md',
    `Decision: ${active}\nRationale: Replaced ${retired} because locks differed.\n`
  );
  save(
    'policy.md',
    `Decision: ${active}\nRationale: ${retired}\n`
  );
  save('notes.md', 'Decision: Separate clean note\nRationale: Verified clean rationale.\n');
  const memory = new TemporalMemoryEngine(root);
  memory.remember('decision', activeMem, [], {
    artifacts: ['Architecture.md'],
    intent: `Supersedes ${retired}`,
    errorsAndFixes: `Do not revert to ${retired}`
  });
  const t = ledger.createAndClaim({
    goal: 'Validate lease generation before checkpoints',
    agentId: 'A',
    acceptanceCriteria: ['ties pass'],
    sourceRefs: ['Architecture.md', 'notes.md'],
    decisions: [retired, active, 'Separate clean note']
  });
  const task = ledger.checkpoint({
    taskId: t.id,
    agentId: 'A',
    expectedRevision: t.revision,
    leaseGeneration: t.leaseGeneration,
    supersededDecisions: [retired],
    nextAction: 'Check Architecture.md:1'
  });

  // 1. restoreTaskContext preserves active decisionEvidence without leaking rationale & keeps labeled SUPERSEDED history.
  const restored = restoreTaskContext(root, task);
  const activeEv = restored.decisionEvidence.find((e) => e.decision === active);
  expect(activeEv).toBeDefined();
  expect(activeEv?.rationale).toBeUndefined();
  const cleanEv = restored.decisionEvidence.find((e) => e.decision === 'Separate clean note');
  expect(cleanEv?.rationale?.text).toBe('Verified clean rationale.');
  expect(restored.capsule).toContain(active);
  expect(restored.capsule).not.toContain(retired);
  expect(restored.decisionPins).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: retired, classification: 'SUPERSEDED' })
  ]));

  // 2. All MCP task_context modes exclude the superseded text while preserving active evidence & labeled _meta history.
  const call = (opts: object) => executeTaskTool(root, ledger, 'hypersabmemory_task_context', { taskId: task.id, ...opts })!;
  for (const opts of [
    {},
    { compact: true },
    { brief: true },
    { brief: true, includePaths: ['Architecture.md'] },
    { adaptive: true },
    { adaptive: true, selection: 'lightweight' },
    { surgical: true },
    { surgical: true, sliceMode: 'framing-only' }
  ]) {
    const view = call(opts);
    expect(view.isError).not.toBe(true);
    const contentText = JSON.stringify(view.content);
    const structuredText = JSON.stringify(view.structuredContent);
    expect(contentText).toContain(active);
    expect(contentText).not.toContain(retired);
    expect(structuredText).not.toContain(retired);
    if (!('surgical' in opts) && !('includePaths' in opts)) {
      const metaPins = (view._meta?.decisionPins ?? []) as Array<{ decision: string; classification: string }>;
      expect(metaPins).toEqual(expect.arrayContaining([
        expect.objectContaining({ decision: retired, classification: 'SUPERSEDED' })
      ]));
    }
  }

  // 3. brief retains the legitimate active memory statement while stripping leaking rationale/guidance fields.
  const brief = call({ brief: true });
  const briefMemories = (brief.structuredContent.memories ?? []) as Array<{ statement: string; rationale?: string; guidance?: string }>;
  const keptMem = briefMemories.find((m) => m.statement === activeMem);
  expect(keptMem).toBeDefined();
  expect(keptMem?.rationale).toBeUndefined();
  expect(keptMem?.guidance).toBeUndefined();

  // 4. task_grounded_query excludes the retired rationale while keeping original store untouched.
  const q = executeTaskTool(root, ledger, 'hypersabmemory_task_grounded_query', {
    taskId: task.id,
    query: 'What decision rationale was recorded in Architecture.md?'
  })!;
  expect(JSON.stringify(q.content)).not.toContain(retired);
  expect(JSON.stringify(q.structuredContent)).not.toContain(retired);

  // 5. CLI task show / handoff --surgical exclude retired text from active views while preserving labeled SUPERSEDED history.
  const cli = (...args: string[]) => execFileSync(process.execPath, [resolve('dist/cli/index.js'), ...args], { cwd: root, encoding: 'utf8' });
  const showText = cli('task', 'show', task.id);
  expect(showText).not.toMatch(/^\s*Decisions:.*Use SQLite for task coordination\./m);
  expect(showText).toContain(`SUPERSEDED · decision pins for ${retired}`);
  const showJson = JSON.parse(cli('task', 'show', task.id, '--json'));
  expect(showJson.context.decisionPins).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: retired, classification: 'SUPERSEDED' })
  ]));
  const handoff = cli('handoff', '--surgical', '--task', task.id);
  expect(handoff).toContain(active);
  expect(handoff).not.toContain(retired);

  // 6. Original ledger & memory store remain completely intact.
  const rawMem = memory.getActive().find((r) => r.content === activeMem);
  expect(rawMem?.intent).toBe(`Supersedes ${retired}`);
  expect(rawMem?.errorsAndFixes).toBe(`Do not revert to ${retired}`);
}, 30000);

it('uses deterministic word-boundary matching without semantic inference', () => {
  const { ledger, input } = fixture();
  const task = ledger.checkpoint({
    ...input,
    decisions: ['v1', 'Keep v10'],
    supersededDecisions: ['v1']
  });
  const projection = projectTask(task);
  expect(projection.allowsStatement('Rationale: v1')).toBe(false);
  expect(projection.allowsStatement('1| Rationale: Use v1.')).toBe(false);
  expect(projection.allowsStatement('Rationale: Keep v10')).toBe(true);
  expect(projection.allowsStatement('Rationale: Migrate to v1beta')).toBe(true);
});

it('qualifies VERIFIED, DRIFTED, and SUPERSEDED decision pin lines by scope without retiring separate task copies', () => {
  const { root, save, ledger } = fixture();
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  const statement = 'Use flat rate 5% for discountRule.';
  save('src/discount.ts', 'export const rate = 0.05;\n');
  save('docs/discount.md', `Decision: ${statement}\n`);

  const engine = new TemporalMemoryEngine(root);
  const mem = engine.remember('decision', statement, [], {
    artifacts: ['src/discount.ts', 'docs/discount.md']
  });
  engine.supersedeDecision(mem.id, {
    content: 'Use tiered discount table.',
    reason: 'Policy updated in workspace memory'
  });

  // Task independently holds the same statement with current matching file pins.
  const task = ledger.create({
    goal: 'Keep discount rule aligned',
    acceptanceCriteria: ['verify'],
    sourceRefs: ['src/discount.ts', 'docs/discount.md'],
    decisions: [statement]
  });

  const restored = restoreTaskContext(root, task);
  expect(restored.decisionPins).toEqual([
    { decision: statement, classification: 'VERIFIED', paths: ['docs/discount.md'] }
  ]);
  expect(restored.decisionsStatus).toBe('reported_unverified');
  // CLI rendering must qualify byte-match scope and never claim the decision itself is verified.
  const cliShow = execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', 'show', task.id], {
    cwd: root,
    encoding: 'utf8'
  });
  expect(cliShow).toContain('VERIFIED · linked task file matches · decision unassessed · ' + statement);
  expect(cliShow).toContain('VERIFIED (bytes match) · src/discount.ts');
  expect(cliShow).toContain('pins match');
  expect(cliShow).not.toContain('VERIFIED · decision pins for ');

  // Unlinked decision falls back to task file pins and labels that scope accurately.
  const unlinkedTask = ledger.create({
    goal: 'Unlinked decision scope',
    acceptanceCriteria: ['verify'],
    sourceRefs: ['src/discount.ts'],
    decisions: ['Retry limit stays 3']
  });
  const cliUnlinked = execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', 'show', unlinkedTask.id], {
    cwd: root,
    encoding: 'utf8'
  });
  expect(cliUnlinked).toContain('VERIFIED · task file bytes match · decision unassessed · Retry limit stays 3');

  // Missing file and unresolved conflict produce accurate DRIFTED reasons.
  const missingTask = ledger.create({
    goal: 'Missing evidence check',
    acceptanceCriteria: ['verify'],
    sourceRefs: ['src/discount.ts'],
    decisions: ['Keep missing check']
  });
  rmSync(join(root, 'src/discount.ts'));
  const cliMissing = execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', 'show', missingTask.id], {
    cwd: root,
    encoding: 'utf8'
  });
  expect(cliMissing).toContain('DRIFTED (missing) · src/discount.ts');
  expect(cliMissing).toContain('DRIFTED · task evidence missing · decision unassessed · Keep missing check');

  const conflictTask = ledger.create({
    goal: 'Conflict check',
    acceptanceCriteria: ['verify'],
    sourceRefs: ['docs/discount.md'],
    decisions: [statement],
    openIssues: ['Conflicting pricing requirements reported']
  });
  const cliConflict = execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', 'show', conflictTask.id], {
    cwd: root,
    encoding: 'utf8'
  });
  expect(cliConflict).toContain('DRIFTED · task conflict unresolved · decision unassessed · ' + statement);

  // Task-local retirement clarifies task scope while preserving the SUPERSEDED prefix.
  const claimed = ledger.claimWithSession({ taskId: task.id, agentId: 'tester' });
  ledger.checkpoint({
    taskId: task.id,
    agentId: 'tester',
    sessionId: claimed.leaseSession.sessionId,
    leaseToken: claimed.leaseSession.leaseToken,
    expectedRevision: claimed.task.revision,
    leaseGeneration: claimed.task.leaseGeneration,
    supersededDecisions: [statement]
  });
  const cliSuperseded = execFileSync(process.execPath, [resolve('dist/cli/index.js'), 'task', 'show', task.id], {
    cwd: root,
    encoding: 'utf8'
  });
  expect(cliSuperseded).toContain(`SUPERSEDED · decision pins for ${statement}`);
  expect(cliSuperseded).toContain('task-scoped; separate from workspace memory');
}, 30000);
