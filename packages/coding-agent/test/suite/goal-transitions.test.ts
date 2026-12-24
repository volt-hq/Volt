import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { GOAL_OBJECTIVE_MAX_CHARS } from "../../src/core/goal.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("goal transitions", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
	});

	async function open(): Promise<Harness> {
		const harness = await createHarness({ log: "memory" });
		harnesses.push(harness);
		return harness;
	}

	it("starts a goal with the user's words and publishes it", async () => {
		const { session, control, events } = await open();
		const goal = await control.planning.startGoal("  Complete the retry fix  ");
		expect(goal).toMatchObject({
			sessionId: session.sessionId,
			objective: "Complete the retry fix",
			status: "active",
			items: [],
			assumptions: [],
			checks: 0,
		});
		expect(session.planningState).toEqual({ mode: "build", plan: null, goal });
		expect(events).toContainEqual({ type: "planning_state_changed", planning: session.planningState });
	});

	it("rejects a goal without an objective or with one that is too long", async () => {
		const { session, control } = await open();
		await expect(control.planning.startGoal()).rejects.toThrow("/goal <objective>");
		await expect(control.planning.startGoal("   ")).rejects.toThrow("/goal <objective>");
		await expect(control.planning.startGoal("x".repeat(GOAL_OBJECTIVE_MAX_CHARS + 1))).rejects.toThrow("at most");
		expect(session.planningState.goal).toBeUndefined();
	});

	it("stops a goal and resumes the same one", async () => {
		const { session, control } = await open();
		const started = await control.planning.startGoal("Complete the retry fix");
		await session.stopGoal();
		expect(session.planningState.goal).toEqual({ ...started, status: "stopped" });
		await expect(control.planning.startGoal()).resolves.toEqual(started);
		// Resuming a goal that runs keeps it as it is.
		await expect(control.planning.startGoal()).resolves.toEqual(started);
	});

	it("replaces the goal when a new objective is given", async () => {
		const { session, control } = await open();
		const first = await control.planning.startGoal("First");
		const second = await control.planning.startGoal("Second");
		expect(second.id).not.toBe(first.id);
		expect(session.planningState.goal).toEqual(second);
	});

	it("leaves Plan mode for a goal, but not an open plan", async () => {
		const { session, control } = await open();
		await session.setAgentMode("plan");
		await control.planning.startGoal("Complete the retry fix");
		expect(session.agentMode).toBe("build");

		await session.setAgentMode("plan");
		await session.updatePlan({ steps: [{ text: "Drafted" }] });
		await expect(control.planning.startGoal("Complete the retry fix")).rejects.toThrow("current plan");
		expect(session.planningState).toMatchObject({ mode: "plan", plan: { phase: "draft" } });
	});

	it.each(["plan", "build"] as const)("drops the goal on a switch to %s mode", async (mode) => {
		const { session, control } = await open();
		await control.planning.startGoal("Complete the retry fix");
		await expect(session.setAgentMode(mode)).resolves.toEqual({ mode, plan: null });
	});

	it("stops the goal of a branch the user returns to", async () => {
		const { session, control, sessionManager, setResponses } = await open();
		setResponses([fauxAssistantMessage("Hello")]);
		await session.prompt("Hello");
		const before = sessionManager.getLeafId()!;
		await control.planning.startGoal("Complete the retry fix");
		const withGoal = sessionManager.getLeafId()!;

		await session.navigateTree(before);
		expect(session.planningState.goal).toBeUndefined();
		await session.navigateTree(withGoal);
		expect(session.planningState.goal).toMatchObject({ objective: "Complete the retry fix", status: "stopped" });
	});
});
