/**
 * pi-mcp — TUI renderers for MCP tool results.
 *
 * Collapsed results show a short preview of the first few visual lines
 * (visual, not logical: MCP results are often one long JSON line) with a
 * `ctrl+o to expand` hint; expanded results show the full model-facing
 * text. When the result was truncated by result-guard.ts, the path of the
 * temp file holding the full output is shown.
 *
 * Mirrors the approach of pi's own bash tool and the truncated-tool
 * example. Requires pi's runtime (Text/Container/keyHint), so it is only
 * imported from index.ts, never from standalone tests.
 */

import { Container, Spacer, Text, type Component } from "@mariozechner/pi-tui";
import { keyHint } from "@mariozechner/pi-coding-agent";
import type { ContentBlock, McpResultDetails } from "./result-guard.ts";

/** Visual (wrapped) lines of the collapsed preview. */
const PREVIEW_VISUAL_LINES = 5;

interface ThemeLike {
	fg: (name: string, text: string) => string;
}

interface RenderContextLike {
	showImages?: boolean;
	isError?: boolean;
	lastComponent?: Component;
}

/** `keyHint` needs pi's theme; fall back to the default key text if unavailable. */
function expandHint(): string {
	try {
		return keyHint("app.tools.expand", "to expand");
	} catch {
		return "ctrl+o to expand";
	}
}

/** A Text that renders at most `maxVisualLines` wrapped lines, then a hint line. */
class PreviewText implements Component {
	private readonly styledText: string;
	private readonly maxVisualLines: number;
	private readonly hiddenHint: (hiddenCount: number) => string;

	constructor(styledText: string, maxVisualLines: number, hiddenHint: (hiddenCount: number) => string) {
		this.styledText = styledText;
		this.maxVisualLines = maxVisualLines;
		this.hiddenHint = hiddenHint;
	}

	render(width: number): string[] {
		const lines = new Text(this.styledText, 0, 0).render(width);
		if (lines.length <= this.maxVisualLines) return lines;
		const preview = lines.slice(0, this.maxVisualLines);
		preview.push(this.hiddenHint(lines.length - this.maxVisualLines));
		return preview;
	}
}

function replaceTabs(text: string): string {
	return text.replace(/\t/g, "    ");
}

function joinTextBlocks(content: ContentBlock[] | undefined, showImages: boolean): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block) continue;
		if (block.type === "text") parts.push(block.text);
		else if (block.type === "image" && showImages) parts.push("[image]");
	}
	return parts.join("\n");
}

/**
 * renderResult for tools registered by this extension. Attach to every
 * registerTool call; the default Box shell provides framing.
 */
export function mcpRenderResult(
	result: { content?: ContentBlock[]; details?: McpResultDetails },
	options: { expanded: boolean; isPartial: boolean },
	theme: ThemeLike,
	context: RenderContextLike,
): Component {
	const component = (context.lastComponent as Container | undefined) ?? new Container();
	component.clear();

	const output = joinTextBlocks(result.content, context.showImages ?? true).trim();
	if (!output) return component; // images are rendered separately by tool-execution

	const color = context.isError ? "error" : "toolOutput";
	const styled = replaceTabs(output)
		.split("\n")
		.map((line) => theme.fg(color, line))
		.join("\n");

	component.addChild(new Spacer(1));
	if (options.expanded || options.isPartial) {
		component.addChild(new Text(styled, 0, 0));
	} else {
		component.addChild(
			new PreviewText(styled, PREVIEW_VISUAL_LINES, (hidden) => theme.fg("muted", `… (${hidden} more lines, ${expandHint()})`)),
		);
	}
	const fullOutputPath = result.details?.fullOutputPath;
	if (fullOutputPath) {
		component.addChild(new Text(theme.fg("muted", `Full output: ${fullOutputPath}`), 0, 0));
	}
	return component;
}