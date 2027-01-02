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
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertFinishable,
	checkedGoal,
	createGoal,
	createGoalMessage,
	formatGoalCheckpoint,
	formatGoalEnd,
	formatGoalList,
	type GoalGap,
	type GoalUpdate,
	updatedGoal,
} from "../src/core/goal.ts";
import type { SessionUsageTotals } from "../src/core/session-usage.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { createUpdateGoalToolDefinition } from "../src/core/tools/goal.ts";
import { CARD_MAX_BYTES } from "../src/core/tools/present-utils.ts";
import { BUILTIN_PRESENTERS } from "../src/core/tools/presenters.ts";
import {
	presentCustomMessage,
	presentToolCall,
	serializedBytes,
	type ToolPresentInput,
} from "../src/core/ui/presentation.ts";
import { ToolCard } from "../src/modes/interactive/ui-node/tool-card.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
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
const MODEL_TEXT = [
	"TRUSTED HOST",
	"Write the closing report",
	"then finish again",
	"(id:",
	"Outcomes:\n",
	"Final check: no verdict was reached.",
];

function goalOf(fields: Partial<GoalState> = {}): GoalState {
	return { ...createGoal(OBJECTIVE, "session-1"), items: ITEMS, assumptions: ASSUMPTIONS, ...fields };
}

/** Execute the tool across the actual list transitions, then replay its JSON result as a presenter sees it. */
async function called(
	before: GoalState,
	args: GoalUpdate,
	{
		gaps = [],
		failure,
		current,
		noUsage,
	}: { gaps?: GoalGap[]; failure?: string; current?: GoalState; noUsage?: boolean } = {},
): Promise<ToolPresentInput> {
	let goal = before;
	const result = await createUpdateGoalToolDefinition({
		getPlanningState: () => ({ mode: "build", plan: null, goal }),
		updateGoal: async (change) => {
			const accepted = updatedGoal(goal, change);
			if (change.finish) assertFinishable(accepted);
			goal = accepted;
			return goal;
		},
		finishGoal: async (accepted) => {
			if (failure !== undefined) {
				goal = current ?? accepted;
				if (noUsage) throw new Error(failure);
				return { usage: CHECK, failure };
			}
			goal = checkedGoal(accepted, gaps);
			return { usage: CHECK, goal };
		},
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

	const docsDone = { id: "2", status: "done", note: "Guide written" } as const;
	const docs = { ...ITEMS[1]!, ...docsDone };
	const gaps = [
		{ outcome: " The docs  describe the export ", note: "No example" },
		{ outcome: "Dates", note: "Untested" },
	];

	it.each([0, 1, 2])("separates saved additions from mixed findings after %i prior gaps", async (checks) => {
		const goal = goalOf({ checks, items: [ITEMS[0]!] });
		const shown = card(
			await called(
				goal,
				{
					add: [ITEMS[0]!.text, docs.text, ITEMS[2]!.text],
					update: [docsDone, { id: "3", status: "unfinished", note: ITEMS[2]!.note }],
					finish: true,
				},
				{ gaps },
			),
		);
		const next = checks === 2 ? "ended incomplete · closing report" : "continuing";
		expect(plain(shown.title)).toBe(`update goal · Gaps found · ${next}`);
		expect(shown.showsDuration).toBe(true);
		expect(shown.activity).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"Goal: 1 of 4 outcomes done · 2 open · 1 blocked",
			"Saved: 2 added (#2 done, #3 blocked)",
			"Reopened #2 · Still blocked #3 · New requirement #4",
			"[pending] Reopened #2: The docs describe the export | No example",
			"[failed] Still blocked #3: The export has a menu entry | The menu is generated",
			"[pending] New requirement #4: Dates | Untested",
			...(checks === 2 ? ["3 final checks found gaps"] : []),
			CHECK_LINE,
		]);
		expect(lines(shown.body)).toContain("2. ○ Reopened: The docs describe the export / No example");
		expect(lines(shown.body)).toContain("4. ○ New requirement: Dates / Untested");
		expect(lines(shown.body).at(-1)).toBe(CHECK_LINE);
	});

	it("distinguishes identical checked lists by the IDs accepted before checking", async () => {
		const items = [ITEMS[0]!, docs, ITEMS[2]!];
		const dates = { id: "4", text: "Dates", status: "unfinished", note: "No clock" } as const;
		const run = (items: GoalItem[]) => called(goalOf({ items }), { finish: true }, { gaps });
		const added = await run(items);
		const reopened = await run([...items, dates]);
		expect(added.result?.content[0]).toEqual(reopened.result?.content[0]);
		expect(lines(card(added).summary)).toContain("[pending] New requirement #4: Dates | Untested");
		expect(lines(card(reopened).summary)).toContain("[pending] Reopened #4: Dates | Untested");
	});

	it.each([false, true])("shows a clean check after earlier gaps (blocked: %s)", async (blocked) => {
		const items = blocked ? ITEMS : ITEMS.slice(0, 2);
		const shown = card(await called(goalOf({ checks: 2, items }), { update: [docsDone], finish: true }));
		const end = blocked ? "ended incomplete" : "complete";
		expect(plain(shown.title)).toBe(`update goal · No gaps found · ${end} · closing report`);
		expect(shown.showsDuration).toBe(true);
		expect(shown.activity).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			`Goal: 2 of ${items.length} outcomes done · 0 open · ${blocked ? 1 : 0} blocked`,
			"Saved: 1 updated (#2 done)",
			...(blocked
				? ["Still blocked #3", "[failed] Still blocked #3: The export has a menu entry | The menu is generated"]
				: []),
			"[done] #2: The docs describe the export | Guide written",
			...(blocked ? ["1 of 3 outcomes could not be finished"] : []),
			CHECK_LINE,
		]);
		expect(lines(shown.body)).toContain("2. ✓ The docs describe the export / Guide written");
		expect(lines(shown.body)).toContain(`• ${ASSUMPTIONS.at(-1)}`);
		expect(lines(shown.body).at(-1)).toBe(CHECK_LINE);
	});

	it("shows no check for a call that ran none", async () => {
		const input = await called(goalOf(), { add: [ITEMS[1]!.text] });
		expect(JSON.stringify(card(input))).not.toContain("Final check");
	});

	it.each(["active", "stopped", "replaced"])("shows only accepted edits when a check fails (%s)", async (state) => {
		const goal = goalOf({ items: [ITEMS[0]!] });
		const current =
			state === "replaced"
				? createGoal("Other work", goal.sessionId)
				: state === "stopped"
					? { ...goal, status: "stopped" as const }
					: undefined;
		const shown = card(
			await called(
				goal,
				{
					add: [" The export  writes every column ", docs.text],
					update: [{ id: "1", status: "done", note: "6 passed" }, docsDone],
					assumptions: [" The separator  stays a comma ", "UTF-8", " UTF-8 "],
					finish: true,
				},
				{ failure: "the check ran out of time", current },
			),
		);
		expect(plain(shown.title)).toBe(
			`update goal · No verdict · goal ${state === "active" ? "still" : "no longer"} active`,
		);
		expect(shown.showsDuration).toBe(true);
		expect(shown.activity).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"the check ran out of time",
			"Goal: 2 of 2 outcomes done · 0 open · 0 blocked",
			"Saved: 1 added (#2 done) · 1 note updated (#1) · 1 assumption",
			"[done] #1: The export writes every column | 6 passed",
			"[done] #2: The docs describe the export | Guide written",
			CHECK_LINE,
		]);
		expect(lines(shown.body)).toContain(OBJECTIVE.split("\n")[0]);
		expect(lines(shown.body)).toContain("• Added: UTF-8");
		expect(JSON.stringify(shown)).not.toMatch(/Other work|retry|finish again/i);
	});

	describe("a narrow terminal", () => {
		beforeAll(() => initTheme("dark"));

		it.each([
			{ verdict: "No verdict · goal still active", failure: "Unavailable" },
			{ verdict: "No verdict · goal no longer active", failure: "Unavailable", stopped: true },
			{ verdict: "Gaps found · continuing", gaps },
			{ verdict: "Gaps found · ended incomplete · closing report", gaps, checks: 2 },
			{ verdict: "No gaps found · ended incomplete · closing report", blocked: true },
			{ verdict: "No gaps found · complete · closing report" },
		])(
			"keeps $verdict readable when the timer moves below the title",
			async ({ verdict, checks, blocked, stopped, failure, gaps }) => {
				const goal = goalOf({ checks: checks ?? 0, items: blocked ? ITEMS : ITEMS.slice(0, 2) });
				const input = await called(
					goal,
					{ update: [docsDone], finish: true },
					{
						failure,
						gaps,
						current: stopped ? { ...goal, status: "stopped" } : undefined,
					},
				);
				const tool = new ToolCard({
					presentation: card(input),
					state: "done",
					isError: input.result?.isError,
					elapsedMs: 1400,
					expanded: true,
				});
				try {
					const [title, timer, ...body] = tool.render(40).lines.map(stripAnsi).filter(Boolean);
					expect(title).not.toContain("(1.4s)");
					expect(timer).toBe("   (1.4s)");
					expect(title).not.toContain(verdict);
					expect(body.join(" ").replace(/\s+/g, " ")).toContain(verdict);
				} finally {
					tool.dispose();
				}
			},
		);
	});

	it("shows no saved changes or invented usage when the checker cannot start", async () => {
		const shown = card(
			await called(
				goalOf({ items: [ITEMS[0]!, docs] }),
				{
					add: ["The docs   describe the export"],
					update: [docsDone],
					assumptions: ASSUMPTIONS,
					finish: true,
				},
				{ failure: "No checker available", noUsage: true },
			),
		);
		expect(plain(shown.title)).toBe("update goal · No verdict · goal still active");
		expect(shown.showsDuration).toBeUndefined();
		expect(lines(shown.summary)).toEqual([
			"No checker available",
			"Goal: 2 of 2 outcomes done · 0 open · 0 blocked",
			"No edits or assumptions saved",
		]);
	});

	it("does not credit the arguments or a check on a refused finish", () => {
		const text = "Nothing was changed: the goal cannot be finished while outcomes are open (id 2)";
		const shown = card({
			...running(undefined),
			state: "done",
			result: {
				content: [{ type: "text", text }],
				details: { rejection: { consecutive: 3 } },
				isError: true,
				partial: false,
			},
		});
		expect(plain(shown.title)).toBe("update goal");
		expect(lines(shown.summary)).toEqual([text]);
		expect(shown.showsDuration).toBeUndefined();
	});

	it("does not expose the model's successful result when a hook only changes the error flag", async () => {
		const input = await called(goalOf(), { update: [docsDone], finish: true });
		const shown = card({ ...input, result: { ...input.result!, isError: true } });
		expect(JSON.stringify(shown)).not.toMatch(/closing report|continuing/i);
		expect(lines(shown.summary)).toContain(CHECK_LINE);
	});

	it("shows only the error and usage when a hook appends an error to the final check explanation", async () => {
		const input = await called(goalOf({ items: ITEMS.slice(0, 2) }), { update: [docsDone], finish: true });
		const result = input.result!;
		const last = result.content.at(-1);
		if (last?.type !== "text") throw new Error("Expected the final check explanation");
		const error = "Result rejected by extension";
		const content = result.content.with(-1, { ...last, text: `${last.text}\n${error}` });
		const shown = card({ ...input, result: { ...result, content, isError: true } });
		expect(plain(shown.title)).toBe("update goal");
		expect(lines(shown.summary)).toEqual([error, CHECK_LINE]);
		expect(shown.showsDuration).toBe(true);
		expect(shown.body).toBeUndefined();
	});

	it.each(["replaces", "appends to"])("keeps the saved work when a hook %s a checker error", async (action) => {
		const input = await called(
			goalOf({ items: ITEMS.slice(0, 2) }),
			{ update: [docsDone], assumptions: ["UTF-8"], finish: true },
			{ failure: "The checker did not report" },
		);
		const result = input.result!;
		expect(result.isError).toBe(true);
		const original = result.content[0];
		if (original?.type !== "text") throw new Error("Expected the checker failure");
		const error = "Checker quota exhausted";
		const text = action === "replaces" ? error : `${original.text}\n${error}`;
		const shown = card({ ...input, result: { ...result, content: [{ type: "text", text }] } });
		expect(plain(shown.title)).toBe("update goal · No verdict · goal still active");
		expect(shown.showsDuration).toBe(true);
		expect(serializedBytes(shown)).toBeLessThanOrEqual(CARD_MAX_BYTES);
		const head = [
			error,
			"Goal: 2 of 2 outcomes done · 0 open · 0 blocked",
			"Saved: 1 updated (#2 done) · 1 assumption",
		];
		expect(lines(shown.summary)).toEqual([
			...head,
			"[done] #2: The docs describe the export | Guide written",
			CHECK_LINE,
		]);
		const body = lines(shown.body);
		expect(body.slice(1, 4)).toEqual(head);
		expect(body.slice(-2)).toEqual(["• Added: UTF-8", CHECK_LINE]);
	});

	const oldClosingReport =
		"Write the closing report for the user now: what was done and what shows it, the assumptions you made, and anything left unfinished with its reason.";
	it.each([
		{
			status: "complete",
			goal: checkedGoal(goalOf({ items: [ITEMS[0]!, docs] }), []),
			explanation: `The final check found no gaps, and the goal is complete. ${oldClosingReport}`,
		},
		{
			status: "incomplete",
			goal: checkedGoal(goalOf({ items: [ITEMS[0]!, docs, ITEMS[2]!] }), []),
			explanation: `The goal ended as incomplete: 1 of 3 outcomes could not be finished. ${oldClosingReport}`,
		},
		{
			status: "active",
			goal: checkedGoal(goalOf({ items: [ITEMS[0]!, docs] }), gaps),
			explanation:
				"The final check found gaps. Each is an open outcome above, with what is missing as its note: close them, then finish again. This was check 1 of 3 that found gaps; the last one ends the goal as incomplete.",
		},
	])("hides the old $status check explanation when a hook appended an error", ({ goal, explanation }) => {
		const error = "Result rejected by extension";
		const shown = card({
			...running(undefined),
			state: "done",
			result: {
				content: [
					{ type: "text", text: formatGoalList(goal) },
					{ type: "text", text: `${explanation}\n${error}` },
				],
				details: { mode: "build", plan: null, goal, check: CHECK },
				isError: true,
				partial: false,
			},
		});
		expect(plain(shown.title)).toBe("update goal");
		expect(lines(shown.summary)).toEqual([error, CHECK_LINE]);
		expect(shown.showsDuration).toBe(true);
		expect(shown.body).toBeUndefined();
	});

	it("replays old checks without guessing edits, gap origins or a failed check's subject", () => {
		const goal = checkedGoal(goalOf({ items: [ITEMS[0]!, docs, ITEMS[2]!] }), gaps);
		const replay = (goal: GoalState, error?: string, usage = true) =>
			card({
				...running(undefined),
				state: "done",
				result: {
					content: [{ type: "text", text: error ?? "Write the closing report" }],
					details: { goal, ...(usage && { check: CHECK }) },
					isError: !!error,
					partial: false,
				},
			});
		const shown = replay(goal);
		expect(plain(shown.title)).toBe("update goal · Gaps found · continuing");
		expect(lines(shown.summary)).toContain("[pending] Open #4: Dates | Untested");
		expect(lines(shown.body).at(-1)).toBe(CHECK_LINE);
		expect(JSON.stringify(shown)).not.toMatch(/added|saved|reopened|new requirement/i);
		const unknown = replay(goal, undefined, false);
		expect(plain(unknown.title)).toBe("update goal · goal active");
		expect(lines(unknown.summary)).toContain("[pending] Open #2: The docs describe the export | No example");
		expect(JSON.stringify(unknown)).not.toMatch(/added|saved|reopened|new requirement|final check|continuing/i);
		const rejection = "Result rejected by extension";
		const rejected = replay(checkedGoal(goalOf({ items: [ITEMS[0]!, docs] }), []), rejection);
		expect(plain(rejected.title)).toBe("update goal");
		expect(lines(rejected.summary)).toEqual([rejection, CHECK_LINE]);
		expect(rejected.showsDuration).toBe(true);
		expect(rejected.body).toBeUndefined();
		const error = "The goal was not finished: the checker did not report. It is no longer active.";
		const failed = replay(createGoal("Other work", goal.sessionId), error);
		expect(plain(failed.title)).toBe("update goal · No verdict");
		expect(lines(failed.summary)).toEqual([error, CHECK_LINE]);
		expect(failed.body).toBeUndefined();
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

	const longItems: GoalItem[] = Array.from({ length: 40 }, (_, index) => ({
		id: String(index + 1),
		text: `Column ${index + 1}`.padEnd(110, "x"),
		status: index < 8 ? "unfinished" : "done",
		note: "Evidence".padEnd(200, "y"),
	}));

	it("keeps the origin of gap #40 visible past omitted blockers and outcomes in both views", async () => {
		const last = longItems[39]!;
		const gaps = [{ outcome: last.text, note: "Header missing" }];
		const run = (items: GoalItem[]) => called(goalOf({ items }), { finish: true }, { gaps });
		const added = await run(longItems.slice(0, -1));
		const reopened = await run(longItems);
		expect(added.result?.content[0]).toEqual(reopened.result?.content[0]);
		for (const maxBytes of bounds) {
			for (const [input, label] of [
				[added, "New requirement"],
				[reopened, "Reopened"],
			] as const) {
				const shown = card(input, maxBytes);
				expect(serializedBytes(shown)).toBeLessThanOrEqual(CARD_MAX_BYTES);
				for (const [nodes, total] of [
					[shown.summary, 9],
					[shown.body, 40],
				] as const) {
					const { shown: listed, more } = outcomesIn(nodes);
					expect(more).toBeGreaterThan(0);
					expect(listed + more).toBe(total);
					const text = lines(nodes).join("\n");
					expect(text).not.toContain(last.text);
					expect(text).toContain(`${label} #40`);
					expect(text).toContain("Still blocked #1, #2, #3, #4, #5, #6, #7, #8");
				}
			}
		}
	});

	it("keeps an ordinary note change to #40 visible when a hook disabled finish", async () => {
		const update = [{ id: "40", status: "done", note: "Header verified" }] as const;
		const ordinary = await called(goalOf({ items: longItems }), { update });
		const shown = card({ ...ordinary, args: { update, finish: true } });
		expect(lines(shown.summary)).toEqual([`[done] ${longItems[39]!.text} | Header verified`]);
		expect(lines(shown.body).join("\n")).not.toContain("Header verified");
		expect(JSON.stringify(shown)).not.toMatch(/final check|saved|reopened|new requirement/i);
	});

	it("keeps a failed check with a colored diagnostic within the remote bound after normalization", async () => {
		const items: GoalItem[] = longItems.map((item) => ({ ...item, status: "done" }));
		const update = [{ id: "40", status: "done", note: "Verified".padEnd(200, "y") }] as const;
		const failure = "\x1b[31mFAIL\x1b[0m ".repeat(40);
		const input = await called(goalOf({ items }), { update, finish: true }, { failure });
		const shown = card(input, PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES);
		expect(serializedBytes(shown)).toBeLessThanOrEqual(CARD_MAX_BYTES);
		expect(plain(shown.title)).toBe("update goal · No verdict · goal still active");
		for (const nodes of [shown.summary, shown.body]) {
			const text = lines(nodes);
			expect(text).toContain("FAIL ".repeat(40).trim());
			expect(text).toContain("Goal: 40 of 40 outcomes done · 0 open · 0 blocked");
			expect(text).toContain("Saved: 1 note updated (#40)");
			expect(text.at(-1)).toBe(CHECK_LINE);
		}
	});

	it.each(scripts)("keeps successful and failed finishes in $script within the remote bound", async ({ char }) => {
		const { objective, items, assumptions } = largestGoal(char, {});
		const goal = createGoal(objective, "session-1");
		const args = { add: items.map((item) => item.text), update: items, assumptions, finish: true };
		for (const failure of [undefined, `Unavailable: ${char.repeat(4_000)}`]) {
			const input = await called(goal, args, { failure });
			for (const maxBytes of bounds) {
				const shown = card(input, maxBytes);
				expect(plain(shown.title)).toContain(failure ? "No verdict" : "No gaps found · ended incomplete");
				expect(serializedBytes(shown)).toBeLessThanOrEqual(CARD_MAX_BYTES);
				for (const nodes of [shown.summary, shown.body]) {
					const { shown: listed, more } = outcomesIn(nodes);
					expect(listed).toBeGreaterThan(0);
					expect(more).toBeGreaterThan(0);
					expect(listed + more).toBe(40);
					expect(lines(nodes).at(-1)).toBe(CHECK_LINE);
					if (failure) expect(lines(nodes)[nodes === shown.body ? 1 : 0]).toMatch(/^Unavailable: .*…$/);
				}
				const expanded = lines(shown.body);
				expect(expanded.some((line) => line.startsWith(char.repeat(200)))).toBe(true);
				expect(expanded.some((line) => line.includes(` / 1 ${char.repeat(100)}`))).toBe(true);
				const listed = expanded.filter((line) => line.startsWith("• Added: ")).length;
				expect(listed).toBeGreaterThan(0);
				expect(expanded).toContain(`… ${40 - listed} more assumptions`);
			}
		}
	});

	it.each(scripts)("keeps a long historical ending in $script alongside the goal and usage", ({ char }) => {
		const goal = largestGoal(char, { status: "incomplete", reason: char.repeat(1_000) });
		const shown = card(
			{
				args: { add: goal.items.map((item) => item.text), finish: true },
				argsComplete: true,
				state: "done",
				cwd: process.cwd(),
				result: {
					content: [{ type: "text", text: "Write the closing report" }],
					details: { goal, check: CHECK },
					isError: false,
					partial: false,
				},
			},
			PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
		);
		expect(plain(shown.title)).toContain("ended incomplete");
		expect(serializedBytes(shown)).toBeLessThanOrEqual(CARD_MAX_BYTES);
		expect(lines(shown.body).at(-2)).toContain(char.repeat(500));
		expect(lines(shown.body).at(-1)).toBe(CHECK_LINE);
		const { shown: listed, more } = outcomesIn(shown.body);
		expect(listed).toBeGreaterThan(0);
		expect(listed + more).toBe(40);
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
