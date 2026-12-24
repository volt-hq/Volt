import { afterEach, describe, expect, it, vi } from "vitest";
import { GOAL_ITEMS_MAX, type GoalChecker, type GoalGap } from "../../src/core/goal.ts";
import type { UpdateGoalInput } from "../../src/core/tools/goal.ts";
import { createHarness, type Harness } from "./harness.ts";

describe("updating a goal", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
	});

	async function goalSession(checkGoal?: GoalChecker) {
		const harness = await createHarness({ log: "memory", ...(checkGoal === undefined ? {} : { checkGoal }) });
		harnesses.push(harness);
		const { session } = harness;
		await harness.control.planning.startGoal("Complete the retry fix");
		const update = (input: UpdateGoalInput, signal?: AbortSignal) => session.updateGoal(input, signal, () => {});
		return { session, update };
	}

	it("records outcomes, evidence, and assumptions", async () => {
		const { session, update } = await goalSession();
		await update({
			add: [" A success\n resets the count ", "Failures stop at the limit"],
			assumptions: ["Limit stays 6"],
		});
		await update({ update: [{ id: "1", status: "done", note: "retry.test.ts passes" }] });
		await update({ update: [{ id: "2", status: "open", note: "Writing the test" }] });
		expect(session.planningState.goal).toMatchObject({
			objective: "Complete the retry fix",
			items: [
				{ id: "1", text: "A success resets the count", status: "done", note: "retry.test.ts passes" },
				{ id: "2", text: "Failures stop at the limit", status: "open", note: "Writing the test" },
			],
			assumptions: ["Limit stays 6"],
		});
	});

	it("rejects updates that would lose or hide work, changing nothing", async () => {
		const { session, update } = await goalSession();
		await update({ add: ["First", "Second"] });
		const before = session.planningState.goal;
		await expect(update({ update: [{ id: "1", status: "done" }] })).rejects.toThrow("evidence");
		await expect(update({ update: [{ id: "1", status: "unfinished" }] })).rejects.toThrow("cannot be finished");
		await expect(update({ update: [{ id: "9", status: "open" }] })).rejects.toThrow("no outcome with id 9");
		await expect(
			update({
				update: [
					{ id: "1", status: "open" },
					{ id: "1", status: "done", note: "Twice" },
				],
			}),
		).rejects.toThrow("once per call");
		await expect(update({ add: ["First"] })).rejects.toThrow("no changes");
		await expect(update({ add: Array.from({ length: GOAL_ITEMS_MAX }, (_, i) => `Task ${i}`) })).rejects.toThrow(
			"at most",
		);
		await expect(update({ update: [{ id: "1", status: "done", note: "Passes" }], finish: true })).rejects.toThrow(
			"still open: 2",
		);
		expect(session.planningState.goal).toEqual(before);
	});

	it("does not finish an empty goal, or update one that is not active", async () => {
		const { session, update } = await goalSession(async () => []);
		await expect(update({ finish: true })).rejects.toThrow("Add the goal's outcomes");
		await session.stopGoal();
		await expect(update({ add: ["Late"] })).rejects.toThrow("No goal is active");
	});

	const listed: UpdateGoalInput = { add: ["Outcome"] };
	const markDone: UpdateGoalInput = { update: [{ id: "1", status: "done", note: "Verified" }], finish: true };

	it("completes when every outcome is done and the check finds nothing", async () => {
		const checkGoal = vi.fn<GoalChecker>(async () => []);
		const { session, update } = await goalSession(checkGoal);
		await update(listed);
		await expect(update(markDone)).resolves.toMatchObject({ goal: { status: "complete" }, gaps: [] });
		expect(checkGoal.mock.calls[0]![0]).toMatchObject({ items: [{ status: "done", note: "Verified" }] });
		expect(session.planningState.goal?.status).toBe("complete");
	});

	it("ends as incomplete when an outcome was set aside", async () => {
		const { update } = await goalSession(async () => []);
		await update({ add: ["Reachable", "Needs a login"] });
		const { goal } = await update({
			update: [
				{ id: "1", status: "done", note: "Verified" },
				{ id: "2", status: "unfinished", note: "No credentials" },
			],
			finish: true,
		});
		expect(goal).toMatchObject({ status: "incomplete", reason: "1 of 2 outcomes could not be finished" });
	});

	it("reopens what the check finds, adds what the list lacks, and gives up after three checks", async () => {
		const checks: GoalGap[][] = [
			[{ itemId: "1", reason: "The test is skipped" }, { reason: "The docs still say 3" }],
			[{ itemId: "2", reason: "The docs say 4" }],
			[{ itemId: "2", reason: "The docs say 5" }],
		];
		const { session, update } = await goalSession(async () => checks.shift()!);
		await update(listed);
		const first = await update(markDone);
		expect(first.goal).toMatchObject({
			status: "active",
			checks: 1,
			items: [
				{ id: "1", text: "Outcome", status: "open", note: "Final check: The test is skipped" },
				{ id: "2", text: "The docs still say 3", status: "open" },
			],
		});
		await expect(update({ finish: true })).rejects.toThrow("still open");

		const finishAll = () =>
			update({
				update: session.planningState.goal!.items.map(({ id }) => ({
					id,
					status: "done" as const,
					note: "Verified",
				})),
				finish: true,
			});
		await expect(finishAll()).resolves.toMatchObject({ goal: { status: "active", checks: 2 } });
		await expect(finishAll()).resolves.toMatchObject({
			goal: { status: "incomplete", checks: 3, reason: "the final check found gaps 3 times" },
		});
	});

	it("keeps the goal active when the check cannot run", async () => {
		const { session, update } = await goalSession(async () => {
			throw new Error("overloaded");
		});
		await update(listed);
		await expect(update(markDone)).rejects.toThrow("overloaded");
		expect(session.planningState.goal).toMatchObject({ status: "active", checks: 0, items: [{ status: "done" }] });
	});

	it("ignores the check of a goal the user stopped meanwhile", async () => {
		let stop = async () => {};
		const { session, update } = await goalSession(async () => {
			await stop();
			return [];
		});
		stop = () => session.stopGoal();
		await update(listed);
		await expect(update(markDone)).rejects.toThrow("stopped while its final check ran");
		expect(session.planningState.goal?.status).toBe("stopped");
	});
});
