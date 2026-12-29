/** #2007: a picker query can still go out while the old worker is sending the move. */
import { once } from "node:events";
import { duplexPair } from "node:stream";
import type { ClientFrame, HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectThrough } from "../../../src/client/conversation-connector.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { ProtocolConnection } from "../../../src/core/protocol/server/connection.ts";
import { createJsonlStreamRpcTransport } from "../../../src/core/protocol/transport/transport.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { WorkerDaemonClient } from "../../../src/daemon/worker/daemon-client.ts";
import { serveLocalRelay } from "../../../src/daemon/worker/serve-local.ts";
import { TuiSessions } from "../../../src/modes/interactive/client/session-commands.ts";
import { TuiStore } from "../../../src/modes/interactive/client/tui-store.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { createDaemonHarness } from "../daemon-harness.ts";
import { createHostHarness } from "../host-harness.ts";

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

describe("local conversation moves", () => {
	it.each(["continuous queries", "a late picker search"])("delivers 60 switches with %s", async (traffic) => {
		const harness = await createDaemonHarness();
		cleanups.push(() => harness.dispose());
		vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.agentDir);
		const first = await harness.createSession();
		const second = await harness.createSession();
		const cwd = harness.workspacePath;
		const connector = new DaemonConnector({
			agentDir: harness.agentDir,
			startup: { target: { kind: "session", sessionId: first.sessionId, sessionDir: first.sessionDirectory }, cwd },
			spawn: { env: {}, config: {}, cwd, persist: true, session: {} },
			daemon: {
				ensure: async () => ({ ...(await probeDaemon(harness.agentDir)), spawned: false }),
				probe: (dir) => probeDaemon(dir),
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		cleanups.push(() => connector.dispose());
		const relays = vi.spyOn(WorkerDaemonClient.prototype, "openRelay");
		const store = new TuiStore();
		const sessions = new TuiSessions(store);
		const connections: ClientFrame[][] = [];
		const frames: HostFrame[] = [];
		const unexpected = vi.fn();
		const client = await connectThrough(connector, {
			onClient: (client) => {
				store.attach(client);
				client.onChange((change) => {
					if (change?.type === "disconnected") unexpected(change);
				});
			},
			onOpened: ({ transport }) => {
				const writes: ClientFrame[] = [];
				connections.push(writes);
				const write = transport.write;
				transport.write = (frame) => {
					writes.push(frame as ClientFrame);
					return write(frame);
				};
			},
			onFrame: (frame) => {
				if (frame.type === "accepted" || frame.type === "ended" || frame.type === "snapshot") frames.push(frame);
			},
			onLost: unexpected,
			onReconnecting: unexpected,
			onReconnected: unexpected,
			onMoveFailed: unexpected,
			onStopped: unexpected,
		});
		cleanups.push(() => client.stop());
		expect(store.conversation).toBe(first.sessionId);
		for (let i = 0; i < 60; i++) {
			const target = (i % 2 === 0 ? second : first).sessionId;
			const snapshot = frames.at(-1);
			if (snapshot?.type !== "snapshot") throw new Error("No source snapshot");
			frames.length = 0;
			const old = connections[i];
			old.length = 0;
			const relay = relays.mock.settledResults.at(-1);
			if (relay?.type !== "fulfilled") throw new Error("No worker relay");
			expect(relay.value.preamble).toMatchObject({ kind: "local", sessionId: store.conversation });
			const { stream } = relay.value;
			const queries: Promise<unknown>[] = [];
			let running = true;
			// Keep queries in flight on both sides of the switch, replacing each as soon as it answers.
			const query = async () => {
				while (running) await sessions.info();
			};
			if (traffic === "a late picker search") {
				// The worker wrote its last frame, but the terminal hasn't seen it yet.
				const search = Promise.withResolvers<unknown>();
				stream.once("finish", () => search.resolve(sessions.list("all", "cedar")));
				queries.push(search.promise);
			} else {
				queries.push(query(), query());
			}
			const move = sessions.switchTo(target).finally(() => {
				running = false;
			});
			if (traffic === "continuous queries") queries.push(query(), query());
			const [outcome] = await Promise.all([move, ...queries]);
			await client.caughtUp();
			expect(outcome).toEqual({ moved: true, conversation: target });
			expect(store.conversation).toBe(target);
			expect(client.conversation).toBe(target);
			expect(client.moving).toBeUndefined();
			expect(unexpected).not.toHaveBeenCalled();
			expect(connections).toHaveLength(i + 2);
			const switches = connections
				.slice(i)
				.flat()
				.flatMap((frame) => (frame.type === "switch_session" ? [frame] : []));
			expect(switches).toHaveLength(1);
			const [sent] = switches;
			expect(old).toContain(sent);
			expect(sent).toMatchObject({ input: { sessionId: target } });
			expect(frames).toMatchObject([
				{ type: "accepted", intentId: sent.intentId, conversation: target },
				{ type: "ended", subscriptionId: snapshot.subscriptionId, reason: "moved", target },
				{ type: "snapshot", conversation: target },
			]);
			if (traffic === "a late picker search") {
				expect(old.slice(old.indexOf(sent) + 1)).toContainEqual(
					expect.objectContaining({ type: "query", query: "sessions", params: { scope: "all", search: "cedar" } }),
				);
			} else {
				expect(
					old.slice(old.indexOf(sent) + 1).filter((frame) => frame.type === "query").length,
				).toBeGreaterThanOrEqual(2);
			}
			if (!stream.closed) await once(stream, "close");
			expect(stream.readableEnded).toBe(true);
		}
	});
});

async function serveWorker(refuse = false) {
	const harness = await createHostHarness({ whenUnattached: "keep" });
	cleanups.push(() => harness.cleanup());
	const conversation = await harness.openStartup();
	const [stream, peer] = duplexPair({ allowHalfOpen: true, autoDestroy: false });
	cleanups.push(() => {
		peer.destroy();
		stream.destroy();
	});
	const finished = vi.fn();
	const admit = vi.fn(() => undefined);
	const opened = Promise.withResolvers<ProtocolConnection>();
	const serving = serveLocalRelay({
		host: harness.host,
		conversation,
		relay: {
			preamble: {
				type: "relay_preamble",
				kind: "local",
				relayId: "rl-1",
				sessionId: refuse ? "other" : conversation.id,
				clientKey: "terminal",
			},
			stream,
			finished,
		},
		redirect: {},
		admit,
		onConnection: opened.resolve,
	});
	const frames: HostFrame[] = [];
	const client = new ProtocolClient({ followMoves: "reconnect", onFrame: (frame) => frames.push(frame) });
	cleanups.push(() => client.stop());
	// As the daemon, read the worker's FIN but leave our own write half open.
	if (!refuse) await client.connect(createJsonlStreamRpcTransport({ input: peer, output: peer }));
	return { harness, conversation, stream, peer, finished, admit, serving, opened: opened.promise, frames, client };
}

describe("worker end of a local relay", () => {
	it("delivers the final response and move, discards late input and closes on peer EOF", async () => {
		const { harness, conversation, stream, peer, finished, admit, serving, frames, client } = await serveWorker();
		const target = await harness.openStartup();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const eof = once(peer, "end");
		const accepted = await client.intent("switch_session", { sessionId: target.id });
		await eof;
		expect(frames.filter((frame) => frame.type === "accepted" || frame.type === "ended")).toMatchObject([
			{ type: "accepted", intentId: accepted.intentId, conversation: target.id },
			{ type: "ended", reason: "moved", target: target.id },
		]);
		expect(stream.destroyed).toBe(false);
		peer.write(`${JSON.stringify({ type: "set_session_name", intentId: "late", input: { name: "too late" } })}\n`);
		const closed = once(stream, "close");
		peer.end();
		await Promise.all([closed, serving]);
		expect(stream.readableEnded).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
		expect(admit).toHaveBeenCalledTimes(1);
		expect(conversation.session.sessionManager.getSessionName()).toBeUndefined();
		expect(finished).toHaveBeenCalledTimes(1);
	});

	it.each(["peer stays open", "output stalls"])("bounds retirement when %s", async (condition) => {
		const { stream, peer, finished, serving, opened } = await serveWorker();
		const connection = await opened;
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		if (condition === "output stalls") stream.cork();
		const ending = connection.end();
		await vi.advanceTimersByTimeAsync(1_999);
		expect(stream.writableFinished).toBe(condition === "peer stays open");
		expect(stream.destroyed).toBe(false);
		peer.write("late\n");
		await vi.advanceTimersByTimeAsync(1);
		expect(stream.destroyed).toBe(true);
		await Promise.all([ending, serving]);
		expect(finished).toHaveBeenCalledTimes(1);
	});

	it("destroys a refused relay immediately", async () => {
		const { stream, finished, serving } = await serveWorker(true);
		await serving;
		expect(stream.destroyed).toBe(true);
		expect(finished).toHaveBeenCalledTimes(1);
	});

	it("destroys a failed relay without waiting for peer EOF", async () => {
		const { stream, finished, serving } = await serveWorker();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		stream.emit("error", new Error("relay failed"));
		await serving;
		expect(stream.destroyed).toBe(true);
		expect(finished).toHaveBeenCalledTimes(1);
	});
});
