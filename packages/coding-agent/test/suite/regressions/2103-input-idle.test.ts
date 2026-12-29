import { type AssistantMessage, type Context, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient, type ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getMessageText } from "../harness.ts";
import { createHostHarness } from "../host-harness.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	vi.useRealTimers();
	while (cleanups.length) await cleanups.pop()!();
});

function gate() {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const wait = vi.fn(async () => {
		cleanups.push(release.resolve);
		entered.resolve();
		await release.promise;
	});
	return { entered: entered.promise, release: release.resolve, wait };
}

function handler() {
	const held = gate();
	const extension: ExtensionFactory = (volt) => {
		volt.registerCommand("local", {
			handler: async (args, ctx) => {
				if (args === "wait") await ctx.waitForIdle();
				await held.wait();
			},
		});
		volt.on("input", async ({ text }) => {
			if (text !== "ping") return { action: "continue" };
			await held.wait();
			return { action: "handled" };
		});
	};
	return { ...held, extension };
}

/** Observe the order in which this client actually applies entries and phases. */
function observe(client: ProtocolClient) {
	const inputs: { id: string; state: string; ordinal: number; index: number; idle: boolean }[] = [];
	const phases: { value: NonNullable<ProtocolClient["phase"]>; basedOn: number; index: number; idle: boolean }[] = [];
	let index = 0;
	client.onChange((frame) => {
		index++;
		if (frame?.type === "entry" && frame.entry.type === "client_input_state" && frame.entry.payload) {
			const { clientMessageId, state } = frame.entry.payload;
			inputs.push({ id: clientMessageId, state, ordinal: frame.entry.ordinal, index, idle: client.isIdle() });
		}
		if (frame?.type !== "live") return;
		for (const item of frame.items) {
			if (item.type === "set" && item.value.kind === "phase") {
				phases.push({ value: item.value, basedOn: frame.basedOn, index, idle: client.isIdle() });
			}
		}
	});
	return { client, inputs, phases };
}

type Observer = ReturnType<typeof observe>;

/** Don't poll: advancing fake timers would also run the retry. */
async function whenBoth(observers: Observer[], ready: (client: ProtocolClient) => boolean) {
	await Promise.all(
		observers.map(
			({ client }) =>
				new Promise<void>((resolve) => {
					const check = () => {
						if (!ready(client)) return;
						unsubscribe();
						resolve();
					};
					const unsubscribe = client.onChange(check);
					check();
				}),
		),
	);
}

function waitForBoth(observers: Observer[]) {
	let finished = 0;
	const waits = Promise.allSettled(
		observers.map(async ({ client, phases }) => {
			await client.waitForIdle();
			finished++;
			return phases.at(-1)?.index;
		}),
	);
	return {
		expectPending() {
			for (const { client } of observers) expect(client.isIdle()).toBe(false);
			expect(finished).toBe(0);
		},
		async expectIdleAfter(state: "completed" | "withdrawn", ids: string[]) {
			const expected = observers.map(({ client, inputs, phases }) => {
				const outcomes = inputs.filter((entry) => entry.state === state && ids.includes(entry.id));
				expect(outcomes.map(({ id }) => id).sort()).toEqual([...ids].sort());
				for (const entry of outcomes) expect(entry.idle).toBe(false);
				const last = outcomes.at(-1)!;
				const phase = phases.find(({ index, value }) => index > last.index && !value.busy);
				if (!phase) throw new Error(`No idle phase after ${last.id} was ${state} at ordinal ${last.ordinal}`);
				expect(phase.basedOn).toBeGreaterThanOrEqual(last.ordinal);
				expect(phase.idle).toBe(true);
				expect(client.state.queue).toEqual([]);
				expect(client.isIdle()).toBe(true);
				return { status: "fulfilled", value: phase.index };
			});
			expect(await waits).toEqual(expected);
		},
	};
}

function users(messages: readonly { role: string }[]) {
	return messages.filter(({ role }) => role === "user").map(getMessageText);
}

async function hosted(
	extension?: ExtensionFactory,
	firstResponse?: () => AssistantMessage | Promise<AssistantMessage>,
) {
	const harness = await createHostHarness({ extension, extensionMode: "rpc" });
	cleanups.push(harness.cleanup);
	const conversation = await harness.openStartup();
	const { session } = conversation;
	const client = await createLoopbackClient(harness.host, conversation);
	cleanups.push(() => client.stop());
	const peer = await createLoopbackClient(harness.host, conversation, { anchor: false });
	cleanups.push(() => peer.stop());
	const observers = [observe(client), observe(peer)];
	const requests: string[][] = [];
	const respond = (context: Context) => {
		requests.push(users(context.messages));
		if (requests.length === 1 && firstResponse) return firstResponse();
		return fauxAssistantMessage("answer");
	};
	harness.faux.setResponses([respond, respond]);
	return {
		client,
		observers,
		expectDelivery(...contexts: string[][]) {
			expect(requests).toEqual(contexts);
			expect(harness.faux.state.callCount).toBe(contexts.length);
			expect(users(session.messages)).toEqual(contexts.at(-1) ?? []);
		},
		async expectStored(state: "completed" | "withdrawn", ids: string[]) {
			const stored = await SessionManager.openReadOnly(session.sessionManager.getSessionRef()!);
			for (const id of ids) {
				const record = stored.getClientInput(id);
				expect(record?.state).toBe(state);
				expect(record?.canonicalEntryId).toBeUndefined();
			}
		},
	};
}

async function heldTurn(extension?: ExtensionFactory) {
	const turn = gate();
	const host = await hosted(extension, async () => {
		await turn.wait();
		return fauxAssistantMessage("first reply");
	});
	await host.client.prompt("first");
	await turn.entered;
	for (const { client } of host.observers) expect(client.phase?.busy).toBe(true);
	return { ...host, finish: turn.release };
}

const steering = { type: "steer", message: "steering" } as const;
const followUp = { type: "follow_up", message: "follow-up" } as const;

describe("#2103 idle after the last pending input", () => {
	it.each(["ping", "/local", "/local wait"])("completes %s exactly once without running a turn", async (text) => {
		const handle = handler();
		const { client, observers, expectStored, expectDelivery } = await hosted(handle.extension);
		const options = { clientMessageId: "handled" };
		const pending = client.prompt(text, options);
		await handle.entered;
		for (const { client } of observers) {
			expect(client.state.queue).toMatchObject([{ clientMessageId: "handled", state: "started" }]);
		}
		const waits = waitForBoth(observers);
		waits.expectPending();
		handle.release();
		await pending;
		await expectStored("completed", ["handled"]);
		await waits.expectIdleAfter("completed", ["handled"]);
		expectDelivery();
		expect(handle.wait).toHaveBeenCalledOnce();

		await client.prompt(text, options);
		expect(handle.wait).toHaveBeenCalledOnce();
		expectDelivery();
	});

	it.each(["steer", "followUp"] as const)("waits for a %s hook that outlives the turn", async (streamingBehavior) => {
		const handle = handler();
		const { client, observers, finish, expectStored, expectDelivery } = await heldTurn(handle.extension);
		const pending = client.prompt("ping", { clientMessageId: "late", streamingBehavior });
		await handle.entered;
		const waits = waitForBoth(observers);
		finish();
		await whenBoth(observers, (client) => client.phase?.busy === false);
		for (const { client } of observers) {
			expect(client.state.queue).toMatchObject([{ clientMessageId: "late", state: "started" }]);
		}
		waits.expectPending();
		handle.release();
		await pending;
		await expectStored("completed", ["late"]);
		await waits.expectIdleAfter("completed", ["late"]);
		expectDelivery(["first"]);
	});

	it.each([
		{ name: "steering", queued: [steering] },
		{ name: "follow-up", queued: [followUp] },
		{ name: "both", queued: [followUp, steering] },
	])("withdraws $name after stopping a retry without later delivery", async ({ queued }) => {
		const { client, observers, expectStored, expectDelivery } = await hosted(undefined, () => {
			// Freeze the backoff before the conversation schedules it, not at auto_retry_start.
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			return fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
			});
		});
		await client.prompt("first");
		await whenBoth(observers, (client) => client.phase?.retry?.attempt === 1);
		for (const { type, message } of queued) await client.intent(type, { message }, { intentId: type });
		const ids = queued.map(({ type }) => type);
		const waits = waitForBoth(observers);
		await client.intent("abort_retry");
		await whenBoth(observers, (client) => client.phase?.busy === false);
		for (const { client } of observers) {
			expect(client.state.queue.map(({ clientMessageId }) => clientMessageId)).toEqual(ids);
		}
		waits.expectPending();
		const withdrawn = await client.intent("withdraw_queued");
		expect(withdrawn.result?.messages).toEqual(
			[steering, followUp].filter(({ type }) => ids.includes(type)).map(({ message }) => ({ text: message })),
		);
		await expectStored("withdrawn", ids);
		await waits.expectIdleAfter("withdrawn", ids);
		vi.useRealTimers();
		await client.promptAndWait("fresh");
		expectDelivery(["first"], ["first", "fresh"]);
	});

	it.each(["ping", "/local", "steer", "follow_up"] as const)(
		"keeps the running turn busy through %s",
		async (text) => {
			const handle = handler();
			const { client, observers, finish, expectStored, expectDelivery } = await heldTurn(handle.extension);
			const waits = waitForBoth(observers);
			for (const { phases } of observers) phases.length = 0;
			const withdraw = text === "steer" || text === "follow_up";
			if (withdraw) {
				await client.intent(text, { message: "take back" }, { intentId: "extra" });
				expect((await client.intent("withdraw_queued")).result?.messages).toEqual([{ text: "take back" }]);
			} else {
				const prompt = client.prompt(text, { clientMessageId: "extra", streamingBehavior: "steer" });
				await handle.entered;
				handle.release();
				await prompt;
			}
			const state = withdraw ? "withdrawn" : "completed";
			await expectStored(state, ["extra"]);
			for (const { client, phases } of observers) {
				expect(client.phase?.busy).toBe(true);
				expect(client.state.queue).toEqual([]);
				expect(phases).toEqual([]);
			}
			waits.expectPending();
			finish();
			await whenBoth(observers, (client) => client.phase?.busy === false);
			await waits.expectIdleAfter(state, ["extra"]);
			expectDelivery(["first"]);
		},
	);

	it.each([false, true])("delivers once without redundant phase updates (transformed: %s)", async (transform) => {
		const { client, observers, expectDelivery } = await hosted(
			transform ? (volt) => volt.on("input", () => ({ action: "transform", text: "expanded" })) : undefined,
		);
		await client.promptAndWait("ordinary");
		await Promise.all(observers.map(({ client }) => client.waitForIdle()));
		expectDelivery([transform ? "expanded" : "ordinary"]);
		for (const { phases } of observers) {
			expect(phases.some(({ value }) => value.busy)).toBe(true);
			for (let i = 1; i < phases.length; i++) expect(phases[i]!.value).not.toEqual(phases[i - 1]!.value);
		}
	});
});
