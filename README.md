# pi-mcp

Model Context Protocol bridge for [pi](https://github.com/mariozechner/pi-mono):
registers MCP servers from the standard `mcp.json` format and exposes their
tools to the LLM as native pi tools.

Tested against REA 7.1.0 (285 tools, Ghidra provider) over stdio and a tiny
reference server over stdio, with pi's local-model provider.

## Features

- Reads `~/.pi/agent/mcp.json` (override: `PI_MCP_CONFIG`), merged with
  optional project-local `<cwd>/.pi/mcp.json` (project wins per server).
- Multiple servers from one config; stdio and streamable-HTTP transports.
- Tools registered **inline** (one pi tool per MCP tool, `<server>_<tool>`)
  for small servers, or through a compact **search + call dispatcher**
  (`<server>_search_tools` / `<server>_call_tool`) for large tool surfaces —
  REA's 285 tools would otherwise add ~117k tokens to every prompt.
- Real client-side argument validation: MCP `inputSchema`s are compiled with
  TypeBox and enforced before any server call.
- **Result budget**: results over `maxResultBytes` (default 20KB per server)
  are truncated in context — head and tail kept, middle omitted — with the
  full text spilled to a temp file the model can read. The TUI shows a
  collapsed preview; `ctrl+o` expands it.
- Progress notifications streamed into the TUI, cancellation support,
  automatic reconnect, `tools/list_changed` refresh.
- `/mcp` command: status, reconnect, tool dumps, logs + server stderr.

## Install

Drop-in (no dependencies — pi provides everything at runtime):

```bash
# global
mkdir -p ~/.pi/agent/extensions/pi-mcp
cp -r ./* ~/.pi/agent/extensions/pi-mcp/   # or symlink this directory

# or project-local
mkdir -p .pi/extensions && cp -r /path/to/pi-mcp .pi/extensions/pi-mcp
```

Quick test without installing:

```bash
pi -e /path/to/pi-mcp/index.ts
```

Restart pi (or `/reload-runtime`), then check `/mcp`.

## Configuration

`~/.pi/agent/mcp.json`:

```json
{
  "mcpServers": {
    "rea": {
      "type": "stdio",
      "command": "/home/you/.nvm/versions/node/v24.24.0/bin/node",
      "args": ["/home/you/.nvm/versions/node/v24.24.0/bin/rea", "mcp"],
      "env": {
        "GHIDRA_INSTALL_DIR": "/home/you/tools/Ghidra",
        "JAVA_HOME": "/usr/lib/jvm/java-25-openjdk-arm64"
      }
    }
  }
}
```

Per-server options: `disabled`, `toolPrefix`, `tools: {include, exclude}`
(glob filters), `inlineTools: "auto"|"inline"|"dispatch"`,
`maxInlineTools` (default 32), `executionMode` (default `sequential`),
`maxResultBytes` (default 20000), `startupTimeoutMs`, `callTimeoutMs`.
HTTP servers use `url` + `headers`. `${VAR}` / `${VAR:-default}` env
references are expanded in strings, plus `${EXT_DIR}` (this extension's
own directory, for bundled helper servers).

See [DESIGN.md](DESIGN.md) for the full design, including the schema
pipeline, tiered registration rationale, and future work.

## Usage

Once loaded, every connected server's tools are callable by the model:

- Small server (`test`, 3 tools): the model calls `test_echo`, `test_add`,
  `test_now` directly.
- Large server (`rea`, 285 tools): the model calls `rea_search_tools`
  (e.g. query `"ghidra decompile"`) to discover names/schemas, then
  `rea_call_tool` with `{tool: "open_binary", callArgs: {...}}`.

Commands:

| Command | Effect |
|---------|--------|
| `/mcp` | server status overview |
| `/mcp reconnect <name\|all>` | reconnect (also auto-happens on next tool call) |
| `/mcp tools <name>` | write full tool list to a temp file |
| `/mcp logs <name>` | write extension log + server stderr tail to a temp file |

## Example: Ghidra via REA

```
You: Open /tmp/hello with the ghidra provider, list its procedures and
     decompile main.

pi → rea_call_tool {tool: "open_binary", callArgs: {path: "/tmp/hello", provider_id: "ghidra"}}
pi → rea_call_tool {tool: "list_procedures", callArgs: {}}
pi → rea_call_tool {tool: "procedure_pseudo_code", callArgs: {procedure: "main"}}
→ undefined8 main(void) { int param1; param1 = add(2,3); printf("sum=%d\n",param1); return 0; }
```

## Smoke test

`smoke-test.mjs` exercises the modules outside pi (config load, connect,
tools/list, schema pipeline) and can run the full Ghidra example:

```bash
node smoke-test.mjs            # connect + list + schema check
node smoke-test.mjs --ghidra   # + open/analyze/decompile/close via Ghidra
```

`test-server.mjs` is a tiny dependency-free MCP server (echo/add/now) for
exercising inline registration; the repo ships a `.pi/mcp.json` that
registers it for project-local runs.

## Notes & limitations

- MCP prompts/resources are not surfaced yet (v1); server-initiated
  sampling/elicitation is rejected with `-32601`.
- Truncated results spill their full text to `$TMPDIR/pi-mcp-*.txt`; those
  files are not auto-deleted (OS tmp cleanup applies).
- Legacy SSE/WebSocket transports are rejected with a clear error.
- `executionMode` defaults to `sequential` because stateful servers (REA
  binds one analysis target at a time) must not see interleaved calls.
- `PI_MCP_DISABLE=1` turns the extension off without uninstalling it.