/**
 * Queued input leaves the queue only once its outcome is recorded: clearing
 * the queue, settling an input, fencing a turn's host input, and withdrawing
 * host input. When the record fails, the call rejects and the input stays
 * queued in its place, so the log and the queue never disagree: it is
 * delivered once, and its sender learns that. Meanwhile the input starts no
 * turn, a turn waits for the outcome before it decides on its input, and one
 * that had already chosen the input is refused its delivery.
 */

import { type Context, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import type { Conversation } from "../../src/conversation/conversation.ts";
import { fold } from "../../src/conversation/fold.ts";
import { InMemoryConversationLog } from "../../src/conversation/in-memory-log.ts";
import type { ConversationLogAppend, ConversationLogAppendResult } from "../../src/conversation/log.ts";
import type { AgentMessage } from "../../src/types.ts";
import { deferred, openConversation, readLog, textOf } from "./conversation-test-utils.ts";

/** A log whose next append rolls back once `rollBackNext` is set, or waits for its hold. */
class ControlledLog extends InMemoryConversationLog {
	rollBackNext = false;
	private held: { readonly started: () => void; readonly released: Promise<boolean> } | undefined;

	/** Hold the next append until `release()`; `release(true)` rolls it back. */
	holdNext(): { readonly started: Promise<void>; release(rollBack?: boolean): void } {
		const started = deferred();
		const released = Promise.withResolvers<boolean>();
		this.held = { started: started.resolve, released: released.promise };
		return { started: started.promise, release: (rollBack = false) => released.resolve(rollBack) };
	}

	override async append(batch: ConversationLogAppend): Promise<ConversationLogAppendResult> {
		const held = this.held;
		this.held = undefined;
		if (held) {
			held.started();
			if (await held.released) this.rollBackNext = true;
		}
		if (this.rollBackNext) {
			this.rollBackNext = false;
			return { status: "rolled_back", error: new Error("Injected rollback") };
		}
		return await super.append(batch);
	}
}

function note(content: string): AgentMessage {
	return { role: "custom", customType: "note", content, display: true, timestamp: 1 };
}

/** The texts of the messages each request after the first delivered, users and host notes alike. */
function deliveredTexts(context: Context): string[] {
	return (context.messages as AgentMessage[])
		.filter((message) => message.role === "user" || message.role === "custom")
		.map(textOf);
}

/** A run that waits in its first request. */
async function running() {
	const log = new ControlledLog("queue-outcomes");
	const asked = deferred();
	const reply = deferred();
	const requests: string[][] = [];
	const { conversation, faux } = await openConversation({ log });
	faux.setResponses([
		async () => {
			asked.resolve();
			await reply.promise;
			return fauxAssistantMessage("reply 1");
		},
		...[2, 3, 4, 5].map((count) => (context: Context) => {
			requests.push(deliveredTexts(context));
			return fauxAssistantMessage(`reply ${count}`);
		}),
	]);
	await conversation.prompt({ clientMessageId: "p1", message: "p1" });
	await asked.promise;
	return {
		conversation,
		log,
		requests,
		finish: async () => {
			reply.resolve();
			await conversation.waitForIdle();
		},
	};
}

/**
 * An idle conversation a reservation holds, so input waits. `start()` frees it: a turn starts for waking input. With
 * `pause`, its first decision waits once it chose its input, which it has not leased yet, until `decide()`.
 */
async function idle(options: { readonly pause?: boolean } = {}) {
	const log = new ControlledLog("queue-outcomes-idle");
	const deciding = deferred();
	const decided = deferred();
	let paused = options.pause !== true;
	const requests: string[][] = [];
	const { conversation, faux } = await openConversation({
		log,
		policy: {
			nextAction: async () => {
				if (paused) return undefined;
				paused = true;
				deciding.resolve();
				await decided.promise;
				return undefined;
			},
		},
	});
	faux.setResponses(
		[1, 2, 3].map((count) => (context: Context) => {
			requests.push(deliveredTexts(context));
			return fauxAssistantMessage(`reply ${count}`);
		}),
	);
	const reservation = conversation.reserve();
	return {
		conversation,
		log,
		requests,
		start: () => reservation.cancel(),
		deciding: deciding.promise,
		decide: decided.resolve,
		finish: async () => {
			decided.resolve();
			await conversation.waitForIdle();
		},
	};
}

function stateOf(conversation: Conversation, clientMessageId: string): string | undefined {
	return conversation.state.clientInputs.inputs.get(clientMessageId)?.state;
}

/** No run failed. */
function runErrors(conversation: Conversation): string[] {
	return conversation.state.context.messages.flatMap((message) =>
		message.role === "assistant" && message.stopReason === "error" ? [message.error?.message ?? "?"] : [],
	);
}

/** Wait until a turn that goes on has leased its input and asked to commit it. */
const settleDelivery = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("queued input leaves the queue once its outcome is recorded", () => {
	it("leaves the queue as it was when a clear cannot be recorded, and settling another input queues nothing twice", async () => {
		const { conversation, log, requests, finish } = await running();
		const s1 = await conversation.steer({ clientMessageId: "s1", message: "s1" });
		await conversation.followUp({ clientMessageId: "f1", message: "f1" });
		await conversation.admitInput("prompt", { clientMessageId: "command", message: "/run" }, { deliver: false });

		log.rollBackNext = true;
		await expect(conversation.clearQueue()).rejects.toMatchObject({ code: "commit_rolled_back" });
		expect([conversation.queue.steer.map(textOf), conversation.queue.followUp.map(textOf)]).toEqual([["s1"], ["f1"]]);
		await conversation.settleClientInput("command", { state: "completed" });
		expect([conversation.queue.steer.map(textOf), conversation.queue.followUp.map(textOf)]).toEqual([["s1"], ["f1"]]);

		await finish();
		expect(requests).toEqual([
			["p1", "s1"],
			["p1", "s1", "f1"],
		]);
		await expect(s1.completion).resolves.toMatchObject({ state: "completed" });
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("does not deliver input a turn chose before its clear was recorded", async () => {
		const { conversation, log, requests, start, deciding, decide, finish } = await idle({ pause: true });
		const s1 = await conversation.steer({ clientMessageId: "s1", message: "s1" });
		await conversation.steer({ clientMessageId: "s2", message: "s2" });
		// The clear keeps it, and the turn delivers it.
		await conversation.queueMessages("steer", [note("notice")]);
		start();
		await deciding;
		const clear = log.holdNext();
		const clearing = conversation.clearQueue({ keepHostInput: true });
		await clear.started;
		decide();
		await settleDelivery();
		clear.release();

		expect((await clearing).steer.map(textOf)).toEqual(["s1", "s2"]);
		await expect(s1.completion).resolves.toEqual({ state: "withdrawn" });
		await finish();
		expect(requests).toEqual([["notice"]]);
		expect(runErrors(conversation)).toEqual([]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("leaves input queued in its place when its settling cannot be recorded", async () => {
		const { conversation, log, requests, finish } = await running();
		await conversation.steer({ clientMessageId: "s1", message: "s1" });
		await conversation.steer({ clientMessageId: "s2", message: "s2" });

		log.rollBackNext = true;
		await expect(conversation.settleClientInput("s1", { state: "withdrawn" })).rejects.toMatchObject({
			code: "commit_rolled_back",
		});
		expect(conversation.queue.steer.map(textOf)).toEqual(["s1", "s2"]);

		await finish();
		expect(requests.at(-1)).toEqual(["p1", "s1", "s2"]);
		expect(["s1", "s2"].map((id) => stateOf(conversation, id))).toEqual(["completed", "completed"]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("does not deliver input a turn chose before its settling was recorded", async () => {
		const { conversation, log, requests, start, deciding, decide, finish } = await idle({ pause: true });
		const s1 = await conversation.steer({ clientMessageId: "s1", message: "s1" });
		await conversation.steer({ clientMessageId: "s2", message: "s2" });
		start();
		await deciding;
		const settle = log.holdNext();
		const settling = conversation.settleClientInput("s1", { state: "failed", error: "handled elsewhere" });
		await settle.started;
		decide();
		await settleDelivery();
		settle.release();

		await settling;
		await expect(s1.completion).resolves.toEqual({ state: "failed", error: "handled elsewhere" });
		await finish();
		expect(requests).toEqual([["s2"]]);
		expect(runErrors(conversation)).toEqual([]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("keeps a turn's host input queued when its fence cannot be recorded", async () => {
		const { conversation, log, requests, finish } = await running();
		const queued = await conversation.queueMessages("steer", [note("late notice")], { turnId: "turn-1" });

		log.rollBackNext = true;
		await expect(conversation.fenceTurn("turn-1")).rejects.toMatchObject({ code: "commit_rolled_back" });
		expect(conversation.queue.steer.map(textOf)).toEqual(["late notice"]);

		await finish();
		expect(requests.at(-1)).toEqual(["p1", "late notice"]);
		await expect(queued.completion).resolves.toMatchObject({ state: "completed" });
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("does not deliver host input a turn chose before its fence was recorded", async () => {
		const { conversation, log, requests, start, deciding, decide, finish } = await idle({ pause: true });
		const queued = await conversation.queueMessages("steer", [note("late notice")], { turnId: "turn-1" });
		await conversation.steer({ clientMessageId: "s1", message: "s1" });
		start();
		await deciding;
		const fence = log.holdNext();
		const fencing = conversation.fenceTurn("turn-1");
		await fence.started;
		decide();
		await settleDelivery();
		fence.release();

		await fencing;
		await expect(queued.completion).resolves.toEqual({ state: "withdrawn" });
		await finish();
		expect(requests).toEqual([["s1"]]);
		expect(runErrors(conversation)).toEqual([]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("keeps host input queued when its withdrawal cannot be recorded", async () => {
		const { conversation, log, requests, finish } = await running();
		const queued = await conversation.queueMessages("steer", [note("notice")]);

		log.rollBackNext = true;
		await expect(conversation.work.withdrawHostInput(queued.clientMessageId)).rejects.toMatchObject({
			code: "commit_rolled_back",
		});
		expect(conversation.queue.steer.map(textOf)).toEqual(["notice"]);

		await finish();
		expect(requests.at(-1)).toEqual(["p1", "notice"]);
		await expect(queued.completion).resolves.toMatchObject({ state: "completed" });
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("does not deliver host input a turn chose before its withdrawal was recorded", async () => {
		const { conversation, log, requests, start, deciding, decide, finish } = await idle({ pause: true });
		const queued = await conversation.queueMessages("steer", [note("notice")]);
		await conversation.steer({ clientMessageId: "s1", message: "s1" });
		start();
		await deciding;
		const withdrawal = log.holdNext();
		const withdrawing = conversation.work.withdrawHostInput(queued.clientMessageId);
		await withdrawal.started;
		decide();
		await settleDelivery();
		withdrawal.release();

		expect(await withdrawing).toBe(true);
		await expect(queued.completion).resolves.toEqual({ state: "withdrawn" });
		await finish();
		expect(requests).toEqual([["s1"]]);
		expect(runErrors(conversation)).toEqual([]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("refuses to settle or withdraw input at once while a turn is committing its delivery", async () => {
		const { conversation, log, requests, start, finish } = await idle();
		const queued = await conversation.queueMessages("steer", [note("notice")]);
		const delivery = log.holdNext();
		start();
		await delivery.started;

		const answers = Promise.all([
			conversation.work.withdrawHostInput(queued.clientMessageId),
			conversation
				.settleClientInput(queued.clientMessageId, { state: "failed", error: "handled elsewhere" })
				.catch((error: { code?: string }) => error.code),
		]);
		const answered = await Promise.race([answers, settleDelivery().then(() => "waiting for the delivery")]);
		delivery.release();
		expect(answered).toEqual([false, "busy"]);

		await expect(queued.completion).resolves.toMatchObject({ state: "completed" });
		await finish();
		expect(requests).toEqual([["notice"]]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	it("drops a prompt whose failure cannot be recorded, as its sender is told it failed", async () => {
		const log = new ControlledLog("queue-outcomes-prompt");
		const { conversation, faux } = await openConversation({
			log,
			policy: {
				messageEnd: async (message, _signal, origin) => {
					if (origin === "delivery" && textOf(message) === "p1") throw new Error("Injected hook failure");
					return undefined;
				},
			},
		});
		const requests: string[][] = [];
		faux.setResponses([
			(context: Context) => {
				requests.push(deliveredTexts(context));
				return fauxAssistantMessage("reply");
			},
		]);
		await conversation.prompt({ clientMessageId: "p1", message: "p1" });
		await conversation.waitForIdle();
		log.rollBackNext = true;
		await expect(
			conversation.settleClientInput("p1", { state: "failed", error: "hook failed" }),
		).rejects.toMatchObject({ code: "commit_rolled_back" });
		await settleDelivery();
		expect(conversation.busy).toBe(false);

		await conversation.prompt({ clientMessageId: "p2", message: "p2" });
		await conversation.waitForIdle();
		expect(requests).toEqual([["p2"]]);
	});

	it.each([
		{ name: "stopping", queued: ["s1"], delivered: [["p1", "s1"]] },
		{
			name: "choosing its next steer",
			queued: ["s1", "s2"],
			delivered: [
				["p1", "s1"],
				["p1", "s1", "s2"],
			],
		},
	])(
		"waits before $name for input whose withdrawal is being recorded, and delivers it when that fails",
		async ({ queued, delivered }) => {
			const { conversation, log, requests, finish } = await running();
			for (const id of queued) await conversation.steer({ clientMessageId: id, message: id });
			let withdrawing: Promise<unknown> | undefined;
			conversation.subscribe((event) => {
				// The reply is recorded, so nothing but the withdrawal is, as the turn decides how to go on.
				if (withdrawing || event.type !== "message_end" || event.message.role !== "assistant") return;
				const withdrawal = log.holdNext();
				withdrawing = conversation.withdrawInput("s1").catch((error: { code?: string }) => error.code);
				void withdrawal.started.then(settleDelivery).then(() => withdrawal.release(true));
			});

			await finish();
			expect(await withdrawing).toBe("commit_rolled_back");
			expect(requests).toEqual(delivered);
			expect(conversation.queue.steer).toEqual([]);
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it.each([
		{ name: "a reply", stopReason: "stop", stops: ["completion"] },
		{ name: "a failed reply", stopReason: "error", stops: [] },
	] as const)(
		"ends as if the input had not been queued when its withdrawal is recorded after $name",
		async ({ stopReason, stops }) => {
			const log = new ControlledLog("queue-outcomes-end");
			const { conversation, faux } = await openConversation({ log });
			const asked = deferred();
			const reply = deferred();
			faux.setResponses([
				async () => {
					asked.resolve();
					await reply.promise;
					return fauxAssistantMessage("reply", {
						stopReason,
						...(stopReason === "error"
							? { error: { kind: "invalid_request", retryable: false, message: "Injected failure" } }
							: {}),
					});
				},
			]);
			let withdrawing: Promise<unknown> | undefined;
			let runs = 0;
			const actions: unknown[] = [];
			conversation.subscribe((event) => {
				if (event.type === "agent_start") runs++;
				if (event.type === "next_action_resolved") actions.push(event.stopReason ?? event.action.type);
				if (withdrawing || event.type !== "message_end" || event.message.role !== "assistant") return;
				const withdrawal = log.holdNext();
				withdrawing = conversation.withdrawInput("s1");
				void withdrawal.started.then(settleDelivery).then(() => withdrawal.release());
			});
			await conversation.prompt({ clientMessageId: "p1", message: "p1" });
			await asked.promise;
			await conversation.steer({ clientMessageId: "s1", message: "s1" });
			reply.resolve();
			await conversation.waitForIdle();

			expect(await withdrawing).toMatchObject({ message: "s1" });
			// Its policy decides on the stop, and no further run starts for the input.
			expect(actions).toEqual(["request", ...stops]);
			expect(runs).toBe(1);
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it("delivers input that arrives while a turn decides to stop, after a clear it waited for", async () => {
		const log = new ControlledLog("queue-outcomes-arrival");
		const deciding = deferred();
		const decided = deferred();
		let decisions = 0;
		const { conversation, faux } = await openConversation({
			log,
			policy: {
				nextAction: async () => {
					if (++decisions !== 2) return undefined;
					deciding.resolve();
					await decided.promise;
					return undefined;
				},
			},
		});
		const asked = deferred();
		const reply = deferred();
		const requests: string[][] = [];
		faux.setResponses([
			async () => {
				asked.resolve();
				await reply.promise;
				return fauxAssistantMessage("reply 1");
			},
			(context: Context) => {
				requests.push(deliveredTexts(context));
				return fauxAssistantMessage("reply 2");
			},
		]);
		await conversation.prompt({ clientMessageId: "p1", message: "p1" });
		await asked.promise;
		await conversation.steer({ clientMessageId: "s1", message: "s1" });
		// The reply ends while the clear is being recorded, so s1 is still queued.
		const clear = log.holdNext();
		const clearing = conversation.clearQueue();
		await clear.started;
		reply.resolve();
		await settleDelivery();
		clear.release();
		expect((await clearing).steer.map(textOf)).toEqual(["s1"]);

		await deciding.promise;
		await conversation.steer({ clientMessageId: "s2", message: "s2" });
		decided.resolve();
		await conversation.waitForIdle();
		expect(requests).toEqual([["p1", "s2"]]);
		expect(conversation.queue.steer).toEqual([]);
		expect(conversation.state).toEqual(fold(await readLog(log)));
	});

	const outcomes: ReadonlyArray<{
		readonly name: string;
		readonly host: boolean;
		readonly decide: (conversation: Conversation, clientMessageId: string) => Promise<unknown>;
	}> = [
		{ name: "a clear", host: false, decide: (conversation) => conversation.clearQueue() },
		{
			name: "a settling",
			host: false,
			decide: (conversation, id) => conversation.settleClientInput(id, { state: "failed", error: "handled" }),
		},
		{ name: "a withdrawal by id", host: false, decide: (conversation, id) => conversation.withdrawInput(id) },
		{ name: "a fence", host: true, decide: (conversation) => conversation.fenceTurn("turn-1") },
		{
			name: "a host input withdrawal",
			host: true,
			decide: (conversation, id) => conversation.work.withdrawHostInput(id),
		},
	];

	it.each(outcomes)(
		"starts no turn for input while $name is being recorded, and delivers it when that fails",
		async ({ host, decide }) => {
			const { conversation, log, requests, start, finish } = await idle();
			const queued = host
				? await conversation.queueMessages("steer", [note("s1")], { turnId: "turn-1" })
				: await conversation.steer({ clientMessageId: "s1", message: "s1" });
			const record = log.holdNext();
			const deciding = decide(conversation, queued.clientMessageId);
			await record.started;
			start();
			expect(conversation.busy).toBe(false);
			record.release(true);

			await expect(deciding).rejects.toMatchObject({ code: "commit_rolled_back" });
			await finish();
			expect(requests).toEqual([["s1"]]);
			await expect(queued.completion).resolves.toMatchObject({ state: "completed" });
			expect(conversation.state).toEqual(fold(await readLog(log)));
		},
	);

	it.each(outcomes)(
		"starts no turn for input a stop left queued when $name cannot be recorded",
		async ({ host, decide }) => {
			const { conversation, log, requests, finish } = await running();
			const queued = host
				? await conversation.queueMessages("steer", [note("s1")], { turnId: "turn-1" })
				: await conversation.steer({ clientMessageId: "s1", message: "s1" });
			conversation.abort();
			await finish();

			log.rollBackNext = true;
			await expect(decide(conversation, queued.clientMessageId)).rejects.toMatchObject({
				code: "commit_rolled_back",
			});
			await settleDelivery();
			expect(conversation.busy).toBe(false);
			expect(requests).toEqual([]);
			expect(conversation.queue.steer.map(textOf)).toEqual(["s1"]);
		},
	);
});
