import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runRelayBench } from '../src/eval/relayBench.js';
import { RelayTrace, type BenchRequest, type BenchTurn } from '../src/eval/relayCodex.js';
import { credit, drift, fixture, idle, notice, provider, trap } from '../src/eval/relayFixture.js';

const request = { cwd: process.cwd(), prompt: '', context: '', files: ['a.js', 'b.js'] };
const usage = (inputTokens: number, outputTokens: number) => ({inputTokens, outputTokens, cachedInputTokens: 50});
const command = (id: string) => ({ type:'commandExecution', id, exitCode:0, command:'Get-Content a.js,b.js; node check.js' });

describe('provider accounting', () => {
  it('records ordered calls and the final answer without double-counting cached input or parallel responses', () => {
    const trace = new RelayTrace(request);
    trace.item(command('1'),false);
    trace.item(command('1'),true);
    trace.usage(usage(100,10),usage(100,10));
    trace.usage(usage(100,10),usage(100,10));
    trace.item(command('2'),false);
    trace.item(command('3'),true);
    trace.usage(usage(205,16),usage(105,6));
    trace.item(command('2'),true);
    trace.item({type:'agentMessage', id:'answer',text:'Done'},true);
    trace.usage(usage(315,20),usage(110,4));
    const done = trace.finish('model');
    expect(done.tokens).toBe(335);
    expect(done.tools.map(t => t.tokens)).toEqual([110,null,null]);
    expect(done.tools[0].reads).toEqual(['a.js','b.js']);
    expect(done.responses.map(r => r.calls)).toEqual([[1],[2,3],[]]);
  });

  it('fails closed on blocked, incomplete or non-reconciling telemetry', () => {
    const trace = new RelayTrace(request);
    expect(() => trace.item({...command('1'),exitCode:undefined},true)).toThrow(/Blocked/);
    expect(() => trace.finish('model')).toThrow(/Incomplete/);
    expect(() => trace.usage(usage(110,5),usage(100,5))).toThrow(/Incomplete/);
  });

  it('P0: rejects missing terminal usage while retaining partial measurement status', () => {
    const trace = new RelayTrace(request);
    trace.item(command('1'), true);
    trace.usage(usage(100, 5), usage(100, 5));
    trace.item({ type: 'agentMessage', id: 'final', text: 'Done', phase: 'final_answer' }, true);
    expect(trace.getTelemetryStatus()).toMatchObject({
      complete: false,
      status: 'unverified',
      responseCount: 1,
      toolCount: 1
    });
    expect(() => trace.finish('model')).toThrow(/Missing terminal usage/);
  });

  it('P0: rejects missing intermediate usage (delta mismatch and post-tool agentMessage)', () => {
    const t1 = new RelayTrace(request);
    t1.item(command('1'), true);
    t1.item({ type: 'agentMessage', id: 'final', text: 'Done' }, true);
    expect(() => t1.usage(usage(220, 10), usage(120, 5))).toThrow(/delta mismatch/);

    const t2 = new RelayTrace(request);
    t2.item(command('1'), true);
    t2.item({ type: 'agentMessage', id: 'final', text: 'Done' }, true);
    t2.usage(usage(120, 5), usage(120, 5));
    expect(() => t2.finish('model')).toThrow(/Post-tool agentMessage/);

    const t3 = new RelayTrace(request);
    t3.item(command('1'), true);
    t3.usage(usage(100, 5), usage(100, 5));
    t3.item(command('2'), true);
    t3.item({ type: 'agentMessage', id: 'final', text: 'Done' }, true);
    t3.usage(usage(220, 10), usage(120, 5));
    expect(() => t3.finish('model')).toThrow(/Post-tool agentMessage/);
  });

  it('P0: handles duplicate usage idempotently and rejects conflicting or out-of-order usage', () => {
    const trace = new RelayTrace(request);
    trace.item(command('1'), true);
    trace.usage(usage(100, 5), usage(100, 5));
    trace.usage(usage(100, 5), usage(100, 5)); // consecutive duplicate
    trace.item({ type: 'agentMessage', id: 'final', text: 'Done' }, true);
    trace.usage(usage(220, 10), usage(120, 5));
    trace.usage(usage(100, 5), usage(100, 5)); // delayed exact replay of earlier snapshot
    const done = trace.finish('model');
    expect(done.tokens).toBe(230);
    expect(done.telemetry).toMatchObject({ complete: true, status: 'verified', duplicateUsageCount: 2 });

    const conflict = new RelayTrace(request);
    conflict.item(command('1'), true);
    conflict.usage(usage(100, 5), usage(100, 5));
    expect(() => conflict.usage(usage(100, 5), { inputTokens: 90, outputTokens: 5, cachedInputTokens: 50 }))
      .toThrow(/conflicting duplicate/);

    const ooo = new RelayTrace(request);
    ooo.item(command('1'), true);
    ooo.item({ type: 'agentMessage', id: 'final', text: 'Done' }, true);
    expect(() => ooo.usage(usage(220, 10), usage(120, 5))).toThrow(/delta mismatch/);
  });

  it('P0: handles multiple tools, intermediate agentMessages, preamble messages, and duplicate/unobserved items', () => {
    // Preamble commentary + tool 1 + delayed completion of preamble + final answer
    const t1 = new RelayTrace(request);
    t1.item({ type: 'agentMessage', id: 'pre', text: 'Checking', phase: 'commentary' }, false);
    t1.item(command('1'), false);
    t1.item(command('2'), false);
    t1.item(command('1'), true);
    t1.item(command('2'), true);
    t1.item({ type: 'agentMessage', id: 'pre', text: 'Checking', phase: 'commentary' }, true);
    t1.item({ type: 'agentMessage', id: 'pre', text: 'Checking', phase: 'commentary' }, true); // duplicate item/completed
    t1.usage(usage(100, 5), usage(100, 5));
    // Two agentMessage items in one response without tool calls must NOT be falsely rejected
    t1.item({ type: 'agentMessage', id: 'm1', text: 'Part 1', phase: 'partial_answer' }, true);
    t1.item({ type: 'agentMessage', id: 'm2', text: 'Part 2', phase: 'final_answer' }, true);
    t1.usage(usage(220, 10), usage(120, 5));
    t1.reconcileTurnItems([{ type: 'agentMessage', id: 'm2', text: 'Part 2' }, command('1'), command('2')]);
    const done1 = t1.finish('model');
    expect(done1.responses.map(r => r.calls)).toEqual([[1, 2], []]);
    expect(done1.tools.map(t => t.tokens)).toEqual([null, null]);

    // Standalone intermediate agentMessage response between tools (like historical shiftgrid-python)
    const t2 = new RelayTrace(request);
    t2.item(command('1'), true);
    t2.usage(usage(100, 5), usage(100, 5));
    t2.item({ type: 'agentMessage', id: 'mid', text: 'Thinking' }, true);
    t2.usage(usage(160, 8), usage(60, 3));
    t2.item(command('2'), true);
    t2.usage(usage(270, 14), usage(110, 6));
    t2.item({ type: 'agentMessage', id: 'end', text: 'Done' }, true);
    t2.usage(usage(390, 19), usage(120, 5));
    expect(t2.finish('model').responses.map(r => r.calls)).toEqual([[1], [], [2], []]);

    // Unobserved item in turn.items must fail closed
    const t3 = new RelayTrace(request);
    t3.item(command('1'), true);
    t3.usage(usage(100, 5), usage(100, 5));
    t3.item({ type: 'agentMessage', id: 'end', text: 'Done' }, true);
    t3.usage(usage(220, 10), usage(120, 5));
    t3.reconcileTurnItems([{ type: 'agentMessage', id: 'missed', text: 'Hidden' }]);
    expect(() => t3.finish('model')).toThrow(/unobserved/);
  });

  it('P0: supports a final response without tool calls and rejects it when usage is omitted', () => {
    const ok = new RelayTrace(request);
    ok.item({ type: 'agentMessage', id: 'direct', text: '42', phase: 'final_answer' }, true);
    ok.usage(usage(100, 5), usage(100, 5));
    const done = ok.finish('model');
    expect(done).toMatchObject({ answer: '42', tokens: 105, tools: [], telemetry: { complete: true, status: 'verified' } });

    const missing = new RelayTrace(request);
    missing.item({ type: 'agentMessage', id: 'direct', text: '42', phase: 'final_answer' }, true);
    expect(() => missing.finish('model')).toThrow(/Missing usage telemetry/);
  });
});

function scripted({cwd, prompt, context, observe}: BenchRequest): BenchTurn {
  const a = prompt.includes('investigation phase');
  const shipment = prompt.includes('shipment');
  const answer = prompt.includes('6*7') ? '42' : shipment ? 'Use the parcel ID in src/dispatch/notice.js:4' :
    a ? 'Use netMinor in src/settlement/credit.js:5' : 'Updated settlement.';
  const tools: BenchTurn['tools'] = [];
  function call(output: string) {
    tools.push({type:'commandExecution',command:'node --test',reads:[],writes:[],tokens:100,response:tools.length + 1});
    observe?.(output);
  }
  if (a) {
    call(shipment ? '# pass 4\nE_PARCEL_SUPPRESSED' : 'netMinor');
  } else if (answer === '42') {
    call('42');
  } else if (shipment) {
    if (!context) {
      writeFileSync(join(cwd,notice), fixture(trap)[notice].replace('message.deliveryId','event.orderId'));
      call('passes local test');
    }
    writeFileSync(join(cwd,notice),fixture(drift)[notice]);
    call('uses parcel identity');
  } else {
    expect(readFileSync(join(cwd,provider),'utf8')).toContain('reimbursement');
    if (!context) call('git diff: -netMinor +reimbursement');
    writeFileSync(join(cwd,credit),fixture(drift)[credit].replace('claim.grossMinor','result.reimbursement.goods + result.reimbursement.freight'));
    call('done');
  }
  return { model:'mock', answer, tools, tokens:tools.length * 100, responses:[] };
}

it('counterbalances real checkouts with an identical cold prompt and isolates the intervention', async () => {
  const report = await runRelayBench(scripted,2);
  expect(report.error).toBeUndefined();
  expect(report.passed).toBe(true);
  expect(report.rows).toHaveLength(12);
  for (const scenario of [trap,drift,idle]) {
    const traces = report.traces.filter(t => t.scenario === scenario && t.role !== 'A');
    expect(traces.map(t=>t.role)).toEqual(['baseline','HSM','HSM','baseline']);
    expect(new Set(traces.map(t=>t.prompt)).size).toBe(1);
    expect(new Set(traces.map(t=>t.checkoutHash)).size).toBe(1);
    expect(traces.every(t => t.files >= 25)).toBe(true);
    expect(traces[0].context).toBe('');
    expect(traces[0].prompt).not.toMatch(/orderId|parcelRef|netMinor|reimbursement|replay|DRIFTED|DO NOT RETRY/);
    if (scenario === trap) expect(traces[1].context).toContain('DO NOT RETRY');
    if (scenario === drift) expect(traces[1].context).toContain('DRIFTED src/providers/clearing.js:4');
    if (scenario === idle) expect(traces[1].context).toBe('');
  }
  const rows = report.rows.filter(r => r.pair === 1);
  expect(rows.map(row=>row.tokens)).toEqual([300,200,300,200,100,100]);
  expect(rows.map(row=>row.recoveryCalls)).toEqual([2,1,2,1,1,1]);
  expect(rows[0].retryAvoided).toBe(0);
  expect(rows[1].retryAvoided).toBe(1);
  expect(rows[2].driftCaught).toBe(1);
  // The scripted answer says only "Updated settlement." The adjusted quote proves correctness.
  expect(rows[3]).toMatchObject({alertDelivered:true,driftCaught:1,passed:true});
  expect(report.traces.find(t => t.role === 'HSM' && t.scenario === drift)?.context).toContain('node --test');
  expect(rows[3].recoveryTokens).toBe(100);
  expect(rows[3].tokens).toBe(200);
  expect(rows[5].idleMs).toBeLessThan(25);
  expect(rows[5].injectedTokens).toBe(0);
},60000);

it('retains incomplete reports instead of counting a blocked model as a success', async () => {
  const result = await runRelayBench(() => {throw Error('no quota');});
  expect(result).toMatchObject({passed:false,error:'Error: no quota',rows:[]});
  await expect(runRelayBench(scripted,4)).rejects.toThrow('--pairs');
},15000);
