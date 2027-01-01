import type { ConnectorDaemon } from "../../../client/conversation-connector.ts";
import { getAgentDir, VERSION } from "../../../config.ts";
import type { IrohRemoteAccessPresetName } from "../../../core/remote/iroh/access-grant.ts";
import { createDaemonClient, type DaemonClient } from "../../../daemon/control-client.ts";
import type {
	ControlClientStatus,
	ControlEvent,
	ControlKeepAwakeStatus,
	ControlResponse,
} from "../../../daemon/control-protocol.ts";
import { type DaemonProbeState, describeDaemonAccessDenied } from "../../../daemon/spawn.ts";
import {
	findRecoverableVoltdStateBackup,
	inspectVoltdStateFiles,
	recoverVoltdStateFromBackup,
	regenerateInvalidVoltdState,
} from "../../../daemon/state.ts";
import { registerWorkspace } from "../../../daemon/workspace-registration.ts";

export type RemoteStatus = Extract<ControlResponse, { type: "status_result" }>;
export type PairingProgress = Extract<ControlEvent, { type: "pairing_progress" }>;

export class RemoteControlRequestError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "RemoteControlRequestError";
		this.code = code;
	}
}

export type RemoteControlSnapshot =
	| {
			kind: "offline";
			state: DaemonProbeState;
			error?: string;
			invalidState?: { path: string; error: string };
	  }
	| { kind: "online"; status: RemoteStatus };

export interface RemotePairingHandle {
	requestId: string;
	dispose(): void;
}

export interface RemoteControlBackend {
	load(sessionId?: string): Promise<RemoteControlSnapshot>;
	startDaemon(): Promise<void>;
	regenerateState(): Promise<{ backupPath: string }>;
	findRecoveryBackup(): Promise<{ path: string; preservedIdentity: boolean } | undefined>;
	recoverStateBackup(path: string): Promise<{ preservedIdentity: boolean }>;
	registerCurrentWorkspace(path: string): Promise<{ name: string; path: string }>;
	unregisterWorkspace(name: string): Promise<void>;
	beginPairing(
		workspaceName: string,
		access: IrohRemoteAccessPresetName,
		onProgress: (event: PairingProgress) => void,
	): Promise<RemotePairingHandle>;
	resetRelayCredential(): Promise<void>;
	/** Ask the daemon to refresh expired or suspended relay access now. */
	checkRelayAccess(): Promise<void>;
	updateClientAccess(
		clientNodeId: string,
		expectedRevision: number,
		access: IrohRemoteAccessPresetName,
	): Promise<ControlClientStatus>;
	revokeClient(clientNodeId: string): Promise<void>;
	approveClientRepair(clientNodeId: string): Promise<void>;
	setKeepAwake(enabled: boolean): Promise<ControlKeepAwakeStatus>;
	subscribeEvents(handler: (event: ControlEvent) => void): () => void;
	close(): Promise<void>;
}

/**
 * A management-only client of the daemon the TUI's connector reaches its
 * conversations through: opening and closing /remote changes nothing about
 * the conversations its workers host.
 */
export function createRemoteControlBackend(
	daemon: ConnectorDaemon,
	agentDir: string = getAgentDir(),
): RemoteControlBackend {
	let client: DaemonClient | undefined;
	let connectPromise: Promise<DaemonClient> | undefined;
	let clientEpoch = 0;
	let closed = false;
	let suppressingShutdownEvent = false;
	const eventHandlers = new Set<(event: ControlEvent) => void>();
	const pendingPairingRequests = new Map<string, DaemonClient>();
	const pairingCancellations = new Map<string, Promise<void>>();

	const cancelPairing = (active: DaemonClient, requestId: string): Promise<void> => {
		const existing = pairingCancellations.get(requestId);
		if (existing) return existing;
		if (pendingPairingRequests.get(requestId) !== active) return Promise.resolve();
		const cancellation = (async () => {
			try {
				if (active.connectionState === "connected") {
					const response = await active.request({ type: "pair_cancel", requestId });
					// `not_found` simply means the ticket already expired or completed before cancel arrived.
					if (response.type === "error" && response.code !== "not_found") {
						throw new RemoteControlRequestError(response.code, response.message);
					}
				}
			} catch {
				// Current daemons also invalidate tickets when the owning control connection closes.
				if (client === active) {
					clientEpoch += 1;
					client = undefined;
					connectPromise = undefined;
				}
				await active.close().catch(() => {});
			} finally {
				pendingPairingRequests.delete(requestId);
				pairingCancellations.delete(requestId);
			}
		})();
		pairingCancellations.set(requestId, cancellation);
		return cancellation;
	};

	const teardownSocket = async (active: DaemonClient | undefined): Promise<void> => {
		if (!active) return;
		const cancellations: Promise<void>[] = [];
		for (const [requestId, owner] of pendingPairingRequests) {
			if (owner === active) {
				cancellations.push(cancelPairing(owner, requestId));
			}
		}
		if (cancellations.length > 0) await Promise.all(cancellations);
		await active.close().catch(() => {});
	};

	const closeClient = async (): Promise<void> => {
		clientEpoch += 1;
		const active = client;
		client = undefined;
		connectPromise = undefined;
		const cancellations: Promise<void>[] = [];
		for (const [requestId, owner] of pendingPairingRequests) {
			cancellations.push(cancelPairing(owner, requestId));
		}
		if (cancellations.length > 0) await Promise.all(cancellations);
		pendingPairingRequests.clear();
		pairingCancellations.clear();
		await active?.close().catch(() => {});
	};

	const connect = async (): Promise<DaemonClient> => {
		if (closed) throw new Error("Remote control backend is closed");
		if (client?.connectionState === "connected") return client;
		if (connectPromise) return connectPromise;

		// Capture and advance `clientEpoch` synchronously BEFORE any await so overlapping
		// `closeClient()` + `connect()` calls can never share an epoch or overwrite `client`.
		const epoch = ++clientEpoch;
		const stale = client;
		client = undefined;

		let attempt: Promise<DaemonClient> | undefined;
		attempt = (async () => {
			try {
				await teardownSocket(stale);
				if (closed || epoch !== clientEpoch) {
					throw new Error("Remote control connection superseded");
				}
				const probe = await daemon.probe(agentDir);
				if (closed || epoch !== clientEpoch) {
					throw new Error("Remote control connection superseded");
				}
				if (!probe.healthy) throw new Error(`voltd is ${probe.state}`);
				const connected = createDaemonClient({
					socketPath: probe.socketPath,
					authToken: probe.authToken,
					client: "cli",
					version: VERSION,
					reconnect: false,
					onEvent: (event) => {
						if (closed || client !== connected) return;
						if (event.type === "daemon_shutdown" && suppressingShutdownEvent) return;
						for (const handler of [...eventHandlers]) handler(event);
					},
				});
				try {
					await connected.connect();
					if (closed || epoch !== clientEpoch) {
						await connected.close().catch(() => {});
						throw new Error("Remote control connection superseded");
					}
					client = connected;
					return connected;
				} catch (error) {
					if (client === connected) client = undefined;
					await connected.close().catch(() => {});
					throw error;
				}
			} finally {
				if (connectPromise === attempt) connectPromise = undefined;
			}
		})();
		connectPromise = attempt;
		return attempt;
	};

	return {
		async load(sessionId) {
			if (closed) return { kind: "offline", state: "not-running" };
			const startEpoch = clientEpoch;
			let activeClient: DaemonClient | undefined;
			try {
				const probe = await daemon.probe(agentDir);
				if (closed) return { kind: "offline", state: "not-running" };
				if (!probe.healthy) {
					if (clientEpoch === startEpoch && client !== undefined) {
						await closeClient();
					}
					// Only offer state regeneration when no daemon process is running; a live daemon with
					// protocol-mismatch / access-denied / shutting-down owns its state.json.
					const invalidState = probe.state === "not-running" ? inspectVoltdStateFiles(agentDir) : undefined;
					const accessDeniedError =
						probe.state === "access-denied" ? describeDaemonAccessDenied(probe.pid, probe.socketPath) : undefined;
					const error = invalidState?.error ?? accessDeniedError;
					return {
						kind: "offline",
						state: probe.state,
						...(error === undefined ? {} : { error }),
						...(invalidState === undefined ? {} : { invalidState }),
					};
				}
				activeClient = await connect();
				const response = await activeClient.request({
					type: "status",
					...(sessionId === undefined ? {} : { sessionId }),
				});
				if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
				if (response.type !== "status_result") throw new Error(`unexpected ${response.type} response`);
				return { kind: "online", status: response };
			} catch (error) {
				if (activeClient !== undefined && client === activeClient) {
					await closeClient();
				}
				return {
					kind: "offline",
					state: "unresponsive",
					error: error instanceof Error ? error.message : String(error),
				};
			}
		},
		async startDaemon() {
			const result = await daemon.ensure(agentDir);
			if (!result.healthy) throw new Error(result.error ?? `voltd did not start (${result.state})`);
			await closeClient();
		},
		async regenerateState() {
			const probe = await daemon.probe(agentDir);
			if (probe.healthy || probe.state !== "not-running") {
				throw new Error(`voltd must be fully stopped before regenerating state (currently ${probe.state})`);
			}
			return regenerateInvalidVoltdState(agentDir);
		},
		async findRecoveryBackup() {
			return findRecoverableVoltdStateBackup(agentDir);
		},
		async recoverStateBackup(path) {
			const probe = await daemon.probe(agentDir);
			if (probe.healthy) {
				suppressingShutdownEvent = true;
				try {
					const response = await (await connect()).request({ type: "shutdown" });
					if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
					await closeClient();
					const exit = await daemon.waitForExit({
						agentDir,
						pid: probe.pid,
						socketPath: probe.socketPath,
					});
					if (exit !== "exited") throw new Error("voltd did not stop before state recovery");
				} finally {
					suppressingShutdownEvent = false;
				}
			} else if (probe.state !== "not-running") {
				throw new Error(`voltd must be stopped before state recovery (currently ${probe.state})`);
			}
			const recovered = await recoverVoltdStateFromBackup(agentDir, path);
			const restarted = await daemon.ensure(agentDir);
			if (!restarted.healthy) {
				throw new Error(restarted.error ?? `voltd did not restart (${restarted.state})`);
			}
			return { preservedIdentity: recovered.preservedIdentity };
		},
		registerCurrentWorkspace: (path) => registerWorkspace({ path, connect }),
		async unregisterWorkspace(name) {
			const response = await (await connect()).request({ type: "workspace_unregister", name });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async beginPairing(workspaceName, access, onProgress) {
			const queued: PairingProgress[] = [];
			let requestId: string | undefined;
			let terminal = false;
			const handler = (event: ControlEvent): void => {
				if (event.type !== "pairing_progress") return;
				if (requestId === undefined) {
					queued.push(event);
				} else if (event.requestId === requestId) {
					if (event.phase === "completed" || event.phase === "failed") {
						terminal = true;
						pendingPairingRequests.delete(requestId);
						eventHandlers.delete(handler);
					}
					onProgress(event);
				}
			};
			eventHandlers.add(handler);
			try {
				const activeClient = await connect();
				const response = await activeClient.request({ type: "pair_request", workspaceName, access });
				if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
				if (response.type !== "pair_started") throw new Error(`unexpected ${response.type} response`);
				const startedRequestId = response.requestId;
				if (closed || client !== activeClient) {
					eventHandlers.delete(handler);
					if (activeClient.connectionState === "connected") {
						await activeClient.request({ type: "pair_cancel", requestId: startedRequestId }).catch(() => {});
					}
					throw new Error("Remote control connection superseded");
				}
				requestId = startedRequestId;
				for (const event of queued) {
					if (event.requestId !== startedRequestId) continue;
					if (event.phase === "completed" || event.phase === "failed") terminal = true;
					onProgress(event);
				}
				if (terminal) {
					eventHandlers.delete(handler);
				} else {
					pendingPairingRequests.set(startedRequestId, activeClient);
				}
				return {
					requestId: startedRequestId,
					dispose: () => {
						eventHandlers.delete(handler);
						if (terminal) return;
						terminal = true;
						void cancelPairing(activeClient, startedRequestId);
					},
				};
			} catch (error) {
				eventHandlers.delete(handler);
				throw error;
			}
		},
		async resetRelayCredential() {
			const response = await (await connect()).request({ type: "relay_credential_revoke" });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async checkRelayAccess() {
			const response = await (await connect()).request({ type: "relay_credential_check" });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async updateClientAccess(clientNodeId, expectedRevision, access) {
			const response = await (await connect()).request({
				type: "client_access_update",
				clientNodeId,
				expectedRevision,
				access,
			});
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "client_access_updated") throw new Error(`unexpected ${response.type} response`);
			return response.client;
		},
		async revokeClient(clientNodeId) {
			const response = await (await connect()).request({ type: "client_revoke", clientNodeId });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async approveClientRepair(clientNodeId) {
			const response = await (await connect()).request({ type: "client_approve_repair", clientNodeId });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async setKeepAwake(enabled) {
			const response = await (await connect()).request({ type: "keep_awake_set", enabled });
			if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
			if (response.type !== "keep_awake_result") throw new Error(`unexpected ${response.type} response`);
			return response.keepAwake;
		},
		subscribeEvents(handler) {
			eventHandlers.add(handler);
			return () => {
				eventHandlers.delete(handler);
			};
		},
		async close() {
			closed = true;
			await closeClient();
		},
	};
}
