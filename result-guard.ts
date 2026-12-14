/**
 * pi-mcp — model-facing result budget for MCP tool results.
 *
 * MCP servers can return arbitrarily large payloads (REA's evidence
 * envelopes are budgeted at 32KB by the server itself; search listings and
 * bulk analysis output can be far larger). Returning them verbatim floods
 * both the model context and the TUI.
 *
 * This module applies a byte budget to the text content of a result,
 * Codex-style: when a result exceeds the budget its head and tail are kept
 * and the middle is cut, with a marker naming a temp file that holds the
 * full text (the model can read it with the read tool if it needs more).
 * Images pass through untouched.
 *
 * Deliberately free of imports from the pi packages so it can be unit-tested
 * outside pi; the TUI renderers live in renderers.ts.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Default model-facing budget per text result, overridable per server (`maxResultBytes`). */
export const DEFAULT_MAX_RESULT_BYTES = 20_000;

export interface TextBlock {
	type: "text";
	text: string;
}
export interface ImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}
export type ContentBlock = TextBlock | ImageBlock;

export interface McpResultTruncation {
	/** Total bytes of text in the result before limiting. */
	totalBytes: number;
	/** Bytes of text omitted by the middle cut. */
	omittedBytes: number;
}

/** `details` attached to every pi tool result produced by this extension. */
export interface McpResultDetails {
	server: string;
	tool?: string;
	isError?: boolean;
	evidenceId?: string;
	/** Number of matching tools (search_tools only). */
	matched?: number;
	truncation?: McpResultTruncation;
	/** Temp file holding the full text, present when the result was truncated. */
	fullOutputPath?: string;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes}B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

/**
 * Slice `text` between two byte offsets, snapped to UTF-8 character
 * boundaries so the result is always valid UTF-8.
 */
function sliceUtf8(text: string, startByte: number, endByte: number): string {
	const buf = Buffer.from(text, "utf8");
	const start = Math.max(0, Math.min(startByte, buf.length));
	const end = Math.max(start, Math.min(endByte, buf.length));
	let from = start;
	let to = end;
	while (from < to && (buf[from] & 0xc0) === 0x80) from++; // don't start mid-character
	while (to > from && (buf[to] & 0xc0) === 0x80) to--; // don't end mid-character
	return buf.subarray(from, to).toString("utf8");
}

/** Middle cut: keep ~half the budget at the head and ~half at the tail. */
function cutToBudget(text: string, maxBytes: number): { head: string; tail: string } | null {
	if (byteLength(text) <= maxBytes) return null;
	const half = Math.floor(maxBytes / 2);
	if (half <= 0) return null;
	return {
		head: sliceUtf8(text, 0, half),
		tail: sliceUtf8(text, byteLength(text) - half, byteLength(text)),
	};
}

let spillSequence = 0;

/** Write the full text to a temp file and return its path. */
export function spillToTempFile(text: string, server: string, tool: string): string {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const safeTool = (tool || "result").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
	const safeServer = (server || "server").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64);
	const file = join(tmpdir(), `pi-mcp-${safeServer}-${safeTool}-${stamp}-${++spillSequence}.txt`);
	writeFileSync(file, text, "utf8");
	return file;
}

export interface LimitOptions {
	maxBytes: number;
	server: string;
	tool: string;
}

export interface LimitedTextResult {
	text: string;
	truncated: boolean;
	totalBytes: number;
	omittedBytes: number;
	fullOutputPath?: string;
}

/** Apply the budget to a single text, spilling the full text to a temp file when truncated. */
export function limitResultText(text: string, options: LimitOptions): LimitedTextResult {
	const totalBytes = byteLength(text);
	if (totalBytes <= options.maxBytes) {
		return { text, truncated: false, totalBytes, omittedBytes: 0 };
	}
	const fullOutputPath = spillToTempFile(text, options.server, options.tool);
	const cut = cutToBudget(text, options.maxBytes);
	if (!cut) {
		// Budget too small to cut meaningfully (maxBytes <= 2): head-only prefix.
		const head = sliceUtf8(text, 0, options.maxBytes);
		const omittedBytes = totalBytes - byteLength(head);
		return {
			text: `${head}\n\n[… ${formatBytes(omittedBytes)} omitted; full output saved to: ${fullOutputPath}]`,
			truncated: true,
			totalBytes,
			omittedBytes,
			fullOutputPath,
		};
	}
	const marker = `\n\n[… ${formatBytes(totalBytes - byteLength(cut.head) - byteLength(cut.tail))} omitted; full output saved to: ${fullOutputPath}]\n\n`;
	return {
		text: cut.head + marker + cut.tail,
		truncated: true,
		totalBytes,
		omittedBytes: totalBytes - byteLength(cut.head) - byteLength(cut.tail),
		fullOutputPath,
	};
}

export interface LimitedBlocksResult {
	blocks: ContentBlock[];
	truncated: boolean;
	totalBytes: number;
	omittedBytes: number;
	fullOutputPath?: string;
}

/**
 * Apply the budget across the text blocks of a result (shared budget, in
 * block order). Image blocks are never truncated or dropped. Text beyond
 * the budget is middle-cut where it fits partially and omitted where it
 * does not; the full joined text is spilled to a temp file.
 */
export function limitContentBlocks(blocks: ContentBlock[], options: LimitOptions): LimitedBlocksResult {
	const totalBytes = blocks.reduce((sum, block) => (block.type === "text" ? sum + byteLength(block.text) : sum), 0);
	if (totalBytes <= options.maxBytes) {
		return { blocks, truncated: false, totalBytes, omittedBytes: 0 };
	}

	const fullText = blocks
		.filter((block): block is TextBlock => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	const fullOutputPath = spillToTempFile(fullText, options.server, options.tool);

	const marker = `\n\n[… truncated at the ${formatBytes(options.maxBytes)} result budget; full output saved to: ${fullOutputPath}]\n\n`;
	const markerBytes = byteLength(marker);

	const out: ContentBlock[] = [];
	let used = 0;
	let shownOriginalBytes = 0;
	let omittedBlocks = 0;
	for (const block of blocks) {
		if (block.type === "image") {
			out.push(block);
			continue;
		}
		const len = byteLength(block.text);
		if (used >= options.maxBytes) {
			omittedBlocks++;
			continue;
		}
		const remaining = options.maxBytes - used;
		if (len <= remaining) {
			out.push(block);
			used += len;
			shownOriginalBytes += len;
			continue;
		}
		const cut = cutToBudget(block.text, Math.max(0, remaining - markerBytes));
		if (!cut) {
			omittedBlocks++;
			continue;
		}
		out.push({ type: "text", text: cut.head + marker + cut.tail });
		shownOriginalBytes += byteLength(cut.head) + byteLength(cut.tail);
		used = options.maxBytes;
	}
	if (omittedBlocks > 0) {
		out.push({
			type: "text",
			text: `[… ${omittedBlocks} further text block(s) omitted; full output saved to: ${fullOutputPath}]`,
		});
	}

	return {
		blocks: out,
		truncated: true,
		totalBytes,
		omittedBytes: Math.max(0, totalBytes - shownOriginalBytes),
		fullOutputPath,
	};
}