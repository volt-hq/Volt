/**
 * Shared command execution utilities for extensions and custom tools.
 */

import { spawnProcess, waitForChildProcess } from "../utils/child-process.ts";

/** The most bytes kept from each of stdout and stderr unless `maxOutputBytes` says otherwise. */
export const DEFAULT_EXEC_MAX_OUTPUT_BYTES: number = 10 * 1024 * 1024;

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
	/**
	 * The most bytes kept from each of stdout and stderr. Output past the limit is discarded
	 * while the command keeps running. Default: {@link DEFAULT_EXEC_MAX_OUTPUT_BYTES} (10 MiB).
	 */
	maxOutputBytes?: number;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	/** The exit code, or 128 plus the signal's number when a signal ended the command (139 after SIGSEGV). */
	code: number;
	killed: boolean;
	/** True when stdout exceeded the output limit; `stdout` is then only its start. Absent otherwise. */
	stdoutTruncated?: boolean;
	/** True when stderr exceeded the output limit; `stderr` is then only its start. Absent otherwise. */
	stderrTruncated?: boolean;
}

/** The length of the longest prefix of `buffer` that does not end inside a UTF-8 character. */
function completeUtf8Length(buffer: Buffer): number {
	let lead = buffer.length - 1;
	while (lead >= 0 && buffer.length - lead < 4 && (buffer[lead] & 0xc0) === 0x80) lead--;
	if (lead < 0) return buffer.length;
	const first = buffer[lead];
	const needed = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
	return buffer.length - lead < needed ? lead : buffer.length;
}

/** Collects the start of one output stream, up to a byte limit. */
class OutputHead {
	truncated = false;
	private readonly maxBytes: number;
	private readonly chunks: Buffer[] = [];
	private bytes = 0;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	add(chunk: Buffer): void {
		const remaining = this.maxBytes - this.bytes;
		if (chunk.length <= remaining) {
			this.chunks.push(chunk);
			this.bytes += chunk.length;
			return;
		}
		this.truncated = true;
		if (remaining > 0) {
			this.chunks.push(chunk.subarray(0, remaining));
			this.bytes = this.maxBytes;
		}
	}

	/** The collected output. Decoding the whole buffer keeps characters that arrived split across chunks. */
	text(): string {
		const buffer = Buffer.concat(this.chunks, this.bytes);
		return (this.truncated ? buffer.subarray(0, completeUtf8Length(buffer)) : buffer).toString("utf8");
	}
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout and abort signal.
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	return new Promise((resolve) => {
		const proc = spawnProcess(command, args, {
			cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const limit = options?.maxOutputBytes;
		const maxOutputBytes =
			limit !== undefined && Number.isFinite(limit) && limit >= 0
				? Math.floor(limit)
				: DEFAULT_EXEC_MAX_OUTPUT_BYTES;
		const stdout = new OutputHead(maxOutputBytes);
		const stderr = new OutputHead(maxOutputBytes);
		let killed = false;
		const result = (code: number): ExecResult => ({
			stdout: stdout.text(),
			stderr: stderr.text(),
			code,
			killed,
			...(stdout.truncated ? { stdoutTruncated: true } : {}),
			...(stderr.truncated ? { stderrTruncated: true } : {}),
		});
		let timeoutId: NodeJS.Timeout | undefined;

		const killProcess = () => {
			if (!killed) {
				killed = true;
				proc.kill("SIGTERM");
				// Force kill after 5 seconds if SIGTERM doesn't work
				setTimeout(() => {
					if (!proc.killed) {
						proc.kill("SIGKILL");
					}
				}, 5000);
			}
		};

		// Handle abort signal
		if (options?.signal) {
			if (options.signal.aborted) {
				killProcess();
			} else {
				options.signal.addEventListener("abort", killProcess, { once: true });
			}
		}

		// Handle timeout
		if (options?.timeout && options.timeout > 0) {
			timeoutId = setTimeout(() => {
				killProcess();
			}, options.timeout);
		}

		proc.stdout?.on("data", (data: Buffer) => {
			stdout.add(data);
		});

		proc.stderr?.on("data", (data: Buffer) => {
			stderr.add(data);
		});

		// Wait for process termination without hanging on inherited stdio handles
		// held open by detached descendants.
		waitForChildProcess(proc)
			.then((code) => {
				if (timeoutId) clearTimeout(timeoutId);
				if (options?.signal) {
					options.signal.removeEventListener("abort", killProcess);
				}
				resolve(result(code));
			})
			.catch((_err) => {
				if (timeoutId) clearTimeout(timeoutId);
				if (options?.signal) {
					options.signal.removeEventListener("abort", killProcess);
				}
				resolve(result(1));
			});
	});
}
