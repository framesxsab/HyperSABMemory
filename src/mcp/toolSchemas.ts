/**
 * Zero-dependency MCP tool/resource schemas and profile definitions.
 * Shared as the single source of truth between fastStdio.ts (cold-boot path),
 * server.ts (full MCP server), taskTools.ts, and oneShotSetup.ts.
 */

export type McpProfile = 'full' | 'relay';

export interface McpToolSchema {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

export interface McpResourceSchema {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface ProfileSchemaStats {
  profile: McpProfile;
  toolCount: number;
  schemaBytes: number;
  estimatedSchemaTokens: number;
}

export const LIFECYCLE_TOOL_NAME = 'hypersabmemory_lifecycle_event';

const text = { type: 'string' };
const nonemptyText = { type: 'string', minLength: 1 };
const textList = { type: 'array', items: nonemptyText };

const progressProperties = {
  summary: text,
  decisions: textList,
  completedWork: textList,
  evidencePaths: textList,
  openIssues: textList,
  blockers: textList,
  nextAction: text,
  checks: textList,
  supersededPaths: textList,
  supersededDecisions: textList,
  rejectedApproaches: {
    type: 'array',
    maxItems: 8,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['hypothesis', 'failureSignature', 'targetFiles'],
      properties: { hypothesis: text, failureSignature: text, targetFiles: textList }
    }
  },
  sourcePaths: textList
};

export const TASK_TOOL_SCHEMAS: McpToolSchema[] = [
  {
    name: 'hypersabmemory_scope_sources',
    description: 'Discover existing project scope documents with local content hashes. Returns paths and source status, not document contents.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'hypersabmemory_task_create',
    description: 'Create a durable task capsule from an explicit goal, constraints, acceptance criteria, and existing project source paths. Supply optional agentId (and optional leaseMinutes) to create and claim atomically in one operation, and optional rejectDuplicateGoal: true to fail closed on an unfinished duplicate goal. No transcripts are stored.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: nonemptyText,
        constraints: textList,
        acceptanceCriteria: { ...textList, minItems: 1 },
        sourceRefs: textList,
        nextAction: text,
        agentId: nonemptyText,
        sessionId: nonemptyText,
        leaseToken: nonemptyText,
        leaseMinutes: { type: 'number', exclusiveMinimum: 0, maximum: 1440 },
        rejectDuplicateGoal: { type: 'boolean' }
      },
      required: ['goal', 'acceptanceCriteria'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_claim',
    description: 'Acquire, renew, or release a durable task claim with a stable explicit agent ID. Default lease is 10 minutes; claims coordinate separate local processes.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        sessionId: nonemptyText,
        leaseToken: nonemptyText,
        action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
        leaseGeneration: { type: 'integer', minimum: 1 },
        leaseMinutes: { type: 'number', exclusiveMinimum: 0, maximum: 1440 }
      },
      required: ['taskId', 'agentId'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_checkpoint',
    description: 'Checkpoint owned work using the expected task revision. Stale revisions fail visibly. Set release: true to checkpoint and release the lease atomically in one operation. reported_complete requires local evidence paths and agent-reported check results; it is not independent verification. sourcePaths explicitly rebaselines sources after rereading them.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        sessionId: nonemptyText,
        leaseToken: nonemptyText,
        expectedRevision: { type: 'integer', minimum: 0 },
        leaseGeneration: { type: 'integer', minimum: 1 },
        state: { type: 'string', enum: ['claimed', 'blocked', 'reported_complete'] },
        release: { type: 'boolean' },
        rememberDecisions: { type: 'boolean' },
        rememberItems: {
          type: 'array',
          description: 'Optional scoped decisions, failed approaches, and rationale bound to current evidencePaths (and optional supersedesIds)',
          items: {
            type: 'object',
            properties: {
              category: { type: 'string', enum: ['decision', 'bug', 'architecture'] },
              statement: nonemptyText,
              rationale: nonemptyText,
              errorsAndFixes: nonemptyText,
              evidencePaths: textList,
              supersedesIds: textList,
              invalidationReason: nonemptyText,
              tags: textList
            },
            required: ['statement'],
            additionalProperties: false
          }
        },
        ...progressProperties
      },
      required: ['taskId', 'agentId', 'expectedRevision', 'leaseGeneration'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_grounded_query',
    description: 'Find candidate evidence from task source references and verify only explicitly supported deterministic claims. Source hashes and caller-declared conflicts are checked; lexical similarity is not proof. For a recorded cross-file constraint, ask: What constraint in `constraint.md` is recorded for the decision in `decision.md`? The decision source must contain a Decision line with an optional heading and adjacent Rationale line; the constraint source must contain a Decision-Source line naming the captured decision path followed by a Constraint line.',
    inputSchema: {
      type: 'object',
      properties: { taskId: nonemptyText, query: nonemptyText, conflictingPaths: textList },
      required: ['taskId', 'query'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_context',
    description: 'One-call cross-session task restoration within 600 estimated tokens. Omit taskId to restore the sole active task automatically without reading .hypersabmemory/tasks.json, or pass a full taskId or unambiguous taskId prefix (>= 8 characters). Set brief: true for a lean read-only continuation view prioritizing goal, nextAction, decisions, constraints, rejected approaches, warnings, and task-linked coverage semantics while omitting empty boilerplate and current SHA-256 hashes (detailed provenance remains in compact/full). Optional includePaths and excludePaths require brief: true and act as authoritative read-only retrieval scope filters (not file-modification authorization); conflicting overlap fails closed. Set compact: true for a non-duplicative handoff projection with full hashes. Set adaptive: true with optional focus for a ranked first view, then use ordinary compact context or grounded query for details. Optional selection chooses lightweight or git; both require adaptive: true. includeExperience also opts into a separate bounded attempt report. Returns task snapshot and verification warnings (plus explicit brief coverage semantics when brief: true).',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        compact: { type: 'boolean' },
        brief: { type: 'boolean' },
        surgical: { type: 'boolean' },
        sliceMode: { type: 'string', enum: ['full', 'framing-only'] },
        experimentalAst: { type: 'boolean' },
        includePaths: textList,
        excludePaths: textList,
        adaptive: { type: 'boolean' },
        includeExperience: { type: 'boolean' },
        focus: { type: 'string', maxLength: 512 },
        selection: { type: 'string', enum: ['lightweight', 'git'] }
      },
      required: [],
      additionalProperties: false
    }
  }
];

export const CORE_TOOL_SCHEMAS: McpToolSchema[] = [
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
    name: LIFECYCLE_TOOL_NAME,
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
  }
];

export const ALL_MCP_TOOLS: McpToolSchema[] = [...CORE_TOOL_SCHEMAS, ...TASK_TOOL_SCHEMAS];

/**
 * Slim 4-tool relay profile (<750 est. tokens vs ~3,286 for full 18 tools).
 * Supports idle zero-tax checks, lease claim/renew/release, checkpoint/handoff
 * (including rejected approaches, decisions, and atomic release), and surgical
 * <=600-token AST edit slice restore.
 */
export const RELAY_TOOL_SCHEMAS: McpToolSchema[] = [
  {
    name: 'hypersabmemory_get_context',
    description: 'Idle query check; pass full:true for header.',
    inputSchema: {
      type: 'object',
      properties: {
        query: text,
        full: { type: 'boolean' },
        activeFile: text,
        cursorLine: { type: 'number' }
      }
    }
  },
  {
    name: 'hypersabmemory_task_claim',
    description: 'Acquire, renew, or release a task lease.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        sessionId: nonemptyText,
        leaseToken: nonemptyText,
        action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
        leaseGeneration: { type: 'integer', minimum: 1 },
        leaseMinutes: { type: 'number', exclusiveMinimum: 0, maximum: 1440 }
      },
      required: ['taskId', 'agentId'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_checkpoint',
    description: 'Checkpoint owned task revision; release:true hands off atomically.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        agentId: nonemptyText,
        sessionId: nonemptyText,
        leaseToken: nonemptyText,
        expectedRevision: { type: 'integer', minimum: 0 },
        leaseGeneration: { type: 'integer', minimum: 1 },
        state: { type: 'string', enum: ['claimed', 'blocked', 'reported_complete'] },
        release: { type: 'boolean' },
        summary: text,
        decisions: textList,
        completedWork: textList,
        evidencePaths: textList,
        openIssues: textList,
        blockers: textList,
        nextAction: text,
        checks: textList,
        sourcePaths: textList,
        supersededPaths: textList,
        supersededDecisions: textList,
        rejectedApproaches: {
          type: 'array',
          maxItems: 8,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['hypothesis', 'failureSignature', 'targetFiles'],
            properties: { hypothesis: text, failureSignature: text, targetFiles: textList }
          }
        }
      },
      required: ['taskId', 'agentId', 'expectedRevision', 'leaseGeneration'],
      additionalProperties: false
    }
  },
  {
    name: 'hypersabmemory_task_context',
    description: 'Restore task within 600 tokens; surgical:true returns AST edit slice.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: nonemptyText,
        surgical: { type: 'boolean' },
        sliceMode: { type: 'string', enum: ['full', 'framing-only'] },
        brief: { type: 'boolean' },
        compact: { type: 'boolean' }
      },
      required: [],
      additionalProperties: false
    }
  }
];

export const RELAY_TOOL_NAMES = new Set(RELAY_TOOL_SCHEMAS.map((t) => t.name));

export const TASK_LIST_RESOURCE_SCHEMA: McpResourceSchema = {
  uri: 'hypersabmemory://tasks',
  name: 'Active Tasks',
  description: 'Read-only metadata for ready, claimed, and blocked local tasks. Completion reporting is agent-reported, not independently verified.',
  mimeType: 'application/json'
};

export const STATIC_MCP_RESOURCES: McpResourceSchema[] = [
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
  TASK_LIST_RESOURCE_SCHEMA
];

export function parseMcpProfile(value: unknown, fallback: McpProfile = 'full'): McpProfile {
  if (value === undefined || value === null || value === '') return fallback;
  if (value === 'full' || value === 'relay') return value;
  throw new Error(`Invalid --mcp-profile "${String(value)}": expected "relay" or "full".`);
}

export function getToolsForProfile(profile: McpProfile): McpToolSchema[] {
  if (profile === 'relay') return RELAY_TOOL_SCHEMAS;
  if (process.env.HYPERSABMEMORY_INSPECT !== '1') return ALL_MCP_TOOLS;
  return [...ALL_MCP_TOOLS, {
    name: 'hypersabmemory_inspect',
    description: 'Inspect a current read. Only task_grounded_query accepts taskId. Handoff is workspace-wide. Routes: query, memory, graph, idle, full, query_evidence, task_grounded_query, list, dashboard, handoff.',
    inputSchema: { type: 'object', properties: Object.fromEntries(['route','query','expected','taskId'].map(k => [k, { type: 'string', maxLength: 512 }])),
      required: ['route'], additionalProperties: false }
  }];
}

export function getProfileSchemaStats(profile: McpProfile): ProfileSchemaStats {
  const tools = getToolsForProfile(profile);
  const json = JSON.stringify(tools);
  return {
    profile,
    toolCount: tools.length,
    schemaBytes: Buffer.byteLength(json, 'utf8'),
    estimatedSchemaTokens: Math.ceil(json.length / 4)
  };
}
