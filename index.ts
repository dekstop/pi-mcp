/**
 * pi-mcp — Model Context Protocol bridge for pi.
 *
 * Reads MCP server registrations from the standard `mcp.json` format
 * (~/.pi/agent/mcp.json, merged with <cwd>/.pi/mcp.json), connects to each
 * enabled server, and exposes its tools to the LLM either inline (one pi
 * tool per MCP tool, named `<server>_<tool>`) or — for servers with a large
 * tool surface — through a compact `<server>_search_tools` /
 * `<server>_call_tool` dispatcher pair.
 *
 * See DESIGN.md for the full design and README.md for usage.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { loadMcpConfig, effectiveTransportType, toolAllowed, CLIENT_INFO, type McpServerConfig } from "./config.ts";
import { McpClient, McpError, type McpToolDefinition, type RequestOptions } from "./mcp-client.ts";
import { createStdioTransport } from "./stdio-transport.ts";
import { createHttpTransport } from "./http-transport.ts";
import {
	sanitizeInputSchema,
	schemaCompiles,
	permissiveObjectSchema,
	buildToolName,
	uniqueToolName,
	schemaToDescriptionSnippet,
	type JsonSchemaObject,
} from "./schema.ts";
import {
	DEFAULT_MAX_RESULT_BYTES,
	formatBytes,
	limitContentBlocks,
	limitResultText,
	type ContentBlock,
	type McpResultDetails,
} from "./result-guard.ts";
import { mcpRenderResult } from "./renderers.ts";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 600_000; // heavy analysis can be slow to cold-start
const DEFAULT_MAX_INLINE_TOOLS = 32;
const LOG_TAIL = 30;

/** Model-facing budget for one result, per server config or the default. */
function resultBudget(state: ServerState): number {
	const configured = state.config.maxResultBytes;
	return configured !== undefined && Number.isFinite(configured) && configured > 0
		? Math.floor(configured)
		: DEFAULT_MAX_RESULT_BYTES;
}

/** Directory containing this extension (for ${EXT_DIR} config expansion). */
function extensionDir(): string {
	try {
		return fileURLToPath(new URL(".", import.meta.url).href);
	} catch {
		return process.cwd();
	}
}

interface ServerState {
	name: string;
	config: McpServerConfig;
	client: McpClient | null;
	status: "connected" | "error" | "disabled";
	error?: string;
	/** Last successfully listed (filtered) tools. */
	tools: McpToolDefinition[];
	/** Total tools reported by the server before filtering. */
	reportedToolCount: number;
	/** pi tool name -> MCP tool name (inline mode). */
	registeredNames: Map<string, string>;
	/** pi tool names registered for this server (any mode). */
	piToolNames: Set<string>;
	registrationMode: "inline" | "dispatch";
	logs: string[];
	stderrTail: () => string;
}

export default async function (pi: ExtensionAPI) {
	if (process.env.PI_MCP_DISABLE) return; // kill switch

	const cwd = process.cwd();
	const { servers, errors: configErrors, filesRead } = loadMcpConfig(cwd, extensionDir());
	const states = new Map<string, ServerState>();

	for (const [name, config] of Object.entries(servers)) {
		states.set(name, {
			name,
			config,
			client: null,
			status: config.disabled ? "disabled" : "error",
			tools: [],
			reportedToolCount: 0,
			registeredNames: new Map(),
			piToolNames: new Set(),
			registrationMode: "inline",
			logs: [],
			stderrTail: () => "",
		});
	}

	if (states.size === 0 && configErrors.length === 0) return; // nothing configured

	const allPiToolNames = new Set<string>();

	function log(state: ServerState, message: string): void {
		state.logs.push(`[${new Date().toISOString()}] ${message}`);
		if (state.logs.length > LOG_TAIL) state.logs.splice(0, state.logs.length - LOG_TAIL);
	}

	// ------------------------------------------------------------------
	// connection + tool registration
	// ------------------------------------------------------------------

	async function connect(name: string): Promise<void> {
		const state = states.get(name);
		if (!state) throw new Error(`unknown server "${name}"`);
		const cfg = state.config;

		if (cfg.disabled) {
			state.status = "disabled";
			throw new Error(`server "${name}" is disabled in config`);
		}

		// Tear down any previous client.
		try {
			state.client?.close();
		} catch {
			/* ignore */
		}
		state.client = null;

		const transportType = effectiveTransportType(cfg);
		const type = (cfg.type || "").toLowerCase();
		if (type === "sse" || type === "websocket") {
			throw new Error(`server "${name}": transport "${type}" is not supported (use stdio or http)`);
		}
		if (transportType === "stdio" && !cfg.command) {
			throw new Error(`server "${name}": stdio transport requires "command"`);
		}
		if (transportType === "http" && !cfg.url) {
			throw new Error(`server "${name}": http transport requires "url"`);
		}

		const client = new McpClient({
			createTransport: ({ onData, onClose }) => {
				if (transportType === "stdio") {
					const transport = createStdioTransport(
						{
							command: cfg.command as string,
							args: cfg.args ?? [],
							env: cfg.env,
							cwd: cfg.cwd,
						},
						{ onData, onClose },
					);
					state.stderrTail = transport.stderrTail;
					return transport;
				}
				return createHttpTransport({ url: cfg.url as string, headers: cfg.headers }, { onData, onClose });
			},
			clientInfo: CLIENT_INFO,
			startupTimeoutMs: cfg.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
			requestTimeoutMs: 120_000,
			onLog: (message) => log(state, message),
			onToolsListChanged: () => {
				log(state, "server reported tools/list_changed; refreshing");
				void refreshTools(state);
			},
		});

		try {
			await client.connect();
			const tools = await client.listTools();
			state.client = client;
			state.status = "connected";
			state.error = undefined;
			state.reportedToolCount = tools.length;
			state.tools = tools.filter((tool) => toolAllowed(cfg.tools, tool.name));
			log(state, `connected; ${tools.length} tools (${state.tools.length} after filter)`);
			registerTools(state);
		} catch (error) {
			state.status = "error";
			state.error = summarizeError(error, state);
			log(state, `connection failed: ${state.error}`);
			try {
				client.close();
			} catch {
				/* ignore */
			}
			throw error;
		}
	}

	function summarizeError(error: unknown, state: ServerState): string {
		const message = error instanceof Error ? error.message : String(error);
		const stderr = safeStderrTail(state);
		return stderr ? `${message}\n--- server stderr (tail) ---\n${stderr}` : message;
	}

	function safeStderrTail(state: ServerState): string {
		try {
			return state.stderrTail().slice(-4096).trim();
		} catch {
			return "";
		}
	}

	async function refreshTools(state: ServerState): Promise<void> {
		if (!state.client?.connected) return;
		try {
			const tools = await state.client.listTools();
			state.reportedToolCount = tools.length;
			state.tools = tools.filter((tool) => toolAllowed(state.config.tools, tool.name));
			registerTools(state);
		} catch (error) {
			log(state, `tools/list refresh failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function pickRegistrationMode(state: ServerState): "inline" | "dispatch" {
		const cfg = state.config;
		const mode = cfg.inlineTools ?? "auto";
		if (mode === "inline") return "inline";
		if (mode === "dispatch") return "dispatch";
		return state.tools.length <= (cfg.maxInlineTools ?? DEFAULT_MAX_INLINE_TOOLS) ? "inline" : "dispatch";
	}

	function registerTools(state: ServerState): void {
		const mode = pickRegistrationMode(state);
		state.registrationMode = mode;

		// Drop previous registrations for this server, then re-register the
		// current list (registerTool replaces by name).
		for (const piName of state.piToolNames) {
			allPiToolNames.delete(piName);
			state.registeredNames.delete(piName);
		}
		state.piToolNames.clear();

		if (mode === "dispatch") {
			registerDispatchTools(state);
			return;
		}

		const prefix = state.config.toolPrefix ?? state.name;
		for (const tool of state.tools) {
			const base = buildToolName(prefix, tool.name);
			const piName = uniqueToolName(base, allPiToolNames);
			allPiToolNames.add(piName);
			state.piToolNames.add(piName);
			state.registeredNames.set(piName, tool.name);

			const { parameters, description } = buildParameters(state, tool);

			pi.registerTool({
				name: piName,
				label: `${state.name}: ${tool.name}`,
				description,
				parameters: parameters as never,
				executionMode: state.config.executionMode ?? "sequential",
				renderResult: mcpRenderResult as never,
				async execute(_toolCallId, params, signal, onUpdate, _ctx) {
					return await runToolCall(state, tool.name, params, signal, onUpdate);
				},
			});
		}
	}

	/** Compact dispatcher pair for servers with a large tool surface. */
	function registerDispatchTools(state: ServerState): void {
		const prefix = state.config.toolPrefix ?? state.name;
		const serverName = state.name;
		const executionMode = state.config.executionMode ?? "sequential";

		const searchName = uniqueToolName(buildToolName(prefix, "search_tools"), allPiToolNames);
		const callName = uniqueToolName(buildToolName(prefix, "call_tool"), allPiToolNames);
		allPiToolNames.add(searchName);
		allPiToolNames.add(callName);
		state.piToolNames.add(searchName);
		state.piToolNames.add(callName);

		const budgetNote = `Listings and results larger than ${formatBytes(resultBudget(state))} are truncated in context; the full text is saved to a temp file named in the result.`;

		pi.registerTool({
			name: searchName,
			label: `${serverName}: search tools`,
			description:
				`Search the tools offered by MCP server "${serverName}". ` +
				`Omit query to list all tools (names + one-line summaries). ` +
				`Use includeSchemas to fetch full input schemas for the matches. ` +
				`Run a tool with ${callName}. ` +
				budgetNote,
			parameters: Type.Object({
				query: Type.Optional(
					Type.String({
						description: "Case-insensitive substring matched against tool names and descriptions",
					}),
				),
				includeSchemas: Type.Optional(
					Type.Boolean({ description: "Include full JSON input schemas for matches (default: when ≤10 match)" }),
				),
			}) as never,
			executionMode,
			renderResult: mcpRenderResult as never,
			async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
				const stateNow = states.get(serverName);
				if (!stateNow) throw new Error(`server "${serverName}" disappeared`);
				const query =
					typeof (params as { query?: unknown }).query === "string" ? (params as { query: string }).query.trim() : "";
				const wantsSchemas = !!(params as { includeSchemas?: boolean }).includeSchemas;
				const tools = stateNow.tools;
				const matched = query
					? tools.filter(
							(t) =>
								t.name.toLowerCase().includes(query.toLowerCase()) ||
								(t.description ?? "").toLowerCase().includes(query.toLowerCase()),
						)
					: tools;
				const includeSchemas = wantsSchemas || matched.length <= 10;
				const lines = [`MCP server "${serverName}": ${matched.length}/${tools.length} tools matched.`];
				for (const tool of matched.slice(0, 200)) {
					const summary = (tool.description ?? "").split("\n")[0].slice(0, 200);
					lines.push(`- ${tool.name}: ${summary}`);
					if (includeSchemas) lines.push(`  inputSchema: ${schemaToDescriptionSnippet(tool.inputSchema)}`);
				}
				if (matched.length > 200) lines.push(`… ${matched.length - 200} more matches omitted; narrow the query.`);
				const limited = limitResultText(lines.join("\n"), {
					maxBytes: resultBudget(stateNow),
					server: serverName,
					tool: "search_tools",
				});
				const details: McpResultDetails = { server: serverName, matched: matched.length };
				if (limited.truncated) {
					details.truncation = { totalBytes: limited.totalBytes, omittedBytes: limited.omittedBytes };
					details.fullOutputPath = limited.fullOutputPath;
				}
				return {
					content: [{ type: "text", text: limited.text }] as ContentBlock[],
					details,
				};
		},
		});

		pi.registerTool({
			name: callName,
			label: `${serverName}: call tool`,
			description: `Call a tool on MCP server "${serverName}" by name. Find names and input schemas with ${searchName}. ${budgetNote}`,
			parameters: Type.Object({
				tool: Type.String({ description: `Exact MCP tool name on server "${serverName}"` }),
				callArgs: Type.Optional(
					Type.Record(Type.String(), Type.Unknown(), {
						description: "Arguments object for the MCP tool (may be omitted for tools with no parameters)",
					}),
				),
			}) as never,
			executionMode,
			async execute(_toolCallId, params, signal, onUpdate, _ctx) {
				const raw = params as { tool?: unknown; callArgs?: unknown };
				const toolName = typeof raw.tool === "string" ? raw.tool : "";
				if (!toolName) throw new Error("missing required parameter: tool");
				const args =
					raw.callArgs && typeof raw.callArgs === "object" && !Array.isArray(raw.callArgs)
						? (raw.callArgs as Record<string, unknown>)
						: {};
				return await runToolCall(state, toolName, args, signal, onUpdate);
			},
		});
	}

	function buildParameters(state: ServerState, tool: McpToolDefinition): { parameters: JsonSchemaObject; description: string } {
		const sanitized = sanitizeInputSchema(tool.inputSchema);
		const compilable = sanitized !== undefined && schemaCompiles(sanitized);
		let parameters: JsonSchemaObject = sanitized ?? permissiveObjectSchema();
		let description =
			tool.description?.trim() ||
			`MCP tool "${tool.name}" provided by MCP server "${state.name}".`;

		if (!compilable) {
			parameters = permissiveObjectSchema();
			description += `\n\nNote: the server's inputSchema could not be compiled for client-side validation. Intended schema:\n${schemaToDescriptionSnippet(tool.inputSchema)}`;
		}
		description += `\n\nResults larger than ${formatBytes(resultBudget(state))} are truncated in context; the full output is saved to a temp file named in the result.`;
		return { parameters, description };
	}

	async function runToolCall(
		state: ServerState,
		mcpToolName: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: { content: ContentBlock[]; details: unknown }) => void) | undefined,
	): Promise<{ content: ContentBlock[]; details: Record<string, unknown> }> {
		let client = state.client;
		if (!client?.connected) {
			// One automatic reconnect attempt before failing the call.
			await connect(state.name);
			client = state.client;
			if (!client) throw new McpError(`server "${state.name}" is not connected`, -1);
		}

		// Verify the tool still exists (helps dispatcher users with typos).
		if (!state.tools.some((t) => t.name === mcpToolName)) {
			const known = state.tools.map((t) => t.name).slice(0, 20).join(", ");
			throw new McpError(
				`unknown tool "${mcpToolName}" on server "${state.name}". Known tools include: ${known}${state.tools.length > 20 ? ", …" : ""}`,
				-1,
			);
		}

		const options: RequestOptions = {
			timeoutMs: state.config.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
			signal,
			progress: true,
			onProgress: (info) => {
				const text =
					info.message ??
					(info.progress !== undefined
						? `progress ${info.progress}${info.total !== undefined ? `/${info.total}` : ""}`
						: "working…");
				onUpdate?.({
					content: [{ type: "text", text: `⏳ ${text}` }],
					details: { server: state.name, tool: mcpToolName, progress: info },
				});
			},
		};

		const result = await client.callTool(mcpToolName, (params ?? {}) as Record<string, unknown>, options);
		const content = mapContent(result.content);

		if (content.length === 0 && result.structuredContent !== undefined) {
			content.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
		}

		const details: McpResultDetails = {
			server: state.name,
			tool: mcpToolName,
			isError: !!result.isError,
		};
		const text = content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		const evidenceId = extractEvidenceId(text);
		if (evidenceId) details.evidenceId = evidenceId;

		if (result.isError) {
			throw new Error(
				`MCP tool error from ${state.name}.${mcpToolName}: ${text.slice(0, 4000) || "server returned isError with no message"}`,
			);
		}

		// Budget the model-facing text; spill the full text to a temp file when truncated.
		const limited = limitContentBlocks(content, {
			maxBytes: resultBudget(state),
			server: state.name,
			tool: mcpToolName,
		});
		if (limited.truncated) {
			details.truncation = { totalBytes: limited.totalBytes, omittedBytes: limited.omittedBytes };
			details.fullOutputPath = limited.fullOutputPath;
		}
		return { content: limited.blocks, details };
	}

	// ------------------------------------------------------------------
	// commands + lifecycle
	// ------------------------------------------------------------------

	pi.registerCommand("mcp", {
		description: "MCP servers: /mcp | /mcp reconnect <name|all> | /mcp tools <name> | /mcp logs <name>",
		handler: async (args, ctx) => {
			const [sub, ...rest] = (args ?? "").trim().split(/\s+/);
			const target = rest.join(" ").trim();

			if (!sub || sub === "status") {
				const lines = [...states.values()].map((state) => {
					let detail: string;
					if (state.status === "connected") {
						const mode =
							state.registrationMode === "dispatch"
								? "dispatch (search+call)"
								: `inline (${state.tools.length} tools)`;
						detail = `${mode}${state.reportedToolCount !== state.tools.length ? `, ${state.reportedToolCount} reported` : ""}`;
						const proc = processDetail(state);
						if (proc) detail += `, ${proc}`;
					} else if (state.status === "disabled") {
						detail = "disabled";
					} else {
						detail = `error: ${firstLine(state.error ?? "unknown")}`;
					}
					return `• ${state.name} [${state.status}] — ${detail}`;
				});
				const header = states.size === 0 ? "No MCP servers configured." : `MCP servers (from ${filesRead.join(", ")}):`;
				ctx.ui.notify([header, ...lines].join("\n"), states.size === 0 ? "warning" : "info");
				return;
			}

			if (sub === "reconnect") {
				const names = !target || target === "all" ? [...states.keys()] : [target];
				for (const name of names) {
					if (!states.has(name)) {
						ctx.ui.notify(`Unknown MCP server "${name}". Known: ${[...states.keys()].join(", ")}`, "warning");
						continue;
					}
					try {
						await connect(name);
						const state = states.get(name);
						ctx.ui.notify(
							`Reconnected "${name}" (${state?.tools.length ?? 0} tools, mode=${state?.registrationMode})`,
							"success",
						);
					} catch (error) {
						ctx.ui.notify(`Reconnect "${name}" failed: ${firstLine(error instanceof Error ? error.message : String(error))}`, "error");
					}
				}
				return;
			}

			if (sub === "tools") {
				const state = states.get(target);
				if (!state) {
					ctx.ui.notify(`Usage: /mcp tools <name>. Known: ${[...states.keys()].join(", ")}`, "warning");
					return;
				}
				const file = join(tmpdir(), `pi-mcp-tools-${state.name}.txt`);
				const body = state.tools
					.map((tool) => `${tool.name}\t${(tool.description ?? "").split("\n")[0].slice(0, 160)}`)
					.join("\n");
				writeFileSync(file, `# ${state.name} (${state.status}, mode=${state.registrationMode}, ${state.tools.length} tools)\n${body}\n`);
				ctx.ui.notify(`Wrote ${state.tools.length} tool names to ${file}`, "info");
				return;
			}

			if (sub === "logs") {
				const state = states.get(target);
				if (!state) {
					ctx.ui.notify(`Usage: /mcp logs <name>. Known: ${[...states.keys()].join(", ")}`, "warning");
					return;
				}
				const file = join(tmpdir(), `pi-mcp-logs-${state.name}.txt`);
				const stderr = safeStderrTail(state);
				writeFileSync(
					file,
					`# ${state.name} status=${state.status}\nerror: ${state.error ?? "-"}\nserver process: ${processDetail(state) || "n/a"}\n\n## extension log\n${state.logs.join("\n")}\n\n## server stderr (tail)\n${stderr || "(empty)"}\n`,
				);
				ctx.ui.notify(`Wrote diagnostics for "${state.name}" to ${file}`, "info");
				return;
			}

			ctx.ui.notify("Usage: /mcp | /mcp reconnect <name|all> | /mcp tools <name> | /mcp logs <name>", "warning");
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const parts: string[] = [];
		for (const state of states.values()) {
			if (state.status === "connected") {
				const proc = processDetail(state);
				parts.push(
					(state.registrationMode === "dispatch"
						? `${state.name}: ${state.tools.length} tools via dispatch`
						: `${state.name}: ${state.tools.length} tools`) + (proc ? ` (${proc})` : ""),
				);
			} else if (state.status === "error") {
				parts.push(`${state.name}: ERROR (${firstLine(state.error ?? "")})`);
			}
		}
		for (const err of configErrors) parts.push(`config: ${err}`);
		if (parts.length > 0) {
			ctx.ui.notify(`pi-mcp — ${parts.join(" | ")}. Run /mcp for details.`, "info");
		}
	});

	pi.on("session_shutdown", async () => {
		for (const state of states.values()) {
			try {
				state.client?.close();
			} catch {
				/* ignore */
			}
			state.client = null;
			state.status = state.config.disabled ? "disabled" : "error";
		}
	});

	// ------------------------------------------------------------------
	// startup: connect every enabled server in parallel
	// ------------------------------------------------------------------

	const connectable = [...states.values()].filter((state) => !state.config.disabled);
	if (connectable.length > 0) {
		await Promise.allSettled(connectable.map((state) => connect(state.name)));
	}
}

// ----------------------------------------------------------------------
// helpers
// ----------------------------------------------------------------------

function mapContent(blocks: unknown): ContentBlock[] {
	const out: ContentBlock[] = [];
	if (!Array.isArray(blocks)) return out;
	for (const raw of blocks) {
		if (!raw || typeof raw !== "object") continue;
		const block = raw as Record<string, unknown>;
		switch (block.type) {
			case "text":
				out.push({ type: "text", text: String(block.text ?? "") });
				break;
			case "image":
				if (typeof block.data === "string") {
					out.push({ type: "image", data: block.data, mimeType: String(block.mimeType ?? "image/png") });
				}
				break;
			case "resource": {
				const resource = (block.resource ?? {}) as Record<string, unknown>;
				const uri = String(resource.uri ?? block.uri ?? "(unknown uri)");
				if (typeof resource.text === "string") {
					out.push({ type: "text", text: `Resource ${uri}:\n${resource.text}` });
				} else if (typeof resource.blob === "string") {
					const size = Math.round((resource.blob.length * 3) / 4);
					out.push({
						type: "text",
						text: `Resource ${uri}: ${String(resource.mimeType ?? "application/octet-stream")} (~${size} bytes, base64 blob not embedded)`,
					});
				} else {
					out.push({ type: "text", text: `Resource ${uri}` });
				}
				break;
			}
			case "resource_link": {
				const title = block.title ? ` (${String(block.title)})` : "";
				const desc = block.description ? ` — ${String(block.description)}` : "";
				out.push({ type: "text", text: `Resource link: ${String(block.uri ?? "")}${title}${desc}` });
				break;
			}
			default:
				out.push({ type: "text", text: JSON.stringify(block) });
		}
	}
	return out;
}

/** Some servers wrap analysis results in JSON envelopes that carry an evidence id. */
function extractEvidenceId(text: string): string | undefined {
	if (!text || text.length > 2_000_000) return undefined;
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(trimmed) as Record<string, unknown>;
		const direct = parsed.evidence_id;
		if (typeof direct === "string") return direct;
		const nested = parsed.result;
		if (nested && typeof nested === "object" && typeof (nested as Record<string, unknown>).evidence_id === "string") {
			return (nested as Record<string, unknown>).evidence_id as string;
		}
	} catch {
		/* not JSON */
	}
	return undefined;
}

function firstLine(value: string): string {
	return (value ?? "").split("\n")[0].slice(0, 200);
}

/** stdio server process info for status output: "pid 123, up 5m", or "remote" for http. Empty when not connected. */
function processDetail(state: ServerState): string {
	const client = state.client;
	if (!client?.connected) return "";
	const pid = client.serverPid;
	if (pid === undefined) return "remote";
	const started = client.serverSpawnedAt;
	return started ? `pid ${pid}, up ${formatUptime(Date.now() - started)}` : `pid ${pid}`;
}

function formatUptime(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}