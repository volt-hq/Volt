import type { StopReason } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import type { AgentMode, PlanningState, PlanPhase } from "../src/core/planning.ts";
import { planReady, type RunOutcome, runOutcome } from "../src/core/run-outcome.ts";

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
