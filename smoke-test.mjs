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