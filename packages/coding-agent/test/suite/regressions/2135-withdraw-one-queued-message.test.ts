/**
 * Issue #2135: `withdraw_queued{clientMessageId}` takes one queued steering or
 * follow-up message back. The others keep their order and are delivered, the
 * run goes on, and the message is either withdrawn or delivered, never both.
 * A paired phone may take back one message by its id, but not the whole queue.
 */

import { clientInputRecovery } from "@hansjm10/volt-agent-core";
import { type Context, fauxAssistantMessage, type ImageContent } from "@hansjm10/volt-ai";
import type { HostFrame, IntentDescriptor } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient, type LoopbackClient } from "../../../src/client/protocol-client.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	type ConversationLogBatchMatcher,
	type FaultyConversationLog,
	injectFaultyLog,
	lose,
} from "../../utilities/faulty-log.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { type SeedLogBuild, seedSession } from "../../utilities/seed-log.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "../harness.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const UNAVAILABLE = { reason: { code: "unavailable" } };

/** Whether a batch moves the input `clientMessageId` to `state`. */
function records(clientMessageId: string, state: string): ConversationLogBatchMatcher {
	return (batch) =>
		batch.entries.some((entry) => {
			if (entry.type !== "client_input_state") return false;
			const payload = entry.payload as { clientMessageId?: string; state?: string };
			return payload.clientMessageId === clientMessageId && payload.state === state;
		});
}

function userTexts(context: Context): string[] {
	return context.messages.filter((message) => message.role === "user").map(getMessageText);
}

describe("regression #2135: taking back one queued message by its id", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	/** An open conversation whose log a test can fail or hold, over `seed` when given. */
	async function open(options: { extension?: ExtensionFactory; seed?: SeedLogBuild } = {}) {
		const logs: FaultyConversationLog[] = [];
		const harness = await createHostHarness({
			whenUnattached: "keep",
			...(options.extension === undefined ? {} : { extension: options.extension }),
			beforeCreate: async (manager) => {
				if (options.seed) await seedSession(manager, options.seed);
				logs.push(injectFaultyLog(manager));
			},
		});
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		return { harness, conversation, log: logs[0]! };
	}

	async function connect(harness: HostHarness, conversation: HostedConversation): Promise<LoopbackClient> {
		const client = await createLoopbackClient(harness.host, conversation);
		cleanups.push(() => client.stop());
		return client;
	}

	/** A paired phone that may observe and control the conversation; `clientKey` is the same device on every connection. */
	async function connectPhone(
		harness: HostHarness,
		conversation: HostedConversation,
		clientKey = "phone",
	): Promise<RemotePhone> {
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant: {
				schemaVersion: 1,
				revision: 1,
				capabilities: ["conversation.observe.v1", "conversation.control.v1"],
			},
			redaction: { workspacePath: conversation.cwd },
			redirect: {},
			clientKey,
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close().catch(() => undefined);
			await phone.close();
		});
		await phone.hello();
		await phone.subscribe(conversation.id);
		return phone;
	}

	/** A client whose run waits in its first request; `requests` holds the user texts of each request after it. */
	async function run(options: { extension?: ExtensionFactory } = {}) {
		const opened = await open(options);
		const { harness, conversation } = opened;
		const asked = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		const requests: string[][] = [];
		harness.faux.setResponses([
			async (_context, request) => {
				asked.resolve();
				// A stopped run, such as one a test leaves waiting, asks for no reply any more.
				request?.signal?.addEventListener("abort", () => reply.reject(new Error("aborted")), { once: true });
				await reply.promise;
				return fauxAssistantMessage("reply 1");
			},
			...[2, 3, 4, 5, 6].map((count) => (context: Context) => {
				requests.push(userTexts(context));
				return fauxAssistantMessage(`reply ${count}`);
			}),
		]);
		const client = await connect(harness, conversation);
		await client.prompt("long run", { clientMessageId: "run" });
		await asked.promise;
		return {
			...opened,
			client,
			requests,
			release: () => reply.resolve(),
			steer: (id: string, images?: ImageContent[]) =>
				client.intent(
					"steer",
					{ message: `text of ${id}`, ...(images === undefined ? {} : { images }) },
					{ intentId: id },
				),
			followUp: (id: string) => client.intent("follow_up", { message: `text of ${id}` }, { intentId: id }),
			stateOf: (id: string) => conversation.session.sessionManager.getClientInput(id)?.state,
		};
	}

	const queuedIds = (client: LoopbackClient) => client.state.queue.map((input) => input.clientMessageId);

	it("returns its text and images while the run goes on, and the others are delivered in order", async () => {
		const { harness, conversation, client, requests, release, steer, followUp, stateOf } = await run();
		const other = await connect(harness, conversation);
		await steer("s1", [IMAGE]);
		await followUp("f1");
		await steer("s2");
		await followUp("f2");
		await vi.waitFor(() => expect(queuedIds(other)).toEqual(["s1", "f1", "s2", "f2"]));

		const steered = await client.intent("withdraw_queued", { clientMessageId: "s1" });
		expect(steered.result).toEqual({ messages: [{ text: "text of s1", images: [IMAGE] }] });
		// Any client may take it back, not only the one that sent it.
		const followed = await other.intent("withdraw_queued", { clientMessageId: "f1" });
		expect(followed.result).toEqual({ messages: [{ text: "text of f1" }] });
		for (const each of [client, other]) await vi.waitFor(() => expect(queuedIds(each)).toEqual(["s2", "f2"]));
		expect(conversation.session.isBusy).toBe(true);
		expect(requests).toEqual([]);

		release();
		await client.waitForIdle(10_000);
		expect(requests).toEqual([
			["long run", "text of s2"],
			["long run", "text of s2", "text of f2"],
		]);
		expect(["s1", "f1", "s2", "f2"].map(stateOf)).toEqual(["withdrawn", "withdrawn", "completed", "completed"]);
	});

	it("takes back a message a turn is preparing to deliver", async () => {
		const preparing = Promise.withResolvers<void>();
		const prepared = Promise.withResolvers<void>();
		const { client, requests, release, steer, stateOf } = await run({
			extension: (volt) => {
				volt.on("message_end", async (event) => {
					if (event.message.role !== "user" || getMessageText(event.message) !== "text of s1") return;
					preparing.resolve();
					await prepared.promise;
				});
			},
		});
		await steer("s1");
		await steer("s2");
		release();
		await preparing.promise;

		const withdrawn = await client.intent("withdraw_queued", { clientMessageId: "s1" });
		expect(withdrawn.result).toEqual({ messages: [{ text: "text of s1" }] });
		prepared.resolve();
		await client.waitForIdle(10_000);
		expect(requests).toEqual([["long run", "text of s2"]]);
		expect(["s1", "s2"].map(stateOf)).toEqual(["withdrawn", "completed"]);
	});

	it("takes back a message an ambiguous one holds; discarding that one replays only the rest", async () => {
		const { harness, conversation } = await open({
			seed: (seed) =>
				seed
					.clientInput("lost", "prompt", { message: "lost while sending" }, { states: ["started"] })
					.clientInput("held-1", "steer", { message: "held one", images: [IMAGE] }, { queued: "steer" })
					.clientInput("held-2", "follow_up", { message: "held two" }, { queued: "follow_up" }),
		});
		const { session } = conversation;
		const client = await connect(harness, conversation);
		expect(queuedIds(client)).toEqual(["lost", "held-1", "held-2"]);

		await expect(client.intent("withdraw_queued", { clientMessageId: "lost" })).rejects.toMatchObject(UNAVAILABLE);
		const withdrawn = await client.intent("withdraw_queued", { clientMessageId: "held-1" });
		expect(withdrawn.result).toEqual({ messages: [{ text: "held one", images: [IMAGE] }] });
		await vi.waitFor(() => expect(queuedIds(client)).toEqual(["lost", "held-2"]));
		expect(session.ambiguousClientInput).toMatchObject({ clientMessageId: "lost" });

		await client.intent("discard_client_input", { clientMessageId: "lost" });
		await vi.waitFor(() => expect(session.sessionManager.getClientInput("held-2")?.state).toBe("completed"));
		await client.waitForIdle(10_000);
		const users = session.messages.filter((message) => message.role === "user").map(getMessageText);
		expect(users).toEqual(["held two"]);
	});

	it("rejects an id that names nothing to take back as unavailable, and changes nothing", async () => {
		const { conversation, log, client, requests, release, steer, stateOf } = await run();
		const { sessionManager } = conversation.session;
		await steer("s1");
		await steer("s2");
		await client.intent("withdraw_queued", { clientMessageId: "s1" });
		await conversation.session.sendCustomMessage(
			{ customType: "note", content: "from the host", display: true },
			{ deliverAs: "followUp" },
		);
		const host = [...sessionManager.getConversationState().clientInputs.inputs.values()].find(
			(input) => input.origin === "host",
		)!;

		const before = sessionManager.getOrdinal();
		for (const clientMessageId of ["unknown", "run", "s1", host.clientMessageId]) {
			await expect(
				client.intent("withdraw_queued", { clientMessageId }),
				`withdrawing ${clientMessageId}`,
			).rejects.toMatchObject(UNAVAILABLE);
		}
		expect(sessionManager.getOrdinal()).toBe(before);

		// The delivery of s2 is being committed when it is asked back: the model gets it.
		const delivery = log.holdNext(records("s2", "started"));
		release();
		await delivery.started;
		const late = client.intent("withdraw_queued", { clientMessageId: "s2" });
		delivery.release();
		await expect(late).rejects.toMatchObject(UNAVAILABLE);
		await client.waitForIdle(10_000);
		expect(requests[0]).toEqual(["long run", "text of s2"]);
		expect(stateOf("s2")).toBe("completed");
		expect(stateOf(host.clientMessageId)).toBe("completed");
	});

	it("rejects a withdrawal it cannot record, and the message stays queued and is delivered", async () => {
		const { log, client, requests, release, steer, stateOf } = await run();
		await steer("s1", [IMAGE]);
		await steer("s2");
		log.failNext("rolled_back", records("s1", "withdrawn"));
		await expect(client.intent("withdraw_queued", { clientMessageId: "s1" })).rejects.toMatchObject({
			reason: { code: "failed" },
		});
		expect(log.faulted).toHaveLength(1);
		expect(queuedIds(client)).toEqual(["s1", "s2"]);

		release();
		await client.waitForIdle(10_000);
		expect(requests).toEqual([
			["long run", "text of s1"],
			["long run", "text of s1", "text of s2"],
		]);
		expect(["s1", "s2"].map(stateOf)).toEqual(["completed", "completed"]);
	});

	it("tells the client that sent the message once it was taken back, also after a withdrawal that failed", async () => {
		const { harness, conversation, log, client, steer } = await run();
		const outcomes: unknown[] = [];
		conversation.session.subscribe((event) => {
			if (event.type === "client_input_outcome") outcomes.push(event);
		});
		await steer("s1");
		const other = await connect(harness, conversation);
		log.failNext("rolled_back", records("s1", "withdrawn"));
		await expect(other.intent("withdraw_queued", { clientMessageId: "s1" })).rejects.toMatchObject({
			reason: { code: "failed" },
		});
		expect(outcomes).toEqual([]);
		const withdrawn = await client.intent("withdraw_queued", { clientMessageId: "s1" });
		expect(withdrawn.result).toEqual({ messages: [{ text: "text of s1" }] });
		await vi.waitFor(() =>
			expect(outcomes).toEqual([
				{ type: "client_input_outcome", clientMessageId: "s1", outcome: "failed", reason: "queue_cleared" },
			]),
		);
	});

	it("returns the message once when a clear that cannot be recorded runs into its withdrawal", async () => {
		const { conversation, log, client, steer } = await run();
		await steer("s1");
		await steer("s2");
		const withdrawal = log.holdNext(records("s1", "withdrawn"));
		const withdrawing = client.intent("withdraw_queued", { clientMessageId: "s1" });
		await withdrawal.started;
		log.failNext("rolled_back", records("s2", "withdrawn"));
		const clearing = expect(conversation.session.withdrawQueue()).rejects.toMatchObject({
			code: "commit_rolled_back",
		});
		withdrawal.release();
		expect((await withdrawing).result).toEqual({ messages: [{ text: "text of s1" }] });
		await clearing;
		// The clear changed nothing: s2 stays queued.
		await vi.waitFor(() => expect(queuedIds(client)).toEqual(["s2"]));
	});

	it("runs no turn again for a prompt a hook failed when that cannot be recorded", async () => {
		let hooks = 0;
		const { harness, conversation, log } = await open({
			extension: (volt) => {
				volt.on("message_end", (event) => {
					if (event.message.role !== "user" || getMessageText(event.message) !== "bad") return undefined;
					hooks++;
					// The wrong role fails the turn before it delivers the prompt.
					return { message: fauxAssistantMessage("wrong role") };
				});
			},
		});
		const requests: string[][] = [];
		harness.faux.setResponses([
			(context: Context) => {
				requests.push(userTexts(context));
				return fauxAssistantMessage("reply");
			},
		]);
		log.failNext("rolled_back", records("bad", "failed"));
		await expect(conversation.session.prompt("bad", { clientMessageId: "bad" })).rejects.toThrow();
		await vi.waitFor(() => expect(conversation.session.isBusy).toBe(false));
		expect(hooks).toBe(1);

		await conversation.session.prompt("good", { clientMessageId: "good" });
		expect(hooks).toBe(1);
		expect(requests).toEqual([["good"]]);
	});

	it("hands the message back once when the session is disposed while its withdrawal is being recorded", async () => {
		const harness = await createHarness({ log: "memory" });
		cleanups.push(() => harness.cleanup());
		// The claimed conversation starts no turn, so both messages wait.
		harness.control.conversation.reserve();
		await harness.session.steer("take me back", undefined, "s1");
		await harness.session.steer("keep me", undefined, "s2");
		const withdrawal = harness.log!.holdNext(records("s1", "withdrawn"));
		const withdrawing = harness.session.withdrawInput("s1");
		await withdrawal.started;
		harness.session.dispose();
		const handingBack = harness.session.withdrawQueue();
		withdrawal.release();
		expect(await withdrawing).toEqual({ text: "take me back" });
		expect(await handingBack).toEqual([{ text: "keep me" }]);
	});

	it("rejects a whole-queue withdrawal it cannot record and leaves the queue; a stop that asks for it still stops", async () => {
		const { log, client, steer, stateOf } = await run();
		await steer("s1");
		await steer("s2");
		log.failNext("rolled_back", records("s1", "withdrawn"));
		await expect(client.intent("withdraw_queued", {})).rejects.toMatchObject({ reason: { code: "failed" } });
		expect(queuedIds(client)).toEqual(["s1", "s2"]);

		log.failNext("rolled_back", records("s1", "withdrawn"));
		await expect(
			client.intent("abort", { withdrawQueued: true }, { expectedOrdinal: client.state.ordinal }),
		).rejects.toMatchObject({ reason: { code: "failed" } });
		// The run stopped; what stayed queued is delivered, as after any stop.
		await vi.waitFor(() => expect(["s1", "s2"].map(stateOf)).toEqual(["completed", "completed"]));
	});

	it.each([false, true])(
		"hands back no message a withdrawal was recording when the log was lost, and a retry after a restart gets it (committed: %s)",
		async (committed) => {
			const first = await createHarness({ log: "sqlite" });
			let second: Harness | undefined;
			cleanups.push(async () => {
				await second?.cleanup();
				await first.cleanup();
			});
			// The claimed conversation starts no turn, so both messages wait.
			first.control.conversation.reserve();
			await first.session.steer("take me back", undefined, "s1");
			await first.session.steer("keep me", undefined, "s2");
			first.log!.failNext(lose("closed", { committed }), records("s1", "withdrawn"));
			await expect(first.session.withdrawInput("s1", { withdrawalId: "take-s1" })).rejects.toMatchObject({
				code: "ended",
			});
			// Whether the withdrawal committed is unknown: the handback leaves the message to the withdrawal's retry.
			await expect(first.session.withdrawQueue()).resolves.toEqual([{ text: "keep me" }]);
			const sessionRef = first.sessionManager.getSessionRef()!;
			first.session.dispose();
			await first.session.waitForClosed().catch(() => undefined);

			second = await createHarness({ sessionManager: await SessionManager.open(sessionRef) });
			await expect(second.session.withdrawInput("s1", { withdrawalId: "take-s1" })).resolves.toEqual({
				text: "take me back",
			});
		},
	);

	describe("from a paired phone", () => {
		it("lists the intent, and takes one message back by its id", async () => {
			const { harness, conversation, client, requests, release, steer } = await run();
			const phone = await connectPhone(harness, conversation);
			const catalog = await phone.query("intents");
			if (catalog.type !== "result") throw new Error("Expected the intents result");
			const listed = (catalog.data as { intents: IntentDescriptor[] }).intents.find(
				(intent) => intent.name === "withdraw_queued",
			);
			expect(listed).toMatchObject({ enabled: true, remote: "safe", requires: ["conversation.control.v1"] });

			await phone.intent("steer", { message: "sent by the phone", images: [IMAGE] }, { intentId: "mine" });
			await steer("s2");
			await vi.waitFor(() => expect(queuedIds(client)).toEqual(["mine", "s2"]));
			expect(await phone.intent("withdraw_queued", { clientMessageId: "mine" })).toMatchObject({
				type: "accepted",
				result: { messages: [{ text: "sent by the phone", images: [IMAGE] }] },
			});
			await vi.waitFor(() => expect(queuedIds(client)).toEqual(["s2"]));
			expect(await phone.intent("withdraw_queued", { clientMessageId: "mine" })).toMatchObject({
				type: "rejected",
				...UNAVAILABLE,
			});

			release();
			await client.waitForIdle(10_000);
			expect(requests).toEqual([["long run", "text of s2"]]);
		});

		it("answers a repeated intent id only to the device that sent it", async () => {
			const { harness, conversation, client, steer } = await run();
			await steer("s1", [IMAGE]);
			await steer("s2");
			const input = { clientMessageId: "s1" };
			const mine = await connectPhone(harness, conversation, "phone-a");
			const other = await connectPhone(harness, conversation, "phone-b");
			expect(await mine.intent("withdraw_queued", input, { intentId: "1" })).toMatchObject({
				type: "accepted",
				result: { messages: [{ text: "text of s1", images: [IMAGE] }] },
			});
			// Each device's intent ids are its own: another device's "1" is another request.
			expect(await other.intent("withdraw_queued", input, { intentId: "1" })).toMatchObject({
				type: "rejected",
				...UNAVAILABLE,
			});
			await vi.waitFor(() => expect(queuedIds(client)).toEqual(["s2"]));
		});

		it("may not take the whole queue back", async () => {
			const { harness, conversation, client, steer } = await run();
			const phone = await connectPhone(harness, conversation);
			await steer("s1");
			for (const input of [undefined, {}]) {
				expect(await phone.intent("withdraw_queued", input)).toMatchObject({
					type: "rejected",
					reason: { code: "not_allowed" },
				});
			}
			await vi.waitFor(() => expect(queuedIds(client)).toEqual(["s1"]));
		});

		it("gets the message again when it repeats the frame after losing its connection", async () => {
			const { harness, conversation, steer } = await run();
			await steer("s1", [IMAGE]);
			const frame = { type: "withdraw_queued", intentId: "take-s1", input: { clientMessageId: "s1" } };
			const answer = async (phone: RemotePhone) => {
				phone.send(frame);
				return await phone.waitFor(
					(each): each is HostFrame =>
						(each.type === "accepted" || each.type === "rejected") && each.intentId === frame.intentId,
				);
			};
			const first = await connectPhone(harness, conversation);
			const answered = await answer(first);
			expect(answered).toMatchObject({
				type: "accepted",
				result: { messages: [{ text: "text of s1", images: [IMAGE] }] },
			});
			await first.close();
			expect(await answer(await connectPhone(harness, conversation))).toEqual(answered);
		});

		it.each(["answered", "stopped before it could answer"] as const)(
			"gets the message again when it repeats the frame after the host %s and restarted",
			async (end) => {
				const { harness, conversation, log, client, steer } = await run();
				await steer("s1", [IMAGE]);
				await steer("s2");
				const input = { clientMessageId: "s1" };
				const result = { messages: [{ text: "text of s1", images: [IMAGE] }] };
				const phone = await connectPhone(harness, conversation);
				if (end === "answered") {
					expect(await phone.intent("withdraw_queued", input, { intentId: "take-s1" })).toMatchObject({
						type: "accepted",
						result,
					});
					// Only the log keeps the withdrawal's id: no client is sent it.
					await vi.waitFor(() => expect(queuedIds(client)).toEqual(["s2"]));
					expect(JSON.stringify(phone.frames)).not.toContain("withdrawalId");
				} else {
					// The withdrawal commits, but the host loses its log before it learns that.
					log.failNext(lose("closed", { committed: true }), records("s1", "withdrawn"));
					phone.send({ type: "withdraw_queued", intentId: "take-s1", input });
					await vi.waitFor(() => expect(log.faulted).toHaveLength(1));
				}
				const sessionRef = conversation.session.sessionManager.getSessionRef()!;
				await harness.host.dispose();

				const restarted = await createHostHarness({ whenUnattached: "keep" });
				cleanups.push(() => restarted.cleanup());
				const opened = await restarted.host.open({
					kind: "adopt",
					sessionManager: await SessionManager.open(sessionRef),
				});
				if (opened.cancelled) throw new Error("The reopened conversation was cancelled");
				const again = await connectPhone(restarted, opened.conversation);
				expect(await again.intent("withdraw_queued", input, { intentId: "take-s1" })).toMatchObject({
					type: "accepted",
					result,
				});
				expect(await again.intent("withdraw_queued", input, { intentId: "another" })).toMatchObject({
					type: "rejected",
					...UNAVAILABLE,
				});
				expect(JSON.stringify(again.frames)).not.toContain("withdrawalId");
			},
		);
	});

	it("does not bring the message back after a restart", async () => {
		const first = await createHarness({ log: "sqlite" });
		let second: Harness | undefined;
		cleanups.push(async () => {
			await second?.cleanup();
			await first.cleanup();
		});
		// The claimed conversation starts no turn, so both messages wait when the host stops.
		first.control.conversation.reserve();
		await first.session.steer("take me back", undefined, "s1");
		await first.session.steer("deliver me", undefined, "s2");
		await expect(first.session.withdrawInput("s1")).resolves.toEqual({ text: "take me back" });
		const sessionRef = first.sessionManager.getSessionRef()!;
		first.session.dispose();
		await first.session.waitForClosed();

		const reopened = await SessionManager.open(sessionRef);
		expect(reopened.getClientInput("s1")?.state).toBe("withdrawn");
		expect(clientInputRecovery(reopened.getConversationState()).records).toMatchObject([{ clientMessageId: "s2" }]);
		second = await createHarness({ sessionManager: reopened });
		second.setResponses([fauxAssistantMessage("replayed")]);
		await second.session.resumeRecoveredClientInputs();
		expect(getUserTexts(second)).toEqual(["deliver me"]);
	});
});
