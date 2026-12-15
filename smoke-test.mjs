#!/usr/bin/env node
/**
 * Standalone smoke test / demo for the pi-mcp extension modules.
 *
 * Runs outside pi: loads ~/.pi/agent/mcp.json, connects to every configured
 * stdio server, lists tools, validates the schema pipeline, and — when the
 * `rea` server is present — runs the minimal Ghidra example (open a small
 * binary with provider "ghidra", list procedures, decompile main, close).
 *
 * Usage:  node smoke-test.mjs [--ghidra]
 *   --ghidra  also run the full Ghidra open/analyze/decompile example
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { loadMcpConfig, effectiveTransportType, toolAllowed } from "./config.ts";
import { McpClient } from "./mcp-client.ts";
import { createStdioTransport } from "./stdio-transport.ts";
import { sanitizeInputSchema, schemaCompiles, typeboxAvailable, buildToolName } from "./schema.ts";

const runGhidra = process.argv.includes("--ghidra");
const t0 = Date.now();
const log = (...args) => console.log(`[${String(Date.now() - t0).padStart(6)}ms]`, ...args);

// ---------------------------------------------------------------- config
// Resolve ${EXT_DIR} from this module's own directory so the project-local
// .pi/mcp.json works even when invoked from elsewhere.
const extDir = fileURLToPath(new URL(".", import.meta.url));
const cfg = loadMcpConfig(process.cwd(), extDir);
if (cfg.errors.length) {
	console.error("config errors:", cfg.errors);
	process.exitCode = 1;
}
console.log(`loaded ${Object.keys(cfg.servers).length} server(s) from ${cfg.filesRead.join(", ")}`);

// ---------------------------------------------------- result budget checks
// Offline regression tests for result-guard.ts (no server needed).
{
	const { limitResultText, limitContentBlocks, DEFAULT_MAX_RESULT_BYTES } = await import("./result-guard.ts");
	const { readFileSync } = await import("node:fs");
	let failures = 0;
	const check = (name, cond) => {
		if (!cond) {
			failures++;
			console.error(`  result-guard: FAILED ${name}`);
		}
	};

	const long = JSON.stringify({ evidence_id: "ev_x", payload: "x".repeat(50_000), summary: "done" });
	const r1 = limitResultText(long, { maxBytes: DEFAULT_MAX_RESULT_BYTES, server: "s", tool: "t" });
	check("truncated flag", r1.truncated);
	check("head kept", r1.text.startsWith('{"evidence_id":"ev_x"'));
	check("tail kept", r1.text.trimEnd().endsWith('done"}'));
	check("spill file exact", readFileSync(r1.fullOutputPath, "utf8") === long);
	check("marker names spill file", r1.text.includes(r1.fullOutputPath));

	const r2 = limitResultText("short", { maxBytes: DEFAULT_MAX_RESULT_BYTES, server: "s", tool: "t" });
	check("short pass-through", !r2.truncated && r2.text === "short");

	const emoji = "é€\u{1F389}".repeat(5000);
	const r3 = limitResultText(emoji, { maxBytes: 2000, server: "s", tool: "t" });
	check("utf8-safe cut", !r3.text.includes("\uFFFD"));

	const r4 = limitContentBlocks(
		[
			{ type: "text", text: "a".repeat(1500) },
			{ type: "image", data: "abc", mimeType: "image/png" },
			{ type: "text", text: "b".repeat(40_000) },
		],
		{ maxBytes: 5000, server: "s", tool: "t" },
	);
	check("image untouched", r4.blocks.some((b) => b.type === "image"));
	check("blocks truncated", r4.truncated && r4.blocks.length > 1);
	check("spill joins text blocks", readFileSync(r4.fullOutputPath, "utf8") === "a".repeat(1500) + "\n" + "b".repeat(40_000));

	console.log(failures === 0 ? "result-guard: all checks passed" : `result-guard: ${failures} check(s) FAILED`);
	if (failures > 0) process.exitCode = 1;
}

// ------------------------------------------------ transport lifecycle checks
// Offline regression test: a stdio server spawned via the transport must be
// terminated (and reaped) promptly after client.close() — guards against
// orphaned MCP server processes (see T-005).
{
	const serverPath = join(extDir, "test-server.mjs");
	/** Captured from the client's factory so the client keeps its onData/onClose wiring. */
	let transport;
	const client = new McpClient({
		createTransport: (callbacks) =>
			(transport = createStdioTransport(
				{ command: process.execPath, args: [serverPath] },
				callbacks,
			)),
		startupTimeoutMs: 10_000,
	});
	let pid;
	try {
		await client.connect();
		pid = transport.pid();
		if (!pid) throw new Error("transport did not report a child pid");
		log(`lifecycle: spawned test-server pid=${pid}`);
		client.close();
		const deadline = Date.now() + 3_000;
		let reaped = false;
		while (Date.now() < deadline) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (error.code === "ESRCH") {
					reaped = true;
					break;
				}
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		if (!reaped) throw new Error(`test-server (pid ${pid}) still alive 3 s after close()`);
		log("lifecycle: child terminated and reaped after close() ✓");
	} catch (error) {
		console.error(`lifecycle: FAILED — ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	} finally {
		try {
			client.close();
		} catch {
			/* ignore */
		}
		if (pid) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* ignore */
			}
		}
	}
}

const results = [];

for (const [name, serverCfg] of Object.entries(cfg.servers)) {
	if (serverCfg.disabled) {
		console.log(`\n=== ${name}: skipped (disabled) ===`);
		continue;
	}
	const transportType = effectiveTransportType(serverCfg);
	if (transportType !== "stdio") {
		console.log(`\n=== ${name}: skipped (transport "${transportType}" not covered by this smoke test) ===`);
		continue;
	}

	console.log(`\n=== ${name} (stdio: ${serverCfg.command} ${serverCfg.args?.join(" ")}) ===`);
	const client = new McpClient({
		createTransport: ({ onData, onClose }) =>
			createStdioTransport(
				{ command: serverCfg.command, args: serverCfg.args ?? [], env: serverCfg.env, cwd: serverCfg.cwd },
				{ onData, onClose },
			),
		startupTimeoutMs: serverCfg.startupTimeoutMs ?? 30_000,
	});

	try {
		await client.connect();
		log(`${name}: connected — server=${JSON.stringify(client.serverInfo)} protocol=${client.negotiatedProtocolVersion}`);

		const tools = await client.listTools();
		const allowed = tools.filter((t) => toolAllowed(serverCfg.tools, t.name));
		log(`${name}: tools/list returned ${tools.length} tools (${allowed.length} after filter)`);

		// Schema pipeline check.
		if (typeboxAvailable()) {
			let ok = 0;
			const bad = [];
			for (const t of tools) {
				const s = sanitizeInputSchema(t.inputSchema);
				if (s && schemaCompiles(s)) ok++;
				else bad.push(t.name);
			}
			log(`${name}: schema sanitize+compile OK: ${ok}/${tools.length}${bad.length ? ` — failing: ${bad.slice(0, 5).join(", ")}` : ""}`);
		} else {
			log(`${name}: typebox not resolvable outside pi; skipping compile pre-check`);
		}
		log(`${name}: sample pi tool names: ${allowed.slice(0, 3).map((t) => buildToolName(name, t.name)).join(", ")}`);

		if (name === "rea" && runGhidra) {
			// Minimal Ghidra provider example.
			const target = join(homedir(), "tmp", "pi-mcp-smoke");
			const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
			mkdirSync(target, { recursive: true });
			const bin = join(target, "hello");
			if (!existsSync(bin)) {
				writeFileSync(join(target, "hello.c"), `#include <stdio.h>\nint add(int a,int b){return a+b;}\nint main(void){printf("sum=%d\\n",add(2,3));return 0;}\n`);
				const cc = spawnSync("gcc", ["-O0", "-o", bin, join(target, "hello.c")], { encoding: "utf8" });
				if (cc.status !== 0) throw new Error(`gcc failed: ${cc.stderr}`);
				log(`built test binary ${bin}`);
			}

			const open = await client.callTool("open_binary", { path: bin, provider_id: "ghidra" }, { timeoutMs: 570_000 });
			log("open_binary ->", JSON.stringify(open.content?.[0]?.text ?? open).slice(0, 200));

			const procs = await client.callTool("list_procedures", {}, { timeoutMs: 120_000 });
			const ptxt = String(procs.content?.[0]?.text ?? "");
			log(`list_procedures -> evidence_id=${/evidence_id/.test(ptxt)} provider=${/ghidra/i.test(ptxt) ? "ghidra ✓" : "??"}`);

			const pseudo = await client.callTool("procedure_pseudo_code", { procedure: "main" }, { timeoutMs: 300_000 });
			const stxt = String(pseudo.content?.[0]?.text ?? "");
			const m = stxt.match(/"(?:pseudocode|decompilation|code)"\s*:\s*"((?:[^"\\]|\\.)*)"/);
			log("procedure_pseudo_code(main) ->", m ? `decompiled ${m[1].length} chars of C` : stxt.slice(0, 160));

			const close = await client.callTool("close_binary", {}, { timeoutMs: 60_000 });
			log("close_binary ->", JSON.stringify(close.content?.[0]?.text ?? close).slice(0, 80));
			results.push({ name, ok: true });
		} else {
			results.push({ name, ok: true });
		}
	} catch (error) {
		console.error(`${name}: FAILED — ${error instanceof Error ? error.message : String(error)}`);
		results.push({ name, ok: false });
		process.exitCode = 1;
	} finally {
		client.close();
	}
}

console.log("\n=== summary ===");
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name}`);
process.exit(process.exitCode ?? 0);