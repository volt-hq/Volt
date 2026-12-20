/**
 * `volt daemon worker` (hidden): one conversation worker as a process of its
 * own, started by the daemon's `ProcessWorkerLauncher`. Its worker id, its
 * single-use token, and the daemon's socket arrive as one JSON line on stdin,
 * never in argv or the environment, and are never logged; everything else
 * follows its hello over the socket. Its stdout and stderr are its log.
 *
 * It tells the daemon why it exits (`worker_exit`), and exits with the code of
 * that reason (`WORKER_EXIT_CODES`), past a deadline if closing its
 * conversations hangs (`runWorker`). SIGTERM or SIGINT stop it as a forced
 * stop does; a second one exits at once, as an uncaught error does (code 1).
 * Whatever it started ends with it (RFC §5.3, worker process tree): its
 * tools', its extensions', its language and MCP servers'. Before it exits the
 * daemon ends them; then it ends what it still finds itself, and when the
 * daemon could not read its process list, it also ends the process groups of
 * its running tool commands. A managed checkout is restored only through its
 * daemon connection, never by starting a daemon of its own.
 */

import { SettingsManager } from "../../core/settings-manager.ts";
import { initTheme } from "../../core/theme/state.ts";
import { killTrackedDetachedChildren } from "../../utils/shell.ts";
import { endOwnDescendants, exitOnUncaughtError, killOwnDescendants } from "../process-tree.ts";
import { markConversationWorkerProcess } from "../session-worktree.ts";
import { WORKER_EXIT_CODES, type WorkerBootstrap, type WorkerExitReason } from "../worker-launcher.ts";
import { runWorker } from "./host.ts";

/** How long a worker waits for its bootstrap line. */
const BOOTSTRAP_TIMEOUT_MS = 30_000;
const MAX_BOOTSTRAP_BYTES = 16 * 1024;

function isBootstrap(value: unknown): value is WorkerBootstrap {
	if (typeof value !== "object" || value === null) return false;
	const fields = value as Record<string, unknown>;
	return (
		typeof fields.workerId === "string" &&
		/^w-[0-9a-f-]{36}$/.test(fields.workerId) &&
		typeof fields.workerToken === "string" &&
		fields.workerToken.length > 0 &&
		typeof fields.socketPath === "string" &&
		fields.socketPath.length > 0
	);
}

/** Read the bootstrap line from stdin, then stop reading it. */
function readBootstrap(): Promise<WorkerBootstrap> {
	return new Promise((resolve, reject) => {
		const stdin = process.stdin;
		let buffered = "";
		const finish = (error: Error | undefined, bootstrap?: WorkerBootstrap) => {
			clearTimeout(timer);
			stdin.off("data", onData);
			stdin.off("end", onEnd);
			stdin.off("error", onEnd);
			stdin.pause();
			stdin.destroy();
			if (error) reject(error);
			else if (bootstrap) resolve(bootstrap);
		};
		const onData = (chunk: string) => {
			buffered += chunk;
			const newline = buffered.indexOf("\n");
			if (newline === -1) {
				if (buffered.length > MAX_BOOTSTRAP_BYTES) finish(new Error("The worker bootstrap is too large"));
				return;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(buffered.slice(0, newline));
			} catch {
				finish(new Error("The worker bootstrap is not JSON"));
				return;
			}
			if (!isBootstrap(parsed)) finish(new Error("The worker bootstrap is malformed"));
			else finish(undefined, parsed);
		};
		const onEnd = () => finish(new Error("No worker bootstrap on stdin"));
		const timer = setTimeout(() => finish(new Error("No worker bootstrap on stdin")), BOOTSTRAP_TIMEOUT_MS);
		stdin.setEncoding("utf8");
		stdin.on("data", onData);
		stdin.once("end", onEnd);
		stdin.once("error", onEnd);
	});
}

function exitCode(reason: WorkerExitReason): number {
	return reason === "crashed" ? 1 : WORKER_EXIT_CODES[reason];
}

/** The daemon starts this command once per conversation worker. */
export async function runWorkerCommand(agentDir: string): Promise<never> {
	const code = await runWorkerProcess(agentDir);
	// End anything started since the daemon's worker_exit sweep, or everything if it could not sweep.
	await endOwnDescendants();
	process.exit(code);
}

/** Run the worker the daemon's launch describes; resolves with the process' exit code. */
async function runWorkerProcess(agentDir: string): Promise<number> {
	process.title = "volt-worker";
	exitOnUncaughtError("volt worker");
	markConversationWorkerProcess();
	let bootstrap: WorkerBootstrap;
	try {
		bootstrap = await readBootstrap();
	} catch (error) {
		console.error(`volt worker: ${error instanceof Error ? error.message : String(error)}`);
		return WORKER_EXIT_CODES.failed;
	}
	const { workerId } = bootstrap;
	// Names only: values (credentials among them) are never logged.
	console.error(
		`${new Date().toISOString()} worker ${workerId} pid ${process.pid} started in ${process.cwd()}; environment: ${Object.keys(
			process.env,
		)
			.sort()
			.join(", ")}`,
	);
	// The theme extensions see; the global one, as a process hosting RPC conversations uses.
	initTheme(SettingsManager.create(agentDir, agentDir, { projectTrusted: false }).getTheme(), false);

	const halt = new AbortController();
	const onStopping = (reason: WorkerExitReason) => {
		console.error(`${new Date().toISOString()} worker ${workerId} stopping (${reason})`);
	};
	const onSignal = (signal: NodeJS.Signals) => {
		if (halt.signal.aborted) {
			killOwnDescendants();
			process.exit(1);
		}
		console.error(`${new Date().toISOString()} worker ${workerId} received ${signal}`);
		halt.abort();
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	const { exit, descendantsEnded } = await runWorker(
		{ ...bootstrap, agentDir, cwd: process.cwd() },
		{ signal: halt.signal, onStopping },
	);
	console.error(
		`${new Date().toISOString()} worker ${workerId} exited: ${exit.reason}${exit.error === undefined ? "" : ` (${exit.error})`}`,
	);
	// The daemon could not read its process list: the tool commands still running end by their process groups,
	// which needs no process list. The caller then ends what it finds of the rest.
	if (descendantsEnded === false) {
		console.error(`${new Date().toISOString()} worker ${workerId}: the daemon did not end its descendants`);
		killTrackedDetachedChildren();
	}
	return exitCode(exit.reason);
}
