import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { basename, isAbsolute, join, parse, resolve, sep } from "node:path";
import { ENV_AGENT_DIR, getAgentDir, getPackageDir, isBundledCli, isStandaloneBinary, VERSION } from "../config.ts";
import { withoutSessionScratchEnv } from "../core/session-scratch.ts";
import { defaultProbeExecutable } from "../utils/find-program.ts";
import { type ControlSocketProbe, probeControlSocket } from "./control-server.ts";
import { readDaemonLockOwner } from "./daemon-lock.ts";
import { createDaemonLogger } from "./log.ts";
import { type DaemonPaths, ensureDaemonDirs, getDaemonPaths } from "./paths.ts";
import { type PidfileContents, readPidfile, VOLTD_EXIT_STARTUP_CONTENDED } from "./pidfile.ts";
import { verifyPidfileProcess, verifyVoltdProcessIdentity } from "./process-identity.ts";
import { type InvalidVoltdStateFile, inspectVoltdStateFiles } from "./state.ts";
import { type StartedDaemon, startWindowsDaemon } from "./windows-daemon-start.ts";

// Source loading alone can take ~30s on metadata-heavy filesystems.
const SPAWN_HEALTH_TIMEOUT_MS = 60_000;
const SPAWN_HEALTH_POLL_MS = 100;
const SPAWN_HEALTH_PROBE_TIMEOUT_MS = 500;
const DAEMON_NODE_ARGS = ["--optimize-for-size"] as const;
const SOURCE_RUNNER = "run-coding-agent-source.mjs";
/**
 * How long a command waits for a daemon that stops, before it signals it: longer than all the daemon allows itself,
 * which is 86 s for its workers (`WORKERS_STOP_TIMEOUT_MS`), then 5 s to dispose its extensions
 * (`VOLTD_EXTENSION_DISPOSE_TIMEOUT_MS`). A signal that comes earlier cuts the kill of a stuck worker short. Not
 * derived from those, which would load the daemon's modules into every command: `1616-stuck-worker-stop.test.ts`
 * holds the order.
 */
export const DAEMON_SHUTDOWN_TIMEOUT_MS = 95_000;
const DAEMON_EXIT_POLL_MS = 200;

export type DaemonProbeState =
	| "healthy"
	// Readiness wait expired for a live child or an unconfirmed concurrent starter.
	| "starting"
	| "shutting-down"
	| "protocol-mismatch"
	| "auth-failed"
	| "unresponsive"
	// A daemon listens, but the OS does not let this process connect to it.
	| "access-denied"
	| "not-running";

export interface DaemonProbeResult {
	healthy: boolean;
	state: DaemonProbeState;
	pid?: number;
	version?: string;
	protocolVersion?: number;
	startedAtMs?: number;
	socketPath: string;
	authToken?: string;
}

/**
 * Why this process cannot use a daemon whose endpoint the OS refused it. On Windows an
 * elevated daemon's pipe refuses the same user's non-elevated processes only when the
 * daemon could not replace the pipe's access list (`restrictWindowsPipeAccess`).
 */
export function describeDaemonAccessDenied(pid: number | undefined, socketPath: string): string {
	const daemon = `The Volt daemon${pid === undefined ? "" : ` (pid ${pid})`} is running`;
	return process.platform === "win32"
		? `${daemon}, but this terminal is not allowed to connect to it; it was probably started from an Administrator terminal. ` +
				"Stop it with `volt daemon stop` from an Administrator terminal, then start volt again from this one."
		: `${daemon}, but this user is not allowed to connect to its control socket (${socketPath}). ` +
				"Stop it with `volt daemon stop` as the user that started it, then start volt again.";
}

function daemonProbeFromSocketProbe(
	socketPath: string,
	probe: ControlSocketProbe,
	authToken: string | undefined,
	publishedPid?: number,
): DaemonProbeResult {
	if (probe.kind === "healthy") {
		return {
			healthy: true,
			state: "healthy",
			pid: probe.status.pid,
			version: probe.status.version,
			protocolVersion: probe.status.protocolVersion,
			startedAtMs: probe.status.startedAtMs,
			socketPath,
			...(authToken === undefined ? {} : { authToken }),
		};
	}
	if (probe.kind === "live-rejected") {
		const state: DaemonProbeState =
			probe.reason === "protocol_mismatch"
				? "protocol-mismatch"
				: probe.reason === "auth_failed"
					? "auth-failed"
					: probe.reason === "shutting_down"
						? "shutting-down"
						: "unresponsive";
		return {
			healthy: false,
			state,
			...(probe.version === undefined ? {} : { version: probe.version }),
			...(probe.protocolVersion === undefined ? {} : { protocolVersion: probe.protocolVersion }),
			socketPath,
			...(authToken === undefined ? {} : { authToken }),
		};
	}
	if (probe.kind === "unresponsive") {
		return { healthy: false, state: "unresponsive", socketPath, ...(authToken === undefined ? {} : { authToken }) };
	}
	if (probe.kind === "denied") {
		return {
			healthy: false,
			state: "access-denied",
			...(publishedPid === undefined ? {} : { pid: publishedPid }),
			socketPath,
			...(authToken === undefined ? {} : { authToken }),
		};
	}
	return { healthy: false, state: "not-running", socketPath, ...(authToken === undefined ? {} : { authToken }) };
}

/**
 * Probe the pidfile-published daemon endpoint first, then fall back to the
 * default socket path, which a daemon binds before it publishes its pidfile
 * (except on Windows, where each daemon picks a fresh pipe).
 */
export async function probeDaemon(agentDir: string = getAgentDir(), timeoutMs?: number): Promise<DaemonProbeResult> {
	const startedAtMs = Date.now();
	const paths = getDaemonPaths(agentDir);
	const pidfile = readPidfile(paths.pidfilePath);
	if (pidfile) {
		const pidfileProbe = await probeControlSocket(pidfile.socketPath, {
			version: VERSION,
			timeoutMs,
			authToken: pidfile.token,
		});
		const pidfileResult = daemonProbeFromSocketProbe(pidfile.socketPath, pidfileProbe, pidfile.token, pidfile.pid);
		if (pidfileResult.state !== "not-running") {
			return pidfileResult;
		}
	}
	const probe = await probeControlSocket(paths.socketPath, {
		version: VERSION,
		// Both discovery paths share the caller's probe budget.
		timeoutMs: timeoutMs === undefined ? undefined : Math.max(1, timeoutMs - (Date.now() - startedAtMs)),
	});
	const result = daemonProbeFromSocketProbe(paths.socketPath, probe, undefined);
	if (result.state !== "not-running") {
		return result;
	}
	return { healthy: false, state: "not-running", socketPath: paths.socketPath };
}

export interface RunningDaemon {
	pid?: number;
}

/**
 * Find a voltd for this agent dir that may still hold installed package files
 * open: anything answering on its control endpoint, or a verified pidfile process.
 */
export async function findRunningDaemon(agentDir: string = getAgentDir()): Promise<RunningDaemon | undefined> {
	const probe = await probeDaemon(agentDir);
	const pidfile = readPidfile(getDaemonPaths(agentDir).pidfilePath);
	if (probe.state !== "not-running") {
		const pid = probe.pid ?? pidfile?.pid;
		return pid === undefined ? {} : { pid };
	}
	if (pidfile && (await verifyPidfileProcess(pidfile)) === "match") {
		return { pid: pidfile.pid };
	}
	return undefined;
}

/** How this installation runs `volt <args>` in a new process: `command`, then `nodeArgs` (daemons only), `entryArgs`, and the CLI's own. */
export interface DaemonCliInvocation {
	/** The executable, by absolute path: it is never looked up on PATH. */
	readonly command: string;
	/** Node options a daemon runs with; a standalone binary takes none. */
	readonly nodeArgs: readonly string[];
	/** The CLI entry script; none for a standalone binary, which is its own entry. */
	readonly entryArgs: readonly string[];
}

export interface ResolveDaemonCliInvocationOptions {
	/** The installation whose CLI runs; a standalone binary only ever runs itself. */
	readonly packageDir?: string;
	readonly standalone?: boolean;
}

/**
 * The program and arguments that run this installation's CLI. Node runs the
 * entry script of `packageDir` (the source runner in a checkout, else the
 * bundled CLI). A standalone binary re-executes itself (`process.execPath`,
 * the binary the OS started) with no Node options or entry script: neither
 * PATH, the working directory, nor `VOLT_PACKAGE_DIR` chooses what runs.
 */
export function resolveDaemonCliInvocation(options: ResolveDaemonCliInvocationOptions = {}): DaemonCliInvocation {
	const command = process.execPath;
	if (!isAbsolute(command))
		throw new Error(`Cannot re-execute Volt: its executable path is not absolute (${command})`);
	if (options.standalone ?? isStandaloneBinary) return { command, nodeArgs: [], entryArgs: [] };
	const packageDir = options.packageDir ?? getPackageDir();
	const sourceEntry = join(packageDir, "src", "cli.ts");
	const sourceRunner = resolve(packageDir, "..", "..", "scripts", SOURCE_RUNNER);
	if (existsSync(sourceEntry) && existsSync(sourceRunner)) {
		// Use the same tsconfig path resolution as volt-test, even from the agent directory.
		// Native Node execution otherwise resolves workspace dependencies to stale dist files.
		return { command, nodeArgs: [...DAEMON_NODE_ARGS], entryArgs: [sourceRunner] };
	}
	const bundledEntry = join(packageDir, "dist", "core", "npm", "cli.js");
	return {
		command,
		nodeArgs: [...DAEMON_NODE_ARGS],
		entryArgs: [existsSync(bundledEntry) ? bundledEntry : join(packageDir, "dist", "cli.js")],
	};
}

export type SpawnDaemonResult =
	| { ok: true; pid?: number; socketPath: string }
	| { ok: false; state: Exclude<DaemonProbeState, "healthy">; pid?: number; socketPath: string; error: string };

/** Who started a daemon: a terminal command, or the login service from `volt daemon install-service`. */
export type DaemonStarter = "terminal" | "service";

export interface StartInstalledDaemonDependencies {
	readonly probeDaemon?: (agentDir: string, timeoutMs?: number) => Promise<DaemonProbeResult>;
	readonly readyTimeoutMs?: number;
}

/** Run a `volt daemon` command from the installation at `packageDir`; resolves whether it exited 0. */
function runInstalledDaemonCommand(agentDir: string, packageDir: string, command: string): Promise<boolean> {
	const invocation = resolveDaemonCliInvocation({ packageDir });
	return new Promise<boolean>((resolve) => {
		const child = spawn(invocation.command, [...invocation.entryArgs, "daemon", command], {
			stdio: "inherit",
			windowsHide: true,
			env: { ...process.env, [ENV_AGENT_DIR]: agentDir },
		});
		child.once("error", () => resolve(false));
		child.once("close", (code) => resolve(code === 0));
	});
}

/**
 * Point an installed login service at the installation at `packageDir` without starting
 * the daemon. That installation writes the definition, so it records its own entrypoint.
 */
export function refreshInstalledDaemonService(agentDir: string, packageDir: string): Promise<boolean> {
	return runInstalledDaemonCommand(agentDir, packageDir, "refresh-service");
}

/**
 * Start the daemon from the installation at `packageDir`, so a daemon stopped for a
 * self-update starts with the updated code and protocol. A daemon the login service
 * ran is started by reinstalling the service from that installation: the service
 * definition records the entrypoint path, which the update may have moved.
 */
export async function startInstalledDaemon(
	agentDir: string,
	packageDir: string,
	starter: DaemonStarter,
	dependencies: StartInstalledDaemonDependencies = {},
): Promise<boolean> {
	const started = await runInstalledDaemonCommand(
		agentDir,
		packageDir,
		starter === "service" ? "install-service" : "start",
	);
	if (!started || starter === "terminal") {
		return started;
	}
	// `daemon start` waits for readiness itself; the service manager starts voltd asynchronously.
	const probeRunningDaemon = dependencies.probeDaemon ?? probeDaemon;
	const deadline = Date.now() + (dependencies.readyTimeoutMs ?? SPAWN_HEALTH_TIMEOUT_MS);
	while (true) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			return false;
		}
		const probe = await probeRunningDaemon(agentDir, Math.min(SPAWN_HEALTH_PROBE_TIMEOUT_MS, remainingMs));
		// This process still runs the pre-update code. A newer daemon rejecting its protocol
		// has already accepted the connection, so it is up and serving updated clients.
		if (probe.healthy || probe.state === "protocol-mismatch") {
			return true;
		}
		await new Promise((resolve) => setTimeout(resolve, SPAWN_HEALTH_POLL_MS));
	}
}

export interface WaitForDaemonExitOptions {
	agentDir?: string;
	pid?: number;
	pidfile?: PidfileContents;
	socketPath?: string;
	timeoutMs?: number;
}

export type PublishedDaemonGenerationState = "current" | "retired" | "unverifiable";

/** Compare a captured daemon generation with the generation currently published on disk. */
export function classifyPublishedDaemonGeneration(
	target: PidfileContents,
	current: PidfileContents | undefined,
): PublishedDaemonGenerationState {
	if (!current) {
		return "unverifiable";
	}
	if (target.token !== current.token) {
		return "retired";
	}
	return target.pid === current.pid &&
		target.startedAtMs === current.startedAtMs &&
		target.socketPath === current.socketPath
		? "current"
		: "unverifiable";
}

function processIsGone(pid: number | undefined): boolean {
	if (!pid || pid === process.pid) {
		return true;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return !(error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "EPERM");
	}
}

export async function waitForDaemonExit(options: WaitForDaemonExitOptions = {}): Promise<"exited" | "timeout"> {
	const agentDir = options.agentDir ?? getAgentDir();
	const paths = getDaemonPaths(agentDir);
	const deadline = Date.now() + (options.timeoutMs ?? DAEMON_SHUTDOWN_TIMEOUT_MS);
	const targetPid = options.pid ?? options.pidfile?.pid;
	const socketPath = options.socketPath ?? options.pidfile?.socketPath ?? paths.socketPath;
	while (Date.now() < deadline) {
		if (
			options.pidfile &&
			classifyPublishedDaemonGeneration(options.pidfile, readPidfile(paths.pidfilePath)) === "retired"
		) {
			return "exited";
		}
		const socketProbe = await probeControlSocket(socketPath, {
			version: VERSION,
			timeoutMs: 500,
			...(options.pidfile === undefined ? {} : { authToken: options.pidfile.token }),
		});
		if (processIsGone(targetPid) && socketProbe.kind === "no-listener") {
			return "exited";
		}
		await new Promise((resolve) => setTimeout(resolve, DAEMON_EXIT_POLL_MS));
	}
	return "timeout";
}

/** The environment a daemon for `agentDir` gets from this process. */
function daemonEnvironment(agentDir: string): NodeJS.ProcessEnv {
	// The daemon outlives and serves every session, so it never keeps the temp directory of one whose bash started it.
	return { ...withoutSessionScratchEnv(process.env), [ENV_AGENT_DIR]: agentDir };
}

/** Start the daemon's program detached, with what it prints outside its logger in `voltd.log`. */
export function spawnDaemonProcess(agentDir: string, command: readonly [string, ...string[]]): ChildProcess {
	const [program, ...args] = command;
	const logFd = openSync(getDaemonPaths(agentDir).logPath, "a", 0o600);
	const child = spawn(program, args, {
		detached: true,
		windowsHide: true,
		stdio: ["ignore", logFd, logFd],
		cwd: agentDir,
		env: daemonEnvironment(agentDir),
	});
	child.unref();
	// The child received duplicated descriptors at spawn; close the parent copy.
	closeSync(logFd);
	return child;
}

/** Start the daemon, on Windows outside this terminal's job if that is possible. */
async function startDaemon(
	agentDir: string,
	paths: DaemonPaths,
	cliCommand: readonly string[],
	daemonCommand: readonly [string, ...string[]],
): Promise<StartedDaemon> {
	if (process.platform === "win32") {
		try {
			return await startWindowsDaemon({
				agentDir,
				daemonCommand,
				cliCommand,
				env: daemonEnvironment(agentDir),
			});
		} catch (error) {
			createDaemonLogger({ logPath: paths.logPath }).log(
				"warn",
				"daemon",
				`starting the daemon as part of a terminal, so it may end when that terminal is closed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const child = spawnDaemonProcess(agentDir, daemonCommand);
	const started: StartedDaemon = {
		get pid() {
			return child.pid;
		},
		get exitCode() {
			return child.exitCode;
		},
		get signalCode() {
			return child.signalCode;
		},
		release: () => {},
	};
	// An unhandled "error" event would crash the calling CLI process; capture it
	// and surface it through the health-wait result instead.
	child.once("error", (error) => {
		started.error = error;
	});
	return started;
}

/** Start a daemon that outlives this process and wait up to 60s for local control readiness, not phone transport readiness. */
export async function spawnDetachedDaemon(agentDir: string = getAgentDir()): Promise<SpawnDaemonResult> {
	const { command, nodeArgs, entryArgs } = resolveDaemonCliInvocation();
	const cliCommand = [command, ...entryArgs];
	const source = !isBundledCli && entryArgs[0] !== undefined && basename(entryArgs[0]) === SOURCE_RUNNER;
	const binary = source ? process.env.VOLT_VOLTD_PATH : undefined;
	const profile = binary === undefined ? agentDir : resolve(agentDir);
	const paths = getDaemonPaths(profile);
	let daemonCommand: readonly [string, ...string[]];
	if (binary === undefined) {
		daemonCommand = [command, ...nodeArgs, ...entryArgs, "daemon", "run", "--foreground"];
	} else {
		// A drive-less rooted Windows path still depends on the launcher's current drive.
		if (
			!isAbsolute(binary) ||
			(sep === "\\" && parse(binary).root.length === 1) ||
			defaultProbeExecutable(binary, process.platform) !== "executable"
		) {
			return {
				ok: false,
				state: "not-running",
				socketPath: paths.socketPath,
				error: `VOLT_VOLTD_PATH must be an absolute path to an executable voltd binary (got ${JSON.stringify(binary)})`,
			};
		}
		// Only the daemon changes. The Windows launcher and Rust's `daemon worker` still run the source CLI.
		daemonCommand = [binary, "--agent-dir", profile, "--", ...cliCommand];
	}
	ensureDaemonDirs(paths);
	const started = await startDaemon(profile, paths, cliCommand, daemonCommand);
	try {
		return await waitForStartedDaemon(profile, paths, started);
	} finally {
		started.release();
	}
}

async function waitForStartedDaemon(
	agentDir: string,
	paths: DaemonPaths,
	started: StartedDaemon,
): Promise<SpawnDaemonResult> {
	const deadline = Date.now() + SPAWN_HEALTH_TIMEOUT_MS;
	let socketPath = paths.socketPath;
	while (true) {
		const remainingMs = deadline - Date.now();
		if (remainingMs > 0) {
			const probe = await probeDaemon(agentDir, Math.min(SPAWN_HEALTH_PROBE_TIMEOUT_MS, remainingMs));
			socketPath = probe.socketPath;
			// A concurrent starter may have won while our child exited. Accept that
			// healthy daemon, but not a status from our own child after it has exited.
			if (
				probe.healthy &&
				(probe.pid !== started.pid || (started.exitCode === null && started.signalCode === null))
			) {
				return { ok: true, pid: probe.pid, socketPath };
			}
		}
		if (started.error) {
			return {
				ok: false,
				state: "not-running",
				socketPath,
				error: `failed to spawn voltd: ${started.error.message}`,
			};
		}
		// Losing the startup lock does not mean startup failed: its owner can still
		// be loading state before publishing an endpoint. Keep the original deadline.
		const startupContended = started.exitCode === VOLTD_EXIT_STARTUP_CONTENDED && started.signalCode === null;
		// Unless the owner is the daemon the pidfile names: it has bound and published its endpoint,
		// so it is no longer loading, and an answer probed after that publication is final.
		const pidfile = startupContended ? readPidfile(paths.pidfilePath) : undefined;
		if (pidfile !== undefined && readDaemonLockOwner(paths.lockDirPath)?.pid === pidfile.pid) {
			const probe = await probeDaemon(agentDir, SPAWN_HEALTH_PROBE_TIMEOUT_MS);
			if (probe.healthy) {
				return { ok: true, pid: probe.pid, socketPath: probe.socketPath };
			}
			return {
				ok: false,
				state: probe.state === "healthy" ? "unresponsive" : probe.state,
				pid: pidfile.pid,
				socketPath: probe.socketPath,
				error:
					probe.state === "access-denied"
						? describeDaemonAccessDenied(pidfile.pid, probe.socketPath)
						: `voltd (pid ${pidfile.pid}) holds the startup lock and has published its endpoint, but it is ${probe.state}. ` +
							"Check status and logs before retrying.",
			};
		}
		if (!startupContended && (started.exitCode !== null || started.signalCode !== null)) {
			const reason = started.signalCode === null ? `exit code ${started.exitCode}` : `signal ${started.signalCode}`;
			return {
				ok: false,
				state: "not-running",
				pid: started.pid,
				socketPath,
				error: `voltd exited before becoming healthy (${reason})`,
			};
		}
		if (Date.now() >= deadline) {
			if (startupContended) {
				return {
					ok: false,
					state: "starting",
					socketPath,
					error:
						`voltd readiness unconfirmed after ${SPAWN_HEALTH_TIMEOUT_MS / 1000}s; another starter held the startup lock. ` +
						"Check status and logs before retrying.",
				};
			}
			return {
				ok: false,
				state: "starting",
				pid: started.pid,
				socketPath,
				error:
					`voltd readiness unconfirmed after ${SPAWN_HEALTH_TIMEOUT_MS / 1000}s; process still running (pid ${started.pid}). ` +
					"Check status and logs before retrying.",
			};
		}
		await new Promise((resolve) => setTimeout(resolve, Math.min(SPAWN_HEALTH_POLL_MS, deadline - Date.now())));
	}
}

export interface EnsureDaemonResult extends DaemonProbeResult {
	spawned: boolean;
	error?: string;
	invalidState?: InvalidVoltdStateFile;
}

export interface EnsureDaemonRunningDependencies {
	readonly probeDaemon?: (agentDir: string) => Promise<DaemonProbeResult>;
	readonly spawnDetachedDaemon?: (agentDir: string) => Promise<SpawnDaemonResult>;
}

/** Probe the socket; if no healthy daemon answers, spawn one detached. */
export async function ensureDaemonRunning(
	agentDir: string = getAgentDir(),
	dependencies: EnsureDaemonRunningDependencies = {},
): Promise<EnsureDaemonResult> {
	const probeRunningDaemon = dependencies.probeDaemon ?? probeDaemon;
	const spawnDaemon = dependencies.spawnDetachedDaemon ?? spawnDetachedDaemon;
	let probe = await probeRunningDaemon(agentDir);
	if (probe.healthy) {
		return { ...probe, spawned: false };
	}
	if (probe.state === "protocol-mismatch" || probe.state === "auth-failed") {
		return { ...probe, spawned: false };
	}
	// A published daemon that is alive keeps its endpoint: a second daemon would only lose the startup lock.
	if (probe.state === "unresponsive" || probe.state === "access-denied") {
		const paths = getDaemonPaths(agentDir);
		const pidfile = readPidfile(paths.pidfilePath);
		if (pidfile?.socketPath === probe.socketPath) {
			if (probe.state === "unresponsive" && (await verifyPidfileProcess(pidfile)) === "match") {
				return { ...probe, spawned: false };
			}
			// A daemon that refuses this process usually runs elevated or as another user, so its
			// command line is often unreadable. Accept the same evidence the startup lock treats as held.
			if (probe.state === "access-denied") {
				const identity = await verifyVoltdProcessIdentity(pidfile);
				if (identity === "match" || identity === "unknown") {
					return { ...probe, spawned: false, error: describeDaemonAccessDenied(pidfile.pid, probe.socketPath) };
				}
			}
		}
	}
	if (probe.state === "shutting-down") {
		await waitForDaemonExit({ agentDir, socketPath: probe.socketPath });
		probe = await probeRunningDaemon(agentDir);
		if (probe.state !== "not-running") {
			return { ...probe, spawned: false };
		}
	}
	const invalidState = inspectVoltdStateFiles(agentDir);
	if (invalidState) {
		return {
			healthy: false,
			state: "not-running",
			socketPath: probe.socketPath,
			spawned: false,
			error: invalidState.error,
			invalidState,
		};
	}
	const spawned = await spawnDaemon(agentDir);
	if (!spawned.ok) {
		return {
			healthy: false,
			state: spawned.state,
			pid: spawned.pid,
			socketPath: spawned.socketPath,
			spawned: true,
			error: spawned.error,
		};
	}
	const healthyProbe = await probeRunningDaemon(agentDir);
	return { ...healthyProbe, spawned: true };
}
