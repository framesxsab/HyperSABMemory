import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  constantTimeLeaseTokenMatch,
  hashLeaseToken,
  isValidLeaseToken,
  isValidSessionId,
  mintLeaseToken,
  mintSessionId
} from './sessionCredentials.js';
import { TokenCompressor } from '../harness/tokenCompressor.js';
import { snapshotPins, type Quarantine, type Rejection, type RelayEvent } from '../harness/relay.js';
import { captureTaskSourceContents, type TaskSource } from '../harness/taskSources.js';
import { renderTaskCapsule } from '../harness/taskContext.js';

export type TaskState = 'ready' | 'claimed' | 'blocked' | 'reported_complete';

export interface TaskRecord {
  relay?: RelayEvent[];
  quarantines?: Quarantine[];
  supersededPaths?: string[];
  supersededDecisions?: string[];
  id: string;
  schemaVersion: 1;
  goal: string;
  constraints: string[];
  acceptanceCriteria: string[];
  sourceRefs: TaskSource[];
  decisions: string[];
  completedWork: string[];
  evidenceRefs: TaskSource[];
  openIssues: string[];
  blockers: string[];
  nextAction: string;
  summary: string;
  checks: string[];
  revision: number;
  leaseGeneration: number;
  state: TaskState;
  owner?: string;
  leaseExpiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  goal: string;
  constraints?: string[];
  acceptanceCriteria: string[];
  sourceRefs?: string[];
  decisions?: string[];
  completedWork?: string[];
  openIssues?: string[];
  blockers?: string[];
  nextAction?: string;
  summary?: string;
  checks?: string[];
  rejectDuplicateGoal?: boolean;
}

export interface LeaseSessionReceipt {
  sessionId: string;
  leaseToken: string;
  leaseGeneration: number;
  revision: number;
  bindingMode: 'session';
}

export interface LeaseBindingInspection {
  bindingMode: 'session' | 'legacy' | 'none';
  ownerAgentId?: string;
  leaseGeneration?: number;
  hasSessionId: boolean;
  hasTokenHash: boolean;
  mismatchesLedger: boolean;
}

export interface CreateAndClaimTaskInput extends CreateTaskInput {
  agentId: string;
  leaseMinutes?: number;
  sessionId?: string;
  leaseToken?: string;
}

export interface ClaimTaskInput {
  taskId: string;
  agentId: string;
  action?: 'acquire' | 'renew' | 'release';
  leaseMinutes?: number;
  leaseGeneration?: number;
  sessionId?: string;
  leaseToken?: string;
}

export interface CheckpointTaskInput {
  rejectedApproaches?: Rejection[];
  supersededPaths?: string[];
  supersededDecisions?: string[];
  taskId: string;
  agentId: string;
  expectedRevision: number;
  leaseGeneration: number;
  sessionId?: string;
  leaseToken?: string;
  state?: 'claimed' | 'blocked' | 'reported_complete';
  summary?: string;
  decisions?: string[];
  completedWork?: string[];
  evidencePaths?: string[];
  sourcePaths?: string[];
  openIssues?: string[];
  blockers?: string[];
  nextAction?: string;
  checks?: string[];
}

export type CheckpointAndReleaseTaskInput = CheckpointTaskInput;

export class TaskError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'TaskError';
  }
}

interface TaskFile {
  schemaVersion: 1;
  tasks: TaskRecord[];
}

const TASK_KEYS = [
  'relay', 'quarantines', 'supersededPaths', 'supersededDecisions',
  'id', 'schemaVersion', 'goal', 'constraints', 'acceptanceCriteria', 'sourceRefs',
  'decisions', 'completedWork', 'evidenceRefs', 'openIssues', 'blockers', 'nextAction',
  'summary', 'checks', 'revision', 'leaseGeneration', 'state', 'owner', 'leaseExpiresAt', 'createdAt', 'updatedAt'
];
const CREATE_KEYS = ['goal', 'constraints', 'acceptanceCriteria', 'sourceRefs', 'decisions', 'completedWork', 'openIssues', 'blockers', 'nextAction', 'summary', 'checks', 'rejectDuplicateGoal'];
const CHECKPOINT_KEYS = ['rejectedApproaches', 'supersededPaths', 'supersededDecisions', 'taskId', 'agentId', 'expectedRevision', 'leaseGeneration', 'sessionId', 'leaseToken', 'state', 'summary', 'decisions', 'completedWork', 'evidencePaths', 'sourcePaths', 'openIssues', 'blockers', 'nextAction', 'checks'];

interface TaskLeaseRow {
  task_id: string;
  owner_agent_id: string;
  binding_mode: 'session' | 'legacy';
  owner_session_id: string | null;
  lease_token_hash: string | null;
  lease_generation: number;
  lease_expires_at: string;
  acquired_at: string;
  updated_at: string;
}

interface SessionCredentialsInput {
  sessionId?: string;
  leaseToken?: string;
}

function parseSessionCredentials(record: Record<string, unknown>): SessionCredentialsInput {
  let sessionId: string | undefined;
  let leaseToken: string | undefined;
  if (record.sessionId !== undefined) {
    if (!isValidSessionId(record.sessionId)) {
      throw new TaskError('INVALID_INPUT', 'sessionId must be 1-128 characters matching [A-Za-z0-9._:-].');
    }
    sessionId = record.sessionId;
  }
  if (record.leaseToken !== undefined) {
    if (!isValidLeaseToken(record.leaseToken)) {
      throw new TaskError('INVALID_INPUT', 'leaseToken must be a 16-256 character non-whitespace string.');
    }
    leaseToken = record.leaseToken;
  }
  return { sessionId, leaseToken };
}

function ensureCoordinatorSchema(db: Database.Database): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS task_writer (id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL);' +
    'INSERT OR IGNORE INTO task_writer (id, generation) VALUES (1, 0);' +
    'CREATE TABLE IF NOT EXISTS task_leases (' +
    '  task_id TEXT PRIMARY KEY,' +
    '  owner_agent_id TEXT NOT NULL,' +
    "  binding_mode TEXT NOT NULL CHECK (binding_mode IN ('session', 'legacy'))," +
    '  owner_session_id TEXT,' +
    '  lease_token_hash TEXT,' +
    '  lease_generation INTEGER NOT NULL,' +
    '  lease_expires_at TEXT NOT NULL,' +
    '  acquired_at TEXT NOT NULL,' +
    '  updated_at TEXT NOT NULL' +
    ');'
  );
}
const ARRAY_FIELDS = ['constraints', 'acceptanceCriteria', 'decisions', 'completedWork', 'openIssues', 'blockers', 'checks'] as const;
const MAX_CAPSULE_TOKENS = 600;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TaskError('INVALID_INPUT', 'Expected an object.');
  }
  return value as Record<string, unknown>;
}

function keys(value: unknown, allowed: string[]): Record<string, unknown> {
  const record = object(value);
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length) throw new TaskError('INVALID_INPUT', `Unknown field: ${unexpected[0]}`);
  return record;
}

function text(value: unknown, field: string, required = false, maxLength = 2400): string {
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\0') || (required && !value.trim())) {
    throw new TaskError('INVALID_INPUT', `${field} must be ${required ? 'a non-empty' : 'a'} string of at most ${maxLength} characters.`);
  }
  return value.trim();
}

function strings(value: unknown, field: string, required = false): string[] {
  if (!Array.isArray(value) || value.length > 64 || (required && !value.length)) {
    throw new TaskError('INVALID_INPUT', `${field} must be ${required ? 'a non-empty ' : 'an '}array of at most 64 strings.`);
  }
  return value.map((item) => text(item, field, true));
}

function timestamp(value: unknown, field: string): void {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new TaskError('INVALID_INPUT', `${field} must be an ISO timestamp.`);
  }
}

/** Local task coordination state, independent of durable memories and swarm broadcasts. */
export class TaskLedger {
  private readonly workspaceDir: string;
  private readonly directory: string;
  private readonly file: string;
  private readonly coordinator: string;
  private readonly now: () => Date;

  constructor(workspaceDir: string, options: { now?: () => Date } = {}) {
    try {
      this.workspaceDir = fs.realpathSync(workspaceDir);
      if (!fs.statSync(this.workspaceDir).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new TaskError('INVALID_WORKSPACE', 'Task workspace must be an existing directory.');
    }
    this.directory = path.join(this.workspaceDir, '.hypersabmemory');
    this.file = path.join(this.directory, 'tasks.json');
    this.coordinator = path.join(this.directory, 'tasks-coordinator.sqlite');
    this.now = options.now ?? (() => new Date());
    this.safeStorage(false);
  }

  private safeStorage(create: boolean): void {
    if (!fs.existsSync(this.directory)) {
      if (!create) return;
      fs.mkdirSync(this.directory, { recursive: true });
    }
    const relative = path.relative(this.workspaceDir, fs.realpathSync(this.directory));
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new TaskError('STORAGE_PATH_ESCAPE', 'Task state directory escapes the workspace.');
    }
    for (const filename of [this.file, `${this.file}.tmp`, `${this.file}.bak`, `${this.file}.lock`, this.coordinator, `${this.coordinator}-journal`]) {
      try {
        if (fs.lstatSync(filename).isSymbolicLink()) throw new TaskError('STORAGE_PATH_ESCAPE', 'Task state files must not be symbolic links.');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  private capture(paths: unknown, field: string): TaskSource[] {
    const list = strings(paths, field);
    try {
      const pins = captureTaskSourceContents(this.workspaceDir, list);
      if (pins.length) this.safeStorage(true);
      return snapshotPins(this.workspaceDir, pins);
    } catch (error) {
      throw new TaskError('INVALID_SOURCE_PATH', error instanceof Error ? error.message : 'Invalid source path.');
    }
  }

  private refs(value: unknown, field: string): void {
    if (!Array.isArray(value) || value.length > 64) throw new TaskError('INVALID_INPUT', `Invalid ${field}.`);
    for (const ref of value) {
      const entry = keys(ref, ['path', 'sha256', 'snapshot']);
      if (entry.snapshot !== undefined && (!entry.snapshot || entry.snapshot !== entry.sha256)) throw new TaskError('INVALID_INPUT', 'Invalid snapshot');
      const filename = text(entry.path, `${field}.path`, true);
      const relative = path.relative(this.workspaceDir, path.resolve(this.workspaceDir, filename));
      if (path.isAbsolute(filename) || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new TaskError('INVALID_INPUT', `${field} contains a path outside the workspace.`);
      }
      if (typeof entry.sha256 !== 'string' || !/^(?:[a-f0-9]{64})?$/.test(entry.sha256)) {
        throw new TaskError('INVALID_INPUT', `${field} contains an invalid content hash.`);
      }
    }
  }

  private rejections(value: unknown, persisted: boolean): Quarantine[] {
    if (!Array.isArray(value) || value.length > 8) throw new TaskError('INVALID_INPUT', 'Expected up to eight rejected approaches');
    return value.map(item => {
      const q = keys(item, ['hypothesis', 'targetFiles', 'failureSignature', ...(persisted ? ['pinnedHashes'] : [])]);
      const hypothesis = text(q.hypothesis, 'hypothesis', true, 240);
      const failureSignature = text(q.failureSignature, 'failureSignature', true, 240);
      const files = strings(q.targetFiles, 'targetFiles', true);
      const pinnedHashes = persisted ? q.pinnedHashes as TaskSource[] : this.capture(files, 'targetFiles');
      this.refs(pinnedHashes, 'pinnedHashes');
      if (pinnedHashes.length !== files.length || pinnedHashes.some((p,i) => !p.sha256 || (persisted && p.path !== files[i]))) {
        throw new TaskError('INVALID_INPUT', 'Each rejection needs unique readable targets');
      }
      return { hypothesis, failureSignature, targetFiles: pinnedHashes.map(p => p.path), pinnedHashes };
    });
  }

  private step(task: TaskRecord, agent: string, action: string) {
    task.relay = [...(task.relay ?? []), { revision: task.revision, agent, action, at: task.updatedAt }].slice(-32);
  }

  private validate(task: unknown): asserts task is TaskRecord {
    const record = keys(task, TASK_KEYS);
    if (record.schemaVersion !== 1) throw new TaskError('INVALID_INPUT', 'Invalid task schema version.');
    text(record.id, 'id', true, 100);
    text(record.goal, 'goal', true);
    text(record.summary, 'summary');
    text(record.nextAction, 'nextAction');
    for (const field of ARRAY_FIELDS) strings(record[field], field, field === 'acceptanceCriteria');
    this.refs(record.sourceRefs, 'sourceRefs');
    this.refs(record.evidenceRefs, 'evidenceRefs');
    if (record.quarantines !== undefined) this.rejections(record.quarantines, true);
    for (const field of ['supersededPaths', 'supersededDecisions']) {
      if (record[field] !== undefined) strings(record[field], field);
    }
    if (record.relay !== undefined) {
      if (!Array.isArray(record.relay) || record.relay.length > 32) throw new TaskError('INVALID_INPUT', 'Invalid timeline');
      for (const step of record.relay) {
        const event = keys(step, ['revision','agent','action','at']);
        text(event.agent, 'agent', true);
        text(event.action, 'action', true, 32);
        timestamp(event.at, 'at');
        if (!Number.isSafeInteger(event.revision)) throw new TaskError('INVALID_INPUT', 'Invalid relay revision');
      }
    }
    if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 1) throw new TaskError('INVALID_INPUT', 'Invalid task revision.');
    if (!Number.isSafeInteger(record.leaseGeneration) || (record.leaseGeneration as number) < 0) throw new TaskError('INVALID_INPUT', 'Invalid lease generation.');
    if (!['ready', 'claimed', 'blocked', 'reported_complete'].includes(record.state as string)) throw new TaskError('INVALID_INPUT', 'Invalid task state.');
    timestamp(record.createdAt, 'createdAt');
    timestamp(record.updatedAt, 'updatedAt');
    if ((record.owner === undefined) !== (record.leaseExpiresAt === undefined)) throw new TaskError('INVALID_INPUT', 'Task owner and lease must appear together.');
    if (record.owner !== undefined) {
      text(record.owner, 'owner', true, 128);
      timestamp(record.leaseExpiresAt, 'leaseExpiresAt');
      if (record.state === 'ready' || record.state === 'reported_complete') throw new TaskError('INVALID_INPUT', 'Task state cannot retain a claim.');
    }
    if (record.state === 'claimed' && record.owner === undefined) throw new TaskError('INVALID_INPUT', 'Claimed task requires an owner.');
    if (record.state === 'reported_complete' && (!(record.evidenceRefs as TaskSource[]).some((ref) => ref.sha256) || !(record.checks as string[]).length)) {
      throw new TaskError('EVIDENCE_REQUIRED', 'Reported completion requires a readable evidence file and a reported check.');
    }
    const estimatedTokens = TokenCompressor.estimateTokens(renderTaskCapsule(record as unknown as TaskRecord));
    if (estimatedTokens > MAX_CAPSULE_TOKENS) {
      throw new TaskError('CAPSULE_BUDGET_EXCEEDED', `Task capsule exceeds ${MAX_CAPSULE_TOKENS} estimated tokens (${estimatedTokens}/${MAX_CAPSULE_TOKENS}); use concise facts and evidence paths.`, { estimatedTokens, limit: MAX_CAPSULE_TOKENS });
    }
  }

  private readFile(filename: string): TaskFile {
    const parsed: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const record = keys(parsed, ['schemaVersion', 'tasks']);
    if (record.schemaVersion !== 1) throw new TaskError('UNSUPPORTED_TASK_SCHEMA', 'Unsupported task ledger schema version.');
    if (!Array.isArray(record.tasks)) throw new TaskError('INVALID_INPUT', 'Task ledger tasks must be an array.');
    const ids = new Set<string>();
    for (const task of record.tasks) {
      this.validate(task);
      if (ids.has(task.id)) throw new TaskError('INVALID_INPUT', 'Duplicate task identifier.');
      ids.add(task.id);
    }
    return { schemaVersion: 1, tasks: record.tasks };
  }

  private load(): TaskFile {
    this.safeStorage(false);
    if (!fs.existsSync(this.file) && !fs.existsSync(`${this.file}.bak`) && !fs.existsSync(`${this.file}.tmp`)) return { schemaVersion: 1, tasks: [] };
    try {
      return this.readFile(this.file);
    } catch (error) {
      if (error instanceof TaskError && error.code === 'UNSUPPORTED_TASK_SCHEMA') throw error;
      throw new TaskError('CORRUPT_TASK_LEDGER', 'Task ledger is unreadable; existing files were preserved for diagnosis.');
    }
  }

  private save(state: TaskFile): void {
    this.safeStorage(true);
    try {
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(state, null, 2), 'utf8');
      const fileFd = fs.openSync(`${this.file}.tmp`, 'r+');
      try { fs.fsyncSync(fileFd); } finally { fs.closeSync(fileFd); }
      try {
        fs.renameSync(`${this.file}.tmp`, this.file);
      } catch (error) {
        if (!['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        fs.renameSync(`${this.file}.tmp`, this.file);
      }
      if (process.platform !== 'win32') {
        try {
          const directoryFd = fs.openSync(this.directory, 'r');
          try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
        } catch (error) {
          throw new TaskError('TASK_PERSISTENCE_UNCERTAIN', 'Task JSON was replaced, but directory durability could not be confirmed.', { cause: error instanceof Error ? error.message : String(error) });
        }
      }
      try { fs.copyFileSync(this.file, `${this.file}.bak`); }
      catch { console.warn('[HyperSABMemory :: Tasks] Task update persisted, but backup refresh failed.'); }
    } catch (error) {
      throw new TaskError('TASK_PERSISTENCE_FAILED', error instanceof Error ? error.message : 'Task write failed.');
    }
  }

  private clock(): Date {
    const now = this.now();
    if (!Number.isFinite(now.getTime())) throw new TaskError('INVALID_CLOCK', 'Task clock returned an invalid date.');
    return now;
  }

  private mutate(fn: (state: TaskFile, db: Database.Database) => TaskRecord): TaskRecord {
    this.safeStorage(true);
    const persistence: { taskId?: string; revision?: number } = {};
    let db: Database.Database | undefined;
    try {
      db = new Database(this.coordinator, { timeout: 4000 });
      db.pragma('synchronous = FULL');
      ensureCoordinatorSchema(db);
      const transaction = db.transaction(() => {
        db!.prepare('UPDATE task_writer SET generation = generation WHERE id = 1').run();
        const state = this.load();
        const result = fn(state, db!);
        this.validate(result);
        this.save(state);
        persistence.taskId = result.id;
        persistence.revision = result.revision;
        return structuredClone(result);
      });
      return transaction.immediate();
    } catch (error) {
      if (error instanceof TaskError) throw error;
      if (persistence.taskId) throw new TaskError('TASK_COMMIT_UNCERTAIN', 'The task ledger was replaced, but the SQLite coordinator commit failed; read the task revision before retrying.', { ...persistence, cause: error instanceof Error ? error.message : String(error) });
      throw new TaskError('TASK_COORDINATION_FAILED', 'SQLite task coordination failed before task persistence; tasks.json was not changed.', { cause: error instanceof Error ? error.message : String(error) });
    } finally {
      try { db?.close(); } catch { /* transaction cleanup is handled by SQLite when the connection closes */ }
    }
  }

  private readLeaseRow(db: Database.Database, taskId: string): TaskLeaseRow | undefined {
    return db.prepare('SELECT * FROM task_leases WHERE task_id = ?').get(taskId) as TaskLeaseRow | undefined;
  }

  private upsertLeaseRow(
    db: Database.Database,
    task: TaskRecord,
    agentId: string,
    bindingMode: 'session' | 'legacy',
    creds: SessionCredentialsInput,
    nowIso: string,
    isAcquire: boolean
  ): void {
    const existing = isAcquire ? undefined : this.readLeaseRow(db, task.id);
    const tokenHash = bindingMode === 'session'
      ? (creds.leaseToken ? hashLeaseToken(creds.leaseToken) : existing?.lease_token_hash ?? null)
      : null;
    const sessionId = bindingMode === 'session'
      ? (creds.sessionId ?? existing?.owner_session_id ?? null)
      : null;
    db.prepare(
      'INSERT INTO task_leases (task_id, owner_agent_id, binding_mode, owner_session_id, lease_token_hash, lease_generation, lease_expires_at, acquired_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(task_id) DO UPDATE SET ' +
      '  owner_agent_id = excluded.owner_agent_id, ' +
      '  binding_mode = excluded.binding_mode, ' +
      '  owner_session_id = excluded.owner_session_id, ' +
      '  lease_token_hash = excluded.lease_token_hash, ' +
      '  lease_generation = excluded.lease_generation, ' +
      '  lease_expires_at = excluded.lease_expires_at, ' +
      '  updated_at = excluded.updated_at'
    ).run(
      task.id,
      agentId,
      bindingMode,
      sessionId,
      tokenHash,
      task.leaseGeneration,
      task.leaseExpiresAt ?? nowIso,
      existing?.acquired_at ?? nowIso,
      nowIso
    );
  }

  private deleteLeaseRow(db: Database.Database, taskId: string): void {
    db.prepare('DELETE FROM task_leases WHERE task_id = ?').run(taskId);
  }

  private find(state: TaskFile, id: unknown): TaskRecord {
    const taskId = text(id, 'taskId', true, 100);
    const task = state.tasks.find((entry) => entry.id === taskId);
    if (!task) throw new TaskError('TASK_NOT_FOUND', `Task ${taskId} was not found.`, { taskId });
    return task;
  }

  private requireOwner(
    db: Database.Database,
    task: TaskRecord,
    agentId: string,
    now: Date,
    creds: SessionCredentialsInput
  ): TaskLeaseRow | undefined {
    if (task.owner !== agentId) throw new TaskError('NOT_TASK_OWNER', 'Only the current task owner may update this task.', { owner: task.owner ?? null });
    if (!task.leaseExpiresAt || Date.parse(task.leaseExpiresAt) <= now.getTime()) throw new TaskError('LEASE_EXPIRED', 'Task claim has expired; reacquire it before updating.');
    const row = this.readLeaseRow(db, task.id);
    if (row) {
      if (row.owner_agent_id !== task.owner || row.lease_generation !== task.leaseGeneration) {
        throw new TaskError(
          'OWNERSHIP_CONFLICT',
          'Task lease coordinator state does not match tasks.json; inspect the task and reacquire after expiry or clean release.',
          { taskId: task.id, ledgerGeneration: task.leaseGeneration, coordinatorGeneration: row.lease_generation }
        );
      }
      if (row.binding_mode === 'session') {
        if (row.owner_session_id && !creds.sessionId) {
          throw new TaskError(
            'SESSION_OWNERSHIP_REQUIRED',
            'This task lease is bound to a specific session; pass matching --session / HYPERSABMEMORY_SESSION_ID and ownership credential.',
            { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
          );
        }
        if (row.owner_session_id && creds.sessionId !== row.owner_session_id) {
          throw new TaskError(
            'SESSION_OWNERSHIP_CONFLICT',
            'Session identity does not match the active lease owner.',
            { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
          );
        }
        if (row.lease_token_hash && !creds.leaseToken) {
          throw new TaskError(
            'SESSION_OWNERSHIP_REQUIRED',
            'This task lease requires its session ownership credential (leaseToken).',
            { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
          );
        }
        if (row.lease_token_hash && !constantTimeLeaseTokenMatch(row.lease_token_hash, creds.leaseToken)) {
          throw new TaskError(
            'SESSION_OWNERSHIP_CONFLICT',
            'Lease ownership credential does not match the active session.',
            { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
          );
        }
      } else if (creds.sessionId !== undefined || creds.leaseToken !== undefined) {
        throw new TaskError(
          'SESSION_OWNERSHIP_CONFLICT',
          'This task lease is not bound to the presented session credential.',
          { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
        );
      }
    } else if (creds.sessionId !== undefined || creds.leaseToken !== undefined) {
      throw new TaskError(
        'SESSION_OWNERSHIP_CONFLICT',
        'No matching session lease binding exists for the presented credential.',
        { taskId: task.id, owner: task.owner, leaseGeneration: task.leaseGeneration }
      );
    }
    return row;
  }

  /**
   * Read-only inspection of the coordinator lease binding for a task.
   * Never exposes `owner_session_id` or `lease_token_hash`.
   */
  public inspectLeaseBinding(taskId: string): LeaseBindingInspection {
    const task = this.get(taskId);
    if (!fs.existsSync(this.coordinator)) {
      return { bindingMode: 'none', hasSessionId: false, hasTokenHash: false, mismatchesLedger: false };
    }
    let db: Database.Database | undefined;
    try {
      db = new Database(this.coordinator, { readonly: true, timeout: 2000 });
      const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_leases'").get();
      if (!table) {
        return { bindingMode: 'none', hasSessionId: false, hasTokenHash: false, mismatchesLedger: false };
      }
      const row = this.readLeaseRow(db, task.id);
      if (!row) {
        return { bindingMode: 'none', hasSessionId: false, hasTokenHash: false, mismatchesLedger: false };
      }
      return {
        bindingMode: row.binding_mode,
        ownerAgentId: row.owner_agent_id,
        leaseGeneration: row.lease_generation,
        hasSessionId: Boolean(row.owner_session_id),
        hasTokenHash: Boolean(row.lease_token_hash),
        mismatchesLedger: !task.owner || row.owner_agent_id !== task.owner || row.lease_generation !== task.leaseGeneration
      };
    } catch {
      return { bindingMode: 'none', hasSessionId: false, hasTokenHash: false, mismatchesLedger: false };
    } finally {
      try { db?.close(); } catch {}
    }
  }

  public create(input: CreateTaskInput): TaskRecord {
    const record = keys(input, CREATE_KEYS);
    const rejectDuplicate = rejectDuplicateFlag(record.rejectDuplicateGoal);
    const task = this.buildTask(record, this.clock().toISOString());
    this.validate(task);
    return this.mutate((state) => {
      if (rejectDuplicate) rejectDuplicateUnfinishedGoal(state.tasks, task.goal);
      state.tasks.push(task);
      return task;
    });
  }

  public claim(input: ClaimTaskInput): TaskRecord {
    const record = keys(input, ['taskId', 'agentId', 'action', 'leaseMinutes', 'leaseGeneration', 'sessionId', 'leaseToken']);
    const agentId = text(record.agentId, 'agentId', true, 128);
    const action = record.action ?? 'acquire';
    if (!['acquire', 'renew', 'release'].includes(action as string)) throw new TaskError('INVALID_INPUT', 'Invalid claim action.');
    const leaseMinutes = leaseDuration(record.leaseMinutes);
    const creds = parseSessionCredentials(record);
    return this.mutate((state, db) => {
      const task = this.find(state, record.taskId);
      const now = this.clock();
      const nowIso = now.toISOString();
      if (task.state === 'reported_complete') throw new TaskError('TASK_COMPLETE', 'Reported-complete tasks cannot be claimed again.');
      let existingRow: TaskLeaseRow | undefined;
      if (action === 'release' || action === 'renew') {
        existingRow = this.requireOwner(db, task, agentId, now, creds);
        if (record.leaseGeneration !== task.leaseGeneration) throw new TaskError('OWNERSHIP_CONFLICT', 'Lease generation changed; reacquire ownership.');
      } else {
        // NEVER allow same-name or different-name acquire to silently replace an active unexpired lease.
        const isActiveLease = Boolean(task.owner && task.leaseExpiresAt && Date.parse(task.leaseExpiresAt) > now.getTime());
        if (isActiveLease) {
          throw new TaskError('CLAIM_CONFLICT', 'Task is already claimed.', {
            owner: task.owner,
            leaseExpiresAt: task.leaseExpiresAt,
            leaseGeneration: task.leaseGeneration,
            sameAgent: task.owner === agentId
          });
        }
      }
      if (action === 'release') {
        clearTaskLease(task);
        this.deleteLeaseRow(db, task.id);
      } else {
        if (action === 'acquire') task.leaseGeneration++;
        task.owner = agentId;
        task.leaseExpiresAt = new Date(now.getTime() + leaseMinutes * 60_000).toISOString();
        task.state = 'claimed';
        const bindingMode: 'session' | 'legacy' = action === 'acquire'
          ? (creds.sessionId !== undefined || creds.leaseToken !== undefined ? 'session' : 'legacy')
          : (existingRow?.binding_mode ?? 'legacy');
        this.upsertLeaseRow(db, task, agentId, bindingMode, creds, nowIso, action === 'acquire');
      }
      task.revision++;
      task.updatedAt = nowIso;
      this.step(task, agentId, String(action));
      return task;
    });
  }

  public claimWithSession(input: ClaimTaskInput): { task: TaskRecord; leaseSession?: LeaseSessionReceipt } {
    const action = input.action ?? 'acquire';
    if (action === 'acquire') {
      const sessionId = input.sessionId?.trim() || mintSessionId();
      const leaseToken = input.leaseToken?.trim() || mintLeaseToken();
      const task = this.claim({ ...input, action: 'acquire', sessionId, leaseToken });
      return {
        task,
        leaseSession: {
          sessionId,
          leaseToken,
          leaseGeneration: task.leaseGeneration,
          revision: task.revision,
          bindingMode: 'session'
        }
      };
    }
    return { task: this.claim(input) };
  }

  public createAndClaim(input: CreateAndClaimTaskInput): TaskRecord {
    const record = keys(input, [...CREATE_KEYS, 'agentId', 'leaseMinutes', 'sessionId', 'leaseToken']);
    const agentId = text(record.agentId, 'agentId', true, 128);
    const minutes = leaseDuration(record.leaseMinutes);
    const rejectDuplicate = rejectDuplicateFlag(record.rejectDuplicateGoal);
    const creds = parseSessionCredentials(record);
    return this.mutate((state, db) => {
      const now = this.clock();
      const nowIso = now.toISOString();
      const task = this.buildTask(record, nowIso);
      if (rejectDuplicate) rejectDuplicateUnfinishedGoal(state.tasks, task.goal);
      task.state = 'claimed';
      task.owner = agentId;
      task.leaseGeneration = 1;
      this.step(task, agentId, 'start');
      task.leaseExpiresAt = new Date(now.getTime() + minutes * 60_000).toISOString();
      const bindingMode: 'session' | 'legacy' = creds.sessionId !== undefined || creds.leaseToken !== undefined ? 'session' : 'legacy';
      this.upsertLeaseRow(db, task, agentId, bindingMode, creds, nowIso, true);
      state.tasks.push(task);
      return task;
    });
  }

  public createAndClaimWithSession(input: CreateAndClaimTaskInput): { task: TaskRecord; leaseSession: LeaseSessionReceipt } {
    const sessionId = input.sessionId?.trim() || mintSessionId();
    const leaseToken = input.leaseToken?.trim() || mintLeaseToken();
    const task = this.createAndClaim({ ...input, sessionId, leaseToken });
    return {
      task,
      leaseSession: {
        sessionId,
        leaseToken,
        leaseGeneration: task.leaseGeneration,
        revision: task.revision,
        bindingMode: 'session'
      }
    };
  }

  private buildTask(record: Record<string, unknown>, now: string): TaskRecord {
    return {
      id: `task_${randomUUID()}`,
      schemaVersion: 1,
      goal: text(record.goal, 'goal', true),
      constraints: strings(record.constraints ?? [], 'constraints'),
      acceptanceCriteria: strings(record.acceptanceCriteria, 'acceptanceCriteria', true),
      sourceRefs: this.capture(record.sourceRefs ?? [], 'sourceRefs'),
      decisions: strings(record.decisions ?? [], 'decisions'),
      completedWork: strings(record.completedWork ?? [], 'completedWork'),
      evidenceRefs: [],
      openIssues: strings(record.openIssues ?? [], 'openIssues'),
      blockers: strings(record.blockers ?? [], 'blockers'),
      nextAction: text(record.nextAction ?? '', 'nextAction'),
      summary: text(record.summary ?? '', 'summary'),
      checks: strings(record.checks ?? [], 'checks'),
      revision: 1,
      leaseGeneration: 0,
      state: 'ready',
      createdAt: now,
      updatedAt: now
    };
  }

  public checkpoint(input: CheckpointTaskInput): TaskRecord {
    return this.applyCheckpoint(input, false);
  }

  public checkpointAndRelease(input: CheckpointAndReleaseTaskInput): TaskRecord {
    return this.applyCheckpoint(input, true);
  }

  private applyCheckpoint(input: CheckpointTaskInput, release: boolean): TaskRecord {
    const record = keys(input, CHECKPOINT_KEYS);
    const agentId = text(record.agentId, 'agentId', true, 128);
    const creds = parseSessionCredentials(record);
    if (!Number.isSafeInteger(record.expectedRevision) || (record.expectedRevision as number) < 1) throw new TaskError('INVALID_INPUT', 'expectedRevision must be a positive integer.');
    if (record.state !== undefined && !['claimed', 'blocked', 'reported_complete'].includes(record.state as string)) throw new TaskError('INVALID_INPUT', 'Invalid checkpoint state.');
    return this.mutate((state, db) => {
      const task = this.find(state, record.taskId);
      if (task.revision !== record.expectedRevision) throw new TaskError('REVISION_CONFLICT', 'Task revision changed; reload and reconcile before checkpointing.', {
        expectedRevision: record.expectedRevision, currentRevision: task.revision, currentTask: structuredClone(task)
      });
      const now = this.clock();
      this.requireOwner(db, task, agentId, now, creds);
      if (record.leaseGeneration !== task.leaseGeneration) throw new TaskError('OWNERSHIP_CONFLICT', 'Lease generation changed; reacquire ownership.');
      for (const field of ['decisions', 'completedWork', 'openIssues', 'blockers', 'checks'] as const) {
        if (record[field] !== undefined) task[field] = strings(record[field], field);
      }
      if (record.summary !== undefined) task.summary = text(record.summary, 'summary');
      if (record.nextAction !== undefined) task.nextAction = text(record.nextAction, 'nextAction');
      if (record.sourcePaths !== undefined) task.sourceRefs = this.capture(record.sourcePaths, 'sourcePaths');
      if (record.evidencePaths !== undefined) task.evidenceRefs = this.capture(record.evidencePaths, 'evidencePaths');
      if (record.rejectedApproaches !== undefined) {
        task.quarantines = [...(task.quarantines ?? []), ...this.rejections(record.rejectedApproaches, false)];
      }
      for (const field of ['supersededPaths', 'supersededDecisions'] as const) {
        if (record[field] === undefined) continue;
        const known = field === 'supersededPaths' ? [...task.sourceRefs, ...task.evidenceRefs].map(p => p.path) : task.decisions;
        const replacements = strings(record[field], field);
        if (replacements.some(item => !known.includes(item))) throw new TaskError('INVALID_INPUT', 'Unknown supersession target');
        task[field] = replacements;
      }
      task.state = (record.state as TaskState | undefined) ?? task.state;
      if (task.state === 'reported_complete') {
        if (!task.evidenceRefs.some((ref) => ref.sha256) || !task.checks.length) throw new TaskError('EVIDENCE_REQUIRED', 'Reported completion requires a readable evidence file and a reported check.');
      }
      if (release || task.state === 'reported_complete') {
        clearTaskLease(task);
        this.deleteLeaseRow(db, task.id);
      }
      task.revision++;
      task.updatedAt = now.toISOString();
      this.step(task, agentId, release ? 'handoff' : 'checkpoint');
      return task;
    });
  }

  public get(taskId: string): TaskRecord {
    return structuredClone(this.find(this.load(), taskId));
  }

  public list(): TaskRecord[] {
    return structuredClone(this.load().tasks);
  }
}

function leaseDuration(input: unknown): number {
  const leaseMinutes = input ?? 10;
  if (typeof leaseMinutes !== 'number' || !Number.isFinite(leaseMinutes) || leaseMinutes <= 0 || leaseMinutes > 1440) {
    throw new TaskError('INVALID_INPUT', 'leaseMinutes must be positive and no greater than 1440.');
  }
  return leaseMinutes;
}

function clearTaskLease(task: TaskRecord): void {
  delete task.owner;
  delete task.leaseExpiresAt;
  if (task.state === 'claimed') task.state = 'ready';
}

function rejectDuplicateFlag(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new TaskError('INVALID_INPUT', 'rejectDuplicateGoal must be a boolean.');
  return value;
}

function normalizeGoalKey(goal: string): string {
  return goal.trim().replace(/\s+/g, ' ').toLowerCase();
}

function rejectDuplicateUnfinishedGoal(tasks: TaskRecord[], goal: string): void {
  const goalKey = normalizeGoalKey(goal);
  const existing = tasks.find((entry) => entry.state !== 'reported_complete' && normalizeGoalKey(entry.goal) === goalKey);
  if (existing) {
    throw new TaskError('DUPLICATE_TASK', 'An unfinished task with the same goal already exists.', {
      taskId: existing.id,
      shortId: existing.id.length > 13 ? existing.id.slice(0, 13) : existing.id,
      state: existing.state,
      owner: existing.owner ?? null,
      revision: existing.revision
    });
  }
}
