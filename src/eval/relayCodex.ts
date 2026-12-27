import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { relative, isAbsolute } from 'node:path';

export const PAID_PROVIDER_ENV_RE =
  /^(?:OPENAI_|AZURE_OPENAI_|CODEX_API_KEY$|CODEX_AUTH_JSON$|CODEX_ACCESS_TOKEN$|CODEX_OPENAI_API_KEY$|CODEX_BASE_URL$|CODEX_PROVIDER|ANTHROPIC_|GOOGLE_API_KEY$|GEMINI_API_KEY$|VERTEX_|GOOGLE_APPLICATION_CREDENTIALS$|AWS_BEARER_TOKEN_BEDROCK$|AWS_ACCESS_KEY_ID$|AWS_SECRET_ACCESS_KEY$|AWS_SESSION_TOKEN$|OPENROUTER_|DEEPSEEK_|MISTRAL_|GROQ_|FIREWORKS_|TOGETHER_|XAI_|COHERE_|LITELLM_)/i;

export interface IsolatedCodexHome {
  dir: string;
  authCopied: boolean;
  authArrangement: 'chatgpt-file-backed' | 'unverified';
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

export interface IsolateCodexHomeOptions {
  requireSubscriptionAuth?: boolean;
}

function validateAuthFileForSubscription(authPath: string): void {
  const stat = fs.lstatSync(authPath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw Error('Required subscription authentication file missing for child environment');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
  } catch {
    throw Error('Invalid subscription authentication arrangement for child environment');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('Invalid subscription authentication arrangement for child environment');
  }
  const obj = parsed as Record<string, unknown>;
  for (const apiKeyField of ['OPENAI_API_KEY', 'openai_api_key', 'api_key', 'apiKey']) {
    const val = obj[apiKeyField];
    if (typeof val === 'string' && val.trim().length > 0) {
      throw Error('API-key authentication rejected; subscription-backed auth required');
    }
  }
  if (obj.auth_mode !== undefined && obj.auth_mode !== null) {
    if (typeof obj.auth_mode !== 'string' || obj.auth_mode.trim().toLowerCase() !== 'chatgpt') {
      throw Error('Non-subscription authentication mode rejected');
    }
  }
}

/**
 * Verifies that the actual child environment uses subscription-backed ChatGPT login
 * without exposing credentials, auth contents, or raw CLI output.
 * Does NOT establish remaining subscription capacity or zero incremental cost.
 */
export function verifyChildSubscriptionAuth(executable: string, isolated: IsolatedCodexHome): void {
  if (!isolated.authCopied) {
    throw Error('Required subscription authentication missing for child environment');
  }
  if (['HOME', 'USERPROFILE', 'CODEX_HOME'].some(k => isolated.env[k] !== isolated.dir)) {
    throw Error('Isolated child environment mismatch before subscription auth check');
  }
  if (Object.keys(isolated.env).some(k => PAID_PROVIDER_ENV_RE.test(k))) {
    throw Error('Inherited paid-provider configuration rejected');
  }
  if (Object.keys(isolated.env).some(k => /^(?:HYPERSABMEMORY|HSM)_/i.test(k))) {
    throw Error('Inherited HSM configuration detected in child environment');
  }
  validateAuthFileForSubscription(path.join(isolated.dir, 'auth.json'));
  const probe = spawnSync(executable, ['login', 'status'], {
    cwd: isolated.dir,
    env: isolated.env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000
  });
  const combined = `${probe.stdout ?? ''}\n${probe.stderr ?? ''}`;
  if (probe.error || probe.status !== 0 || !/logged in (?:using|with) chatgpt/i.test(combined)) {
    throw Error('Subscription-backed authentication check failed in child environment');
  }
}

/**
 * Creates a disposable CODEX_HOME containing ONLY the minimum required auth file
 * (zero skills/, zero memories/, zero user AGENTS.md, zero config.toml extensions).
 */
export function createIsolatedCodexHome(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: IsolateCodexHomeOptions = {}
): IsolatedCodexHome {
  if (options.requireSubscriptionAuth && Object.keys(baseEnv).some(k => PAID_PROVIDER_ENV_RE.test(k))) {
    throw Error('Inherited paid-provider configuration rejected');
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-codex-home-'));
  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Best-effort temp cleanup
    }
  };
  const sourceHome = baseEnv.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const sourceAuth = path.join(sourceHome, 'auth.json');
  let authCopied = false;
  try {
    const stat = fs.lstatSync(sourceAuth, { throwIfNoEntry: false });
    if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1) {
      fs.copyFileSync(sourceAuth, path.join(dir, 'auth.json'));
      if (process.platform !== 'win32') {
        try { fs.chmodSync(path.join(dir, 'auth.json'), 0o600); } catch {}
      }
      authCopied = true;
    }
  } catch {
    authCopied = false;
  }

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    CODEX_HOME: dir,
    HOME: dir,
    USERPROFILE: dir
  };
  // Strip any inherited HSM overrides that could skew isolated benchmark runs.
  for (const key of Object.keys(env)) {
    if (/^(?:HYPERSABMEMORY|HSM)_/i.test(key)) {
      delete env[key];
    }
  }
  let authArrangement: IsolatedCodexHome['authArrangement'] = 'unverified';
  if (options.requireSubscriptionAuth) {
    try {
      if (!authCopied) {
        throw Error('Required subscription authentication missing for child environment');
      }
      validateAuthFileForSubscription(path.join(dir, 'auth.json'));
      if (Object.keys(env).some(k => PAID_PROVIDER_ENV_RE.test(k))) {
        throw Error('Inherited paid-provider configuration rejected');
      }
      authArrangement = 'chatgpt-file-backed';
    } catch (err) {
      cleanup();
      throw err;
    }
  }
  return {
    dir,
    authCopied,
    authArrangement,
    env,
    cleanup
  };
}

interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export interface ToolEvent {
  type: string;
  command: string;
  reads: string[];
  writes: string[];
  exitCode?: number;
  durationMs?: number;
  response: number;
  tokens: number | null;
  resultBytes?: number | null;
  fileReadCount?: number;
  repeatedReadCount?: number;
}
export interface SanitizedToolTelemetryItem {
  index: number;
  type: string;
  response: number;
  exitCode: number | null;
  durationMs: number | null;
  resultBytes: number | null;
  fileReadCount: number;
  repeatedReadCount: number;
  writeCount: number;
  tokens: number | null;
}
export interface SanitizedToolTelemetrySummary {
  toolCount: number;
  totalResultBytes: number;
  resultBytesObservableCount: number;
  totalFileReads: number;
  uniqueFilesRead: number;
  repeatedFileReads: number;
  tools: SanitizedToolTelemetryItem[];
}
export interface TelemetryVerification {
  complete: boolean;
  status: 'verified' | 'unverified';
  reason?: string;
  duplicateUsageCount: number;
  toolCount: number;
  responseCount: number;
  unclosedOutputs: number;
}
export interface BenchTurn {
  model: string;
  answer: string;
  tokens: number;
  tools: ToolEvent[];
  responses: (Usage & { calls: number[] })[];
  telemetry?: TelemetryVerification;
  toolTelemetry?: SanitizedToolTelemetrySummary;
}

/**
 * Summarize per-tool telemetry using counts, byte sizes, exit codes, and timings ONLY.
 * Never retains raw commands, file paths, stdout, stderr, or file contents.
 */
export function summarizeToolTelemetry(tools: ToolEvent[]): SanitizedToolTelemetrySummary {
  const seenFiles = new Set<string>();
  let totalResultBytes = 0;
  let resultBytesObservableCount = 0;
  let totalFileReads = 0;
  let repeatedFileReads = 0;
  const items: SanitizedToolTelemetryItem[] = tools.map((op, idx) => {
    const reads = op.reads ?? [];
    let repeated = 0;
    for (const rel of reads) {
      const norm = rel.replaceAll('\\', '/');
      if (seenFiles.has(norm)) repeated += 1;
      else seenFiles.add(norm);
    }
    const resultBytes = typeof op.resultBytes === 'number' && Number.isSafeInteger(op.resultBytes) && op.resultBytes >= 0
      ? op.resultBytes
      : null;
    if (resultBytes !== null) {
      totalResultBytes += resultBytes;
      resultBytesObservableCount += 1;
    }
    totalFileReads += reads.length;
    repeatedFileReads += repeated;
    return {
      index: idx + 1,
      type: op.type,
      response: op.response,
      exitCode: Number.isInteger(op.exitCode) ? op.exitCode! : null,
      durationMs: typeof op.durationMs === 'number' && Number.isFinite(op.durationMs) ? Math.max(0, Math.round(op.durationMs)) : null,
      resultBytes,
      fileReadCount: reads.length,
      repeatedReadCount: repeated,
      writeCount: (op.writes ?? []).length,
      tokens: typeof op.tokens === 'number' && Number.isSafeInteger(op.tokens) ? op.tokens : null
    };
  });
  return {
    toolCount: items.length,
    totalResultBytes,
    resultBytesObservableCount,
    totalFileReads,
    uniqueFilesRead: seenFiles.size,
    repeatedFileReads,
    tools: items
  };
}
export type LaunchObservation = {
  cliVersion?: string;
  childHomeIsolated?: boolean;
  childAuthVerified?: boolean;
  childAuthMode?: 'chatgpt' | 'unverified';
  subscriptionCapacityVerified?: boolean;
  mcpOverrideRequested?: boolean;
  requested?: typeof threadOptions;
  requestedSandbox?: string;
  effectiveSandbox?: string;
  executionReadiness?: string;
  executionSettingsVerified?: boolean;
  actualModel?: string;
  effective?: Record<string, boolean | 'unknown'>;
  injected?: boolean;
  promptSent?: boolean;
  usage?: BenchTurn['responses'][number];
  toolCount?: number;
};
const threadOptions = { ephemeral: true, sandbox: 'workspace-write', approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review' };

export interface BenchRequest {
  expectedCli?: {version:string; sha256:string};
  transport?: { executable: string; args?: string[] };
  requireSubscriptionAuth?: boolean;
  beforeSend?: (message: { method: string; id?: number; params: object | null }) => void;
  onLaunch?: (observation: LaunchObservation) => void;
  cwd: string;
  prompt: string;
  context: string;
  files: string[];
  model?: string;
  observe?: (output: string) => void;
}

import { createHash } from 'node:crypto';

const sandboxConfig = '[windows]\nsandbox = "mxc"\n';

function configureSandbox(dir: string) {
  fs.writeFileSync(path.join(dir, 'config.toml'), sandboxConfig, {flag:'wx', mode:0o600});
}

type ThreadSettings = {
  cwd?: unknown; model?: unknown; thread?: { ephemeral?: unknown; id?: unknown };
  sandbox?: { type?: unknown; networkAccess?: unknown; writableRoots?: unknown };
  approvalPolicy?: unknown; approvalsReviewer?: unknown;
};

function checkSettings(result: ThreadSettings, cwd: string, model: string) {
  const policy = result.sandbox;
  const type = policy?.type;
  const effectiveSandbox = type === 'workspaceWrite' || type === 'readOnly' ||
    type === 'dangerFullAccess' || type === 'externalSandbox' ? type : 'unknown';
  const roots = policy?.writableRoots;
  const checks = {
    requestedSandbox: 'workspace-write', effectiveSandbox,
    effectiveNetworkAccess: typeof policy?.networkAccess === 'boolean' ? policy.networkAccess : 'unknown',
    noAdditionalRoots: Array.isArray(roots) && roots.length === 0,
    cwdMatches: !!cwd && result.cwd === cwd, modelMatches: !!model && result.model === model,
    ephemeral: result.thread?.ephemeral === true, threadPresent: typeof result.thread?.id === 'string' && !!result.thread.id,
    approvalPolicyMatches: result.approvalPolicy === threadOptions.approvalPolicy,
    reviewerMatches: result.approvalsReviewer === threadOptions.approvalsReviewer
  } as const;
  return {...checks, settingsMatch: checks.cwdMatches && checks.modelMatches && checks.ephemeral &&
    checks.threadPresent && checks.approvalPolicyMatches && checks.reviewerMatches && checks.noAdditionalRoots &&
    effectiveSandbox === 'workspaceWrite' && checks.effectiveNetworkAccess === false};
}

function cliVersion(agent: unknown) {
  return typeof agent === 'string' ? /\b(?:codex(?:[-_]cli(?:_rs)?|[-_]app-server)?|hypersabmemory_bench)\/(\d+\.\d+\.\d+(?:-[\w.-]+)?)/i.exec(agent)?.[1] ?? 'unknown' : 'unknown';
}

export interface SandboxCleanupRecord {
  cleaned: boolean;
  attempts: number;
  code: string | null;
  error: string | null;
  pathRetained: boolean;
}

function extractCleanupCode(error: unknown): string | null {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Z0-9_]{2,24}$/.test(code)) return code;
  }
  const msg = String((error as { message?: unknown })?.message ?? error ?? '');
  const m = msg.match(/\b(EBUSY|EPERM|EACCES|ENOENT|ENOTEMPTY|ETIMEDOUT|ENOSPC)\b/);
  return m ? m[1] : null;
}

function sanitizeCleanupError(error: unknown): string {
  const firstLine = String((error as { message?: unknown })?.message ?? error ?? '').split(/\r?\n/)[0] ?? '';
  return firstLine
    .replace(/[A-Za-z]:\\(?:[^\s'"`,;()]+\\)*[^\s'"`,;()]*/g, 'REDACTED_PATH')
    .replace(/\/(?:Users|home|tmp|var|opt|etc|mnt|app|c)\/[^\s'"`,;()]*/gi, 'REDACTED_PATH')
    .replace(/\b(?:sk|pk|ghp|gho|AIza|xoxb|eyJ)[A-Za-z0-9._-]{8,}\b/g, 'REDACTED_SECRET')
    .replace(/Bearer\s+[^\s'"`,;]+/gi, 'Bearer REDACTED_SECRET')
    .replace(/[^A-Za-z0-9 .,!?_:\/=-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160) || 'cleanup error';
}

async function removeDirWithBackoff(
  targetPath: string,
  options: {
    maxCleanupRetries?: number;
    cleanupBackoffMs?: number;
    maxCleanupBackoffMs?: number;
    rmSyncFn?: typeof fs.rmSync;
    sleepFn?: (ms: number) => Promise<void>;
  }
): Promise<SandboxCleanupRecord> {
  const rmSyncFn = options.rmSyncFn ?? fs.rmSync;
  const sleepFn = options.sleepFn ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const maxRetries = Math.max(0, Math.min(options.maxCleanupRetries ?? 6, 20));
  const baseBackoffMs = Math.max(0, Math.min(options.cleanupBackoffMs ?? 150, 2000));
  const maxBackoffMs = Math.max(baseBackoffMs, Math.min(options.maxCleanupBackoffMs ?? 2000, 10000));
  let lastCode: string | null = null;
  let lastError: string | null = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      rmSyncFn(targetPath, { recursive: true, force: true });
      return { cleaned: true, attempts: attempt, code: null, error: null, pathRetained: false };
    } catch (err) {
      lastCode = extractCleanupCode(err);
      lastError = sanitizeCleanupError(err);
      if (attempt <= maxRetries) {
        const delayMs = Math.min(baseBackoffMs * 2 ** (attempt - 1), maxBackoffMs);
        if (delayMs > 0) await sleepFn(delayMs);
      }
    }
  }
  return { cleaned: false, attempts: maxRetries + 1, code: lastCode, error: lastError, pathRetained: true };
}

export async function probeCodexSandbox(request: {
  cwd: string; model: string; executable: string; sha256: string; version: string;
  emptyHome?: boolean; fixture?: string[];
  maxCleanupRetries?: number; cleanupBackoffMs?: number; maxCleanupBackoffMs?: number;
  closeGraceMs?: number; killWaitMs?: number;
  rmSyncFn?: typeof fs.rmSync;
  sleepFn?: (ms: number) => Promise<void>;
  onCleanupFailure?: (cleanup: SandboxCleanupRecord) => void;
}) {
  const digest = createHash('sha256').update(fs.readFileSync(request.executable)).digest('hex');
  if (digest !== request.sha256) throw Error('Sandbox preflight executable drift');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-preflight-'));
  let primaryError: unknown = null;
  let teardownWarning: string | null = null;
  let probeResult: ({
    cliVersion: string; cliSha256: string; readiness: string;
    compatible: boolean; promptSent: false; turnStarted: false;
  } & ReturnType<typeof checkSettings>) | null = null;
  try {
    if (!request.emptyHome) configureSandbox(home);
    const env = {Path:process.env.Path, SystemRoot:process.env.SystemRoot, TMP:os.tmpdir(), TEMP:os.tmpdir(),
      CODEX_HOME:home, HOME:home, USERPROFILE:home, LOCALAPPDATA:home, APPDATA:home};
    const child = spawn(request.executable, request.fixture ?? ['app-server','--stdio','-c','mcp_servers={}'],
      {cwd:request.cwd, env, windowsHide:true, stdio:['pipe','pipe','ignore']});
    const closed = new Promise<void>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('close', () => resolve());
    });
    let failed = false;
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    const timer = setTimeout(() => { failed = true; try { child.kill(); } catch {} }, 15000);
    const send = (method:string,id?:number,params?:object) => {
      try { child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n'); }
      catch { failed = true; }
    };
    const rl = createInterface({input:child.stdout});
    let version = 'unknown', readiness = 'unknown', next = 1;
    try {
      send('initialize',1,{clientInfo:{name:'hypersabmemory_bench',version:'1'}});
      for await (const line of rl) {
        let msg: {id?: number; method?: string; error?: unknown; result?: Record<string, unknown>};
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          throw Error('Sandbox preflight malformed RPC response');
        }
        const {id,method,error,result} = msg;
        if (method && id == null) continue;
        if (method || error || id !== next++) break;
        if (id === 1) {
          version = cliVersion(result?.userAgent as string | undefined);
          if (version === 'unknown' || version !== request.version) throw Error('Sandbox preflight version drift');
          send('initialized');
          send('windowsSandbox/readiness',2);
        } else if (id === 2) {
          const s = result?.status;
          if (s === 'ready' || s === 'notConfigured' || s === 'updateRequired') readiness = s;
          send('thread/start',3,{cwd:request.cwd,model:request.model,...threadOptions});
        } else if (id === 3 && !failed) {
          const settings = checkSettings(result ?? {},request.cwd,request.model);
          probeResult = {cliVersion:version, cliSha256:digest, readiness, ...settings,
            compatible: readiness === 'ready' && settings.settingsMatch, promptSent:false, turnStarted:false};
          break;
        }
      }
      if (!probeResult) throw Error('Incomplete sandbox preflight');
    } finally {
      clearTimeout(timer);
      rl.close();
      try { child.stdin.end(); } catch {}
      const closeGraceMs = Math.max(20, Math.min(request.closeGraceMs ?? 1500, 10000));
      const killWaitMs = Math.max(20, Math.min(request.killWaitMs ?? 1500, 10000));
      const waitClosed = (ms: number) => new Promise<boolean>(resolve => {
        let done = false;
        const finish = (ok: boolean) => { if (!done) { done = true; clearTimeout(t); resolve(ok); } };
        const t = setTimeout(() => finish(false), ms);
        closed.then(() => finish(true), () => finish(true));
      });
      if (!(await waitClosed(closeGraceMs))) {
        try { child.kill(); } catch {}
        if (!(await waitClosed(killWaitMs))) {
          teardownWarning = 'preflight-child-exit-timeout';
        }
      }
    }
  } catch (err) {
    primaryError = err;
  }
  const cleanup = await removeDirWithBackoff(home, request);
  if (!cleanup.cleaned) request.onCleanupFailure?.(cleanup);
  if (primaryError !== null) {
    if (primaryError && typeof primaryError === 'object') {
      if (!cleanup.cleaned) {
        (primaryError as { cleanupFailure?: SandboxCleanupRecord }).cleanupFailure = cleanup;
      }
      if (teardownWarning) {
        (primaryError as { teardownWarning?: string }).teardownWarning = teardownWarning;
      }
    }
    throw primaryError;
  }
  if (!probeResult) throw Error('Incomplete sandbox preflight');
  return {
    ...probeResult,
    cleanup,
    ...(teardownWarning ? { teardownWarning } : {})
  };
}

type Item = {
  id?: string; type: string; text?: string; command?: string; status?: string; phase?: string | null;
  exitCode?: number; durationMs?: number; aggregatedOutput?: string;
  commandActions?: { type: string; path?: string }[];
  changes?: { path: string }[];
};
const toolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'webSearch', 'imageView', 'imageGeneration']);

// Keep protocol reads and explicit shell reads separate from incidental runtime imports.
function readPaths(item: Item, request: BenchRequest) {
  const files = new Set<string>();
  for (const action of item.commandActions ?? []) {
    if (action.type === 'read' && action.path) {
      const path = isAbsolute(action.path) ? relative(request.cwd, action.path) : action.path;
      files.add(path.replaceAll('\\', '/'));
    }
  }
  for (const segment of (item.command ?? '').replaceAll('\\', '/').split(/[;\n|&]/)) {
    if (!/\b(Get-Content|gc|cat|type|head|tail|more|readFileSync|read_text|readFile)\b/i.test(segment)) continue;
    for (const file of request.files) if (segment.includes(file)) files.add(file);
  }
  return [...files];
}

/** A provider response can launch several operations. Never apportion its usage across them. */
export class RelayTrace {
  private readonly operations = new Map<string, ToolEvent>();
  private readonly pending = new Set<string>();
  private readonly responses: BenchTurn['responses'] = [];
  private readonly group: number[] = [];
  private readonly currentEpochTools = new Set<string>();
  private readonly completedToolsInEpoch = new Set<string>();
  private readonly startedMessages = new Set<string>();
  private readonly completedMessages = new Set<string>();
  private readonly messageStartedBeforeToolCompleted = new Set<string>();
  private readonly seenUsageSnapshots = new Map<string, string>();
  private anonMessageSeq = 0;
  private awaitingUsage = false;
  private duplicateUsageCount = 0;
  private unverifiedReason: string | null = null;
  private turnId = '';
  private answer = '';
  private tokens = 0;
  private input = 0;
  private output = 0;

  constructor(private readonly request: BenchRequest) {}

  private checkTurnId(turnId?: string) {
    if (!turnId) return;
    if (!this.turnId) this.turnId = turnId;
    else if (this.turnId !== turnId) {
      this.unverifiedReason ??= 'Turn ID mismatch in protocol notification stream';
    }
  }

  item(item: Item, completed: boolean, turnId?: string) {
    this.checkTurnId(turnId);
    if (item.type === 'agentMessage') {
      const msgKey = item.id && item.id.length > 0 ? item.id : null;
      if (!completed) {
        if (msgKey) {
          this.startedMessages.add(msgKey);
          if (this.completedToolsInEpoch.size === 0) {
            this.messageStartedBeforeToolCompleted.add(msgKey);
          }
          if (!this.completedMessages.has(msgKey)) {
            this.awaitingUsage = true;
          }
        } else {
          this.awaitingUsage = true;
        }
        return;
      }
      const key = msgKey ?? `__anon_msg_${++this.anonMessageSeq}`;
      if (msgKey && this.completedMessages.has(msgKey)) {
        return; // Idempotent duplicate item/completed for an already observed agentMessage.
      }
      this.completedMessages.add(key);
      if (item.text) {
        this.answer = item.text;
        this.awaitingUsage = true;
        if (this.completedToolsInEpoch.size > 0) {
          const startedEarlier = msgKey !== null && this.messageStartedBeforeToolCompleted.has(msgKey);
          if (item.phase === 'final_answer' || !startedEarlier) {
            this.unverifiedReason ??= 'Post-tool agentMessage observed without intervening usage update';
          }
        }
      }
      return;
    }
    if (!toolTypes.has(item.type)) return;
    if (!item.id) {
      this.unverifiedReason ??= 'Tool item missing protocol identifier';
      throw Error('Incomplete Codex usage sequence: tool item missing identifier');
    }
    if (!this.operations.has(item.id)) {
      this.operations.set(item.id, {
        type: item.type, command: item.command ?? '', reads: [], writes: [],
        response: this.responses.length + 1, tokens: null
      });
      this.pending.add(item.id);
      this.group.push(this.operations.size);
      this.currentEpochTools.add(item.id);
      this.awaitingUsage = true;
      this.request.onLaunch?.({ toolCount: this.operations.size });
    }
    if (!completed || !this.pending.delete(item.id)) return;
    if (item.type === 'commandExecution' && !Number.isInteger(item.exitCode)) throw Error('Blocked command or missing exit status');
    if (item.status === 'declined') throw Error('Declined tool operation');
    if (this.currentEpochTools.has(item.id)) {
      this.completedToolsInEpoch.add(item.id);
    }
    const op = this.operations.get(item.id)!;
    op.exitCode = item.exitCode;
    op.durationMs = item.durationMs;
    op.reads = readPaths(item, this.request);
    op.writes = (item.changes ?? []).map(({ path }) =>
      (isAbsolute(path) ? relative(this.request.cwd, path) : path).replaceAll('\\', '/'));
    op.resultBytes = typeof item.aggregatedOutput === 'string'
      ? Buffer.byteLength(item.aggregatedOutput, 'utf8')
      : null;
    op.fileReadCount = op.reads.length;
    this.request.observe?.(item.aggregatedOutput ?? '');
  }

  usage(total: Usage, last: Usage, turnId?: string) {
    this.checkTurnId(turnId);
    const tokens = total.inputTokens + total.outputTokens;
    if (![total.inputTokens, total.outputTokens, last.inputTokens, last.outputTokens, last.cachedInputTokens, tokens]
      .every(n => Number.isSafeInteger(n) && n >= 0) || last.cachedInputTokens > last.inputTokens) {
      this.unverifiedReason ??= 'Invalid usage counters';
      throw Error('Incomplete Codex usage sequence');
    }
    const totalKey = `${total.inputTokens}:${total.outputTokens}`;
    const lastKey = `${last.inputTokens}:${last.outputTokens}:${last.cachedInputTokens}`;
    const priorSnapshot = this.seenUsageSnapshots.get(totalKey);
    if (priorSnapshot !== undefined) {
      if (priorSnapshot !== lastKey) {
        this.unverifiedReason ??= 'Conflicting duplicate usage notification';
        throw Error('Incomplete Codex usage sequence: conflicting duplicate usage notification');
      }
      this.duplicateUsageCount += 1;
      return;
    }
    if (total.inputTokens === 0 && total.outputTokens === 0) {
      if (last.inputTokens === 0 && last.outputTokens === 0 && last.cachedInputTokens === 0 && this.responses.length === 0) {
        this.duplicateUsageCount += 1;
        return;
      }
      this.unverifiedReason ??= 'Zero cumulative usage with non-zero response delta';
      throw Error('Incomplete Codex usage sequence');
    }
    if (total.inputTokens < this.input || total.outputTokens < this.output) {
      this.unverifiedReason ??= 'Out-of-order cumulative usage notification';
      throw Error('Incomplete Codex usage sequence: out-of-order usage notification');
    }
    if (total.inputTokens === this.input && total.outputTokens === this.output) {
      this.unverifiedReason ??= 'Conflicting duplicate usage notification';
      throw Error('Incomplete Codex usage sequence: conflicting duplicate usage notification');
    }
    if (last.inputTokens === 0) {
      this.unverifiedReason ??= 'Response usage reported zero input tokens';
      throw Error('Incomplete Codex usage sequence');
    }
    if (total.inputTokens - this.input !== last.inputTokens || total.outputTokens - this.output !== last.outputTokens) {
      this.unverifiedReason ??= 'Usage delta mismatch or missing intermediate usage';
      throw Error('Incomplete Codex usage sequence: usage delta mismatch');
    }
    this.seenUsageSnapshots.set(totalKey, lastKey);
    this.input = total.inputTokens;
    this.output = total.outputTokens;
    const calls = this.group.splice(0);
    this.currentEpochTools.clear();
    this.completedToolsInEpoch.clear();
    this.messageStartedBeforeToolCompleted.clear();
    this.awaitingUsage = false;
    if (calls.length === 1) [...this.operations.values()][calls[0] - 1].tokens = tokens - this.tokens;
    this.responses.push({ calls, inputTokens: last.inputTokens, outputTokens: last.outputTokens, cachedInputTokens: last.cachedInputTokens });
    this.tokens = tokens;
    this.request.onLaunch?.({ usage: this.responses[this.responses.length - 1] });
  }

  reconcileTurnItems(items: unknown) {
    if (!Array.isArray(items)) return;
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Item;
      if (item.type === 'agentMessage') {
        if (item.id && !this.completedMessages.has(item.id)) {
          this.unverifiedReason ??= 'Turn completed with unobserved agentMessage item';
        } else if (!item.id && item.text && this.completedMessages.size === 0) {
          this.unverifiedReason ??= 'Turn completed with unobserved agentMessage item';
        }
      } else if (toolTypes.has(item.type)) {
        if (!item.id || !this.operations.has(item.id)) {
          this.unverifiedReason ??= 'Turn completed with unobserved tool item';
        }
      }
    }
  }

  getTelemetryStatus(): TelemetryVerification {
    const unclosedOutputs = (this.awaitingUsage ? 1 : 0) + this.group.length + this.pending.size;
    let reason = this.unverifiedReason ?? undefined;
    if (!reason) {
      if (!this.answer) reason = 'Missing completed agentMessage';
      else if (!this.tokens || !this.responses.length) reason = 'Missing usage telemetry';
      else if (this.group.length) reason = 'Unclosed tool calls without usage update';
      else if (this.pending.size) reason = 'Pending tool execution at turn completion';
      else if (this.awaitingUsage) reason = 'Missing terminal usage for completed agent output';
    }
    const complete = !reason;
    return {
      complete,
      status: complete ? 'verified' : 'unverified',
      ...(reason ? { reason } : {}),
      duplicateUsageCount: this.duplicateUsageCount,
      toolCount: this.operations.size,
      responseCount: this.responses.length,
      unclosedOutputs
    };
  }

  finish(model: string): BenchTurn {
    const telemetry = this.getTelemetryStatus();
    if (!telemetry.complete) {
      throw Error(`Incomplete Codex usage sequence: ${telemetry.reason ?? 'unverified telemetry'}`);
    }
    const tools = [...this.operations.values()];
    const toolTelemetry = summarizeToolTelemetry(tools);
    for (let i = 0; i < tools.length; i += 1) {
      tools[i].repeatedReadCount = toolTelemetry.tools[i].repeatedReadCount;
    }
    return { model, answer: this.answer, tokens: this.tokens, tools, responses: this.responses, telemetry, toolTelemetry };
  }
}

/** Use ephemeral stdio threads so token accounting includes each model response, including the final answer. */
export async function runCodex(request: BenchRequest): Promise<BenchTurn> {
  const requireSubscriptionAuth = request.requireSubscriptionAuth === true;
  if (requireSubscriptionAuth) {
    const exe = request.transport?.executable;
    if (!exe || !path.isAbsolute(exe) || request.transport?.args || !request.expectedCli?.version ||
        createHash('sha256').update(fs.readFileSync(exe)).digest('hex') !== request.expectedCli.sha256)
      throw Error('Executable configuration drift');
  }
  const isolated = createIsolatedCodexHome(process.env, { requireSubscriptionAuth });
  try {
    if (requireSubscriptionAuth) {
      if (process.platform === 'win32') configureSandbox(isolated.dir);
      verifyChildSubscriptionAuth(request.transport?.executable ?? 'codex', isolated);
    }
    return await runIsolated(request, isolated);
  } finally {
    isolated.cleanup();
  }
}

async function runIsolated(request: BenchRequest, isolated: IsolatedCodexHome): Promise<BenchTurn> {
  const child = spawn(request.transport?.executable ?? 'codex', request.transport?.args ?? ['app-server', '--stdio', '-c', 'mcp_servers={}'], {
    cwd: request.cwd, env: isolated.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const trace = new RelayTrace(request);
  let model = '', threadId = '', failure: Error | undefined;
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure = error; });
  const timer = setTimeout(() => { failure = Error('Codex turn timed out'); child.kill(); }, 360_000);
  const send = (method: string, id?: number, params: object | null = {}) => {
    request.beforeSend?.({ method, id, params });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  };
  const strict = request.requireSubscriptionAuth === true;
  let expectedId = 1;
  const start = () => {
    expectedId = 4;
    send('turn/start', 4, { threadId, input: [{ type: 'text', text: request.prompt }] });
    request.onLaunch?.({ promptSent: true });
  };
  try {
    request.onLaunch?.({ requested: { ...threadOptions }, mcpOverrideRequested: true,
      childHomeIsolated: ['HOME', 'USERPROFILE', 'CODEX_HOME'].every(k => isolated.env[k] === isolated.dir)
        && !Object.keys(isolated.env).some(k => /^(?:HYPERSABMEMORY|HSM)_/i.test(k)),
      ...(request.requireSubscriptionAuth ? {
        childAuthVerified: true,
        childAuthMode: 'chatgpt' as const,
        subscriptionCapacityVerified: false
      } : {}) });
    send('initialize', 1, { clientInfo: { name: 'hypersabmemory_bench', version: '1' } });
    for await (const line of createInterface({ input: child.stdout })) {
      const { method, id, params, result, error } = JSON.parse(line);
      if (error) throw Error('Codex RPC: ' + error.message);
      if (method && id != null) throw Error('Interactive request requires review: ' + method);
      if (strict && id != null && id !== expectedId) throw Error('RPC configuration drift');
      if (strict && id === 4) expectedId = -1;
      if (id === 1) {
        send('initialized');
        const version = cliVersion(result?.userAgent);
        request.onLaunch?.({cliVersion:version});
        if (strict) {
          if (version === 'unknown' || version !== request.expectedCli?.version) throw Error('CLI configuration drift');
          expectedId = 5;
          send('windowsSandbox/readiness',5,null);
          continue;
        }
        send('thread/start', 2, { cwd: request.cwd, model: request.model, ...threadOptions });
      } else if (strict && id === 5) {
        const status = result?.status;
        const executionReadiness = ['ready','notConfigured','updateRequired'].includes(status) ? status : 'unknown';
        request.onLaunch?.({executionReadiness});
        if (executionReadiness !== 'ready') throw Error('Execution sandbox configuration drift');
        expectedId = 2;
        send('thread/start', 2, { cwd: request.cwd, model: request.model, ...threadOptions });
      } else if (id === 2) {
        model = result.model;
        if (strict) {
          const settings = checkSettings(result,request.cwd,request.model ?? '');
          request.onLaunch?.({requestedSandbox:settings.requestedSandbox,effectiveSandbox:settings.effectiveSandbox,
            executionSettingsVerified:settings.settingsMatch});
          if (!settings.settingsMatch) throw Error('Observable configuration drift');
        }
        const agrees = (value: unknown, expected: unknown) => value == null ? 'unknown' : value === expected;
        const effective = {
          cwd: agrees(result.cwd, request.cwd), ephemeral: agrees(result.thread?.ephemeral, true),
          sandbox: agrees(result.sandbox?.type, 'workspaceWrite'),
          approvalPolicy: agrees(result.approvalPolicy, threadOptions.approvalPolicy),
          approvalsReviewer: agrees(result.approvalsReviewer, threadOptions.approvalsReviewer),
          tools: 'unknown', hostInstructions: 'unknown'
        } as const;
        request.onLaunch?.({ actualModel: model ?? 'unknown', injected: false, effective });
        if (Object.values(effective).includes(false)) throw Error('Observable configuration drift');
        threadId = result.thread.id;
        if (request.model && model !== request.model) throw Error('Model changed during paired run');
        if (request.context) {
          expectedId = 3;
          send('thread/inject_items', 3, { threadId, items: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: request.context }] }] });
        } else start();
      } else if (id === 3) {
        request.onLaunch?.({ injected: true });
        start();
      }
      else if (params?.threadId === threadId && threadId) {
        if (method === 'item/started' || method === 'item/completed') trace.item(params.item, method === 'item/completed', params.turnId);
        if (method === 'thread/tokenUsage/updated') {
          if (!params.tokenUsage?.total || !params.tokenUsage.last) throw Error('Incomplete Codex usage sequence');
          trace.usage(params.tokenUsage.total, params.tokenUsage.last, params.turnId);
        }
        if (method === 'turn/completed') {
          if (params.turn.status !== 'completed') throw Error(params.turn.error?.message ?? 'Codex turn failed');
          if (failure) throw failure;
          trace.reconcileTurnItems(params.turn.items);
          return trace.finish(model);
        }
      }
    }
    throw failure ?? Error('Codex exited before completing the turn');
  } finally {
    clearTimeout(timer);
    // Windows retains the checkout as the child's working directory until process exit.
    child.stdin.end();
    const forceExit = setTimeout(() => child.kill(), 1500);
    try { await closed; } finally {
      clearTimeout(forceExit);
    }
  }
}
