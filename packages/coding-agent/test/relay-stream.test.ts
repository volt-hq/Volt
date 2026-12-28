import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { duplexPair, PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createIrohRemotePresetAccess } from "../src/core/remote/iroh/access-grant.ts";
import { createDaemonProof, createHelloProof, type PhoneRelayPreamble } from "../src/daemon/control-protocol.ts";
import { type ControlServer, startControlServer } from "../src/daemon/control-server.ts";
import {
	adaptRelaySocketToIrohStream,
	RELAY_SOCKET_BUFFER_BYTES,
	RELAY_TOKEN_TTL_MS,
	type RelayOutcome,
	type RelayPendingRejection,
	RelayRegistry,
} from "../src/daemon/relay-stream.ts";
import { connectRawRelayClient, FakePhoneIrohStream } from "./relay-doubles.ts";
import { createTestSocketEndpoint } from "./socket-test-helpers.ts";

interface RelayHarness {
	socketPath: string;
	registry: RelayRegistry;
	server: ControlServer;
}

const cleanups: Array<() => Promise<void> | void> = [];

async function startRelayHarness(): Promise<RelayHarness> {
	const endpoint = createTestSocketEndpoint("volt-relay");
	const registry = new RelayRegistry();
	let server: ControlServer;
	try {
		server = await startControlServer({
			socketPath: endpoint.socketPath,
			version: "0.0.0-test",
			handlers: {
				onRequest: () => {},
				relayAdmission: {
					admitRelay: (hello, binding, socket, bufferedRemainder) =>
						registry.admit(hello.relayId, hello.relayProof, binding, socket, bufferedRemainder),
				},
			},
		});
	} catch (error) {
		endpoint.cleanup();
		throw error;
	}
	cleanups.push(async () => {
		// server.close() waits for open sockets; active relay owners hold theirs.
		await Promise.all(
			registry.all().map((relay) => relay.close("host_shutdown", { pendingMessage: "daemon shutting down" })),
		);
		await server.close();
		endpoint.cleanup();
	});
	return { socketPath: endpoint.socketPath, registry, server };
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
	vi.useRealTimers();
});

const RELAY_AUTHORIZATION = {
	clientNodeId: "n-phone-a",
	workspaceName: "ws",
	workspacePath: "/tmp/ws",
	workspaceNames: ["ws", "beta"],
	workspaces: [
		{ name: "ws", status: "available" as const },
		{ name: "beta", status: "available" as const },
		{ name: "offline", status: "missing" as const },
	],
	allowedTools: "read",
	rpcGrant: createIrohRemotePresetAccess("full").rpcGrant,
};

const HANDSHAKE_VERBATIM: PhoneRelayPreamble["handshake"] = {
	hello: {
		type: "volt_iroh_hello",
		protocol: "volt/1",
		workspace: "ws",
		clientLabel: "phône 📱",
		mode: "conversation",
		conversation: { target: "session", sessionId: "s-1" },
	},
	response: {
		type: "volt_iroh_handshake",
		success: true,
		workspace: "ws",
		clientNodeId: "n-phone-a",
		child: "volt",
		features: ["multi_streams.v1", "conversation_streams.v1"],
	},
	initialInput: [104, 105, 10],
};

function mintTestRelay(
	registry: RelayRegistry,
	phone: FakePhoneIrohStream,
	onSettled: (outcome: RelayOutcome) => Promise<void> | void,
	now?: number,
	rejectPending: (rejection: RelayPendingRejection) => Promise<void> | void = () => {},
	observePhysicalTask?: (task: Promise<unknown>) => void,
) {
	return registry.mint({
		workspaceName: "ws",
		sessionId: "s-1",
		clientNodeId: "n-phone-a",
		connectionId: "conn-1",
		streamId: "st-1",
		stream: phone,
		preamble: {
			kind: "phone",
			handshake: HANDSHAKE_VERBATIM,
			authorization: RELAY_AUTHORIZATION,
			hostNodeId: "n-host-1",
			relayMode: "development",
			connectionId: "conn-1",
			streamId: "st-1",
			resolvedTarget: {
				sessionId: "s-1",
				selection: "resumed",
				requestedSessionId: "s-1",
				workspaceName: "ws",
				workspacePath: "/tmp/ws",
			},
		},
		...(now === undefined ? {} : { now }),
		rejectPending,
		onSettled,
		...(observePhysicalTask === undefined ? {} : { observePhysicalTask }),
	});
}

function createDeferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
	let resolve = (_value: T): void => {};
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

describe("relay framing (§12.2.3)", () => {
	it("acks the relay hello then writes the preamble exactly: verbatim handshake plus authorization subset", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const settle = vi.fn();
		const relay = mintTestRelay(registry, phone, settle);

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));

		// The ack proves the offer's token on the connection, over the hello's nonce.
		const { binding, proof } = client.proven();
		expect(client.messages[0]).toEqual({
			type: "hello_ack",
			ok: true,
			daemonProof: createDaemonProof("relay", relay.relayToken, binding, proof),
		});
		expect(client.messages[1]).toEqual({
			type: "relay_preamble",
			kind: "phone",
			relayId: relay.relayId,
			handshake: HANDSHAKE_VERBATIM,
			authorization: RELAY_AUTHORIZATION,
			hostNodeId: "n-host-1",
			relayMode: "development",
			connectionId: "conn-1",
			streamId: "st-1",
			resolvedTarget: {
				sessionId: "s-1",
				selection: "resumed",
				requestedSessionId: "s-1",
				workspaceName: "ws",
				workspacePath: "/tmp/ws",
			},
		});
		expect(relay.phase).toBe("active");
		expect(registry.get(relay.relayId)).toBe(relay);
		expect(registry.activeCount()).toBe(1);
		expect(registry.forConversation("n-phone-a", "ws", "s-1", "active")[0]).toBe(relay);
		expect(relay).toMatchObject({
			connectionId: "conn-1",
			streamId: "st-1",
		});
		expect(settle).not.toHaveBeenCalled();
	});

	it("pumps raw binary bytes transparently in both directions, including bytes buffered with the hello", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const settle = vi.fn();
		const relay = mintTestRelay(registry, phone, settle);

		// Random binary (contains 0x0a newlines with near-certainty at this size);
		// the relay must never re-frame or reinterpret it.
		const trailing = randomBytes(1024);
		// Written with the hello, in the same chunk: the server must hand it to the
		// pump as bufferedRemainder, not decode it.
		const client = connectRawRelayClient(socketPath, {
			relayId: relay.relayId,
			relayToken: relay.relayToken,
			trailing,
		});
		await vi.waitFor(() => expect(phone.receivedBytes().equals(trailing)).toBe(true));

		// TUI -> phone: chunk sizes straddle the 64 KiB relay read limit.
		const toPhone = [randomBytes(3), randomBytes(70_000), randomBytes(257)];
		for (const chunk of toPhone) {
			client.socket.write(chunk);
		}
		const expectedPhoneBytes = Buffer.concat([trailing, ...toPhone]);
		await vi.waitFor(() => expect(phone.receivedBytes().equals(expectedPhoneBytes)).toBe(true));

		// Phone -> TUI.
		const toTui = [randomBytes(129_537), randomBytes(1), randomBytes(4096)];
		for (const chunk of toTui) {
			phone.sendBytes(chunk);
		}
		const expectedTuiBytes = Buffer.concat(toTui);
		await vi.waitFor(() => expect(client.rawReceived().equals(expectedTuiBytes)).toBe(true));

		expect(settle).not.toHaveBeenCalled();
		expect(phone.finished).toBe(false);
	});

	it("propagates a worker-side close to the phone's send side", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const settle = vi.fn();
		const relay = mintTestRelay(registry, phone, settle);

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));

		client.socket.end();
		await vi.waitFor(() => {
			expect(phone.finished).toBe(true);
			expect(settle).toHaveBeenCalledTimes(1);
		});
		expect(registry.activeCount()).toBe(0);
	});

	it("fences on worker EOF while the ordered raw write tail owns FIN and stop settlement", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const writeGate = createDeferred<void>();
		const readGate = createDeferred<Buffer | undefined>();
		const stopGate = createDeferred<void>();
		const observerGate = createDeferred<void>();
		const writtenChunks: Buffer[] = [];
		const finish = vi.fn(async () => {});
		const reset = vi.fn(async () => {});
		const stop = vi.fn(() => stopGate.promise);
		phone.send.writeAll = vi.fn((bytes: Array<number>) => {
			writtenChunks.push(Buffer.from(bytes));
			return writeGate.promise;
		});
		phone.send.finish = finish;
		phone.send.reset = reset;
		phone.recv.read = vi.fn(() => readGate.promise);
		phone.recv.stop = stop;
		const onSettled = vi.fn(() => observerGate.promise);
		const relay = mintTestRelay(registry, phone, onSettled);
		let didSettle = false;
		void relay.settled.then(() => {
			didSettle = true;
		});

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));
		const tail = Buffer.from("tail admitted before EOF", "utf8");
		client.socket.write(tail);
		await vi.waitFor(() => expect(phone.send.writeAll).toHaveBeenCalledTimes(1));

		client.socket.end();
		await vi.waitFor(() => expect(relay.phase).toBe("closed"));
		// Lookup and application ownership are fenced synchronously. The observer
		// is the application barrier; raw write/FIN/read/stop settlement is separate.
		expect(registry.get(relay.relayId)).toBeUndefined();
		expect(finish).not.toHaveBeenCalled();
		expect(reset).not.toHaveBeenCalled();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(onSettled).toHaveBeenCalledTimes(1);
		expect(didSettle).toBe(false);

		writeGate.resolve(undefined);
		await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
		expect(Buffer.concat(writtenChunks)).toEqual(tail);
		expect(reset).not.toHaveBeenCalled();
		// FIN starts only after the admitted raw write completes, while the raw read
		// and stop promises may remain pending under bounded daemon disposal.
		expect(onSettled).toHaveBeenCalledTimes(1);
		observerGate.resolve(undefined);
		expect(await relay.settled).toMatchObject({ reason: "worker_disconnected", bytesUp: tail.length, bytesDown: 0 });
		expect(didSettle).toBe(true);

		readGate.resolve(Buffer.from("phone bytes returned after fence", "utf8"));
		await Promise.resolve();
		stopGate.resolve(undefined);
		await Promise.resolve();
		expect(client.rawReceived()).toEqual(Buffer.alloc(0));
		expect(finish).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("delivers what the worker wrote before a phone frame finds its socket closed", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const writeGate = createDeferred<void>();
		const writtenChunks: Buffer[] = [];
		let bytesBeforeFin: Buffer | undefined;
		const finish = vi.fn(async () => {
			bytesBeforeFin = Buffer.concat(writtenChunks);
		});
		const reset = vi.fn(async () => {});
		phone.send.writeAll = vi.fn((bytes: Array<number>) => {
			writtenChunks.push(Buffer.from(bytes));
			return writeGate.promise;
		});
		phone.send.finish = finish;
		phone.send.reset = reset;
		const relay = mintTestRelay(registry, phone, vi.fn());

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));
		// The worker answers; the answer is admitted and still on its way to the phone.
		const answer = Buffer.from(`${JSON.stringify({ type: "accepted", intentId: "i-1" })}\n`, "utf8");
		client.socket.write(answer);
		await vi.waitFor(() => expect(phone.send.writeAll).toHaveBeenCalledTimes(1));
		// Its last frame waits unread behind the answer as the worker closes the relay.
		const fatal = `${JSON.stringify({ type: "fatal", code: "workspace_unregistered" })}\n`;
		await new Promise<void>((resolve) => client.socket.end(fatal, resolve));
		client.socket.destroy();
		await client.closed;

		// A frame the phone pipelined after the intent cannot reach the closed worker.
		phone.sendLine({ type: "query", queryId: "pipelined", query: "sessions" });
		await vi.waitFor(() => expect(relay.phase).toBe("closed"));
		expect(reset).not.toHaveBeenCalled();
		writeGate.resolve(undefined);
		await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
		// The last frame, read by the paused socket before the write failed, reaches the phone before FIN.
		const lastBytes = Buffer.concat([answer, Buffer.from(fatal, "utf8")]);
		expect(bytesBeforeFin).toEqual(lastBytes);
		expect(Buffer.concat(writtenChunks)).toEqual(lastBytes);
		expect(reset).not.toHaveBeenCalled();
		expect(await relay.settled).toMatchObject({ reason: "error", bytesUp: lastBytes.length });
	});

	it("propagates phone EOF to the worker and settles phone_disconnected with byte counts", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const settle = vi.fn();
		const relay = mintTestRelay(registry, phone, settle);

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));

		const up = randomBytes(2048); // TUI -> phone
		const down = randomBytes(512); // phone -> TUI
		client.socket.write(up);
		phone.sendBytes(down);
		await vi.waitFor(() => {
			expect(phone.receivedBytes().equals(up)).toBe(true);
			expect(client.rawReceived().equals(down)).toBe(true);
		});

		phone.end();
		await vi.waitFor(() => {
			expect(client.ended()).toBe(true);
			expect(settle).toHaveBeenCalledTimes(1);
		});
		const outcome = settle.mock.calls[0]?.[0] as RelayOutcome;
		expect(outcome.reason).toBe("phone_disconnected");
		expect(outcome.bytesUp).toBe(up.length);
		expect(outcome.bytesDown).toBe(down.length);
		expect(registry.activeCount()).toBe(0);
	});

	it("rejects reused, wrong, expired, and unknown tokens with bad_relay_token", async () => {
		const { socketPath, registry } = await startRelayHarness();

		// Single-use: a second redemption of an admitted relay is rejected.
		const phoneA = new FakePhoneIrohStream();
		const relayA = mintTestRelay(registry, phoneA, vi.fn());
		const clientA = connectRawRelayClient(socketPath, relayA);
		await vi.waitFor(() => expect(clientA.messages).toHaveLength(2));
		const reuse = connectRawRelayClient(socketPath, relayA);
		await reuse.closed;
		expect(reuse.messages).toEqual([{ type: "hello_ack", ok: false, error: "bad_relay_token" }]);

		// A wrong token is rejected without consuming the offer.
		const phoneB = new FakePhoneIrohStream();
		const relayB = mintTestRelay(registry, phoneB, vi.fn());
		const wrongToken = connectRawRelayClient(socketPath, {
			relayId: relayB.relayId,
			relayToken: "not-the-token",
		});
		await wrongToken.closed;
		expect(wrongToken.messages).toEqual([{ type: "hello_ack", ok: false, error: "bad_relay_token" }]);
		const retryB = connectRawRelayClient(socketPath, relayB);
		await vi.waitFor(() => expect(retryB.messages).toHaveLength(2));
		expect(retryB.messages[0]).toMatchObject({ type: "hello_ack", ok: true });

		// Expired token.
		const phoneC = new FakePhoneIrohStream();
		const relayC = mintTestRelay(registry, phoneC, vi.fn(), Date.now() - RELAY_TOKEN_TTL_MS - 1);
		const expired = connectRawRelayClient(socketPath, relayC);
		await expired.closed;
		expect(expired.messages).toEqual([{ type: "hello_ack", ok: false, error: "bad_relay_token" }]);

		// Unknown relayId.
		const unknown = connectRawRelayClient(socketPath, { relayId: "rl-nope", relayToken: "nope" });
		await unknown.closed;
		expect(unknown.messages).toEqual([{ type: "hello_ack", ok: false, error: "bad_relay_token" }]);
	});

	it("owns offer expiry and settles the expiry-vs-redemption race exactly once", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
		const registry = new RelayRegistry();
		const rejectPending = vi.fn(async () => {});
		const onSettled = vi.fn();
		const relay = mintTestRelay(registry, new FakePhoneIrohStream(), onSettled, undefined, rejectPending);

		expect(relay.phase).toBe("offered");
		expect(registry.get(relay.relayId)).toBe(relay);
		await vi.advanceTimersByTimeAsync(RELAY_TOKEN_TTL_MS);

		expect(relay.phase).toBe("closed");
		expect(registry.get(relay.relayId)).toBeUndefined();
		// Expiry synchronously removed the owner from the token index, so a
		// same-tick redemption cannot promote it while rejection I/O settles.
		const binding = { challenge: "C".repeat(43), socketPath: "/tmp/voltd-test.sock" };
		expect(
			registry.admit(
				relay.relayId,
				createHelloProof("relay", relay.relayToken, binding),
				binding,
				{} as never,
				Buffer.alloc(0),
			),
		).toBe(false);
		expect(await relay.settled).toEqual({ reason: "error", bytesUp: 0, bytesDown: 0, durationMs: 0 });
		expect(rejectPending).toHaveBeenCalledTimes(1);
		expect(rejectPending).toHaveBeenCalledWith({
			message: "relay offer expired; retry",
			outcome: "duplicate_conversation_connection",
			retryAfterMs: 1000,
		});
		expect(onSettled).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(RELAY_TOKEN_TTL_MS);
		await relay.close("host_shutdown", { pendingMessage: "daemon shutting down" });
		expect(rejectPending).toHaveBeenCalledTimes(1);
		expect(onSettled).toHaveBeenCalledTimes(1);
	});

	it("fences and settles an offered owner exactly once", async () => {
		const registry = new RelayRegistry();
		const phone = new FakePhoneIrohStream();
		let finishPendingRejection: () => void = () => {};
		const pendingRejection = new Promise<void>((resolve) => {
			finishPendingRejection = resolve;
		});
		const rejectPending = vi.fn(() => pendingRejection);
		const onSettled = vi.fn();
		const relay = mintTestRelay(registry, phone, onSettled, undefined, rejectPending);

		expect(registry.forConversation("n-phone-a", "ws", "s-1", "offered")).toEqual([relay]);
		const firstClose = relay.close("workspace_unregistered", { pendingMessage: "workspace unregistered" });
		const duplicateClose = relay.close("host_shutdown", { pendingMessage: "daemon shutting down" });

		// Closing fences lookup and redemption synchronously, before rejection I/O.
		expect(firstClose).toBe(duplicateClose);
		expect(relay.phase).toBe("closed");
		expect(registry.get(relay.relayId)).toBeUndefined();
		expect(registry.forConversation("n-phone-a", "ws", "s-1")).toHaveLength(0);
		await vi.waitFor(() => expect(rejectPending).toHaveBeenCalledTimes(1));
		expect(await relay.settled).toEqual({
			reason: "workspace_unregistered",
			bytesUp: 0,
			bytesDown: 0,
			durationMs: 0,
		});
		expect(rejectPending).toHaveBeenCalledWith({ message: "workspace unregistered" });
		expect(onSettled).toHaveBeenCalledTimes(1);
		finishPendingRejection();
		await pendingRejection;
	});

	it("does not admit a revoked pending offer containing a buffered prompt", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const relay = mintTestRelay(registry, phone, vi.fn());
		const bufferedPrompt = Buffer.from(
			`${JSON.stringify({ type: "prompt", intentId: "client-p1", expectedOrdinal: 0, input: { message: "do not run" } })}\n`,
		);
		const preamble = relay.preamble;
		if (preamble.kind !== "phone") throw new Error("A phone's relay has a phone's preamble");
		(preamble.handshake as { initialInput: number[] }).initialInput = Array.from(bufferedPrompt);

		// Revocation uses this same synchronous owner close before acknowledging
		// the control request. The stale token must never expose initialInput.
		void relay.close("error", { pendingMessage: "client revoked; re-pair required" });
		expect(registry.get(relay.relayId)).toBeUndefined();
		const client = connectRawRelayClient(socketPath, relay);
		await client.closed;

		expect(client.messages).toEqual([{ type: "hello_ack", ok: false, error: "bad_relay_token" }]);
		expect(client.rawReceived()).toEqual(Buffer.alloc(0));
		expect(registry.activeCount()).toBe(0);
	});

	it("settles with worker_disconnected when the worker destroys the relay socket", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const settle = vi.fn();
		const relay = mintTestRelay(registry, phone, settle);
		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2)); // ack + preamble

		client.socket.destroy();
		await vi.waitFor(() => expect(settle).toHaveBeenCalled());
		const outcome = settle.mock.calls[0]?.[0] as RelayOutcome;
		expect(outcome.reason).toBe("worker_disconnected");
	});

	it("keeps one owner through redemption and settles competing active closes once", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const onSettled = vi.fn();
		const relay = mintTestRelay(registry, phone, onSettled);
		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(relay.phase).toBe("active"));

		expect(registry.get(relay.relayId)).toBe(relay);
		const firstClose = relay.close("host_shutdown");
		client.socket.destroy();
		phone.end();
		const duplicateClose = relay.close("error", { error: "late close" });

		expect(firstClose).toBe(duplicateClose);
		expect(await relay.settled).toMatchObject({ reason: "host_shutdown" });
		expect(relay.phase).toBe("closed");
		expect(registry.get(relay.relayId)).toBeUndefined();
		expect(onSettled).toHaveBeenCalledTimes(1);
	});

	it("settles a redeemed abortive close while stalled raw reset/stop remain physically owned", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const writeGate = createDeferred<void>();
		const readGate = createDeferred<undefined>();
		const resetGate = createDeferred<void>();
		const stopGate = createDeferred<void>();
		const observerGate = createDeferred<void>();
		const physicalTasks: Promise<unknown>[] = [];
		let resetSettled = false;
		let stopSettled = false;
		void resetGate.promise.then(() => {
			resetSettled = true;
		});
		void stopGate.promise.then(() => {
			stopSettled = true;
		});
		const finish = vi.fn(async () => {});
		const reset = vi.fn(() => {
			writeGate.resolve(undefined);
			return resetGate.promise;
		});
		const stop = vi.fn(() => {
			readGate.resolve(undefined);
			return stopGate.promise;
		});
		phone.send.writeAll = vi.fn(() => writeGate.promise);
		phone.send.finish = finish;
		phone.send.reset = reset;
		phone.recv.read = vi.fn(() => readGate.promise);
		phone.recv.stop = stop;
		const onSettled = vi.fn(() => observerGate.promise);
		const relay = mintTestRelay(registry, phone, onSettled, undefined, undefined, (task) => {
			physicalTasks.push(task);
		});
		let didSettle = false;
		void relay.settled.then(() => {
			didSettle = true;
		});

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));
		client.socket.write("in-flight");
		await vi.waitFor(() => expect(phone.send.writeAll).toHaveBeenCalledTimes(1));

		const firstClose = relay.close("host_shutdown");
		const duplicateClose = relay.close("error", { error: "late error" });
		client.socket.destroy();
		expect(firstClose).toBe(duplicateClose);
		expect(relay.phase).toBe("closed");
		expect(registry.get(relay.relayId)).toBeUndefined();
		expect(reset).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(finish).not.toHaveBeenCalled();
		await vi.waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
		expect(didSettle).toBe(false);
		observerGate.resolve(undefined);
		expect(await relay.settled).toMatchObject({ reason: "host_shutdown", bytesUp: 9 });
		expect(didSettle).toBe(true);
		// Native terminal receipts are still pending and externally owned after the
		// relay's application/onSettled barrier has completed.
		expect(physicalTasks.length).toBeGreaterThan(0);
		expect({ resetSettled, stopSettled }).toEqual({ resetSettled: false, stopSettled: false });
		resetGate.resolve(undefined);
		stopGate.resolve(undefined);
		await Promise.resolve();
		expect({ resetSettled, stopSettled }).toEqual({ resetSettled: true, stopSettled: true });
		expect(reset).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(onSettled).toHaveBeenCalledTimes(1);
	});

	it("pauses the worker socket while a phone write is in flight (backpressure)", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		// Gate writeAll so a second chunk can only be pulled once the first write
		// completes; without backpressure the pump reads ahead unboundedly.
		const writeGates: Array<() => void> = [];
		const writtenChunks: Buffer[] = [];
		phone.send.writeAll = (bytes: Array<number>) => {
			writtenChunks.push(Buffer.from(bytes));
			return new Promise<void>((resolve) => {
				writeGates.push(resolve);
			});
		};
		const relay = mintTestRelay(registry, phone, vi.fn());
		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2)); // ack + preamble

		client.socket.write("first");
		await vi.waitFor(() => expect(writtenChunks).toHaveLength(1));
		client.socket.write("second");
		// The daemon-side socket is paused while "first" is in flight; "second"
		// must stay buffered in the socket, not in the write queue.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(writtenChunks).toHaveLength(1);

		writeGates.shift()?.();
		await vi.waitFor(() => expect(writtenChunks).toHaveLength(2));
		expect(Buffer.concat(writtenChunks).toString("utf8")).toBe("firstsecond");
		for (const gate of writeGates.splice(0)) {
			gate();
		}
	});
});

describe("relay worker exit (D19)", () => {
	it("delivers the last frame a worker wrote before its exit reached the daemon, then finishes the phone's stream", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const writeGate = createDeferred<void>();
		const writtenChunks: Buffer[] = [];
		let bytesBeforeFin: Buffer | undefined;
		const finish = vi.fn(async () => {
			bytesBeforeFin = Buffer.concat(writtenChunks);
		});
		const reset = vi.fn(async () => {});
		phone.send.writeAll = vi.fn((bytes: Array<number>) => {
			writtenChunks.push(Buffer.from(bytes));
			return writeGate.promise;
		});
		phone.send.finish = finish;
		phone.send.reset = reset;
		const relay = mintTestRelay(registry, phone, vi.fn());

		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));
		// A frame still on its way to the phone holds the daemon's reads of the worker socket.
		const live = Buffer.from(`${JSON.stringify({ type: "live" })}\n`, "utf8");
		client.socket.write(live);
		await vi.waitFor(() => expect(phone.send.writeAll).toHaveBeenCalledTimes(1));
		// The worker writes its last frame and exits: its socket closes with that frame unread.
		const fatal = Buffer.from(`${JSON.stringify({ type: "fatal", code: "workspace_unregistered" })}\n`, "utf8");
		await new Promise<void>((resolve) => client.socket.end(fatal, resolve));
		client.socket.destroy();
		await client.closed;

		// The exit reaches the daemon first.
		const settled = relay.workerExited();
		writeGate.resolve(undefined);
		await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
		const lastBytes = Buffer.concat([live, fatal]);
		expect(bytesBeforeFin).toEqual(lastBytes);
		expect(reset).not.toHaveBeenCalled();
		expect(await settled).toMatchObject({ reason: "worker_exited", bytesUp: lastBytes.length });
		expect(registry.get(relay.relayId)).toBeUndefined();
	});

	it("resets the phone's stream when the worker's socket outlives its exit by the grace", async () => {
		const { socketPath, registry } = await startRelayHarness();
		const phone = new FakePhoneIrohStream();
		const finish = vi.fn(async () => {});
		const reset = vi.fn(async () => {});
		phone.send.finish = finish;
		phone.send.reset = reset;
		const relay = mintTestRelay(registry, phone, vi.fn());
		const client = connectRawRelayClient(socketPath, relay);
		await vi.waitFor(() => expect(client.messages).toHaveLength(2));

		// Something the exited worker started still holds its socket open.
		expect(await relay.workerExited({}, 50)).toMatchObject({ reason: "worker_exited" });
		expect(reset).toHaveBeenCalledTimes(1);
		expect(finish).not.toHaveBeenCalled();
		await client.closed;
	});

	it("closes an offer the worker never redeemed at once", async () => {
		const registry = new RelayRegistry();
		const rejectPending = vi.fn(async () => {});
		const relay = mintTestRelay(registry, new FakePhoneIrohStream(), vi.fn(), undefined, rejectPending);

		const settled = relay.workerExited({
			pendingMessage: "conversation host exited; retry",
			outcome: "duplicate_conversation_connection",
			retryAfterMs: 1000,
		});
		expect(relay.phase).toBe("closed");
		expect(await settled).toEqual({ reason: "worker_exited", bytesUp: 0, bytesDown: 0, durationMs: 0 });
		expect(rejectPending).toHaveBeenCalledWith({
			message: "conversation host exited; retry",
			outcome: "duplicate_conversation_connection",
			retryAfterMs: 1000,
		});
	});
});

describe("graceful local relay closure", () => {
	const move = Buffer.from(
		'{"type":"accepted","intentId":"switch","conversation":"s-2"}\n' +
			'{"type":"ended","subscriptionId":"old","reason":"moved","target":"s-2"}\n',
	);

	async function pendingMove() {
		const { registry, socketPath } = await startRelayHarness();
		const [socket, terminal] = duplexPair({ allowHalfOpen: true, autoDestroy: false, writableHighWaterMark: 1 });
		cleanups.push(() => {
			socket.destroy();
			terminal.destroy();
		});
		const received: Buffer[] = [];
		terminal.on("data", (chunk: Buffer) => received.push(chunk));
		const stream = adaptRelaySocketToIrohStream(socket);
		const admitted = Promise.withResolvers<void>();
		const write = stream.send.writeAll;
		stream.send.writeAll = (bytes) => {
			admitted.resolve();
			return write(bytes);
		};
		const onSettled = vi.fn();
		const physical: Promise<unknown>[] = [];
		const relay = registry.mint({
			workspaceName: "ws",
			sessionId: "s-1",
			clientNodeId: "tui",
			connectionId: "conn-1",
			streamId: "st-1",
			stream,
			preamble: { kind: "local", sessionId: "s-1", clientKey: "terminal" },
			rejectPending: () => stream.close(),
			onSettled,
			observePhysicalTask: (task) => physical.push(task),
		});
		// Hold the admitted bytes in the real DuplexWriteGate until after worker EOF.
		socket.cork();
		const worker = connectRawRelayClient(socketPath, {
			relayId: relay.relayId,
			relayToken: relay.relayToken,
			trailing: move,
		});
		await admitted.promise;
		const reading = stream.recv.read(64);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		worker.socket.end();
		expect(await relay.settled).toMatchObject({ reason: "worker_disconnected", bytesUp: move.length, bytesDown: 0 });
		expect(registry.get(relay.relayId)).toBeUndefined();
		expect(onSettled).toHaveBeenCalledTimes(1);
		expect(socket.destroyed).toBe(false);
		expect(await reading).toBeUndefined();
		expect(socket.writableEnded).toBe(false);
		return { relay, socket, terminal, received, stream, onSettled, physical, worker };
	}

	it("fences input at worker EOF but sends the admitted move before FIN and waits for peer EOF", async () => {
		const { relay, socket, terminal, received, stream, onSettled, physical, worker } = await pendingMove();
		await relay.close("host_shutdown");
		terminal.write("late search\n");
		expect(await stream.recv.read(64)).toBeUndefined();
		const fin = once(terminal, "end");
		socket.uncork();
		await fin;
		expect(Buffer.concat(received)).toEqual(move);
		expect(socket.destroyed).toBe(false);
		terminal.end();
		await Promise.all([worker.closed, stream.closed, ...physical]);
		expect(socket.destroyed).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		expect(worker.rawReceived()).toEqual(Buffer.alloc(0));
		expect(onSettled).toHaveBeenCalledTimes(1);
	});

	it.each(["peer stays open", "output stalls"])("bounds retirement when %s", async (condition) => {
		const { socket, terminal, stream, physical, onSettled } = await pendingMove();
		await vi.advanceTimersByTimeAsync(1_000);
		if (condition === "peer stays open") {
			const fin = once(terminal, "end");
			socket.uncork();
			await fin;
		}
		await vi.advanceTimersByTimeAsync(999);
		terminal.write("still typing\n");
		expect(socket.destroyed).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(socket.destroyed).toBe(true);
		await stream.closed;
		await Promise.allSettled(physical);
		expect(onSettled).toHaveBeenCalledTimes(1);
	});
});

describe("relay socket adapter", () => {
	it("discards buffered local input and drains through peer EOF even when paused at the bound", async () => {
		const [socket, terminal] = duplexPair({ allowHalfOpen: true });
		const stream = adaptRelaySocketToIrohStream(socket);
		const paused = once(socket, "pause");
		terminal.write(Buffer.alloc(RELAY_SOCKET_BUFFER_BYTES));
		await paused;
		const retired = stream.retireLocal();
		expect(await stream.recv.read(64)).toBeUndefined();
		terminal.end("late\n");
		terminal.resume();
		await stream.send.finish?.();
		await retired;
		expect(socket.readableEnded).toBe(true);
		expect(await stream.recv.read(64)).toBeUndefined();
	});

	it("stops reading its socket while a megabyte waits unread, and reads again as it is consumed", async () => {
		const socket = new PassThrough();
		const stream = adaptRelaySocketToIrohStream(socket);
		socket.write(Buffer.alloc(RELAY_SOCKET_BUFFER_BYTES, 1));
		socket.write(Buffer.alloc(16, 2));
		await new Promise((resolve) => setImmediate(resolve));
		expect(socket.isPaused()).toBe(true);
		let read = 0;
		while (read < RELAY_SOCKET_BUFFER_BYTES + 16) {
			const chunk = await stream.recv.read(64 * 1024);
			if (!chunk) throw new Error("The stream ended early");
			read += chunk.length;
		}
		expect(socket.isPaused()).toBe(false);
		stream.close();
	});
});
