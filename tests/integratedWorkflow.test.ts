import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { executeTaskTool } from '../src/mcp/taskTools.js';
import { experienceSourceFingerprint } from '../src/harness/adaptiveTaskContext.js';
import { gitStatusExecutable } from '../src/harness/gitWorktree.js';
import { restoreTaskContext, TASK_CAPSULE_TOKEN_BUDGET } from '../src/harness/taskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { applyStructuredCheckpoint, parseCheckpointInput } from '../src/cli/checkpointInput.js';
import { resumeTask, startTask } from '../src/cli/taskWorkflow.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGitWorkspace(): string {
  const dir = makeTempDir('hm-integrated-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'matcher.ts'), 'export function matchPrefix(s: string) { return s.startsWith("a"); }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'notes.md'), '# Notes\nDecision: Keep boundary checks explicit.\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('combined workflow + adaptive intelligence integration', () => {
  it('serializes concurrent CLI and MCP writers on the same task via revision fencing', async () => {
    const ws = makeGitWorkspace();
    const started = startTask(ws, {
      goal: 'Concurrent CLI vs MCP write check',
      sourcePaths: ['src/matcher.ts'],
      agent: 'shared-owner'
    });
    expect(started.task.revision).toBe(1);

    const runCliCheckpoint = () => new Promise<{ code: number; stdout: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cliEntry, 'task', 'checkpoint', started.shortId, '--summary', 'from-cli', '--revision', '1', '--agent', 'shared-owner', '--session', started.sessionId!, '--json'],
        { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 1, stdout }));
    });

    const runMcpCheckpoint = () => new Promise<{ isError: boolean; text: string }>((resolve, reject) => {
      const taskToolsUrl = new URL('../dist/mcp/taskTools.js', import.meta.url).href;
      const taskLedgerUrl = new URL('../dist/memory/taskLedger.js', import.meta.url).href;
      const script = [
        `import { TaskLedger } from ${JSON.stringify(taskLedgerUrl)};`,
        `import { executeTaskTool } from ${JSON.stringify(taskToolsUrl)};`,
        `const ledger = new TaskLedger(${JSON.stringify(ws)});`,
        `const res = executeTaskTool(${JSON.stringify(ws)}, ledger, 'hypersabmemory_task_checkpoint', ${JSON.stringify({
          taskId: started.task.id,
          agentId: 'shared-owner',
          sessionId: started.sessionId,
          leaseToken: started.leaseToken,
          expectedRevision: 1,
          leaseGeneration: started.task.leaseGeneration,
          summary: 'from-mcp'
        })});`,
        `console.log(JSON.stringify({ isError: Boolean(res?.isError), text: res?.content?.[0]?.text ?? '' }));`
      ].join(' ');
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`MCP child exited ${code}`));
        else resolve(JSON.parse(stdout.trim()) as { isError: boolean; text: string });
      });
    });

    const [cliRes, mcpRes] = await Promise.all([runCliCheckpoint(), runMcpCheckpoint()]);
    const cliBody = JSON.parse(cliRes.stdout) as { ok: boolean; code?: string };
    const cliWon = cliRes.code === 0 && cliBody.ok;
    const mcpWon = !mcpRes.isError;
    // Exactly one writer must win r1 -> r2; the loser must fail closed with REVISION_CONFLICT
    expect(Number(cliWon) + Number(mcpWon)).toBe(1);
    if (!cliWon) expect(cliBody.code).toBe('REVISION_CONFLICT');
    if (!mcpWon) expect(mcpRes.text).toContain('REVISION_CONFLICT');
    expect(new TaskLedger(ws).get(started.task.id).revision).toBe(2);
  }, 30_000);

  it('keeps default context unchanged, supports opt-in adaptive + experience lifecycle, and respects forgetting/unlinking boundaries', () => {
    const ws = makeGitWorkspace();
    const started = startTask(ws, {
      goal: 'Fix boundary mismatch in matcher.ts',
      sourcePaths: ['src/matcher.ts', 'src/notes.md'],
      agent: 'codex-s1'
    });
    expect(started.task.revision).toBe(1);

    // Record bounded v2 experience sidecar bound by canonical path + SHA-256 fingerprint
    const matcherRef = started.task.sourceRefs.find((r) => r.path === 'src/matcher.ts')!;
    const expRel = `.hypersabmemory/experience/${started.task.id}.json`;
    const expAbs = path.join(ws, expRel);
    fs.mkdirSync(path.dirname(expAbs), { recursive: true });
    fs.writeFileSync(expAbs, JSON.stringify({
      version: 2,
      intent: 'fix_defect',
      approach: 'raw_prefix_match',
      outcome: 'regression_observed',
      applicability: 'overlapping_identifiers',
      nextAction: 'check_boundary',
      sourceFingerprints: [experienceSourceFingerprint(matcherRef)]
    }), 'utf8');

    // Structured checkpoint + release atomically pins evidence, promotes decision, and releases lease in 1 revision bump
    const handedOff = applyStructuredCheckpoint(
      ws,
      parseCheckpointInput(JSON.stringify({
        summary: 'Raw prefix match regressed on nested paths',
        decisions: ['Require boundary delimiter instead of raw prefix match in src/matcher.ts'],
        evidence: [expRel, 'src/matcher.ts'],
        issues: ['raw_prefix_match failed nested path boundary'],
        next: 'Review matcher boundary fix and verify',
        rememberDecisions: true,
        release: true
      })),
      { selector: started.shortId, agent: 'codex-s1', sessionId: started.sessionId }
    );
    expect(handedOff.released).toBe(true);
    expect(handedOff.task.revision).toBe(2);
    expect(handedOff.task.state).toBe('ready');

    // Default v1.5.0 restoreTaskContext remains unchanged (stock RestoredTaskContext without adaptive fields)
    const stock = restoreTaskContext(ws, handedOff.task);
    expect('capsule' in stock).toBe(true);
    expect(stock.estimatedTokens).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);

    // Reviewer resumes and requests opt-in adaptive context + experience through MCP task tool
    const resumed = resumeTask(ws, started.shortId, { agent: 'antigravity-s2' });
    const ledger = new TaskLedger(ws);
    const adaptiveRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: resumed.task.id,
      adaptive: true,
      includeExperience: true,
      focus: 'fix matcher boundary'
    });
    expect(adaptiveRes?.isError).not.toBe(true);
    const adaptivePayload = JSON.parse(adaptiveRes!.content[0].text) as {
      adaptive: boolean;
      sources: Array<{ path: string; freshness: string; reasons: string[] }>;
      experience?: { status: string; attribution?: string; approach?: string };
      relatedMemory?: { id: string; statement: string };
    };
    expect(adaptivePayload.adaptive).toBe(true);
    expect(TokenCompressor.estimateTokens(JSON.stringify(adaptivePayload))).toBeLessThanOrEqual(TASK_CAPSULE_TOKEN_BUDGET);
    expect(adaptivePayload.sources[0]?.path).toBe('src/matcher.ts');
    expect(adaptivePayload.experience).toMatchObject({
      status: 'current',
      attribution: 'agent_reported_unverified',
      approach: 'raw_prefix_match'
    });
    expect(adaptivePayload.relatedMemory?.statement).toContain('boundary delimiter');

    // Forgetting promoted memory removes active memory projection but does NOT physically erase the evidence file on disk
    const memory = new TemporalMemoryEngine(ws);
    expect(memory.forget(adaptivePayload.relatedMemory!.id)?.status).toBe('forgotten');
    expect(fs.existsSync(expAbs)).toBe(true);
    const afterForget = JSON.parse(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: resumed.task.id,
      adaptive: true,
      includeExperience: true,
      focus: 'fix matcher boundary'
    })!.content[0].text) as { relatedMemory?: unknown; experience?: { status: string } };
    expect(afterForget.relatedMemory).toBeUndefined();
    expect(afterForget.experience?.status).toBe('current');

    // Editing src/matcher.ts makes supporting source stale -> experience is withheld (stale_or_unavailable) and tracked_change appears
    fs.writeFileSync(path.join(ws, 'src', 'matcher.ts'), 'export function matchPrefix(s: string) { return s === "a" || s.startsWith("a/"); }\n', 'utf8');
    const stalePayload = JSON.parse(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: resumed.task.id,
      adaptive: true,
      includeExperience: true,
      focus: 'fix matcher boundary'
    })!.content[0].text) as {
      sources: Array<{ path: string; freshness: string; reasons: string[] }>;
      experience?: { status: string };
    };
    const matcherEntry = stalePayload.sources.find((s) => s.path === 'src/matcher.ts');
    expect(matcherEntry?.freshness).toBe('modified');
    expect(matcherEntry?.reasons).toContain('tracked_change');
    expect(stalePayload.experience?.status).toBe('stale_or_unavailable');

    // Older-style evidenceRefs replacement without the experience path unlinks experience while leaving the file on disk
    const unlinked = ledger.checkpoint({
      taskId: resumed.task.id,
      agentId: 'antigravity-s2',
      sessionId: resumed.sessionId,
      leaseToken: resumed.leaseToken,
      expectedRevision: resumed.task.revision,
      leaseGeneration: resumed.task.leaseGeneration,
      evidencePaths: ['src/matcher.ts']
    });
    expect(fs.existsSync(expAbs)).toBe(true);
    const unlinkedPayload = JSON.parse(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: unlinked.id,
      adaptive: true,
      includeExperience: true,
      focus: 'fix matcher boundary'
    })!.content[0].text) as { experience?: unknown };
    expect(unlinkedPayload.experience).toBeUndefined();

    // Re-linking experience + completing task suppresses experience even when evidenceRefs retains the experience path
    const completed = applyStructuredCheckpoint(
      ws,
      parseCheckpointInput(JSON.stringify({
        summary: 'Verified delimiter fix',
        sources: ['src/matcher.ts'],
        evidence: [expRel, 'src/matcher.ts'],
        checks: ['PASS unit tests'],
        clearIssues: true,
        complete: true
      })),
      { selector: started.shortId, agent: 'antigravity-s2', sessionId: resumed.sessionId, leaseToken: resumed.leaseToken, revision: unlinked.revision, leaseGeneration: unlinked.leaseGeneration }
    );
    expect(completed.task.state).toBe('reported_complete');
    const donePayload = JSON.parse(executeTaskTool(ws, ledger, 'hypersabmemory_task_context', {
      taskId: completed.task.id,
      adaptive: true,
      includeExperience: true,
      focus: 'fix matcher boundary'
    })!.content[0].text) as { experience?: unknown };
    expect(donePayload.experience).toBeUndefined();
  }, 15_000);

  it('guards gitStatusExecutable against UNC paths, relative PATH entries, and workspace-local git.exe', () => {
    const ws = makeTempDir('hm-git-exe-');
    const origPath = process.env.PATH;
    try {
      // UNC path ahead of anything else must fall back to 'git'
      process.env.PATH = '\\\\evil-server\\share\\cmd';
      expect(gitStatusExecutable(ws)).toBe('git');

      // Relative PATH entry ahead of Git must fall back to 'git'
      process.env.PATH = '.\\relative\\cmd;C:\\Windows\\System32';
      expect(gitStatusExecutable(ws)).toBe('git');

      // Workspace-local git.exe shadows PATH -> fall back to 'git'
      fs.writeFileSync(path.join(ws, 'git.exe'), '', 'utf8');
      process.env.PATH = origPath ?? '';
      expect(gitStatusExecutable(ws)).toBe('git');
    } finally {
      process.env.PATH = origPath;
    }
  });
});
