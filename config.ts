/**
 * MCP server configuration loading.
 *
 * Reads the same configuration format used by other MCP-capable agents:
 *
 *   ~/.pi/agent/mcp.json
 *   {
 *     "mcpServers": {
 *       "<name>": {
 *         "type": "stdio" | "http" | "streamable-http",
 *         "command": "/path/to/bin",       // stdio
 *         "args": ["..."],                 // stdio
 *         "env": { "KEY": "value" },       // stdio
 *         "cwd": "/path",                  // stdio (optional)
 *         "url": "https://...",            // http / streamable-http
 *         "headers": { "Authorization": "..." }, // http (optional)
 *         "disabled": false,               // optional, any transport
 *         "toolPrefix": "override",        // optional name prefix
 *         "tools": {                       // optional allow/deny filter
 *           "include": ["some_tool", "prefix_*"],
 *           "exclude": ["noisy_tool"]
 *         },
 *         "executionMode": "sequential",   // optional, default "sequential"
 *         "startupTimeoutMs": 60000,       // optional
 *         "callTimeoutMs": 600000,         // optional
 *         "maxResultBytes": 20000          // optional model-facing result budget
 *       }
 *     }
 *   }
 *
 * Resolution order:
 *   1. $PI_MCP_CONFIG if set, else ~/.pi/agent/mcp.json
 *   2. <cwd>/.pi/mcp.json if present (merged per-server over the global file)
 *
 * `${VAR}` and `${VAR:-default}` references are expanded from process.env in
 * string values of command/args/env/url/headers. `${EXT_DIR}` expands to the
 * directory of the pi-mcp extension itself (useful for servers bundled with
 * the extension, e.g. the smoke-test server).
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type McpTransportType = "stdio" | "http" | "streamable-http";

export interface McpToolFilter {
	include?: string[];
	exclude?: string[];
}

export interface McpServerConfig {
	type?: McpTransportType | string;
	// stdio
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	// http / streamable-http
	url?: string;
	headers?: Record<string, string>;
	// shared
	disabled?: boolean;
	toolPrefix?: string;
	tools?: McpToolFilter;
	/**
	 * How the server's tools are exposed to pi:
	 *   "inline"    — register every (filtered) tool as its own pi tool
	 *   "dispatch"  — register `<server>_search_tools` + `<server>_call_tool`
	 *   "auto"      — inline when the filtered tool count is
	 *                 <= maxInlineTools, otherwise dispatch (default)
	 */
	inlineTools?: "auto" | "inline" | "dispatch";
	/** Tool-count threshold for "auto" mode. Default 32. */
	maxInlineTools?: number;
	executionMode?: "sequential" | "parallel";
	startupTimeoutMs?: number;
	callTimeoutMs?: number;
	/**
	 * Model-facing budget per text result (bytes). Results above it are
	 * middle-cut and the full text is spilled to a temp file. Default 20000.
	 */
	maxResultBytes?: number;
	[k: string]: unknown;
}

export interface McpConfig {
	mcpServers: Record<string, McpServerConfig>;
}

export interface LoadedConfig {
	/** Merged server configs (project overrides global per server name). */
	servers: Record<string, McpServerConfig>;
	/** Where each server entry came from (for diagnostics). */
	sources: Record<string, string>;
	/** Human-readable problems found while loading (bad JSON, missing fields). */
	errors: string[];
	/** Absolute paths of the files that were read. */
	filesRead: string[];
}

export const CLIENT_INFO = { name: "pi-mcp", version: "0.1.0" } as const;

/** Highest protocol version this extension advertises during `initialize`. */
export const PROTOCOL_VERSION = "2025-06-18";

export function defaultConfigPath(): string {
	return join(homedir(), ".pi", "agent", "mcp.json");
}

export function getConfigPath(cwd: string): string {
	return process.env.PI_MCP_CONFIG || defaultConfigPath();
}

const ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Expand `${VAR}` / `${VAR:-default}` references in a string. */
export function expandEnvVars(value: string, extra?: Record<string, string>): string {
	return value.replace(ENV_REF, (_match, name: string, fallback?: string) => {
		const env = extra?.[name] ?? process.env[name];
		if (env !== undefined && env !== "") return env;
		return fallback ?? "";
	});
}

function expandRecord(
	record: Record<string, string> | undefined,
	extra: Record<string, string> | undefined,
): Record<string, string> | undefined {
	if (!record) return undefined;
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(record)) {
		out[key] = typeof value === "string" ? expandEnvVars(value, extra) : String(value);
	}
	return out;
}

function expandServer(
	name: string,
	raw: McpServerConfig,
	errors: string[],
	extra: Record<string, string> | undefined,
): McpServerConfig {
	const cfg: McpServerConfig = { ...raw };
	if (cfg.command) cfg.command = expandEnvVars(cfg.command, extra);
	if (Array.isArray(cfg.args)) cfg.args = cfg.args.map((a) => expandEnvVars(String(a), extra));
	if (cfg.env) cfg.env = expandRecord(cfg.env, extra);
	if (cfg.cwd) cfg.cwd = expandEnvVars(cfg.cwd, extra);
	if (cfg.url) cfg.url = expandEnvVars(cfg.url, extra);
	if (cfg.headers) cfg.headers = expandRecord(cfg.headers, extra);
	if (cfg.toolPrefix) cfg.toolPrefix = expandEnvVars(cfg.toolPrefix, extra);

	const type = (cfg.type || "").toLowerCase();
	if (type && type !== "stdio" && type !== "http" && type !== "streamable-http" && type !== "sse" && type !== "websocket") {
		errors.push(`mcpServers.${name}: unknown type "${cfg.type}" (expected stdio|http|streamable-http)`);
	}
	if (!cfg.command && !cfg.url) {
		errors.push(`mcpServers.${name}: missing "command" (stdio) or "url" (http)`);
	}
	if (cfg.url && !/^https?:\/\//i.test(cfg.url)) {
		errors.push(`mcpServers.${name}: url must be an http(s) URL`);
	}
	if (cfg.maxResultBytes !== undefined && (!Number.isFinite(cfg.maxResultBytes) || cfg.maxResultBytes <= 0)) {
		errors.push(`mcpServers.${name}: "maxResultBytes" must be a positive number`);
	}
	return cfg;
}

function parseConfigFile(filePath: string, errors: string[], label: string): McpConfig | null {
	if (!existsSync(filePath)) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch (error) {
		errors.push(`${label}: failed to parse ${filePath}: ${(error as Error).message}`);
		return null;
	}
	if (!parsed || typeof parsed !== "object" || !("mcpServers" in (parsed as object))) {
		errors.push(`${label}: ${filePath} has no "mcpServers" object`);
		return null;
	}
	const servers = (parsed as McpConfig).mcpServers;
	if (!servers || typeof servers !== "object") {
		errors.push(`${label}: "mcpServers" in ${filePath} is not an object`);
		return null;
	}
	return { mcpServers: servers };
}

/** Load and merge MCP server configuration. */
export function loadMcpConfig(cwd: string, extDir?: string): LoadedConfig {
	const errors: string[] = [];
	const filesRead: string[] = [];
	const servers: Record<string, McpServerConfig> = {};
	const sources: Record<string, string> = {};
	const extra: Record<string, string> = extDir ? { EXT_DIR: extDir } : {};

	const globalPath = getConfigPath(cwd);
	const global = parseConfigFile(globalPath, errors, "global");
	filesRead.push(globalPath);
	if (global) {
		for (const [name, raw] of Object.entries(global.mcpServers)) {
			servers[name] = expandServer(name, raw, errors, extra);
			sources[name] = globalPath;
		}
	}

	const projectPath = join(cwd, ".pi", "mcp.json");
	const project = parseConfigFile(projectPath, errors, "project");
	if (project) {
		filesRead.push(projectPath);
		for (const [name, raw] of Object.entries(project.mcpServers)) {
			servers[name] = expandServer(name, raw, errors, extra);
			sources[name] = projectPath;
		}
	}

	return { servers, sources, errors, filesRead };
}

function globToRegExp(glob: string): RegExp {
	const escaped = glob
		.split("*")
		.map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${escaped}$`);
}

/** Apply a server's include/exclude tool filter. */
export function toolAllowed(filter: McpToolFilter | undefined, toolName: string): boolean {
	if (!filter) return true;
	const matches = (patterns: string[] | undefined) =>
		!!patterns?.some((pattern) => toolName === pattern || globToRegExp(pattern).test(toolName));
	if (filter.include && filter.include.length > 0 && !matches(filter.include)) return false;
	if (filter.exclude && matches(filter.exclude)) return false;
	return true;
}

/** Effective transport type for a server config. */
export function effectiveTransportType(cfg: McpServerConfig): McpTransportType {
	const type = (cfg.type || "").toLowerCase();
	if (type === "http" || type === "streamable-http") return "http";
	if (type === "sse" || type === "websocket") return "stdio"; // unsupported; caller errors
	return cfg.url ? "http" : "stdio";
}