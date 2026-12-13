## T-001 — pi-mcp: MCP bridge extension

Bridge MCP servers (registered in the standard `mcp.json` format) into pi as
native tools: config load + merge, stdio/HTTP transports, JSON-RPC client,
inline and dispatch tool registration, schema validation pipeline.

## Dependencies
- None

## Acceptance criteria
- [x] Reads `~/.pi/agent/mcp.json` (override `PI_MCP_CONFIG`) and merges
      project `<cwd>/.pi/mcp.json` on top (project wins per server name;
      verified with a collision test)
- [x] Connects to the `rea` server from the home config over stdio and
      lists its 285 tools
- [x] Ghidra analysis provider verified via a minimal example:
      `open_binary` (provider ghidra) → `list_procedures` →
      `procedure_pseudo_code` → `close_binary`, end to end through the
      extension with the local model (decompiled `main` of a test binary)
- [x] Inline registration mode exposes full MCP schemas with working
      client-side validation (missing required arg rejected with a
      TypeBox error)
- [x] Dispatch mode (`<server>_search_tools` + `<server>_call_tool`) for
      servers above `maxInlineTools` (REA: 285 tools ≈ 117k tokens would
      blow typical context windows)
- [x] `/mcp` command: status, reconnect, tools dump, logs + stderr tail
- [x] Standalone smoke test (`smoke-test.mjs`, `--ghidra` flag) passes
- [x] No personal filesystem paths in tracked files (`${EXT_DIR}`
      expansion added for the bundled test server)

### Next
None — completed. Future work is tracked in T-002/T-003.

### Notes
- Implemented in stages: config/schema/client/transports modules first,
  verified standalone under Node 24 type-stripping, then pi integration.
- pi accepts plain JSON Schema for `parameters` (validation.js has an
  explicit non-TypeBox path; Anthropic provider reads only top-level
  `properties`/`required`), so MCP `inputSchema`s pass through with light
  sanitisation (strip `$schema`/`$id`, hoist top-level combinators, force
  `type: object`). All 285 REA schemas compile as-is.
- Protocol `2025-06-18` offered at initialize; REA 7.1.0 accepts it.
- `executionMode` defaults to `sequential` because REA binds one analysis
  target per server; parallel calls would interleave `open_binary` etc.
- Task was recorded retroactively: implementation and validation finished
  before task tracking was initialised (AGENTS.md appeared mid-session).

### Unknowns
- None blocking. HTTP transport is implemented but untested against a live
  streamable-HTTP server (no such server in this environment).