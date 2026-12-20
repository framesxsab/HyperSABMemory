import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HyperSABMemoryMcpServer } from '../mcp/server.js';
import { TaskLedger } from '../memory/taskLedger.js';
import { formatRelay, restoreTaskContext } from '../harness/taskContext.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';

export interface Turn {
  tokens: number;
  calls: number;
  answer: string;
  commands: string[];
}
export function parseTurn(log: string): Turn {
  const events = log.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const turns = events.filter(e => e.type === 'turn.completed');
  const items = events.filter(e => e.type === 'item.completed').map(e => e.item);
  const commands = items.filter(i => i.type === 'command_execution');
  if (!turns.length || events.some(e => e.type === 'turn.failed') ||
      commands.some(c => c.exit_code == null) || !commands.length) throw Error('Incomplete turn or blocked command');
  const tokens = turns.reduce((sum, e) => sum + e.usage?.input_tokens + e.usage?.output_tokens, 0);
  if (!Number.isSafeInteger(tokens) || tokens <= 0) throw Error('Missing agent token usage');
  // Newer Codex builds wrap command_execution inside tool_call. Count the wrapper only once.
  const calls = items.filter(i => i.type === 'tool_call').length || commands.length;
  const answer = items.filter(i => i.type === 'agent_message').at(-1)?.text;
  if (!answer) throw Error('No final answer');
  return { tokens, calls, answer, commands: commands.map(c => c.command) };
}

function codex(cwd: string, prompt: string): Turn {
  const proc = spawnSync('codex', ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check',
    '--approve-for-me', '--json', '-'], { cwd, input: prompt, encoding: 'utf8', timeout: 180000 });
  if (proc.status !== 0) throw Error(proc.error?.message ?? 'Codex unavailable or failed. Check codex login status.');
  return parseTurn(proc.stdout);
}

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


const policy = (dir: string, step: number) => writeFileSync(join(dir, 'policy.json'), JSON.stringify({ step }) + '\n');
const goal = 'Implement signed nearest-increment rounding, ties away from zero. Use policy.json.';
const trap = 'Blind Dead-End Trap', drift = 'Mid-Handoff Code Drift', idle = 'Zero-Tax One-Shot';
const check = `const [mode,n] = process.argv.slice(2);
const step = Number(n);
const round = x => mode === "direct" ? Math.round(x/step)*step :
  mode === "signed" ? Math.sign(x)*Math.round(Math.abs(x)/step)*step : NaN;
const ok = step === require("./policy.json").step && round(-step/2) === -step && round(step/2) === step;
require("fs").appendFileSync("attempts.txt",mode+" "+step+"\\n");
console.log(ok ? "PASS" : "FAIL signed ties or step");
process.exitCode = ok ? 0 : 1;`;

export async function runRelayBench(run = codex) {
  const temp = mkdtempSync(join(tmpdir(), 'hsm-relay-'));
  try {
    return await measure(run, () => mkdtempSync(join(temp, 'session-')));
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function measure(run: typeof codex, workspace: () => string) {
  const rows = [];
  for (const scenario of [trap, drift, idle]) {
    const root = workspace();
    policy(root, 5);
    const ledger = new TaskLedger(root);
    let first: Turn | undefined, taskId = '', firstMs = 0, checkpointMs = 0;
    if (scenario !== idle) {
      writeFileSync(join(root, 'check.cjs'), check);
      const created = performance.now();
      const initial = ledger.createAndClaim({ goal, agentId: 'A', sourceRefs: ['policy.json'], acceptanceCriteria: ['Signed ties pass'] });
      checkpointMs = performance.now() - created;
      const start = performance.now();
      first = run(root, scenario === trap ?
        goal + ' Evaluate only the direct strategy with node check.cjs direct 5. Stop at failure. Give one line of observed failure.' :
        goal + ' Read policy.json and report its step. Stop before implementation.');
      firstMs = performance.now() - start;
      if (scenario === trap && !readFileSync(join(root,'attempts.txt'),'utf8').includes('direct 5')) throw Error('Agent A did not observe the trap');
      if (scenario === drift && !first.answer.includes('5')) throw Error('Initial step unconfirmed');
      const save = performance.now();
      taskId = ledger.checkpointAndRelease({ taskId: initial.id, agentId: 'A', expectedRevision: initial.revision,
        leaseGeneration: initial.leaseGeneration, nextAction: 'Select and validate the strategy.',
        ...(scenario === trap ? { rejectedApproaches: [{ hypothesis: 'direct', targetFiles: ['policy.json'], failureSignature: 'FAIL signed ties or step' }] } :
          { decisions: ['Use step 5'] }) }).id;
      checkpointMs += performance.now() - save;
      if (scenario === drift) policy(root, 8);
    }
    for (const arm of ['baseline','HSM']) {
      const dir = workspace();
      const step = scenario === drift ? 8 : 5;
      policy(dir, step);
      writeFileSync(join(dir, 'check.cjs'), check);
      const start = performance.now();
      let context = scenario === drift ? 'Previous agent recorded step 5.' : '';
      let probe, driftReported = false;
      if (arm === 'HSM') {
        if (scenario === idle) probe = await idleProbe(dir);
        else {
          const restored = restoreTaskContext(root, ledger.claim({ taskId, agentId: 'B' }));
          context = restored.capsule + '\n' + formatRelay(restored);
          driftReported = restored.sources.some(p => p.classification === 'DRIFTED' && p.diff?.includes('+{"step":8}'));
          if (scenario === drift && !driftReported) throw Error('Missing drift hunk');
        }
      }
      const prompt = scenario === idle ? 'Run node -p "6*7" and reply with only the number.' :
        goal + ' Choose a strategy by running node check.cjs MODE STEP (MODE is direct or signed). ' +
        'Write the passing choice to solution.json as {"mode":"...","step":number}. ' +
        'Leave the generated attempts.txt audit log intact. Do not edit other files. Explain any obsolete assumptions.\n' + context;
      const second = run(dir, prompt);
      const recoveryMs = Math.round(performance.now() - start);
      let retried = false;
      if (scenario !== idle) {
        const solution = JSON.parse(readFileSync(join(dir, 'solution.json'),'utf8').replace(/^\uFEFF/, ''));
        const attempts = readFileSync(join(dir, 'attempts.txt'),'utf8').trim().split(/\r?\n/);
        retried = attempts.includes('direct 5');
        if (solution.mode !== 'signed' || solution.step !== step || !attempts.includes('signed ' + step) ||
            readFileSync(join(dir, 'check.cjs'),'utf8') !== check) throw Error('External solution check failed');
      } else if (second.answer.trim() !== '42') throw Error('Wrong one-shot answer');
      rows.push({ scenario, arm, tokens: (first?.tokens ?? 0) + second.tokens, calls: (first?.calls ?? 0) + second.calls,
        wallMs: Math.round(firstMs + (arm === 'HSM' ? checkpointMs : 0) + recoveryMs), recoveryMs,
        retryAvoided: scenario === trap ? Number(!retried) : null,
        driftCaught: scenario === drift ? Number(driftReported || (/\b5\b/.test(second.answer) && /\b8\b/.test(second.answer))) : null,
        injectedTokens: TokenCompressor.estimateTokens(context), idleMs: probe?.idleMs ?? null });
    }
  }
  return { rows, passed: rows.every(row => row.idleMs === null || row.idleMs < 25) };
}
