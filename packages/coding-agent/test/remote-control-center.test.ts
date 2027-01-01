import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CellDimensions,
	getCapabilities,
	getCellDimensions,
	getInlineButtons,
	getKeybindings,
	setCapabilities,
	setCellDimensions,
	setKeybindings,
	type TerminalCapabilities,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { createIrohRemotePresetAccess, type IrohRemoteAccessPresetName } from "../src/core/remote/iroh/access-grant.ts";
import { DEFAULT_IROH_REMOTE_ALLOW_TOOLS, IROH_REMOTE_ALPN } from "../src/core/remote/iroh/protocol.ts";
import {
	createIrohRemoteTicketQrCode,
	formatIrohRemoteTicketQrCode,
	IROH_REMOTE_QR_QUIET_ZONE_MODULES,
} from "../src/core/remote/iroh/qr.ts";
import { encodeIrohRemoteTicketPayload } from "../src/core/remote/iroh/ticket.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import type {
	ControlClientStatus,
	ControlEvent,
	ControlKeepAwakeStatus,
	ControlRelayCredentialStatus,
	ControlResponse,
} from "../src/daemon/control-protocol.ts";
import { startControlServer } from "../src/daemon/control-server.ts";
import { createDaemonControlSocketPath, ensureDaemonDirs, getDaemonPaths } from "../src/daemon/paths.ts";
import { describeBlockedWorkspace, describeLeftoverRemoteAllowTools } from "../src/daemon/remote-tool-status.ts";
import { ensureDaemonRunning, probeDaemon, waitForDaemonExit } from "../src/daemon/spawn.ts";
import {
	createRemoteControlBackend,
	type RemoteControlBackend,
	RemoteControlCenterComponent,
	RemoteControlRequestError,
	type RemoteControlSnapshot,
	type RemotePairingHandle,
} from "../src/modes/interactive/components/remote-control-center.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createDaemonHarness } from "./suite/daemon-harness.ts";
import { decodeRgbaPng } from "./utilities/test-images.ts";

type RemoteStatus = Extract<ControlResponse, { type: "status_result" }>;
type PairingProgress = Extract<ControlEvent, { type: "pairing_progress" }>;

const PAIRING_HOST_NODE_ID = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0")).join("");
const RPC_GRANT = createIrohRemotePresetAccess("coding").rpcGrant;

function verificationTicket(): string {
	return encodeIrohRemoteTicketPayload({
		alpn: IROH_REMOTE_ALPN,
		expiresAt: 1_800_000_000_000,
		irohTicket: "endpoint-ticket",
		nodeId: PAIRING_HOST_NODE_ID,
		relayMode: "production",
		relayUrls: ["https://relay-b.example/", "https://relay-a.example:8443"],
		relayAuthToken: "relay-auth-must-not-render",
		secret: "pairing-secret-must-not-render",
		workspace: "volt",
	});
}

function managedRelayTicket(): string {
	return encodeIrohRemoteTicketPayload({
		alpn: IROH_REMOTE_ALPN,
		expiresAt: 1_800_000_000_000,
		irohTicket: "a".repeat(150),
		nodeId: PAIRING_HOST_NODE_ID,
		relayMode: "production",
		relayUrls: ["https://relay.example/"],
		relayCredentialClaim: { claimId: "a".repeat(24), serviceUrl: "https://broker.example/" },
		secret: "s".repeat(43),
		workspace: "volt",
	});
}

function status(overrides: Partial<RemoteStatus> = {}): RemoteStatus {
	return {
		type: "status_result",
		id: "status-1",
		version: "0.80.0-test",
		protocolVersion: 1,
		pid: 42,
		startedAtMs: Date.now() - 5 * 60 * 1000,
		environment: { source: "inherited", reason: "not resolved" },
		phoneConnections: 1,
		workers: [
			{
				workerId: "worker-1",
				pid: 4242,
				state: "live",
				origin: "tui",
				workspaceName: "volt",
				sessionIds: ["session-current"],
				clients: { local: 1, remote: 1 },
				sessionClients: { sessionId: "session-current", local: 1, remote: 1 },
			},
		],
		remoteTransport: { state: "ready", wrapperVersion: "1.1.1-volt.2" },
		workspaces: [{ name: "volt", path: "/tmp/volt" }],
		clients: [
			{
				clientNodeId: "phone-node-1234567890",
				label: "Jordan's iPhone",
				pairedAtMs: Date.now() - 60_000,
				lastSeenAtMs: Date.now() - 5_000,
				allowedTools: ["read", "bash"],
				usesDefaultTools: false,
				rpcGrant: RPC_GRANT,
			},
		],
		revokedClients: [],
		remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 30 * 60 * 1000 },
		keepAwake: { enabled: false, state: "disabled" },
		...overrides,
	};
}

class FakeBackend implements RemoteControlBackend {
	snapshot: RemoteControlSnapshot;
	nextSnapshot: RemoteControlSnapshot | undefined;
	loadCalls: (string | undefined)[] = [];
	startCalls = 0;
	regenerateCalls = 0;
	recoverCalls: string[] = [];
	registerCalls: string[] = [];
	registerError: Error | undefined;
	registerName = "volt";
	unregisterCalls: string[] = [];
	unregisterError: Error | undefined;
	accessUpdateCalls: Array<{ clientNodeId: string; expectedRevision: number; access: IrohRemoteAccessPresetName }> =
		[];
	accessUpdateError: Error | undefined;
	keepAwakeCalls: boolean[] = [];
	keepAwakeResult: ControlKeepAwakeStatus | undefined;
	keepAwakeError: Error | undefined;
	revokeCalls: string[] = [];
	resetCalls = 0;
	resetError: Error | undefined;
	resetPending: Promise<void> | undefined;
	repairApprovalCalls: string[] = [];
	checkCalls = 0;
	checkError: Error | undefined;
	/** Relay access reported after a successful check; unchanged when undefined. */
	checkResult: ControlRelayCredentialStatus | undefined;
	pairWorkspace: string | undefined;
	pairAccess: IrohRemoteAccessPresetName | undefined;
	pairingProgress: ((event: PairingProgress) => void) | undefined;
	closeCalls = 0;
	pairDisposeCalls = 0;
	private readonly listeners = new Set<(event: ControlEvent) => void>();

	constructor(snapshot: RemoteControlSnapshot) {
		this.snapshot = snapshot;
	}

	emitEvent(event: ControlEvent): void {
		for (const listener of [...this.listeners]) listener(event);
	}

	subscribeEvents(handler: (event: ControlEvent) => void): () => void {
		this.listeners.add(handler);
		return () => {
			this.listeners.delete(handler);
		};
	}

	async load(sessionId?: string): Promise<RemoteControlSnapshot> {
		this.loadCalls.push(sessionId);
		if (this.nextSnapshot) {
			this.snapshot = this.nextSnapshot;
			this.nextSnapshot = undefined;
		}
		return this.snapshot;
	}

	async startDaemon(): Promise<void> {
		this.startCalls++;
	}

	async regenerateState(): Promise<{ backupPath: string }> {
		this.regenerateCalls++;
		return { backupPath: "/tmp/state.json.invalid-1" };
	}

	async findRecoveryBackup(): Promise<{ path: string; preservedIdentity: boolean } | undefined> {
		return undefined;
	}

	async recoverStateBackup(path: string): Promise<{ preservedIdentity: boolean }> {
		this.recoverCalls.push(path);
		return { preservedIdentity: true };
	}

	async registerCurrentWorkspace(path: string): Promise<{ name: string; path: string }> {
		this.registerCalls.push(path);
		if (this.registerError) throw this.registerError;
		const workspace = { name: this.registerName, path };
		if (this.snapshot.kind === "online") {
			const existingIndex = this.snapshot.status.workspaces.findIndex((w) => w.name === workspace.name);
			const workspaces =
				existingIndex >= 0
					? this.snapshot.status.workspaces.map((w, idx) => (idx === existingIndex ? workspace : w))
					: [...this.snapshot.status.workspaces, workspace];
			this.snapshot = {
				kind: "online",
				status: { ...this.snapshot.status, workspaces },
			};
		}
		return workspace;
	}

	async unregisterWorkspace(name: string): Promise<void> {
		this.unregisterCalls.push(name);
		if (this.unregisterError) throw this.unregisterError;
		if (this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: {
					...this.snapshot.status,
					workspaces: this.snapshot.status.workspaces.filter((w) => w.name !== name),
				},
			};
		}
	}

	async updateClientAccess(
		clientNodeId: string,
		expectedRevision: number,
		access: IrohRemoteAccessPresetName,
	): Promise<ControlClientStatus> {
		this.accessUpdateCalls.push({ clientNodeId, expectedRevision, access });
		if (this.accessUpdateError) throw this.accessUpdateError;
		const preset = createIrohRemotePresetAccess(access, expectedRevision + 1);
		const tools = preset.allowedTools.length === 0 ? [] : preset.allowedTools.split(",");
		const usesDefaultTools = access === "coding" || access === "full";
		let updated: ControlClientStatus = {
			clientNodeId,
			pairedAtMs: Date.now() - 60_000,
			lastSeenAtMs: Date.now() - 5_000,
			allowedTools: tools,
			usesDefaultTools,
			rpcGrant: preset.rpcGrant,
		};
		if (this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: {
					...this.snapshot.status,
					clients: this.snapshot.status.clients.map((client) => {
						if (client.clientNodeId !== clientNodeId) return client;
						updated = { ...client, allowedTools: tools, usesDefaultTools, rpcGrant: preset.rpcGrant };
						return updated;
					}),
				},
			};
		}
		return updated;
	}

	async setKeepAwake(enabled: boolean): Promise<ControlKeepAwakeStatus> {
		this.keepAwakeCalls.push(enabled);
		if (this.keepAwakeError) throw this.keepAwakeError;
		const next: ControlKeepAwakeStatus =
			this.keepAwakeResult ??
			(enabled ? { enabled: true, state: "active", method: "caffeinate" } : { enabled: false, state: "disabled" });
		if (this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: { ...this.snapshot.status, keepAwake: next },
			};
		}
		return next;
	}

	async beginPairing(
		workspaceName: string,
		access: IrohRemoteAccessPresetName,
		onProgress: (event: PairingProgress) => void,
	): Promise<RemotePairingHandle> {
		if (this.snapshot.kind === "online") {
			const ws = this.snapshot.status.workspaces.find((candidate) => candidate.name === workspaceName);
			if (ws?.localOnly) {
				throw new RemoteControlRequestError("workspace_local_only", `Workspace ${workspaceName} is local-only`);
			}
		}
		this.pairWorkspace = workspaceName;
		this.pairAccess = access;
		this.pairingProgress = onProgress;
		return {
			requestId: "pair-1",
			dispose: () => {
				this.pairDisposeCalls++;
			},
		};
	}

	async resetRelayCredential(): Promise<void> {
		this.resetCalls++;
		await this.resetPending;
		if (this.resetError) throw this.resetError;
		if (this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: { ...this.snapshot.status, relayCredential: { state: "unpaired" } },
			};
		}
	}

	async checkRelayAccess(): Promise<void> {
		this.checkCalls++;
		if (this.checkError) throw this.checkError;
		if (this.checkResult && this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: { ...this.snapshot.status, relayCredential: this.checkResult },
			};
		}
	}

	async revokeClient(clientNodeId: string): Promise<void> {
		this.revokeCalls.push(clientNodeId);
		if (this.snapshot.kind === "online") {
			const target = this.snapshot.status.clients.find((c) => c.clientNodeId === clientNodeId);
			this.snapshot = {
				kind: "online",
				status: {
					...this.snapshot.status,
					clients: this.snapshot.status.clients.filter((c) => c.clientNodeId !== clientNodeId),
					revokedClients: target
						? [
								...this.snapshot.status.revokedClients,
								{
									clientNodeId: target.clientNodeId,
									...(target.label === undefined ? {} : { label: target.label }),
									pairedAtMs: target.pairedAtMs,
									...(target.lastSeenAtMs === undefined ? {} : { lastSeenAtMs: target.lastSeenAtMs }),
									revokedAtMs: Date.now(),
									rpcGrant: target.rpcGrant,
								},
							]
						: this.snapshot.status.revokedClients,
				},
			};
		}
	}

	async approveClientRepair(clientNodeId: string): Promise<void> {
		this.repairApprovalCalls.push(clientNodeId);
		if (this.snapshot.kind === "online") {
			this.snapshot = {
				kind: "online",
				status: {
					...this.snapshot.status,
					revokedClients: this.snapshot.status.revokedClients.map((client) =>
						client.clientNodeId === clientNodeId ? { ...client, rePairApprovedAtMs: Date.now() } : client,
					),
				},
			};
		}
	}

	async close(): Promise<void> {
		this.closeCalls++;
	}
}

class EndpointUnavailableBackend extends FakeBackend {
	override async beginPairing(): Promise<RemotePairingHandle> {
		throw new RemoteControlRequestError("iroh_unavailable", "Iroh endpoint did not become ready within 15s");
	}

	override async findRecoveryBackup(): Promise<{ path: string; preservedIdentity: boolean }> {
		return { path: "/tmp/state.json.invalid-1", preservedIdentity: true };
	}

	override async recoverStateBackup(path: string): Promise<{ preservedIdentity: boolean }> {
		this.recoverCalls.push(path);
		this.nextSnapshot = { kind: "online", status: status() };
		return { preservedIdentity: true };
	}
}

class DeferredPairBackend extends FakeBackend {
	pairCallbacks: Array<(event: PairingProgress) => void> = [];
	pairResolvers: Array<(handle: RemotePairingHandle) => void> = [];

	override beginPairing(
		workspaceName: string,
		access: IrohRemoteAccessPresetName,
		onProgress: (event: PairingProgress) => void,
	): Promise<RemotePairingHandle> {
		this.pairWorkspace = workspaceName;
		this.pairAccess = access;
		this.pairCallbacks.push(onProgress);
		return new Promise((resolve) => this.pairResolvers.push(resolve));
	}

	resolvePair(index: number): void {
		this.pairResolvers[index]?.({ requestId: `pair-${index}`, dispose: () => this.pairDisposeCalls++ });
	}
}

function createComponent(backend: RemoteControlBackend, rows = 36, currentPath = "/tmp/volt") {
	let currentSessionId: string | undefined = "session-current";
	const requestRender = vi.fn();
	const onClose = vi.fn();
	const copied: string[] = [];
	const component = new RemoteControlCenterComponent(backend, {
		getTerminalRows: () => rows,
		getCurrentWorkspaceName: () => "volt",
		getCurrentWorkspacePath: () => currentPath,
		getCurrentSessionId: () => currentSessionId,
		requestRender,
		copyText: async (text) => {
			copied.push(text);
		},
		onClose,
	});
	return {
		component,
		requestRender,
		onClose,
		copied,
		setCurrentSessionId: (value: string | undefined) => {
			currentSessionId = value;
		},
		setRows: (value: number) => {
			rows = value;
		},
	};
}

async function settle(): Promise<void> {
	for (let index = 0; index < 5; index++) await Promise.resolve();
}

function renderedText(component: RemoteControlCenterComponent, width = 120): string {
	return component.render(width).lines.map(stripAnsi).join("\n");
}

/** Extract only the right detail pane text (or full text when not in wide split mode), joined into readable prose. */
function detailProse(component: RemoteControlCenterComponent, width = 120): string {
	const lines = component.render(width).lines.map(stripAnsi);
	const isSplit = lines.some((line) => line.includes("┬"));
	const extracted = lines.map((line) => {
		if (!isSplit) return line.replace(/^[│╭╰├]\s*|\s*[│╮╯┤]$/g, "").trim();
		const parts = line.split("│");
		return parts.length >= 4 ? parts[2]!.trim() : "";
	});
	return extracted.filter(Boolean).join(" ").replace(/\s+/g, " ");
}

/** Extract the left rail cell of a line when in wide split mode, or the full line in narrow mode. */
function railPart(line: string, isSplit: boolean): string {
	if (!isSplit) return line;
	const parts = line.split("│");
	return parts.length >= 4 ? parts[1]! : "";
}

/** Theme tone applied to the span containing `text` on the first matching line. */
function toneOf(component: RemoteControlCenterComponent, text: string, width = 120): string | undefined {
	const line = component.render(width).lines.find((candidate) => stripAnsi(candidate).includes(text));
	if (line === undefined) return undefined;
	for (const tone of ["success", "warning", "error"] as const) {
		const prefix = theme.fg(tone, "\0").split("\0")[0]!;
		const pos = line.indexOf(text);
		const prefixPos = line.lastIndexOf(prefix, pos);
		if (prefixPos !== -1) return tone;
	}
	return undefined;
}

function isActionBarButtonSelected(component: RemoteControlCenterComponent, label: string, width = 120): boolean {
	const frame = component.render(width);
	const token = `[ ${label} ]`;
	const accentPrefix = theme.fg("accent", "\0").split("\0")[0]!;
	return frame.lines.some((line) => {
		const idx = line.indexOf(token);
		if (idx < 0) return false;
		const before = line.slice(Math.max(0, idx - accentPrefix.length - 12), idx);
		return before.includes(accentPrefix);
	});
}

/** Focus the detail pane (if currently in rail) and activate a row by label prefix, or activate in a modal. */
function selectAction(component: RemoteControlCenterComponent, label: string, width = 120): void {
	const initialLines = component.render(width).lines.map(stripAnsi);
	const needle = width < 40 ? label.slice(0, Math.max(8, width - 5)) : label;

	// ActionBar confirmation dialog
	if (initialLines.some((line) => line.includes("[ Cancel ]"))) {
		for (let attempt = 0; attempt < 6; attempt++) {
			if (isActionBarButtonSelected(component, needle, width)) {
				component.handleInput("\n");
				return;
			}
			component.handleInput("\x1b[C");
		}
		throw new Error(`ActionBar button not reachable: ${label}\n--- SCREEN ---\n${renderedText(component, width)}`);
	}

	// SelectList modal (uses "→ " and wraps on Up/Down)
	if (initialLines.some((line) => line.includes("→ "))) {
		for (let attempt = 0; attempt < 20; attempt++) {
			if (renderedText(component, width).includes(`→ ${needle}`)) {
				component.handleInput("\n");
				return;
			}
			component.handleInput("\x1b[B");
		}
		throw new Error(`SelectList item not reachable: ${label}\n--- SCREEN ---\n${renderedText(component, width)}`);
	}

	const isSplit = initialLines[0]?.includes("┬") ?? false;
	const railFocused = isSplit
		? initialLines.some((line) => railPart(line, true).includes("› "))
		: initialLines.some((line) => line.includes("OVERVIEW")) &&
			!initialLines.some((line) => line.includes(`› ${label}`));
	if (railFocused) {
		component.handleInput("\t");
	}
	// Walk to top of selectable items in current pane/modal, then walk down.
	for (let up = 0; up < 25; up++) component.handleInput("\x1b[A");
	for (let attempt = 0; attempt < 40; attempt++) {
		const text = renderedText(component, width);
		if (text.includes(`› ${needle}`)) {
			component.handleInput("\n");
			return;
		}
		component.handleInput("\x1b[B");
	}
	throw new Error(`Action not reachable: ${label}\n--- SCREEN ---\n${renderedText(component, width)}`);
}

/** Select an entity in the left rail by substring (without entering detail pane unless `open` is true). */
function selectRailEntity(component: RemoteControlCenterComponent, label: string, width = 120, open = false): void {
	const initialLines = component.render(width).lines.map(stripAnsi);
	const isSplit = initialLines[0]?.includes("┬") ?? false;
	if (isSplit && !initialLines.some((line) => railPart(line, true).includes("› "))) {
		component.handleInput("\t");
	}
	// Walk up to top of rail
	for (let up = 0; up < 30; up++) component.handleInput("\x1b[A");
	for (let attempt = 0; attempt < 40; attempt++) {
		const lines = component.render(width).lines.map(stripAnsi);
		const split = lines[0]?.includes("┬") ?? false;
		if (
			lines.some((line) => {
				const cell = railPart(line, split);
				return cell.includes("› ") && cell.includes(label);
			})
		) {
			if (open) component.handleInput("\n");
			return;
		}
		component.handleInput("\x1b[B");
	}
	throw new Error(`Rail entity not reachable: ${label}\n--- SCREEN ---\n${renderedText(component, width)}`);
}

async function startPairingTicket(
	component: RemoteControlCenterComponent,
	backend: FakeBackend,
	ticket: string,
	width: number,
): Promise<void> {
	await component.start();
	component.render(width);
	component.handleInput("p");
	selectAction(component, "Coding", width);
	await settle();
	backend.pairingProgress?.({ type: "pairing_progress", requestId: "pair-1", phase: "ticket", ticket });
	component.render(width);
}

/** Decode the PNG payload carried by a Kitty graphics placement. */
function decodeKittyPng(sequence: string): { data: Buffer; width: number; height: number } {
	const base64 = sequence
		.split("\x1b\\")
		.filter((chunk) => chunk.startsWith("\x1b_G"))
		.map((chunk) => chunk.slice(chunk.indexOf(";") + 1))
		.join("");
	return decodeRgbaPng(Buffer.from(base64, "base64"));
}

describe("RemoteControlCenterComponent", () => {
	let terminalCapabilities: TerminalCapabilities;
	let cellDimensions: CellDimensions;
	let previousKeybindings: ReturnType<typeof getKeybindings>;
	const activeComponents: RemoteControlCenterComponent[] = [];

	function track<T extends { component: RemoteControlCenterComponent }>(created: T): T {
		activeComponents.push(created.component);
		return created;
	}

	beforeAll(() => {
		initTheme(undefined, false);
	});

	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(new KeybindingsManager());
		terminalCapabilities = getCapabilities();
		cellDimensions = getCellDimensions();
		// Text-QR expectations must not depend on the graphics protocol of the terminal running the tests.
		setCapabilities({ ...terminalCapabilities, images: null });
	});

	afterEach(() => {
		while (activeComponents.length > 0) activeComponents.pop()?.dispose();
		setKeybindings(previousKeybindings);
		setCapabilities(terminalCapabilities);
		setCellDimensions(cellDimensions);
	});

	it("renders daemon, worker, device, workspace, keep-awake, and headless policy status across split panes", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				remoteTransport: { state: "ready", wrapperVersion: "1.1.1-volt.2", relayConnection: "connected" },
				keepAwake: { enabled: true, state: "active", method: "caffeinate" },
			}),
		});
		const { component } = track(createComponent(backend, 45));
		await component.start();
		const text = renderedText(component, 120);

		expect(text).toContain("Remote Access");
		expect(text).toContain("Status & Relay");
		expect(text).toContain("Phone transport: ready · wrapper 1.1.1-volt.2 · home relay connected");
		expect(text).toContain("1 attached phone · 1 paired device");
		expect(text).toContain("This conversation: worker pid 4242 · live · 1 terminal, 1 phone attached");
		expect(text).toContain("Host sleep prevention: Active (caffeinate)");
		expect(text).toContain("Jordan's iPhone");
		expect(text).toContain("volt");

		// Select device in left rail -> inspector updates live on the right
		selectRailEntity(component, "Jordan's iPhone", 120);
		const deviceText = renderedText(component, 120);
		expect(deviceText).toContain("Paired Device · Jordan's iPhone");
		expect(deviceText).toContain("Tools: read, bash");

		// Select workspace in left rail -> shows path & badges
		selectRailEntity(component, "volt", 120);
		const workspaceText = renderedText(component, 120);
		expect(workspaceText).toContain("Workspace · volt");
		expect(workspaceText).toContain("/tmp/volt");

		// Select diagnostics in left rail -> shows policy & workers
		selectRailEntity(component, "Policy & Workers", 120);
		const diagText = renderedText(component, 120);
		expect(diagText).toContain("HEADLESS POLICY");
		expect(diagText).toContain("Detached runtime retention: 30m");
	});

	it("collapses to a two-step drill-down below 100 columns and preserves selection across resize", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 24));
		await component.start();

		// Narrow rail (drillDepth = 0)
		let text = renderedText(component, 80);
		expect(text).toContain("Remote Access");
		expect(text).toContain("Jordan's iPhone");
		expect(text).not.toContain("ACCESS PRESET");

		// Select device and drill in
		selectRailEntity(component, "Jordan's iPhone", 80, true);
		text = renderedText(component, 80);
		expect(text).toContain("Remote Access › Paired Device · Jordan's iPhone");
		expect(text).toContain("ACCESS PRESET");

		// Resize to wide -> stays on the same device with right pane focused
		const wideText = renderedText(component, 120);
		expect(wideText).toContain("Paired Device · Jordan's iPhone");
		expect(wideText).toContain("ACCESS PRESET");
		expect(wideText).toContain("OVERVIEW");

		// Resize back to narrow and Esc pops back to rail without closing
		renderedText(component, 80);
		component.handleInput("\x1b");
		expect(renderedText(component, 80)).toContain("OVERVIEW");
	});

	it("updates a paired device's access preset via client_access_update and handles revision conflicts", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 42));
		await component.start();
		renderedText(component, 120);

		selectRailEntity(component, "Jordan's iPhone", 120, true);
		// Highlight Review preset -> live preview shows diff
		selectAction(component, "( ) Review", 120);
		await settle();
		expect(backend.accessUpdateCalls).toEqual([
			{ clientNodeId: "phone-node-1234567890", expectedRevision: 1, access: "review" },
		]);
		let text = renderedText(component, 120);
		expect(text).toContain("Updated Jordan's iPhone to Review (rev 2).");
		expect(text).toContain("(●) Review");

		// Simulate revision conflict on next update
		backend.accessUpdateError = new RemoteControlRequestError("revision_conflict", "revision mismatch");
		backend.nextSnapshot = {
			kind: "online",
			status: status({
				clients: [
					{
						...status().clients[0]!,
						rpcGrant: createIrohRemotePresetAccess("chat", 5).rpcGrant,
						allowedTools: [],
					},
				],
			}),
		};
		selectAction(component, "( ) Full access", 120);
		expect(renderedText(component, 120)).toContain("GRANT FULL ACCESS");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		selectAction(component, "Confirm Full access", 120);
		await settle();
		text = renderedText(component, 120);
		expect(text).toContain("Device permissions changed elsewhere; refreshed to rev 5");
		expect(toneOf(component, "Device permissions changed elsewhere", 120)).toBe("warning");
	});

	it("toggles keep-awake via hotkey and reflects live keep_awake_changed and daemon_shutdown events", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		component.handleInput("k");
		await settle();
		expect(backend.keepAwakeCalls).toEqual([true]);
		expect(renderedText(component, 120)).toContain("Host sleep prevention: Active (caffeinate)");

		// Unsolicited event from another client / phone updates live without refresh
		backend.emitEvent({
			type: "keep_awake_changed",
			keepAwake: { enabled: false, state: "disabled" },
		});
		expect(renderedText(component, 120)).toContain("Host sleep prevention: Disabled");

		// Daemon shutdown event transitions cleanly to offline view
		backend.emitEvent({ type: "daemon_shutdown" });
		const offlineText = renderedText(component, 120);
		expect(offlineText).toContain("voltd is not-running");
		expect(offlineText).toContain("voltd shut down");
	});

	it("shows local-only workspace badge and requires Cancel-default confirmation before unregistering", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "volt", path: "/tmp/volt" },
					{ name: "scratch", path: "/tmp/scratch", localOnly: true },
				],
			}),
		});
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		selectRailEntity(component, "scratch", 120, true);
		let text = renderedText(component, 120);
		expect(text).toContain("local-only");
		expect(text).toContain("Local-only: paired phones cannot see or reach this workspace");

		// Press x to open unregister confirmation -> defaults to Cancel
		component.handleInput("x");
		text = renderedText(component, 120);
		expect(text).toContain("UNREGISTER WORKSPACE");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);

		// Pressing Enter safely cancels without unregistering
		component.handleInput("\n");
		await settle();
		expect(backend.unregisterCalls).toEqual([]);

		// Open again and explicitly confirm
		component.handleInput("x");
		selectAction(component, "Confirm unregister workspace", 120);
		await settle();
		expect(backend.unregisterCalls).toEqual(["scratch"]);
		expect(renderedText(component, 120)).toContain("Unregistered workspace scratch.");
	});

	it("supports mouse inline buttons and pane-aware wheel scrolling", async () => {
		const clients = Array.from({ length: 12 }, (_, index) => ({
			clientNodeId: `phone-${index}`,
			label: `Phone ${index}`,
			pairedAtMs: Date.now(),
			lastSeenAtMs: Date.now(),
			allowedTools: ["read"],
			usesDefaultTools: false,
			rpcGrant: RPC_GRANT,
		}));
		const backend = new FakeBackend({ kind: "online", status: status({ clients }) });
		const { component } = track(createComponent(backend, 24));
		await component.start();
		const frame = component.render(120);

		// Inline buttons are registered for rail rows, quick actions, and footer
		const buttons = getInlineButtons(frame);
		expect(buttons.length).toBeGreaterThan(5);

		// Wheel on left rail (x <= 35) scrolls via ListWindow.wheelRows and syncs selection to hovered item row (Phone 1 at y=5)
		component.handleWheel({ x: 10, y: 5, screenX: 10, screenY: 5, direction: 1 });
		expect(renderedText(component, 120)).toContain("Paired Device · Phone 1");

		// Click the footer Pair button (or rail Pair button) -> opens access picker
		const pairBtn = buttons.find((btn) => {
			const line = stripAnsi(frame.lines[btn.y] ?? "");
			return line.slice(btn.x, btn.x + btn.width).includes("Pair");
		});
		expect(pairBtn).toBeDefined();
		pairBtn!.onPress();
		expect(renderedText(component, 120)).toContain("PAIR A PHONE · ACCESS");
	});

	it("respects custom user overrides for app.remote.* keybindings", async () => {
		setKeybindings(new KeybindingsManager({ "app.remote.pair": "f5" }));
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		// Old default 'p' no longer triggers pairing
		component.handleInput("p");
		expect(renderedText(component, 120)).not.toContain("PAIR A PHONE · ACCESS");

		// Custom override 'f5' (\x1b[15~) triggers pairing
		component.handleInput("\x1b[15~");
		expect(renderedText(component, 120)).toContain("PAIR A PHONE · ACCESS");
	});

	it("shows only the displayed session's attachments over the daemon control socket (#2033)", async () => {
		const harness = await createDaemonHarness();
		const backend = createRemoteControlBackend(
			{ ensure: ensureDaemonRunning, probe: (agentDir) => probeDaemon(agentDir), waitForExit: waitForDaemonExit },
			harness.agentDir,
		);
		const { component, setCurrentSessionId } = createComponent(backend, 48, harness.workspacePath);
		const check = async (sessionId: string, conversation: string, total: string) => {
			const { workers } = await harness.status();
			expect(workers).toHaveLength(1);
			expect(workers[0]).not.toHaveProperty("sessionClients");
			setCurrentSessionId(sessionId);
			await component.start();
			const statusText = renderedText(component, 180);
			expect(statusText).toContain(`This conversation: worker pid ${process.pid} · live · ${conversation} attached`);
			expect(statusText).toContain("0 attached phones · 0 paired devices · 0 revoked");

			selectRailEntity(component, "Policy & Workers", 180);
			const diagText = renderedText(component, 180);
			expect(diagText).toContain(`pid ${process.pid} · live · opened by phone · ${total} attached`);
			selectRailEntity(component, "Status & Relay", 180);
			expect((await harness.status()).workers).toEqual(workers);
		};
		try {
			const alpha = await harness.createSession();
			const first = await harness.openWorker(alpha, { attach: "local" });
			const leaveAlpha = first.worker.attach("local");
			await check(alpha.sessionId, "2 terminals, 0 phones", "2 terminals, 0 phones");

			leaveAlpha();
			const beta = await harness.createSession();
			const second = await harness.openWorker(beta, { attach: "local" });
			await check(alpha.sessionId, "1 terminal, 0 phones", "2 terminals, 0 phones");
			await check(beta.sessionId, "1 terminal, 0 phones", "2 terminals, 0 phones");

			const leavePhone = first.worker.attach("remote");
			second.worker.attach("remote");
			second.worker.attach("remote");
			await check(alpha.sessionId, "1 terminal, 1 phone", "2 terminals, 3 phones");
			await check(beta.sessionId, "1 terminal, 2 phones", "2 terminals, 3 phones");
			first.release();
			leavePhone();
			await check(alpha.sessionId, "0 terminals, 0 phones", "1 terminal, 2 phones");
		} finally {
			component.dispose();
			await harness.dispose();
		}
	});

	it("refreshes the displayed session without falling back to stale or worker-wide counts", async () => {
		const worker = {
			...status().workers[0]!,
			sessionIds: ["session-current", "other"],
			clients: { local: 3, remote: 1 },
		};
		const backend = new FakeBackend({ kind: "online", status: status({ workers: [worker] }) });
		const { component, setCurrentSessionId } = track(createComponent(backend));
		const conversation = () =>
			renderedText(component, 140)
				.split("\n")
				.find((line) => line.includes("This conversation:"));
		const refresh = async (sessionClients?: typeof worker.sessionClients) => {
			backend.nextSnapshot = { kind: "online", status: status({ workers: [{ ...worker, sessionClients }] }) };
			component.handleInput("r");
			await settle();
		};
		const prefix = "This conversation: worker pid 4242 · live · ";
		await component.start();
		expect(conversation()).toContain(`${prefix}1 terminal, 1 phone attached`);
		setCurrentSessionId("other");
		expect(conversation()).toContain(`${prefix}attachment counts unavailable`);
		await refresh({ sessionId: "other", local: 2, remote: 0 });
		expect(conversation()).toContain(`${prefix}2 terminals, 0 phones attached`);
		setCurrentSessionId("session-current");
		await refresh({ sessionId: "session-current", local: 1, remote: 0 });
		expect(conversation()).toContain(`${prefix}1 terminal, 0 phones attached`);
		await refresh();
		expect(conversation()).toContain(`${prefix}attachment counts unavailable`);
		setCurrentSessionId("missing");
		await refresh();
		expect(conversation()).toContain("This conversation: no worker reported by the daemon");
		expect(backend.loadCalls).toEqual(["session-current", "other", "session-current", "session-current", "missing"]);
	});

	describe("headless tool policy", () => {
		const BLOCKED: RemoteStatus["workspaces"] = [{ name: "volt", path: "/tmp/volt", toolsBlocked: true }];

		function withPolicy(
			policy: Partial<RemoteStatus["remotePolicy"]>,
			workspaces: RemoteStatus["workspaces"] = status().workspaces,
		): FakeBackend {
			const remotePolicy = { ...status().remotePolicy, ...policy };
			return new FakeBackend({ kind: "online", status: status({ remotePolicy, workspaces }) });
		}

		async function diagnosticsScreen(backend: FakeBackend, width = 120, rows = 45): Promise<string> {
			const { component } = track(createComponent(backend, rows));
			await component.start();
			renderedText(component, width);
			selectRailEntity(component, "Policy & Workers", width);
			return detailProse(component, width);
		}

		it("shows the phone's grant as the only source, and denied names only when there are any", async () => {
			const ordinary = await diagnosticsScreen(withPolicy({}));
			expect(ordinary).toContain("Tools: per-device grant");
			expect(ordinary).toContain("Detached runtime retention: 30m");
			expect(ordinary).not.toContain("Denied:");

			const withDenied = await diagnosticsScreen(withPolicy({ denyTools: ["bash", "deploy"] }));
			expect(withDenied).toContain("Tools: per-device grant");
			expect(withDenied).toContain("Denied: bash, deploy (not a built-in tool)");
		});

		it("shows no tools in a blocked current workspace, and the whole warning", async () => {
			const other = { name: "other", path: "/tmp/other" };
			const screen = await diagnosticsScreen(withPolicy({}, [...BLOCKED, other]));
			expect(screen).toContain("Tools: none");
			expect(screen).toContain(describeBlockedWorkspace("volt"));
		});

		it("names a blocked workspace beside the current one, whose tools it does not take", async () => {
			const old = { name: "old", path: "/tmp/old", toolsBlocked: true as const };
			const screen = await diagnosticsScreen(withPolicy({}, [...status().workspaces, old]));
			expect(screen).toContain("Tools: per-device grant");
			expect(screen).toContain(describeBlockedWorkspace("old"));
		});

		it("shows no tools and a whole warning for each leftover remote.allowTools", async () => {
			const toolsBlockedBy = ["remote.allowTools", "profiles.away.remote.allowTools"];
			const screen = await diagnosticsScreen(withPolicy({ toolsBlockedBy }));
			expect(screen).toContain("Tools: none");
			for (const path of toolsBlockedBy) expect(screen).toContain(describeLeftoverRemoteAllowTools(path));
		});

		it("stays within small viewports on every page", async () => {
			for (const [width, rows] of [
				[24, 12],
				[80, 24],
				[120, 36],
			] as const) {
				const { component } = track(
					createComponent(
						withPolicy(
							{
								denyTools: ["bash", "deploy"],
								toolsBlockedBy: ["remote.allowTools", "profiles.away.remote.allowTools"],
							},
							BLOCKED,
						),
						rows,
					),
				);
				await component.start();
				selectRailEntity(component, "Policy & Workers", width, true);
				const seen: string[] = [];
				for (let page = 0; page < 15; page++) {
					const lines = component.render(width).lines;
					expect(lines).toHaveLength(rows);
					for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
					seen.push(...lines.map((line) => stripAnsi(line).trim()));
					component.handleInput("\x1b[6~");
				}
				expect(seen.join(" ")).toContain("Tools: none");
				expect(seen.join(" ")).toContain("WORKERS");
			}
		});
	});

	it("allows pairing retries while storage-full degradation is recoverable", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				remoteTransport: {
					state: "degraded",
					reasonCode: "host_storage_full",
					message: "Computer storage is full. Free space on the computer, then retry.",
					wrapperVersion: "1.1.1-volt.2",
				},
			}),
		});
		const { component } = track(createComponent(backend, 45));
		await component.start();
		let text = renderedText(component, 120);

		expect(text).toContain("Phone transport: degraded · wrapper 1.1.1-volt.2 · host_storage_full");
		expect(text).toContain("Computer storage is full");
		expect(text).toContain("Pair a phone");
		expect(text).not.toContain("Pairing is disabled until phone transport is ready");

		component.handleInput("p");
		component.handleInput("\n");
		await settle();

		expect(backend.pairWorkspace).toBe("volt");
		expect(backend.pairAccess).toBe("coding");
		text = renderedText(component, 120);
		expect(text).toContain("PAIR PHONE · volt · Coding");
	});

	it("blocks pairing when storage-full degradation is unavailable", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				remoteTransport: {
					state: "unavailable",
					reasonCode: "host_storage_full",
					message: "Computer storage is full. Free space on the computer, then retry.",
				},
			}),
		});
		const { component } = track(createComponent(backend, 45));
		await component.start();
		const text = renderedText(component, 120);

		expect(text).toContain("Pairing is disabled until phone transport is ready");
		component.handleInput("p");
		expect(renderedText(component, 120)).not.toContain("PAIR A PHONE · ACCESS");
	});

	it.each([
		["unpaired", "Not set up", true],
		["pairing", "Setup in progress", true],
		["active", "Active", true],
		["expired", "Access expired", true],
		["subscription_inactive", "Volt Pro inactive for this computer", true],
		["revocation_pending", "Credential reset pending", true],
	] as const)("explains %s relay access separately from endpoint readiness", async (state, label, canPair) => {
		const backend = new FakeBackend({ kind: "online", status: status({ relayCredential: { state } }) });
		const { component } = track(createComponent(backend, 45));
		await component.start();
		const text = renderedText(component, 120);
		expect(text).toContain("Daemon endpoint: ready");
		expect(text).toContain(label);
		expect(text).not.toContain("Phone transport: ready");
		expect(text.includes("Pair a phone")).toBe(canPair);
		expect(text.includes("credentials and pair again…") || text.includes("credential reset and pair again…")).toBe(
			state !== "unpaired",
		);
		if (state === "subscription_inactive") {
			expect(text.replace(/\s+/g, " ")).toContain("renew or relink it");
			expect(text.replace(/\s+/g, " ")).toContain("phones still connect directly");
			expect(text).not.toContain("Restart voltd");
		}
	});

	describe("relay environment", () => {
		const STAYS = { inUse: "production", setting: "testflight", move: "reset" } as const;
		const RESTART = { inUse: "production", setting: "testflight", move: "restart" } as const;
		const screen = (component: RemoteControlCenterComponent) => detailProse(component, 140);

		it.each([
			{ remoteTransport: { state: "ready" } },
			{ remoteTransport: { state: "unavailable", reasonCode: "endpoint_start_failed" } },
		] as const)("names it without a disagreement: $remoteTransport.state", async ({ remoteTransport }) => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ remoteTransport, relayEnvironment: { inUse: "testflight" } }),
			});
			const { component } = track(createComponent(backend, 60));
			await component.start();
			expect(screen(component)).toContain("Relay environment: testflight");
			expect(screen(component)).not.toContain("remote.relay");
		});

		it("shows an enrolled computer how to move and still pairs in the environment it uses", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "active" }, relayEnvironment: STAYS }),
			});
			const { component } = track(createComponent(backend, 60));
			await component.start();
			const s = screen(component);
			for (const text of [
				"Relay environment: production",
				"`remote.relay` is `testflight`, but this computer has relay credentials for production",
				"keep `remote.relay` at `testflight`, run `volt remote credential revoke`, run `volt daemon restart`, and pair again",
				"Phones that use relay access must scan a new code",
			]) {
				expect(s).toContain(text);
			}
			component.handleInput("p");
			expect(screen(component)).toContain("PAIR A PHONE · ACCESS");
		});

		it("asks for the restart after a reset, and pairs no phone until the daemon has restarted", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "active" }, relayEnvironment: STAYS }),
			});
			const { component } = track(createComponent(backend, 60));
			await component.start();
			selectAction(component, "Reset credentials and pair again…", 140);
			expect(screen(component)).toContain(
				"a daemon restart is needed to move to testflight: run `volt daemon restart`",
			);
			expect(screen(component)).not.toContain("No daemon restart is needed");
			expect(screen(component)).not.toContain("and pair again");
			backend.nextSnapshot = {
				kind: "online",
				status: status({ relayCredential: { state: "unpaired" }, relayEnvironment: RESTART }),
			};
			selectAction(component, "Reset credentials", 140);
			await settle();

			expect(backend.resetCalls).toBe(1);
			for (const text of [
				"Relay credentials reset. Restart the daemon, then pair a phone.",
				"Relay environment: production",
				"the running daemon still uses production. Run `volt daemon restart`, then pair a phone.",
				"Pairing is disabled until the daemon restarts.",
			]) {
				expect(screen(component)).toContain(text);
			}
			expect(backend.pairWorkspace).toBeUndefined();

			backend.nextSnapshot = {
				kind: "online",
				status: status({ relayEnvironment: { inUse: "testflight", setting: "testflight" } }),
			};
			component.handleInput("r");
			await settle();
			expect(screen(component)).toContain("Relay environment: testflight");
			expect(screen(component)).not.toContain("remote.relay");
			component.handleInput("p");
			expect(screen(component)).toContain("PAIR A PHONE · ACCESS");
		});
	});

	it("defaults reset confirmation to Cancel and leaves credentials untouched", async () => {
		const backend = new FakeBackend({ kind: "online", status: status({ relayCredential: { state: "active" } }) });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		selectAction(component, "Reset credentials and pair again…", 120);
		let text = renderedText(component, 120);
		expect(text).toContain("RESET RELAY CREDENTIALS");
		expect(text).toContain("all its phones");
		expect(text).toContain("workspaces, worktrees, and conversations");
		expect(text).toContain("direct connections are NOT revoked");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		expect(backend.resetCalls).toBe(0);
		component.handleInput("\n");
		await settle();
		text = renderedText(component, 120);
		expect(text).toContain("Relay access: Active");
		expect(backend.resetCalls).toBe(0);
	});

	it("resets once after confirmation and guides a fresh pairing without restarting or revoking devices", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({ relayCredential: { state: "subscription_inactive" } }),
		});
		const { component } = track(createComponent(backend, 42));
		await component.start();
		selectAction(component, "Reset credentials and pair again…", 120);
		selectAction(component, "Reset credentials and pair again", 120);
		await settle();
		expect(backend.resetCalls).toBe(1);
		expect(backend.startCalls).toBe(0);
		expect(backend.revokeCalls).toEqual([]);
		let text = renderedText(component, 120);
		expect(text).toContain("Relay credentials reset. Choose access for the new phone.");
		expect(text).toContain("PAIR A PHONE · ACCESS");
		expect(backend.pairWorkspace).toBeUndefined();
		component.handleInput("\n");
		await settle();
		expect(backend.pairWorkspace).toBe("volt");
		expect(backend.pairAccess).toBe("coding");
		backend.pairingProgress?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "ticket",
			ticket: verificationTicket(),
		});
		text = renderedText(component, 120);
		expect(text).toContain("Copy pairing ticket");
	});

	it("offers a confirmed retry after an offline reset failure without starting pairing", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({ relayCredential: { state: "revocation_pending" } }),
		});
		backend.resetError = new Error("Broker unavailable. Retry when online.");
		const { component } = track(createComponent(backend, 42));
		await component.start();
		selectAction(component, "Retry credential reset and pair again…", 120);
		selectAction(component, "Retry reset and pair again", 120);
		await settle();
		const text = renderedText(component, 120);
		expect(text).toContain("Reset failed: Broker unavailable. Retry when online.");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		expect(backend.pairWorkspace).toBeUndefined();
		backend.resetError = undefined;
		selectAction(component, "Retry reset and pair again", 120);
		await settle();
		expect(backend.resetCalls).toBe(2);
		expect(renderedText(component, 120)).toContain("PAIR A PHONE · ACCESS");
	});

	it("reloads pending revocation status when escaping a failed reset", async () => {
		const backend = new FakeBackend({ kind: "online", status: status({ relayCredential: { state: "active" } }) });
		backend.resetError = new Error("Offline");
		const { component } = track(createComponent(backend, 42));
		await component.start();
		selectAction(component, "Reset credentials and pair again…", 120);
		selectAction(component, "Reset credentials and pair again", 120);
		await settle();
		backend.nextSnapshot = { kind: "online", status: status({ relayCredential: { state: "revocation_pending" } }) };
		component.handleInput("\x1b");
		await settle();
		const text = renderedText(component, 120);
		expect(text).toContain("Credential reset pending");
		expect(text).toContain("Retry credential reset and pair again…");
		expect(text).toContain("Pair a phone");
	});

	it("does not open pairing after the reset screen is disposed", async () => {
		const backend = new FakeBackend({ kind: "online", status: status({ relayCredential: { state: "expired" } }) });
		let finish: (() => void) | undefined;
		backend.resetPending = new Promise((resolve) => {
			finish = resolve;
		});
		const { component, requestRender } = track(createComponent(backend, 42));
		await component.start();
		selectAction(component, "Reset credentials and pair again…", 120);
		selectAction(component, "Reset credentials and pair again", 120);
		component.dispose();
		const renders = requestRender.mock.calls.length;
		finish?.();
		await settle();
		expect(requestRender).toHaveBeenCalledTimes(renders);
		expect(backend.pairWorkspace).toBeUndefined();
	});

	it("retains workspace registration guidance after reset when no workspaces exist", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({ workspaces: [], relayCredential: { state: "expired" } }),
		});
		const { component } = track(createComponent(backend, 42));
		await component.start();
		selectAction(component, "Reset credentials and pair again…", 120);
		selectAction(component, "Reset credentials and pair again", 120);
		await settle();
		const text = renderedText(component, 120);
		expect(text).toContain("Relay credentials reset. Register a workspace");
		expect(text).toContain("Register current directory");
		expect(backend.pairWorkspace).toBeUndefined();
	});

	it("keeps credential status and reset confirmation within small viewports", async () => {
		for (const [width, rows] of [
			[24, 12],
			[80, 24],
			[120, 36],
		] as const) {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "subscription_inactive" } }),
			});
			const { component } = track(createComponent(backend, rows));
			await component.start();
			renderedText(component, width);
			selectAction(component, "Reset credentials and pair again…", width);
			const lines = component.render(width).lines;
			expect(lines).toHaveLength(rows);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	describe("relay access check", () => {
		it("uses distinct theme colors for notice tones", () => {
			const prefixes = (["success", "warning", "error"] as const).map((tone) => theme.fg(tone, "\0").split("\0")[0]);
			expect(new Set(prefixes).size).toBe(3);
		});

		it.each([
			["unpaired", false],
			["pairing", false],
			["active", false],
			["expired", true],
			["subscription_inactive", true],
			["revocation_pending", false],
		] as const)("offers the check and next automatic check for %s: %s", async (state, offered) => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state, nextRefreshAt: Date.now() + 14_500 } }),
			});
			const { component } = track(createComponent(backend, 45));
			await component.start();
			const prose = detailProse(component, 120);
			expect(prose.includes("Check relay access now")).toBe(offered);
			expect(prose.includes("Next automatic check in 14s")).toBe(offered);
			if (offered) expect(prose).toContain("choose Check relay access now");
		});

		it("shows a check in progress when no automatic check is scheduled", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "subscription_inactive" } }),
			});
			const { component } = track(createComponent(backend, 45));
			await component.start();
			const text = renderedText(component, 120);
			expect(text).toContain("Checking relay access now");
			expect(text.replace(/\s+/g, " ")).toContain("renew or relink it");
			expect(text.replace(/\s+/g, " ")).toContain("phones still connect directly");
		});

		it("restores relay access after renewal without resetting or pairing", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({
					relayCredential: { state: "subscription_inactive", nextRefreshAt: Date.now() + 3_600_000 },
				}),
			});
			backend.checkResult = { state: "active", expiresAt: Date.now() + 600_000 };
			const { component } = track(createComponent(backend, 45));
			await component.start();
			component.handleInput("a");
			await settle();
			expect(backend.checkCalls).toBe(1);
			expect(backend.resetCalls).toBe(0);
			expect(backend.pairWorkspace).toBeUndefined();
			const text = renderedText(component, 120);
			expect(text).toContain("Relay access restored. Paired phones can reconnect.");
			expect(text).toContain("Relay access: Active");
			expect(text).not.toContain("Check relay access now");
			expect(toneOf(component, "Relay access restored.", 120)).toBe("success");
		});

		it.each([
			{
				state: "subscription_inactive",
				notice: "Volt Pro is still inactive. If you just renewed, Apple can take a few minutes to confirm",
			},
			{ state: "expired", notice: "Relay access is still expired. Volt keeps retrying automatically." },
		] as const)("warns when relay access is still $state after a check", async ({ state, notice }) => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state, nextRefreshAt: Date.now() + 15_000 } }),
			});
			const { component } = track(createComponent(backend, 45));
			await component.start();
			component.handleInput("a");
			await settle();
			expect(backend.checkCalls).toBe(1);
			const prose = detailProse(component, 120);
			expect(prose).toContain(notice);
			expect(toneOf(component, notice.slice(0, 26), 120)).toBe("warning");
			expect(prose).toContain("Check relay access now");
		});

		it("reports a failed check as an error and keeps the action available", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "subscription_inactive", nextRefreshAt: Date.now() + 15_000 } }),
			});
			backend.checkError = new RemoteControlRequestError(
				"relay_credential_check_failed",
				"relay credential refresh failed with status 503",
			);
			const { component } = track(createComponent(backend, 45));
			await component.start();
			component.handleInput("a");
			await settle();
			const text = renderedText(component, 120).replace(/\s+/g, " ");
			expect(text).toContain("Relay access check failed: relay credential refresh failed with status 503");
			expect(toneOf(component, "Relay access check failed", 120)).toBe("error");
		});

		it("ignores a check result after the screen is disposed", async () => {
			const backend = new FakeBackend({
				kind: "online",
				status: status({ relayCredential: { state: "expired" } }),
			});
			const { component, requestRender } = track(createComponent(backend));
			await component.start();
			component.handleInput("a");
			component.dispose();
			const renders = requestRender.mock.calls.length;
			await settle();
			expect(requestRender).toHaveBeenCalledTimes(renders);
		});

		it("keeps relay access recovery rows within small viewports", async () => {
			for (const [width, rows] of [
				[24, 12],
				[80, 24],
				[120, 36],
			] as const) {
				const backend = new FakeBackend({
					kind: "online",
					status: status({
						relayCredential: { state: "subscription_inactive", nextRefreshAt: Date.now() + 300_000 },
					}),
				});
				const { component } = track(createComponent(backend, rows));
				await component.start();
				component.handleInput("a");
				await settle();
				const lines = component.render(width).lines;
				expect(lines).toHaveLength(rows);
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});
	});

	it("labels default-tracking and deny-all device grants", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				clients: [
					{
						clientNodeId: "tracking-node-1234567890",
						label: "Tracking phone",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now() - 5_000,
						allowedTools: DEFAULT_IROH_REMOTE_ALLOW_TOOLS.split(","),
						usesDefaultTools: true,
						rpcGrant: RPC_GRANT,
					},
					{
						clientNodeId: "denyall-node-1234567890",
						label: "Chat phone",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now() - 5_000,
						allowedTools: [],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 45));
		await component.start();
		renderedText(component, 140);

		selectRailEntity(component, "Tracking phone", 140);
		const defaultGrant = `Tools: ${DEFAULT_IROH_REMOTE_ALLOW_TOOLS.split(",").join(", ")} (default)`;
		expect(detailProse(component, 140)).toContain(defaultGrant);

		selectRailEntity(component, "Chat phone", 140);
		expect(detailProse(component, 140)).toContain("Tools: none");
	});

	it("is height- and width-safe across the visual validation matrix", async () => {
		for (const [width, rows] of [
			[24, 12],
			[80, 24],
			[120, 36],
			[160, 45],
		] as const) {
			const backend = new FakeBackend({ kind: "online", status: status() });
			const { component } = track(createComponent(backend, rows));
			await component.start();
			const lines = component.render(width).lines;
			expect(lines).toHaveLength(rows);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("starts an offline daemon and refreshes into the overview", async () => {
		const backend = new FakeBackend({ kind: "offline", state: "not-running" });
		const { component } = track(createComponent(backend));
		await component.start();
		expect(renderedText(component, 100)).toContain("Start daemon");

		backend.nextSnapshot = { kind: "online", status: status() };
		component.handleInput("\n");
		await settle();
		expect(backend.startCalls).toBe(1);
		expect(renderedText(component, 100)).toContain("Daemon started");
	});

	it("requires Cancel-default confirmation before backing up and regenerating invalid daemon state", async () => {
		const invalidSnapshot: RemoteControlSnapshot = {
			kind: "offline",
			state: "not-running",
			error: "Daemon state file /tmp/state.json is invalid or incompatible",
			invalidState: {
				path: "/tmp/state.json",
				error: "Daemon state file /tmp/state.json is invalid or incompatible",
			},
		};
		const backend = new FakeBackend(invalidSnapshot);
		const { component } = track(createComponent(backend));
		await component.start();
		let text = renderedText(component, 100);
		expect(text).toContain("Regenerate daemon state…");
		expect(text).toContain("backs up the invalid file and starts empty state");

		component.handleInput("\n");
		expect(backend.regenerateCalls).toBe(0);
		text = renderedText(component, 100);
		expect(isActionBarButtonSelected(component, "Cancel", 100)).toBe(true);
		expect(text).toContain("Confirm regenerate state");
		expect(text).toContain("timestamped backup");

		// Pressing Enter safely cancels
		component.handleInput("\n");
		expect(backend.regenerateCalls).toBe(0);

		// Open again and explicitly confirm
		component.handleInput("\n");
		backend.nextSnapshot = { kind: "online", status: status() };
		selectAction(component, "Confirm regenerate state", 100);
		await settle();
		expect(backend.regenerateCalls).toBe(1);
		expect(backend.startCalls).toBe(1);
		text = detailProse(component, 120);
		expect(text).toContain(
			"Daemon state regenerated; backup saved to /tmp/state.json.invalid-1 · new Iroh identity created",
		);
	});

	it("registers Volt's current directory when it is not available to the daemon", async () => {
		const backend = new FakeBackend({ kind: "online", status: status({ workspaces: [] }) });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		expect(renderedText(component, 120)).toContain("Register current directory");

		selectAction(component, "Register current directory", 120);
		await settle();

		expect(backend.registerCalls).toEqual(["/tmp/volt"]);
		const prose = detailProse(component, 120);
		expect(prose).toContain("Registered directory: /tmp/volt (workspace volt).");
		expect(prose).toContain("Current conversation unchanged.");
		expect(prose).toContain("Pair a phone");
	});

	it("does not register a directory when opening or refreshing the overview", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36, "/tmp/volt/child"));
		await component.start();
		component.handleInput("r");
		await settle();
		expect(backend.registerCalls).toEqual([]);
	});

	it("lists the registered child while preserving the active parent workspace and worker", async () => {
		const originalStatus = status();
		const backend = new FakeBackend({ kind: "online", status: originalStatus });
		backend.registerName = "child";
		const { component } = track(createComponent(backend, 50, "/tmp/volt/child"));
		await component.start();
		selectAction(component, "Register current directory", 120);
		await settle();
		const prose = detailProse(component, 120);
		expect(backend.registerCalls).toEqual(["/tmp/volt/child"]);
		expect(prose).toContain("Registered directory: /tmp/volt/child (workspace child).");
		expect(prose).toContain("Current conversation unchanged.");
		expect(renderedText(component, 120)).toContain("child");
		if (backend.snapshot.kind === "online") expect(backend.snapshot.status.workers).toEqual(originalStatus.workers);
	});

	it.each([false, true])("shows registration errors even if the daemon goes offline: %s", async (offline) => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		backend.registerError = new Error(
			"Use parent workspace volt; managed worktrees cannot be registered separately.",
		);
		const { component } = track(createComponent(backend, 36, "/tmp/worktree"));
		await component.start();
		if (offline) backend.nextSnapshot = { kind: "offline", state: "not-running" };
		selectAction(component, "Register current directory", 120);
		await settle();
		const lines = component.render(80).lines;
		const text = lines.map(stripAnsi).join(" ");
		expect(text).toContain("Workspace registration failed:");
		expect(text).toContain("Use parent workspace volt;");
		expect(text).toContain("cannot be registered separately.");
		expect(text).not.toContain("Registered directory:");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
	});

	it("pairs the current workspace, preserves ticket progress, and copies the ticket", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component, copied } = track(createComponent(backend, 24));
		await component.start();
		renderedText(component, 80);
		component.handleInput("p");
		let text = detailProse(component, 80);
		expect(text).toContain("Choose what this phone may do");
		expect(text).toContain("Everything: API keys, log upload, host control, worktrees, and workspaces");
		selectAction(component, "Full access", 80);
		await settle();
		expect(backend.pairWorkspace).toBe("volt");
		expect(backend.pairAccess).toBe("full");

		backend.pairingProgress?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "ticket",
			ticket: "volt+iroh://v1/test-pairing-ticket",
		});
		backend.pairingProgress?.({ type: "pairing_progress", requestId: "pair-1", phase: "waiting" });
		text = renderedText(component, 80);
		expect(text).toContain("volt");
		expect(text).toContain("Full access");

		component.handleInput("c");
		await settle();
		expect(copied).toEqual(["volt+iroh://v1/test-pairing-ticket"]);
		expect(renderedText(component, 80)).toContain("Copy pairing ticket (copied)");

		component.handleInput("\x1b");
		expect(backend.pairDisposeCalls).toBe(1);
		expect(renderedText(component, 120)).toContain("Status & Relay");
	});

	it("says when a pairing ticket does not include relay access", async () => {
		const backend = new FakeBackend({ kind: "online", status: status({ relayCredential: { state: "pairing" } }) });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		component.handleInput("p");
		component.handleInput("\n");
		await settle();
		expect(backend.pairWorkspace).toBe("volt");
		backend.pairingProgress?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "ticket",
			ticket: "volt+iroh://v1/test-pairing-ticket",
			relayAccessUnavailable: "A paired phone is setting up relay access; it expires in 9 minutes.",
		});
		backend.pairingProgress?.({ type: "pairing_progress", requestId: "pair-1", phase: "waiting" });
		const text = detailProse(component, 120);
		expect(text).toContain(
			"Relay access not included (A paired phone is setting up relay access; it expires in 9 minutes). The phone pairs for direct connections",
		);
	});

	it("shows full safe pairing verification details at the narrow review size without leaking secrets", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 24));
		await startPairingTicket(component, backend, verificationTicket(), 80);
		backend.pairingProgress?.({ type: "pairing_progress", requestId: "pair-1", phase: "waiting" });

		// At 80x24 without Kitty/Sixel, text QR does not fit so it auto-falls back to verification details
		const lines = component.render(80).lines;
		const text = lines.map(stripAnsi).join("\n");
		expect(lines).toHaveLength(24);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
		expect(text).toContain("630DCD29-66C43366-91125448-BBB25B4F");
		expect(text).toContain(PAIRING_HOST_NODE_ID);
		expect(text).toContain("volt");
		expect(text).toContain("production");
		expect(text).toContain("https://relay-a.example:8443");
		expect(text).toContain("https://relay-b.example");
		expect(text).toContain("2027-01-15T08:00:00.000Z");
		expect(text).toContain("Copy pairing ticket");
		expect(text).not.toContain("pairing-secret-must-not-render");
		expect(text).not.toContain("relay-auth-must-not-render");
	});

	it("keeps the selected access preset when a workspace choice is required", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "alpha", path: "/tmp/alpha" },
					{ name: "beta", path: "/tmp/beta" },
				],
			}),
		});
		const { component } = track(createComponent(backend, 24));
		await component.start();
		renderedText(component, 80);
		component.handleInput("p");
		selectAction(component, "Review", 80);

		let text = renderedText(component, 80);
		expect(text).toContain("PAIR A PHONE · Review");
		expect(text).toContain("Choose the phone's initial workspace");

		component.handleInput("\x1b");
		text = renderedText(component, 80);
		expect(text).toContain("PAIR A PHONE · ACCESS");

		component.handleInput("\n");
		component.handleInput("\n");
		await settle();
		expect(backend.pairWorkspace).toBe("alpha");
		expect(backend.pairAccess).toBe("review");
	});

	it("offers Cancel-default confirmed state recovery after endpoint readiness times out", async () => {
		const backend = new EndpointUnavailableBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		component.handleInput("p");
		component.handleInput("\n");
		await settle();

		let text = renderedText(component, 100);
		expect(text).toContain("Iroh endpoint did not become ready within 15s");
		expect(text).toContain("Recover previous daemon state…");

		component.handleInput("\n");
		expect(backend.recoverCalls).toEqual([]);
		text = renderedText(component, 100);
		expect(isActionBarButtonSelected(component, "Cancel", 100)).toBe(true);
		expect(text).toContain("Confirm recover and restart");
		expect(text).toContain("The backup's identity, paired devices, workspaces, and settings will be restored.");

		selectAction(component, "Confirm recover and restart", 100);
		await settle();
		expect(backend.recoverCalls).toEqual(["/tmp/state.json.invalid-1"]);
		text = renderedText(component, 120);
		expect(text).toContain("Recovered daemon state and preserved the Iroh identity");
	});

	it("ignores progress from a cancelled stale pairing attempt", async () => {
		const backend = new DeferredPairBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		component.handleInput("p");
		component.handleInput("\n");
		component.handleInput("\x1b");
		component.handleInput("p");
		component.handleInput("\n");
		expect(backend.pairResolvers).toHaveLength(2);

		backend.resolvePair(0);
		await settle();
		backend.pairCallbacks[0]?.({
			type: "pairing_progress",
			requestId: "pair-0",
			phase: "failed",
			error: "stale failure",
		});
		expect(renderedText(component, 100)).not.toContain("stale failure");

		backend.resolvePair(1);
		await settle();
		backend.pairCallbacks[1]?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "waiting",
		});
		expect(renderedText(component, 100)).toContain("Scan with Volt, then compare");
	});

	it("opens QR-first with side-by-side verification on wide viewports and clears QR on completion", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 50));
		await startPairingTicket(component, backend, verificationTicket(), 160);

		// QR appears immediately on arrival (QR-first) alongside verification details!
		const lines = component.render(160).lines;
		const text = lines.map(stripAnsi).join("\n");
		expect(text).toMatch(/[▀▄█]/);
		expect(text).toContain("630DCD29-66C43366-91125448-BBB25B4F");
		expect(text).toContain("Copy pairing ticket");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(160);

		// Toggle q to full details view and back
		component.handleInput("q");
		expect(renderedText(component, 160)).not.toMatch(/[▀▄█]/);
		expect(renderedText(component, 160)).toContain("Show pairing QR");
		component.handleInput("q");
		expect(renderedText(component, 160)).toMatch(/[▀▄█]/);

		backend.pairingProgress?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "completed",
			clientNodeId: "paired-phone",
		});
		const completed = renderedText(component, 160);
		expect(completed).toContain("Pairing complete");
		expect(completed).toContain("Paired paired-phone");
		expect(completed).not.toMatch(/[▀▄█]/);
	});

	it("renders the pairing QR immediately as an inline image in a standard 80x24 Sixel terminal", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 24));
		await startPairingTicket(component, backend, verificationTicket(), 80);
		backend.pairingProgress?.({ type: "pairing_progress", requestId: "pair-1", phase: "waiting" });

		const frame = component.render(80);
		expect(frame.lines).toHaveLength(24);
		expect(frame.images).toHaveLength(1);
		expect(frame.images[0]).toMatchObject({ protocol: "sixel", top: 1 });
		expect(frame.images[0]!.columns).toBeLessThanOrEqual(80);
		expect(frame.images[0]!.rows).toBeLessThanOrEqual(19);
		expect(frame.lines.some((line) => stripAnsi(line).includes("Show verification details"))).toBe(true);
		expect(frame.lines.some((line) => stripAnsi(line).includes("QR needs"))).toBe(false);
	});

	it("places Kitty/Sixel inline QR strictly on the left in wide split mode", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		const ticket = managedRelayTicket();
		const sidePx = (createIrohRemoteTicketQrCode(ticket).size + IROH_REMOTE_QR_QUIET_ZONE_MODULES * 2) * 4;
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 80));
		await startPairingTicket(component, backend, ticket, 300);

		const frame = component.render(300);
		expect(frame.lines).toHaveLength(80);
		expect(frame.images).toHaveLength(1);
		const placement = frame.images[0]!;
		expect(placement).toMatchObject({
			protocol: "sixel",
			columns: Math.ceil(sidePx / 9),
			rows: Math.ceil(sidePx / 18),
		});
		// Image sits strictly below the spinner banner (top >= 3) and strictly left of the right detail column
		expect(placement.top).toBeGreaterThanOrEqual(3);
		expect(placement.left + placement.columns).toBeLessThan(150);
		const text = frame.lines.map(stripAnsi).join("\n");
		expect(text).toContain("Fingerprint");
		expect(text).toContain("Copy pairing ticket");
		expect(text).toContain("Cancel pairing");
	});

	it("sends a pixel-exact pairing QR image that fills whole cells at 80x24", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		const ticket = managedRelayTicket();
		const qrCode = createIrohRemoteTicketQrCode(ticket);
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 24));
		await startPairingTicket(component, backend, ticket, 80);

		const placement = component.render(80).images[0]!;
		expect(placement).toMatchObject({ protocol: "kitty", top: 1 });
		const image = decodeKittyPng(placement.renderSequence(placement.hiddenTopRows, placement.rows)!);
		expect(image.width).toBe(placement.columns * 9);
		expect(image.height).toBe(placement.rows * 18);

		const isDark = (x: number, y: number): boolean => image.data[(y * image.width + x) * 4] === 0;
		let [left, top, right, bottom] = [image.width, image.height, -1, -1];
		for (let y = 0; y < image.height; y++) {
			for (let x = 0; x < image.width; x++) {
				if (!isDark(x, y)) continue;
				[left, top, right, bottom] = [Math.min(left, x), Math.min(top, y), Math.max(right, x), Math.max(bottom, y)];
			}
		}
		const modulePixels = (right - left + 1) / qrCode.size;
		expect(modulePixels).toBe(Math.floor((19 * 18) / (qrCode.size + IROH_REMOTE_QR_QUIET_ZONE_MODULES * 2)));
		expect(bottom - top + 1).toBe(qrCode.size * modulePixels);
		expect(Math.min(left, top, image.width - 1 - right, image.height - 1 - bottom)).toBeGreaterThanOrEqual(
			IROH_REMOTE_QR_QUIET_ZONE_MODULES * modulePixels,
		);
		let mismatchedPixels = 0;
		for (let y = top; y <= bottom; y++) {
			for (let x = left; x <= right; x++) {
				const module = qrCode.modules[Math.floor((y - top) / modulePixels)]![Math.floor((x - left) / modulePixels)];
				if (isDark(x, y) !== module) mismatchedPixels++;
			}
		}
		expect(mismatchedPixels).toBe(0);
	});

	it("falls back to verification + size warning when the terminal cannot draw the pairing image", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 16_500, heightPx: 20 });
		const ticket = managedRelayTicket();
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 24));
		await startPairingTicket(component, backend, ticket, 80);

		const frame = component.render(80);
		const text = frame.lines.map(stripAnsi).join("\n");
		expect(frame.images).toHaveLength(0);
		expect(text).toContain("available: 80 × 24.");
		expect(text).toContain("Copy pairing ticket");
	});

	it("fits a complete managed-relay text QR and verification side by side in a 252x53 terminal", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component, copied } = track(createComponent(backend, 53));
		const ticket = managedRelayTicket();
		await startPairingTicket(component, backend, ticket, 252);

		const lines = component.render(252).lines.map(stripAnsi);
		const qrLines = formatIrohRemoteTicketQrCode(ticket).trimEnd().split("\n");
		expect(lines).toHaveLength(53);
		expect(lines.some((line) => line.includes(qrLines[0]!))).toBe(true);
		const joined = lines.join("\n");
		expect(joined).toContain(PAIRING_HOST_NODE_ID);
		expect(joined).toContain("Copy pairing ticket");
		expect(joined).toContain("Cancel pairing");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(252);

		component.handleInput("c");
		await settle();
		expect(copied).toEqual([ticket]);
		component.handleInput("\x1b");
		expect(backend.pairDisposeCalls).toBe(1);
		expect(renderedText(component, 252)).toContain("Remote Access");
	});

	it.each(["width", "height"] as const)(
		"hides the entire QR below its minimum %s and restores it automatically after resize",
		async (dimension) => {
			const ticket = managedRelayTicket();
			const qrLines = formatIrohRemoteTicketQrCode(ticket).trimEnd().split("\n");
			const requiredWidth = Math.max(...qrLines.map(visibleWidth));
			const requiredHeight = qrLines.length + 5;
			let width = dimension === "width" ? requiredWidth - 1 : requiredWidth;
			const height = dimension === "height" ? requiredHeight - 1 : requiredHeight;
			const backend = new FakeBackend({ kind: "online", status: status() });
			const { component, setRows } = track(createComponent(backend, height));
			await startPairingTicket(component, backend, ticket, width);

			const warning = `QR needs ${requiredWidth} columns × ${requiredHeight} rows; available: ${width} × ${height}.`;
			let text = renderedText(component, width);
			expect(text).toContain(warning);
			expect(text).not.toMatch(/[▀▄█]/);
			expect(text).not.toContain(ticket);

			// Resize up to exact minimum -> QR-first restores automatically without extra clicks
			width = requiredWidth;
			setRows(requiredHeight);
			let lines = component.render(width).lines.map(stripAnsi);
			expect(lines).toHaveLength(requiredHeight);
			expect(lines.slice(1, 1 + qrLines.length)).toEqual(qrLines);

			// Resize back down -> hides QR again cleanly
			width = dimension === "width" ? requiredWidth - 1 : requiredWidth;
			setRows(height);
			text = renderedText(component, width);
			expect(text).toContain(warning);
			expect(text).not.toMatch(/[▀▄█]/);
			expect(text).toContain("Copy pairing ticket");
			expect(text).not.toContain(ticket);

			// Resize back up -> restores again
			width = requiredWidth;
			setRows(requiredHeight);
			lines = component.render(width).lines.map(stripAnsi);
			expect(lines.slice(1, 1 + qrLines.length)).toEqual(qrLines);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			component.handleInput("\x1b");
			expect(backend.pairDisposeCalls).toBe(1);
		},
	);

	it("requires Cancel-default confirmation before revoking a paired device", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		selectRailEntity(component, "Jordan's iPhone", 120);
		component.handleInput("x");
		expect(backend.revokeCalls).toEqual([]);
		const confirmText = renderedText(component, 120);
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		expect(confirmText).toContain("Confirm revoke");

		// Pressing Enter safely cancels
		component.handleInput("\n");
		await settle();
		expect(backend.revokeCalls).toEqual([]);

		// Open again and explicitly confirm
		component.handleInput("x");
		selectAction(component, "Confirm revoke", 120);
		await settle();
		expect(backend.revokeCalls).toEqual(["phone-node-1234567890"]);
	});

	it("requires Cancel-default confirmation before allowing a revoked identity to re-pair", async () => {
		const revokedNodeId = "revoked-phone-node-1234567890";
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				clients: [],
				revokedClients: [
					{
						clientNodeId: revokedNodeId,
						label: "Jordan's iPhone",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now() - 30_000,
						revokedAtMs: Date.now() - 5_000,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		selectRailEntity(component, "Jordan's iPhone", 120);
		component.handleInput("x");
		expect(backend.repairApprovalCalls).toEqual([]);
		const confirmText = renderedText(component, 120);
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		expect(confirmText).toContain("Confirm allow re-pair");

		selectAction(component, "Confirm allow re-pair", 120);
		await settle();
		expect(backend.repairApprovalCalls).toEqual([revokedNodeId]);
		const text = renderedText(component, 120);
		expect(text).toContain("Re-pair approved. Choose Pair a phone and scan a fresh QR.");
		expect(text).toContain("Re-pair approved · scan a fresh QR");
	});

	it("strips terminal control sequences from daemon-provided labels", async () => {
		const unsafe = status({
			clients: [
				{
					clientNodeId: "unsafe-node",
					label: "\x1b]8;;https://example.invalid\x07spoofed\x1b]8;;\x07",
					pairedAtMs: Date.now(),
					lastSeenAtMs: Date.now(),
					allowedTools: ["read"],
					usesDefaultTools: false,
					rpcGrant: RPC_GRANT,
				},
			],
		});
		const backend = new FakeBackend({ kind: "online", status: unsafe });
		const { component } = track(createComponent(backend, 45));
		await component.start();
		const rendered = component.render(120).lines.join("\n");
		expect(rendered).not.toContain("example.invalid");
		expect(stripAnsi(rendered)).toContain("spoofed");
	});

	it("closes from the overview and disposes its management connection", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component, onClose } = createComponent(backend);
		await component.start();
		component.handleInput("\x1b");
		expect(onClose).toHaveBeenCalledOnce();
		component.dispose();
		component.dispose();
		expect(backend.closeCalls).toBe(1);
	});

	it("keeps wide-split pairing keyboard navigation aligned with rendered order and hides QR toggle on fallback", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const ticket = verificationTicket();
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component, copied } = track(createComponent(backend, 34));
		await startPairingTicket(component, backend, ticket, 120);

		let text = renderedText(component, 120);
		expect(text).toContain("› Copy pairing ticket");
		// One Down moves to Show verification details (never inverted to Cancel pairing)
		component.handleInput("\x1b[B");
		text = renderedText(component, 120);
		expect(text).toContain("› Show verification details");
		// Another Down moves to Cancel pairing
		component.handleInput("\x1b[B");
		text = renderedText(component, 120);
		expect(text).toContain("› Cancel pairing");
		// Up twice returns to Copy pairing ticket and Enter copies it
		component.handleInput("\x1b[A");
		component.handleInput("\x1b[A");
		component.handleInput("\n");
		await settle();
		expect(copied).toEqual([ticket]);

		// On a viewport too small for any QR, fallback details hides "Show pairing QR"
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const narrowText = renderedText(component, 40);
		expect(narrowText).toContain("QR needs");
		expect(narrowText).not.toContain("Show pairing QR");
		expect(narrowText).not.toContain("Show QR");
	});

	it("disables ticket copy and QR toggle after pairing completes or fails and surfaces clipboard errors", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		const ticket = verificationTicket();
		const backend = new FakeBackend({ kind: "online", status: status() });
		let failCopy = true;
		const copied: string[] = [];
		const component = new RemoteControlCenterComponent(backend, {
			getTerminalRows: () => 24,
			getCurrentWorkspaceName: () => "volt",
			getCurrentWorkspacePath: () => "/tmp/volt",
			getCurrentSessionId: () => "session-current",
			requestRender: () => {},
			copyText: async (value) => {
				if (failCopy) throw new Error("clipboard denied");
				copied.push(value);
			},
			onClose: () => {},
		});
		activeComponents.push(component);
		await startPairingTicket(component, backend, ticket, 80);

		// Clipboard error appears with error tone even in narrow QR mode
		component.handleInput("c");
		await settle();
		const narrowQr = renderedText(component, 80);
		expect(narrowQr).toContain("clipboard denied");
		expect(toneOf(component, "clipboard denied", 80)).toBe("error");

		// Switch to details mode -> clipboard error keeps error tone
		component.handleInput("q");
		expect(renderedText(component, 80)).toContain("clipboard denied");
		expect(toneOf(component, "clipboard denied", 80)).toBe("error");

		// After pairing completes, 'c' and 'q' are disabled so completed state cannot be overwritten
		failCopy = false;
		backend.pairingProgress?.({
			type: "pairing_progress",
			requestId: "pair-1",
			phase: "completed",
			clientNodeId: "paired-node-9999",
		});
		component.handleInput("c");
		component.handleInput("q");
		await settle();
		expect(copied).toEqual([]);
		const doneText = renderedText(component, 80);
		expect(doneText).toContain("Pairing complete");
		expect(doneText).toContain("Paired paired-node-9999");
		expect(doneText).not.toContain("Copy pairing ticket");
	});

	it("sanitizes untrusted workspace and device labels in tiny headers and narrow QR headers", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		const maliciousName = "\x1b]2;pwned\x07\u202eevil-ws";
		const ticket = verificationTicket();
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [{ name: maliciousName, path: "/tmp/evil" }],
			}),
		});
		const { component } = track(createComponent(backend, 24));
		await component.start();

		// Tiny header (24x12) strips OSC/BiDi sequences
		const tinyComponent = new RemoteControlCenterComponent(backend, {
			getTerminalRows: () => 12,
			getCurrentWorkspaceName: () => maliciousName,
			getCurrentWorkspacePath: () => "/tmp/evil",
			getCurrentSessionId: () => undefined,
			requestRender: () => {},
			copyText: async () => {},
			onClose: () => {},
		});
		activeComponents.push(tinyComponent);
		await tinyComponent.start();
		const tinyRaw = tinyComponent.render(24).lines.join("\n");
		expect(tinyRaw).not.toContain("\x1b]2;");
		expect(tinyRaw).not.toContain("\u202e");

		// Narrow QR header strips OSC/BiDi from workspaceName
		await startPairingTicket(component, backend, ticket, 80);
		const qrRaw = component.render(80).lines.join("\n");
		expect(qrRaw).not.toContain("\x1b]2;");
		expect(qrRaw).not.toContain("\u202e");
		expect(stripAnsi(qrRaw)).toContain("evil-ws");
	});

	it("gates Pair a phone on approved revoked devices when pairing is unavailable or no workspaces exist", async () => {
		const revokedNodeId = "revoked-approved-node";
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [],
				revokedClients: [
					{
						clientNodeId: revokedNodeId,
						label: "Approved Phone",
						pairedAtMs: Date.now() - 120_000,
						revokedAtMs: Date.now() - 60_000,
						rePairApprovedAtMs: Date.now() - 5_000,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 36));
		await component.start();
		selectRailEntity(component, "Approved Phone", 120);
		const text = detailProse(component, 120);
		expect(text).toContain("Pairing needs a registered workspace.");
		expect(text).not.toContain("Pair a phone");
	});

	it("requires Cancel-default confirmation for Full access escalation, previews capability diffs, and disambiguates duplicate device names", async () => {
		const codingPreset = createIrohRemotePresetAccess("coding", 1);
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				remotePolicy: {
					denyTools: [],
					toolsBlockedBy: ["/tmp/settings.json"],
					detachedRuntimeTtlMs: 30 * 60_000,
				},
				clients: [
					{
						clientNodeId: "aaaa11112222",
						label: "iPhone",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now() - 5_000,
						allowedTools: codingPreset.allowedTools.split(","),
						usesDefaultTools: true,
						rpcGrant: codingPreset.rpcGrant,
					},
					{
						clientNodeId: "bbbb33334444",
						label: "iPhone",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now() - 5_000,
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: createIrohRemotePresetAccess("review", 1).rpcGrant,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 42));
		await component.start();

		// Duplicate labels are disambiguated by 4-char node ID suffix
		const railText = renderedText(component, 120);
		expect(railText).toContain("iPhone · aaaa");
		expect(railText).toContain("iPhone · bbbb");

		// Coding preset with usesDefaultTools=true is detected as Coding (not Custom), and toolsBlockedBy warns on device detail
		selectRailEntity(component, "iPhone · aaaa", 120, true);
		const text = detailProse(component, 120);
		expect(text).toContain("(●) Coding");
		expect(text).toContain("Host policy blocks all phone tools");

		// Highlighting Full access shows named capability diff in PREVIEW
		for (let i = 0; i < 6; i++) {
			if (renderedText(component, 120).includes("› ( ) Full access")) break;
			component.handleInput("\x1b[B");
		}
		expect(detailProse(component, 120)).toContain("+capabilities:");

		// Pressing Enter opens Cancel-default confirmation; pressing Enter again cancels with 0 updates
		component.handleInput("\n");
		expect(renderedText(component, 120)).toContain("GRANT FULL ACCESS");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		component.handleInput("\n");
		await settle();
		expect(backend.accessUpdateCalls).toEqual([]);

		// Confirming escalates to Full access and detects preset as Full access with usesDefaultTools=true
		selectAction(component, "( ) Full access", 120);
		selectAction(component, "Confirm Full access", 120);
		await settle();
		expect(backend.accessUpdateCalls).toEqual([
			{ clientNodeId: "aaaa11112222", expectedRevision: 1, access: "full" },
		]);
		expect(renderedText(component, 120)).toContain("(●) Full access");
	});

	it("scrolls the right detail pane on wheel events past the divider and reconciles deleted entities after errors", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "volt", path: "/tmp/volt" },
					{ name: "ephemeral", path: "/tmp/ephemeral" },
				],
			}),
		});
		const { component } = track(createComponent(backend, 14));
		await component.start();
		renderedText(component, 120);

		// Wheel on right pane (x = 80 > divider) scrolls detail without moving rail off Status & Relay
		const before = renderedText(component, 120);
		expect(before).toContain("voltd 0.80.0-test");
		component.handleWheel({ x: 80, y: 5, screenX: 80, screenY: 5, direction: 1 });
		const after = renderedText(component, 120);
		expect(after).toContain("› ");
		expect(after).toContain("Status & Relay");
		expect(after).not.toEqual(before);

		// Unregister error when workspace already vanished reconciles selectedEntity back to status
		selectRailEntity(component, "ephemeral", 120);
		backend.unregisterError = new RemoteControlRequestError("not_found", "workspace gone");
		backend.nextSnapshot = {
			kind: "online",
			status: status({ workspaces: [{ name: "volt", path: "/tmp/volt" }] }),
		};
		component.handleInput("x");
		selectAction(component, "Confirm unregister workspace", 120);
		await settle();
		const recovered = detailProse(component, 120);
		expect(recovered).toContain("Unregister failed: workspace gone");
		expect(recovered).toContain("KEEP-AWAKE");
	});

	it("clears pendingNotice when daemon_shutdown arrives mid-mutation", async () => {
		let resolveKeepAwake: ((status: ControlKeepAwakeStatus) => void) | undefined;
		const backend = new FakeBackend({ kind: "online", status: status() });
		backend.setKeepAwake = () =>
			new Promise<ControlKeepAwakeStatus>((resolve) => {
				resolveKeepAwake = resolve;
			});
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		component.handleInput("k");
		expect(renderedText(component, 120)).toContain("Enabling keep-awake");

		backend.emitEvent({ type: "daemon_shutdown" });
		expect(renderedText(component, 120)).toContain("voltd shut down");

		// Even if the stale promise resolves later and user refreshes, pendingNotice stays cleared
		resolveKeepAwake?.({ enabled: true, state: "active" });
		await settle();
		expect(renderedText(component, 120)).not.toContain("Enabling keep-awake");
	});

	it("round-trips client_access_update, revision_conflict, workspace_unregister, client_revoke, keep_awake_set, and daemon_shutdown against a real daemon", async () => {
		const harness = await createDaemonHarness();
		const backend = createRemoteControlBackend(
			{ ensure: ensureDaemonRunning, probe: (agentDir) => probeDaemon(agentDir), waitForExit: waitForDaemonExit },
			harness.agentDir,
		);
		const events: ControlEvent[] = [];
		const unsubscribe = backend.subscribeEvents((event) => events.push(event));
		try {
			const clientNodeId = PAIRING_HOST_NODE_ID;
			const preset = createIrohRemotePresetAccess("coding", 1);
			const hostState = harness.services.state.getHostState();
			await harness.services.state.persistHostState({
				...hostState,
				clients: [
					...hostState.clients,
					{
						nodeId: clientNodeId,
						label: "Real Phone",
						allowedWorkspaces: [harness.workspaceName],
						pairedAt: Date.now() - 10_000,
						lastSeenAt: Date.now() - 1_000,
						rpcGrant: preset.rpcGrant,
					},
				],
			});

			const initial = await backend.load();
			expect(initial.kind).toBe("online");
			if (initial.kind !== "online") return;
			expect(initial.status.clients.some((c) => c.clientNodeId === clientNodeId)).toBe(true);

			// Update client access over the real control socket
			const updated = await backend.updateClientAccess(clientNodeId, 1, "review");
			expect(updated.rpcGrant.revision).toBe(2);
			expect(updated.usesDefaultTools).toBe(false);

			// Stale expectedRevision returns real revision_conflict error code
			await expect(backend.updateClientAccess(clientNodeId, 1, "chat")).rejects.toMatchObject({
				name: "RemoteControlRequestError",
				code: "revision_conflict",
			});

			// Revoke and approve re-pair over the real control socket
			await backend.revokeClient(clientNodeId);
			await backend.approveClientRepair(clientNodeId);
			const afterRepair = await harness.status();
			expect(afterRepair.revokedClients.find((c) => c.clientNodeId === clientNodeId)?.rePairApprovedAtMs).toBeTypeOf(
				"number",
			);

			// Unregister refuses with workspace_has_worktrees while a daemon-managed worktree exists
			const withWorktreeState = harness.services.state.getHostState();
			await harness.services.state.persistHostState({
				...withWorktreeState,
				worktrees: [
					{
						id: "wt-1",
						workspaceName: harness.workspaceName,
						path: `${harness.workspacePath}/wt-1`,
						branch: "volt/wt-1",
						baseRef: "main",
						createdAt: Date.now(),
						sessionIds: [],
					},
				],
			});
			await expect(backend.unregisterWorkspace(harness.workspaceName)).rejects.toMatchObject({
				name: "RemoteControlRequestError",
				code: "workspace_has_worktrees",
			});

			// Remove worktree -> unregister succeeds, then repeat returns not_found
			await harness.services.state.persistHostState({
				...harness.services.state.getHostState(),
				worktrees: [],
			});
			await backend.unregisterWorkspace(harness.workspaceName);
			expect((await harness.status()).workspaces.some((w) => w.name === harness.workspaceName)).toBe(false);
			await expect(backend.unregisterWorkspace(harness.workspaceName)).rejects.toMatchObject({
				name: "RemoteControlRequestError",
				code: "not_found",
			});

			// Toggle keep-awake from another control connection and verify live keep_awake_changed broadcast
			const enableRes = await harness.control.request({ type: "keep_awake_set", enabled: true });
			expect(enableRes.type).toBe("keep_awake_result");
			const disableStatus = await backend.setKeepAwake(false);
			expect(disableStatus.enabled).toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(events.some((event) => event.type === "keep_awake_changed")).toBe(true);

			// Shutting down the daemon emits daemon_shutdown to subscribers
			await harness.shutdown();
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(events.some((event) => event.type === "daemon_shutdown")).toBe(true);
		} finally {
			unsubscribe();
			await backend.close();
			await harness.dispose();
		}
	});

	it("excludes local-only workspaces from pairing eligibility, auto-skip, and workspace picker", async () => {
		// Only local-only workspaces -> pairing is disabled
		const localOnlyBackend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [{ name: "scratch", path: "/tmp/scratch", localOnly: true }],
			}),
		});
		const { component: c1 } = track(createComponent(localOnlyBackend, 36));
		await c1.start();
		expect(detailProse(c1, 120)).toContain("Pairing needs a shared workspace");
		c1.handleInput("p");
		expect(renderedText(c1, 120)).not.toContain("PAIR A PHONE · ACCESS");

		// 1 local-only + 1 shared workspace -> pairs the shared workspace directly (no workspace picker)
		const mixedSingleBackend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "scratch", path: "/tmp/scratch", localOnly: true },
					{ name: "volt", path: "/tmp/volt" },
				],
			}),
		});
		const { component: c2 } = track(createComponent(mixedSingleBackend, 36));
		await c2.start();
		c2.handleInput("p");
		const accessScreen = renderedText(c2, 100);
		expect(accessScreen).toContain("PAIR A PHONE · ACCESS");
		expect(accessScreen).not.toContain("Step 1 of 2");
		selectAction(c2, "Review", 100);
		await settle();
		expect(mixedSingleBackend.pairWorkspace).toBe("volt");
		expect(mixedSingleBackend.pairAccess).toBe("review");

		// 1 local-only + 2 shared workspaces -> workspace picker lists only the 2 shared workspaces
		const mixedMultiBackend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "scratch", path: "/tmp/scratch", localOnly: true },
					{ name: "volt", path: "/tmp/volt" },
					{ name: "docs", path: "/tmp/docs" },
				],
			}),
		});
		const { component: c3 } = track(createComponent(mixedMultiBackend, 36));
		await c3.start();
		c3.handleInput("p");
		expect(renderedText(c3, 100)).toContain("Step 1 of 2");
		selectAction(c3, "Coding", 100);
		const pickerText = renderedText(c3, 100);
		expect(pickerText).toContain("volt");
		expect(pickerText).toContain("docs");
		expect(pickerText).not.toContain("scratch");
	});

	it("cycles confirmation ActionBar cleanly with Up/Down/Tab after Left/Right movement", async () => {
		const backend = new FakeBackend({ kind: "online", status: status() });
		const { component } = track(createComponent(backend, 36));
		await component.start();
		renderedText(component, 120);

		selectRailEntity(component, "Jordan's iPhone", 120);
		component.handleInput("x");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);

		// Move Right to Confirm revoke, then press Up / Tab -> must return to Cancel instead of sticking
		component.handleInput("\x1b[C");
		expect(isActionBarButtonSelected(component, "Confirm revoke", 120)).toBe(true);
		component.handleInput("\x1b[A");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);
		component.handleInput("\t");
		expect(isActionBarButtonSelected(component, "Confirm revoke", 120)).toBe(true);
		component.handleInput("\x1b[B");
		expect(isActionBarButtonSelected(component, "Cancel", 120)).toBe(true);

		// Pressing Enter on Cancel leaves device untouched
		component.handleInput("\n");
		expect(backend.revokeCalls).toEqual([]);
	});

	it("isolates concurrent keep-awake and preset updates without dropping revisions, locking Full access, or yanking open modals", async () => {
		let resolveAccess: ((client: ControlClientStatus) => void) | undefined;
		let rejectAccess: ((err: Error) => void) | undefined;
		let resolveKeepAwake: ((ka: ControlKeepAwakeStatus) => void) | undefined;

		const backend = new FakeBackend({ kind: "online", status: status() });
		backend.updateClientAccess = (clientNodeId, expectedRevision, access) => {
			backend.accessUpdateCalls.push({ clientNodeId, expectedRevision, access });
			return new Promise<ControlClientStatus>((resolve, reject) => {
				resolveAccess = resolve;
				rejectAccess = reject;
			});
		};
		backend.setKeepAwake = (enabled) => {
			backend.keepAwakeCalls.push(enabled);
			return new Promise<ControlKeepAwakeStatus>((resolve) => {
				resolveKeepAwake = resolve;
			});
		};

		const { component } = track(createComponent(backend, 36));
		await component.start();
		selectRailEntity(component, "Jordan's iPhone", 120, true);

		// Start Review preset update (in flight)
		selectAction(component, "( ) Review", 120);
		expect(renderedText(component, 120)).toContain("Applying Review preset");

		// Attempting to open Full access while update is in flight is ignored (never opens stuck confirm modal)
		selectAction(component, "( ) Full access", 120);
		expect(renderedText(component, 120)).not.toContain("GRANT FULL ACCESS");

		// Pressing 'k' twice in parallel sends only 1 keep-awake RPC and does NOT cancel the preset update
		component.handleInput("\t"); // back to rail so 'k' hotkey runs on master-detail
		component.handleInput("k");
		component.handleInput("k");
		expect(backend.keepAwakeCalls).toEqual([true]);

		const reviewPreset = createIrohRemotePresetAccess("review", 2);
		resolveAccess?.({
			clientNodeId: "phone-node-1234567890",
			label: "Jordan's iPhone",
			pairedAtMs: Date.now() - 60_000,
			lastSeenAtMs: Date.now(),
			allowedTools: reviewPreset.allowedTools.split(","),
			usesDefaultTools: false,
			rpcGrant: reviewPreset.rpcGrant,
		});
		resolveKeepAwake?.({ enabled: true, state: "degraded", reason: "systemd-inhibit unavailable" });
		await settle();

		const mergedText = renderedText(component, 120);
		expect(mergedText).toContain("(●) Review");
		expect(mergedText).toContain("Awake: Degraded");

		// Now trigger a failing preset update, open Revoke modal before it rejects -> modal stays open!
		selectRailEntity(component, "Jordan's iPhone", 120, true);
		selectAction(component, "( ) Chat", 120);
		component.handleInput("\t");
		component.handleInput("x");
		expect(renderedText(component, 120)).toContain("REVOKE DEVICE");
		rejectAccess?.(new Error("socket timeout"));
		await settle();
		expect(renderedText(component, 120)).toContain("REVOKE DEVICE");
	});

	it("dispatches detail actions against the newly selected entity even before an intermediate render", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				clients: [
					{
						clientNodeId: "device-alpha-1111",
						label: "Alpha",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now(),
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
					{
						clientNodeId: "device-beta-2222",
						label: "Beta",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now(),
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 36));
		await component.start();

		// Render on Alpha's detail pane first
		selectRailEntity(component, "Alpha", 80, true);
		renderedText(component, 80);

		// Without calling render() in between: Escape to rail -> Down to Beta -> Enter into detail -> Enter on Coding preset
		component.handleInput("\x1b");
		component.handleInput("\x1b[B");
		component.handleInput("\n");
		component.handleInput("\n");
		await settle();

		expect(backend.accessUpdateCalls).toEqual([
			{ clientNodeId: "device-beta-2222", expectedRevision: 1, access: "coding" },
		]);
	});

	it("clamps width and height strictly on extreme micro viewports (< 20 cols, < 8 rows) and adapts SelectList on resize", async () => {
		const workspaces = Array.from({ length: 10 }, (_, idx) => ({
			name: `ws-${idx}`,
			path: `/tmp/ws-${idx}`,
		}));
		const backend = new FakeBackend({
			kind: "online",
			status: status({ workspaces }),
		});
		let rows = 24;
		const component = new RemoteControlCenterComponent(backend, {
			getTerminalRows: () => rows,
			getCurrentWorkspaceName: () => "ws-0",
			getCurrentWorkspacePath: () => "/tmp/ws-0",
			getCurrentSessionId: () => "session-current",
			requestRender: () => {},
			copyText: async () => {},
			onClose: () => {},
		});
		activeComponents.push(component);

		// Check loading view at 16x4 and 32x12 before start resolves
		for (const [cols, termRows] of [
			[16, 4],
			[10, 2],
			[32, 12],
		] as const) {
			rows = termRows;
			const frame = component.render(cols);
			expect(frame.lines.length).toBeLessThanOrEqual(termRows);
			for (const line of frame.lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(cols);
			}
		}

		rows = 24;
		await component.start();

		// Open workspace picker at 100x24, then shrink terminal to 40x12 and arrow down to ws-8
		component.handleInput("p");
		selectAction(component, "Coding", 100);
		rows = 12;
		for (let i = 0; i < 8; i++) component.handleInput("\x1b[B");
		const shrunkFrame = component.render(40);
		expect(shrunkFrame.lines.length).toBeLessThanOrEqual(12);
		for (const line of shrunkFrame.lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(40);
		}
		expect(shrunkFrame.lines.map(stripAnsi).join("\n")).toContain("→ ws-8");

		// Micro viewports across online, confirm, and offline views never exceed cols or rows
		component.handleInput("\x1b");
		component.handleInput("\x1b");
		for (const [cols, termRows] of [
			[16, 6],
			[8, 3],
		] as const) {
			rows = termRows;
			const frame = component.render(cols);
			expect(frame.lines.length).toBeLessThanOrEqual(termRows);
			for (const line of frame.lines) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(cols);
			}
		}
	});

	it("normalizes escape-only device labels, handles unbound keybindings, and reports refused state regeneration as an error", async () => {
		setKeybindings(
			new KeybindingsManager({
				"app.remote.pair": [],
				"app.remote.keepAwake": [],
			}),
		);
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				clients: [
					{
						clientNodeId: "1111aaaa",
						label: "\x1b]2;hidden\x07",
						pairedAtMs: Date.now(),
						lastSeenAtMs: Date.now(),
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
					{
						clientNodeId: "2222bbbb",
						label: "\u202e   ",
						pairedAtMs: Date.now(),
						lastSeenAtMs: Date.now(),
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		const { component } = track(createComponent(backend, 36));
		await component.start();

		// Both escape-only labels normalize to Unnamed phone and disambiguate cleanly
		const text = renderedText(component, 120);
		expect(text).toContain("Unnamed phone · 1111");
		expect(text).toContain("Unnamed phone · 2222");
		// Unbound footer buttons render clean [ Pair ] / [ Awake: Off ] brackets and ignore 'p' / 'k'
		expect(text).toContain("[ Pair ]");
		expect(text).toContain("[ Awake: Off ]");
		component.handleInput("p");
		component.handleInput("k");
		expect(backend.keepAwakeCalls).toEqual([]);
		expect(renderedText(component, 120)).not.toContain("PAIR A PHONE · ACCESS");

		// Refused regenerateState while daemon came back online shows error (never false green success)
		const offlineRegenBackend = new FakeBackend({
			kind: "offline",
			state: "not-running",
			error: "invalid JSON",
			invalidState: { path: "/tmp/state.json", error: "invalid JSON" },
		});
		offlineRegenBackend.regenerateState = async () => {
			throw new Error("voltd must be fully stopped");
		};
		const { component: regenComp } = track(createComponent(offlineRegenBackend, 30));
		await regenComp.start();
		// Scroll offline screen and verify manualOfflineScroll does not snap back
		regenComp.handleWheel({ x: 10, y: 5, screenX: 10, screenY: 5, direction: -1 });
		selectAction(regenComp, "Regenerate daemon state…", 100);
		offlineRegenBackend.nextSnapshot = { kind: "online", status: status() };
		selectAction(regenComp, "Confirm regenerate state", 100);
		await settle();
		const regenResult = renderedText(regenComp, 120);
		expect(regenResult).toContain("State regeneration failed: voltd must be fully stopped");
		expect(toneOf(regenComp, "State regeneration failed", 120)).toBe("error");
	});

	it("sanitizes escape-only workspace names in workspace picker, keeps Revoke Y-position invariant on hover, avoids mid-row SGR resets, and keeps Confirm visible at 36x3", async () => {
		const backend = new FakeBackend({
			kind: "online",
			status: status({
				workspaces: [
					{ name: "\x1b]2;pwned\x07\u202e", path: "/tmp/evil" },
					{ name: "volt", path: "/tmp/volt" },
				],
				clients: [
					{
						clientNodeId: "long-device-node",
						label: "Jordan's Work iPhone 16 Pro Max Titanium",
						pairedAtMs: Date.now() - 60_000,
						lastSeenAtMs: Date.now(),
						allowedTools: ["read"],
						usesDefaultTools: false,
						rpcGrant: RPC_GRANT,
					},
				],
			}),
		});
		let rows = 36;
		const component = new RemoteControlCenterComponent(backend, {
			getTerminalRows: () => rows,
			getCurrentWorkspaceName: () => "volt",
			getCurrentWorkspacePath: () => "/tmp/volt",
			getCurrentSessionId: () => "session-current",
			requestRender: () => {},
			copyText: async () => {},
			onClose: () => {},
		});
		activeComponents.push(component);
		await component.start();

		// Escape-only workspace name normalizes to Unnamed workspace in workspace picker with zero OSC/BiDi leakage
		component.handleInput("p");
		selectAction(component, "Coding", 100);
		const pickerRaw = component.render(100).lines.join("\n");
		expect(pickerRaw).not.toContain("\x1b]2;");
		expect(pickerRaw).not.toContain("\u202e");
		expect(stripAnsi(pickerRaw)).toContain("Unnamed workspace");
		component.handleInput("\x1b");
		component.handleInput("\x1b");

		// Selected rail row with truncated long device label has no embedded \x1b[0m before closing \x1b[49m
		selectRailEntity(component, "Jordan's Work", 120);
		const selectedRailLine = component
			.render(120)
			.lines.find((line) => stripAnsi(line).includes("› ") && stripAnsi(line).includes("Jordan's Work"));
		expect(selectedRailLine).toBeDefined();
		const [bgOpen] = theme.bg("selectedBg", "\0").split("\0") as [string, string];
		const bgStart = selectedRailLine!.indexOf(bgOpen);
		const firstReset = selectedRailLine!.indexOf("\x1b[0m", bgStart + bgOpen.length);
		expect(bgStart).toBeGreaterThanOrEqual(0);
		expect(firstReset).toBeGreaterThan(bgStart);
		// The full 34-column rail cell precedes the first SGR reset (no mid-row reset at the ellipsis)
		expect(visibleWidth(selectedRailLine!.slice(bgStart, firstReset))).toBe(34);

		// Hovering `Revoke device…` in focused detail pane keeps its Y coordinate completely invariant
		component.handleInput("\n"); // enter detail pane
		const detailFrameBefore = component.render(120);
		const revokeButtonBefore = getInlineButtons(detailFrameBefore).find((btn) =>
			stripAnsi(detailFrameBefore.lines[btn.y] ?? "").includes("Revoke device…"),
		);
		expect(revokeButtonBefore).toBeDefined();
		revokeButtonBefore!.onHover?.();
		const detailFrameAfter = component.render(120);
		const revokeButtonAfter = getInlineButtons(detailFrameAfter).find((btn) =>
			stripAnsi(detailFrameAfter.lines[btn.y] ?? "").includes("Revoke device…"),
		);
		expect(revokeButtonAfter?.y).toBe(revokeButtonBefore!.y);

		// At ultra-short 36x3 on confirm-revoke, moving Right to Confirm slices ActionBar around the focused row
		component.handleInput("x");
		rows = 3;
		expect(renderedText(component, 36)).toContain("[ Cancel ]");
		component.handleInput("\x1b[C");
		expect(renderedText(component, 36)).toContain("[ Confirm revoke ]");
	});

	it("preserves event socket on benign pair_cancel not_found, closes on cancel_failed, and gates state regeneration on not-running", async () => {
		const tempAgentDir = mkdtempSync(join(tmpdir(), "volt-remote-backend-test-"));
		const socketPath = createDaemonControlSocketPath(tempAgentDir);
		const daemonPaths = getDaemonPaths(tempAgentDir);
		ensureDaemonDirs(daemonPaths);
		writeFileSync(daemonPaths.statePath, "{corrupt json\n");

		let cancelMode: "not_found" | "cancel_failed" = "not_found";
		const cancelRequests: string[] = [];
		const server = await startControlServer({
			socketPath,
			version: "0.80.0-test",
			handlers: {
				onRequest(connection, request) {
					if (request.type === "status") {
						connection.send({ ...status(), id: request.id });
						return;
					}
					if (request.type === "pair_request") {
						connection.send({
							type: "pair_started",
							id: request.id,
							requestId: `req-${cancelRequests.length + 1}`,
						});
						return;
					}
					if (request.type === "pair_cancel") {
						cancelRequests.push(request.requestId);
						connection.send({
							type: "error",
							id: request.id,
							code: cancelMode,
							message: cancelMode,
						});
					}
				},
			},
		});

		let probeState: "healthy" | "protocol-mismatch" | "not-running" = "protocol-mismatch";
		const backend = createRemoteControlBackend(
			{
				ensure: async () => ({ healthy: true, state: "healthy", socketPath, spawned: false }),
				probe: async () =>
					probeState === "healthy"
						? { healthy: true, state: "healthy", socketPath }
						: { healthy: false, state: probeState, socketPath },
				waitForExit: async () => "exited",
			},
			tempAgentDir,
		);
		const receivedEvents: ControlEvent[] = [];
		const unsubscribe = backend.subscribeEvents((event) => receivedEvents.push(event));

		try {
			// Live daemon with protocol-mismatch does NOT inspect state.json or offer destructive regeneration
			const mismatchSnap = await backend.load();
			expect(mismatchSnap).toEqual({ kind: "offline", state: "protocol-mismatch" });

			// Stopped daemon DOES inspect state.json and surface invalidState
			probeState = "not-running";
			const stoppedSnap = await backend.load();
			expect(stoppedSnap.kind).toBe("offline");
			if (stoppedSnap.kind === "offline") {
				expect(stoppedSnap.invalidState?.path).toBe(daemonPaths.statePath);
			}

			// Benign pair_cancel `not_found` keeps the control socket alive for keep_awake_changed events
			probeState = "healthy";
			const handle1 = await backend.beginPairing("volt", "coding", () => {});
			handle1.dispose();
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(cancelRequests).toEqual(["req-1"]);
			server.broadcast({
				type: "keep_awake_changed",
				keepAwake: { enabled: true, state: "active", method: "test" },
			});
			await new Promise((resolve) => setTimeout(resolve, 60));
			expect(receivedEvents).toContainEqual({
				type: "keep_awake_changed",
				keepAwake: { enabled: true, state: "active", method: "test" },
			});

			// Unexpected `cancel_failed` closes the control socket cleanly and reconnects on next load()
			cancelMode = "cancel_failed";
			const handle2 = await backend.beginPairing("volt", "coding", () => {});
			handle2.dispose();
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(cancelRequests).toEqual(["req-1", "req-2"]);
			const reloaded = await backend.load();
			expect(reloaded.kind).toBe("online");
		} finally {
			unsubscribe();
			await backend.close();
			await server.close();
			rmSync(tempAgentDir, { recursive: true, force: true });
		}
	});
});

describe("remote slash command", () => {
	it("is registered as a built-in command", () => {
		expect(BUILTIN_SLASH_COMMANDS).toContainEqual({
			name: "remote",
			description: "Manage daemon status, phone pairing, and remote access",
		});
	});
});
