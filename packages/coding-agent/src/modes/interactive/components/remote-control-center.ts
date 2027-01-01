import { isAbsolute, relative, resolve } from "node:path";
import {
	buildInlineRow,
	type Component,
	concatRenderFrames,
	createRenderFrame,
	getCapabilities,
	getCellDimensions,
	getInlineButtons,
	getKeybindings,
	Image,
	type InlineButton,
	type InlineRowItem,
	LOADER_FRAMES,
	type MouseWheelEvent,
	onAnimationTick,
	type RenderFrame,
	sliceRenderFrame,
	translateRenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
	wrapInlineRows,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import type { ConnectorDaemon } from "../../../client/conversation-connector.ts";
import { getAgentDir, VERSION } from "../../../config.ts";
import {
	IROH_REMOTE_ACCESS_PRESET_NAMES,
	IROH_REMOTE_ACCESS_PRESETS,
	type IrohRemoteAccessPresetName,
	isIrohRemoteAccessPresetName,
} from "../../../core/remote/iroh/access-grant.ts";
import {
	createIrohRemoteTicketQrCode,
	encodeIrohRemoteTicketQrCodePng,
	formatIrohRemoteTicketQrCode,
	IROH_REMOTE_QR_QUIET_ZONE_MODULES,
	type IrohRemoteTicketQrCode,
} from "../../../core/remote/iroh/qr.ts";
import { getIrohRemotePairingVerificationDetails } from "../../../core/remote/iroh/ticket.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { createDaemonClient, type DaemonClient } from "../../../daemon/control-client.ts";
import {
	type ControlClientStatus,
	type ControlEvent,
	type ControlKeepAwakeStatus,
	type ControlRelayCredentialStatus,
	type ControlResponse,
	type ControlRevokedClientStatus,
	type ControlWorkspaceStatus,
	isRemoteTransportPairingAvailable,
} from "../../../daemon/control-protocol.ts";
import { formatRelayEnvironmentGuidance } from "../../../daemon/relay-access-status.ts";
import {
	describeBlockedWorkspace,
	describeLeftoverRemoteAllowTools,
	formatDeniedPhoneTools,
} from "../../../daemon/remote-tool-status.ts";
import type { DaemonProbeState } from "../../../daemon/spawn.ts";
import {
	findRecoverableVoltdStateBackup,
	inspectVoltdStateFiles,
	recoverVoltdStateFromBackup,
	regenerateInvalidVoltdState,
} from "../../../daemon/state.ts";
import { registerWorkspace } from "../../../daemon/workspace-registration.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { keyBracketButton, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";

type RemoteStatus = Extract<ControlResponse, { type: "status_result" }>;
type PairingProgress = Extract<ControlEvent, { type: "pairing_progress" }>;

const UNSAFE_TERMINAL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const WIDE_SPLIT_MIN_WIDTH = 100;
const RAIL_WIDTH = 34;
const PAIRING_QR_RESERVED_ROWS = 5;
const PAIRING_QR_MIN_MODULE_PIXELS = 2;
const PAIRING_QR_MAX_MODULE_PIXELS = 4;
const PAIRING_SIDE_DETAIL_MIN_WIDTH = 38;
const RELATIVE_TICK_MS = 1000;

/** A worker's attached clients, as `/remote` shows them. */
function formatWorkerClients(clients: { readonly local: number; readonly remote: number }): string {
	return `${clients.local} terminal${clients.local === 1 ? "" : "s"}, ${clients.remote} phone${clients.remote === 1 ? "" : "s"} attached`;
}

export class RemoteControlRequestError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "RemoteControlRequestError";
		this.code = code;
	}
}

interface PairingQrImageLayout {
	qrCode: IrohRemoteTicketQrCode;
	modulePixels: number;
	columns: number;
	rows: number;
	widthPx: number;
	heightPx: number;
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
	const eventHandlers = new Set<(event: ControlEvent) => void>();
	const pendingPairingRequestIds = new Set<string>();
	const pairingCancellations = new Map<string, Promise<void>>();

	const cancelPairing = (active: DaemonClient, requestId: string): Promise<void> => {
		const existing = pairingCancellations.get(requestId);
		if (existing) return existing;
		if (!pendingPairingRequestIds.has(requestId)) return Promise.resolve();
		const cancellation = (async () => {
			try {
				if (active.connectionState === "connected") {
					const response = await active.request({ type: "pair_cancel", requestId });
					if (response.type === "error") throw new Error(response.message);
				}
			} catch {
				// A current daemon also invalidates tickets when the owning control connection closes.
				await active.close().catch(() => {});
			} finally {
				pendingPairingRequestIds.delete(requestId);
				pairingCancellations.delete(requestId);
			}
		})();
		pairingCancellations.set(requestId, cancellation);
		return cancellation;
	};

	const closeClient = async (): Promise<void> => {
		const active = client;
		client = undefined;
		if (active) {
			await Promise.all([...pendingPairingRequestIds].map((requestId) => cancelPairing(active, requestId)));
		}
		pendingPairingRequestIds.clear();
		pairingCancellations.clear();
		await active?.close();
	};

	const connect = async (): Promise<DaemonClient> => {
		if (client?.connectionState === "connected") return client;
		await closeClient();
		const probe = await daemon.probe(agentDir);
		if (!probe.healthy) throw new Error(`voltd is ${probe.state}`);
		const connected = createDaemonClient({
			socketPath: probe.socketPath,
			authToken: probe.authToken,
			client: "cli",
			version: VERSION,
			reconnect: false,
			onEvent: (event) => {
				for (const handler of [...eventHandlers]) handler(event);
			},
		});
		client = connected;
		try {
			await connected.connect();
			return connected;
		} catch (error) {
			await closeClient();
			throw error;
		}
	};

	return {
		async load(sessionId) {
			const probe = await daemon.probe(agentDir);
			if (!probe.healthy) {
				const invalidState = inspectVoltdStateFiles(agentDir);
				return {
					kind: "offline",
					state: probe.state,
					...(invalidState === undefined ? {} : { error: invalidState.error, invalidState }),
				};
			}
			try {
				const response = await (await connect()).request({
					type: "status",
					...(sessionId === undefined ? {} : { sessionId }),
				});
				if (response.type === "error") throw new Error(response.message);
				if (response.type !== "status_result") throw new Error(`unexpected ${response.type} response`);
				return { kind: "online", status: response };
			} catch (error) {
				await closeClient();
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
				const response = await (await connect()).request({ type: "shutdown" });
				if (response.type === "error") throw new Error(response.message);
				await closeClient();
				const exit = await daemon.waitForExit({
					agentDir,
					pid: probe.pid,
					socketPath: probe.socketPath,
				});
				if (exit !== "exited") throw new Error("voltd did not stop before state recovery");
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
						pendingPairingRequestIds.delete(requestId);
					}
					onProgress(event);
				}
			};
			eventHandlers.add(handler);
			try {
				const response = await (await connect()).request({ type: "pair_request", workspaceName, access });
				if (response.type === "error") throw new RemoteControlRequestError(response.code, response.message);
				if (response.type !== "pair_started") throw new Error(`unexpected ${response.type} response`);
				const startedRequestId = response.requestId;
				requestId = startedRequestId;
				for (const event of queued) {
					if (event.requestId !== startedRequestId) continue;
					if (event.phase === "completed" || event.phase === "failed") terminal = true;
					onProgress(event);
				}
				if (!terminal) pendingPairingRequestIds.add(startedRequestId);
				return {
					requestId: startedRequestId,
					dispose: () => {
						eventHandlers.delete(handler);
						if (terminal) return;
						terminal = true;
						const activeClient = client;
						if (activeClient) void cancelPairing(activeClient, startedRequestId);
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
			if (response.type === "error") throw new Error(response.message);
			if (response.type !== "ok") throw new Error(`unexpected ${response.type} response`);
		},
		async approveClientRepair(clientNodeId) {
			const response = await (await connect()).request({ type: "client_approve_repair", clientNodeId });
			if (response.type === "error") throw new Error(response.message);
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
		close: closeClient,
	};
}

export interface RemoteControlCenterOptions {
	getTerminalRows(): number;
	getCurrentWorkspaceName(): string | undefined;
	getCurrentWorkspacePath(): string;
	getCurrentSessionId(): string | undefined;
	requestRender(): void;
	copyText(text: string): Promise<void>;
	onClose(): void;
}

type NoticeTone = "success" | "warning" | "error";
type RowTone = "text" | "muted" | "dim" | "accent" | "success" | "warning" | "error";

type SelectedEntity =
	| { kind: "status" }
	| { kind: "device"; clientNodeId: string }
	| { kind: "revoked"; clientNodeId: string }
	| { kind: "workspace"; name: string }
	| { kind: "diagnostics" };

type OnlineModal =
	| { kind: "access-picker"; notice?: string }
	| { kind: "workspace-picker"; access: IrohRemoteAccessPresetName }
	| { kind: "confirm-credential-reset"; error?: string }
	| {
			kind: "confirm-recover";
			workspaceName: string;
			access: IrohRemoteAccessPresetName;
			backupPath: string;
	  }
	| { kind: "confirm-revoke"; clientNodeId: string }
	| { kind: "confirm-repair"; clientNodeId: string }
	| { kind: "confirm-unregister"; workspaceName: string }
	| {
			kind: "pairing";
			workspaceName: string;
			access: IrohRemoteAccessPresetName;
			phase: "starting" | "ticket" | "waiting" | "completed" | "failed";
			ticket?: string;
			relayAccessUnavailable?: string;
			message?: string;
			recoveryBackupPath?: string;
			qrMode: "auto" | "details";
	  };

type View =
	| { kind: "loading"; label: string }
	| { kind: "offline"; snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }> }
	| { kind: "confirm-regenerate"; snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }> }
	| {
			kind: "online";
			status: RemoteStatus;
			notice?: string;
			noticeTone?: NoticeTone;
			modal?: OnlineModal;
	  };

interface DisplayRow {
	key?: string;
	text: string;
	badge?: string;
	badgeTone?: RowTone;
	raw?: boolean;
	wrap?: boolean;
	tone?: RowTone;
	onPress?: () => void;
}

const RELAY_CREDENTIAL_DETAILS: Readonly<
	Record<ControlRelayCredentialStatus["state"], { label: string; shortLabel: string; guidance: string; tone: RowTone }>
> = {
	unpaired: {
		label: "Not set up",
		shortLabel: "direct",
		guidance:
			"Phones connect directly. To reach this computer from anywhere, enable relay access from a phone with Volt Pro.",
		tone: "muted",
	},
	pairing: {
		label: "Setup in progress",
		shortLabel: "setup",
		guidance:
			"A pairing or relay setup is waiting for approval. Pairing another phone meanwhile connects it directly; it can turn on relay access later.",
		tone: "warning",
	},
	active: {
		label: "Active",
		shortLabel: "active",
		guidance: "Pair another phone; it does not need its own subscription. Reset only to start a new enrollment.",
		tone: "success",
	},
	expired: {
		label: "Access expired",
		shortLabel: "expired",
		guidance:
			"Relay connections are paused; phones still connect directly. Volt retries automatically; check your connection and subscription, or choose Check relay access now.",
		tone: "warning",
	},
	subscription_inactive: {
		label: "Volt Pro inactive for this computer",
		shortLabel: "paused",
		guidance:
			"Relay connections are paused; phones still connect directly. Open Volt on a phone with an active Volt Pro subscription to renew or relink it. Volt reconnects automatically, or choose Check relay access now to check sooner.",
		tone: "warning",
	},
	revoked: {
		label: "Revoked by the credential service",
		shortLabel: "revoked",
		guidance:
			"Phones still connect directly. Volt stopped retrying. Reset credentials, then pair a phone with an active Volt Pro subscription.",
		tone: "error",
	},
	revocation_pending: {
		label: "Credential reset pending",
		shortLabel: "resetting",
		guidance:
			"Retry the reset when online. Phones still pair and connect directly; new pairings include relay access once the old credentials are revoked.",
		tone: "warning",
	},
};

const ACCESS_PRESET_DETAILS: Readonly<Record<IrohRemoteAccessPresetName, { label: string; description: string }>> =
	Object.freeze({
		coding: {
			label: "Coding",
			description: "Coding tools plus conversation and model controls.",
		},
		review: {
			label: "Review",
			description: "Read-only tools plus conversation and model controls.",
		},
		chat: {
			label: "Chat",
			description: "Conversation and model controls without tool access.",
		},
		full: {
			label: "Full access",
			description: "Everything: API keys, log upload, host control, worktrees, and workspaces.",
		},
	});

function sanitizeTerminalText(text: string): string {
	return stripAnsi(text).replace(UNSAFE_TERMINAL_CHARACTERS, "");
}

function abbreviatedId(value: string, width = 12): string {
	return value.length <= width ? value : `${value.slice(0, Math.max(4, width - 1))}…`;
}

function relayAccessNeedsRecovery(status: RemoteStatus): boolean {
	return status.relayCredential?.state === "expired" || status.relayCredential?.state === "subscription_inactive";
}

function supportsSafePairing(status: RemoteStatus): boolean {
	return isRemoteTransportPairingAvailable(status.remoteTransport) && status.relayEnvironment?.move !== "restart";
}

function workspaceForPath(status: RemoteStatus, path: string): ControlWorkspaceStatus | undefined {
	const currentPath = resolve(path);
	return status.workspaces
		.filter((workspace) => {
			const workspacePath = resolve(workspace.path);
			const pathFromWorkspace = relative(workspacePath, currentPath);
			return pathFromWorkspace === "" || (!pathFromWorkspace.startsWith("..") && !isAbsolute(pathFromWorkspace));
		})
		.sort((left, right) => right.path.length - left.path.length)[0];
}

function exactWorkspaceForPath(status: RemoteStatus, path: string): ControlWorkspaceStatus | undefined {
	const currentPath = resolve(path);
	return status.workspaces.find((workspace) => resolve(workspace.path) === currentPath);
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	const seen = new Set(left);
	if (seen.size !== right.length) return false;
	return right.every((entry) => seen.has(entry));
}

function presetTools(preset: IrohRemoteAccessPresetName): string[] {
	const raw = IROH_REMOTE_ACCESS_PRESETS[preset].allowedTools;
	return raw.length === 0 ? [] : raw.split(",");
}

function detectClientAccessPreset(client: ControlClientStatus): IrohRemoteAccessPresetName | "custom" {
	for (const name of IROH_REMOTE_ACCESS_PRESET_NAMES) {
		const preset = IROH_REMOTE_ACCESS_PRESETS[name];
		if (
			sameStringSet(client.allowedTools, presetTools(name)) &&
			sameStringSet(client.rpcGrant.capabilities, preset.capabilities)
		) {
			return name;
		}
	}
	return "custom";
}

function formatPresetDiff(client: ControlClientStatus, target: IrohRemoteAccessPresetName): string {
	const targetTools = presetTools(target);
	const targetCaps = IROH_REMOTE_ACCESS_PRESETS[target].capabilities;
	const currentTools = new Set(client.allowedTools);
	const nextTools = new Set(targetTools);
	const addedTools = targetTools.filter((tool) => !currentTools.has(tool));
	const removedTools = client.allowedTools.filter((tool) => !nextTools.has(tool));
	const currentCaps = new Set(client.rpcGrant.capabilities);
	const nextCaps = new Set(targetCaps);
	const addedCaps = targetCaps.filter((cap) => !currentCaps.has(cap));
	const removedCaps = client.rpcGrant.capabilities.filter((cap) => !nextCaps.has(cap));
	const parts: string[] = [];
	if (addedTools.length > 0) parts.push(`+tools: ${addedTools.join(", ")}`);
	if (removedTools.length > 0) parts.push(`-tools: ${removedTools.join(", ")}`);
	if (addedCaps.length > 0)
		parts.push(`+${addedCaps.length} ${addedCaps.length === 1 ? "capability" : "capabilities"}`);
	if (removedCaps.length > 0)
		parts.push(`-${removedCaps.length} ${removedCaps.length === 1 ? "capability" : "capabilities"}`);
	return parts.length === 0 ? "Matches current device grant." : parts.join(" · ");
}

function formatCountdown(targetMs: number, nowMs = Date.now()): string {
	const remaining = Math.max(0, targetMs - nowMs);
	if (remaining === 0) return "expired";
	const totalSeconds = Math.ceil(remaining / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes >= 60) return formatDuration(remaining, { wholeSeconds: true });
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatKeepAwakeSummary(keepAwake: ControlKeepAwakeStatus): { label: string; short: string; tone: RowTone } {
	if (keepAwake.state === "active") {
		return {
			label: `Active${keepAwake.method ? ` (${keepAwake.method})` : ""}`,
			short: "On",
			tone: "success",
		};
	}
	if (keepAwake.state === "degraded") {
		return {
			label: `Degraded${keepAwake.reason ? ` · ${keepAwake.reason}` : ""}`,
			short: "Degraded",
			tone: "warning",
		};
	}
	return { label: "Disabled", short: "Off", tone: "muted" };
}

function entityKey(entity: SelectedEntity): string {
	if (entity.kind === "device") return `entity:device:${entity.clientNodeId}`;
	if (entity.kind === "revoked") return `entity:revoked:${entity.clientNodeId}`;
	if (entity.kind === "workspace") return `entity:workspace:${entity.name}`;
	return `entity:${entity.kind}`;
}

function supportsInlinePairingQr(): boolean {
	const protocol = getCapabilities().images;
	return protocol === "kitty" || protocol === "sixel";
}

function padToWidth(styled: string, width: number): string {
	const fitted = truncateToWidth(styled, width, "");
	const gap = Math.max(0, width - visibleWidth(fitted));
	return gap === 0 ? fitted : `${fitted}${" ".repeat(gap)}`;
}

/** Adaptive master-detail control center for daemon health, phone pairing, devices, workspaces, and diagnostics. */
export class RemoteControlCenterComponent implements Component {
	private readonly backend: RemoteControlBackend;
	private readonly options: RemoteControlCenterOptions;
	private view: View = { kind: "loading", label: "Loading remote access…" };
	private selectedEntity: SelectedEntity = { kind: "status" };
	private focusedPane: "rail" | "detail" = "rail";
	private railScrollOffset = 0;
	private detailScrollOffset = 0;
	private detailSelectedKey = "";
	private modalSelectedKey = "";
	private modalScrollOffset = 0;
	private manualDetailScroll = false;
	private manualModalScroll = false;
	private lastRenderWidth = 100;
	private lastLayoutMode: "wide" | "narrow" | "tiny" = "wide";
	private lastDividerX = RAIL_WIDTH + 1;
	private lastRailRows: DisplayRow[] = [];
	private lastDetailRows: DisplayRow[] = [];
	private lastModalRows: DisplayRow[] = [];
	private lastDetailPageSize = 1;
	private lastModalPageSize = 1;
	private pairingHandle: RemotePairingHandle | undefined;
	private pairingQrCode: { ticket: string; qrCode: IrohRemoteTicketQrCode } | undefined;
	private pairingQrImage: { key: string; image: Image } | undefined;
	private pairingAttempt = 0;
	private generation = 0;
	private disposed = false;
	private spinnerFrame = 0;
	private unsubscribeAnimation: (() => void) | undefined;
	private unsubscribeEvents: (() => void) | undefined;
	private relativeTimer: ReturnType<typeof setInterval> | undefined;
	private pendingNotice: string | undefined;

	constructor(backend: RemoteControlBackend, options: RemoteControlCenterOptions) {
		this.backend = backend;
		this.options = options;
		this.unsubscribeEvents = this.backend.subscribeEvents((event) => this.onDaemonEvent(event));
	}

	async start(): Promise<void> {
		await this.refresh();
	}

	invalidate(): void {
		// Theme styling is resolved during render.
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.generation++;
		this.pairingAttempt++;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.stopAnimation();
		this.stopRelativeTimer();
		this.unsubscribeEvents?.();
		this.unsubscribeEvents = undefined;
		this.clearPairingQrImage(true);
		void this.backend.close();
	}

	private syncTimers(): void {
		if (this.disposed) return;
		const animating =
			this.view.kind === "loading" ||
			this.pendingNotice !== undefined ||
			(this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				(this.view.modal.phase === "starting" ||
					this.view.modal.phase === "ticket" ||
					this.view.modal.phase === "waiting"));
		if (animating) {
			if (!this.unsubscribeAnimation) {
				this.unsubscribeAnimation = onAnimationTick(() => {
					this.spinnerFrame = (this.spinnerFrame + 1) % LOADER_FRAMES.length;
					this.options.requestRender();
				});
			}
		} else {
			this.stopAnimation();
		}

		const needsClock = this.view.kind === "online";
		if (needsClock) {
			if (!this.relativeTimer) {
				this.relativeTimer = setInterval(() => {
					if (!this.disposed && this.view.kind === "online") this.options.requestRender();
				}, RELATIVE_TICK_MS);
				this.relativeTimer.unref?.();
			}
		} else {
			this.stopRelativeTimer();
		}
	}

	private stopAnimation(): void {
		this.unsubscribeAnimation?.();
		this.unsubscribeAnimation = undefined;
	}

	private stopRelativeTimer(): void {
		if (this.relativeTimer) {
			clearInterval(this.relativeTimer);
			this.relativeTimer = undefined;
		}
	}

	private onDaemonEvent(event: ControlEvent): void {
		if (this.disposed) return;
		if (event.type === "keep_awake_changed" && this.view.kind === "online") {
			this.view = {
				...this.view,
				status: { ...this.view.status, keepAwake: event.keepAwake },
			};
			this.options.requestRender();
			return;
		}
		if (event.type === "daemon_shutdown") {
			this.pairingAttempt++;
			this.pairingHandle?.dispose();
			this.pairingHandle = undefined;
			this.clearPairingQrImage(true);
			this.view = {
				kind: "offline",
				snapshot: { kind: "offline", state: "not-running", error: "voltd shut down" },
			};
			this.modalSelectedKey = "start";
			this.syncTimers();
			this.options.requestRender();
		}
	}

	// ============================================================================
	// Input & Wheel Handling
	// ============================================================================

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.disposed) return false;
		const { direction } = event;
		if (this.view.kind !== "online" || this.view.modal !== undefined) {
			this.scrollModal(direction * 3);
			this.options.requestRender();
			return true;
		}
		if (this.lastLayoutMode === "wide") {
			if (event.x <= this.lastDividerX) {
				this.moveRailSelection(direction);
			} else {
				this.scrollDetail(direction * 3);
			}
		} else if (this.focusedPane === "rail") {
			this.moveRailSelection(direction);
		} else {
			this.scrollDetail(direction * 3);
		}
		this.options.requestRender();
		return true;
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const kb = getKeybindings();

		if (kb.matches(data, "tui.select.cancel")) {
			this.handleCancel();
			return;
		}

		if (this.view.kind === "loading") return;

		// Offline & regenerate confirmation
		if (this.view.kind === "offline" || this.view.kind === "confirm-regenerate") {
			if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.left")) {
				this.moveModalSelection(-1);
			} else if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.right")) {
				this.moveModalSelection(1);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.scrollModal(-this.lastModalPageSize);
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.scrollModal(this.lastModalPageSize);
			} else if (kb.matches(data, "tui.select.confirm")) {
				this.activateModalSelection();
			} else if (this.view.kind === "offline" && kb.matches(data, "app.remote.refresh")) {
				void this.refresh();
				return;
			} else {
				return;
			}
			this.options.requestRender();
			return;
		}

		// Online modal overlays
		if (this.view.modal !== undefined) {
			this.handleModalInput(data);
			return;
		}

		// Online master-detail hotkeys
		const status = this.view.status;
		if (kb.matches(data, "app.remote.refresh")) {
			void this.refresh();
			return;
		}
		if (kb.matches(data, "app.remote.pair")) {
			if (supportsSafePairing(status) && status.workspaces.length > 0) {
				this.openAccessPicker();
				this.options.requestRender();
			}
			return;
		}
		if (kb.matches(data, "app.remote.keepAwake")) {
			void this.toggleKeepAwake();
			return;
		}
		if (kb.matches(data, "app.remote.checkRelay")) {
			if (relayAccessNeedsRecovery(status)) void this.checkRelayAccess();
			return;
		}
		if (kb.matches(data, "app.remote.revoke")) {
			this.triggerContextDestructiveAction();
			return;
		}

		// Pane focus switching
		if (kb.matches(data, "tui.focus.next") || kb.matches(data, "tui.focus.previous")) {
			this.focusedPane = this.focusedPane === "rail" ? "detail" : "rail";
			this.options.requestRender();
			return;
		}

		if (this.focusedPane === "rail") {
			if (kb.matches(data, "tui.select.up")) {
				this.moveRailSelection(-1);
			} else if (kb.matches(data, "tui.select.down")) {
				this.moveRailSelection(1);
			} else if (kb.matches(data, "tui.select.pageUp")) {
				this.moveRailSelection(-Math.max(1, this.lastDetailPageSize - 2));
			} else if (kb.matches(data, "tui.select.pageDown")) {
				this.moveRailSelection(Math.max(1, this.lastDetailPageSize - 2));
			} else if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.confirm")) {
				this.enterDetailPane();
			} else {
				return;
			}
			this.options.requestRender();
			return;
		}

		// Detail pane focused
		if (kb.matches(data, "tui.select.left")) {
			this.focusedPane = "rail";
			this.options.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up")) {
			this.moveDetailSelection(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.moveDetailSelection(1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollDetail(-this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollDetail(this.lastDetailPageSize);
		} else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.toggle")) {
			this.activateDetailSelection();
		} else {
			return;
		}
		this.options.requestRender();
	}

	private handleModalInput(data: string): void {
		if (this.view.kind !== "online" || !this.view.modal) return;
		const kb = getKeybindings();
		const modal = this.view.modal;

		if (modal.kind === "pairing") {
			if (modal.ticket && kb.matches(data, "app.remote.copy")) {
				void this.copyPairingTicket();
				return;
			}
			if (modal.ticket && kb.matches(data, "app.remote.toggleQr")) {
				this.togglePairingQrMode();
				this.options.requestRender();
				return;
			}
		}

		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.left")) {
			this.moveModalSelection(-1);
		} else if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.right")) {
			this.moveModalSelection(1);
		} else if (kb.matches(data, "tui.focus.next") || kb.matches(data, "tui.focus.previous")) {
			this.moveModalSelection(kb.matches(data, "tui.focus.next") ? 1 : -1);
		} else if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollModal(-this.lastModalPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollModal(this.lastModalPageSize);
		} else if (kb.matches(data, "tui.select.confirm")) {
			this.activateModalSelection();
		} else {
			return;
		}
		this.options.requestRender();
	}

	private handleCancel(): void {
		if (this.view.kind === "confirm-regenerate") {
			this.view = { kind: "offline", snapshot: this.view.snapshot };
			this.modalSelectedKey = "regenerate-state";
			this.modalScrollOffset = 0;
			this.manualModalScroll = false;
			this.options.requestRender();
			return;
		}
		if (this.view.kind === "online" && this.view.modal !== undefined) {
			const modal = this.view.modal;
			if (modal.kind === "confirm-credential-reset") {
				void this.refresh();
				return;
			}
			if (modal.kind === "confirm-recover") {
				this.view = {
					...this.view,
					modal: {
						kind: "pairing",
						workspaceName: modal.workspaceName,
						access: modal.access,
						phase: "failed",
						message: "Iroh endpoint unavailable",
						recoveryBackupPath: modal.backupPath,
						qrMode: "auto",
					},
				};
				this.modalSelectedKey = "pairing-recover";
				this.modalScrollOffset = 0;
				this.manualModalScroll = false;
				this.syncTimers();
				this.options.requestRender();
				return;
			}
			if (modal.kind === "workspace-picker") {
				this.view = { ...this.view, modal: { kind: "access-picker" } };
				this.modalSelectedKey = `access:${modal.access}`;
				this.modalScrollOffset = 0;
				this.manualModalScroll = false;
				this.options.requestRender();
				return;
			}
			if (modal.kind === "pairing") {
				this.pairingAttempt++;
				this.pairingHandle?.dispose();
				this.pairingHandle = undefined;
				this.clearPairingQrImage(true);
				if (modal.phase === "completed") {
					void this.refresh(modal.message);
					return;
				}
			}
			this.view = { kind: "online", status: this.view.status };
			this.modalScrollOffset = 0;
			this.manualModalScroll = false;
			this.syncTimers();
			this.options.requestRender();
			return;
		}
		if (this.view.kind === "online" && this.lastLayoutMode !== "wide" && this.focusedPane === "detail") {
			this.focusedPane = "rail";
			this.options.requestRender();
			return;
		}
		this.options.onClose();
	}

	private triggerContextDestructiveAction(): void {
		if (this.view.kind !== "online" || this.view.modal !== undefined) return;
		const entity = this.selectedEntity;
		if (entity.kind === "device") {
			this.openConfirmModal({ kind: "confirm-revoke", clientNodeId: entity.clientNodeId });
		} else if (entity.kind === "revoked") {
			const client = this.view.status.revokedClients.find(
				(candidate) => candidate.clientNodeId === entity.clientNodeId,
			);
			if (client && client.rePairApprovedAtMs === undefined) {
				this.openConfirmModal({ kind: "confirm-repair", clientNodeId: client.clientNodeId });
			}
		} else if (entity.kind === "workspace") {
			this.openConfirmModal({ kind: "confirm-unregister", workspaceName: entity.name });
		}
	}

	private openConfirmModal(modal: OnlineModal): void {
		if (this.view.kind !== "online") return;
		this.view = { ...this.view, modal };
		this.modalSelectedKey = "modal-cancel";
		this.modalScrollOffset = 0;
		this.manualModalScroll = false;
		this.options.requestRender();
	}

	private openAccessPicker(notice?: string): void {
		if (this.view.kind !== "online") return;
		this.view = {
			...this.view,
			modal: { kind: "access-picker", ...(notice === undefined ? {} : { notice }) },
		};
		this.modalSelectedKey = "access:coding";
		this.modalScrollOffset = 0;
		this.manualModalScroll = false;
	}

	private selectEntity(entity: SelectedEntity, focusDetail = false): void {
		const changed = entityKey(this.selectedEntity) !== entityKey(entity);
		this.selectedEntity = entity;
		if (changed) {
			this.detailScrollOffset = 0;
			this.manualDetailScroll = entity.kind === "diagnostics";
			this.detailSelectedKey = this.defaultDetailKeyFor(entity);
		}
		if (focusDetail) this.focusedPane = "detail";
	}

	private enterDetailPane(): void {
		if (this.view.kind !== "online") return;
		this.focusedPane = "detail";
		if (!this.detailSelectedKey) {
			this.detailSelectedKey = this.defaultDetailKeyFor(this.selectedEntity);
		}
	}

	private defaultDetailKeyFor(entity: SelectedEntity): string {
		if (this.view.kind !== "online") return "";
		const status = this.view.status;
		if (entity.kind === "status") {
			if (relayAccessNeedsRecovery(status)) return "check-relay-access";
			if (supportsSafePairing(status) && status.workspaces.length > 0) return "pair";
			if (status.workspaces.length === 0) return "register-current";
			return "toggle-keep-awake";
		}
		if (entity.kind === "device") {
			const client = status.clients.find((c) => c.clientNodeId === entity.clientNodeId);
			const preset = client ? detectClientAccessPreset(client) : "coding";
			return `preset:${preset === "custom" ? "coding" : preset}`;
		}
		if (entity.kind === "revoked") {
			return `approve-repair-open:${entity.clientNodeId}`;
		}
		if (entity.kind === "workspace") {
			return `unregister-open:${entity.name}`;
		}
		return "refresh";
	}

	private reconcileSelectedEntity(status: RemoteStatus): void {
		if (this.selectedEntity.kind === "device") {
			const deviceId = this.selectedEntity.clientNodeId;
			if (!status.clients.some((c) => c.clientNodeId === deviceId)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		} else if (this.selectedEntity.kind === "revoked") {
			const revokedId = this.selectedEntity.clientNodeId;
			if (!status.revokedClients.some((c) => c.clientNodeId === revokedId)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		} else if (this.selectedEntity.kind === "workspace") {
			const workspaceName = this.selectedEntity.name;
			if (!status.workspaces.some((w) => w.name === workspaceName)) {
				this.selectedEntity = { kind: "status" };
				this.detailSelectedKey = "";
			}
		}
	}

	// ============================================================================
	// Backend Actions
	// ============================================================================

	private loadSnapshot(): Promise<RemoteControlSnapshot> {
		return this.backend.load(this.options.getCurrentSessionId());
	}

	private async refresh(notice?: string, noticeTone?: NoticeTone): Promise<void> {
		const generation = ++this.generation;
		this.pairingAttempt++;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.clearPairingQrImage(true);
		this.pendingNotice = undefined;
		this.view = { kind: "loading", label: "Refreshing remote access…" };
		this.syncTimers();
		this.options.requestRender();
		const snapshot = await this.loadSnapshot();
		if (this.disposed || generation !== this.generation) return;
		if (snapshot.kind === "online") {
			this.reconcileSelectedEntity(snapshot.status);
			this.view = {
				kind: "online",
				status: snapshot.status,
				...(notice === undefined ? {} : { notice }),
				...(noticeTone === undefined ? {} : { noticeTone }),
			};
			this.detailSelectedKey = this.defaultDetailKeyFor(this.selectedEntity);
		} else {
			this.view = { kind: "offline", snapshot };
			this.modalSelectedKey = snapshot.invalidState ? "regenerate-state" : "start";
		}
		this.railScrollOffset = 0;
		this.detailScrollOffset = 0;
		this.modalScrollOffset = 0;
		this.manualDetailScroll = false;
		this.manualModalScroll = false;
		this.syncTimers();
		this.options.requestRender();
	}

	private async startDaemon(): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Starting voltd…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.startDaemon();
			if (this.disposed || generation !== this.generation) return;
			await this.refresh("Daemon started");
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.view = {
				kind: "offline",
				snapshot: {
					kind: "offline",
					state: "not-running",
					error: error instanceof Error ? error.message : String(error),
				},
			};
			this.modalSelectedKey = "start";
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async regenerateState(): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Backing up and regenerating daemon state…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			const result = await this.backend.regenerateState();
			await this.backend.startDaemon();
			if (this.disposed || generation !== this.generation) return;
			await this.refresh(
				`Daemon state regenerated; backup saved to ${result.backupPath} · new Iroh identity created`,
			);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			this.view =
				snapshot.kind === "online"
					? { kind: "online", status: snapshot.status, notice: "Daemon state was regenerated" }
					: {
							kind: "offline",
							snapshot: { ...snapshot, error: error instanceof Error ? error.message : String(error) },
						};
			this.modalSelectedKey = snapshot.kind === "offline" && snapshot.invalidState ? "regenerate-state" : "start";
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async recoverStateBackup(backupPath: string): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Stopping voltd and recovering daemon state…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			const result = await this.backend.recoverStateBackup(backupPath);
			if (this.disposed || generation !== this.generation) return;
			await this.refresh(
				result.preservedIdentity
					? "Recovered daemon state and preserved the Iroh identity"
					: "Recovered daemon state with a new Iroh identity; pair phones again",
			);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			this.view =
				snapshot.kind === "online"
					? {
							kind: "online",
							status: snapshot.status,
							notice: `State recovery failed: ${error instanceof Error ? error.message : String(error)}`,
							noticeTone: "error",
						}
					: { kind: "offline", snapshot };
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async registerCurrentWorkspace(): Promise<void> {
		const generation = ++this.generation;
		const currentPath = this.options.getCurrentWorkspacePath();
		this.view = { kind: "loading", label: "Registering current directory…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			const workspace = await this.backend.registerCurrentWorkspace(currentPath);
			if (this.disposed || generation !== this.generation) return;
			await this.refresh(
				`Registered directory: ${workspace.path} (workspace ${workspace.name}). Current conversation unchanged.`,
			);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			const notice = `Workspace registration failed: ${error instanceof Error ? error.message : String(error)}`;
			this.view =
				snapshot.kind === "online"
					? { kind: "online", status: snapshot.status, notice, noticeTone: "error" }
					: { kind: "offline", snapshot: { ...snapshot, error: notice } };
			if (snapshot.kind === "online") {
				this.detailSelectedKey = "register-current";
			} else {
				this.modalSelectedKey = "start";
			}
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async unregisterWorkspace(name: string): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: `Unregistering workspace ${name}…` };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.unregisterWorkspace(name);
			if (this.disposed || generation !== this.generation) return;
			this.selectedEntity = { kind: "status" };
			await this.refresh(`Unregistered workspace ${name}.`);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			this.view =
				snapshot.kind === "online"
					? {
							kind: "online",
							status: snapshot.status,
							notice: `Unregister failed: ${error instanceof Error ? error.message : String(error)}`,
							noticeTone: "error",
						}
					: { kind: "offline", snapshot };
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async toggleKeepAwake(): Promise<void> {
		if (this.view.kind !== "online") return;
		const nextEnabled = !this.view.status.keepAwake.enabled;
		const generation = ++this.generation;
		this.pendingNotice = nextEnabled ? "Enabling keep-awake…" : "Disabling keep-awake…";
		this.syncTimers();
		this.options.requestRender();
		try {
			const keepAwake = await this.backend.setKeepAwake(nextEnabled);
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					status: { ...this.view.status, keepAwake },
					notice:
						keepAwake.state === "active"
							? `Keep-awake enabled${keepAwake.method ? ` (${keepAwake.method})` : ""}.`
							: keepAwake.state === "degraded"
								? `Keep-awake degraded${keepAwake.reason ? `: ${keepAwake.reason}` : "."}`
								: "Keep-awake disabled.",
					noticeTone: keepAwake.state === "degraded" ? "warning" : "success",
				};
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					notice: `Keep-awake update failed: ${error instanceof Error ? error.message : String(error)}`,
					noticeTone: "error",
				};
			}
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async applyClientAccessPreset(clientNodeId: string, preset: IrohRemoteAccessPresetName): Promise<void> {
		if (this.view.kind !== "online") return;
		const client = this.view.status.clients.find((candidate) => candidate.clientNodeId === clientNodeId);
		if (!client) return;
		const generation = ++this.generation;
		const label = ACCESS_PRESET_DETAILS[preset].label;
		this.pendingNotice = `Applying ${label} preset…`;
		this.syncTimers();
		this.options.requestRender();
		try {
			const updated = await this.backend.updateClientAccess(clientNodeId, client.rpcGrant.revision, preset);
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			if (this.view.kind === "online") {
				this.view = {
					...this.view,
					status: {
						...this.view.status,
						clients: this.view.status.clients.map((entry) =>
							entry.clientNodeId === clientNodeId ? updated : entry,
						),
					},
					notice: `Updated ${updated.label || "Unnamed phone"} to ${label} (rev ${updated.rpcGrant.revision}).`,
					noticeTone: "success",
				};
				this.detailSelectedKey = `preset:${preset}`;
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.pendingNotice = undefined;
			const isConflict =
				error instanceof RemoteControlRequestError &&
				(error.code === "revision_conflict" || error.code === "conflict");
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			if (snapshot.kind === "online") {
				this.reconcileSelectedEntity(snapshot.status);
				const refreshed = snapshot.status.clients.find((c) => c.clientNodeId === clientNodeId);
				this.view = {
					kind: "online",
					status: snapshot.status,
					notice: isConflict
						? `Device permissions changed elsewhere; refreshed${refreshed ? ` to rev ${refreshed.rpcGrant.revision}` : ""}. Apply again if needed.`
						: `Access update failed: ${error instanceof Error ? error.message : String(error)}`,
					noticeTone: isConflict ? "warning" : "error",
				};
			} else {
				this.view = { kind: "offline", snapshot };
			}
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async beginPairing(workspaceName: string, access: IrohRemoteAccessPresetName): Promise<void> {
		if (this.view.kind !== "online") return;
		const pairingAttempt = ++this.pairingAttempt;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.clearPairingQrImage(true);
		this.view = {
			...this.view,
			notice: undefined,
			noticeTone: undefined,
			modal: {
				kind: "pairing",
				workspaceName,
				access,
				phase: "starting",
				qrMode: "auto",
			},
		};
		this.modalSelectedKey = "pairing-back";
		this.modalScrollOffset = 0;
		this.manualModalScroll = false;
		this.syncTimers();
		this.options.requestRender();
		try {
			const handle = await this.backend.beginPairing(workspaceName, access, (event) =>
				this.onPairingProgress(event, pairingAttempt),
			);
			if (
				this.disposed ||
				pairingAttempt !== this.pairingAttempt ||
				this.view.kind !== "online" ||
				this.view.modal?.kind !== "pairing" ||
				this.view.modal.workspaceName !== workspaceName ||
				this.view.modal.access !== access
			) {
				handle.dispose();
				return;
			}
			if (this.view.modal.phase === "completed" || this.view.modal.phase === "failed") {
				handle.dispose();
			} else {
				this.pairingHandle = handle;
			}
		} catch (error) {
			const recoveryBackup =
				error instanceof RemoteControlRequestError && error.code === "iroh_unavailable"
					? await this.backend.findRecoveryBackup()
					: undefined;
			if (
				this.disposed ||
				pairingAttempt !== this.pairingAttempt ||
				this.view.kind !== "online" ||
				this.view.modal?.kind !== "pairing"
			) {
				return;
			}
			this.view = {
				...this.view,
				modal: {
					...this.view.modal,
					phase: "failed",
					message: error instanceof Error ? error.message : String(error),
					...(recoveryBackup === undefined ? {} : { recoveryBackupPath: recoveryBackup.path }),
				},
			};
			this.modalSelectedKey = recoveryBackup === undefined ? "pairing-back" : "pairing-recover";
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private onPairingProgress(event: PairingProgress, pairingAttempt: number): void {
		if (
			this.disposed ||
			pairingAttempt !== this.pairingAttempt ||
			this.view.kind !== "online" ||
			this.view.modal?.kind !== "pairing"
		) {
			return;
		}
		const modal = this.view.modal;
		if (event.phase === "ticket" && event.ticket) {
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "ticket",
					ticket: event.ticket,
					...(event.relayAccessUnavailable === undefined
						? {}
						: { relayAccessUnavailable: event.relayAccessUnavailable }),
				},
			};
			this.modalSelectedKey = "pairing-copy";
		} else if (event.phase === "waiting") {
			this.view = { ...this.view, modal: { ...modal, phase: "waiting" } };
		} else if (event.phase === "completed") {
			this.clearPairingQrImage(true);
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "completed",
					message: `Paired ${event.clientNodeId ? abbreviatedId(event.clientNodeId, 20) : "device"}`,
					qrMode: "details",
				},
			};
			this.modalSelectedKey = "pairing-back";
			this.pairingHandle?.dispose();
			this.pairingHandle = undefined;
		} else if (event.phase === "failed") {
			this.clearPairingQrImage(true);
			this.view = {
				...this.view,
				modal: {
					...modal,
					phase: "failed",
					message: event.error ?? "Pairing failed",
					qrMode: "details",
				},
			};
			this.modalSelectedKey = "pairing-back";
			this.pairingHandle?.dispose();
			this.pairingHandle = undefined;
		}
		this.syncTimers();
		this.options.requestRender();
	}

	private async copyPairingTicket(): Promise<void> {
		if (this.view.kind !== "online" || this.view.modal?.kind !== "pairing" || !this.view.modal.ticket) return;
		const pairingAttempt = this.pairingAttempt;
		const ticket = this.view.modal.ticket;
		try {
			await this.options.copyText(ticket);
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				this.view.modal.ticket === ticket
			) {
				this.view = { ...this.view, modal: { ...this.view.modal, message: "Pairing ticket copied" } };
			}
		} catch (error) {
			if (
				!this.disposed &&
				pairingAttempt === this.pairingAttempt &&
				this.view.kind === "online" &&
				this.view.modal?.kind === "pairing" &&
				this.view.modal.ticket === ticket
			) {
				this.view = {
					...this.view,
					modal: { ...this.view.modal, message: error instanceof Error ? error.message : String(error) },
				};
			}
		}
		if (!this.disposed) this.options.requestRender();
	}

	private togglePairingQrMode(): void {
		if (this.view.kind !== "online" || this.view.modal?.kind !== "pairing" || !this.view.modal.ticket) return;
		const nextMode = this.view.modal.qrMode === "auto" ? "details" : "auto";
		if (nextMode === "details") this.clearPairingQrImage();
		this.view = { ...this.view, modal: { ...this.view.modal, qrMode: nextMode } };
		this.modalScrollOffset = 0;
		this.manualModalScroll = false;
	}

	private async resetRelayCredential(): Promise<void> {
		if (this.view.kind !== "online" || this.view.modal?.kind !== "confirm-credential-reset") return;
		const status = this.view.status;
		const generation = ++this.generation;
		this.pairingAttempt++;
		this.pairingHandle?.dispose();
		this.pairingHandle = undefined;
		this.view = { kind: "loading", label: "Resetting relay credentials…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.resetRelayCredential();
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			if (snapshot.kind === "offline") {
				this.view = { kind: "offline", snapshot };
				this.modalSelectedKey = "refresh";
			} else if (supportsSafePairing(snapshot.status) && snapshot.status.workspaces.length > 0) {
				this.view = {
					kind: "online",
					status: snapshot.status,
					modal: {
						kind: "access-picker",
						notice: "Relay credentials reset. Choose access for the new phone.",
					},
				};
				this.modalSelectedKey = "access:coding";
			} else {
				this.reconcileSelectedEntity(snapshot.status);
				this.selectedEntity = { kind: "status" };
				this.view = {
					kind: "online",
					status: snapshot.status,
					notice:
						snapshot.status.relayEnvironment?.move === "restart"
							? "Relay credentials reset. Restart the daemon, then pair a phone."
							: "Relay credentials reset. Register a workspace or restore phone transport, then pair a phone.",
				};
				this.detailSelectedKey = snapshot.status.workspaces.length === 0 ? "register-current" : "refresh";
			}
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			this.view = {
				kind: "online",
				status,
				modal: {
					kind: "confirm-credential-reset",
					error: `Reset failed: ${error instanceof Error ? error.message : String(error)}`,
				},
			};
			this.modalSelectedKey = "modal-cancel";
		}
		this.modalScrollOffset = 0;
		this.manualModalScroll = false;
		this.syncTimers();
		this.options.requestRender();
	}

	private async checkRelayAccess(): Promise<void> {
		if (this.view.kind !== "online") return;
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Checking relay access…" };
		this.syncTimers();
		this.options.requestRender();
		let checkError: unknown;
		try {
			await this.backend.checkRelayAccess();
		} catch (error) {
			checkError = error;
		}
		if (this.disposed || generation !== this.generation) return;
		const snapshot = await this.loadSnapshot();
		if (this.disposed || generation !== this.generation) return;
		if (snapshot.kind === "offline") {
			this.view = { kind: "offline", snapshot };
			this.modalSelectedKey = "start";
		} else {
			this.reconcileSelectedEntity(snapshot.status);
			const state = snapshot.status.relayCredential?.state;
			const notice: { notice: string; noticeTone: NoticeTone } | undefined =
				checkError !== undefined
					? {
							notice: `Relay access check failed: ${checkError instanceof Error ? checkError.message : String(checkError)}`,
							noticeTone: "error",
						}
					: state === "active"
						? { notice: "Relay access restored. Paired phones can reconnect.", noticeTone: "success" }
						: state === "subscription_inactive"
							? {
									notice:
										"Volt Pro is still inactive. If you just renewed, Apple can take a few minutes to confirm; Volt keeps checking automatically.",
									noticeTone: "warning",
								}
							: state === "expired"
								? {
										notice: "Relay access is still expired. Volt keeps retrying automatically.",
										noticeTone: "warning",
									}
								: undefined;
			this.selectedEntity = { kind: "status" };
			this.view = { kind: "online", status: snapshot.status, ...notice };
			this.detailSelectedKey = relayAccessNeedsRecovery(snapshot.status)
				? "check-relay-access"
				: this.defaultDetailKeyFor({ kind: "status" });
		}
		this.detailScrollOffset = 0;
		this.manualDetailScroll = false;
		this.syncTimers();
		this.options.requestRender();
	}

	private async revokeClient(clientNodeId: string): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Revoking device…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.revokeClient(clientNodeId);
			if (this.disposed || generation !== this.generation) return;
			this.selectedEntity = { kind: "status" };
			await this.refresh(`Revoked ${abbreviatedId(clientNodeId, 20)}`);
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			this.view =
				snapshot.kind === "online"
					? {
							kind: "online",
							status: snapshot.status,
							notice: `Revoke failed: ${error instanceof Error ? error.message : String(error)}`,
							noticeTone: "error",
						}
					: { kind: "offline", snapshot };
			this.syncTimers();
			this.options.requestRender();
		}
	}

	private async approveClientRepair(clientNodeId: string): Promise<void> {
		const generation = ++this.generation;
		this.view = { kind: "loading", label: "Allowing device to re-pair…" };
		this.syncTimers();
		this.options.requestRender();
		try {
			await this.backend.approveClientRepair(clientNodeId);
			if (this.disposed || generation !== this.generation) return;
			await this.refresh("Re-pair approved. Choose Pair a phone and scan a fresh QR.");
		} catch (error) {
			if (this.disposed || generation !== this.generation) return;
			const snapshot = await this.loadSnapshot();
			if (this.disposed || generation !== this.generation) return;
			this.view =
				snapshot.kind === "online"
					? {
							kind: "online",
							status: snapshot.status,
							notice: `Repair approval failed: ${error instanceof Error ? error.message : String(error)}`,
							noticeTone: "error",
						}
					: { kind: "offline", snapshot };
			this.syncTimers();
			this.options.requestRender();
		}
	}

	// ============================================================================
	// Selection Movement & Activation
	// ============================================================================

	private syncInteractiveRows(): void {
		if (this.view.kind === "loading") return;
		const width = Math.max(24, this.lastRenderWidth);
		if (this.view.kind === "offline") {
			this.lastModalRows = this.expandWrappedRows(this.buildOfflineRows(this.view.snapshot), width);
			this.ensureModalSelection(this.lastModalRows);
			return;
		}
		if (this.view.kind === "confirm-regenerate") {
			this.lastModalRows = this.expandWrappedRows(this.buildConfirmRegenerateRows(this.view.snapshot), width);
			this.ensureModalSelection(this.lastModalRows);
			return;
		}
		if (this.view.modal !== undefined) {
			const modal = this.view.modal;
			if (modal.kind === "pairing") {
				this.lastModalRows = this.expandWrappedRows(this.buildPairingActionRows(modal), width);
			} else {
				this.lastModalRows = this.expandWrappedRows(this.buildOnlineModalRows(this.view.status, modal), width);
			}
			this.ensureModalSelection(this.lastModalRows);
			return;
		}
		this.lastRailRows = this.buildRailRows(this.view.status, Math.min(RAIL_WIDTH, width));
		this.lastDetailRows = this.expandWrappedRows(
			this.buildDetailRows(this.view.status, width, this.view.notice, this.view.noticeTone),
			width,
		);
		this.ensureDetailSelection(this.lastDetailRows);
	}

	private moveRailSelection(delta: number): void {
		this.syncInteractiveRows();
		const selectable = this.lastRailRows.filter((row) => row.key);
		if (selectable.length === 0) return;
		const currentKey = entityKey(this.selectedEntity);
		const index = selectable.findIndex((row) => row.key === currentKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		const nextRow = selectable[next]!;
		nextRow.onPress?.();
	}

	private moveDetailSelection(delta: number): void {
		this.syncInteractiveRows();
		const selectable = this.lastDetailRows.filter((row) => row.key);
		if (selectable.length === 0) {
			this.scrollDetail(delta);
			return;
		}
		const index = selectable.findIndex((row) => row.key === this.detailSelectedKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.detailSelectedKey = selectable[next]!.key!;
		this.manualDetailScroll = false;
	}

	private scrollDetail(delta: number): void {
		const maxOffset = Math.max(0, this.lastDetailRows.length - this.lastDetailPageSize);
		this.detailScrollOffset = Math.max(0, Math.min(maxOffset, this.detailScrollOffset + delta));
		this.manualDetailScroll = true;
	}

	private moveModalSelection(delta: number): void {
		this.syncInteractiveRows();
		const selectable = this.lastModalRows.filter((row) => row.key);
		if (selectable.length === 0) {
			this.scrollModal(delta);
			return;
		}
		const index = selectable.findIndex((row) => row.key === this.modalSelectedKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		this.modalSelectedKey = selectable[next]!.key!;
		this.manualModalScroll = false;
	}

	private scrollModal(delta: number): void {
		const maxOffset = Math.max(0, this.lastModalRows.length - this.lastModalPageSize);
		this.modalScrollOffset = Math.max(0, Math.min(maxOffset, this.modalScrollOffset + delta));
		this.manualModalScroll = true;
	}

	private activateDetailSelection(): void {
		this.syncInteractiveRows();
		const row = this.lastDetailRows.find((candidate) => candidate.key === this.detailSelectedKey);
		row?.onPress?.();
	}

	private activateModalSelection(): void {
		this.syncInteractiveRows();
		const row = this.lastModalRows.find((candidate) => candidate.key === this.modalSelectedKey);
		row?.onPress?.();
	}

	// ============================================================================
	// Main Render Entry Point
	// ============================================================================

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		this.lastRenderWidth = width;
		const height = Math.max(6, this.options.getTerminalRows() || 24);
		const tiny = width < 40 || height < 14;
		this.lastLayoutMode = tiny ? "tiny" : width >= WIDE_SPLIT_MIN_WIDTH ? "wide" : "narrow";

		if (this.view.kind === "loading") {
			return this.renderSimpleScreen(
				width,
				height,
				tiny,
				"Remote Access",
				"loading",
				"muted",
				[{ text: `${LOADER_FRAMES[this.spinnerFrame]} ${this.view.label}`, tone: "muted" }],
				[{ key: primaryKeyText("tui.select.cancel"), label: "Close", onPress: () => this.handleCancel() }],
			);
		}

		if (this.view.kind === "offline") {
			return this.renderOfflineScreen(width, height, tiny, this.view.snapshot);
		}

		if (this.view.kind === "confirm-regenerate") {
			return this.renderConfirmRegenerateScreen(width, height, tiny, this.view.snapshot);
		}

		if (this.view.modal !== undefined) {
			return this.renderOnlineModal(width, height, tiny, this.view.status, this.view.modal);
		}

		if (this.lastLayoutMode === "wide") {
			return this.renderWideMasterDetail(width, height, this.view.status, this.view.notice, this.view.noticeTone);
		}

		return this.renderNarrowMasterDetail(
			width,
			height,
			tiny,
			this.view.status,
			this.view.notice,
			this.view.noticeTone,
		);
	}

	// ============================================================================
	// Wide Split View (>= 100 cols)
	// ============================================================================

	private renderWideMasterDetail(
		width: number,
		height: number,
		status: RemoteStatus,
		notice?: string,
		noticeTone?: NoticeTone,
	): RenderFrame {
		const innerWidth = width - 2;
		const railWidth = Math.min(RAIL_WIDTH, Math.floor(innerWidth * 0.34));
		const detailWidth = Math.max(20, innerWidth - railWidth - 1);
		this.lastDividerX = railWidth + 1;

		const footerFrame = this.renderMasterDetailFooter(width - 4, status, true);
		const footerRows = footerFrame.lines.length;
		const bodyHeight = Math.max(1, height - 3 - footerRows);
		this.lastDetailPageSize = bodyHeight;

		// Build rail rows + bottom quick actions
		const railRows = this.buildRailRows(status, railWidth - 2);
		this.lastRailRows = railRows;
		const railSelectedKey = entityKey(this.selectedEntity);
		const railSelectedIdx = railRows.findIndex((row) => row.key === railSelectedKey);
		const railFooterActions = this.buildRailQuickActions(status, railWidth - 2);
		const railListHeight = Math.max(1, bodyHeight - railFooterActions.length);
		const maxRailOffset = Math.max(0, railRows.length - railListHeight);
		if (railSelectedIdx >= 0) {
			if (railSelectedIdx < this.railScrollOffset) this.railScrollOffset = railSelectedIdx;
			if (railSelectedIdx >= this.railScrollOffset + railListHeight) {
				this.railScrollOffset = railSelectedIdx - railListHeight + 1;
			}
		}
		this.railScrollOffset = Math.max(0, Math.min(this.railScrollOffset, maxRailOffset));

		// Build detail rows
		const rawDetailRows = this.buildDetailRows(status, detailWidth - 2, notice, noticeTone);
		const detailRows = this.expandWrappedRows(rawDetailRows, detailWidth - 2);
		this.lastDetailRows = detailRows;
		this.ensureDetailSelection(detailRows);
		const detailSelectedIdx = detailRows.findIndex((row) => row.key === this.detailSelectedKey);
		const maxDetailOffset = Math.max(0, detailRows.length - bodyHeight);
		if (!this.manualDetailScroll && detailSelectedIdx >= 0) {
			if (detailSelectedIdx < this.detailScrollOffset) this.detailScrollOffset = detailSelectedIdx;
			if (detailSelectedIdx >= this.detailScrollOffset + bodyHeight) {
				this.detailScrollOffset = detailSelectedIdx - bodyHeight + 1;
			}
		}
		this.detailScrollOffset = Math.max(0, Math.min(this.detailScrollOffset, maxDetailOffset));

		// Borders & titles
		const railBorder = (text: string) => theme.fg(this.focusedPane === "rail" ? "borderAccent" : "borderMuted", text);
		const detailBorder = (text: string) =>
			theme.fg(this.focusedPane === "detail" ? "borderAccent" : "borderMuted", text);
		const outerBorder = (text: string) => theme.fg("borderAccent", text);

		const leftTitleText = "─ Remote Access ";
		const leftTop = `${railBorder("╭")}${railBorder(leftTitleText)}${railBorder("─".repeat(Math.max(0, railWidth - visibleWidth(leftTitleText))))}`;
		const detailHeading = sanitizeTerminalText(this.detailPaneTitle(status));
		const badge = this.statusSummaryBadge(status);
		const rightTitleRight = ` ${badge.text} ─`;
		const maxHeadingWidth = Math.max(6, detailWidth - visibleWidth(rightTitleRight) - 4);
		const fittedHeading = truncateToWidth(detailHeading, maxHeadingWidth, "…");
		const rightTitleLeft = `─ ${fittedHeading} `;
		const rightMidLen = Math.max(1, detailWidth - visibleWidth(rightTitleLeft) - visibleWidth(rightTitleRight));
		const rightTop =
			detailBorder(rightTitleLeft) +
			detailBorder("─".repeat(rightMidLen)) +
			theme.fg(badge.tone, ` ${badge.text} `) +
			detailBorder("─╮");
		const topLine = truncateToWidth(`${leftTop}${outerBorder("┬")}${rightTop}`, width, "");

		const lines: string[] = [topLine];
		const buttons: InlineButton[] = [];

		for (let rowIdx = 0; rowIdx < bodyHeight; rowIdx++) {
			const y = rowIdx + 1;
			// Left cell
			let leftRendered = "";
			if (rowIdx < railListHeight) {
				const railRow = railRows[this.railScrollOffset + rowIdx];
				if (railRow) {
					const isSelected = railRow.key !== undefined && railRow.key === railSelectedKey;
					leftRendered = this.renderDisplayRow(railRow, railWidth - 2, isSelected, this.focusedPane === "rail");
					if (railRow.onPress) {
						buttons.push({
							x: 2,
							y,
							width: railWidth - 2,
							onPress: () => {
								railRow.onPress?.();
								this.focusedPane = "rail";
								this.options.requestRender();
							},
						});
					}
				}
			} else {
				const quickRow = railFooterActions[rowIdx - railListHeight];
				if (quickRow) {
					leftRendered = quickRow.text;
					if (quickRow.onPress) {
						buttons.push({
							x: 2,
							y,
							width: Math.min(railWidth - 2, visibleWidth(quickRow.text)),
							hoverStyle: pillHoverStyle,
							onPress: () => {
								quickRow.onPress?.();
								this.options.requestRender();
							},
						});
					}
				}
			}

			// Right cell
			let rightRendered = "";
			const detailRow = detailRows[this.detailScrollOffset + rowIdx];
			if (detailRow) {
				const isSelected =
					detailRow.key !== undefined && detailRow.key === this.detailSelectedKey && this.focusedPane === "detail";
				rightRendered = this.renderDisplayRow(
					detailRow,
					detailWidth - 2,
					isSelected,
					this.focusedPane === "detail",
					86,
				);
				if (detailRow.onPress) {
					buttons.push({
						x: railWidth + 3,
						y,
						width: detailWidth - 2,
						onPress: () => {
							this.focusedPane = "detail";
							if (detailRow.key) this.detailSelectedKey = detailRow.key;
							detailRow.onPress?.();
							this.options.requestRender();
						},
					});
				}
			}

			const leftPadded = padToWidth(leftRendered, railWidth - 2);
			const rightPadded = padToWidth(rightRendered, detailWidth - 2);
			const line = `${railBorder("│")} ${leftPadded} ${outerBorder("│")} ${rightPadded} ${detailBorder("│")}`;
			lines.push(truncateToWidth(line, width, ""));
		}

		// Divider above footer
		lines.push(
			truncateToWidth(
				`${outerBorder("├")}${outerBorder("─".repeat(railWidth))}${outerBorder("┴")}${outerBorder("─".repeat(detailWidth))}${outerBorder("┤")}`,
				width,
				"",
			),
		);

		// Footer rows
		const footerStartY = lines.length;
		for (const fLine of footerFrame.lines) {
			lines.push(
				truncateToWidth(`${outerBorder("│")} ${padToWidth(fLine, width - 4)} ${outerBorder("│")}`, width, ""),
			);
		}
		for (const btn of getInlineButtons(footerFrame)) {
			if (btn.x < width - 4) {
				buttons.push({
					...btn,
					x: btn.x + 2,
					y: btn.y + footerStartY,
					width: Math.min(btn.width, width - 4 - btn.x),
				});
			}
		}

		lines.push(
			truncateToWidth(`${outerBorder("╰")}${outerBorder("─".repeat(width - 2))}${outerBorder("╯")}`, width, ""),
		);
		const frame = createRenderFrame(lines.slice(0, height));
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	// ============================================================================
	// Narrow / Tiny Drill-Down View (< 100 cols)
	// ============================================================================

	private renderNarrowMasterDetail(
		width: number,
		height: number,
		tiny: boolean,
		status: RemoteStatus,
		notice?: string,
		noticeTone?: NoticeTone,
	): RenderFrame {
		const contentWidth = tiny ? width : width - 4;
		const footerFrame = this.renderMasterDetailFooter(contentWidth, status, false);
		const chromeRows = tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length;
		const bodyHeight = Math.max(1, height - chromeRows);
		this.lastDetailPageSize = bodyHeight;

		if (this.focusedPane === "rail") {
			const bannerRows = this.buildNarrowTopBanner(status, notice, noticeTone, contentWidth);
			const railRows = [...bannerRows, ...this.buildRailRows(status, contentWidth)];
			this.lastRailRows = railRows;
			const selectedKey = entityKey(this.selectedEntity);
			const selectedIdx = railRows.findIndex((row) => row.key === selectedKey);
			const maxOffset = Math.max(0, railRows.length - bodyHeight);
			if (selectedIdx >= 0) {
				if (selectedIdx < this.railScrollOffset) this.railScrollOffset = selectedIdx;
				if (selectedIdx >= this.railScrollOffset + bodyHeight) {
					this.railScrollOffset = selectedIdx - bodyHeight + 1;
				}
			}
			this.railScrollOffset = Math.max(0, Math.min(this.railScrollOffset, maxOffset));
			const badge = this.statusSummaryBadge(status);
			return this.renderFramedList({
				width,
				height,
				tiny,
				title: "Remote Access",
				rightLabel: badge.text,
				rightTone: badge.tone,
				rows: railRows,
				scrollOffset: this.railScrollOffset,
				selectedKey,
				footerFrame,
				onRowClick: (row) => {
					row.onPress?.();
					if (row.key?.startsWith("entity:")) this.focusedPane = "detail";
					this.options.requestRender();
				},
			});
		}

		// Narrow detail view (drillDepth = 1)
		const rawDetailRows = this.buildDetailRows(status, contentWidth, notice, noticeTone);
		const detailRows = this.expandWrappedRows(rawDetailRows, contentWidth);
		this.lastDetailRows = detailRows;
		this.ensureDetailSelection(detailRows);
		const selectedIdx = detailRows.findIndex((row) => row.key === this.detailSelectedKey);
		const maxOffset = Math.max(0, detailRows.length - bodyHeight);
		if (!this.manualDetailScroll && selectedIdx >= 0) {
			if (selectedIdx < this.detailScrollOffset) this.detailScrollOffset = selectedIdx;
			if (selectedIdx >= this.detailScrollOffset + bodyHeight) {
				this.detailScrollOffset = selectedIdx - bodyHeight + 1;
			}
		}
		this.detailScrollOffset = Math.max(0, Math.min(this.detailScrollOffset, maxOffset));

		return this.renderFramedList({
			width,
			height,
			tiny,
			title: `Remote Access › ${this.detailPaneTitle(status)}`,
			rightLabel: this.detailRightBadge(status),
			rightTone: "muted",
			rows: detailRows,
			scrollOffset: this.detailScrollOffset,
			selectedKey: this.detailSelectedKey,
			footerFrame,
			onRowClick: (row) => {
				if (row.key) this.detailSelectedKey = row.key;
				row.onPress?.();
				this.options.requestRender();
			},
		});
	}

	// ============================================================================
	// Rail & Detail Row Builders
	// ============================================================================

	private buildRailRows(status: RemoteStatus, width: number): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const relay = status.relayCredential;
		const statusBadge =
			status.remoteTransport?.state !== "ready"
				? { text: status.remoteTransport?.state ?? "offline", tone: "warning" as RowTone }
				: relay
					? {
							text: RELAY_CREDENTIAL_DETAILS[relay.state].shortLabel,
							tone: RELAY_CREDENTIAL_DETAILS[relay.state].tone,
						}
					: status.remoteTransport.relayConnection === "connected"
						? { text: "connected", tone: "success" as RowTone }
						: { text: "ready", tone: "success" as RowTone };

		rows.push({ text: "OVERVIEW", tone: "accent" });
		rows.push({
			key: entityKey({ kind: "status" }),
			text: `${statusBadge.tone === "warning" || statusBadge.tone === "error" ? "!" : "●"} Status & Relay`,
			badge: statusBadge.text,
			badgeTone: statusBadge.tone,
			tone: statusBadge.tone === "error" ? "error" : statusBadge.tone === "warning" ? "warning" : "text",
			onPress: () => this.selectEntity({ kind: "status" }),
		});

		rows.push({ text: "" });
		rows.push({ text: `PAIRED DEVICES (${status.clients.length})`, tone: "accent" });
		if (status.clients.length === 0) {
			rows.push({ text: "  No paired devices", tone: "muted" });
		} else {
			const labelCounts = new Map<string, number>();
			for (const client of status.clients) {
				const base = client.label || "Unnamed phone";
				labelCounts.set(base, (labelCounts.get(base) ?? 0) + 1);
			}
			for (const client of status.clients) {
				const preset = detectClientAccessPreset(client);
				const presetLabel = preset === "custom" ? "Custom" : ACCESS_PRESET_DETAILS[preset].label;
				const base = client.label || "Unnamed phone";
				const displayLabel =
					(labelCounts.get(base) ?? 0) > 1 ? `${base} · ${client.clientNodeId.slice(0, 4)}` : base;
				rows.push({
					key: entityKey({ kind: "device", clientNodeId: client.clientNodeId }),
					text: `● ${displayLabel}`,
					badge: presetLabel,
					badgeTone: preset === "full" ? "warning" : "muted",
					tone: "text",
					onPress: () => this.selectEntity({ kind: "device", clientNodeId: client.clientNodeId }),
				});
			}
		}

		if (status.revokedClients.length > 0) {
			rows.push({ text: "" });
			rows.push({ text: `REVOKED (${status.revokedClients.length})`, tone: "accent" });
			for (const client of status.revokedClients) {
				const approved = client.rePairApprovedAtMs !== undefined;
				rows.push({
					key: entityKey({ kind: "revoked", clientNodeId: client.clientNodeId }),
					text: `${approved ? "●" : "✕"} ${client.label || "Unnamed phone"}`,
					badge: approved ? "re-pair" : "revoked",
					badgeTone: approved ? "success" : "warning",
					tone: approved ? "success" : "warning",
					onPress: () => this.selectEntity({ kind: "revoked", clientNodeId: client.clientNodeId }),
				});
			}
		}

		const currentWorkspace = this.resolveCurrentWorkspace(status);
		rows.push({ text: "" });
		rows.push({ text: `WORKSPACES (${status.workspaces.length})`, tone: "accent" });
		if (status.workspaces.length === 0) {
			rows.push({ text: "  No workspaces", tone: "muted" });
		} else {
			for (const workspace of status.workspaces) {
				const isCurrent = workspace.name === currentWorkspace?.name;
				const badge = workspace.toolsBlocked
					? { text: "blocked", tone: "warning" as RowTone }
					: workspace.localOnly
						? { text: "local", tone: "muted" as RowTone }
						: isCurrent
							? { text: "Current", tone: "accent" as RowTone }
							: undefined;
				const glyph = workspace.toolsBlocked ? "!" : isCurrent ? "●" : "○";
				rows.push({
					key: entityKey({ kind: "workspace", name: workspace.name }),
					text: `${glyph} ${workspace.name}`,
					...(badge ? { badge: badge.text, badgeTone: badge.tone } : {}),
					tone: workspace.toolsBlocked ? "warning" : isCurrent ? "accent" : "text",
					onPress: () => this.selectEntity({ kind: "workspace", name: workspace.name }),
				});
			}
		}

		rows.push({ text: "" });
		rows.push({ text: "DIAGNOSTICS", tone: "accent" });
		const hasPolicyWarning =
			status.remotePolicy.toolsBlockedBy.length > 0 || status.workspaces.some((w) => w.toolsBlocked);
		rows.push({
			key: entityKey({ kind: "diagnostics" }),
			text: `${hasPolicyWarning ? "! " : ""}Policy & Workers (${status.workers.length})`,
			badge: width >= 30 ? (hasPolicyWarning ? "warning" : `${status.workers.length}`) : undefined,
			badgeTone: hasPolicyWarning ? "warning" : "muted",
			tone: hasPolicyWarning ? "warning" : "text",
			onPress: () => this.selectEntity({ kind: "diagnostics" }),
		});

		return rows;
	}

	private buildRailQuickActions(status: RemoteStatus, width: number): Array<{ text: string; onPress?: () => void }> {
		const divider = theme.fg("borderMuted", "─".repeat(Math.max(1, width)));
		const pairKey = primaryKeyText("app.remote.pair");
		const awakeKey = primaryKeyText("app.remote.keepAwake");
		const canPair = supportsSafePairing(status) && status.workspaces.length > 0;
		const keepAwake = formatKeepAwakeSummary(status.keepAwake);
		const pairButton = canPair
			? keyBracketButton(pairKey, "Pair a phone")
			: theme.fg("dim", "[ Pairing unavailable ]");
		const awakeButton = keyBracketButton(awakeKey, `Keep-awake: ${keepAwake.short}`);
		return [
			{ text: divider },
			{
				text: pairButton,
				...(canPair ? { onPress: () => this.openAccessPicker() } : {}),
			},
			{
				text: awakeButton,
				onPress: () => void this.toggleKeepAwake(),
			},
		];
	}

	private buildNarrowTopBanner(
		status: RemoteStatus,
		notice: string | undefined,
		noticeTone: NoticeTone | undefined,
		width: number,
	): DisplayRow[] {
		const rows: DisplayRow[] = [];
		if (this.pendingNotice) {
			rows.push({ text: `${LOADER_FRAMES[this.spinnerFrame]} ${this.pendingNotice}`, tone: "accent", wrap: true });
		} else if (notice) {
			rows.push({ text: notice, tone: noticeTone ?? "success", wrap: true });
		}
		if (relayAccessNeedsRecovery(status) && width >= 40) {
			const relay = status.relayCredential!;
			rows.push({
				text: `! ${RELAY_CREDENTIAL_DETAILS[relay.state].label} · press ${primaryKeyText("app.remote.checkRelay")} to check now`,
				tone: "warning",
				wrap: true,
			});
		}
		return rows;
	}

	private buildDetailRows(
		status: RemoteStatus,
		width: number,
		notice?: string,
		noticeTone?: NoticeTone,
	): DisplayRow[] {
		const rows: DisplayRow[] = [];
		if (this.pendingNotice) {
			rows.push({ text: `${LOADER_FRAMES[this.spinnerFrame]} ${this.pendingNotice}`, tone: "accent", wrap: true });
		} else if (notice) {
			rows.push({ text: notice, tone: noticeTone ?? "success", wrap: true });
		}

		let bodyRows: DisplayRow[] = [];
		const entity = this.selectedEntity;
		if (entity.kind === "status") {
			bodyRows = this.buildStatusDetailRows(status, width);
		} else if (entity.kind === "device") {
			const client = status.clients.find((c) => c.clientNodeId === entity.clientNodeId);
			if (client) bodyRows = this.buildDeviceDetailRows(status, client, width);
		} else if (entity.kind === "revoked") {
			const client = status.revokedClients.find((c) => c.clientNodeId === entity.clientNodeId);
			if (client) bodyRows = this.buildRevokedDetailRows(client);
		} else if (entity.kind === "workspace") {
			const workspace = status.workspaces.find((w) => w.name === entity.name);
			if (workspace) bodyRows = this.buildWorkspaceDetailRows(status, workspace);
		} else {
			bodyRows = this.buildDiagnosticsDetailRows(status, width);
		}
		for (const row of bodyRows) rows.push(row);

		return rows;
	}

	private buildStatusDetailRows(status: RemoteStatus, width: number): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const relayCredential = status.relayCredential;
		const relayEnvironment = status.relayEnvironment;
		const relayEnvironmentGuidance = relayEnvironment && formatRelayEnvironmentGuidance(relayEnvironment);
		const relayDetails = relayCredential === undefined ? undefined : RELAY_CREDENTIAL_DETAILS[relayCredential.state];

		// Alert / recovery banner when relay access or environment needs attention
		if (
			relayDetails &&
			(relayAccessNeedsRecovery(status) ||
				relayCredential?.state === "revoked" ||
				relayCredential?.state === "revocation_pending")
		) {
			rows.push({
				text: `! RELAY ACCESS · ${relayDetails.label}`,
				tone: relayDetails.tone,
				wrap: true,
			});
			rows.push({ text: relayDetails.guidance, tone: "muted", wrap: true });
			if (relayAccessNeedsRecovery(status)) {
				rows.push({
					text:
						relayCredential?.nextRefreshAt === undefined
							? "Checking relay access now"
							: `Next automatic check in ${formatDuration(Math.max(0, relayCredential.nextRefreshAt - Date.now()), { wholeSeconds: true })}`,
					tone: "muted",
					wrap: true,
				});
			}
			rows.push({ text: "" });
		}

		rows.push({ text: "CONNECTION & TRANSPORT", tone: "accent" });
		rows.push({
			text: `voltd ${status.version} · pid ${status.pid} · up ${formatDuration(Math.max(0, Date.now() - status.startedAtMs), { wholeSeconds: true })}`,
			tone: "text",
		});
		const relayLink = status.remoteTransport?.relayConnection
			? ` · home relay ${status.remoteTransport.relayConnection}`
			: "";
		rows.push({
			text: `${relayCredential ? "Daemon endpoint" : "Phone transport"}: ${status.remoteTransport?.state ?? "unavailable"}${status.remoteTransport?.wrapperVersion ? ` · wrapper ${status.remoteTransport.wrapperVersion}` : ""}${status.remoteTransport?.reasonCode ? ` · ${status.remoteTransport.reasonCode}` : ""}${relayLink}`,
			tone: status.remoteTransport?.state === "ready" ? "success" : "warning",
			wrap: true,
		});
		if (status.remoteTransport?.message) {
			rows.push({ text: status.remoteTransport.message, tone: "warning", wrap: true });
		}
		if (relayEnvironment) {
			rows.push({ text: `Relay environment: ${relayEnvironment.inUse}`, tone: "text" });
		}
		if (relayEnvironmentGuidance) {
			rows.push({ text: relayEnvironmentGuidance, tone: "warning", wrap: true });
		}
		if (
			relayDetails &&
			!relayAccessNeedsRecovery(status) &&
			relayCredential?.state !== "revoked" &&
			relayCredential?.state !== "revocation_pending"
		) {
			rows.push({ text: `Relay access: ${relayDetails.label}`, tone: relayDetails.tone, wrap: true });
			rows.push({ text: relayDetails.guidance, tone: "muted", wrap: true });
		}
		rows.push({
			text: `${status.phoneConnections} attached phone${status.phoneConnections === 1 ? "" : "s"} · ${status.clients.length} paired device${status.clients.length === 1 ? "" : "s"} · ${status.revokedClients.length} revoked`,
			tone: status.phoneConnections > 0 ? "success" : "muted",
		});

		const sessionId = this.options.getCurrentSessionId();
		const currentWorker =
			sessionId === undefined ? undefined : status.workers.find((worker) => worker.sessionIds.includes(sessionId));
		const sessionClients = currentWorker?.sessionClients;
		const attachments =
			sessionClients && sessionClients.sessionId === sessionId
				? formatWorkerClients(sessionClients)
				: "attachment counts unavailable";
		rows.push({
			text: currentWorker
				? `This conversation: worker pid ${currentWorker.pid} · ${currentWorker.state} · ${attachments}`
				: "This conversation: no worker reported by the daemon",
			tone: currentWorker ? "text" : "muted",
			wrap: true,
		});

		// Keep-awake
		const keepAwake = formatKeepAwakeSummary(status.keepAwake);
		rows.push({ text: "" });
		rows.push({ text: "KEEP-AWAKE", tone: "accent" });
		rows.push({
			text: `Host sleep prevention: ${keepAwake.label}`,
			tone: keepAwake.tone,
			wrap: true,
		});

		// Quick actions
		rows.push({ text: "" });
		rows.push({ text: "ACTIONS", tone: "accent" });
		if (relayAccessNeedsRecovery(status)) {
			rows.push({
				key: "check-relay-access",
				text: "Check relay access now",
				tone: "warning",
				onPress: () => void this.checkRelayAccess(),
			});
		}
		if (!supportsSafePairing(status)) {
			rows.push({
				text: `Pairing is disabled until ${relayEnvironment?.move === "restart" ? "the daemon restarts" : "phone transport is ready"}.`,
				tone: "warning",
				wrap: true,
			});
		} else if (status.workspaces.length === 0) {
			rows.push({ text: "Pairing needs a registered workspace.", tone: "warning", wrap: true });
		} else {
			rows.push({
				key: "pair",
				text: "Pair a phone",
				badge: width >= 48 ? primaryKeyText("app.remote.pair") : undefined,
				badgeTone: "dim",
				tone: "text",
				onPress: () => this.openAccessPicker(),
			});
		}

		rows.push({
			key: "toggle-keep-awake",
			text: status.keepAwake.enabled ? "Turn off keep-awake" : "Turn on keep-awake",
			badge: width >= 48 ? primaryKeyText("app.remote.keepAwake") : undefined,
			badgeTone: "dim",
			tone: "text",
			onPress: () => void this.toggleKeepAwake(),
		});

		const registration = this.describeCurrentDirRegistration(status);
		if (registration.actionLabel) {
			rows.push({
				key: "register-current",
				text: registration.actionLabel,
				tone: "text",
				onPress: () => void this.registerCurrentWorkspace(),
			});
			if (registration.hint) rows.push({ text: `  ${registration.hint}`, tone: "dim", wrap: true });
		} else if (registration.hint) {
			rows.push({ text: registration.hint, tone: "dim", wrap: true });
		}

		if (relayCredential !== undefined && relayCredential.state !== "unpaired") {
			rows.push({
				key: "reset-credential",
				text:
					relayCredential.state === "revocation_pending"
						? "Retry credential reset and pair again…"
						: "Reset credentials and pair again…",
				tone: "warning",
				onPress: () => this.openConfirmModal({ kind: "confirm-credential-reset" }),
			});
		}

		rows.push({
			key: "refresh",
			text: "Refresh status",
			badge: width >= 48 ? primaryKeyText("app.remote.refresh") : undefined,
			badgeTone: "dim",
			tone: "text",
			onPress: () => void this.refresh(),
		});

		return rows;
	}

	private buildDeviceDetailRows(status: RemoteStatus, client: ControlClientStatus, width: number): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const currentPreset = detectClientAccessPreset(client);
		const label = client.label || "Unnamed phone";

		rows.push({ text: label, badge: `rev ${client.rpcGrant.revision}`, badgeTone: "muted", tone: "accent" });
		rows.push({ text: `Node ID: ${client.clientNodeId}`, tone: "dim", wrap: true });
		rows.push({
			text: `Paired ${formatDuration(Math.max(0, Date.now() - client.pairedAtMs), { wholeSeconds: true })} ago · last seen ${formatDuration(Math.max(0, Date.now() - (client.lastSeenAtMs ?? client.pairedAtMs)), { wholeSeconds: true })} ago`,
			tone: "muted",
			wrap: true,
		});
		rows.push({
			text: `Tools: ${client.allowedTools.join(", ") || "none"}${client.usesDefaultTools ? " (default)" : ""}`,
			tone: "text",
			wrap: true,
		});
		rows.push({
			text: `Capabilities (${client.rpcGrant.capabilities.length}): ${client.rpcGrant.capabilities.join(", ") || "none"}`,
			tone: "dim",
			wrap: true,
		});

		rows.push({ text: "" });
		rows.push({
			text: "ACCESS PRESET",
			badge: currentPreset === "custom" ? "Custom grant" : ACCESS_PRESET_DETAILS[currentPreset].label,
			badgeTone: currentPreset === "full" ? "warning" : "success",
			tone: "accent",
		});

		for (const presetName of IROH_REMOTE_ACCESS_PRESET_NAMES) {
			const details = ACCESS_PRESET_DETAILS[presetName];
			const isSaved = currentPreset === presetName;
			rows.push({
				key: `preset:${presetName}`,
				text: `${isSaved ? "(●)" : "( )"} ${details.label}`,
				badge: isSaved ? "saved" : presetName === "full" ? "full" : undefined,
				badgeTone: isSaved ? "success" : "warning",
				tone: presetName === "full" ? "warning" : "text",
				onPress: () => {
					if (!isSaved) void this.applyClientAccessPreset(client.clientNodeId, presetName);
				},
			});
			rows.push({ text: `    ${details.description}`, tone: "dim", wrap: true });
		}

		// Live preview of highlighted preset
		if (this.detailSelectedKey.startsWith("preset:")) {
			const target = this.detailSelectedKey.slice("preset:".length);
			if (isIrohRemoteAccessPresetName(target)) {
				rows.push({ text: "" });
				rows.push({ text: `PREVIEW (${ACCESS_PRESET_DETAILS[target].label})`, tone: "accent" });
				rows.push({ text: formatPresetDiff(client, target), tone: "muted", wrap: true });
			}
		}

		if (status.remotePolicy.denyTools.length > 0) {
			rows.push({
				text: `Host policy denies: ${formatDeniedPhoneTools(status.remotePolicy.denyTools)}`,
				tone: "warning",
				wrap: true,
			});
		}

		rows.push({ text: "" });
		rows.push({ text: "ACTIONS", tone: "accent" });
		rows.push({
			key: `revoke-open:${client.clientNodeId}`,
			text: "Revoke device…",
			badge: width >= 48 ? primaryKeyText("app.remote.revoke") : undefined,
			badgeTone: "dim",
			tone: "error",
			onPress: () => this.openConfirmModal({ kind: "confirm-revoke", clientNodeId: client.clientNodeId }),
		});

		return rows;
	}

	private buildRevokedDetailRows(client: ControlRevokedClientStatus): DisplayRow[] {
		const approved = client.rePairApprovedAtMs !== undefined;
		const rows: DisplayRow[] = [
			{
				text: client.label || "Unnamed phone",
				badge: approved ? "Re-pair approved" : "Revoked",
				badgeTone: approved ? "success" : "warning",
				tone: approved ? "success" : "warning",
			},
			{ text: `Node ID: ${client.clientNodeId}`, tone: "dim", wrap: true },
			{
				text: `Revoked ${formatDuration(Math.max(0, Date.now() - client.revokedAtMs), { wholeSeconds: true })} ago`,
				tone: "muted",
			},
			{ text: "" },
		];
		if (approved) {
			rows.push({ text: "Re-pair approved · scan a fresh QR", tone: "success", wrap: true });
			rows.push({
				text: "The device stays revoked until it completes fresh pairing with a new ticket.",
				tone: "muted",
				wrap: true,
			});
			rows.push({ text: "" });
			rows.push({
				key: "pair",
				text: "Pair a phone",
				tone: "text",
				onPress: () => this.openAccessPicker(),
			});
		} else {
			rows.push({
				text: "This revoked identity is blocked from pairing until you explicitly allow one fresh ticket.",
				tone: "muted",
				wrap: true,
			});
			rows.push({ text: "" });
			rows.push({
				key: `approve-repair-open:${client.clientNodeId}`,
				text: "Allow device to re-pair…",
				tone: "warning",
				onPress: () => this.openConfirmModal({ kind: "confirm-repair", clientNodeId: client.clientNodeId }),
			});
		}
		return rows;
	}

	private buildWorkspaceDetailRows(status: RemoteStatus, workspace: ControlWorkspaceStatus): DisplayRow[] {
		const currentWorkspace = this.resolveCurrentWorkspace(status);
		const isCurrent = workspace.name === currentWorkspace?.name;
		const workspaceWorkers = status.workers.filter((worker) => worker.workspaceName === workspace.name);
		const rows: DisplayRow[] = [
			{
				text: `${isCurrent ? "Current · " : ""}${workspace.name}`,
				badge: workspace.toolsBlocked ? "tools blocked" : workspace.localOnly ? "local-only" : "shared",
				badgeTone: workspace.toolsBlocked ? "warning" : workspace.localOnly ? "muted" : "success",
				tone: isCurrent ? "accent" : "text",
			},
			{ text: workspace.path, tone: "dim", wrap: true },
			{ text: "" },
		];

		if (workspace.localOnly) {
			rows.push({
				text: "Local-only: paired phones cannot see or reach this workspace unless it is explicitly registered or named in a device grant.",
				tone: "muted",
				wrap: true,
			});
		}
		if (workspace.toolsBlocked) {
			rows.push({ text: describeBlockedWorkspace(workspace.name), tone: "warning", wrap: true });
		}

		rows.push({ text: `WORKERS (${workspaceWorkers.length})`, tone: "accent" });
		if (workspaceWorkers.length === 0) {
			rows.push({ text: "No active workers in this workspace.", tone: "muted" });
		} else {
			for (const worker of workspaceWorkers) {
				rows.push({
					text: `pid ${worker.pid} · ${worker.state} · opened by ${worker.origin} · ${formatWorkerClients(worker.clients)}`,
					tone: "text",
					wrap: true,
				});
			}
		}

		rows.push({ text: "" });
		rows.push({ text: "ACTIONS", tone: "accent" });
		const registration = this.describeCurrentDirRegistration(status);
		if (registration.actionLabel) {
			rows.push({
				key: "register-current",
				text: registration.actionLabel,
				tone: "text",
				onPress: () => void this.registerCurrentWorkspace(),
			});
		}
		rows.push({
			key: `unregister-open:${workspace.name}`,
			text: "Unregister workspace…",
			tone: "warning",
			onPress: () => this.openConfirmModal({ kind: "confirm-unregister", workspaceName: workspace.name }),
		});

		return rows;
	}

	private buildDiagnosticsDetailRows(status: RemoteStatus, width: number): DisplayRow[] {
		const remotePolicy = status.remotePolicy;
		const currentWorkspace = this.resolveCurrentWorkspace(status);
		const sessionId = this.options.getCurrentSessionId();
		const currentWorker =
			sessionId === undefined ? undefined : status.workers.find((worker) => worker.sessionIds.includes(sessionId));

		const rows: DisplayRow[] = [
			{ text: "HEADLESS POLICY", tone: "accent" },
			{
				text: `Tools: ${remotePolicy.toolsBlockedBy.length > 0 || currentWorkspace?.toolsBlocked ? "none" : "per-device grant"}`,
				tone: "text",
			},
		];
		if (remotePolicy.denyTools.length > 0) {
			rows.push({ text: `Denied: ${formatDeniedPhoneTools(remotePolicy.denyTools)}`, tone: "text", wrap: true });
		}
		for (const path of remotePolicy.toolsBlockedBy) {
			rows.push({ text: describeLeftoverRemoteAllowTools(path), tone: "warning", wrap: true });
		}
		rows.push({
			text: `Detached runtime retention: ${formatDuration(remotePolicy.detachedRuntimeTtlMs, { wholeSeconds: true })}`,
			tone: "text",
		});

		const blockedWorkspaces = status.workspaces.filter((w) => w.toolsBlocked);
		for (const blocked of blockedWorkspaces) {
			rows.push({ text: describeBlockedWorkspace(blocked.name), tone: "warning", wrap: true });
		}

		rows.push({ text: "" });
		rows.push({ text: "DAEMON", tone: "accent" });
		rows.push({
			text: `voltd ${status.version} · proto ${status.protocolVersion} · pid ${status.pid} · env ${status.environment.source}`,
			tone: "text",
			wrap: true,
		});
		if (status.environment.reason) {
			rows.push({ text: `Environment: ${status.environment.reason}`, tone: "dim", wrap: true });
		}

		rows.push({ text: "" });
		rows.push({ text: "WORKERS", tone: "accent" });
		if (status.workers.length === 0) {
			rows.push({ text: "No conversation workers.", tone: "muted" });
		} else {
			for (const worker of status.workers) {
				const isCurrent = worker === currentWorker;
				const sessions = worker.sessionIds.map((id) => abbreviatedId(id, width < 60 ? 10 : 18)).join(", ");
				rows.push({
					text: `${isCurrent ? "Current · " : ""}${worker.workspaceName}/${sessions} · pid ${worker.pid} · ${worker.state} · opened by ${worker.origin} · ${formatWorkerClients(worker.clients)}`,
					tone: isCurrent ? "accent" : "text",
					wrap: true,
				});
				if (worker.logPath) rows.push({ text: `  log: ${worker.logPath}`, tone: "dim", wrap: true });
			}
		}

		rows.push({ text: "" });
		rows.push({
			key: "refresh",
			text: "Refresh status",
			tone: "text",
			onPress: () => void this.refresh(),
		});

		return rows;
	}

	private describeCurrentDirRegistration(status: RemoteStatus): { actionLabel?: string; hint?: string } {
		const currentPath = this.options.getCurrentWorkspacePath();
		const exact = exactWorkspaceForPath(status, currentPath);
		if (exact) {
			if (exact.localOnly) {
				return {
					actionLabel: "Register current directory",
					hint: `Promote local-only workspace ${exact.name} so paired phones can reach it.`,
				};
			}
			return { hint: `Current directory is already registered as ${exact.name}.` };
		}
		const enclosing = workspaceForPath(status, currentPath);
		if (enclosing) {
			return {
				actionLabel: "Register current directory",
				hint: `Inside ${enclosing.name}; registers ${currentPath} as its own workspace.`,
			};
		}
		return { actionLabel: "Register current directory", hint: currentPath };
	}

	private resolveCurrentWorkspace(status: RemoteStatus): ControlWorkspaceStatus | undefined {
		return (
			status.workspaces.find((workspace) => workspace.name === this.options.getCurrentWorkspaceName()) ??
			workspaceForPath(status, this.options.getCurrentWorkspacePath())
		);
	}

	// ============================================================================
	// Offline & Modal Screens
	// ============================================================================

	private buildOfflineRows(snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>): DisplayRow[] {
		return [
			{ text: "DAEMON", tone: "accent" },
			{ text: `voltd is ${snapshot.state}`, tone: "warning" },
			...(snapshot.error ? [{ text: snapshot.error, tone: "error" as RowTone, wrap: true }] : []),
			{ text: "" },
			...(snapshot.invalidState
				? [
						{
							text: "Regeneration backs up the invalid file and starts empty state; every phone must pair again.",
							tone: "warning" as RowTone,
							wrap: true,
						},
						{
							key: "regenerate-state",
							text: "Regenerate daemon state…",
							tone: "warning" as RowTone,
							onPress: () => {
								this.view = { kind: "confirm-regenerate", snapshot };
								this.modalSelectedKey = "modal-cancel";
								this.modalScrollOffset = 0;
								this.manualModalScroll = false;
							},
						},
					]
				: [
						{
							key: "start",
							text: "Start daemon",
							tone: "text" as RowTone,
							onPress: () => void this.startDaemon(),
						},
					]),
			{
				key: "refresh",
				text: "Refresh status",
				tone: "text",
				onPress: () => void this.refresh(),
			},
		];
	}

	private renderOfflineScreen(
		width: number,
		height: number,
		tiny: boolean,
		snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
	): RenderFrame {
		return this.renderModalListScreen(
			width,
			height,
			tiny,
			"Remote Access",
			snapshot.state,
			"warning",
			this.buildOfflineRows(snapshot),
			[
				{
					key: primaryKeyText("tui.select.confirm"),
					label: "Select",
					onPress: () => this.activateModalSelection(),
				},
				{ key: primaryKeyText("tui.select.cancel"), label: "Close", onPress: () => this.handleCancel() },
			],
		);
	}

	private buildConfirmRegenerateRows(snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>): DisplayRow[] {
		return [
			{ text: "REGENERATE DAEMON STATE", tone: "warning" },
			{ text: snapshot.invalidState?.path ?? "Unknown state file", tone: "dim", wrap: true },
			{ text: "" },
			{ text: "The invalid file will be kept as a timestamped backup.", tone: "text", wrap: true },
			{ text: "The daemon starts with empty state and a new Iroh identity.", tone: "text", wrap: true },
			{ text: "Every paired phone must pair again.", tone: "warning", wrap: true },
			{ text: "" },
			{
				key: "modal-cancel",
				text: "Cancel",
				tone: "text",
				onPress: () => this.handleCancel(),
			},
			{
				key: "confirm-regenerate-state",
				text: "Confirm regenerate state",
				tone: "warning",
				onPress: () => void this.regenerateState(),
			},
		];
	}

	private renderConfirmRegenerateScreen(
		width: number,
		height: number,
		tiny: boolean,
		snapshot: Extract<RemoteControlSnapshot, { kind: "offline" }>,
	): RenderFrame {
		return this.renderModalListScreen(
			width,
			height,
			tiny,
			"Regenerate Daemon State",
			"confirmation",
			"warning",
			this.buildConfirmRegenerateRows(snapshot),
			[
				{
					key: primaryKeyText("tui.select.confirm"),
					label: "Select",
					onPress: () => this.activateModalSelection(),
				},
				{ key: primaryKeyText("tui.select.cancel"), label: "Cancel", onPress: () => this.handleCancel() },
			],
		);
	}

	private buildPairingActionRows(modal: Extract<OnlineModal, { kind: "pairing" }>): DisplayRow[] {
		const rows: DisplayRow[] = [];
		const activeTicket =
			modal.ticket !== undefined && (modal.phase === "ticket" || modal.phase === "waiting")
				? modal.ticket
				: undefined;
		if (activeTicket) {
			rows.push({
				key: modal.qrMode === "auto" ? "pairing-verification" : "pairing-show-qr",
				text: modal.qrMode === "auto" ? "Show verification details" : "Show pairing QR",
				tone: "text",
				onPress: () => this.togglePairingQrMode(),
			});
			rows.push({
				key: "pairing-copy",
				text: "Copy pairing ticket",
				tone: "text",
				onPress: () => void this.copyPairingTicket(),
			});
		}
		if (modal.recoveryBackupPath) {
			rows.push({
				key: "pairing-recover",
				text: "Recover previous daemon state…",
				tone: "warning",
				onPress: () =>
					this.openConfirmModal({
						kind: "confirm-recover",
						workspaceName: modal.workspaceName,
						access: modal.access,
						backupPath: modal.recoveryBackupPath!,
					}),
			});
		}
		rows.push({
			key: "pairing-back",
			text:
				modal.phase === "completed"
					? "Return to overview"
					: modal.phase === "starting"
						? "Back to overview"
						: "Cancel pairing",
			tone: "text",
			onPress: () => this.handleCancel(),
		});
		return rows;
	}

	private buildOnlineModalRows(status: RemoteStatus, modal: Exclude<OnlineModal, { kind: "pairing" }>): DisplayRow[] {
		if (modal.kind === "access-picker") {
			return [
				...(modal.notice ? [{ text: modal.notice, tone: "success" as RowTone, wrap: true }, { text: "" }] : []),
				{ text: "PAIR A PHONE · ACCESS", tone: "accent" },
				{ text: "Choose what this phone may do. Access can be changed later.", tone: "muted", wrap: true },
				{ text: "" },
				...IROH_REMOTE_ACCESS_PRESET_NAMES.flatMap((name): DisplayRow[] => {
					const details = ACCESS_PRESET_DETAILS[name];
					return [
						{
							key: `access:${name}`,
							text: details.label,
							tone: name === "full" ? "warning" : "text",
							onPress: () => this.choosePairingAccess(status, name),
						},
						{ text: `  ${details.description}`, tone: "dim", wrap: true },
					];
				}),
			];
		}
		if (modal.kind === "workspace-picker") {
			return [
				{ text: `PAIR A PHONE · ${ACCESS_PRESET_DETAILS[modal.access].label}`, tone: "accent" },
				{ text: "Choose the phone's initial workspace.", tone: "muted" },
				{ text: "" },
				...status.workspaces.map(
					(workspace): DisplayRow => ({
						key: `workspace:${workspace.name}`,
						text: `${workspace.name}  ${workspace.path}`,
						badge: workspace.localOnly ? "local" : undefined,
						badgeTone: "muted",
						tone: "text",
						onPress: () => void this.beginPairing(workspace.name, modal.access),
					}),
				),
			];
		}
		if (modal.kind === "confirm-revoke") {
			const client = status.clients.find((c) => c.clientNodeId === modal.clientNodeId);
			return [
				{ text: "REVOKE DEVICE", tone: "error" },
				{ text: client?.label || "Unnamed phone", tone: "text" },
				{ text: modal.clientNodeId, tone: "dim", wrap: true },
				{ text: "" },
				{ text: "This immediately closes the device's active remote connections.", tone: "warning", wrap: true },
				{ text: "" },
				{ key: "modal-cancel", text: "Cancel", tone: "text", onPress: () => this.handleCancel() },
				{
					key: `revoke:${modal.clientNodeId}`,
					text: "Confirm revoke",
					tone: "error",
					onPress: () => void this.revokeClient(modal.clientNodeId),
				},
			];
		}
		if (modal.kind === "confirm-repair") {
			const client = status.revokedClients.find((c) => c.clientNodeId === modal.clientNodeId);
			return [
				{ text: "ALLOW DEVICE TO RE-PAIR", tone: "warning" },
				{ text: client?.label || "Unnamed phone", tone: "text" },
				{ text: modal.clientNodeId, tone: "dim", wrap: true },
				{ text: "" },
				{ text: "This identity may use one fresh pairing ticket after approval.", tone: "warning", wrap: true },
				{ text: "The device remains revoked until fresh pairing succeeds.", tone: "muted", wrap: true },
				{ text: "" },
				{ key: "modal-cancel", text: "Cancel", tone: "text", onPress: () => this.handleCancel() },
				{
					key: `approve-repair:${modal.clientNodeId}`,
					text: "Confirm allow re-pair",
					tone: "warning",
					onPress: () => void this.approveClientRepair(modal.clientNodeId),
				},
			];
		}
		if (modal.kind === "confirm-unregister") {
			const workspace = status.workspaces.find((w) => w.name === modal.workspaceName);
			return [
				{ text: "UNREGISTER WORKSPACE", tone: "warning" },
				{ text: modal.workspaceName, tone: "text" },
				...(workspace ? [{ text: workspace.path, tone: "dim" as RowTone, wrap: true }] : []),
				{ text: "" },
				{
					text: "Active phone connections to this workspace lose authority immediately. Local files and git checkouts are not deleted.",
					tone: "warning",
					wrap: true,
				},
				{
					text: "Refused automatically while daemon-managed worktrees exist in this workspace.",
					tone: "muted",
					wrap: true,
				},
				{ text: "" },
				{ key: "modal-cancel", text: "Cancel", tone: "text", onPress: () => this.handleCancel() },
				{
					key: `unregister:${modal.workspaceName}`,
					text: "Confirm unregister workspace",
					tone: "warning",
					onPress: () => void this.unregisterWorkspace(modal.workspaceName),
				},
			];
		}
		if (modal.kind === "confirm-recover") {
			return [
				{ text: "RECOVER PREVIOUS DAEMON STATE", tone: "warning" },
				{ text: modal.backupPath, tone: "dim", wrap: true },
				{ text: "" },
				{ text: "The current daemon will stop and its state will be backed up.", tone: "text", wrap: true },
				{
					text: "The backup's identity, paired devices, workspaces, and settings will be restored.",
					tone: "text",
					wrap: true,
				},
				{ text: "" },
				{ key: "modal-cancel", text: "Cancel", tone: "text", onPress: () => this.handleCancel() },
				{
					key: "confirm-recover-state",
					text: "Confirm recover and restart",
					tone: "warning",
					onPress: () => void this.recoverStateBackup(modal.backupPath),
				},
			];
		}
		const { relayCredential, relayEnvironment } = status;
		const moves = relayEnvironment?.move === "reset";
		const action =
			modal.error || relayCredential?.state === "revocation_pending" ? "Retry reset" : "Reset credentials";
		return [
			{ text: "RESET RELAY CREDENTIALS", tone: "warning" },
			...(modal.error ? [{ text: modal.error, tone: "error" as RowTone, wrap: true }] : []),
			{
				text: "Use this to start a new subscription enrollment, not to renew your existing subscription.",
				tone: "text",
				wrap: true,
			},
			{
				text: "This revokes relay credentials for this computer and all its phones, and cancels pending pairing codes.",
				tone: "warning",
				wrap: true,
			},
			{
				text: "Your computer identity, workspaces, worktrees, and conversations stay unchanged.",
				tone: "text",
				wrap: true,
			},
			{
				text: "Existing device permissions and direct connections are NOT revoked. Revoke old phones separately under Paired devices.",
				tone: "warning",
				wrap: true,
			},
			{
				text: moves
					? `After reset, a daemon restart is needed to move to ${relayEnvironment.setting}: run \`volt daemon restart\`, then pair using a phone with an active Volt Pro subscription.`
					: "After reset, pair using a phone with an active Volt Pro subscription. No daemon restart is needed.",
				tone: "text",
				wrap: true,
			},
			{ text: "" },
			{ key: "modal-cancel", text: "Cancel", tone: "text", onPress: () => this.handleCancel() },
			{
				key: "confirm-credential-reset",
				text: moves ? action : `${action} and pair again`,
				tone: "warning",
				onPress: () => void this.resetRelayCredential(),
			},
		];
	}

	private renderOnlineModal(
		width: number,
		height: number,
		tiny: boolean,
		status: RemoteStatus,
		modal: OnlineModal,
	): RenderFrame {
		if (modal.kind === "pairing") {
			return this.renderPairingModal(width, height, tiny, modal);
		}
		const rows = this.buildOnlineModalRows(status, modal);
		const meta: Record<
			Exclude<OnlineModal, { kind: "pairing" }>["kind"],
			{ title: string; right: string; tone: RowTone; confirm: string; cancel: string }
		> = {
			"access-picker": {
				title: "Pair a Phone · Access",
				right: "step 1",
				tone: "accent",
				confirm: "Continue",
				cancel: "Back",
			},
			"workspace-picker": {
				title: "Pair a Phone · Workspace",
				right: "step 2",
				tone: "accent",
				confirm: "Pair",
				cancel: "Back",
			},
			"confirm-revoke": {
				title: "Revoke Device",
				right: "confirmation",
				tone: "error",
				confirm: "Select",
				cancel: "Cancel",
			},
			"confirm-repair": {
				title: "Allow Re-pair",
				right: "confirmation",
				tone: "warning",
				confirm: "Select",
				cancel: "Cancel",
			},
			"confirm-unregister": {
				title: "Unregister Workspace",
				right: "confirmation",
				tone: "warning",
				confirm: "Select",
				cancel: "Cancel",
			},
			"confirm-recover": {
				title: "Recover Daemon State",
				right: "confirmation",
				tone: "warning",
				confirm: "Select",
				cancel: "Cancel",
			},
			"confirm-credential-reset": {
				title: "Reset Relay Credentials",
				right: "confirmation",
				tone: "warning",
				confirm: "Select",
				cancel: "Cancel",
			},
		};
		const info = meta[modal.kind];
		return this.renderModalListScreen(width, height, tiny, info.title, info.right, info.tone, rows, [
			{
				key: primaryKeyText("tui.select.confirm"),
				label: info.confirm,
				onPress: () => this.activateModalSelection(),
			},
			{ key: primaryKeyText("tui.select.cancel"), label: info.cancel, onPress: () => this.handleCancel() },
		]);
	}

	private choosePairingAccess(status: RemoteStatus, access: IrohRemoteAccessPresetName): void {
		const currentWorkspace = this.options.getCurrentWorkspaceName();
		const match = status.workspaces.find((workspace) => workspace.name === currentWorkspace);
		if (match) {
			void this.beginPairing(match.name, access);
		} else if (status.workspaces.length === 1) {
			void this.beginPairing(status.workspaces[0]!.name, access);
		} else if (status.workspaces.length > 1 && this.view.kind === "online") {
			this.view = { ...this.view, modal: { kind: "workspace-picker", access } };
			this.modalSelectedKey = `workspace:${status.workspaces[0]!.name}`;
			this.modalScrollOffset = 0;
			this.manualModalScroll = false;
		}
	}

	// ============================================================================
	// Pairing Modal (QR-First: Wide Side-by-Side, Narrow QR-First, Auto-Fallback)
	// ============================================================================

	private renderPairingModal(
		width: number,
		height: number,
		tiny: boolean,
		modal: Extract<OnlineModal, { kind: "pairing" }>,
	): RenderFrame {
		const accessLabel = ACCESS_PRESET_DETAILS[modal.access].label;
		const title = `Pair a Phone · ${modal.workspaceName} · ${accessLabel}`;
		const activeTicket =
			modal.ticket !== undefined && (modal.phase === "ticket" || modal.phase === "waiting")
				? modal.ticket
				: undefined;

		let details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined;
		let detailsError: string | undefined;
		if (activeTicket) {
			try {
				details = getIrohRemotePairingVerificationDetails(activeTicket);
			} catch (error) {
				detailsError = error instanceof Error ? error.message : String(error);
			}
		}

		let qrLines: string[] | undefined;
		let qrError: string | undefined;
		if (activeTicket) {
			try {
				qrLines = formatIrohRemoteTicketQrCode(activeTicket)
					.split("\n")
					.filter((line, index, lines) => line.length > 0 || (index > 0 && index < lines.length - 1));
			} catch (error) {
				qrError = error instanceof Error ? error.message : String(error);
			}
		}
		const textQrWidth = (qrLines ?? []).reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
		const textQrHeight = (qrLines?.length ?? 0) + PAIRING_QR_RESERVED_ROWS;
		const textQrFitsNarrow = qrLines !== undefined && textQrHeight <= height && textQrWidth <= width;

		const expiryLabel =
			details?.expiresAt !== undefined ? `Expires in ${formatCountdown(details.expiresAt)}` : undefined;
		const spinner = LOADER_FRAMES[this.spinnerFrame];
		const phaseText = {
			starting: `${spinner} Creating one-time ticket…`,
			ticket: `${spinner} Ticket ready · scan with Volt on your phone`,
			waiting: `${spinner} Scan with Volt, then compare these values before confirming`,
			completed: "Pairing complete",
			failed: "Pairing failed",
		}[modal.phase];

		// QR-first rendering when ticket is active and user hasn't switched to full details mode
		if (activeTicket && modal.qrMode === "auto") {
			// 1) Try wide side-by-side layout (QR on LEFT for Kitty/Sixel partialRows fast path, details on RIGHT)
			const wideSplit = this.tryRenderPairingWideSplit(
				width,
				height,
				modal,
				activeTicket,
				details,
				detailsError,
				qrLines,
				textQrWidth,
				phaseText,
				expiryLabel,
			);
			if (wideSplit) return wideSplit;

			// 2) Try narrow QR-first (inline image or text QR)
			const narrowQr = this.tryRenderPairingNarrowQr(
				width,
				height,
				modal,
				activeTicket,
				details,
				qrLines,
				textQrWidth,
				textQrFitsNarrow,
				expiryLabel,
			);
			if (narrowQr) return narrowQr;
		}

		// Clear cached image when not displaying an inline QR
		this.clearPairingQrImage();

		// Fallback / Details view / Starting / Completed / Failed
		const rows: DisplayRow[] = [
			{ text: `PAIR PHONE · ${modal.workspaceName} · ${accessLabel}`, tone: "accent" },
			{
				text: phaseText,
				tone: modal.phase === "failed" ? "error" : modal.phase === "completed" ? "success" : "text",
				wrap: true,
			},
		];
		if (modal.message) {
			rows.push({ text: modal.message, tone: modal.phase === "failed" ? "error" : "success", wrap: true });
		}
		if (modal.relayAccessUnavailable !== undefined && modal.phase !== "completed") {
			rows.push({
				text: `Relay access not included (${modal.relayAccessUnavailable.replace(/\.$/, "")}). The phone pairs for direct connections and can turn on relay access later.`,
				tone: "warning",
				wrap: true,
			});
		}
		if (activeTicket) {
			rows.push({ text: "" });
			if (details) {
				this.appendVerificationRows(rows, details);
			} else if (detailsError) {
				rows.push({ text: `Verification unavailable: ${detailsError}`, tone: "error", wrap: true });
			}
			rows.push({ text: "" });

			const inlineLayout = this.pairingQrImageLayout(activeTicket, width, height);
			const inlineQrFits =
				inlineLayout !== undefined &&
				this.renderPairingQrImageForLayout(activeTicket, inlineLayout, width) !== undefined;
			const qrFits = inlineQrFits || textQrFitsNarrow;
			if (qrFits) {
				rows.push({
					key: "pairing-show-qr",
					text: "Show pairing QR",
					tone: "text",
					onPress: () => this.togglePairingQrMode(),
				});
			} else if (qrError) {
				rows.push({ text: `QR unavailable: ${qrError}`, tone: "warning", wrap: true });
			} else {
				rows.push({
					text: `QR needs ${textQrWidth} columns × ${textQrHeight} rows; available: ${width} × ${height}.`,
					tone: "warning",
					wrap: true,
				});
				rows.push({ text: "Reduce the terminal font size, or use Copy pairing ticket.", tone: "dim", wrap: true });
			}
			rows.push({
				key: "pairing-copy",
				text: "Copy pairing ticket",
				tone: "text",
				onPress: () => void this.copyPairingTicket(),
			});
		}
		if (modal.recoveryBackupPath) {
			rows.push({
				text: "A recoverable daemon-state backup is available from before the endpoint failure.",
				tone: "warning",
				wrap: true,
			});
			rows.push({
				key: "pairing-recover",
				text: "Recover previous daemon state…",
				tone: "warning",
				onPress: () =>
					this.openConfirmModal({
						kind: "confirm-recover",
						workspaceName: modal.workspaceName,
						access: modal.access,
						backupPath: modal.recoveryBackupPath!,
					}),
			});
		}
		rows.push({
			key: "pairing-back",
			text:
				modal.phase === "completed"
					? "Return to overview"
					: modal.phase === "starting"
						? "Back to overview"
						: "Cancel pairing",
			tone: "text",
			onPress: () => this.handleCancel(),
		});

		const footerButtons: Array<{ key: string; label: string; onPress: () => void }> = [];
		if (activeTicket) {
			footerButtons.push({
				key: primaryKeyText("app.remote.copy"),
				label: "Copy ticket",
				onPress: () => void this.copyPairingTicket(),
			});
			const footerInlineLayout = this.pairingQrImageLayout(activeTicket, width, height);
			const canShowQr =
				(footerInlineLayout !== undefined &&
					this.renderPairingQrImageForLayout(activeTicket, footerInlineLayout, width) !== undefined) ||
				textQrFitsNarrow;
			if (canShowQr) {
				footerButtons.push({
					key: primaryKeyText("app.remote.toggleQr"),
					label: "Show QR",
					onPress: () => {
						this.togglePairingQrMode();
						this.options.requestRender();
					},
				});
			}
		}
		footerButtons.push({
			key: primaryKeyText("tui.select.cancel"),
			label: modal.phase === "completed" ? "Overview" : "Cancel",
			onPress: () => this.handleCancel(),
		});

		return this.renderModalListScreen(
			width,
			height,
			tiny,
			title,
			expiryLabel ?? modal.phase,
			modal.phase === "failed" ? "error" : modal.phase === "completed" ? "success" : "muted",
			rows,
			footerButtons,
		);
	}

	private tryRenderPairingWideSplit(
		width: number,
		height: number,
		modal: Extract<OnlineModal, { kind: "pairing" }>,
		ticket: string,
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined,
		detailsError: string | undefined,
		qrLines: string[] | undefined,
		textQrWidth: number,
		phaseText: string,
		expiryLabel: string | undefined,
	): RenderFrame | undefined {
		if (width < WIDE_SPLIT_MIN_WIDTH || height < 20) return undefined;
		const bodyHeight = height - PAIRING_QR_RESERVED_ROWS;
		if (bodyHeight < 12) return undefined;
		const maxQrPaneWidth = width - 4 - 1 - PAIRING_SIDE_DETAIL_MIN_WIDTH;
		if (maxQrPaneWidth < 18) return undefined;

		// Try inline Kitty/Sixel first, then Unicode text QR
		let qrPaneWidth = 0;
		let inlineQrFrame: RenderFrame | undefined;
		let inlineCols = 0;
		let inlineRows = 0;
		let useTextQr = false;

		const inlineLayout = this.pairingQrImageLayout(ticket, maxQrPaneWidth, bodyHeight + PAIRING_QR_RESERVED_ROWS);
		if (inlineLayout && inlineLayout.columns + 2 <= maxQrPaneWidth && inlineLayout.rows <= bodyHeight) {
			const candidateWidth = Math.min(maxQrPaneWidth, Math.max(inlineLayout.columns + 4, 24));
			const rendered = this.renderPairingQrImageForLayout(ticket, inlineLayout, candidateWidth);
			if (rendered) {
				inlineQrFrame = rendered.frame;
				inlineCols = rendered.columns;
				inlineRows = rendered.rows;
				qrPaneWidth = candidateWidth;
			}
		}

		if (!inlineQrFrame) {
			if (qrLines !== undefined && qrLines.length <= bodyHeight && textQrWidth + 2 <= maxQrPaneWidth) {
				useTextQr = true;
				qrPaneWidth = Math.min(maxQrPaneWidth, textQrWidth + 2);
			} else {
				return undefined;
			}
		}

		const detailWidth = width - 2 - qrPaneWidth - 1 - 2; // outer borders + left pane + divider + right padding
		const detailRows: DisplayRow[] = [];
		if (modal.message) {
			detailRows.push({ text: modal.message, tone: "success", wrap: true });
		}
		if (modal.relayAccessUnavailable !== undefined) {
			detailRows.push({
				text: `Relay access not included (${modal.relayAccessUnavailable.replace(/\.$/, "")}). The phone pairs for direct connections and can turn on relay access later.`,
				tone: "warning",
				wrap: true,
			});
		}
		if (details) {
			this.appendVerificationRows(detailRows, details);
		} else if (detailsError) {
			detailRows.push({ text: `Verification unavailable: ${detailsError}`, tone: "error", wrap: true });
		}
		detailRows.push({ text: "" });
		detailRows.push({
			key: "pairing-copy",
			text: "Copy pairing ticket",
			tone: "text",
			onPress: () => void this.copyPairingTicket(),
		});
		detailRows.push({
			key: "pairing-verification",
			text: "Full verification details",
			tone: "text",
			onPress: () => this.togglePairingQrMode(),
		});
		detailRows.push({
			key: "pairing-back",
			text: "Cancel pairing",
			tone: "text",
			onPress: () => this.handleCancel(),
		});

		const wrappedDetail = this.expandWrappedRows(detailRows, detailWidth);
		this.lastModalRows = wrappedDetail;
		this.lastModalPageSize = bodyHeight;
		this.ensureModalSelection(wrappedDetail);
		const selectedIdx = wrappedDetail.findIndex((r) => r.key === this.modalSelectedKey);
		const maxOffset = Math.max(0, wrappedDetail.length - bodyHeight);
		if (!this.manualModalScroll && selectedIdx >= 0) {
			if (selectedIdx < this.modalScrollOffset) this.modalScrollOffset = selectedIdx;
			if (selectedIdx >= this.modalScrollOffset + bodyHeight) {
				this.modalScrollOffset = selectedIdx - bodyHeight + 1;
			}
		}
		this.modalScrollOffset = Math.max(0, Math.min(this.modalScrollOffset, maxOffset));

		const border = (text: string) => theme.fg("borderAccent", text);
		const mutedBorder = (text: string) => theme.fg("borderMuted", text);

		// Row 0: top border (strictly above image.top)
		const topRightText = expiryLabel ?? "One-time ticket";
		const topRight = ` ${topRightText} ─`;
		const maxTopTitle = Math.max(8, width - 2 - visibleWidth(topRight) - 4);
		const topTitle = `─ ${truncateToWidth(sanitizeTerminalText(`Pair a Phone · ${modal.workspaceName} · ${ACCESS_PRESET_DETAILS[modal.access].label}`), maxTopTitle, "…")} `;
		const topGap = Math.max(1, width - 2 - visibleWidth(topTitle) - visibleWidth(topRight));
		const row0 = truncateToWidth(
			`${border("╭")}${border(topTitle)}${border("─".repeat(topGap))}${theme.fg("muted", ` ${topRightText} `)}${border("─╮")}`,
			width,
			"",
		);

		// Row 1: live spinner & status (strictly above image.top so Kitty/Sixel never redraws on tick!)
		const row1 = truncateToWidth(
			`${border("│")} ${padToWidth(theme.fg("text", sanitizeTerminalText(phaseText)), width - 4)} ${border("│")}`,
			width,
			"",
		);

		// Row 2: split divider
		const row2 = truncateToWidth(
			`${border("├")}${mutedBorder("─".repeat(qrPaneWidth))}${mutedBorder("┬")}${mutedBorder("─".repeat(width - 3 - qrPaneWidth))}${border("┤")}`,
			width,
			"",
		);

		// Body rows (Rows 3 .. 3 + bodyHeight - 1): left pane static spaces (or text QR), right pane details + buttons
		const bodyTop = 3;
		const lines: string[] = [row0, row1, row2];
		const buttons: InlineButton[] = [];
		const images: RenderFrame["images"] = [];

		const qrRows = inlineQrFrame ? inlineRows : useTextQr && qrLines ? qrLines.length : 0;
		const qrPadTop = qrRows > 0 && bodyHeight > qrRows ? 1 : 0;
		const qrPadLeft = inlineQrFrame
			? Math.max(0, Math.floor((qrPaneWidth - inlineCols) / 2))
			: useTextQr
				? Math.max(0, Math.floor((qrPaneWidth - textQrWidth) / 2))
				: 0;

		if (inlineQrFrame) {
			const translated = translateRenderFrame(inlineQrFrame, bodyTop + qrPadTop, 1 + qrPadLeft);
			for (const img of translated.images) (images as Array<RenderFrame["images"][number]>).push(img);
		}

		for (let i = 0; i < bodyHeight; i++) {
			let leftText = " ".repeat(qrPaneWidth);
			if (useTextQr && qrLines) {
				const qrIdx = i - qrPadTop;
				if (qrIdx >= 0 && qrIdx < qrLines.length) {
					const rawQr = qrLines[qrIdx]!;
					const padR = Math.max(0, qrPaneWidth - qrPadLeft - visibleWidth(rawQr));
					leftText = `${" ".repeat(qrPadLeft)}${rawQr}${" ".repeat(padR)}`;
				}
			}

			const detailRow = wrappedDetail[this.modalScrollOffset + i];
			const rightContent = detailRow
				? this.renderDisplayRow(detailRow, detailWidth, detailRow.key === this.modalSelectedKey, true)
				: "";
			if (detailRow?.onPress) {
				buttons.push({
					x: 1 + qrPaneWidth + 2,
					y: bodyTop + i,
					width: detailWidth,
					onPress: () => {
						if (detailRow.key) this.modalSelectedKey = detailRow.key;
						detailRow.onPress?.();
						this.options.requestRender();
					},
				});
			}

			const line = `${border("│")}${leftText}${mutedBorder("│")} ${padToWidth(rightContent, detailWidth)} ${border("│")}`;
			lines.push(truncateToWidth(line, width, ""));
		}

		// Footer row + bottom border
		const footerItems: InlineRowItem[] = [
			this.makeFooterButton(primaryKeyText("app.remote.copy"), "Copy ticket", () => void this.copyPairingTicket()),
			this.makeFooterButton(primaryKeyText("app.remote.toggleQr"), "Full details", () => {
				this.togglePairingQrMode();
				this.options.requestRender();
			}),
			this.makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel pairing", () => this.handleCancel()),
		];
		const footerRowFrame = buildInlineRow(footerItems, width - 4);
		const footerY = lines.length;
		lines.push(
			truncateToWidth(
				`${border("│")} ${padToWidth(footerRowFrame.lines[0] ?? "", width - 4)} ${border("│")}`,
				width,
				"",
			),
		);
		for (const btn of getInlineButtons(footerRowFrame)) {
			buttons.push({ ...btn, x: btn.x + 2, y: footerY, width: Math.min(btn.width, width - 4 - btn.x) });
		}
		lines.push(truncateToWidth(`${border("╰")}${border("─".repeat(width - 2))}${border("╯")}`, width, ""));

		const frame = createRenderFrame(lines.slice(0, height), images);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	private tryRenderPairingNarrowQr(
		width: number,
		height: number,
		modal: Extract<OnlineModal, { kind: "pairing" }>,
		ticket: string,
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails> | undefined,
		qrLines: string[] | undefined,
		textQrWidth: number,
		textQrFitsNarrow: boolean,
		expiryLabel: string | undefined,
	): RenderFrame | undefined {
		const inlineLayout = this.pairingQrImageLayout(ticket, width, height);
		const inlineRendered = inlineLayout ? this.renderPairingQrImageForLayout(ticket, inlineLayout, width) : undefined;
		if (!inlineRendered && !textQrFitsNarrow) return undefined;

		const titleRow = theme.bold(
			theme.fg("accent", `PAIR QR · ${modal.workspaceName} · ${ACCESS_PRESET_DETAILS[modal.access].label}`),
		);
		const statusMeta = `${LOADER_FRAMES[this.spinnerFrame]} ${expiryLabel ?? "Scan with Volt"}${modal.relayAccessUnavailable !== undefined ? " · Direct-only" : ""}${details ? ` · ${details.hostFingerprint}` : ""}`;
		const headerLine = truncateToWidth(
			` ${titleRow}  ${theme.fg("muted", sanitizeTerminalText(statusMeta))}`,
			width,
			"…",
		);

		const actionRows: DisplayRow[] = [
			{
				key: "pairing-verification",
				text: "Show verification details",
				tone: "text",
				onPress: () => this.togglePairingQrMode(),
			},
			{
				key: "pairing-copy",
				text: modal.message === "Pairing ticket copied" ? "Copy pairing ticket (copied)" : "Copy pairing ticket",
				tone: modal.message === "Pairing ticket copied" ? "success" : "text",
				onPress: () => void this.copyPairingTicket(),
			},
			{
				key: "pairing-back",
				text: "Cancel pairing",
				tone: "text",
				onPress: () => this.handleCancel(),
			},
		];
		this.lastModalRows = actionRows;
		this.lastModalPageSize = actionRows.length;
		this.ensureModalSelection(actionRows);

		const footerItems: InlineRowItem[] = [
			this.makeFooterButton(primaryKeyText("app.remote.toggleQr"), "Details", () => {
				this.togglePairingQrMode();
				this.options.requestRender();
			}),
			this.makeFooterButton(primaryKeyText("app.remote.copy"), "Copy", () => void this.copyPairingTicket()),
			this.makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel", () => this.handleCancel()),
		];
		const footerFrame = buildInlineRow(footerItems, width, { prefix: " " });

		const bodyHeight = Math.max(0, height - 1 - actionRows.length - 1); // header + actions + footer = 5 reserved rows
		let qrBlock: RenderFrame;
		if (inlineRendered) {
			const padLeft = Math.max(0, Math.floor((width - inlineRendered.columns) / 2));
			const translated = translateRenderFrame(inlineRendered.frame, 0, padLeft);
			const qrLinesPadded = [...translated.lines];
			while (qrLinesPadded.length < bodyHeight) qrLinesPadded.push("");
			qrBlock = createRenderFrame(qrLinesPadded.slice(0, bodyHeight), translated.images);
		} else {
			const rawLines = qrLines ?? [];
			const padLeft = textQrWidth < width ? Math.floor((width - textQrWidth) / 2) : 0;
			const centered = rawLines.map((line) => (padLeft > 0 ? `${" ".repeat(padLeft)}${line}` : line));
			while (centered.length < bodyHeight) centered.push("");
			qrBlock = createRenderFrame(centered.slice(0, bodyHeight));
		}

		const actionLines: string[] = [];
		const actionButtons: InlineButton[] = [];
		for (const [idx, row] of actionRows.entries()) {
			actionLines.push(this.renderDisplayRow(row, width, row.key === this.modalSelectedKey, true));
			if (row.onPress) {
				actionButtons.push({
					x: 0,
					y: idx,
					width,
					onPress: () => {
						if (row.key) this.modalSelectedKey = row.key;
						row.onPress?.();
						this.options.requestRender();
					},
				});
			}
		}
		const actionFrame = withInlineButtons(createRenderFrame(actionLines), actionButtons);

		return concatRenderFrames([createRenderFrame([headerLine]), qrBlock, actionFrame, footerFrame]);
	}

	private appendVerificationRows(
		rows: DisplayRow[],
		details: ReturnType<typeof getIrohRemotePairingVerificationDetails>,
	): void {
		const addDetail = (label: string, value: string | string[]): void => {
			rows.push({ text: label, tone: "dim" });
			for (const item of typeof value === "string" ? [value] : value) {
				rows.push({ text: item, tone: "text", wrap: true });
			}
		};
		addDetail("Fingerprint", details.hostFingerprint);
		addDetail("Host ID", details.hostNodeId);
		addDetail("Workspace", details.workspace);
		addDetail("Relay mode", details.relayMode);
		addDetail("HTTPS relay origins", details.relayOrigins.length === 0 ? "none" : details.relayOrigins);
		addDetail(
			"Expires (UTC)",
			details.expiresAt === undefined ? "not specified" : new Date(details.expiresAt).toISOString(),
		);
	}

	// ============================================================================
	// Inline QR Image Layout & Caching (Pixel-Exact 1:1)
	// ============================================================================

	private getPairingQrCode(ticket: string): IrohRemoteTicketQrCode {
		if (this.pairingQrCode?.ticket === ticket) return this.pairingQrCode.qrCode;
		this.clearPairingQrImage(true);
		const qrCode = createIrohRemoteTicketQrCode(ticket);
		this.pairingQrCode = { ticket, qrCode };
		return qrCode;
	}

	private pairingQrImageLayout(
		ticket: string | undefined,
		width: number,
		height: number,
	): PairingQrImageLayout | undefined {
		if (!ticket || !supportsInlinePairingQr() || width <= 2 || height <= PAIRING_QR_RESERVED_ROWS) return undefined;
		let qrCode: IrohRemoteTicketQrCode;
		try {
			qrCode = this.getPairingQrCode(ticket);
		} catch {
			return undefined;
		}
		const cells = getCellDimensions();
		const sideModules = qrCode.size + IROH_REMOTE_QR_QUIET_ZONE_MODULES * 2;
		const availablePx = Math.min((width - 2) * cells.widthPx, (height - PAIRING_QR_RESERVED_ROWS) * cells.heightPx);
		const modulePixels = Math.min(PAIRING_QR_MAX_MODULE_PIXELS, Math.floor(availablePx / sideModules));
		if (modulePixels < PAIRING_QR_MIN_MODULE_PIXELS) return undefined;
		const columns = Math.ceil((sideModules * modulePixels) / cells.widthPx);
		const rows = Math.ceil((sideModules * modulePixels) / cells.heightPx);
		return { qrCode, modulePixels, columns, rows, widthPx: columns * cells.widthPx, heightPx: rows * cells.heightPx };
	}

	private renderPairingQrImageForLayout(
		ticket: string,
		layout: PairingQrImageLayout,
		renderWidth: number,
	): { frame: RenderFrame; columns: number; rows: number } | undefined {
		const { columns, rows, modulePixels, widthPx, heightPx } = layout;
		const imageKey = `${ticket}\0${modulePixels}\0${columns}x${rows}\0${widthPx}x${heightPx}`;
		if (this.pairingQrImage?.key !== imageKey) {
			this.clearPairingQrImage();
			this.pairingQrImage = {
				key: imageKey,
				image: new Image(
					encodeIrohRemoteTicketQrCodePng(layout.qrCode, { modulePixels, widthPx, heightPx }),
					"image/png",
					{ fallbackColor: (value) => theme.fg("muted", value) },
					{ maxWidthCells: columns, maxHeightCells: rows, filename: "pairing-qr.png" },
					{ widthPx, heightPx },
				),
			};
		}
		const imageFrame = this.pairingQrImage.image.render(Math.max(renderWidth, columns + 2));
		const placement = imageFrame.images[0];
		if (!placement) return undefined;
		return { frame: imageFrame, columns: placement.columns, rows: placement.rows };
	}

	private clearPairingQrImage(clearQrCode = false): void {
		this.pairingQrImage?.image.dispose();
		this.pairingQrImage = undefined;
		if (clearQrCode) this.pairingQrCode = undefined;
	}

	// ============================================================================
	// Shared Framing, Row Rendering & Footer Helpers
	// ============================================================================

	private renderModalListScreen(
		width: number,
		height: number,
		tiny: boolean,
		title: string,
		rightLabel: string,
		rightTone: RowTone,
		rawRows: DisplayRow[],
		footerButtons: Array<{ key: string; label: string; onPress: () => void }>,
	): RenderFrame {
		const contentWidth = tiny ? width : width - 4;
		const footerItems = footerButtons.map((b) => this.makeFooterButton(b.key, b.label, b.onPress));
		const footerFrame = tiny
			? buildInlineRow(footerItems, contentWidth)
			: sliceRenderFrame(wrapInlineRows(footerItems, contentWidth), 0, 2);
		const chromeRows = tiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length;
		const bodyHeight = Math.max(1, height - chromeRows);

		const rows = this.expandWrappedRows(rawRows, contentWidth);
		this.lastModalRows = rows;
		this.lastModalPageSize = bodyHeight;
		this.ensureModalSelection(rows);

		const selectedIdx = rows.findIndex((row) => row.key === this.modalSelectedKey);
		const maxOffset = Math.max(0, rows.length - bodyHeight);
		if (!this.manualModalScroll && selectedIdx >= 0) {
			if (selectedIdx < this.modalScrollOffset) this.modalScrollOffset = selectedIdx;
			if (selectedIdx >= this.modalScrollOffset + bodyHeight) {
				this.modalScrollOffset = selectedIdx - bodyHeight + 1;
			}
		}
		this.modalScrollOffset = Math.max(0, Math.min(this.modalScrollOffset, maxOffset));

		return this.renderFramedList({
			width,
			height,
			tiny,
			title,
			rightLabel,
			rightTone,
			rows,
			scrollOffset: this.modalScrollOffset,
			selectedKey: this.modalSelectedKey,
			footerFrame,
			onRowClick: (row) => {
				if (row.key) this.modalSelectedKey = row.key;
				row.onPress?.();
				this.options.requestRender();
			},
		});
	}

	private renderSimpleScreen(
		width: number,
		height: number,
		tiny: boolean,
		title: string,
		rightLabel: string,
		rightTone: RowTone,
		rows: DisplayRow[],
		footerButtons: Array<{ key: string; label: string; onPress: () => void }>,
	): RenderFrame {
		return this.renderModalListScreen(width, height, tiny, title, rightLabel, rightTone, rows, footerButtons);
	}

	private renderFramedList(options: {
		width: number;
		height: number;
		tiny: boolean;
		title: string;
		rightLabel: string;
		rightTone: RowTone;
		rows: DisplayRow[];
		scrollOffset: number;
		selectedKey: string;
		footerFrame: RenderFrame;
		onRowClick: (row: DisplayRow) => void;
	}): RenderFrame {
		const {
			width,
			height,
			tiny,
			title,
			rightLabel,
			rightTone,
			rows,
			scrollOffset,
			selectedKey,
			footerFrame,
			onRowClick,
		} = options;
		const contentWidth = tiny ? width : width - 4;
		const footerRows = footerFrame.lines.length;
		const bodyHeight = Math.max(1, height - (tiny ? 1 + footerRows : 3 + footerRows));
		const lines: string[] = [];
		const buttons: InlineButton[] = [];

		if (tiny) {
			const headerText = `${theme.bold(theme.fg("accent", title))} ${theme.fg(rightTone, rightLabel)}`;
			lines.push(truncateToWidth(headerText, width, ""));
			for (let i = 0; i < bodyHeight; i++) {
				const row = rows[scrollOffset + i];
				lines.push(row ? this.renderDisplayRow(row, width, row.key === selectedKey, true) : "");
				if (row?.onPress) {
					buttons.push({ x: 0, y: i + 1, width, onPress: () => onRowClick(row) });
				}
			}
			const footerStartY = lines.length;
			for (const fLine of footerFrame.lines) lines.push(truncateToWidth(fLine, width, ""));
			for (const btn of getInlineButtons(footerFrame)) {
				buttons.push({ ...btn, y: btn.y + footerStartY, width: Math.min(btn.width, width - btn.x) });
			}
			const frame = createRenderFrame(lines.slice(0, height));
			return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
		}

		const border = (text: string) => theme.fg("borderAccent", text);
		const rightBadge = rightLabel ? ` ${sanitizeTerminalText(rightLabel)} ` : "";
		const maxTitleWidth = Math.max(6, width - 2 - visibleWidth(rightBadge) - (rightBadge ? 5 : 4));
		const leftTitle = `─ ${truncateToWidth(sanitizeTerminalText(title), maxTitleWidth, "…")} `;
		const topGap = Math.max(1, width - 2 - visibleWidth(leftTitle) - visibleWidth(rightBadge) - (rightBadge ? 1 : 0));
		lines.push(
			truncateToWidth(
				`${border("╭")}${border(leftTitle)}${border("─".repeat(topGap))}${rightBadge ? `${theme.fg(rightTone, rightBadge)}${border("─")}` : ""}${border("╮")}`,
				width,
				"",
			),
		);

		for (let i = 0; i < bodyHeight; i++) {
			const row = rows[scrollOffset + i];
			const rendered = row ? this.renderDisplayRow(row, contentWidth, row.key === selectedKey, true) : "";
			if (row?.onPress) {
				buttons.push({
					x: 2,
					y: i + 1,
					width: contentWidth,
					onPress: () => onRowClick(row),
				});
			}
			lines.push(truncateToWidth(`${border("│")} ${padToWidth(rendered, contentWidth)} ${border("│")}`, width, ""));
		}

		lines.push(truncateToWidth(`${border("├")}${border("─".repeat(width - 2))}${border("┤")}`, width, ""));
		const footerStartY = lines.length;
		for (const fLine of footerFrame.lines) {
			lines.push(truncateToWidth(`${border("│")} ${padToWidth(fLine, contentWidth)} ${border("│")}`, width, ""));
		}
		for (const btn of getInlineButtons(footerFrame)) {
			if (btn.x < contentWidth) {
				buttons.push({
					...btn,
					x: btn.x + 2,
					y: btn.y + footerStartY,
					width: Math.min(btn.width, contentWidth - btn.x),
				});
			}
		}
		lines.push(truncateToWidth(`${border("╰")}${border("─".repeat(width - 2))}${border("╯")}`, width, ""));
		const frame = createRenderFrame(lines.slice(0, height));
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	private renderMasterDetailFooter(width: number, status: RemoteStatus, wide: boolean): RenderFrame {
		const items: InlineRowItem[] = [];
		if (wide) {
			items.push(
				this.makeFooterButton(primaryKeyText("tui.focus.next"), "Switch pane", () => {
					this.focusedPane = this.focusedPane === "rail" ? "detail" : "rail";
					this.options.requestRender();
				}),
			);
		} else if (this.focusedPane === "rail") {
			items.push(
				this.makeFooterButton(primaryKeyText("tui.select.confirm"), "Open", () => {
					this.enterDetailPane();
					this.options.requestRender();
				}),
			);
		} else {
			items.push(
				this.makeFooterButton(primaryKeyText("tui.select.cancel"), "Back", () => {
					this.focusedPane = "rail";
					this.options.requestRender();
				}),
			);
		}

		if (supportsSafePairing(status) && status.workspaces.length > 0) {
			items.push(
				this.makeFooterButton(primaryKeyText("app.remote.pair"), "Pair", () => {
					this.openAccessPicker();
					this.options.requestRender();
				}),
			);
		}
		if (relayAccessNeedsRecovery(status)) {
			items.push(
				this.makeFooterButton(primaryKeyText("app.remote.checkRelay"), "Check relay", () => {
					void this.checkRelayAccess();
				}),
			);
		}
		items.push(
			this.makeFooterButton(
				primaryKeyText("app.remote.keepAwake"),
				`Awake: ${formatKeepAwakeSummary(status.keepAwake).short}`,
				() => void this.toggleKeepAwake(),
			),
		);
		items.push(
			this.makeFooterButton(primaryKeyText("app.remote.refresh"), "Refresh", () => {
				void this.refresh();
			}),
		);
		if (wide || this.focusedPane === "rail") {
			items.push(
				this.makeFooterButton(primaryKeyText("tui.select.cancel"), "Close", () => {
					this.options.onClose();
				}),
			);
		}
		return buildInlineRow(items, width);
	}

	private makeFooterButton(key: string, label: string, onPress: () => void): InlineRowItem {
		return {
			text: keyBracketButton(key, label),
			hoverStyle: pillHoverStyle,
			onPress,
		};
	}

	private detailPaneTitle(status: RemoteStatus): string {
		if (this.selectedEntity.kind === "status") return "Status & Relay";
		if (this.selectedEntity.kind === "diagnostics") return "Diagnostics · Policy & Workers";
		if (this.selectedEntity.kind === "device") {
			const id = this.selectedEntity.clientNodeId;
			const client = status.clients.find((c) => c.clientNodeId === id);
			return `Paired Device · ${client?.label || "Unnamed phone"}`;
		}
		if (this.selectedEntity.kind === "revoked") {
			const id = this.selectedEntity.clientNodeId;
			const client = status.revokedClients.find((c) => c.clientNodeId === id);
			return `Revoked Device · ${client?.label || "Unnamed phone"}`;
		}
		return `Workspace · ${this.selectedEntity.name}`;
	}

	private detailRightBadge(status: RemoteStatus): string {
		if (this.selectedEntity.kind === "device") {
			const id = this.selectedEntity.clientNodeId;
			const client = status.clients.find((c) => c.clientNodeId === id);
			return client ? `rev ${client.rpcGrant.revision}` : "";
		}
		return this.statusSummaryBadge(status).text;
	}

	private statusSummaryBadge(status: RemoteStatus): { text: string; tone: RowTone } {
		const relay = status.relayCredential;
		const stateLabel =
			status.remoteTransport?.state !== "ready"
				? (status.remoteTransport?.state ?? "unavailable")
				: relay
					? RELAY_CREDENTIAL_DETAILS[relay.state].label
					: "Ready";
		const unavailable =
			status.remoteTransport?.state !== "ready" || (relay !== undefined && relay.state !== "active");
		return {
			text: `${stateLabel} · ${status.phoneConnections} phone${status.phoneConnections === 1 ? "" : "s"}`,
			tone: unavailable ? "warning" : "muted",
		};
	}

	private expandWrappedRows(rows: DisplayRow[], width: number): DisplayRow[] {
		const wrapWidth = Math.max(1, width - 2);
		return rows.flatMap((row) => {
			if (!row.wrap) return [row];
			const safeText = sanitizeTerminalText(row.text);
			return wrapTextWithAnsi(safeText, wrapWidth).map((text, index) => ({
				...row,
				...(index === 0 ? {} : { key: undefined, onPress: undefined, badge: undefined }),
				text,
			}));
		});
	}

	private ensureDetailSelection(rows: DisplayRow[]): void {
		if (rows.some((row) => row.key === this.detailSelectedKey)) return;
		this.detailSelectedKey = rows.find((row) => row.key)?.key ?? "";
	}

	private ensureModalSelection(rows: DisplayRow[]): void {
		if (rows.some((row) => row.key === this.modalSelectedKey)) return;
		this.modalSelectedKey = rows.find((row) => row.key)?.key ?? "";
	}

	private renderDisplayRow(
		row: DisplayRow,
		width: number,
		selected: boolean,
		activePane: boolean,
		maxBadgeSpan?: number,
	): string {
		if (row.raw) return truncateToWidth(row.text, width, "");
		if (row.text === "" && !row.badge) return "";
		const marker = row.key ? (selected ? (activePane ? "› " : "▸ ") : "  ") : "  ";
		const safeText = sanitizeTerminalText(row.text);
		const color = row.tone ?? "text";
		let content: string;
		if (row.badge && width >= 18) {
			const span = maxBadgeSpan !== undefined ? Math.min(width, maxBadgeSpan) : width;
			const safeBadge = sanitizeTerminalText(row.badge);
			const badgeWidth = visibleWidth(safeBadge);
			const maxLeft = Math.max(1, span - badgeWidth - 1);
			const leftFitted = truncateToWidth(`${marker}${safeText}`, maxLeft, "…");
			const gap = Math.max(1, span - visibleWidth(leftFitted) - badgeWidth);
			const leftStyled = theme.fg(color, leftFitted);
			const badgeStyled = theme.fg(row.badgeTone ?? "muted", safeBadge);
			content = `${leftStyled}${" ".repeat(gap)}${badgeStyled}`;
		} else {
			content = theme.fg(color, truncateToWidth(`${marker}${safeText}`, width, "…"));
		}
		if (selected) {
			const padded = padToWidth(content, width);
			return activePane ? theme.bg("selectedBg", padded) : theme.fg("accent", padded);
		}
		return truncateToWidth(content, width, "");
	}
}
