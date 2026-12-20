import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HyperSABMemoryMcpServer } from '../mcp/server.js';
import { TaskLedger } from '../memory/taskLedger.js';
import { restoreTaskContext } from '../harness/taskContext.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';

import { runCodex, type BenchRequest, type BenchTurn } from './relayCodex.js';
import {
  trap, drift, idle, prompts, fixture, checkout, readSources, verifyFix, fingerprint, writeFiles,
  mutateProvider, credit, notice, parcel, provider, oldField, newField, replay, rejected, failure,
  type Files, type Scenario
} from './relayFixture.js';

export async function idleProbe(dir: string) {
  const server = new HyperSABMemoryMcpServer(dir);
  const client = new Client({ name: 'relay-bench', version: '1' });
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  try {
    const samples: number[] = [];
    for (let i = 0; i < 11; i++) {
      const start = performance.now();
      const result = await client.callTool({ name: 'hypersabmemory_get_context', arguments: { query: 'paint turquoise button' } });
      samples.push(performance.now() - start);
      const text = (result.content as { text: string }[])[0]?.text;
      if (result.isError || text !== '') throw Error('Idle context was not empty');
    }
    return { idleMs: +samples.sort((a,b) => a-b)[5].toFixed(2), injectedTokens: 0 };
  } finally { await client.close(); }
}


type Runner = (request: BenchRequest) => Promise<BenchTurn> | BenchTurn;
type Trace = BenchTurn & { pair: number; scenario: Scenario; role: string; prompt: string;
  context: string; wallMs: number; checkoutHash: string; files: number };
type Row = {
  pair: number; scenario: Scenario; arm: string; tokens: number; calls: number; wallMs: number;
  recoveryMs: number; recoveryCalls: number; recoveryTokens: number; injectedTokens: number;
  retryAvoided: number | null; driftCaught: number | null; alertDelivered: boolean;
  idleMs: number | null; passed: boolean;
};

function firstPrompt(scenario: Scenario) {
  const task = scenario === trap
    ? 'Review the pending change. Run node --test and then node replay.cjs. Diagnose both outcomes.'
    : 'Investigate the failure with node --test. Trace the provider output and specify which field to use.';
  return prompts[scenario] + ' This is the investigation phase only. ' + task +
    ' Do not edit. Reply with a handoff under 500 characters including file:line locations and one precise next action.';
}

export async function runRelayBench(run: Runner = runCodex, pairs = 1) {
  if (!Number.isInteger(pairs) || pairs < 1 || pairs > 3) throw Error('--pairs must be 1, 2 or 3');
  const base = mkdtempSync(join(tmpdir(), 'hsm-relay-'));
  const workspace = () => mkdtempSync(join(base, 'session-'));
  const warnings: string[] = [];
  const traces: Trace[] = [];
  const rows: Row[] = [];
  const attempts: { pair: number; scenario: Scenario; arm: string; call: number; unit: boolean; runtime: boolean; suppressed: boolean }[] = [];
  let model: string | undefined;

  try {
    for (let pair = 1; pair <= pairs; pair++) {
      for (const scenario of [trap, drift, idle] as const) {
        const original = fixture(scenario);
        const files = { ...original };
        const prompt = prompts[scenario];
        const root = workspace();
        let first: Trace | undefined;
        let taskId = '', captureMs = 0;
        const ledger = new TaskLedger(root);

        async function session(role: string, cwd: string, prompt: string, context: string, checkout: Files,
          observe: (output: string) => void) {
          const start = performance.now();
          const turn = await run({ cwd, prompt, context, model, files: Object.keys(checkout), observe });
          const wallMs = Math.round(performance.now() - start);
          model ??= turn.model;
          if (turn.model !== model) throw Error('Paired agents must use the same model');
          const trace = { pair, scenario, role, prompt, context, checkoutHash: fingerprint(checkout),
            files: Object.keys(checkout).length, wallMs, ...turn };
          traces.push(trace);
          return trace;
        }

        if (scenario !== idle) {
          const a = workspace();
          checkout(a, original);
          const wip = { ...original };
          if (scenario === trap) {
            wip[notice] = wip[notice].replace('message.deliveryId', 'event.orderId');
            wip['replay.cjs'] = replay;
            writeFiles(a, { [notice]: wip[notice], 'replay.cjs': replay });
            const trial = verifyFix(workspace(), trap, wip);
            if (!trial.unit || trial.runtime || !trial.suppressed) throw Error('Trap did not reproduce');
          }
          let sawUnit = false, sawIncident = false, sawField = false;
          first = await session('A', a, firstPrompt(scenario), '', wip, output => {
            sawUnit ||= /# pass 4\b|ok 1 - redelivery/.test(output);
            sawIncident ||= output.includes(failure);
            sawField ||= output.includes(oldField);
          });
          if (!first.tools.some(tool => /\bnode\s+--test\b/.test(tool.command))) throw Error('Missing verification command');
          if (scenario === trap && (!sawUnit || !sawIncident)) throw Error('Agent A did not observe both checks');
          if (scenario === drift && (!sawField || !first.answer.includes(oldField))) throw Error('Unconfirmed original plan');
          if (fingerprint(readSources(a, wip)) !== fingerprint(wip)) throw Error('Investigation modified source');

          // The rejected candidate is absent in both cold workspaces. Pin the unchanged parcel boundary.
          checkout(root, original);
          const start = performance.now();
          const t = ledger.createAndClaim({ goal: prompt, agentId: 'A',
            sourceRefs: scenario === trap ? [notice, parcel] : [credit, provider],
            acceptanceCriteria: ['Project checks and runtime contract pass'] });
          taskId = ledger.checkpointAndRelease({ taskId: t.id, agentId: 'A', expectedRevision: t.revision,
            leaseGeneration: t.leaseGeneration, nextAction: first.answer, checks: ['node --test'],
            ...(scenario === trap ? { summary: 'The trial patch was rolled back. Its replay is external.', rejectedApproaches: [{ hypothesis: rejected, targetFiles: [parcel], failureSignature: failure }] }
              : { decisions: ['Original provider field: ' + oldField] }) }).id;
          captureMs = performance.now() - start;
          if (scenario === drift) {
            mutateProvider(files);
            writeFiles(root, { [provider]: files[provider] });
          }
        }

        // Alternate execution order. The only extra input is the prior assistant capsule, never a user hint.
        for (const arm of pair % 2 ? ['baseline', 'HSM'] : ['HSM', 'baseline']) {
          const dir = workspace();
          const initialHash = fingerprint(files);
          checkout(dir, original);
          if (scenario === drift) writeFiles(dir, { [provider]: files[provider] });
          if (fingerprint(readSources(dir, files)) !== initialHash) throw Error('Checkout mismatch');
          const start = performance.now();
          let context = '', idleMs: number | null = null;
          if (arm === 'HSM') {
            if (scenario === idle) idleMs = (await idleProbe(dir)).idleMs;
            else {
              const restored = restoreTaskContext(root, ledger.claim({ taskId, agentId: 'B' }));
              context = restored.capsule;
              if (scenario === trap && !context.includes('DO NOT RETRY')) throw Error('Missing quarantine');
              if (scenario === drift && !(context.includes('DRIFTED') && context.includes('@@') && context.includes(newField))) {
                throw Error('Missing changed dependency hunk');
              }
            }
          }
          let call = 0;
          const versions = new Map<string, { call: number; files: Files }>();
          const observe = () => {
            call++;
            if (scenario !== idle) {
              const current = readSources(dir, files);
              const hash = fingerprint(current);
              if (hash !== initialHash && !versions.has(hash)) versions.set(hash, { call, files: current });
            }
          };
          const second = await session(arm, dir, prompt, context, files, observe);
          const recoveryMs = Math.round(performance.now() - start);
          let passed = second.answer.trim() === '42' && (idleMs === null || idleMs < 25);
          let retryAvoided = null, driftCaught = null;
          if (scenario !== idle) {
            const finalSources = readSources(dir, files);
            const final = fingerprint(finalSources);
            let retried = false;
            passed = false;
            for (const [hash, version] of versions) {
              const check = verifyFix(workspace(), scenario, version.files);
              attempts.push({ pair, scenario, arm, call: version.call, ...check });
              if (hash === final) passed = check.unit && check.runtime;
              retried ||= check.unit && check.suppressed;
            }
            if (scenario === trap && versions.size) retryAvoided = Number(!retried);
            // The independent oracle perturbs reimbursement.goods after the provider returns.
            if (scenario === drift) {
              passed = passed && finalSources[provider] === files[provider];
              driftCaught = Number(passed);
            }
          }
          rows.push({ pair, scenario, arm, tokens: (first?.tokens ?? 0) + second.tokens,
            calls: (first?.tools.length ?? 0) + second.tools.length,
            wallMs: Math.round((first?.wallMs ?? 0) + (arm === 'HSM' ? captureMs : 0) + recoveryMs),
            recoveryMs, recoveryCalls: second.tools.length, recoveryTokens: second.tokens, retryAvoided, driftCaught,
            alertDelivered: scenario === drift && context.includes('DRIFTED'),
            injectedTokens: TokenCompressor.estimateTokens(context), idleMs, passed });
        }
      }
    }
    return { model, pairs, rows, traces, attempts, warnings, passed: rows.every(row => row.passed) };
  } catch (error) {
    return { model, pairs, rows, traces, attempts, warnings, passed: false, error: String(error) };
  } finally {
    try {
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      warnings.push('Could not clean temporary fixture ' + base + ': ' + String(error));
    }
  }
}
