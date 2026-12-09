import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IrohBiStreamLike } from "../../../src/core/protocol/transport/iroh-transport.ts";
import { readIrohJsonlLine } from "../../../src/core/protocol/transport/iroh-transport.ts";
import { IROH_REMOTE_ALPN } from "../../../src/core/remote/iroh/protocol.ts";
import { decodeIrohRemoteTicketPayload } from "../../../src/core/remote/iroh/ticket.ts";
import type { ControlEvent } from "../../../src/daemon/control-protocol.ts";
import type {
	IrohHomeRelayWatchCallback,
	IrohIncomingLike,
	IrohModuleLike,
	IrohNodeIdLike,
} from "../../../src/daemon/iroh-native.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL } from "../../../src/daemon/relay-deployments.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const HOST = "a".repeat(64);
const PHONE = "b".repeat(64);
const OTHER_PHONE = "c".repeat(64);
const PAIRING_CLAIM = "p".repeat(24);
const ENROLLMENT_CLAIM = "e".repeat(24);
const REPLACEMENT_CLAIM = "r".repeat(24);

function jsonResponse(body: object, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const pending = (retryAfterSeconds = 30) => jsonResponse({ status: "pending", retryAfterSeconds }, 202);

function approved(phone: string, appEndpointId = `app-endpoint-${phone.slice(0, 12)}`): Response {
	return jsonResponse({
		grantId: "regression-1220-grant",
		endpointId: "regression-1220-host-endpoint",
		hostNodeId: HOST,
		appEndpointId,
		appNodeId: phone,
		credential: {
			accessToken: "fresh.payload.signature",
			accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString(),
			tokenType: "Bearer",
		},
	});
}

/** The native boundary in memory: each phone connection serves one bidirectional stream. */
function fakeIroh() {
	const incoming: Array<(value: IrohIncomingLike | undefined) => void> = [];
	const queued: IrohIncomingLike[] = [];
	let closed = false;
	let watcher: IrohHomeRelayWatchCallback | undefined;
	const nextIncoming = (): Promise<IrohIncomingLike | undefined> => {
		const next = queued.shift();
		if (next !== undefined || closed) return Promise.resolve(next);
		return new Promise((resolve) => incoming.push(resolve));
	};
	const module: IrohModuleLike = {
		bindingCapabilities: () => ({ connectedHomeRelayWatch: true, reconnectRelay: true }),
		Endpoint: {
			builder: () => ({
				relayMode() {},
				secretKey() {},
				alpns() {},
				bindAddr() {},
				async bind() {
					return {
						id: () => ({ toString: () => HOST }),
						boundSockets: () => ["0.0.0.0:47000"],
						addr: () => ({
							id: () => ({ toString: () => HOST }),
							relayUrl: () => null,
							directAddresses: () => [],
						}),
						secretKey: () => ({ toBytes: () => Array<number>(32).fill(7) }),
						async online() {},
						async close() {
							closed = true;
							for (const resolve of incoming.splice(0)) resolve(undefined);
						},
						acceptNext: nextIncoming,
						async reconnectRelay(config) {
							watcher?.(null, [config.url]);
						},
						async removeRelay() {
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
		EndpointTicket: { fromAddr: () => ({ toString: () => "fake-native-ticket" }) },
		RelayMap: { empty: () => ({ insert() {} }) },
		RelayMode: { disabled() {}, custom() {}, customFromUrls() {} },
		presetMinimal() {},
		presetN0() {},
		presetN0DisableRelay() {},
	};
	return {
		module,
		/** Open one stream as `phone`; the daemon reads the hello written to it. */
		connect(phone: string): { stream: IrohBiStreamLike; close(): void } {
			const pair = createIrohStreamPair();
			let connectionClosed!: () => void;
			const closedPromise = new Promise<void>((resolve) => {
				connectionClosed = resolve;
			});
			let opened = false;
			const connection: IrohIncomingLike = {
				async refuse() {},
				async accept() {
					return {
						async connect() {
							return {
								remoteId: () => ({ toString: () => phone }),
								setMaxConcurrentBiStreams() {},
								close: () => connectionClosed(),
								closed: () => closedPromise.then(() => "closed"),
								async acceptBi() {
									if (!opened) {
										opened = true;
										return pair.host;
									}
									await closedPromise;
									throw new Error("connection closed");
								},
							};
						},
					};
				},
			};
			const waiting = incoming.shift();
			if (waiting) waiting(connection);
			else queued.push(connection);
			return { stream: pair.phone, close: () => connectionClosed() };
		},
	};
}

async function handshake(
	native: ReturnType<typeof fakeIroh>,
	phone: string,
	hello: Record<string, unknown>,
): Promise<{ response: Record<string, unknown>; remote?: RemotePhone; close(): void }> {
	const { stream, close } = native.connect(phone);
	await stream.send.writeAll(
		Array.from(
			Buffer.from(`${JSON.stringify({ type: "volt_iroh_hello", protocol: IROH_REMOTE_ALPN, ...hello })}\n`, "utf8"),
		),
	);
	const line = await readIrohJsonlLine(stream.recv, Buffer.alloc(0), { maxLineBytes: 1024 * 1024 });
	if (line.line === undefined) throw new Error("the stream ended before its handshake");
	const response = JSON.parse(line.line) as Record<string, unknown>;
	return {
		response,
		...(response.success === true ? { remote: connectRemotePhone(stream, line.rest) } : {}),
		close,
	};
}

const cleanups: Array<() => Promise<unknown>> = [];

beforeEach(() => {
	vi.stubEnv("VOLT_IROH_RELAY_MODE", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_URLS", undefined);
	vi.stubEnv("VOLT_IROH_RELAY_AUTH_TOKEN", undefined);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function start(): Promise<{
	harness: DaemonHarness;
	native: ReturnType<typeof fakeIroh>;
	events: ControlEvent[];
	pairingTicket(): Promise<string>;
}> {
	const native = fakeIroh();
	const harness = await createDaemonHarness({
		extensions: [
			createIrohDaemonService(undefined, {
				loadIrohModule: () => ({ iroh: native.module, capabilities: native.module.bindingCapabilities() }),
			}),
		],
	});
	cleanups.push(() => harness.dispose());
	const events: ControlEvent[] = [];
	const control = await harness.connect("cli", { onEvent: (event) => events.push(event) });
	await vi.waitFor(async () => expect((await harness.status()).remoteTransport.state).toBe("ready"), {
		timeout: 10_000,
	});
	return {
		harness,
		native,
		events,
		async pairingTicket() {
			const before = events.length;
			expect(await control.request({ type: "pair_request", workspaceName: harness.workspaceName })).toMatchObject({
				type: "pair_started",
			});
			return await vi.waitFor(() => {
				const progress = events
					.slice(before)
					.find((event) => event.type === "pairing_progress" && event.phase === "ticket");
				if (progress?.type !== "pairing_progress" || progress.ticket === undefined) throw new Error("no ticket");
				return progress.ticket;
			});
		},
	};
}

describe("regression #1220: direct pairing without managed relay approval, and relay access later", () => {
	it("pairs a phone that skips the relay claim, then enrolls it in the relay from its conversation", async () => {
		const exchanges = new Map<string, number>();
		const revokedEndpoints: string[] = [];
		let claims = 0;
		let enrollmentApproved = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const url = String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				claims++;
				return jsonResponse(
					{
						claimId: [PAIRING_CLAIM, ENROLLMENT_CLAIM, REPLACEMENT_CLAIM][claims - 1],
						expiresAt: new Date(Date.now() + 600_000).toISOString(),
					},
					201,
				);
			}
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/grant/endpoints/revoke`) {
				revokedEndpoints.push((JSON.parse(String(init?.body)) as { endpointId: string }).endpointId);
				return new Response(null, { status: 204 });
			}
			const exchange = /\/v1\/pairing-claims\/([A-Za-z0-9_-]{24})\/exchange$/.exec(url);
			if (exchange) {
				const claimId = exchange[1] as string;
				exchanges.set(claimId, (exchanges.get(claimId) ?? 0) + 1);
				if (claimId === PAIRING_CLAIM) return pending();
				if (claimId === REPLACEMENT_CLAIM) return approved(PHONE, "app-endpoint-replacement");
				return enrollmentApproved ? approved(PHONE) : pending(1);
			}
			throw new Error(`unexpected broker request ${url}`);
		});
		const { harness, native, events, pairingTicket } = await start();

		const ticket = await pairingTicket();
		const payload = decodeIrohRemoteTicketPayload(ticket);
		expect(payload.relayCredentialClaim?.claimId).toBe(PAIRING_CLAIM);
		await vi.waitFor(() => expect(exchanges.get(PAIRING_CLAIM)).toBe(1));

		// The phone does not approve the claim: one exchange attempt, made at once, still sees it pending.
		const startedAt = Date.now();
		const paired = await handshake(native, PHONE, {
			workspace: payload.workspace,
			secret: payload.secret,
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		paired.close();
		expect(paired.response).toMatchObject({ success: true, clientNodeId: PHONE });
		expect(Date.now() - startedAt).toBeLessThan(10_000);
		expect(exchanges.get(PAIRING_CLAIM)).toBe(2);
		await vi.waitFor(() =>
			expect(events).toContainEqual(expect.objectContaining({ type: "pairing_progress", phase: "completed" })),
		);
		// The pending claim is retired, so it blocks neither status nor the next pairing.
		expect(harness.services.state.state.settings.relayCredentialClaim).toBeUndefined();
		expect((await harness.status()).relayCredential).toEqual({ state: "unpaired" });

		// Later, the paired phone asks for relay access over its conversation.
		const ref = await harness.createSession();
		const conversation = await handshake(native, PHONE, {
			workspace: harness.workspaceName,
			conversation: { target: "session", sessionId: ref.sessionId },
		});
		cleanups.push(async () => conversation.close());
		const phone = conversation.remote;
		if (!phone) throw new Error(`The phone did not attach: ${JSON.stringify(conversation.response)}`);
		await phone.hello();
		const requested = await phone.intent("request_relay_access", {});
		expect(requested).toMatchObject({
			type: "accepted",
			result: {
				claimId: ENROLLMENT_CLAIM,
				serviceUrl: VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
				expiresAt: expect.any(Number),
			},
		});
		// Asking again while it is pending answers the same claim.
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
			type: "accepted",
			result: { claimId: ENROLLMENT_CLAIM },
		});
		expect(claims).toBe(2);
		expect(harness.services.state.state.settings.relayCredentialClaim).toMatchObject({
			claimId: ENROLLMENT_CLAIM,
			clientNodeId: PHONE,
			bootstrapRefreshToken: expect.any(String),
		});

		// The phone approves with its subscription: the daemon installs the computer's grant and the phone's endpoint.
		enrollmentApproved = true;
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"), {
			timeout: 15_000,
		});
		expect(harness.services.state.state.settings.relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({ claimId: ENROLLMENT_CLAIM, nodeId: PHONE, revocationPending: false }),
		]);
		expect(harness.services.state.state.settings.relayCredentialClaim).toBeUndefined();

		// Asking after enrollment replaces the phone's relay access: the new endpoint stays, the old one is revoked.
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
			type: "accepted",
			result: { claimId: REPLACEMENT_CLAIM },
		});
		await vi.waitFor(() => expect(revokedEndpoints).toEqual([`app-endpoint-${PHONE.slice(0, 12)}`]), {
			timeout: 15_000,
		});
		expect(harness.services.state.state.settings.relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({
				claimId: REPLACEMENT_CLAIM,
				nodeId: PHONE,
				endpointId: "app-endpoint-replacement",
				revocationPending: false,
			}),
		]);
		expect(harness.services.state.state.settings.relayCredentialClaim).toBeUndefined();
	}, 60_000);

	it("refuses a pairing whose relay claim a different phone approved", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
			const url = String(input);
			if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
				return jsonResponse(
					{ claimId: PAIRING_CLAIM, expiresAt: new Date(Date.now() + 600_000).toISOString() },
					201,
				);
			}
			if (url.endsWith(`/v1/pairing-claims/${PAIRING_CLAIM}/exchange`)) return approved(OTHER_PHONE);
			throw new Error(`unexpected broker request ${url}`);
		});
		const { harness, native, pairingTicket } = await start();
		const payload = decodeIrohRemoteTicketPayload(await pairingTicket());
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"));

		const refused = await handshake(native, PHONE, {
			workspace: payload.workspace,
			secret: payload.secret,
			workspaceDiscovery: { purpose: "list_sessions" },
		});
		refused.close();
		expect(refused.response).toMatchObject({ success: false, outcome: "client_unknown" });
		expect((await harness.status()).clients).toEqual([]);
	}, 30_000);
});
