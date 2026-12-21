# HyperSABMemory AI Agent Harness Protocol
- **State Harness**: Keep context headers under 1500 tokens. Query `hypersabmemory://context-block` or `hypersabmemory_get_context` for authoritative current memory; automatic `Memory.md` projection is retired, `Memory.md` contains historical or potentially outdated material, and any injected Context Block in instruction files is a non-authoritative point-in-time snapshot.
- **Structural Knowledge**: Query the structural knowledge graph (graph.json) before writing new modules. Re-use existing components.
- **Minimal-Change Rules**: Default to NO for unnecessary features. Use standard libraries. Write minimal code.
- **Auto-Commit Safety**: Work is auto-checkpointed every 3-5m under configured git author.
