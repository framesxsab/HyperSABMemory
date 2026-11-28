import { describe, expect, it } from 'vitest';
import { hasJsoncSyntax, parseJsonc, removeJsoncServerEntry, stripJsoncComments, upsertJsoncServerEntry } from '../src/harness/jsonc.js';

describe('HyperSABMemory — comment-preserving JSONC utility', () => {
  it('strips line comments, block comments, and trailing commas while preserving URLs inside strings', () => {
    const raw = `\uFEFF{
  // Header comment with https://example.com/a//b
  "servers": {
    /* keep comment above */
    "docs": {
      "url": "https://example.com/docs/*keep*/",
      "args": ["a", "b",],
    },
  },
}`;
    expect(hasJsoncSyntax(raw)).toBe(true);
    const parsed = parseJsonc<{ servers: { docs: { url: string; args: string[] } } }>(raw);
    expect(parsed.servers.docs.url).toBe('https://example.com/docs/*keep*/');
    expect(parsed.servers.docs.args).toEqual(['a', 'b']);
    expect(() => stripJsoncComments('{"a": /* unterminated')).toThrow(/Unterminated block comment/);
    expect(() => stripJsoncComments('{"a": "unterminated')).toThrow(/Unterminated string/);
  });

  it('inserts, updates, and removes hypersabmemory inside JSONC without erasing comments or peer servers', () => {
    const initial = `{
  // Shared team MCP servers
  "servers": {
    /* GitHub MCP */
    "github": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
    }, // keep inline comment
  }
}
`;
    const merged = upsertJsoncServerEntry(initial, 'servers', 'hypersabmemory', {
      command: 'node',
      args: ['cli.js', 'mcp'],
      type: 'stdio'
    });
    expect(merged).toContain('// Shared team MCP servers');
    expect(merged).toContain('/* GitHub MCP */');
    expect(merged).toContain('// keep inline comment');
    const parsedMerged = parseJsonc<{ servers: Record<string, { command: string; args: string[]; type?: string }> }>(merged);
    expect(parsedMerged.servers.github.command).toBe('npx');
    expect(parsedMerged.servers.hypersabmemory).toEqual({
      command: 'node',
      args: ['cli.js', 'mcp'],
      type: 'stdio'
    });

    // Updating an existing JSONC entry replaces its value cleanly while keeping comments
    const updated = upsertJsoncServerEntry(merged, 'servers', 'hypersabmemory', {
      command: '/usr/bin/node',
      args: ['/opt/hm/dist/cli/index.js', 'mcp'],
      type: 'stdio'
    });
    expect(updated).toContain('// Shared team MCP servers');
    expect(parseJsonc<{ servers: Record<string, { command: string }> }>(updated).servers.hypersabmemory.command).toBe('/usr/bin/node');

    // Removing the entry keeps comments and sibling servers intact
    const removed = removeJsoncServerEntry(updated, 'servers', 'hypersabmemory');
    expect(removed.changed).toBe(true);
    expect(removed.text).toContain('// Shared team MCP servers');
    expect(removed.text).toContain('/* GitHub MCP */');
    const parsedRemoved = parseJsonc<{ servers: Record<string, unknown> }>(removed.text);
    expect(parsedRemoved.servers.github).toBeDefined();
    expect(parsedRemoved.servers.hypersabmemory).toBeUndefined();
  });

  it('adds missing bucket cleanly and rejects malformed JSONC inputs fail-closed', () => {
    const noBucket = `{
  // Empty settings object with comment
}
`;
    const merged = upsertJsoncServerEntry(noBucket, 'mcpServers', 'hypersabmemory', { command: 'node', args: ['cli.js', 'mcp'] });
    expect(merged).toContain('// Empty settings object with comment');
    expect(parseJsonc<{ mcpServers: Record<string, unknown> }>(merged).mcpServers.hypersabmemory).toBeDefined();
    expect(() => upsertJsoncServerEntry('{ "servers": [1, 2] }', 'servers', 'hypersabmemory', { command: 'node', args: [] })).toThrow(/JSON object/);
    expect(() => upsertJsoncServerEntry('{ broken', 'servers', 'hypersabmemory', { command: 'node', args: [] })).toThrow();
  });
});
