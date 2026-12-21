import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyTransactionalInstall,
  applyTransactionalRemove,
  buildHarnessAdapters,
  computeExecutionQuarantineDigest,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createGeminiCliAdapter,
  redactDiagnosticCode,
  RelayLifecycleEngine,
  type SessionBinding
} from '../src/hooks/relayLifecycle.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { readOwnedEntries } from '../src/harness/managedFiles.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 2: Warm Lifecycle Engine, Adapters, Quarantine & Compaction Survival', () => {
  it('passes 100 eligible + 100 negative deterministic codec cases across Codex, Claude Code, and Gemini CLI with zero false denials', () => {
    const adapters = buildHarnessAdapters();
    const binding: SessionBinding = {
      workspaceDir: '/tmp/ws',
      canonicalRoot: '/tmp/ws',
      sessionId: 'sess-codec',
      actor: 'actor-1',
      trust: 'trusted_in_process',
      channelToken: 'tok-secret'
    };

    const engine = new RelayLifecycleEngine();
    engine.bindSession({ ...binding, taskId: 'task-codec' });

    const preSha = sha256('const a = 1;\n');
    const badPostSha = sha256('const a = bad;\n');
    const goodPostSha = sha256('const a = good;\n');

    // Seed 100 distinct proven-bad candidate failures via trusted `after` events.
    let eligibleDenied = 0;
    let negativeFalseDenials = 0;

    for (let i = 0; i < 100; i++) {
      const adapter = adapters[i % adapters.length];
      const filePath = `src/mod_${i}.js`;
      const hookEventName = adapter.host === 'gemini-cli' ? 'AfterTool' : 'PostToolUse';
      const decodedAfter = adapter.decode(
        {
          hook_event_name: hookEventName,
          eventId: `after-${i}`,
          tool_name: 'Bash',
          paths: [filePath],
          preimageSha256ByPath: { [filePath]: preSha },
          candidatePostimageByPath: { [filePath]: badPostSha },
          runnerArgv: ['node', '--test', `test/mod_${i}.test.js`],
          cwd: '/tmp/ws',
          checkId: `chk-${i}`,
          resultKind: 'fail',
          diagnosticCode: `E_FAIL_${i}`
        },
        binding
      );
      expect(decodedAfter).toBeDefined();
      engine.handleEvent(decodedAfter!);

      // Eligible case: EXACT replay of proven bad state MUST be denied.
      const beforeEventName = adapter.host === 'gemini-cli' ? 'BeforeTool' : 'PreToolUse';
      const eligibleBefore = adapter.decode(
        {
          hook_event_name: beforeEventName,
          eventId: `before-bad-${i}`,
          tool_name: 'Edit',
          paths: [filePath],
          preimageSha256ByPath: { [filePath]: preSha },
          candidatePostimageByPath: { [filePath]: badPostSha },
          runnerArgv: ['node', '--test', `test/mod_${i}.test.js`],
          cwd: '/tmp/ws',
          checkId: `chk-${i}`
        },
        binding
      )!;
      const badOutcome = engine.handleEvent(eligibleBefore);
      if (badOutcome.kind === 'deny') {
        eligibleDenied += 1;
        const reply = adapter.encode(badOutcome, 'before');
        expect(JSON.stringify(reply)).toContain('deny');
      }

      // Negative case: valid fresh fix OR changed input/toolchain OR override MUST NEVER be denied!
      const negativeBefore = adapter.decode(
        {
          hook_event_name: beforeEventName,
          eventId: `before-good-${i}`,
          tool_name: 'Edit',
          paths: [filePath],
          preimageSha256ByPath: { [filePath]: preSha },
          candidatePostimageByPath: { [filePath]: i % 2 === 0 ? goodPostSha : badPostSha },
          runnerArgv: ['node', '--test', `test/mod_${i}.test.js`],
          cwd: '/tmp/ws',
          checkId: `chk-${i}`,
          ...(i % 2 === 1 ? { runtimeInputs: { node: `v22.${i}` } } : {})
        },
        binding
      )!;
      const goodOutcome = engine.handleEvent(negativeBefore);
      if (goodOutcome.kind === 'deny') negativeFalseDenials += 1;
      expect(adapter.encode(goodOutcome, 'before')).toEqual({});
    }

    expect(eligibleDenied).toBe(100);
    expect(negativeFalseDenials).toBe(0);
  });

  it('keeps untrusted MCP events advisory-only, redacts credential-shaped diagnostics, and honors overrides & stale preimages', () => {
    const ws = makeTmp('hm-lifecycle-trust-');
    const targetPath = path.join(ws, 'src', 'a.js');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, 'export const v = 1;\n', 'utf8');
    const oldSha = sha256('export const v = 1;\n');
    const badPost = sha256('export const v = 999;\n');

    expect(redactDiagnosticCode('api_key=sk-1234567890abcdef')).toBe('REDACTED_DIAGNOSTIC');
    expect(redactDiagnosticCode('Bearer eyJhbGciOiJIUzI1NiJ9.a.b')).toBe('REDACTED_DIAGNOSTIC');
    expect(redactDiagnosticCode('E_PARCEL_SUPPRESSED')).toBe('E_PARCEL_SUPPRESSED');

    const engine = new RelayLifecycleEngine();
    // Untrusted ordinary MCP caller CANNOT create an enforcement-grade denial.
    engine.bindSession({
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 'untrusted',
      actor: 'mcp',
      taskId: 't1',
      trust: 'untrusted'
    });
    engine.handleEvent({
      eventId: 'u1',
      kind: 'after',
      sessionId: 'untrusted',
      actor: 'mcp',
      toolClass: 'shell',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': oldSha },
      candidatePostimageByPath: { 'src/a.js': badPost },
      resultKind: 'fail',
      diagnosticCode: 'FORGED_FAIL'
    });
    expect(engine.handleEvent({
      eventId: 'u2',
      kind: 'before',
      sessionId: 'untrusted',
      actor: 'mcp',
      toolClass: 'edit',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': oldSha },
      candidatePostimageByPath: { 'src/a.js': badPost }
    })).toEqual({ kind: 'silent' });

    // Stale preimage denial on a live modified file
    fs.writeFileSync(targetPath, 'export const v = 2;\n', 'utf8');
    const staleRes = engine.handleEvent({
      eventId: 'u3',
      kind: 'before',
      sessionId: 'untrusted',
      actor: 'mcp',
      toolClass: 'edit',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': oldSha }
    });
    expect(staleRes.kind).toBe('deny');
    expect(staleRes.kind === 'deny' ? staleRes.reason : '').toContain('Stale preimage');

    // Authorized override bypasses denial explicitly
    expect(engine.handleEvent({
      eventId: 'u4',
      kind: 'before',
      sessionId: 'untrusted',
      actor: 'mcp',
      toolClass: 'edit',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': oldSha },
      overrideApproved: true
    })).toEqual({ kind: 'silent' });

    // Domain-separated digest preserves argv case & flags
    const d1 = computeExecutionQuarantineDigest({ paths: [{ path: 'a.js', sha256: oldSha }], runnerArgv: ['node', '--test'] });
    const d2 = computeExecutionQuarantineDigest({ paths: [{ path: 'a.js', sha256: oldSha }], runnerArgv: ['node', '--TEST'] });
    expect(d1).not.toBe(d2);
  });

  it('survives compaction with deduplication, drift detection, deferred Gemini CLI recovery, and TASK_COMMIT_UNCERTAIN warning', () => {
    const ws = makeTmp('hm-lifecycle-compact-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.x = 1;\n', 'utf8');

    const ledger = new TaskLedger(ws);
    const task = ledger.createAndClaim({
      goal: 'Fix compaction continuity',
      acceptanceCriteria: ['Survive compact'],
      sourceRefs: ['src/app.js'],
      agentId: 'agent-c'
    });
    ledger.checkpoint({
      taskId: task.id,
      agentId: 'agent-c',
      expectedRevision: task.revision,
      leaseGeneration: task.leaseGeneration,
      nextAction: 'Patch src/app.js',
      openIssues: ['Retry duplication unresolved']
    });

    const engine = new RelayLifecycleEngine({ ledgerProvider: dir => new TaskLedger(dir) });
    engine.bindSession({
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 's-compact',
      actor: 'agent-c',
      taskId: task.id,
      trust: 'trusted_in_process',
      channelToken: 't-c'
    });

    // Flush snapshot on PreCompact (retaining lease ownership!)
    expect(engine.handleEvent({
      eventId: 'c1',
      kind: 'compact',
      sessionId: 's-compact',
      actor: 'agent-c',
      compactionEpoch: 1,
      seq: 5
    }, { recoveryMode: 'synchronous', simulateUncertainCommit: true })).toEqual({ kind: 'silent' });
    expect(ledger.get(task.id).owner).toBe('agent-c');

    // Mutate pinned file before resume -> reload must flag drift and suppress old nextAction!
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.x = 2;\n', 'utf8');
    const firstResume = engine.handleEvent({
      eventId: 'r1',
      kind: 'resume',
      sessionId: 's-compact',
      actor: 'agent-c'
    });
    expect(firstResume.kind).toBe('context');
    if (firstResume.kind === 'context') {
      expect(firstResume.text).toContain('DRIFTED: src/app.js');
      expect(firstResume.text).toContain('TASK_COMMIT_UNCERTAIN');
      expect(firstResume.text).not.toContain('Patch src/app.js');
    }

    // Duplicate delivery for same (actor, revision, liveEvidenceDigest, compactionEpoch) is silent!
    expect(engine.handleEvent({
      eventId: 'r2',
      kind: 'resume',
      sessionId: 's-compact',
      actor: 'agent-c'
    })).toEqual({ kind: 'silent' });

    // Gemini CLI explicitly advertises deferred compaction recovery
    const gemini = createGeminiCliAdapter();
    fs.mkdirSync(path.join(ws, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.gemini', 'settings.json'), '{}', 'utf8');
    const profile = gemini.detect(ws);
    expect(profile?.compactionRecovery).toBe('deferred');
    const enc = gemini.encode({ kind: 'context', text: 'deferred snapshot', deferred: true }, 'prompt');
    expect(enc).toMatchObject({ recoveryMode: 'deferred', additionalContext: 'deferred snapshot' });
  });

  it('performs transactional reversible setup/remove with byte-exact roundtrip, BOM/CRLF preservation, interruption recovery, and conflict safety', () => {
    const ws = makeTmp('hm-tx-install-');
    const stateRoot = makeTmp('hm-tx-state-');
    fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
    const hooksPath = path.join(ws, '.codex', 'hooks.json');
    const originalContent = '\uFEFF{\r\n  "userKey": "keep-me"\r\n}\r\n';
    fs.writeFileSync(hooksPath, originalContent, 'utf8');
    const originalBytes = fs.readFileSync(hooksPath);

    const codex = createCodexAdapter();
    const profile = codex.detect(ws)!;
    // Reject ephemeral _npx cache executable pinning
    expect(() => codex.plan(profile, [], { workspaceDir: ws, localBinPath: '/home/u/.npm/_npx/abc/cli.js' })).toThrow(/_npx/);

    const edits = codex.plan(profile, [], { workspaceDir: ws, localBinPath: '/usr/local/bin/hypersabmemory', pluginVersion: '1.7.0' });
    // 1. Interruption at step 1 leaves pending inverse recorded and original untouched
    expect(() => applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot, interruptAfterStep: 1 })).toThrow(/interruption/);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);
    expect(readOwnedEntries(ws, stateRoot)[0]?.status).toBe('pending');

    // Reconcile pending on remove without corrupting original
    const cleanPending = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(cleanPending.conflicts).toEqual([]);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);

    // 2. Full install preserves BOM/CRLF and userKey; repeat install is zero-diff idempotent
    const inst = applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot });
    expect(inst.applied).toHaveLength(1);
    const afterInstall = fs.readFileSync(hooksPath, 'utf8');
    expect(afterInstall.startsWith('\uFEFF')).toBe(true);
    expect(afterInstall).toContain('\r\n');
    expect(afterInstall).toContain('"userKey": "keep-me"');
    expect(applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot }).applied).toEqual([]);

    // 3. Clean remove achieves byte-exact roundtrip!
    const rm = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(rm.restored).toEqual(['.codex/hooks.json']);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);

    // 4. Conflict detection: user edit after install is NEVER clobbered!
    applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot });
    const userEdited = fs.readFileSync(hooksPath, 'utf8').replace('keep-me', 'user-edited-after-install');
    fs.writeFileSync(hooksPath, userEdited, 'utf8');
    const conflictRm = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(conflictRm.conflicts).toHaveLength(1);
    expect(fs.readFileSync(hooksPath, 'utf8')).toContain('user-edited-after-install');

    // Verify Claude adapter detection
    const claude = createClaudeCodeAdapter();
    expect(claude.detect(ws)).toBeUndefined();
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# Claude\n', 'utf8');
    expect(claude.detect(ws)?.host).toBe('claude');
  });

  it('meets zero-tax warm idle gate (<=20 ms, 0 model-visible tokens across 1,000 dispatches)', () => {
    const engine = new RelayLifecycleEngine();
    const durations: number[] = [];
    for (let i = 0; i < 1000; i++) {
      const t0 = performance.now();
      const out = engine.handleEvent({
        eventId: `idle-${i}`,
        kind: 'before',
        sessionId: 'unbound-session',
        actor: 'agent',
        toolClass: 'read'
      });
      durations.push(performance.now() - t0);
      expect(out).toEqual({ kind: 'silent' });
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)];
    const max = durations[durations.length - 1];
    expect(p95).toBeLessThanOrEqual(20);
    expect(max).toBeLessThanOrEqual(20);
  });
});
