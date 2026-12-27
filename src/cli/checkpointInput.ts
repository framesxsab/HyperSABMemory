/**
 * HyperSABMemory — Structured checkpoint input (`task checkpoint --input <file|->`).
 * Parses a bounded JSON document into the existing CheckpointTaskWorkflowInput and
 * applies it through checkpointTask/releaseTask, so revision fencing, lease ownership,
 * stale-ref guards, and explicit decision promotion are enforced unchanged.
 * Checkpoint data is only ever parsed as data: nothing in it is executed.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  checkpointTask,
  TaskWorkflowError,
  type CheckpointTaskWorkflowInput,
  type CheckpointTaskWorkflowResult
} from './taskWorkflow.js';
import { validatePromotionItems, type CheckpointPromotionItem } from '../harness/experiencePromotion.js';

export const MAX_CHECKPOINT_INPUT_BYTES = 64 * 1024;
const MAX_ITEMS = 64;
const MAX_TEXT = 2400;

const STRING_FIELDS = { task: 100, agent: 128, summary: MAX_TEXT, next: MAX_TEXT } as const;
const ARRAY_FIELDS = ['decisions', 'done', 'issues', 'blockers', 'checks', 'sources', 'evidence', 'supersededPaths', 'supersededDecisions'] as const;
const BOOLEAN_FIELDS = ['clearIssues', 'clearBlockers', 'complete', 'replace', 'rememberDecisions', 'release'] as const;
const ALLOWED_FIELDS = [...Object.keys(STRING_FIELDS), ...ARRAY_FIELDS, ...BOOLEAN_FIELDS, 'revision', 'state', 'rememberItems', 'rejectedApproaches'];
const STATES = ['claimed', 'blocked', 'reported_complete'] as const;

export interface StructuredCheckpoint {
  task?: string;
  agent?: string;
  revision?: number;
  release: boolean;
  input: CheckpointTaskWorkflowInput;
}

export interface StructuredCheckpointResult extends CheckpointTaskWorkflowResult {
  released: boolean;
}

export interface ReadCheckpointInputOptions {
  /** Injectable stdin reader (tests); defaults to a bounded synchronous read of fd 0. */
  readStdin?: (limit: number) => Buffer;
}

function invalid(message: string, details: Record<string, unknown> = {}): TaskWorkflowError {
  return new TaskWorkflowError('INVALID_INPUT', message, details);
}

function isContained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function readStdinBounded(limit: number): Buffer {
  if (process.stdin.isTTY) {
    throw invalid('`--input -` expects JSON piped on stdin; pipe a document or pass --input <file>.');
  }
  const chunks: Buffer[] = [];
  const buffer = Buffer.alloc(16 * 1024);
  let total = 0;
  for (;;) {
    let read: number;
    try {
      read = fs.readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EOF') break;
      if (code === 'EAGAIN') throw invalid('stdin is not readable synchronously here; pass --input <file> instead.');
      throw error;
    }
    if (read === 0) break;
    total += read;
    if (total > limit) throw invalid(`Checkpoint input exceeds ${limit} bytes.`, { limit });
    chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
  return Buffer.concat(chunks);
}

function readWorkspaceFile(workspaceDir: string, spec: string, limit: number): Buffer {
  const lexicalRoot = path.resolve(workspaceDir);
  const realRoot = fs.realpathSync.native(workspaceDir);
  const lexical = path.resolve(lexicalRoot, spec);
  if (!isContained(lexicalRoot, lexical) || lexical === lexicalRoot) {
    throw new TaskWorkflowError('INPUT_PATH_ESCAPES', `Checkpoint input must be a file inside the workspace: ${spec}`, { input: spec });
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lexical);
  } catch {
    throw new TaskWorkflowError('INPUT_NOT_FOUND', `Checkpoint input file not found: ${spec}`, { input: spec });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new TaskWorkflowError('INPUT_PATH_ESCAPES', `Checkpoint input must be a regular file (not a symlink or directory): ${spec}`, { input: spec });
  }
  if (!isContained(realRoot, fs.realpathSync.native(lexical))) {
    throw new TaskWorkflowError('INPUT_PATH_ESCAPES', `Checkpoint input resolves outside the workspace: ${spec}`, { input: spec });
  }
  if (stat.size > limit) throw invalid(`Checkpoint input exceeds ${limit} bytes.`, { limit, size: stat.size });
  const fd = fs.openSync(lexical, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size > limit) throw invalid(`Checkpoint input exceeds ${limit} bytes.`, { limit, size });
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const read = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** Decodes UTF-8 (with or without BOM) and UTF-16LE with BOM, which Windows PowerShell 5.1 `Out-File` writes by default. */
export function decodeCheckpointBytes(bytes: Buffer): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le');
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    throw invalid('UTF-16BE checkpoint input is not supported; save the file as UTF-8.');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid('Checkpoint input is not valid UTF-8.');
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readCheckpointInput(workspaceDir: string, spec: string, options: ReadCheckpointInputOptions = {}): StructuredCheckpoint {
  const trimmed = spec.trim();
  if (!trimmed) throw invalid('--input requires a workspace-relative JSON file path or "-" for stdin.');
  const bytes = trimmed === '-'
    ? (options.readStdin ?? readStdinBounded)(MAX_CHECKPOINT_INPUT_BYTES)
    : readWorkspaceFile(workspaceDir, trimmed, MAX_CHECKPOINT_INPUT_BYTES);
  if (bytes.length > MAX_CHECKPOINT_INPUT_BYTES) throw invalid(`Checkpoint input exceeds ${MAX_CHECKPOINT_INPUT_BYTES} bytes.`);
  return parseCheckpointInput(decodeCheckpointBytes(bytes));
}

function readString(record: Record<string, unknown>, key: keyof typeof STRING_FIELDS): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  const max = STRING_FIELDS[key];
  if (typeof value !== 'string' || value.includes('\0') || value.length > max) {
    throw invalid(`"${key}" must be a string of at most ${max} characters.`, { field: key });
  }
  return value;
}

function readStrings(record: Record<string, unknown>, key: (typeof ARRAY_FIELDS)[number]): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ITEMS) {
    throw invalid(`"${key}" must be an array of at most ${MAX_ITEMS} strings.`, { field: key });
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || !item.trim() || item.includes('\0') || item.length > MAX_TEXT) {
      throw invalid(`"${key}[${index}]" must be a non-empty string of at most ${MAX_TEXT} characters.`, { field: key, index });
    }
    return item;
  });
}

function readBoolean(record: Record<string, unknown>, key: (typeof BOOLEAN_FIELDS)[number]): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid(`"${key}" must be true or false.`, { field: key });
  return value;
}

/** Strictly validates a checkpoint document: object root, allowlisted keys, typed and bounded values. */
export function parseCheckpointInput(text: string): StructuredCheckpoint {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw invalid(`Checkpoint input is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('Checkpoint input must be a JSON object.');
  }
  const record = raw as Record<string, unknown>;
  const unknownFields = Object.keys(record).filter((key) => !ALLOWED_FIELDS.includes(key));
  if (unknownFields.length > 0) {
    throw invalid(`Unknown checkpoint input field(s): ${unknownFields.join(', ')}. Allowed: ${ALLOWED_FIELDS.join(', ')}.`, { unknownFields });
  }

  let revision: number | undefined;
  if (record.revision !== undefined) {
    if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 1) {
      throw invalid('"revision" must be a positive integer.', { field: 'revision' });
    }
    revision = record.revision as number;
  }

  let state: CheckpointTaskWorkflowInput['state'];
  if (record.state !== undefined) {
    if (typeof record.state !== 'string' || !(STATES as readonly string[]).includes(record.state)) {
      throw invalid(`"state" must be one of: ${STATES.join(', ')}.`, { field: 'state' });
    }
    state = record.state as CheckpointTaskWorkflowInput['state'];
  }

  let rememberItems: CheckpointPromotionItem[] | undefined;
  if (record.rememberItems !== undefined) {
    try {
      rememberItems = validatePromotionItems(record.rememberItems, 'rememberItems');
    } catch (err) {
      throw invalid(err instanceof Error ? err.message : String(err), { field: 'rememberItems' });
    }
  }

  const input: CheckpointTaskWorkflowInput = {
    summary: readString(record, 'summary'),
    nextAction: readString(record, 'next'),
    decisions: readStrings(record, 'decisions'),
    completedWork: readStrings(record, 'done'),
    openIssues: readStrings(record, 'issues'),
    blockers: readStrings(record, 'blockers'),
    checks: readStrings(record, 'checks'),
    rejectedApproaches: record.rejectedApproaches as CheckpointTaskWorkflowInput['rejectedApproaches'],
    supersededPaths: readStrings(record, 'supersededPaths'),
    supersededDecisions: readStrings(record, 'supersededDecisions'),
    sourcePaths: readStrings(record, 'sources'),
    evidencePaths: readStrings(record, 'evidence'),
    clearIssues: readBoolean(record, 'clearIssues') === true,
    clearBlockers: readBoolean(record, 'clearBlockers') === true,
    complete: readBoolean(record, 'complete') === true,
    replace: readBoolean(record, 'replace') === true,
    rememberDecisions: readBoolean(record, 'rememberDecisions') === true,
    ...(rememberItems !== undefined ? { rememberItems } : {}),
    state
  };

  return {
    task: readString(record, 'task'),
    agent: readString(record, 'agent'),
    revision,
    release: readBoolean(record, 'release') === true,
    input
  };
}

function mergeScalar<T>(field: string, fromFlag: T | undefined, fromInput: T | undefined): T | undefined {
  if (fromFlag !== undefined && fromInput !== undefined && fromFlag !== fromInput) {
    throw invalid(`"${field}" differs between command-line flag and checkpoint input; supply it once.`, { field });
  }
  return fromFlag ?? fromInput;
}

/**
 * Applies a structured checkpoint through the existing workflow functions.
 * `release: true` checkpoints and releases the lease atomically in a single
 * TaskLedger mutation (`checkpointAndRelease`). Completion already ends the lease.
 */
export function applyStructuredCheckpoint(
  workspaceDir: string,
  structured: StructuredCheckpoint,
  flags: { selector?: string; agent?: string; sessionId?: string; leaseToken?: string; leaseGeneration?: number; revision?: number } = {}
): StructuredCheckpointResult {
  const selector = mergeScalar('task', flags.selector, structured.task);
  const agent = mergeScalar('agent', flags.agent, structured.agent);
  const revision = mergeScalar('revision', flags.revision, structured.revision);

  const result = checkpointTask(workspaceDir, selector, {
    ...structured.input,
    agent,
    ...(flags.sessionId !== undefined ? { sessionId: flags.sessionId } : {}),
    ...(flags.leaseToken !== undefined ? { leaseToken: flags.leaseToken } : {}),
    ...(flags.leaseGeneration !== undefined ? { leaseGeneration: flags.leaseGeneration } : {}),
    revision,
    release: structured.release
  });
  return { ...result, released: structured.release || result.task.state === 'reported_complete' };
}
