import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRequest } from '../src/harness/inspectRequest.js';
import { requests, RequestTrace } from '../src/harness/requestTrace.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { ContextHarness } from '../src/harness/contextHarness.js';
import { buildHandoffBrief } from '../src/cli/handoffCommand.js';
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const dirs: string[] = [];
function root() {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const query = 'webhook retry policy';
function fixture() {
  const dir = root();
  const memory = new TemporalMemoryEngine(dir);
  const save = (content = query, path = 'worker.ts') => memory.remember('decision', content, [], { artifacts: [path] });
  const expected = save().id;
  const server = new HyperSABMemoryMcpServer(dir);
  const read = (route: string, input = query, id = expected) => inspectRequest(dir, { route, query: input, expected: id }, server);
  const header = async (full: boolean) => (await server.dispatchToolCall('hypersabmemory_get_context', { query, full })).content[0].text;
  return { dir, memory, save, expected, read, header };
}
function taskFixture() {
  const f = fixture();
  const path = join(f.dir,'a.json');
  const write = (value: number) => writeFileSync(path, JSON.stringify({limit:value}));
  write(3);
  const ledger = new TaskLedger(f.dir);
  const task = ledger.createAndClaim({ goal:'Change setting', acceptanceCriteria:['Check limit'], agentId:'A',
    sourceRefs:['a.json'], decisions:[query] });
  const input = { taskId:task.id, agentId:'A', expectedRevision:task.revision, leaseGeneration:task.leaseGeneration };
  const ask = (taskId = task.id) => inspectRequest(f.dir, { route:'task_grounded_query', taskId,
    query:'What is the value of `limit` in `a.json`?' });
  return { ...f, ledger, input, ask, task, path, write };
}
type Report = Awaited<ReturnType<typeof inspectRequest>>;
function stage(r: Report, name: string) {
  const s = r.stages.find(s => s.stage === name);
  expect(s, name).toBeDefined();
  return s!;
}
it('idle literal matches the serialized MCP text', async () => {
  const f = fixture();
  expect(await f.header(false)).toBe(query);
  expect((await f.read('idle')).delivered).toMatchObject({ members:[1], target:'DELIVERED', bytes:20 });
});
it('full header maps a complete fact to its final member', async () => {
  const f = fixture(), text = await f.header(true), r = await f.read('full');
  expect(text.split('\n').some(l => l.endsWith('[decision] '+query))).toBe(true);
  expect(r.delivered).toMatchObject({target:'DELIVERED',members:[1],bytes:Buffer.byteLength(text)});
});
it('handoff maps a rendered projected fact', async () => {
  const f = fixture();
  expect(await buildHandoffBrief(f.dir,{})).toContain('- [decision] '+query);
  expect((await f.read('handoff')).delivered).toMatchObject({members:[1],target:'DELIVERED',provenance:'projected_facts_only'});
});
it('handoff budget drops a selected oversized fact', async () => {
  const f = fixture(), long = 'X'.repeat(3000), id = f.save(long).id;
  f.memory.forget(f.expected);
  const r = await f.read('handoff','',id);
  expect(await buildHandoffBrief(f.dir,{})).not.toContain(long);
  expect(stage(r,'sections').sections).toContainEqual(expect.objectContaining({role:'facts',excluded:1,omitted:true}));
  expect(r.delivered.target).toBe('NOT_CONFIRMED');
});
it('identical content at a second path does not confer header membership', async () => {
  const f = fixture(), second = f.save(query,'other.ts');
  const r = await f.read('full',query,second.id);
  expect(stage(r,'facts').deduplicated).toBe(1);
  expect(r.delivered.members).toEqual([1]);
  expect([r.delivered.target,(await f.read('full')).delivered.target].sort()).toEqual(['DELIVERED','NOT_CONFIRMED']);
});
it('a summary fragment does not confer fact membership', async () => {
  const f = fixture(), id = f.save('CANARY '+'word '.repeat(600)).id;
  expect(await f.header(true)).toContain('CANARY');
  expect((await f.read('full',query,id)).delivered.target).toBe('NOT_CONFIRMED');
});
it('an unfinished task routes idle to the full header', async () => {
  const f = taskFixture(), r = await f.read('idle');
  expect(await f.header(false)).toContain('[CONTEXT BLOCK]');
  expect(stage(r,'header').members).toEqual([1]);
  expect(r.delivered.target).toBe('DELIVERED');
});
it('absent store short circuits idle',async()=>expect((await inspectRequest(root(),{route:'idle',query})).stages[0].reason).toBe('NO_STORE'));
it('empty idle query is too broad',async()=>expect(stage(await fixture().read('idle',''),'idle').reason).toBe('QUERY_TOO_BROAD'));
it('idle refuses multiple matching phrases',async()=>{
  const f=fixture(); f.save(query+' extended');
  expect(await f.header(false)).toBe('');
  expect(stage(await f.read('idle'),'idle').reason).toBe('AMBIGUOUS_IDLE_MATCH');
});
it('idle rejects oversized literal',async()=>{
  const f=fixture(); f.save('large record '+'x'.repeat(401));
  expect(stage(await f.read('idle','large record'),'idle').reason).toBe('CONTENT_LIMIT');
});
it('idle requires contiguous phrase',async()=>expect(stage(await fixture().read('idle','webhook policy'),'idle').reason).toBe('NO_LEXICAL_MATCH'));
it('list rejects separated words',async()=>expect((await fixture().read('list','webhook policy')).outcome).toBe('NO_LEXICAL_MATCH'));
it('list accepts a category match',async()=>expect((await fixture().read('list','decision')).delivered.target).toBe('DELIVERED'));
it('memory accepts separated terms',async()=>expect((await fixture().read('memory','webhook policy')).delivered.target).toBe('DELIVERED'));
it('stopword fallback finds literal text',async()=>{
  const f=fixture(), id=f.save('the sample').id;
  expect((await f.read('memory','the',id)).delivered.target).toBe('DELIVERED');
});
it('out of vocabulary target misses postings',async()=>expect(stage(await fixture().read('memory','redelivery'),'BM25').target).toBe('NO_LEXICAL_MATCH'));
it('exact path precedes raw lexical strength',async()=>{
  const f=fixture(); f.save('worker worker worker retry retry retry','other.md');
  expect(stage(await f.read('memory','worker.ts retry'),'BM25').rows).toMatchObject([{aheadBy:'exact path'},{exactPath:false}]);
});
it('ties preserve posting order',async()=>{
  const f=fixture(); f.save(query,'second.ts');
  expect(stage(await f.read('memory'),'BM25').rows).toMatchObject([{aheadBy:'stable order'},{rank:2}]);
});
it('fusion drops duplicate provenance',async()=>{
  const f=fixture(), id=f.save(query,'second.ts').id, r=await f.read('dashboard',query,id);
  expect(stage(r,'DUPLICATE').target).toBe(true);
  expect(r.delivered.target).toBe('NOT_CONFIRMED');
});
it('full memory page skips graph and excludes rank eleven',async()=>{
  const f=fixture(); let id='';
  for(let i=0;i<10;i++) id=f.save(query,'copy'+i+'.ts').id;
  const r=await f.read('query',query,id);
  expect(stage(r,'memory first').graphSkipped).toBe(true);
  expect(stage(r,'BM25').target).toBe('RESULT_LIMIT');
});
it('graph fills spare slots',async()=>{
  const f=fixture();writeFileSync(join(f.dir,'graph.json'),JSON.stringify({nodes:[{name:query,type:'symbol'}]}));
  expect((await f.read('query')).delivered.members).toHaveLength(2);
});
it('corrupt graph is distinguished from lexical failure',async()=>{
  const f=fixture();writeFileSync(join(f.dir,'graph.json'),'{');
  expect(stage(await f.read('graph'),'graph').corrupt).toBe(true);
});
it('missing graph returns empty',async()=>expect((await fixture().read('graph')).outcome).toBe('EMPTY'));
it('forgotten target stays opaque',async()=>{
  const f=fixture();f.memory.forget(f.expected);
  expect(stage(await f.read('memory'),'BM25').target).toBe('UNAVAILABLE');
});
it('superseded memory does not enter handoff facts',async()=>{
  const f=fixture();f.memory.supersedeDecision(f.expected,{content:'New policy'});
  expect(await buildHandoffBrief(f.dir,{})).not.toContain(query);
  expect((await f.read('handoff')).delivered.target).toBe('NOT_CONFIRMED');
});
it('modified pinned scalar abstains',async()=>{const f=taskFixture();f.write(4);expect((await f.ask()).outcome).toBe('STALE_EVIDENCE')});
it('deleted source is missing',async()=>{const f=taskFixture();rmSync(f.path);expect(stage(await f.ask(),'current verification').missing).toBe(1)});
it('identical restoration verifies',async()=>{const f=taskFixture();f.write(4);f.write(3);expect((await f.ask()).outcome).toBe('VERIFIED_ASSERTION')});
it('rename cannot silently rebind a pin',async()=>{const f=taskFixture();renameSync(f.path,f.path+'.old');expect((await f.ask()).outcome).toBe('STALE_EVIDENCE')});
it('checkpoint revision is observed',async()=>{
  const f=taskFixture(), next=f.ledger.checkpoint(f.input);
  expect(stage(await f.ask(),'task projection').revision).toBe(next.revision);
});
it('quarantine contents stay private',async()=>{
  const f=taskFixture();f.ledger.checkpoint({...f.input,rejectedApproaches:[{hypothesis:'CANARY',targetFiles:['a.json'],failureSignature:'NEVER_EMIT'}]});
  const r=await f.ask();expect(stage(r,'task projection').quarantines).toBe(1);expect(JSON.stringify(r)).not.toMatch(/CANARY|NEVER_EMIT/);
});
it('mixed statements retain only the surviving fact in handoff',async()=>{
  const f=taskFixture(), id=f.save(query+'; Keep audit logs.').id;
  f.ledger.checkpoint({...f.input,supersededDecisions:[query]});
  const brief=await buildHandoffBrief(f.dir,{});
  expect(brief).toContain('Keep audit logs.');expect(brief.split('## Top active facts')[1]).not.toContain(query);
  expect(brief).toContain('SUPERSEDED');
  expect((await f.read('handoff','',id)).delivered.target).toBe('DELIVERED');
});
it('foreign task ID cannot cross workspaces',async()=>expect((await taskFixture().ask(taskFixture().task.id)).outcome).toBe('READ_FAILED'));
it('task selector is required for grounded reads',async()=>expect((await fixture().read('task_grounded_query')).outcome).toBe('INVALID_REQUEST'));
it('nonexistent handoff task cannot fall back',async()=>expect((await inspectRequest(root(),{route:'handoff',taskId:'missing'})).delivered.reason).toBe('TASK_SCOPE_UNSUPPORTED'));
it('known task cannot silently select another active task',async()=>{
  const f=taskFixture(); f.ledger.create({goal:'Second',acceptanceCriteria:['Compare']});
  expect((await inspectRequest(f.dir,{route:'handoff',taskId:f.task.id})).delivered.reason).toBe('TASK_SCOPE_UNSUPPORTED');
});
it('an ambiguous task prefix is rejected before any resolution', async () => {
  const f = taskFixture();
  const second = f.ledger.create({ goal: 'Second', acceptanceCriteria: ['Compare'] });
  const taskId = 'task_';
  expect([f.task.id, second.id].every(id => id.startsWith(taskId))).toBe(true);
  const r = await inspectRequest(f.dir, { route:'handoff', taskId });
  expect(r).toMatchObject({ outcome:'INVALID_REQUEST', stages:[], delivered:{ reason:'TASK_SCOPE_UNSUPPORTED' } });
});
it('unsupported task scope cannot reach global search',async()=>expect((await inspectRequest(root(),{route:'query',query,taskId:'abc'})).outcome).toBe('INVALID_REQUEST'));
it('untrusted extra fields are rejected',async()=>expect((await inspectRequest(root(),{route:'query',query,path:'secret'})).outcome).toBe('INVALID_REQUEST'));
it('protected overflow warns when a shorter item survives',()=>{
  const t=new RequestTrace();
  const text=requests.run(t,()=>TokenCompressor.compressStructuredSections([{id:'tasks',protect:true,items:['x'.repeat(100),'ok']}],5));
  expect(text).toBe('ok');
  expect(stage(t.finish('handoff','SELECTED',{}),'sections').sections).toMatchObject([{excluded:1,ordinals:[1],warning:expect.stringContaining('TOKEN_BUDGET')}]);
});
it('minimal header refuses to infer provenance from repeated text',()=>{
  const t=new RequestTrace(); t.facts=[{member:1,start:0,end:3}];
  requests.run(t,()=>new ContextHarness(40).generateHeader({workspaceName:'abc',modifiedFiles:[],contextBlock:'abc'}));
  expect(t.rendered).toBeUndefined();
});
it('truncation preserves final membership',()=>{
  const t=new RequestTrace(); t.event('big',{n:'x'.repeat(20000)});
  expect(t.finish('query','SELECTED',{members:[1]})).toMatchObject({truncated:true,delivered:{members:[1]}});
});
it('observer failure preserves rendered handoff',async()=>{
  const f=fixture(), normal=await buildHandoffBrief(f.dir,{});
  const t=new RequestTrace(); t.event=()=>{throw Error('observer')};
  expect(await requests.run(t,()=>buildHandoffBrief(f.dir,{}))).toBe(normal);
});
it('concurrent reads isolate identical text across roots',async()=>{
  const a=fixture(), b=fixture();
  const results=await Promise.all([a.read('full'),b.read('full',query,a.expected)]);
  expect(results.map(r=>r.delivered.target)).toEqual(['DELIVERED','NOT_CONFIRMED']);
});

it('conflicting pinned scalar values block assertions', async()=>{
  const f=fixture();
  writeFileSync(join(f.dir,'one.json'),'{"limit":1}');
  writeFileSync(join(f.dir,'two.json'),'{"limit":2}');
  const task=new TaskLedger(f.dir).create({goal:'Check limit',acceptanceCriteria:['Review'],sourceRefs:['one.json','two.json']});
  const r=await inspectRequest(f.dir,{route:'task_grounded_query',taskId:task.id,query:'What is the limit configured?'});
  expect(r.outcome).toBe('CONFLICT');
  expect(stage(r,'current verification').assertions).toBe(0);
});

it('a clipped line never becomes a delivered fact',()=>{
  const t=new RequestTrace();
  t.facts=[{member:1,start:0,end:10},{member:2,start:11,end:5000},{member:3,start:5001,end:6000}];
  const header=requests.run(t,()=>new ContextHarness(900).generateHeader({
    workspaceName:'clip',modifiedFiles:[],contextBlock:'x'.repeat(6000)
  }));
  expect(header).toContain('Compressed');
  expect(stage(t.finish('full','SELECTED',{}),'header')).toMatchObject({members:[1],clipped:[2],omitted:[3]});
});
