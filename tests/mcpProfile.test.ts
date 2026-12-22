import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { OneShotSetupEngine, ESTIMATED_MCP_SCHEMA_TOKENS } from '../src/cli/oneShotSetup.js';
import { measureConnectedMcpIdle } from '../src/eval/relayProof.js';
import { getProfileSchemaStats, parseMcpProfile, RELAY_TOOL_SCHEMAS } from '../src/mcp/toolSchemas.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function withMcpStdio(
  cwd: string,
  extraArgs: string[],
  fn: (rpc: (method: string, params?: Record<string, unknown>) => Promise<any>) => Promise<void>
): Promise<void> {
  const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
  const child = spawn(process.execPath, [cli, 'mcp', ...extraArgs], {
    cwd,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(msg.error.message ?? 'MCP error'));
      else entry.resolve(msg.result);
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  try {
    await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'mcp-profile-test', version: '1.0' }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await fn(rpc);
  } finally {
    rl.close();
    child.stdin.end();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 1500);
      child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

describe('Zero-Tax MCP Profiles & Fast Lazy Startup', () => {
  it('defines relay profile with 4 surgical tools and >75% schema token reduction (<750 tokens)', () => {
    const full = getProfileSchemaStats('full');
    const relay = getProfileSchemaStats('relay');
    expect(full.toolCount).toBe(18);
    expect(relay.toolCount).toBe(4);
    expect(RELAY_TOOL_SCHEMAS.map((t) => t.name)).toEqual([
      'hypersabmemory_get_context',
      'hypersabmemory_task_claim',
      'hypersabmemory_task_checkpoint',
      'hypersabmemory_task_context'
    ]);
    expect(relay.estimatedSchemaTokens).toBeLessThan(750);
    const reduction = 1 - relay.estimatedSchemaTokens / full.estimatedSchemaTokens;
    expect(reduction).toBeGreaterThan(0.75);
    expect(ESTIMATED_MCP_SCHEMA_TOKENS).toBe(full.estimatedSchemaTokens);
    expect(parseMcpProfile('relay')).toBe('relay');
    expect(parseMcpProfile('full')).toBe('full');
    expect(parseMcpProfile(undefined, 'full')).toBe('full');
    expect(() => parseMcpProfile('invalid')).toThrow(/Invalid --mcp-profile/);
  });

  it('connects cold MCP stdio in both full (18) and relay (4) profiles with zero idle output', async () => {
    const fullStats = await measureConnectedMcpIdle({ calls: 25, profile: 'full' });
    const relayStats = await measureConnectedMcpIdle({ calls: 25, profile: 'relay' });
    expect(fullStats.status).toBe('measured');
    expect(fullStats.profile).toBe('full');
    expect(fullStats.toolCount).toBe(18);
    expect(fullStats.nonEmptyResponses).toBe(0);
    expect(fullStats.warmDispatchPassed).toBe(true);
    expect(fullStats.startupHandshakeMs).toBeLessThan(300);

    expect(relayStats.status).toBe('measured');
    expect(relayStats.profile).toBe('relay');
    expect(relayStats.toolCount).toBe(4);
    expect(relayStats.estimatedSchemaTokens).toBeLessThan(750);
    expect(relayStats.nonEmptyResponses).toBe(0);
    expect(relayStats.warmDispatchPassed).toBe(true);
    expect(relayStats.startupHandshakeMs).toBeLessThan(300);
  }, 30_000);

  it('executes full claim -> checkpoint -> surgical restore workflow over --mcp-profile relay and blocks non-relay tools', async () => {
    const ws = makeTmp('hm-relay-profile-');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'core.js'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'index.js'), "import { add } from './core.js';\nexport const total = () => add(2, 3);\n", 'utf8');
    const ledger = new TaskLedger(ws);
    const task = ledger.create({
      goal: 'Verify relay profile surgical workflow',
      acceptanceCriteria: ['core.js stays intact'],
      sourceRefs: ['src/core.js', 'src/index.js']
    });

    await withMcpStdio(ws, ['--mcp-profile', 'relay'], async (rpc) => {
      const list = await rpc('tools/list') as { tools: Array<{ name: string }> };
      expect(list.tools).toHaveLength(4);

      // Non-relay tool must be rejected cleanly
      const denied = await rpc('tools/call', {
        name: 'hypersabmemory_remember',
        arguments: { category: 'general', content: 'should fail' }
      }) as { isError?: boolean; content: Array<{ text: string }> };
      expect(denied.isError).toBe(true);
      expect(denied.content[0].text).toMatch(/relay/i);

      // Claim
      const claimed = await rpc('tools/call', {
        name: 'hypersabmemory_task_claim',
        arguments: { taskId: task.id, agentId: 'agent-a', action: 'acquire' }
      }) as { isError?: boolean; structuredContent: { revision: number; leaseGeneration: number; owner: string } };
      expect(claimed.isError).toBeUndefined();
      expect(claimed.structuredContent.owner).toBe('agent-a');

      // Checkpoint + atomic handoff release
      const checkpointed = await rpc('tools/call', {
        name: 'hypersabmemory_task_checkpoint',
        arguments: {
          taskId: task.id,
          agentId: 'agent-a',
          expectedRevision: claimed.structuredContent.revision,
          leaseGeneration: claimed.structuredContent.leaseGeneration,
          release: true,
          nextAction: 'Keep add helper pure',
          rejectedApproaches: [
            { hypothesis: 'mutate args', failureSignature: 'TypeError', targetFiles: ['src/core.js'] }
          ]
        }
      }) as { isError?: boolean; structuredContent: { revision: number; state: string } };
      expect(checkpointed.isError).toBeUndefined();
      expect(checkpointed.structuredContent.state).toBe('ready');

      // Surgical restore
      const restored = await rpc('tools/call', {
        name: 'hypersabmemory_task_context',
        arguments: { taskId: task.id, surgical: true, sliceMode: 'full' }
      }) as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { sliceMode: string; estimatedTokens: number } };
      expect(restored.isError).toBeUndefined();
      expect(restored.structuredContent.sliceMode).toBe('full');
      expect(restored.structuredContent.estimatedTokens).toBeLessThanOrEqual(600);
      expect(restored.content[0].text).toContain('mutate args');
    });
  }, 30_000);

  it('wires setup --zero-tax to --mcp-profile relay while keeping default setup on full profile', async () => {
    const ztWs = makeTmp('hm-setup-zt-');
    const ztState = makeTmp('hm-setup-zt-state-');
    const ztRes = await new OneShotSetupEngine(ztWs).executeSetup({ zeroTax: true, privateStateRoot: ztState });
    expect(ztRes.success).toBe(true);
    expect(ztRes.overhead?.mcpProfile).toBe('relay');
    expect(ztRes.overhead?.mcpToolCount).toBe(4);
    expect(ztRes.overhead?.estimatedMcpSchemaTokens).toBe(getProfileSchemaStats('relay').estimatedSchemaTokens);
    const ztMcp = JSON.parse(fs.readFileSync(path.join(ztWs, '.mcp.json'), 'utf8')) as {
      mcpServers: { hypersabmemory: { args: string[] } };
    };
    expect(ztMcp.mcpServers.hypersabmemory.args).toContain('--mcp-profile');
    expect(ztMcp.mcpServers.hypersabmemory.args).toContain('relay');

    const defWs = makeTmp('hm-setup-def-');
    const defState = makeTmp('hm-setup-def-state-');
    const defRes = await new OneShotSetupEngine(defWs).executeSetup({ privateStateRoot: defState });
    expect(defRes.success).toBe(true);
    expect(defRes.overhead?.mcpProfile).toBe('full');
    expect(defRes.overhead?.mcpToolCount).toBe(18);
    expect(defRes.overhead?.estimatedMcpSchemaTokens).toBe(getProfileSchemaStats('full').estimatedSchemaTokens);
    const defMcp = JSON.parse(fs.readFileSync(path.join(defWs, '.mcp.json'), 'utf8')) as {
      mcpServers: { hypersabmemory: { args: string[] } };
    };
    expect(defMcp.mcpServers.hypersabmemory.args).not.toContain('relay');
  });
});
