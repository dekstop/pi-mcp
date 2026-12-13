## T-002 — Surface MCP prompts and resources

Expose MCP prompts (REA advertises 6) and resources as first-class pi
features instead of leaving them unreachable in v1.

## Dependencies
- T-001-mcp-bridge-extension (archived) — the client already records
  server capabilities and could fetch prompts/resources.

## Acceptance criteria
- [ ] `/mcp-prompt <server> [name]` lists/fetches prompts, or they appear
      as pi prompt templates
- [ ] Resources readable via a helper tool or command (embedded text at
      minimum; blobs linked, not inlined)

### Next
Decide the UX first: command-based fetch vs. auto-registration as pi
prompt templates; check whether pi's prompt-template docs allow dynamic
templates from extensions.

### Notes
- v1 deliberately scopes these out (see DESIGN.md §Future work).