import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { getAgentDir, VERSION } from "../config.ts";
import { AuthStorage } from "../core/auth-storage.ts";
import { IntentRejectedError } from "../core/protocol/intents/types.ts";
import {
	createIrohRemoteExplicitAccess,
	createIrohRemotePresetAccess,
	parseIrohRemoteRpcCapabilities,
	parseIrohRemoteRpcGrant,
} from "../core/remote/iroh/access-grant.ts";
import { IrohRemoteAuditLogger } from "../core/remote/iroh/audit.ts";
import { normalizeIrohRemoteAllowTools } from "../core/remote/iroh/protocol.ts";
import { IrohRemotePushRelayHttpClient, revokeIrohRemoteClientPushTargets } from "../core/remote/iroh/push.ts";
import {
	IROH_REMOTE_WORKSPACE_HAS_WORKTREES_ERROR,
	IrohRemoteHostStateManager,
	IrohRemoteWorkspaceNameTakenError,
	isIrohRemoteWorkspaceHasWorktreesError,
} from "../core/remote/iroh/state-manager.ts";
import { sweepScratchDirectories } from "../core/session-scratch.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import {
	applyTheme,
	getCurrentThemeName,
	getResolvedThemeColors,
	initThemeSelection,
	notifyThemeChange,
	onThemeChange,
} from "../core/theme/active.ts";
import { BRAVE_SEARCH_AUTH_PROVIDER } from "../core/tools/web-search-auth.ts";
import { ChangeAssociationService } from "./change-association.ts";
import { ChangeStore } from "./changes-store.ts";
import type {
	ControlClientStatus,
	ControlRelayCredentialStatus,
	ControlRelayEnvironmentStatus,
	ControlRequest,
	ControlRevokedClientStatus,
	ControlWorkspaceStatus,
	HelloBinding,
	HelloProof,
	RemoteTransportHealth,
} from "./control-protocol.ts";
import { createControlClientStatus, PROTOCOL_VERSION, REMOTE_TRANSPORT_REASON_MESSAGES } from "./control-protocol.ts";
import {
	type ControlConnection,
	type ControlServer,
	probeControlSocket,
	startControlServer,
} from "./control-server.ts";
import {
	acquireDaemonLock,
	DAEMON_LOCK_START_TIME_TOLERANCE_MS,
	type DaemonLock,
	type DaemonLockOwner,
} from "./daemon-lock.ts";
import { ExtensionInventoryService } from "./extension-inventory.ts";
import { KeepAwakeController, type KeepAwakeControllerOptions } from "./keep-awake.ts";
import type { DaemonLogger } from "./log.ts";
import { createDaemonLogger } from "./log.ts";
import type { DaemonEnvironmentResolution } from "./login-environment.ts";
import {
	createDaemonControlSocketPath,
	type DaemonPaths,
	ensureDaemonDirs,
	getDaemonPaths,
	getWorkerLogDirectory,
	isWindowsNamedPipePath,
} from "./paths.ts";
import { type PidfileContents, readPidfile, VOLTD_EXIT_STARTUP_CONTENDED } from "./pidfile.ts";
import { verifyPidfileProcess, verifyVoltdProcessIdentity } from "./process-identity.ts";
import { describeBlockedWorkspace, describeLeftoverRemoteAllowTools } from "./remote-tool-status.ts";
import { resolveWorktreeCleanupPolicy, VoltdStateStore } from "./state.ts";
import { TuiConversations } from "./tui-conversations.ts";
import { waitForWorkerGate } from "./worker-gate.ts";
import type { WorkerLauncher } from "./worker-launcher.ts";
import { WorkerRegistry } from "./worker-registry.ts";
import { WorkspaceSessions } from "./workspace-sessions.ts";
import { handleWorktreeControlRequest, isWorktreeControlRequest, WorktreeManager } from "./worktree-manager.ts";

export interface Clock {
	now(): number;
}

export interface VoltdConfig {
	agentDir?: string;
	socketPath?: string;
	logPath?: string;
	foreground: boolean;
	clock?: Clock;
	/** Keep-awake controller overrides (tests inject a fake spawn here). */
	keepAwake?: KeepAwakeControllerOptions;
	/** Maximum time native extension disposal may delay process teardown. */
	extensionDisposeTimeoutMs?: number;
	/** Process lifecycle override for deterministic signal tests. */
	processLifecycle?: VoltdProcessLifecycle;
	/**
	 * Resolve the environment runtimes and tools use, once, after the startup
	 * lock is held. Omitted (tests) keeps the inherited environment.
	 */
	prepareEnvironment?: () => Promise<DaemonEnvironmentResolution>;
	/**
	 * Narrow who can open the control pipe, each time one is bound and before
	 * the pidfile names it. Omitted (tests, and every system but Windows) keeps
	 * the access the pipe was created with.
	 */
	restrictPipeAccess?: (pipePath: string) => Promise<void>;
	/** How conversation workers start. Without one, the daemon refuses to spawn any (tests of the control plane). */
	workerLauncher?: WorkerLauncher;
	/**
	 * Exit once nothing has needed the daemon for this long (D8): no
	 * conversation workers, no control clients, and no paired devices. Never
	 * for a daemon the login service runs, nor without it (tests).
	 */
	idleExitMs?: number;
}

export interface VoltdProcessLifecycle {
	addShutdownSignalHandler(handler: () => void): void;
	removeShutdownSignalHandler(handler: () => void): void;
	forceExit(code: number): void;
}

export { type PidfileContents, readPidfile, VOLTD_EXIT_STARTUP_CONTENDED };

export const VOLTD_EXIT_ALREADY_RUNNING = 3;
export const VOLTD_EXIT_BIND_FAILED = 4;
export const VOLTD_EXIT_INCOMPATIBLE_RUNNING = 5;
/** Workers of a previous daemon did not exit in time; the daemon did not start. */
export const VOLTD_EXIT_WORKERS_RUNNING = 7;

/** How long a starting daemon waits for an earlier daemon's workers: their 60 s turn cap, and margin. */
const ORPHANED_WORKER_WAIT_MS = 75_000;
const DAEMON_BIND_WAIT_TIMEOUT_MS = 75_000;
const DAEMON_BIND_WAIT_POLL_MS = 200;
/** How long nothing needs a daemon the TUI started before it exits (D8; daemon RFC Q3). */
export const DAEMON_IDLE_EXIT_MS = 5 * 60_000;
/** How often an idle-exiting daemon checks whether anything needs it. */
const DAEMON_IDLE_SAMPLE_MS = 15_000;
/** How often a running daemon sweeps unused session scratch directories, besides once at startup. */
const SCRATCH_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const VOLTD_EXTENSION_DISPOSE_TIMEOUT_MS = 5_000;

const defaultProcessLifecycle: VoltdProcessLifecycle = {
	addShutdownSignalHandler(handler) {
		process.on("SIGTERM", handler);
		process.on("SIGINT", handler);
	},
	removeShutdownSignalHandler(handler) {
		process.off("SIGTERM", handler);
		process.off("SIGINT", handler);
	},
	forceExit(code) {
		process.exit(code);
	},
};

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/** What the daemon's service extensions (the Iroh host) build on. */
export interface VoltdRuntimeServices {
	agentDir: string;
	paths: DaemonPaths;
	logger: DaemonLogger;
	state: VoltdStateStore;
	stateManager: IrohRemoteHostStateManager;
	/** Global policy and the last durably saved active client set. */
	readonly lanDiscoveryActive: boolean;
	/** What the global settings take away from conversations a phone opens, as read when the daemon started. */
	readonly remoteToolPolicy: {
		readonly denyTools: string[];
		/** Paths of leftover `remote.allowTools` settings; any of them leaves those conversations no tools. */
		readonly toolsBlockedBy: string[];
	};
	changes: ChangeAssociationService;
	auditLogger: IrohRemoteAuditLogger;
	controlServer: ControlServer;
	/** The conversation workers the daemon supervises. */
	workers: WorkerRegistry;
	/** What a new conversation in a workspace root would load; absent when the daemon runs no workers. */
	extensionInventory?: ExtensionInventoryService;
	/** Which workspace owns each stored session. */
	workspaceSessions: WorkspaceSessions;
	keepAwake: KeepAwakeController;
	/** Stored Brave Search API key for the web_search tool, persisted in auth.json. */
	webSearchKey: { set(apiKey: string | null): void; readonly configured: boolean };
	requestShutdown(reason: VoltdShutdownReason): void;
}

/** Why the daemon stops: `volt daemon stop`, a signal, or nothing needs it (D8). */
export type VoltdShutdownReason = "cli" | "signal" | "idle";

export interface VoltdExtensionQuiesceContext {
	reason: VoltdShutdownReason;
}

export interface VoltdExtensionDisposeContext extends VoltdExtensionQuiesceContext {
	/** Aborted when the daemon-owned disposal deadline expires. */
	signal: AbortSignal;
	deadlineAtMs: number;
}

export interface VoltdServiceExtensionInstance {
	/** Extra request handling; return true when the request was handled. */
	handleRequest?(connection: ControlConnection, request: ControlRequest): Promise<boolean> | boolean;
	onConnectionClosed?(connection: ControlConnection): void;
	/** The daemon's active theme changed (theme_set or an extension setTheme). */
	onThemeChanged?(): void;
	/** Keep-awake status changed (control toggle, phone RPC toggle, or degradation). */
	onKeepAwakeChanged?(): void;
	onLanDiscoveryChanged?(): void;
	statusExtras?(): {
		phoneConnections?: number;
		relayCount?: number;
		remoteTransport?: RemoteTransportHealth;
		relayCredential?: ControlRelayCredentialStatus;
		relayEnvironment?: ControlRelayEnvironmentStatus;
	};
	/** Redeem a relay hello by its proof of the offer's token on this connection; true when the socket was taken over. */
	admitRelay?(
		relayId: string,
		proof: HelloProof,
		binding: HelloBinding,
		socket: Socket,
		bufferedRemainder: Buffer,
	): boolean;
	/** Stop admitting work, settle durable ownership, and flush extension state. */
	quiesce?(context: VoltdExtensionQuiesceContext): Promise<void>;
	/** Release native/process resources after durable daemon state is closed. */
	dispose?(context: VoltdExtensionDisposeContext): Promise<void>;
}

export type VoltdServiceExtension = (services: VoltdRuntimeServices) => VoltdServiceExtensionInstance;

export async function runVoltDaemon(config: VoltdConfig, extensions: VoltdServiceExtension[] = []): Promise<number> {
	process.title = "voltd";
	const agentDir = config.agentDir ?? getAgentDir();
	const usingDefaultSocketPath = config.socketPath === undefined;
	let selectedSocketPath = config.socketPath;
	const resolvePaths = (): DaemonPaths => {
		const basePaths = getDaemonPaths(agentDir);
		return {
			...basePaths,
			socketPath: selectedSocketPath ?? basePaths.socketPath,
			logPath: config.logPath ?? basePaths.logPath,
		};
	};
	let paths: DaemonPaths = resolvePaths();
	ensureDaemonDirs(paths);
	const logger = createDaemonLogger({
		logPath: paths.logPath,
		echoToStderr: config.foreground && process.stderr.isTTY,
	});
	const log = logger.child("daemon");
	const clock: Clock = config.clock ?? { now: () => Date.now() };
	const startedAtMs = clock.now();
	const pidfileToken = randomUUID();
	let daemonLock: DaemonLock | undefined;
	const releaseDaemonLock = () => {
		daemonLock?.release();
		daemonLock = undefined;
	};
	const finishBeforeServing = (code: number): number => {
		releaseDaemonLock();
		return code;
	};
	// A healthy answer from the published endpoint proves the owner lives (it proved the pidfile token);
	// anything else is settled by the owner's process identity, so whatever holds a stale endpoint's name
	// cannot keep the lock held.
	const verifyLockOwner = async (owner: DaemonLockOwner) => {
		const pidfile = readPidfile(paths.pidfilePath);
		if (pidfile?.pid === owner.pid) {
			const socketProbe = await probeControlSocket(pidfile.socketPath, {
				version: VERSION,
				timeoutMs: 500,
				authToken: pidfile.token,
			});
			if (socketProbe.kind === "healthy" && socketProbe.status.pid === owner.pid) {
				return "match" as const;
			}
		}
		return verifyVoltdProcessIdentity(owner, { toleranceMs: DAEMON_LOCK_START_TIME_TOLERANCE_MS });
	};
	const lockResult = await acquireDaemonLock(paths.lockDirPath, { verifyOwner: verifyLockOwner });
	if (!lockResult.ok) {
		const pidfile = readPidfile(paths.pidfilePath);
		if (pidfile) {
			const socketProbe = await probeControlSocket(pidfile.socketPath, {
				version: VERSION,
				timeoutMs: 500,
				authToken: pidfile.token,
			});
			if (socketProbe.kind === "healthy") {
				log("info", `another daemon is healthy (pid ${socketProbe.status.pid}); exiting`);
				return VOLTD_EXIT_ALREADY_RUNNING;
			}
			if (socketProbe.kind === "live-rejected" && socketProbe.reason === "protocol_mismatch") {
				log(
					"error",
					`another daemon is running with protocol ${socketProbe.protocolVersion ?? "unknown"}; not starting`,
				);
				return VOLTD_EXIT_INCOMPATIBLE_RUNNING;
			}
		}
		const owner = lockResult.owner ? ` by pid ${lockResult.owner.pid}` : "";
		log("error", `daemon startup lock is held${owner}; not starting a second daemon`);
		return VOLTD_EXIT_STARTUP_CONTENDED;
	}
	daemonLock = lockResult.lock;
	// The restart wait: nothing is admitted while a worker of an earlier daemon may still write a log.
	let waitedForWorkers = false;
	const gate = await waitForWorkerGate(agentDir, {
		timeoutMs: ORPHANED_WORKER_WAIT_MS,
		onWaiting: () => {
			waitedForWorkers = true;
			log("info", "waiting for the conversation workers of a previous daemon to exit");
		},
	});
	if (gate.status === "timed_out") {
		log(
			"error",
			`conversation workers of a previous daemon still run after ${Math.round(gate.waitedMs / 1000)}s; not starting (the first line of each log in ${getWorkerLogDirectory(agentDir)} names its worker's pid)`,
		);
		return finishBeforeServing(VOLTD_EXIT_WORKERS_RUNNING);
	}
	if (gate.status === "unavailable") {
		log("warn", `worker gate unavailable (no worker can run): ${gate.reason}`);
	} else if (waitedForWorkers) {
		log("info", `the previous daemon's conversation workers exited after ${gate.waitedMs}ms`);
	}
	if (usingDefaultSocketPath && process.platform === "win32") {
		selectedSocketPath = createDaemonControlSocketPath(agentDir);
		paths = resolvePaths();
		ensureDaemonDirs(paths);
	}

	// Before any runtime, extension, or tool reads process.env.
	let environmentResolution: DaemonEnvironmentResolution;
	try {
		environmentResolution = config.prepareEnvironment
			? await config.prepareEnvironment()
			: { status: { source: "inherited", reason: "not resolved" }, failed: false };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		environmentResolution = { status: { source: "inherited", reason }, failed: true };
	}
	const environmentStatus = environmentResolution.status;
	if (environmentStatus.source === "login-shell") {
		const droppedVariables = environmentResolution.droppedVariables ?? [];
		log("info", `resolved environment from login shell ${environmentStatus.shell ?? "unknown"}`, {
			base: environmentStatus.base,
			durationMs: environmentStatus.durationMs,
			exitCode: environmentResolution.exitCode,
			...(droppedVariables.length > 0 ? { droppedVariables } : {}),
			PATH: process.env.PATH,
		});
	} else if (environmentResolution.failed) {
		log("warn", `using inherited environment: ${environmentStatus.reason ?? "unknown"}`, {
			shell: environmentStatus.shell,
			durationMs: environmentStatus.durationMs,
			exitCode: environmentResolution.exitCode,
			signal: environmentResolution.signal,
			stderrTail: environmentResolution.stderrTail,
		});
	} else {
		log("info", `using inherited environment: ${environmentStatus.reason ?? "unknown"}`);
	}

	const state = new VoltdStateStore({ statePath: paths.statePath });
	try {
		await state.load();
	} catch (error) {
		log("error", `failed to load state: ${error instanceof Error ? error.message : String(error)}`);
		return finishBeforeServing(1);
	}

	// Global settings are the source of truth for daemon runtime policy. Project
	// settings are deliberately excluded: registering a workspace must never
	// widen or silently replace a paired client's workstation-level ceiling.
	const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
	const loadError = settingsManager.getLoadError("global");
	if (loadError) {
		log("error", `failed to load global settings: ${loadError.message}`);
		return finishBeforeServing(1);
	}
	for (const { kind, scope, error } of settingsManager.drainErrors()) {
		if (kind === "warning") log("warn", `${scope} settings: ${error.message}`);
	}
	const remoteSettings = settingsManager.getRemoteSettings() as Record<string, unknown>;
	// Not from `remoteSettings`, which merges the active profile: a profile must not lift a denial.
	const configuredDenyTools = settingsManager.getRemoteDenyTools();
	const denyTools = configuredDenyTools === undefined ? [] : parseToolNames(configuredDenyTools);
	if (denyTools === undefined) {
		log("error", "invalid remote.denyTools setting: expected an array of tool names");
		return finishBeforeServing(1);
	}
	const remoteToolPolicy = { denyTools, toolsBlockedBy: settingsManager.getLeftoverRemoteAllowTools() };
	for (const path of remoteToolPolicy.toolsBlockedBy) log("warn", describeLeftoverRemoteAllowTools(path));
	for (const workspace of state.state.workspaces) {
		if (workspace.toolsBlocked === true) log("warn", describeBlockedWorkspace(workspace.name));
	}
	if (remoteSettings.pullRequestDiscovery !== undefined && typeof remoteSettings.pullRequestDiscovery !== "boolean") {
		log("error", "invalid remote.pullRequestDiscovery setting: expected a boolean");
		return finishBeforeServing(1);
	}
	if (remoteSettings.lanDiscovery !== undefined && typeof remoteSettings.lanDiscovery !== "boolean") {
		log("error", "invalid remote.lanDiscovery setting: expected a boolean");
		return finishBeforeServing(1);
	}
	try {
		settingsManager.getRemoteRelay();
	} catch (error) {
		log("error", error instanceof Error ? error.message : String(error));
		return finishBeforeServing(1);
	}
	const lanDiscoveryEnabled = remoteSettings.lanDiscovery !== false && process.env.VOLT_DISABLE_LAN_DISCOVERY !== "1";
	let paired = state.state.clients.length > 0;
	// Written back at every start, so a setting the daemon no longer keeps leaves the file.
	try {
		await state.flush();
	} catch (error) {
		log("error", `failed to persist state: ${error instanceof Error ? error.message : String(error)}`);
		return finishBeforeServing(1);
	}

	// The daemon's theme instance: persisted name from voltd state, no hot-reload
	// watcher (that is the rendering TUI's job).
	initThemeSelection(state.state.settings.themeName, "truecolor");
	const stateManager = new IrohRemoteHostStateManager({
		store: {
			read: () => state.getHostState(),
			write: async (hostState, mayWait) => {
				// Only a paired device's plain reconnect may wait: it changes no
				// authority and leaves the set of clients as it is.
				if (mayWait) {
					state.setHostState(hostState);
					return;
				}
				// Every other state-manager mutation is security-sensitive: callers must
				// not expose tickets or acknowledge pairing/revocation before durability.
				await state.persistHostState(hostState);
				const nowPaired = hostState.clients.length > 0;
				if (paired !== nowPaired) {
					paired = nowPaired;
					for (const extension of extensionInstances) {
						try {
							extension.onLanDiscoveryChanged?.();
						} catch {
							log("warn", "LAN discovery update failed");
						}
					}
				}
			},
		},
	});
	const auditLogger = new IrohRemoteAuditLogger({ path: paths.auditPath });
	const changeStore = new ChangeStore({ path: paths.changesPath, now: () => clock.now() });
	try {
		const changesLoad = await changeStore.load();
		if (changesLoad.corruptBackupPath) {
			log("warn", "replaced an invalid changes file with an empty private store", {
				backupPath: changesLoad.corruptBackupPath,
			});
		}
	} catch (error) {
		log("error", `failed to load the changes file: ${error instanceof Error ? error.message : String(error)}`);
		return finishBeforeServing(1);
	}
	const changes = new ChangeAssociationService({
		store: changeStore,
		enabled: remoteSettings.pullRequestDiscovery !== false,
		now: () => clock.now(),
		onRefreshError: (phase, error) => {
			const operation =
				phase === "discovery"
					? "provider discovery"
					: phase === "status_refresh"
						? "PR status refresh"
						: "scheduled refresh";
			log("warn", `Change association ${operation} failed; retrying with backoff`, {
				error: error instanceof Error ? error.message : String(error),
			});
		},
	});
	const fallbackPushRelayClient = new IrohRemotePushRelayHttpClient({
		authToken: process.env.VOLT_PUSH_RELAY_AUTH_TOKEN,
		baseUrl: process.env.VOLT_PUSH_RELAY_URL,
	});

	let shutdownPhase: "running" | "quiescing" | "disposing" | "complete" = "running";
	let resolveExit: ((code: number) => void) | undefined;
	const removeOwnedPidfile = () => {
		const current = readPidfile(paths.pidfilePath);
		if (!current) {
			return;
		}
		if (current.token === pidfileToken) {
			rmSync(paths.pidfilePath, { force: true });
		}
	};
	const exitPromise = new Promise<number>((resolve) => {
		resolveExit = resolve;
	});

	const extensionInstances: VoltdServiceExtensionInstance[] = [];
	let controlServer: ControlServer | undefined;
	// Which workspace owns each stored session: every daemon lookup of a workspace's sessions asks this.
	const workspaceSessions = new WorkspaceSessions({
		agentDir,
		workspaces: () => state.getHostState().workspaces,
		worktrees: () => stateManager.listWorktrees(),
		// One store worker serves the daemon's session lookups until shutdown (#934).
		retainStore: true,
	});
	const workers = new WorkerRegistry({
		launcher: config.workerLauncher ?? {
			launch() {
				throw new Error("This daemon runs no conversation workers");
			},
		},
		agentDir,
		socketPath: () => paths.socketPath,
		sendTo: (connectionId, event) => controlServer?.sendTo(connectionId, event) ?? false,
		currentGeneration: (workspaceName) => {
			const hostState = state.getHostState();
			if (!hostState.workspaces.some((workspace) => workspace.name === workspaceName)) return undefined;
			return hostState.workspaceGenerations.find((record) => record.workspaceName === workspaceName)?.generation;
		},
		detachedRuntimeTtlMs: () => state.state.settings.detachedRuntimeTtlMs,
		sessionInWorkspace: async (workspaceName, sessionId, sessionDirectory) =>
			(await workspaceSessions.find(workspaceName, sessionId, sessionDirectory))?.ref,
		audit: (event) => void auditLogger.log(event).catch(() => {}),
		log: (level, message, details) => logger.log(level, "workers", message, details),
	});
	const launchExtensionInventory = config.workerLauncher?.launchExtensionInventory?.bind(config.workerLauncher);
	const extensionInventory =
		launchExtensionInventory === undefined
			? undefined
			: new ExtensionInventoryService({
					agentDir,
					launch: launchExtensionInventory,
					log: (message) => logger.log("info", "extension-inventory", message),
				});
	// The conversations TUIs open in workers, and the streams that reach them.
	const tuiConversations = new TuiConversations({
		agentDir,
		workers,
		sessions: workspaceSessions,
		workspaces: () => state.getHostState().workspaces,
		currentGeneration: (workspaceName) => {
			const hostState = state.getHostState();
			if (!hostState.workspaces.some((workspace) => workspace.name === workspaceName)) return undefined;
			return hostState.workspaceGenerations.find((record) => record.workspaceName === workspaceName)?.generation;
		},
		registerWorkspace: async (name, path, localOnly) => {
			if (
				!(await stateManager.insertWorkspace({ name, path, ...(localOnly ? { localOnly: true as const } : {}) }))
			) {
				return false;
			}
			await auditLogger
				.log({
					type: "workspace_registered",
					workspace: name,
					success: true,
					details: { path, source: "tui_open", visibility: localOnly ? "local" : "shared" },
				})
				.catch(() => {});
			return true;
		},
		bindWorktreeSession: (workspaceName, worktreeId, ref) =>
			stateManager.bindWorktreeSession(workspaceName, worktreeId, ref, workspaceSessions.sessionDir),
		sendTo: (connectionId, event) => controlServer?.sendTo(connectionId, event) ?? false,
		audit: (event) => void auditLogger.log(event).catch(() => {}),
	});
	workers.onWorkerExited((workerId) => tuiConversations.workerExited(workerId));

	const keepAwake = new KeepAwakeController({
		...config.keepAwake,
		log: (level, message) => logger.log(level, "keep-awake", message),
		onStatusChanged: (status) => {
			config.keepAwake?.onStatusChanged?.(status);
			controlServer?.broadcast({ type: "keep_awake_changed", keepAwake: status });
			for (const extension of extensionInstances) {
				extension.onKeepAwakeChanged?.();
			}
		},
	});

	// Brave Search key storage for phone RPC: persisted in auth.json (never in
	// daemon state.json) so the web_search tool's fallback sees it.
	let webSearchAuthStorage: AuthStorage | undefined;
	const getWebSearchAuthStorage = (): AuthStorage => {
		webSearchAuthStorage ??= AuthStorage.create(join(agentDir, "auth.json"));
		return webSearchAuthStorage;
	};
	const webSearchKey: VoltdRuntimeServices["webSearchKey"] = {
		set(apiKey: string | null): void {
			const authStorage = getWebSearchAuthStorage();
			const change =
				apiKey === null
					? authStorage.remove(BRAVE_SEARCH_AUTH_PROVIDER)
					: authStorage.set(BRAVE_SEARCH_AUTH_PROVIDER, { type: "api_key", key: apiKey });
			if (!change.ok) {
				throw new IntentRejectedError(
					"failed",
					change.reason === "unconfirmed"
						? "Could not confirm whether the web search key changed. Please try again."
						: "Could not change the web search key. Please try again.",
				);
			}
		},
		get configured(): boolean {
			const authStorage = getWebSearchAuthStorage();
			// Other processes may write auth.json; re-read before reporting.
			authStorage.reload();
			const cred = authStorage.get(BRAVE_SEARCH_AUTH_PROVIDER);
			return cred?.type === "api_key" && cred.key.trim().length > 0;
		},
	};

	const shutdown = async (reason: VoltdShutdownReason) => {
		if (shutdownPhase !== "running") {
			return;
		}
		shutdownPhase = "quiescing";
		log("info", `shutting down (${reason})`);
		// Tell control clients up front: extension quiescing can drain streaming
		// runtimes for up to 60s and clients must not wait blind. New hellos are
		// already rejected via the shutdown admission gate.
		controlServer?.broadcast({ type: "daemon_shutdown" });
		// The conversations TUIs open now end refused, and what workers ask those TUIs is not answered: from here on
		// the control server refuses the workers' reports those opens wait for, and they would hold up its drain.
		tuiConversations.beginStopping();
		// Close control request admission synchronously, then let the initiating
		// shutdown handler return its ok and drain with every request admitted before
		// the cut. No extension or durable state can quiesce underneath those tasks.
		await controlServer?.quiesce();
		let shutdownFailed = false;
		for (const [index, extension] of extensionInstances.entries()) {
			try {
				await extension.quiesce?.({ reason });
			} catch (error) {
				shutdownFailed = true;
				log(
					"error",
					`extension ${index + 1} quiesce failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		// No device waits for an inventory now: its processes go.
		extensionInventory?.dispose();
		// Each worker finishes its turn (60 s cap), tells its TUIs it shuts down, closes its conversations, and exits.
		await workers.stopAll();
		tuiConversations.close();
		await keepAwake.shutdown().catch(() => {});
		await changes.close().catch(() => {});
		await state.close().catch(() => {});

		shutdownPhase = "disposing";
		const disposeTimeoutMs = config.extensionDisposeTimeoutMs ?? VOLTD_EXTENSION_DISPOSE_TIMEOUT_MS;
		const disposeAbortController = new AbortController();
		const disposeContext: VoltdExtensionDisposeContext = {
			reason,
			signal: disposeAbortController.signal,
			deadlineAtMs: Date.now() + disposeTimeoutMs,
		};
		const extensionDisposal = Promise.all(
			extensionInstances.map(async (extension, index) => {
				try {
					await extension.dispose?.(disposeContext);
				} catch (error) {
					shutdownFailed = true;
					log(
						"error",
						`extension ${index + 1} dispose failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}),
		);
		let disposeTimer: NodeJS.Timeout | undefined;
		const disposeOutcome = await Promise.race([
			extensionDisposal.then(() => "settled" as const),
			new Promise<"timed_out">((resolve) => {
				disposeTimer = setTimeout(() => resolve("timed_out"), disposeTimeoutMs);
			}),
		]);
		clearTimeout(disposeTimer);
		const extensionDisposalTimedOut = disposeOutcome === "timed_out";
		if (extensionDisposalTimedOut) {
			shutdownFailed = true;
			disposeAbortController.abort(new Error("daemon extension disposal deadline exceeded"));
			log("error", `extension dispose deadline exceeded after ${disposeTimeoutMs}ms; forcing process teardown`);
			// The aggregate observes every late rejection. The foreground daemon exits
			// immediately after runVoltDaemon resolves, terminating stuck native work.
			void extensionDisposal;
		}
		await auditLogger
			.log({
				type: "daemon_shutdown",
				success: !shutdownFailed,
				details: { reason, extensionDisposalTimedOut },
			})
			.catch(() => {});
		await workspaceSessions.close().catch(() => {});
		await controlServer?.close().catch(() => {});
		removeOwnedPidfile();
		releaseDaemonLock();
		shutdownPhase = "complete";
		log("info", "shutdown complete");
		resolveExit?.(0);
	};

	const requestShutdown = (reason: VoltdShutdownReason) => {
		void shutdown(reason);
	};

	const toClientStatuses = (): ControlClientStatus[] => state.state.clients.map(createControlClientStatus);
	const toRevokedClientStatuses = (): ControlRevokedClientStatus[] =>
		state.state.revokedClients.map((client) => ({
			clientNodeId: client.nodeId,
			...(client.label === undefined ? {} : { label: client.label }),
			pairedAtMs: client.pairedAt,
			lastSeenAtMs: client.lastSeenAt,
			revokedAtMs: client.revokedAt,
			rpcGrant: parseIrohRemoteRpcGrant(client.rpcGrant, "revoked client rpcGrant"),
			...(client.rePairApprovedAt === undefined ? {} : { rePairApprovedAtMs: client.rePairApprovedAt }),
		}));

	// Worktree control fallback (no iroh extension running / request not handled
	// there): records via the shared state manager, no runtime awareness.
	let fallbackWorktreeManager: WorktreeManager | undefined;
	const getFallbackWorktreeManager = (): WorktreeManager => {
		fallbackWorktreeManager ??= new WorktreeManager({
			agentDir,
			stateManager,
			auditLogger,
			flushState: () => state.flush(),
			getRegenerableIgnoredPatterns: () => resolveWorktreeCleanupPolicy(state.state.settings).regenerableIgnored,
		});
		return fallbackWorktreeManager;
	};

	const handleRequest = async (connection: ControlConnection, request: ControlRequest): Promise<void> => {
		switch (request.type) {
			case "worker_host_request":
			case "worker_ready":
			case "worker_trust_preflighted":
			case "worker_open_failed":
			case "worker_activity":
			case "worker_hosts":
			case "worker_released":
			case "worker_stop_result":
			case "worker_close_result":
			case "worker_exit":
				connection.send(await workers.handleWorkerRequest(connection.connectionId, request));
				return;
			case "conversation_open":
				connection.send(await tuiConversations.open(connection, request));
				return;
			case "project_trust_preflight":
				connection.send(await tuiConversations.preflight(connection, request));
				return;
			case "conversation_host_response":
				connection.send(tuiConversations.answer(connection, request));
				return;
		}
		for (const extension of extensionInstances) {
			if (await extension.handleRequest?.(connection, request)) {
				return;
			}
		}
		if (isWorktreeControlRequest(request)) {
			await handleWorktreeControlRequest(connection, request, {
				manager: getFallbackWorktreeManager(),
				stateManager,
			});
			return;
		}
		switch (request.type) {
			case "status": {
				const workspaces: ControlWorkspaceStatus[] = state.state.workspaces.map((workspace) => ({
					name: workspace.name,
					path: workspace.path,
					...(workspace.localOnly === true ? { localOnly: true as const } : {}),
					...(workspace.toolsBlocked === true ? { toolsBlocked: true as const } : {}),
				}));
				let phoneConnections = 0;
				let relayCredential: ControlRelayCredentialStatus | undefined;
				let relayEnvironment: ControlRelayEnvironmentStatus | undefined;
				let remoteTransport: RemoteTransportHealth = {
					state: "unavailable",
					reasonCode: "extension_missing",
					message: REMOTE_TRANSPORT_REASON_MESSAGES.extension_missing,
				};
				for (const extension of extensionInstances) {
					const extras = extension.statusExtras?.();
					phoneConnections += extras?.phoneConnections ?? 0;
					relayCredential = extras?.relayCredential ?? relayCredential;
					relayEnvironment = extras?.relayEnvironment ?? relayEnvironment;
					if (extras?.remoteTransport) {
						remoteTransport = extras.remoteTransport;
					}
				}
				connection.send({
					type: "status_result",
					id: request.id,
					version: VERSION,
					protocolVersion: PROTOCOL_VERSION,
					pid: process.pid,
					startedAtMs,
					environment: environmentStatus,
					phoneConnections,
					remoteTransport,
					...(relayCredential === undefined ? {} : { relayCredential }),
					...(relayEnvironment === undefined ? {} : { relayEnvironment }),
					workspaces,
					clients: toClientStatuses(),
					revokedClients: toRevokedClientStatuses(),
					remotePolicy: {
						...remoteToolPolicy,
						detachedRuntimeTtlMs: state.state.settings.detachedRuntimeTtlMs,
					},
					keepAwake: keepAwake.status,
					workers: workers.list(request.sessionId),
				});
				return;
			}
			case "shutdown": {
				connection.send({ type: "ok", id: request.id });
				requestShutdown("cli");
				return;
			}
			case "clients_list": {
				connection.send({ type: "clients_result", id: request.id, clients: toClientStatuses() });
				return;
			}
			case "workspace_register": {
				let workspacePath: string;
				try {
					const stats = await stat(request.path);
					if (!stats.isDirectory()) {
						throw new Error(`Workspace path is not a directory: ${request.path}`);
					}
					workspacePath = await realpath(request.path);
				} catch (error) {
					connection.send({
						type: "error",
						id: request.id,
						code: "invalid_workspace",
						message: error instanceof Error ? error.message : String(error),
					});
					return;
				}
				const generationOf = () =>
					state.getHostState().workspaceGenerations.find((record) => record.workspaceName === request.name)
						?.generation;
				const previousGeneration = generationOf();
				// An explicit registration shares the workspace, a local-only one included (D17).
				try {
					await stateManager.upsertWorkspace({ name: request.name, path: workspacePath }, "shared");
				} catch (error) {
					if (!(error instanceof IrohRemoteWorkspaceNameTakenError)) throw error;
					connection.send({ type: "error", id: request.id, code: error.code, message: error.message });
					return;
				}
				// A replace fences the old authority: its workers retire before the replace is reported (W4).
				if (previousGeneration !== undefined && generationOf() !== previousGeneration) {
					await workers.fenceWorkspace(request.name);
				}
				await auditLogger
					.log({
						type: "workspace_registered",
						workspace: request.name,
						success: true,
						details: { path: workspacePath, source: "control" },
					})
					.catch(() => {});
				connection.send({ type: "ok", id: request.id });
				return;
			}
			case "workspace_unregister": {
				// State-only fallback (no Iroh extension running).
				let removedWorkspace: Awaited<ReturnType<IrohRemoteHostStateManager["unregisterWorkspace"]>>;
				try {
					removedWorkspace = await stateManager.unregisterWorkspace(request.name);
				} catch (error) {
					if (!isIrohRemoteWorkspaceHasWorktreesError(error)) {
						throw error;
					}
					await auditLogger
						.log({
							type: "workspace_unregistered",
							workspace: request.name,
							success: false,
							error: IROH_REMOTE_WORKSPACE_HAS_WORKTREES_ERROR,
							details: {
								source: "state_only_fallback",
								worktreeCount: error.worktreeIds.length,
								worktreeIds: error.worktreeIds,
							},
						})
						.catch(() => {});
					connection.send({
						type: "error",
						id: request.id,
						code: IROH_REMOTE_WORKSPACE_HAS_WORKTREES_ERROR,
						message: error.message,
					});
					return;
				}
				if (!removedWorkspace) {
					connection.send({
						type: "error",
						id: request.id,
						code: "not_found",
						message: `No registered workspace named ${request.name}`,
					});
					return;
				}
				await auditLogger
					.log({
						type: "workspace_unregistered",
						workspace: request.name,
						success: true,
						details: { source: "state_only_fallback" },
					})
					.catch(() => {});
				connection.send({ type: "ok", id: request.id });
				return;
			}
			case "client_access_update": {
				const access =
					request.access !== undefined
						? createIrohRemotePresetAccess(request.access)
						: createIrohRemoteExplicitAccess(
								request.allowedTools ?? [],
								parseIrohRemoteRpcCapabilities(request.rpcCapabilities),
							);
				const updated = await stateManager.updateClientAccess(
					request.clientNodeId,
					request.expectedRevision,
					access,
				);
				if (!updated.ok) {
					connection.send({
						type: "error",
						id: request.id,
						code: updated.reason,
						message:
							updated.reason === "revision_conflict"
								? `RPC grant revision conflict (current ${updated.currentRevision ?? "unknown"})`
								: updated.reason === "revision_exhausted"
									? "RPC grant revision is exhausted; revoke and re-pair the client"
									: "client not found",
					});
					return;
				}
				await state.flush();
				await auditLogger
					.log({
						type: "client_access_updated",
						clientNodeId: request.clientNodeId,
						success: true,
						details: {
							expectedRevision: request.expectedRevision,
							revision: updated.client.rpcGrant.revision,
							allowedTools: normalizeIrohRemoteAllowTools(updated.client.allowedTools),
							usesDefaultTools: updated.client.allowedTools === undefined,
							rpcCapabilities: updated.client.rpcGrant.capabilities,
						},
					})
					.catch(() => {});
				connection.send({
					type: "client_access_updated",
					id: request.id,
					client: createControlClientStatus(updated.client),
				});
				return;
			}
			case "client_revoke": {
				// State-only fallback (no Iroh extension running).
				const result = await stateManager.revokeClient(request.clientNodeId);
				await auditLogger
					.log({
						type: "client_revoked",
						clientNodeId: request.clientNodeId,
						success: result.revoked,
						error: result.revoked ? undefined : "client not found",
					})
					.catch(() => {});
				if (!result.revoked) {
					connection.send({ type: "error", id: request.id, code: "not_found", message: "client not found" });
					return;
				}
				if ((result.client?.pushTargets?.length ?? 0) > 0) {
					const summary = await revokeIrohRemoteClientPushTargets(result.client, fallbackPushRelayClient);
					const complete = summary.failed === 0 && summary.skipped === 0;
					if (!complete) {
						log("warn", "remote push-target cleanup incomplete after fallback client revoke", { ...summary });
					}
					await auditLogger
						.log({
							type: "push_targets_revoked",
							clientNodeId: request.clientNodeId,
							success: complete,
							error: complete
								? undefined
								: "remote push-target cleanup incomplete; relay TTL remains the lifetime bound",
							details: { ...summary, remainingLifetimeBound: "relay_target_ttl", source: "state_only_fallback" },
						})
						.catch(() => {});
				}
				connection.send({ type: "ok", id: request.id });
				return;
			}
			case "theme_set": {
				try {
					applyTheme(request.theme, "truecolor");
				} catch {
					connection.send({
						type: "error",
						id: request.id,
						code: "invalid_theme",
						message: `unknown theme: ${request.theme}`,
					});
					return;
				}
				notifyThemeChange();
				state.updateSettings({ themeName: request.theme });
				connection.send({ type: "ok", id: request.id });
				return;
			}
			case "keep_awake_set": {
				const status = keepAwake.setEnabled(request.enabled);
				state.updateSettings({ keepAwakeEnabled: request.enabled });
				connection.send({ type: "keep_awake_result", id: request.id, keepAwake: status });
				return;
			}
			case "client_approve_repair": {
				const result = await stateManager.approveClientRePair(request.clientNodeId);
				await auditLogger
					.log({
						type: "client_repair_approved",
						clientNodeId: request.clientNodeId,
						success: result.approved,
						error: result.approved ? undefined : "revoked client not found",
					})
					.catch(() => {});
				if (!result.approved) {
					connection.send({
						type: "error",
						id: request.id,
						code: "not_found",
						message: "revoked client not found",
					});
					return;
				}
				await state.flush();
				connection.send({ type: "ok", id: request.id });
				return;
			}
			default:
				connection.send({
					type: "error",
					id: request.id,
					code: "unsupported",
					message: `unsupported control request: ${request.type}`,
				});
				return;
		}
	};

	const bindControlServer = () =>
		startControlServer({
			socketPath: paths.socketPath,
			version: VERSION,
			authToken: pidfileToken,
			restrictPipeAccess: config.restrictPipeAccess,
			handlers: {
				onRequest: handleRequest,
				isShuttingDown: () => shutdownPhase !== "running",
				workerAdmission: {
					admitWorker: (hello, binding, connection) =>
						workers.admitWorker(hello, binding, connection.connectionId),
				},
				relayAdmission: {
					admitRelay(hello, binding, socket, bufferedRemainder) {
						if (
							tuiConversations.admitRelay(hello.relayId, hello.relayProof, binding, socket, bufferedRemainder)
						) {
							return true;
						}
						for (const extension of extensionInstances) {
							if (extension.admitRelay?.(hello.relayId, hello.relayProof, binding, socket, bufferedRemainder)) {
								return true;
							}
						}
						return false;
					},
				},
				onConnectionClosed(connection) {
					if (connection.client === "worker") workers.onConnectionClosed(connection.connectionId);
					else tuiConversations.connectionClosed(connection.connectionId);
					for (const extension of extensionInstances) {
						extension.onConnectionClosed?.(connection);
					}
				},
				log(level, message) {
					logger.log(level === "info" ? "info" : level, "control", message);
				},
			},
		});

	// All daemon instances sharing an agent directory are serialized before bind;
	// the socket bind remains a final guard against external listeners.
	try {
		controlServer = await bindControlServer();
	} catch (error) {
		if (isErrnoException(error) && error.code === "EADDRINUSE") {
			const deadline = Date.now() + DAEMON_BIND_WAIT_TIMEOUT_MS;
			const pidfile = readPidfile(paths.pidfilePath);
			const probeOptions = {
				version: VERSION,
				...(pidfile?.socketPath === paths.socketPath ? { authToken: pidfile.token } : {}),
			};
			let socketProbe = await probeControlSocket(paths.socketPath, probeOptions);
			let loggedShutdownWait = false;
			while (
				socketProbe.kind === "live-rejected" &&
				socketProbe.reason === "shutting_down" &&
				Date.now() < deadline
			) {
				if (!loggedShutdownWait) {
					loggedShutdownWait = true;
					log("info", "another daemon is shutting down; waiting for socket release");
				}
				await sleep(DAEMON_BIND_WAIT_POLL_MS);
				socketProbe = await probeControlSocket(paths.socketPath, { ...probeOptions, timeoutMs: 500 });
			}
			if (socketProbe.kind === "healthy") {
				log("info", `another daemon is healthy (pid ${socketProbe.status.pid}); exiting`);
				return finishBeforeServing(VOLTD_EXIT_ALREADY_RUNNING);
			}
			if (socketProbe.kind === "live-rejected" && socketProbe.reason === "protocol_mismatch") {
				log(
					"error",
					`another daemon is running with protocol ${socketProbe.protocolVersion ?? "unknown"}; not removing its socket`,
				);
				return finishBeforeServing(VOLTD_EXIT_INCOMPATIBLE_RUNNING);
			}
			if (pidfile && (await verifyPidfileProcess(pidfile)) === "match") {
				log("error", `pidfile still verifies live daemon pid ${pidfile.pid}; not removing socket`);
				return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
			}
			const canRegenerateWindowsPipe =
				process.platform === "win32" && usingDefaultSocketPath && isWindowsNamedPipePath(paths.socketPath);
			const canUnlinkSocketPath = !isWindowsNamedPipePath(paths.socketPath);
			const retryBind = async (message: string): Promise<boolean> => {
				log("warn", message);
				if (canRegenerateWindowsPipe) {
					selectedSocketPath = createDaemonControlSocketPath(agentDir);
					paths = resolvePaths();
					ensureDaemonDirs(paths);
				} else if (canUnlinkSocketPath) {
					rmSync(paths.socketPath, { force: true });
				} else {
					log("error", "control pipe is occupied and cannot be unlinked; not retrying bind");
					return false;
				}
				try {
					controlServer = await bindControlServer();
					return true;
				} catch (retryError) {
					log(
						"error",
						`bind retry failed: ${retryError instanceof Error ? retryError.message : String(retryError)}`,
					);
					return false;
				}
			};
			// A denied connect proves a listener exists, like a refusal or a silent one.
			if (
				socketProbe.kind === "live-rejected" ||
				socketProbe.kind === "unresponsive" ||
				socketProbe.kind === "denied"
			) {
				if (
					!canRegenerateWindowsPipe ||
					(socketProbe.kind === "live-rejected" && socketProbe.reason === "shutting_down")
				) {
					log("error", "control socket is owned by a live daemon that is not healthy; not removing it");
					return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
				}
				if (
					!(await retryBind(
						"control pipe is occupied by a non-Volt listener; choosing a fresh pipe name and retrying bind once",
					))
				) {
					return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
				}
			} else if (
				!(await retryBind(
					canRegenerateWindowsPipe
						? "stale or pre-created control pipe detected; choosing a fresh pipe name and retrying bind once"
						: "stale socket detected; unlinking and retrying bind once",
				))
			) {
				return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
			}
		} else {
			log("error", `bind failed: ${error instanceof Error ? error.message : String(error)}`);
			return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
		}
	}
	if (!controlServer) {
		log("error", "bind failed: control server was not created");
		return finishBeforeServing(VOLTD_EXIT_BIND_FAILED);
	}

	// Pidfile is discovery metadata; liveness truth is the authenticated socket probe.
	writeFileSync(
		paths.pidfilePath,
		`${JSON.stringify({ pid: process.pid, version: VERSION, startedAtMs, socketPath: paths.socketPath, token: pidfileToken } satisfies PidfileContents)}\n`,
		{ mode: 0o600 },
	);

	// Background PR status refresh starts only once this daemon is committed to serving:
	// earlier bind-failure exits return without closing `changes`.
	changes.start();

	// Broadcast every successful theme change (control theme_set, or an extension
	// calling ctx.ui.setTheme inside a daemon-owned runtime) to all control
	// clients as a resolved-token snapshot, and let service extensions push it
	// onward (e.g. host_theme_tokens frames to capable phones, §9.5).
	onThemeChange(() => {
		controlServer?.broadcast({
			type: "theme_snapshot",
			themeName: getCurrentThemeName() ?? "dark",
			tokens: getResolvedThemeColors(),
		});
		for (const extension of extensionInstances) {
			extension.onThemeChanged?.();
		}
	});

	const services: VoltdRuntimeServices = {
		agentDir,
		paths,
		logger,
		state,
		stateManager,
		get lanDiscoveryActive() {
			return lanDiscoveryEnabled && paired;
		},
		remoteToolPolicy,
		changes,
		auditLogger,
		controlServer,
		workers,
		...(extensionInventory === undefined ? {} : { extensionInventory }),
		workspaceSessions,
		keepAwake,
		webSearchKey,
		requestShutdown,
	};
	for (const extension of extensions) {
		extensionInstances.push(extension(services));
	}

	// Re-apply the persisted keep-awake assertion now that extensions exist, so
	// their onKeepAwakeChanged hooks observe the startup transition.
	if (state.state.settings.keepAwakeEnabled === true) {
		keepAwake.setEnabled(true);
	}

	const processLifecycle = config.processLifecycle ?? defaultProcessLifecycle;
	const onSignal = () => {
		if (shutdownPhase !== "running") {
			log("warn", `shutdown signal received during ${shutdownPhase}; forcing process exit`);
			processLifecycle.forceExit(1);
			return;
		}
		requestShutdown("signal");
	};
	processLifecycle.addShutdownSignalHandler(onSignal);

	await auditLogger
		.log({
			type: "daemon_started",
			success: true,
			details: { version: VERSION },
		})
		.catch(() => {});
	log("info", `voltd ${VERSION} listening`, { socketPath: paths.socketPath, pid: process.pid });

	// D8: a daemon nothing needs (no workers, no control clients, no paired devices) exits after the grace period.
	let idleTimer: ReturnType<typeof setInterval> | undefined;
	const idleExitMs = config.idleExitMs;
	if (idleExitMs !== undefined) {
		let idleSince: number | undefined;
		const sampleIdle = (): void => {
			const needed =
				shutdownPhase !== "running" ||
				workers.list().length > 0 ||
				state.state.clients.length > 0 ||
				(controlServer?.connections().length ?? 0) > 0;
			if (needed) {
				idleSince = undefined;
				return;
			}
			idleSince ??= clock.now();
			if (clock.now() - idleSince < idleExitMs) return;
			log("info", `nothing has needed the daemon for ${Math.round(idleExitMs / 1000)}s; exiting`);
			requestShutdown("idle");
		};
		idleTimer = setInterval(sampleIdle, Math.min(DAEMON_IDLE_SAMPLE_MS, Math.max(1, Math.floor(idleExitMs / 4))));
		idleTimer.unref?.();
		sampleIdle();
	}

	// Session scratch directories no live session leases, unused longer than `scratch.retentionDays`. Measured by the
	// wall clock, as the directories' modification times are, not by `clock`.
	let scratchSweep: Promise<void> | undefined;
	const sweepScratch = (): void => {
		if (scratchSweep || shutdownPhase !== "running") return;
		scratchSweep = (async () => {
			// Read afresh: `scratch` settings may have changed since startup.
			const scratchSettings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
			const root = scratchSettings.getScratchRoot();
			const removed = await sweepScratchDirectories({
				...(root === undefined ? {} : { root }),
				retentionDays: scratchSettings.getScratchRetentionDays(),
			});
			if (removed.length > 0) log("info", `removed ${removed.length} unused session scratch directories`);
		})()
			.catch((error: unknown) => {
				log("warn", `session scratch sweep failed: ${error instanceof Error ? error.message : String(error)}`);
			})
			.finally(() => {
				scratchSweep = undefined;
			});
	};
	const scratchSweepTimer = setInterval(sweepScratch, SCRATCH_SWEEP_INTERVAL_MS);
	scratchSweepTimer.unref?.();
	sweepScratch();

	const code = await exitPromise;
	clearInterval(idleTimer);
	clearInterval(scratchSweepTimer);
	await scratchSweep;
	processLifecycle.removeShutdownSignalHandler(onSignal);
	return code;
}

/** The names of a tool list setting, trimmed, without empties or duplicates; undefined unless it is an array of strings. */
function parseToolNames(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || !value.every((tool): tool is string => typeof tool === "string")) return undefined;
	return Array.from(new Set(value.map((tool) => tool.trim()).filter((tool) => tool.length > 0)));
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}
