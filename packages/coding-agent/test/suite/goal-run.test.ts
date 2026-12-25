/**
 * A goal the session keeps going (`start_goal`): how it starts and what refuses it, the turns that follow each other
 * and what they wait for, what ends or stops it, and how it goes on after a failed turn and in a reopened session. Only the timers are fake, and a second goes by at a time, so that
 * the goal starts at most one turn in each.
 */

import {
	type AssistantMessage,
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type ProviderErrorKind,
} from "@hansjm10/volt-ai";
import { WORK_NOTICE_CUSTOM_TYPE } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "../../src/core/extensions/index.ts";
import {
	createGoalMessage,
	formatGoalCheckpoint,
	GOAL_CONTINUE_TEXT,
	GOAL_CUSTOM_TYPE,
	type GoalState,
} from "../../src/core/goal.ts";
import { ClientScope } from "../../src/core/host/client-scope.ts";
import type { ConversationHost } from "../../src/core/host/conversation-host.ts";
import type { PlanningState } from "../../src/core/planning.ts";
import { type IntentContext, intentRegistry, LOCAL_INTENT_PROFILE } from "../../src/core/protocol/intents/index.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import * as nativeTools from "../../src/core/tools/index.ts";
import { createFakeConversation } from "../utilities/fake-conversation-host.ts";
import { type SeedLogBuild, seedSession } from "../utilities/seed-log.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const OBJECTIVE = "Complete the CSV export, with tests and docs";
const ITEMS: GoalState["items"] = [
	{ id: "1", text: "The export writes every column", status: "done", note: "export.test.ts passes" },
	{ id: "2", text: "The docs describe the export", status: "open" },
];
const READY_PLAN: PlanningState = {
	mode: "plan",
	plan: {
		id: "plan-1",
		revision: 1,
		phase: "ready",
		title: "Export",
		summary: "Write the export.",
		steps: [{ id: "step-1", text: "Write it", status: "pending" }],
	},
};

const harnesses: Harness[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
	vi.useRealTimers();
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

async function open(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({
		...options,
		settings: {
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
			...options.settings,
		},
	});
	harnesses.push(harness);
	return harness;
}

function goalOf(sessionId: string, fields: Partial<GoalState> = {}): GoalState {
	return {
		id: "seeded-goal",
		sessionId,
		objective: OBJECTIVE,
		status: "stopped",
		items: ITEMS,
		assumptions: [],
		checks: 0,
		...fields,
	};
}

async function seedGoal({ session }: Harness, fields: Partial<GoalState> = {}): Promise<GoalState> {
	const goal = goalOf(session.sessionId, fields);
	await session.sessionWriter.appendPlanningState({ mode: "build", plan: null, goal });
	return goal;
}

const done = () => fauxAssistantMessage("Done.");
/** A response that fails, with an error of this kind. */
const failing =
	(kind: ProviderErrorKind = "overloaded", message = `${kind}_error`) =>
	() =>
		fauxAssistantMessage("", { stopReason: "error", error: { kind, retryable: kind !== "auth", message } });
const callTool = (name: string, input: object) =>
	fauxAssistantMessage(fauxToolCall(name, { ...input }), { stopReason: "toolUse" });

/** Answer request `index` with what `answers` has there, or "Done.", and record what each request ends with. */
function answer(
	harness: Harness,
	answers: Array<(() => AssistantMessage | Promise<AssistantMessage>) | undefined> = [],
) {
	const requests: string[] = [];
	harness.setResponses(
		Array.from({ length: 60 }, (_, index) => (context: Context) => {
			requests.push(getMessageText(context.messages.at(-1)));
			return (answers[index] ?? done)();
		}),
	);
	return requests;
}

/** A response that waits for `release`, and says when it was asked for. */
function held(response = done) {
	const asked = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		asked: asked.promise,
		release: () => released.resolve(),
		response: async () => {
			asked.resolve();
			await released.promise;
			return response();
		},
	};
}

/** Let what is under way go on for some rounds of the event loop. */
async function flush(): Promise<void> {
	for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
}

/** Wait for `check`, counted in rounds of the event loop: no time goes by. */
async function until(check: () => boolean): Promise<void> {
	for (let round = 0; round < 100_000 && !check(); round++) await new Promise((resolve) => setImmediate(resolve));
	expect(check()).toBe(true);
}

/** Let `seconds` go by one at a time, and wait after each for the turn it started. */
async function pass(harness: Harness, seconds = 1): Promise<void> {
	for (let second = 0; second < seconds; second++) {
		vi.advanceTimersByTime(1_000);
		await harness.session.waitForIdle();
		await flush();
	}
}

/** Let `seconds` go by while something holds the conversation. */
async function passHeld(seconds: number): Promise<void> {
	for (let second = 0; second < seconds; second++) {
		vi.advanceTimersByTime(1_000);
		await flush();
	}
}

/** What a local client's intents run on. */
function localClient({ session }: Harness): IntentContext {
	return {
		target: {
			session,
			conversation: createFakeConversation(session).conversation,
			host: {} as ConversationHost,
			client: { id: "tui", move: { kind: "in_place", onMoved: () => {} } },
		},
		services: { abortRun: (target) => target.abort("keyboard_interrupt") },
		profile: LOCAL_INTENT_PROFILE,
	};
}

const startGoal = async (harness: Harness, objective?: string) =>
	intentRegistry.invoke(localClient(harness), "start_goal", objective === undefined ? {} : { objective });

/** Start a goal and wait for its first turn to settle. */
async function started(harness: Harness): Promise<void> {
	await startGoal(harness, OBJECTIVE);
	await harness.session.waitForIdle();
}

const status = ({ session }: Harness) => session.planningState.goal?.status;

function goalMessages({ sessionManager }: Harness): Array<{ text: string; display: boolean }> {
	return sessionManager
		.getEntries()
		.flatMap((entry) =>
			entry.type === "custom_message" && entry.customType === GOAL_CUSTOM_TYPE
				? [{ text: getMessageText(entry), display: entry.display }]
				: [],
		);
}

describe("starting a goal", () => {
	it.each(["build", "plan"] as const)("starts it from %s mode, its first turn claimed", async (mode) => {
		const harness = await open();
		await harness.session.setAgentMode(mode);
		const requests = answer(harness);
		await startGoal(harness, OBJECTIVE);
		expect(harness.session.operation).toBe("turn");
		expect(harness.session.planningState).toMatchObject({
			mode: "build",
			goal: { objective: OBJECTIVE, status: "active", items: [] },
		});
		await harness.session.waitForIdle();
		expect(requests).toEqual([formatGoalCheckpoint(harness.session.planningState.goal!)]);
	});

	it.each(["stopped", "incomplete"] as const)("resumes a goal that is %s, with its outcomes", async (earlier) => {
		const harness = await open();
		const goal = await seedGoal(harness, {
			status: earlier,
			...(earlier === "incomplete" ? { reason: "no progress" } : {}),
		});
		const requests = answer(harness);
		await startGoal(harness);
		expect(harness.session.operation).toBe("turn");
		expect(harness.session.planningState.goal).toMatchObject({ id: goal.id, status: "active", items: ITEMS });
		await harness.session.waitForIdle();
		expect(requests).toEqual([formatGoalCheckpoint(goal)]);
		expect(requests[0]).toContain(ITEMS[1]!.text);
	});

	it.each<{
		name: string;
		goal?: Partial<GoalState>;
		options?: HarnessOptions;
		objective?: string;
		reason: string;
	}>([
		{ name: "without a model", goal: {}, options: { selectModel: false }, objective: "Other", reason: "No model" },
		{ name: "while a goal is active", goal: { status: "active" }, objective: "Other", reason: "already active" },
		{ name: "to resume an active goal", goal: { status: "active" }, reason: "already active" },
		{ name: "to resume a complete goal", goal: { status: "complete" }, reason: "this one is complete" },
		{ name: "to resume without a goal", reason: "no goal to resume" },
		{
			name: "an objective of 8,001 characters",
			goal: {},
			objective: "x".repeat(8_001),
			reason: '"objective" must have 1 to 8000 characters',
		},
	])("refuses $name, and keeps what was there", async ({ goal, options, objective, reason }) => {
		const harness = await open(options);
		if (goal) await seedGoal(harness, goal);
		const requests = answer(harness);
		const before = { branch: harness.sessionManager.getBranch(), planning: harness.session.planningState };
		await expect(startGoal(harness, objective)).rejects.toThrow(reason);
		await pass(harness, 2);
		expect({ branch: harness.sessionManager.getBranch(), planning: harness.session.planningState }).toEqual(before);
		expect(harness.session.isBusy).toBe(false);
		expect(requests).toEqual([]);
	});

	it("refuses while a plan is open, and keeps it", async () => {
		const harness = await open();
		await harness.session.sessionWriter.appendPlanningState(READY_PLAN);
		const requests = answer(harness);
		const before = { branch: harness.sessionManager.getBranch(), planning: harness.session.planningState };
		await expect(startGoal(harness, OBJECTIVE)).rejects.toThrow("plan");
		await pass(harness, 2);
		expect({ branch: harness.sessionManager.getBranch(), planning: harness.session.planningState }).toEqual(before);
		expect(requests).toEqual([]);
	});

	it("takes an objective of 8,000 characters", async () => {
		const harness = await open();
		answer(harness);
		const objective = "x".repeat(8_000);
		await startGoal(harness, objective);
		expect(harness.session.planningState.goal).toMatchObject({ objective, status: "active" });
	});

	it("refuses a second start while the first is starting", async () => {
		const harness = await open();
		const requests = answer(harness);
		const first = startGoal(harness, OBJECTIVE);
		await expect(startGoal(harness, "Other")).rejects.toThrow("already starting");
		await first;
		await harness.session.waitForIdle();
		expect(requests).toEqual([formatGoalCheckpoint(harness.session.planningState.goal!)]);
		expect(harness.session.planningState.goal).toMatchObject({ objective: OBJECTIVE, status: "active" });
		expect(goalMessages(harness)).toHaveLength(1);
	});

	it("refuses while a run is going, and keeps an earlier goal", async () => {
		const harness = await open();
		const earlier = await seedGoal(harness);
		const turn = held();
		answer(harness, [turn.response]);
		const run = harness.session.prompt("Hello");
		await turn.asked;
		const branch = harness.sessionManager.getBranch();
		for (const objective of ["Other", undefined]) {
			await expect(startGoal(harness, objective)).rejects.toThrow("only while nothing runs");
		}
		expect(harness.sessionManager.getBranch()).toEqual(branch);
		expect(harness.session.planningState.goal).toEqual(earlier);
		turn.release();
		await run;
	});

	it("does not count an earlier turn that settles only now", async () => {
		const harness = await open();
		const turn = held();
		const requests = answer(harness, [turn.response]);
		const run = harness.session.prompt("Hello");
		await turn.asked;
		const settled = Promise.withResolvers<void>();
		const { _bash: bash } = harness.session as unknown as { _bash: { flushPending(): Promise<void> } };
		vi.spyOn(bash, "flushPending").mockImplementationOnce(() => settled.promise);
		turn.release();
		await until(() => !harness.session.isBusy);
		const start = startGoal(harness, OBJECTIVE);
		await flush();
		expect(status(harness)).toBeUndefined();
		settled.resolve();
		await Promise.all([run, start]);
		await harness.session.waitForIdle();
		await pass(harness, 4);
		expect(status(harness)).toBe("active");
		await pass(harness, 3);
		expect(status(harness)).toBe("incomplete");
		expect(requests).toHaveLength(1 + 5);
	});
});

describe("the turns of a goal", () => {
	it("follow each other, and end as incomplete after five without progress", async () => {
		const harness = await open();
		const requests = answer(harness);
		await started(harness);
		const checkpoint = formatGoalCheckpoint(harness.session.planningState.goal!);
		for (let turn = 2; turn <= 5; turn++) {
			await pass(harness);
			expect(requests).toHaveLength(turn);
			expect(status(harness)).toBe("active");
		}
		await pass(harness, 10);
		expect(requests).toEqual([checkpoint, ...Array.from({ length: 4 }, () => GOAL_CONTINUE_TEXT)]);
		expect(harness.session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: "no progress in 5 turns in a row",
		});
		const messages = goalMessages(harness);
		expect(messages.map(({ display }) => display)).toEqual([true, false, false, false, false, true]);
		expect(messages[0]!.text).toBe(checkpoint);
		expect(messages.at(-1)!.text).toBe(
			"The goal ended as incomplete: no progress in 5 turns in a row.\n\n/goal resumes it.",
		);

		await startGoal(harness);
		await harness.session.waitForIdle();
		await pass(harness);
		expect(status(harness)).toBe("active");
		expect(requests.slice(5)).toEqual([checkpoint, GOAL_CONTINUE_TEXT]);
		expect(goalMessages(harness).slice(6)).toEqual([
			{ text: checkpoint, display: true },
			{ text: GOAL_CONTINUE_TEXT, display: false },
		]);
	});

	it.each(["agent_start", "message_start"] as const)(
		"hold the objective after the first was stopped at its %s",
		async (event) => {
			let aborted = false;
			const abortOnce = (_event: unknown, ctx: ExtensionContext) => {
				if (aborted) return;
				aborted = true;
				ctx.abort();
			};
			const harness = await open({
				extensionFactories: [
					(volt) => {
						if (event === "agent_start") volt.on("agent_start", abortOnce);
						else volt.on("message_start", abortOnce);
					},
				],
			});
			const objectives: boolean[] = [];
			harness.setResponses(
				Array.from({ length: 10 }, () => (context: Context) => {
					objectives.push(context.messages.some((message) => getMessageText(message).includes(OBJECTIVE)));
					return done();
				}),
			);
			await started(harness);
			expect(aborted).toBe(true);
			await pass(harness, 4);
			expect(status(harness)).toBe("active");
			expect(objectives.length).toBeGreaterThanOrEqual(3);
			expect(objectives).not.toContain(false);
			const checkpoint = formatGoalCheckpoint(harness.session.planningState.goal!);
			expect(goalMessages(harness).filter(({ display }) => display)).toEqual([{ text: checkpoint, display: true }]);
		},
	);

	it("end once the goal is finished", async () => {
		const harness = await open({ createSession: createAgentSession });
		const outcome = { id: "1", status: "done", note: "export.test.ts passes" };
		const requests = answer(harness, [
			() => callTool("update_goal", { add: [ITEMS[0]!.text], update: [outcome], finish: true }),
			// The session that checks the goal finds no gap.
			() => callTool("report_goal_gaps", { gaps: [] }),
		]);
		await started(harness);
		expect(status(harness)).toBe("complete");
		expect(requests).toHaveLength(3);
		await pass(harness, 5);
		expect(requests).toHaveLength(3);
	});

	it("are started by messages no extension can send", async () => {
		let api: ExtensionAPI | undefined;
		const harness = await open({
			extensionFactories: [
				(volt) => {
					api = volt;
				},
			],
		});
		const errors: string[] = [];
		await harness.session.attachExtensionClient({
			id: "observer",
			mode: "print",
			onError: ({ error }) => errors.push(error),
		}).ready;
		api!.sendMessage({ customType: GOAL_CUSTOM_TYPE, content: "forged", display: true });
		await flush();
		expect(errors).toEqual([expect.stringContaining(`Custom messages of type ${GOAL_CUSTOM_TYPE} are the host's`)]);
		expect(goalMessages(harness)).toEqual([]);
	});

	describe("without progress", () => {
		let api: ExtensionAPI | undefined;
		const extension = (volt: ExtensionAPI) => {
			api = volt;
		};
		const add = { add: ["The export writes every column"] };
		it.each<{
			name: string;
			/** What answers the first request after four idle turns. */
			response?: () => AssistantMessage;
			/** What starts that turn, unless the goal does. */
			prompt?: (harness: Harness) => Promise<unknown>;
			/** The turns the goal has after it. */
			more: number;
		}>([
			{ name: "start over after a change of the goal", response: () => callTool("update_goal", add), more: 5 },
			{ name: "start over once the user spoke", prompt: ({ session }) => session.prompt("Go on"), more: 5 },
			{
				name: "go on over a message an extension sent",
				prompt: async () => api!.sendUserMessage("Go on"),
				more: 0,
			},
			{
				name: "go on over a refused change",
				response: () => callTool("update_goal", { update: [{ id: "9", status: "open" }] }),
				more: 0,
			},
		])("$name", async ({ response, prompt, more }) => {
			const harness = await open({ extensionFactories: [extension] });
			const requests = answer(harness, [undefined, undefined, undefined, undefined, response]);
			await started(harness);
			for (let turn = 2; turn <= 4; turn++) await pass(harness);
			expect(requests).toHaveLength(4);
			if (prompt) {
				await prompt(harness);
				await flush();
				await harness.session.waitForIdle();
			} else await pass(harness);
			// The answer to a tool call's result is a request of the same turn.
			const spent = requests.length;
			expect(spent).toBe(response ? 6 : 5);
			await pass(harness, 20);
			expect(requests).toHaveLength(spent + more);
			expect(status(harness)).toBe("incomplete");
		});
	});

	it("come after input that arrives as one settles", async () => {
		const harness = await open();
		const requests = answer(harness);
		let sent = false;
		harness.session.subscribe((event) => {
			if (event.type !== "agent_settled" || sent) return;
			sent = true;
			void harness.session.prompt("And the import?");
		});
		await started(harness);
		await pass(harness);
		await pass(harness);
		expect(requests.slice(1, 3)).toEqual(["And the import?", GOAL_CONTINUE_TEXT]);
		expect(status(harness)).toBe("active");
	});

	it("take the messages the user steers them with", async () => {
		const harness = await open();
		const turn = held();
		const requests = answer(harness, [turn.response]);
		await startGoal(harness, OBJECTIVE);
		await turn.asked;
		await harness.session.prompt("Leave the menu", { streamingBehavior: "steer" });
		turn.release();
		await harness.session.waitForIdle();
		expect(requests).toEqual([expect.stringContaining(OBJECTIVE), "Leave the menu"]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(status(harness)).toBe("active");
	});

	describe("wait", () => {
		it.each<[string, (harness: Harness, command: ReturnType<typeof held>) => Promise<() => void>]>([
			[
				"an extension command that ends without a turn",
				async (harness, command) => {
					void harness.session.prompt("/hold");
					await command.asked;
					return command.release;
				},
			],
			["suspended admission", async (harness) => harness.session.suspendAdmission()],
		])("for %s, and look again after a second", async (_name, hold) => {
			const command = held();
			const harness = await open({
				extensionFactories: [
					(volt) => {
						volt.registerCommand("hold", { handler: async () => void (await command.response()) });
					},
				],
			});
			const requests = answer(harness);
			await started(harness);
			const release = await hold(harness, command);
			await passHeld(3);
			expect(requests).toHaveLength(1);
			release();
			await flush();
			expect(requests).toHaveLength(1);
			await pass(harness);
			expect(requests).toEqual([requests[0], GOAL_CONTINUE_TEXT]);
		});

		it("for queued input, until the user's next turn delivered it", async () => {
			const harness = await open();
			const turn = held();
			const requests = answer(harness, [turn.response]);
			await startGoal(harness, OBJECTIVE);
			await turn.asked;
			await harness.session.prompt("Leave the menu", { streamingBehavior: "followUp" });
			// An abort that is not the user's keeps what is queued, and the goal.
			const abort = harness.session.abort();
			turn.release();
			await abort;
			await pass(harness, 3);
			expect(requests).toHaveLength(1);
			expect(status(harness)).toBe("active");
			await harness.session.prompt("Go on");
			await pass(harness);
			expect(requests.slice(1)).toEqual(["Go on", "Leave the menu", GOAL_CONTINUE_TEXT]);
		});
	});

	it("follow one whose message was taken back with the queue", async () => {
		const harness = await open();
		const requests = answer(harness);
		await started(harness);
		const unsubscribe = harness.control.conversation.subscribe((event) => {
			if (event.type !== "queue_changed" || event.queue.steer.length === 0) return;
			unsubscribe();
			void harness.session.withdrawQueue();
		});
		await pass(harness);
		expect(requests).toHaveLength(1);
		expect(status(harness)).toBe("active");
		await pass(harness, 2);
		expect(requests.slice(1)).toContain(GOAL_CONTINUE_TEXT);
	});

	it("belong to no client after the first", async () => {
		const harness = await open();
		const clients: Array<string | undefined> = [];
		const response = () => {
			clients.push(ClientScope.current());
			return done();
		};
		answer(harness, [response, response]);
		// A fake timer would run in the scope of whoever lets the time go by.
		vi.useRealTimers();
		await ClientScope.run("client", () => startGoal(harness, OBJECTIVE));
		await vi.waitFor(() => expect(clients).toEqual(["client", undefined]), { timeout: 20_000 });
	});

	it("end with the session, which leaves no timer of the goal", async () => {
		/** The timers a session leaves that is disposed after `turn`. */
		const timersLeft = async (turn: (harness: Harness) => Promise<void>) => {
			vi.clearAllTimers();
			const harness = await open();
			const requests = answer(harness);
			await turn(harness);
			harness.session.dispose();
			const timers = vi.getTimerCount();
			await passHeld(3);
			expect(requests).toHaveLength(1);
			return timers;
		};
		expect(await timersLeft(started)).toBe(await timersLeft(({ session }) => session.prompt("Hello")));
	});

	describe("while a background job runs", () => {
		/** A goal whose first turn started a job that runs until `finish` resolves or it is cancelled. */
		async function withJob() {
			const finish = Promise.withResolvers<void>();
			const operations: BashOperations = {
				exec: async (_command, _cwd, { signal }) => {
					signal?.addEventListener("abort", () => finish.resolve(), { once: true });
					await finish.promise;
					if (signal?.aborted) throw new Error("aborted");
					return { exitCode: 0 };
				},
			};
			const createDefinitions = nativeTools.createAllToolDefinitions;
			vi.spyOn(nativeTools, "createAllToolDefinitions").mockImplementation((cwd, options) =>
				createDefinitions(cwd, { ...options, bash: { ...options?.bash, operations } }),
			);
			const harness = await open({ initialActiveToolNames: ["bash", "jobs"] });
			const requests = answer(harness, [() => callTool("bash", { command: "npm test", background: true })]);
			await started(harness);
			expect(harness.session.work.running()).toHaveLength(1);
			expect(requests).toHaveLength(2);
			return { harness, requests, finish };
		}

		it("wait five minutes at most", async () => {
			const { harness, requests } = await withJob();
			await pass(harness, 299);
			expect(requests).toHaveLength(2);
			await pass(harness, 2);
			expect(requests.slice(2)).toEqual([GOAL_CONTINUE_TEXT]);
		});

		it("follow the turn a finished job starts", async () => {
			const { harness, requests, finish } = await withJob();
			await pass(harness, 3);
			finish.resolve();
			await until(() => requests.length === 3);
			await harness.session.waitForIdle();
			expect(
				harness.session.messages.filter(
					(message) => message.role === "custom" && message.customType === WORK_NOTICE_CUSTOM_TYPE,
				),
			).toHaveLength(1);
			await pass(harness);
			expect(requests.slice(3)).toEqual([GOAL_CONTINUE_TEXT]);
		});

		it("go on within a second once it is cancelled", async () => {
			const { harness, requests } = await withJob();
			await pass(harness, 3);
			const [job] = harness.session.work.running();
			await harness.session.work.cancel(job!.workId);
			await harness.session.work.waitForIdle();
			expect(requests).toHaveLength(2);
			await pass(harness);
			expect(requests.slice(2)).toEqual([GOAL_CONTINUE_TEXT]);
		});
	});
});

describe("stopping a goal", () => {
	/** An answer that ends only as its request is aborted. */
	const running = () => {
		const asked = Promise.withResolvers<AbortSignal | undefined>();
		return {
			asked: asked.promise,
			response: (_context: Context, options: { signal?: AbortSignal } | undefined) =>
				new Promise<AssistantMessage>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					asked.resolve(options?.signal);
				}),
		};
	};
	/** What a goal does as it is aborted. */
	const MOMENTS = {
		"during a turn": async (harness: Harness) => {
			const turn = running();
			harness.setResponses([turn.response, ...Array.from({ length: 10 }, done)]);
			await startGoal(harness, OBJECTIVE);
			await turn.asked;
		},
		"between turns": async (harness: Harness) => {
			harness.setResponses(Array.from({ length: 10 }, done));
			await started(harness);
		},
		"while a request waits to be retried": async (harness: Harness) => {
			harness.setResponses([failing()(), ...Array.from({ length: 10 }, done)]);
			await startGoal(harness, OBJECTIVE);
			await until(() => harness.session.isRetrying);
		},
	};
	const ABORTS = {
		"a stop with an abort": ({ session }: Harness) =>
			Promise.all([session.stopGoal(), session.abort("keyboard_interrupt")]),
		"a stop alone": ({ session }: Harness) => session.stopGoal(),
		"a stop with the retry's abort": async ({ session }: Harness) => {
			const stopped = session.stopGoal();
			session.abortRetry();
			await stopped;
		},
		"the session's own abort": ({ session }: Harness) => session.abort("disposal"),
		"a compaction": ({ session }: Harness) => session.compact(),
		"the abort intent": (harness: Harness) => intentRegistry.invoke(localClient(harness), "abort", {}),
		"the abort intent that takes the queue back": (harness: Harness) =>
			intentRegistry.invoke(localClient(harness), "abort", { withdrawQueued: true }),
		"the abort intent for a compaction": (harness: Harness) =>
			intentRegistry.invoke(localClient(harness), "abort", { operation: "compaction" }),
		"the abort intent for a navigation": (harness: Harness) =>
			intentRegistry.invoke(localClient(harness), "abort", { operation: "navigation" }),
		"the abort_retry intent": (harness: Harness) => intentRegistry.invoke(localClient(harness), "abort_retry", {}),
	};

	it.each<[keyof typeof ABORTS, keyof typeof MOMENTS, "stopped" | "active"]>([
		["a stop with an abort", "during a turn", "stopped"],
		["a stop alone", "between turns", "stopped"],
		["a stop with the retry's abort", "while a request waits to be retried", "stopped"],
		["the session's own abort", "during a turn", "active"],
		["the session's own abort", "between turns", "active"],
		["the session's own abort", "while a request waits to be retried", "active"],
		["a compaction", "while a request waits to be retried", "active"],
		["the abort intent", "during a turn", "stopped"],
		["the abort intent", "between turns", "stopped"],
		["the abort intent that takes the queue back", "during a turn", "stopped"],
		["the abort intent that takes the queue back", "between turns", "stopped"],
		["the abort intent for a compaction", "between turns", "stopped"],
		["the abort intent for a navigation", "between turns", "active"],
		["the abort_retry intent", "while a request waits to be retried", "stopped"],
	])("%s %s leaves it %s", async (abort, moment, expected) => {
		const harness = await open({
			seed: (log) => log.user("What does the export hold?").assistant("The names."),
			settings: {
				retry: { enabled: true, maxRetries: 3, baseDelayMs: 60_000 },
				compaction: { enabled: false, keepRecentTokens: 1 },
			},
		});
		await MOMENTS[moment](harness);
		await ABORTS[abort](harness);
		await harness.session.waitForIdle();
		await flush();
		expect(status(harness)).toBe(expected);
		const asked = harness.faux.state.callCount;
		await pass(harness, 3);
		if (expected === "stopped") expect(harness.faux.state.callCount).toBe(asked);
		else expect(harness.faux.state.callCount).toBeGreaterThan(asked);
		expect(status(harness)).toBe(expected);
		// Only the start shows: the user knows of a stop, and no turn counted as failed.
		expect(goalMessages(harness).filter(({ display }) => display)).toHaveLength(1);
	});

	it.each(["a stop with an abort", "the abort intent"] as const)(
		"lets no settlement start a turn while the stop waits to commit: %s",
		async (abort) => {
			const harness = await open();
			const turn = running();
			harness.setResponses([turn.response, ...Array.from({ length: 10 }, done)]);
			await startGoal(harness, OBJECTIVE);
			const signal = await turn.asked;
			const commit = Promise.withResolvers<void>();
			const { conversation } = harness.control;
			const setPlanning = conversation.setPlanning.bind(conversation);
			vi.spyOn(conversation, "setPlanning").mockImplementationOnce(async (...change) => {
				await commit.promise;
				return setPlanning(...change);
			});
			let answered = false;
			const stopped = ABORTS[abort](harness).then(() => {
				answered = true;
			});
			expect(signal?.aborted).toBe(true);
			await until(() => harness.eventsOfType("agent_settled").length === 1);
			await pass(harness, 3);
			expect(harness.faux.state.callCount).toBe(1);
			expect(answered).toBe(false);
			expect(status(harness)).toBe("active");
			commit.resolve();
			await stopped;
			expect(status(harness)).toBe("stopped");
			await pass(harness, 3);
			expect(harness.faux.state.callCount).toBe(1);
		},
	);

	it("happens as it starts too", async () => {
		const harness = await open();
		const requests = answer(harness);
		const refused = expect(startGoal(harness, OBJECTIVE)).rejects.toThrow("stopped before it started");
		await harness.session.stopGoal();
		await refused;
		await pass(harness, 3);
		expect(harness.session.planningState).toEqual({ mode: "build", plan: null });
		expect(requests).toEqual([]);
	});
});

describe("a failed turn of a goal", () => {
	const MINUTE = 60;

	/** Let `minutes` go by: nothing is asked for before they passed, and one more turn runs then. */
	async function waits(harness: Harness, requests: readonly string[], minutes: number): Promise<void> {
		const before = requests.length;
		await pass(harness, minutes * MINUTE - 1);
		expect(requests, `before ${minutes} minutes passed`).toHaveLength(before);
		await pass(harness);
		expect(requests, `after ${minutes} minutes`).toHaveLength(before + 1);
	}

	it("has the goal wait longer after each in a row, and a minute again after one that did not fail", async () => {
		const harness = await open();
		const failed = Array.from({ length: 7 }, () => failing());
		const requests = answer(harness, [...failed, undefined, failing(), failing()]);
		await started(harness);
		for (const minutes of [1, 2, 4, 8, 15, 15, 15]) await waits(harness, requests, minutes);
		// The eighth turn did not fail, so the next follows it at once.
		expect(requests).toHaveLength(8);
		await pass(harness);
		expect(requests).toHaveLength(9);
		await waits(harness, requests, 1);
		await waits(harness, requests, 2);
		expect(status(harness)).toBe("active");
		expect(goalMessages(harness).filter(({ display }) => display)).toHaveLength(1);
	});

	it("comes after its retries", async () => {
		const harness = await open({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1_000 } } });
		const requests = answer(harness, [failing(), failing()]);
		await startGoal(harness, OBJECTIVE);
		await until(() => harness.session.isRetrying);
		await pass(harness);
		expect(requests).toHaveLength(2);
		await waits(harness, requests, 1);
	});

	it.each(["rate_limit", "overloaded", "server", "network", "timeout", "quota"] as const)(
		"does not count as one without progress when it is %s",
		async (kind) => {
			const harness = await open();
			const failed = Array.from({ length: 6 }, () => failing(kind));
			const requests = answer(harness, [undefined, undefined, ...failed]);
			await started(harness);
			await pass(harness, 2);
			for (const minutes of [1, 2, 4, 8, 15]) await waits(harness, requests, minutes);
			expect(requests).toHaveLength(2 + 6);
			expect(status(harness)).toBe("active");
			// The two turns before them still count: three more end the goal.
			await waits(harness, requests, 15);
			await pass(harness, 10);
			expect(requests).toHaveLength(2 + 6 + 3);
			expect(harness.session.planningState.goal).toMatchObject({
				status: "incomplete",
				reason: "no progress in 5 turns in a row",
			});
		},
	);

	it("counts when it is any other, and the fifth ends the goal at once, with the last one as a reason", async () => {
		const harness = await open();
		const requests = answer(harness, [
			failing("auth"),
			undefined,
			failing("auth"),
			// This one does not count.
			failing(),
			failing("auth"),
			failing("invalid_request", "Unknown tool"),
		]);
		await started(harness);
		await waits(harness, requests, 1);
		await pass(harness);
		expect(requests).toHaveLength(3);
		for (const minutes of [1, 2, 4]) await waits(harness, requests, minutes);
		expect(status(harness)).toBe("active");
		await pass(harness);
		expect(requests).toHaveLength(6);
		const reason = "no progress in 5 turns in a row; the last failure: Unknown tool";
		expect(harness.session.planningState.goal).toMatchObject({ status: "incomplete", reason });
		expect(goalMessages(harness).at(-1)).toEqual({
			text: `The goal ended as incomplete: ${reason}.\n\n/goal resumes it.`,
			display: true,
		});
	});

	it("is cut in the reason to its limit", async () => {
		const harness = await open();
		answer(
			harness,
			Array.from({ length: 5 }, () => failing("auth", `Sign in again: ${"x".repeat(2_000)}`)),
		);
		await started(harness);
		await pass(harness, 15 * MINUTE + 1);
		const { goal } = harness.session.planningState;
		expect(goal).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/^no progress in 5 turns in a row; the last failure: Sign in again: x+…$/),
		});
		expect(goal!.reason).toHaveLength(1_000);
		expect(goalMessages(harness).at(-1)!.text).toBe(
			`The goal ended as incomplete: ${goal!.reason}\n\n/goal resumes it.`,
		);
	});

	it("starts the count over when it changed the goal, and its reason forgets earlier failures", async () => {
		const harness = await open();
		const change = () => callTool("update_goal", { add: ["The export writes every column"] });
		const idle = Array.from({ length: 4 }, () => failing("auth"));
		const requests = answer(harness, [...idle, change, failing()]);
		await started(harness);
		for (const minutes of [1, 2, 4]) await waits(harness, requests, minutes);
		await pass(harness, 8 * MINUTE);
		expect(requests).toHaveLength(6);
		// It failed all the same: a fifth failure in a row.
		await waits(harness, requests, 15);
		await pass(harness, 3);
		expect(status(harness)).toBe("active");
		await pass(harness, 3);
		expect(requests).toHaveLength(6 + 5);
		expect(harness.session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: "no progress in 5 turns in a row",
		});
	});

	it("counts once when an extension fails the delivery of its message", async () => {
		const harness = await open({
			extensionFactories: [
				(volt) => {
					volt.on("message_end", ({ message }) =>
						message.role === "custom" && message.content === GOAL_CONTINUE_TEXT
							? { message: { role: "user", content: "Another role", timestamp: 1 } }
							: undefined,
					);
				},
			],
		});
		const requests = answer(harness);
		await started(harness);
		const turns = () => harness.eventsOfType("agent_settled").length;
		expect(turns()).toBe(1);
		await pass(harness);
		expect(turns()).toBe(2);
		for (const [index, minutes] of [1, 2, 4].entries()) {
			await pass(harness, minutes * MINUTE - 1);
			expect(turns()).toBe(2 + index);
			await pass(harness);
			expect(turns()).toBe(3 + index);
		}
		// The first turn made no progress either, so four failures end the goal, without another wait.
		await pass(harness);
		expect(requests).toHaveLength(1);
		expect(harness.session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/^no progress in 5 turns in a row; the last failure: .*message_end/s),
		});
	});

	it("counts once when it could not start, as without a model", async () => {
		const harness = await open();
		const requests = answer(harness);
		await started(harness);
		vi.spyOn(harness.session, "model", "get").mockReturnValue(undefined);
		// Four such turns after the first one end the goal: at 1 s, and after 1, 2, and 4 minutes.
		await pass(harness, 7 * MINUTE);
		expect(status(harness)).toBe("active");
		await pass(harness, 2);
		expect(requests).toHaveLength(1);
		expect(harness.session.planningState.goal).toMatchObject({
			status: "incomplete",
			reason: expect.stringMatching(/^no progress in 5 turns in a row; the last failure: No model selected/),
		});
	});
});

describe("a goal the log left active", () => {
	/** Open a session whose last host was lost while it worked on a goal, with that host's queued goal message. */
	async function reopen(options: { goal?: Partial<GoalState>; inputs?: SeedLogBuild } & HarnessOptions = {}) {
		const { goal, inputs, ...harnessOptions } = options;
		const sessionManager = SessionManager.inMemory();
		const seeded = goalOf(sessionManager.getSessionId(), { status: "active", ...goal });
		await sessionManager.logWriter.appendPlanningState({ mode: "build", plan: null, goal: seeded });
		await sessionManager.logWriter.appendCustomMessageEntry(GOAL_CUSTOM_TYPE, formatGoalCheckpoint(seeded), true);
		await sessionManager.logWriter.queueHostMessages("steer", [createGoalMessage(GOAL_CONTINUE_TEXT, false)]);
		if (inputs) await seedSession(sessionManager, inputs);
		return open({ sessionManager, ...harnessOptions });
	}

	const queuedInput: SeedLogBuild = (seed) =>
		seed.clientInput("queued", "follow_up", { message: "And the import?" }, { queued: "follow_up" });

	it("goes on once the recovered input has run", async () => {
		const harness = await reopen({ inputs: queuedInput });
		const requests = answer(harness);
		await pass(harness, 3);
		expect(harness.session.runsGoal).toBe(false);
		expect(requests).toEqual([]);

		await harness.session.resumeRecoveredClientInputs();
		expect(requests).toEqual(["And the import?"]);
		expect(harness.session.runsGoal).toBe(true);
		await pass(harness);
		expect(requests).toEqual(["And the import?", GOAL_CONTINUE_TEXT]);
		expect(requests[1]).toContain("Check the current state before you repeat anything");
		expect(status(harness)).toBe("active");
		// Nothing says that it stopped, and the message the last host queued is not sent beside its own.
		expect(goalMessages(harness).map(({ display }) => display)).toEqual([true, false]);
		// The turns without progress count from the start.
		await pass(harness, 10);
		expect(requests).toHaveLength(1 + 5);
		expect(status(harness)).toBe("incomplete");
	});

	it("goes on after recovered input that a hook failed", async () => {
		const harness = await reopen({
			inputs: queuedInput,
			extensionFactories: [
				(volt) => {
					volt.on("message_end", ({ message }) =>
						message.role === "user" ? { message: fauxAssistantMessage("Another role") } : undefined,
					);
				},
			],
		});
		const requests = answer(harness);
		await expect(harness.session.resumeRecoveredClientInputs()).rejects.toThrow("cannot change the role");
		await pass(harness);
		expect(requests).toEqual([GOAL_CONTINUE_TEXT]);
	});

	it("waits until input with an ambiguous outcome is discarded", async () => {
		const harness = await reopen({
			inputs: (seed) => seed.clientInput("lost", "prompt", { message: "Deploy it" }, { states: ["started"] }),
		});
		const requests = answer(harness);
		await expect(harness.session.resumeRecoveredClientInputs()).rejects.toThrow("client_input_outcome_ambiguous");
		await pass(harness, 3);
		expect(harness.session.runsGoal).toBe(false);
		expect(requests).toEqual([]);

		await harness.session.discardAmbiguousClientInput("lost");
		await harness.session.resumeRecoveredClientInputs();
		expect(harness.session.runsGoal).toBe(true);
		await pass(harness);
		expect(requests).toEqual([GOAL_CONTINUE_TEXT]);
	});

	it("does not go on when it is stopped while the recovered input runs", async () => {
		const harness = await reopen({ inputs: queuedInput });
		const turn = held();
		const requests = answer(harness, [turn.response]);
		const recovery = harness.session.resumeRecoveredClientInputs();
		await turn.asked;
		const commit = Promise.withResolvers<void>();
		const { conversation } = harness.control;
		const setPlanning = conversation.setPlanning.bind(conversation);
		vi.spyOn(conversation, "setPlanning").mockImplementationOnce(async (...change) => {
			await commit.promise;
			return setPlanning(...change);
		});
		const stopped = harness.session.stopGoal();
		turn.release();
		await recovery;
		await pass(harness, 3);
		expect(status(harness)).toBe("active");
		expect(harness.session.runsGoal).toBe(false);
		commit.resolve();
		await stopped;
		expect(status(harness)).toBe("stopped");
		await pass(harness, 3);
		expect(requests).toEqual(["And the import?"]);
	});

	it.each<{ name: string; goal: Partial<GoalState>; becomes: GoalState["status"] }>([
		{ name: "the user stopped", goal: { status: "stopped" }, becomes: "stopped" },
		{ name: "ended as incomplete", goal: { status: "incomplete", reason: "no progress" }, becomes: "incomplete" },
		{ name: "is another session's", goal: { sessionId: "another-session" }, becomes: "stopped" },
	])("does not go on with one that $name", async ({ goal, becomes }) => {
		const harness = await reopen({ goal });
		const requests = answer(harness);
		await harness.session.resumeRecoveredClientInputs();
		await pass(harness, 3);
		expect(status(harness)).toBe(becomes);
		expect(harness.session.runsGoal).toBe(false);
		expect(requests).toEqual([]);
	});
});
