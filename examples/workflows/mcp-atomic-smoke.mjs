/**
 * Functional MCP stdio client smoke: exercises atomic task creation, adaptive context retrieval,
 * atomic checkpoint+release, claim, and explicit completion over real stdio JSON-RPC.
 * Reports exact MCP tool call count and closure outcome.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cliEntry = path.join(repoRoot, 'dist', 'cli', 'index.js');

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-smoke-'));
let toolCalls = 0;

try {
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'index.ts'), 'export const ready = true;\n', 'utf8');
  execFileSync('git', ['init'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'smoke@example.com'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Smoke'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: workspace, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: workspace, stdio: 'ignore' });

  const client = new Client({ name: 'frictionless-mcp-smoke', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [cliEntry, 'mcp'],
    cwd: workspace,
    stderr: 'pipe'
  }));

  const call = async (name, args) => {
    toolCalls += 1;
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, `${name} failed: ${JSON.stringify(res.structuredContent ?? res.content)}`);
    return JSON.parse(res.content[0].text);
  };

  try {
    // 1. Create + claim atomically
    const created = await call('hypersabmemory_task_create', {
      goal: 'MCP atomic lifecycle smoke',
      acceptanceCriteria: ['Single-call create+claim and checkpoint+release'],
      sourceRefs: ['src/index.ts'],
      nextAction: 'Checkpoint and release for reviewer',
      agentId: 'mcp-s1',
      rejectDuplicateGoal: true
    });
    assert.equal(created.state, 'claimed');
    assert.equal(created.revision, 1);

    // 2. Checkpoint + release atomically
    const released = await call('hypersabmemory_task_checkpoint', {
      taskId: created.taskId,
      agentId: 'mcp-s1',
      expectedRevision: created.revision,
      leaseGeneration: created.leaseGeneration,
      summary: 'Implemented initial change',
      nextAction: 'Reviewer verify and complete',
      release: true
    });
    assert.equal(released.state, 'ready');
    assert.equal(released.revision, 2);

    // 3. Reviewer reads opt-in adaptive context
    const ctx = await call('hypersabmemory_task_context', {
      taskId: created.taskId,
      adaptive: true,
      selection: 'lightweight',
      focus: 'verify index.ts'
    });
    assert.equal(ctx.adaptive, true);
    assert.equal(ctx.selection, 'lightweight');
    assert.equal(ctx.sources[0].path, 'src/index.ts');

    // 4. Reviewer acquires lease
    const claimed = await call('hypersabmemory_task_claim', {
      taskId: created.taskId,
      agentId: 'mcp-s2',
      action: 'acquire'
    });
    assert.equal(claimed.owner, 'mcp-s2');
    assert.equal(claimed.revision, 3);

    // 5. Reviewer completes explicitly
    const completed = await call('hypersabmemory_task_checkpoint', {
      taskId: created.taskId,
      agentId: 'mcp-s2',
      expectedRevision: claimed.revision,
      leaseGeneration: claimed.leaseGeneration,
      state: 'reported_complete',
      evidencePaths: ['src/index.ts'],
      checks: ['PASS smoke check']
    });
    assert.equal(completed.state, 'reported_complete');
    assert.equal(completed.revision, 4);

    console.log(JSON.stringify({
      ok: true,
      toolCalls,
      taskId: created.taskId,
      finalState: completed.state,
      finalRevision: completed.revision
    }));
  } finally {
    await client.close();
  }
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
}
