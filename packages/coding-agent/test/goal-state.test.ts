import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GoalState } from "../src/core/goal.ts";
import {
	clonePlanningState,
	formatPlanningCheckpoint,
	PLAN_MAX_SERIALIZED_BYTES,
	parsePlanningState,
} from "../src/core/planning.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

function goalState(overrides: Partial<GoalState> = {}): GoalState {
	return {
		id: "goal-1",
		sessionId: "session-1",
		objective: "Complete the retry fix",
		status: "active",
		items: [
			{ id: "item-1", text: "A success resets the count", status: "done", note: "retry.test.ts passes" },
			{ id: "item-2", text: "Failures still stop at the limit", status: "open" },
		],
		assumptions: ["The default limit stays at 6"],
		checks: 0,
		...overrides,
	};
}

describe("goal state", () => {
	it("round-trips a goal and copies it", () => {
		const planning = { mode: "build" as const, plan: null, goal: goalState() };
		const parsed = parsePlanningState(JSON.parse(JSON.stringify(planning)));
		expect(parsed).toEqual(planning);

		const copy = clonePlanningState(parsed);
		copy.goal!.items[0]!.status = "open";
		copy.goal!.assumptions.push("Another");
		expect(parsed).toEqual(planning);
	});

	it("omits the goal of a planning state without one", () => {
		expect(Object.keys(parsePlanningState({ mode: "build", plan: null }))).toEqual(["mode", "plan"]);
	});

	it("rejects malformed goals", () => {
		const parse = (goal: unknown) => () => parsePlanningState({ mode: "build", plan: null, goal });
		expect(parse(null)).toThrow("planning.goal is invalid");
		expect(parse({ ...goalState(), status: "paused" })).toThrow("planning.goal is invalid");
		expect(parse({ ...goalState(), budget: 1 })).toThrow("planning.goal is invalid");
		expect(parse(goalState({ objective: "" }))).toThrow("planning.goal is invalid");
		const item = { id: "same", text: "Outcome", status: "open" as const };
		expect(parse(goalState({ items: [item, item] }))).toThrow("duplicated item id");
		expect(parse(goalState({ objective: "x".repeat(PLAN_MAX_SERIALIZED_BYTES) }))).toThrow("limit");
	});

	it("allows a goal only in Build mode without a plan", () => {
		const plan = { id: "plan", revision: 1, phase: "draft", steps: [] };
		expect(() => parsePlanningState({ mode: "plan", plan: null, goal: goalState() })).toThrow("Build mode");
		expect(() => parsePlanningState({ mode: "build", plan, goal: goalState() })).toThrow("without a plan");
	});

	it("gives the model a checkpoint only while the goal is active", () => {
		const checkpoint = formatPlanningCheckpoint({ mode: "build", plan: null, goal: goalState() });
		expect(checkpoint).toContain("Complete the retry fix");
		expect(checkpoint).toContain("[x] A success resets the count (id: item-1, done)");
		expect(checkpoint).toContain("retry.test.ts passes");
		expect(checkpoint).toContain("[ ] Failures still stop at the limit (id: item-2, open)");
		expect(checkpoint).toContain("- The default limit stays at 6");
		for (const status of ["stopped", "complete", "incomplete"] as const) {
			expect(formatPlanningCheckpoint({ mode: "build", plan: null, goal: goalState({ status }) })).toBe("");
		}
	});
});

describe("goal of a reopened session", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "volt-goal-"));
		mkdirSync(join(tempDir, "agent"));
	});
	afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

	async function reopen(sessionManager: SessionManager, agentMode?: "build" | "plan") {
		const agentDir = join(tempDir, "agent");
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({ cwd: tempDir, agentDir, settingsManager });
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir,
			model: getModel("anthropic", "claude-haiku-4-5")!,
			settingsManager,
			sessionManager,
			resourceLoader,
			disableMcp: true,
			...(agentMode === undefined ? {} : { agentMode }),
			sessionStartEvent: { type: "session_start", reason: "resume" },
		});
		const checkpoints = session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "volt-plan-checkpoint");
		const planning = session.planningState;
		session.dispose();
		await session.waitForClosed();
		return { planning, checkpoints };
	}

	it("restores a missing checkpoint of an active goal", async () => {
		const sessionManager = SessionManager.inMemory(tempDir);
		await sessionManager.logWriter.appendMessage({ role: "user", content: "Hello", timestamp: 1 });
		await sessionManager.logWriter.appendPlanningState({ mode: "build", plan: null, goal: goalState() });

		const { planning, checkpoints } = await reopen(sessionManager);
		expect(planning.goal).toEqual(goalState());
		expect(checkpoints).toMatchObject([
			{ content: expect.stringContaining("Complete the retry fix"), display: false },
		]);
	});

	it("drops the goal when the session opens in Plan mode", async () => {
		const sessionManager = SessionManager.inMemory(tempDir);
		await sessionManager.logWriter.appendPlanningState({ mode: "build", plan: null, goal: goalState() });

		const { planning, checkpoints } = await reopen(sessionManager, "plan");
		expect(planning).toEqual({ mode: "plan", plan: null });
		expect(checkpoints).toEqual([]);
	});
});
