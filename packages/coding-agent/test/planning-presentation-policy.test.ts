import { describe, expect, it } from "vitest";
import { formatPlanPolicy } from "../src/core/planning.ts";

describe("Plan mode presentation policy", () => {
	it("describes the host-enforced sequential execution contract", () => {
		expect(formatPlanPolicy("plan")).toContain("Order outcomes and substeps for sequential execution");
		const policy = formatPlanPolicy("approved");
		expect(policy).toContain("Only the earliest unfinished leaf may start");
		expect(policy).toContain("in_progress state committed in a previous call");
		expect(policy).toContain("complete the current leaf and start the next");
		expect(policy).toContain("Completed leaves cannot be reopened");
		expect(policy).toContain("resets active leaves to pending");
		expect(policy).not.toContain("multiple leaves genuinely completed together");
	});

	it("names scratch writes in the Plan capability policy only when they are offered", () => {
		expect(formatPlanPolicy("plan")).toContain("Arbitrary process execution, mutation,");
		expect(formatPlanPolicy("plan")).not.toContain("scratch directory");
		const policy = formatPlanPolicy("plan", true);
		expect(policy).toContain("write/edit of files inside the session scratch directory only");
		expect(policy).toContain("any other file mutation");
	});

	it("defaults to a scannable decision artifact instead of a research transcript", () => {
		const policy = formatPlanPolicy("plan");

		expect(policy).toContain("Use the fewest items that preserve clear scope and execution detail");
		expect(policy).toContain("Large tasks may contain as many outcomes and substeps as required");
		expect(policy).toContain("never compress unrelated work to meet an arbitrary count");
		expect(policy).toContain("optimize the user-facing artifact for scanability");
		expect(policy).toContain("remove research chronology");
		expect(policy).toContain("only decision-driving findings and consequential assumptions");
	});
});

describe("goal policy", () => {
	const policy = formatPlanPolicy("goal");

	it.each([
		["never asks or waits for the user", "never ask a question, request confirmation, or end a turn to wait"],
		[
			"looks at the code only briefly before it adds the first outcomes",
			"When the goal has no outcomes yet, begin with a brief look at the relevant code. Then call update_goal to add",
		],
		[
			"goes on with the outcomes of a resumed goal",
			"When the goal already has outcomes, go on with that list, and add an outcome only when the objective needs one the list lacks",
		],
		["adds outcomes, usually two to seven", "add the outcomes that must hold"],
		["adds outcomes, usually two to seven", "usually two to seven"],
		["knows that outcomes stay as they are", "no outcome can be removed or reworded"],
		["decides and records instead of asking", "decide instead of asking"],
		["decides and records instead of asking", "record it as an assumption"],
		["follows project instructions", "Project instructions still apply, and the goal grants no extra permission"],
		["verifies before done", "done only after verifying it against the current state, with the evidence as its note"],
		["verifies again after changes", "After later changes, verify the outcomes they affect again"],
		["sets a blocked outcome aside", "set it aside as unfinished with the exact reason and work on the others"],
		["tries a blocked outcome once more", "try each one you set aside once more"],
		["takes no irreversible action", "no irreversible or outward-facing action the user did not ask for"],
		["waits for background jobs", "Wait for background jobs with the jobs tool"],
		["finishes through the check", "When no outcome is open, call update_goal with finish: true"],
		[
			"goes on with the gaps a check found",
			"Close the gaps it reports, which are open outcomes again, and finish again",
		],
	])("%s: %s", (_rule, text) => {
		expect(policy).toContain(text);
	});

	it("is the policy of a goal alone, and Build has none", () => {
		for (const mode of ["plan", "approved"] as const) {
			expect(formatPlanPolicy(mode)).not.toMatch(/GOAL MODE|update_goal|finish: true/);
		}
		expect(policy).not.toMatch(/VOLT PLAN MODE|VOLT APPROVED PLAN/);
		expect(formatPlanPolicy("build")).toBe("");
	});
});
