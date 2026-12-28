import type { JsonValue } from "@hansjm10/volt-ai";
import {
	type GoalItem,
	type GoalState,
	type MessagePresentation,
	PRESENTATION_MAX_SERIALIZED_BYTES,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	type ToolPresentation,
	type UiNode,
	type UiNodeStyledText,
} from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import {
	createGoal,
	createGoalMessage,
	formatGoalCheckpoint,
	formatGoalEnd,
	type GoalUpdate,
	updatedGoal,
} from "../src/core/goal.ts";
import type { SessionUsageTotals } from "../src/core/session-usage.ts";
import { createUpdateGoalToolDefinition } from "../src/core/tools/goal.ts";
import { BUILTIN_PRESENTERS } from "../src/core/tools/presenters.ts";
import {
	presentCustomMessage,
	presentToolCall,
	serializedBytes,
	type ToolPresentInput,
} from "../src/core/ui/presentation.ts";
import { builtinSessionPresenters } from "./utilities/test-presenters.ts";

const OBJECTIVE = "Complete the CSV export,\nwith tests and docs";
const ITEMS: GoalItem[] = [
	{ id: "1", text: "The export writes every column", status: "done", note: "export.test.ts:\n4 passed" },
	{ id: "2", text: "The docs describe the export", status: "open" },
	{ id: "3", text: "The export has a menu entry", status: "unfinished", note: "The menu is generated" },
];
const ASSUMPTIONS = ["The separator stays a comma", "The menu stays as it is"];
/** 12,345 tokens. */
const CHECK: SessionUsageTotals = { input: 2_000, output: 345, cacheRead: 9_000, cacheWrite: 1_000, cost: 0.04213 };
const CHECK_LINE = "Final check · 12.3k tokens · $0.0421";
/** What only the model is told. */
const MODEL_TEXT = ["TRUSTED HOST", "Write the closing report", "then finish again", "(id:", "Outcomes:\n"];

function goalOf(fields: Partial<GoalState> = {}): GoalState {
	return { ...createGoal(OBJECTIVE, "session-1"), items: ITEMS, assumptions: ASSUMPTIONS, ...fields };
}

/**
 * The finished call as the tool answers it for `goal`, the goal the call left: `check` for a call that had it checked,
 * and `failure` for a check that does not count.
 */
async function called(
	goal: GoalState,
	args: GoalUpdate,
	{ check = CHECK, failure }: { check?: SessionUsageTotals; failure?: string } = {},
): Promise<ToolPresentInput> {
	const result = await createUpdateGoalToolDefinition({
		getPlanningState: () => ({ mode: "build", plan: null, goal }),
		updateGoal: async () => goal,
		finishGoal: async () => (failure === undefined ? { usage: check, goal } : { usage: check, failure }),
	}).execute("call-1", { ...args } as never, undefined, undefined, {} as never);
	const { content, details, isError } = result as typeof result & { isError: boolean };
	return {
		args: { ...args },
		argsComplete: true,
		state: "done",
		result: { content, details: JSON.parse(JSON.stringify(details)), isError, partial: false },
		cwd: process.cwd(),
	};
}

function card(input: ToolPresentInput, maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES): ToolPresentation {
	const presentation = presentToolCall(BUILTIN_PRESENTERS.tool("update_goal"), "update_goal", input, maxBytes);
	for (const text of MODEL_TEXT) expect(JSON.stringify(presentation)).not.toContain(JSON.stringify(text).slice(1, -1));
	return presentation;
}

/** The host's message as the log holds it: JSON data. */
function messageCard(content: string, goal: GoalState, maxBytes = PRESENTATION_MAX_SERIALIZED_BYTES) {
	const message = JSON.parse(JSON.stringify(createGoalMessage(content, goal)));
	const presentation = presentCustomMessage(builtinSessionPresenters().message(message.customType), message, maxBytes);
	expect(presentation).toBeDefined();
	for (const text of MODEL_TEXT) expect(JSON.stringify(presentation)).not.toContain(JSON.stringify(text).slice(1, -1));
	return presentation as MessagePresentation;
}

function plain(text: UiNodeStyledText | undefined): string {
	return text === undefined ? "" : typeof text === "string" ? text : text.map((span) => span.text).join("");
}

/** The nodes as lines of text: a list's items with their number or bullet, a step with its status. */
function lines(nodes: readonly UiNode[] | undefined): string[] {
	return (nodes ?? []).flatMap((node) => {
		if (node.type === "text") return plain(node.text).split("\n");
		if (node.type === "list") {
			return node.items.map((item, index) => `${node.ordered ? `${index + 1}.` : "•"} ${lines([item]).join(" / ")}`);
		}
		if (node.type === "progress" && node.kind === "steps") {
			return node.steps.map(
				(step) =>
					`[${step.status}] ${plain(step.label)}${step.detail === undefined ? "" : ` | ${plain(step.detail)}`}`,
			);
		}
		throw new Error(`Unexpected ${node.type} node`);
	});
}

const WHOLE_GOAL = [
	"Complete the CSV export,",
	"with tests and docs",
	"Outcomes",
	"1. ✓ The export writes every column / export.test.ts: 4 passed",
	"2. ○ The docs describe the export",
	"3. ✗ The export has a menu entry / The menu is generated",
	"Assumptions",
	"• The separator stays a comma",
	"• The menu stays as it is",
];

describe("the update_goal card", () => {
	function running(details: unknown): ToolPresentInput {
		return {
			args: { add: ["Export"], update: [{ id: "1", status: "done" }], finish: true },
			argsComplete: true,
			state: "running",
			result: { content: [{ type: "text", text: "PRIVATE-CONTENT" }], details, isError: false, partial: true },
			cwd: process.cwd(),
		};
	}

	it.each([
		[{ activity: "verifying", completedTools: 0 }, "Verifying · 0 tools done"],
		[{ activity: "waiting", completedTools: 0 }, "Waiting for model · 0 tools done"],
		[{ activity: "inspecting", completedTools: 1, cost: 0 }, "Inspecting · 1 tool done · $0.0000"],
		[{ activity: "compacting", completedTools: 2, cost: 0.04213 }, "Compacting · 2 tools done · $0.0421"],
		[{ activity: "retrying", completedTools: 2, cost: 1 }, "Retrying · 2 tools done · $1.0000"],
	] as const)("shows only the current final check in both views: %j", (details, activity) => {
		const input = running({ ...details, note: "PRIVATE-NOTE" });
		const shown = card(input);
		expect({ ...shown, title: plain(shown.title) }).toEqual({
			title: "update goal · final check",
			activity,
			showsDuration: true,
		});
		const pending = card({ ...input, state: "pending", argsComplete: false });
		expect({ ...pending, title: plain(pending.title) }).toEqual({
			title: "update goal · 1 added · 1 done · final check",
		});
	});

	it("never renders malformed progress or falls back to the partial result text", () => {
		const valid = { activity: "waiting", completedTools: 1 };
		for (const invalid of ["PRIVATE", -1, null, {}, Infinity, Number.NaN]) {
			const shown = card(running({ ...valid, cost: invalid }));
			expect(shown.activity).toBe("Waiting for model · 1 tool done");
			expect(JSON.stringify(shown)).not.toContain("PRIVATE");
			for (const details of [
				{ ...valid, activity: invalid },
				{ ...valid, completedTools: invalid },
			]) {
				expect(card(running(details))).toEqual(card(running(undefined)));
			}
		}
		for (const fields of [{ activity: "constructor" }, { completedTools: 0.5 }, { completedTools: 2 ** 53 }]) {
			expect(card(running({ ...valid, ...fields })).activity).toBeUndefined();
		}
	});

	it("lists the outcomes a call added, and expanded the whole goal", async () => {
		const args = { add: [" The docs  describe the export ", ITEMS[2]!.text], assumptions: ASSUMPTIONS };
		const shown = card(await called(goalOf(), args));
		expect(plain(shown.title)).toBe("update goal · 2 added · 2 assumptions · 1/3");
		expect(shown.showsDuration).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"[pending] The docs describe the export",
			"[failed] The export has a menu entry | The menu is generated",
		]);
		expect(lines(shown.body)).toEqual(WHOLE_GOAL);
	});

	it("shows only the outcome a call updated, with its evidence", async () => {
		const args: GoalUpdate = { update: [{ id: "1", status: "done", note: ITEMS[0]!.note! }] };
		const shown = card(await called(goalOf(), args));
		expect(plain(shown.title)).toBe("update goal · 1 done · 1/3");
		expect(lines(shown.summary)).toEqual(["[done] The export writes every column | export.test.ts: 4 passed"]);
		expect(lines(shown.body)).toEqual(WHOLE_GOAL);
	});

	it("shows a call that only records an assumption by its title until it is expanded", async () => {
		const shown = card(await called(goalOf({ items: [], assumptions: ["Kept"] }), { assumptions: ["Kept"] }));
		expect(plain(shown.title)).toBe("update goal · 1 assumption");
		expect(shown.summary).toBeUndefined();
		expect(lines(shown.body)).toEqual([...OBJECTIVE.split("\n"), "Assumptions", "• Kept"]);
	});

	it("shows what a check found missing, and what it used", async () => {
		const goal = goalOf({
			checks: 1,
			items: [{ ...ITEMS[0]!, status: "open", note: "No test of dates" }, ITEMS[1]!],
		});
		const shown = card(await called(goal, { finish: true }));
		expect(plain(shown.title)).toBe("update goal · final check · 0/2");
		expect(shown.showsDuration).toBe(true);
		expect(shown.activity).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"[pending] The export writes every column | No test of dates",
			"[pending] The docs describe the export",
			CHECK_LINE,
		]);
		expect(lines(shown.body).at(-1)).toBe(CHECK_LINE);
	});

	it.each([
		{
			ended: "complete",
			goal: goalOf({ status: "complete", items: [ITEMS[0]!] }),
			title: "update goal · final check · COMPLETE 1/1",
			summary: [CHECK_LINE],
		},
		{
			ended: "incomplete",
			goal: goalOf({
				status: "incomplete",
				reason: "1 of 2 outcomes could not be finished",
				items: [ITEMS[0]!, ITEMS[2]!],
			}),
			title: "update goal · final check · INCOMPLETE 1/2",
			summary: [
				"[failed] The export has a menu entry | The menu is generated",
				"1 of 2 outcomes could not be finished",
				CHECK_LINE,
			],
		},
	])(
		"says that the goal ended as $ended, with the final check's tokens and cost",
		async ({ goal, title, summary }) => {
			const shown = card(await called(goal, { finish: true }));
			expect(plain(shown.title)).toBe(title);
			expect(shown.showsDuration).toBe(true);
			expect(shown.activity).toBeUndefined();
			expect(lines(shown.summary)).toEqual(summary);
			const tail = [...(goal.reason === undefined ? [] : [goal.reason]), CHECK_LINE];
			expect(lines(shown.body).slice(-tail.length - 1)).toEqual([`• ${ASSUMPTIONS.at(-1)}`, ...tail]);
		},
	);

	it("shows no check for a call that ran none", async () => {
		const input = await called(goalOf(), { add: [ITEMS[1]!.text] });
		expect(JSON.stringify(card(input))).not.toContain("Final check");
	});

	it("shows why a finish failed, and what its check used", async () => {
		const shown = card(await called(goalOf(), { finish: true }, { failure: "the check ran out of time" }));
		expect(plain(shown.title)).toBe("update goal · final check");
		expect(shown.showsDuration).toBe(true);
		expect(shown.activity).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"The goal was not finished: the check ran out of time. It stays active, and what this call changed in its list was kept.",
			CHECK_LINE,
		]);
		expect(shown.body).toBeUndefined();
	});

	it.each<[name: string, args: Record<string, unknown>, title: string]>([
		["no arguments yet", {}, "update goal"],
		["arguments that still stream", { add: ["The export wri"] }, "update goal · 1 added"],
		[
			"every kind of change",
			{
				add: ["a", "b"],
				update: [{ id: "1", status: "done" }, { id: "2", status: "open" }, { id: "3" }],
				assumptions: ["c"],
				finish: true,
			},
			"update goal · 2 added · 1 done · 1 open · 1 assumption · final check",
		],
		["arguments of the wrong type", { add: "x", update: { id: "1" }, assumptions: 3, finish: "yes" }, "update goal"],
	])("titles a call that has not ended by %s", (_name, args, title) => {
		for (const state of ["pending", "running"] as const) {
			const shown = card({ args, argsComplete: state === "running", state, cwd: process.cwd() });
			expect({ ...shown, title: plain(shown.title) }).toEqual({ title });
		}
	});

	it.each<[name: string, details: unknown]>([
		["none", undefined],
		["no goal", { mode: "build", plan: null }],
		["an outcome of another status", { goal: goalOf({ items: [{ ...ITEMS[0]!, status: "later" as "open" }] }) }],
		["an objective that is no text", { goal: { ...goalOf(), objective: 1 } }],
	])("falls back to the generic card when the details hold %s", (_name, details) => {
		const input: ToolPresentInput = {
			args: {},
			argsComplete: true,
			state: "done",
			result: { content: [{ type: "text", text: "as the tool said" }], details, isError: false, partial: false },
			cwd: process.cwd(),
		};
		expect(card(input)).toMatchObject({ title: "update_goal", summary: [{ lines: ["as the tool said"] }] });
	});
});

describe("the volt-goal card", () => {
	it("shows the objective of a goal that starts, and offers nothing to expand when that is all", () => {
		const goal = createGoal("Fix **the** import", "session-1");
		const shown = messageCard(formatGoalCheckpoint(goal), goal);
		expect(plain(shown.title)).toBe("goal");
		expect(shown.summary).toBeUndefined();
		// Text, not Markdown: the user's words stay as they were typed.
		expect(shown.body).toEqual([{ type: "text", key: "objective", text: "Fix **the** import" }]);
	});

	it("shows a clipped objective, and expanded the whole goal, when it resumes", () => {
		const goal = goalOf({ objective: `${OBJECTIVE}\n${"and more ".repeat(100)}` });
		const shown = messageCard(formatGoalCheckpoint(goal), goal);
		expect(plain(shown.title)).toBe("goal · 1/3");
		const [collapsed, ...rest] = lines(shown.summary);
		expect(rest).toEqual([]);
		expect(collapsed).toMatch(/^Complete the CSV export, with tests and docs and more .*…$/);
		expect(collapsed!.length).toBeLessThanOrEqual(300);
		expect(lines(shown.body).slice(0, 2)).toEqual(OBJECTIVE.split("\n"));
		expect(lines(shown.body).slice(3)).toEqual(WHOLE_GOAL.slice(2));
	});

	it.each([
		{
			end: "incomplete" as const,
			sentence: "The goal ended as incomplete: no progress in 5 turns in a row.",
			title: "goal · INCOMPLETE 1/3",
		},
		{
			end: "stopped" as const,
			sentence: "The goal is stopped here, because this conversation is a copy of another one.",
			title: "goal · STOPPED 1/3",
		},
	])("shows the host's sentence about a goal that is $end", ({ end, sentence, title }) => {
		const goal = goalOf({
			status: end,
			...(end === "incomplete" ? { reason: "no progress in 5 turns in a row" } : {}),
		});
		const shown = messageCard(formatGoalEnd(sentence), goal);
		expect(plain(shown.title)).toBe(title);
		expect(lines(shown.summary)).toEqual([sentence, "", "/goal resumes it."]);
		expect(lines(shown.body)).toEqual([sentence, "", "/goal resumes it.", ...WHOLE_GOAL]);
	});

	it("leaves a message without a goal to its text", () => {
		const present = (details?: JsonValue) =>
			presentCustomMessage(
				builtinSessionPresenters().message("volt-goal"),
				{ customType: "volt-goal", content: "text", ...(details === undefined ? {} : { details }) },
				PRESENTATION_MAX_SERIALIZED_BYTES,
			);
		expect(present()).toBeUndefined();
		expect(present({ goal: { objective: "x" } })).toBeUndefined();
	});
});

describe("a goal at its limits", () => {
	/** A goal with an objective of 8,000 characters, 40 outcomes of 200, and 40 assumptions and notes of 1,000 each. */
	function largestGoal(char: string, fields: Partial<GoalState>): GoalState {
		const text = (index: number, size: number) => `${index} ${char.repeat(size)}`.slice(0, size);
		const goal = updatedGoal(createGoal(char.repeat(8_000), "session-1"), {
			add: Array.from({ length: 40 }, (_, index) => text(index + 1, 200)),
			assumptions: Array.from({ length: 40 }, (_, index) => text(index + 1, 1_000)),
			update: Array.from({ length: 40 }, (_, index) => ({
				id: `${index + 1}`,
				status: index % 2 ? "done" : "unfinished",
				note: text(index + 1, 1_000),
			})),
		});
		return { ...goal, ...fields };
	}

	/** How many outcomes a tree shows, and how many more it says there are. */
	function outcomesIn(nodes: readonly UiNode[] | undefined): { shown: number; more: number } {
		let shown = 0;
		for (const node of nodes ?? []) {
			if (node.type === "progress" && node.kind === "steps") shown += node.steps.length;
			if (node.type === "list" && node.key === "outcomes") shown += node.items.length;
		}
		const more = lines(nodes).flatMap((line) => /^… (\d+) more outcomes?$/.exec(line)?.[1] ?? []);
		expect(more.length).toBeLessThanOrEqual(1);
		return { shown, more: Number(more[0] ?? 0) };
	}

	const bounds = [PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES, PRESENTATION_MAX_SERIALIZED_BYTES];
	const scripts = [
		{ script: "Latin text", char: "r" },
		{ script: "CJK text", char: "語" },
		{ script: "characters JSON escapes", char: '"' },
	];

	it.each(scripts)("presents an update_goal call in $script within the remote bound", async ({ char }) => {
		const reason = char.repeat(1_000);
		const goal = largestGoal(char, { status: "incomplete", reason });
		const input = await called(goal, { add: goal.items.map((item) => item.text), finish: true });
		for (const maxBytes of bounds) {
			const shown = card(input, maxBytes);
			expect(plain(shown.title)).toBe("update goal · 40 added · final check · INCOMPLETE 20/40");
			expect(serializedBytes(shown)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES - 1024);
			for (const nodes of [shown.summary, shown.body]) {
				const { shown: listed, more } = outcomesIn(nodes);
				expect(listed).toBeGreaterThan(0);
				expect(more).toBeGreaterThan(0);
				expect(listed + more).toBe(40);
				expect(lines(nodes).at(-1)).toBe(CHECK_LINE);
			}
			const assumptions = lines(shown.body).filter((line) => line.startsWith("• ")).length;
			expect(assumptions).toBeGreaterThan(0);
			expect(lines(shown.body)).toContain(`… ${40 - assumptions} more assumptions`);
		}
	});

	it.each(scripts)("presents a volt-goal message in $script within the remote bound", ({ char }) => {
		const active = largestGoal(char, {});
		const incomplete = largestGoal(char, { status: "incomplete", reason: char.repeat(1_000) });
		for (const maxBytes of bounds) {
			for (const shown of [
				messageCard(formatGoalCheckpoint(active), active, maxBytes),
				messageCard(formatGoalEnd(`The goal ended as incomplete: ${incomplete.reason}.`), incomplete, maxBytes),
			]) {
				expect(shown.summary).toBeDefined();
				expect(serializedBytes(shown)).toBeLessThanOrEqual(PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES - 1024);
				const { shown: listed, more } = outcomesIn(shown.body);
				expect(listed).toBeGreaterThan(0);
				expect(listed + more).toBe(40);
			}
		}
	});

	it("shows long notes whole while the list fits with them", async () => {
		const note = "x".repeat(1_000);
		const goal = goalOf({
			items: [1, 2, 3, 4].map((id) => ({ id: `${id}`, text: `Outcome ${id}`, status: "done", note })),
		});
		const shown = card(await called(goal, { update: [{ id: "4", status: "done", note }] }), bounds[0]);
		expect(lines(shown.body).filter((line) => line.endsWith(note))).toHaveLength(4);
	});
});
