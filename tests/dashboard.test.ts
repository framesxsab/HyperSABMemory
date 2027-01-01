import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import { DashboardServer } from '../src/server/dashboardServer.js';
import { TemporalMemoryEngine } from '../src/memory/temporalMemory.js';
import { SwarmMeshEngine } from '../src/memory/swarmMesh.js';
import { TaskLedger } from '../src/memory/taskLedger.js';
import { appendPersistedTaskTrace, buildProofReceipt } from '../src/harness/relay.js';
import { startTask, checkpointTask, releaseTask } from '../src/cli/taskWorkflow.js';
import { runRecover } from '../src/cli/recoverCommand.js';

describe('HyperSABMemory — Dashboard Server API', () => {
  let server: DashboardServer;
  let port: number;
  let dir: string;
  let baseUrl: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-'));
    server = new DashboardServer(0, dir);
    port = await server.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports unavailable swarm state without losing the dashboard or overwriting evidence', async () => {
    const file = path.join(dir, '.hypersabmemory', 'swarm_state.json');
    fs.writeFileSync(file, '{bad');
    try {
      const res = await fetch(baseUrl + '/api/swarm');
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false });
      expect(fs.readFileSync(file, 'utf8')).toBe('{bad');
      expect((await fetch(baseUrl + '/api/status')).status).toBe(200);
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('serves the HTML dashboard at /', async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('HyperSABMemory');
  });

  it('returns online status from /api/status', async () => {
    const res = await fetch(`${baseUrl}/api/status`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status).toBe('online');
    expect(data.workspace).toBe(dir);
    expect(typeof data.memory).toBe('string');
  });

  it('returns an array from /api/search', async () => {
    const res = await fetch(`${baseUrl}/api/search?q=harness`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
  });

  it('returns checkpoint history from /api/history', async () => {
    const res = await fetch(`${baseUrl}/api/history`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data)).toBe(true);
  });

  it('returns live context header with token count from /api/context', async () => {
    const res = await fetch(`${baseUrl}/api/context`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(typeof data.header).toBe('string');
    expect(data.header).toContain('HYPERSABMEMORY');
    expect(typeof data.tokens).toBe('number');
    expect(data.tokens).toBeGreaterThan(0);
    expect(data.ceiling).toBe(1500);
  });

  it('returns graph nodes and derived edges from /api/graph', async () => {
    const res = await fetch(`${baseUrl}/api/graph`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(Array.isArray(data.nodes)).toBe(true);
    expect(Array.isArray(data.edges)).toBe(true);
  });

  it('rejects rollback with invalid hash', async () => {
    const res = await fetch(`${baseUrl}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'test' },
      body: JSON.stringify({ hash: 'not-a-valid-hash!!!' })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(false);
  });

  it('rejects rollback with malformed body', async () => {
    const res = await fetch(`${baseUrl}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'test' },
      body: '{broken json'
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.ok).toBe(false);
  });

  // Raw http.request helper: undici's fetch strips forbidden headers like
  // Host, so Host-validation tests must drive the socket directly.
  function postRaw(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { hostname: '127.0.0.1', port, path: '/api/rollback', method: 'POST', headers },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ hash: 'deadbeef' }));
    });
  }

  // HTTP/1.0 raw-socket POST: llhttp rejects Host-less HTTP/1.1 requests with
  // 400 before any handler runs, so only 1.0 reaches the app-level guard.
  function postRawHttp10(request: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => { socket.end(request); });
      let data = '';
      socket.on('data', (chunk: Buffer) => { data += chunk.toString(); });
      socket.on('close', () => {
        const match = /^HTTP\/1\.[01] (\d{3})/.exec(data);
        if (match) resolve(Number(match[1])); else reject(new Error(`no status line: ${data}`));
      });
      socket.on('error', reject);
    });
  }

  it('rejects POST with a non-loopback Host header (DNS rebinding)', async () => {
    const status = await postRaw({
      host: 'attacker.example.com',
      'content-type': 'application/json',
      'x-hypersabmemory': 'test'
    });
    expect(status).toBe(403);
  });

  it('rejects POST with a missing Host header', async () => {
    const body = JSON.stringify({ hash: 'deadbeef' });
    const request = [
      'POST /api/rollback HTTP/1.0',
      'Content-Type: application/json',
      'x-hypersabmemory: test',
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body
    ].join('\r\n');
    const status = await postRawHttp10(request);
    expect(status).toBe(403);
  });

  it('rejects POST with a non-JSON content-type (CORS simple request)', async () => {
    const res = await fetch(`${baseUrl}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'x-hypersabmemory': 'test' },
      body: JSON.stringify({ hash: 'deadbeef' })
    });
    expect(res.status).toBe(415);
  });

  it('rejects POST without the x-hypersabmemory header', async () => {
    const res = await fetch(`${baseUrl}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hash: 'deadbeef' })
    });
    expect(res.status).toBe(403);
  });

  it('accepts a well-formed POST (json + custom header + loopback host)', async () => {
    const res = await fetch(`${baseUrl}/api/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'dashboard' },
      body: JSON.stringify({ hash: 'not-a-valid-hash!!!' })
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(false); // handler ran; hash is simply invalid
  });
});

describe('HyperSABMemory — Dashboard Swarm Visibility (F5)', () => {
  let server: DashboardServer;
  let port: number;
  let dir: string;
  let baseUrl: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-swarm-'));
    // Seed live swarm state through the real engine BEFORE the server starts,
    // so the dashboard reads persisted locks + broadcasts from disk.
    const mesh = new SwarmMeshEngine(dir);
    const claim = mesh.claimFile('sess-A', path.join(dir, 'src', 'server', 'dashboardServer.ts'));
    expect(claim.ok).toBe(true);
    mesh.broadcast('sess-B', 'F5 swarm cards wired into dashboard', 'general');
    server = new DashboardServer(0, dir);
    port = await server.start();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(() => {
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('returns seeded locks and broadcasts from /api/swarm', async () => {
    const res = await fetch(`${baseUrl}/api/swarm`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const data = await res.json();
    expect(Array.isArray(data.fileLocks)).toBe(true);
    expect(Array.isArray(data.broadcasts)).toBe(true);
    expect(data.fileLocks).toHaveLength(1);
    // win32 canonicalization lowercases stored paths
    expect(String(data.fileLocks[0].filePath).toLowerCase()).toContain('dashboardserver.ts');
    expect(data.fileLocks[0].sessionId).toBe('sess-A');
    expect(typeof data.fileLocks[0].expiresAt).toBe('string');
    expect(data.broadcasts).toHaveLength(1);
    expect(data.broadcasts[0].message).toBe('F5 swarm cards wired into dashboard');
    expect(data.broadcasts[0].category).toBe('general');
    expect(typeof data.broadcasts[0].createdAt).toBe('string');
  });

  it('returns empty arrays from /api/swarm when no swarm state exists yet', async () => {
    const freshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-fresh-'));
    const freshServer = new DashboardServer(0, freshDir);
    const freshPort = await freshServer.start();
    try {
      const res = await fetch(`http://127.0.0.1:${freshPort}/api/swarm`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.fileLocks).toEqual([]);
      expect(data.broadcasts).toEqual([]);
    } finally {
      freshServer.stop();
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it('renders the swarm card section in the dashboard HTML', async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="swarm-card"');
  });
});

describe('HyperSABMemory — Dashboard Engineering Workflows (/api/tasks)', () => {
  it('exposes read-only task workflow snapshots and handles empty workspaces cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-tasks-'));
    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      const emptyRes = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      expect(emptyRes.status).toBe(200);
      const emptyData = await emptyRes.json() as { activeCount: number; totalCount: number; truncated: boolean; tasks: unknown[] };
      expect(emptyData).toEqual({ activeCount: 0, totalCount: 0, truncated: false, tasks: [] });

      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
      const started = startTask(dir, {
        goal: 'Dashboard read-only workflow check',
        sourcePaths: ['src/index.ts'],
        agent: 'codex-ui',
        nextAction: 'Verify stale warning'
      });
      // Mutate source after pinning -> /api/tasks should surface staleSources cleanly
      fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const x = 2;\n', 'utf8');
      checkpointTask(dir, started.shortId, { agent: 'codex-ui', sessionId: started.sessionId, summary: 'Updated handler' });

      const populatedRes = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      expect(populatedRes.status).toBe(200);
      const pop = await populatedRes.json() as {
        activeCount: number;
        totalCount: number;
        tasks: Array<{ shortId: string; owner: string; staleSources: string[]; revision: number }>;
      };
      expect(pop.activeCount).toBe(1);
      expect(pop.totalCount).toBe(1);
      expect(pop.tasks[0].shortId).toBe(started.shortId);
      expect(pop.tasks[0].owner).toBe('codex-ui');
      expect(pop.tasks[0].revision).toBe(2);
      expect(pop.tasks[0].staleSources).toContain('src/index.ts');

      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      const html = await htmlRes.text();
      expect(html).toContain('id="tasks-card"');
      expect(html).toContain('&quot;');
      expect(html).toContain('&#39;');
      expect(html).toContain('document.hidden');
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('guards /api/tasks against non-loopback hosts, bounds payload size, and caches snapshots briefly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-tasks-hardened-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');

    // Create 10 tasks so MAX_DASHBOARD_TASKS = 8 truncation triggers cleanly
    const longGoal = 'G'.repeat(220);
    for (let i = 0; i < 10; i++) {
      const t = startTask(dir, {
        goal: i === 0 ? `${longGoal} tail` : `Task ${i}`,
        nextAction: i === 0 ? 'N'.repeat(200) : 'Proceed',
        summary: 'SENSITIVE_SUMMARY_DO_NOT_LEAK',
        decisions: ['DECISION_TEXT_DO_NOT_LEAK'],
        sourcePaths: ['src/a.ts'],
        agent: `agent-${i}`
      });
      if (i > 0 && i <= 3) {
        checkpointTask(dir, t.shortId, {
          agent: `agent-${i}`,
          sessionId: t.sessionId,
          evidencePaths: ['src/a.ts'],
          checks: ['unit pass'],
          complete: true
        });
      }
    }

    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      // Non-loopback Host header on GET /api/tasks must be rejected (403)
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: '/api/tasks', method: 'GET', headers: { host: 'evil.example' } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); }
        );
        req.on('error', reject);
        req.end();
      });
      expect(rebindStatus).toBe(403);

      const methodRes = await fetch(`http://127.0.0.1:${port}/api/tasks`, { method: 'DELETE' });
      expect(methodRes.status).toBe(405);

      const listSpy = vi.spyOn(TaskLedger.prototype, 'list');
      const r1 = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      expect(r1.status).toBe(200);
      const snap = await r1.json() as {
        activeCount: number;
        totalCount: number;
        truncated: boolean;
        tasks: Array<Record<string, unknown>>;
      };
      expect(snap.totalCount).toBe(10);
      expect(snap.activeCount).toBe(7);
      expect(snap.truncated).toBe(true);
      expect(snap.tasks).toHaveLength(8);
      // Active tasks prioritized ahead of reported_complete tasks
      expect(snap.tasks.slice(0, 7).every((t) => t.state !== 'reported_complete')).toBe(true);

      const first = snap.tasks.find((t) => String(t.goal).startsWith('GGGG'))!;
      expect(String(first.goal).length).toBeLessThanOrEqual(160);
      expect(String(first.nextAction).length).toBeLessThanOrEqual(140);
      expect(first.summary).toBeUndefined();
      expect(first.decisions).toBeUndefined();

      // Immediate second poll within 2.5s TTL hits cache instead of re-reading/re-hashing
      const r2 = await fetch(`http://127.0.0.1:${port}/api/tasks`);
      expect(r2.status).toBe(200);
      expect(listSpy).toHaveBeenCalledTimes(1);
      listSpy.mockRestore();
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders live Relay Mission Control Trace Timeline from /api/tasks/traces with XSS escaping, explicit gap badges, provenance pills, and visibilitychange pause', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-trace-ui-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'svc.ts'), 'export const svc = 1;\n', 'utf8');

    const started = startTask(dir, {
      goal: 'Trace timeline rendering check',
      sourcePaths: ['src/svc.ts'],
      agent: 'worker-b'
    });
    const receipt = buildProofReceipt({
      taskId: started.task.id,
      revision: 1,
      actor: 'worker-b',
      parentActor: 'lead-a',
      host: 'mcp',
      surface: 'mcp-stdio',
      provenance: 'observed',
      eventIds: ['ev-1'],
      sourceDigests: { 'src/svc.ts': 'a'.repeat(64) },
      terminalStatus: 'pass',
      coverage: 'complete',
      estimated: { capsuleTokens: 210, coldReadTokensAvoided: 950 }
    });
    appendPersistedTaskTrace(dir, {
      schemaVersion: 1,
      taskId: started.task.id,
      revision: 1,
      actor: 'worker-b',
      parentActor: 'lead-a',
      action: 'task_checkpoint',
      outcome: 'observed',
      at: '2026-12-22T05:00:00.000Z',
      proofReceipt: receipt
    });
    appendPersistedTaskTrace(dir, {
      schemaVersion: 1,
      taskId: started.task.id,
      revision: 2,
      actor: 'worker-b',
      parentActor: null,
      action: 'task_report',
      outcome: 'reported',
      at: '2026-12-22T05:01:00.000Z'
    });

    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      // 1. /api/tasks/traces schemaVersion: 2 contract unchanged
      const tracesRes = await fetch(`http://127.0.0.1:${port}/api/tasks/traces`);
      expect(tracesRes.status).toBe(200);
      const tracesPayload = await tracesRes.json() as {
        schemaVersion: number;
        historyStatus: string;
        traces: Array<{ shortId: string; attempts: Array<Record<string, unknown>>; proofReceipts: Array<Record<string, unknown>>; gaps: string[] }>;
        truncated: boolean;
      };
      expect(tracesPayload.schemaVersion).toBe(2);
      expect(tracesPayload.historyStatus).toBe('ok');
      expect(tracesPayload.traces).toHaveLength(1);
      expect(tracesPayload.traces[0].attempts).toHaveLength(2);
      expect(tracesPayload.traces[0].proofReceipts).toHaveLength(1);
      expect(tracesPayload.traces[0].gaps).toEqual([]);

      // 2. HTML includes trace timeline container, visibilitychange polling pause, and zero fake dollar counters
      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      const html = await htmlRes.text();
      expect(html).toContain('id="relay-trace-timeline"');
      expect(html).toContain("fetch('/api/tasks/traces')");
      expect(html).toContain('id="refresh-now"');
      expect(html).toContain('id="auto-refresh-toggle"');
      expect(html).toContain('clearInterval(pollTimer)');
      expect(html).toContain('visibilitychange');
      expect(html).not.toMatch(/syncPolling\(\);\s*document\.addEventListener\('visibilitychange'/);
      expect(html).not.toMatch(/\$\s*\d+/);

      // 3. Extract the real client-side helpers (esc, provClass, fmtMetricOrNa, renderTraceTimeline) and test in vm sandbox
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      const scriptSrc = scriptMatch![1];
      const cutIdx = scriptSrc.indexOf('var latestTraces = null;');
      expect(cutIdx).toBeGreaterThan(0);
      const helperStart = scriptSrc.indexOf('function esc(s)');
      const helperEnd = scriptSrc.indexOf('async function loadData()');
      const timelineStart = scriptSrc.indexOf('function provClass(outcome)');
      const sandboxCode = `${scriptSrc.slice(helperStart, helperEnd)}\n${scriptSrc.slice(timelineStart, cutIdx)}`;
      const ctx = vm.createContext({});
      vm.runInContext(sandboxCode, ctx);
      const render = ctx.renderTraceTimeline as (data: unknown, selectedShortId?: string) => string;

      // Empty state
      const emptyHtml = render({ schemaVersion: 2, historyStatus: 'ok', traces: [] });
      expect(emptyHtml).toContain('No task traces recorded yet.');

      // Unmatched selected task MUST show explicit empty state, never substitute another task's trace
      const missingSelectedHtml = render(tracesPayload, 'task_other_missing');
      expect(missingSelectedHtml).toContain('No trace recorded for this task.');
      expect(missingSelectedHtml).not.toContain(started.shortId);
      expect(missingSelectedHtml).not.toContain('worker-b');

      // Persisted trace rendering (actor/parent lineage, observed/reported pills, n/a for null wallMs, no fabricated $)
      const liveHtml = render(tracesPayload, started.shortId);
      expect(liveHtml).toContain('lead-a → worker-b');
      expect(liveHtml).toContain('prov-observed');
      expect(liveHtml).toContain('prov-reported');
      expect(liveHtml).toContain('mcp/mcp-stdio');
      expect(liveHtml).toContain('measured wall: n/a');
      expect(liveHtml).not.toContain('$');

      // Gap badges rendering
      const gapHtml = render({
        schemaVersion: 2,
        historyStatus: 'ok',
        traces: [{
          shortId: 'task_gap1',
          state: 'ready',
          owner: null,
          revision: 0,
          attempts: [],
          proofReceipts: [],
          gaps: ['no_lifecycle_events_recorded', 'no_proof_receipts_recorded']
        }]
      });
      expect(gapHtml).toContain('no_lifecycle_events_recorded');
      expect(gapHtml).toContain('no_proof_receipts_recorded');
      expect(gapHtml).toContain('No lifecycle or handoff attempts recorded');

      // XSS escaping across every untrusted field
      const xssHtml = render({
        schemaVersion: 2,
        historyStatus: 'unavailable',
        historyReason: '<img src=x onerror=alert(1)>',
        traces: [{
          shortId: '<script>evil()</script>',
          state: 'claimed',
          owner: '"><svg onload=alert(2)>',
          revision: 1,
          attempts: [{
            actor: '<b onmouseover=alert(3)>a</b>',
            parent: '<script>p()</script>',
            action: "x'\"<>",
            revision: 1,
            at: '2026-12-22T05:00:00.000Z',
            outcome: 'unknown'
          }],
          proofReceipts: [{
            host: '<script>h()</script>',
            surface: '<img>',
            provenance: 'unknown',
            terminalStatus: '<b>pass</b>',
            coverage: '<i>ok</i>',
            sourceDigests: { 'src/<script>.ts': 'b'.repeat(64) },
            estimated: { capsuleTokens: 10, coldReadTokensAvoided: 20 },
            measured: { wallMs: null }
          }],
          gaps: ['<script>g()</script>']
        }]
      });
      expect(xssHtml).not.toContain('<script>');
      expect(xssHtml).not.toContain('<svg onload=');
      expect(xssHtml).not.toContain('<img src=x onerror=');
      expect(xssHtml).toContain('&lt;script&gt;evil()&lt;/script&gt;');
      expect(xssHtml).toContain('prov-unknown');
      expect(xssHtml).toContain('trace_history_unavailable');
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves read-only /api/recovery and renders Session Continuity card with XSS escaping', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-recovery-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export const ok = true;\n', 'utf8');
    const started = startTask(dir, {
      goal: 'Recover auth bug seamlessly',
      sourcePaths: ['src/auth.ts'],
      agent: 'claude-code',
      nextAction: 'Verify constant-time compare'
    });
    checkpointTask(dir, started.shortId, {
      agent: 'claude-code',
      sessionId: started.sessionId,
      blockers: ['CI fixture pending'],
      nextAction: 'Verify constant-time compare'
    });
    // Mutate file so recovery flags stale source.
    fs.writeFileSync(path.join(dir, 'src', 'auth.ts'), 'export const ok = false;\n', 'utf8');

    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { hostname: '127.0.0.1', port, path: '/api/recovery', method: 'GET', headers: { host: 'evil.example' } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); }
        );
        req.on('error', reject);
        req.end();
      });
      expect(rebindStatus).toBe(403);

      const methodRes = await fetch(`http://127.0.0.1:${port}/api/recovery`, { method: 'DELETE' });
      expect(methodRes.status).toBe(405);

      const res = await fetch(`http://127.0.0.1:${port}/api/recovery`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const data = await res.json() as {
        recoveryStatus: string;
        activeTaskShortId: string;
        staleSources: string[];
        observed: { objective: string; blockers: string[]; nextActions: string[] };
      };
      expect(data.activeTaskShortId).toBe(started.shortId);
      expect(data.observed.objective).toBe('Recover auth bug seamlessly');
      expect(data.observed.blockers).toContain('CI fixture pending');
      expect(data.staleSources).toContain('src/auth.ts');

      const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
      const html = await htmlRes.text();
      expect(html).toContain('id="recovery-card"');
      expect(html).toContain("fetch('/api/recovery')");
      expect(html).toContain('hypersabmemory recover --format handoff --write HANDOFF.md');

      // Verify renderRecoveryCard escapes untrusted strings safely.
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      const scriptSrc = scriptMatch![1];
      const escStart = scriptSrc.indexOf('function esc(s)');
      const escEnd = scriptSrc.indexOf('async function loadData()');
      const cardStart = scriptSrc.indexOf('function renderRecoveryCard(');
      const cardEnd = scriptSrc.indexOf('async function loadRecovery()');
      const ctx = vm.createContext({});
      vm.runInContext(`${scriptSrc.slice(escStart, escEnd)}\n${scriptSrc.slice(cardStart, cardEnd)}`, ctx);
      const renderRecoveryCard = ctx.renderRecoveryCard as (r: unknown) => string;
      const escaped = renderRecoveryCard({
        recoveryStatus: 'partial',
        uncleanTerminationDetected: true,
        warnings: ['<img src=x onerror=alert(1)>'],
        staleSources: ['src/<script>.ts'],
        unknown: ['verification_results'],
        observed: {
          objective: '<script>evil()</script>',
          nextActions: ['<b>step</b>'],
          blockers: ['<svg onload=alert(2)>'],
          openIssues: [],
          relevantFiles: ['src/<script>.ts']
        },
        retainedPolicy: { excluded: ['API keys'] }
      });
      expect(escaped).not.toContain('<script>');
      expect(escaped).not.toContain('<svg onload=');
      expect(escaped).not.toContain('<img src=x onerror=');
      expect(escaped).toContain('&lt;script&gt;evil()&lt;/script&gt;');
      expect(escaped).toContain('[stale]');
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports bounded /api/memories pagination, filtering, superseded state, forgotten exclusion, and /api/diff guards', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-memories-diff-'));
    try {
      const mem = new TemporalMemoryEngine(dir);
      for (let i = 0; i < 26; i += 1) {
        mem.remember('general', `Fact number ${i}`, [], { artifacts: [`src/file-${i}.ts`] });
      }
      const oldDecision = mem.remember('decision', 'Legacy cache strategy token=secret_value_should_redact', [], { artifacts: ['src/cache.ts'] });
      mem.remember('decision', 'Use validated cache receipts', [], { supersedesIds: [oldDecision.id] });
      const forgotten = mem.remember('bug', 'Forgotten sensitive record', []);
      mem.forget(forgotten.id);

      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
      execFileSync('git', ['add', 'src/app.ts'], { cwd: dir });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Initial'], { cwd: dir });
      const firstHash = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
      execFileSync('git', ['add', 'src/app.ts'], { cwd: dir });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Second'], { cwd: dir });

      const server = new DashboardServer(0, dir);
      const port = await server.start();
      try {
        // Host and method guards on /api/memories and /api/diff
        for (const reqPath of ['/api/memories', `/api/diff?hash=${firstHash}`]) {
          const badHost = await new Promise<number>((resolve, reject) => {
            const req = http.request(
              { hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers: { host: 'evil.example' } },
              (res) => { res.resume(); resolve(res.statusCode ?? 0); }
            );
            req.on('error', reject);
            req.end();
          });
          expect(badHost).toBe(403);
          const badMethod = await fetch(`http://127.0.0.1:${port}${reqPath}`, { method: 'DELETE' });
          expect(badMethod.status).toBe(405);
        }

        // Pagination (24 per page) and forgotten exclusion
        const page1 = await (await fetch(`http://127.0.0.1:${port}/api/memories?offset=0`)).json() as { total: number; records: Array<{ text: string; state: string }> };
        const page2 = await (await fetch(`http://127.0.0.1:${port}/api/memories?offset=24`)).json() as { total: number; records: Array<{ text: string; state: string }> };
        expect(page1.total).toBe(28);
        expect(page1.records).toHaveLength(24);
        expect(page2.records).toHaveLength(4);
        expect([...page1.records, ...page2.records].some((r) => r.text.includes('Forgotten sensitive record'))).toBe(false);

        // Superseded filtering + secret redaction
        const superseded = await (await fetch(`http://127.0.0.1:${port}/api/memories?state=superseded`)).json() as { total: number; records: Array<{ text: string; state: string }> };
        expect(superseded.total).toBe(1);
        expect(superseded.records[0].state).toBe('superseded');
        expect(superseded.records[0].text).not.toContain('secret_value_should_redact');

        // Search + category filter
        const filtered = await (await fetch(`http://127.0.0.1:${port}/api/memories?category=decision&q=receipts`)).json() as { total: number; records: Array<{ text: string }> };
        expect(filtered.total).toBe(1);
        expect(filtered.records[0].text).toContain('Use validated cache receipts');

        // /api/diff valid vs invalid hash
        const badDiff = await fetch(`http://127.0.0.1:${port}/api/diff?hash=not-a-hash`);
        expect(badDiff.status).toBe(400);
        const goodDiffRes = await fetch(`http://127.0.0.1:${port}/api/diff?hash=${encodeURIComponent(firstHash)}`);
        expect(goodDiffRes.status).toBe(200);
        const goodDiff = await goodDiffRes.json() as { stat?: string };
        expect(goodDiff.stat ?? '').toContain('src/app.ts');

        // /api/tasks pagination
        for (let i = 0; i < 9; i += 1) {
          startTask(dir, { goal: `Paginated task ${i}`, agent: 'tester', nextAction: `Step ${i}` });
        }
        const taskPage1 = await (await fetch(`http://127.0.0.1:${port}/api/tasks?offset=0`)).json() as { totalCount: number; tasks: unknown[] };
        const taskPage2 = await (await fetch(`http://127.0.0.1:${port}/api/tasks?offset=8`)).json() as { totalCount: number; tasks: unknown[] };
        expect(taskPage1.totalCount).toBe(9);
        expect(taskPage1.tasks).toHaveLength(8);
        expect(taskPage2.tasks).toHaveLength(1);
      } finally {
        server.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('preserves explicitly selected task IDs across all copyable recovery and handoff commands', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-multitask-cmd-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    const taskA = startTask(dir, { goal: 'First active task', sourcePaths: ['src/a.ts'], agent: 'agent-a', nextAction: 'Edit a.ts' });
    const taskB = startTask(dir, { goal: 'Second active task', sourcePaths: ['src/b.ts'], agent: 'agent-b', nextAction: 'Edit b.ts' });
    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      const scriptSrc = scriptMatch![1];

      const escStart = scriptSrc.indexOf('function esc(s)');
      const escEnd = scriptSrc.indexOf('async function loadData()');
      const cardStart = scriptSrc.indexOf('function renderRecoveryCard(r, selectedTaskId)');
      const cardEnd = scriptSrc.indexOf('async function loadRecovery()');
      const contStart = scriptSrc.indexOf('function continuity()');
      const contEnd = scriptSrc.indexOf('function historyView()');
      expect(cardStart).toBeGreaterThan(0);
      expect(contStart).toBeGreaterThan(0);

      const recB = await (await fetch(`http://127.0.0.1:${port}/api/recovery?taskId=${encodeURIComponent(taskB.shortId)}`)).json() as Record<string, unknown>;
      const recA = await (await fetch(`http://127.0.0.1:${port}/api/recovery?taskId=${encodeURIComponent(taskA.shortId)}`)).json() as Record<string, unknown>;
      const recAmbiguous = await (await fetch(`http://127.0.0.1:${port}/api/recovery`)).json() as Record<string, unknown>;

      const ctx = vm.createContext({
        data: { recovery: recB, tasks: { tasks: [] } },
        selected: taskB.shortId,
        icon: () => '',
        link: () => '',
        panel: (_t: string, h: string) => h,
        empty: (s: string) => s,
        facts: () => '',
        files: () => '',
        code: (s: string) => `<code>${s}</code>`,
        cmd: (s: string) => `<div class="command"><code>${ctx.esc(s)}</code><button data-copy="${ctx.esc(s)}">Copy</button></div>`
      });
      vm.runInContext(
        `${scriptSrc.slice(escStart, escEnd)}\n${scriptSrc.slice(cardStart, cardEnd)}\n${scriptSrc.slice(contStart, contEnd)}`,
        ctx
      );
      const continuity = ctx.continuity as () => string;
      const renderRecoveryCard = ctx.renderRecoveryCard as (r: unknown, selectedTaskId?: string) => string;

      // Explicit selection of Task B propagates to ALL 3 copyable commands.
      const htmlB = continuity();
      expect(htmlB).toContain(`data-copy="hypersabmemory recover --format handoff --write HANDOFF.md --task ${taskB.shortId}"`);
      expect(htmlB).toContain(`data-copy="hypersabmemory recover --task ${taskB.shortId}"`);
      expect(htmlB).toContain(`data-copy="hypersabmemory handoff --surgical --task ${taskB.task.id}"`);
      expect(htmlB).not.toContain(taskA.shortId);

      // Switching explicit selection to Task A switches ALL 3 commands.
      ctx.data.recovery = recA;
      ctx.selected = taskA.shortId;
      const htmlA = continuity();
      expect(htmlA).toContain(`data-copy="hypersabmemory recover --format handoff --write HANDOFF.md --task ${taskA.shortId}"`);
      expect(htmlA).toContain(`data-copy="hypersabmemory recover --task ${taskA.shortId}"`);
      expect(htmlA).toContain(`data-copy="hypersabmemory handoff --surgical --task ${taskA.task.id}"`);
      expect(htmlA).not.toContain(taskB.shortId);

      // Mismatched recovery payload MUST NOT emit handoff --surgical for the wrong task.
      ctx.data.recovery = recA;
      ctx.selected = taskB.shortId;
      const htmlMismatch = continuity();
      expect(htmlMismatch).toContain(`data-copy="hypersabmemory recover --task ${taskB.shortId}"`);
      expect(htmlMismatch).not.toContain(`handoff --surgical --task ${taskA.task.id}`);

      // Ambiguous unselected state omits --task and handoff --surgical.
      ctx.data.recovery = recAmbiguous;
      ctx.selected = '';
      const htmlAmb = continuity();
      expect(htmlAmb).toContain('data-copy="hypersabmemory recover --format handoff --write HANDOFF.md"');
      expect(htmlAmb).toContain('data-copy="hypersabmemory recover"');
      expect(htmlAmb).not.toContain('handoff --surgical');

      // Unsafe/injection selector is dropped rather than interpolated into shell commands.
      const unsafeHtml = renderRecoveryCard(recB, 'task_1234; rm -rf /');
      expect(unsafeHtml).not.toContain('rm -rf');
      expect(unsafeHtml).toContain('data-copy="hypersabmemory recover --format handoff --write HANDOFF.md"');
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('reconciles dashboard recovery warnings with CLI isFreshCleanActiveClaim while preserving genuine interruptions and expired leases', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-claim-parity-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    execFileSync('git', ['add', '.'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'init'], { cwd: dir });

    // Task 1: clean release followed by recover --claim -> fresh clean active claim
    const cleanTask = startTask(dir, { goal: 'Clean release parity', sourcePaths: ['src/app.ts'], agent: 'claude-code', nextAction: 'Hand off' });
    checkpointTask(dir, cleanTask.shortId, { agent: 'claude-code', sessionId: cleanTask.sessionId, summary: 'Ready', nextAction: 'Continue' });
    releaseTask(dir, cleanTask.shortId, { agent: 'claude-code', sessionId: cleanTask.sessionId, nextAction: 'Continue' });
    runRecover(dir, { taskId: cleanTask.shortId, agent: 'codex', claim: true, format: 'text' });

    // Task 2: NOT released before recover --claim -> genuine interruption (after_unclean)
    const crashTask = startTask(dir, { goal: 'Interrupted parity', sourcePaths: ['src/app.ts'], agent: 'claude-code', nextAction: 'Fix crash' });
    checkpointTask(dir, crashTask.shortId, { agent: 'claude-code', sessionId: crashTask.sessionId, summary: 'Stopped mid-edit', nextAction: 'Inspect diff' });
    runRecover(dir, { taskId: crashTask.shortId, agent: 'claude-code', sessionId: crashTask.sessionId, claim: true, format: 'handoff' });

    const server = new DashboardServer(0, dir);
    const port = await server.start();
    try {
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      expect(scriptMatch).not.toBeNull();
      const scriptSrc = scriptMatch![1];
      const escStart = scriptSrc.indexOf('function esc(s)');
      const escEnd = scriptSrc.indexOf('async function loadData()');
      const cardStart = scriptSrc.indexOf('function renderRecoveryCard(r, selectedTaskId)');
      const cardEnd = scriptSrc.indexOf('async function loadRecovery()');
      const ctx = vm.createContext({});
      vm.runInContext(`${scriptSrc.slice(escStart, escEnd)}\n${scriptSrc.slice(cardStart, cardEnd)}`, ctx);
      const renderRecoveryCard = ctx.renderRecoveryCard as (r: unknown, selectedTaskId?: string) => string;
      const isFreshCleanActiveClaim = ctx.isFreshCleanActiveClaim as (r: unknown) => boolean;

      // 1. Fresh clean active claim matches CLI semantics
      const cleanRec = await (await fetch(`http://127.0.0.1:${port}/api/recovery?taskId=${encodeURIComponent(cleanTask.shortId)}`)).json() as Record<string, unknown>;
      expect(cleanRec.uncleanTerminationDetected).toBe(true);
      expect(isFreshCleanActiveClaim(cleanRec)).toBe(true);
      const cleanHtml = renderRecoveryCard(cleanRec, cleanTask.shortId);
      expect(cleanHtml).toContain('· active lease');
      expect(cleanHtml).toContain('prov-unknown');
      expect(cleanHtml).not.toContain('prov-fail');
      expect(cleanHtml).not.toContain('unclean exit');
      expect(cleanHtml).not.toMatch(/without a clean exit/i);
      expect(cleanHtml).toContain('acquired via recover --claim');
      expect(html).toContain('Active lease held — not yet released.');

      // 2. Fresh clean active claim STILL surfaces non-exit warnings (e.g. corrupt snapshot or stale sources)
      const cleanWithCorrupt = renderRecoveryCard({
        ...cleanRec,
        snapshotStatus: 'corrupt',
        warnings: [
          'Previous session ended without a clean exit — review changed files and stale evidence before continuing.',
          'Outdated evidence detected: src/app.ts changed since last hash pin.'
        ]
      }, cleanTask.shortId);
      expect(cleanWithCorrupt).toContain('prov-fail');
      expect(cleanWithCorrupt).toContain('corrupt snapshot');
      expect(cleanWithCorrupt).toContain('Outdated evidence detected: src/app.ts');
      expect(cleanWithCorrupt).not.toMatch(/without a clean exit/i);

      // 3. Genuine interruption after unclean claim MUST keep unclean-exit warning and prov-fail
      const crashRec = await (await fetch(`http://127.0.0.1:${port}/api/recovery?taskId=${encodeURIComponent(crashTask.shortId)}`)).json() as Record<string, unknown>;
      expect(crashRec.uncleanTerminationDetected).toBe(true);
      expect(isFreshCleanActiveClaim(crashRec)).toBe(false);
      const crashHtml = renderRecoveryCard(crashRec, crashTask.shortId);
      expect(crashHtml).toContain('prov-fail');
      expect(crashHtml).toContain('· unclean exit');
      expect(crashHtml).toMatch(/without a clean exit/i);

      // 4. Expired lease MUST NOT be treated as a fresh clean active claim
      const expiredReport = {
        ...cleanRec,
        observed: { ...(cleanRec.observed as Record<string, unknown>), leaseStatus: 'expired' },
        warnings: ['Previous session ended without a clean exit — review changed files and stale evidence before continuing.']
      };
      expect(isFreshCleanActiveClaim(expiredReport)).toBe(false);
      const expiredHtml = renderRecoveryCard(expiredReport, cleanTask.shortId);
      expect(expiredHtml).toContain('prov-fail');
      expect(expiredHtml).toContain('· lease expired');
      expect(expiredHtml).toContain('· unclean exit');
      expect(expiredHtml).toMatch(/without a clean exit/i);
    } finally {
      server.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('documents standalone hypersabmemory dashboard launch without activating watchers', () => {
    const workflows = fs.readFileSync(path.join(process.cwd(), 'docs', 'WORKFLOWS.md'), 'utf8');
    expect(workflows).toContain('`hypersabmemory dashboard`');
    expect(workflows).not.toContain('watch -d');
    const readme = fs.readFileSync(path.join(process.cwd(), 'README.md'), 'utf8');
    expect(readme).toMatch(/npx hypersabmemory dashboard\s+# dashboard only.*no watcher/i);
  });

  it('exposes bounded per-file evidence status on /api/memories without leaking extra metadata or colliding redacted paths', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dashboard-evidence-'));
    const crypto = await import('node:crypto');
    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
    const capturedAt = '2025-01-01T00:00:00.000Z';
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
      const webhookBody = 'export const deliver = (id: string) => id;\n';
      const policyBody = 'Reuse the same delivery ID on every webhook retry.\n';
      const goneBody = 'temporary note\n';
      fs.writeFileSync(path.join(dir, 'src', 'webhook.ts'), webhookBody, 'utf8');
      fs.writeFileSync(path.join(dir, 'docs', 'retry-policy.md'), policyBody, 'utf8');
      fs.writeFileSync(path.join(dir, 'docs', 'removed.md'), goneBody, 'utf8');

      const mem = new TemporalMemoryEngine(dir);
      const mixed = mem.remember('decision', 'Reuse the same delivery ID on every webhook retry.', ['webhook'], {
        artifacts: ['src/webhook.ts', 'docs/retry-policy.md', 'docs/removed.md', 'README.md'],
        evidence: [
          { path: 'src/webhook.ts', sha256: sha(webhookBody), capturedAt, sourceKind: 'workspace_capture' },
          { path: 'docs/retry-policy.md', sha256: sha(policyBody), capturedAt, sourceKind: 'workspace_capture' },
          { path: 'docs/removed.md', sha256: sha(goneBody), capturedAt, sourceKind: 'workspace_capture' },
          { path: 'src/no-hash.ts', sha256: '', capturedAt, sourceKind: 'workspace_capture' }
        ]
      });

      // Change policy doc, delete removed.md -> src/webhook.ts stays current, policy modified, removed missing, no-hash unavailable.
      fs.writeFileSync(path.join(dir, 'docs', 'retry-policy.md'), 'Generate a new ID on every webhook retry.\n', 'utf8');
      fs.rmSync(path.join(dir, 'docs', 'removed.md'));

      // >16 pinned refs must cap fileChecks at 16 and flag checksTruncated=true while aggregate covers all refs.
      const manyEvidence = [];
      for (let i = 0; i < 18; i += 1) {
        const rel = `src/f${i}.ts`;
        const content = `export const v${i} = ${i};\n`;
        fs.writeFileSync(path.join(dir, rel), content, 'utf8');
        manyEvidence.push({ path: rel, sha256: sha(content), capturedAt, sourceKind: 'workspace_capture' as const });
      }
      const capped = mem.remember('decision', 'Many pinned files cap check', [], { evidence: manyEvidence });
      fs.writeFileSync(path.join(dir, 'src', 'f17.ts'), 'export const v17 = 999;\n', 'utf8');

      // Two distinct files whose redacted labels collide must NOT be equated; omit ambiguous entries & mark checksTruncated.
      const tokA = 'docs/api_key=sk_1234567890abcdef1234.md';
      const tokB = 'docs/api_key=sk_fedcba09876543214321.md';
      fs.writeFileSync(path.join(dir, tokA), 'alpha\n', 'utf8');
      fs.writeFileSync(path.join(dir, tokB), 'beta\n', 'utf8');
      const collided = mem.remember('decision', 'Collided redacted paths check', [], {
        evidence: [
          { path: tokA, sha256: sha('alpha\n'), capturedAt, sourceKind: 'workspace_capture' },
          { path: tokB, sha256: sha('different\n'), capturedAt, sourceKind: 'workspace_capture' }
        ]
      });

      const unpinned = mem.remember('general', 'No captured evidence note', []);
      const forgotten = mem.remember('decision', 'ForgottenCanarySecretRecord', [], {
        evidence: [{ path: 'src/webhook.ts', sha256: sha(webhookBody), capturedAt, sourceKind: 'workspace_capture' }]
      });
      mem.forget(forgotten.id);

      const server = new DashboardServer(0, dir);
      const port = await server.start();
      try {
        const data = await (await fetch(`http://127.0.0.1:${port}/api/memories`)).json() as {
          records: Array<{
            id: string;
            tag: string;
            paths: string[];
            freshness: string;
            fileChecks?: Array<{ pathIndex: number; status: string }>;
            checksTruncated?: boolean;
          }>;
        };

        // Forgotten record stays excluded.
        expect(data.records.some((r) => r.id === forgotten.id)).toBe(false);
        expect(JSON.stringify(data)).not.toContain('ForgottenCanarySecretRecord');

        // Mixed record exposes only {pathIndex, status} per pinned ref — no hashes or absolute workspace path.
        const mixedRow = data.records.find((r) => r.id === mixed.id)!;
        expect(mixedRow.freshness).toBe('unavailable');
        expect(mixedRow.checksTruncated).toBeUndefined();
        expect(mixedRow.fileChecks).toHaveLength(4);
        const byPath = new Map(mixedRow.fileChecks!.map((fc) => [mixedRow.paths[fc.pathIndex], fc.status]));
        expect(byPath.get('src/webhook.ts')).toBe('current');
        expect(byPath.get('docs/retry-policy.md')).toBe('modified');
        expect(byPath.get('docs/removed.md')).toBe('missing');
        expect(byPath.get('src/no-hash.ts')).toBe('unavailable');
        expect(byPath.has('README.md')).toBe(false);
        for (const fc of mixedRow.fileChecks!) {
          expect(Object.keys(fc).sort()).toEqual(['pathIndex', 'status']);
        }
        expect(JSON.stringify(mixedRow)).not.toContain(sha(webhookBody));
        expect(JSON.stringify(mixedRow)).not.toContain(dir);

        // >16 refs truncates to 16 with checksTruncated=true while aggregate freshness catches f17.ts change.
        const cappedRow = data.records.find((r) => r.id === capped.id)!;
        expect(cappedRow.fileChecks).toHaveLength(16);
        expect(cappedRow.checksTruncated).toBe(true);
        expect(cappedRow.freshness).toBe('modified');

        // Redaction collision omits colliding indices and marks partial coverage.
        const collidedRow = data.records.find((r) => r.id === collided.id)!;
        expect(collidedRow.fileChecks).toEqual([]);
        expect(collidedRow.checksTruncated).toBe(true);
        expect(collidedRow.freshness).toBe('modified');

        // Unpinned record omits optional fileChecks and checksTruncated.
        const unpinnedRow = data.records.find((r) => r.id === unpinned.id)!;
        expect(unpinnedRow.freshness).toBe('unknown');
        expect(unpinnedRow.fileChecks).toBeUndefined();
        expect(unpinnedRow.checksTruncated).toBeUndefined();

        // Inspector rejects unsupported includeProvenance and stays ordinal-only.
        const inspectRes = await fetch(`http://127.0.0.1:${port}/api/inspect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'dashboard' },
          body: JSON.stringify({ route: 'query_evidence', query: 'webhook', includeProvenance: true })
        });
        expect(inspectRes.status).toBe(400);
        const inspectOk = await (await fetch(`http://127.0.0.1:${port}/api/inspect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'dashboard' },
          body: JSON.stringify({ route: 'query_evidence', query: 'webhook' })
        })).text();
        expect(inspectOk).not.toContain('docs/retry-policy.md');
        expect(inspectOk).not.toContain('src/webhook.ts');
        expect(inspectOk).not.toContain('ForgottenCanarySecretRecord');

        // Verify client rendering in VM for current, modified, missing, unavailable, unpinned, legacy fallback, and XSS escape.
        const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
        const scriptSrc = html.match(/<script>([\s\S]*?)<\/script>/)![1];
        const escStart = scriptSrc.indexOf('function esc(s)');
        const escEnd = scriptSrc.indexOf('async function loadData()');
        const memStart = scriptSrc.indexOf('function evidenceStatusText(s)');
        const memEnd = scriptSrc.indexOf('function files(t)');
        const ctx = vm.createContext({
          data: { memories: data },
          query: '', category: '', state: '', offset: 0,
          icon: () => '', tag: (s: string) => s, time: (s: string) => s, cap: (s: string) => s,
          code: (s: string) => `<code>${ctx.esc(s)}</code>`,
          facts: (a: string[]) => a.map((v) => `<p>${ctx.esc(v)}</p>`).join(''),
          select: () => '', panel: (_t: string, h: string) => h, empty: (s: string) => s, pager: () => ''
        });
        vm.runInContext(`${scriptSrc.slice(escStart, escEnd)}\n${scriptSrc.slice(memStart, memEnd)}`, ctx);
        const rendered = (ctx.memories as () => string)();
        expect(rendered).toContain('Current');
        expect(rendered).toContain('Modified');
        expect(rendered).toContain('Missing');
        expect(rendered).toContain('Unavailable');
        expect(rendered).toContain('No captured digest');
        expect(rendered).toContain('Status omitted');
        expect(rendered).toContain('Partial per-file coverage');
        expect(rendered).toContain('No captured evidence.');
        expect(rendered).toContain('Requires review because supporting evidence changed');
        // Truncated row where visible entries are current but aggregate is missing names the aggregate reason accurately.
        const truncHtml = (ctx.memoryEvidence as (x: unknown) => string)({
          id: 'mem_trunc', tag: 'decision', text: 'Truncated aggregate check',
          paths: ['src/a.ts', 'src/b.ts'], freshness: 'missing',
          fileChecks: [{ pathIndex: 0, status: 'current' }], checksTruncated: true
        });
        expect(truncHtml).toContain('Status omitted');
        expect(truncHtml).not.toContain('No captured digest');
        expect(truncHtml).toContain('Requires review because supporting evidence is missing.');
        // Legacy server row without fileChecks still renders safely and escapes HTML.
        const legacyHtml = (ctx.memoryEvidence as (x: unknown) => string)({
          id: 'mem_legacy', tag: 'decision', text: '<script>alert(1)</script>',
          paths: ['src/<bad>.ts'], freshness: 'modified'
        });
        expect(legacyHtml).not.toContain('<script>');
        expect(legacyHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
        expect(legacyHtml).toContain('Per-file status unavailable from this response');
        // All-current row explicitly says applicability has not been assessed.
        const currentHtml = (ctx.memoryEvidence as (x: unknown) => string)({
          id: 'mem_cur', tag: 'decision', text: 'Keep limit 4',
          paths: ['src/batch.ts'], freshness: 'current',
          fileChecks: [{ pathIndex: 0, status: 'current' }]
        });
        expect(currentHtml).toContain('Supporting evidence bytes match. Decision applicability has not been assessed.');
      } finally {
        server.stop();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
