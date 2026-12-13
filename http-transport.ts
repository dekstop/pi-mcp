/**
 * Streamable HTTP transport (MCP 2025-03-26 style).
 *
 * - Requests: JSON-RPC messages POSTed to `url`. The server answers either
 *   with a single JSON document or with an SSE stream carrying the response.
 * - Session: the `mcp-session-id` response header (if any) is replayed on
 *   subsequent requests; the session is terminated with DELETE on close.
 * - Server push: a best-effort GET `text/event-stream` is opened after
 *   initialize so server-initiated notifications/progress can arrive. Failure
 *   to open or maintain the stream is non-fatal.
 *
 * This transport is exercised less than stdio in practice; it is marked
 * experimental in the README.
 */

import type { JsonRpcId, Transport } from "./mcp-client.ts";

export interface HttpTransportOptions {
	url: string;
	headers?: Record<string, string>;
	/** Max bytes of an error response body kept for diagnostics. */
	errorBodyBytes?: number;
}

const SSE_ACCEPT = "application/json, text/event-stream";

export function createHttpTransport(
	options: HttpTransportOptions,
	callbacks: { onData: (message: unknown) => void; onClose: (reason: string) => void },
): Transport {
	const errorBodyBytes = options.errorBodyBytes ?? 2048;

	let closed = false;
	let sessionId: string | undefined;
	const inFlight = new Map<JsonRpcId, AbortController>();
	let notificationReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let notificationController: AbortController | undefined;
	let notificationRetries = 0;

	const baseHeaders = (): Record<string, string> => {
		const headers: Record<string, string> = {
			Accept: SSE_ACCEPT,
			"Content-Type": "application/json",
			...(options.headers ?? {}),
		};
		if (sessionId) headers["Mcp-Session-Id"] = sessionId;
		return headers;
	};

	const handleClose = (reason: string) => {
		if (closed) return;
		closed = true;
		for (const controller of inFlight.values()) {
			try {
				controller.abort();
			} catch {
				/* ignore */
			}
		}
		inFlight.clear();
		try {
			notificationController?.abort();
		} catch {
			/* ignore */
		}
		// Terminate the session server-side (best effort, fire and forget).
		if (sessionId) {
			fetch(options.url, { method: "DELETE", headers: baseHeaders() }).catch(() => {});
		}
		callbacks.onClose(reason);
	};

	// ------------------------------------------------------------------
	// SSE parsing
	// ------------------------------------------------------------------

	const feedSSE = (
		chunk: string,
		state: { buffer: string },
		onMessage: (message: unknown) => void,
	): void => {
		state.buffer += chunk;
		let boundary: number;
		// SSE frames are separated by a blank line (\n\n, tolerating \r\n).
		for (;;) {
			const normalized = state.buffer.replace(/\r\n/g, "\n");
			boundary = normalized.indexOf("\n\n");
			if (boundary < 0) {
				state.buffer = normalized;
				break;
			}
			const frame = normalized.slice(0, boundary);
			state.buffer = normalized.slice(boundary + 2);
			const dataLines: string[] = [];
			for (const line of frame.split("\n")) {
				if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
			}
			if (dataLines.length === 0) continue;
			try {
				onMessage(JSON.parse(dataLines.join("\n")));
			} catch {
				/* non-JSON frame: ignore */
			}
		}
	};

	// ------------------------------------------------------------------
	// POST (requests + notifications)
	// ------------------------------------------------------------------

	const post = async (message: Record<string, unknown>): Promise<void> => {
		const id = (message.id as JsonRpcId | undefined) ?? undefined;
		const controller = new AbortController();
		const waitIds = new Set<JsonRpcId>();
		if (id !== undefined) {
			inFlight.set(id, controller);
			waitIds.add(id);
		}

		let response: Response;
		try {
			response = await fetch(options.url, {
				method: "POST",
				headers: baseHeaders(),
				body: JSON.stringify(message),
				signal: controller.signal,
			});
		} catch (error) {
			if (id !== undefined) inFlight.delete(id);
			if (!closed && (error as Error).name !== "AbortError") {
				callbacks.onData(syntheticError(id ?? "n/a", `fetch failed: ${(error as Error).message}`));
			}
			return;
		}

		try {
			const newSession = response.headers.get("mcp-session-id");
			if (newSession) sessionId = newSession;

			if (!response.ok) {
				const body = await safeReadText(response, errorBodyBytes);
				callbacks.onData(syntheticError(id ?? "n/a", `HTTP ${response.status} ${response.statusText}: ${body}`));
				return;
			}

			if (response.status === 202 || response.status === 204) {
				// Notification accepted (or no content): nothing to deliver.
				return;
			}

			const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
			if (contentType.includes("text/event-stream")) {
				if (!response.body) return;
				const reader = response.body.getReader();
				const decoder = new TextDecoder();
				const state = { buffer: "" };
				let stop = false;
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					feedSSE(decoder.decode(value, { stream: true }), state, (msg) => {
						callbacks.onData(msg);
						// Once a response for one of this POST's requests has
						// been delivered, the server may close the stream; stop
						// reading to avoid hanging on a kept-alive connection.
						if (
							msg &&
							typeof msg === "object" &&
							"id" in (msg as object) &&
							waitIds.has((msg as { id: JsonRpcId }).id)
						) {
							stop = true;
						}
					});
					if (stop) {
						void reader.cancel().catch(() => {});
						break;
					}
				}
				return;
			}

			// Single JSON (or JSON-ish) body.
			const text = await response.text();
			if (!text.trim()) return;
			try {
				callbacks.onData(JSON.parse(text));
			} catch {
				callbacks.onData(syntheticError(id ?? "n/a", `unparseable response body: ${text.slice(0, 200)}`));
			}
		} finally {
			if (id !== undefined) inFlight.delete(id);
		}
	};

	const syntheticError = (id: JsonRpcId, message: string) => ({
		jsonrpc: "2.0",
		id,
		error: { code: -32603, message },
	});

	const safeReadText = async (response: Response, limit: number): Promise<string> => {
		try {
			const text = await response.text();
			return text.slice(0, limit);
		} catch {
			return "<no body>";
		}
	};

	// ------------------------------------------------------------------
	// GET notification stream (best effort)
	// ------------------------------------------------------------------

	const openNotificationStream = (): void => {
		if (closed) return;
		void (async () => {
			for (;;) {
				if (closed) return;
				const controller = new AbortController();
				notificationController = controller;
				try {
					const response = await fetch(options.url, {
						method: "GET",
						headers: { Accept: "text/event-stream", ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}) },
						signal: controller.signal,
					});
					if (!response.ok || !response.body) {
						// 405: server does not offer a GET stream — fine.
						return;
					}
					notificationReader = response.body.getReader();
					const decoder = new TextDecoder();
					const state = { buffer: "" };
					notificationRetries = 0;
					for (;;) {
						const { done, value } = await notificationReader.read();
						if (done) break;
						feedSSE(decoder.decode(value, { stream: true }), state, (msg) => callbacks.onData(msg));
					}
				} catch {
					/* stream dropped; retry below */
				} finally {
					notificationReader = undefined;
				}
				if (closed) return;
				notificationRetries++;
				if (notificationRetries > 5) return; // give up silently
				await delay(Math.min(30_000, 1000 * 2 ** (notificationRetries - 1)), controller.signal);
			}
		})();
	};

	const delay = (ms: number, signal: AbortSignal): Promise<void> =>
		new Promise((resolve) => {
			const timer = setTimeout(resolve, ms);
			signal.addEventListener(
				"abort",
				() => {
					clearTimeout(timer);
					resolve();
				},
				{ once: true },
			);
		});

	// ------------------------------------------------------------------
	// Transport interface
	// ------------------------------------------------------------------

	return {
		get closed() {
			return closed;
		},
		write(message: unknown) {
			if (closed) throw new Error("http transport is closed");
			const msg = message as Record<string, unknown>;
			void post(msg); // async; errors are delivered via callbacks.onData
		},
		abort(id: JsonRpcId) {
			const controller = inFlight.get(id);
			if (controller) {
				try {
					controller.abort();
				} catch {
					/* ignore */
				}
				inFlight.delete(id);
			}
		},
		openNotificationStream,
		close() {
			handleClose("closed by client");
		},
	};
}