import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IrohBiStreamLike } from "../../../src/core/protocol/transport/iroh-transport.ts";
import { readIrohJsonlLine } from "../../../src/core/protocol/transport/iroh-transport.ts";
import { IROH_REMOTE_ALPN } from "../../../src/core/remote/iroh/protocol.ts";
import { decodeIrohRemoteTicketPayload } from "../../../src/core/remote/iroh/ticket.ts";
import type { ControlEvent } from "../../../src/daemon/control-protocol.ts";
import {
	type IrohHomeRelayWatchCallback,
	type IrohIncomingLike,
	type IrohModuleLike,
	type IrohNodeIdLike,
	loadIrohModule,
} from "../../../src/daemon/iroh-native.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import {
	VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL,
	VOLT_PRODUCTION_RELAY_URLS,
} from "../../../src/daemon/relay-deployments.ts";
import { nativeIrohAvailable } from "../../utilities/daemon-phone.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createDaemonHarness } from "../daemon-harness.ts";

const HOST = "a".repeat(64);
const PHONE = "b".repeat(64);
const OTHER_PHONE = "c".repeat(64);
const PAIRING_CLAIM = "p".repeat(24);
const ENROLLMENT_CLAIM = "e".repeat(24);
const SECOND_ENROLLMENT_CLAIM = "r".repeat(24);

function jsonResponse(body: object, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const pending = (retryAfterSeconds = 30) => jsonResponse({ status: "pending", retryAfterSeconds }, 202);
const rateLimited = () => new Response(null, { status: 429, headers: { "Retry-After": "1" } });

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

/**
 * The credential service: claim creation answers the next scripted claim (or a failure), and each claim's
 * exchange answers what `exchange` returns for it at that moment.
 */
function mockBroker(options: {
	claims: Array<string | Response>;
	exchange: (claimId: string, attempt: number) => Response;
}) {
	const exchanges = new Map<string, number>();
	const revokedEndpoints: string[] = [];
	const claims = [...options.claims];
	let created = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/pairing-claims`) {
			created++;
			const next = claims.shift();
			if (next === undefined) throw new Error("no scripted claim left");
			return typeof next === "string"
				? jsonResponse({ claimId: next, expiresAt: new Date(Date.now() + 600_000).toISOString() }, 201)
				: next;
		}
		if (url === `${VOLT_PRODUCTION_RELAY_CREDENTIAL_SERVICE_URL}/v1/grant/endpoints/revoke`) {
			revokedEndpoints.push((JSON.parse(String(init?.body)) as { endpointId: string }).endpointId);
			return new Response(null, { status: 204 });
		}
		const exchange = /\/v1\/pairing-claims\/([A-Za-z0-9_-]{24})\/exchange$/.exec(url);
		if (exchange) {
			const claimId = exchange[1] as string;
			const attempt = (exchanges.get(claimId) ?? 0) + 1;
			exchanges.set(claimId, attempt);
			return options.exchange(claimId, attempt);
		}
		throw new Error(`unexpected broker request ${url}`);
	});
	return {
		exchanges,
		revokedEndpoints,
		get created() {
			return created;
		},
	};
}

async function start() {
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
	const settings = () => harness.services.state.state.settings;
	return {
		harness,
		native,
		control,
		events,
		settings,
		/** Ask for a pairing ticket: its payload and why it carries no relay claim, if it does not. */
		async pairingTicket() {
			const before = events.length;
			expect(await control.request({ type: "pair_request", workspaceName: harness.workspaceName })).toMatchObject({
				type: "pair_started",
			});
			const progress = await vi.waitFor(() => {
				const found = events
					.slice(before)
					.find((event) => event.type === "pairing_progress" && event.phase === "ticket");
				if (found?.type !== "pairing_progress" || found.ticket === undefined) throw new Error("no ticket");
				return found;
			});
			return {
				payload: decodeIrohRemoteTicketPayload(progress.ticket as string),
				relayAccessUnavailable: progress.relayAccessUnavailable,
			};
		},
		/** Pair `phone` with a ticket's secret over a discovery stream. */
		async pair(phone: string, payload: ReturnType<typeof decodeIrohRemoteTicketPayload>) {
			const paired = await handshake(native, phone, {
				workspace: payload.workspace,
				secret: payload.secret,
				workspaceDiscovery: { purpose: "list_sessions" },
			});
			paired.close();
			return paired.response;
		},
		/** Open a conversation stream as an already paired `phone` and say hello. */
		async conversation(phone: string): Promise<RemotePhone> {
			const ref = await harness.createSession();
			const opened = await handshake(native, phone, {
				workspace: harness.workspaceName,
				conversation: { target: "session", sessionId: ref.sessionId },
			});
			cleanups.push(async () => opened.close());
			if (!opened.remote) throw new Error(`The phone did not attach: ${JSON.stringify(opened.response)}`);
			await opened.remote.hello();
			return opened.remote;
		},
	};
}

const appEndpoint = (phone: string) => `app-endpoint-${phone.slice(0, 12)}`;

describe("regression #1220: direct pairing without managed relay approval, and relay access later", () => {
	it("pairs a phone that skips the relay claim, then enrolls it in the relay from its conversation", async () => {
		let enrollmentApproved = false;
		const broker = mockBroker({
			claims: [PAIRING_CLAIM, ENROLLMENT_CLAIM, SECOND_ENROLLMENT_CLAIM],
			exchange: (claimId) => {
				if (claimId === PAIRING_CLAIM) return pending();
				if (claimId === SECOND_ENROLLMENT_CLAIM) return approved(PHONE, "app-endpoint-replacement");
				return enrollmentApproved ? approved(PHONE) : pending(1);
			},
		});
		const { harness, events, settings, pairingTicket, pair, conversation } = await start();

		const ticket = await pairingTicket();
		expect(ticket.payload.relayCredentialClaim?.claimId).toBe(PAIRING_CLAIM);
		expect(ticket.relayAccessUnavailable).toBeUndefined();
		await vi.waitFor(() => expect(broker.exchanges.get(PAIRING_CLAIM)).toBe(1));

		// The phone does not approve the claim: one exchange attempt, made at once, still sees it pending.
		const startedAt = Date.now();
		expect(await pair(PHONE, ticket.payload)).toMatchObject({ success: true, clientNodeId: PHONE });
		expect(Date.now() - startedAt).toBeLessThan(10_000);
		expect(broker.exchanges.get(PAIRING_CLAIM)).toBe(2);
		await vi.waitFor(() =>
			expect(events).toContainEqual(expect.objectContaining({ type: "pairing_progress", phase: "completed" })),
		);
		// The pending claim is retired, so it blocks neither status nor the next pairing.
		expect(settings().relayCredentialClaim).toBeUndefined();
		expect((await harness.status()).relayCredential).toEqual({ state: "unpaired" });

		// Later, the paired phone asks for relay access over its conversation.
		const phone = await conversation(PHONE);
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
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
		expect(broker.created).toBe(2);
		expect(settings().relayCredentialClaim).toMatchObject({
			claimId: ENROLLMENT_CLAIM,
			clientNodeId: PHONE,
			bootstrapRefreshToken: expect.any(String),
		});
		// Meanwhile a new ticket pairs for direct connections only instead of failing.
		const directTicket = await pairingTicket();
		expect(directTicket.payload.relayCredentialClaim).toBeUndefined();
		expect(directTicket.relayAccessUnavailable).toMatch(
			/^A paired phone is setting up relay access; it expires in \d+ minutes\.$/,
		);
		expect(broker.created).toBe(2);

		// The phone approves with its subscription: the daemon installs the computer's grant and the phone's endpoint.
		enrollmentApproved = true;
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"), {
			timeout: 15_000,
		});
		expect(settings().relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({ claimId: ENROLLMENT_CLAIM, nodeId: PHONE, revocationPending: false }),
		]);
		expect(settings().relayCredentialClaim).toBeUndefined();

		// Asking after enrollment replaces the phone's relay access: the new endpoint stays, the old one is revoked.
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
			type: "accepted",
			result: { claimId: SECOND_ENROLLMENT_CLAIM },
		});
		await vi.waitFor(() => expect(broker.revokedEndpoints).toEqual([appEndpoint(PHONE)]), { timeout: 15_000 });
		expect(settings().relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({
				claimId: SECOND_ENROLLMENT_CLAIM,
				nodeId: PHONE,
				endpointId: "app-endpoint-replacement",
				revocationPending: false,
			}),
		]);
		expect(settings().relayCredentialClaim).toBeUndefined();
	}, 60_000);

	it("keeps a claim the broker rate-limited while a phone paired, and installs its approval after the retry", async () => {
		let pairing = false;
		const broker = mockBroker({
			claims: [PAIRING_CLAIM],
			// The phone approved before it connected, but the attempt made for its pairing is rate limited.
			exchange: (_claimId, attempt) => (!pairing ? pending() : attempt === 2 ? rateLimited() : approved(PHONE)),
		});
		const { harness, settings, pairingTicket, pair } = await start();
		const { payload } = await pairingTicket();
		await vi.waitFor(() => expect(broker.exchanges.get(PAIRING_CLAIM)).toBe(1));

		pairing = true;
		expect(await pair(PHONE, payload)).toMatchObject({ success: true, clientNodeId: PHONE });
		expect(broker.exchanges.get(PAIRING_CLAIM)).toBe(2);
		// The broker did not say the claim is pending, so the daemon keeps it and exchanges it after Retry-After.
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"), {
			timeout: 15_000,
		});
		expect(settings().relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({ claimId: PAIRING_CLAIM, nodeId: PHONE, revocationPending: false }),
		]);
		expect(settings().relayCredentialClaim).toBeUndefined();
	}, 30_000);

	it("issues a direct-only ticket when the broker cannot create a claim, and tells a phone a ticket holds the claim", async () => {
		const broker = mockBroker({
			claims: [new Response(null, { status: 503 }), PAIRING_CLAIM],
			exchange: () => pending(),
		});
		const { pairingTicket, pair, conversation } = await start();

		const direct = await pairingTicket();
		expect(direct.payload.relayCredentialClaim).toBeUndefined();
		expect(direct.relayAccessUnavailable).toContain("status 503");
		expect(await pair(PHONE, direct.payload)).toMatchObject({ success: true, clientNodeId: PHONE });

		const withRelay = await pairingTicket();
		expect(withRelay.payload.relayCredentialClaim?.claimId).toBe(PAIRING_CLAIM);
		expect(withRelay.relayAccessUnavailable).toBeUndefined();
		const phone = await conversation(PHONE);
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
			type: "rejected",
			reason: {
				code: "busy",
				message: expect.stringMatching(
					/^Another pairing ticket that includes relay access is pending; it expires in \d+ minutes\.$/,
				),
			},
		});
		expect(broker.created).toBe(2);
	}, 30_000);

	it("revokes an enrollment endpoint another phone approved and keeps the requester's", async () => {
		const broker = mockBroker({
			claims: [new Response(null, { status: 503 }), ENROLLMENT_CLAIM, SECOND_ENROLLMENT_CLAIM],
			exchange: (claimId) => (claimId === ENROLLMENT_CLAIM ? approved(PHONE) : approved(OTHER_PHONE)),
		});
		const { harness, settings, pairingTicket, pair, conversation } = await start();
		// The ticket's claim fails, so the phone pairs with no relay claim at all.
		const { payload } = await pairingTicket();
		expect(await pair(PHONE, payload)).toMatchObject({ success: true });
		const phone = await conversation(PHONE);

		expect(await phone.intent("request_relay_access", {})).toMatchObject({ result: { claimId: ENROLLMENT_CLAIM } });
		// The enrollment is finished when its claim is retired, which status reports as "active". The endpoint
		// reaches settings earlier, before the relay reconnects, and a request made in between answers the
		// same claim again.
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"), {
			timeout: 15_000,
		});
		expect(settings().relayCredentialAppEndpoints).toEqual([expect.objectContaining({ nodeId: PHONE })]);
		expect(await phone.intent("request_relay_access", {})).toMatchObject({
			result: { claimId: SECOND_ENROLLMENT_CLAIM },
		});
		await vi.waitFor(() => expect(broker.revokedEndpoints).toEqual([appEndpoint(OTHER_PHONE)]), {
			timeout: 15_000,
		});
		expect(settings().relayCredentialAppEndpoints).toEqual([
			expect.objectContaining({ claimId: ENROLLMENT_CLAIM, nodeId: PHONE, revocationPending: false }),
		]);
		expect((await harness.status()).relayCredential?.state).toBe("active");
	}, 30_000);

	it("revokes the endpoint of a phone unpaired before its enrollment installs", async () => {
		let approve = false;
		const broker = mockBroker({
			claims: [new Response(null, { status: 503 }), ENROLLMENT_CLAIM],
			exchange: () => (approve ? approved(PHONE) : pending(1)),
		});
		const { harness, control, settings, pairingTicket, pair, conversation } = await start();
		// The ticket's claim fails, so the phone pairs with no relay claim at all.
		const { payload } = await pairingTicket();
		expect(await pair(PHONE, payload)).toMatchObject({ success: true });
		const phone = await conversation(PHONE);
		expect(await phone.intent("request_relay_access", {})).toMatchObject({ result: { claimId: ENROLLMENT_CLAIM } });

		expect(await control.request({ type: "client_revoke", clientNodeId: PHONE })).toMatchObject({ type: "ok" });
		approve = true;
		await vi.waitFor(() => expect(broker.revokedEndpoints).toEqual([appEndpoint(PHONE)]), { timeout: 15_000 });
		expect(settings().relayCredentialAppEndpoints).toEqual([]);
		expect((await harness.status()).relayCredential?.state).toBe("active");
	}, 30_000);

	it("refuses a pairing whose relay claim a different phone approved", async () => {
		mockBroker({ claims: [PAIRING_CLAIM], exchange: () => approved(OTHER_PHONE) });
		const { harness, pairingTicket, pair } = await start();
		const { payload } = await pairingTicket();
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"));

		expect(await pair(PHONE, payload)).toMatchObject({ success: false, outcome: "client_unknown" });
		expect((await harness.status()).clients).toEqual([]);
	}, 30_000);
});

interface NativePhoneConnection {
	openBi(): Promise<IrohBiStreamLike>;
	closed(): Promise<string>;
	close(code: bigint, reason: number[]): void;
}

interface NativePhoneEndpoint {
	connect(addr: unknown, alpn: number[]): Promise<NativePhoneConnection>;
	close(): Promise<void>;
}

describe.runIf(nativeIrohAvailable || process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1")(
	"regression #1220 over real Iroh: a phone without relay access reaches a production-relay daemon directly",
	() => {
		it("pairs and reconnects over direct addresses with Volt's relay URLs but no relay token", async () => {
			const iroh = loadIrohModule().iroh;
			if (!iroh) throw new Error("native iroh unavailable");
			// The free steady state: the ticket carries a relay claim the phone never approves.
			const broker = mockBroker({ claims: [PAIRING_CLAIM], exchange: () => pending() });
			// The relay modes the daemon binds with: the real binding's, recorded.
			const relayModes: string[] = [];
			const recordingIroh: IrohModuleLike = {
				...iroh,
				RelayMode: {
					disabled: () => {
						relayModes.push("disabled");
						return iroh.RelayMode.disabled();
					},
					custom: (map) => {
						relayModes.push(`custom:${(map as unknown as { len(): number }).len()}`);
						return iroh.RelayMode.custom(map);
					},
					customFromUrls: (urls) => {
						relayModes.push(`customFromUrls:${urls.length}`);
						return iroh.RelayMode.customFromUrls(urls);
					},
				},
			};
			const harness = await createDaemonHarness({
				extensions: [
					createIrohDaemonService(
						{ relayMode: "production" },
						{ loadIrohModule: () => ({ iroh: recordingIroh, capabilities: iroh.bindingCapabilities() }) },
					),
				],
			});
			cleanups.push(() => harness.dispose());
			const events: ControlEvent[] = [];
			const control = await harness.connect("cli", { onEvent: (event) => events.push(event) });
			await vi.waitFor(async () => expect((await harness.status()).remoteTransport.state).toBe("ready"), {
				timeout: 20_000,
			});
			expect(await control.request({ type: "pair_request", workspaceName: harness.workspaceName })).toMatchObject({
				type: "pair_started",
			});
			const ticket = await vi.waitFor(() => {
				const found = events.find((event) => event.type === "pairing_progress" && event.phase === "ticket");
				if (found?.type !== "pairing_progress" || found.ticket === undefined) throw new Error("no ticket");
				return found.ticket;
			});
			const payload = decodeIrohRemoteTicketPayload(ticket);
			// Without a credential the daemon binds its relay transport with no relays: it never dials Volt's relays.
			expect(relayModes).toEqual(["custom:0"]);
			expect(payload).toMatchObject({ relayMode: "production", relayUrls: [...VOLT_PRODUCTION_RELAY_URLS] });
			expect(payload.relayAuthToken).toBeUndefined();
			expect(payload.relayCredentialClaim?.claimId).toBe(PAIRING_CLAIM);

			// The phone binds against the same relays without a token, as the app does: only direct paths reach the daemon.
			const builder = iroh.Endpoint.builder();
			iroh.presetN0DisableRelay(builder);
			builder.relayMode(iroh.RelayMode.customFromUrls(payload.relayUrls ?? []));
			const phone = (await builder.bind()) as unknown as NativePhoneEndpoint;
			cleanups.push(() => phone.close());
			const address = (
				iroh.EndpointTicket as unknown as { fromString(value: string): { endpointAddr(): unknown } }
			).fromString(payload.irohTicket);
			const alpn = Array.from(Buffer.from(IROH_REMOTE_ALPN, "utf8"));
			const open = async (hello: Record<string, unknown>): Promise<Record<string, unknown>> => {
				const connection = await phone.connect(address.endpointAddr(), alpn);
				try {
					const stream = await connection.openBi();
					await stream.send.writeAll(
						Array.from(
							Buffer.from(
								`${JSON.stringify({ type: "volt_iroh_hello", protocol: IROH_REMOTE_ALPN, workspace: payload.workspace, workspaceDiscovery: { purpose: "list_sessions" }, ...hello })}\n`,
								"utf8",
							),
						),
					);
					const line = await readIrohJsonlLine(stream.recv, Buffer.alloc(0), { maxLineBytes: 1024 * 1024 });
					if (line.line === undefined) throw new Error("the stream ended before its handshake");
					return JSON.parse(line.line) as Record<string, unknown>;
				} finally {
					connection.close(0n, Array.from(Buffer.from("done", "utf8")));
					await connection.closed().catch(() => undefined);
				}
			};

			expect(await open({ secret: payload.secret, clientLabel: "free phone" })).toMatchObject({ success: true });
			expect(broker.exchanges.get(PAIRING_CLAIM)).toBeGreaterThanOrEqual(2);
			expect(harness.services.state.state.settings.relayCredentialClaim).toBeUndefined();
			// A paired phone reconnects the same way, without the secret.
			expect(await open({})).toMatchObject({ success: true });
			expect((await harness.status()).relayCredential).toEqual({ state: "unpaired" });
		}, 60_000);

		it("dials no relay from an endpoint bound without relays until a credential's install adds one", async () => {
			const iroh = loadIrohModule().iroh;
			if (!iroh) throw new Error("native iroh unavailable");
			// A stand-in relay that refuses every connection, counting the attempts.
			let dials = 0;
			const relay = createServer((_request, response) => {
				response.writeHead(503);
				response.end();
			});
			relay.on("connection", () => {
				dials++;
			});
			await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
			cleanups.push(
				() =>
					new Promise<void>((resolve) => {
						relay.closeAllConnections();
						relay.close(() => resolve());
					}),
			);
			const address = relay.address();
			if (!address || typeof address === "string") throw new Error("the stand-in relay did not listen");
			const url = `http://127.0.0.1:${address.port}`;
			const bind = async (mode: unknown) => {
				const builder = iroh.Endpoint.builder();
				iroh.presetN0DisableRelay(builder);
				builder.relayMode(mode);
				const endpoint = await builder.bind();
				cleanups.push(() => endpoint.close());
				return endpoint;
			};

			// The old binding: a relay listed at bind is dialed at once, credential or not.
			const listed = await bind(iroh.RelayMode.customFromUrls([url]));
			await vi.waitFor(() => expect(dials).toBeGreaterThan(0), { timeout: 10_000 });
			await listed.close();
			const afterListed = dials;

			// The managed binding without a credential dials nothing...
			const managed = await bind(iroh.RelayMode.custom(iroh.RelayMap.empty()));
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			expect(dials).toBe(afterListed);
			// ...until installing a credential adds the relay.
			await managed.reconnectRelay?.({ url, authToken: "credential.payload.signature" });
			await vi.waitFor(() => expect(dials).toBeGreaterThan(afterListed), { timeout: 10_000 });
		}, 30_000);
	},
);

describe("regression #1292: a relay claim the broker refuses as revoked", () => {
	it("marks relay access revoked at once and tells the phone what to do at the computer", async () => {
		let pairing = false;
		const broker = mockBroker({
			claims: [PAIRING_CLAIM, jsonResponse({ error: "refresh_token_invalid" }, 401)],
			exchange: () => (pairing ? approved(PHONE) : pending()),
		});
		const { harness, pairingTicket, pair, conversation } = await start();
		const { payload } = await pairingTicket();
		await vi.waitFor(() => expect(broker.exchanges.get(PAIRING_CLAIM)).toBe(1));
		pairing = true;
		expect(await pair(PHONE, payload)).toMatchObject({ success: true, clientNodeId: PHONE });
		await vi.waitFor(async () => expect((await harness.status()).relayCredential?.state).toBe("active"), {
			timeout: 15_000,
		});

		// The broker has revoked the computer's grant. Its token has not expired, so no refresh has said so yet.
		const phone = await conversation(PHONE);
		const rejected = {
			type: "rejected",
			reason: {
				code: "unavailable",
				message:
					"This computer's relay access was reset. On your computer, enter /remote and pair this phone again.",
			},
		};
		expect(await phone.intent("request_relay_access", {})).toMatchObject(rejected);
		expect((await harness.status()).relayCredential?.state).toBe("revoked");

		// The broker is not asked again: the credential can neither create a claim nor refresh.
		expect(await phone.intent("request_relay_access", {})).toMatchObject(rejected);
		const direct = await pairingTicket();
		expect(direct.payload.relayCredentialClaim).toBeUndefined();
		expect(direct.relayAccessUnavailable).toBe(
			"The credential service revoked this computer's relay access. Run `volt remote credential revoke`, then pair a phone again.",
		);
		expect(broker.created).toBe(2);
	}, 30_000);
});
