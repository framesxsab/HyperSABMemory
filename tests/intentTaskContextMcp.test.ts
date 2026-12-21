import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { experienceSourceFingerprint } from '../src/harness/adaptiveTaskContext.js';
import { TokenCompressor } from '../src/harness/tokenCompressor.js';
import { TaskLedger } from '../src/memory/taskLedger.js';

it('uses the locally built MCP and CLI with compatible selection, focus, and experience', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hm-intent-mcp-'));
  const client = new Client({ name: 'intent-context-smoke', version: '1' });
  const cli = resolve('dist/cli/index.js');
  try {
    writeFileSync(join(root, 'versions.py'), 'versions\n');
    writeFileSync(join(root, 'test_versions.py'), 'test versions\n');
    const ledger = new TaskLedger(root);
    const task = ledger.createAndClaim({ goal: 'Review versions', nextAction: 'Add regression tests',
      agentId: 'intent-smoke', sourceRefs: ['versions.py', 'test_versions.py'], acceptanceCriteria: ['Find the tests'] });
    const attempt = '.hypersabmemory/experience/' + task.id + '.json';
    mkdirSync(join(root, '.hypersabmemory', 'experience'), { recursive: true });
    writeFileSync(join(root, attempt), JSON.stringify({ version: 2, intent: 'fix_defect',
      approach: 'raw_prefix_match', outcome: 'regression_observed', applicability: 'overlapping_identifiers',
      nextAction: 'check_boundary', sourceFingerprints: [experienceSourceFingerprint(task.sourceRefs[0])] }));
    ledger.checkpointAndRelease({ taskId: task.id, agentId: 'intent-smoke', expectedRevision: task.revision,
      leaseGeneration: task.leaseGeneration, evidencePaths: [attempt] });
    const filename = join(root, '.hypersabmemory', 'tasks.json');
    const before = readFileSync(filename);
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [cli, 'mcp'], cwd: root, stderr: 'pipe' }));
    const tools = await client.listTools();
    const tool = tools.tools.find(value => value.name === 'hypersabmemory_task_context')!;
    expect(tool.inputSchema.properties?.selection).toMatchObject({ type: 'string', enum: ['lightweight', 'git'] });
    const call = (args: Record<string, unknown>) => client.callTool({
      name: 'hypersabmemory_task_context', arguments: { taskId: task.id, ...args }
    });
    const stock = await call({ compact: true });
    expect(stock.isError).not.toBe(true);
    expect(stock.structuredContent).toMatchObject({ compact: true, taskId: task.id });
    expect((await call({ compact: true, adaptive: false })).structuredContent).toEqual(stock.structuredContent);
    const legacy = await call({ adaptive: true, focus: 'versions', includeExperience: true });
    expect(legacy.isError).not.toBe(true);
    expect(legacy.structuredContent).toMatchObject({ adaptive: true, git: { status: 'unavailable' },
      experience: { attribution: 'agent_reported_unverified', status: 'current' } });
    expect(legacy.structuredContent).not.toHaveProperty('selection');

    for (const selection of ['lightweight', 'git']) {
      const chosen = await call({ adaptive: true, selection, focus: 'versions', includeExperience: true });
      expect(chosen.isError).not.toBe(true);
      expect(chosen.structuredContent).toMatchObject({ selection, nextAction: 'Add regression tests',
        experience: { attribution: 'agent_reported_unverified', status: 'current' },
        sources: expect.arrayContaining([expect.objectContaining({ path: 'test_versions.py', role: 'test' })]) });
      if (selection === 'lightweight') expect(chosen.structuredContent).not.toHaveProperty('git');
      else expect(chosen.structuredContent).toHaveProperty('git');
      expect(TokenCompressor.estimateTokens(JSON.stringify(chosen.structuredContent))).toBeLessThanOrEqual(600);
    }
    const noExperience = await call({ adaptive: true, selection: 'lightweight', focus: 'versions' });
    expect(noExperience.structuredContent).not.toHaveProperty('experience');

    for (const invalid of [{ selection: 'lightweight' }, { adaptive: false, selection: 'git' },
      { adaptive: true, selection: 'fast' }, { adaptive: true, selection: false }]) {
      expect((await call(invalid)).isError).toBe(true);
    }

    const show = execFileSync(process.execPath, [cli, 'task', 'show', task.id, '--json'],
      { cwd: root, encoding: 'utf8', windowsHide: true });
    expect(JSON.parse(show)).toMatchObject({ task: { id: task.id } });
    expect(readFileSync(filename)).toEqual(before);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
