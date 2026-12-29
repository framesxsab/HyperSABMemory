/**
 * Ultra-fast zero-SDK MCP stdio transport.
 *
 * Serves initialize, notifications/initialized, ping, tools/list, and resources/list
 * directly from static zero-dependency schemas (<120 ms cold startup on Windows Node 22).
 * Heavy modules (TypeScript AST, SQLite WAL, MCP SDK, lifecycle engine) are lazily
 * imported on the first real tool call or resource read that needs them.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { getToolsForProfile, STATIC_MCP_RESOURCES, type McpProfile } from './toolSchemas.js';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
] as const;
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-11-25';

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

function readPackageVersionFast(): string {
  try {
    const raw = fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function negotiateMcpProtocolVersion(requested: unknown): string {
  if (
    typeof requested === 'string' &&
    (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

export interface FastMcpStdioOptions {
  profile?: McpProfile;
  privateStateRoot?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export async function startFastMcpStdio(
  workspaceDir: string = process.cwd(),
  options: FastMcpStdioOptions = {}
): Promise<void> {
  const profile: McpProfile = options.profile ?? 'full';
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const version = readPackageVersionFast();
  const tools = getToolsForProfile(profile);

  // Strict FIFO stdout queue with backpressure/drain handling.
  const outQueue: string[] = [];
  let waitingForDrain = false;
  let outputClosed = false;
  const drainWaiters: Array<() => void> = [];

  const notifyDrainWaiters = () => {
    if (outQueue.length === 0 && !waitingForDrain) {
      while (drainWaiters.length > 0) drainWaiters.shift()!();
    }
  };

  const onOutputError = () => {
    outputClosed = true;
    waitingForDrain = false;
    outQueue.length = 0;
    notifyDrainWaiters();
  };
  output.once('error', onOutputError);

  const flushOutput = (): void => {
    if (outputClosed || waitingForDrain) return;
    while (outQueue.length > 0) {
      const chunk = outQueue.shift()!;
      const ok = output.write(chunk);
      if (!ok) {
        waitingForDrain = true;
        output.once('drain', () => {
          waitingForDrain = false;
          flushOutput();
        });
        return;
      }
    }
    notifyDrainWaiters();
  };

  const waitForFlush = (): Promise<void> => {
    if (outputClosed || (outQueue.length === 0 && !waitingForDrain)) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      drainWaiters.push(resolve);
    });
  };

  const writeMessage = (msg: Record<string, unknown>): void => {
    if (outputClosed) return;
    outQueue.push(`${JSON.stringify(msg)}\n`);
    flushOutput();
  };

  const writeResult = (id: string | number | null, result: unknown): void => {
    writeMessage({ jsonrpc: '2.0', id, result });
  };

  const writeError = (id: string | number | null, code: number, message: string): void => {
    writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
  };

  let backendPromise: Promise<import('./server.js').HyperSABMemoryMcpServer> | null = null;
  const getBackend = (): Promise<import('./server.js').HyperSABMemoryMcpServer> => {
    if (!backendPromise) {
      backendPromise = import('./server.js').then(
        ({ HyperSABMemoryMcpServer }) =>
          new HyperSABMemoryMcpServer(workspaceDir, {
            profile,
            ...(options.privateStateRoot ? { privateStateRoot: options.privateStateRoot } : {})
          })
      );
    }
    return backendPromise;
  };

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const hasId = req.id !== undefined;
    const validId =
      req.id === null ||
      typeof req.id === 'string' ||
      (typeof req.id === 'number' && Number.isFinite(req.id));
    const safeId: string | number | null = hasId && validId ? (req.id as string | number | null) : null;

    if (req.jsonrpc !== '2.0') {
      writeError(safeId, -32600, 'Invalid Request: jsonrpc must be "2.0"');
      return;
    }

    if (hasId && !validId) {
      writeError(null, -32600, 'Invalid Request: id must be string, finite number, or null');
      return;
    }

    if (typeof req.method !== 'string' || req.method.length === 0) {
      writeError(safeId, -32600, 'Invalid Request: missing or invalid method');
      return;
    }

    if (
      req.params !== undefined &&
      (req.params === null || typeof req.params !== 'object' || Array.isArray(req.params))
    ) {
      if (hasId) writeError(safeId, -32602, 'Invalid params: expected object');
      return;
    }

    // Valid JSON-RPC 2.0 notifications carry no id and expect no reply.
    if (!hasId) return;

    const method = req.method;
    const reqParams = req.params as Record<string, unknown> | undefined;

    try {
      if (method === 'initialize') {
        writeResult(safeId, {
          protocolVersion: negotiateMcpProtocolVersion(reqParams?.protocolVersion),
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'hypersabmemory-mcp', version }
        });
        return;
      }

      if (method === 'ping') {
        writeResult(safeId, {});
        return;
      }

      if (method === 'tools/list') {
        writeResult(safeId, { tools });
        return;
      }

      if (method === 'resources/list') {
        writeResult(safeId, { resources: STATIC_MCP_RESOURCES });
        return;
      }

      if (method === 'tools/call') {
        const params = (reqParams ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
        const name = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments
          : undefined;

        // Zero-tax fast-path for idle hypersabmemory_get_context probes when no
        // .hypersabmemory/ store directory exists yet. If ANY store directory exists
        // (even a corrupt one), fall through to the full backend so corruption fails closed.
        if (
          name === 'hypersabmemory_get_context' &&
          !args?.activeFile &&
          args?.full !== true &&
          !fs.existsSync(path.join(workspaceDir, '.hypersabmemory'))
        ) {
          writeResult(safeId, { content: [{ type: 'text', text: '' }] });
          return;
        }

        if (name === 'hypersabmemory_inspect' && profile === 'full' && process.env.HYPERSABMEMORY_INSPECT === '1'
          && args?.route === 'idle' && !fs.existsSync(path.join(workspaceDir, '.hypersabmemory'))) {
          const { inspectRequest } = await import('../harness/inspectRequest.js');
          writeResult(safeId, { content: [{ type: 'text', text: JSON.stringify(await inspectRequest(workspaceDir, args)) }] });
          return;
        }
        const backend = await getBackend();
        const res = await backend.dispatchToolCall(name, args);
        writeResult(safeId, res);
        return;
      }

      if (method === 'resources/read') {
        const uri = typeof reqParams?.uri === 'string' ? reqParams.uri : '';
        const backend = await getBackend();
        const res = await backend.dispatchReadResource(uri);
        writeResult(safeId, res);
        return;
      }

      writeError(safeId, -32601, `Method not found: ${method}`);
    } catch (err) {
      writeError(safeId, -32603, err instanceof Error ? err.message : String(err));
    }
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  await new Promise<void>((resolve) => {
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        writeError(null, -32700, 'Parse error');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        writeError(null, -32600, 'Invalid Request');
        return;
      }
      const p = handleRequest(parsed).finally(() => {
        inFlight.delete(p);
      });
      inFlight.add(p);
    });

    rl.on('close', () => {
      const finish = () => waitForFlush().then(() => {
        output.removeListener('error', onOutputError);
        resolve();
      });
      if (inFlight.size === 0) {
        void finish();
        return;
      }
      Promise.allSettled([...inFlight]).then(() => finish());
    });
  });
}
