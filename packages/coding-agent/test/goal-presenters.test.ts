import {
	MessagePresentationSchema,
	PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
	ToolPresentationSchema,
} from "@hansjm10/volt-protocol";
import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	createGoalMessage,
	GOAL_ASSUMPTIONS_MAX,
	GOAL_ITEM_TEXT_MAX_CHARS,
	GOAL_ITEMS_MAX,
	GOAL_NOTE_MAX_CHARS,
	GOAL_OBJECTIVE_MAX_CHARS,
	type GoalState,
} from "../src/core/goal.ts";
import { presentGoalMessage, presentUpdateGoal } from "../src/core/tools/goal-presenters.ts";
import type { MessagePresentInput, ToolPresentInput } from "../src/core/ui/presentation.ts";

function goalState(overrides: Partial<GoalState> = {}): GoalState {
	return {
		id: "goal-1f2e",
		sessionId: "session-1",
		objective: "Complete the retry fix",
		status: "active",
		items: [
			{ id: "1", text: "A success resets the count", status: "done", note: "retry.test.ts passes" },
			{ id: "2", text: "Failures stop at the limit", status: "open" },
			{ id: "3", text: "The release is published", status: "unfinished", note: "Needs the user's approval" },
		],
		assumptions: ["The limit stays at 6"],
		checks: 0,
		...overrides,
	};
}

/** The largest goal the tool accepts. */
function largestGoal(char: string): GoalState {
	return goalState({
		objective: char.repeat(GOAL_OBJECTIVE_MAX_CHARS),
		status: "incomplete",
		reason: char.repeat(4_000),
		items: Array.from({ length: GOAL_ITEMS_MAX }, (_, index) => ({
			id: `${index + 1}`,
			text: char.repeat(GOAL_ITEM_TEXT_MAX_CHARS),
			status: "done",
			note: char.repeat(GOAL_NOTE_MAX_CHARS),
		})),
		assumptions: Array.from({ length: GOAL_ASSUMPTIONS_MAX }, () => char.repeat(GOAL_NOTE_MAX_CHARS)),
	});
}

function done(goal: GoalState | undefined, args: Record<string, unknown>, isError = false): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state: "done",
		result: {
			content: [{ type: "text", text: isError ? "Outcome 1 needs a note" : "Goal updated." }],
			details: goal && { mode: "build", plan: null, goal },
			isError,
		},
	} as unknown as ToolPresentInput;
}

const messageOf = (goal: GoalState, event: Parameters<typeof createGoalMessage>[1]) =>
	createGoalMessage(goal, event) as unknown as MessagePresentInput;

describe("update_goal's card", () => {
	it("shows the changed outcomes collapsed, and the whole goal expanded", () => {
		const card = presentUpdateGoal(done(goalState(), { update: [{ id: "1", status: "done", note: "It passes" }] }));
		expect(Check(ToolPresentationSchema, card)).toBe(true);
		const collapsed = JSON.stringify([card.title, card.summary]);
		expect(collapsed).toContain("1/3");
		expect(collapsed).toContain("A success resets the count");
		expect(collapsed).not.toContain("Failures stop at the limit");
		const expanded = JSON.stringify(card.body);
		for (const text of [
			"Complete the retry fix",
			"Failures stop at the limit",
			"Needs the user's approval",
			"The limit stays at 6",
		]) {
			expect(expanded).toContain(text);
		}
	});

	it("shows an added outcome, the final check while it runs, and what it found", () => {
		const added = presentUpdateGoal(done(goalState(), { add: [" Failures stop\n at the limit "] }));
		expect(JSON.stringify(added.summary)).toContain("Failures stop at the limit");

		const running = presentUpdateGoal({
			args: { finish: true },
			argsComplete: true,
			state: "running",
		} as unknown as ToolPresentInput);
		expect(running).toMatchObject({ activity: "Checking the work against the goal", showsDuration: true });

		const gaps = presentUpdateGoal(done(goalState({ checks: 1 }), { finish: true }));
		expect(JSON.stringify(gaps.title)).toContain("the final check found gaps");
		expect(JSON.stringify(gaps.summary)).toContain("Failures stop at the limit");
		expect(JSON.stringify(gaps.summary)).not.toContain("A success resets the count");
	});

	it("shows a rejection, and survives arguments and details of the wrong shape", () => {
		expect(JSON.stringify(presentUpdateGoal(done(goalState(), {}, true)).summary)).toContain("needs a note");
		for (const args of [{}, { add: "x", update: 3 }, { add: [1, null], update: [null, { id: 4 }] }]) {
			expect(Check(ToolPresentationSchema, presentUpdateGoal(done(goalState(), args)))).toBe(true);
			expect(Check(ToolPresentationSchema, presentUpdateGoal(done(undefined, args)))).toBe(true);
		}
	});

	it.each(["x", "\u{1F600}", '"'])("fits the remote bound at its largest, written in %j", (char) => {
		const card = presentUpdateGoal(done(largestGoal(char), { finish: true }));
		expect(Check(ToolPresentationSchema, card)).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(card), "utf8")).toBeLessThanOrEqual(
			PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
		);
	});
});

describe("a goal message's card", () => {
	it("shows the objective, how the goal ended, and nothing meant for the model", () => {
		const start = presentGoalMessage(messageOf(goalState({ items: [], assumptions: [] }), "start"));
		expect(JSON.stringify(start?.summary)).toContain("Complete the retry fix");
		const end = presentGoalMessage(
			messageOf(goalState({ status: "incomplete", reason: "5 turns in a row made no progress" }), "end"),
		);
		expect(Check(MessagePresentationSchema, end)).toBe(true);
		expect(JSON.stringify(end)).toContain("INCOMPLETE");
		expect(JSON.stringify(end?.summary)).toContain("Ended because 5 turns in a row made no progress");
		for (const internal of ["TRUSTED HOST", "goal-1f2e", "update_goal"]) {
			expect(JSON.stringify([start, end])).not.toContain(internal);
		}
	});

	it("falls back to its first line without a goal in its details", () => {
		const card = presentGoalMessage({
			customType: "volt-goal",
			content: "First\nSecond",
		} as unknown as MessagePresentInput);
		expect(JSON.stringify(card)).toContain("First");
		expect(JSON.stringify(card)).not.toContain("Second");
	});

	it.each(["x", "\u{1F600}", '"'])("fits the remote bound at its largest, written in %j", (char) => {
		const card = presentGoalMessage(messageOf(largestGoal(char), "end"));
		expect(Buffer.byteLength(JSON.stringify(card), "utf8")).toBeLessThanOrEqual(
			PRESENTATION_REMOTE_MAX_SERIALIZED_BYTES,
		);
	});
});
