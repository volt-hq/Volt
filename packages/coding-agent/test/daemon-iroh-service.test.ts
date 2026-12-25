import { Buffer } from "node:buffer";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxProvider } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	createIrohRpcTransport,
	type IrohBiStreamLike,
	readIrohJsonlLine,
} from "../src/core/protocol/transport/iroh-transport.ts";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import type { IrohRemoteAuditEvent } from "../src/core/remote/iroh/audit.ts";
import { hashIrohRemotePairingSecret } from "../src/core/remote/iroh/authorization.ts";
import { IROH_REMOTE_ALPN } from "../src/core/remote/iroh/protocol.ts";
import { decodeIrohRemoteTicketPayload } from "../src/core/remote/iroh/ticket.ts";
import { createDaemonClient, type DaemonClient } from "../src/daemon/control-client.ts";
import type { ControlEvent, RemoteTransportHealth } from "../src/daemon/control-protocol.ts";
import {
	classifyIrohHandshakeError,
	formatIrohLoadError,
	type IrohConnectionLike,
	type IrohEndpointLike,
	type IrohHomeRelayWatchCallback,
	type IrohIncomingLike,
	type IrohRelayConfigLike,
	loadIrohModule,
} from "../src/daemon/iroh-native.ts";
import { DEFAULT_IROH_REMOTE_RESOURCE_LIMITS } from "../src/daemon/iroh-resource-guard.ts";
import {
	createIrohDaemonService,
	IrohDaemonAdmissionGate,
	IrohPhysicalStreamOwner,
	resolveIrohRelayConfig,
	resolveIrohRelayCredentialServiceUrl,
} from "../src/daemon/iroh-service.ts";
import {
	createLifecycleFencedIrohStream,
	IrohStreamLifecycleClosedError,
} from "../src/daemon/iroh-stream-lifecycle.ts";
import { runVoltDaemon, type VoltdServiceExtension } from "../src/daemon/main.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import type { IrohManagedRelayCredential } from "../src/daemon/relay-credential.ts";
import {
	VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_CANARY_RELAY_URLS,
	VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_LOCAL_RELAY_URLS,
	VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_PRODUCTION_RELAY_URLS,
} from "../src/daemon/relay-deployments.ts";
import { type DaemonProbeResult, probeDaemon } from "../src/daemon/spawn.ts";
import { createDaemonHarness } from "./suite/daemon-harness.ts";
import { InProcessWorkerLauncher } from "./suite/in-process-worker-launcher.ts";
import { type PairedPhone, pairPhone } from "./utilities/daemon-phone.ts";
import { createIrohStreamPair } from "./utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "./utilities/remote-phone.ts";

const native = loadIrohModule();
const nativeAvailable = native.iroh !== undefined;
const nativeRequired = process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1";

beforeAll(() => {
	// Fixtures own their relay config and persisted credentials. Inherited canary
	// URLs or shared tokens must not override that authority in in-process daemons.
	vi.stubEnv("VOLT_IROH_RELAY_MODE", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_URLS", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_AUTH_TOKEN", undefined);
});

afterAll(() => {
	vi.unstubAllEnvs();
});

/** Registers a directory under `agentDir` as the shared workspace "ws" that pairing requests name. */
async function registerPairingWorkspace(control: DaemonClient, agentDir: string): Promise<void> {
	const path = join(agentDir, "ws");
	mkdirSync(path, { recursive: true });
	expect(await control.request({ type: "workspace_register", name: "ws", path })).toMatchObject({ type: "ok" });
}

describe("native Iroh test prerequisite", () => {
	it("reports an injected missing native binding without taking down local daemon control", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-missing-iroh-"));
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{
					loadIrohModule: () => ({
						packageVersion: "1.1.1-volt.2",
						error: Object.assign(new Error("binding omitted"), { code: "MODULE_NOT_FOUND" }),
					}),
				},
			),
		]);
		try {
			const healthy = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: healthy.socketPath,
				client: "cli",
				version: "test",
				authToken: healthy.authToken,
				reconnect: false,
			});
			const status = await control.request({ type: "status" });
			expect(status).toMatchObject({
				type: "status_result",
				remoteTransport: {
					state: "unavailable",
					reasonCode: "native_binding_missing",
					wrapperVersion: "1.1.1-volt.2",
				},
			});
			expect(await control.request({ type: "clients_list" })).toMatchObject({ type: "clients_result" });
			expect(await control.request({ type: "pair_request", workspaceName: "ws", access: "coding" })).toMatchObject({
				type: "error",
				code: "iroh_unavailable",
			});
			await control.request({ type: "shutdown" });
			await expect(daemon).resolves.toBe(0);
		} finally {
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 20_000);

	it.runIf(nativeAvailable)(
		"reports injected endpoint startup failure through remote health",
		async () => {
			const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-start-failure-"));
			let control: DaemonClient | undefined;
			const daemon = runVoltDaemon({ agentDir, foreground: false }, [
				createIrohDaemonService(
					{ relayMode: "disabled" },
					{
						decorateEndpoint: () => {
							throw new Error("injected endpoint startup failure");
						},
					},
				),
			]);
			try {
				const healthy = await waitForHealthyDaemon(agentDir);
				control = createDaemonClient({
					socketPath: healthy.socketPath,
					client: "cli",
					version: "test",
					authToken: healthy.authToken,
					reconnect: false,
				});
				await expect
					.poll(
						async () => {
							const status = await control?.request({ type: "status" });
							return status?.type === "status_result" ? status.remoteTransport : undefined;
						},
						{ timeout: 5_000 },
					)
					.toMatchObject({ state: "unavailable", reasonCode: "endpoint_start_failed" });
				await control.request({ type: "shutdown" });
				await expect(daemon).resolves.toBe(0);
			} finally {
				await control?.close();
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.runIf(nativeAvailable).each([
		{
			outcome: "rejection",
			terminalAccept: () => Promise.reject(new Error("injected acceptNext rejection")),
		},
		{ outcome: "null", terminalAccept: () => Promise.resolve(null) },
		{ outcome: "undefined", terminalAccept: () => Promise.resolve(undefined) },
	] satisfies Array<{
		outcome: string;
		terminalAccept: () => Promise<IrohIncomingLike | null | undefined>;
	}>)(
		"marks a ready phone transport unavailable after acceptNext returns $outcome",
		async ({ terminalAccept }) => {
			const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-accept-terminal-"));
			const acceptTerminalGate = createDeferred();
			let acceptStarted = false;
			let daemonStopped = false;
			let control: DaemonClient | undefined;
			const daemon = runVoltDaemon({ agentDir, foreground: false }, [
				createIrohDaemonService(
					{ relayMode: "disabled" },
					{
						decorateEndpoint: (endpoint) => ({
							id: () => endpoint.id(),
							addr: () => endpoint.addr(),
							online: () => endpoint.online(),
							async acceptNext() {
								acceptStarted = true;
								await acceptTerminalGate.promise;
								return terminalAccept();
							},
							secretKey: () => endpoint.secretKey(),
							close: () => endpoint.close(),
						}),
					},
				),
			]);
			try {
				const healthy = await waitForHealthyDaemon(agentDir);
				control = createDaemonClient({
					socketPath: healthy.socketPath,
					client: "cli",
					version: "test",
					authToken: healthy.authToken,
					reconnect: false,
				});
				await expect
					.poll(
						async () => {
							const status = await control?.request({ type: "status" });
							return status?.type === "status_result" ? status.remoteTransport : undefined;
						},
						{ timeout: 5_000 },
					)
					.toMatchObject({ state: "ready" });
				await expect.poll(() => acceptStarted).toBe(true);

				acceptTerminalGate.resolve();
				await expect
					.poll(async () => {
						const status = await control?.request({ type: "status" });
						return status?.type === "status_result" ? status.remoteTransport : undefined;
					})
					.toMatchObject({ state: "unavailable", reasonCode: "endpoint_start_failed" });
				expect(
					await control.request({ type: "pair_request", workspaceName: "ws", access: "coding" }),
				).toMatchObject({
					type: "error",
					code: "iroh_unavailable",
				});
				expect((await control.request({ type: "shutdown" })).type).toBe("ok");
				await expect(daemon).resolves.toBe(0);
				daemonStopped = true;
			} finally {
				acceptTerminalGate.resolve();
				if (!daemonStopped) {
					await control?.request({ type: "shutdown" }).catch(() => {});
					await daemon;
				}
				await control?.close();
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it("loads the native adapter when required", () => {
		if (nativeRequired && !native.iroh) {
			throw new Error(formatIrohLoadError(native.error));
		}
	});

	it("loads explicit connected-watcher and relay-reconnect capabilities", () => {
		expect(native.capabilities).toEqual({ connectedHomeRelayWatch: true, reconnectRelay: true });
	});
});

interface PhoneEndpoint {
	id(): { toString(): string };
	connect(addr: unknown, alpn: number[]): Promise<PhoneConnection>;
	close(): Promise<void>;
}

interface PhoneBiStream extends IrohBiStreamLike {
	send: IrohBiStreamLike["send"] & {
		finish(): Promise<void>;
		stopped(): Promise<number | null>;
	};
}

interface PhoneConnection {
	remoteId(): { toString(): string };
	openBi(): Promise<PhoneBiStream>;
	closed(): Promise<string>;
	close(code: bigint, reason: number[]): void;
}

const ALPN = Array.from(Buffer.from(IROH_REMOTE_ALPN, "utf8"));

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

async function waitForHealthyDaemon(agentDir: string): Promise<DaemonProbeResult> {
	let status = await probeDaemon(agentDir);
	for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		status = await probeDaemon(agentDir);
	}
	expect(status.healthy).toBe(true);
	return status;
}

function readAuditEvents(agentDir: string, type?: string): IrohRemoteAuditEvent[] {
	return readFileSync(getDaemonPaths(agentDir).auditPath, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as IrohRemoteAuditEvent)
		.filter((event) => type === undefined || event.type === type);
}

async function expectIrohEndpointReady(control: DaemonClient): Promise<void> {
	const response = await control.request({ type: "client_revoke", clientNodeId: "f".repeat(64) });
	expect(response).toMatchObject({ type: "error", code: "not_found" });
}

function withRecordedRelayCredentialInstall(
	endpoint: IrohEndpointLike,
	reconnects: IrohRelayConfigLike[],
	onClose: () => void,
	removals?: string[],
	mutations?: string[],
	beforeReconnect?: () => void | Promise<void>,
): IrohEndpointLike {
	let watcher: IrohHomeRelayWatchCallback | undefined;
	return {
		id: () => endpoint.id(),
		addr: () => endpoint.addr(),
		online: () => Promise.resolve(),
		insertRelay: (config) => endpoint.insertRelay?.(config) ?? Promise.resolve(),
		reconnectRelay: async (config) => {
			await beforeReconnect?.();
			mutations?.push(`reconnect:${config.url}`);
			reconnects.push(config);
			watcher?.(null, [config.url]);
		},
		removeRelay: async (url) => {
			mutations?.push(`remove:${url}`);
			removals?.push(url);
			return (await endpoint.removeRelay?.(url)) ?? false;
		},
		watchHomeRelay: (callback) => {
			watcher = callback;
			return {
				async stop() {
					watcher = undefined;
				},
			};
		},
		acceptNext: () => endpoint.acceptNext(),
		secretKey: () => endpoint.secretKey(),
		async close() {
			onClose();
			await endpoint.close();
		},
	};
}

async function provisionManagedRelayCredentialState(
	agentDir: string,
	accessTokenLifetimeMs: number,
): Promise<IrohManagedRelayCredential> {
	let hostNodeId: string | undefined;
	let control: DaemonClient | undefined;
	let daemonStopped = false;
	const daemon = runVoltDaemon({ agentDir, foreground: false }, [
		createIrohDaemonService(
			{ relayMode: "disabled" },
			{
				decorateEndpoint: (endpoint) => {
					hostNodeId = endpoint.id().toString();
					return endpoint;
				},
			},
		),
	]);
	try {
		const status = await waitForHealthyDaemon(agentDir);
		control = createDaemonClient({
			socketPath: status.socketPath,
			client: "cli",
			version: "test",
			authToken: status.authToken,
			reconnect: false,
		});
		await expectIrohEndpointReady(control);
		expect(hostNodeId).toMatch(/^[0-9a-f]{64}$/);
		expect((await control.request({ type: "shutdown" })).type).toBe("ok");
		await daemon;
		daemonStopped = true;
	} finally {
		if (!daemonStopped) {
			await control?.request({ type: "shutdown" }).catch(() => {});
			await daemon;
		}
		await control?.close();
	}
	if (hostNodeId === undefined) throw new Error("provisioned Iroh endpoint identity is missing");
	const credential: IrohManagedRelayCredential = {
		schemaVersion: 2,
		serviceUrl: VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		relayUrls: [...VOLT_PRODUCTION_RELAY_URLS],
		endpointNodeId: hostNodeId,
		endpointId: "endpoint-unit-test",
		grantId: "grant-unit-test-id",
		accessToken: "header.payload.signature",
		accessTokenExpiresAt: Date.now() + accessTokenLifetimeMs,
		refreshToken: `vrr_${"r".repeat(43)}`,
	};
	const statePath = getDaemonPaths(agentDir).statePath;
	const state = JSON.parse(readFileSync(statePath, "utf8")) as { settings: Record<string, unknown> };
	state.settings.relayCredential = credential;
	delete state.settings.relayAuthToken;
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
	return credential;
}

function persistCanaryManagedRelayAuthority(
	agentDir: string,
	credential: IrohManagedRelayCredential,
	authority: "credential" | "claim" | "revocation",
	serviceUrl: string,
): void {
	const statePath = getDaemonPaths(agentDir).statePath;
	const state = JSON.parse(readFileSync(statePath, "utf8")) as { settings: Record<string, unknown> };
	delete state.settings.relayAuthToken;
	delete state.settings.relayCredential;
	delete state.settings.relayCredentialClaim;
	delete state.settings.relayCredentialRevocation;
	const canaryCredential = {
		...credential,
		serviceUrl,
		relayUrls: [...VOLT_CANARY_RELAY_URLS],
	};
	if (authority === "credential") {
		state.settings.relayCredential = canaryCredential;
	} else if (authority === "revocation") {
		state.settings.relayCredentialRevocation = canaryCredential;
	} else {
		state.settings.relayCredentialClaim = {
			schemaVersion: 1,
			serviceUrl,
			relayUrls: [...VOLT_CANARY_RELAY_URLS],
			hostNodeId: credential.endpointNodeId,
			claimSecret: `vpc_${"c".repeat(43)}`,
			bootstrapRefreshToken: credential.refreshToken,
			claimId: "claimabcdefghijklmnopqrs",
			expiresAt: Date.now() + 10 * 60_000,
		};
	}
	writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

async function captureIrohStartupError(
	agentDir: string,
	config: Parameters<typeof createIrohDaemonService>[0] = {},
): Promise<{
	error: string | undefined;
	endpointDecorations: number;
	remoteTransport: RemoteTransportHealth;
	startupLog: string;
}> {
	let startupError: string | undefined;
	let endpointDecorations = 0;
	let daemonStopped = false;
	let control: DaemonClient | undefined;
	const irohService = createIrohDaemonService(config, {
		decorateEndpoint: (endpoint) => {
			endpointDecorations++;
			return withRecordedRelayCredentialInstall(endpoint, [], () => {});
		},
	});
	const daemon = runVoltDaemon({ agentDir, foreground: false }, [
		(services) => {
			try {
				return irohService(services);
			} catch (error) {
				startupError = error instanceof Error ? error.message : String(error);
				return {};
			}
		},
	]);
	try {
		const status = await waitForHealthyDaemon(agentDir);
		control = createDaemonClient({
			socketPath: status.socketPath,
			client: "cli",
			version: "test",
			authToken: status.authToken,
			reconnect: false,
		});
		const statusResponse = await control.request({ type: "status" });
		if (statusResponse.type !== "status_result") throw new Error("daemon status missing");
		await control.request({ type: "shutdown" });
		await daemon;
		daemonStopped = true;
		return {
			error: startupError,
			endpointDecorations,
			remoteTransport: statusResponse.remoteTransport,
			startupLog: readFileSync(getDaemonPaths(agentDir).logPath, "utf8"),
		};
	} finally {
		if (!daemonStopped) {
			await control?.request({ type: "shutdown" }).catch(() => {});
			await daemon;
		}
		await control?.close();
	}
}

async function createPhoneEndpoint(): Promise<PhoneEndpoint> {
	const iroh = native.iroh;
	if (!iroh) {
		throw new Error("native iroh unavailable");
	}
	const builder = iroh.Endpoint.builder();
	iroh.presetMinimal(builder);
	builder.relayMode(iroh.RelayMode.disabled());
	const endpoint = (await builder.bind()) as unknown as PhoneEndpoint;
	return endpoint;
}

function withStalledClose(endpoint: IrohEndpointLike): IrohEndpointLike {
	return {
		id: () => endpoint.id(),
		addr: () => endpoint.addr(),
		online: () => endpoint.online(),
		acceptNext: () => endpoint.acceptNext(),
		secretKey: () => endpoint.secretKey(),
		async close() {
			// Begin the real native close so live transports retire, then reproduce
			// the observed native promise that never reports terminal settlement.
			void endpoint.close().catch(() => {});
			await new Promise<void>(() => {});
		},
	};
}

function withStalledOnline(
	endpoint: IrohEndpointLike,
	onlineStarted: () => void,
	onlineGate: Promise<void>,
): IrohEndpointLike {
	return {
		id: () => endpoint.id(),
		addr: () => endpoint.addr(),
		async online() {
			onlineStarted();
			await onlineGate;
		},
		...(endpoint.insertRelay === undefined ? {} : { insertRelay: endpoint.insertRelay.bind(endpoint) }),
		...(endpoint.reconnectRelay === undefined ? {} : { reconnectRelay: endpoint.reconnectRelay.bind(endpoint) }),
		...(endpoint.removeRelay === undefined ? {} : { removeRelay: endpoint.removeRelay.bind(endpoint) }),
		...(endpoint.watchHomeRelay === undefined ? {} : { watchHomeRelay: endpoint.watchHomeRelay.bind(endpoint) }),
		acceptNext: () => endpoint.acceptNext(),
		secretKey: () => endpoint.secretKey(),
		close: () => endpoint.close(),
	};
}

function withInjectedIncomings(endpoint: IrohEndpointLike, incomings: readonly IrohIncomingLike[]): IrohEndpointLike {
	let nextIncoming = 0;
	return {
		id: () => endpoint.id(),
		addr: () => endpoint.addr(),
		online: () => endpoint.online(),
		acceptNext: () => {
			if (nextIncoming < incomings.length) {
				return Promise.resolve(incomings[nextIncoming++]);
			}
			return endpoint.acceptNext();
		},
		secretKey: () => endpoint.secretKey(),
		close: () => endpoint.close(),
	};
}

/** A peer that opens no stream: acceptBi() fails with `acceptBiText` or, without one, once Volt closes the connection. */
function createStreamlessPeer(nodeId: string, acceptBiText?: string) {
	const closed = createDeferred();
	const peer = {
		acceptBiCalled: false,
		closeReason: undefined as string | undefined,
		incoming: { accept: async () => ({ connect: async () => connection }), async refuse() {} } as IrohIncomingLike,
	};
	const connection: IrohConnectionLike = {
		remoteId: () => nodeId,
		async acceptBi() {
			peer.acceptBiCalled = true;
			if (acceptBiText === undefined) await closed.promise;
			throw new Error(acceptBiText ?? "LocallyClosed");
		},
		setMaxConcurrentBiStreams() {},
		close(_errorCode, reason) {
			peer.closeReason = Buffer.from(reason).toString("utf8");
			closed.resolve();
		},
		closed: () => closed.promise,
	};
	return peer;
}

/** Runs a daemon with `service` during `run`, stops it, and returns the audit events and the text of both logs. */
async function auditDaemonRun(
	service: VoltdServiceExtension,
	run: (agentDir: string, control: DaemonClient) => Promise<void>,
): Promise<{ events: IrohRemoteAuditEvent[]; logged: string }> {
	const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-first-stream-"));
	let control: DaemonClient | undefined;
	const daemon = runVoltDaemon({ agentDir, foreground: false }, [service]);
	try {
		const status = await waitForHealthyDaemon(agentDir);
		control = createDaemonClient({
			socketPath: status.socketPath,
			client: "cli",
			version: "test",
			authToken: status.authToken,
			reconnect: false,
		});
		try {
			await run(agentDir, control);
		} finally {
			await control.request({ type: "shutdown" }).catch(() => {});
			await daemon;
		}
		const paths = getDaemonPaths(agentDir);
		return {
			events: readAuditEvents(agentDir),
			logged: readFileSync(paths.auditPath, "utf8") + readFileSync(paths.logPath, "utf8"),
		};
	} finally {
		await control?.close();
		rmSync(agentDir, { recursive: true, force: true });
	}
}

function withDeferredIncoming(
	endpoint: IrohEndpointLike,
	incomingReady: Promise<void>,
	onAcceptStarted: () => void,
	incoming: IrohIncomingLike,
): IrohEndpointLike {
	let delivered = false;
	return {
		id: () => endpoint.id(),
		addr: () => endpoint.addr(),
		online: () => endpoint.online(),
		async acceptNext() {
			if (!delivered) {
				delivered = true;
				onAcceptStarted();
				await incomingReady;
				return incoming;
			}
			return endpoint.acceptNext();
		},
		secretKey: () => endpoint.secretKey(),
		close: () => endpoint.close(),
	};
}

function withStalledRead(
	stream: IrohBiStreamLike,
	onReadStarted: () => void,
	readGate: Promise<void>,
): IrohBiStreamLike {
	return {
		recv: {
			async read() {
				onReadStarted();
				await readGate;
				return undefined;
			},
			...(stream.recv.stop === undefined ? {} : { stop: (errorCode: bigint) => stream.recv.stop?.(errorCode) }),
		},
		send: stream.send,
	};
}

function withGatedUnregisterResponse(
	stream: IrohBiStreamLike,
	onWriteStarted: () => void,
	writeGate: Promise<void>,
): IrohBiStreamLike {
	let gated = false;
	const finish = stream.send.finish?.bind(stream.send);
	const reset = stream.send.reset?.bind(stream.send);
	return {
		recv: stream.recv,
		send: {
			async writeAll(bytes) {
				const line = Buffer.from(bytes).toString("utf8");
				if (!gated && line.includes('"type":"accepted"') && line.includes('"unregistered":true')) {
					gated = true;
					onWriteStarted();
					await writeGate;
				}
				await stream.send.writeAll(bytes);
			},
			...(finish === undefined ? {} : { finish }),
			...(reset === undefined ? {} : { reset }),
		},
	};
}

async function writeJsonLine(stream: IrohBiStreamLike, value: object): Promise<void> {
	await stream.send.writeAll(Array.from(Buffer.from(`${JSON.stringify(value)}\n`, "utf8")));
}

async function readJsonLine(
	stream: IrohBiStreamLike,
	rest: Buffer = Buffer.alloc(0),
): Promise<{ value: Record<string, unknown>; rest: Buffer }> {
	const result = await readIrohJsonlLine(stream.recv, rest, { maxLineBytes: 1024 * 1024 });
	if (result.line === undefined) {
		throw new Error("stream ended before a line was received");
	}
	return { value: JSON.parse(result.line) as Record<string, unknown>, rest: result.rest };
}

// Captured from @hansjm10/volt-iroh 1.1.1-volt.7 on loopback: accept() and acceptBi() give Rust debug text, connect() display text.
const ACCEPT_TIMEOUT_TEXT = "TimedOut";
const ACCEPT_ALPN_TEXT =
	'TransportError(Error { code: Code::crypto(78), frame: None, reason: "peer doesn\'t support any known protocol", crypto: Some(NoApplicationProtocol) })';
const CONNECT_TIMEOUT_TEXT = "timed out";
const CONNECT_CLOSED_TEXT =
	"aborted by peer: the application or application protocol caused the connection to be closed during the handshake";
const CONNECT_TLS_TEXT =
	"aborted by peer: the cryptographic handshake failed: error 48: invalid peer certificate: UnknownIssuer";
const HOSTILE_ADDRESS = "203.0.113.9:4433";
const HOSTILE_TOKEN = "hs-secret-1007";
const HOSTILE_REASON = `${HOSTILE_ADDRESS} token=${HOSTILE_TOKEN}\ntimed out\nTimedOut the cryptographic handshake failed: error 120 Code::crypto(78)`;
const CONNECT_HOSTILE_CLOSE_TEXT = `closed by peer: ${HOSTILE_REASON} (code 7)`;
const acceptBiClosedText = (reason: string): string =>
	`ApplicationClosed(ApplicationClose { error_code: 0, reason: b${JSON.stringify(reason)} })`;
/** What follows the text of acceptBi() when the daemon runs with RUST_BACKTRACE=1. */
const ACCEPT_BI_BACKTRACE = "\n\nStack backtrace:\n   0: _napi_register_module_v1";
/** How connect() wraps its text when the daemon runs with RUST_BACKTRACE=1. */
const withRustBacktrace = (text: string): string =>
	`ConnectingError::ConnectionError (/rust/library/core/src/task/poll.rs:258:39)\nCaused by:\n    ${text}\n\nStack backtrace:\n   0: _napi_register_module_v1`;

describe("incoming handshake error classification", () => {
	it.each([
		["accept() timeout", ACCEPT_TIMEOUT_TEXT, "timeout"],
		["connect() timeout", CONNECT_TIMEOUT_TEXT, "timeout"],
		["connect() timeout with a backtrace", withRustBacktrace(CONNECT_TIMEOUT_TEXT), "timeout"],
		["accept() without a shared ALPN", ACCEPT_ALPN_TEXT, "alpn"],
		["accept() with another TLS alert", ACCEPT_ALPN_TEXT.replace("crypto(78)", "crypto(28)"), "tls"],
		["accept() with a transport error", ACCEPT_ALPN_TEXT.replace("Code::crypto(78)", "PROTOCOL_VIOLATION"), "other"],
		["a peer that refuses the host's identity", CONNECT_TLS_TEXT, "tls"],
		["the same with a backtrace", withRustBacktrace(CONNECT_TLS_TEXT), "tls"],
		["a TLS failure on the host", CONNECT_TLS_TEXT.replace("aborted by peer: ", ""), "tls"],
		["a peer that closes during the handshake", CONNECT_CLOSED_TEXT, "closed"],
		["a peer close with a hostile reason", `${CONNECT_CLOSED_TEXT}: ${HOSTILE_REASON}`, "closed"],
		["an application close with a hostile reason", CONNECT_HOSTILE_CLOSE_TEXT, "closed"],
		["a peer that was reset", "reset by peer", "closed"],
		["a local close", "closed", "other"],
		["acceptBi() after a peer close", acceptBiClosedText("superseded dial"), "closed"],
		["the same with a hostile reason", acceptBiClosedText(HOSTILE_REASON), "closed"],
		["the same with a backtrace", acceptBiClosedText("superseded dial") + ACCEPT_BI_BACKTRACE, "closed"],
		["acceptBi() after a transport close", `ConnectionClosed(ConnectionClose { reason: b"timed out" })`, "closed"],
		["acceptBi() after a reset", "Reset", "closed"],
		["acceptBi() timeout with a backtrace", ACCEPT_TIMEOUT_TEXT + ACCEPT_BI_BACKTRACE, "timeout"],
		["acceptBi() after a local close", "LocallyClosed", "other"],
		["a text that names a peer close later", `unknown failure: ${acceptBiClosedText("done")}`, "other"],
		["an unknown text", `unknown failure: ${CONNECT_TIMEOUT_TEXT}`, "other"],
		["an empty text", "", "other"],
	])("classifies %s", (_name, text, errorClass) => {
		expect(classifyIrohHandshakeError(new Error(text))).toBe(errorClass);
	});

	it.each([[undefined], [null], [{ message: CONNECT_TIMEOUT_TEXT }], [CONNECT_TIMEOUT_TEXT]])(
		"classifies %j, which is no Error, as other",
		(value) => {
			expect(classifyIrohHandshakeError(value)).toBe("other");
		},
	);
});

describe("relay config resolution", () => {
	it("defaults to the Volt production relays", () => {
		expect(resolveIrohRelayConfig({})).toEqual({
			relayMode: "production",
			relayUrls: VOLT_PRODUCTION_RELAY_URLS,
		});
	});

	it("binds each built-in relay deployment to its exact managed broker origin", () => {
		expect(VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL).toBe("https://credentials.volt-cli.dev");
		expect(VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL).toBe("https://credentials-canary.volt-cli.dev");
		expect(resolveIrohRelayCredentialServiceUrl("production", VOLT_PRODUCTION_RELAY_URLS)).toBe(
			VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		);
		expect(resolveIrohRelayCredentialServiceUrl("production", VOLT_CANARY_RELAY_URLS)).toBe(
			VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
		);
		expect(
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_PRODUCTION_RELAY_URLS,
				`${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/`,
			),
		).toBe(VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL);
		expect(
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_CANARY_RELAY_URLS,
				VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toBe(VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL);
	});

	it("rejects explicit broker origins that conflict with a built-in relay deployment", () => {
		expect(() =>
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_PRODUCTION_RELAY_URLS,
				VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toThrowError("explicit managed relay credential service URL conflicts with the production relay deployment");
		expect(() =>
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_CANARY_RELAY_URLS,
				VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toThrowError("explicit managed relay credential service URL conflicts with the testflight relay deployment");
		expect(() =>
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_PRODUCTION_RELAY_URLS,
				"https://credentials.volt-cli.dev:8443",
			),
		).toThrowError("explicit managed relay credential service URL conflicts with the production relay deployment");
	});

	it("binds the local development relay to the credential service on this machine", () => {
		expect(resolveIrohRelayCredentialServiceUrl("production", VOLT_LOCAL_RELAY_URLS)).toBe(
			VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL,
		);
		expect(resolveIrohRelayCredentialServiceUrl("production", ["http://127.0.0.1:3341"])).toBeUndefined();
		expect(() =>
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_LOCAL_RELAY_URLS,
				VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toThrowError(
			"explicit managed relay credential service URL conflicts with the local development relay deployment",
		);
		// A built-in relay set never takes the local credential service.
		expect(() =>
			resolveIrohRelayCredentialServiceUrl(
				"production",
				VOLT_CANARY_RELAY_URLS,
				VOLT_LOCAL_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toThrowError("explicit managed relay credential service URL conflicts with the testflight relay deployment");
	});

	it("does not assign a managed broker to self-managed or disabled relay sets", () => {
		expect(resolveIrohRelayCredentialServiceUrl("production", ["https://self-managed.example.com"])).toBeUndefined();
		expect(
			resolveIrohRelayCredentialServiceUrl(
				"production",
				["https://self-managed.example.com"],
				VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
			),
		).toBeUndefined();
		expect(resolveIrohRelayCredentialServiceUrl("disabled", VOLT_PRODUCTION_RELAY_URLS)).toBeUndefined();
	});

	it("uses VOLT_IROH_RELAY_URLS for a self-managed relay fleet", () => {
		expect(
			resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_URLS: " https://r1.example.com , https://r2.example.com ," }),
		).toEqual({
			relayMode: "production",
			relayUrls: ["https://r1.example.com", "https://r2.example.com"],
		});
	});

	it("retains persisted managed relay origins across daemon restarts", () => {
		expect(resolveIrohRelayConfig({}, {}, VOLT_CANARY_RELAY_URLS)).toEqual({
			relayMode: "production",
			relayUrls: VOLT_CANARY_RELAY_URLS,
		});
		expect(
			resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_URLS: "https://explicit.example.com" }, VOLT_CANARY_RELAY_URLS),
		).toEqual({ relayMode: "production", relayUrls: ["https://explicit.example.com"] });
	});

	it("uses the relays remote.relay names when nothing else chooses them", () => {
		expect(resolveIrohRelayConfig({}, {}, undefined, "testflight")).toEqual({
			relayMode: "production",
			relayUrls: VOLT_CANARY_RELAY_URLS,
		});
		expect(resolveIrohRelayConfig({}, {}, undefined, "production")).toEqual({
			relayMode: "production",
			relayUrls: VOLT_PRODUCTION_RELAY_URLS,
		});
	});

	it("ranks service config, VOLT_IROH_RELAY_URLS and persisted origins above remote.relay", () => {
		const config = { relayUrls: ["https://config.example.com"] };
		const env = { VOLT_IROH_RELAY_URLS: "https://env.example.com" };
		const persisted = [...VOLT_PRODUCTION_RELAY_URLS];
		const relayUrls = (...args: Parameters<typeof resolveIrohRelayConfig>) =>
			resolveIrohRelayConfig(...args).relayUrls;
		expect(relayUrls(config, env, persisted, "testflight")).toEqual(["https://config.example.com"]);
		expect(relayUrls({}, env, persisted, "testflight")).toEqual(["https://env.example.com"]);
		expect(relayUrls({}, {}, persisted, "testflight")).toEqual(VOLT_PRODUCTION_RELAY_URLS);
	});

	it.each(["development", "disabled"] as const)("ignores remote.relay in relay mode %s", (relayMode) => {
		const expected = { relayMode, relayUrls: [] };
		expect(resolveIrohRelayConfig({ relayMode }, {}, undefined, "testflight")).toEqual(expected);
		expect(resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_MODE: relayMode }, undefined, "testflight")).toEqual(
			expected,
		);
	});

	it("opts into the n0 public relays only via VOLT_IROH_RELAY_MODE=development", () => {
		expect(resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_MODE: "development" })).toEqual({
			relayMode: "development",
			relayUrls: [],
		});
		expect(resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_MODE: "disabled" })).toEqual({
			relayMode: "disabled",
			relayUrls: [],
		});
	});

	it("prefers explicit service config over the environment", () => {
		expect(
			resolveIrohRelayConfig(
				{ relayMode: "disabled" },
				{ VOLT_IROH_RELAY_MODE: "development", VOLT_IROH_RELAY_URLS: "https://ignored.example.com" },
			),
		).toEqual({ relayMode: "disabled", relayUrls: ["https://ignored.example.com"] });
		expect(
			resolveIrohRelayConfig(
				{ relayUrls: ["https://config.example.com"] },
				{ VOLT_IROH_RELAY_URLS: "https://env.example.com" },
			),
		).toEqual({ relayMode: "production", relayUrls: ["https://config.example.com"] });
	});

	it("warns on an invalid VOLT_IROH_RELAY_MODE and falls back to the default", () => {
		const resolved = resolveIrohRelayConfig({}, { VOLT_IROH_RELAY_MODE: "n0" });
		expect(resolved.relayMode).toBe("production");
		expect(resolved.relayUrls).toEqual(VOLT_PRODUCTION_RELAY_URLS);
		expect(resolved.warning).toContain("VOLT_IROH_RELAY_MODE");
	});
});

describe.skipIf(!nativeAvailable)("voltd Iroh relay restart recovery", () => {
	it("recycles a lost relay registration without replacing identity or credential authority", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-relay-recovery-"));
		const relayUrl = "https://relay-recovery.example.com";
		const relayAuthToken = "unit-test-relay-token";
		const relayReconnects: IrohRelayConfigLike[] = [];
		const controlEvents: ControlEvent[] = [];
		let emitRelayUrl: ((url: string | null) => void) | undefined;
		let endpointCloseCalls = 0;
		let watchStopped = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{ relayUrls: [relayUrl], relayAuthToken },
				{
					relayWatchApiSafe: true,
					relayReconnectApiSafe: true,
					relayRecoveryDelayMs: 20,
					relayRecoveryRetryMs: 20,
					relayRecoveryConfirmationTimeoutMs: 20,
					decorateEndpoint: (endpoint) => {
						let watcher: IrohHomeRelayWatchCallback | undefined;
						emitRelayUrl = (url) => watcher?.(null, url === null ? [] : [url]);
						return {
							id: () => endpoint.id(),
							addr: () => endpoint.addr(),
							online: () => Promise.resolve(),
							reconnectRelay: async (config) => {
								relayReconnects.push(config);
								watcher?.(null, [config.url]);
							},
							watchHomeRelay: (callback) => {
								watcher = callback;
								return {
									async stop() {
										watcher = undefined;
										watchStopped = true;
									},
								};
							},
							acceptNext: () => endpoint.acceptNext(),
							secretKey: () => endpoint.secretKey(),
							async close() {
								endpointCloseCalls++;
								await endpoint.close();
							},
						};
					},
				},
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
				onEvent: (event) => controlEvents.push(event),
			});
			await registerPairingWorkspace(control, agentDir);
			const pairAndReadNodeId = async (): Promise<string> => {
				const started = await control?.request({ type: "pair_request", workspaceName: "ws" });
				if (started?.type !== "pair_started") throw new Error("pair request did not start");
				let ticket: string | undefined;
				await expect
					.poll(() => {
						const event = controlEvents.find(
							(candidate) =>
								candidate.type === "pairing_progress" &&
								candidate.requestId === started.requestId &&
								candidate.phase === "ticket",
						);
						ticket = event?.type === "pairing_progress" ? event.ticket : undefined;
						return ticket;
					})
					.toBeTypeOf("string");
				expect(await control?.request({ type: "pair_cancel", requestId: started.requestId })).toMatchObject({
					type: "ok",
				});
				const nodeId = decodeIrohRemoteTicketPayload(ticket as string).nodeId;
				if (nodeId === undefined) throw new Error("pairing ticket node id missing");
				return nodeId;
			};

			const nodeIdBeforeLoss = await pairAndReadNodeId();
			emitRelayUrl?.(relayUrl);
			emitRelayUrl?.(null);
			await expect.poll(() => relayReconnects.length).toBe(1);
			expect(relayReconnects).toEqual([{ url: relayUrl, authToken: relayAuthToken }]);
			expect(endpointCloseCalls).toBe(0);
			expect(await pairAndReadNodeId()).toBe(nodeIdBeforeLoss);
			const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
				settings: { relayAuthToken?: string };
			};
			expect(state.settings.relayAuthToken).toBe(relayAuthToken);
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(relayReconnects).toHaveLength(1);
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
			expect(watchStopped).toBe(true);
		} finally {
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("iroh daemon lifecycle ownership", () => {
	it("closes admission synchronously and drains exactly the pre-close operation set", async () => {
		const gate = new IrohDaemonAdmissionGate();
		const first = gate.tryAcquire();
		const second = gate.tryAcquire();
		expect(first).toBeDefined();
		expect(second).toBeDefined();

		gate.close();
		expect(gate.isOpen).toBe(false);
		expect(first?.signal.aborted).toBe(true);
		expect(second?.signal.aborted).toBe(true);
		expect(first?.isCurrent()).toBe(false);
		expect(second?.isCurrent()).toBe(false);
		expect(gate.tryAcquire()).toBeUndefined();

		let drained = false;
		const draining = gate.waitForDrain().then(() => {
			drained = true;
		});
		await Promise.resolve();
		expect(drained).toBe(false);
		first?.release();
		await Promise.resolve();
		expect(drained).toBe(false);
		second?.release();
		await draining;
		expect(drained).toBe(true);
	});

	it("uses one idempotent physical stream close action from lifecycle install through outer finalization", async () => {
		const fallbackReasons: string[] = [];
		const lifecycleReasons: string[] = [];
		let reentrantClose: Promise<void> | undefined;
		const owner = new IrohPhysicalStreamOwner((reason) => {
			fallbackReasons.push(reason);
		});
		let settled = false;
		void owner.settled.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		expect(
			owner.installCloseAction((reason) => {
				lifecycleReasons.push(reason);
				reentrantClose = owner.close("reentrant_close");
			}),
		).toBe(true);

		const shutdown = owner.close("host_shutdown");
		const outerFinally = owner.close("stream_task_settled");
		expect(owner.settled).toBe(shutdown);
		expect(outerFinally).toBe(shutdown);
		expect(reentrantClose).toBe(shutdown);
		await outerFinally;

		expect(owner.isClosing).toBe(true);
		expect(settled).toBe(true);
		expect(lifecycleReasons).toEqual(["host_shutdown"]);
		expect(fallbackReasons).toEqual([]);
		expect(owner.installCloseAction(() => {})).toBe(false);
	});

	it("keeps the stream open while an installed close action writes every final frame, and fences it after", async () => {
		const finals = [
			{ type: "ended", subscriptionId: "s1", reason: "shutdown" },
			{ type: "ended", subscriptionId: "s2", reason: "shutdown" },
			{ type: "fatal", code: "host_shutdown" },
		];
		const deliver = async (fenceAfterMs: number | undefined): Promise<unknown[]> => {
			const pair = createIrohStreamPair();
			const owner = new IrohPhysicalStreamOwner(() => {}, pair.host);
			const fenced = createLifecycleFencedIrohStream(pair.host, owner.signal, () => {});
			const host = createIrohRpcTransport({ stream: fenced });
			owner.installCloseAction(
				async () => {
					// As a connection's close: every final frame is queued, then the stream is finished.
					for (const frame of finals) void Promise.resolve(host.write(frame)).catch(() => undefined);
					await Promise.resolve(host.close()).catch(() => undefined);
				},
				fenceAfterMs === undefined ? {} : { fenceAfterMs },
			);
			const received: unknown[] = [];
			const ended = Promise.withResolvers<void>();
			const phone = createIrohRpcTransport({ stream: pair.phone });
			phone.onLine((line) => {
				received.push(JSON.parse(line));
			});
			phone.onClose?.(() => ended.resolve());
			await owner.close("host_shutdown");
			if (fenceAfterMs !== undefined) {
				await ended.promise;
				expect(owner.signal.aborted).toBe(true);
			} else {
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			await Promise.resolve(phone.close()).catch(() => undefined);
			return received;
		};
		expect(await deliver(2_000)).toEqual(finals);
		// Fenced as the close starts, only the write already under way gets out.
		expect(await deliver(undefined)).toEqual(finals.slice(0, 1));
	});

	it("falls back to immediate physical close when shutdown wins before lifecycle install", async () => {
		const reasons: string[] = [];
		const owner = new IrohPhysicalStreamOwner((reason) => {
			reasons.push(reason);
		});

		await owner.close("host_shutdown");

		expect(reasons).toEqual(["host_shutdown"]);
		expect(owner.installCloseAction(() => {})).toBe(false);
	});

	it("fences application I/O without suppressing the owner's raw terminal operations", async () => {
		const readGate = createDeferred();
		const writeGate = createDeferred();
		let readCalls = 0;
		let writeCalls = 0;
		let resetCalls = 0;
		let stopCalls = 0;
		const rawStream: IrohBiStreamLike = {
			recv: {
				read: () => {
					readCalls++;
					return readGate.promise.then(() => undefined);
				},
				stop: () => {
					stopCalls++;
					return Promise.resolve();
				},
			},
			send: {
				writeAll: () => {
					writeCalls++;
					return writeGate.promise;
				},
				reset: () => {
					resetCalls++;
					return Promise.resolve();
				},
			},
		};
		const observed: Promise<unknown>[] = [];
		let terminalStream: IrohBiStreamLike | undefined;
		const owner = new IrohPhysicalStreamOwner(() => {
			void Promise.resolve(terminalStream?.send.reset?.(0n)).catch(() => {});
			void Promise.resolve(terminalStream?.recv.stop?.(0n)).catch(() => {});
		});
		const stream = createLifecycleFencedIrohStream(rawStream, owner.signal, (task) => observed.push(task));
		terminalStream = stream;

		const read = stream.recv.read(1);
		const write = stream.send.writeAll([1]);
		await owner.close("host_shutdown");

		await expect(read).rejects.toBeInstanceOf(IrohStreamLifecycleClosedError);
		await expect(write).rejects.toBeInstanceOf(IrohStreamLifecycleClosedError);
		expect({ readCalls, writeCalls, resetCalls, stopCalls }).toEqual({
			readCalls: 1,
			writeCalls: 1,
			resetCalls: 1,
			stopCalls: 1,
		});
		await expect(stream.recv.read(1)).rejects.toBeInstanceOf(IrohStreamLifecycleClosedError);
		await expect(stream.send.writeAll([2])).rejects.toBeInstanceOf(IrohStreamLifecycleClosedError);
		expect({ readCalls, writeCalls }).toEqual({ readCalls: 1, writeCalls: 1 });
		expect(observed).toHaveLength(4);

		readGate.resolve();
		writeGate.resolve();
		await Promise.allSettled(observed);
	});

	it("holds replacement close behind subscriber detach, zero-count publication, and active-stream removal", async () => {
		const events: string[] = [];
		let releaseLifecycle = () => {};
		const lifecycleSettled = new Promise<void>((resolve) => {
			releaseLifecycle = resolve;
		});
		const owner = new IrohPhysicalStreamOwner(() => {
			throw new Error("fallback close must not own an installed stream lifecycle");
		});
		expect(
			owner.installCloseAction(async (reason) => {
				events.push(`close_requested:${reason}`);
				await lifecycleSettled;
				events.push("physical_close_settled");
			}),
		).toBe(true);

		let replacementMayAttach = false;
		const replacementBarrier = owner.close("active_stream_replaced").then(() => {
			replacementMayAttach = true;
			events.push("replacement_attach_released");
		});
		await Promise.resolve();
		expect(replacementMayAttach).toBe(false);

		// This is the outer conversation-stream finally order. The old physical
		// owner cannot release the replacement barrier until the runtime subscriber
		// and capability-scoped lease count no longer include the old stream, and the
		// registry entry is synchronously removed.
		events.push("subscriber_detached");
		events.push("lease_count_zero");
		events.push("active_stream_removed");
		releaseLifecycle();
		await replacementBarrier;

		expect(events).toEqual([
			"close_requested:active_stream_replaced",
			"subscriber_detached",
			"lease_count_zero",
			"active_stream_removed",
			"physical_close_settled",
			"replacement_attach_released",
		]);
	});
});

describe.skipIf(!nativeAvailable)("voltd iroh service (loopback)", () => {
	let agentDir: string;
	let workspaceDir: string;
	let daemon: Promise<number>;
	let daemonStopped = false;
	let control: DaemonClient;
	const controlEvents: ControlEvent[] = [];

	beforeAll(async () => {
		agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-"));
		workspaceDir = join(agentDir, "ws");
		mkdirSync(workspaceDir, { recursive: true });
		daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService({ relayMode: "disabled" }, { decorateEndpoint: withStalledClose }),
		]);
		let status: DaemonProbeResult = await probeDaemon(agentDir);
		for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			status = await probeDaemon(agentDir);
		}
		expect(status.healthy).toBe(true);
		control = createDaemonClient({
			socketPath: status.socketPath,
			client: "cli",
			version: "test",
			authToken: status.authToken,
			reconnect: false,
			onEvent: (event) => controlEvents.push(event),
		});
		const registered = await control.request({ type: "workspace_register", name: "ws", path: workspaceDir });
		expect(registered.type).toBe("ok");
	}, 30_000);

	afterAll(async () => {
		if (!daemonStopped) {
			try {
				await control.request({ type: "shutdown" });
			} catch {
				// daemon may already be gone
			}
		}
		await control?.close();
		await daemon;
		rmSync(agentDir, { recursive: true, force: true });
	}, 30_000);

	it("refuses a pairing request that names no workspace and registers none", async () => {
		const unnamed = { type: "pair_request", access: "coding" } as unknown as Parameters<DaemonClient["request"]>[0];
		expect(await control.request(unnamed)).toMatchObject({ type: "error", code: "invalid_request" });
		const status = await control.request({ type: "status" });
		if (status.type !== "status_result") throw new Error("status missing");
		expect(status.workspaces.map((workspace) => workspace.name)).toEqual(["ws"]);
	});

	it("pairs a phone, serves workspace discovery, and revokes", async () => {
		// Pair over the control plane.
		const pairResponse = await control.request({ type: "pair_request", workspaceName: "ws" });
		expect(pairResponse.type).toBe("pair_started");
		let ticketEvent: (ControlEvent & { type: "pairing_progress" }) | undefined;
		await expect
			.poll(
				() => {
					ticketEvent = controlEvents.find(
						(event): event is ControlEvent & { type: "pairing_progress" } =>
							event.type === "pairing_progress" && event.phase === "ticket",
					);
					return ticketEvent !== undefined;
				},
				{ timeout: 15_000 },
			)
			.toBe(true);
		const ticket = ticketEvent?.ticket;
		expect(ticket).toBeDefined();
		const payload = decodeIrohRemoteTicketPayload(ticket as string);
		expect(payload.workspace).toBe("ws");
		expect(payload.secret).toBeDefined();

		// Phone connects with the pairing secret and opens a workspaceDiscovery stream.
		const iroh = native.iroh;
		if (!iroh) {
			throw new Error("native iroh unavailable");
		}
		const phone = await createPhoneEndpoint();
		const endpointTicket = (
			iroh.EndpointTicket as unknown as { fromString(value: string): { endpointAddr(): unknown } }
		).fromString(payload.irohTicket);
		const connection = await phone.connect(endpointTicket.endpointAddr(), ALPN);
		expect(connection.remoteId().toString()).toBe(payload.nodeId);

		// A later protocol version dials the same ALPN and is told what the host accepts; the secret stays unused.
		const laterVersionStream = await connection.openBi();
		await writeJsonLine(laterVersionStream, {
			type: "volt_iroh_hello",
			protocol: "volt/2",
			workspace: "ws",
			secret: payload.secret,
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		expect((await readJsonLine(laterVersionStream)).value).toEqual({
			type: "volt_iroh_handshake",
			success: false,
			outcome: "protocol_mismatch",
			hostNodeId: payload.nodeId,
			supportedProtocols: ["volt/1"],
			error: "unsupported protocol: volt/2",
		});

		const stream = await connection.openBi();
		await writeJsonLine(stream, {
			type: "volt_iroh_hello",
			protocol: IROH_REMOTE_ALPN,
			workspace: "ws",
			secret: payload.secret,
			clientLabel: "vitest-phone",
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		const handshake = await readJsonLine(stream);
		expect(handshake.value.type).toBe("volt_iroh_handshake");
		expect(handshake.value.success).toBe(true);
		expect(handshake.value.workspace).toBe("ws");

		// Pairing completion is pushed to the control client.
		await expect
			.poll(() => controlEvents.some((event) => event.type === "pairing_progress" && event.phase === "completed"), {
				timeout: 10_000,
			})
			.toBe(true);

		// The discovery stream is a protocol connection without a conversation: it serves its sessions query.
		const discovery = connectRemotePhone(stream, handshake.rest);
		const welcome = await discovery.hello();
		expect(welcome).toMatchObject({ type: "welcome", protocol: 1, profile: "remote" });
		expect(welcome).not.toHaveProperty("conversation");
		expect(await discovery.query("sessions")).toMatchObject({
			type: "result",
			data: { sessions: [], hasMore: false, nextCursor: null },
		});
		// Only its purpose: another workspace query is unavailable here.
		expect(await discovery.query("worktrees")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		connection.close(0n, Array.from(Buffer.from("done", "utf8")));
		await connection.closed();

		// The client is paired and reconnects WITHOUT the secret.
		const clients = await control.request({ type: "clients_list" });
		expect(clients.type).toBe("clients_result");
		if (clients.type === "clients_result") {
			expect(clients.clients).toHaveLength(1);
		}
		const pairedClientNodeId = clients.type === "clients_result" ? (clients.clients[0]?.clientNodeId as string) : "";

		// A relayed phone's daemon-backed intents come only from the worker serving its relay:
		// a control client cannot forge that authority.
		expect(pairedClientNodeId).not.toBe("");
		const missingRelay = await control.request({
			type: "worker_forward",
			relayId: "rl-missing",
			frame: {
				type: "register_push_target",
				intentId: "rp-1",
				input: {
					provider: "fcm",
					platform: "ios",
					pushTargetId: "target-1",
					pushTargetAuthToken: "token-1",
					enabled: true,
				},
			},
		});
		expect(missingRelay).toMatchObject({ type: "error", code: "forbidden" });

		const reconnection = await phone.connect(endpointTicket.endpointAddr(), ALPN);
		const reconnectStream = await reconnection.openBi();
		await writeJsonLine(reconnectStream, {
			type: "volt_iroh_hello",
			protocol: IROH_REMOTE_ALPN,
			workspace: "ws",
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		const reconnectHandshake = await readJsonLine(reconnectStream);
		expect(reconnectHandshake.value.success).toBe(true);
		const reconnectDiscovery = connectRemotePhone(reconnectStream, reconnectHandshake.rest);
		await reconnectDiscovery.hello();
		expect(await reconnectDiscovery.query("sessions")).toMatchObject({ type: "result", data: { sessions: [] } });

		// Completing one stream must leave the multi-stream connection reusable: the
		// phone finishes its side, and the host ends the connection with its FIN.
		await reconnectStream.send.finish();
		expect(await reconnectStream.send.stopped()).toBeNull();
		await reconnectDiscovery.ended;
		expect(reconnectDiscovery.frames.some((frame) => frame.type === "fatal")).toBe(false);
		const reusedStream = await reconnection.openBi();
		await writeJsonLine(reusedStream, {
			type: "volt_iroh_hello",
			protocol: IROH_REMOTE_ALPN,
			workspace: "ws",
			workspaceDiscovery: { purpose: "session_contexts" },
		});
		const reusedHandshake = await readJsonLine(reusedStream);
		expect(reusedHandshake.value.success).toBe(true);
		const reusedDiscovery = connectRemotePhone(reusedStream, reusedHandshake.rest);
		await reusedDiscovery.hello();
		expect(await reusedDiscovery.query("session_contexts", { sessionIds: ["session-missing"] })).toMatchObject({
			type: "result",
			data: {
				contexts: [{ sessionId: "session-missing", startingGitContext: null, changeContext: null, runtime: null }],
			},
		});
		reconnection.close(0n, Array.from(Buffer.from("done", "utf8")));
		await reconnection.closed();

		// Revocation closes the door: the next handshake is rejected.
		const clientNodeId = clients.type === "clients_result" ? clients.clients[0]?.clientNodeId : undefined;
		expect(clientNodeId).toBeDefined();
		const revoked = await control.request({ type: "client_revoke", clientNodeId: clientNodeId as string });
		expect(revoked.type).toBe("ok");
		const revokedConnection = await phone.connect(endpointTicket.endpointAddr(), ALPN);
		const revokedStream = await revokedConnection.openBi();
		await writeJsonLine(revokedStream, {
			type: "volt_iroh_hello",
			protocol: IROH_REMOTE_ALPN,
			workspace: "ws",
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		const revokedHandshake = await readJsonLine(revokedStream);
		expect(revokedHandshake.value.success).toBe(false);
		expect(revokedHandshake.value.outcome).toBe("client_revoked");
		const revokedStreamEnd = await readIrohJsonlLine(revokedStream.recv, revokedHandshake.rest, {
			maxLineBytes: 1024 * 1024,
		});
		expect(revokedStreamEnd.line).toBeUndefined();
		expect(revokedStreamEnd.rest).toHaveLength(0);

		// A terminal handshake failure closes only its stream. Once the host FIN is
		// observed, another stream on the same connection must still receive the
		// structured failure instead of losing it to a parent-connection close.
		const retriedRevokedStream = await revokedConnection.openBi();
		await writeJsonLine(retriedRevokedStream, {
			type: "volt_iroh_hello",
			protocol: IROH_REMOTE_ALPN,
			workspace: "ws",
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		const retriedRevokedHandshake = await readJsonLine(retriedRevokedStream);
		expect(retriedRevokedHandshake.value.success).toBe(false);
		expect(retriedRevokedHandshake.value.outcome).toBe("client_revoked");
		const retriedRevokedStreamEnd = await readIrohJsonlLine(retriedRevokedStream.recv, retriedRevokedHandshake.rest, {
			maxLineBytes: 1024 * 1024,
		});
		expect(retriedRevokedStreamEnd.line).toBeUndefined();
		expect(retriedRevokedStreamEnd.rest).toHaveLength(0);

		// Leave a live connection with an admitted handshake child at daemon
		// shutdown. Quiesce must settle that application child before core state
		// closes; endpoint/connection native settlement remains disposal work.
		await revokedConnection.openBi();
		await expect
			.poll(async () => {
				const status = await control.request({ type: "status" });
				return status.type === "status_result" ? status.phoneConnections : 0;
			})
			.toBeGreaterThan(0);
		await control.request({ type: "shutdown" });
		await daemon;
		daemonStopped = true;
		const paths = getDaemonPaths(agentDir);
		expect(existsSync(paths.pidfilePath)).toBe(false);
		expect(existsSync(paths.socketPath)).toBe(false);
		expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");
		await revokedConnection.closed();
		await phone.close();
	}, 60_000);
});

describe.skipIf(!nativeAvailable)("voltd iroh live workspace unregister", () => {
	it("delivers the response before retiring conversation authority and runtime ownership", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-live-unregister-"));
		const workspaceDir = join(agentDir, "ws");
		mkdirSync(workspaceDir, { recursive: true });
		const faux = createFauxProvider();
		const model = faux.getModel();
		writeFileSync(
			join(agentDir, "models.json"),
			`${JSON.stringify(
				{
					providers: {
						[model.provider]: {
							api: model.api,
							apiKey: "faux-key",
							baseUrl: model.baseUrl,
							models: [{ id: model.id }],
						},
					},
				},
				null,
				2,
			)}\n`,
		);
		writeFileSync(
			join(agentDir, "settings.json"),
			`${JSON.stringify({ defaultProvider: model.provider, defaultModel: model.id }, null, 2)}\n`,
		);
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		let phone: PhoneEndpoint | undefined;
		let connection: PhoneConnection | undefined;
		let pauseRacingPublications = false;
		let conversationPublicationStarted = false;
		let utilityPublicationStarted = false;
		const conversationPublicationGate = createDeferred();
		const utilityPublicationGate = createDeferred();
		const unregisterResponseWriteGate = createDeferred();
		let unregisterResponseWriteStarted = false;
		const controlEvents: ControlEvent[] = [];
		const daemon = runVoltDaemon({ agentDir, foreground: false, workerLauncher: new InProcessWorkerLauncher() }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{
					beforeAuthorizedStreamPublication: async (kind) => {
						if (!pauseRacingPublications) return;
						if (kind === "conversation") {
							conversationPublicationStarted = true;
							await conversationPublicationGate.promise;
						} else if (kind === "workspace_discovery") {
							utilityPublicationStarted = true;
							await utilityPublicationGate.promise;
						}
					},
					decorateAcceptedStream: (stream) =>
						withGatedUnregisterResponse(
							stream,
							() => {
								unregisterResponseWriteStarted = true;
							},
							unregisterResponseWriteGate.promise,
						),
				},
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
				onEvent: (event) => controlEvents.push(event),
			});
			expect(await control.request({ type: "workspace_register", name: "ws", path: workspaceDir })).toMatchObject({
				type: "ok",
			});
			const pairStarted = await control.request({ type: "pair_request", workspaceName: "ws", access: "full" });
			expect(pairStarted).toMatchObject({ type: "pair_started" });
			if (pairStarted.type !== "pair_started") throw new Error("pair request did not start");
			let ticket: string | undefined;
			await expect
				.poll(() => {
					const event = controlEvents.find(
						(candidate) => candidate.type === "pairing_progress" && candidate.phase === "ticket",
					);
					ticket = event?.type === "pairing_progress" ? event.ticket : undefined;
					return ticket;
				})
				.toBeTypeOf("string");
			const payload = decodeIrohRemoteTicketPayload(ticket as string);
			const iroh = native.iroh;
			if (!iroh) throw new Error("native iroh unavailable");
			const endpointTicket = (
				iroh.EndpointTicket as unknown as { fromString(value: string): { endpointAddr(): unknown } }
			).fromString(payload.irohTicket);
			phone = await createPhoneEndpoint();
			connection = await phone.connect(endpointTicket.endpointAddr(), ALPN);
			const stream = await connection.openBi();
			await writeJsonLine(stream, {
				type: "volt_iroh_hello",
				protocol: IROH_REMOTE_ALPN,
				workspace: "ws",
				secret: payload.secret,
				clientLabel: "vitest-live-unregister",
				conversation: { target: "new", sessionId: "live-unregister-session" },
			});
			const handshake = await readJsonLine(stream);
			expect(handshake.value).toMatchObject({ type: "volt_iroh_handshake", success: true, workspace: "ws" });
			const device = connectRemotePhone(stream, handshake.rest);
			const welcome = await device.hello();
			expect(welcome).toMatchObject({ type: "welcome", profile: "remote", conversation: "live-unregister-session" });
			await device.subscribe("live-unregister-session");

			pauseRacingPublications = true;
			const racingConversation = await connection.openBi();
			await writeJsonLine(racingConversation, {
				type: "volt_iroh_hello",
				protocol: IROH_REMOTE_ALPN,
				workspace: "ws",
				clientLabel: "vitest-racing-conversation",
				conversation: { target: "new", sessionId: "racing-conversation-session" },
			});
			await expect.poll(() => conversationPublicationStarted).toBe(true);

			const racingUtility = await connection.openBi();
			await writeJsonLine(racingUtility, {
				type: "volt_iroh_hello",
				protocol: IROH_REMOTE_ALPN,
				workspace: "ws",
				clientLabel: "vitest-racing-utility",
				workspaceDiscovery: { purpose: "list_sessions" },
			});
			// Frames queued behind the handshake before the stream is published.
			await writeJsonLine(racingUtility, {
				type: "hello",
				protocol: 1,
				client: { name: "phone", version: "1" },
				accepts: { hostRequests: [] },
			});
			await writeJsonLine(racingUtility, { type: "query", queryId: "stale-list", query: "sessions" });
			await expect.poll(() => utilityPublicationStarted).toBe(true);
			const racingUtilityHandshake = await readJsonLine(racingUtility);
			expect(racingUtilityHandshake.value).toMatchObject({
				type: "volt_iroh_handshake",
				success: true,
				workspace: "ws",
			});

			device.send({ type: "unregister_workspace", intentId: "remove-live", input: { workspaceName: "ws" } });
			await expect.poll(() => unregisterResponseWriteStarted).toBe(true);
			device.send({ type: "query", queryId: "pipelined", query: "sessions" });
			unregisterResponseWriteGate.resolve();
			const accepted = await device.waitFor(
				(frame): frame is Extract<HostFrame, { type: "accepted" }> =>
					frame.type === "accepted" && frame.intentId === "remove-live",
			);
			expect(accepted).toEqual({
				type: "accepted",
				intentId: "remove-live",
				ordinals: [],
				result: { workspaceName: "ws", unregistered: true },
			});
			// The stream ends after the answer: fatal{workspace_unregistered} is its last frame, even
			// when the pipelined frame finds the worker's relay socket closed.
			await device.ended;
			expect(device.frames.slice(device.frames.indexOf(accepted) + 1)).toEqual([
				{ type: "fatal", code: "workspace_unregistered" },
			]);
			expect(
				device.frames.some(
					(frame) => (frame.type === "result" || frame.type === "query_error") && frame.queryId === "pipelined",
				),
			).toBe(false);

			await expect(
				control.request({ type: "workspace_register", name: "ws", path: workspaceDir }),
			).resolves.toMatchObject({ type: "ok" });
			pauseRacingPublications = false;
			const freshUtility = await connection.openBi();
			await writeJsonLine(freshUtility, {
				type: "volt_iroh_hello",
				protocol: IROH_REMOTE_ALPN,
				workspace: "ws",
				clientLabel: "vitest-fresh-utility",
				workspaceDiscovery: { purpose: "list_sessions" },
			});
			const freshUtilityHandshake = await readJsonLine(freshUtility);
			expect(freshUtilityHandshake.value).toMatchObject({
				type: "volt_iroh_handshake",
				success: true,
				workspace: "ws",
			});
			const freshDiscovery = connectRemotePhone(freshUtility, freshUtilityHandshake.rest);
			await freshDiscovery.hello();
			expect(await freshDiscovery.query("sessions")).toMatchObject({ type: "result" });

			conversationPublicationGate.resolve();
			utilityPublicationGate.resolve();
			let racingConversationFailure: Record<string, unknown> | undefined;
			try {
				racingConversationFailure = (await readJsonLine(racingConversation)).value;
			} catch {
				// A reset before any success handshake is also a valid stale-attach rejection.
			}
			expect(racingConversationFailure?.success).not.toBe(true);
			let racingUtilityTail: string | undefined;
			try {
				racingUtilityTail = (
					await readIrohJsonlLine(racingUtility.recv, racingUtilityHandshake.rest, { maxLineBytes: 1024 * 1024 })
				).line;
			} catch {
				// A native reset also proves the queued utility frames were not served.
			}
			expect(racingUtilityTail).toBeUndefined();

			await expect
				.poll(async () => {
					const current = await control?.request({ type: "status" });
					return current?.type === "status_result" ? current.workers : undefined;
				})
				.toEqual([]);
			await expect(control.request({ type: "workspace_unregister", name: "ws" })).resolves.toMatchObject({
				type: "ok",
			});
			// The worker that served the requesting conversation retired for the lost authority once its relay ended.
			await expect
				.poll(() => readFileSync(getDaemonPaths(agentDir).auditPath, "utf8"))
				.toMatch(/"type":"worker_stop".*"reason":"authority"/);
			await expect
				.poll(() => readFileSync(getDaemonPaths(agentDir).auditPath, "utf8"))
				.toContain('"type":"worker_exited"');
			// The control-plane unregister retires the fresh discovery stream: its last frame says why.
			await freshDiscovery.ended;
			const freshLast = freshDiscovery.frames.at(-1);
			if (freshLast?.type === "fatal") expect(freshLast.code).toBe("workspace_unregistered");
		} finally {
			conversationPublicationGate.resolve();
			utilityPublicationGate.resolve();
			unregisterResponseWriteGate.resolve();
			connection?.close(0n, Array.from(Buffer.from("done", "utf8")));
			await phone?.close().catch(() => {});
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
				daemonStopped = true;
			}
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe.skipIf(!nativeAvailable)("voltd managed relay credential startup", () => {
	it("rejects an old canary persisted credential authority before network use", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-old-canary-credential-"));
		const credential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		persistCanaryManagedRelayAuthority(
			agentDir,
			credential,
			"credential",
			VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
		try {
			const result = await captureIrohStartupError(agentDir);
			expect(result.error).toBeUndefined();
			expect(result.remoteTransport).toMatchObject({
				state: "unavailable",
				reasonCode: "endpoint_start_failed",
			});
			expect(result.startupLog).toContain(
				`managed relay credential authority service URL ${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL} conflicts with the built-in relay deployment broker ${VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL}`,
			);
			expect(result.endpointDecorations).toBe(0);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("rejects an old canary pending claim authority before network use", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-old-canary-claim-"));
		const credential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		persistCanaryManagedRelayAuthority(agentDir, credential, "claim", VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
		try {
			const result = await captureIrohStartupError(agentDir);
			expect(result.error).toBeUndefined();
			expect(result.remoteTransport).toMatchObject({
				state: "unavailable",
				reasonCode: "endpoint_start_failed",
			});
			expect(result.startupLog).toContain(
				`managed relay claim authority service URL ${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL} conflicts with the built-in relay deployment broker ${VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL}`,
			);
			expect(result.endpointDecorations).toBe(0);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("rejects old canary revocation state under an explicit production relay override before network use", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-old-canary-revocation-"));
		const credential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		persistCanaryManagedRelayAuthority(
			agentDir,
			credential,
			"revocation",
			VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
		);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
		try {
			const result = await captureIrohStartupError(agentDir, {
				relayMode: "production",
				relayUrls: [...VOLT_PRODUCTION_RELAY_URLS],
				relayCredentialServiceUrl: VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
			});
			expect(result.error).toBeUndefined();
			expect(result.remoteTransport).toMatchObject({
				state: "unavailable",
				reasonCode: "endpoint_start_failed",
				relayConnection: "unknown",
			});
			expect(result.startupLog).toContain(
				"managed relay credential revocation is scoped to a different relay origin set",
			);
			expect(result.endpointDecorations).toBe(0);
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("accepts a persisted canary credential scoped to the new canary broker", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-new-canary-credential-"));
		const credential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		persistCanaryManagedRelayAuthority(agentDir, credential, "credential", VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL);
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be used"));
		const relayInsertions: IrohRelayConfigLike[] = [];
		let endpointDecorations = 0;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) => {
						endpointDecorations++;
						return withRecordedRelayCredentialInstall(endpoint, relayInsertions, () => {});
					},
				},
			),
		]);
		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			expect(endpointDecorations).toBe(1);
			expect(relayInsertions).toEqual([]);
			const persistedState = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
				settings: { relayCredential?: IrohManagedRelayCredential };
			};
			expect(persistedState.settings.relayCredential).toMatchObject({
				serviceUrl: VOLT_CANARY_RELAY_CREDENTIAL_SERVICE_URL,
				relayUrls: VOLT_CANARY_RELAY_URLS,
				accessToken: credential.accessToken,
			});
			expect(fetchSpy).not.toHaveBeenCalled();
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("keeps host revocation authoritative over an admitted claim installer and restart", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-revoke-race-"));
		const restartAgentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-revoke-restart-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		const exchangedAccessToken = "exchanged.payload.signature";
		const claimId = "claimabcdefghijklmnopqrs";
		const appEndpointId = "appendpointabcdefghijklm";
		const appNodeId = "b".repeat(64);
		const reconnectGate = createDeferred();
		const brokerRevokeGate = createDeferred();
		const relayReconnects: IrohRelayConfigLike[] = [];
		const relayRemovals: string[] = [];
		const restartRelayReconnects: IrohRelayConfigLike[] = [];
		let reconnectStarted = false;
		let relayWatchStarted = false;
		let relayWatchStopped = false;
		let brokerRevokeRequests = 0;
		let daemonStopped = false;
		let restartDaemonStopped = false;
		let control: DaemonClient | undefined;
		let restartControl: DaemonClient | undefined;
		let restartDaemon: Promise<number> | undefined;
		let revocationRequest: ReturnType<DaemonClient["request"]> | undefined;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				return new Response(
					JSON.stringify({ claimId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
					{ status: 201, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims/${claimId}/exchange`) {
				return new Response(
					JSON.stringify({
						grantId: originalCredential.grantId,
						endpointId: originalCredential.endpointId,
						hostNodeId: originalCredential.endpointNodeId,
						appEndpointId,
						appNodeId,
						credential: {
							accessToken: exchangedAccessToken,
							accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
							tokenType: "Bearer",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/grant/revoke`) {
				brokerRevokeRequests++;
				await brokerRevokeGate.promise;
				return new Response(null, { status: 204 });
			}
			throw new Error(`unexpected managed relay credential request: ${url}`);
		});
		let relayWatcher: IrohHomeRelayWatchCallback | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					relayWatchApiSafe: true,
					relayReconnectApiSafe: true,
					decorateEndpoint: (endpoint) => ({
						id: () => endpoint.id(),
						addr: () => endpoint.addr(),
						online: () => Promise.resolve(),
						async reconnectRelay(config) {
							relayReconnects.push(config);
							reconnectStarted = true;
							await reconnectGate.promise;
							relayWatcher?.(null, [config.url]);
						},
						async removeRelay(url) {
							relayRemovals.push(url);
							return true;
						},
						watchHomeRelay: (callback) => {
							relayWatchStarted = true;
							relayWatcher = callback;
							return {
								async stop() {
									relayWatcher = undefined;
									relayWatchStopped = true;
								},
							};
						},
						acceptNext: () => endpoint.acceptNext(),
						secretKey: () => endpoint.secretKey(),
						close: () => endpoint.close(),
					}),
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			expect(relayWatchStarted).toBe(true);
			await registerPairingWorkspace(control, agentDir);
			expect(await control.request({ type: "pair_request", workspaceName: "ws" })).toMatchObject({
				type: "pair_started",
			});
			await expect.poll(() => reconnectStarted, { timeout: 5_000 }).toBe(true);

			revocationRequest = control.request({ type: "relay_credential_revoke" });
			void revocationRequest.catch(() => {});
			await expect.poll(() => relayWatchStopped, { timeout: 5_000 }).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			reconnectGate.resolve();
			await expect.poll(() => brokerRevokeRequests, { timeout: 5_000 }).toBe(1);

			const statePath = getDaemonPaths(agentDir).statePath;
			const intermediateState = JSON.parse(readFileSync(statePath, "utf8")) as {
				settings: {
					relayAuthToken?: string;
					relayCredential?: IrohManagedRelayCredential;
					relayCredentialClaim?: unknown;
					relayCredentialRevocation?: IrohManagedRelayCredential;
				};
			};
			expect(intermediateState.settings.relayCredentialRevocation).toEqual(
				expect.objectContaining({
					...originalCredential,
					accessToken: exchangedAccessToken,
					accessTokenExpiresAt: expect.any(Number),
				}),
			);
			expect(intermediateState.settings.relayAuthToken).toBeUndefined();
			expect(intermediateState.settings.relayCredential).toBeUndefined();
			expect(intermediateState.settings.relayCredentialClaim).toBeUndefined();
			expect(relayReconnects).toEqual([{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: exchangedAccessToken }]);
			expect(relayRemovals).toContain(VOLT_PRODUCTION_RELAY_URLS[0]);

			const restartPaths = getDaemonPaths(restartAgentDir);
			mkdirSync(restartPaths.daemonDir, { recursive: true });
			writeFileSync(restartPaths.statePath, `${JSON.stringify(intermediateState, null, 2)}\n`);
			restartDaemon = runVoltDaemon({ agentDir: restartAgentDir, foreground: false }, [
				createIrohDaemonService(
					{},
					{
						decorateEndpoint: (endpoint) =>
							withRecordedRelayCredentialInstall(endpoint, restartRelayReconnects, () => {}),
					},
				),
			]);
			const restartStatus = await waitForHealthyDaemon(restartAgentDir);
			restartControl = createDaemonClient({
				socketPath: restartStatus.socketPath,
				client: "cli",
				version: "test",
				authToken: restartStatus.authToken,
				reconnect: false,
			});
			await expect.poll(() => brokerRevokeRequests, { timeout: 5_000 }).toBe(2);
			const restartIntermediateState = JSON.parse(readFileSync(restartPaths.statePath, "utf8")) as {
				settings: {
					relayAuthToken?: string;
					relayCredential?: IrohManagedRelayCredential;
					relayCredentialClaim?: unknown;
					relayCredentialRevocation?: IrohManagedRelayCredential;
				};
			};
			expect(restartIntermediateState.settings.relayCredentialRevocation).toEqual(
				expect.objectContaining({
					...originalCredential,
					accessToken: exchangedAccessToken,
					accessTokenExpiresAt: expect.any(Number),
				}),
			);
			expect(restartIntermediateState.settings.relayAuthToken).toBeUndefined();
			expect(restartIntermediateState.settings.relayCredential).toBeUndefined();
			expect(restartIntermediateState.settings.relayCredentialClaim).toBeUndefined();
			expect(restartRelayReconnects).toEqual([]);

			brokerRevokeGate.resolve();
			await expect(revocationRequest).resolves.toMatchObject({ type: "ok" });
			await expectIrohEndpointReady(restartControl);
			expect(restartRelayReconnects).toEqual([]);
			const finalState = JSON.parse(readFileSync(statePath, "utf8")) as {
				settings: Record<string, unknown>;
			};
			expect(finalState.settings.relayAuthToken).toBeUndefined();
			expect(finalState.settings.relayCredential).toBeUndefined();
			expect(finalState.settings.relayCredentialClaim).toBeUndefined();
			expect(finalState.settings.relayCredentialRevocation).toBeUndefined();

			expect((await restartControl.request({ type: "shutdown" })).type).toBe("ok");
			await restartDaemon;
			restartDaemonStopped = true;
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			reconnectGate.resolve();
			brokerRevokeGate.resolve();
			await revocationRequest?.catch(() => {});
			if (!restartDaemonStopped && restartDaemon !== undefined) {
				await restartControl?.request({ type: "shutdown" }).catch(() => {});
				await restartDaemon;
			}
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await restartControl?.close();
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(restartAgentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("keeps an exchanged claim retryable until live relay reconnect is confirmed", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-exchange-reconnect-retry-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		const claimId = "claimabcdefghijklmnopqrs";
		const exchangedAccessToken = "exchanged.payload.signature";
		const relayReconnects: IrohRelayConfigLike[] = [];
		let exchangeRequests = 0;
		let reconnectAttempts = 0;
		let credentialWasDurableBeforeReconnect = false;
		let claimWasDurableBeforeReconnect = false;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				return new Response(
					JSON.stringify({ claimId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
					{ status: 201, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims/${claimId}/exchange`) {
				exchangeRequests++;
				return new Response(
					JSON.stringify({
						grantId: originalCredential.grantId,
						endpointId: originalCredential.endpointId,
						hostNodeId: originalCredential.endpointNodeId,
						appEndpointId: "appendpointabcdefghijklm",
						appNodeId: "b".repeat(64),
						credential: {
							accessToken: exchangedAccessToken,
							accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
							tokenType: "Bearer",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`unexpected managed relay credential request: ${url}`);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		let pairingRequestId: string | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) =>
						withRecordedRelayCredentialInstall(
							endpoint,
							relayReconnects,
							() => {},
							undefined,
							undefined,
							() => {
								reconnectAttempts++;
								if (reconnectAttempts !== 1) return;
								const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
									settings: {
										relayCredential?: IrohManagedRelayCredential;
										relayCredentialClaim?: { claimId: string };
									};
								};
								credentialWasDurableBeforeReconnect =
									state.settings.relayCredential?.accessToken === exchangedAccessToken;
								claimWasDurableBeforeReconnect = state.settings.relayCredentialClaim?.claimId === claimId;
								throw new Error("injected first relay reconnect failure");
							},
						),
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			await registerPairingWorkspace(control, agentDir);
			const pairing = await control.request({ type: "pair_request", workspaceName: "ws" });
			expect(pairing).toMatchObject({ type: "pair_started" });
			if (pairing.type !== "pair_started") throw new Error("managed relay pairing did not start");
			pairingRequestId = pairing.requestId;

			await expect.poll(() => reconnectAttempts, { timeout: 5_000 }).toBe(2);
			expect(exchangeRequests).toBe(2);
			expect(credentialWasDurableBeforeReconnect).toBe(true);
			expect(claimWasDurableBeforeReconnect).toBe(true);
			expect(relayReconnects).toEqual([{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: exchangedAccessToken }]);
			await expect
				.poll(() => {
					const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
						settings: {
							relayCredential?: IrohManagedRelayCredential;
							relayCredentialClaim?: unknown;
						};
					};
					return {
						accessToken: state.settings.relayCredential?.accessToken,
						claim: state.settings.relayCredentialClaim,
					};
				})
				.toEqual({ accessToken: exchangedAccessToken, claim: undefined });

			expect(await control.request({ type: "pair_cancel", requestId: pairing.requestId })).toMatchObject({
				type: "ok",
			});
			pairingRequestId = undefined;
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			if (!daemonStopped) {
				if (pairingRequestId !== undefined) {
					await control?.request({ type: "pair_cancel", requestId: pairingRequestId }).catch(() => {});
				}
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("refreshes a committed credential when pairing cancellation supersedes its claim during reconnect", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-cancel-during-reconnect-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		const claimId = "claimabcdefghijklmnopqrs";
		const exchangedAccessToken = "exchanged.payload.signature";
		const refreshedAccessToken = "refreshed.payload.signature";
		const reconnectGate = createDeferred();
		const relayReconnects: IrohRelayConfigLike[] = [];
		let reconnectAttempts = 0;
		let reconnectStarted = false;
		let exchangeRequests = 0;
		let refreshRequests = 0;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				return new Response(
					JSON.stringify({ claimId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
					{ status: 201, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims/${claimId}/exchange`) {
				exchangeRequests++;
				return new Response(
					JSON.stringify({
						grantId: originalCredential.grantId,
						endpointId: originalCredential.endpointId,
						hostNodeId: originalCredential.endpointNodeId,
						appEndpointId: "appendpointabcdefghijklm",
						appNodeId: "b".repeat(64),
						credential: {
							accessToken: exchangedAccessToken,
							accessTokenExpiresAt: new Date(Date.now() + 31_000).toISOString(),
							tokenType: "Bearer",
						},
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/tokens/refresh`) {
				refreshRequests++;
				return new Response(
					JSON.stringify({
						accessToken: refreshedAccessToken,
						accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
						tokenType: "Bearer",
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`unexpected managed relay credential request: ${url}`);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		let pairingRequestId: string | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) =>
						withRecordedRelayCredentialInstall(
							endpoint,
							relayReconnects,
							() => {},
							undefined,
							undefined,
							async () => {
								reconnectAttempts++;
								if (reconnectAttempts !== 1) return;
								reconnectStarted = true;
								await reconnectGate.promise;
							},
						),
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			await registerPairingWorkspace(control, agentDir);
			const pairing = await control.request({ type: "pair_request", workspaceName: "ws" });
			expect(pairing).toMatchObject({ type: "pair_started" });
			if (pairing.type !== "pair_started") throw new Error("managed relay pairing did not start");
			pairingRequestId = pairing.requestId;
			await expect.poll(() => reconnectStarted, { timeout: 5_000 }).toBe(true);

			expect(await control.request({ type: "pair_cancel", requestId: pairing.requestId })).toMatchObject({
				type: "ok",
			});
			pairingRequestId = undefined;
			const cancelledState = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
				settings: {
					relayCredential?: IrohManagedRelayCredential;
					relayCredentialClaim?: unknown;
				};
			};
			expect(cancelledState.settings.relayCredential?.accessToken).toBe(exchangedAccessToken);
			expect(cancelledState.settings.relayCredentialClaim).toBeUndefined();

			reconnectGate.resolve();
			await expect.poll(() => refreshRequests, { timeout: 5_000 }).toBe(1);
			expect(exchangeRequests).toBe(1);
			await expect
				.poll(() => relayReconnects, { timeout: 5_000 })
				.toEqual([
					{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: exchangedAccessToken },
					{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: refreshedAccessToken },
				]);
			const refreshedState = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
				settings: {
					relayCredential?: IrohManagedRelayCredential;
					relayCredentialClaim?: unknown;
				};
			};
			expect(refreshedState.settings.relayCredential?.accessToken).toBe(refreshedAccessToken);
			expect(refreshedState.settings.relayCredentialClaim).toBeUndefined();

			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			reconnectGate.resolve();
			if (!daemonStopped) {
				if (pairingRequestId !== undefined) {
					await control?.request({ type: "pair_cancel", requestId: pairingRequestId }).catch(() => {});
				}
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("durably installs and confirms a live relay reconnect when refreshing a valid JWT", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-refresh-reconnect-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, 31_000);
		const refreshedAccessToken = "refreshed.payload.signature";
		const relayReconnects: IrohRelayConfigLike[] = [];
		const relayMutations: string[] = [];
		let credentialWasDurableBeforeReconnect = false;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/tokens/refresh`) {
				throw new Error(`unexpected managed relay credential request: ${url}`);
			}
			return new Response(
				JSON.stringify({
					accessToken: refreshedAccessToken,
					accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
					tokenType: "Bearer",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) =>
						withRecordedRelayCredentialInstall(
							endpoint,
							relayReconnects,
							() => {},
							undefined,
							relayMutations,
							() => {
								const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
									settings: { relayCredential?: IrohManagedRelayCredential };
								};
								credentialWasDurableBeforeReconnect =
									state.settings.relayCredential?.accessToken === refreshedAccessToken;
							},
						),
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			await expect
				.poll(() => relayReconnects, { timeout: 5_000 })
				.toEqual([{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: refreshedAccessToken }]);
			expect(Date.now()).toBeLessThan(originalCredential.accessTokenExpiresAt);
			expect(credentialWasDurableBeforeReconnect).toBe(true);
			expect(relayMutations).toEqual([`reconnect:${VOLT_PRODUCTION_RELAY_URLS[0]}`]);
			const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
				settings: { relayCredential?: IrohManagedRelayCredential };
			};
			expect(state.settings.relayCredential?.accessToken).toBe(refreshedAccessToken);
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	// Regression: #1294. A relay that did not confirm rejected the whole refresh, and every retry asked the broker again.
	it("offers an unconfirmed token to the relay again instead of requesting another", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-refresh-relay-outage-"));
		await provisionManagedRelayCredentialState(agentDir, 31_000);
		const refreshedAccessToken = "refreshed.payload.signature";
		let refreshRequests = 0;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/tokens/refresh`) {
				throw new Error(`unexpected managed relay credential request: ${url}`);
			}
			refreshRequests += 1;
			return new Response(
				JSON.stringify({
					accessToken: refreshedAccessToken,
					accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
					tokenType: "Bearer",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		// The relay takes a reconnect and stays silent while it is down: no connected update follows.
		let relayIsUp = false;
		let confirmedReconnects = 0;
		const offeredTokens: Array<string | undefined> = [];
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					relayRecoveryConfirmationTimeoutMs: 100,
					decorateEndpoint: (endpoint) => {
						let watcher: IrohHomeRelayWatchCallback | undefined;
						return {
							id: () => endpoint.id(),
							addr: () => endpoint.addr(),
							online: () => Promise.resolve(),
							insertRelay: (config) => endpoint.insertRelay?.(config) ?? Promise.resolve(),
							reconnectRelay: async (config) => {
								offeredTokens.push(config.authToken);
								if (!relayIsUp) return;
								confirmedReconnects += 1;
								watcher?.(null, [config.url]);
							},
							removeRelay: async (url) => (await endpoint.removeRelay?.(url)) ?? false,
							watchHomeRelay: (callback) => {
								watcher = callback;
								return {
									async stop() {
										watcher = undefined;
									},
								};
							},
							acceptNext: () => endpoint.acceptNext(),
							secretKey: () => endpoint.secretKey(),
							close: () => endpoint.close(),
						};
					},
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			// The stored token comes due a second after start. The relay is down for three attempts.
			await expect.poll(() => offeredTokens.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
			expect(refreshRequests).toBe(1);
			expect(new Set(offeredTokens)).toEqual(new Set([refreshedAccessToken]));

			relayIsUp = true;
			await expect.poll(() => confirmedReconnects, { timeout: 20_000 }).toBe(1);
			expect(refreshRequests).toBe(1);
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await daemon;
			daemonStopped = true;
		} finally {
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 60_000);

	it("starts degraded with an expired JWT and installs a refreshed credential after broker recovery", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-startup-expired-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, -60_000);
		const refreshedAccessToken = "refreshed.payload.signature";
		const relayInsertions: IrohRelayConfigLike[] = [];
		let brokerAvailable = false;
		let refreshRequests = 0;
		let endpointDecorations = 0;
		let endpointCloseCalls = 0;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/tokens/refresh`) {
				throw new Error(`unexpected managed relay credential request: ${url}`);
			}
			refreshRequests++;
			if (!brokerAvailable) throw new Error("managed relay broker unavailable");
			return new Response(
				JSON.stringify({
					accessToken: refreshedAccessToken,
					accessTokenExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
					tokenType: "Bearer",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) => {
						endpointDecorations++;
						return withRecordedRelayCredentialInstall(endpoint, relayInsertions, () => {
							endpointCloseCalls++;
						});
					},
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			await expect.poll(() => refreshRequests, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
			expect(relayInsertions).toEqual([]);

			brokerAvailable = true;
			await expect
				.poll(() => relayInsertions, { timeout: 5_000 })
				.toEqual([{ url: VOLT_PRODUCTION_RELAY_URLS[0], authToken: refreshedAccessToken }]);
			const statePath = getDaemonPaths(agentDir).statePath;
			await expect
				.poll(() => {
					const state = JSON.parse(readFileSync(statePath, "utf8")) as {
						settings: { relayCredential?: IrohManagedRelayCredential };
					};
					return state.settings.relayCredential?.accessToken;
				})
				.toBe(refreshedAccessToken);
			expect(endpointDecorations).toBe(1);
			expect(endpointCloseCalls).toBe(0);
			expect(originalCredential.accessTokenExpiresAt).toBeLessThan(Date.now());
		} finally {
			brokerAvailable = true;
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
				daemonStopped = true;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("refreshes and becomes ready when online stalls past the persisted JWT expiry", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-startup-valid-"));
		const originalCredential = await provisionManagedRelayCredentialState(agentDir, 1_500);
		const onlineGate = createDeferred();
		const relayInsertions: IrohRelayConfigLike[] = [];
		const relayRemovals: string[] = [];
		const refreshedAccessTokens: string[] = [];
		let brokerAvailable = false;
		let refreshRequests = 0;
		let onlineStarted = false;
		let onlineReleased = false;
		let endpointDecorations = 0;
		let endpointCloseCalls = 0;
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url !== `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/tokens/refresh`) {
				throw new Error(`unexpected managed relay credential request: ${url}`);
			}
			refreshRequests++;
			if (!brokerAvailable) throw new Error("managed relay broker unavailable");
			const accessToken = `refreshed${refreshedAccessTokens.length + 1}.payload.signature`;
			refreshedAccessTokens.push(accessToken);
			return new Response(
				JSON.stringify({
					accessToken,
					accessTokenExpiresAt: new Date(Date.now() + 31_000).toISOString(),
					tokenType: "Bearer",
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		expect(originalCredential.accessTokenExpiresAt).toBeGreaterThan(Date.now());
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) => {
						endpointDecorations++;
						return withStalledOnline(
							withRecordedRelayCredentialInstall(
								endpoint,
								relayInsertions,
								() => {
									endpointCloseCalls++;
								},
								relayRemovals,
							),
							() => {
								onlineStarted = true;
							},
							onlineGate.promise,
						);
					},
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			expect(onlineStarted).toBe(false);
			await expect.poll(() => refreshRequests, { timeout: 5_000 }).toBeGreaterThanOrEqual(1);
			await expect
				.poll(() => Date.now(), { timeout: 5_000 })
				.toBeGreaterThanOrEqual(originalCredential.accessTokenExpiresAt);
			await expect.poll(() => relayRemovals, { timeout: 5_000 }).toContain(VOLT_PRODUCTION_RELAY_URLS[0]);
			expect(relayInsertions).toEqual([]);
			expect(onlineReleased).toBe(false);

			brokerAvailable = true;
			await expect.poll(() => relayInsertions.length, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
			expect(refreshRequests).toBeGreaterThanOrEqual(3);
			expect(
				relayInsertions.every(
					(config) =>
						config.authToken !== originalCredential.accessToken &&
						config.authToken !== undefined &&
						refreshedAccessTokens.includes(config.authToken),
				),
			).toBe(true);
			const latestInsertedToken = relayInsertions[relayInsertions.length - 1]?.authToken;
			await expect
				.poll(() => {
					const state = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
						settings: { relayCredential?: IrohManagedRelayCredential };
					};
					return state.settings.relayCredential?.accessToken;
				})
				.toBe(latestInsertedToken);
			expect(endpointDecorations).toBe(1);
			expect(endpointCloseCalls).toBe(0);
			expect(onlineReleased).toBe(false);

			const shutdownStartedAt = Date.now();
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			expect(Date.now() - shutdownStartedAt).toBeLessThan(2_000);
			expect(endpointCloseCalls).toBe(1);
			expect(onlineReleased).toBe(false);
		} finally {
			brokerAvailable = true;
			if (!daemonStopped) {
				onlineReleased = true;
				onlineGate.resolve();
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
				daemonStopped = true;
			}
			onlineReleased = true;
			onlineGate.resolve();
			await control?.close();
			fetchSpy.mockRestore();
			const logPath = getDaemonPaths(agentDir).logPath;
			if (existsSync(logPath)) {
				await expect
					.poll(() => readFileSync(logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
					.toBe(true);
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe.skipIf(!nativeAvailable)("voltd iroh startup ownership", () => {
	it("keeps expired managed-claim cleanup inside startup admission during shutdown", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-expired-claim-shutdown-"));
		const credential = await provisionManagedRelayCredentialState(agentDir, 15 * 60_000);
		const statePath = getDaemonPaths(agentDir).statePath;
		const persistedState = JSON.parse(readFileSync(statePath, "utf8")) as {
			settings: Record<string, unknown>;
		};
		delete persistedState.settings.relayAuthToken;
		delete persistedState.settings.relayCredential;
		persistedState.settings.relayCredentialClaim = {
			schemaVersion: 1,
			serviceUrl: credential.serviceUrl,
			relayUrls: credential.relayUrls,
			hostNodeId: credential.endpointNodeId,
			claimSecret: `vpc_${"c".repeat(43)}`,
			bootstrapRefreshToken: `vrr_${"d".repeat(43)}`,
			claimId: "abcdefghijklmnopqrstuvwx",
			expiresAt: Date.now() - 60_000,
		};
		writeFileSync(statePath, `${JSON.stringify(persistedState, null, 2)}\n`);
		const startupLogOffset = readFileSync(getDaemonPaths(agentDir).logPath, "utf8").length;

		const cleanupFlushGate = createDeferred();
		let cleanupFlushStarted = false;
		let cleanupFlushFinished = false;
		let shutdownReachedIroh = false;
		let acceptNextCalls = 0;
		let onlineCalls = 0;
		let endpointCloseCalls = 0;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			(services) => {
				const flush = services.state.flush.bind(services.state);
				services.state.flush = async () => {
					if (!cleanupFlushStarted && services.state.state.settings.relayCredentialClaim === undefined) {
						cleanupFlushStarted = true;
						await cleanupFlushGate.promise;
						await flush();
						cleanupFlushFinished = true;
						return;
					}
					await flush();
				};
				return {
					async quiesce() {
						shutdownReachedIroh = true;
					},
				};
			},
			createIrohDaemonService(
				{},
				{
					decorateEndpoint: (endpoint) => ({
						id: () => endpoint.id(),
						addr: () => endpoint.addr(),
						async online() {
							onlineCalls++;
							await endpoint.online();
						},
						...(endpoint.insertRelay === undefined ? {} : { insertRelay: endpoint.insertRelay.bind(endpoint) }),
						...(endpoint.reconnectRelay === undefined
							? {}
							: { reconnectRelay: endpoint.reconnectRelay.bind(endpoint) }),
						...(endpoint.removeRelay === undefined ? {} : { removeRelay: endpoint.removeRelay.bind(endpoint) }),
						...(endpoint.watchHomeRelay === undefined
							? {}
							: { watchHomeRelay: endpoint.watchHomeRelay.bind(endpoint) }),
						acceptNext() {
							acceptNextCalls++;
							return endpoint.acceptNext();
						},
						secretKey: () => endpoint.secretKey(),
						async close() {
							endpointCloseCalls++;
							await endpoint.close();
						},
					}),
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect.poll(() => cleanupFlushStarted, { timeout: 5_000 }).toBe(true);
			expect(cleanupFlushFinished).toBe(false);
			expect(acceptNextCalls).toBe(0);

			let daemonSettled = false;
			void daemon.then(() => {
				daemonSettled = true;
			});
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await expect.poll(() => shutdownReachedIroh, { timeout: 5_000 }).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(cleanupFlushFinished).toBe(false);
			expect(daemonSettled).toBe(false);
			expect(acceptNextCalls).toBe(0);

			cleanupFlushGate.resolve();
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			expect(cleanupFlushFinished).toBe(true);
			expect(acceptNextCalls).toBe(0);
			expect(onlineCalls).toBe(0);
			expect(endpointCloseCalls).toBe(1);
			expect(readFileSync(getDaemonPaths(agentDir).logPath, "utf8").slice(startupLogOffset)).not.toContain(
				"iroh endpoint online",
			);
			const finalState = JSON.parse(readFileSync(statePath, "utf8")) as {
				settings: { relayCredentialClaim?: unknown };
			};
			expect(finalState.settings.relayCredentialClaim).toBeUndefined();
		} finally {
			cleanupFlushGate.resolve();
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it.each([
		{ relay: "Volt's relays without a credential", config: {}, transport: "ready" },
		{
			relay: "a custom relay that cannot be reached",
			config: { relayUrls: ["https://127.0.0.1:1"] },
			transport: "starting",
		},
	])(
		"stops without waiting for an endpoint that never comes online: $relay",
		async ({ config, transport }) => {
			const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-never-online-"));
			const onlineGate = createDeferred();
			let onlineStarted = false;
			let daemonStopped = false;
			let control: DaemonClient | undefined;
			const daemon = runVoltDaemon({ agentDir, foreground: false }, [
				createIrohDaemonService(config, {
					decorateEndpoint: (endpoint) =>
						withStalledOnline(
							endpoint,
							() => {
								onlineStarted = true;
							},
							onlineGate.promise,
						),
				}),
			]);

			try {
				const healthy = await waitForHealthyDaemon(agentDir);
				control = createDaemonClient({
					socketPath: healthy.socketPath,
					client: "cli",
					version: "test",
					authToken: healthy.authToken,
					reconnect: false,
				});
				if (transport === "starting") {
					await expect.poll(() => onlineStarted, { timeout: 15_000 }).toBe(true);
				}
				await expect
					.poll(
						async () => {
							const status = await control?.request({ type: "status" });
							return status?.type === "status_result" ? status.remoteTransport.state : undefined;
						},
						{ timeout: 15_000 },
					)
					.toBe(transport);

				expect((await control.request({ type: "shutdown" })).type).toBe("ok");
				await expect(daemon).resolves.toBe(0);
				daemonStopped = true;

				const paths = getDaemonPaths(agentDir);
				expect(existsSync(paths.pidfilePath)).toBe(false);
				expect(existsSync(paths.socketPath)).toBe(false);
				expect(readFileSync(paths.logPath, "utf8")).not.toContain("extension dispose deadline exceeded");
				const shutdownAudit = readFileSync(paths.auditPath, "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as { type: string; success: boolean; details?: Record<string, unknown> })
					.filter((line) => line.type === "daemon_shutdown")
					.at(-1);
				expect(shutdownAudit).toMatchObject({ success: true, details: { extensionDisposalTimedOut: false } });
			} finally {
				onlineGate.resolve();
				if (!daemonStopped) {
					await control?.request({ type: "shutdown" }).catch(() => {});
					await daemon;
				}
				await control?.close();
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});

describe.skipIf(!nativeAvailable)("voltd iroh pairing storage recovery", () => {
	it.each(["ENOSPC", "EDQUOT"] as const)(
		"retries pairing persistence after %s capacity is restored",
		async (code) => {
			const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-pairing-storage-recovery-"));
			const workspaceDir = join(agentDir, "ws");
			mkdirSync(workspaceDir, { recursive: true });
			let failNextHostStateWrite = false;
			let injectedFailureCount = 0;
			let daemonStopped = false;
			let control: DaemonClient | undefined;
			const daemon = runVoltDaemon({ agentDir, foreground: false }, [
				(services) => {
					const persistHostState = services.state.persistHostState.bind(services.state);
					services.state.persistHostState = async (hostState) => {
						if (failNextHostStateWrite) {
							failNextHostStateWrite = false;
							injectedFailureCount++;
							throw Object.assign(new Error(`${code}: injected pairing persistence failure`), { code });
						}
						await persistHostState(hostState);
					};
					return {};
				},
				createIrohDaemonService({ relayMode: "disabled" }),
			]);

			try {
				const status = await waitForHealthyDaemon(agentDir);
				control = createDaemonClient({
					socketPath: status.socketPath,
					client: "cli",
					version: "test",
					authToken: status.authToken,
					reconnect: false,
				});
				// Wait for the service's startup barrier before arming the storage fault.
				// Local control can be healthy while Iroh is still persisting its identity.
				await expectIrohEndpointReady(control);
				expect(await control.request({ type: "status" })).toMatchObject({
					type: "status_result",
					remoteTransport: { state: "ready" },
				});
				expect(await control.request({ type: "workspace_register", name: "ws", path: workspaceDir })).toMatchObject(
					{ type: "ok" },
				);

				failNextHostStateWrite = true;
				expect(await control.request({ type: "pair_request", workspaceName: "ws" })).toMatchObject({
					type: "error",
					code: "iroh_unavailable",
				});
				expect(injectedFailureCount).toBe(1);
				expect(await control.request({ type: "status" })).toMatchObject({
					type: "status_result",
					remoteTransport: { state: "degraded", reasonCode: "host_storage_full" },
				});

				const retry = await control.request({ type: "pair_request", workspaceName: "ws" });
				expect(retry).toMatchObject({ type: "pair_started" });
				if (retry.type !== "pair_started") throw new Error("pairing persistence retry did not start");
				expect(await control.request({ type: "status" })).toMatchObject({
					type: "status_result",
					remoteTransport: { state: "ready" },
				});
				const persistedState = JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8")) as {
					pendingPairingTickets: unknown[];
				};
				expect(persistedState.pendingPairingTickets).toHaveLength(1);
				expect(await control.request({ type: "pair_cancel", requestId: retry.requestId })).toMatchObject({
					type: "ok",
				});
				expect((await control.request({ type: "shutdown" })).type).toBe("ok");
				await daemon;
				daemonStopped = true;
			} finally {
				failNextHostStateWrite = false;
				if (!daemonStopped) {
					await control?.request({ type: "shutdown" }).catch(() => {});
					await daemon;
				}
				await control?.close();
				rmSync(agentDir, { recursive: true, force: true });
			}
		},
		30_000,
	);

	it("accepts a paired phone while storage is full, and stays degraded until a handshake is saved", async () => {
		const harness = await createDaemonHarness({
			extensions: [createIrohDaemonService({ relayMode: "disabled" })],
		});
		const storageFull = { state: "degraded", reasonCode: "host_storage_full" };
		const persistHostState = vi.spyOn(harness.services.state, "persistHostState");
		let phone: PairedPhone | undefined;
		try {
			phone = await pairPhone(harness);
			expect((await harness.status()).remoteTransport).toMatchObject({ state: "ready" });

			persistHostState.mockRejectedValue(
				Object.assign(new Error("ENOSPC: injected persistence failure"), { code: "ENOSPC" }),
			);
			expect(
				await harness.control.request({ type: "pair_request", workspaceName: harness.workspaceName }),
			).toMatchObject({ type: "error", code: "iroh_unavailable" });
			expect((await harness.status()).remoteTransport).toMatchObject(storageFull);

			const whileFull = await phone.openWorkspace("workspaceDiscovery", "list_sessions");
			expect(whileFull.handshake).toMatchObject({ success: true });
			expect((await harness.status()).remoteTransport).toMatchObject(storageFull);

			// The disk takes writes again, but a plain reconnect does not wait for one.
			persistHostState.mockRestore();
			const afterSpace = await phone.openWorkspace("workspaceDiscovery", "list_sessions");
			expect(afterSpace.handshake).toMatchObject({ success: true });
			expect((await harness.status()).remoteTransport).toMatchObject(storageFull);

			// Retiring an expired ticket is saved before the phone is answered.
			const now = Date.now();
			await harness.services.stateManager.addPendingPairingTicket({
				secretHash: hashIrohRemotePairingSecret("expired-secret"),
				workspace: harness.workspaceName,
				rpcGrant: createIrohRemotePresetAccess("coding").rpcGrant,
				createdAt: now - 2,
				expiresAt: now - 1,
			});
			const retiring = await phone.openWorkspace("workspaceDiscovery", "list_sessions");
			expect(retiring.handshake).toMatchObject({ success: true });
			expect((await harness.status()).remoteTransport).toMatchObject({ state: "ready" });
		} finally {
			await phone?.close();
			persistHostState.mockRestore();
			await harness.dispose();
		}
	}, 30_000);
});

describe.skipIf(!nativeAvailable)("voltd iroh control pairing ownership", () => {
	it("cancels pending pairing state before the final control connection closes", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-pairing-quiesce-"));
		const postIrohQuiesceGate = createDeferred();
		let postIrohQuiesceStarted = false;
		let daemonStopped = false;
		let pairingControl: DaemonClient | undefined;
		let shutdownControl: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService({ relayMode: "disabled" }),
			() => ({
				async quiesce() {
					postIrohQuiesceStarted = true;
					await postIrohQuiesceGate.promise;
				},
			}),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			pairingControl = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			shutdownControl = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});

			await registerPairingWorkspace(pairingControl, agentDir);
			expect(await pairingControl.request({ type: "pair_request", workspaceName: "ws" })).toMatchObject({
				type: "pair_started",
			});
			const paths = getDaemonPaths(agentDir);
			const pendingBeforeShutdown = JSON.parse(readFileSync(paths.statePath, "utf8")) as {
				pendingPairingTickets: unknown[];
			};
			expect(pendingBeforeShutdown.pendingPairingTickets).toHaveLength(1);

			expect((await shutdownControl.request({ type: "shutdown" })).type).toBe("ok");
			await expect.poll(() => postIrohQuiesceStarted, { timeout: 15_000 }).toBe(true);
			// The pairing owner remains connected. Iroh quiesce, not a disconnect
			// callback from final controlServer.close(), must make the cut durable.
			expect(pairingControl.connectionState).toBe("connected");
			const stateAtDurableCut = JSON.parse(readFileSync(paths.statePath, "utf8")) as {
				pendingPairingTickets: unknown[];
			};
			expect(stateAtDurableCut.pendingPairingTickets).toEqual([]);
			expect((await probeDaemon(agentDir)).state).toBe("shutting-down");

			postIrohQuiesceGate.resolve();
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const finalState = readFileSync(paths.statePath, "utf8");
			const finalAudit = readFileSync(paths.auditPath, "utf8");
			await new Promise<void>((resolve) => setTimeout(resolve, 100));
			expect(readFileSync(paths.statePath, "utf8")).toBe(finalState);
			expect(readFileSync(paths.auditPath, "utf8")).toBe(finalAudit);
		} finally {
			postIrohQuiesceGate.resolve();
			if (!daemonStopped) {
				await shutdownControl?.request({ type: "shutdown" }).catch(() => {});
				await pairingControl?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await pairingControl?.close();
			await shutdownControl?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("cancels managed relay claims with their pairing request and allows immediate replacement", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-managed-pair-cancel-"));
		const createdClaimIds: string[] = [];
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = input instanceof Request ? input.url : String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				const claimId = String(createdClaimIds.length + 1).padStart(24, "a");
				createdClaimIds.push(claimId);
				return new Response(
					JSON.stringify({ claimId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }),
					{ status: 201, headers: { "Content-Type": "application/json" } },
				);
			}
			if (
				url.startsWith(`${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims/`) &&
				url.endsWith("/exchange")
			) {
				return new Response(JSON.stringify({ status: "pending", retryAfterSeconds: 1 }), {
					status: 202,
					headers: { "Content-Type": "application/json" },
				});
			}
			throw new Error(`unexpected managed relay credential request: ${url}`);
		});
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		let activePairingRequestId: string | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [createIrohDaemonService()]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			const paths = getDaemonPaths(agentDir);
			const readPairingState = () =>
				JSON.parse(readFileSync(paths.statePath, "utf8")) as {
					pendingPairingTickets: unknown[];
					settings: { relayCredentialClaim?: { claimId: string } };
				};

			await registerPairingWorkspace(control, agentDir);
			const firstPairing = await control.request({ type: "pair_request", workspaceName: "ws" });
			expect(firstPairing).toMatchObject({ type: "pair_started" });
			if (firstPairing.type !== "pair_started") throw new Error("first pairing did not start");
			activePairingRequestId = firstPairing.requestId;
			expect(readPairingState()).toMatchObject({
				pendingPairingTickets: [expect.any(Object)],
				settings: { relayCredentialClaim: { claimId: createdClaimIds[0] } },
			});

			expect(await control.request({ type: "pair_cancel", requestId: firstPairing.requestId })).toMatchObject({
				type: "ok",
			});
			activePairingRequestId = undefined;
			const cancelledState = readPairingState();
			expect(cancelledState.pendingPairingTickets).toEqual([]);
			expect(cancelledState.settings.relayCredentialClaim).toBeUndefined();

			const replacementPairing = await control.request({ type: "pair_request", workspaceName: "ws" });
			expect(replacementPairing).toMatchObject({ type: "pair_started" });
			if (replacementPairing.type !== "pair_started") throw new Error("replacement pairing did not start");
			activePairingRequestId = replacementPairing.requestId;
			expect(createdClaimIds).toHaveLength(2);
			expect(readPairingState()).toMatchObject({
				pendingPairingTickets: [expect.any(Object)],
				settings: { relayCredentialClaim: { claimId: createdClaimIds[1] } },
			});

			expect(await control.request({ type: "pair_cancel", requestId: replacementPairing.requestId })).toMatchObject({
				type: "ok",
			});
			activePairingRequestId = undefined;
			expect(readPairingState()).toMatchObject({ pendingPairingTickets: [], settings: {} });
		} finally {
			if (!daemonStopped) {
				if (activePairingRequestId !== undefined) {
					await control?.request({ type: "pair_cancel", requestId: activePairingRequestId }).catch(() => {});
				}
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
				daemonStopped = true;
			}
			await control?.close();
			fetchSpy.mockRestore();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe.skipIf(!nativeAvailable)("voltd iroh pre-registration ownership", () => {
	it("joins a closed-gate refusal produced after the outer daemon disposal deadline", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-late-incoming-refusal-"));
		const incomingGate = createDeferred();
		const refuseGate = createDeferred();
		let acceptStarted = false;
		let refuseStarted = false;
		let refuseSettled = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const incoming: IrohIncomingLike = {
			async accept() {
				throw new Error("closed-gate incoming must not be accepted");
			},
			async refuse() {
				refuseStarted = true;
				await refuseGate.promise;
				refuseSettled = true;
			},
		};
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{
					decorateEndpoint: (endpoint) =>
						withDeferredIncoming(
							endpoint,
							incomingGate.promise,
							() => {
								acceptStarted = true;
							},
							incoming,
						),
				},
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect.poll(() => acceptStarted, { timeout: 15_000 }).toBe(true);

			const shutdownResponse = await control.request({ type: "shutdown" });
			expect(shutdownResponse.type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const paths = getDaemonPaths(agentDir);
			expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");
			expect(refuseStarted).toBe(false);

			incomingGate.resolve();
			await expect.poll(() => refuseStarted).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(refuseSettled).toBe(false);
			expect(readFileSync(paths.logPath, "utf8")).not.toContain("iroh service stopped");

			refuseGate.resolve();
			await expect.poll(() => refuseSettled).toBe(true);
			await expect
				.poll(() => readFileSync(paths.logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
				.toBe(true);
		} finally {
			incomingGate.resolve();
			refuseGate.resolve();
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			const logPath = getDaemonPaths(agentDir).logPath;
			if (existsSync(logPath)) {
				await expect
					.poll(() => readFileSync(logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
					.toBe(true);
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("fences a deferred connection-task-limit refusal across daemon shutdown", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-connection-task-limit-"));
		const connectGate = createDeferred();
		const refuseGate = createDeferred();
		let connectStarted = 0;
		let refuseStarted = false;
		let refuseSettled = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const saturatedIncoming: IrohIncomingLike = {
			async accept() {
				return {
					async connect() {
						connectStarted++;
						await connectGate.promise;
						throw new Error("injected late saturated connect failure");
					},
				};
			},
			async refuse() {
				throw new Error("admitted connection task must not be refused");
			},
		};
		const deferredRefusal: IrohIncomingLike = {
			async accept() {
				throw new Error("connection-task-limit rejection must not accept the incoming");
			},
			async refuse() {
				refuseStarted = true;
				await refuseGate.promise;
				refuseSettled = true;
			},
		};
		const incomings = [
			...Array.from({ length: DEFAULT_IROH_REMOTE_RESOURCE_LIMITS.maxConnectionTasks }, () => saturatedIncoming),
			deferredRefusal,
		];
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{ decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, incomings) },
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect
				.poll(() => connectStarted, { timeout: 15_000 })
				.toBe(DEFAULT_IROH_REMOTE_RESOURCE_LIMITS.maxConnectionTasks);
			await expect.poll(() => refuseStarted, { timeout: 15_000 }).toBe(true);

			const shutdownResponse = await control.request({ type: "shutdown" });
			expect(shutdownResponse.type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const paths = getDaemonPaths(agentDir);
			expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");
			const auditAfterShutdown = readFileSync(paths.auditPath, "utf8");
			expect(auditAfterShutdown).not.toContain("incoming connection refused at daemon connection-task limit");

			refuseGate.resolve();
			await expect.poll(() => refuseSettled).toBe(true);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(readFileSync(paths.auditPath, "utf8")).toBe(auditAfterShutdown);

			connectGate.resolve();
			await expect
				.poll(() => readFileSync(paths.logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
				.toBe(true);
			expect(readFileSync(paths.auditPath, "utf8")).toBe(auditAfterShutdown);
		} finally {
			refuseGate.resolve();
			connectGate.resolve();
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			const logPath = getDaemonPaths(agentDir).logPath;
			if (existsSync(logPath)) {
				await expect
					.poll(() => readFileSync(logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
					.toBe(true);
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("suppresses a late incoming-connect rejection after application quiesce", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-incoming-connect-"));
		const connectGate = createDeferred();
		let connectStarted = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const incoming: IrohIncomingLike = {
			async accept() {
				return {
					async connect() {
						connectStarted = true;
						await connectGate.promise;
						throw new Error("injected late incoming-connect failure");
					},
				};
			},
			async refuse() {},
		};
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{ decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, [incoming]) },
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect.poll(() => connectStarted, { timeout: 15_000 }).toBe(true);

			const shutdownResponse = await control.request({ type: "shutdown" });
			expect(shutdownResponse.type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const paths = getDaemonPaths(agentDir);
			expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");
			const auditAfterShutdown = readFileSync(paths.auditPath, "utf8");
			expect(auditAfterShutdown).not.toContain('"phase":"transport_connect"');

			connectGate.resolve();
			await expect
				.poll(() => readFileSync(paths.logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
				.toBe(true);
			expect(readFileSync(paths.auditPath, "utf8")).toBe(auditAfterShutdown);
		} finally {
			connectGate.resolve();
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			const logPath = getDaemonPaths(agentDir).logPath;
			if (existsSync(logPath)) {
				await expect
					.poll(() => readFileSync(logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
					.toBe(true);
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("audits why incoming handshakes fail without recording their error text", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-reject-class-"));
		const paths = getDaemonPaths(agentDir);
		const relayEndpointId = "ab".repeat(32);
		const suppressedGate = createDeferred();
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const direct: IrohIncomingLike["remoteAddr"] = async () => ({ kind: "ip", addr: "127.0.0.1:62872" });
		const failingConnect = (
			remoteAddr: IrohIncomingLike["remoteAddr"],
			connect: () => Promise<IrohConnectionLike>,
		): IrohIncomingLike => ({ remoteAddr, accept: async () => ({ connect }), async refuse() {} });
		const incomings: IrohIncomingLike[] = [
			{
				remoteAddr: direct,
				accept: () => Promise.reject(new Error(ACCEPT_TIMEOUT_TEXT)),
				async refuse() {},
			},
			failingConnect(
				async () => ({ kind: "relay", addr: "https://relay.example.test/", endpointId: relayEndpointId }),
				() => Promise.reject(new Error(CONNECT_HOSTILE_CLOSE_TEXT)),
			),
			failingConnect(
				() => Promise.reject(new Error("Incoming already consumed")),
				() => Promise.reject(CONNECT_TIMEOUT_TEXT),
			),
			failingConnect(direct, () => Promise.reject(new Error(CONNECT_TLS_TEXT))),
			failingConnect(direct, async () => {
				await suppressedGate.promise;
				throw new Error(CONNECT_TLS_TEXT);
			}),
		];
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{ decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, incomings) },
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect
				.poll(() => readAuditEvents(agentDir, "iroh_security_transport_rejected").length, { timeout: 15_000 })
				.toBe(4);
			suppressedGate.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect((await control.request({ type: "shutdown" })).type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;

			// The incomings are handled side by side, so their events have no fixed order.
			const rejections = readAuditEvents(agentDir, "iroh_security_transport_rejected").sort((a, b) =>
				String(a.details?.errorClass).localeCompare(String(b.details?.errorClass)),
			);
			const rejection = (details: Record<string, unknown>) => ({
				type: "iroh_security_transport_rejected",
				timestamp: expect.any(Number),
				success: false,
				error: "incoming transport handshake failed",
				details: { phase: "transport_connect", ...details },
			});
			expect(rejections).toEqual([
				rejection({ errorClass: "closed", relayEndpointId }),
				rejection({ errorClass: "other" }),
				rejection({ errorClass: "timeout" }),
				rejection({ errorClass: "tls" }),
			]);
			const suppressions = readAuditEvents(agentDir, "security_events_rate_limited");
			expect(suppressions).toHaveLength(1);
			expect(suppressions[0]?.details).toMatchObject({
				eventType: "iroh_security_transport_rejected",
				sampledCount: 4,
				suppressedCount: 1,
			});

			const audit = readFileSync(paths.auditPath, "utf8");
			const log = readFileSync(paths.logPath, "utf8");
			for (const text of [HOSTILE_ADDRESS, HOSTILE_TOKEN, "by peer", "UnknownIssuer"]) {
				expect(audit).not.toContain(text);
				expect(log).not.toContain(text);
			}
			expect(log).not.toMatch(/handshake|connection error|timed ?out/i);
		} finally {
			suppressedGate.resolve();
			if (!daemonStopped) {
				await control?.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("audits a client that offers another ALPN as an ALPN mismatch", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-reject-alpn-"));
		let endpoint: IrohEndpointLike | undefined;
		let phone: PhoneEndpoint | undefined;
		let control: DaemonClient | undefined;
		const daemon = runVoltDaemon({ agentDir, foreground: false }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{
					decorateEndpoint: (bound) => {
						endpoint = bound;
						return bound;
					},
				},
			),
		]);

		try {
			const status = await waitForHealthyDaemon(agentDir);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expectIrohEndpointReady(control);
			phone = await createPhoneEndpoint();
			// A first packet that arrives over two addresses can be refused, and so audited, twice.
			const hostAddr = endpoint!.addr();
			const singleAddr = new native.iroh!.EndpointAddr(hostAddr.id(), null, [hostAddr.directAddresses()[0]]);
			await expect(phone.connect(singleAddr, Array.from(Buffer.from("volt/other-alpn", "utf8")))).rejects.toThrow();
			await expect
				.poll(() => readAuditEvents(agentDir, "iroh_security_transport_rejected").map((event) => event.details), {
					timeout: 15_000,
				})
				.toEqual([{ phase: "transport_connect", errorClass: "alpn" }]);
		} finally {
			await phone?.close().catch(() => {});
			await control?.request({ type: "shutdown" }).catch(() => {});
			await daemon;
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("audits a peer close, a timeout and another failure before the first stream as different events", async () => {
		const handshakeTimeoutMs = 200;
		const closing = ["superseded dial", "timed out", "handshake timed out", "", HOSTILE_REASON, "TimedOut"].map(
			(reason, index) => createStreamlessPeer(`closing-${index}`, acceptBiClosedText(reason)),
		);
		const failing = createStreamlessPeer("failing", `unknown failure: ${acceptBiClosedText(HOSTILE_REASON)}`);
		const lost = createStreamlessPeer("lost", ACCEPT_TIMEOUT_TEXT);
		const silent = createStreamlessPeer("silent");
		const incomings = [...closing, failing, lost, silent].map((peer) => peer.incoming);
		const { events, logged } = await auditDaemonRun(
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{ handshakeTimeoutMs, decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, incomings) },
			),
			async (agentDir) => {
				await expect
					.poll(() => readAuditEvents(agentDir, "iroh_security_handshake_timeout").length, { timeout: 15_000 })
					.toBe(2);
			},
		);

		const ofType = (type: string) => events.filter((event) => event.type === type);
		const failure = (clientNodeId: unknown, error: string, details: Record<string, unknown> = {}) => ({
			type: expect.any(String),
			timestamp: expect.any(Number),
			clientNodeId,
			success: false,
			error,
			details: { connectionId: expect.stringMatching(/^conn-\d+$/), ...details },
		});
		const closed = failure(
			expect.stringMatching(/^closing-\d$/),
			"connection closed by the peer before opening a handshake stream",
		);
		expect(ofType("iroh_security_closed_before_stream")).toEqual([closed, closed, closed, closed]);
		expect(ofType("security_events_rate_limited").map((event) => event.details)).toEqual([
			expect.objectContaining({
				eventType: "iroh_security_closed_before_stream",
				sampledCount: 4,
				suppressedCount: 2,
			}),
		]);
		expect(ofType("iroh_security_handshake_timeout")).toEqual([
			failure("lost", "connection timed out before opening a handshake stream"),
			failure("silent", "connection did not authenticate before the handshake deadline", {
				timeoutMs: handshakeTimeoutMs,
			}),
		]);
		expect(silent.closeReason).toBe("handshake_timeout");
		expect(ofType("iroh_security_transport_rejected")).toEqual([
			failure("failing", "connection failed before opening a handshake stream", {
				phase: "first_stream",
				errorClass: "other",
			}),
		]);
		// Four closes, two timeouts and one failure, each of another connection.
		expect(new Set(events.flatMap((event) => event.details?.connectionId ?? [])).size).toBe(7);
		for (const text of [HOSTILE_ADDRESS, HOSTILE_TOKEN, "superseded dial"]) expect(logged).not.toContain(text);
	}, 30_000);

	it("audits a phone that closes before its first stream, and no silent connection at shutdown", async () => {
		const silent = createStreamlessPeer("silent");
		const connectedNodeIds: string[] = [];
		let endpoint: IrohEndpointLike | undefined;
		let phone: PhoneEndpoint | undefined;
		let phoneNodeId: string | undefined;
		// Tells when the host has the connection, so that the close is not one during the transport handshake.
		const withReportedConnect = (incoming: IrohIncomingLike): IrohIncomingLike => ({
			async accept() {
				const accepting = await incoming.accept();
				return {
					async connect() {
						const connection = await accepting.connect();
						connectedNodeIds.push(connection.remoteId().toString());
						return connection;
					},
				};
			},
			refuse: () => incoming.refuse(),
		});
		try {
			const { events, logged } = await auditDaemonRun(
				createIrohDaemonService(
					{ relayMode: "disabled" },
					{
						// No deadline can fire within this test.
						handshakeTimeoutMs: 60_000,
						decorateEndpoint: (bound) => {
							endpoint = bound;
							const injected = withInjectedIncomings(bound, [silent.incoming]);
							return {
								...injected,
								async acceptNext() {
									const incoming = await injected.acceptNext();
									return incoming && withReportedConnect(incoming);
								},
							};
						},
					},
				),
				async (agentDir, control) => {
					await expectIrohEndpointReady(control);
					phone = await createPhoneEndpoint();
					phoneNodeId = phone.id().toString();
					const hostAddr = endpoint!.addr();
					const connection = await phone.connect(
						new native.iroh!.EndpointAddr(hostAddr.id(), null, [hostAddr.directAddresses()[0]]),
						ALPN,
					);
					await expect.poll(() => connectedNodeIds, { timeout: 15_000 }).toContain(phoneNodeId);
					connection.close(0n, Array.from(Buffer.from(HOSTILE_REASON, "utf8")));
					await expect
						.poll(() => readAuditEvents(agentDir, "iroh_security_closed_before_stream").length, {
							timeout: 15_000,
						})
						.toBe(1);
					await expect.poll(() => silent.acceptBiCalled).toBe(true);
				},
			);

			expect(events.filter((event) => event.type.startsWith("iroh_security_"))).toEqual([
				{
					type: "iroh_security_closed_before_stream",
					timestamp: expect.any(Number),
					clientNodeId: phoneNodeId,
					success: false,
					error: "connection closed by the peer before opening a handshake stream",
					details: { connectionId: expect.stringMatching(/^conn-\d+$/) },
				},
			]);
			expect(silent.closeReason).toBe("host_shutdown");
			for (const text of [HOSTILE_ADDRESS, HOSTILE_TOKEN]) expect(logged).not.toContain(text);
		} finally {
			await phone?.close().catch(() => {});
		}
	}, 30_000);

	it("audits no timeout for a closed connection whose event is still being written at the deadline", async () => {
		const handshakeTimeoutMs = 200;
		const closing = createStreamlessPeer("closing", acceptBiClosedText("superseded dial"));
		const writeGate = createDeferred();
		const loggedTypes: string[] = [];
		const service = createIrohDaemonService(
			{ relayMode: "disabled" },
			{ handshakeTimeoutMs, decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, [closing.incoming]) },
		);
		await auditDaemonRun(
			(services) => {
				const log = services.auditLogger.log.bind(services.auditLogger);
				vi.spyOn(services.auditLogger, "log").mockImplementation(async (event) => {
					loggedTypes.push(event.type);
					if (event.type === "iroh_security_closed_before_stream") await writeGate.promise;
					await log(event);
				});
				return service(services);
			},
			async () => {
				try {
					await expect
						.poll(() => loggedTypes, { timeout: 15_000 })
						.toContain("iroh_security_closed_before_stream");
					await new Promise((resolve) => setTimeout(resolve, handshakeTimeoutMs * 2));
				} finally {
					writeGate.resolve();
				}
			},
		);
		expect(loggedTypes.filter((type) => type.startsWith("iroh_security_"))).toEqual([
			"iroh_security_closed_before_stream",
		]);
	}, 30_000);

	it("publishes a pre-registration rejection before a stalled connection.closed native tail", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-preregistration-reject-"));
		const connectionClosedGate = createDeferred();
		let closeRequested = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		const rejectedConnection: IrohConnectionLike = {
			remoteId: () => ({ toString: () => "rejected-pre-registration-node" }),
			acceptBi: () => Promise.reject(new Error("rejected connection must not accept streams")),
			setMaxConcurrentBiStreams() {
				throw new Error("injected stream-limit configuration failure");
			},
			close() {
				closeRequested = true;
			},
			closed: () => connectionClosedGate.promise,
		};
		const incoming: IrohIncomingLike = {
			async accept() {
				return { connect: () => Promise.resolve(rejectedConnection) };
			},
			async refuse() {},
		};
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{ decorateEndpoint: (endpoint) => withInjectedIncomings(endpoint, [incoming]) },
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
			});
			await expect.poll(() => closeRequested, { timeout: 15_000 }).toBe(true);

			const shutdownResponse = await control.request({ type: "shutdown" });
			expect(shutdownResponse.type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const paths = getDaemonPaths(agentDir);
			expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");
			const auditAfterShutdown = readFileSync(paths.auditPath, "utf8");
			expect(auditAfterShutdown).toContain('"phase":"stream_limit_configuration"');

			connectionClosedGate.resolve();
			await expect
				.poll(() => readFileSync(paths.logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
				.toBe(true);
			expect(readFileSync(paths.auditPath, "utf8")).toBe(auditAfterShutdown);
		} finally {
			connectionClosedGate.resolve();
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			await control?.close();
			const logPath = getDaemonPaths(agentDir).logPath;
			if (existsSync(logPath)) {
				await expect
					.poll(() => readFileSync(logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
					.toBe(true);
			}
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe.skipIf(!nativeAvailable)("voltd iroh native stream-tail ownership", () => {
	it("bounds a stalled accepted read after application quiesce and prevents late audit/state mutation", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "voltd-iroh-stream-tail-"));
		const workspaceDir = join(agentDir, "ws");
		mkdirSync(workspaceDir, { recursive: true });
		const readGate = createDeferred();
		let readStarted = false;
		let daemonStopped = false;
		let control: DaemonClient | undefined;
		let phone: PhoneEndpoint | undefined;
		let phoneConnection: PhoneConnection | undefined;
		const controlEvents: ControlEvent[] = [];
		const daemon = runVoltDaemon({ agentDir, foreground: false, extensionDisposeTimeoutMs: 50 }, [
			createIrohDaemonService(
				{ relayMode: "disabled" },
				{
					decorateAcceptedStream: (stream) =>
						withStalledRead(
							stream,
							() => {
								readStarted = true;
							},
							readGate.promise,
						),
				},
			),
		]);

		try {
			let status: DaemonProbeResult = await probeDaemon(agentDir);
			for (let attempt = 0; !status.healthy && attempt < 100; attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 100));
				status = await probeDaemon(agentDir);
			}
			expect(status.healthy).toBe(true);
			control = createDaemonClient({
				socketPath: status.socketPath,
				client: "cli",
				version: "test",
				authToken: status.authToken,
				reconnect: false,
				onEvent: (event) => controlEvents.push(event),
			});
			expect(await control.request({ type: "workspace_register", name: "ws", path: workspaceDir })).toMatchObject({
				type: "ok",
			});
			const pairStarted = await control.request({ type: "pair_request", workspaceName: "ws" });
			expect(pairStarted).toMatchObject({ type: "pair_started" });
			if (pairStarted.type !== "pair_started") throw new Error("pair request did not start");
			let ticket: string | undefined;
			await expect
				.poll(() => {
					const event = controlEvents.find(
						(candidate) => candidate.type === "pairing_progress" && candidate.phase === "ticket",
					);
					ticket = event?.type === "pairing_progress" ? event.ticket : undefined;
					return ticket;
				})
				.toBeTypeOf("string");
			const payload = decodeIrohRemoteTicketPayload(ticket as string);
			const iroh = native.iroh;
			if (!iroh) throw new Error("native iroh unavailable");
			const endpointTicket = (
				iroh.EndpointTicket as unknown as { fromString(value: string): { endpointAddr(): unknown } }
			).fromString(payload.irohTicket);
			phone = await createPhoneEndpoint();
			phoneConnection = await phone.connect(endpointTicket.endpointAddr(), ALPN);
			const stalledStream = await phoneConnection.openBi();
			await stalledStream.send.writeAll([123]);
			await expect.poll(() => readStarted).toBe(true);
			expect(await control.request({ type: "pair_cancel", requestId: pairStarted.requestId })).toMatchObject({
				type: "ok",
			});

			const shutdownResponse = await control.request({ type: "shutdown" });
			expect(shutdownResponse.type).toBe("ok");
			await expect(daemon).resolves.toBe(0);
			daemonStopped = true;
			const paths = getDaemonPaths(agentDir);
			expect(existsSync(paths.pidfilePath)).toBe(false);
			expect(existsSync(paths.socketPath)).toBe(false);
			expect(readFileSync(paths.logPath, "utf8")).toContain("extension dispose deadline exceeded after 50ms");

			const auditAfterShutdown = readFileSync(paths.auditPath, "utf8");
			const stateAfterShutdown = readFileSync(paths.statePath, "utf8");
			readGate.resolve();
			await expect
				.poll(() => readFileSync(paths.logPath, "utf8").includes("iroh service stopped"), { timeout: 5_000 })
				.toBe(true);
			expect(readFileSync(paths.auditPath, "utf8")).toBe(auditAfterShutdown);
			expect(readFileSync(paths.statePath, "utf8")).toBe(stateAfterShutdown);
		} finally {
			readGate.resolve();
			if (!daemonStopped && control !== undefined) {
				await control.request({ type: "shutdown" }).catch(() => {});
				await daemon;
			}
			phoneConnection?.close(0n, Array.from(Buffer.from("done", "utf8")));
			await phone?.close().catch(() => {});
			await control?.close();
			rmSync(agentDir, { recursive: true, force: true });
		}
	}, 30_000);
});
