import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import {
	createGoalMessage,
	formatGoalCheckpoint,
	formatGoalList,
	GOAL_CONTINUE_TEXT,
	GOAL_CUSTOM_TYPE,
	type GoalState,
} from "../../src/core/goal.ts";
import {
	PLAN_CHECKPOINT_CUSTOM_TYPE,
	type PlanExecution,
	type PlanningState,
	type PlanPhase,
} from "../../src/core/planning.ts";
import { type CreateAgentSessionOptions, createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager, type SessionReference } from "../../src/core/session-manager.ts";
import { appendsEntryType } from "../utilities/faulty-log.ts";
import { anchorReviewRun, recordReviewDiscussion } from "../utilities/review-runs.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions, holdBuildPreparation } from "./harness.ts";

const OBJECTIVE = "Complete the CSV export, with tests and docs";
const ITEMS: GoalState["items"] = [
	{ id: "1", text: "The export writes every column", status: "done", note: "export.test.ts passes" },
	{ id: "2", text: "The docs describe the export", status: "unfinished", note: "The docs do not build" },
	{ id: "3", text: "The export has a menu entry", status: "open" },
];

const harnesses: Harness[] = [];
const sessions: AgentSession[] = [];
const managers: SessionManager[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) {
		session.dispose();
		await session.waitForClosed();
	}
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	for (const manager of managers.splice(0)) await manager.closePersistence();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function open(options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness(options);
	harnesses.push(harness);
	return harness;
}

function temporaryRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "volt-goal-"));
	roots.push(root);
	return root;
}

function goalState(sessionId: string, fields: Partial<GoalState> = {}): GoalState {
	return {
		id: "seeded-goal",
		sessionId,
		objective: OBJECTIVE,
		status: "active",
		items: ITEMS,
		assumptions: ["The separator stays a comma"],
		checks: 0,
		...fields,
	};
}

/** Commit a goal that already has outcomes. */
async function seedGoal(harness: Harness, fields: Partial<GoalState> = {}): Promise<GoalState> {
	const goal = goalState(harness.session.sessionId, fields);
	await harness.session.sessionWriter.appendPlanningState({ mode: "build", plan: null, goal });
	return goal;
}

function planState(sessionId: string, phase: PlanPhase): PlanningState {
	const executed = phase !== "draft" && phase !== "ready";
	return {
		mode: executed ? "build" : "plan",
		plan: {
			id: "plan-1",
			revision: 2,
			phase,
			title: "Export",
			summary: "Write the export.",
			steps: [{ id: "step-1", text: "Write it", status: phase === "completed" ? "completed" : "pending" }],
			...(executed
				? {
						execution: {
							id: "execution-1",
							approvedRevision: 1,
							strategy: "retain_context",
							sourceSessionId: sessionId,
							targetSessionId: sessionId,
						},
					}
				: {}),
		},
	};
}

function planningEntries(manager: SessionManager) {
	return manager.getEntries().filter((entry) => entry.type === "planning_state_change");
}

function checkpoints(session: AgentSession): string[] {
	return session.messages.flatMap((message) =>
		message.role === "custom" && message.customType === PLAN_CHECKPOINT_CUSTOM_TYPE ? [getMessageText(message)] : [],
	);
}

/** The transition's result, the session's state, and its last event are all `expected`. */
function expectCommitted(harness: Harness, returned: PlanningState, expected: PlanningState): void {
	expect(returned).toEqual(expected);
	expect(harness.session.planningState).toEqual(expected);
	expect(harness.eventsOfType("planning_state_changed").at(-1)?.planning).toEqual(expected);
}

function observed(harness: Harness) {
	return {
		branch: harness.sessionManager.getBranch(),
		planning: harness.session.planningState,
		events: harness.eventsOfType("planning_state_changed").length,
	};
}

async function expectRefused(harness: Harness, transition: () => Promise<PlanningState>, error: string): Promise<void> {
	const before = observed(harness);
	await expect(transition()).rejects.toThrow(error);
	expect(observed(harness)).toEqual(before);
}

describe("goal transitions", () => {
	it.each(["build", "plan"] as const)("starts a goal from %s mode", async (mode) => {
		const harness = await open();
		await harness.session.setAgentMode(mode);
		const objective = `\n${OBJECTIVE}\n`;
		const started = await harness.session.startGoal(objective);
		expectCommitted(harness, started, {
			mode: "build",
			plan: null,
			goal: {
				id: expect.any(String),
				sessionId: harness.session.sessionId,
				objective,
				status: "active",
				items: [],
				assumptions: [],
				checks: 0,
			},
		});
		// The host message that starts the work will carry the goal.
		expect(checkpoints(harness.session)).toEqual([]);
	});

	it("replaces an earlier goal", async () => {
		const harness = await open();
		const earlier = await seedGoal(harness);
		const started = await harness.session.startGoal("Fix the import");
		expect(started.goal).toMatchObject({ objective: "Fix the import", items: [], assumptions: [] });
		expect(started.goal?.id).not.toBe(earlier.id);
		expectCommitted(harness, started, harness.session.planningState);
	});

	it.each(["completed", "handed_off"] as const)("drops a %s plan for a goal", async (phase) => {
		const harness = await open();
		await harness.session.sessionWriter.appendPlanningState(planState(harness.session.sessionId, phase));
		const started = await harness.session.startGoal(OBJECTIVE);
		expect(started).toMatchObject({ mode: "build", plan: null, goal: { objective: OBJECTIVE } });
		expectCommitted(harness, started, harness.session.planningState);
	});

	it.each(["stopped", "incomplete"] as const)("resumes a goal that is %s, with its list", async (status) => {
		const harness = await open();
		const goal = await seedGoal(harness, {
			sessionId: "source-session",
			status,
			checks: 3,
			...(status === "incomplete" ? { reason: "no progress" } : {}),
		});
		const { reason: _reason, ...kept } = goal;
		expectCommitted(harness, await harness.session.resumeGoal(), {
			mode: "build",
			plan: null,
			goal: { ...kept, sessionId: harness.session.sessionId, status: "active", checks: 0 },
		});
	});

	it("stops the active goal", async () => {
		const harness = await open();
		const goal = await seedGoal(harness);
		expectCommitted(harness, await harness.session.stopGoal(), {
			mode: "build",
			plan: null,
			goal: { ...goal, status: "stopped" },
		});
	});

	it("ends the active goal as incomplete, with a reason cut to its limit", async () => {
		const harness = await open();
		const goal = await seedGoal(harness);
		expectCommitted(harness, await harness.session.endGoalIncomplete(" no progress in 5 turns "), {
			mode: "build",
			plan: null,
			goal: { ...goal, status: "incomplete", reason: "no progress in 5 turns" },
		});

		await harness.session.resumeGoal();
		const ended = await harness.session.endGoalIncomplete(`The provider failed: ${"x".repeat(5_000)}`);
		expect(ended.goal).toMatchObject({ status: "incomplete", reason: expect.stringMatching(/^The provider.*x…$/) });
		expect(ended.goal?.reason).toHaveLength(1_000);
	});

	it("neither stops nor ends a goal that is not active, or another one", async () => {
		const harness = await open();
		const unchanged = async (transition: () => Promise<PlanningState>) => {
			const before = observed(harness);
			expect(await transition()).toEqual(before.planning);
			expect(observed(harness)).toEqual(before);
		};
		await unchanged(() => harness.session.stopGoal());
		await unchanged(() => harness.session.endGoalIncomplete("no progress"));
		for (const status of ["stopped", "complete", "incomplete"] as const) {
			await seedGoal(harness, { status });
			await unchanged(() => harness.session.stopGoal());
			await unchanged(() => harness.session.endGoalIncomplete("no progress"));
		}
		await seedGoal(harness);
		await unchanged(() => harness.session.stopGoal("another-goal"));
	});

	it("refuses to start a goal in a review discussion", async () => {
		const root = temporaryRoot();
		const source = await SessionManager.create(root, join(root, "sessions"));
		managers.push(source);
		await anchorReviewRun(source, "run");
		const discussion = { discussionId: "discussion", runId: "run", findingId: "finding", contextSnapshot: {} };
		const child = await recordReviewDiscussion(source, discussion);
		const harness = await open({ sessionManager: await SessionManager.open(child) });
		expect(harness.session.isReviewDiscussion).toBe(true);
		await expectRefused(harness, () => harness.session.startGoal(OBJECTIVE), "cannot run a goal");
	});

	it("refuses an objective that is empty or too long, and keeps the earlier goal", async () => {
		const harness = await open();
		await seedGoal(harness);
		for (const objective of ["", " \n\t"]) {
			await expectRefused(harness, () => harness.session.startGoal(objective), "needs an objective");
		}
		await expectRefused(harness, () => harness.session.startGoal("x".repeat(8_001)), "at most 8000 characters");
	});

	it.each(["draft", "ready", "active"] as const)("refuses to start a goal while a plan is %s", async (phase) => {
		const harness = await open();
		await harness.session.sessionWriter.appendPlanningState(planState(harness.session.sessionId, phase));
		await expectRefused(harness, () => harness.session.startGoal(OBJECTIVE), `the ${phase} plan`);
	});

	it("refuses to start a goal over a plan that opened while Build mode was prepared", async () => {
		const harness = await open();
		await harness.session.setAgentMode("plan");
		const preparation = holdBuildPreparation(harness.session);
		const starting = harness.session.startGoal(OBJECTIVE);
		await preparation.reached;
		await harness.session.sessionWriter.appendPlanningState(planState(harness.session.sessionId, "draft"));
		await expectRefused(
			harness,
			() => {
				preparation.release();
				return starting;
			},
			"the draft plan",
		);
	});

	it("refuses to resume a goal that is missing, active, or complete", async () => {
		const harness = await open();
		await expectRefused(harness, () => harness.session.resumeGoal(), "no goal to resume");
		for (const status of ["active", "complete"] as const) {
			await seedGoal(harness, { status });
			await expectRefused(harness, () => harness.session.resumeGoal(), `this one is ${status}`);
		}
	});

	it("refuses to end a goal as incomplete without a reason", async () => {
		const harness = await open();
		await seedGoal(harness);
		await expectRefused(harness, () => harness.session.endGoalIncomplete(" \n"), "needs a reason");
	});

	it.each(["active", "stopped"] as const)(
		"drops a goal that is %s with a mode switch, also to Build",
		async (status) => {
			const harness = await open();
			for (const mode of ["build", "plan"] as const) {
				await seedGoal(harness, { status });
				expectCommitted(harness, await harness.session.setAgentMode(mode), { mode, plan: null });
				expect(harness.session.planningState).not.toHaveProperty("goal");
			}
			await harness.session.setAgentMode("build");
			const before = observed(harness);
			await harness.session.setAgentMode("build");
			expect(observed(harness)).toEqual(before);
		},
	);

	it.each([
		["emoji", "\u{1f600}"],
		["control characters", "\u0001"],
	])("stops a goal with the longest objective in %s", async (_name, char) => {
		const harness = await open();
		const objective = char.repeat(8_000);
		await harness.session.startGoal(objective);
		expect((await harness.session.stopGoal()).goal).toMatchObject({ objective, status: "stopped" });
	});
});

describe("goals and branches", () => {
	it("stops the goal of a branch that left it active", async () => {
		const leaves: Array<string | null> = [];
		const harness = await open({
			extensionFactories: [
				(volt) => {
					volt.on("session_tree", (event) => {
						leaves.push(event.newLeafId);
					});
				},
			],
		});
		const { session, sessionManager } = harness;
		harness.setResponses([
			fauxAssistantMessage("first"),
			fauxAssistantMessage("second"),
			fauxAssistantMessage("third"),
		]);
		await session.prompt("one");
		const withoutGoal = sessionManager.getLeafId()!;
		const goal = await seedGoal(harness);
		await session.prompt("two");
		const whileActive = sessionManager.getLeafId()!;
		await session.stopGoal();
		await session.prompt("three");
		const afterStop = sessionManager.getLeafId()!;

		await session.navigateTree(whileActive, { summarize: false });
		const stopped: PlanningState = { mode: "build", plan: null, goal: { ...goal, status: "stopped" } };
		expectCommitted(harness, session.planningState, stopped);
		expect(sessionManager.getBranch().at(-1)).toMatchObject({
			type: "planning_state_change",
			parentId: whileActive,
			planning: stopped,
		});
		expect(leaves).toEqual([sessionManager.getLeafId()]);

		const entries = planningEntries(sessionManager).length;
		for (const target of [withoutGoal, afterStop]) {
			await session.navigateTree(target, { summarize: false });
			expect(sessionManager.getLeafId()).toBe(target);
		}
		expect(planningEntries(sessionManager)).toHaveLength(entries);
	});
});

describe("planning changes and branches", () => {
	const MOVED = "moved to another branch";
	const NO_PLAN = "no current plan";
	const PLAN_MODE: PlanningState = { mode: "plan", plan: null };
	const READY_PLAN = planState("any-session", "ready");
	const READY = READY_PLAN.plan!;
	const EXECUTION: PlanExecution = {
		id: "execution-1",
		approvedRevision: READY.revision,
		strategy: "retain_context",
		sourceSessionId: "any-session",
		targetSessionId: "any-session",
	};

	/** The kinds of branch the user moves to. */
	const TARGETS = {
		"in Plan mode without a plan": PLAN_MODE,
		"in Plan mode with the same ready plan": READY_PLAN,
		"in Build mode without a goal": { mode: "build", plan: null },
		"in Build mode with a stopped goal": {
			mode: "build",
			plan: null,
			goal: goalState("any-session", { status: "stopped" }),
		},
	} satisfies Record<string, PlanningState>;
	type Target = keyof typeof TARGETS;

	interface Change {
		name: string;
		/** The state of the branch it is asked for on. */
		from: PlanningState;
		ask: (session: AgentSession) => Promise<PlanningState>;
		/** What it commits there. */
		commits: PlanningState;
		/** What it ends with after a move to each kind of branch: the error's text, or undefined when it resolves. */
		afterMove: Record<Target, string | undefined>;
	}
	const CHANGES: Change[] = [
		{
			name: "the switch to Build",
			from: PLAN_MODE,
			ask: (session) => session.setAgentMode("build"),
			commits: { mode: "build", plan: null },
			afterMove: {
				"in Plan mode without a plan": MOVED,
				"in Plan mode with the same ready plan": MOVED,
				"in Build mode without a goal": undefined,
				"in Build mode with a stopped goal": MOVED,
			},
		},
		{
			name: "a plan approval",
			from: READY_PLAN,
			ask: async (session) => (await session.activatePlan(READY.id, READY.revision, EXECUTION)).planning,
			commits: {
				mode: "build",
				plan: { ...READY, revision: READY.revision + 1, phase: "active", execution: EXECUTION },
			},
			afterMove: {
				"in Plan mode without a plan": NO_PLAN,
				"in Plan mode with the same ready plan": MOVED,
				"in Build mode without a goal": NO_PLAN,
				"in Build mode with a stopped goal": NO_PLAN,
			},
		},
		{
			name: "a plan hand-off",
			from: READY_PLAN,
			ask: (session) => session.markPlanHandedOff(READY.id, READY.revision, EXECUTION),
			commits: {
				mode: "build",
				plan: { ...READY, revision: READY.revision + 1, phase: "handed_off", execution: EXECUTION },
			},
			afterMove: {
				"in Plan mode without a plan": NO_PLAN,
				"in Plan mode with the same ready plan": MOVED,
				"in Build mode without a goal": NO_PLAN,
				"in Build mode with a stopped goal": NO_PLAN,
			},
		},
		{
			name: "a goal start",
			from: PLAN_MODE,
			ask: (session) => session.startGoal(OBJECTIVE),
			commits: {
				mode: "build",
				plan: null,
				goal: expect.objectContaining({ objective: OBJECTIVE, status: "active", items: [] }),
			},
			afterMove: {
				"in Plan mode without a plan": MOVED,
				"in Plan mode with the same ready plan": "the ready plan",
				"in Build mode without a goal": MOVED,
				"in Build mode with a stopped goal": MOVED,
			},
		},
	];

	/** A session on a branch in state `from`, and the leaf of a sibling branch in state `to`. */
	async function openBranches(
		from: PlanningState,
		to: PlanningState,
		options: HarnessOptions = {},
	): Promise<{ harness: Harness; target: string }> {
		const harness = await open(options);
		const { session, sessionManager } = harness;
		await session.sessionWriter.appendCustomEntry("shared");
		const shared = sessionManager.getLeafId()!;
		await session.sessionWriter.appendPlanningState(to);
		const target = sessionManager.getLeafId()!;
		await session.navigateTree(shared, { summarize: false });
		await session.sessionWriter.appendPlanningState(from);
		return { harness, target };
	}

	/** What a change could alter of the branch the session is on. */
	const onBranch = ({ session, sessionManager }: Harness) => ({
		leaf: sessionManager.getLeafId(),
		planning: session.planningState,
		entries: planningEntries(sessionManager).length,
	});

	it.each(CHANGES.flatMap((change) => (Object.keys(TARGETS) as Target[]).map((to) => ({ ...change, to }))))(
		"does not apply $name to a branch $to that the user moved to meanwhile",
		async ({ from, ask, afterMove, to }) => {
			const { harness, target } = await openBranches(from, TARGETS[to]);
			const preparation = holdBuildPreparation(harness.session);
			const asked = ask(harness.session);
			await preparation.reached;
			await harness.session.navigateTree(target, { summarize: false });
			const before = onBranch(harness);
			expect(before).toMatchObject({ leaf: target, planning: TARGETS[to] });
			preparation.release();
			const error = afterMove[to];
			if (error === undefined) expect(await asked).toEqual(TARGETS[to]);
			else await expect(asked).rejects.toThrow(error);
			expect(onBranch(harness)).toEqual(before);
			expect(harness.session.agentMode).toBe(TARGETS[to].mode);
		},
	);

	it.each(CHANGES)(
		"does not apply $name when its wait ends while the move to another branch is being written",
		async ({ from, ask }) => {
			const stopped = TARGETS["in Build mode with a stopped goal"];
			const { harness, target } = await openBranches(from, stopped, { log: "memory" });
			const { session } = harness;
			const { entries } = onBranch(harness);
			const preparation = holdBuildPreparation(session);
			const refused = expect(ask(session)).rejects.toThrow(MOVED);
			await preparation.reached;
			const move = harness.log!.holdNext(appendsEntryType("leaf"));
			const moving = session.navigateTree(target, { summarize: false });
			await move.started;
			// The change asks for its write while the branch is still the one it was asked for on.
			const setPlanning = vi.spyOn(harness.control.conversation, "setPlanning");
			preparation.release();
			await vi.waitFor(() => expect(setPlanning).toHaveBeenCalledOnce());
			expect(session.planningState).toEqual(from);
			move.release();
			await Promise.all([refused, moving]);
			expect(onBranch(harness)).toEqual({ leaf: target, planning: stopped, entries });
			expect(session.agentMode).toBe("build");
		},
	);

	it.each(["in Build mode without a goal", "in Build mode with a stopped goal"] as const)(
		"does not apply a change queued behind the waiting one to a branch %s",
		async (to) => {
			const { harness, target } = await openBranches(PLAN_MODE, TARGETS[to]);
			const preparation = holdBuildPreparation(harness.session);
			const waiting = harness.session.setAgentMode("build");
			const queued = harness.session.setAgentMode("plan");
			const settled = Promise.allSettled([waiting, queued]);
			await preparation.reached;
			await harness.session.navigateTree(target, { summarize: false });
			const before = onBranch(harness);
			preparation.release();
			await settled;
			await expect(queued).rejects.toThrow(MOVED);
			expect(onBranch(harness)).toEqual(before);
			expect(harness.session.agentMode).toBe("build");
		},
	);

	it.each(CHANGES)("applies $name once the wait ends on the same branch", async ({ from, ask, commits }) => {
		const harness = await open();
		await harness.session.sessionWriter.appendPlanningState(from);
		const preparation = holdBuildPreparation(harness.session);
		const asked = ask(harness.session);
		await preparation.reached;
		expect(harness.session.planningState).toEqual(from);
		preparation.release();
		expectCommitted(harness, await asked, commits);
	});

	it("stops the active goal of a branch the user moves to while a change waits", async () => {
		const active: PlanningState = { mode: "build", plan: null, goal: goalState("any-session") };
		const { harness, target } = await openBranches(PLAN_MODE, active);
		const { session } = harness;
		const preparation = holdBuildPreparation(session);
		const building = session.setAgentMode("build");
		await preparation.reached;
		// The move ends only after the release, since the stop it asks for queues behind the waiting change.
		const moving = session.navigateTree(target, { summarize: false });
		await vi.waitFor(() => expect(session.agentMode).toBe("build"));
		preparation.release();
		await expect(building).rejects.toThrow(MOVED);
		await moving;
		expect(session.planningState).toEqual({ ...active, goal: { ...active.goal, status: "stopped" } });
	});
});

describe("goals in the model's context", () => {
	/** The text of the next request the session sends. */
	async function nextRequest(provider: Harness, session: AgentSession): Promise<string> {
		const requests: Context[] = [];
		provider.setResponses([
			(context) => {
				requests.push(structuredClone({ messages: context.messages }));
				return fauxAssistantMessage("Working on it");
			},
		]);
		await session.prompt("Go on");
		expect(requests).toHaveLength(1);
		return requests[0]!.messages.map(getMessageText).join("\n");
	}

	function expectGoalOnce(text: string): void {
		for (const part of [OBJECTIVE, ...ITEMS.flatMap(({ id, text }) => [text, `(id: ${id})`])]) {
			expect(text.split(part), part).toHaveLength(2);
		}
	}

	it("holds the goal once after compaction", async () => {
		const harness = await open({
			extensionFactories: [
				(volt) => {
					volt.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "Earlier work.",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		await seedGoal(harness);
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		await harness.session.compact();
		expectGoalOnce(await nextRequest(harness, harness.session));
	});

	/** A stored session with a user message and `goal`, closed again. */
	async function storeSession(fields: Partial<GoalState> = {}): Promise<SessionReference> {
		const root = temporaryRoot();
		const manager = await SessionManager.create(root, join(root, "sessions"));
		managers.push(manager);
		await manager.logWriter.appendSessionInfo("Export");
		await manager.logWriter.appendMessage({ role: "user", content: "Begin", timestamp: 1 });
		const goal = goalState(manager.getSessionId(), fields);
		await manager.logWriter.appendPlanningState({ mode: "build", plan: null, goal });
		await manager.closePersistence();
		return manager.getSessionRef()!;
	}

	async function withSession<T>(
		provider: Harness,
		ref: SessionReference,
		use: (session: AgentSession) => T | Promise<T>,
		options: Partial<CreateAgentSessionOptions> = {},
	): Promise<T> {
		const { session } = await createAgentSession({
			cwd: provider.tempDir,
			agentDir: provider.tempDir,
			sessionManager: await SessionManager.open(ref),
			model: provider.getModel(),
			authStorage: provider.authStorage,
			modelRegistry: provider.session.modelRegistry,
			settingsManager: provider.settingsManager,
			resourceLoader: provider.session.resourceLoader,
			disableMcp: true,
			...options,
		});
		sessions.push(session);
		try {
			return await use(session);
		} finally {
			session.dispose();
			await session.waitForClosed();
			sessions.splice(sessions.indexOf(session), 1);
		}
	}

	/** The goal messages the user sees: their text, and the state their card shows. */
	const goalNotices = (session: AgentSession) =>
		session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === GOAL_CUSTOM_TYPE && entry.display
					? [{ text: getMessageText(entry), details: entry.details }]
					: [],
			);

	it.each<{ name: string; fields: Partial<GoalState>; status: GoalState["status"]; notices: string[] }>([
		{ name: "keeps its own active goal on reopening", fields: {}, status: "active", notices: [] },
		{
			name: "stops an active goal copied from another session on opening, says so once",
			fields: { sessionId: "another-session" },
			status: "stopped",
			notices: [
				"The goal is stopped here, because this conversation is a copy of another one.\n\n/goal resumes it.",
			],
		},
	])("$name, and holds the goal once", async ({ fields, status, notices }) => {
		const provider = await open();
		const ref = await storeSession(fields);
		const entries = await withSession(provider, ref, (session) => {
			expect(session.planningState.goal).toMatchObject({ status, items: ITEMS });
			expect(checkpoints(session)).toHaveLength(1);
			expect(goalNotices(session)).toEqual(notices.map((text) => ({ text, details: session.planningState })));
			return session.sessionManager.getEntries();
		});
		await withSession(provider, ref, async (session) => {
			expect(session.sessionManager.getEntries()).toEqual(entries);
			expectGoalOnce(await nextRequest(provider, session));
		});
	});

	it.each<{ name: string; fields: Partial<GoalState> }>([
		{ name: "is stopped", fields: { status: "stopped" } },
		{ name: "another session works on", fields: { sessionId: "another-session" } },
	])("sends no message queued for a goal that $name on opening", async ({ fields }) => {
		const provider = await open();
		const ref = await storeSession(fields);
		const manager = await SessionManager.open(ref);
		managers.push(manager);
		await manager.logWriter.queueHostMessages("steer", [createGoalMessage(GOAL_CONTINUE_TEXT)]);
		await manager.closePersistence();
		await withSession(provider, ref, async (session) => {
			await session.resumeRecoveredClientInputs();
			expect(provider.faux.state.callCount).toBe(0);
			expect(session.planningState.goal?.status).toBe("stopped");
			expect(await nextRequest(provider, session)).not.toContain(GOAL_CONTINUE_TEXT);
		});
	});

	it("compares a reopened goal with the newest checkpoint", async () => {
		const provider = await open();
		const ref = await storeSession();
		const reopened: string[][] = [];
		for (const status of ["open", "done", "open"] as const) {
			const manager = await SessionManager.open(ref);
			managers.push(manager);
			const items: GoalState["items"] = [{ id: "1", text: "Tested", status, note: "export.test.ts" }];
			const goal = goalState(ref.sessionId, { items });
			await manager.logWriter.appendPlanningState({ mode: "build", plan: null, goal });
			await manager.closePersistence();
			reopened.push(await withSession(provider, ref, checkpoints));
		}
		const [first, second, third] = reopened;
		expect(first).toHaveLength(1);
		expect(second).toEqual([first![0], expect.stringContaining("[done] Tested")]);
		expect(third).toEqual([...second!, first![0]]);
	});

	it("does not repeat a list the model already has from update_goal", async () => {
		const provider = await open();
		const ref = await storeSession();
		const added = "The export is listed in the menu";
		const before = await withSession(provider, ref, async (session) => {
			const call = fauxToolCall("update_goal", { add: [added] });
			provider.setResponses([
				fauxAssistantMessage(call, { stopReason: "toolUse" }),
				fauxAssistantMessage("Added it"),
			]);
			await session.prompt("Begin");
			expect(session.planningState.goal?.items).toHaveLength(ITEMS.length + 1);
			return checkpoints(session);
		});
		await withSession(provider, ref, async (session) => {
			expect(checkpoints(session)).toEqual(before);
			const text = await nextRequest(provider, session);
			for (const once of [OBJECTIVE, `${added} (id: ${ITEMS.length + 1})`]) {
				expect(text.split(once), once).toHaveLength(2);
			}
		});
	});

	const goalOf = (items: GoalState["items"], objective = OBJECTIVE) => goalState("any-session", { items, objective });
	const checkpointOf = (goal: GoalState) => ({ checkpoint: formatGoalCheckpoint(goal) });
	const startOf = (goal: GoalState) => ({ message: formatGoalCheckpoint(goal) });
	const CONTINUE = { message: GOAL_CONTINUE_TEXT };
	const resultOf = (goal: GoalState, isError = false) => ({ result: [formatGoalList(goal)], isError });
	/** The result of a finish whose check found gaps: the list, then what the check says about it. */
	const checkOf = (goal: GoalState) => ({
		result: [formatGoalList(goal), "The final check found gaps."],
		isError: false,
	});
	const earlier = goalOf([{ ...ITEMS[0]!, status: "open" }]);

	it.each<
		[
			name: string,
			history: Array<{ checkpoint: string } | { message: string } | { result: string[]; isError: boolean }>,
			given: boolean,
		]
	>([
		["the message that started the goal gave the list", [startOf(goalOf(ITEMS))], true],
		["a message that continues the goal is newer than it", [startOf(goalOf(ITEMS)), CONTINUE], true],
		["the message that started the goal gave an earlier list", [startOf(earlier), CONTINUE], false],
		["the result follows the message that started the goal", [startOf(earlier), resultOf(goalOf(ITEMS))], true],
		["another goal started since", [checkpointOf(goalOf(ITEMS)), startOf(goalOf([], "Fix the import"))], false],
		["the result follows the objective's checkpoint", [checkpointOf(earlier), resultOf(goalOf(ITEMS))], true],
		["a final check that found gaps gave the list", [checkpointOf(earlier), checkOf(goalOf(ITEMS))], true],
		["a final check that found gaps gave an earlier list", [checkpointOf(goalOf(ITEMS)), checkOf(earlier)], false],
		["no checkpoint holds the objective", [resultOf(goalOf(ITEMS))], false],
		[
			"the checkpoint before it has a longer objective",
			[checkpointOf(goalOf([], `${OBJECTIVE}, and more`)), resultOf(goalOf(ITEMS))],
			false,
		],
		[
			"another goal's checkpoint is newer",
			[checkpointOf(earlier), checkpointOf(goalOf([], "Fix the import")), resultOf(goalOf(ITEMS))],
			false,
		],
		["the matching result is refused", [checkpointOf(earlier), resultOf(goalOf(ITEMS), true)], false],
		[
			"a refused result follows the matching one",
			[checkpointOf(earlier), resultOf(goalOf(ITEMS)), resultOf(earlier, true)],
			true,
		],
		[
			"the goal changed after the matching result",
			[checkpointOf(earlier), resultOf(goalOf(ITEMS)), resultOf(earlier)],
			false,
		],
		[
			"a checkpoint with another list is newer than the matching result",
			[checkpointOf(earlier), resultOf(goalOf(ITEMS)), checkpointOf(earlier)],
			false,
		],
	])("adds a checkpoint on reopening unless the model has the goal: %s", async (_name, history, given) => {
		const provider = await open();
		const ref = await storeSession();
		const manager = await SessionManager.open(ref);
		managers.push(manager);
		for (const [index, step] of history.entries()) {
			if ("checkpoint" in step) {
				await manager.logWriter.appendCustomMessageEntry(PLAN_CHECKPOINT_CUSTOM_TYPE, step.checkpoint, false);
				continue;
			}
			if ("message" in step) {
				await manager.logWriter.appendCustomMessageEntry(GOAL_CUSTOM_TYPE, step.message, true);
				continue;
			}
			const call = fauxToolCall("update_goal", { add: ["Any"] }, { id: `call-${index}` });
			await manager.logWriter.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
			await manager.logWriter.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: step.result.map((text) => ({ type: "text", text })),
				isError: step.isError,
				timestamp: 1,
			});
		}
		await manager.closePersistence();
		const before = history.filter((step) => "checkpoint" in step).length;
		const after = await withSession(provider, ref, checkpoints);
		expect(after).toHaveLength(before + (given ? 0 : 1));
		if (!given) expect(after.at(-1)).toBe(formatGoalCheckpoint(goalOf(ITEMS)));
	});

	it("leaves out a goal that is not active", async () => {
		const provider = await open();
		for (const status of ["stopped", "complete", "incomplete"] as const) {
			const ref = await storeSession({ status });
			await withSession(provider, ref, (session) => {
				expect(session.planningState.goal?.status).toBe(status);
				expect(checkpoints(session)).toEqual([]);
			});
		}
	});

	it.each(["build", "plan"] as const)("drops the goal of a session opened in %s mode", async (agentMode) => {
		const provider = await open();
		const ref = await storeSession();
		const check = (session: AgentSession) => {
			expect(session.planningState).toEqual({ mode: agentMode, plan: null });
			expect(checkpoints(session)).toEqual([]);
			return planningEntries(session.sessionManager).length;
		};
		const committed = await withSession(provider, ref, check, { agentMode });
		expect(await withSession(provider, ref, check, { agentMode })).toBe(committed);
	});
});
