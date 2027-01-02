import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HyperSABMemoryMcpServer } from '../mcp/server.js';
import { RequestTrace, requests } from './requestTrace.js';
import { TemporalMemoryEngine } from '../memory/temporalMemory.js';
import { HybridSearchEngine } from '../memory/hybridSearch.js';
import { buildHandoffBrief } from '../cli/handoffCommand.js';
import { TokenCompressor } from './tokenCompressor.js';

const routes = ['query', 'memory', 'graph', 'idle', 'full', 'query_evidence', 'task_grounded_query', 'dashboard', 'list', 'list_ranked', 'handoff'];
const allowed = new Set(['route', 'query', 'taskId', 'expected']);
export async function inspectRequest(root: string, input: unknown, backend?: HyperSABMemoryMcpServer) {
  const invalid = () => new RequestTrace().finish('unsupported', 'INVALID_REQUEST', {});
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const args = input as Record<string, unknown>;
  if (Object.entries(args).some(([key, value]) => !allowed.has(key) || typeof value !== 'string' || value.length > 512)) return invalid();
  const { route, query = '', expected, taskId } = args as Record<string, string>;
  if (!routes.includes(route) || (!query.trim() && !['idle', 'full', 'handoff'].includes(route)) ||
      (route === 'task_grounded_query' && !taskId?.trim())) return invalid();
  if ('taskId' in args && route !== 'task_grounded_query') {
    return new RequestTrace().finish(route, 'INVALID_REQUEST', { reason: 'TASK_SCOPE_UNSUPPORTED',
      next: 'Remove taskId or choose task_grounded_query.' });
  }
  const trace = new RequestTrace(expected);
  return requests.run(trace, async () => {
    try {
      if (route === 'idle' && !existsSync(join(root, '.hypersabmemory'))) {
        trace.event('idle', { reason: 'NO_STORE' });
        return trace.finish(route, 'EMPTY', { estimatedTokens: 0, members: [], provenance: 'no_store', next: 'Initialize workspace memory first.' });
      }
      let text: string;
      let members: string[] = [];
      let outcome = 'SELECTED';
      let metadataChanged = false;
      if (route === 'list') {
        const engine = new TemporalMemoryEngine(root);
        trace.event('storage', { backend: engine.getStorageBackend() });
        const records = engine.query(query, 10);
        members = records.map(r => r.id);
        text = JSON.stringify(records);
      } else if (route === 'list_ranked') {
        const engine = new TemporalMemoryEngine(root);
        trace.event('storage', { backend: engine.getStorageBackend(), mode: 'ranked' });
        const records = new HybridSearchEngine(root, engine).searchRecords(query, 10);
        members = records.map(r => r.id);
        text = JSON.stringify(records);
      } else if (route === 'dashboard') {
        const hits = new HybridSearchEngine(root).search(query);
        members = hits.map(hit => hit.source === 'memory' ? hit.title.slice(hit.title.indexOf('] ') + 2) : 'graph:' + hit.title);
        trace.event('fusion', { results: hits.map(h => ({ source: h.source, score: h.score })) });
        text = JSON.stringify(hits);
      } else if (route === 'handoff') {
        text = await buildHandoffBrief(root, {});
      } else {
        const server = backend ?? new (await import('../mcp/server.js')).HyperSABMemoryMcpServer(root);
        const context = route === 'idle' || route === 'full';
        const method = context ? 'get_context' : ['memory', 'graph'].includes(route) ? 'query' : route;
        const call = await server.dispatchToolCall('hypersabmemory_' + method, {
          query, ...(taskId ? { taskId } : {}), ...(context ? { full: route === 'full' } : {}),
          ...(method === 'query' ? { source: route === 'query' ? 'all' : route } : {})
        });
        if (call.isError) return trace.finish(route, 'READ_FAILED', {});
        text = call.content[0].text;
        if (!context) {
          const data = JSON.parse(text);
          if (Array.isArray(data)) members = data.map(r => r.id);
          else {
            const evidence = data.evidence ?? [];
            members = (data.records ?? evidence).map((r: { id?: string; record?: { id: string } }) => r.id ?? r.record?.id).filter(Boolean);
            metadataChanged = data.records?.some((r: { evidenceState: string }) => ['modified','missing','unavailable'].includes(r.evidenceState)) ?? false;
            const verified = data.answerVerified ?? data.canAssert;
            const status = data.evidenceSummary?.groundedStatus ?? data.status;
            outcome = verified ? 'VERIFIED_ASSERTION' : status === 'STALE_EVIDENCE' ? 'STALE_EVIDENCE' :
              status === 'CONFLICTING_EVIDENCE' ? 'CONFLICT' : 'INSUFFICIENT_EVIDENCE';
            trace.event('current verification', { assertions: data.assertions?.length ?? 0,
              stale: data.staleSources?.length ?? 0, missing: data.staleSources?.filter((s: { status: string }) => s.status === 'missing').length ?? 0,
              excerpts: evidence.length, sourceMembers: evidence.slice(0, 10).map((r: { source?: { path: string }; record?: { id: string } }) =>
                r.source?.path ? trace.member('source:' + r.source.path) : r.record?.id ? trace.member(r.record.id) : null) });
          }
        }
      }
      if (!text || (outcome === 'SELECTED' && !members.length && !['full','idle','handoff'].includes(route))) {
        outcome = ['full','idle','handoff','graph','dashboard'].includes(route) ? 'EMPTY' : 'NO_LEXICAL_MATCH';
      }

      const rendered = ['idle','full','handoff'].includes(route);
      const delivered = rendered ? trace.rendered : members.map(id => trace.member(id));
      const target = expected && trace.member(expected);
      const provenance = !delivered ? 'unavailable' : route === 'handoff' ? 'projected_facts_only' :
        rendered ? 'complete_facts_only' : 'record_ids';
      return trace.finish(route, outcome, {
        estimatedTokens: TokenCompressor.estimateTokens(text), bytes: Buffer.byteLength(text),
        representation: route === 'list' || route === 'list_ranked' ? 'selected records JSON' : 'result body',
        provenance, members: delivered?.slice(0, 10) ?? [], omittedMembers: Math.max(0, (delivered?.length ?? 0) - 10),
        target: expected ? (target && delivered?.includes(target) ? 'DELIVERED' : 'NOT_CONFIRMED') : undefined,
        next: metadataChanged ? 'Review changed historical references separately from current assertions.' :
          outcome === 'STALE_EVIDENCE' || outcome === 'CONFLICT' ? 'Review current sources and task revision.' :
          outcome === 'SELECTED' || outcome === 'VERIFIED_ASSERTION' ? 'Check applicability before acting.' : 'Check the task and try an exact identifier.'
      });
    } catch { return trace.finish(route, 'READ_FAILED', {}); }
  });
}
