import {
	type AssistantMessage,
	type Context,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
	type ProviderErrorKind,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalEvent } from "../../src/core/goal.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import {
	createHarness,
	getAssistantTexts,
	getMessageText,
	getUserTexts,
	type Harness,
	type HarnessOptions,
} from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
});

async function open(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({
		api: "openai-responses",
		models: [{ id: "unmeasured" }],
		log: "memory",
		checkGoal: async () => [],
		...options,
	});
	harnesses.push(harness);
	return harness;
}

function updateGoal(input: JsonObject): AssistantMessage {
	return fauxAssistantMessage(fauxToolCall("update_goal", input), { stopReason: "toolUse" });
}

/** Record the context of each request a list of responses answers. */
function recorded(contexts: Context[], responses: AssistantMessage[]): FauxResponseStep[] {
	return responses.map((response) => (context: Context) => {
		contexts.push(context);
		return response;
	});
}

const toolNames = (context: Context) => context.tools?.map((tool) => tool.name) ?? [];

const finish = () => updateGoal({ update: [{ id: "1", status: "done", note: "Verified" }], finish: true });
const say = (text: string) => fauxAssistantMessage(text);

/** The events of the goal's host messages, in order. */
function goalEvents({ session }: Harness): GoalEvent[] {
	return session.messages.flatMap((message) =>
		message.role === "custom" && message.customType === "volt-goal"
			? [(message.details as unknown as { event: GoalEvent }).event]
			: [],
	);
}

/** Wait until the goal ended and its last turn settled. */
async function goalEnds({ session }: Harness): Promise<void> {
	await vi.waitFor(() => {
		expect(["complete", "incomplete"]).toContain(session.planningState.goal?.status);
		expect(session.isBusy).toBe(false);
	});
}

describe("a goal's requests", () => {
	it("get Build's tools without questions, and end with a report", async () => {
		const harness = await open({ initialActiveToolNames: ["read", "bash", "request_user_input"] });
		const { session } = harness;
		// The question tool is offered only while a client can answer.
		session.liveState.attach("tui", { acceptsHostRequest: (kind) => kind === "user_input", apply: () => {} });
		await session.attachExtensionClient({ id: "tui", mode: "rpc" }).ready;
		expect(session.getActiveToolNames()).toContain("request_user_input");
		await harness.control.planning.startGoal("Complete the retry fix");
		const contexts: Context[] = [];
		harness.setResponses(
			recorded(contexts, [
				updateGoal({ add: ["A success resets the count"], assumptions: ["The limit stays at 6"] }),
				updateGoal({ update: [{ id: "1", status: "done", note: "The test passes" }], finish: true }),
				fauxAssistantMessage("Everything is done."),
			]),
		);
		await session.prompt("Go");

		expect(toolNames(contexts[0]!)).toEqual(["read", "bash", "update_goal"]);
		expect(contexts[0]!.systemPrompt).toContain("[VOLT GOAL MODE");
		// The report after the check has no tools, and Build mode follows it.
		expect(toolNames(contexts[2]!)).toEqual([]);
		expect(getAssistantTexts(harness).at(-1)).toBe("Everything is done.");
		expect(session.planningState.goal).toMatchObject({ status: "complete", assumptions: ["The limit stays at 6"] });
		expect(session.getActiveToolNames().sort()).toEqual(["bash", "read", "request_user_input"]);
	});

	it("keep the provider's prompt prefix across the goal", async () => {
		const harness = await open();
		const contexts: Context[] = [];
		harness.setResponses(recorded(contexts, [fauxAssistantMessage("Hello")]));
		await harness.session.prompt("Hello");
		await harness.control.planning.startGoal("Complete the retry fix");
		harness.setResponses(
			recorded(contexts, [
				updateGoal({ add: ["Outcome"] }),
				updateGoal({ update: [{ id: "1", status: "done", note: "Verified" }], finish: true }),
				fauxAssistantMessage("Report"),
			]),
		);
		await harness.session.prompt("Go");
		harness.setResponses(recorded(contexts, [fauxAssistantMessage("Bye")]));
		await harness.session.prompt("Bye");

		const prefixes = contexts.map((context) => context.providerPrefix!);
		const [first] = prefixes;
		for (const [index, prefix] of prefixes.entries()) {
			expect(prefix.tools).toEqual(first!.tools);
			expect(prefix.systemPrompt).toBe(first!.systemPrompt);
			const previous = prefixes[index - 1]?.controls ?? [];
			expect(prefix.controls.slice(0, previous.length)).toEqual(previous);
		}
		// Build, the goal, its tool-free report, and Build again.
		expect(
			prefixes.at(-1)!.controls.map(({ active }) => [active.length > 0, active.includes("update_goal")]),
		).toEqual([
			[true, false],
			[true, true],
			[false, false],
			[true, false],
		]);
	});
});

describe("a goal's turns", () => {
	it("follow each other until the goal is complete, and no longer", async () => {
		const harness = await open();
		harness.setResponses([
			updateGoal({ add: ["Outcome"] }),
			say("I have made good progress. Shall I continue?"),
			say("Still going."),
			finish(),
			say("Report"),
		]);
		await harness.session.startGoal("Complete the retry fix");
		await goalEnds(harness);

		expect(goalEvents(harness)).toEqual(["start", "continue", "continue"]);
		expect(getAssistantTexts(harness).at(-1)).toBe("Report");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(harness.session.isBusy).toBe(false);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("give way to the user's input, then go on", async () => {
		const harness = await open();
		const { session } = harness;
		let asked: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type === "agent_settled") asked ??= session.prompt("Use the other API");
		});
		const contexts: Context[] = [];
		harness.setResponses(
			recorded(contexts, [
				say("First step"),
				updateGoal({ add: ["Outcome"], assumptions: ["The other API"] }),
				say("Switched"),
				finish(),
				say("Report"),
			]),
		);
		await session.startGoal("Complete the retry fix");
		await goalEnds(harness);
		await asked;

		expect(getUserTexts(harness)).toEqual(["Use the other API"]);
		expect(getMessageText(contexts[1]!.messages.at(-1))).toBe("Use the other API");
		// One turn for the start, one for the user, one that continues the goal.
		expect(goalEvents(harness)).toEqual(["start", "continue"]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(3);
	});

	it("take steering without stopping the goal", async () => {
		const harness = await open();
		const { session } = harness;
		harness.setResponses([
			async () => {
				await session.steer("Keep the old name");
				return updateGoal({ add: ["Outcome"] });
			},
			say("Noted"),
			finish(),
			say("Report"),
		]);
		await session.startGoal("Complete the retry fix");
		await goalEnds(harness);
		expect(session.planningState.goal?.status).toBe("complete");
		expect(getUserTexts(harness)).toEqual(["Keep the old name"]);
	});

	it("stop once the user stops the goal, also between turns", async () => {
		const harness = await open();
		const { session } = harness;
		let stopped: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type === "agent_settled") stopped ??= session.stopGoal();
		});
		harness.setResponses([say("First step"), say("Never sent")]);
		await session.startGoal("Complete the retry fix");
		await vi.waitFor(() => expect(session.planningState.goal?.status).toBe("stopped"));
		await stopped;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(goalEvents(harness)).toEqual(["start"]);
		expect(harness.getPendingResponseCount()).toBe(1);
	});

	it("go on after input that an extension handled without a turn", async () => {
		const harness = await open({
			extensionFactories: [
				(volt) => {
					volt.registerCommand("note", { handler: () => new Promise((resolve) => setTimeout(resolve, 50)) });
				},
			],
		});
		const { session } = harness;
		let noted: Promise<void> | undefined;
		session.subscribe((event) => {
			if (event.type === "agent_settled") noted ??= session.prompt("/note");
		});
		harness.setResponses([updateGoal({ add: ["Outcome"] }), say("One step"), finish(), say("Report")]);
		await session.startGoal("Complete the retry fix");
		await vi.waitFor(() => expect(session.planningState.goal?.status).toBe("complete"), { timeout: 3_000 });
		await noted;
	});

	it("wait for a background job, whose result wakes the goal", async () => {
		const harness = await open({ initialActiveToolNames: ["bash", "jobs"] });
		const contexts: Context[] = [];
		harness.setResponses(
			recorded(contexts, [
				updateGoal({ add: ["Outcome"] }),
				fauxAssistantMessage(
					fauxToolCall("bash", { command: "sleep 0.3", background: true, description: "Work" }),
					{ stopReason: "toolUse" },
				),
				say("Waiting for the job"),
				finish(),
				say("Report"),
			]),
		);
		await harness.session.startGoal("Complete the retry fix");
		await vi.waitFor(() => expect(contexts).toHaveLength(3));
		await goalEnds(harness);
		expect(contexts[3]!.messages.map(getMessageText).join("\n")).toMatch(/Work \(job \S+\) completed/);
		expect(goalEvents(harness)).toEqual(["start"]);
	});
});

describe("a goal that cannot go on", () => {
	const minute = 60_000;
	afterEach(() => vi.useRealTimers());

	const fail = (kind: ProviderErrorKind) =>
		fauxAssistantMessage("", {
			stopReason: "error",
			error: { kind, retryable: false, message: `${kind} failure` },
		});

	/** Let everything but timers run until `condition` holds. */
	async function until(condition: () => boolean): Promise<void> {
		for (let round = 0; round < 2_000; round++) {
			if (condition()) return;
			await new Promise((resolve) => setImmediate(resolve));
		}
		throw new Error("The condition never held");
	}

	/** A goal whose first turn already ran the first response, on fake timers. */
	async function start(responses: FauxResponseStep[]) {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const harness = await open({ settings: { retry: { enabled: false } } });
		const total = responses.length;
		harness.setResponses(responses);
		const used = () => total - harness.getPendingResponseCount();
		const settled = (count: number) => until(() => used() === count && !harness.session.isBusy);
		await harness.session.startGoal("Complete the retry fix");
		return { harness, used, settled };
	}

	it("waits longer after each failure in a row, and starts over after a success", async () => {
		const { used, settled } = await start([
			updateGoal({ add: ["Outcome"] }),
			...Array.from({ length: 7 }, () => fail("overloaded")),
			say("Back"),
			fail("quota"),
			say("Back again"),
		]);
		// The first turn already ends in a failure.
		await settled(2);
		let count = 2;
		for (const wait of [1, 2, 4, 8, 15, 15]) {
			await vi.advanceTimersByTimeAsync(wait * minute - 1);
			expect(used(), `before ${wait} minutes`).toBe(count);
			await vi.advanceTimersByTimeAsync(1);
			count += 1;
			await settled(count);
		}
		await vi.advanceTimersByTimeAsync(15 * minute);
		await settled(9);
		// The success is followed at once, or after the second it takes to see the conversation free.
		await vi.advanceTimersByTimeAsync(1_000);
		await settled(10);
		await vi.advanceTimersByTimeAsync(minute - 1_000);
		expect(used()).toBe(10);
		await vi.advanceTimersByTimeAsync(1_000);
		await settled(11);
	});

	it("outlasts a usage limit however long it takes", async () => {
		const { harness, used } = await start([
			...Array.from({ length: 30 }, () => fail("quota")),
			updateGoal({ add: ["Outcome"] }),
			finish(),
			say("Report"),
		]);
		const { session } = harness;
		// 30 failures take over six hours at the longest wait.
		for (let round = 0; round < 40 && session.planningState.goal?.status === "active"; round++) {
			await vi.advanceTimersByTimeAsync(15 * minute);
			await until(() => !session.isBusy);
		}
		expect(used()).toBe(33);
		expect(session.planningState.goal?.status).toBe("complete");
	});

	it("ends after five turns without progress, saying why", async () => {
		const { harness, used } = await start([
			updateGoal({ add: ["Outcome"] }),
			...Array.from({ length: 10 }, () => say("Waiting for you.")),
		]);
		const { session } = harness;
		while (session.planningState.goal?.status === "active") {
			await vi.advanceTimersByTimeAsync(100);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await until(() => goalEvents(harness).at(-1) === "end");
		// The first turn added an outcome; the next five changed nothing.
		expect(used()).toBe(7);
		expect(session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: "5 turns in a row made no progress",
			items: [{ status: "open" }],
		});
		expect(session.messages.at(-1)).toMatchObject({
			customType: "volt-goal",
			display: true,
			details: { event: "end", goal: { status: "incomplete" } },
		});
		await vi.advanceTimersByTimeAsync(60 * minute);
		expect(used()).toBe(7);

		// The user can pick it up again.
		harness.setResponses([finish(), say("Report")]);
		await session.startGoal();
		await until(() => session.planningState.goal?.status === "complete" && !session.isBusy);
	});

	it("counts failures that do not pass by themselves, and names the last one", async () => {
		const { harness } = await start(Array.from({ length: 6 }, () => fail("auth")));
		const { session } = harness;
		for (let round = 0; round < 200 && session.planningState.goal?.status === "active"; round++) {
			await vi.advanceTimersByTimeAsync(minute);
			await new Promise((resolve) => setImmediate(resolve));
		}
		expect(session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: "5 turns in a row made no progress; the last one failed: auth failure",
		});
	});

	it("keeps going while the goal or the user moves it", async () => {
		const idle = (count: number) => Array.from({ length: count }, () => say("Thinking."));
		const { harness, used } = await start([
			// Twelve responses in six turns that each add an outcome.
			...Array.from({ length: 12 }, (_, index) =>
				index % 2 === 0 ? updateGoal({ add: [`Outcome ${index / 2 + 1}`] }) : say("One step done."),
			),
			...idle(3),
			async () => {
				await harness.session.followUp("Try the other file");
				return say("Thinking.");
			},
			say("I will."),
			...idle(4),
			updateGoal({
				update: Array.from({ length: 6 }, (_, index) => ({ id: `${index + 1}`, status: "done", note: "Verified" })),
				finish: true,
			}),
			say("Report"),
		]);
		const { session } = harness;
		while (session.planningState.goal?.status === "active") {
			await vi.advanceTimersByTimeAsync(100);
			await new Promise((resolve) => setImmediate(resolve));
		}
		await until(() => !session.isBusy);
		expect(session.planningState.goal?.status).toBe("complete");
		expect(used()).toBe(23);
	});
});

describe("a goal whose session closes", () => {
	/** A stored session whose host stopped it in the goal's first turn. */
	async function interrupted(): Promise<Harness> {
		const harness = await open({ log: "sqlite" });
		const { session } = harness;
		harness.setResponses([
			updateGoal({ add: ["Outcome"] }),
			(_context, options) =>
				new Promise((resolve) => {
					options?.signal?.addEventListener("abort", () => resolve(say("late")), { once: true });
				}),
		]);
		await session.startGoal("Complete the retry fix");
		await vi.waitFor(() => expect(harness.getPendingResponseCount()).toBe(0));
		await session.abort();
		expect(session.planningState.goal?.status).toBe("active");
		return harness;
	}

	/** Reopen the session `harness` had, as another host does. */
	async function reopen(harness: Harness): Promise<Harness> {
		const ref = harness.session.sessionRef!;
		harness.session.dispose();
		await harness.session.waitForClosed();
		return await open({ log: undefined, sessionManager: await SessionManager.open(ref) });
	}

	it("goes on when the session is opened again", async () => {
		const reopened = await reopen(await interrupted());
		reopened.setResponses([finish(), say("Report")]);
		await reopened.session.resumeRecoveredClientInputs();
		await goalEnds(reopened);
		expect(reopened.session.planningState.goal?.status).toBe("complete");
		expect(goalEvents(reopened)).toEqual(["start", "continue"]);
	});

	it("stays stopped when the user stopped it", async () => {
		const source = await interrupted();
		await source.session.stopGoal();
		const reopened = await reopen(source);
		reopened.setResponses([say("Never sent")]);
		await reopened.session.resumeRecoveredClientInputs();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(reopened.getPendingResponseCount()).toBe(1);
		expect(reopened.session.planningState.goal?.status).toBe("stopped");
	});

	it("runs in one session: a fork's copy stops until the user resumes it there", async () => {
		const source = await interrupted();
		const { sessionManager } = source;
		const forked = await SessionManager.createBranched(sessionManager, sessionManager.getLeafId()!);
		const fork = await open({ log: undefined, sessionManager: forked });
		await fork.session.resumeRecoveredClientInputs();
		expect(fork.session.planningState.goal?.status).toBe("stopped");

		fork.setResponses([finish(), say("Report")]);
		await fork.session.startGoal();
		await goalEnds(fork);
		expect(fork.session.planningState.goal).toMatchObject({
			status: "complete",
			sessionId: fork.session.sessionId,
		});
	});
});

describe("a goal's hold on the computer's sleep", () => {
	it("lasts from its start until it ends or stops, across turns", async () => {
		const awake: boolean[] = [];
		const harness = await open({ keepAwake: (value) => awake.push(value) });
		const { session } = harness;
		harness.setResponses([say("One step"), updateGoal({ add: ["Outcome"] }), finish(), say("Report")]);
		await session.startGoal("Complete the retry fix");
		expect(awake).toEqual([true]);
		await goalEnds(harness);
		expect(awake).toEqual([true, false]);

		await harness.control.planning.startGoal("Another");
		await session.stopGoal();
		expect(awake).toEqual([true, false, true, false]);
	});

	it("ends with the session", async () => {
		const awake: boolean[] = [];
		const harness = await open({ keepAwake: (value) => awake.push(value) });
		await harness.control.planning.startGoal("Complete the retry fix");
		harness.session.dispose();
		await harness.session.waitForClosed();
		expect(awake).toEqual([true, false]);
	});
});
