import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  applyTransactionalInstall,
  applyTransactionalRemove,
  buildHarnessAdapters,
  computeApplyPatchPostimagesInMemory,
  computeExecutionQuarantineDigest,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createGeminiCliAdapter,
  LIFECYCLE_MCP_TOOL_NAME,
  provisionHostChannelSecret,
  readHostChannelSecret,
  redactDiagnosticCode,
  RelayLifecycleEngine,
  UnsupportedHostLifecycleError,
  type SessionBinding
} from '../src/hooks/relayLifecycle.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { OneShotSetupEngine } from '../src/cli/oneShotSetup.js';
import { appendPersistedTaskTrace } from '../src/harness/relay.js';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { HyperSABMemoryMcpServer } from '../src/mcp/server.js';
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
  it('passes 100 eligible + 100 negative deterministic codec cases across Codex, Claude Code, and Gemini CLI with per-event auth and zero false denials', () => {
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
    engine.bindSession({ ...binding, taskId: 'task-codec', taskRevision: 1 });

    const preSha = sha256('const a = 1;\n');
    const badPostSha = sha256('const a = bad;\n');
    const goodPostSha = sha256('const a = good;\n');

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
      engine.handleEvent(decodedAfter!, { channelToken: 'tok-secret' });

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
      const badOutcome = engine.handleEvent(eligibleBefore, { channelToken: 'tok-secret' });
      if (badOutcome.kind === 'deny') {
        eligibleDenied += 1;
        const reply = adapter.encode(badOutcome, 'before');
        expect(JSON.stringify(reply)).toContain('deny');
        if (adapter.host === 'codex' || adapter.host === 'claude') {
          expect((reply.hookSpecificOutput as Record<string, unknown>).hookEventName).toBe('PreToolUse');
        }
      }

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
      const goodOutcome = engine.handleEvent(negativeBefore, { channelToken: 'tok-secret' });
      if (goodOutcome.kind === 'deny') negativeFalseDenials += 1;
      expect(adapter.encode(goodOutcome, 'before')).toEqual({});
    }

    expect(eligibleDenied).toBe(100);
    expect(negativeFalseDenials).toBe(0);
  });

  it('P3 regression: decodes native Codex Bash/apply_patch payloads, requires per-event auth + complete evidence, invalidates on pass, isolates across tasks, and verifies override authority', () => {
    const ws = makeTmp('hm-p3-');
    const stateRoot = makeTmp('hm-p3-state-');
    const targetPath = path.join(ws, 'src', 'a.js');
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, 'export const v = 1;\n', 'utf8');
    const preSha = sha256('export const v = 1;\n');
    const badPost = sha256('export const v = 999;\n');

    // Non-model-visible channel secret stored outside repo
    const { token } = provisionHostChannelSecret(ws, 'sess-codex', stateRoot);
    expect(readHostChannelSecret(ws, 'sess-codex', stateRoot)).toBe(token);

    // 1. Native Codex Bash & apply_patch payload decoding
    const codex = createCodexAdapter();
    const bindingA: SessionBinding = {
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 'sess-codex',
      actor: 'agent-a',
      taskId: 'task-A',
      taskRevision: 1,
      trust: 'host_isolated',
      channelToken: token,
      overrideToken: 'override-secret-A'
    };
    const decodedBash = codex.decode({
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'node --test test/a.test.js' },
      tool_response: { exit_code: 1 }
    }, bindingA)!;
    expect(decodedBash.toolClass).toBe('shell');
    expect(decodedBash.runnerArgv).toEqual(['node', '--test', 'test/a.test.js']);
    expect(decodedBash.resultKind).toBe('fail');
    expect(decodedBash.diagnosticCode).toBe('EXIT_1');

    const decodedPatch = codex.decode({
      hook_event_name: 'PreToolUse',
      tool_name: 'apply_patch',
      tool_input: { patch: '*** Begin Patch\n*** Update File: src/a.js\n@@\n-1\n+2\n*** End Patch' }
    }, bindingA)!;
    expect(decodedPatch.toolClass).toBe('edit');
    expect(decodedPatch.paths).toEqual(['src/a.js']);

    // Unproven host plans explicitly refuse to emit broken hook configs
    const claude = createClaudeCodeAdapter();
    const gemini = createGeminiCliAdapter();
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# c\n');
    fs.mkdirSync(path.join(ws, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.gemini', 'settings.json'), '{}');
    expect(() => claude.plan(claude.detect(ws)!, [], { workspaceDir: ws, localBinPath: '/bin/hsm' })).toThrow(UnsupportedHostLifecycleError);
    expect(() => gemini.plan(gemini.detect(ws)!, [], { workspaceDir: ws, localBinPath: '/bin/hsm' })).toThrow(UnsupportedHostLifecycleError);

    const engine = new RelayLifecycleEngine({ privateStateRoot: stateRoot });
    engine.bindSession(bindingA);
    // Task B (untrusted!) in same workspace
    engine.bindSession({
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 'sess-untrusted-B',
      actor: 'agent-b',
      taskId: 'task-B',
      taskRevision: 1,
      trust: 'untrusted'
    });

    // 2. Missing per-event channelToken stays UNTRUSTED even on a trusted session!
    engine.handleEvent({
      eventId: 'no-tok',
      kind: 'after',
      sessionId: 'sess-codex',
      actor: 'agent-a',
      toolClass: 'shell',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': preSha },
      candidatePostimageByPath: { 'src/a.js': badPost },
      runnerArgv: ['node', '--test'],
      resultKind: 'fail',
      diagnosticCode: 'FORGED_WITHOUT_CHANNEL_TOKEN'
    });
    expect(engine.handleEvent({
      eventId: 'check-no-tok',
      kind: 'before',
      sessionId: 'sess-codex',
      actor: 'agent-a',
      toolClass: 'edit',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': preSha },
      candidatePostimageByPath: { 'src/a.js': badPost },
      runnerArgv: ['node', '--test']
    }, { channelToken: token })).toEqual({ kind: 'silent' });

    // 3. Single authenticated failure with incomplete evidence stays ADVISORY (never denies).
    engine.handleEvent({
      eventId: 'inc-fail',
      kind: 'after',
      sessionId: 'sess-codex',
      actor: 'agent-a',
      toolClass: 'shell',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': preSha },
      resultKind: 'fail',
      diagnosticCode: 'INCOMPLETE_FAIL'
    }, { channelToken: token });
    expect(engine.handleEvent({
      eventId: 'inc-check',
      kind: 'before',
      sessionId: 'sess-codex',
      actor: 'agent-a',
      toolClass: 'edit',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': preSha },
      candidatePostimageByPath: { 'src/a.js': badPost },
      runnerArgv: ['node', '--test']
    }, { channelToken: token })).toEqual({ kind: 'silent' });

    // 4. Complete authenticated failure denies task-A ONLY (NEVER task-B!), rejects unauthenticated override, and clears on PASS!
    const completeEv = {
      sessionId: 'sess-codex',
      actor: 'agent-a',
      paths: ['src/a.js'],
      preimageSha256ByPath: { 'src/a.js': preSha },
      candidatePostimageByPath: { 'src/a.js': badPost },
      runnerArgv: ['node', '--test'],
      checkId: 'chk-a'
    };
    engine.handleEvent({ ...completeEv, eventId: 'comp-fail', kind: 'after', toolClass: 'shell', resultKind: 'fail', diagnosticCode: 'E_FAIL' }, { channelToken: token });
    // Task A exact replay is denied
    expect(engine.handleEvent({ ...completeEv, eventId: 'comp-deny-A', kind: 'before', toolClass: 'edit' }, { channelToken: token }).kind).toBe('deny');
    // Unrelated untrusted Task B is NOT denied by Task A's rejection!
    expect(engine.handleEvent({
      ...completeEv,
      sessionId: 'sess-untrusted-B',
      actor: 'agent-b',
      eventId: 'comp-allow-B',
      kind: 'before',
      toolClass: 'edit'
    })).toEqual({ kind: 'silent' });
    // Unauthenticated overrideApproved: true CANNOT bypass denial!
    expect(engine.handleEvent({ ...completeEv, eventId: 'bad-override', kind: 'before', toolClass: 'edit', overrideApproved: true }, { channelToken: token }).kind).toBe('deny');
    // Authorized overrideToken CAN bypass denial!
    expect(engine.handleEvent({ ...completeEv, eventId: 'good-override', kind: 'before', toolClass: 'edit', overrideApproved: true }, { channelToken: token, overrideToken: 'override-secret-A' })).toEqual({ kind: 'silent' });
    // Newer passing check invalidates rejection immediately!
    engine.handleEvent({ ...completeEv, eventId: 'comp-pass', kind: 'after', toolClass: 'shell', resultKind: 'pass' }, { channelToken: token });
    expect(engine.handleEvent({ ...completeEv, eventId: 'after-pass-A', kind: 'before', toolClass: 'edit' }, { channelToken: token })).toEqual({ kind: 'silent' });

    expect(redactDiagnosticCode('api_key=sk-1234567890abcdef')).toBe('REDACTED_DIAGNOSTIC');
    expect(redactDiagnosticCode('Bearer eyJhbGciOiJIUzI1NiJ9.a.b')).toBe('REDACTED_DIAGNOSTIC');
    const d1 = computeExecutionQuarantineDigest({ paths: [{ path: 'a.js', sha256: preSha }], runnerArgv: ['node', '--test'] });
    const d2 = computeExecutionQuarantineDigest({ paths: [{ path: 'a.js', sha256: preSha }], runnerArgv: ['node', '--TEST'] });
    expect(d1).not.toBe(d2);
  });

  it('P4 regression: persists compaction snapshots across restart, verifies stateDigest, rebuilds rev 3 from authoritative TaskLedger, and catches double-edit drift on the same file', () => {
    const ws = makeTmp('hm-p4-');
    const stateRoot = makeTmp('hm-p4-state-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.x = 1;\n', 'utf8');

    const ledger = new TaskLedger(ws);
    const task = ledger.createAndClaim({
      goal: 'Fix compaction continuity',
      acceptanceCriteria: ['Survive compact'],
      sourceRefs: ['src/app.js'],
      agentId: 'agent-c'
    });
    // Revision 2: OLD_STATE
    ledger.checkpoint({
      taskId: task.id,
      agentId: 'agent-c',
      expectedRevision: task.revision,
      leaseGeneration: task.leaseGeneration,
      nextAction: 'OLD_STATE',
      openIssues: ['OLD_ISSUE']
    });

    const engine1 = new RelayLifecycleEngine({ ledgerProvider: (dir) => new TaskLedger(dir), privateStateRoot: stateRoot });
    engine1.bindSession({
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 's-compact',
      actor: 'agent-c',
      taskId: task.id,
      trust: 'trusted_in_process',
      channelToken: 't-c'
    });

    // Compact at rev 2 (OLD_STATE) with reconcileUncertain flag
    expect(engine1.handleEvent({
      eventId: 'c1',
      kind: 'compact',
      sessionId: 's-compact',
      actor: 'agent-c',
      compactionEpoch: 1,
      seq: 5
    }, { channelToken: 't-c', recoveryMode: 'synchronous', reconcileUncertain: true })).toEqual({ kind: 'silent' });
    expect(ledger.get(task.id).owner).toBe('agent-c');

    // Advance authoritative ledger to rev 3 (NEW_STATE) with identical pins!
    const t2 = ledger.get(task.id);
    ledger.checkpoint({
      taskId: task.id,
      agentId: 'agent-c',
      expectedRevision: t2.revision,
      leaseGeneration: t2.leaseGeneration,
      nextAction: 'NEW_STATE',
      openIssues: ['NEW_ISSUE']
    });

    // Simulate PROCESS RESTART with a brand-new engine instance!
    const engine2 = new RelayLifecycleEngine({ ledgerProvider: (dir) => new TaskLedger(dir), privateStateRoot: stateRoot });
    engine2.bindSession({
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 's-compact',
      actor: 'agent-c',
      taskId: task.id,
      trust: 'trusted_in_process',
      channelToken: 't-c'
    });

    // Resume MUST show r3 + NEW_STATE + NEW_ISSUE (NEVER OLD_STATE!) + TASK_COMMIT_UNCERTAIN reconciliation
    const rev3Resume = engine2.handleEvent({ eventId: 'r0', kind: 'resume', sessionId: 's-compact', actor: 'agent-c' }, { channelToken: 't-c' });
    expect(rev3Resume.kind).toBe('context');
    if (rev3Resume.kind === 'context') {
      expect(rev3Resume.text).toContain('r3');
      expect(rev3Resume.text).toContain('NEW_STATE');
      expect(rev3Resume.text).not.toContain('OLD_STATE');
      expect(rev3Resume.text).toContain('TASK_COMMIT_UNCERTAIN');
    }

    // First modification to src/app.js triggers DRIFTED
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.x = 2;\n', 'utf8');
    const drift1 = engine2.handleEvent({ eventId: 'r1', kind: 'resume', sessionId: 's-compact', actor: 'agent-c' }, { channelToken: 't-c' });
    expect(drift1.kind).toBe('context');
    if (drift1.kind === 'context') {
      expect(drift1.text).toContain('DRIFTED: src/app.js');
      expect(drift1.text).not.toContain('NEW_STATE');
    }

    // Duplicate resume on IDENTICAL live bytes is silent
    expect(engine2.handleEvent({ eventId: 'r2', kind: 'resume', sessionId: 's-compact', actor: 'agent-c' }, { channelToken: 't-c' })).toEqual({ kind: 'silent' });

    // SECOND modification to the SAME file MUST trigger DRIFTED again (full live bytes hashed, not just filename!)
    fs.writeFileSync(path.join(ws, 'src', 'app.js'), 'exports.x = 3;\n', 'utf8');
    const drift2 = engine2.handleEvent({ eventId: 'r3', kind: 'resume', sessionId: 's-compact', actor: 'agent-c' }, { channelToken: 't-c' });
    expect(drift2.kind).toBe('context');
    if (drift2.kind === 'context') {
      expect(drift2.text).toContain('DRIFTED: src/app.js');
    }

    // Gemini CLI explicitly advertises deferred compaction recovery and advisory_only status
    const gemini = createGeminiCliAdapter();
    fs.mkdirSync(path.join(ws, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.gemini', 'settings.json'), '{}', 'utf8');
    const profile = gemini.detect(ws);
    expect(profile?.compactionRecovery).toBe('deferred');
    expect(profile?.status).toBe('advisory_only');
    const enc = gemini.encode({ kind: 'context', text: 'deferred snapshot', deferred: true }, 'prompt');
    expect(enc).toMatchObject({ recoveryMode: 'deferred', additionalContext: 'deferred snapshot' });
  });

  it('performs transactional reversible setup/remove with documented nested Codex hook schema, BOM/CRLF preservation, interruption recovery, and conflict safety', () => {
    const ws = makeTmp('hm-tx-install-');
    const stateRoot = makeTmp('hm-tx-state-');
    fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
    const hooksPath = path.join(ws, '.codex', 'hooks.json');
    const originalContent = '\uFEFF{\r\n  "userKey": "keep-me"\r\n}\r\n';
    fs.writeFileSync(hooksPath, originalContent, 'utf8');
    const originalBytes = fs.readFileSync(hooksPath);

    const codex = createCodexAdapter();
    const profile = codex.detect(ws)!;
    expect(() => codex.plan(profile, [], { workspaceDir: ws, localBinPath: '/home/u/.npm/_npx/abc/cli.js' })).toThrow(/_npx/);

    const edits = codex.plan(profile, [], { workspaceDir: ws, localBinPath: '/usr/local/bin/hypersabmemory', pluginVersion: '1.7.0', channelId: 'sess-1' });
    // Documented nested warm Codex mcp_tool schema:
    // - NEVER emits a cold CLI command hook
    // - tool matcher ONLY on PreToolUse / PostToolUse (never on SessionStart / PreCompact / PostCompact)
    // - includes PostCompact!
    const plannedObj = JSON.parse(edits[0].intendedBytes.toString('utf8').replace(/^\uFEFF/, '')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; server: string; tool: string; command?: string }> }>>;
    };
    expect(plannedObj.hooks.PreToolUse[0].matcher).toBe('Bash|apply_patch|Edit|Write');
    expect(plannedObj.hooks.PostToolUse[0].matcher).toBe('Bash|apply_patch|Edit|Write');
    expect(plannedObj.hooks.PreCompact[0].matcher).toBeUndefined();
    expect(plannedObj.hooks.PostCompact[0].matcher).toBeUndefined();
    expect(plannedObj.hooks.SessionStart[0].matcher).toBeUndefined();
    for (const evName of ['PreToolUse', 'PostToolUse', 'PreCompact', 'PostCompact', 'SessionStart']) {
      const h = plannedObj.hooks[evName][0].hooks[0];
      expect(h.type).toBe('mcp_tool');
      expect(h.server).toBe('hypersabmemory');
      expect(h.tool).toBe(LIFECYCLE_MCP_TOOL_NAME);
      expect(h.command).toBeUndefined();
    }

    expect(() => applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot, interruptAfterStep: 1 })).toThrow(/interruption/);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);
    expect(readOwnedEntries(ws, stateRoot)[0]?.status).toBe('pending');

    const cleanPending = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(cleanPending.conflicts).toEqual([]);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);

    const inst = applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot });
    expect(inst.applied).toHaveLength(1);
    const afterInstall = fs.readFileSync(hooksPath, 'utf8');
    expect(afterInstall.startsWith('\uFEFF')).toBe(true);
    expect(afterInstall).toContain('\r\n');
    expect(afterInstall).toContain('"userKey": "keep-me"');
    const repeat = applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot });
    expect(repeat.applied).toEqual([]);
    expect(repeat.conflicts).toEqual([]);

    const rm = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(rm.restored).toEqual(['.codex/hooks.json']);
    expect(fs.readFileSync(hooksPath)).toEqual(originalBytes);

    applyTransactionalInstall(ws, edits, { privateStateRoot: stateRoot });
    const userEdited = fs.readFileSync(hooksPath, 'utf8').replace('keep-me', 'user-edited-after-install');
    fs.writeFileSync(hooksPath, userEdited, 'utf8');
    const conflictRm = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(conflictRm.conflicts).toHaveLength(1);
    expect(fs.readFileSync(hooksPath, 'utf8')).toContain('user-edited-after-install');

    const claude = createClaudeCodeAdapter();
    expect(claude.detect(ws)).toBeUndefined();
    fs.writeFileSync(path.join(ws, 'CLAUDE.md'), '# Claude\n', 'utf8');
    expect(claude.detect(ws)?.status).toBe('advisory_only');
  });

  it('P2 regression: v1->v2 upgrade deletes originally absent file, avoids copying credentials into inverse patches, and recovers from all interruption points', () => {
    const ws = makeTmp('hm-tx-p2-');
    const stateRoot = makeTmp('hm-tx-p2-state-');

    const absentRel = '.codex/new-config.json';
    const absentAbs = path.join(ws, absentRel);
    const v1Bytes = Buffer.from('{"version":1}\n', 'utf8');
    const v2Bytes = Buffer.from('{"version":2}\n', 'utf8');
    const inst1 = applyTransactionalInstall(
      ws,
      [{ relativePath: absentRel, locator: 'loc', expectedPreimageSha256: null, intendedBytes: v1Bytes }],
      { privateStateRoot: stateRoot }
    );
    expect(inst1.applied).toHaveLength(1);
    expect(inst1.applied[0].createdByInstall).toBe(true);

    const inst2 = applyTransactionalInstall(
      ws,
      [{ relativePath: absentRel, locator: 'loc', expectedPreimageSha256: sha256(v1Bytes.toString('utf8')), intendedBytes: v2Bytes }],
      { privateStateRoot: stateRoot }
    );
    expect(inst2.applied).toHaveLength(1);
    expect(inst2.applied[0].createdByInstall).toBe(true);

    const rmV2 = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(rmV2.conflicts).toEqual([]);
    expect(rmV2.removed).toEqual([absentRel]);
    expect(fs.existsSync(absentAbs)).toBe(false);

    const secretRel = '.mcp.json';
    const secretAbs = path.join(ws, secretRel);
    const secretToken = 'ghp_DO_NOT_COPY_INTO_INVERSE_BACKUP_9999';
    const origSecret = `{\n  "mcpServers": {\n    "github": { "env": { "TOKEN": "${secretToken}" } }\n  }\n}\n`;
    const nextSecret = `{\n  "mcpServers": {\n    "github": { "env": { "TOKEN": "${secretToken}" } },\n    "hypersabmemory": { "command": "node", "args": ["mcp"] }\n  }\n}\n`;
    fs.writeFileSync(secretAbs, origSecret, 'utf8');
    applyTransactionalInstall(
      ws,
      [{ relativePath: secretRel, locator: 'loc-secret', expectedPreimageSha256: sha256(origSecret), intendedBytes: Buffer.from(nextSecret, 'utf8') }],
      { privateStateRoot: stateRoot }
    );
    const invFiles: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else invFiles.push(full);
      }
    };
    walk(stateRoot);
    for (const f of invFiles) {
      expect(fs.readFileSync(f, 'utf8')).not.toContain(secretToken);
    }
    const secRm = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(secRm.conflicts).toEqual([]);
    expect(fs.readFileSync(secretAbs, 'utf8')).toBe(origSecret);

    const f1 = path.join(ws, 'one.txt');
    const f2 = path.join(ws, 'two.txt');
    const f1Orig = 'ONE_ORIG\n';
    const f2Orig = 'TWO_ORIG\n';
    fs.writeFileSync(f1, f1Orig, 'utf8');
    fs.writeFileSync(f2, f2Orig, 'utf8');
    const multiEdits = [
      { relativePath: 'one.txt', locator: 'l1', expectedPreimageSha256: sha256(f1Orig), intendedBytes: Buffer.from('ONE_NEW\n', 'utf8') },
      { relativePath: 'two.txt', locator: 'l2', expectedPreimageSha256: sha256(f2Orig), intendedBytes: Buffer.from('TWO_NEW\n', 'utf8') }
    ];

    expect(() => applyTransactionalInstall(ws, multiEdits, { privateStateRoot: stateRoot, interruptAt: 'after_replace', interruptOnFileIndex: 1 })).toThrow(/after_replace/);
    expect(fs.readFileSync(f1, 'utf8')).toBe('ONE_NEW\n');
    expect(readOwnedEntries(ws, stateRoot)[0]?.status).toBe('pending');
    const recAfterReplace = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(recAfterReplace.conflicts).toEqual([]);
    expect(fs.readFileSync(f1, 'utf8')).toBe(f1Orig);

    expect(() => applyTransactionalInstall(ws, multiEdits, { privateStateRoot: stateRoot, interruptAt: 'before_replace', interruptOnFileIndex: 2 })).toThrow(/before_replace/);
    const recSecond = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(recSecond.conflicts).toEqual([]);
    expect(fs.readFileSync(f1, 'utf8')).toBe(f1Orig);
    expect(fs.readFileSync(f2, 'utf8')).toBe(f2Orig);

    applyTransactionalInstall(ws, multiEdits, { privateStateRoot: stateRoot });
    expect(() => applyTransactionalRemove(ws, { privateStateRoot: stateRoot, interruptAt: 'before_inverse_dispose' })).toThrow(/before_inverse_dispose/);
    const recDispose = applyTransactionalRemove(ws, { privateStateRoot: stateRoot });
    expect(recDispose.conflicts).toEqual([]);
    expect(fs.readFileSync(f1, 'utf8')).toBe(f1Orig);
    expect(fs.readFileSync(f2, 'utf8')).toBe(f2Orig);
    expect(readOwnedEntries(ws, stateRoot)).toEqual([]);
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
    expect(durations[Math.floor(durations.length * 0.95)]).toBeLessThanOrEqual(20);
    expect(durations[durations.length - 1]).toBeLessThanOrEqual(20);
  });

  it('wires end-to-end warm MCP lifecycle: native apply_patch in-memory postimage denial, PreCompact->PostCompact reload, persisted /api/tasks/traces, and opt-in --native-hooks setup', async () => {
    const ws = makeTmp('hm-e2e-warm-');
    const stateRoot = makeTmp('hm-e2e-state-');
    fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    const targetFile = path.join(ws, 'src', 'app.js');
    fs.writeFileSync(targetFile, 'exports.val = 1;\n', 'utf8');

    // 1. Default setup creates ZERO .codex/hooks.json; opt-in --native-hooks wires nested mcp_tool + private secret.
    const defaultRes = await new OneShotSetupEngine(ws).executeSetup({ privateStateRoot: stateRoot, zeroTax: true });
    expect(defaultRes.success).toBe(true);
    expect(fs.existsSync(path.join(ws, '.codex', 'hooks.json'))).toBe(false);

    const optInRes = await new OneShotSetupEngine(ws).executeSetup({ privateStateRoot: stateRoot, zeroTax: true, nativeHooks: true, hookChannelId: 'chan-e2e' });
    expect(optInRes.success).toBe(true);
    expect(fs.existsSync(path.join(ws, '.codex', 'hooks.json'))).toBe(true);
    const token = readHostChannelSecret(ws, 'chan-e2e', stateRoot)!;
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    const hooksObj = JSON.parse(fs.readFileSync(path.join(ws, '.codex', 'hooks.json'), 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; tool: string }> }>>;
    };
    expect(hooksObj.hooks.PreToolUse[0].hooks[0]).toMatchObject({ type: 'mcp_tool', tool: LIFECYCLE_MCP_TOOL_NAME });
    expect(hooksObj.hooks.PostCompact[0].matcher).toBeUndefined();

    // 2. Native apply_patch in-memory hunk hashing produces real preimage/postimage WITHOUT touching disk!
    const patch = '*** Begin Patch\n*** Update File: src/app.js\n@@\n-exports.val = 1;\n+exports.val = 999;\n*** End Patch\n';
    const computed = computeApplyPatchPostimagesInMemory(ws, patch);
    expect(computed.preimageSha256ByPath['src/app.js']).toBe(sha256('exports.val = 1;\n'));
    expect(computed.candidatePostimageByPath['src/app.js']).toBe(sha256('exports.val = 999;\n'));
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('exports.val = 1;\n');

    // 3. Real warm MCP server lifecycle: PostToolUse failure -> PreToolUse native apply_patch denial -> PreCompact -> PostCompact reload -> /api/tasks/traces!
    const ledger = new TaskLedger(ws);
    const task = ledger.createAndClaim({
      goal: 'Warm MCP lifecycle E2E',
      acceptanceCriteria: ['Denies exact replay and persists traces'],
      sourceRefs: ['src/app.js'],
      agentId: 'codex-host'
    });
    const mcp = new HyperSABMemoryMcpServer(ws, { privateStateRoot: stateRoot });
    const binding: SessionBinding = {
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 'chan-e2e',
      actor: 'codex-host',
      taskId: task.id,
      trust: 'host_isolated',
      channelToken: token
    };
    mcp.bindLifecycleSession(binding);
    const codex = createCodexAdapter();

    const postEv = codex.decode({
      hook_event_name: 'PostToolUse',
      eventId: 'ev-e2e-fail',
      tool_name: 'apply_patch',
      tool_input: { patch },
      runnerArgv: ['node', '--test'],
      checkId: 'chk-e2e',
      resultKind: 'fail',
      diagnosticCode: 'E_BAD_VAL'
    }, binding)!;
    mcp.handleAuthenticatedHostEvent(postEv, { channelToken: token });

    // PreToolUse with SAME native apply_patch (no synthetic candidatePostimageByPath!) MUST DENY!
    const preEv = codex.decode({
      hook_event_name: 'PreToolUse',
      eventId: 'ev-e2e-replay',
      tool_name: 'apply_patch',
      tool_input: { patch },
      runnerArgv: ['node', '--test'],
      checkId: 'chk-e2e'
    }, binding)!;
    const preOutcome = mcp.handleAuthenticatedHostEvent(preEv, { channelToken: token });
    expect(preOutcome.kind).toBe('deny');
    const encodedDeny = codex.encode(preOutcome, 'before');
    expect((encodedDeny.hookSpecificOutput as Record<string, unknown>).permissionDecision).toBe('deny');
    expect((encodedDeny.hookSpecificOutput as Record<string, unknown>).hookEventName).toBe('PreToolUse');

    // PreCompact -> PostCompact reload
    mcp.handleAuthenticatedHostEvent({ eventId: 'ev-e2e-compact', kind: 'compact', sessionId: 'chan-e2e', actor: 'codex-host', compactionEpoch: 1, seq: 1 }, { channelToken: token });
    const reload = mcp.handleAuthenticatedHostEvent({ eventId: 'ev-e2e-resume', kind: 'resume', sessionId: 'chan-e2e', actor: 'codex-host' }, { channelToken: token });
    expect(reload.kind).toBe('context');

    // /api/tasks/traces serves REAL persisted lifecycle events written automatically by production engine!
    const dash = new DashboardServer(0, ws);
    await dash.start();
    try {
      const port = ((dash as any).server.address() as { port: number }).port;
      const resp = await fetch(`http://127.0.0.1:${port}/api/tasks/traces`);
      const body = await resp.json() as {
        historyStatus: string;
        traces: Array<{ attempts: Array<{ action: string; outcome: string }>; proofReceipts: Array<unknown>; gaps: string[] }>;
      };
      expect(body.historyStatus).toBe('ok');
      expect(body.traces[0].attempts.some((a) => a.action === 'before:quarantine_deny' && a.outcome === 'blocked')).toBe(true);
      expect(body.traces[0].proofReceipts.length).toBeGreaterThanOrEqual(3);
      expect(body.traces[0].gaps).toEqual([]);
    } finally {
      await dash.stop();
    }

    // Real recordObservedCheckpoint commits cleanly through TaskLedger
    const cpEngine = new RelayLifecycleEngine({
      ledgerProvider: (dir) => new TaskLedger(dir),
      privateStateRoot: stateRoot,
      traceWriter: appendPersistedTaskTrace
    });
    const cpRes = cpEngine.recordObservedCheckpoint(ws, binding, {
      taskId: task.id,
      summary: 'Observed via lifecycle engine',
      nextAction: 'Verify fix'
    });
    expect(cpRes.status).toBe('committed');
    expect(ledger.get(task.id).summary).toBe('Observed via lifecycle engine');
  }, 20_000);

  it('P3 adversarial: untrusted MCP callers and unauthenticated handleEvent calls cannot mutate bindings, seenEvents, rejections, snapshots, or observed traces', async () => {
    const ws = makeTmp('hm-p3-adv-');
    const stateRoot = makeTmp('hm-p3-adv-state-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    const targetFile = path.join(ws, 'src', 'a.js');
    fs.writeFileSync(targetFile, 'export const a = 1;\n', 'utf8');
    const staleSha = sha256('export const a = 0;\n');
    const liveSha = sha256('export const a = 1;\n');
    const badPostSha = sha256('export const a = 999;\n');

    const { token } = provisionHostChannelSecret(ws, 'chan-adv', stateRoot);
    const ledger = new TaskLedger(ws);
    const realTask = ledger.createAndClaim({
      goal: 'Real protected task',
      acceptanceCriteria: ['Stay isolated from untrusted callers'],
      sourceRefs: ['src/a.js'],
      agentId: 'codex-host'
    });
    const fakeTask = ledger.createAndClaim({
      goal: 'Attacker task',
      acceptanceCriteria: ['Must never bind'],
      sourceRefs: ['src/a.js'],
      agentId: 'attacker'
    });

    const mcp = new HyperSABMemoryMcpServer(ws, { privateStateRoot: stateRoot });
    const binding: SessionBinding = {
      workspaceDir: ws,
      canonicalRoot: ws,
      sessionId: 'chan-adv',
      actor: 'codex-host',
      taskId: realTask.id,
      trust: 'host_isolated',
      channelToken: token
    };
    mcp.bindLifecycleSession(binding);

    // Seed a real authenticated compaction snapshot at epoch 1
    mcp.handleAuthenticatedHostEvent(
      { eventId: 'real-compact-1', kind: 'compact', sessionId: 'chan-adv', actor: 'codex-host', compactionEpoch: 1, seq: 1 },
      { channelToken: token }
    );

    const tracePath = path.join(ws, '.hypersabmemory', 'task_traces.jsonl');
    const traceCountBefore = fs.existsSync(tracePath)
      ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length
      : 0;
    const rejDir = path.join(stateRoot, 'rejections');
    const rejFilesBefore = fs.existsSync(rejDir) ? fs.readdirSync(rejDir) : [];

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'adv-client', version: '1.0.0' });
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const callUntrusted = async (args: Record<string, unknown>) => {
        const res = await client.callTool({ name: LIFECYCLE_MCP_TOOL_NAME, arguments: args });
        const text = (res.content as Array<{ text?: string }>)[0]?.text ?? '{}';
        return JSON.parse(text) as Record<string, unknown>;
      };

      // 1. Attempt to clobber bindSession() with fakeTask (no token & wrong token)
      const bindNoTok = await callUntrusted({
        channelId: 'chan-adv',
        taskId: fakeTask.id,
        event: { hook_event_name: 'PreCompact', eventId: 'atk-bind', compactionEpoch: 99, seq: 99 }
      });
      expect(bindNoTok).toMatchObject({ advisory: true, trusted: false, outcome: 'no-op' });
      const bindBadTok = await callUntrusted({
        channelId: 'chan-adv',
        channelToken: '0'.repeat(64),
        taskId: fakeTask.id,
        event: { hook_event_name: 'PreCompact', eventId: 'atk-bind-bad', compactionEpoch: 99, seq: 99 }
      });
      expect(bindBadTok).toMatchObject({ advisory: true, trusted: false, outcome: 'no-op' });

      // 2. Attempt to poison seenEvents with the exact eventId of a future real PostCompact resume
      const poisonRes = await callUntrusted({
        channelId: 'chan-adv',
        event: { hook_event_name: 'PreToolUse', tool_name: 'Edit', eventId: 'real-resume-target', paths: ['src/a.js'] }
      });
      expect(poisonRes).toMatchObject({ advisory: true, trusted: false, outcome: 'no-op' });

      // 3. Attempt to trigger a stale-preimage deny via MCP without channelToken
      const staleRes = await callUntrusted({
        channelId: 'chan-adv',
        event: {
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          eventId: 'atk-stale',
          paths: ['src/a.js'],
          preimageSha256ByPath: { 'src/a.js': staleSha }
        }
      });
      expect(staleRes).toMatchObject({ advisory: true, trusted: false, outcome: 'no-op' });

      // 4. Attempt to persist advisory rejection & forge provenance:"observed" trace via MCP
      const failRes = await callUntrusted({
        channelId: 'chan-adv',
        event: {
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          eventId: 'atk-fail',
          paths: ['src/a.js'],
          preimageSha256ByPath: { 'src/a.js': liveSha },
          candidatePostimageByPath: { 'src/a.js': badPostSha },
          runnerArgv: ['node', '--test'],
          resultKind: 'fail',
          diagnosticCode: 'FORGED_FAIL'
        }
      });
      expect(failRes).toMatchObject({ advisory: true, trusted: false, outcome: 'no-op' });

      // 5. Same 5 attacks directly against RelayLifecycleEngine.handleEvent() without valid channelToken
      const directEngine = new RelayLifecycleEngine({
        ledgerProvider: (dir) => new TaskLedger(dir),
        privateStateRoot: stateRoot,
        persistRejections: true,
        traceWriter: appendPersistedTaskTrace
      });
      directEngine.bindSession(binding);
      expect(directEngine.handleEvent({
        eventId: 'real-resume-target',
        kind: 'before',
        sessionId: 'chan-adv',
        actor: 'attacker',
        toolClass: 'edit',
        paths: ['src/a.js'],
        preimageSha256ByPath: { 'src/a.js': staleSha }
      })).toEqual({ kind: 'silent' });
      expect(directEngine.handleEvent({
        eventId: 'atk-direct-fail',
        kind: 'after',
        sessionId: 'chan-adv',
        actor: 'attacker',
        toolClass: 'shell',
        paths: ['src/a.js'],
        preimageSha256ByPath: { 'src/a.js': liveSha },
        candidatePostimageByPath: { 'src/a.js': badPostSha },
        runnerArgv: ['node', '--test'],
        resultKind: 'fail',
        diagnosticCode: 'FORGED_DIRECT'
      })).toEqual({ kind: 'silent' });
      expect(directEngine.handleEvent({
        eventId: 'atk-direct-compact',
        kind: 'compact',
        sessionId: 'chan-adv',
        actor: 'attacker',
        compactionEpoch: 99,
        seq: 99
      })).toEqual({ kind: 'silent' });
      expect(directEngine.getRejectionCount()).toBe(0);

      // Verify compaction snapshot stayed at epoch 1 (NOT overwritten to 99)
      const snap = directEngine.getSnapshot(realTask.id, ws);
      expect(snap?.compactionEpoch).toBe(1);
      expect(directEngine.getSnapshot(fakeTask.id, ws)).toBeUndefined();

      // Verify no new advisory rejections were persisted
      const rejFilesAfter = fs.existsSync(rejDir) ? fs.readdirSync(rejDir) : [];
      expect(rejFilesAfter).toEqual(rejFilesBefore);

      // Verify zero forged observed traces were written
      const traceCountAfter = fs.existsSync(tracePath)
        ? fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(traceCountAfter).toBe(traceCountBefore);

      // Verify real authenticated PostCompact resume with 'real-resume-target' was NOT poisoned
      // and still reports realTask (NOT fakeTask) at epoch 1!
      const legitResume = mcp.handleAuthenticatedHostEvent(
        { eventId: 'real-resume-target', kind: 'resume', sessionId: 'chan-adv', actor: 'codex-host' },
        { channelToken: token }
      );
      expect(legitResume.kind).toBe('context');
      if (legitResume.kind === 'context') {
        expect(legitResume.text).toContain(realTask.id.slice(0, 12));
        expect(legitResume.text).toContain('epoch:1');
        expect(legitResume.text).not.toContain(fakeTask.id.slice(0, 12));
      }
      // Also confirm on directEngine that seenEvents was not poisoned
      const directLegitResume = directEngine.handleEvent(
        { eventId: 'real-resume-target', kind: 'resume', sessionId: 'chan-adv', actor: 'codex-host' },
        { channelToken: token }
      );
      expect(directLegitResume.kind).toBe('context');
      if (directLegitResume.kind === 'context') {
        expect(directLegitResume.text).toContain('epoch:1');
      }
    } finally {
      await client.close();
      await serverTransport.close().catch(() => undefined);
    }
  }, 20_000);
});
