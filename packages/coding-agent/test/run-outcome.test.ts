import type { StopReason } from "@hansjm10/volt-ai";
import type { GoalStatus } from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import type { AgentMode, PlanningState, PlanPhase } from "../src/core/planning.ts";
import { type GoalEnd, goalEnd, planReady, type RunOutcome, runOutcome } from "../src/core/run-outcome.ts";

describe("runOutcome", () => {
	it.each<[StopReason | undefined, RunOutcome]>([
		["stop", "completed"],
		["length", "completed"],
		["toolUse", "completed"],
		[undefined, "completed"],
		["error", "failed"],
		["aborted", "aborted"],
	])("%s -> %s", (stopReason, expected) => {
		expect(runOutcome(stopReason)).toBe(expected);
	});
});

describe("goalEnd", () => {
	const planning = (goal?: { id: string; status: GoalStatus }): PlanningState => ({
		mode: "build",
		plan: null,
		...(goal === undefined
			? {}
			: { goal: { ...goal, sessionId: "session", objective: "Export", items: [], assumptions: [], checks: 0 } }),
	});

	it.each<[string, PlanningState, GoalEnd | undefined]>([
		["active", planning({ id: "goal", status: "active" }), undefined],
		["complete", planning({ id: "goal", status: "complete" }), "complete"],
		["incomplete", planning({ id: "goal", status: "incomplete" }), "incomplete"],
		["stopped", planning({ id: "goal", status: "stopped" }), "stopped"],
		["dropped", planning(), "stopped"],
		["replaced by an active one", planning({ id: "other", status: "active" }), "stopped"],
		["replaced by a complete one", planning({ id: "other", status: "complete" }), "stopped"],
	])("a goal that is %s", (_name, state, expected) => {
		expect(goalEnd(state, "goal")).toBe(expected);
	});
});

describe("planReady", () => {
	function planning(mode: AgentMode, phase: PlanPhase | undefined): PlanningState {
		return {
			mode,
			plan: phase === undefined ? null : { id: "plan", revision: 1, phase, steps: [] },
		};
	}

	it.each<[AgentMode, PlanPhase | undefined, boolean]>([
		["plan", "ready", true],
		// Switching to Build keeps a ready plan ready, and it can still be approved there.
		["build", "ready", true],
		["plan", "draft", false],
		["build", "active", false],
		["build", "completed", false],
		["build", "handed_off", false],
		["plan", undefined, false],
		["build", undefined, false],
	])("%s mode, %s plan -> %s", (mode, phase, expected) => {
		expect(planReady(planning(mode, phase))).toBe(expected);
	});
});
