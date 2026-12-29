/**
 * One temporary profile, registered workspace and real control socket per test.
 * Tests of the client contract can run against either daemon. Tests that steer
 * the TypeScript runtime directly keep its in-process daemon and workers by
 * default. Both in-process and spawned workers use this test's faux provider.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createFauxProvider, type FauxProvider } from "@hansjm10/volt-ai";
import { ExtensionPermissionStore, extensionFingerprint } from "../../src/core/extensions/permissions.ts";
import type { IrohRemoteAuditEvent } from "../../src/core/remote/iroh/audit.ts";
import { getDefaultSessionDir, SessionManager, type SessionReference } from "../../src/core/session-manager.ts";
import { createDaemonClient, type DaemonClient } from "../../src/daemon/control-client.ts";
import type { ControlEvent, ControlResponse, WorkerSpawnSpec } from "../../src/daemon/control-protocol.ts";
import { runVoltDaemon, type VoltdRuntimeServices, type VoltdServiceExtension } from "../../src/daemon/main.ts";
import { getDaemonPaths } from "../../src/daemon/paths.ts";
import { probeDaemon } from "../../src/daemon/spawn.ts";
import { createEmptyVoltdState } from "../../src/daemon/state.ts";
import type { WorkerLauncher } from "../../src/daemon/worker-launcher.ts";
import type {
	LiveWorker,
	WorkerClientKind,
	WorkerOpenOutcome,
	WorkerRegistry,
} from "../../src/daemon/worker-registry.ts";
import { manifest as fauxManifest, offerFauxProvider, serveFauxProvider } from "../fixtures/faux-provider-extension.ts";
import { InProcessWorkerLauncher } from "./in-process-worker-launcher.ts";

const FAUX_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../fixtures/faux-provider-extension.ts", import.meta.url)),
);

export type DaemonImplementation = "typescript" | "rust";

/** Use with it.each or describe.each in suites that exercise only the client contract. */
export function daemonImplementations(): DaemonImplementation[] {
	const target = process.env.VOLT_TEST_DAEMON_IMPL ?? "typescript";
	if (target === "both") return ["typescript", "rust"];
	if (target === "typescript" || target === "rust") return [target];
	throw new Error(`Invalid VOLT_TEST_DAEMON_IMPL=${target}; expected typescript, rust or both`);
}

interface ClientHarnessOptions {
	/** The state's `detachedRuntimeTtlMs`; the daemon's default otherwise. */
	readonly detachedRuntimeTtlMs?: number;
	/**
	 * Single-file extensions (absolute paths) the workers' conversations load beside the faux provider. The test
	 * acknowledges the permissions one declares in `agentDir`, before the first open.
	 */
	readonly workerExtensions?: readonly string[];
	/** The global settings' `remote`, which the daemon reads when it starts, settings it no longer has included; none otherwise. */
	readonly remote?: object;
}

export interface DaemonHarnessOptions extends ClientHarnessOptions {
	readonly implementation?: "typescript";
	readonly restartable?: never;
	/** Daemon service extensions beside the control plane, such as the Iroh service. */
	readonly extensions?: readonly VoltdServiceExtension[];
	/** How workers start; in this process by default. */
	readonly workerLauncher?: WorkerLauncher;
}

interface TargetedHarnessOptions extends ClientHarnessOptions {
	readonly implementation: DaemonImplementation;
	/** Enable the Rust daemon's relay-disabled, loopback-only Iroh endpoint. */
	readonly loopbackIroh?: boolean;
	/** Run even the TypeScript daemon in its own process, with real workers. */
	readonly restartable?: boolean;
	readonly extensions?: never;
	readonly workerLauncher?: never;
}

/** What a harness phone worker opens beside its stored session. */
export type HarnessSpawn = Partial<
	Omit<Extract<WorkerSpawnSpec, { origin: "phone" }>, "workerId" | "session" | "workspace" | "origin">
>;

export interface DaemonClientHarness {
	/** The Rust loopback endpoint binds independently of local control readiness. */
	readonly loopbackIroh: boolean;
	readonly agentDir: string;
	readonly workspaceName: string;
	readonly workspacePath: string;
	/** Use for conversation_open spawn.env. Process workers receive only the client's environment. */
	readonly workerEnv: Record<string, string>;
	readonly faux: FauxProvider;
	/** A CLI control connection to the daemon. */
	readonly control: DaemonClient;
	/** A stored, empty session in the workspace. */
	createSession(): Promise<SessionReference>;
	status(): Promise<Extract<ControlResponse, { type: "status_result" }>>;
	/** Another control connection of `client` kind, closed with the harness; `onEvent` hears its events. */
	connect(client: "tui" | "cli", options?: { onEvent?: (event: ControlEvent) => void }): Promise<DaemonClient>;
	/** The daemon's audit log so far. */
	audit(): IrohRemoteAuditEvent[];
	/** Shut the daemon down; resolves with its exit code. */
	shutdown(): Promise<number>;
	/** Shut the daemon down and remove its directory. */
	dispose(): Promise<void>;
}

export interface RestartableDaemonHarness extends DaemonClientHarness {
	/** Replace the daemon, not its profile. Old clients close; use control or connect again after restart. */
	restart(mode: "clean" | "crash"): Promise<void>;
}

/** Like DaemonConnector without a UI, dismiss startup questions rather than leaving the open pending. */
export async function connectHeadlessTui(harness: DaemonClientHarness): Promise<DaemonClient> {
	const tui = await harness.connect("tui", {
		onEvent(event) {
			if (event.type === "conversation_host_request") {
				void tui.request({ type: "conversation_host_response", requestId: event.requestId }).catch(() => undefined);
			}
		},
	});
	return tui;
}

/** Only tests running the daemon in this process have access to its internals. */
export interface DaemonHarness extends DaemonClientHarness {
	readonly services: VoltdRuntimeServices;
	readonly workers: WorkerRegistry;
	/** The workspace's current authority generation. */
	generation(): number;
	/**
	 * Open `ref` in a worker as a phone's open does: resolves with the live
	 * worker hosting it, through a spawn or a route into a compatible worker
	 * (the same `spawn` options) when none does. With `attach`, a client of
	 * that kind attaches with the lookup until `release`; without, the
	 * conversation is left detached.
	 */
	openWorker(
		ref: SessionReference,
		options?: { spawn?: HarnessSpawn; attach?: WorkerClientKind },
	): Promise<{ worker: LiveWorker; outcome: WorkerOpenOutcome; release: () => void }>;
}

function withRuntime(harness: DaemonClientHarness, runtime: VoltdRuntimeServices): DaemonHarness {
	const { workspaceName, workspacePath } = harness;
	const generation = (): number => {
		const record = runtime.state
			.getHostState()
			.workspaceGenerations.find((candidate) => candidate.workspaceName === workspaceName);
		if (record === undefined) throw new Error("The harness workspace has no generation");
		return record.generation;
	};
	return {
		...harness,
		services: runtime,
		workers: runtime.workers,
		generation,
		openWorker(ref, openOptions = {}) {
			const kind = openOptions.attach;
			const current = generation();
			const spawn = {
				origin: "phone" as const,
				workspace: { name: workspaceName, path: workspacePath, generation: current },
				session: ref,
				cwd: workspacePath,
				root: workspacePath,
				projectCwd: workspacePath,
				toolPolicy: { tools: ["read"], allowUnlistedExtensionTools: false },
				projectTrusted: false,
				...openOptions.spawn,
			};
			return runtime.workers.open(
				{ workspaceName, workspaceGeneration: current, sessionId: ref.sessionId },
				{
					compatibility: spawn,
					prepare: async () => spawn,
					attach: (worker, outcome) => ({
						worker,
						outcome,
						release: kind === undefined ? () => {} : worker.attach(kind),
					}),
				},
			);
		},
	};
}

function launchDaemonProcess(
	implementation: DaemonImplementation,
	agentDir: string,
	workerEnv: Record<string, string>,
): ChildProcess {
	const options = {
		cwd: agentDir,
		windowsHide: true,
		env: { ...workerEnv, VOLT_DAEMON_INHERIT_ENV: "1" },
	};
	if (implementation === "typescript") {
		const fixture = resolve(import.meta.dirname, "../fixtures/local-daemon.ts");
		return spawn(process.execPath, ["--experimental-strip-types", "--conditions=volt-source", fixture], {
			...options,
			stdio: ["ignore", "ignore", "inherit"],
			env: { ...options.env, VOLT_CODING_AGENT_DIR: agentDir },
		});
	}
	const executable = process.platform === "win32" ? "voltd.exe" : "voltd";
	const binary = process.env.VOLT_TEST_RUST_VOLTD
		? resolve(process.env.VOLT_TEST_RUST_VOLTD)
		: resolve(import.meta.dirname, "../../../daemon/target/debug", executable);
	if (!existsSync(binary)) {
		throw new Error(
			`Rust daemon not found at ${binary}. Run cargo build --locked in packages/daemon or set VOLT_TEST_RUST_VOLTD.`,
		);
	}
	const launcher = resolve(import.meta.dirname, "../../../../scripts/run-coding-agent-source.mjs");
	return spawn(binary, ["--agent-dir", agentDir, "--", process.execPath, launcher], {
		...options,
		stdio: ["ignore", "ignore", "inherit"],
	});
}

/** One daemon lifetime. Only the first launch registers the fixture workspace. */
async function startHarnessDaemon(
	options: DaemonHarnessOptions | TargetedHarnessOptions,
	agentDir: string,
	workerEnv: Record<string, string>,
	workspace?: { name: string; path: string },
) {
	let services: VoltdRuntimeServices | undefined;
	let child: ChildProcess | undefined;
	let exited: Promise<number> | undefined;
	let startupTimer: NodeJS.Timeout | undefined;
	const clients: DaemonClient[] = [];
	let stopped: Promise<number> | undefined;
	let crashing = false;
	const stop = (mode: "clean" | "crash" = "clean"): Promise<number> => {
		stopped ??= (async () => {
			// A failed launch or an unresponsive daemon must not leave a child behind.
			const timer = child && setTimeout(() => child?.kill("SIGKILL"), 15_000);
			try {
				const control = clients[0]; // The harness connects its CLI first.
				if (mode === "crash") {
					// Signal only the child we launched and authenticated, never a PID from disk or the wire.
					if (!child || !child.kill("SIGKILL")) throw new Error("Could not crash the harness daemon");
					crashing = true;
				} else if (control?.connectionState === "connected") {
					await control.request({ type: "shutdown" }).catch(() => undefined);
				} else {
					services?.requestShutdown("cli");
					child?.kill();
				}
				return (await exited) ?? 1;
			} finally {
				clearTimeout(timer);
				await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
			}
		})();
		return stopped;
	};

	try {
		if (options.implementation === "rust" || options.restartable) {
			const daemon = launchDaemonProcess(
				options.implementation,
				agentDir,
				options.implementation === "rust" && options.loopbackIroh
					? { ...workerEnv, VOLT_IROH_RELAY_MODE: "disabled" }
					: workerEnv,
			);
			child = daemon;
			exited = new Promise<number>((resolve, reject) => {
				daemon.once("error", reject);
				daemon.once("close", (code, signal) => {
					if (code !== null) resolve(code);
					else if (crashing && signal === "SIGKILL") resolve(1);
					else reject(new Error(`Harness daemon killed by ${signal}`));
				});
			});
		} else {
			const capture: VoltdServiceExtension = (runtime) => {
				services = runtime;
				return {};
			};
			exited = runVoltDaemon(
				{ agentDir, foreground: false, workerLauncher: options.workerLauncher ?? new InProcessWorkerLauncher() },
				[capture, ...(options.extensions ?? [])],
			);
		}
		// Bound the whole startup, including the first request: an open socket alone is not readiness.
		const { promise: failed, reject } = Promise.withResolvers<never>();
		exited.then((code) => reject(new Error(`The harness daemon exited during startup (code ${code})`)), reject);
		// A restart may have to wait for the previous daemon's workers to release the gate.
		startupTimer = setTimeout(
			() => reject(new Error("Timed out starting the harness daemon")),
			workspace ? 10_000 : 90_000,
		);
		let probe = await Promise.race([probeDaemon(agentDir, 500), failed]);
		while (!probe.healthy) {
			await delay(50);
			probe = await Promise.race([probeDaemon(agentDir, 500), failed]);
		}
		if (probe.pid !== (child?.pid ?? process.pid) || (!child && !services)) {
			throw new Error("The control endpoint does not belong to the harness daemon");
		}
		const connect: DaemonClientHarness["connect"] = async (client, connectOptions = {}) => {
			const connection = createDaemonClient({
				socketPath: probe.socketPath,
				client,
				version: "test",
				authToken: probe.authToken,
				reconnect: false,
				onEvent: connectOptions.onEvent,
			});
			clients.push(connection);
			await connection.connect();
			return connection;
		};
		const control = await Promise.race([connect("cli"), failed]);
		if (workspace) {
			const registered = await Promise.race([control.request({ type: "workspace_register", ...workspace }), failed]);
			if (registered.type !== "ok") throw new Error(`The harness workspace was not registered: ${registered.type}`);
		} else {
			const status = await Promise.race([control.request({ type: "status" }), failed]);
			if (status.type !== "status_result" || status.pid !== child?.pid) {
				throw new Error("Unexpected restarted daemon");
			}
		}
		return { services, control, connect, stop };
	} catch (error) {
		await stop().catch(() => undefined);
		throw error;
	} finally {
		clearTimeout(startupTimer);
	}
}

export function createDaemonHarness(
	options: TargetedHarnessOptions & { restartable: true },
): Promise<RestartableDaemonHarness>;
export function createDaemonHarness(options: TargetedHarnessOptions): Promise<DaemonClientHarness>;
export function createDaemonHarness(options?: DaemonHarnessOptions): Promise<DaemonHarness>;
export async function createDaemonHarness(
	options: DaemonHarnessOptions | TargetedHarnessOptions = {},
): Promise<DaemonClientHarness> {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-daemon-harness-")));
	const agentDir = join(root, "agent");
	const workspaceName = "ws";
	const workspacePath = join(root, workspaceName);
	const workerEnv: Record<string, string> = {
		HOME: agentDir,
		USERPROFILE: agentDir,
		TMPDIR: root,
		TMP: root,
		TEMP: root,
		VOLT_OFFLINE: "1",
	};
	if (process.env.PATH) workerEnv.PATH = process.env.PATH;
	// Node on Windows needs SystemRoot to initialize the OS random source.
	if (process.platform === "win32" && process.env.SystemRoot) workerEnv.SystemRoot = process.env.SystemRoot;
	// A provider name of its own, so harnesses alive together do not collide.
	const faux = createFauxProvider({ provider: `faux-${randomUUID().slice(0, 8)}` });
	const withdrawFaux = offerFauxProvider(faux);
	let stopServingFaux: (() => Promise<void>) | undefined;
	const removeProfile = async () => {
		withdrawFaux();
		try {
			await stopServingFaux?.();
		} finally {
			// Windows can briefly keep a stopped Git process's working directory busy.
			// Unlike rmSync, async rm retries EBUSY on directories.
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		}
	};

	try {
		mkdirSync(workspacePath);
		mkdirSync(agentDir, { mode: 0o700 });
		if (options.detachedRuntimeTtlMs !== undefined) {
			const paths = getDaemonPaths(agentDir);
			mkdirSync(paths.daemonDir, { recursive: true, mode: 0o700 });
			const state = createEmptyVoltdState();
			state.settings.detachedRuntimeTtlMs = options.detachedRuntimeTtlMs;
			writeFileSync(paths.statePath, JSON.stringify(state), { mode: 0o600 });
		}
		const model = faux.getModel();
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify({
				defaultProvider: model.provider,
				defaultModel: model.id,
				extensionPaths: [FAUX_EXTENSION_PATH, ...(options.workerExtensions ?? [])],
				...(options.remote === undefined ? {} : { remote: options.remote }),
			})}\n`,
		);
		new ExtensionPermissionStore(agentDir).acknowledge({
			id: fauxManifest.id,
			fingerprint: extensionFingerprint({ id: fauxManifest.id, path: FAUX_EXTENSION_PATH }),
			permissions: [...fauxManifest.permissions],
			version: "local",
		});
		stopServingFaux = await serveFauxProvider(faux, agentDir);

		let daemon = await startHarnessDaemon(options, agentDir, workerEnv, { name: workspaceName, path: workspacePath });
		let restarting: Promise<void> | undefined;
		let disposed: Promise<void> | undefined;
		const harness: DaemonClientHarness = {
			loopbackIroh: options.implementation === "rust" && options.loopbackIroh === true,
			agentDir,
			workspaceName,
			workspacePath,
			workerEnv,
			faux,
			get control() {
				return daemon.control;
			},
			connect: (client, connectOptions) => daemon.connect(client, connectOptions),
			async createSession() {
				const manager = await SessionManager.create(workspacePath, getDefaultSessionDir(agentDir));
				const ref = manager.getSessionRef();
				await manager.closePersistence();
				if (!ref) throw new Error("The harness session has no reference");
				return ref;
			},
			async status() {
				const status = await daemon.control.request({ type: "status" });
				if (status.type !== "status_result") throw new Error(`Unexpected ${status.type}`);
				return status;
			},
			audit() {
				const path = getDaemonPaths(agentDir).auditPath;
				if (!existsSync(path)) return [];
				return readFileSync(path, "utf8")
					.split("\n")
					.filter((line) => line.length > 0)
					.map((line) => JSON.parse(line) as IrohRemoteAuditEvent);
			},
			async shutdown() {
				await restarting;
				return daemon.stop();
			},
			dispose() {
				disposed ??= harness
					.shutdown()
					.then(() => undefined)
					.finally(removeProfile);
				return disposed;
			},
		};
		if (!options.restartable) return daemon.services ? withRuntime(harness, daemon.services) : harness;

		const restart: RestartableDaemonHarness["restart"] = async (mode) => {
			if (disposed || restarting) throw new Error("Harness is disposing or restarting");
			// Disposal must wait for the new child even when a test times out during startup.
			restarting = daemon.stop(mode).then(async (code) => {
				if (mode === "clean" && code !== 0) throw new Error(`Daemon shutdown failed (code ${code})`);
				if (mode === "crash" && code === 0) throw new Error("Daemon exited cleanly instead of crashing");
				daemon = await startHarnessDaemon(options, agentDir, workerEnv);
			});
			try {
				await restarting;
			} finally {
				restarting = undefined;
			}
		};
		return Object.assign(harness, { restart });
	} catch (error) {
		await removeProfile().catch(() => undefined);
		throw error;
	}
}
