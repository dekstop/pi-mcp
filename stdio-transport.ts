/**
 * Stdio transport: spawn an MCP server as a child process and exchange
 * newline-delimited JSON-RPC messages over its stdin/stdout.
 *
 * stderr is captured into a small ring buffer so connection/call failures can
 * report what the server printed (many servers write structured logs there).
 */

import { spawn, type ChildProcess } from "node:child_process";
import type { Transport } from "./mcp-client.ts";

export interface StdioTransportOptions {
	command: string;
	args: string[];
	env?: Record<string, string>;
	cwd?: string;
	/** Keep this many bytes of stderr for diagnostics. Default 16 KiB. */
	stderrTailBytes?: number;
}

export interface StdioTransport extends Transport {
	/** Last bytes seen on stderr (diagnostics). */
	stderrTail(): string;
	/** Child process id, if started. */
	pid(): number | undefined;
	/** Spawn time of the child process (ms epoch), if started. */
	spawnedAt(): number | undefined;
}

export function createStdioTransport(
	options: StdioTransportOptions,
	callbacks: { onData: (message: unknown) => void; onClose: (reason: string) => void },
): StdioTransport {
	const { command, args } = options;
	const stderrTailBytes = options.stderrTailBytes ?? 16 * 1024;

	let child: ChildProcess | undefined;
	let stdoutBuffer = "";
	let stderrChunks: Buffer[] = [];
	let stderrBytes = 0;
	let closed = false;
	let parseErrors = 0;
	let spawnedAt: number | undefined;

	const pushStderr = (chunk: Buffer) => {
		stderrChunks.push(chunk);
		stderrBytes += chunk.length;
		while (stderrBytes > stderrTailBytes && stderrChunks.length > 1) {
			const dropped = stderrChunks.shift() as Buffer;
			stderrBytes -= dropped.length;
		}
	};

	const handleClose = (reason: string) => {
		if (closed) return;
		closed = true;
		cleanup();
		callbacks.onClose(reason);
	};

	const cleanup = () => {
		try {
			child?.stdin?.end();
		} catch {
			/* ignore */
		}
		if (child && child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGTERM");
				const proc = child;
				setTimeout(() => {
					if (proc.exitCode === null && proc.signalCode === null) {
						try {
							proc.kill("SIGKILL");
						} catch {
							/* ignore */
						}
					}
				}, 2000).unref();
			} catch {
				/* ignore */
			}
		}
	};

	try {
		child = spawn(command, args, {
			cwd: options.cwd,
			env: { ...process.env, ...(options.env ?? {}) } as NodeJS.ProcessEnv,
			stdio: ["pipe", "pipe", "pipe"],
		});
	} catch (error) {
		// spawn() throws synchronously for a few bad inputs; report async so
		// callers can rely on a single code path.
		queueMicrotask(() => handleClose(`spawn failed: ${(error as Error).message}`));
		return makeTransport(undefined);
	}

	const proc = child;
	spawnedAt = Date.now();

	proc.on("error", (error) => {
		handleClose(`spawn error: ${error.message}`);
	});

	proc.on("exit", (code, signal) => {
		handleClose(`process exited (code=${code ?? "null"} signal=${signal ?? "null"})`);
	});

	proc.stdout?.on("data", (chunk: Buffer) => {
		if (closed) return;
		stdoutBuffer += chunk.toString("utf8");
		// MCP stdio transport: newline-delimited JSON.
		let newlineIndex: number;
		while ((newlineIndex = stdoutBuffer.indexOf("\n")) >= 0) {
			const line = stdoutBuffer.slice(0, newlineIndex).trim();
			stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
			if (!line) continue;
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				parseErrors++;
				if (parseErrors <= 3) {
					// Surface a hint without flooding on garbage streams.
					process.emitWarning?.(`pi-mcp: non-JSON line from MCP server stdio: ${line.slice(0, 120)}`);
				}
				continue;
			}
			callbacks.onData(message);
		}
		// Guard against runaway buffers if a server never emits newlines.
		if (stdoutBuffer.length > 64 * 1024 * 1024) {
			handleClose("stdout buffer exceeded 64 MiB without a complete JSON line");
		}
	});

	proc.stderr?.on("data", (chunk: Buffer) => {
		pushStderr(chunk);
	});

	const transport = makeTransport(proc);
	return transport;

	function makeTransport(proc: ChildProcess | undefined): StdioTransport {
		return {
			get closed() {
				return closed;
			},
			write(message: unknown) {
				if (closed) throw new Error("stdio transport is closed");
				if (!proc?.stdin?.writable) throw new Error("stdio transport stdin is not writable");
				const payload = JSON.stringify(message);
				if (!proc.stdin.write(`${payload}\n`)) {
					// Backpressure is fine for JSON-RPC; just ensure errors surface.
				}
			},
			close() {
				handleClose("closed by client");
			},
			stderrTail() {
				return Buffer.concat(stderrChunks).toString("utf8");
			},
			pid() {
				return proc?.pid;
			},
			spawnedAt() {
				return proc ? spawnedAt : undefined;
			},
		};
	}
}