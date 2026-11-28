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
    expect(() => parseJsonc('{,}')).toThrow();
    expect(() => parseJsonc('[,]')).toThrow();
    expect(() => parseJsonc('{"a": 1, , }')).toThrow();
    expect(() => parseJsonc('{"a": [1, , ]}')).toThrow();
  });

  it('fails closed on duplicate keys in plain JSON or JSONC and preserves VS Code inputs + escaped strings', () => {
    expect(() => parseJsonc('{"servers": {}, "servers": {}}')).toThrow(/Duplicate key "servers"/);
    expect(() =>
      upsertJsoncServerEntry(
        '{\n  "servers": {\n    "hypersabmemory": { "command": "a" },\n    "hypersabmemory": { "command": "b" }\n  }\n}\n',
        'servers',
        'hypersabmemory',
        { command: 'node', args: ['mcp'] }
      )
    ).toThrow(/Duplicate key "hypersabmemory"/);
    expect(() =>
      removeJsoncServerEntry(
        '{"servers": {"hypersabmemory": {"command": "a"}, "hypersabmemory": {"command": "b"}}}',
        'servers',
        'hypersabmemory'
      )
    ).toThrow(/Duplicate key "hypersabmemory"/);

    const vscodeJsonc = [
      '\uFEFF{',
      '  // Preserve escaped Windows path at end of string and VS Code inputs',
      '  "inputs": [',
      '    { "id": "workspaceHint", "type": "promptString", "description": "Path \\"C:\\\\repo\\\\\\"" },',
      '  ],',
      '  "servers": {',
      '    "existing": { "type": "stdio", "command": "node", "args": ["tool.js",], },',
      '  },',
      '}',
      ''
    ].join('\r\n');

    const added = upsertJsoncServerEntry(vscodeJsonc, 'servers', 'hypersabmemory', {
      command: 'node',
      args: ['dist/cli/index.js', 'mcp'],
      type: 'stdio'
    });
    expect(added.startsWith('\uFEFF')).toBe(true);
    expect(added).toContain('// Preserve escaped Windows path at end of string and VS Code inputs');
    const parsedAdded = parseJsonc<{ inputs: Array<{ id: string }>; servers: Record<string, unknown> }>(added);
    expect(parsedAdded.inputs[0].id).toBe('workspaceHint');
    expect(parsedAdded.servers.existing).toBeDefined();
    expect(parsedAdded.servers.hypersabmemory).toBeDefined();

    const updated = upsertJsoncServerEntry(added, 'servers', 'hypersabmemory', {
      command: 'node',
      args: ['v2', 'mcp'],
      type: 'stdio'
    });
    const removed = removeJsoncServerEntry(updated, 'servers', 'hypersabmemory');
    expect(removed.changed).toBe(true);
    const parsedRemoved = parseJsonc<{ inputs: Array<{ id: string }>; servers: Record<string, unknown> }>(removed.text);
    expect(parsedRemoved.inputs[0].id).toBe('workspaceHint');
    expect(parsedRemoved.servers.existing).toBeDefined();
    expect(parsedRemoved.servers.hypersabmemory).toBeUndefined();

    // Inserting into a single-line empty bucket keeps valid clean multi-line formatting
    const inlineEmpty = '{ /* c */ "servers": {} }\n';
    const insertedEmpty = upsertJsoncServerEntry(inlineEmpty, 'servers', 'hypersabmemory', { command: 'node', args: ['mcp'] });
    expect(insertedEmpty).toContain('/* c */');
    expect(parseJsonc<{ servers: Record<string, unknown> }>(insertedEmpty).servers.hypersabmemory).toBeDefined();
  });
});
