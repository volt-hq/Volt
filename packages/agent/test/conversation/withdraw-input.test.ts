/**
 * `Conversation.withdrawInput`: one queued client input taken back by its id,
 * whether it waits, a turn has leased it, or an ambiguous input holds it back.
 * It ends either withdrawn or delivered, never both, and the others keep
 * their order.
 */

import { type Context, fauxAssistantMessage, type ImageContent } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import type { Conversation } from "../../src/conversation/conversation.ts";
import { clientInputRecovery, fold } from "../../src/conversation/fold.ts";
import { InMemoryConversationLog } from "../../src/conversation/in-memory-log.ts";
import type { ConversationLogAppend, ConversationLogAppendResult } from "../../src/conversation/log.ts";
import type { AgentMessage } from "../../src/types.ts";
import {
	deferred,
	observe,
	openConversation,
	readLog,
	type TestConversation,
	textOf,
	userTexts,
} from "./conversation-test-utils.ts";

const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };

/** A log whose next append rolls back once `rollBackNext` is set, or waits for `hold` and may then roll back. */
class ControlledLog extends InMemoryConversationLog {
	rollBackNext = false;
	rollBackHeld = false;
	hold: { readonly started: () => void; readonly released: Promise<void> } | undefined;

	override async append(batch: ConversationLogAppend): Promise<ConversationLogAppendResult> {
		if (this.rollBackNext) {
			this.rollBackNext = false;
			return { status: "rolled_back", error: new Error("Injected rollback") };
		}
		const hold = this.hold;
		this.hold = undefined;
		if (hold) {
			hold.started();
			await hold.released;
			if (this.rollBackHeld) return { status: "rolled_back", error: new Error("Injected rollback") };
		}
		return await super.append(batch);
	}
}

function notice(content: string): AgentMessage {
	return { role: "custom", customType: "notice", content, display: true, timestamp: 1 };
}

function stateOf(conversation: Conversation, clientMessageId: string): string | undefined {
	return conversation.state.clientInputs.inputs.get(clientMessageId)?.state;
}

/** A turn that waits in its first request, with `s1`, `s2`, `f1` and `f2` queued; `s1` has an image. */
async function queued() {
	const log = new ControlledLog("withdraw-input");
	const requested = deferred();
	const reply = deferred();
	const preparing = deferred();
	const prepared = deferred();
	/** The user texts of each request after the first. */
	const requests: string[][] = [];
	const opened = await openConversation({
		log,
		policy: {
			messageEnd: async (message, _signal, origin) => {
				if (origin === "delivery" && textOf(message) === "s1") {
					preparing.resolve();
					await prepared.promise;
				}
				return undefined;
			},
		},
	});
	const { conversation, faux } = opened;
	faux.setResponses([
		async () => {
			requested.resolve();
			await reply.promise;
			return fauxAssistantMessage("reply 1");
		},
		...[2, 3, 4, 5, 6].map((count) => (context: Context) => {
			requests.push(userTexts(context.messages as AgentMessage[]));
			return fauxAssistantMessage(`reply ${count}`);
		}),
	]);
	await conversation.prompt({ clientMessageId: "p1", message: "p1" });
	await requested.promise;
	const s1 = await conversation.steer({ clientMessageId: "s1", message: "s1", images: [IMAGE] });
	await conversation.steer({ clientMessageId: "s2", message: "s2" });
	await conversation.followUp({ clientMessageId: "f1", message: "f1" });
	await conversation.followUp({ clientMessageId: "f2", message: "f2" });
	return {
		...opened,
		log,
		requests,
		s1,
		/** End the first request, which leads the turn to lease `s1` and wait while it prepares it. */
		leaseS1: async () => {
			reply.resolve();
			await preparing.promise;
		},
		finish: async () => {
			reply.resolve();
			prepared.resolve();
			await conversation.waitForIdle();
		},
		prepared,
	};
}

/**
 * A conversation reopened over a log its host lost while it dispatched
 * `lost`, with `held-steer` (which has an image), `held-follow` and a host
 * message queued behind it.
 */
async function held(): Promise<TestConversation & { log: ControlledLog; hostId: string }> {
	const first = await openConversation();
	const requested = deferred();
	first.faux.setResponses([
		async (_context, options) => {
			requested.resolve();
			await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
			return fauxAssistantMessage("interrupted");
		},
	]);
	await first.conversation.prompt({ clientMessageId: "p1", message: "p1" });
	await requested.promise;
	await first.conversation.admitInput("prompt", { clientMessageId: "lost", message: "lost" }, { deliver: false });
	await first.conversation.markInputStarted("lost");
	await first.conversation.steer({ clientMessageId: "held-steer", message: "held steer", images: [IMAGE] });
	await first.conversation.followUp({ clientMessageId: "held-follow", message: "held follow" });
	const host = await first.conversation.queueMessages("steer", [notice("held notice")]);

	const log = new ControlledLog("withdraw-held");
	for (const { ordinal: _ordinal, ...draft } of await readLog(first.log)) {
		await log.append({ expectedOrdinal: log.head(), commitId: draft.id, entries: [draft] });
	}
	first.conversation.abort();
	await first.conversation.waitForIdle();
	const reopened = await openConversation({ log, faux: first.faux });
	expect(clientInputRecovery(reopened.conversation.state).kind).toBe("blocked");
	expect(reopened.conversation.queue).toEqual({ prompt: [], steer: [], followUp: [] });
	return { ...reopened, log, hostId: host.clientMessageId };
}

describe("Conversation.withdrawInput", () => {
	it("takes back a waiting steer and follow-up; the others are delivered in order", async () => {
		const { conversation, log, requests, s1, finish } = await queued();

		expect(await conversation.withdrawInput("s1")).toEqual({ delivery: "steer", message: "s1", images: [IMAGE] });
		expect(await conversation.withdrawInput("f1")).toEqual({ delivery: "follow_up", message: "f1", images: [] });
		await expect(s1.completion).resolves.toEqual({ state: "withdrawn" });
		expect(conversation.queue.steer.map(textOf)).toEqual(["s2"]);
		expect(conversation.queue.followUp.map(textOf)).toEqual(["f2"]);
		expect(conversation.busy).toBe(true);

		await finish();
		expect(requests).toEqual([
			["p1", "s2"],
			["p1", "s2", "f2"],
		]);
		expect([stateOf(conversation, "s1"), stateOf(conversation, "f1")]).toEqual(["withdrawn", "withdrawn"]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("takes back a steer a turn has leased but not begun to commit", async () => {
		const { conversation, log, requests, leaseS1, finish } = await queued();
		await leaseS1();
		await expect(conversation.settleClientInput("s1", { state: "withdrawn" })).rejects.toMatchObject({
			code: "busy",
		});

		expect((await conversation.withdrawInput("s1"))?.message).toBe("s1");
		expect(stateOf(conversation, "s1")).toBe("withdrawn");

		await finish();
		expect(requests.at(-1)).toEqual(["p1", "s2", "f1", "f2"]);
		expect(requests.flat()).not.toContain("s1");
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("takes back input an ambiguous one holds, and leaves the rest to replay", async () => {
		const { conversation, faux, log } = await held();

		expect(await conversation.withdrawInput("held-steer")).toEqual({
			delivery: "steer",
			message: "held steer",
			images: [IMAGE],
		});
		expect(stateOf(conversation, "held-steer")).toBe("withdrawn");
		expect(clientInputRecovery(conversation.state)).toMatchObject({
			kind: "blocked",
			blocker: { clientMessageId: "lost" },
		});

		await conversation.settleClientInput("lost", { state: "failed", error: "discarded" });
		expect(conversation.queue.steer.map(textOf)).toEqual(["held notice"]);
		expect(conversation.queue.followUp.map(textOf)).toEqual(["held follow"]);
		faux.setResponses([fauxAssistantMessage("replayed"), fauxAssistantMessage("replayed")]);
		await conversation.continue();
		expect(userTexts(conversation.state.context.messages)).toEqual(["p1", "held follow"]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it.each(["the withdrawal", "the discard"] as const)(
		"never leaves held input in the inbox when %s is called first",
		async (first) => {
			const { conversation, faux } = await held();
			const withdraw = () => conversation.withdrawInput("held-follow");
			const discard = () => conversation.settleClientInput("lost", { state: "failed", error: "discarded" });
			const withdrawing = first === "the withdrawal" ? withdraw() : undefined;
			const discarding = discard();
			expect((await (withdrawing ?? withdraw()))?.message).toBe("held follow");
			await discarding;

			expect(conversation.queue.followUp).toEqual([]);
			expect(conversation.queue.steer.map(textOf)).toEqual(["held steer", "held notice"]);
			faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
			await conversation.prompt({ message: "fresh" });
			await conversation.waitForIdle();
			const { messages } = conversation.state.context;
			expect(userTexts(messages)).toEqual(expect.arrayContaining(["held steer", "fresh"]));
			expect(userTexts(messages)).not.toContain("held follow");
			expect(messages.filter((message) => message.role === "assistant" && message.stopReason === "error")).toEqual(
				[],
			);
		},
	);

	it("changes nothing for an id that names no withdrawable input", async () => {
		const { conversation, log, prepared, leaseS1, finish } = await queued();
		const host = await conversation.queueMessages("followUp", [notice("host follow-up")]);
		await conversation.withdrawInput("f1");
		const refused = async (clientMessageId: string) => {
			const before = log.head();
			expect(await conversation.withdrawInput(clientMessageId), clientMessageId).toBeUndefined();
			expect(log.head(), clientMessageId).toBe(before);
		};
		await refused("unknown");
		await refused("p1");
		await refused("f1");
		await refused(host.clientMessageId);

		// Being committed: the delivery won, although the log has not taken it yet.
		await leaseS1();
		const started = deferred();
		const released = deferred();
		log.hold = { started: started.resolve, released: released.promise };
		prepared.resolve();
		await started.promise;
		const late = conversation.withdrawInput("s1");
		released.resolve();
		expect(await late).toBeUndefined();
		await finish();
		expect(stateOf(conversation, "s1")).toBe("completed");
		expect(stateOf(conversation, host.clientMessageId)).toBe("completed");
	});

	it("refuses the ambiguous input itself and host input it holds", async () => {
		const { conversation, log, hostId } = await held();
		const before = log.head();
		expect(await conversation.withdrawInput("lost")).toBeUndefined();
		expect(await conversation.withdrawInput(hostId)).toBeUndefined();
		expect(log.head()).toBe(before);
		expect([stateOf(conversation, "lost"), stateOf(conversation, hostId)]).toEqual(["started", "accepted"]);
	});

	it("ends either withdrawn or delivered, whenever it races the delivery", async () => {
		const outcomes = new Set<string | undefined>();
		for (let ticks = 0; ticks < 60; ticks++) {
			const { conversation, log, requests, prepared, leaseS1, finish } = await queued();
			await leaseS1();
			prepared.resolve();
			for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
			const withdrawn = await conversation.withdrawInput("s1");
			await finish();

			const state = stateOf(conversation, "s1");
			outcomes.add(state);
			expect(state).toBe(withdrawn === undefined ? "completed" : "withdrawn");
			expect(requests.at(-1)).toEqual(
				withdrawn === undefined ? ["p1", "s1", "s2", "f1", "f2"] : ["p1", "s2", "f1", "f2"],
			);
			expect(conversation.state).toEqual(fold(await readLog(log)));
		}
		expect(outcomes).toEqual(new Set(["withdrawn", "completed"]));
	});

	it.each(["the withdrawal", "the clear"] as const)(
		"returns the message to one caller when %s is called first",
		async (first) => {
			const { conversation, finish } = await queued();
			const clear = () => conversation.clearQueue();
			const early = first === "the clear" ? clear() : undefined;
			const withdrawing = conversation.withdrawInput("s1");
			const cleared = await (early ?? clear());
			const returned = [...cleared.steer.map(textOf), (await withdrawing)?.message];
			expect(returned.filter((text) => text === "s1")).toEqual(["s1"]);
			expect(stateOf(conversation, "s1")).toBe("withdrawn");
			await finish();
		},
	);

	it.each(["waiting", "leased"] as const)(
		"leaves %s input queued in its place when its withdrawal could not be recorded",
		async (place) => {
			const { conversation, log, requests, s1, leaseS1, finish } = await queued();
			await conversation.admitInput("prompt", { clientMessageId: "command", message: "/run" }, { deliver: false });
			if (place === "leased") await leaseS1();
			log.rollBackNext = true;
			await expect(conversation.withdrawInput("s1")).rejects.toMatchObject({ code: "commit_rolled_back" });
			expect(conversation.queue.steer.map(textOf)).toEqual(["s1", "s2"]);
			// Settling another input looks for input to replay: s1 still waits, so it is not queued twice.
			await conversation.settleClientInput("command", { state: "completed" });
			expect(conversation.queue.steer.map(textOf)).toEqual(["s1", "s2"]);

			await finish();
			expect(requests.at(-1)).toEqual(["p1", "s1", "s2", "f1", "f2"]);
			await expect(s1.completion).resolves.toMatchObject({ state: "completed" });
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it("settles the input withdrawn when a repeated withdrawal is recorded after a rollback", async () => {
		const { conversation, log, requests, s1, finish } = await queued();
		log.rollBackNext = true;
		await expect(conversation.withdrawInput("s1")).rejects.toMatchObject({ code: "commit_rolled_back" });
		expect((await conversation.withdrawInput("s1"))?.message).toBe("s1");
		await expect(s1.completion).resolves.toEqual({ state: "withdrawn" });
		await finish();
		expect(requests.flat()).not.toContain("s1");
	});

	it.each(["recorded", "rolled back"] as const)(
		"returns the message to one caller when a clear runs while its withdrawal is being %s",
		async (outcome) => {
			const { conversation, log, requests, finish } = await queued();
			const started = deferred();
			const released = deferred();
			log.hold = { started: started.resolve, released: released.promise };
			const withdrawing = observe(conversation.withdrawInput("s1"));
			await started.promise;
			const clearing = conversation.clearQueue();
			log.rollBackHeld = outcome === "rolled back";
			released.resolve();

			const withdrawn = await withdrawing;
			const cleared = (await clearing).steer.map(textOf);
			if (outcome === "recorded") {
				expect(withdrawn).toMatchObject({ status: "fulfilled", value: { message: "s1", images: [IMAGE] } });
				expect(cleared).toEqual(["s2"]);
			} else {
				expect(withdrawn).toMatchObject({ status: "rejected", reason: { code: "commit_rolled_back" } });
				expect(cleared).toEqual(["s1", "s2"]);
			}
			expect(stateOf(conversation, "s1")).toBe("withdrawn");
			await finish();
			expect(requests).toEqual([]);
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it("does not deliver input a turn asks to commit while its withdrawal is being recorded", async () => {
		const { conversation, log, requests, prepared, leaseS1, finish } = await queued();
		await leaseS1();
		const started = deferred();
		const released = deferred();
		log.hold = { started: started.resolve, released: released.promise };
		const withdrawing = conversation.withdrawInput("s1");
		await started.promise;
		prepared.resolve();
		// The turn finishes preparing s1 and asks to commit it.
		await new Promise((resolve) => setTimeout(resolve, 10));
		released.resolve();

		expect((await withdrawing)?.message).toBe("s1");
		await finish();
		expect(requests.at(-1)).toEqual(["p1", "s2", "f1", "f2"]);
		expect(conversation.state.context.messages.some((m) => m.role === "assistant" && m.stopReason === "error")).toBe(
			false,
		);
	});

	it.each(["a withdrawal", "a clear"] as const)(
		"delivers the rest when %s takes input a turn chose while it decided",
		async (taker) => {
			const deciding = deferred();
			const decided = deferred();
			let armed = true;
			const log = new ControlledLog("withdraw-deciding");
			const { conversation, faux } = await openConversation({
				log,
				policy: {
					nextAction: async () => {
						if (!armed) return undefined;
						armed = false;
						deciding.resolve();
						await decided.promise;
						return undefined;
					},
				},
			});
			faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
			const reservation = conversation.reserve();
			await conversation.steer({ clientMessageId: "s1", message: "s1" });
			await conversation.steer({ clientMessageId: "s2", message: "s2" });
			const started = deferred();
			const released = deferred();
			log.hold = { started: started.resolve, released: released.promise };
			// The withdrawal is being recorded, so s1 is still queued when the turn chooses it.
			const taking = taker === "a withdrawal" ? conversation.withdrawInput("s1") : undefined;
			if (taking) await started.promise;
			reservation.cancel();
			await deciding.promise;
			released.resolve();
			if (taking) expect((await taking)?.message).toBe("s1");
			else expect((await conversation.clearQueue()).steer.map(textOf)).toEqual(["s1", "s2"]);
			decided.resolve();
			await conversation.waitForIdle();

			const { messages } = conversation.state.context;
			expect(messages.filter((message) => message.role === "assistant" && message.stopReason === "error")).toEqual(
				[],
			);
			expect(userTexts(messages)).toEqual(taking ? ["s2"] : []);
			expect(conversation.queue.steer).toEqual([]);
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it("returns the input again to the withdrawal that took it, also once reopened", async () => {
		const { conversation, log, finish } = await queued();
		const taken = { delivery: "steer", message: "s1", images: [IMAGE] };
		expect(await conversation.withdrawInput("s1", { withdrawalId: "take-s1" })).toEqual(taken);
		await conversation.withdrawInput("s2");
		await finish();
		const reopened = (await openConversation({ log })).conversation;
		for (const each of [conversation, reopened]) {
			const before = log.head();
			expect(await each.withdrawInput("s1", { withdrawalId: "take-s1" })).toEqual(taken);
			expect(await each.withdrawInput("s1", { withdrawalId: "another" })).toBeUndefined();
			expect(await each.withdrawInput("s1")).toBeUndefined();
			// Withdrawn without an id, and delivered: nobody's withdrawal took them.
			expect(await each.withdrawInput("s2", { withdrawalId: "take-s1" })).toBeUndefined();
			expect(await each.withdrawInput("f1", { withdrawalId: "take-s1" })).toBeUndefined();
			expect(log.head()).toBe(before);
		}
	});

	it("keeps held input queued when its withdrawal could not be recorded", async () => {
		const { conversation, log } = await held();
		log.rollBackNext = true;
		expect(await observe(conversation.withdrawInput("held-steer"))).toMatchObject({
			status: "rejected",
			reason: { code: "commit_rolled_back" },
		});
		expect(stateOf(conversation, "held-steer")).toBe("accepted");
		expect((await conversation.withdrawInput("held-steer"))?.message).toBe("held steer");
		expect(stateOf(conversation, "held-steer")).toBe("withdrawn");
	});
});
