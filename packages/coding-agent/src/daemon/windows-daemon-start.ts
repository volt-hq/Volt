/**
 * How a terminal on Windows starts a daemon that outlives it (#1237). Some terminal hosts put each terminal into a job
 * object and end the whole job when the terminal closes, and Node cannot start a process outside its own job. So the
 * terminal has WMI start a launcher (`volt daemon launch`), which is in no job. The launcher starts the daemon as any
 * terminal would, and tells the terminal over a pipe what became of it.
 *
 * The terminal says `start` only to a launcher that said it is ready, and gives up only before that, so a launcher
 * that comes too late starts nothing and there are never two daemons.
 */

import type { ChildProcess } from "node:child_process";
import { createConnection, createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isProcessAlive } from "../utils/shell.ts";
import { ControlLineDecoder, encodeControlLine } from "./control-protocol.ts";
import { createDaemonControlSocketPath } from "./paths.ts";
import { runWindowsPowerShell } from "./windows-powershell.ts";

const LAUNCHER_POLL_MS = 100;

/** A started daemon, whichever process is its parent: each field once it is known. */
export interface StartedDaemon {
	pid?: number;
	exitCode: number | null;
	signalCode: NodeJS.Signals | null;
	/** Why it could not be started. */
	error?: Error;
	/** Stop following it; it runs on. */
	release(): void;
}

/** What the launcher tells the terminal. The terminal's only message is `start`. */
type LauncherMessage =
	| { type: "ready" }
	| { type: "started"; pid: number }
	| { type: "exited"; exitCode: number | null; signalCode: NodeJS.Signals | null }
	| { type: "failed"; error: string };

export interface WindowsDaemonStart {
	readonly agentDir: string;
	/** The daemon's program and arguments. */
	readonly daemonCommand: readonly string[];
	/** The program and arguments that run this installation's CLI. */
	readonly cliCommand: readonly string[];
	readonly env: NodeJS.ProcessEnv;
}

/**
 * Starts the process its input names, outside every job: its command line, working folder and `NAME=value` pairs,
 * separated by NUL, as one base64 line of UTF-16LE. The flags are breakaway from job (WMI's own host runs in one),
 * detached, new process group and Unicode environment. No cmdlets: PowerShell's module logging would record what
 * they are given.
 */
const LAUNCH_SCRIPT = `$ErrorActionPreference = 'Stop'
try {
	foreach ($line in $input) {
		$text = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String($line))
		$commandLine, $directory, $environment = $text.Split([char]0)
	}
	$startup = ([wmiclass]'Win32_ProcessStartup').CreateInstance()
	$startup.CreateFlags = 16778760
	$startup.EnvironmentVariables = [string[]]$environment
	$created = ([wmiclass]'Win32_Process').Create($commandLine, $directory, $startup)
	if ($created.ReturnValue -ne 0) {
		throw ('Win32_Process.Create returned {0}' -f $created.ReturnValue)
	}
	[Console]::Out.WriteLine($created.ProcessId)
} catch {
	[Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
	exit 1
}`;

/** Handle each message from the other side. Whatever goes wrong with a connection closes it. */
function onMessages<Message>(socket: Socket, handle: (message: Message) => void): void {
	const decoder = new ControlLineDecoder();
	socket.on("data", (chunk) => {
		try {
			for (const message of decoder.push(chunk)) handle(message as Message);
		} catch {
			socket.destroy();
		}
	});
	socket.on("error", () => {});
}

/** Have WMI start the launcher. Rejects once it cannot be ready any more or took too long, unless `ready` came first. */
async function launch(input: string, timeoutMs: number, ready: AbortSignal): Promise<never> {
	const launcherPid = Number(await runWindowsPowerShell(LAUNCH_SCRIPT, { env: {}, input, timeoutMs }));
	const deadline = Date.now() + timeoutMs;
	while (isProcessAlive(launcherPid)) {
		if (Date.now() >= deadline) throw new Error(`the daemon's launcher was not ready within ${timeoutMs / 1000} s`);
		await delay(LAUNCHER_POLL_MS, undefined, { signal: ready });
	}
	throw new Error("the daemon's launcher ended before it was ready");
}

/**
 * Start the daemon outside the terminal's job, with the given environment. Rejects with a one-line reason as long as
 * nothing was started; the caller may then start the daemon itself. `timeoutMs` limits PowerShell, then the launcher.
 */
export async function startWindowsDaemon(start: WindowsDaemonStart, timeoutMs = 30_000): Promise<StartedDaemon> {
	const pipePath = createDaemonControlSocketPath(start.agentDir);
	// No path on Windows has a double quote in it, and none of these parts ends in a backslash.
	const commandLine = [...start.cliCommand, "daemon", "launch", pipePath, ...start.daemonCommand]
		.map((part) => `"${part}"`)
		.join(" ");
	const environment = Object.entries(start.env).flatMap(([name, value]) =>
		value === undefined ? [] : [`${name}=${value}`],
	);
	const input = Buffer.from([commandLine, start.agentDir, ...environment].join("\0"), "utf16le").toString("base64");

	let launcher: Socket | undefined;
	const started: StartedDaemon = { exitCode: null, signalCode: null, release: () => launcher?.destroy() };
	const settled = new AbortController();
	const server = createServer();
	try {
		launcher = await new Promise<Socket>((resolve, reject) => {
			server.on("error", reject);
			server.on("connection", (socket) => {
				settled.signal.addEventListener("abort", () => {
					if (socket !== launcher) socket.destroy();
				});
				onMessages<LauncherMessage>(socket, (message) => {
					if (message.type === "ready") {
						resolve(socket);
					} else if (message.type === "started") {
						started.pid = message.pid;
					} else if (message.type === "exited") {
						started.exitCode = message.exitCode;
						started.signalCode = message.signalCode;
					} else {
						started.error = new Error(message.error);
					}
				});
				socket.on("close", () => {
					if (socket !== launcher || started.pid !== undefined) return;
					started.error ??= new Error("the daemon's launcher ended before it started the daemon");
				});
			});
			server.listen(pipePath, () => {
				launch(input, timeoutMs, settled.signal).catch(reject);
			});
		});
		launcher.write(encodeControlLine({ type: "start" }));
		return started;
	} finally {
		settled.abort();
		server.close();
	}
}

/**
 * The launcher, `volt daemon launch`: once the terminal says so, start the daemon and report its pid, then how it ended.
 * It ends when the terminal closes the pipe; the daemon runs on.
 */
export function runWindowsDaemonLauncher(pipePath: string, spawnDaemon: () => ChildProcess): Promise<void> {
	return new Promise((resolve) => {
		const socket = createConnection(pipePath);
		const line = (message: LauncherMessage) => encodeControlLine(message);
		socket.on("connect", () => socket.write(line({ type: "ready" })));
		socket.on("close", () => resolve());
		onMessages<{ type: "start" }>(socket, () => {
			try {
				const daemon = spawnDaemon();
				if (daemon.pid !== undefined) socket.write(line({ type: "started", pid: daemon.pid }));
				daemon.once("exit", (exitCode, signalCode) => socket.end(line({ type: "exited", exitCode, signalCode })));
				daemon.once("error", (error) => socket.end(line({ type: "failed", error: error.message })));
			} catch (error) {
				socket.end(line({ type: "failed", error: error instanceof Error ? error.message : String(error) }));
			}
		});
	});
}
