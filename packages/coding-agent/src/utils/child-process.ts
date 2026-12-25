import {
	type ChildProcess,
	type ChildProcessByStdio,
	spawn as nodeSpawn,
	spawnSync as nodeSpawnSync,
	type SpawnOptions,
	type SpawnOptionsWithStdioTuple,
	type SpawnSyncOptionsWithStringEncoding,
	type SpawnSyncReturns,
	type StdioNull,
	type StdioPipe,
} from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { constants } from "node:os";
import { win32 } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import crossSpawn from "cross-spawn";
import { conversationEnvironment, terminalEnvironment } from "./conversation-environment.ts";
import { findWindowsProgram, isBareProgramName } from "./find-program.ts";

const EXIT_STDIO_GRACE_MS = 100;
/** How much of a file cross-spawn reads to find a script's interpreter. */
const SHEBANG_BYTES = 150;
/** A path below a file: nothing can be there, so starting it fails as not found. */
const MISSING_WINDOWS_PROGRAM = win32.join(process.execPath, "missing");

/** Preserve explicit environments, including intentionally restricted ones. */
function backgroundOptions<T extends { env?: NodeJS.ProcessEnv }>(options: T) {
	const inherit = (options.env === undefined || options.env === process.env) && terminalEnvironment();
	return { ...options, ...(inherit && { env: conversationEnvironment() }), windowsHide: true };
}

/** The interpreter that cross-spawn starts the script `file` with on Windows: the same reading of the first line. */
function shebangInterpreter(file: string): string | undefined {
	const start = Buffer.alloc(SHEBANG_BYTES);
	let length: number;
	try {
		const descriptor = openSync(file, "r");
		try {
			length = readSync(descriptor, start, 0, SHEBANG_BYTES, 0);
		} finally {
			closeSync(descriptor);
		}
	} catch {
		return undefined;
	}
	const shebang = /^#! ?(.*)/.exec(start.toString("utf8", 0, length));
	if (!shebang) return undefined;
	const [path, argument] = shebang[1].split(" ");
	const program = path.slice(path.lastIndexOf("/") + 1);
	if (program === "env") return argument || undefined;
	return (argument ? `${program} ${argument}` : program) || undefined;
}

/**
 * What to give cross-spawn on Windows to start `command`, or undefined when PATH does not have it. cross-spawn looks in
 * the folder the program starts in before PATH, for the command and for the interpreter of a script (`#!/usr/bin/env
 * node`). So a bare name becomes the full path of the file on PATH, and a script the full path of its interpreter with
 * the script as its first argument. An explicit path to anything else stays as it is.
 */
export function windowsLaunch(
	command: string,
	args: string[],
	options: { cwd?: string | URL; env?: NodeJS.ProcessEnv },
): { command: string; args: string[] } | undefined {
	const lookup = {
		cwd: options.cwd instanceof URL ? fileURLToPath(options.cwd) : options.cwd,
		environment: options.env,
	};
	// As cross-spawn does: a Windows file name cannot have quotes.
	const name = command.replaceAll('"', "");
	let file = findWindowsProgram(name, lookup);
	let interpreter = file && shebangInterpreter(file);
	if (!interpreter && !isBareProgramName(name)) return { command, args };
	const scripts = new Set<string>();
	let launchArgs = args;
	while (file && interpreter) {
		// A script that is its own interpreter would never end.
		if (scripts.has(file)) return undefined;
		scripts.add(file);
		launchArgs = [file, ...launchArgs];
		file = findWindowsProgram(interpreter, lookup);
		interpreter = file && shebangInterpreter(file);
	}
	return file ? { command: file, args: launchArgs } : undefined;
}

/** What Node reports when the program `command` is not there. */
export function programNotFoundError(command: string, args: string[], syscall: "spawn" | "spawnSync"): Error {
	return Object.assign(new Error(`${syscall} ${command} ENOENT`), {
		code: "ENOENT",
		syscall: `${syscall} ${command}`,
		path: command,
		spawnargs: args,
	});
}

/** Start a program. On Windows a bare name is found on PATH only, never in the folder it starts in. */
export function spawnProcess(
	command: string,
	args: string[],
	options: SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess;
export function spawnProcess(command: string, args: string[], options: SpawnOptions): ChildProcess {
	const launch = backgroundOptions(options);
	if (process.platform !== "win32") return nodeSpawn(command, args, launch);
	const found = windowsLaunch(command, args, launch);
	if (found) return crossSpawn(found.command, found.args, launch);
	// Node writes its error from `spawnfile` once this returned: it names the command, as on other systems.
	return Object.assign(nodeSpawn(MISSING_WINDOWS_PROGRAM, args, launch), { spawnfile: command });
}

/** `spawnProcess`, waiting for the program to end. */
export function spawnProcessSync(
	command: string,
	args: string[],
	options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
	const launch = backgroundOptions(options);
	if (process.platform !== "win32") return nodeSpawnSync(command, args, launch);
	const found = windowsLaunch(command, args, launch);
	if (found) return crossSpawn.sync(found.command, found.args, launch);
	return {
		...nodeSpawnSync(MISSING_WINDOWS_PROGRAM, args, launch),
		error: programNotFoundError(command, args, "spawnSync"),
	};
}

/** The status a shell reports for an ended process. Node gives a signal in place of the exit code, never neither. */
function shellExitCode(code: number | null, signal: NodeJS.Signals | null): number {
	return code ?? 128 + constants.signals[signal as NodeJS.Signals];
}

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 * Answers what a shell would: the exit code, or 128 plus the signal's number when a
 * signal ended the process.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr
 * pipe open. We must not resolve and destroy the streams on a fixed deadline measured
 * from `exit`, or output still being written past that deadline is silently lost
 * (earendil-works/pi#5303). Instead, after `exit` we wait for the pipes to fall idle:
 * the grace timer is re-armed on every chunk, so an actively writing descendant keeps
 * us reading, while a quiet inherited handle (e.g. a Windows daemonized descendant
 * that never lets `close` fire) still releases us after the grace elapses.
 */
export function waitForChildProcess(child: ChildProcess): Promise<number> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let exited = false;
		// Read only once `exited`.
		let exitCode = 0;
		let postExitTimer: NodeJS.Timeout | undefined;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) {
				clearTimeout(postExitTimer);
				postExitTimer = undefined;
			}
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onData);
			child.stderr?.removeListener("data", onData);
		};

		const finalize = (code: number) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(code);
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finalize(exitCode);
			}
		};

		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
		};

		const onData = () => {
			// Output is still arriving after exit; defer finalizing so we don't
			// destroy the stream mid-write and truncate the tail.
			if (exited && !settled) armIdleTimer();
		};

		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};

		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
			exited = true;
			exitCode = shellExitCode(code, signal);
			maybeFinalizeAfterExit();
			if (!settled) {
				armIdleTimer();
			}
		};

		const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
			finalize(shellExitCode(code, signal));
		};

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
	});
}
