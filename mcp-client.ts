/**
 * Minimal MCP client: JSON-RPC 2.0 over a pluggable transport.
 *
 * Implements the parts of the Model Context Protocol this extension needs:
 *   - initialize / notifications/initialized handshake
 *   - tools/list (with cursor pagination) and tools/call
 *   - request cancellation via notifications/cancelled
 *   - progress notifications (notifications/progress) routed back to the
 *     in-flight tools/call that supplied the progressToken
 *   - server-initiated requests (ping answered; sampling/elicitation/roots
 *     rejected with -32601) and notifications (message, tools/list_changed)
 *
 * Wiring: the client is constructed with a `createTransport` factory that
 * receives the client's onData/onClose callbacks, avoiding circular
 * construction between client and transport.
 */

import type { JsonSchemaObject } from "./schema.ts";

export type JsonRpcId = string | number;

export interface McpToolDefinition {
	name: string;
	description?: string;
	inputSchema?: JsonSchemaObject;
	[k: string]: unknown;
}

export interface McpCallToolResult {
	content?: unknown[];
	structuredContent?: unknown;
	isError?: boolean;
	[k: string]: unknown;
}

/** Low-level message channel provided by a transport. */
export interface Transport {
	/** Send a JSON-RPC message (request or notification) to the server. */
	write(message: unknown): void;
	/** Optionally abort an in-flight request by id (HTTP transport). */
	abort?(id: JsonRpcId): void;
	/** Optionally open a server-push notification stream (HTTP transport). */
	openNotificationStream?(): void;
	/** Tear down the channel. Idempotent. */
	close(): void;
	/** True once the channel is gone. */
	closed: boolean;
	/** Child process id, if the transport runs a local server process (stdio). */
	pid?(): number | undefined;
	/** Spawn time (ms epoch) of the local server process, if available. */
	spawnedAt?(): number | undefined;
}

export type TransportFactory = (callbacks: {
	onData: (message: unknown) => void;
	onClose: (reason: string) => void;
}) => Transport;

export class McpError extends Error {
	/** JSON-RPC error code (or -1 for client-side failures). */
	code: number;
	data?: unknown;

	constructor(message: string, code: number, data?: unknown) {
		super(message);
		this.name = "McpError";
		this.code = code;
		this.data = data;
	}
}

export interface McpClientOptions {
	createTransport: TransportFactory;
	clientInfo?: { name: string; version: string };
	protocolVersion?: string;
	/** Timeout for initialize (ms). Default 60s. */
	startupTimeoutMs?: number;
	/** Default per-request timeout (ms). Default 60s. */
	requestTimeoutMs?: number;
	/** Log hook (server notifications, diagnostics). */
	onLog?: (message: string) => void;
	/** Fired when the server asks for tools/list to be refreshed. */
	onToolsListChanged?: () => void;
}

export interface RequestOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Attach a progressToken so the server may emit notifications/progress. */
	progress?: boolean;
	onProgress?: (info: { progress?: number; total?: number; message?: string }) => void;
}

export interface ServerInfo {
	name?: string;
	version?: string;
	[k: string]: unknown;
}

interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	progressTokens: Map<string, NonNullable<RequestOptions["onProgress"]>>;
}

let idCounter = 0;

export class McpClient {
	serverInfo: ServerInfo | undefined;
	negotiatedProtocolVersion: string | undefined;
	capabilities: Record<string, unknown> = {};

	private readonly createTransport: TransportFactory;
	private readonly clientInfo: { name: string; version: string };
	private readonly protocolVersion: string;
	private readonly startupTimeoutMs: number;
	private readonly requestTimeoutMs: number;
	private readonly onLog?: (message: string) => void;
	private readonly onToolsListChanged?: () => void;
	private readonly pending = new Map<JsonRpcId, PendingRequest>();
	private transport: Transport | undefined;
	private closed = false;

	constructor(options: McpClientOptions) {
		this.createTransport = options.createTransport;
		this.clientInfo = options.clientInfo ?? { name: "pi-mcp", version: "0.1.0" };
		this.protocolVersion = options.protocolVersion ?? "2025-06-18";
		this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
		this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
		this.onLog = options.onLog;
		this.onToolsListChanged = options.onToolsListChanged;
	}

	/**
	 * Create the transport, perform the initialize handshake and mark the
	 * client ready. Throws on any startup failure.
	 */
	async connect(): Promise<void> {
		if (this.transport) throw new Error("client already connected");
		this.transport = this.createTransport({
			onData: (message) => this.handleData(message),
			onClose: (reason) => this.handleClose(reason),
		});
		try {
			const result = (await this.request(
				"initialize",
				{
					protocolVersion: this.protocolVersion,
					capabilities: {},
					clientInfo: this.clientInfo,
				},
				{ timeoutMs: this.startupTimeoutMs },
			)) as Record<string, unknown>;
			this.serverInfo = (result.serverInfo as ServerInfo) ?? undefined;
			this.negotiatedProtocolVersion = (result.protocolVersion as string) ?? undefined;
			this.capabilities = (result.capabilities as Record<string, unknown>) ?? {};
			this.onLog?.(
				`initialized: server=${JSON.stringify(this.serverInfo ?? {})} protocol=${this.negotiatedProtocolVersion ?? "?"}`,
			);
			await this.notify("notifications/initialized");
			// Let HTTP transports open their server-push stream now that the
			// session id is known.
			this.transport.openNotificationStream?.();
		} catch (error) {
			this.transport.close();
			this.transport = undefined;
			throw error;
		}
	}

	get connected(): boolean {
		return !this.closed && !!this.transport && !this.transport.closed;
	}

	/** Child process id of the connected stdio server, if any. */
	get serverPid(): number | undefined {
		return this.transport?.pid?.();
	}

	/** Spawn time (ms epoch) of the connected stdio server process, if known. */
	get serverSpawnedAt(): number | undefined {
		return this.transport?.spawnedAt?.();
	}

	private nextId(): JsonRpcId {
		return `pi-mcp-${++idCounter}`;
	}

	private requireTransport(): Transport {
		if (!this.transport || this.transport.closed) {
			throw new McpError("not connected to MCP server", -1);
		}
		return this.transport;
	}

	/** Send a JSON-RPC request and await the response. */
	request(method: string, params?: unknown, options: RequestOptions = {}): Promise<unknown> {
		const transport = this.requireTransport();
		const id = this.nextId();
		const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
		const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
		if (params !== undefined) message.params = params;

		return new Promise<unknown>((resolve, reject) => {
			const entry: PendingRequest = {
				resolve,
				reject,
				timer: setTimeout(() => {
					this.pending.delete(id);
					reject(new McpError(`timeout after ${timeoutMs}ms waiting for "${method}" response`, -1));
				}, timeoutMs),
				progressTokens: new Map(),
			};
			if (options.progress && options.onProgress) {
				const token = `pt-${id}`;
				entry.progressTokens.set(token, options.onProgress);
				((message.params as Record<string, unknown>) ??= {}).progressToken = token;
			}
			this.pending.set(id, entry);

			const onAbort = () => {
				if (!this.pending.has(id)) return;
				try {
					this.notify("notifications/cancelled", { requestId: id, reason: "client abort" });
				} catch {
					/* best effort */
				}
				transport.abort?.(id);
				this._settle(id, new McpError(`"${method}" request aborted`, -1));
			};
			if (options.signal) {
				if (options.signal.aborted) {
					onAbort();
					return;
				}
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			try {
				transport.write(message);
			} catch (error) {
				this._settle(id, error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	/** Send a one-way notification. */
	notify(method: string, params?: unknown): void {
		const message: Record<string, unknown> = { jsonrpc: "2.0", method };
		if (params !== undefined) message.params = params;
		this.requireTransport().write(message);
	}

	/** tools/list with cursor pagination. */
	async listTools(): Promise<McpToolDefinition[]> {
		const tools: McpToolDefinition[] = [];
		let cursor: string | undefined;
		for (;;) {
			const params: Record<string, unknown> = cursor ? { cursor } : {};
			const result = (await this.request("tools/list", params)) as {
				tools?: McpToolDefinition[];
				nextCursor?: string;
			};
			tools.push(...(result.tools ?? []));
			if (!result.nextCursor) break;
			cursor = result.nextCursor;
			if (tools.length > 100_000) break; // safety valve
		}
		return tools;
	}

	/** tools/call. */
	async callTool(
		name: string,
		toolArgs: Record<string, unknown>,
		options: RequestOptions = {},
	): Promise<McpCallToolResult> {
		const result = (await this.request("tools/call", { name, arguments: toolArgs ?? {} }, options)) as
			| McpCallToolResult
			| undefined;
		return result ?? {};
	}

	async ping(): Promise<void> {
		await this.request("ping", {}, { timeoutMs: 10_000 });
	}

	/** Close the client and its transport. Idempotent. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this._rejectAll(new McpError("client closed", -1));
		this.transport?.close();
		this.transport = undefined;
	}

	// ------------------------------------------------------------------
	// message routing (called by the transport)
	// ------------------------------------------------------------------

	/** Route a message received from the server. */
	handleData(message: unknown): void {
		if (this.closed || !message || typeof message !== "object" || Array.isArray(message)) return;
		const msg = message as Record<string, unknown>;

		// Response to one of our requests.
		if ("id" in msg && ("result" in msg || "error" in msg) && !("method" in msg)) {
			const id = msg.id as JsonRpcId;
			const entry = this.pending.get(id);
			if (!entry) return; // late/stale response
			if (msg.error !== undefined && msg.error !== null) {
				const err = msg.error as { code?: number; message?: string; data?: unknown };
				this._settle(id, new McpError(err.message ?? "unknown server error", err.code ?? -1, err.data));
			} else {
				this._settle(id, undefined, msg.result);
			}
			return;
		}

		// Server-initiated request.
		if ("id" in msg && "method" in msg) {
			void this._handleServerRequest(msg);
			return;
		}

		// Notification.
		if ("method" in msg && !("id" in msg)) {
			void this._handleNotification(msg);
		}
	}

	/** React to the transport closing underneath us. */
	handleClose(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		this._rejectAll(new McpError(`server connection closed: ${reason}`, -1));
	}

	private async _handleServerRequest(msg: Record<string, unknown>): Promise<void> {
		const id = msg.id as JsonRpcId;
		const method = String(msg.method);
		try {
			if (method === "ping") {
				this.transport?.write({ jsonrpc: "2.0", id, result: {} });
				return;
			}
			// Sampling, elicitation and roots are not supported by this
			// bridge in v1; reject politely so the server can carry on.
			this.onLog?.(`server requested unsupported method "${method}"`);
			this.transport?.write({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `pi-mcp does not support server requests: ${method}` },
			});
		} catch {
			/* transport gone */
		}
	}

	private async _handleNotification(msg: Record<string, unknown>): Promise<void> {
		const method = String(msg.method);
		const params = (msg.params ?? {}) as Record<string, unknown>;

		if (method === "notifications/progress") {
			const token = String(params.progressToken ?? "");
			for (const entry of this.pending.values()) {
				const cb = entry.progressTokens.get(token);
				if (cb) {
					cb({
						progress: typeof params.progress === "number" ? params.progress : undefined,
						total: typeof params.total === "number" ? params.total : undefined,
						message: typeof params.message === "string" ? params.message : undefined,
					});
					break;
				}
			}
			return;
		}

		if (method === "notifications/message") {
			const data = params.data;
			this.onLog?.(
				`server log [${String(params.level ?? "log")}]: ${typeof data === "string" ? data : JSON.stringify(data)}`,
			);
			return;
		}

		if (method === "notifications/tools/list_changed") {
			this.onToolsListChanged?.();
			return;
		}
		// notifications/cancelled and anything else: ignore.
	}

	private _settle(id: JsonRpcId, error?: Error, result?: unknown): void {
		const entry = this.pending.get(id);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.pending.delete(id);
		if (error) entry.reject(error);
		else entry.resolve(result);
	}

	private _rejectAll(error: Error): void {
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(error);
			this.pending.delete(id);
		}
	}
}