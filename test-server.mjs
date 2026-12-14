#!/usr/bin/env node
/**
 * Tiny dependency-free MCP stdio server for testing pi-mcp.
 *
 * Exposes four tools (echo, add, now, blob) so the extension's inline
 * registration path and multi-server config merging can be exercised
 * without a heavyweight backend. `blob` returns a large filler result for
 * testing output budgeting.
 *
 * Register it in .pi/mcp.json (project) or ~/.pi/agent/mcp.json (global):
 *   "test": { "command": "node", "args": ["/abs/path/to/test-server.mjs"] }
 */

import * as readline from "node:readline";

const TOOLS = {
	echo: {
		description: "Echo the input text back, prefixed with 'echo:'.",
		inputSchema: {
			type: "object",
			properties: { text: { type: "string", description: "Text to echo" } },
			required: ["text"],
		},
	},
	add: {
		description: "Add two integers and return the sum.",
		inputSchema: {
			type: "object",
			properties: {
				a: { type: "integer", description: "First addend" },
				b: { type: "integer", description: "Second addend" },
			},
			required: ["a", "b"],
		},
	},
	now: {
		description: "Return the current server time as ISO-8601.",
		inputSchema: { type: "object", properties: {} },
	},
	blob: {
		description: "Return a filler analysis result of roughly `bytes` bytes (for truncation testing).",
		inputSchema: {
			type: "object",
			properties: { bytes: { type: "integer", description: "Approximate total output size in bytes" } },
		},
	},
};

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const replyError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

readline
	.createInterface({ input: process.stdin, terminal: false })
	.on("line", (line) => {
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			return; // ignore garbage
		}
		if (message.id === undefined) return; // notification (e.g. initialized)
		const { id, method, params } = message;
		switch (method) {
			case "initialize":
				return reply(id, {
					protocolVersion: "2025-06-18",
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "test-server", version: "0.0.1" },
				});
			case "ping":
				return reply(id, {});
			case "tools/list":
				return reply(
					id,
					{
						tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, ...tool })),
					},
				);
			case "tools/call": {
				const name = params?.name;
				const tool = TOOLS[name];
				if (!tool) return replyError(id, -32602, `unknown tool: ${name}`);
				const args = params?.arguments ?? {};
				let text;
				switch (name) {
					case "echo":
						text = `echo: ${args.text}`;
						break;
					case "add":
						text = String(Number(args.a) + Number(args.b));
						break;
					case "now":
						text = new Date().toISOString();
						break;
					case "blob": {
						const target = Math.max(1024, Math.min(5_000_000, Math.floor(Number(args.bytes) || 60_000)));
						const envelope = { evidence_id: "ev_blob_0001", subject: { kind: "filler" } };
						const payload = "x".repeat(Math.max(0, target - JSON.stringify(envelope).length));
						text = JSON.stringify({ ...envelope, payload });
						break;
					}
					default:
						text = "unreachable";
				}
				return reply(id, { content: [{ type: "text", text }] });
			}
			default:
				return replyError(id, -32601, `method not found: ${method}`);
		}
	});