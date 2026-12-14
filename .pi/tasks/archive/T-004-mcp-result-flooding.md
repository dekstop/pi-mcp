## T-004 — Tame MCP result floods: budget, spill-to-file, collapsible rendering

MCP tool results (and dispatcher search output) were returned verbatim, so
large servers flooded both the model context and the TUI. Added a byte
budget with middle-cut + spill-to-temp-file for model-facing content, and
a collapsed/expanded `renderResult` for the TUI. **Completed 2026-12-13.**

## Dependencies
- T-001-mcp-bridge-extension (archived) — tool registration and
  `runToolCall` were the integration points.

## Measurements (probe-rea.mjs, REA 7.1.0 over stdio, 2026-12-13)

- `tools/list`: 285 tools; descriptions 187KB, schemas 194KB (dispatcher
  already keeps these out of prompts).
- `search_tools` dispatcher output before the fix: no query **43.3KB**;
  `query="ghidra"` 7.0KB; `query="decompile"` (+auto schemas) 8.7KB;
  `query="open_binary"` (+`includeSchemas`) **53.7KB**.
- Ghidra calls on a small hello binary: `open_binary` 245B,
  `list_procedures` 9.4KB, `list_strings` 13.9KB,
  `procedure_pseudo_code` 3.0KB. REA's own evidence budget is 32KB/result.

## Implementation (delivered)

- `result-guard.ts` (new, no pi imports — testable standalone):
  `limitResultText` / `limitContentBlocks` apply the budget (default
  `DEFAULT_MAX_RESULT_BYTES = 20000`), Codex-style middle cut on UTF-8-safe
  byte boundaries, spill to `$TMPDIR/pi-mcp-<server>-<tool>-<ts>-<seq>.txt`,
  truncation stats + `fullOutputPath` in `details`. Images untouched;
  `isError` path unchanged.
- `renderers.ts` (new): `mcpRenderResult` — collapsed preview of 5 visual
  lines via a local `PreviewText` component (upstream `truncateToVisualLines`
  keeps the *tail*; `VisualLinePreview` is fork-internal), `keyHint`
  `app.tools.expand` hint with a defensive fallback, full output + spill
  path when expanded; `isPartial` renders progress as-is.
- `index.ts`: budget applied in `runToolCall` and to `search_tools`
  listings; `renderResult` attached to all inline + dispatcher tools;
  descriptions mention the limit and the spill file.
- `config.ts`: per-server `maxResultBytes` (positive number, validated).
- `test-server.mjs`: `blob` tool (large filler result) fixture.
- `smoke-test.mjs`: offline result-guard regression checks.

## Decisions

- Default budget 20KB (matches the earendil-works/pi reference; bash uses
  10KB but MCP results are analysis data, REA's own budget is 32KB).
- Middle cut (head+tail) over head-only: JSON evidence envelopes carry
  useful fields at both ends; single-line JSON degrades gracefully thanks
  to byte-boundary slicing (pi's `truncateHead` would return an empty head).
- Full text spilled to a file, not stored in `details` (session bloat);
  `details` is never sent to the model (verified in pi-ai provider
  converters), so the path is safe there.
- No `renderCall` override; default name+args rendering suffices.

## Validation

- `node smoke-test.mjs`: result-guard checks + both servers connect ✓.
- Renderer harness (throwaway, /tmp, resolve-hook shim for pi imports):
  collapsed/expanded line counts, hint, spill-path line, isPartial, empty/
  image-only, lastComponent reuse ✓.
- In-pi e2e (`pi -e ./index.ts --no-session`, global package copy disabled
  via temporary settings.json edit to avoid tool-name conflicts):
  - `test_blob` 60KB → truncated at budget, marker + path, model read the
    spill file back (60,013B exact) ✓; `test_echo` pass-through ✓.
  - `rea_search_tools` (no query) → 285/285 matched, "23.8KB omitted"
    marker, spill file held the complete 44KB listing ✓.
  - `maxResultBytes: 5000` override → "4.9KB result budget" marker ✓.
- TUI rendering itself not eyeballed in a live terminal (unit-tested +
  tool-execution falls back safely if a renderer ever throws).

## Acceptance criteria — all met
- [x] Over-budget result reaches the model as head + marker + tail with a
      working spill path; file contains the untruncated text.
- [x] `search_tools` output bounded by the same budget.
- [x] TUI ≤5 visual lines collapsed with ctrl+o hint; expanded shows full
      text + spill path.
- [x] `maxResultBytes` configurable per server; default 20000.
- [x] Images/error paths unaffected; smoke + in-pi tests pass.
- [x] README/DESIGN updated; probe removed; committed.

### Notes
- Reference: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/extensions/mcp/tools.ts
- Node's strip-only TS mode rejects constructor parameter properties —
  avoid that syntax in modules meant to load outside pi/jiti.
- In-pi testing with `-e ./index.ts` conflicts with the globally installed
  `~/.pi/agent/git/github.com/dekstop/pi-mcp` package (same tool names);
  temporarily remove it from settings.json `packages` (pi re-clones it if
  the directory is merely moved).