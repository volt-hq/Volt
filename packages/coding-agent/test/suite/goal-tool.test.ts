import {
	type Context,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type ToolCall,
} from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { GoalState } from "../../src/core/goal.ts";
import { PLAN_MAX_SERIALIZED_BYTES } from "../../src/core/planning.ts";
import { isCorrectableRejection } from "../../src/core/tool-rejection.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const OBJECTIVE = "Complete the CSV export, with tests and docs";
const EMOJI = "\u{1f600}";

const harnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

async function open(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

/** A session with an active goal and these fields already committed. */
async function withGoal(fields: Partial<GoalState> = {}, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await open(options);
	const { goal } = await harness.session.startGoal(OBJECTIVE);
	if (Object.keys(fields).length > 0) {
		await harness.session.sessionWriter.appendPlanningState({
			mode: "build",
			plan: null,
			goal: { ...goal!, ...fields },
		});
	}
	return harness;
}

const toolResponse = (...calls: ToolCall[]): FauxResponseStep => fauxAssistantMessage(calls, { stopReason: "toolUse" });

/** Send these update_goal calls one response after another, and return their results. */
async function update(harness: Harness, ...inputs: object[]) {
	const calls = inputs.map((input) => fauxToolCall("update_goal", { ...input }));
	harness.setResponses([...calls.map((call) => toolResponse(call)), fauxAssistantMessage("done")]);
	await harness.session.prompt("Go on");
	const ids = calls.map((call) => call.id);
	return harness.session.messages.flatMap((message) =>
		message.role === "toolResult" && ids.includes(message.toolCallId)
			? [{ isError: message.isError, text: getMessageText(message), details: message.details }]
			: [],
	);
}

function committed(harness: Harness) {
	return {
		entries: harness.sessionManager.getEntries().filter((entry) => entry.type === "planning_state_change"),
		planning: harness.session.planningState,
		events: harness.eventsOfType("planning_state_changed").length,
	};
}

/** The call is refused as one the model can correct, with `error`, and nothing commits. */
async function expectRefused(harness: Harness, input: object, error: string): Promise<void> {
	const before = committed(harness);
	const [result] = await update(harness, input);
	expect(result).toMatchObject({ isError: true, text: expect.stringContaining(error) });
	expect(result!.text).toMatch(/^Nothing was changed: /);
	expect(isCorrectableRejection(result!.details)).toBe(true);
	expect(committed(harness)).toEqual(before);
}

const OPEN: GoalState["items"] = [
	{ id: "1", text: "The export writes every column", status: "open" },
	{ id: "2", text: "The docs describe the export", status: "open" },
];

describe("update_goal", () => {
	it("adds outcomes with running ids, sets their status and note, and records assumptions", async () => {
		const harness = await withGoal();
		const before = committed(harness);
		const results = await update(
			harness,
			{ add: OPEN.map((item) => item.text), assumptions: [" The separator stays a comma "] },
			{
				add: ["The export has a menu entry"],
				update: [
					{ id: "1", status: "done", note: "export.test.ts:\n4 passed" },
					{ id: "3", status: "unfinished", note: "The menu is generated" },
				],
				assumptions: ["The menu stays as it is"],
			},
			{ update: [{ id: "1", status: "open" }] },
		);
		expect(results.map(({ isError, text }) => ({ isError, text }))).toEqual([
			{
				isError: false,
				text: [
					"Outcomes:",
					"- [open] The export writes every column (id: 1)",
					"- [open] The docs describe the export (id: 2)",
					"",
					"Assumptions:",
					"- The separator stays a comma",
				].join("\n"),
			},
			{
				isError: false,
				text: [
					"Outcomes:",
					"- [done] The export writes every column — export.test.ts: 4 passed (id: 1)",
					"- [open] The docs describe the export (id: 2)",
					"- [unfinished] The export has a menu entry — The menu is generated (id: 3)",
					"",
					"Assumptions:",
					"- The separator stays a comma",
					"- The menu stays as it is",
				].join("\n"),
			},
			// Reopened without a note, the outcome loses the evidence it had.
			{ isError: false, text: expect.stringContaining("- [open] The export writes every column (id: 1)\n") },
		]);
		const after = committed(harness);
		expect(after.entries).toHaveLength(before.entries.length + 3);
		expect(after.events).toBe(before.events + 3);
		expect(after.planning).toEqual({
			mode: "build",
			plan: null,
			goal: {
				...before.planning.goal,
				items: [
					...OPEN,
					{
						id: "3",
						text: "The export has a menu entry",
						status: "unfinished",
						note: "The menu is generated",
					},
				],
				assumptions: ["The separator stays a comma", "The menu stays as it is"],
			},
		});
		expect(results.at(-1)!.details).toEqual(after.planning);
	});

	it.each([
		["removes an outcome", { remove: ["1"] }],
		["rewords an outcome", { update: [{ id: "1", status: "open", text: "Something easier" }] }],
	])("has no field that %s", async (_name, input) => {
		const harness = await withGoal({ items: OPEN });
		const before = committed(harness);
		const [result] = await update(harness, input);
		expect(result).toMatchObject({ isError: true, text: expect.stringContaining("additional properties") });
		expect(committed(harness)).toEqual(before);
	});

	it.each<[name: string, input: object, error: string]>([
		["done without evidence", { update: [{ id: "1", status: "done" }] }, "with the evidence as its note"],
		["done with blank evidence", { update: [{ id: "1", status: "done", note: " " }] }, "with the evidence"],
		[
			"done with only the reason it was set aside for",
			{ update: [{ id: "2", status: "done" }] },
			"with the evidence as its note",
		],
		["unfinished without a reason", { update: [{ id: "1", status: "unfinished" }] }, "with the reason as its note"],
		["an unknown outcome", { update: [{ id: "4", status: "open" }] }, 'no outcome with id "4"'],
		[
			"an outcome updated twice",
			{
				update: [
					{ id: "1", status: "open", note: "half" },
					{ id: "1", status: "done", note: "all" },
				],
			},
			"updates outcome 1 twice",
		],
		["a blank outcome", { add: [" "] }, "text must be a non-empty string"],
		["a blank assumption", { assumptions: ["\n"] }, "assumptions[1] must be a non-empty string"],
		["an empty call", {}, "already holds everything"],
		[
			"a call that says what the goal already holds",
			{
				add: ["The export  writes every column"],
				update: [{ id: "2", status: "unfinished", note: "The docs do not build" }],
				assumptions: ["The separator stays a comma"],
			},
			"already holds everything",
		],
		[
			"a valid outcome beside a bad update",
			{ add: ["The export has a menu entry"], update: [{ id: "3", status: "done" }] },
			"outcome 3 can be done only",
		],
	])("refuses %s, and commits nothing", async (_name, input, error) => {
		const harness = await withGoal({
			items: [OPEN[0]!, { ...OPEN[1]!, status: "unfinished", note: "The docs do not build" }],
			assumptions: ["The separator stays a comma"],
		});
		await expectRefused(harness, input, error);
	});

	it("refuses a change when no goal is active", async () => {
		const harness = await withGoal();
		await harness.session.stopGoal();
		const before = committed(harness);
		await expect(harness.session.updateGoal({ add: ["Tested"] })).rejects.toThrow("only while a goal is active");
		expect(committed(harness)).toEqual(before);
	});

	it.each<[name: string, limit: number, input: (size: number) => object, error: string]>([
		["outcomes", 40, (size) => ({ add: Array.from({ length: size }, (_, index) => `Outcome ${index}`) }), "items"],
		["characters of an outcome", 200, (size) => ({ add: [EMOJI.repeat(size)] }), "items[0].text"],
		[
			"assumptions",
			40,
			(size) => ({ assumptions: Array.from({ length: size }, (_, index) => `Assumption ${index}`) }),
			"assumptions",
		],
		["characters of an assumption", 1_000, (size) => ({ assumptions: [EMOJI.repeat(size)] }), "assumptions[0]"],
		[
			"characters of a note",
			1_000,
			(size) => ({ add: ["Tested"], update: [{ id: "1", status: "done", note: EMOJI.repeat(size) }] }),
			"items[0].note",
		],
	])("holds the limit on %s of %i", async (_name, limit, input, error) => {
		const harness = await withGoal();
		await expectRefused(harness, input(limit + 1), error);
		const [result] = await update(harness, input(limit));
		expect(result).toMatchObject({ isError: false });
	});

	it("runs in order with the other calls of its response", async () => {
		const harness = await withGoal(
			{},
			{
				extensionFactories: [
					(volt) => {
						volt.registerTool({
							name: "count_outcomes",
							label: "count outcomes",
							description: "Counts the committed outcomes",
							parameters: Type.Object({}),
							execute: async () => ({
								content: [{ type: "text", text: `${harness.session.planningState.goal?.items.length}` }],
								details: {},
							}),
						});
					},
				],
			},
		);
		const calls = [
			fauxToolCall("update_goal", { add: ["Tested", "Documented"] }),
			fauxToolCall("count_outcomes", {}),
			fauxToolCall("update_goal", { add: ["Listed in the menu"] }),
		];
		harness.setResponses([toolResponse(...calls), fauxAssistantMessage("done")]);
		await harness.session.prompt("Go on");
		const results = harness.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((message) => message.toolCallId)).toEqual(calls.map((call) => call.id));
		expect(getMessageText(results[1])).toBe("2");
		expect(harness.session.planningState.goal?.items.map((item) => item.id)).toEqual(["1", "2", "3"]);
	});
});

describe("the room a goal leaves to end it", () => {
	const refusal = "shorten what the call adds";

	it("lets a goal that is as large as it can grow be stopped and ended", async () => {
		const harness = await open();
		const { session } = harness;
		await session.startGoal(EMOJI.repeat(8_000));
		let added = 0;
		for (let size = 990; size > 0; ) {
			try {
				await session.updateGoal({ assumptions: [`${added}${EMOJI.repeat(size)}`] });
				added++;
			} catch (error) {
				expect(String(error)).toContain(refusal);
				size = Math.floor(size / 2);
			}
		}
		expect(added).toBeGreaterThan(20);
		expect((await session.stopGoal()).goal?.status).toBe("stopped");
		await session.resumeGoal();
		const reason = "\u0001".repeat(1_000);
		expect((await session.endGoalIncomplete(reason)).goal).toMatchObject({ status: "incomplete", reason });
	});

	it("lets a goal over the room only shrink", async () => {
		const harness = await withGoal({
			objective: EMOJI.repeat(8_000),
			items: [{ ...OPEN[0]!, status: "done", note: "x".repeat(900) }],
			assumptions: Array.from({ length: 23 }, (_, index) => `${index}${EMOJI.repeat(990)}`),
		});
		const { planning } = committed(harness);
		const bytes = Buffer.byteLength(JSON.stringify(planning), "utf8");
		expect(bytes).toBeGreaterThan(PLAN_MAX_SERIALIZED_BYTES - 8 * 1024);
		const note = (size: number) => ({ update: [{ id: "1", status: "done", note: "y".repeat(size) }] });
		await expectRefused(harness, note(901), refusal);
		// A call that would pass the bound of the planning state itself is told the same.
		await expectRefused(
			harness,
			{ assumptions: Array.from({ length: 5 }, (_, index) => `new ${index}${EMOJI.repeat(990)}`) },
			refusal,
		);
		const [result] = await update(harness, note(800));
		expect(result).toMatchObject({ isError: false });
		expect((await harness.session.stopGoal()).goal?.status).toBe("stopped");
	});
});

describe("the tools of a goal's requests", () => {
	/** Attach a client that answers questions, which is what offers request_user_input. */
	function answerQuestions(harness: Harness): void {
		harness.session.liveState.attach("tui", {
			acceptsHostRequest: (kind) => kind === "user_input",
			apply: () => {},
		});
	}

	it("replace request_user_input and present with update_goal only while the goal is active", async () => {
		const harness = await open();
		const { session } = harness;
		answerQuestions(harness);
		const build = session.getActiveToolNames();
		expect(build).toContain("request_user_input");
		expect(build).toContain("present");
		expect(build).toContain("bash");
		expect(build).not.toContain("update_goal");
		await session.startGoal(OBJECTIVE);
		const during = session.getActiveToolNames();
		expect(during).toEqual([
			...build.filter((name) => name !== "request_user_input" && name !== "present"),
			"update_goal",
		]);
		expect(session.systemPrompt).toContain("[VOLT GOAL MODE — TRUSTED HOST POLICY]");
		const requests: Context[] = [];
		harness.setResponses([
			(context) => {
				requests.push(context);
				return fauxAssistantMessage("done");
			},
		]);
		await session.prompt("Go on");
		expect(requests.map((context) => context.tools?.map((tool) => tool.name))).toEqual([during]);
		expect(requests[0]!.systemPrompt).toContain("[VOLT GOAL MODE — TRUSTED HOST POLICY]");
		await session.stopGoal();
		expect(session.getActiveToolNames()).toEqual(build);
		expect(session.systemPrompt).not.toContain("VOLT GOAL MODE");
		await session.resumeGoal();
		expect(session.getActiveToolNames()).toEqual(during);
		await session.setAgentMode("plan");
		expect(session.getActiveToolNames()).toContain("update_plan");
		expect(session.getActiveToolNames()).not.toContain("update_goal");
	});

	it.each<[name: string, options: HarnessOptions, select?: string[]]>([
		["selects only read", {}, ["read"]],
		["selects update_goal too, which only a goal offers", {}, ["read", "update_goal"]],
		["allows only read", { allowedToolNames: ["read"] }],
	])("offer update_goal when the user %s", async (_name, options, select) => {
		const harness = await open(options);
		const { session } = harness;
		if (select) session.setActiveToolsByName(select);
		expect(session.getActiveToolNames()).toEqual(["read"]);
		await session.startGoal(OBJECTIVE);
		expect(session.getActiveToolNames()).toEqual(["read", "update_goal"]);
		await session.stopGoal();
		expect(session.getActiveToolNames()).toEqual(["read"]);
	});
});
