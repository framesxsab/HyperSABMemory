# HyperSABMemory Workflow Examples

## Cross-Agent Task Handoff (`cross-agent-handoff.mjs`)

Runs all five daily engineering workflows in a temporary isolated workspace using the compiled HyperSABMemory workflow CLI (`dist/cli/index.js`):

1. **Setup** (`hypersabmemory setup --mcp-only`) without touching tracked files
2. **Codex implementation -> checkpoint -> release -> Gemini review**
3. **Active lease conflict fail-closed guard** (`CLAIM_CONFLICT`)
4. **Fresh-session resume after source edit** (automatic SHA-256 `modified` freshness warning)
5. **Failed approach tracking (`--issue`) -> resolution (`--clear-issues --complete`)**

Run after `npm run build`:

```bash
node examples/workflows/cross-agent-handoff.mjs
```
