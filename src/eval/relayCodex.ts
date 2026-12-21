import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { relative, isAbsolute } from 'node:path';

export interface IsolatedCodexHome {
  dir: string;
  authCopied: boolean;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

/**
 * Creates a disposable CODEX_HOME containing ONLY the minimum required auth file
 * (zero skills/, zero memories/, zero user AGENTS.md, zero config.toml extensions).
 */
export function createIsolatedCodexHome(baseEnv: NodeJS.ProcessEnv = process.env): IsolatedCodexHome {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hsm-codex-home-'));
  const sourceHome = baseEnv.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const sourceAuth = path.join(sourceHome, 'auth.json');
  let authCopied = false;
  try {
    const stat = fs.lstatSync(sourceAuth, { throwIfNoEntry: false });
    if (stat && stat.isFile() && !stat.isSymbolicLink()) {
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
    if (key.startsWith('HYPERSABMEMORY_')) {
      delete env[key];
    }
  }
  return {
    dir,
    authCopied,
    env,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // Best-effort temp cleanup
      }
    }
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
}
export interface BenchTurn {
  model: string;
  answer: string;
  tokens: number;
  tools: ToolEvent[];
  responses: (Usage & { calls: number[] })[];
}
export interface BenchRequest {
  cwd: string;
  prompt: string;
  context: string;
  files: string[];
  model?: string;
  observe?: (output: string) => void;
}

type Item = {
  id: string; type: string; text?: string; command?: string; status?: string;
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
  private answer = '';
  private tokens = 0;

  constructor(private readonly request: BenchRequest) {}

  item(item: Item, completed: boolean) {
    if (completed && item.type === 'agentMessage' && item.text) this.answer = item.text;
    if (!toolTypes.has(item.type)) return;
    if (!this.operations.has(item.id)) {
      this.operations.set(item.id, {
        type: item.type, command: item.command ?? '', reads: [], writes: [],
        response: this.responses.length + 1, tokens: null
      });
      this.pending.add(item.id);
      this.group.push(this.operations.size);
    }
    if (!completed || !this.pending.delete(item.id)) return;
    if (item.type === 'commandExecution' && !Number.isInteger(item.exitCode)) throw Error('Blocked command or missing exit status');
    if (item.status === 'declined') throw Error('Declined tool operation');
    const op = this.operations.get(item.id)!;
    op.exitCode = item.exitCode;
    op.durationMs = item.durationMs;
    op.reads = readPaths(item, this.request);
    op.writes = (item.changes ?? []).map(({ path }) =>
      (isAbsolute(path) ? relative(this.request.cwd, path) : path).replaceAll('\\', '/'));
    this.request.observe?.(item.aggregatedOutput ?? '');
  }

  usage(total: Usage, last: Usage) {
    const tokens = total.inputTokens + total.outputTokens;
    if (tokens === this.tokens) return;
    if (![last.inputTokens, last.outputTokens, last.cachedInputTokens, tokens].every(n => Number.isSafeInteger(n) && n >= 0) ||
        tokens - this.tokens !== last.inputTokens + last.outputTokens) throw Error('Incomplete Codex usage sequence');
    const calls = this.group.splice(0);
    if (calls.length === 1) [...this.operations.values()][calls[0] - 1].tokens = tokens - this.tokens;
    this.responses.push({ calls, inputTokens: last.inputTokens, outputTokens: last.outputTokens, cachedInputTokens: last.cachedInputTokens });
    this.tokens = tokens;
  }

  finish(model: string): BenchTurn {
    if (!this.answer || !this.tokens || !this.operations.size || this.group.length || this.pending.size) {
      throw Error('Incomplete Codex turn, tool trace or usage');
    }
    return { model, answer: this.answer, tokens: this.tokens, tools: [...this.operations.values()], responses: this.responses };
  }
}

/** Use ephemeral stdio threads so token accounting includes each model response, including the final answer. */
export async function runCodex(request: BenchRequest): Promise<BenchTurn> {
  const isolated = createIsolatedCodexHome();
  const child = spawn('codex', ['app-server', '--stdio', '-c', 'mcp_servers={}'], {
    cwd: request.cwd, env: isolated.env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  const trace = new RelayTrace(request);
  let model = '', threadId = '', failure: Error | undefined;
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure = error; });
  const timer = setTimeout(() => { failure = Error('Codex turn timed out'); child.kill(); }, 360_000);
  const send = (method: string, id?: number, params: object = {}) =>
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  const start = () => send('turn/start', 4, { threadId, input: [{ type: 'text', text: request.prompt }] });
  try {
    send('initialize', 1, { clientInfo: { name: 'hypersabmemory_bench', version: '1' } });
    for await (const line of createInterface({ input: child.stdout })) {
      const { method, id, params, result, error } = JSON.parse(line);
      if (error) throw Error('Codex RPC: ' + error.message);
      if (method && id != null) throw Error('Interactive request requires review: ' + method);
      if (id === 1) {
        send('initialized');
        send('thread/start', 2, { cwd: request.cwd, model: request.model, ephemeral: true,
          sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' });
      } else if (id === 2) {
        model = result.model;
        threadId = result.thread.id;
        if (request.model && model !== request.model) throw Error('Model changed during paired run');
        if (request.context) {
          send('thread/inject_items', 3, { threadId, items: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: request.context }] }] });
        } else start();
      } else if (id === 3) start();
      else if (params?.threadId === threadId && threadId) {
        if (method === 'item/started' || method === 'item/completed') trace.item(params.item, method === 'item/completed');
        if (method === 'thread/tokenUsage/updated') trace.usage(params.tokenUsage.total, params.tokenUsage.last);
        if (method === 'turn/completed') {
          if (params.turn.status !== 'completed') throw Error(params.turn.error?.message ?? 'Codex turn failed');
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
      isolated.cleanup();
    }
  }
}
