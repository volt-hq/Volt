import { describe, expect, it } from "vitest";
import type { GoalState } from "../src/core/goal.ts";
import {
	branchPlanningState,
	clonePlanningState,
	formatPlanCheckpoint,
	type PlanningState,
	type PlanState,
	parsePlanningState,
} from "../src/core/planning.ts";
import { parsePersistedSessionEntry } from "../src/core/session-entry-codec.ts";

const EMOJI = "\u{1f600}";

function goalState(fields: Partial<GoalState> = {}): GoalState {
	return {
		id: "goal-1",
		sessionId: "session-1",
		objective: "Complete the CSV export, with tests and docs",
		status: "incomplete",
		items: [
			{ id: "1", text: "The export writes every column", status: "done", note: "export.test.ts passes" },
			{ id: "2", text: "The docs describe the export", status: "unfinished", note: "The docs do not build" },
			{ id: "3", text: "The export has a menu entry", status: "open" },
		],
		assumptions: ["The separator stays a comma"],
		checks: 2,
		reason: "no progress in 5 turns",
		...fields,
	};
}

function planning(fields: Partial<GoalState> = {}): PlanningState {
	return { mode: "build", plan: null, goal: goalState(fields) };
}

function stored(state: unknown) {
	return parsePersistedSessionEntry({
		type: "planning_state_change",
		id: "planning",
		parentId: null,
		timestamp: "2026-12-24T12:00:00.000Z",
		ordinal: 1,
		planning: state,
	});
}

const plan: PlanState = {
	id: "plan-1",
	revision: 1,
	phase: "draft",
	steps: [{ id: "step-1", text: "Write the export", status: "pending" }],
};

describe("a goal in the planning state", () => {
	it("survives parsing, copying, and storing", () => {
		const state = planning();
		expect(parsePlanningState(state)).toEqual(state);
		expect(clonePlanningState(state)).toEqual(state);
		expect(branchPlanningState(state)).toEqual(state);
		expect(stored(state)).toMatchObject({ planning: state });
	});

	it("shares nothing with its copy", () => {
		const state = planning();
		const copy = clonePlanningState(state);
		copy.goal!.items[0]!.status = "open";
		copy.goal!.items.pop();
		copy.goal!.assumptions.push("Another");
		copy.goal!.status = "active";
		expect(state).toEqual(planning());
	});

	it("keeps the objective as the user wrote it and trims what the model wrote", () => {
		const objective = "\n  Complete the export:\n\n  - tests\n  - docs  \n";
		const parsed = parsePlanningState(
			planning({
				objective,
				items: [{ id: "1", text: "  Tested ", status: "done", note: " export.test.ts\n" }],
				assumptions: [" Comma "],
				reason: " stuck ",
			}),
		);
		expect(parsed.goal).toMatchObject({
			objective,
			items: [{ id: "1", text: "Tested", status: "done", note: "export.test.ts" }],
			assumptions: ["Comma"],
			reason: "stuck",
		});
		expect(stored(parsed)).toMatchObject({ planning: { goal: { objective } } });
	});

	it("leaves a planning state without one exactly as it was", () => {
		const execution = {
			id: "execution-1",
			approvedRevision: 1,
			strategy: "retain_context" as const,
			sourceSessionId: "session-1",
			targetSessionId: "session-1",
		};
		const states: PlanningState[] = [
			{ mode: "build", plan: null },
			{ mode: "plan", plan },
			{ mode: "build", plan: { ...plan, phase: "active", execution } },
		];
		for (const state of states) {
			const json = JSON.stringify(state);
			expect(JSON.stringify(parsePlanningState(state))).toBe(json);
			expect(JSON.stringify(clonePlanningState(state))).toBe(json);
			expect(JSON.stringify(branchPlanningState(state))).toBe(json);
		}
	});

	it.each<[name: string, state: unknown, error: string]>([
		["in Plan mode", { ...planning(), mode: "plan" }, "Build mode without a plan"],
		["beside a plan", { ...planning(), plan }, "Build mode without a plan"],
		["that is null", { ...planning(), goal: null }, "must be an object"],
		["with an unknown field", { ...planning(), goal: { ...goalState(), budget: 1 } }, "unsupported field: budget"],
		[
			"with an unknown field in an outcome",
			{ ...planning(), goal: { ...goalState(), items: [{ id: "1", text: "Tested", status: "open", detail: "x" }] } },
			"unsupported field: detail",
		],
		["with an invalid status", { ...planning(), goal: { ...goalState(), status: "paused" } }, "status is invalid"],
		[
			"with an invalid outcome status",
			{ ...planning(), goal: { ...goalState(), items: [{ id: "1", text: "Tested", status: "pending" }] } },
			"status is invalid",
		],
		["with a blank objective", planning({ objective: " \n" }), "objective must be a non-empty string"],
		["with a negative count of checks", planning({ checks: -1 }), "checks must be a non-negative safe integer"],
		[
			"with two outcomes of one id",
			planning({
				items: [
					{ id: "1", text: "Tested", status: "open" },
					{ id: "1", text: "Documented", status: "open" },
				],
			}),
			"Goal item id is duplicated: 1",
		],
	])("refuses a goal %s", (_name, state, error) => {
		expect(() => parsePlanningState(state)).toThrow(error);
	});

	it.each<[name: string, limit: number, fields: (size: number, char: string) => Partial<GoalState>]>([
		["objective", 8_000, (size, char) => ({ objective: char.repeat(size) })],
		[
			"outcomes",
			40,
			(size, char) => ({
				items: Array.from({ length: size }, (_, index) => ({ id: `${index}`, text: char, status: "open" })),
			}),
		],
		["outcome text", 200, (size, char) => ({ items: [{ id: "1", text: char.repeat(size), status: "open" }] })],
		["note", 1_000, (size, char) => ({ items: [{ id: "1", text: "x", status: "done", note: char.repeat(size) }] })],
		["assumptions", 40, (size, char) => ({ assumptions: Array.from({ length: size }, () => char) })],
		["assumption", 1_000, (size, char) => ({ assumptions: [char.repeat(size)] })],
		["reason", 1_000, (size, char) => ({ reason: char.repeat(size) })],
	])("bounds the %s at %i", (_name, limit, fields) => {
		for (const char of ["x", EMOJI]) {
			const largest = planning(fields(limit, char));
			expect(parsePlanningState(largest)).toEqual(largest);
			expect(() => parsePlanningState(planning(fields(limit + 1, char)))).toThrow(`at most ${limit} `);
		}
	});

	it("gives the model the objective, every outcome on a line, and the assumptions", () => {
		const objective = "Complete the export:\n- tests\n- docs";
		const items: GoalState["items"] = [
			{ id: "1", text: "Tested", status: "done", note: "export.test.ts:\n  4 passed" },
			{ id: "2", text: "Documented", status: "open" },
		];
		const checkpoint = formatPlanCheckpoint(planning({ objective, items }));
		expect(checkpoint).toContain(`\n${objective}\n`);
		expect(checkpoint.split("\n")).toEqual(
			expect.arrayContaining([
				"- [done] Tested — export.test.ts: 4 passed (id: 1)",
				"- [open] Documented (id: 2)",
				"- The separator stays a comma",
			]),
		);
		// What the host counts is not a change of the list.
		expect(formatPlanCheckpoint(planning({ objective, items, checks: 0, sessionId: "session-2" }))).toBe(checkpoint);
		expect(formatPlanCheckpoint(planning({ items: [], assumptions: [] }))).toContain("(No outcomes yet.)");
	});
});
