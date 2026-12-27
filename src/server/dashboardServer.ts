/**
 * HyperSABMemory — Live Web Dashboard & Local API Server
 * Hosts a zero-latency Web Visualizer at http://localhost:4321
 * Exposes status, hybrid search, git history, live context harness header,
 * structural graph data, and guarded rollback.
 */

import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { LockAcquireError } from '../memory/fileLock.js';
import { MemoryStoreIntegrityError } from '../memory/sqliteStore.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import { AutoCommitEngine } from '../hooks/autoCommit.js';
import { HybridSearchEngine } from '../memory/hybridSearch.js';
import { SwarmMeshEngine } from '../memory/swarmMesh.js';
import { TaskLedger } from '../memory/taskLedger.js';
import { readPersistedTaskTraces, type PersistedTaskTraceEvent } from '../harness/relay.js';
import { restoreTaskContext } from '../harness/taskContext.js';
import { projectTask } from '../harness/taskProjection.js';
import { captureSessionRecovery, redactSessionText } from '../harness/sessionRecovery.js';
import { ContextHarness } from '../harness/contextHarness.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';

const TOKEN_CEILING = 1500;
const MAX_DASHBOARD_TASKS = 8;
const TASK_SNAPSHOT_TTL_MS = 2500;

export interface DashboardTaskEntry {
  relay: import('../harness/relay.js').RelayEvent[];
  receipt: import('../harness/relay.js').SessionReceipt;
  alerts: Array<{ path: string; status: string }>;
  quarantine: Array<{ hypothesis: string; status: string; reason: string }>;
  shortId: string;
  state: string;
  goal: string;
  owner: string | null;
  leaseStatus: string;
  leaseExpiresAt: string | null;
  revision: number;
  leaseGeneration: number;
  nextAction: string;
  openIssueCount: number;
  blockerCount: number;
  staleSourceCount: number;
  staleSources: string[];
  estimatedTokens: number;
  warningsCount: number;
  updatedAt: string;
}

export interface DashboardTaskSnapshot {
  activeCount: number;
  totalCount: number;
  truncated: boolean;
  tasks: DashboardTaskEntry[];
}

function truncateText(value: string | undefined, maxLen: number): string {
  const cleaned = (value ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

export class DashboardServer {
  private port: number;
  private boundPort: number;
  private workspaceDir: string;
  private server: http.Server | null = null;
  private memory: TemporalMemoryEngine;
  private graph: StructuralGraphEngine;
  private autoCommit: AutoCommitEngine;
  private hybridSearch: HybridSearchEngine;
  private swarm: SwarmMeshEngine;
  private harness: ContextHarness;
  private taskSnapshotCache: { key: string; expiresAt: number; payload: DashboardTaskSnapshot } | null = null;

  constructor(port: number = 4321, workspaceDir: string = process.cwd()) {
    this.port = port;
    this.boundPort = port;
    this.workspaceDir = workspaceDir;
    this.memory = new TemporalMemoryEngine(workspaceDir);
    this.graph = new StructuralGraphEngine(workspaceDir);
    this.autoCommit = new AutoCommitEngine({
      workspaceDir
    });
    this.hybridSearch = new HybridSearchEngine(workspaceDir, this.memory, this.graph);
    this.swarm = new SwarmMeshEngine(workspaceDir);
    this.harness = new ContextHarness(TOKEN_CEILING);
  }

  /**
   * Builds a live context harness header (same shape as MCP hypersabmemory_get_context).
   */
  private async buildLiveHeader(): Promise<string> {
    const snapshot = await this.autoCommit.getSnapshot();
    const memSnapshot = this.memory.getContextSnapshot();
    return this.harness.generateHeader({
      workspaceName: path.basename(this.workspaceDir),
      modifiedFiles: snapshot.modifiedFiles,
      gitBranch: snapshot.gitBranch,
      lastCommitHash: snapshot.lastCommitHash,
      lastCommitTime: snapshot.lastCommitTime,
      recentDiff: snapshot.recentDiff,
      memorySummary: memSnapshot.summary,
      contextBlock: memSnapshot.contextBlock,
      structuralGraphSummary: this.graph.getGraphSummary()
    });
  }

  private getTaskFileCacheKey(): string {
    const tasksFile = path.join(this.workspaceDir, '.hypersabmemory', 'tasks.json');
    try {
      const stat = fs.statSync(tasksFile);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return 'absent';
    }
  }

  private getTaskWorkflowSnapshot(): DashboardTaskSnapshot {
    const cacheKey = this.getTaskFileCacheKey();
    const now = Date.now();
    if (this.taskSnapshotCache && this.taskSnapshotCache.key === cacheKey && now < this.taskSnapshotCache.expiresAt) {
      return this.taskSnapshotCache.payload;
    }

    let payload: DashboardTaskSnapshot;
    try {
      const ledger = new TaskLedger(this.workspaceDir);
      const all = ledger.list().sort((a, b) => {
        const aActive = a.state !== 'reported_complete' ? 0 : 1;
        const bActive = b.state !== 'reported_complete' ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.id.localeCompare(b.id);
      });
      const tasks: DashboardTaskEntry[] = all.slice(0, MAX_DASHBOARD_TASKS).map((task) => {
        const projection = projectTask(task);
        const ctx = restoreTaskContext(this.workspaceDir, task, { includeDiff: false });
        const staleSources = [...new Set(
          [...ctx.sources, ...ctx.evidence]
            .filter((s) => s.classification !== 'SUPERSEDED' && s.status !== 'current' && !path.isAbsolute(s.path))
            .map((s) => s.path)
        )];
        const safeNextAction = staleSources.length > 0
          ? `Re-read changed file(s): ${staleSources.slice(0, 2).join(', ')}`
          : (projection.allowsStatement(task.nextAction) ? truncateText(redactSessionText(task.nextAction, 240), 140) : '');
        return {
          relay: task.relay ?? [],
          receipt: ctx.receipt,
          alerts: [...ctx.sources, ...ctx.evidence].map(p => ({ path: p.path, status: p.classification! })),
          quarantine: ctx.quarantines.map(({ hypothesis, status, reason }) => ({ hypothesis, status, reason })),
          shortId: task.id.length > 13 ? task.id.slice(0, 13) : task.id,
          state: task.state,
          goal: truncateText(redactSessionText(task.goal, 240), 160),
          owner: task.owner ? truncateText(redactSessionText(task.owner, 64), 64) : null,
          leaseStatus: ctx.lease.status,
          leaseExpiresAt: ctx.lease.expiresAt ?? null,
          revision: task.revision,
          leaseGeneration: task.leaseGeneration,
          nextAction: safeNextAction,
          openIssueCount: task.openIssues.length,
          blockerCount: task.blockers.length,
          staleSourceCount: staleSources.length,
          staleSources: staleSources.slice(0, 5),
          estimatedTokens: ctx.estimatedTokens,
          warningsCount: ctx.warnings.length,
          updatedAt: task.updatedAt
        };
      });
      payload = {
        activeCount: all.filter((t) => t.state !== 'reported_complete').length,
        totalCount: all.length,
        truncated: all.length > MAX_DASHBOARD_TASKS,
        tasks
      };
    } catch {
      payload = { activeCount: 0, totalCount: 0, truncated: false, tasks: [] };
    }

    this.taskSnapshotCache = {
      key: cacheKey,
      expiresAt: now + TASK_SNAPSHOT_TTL_MS,
      payload
    };
    return payload;
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString('utf-8'); });
      req.on('end', () => resolve(body));
    });
  }

  private isAllowedLocalHost(hostHeader: string | undefined): boolean {
    const host = hostHeader || '';
    return (
      host === `127.0.0.1:${this.boundPort}` ||
      host === `localhost:${this.boundPort}` ||
      host === `[::1]:${this.boundPort}`
    );
  }

  /**
   * Guards state-changing POSTs against CSRF and DNS rebinding. Only loopback
   * Host names pass (defeats rebinding to 127.0.0.1), and requiring both a
   * JSON content-type and a custom header forces a CORS preflight that
   * cross-origin no-cors requests cannot pass (defeats drive-by POSTs).
   */
  private guardStateChange(req: http.IncomingMessage): { status: number; error: string } | null {
    if (!this.isAllowedLocalHost(req.headers.host)) {
      return { status: 403, error: 'Forbidden host' };
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return { status: 415, error: 'Content-Type must be application/json' };
    }
    if (!req.headers['x-hypersabmemory']) {
      return { status: 403, error: 'Missing x-hypersabmemory header' };
    }
    return null;
  }

  /**
   * Starts the HTTP dashboard server. Resolves with the bound port.
   */
  public start(): Promise<number> {
    return new Promise((resolve) => {
      this.server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', `http://localhost:${this.port}`);

        // No CORS headers on purpose: the dashboard is a localhost-only,
        // same-origin surface (127.0.0.1 bind); wildcard would let any
        // website's JS read local workspace data via the browser.

        if (req.method === 'OPTIONS') {
          res.writeHead(200);
          res.end();
          return;
        }

        // State-changing POSTs must pass the CSRF/DNS-rebinding guard first.
        if (req.method === 'POST') {
          const rejected = this.guardStateChange(req);
          if (rejected) {
            res.writeHead(rejected.status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: rejected.error }));
            return;
          }
        }

        try {
          // Endpoint: /api/status
          if (url.pathname === '/api/status') {
            const mem = this.memory.getDashboardSnapshot(24);
            const payload = JSON.stringify({
              status: 'online',
              workspace: this.workspaceDir,
              graph: this.graph.getGraphSummary(),
              memory: mem.summary,
              records: mem.records,
              counts: mem.counts,
              timestamp: new Date().toISOString()
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(payload);
            return;
          }

          // Endpoint: /api/search
          if (url.pathname === '/api/search') {
            const q = url.searchParams.get('q') || '';
            const results = this.hybridSearch.search(q);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(results));
            return;
          }

          // Endpoint: /api/history
          if (url.pathname === '/api/history') {
            const history = await this.autoCommit.getHistory(15);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(history));
            return;
          }

          // Endpoint: /api/context (live context harness header + token meter)
          if (url.pathname === '/api/context') {
            const header = await this.buildLiveHeader();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              header,
              tokens: TokenCompressor.estimateTokens(header),
              ceiling: TOKEN_CEILING
            }));
            return;
          }
        } catch (err) {
          const isIntegrity = err instanceof MemoryStoreIntegrityError || err instanceof LockAcquireError;
          res.writeHead(isIntegrity ? 503 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            ...(err instanceof MemoryStoreIntegrityError
              ? { code: err.code, outcome: err.outcome, reason: err.reason }
              : err instanceof LockAcquireError
                ? { code: 'RECOVERY_LOCK_UNAVAILABLE', reason: err.reason }
                : {})
          }));
          return;
        }

        // Endpoint: /api/graph (structural graph nodes + derived dependency edges)
        if (url.pathname === '/api/graph') {
          const data = this.graph.getGraphData();
          const edges = data.nodes.flatMap((node) =>
            (node.dependencies ?? []).map((dep) => ({ source: node.name, target: dep }))
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ nodes: data.nodes, edges }));
          return;
        }

        // Endpoint: /api/recovery (read-only session continuity snapshot)
        if (url.pathname === '/api/recovery') {
          if (!this.isAllowedLocalHost(req.headers.host)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
            return;
          }
          if (req.method !== 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
            return;
          }
          const taskId = url.searchParams.get('taskId') || undefined;
          const recovery = captureSessionRecovery(this.workspaceDir, { taskId });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(recovery));
          return;
        }

        // Endpoint: /api/tasks (read-only engineering task workflow snapshot)
        if (url.pathname === '/api/tasks') {
          if (!this.isAllowedLocalHost(req.headers.host)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
            return;
          }
          if (req.method !== 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(this.getTaskWorkflowSnapshot()));
          return;
        }

        // Endpoint: /api/tasks/traces (bounded read-only task -> child -> attempt -> outcome view; zero idle polling)
        if (url.pathname === '/api/tasks/traces') {
          if (!this.isAllowedLocalHost(req.headers.host)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden host' }));
            return;
          }
          if (req.method !== 'GET') {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
            return;
          }
          const snap = this.getTaskWorkflowSnapshot();
          const persisted = readPersistedTaskTraces(this.workspaceDir);
          const traces = snap.tasks.map((t) => {
            const matchedEvents: PersistedTaskTraceEvent[] = [];
            if (persisted.status === 'ok') {
              for (const [taskId, list] of persisted.byTaskId) {
                if (taskId === t.shortId || taskId.startsWith(t.shortId)) {
                  matchedEvents.push(...list);
                }
              }
            }
            const events = matchedEvents.slice(-16);
            const proofReceipts = events
              .map((ev) => ev.proofReceipt)
              .filter((r): r is NonNullable<typeof r> => Boolean(r));
            const gaps: string[] = [];
            if (persisted.status === 'unavailable') {
              gaps.push('trace_history_unavailable');
            } else if (events.length === 0) {
              gaps.push('no_lifecycle_events_recorded');
            }
            if (proofReceipts.length === 0) {
              gaps.push('no_proof_receipts_recorded');
            }
            return {
              shortId: t.shortId,
              state: t.state,
              owner: t.owner,
              revision: t.revision,
              attempts: events.length > 0
                ? events.map((ev) => ({
                    actor: ev.actor,
                    parent: ev.parentActor,
                    action: ev.action,
                    revision: ev.revision,
                    at: ev.at,
                    outcome: ev.outcome
                  }))
                : t.relay.slice(-16).map((ev) => ({
                    actor: ev.agent,
                    parent: null,
                    action: ev.action,
                    revision: ev.revision,
                    at: ev.at,
                    outcome: 'unknown' as const
                  })),
              proofReceipts,
              gaps,
              estimatedTokens: t.receipt.capsuleTokens,
              estimatedColdReadTokensAvoided: t.receipt.estimatedColdReadTokensAvoided,
              recoveryMs: t.receipt.recoveryMs
            };
          });
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({
            schemaVersion: 2,
            historyStatus: persisted.status,
            ...(persisted.status === 'unavailable' ? { historyReason: persisted.reason } : {}),
            traces,
            truncated: snap.truncated
          }));
          return;
        }

        // Endpoint: /api/swarm (read-only snapshot; sync() persists nothing)
        if (url.pathname === '/api/swarm') {
          const snapshot = this.swarm.sync();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ fileLocks: snapshot.fileLocks, broadcasts: snapshot.broadcasts }));
          return;
        }

        // Endpoint: POST /api/rollback (guarded; bound to 127.0.0.1 only)
        if (url.pathname === '/api/rollback' && req.method === 'POST') {
          const body = await this.readBody(req);
          try {
            const parsed = JSON.parse(body || '{}') as { hash?: string };
            const ok = parsed.hash ? await this.autoCommit.rollback(parsed.hash) : false;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok }));
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid request body' }));
          }
          return;
        }

        // Endpoint: / (HTML Dashboard)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>HyperSABMemory — dashboard</title>
  <style>
    :root {
      --bg: #0a0e16;
      --hairline: #1c2333;
      --fg-hi: #dce3f0;
      --fg: #9aa5ba;
      --fg-dim: #5c6880;
      --fg-faint: #3a4560;
      --accent: #ffb454;
      --accent-dim: rgba(255,180,84,0.12);
      --mono: "JetBrains Mono","SF Mono","Cascadia Code",Consolas,monospace;
    }
    * { box-sizing: border-box; }
    html, body { background: var(--bg); }
    body {
      font-family: var(--mono);
      color: var(--fg);
      font-size: 13px;
      line-height: 1.55;
      margin: 0;
      min-height: 100vh;
      -webkit-font-smoothing: antialiased;
    }
    ::selection { background: var(--accent-dim); color: var(--fg-hi); }
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--hairline); border-radius: 2px; }

    /* ── titlebar ─────────────────────────────────────────── */
    .header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 16px;
      padding: 10px 16px;
      border-bottom: 1px solid var(--hairline);
    }
    .wordmark { color: var(--fg-hi); font-size: 13px; letter-spacing: 0.02em; }
    .cursor {
      color: var(--accent);
      animation: blink 1.06s steps(1) infinite;
      margin-left: 2px;
    }
    @keyframes blink { 50% { opacity: 0; } }
    .badge {
      background: none; color: var(--fg-dim);
      font-weight: normal; font-size: 11px;
      padding: 0; border-radius: 0;
      text-transform: lowercase; letter-spacing: 0.04em;
    }

    /* ── canvas: one bordered surface, hairline-split panes ─ */
    .card-grid {
      display: grid;
      grid-template-columns: 5fr 7fr;
      grid-template-rows: auto auto;
      gap: 1px;
      background: var(--hairline);
      border-bottom: 1px solid var(--hairline);
      min-height: calc(100vh - 42px);
    }
    .card {
      background: var(--bg);
      border: none; border-radius: 0;
      padding: 14px 16px 16px;
      min-width: 0;
    }
    .card h3 {
      color: var(--fg-dim);
      margin: 0 0 10px;
      font-size: 10px; font-weight: 500;
      text-transform: uppercase; letter-spacing: 0.14em;
    }
    .pane-head {
      display: flex; align-items: baseline; justify-content: space-between;
      gap: 12px; margin-bottom: 10px;
    }
    .pane-label, .card h3 {
      color: var(--fg-dim);
      font-size: 10px; font-weight: 500;
      text-transform: uppercase; letter-spacing: 0.14em;
    }
    .pane-meta { color: var(--fg-faint); font-size: 11px; white-space: nowrap; }
    .pane-status { color: var(--fg-dim); font-size: 12px; margin: 0 0 10px; }

    /* ── token meter: segmented cells ─────────────────────── */
    .meter-wrap {
      display: flex; gap: 2px;
      background: transparent; border-radius: 0;
      height: 18px; overflow: hidden;
      margin-top: 8px;
    }
    .meter-cell {
      flex: 1 1 0;
      background: var(--hairline);
      border-radius: 2px;
      transition: background 0.25s ease;
    }
    .meter-cell.on { background: var(--accent); }
    .meter-cell.hot { background: #ff6b54; }
    .meter-legend {
      display: flex; justify-content: space-between;
      margin-top: 6px;
      color: var(--fg-faint); font-size: 11px;
    }
    .meter-readout { color: var(--fg-hi); font-size: 12px; margin: 0; }
    .meter-readout b { color: var(--accent); font-weight: 600; }

    /* ── token sparkline (real client-side samples) ──────── */
    .spark { margin-top: 18px; }
    .spark-head {
      display: flex; justify-content: space-between; align-items: baseline;
      color: var(--fg-dim); font-size: 10px;
      text-transform: uppercase; letter-spacing: 0.12em;
      margin-bottom: 6px;
    }
    .spark-row {
      display: flex; justify-content: space-between; align-items: flex-end;
      font-size: 19px; line-height: 1;
      color: var(--fg-faint);
    }
    .spark-row i { font-style: normal; }
    .spark-row i.hi { color: var(--accent); }

    /* ── live header preview ─────────────────────────────── */
    .header-preview {
      margin: 16px 0 0;
      padding: 12px 14px;
      border: 1px solid var(--hairline);
      color: var(--fg-dim);
      font-family: var(--mono);
      font-size: 11px;
      line-height: 1.6;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 240px;
      overflow-y: auto;
    }

    /* ── memory ledger ────────────────────────────────────── */
    .ledger { list-style: none; padding: 0; margin: 0; max-height: 260px; overflow-y: auto; }
    .ledger li {
      display: flex; gap: 10px;
      padding: 5px 0;
      border-bottom: 1px solid rgba(28,35,51,0.55);
      font-size: 12px;
    }
    .ledger li:last-child { border-bottom: none; }
    .ledger .date { color: var(--fg-faint); white-space: nowrap; flex-shrink: 0; }
    .ledger .cat { color: var(--accent); white-space: nowrap; flex-shrink: 0; }
    .ledger .fact { color: var(--fg); min-width: 0; overflow-wrap: break-word; }

    /* ── graph tree ───────────────────────────────────────── */
    .graph-list { list-style: none; padding: 0; margin: 0; max-height: 300px; overflow-y: auto; }
    .graph-list li {
      padding: 3px 0;
      border-bottom: none;
      font-size: 12.5px;
      color: var(--fg-hi);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .graph-list .glyph { color: var(--fg-faint); margin-right: 6px; }
    .graph-list .type {
      color: var(--fg-dim); font-size: 10px;
      text-transform: uppercase; letter-spacing: 0.08em;
      margin-right: 8px;
    }
    .graph-list .deps { color: var(--fg-dim); }
    .graph-list li.more { color: var(--fg-dim); font-size: 11px; }

    /* ── checkpoint timeline ──────────────────────────────── */
    .history-list { list-style: none; padding: 0; margin: 0; max-height: 300px; overflow-y: auto; position: relative; }
    .history-list li {
      display: flex; align-items: center; gap: 10px;
      padding: 5px 0 5px 18px;
      border-bottom: none;
      font-size: 12px;
      position: relative;
    }
    .history-list li::before {
      content: ""; position: absolute; left: 4px; top: 0; bottom: 0;
      width: 1px; background: var(--hairline);
    }
    .history-list li::after {
      content: ""; position: absolute; left: 1.5px; top: 50%;
      width: 7px; height: 7px; transform: translateY(-50%);
      background: var(--bg);
      border: 1px solid var(--fg-faint);
      border-radius: 2px;
    }
    .history-list li:first-child::after { border-color: var(--accent); background: var(--accent); }
    .history-list .hash {
      color: var(--accent); background: var(--accent-dim);
      border-radius: 2px; padding: 0 4px;
      font-size: 11px; flex-shrink: 0;
    }
    .history-list .msg { color: var(--fg); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .history-list .date { color: var(--fg-faint); font-size: 11px; white-space: nowrap; margin-left: auto; flex-shrink: 0; }
    .history-list code { color: var(--fg-dim); }

    /* ── ghost rollback button ────────────────────────────── */
    button.rollback {
      background: transparent; color: var(--fg-dim);
      border: 1px solid var(--hairline); border-radius: 2px;
      padding: 1px 7px; font-family: var(--mono);
      font-size: 10px; cursor: pointer;
      flex-shrink: 0;
      transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
    }
    button.rollback:hover {
      background: var(--accent-dim); color: var(--accent); border-color: var(--accent);
    }

    .empty { color: var(--fg-faint); font-size: 12px; }
    #relay select { max-width:100%; color:#e6f7fb; background:#102431; border:1px solid #406071; border-radius:6px; padding:6px }
    #relay { order:-1; grid-column:1/-1; padding:22px; background:linear-gradient(115deg,#102731,#101825 75%); color:#ebf7ff; overflow-wrap:anywhere }
    #relay h2 { margin:0; font:600 20px system-ui; letter-spacing:-.5px }
    #relay small { color:#9db3c7; font:12px system-ui }
    #relay .live, #relay .VERIFIED { color:#69e7c1 }
    #relay .DRIFTED, #relay .ACTIVE { color:#ffbd76 }
    #relay .steps { display:flex; flex-wrap:wrap; gap:12px; margin:18px 0; padding:0; list-style:none }
    #relay li { border-left:2px solid #5bd5c3; padding:3px 12px; font-size:13px }
    #relay .metrics { display:grid; grid-template-columns:repeat(auto-fit,minmax(105px,1fr)); gap:8px; margin-top:18px }
    #relay .metrics div { background:#081622; padding:12px; border-radius:9px }
    #relay strong { display:block; font:600 21px system-ui; font-variant-numeric:tabular-nums }
    #relay p { margin:6px 0; font:13px/1.5 monospace }
    #relay-trace-timeline { margin-top:18px; padding-top:14px; border-top:1px solid #233b4a }
    #relay-trace-timeline h3 { color:#9db3c7; font-size:10px; letter-spacing:.14em; text-transform:uppercase; margin:0 0 10px }
    .trace-meta { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:6px 0 10px; font-size:12px; color:#c8dced }
    .trace-list { list-style:none; margin:8px 0 12px; padding:0; display:grid; gap:6px }
    .trace-item { background:#081622; border:1px solid #1e3342; border-left:2px solid #5bd5c3; border-radius:6px; padding:8px 10px; font-size:12px }
    .prov-pill, .gap-badge { display:inline-block; font-size:10px; padding:1px 6px; border-radius:999px; letter-spacing:.04em; text-transform:uppercase; border:1px solid transparent; vertical-align:middle }
    .prov-observed, .prov-pass { color:#69e7c1; background:rgba(105,231,193,0.1); border-color:rgba(105,231,193,0.35) }
    .prov-reported, .prov-deferred { color:#ffbd76; background:rgba(255,189,118,0.1); border-color:rgba(255,189,118,0.35) }
    .prov-unknown { color:#9db3c7; background:rgba(157,179,199,0.1); border-color:rgba(157,179,199,0.3) }
    .prov-fail, .prov-blocked { color:#ff8e84; background:rgba(255,142,132,0.1); border-color:rgba(255,142,132,0.35) }
    .gap-badge { color:#ffbd76; background:rgba(255,180,84,0.12); border-color:rgba(255,180,84,0.4); margin-right:6px }
    .trace-receipt { background:#06121b; border:1px dashed #2a4859; border-radius:6px; padding:8px 10px; font-size:11.5px; color:#b9d0e2; margin-top:6px }
    .trace-receipt code { color:#69e7c1 }
    #recovery-card { grid-column: 1 / -1; }
    .rec-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-top: 8px; }
    .rec-box { border: 1px solid var(--hairline); padding: 10px 12px; min-width: 0; }
    .rec-box h4 { margin: 0 0 6px; font-size: 10px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.12em; color: var(--fg-dim); }
    .rec-box p, .rec-box li { margin: 0; font-size: 12px; color: var(--fg); overflow-wrap: break-word; }
    .rec-box ul { list-style: none; padding: 0; margin: 0; display: grid; gap: 4px; }
    .rec-cmd { display: inline-block; margin-top: 10px; padding: 3px 8px; border: 1px solid var(--hairline); color: var(--accent); font-size: 11px; }
    .rec-warn { color: #ff8e84; }
    .rec-ok { color: #69e7c1; }
    .rec-meta { color: var(--fg-dim); font-size: 11px; margin-top: 8px; }
    .refresh-controls { display:inline-flex; align-items:center; gap:10px }
    #refresh-now { background:transparent; color:var(--fg-dim); border:1px solid var(--border); border-radius:4px; padding:2px 8px; font:11px var(--mono); cursor:pointer }
    #refresh-now:hover { color:var(--accent); border-color:var(--accent) }
    .auto-refresh-toggle { display:inline-flex; align-items:center; gap:5px; font:11px var(--mono); color:var(--fg-faint); cursor:pointer }
  </style>
</head>
<body>
  <div class="header">
    <div><span class="wordmark">HyperSABMemory</span><span class="cursor">▮</span></div>
    <div class="refresh-controls">
      <button type="button" id="refresh-now">Refresh</button>
      <label class="auto-refresh-toggle"><input type="checkbox" id="auto-refresh-toggle"> Auto-refresh (10s)</label>
      <span class="badge">local · no telemetry</span>
    </div>
  </div>
  <main class="card-grid">
    <section class="card">
      <div class="pane-head">
        <span class="pane-label">Context Harness</span>
        <span class="pane-meta" id="token-meter">syncing…</span>
      </div>
      <p class="meter-readout" id="token-readout">&nbsp;</p>
      <div class="meter-wrap" id="token-bar"></div>
      <div class="meter-legend"><span>0</span><span class="meter-ceiling">1500 tok</span></div>
      <div class="spark" id="spark" hidden>
        <div class="spark-head"><span>token load &middot; last 24 refreshes</span><span id="spark-stats"></span></div>
        <div class="spark-row" id="spark-row"></div>
      </div>
      <pre class="header-preview" id="header-preview" hidden></pre>
    </section>
    <section class="card">
      <div class="pane-head">
        <span class="pane-label">Structural Graph</span>
        <span class="pane-meta" id="graph-status">syncing…</span>
      </div>
      <ul class="graph-list" id="graph-list"></ul>
    </section>
    <section class="card">
      <div class="pane-head">
        <span class="pane-label">Memory Store</span>
        <span class="pane-meta" id="memory-count"></span>
      </div>
      <p class="pane-status" id="memory-status">syncing…</p>
      <ul class="ledger" id="memory-log"></ul>
    </section>
    <section class="card">
      <div class="pane-head">
        <span class="pane-label">Checkpoint Timeline</span>
        <span class="pane-meta">git · local only</span>
      </div>
      <ul class="history-list" id="history-log"><li class="empty">fetching checkpoints…</li></ul>
    </section>
    <section class="card" id="recovery-card" aria-label="Session Continuity">
      <div class="pane-head">
        <span class="pane-label">Session Continuity</span>
        <span class="pane-meta" id="recovery-status">syncing…</span>
      </div>
      <div id="recovery-body"><p class="empty">checking recovery snapshot…</p></div>
    </section>
    <section class="card" id="relay" aria-label="Agent Relay Timeline">
      <h2>Agent Relay Timeline</h2>
      <select hidden id="relay-task" aria-label="Choose task"></select>
      <div id="relay-body" aria-live="polite">Loading task history…</div>
      <div id="relay-trace-timeline" aria-live="polite"><h3>Relay Trace Timeline</h3><small>Loading traces…</small></div>
    </section>
    <section class="card" id="tasks-card">
      <div class="pane-head">
        <span class="pane-label">Engineering Workflows</span>
        <span class="pane-meta" id="tasks-status">syncing…</span>
      </div>
      <ul class="ledger" id="tasks-log"><li class="empty">checking tasks…</li></ul>
    </section>
    <section class="card" id="swarm-card">
      <div class="pane-head">
        <span class="pane-label">Swarm Mesh</span>
        <span class="pane-meta" id="swarm-status">syncing…</span>
      </div>
      <ul class="ledger" id="swarm-log"><li class="empty">fetching swarm…</li></ul>
    </section>
  </main>
  <script>
    var METER_CELLS = 20;
    var bar = document.getElementById('token-bar');
    for (var _i = 0; _i < METER_CELLS; _i++) {
      var _c = document.createElement('i');
      _c.className = 'meter-cell';
      bar.appendChild(_c);
    }
    var tokenSamples = [];
    var SPARK_GLYPHS = ['\u2581', '\u2582', '\u2583', '\u2584', '\u2585', '\u2586', '\u2587'];
    function renderSpark() {
      const spark = document.getElementById('spark');
      if (tokenSamples.length < 3) { spark.hidden = true; return; }
      spark.hidden = false;
      const min = Math.min.apply(null, tokenSamples);
      const max = Math.max.apply(null, tokenSamples);
      const span = Math.max(1, max - min);
      const sorted = tokenSamples.slice().sort(function (a, b) { return a - b; });
      const p50 = sorted[Math.floor((sorted.length - 1) / 2)];
      const p95 = sorted[Math.ceil((sorted.length - 1) * 0.95)];
      document.getElementById('spark-stats').textContent = 'p50 ' + p50 + ' \u00b7 p95 ' + p95;
      document.getElementById('spark-row').innerHTML = tokenSamples.map(function (v, i) {
        const level = Math.min(6, Math.floor(((v - min) / span) * 7));
        return '<i' + (i === tokenSamples.length - 1 ? ' class="hi"' : '') + '>' + SPARK_GLYPHS[level] + '</i>';
      }).join('');
    }
    function esc(s) {
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }
    async function loadData() {
      const res = await fetch('/api/status');
      const data = await res.json();
      document.getElementById('graph-status').textContent = data.graph;
      document.getElementById('memory-status').textContent = data.memory;
      document.getElementById('memory-count').textContent = (data.counts ? data.counts.recorded : 0) + ' recorded';
      const log = document.getElementById('memory-log');
      log.innerHTML = (data.records || []).map(function (r) {
        return '<li><span class="date">' + esc(r.date) + '</span><span class="cat">[' + esc(r.tag) + ']</span><span class="fact">' + esc(r.text) + '</span></li>';
      }).join('');
    }    async function loadContext() {
      const res = await fetch('/api/context');
      const data = await res.json();
      document.getElementById('token-meter').textContent = data.tokens + ' / ' + data.ceiling + ' tok';
      document.getElementById('token-readout').innerHTML = '<b>' + data.tokens + '</b> / ' + data.ceiling;
      const lit = Math.round((data.tokens / data.ceiling) * METER_CELLS);
      bar.querySelectorAll('.meter-cell').forEach(function (c, i) {
        c.classList.toggle('on', i < lit);
      });
      tokenSamples.push(data.tokens);
      if (tokenSamples.length > 24) tokenSamples.shift();
      renderSpark();
      const hp = document.getElementById('header-preview');
      if (data.header) {
        hp.hidden = false;
        hp.textContent = data.header;
      } else {
        hp.hidden = true;
      }
    }
    async function loadGraph() {
      const res = await fetch('/api/graph');
      const data = await res.json();
      const list = document.getElementById('graph-list');
      if (!data.nodes || data.nodes.length === 0) {
        list.innerHTML = '<li class="empty">No graph.json found yet. The structural knowledge graph appears here once indexed.</li>';
        return;
      }
      list.innerHTML = data.nodes.map(function (node) {
        const deps = (node.dependencies || []).join(', ');
        return '<li><span class="type">' + esc(node.type) + '</span>' + esc(node.name) + (deps ? ' <span class="deps">→ ' + esc(deps) + '</span>' : '') + '</li>';
      }).join('') + (data.nodes.length > 24 ? '<li class="more">+' + (data.nodes.length - 24) + ' more indexed</li>' : '');
    }
    async function loadHistory() {
      const res = await fetch('/api/history');
      const history = await res.json();
      const list = document.getElementById('history-log');
      if (!history || history.length === 0) {
        list.innerHTML = '<li class="empty">No checkpoints yet.</li>';
        return;
      }
      list.innerHTML = history.slice(0, 7).map(function (h) {
        return '<li><code>' + esc(h.hash) + '</code><span class="msg">' + esc(h.message) + '</span><span class="date">' + esc(h.date) + '</span>' +
          '<button class="rollback" onclick="rollback(\\'' + h.hash + '\\')">rollback</button></li>';
      }).join('');
    }
    async function rollback(hash) {
      if (!confirm('Hard reset workspace to checkpoint ' + hash + '? This discards uncommitted changes.')) return;
      const res = await fetch('/api/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hypersabmemory': 'dashboard' },
        body: JSON.stringify({ hash: hash })
      });
      const data = await res.json();
      alert(data.ok ? 'Rolled back to ' + hash : 'Rollback failed (invalid hash or git error).');
      loadHistory();
    }
    function fmtDur(ms) {
      const m = Math.max(0, Math.floor(ms / 60000));
      if (m < 60) return m + 'm';
      const h = Math.floor(m / 60);
      if (h < 24) return h + 'h';
      return Math.floor(h / 24) + 'd';
    }
    async function loadSwarm() {
      const res = await fetch('/api/swarm');
      const data = await res.json();
      const locks = data.fileLocks || [];
      const broadcasts = data.broadcasts || [];
      document.getElementById('swarm-status').textContent = locks.length + ' locks · ' + broadcasts.length + ' broadcasts';
      const list = document.getElementById('swarm-log');
      if (locks.length === 0 && broadcasts.length === 0) {
        list.innerHTML = '<li class="empty">no locks held - no broadcasts</li>';
        return;
      }
      const lockRows = locks.map(function (l) {
        const left = new Date(l.expiresAt).getTime() - Date.now();
        return '<li><span class="cat">[lock]</span><span class="fact">' + esc(l.filePath) + '</span><span class="date">' + esc(l.sessionId) + ' · ' + fmtDur(left) + ' left</span></li>';
      });
      const bcastRows = broadcasts.slice(0, 8).map(function (b) {
        const age = Date.now() - new Date(b.createdAt).getTime();
        const msg = b.message.length > 80 ? b.message.slice(0, 77) + '…' : b.message;
        return '<li><span class="cat">[' + esc(b.category || 'note') + ']</span><span class="fact">' + esc(msg) + '</span><span class="date">' + fmtDur(age) + ' ago</span></li>';
      });
      list.innerHTML = lockRows.concat(bcastRows).join('');
    }
    loadData();
    loadContext();
    loadGraph();
    loadHistory();
    function provClass(outcome) {
      var o = String(outcome || 'unknown').toLowerCase();
      if (o === 'observed' || o === 'pass') return 'prov-observed';
      if (o === 'reported' || o === 'deferred') return 'prov-reported';
      if (o === 'fail' || o === 'blocked') return 'prov-fail';
      return 'prov-unknown';
    }
    function fmtMetricOrNa(v, suffix) {
      return (v === null || v === undefined) ? 'n/a' : esc(v) + (suffix || '');
    }
    function renderTraceTimeline(traceData, selectedShortId) {
      var heading = '<h3>Relay Trace Timeline</h3>';
      if (!traceData || !Array.isArray(traceData.traces)) {
        return heading + '<small>Trace history unavailable.</small>';
      }
      var statusNote = traceData.historyStatus === 'unavailable'
        ? '<span class="gap-badge">trace_history_unavailable</span>' + (traceData.historyReason ? '<small>' + esc(traceData.historyReason) + '</small>' : '')
        : '';
      if (traceData.traces.length === 0) {
        return heading + statusNote + '<small>No task traces recorded yet.</small>';
      }
      var chosen = selectedShortId
        ? traceData.traces.filter(function (t) { return t.shortId === selectedShortId; })
        : traceData.traces;
      if (selectedShortId && chosen.length === 0) {
        return heading + statusNote + '<small>No trace recorded for this task.</small>';
      }
      return heading + statusNote + chosen.map(function (t) {
        var meta = '<div class="trace-meta">' +
          '<code>' + esc(t.shortId) + '</code>' +
          '<span>' + esc(t.state) + '</span>' +
          '<span>r' + esc(t.revision) + '</span>' +
          '<span>owner: ' + esc(t.owner || 'unclaimed') + '</span>' +
          '</div>';
        var gaps = (t.gaps && t.gaps.length)
          ? '<div>' + t.gaps.map(function (g) { return '<span class="gap-badge">' + esc(g) + '</span>'; }).join('') + '</div>'
          : '';
        var attempts = (t.attempts && t.attempts.length)
          ? '<ol class="trace-list">' + t.attempts.map(function (ev) {
              var lineage = ev.parent ? esc(ev.parent) + ' → ' + esc(ev.actor) : esc(ev.actor);
              var ts = ev.at ? esc(new Date(ev.at).toLocaleTimeString()) : 'unknown time';
              return '<li class="trace-item">' +
                '<span class="prov-pill ' + provClass(ev.outcome) + '">' + esc(ev.outcome || 'unknown') + '</span> ' +
                '<strong>' + lineage + '</strong> · ' + esc(ev.action) +
                ' <small>r' + esc(ev.revision) + ' · ' + ts + '</small>' +
                '</li>';
            }).join('') + '</ol>'
          : '<p><small>No lifecycle or handoff attempts recorded for this task.</small></p>';
        var receipts = (t.proofReceipts && t.proofReceipts.length)
          ? t.proofReceipts.map(function (r) {
              var digests = r.sourceDigests && typeof r.sourceDigests === 'object' ? Object.keys(r.sourceDigests) : [];
              var est = r.estimated || {};
              var meas = r.measured || {};
              return '<div class="trace-receipt">' +
                '<span class="prov-pill ' + provClass(r.provenance) + '">' + esc(r.provenance || 'unknown') + '</span> ' +
                '<code>' + esc(r.host || 'unknown') + '/' + esc(r.surface || 'unknown') + '</code> · ' +
                'status: ' + esc(r.terminalStatus || 'unknown') + ' · coverage: ' + esc(r.coverage || 'unknown') +
                '<br><small>est. capsule: ' + fmtMetricOrNa(est.capsuleTokens, ' tok') +
                ' · est. avoided: ' + fmtMetricOrNa(est.coldReadTokensAvoided, ' tok') +
                ' · measured wall: ' + fmtMetricOrNa(meas.wallMs, ' ms') +
                ' · pins: ' + esc(digests.length) +
                (digests.length ? ' (' + esc(digests.slice(0, 4).join(', ')) + ')' : '') +
                '</small></div>';
            }).join('')
          : '';
        return '<div class="trace-task">' + meta + gaps + attempts + receipts + '</div>';
      }).join('');
    }
    var latestTraces = null;
    async function loadTraces() {
      var res = await fetch('/api/tasks/traces');
      latestTraces = await res.json();
      var picker = document.getElementById('relay-task');
      var selected = picker && picker.value ? picker.value : (latestTraces && latestTraces.traces && latestTraces.traces[0] ? latestTraces.traces[0].shortId : '');
      document.getElementById('relay-trace-timeline').innerHTML = renderTraceTimeline(latestTraces, selected);
    }
    function relay(t) {
      if (!t) return '<small>Start a task to see its handoffs here.</small>';
      const r = t.receipt;
      const metrics = [['Capsule tokens',r.capsuleTokens],['Est. tokens saved',r.estimatedColdReadTokensAvoided],
        ['Verified pins',r.verifiedPins],['Drift alerts',r.driftedPinsCaught],['Quarantined',r.deadEndsQuarantined],['Recovery ms',r.recoveryMs]];
      return '<p><span class="live">● LIVE</span> · '+esc(t.shortId)+' · '+esc(t.goal)+'</p>'+
        '<ol class="steps">'+t.relay.slice(-8).map(e => '<li>'+esc(e.agent)+' · '+esc(e.action)+
        '<br><small>r'+e.revision+' · '+esc(new Date(e.at).toLocaleTimeString())+'</small></li>').join('')+'</ol>'+
        t.alerts.map(a => '<p class="'+esc(a.status)+'">'+esc(a.status)+' · '+esc(a.path)+'</p>').join('')+
        t.quarantine.map(q => '<p class="'+esc(q.status)+'">'+(q.status==='ACTIVE'?'DO NOT RETRY':esc(q.status))+' · '+esc(q.hypothesis)+' · '+esc(q.reason)+'</p>').join('')+
        '<div class="metrics">'+metrics.map(m => '<div><strong>'+esc(m[1])+'</strong><small>'+m[0]+'</small></div>').join('')+'</div>';
    }
    async function loadTasks() {
      const res = await fetch('/api/tasks');
      const data = await res.json();
      const tasks = data.tasks || [];
      const picker = document.getElementById('relay-task');
      const previous = picker.value;
      picker.hidden = tasks.length < 2;
      picker.replaceChildren(...tasks.map(t => new Option(t.shortId+' · '+t.goal, t.shortId)));
      if (tasks.some(t => t.shortId === previous)) picker.value = previous;
      picker.onchange = () => {
        document.getElementById('relay-body').innerHTML = relay(tasks[picker.selectedIndex]);
        if (latestTraces) {
          var sel = tasks[picker.selectedIndex] ? tasks[picker.selectedIndex].shortId : '';
          document.getElementById('relay-trace-timeline').innerHTML = renderTraceTimeline(latestTraces, sel);
        }
      };
      picker.onchange();
      document.getElementById('tasks-status').textContent = (data.activeCount || 0) + ' active · ' + (data.totalCount || 0) + ' total';
      const list = document.getElementById('tasks-log');
      if (tasks.length === 0) {
        list.innerHTML = '<li class="empty">no tasks yet · run hypersabmemory task start</li>';
        return;
      }
      list.innerHTML = tasks.slice(0, 8).map(function (t) {
        const lease = t.owner ? (t.owner + ' (' + t.leaseStatus + ')') : t.leaseStatus;
        const stale = t.staleSources && t.staleSources.length ? ' · stale: ' + t.staleSources.join(', ') : '';
        return '<li><span class="cat">[' + esc(t.state) + ']</span><span class="fact">' + esc(t.shortId) + ' r' + t.revision + ' · ' + esc(t.goal) + (t.nextAction ? ' → ' + esc(t.nextAction) : '') + '</span><span class="date">' + esc(lease + stale) + '</span></li>';
      }).join('');
    }
    function renderRecoveryCard(r) {
      if (!r || !r.observed) return '<p class="empty">Recovery status unavailable.</p>';
      var obs = r.observed;
      var statusBadge = '<span class="prov-pill ' + (r.uncleanTerminationDetected || r.snapshotStatus === 'corrupt' ? 'prov-fail' : (r.recoveryStatus === 'complete' ? 'prov-pass' : 'prov-unknown')) + '">' +
        esc(r.recoveryStatus) + (r.uncleanTerminationDetected ? ' · unclean exit' : '') + (r.snapshotStatus === 'corrupt' ? ' · corrupt snapshot' : '') + '</span>';
      var warnHtml = (r.warnings && r.warnings.length)
        ? '<p class="rec-warn">' + r.warnings.map(function (w) { return '! ' + esc(w); }).join('<br>') + '</p>'
        : '';
      var objText = obs.objective ? esc(obs.objective) : '<span class="empty">unknown (not recorded)</span>';
      var nextHtml = (obs.nextActions && obs.nextActions.length)
        ? '<ul>' + obs.nextActions.map(function (n) { return '<li>→ ' + esc(n) + '</li>'; }).join('') + '</ul>'
        : '<p class="empty">unknown (not recorded)</p>';
      var blockerItems = (obs.blockers || []).concat(obs.openIssues || []);
      var blockerHtml = blockerItems.length
        ? '<ul>' + blockerItems.map(function (b) { return '<li class="rec-warn">' + esc(b) + '</li>'; }).join('') + '</ul>'
        : '<p class="empty">none recorded</p>';
      var fileHtml = (obs.relevantFiles && obs.relevantFiles.length)
        ? '<ul>' + obs.relevantFiles.slice(0, 6).map(function (f) {
            var stale = r.staleSources && r.staleSources.indexOf(f) >= 0;
            return '<li>' + esc(f) + (stale ? ' <span class="rec-warn">[stale]</span>' : '') + '</li>';
          }).join('') + '</ul>'
        : '<p class="empty">none observed</p>';
      var unknownNote = (r.unknown && r.unknown.length) ? 'unknown: ' + esc(r.unknown.join(', ')) : 'no missing fields';
      var policyNote = r.retainedPolicy && r.retainedPolicy.excluded
        ? 'Never stored: ' + esc(r.retainedPolicy.excluded.join(' · '))
        : '';
      return '<div class="trace-meta">' + statusBadge +
        (r.activeTaskShortId ? ' <code>' + esc(r.activeTaskShortId) + '</code>' : '') +
        (obs.owner ? ' <span>owner: ' + esc(obs.owner) + '</span>' : '') +
        '</div>' + warnHtml +
        '<div class="rec-grid">' +
        '<div class="rec-box"><h4>Active objective</h4><p>' + objText + '</p></div>' +
        '<div class="rec-box"><h4>Next action</h4>' + nextHtml + '</div>' +
        '<div class="rec-box"><h4>Blockers &amp; issues</h4>' + blockerHtml + '</div>' +
        '<div class="rec-box"><h4>Relevant files</h4>' + fileHtml + '</div>' +
        '</div>' +
        '<div class="rec-cmd">hypersabmemory recover --format handoff --write HANDOFF.md</div>' +
        '<p class="rec-meta">' + unknownNote + (policyNote ? '<br>' + policyNote : '') + '</p>';
    }
    async function loadRecovery() {
      var res = await fetch('/api/recovery');
      var data = await res.json();
      var badge = document.getElementById('recovery-status');
      if (badge) {
        badge.textContent = (data.recoveryStatus || 'unknown') + (data.uncleanTerminationDetected ? ' · unclean exit' : '') + (data.staleSources && data.staleSources.length ? ' · ' + data.staleSources.length + ' stale' : '');
      }
      var body = document.getElementById('recovery-body');
      if (body) body.innerHTML = renderRecoveryCard(data);
    }
    loadSwarm();
    loadTasks();
    loadTraces();
    loadRecovery();
    var pollTimer = null;
    var autoRefreshToggle = document.getElementById('auto-refresh-toggle');
    var refreshBtn = document.getElementById('refresh-now');
    function isAutoRefreshEnabled() {
      return Boolean(autoRefreshToggle && autoRefreshToggle.checked);
    }
    function refreshDashboard() {
      loadTasks();
      loadTraces();
      loadContext();
      loadSwarm();
      loadRecovery();
    }
    function pollIfVisible() {
      if (document.hidden || !isAutoRefreshEnabled()) return;
      refreshDashboard();
    }
    function syncPolling() {
      if (document.hidden || !isAutoRefreshEnabled()) {
        if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; }
        return;
      }
      if (pollTimer === null) {
        pollTimer = setInterval(pollIfVisible, 10000);
      }
    }
    if (refreshBtn) refreshBtn.addEventListener('click', refreshDashboard);
    if (autoRefreshToggle) autoRefreshToggle.addEventListener('change', syncPolling);
    document.addEventListener('visibilitychange', function () {
      syncPolling();
      if (!document.hidden && isAutoRefreshEnabled()) pollIfVisible();
    });
  </script>
</body>
</html>`);
      });

      this.server.listen(this.port, '127.0.0.1', () => {
        const addr = this.server?.address();
        const boundPort = typeof addr === 'object' && addr ? addr.port : this.port;
        this.boundPort = boundPort;
        console.log(`[HyperSABMemory :: Dashboard] Server running at http://127.0.0.1:${boundPort}`);
        resolve(boundPort);
      });
    });
  }

  /**
   * Stops the HTTP dashboard server.
   */
  public stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}