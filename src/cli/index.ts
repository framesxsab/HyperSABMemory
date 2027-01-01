#!/usr/bin/env node

/**
 * HyperSABMemory — CLI Entry Point
 *
 * Fast-paths `hypersabmemory mcp [--mcp-profile relay|full]` before importing
 * commander, TypeScript AST modules, better-sqlite3, chokidar, or dashboardServer,
 * slashing cold stdio MCP startup on Windows Node 22 from ~1,300 ms to <150 ms.
 */

const rawArgs = process.argv.slice(2);

if (rawArgs.length === 1 && (rawArgs[0] === '-V' || rawArgs[0] === '--version')) {
  const { getPackageVersion } = await import('../version.js');
  process.stdout.write(`${getPackageVersion()}\n`);
  process.exit(0);
}

function parseFastMcpProfile(args: string[]): 'full' | 'relay' | null {
  let profile: 'full' | 'relay' = 'full';
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') return null;
    if (arg === '--mcp-profile') {
      const value = args[i + 1];
      if (value !== 'full' && value !== 'relay') {
        process.stderr.write(`Error: Invalid --mcp-profile "${String(value ?? '')}": expected "relay" or "full".\n`);
        process.exit(1);
      }
      profile = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--mcp-profile=')) {
      const value = arg.slice('--mcp-profile='.length);
      if (value !== 'full' && value !== 'relay') {
        process.stderr.write(`Error: Invalid --mcp-profile "${value}": expected "relay" or "full".\n`);
        process.exit(1);
      }
      profile = value;
      continue;
    }
    // Defer unknown flags/help to commander for full diagnostics.
    return null;
  }
  return profile;
}

const fastProfile = rawArgs[0] === 'mcp' ? parseFastMcpProfile(rawArgs.slice(1)) : null;
if (fastProfile !== null) {
  const { startFastMcpStdio } = await import('../mcp/fastStdio.js');
  await startFastMcpStdio(process.cwd(), { profile: fastProfile });
} else {
  await import('./program.js');
}
