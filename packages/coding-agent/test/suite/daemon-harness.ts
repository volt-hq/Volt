/**
 * A daemon on a temporary agent directory, run in this process with its real
 * control socket (Phase 7 plan §7, "New harness"). Its conversation workers
 * run in this process too by default (`InProcessWorkerLauncher`), or as
 * processes (`ProcessWorkerLauncher`), and connect over that socket with role
 * `worker`; they load the faux provider extension fixture, which registers
 * this harness's faux provider (offered in this process, and served over a
 * local socket to worker processes), so no real provider is involved. One
 * workspace is registered.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

export interface DaemonHarnessOptions {
	/** Daemon service extensions beside the control plane, such as the Iroh service. */
	readonly extensions?: readonly VoltdServiceExtension[];
	/** How workers start; in this process by default. */
	readonly workerLauncher?: WorkerLauncher;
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

/** What a harness phone worker opens beside its stored session. */
export type HarnessSpawn = Partial<
	Omit<Extract<WorkerSpawnSpec, { origin: "phone" }>, "workerId" | "session" | "workspace" | "origin">
>;

export interface DaemonHarness {
	readonly agentDir: string;
	readonly workspaceName: string;
	readonly workspacePath: string;
	readonly faux: FauxProvider;
	/** A CLI control connection to the daemon. */
	readonly control: DaemonClient;
	readonly services: VoltdRuntimeServices;
	readonly workers: WorkerRegistry;
	/** The workspace's current authority generation. */
	generation(): number;
	/** A stored, empty session in the workspace. */
	createSession(): Promise<SessionReference>;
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

export async function createDaemonHarness(options: DaemonHarnessOptions = {}): Promise<DaemonHarness> {
	const root = mkdtempSync(join(tmpdir(), "volt-daemon-harness-"));
	const agentDir = join(root, "agent");
	const workspacePath = realpathSync.native(root);
	mkdirSync(join(workspacePath, "ws"), { recursive: true });
	const workspaceDir = join(workspacePath, "ws");
	mkdirSync(agentDir, { recursive: true });
	// A provider name of its own, so harnesses alive together do not collide.
	const faux = createFauxProvider({ provider: `faux-${randomUUID().slice(0, 8)}` });
	const withdrawFaux = offerFauxProvider(faux);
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
	const stopServingFaux = await serveFauxProvider(faux, agentDir);

	let services: VoltdRuntimeServices | undefined;
	const capture: VoltdServiceExtension = (runtime) => {
		services = runtime;
		return {};
	};
	const daemon = runVoltDaemon(
		{ agentDir, foreground: false, workerLauncher: options.workerLauncher ?? new InProcessWorkerLauncher() },
		[capture, ...(options.extensions ?? [])],
	);
	let probe = await probeDaemon(agentDir);
	for (let attempt = 0; !probe.healthy && attempt < 100; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 50));
		probe = await probeDaemon(agentDir);
	}
	if (!probe.healthy || !services) throw new Error("The harness daemon did not start");
	const runtime: VoltdRuntimeServices = services;
	if (options.detachedRuntimeTtlMs !== undefined) {
		runtime.state.updateSettings({ detachedRuntimeTtlMs: options.detachedRuntimeTtlMs });
	}
	const control = createDaemonClient({
		socketPath: probe.socketPath,
		client: "cli",
		version: "test",
		...(probe.authToken === undefined ? {} : { authToken: probe.authToken }),
		reconnect: false,
	});
	await control.connect();
	const clients: DaemonClient[] = [];
	const workspaceName = "ws";
	const registered = await control.request({ type: "workspace_register", name: workspaceName, path: workspaceDir });
	if (registered.type !== "ok") throw new Error(`The harness workspace was not registered: ${registered.type}`);

	const generation = (): number => {
		const record = runtime.state
			.getHostState()
			.workspaceGenerations.find((candidate) => candidate.workspaceName === workspaceName);
		if (record === undefined) throw new Error("The harness workspace has no generation");
		return record.generation;
	};
	let stopped: Promise<number> | undefined;
	let disposed: Promise<void> | undefined;
	const shutdown = (): Promise<number> => {
		stopped ??= (async () => {
			try {
				await control.request({ type: "shutdown" }).catch(() => undefined);
				return await daemon;
			} finally {
				await Promise.all([control, ...clients].map((client) => client.close().catch(() => undefined)));
			}
		})();
		return stopped;
	};

	return {
		agentDir,
		workspaceName,
		workspacePath: workspaceDir,
		faux,
		control,
		services: runtime,
		workers: runtime.workers,
		generation,
		async createSession() {
			const manager = await SessionManager.create(workspaceDir, getDefaultSessionDir(agentDir));
			const ref = manager.getSessionRef();
			await manager.closePersistence();
			if (!ref) throw new Error("The harness session has no reference");
			return ref;
		},
		openWorker(ref, openOptions = {}) {
			const kind = openOptions.attach;
			const current = generation();
			const spawn = {
				origin: "phone" as const,
				workspace: { name: workspaceName, path: workspaceDir, generation: current },
				session: ref,
				cwd: workspaceDir,
				root: workspaceDir,
				projectCwd: workspaceDir,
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
		async status() {
			const status = await control.request({ type: "status" });
			if (status.type !== "status_result") throw new Error(`Unexpected ${status.type}`);
			return status;
		},
		async connect(client, connectOptions = {}) {
			const connection = createDaemonClient({
				socketPath: probe.socketPath,
				client,
				version: "test",
				...(probe.authToken === undefined ? {} : { authToken: probe.authToken }),
				reconnect: false,
				...(connectOptions.onEvent === undefined ? {} : { onEvent: connectOptions.onEvent }),
			});
			clients.push(connection);
			await connection.connect();
			return connection;
		},
		audit() {
			const path = getDaemonPaths(agentDir).auditPath;
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.length > 0)
				.map((line) => JSON.parse(line) as IrohRemoteAuditEvent);
		},
		shutdown,
		dispose() {
			disposed ??= (async () => {
				try {
					await shutdown();
				} finally {
					withdrawFaux();
					await stopServingFaux();
					// Windows can briefly keep a stopped Git process's working directory busy.
					// Unlike rmSync, async rm retries EBUSY on directories.
					await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
				}
			})();
			return disposed;
		},
	};
}
