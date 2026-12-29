import { TaskLedger } from '../src/memory/taskLedger.js';
import { readFileSync, renameSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cases from './inspector-cases.json';
import { inspectRequest } from '../src/harness/inspectRequest.js';
import { RequestTrace, requests } from '../src/harness/requestTrace.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { HybridSearchEngine } from '../src/memory/hybridSearch.js';
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
import { captureTaskSources } from '../src/harness/taskSources.js';
import { getToolsForProfile } from '../src/mcp/toolSchemas.js';

const dirs: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'inspect-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('request inspector', () => {
  it.each(cases)('%s / %s / %s', async (word, route, query, reason) => {
    const root = workspace();
    const memory = new TemporalMemoryEngine(root);
    for (const path of ['a.ts', 'b.ts']) memory.remember('decision', word + ' bounded policy CANARY', [], { artifacts: [path] });
    const report = await inspectRequest(root, { route, query });
    const json = JSON.stringify(report);
    expect(json).not.toContain('CANARY');
    expect(json).not.toContain(root);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(16384);
    expect([report.outcome, ...report.stages.flatMap(s => [s.stage, s.reason])]).toContain(reason);
  });
  it('separates modified history from current assertions, never returns source payloads', async () => {
    const root = workspace();
    const file = join(root, 'config.json');
    writeFileSync(file, '{"limit":3}');
    const memory = new TemporalMemoryEngine(root);
    const id = memory.remember('decision', 'config.json limit 3', [], { evidence: captureTaskSources(root, ['config.json']).map(s => ({ ...s, capturedAt: new Date().toISOString() })) }).id;
    const request = { route: 'query_evidence', expected: id, query: 'What is the value of `limit` in `config.json`?' };
    writeFileSync(file, '{"limit":"SOURCE_CANARY"}');
    const report = await inspectRequest(root, request);
    expect(report.outcome).toBe('VERIFIED_ASSERTION');
    expect(JSON.stringify(report)).toContain('modified');
    expect(JSON.stringify(report)).not.toContain('SOURCE_CANARY');
    rmSync(file);
    expect((await inspectRequest(root, request)).outcome).not.toBe('VERIFIED_ASSERTION');
  });
  it('isolates concurrent roots and rejects sensitive malformed requests', async () => {
    const a = workspace(), b = workspace();
    const m = new TemporalMemoryEngine(a);
    const old = m.remember('decision', 'private CANARY secret');
    const live = m.supersedeDecision(old.id, { content: 'replacement CANARY' });
    const query = { route: 'query', query: 'CANARY', expected: live.id };
    const responses = await Promise.all([a,b].map(root => inspectRequest(root, query)));
    expect(responses.map(r => r.delivered.target)).toEqual(['DELIVERED','NOT_CONFIRMED']);
    expect(responses[0].traceId).not.toBe(responses[1].traceId);
    m.forget(live.id);
    const absent = await inspectRequest(a, query);
    expect(absent.outcome).toBe('NO_LEXICAL_MATCH');
    for (const input of [null, [], { route: 'remember' }, { ...query, query: 'x'.repeat(513) }, { ...query, path: a }])
      expect((await inspectRequest(a, input)).outcome).toBe('INVALID_REQUEST');
    const text = JSON.stringify([...responses,absent]);
    for (const needle of ['CANARY',old.id,live.id,'private',a,b]) expect(text).not.toContain(needle);
  });
  it('bounds output, handles Unicode and isolates observer failures', async () => {
    const root = workspace();
    new TemporalMemoryEngine(root).remember('general','retry CANARY');
    const h = new HybridSearchEngine(root);
    const failing = { member: () => 1, event: () => { throw Error('CANARY'); } };
    expect(requests.run(failing, () => h.search('retry'))).toEqual(h.search('retry'));
    const t = new RequestTrace();
    for(let i=0;i<500;i++) t.event('test', { index:i });
    const result = t.finish('query','SELECTED',{});
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16384);
    expect((await inspectRequest(root,{route:'query',query:'🚀!?'})).outcome).toBe('NO_LEXICAL_MATCH');
  });
  it('keeps MCP schemas opt-in, full only, and accounts for sorting and clipping', async () => {
    const root = workspace();
    const m = new TemporalMemoryEngine(root);
    const path = m.remember('decision','Timeout.',[],{ artifacts:['src/order.ts'] });
    m.remember('decision','order order retry retry retry src order ts retry');
    const server = new HyperSABMemoryMcpServer(root);
    const previous = process.env.HYPERSABMEMORY_INSPECT;
    try {
      delete process.env.HYPERSABMEMORY_INSPECT;
      const base = getToolsForProfile('full');
      const relay = getToolsForProfile('relay');
      process.env.HYPERSABMEMORY_INSPECT = '1';
      expect(getToolsForProfile('full').slice(0,-1)).toEqual(base);
      expect(getToolsForProfile('relay')).toEqual(relay);
      const res = await server.dispatchToolCall('hypersabmemory_inspect',{route:'query',query:'src/order.ts retry',expected:path.id});
      const trace = JSON.parse(res.content[0].text);
      const rows = trace.stages.find((s: { stage: string }) => s.stage === 'BM25').rows;
      expect(rows[0].exactPath).toBe(true);
      expect(rows[0].raw).toBeLessThan(rows[1].raw);
      expect(trace.delivered.members[0]).toBe(rows[0].member);
      for (const route of ['full','handoff']) {
        const r = await inspectRequest(root,{ route });
        expect(r.delivered.estimatedTokens).toBeLessThanOrEqual(route === 'full' ? 1500 : 600);
      }
    } finally {
      if(previous === undefined) delete process.env.HYPERSABMEMORY_INSPECT;
      else process.env.HYPERSABMEMORY_INSPECT = previous;
    }
  });
});

it('pins the selected task revision across changes, rename and exact restoration', async () => {
  const root = workspace();
  const path = join(root, 'config.json');
  const query = 'What is the value of `limit` in `config.json`?';
  writeFileSync(path, '{"limit":3}');
  const task = new TaskLedger(root).create({ goal:'Review CANARY', acceptanceCriteria:['Check limit'], sourceRefs:['config.json'] });
  const run = () => inspectRequest(root, { route:'task_grounded_query', taskId:task.id, query });
  const fresh = await run();
  expect(fresh.outcome).toBe('VERIFIED_ASSERTION');
  expect(fresh.stages).toContainEqual(expect.objectContaining({ stage:'task projection', revision:task.revision }));
  writeFileSync(path, '{"limit":7}');
  expect((await run()).outcome).toBe('STALE_EVIDENCE');
  renameSync(path, path+'.old');
  expect((await run()).outcome).toBe('STALE_EVIDENCE');
  writeFileSync(path, '{"limit":3}');
  expect((await run()).outcome).toBe('VERIFIED_ASSERTION');
  expect(JSON.stringify(fresh)).not.toContain('CANARY');
});

it('keeps the unreleased examples and packaged dashboard image in sync', () => {
  const workflow = readFileSync('docs/WORKFLOWS.md','utf8');
  expect(workflow).toContain('HYPERSABMEMORY_INSPECT=1');
  expect(workflow).toContain('dashboard-inspector.png');
  expect(readFileSync('docs/dashboard-inspector.png').subarray(1,4).toString()).toBe('PNG');
  expect(JSON.parse(readFileSync('package.json','utf8')).files).toContain('docs/dashboard-inspector.png');
});

it('keeps task failures opaque and reports the actual memory and graph cutoffs', async () => {
  const root = workspace();
  const bad = await inspectRequest(root, {route:'task_grounded_query',taskId:'QUARANTINE_CANARY',query:'retry'});
  expect(bad.outcome).toBe('READ_FAILED');
  expect(JSON.stringify(bad)).not.toContain('CANARY');
  const m = new TemporalMemoryEngine(root);
  for (let i=0;i<11;i++) m.remember('decision','retry number '+i);
  const all = await inspectRequest(root, {route:'query',query:'retry'});
  expect(all.stages).toContainEqual(expect.objectContaining({graphSkipped:true}));
  expect(all.delivered.members).toHaveLength(10);
  const graph = await inspectRequest(root,{route:'graph',query:'retry'});
  expect(graph.outcome).toBe('EMPTY');
});
