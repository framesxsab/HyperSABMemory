/**
 * HyperSABMemory — Model Context Protocol (MCP) Server
 * Exposes the HyperSABMemory context harness and temporal memory tools to AI coding agents via MCP standard.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';

import {
  MEMORY_LOG_HISTORICAL_NOTICE,
  MEMORY_LOG_OMITTED_NOTICE,
  MEMORY_LOG_UNSAFE_NOTICE,
  TemporalMemoryEngine,
  sanitizeWorkspaceMarkdownSource
} from '../memory/temporalMemory.js';
import { readSafeWorkspaceSource } from '../harness/safeWorkspaceSource.js';
import { StructuralGraphEngine } from '../memory/structuralGraph.js';
import { HybridSearchEngine, HybridSearchResult, tokenizeSearchQuery } from '../memory/hybridSearch.js';
import { SwarmMeshEngine } from '../memory/swarmMesh.js';
import { TaskLedger } from '../memory/taskLedger.js';
import {
  constantTimeTokenMatch,
  createCodexAdapter,
  LIFECYCLE_MCP_TOOL_NAME,
  readHostChannelSecret,
  RelayLifecycleEngine,
  type HandleEventOptions,
  type Outcome,
  type RelayEventInput,
  type SessionBinding
} from '../hooks/relayLifecycle.js';
import { appendPersistedTaskTrace, buildProofReceipt } from '../harness/relay.js';
import { captureTaskSourceContents, createTaskSourceContentInspector, inspectTaskSourceContents, type TaskSource, type TaskSourceContentInspection } from '../harness/taskSources.js';
import { evaluateMemoryEvidence } from '../harness/memoryEvidence.js';
import { extractNonBoilerplateRationale } from '../harness/experiencePromotion.js';
import {
  distinctiveCodeIdentifiers,
  excerptFor,
  isDocOrDecisionQuery,
  lexicalSupportBreakdown,
  searchGrounded,
  sourceContainsIdentifier,
  sourceKey
} from '../memory/groundedSearch.js';
import { TASK_TOOLS, TASK_LIST_RESOURCE, executeTaskTool, listActiveTasks } from './taskTools.js';
import { MemoryEvidenceRef, MemoryRecord, MemoryStoreIntegrityError, StructuredMemory } from '../memory/sqliteStore.js';
import { ContextHarness } from '../harness/contextHarness.js';
import { AutoCommitEngine } from '../hooks/autoCommit.js';
import { UniversalAdaptersEngine } from '../harness/universalAdapters.js';
import { getPackageVersion } from '../version.js';
import { canonicalPath, isPathContained, sameCanonicalPath } from '../harness/gitWorktree.js';
import * as fs from 'fs';
import * as path from 'path';

export type QuerySource = 'memory' | 'graph' | 'all';

export type EvidenceClassification =
  | 'verified_answer'
  | 'unverified_source_evidence'
  | 'weak_lexical_candidates'
  | 'memory_only_no_source_evidence'
  | 'stale_evidence'
  | 'conflicting_evidence'
  | 'insufficient_evidence';

export interface ClassifyQueryEvidenceInput {
  groundedStatus: string;
  canAssert: boolean;
  assertionsCount: number;
  recordsCount: number;
  groundedSourceExcerpts: number;
  weakCandidateExcerpts: number;
  staleSourcesCount: number;
  implementationCodeCount: number;
}

/** Classifies bounded MCP query responses cleanly without breaking legacy status fields. */
export function classifyQueryEvidence(input: ClassifyQueryEvidenceInput): EvidenceClassification {
  if (input.groundedStatus === 'CONFLICTING_EVIDENCE') return 'conflicting_evidence';
  if (input.canAssert || input.assertionsCount > 0) return 'verified_answer';
  if (input.groundedStatus === 'STALE_EVIDENCE' && input.groundedSourceExcerpts === 0) return 'stale_evidence';
  if (input.groundedSourceExcerpts > 0 || input.implementationCodeCount > 0) return 'unverified_source_evidence';
  if (input.weakCandidateExcerpts > 0) return 'weak_lexical_candidates';
  if (input.recordsCount > 0) return 'memory_only_no_source_evidence';
  if (input.staleSourcesCount > 0) return 'stale_evidence';
  return 'insufficient_evidence';
}

/**
 * Maps structural knowledge graph hits onto synthetic MemoryRecord shape so the MCP
 * query response stays MemoryRecord-compatible. Response-only: never persisted.
 */
export function mapGraphHitsToRecords(hits: HybridSearchResult[]): MemoryRecord[] {
  return hits
    .filter((hit) => hit.source === 'graph')
    .map((hit) => {
      const idx = hit.title.indexOf('] ');
      const name = idx >= 0 ? hit.title.slice(idx + 2) : hit.title;
      return {
        id: `graph_${name}`,
        category: 'symbol' as const,
        content: hit.snippet,
        timestamp: new Date().toISOString(),
        status: 'active' as const
      };
    });
}

/**
 * Shared query pipeline: memory leg first (byte-identical ranking to the
 * pre-source-field behavior), then graph synthetics filling remaining slots.
 */
export function selectQueryRecords(
  hybrid: HybridSearchEngine,
  query: string,
  limit: number,
  source: QuerySource
): MemoryRecord[] {
  if (source === 'graph') {
    return mapGraphHitsToRecords(hybrid.searchGraph(query, limit));
  }

  const memoryLeg = hybrid.searchRecords(query, limit);
  if (source === 'memory') return memoryLeg;

  const remaining = Math.max(0, limit - memoryLeg.length);
  if (remaining === 0) return memoryLeg;
  const graphLeg = mapGraphHitsToRecords(hybrid.searchGraph(query, limit));
  return [...memoryLeg, ...graphLeg.slice(0, remaining)];
}

export interface ParsedRememberArgs {
  category: MemoryRecord['category'];
  content: string;
  tags: string[];
  structured?: StructuredMemory;
}

/**
 * Extracts hypersabmemory_remember tool args; structured is undefined when none
 * of the four optional dimensions are present so plain remembers stay back-compat.
 */
export function parseRememberArgs(args: Record<string, unknown> | undefined): ParsedRememberArgs {
  const category = ((args?.category as string) || 'general') as MemoryRecord['category'];
  const content = (args?.content as string) || '';
  const tags = Array.isArray(args?.tags) ? [...(args.tags as string[])] : [];
  const intent = args?.intent as string | undefined;
  const rawArtifacts = args?.artifacts as string[] | undefined;
  const artifacts = Array.isArray(rawArtifacts) ? [...rawArtifacts] : rawArtifacts;
  const rawEvidence = args?.evidence as MemoryEvidenceRef[] | undefined;
  const evidence = Array.isArray(rawEvidence)
    ? rawEvidence.map(ref => (ref && typeof ref === 'object' && !Array.isArray(ref) ? { ...ref } : ref)) as MemoryEvidenceRef[]
    : rawEvidence;
  const rawSupersedesIds = args?.supersedesIds as string[] | undefined;
  const supersedesIds = Array.isArray(rawSupersedesIds) ? [...rawSupersedesIds] : rawSupersedesIds;
  const invalidationReason = args?.invalidationReason as string | undefined;
  const errorsAndFixes = args?.errorsAndFixes as string | undefined;
  const nextSteps = args?.nextSteps as string | undefined;
  const hasStructured = Boolean(
    intent ||
      (artifacts && artifacts.length > 0) ||
      evidence !== undefined ||
      supersedesIds !== undefined ||
      invalidationReason ||
      errorsAndFixes ||
      nextSteps
  );
  return {
    category,
    content,
    tags,
    structured: hasStructured
      ? { intent, artifacts, evidence, supersedesIds, invalidationReason, errorsAndFixes, nextSteps }
      : undefined
  };
}

/**
 * Contains activeFile inside the workspace: escaping paths (../, absolute outside,
 * or symlinks escaping workspaceDir) resolve to undefined instead of a readable file.
 */
export function resolveActiveFilePath(workspaceDir: string, activeFile: string): string | undefined {
  if (!activeFile || activeFile.includes('\0')) return undefined;
  const base = path.resolve(workspaceDir);
  const resolved = path.resolve(base, activeFile);
  if (!isPathContained(base, resolved) || resolved === base) return undefined;

  let rootReal: string;
  try {
    rootReal = canonicalPath(base);
    if (!fs.statSync(rootReal).isDirectory()) return undefined;
  } catch {
    return undefined;
  }

  try {
    fs.lstatSync(resolved);
    const targetReal = canonicalPath(resolved);
    if (!isPathContained(rootReal, targetReal) || sameCanonicalPath(rootReal, targetReal)) {
      return undefined;
    }
    return resolved;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

export class HyperSABMemoryMcpServer {
  private server: Server;
  private memory: TemporalMemoryEngine;
  private harness: ContextHarness;
  private autoCommit: AutoCommitEngine;
  private graph: StructuralGraphEngine;
  private hybridSearch: HybridSearchEngine;
  private swarm: SwarmMeshEngine;
  private tasks: TaskLedger;
  public readonly lifecycle: RelayLifecycleEngine;
  private workspaceDir: string;
  private privateStateRoot?: string;

  constructor(workspaceDir: string = process.cwd(), options: { privateStateRoot?: string } = {}) {
    this.workspaceDir = workspaceDir;
    this.privateStateRoot = options.privateStateRoot;
    // Validate workspace existence first so non-existent paths fail closed before mkdirSync side effects.
    this.tasks = new TaskLedger(workspaceDir);
    this.memory = new TemporalMemoryEngine(workspaceDir);
    this.harness = new ContextHarness(1500);
    this.autoCommit = new AutoCommitEngine({
      workspaceDir
    });
    this.graph = new StructuralGraphEngine(workspaceDir);
    this.hybridSearch = new HybridSearchEngine(workspaceDir, this.memory, this.graph);
    this.swarm = new SwarmMeshEngine(workspaceDir);
    // Warm in-process lifecycle engine bound to TaskLedger, persistent rejections/compaction,
    // real persisted trace history, and opt-in WAL write fencing (gated by HSM_EXPERIMENTAL_WRITE_FENCING=1).
    this.lifecycle = new RelayLifecycleEngine({
      ledgerProvider: (dir) => new TaskLedger(dir),
      privateStateRoot: this.privateStateRoot,
      persistRejections: true,
      traceWriter: appendPersistedTaskTrace
    });

    this.server = new Server(
      {
        name: 'hypersabmemory-mcp',
        version: getPackageVersion()
      },
      {
        capabilities: {
          tools: {},
          resources: {}
        }
      }
    );

    this.setupHandlers();
  }

  private setupHandlers(): void {
    // List available MCP tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'hypersabmemory_get_context',
            description: 'Idle turns return only a precise query match or empty text. Request full for the complete context header.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Specific phrase or file name for idle context' },
                full: { type: 'boolean', description: 'Explicitly request the workspace header' },
                activeFile: { type: 'string', description: 'Currently focused file path' },
                cursorLine: { type: 'number', description: 'Cursor line position' }
              }
            }
          },
          {
            name: 'hypersabmemory_remember',
            description: 'Save a persistent architectural memory or key decision into the temporal memory store. Optional structured dimensions: intent (why it happened), artifacts (files/modules involved), errorsAndFixes (what broke and the fix), nextSteps (what remains open).',
            inputSchema: {
              type: 'object',
              properties: {
                category: {
                  type: 'string',
                  enum: ['architecture', 'decision', 'bug', 'symbol', 'general'],
                  description: 'Memory category'
                },
                content: { type: 'string', description: 'Insight or decision content' },
                tags: { type: 'array', items: { type: 'string' }, description: 'Searchable tags' },
                intent: { type: 'string', description: 'Why the work/decision happened' },
                artifacts: { type: 'array', items: { type: 'string' }, description: 'Files/modules involved' },
                evidence: {
                  type: 'array',
                  description: 'Optional immutable creation-time file evidence references pinned when the memory is recorded',
                  items: {
                    type: 'object',
                    properties: {
                      path: { type: 'string', description: 'Workspace-relative file path' },
                      sha256: { type: 'string', description: '64-char hex SHA-256 captured at memory creation time (or empty string if unreadable)' },
                      capturedAt: { type: 'string', description: 'ISO-8601 capture timestamp' },
                      sourceKind: {
                        type: 'string',
                        enum: ['task_source', 'task_evidence', 'workspace_capture', 'caller_pinned'],
                        description: 'Origin of the evidence capture'
                      }
                    },
                    required: ['path', 'sha256', 'capturedAt']
                  }
                },
                supersedesIds: { type: 'array', items: { type: 'string' }, description: 'Optional prior active memory IDs explicitly replaced by this memory' },
                invalidationReason: { type: 'string', description: 'Optional reason recorded in invalidation history for replaced memory IDs' },
                errorsAndFixes: { type: 'string', description: 'What broke and how it was fixed' },
                nextSteps: { type: 'string', description: 'What remains open' }
              },
              required: ['category', 'content']
            }
          },
          {
            name: 'hypersabmemory_checkpoint',
            description: 'Trigger an immediate hyperfrequent git checkpoint commit.',
            inputSchema: {
              type: 'object',
              properties: {
                reason: { type: 'string', description: 'Reason or summary of changes checkpointed' }
              }
            }
          },
          {
            name: 'hypersabmemory_query',
            description: 'Search the persistent temporal memory store for relevant decisions or symbols.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search terms' },
                limit: { type: 'number', description: 'Max results (default 10)' },
                source: {
                  type: 'string',
                  enum: ['memory', 'graph', 'all'],
                  description: 'Which result legs to include (default all: memories first, then graph symbols)'
                }
              },
              required: ['query']
            }
          },
          {
            name: 'hypersabmemory_query_evidence',
            description: 'Retrieve bounded active memory records and hash-checked excerpts from their referenced files for a project question. Recorded memory is not proof; assertions appear only for existing deterministic verification rules. Other relationships and conclusions remain unverified.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', minLength: 1 },
                limit: { type: 'integer', minimum: 1, maximum: 5 }
              },
              required: ['query'],
              additionalProperties: false
            }
          },
          {
            name: 'hypersabmemory_forget',
            description: 'Invalidate a memory by id (merge/forget). Forgotten facts drop out of Context Block.',
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'string', description: 'Memory record id' }
              },
              required: ['id']
            }
          },
          {
            name: 'hypersabmemory_context_block',
            description: 'Return the authoritative token-packed Context Block of dated active facts for the context harness header.',
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'hypersabmemory_inject_adapters',
            description: 'Ingest native IDE rule files and safely inject HyperSABMemory plus a non-authoritative point-in-time Context Block snapshot (preserves Git-tracked instruction files by default).',
            inputSchema: {
              type: 'object',
              properties: {
                injectTracked: { type: 'boolean', description: 'Set true to opt in to updating Git-tracked instruction files' }
              }
            }
          },
          {
            name: 'hypersabmemory_broadcast',
            description: 'Broadcast a fact or finding to the shared swarm mesh so parallel subagents stop duplicating work.',
            inputSchema: {
              type: 'object',
              properties: {
                message: { type: 'string', description: 'The finding or fact to share' },
                category: { type: 'string', description: 'Optional category tag' }
              },
              required: ['message']
            }
          },
          {
            name: 'hypersabmemory_claim_task',
            description: 'Acquire or release an exclusive lock on a file so concurrent agents do not edit it simultaneously.',
            inputSchema: {
              type: 'object',
              properties: {
                filePath: { type: 'string', description: 'File path relative to workspace' },
                action: { type: 'string', enum: ['acquire', 'release'], description: 'acquire (default) or release the lock' },
                ttlMinutes: { type: 'number', description: 'Lock lifetime in minutes (default 10)' }
              },
              required: ['filePath']
            }
          },
          {
            name: 'hypersabmemory_sync_swarm',
            description: 'Return active swarm state: live file locks, recent broadcasts, and this caller session id.',
            inputSchema: {
              type: 'object',
              properties: {
                sessionId: { type: 'string', description: 'Optional explicit caller session id' }
              }
            }
          },
          {
            name: LIFECYCLE_MCP_TOOL_NAME,
            description: 'Warm local host lifecycle hook receiver (Codex mcp_tool contract).',
            inputSchema: {
              type: 'object',
              properties: {
                channelId: { type: 'string' },
                channelToken: { type: 'string' },
                overrideToken: { type: 'string' },
                taskId: { type: 'string' },
                event: { type: 'object' }
              },
              required: ['event']
            }
          },
          ...TASK_TOOLS
        ]
      };
    });

    // Handle tool execution
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        const taskResult = executeTaskTool(this.workspaceDir, this.tasks, name, args);
        if (taskResult) {
          if (
            !taskResult.isError &&
            (name === 'hypersabmemory_task_create' || name === 'hypersabmemory_task_claim' || name === 'hypersabmemory_task_checkpoint')
          ) {
            const sc = taskResult.structuredContent as { taskId?: unknown; revision?: unknown; owner?: unknown; state?: unknown };
            if (typeof sc.taskId === 'string' && typeof sc.revision === 'number') {
              try {
                const actor = typeof args?.agentId === 'string' && args.agentId.trim()
                  ? args.agentId.trim()
                  : (typeof sc.owner === 'string' ? sc.owner : 'mcp-agent');
                const action = name.replace('hypersabmemory_', '');
                const outcome = sc.state === 'reported_complete' ? 'reported' : 'observed';
                const receipt = buildProofReceipt({
                  taskId: sc.taskId,
                  revision: sc.revision,
                  actor,
                  host: 'mcp',
                  surface: 'mcp-stdio',
                  provenance: outcome === 'reported' ? 'reported' : 'observed',
                  eventIds: [],
                  sourceDigests: {},
                  terminalStatus: 'unknown',
                  coverage: 'complete',
                  estimated: { capsuleTokens: 0, coldReadTokensAvoided: 0 }
                });
                appendPersistedTaskTrace(this.workspaceDir, {
                  schemaVersion: 1,
                  taskId: sc.taskId,
                  revision: sc.revision,
                  actor,
                  parentActor: null,
                  action,
                  outcome,
                  at: new Date().toISOString(),
                  proofReceipt: receipt
                });
              } catch {
                // Best-effort trace recording must not break task mutations
              }
            }
          }
          return taskResult;
        }

        if (name === LIFECYCLE_MCP_TOOL_NAME) {
          const channelId = typeof args?.channelId === 'string' && args.channelId.trim()
            ? args.channelId.trim()
            : 'default';
          const providedToken = typeof args?.channelToken === 'string' ? args.channelToken.trim() : undefined;
          const providedOverride = typeof args?.overrideToken === 'string' ? args.overrideToken.trim() : undefined;
          const storedSecret = readHostChannelSecret(this.workspaceDir, channelId, this.privateStateRoot);
          // Gate ALL lifecycle state mutations (bindSession, dedup, rejections, snapshots, traces)
          // on constant-time verification of the non-model-visible channel secret.
          // Without a valid channelToken, this tool is strictly an advisory no-op.
          if (!constantTimeTokenMatch(storedSecret ?? undefined, providedToken)) {
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({ advisory: true, trusted: false, outcome: 'no-op' })
              }]
            };
          }
          const payload = args?.event && typeof args.event === 'object' && !Array.isArray(args.event)
            ? (args.event as Record<string, unknown>)
            : {};
          const requestedTaskId = typeof args?.taskId === 'string' && args.taskId.trim()
            ? args.taskId.trim()
            : (typeof payload.taskId === 'string' && payload.taskId.trim() ? payload.taskId.trim() : undefined);
          let resolvedTaskId = requestedTaskId;
          if (!resolvedTaskId) {
            try {
              const active = this.tasks.list().filter((t) => t.state !== 'reported_complete');
              if (active.length === 1) resolvedTaskId = active[0].id;
            } catch {
              // Leave unresolved if ledger unavailable
            }
          }
          const binding: SessionBinding = {
            workspaceDir: this.workspaceDir,
            canonicalRoot: this.workspaceDir,
            sessionId: channelId,
            actor: 'codex-host',
            ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
            trust: 'host_isolated',
            channelToken: storedSecret!
          };
          this.lifecycle.bindSession(binding);
          const adapter = createCodexAdapter();
          const decoded = adapter.decode(payload, binding);
          if (!decoded) {
            return { content: [{ type: 'text', text: '{}' }] };
          }
          const outcome = this.handleAuthenticatedHostEvent(decoded, {
            channelToken: providedToken!,
            ...(providedOverride ? { overrideToken: providedOverride } : {})
          });
          const encoded = adapter.encode(outcome, decoded.kind);
          return { content: [{ type: 'text', text: JSON.stringify(encoded) }] };
        }

        if (name === 'hypersabmemory_get_context') {
          const activeFile = (args?.activeFile as string) || '';
          const cursorLine = (args?.cursorLine as number) || 1;
          if (!activeFile && args?.full !== true &&
              !this.tasks.list().some(task => task.state !== 'reported_complete')) {
            const query = typeof args?.query === 'string' ? args.query.trim() : '';
            const specific = query.length <= 200 && new Set(tokenizeSearchQuery(query)).size >= 2;
            // Validate persisted state even on an empty query so corruption still fails closed.
            const records = TemporalMemoryEngine.hasStoreArtifacts(this.workspaceDir) ? this.memory.getActive() : [];
            const phrase = query.toLowerCase();
            const matches = specific ? records.filter(record => record.content.toLowerCase().includes(phrase)) : [];
            const text = matches.length === 1 && matches[0].content.length <= 400 ? matches[0].content : '';
            return { content: [{ type: 'text', text }] };
          }

          let activeFileContent: string | undefined;
          if (activeFile) {
            const safeActiveFile = readSafeWorkspaceSource(this.workspaceDir, activeFile, { allowAbsolute: true });
            if (safeActiveFile.status === 'ok') {
              activeFileContent = safeActiveFile.safeText.split('\n').slice(0, 200).join('\n');
            } else {
              activeFileContent = undefined;
            }
          }

          const snapshot = await this.autoCommit.getSnapshot();
          const memSnapshot = this.memory.getContextSnapshot();
          const header = this.harness.generateHeader({
            workspaceName: path.basename(this.workspaceDir),
            activeFile: activeFile || undefined,
            cursorLine,
            gitBranch: snapshot.gitBranch,
            lastCommitHash: snapshot.lastCommitHash,
            lastCommitTime: snapshot.lastCommitTime,
            modifiedFiles: snapshot.modifiedFiles,
            recentDiff: snapshot.recentDiff,
            memorySummary: memSnapshot.summary,
            contextBlock: memSnapshot.contextBlock,
            structuralGraphSummary: this.graph.getGraphSummary(),
            activeFileContent
          });
          return { content: [{ type: 'text', text: header }] };
        }

        if (name === 'hypersabmemory_remember') {
          const parsed = parseRememberArgs(args as Record<string, unknown> | undefined);
          const record = this.memory.remember(parsed.category, parsed.content, parsed.tags, parsed.structured);
          const replacedSuffix = record.supersedesIds?.length
            ? ` (supersedes: ${record.supersedesIds.join(', ')})`
            : '';
          return { content: [{ type: 'text', text: `Saved memory ID [${record.id}]${replacedSuffix}: ${record.content}` }] };
        }

        if (name === 'hypersabmemory_checkpoint') {
          const reason = (args?.reason as string) || 'Manual MCP Checkpoint';
          const result = await this.autoCommit.createCheckpoint(reason);
          return {
            content: [{ 
              type: 'text', 
              text: result.committed ? `Checkpoint created: ${result.hash}` : 'No uncommitted changes to checkpoint.' 
            }]
          };
        }

        if (name === 'hypersabmemory_query') {
          const query = (args?.query as string) || '';
          const limit = Number.isFinite(args?.limit) ? (args?.limit as number) : 10;
          const source = (args?.source as QuerySource) || 'all';
          const results = selectQueryRecords(this.hybridSearch, query, limit, source);
          return { content: [{ type: 'text', text: JSON.stringify(results, null, 2) }] };
        }

        if (name === 'hypersabmemory_query_evidence') {
          const query = typeof args?.query === 'string' ? args.query.trim() : '';
          if (!query) throw new Error('query must be a non-empty string');
          const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args?.limit as number, 1), 5) : 5;
          const allRanked = this.hybridSearch.searchRecordsWithScores(query, 50);
          const ranked = allRanked.slice(0, 20);
          const sharedParentRealCache = new Map<string, string>();
          const inspectEvidence = createTaskSourceContentInspector(this.workspaceDir, undefined, sharedParentRealCache);
          const records = ranked.slice(0, limit).map(({ record, score }) => {
            const assessment = evaluateMemoryEvidence(this.workspaceDir, record, inspectEvidence);
            const recordArtifacts = [
              ...new Set([
                ...(record.artifacts ?? []),
                ...((record.evidence ?? []).map(ref => ref.path))
              ])
            ].slice(0, 5);
            const replacedIds = record.supersedesIds ?? (record.supersedes ? [record.supersedes] : undefined);
            const rationale = extractNonBoilerplateRationale(record.intent, record.content);
            const guidance = record.errorsAndFixes?.trim();
            return {
              id: record.id,
              category: record.category,
              statement: record.content.slice(0, 320),
              timestamp: record.timestamp,
              artifacts: recordArtifacts,
              ...(replacedIds?.length ? { supersedesIds: replacedIds } : {}),
              ...(rationale ? { rationale } : {}),
              ...(guidance && !record.content.includes(guidance) ? { guidance } : {}),
              rankScore: score,
              attribution: 'recorded_memory',
              evidenceOrigin: assessment.evidenceOrigin,
              evidenceState: assessment.evidenceState,
              ...(assessment.evidenceSources ? { evidenceSources: assessment.evidenceSources } : {})
            };
          });
          const candidatePaths: string[] = [];
          const seenRawPaths = new Set<string>();
          for (const { record } of ranked) {
            for (const sourcePath of [...(record.artifacts ?? []), ...((record.evidence ?? []).map(ref => ref.path))]) {
              if (typeof sourcePath === 'string' && !seenRawPaths.has(sourcePath)) {
                seenRawPaths.add(sourcePath);
                candidatePaths.push(sourcePath);
              }
            }
          }
          const references = new Map<string, TaskSource>();
          const preinspectedSources = new Map<string, TaskSourceContentInspection>();
          for (let offset = 0; offset < candidatePaths.length && references.size < 64; offset += 64) {
            const batch = captureTaskSourceContents(this.workspaceDir, candidatePaths.slice(offset, offset + 64), {
              parentRealCache: sharedParentRealCache,
              ignoreErrors: true
            });
            for (const item of batch) {
              if (references.size >= 64) break;
              if (!item.sha256) continue;
              const key = sourceKey(item.path);
              if (references.has(key)) continue;
              references.set(key, { path: item.path, sha256: item.sha256 });
              preinspectedSources.set(key, item);
            }
          }
          const grounded = searchGrounded(
            this.hybridSearch,
            this.workspaceDir,
            query,
            [...references.values()],
            [],
            undefined,
            { precomputedCandidates: allRanked, preinspectedSources, sharedParentRealCache }
          );
          const compound = grounded.compoundAnswer ? { ...grounded, text: grounded.compoundAnswer.text, limitation: grounded.compoundAnswer.limitation } : undefined;
          const evidence = grounded.evidence.slice(0, limit).map(item => ({
            excerpt: item.excerpt ?? '',
            source: { path: item.source.path, sha256: item.source.currentSha256, freshness: item.source.status, ...(item.line ? { line: item.line } : {}) },
            supportType: 'retrieved_source_excerpt',
            verification: 'source_hash_verified',
            lexicalSupport: item.lexicalSupport
          }));
          const included = new Set(evidence.map(item => item.source.path));
          const staleKeys = new Set(grounded.staleSources.map(item => sourceKey(item.path)));
          const codeIds = distinctiveCodeIdentifiers(query);
          const docOrDecision = isDocOrDecisionQuery(query);
          const hasMissingCodeId = codeIds.some(id =>
            ![...preinspectedSources.values()].some(
              item =>
                item.status === 'current' &&
                !staleKeys.has(sourceKey(item.path)) &&
                item.content &&
                sourceContainsIdentifier(
                  item.safeText ?? sanitizeWorkspaceMarkdownSource(this.workspaceDir, item.path, item.content.toString('utf8')),
                  id
                )
            )
          );
          const allowBackfill =
            evidence.length < limit &&
            grounded.status !== 'CONFLICTING_EVIDENCE' &&
            grounded.status !== 'STALE_EVIDENCE' &&
            !hasMissingCodeId;
          if (allowBackfill) {
            const candidateMeta = new Map<string, (typeof ranked)[number]>();
            for (const item of ranked) {
              for (const artifact of [...(item.record.artifacts ?? []), ...((item.record.evidence ?? []).map(ref => ref.path))]) {
                const key = sourceKey(artifact);
                if (!candidateMeta.has(key)) candidateMeta.set(key, item);
              }
            }
            const pendingBackfill: Array<{ reference: TaskSource; excerpt: string }> = [];
            for (const reference of references.values()) {
              if (evidence.length + pendingBackfill.length >= limit) break;
              const refKey = sourceKey(reference.path);
              if (included.has(reference.path) || staleKeys.has(refKey)) continue;
              const captured = preinspectedSources.get(refKey);
              if (!captured || captured.status !== 'current' || !captured.content) continue;
              const text = captured.safeText ?? sanitizeWorkspaceMarkdownSource(this.workspaceDir, reference.path, captured.content.toString('utf8'));
              const meta = candidateMeta.get(refKey);
              const { support, matchedTerms, queryTerms } = lexicalSupportBreakdown(query, text, meta?.queryTermEvidence);
              const qualifies = queryTerms >= 2 ? matchedTerms >= 2 && support >= 0.15 : matchedTerms >= 1 && support >= 0.25;
              if (!qualifies) continue;
              if (/\.md$/i.test(reference.path) && !docOrDecision && !meta?.exactPathMatch && evidence.length === 0 && (matchedTerms < 3 || support < 0.22)) {
                continue;
              }
              const excerpt = excerptFor(query, text, reference.path, reference.sha256);
              if (!excerpt) continue;
              pendingBackfill.push({ reference, excerpt });
            }
            if (pendingBackfill.length) {
              const verified = inspectTaskSourceContents(this.workspaceDir, pendingBackfill.map(item => item.reference));
              for (let index = 0; index < pendingBackfill.length; index++) {
                const { reference, excerpt } = pendingBackfill[index];
                const checked = verified[index];
                if (!checked || checked.status !== 'current' || !checked.content) continue;
                const checkedText = checked.safeText ?? sanitizeWorkspaceMarkdownSource(this.workspaceDir, reference.path, checked.content.toString('utf8'));
                const line = checkedText.indexOf(excerpt);
                evidence.push({
                  excerpt,
                  source: { path: reference.path, sha256: checked.currentSha256, freshness: checked.status, ...(line >= 0 ? { line: checkedText.slice(0, line).split('\n').length } : {}) },
                  supportType: 'candidate_excerpt',
                  verification: 'insufficient_evidence',
                  lexicalSupport: 0
                });
                included.add(reference.path);
              }
            }
          }
          const limitations = [
            'Recorded memory statements are agent-authored and are not independently verified.',
            'Lexical relevance does not prove that evidence entails the question or that related files have an established relationship.',
            'Recorded decisions do not establish implementation compliance or independently verified causality.',
            'Freshness is checked against bytes captured for this request; this does not establish when a memory statement was originally recorded.'
          ];
          if (!grounded.assertions.length) limitations.push('No supported assertion was established by the deterministic verifier.');
          if (records.some(r => r.evidenceState === 'modified' || r.evidenceState === 'missing' || r.evidenceState === 'unavailable')) {
            limitations.push('One or more matched memories reference creation-time evidence whose source file has since changed, disappeared, or become unavailable.');
          }
          if (compound) limitations.push(compound.limitation);
          const groundedSourceExcerpts = evidence.filter(item => item.supportType === 'retrieved_source_excerpt').length;
          const weakCandidateExcerpts = evidence.filter(item => item.supportType === 'candidate_excerpt').length;
          const evidenceClassification = classifyQueryEvidence({
            groundedStatus: grounded.status,
            canAssert: grounded.canAssert,
            assertionsCount: grounded.assertions.length,
            recordsCount: records.length,
            groundedSourceExcerpts,
            weakCandidateExcerpts,
            staleSourcesCount: grounded.staleSources.length,
            implementationCodeCount: grounded.implementationEvidence?.code.length ?? 0
          });
          if (evidenceClassification === 'weak_lexical_candidates') {
            limitations.push('Returned excerpts are weak lexical backfill candidates that failed grounded support thresholds and do not answer the query.');
          } else if (evidenceClassification === 'memory_only_no_source_evidence') {
            limitations.push('Matched agent-authored memory records lack verified supporting excerpts from workspace source files.');
          } else if (evidenceClassification === 'conflicting_evidence') {
            limitations.push('Conflicting evidence or source hash mismatches were detected; no factual assertion can be made.');
          } else if (evidenceClassification === 'stale_evidence') {
            limitations.push('Supporting sources changed or disappeared after capture; re-read sources before relying on them.');
          }
          return { content: [{ type: 'text', text: JSON.stringify({
            question: query,
            status: evidence.length || records.length ? 'evidence_found' : grounded.status === 'STALE_EVIDENCE' ? 'stale_only' : 'insufficient_evidence',
            evidenceClassification,
            evidenceSummary: {
              groundedStatus: grounded.status,
              verifiedAssertions: grounded.assertions.length,
              groundedSourceExcerpts,
              weakCandidateExcerpts,
              staleSources: grounded.staleSources.length
            },
            records,
            evidence,
            claims: grounded.claims ?? [],
            ...(grounded.implementationEvidence ? { implementationEvidence: grounded.implementationEvidence } : {}),
            assertions: grounded.assertions,
            relationships: grounded.relationships ?? [],
            ...(grounded.conflictPaths?.length ? { conflictPaths: grounded.conflictPaths } : {}),
            ...(compound ? { compoundAnswer: { text: compound.text, status: 'source_verified', implementationCompliance: 'not_verified', limitation: compound.limitation } } : {}),
            staleSources: grounded.staleSources,
            limitations,
            answerVerified: grounded.canAssert
          }, null, 2) }] };
        }

        if (name === 'hypersabmemory_forget') {
          const id = (args?.id as string) || '';
          const forgotten = this.memory.forget(id);
          return {
            content: [{
              type: 'text',
              text: forgotten ? `Forgot memory [${forgotten.id}]` : `No memory found for id ${id}`
            }]
          };
        }

        if (name === 'hypersabmemory_context_block') {
          return { content: [{ type: 'text', text: this.memory.getContextBlock() }] };
        }

        if (name === 'hypersabmemory_inject_adapters') {
          const adapters = new UniversalAdaptersEngine(this.workspaceDir);
          const result = adapters.syncAllAdapters({
            contextBlock: this.memory.getContextBlock(),
            preserveTrackedFiles: args?.injectTracked !== true
          });
          const skippedMsg = result.skippedTrackedFiles.length
            ? ` Preserved ${result.skippedTrackedFiles.length} tracked file(s): ${result.skippedTrackedFiles.join(', ')}.`
            : '';
          return {
            content: [{
              type: 'text',
              text: `Injected ${result.createdFiles.length} adapter files. Ingested ${result.ingested.length} native rules.${skippedMsg}`
            }]
          };
        }

        if (name === 'hypersabmemory_broadcast') {
          const message = (args?.message as string) || '';
          if (!message.trim()) {
            return { content: [{ type: 'text', text: 'Error: message is required' }], isError: true };
          }
          const broadcast = this.swarm.broadcast(undefined, message, (args?.category as string) || undefined);
          return {
            content: [{
              type: 'text',
              text: `Broadcast [${broadcast.id}] shared to swarm: ${broadcast.message}`
            }]
          };
        }

        if (name === 'hypersabmemory_claim_task') {
          const filePath = (args?.filePath as string) || '';
          if (!filePath) {
            return { content: [{ type: 'text', text: 'Error: filePath is required' }], isError: true };
          }
          const action = (args?.action as string) || 'acquire';
          const ttlMs = Number.isFinite(args?.ttlMinutes) ? (args?.ttlMinutes as number) * 60_000 : undefined;
          const result = action === 'release'
            ? this.swarm.releaseFile(undefined, filePath)
            : this.swarm.claimFile(undefined, filePath, ttlMs);
          return {
            content: [{
              type: 'text',
              text: result.ok
                ? `Lock ${action === 'release' ? 'released' : 'acquired'} on ${filePath}`
                : `Lock denied on ${filePath}: ${result.reason}${result.heldBy ? ` (held by ${result.heldBy})` : ''}`
            }]
          };
        }

        if (name === 'hypersabmemory_sync_swarm') {
          const snapshot = this.swarm.sync((args?.sessionId as string) || undefined);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify(snapshot, null, 2)
            }]
          };
        }

        throw new Error(`Unknown tool: ${name}`);
      } catch (err: any) {
        if (err instanceof MemoryStoreIntegrityError) {
          return {
            content: [{ type: 'text', text: `Error [${err.code}]: ${err.message}` }],
            isError: true
          };
        }
        return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
      }
    });

    // List exposed MCP resources (additive capability; tool responses unchanged)
    this.server.setRequestHandler(ListResourcesRequestSchema, async () => {
      return {
        resources: [
          {
            uri: 'hypersabmemory://context-block',
            name: 'Context Block',
            description: 'Authoritative live token-packed Context Block of dated active facts (same content as the hypersabmemory_context_block tool).',
            mimeType: 'text/plain'
          },
          {
            uri: 'hypersabmemory://memory-log',
            name: 'Memory Log',
            description:
              'Historical or potentially outdated workspace notes from Memory.md (automatic projection retired; generated or ambiguous index sections withheld; query hypersabmemory://context-block for authoritative current memory).',
            mimeType: 'text/markdown'
          },
          TASK_LIST_RESOURCE
        ]
      };
    });

    this.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri } = request.params;

      if (uri === TASK_LIST_RESOURCE.uri) {
        return {
          contents: [{ uri, mimeType: TASK_LIST_RESOURCE.mimeType, text: JSON.stringify(listActiveTasks(this.tasks), null, 2) }]
        };
      }

      if (uri === 'hypersabmemory://context-block') {
        try {
          return {
            contents: [{ uri, mimeType: 'text/plain', text: this.memory.getContextBlock() }]
          };
        } catch (err: any) {
          if (err instanceof MemoryStoreIntegrityError) {
            throw new Error(`Error [${err.code}]: ${err.message}`, { cause: err });
          }
          throw err;
        }
      }

      if (uri === 'hypersabmemory://memory-log') {
        const memoryLog = readSafeWorkspaceSource(this.workspaceDir, 'Memory.md');
        if (memoryLog.status === 'missing') {
          return {
            contents: [{ uri, mimeType: 'text/markdown', text: '' }]
          };
        }
        if (memoryLog.status === 'rejected') {
          return {
            contents: [{ uri, mimeType: 'text/markdown', text: MEMORY_LOG_UNSAFE_NOTICE }]
          };
        }
        const text = memoryLog.safeText.includes(MEMORY_LOG_OMITTED_NOTICE)
          ? memoryLog.safeText
          : `${MEMORY_LOG_HISTORICAL_NOTICE}\n${memoryLog.safeText}`;
        return {
          contents: [{ uri, mimeType: 'text/markdown', text }]
        };
      }

      throw new Error(`Unknown resource: ${uri}`);
    });
  }

  public bindLifecycleSession(binding: SessionBinding): void {
    this.lifecycle.bindSession(binding);
  }

  public handleAuthenticatedHostEvent(ev: RelayEventInput, options: HandleEventOptions = {}): Outcome {
    return this.lifecycle.handleEvent(ev, options);
  }

  public connect(transport: Transport): Promise<void> {
    return this.server.connect(transport);
  }

  public async start(): Promise<void> {
    await this.connect(new StdioServerTransport());
  }
}
