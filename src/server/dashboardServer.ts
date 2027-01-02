import { dashboardPage } from './dashboardPage.js';
import { evaluateMemoryEvidence } from '../harness/memoryEvidence.js';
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
const MAX_DASHBOARD_FILE_CHECKS = 16;
const TASK_SNAPSHOT_TTL_MS = 2500;

export interface DashboardFileCheck {
  pathIndex: number;
  status: 'current' | 'modified' | 'missing' | 'unavailable';
}

function buildMemoryFileChecks(
  rawPaths: string[],
  displayPaths: string[],
  evidenceRefs: ReadonlyArray<{ path: string }> | undefined,
  evidenceSources: ReadonlyArray<{ path: string; status: 'current' | 'modified' | 'missing' | 'unavailable' }> | undefined
): { fileChecks?: DashboardFileCheck[]; checksTruncated?: boolean } {
  if (!evidenceSources || evidenceSources.length === 0) return {};
  const redactedCounts = new Map<string, number>();
  for (const dp of displayPaths) {
    redactedCounts.set(dp, (redactedCounts.get(dp) ?? 0) + 1);
  }
  const rawIndex = new Map<string, number>();
  for (let i = 0; i < rawPaths.length; i += 1) {
    if (!rawIndex.has(rawPaths[i])) rawIndex.set(rawPaths[i], i);
  }
  const indexStatus = new Map<number, DashboardFileCheck['status']>();
  const ambiguousIndices = new Set<number>();
  let checksTruncated = false;

  for (let i = 0; i < evidenceSources.length; i += 1) {
    const src = evidenceSources[i];
    const refPath = evidenceRefs?.[i]?.path;
    const idx = (refPath !== undefined ? rawIndex.get(refPath) : undefined) ?? rawIndex.get(src.path);
    if (idx === undefined) {
      checksTruncated = true;
      continue;
    }
    const label = displayPaths[idx];
    if (label === undefined || (redactedCounts.get(label) ?? 0) !== 1) {
      // Never equate two distinct files whose redacted display labels collide.
      ambiguousIndices.add(idx);
      checksTruncated = true;
      continue;
    }
    if (ambiguousIndices.has(idx)) {
      checksTruncated = true;
      continue;
    }
    if (indexStatus.has(idx)) {
      if (indexStatus.get(idx) !== src.status) {
        indexStatus.delete(idx);
        ambiguousIndices.add(idx);
      }
      checksTruncated = true;
      continue;
    }
    if (indexStatus.size >= MAX_DASHBOARD_FILE_CHECKS) {
      checksTruncated = true;
      continue;
    }
    indexStatus.set(idx, src.status);
  }

  const fileChecks: DashboardFileCheck[] = Array.from(
    indexStatus.entries(),
    ([pathIndex, status]) => ({ pathIndex, status })
  );
  return {
    fileChecks,
    ...(checksTruncated ? { checksTruncated: true } : {})
  };
}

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
  unavailable?: boolean;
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

  private getTaskWorkflowSnapshot(offset = 0): DashboardTaskSnapshot {
    const cacheKey = this.getTaskFileCacheKey() + '/' + offset;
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
      const tasks: DashboardTaskEntry[] = all.slice(offset, offset + MAX_DASHBOARD_TASKS).map((task) => {
        const projection = projectTask(task);
        const ctx = restoreTaskContext(this.workspaceDir, task, { includeDiff: false });
        const staleSources = [...new Set(
          [...ctx.sources, ...ctx.evidence]
            .filter((s) => s.classification !== 'SUPERSEDED' && s.status !== 'current' && !path.isAbsolute(s.path))
            .map((s) => s.path)
        )];
        const safeNextAction = staleSources.length > 0
          ? `Re-read changed file(s): ${staleSources.slice(0, 2).join(', ')}`
          : (projection.active.nextAction ? truncateText(redactSessionText(projection.active.nextAction, 240), 140) : '');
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
      payload = { unavailable: true, activeCount: 0, totalCount: 0, truncated: false, tasks: [] };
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

        const offset = Math.max(0, Math.trunc(Number(url.searchParams.get('offset'))) || 0);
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
          if (url.pathname === '/api/inspect' && req.method === 'POST') {
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Type', 'application/json');
            try {
              if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) throw new Error();
              const chunks: Buffer[] = [];
              let size = 0;
              for await (const chunk of req) {
                size += chunk.length;
                if (size > 4096) throw new Error();
                chunks.push(chunk);
              }
              const { inspectRequest } = await import('../harness/inspectRequest.js');
              const report = await inspectRequest(this.workspaceDir, JSON.parse(Buffer.concat(chunks).toString()));
              if (report.outcome === 'INVALID_REQUEST') res.statusCode = 400;
              res.end(JSON.stringify(report));
            } catch { res.statusCode = 400; res.end('{"outcome":"INVALID_REQUEST"}'); }
            return;
          }
          if (url.pathname === '/api/memories' || url.pathname === '/api/diff') {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            if (!this.isAllowedLocalHost(req.headers.host) || req.method !== 'GET') {
              res.statusCode = req.method !== 'GET' ? 405 : 403;
              return res.end(JSON.stringify({ ok: false }));
            }
            if (url.pathname === '/api/diff') {
              const hash = url.searchParams.get('hash') ?? '';
              const diff = /^[0-9a-f]{4,40}$/i.test(hash) ? await this.autoCommit.getDiffBetween(hash) : null;
              if (!diff) res.statusCode = 400;
              return res.end(JSON.stringify(diff ?? { ok: false }));
            }
            const query = (url.searchParams.get('q') ?? '').trim().toLowerCase();
            const category = url.searchParams.get('category');
            const state = url.searchParams.get('state');
            const includeArchived = url.searchParams.get('includeArchived') === '1' || state === 'archived';
            const all = this.memory.getAll().filter(r => !r.status || r.status === 'active' || r.status === 'superseded' || (includeArchived && r.status === 'archived'));
            const matching = all.filter(r => (!category || r.category === category) &&
              (!state || (r.status ?? 'active') === state) &&
              (!query || [r.content, ...r.artifacts ?? [], ...r.tags ?? []].some(v => v.toLowerCase().includes(query))));
            const records = matching.reverse().slice(offset, offset + 24).map(r => {
              const rawPaths = [...new Set([...(r.artifacts ?? []), ...(r.evidence ?? []).map(e => e.path)])];
              const paths = rawPaths.map(p => redactSessionText(p, 500));
              const assessment = evaluateMemoryEvidence(this.workspaceDir, r);
              const detail = buildMemoryFileChecks(rawPaths, paths, r.evidence, assessment.evidenceSources);
              return {
                id: r.id, tag: r.category, timestamp: r.timestamp, state: r.status ?? 'active',
                text: redactSessionText(r.content, 4000),
                paths,
                tags: (r.tags ?? []).map(t => redactSessionText(t, 100)),
                freshness: assessment.evidenceState,
                ...(r.archivedReason ? { archivedReason: redactSessionText(r.archivedReason, 200) } : {}),
                ...detail
              };
            });
            return res.end(JSON.stringify({
              records,
              total: matching.length,
              categories: [...new Set(all.map(r => r.category))].sort(),
              storageBackend: this.memory.getStorageBackend()
            }));
          }

          // Endpoint: /api/status
          if (url.pathname === '/api/status') {
            const mem = this.memory.getDashboardSnapshot(24);
            const payload = JSON.stringify({
              status: 'online',
              workspace: this.workspaceDir,
              storageBackend: this.memory.getStorageBackend(),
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
          res.end(JSON.stringify(this.getTaskWorkflowSnapshot(offset)));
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
          try {
            const { fileLocks, broadcasts } = this.swarm.sync();
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ fileLocks, broadcasts }));
          } catch {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: 'Swarm state unavailable. Preserve the state file and inspect it before retrying.' }));
          }
          return;
        }

        // Endpoint: POST /api/rollback (guarded; bound to 127.0.0.1 only)
        if (url.pathname === '/api/rollback' && req.method === 'POST') {
          const body = await this.readBody(req);
          try {
            const parsed = JSON.parse(body || '{}') as { hash?: string };
            const ok = parsed.hash ? await this.autoCommit.rollback(parsed.hash) : false;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify(
                ok
                  ? { ok: true }
                  : {
                      ok: false,
                      error: parsed.hash
                        ? 'Rollback rejected or failed. Check the target, active Git operations, ignored path collisions and safety checkpoint before retrying.'
                        : 'Missing rollback target hash.'
                    }
              )
            );
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Invalid request body' }));
          }
          return;
        }

        // Endpoint: / (HTML Dashboard)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(dashboardPage);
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