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

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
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

function writeMessage(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function writeResult(id: string | number | null, result: unknown): void {
  writeMessage({ jsonrpc: '2.0', id, result });
}

function writeError(id: string | number | null, code: number, message: string): void {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
}

export interface FastMcpStdioOptions {
  profile?: McpProfile;
  privateStateRoot?: string;
}

export async function startFastMcpStdio(
  workspaceDir: string = process.cwd(),
  options: FastMcpStdioOptions = {}
): Promise<void> {
  const profile: McpProfile = options.profile ?? 'full';
  const version = readPackageVersionFast();
  const tools = getToolsForProfile(profile);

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
    const id = hasId ? (req.id ?? null) : null;
    const method = req.method;

    // Notifications carry no id and expect no reply.
    if (!hasId) return;

    if (typeof method !== 'string') {
      writeError(id, -32600, 'Invalid Request: missing method');
      return;
    }

    try {
      if (method === 'initialize') {
        const clientProto = typeof req.params?.protocolVersion === 'string'
          ? req.params.protocolVersion
          : '2024-11-05';
        writeResult(id, {
          protocolVersion: clientProto,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'hypersabmemory-mcp', version }
        });
        return;
      }

      if (method === 'ping') {
        writeResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        writeResult(id, { tools });
        return;
      }

      if (method === 'resources/list') {
        writeResult(id, { resources: STATIC_MCP_RESOURCES });
        return;
      }

      if (method === 'tools/call') {
        const params = (req.params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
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
          writeResult(id, { content: [{ type: 'text', text: '' }] });
          return;
        }

        const backend = await getBackend();
        const res = await backend.dispatchToolCall(name, args);
        writeResult(id, res);
        return;
      }

      if (method === 'resources/read') {
        const uri = typeof req.params?.uri === 'string' ? req.params.uri : '';
        const backend = await getBackend();
        const res = await backend.dispatchReadResource(uri);
        writeResult(id, res);
        return;
      }

      writeError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      writeError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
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
      if (inFlight.size === 0) {
        resolve();
        return;
      }
      Promise.allSettled([...inFlight]).then(() => resolve());
    });
  });
}
