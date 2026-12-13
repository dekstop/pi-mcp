# pi-mcp — design

A pi extension that bridges [Model Context Protocol](https://modelcontextprotocol.io)
servers into pi as native tools, driven by the standard `mcp.json`
configuration format.

## Goals

1. Read server registrations from `~/.pi/agent/mcp.json` (the same format
   other MCP-capable agents use) without requiring the user to re-declare
   servers per extension.
2. Support **multiple servers** from one config file, plus project-local
   overrides.
3. Expose server tools to the LLM with **faithful schemas** (the MCP
   `inputSchema` is validated client-side, so malformed arguments fail fast
   with a readable error instead of burning a server round-trip).
4. Stay usable when a server has a **huge tool surface** (REA ships 285
   tools ≈ 117k tokens of schema — more than most context windows).
5. Degrade gracefully: one broken server must not block the others or pi
   startup.

## Non-goals (v1)

- MCP prompts and resources (REA exposes 6 prompts; surfacing them is future
  work — see §Future).
- Server-initiated sampling / elicitation (rejected with `-32601`).
- Legacy SSE and WebSocket transports (`type: "sse" | "websocket"` are
  rejected with a clear error).
- Hot config reload without `/reload-runtime` (the extension re-reads
  `mcp.json` whenever pi (re)loads it).

## Architecture

```
┌────────────────────────────── pi ───────────────────────────────┐
│  index.ts (extension entry, async factory)                      │
│   ├── config.ts        load + merge + validate mcp.json         │
│   ├── McpClient        JSON-RPC 2.0, handshake, routing,        │
│   │                    progress, cancellation                   │
│   │    ├── stdio-transport.ts   spawn child, NDJSON over pipes  │
│   │    └── http-transport.ts    streamable HTTP (POST + SSE)    │
│   ├── schema.ts        inputSchema sanitisation, TypeBox        │
│   │                    pre-compile check, tool-name mapping     │
│   └── pi.registerTool / pi.registerCommand / lifecycle events   │
└─────────────────────────────────────────────────────────────────┘
```

Module boundaries:

- **`McpClient` is transport-agnostic.** It receives a `createTransport`
  factory that gets `onData`/`onClose` callbacks, which avoids the circular
  construction problem (transports need the client to route messages; the
  client needs the transport to send).
- **Transports own only framing.** stdio: newline-delimited JSON over
  child-process pipes (the MCP stdio spec). HTTP: JSON-RPC POSTed with
  `Accept: application/json, text/event-stream`, responses parsed as either
  JSON or SSE; `Mcp-Session-Id` handled; a best-effort GET event-stream for
  server push.
- **The extension layer (`index.ts`) owns pi integration**: tool
  registration, naming, commands, lifecycle, status reporting.

## Configuration

Primary file: `~/.pi/agent/mcp.json` (override with `PI_MCP_CONFIG`).
Optional project file: `<cwd>/.pi/mcp.json`, merged **per server name** over
the global file (project wins). Kill switch: `PI_MCP_DISABLE=1`.

```jsonc
{
  "mcpServers": {
    "rea": {
      "type": "stdio",                          // default when "command" present
      "command": "/path/to/node",
      "args": ["/path/to/rea", "mcp"],
      "env": { "GHIDRA_INSTALL_DIR": "/path/to/ghidra" },
      "cwd": "/optional/working/dir",

      // url + headers instead of command/args for "http"/"streamable-http"

      "disabled": false,                        // skip at startup
      "toolPrefix": "rea",                      // override name prefix
      "tools": {                                // optional allow/deny filter
        "include": ["open_binary", "list_*"],   // globs (* and ? allowed)
        "exclude": ["gdb_console"]
      },
      "inlineTools": "auto",                    // auto | inline | dispatch
      "maxInlineTools": 32,                     // threshold for "auto"
      "executionMode": "sequential",            // sequential | parallel
      "startupTimeoutMs": 30000,
      "callTimeoutMs": 600000
    }
  }
}
```

`${VAR}` and `${VAR:-default}` are expanded from `process.env` in
command/args/env/url/headers strings; `${EXT_DIR}` expands to the extension's
own directory (lets a project config point at servers bundled with the
extension, e.g. `test-server.mjs`).

## Tool naming & registration modes

pi tool names must be provider-safe (`[A-Za-z0-9_-]`, ≤ 64 chars to stay
inside Google's limit). MCP names are sanitised to `<prefix>_<tool>`;
collisions get numeric suffixes; a reverse map keeps the pi name ↔ MCP name
binding for every call.

Because REA's full surface (~117k tokens) exceeds typical context windows,
registration is tiered (`inlineTools`, default `"auto"`, threshold
`maxInlineTools = 32`):

| Mode | When | What the LLM sees |
|------|------|-------------------|
| **inline** | filtered tool count ≤ threshold | one pi tool per MCP tool, full schema (best UX; standard MCP-bridge behaviour) |
| **dispatch** | above threshold | exactly two tools: `<server>_search_tools` (name/description search, optional full schemas) and `<server>_call_tool` (`{tool, callArgs}`) |

Dispatch keeps the prompt small while preserving full server access; the
model finds tools by searching, exactly as the REA skill instructs agents to
use the connected server's tool list. Users can force inline registration of
a curated subset with `tools.include` + `inlineTools: "inline"`.

`executionMode` defaults to **sequential**: stateful MCP servers (REA binds
an analysis provider via `open_binary`) must not see interleaved calls.
Servers known to be stateless can opt into `parallel`.

## Schema pipeline

MCP servers send JSON Schema `inputSchema` documents. pi validates tool
arguments with TypeBox (`Compile` + `Value.Convert` + `Check`, see
`@mariozechner/pi-ai` `utils/validation.js`), which explicitly accepts plain
JSON Schema objects without TypeBox metadata, and the Anthropic provider
reads only top-level `properties`/`required`. So the bridge passes schemas
through with light sanitisation (`schema.ts`):

1. strip `$schema`/`$id`;
2. hoist `properties`/`required` out of top-level `allOf`/`anyOf`/`oneOf`
   wrappers (some servers wrap the object schema);
3. force top-level `type: "object"` (arguments are always an object).

At registration each schema is pre-compiled with TypeBox (resolved through
pi's loader alias for `typebox/compile`). A schema that fails to compile is
replaced by a permissive `{type: "object", additionalProperties: true}` and
the original schema is appended to the tool description, so a pathological
server schema degrades to "model reads the schema from prose" instead of
breaking every call. All 285 REA schemas compile as-is.

## Protocol handling

- **Handshake**: client offers protocol `2025-06-18` with empty
  capabilities; the server's negotiated version, `serverInfo` and
  capabilities are recorded. `notifications/initialized` follows.
- **Pagination**: `tools/list` follows `nextCursor`.
- **Cancellation**: an aborted pi tool call sends
  `notifications/cancelled` and (HTTP) aborts the fetch.
- **Progress**: `tools/call` carries a `progressToken`; matching
  `notifications/progress` are forwarded through pi's `onUpdate` callback
  (visible as streaming progress in the TUI).
- **Server→client**: `ping` answered; `sampling/createMessage`,
  `elicitation/create`, `roots/list` rejected with `-32601` (logged);
  `notifications/message` appended to the server's log ring;
  `notifications/tools/list_changed` triggers a re-list + re-register
  (`registerTool` replaces by name).
- **Errors**: JSON-RPC errors and `isError` results are thrown from
  `execute()`, which pi marks as tool errors for the model. Connection
  failures record the message plus the server's stderr tail (REA logs
  structured pino records there) for `/mcp logs`.

## Lifecycle & resilience

- Connections happen in the extension's **async factory** (awaited before
  `session_start`), all servers in parallel, each capped by
  `startupTimeoutMs`. Failures are isolated: the server is marked `error`,
  its status surfaces via the `session_start` notification and `/mcp`.
- **Auto-reconnect**: a tool call against a dead client reconnects once
  before failing (stdio children die on crash; `session_shutdown` and
  `/reload-runtime` tear everything down cleanly — SIGTERM, then SIGKILL
  after 2 s).
- **`/mcp` command**: `status` (default), `reconnect <name|all>`,
  `tools <name>` (dump full list to a temp file), `logs <name>` (extension
  log + stderr tail).

## Failure-mode notes

- **Prompt bloat** is the main scaling risk; dispatch mode + `tools.include`
  are the mitigations. A future pi with native MCP support may replace this
  extension entirely — `/mcp` is registered as an extension command and
  would need renaming if pi adds a built-in `/mcp`.
- **Parallel model calls** against one stateful server are serialised by
  `executionMode: "sequential"` (pi runs the whole batch sequentially when
  any tool in it is sequential).
- **HTTP transport** is best-effort: the GET push stream retries with
  backoff and gives up silently after 5 attempts; session expiry (404) is
  surfaced as a request error rather than auto-reinitialised.

## Future work

1. **Prompts & resources**: expose MCP prompts as pi prompt templates or a
   `/mcp-prompt <server> <name>` command; resources via a read helper.
2. **Sampling bridge**: route `sampling/createMessage` through pi's model
   so MCP servers can use the host agent's LLM.
3. **Legacy SSE transport** for older servers.
4. **Per-tool enable/disable in TUI** via `pi.setActiveTools()` integration
   (e.g. `/mcp enable <server> <tool>`).
5. **Evidence-aware rendering**: REA results carry `evidence_id`s (already
   extracted into `details`); a custom `renderResult` could link them.