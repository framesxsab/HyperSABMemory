/**
 * HyperSABMemory — Setup Output Helpers
 * Renders the per-host MCP enable steps shown after a successful setup.
 */

import { McpAccessEngine, resolveMcpLaunch, type McpHost } from '../harness/mcpAccess.js';

export function setupNextStepsFlow(workspaceDir: string, hosts?: McpHost[]): string {
  const access = new McpAccessEngine(workspaceDir);
  const base = access.describeFlow({
    launch: resolveMcpLaunch(workspaceDir),
    written: [],
    ...(hosts ? { hosts } : {})
  });
  return `${base}\n\nSession continuity:\n  - Recover or switch agents anytime: hypersabmemory recover\n  - Export portable HANDOFF.md:       hypersabmemory recover --format handoff --write HANDOFF.md`;
}
