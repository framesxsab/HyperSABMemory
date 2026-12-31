import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { OneShotSetupEngine, ESTIMATED_MCP_SCHEMA_TOKENS } from '../src/cli/oneShotSetup.js';
import { measureConnectedMcpIdle } from '../src/eval/relayProof.js';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  startFastMcpStdio
} from '../src/mcp/fastStdio.js';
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

  it('passes official @modelcontextprotocol/sdk Client + StdioClientTransport interop for relay and full profiles', async () => {
    const cli = path.resolve(process.cwd(), 'dist', 'cli', 'index.js');
    for (const [profile, expectedTools] of [['relay', 4], ['full', 18]] as const) {
      const ws = makeTmp(`hm-sdk-interop-${profile}-`);
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'mcp', '--mcp-profile', profile],
        cwd: ws,
        stderr: 'pipe'
      });
      const client = new Client({ name: 'vitest-sdk-interop', version: '1.0.0' });
      try {
        await client.connect(transport);
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(expectedTools);
        const resources = await client.listResources();
        expect(resources.resources.length).toBeGreaterThanOrEqual(3);
        const idle = await client.callTool({ name: 'hypersabmemory_get_context', arguments: { query: 'idle' } });
        expect(idle.isError).toBeUndefined();
        const idleText = ((idle.content ?? []) as Array<{ type?: string; text?: string }>)
          .filter((c) => c.type === 'text')
          .map((c) => c.text ?? '')
          .join('')
          .trim();
        expect(idleText).toBe('');
        const invalid = await client.callTool({ name: 'nonexistent_tool_xyz', arguments: {} });
        expect(invalid.isError).toBe(true);

        fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export function a() { return 1; }\n', 'utf8');
        const ledger = new TaskLedger(ws);
        const task = ledger.createAndClaim({
          goal: 'SDK surgical task check',
          agentId: 'sdk',
          sourceRefs: ['src/a.js'],
          acceptanceCriteria: ['passes']
        });
        ledger.checkpointAndRelease({
          taskId: task.id,
          agentId: 'sdk',
          expectedRevision: task.revision,
          leaseGeneration: task.leaseGeneration,
          nextAction: 'Keep a() pure',
          rejectedApproaches: [{ hypothesis: 'return 2', targetFiles: ['src/a.js'], failureSignature: 'E_BAD' }]
        });
        const surg = await client.callTool({
          name: 'hypersabmemory_task_context',
          arguments: { taskId: task.id, surgical: true, sliceMode: 'full' }
        });
        expect(surg.isError).toBeUndefined();
        const surgText = ((surg.content ?? []) as Array<{ type?: string; text?: string }>)
          .map((c) => c.text ?? '')
          .join('\n');
        expect(surgText).toContain('return 2');
      } finally {
        await client.close();
      }
    }
  }, 30_000);

  it('validates JSON-RPC 2.0, negotiates initialize.protocolVersion, and preserves FIFO order under stdout backpressure', async () => {
    const ws = makeTmp('hm-fast-stdio-spec-');
    const input = new PassThrough();
    const lines: string[] = [];
    let backpressureHits = 0;
    const output = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8').trim());
        cb();
      }
    });
    // Force Node's stream write return value check cleanly by wrapping write() directly
    const origWrite = output.write.bind(output);
    let simulatedFull = true;
    (output as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
      if (simulatedFull) {
        simulatedFull = false;
        backpressureHits += 1;
        lines.push(chunk.trim());
        setTimeout(() => output.emit('drain'), 20);
        return false;
      }
      return origWrite(chunk);
    };

    const done = startFastMcpStdio(ws, { profile: 'relay', input, output });
    const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } });
    send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    send({ jsonrpc: '1.0', id: 3, method: 'ping' });
    send({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
    send({ jsonrpc: '2.0', id: 4 });
    send({ jsonrpc: '2.0', id: 5, method: 'ping', params: ['bad'] });
    send({ jsonrpc: '2.0', id: 6, method: 'unknown/method' });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 7, method: 'ping' });
    input.write('{not-json\n');
    input.end();
    await done;

    expect(backpressureHits).toBeGreaterThanOrEqual(1);
    const msgs = lines.map((l) => JSON.parse(l) as { id: string | number | null; result?: { protocolVersion?: string }; error?: { code: number } });
    expect(msgs.map((m) => m.id)).toEqual([1, 2, 3, null, 4, 5, 6, 7, null]);
    expect(msgs[0].result?.protocolVersion).toBe(DEFAULT_MCP_PROTOCOL_VERSION);
    expect(msgs[1].result?.protocolVersion).toBe('2024-11-05');
    expect(msgs[2].error?.code).toBe(-32600);
    expect(msgs[3].error?.code).toBe(-32600);
    expect(msgs[4].error?.code).toBe(-32600);
    expect(msgs[5].error?.code).toBe(-32602);
    expect(msgs[6].error?.code).toBe(-32601);
    expect(msgs[7].result).toEqual({});
    expect(msgs[8].error?.code).toBe(-32700);
  });
});

it('fences file renewals across the SDK server and fast stdio, including restart', async () => {
  const cwd = makeTmp('hm-swarm-mcp-');
  const cli = path.resolve('dist/cli/index.js');
  const server = new URL('../dist/mcp/server.js', import.meta.url).href;
  const args = [[cli, 'mcp'], ['--input-type=module', '-e',
    'import { HyperSABMemoryMcpServer } from ' + JSON.stringify(server) + '; await new HyperSABMemoryMcpServer().start()']];
  for (const [index, argv] of args.entries()) {
    const client = new Client({ name: 'alice', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: argv, cwd, stderr: 'pipe' }));
      const name = 'hypersabmemory_claim_task';
      const schema = (await client.listTools()).tools.find(t => t.name === name)!;
      expect(schema.inputSchema.properties).toMatchObject({ generation: { minimum: 1 }, sessionId: { type: 'string' } });
      const call = (fields: Record<string, unknown>) => client.callTool({ name, arguments: { filePath: 'demo.ts', ...fields } });
      const first = await call({});
      const generation = index + 1;
      const sessionId = first.structuredContent?.sessionId;
      expect(first.structuredContent).toMatchObject({ ok: true, generation, sessionId: expect.any(String) });
      const sync = await client.callTool({ name: 'hypersabmemory_sync_swarm', arguments: {} });
      expect(JSON.parse((sync.content as Array<{ text: string }>)[0].text).sessionId).toBe(sessionId);
      expect((await call({ generation, sessionId })).structuredContent).toMatchObject({ ok: true, generation });
      for (const invalid of [{ generation: generation + 1 }, { generation: 0 }, { generation: null },
        { generation: '1' }, { sessionId: '' }, { sessionId: 123 }, { action: 'other' }, { ttlMinutes: -1 }]) {
        expect((await call(invalid)).isError).toBe(true);
      }
      expect((await call({ action: 'release', generation })).structuredContent?.ok).toBe(true);
      expect((await call({ generation: 1 })).structuredContent).toMatchObject({ ok: false, reason: 'stale-generation' });
    } finally {
      await client.close();
    }
  }
}, 30_000);
