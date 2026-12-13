## T-003 — Sampling bridge and legacy SSE transport

Route server-initiated `sampling/createMessage` through pi's model so MCP
servers can use the host agent's LLM; add the legacy SSE transport for
older servers.

## Dependencies
- T-001-mcp-bridge-extension (archived)

## Acceptance criteria
- [ ] `sampling/createMessage` requests from servers are forwarded to the
      pi session's model and answered correctly (or explicitly gated by a
      user confirmation)
- [ ] `type: "sse"` servers connect via the legacy SSE transport, or fail
      with a diagnostic pointing at a supported alternative

### Next
Prototype the sampling request/response mapping (model choice, tool-use
handling, permission gating) before writing code; sampling can execute
arbitrary model turns and needs a safety review.

### Notes
- v1 rejects sampling/elicitation with -32601 (logged, non-fatal).
- SSE is deprecated upstream by MCP; weigh effort vs. relevance.