import { Buffer } from "node:buffer";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../src/config.ts";
import type { IrohBiStreamLike } from "../src/core/protocol/transport/iroh-transport.ts";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import { DEFAULT_IROH_REMOTE_PUSH_RELAY_URL } from "../src/core/remote/iroh/push.ts";
import { decodeIrohRemoteTicketPayload } from "../src/core/remote/iroh/ticket.ts";
import { getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { createDaemonClient, type DaemonClient } from "../src/daemon/control-client.ts";
import { type ControlEvent, type ControlResponse, ControlValidators } from "../src/daemon/control-protocol.ts";
import type {
	IrohHomeRelayWatchCallback,
	IrohIncomingLike,
	IrohModuleLike,
	IrohNodeIdLike,
	IrohRelayConfigLike,
} from "../src/daemon/iroh-native.ts";
import {
	createIrohDaemonService,
	type IrohDaemonServiceConfig,
	type IrohDaemonServiceDependencies,
} from "../src/daemon/iroh-service.ts";
import { runVoltDaemon } from "../src/daemon/main.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import type { IrohManagedRelayCredential } from "../src/daemon/relay-credential.ts";
import {
	VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_CANARY_RELAY_URLS,
	VOLT_LOCAL_RELAY_URLS,
	VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_PRODUCTION_RELAY_URLS,
} from "../src/daemon/relay-deployments.ts";
import { ensureDaemonRunning, probeDaemon, waitForDaemonExit } from "../src/daemon/spawn.ts";
import { createEmptyVoltdState, type VoltdStateFileV1, VoltdStateStore } from "../src/daemon/state.ts";
import { main } from "../src/main.ts";
import { createRemoteControlBackend } from "../src/modes/interactive/components/remote-control-center.ts";

const HOST = "a".repeat(64);
const OLD_PHONE = "b".repeat(64);
const NEW_PHONE = "c".repeat(64);
const CLAIM = "d".repeat(24);

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function jsonResponse(body: object, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function credential(lifetimeMs = 600_000): IrohManagedRelayCredential {
	return {
		schemaVersion: 2,
		serviceUrl: VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		relayUrls: [...VOLT_PRODUCTION_RELAY_URLS],
		endpointNodeId: HOST,
		endpointId: "host-endpoint-original",
		grantId: "original-grant-id",
		accessToken: "original.payload.signature",
		accessTokenExpiresAt: Date.now() + lifetimeMs,
		refreshToken: `vrr_${"r".repeat(43)}`,
	};
}

function approvedExchange(phone = NEW_PHONE, grantId = "fresh-bootstrap-grant", endpointId = "fresh-host-endpoint") {
	return jsonResponse({
		grantId,
		endpointId,
		hostNodeId: HOST,
		appEndpointId: `app-endpoint-${phone.slice(0, 8)}`,
		appNodeId: phone,
		credential: {
			accessToken: "fresh.payload.signature",
			accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
			tokenType: "Bearer",
		},
	});
}

/** In-memory native boundary; broker calls are separately intercepted by fetch. */
function fakeIroh() {
	let incoming = deferred<IrohIncomingLike | undefined>();
	let watcher: IrohHomeRelayWatchCallback | undefined;
	const reconnects: IrohRelayConfigLike[] = [];
	const removals: string[] = [];
	const boundTokens: IrohRelayConfigLike[] = [];
	let removeFailure = false;
	let binds = 0;
	let port = 47000;
	let sockets: string[] = ["192.168.1.7:47000"];
	let addressChanged: (() => void) | undefined;
	const stopWatch = vi.fn(async () => {});
	const module: IrohModuleLike = {
		bindingCapabilities: () => ({ connectedHomeRelayWatch: true, reconnectRelay: true }),
		Endpoint: {
			builder: () => ({
				relayMode() {},
				secretKey() {},
				alpns() {},
				bindAddr() {},
				async bind() {
					binds++;
					return {
						id: () => ({ toString: () => HOST }),
						boundSockets: () => [`0.0.0.0:${port}`],
						watchAddr(callback) {
							addressChanged = callback;
							return { stop: stopWatch };
						},
						addr: () => ({
							id: () => ({ toString: () => HOST }),
							relayUrl: () => null,
							directAddresses: () => sockets,
						}),
						secretKey: () => ({ toBytes: () => Array<number>(32).fill(7) }),
						async online() {},
						async close() {
							incoming.resolve(undefined);
						},
						acceptNext: () => incoming.promise,
						async reconnectRelay(config) {
							reconnects.push(config);
							watcher?.(null, [config.url]);
						},
						async removeRelay(url) {
							removals.push(url);
							if (removeFailure) throw new Error("injected native removal failure");
							return true;
						},
						watchHomeRelay(callback) {
							watcher = callback;
							return {
								async stop() {
									watcher = undefined;
								},
							};
						},
					};
				},
			}),
		},
		EndpointAddr: class {
			id: () => IrohNodeIdLike;
			relayUrl: () => string | null;
			directAddresses: () => string[];
			constructor(id: IrohNodeIdLike, relayUrl?: string | null, addresses: string[] = []) {
				this.id = () => id;
				this.relayUrl = () => relayUrl ?? null;
				this.directAddresses = () => addresses;
			}
		},
		EndpointTicket: {
			fromAddr: (addr) => ({
				toString: () => [addr.id().toString(), addr.relayUrl(), ...addr.directAddresses()].join("|"),
			}),
		},
		RelayMap: {
			empty: () => ({
				insert: (config) => {
					boundTokens.push(config);
				},
			}),
		},
		RelayMode: { disabled() {}, custom() {}, customFromUrls() {} },
		presetMinimal() {},
		presetN0() {},
		presetN0DisableRelay() {},
	};
	return {
		module,
		stopWatch,
		endAcceptLoop: () => incoming.resolve(undefined),
		set port(value: number) {
			port = value;
		},
		set sockets(value: string[]) {
			sockets = value;
			addressChanged?.();
		},
		observeHomeRelays(urls: string[]) {
			watcher?.(null, urls);
		},
		reconnects,
		removals,
		boundTokens,
		get binds() {
			return binds;
		},
		set removeFailure(value: boolean) {
			removeFailure = value;
		},
		async pair(ticket: string, phone: string): Promise<Record<string, unknown>> {
			const payload = decodeIrohRemoteTicketPayload(ticket);
			return this.connect(phone, payload.workspace, payload.secret);
		},
		/** Handshake as `phone`; omit the secret to reconnect an already-paired device. */
		async connect(phone: string, workspace: string, secret?: string): Promise<Record<string, unknown>> {
			const response = deferred<Record<string, unknown>>();
			const closed = deferred<void>();
			let delivered = false;
			let opened = false;
			const stream: IrohBiStreamLike = {
				recv: {
					async read() {
						if (delivered) return undefined;
						delivered = true;
						return Array.from(
							Buffer.from(
								`${JSON.stringify({ type: "volt_iroh_hello", protocol: "volt/1", workspace, workspaceDiscovery: { purpose: "list_sessions" }, ...(secret === undefined ? {} : { secret }), clientLabel: "Fresh phone" })}\n`,
							),
						);
					},
					async stop() {},
				},
				send: {
					async writeAll(bytes) {
						response.resolve(JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>);
					},
					async finish() {},
					async reset() {},
				},
			};
			const next = incoming;
			incoming = deferred<IrohIncomingLike | undefined>();
			next.resolve({
				async refuse() {},
				async accept() {
					return {
						async connect() {
							return {
								remoteId: () => ({ toString: () => phone }),
								setMaxConcurrentBiStreams() {},
								close() {
									closed.resolve();
								},
								closed: () => closed.promise,
								async acceptBi() {
									if (!opened) {
										opened = true;
										return stream;
									}
									await closed.promise;
									throw new Error("done");
								},
							};
						},
					};
				},
			});
			try {
				return await response.promise;
			} finally {
				closed.resolve();
			}
		},
	};
}

/** State of a computer with a paired phone, a workspace, and a worktree of a session. */
function savedHostState() {
	const state = createEmptyVoltdState();
	state.workspaces = [{ name: "saved", path: tmpdir() }];
	state.workspaceGenerationCounter = 1;
	state.workspaceGenerations = [{ workspaceName: "saved", generation: 1 }];
	state.worktrees = [
		{
			id: "saved-tree",
			workspaceName: "saved",
			path: join(tmpdir(), "saved-checkout"),
			branch: "saved-branch",
			createdAt: 1,
			sessionIds: ["saved-session"],
		},
	];
	const access = createIrohRemotePresetAccess("review");
	state.clients = [
		{
			nodeId: OLD_PHONE,
			label: "Original phone",
			allowedWorkspaces: ["*"],
			pairedAt: 1,
			lastSeenAt: 2,
			allowedTools: access.allowedTools,
			rpcGrant: access.rpcGrant,
		},
	];
	return { state, access };
}

async function storeLocalSession(agentDir: string): Promise<void> {
	const session = await SessionManager.create(agentDir, getDefaultSessionDir(agentDir), { id: "local-session" });
	await session.logWriter.appendSessionInfo("Preserved local session");
	await session.closePersistence();
}

async function expectLocalSessionPreserved(agentDir: string): Promise<void> {
	const saved = await SessionManager.findForResume(getDefaultSessionDir(agentDir), "local-session");
	if (saved === undefined) throw new Error("local session was removed");
	const reopened = await SessionManager.open(saved);
	expect(reopened.getSessionName()).toBe("Preserved local session");
	await reopened.closePersistence();
}

async function startFixture(
	options: {
		/** Start again on the folder of a stopped fixture, which keeps its state. */
		agentDir?: string;
		state?: VoltdStateFileV1;
		config?: IrohDaemonServiceConfig;
		dependencies?: Omit<IrohDaemonServiceDependencies, "loadIrohModule">;
		missingNative?: boolean;
		settings?: object;
	} = {},
) {
	const agentDir = options.agentDir ?? mkdtempSync(join(tmpdir(), "volt-relay-recovery-"));
	const paths = getDaemonPaths(agentDir);
	if (!existsSync(paths.statePath)) {
		mkdirSync(paths.daemonDir, { recursive: true });
		const state = options.state ?? createEmptyVoltdState();
		state.irohSecretKey = Array<number>(32).fill(7);
		state.settings.worktreeCleanup = { pruneOnStart: false };
		writeFileSync(paths.statePath, JSON.stringify(state));
	}
	const settingsPath = join(agentDir, "settings.json");
	const writeSettings = (settings: object) =>
		// A scratch root of its own: a daemon does not stop before it has swept the root, and the shared one can be large.
		writeFileSync(settingsPath, JSON.stringify({ scratch: { root: join(agentDir, "scratch") }, ...settings }));
	if (options.settings !== undefined || !existsSync(settingsPath)) writeSettings(options.settings ?? {});
	const native = fakeIroh();
	const daemon = runVoltDaemon({ agentDir, foreground: false }, [
		createIrohDaemonService(options.config, {
			...options.dependencies,
			loadIrohModule: () =>
				options.missingNative
					? { error: new Error("missing binding") }
					: {
							iroh: native.module,
							capabilities: native.module.bindingCapabilities(),
						},
		}),
	]);
	let probe = await probeDaemon(agentDir);
	for (let attempts = 0; !probe.healthy && attempts < 100; attempts++) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		probe = await probeDaemon(agentDir);
	}
	expect(probe.healthy).toBe(true);
	const events: ControlEvent[] = [];
	const control = createDaemonClient({
		onEvent: (event) => {
			events.push(event);
		},
		socketPath: probe.socketPath,
		authToken: probe.authToken,
		version: "test",
		client: "tui",
		reconnect: false,
	});
	const stop = async () => {
		await control.request({ type: "shutdown" });
		await expect(daemon).resolves.toBe(0);
		await control.close();
	};
	return {
		agentDir,
		native,
		control,
		events,
		readState: () => JSON.parse(readFileSync(paths.statePath, "utf8")) as VoltdStateFileV1,
		writeSettings,
		/** Shut the daemon down and keep its folder. */
		stop,
		async close() {
			await stop();
			rmSync(agentDir, { recursive: true, force: true });
		},
	};
}

/** The `index`th pairing ticket event once it arrives: events may follow the `pair_started` response. */
async function pairingTicketEvent(
	events: readonly ControlEvent[],
	index: number,
): Promise<Extract<ControlEvent, { type: "pairing_progress" }> & { ticket: string }> {
	return await vi.waitFor(() => {
		const found = events.filter((event) => event.type === "pairing_progress" && event.phase === "ticket")[index];
		if (found?.type !== "pairing_progress" || found.ticket === undefined) throw new Error("pairing ticket missing");
		return { ...found, ticket: found.ticket };
	});
}

async function status(control: DaemonClient): Promise<Extract<ControlResponse, { type: "status_result" }>> {
	const result = await control.request({ type: "status" });
	if (result.type !== "status_result") throw new Error("status missing");
	return result;
}

/** Registers the fixture's agent directory as the shared workspace that pairing requests name. */
async function registerPairingWorkspace(fixture: { agentDir: string; control: DaemonClient }): Promise<void> {
	expect(
		await fixture.control.request({ type: "workspace_register", name: "repo", path: fixture.agentDir }),
	).toMatchObject({ type: "ok" });
}

/** Paired clients without presence metadata (label, last seen) that a reconnect may refresh. */
async function pairedClientGrants(control: DaemonClient) {
	const result = await control.request({ type: "clients_list" });
	if (result.type !== "clients_result") throw new Error("clients missing");
	return result.clients.map(({ clientNodeId, pairedAtMs, allowedTools, usesDefaultTools, rpcGrant }) => ({
		clientNodeId,
		pairedAtMs,
		allowedTools,
		usesDefaultTools,
		rpcGrant,
	}));
}

const deniedRefresh = (retryAfterSeconds: string) => () =>
	jsonResponse({ error: "subscription_inactive" }, 402, { "Retry-After": retryAfterSeconds });

const renewedRefresh = () =>
	jsonResponse({
		accessToken: "renewed.payload.signature",
		accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
		tokenType: "Bearer",
	});

/** Broker that only accepts host token refreshes; the response can be switched mid-test. */
function refreshBroker(initial: () => Response | Promise<Response>) {
	const requests: string[] = [];
	let respond = initial;
	vi.mocked(fetch).mockImplementation(async (input) => {
		const url = String(input);
		requests.push(url);
		if (!url.endsWith("/v1/tokens/refresh")) throw new Error(`unexpected broker request ${url}`);
		return respond();
	});
	return {
		requests,
		set(next: () => Response | Promise<Response>) {
			respond = next;
		},
	};
}

beforeEach(() => {
	vi.stubEnv("VOLT_IROH_RELAY_MODE", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_URLS", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_AUTH_TOKEN", undefined);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected broker request"));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("paired LAN discovery", () => {
	function advertiser() {
		vi.stubEnv("VOLT_DISABLE_LAN_DISCOVERY", undefined);
		const stop = vi.fn(async () => {});
		const announce = vi.fn(() => ({ ready: Promise.resolve(), stop }));
		const interfaces = () => ({
			en0: ["192.168.1.7", "192.168.1.15"].map((address) => ({ address, internal: false })),
		});
		return { stop, announce, dependencies: { lanDiscovery: { interfaces, announce } } };
	}

	function pairedState() {
		const state = createEmptyVoltdState();
		const access = createIrohRemotePresetAccess("review");
		state.clients.push({
			nodeId: OLD_PHONE,
			label: "Phone",
			allowedWorkspaces: ["*"],
			pairedAt: 1,
			lastSeenAt: 2,
			allowedTools: access.allowedTools,
			rpcGrant: access.rpcGrant,
		});
		return state;
	}

	it.each([{ settings: { remote: { lanDiscovery: false } } }, { missingNative: true }])(
		"stays silent with %o",
		async (options) => {
			const ad = advertiser();
			const fixture = await startFixture({ ...options, state: pairedState(), dependencies: ad.dependencies });
			await fixture.close();
			expect(ad.announce).not.toHaveBeenCalled();
		},
	);

	it("only publishes after durable pairing and withdraws after the last revoke", async () => {
		const ad = advertiser();
		const fixture = await startFixture({ dependencies: ad.dependencies });
		try {
			await registerPairingWorkspace(fixture);
			for (const [index, phone] of [OLD_PHONE, NEW_PHONE].entries()) {
				await fixture.control.request({ type: "pair_request", workspaceName: "repo" });
				const { ticket } = await pairingTicketEvent(fixture.events, index);
				expect(ad.announce).toHaveBeenCalledTimes(index);
				expect(await fixture.native.pair(ticket, phone)).toMatchObject({ success: true });
			}
			expect(ad.announce).toHaveBeenCalledTimes(1);
			await fixture.control.request({ type: "client_revoke", clientNodeId: OLD_PHONE });
			expect(ad.stop).not.toHaveBeenCalled();
			await fixture.control.request({ type: "client_revoke", clientNodeId: NEW_PHONE });
			expect(ad.stop).toHaveBeenCalledTimes(1);
			expect(fixture.native.stopWatch).toHaveBeenCalledTimes(1);
			fixture.native.sockets = ["192.168.1.15:47000"];
		} finally {
			await fixture.close();
		}
		expect(ad.announce).toHaveBeenCalledTimes(1);
	});

	it("does not publish when the first pairing cannot be saved", async () => {
		const ad = advertiser();
		const fixture = await startFixture({ dependencies: ad.dependencies });
		try {
			await registerPairingWorkspace(fixture);
			await fixture.control.request({ type: "pair_request", workspaceName: "repo" });
			const { ticket } = await pairingTicketEvent(fixture.events, 0);
			vi.spyOn(VoltdStateStore.prototype, "persistHostState").mockRejectedValueOnce(new Error("write failed"));
			expect(await fixture.native.pair(ticket, NEW_PHONE)).toMatchObject({ success: false });
			expect(fixture.readState().clients).toHaveLength(0);
			expect(ad.announce).not.toHaveBeenCalled();
		} finally {
			await fixture.close();
		}
	});

	it("resumes on restart, replaces changed sockets and stops on transport loss", async () => {
		const ad = advertiser();
		const fixture = await startFixture({ state: pairedState(), dependencies: ad.dependencies });
		try {
			await vi.waitFor(() =>
				expect(ad.announce).toHaveBeenCalledWith(HOST, { addresses: ["192.168.1.7"], port: 47000 }),
			);
			fixture.native.sockets = [];
			await vi.waitFor(() => expect(ad.stop).toHaveBeenCalledTimes(1));
			fixture.native.port = 47001;
			fixture.native.sockets = ["192.168.1.15:47001"];
			await vi.waitFor(() =>
				expect(ad.announce).toHaveBeenLastCalledWith(HOST, { addresses: ["192.168.1.15"], port: 47001 }),
			);
			fixture.native.endAcceptLoop();
			await vi.waitFor(() => expect(ad.stop).toHaveBeenCalledTimes(2));
		} finally {
			await fixture.close();
		}
	});

	it("keeps serving after mDNS failure and shuts down even with probing pending", async () => {
		const ad = advertiser();
		const probe = deferred<void>();
		ad.announce
			.mockImplementationOnce(() => {
				throw new Error("mDNS unavailable");
			})
			.mockReturnValueOnce({ ready: probe.promise, stop: ad.stop });
		const fixture = await startFixture({ state: pairedState(), dependencies: ad.dependencies });
		try {
			await vi.waitFor(() => expect(ad.announce).toHaveBeenCalledTimes(1));
			expect((await status(fixture.control)).remoteTransport?.state).toBe("ready");
			fixture.native.sockets = ["192.168.1.15:47000"];
			await vi.waitFor(() => expect(ad.announce).toHaveBeenCalledTimes(2));
		} finally {
			await fixture.close();
		}
		probe.resolve();
		fixture.native.sockets = ["192.168.1.7:47000"];
		await new Promise((resolve) => setImmediate(resolve));
		expect(ad.stop).toHaveBeenCalledTimes(1);
		expect(ad.announce).toHaveBeenCalledTimes(2);
	});
});

describe("managed relay credential recovery", () => {
	it("issues each QR with current sockets after enrollment and an independent one-use secret", async () => {
		const fixture = await startFixture();
		try {
			await registerPairingWorkspace(fixture);
			const request = { type: "pair_request", workspaceName: "repo" } as const;
			fixture.native.sockets = ["192.168.1.7:47000"];
			expect((await fixture.control.request(request)).type).toBe("pair_started");
			const first = decodeIrohRemoteTicketPayload((await pairingTicketEvent(fixture.events, 0)).ticket);
			vi.mocked(fetch).mockImplementationOnce(async () => {
				fixture.native.sockets = ["192.168.1.15:47000", "[fd00::2]:47100"];
				return jsonResponse({}, 503);
			});
			expect((await fixture.control.request(request)).type).toBe("pair_started");
			const { ticket } = await pairingTicketEvent(fixture.events, 1);
			const second = decodeIrohRemoteTicketPayload(ticket);
			const prefix = [HOST, VOLT_PRODUCTION_RELAY_URLS[0]].join("|");
			expect(first.irohTicket).toBe(`${prefix}|192.168.1.7:47000`);
			expect(second.irohTicket).toBe(`${prefix}|192.168.1.15:47000|[fd00::2]:47100`);
			expect(fixture.native.binds).toBe(1);
			expect(second.secret).not.toBe(first.secret);
			expect(await fixture.native.pair(ticket, NEW_PHONE)).toMatchObject({ success: true, hostNodeId: HOST });
			expect(await fixture.native.pair(ticket, OLD_PHONE)).toMatchObject({ success: false });
		} finally {
			await fixture.close();
		}
	});

	it("validates credential status without requiring it for non-managed relays", () => {
		const base = {
			type: "status_result",
			id: "status",
			version: "1.0.0",
			protocolVersion: 2,
			pid: 1,
			startedAtMs: 1,
			environment: { source: "inherited" },
			phoneConnections: 0,
			workspaces: [],
			clients: [],
			revokedClients: [],
			remoteTransport: { state: "ready" },
			remotePolicy: { denyTools: [], toolsBlockedBy: [], detachedRuntimeTtlMs: 1_800_000 },
			keepAwake: { enabled: false, state: "disabled" },
			workers: [],
		};
		expect(ControlValidators.response.Check(base)).toBe(true);
		for (const state of ["unpaired", "pairing", "active", "expired", "subscription_inactive", "revocation_pending"]) {
			expect(ControlValidators.response.Check({ ...base, relayCredential: { state, expiresAt: 123 } })).toBe(true);
		}
		for (const relayCredential of [
			{ state: "unknown" },
			{ state: ["active"] },
			{ state: "active", expiresAt: "123" },
			{ state: "expired", expiresAt: -1 },
		]) {
			expect(ControlValidators.response.Check({ ...base, relayCredential })).toBe(false);
		}
	});

	it.each(["unpaired", "active", "expired"] as const)(
		"reports %s independently of endpoint readiness",
		async (stateName) => {
			const state = createEmptyVoltdState();
			if (stateName !== "unpaired")
				state.settings.relayCredential = credential(stateName === "expired" ? -1 : 600_000);
			const fixture = await startFixture({ state });
			try {
				await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
				const current = await status(fixture.control);
				expect(current.relayCredential).toEqual({
					state: stateName,
					...(state.settings.relayCredential
						? {
								expiresAt: state.settings.relayCredential.accessTokenExpiresAt,
								nextRefreshAt: expect.any(Number),
							}
						: {}),
				});
				if (stateName === "active") {
					// Proactive refresh is scheduled inside the token's lifetime.
					expect(current.relayCredential?.nextRefreshAt).toBeLessThan(
						state.settings.relayCredential?.accessTokenExpiresAt ?? 0,
					);
				}
				expect(JSON.stringify(current.relayCredential)).not.toContain("Token");
				if (stateName === "expired") expect(fixture.native.boundTokens).toEqual([]);
			} finally {
				await fixture.close();
			}
		},
	);

	it.each([
		{ relayMode: "disabled" },
		{ relayUrls: ["https://self-managed.example.com"], relayAuthToken: "static-token" },
	] satisfies IrohDaemonServiceConfig[])("omits relay status for non-managed setup %j", async (config) => {
		const fixture = await startFixture({ config });
		try {
			expect((await status(fixture.control)).relayCredential).toBeUndefined();
		} finally {
			await fixture.close();
		}
	});

	it("reports persisted expiry even when the native binding is missing", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = credential(-1);
		const fixture = await startFixture({ state, missingNative: true });
		try {
			expect(await status(fixture.control)).toMatchObject({
				relayCredential: { state: "expired" },
				remoteTransport: { reasonCode: "native_binding_missing" },
			});
		} finally {
			await fixture.close();
		}
	});

	it("resets an inactive subscription, retries revocation, and bootstraps a different phone without restart", async () => {
		const { state, access } = savedHostState();
		const original = credential(-1);
		state.settings.relayCredential = original;
		const oldClients = structuredClone(state.clients);
		let brokerAvailable = false;
		let revokeCount = 0;
		let claimBody: Record<string, unknown> | undefined;
		const revokeGate = deferred<void>();
		const exchangeGate = deferred<void>();
		vi.mocked(fetch).mockImplementation(async (input, init) => {
			const url = String(input);
			if (url.endsWith("/tokens/refresh"))
				return jsonResponse({ error: "subscription_inactive" }, 402, { "Retry-After": "3600" });
			if (url.endsWith("/grant/revoke")) {
				revokeCount++;
				if (!brokerAvailable) {
					await revokeGate.promise;
					return new Response(null, { status: 503 });
				}
				return new Response(null, { status: 204 });
			}
			if (url.endsWith("/pairing-claims")) {
				claimBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				expect(new Headers(init?.headers).has("Authorization")).toBe(false);
				return jsonResponse({ claimId: CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201);
			}
			if (url.endsWith("/exchange")) {
				await exchangeGate.promise;
				return approvedExchange();
			}
			throw new Error(`unexpected request ${url}`);
		});
		const fixture = await startFixture({ state });
		try {
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state)
				.toBe("subscription_inactive");
			expect(
				await fixture.control.request({ type: "workspace_register", name: "repo", path: fixture.agentDir }),
			).toMatchObject({ type: "ok" });
			await storeLocalSession(fixture.agentDir);
			const before = await status(fixture.control);
			const beforeWorktrees = fixture.readState().worktrees;
			const reset = fixture.control.request({ type: "relay_credential_revoke" });
			await expect.poll(() => revokeCount).toBe(1);
			expect((await status(fixture.control)).relayCredential).toEqual({ state: "revocation_pending" });
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({
				type: "error",
				message: expect.stringContaining("already in progress"),
			});
			// A reset in progress leaves pairing for direct connections only.
			expect(await fixture.control.request({ type: "pair_request", workspaceName: "repo" })).toMatchObject({
				type: "pair_started",
			});
			const directTicket = await pairingTicketEvent(fixture.events, 0);
			expect(directTicket.relayAccessUnavailable).toContain("reset is pending");
			expect(decodeIrohRemoteTicketPayload(directTicket.ticket).relayCredentialClaim).toBeUndefined();
			expect(claimBody).toBeUndefined();
			revokeGate.resolve();
			expect(await reset).toMatchObject({ type: "error", message: expect.stringContaining("Retry the reset") });
			expect(fixture.readState().settings.relayCredentialRevocation?.refreshToken).toBe(original.refreshToken);
			brokerAvailable = true;
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			expect((await status(fixture.control)).relayCredential).toEqual({ state: "unpaired" });
			expect(fixture.readState().clients).toEqual(oldClients);
			const after = await status(fixture.control);
			expect(after.workspaces).toEqual(before.workspaces);
			expect(after.workers).toEqual(before.workers);
			expect(fixture.readState().irohSecretKey).toEqual(state.irohSecretKey);
			expect(fixture.readState().worktrees).toEqual(beforeWorktrees);
			await expectLocalSessionPreserved(fixture.agentDir);
			const pair = await fixture.control.request({ type: "pair_request", workspaceName: "repo" });
			expect(pair.type).toBe("pair_started");
			expect((await status(fixture.control)).relayCredential?.state).toBe("pairing");
			expect(claimBody).toMatchObject({ hostNodeId: HOST, hostRefreshTokenHash: expect.any(String) });
			exchangeGate.resolve();
			await expect.poll(async () => (await status(fixture.control)).relayCredential?.state).toBe("active");
			const ticket = await pairingTicketEvent(fixture.events, 1);
			expect(ticket.relayAccessUnavailable).toBeUndefined();
			expect(decodeIrohRemoteTicketPayload(ticket.ticket).relayCredentialClaim?.claimId).toBe(CLAIM);
			// The reset left the direct-only ticket valid: it carries no relay authority.
			expect(fixture.readState().pendingPairingTickets).toHaveLength(2);
			expect(await fixture.native.pair(ticket.ticket, NEW_PHONE)).toMatchObject({
				success: true,
				clientNodeId: NEW_PHONE,
				hostNodeId: HOST,
			});
			const paired = await fixture.control.request({ type: "clients_list" });
			expect(paired).toMatchObject({
				type: "clients_result",
				clients: expect.arrayContaining([
					{
						clientNodeId: OLD_PHONE,
						label: "Original phone",
						pairedAtMs: 1,
						lastSeenAtMs: 2,
						allowedTools: access.allowedTools?.split(","),
						usesDefaultTools: false,
						rpcGrant: access.rpcGrant,
					},
					expect.objectContaining({ clientNodeId: NEW_PHONE }),
				]),
			});
			expect(fixture.readState().settings.relayCredential?.grantId).toBe("fresh-bootstrap-grant");
			expect(fixture.readState().settings.relayCredential?.refreshToken).not.toBe(original.refreshToken);
			expect(fixture.native.binds).toBe(1);
		} finally {
			revokeGate.resolve();
			exchangeGate.resolve();
			await fixture.close();
		}
	});

	it("starts with a pending tombstone during broker failure and allows retry then pairing", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredentialRevocation = credential();
		let available = false;
		const exchange = deferred<Response>();
		vi.mocked(fetch).mockImplementation(async (input) => {
			if (String(input).endsWith("/grant/revoke")) return new Response(null, { status: available ? 204 : 503 });
			if (String(input).endsWith("/pairing-claims"))
				return jsonResponse({ claimId: CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201);
			return exchange.promise;
		});
		const fixture = await startFixture({ state });
		try {
			await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
			expect((await status(fixture.control)).relayCredential?.state).toBe("revocation_pending");
			expect(fixture.native.boundTokens).toEqual([]);
			await registerPairingWorkspace(fixture);
			// The pending reset blocks relay access, not pairing: the ticket pairs for direct connections only.
			expect(await fixture.control.request({ type: "pair_request", workspaceName: "repo" })).toMatchObject({
				type: "pair_started",
			});
			expect((await pairingTicketEvent(fixture.events, 0)).relayAccessUnavailable).toContain("reset is pending");
			available = true;
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			expect(await fixture.control.request({ type: "pair_request", workspaceName: "repo" })).toMatchObject({
				type: "pair_started",
			});
			expect(await pairingTicketEvent(fixture.events, 1)).not.toHaveProperty("relayAccessUnavailable");
			expect(fixture.native.binds).toBe(1);
		} finally {
			exchange.resolve(new Response(null, { status: 410 }));
			await fixture.close();
		}
	});

	it("fences a late refresh and cancels outstanding pairing tickets before returning reset success", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = credential(-1);
		const refresh = deferred<Response>();
		const exchange = deferred<Response>();
		let refreshStarted = false;
		vi.mocked(fetch).mockImplementation(async (input) => {
			const url = String(input);
			if (url.endsWith("/tokens/refresh")) {
				refreshStarted = true;
				return refresh.promise;
			}
			if (url.endsWith("/pairing-claims"))
				return jsonResponse({ claimId: CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201);
			if (url.endsWith("/exchange")) return exchange.promise;
			return new Response(null, { status: 204 });
		});
		const fixture = await startFixture({ state });
		try {
			await expect.poll(() => refreshStarted).toBe(true);
			await registerPairingWorkspace(fixture);
			expect(await fixture.control.request({ type: "pair_request", workspaceName: "repo" })).toMatchObject({
				type: "pair_started",
			});
			expect(fixture.readState().pendingPairingTickets).toHaveLength(1);
			const reset = await fixture.control.request({ type: "relay_credential_revoke" });
			expect(reset, JSON.stringify(reset)).toMatchObject({ type: "ok" });
			expect(fixture.readState().pendingPairingTickets).toEqual([]);
			expect(fixture.events).toContainEqual(
				expect.objectContaining({
					type: "pairing_progress",
					phase: "failed",
					error: expect.stringContaining("reset cancelled"),
				}),
			);
			refresh.resolve(
				jsonResponse({
					accessToken: "late.payload.signature",
					accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
					tokenType: "Bearer",
				}),
			);
			exchange.resolve(
				approvedExchange(
					NEW_PHONE,
					state.settings.relayCredential.grantId,
					state.settings.relayCredential.endpointId,
				),
			);
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(fixture.native.reconnects).toEqual([]);
			expect(fixture.readState().settings.relayCredential).toBeUndefined();
			expect((await status(fixture.control)).relayCredential?.state).toBe("unpaired");
		} finally {
			refresh.resolve(new Response(null, { status: 410 }));
			exchange.resolve(new Response(null, { status: 410 }));
			await fixture.close();
		}
	});

	it("clears subscription denial after a successful credential refresh", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = credential(-1);
		let refreshCount = 0;
		vi.mocked(fetch).mockImplementation(async () => {
			refreshCount++;
			return refreshCount === 1
				? jsonResponse({ error: "subscription_inactive" }, 402, { "Retry-After": "1" })
				: jsonResponse({
						accessToken: "renewed.payload.signature",
						accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
						tokenType: "Bearer",
					});
		});
		const fixture = await startFixture({ state });
		try {
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state)
				.toBe("subscription_inactive");
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state, { timeout: 3000 })
				.toBe("active");
			expect(fixture.readState().settings.relayCredential?.accessToken).toBe("renewed.payload.signature");
		} finally {
			await fixture.close();
		}
	});

	it("restores the relay after a mid-run suspension is renewed and logs the suspension once", async () => {
		const state = createEmptyVoltdState();
		// Live but inside the refresh lead window: the first refresh runs at startup and
		// the token expires while the subscription is still inactive.
		state.settings.relayCredential = credential(1_500);
		let removals: readonly string[] = [];
		let deniedRefreshes = 0;
		vi.mocked(fetch).mockImplementation(async () => {
			if (removals.length === 0 || deniedRefreshes < 2) {
				deniedRefreshes++;
				return jsonResponse({ error: "subscription_inactive" }, 402, { "Retry-After": "1" });
			}
			return jsonResponse({
				accessToken: "renewed.payload.signature",
				accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
				tokenType: "Bearer",
			});
		});
		const fixture = await startFixture({ state });
		removals = fixture.native.removals;
		try {
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state)
				.toBe("subscription_inactive");
			await expect
				.poll(() => fixture.native.reconnects.map((config) => config.authToken), { timeout: 10_000 })
				.toContain("renewed.payload.signature");
			expect((await status(fixture.control)).relayCredential?.state).toBe("active");
			expect(fixture.native.removals).toEqual([...VOLT_PRODUCTION_RELAY_URLS]);
			for (const url of VOLT_PRODUCTION_RELAY_URLS) {
				expect(fixture.native.reconnects).toContainEqual({ url, authToken: "renewed.payload.signature" });
			}
			expect(deniedRefreshes).toBeGreaterThanOrEqual(2);
			const log = readFileSync(getDaemonPaths(fixture.agentDir).logPath, "utf8");
			expect(log.split("managed Iroh relay credential refresh failed")).toHaveLength(2);
			expect(log).toContain("refreshed managed Iroh relay credential");
		} finally {
			await fixture.close();
		}
	}, 20_000);

	it("issues a direct-only ticket when reset supersedes broker claim creation", async () => {
		const creation = deferred<Response>();
		let creationStarted = false;
		vi.mocked(fetch).mockImplementation(async () => {
			creationStarted = true;
			return creation.promise;
		});
		const fixture = await startFixture();
		try {
			await registerPairingWorkspace(fixture);
			const pair = fixture.control.request({ type: "pair_request", workspaceName: "repo" });
			await expect.poll(() => creationStarted).toBe(true);
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			creation.resolve(
				jsonResponse({ claimId: CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201),
			);
			expect(await pair).toMatchObject({ type: "pair_started" });
			const ticket = await pairingTicketEvent(fixture.events, 0);
			expect(ticket.relayAccessUnavailable).toContain("reset interrupted");
			expect(decodeIrohRemoteTicketPayload(ticket.ticket).relayCredentialClaim).toBeUndefined();
			expect(fixture.readState().pendingPairingTickets).toEqual([
				expect.not.objectContaining({ relayCredentialClaimId: expect.anything() }),
			]);
			expect(fixture.readState().settings.relayCredentialClaim).toBeUndefined();
			expect((await status(fixture.control)).relayCredential?.state).toBe("unpaired");
		} finally {
			creation.resolve(new Response(null, { status: 410 }));
			await fixture.close();
		}
	});

	it("retains a retryable tombstone when native relay removal fails", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = credential();
		vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 204 }));
		const fixture = await startFixture({ state });
		try {
			await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
			fixture.native.removeFailure = true;
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "error" });
			expect((await status(fixture.control)).relayCredential?.state).toBe("revocation_pending");
			fixture.native.removeFailure = false;
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			expect((await status(fixture.control)).relayCredential?.state).toBe("unpaired");
		} finally {
			await fixture.close();
		}
	});

	it("stops refreshing a credential the broker rejected and recovers through reset", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = credential(-1);
		const requests: string[] = [];
		vi.mocked(fetch).mockImplementation(async (input) => {
			const url = String(input);
			requests.push(new URL(url).pathname);
			if (url.endsWith("/v1/tokens/refresh")) return jsonResponse({ error: "refresh_token_invalid" }, 401);
			// The broker already revoked the grant; revocation treats 401 as done.
			if (url.endsWith("/v1/grant/revoke")) return jsonResponse({ error: "refresh_token_invalid" }, 401);
			throw new Error(`unexpected broker request ${url}`);
		});
		const fixture = await startFixture({ state, dependencies: { relayCredentialCheckMinIntervalMs: 0 } });
		try {
			await registerPairingWorkspace(fixture);
			await expect.poll(async () => (await status(fixture.control)).relayCredential?.state).toBe("revoked");
			expect((await status(fixture.control)).relayCredential?.nextRefreshAt).toBeUndefined();
			// A retryable failure would back off about 1s, then 2s; nothing is retried.
			await new Promise((resolve) => setTimeout(resolve, 3_500));
			expect(requests).toEqual(["/v1/tokens/refresh"]);

			expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({
				type: "error",
				code: "relay_credential_check_unavailable",
				message: expect.stringContaining("volt remote credential revoke"),
			});
			// A revoked credential blocks relay access, not pairing.
			expect(await fixture.control.request({ type: "pair_request", workspaceName: "repo" })).toMatchObject({
				type: "pair_started",
			});
			expect((await pairingTicketEvent(fixture.events, 0)).relayAccessUnavailable).toContain(
				"volt remote credential revoke",
			);
			expect(requests).toEqual(["/v1/tokens/refresh"]);
			const log = readFileSync(getDaemonPaths(fixture.agentDir).logPath, "utf8");
			expect(log.split("relay refresh stopped")).toHaveLength(2);

			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			expect((await status(fixture.control)).relayCredential?.state).toBe("unpaired");
			expect(fixture.readState().settings.relayCredential).toBeUndefined();
			expect(requests).toEqual(["/v1/tokens/refresh", "/v1/grant/revoke"]);
		} finally {
			await fixture.close();
		}
	}, 15_000);

	// Regression: #1100. Exercise the production 15-second poll after a long lapse.
	it("restores an existing phone within one short poll after a multi-day subscription lapse", async () => {
		const state = createEmptyVoltdState();
		const original = credential(-25 * 60 * 60_000);
		state.settings.relayCredential = original;
		const access = createIrohRemotePresetAccess("coding");
		state.clients = [
			{
				nodeId: OLD_PHONE,
				label: "Existing phone",
				allowedWorkspaces: [],
				pairedAt: 1,
				lastSeenAt: 2,
				allowedTools: access.allowedTools,
				rpcGrant: access.rpcGrant,
			},
		];
		const broker = refreshBroker(deniedRefresh("15"));
		const fixture = await startFixture({ state });
		try {
			await registerPairingWorkspace(fixture);
			const grants = await pairedClientGrants(fixture.control);
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state)
				.toBe("subscription_inactive");
			const renewedAt = Date.now();
			broker.set(renewedRefresh);
			await expect
				.poll(async () => (await status(fixture.control)).relayCredential?.state, { timeout: 18_000 })
				.toBe("active");
			expect(Date.now() - renewedAt).toBeLessThan(17_000);
			expect(await fixture.native.connect(OLD_PHONE, "repo")).toMatchObject({ success: true, hostNodeId: HOST });
			expect(await pairedClientGrants(fixture.control)).toEqual(grants);
			expect(fixture.readState().settings.relayCredential).toMatchObject({
				grantId: original.grantId,
				endpointId: original.endpointId,
				refreshToken: original.refreshToken,
			});
			expect(fixture.native.binds).toBe(1);
			expect(broker.requests).toHaveLength(2);
		} finally {
			await fixture.close();
		}
	}, 25_000);

	describe("renewal recovery (#375)", () => {
		it("reconnects an existing pairing within the broker Retry-After after a delayed renewal", async () => {
			const state = createEmptyVoltdState();
			// Live but inside the refresh lead window: the first refresh runs at startup and
			// the token expires while the subscription is still inactive.
			const original = credential(1_500);
			state.settings.relayCredential = original;
			const access = createIrohRemotePresetAccess("coding");
			state.clients = [
				{
					nodeId: OLD_PHONE,
					label: "Existing phone",
					allowedWorkspaces: [],
					pairedAt: 1,
					lastSeenAt: 2,
					allowedTools: access.allowedTools,
					rpcGrant: access.rpcGrant,
				},
			];
			const broker = refreshBroker(deniedRefresh("1"));
			const fixture = await startFixture({ state });
			try {
				expect(
					await fixture.control.request({ type: "workspace_register", name: "repo", path: fixture.agentDir }),
				).toMatchObject({ type: "ok" });
				const grantsBefore = await pairedClientGrants(fixture.control);
				expect(grantsBefore).toHaveLength(1);
				await expect
					.poll(async () => (await status(fixture.control)).relayCredential?.state)
					.toBe("subscription_inactive");
				await expect.poll(async () => (await status(fixture.control)).relayCredential?.nextRefreshAt).toBeDefined();
				const suspended = await status(fixture.control);
				// The next check follows the broker's Retry-After, not a fixed hourly timer.
				expect(suspended.relayCredential?.nextRefreshAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
					Date.now() + 1_000,
				);
				await expect
					.poll(() => fixture.native.removals, { timeout: 5_000 })
					.toEqual([...VOLT_PRODUCTION_RELAY_URLS]);
				expect((await status(fixture.control)).relayCredential?.state).toBe("subscription_inactive");
				// The renewal notification is delayed: more suspended retries are denied first.
				const deniedAtExpiry = broker.requests.length;
				await expect
					.poll(() => broker.requests.length, { timeout: 5_000 })
					.toBeGreaterThanOrEqual(deniedAtExpiry + 2);
				const renewedAt = Date.now();
				broker.set(renewedRefresh);
				await expect
					.poll(() => fixture.native.reconnects.map((config) => config.authToken), { timeout: 5_000 })
					.toContain("renewed.payload.signature");
				expect(Date.now() - renewedAt).toBeLessThan(3_000);
				for (const url of VOLT_PRODUCTION_RELAY_URLS) {
					expect(fixture.native.reconnects).toContainEqual({ url, authToken: "renewed.payload.signature" });
				}
				expect((await status(fixture.control)).relayCredential?.state).toBe("active");

				// The existing pairing reconnects without a pairing secret or a new claim.
				const reconnected = await fixture.native.connect(OLD_PHONE, "repo");
				expect(reconnected, JSON.stringify(reconnected)).toMatchObject({
					success: true,
					clientNodeId: OLD_PHONE,
					hostNodeId: HOST,
				});
				// Identity and grants are unchanged; only presence metadata may update on connect.
				expect(await pairedClientGrants(fixture.control)).toEqual(grantsBefore);
				const persisted = fixture.readState();
				expect(persisted.pendingPairingTickets).toEqual([]);
				expect(persisted.settings.relayCredentialClaim).toBeUndefined();
				expect(persisted.settings.relayCredential).toMatchObject({
					grantId: original.grantId,
					endpointId: original.endpointId,
					refreshToken: original.refreshToken,
					accessToken: "renewed.payload.signature",
				});
				expect(broker.requests.every((url) => url.endsWith("/v1/tokens/refresh"))).toBe(true);
				expect(fixture.native.binds).toBe(1);
				const log = readFileSync(getDaemonPaths(fixture.agentDir).logPath, "utf8");
				expect(log.split("managed Iroh relay credential refresh failed")).toHaveLength(2);
			} finally {
				await fixture.close();
			}
		}, 20_000);

		it("checks relay access immediately after renewal instead of waiting for a long Retry-After", async () => {
			const state = createEmptyVoltdState();
			state.settings.relayCredential = credential(-1);
			const broker = refreshBroker(deniedRefresh("3600"));
			const fixture = await startFixture({ state, dependencies: { relayCredentialCheckMinIntervalMs: 0 } });
			try {
				await expect
					.poll(async () => (await status(fixture.control)).relayCredential?.state)
					.toBe("subscription_inactive");
				expect((await status(fixture.control)).relayCredential?.nextRefreshAt).toBeGreaterThan(
					Date.now() + 3_500_000,
				);
				expect(broker.requests).toHaveLength(1);
				broker.set(renewedRefresh);
				expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({ type: "ok" });
				expect(broker.requests).toHaveLength(2);
				for (const url of VOLT_PRODUCTION_RELAY_URLS) {
					expect(fixture.native.reconnects).toContainEqual({ url, authToken: "renewed.payload.signature" });
				}
				const restored = (await status(fixture.control)).relayCredential;
				expect(restored?.state).toBe("active");
				expect(restored?.nextRefreshAt).toBeLessThan(restored?.expiresAt ?? 0);
			} finally {
				await fixture.close();
			}
		});

		it("refuses manual checks while relay access is active or a reset is pending", async () => {
			const active = createEmptyVoltdState();
			active.settings.relayCredential = credential();
			let fixture = await startFixture({ state: active });
			try {
				expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({
					type: "error",
					code: "relay_credential_check_unavailable",
					message: expect.stringContaining("active"),
				});
				expect(fetch).not.toHaveBeenCalled();
			} finally {
				await fixture.close();
			}

			const pending = createEmptyVoltdState();
			pending.settings.relayCredentialRevocation = credential();
			vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 503 }));
			fixture = await startFixture({ state: pending });
			try {
				expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({
					type: "error",
					code: "relay_credential_check_unavailable",
					message: expect.stringContaining("reset is pending"),
				});
				expect((await status(fixture.control)).relayCredential?.state).toBe("revocation_pending");
				expect(vi.mocked(fetch).mock.calls.every(([input]) => String(input).endsWith("/v1/grant/revoke"))).toBe(
					true,
				);
			} finally {
				await fixture.close();
			}
		});

		it("joins an in-flight check and reports broker failures with the retry still scheduled", async () => {
			const state = createEmptyVoltdState();
			state.settings.relayCredential = credential(-1);
			const broker = refreshBroker(deniedRefresh("3600"));
			const fixture = await startFixture({ state, dependencies: { relayCredentialCheckMinIntervalMs: 0 } });
			try {
				await expect
					.poll(async () => (await status(fixture.control)).relayCredential?.state)
					.toBe("subscription_inactive");
				expect(broker.requests).toHaveLength(1);
				const gate = deferred<Response>();
				broker.set(() => gate.promise);
				const checks = Promise.all([
					fixture.control.request({ type: "relay_credential_check" }),
					fixture.control.request({ type: "relay_credential_check" }),
				]);
				await expect.poll(() => broker.requests.length).toBe(2);
				expect((await status(fixture.control)).relayCredential?.nextRefreshAt).toBeUndefined();
				gate.resolve(deniedRefresh("3600")());
				expect(await checks).toEqual([
					expect.objectContaining({ type: "ok" }),
					expect.objectContaining({ type: "ok" }),
				]);
				expect(broker.requests).toHaveLength(2);

				broker.set(() => new Response(null, { status: 503 }));
				expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({
					type: "error",
					code: "relay_credential_check_failed",
					message: expect.stringContaining("503"),
				});
				expect(broker.requests).toHaveLength(3);
				const afterFailure = (await status(fixture.control)).relayCredential;
				expect(afterFailure?.state).toBe("subscription_inactive");
				// The first failure backs off about one second rather than dropping the retry.
				expect(afterFailure?.nextRefreshAt).toBeDefined();
				expect(afterFailure?.nextRefreshAt ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(Date.now() + 1_200);
			} finally {
				await fixture.close();
			}
		});

		it("answers a check inside the local floor without calling the broker", async () => {
			const state = createEmptyVoltdState();
			state.settings.relayCredential = credential(-1);
			const broker = refreshBroker(deniedRefresh("3600"));
			const fixture = await startFixture({ state });
			try {
				await expect
					.poll(async () => (await status(fixture.control)).relayCredential?.state)
					.toBe("subscription_inactive");
				expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({ type: "ok" });
				expect(broker.requests).toHaveLength(1);
				const current = (await status(fixture.control)).relayCredential;
				expect(current?.state).toBe("subscription_inactive");
				expect(current?.nextRefreshAt).toBeGreaterThan(Date.now() + 3_500_000);
			} finally {
				await fixture.close();
			}
		});

		it.each([
			{ relayState: "active", lifetimeMs: 600_000, exitCode: 0, line: "relay access: active" },
			{
				relayState: "subscription_inactive",
				lifetimeMs: -1,
				exitCode: 0,
				line: "relay access: paused (Volt Pro inactive) · next check in ",
			},
		] as const)(
			"daemon and remote status report $relayState relay access with exit code $exitCode",
			async ({ relayState, lifetimeMs, exitCode, line }) => {
				const state = createEmptyVoltdState();
				state.settings.relayCredential = credential(lifetimeMs);
				refreshBroker(deniedRefresh("3600"));
				const fixture = await startFixture({ state });
				const originalExitCode = process.exitCode;
				const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
				const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
				vi.stubEnv(ENV_AGENT_DIR, fixture.agentDir);
				async function expectStatusCommands(relayConnection: "connected" | "disconnected" | "unknown") {
					logSpy.mockClear();
					process.exitCode = undefined;
					await main(["daemon", "status", "--json"]);
					expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
						running: true,
						remoteTransport: { state: "ready", relayConnection },
						relayCredential: { state: relayState },
					});
					expect(process.exitCode ?? 0).toBe(exitCode);
					for (const command of ["daemon", "remote"]) {
						errorSpy.mockClear();
						process.exitCode = undefined;
						await main([command, "status"]);
						const text = errorSpy.mock.calls.map((call) => call.join(" ")).join("\n");
						expect(text).toContain("remote transport: ready");
						expect(text).toContain(line);
						expect(text).toContain(`relay connection: ${relayConnection}`);
						expect(process.exitCode ?? 0).toBe(exitCode);
					}
				}
				try {
					await expect.poll(async () => (await status(fixture.control)).relayCredential?.state).toBe(relayState);
					await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
					if (relayState === "active") {
						fixture.native.observeHomeRelays([...VOLT_PRODUCTION_RELAY_URLS]);
						expect((await status(fixture.control)).remoteTransport.relayConnection).toBe("connected");
						await expectStatusCommands("connected");
						fixture.native.observeHomeRelays([]);
					}
					await expectStatusCommands(relayState === "active" ? "disconnected" : "unknown");
				} finally {
					process.exitCode = originalExitCode;
					await fixture.close();
				}
			},
		);
	});

	describe("retained credential outside production relay mode (#1106)", () => {
		it.each([
			{ mode: "disabled", config: { relayMode: "disabled" }, authorization: null },
			{ mode: "development", config: { relayMode: "development" }, authorization: null },
			{ mode: "production", config: undefined, authorization: "Bearer original.payload.signature" },
		] satisfies Array<{ mode: string; config: IrohDaemonServiceConfig | undefined; authorization: string | null }>)(
			"presents the retained access token to the managed push relay only in production relay mode ($mode)",
			async ({ config, authorization }) => {
				vi.stubEnv("VOLT_PUSH_RELAY_URL", undefined);
				vi.stubEnv("VOLT_PUSH_RELAY_AUTH_TOKEN", undefined);
				const state = createEmptyVoltdState();
				state.settings.relayCredential = credential();
				const access = createIrohRemotePresetAccess("coding");
				state.clients = [
					{
						nodeId: OLD_PHONE,
						label: "Existing phone",
						allowedWorkspaces: [],
						pairedAt: 1,
						lastSeenAt: 2,
						allowedTools: access.allowedTools,
						rpcGrant: access.rpcGrant,
						pushTargets: [
							{
								id: "push-target",
								provider: "fcm",
								platform: "ios",
								pushTargetAuthToken: "push-target-token",
								enabled: true,
								createdAt: 1,
								updatedAt: 1,
							},
						],
					},
				];
				// Unpairing a phone is the daemon's cheapest request to the push relay; it carries the same
				// authorization as a notification.
				const pushRevokeUrl = `${DEFAULT_IROH_REMOTE_PUSH_RELAY_URL}/v1/push-targets/revoke`;
				vi.mocked(fetch).mockImplementation(async (input) => {
					if (String(input) !== pushRevokeUrl) throw new Error(`unexpected request ${String(input)}`);
					return jsonResponse({ status: "revoked" });
				});
				const fixture = await startFixture({ state, config });
				try {
					expect(await fixture.control.request({ type: "client_revoke", clientNodeId: OLD_PHONE })).toMatchObject({
						type: "ok",
					});
					const pushRequests = vi.mocked(fetch).mock.calls.filter(([input]) => String(input) === pushRevokeUrl);
					expect(pushRequests).toHaveLength(1);
					expect(new Headers(pushRequests[0]?.[1]?.headers).get("authorization")).toBe(authorization);
				} finally {
					await fixture.close();
				}
			},
		);

		it.each([
			// Still valid when the daemon starts, inside the refresh lead window, and expires while it runs.
			{ relayMode: "disabled", expiry: "expires while the daemon runs", lifetimeMs: 300 },
			{ relayMode: "disabled", expiry: "expired before the daemon started", lifetimeMs: -1 },
			{ relayMode: "development", expiry: "expires while the daemon runs", lifetimeMs: 300 },
			{ relayMode: "development", expiry: "expired before the daemon started", lifetimeMs: -1 },
		] as const)(
			"neither refreshes nor expires a retained credential that $expiry in $relayMode relay mode",
			async ({ relayMode, lifetimeMs }) => {
				const state = createEmptyVoltdState();
				state.settings.relayCredential = credential(lifetimeMs);
				const broker = refreshBroker(renewedRefresh);
				const fixture = await startFixture({ state, config: { relayMode } });
				try {
					await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
					// Past the token's expiry, when a live credential would have been refreshed and fenced.
					await new Promise((resolve) => setTimeout(resolve, Math.max(lifetimeMs, 0) + 500));
					expect({
						brokerRequests: broker.requests,
						persistedAccessToken: fixture.readState().settings.relayCredential?.accessToken,
						relayRemovals: fixture.native.removals,
						relayReconnects: fixture.native.reconnects,
						credentialWarnings: readFileSync(getDaemonPaths(fixture.agentDir).logPath, "utf8")
							.split("\n")
							.filter((line) => / (?:warn|error) iroh .*credential/.test(line)),
					}).toEqual({
						brokerRequests: [],
						persistedAccessToken: "original.payload.signature",
						relayRemovals: [],
						relayReconnects: [],
						credentialWarnings: [],
					});
					expect(await fixture.control.request({ type: "relay_credential_check" })).toMatchObject({
						type: "error",
						code: "relay_credential_check_unavailable",
						message: expect.stringContaining(`${relayMode} relay mode`),
					});
					expect(broker.requests).toEqual([]);
				} finally {
					await fixture.close();
				}
			},
		);

		it.each(["disabled", "development"] as const)(
			"still revokes the retained credential at the broker when a phone is unpaired and on reset in %s relay mode",
			async (relayMode) => {
				const state = createEmptyVoltdState();
				const retained = credential();
				state.settings.relayCredential = retained;
				state.settings.relayCredentialAppEndpoints = [
					{
						schemaVersion: 1,
						claimId: CLAIM,
						nodeId: OLD_PHONE,
						endpointId: "app-endpoint-original",
						revocationPending: false,
					},
				];
				const access = createIrohRemotePresetAccess("coding");
				state.clients = [
					{
						nodeId: OLD_PHONE,
						label: "Existing phone",
						allowedWorkspaces: [],
						pairedAt: 1,
						lastSeenAt: 2,
						allowedTools: access.allowedTools,
						rpcGrant: access.rpcGrant,
					},
				];
				const brokerRequests: Array<{ path: string; authorization: string | null; body: unknown }> = [];
				vi.mocked(fetch).mockImplementation(async (input, init) => {
					const url = String(input);
					if (!url.startsWith(`${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/`)) {
						throw new Error(`unexpected request ${url}`);
					}
					brokerRequests.push({
						path: url.slice(VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL.length),
						authorization: new Headers(init?.headers).get("authorization"),
						body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
					});
					return new Response(null, { status: 204 });
				});
				const fixture = await startFixture({ state, config: { relayMode } });
				try {
					const authorization = `Bearer ${retained.refreshToken}`;
					expect(await fixture.control.request({ type: "client_revoke", clientNodeId: OLD_PHONE })).toMatchObject({
						type: "ok",
					});
					expect(brokerRequests).toEqual([
						{ path: "/v1/grant/endpoints/revoke", authorization, body: { endpointId: "app-endpoint-original" } },
					]);
					expect(fixture.readState().settings.relayCredentialAppEndpoints ?? []).toEqual([]);

					expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
					expect(brokerRequests.slice(1)).toEqual([{ path: "/v1/grant/revoke", authorization, body: null }]);
					const settings = fixture.readState().settings;
					expect(settings.relayCredential).toBeUndefined();
					expect(settings.relayCredentialRevocation).toBeUndefined();
				} finally {
					await fixture.close();
				}
			},
		);
	});
});

describe("relay environment (#444)", () => {
	const DEPLOYMENTS = {
		production: {
			relayUrls: VOLT_PRODUCTION_RELAY_URLS,
			serviceUrl: VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		},
		testflight: { relayUrls: VOLT_CANARY_RELAY_URLS, serviceUrl: VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL },
	};
	type Environment = keyof typeof DEPLOYMENTS;

	function enrolledIn(environment: Environment): IrohManagedRelayCredential {
		const { relayUrls, serviceUrl } = DEPLOYMENTS[environment];
		return { ...credential(), relayUrls: [...relayUrls], serviceUrl };
	}

	const pendingExchange = () => jsonResponse({ status: "pending", retryAfterSeconds: 30 }, 202);

	/**
	 * A credential service that creates claims; `revokes` says whether it takes a revocation, and `exchange`
	 * answers whether a phone approved the claim: none did by default.
	 */
	function credentialService(revokes: boolean, exchange: () => Response = pendingExchange) {
		const requests: string[] = [];
		vi.mocked(fetch).mockImplementation(async (input) => {
			const url = String(input);
			requests.push(url);
			if (url.endsWith("/v1/pairing-claims"))
				return jsonResponse({ claimId: CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201);
			if (url.endsWith("/exchange")) return exchange();
			if (url.endsWith("/v1/grant/revoke")) return new Response(null, { status: revokes ? 204 : 503 });
			throw new Error(`unexpected request ${url}`);
		});
		return { requests, claims: () => requests.filter((url) => url.endsWith("/v1/pairing-claims")) };
	}

	type Fixture = Awaited<ReturnType<typeof startFixture>>;

	async function pairingTicket(fixture: Fixture, workspaceName: string) {
		expect(await fixture.control.request({ type: "pair_request", workspaceName })).toMatchObject({
			type: "pair_started",
		});
		return decodeIrohRemoteTicketPayload((await pairingTicketEvent(fixture.events, 0)).ticket);
	}

	const environment = async (fixture: Fixture) => (await status(fixture.control)).relayEnvironment;

	/** Runs `volt <args>` against the fixture's daemon; `onStdout` sees each text as it is printed. */
	async function runVolt(fixture: Fixture, args: string[], onStdout?: (text: string) => void) {
		const originalExitCode = process.exitCode;
		const originalAgentDir = process.env[ENV_AGENT_DIR];
		const stdout: string[] = [];
		const stderr: string[] = [];
		const logSpy = vi.spyOn(console, "log").mockImplementation((...values) => {
			stdout.push(values.join(" "));
			onStdout?.(values.join(" "));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation((...values) => {
			stderr.push(values.join(" "));
		});
		vi.stubEnv(ENV_AGENT_DIR, fixture.agentDir);
		process.exitCode = undefined;
		try {
			await main(args);
			return { exitCode: process.exitCode ?? 0, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
		} finally {
			process.exitCode = originalExitCode;
			vi.stubEnv(ENV_AGENT_DIR, originalAgentDir);
			logSpy.mockRestore();
			errorSpy.mockRestore();
		}
	}

	/** What `volt remote status` prints for the fixture's daemon, as text and with `--json`. */
	async function remoteStatus(fixture: Fixture) {
		const { stderr: text } = await runVolt(fixture, ["remote", "status"]);
		const { stdout } = await runVolt(fixture, ["remote", "status", "--json"]);
		return { text, json: JSON.parse(stdout) as { relayEnvironment?: unknown } };
	}

	/** Runs `volt remote pair <args>`. `phone` scans the ticket it prints, which ends the command. */
	const remotePair = (fixture: Fixture, args: string[] = [], phone = NEW_PHONE) =>
		runVolt(fixture, ["remote", "pair", ...args], (ticket) => void fixture.native.pair(ticket, phone));

	it.each([
		{ relay: undefined, expected: "production" },
		{ relay: "production", expected: "production" },
		{ relay: "testflight", expected: "testflight" },
	] as const)("a new host with the setting $relay issues $expected tickets", async ({ relay, expected }) => {
		const service = credentialService(true);
		const fixture = await startFixture({ settings: { remote: { relay } } });
		try {
			await registerPairingWorkspace(fixture);
			const { relayUrls, serviceUrl } = DEPLOYMENTS[expected];
			const ticket = await pairingTicket(fixture, "repo");
			expect(ticket.relayMode).toBe("production");
			expect(ticket.relayUrls).toEqual(relayUrls);
			expect(ticket.relayCredentialClaim).toMatchObject({ claimId: CLAIM, serviceUrl });
			expect(service.claims()).toEqual([`${serviceUrl}/v1/pairing-claims`]);
			expect(await environment(fixture)).toEqual({
				inUse: expected,
				...(relay === undefined ? {} : { setting: relay }),
			});
		} finally {
			await fixture.close();
		}
	});

	const claimFor = ({ serviceUrl, relayUrls }: IrohManagedRelayCredential) => ({
		schemaVersion: 1 as const,
		serviceUrl,
		relayUrls,
		hostNodeId: HOST,
		claimSecret: `vpc_${"s".repeat(43)}`,
		bootstrapRefreshToken: `vrr_${"b".repeat(43)}`,
		claimId: CLAIM,
		expiresAt: Date.now() + 600_000,
	});

	it.each(
		(["relayCredential", "relayCredentialRevocation", "relayCredentialClaim"] as const).flatMap((authority) => [
			{ authority, enrolled: "production" as const, setting: "testflight" as const },
			{ authority, enrolled: "testflight" as const, setting: "production" as const },
		]),
	)(
		"a stored $enrolled $authority outlives the setting $setting and restarts, and status says how to move",
		async ({ authority, enrolled, setting }) => {
			credentialService(false);
			const state = createEmptyVoltdState();
			const stored = enrolledIn(enrolled);
			if (authority === "relayCredentialClaim") state.settings.relayCredentialClaim = claimFor(stored);
			else state.settings[authority] = stored;
			const before = structuredClone(state.settings[authority]);
			let fixture = await startFixture({ state, settings: { remote: { relay: setting } } });
			try {
				await registerPairingWorkspace(fixture);
				for (const start of ["first", "second"]) {
					if (start === "second") {
						await fixture.stop();
						fixture = await startFixture({ agentDir: fixture.agentDir });
					}
					await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
					expect(fixture.readState().settings[authority]).toEqual(before);
					const expected = { inUse: enrolled, setting, move: "reset" };
					expect(await environment(fixture)).toEqual(expected);
					const { text, json } = await remoteStatus(fixture);
					expect(json.relayEnvironment).toEqual(expected);
					expect(text).toContain(`relay environment: ${enrolled}\n`);
					for (const part of [
						`\`remote.relay\` is \`${setting}\``,
						`keep \`remote.relay\` at \`${setting}\``,
						"run `volt remote credential revoke`",
						"run `volt daemon restart`",
						"pair again",
						"Phones that use relay access must scan a new code",
					]) {
						expect(text).toContain(part);
					}
				}
				expect((await pairingTicket(fixture, "repo")).relayUrls).toEqual(DEPLOYMENTS[enrolled].relayUrls);
			} finally {
				await fixture.close();
			}
		},
	);

	it("tells an enrolled host without the setting nothing about it", async () => {
		const state = createEmptyVoltdState();
		state.settings.relayCredential = enrolledIn("testflight");
		const fixture = await startFixture({ state });
		try {
			expect(await environment(fixture)).toEqual({ inUse: "testflight" });
			const { text } = await remoteStatus(fixture);
			expect(text).toContain("relay environment: testflight");
			expect(text).not.toContain("remote.relay");
		} finally {
			await fixture.close();
		}
	});

	it("moves an enrolled host by a reset and a restart, and keeps everything else it stored", async () => {
		const service = credentialService(true);
		const { state } = savedHostState();
		state.settings.relayCredential = enrolledIn("production");
		let fixture = await startFixture({ state });
		try {
			await storeLocalSession(fixture.agentDir);
			const kept = ({ irohSecretKey, clients, workspaces, workspaceGenerations, worktrees }: VoltdStateFileV1) => ({
				irohSecretKey,
				clients,
				workspaces,
				workspaceGenerations,
				worktrees,
			});
			const before = kept(fixture.readState());
			expect(before.clients).toEqual(state.clients);
			expect(await environment(fixture)).toEqual({ inUse: "production" });

			fixture.writeSettings({ remote: { relay: "testflight" } });
			const pending = { inUse: "production", setting: "testflight" };
			expect(await environment(fixture)).toEqual({ ...pending, move: "reset" });
			expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
			expect(service.requests).toEqual([`${DEPLOYMENTS.production.serviceUrl}/v1/grant/revoke`]);
			expect(await environment(fixture)).toEqual({ ...pending, move: "restart" });
			const { text } = await remoteStatus(fixture);
			expect(text).toContain("the running daemon still uses production. Run `volt daemon restart`");
			expect(text).not.toContain("volt remote credential revoke");

			await fixture.stop();
			fixture = await startFixture({ agentDir: fixture.agentDir });
			expect(await environment(fixture)).toEqual({ inUse: "testflight", setting: "testflight" });
			const ticket = await pairingTicket(fixture, "saved");
			expect(ticket.nodeId).toBe(HOST);
			expect(ticket.relayUrls).toEqual(DEPLOYMENTS.testflight.relayUrls);
			expect(ticket.relayCredentialClaim?.serviceUrl).toBe(DEPLOYMENTS.testflight.serviceUrl);
			expect(service.claims()).toEqual([`${DEPLOYMENTS.testflight.serviceUrl}/v1/pairing-claims`]);
			expect(kept(fixture.readState())).toEqual(before);
			await expectLocalSessionPreserved(fixture.agentDir);
		} finally {
			await fixture.close();
		}
	});

	const TESTFLIGHT = { remote: { relay: "testflight" } };
	const PRODUCTION_URL = VOLT_PRODUCTION_RELAY_URLS[0];
	it.each<{
		title: string;
		env?: Record<string, string>;
		credential?: Environment;
		options?: Parameters<typeof startFixture>[0];
		/** Why the phone transport is unavailable; ready without one. */
		reasonCode?: string;
		expected: { inUse: string; setting?: string };
	}>([
		{
			title: "VOLT_IROH_RELAY_URLS over the setting",
			env: { VOLT_IROH_RELAY_URLS: PRODUCTION_URL },
			options: { settings: TESTFLIGHT },
			expected: { inUse: "production", setting: "testflight" },
		},
		{
			title: "the service config over the setting",
			options: { settings: TESTFLIGHT, config: { relayUrls: [PRODUCTION_URL] } },
			expected: { inUse: "production", setting: "testflight" },
		},
		{
			title: "the local development relays",
			env: { VOLT_IROH_RELAY_URLS: VOLT_LOCAL_RELAY_URLS[0] },
			expected: { inUse: "local development" },
		},
		{
			title: "self-managed relays",
			env: { VOLT_IROH_RELAY_URLS: "https://self-managed.example.com" },
			expected: { inUse: "custom" },
		},
		{
			title: "relay mode development, whatever the setting",
			env: { VOLT_IROH_RELAY_MODE: "development" },
			options: { settings: TESTFLIGHT },
			expected: { inUse: "development", setting: "testflight" },
		},
		{
			title: "relay mode disabled, whatever the setting",
			env: { VOLT_IROH_RELAY_MODE: "disabled" },
			options: { settings: TESTFLIGHT },
			expected: { inUse: "disabled", setting: "testflight" },
		},
		{
			title: "the environment without the native binding",
			options: { settings: TESTFLIGHT, missingNative: true },
			reasonCode: "native_binding_missing",
			expected: { inUse: "testflight", setting: "testflight" },
		},
		{
			title: "the environment of an endpoint that failed to start",
			options: {
				settings: TESTFLIGHT,
				dependencies: {
					decorateEndpoint: () => {
						throw new Error("injected endpoint failure");
					},
				},
			},
			reasonCode: "endpoint_start_failed",
			expected: { inUse: "testflight", setting: "testflight" },
		},
		{
			title: "the relays that conflict with a stored credential",
			env: { VOLT_IROH_RELAY_URLS: PRODUCTION_URL },
			credential: "testflight",
			reasonCode: "endpoint_start_failed",
			expected: { inUse: "production" },
		},
		{
			title: "a malformed relay URL as custom",
			env: { VOLT_IROH_RELAY_URLS: "not a url" },
			options: { settings: TESTFLIGHT },
			reasonCode: "endpoint_start_failed",
			expected: { inUse: "custom", setting: "testflight" },
		},
	])("names $title", async ({ env = {}, credential: enrolled, options, reasonCode, expected }) => {
		for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
		const state = createEmptyVoltdState();
		if (enrolled !== undefined) state.settings.relayCredential = enrolledIn(enrolled);
		const fixture = await startFixture({ ...options, state });
		try {
			await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).not.toBe("starting");
			expect((await status(fixture.control)).remoteTransport.reasonCode).toBe(reasonCode);
			expect(await environment(fixture)).toEqual(expected);
			const { text, json } = await remoteStatus(fixture);
			expect(json.relayEnvironment).toEqual(expected);
			expect(text).toContain(`relay environment: ${expected.inUse}`);
			expect(text).not.toContain("remote.relay");
		} finally {
			await fixture.close();
		}
	});

	it("ignores remote.relay in the active profile and in projects", async () => {
		let fixture = await startFixture({
			settings: { defaultProfile: "away", profiles: { away: TESTFLIGHT } },
		});
		try {
			expect(await environment(fixture)).toEqual({ inUse: "production" });
			const workspace = join(fixture.agentDir, "repo");
			for (const project of [fixture.agentDir, workspace]) {
				mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
				writeFileSync(join(project, CONFIG_DIR_NAME, "settings.json"), JSON.stringify(TESTFLIGHT));
			}
			expect(
				await fixture.control.request({ type: "workspace_register", name: "repo", path: workspace }),
			).toMatchObject({ type: "ok" });
			fixture.writeSettings({});
			await fixture.stop();
			fixture = await startFixture({ agentDir: fixture.agentDir });
			expect(await environment(fixture)).toEqual({ inUse: "production" });
		} finally {
			await fixture.close();
		}
	});

	it.each(
		(["never enrolled", "after a credential revoke"] as const).flatMap((host) => [
			{ host, from: "production" as const, to: "testflight" as const },
			{ host, from: "testflight" as const, to: "production" as const },
		]),
	)(
		"volt remote pair waits for the restart that moves a computer from $from to $to, $host (#1720)",
		async ({ host, from, to }) => {
			const service = credentialService(true);
			const state = createEmptyVoltdState();
			const enrolled = host !== "never enrolled";
			if (enrolled) state.settings.relayCredential = enrolledIn(from);
			let fixture = await startFixture({ state, settings: { remote: { relay: from } } });
			const originalCwd = process.cwd();
			try {
				await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
				fixture.writeSettings({ remote: { relay: to } });
				if (enrolled) {
					expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
				}
				const pending = { inUse: from, setting: to, move: "restart" };
				expect(await environment(fixture)).toEqual(pending);
				const guidance = `\`remote.relay\` is \`${to}\`, but the running daemon still uses ${from}. Run \`volt daemon restart\`, then pair a phone.`;
				const refused = { exitCode: 1, stdout: "", stderr: `Error: ${guidance}` };

				const unregistered = join(fixture.agentDir, "unregistered");
				mkdirSync(unregistered);
				process.chdir(unregistered);
				expect(await remotePair(fixture)).toEqual(refused);
				expect((await status(fixture.control)).workspaces).toEqual([]);

				await registerPairingWorkspace(fixture);
				expect(await remotePair(fixture, ["--workspace", "repo"])).toEqual(refused);
				expect(service.claims()).toEqual([]);
				expect(fixture.readState().settings.relayCredentialClaim).toBeUndefined();
				expect(await environment(fixture)).toEqual(pending);
				expect((await remoteStatus(fixture)).text).toContain(guidance);

				await fixture.stop();
				fixture = await startFixture({ agentDir: fixture.agentDir });
				await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
				const { exitCode, stdout, stderr } = await remotePair(fixture, ["--workspace", "repo"]);
				expect({ exitCode, stderr }).toEqual({
					exitCode: 0,
					stderr: expect.stringContaining(`paired: ${NEW_PHONE}`),
				});
				const { relayUrls, serviceUrl } = DEPLOYMENTS[to];
				expect(decodeIrohRemoteTicketPayload(stdout).relayUrls).toEqual(relayUrls);
				expect(service.claims()).toEqual([`${serviceUrl}/v1/pairing-claims`]);
			} finally {
				process.chdir(originalCwd);
				await fixture.close();
			}
		},
	);

	it.each<{
		title: string;
		env?: string;
		enrolled?: boolean;
		config?: IrohDaemonServiceConfig;
		/** Written once the daemon runs. */
		settings?: object;
		expected: object;
	}>([
		{
			title: "with relay credentials for production and the setting testflight",
			enrolled: true,
			settings: TESTFLIGHT,
			expected: { inUse: "production", setting: "testflight", move: "reset" },
		},
		{ title: "without the setting", expected: { inUse: "production" } },
		{
			title: "pinned by VOLT_IROH_RELAY_URLS",
			env: VOLT_PRODUCTION_RELAY_URLS.join(","),
			settings: TESTFLIGHT,
			expected: { inUse: "production", setting: "testflight" },
		},
		{
			title: "pinned by the service config",
			config: { relayUrls: [...VOLT_PRODUCTION_RELAY_URLS] },
			settings: TESTFLIGHT,
			expected: { inUse: "production", setting: "testflight" },
		},
	])("volt remote pair pairs a computer $title (#1720)", async ({ env, enrolled, config, settings, expected }) => {
		vi.stubEnv("VOLT_IROH_RELAY_URLS", env);
		credentialService(true);
		const state = createEmptyVoltdState();
		if (enrolled) state.settings.relayCredential = enrolledIn("production");
		const fixture = await startFixture({ state, config });
		try {
			await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
			await registerPairingWorkspace(fixture);
			if (settings !== undefined) fixture.writeSettings(settings);
			expect(await environment(fixture)).toEqual(expected);
			const { exitCode, stdout, stderr } = await remotePair(fixture, ["--workspace", "repo"]);
			expect({ exitCode, stderr }).toEqual({
				exitCode: 0,
				stderr: expect.stringContaining(`paired: ${NEW_PHONE}`),
			});
			expect(decodeIrohRemoteTicketPayload(stdout).relayUrls).toEqual(VOLT_PRODUCTION_RELAY_URLS);
		} finally {
			await fixture.close();
		}
	});

	/** State of a computer with relay access whose paired phone has review access to every workspace. */
	function pairedHostState() {
		const { state } = savedHostState();
		for (const client of state.clients) client.allowedWorkspaces = [];
		const relayCredential = credential();
		state.settings.relayCredential = relayCredential;
		return { state, relayCredential };
	}

	it.each(
		[true, false].flatMap((reset) =>
			[true, false].flatMap((approved) =>
				(["coding", "review"] as const).map((access) => ({ reset, approved, access })),
			),
		),
	)(
		"volt remote pair ends when a paired phone scans its code, which then works for no other phone: credential reset $reset, relay approved $approved, --access $access (#1727)",
		async ({ reset, approved, access }) => {
			const { state, relayCredential } = pairedHostState();
			credentialService(true, () => {
				if (!approved) return pendingExchange();
				return reset
					? approvedExchange(OLD_PHONE)
					: approvedExchange(OLD_PHONE, relayCredential.grantId, relayCredential.endpointId);
			});
			let fixture = await startFixture({ state });
			try {
				await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
				await registerPairingWorkspace(fixture);
				if (reset) {
					expect(await fixture.control.request({ type: "relay_credential_revoke" })).toMatchObject({ type: "ok" });
				}
				const phoneAccess = async () => ({
					grants: await pairedClientGrants(fixture.control),
					workspaces: fixture.readState().clients.map((client) => client.allowedWorkspaces),
				});
				const before = await phoneAccess();

				const { exitCode, stdout, stderr } = await remotePair(
					fixture,
					["--workspace", "repo", "--access", access],
					OLD_PHONE,
				);
				expect({ exitCode, stderr }).toEqual({
					exitCode: 0,
					stderr: expect.stringContaining(`paired: ${OLD_PHONE}`),
				});
				expect(decodeIrohRemoteTicketPayload(stdout).relayCredentialClaim?.claimId).toBe(CLAIM);

				for (const daemon of ["same", "restarted"]) {
					if (daemon === "restarted") {
						await fixture.stop();
						fixture = await startFixture({ agentDir: fixture.agentDir });
						await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
					}
					expect(await fixture.native.pair(stdout, NEW_PHONE)).toMatchObject({
						success: false,
						outcome: "pairing_secret_consumed",
					});
					expect(await fixture.native.pair(stdout, OLD_PHONE)).toMatchObject({
						success: true,
						clientNodeId: OLD_PHONE,
					});
					expect(await phoneAccess()).toEqual(before);
					await expect
						.poll(async () => {
							const { relayCredentialClaim, relayCredentialAppEndpoints = [] } = fixture.readState().settings;
							const { relayCredential } = await status(fixture.control);
							return {
								state: relayCredential?.state,
								claim: relayCredentialClaim,
								endpoints: relayCredentialAppEndpoints.map(({ claimId, nodeId }) => ({ claimId, nodeId })),
							};
						})
						.toEqual({
							state: reset && !approved ? "unpaired" : "active",
							claim: undefined,
							endpoints: approved ? [{ claimId: CLAIM, nodeId: OLD_PHONE }] : [],
						});
				}
			} finally {
				await fixture.close();
			}
		},
	);

	it("/remote completes a pairing when a paired phone scans its code (#1727)", async () => {
		credentialService(true);
		const fixture = await startFixture({ state: pairedHostState().state });
		const backend = createRemoteControlBackend(
			{ ensure: ensureDaemonRunning, probe: (agentDir) => probeDaemon(agentDir), waitForExit: waitForDaemonExit },
			fixture.agentDir,
		);
		try {
			await expect.poll(async () => (await status(fixture.control)).remoteTransport.state).toBe("ready");
			await registerPairingWorkspace(fixture);
			const progress: ControlEvent[] = [];
			await backend.beginPairing("repo", "coding", (event) => progress.push(event));
			const { ticket } = await pairingTicketEvent(progress, 0);
			expect(await fixture.native.pair(ticket, OLD_PHONE)).toMatchObject({ success: true });
			await expect.poll(() => progress.at(-1)).toMatchObject({ phase: "completed", clientNodeId: OLD_PHONE });
		} finally {
			await backend.close();
			await fixture.close();
		}
	});
});
