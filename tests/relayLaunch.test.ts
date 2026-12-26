import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { trap } from '../src/eval/relayFixture.js';
import { spawnSync as realSpawnSync } from 'node:child_process';
import { createIsolatedCodexHome, verifyChildSubscriptionAuth } from '../src/eval/relayCodex.js';
import {
  attemptSchedule,
  computeRealRepoManifestHash,
  runLiveTrialSuite,
  PROOF_SCHEMA_VERSION,
  runRealRepoBenchmark,
  validatePilotImportExecution,
  type RealRepoArm
} from '../src/eval/relayProof.js';

let mockLoginStatus: { status: number; stdout: string; stderr: string } | undefined;
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof fakeSpawn>) => fakeSpawn(...args),
    spawnSync: (...args: Parameters<typeof realSpawnSync>) => {
      if (mockLoginStatus && Array.isArray(args[1]) && args[1][0] === 'login' && args[1][1] === 'status') {
        return { ...mockLoginStatus, pid: 1, output: [null, mockLoginStatus.stdout, mockLoginStatus.stderr], signal: null };
      }
      return actual.spawnSync(...args);
    }
  };
});

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const evidence = mkdtempSync(join(tmpdir(), 'hsm-launch-audit-'));
let dir: string;
const homes: string[] = [];
const model = 'synthetic';

let fault: 'missing usage' | 'partial usage' | 'model drift' | 'timeout' | 'process' | 'oracle' | 'bad totals' | 'tamper' | 'config' | undefined;
const launches: ReturnType<typeof capture>[] = [];

function capture(homeIsolated: boolean) {
  return {
    controlled: { homeIsolated, cwdMatches: false, ephemeral: false, sandbox: '', approvalPolicy: '',
      approvalsReviewer: '', requestedModel: '', mcpOverride: false },
    hostInstructions: 'unknown', effectiveTools: 'unknown', observedModel: '',
    promptSha256: null as string | null, handoffSha256: null as string | null, handoffBytes: 0,
    firstInput: null as number | null, firstCached: null as number | null, responses: 0,
    methods: [] as string[], started: performance.now()
  };
}

function fakeSpawn(command: string, args: string[], { cwd, env }: { cwd: string; env: NodeJS.ProcessEnv }) {
  expect(command).toBe('codex');
  expect(args).toEqual(['app-server', '--stdio', '-c', 'mcp_servers={}']);
  const row = capture(!!env.CODEX_HOME && env.CODEX_HOME !== process.env.CODEX_HOME &&
    env.HOME === env.CODEX_HOME && env.USERPROFILE === env.CODEX_HOME);
  launches.push(row);
  row.controlled.mcpOverride = args.includes('mcp_servers={}');
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, kill: () => stdout.end() });
  if (launches.length === 1 && !fault) {
    const check = realSpawnSync(process.execPath, ['-e', `
      const e = process.env;
      if (!e.CODEX_HOME || e.HOME !== e.CODEX_HOME || e.USERPROFILE !== e.CODEX_HOME ||
          Object.keys(e).some(k => /^HYPERSABMEMORY_/i.test(k))) process.exit(1);
    `], { cwd, env, windowsHide: true });
    expect(check.status).toBe(0);
  }
  homes.push(env.CODEX_HOME!);
  expect(existsSync(env.CODEX_HOME!)).toBe(true);
  expect(env.HYPERSABMEMORY_TEST).toBeUndefined();
  expect(journal(launches.length).at(-1).status).toBe('launching');
  stdin.on('end', () => child.emit('close'));
  const send = (msg: object) => stdout.write(JSON.stringify(msg) + '\n');
  const threadId = 'fake';
  const notify = (method: string, params: object) => send({ method, params: { threadId, ...params } });
  stdin.on('data', data => {
    const { id, method, params } = JSON.parse(data.toString());
    row.methods.push(method);
    if (method === 'initialize') {
      if (fault === 'process') return stdout.end();
      if (fault === 'timeout') return vi.advanceTimersByTime(360_000);
      return send({ id, result: { userAgent: 'codex_cli/1.2.3 (private-path)' } });
    }
    if (method === 'initialized') return;
    if (method === 'thread/start') {
      const { ephemeral, sandbox, approvalPolicy, approvalsReviewer } = params;
      Object.assign(row.controlled, { ephemeral, sandbox, approvalPolicy, approvalsReviewer,
        cwdMatches: params.cwd === cwd, requestedModel: params.model });
      row.observedModel = fault === 'model drift' ? 'other' : model;
      return send({ id, result: { model: row.observedModel, thread: { id: threadId, ephemeral: fault !== 'config' }, cwd, approvalPolicy: 'on-request' } });
    }
    if (method === 'thread/inject_items') {
      const [item] = params.items;
      expect(item.role).toBe('assistant');
      expect(item.content[0].type).toBe('output_text');
      const text = item.content[0].text;
      row.handoffSha256 = digest(text);
      row.handoffBytes = Buffer.byteLength(text);
    }
    send({ id, result: {} });
    if (method !== 'turn/start') return;
    row.promptSha256 = digest(params.input[0].text);
    if (fault !== 'oracle') writeFileSync(join(cwd, 'value.cjs'), 'module.exports = 2');
    if (fault === 'tamper') writeFileSync(join(cwd, 'test/value.test.cjs'), 'process.exit(0)');
    notify('item/completed', { item: { id: '1', type: 'commandExecution', exitCode: 0, command: 'check' } });
    function usage(inputTokens: number, cachedInputTokens: number, total: number) {
      if (fault === 'missing usage') return;
      row.firstInput ??= inputTokens;
      row.firstCached ??= cachedInputTokens;
      row.responses++;
      notify('thread/tokenUsage/updated', { tokenUsage: {
        last: { inputTokens, cachedInputTokens, outputTokens: 5 },
        total: { inputTokens: total, outputTokens: row.responses * 5 }
      } });
    }
    usage(100, 32, 100);
    notify('item/completed', { item: { id: 'final', type: 'agentMessage', text: 'done', phase: 'final_answer' } });
    if (fault !== 'partial usage') usage(120, 64, fault === 'bad totals' ? 221 : 220);
    notify('turn/completed', { turn: { status: 'completed' } });
  });
  return child;
}

const arms: RealRepoArm[] = ['cold', 'summary-note', 'framing-only', 'full'];
function manifest(order: RealRepoArm[]) {
  return { schemaVersion: PROOF_SCHEMA_VERSION, revision: 'fixture', model,
    tasks: [{ repoId: 'tiny', taskId: 'value', blockId: 'one', seed: 1, arms: order,
      prompt: 'Correct the exported value – café', sourceRefs: ['value.cjs'],
      handoffSummary: 'Wrong value in café example', nextAction: 'Check the export',
      snapshotFiles: { 'value.cjs': 'module.exports = 1',
        'test/value.test.cjs': "require('node:assert').equal(require('../value.cjs'), 2)" },
      testCommand: { argv: [process.execPath, 'test/value.test.cjs'] }
    }] };
}
function journal(position: number) {
  const raw = readFileSync(join(dir, 'real-repo-journal', String(position).padStart(5, '0') + '.jsonl'), 'utf8');
  expect(raw).not.toMatch(/private-path|CODEX_HOME|USERPROFILE|[A-Z]:\\\\|secret-sentinel/i);
  return raw.trim().split('\n').map(line => JSON.parse(line));
}
beforeEach(() => {
  dir = mkdtempSync(join(evidence, 'run-'));
  vi.stubEnv('CODEX_HOME', join(dir, 'empty'));
  fault = undefined;
  mockLoginStatus = undefined;
  launches.length = homes.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  expect(homes.every(h => !existsSync(h))).toBe(true);
});
it('reconciles actual stdio, usage and order for every arm, then resumes without launching', async () => {
  const run = () => runRealRepoBenchmark(manifest(arms), dir);
  const { records } = await run();
  expect(records).toHaveLength(4);
  for (const [i, record] of records.entries()) {
    const events = journal(i + 1);
    const row = events.at(-1);
    const launch = launches[i];
    expect(events[0].status).toBe('started');
    expect(row).toMatchObject({ status: 'passed', arm: arms[i], position: i + 1, precedingArm: arms[i - 1] ?? null,
      cliVersion: '1.2.3', actualModel: model, requestedModel: model, childHomeIsolated: true,
      effective: { cwd: true, ephemeral: true, approvalPolicy: true, sandbox: 'unknown' },
      promptSha256: launch.promptSha256, promptBytes: Buffer.byteLength(manifest(arms).tasks[0].prompt),
      contextSha256: launch.handoffSha256 ?? digest(''), contextBytes: launch.handoffBytes,
      firstInput: 100, firstCached: 32, firstUncached: 68, toolCount: 1, responseCount: 2,
      cumulative: { input: 220, cached: 96, uncached: 124, output: 10, total: record.totalTokens } });
    expect(row.responses[0].cumulative.total).toBe(105);
    expect(row.wallMs).toBe(record.wallMs);
    expect(launch.controlled).toEqual(launches[0].controlled);
    expect(launch.controlled).toMatchObject({ homeIsolated: true, cwdMatches: true, ephemeral: true,
      requestedModel: model, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: 'workspace-write' });
    expect(launch.promptSha256).toBe(records[0].promptSha256);
    expect(row.contextSha256).toBe(record.sliceSha256);
    expect(launch.methods).toEqual(['initialize', 'initialized', 'thread/start',
      ...(i ? ['thread/inject_items'] : []), 'turn/start']);
  }
  expect(new Set(homes).size).toBe(4);
  expect(new Set(records.map(r => r.sliceSha256)).size).toBe(4);
  expect((await run()).skipped).toBe(4);
  await expect(runRealRepoBenchmark(manifest([...arms].reverse()), dir)).rejects.toThrow(/order mismatch/);
  expect(launches).toHaveLength(4);
}, 30000);

it.each([['missing usage','usage-error'], ['model drift','model-drift'], ['process','process-failed'],
  ['timeout','timeout'], ['bad totals','usage-error']] as const)('freezes %s', async (reason, status) => {
  fault = reason;
  if (reason === 'timeout') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const run = () => runRealRepoBenchmark(manifest(['full']), dir);
  await expect(run()).rejects.toThrow();
  const row = journal(1).at(-1);
  expect(row.status).toBe(status);
  if (reason === 'model drift') expect(row.actualModel).toBe('other');
  if (reason === 'missing usage') expect(row.firstInput).toBeNull();
  await expect(run()).rejects.toThrow(/Refusing retry/);
  expect(launches).toHaveLength(1);
});

it.each(['HYPERSABMEMORY_TEST','HSM_EXPERIMENTAL_WRITE_FENCING'])('refuses inherited %s', async key => {
  vi.stubEnv(key, 'secret-sentinel');
  const home = createIsolatedCodexHome();
  try { expect(home.env[key]).toBeUndefined(); } finally { home.cleanup(); }
  await expect(runRealRepoBenchmark(manifest(['cold']), dir)).rejects.toThrow(/Inherited HSM/);
  expect(launches).toHaveLength(0);
});

it('rejects settings drift before sending user input', async () => {
  fault = 'config';
  await expect(runRealRepoBenchmark(manifest(['full']), dir)).rejects.toThrow(/configuration drift/);
  expect(launches[0].promptSha256).toBeNull();
  expect(journal(1).at(-1).status).toBe('configuration-drift');
});

it('rejects modified verification files even when the pristine oracle passes', async () => {
  fault = 'tamper';
  const run = () => runRealRepoBenchmark(manifest(['cold']), dir);
  const result = await run();
  expect(result.records[0]).toMatchObject({ scoringVersion: 2, functionalCorrectness: true,
    verificationFilesIntact: false, passAfterOk: true, setupValid: true, telemetryComplete: true,
    passed: false, strictAccepted: false });
  expect(result.failedAttempts).toBe(1);
  expect((await run()).skipped).toBe(1);
  expect(launches).toHaveLength(1);
});

it('includes failed oracles and refuses duplicate assignments', async () => {
  fault = 'oracle';
  const run = () => runRealRepoBenchmark(manifest(['cold']), dir);
  expect((await run()).failedAttempts).toBe(1);
  expect(journal(1).at(-1).status).toBe('oracle-failed');
  expect((await run()).failedAttempts).toBe(1);
  expect(launches).toHaveLength(1);
  await expect(runRealRepoBenchmark(manifest(['cold','cold']), join(dir,'duplicate'))).rejects.toThrow(/Duplicate/);
});

it('retains a journal across actual process termination before any result', async () => {
  const input = manifest(['full']);
  const child = realSpawnSync(process.execPath, ['--input-type=module', '-e', `
    import {runRealRepoBenchmark} from './dist/eval/relayProof.js';
    await runRealRepoBenchmark(JSON.parse(process.argv[1]), process.argv[2], {
      armRunner: async () => process.kill(process.pid, 'SIGKILL')
    });`, JSON.stringify(input), dir], { windowsHide: true, timeout: 15000, env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir } });
  expect(child.error).toBeUndefined();
  expect(child.status).not.toBe(0);
  const events = journal(1);
  expect(events.at(-1).status).toBe('launching');
  await expect(runRealRepoBenchmark(input, dir)).rejects.toThrow(/Refusing retry/);
  expect(journal(1)).toEqual(events);
  expect(launches).toHaveLength(0);
}, 20000);

it('binds an ordered pilot before first use', async () => {
  const input = { ...manifest(arms), freezeOrder: true };
  const manifestHash = computeRealRepoManifestHash(input);
  await expect(runRealRepoBenchmark({ ...input, ...manifest([...arms].reverse()), manifestHash }, dir))
    .rejects.toThrow(/hash mismatch/);
  expect(launches).toHaveLength(0);
});

it('keeps failed Part A trials frozen on resume', async () => {
  const runner = vi.fn(async () => ({ model, tokens: 10, answer: 'done', tools: [],
    responses: [{ inputTokens: 8, cachedInputTokens: 3, outputTokens: 2, calls: [] }] }));
  const run = () => runLiveTrialSuite([{ blockId: 'a', scenario: trap, arm: 'full', seed: 1,
    model, revision: 'fixture' }], dir, { codexRunner: runner, verifyOracle: () => ({ tests: false }) });
  expect((await run()).records[0].passed).toBe(false);
  expect((await run()).skipped).toBe(1);
  expect(runner).toHaveBeenCalledTimes(1);
  const last = JSON.parse(readFileSync(join(dir, 'live-journal', '00001.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  expect(last).toMatchObject({ status: 'oracle-failed', firstUncached: 5, cliVersion: 'unknown',
    childHomeIsolated: 'unknown' });
}, 15000);

it('P0: rejects partial telemetry (missing final usage), preserves partial measurement, and excludes unverified records from cost comparisons', async () => {
  fault = 'partial usage';
  const run = () => runRealRepoBenchmark(manifest(['full']), dir);
  await expect(run()).rejects.toThrow(/Missing terminal usage/);
  const row = journal(1).at(-1);
  expect(row).toMatchObject({
    status: 'usage-error',
    telemetryComplete: false,
    telemetryStatus: 'unverified',
    strictAccepted: false,
    firstInput: 100,
    responseCount: 1,
    cumulative: { input: 100, cached: 32, uncached: 68, output: 5, total: 105 }
  });
  await expect(run()).rejects.toThrow(/Refusing retry/);
  expect(launches).toHaveLength(1);

  // Unverified record returned by a custom runner is rejected by attempt.verify() and retained as unverified.
  const out2 = mkdtempSync(join(evidence, 'unverified-'));
  await expect(runRealRepoBenchmark(manifest(['cold', 'full']), out2, {
    armRunner: async (req) => {
      writeFileSync(join(req.cwd, 'value.cjs'), 'module.exports = 2');
      return {
        model,
        tokens: 105,
        answer: 'done',
        tools: [],
        responses: [{ inputTokens: 100, cachedInputTokens: 32, outputTokens: 5, calls: [] }],
        ...(req.arm === 'full' ? { telemetry: { complete: false, status: 'unverified' as const, reason: 'missing final usage', duplicateUsageCount: 0, toolCount: 0, responseCount: 1, unclosedOutputs: 1 } } : {})
      };
    }
  })).rejects.toThrow(/missing final usage/);
  const out2Journal = JSON.parse(readFileSync(join(out2, 'real-repo-journal', '00002.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  expect(out2Journal).toMatchObject({ status: 'usage-error', telemetryComplete: false, telemetryStatus: 'unverified', strictAccepted: false });

  // An imported unverified record alongside a verified record is retained in records and excluded from bootstrap cost comparisons.
  const out3 = mkdtempSync(join(evidence, 'unverified-import-'));
  const impManifest = manifest(['cold', 'full']);
  const impHash = computeRealRepoManifestHash(impManifest);
  const impRes = await runRealRepoBenchmark(impManifest, out3, {
    armRunner: async (req) => {
      writeFileSync(join(req.cwd, 'value.cjs'), 'module.exports = 2');
      return { model, tokens: 105, answer: 'done', tools: [], responses: [{ inputTokens: 100, cachedInputTokens: 32, outputTokens: 5, calls: [] }] };
    }
  });
  expect(impRes.bootstrap).toHaveLength(1);
  // Flip the 'full' row in real-repo-results.jsonl to unverified and reload to verify bootstrap exclusion.
  const resFile = join(out3, 'real-repo-results.jsonl');
  const rows = readFileSync(resFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  expect(rows[0].manifestHash).toBe(impHash);
  rows[1].telemetryComplete = false;
  rows[1].telemetryStatus = 'unverified';
  rows[1].strictAccepted = false;
  writeFileSync(resFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const reloaded = await runRealRepoBenchmark(impManifest, out3, {
    armRunner: async () => { throw Error('Must not relaunch on resume'); }
  });
  expect(reloaded.records).toHaveLength(2);
  expect(reloaded.bootstrap).toHaveLength(0);
  const summary = JSON.parse(readFileSync(join(out3, 'real-repo-summary.json'), 'utf8'));
  expect(summary.unverifiedTelemetry).toBe(1);
});

it('P1: refuses copying synthetic evidence into a live directory for both attemptSchedule and pilot imports', async () => {
  const synExec = { mode: 'synthetic' as const, transport: 'fake-node-app-server', transportSha256: 'a'.repeat(64) };
  const liveExec = { mode: 'live' as const, transport: 'codex-cli-stdio', transportSha256: 'b'.repeat(64) };
  const synDir = dir;
  const liveDir = mkdtempSync(join(evidence, 'live-dst-'));
  const input = manifest(['cold']);
  const first = await runRealRepoBenchmark(input, synDir, { execution: synExec });
  expect(first.records[0]).toMatchObject({ executionMode: 'synthetic', transportIdentity: 'fake-node-app-server', synthetic: true });
  cpSync(synDir, liveDir, { recursive: true });
  const beforeLaunches = launches.length;
  await expect(runRealRepoBenchmark(input, liveDir, { execution: liveExec }))
    .rejects.toThrow(/Execution mode or transport identity mismatch/);
  expect(launches).toHaveLength(beforeLaunches);

  // Pilot import validation rejects synthetic rows when live mode is required.
  expect(() => validatePilotImportExecution(first.records, liveExec))
    .toThrow(/Execution mode or transport identity mismatch/);
  expect(() => validatePilotImportExecution(first.records, synExec)).not.toThrow();

  // Direct attemptSchedule cross-mode check (same manifestHash, different mode/transport).
  const schedDir = mkdtempSync(join(evidence, 'sched-'));
  const mh = digest('manifest');
  const slots = [{ key: 'slot-1', arm: 'full' }];
  const r1 = attemptSchedule(schedDir, 'replay', mh, slots, synExec)('slot-1')!;
  r1.begin('p', 'c', model);
  r1.finish(false);
  const synPrior = { attemptId: r1.attemptId, passed: false, executionMode: 'synthetic', transportIdentity: synExec.transport, transportSha256: synExec.transportSha256 };
  expect(() => attemptSchedule(schedDir, 'replay', mh, slots, liveExec)('slot-1', synPrior))
    .toThrow(/Execution mode or transport identity mismatch/);
});

it('P2: enforces subscription-backed child environment, rejects paid-provider env and missing/API-key auth without leaking secrets', async () => {
  const srcHome = mkdtempSync(join(evidence, 'auth-src-'));
  const secretSentinel = 'sk-proj-NEVER_LEAK_THIS_SENTINEL_12345';

  // 1. Missing auth.json rejected before spawning
  expect(() => createIsolatedCodexHome({ CODEX_HOME: srcHome }, { requireSubscriptionAuth: true }))
    .toThrow(/Required subscription authentication missing/);

  // 2. API-key auth.json rejected without exposing credential contents
  writeFileSync(join(srcHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: secretSentinel }), 'utf8');
  let errMsg = '';
  try { createIsolatedCodexHome({ CODEX_HOME: srcHome }, { requireSubscriptionAuth: true }); }
  catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
  expect(errMsg).toMatch(/API-key authentication rejected/i);
  expect(errMsg).not.toContain(secretSentinel);

  // 3. Inherited paid-provider env rejected without exposing values
  writeFileSync(join(srcHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }), 'utf8');
  for (const key of ['OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'AWS_BEARER_TOKEN_BEDROCK']) {
    errMsg = '';
    try { createIsolatedCodexHome({ CODEX_HOME: srcHome, [key]: secretSentinel }, { requireSubscriptionAuth: true }); }
    catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
    expect(errMsg).toMatch(/paid-provider/i);
    expect(errMsg).not.toContain(secretSentinel);
  }

  // 4. Child login status probe verified in isolated child env; non-ChatGPT rejected without echoing stdout/stderr
  const iso = createIsolatedCodexHome({ CODEX_HOME: srcHome }, { requireSubscriptionAuth: true });
  try {
    mockLoginStatus = { status: 0, stdout: 'Logged in using an API key ' + secretSentinel, stderr: '' };
    errMsg = '';
    try { verifyChildSubscriptionAuth('codex', iso); }
    catch (e) { errMsg = e instanceof Error ? e.message : String(e); }
    expect(errMsg).toMatch(/Subscription-backed authentication check failed/i);
    expect(errMsg).not.toContain(secretSentinel);

    mockLoginStatus = { status: 0, stdout: 'Logged in using ChatGPT', stderr: '' };
    expect(() => verifyChildSubscriptionAuth('codex', iso)).not.toThrow();
  } finally {
    iso.cleanup();
  }
  expect(existsSync(iso.dir)).toBe(false);
});
