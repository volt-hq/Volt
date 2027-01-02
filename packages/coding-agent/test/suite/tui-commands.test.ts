/**
 * The TUI's commands as its protocol client's intents and queries
 * (architecture rewrite §10, Phase 6 slice 9): the model, scope, settings,
 * profile, sign-in, language server, MCP, extension, usage, debug, review,
 * plan, and Fast mode commands. Host settings change through the host's
 * intents and the TUI's display settings in its own settings manager; a
 * provider sign-in shows its page and prompts in the TUI (a key masked, never
 * in the editor's history); a review runs as the conversation's detached
 * `review` work, which the Review screen starts, follows, and cancels, and
 * whose findings it opens.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AssistantMessage,
	createFauxProvider,
	fauxAssistantMessage,
	fauxToolCall,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
} from "@hansjm10/volt-ai";
import type {
	ExtensionSettings,
	GoalStatus,
	IntentDescriptor,
	PlanningState,
	QueryResult,
} from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/index.ts";
import { theme } from "../../src/core/theme/runtime.ts";
import type { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { workOutcomeLine } from "../../src/modes/interactive/components/work-notice.ts";
import { openBrowser } from "../../src/utils/open-browser.ts";
import { holdGit } from "../utilities/node-command-shim.ts";
import { holdBuildPreparation } from "./harness.ts";
import {
	choose,
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

vi.mock("../../src/utils/open-browser.ts", () => ({ openBrowser: vi.fn() }));

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

const SECRET = "sk-test-not-a-real-key";
const ESC = "\x1b";
const ENTER = "\r";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const CTRL_K = "\x0b";

type ModeAccess = {
	defaultEditor: CustomEditor;
	/** The Review screen while it is open. */
	reviewScreen?: { dismiss(): void };
	keybindings: { getKeys(action: string): string[] };
	input: { readonly catalog: { readonly intents: readonly IntentDescriptor[] }; load(): Promise<boolean> };
};

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
	vi.mocked(openBrowser).mockReset();
});

async function start(
	options: TuiHarnessOptions & { tuiMode?: "regular" | "fullscreen" } = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture; access: ModeAccess }> {
	const { tuiMode, globalSettings, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: { ...SETTINGS, ...globalSettings }, ...harnessOptions });
	harnesses.push(harness);
	const tui = await harness.startMode({ tuiMode: tuiMode ?? "regular", columns: 110, rows: 40 });
	return { harness, tui, access: tui.mode as unknown as ModeAccess };
}

/** The global settings file the host and the TUI share. */
function settingsFile(harness: TuiHarness): Record<string, unknown> {
	return JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8")) as Record<string, unknown>;
}

const MODEL_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** A Fast-capable model whose requests go only to the faux provider. */
function fastProvider() {
	const faux = createFauxProvider({ provider: "openai-codex", api: "openai-codex-responses" });
	const extension: ExtensionFactory = (volt: ExtensionAPI) => {
		volt.registerProvider("openai-codex", {
			baseUrl: "https://chatgpt.com/backend-api",
			apiKey: "codex-key",
			api: faux.api,
			streamSimple: faux.streamSimple,
			models: [
				{
					id: "gpt-5.6-sol",
					name: "GPT-5.6 Sol",
					reasoning: true,
					input: ["text"],
					cost: MODEL_COST,
					contextWindow: 128_000,
					maxTokens: 16_384,
				},
			],
		});
	};
	return { extension, faux };
}

/**
 * Stop the reviews that run the way the Review screen does (cancel the work), and close the screen a started
 * review opens, so the next command meets the conversation and not the screen.
 */
async function stopReviews(tui: TuiModeFixture): Promise<void> {
	const stopped: string[] = [];
	for (const item of tui.store.state.work.values()) {
		if (item.kind === "review" && item.outcome === undefined) {
			await tui.store.client.intent("cancel_work", { workId: item.workId });
			stopped.push(item.workId);
		}
	}
	(tui.mode as unknown as ModeAccess).reviewScreen?.dismiss();
	if (stopped.length === 0) return;
	// A review ends after the cancel is sent, and the TUI says so in a line of its own a moment later. Wait for that
	// line: it would otherwise arrive among the lines the test looks at next.
	await vi.waitFor(
		() => {
			const lines = stopped.flatMap((workId) => {
				const item = tui.store.state.work.get(workId);
				return item?.outcome === undefined ? [] : [workOutcomeLine(item).text];
			});
			const screen = tui.screen().replace(/\s+/g, " ");
			expect(lines.some((line) => screen.includes(line))).toBe(true);
		},
		{ timeout: 5_000 },
	);
}

/**
 * Close the Review screen a started review opens, so the status lines behind it show. The review may be running
 * before the TUI has opened the screen on it, so wait for the screen first.
 */
async function closeReviewScreen(tui: TuiModeFixture): Promise<void> {
	const access = tui.mode as unknown as ModeAccess;
	await vi.waitFor(() => expect(access.reviewScreen).toBeDefined());
	access.reviewScreen?.dismiss();
}

/** Move the Review screen's selection to the row of its rail that shows `label`. */
async function selectReviewRow(tui: TuiModeFixture, label: string): Promise<void> {
	await waitForScreen(tui, label);
	for (let moves = 0; ; moves++) {
		// The rail is the first pane of each row of the frame.
		const rail = (await renderedScreen(tui)).split("\n").map((line) => line.split("│")[1] ?? "");
		const wanted = rail.findIndex((row) => row.includes(label));
		const selected = rail.findIndex((row) => row.startsWith(" › "));
		if (wanted !== -1 && wanted === selected) return;
		if (moves > 30) throw new Error(`The Review screen never selected ${label}`);
		if (wanted !== -1 && selected !== -1) tui.terminal.sendInput(wanted > selected ? DOWN : UP);
	}
}

/** Wait for `text` on the screen, wherever the terminal wrapped it. */
async function waitForWrappedText(tui: TuiModeFixture, text: string): Promise<void> {
	await vi.waitFor(() => expect(tui.screen().replace(/\s+/g, " ")).toContain(text), { timeout: 5_000 });
}

/** A turn the faux provider holds open until it is released. */
function heldTurn(text: string) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		started: started.promise,
		release: () => released.resolve(),
		response: (_context: unknown, options: { signal?: AbortSignal } | undefined) =>
			new Promise<AssistantMessage>((resolve, reject) => {
				started.resolve();
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				void released.promise.then(() => resolve(fauxAssistantMessage(text)));
			}),
	};
}

describe("TUI model, mode, and settings commands", () => {
	it.each(["regular", "fullscreen"] as const)(
		"switches Fast mode through the host and shows its reasons (%s)",
		async (tuiMode) => {
			const { harness, tui } = await start({ tuiMode, extension: fastProvider().extension });

			await tui.submit("/fast toggle");
			await waitForScreen(tui, "Usage: /fast [on|off]");
			// The faux model has no Fast mode: the host says so.
			await tui.submit("/fast on");
			await waitForScreen(tui, "Fast mode is not supported for the current provider and model");
			expect(settingsFile(harness)).not.toHaveProperty("defaultFastMode");
			await tui.submit("/fast off");
			await waitForScreen(tui, "Fast mode already disabled");

			await tui.submit("/model openai-codex/gpt-5.6-sol");
			await waitForScreen(tui, "Model: gpt-5.6-sol");
			await tui.submit("/fast");
			await waitForScreen(tui, "Fast mode enabled. Priority processing may cost more. Saved for new sessions.");
			expect(settingsFile(harness).defaultFastMode).toBe(true);
			await vi.waitFor(() => expect(tui.store.state.fastMode).toBe(true));
			await tui.submit("/fast on");
			await waitForScreen(tui, "Fast mode already enabled. Priority processing may cost more.");
			await tui.submit("/fast");
			await waitForScreen(tui, "Fast mode disabled");
			expect(settingsFile(harness).defaultFastMode).toBe(false);
			await vi.waitFor(() => expect(tui.store.state.fastMode).toBe(false));
		},
	);

	it("applies /fast to the next tool-loop request without interrupting the current one", async () => {
		const { extension, faux } = fastProvider();
		const stream = vi.spyOn(faux, "streamSimple");
		const { harness, tui } = await start({
			extension,
			globalSettings: { defaultProfile: "work", profiles: { work: {} } },
		});
		await tui.submit("/model openai-codex/gpt-5.6-sol");
		await waitForScreen(tui, "Model: gpt-5.6-sol");
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				await release.promise;
				return fauxAssistantMessage(fauxToolCall("read", { path: "settings.json" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("Finished reading"),
		]);
		await tui.submit("Read the settings");
		try {
			await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
			await tui.submit("/fast on");
			await vi.waitFor(() => expect(tui.store.state.fastMode).toBe(true));
			expect(tui.store.phase?.operation).toBe("turn");
			expect(settingsFile(harness)).toMatchObject({ profiles: { work: { defaultFastMode: true } } });
			expect(settingsFile(harness)).not.toHaveProperty("defaultFastMode");
		} finally {
			release.resolve();
		}
		await waitForScreen(tui, "Finished reading");
		const requests = stream.mock.calls.filter(([, context]) => context.tools !== undefined);
		expect(requests.map(([, , options]) => options?.inferenceSpeed)).toEqual(["standard", "fast"]);
	});

	it("switches Build and Plan mode through the host, showing a refusal's reason", async () => {
		const { harness, tui } = await start();
		const editor = (tui.mode as unknown as { defaultEditor: CustomEditor }).defaultEditor;
		const planBorder = theme.fg("planMode", "─");
		await tui.submit("/plan");
		await waitForScreen(tui, "Plan mode · agent tools are read-only");
		await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe("plan"));
		// The composer's frame says which mode it sends to: its label and its border's color.
		await waitForScreen(tui, "PLAN · READ-ONLY");
		expect(editor.borderColor("─")).toBe(planBorder);
		await tui.submit("/build");
		await waitForScreen(tui, "Build mode");
		await vi.waitFor(() => expect(tui.store.state.planning?.mode).toBe("build"));
		await vi.waitFor(() => expect(editor.borderColor("─")).not.toBe(planBorder));
		// Nothing followed the first switch, so its divider shows the second one.
		expect(tui.screen()).not.toContain("Plan mode · agent tools are read-only");
		await tui.submit("/build");
		await waitForScreen(tui, "Already in Build mode");

		vi.spyOn(harness.startup.session, "setAgentMode").mockRejectedValueOnce(
			new Error("Cannot enter Plan mode while background jobs are active; abort or wait for them to finish"),
		);
		await tui.submit("/plan");
		await waitForScreen(tui, "Cannot enter Plan mode while background jobs are active");
		expect(tui.store.state.planning?.mode).toBe("build");
	});

	const goalState = (status: GoalStatus): PlanningState => ({
		mode: "build",
		plan: null,
		goal: {
			id: "goal-1",
			sessionId: "any-session",
			objective: "Complete the CSV export",
			status,
			items: [],
			assumptions: [],
			checks: 0,
			...(status === "incomplete" ? { reason: "no progress" } : {}),
		},
	});

	const PLAN_MODE: PlanningState = { mode: "plan", plan: null };
	const BUILD_MODE: PlanningState = { mode: "build", plan: null };
	const READY_PLAN: PlanningState = {
		mode: "plan",
		plan: {
			id: "plan-1",
			revision: 2,
			phase: "ready",
			title: "Export",
			summary: "Write the export.",
			steps: [{ id: "step-1", text: "Write it", status: "pending" }],
		},
	};

	/** What the composer of a branch in `state` shows. */
	const composerLabel = ({ mode, plan, goal }: PlanningState): string => {
		if (plan) return "PLAN READY";
		if (goal) return `GOAL · ${goal.status} · /goal resumes`;
		return mode === "plan" ? "PLAN · READ-ONLY" : "ASK VOLT · BUILD";
	};

	/** What a change could alter of the branch the session is on. */
	const onBranch = ({ sessionManager, planningState }: AgentSession) => ({
		leaf: sessionManager.getLeafId(),
		planning: planningState,
		entries: sessionManager.getEntries().filter((entry) => entry.type === "planning_state_change").length,
	});

	/**
	 * Submit /build on a branch in state `from` and then `next`, move to a sibling branch in state `to` before the
	 * wait for MCP servers ends, and end it: the branch stays as it was, and the TUI shows `refusals` and its mode.
	 * The host tells the branch each was asked for on: the TUI sends no position.
	 */
	async function expectBranchKept(
		scenario: { from: PlanningState; to: PlanningState; refusals: number },
		next?: (tui: TuiModeFixture) => Promise<void> | void,
	): Promise<void> {
		const { harness, tui } = await start();
		const { session } = harness.startup;
		await session.sessionWriter.appendCustomEntry("shared");
		const shared = session.sessionManager.getLeafId()!;
		await session.sessionWriter.appendPlanningState(scenario.to);
		const target = session.sessionManager.getLeafId()!;
		await session.navigateTree(shared, { summarize: false });
		await session.sessionWriter.appendPlanningState(scenario.from);
		await waitForScreen(tui, composerLabel(scenario.from));

		const preparation = holdBuildPreparation(session);
		const intent = vi.spyOn(tui.store.client, "intent");
		const building = tui.submit("/build");
		await preparation.reached;
		const following = next?.(tui);
		const asked = next === undefined ? 1 : 2;
		await vi.waitFor(() => expect(intent).toHaveBeenCalledTimes(asked));
		const settled = Promise.allSettled(intent.mock.results.map((result) => result.value));
		await tui.store.client.intent("navigate_tree", { entryId: target });
		await vi.waitFor(() => expect(tui.store.state.leafId).toBe(target));
		const before = onBranch(session);
		expect(before).toMatchObject({ leaf: target, planning: scenario.to });
		preparation.release();
		await Promise.all([building, following, settled]);
		const screen = await waitForScreen(tui, "moved to another branch", composerLabel(scenario.to));
		expect(screen.split("moved to another branch")).toHaveLength(scenario.refusals + 1);
		expect(tui.store.state.planning).toEqual(scenario.to);
		expect(onBranch(session)).toEqual(before);
		expect(intent.mock.calls.filter(([, , options]) => options?.expectedOrdinal !== undefined)).toEqual([]);
	}

	it.each([
		{ branch: "a Plan branch", to: PLAN_MODE },
		{ branch: "a branch with a stopped goal", to: goalState("stopped") },
	])("shows that /build was refused after a move to $branch, and the mode of that branch", async ({ to }) => {
		await expectBranchKept({ from: PLAN_MODE, to, refusals: 1 });
	});

	it.each<{
		next: string;
		ask: (tui: TuiModeFixture) => Promise<void> | void;
		branch: string;
		from: PlanningState;
		to: PlanningState;
		refusals: number;
	}>([
		...[
			{ next: "/plan", text: "/plan" },
			{ next: "/build", text: "/build" },
			{ next: "/goal", text: "/goal Fix the import" },
			{ next: "a message", text: "typed before the move" },
		].flatMap(({ next, text }) => {
			const typed = { next, ask: (tui: TuiModeFixture) => tui.submit(text), from: PLAN_MODE };
			return [
				{ ...typed, branch: "a Plan branch", to: PLAN_MODE, refusals: 2 },
				// The branch is in Build mode already, so the waiting /build has nothing to change there.
				{ ...typed, branch: "a Build branch", to: BUILD_MODE, refusals: 1 },
				{ ...typed, branch: "a branch with a stopped goal", to: goalState("stopped"), refusals: 2 },
			];
		}),
		{
			next: "Shift+Tab",
			ask: (tui) => tui.terminal.sendInput("\x1b[Z"),
			branch: "a Plan branch",
			from: PLAN_MODE,
			to: PLAN_MODE,
			refusals: 2,
		},
		{
			next: "Execute Plan",
			ask: (tui) => tui.terminal.sendInput("\r"),
			branch: "a branch with the same ready plan",
			from: READY_PLAN,
			to: READY_PLAN,
			refusals: 2,
		},
		{
			next: "Change Plan",
			ask: (tui) => {
				for (const key of ["\x1b[C", "\x1b[C", "\r"]) tui.terminal.sendInput(key);
			},
			branch: "a branch with the same ready plan",
			from: READY_PLAN,
			to: READY_PLAN,
			refusals: 2,
		},
	])("shows that $next, asked for while /build waits, was refused after a move to $branch", async (scenario) => {
		await expectBranchKept(scenario, scenario.ask);
	});

	/** Submit a mode command, or press the mode key, until the host answered it. */
	async function selectMode(tui: TuiModeFixture, how: "/build" | "/plan" | "Shift+Tab"): Promise<void> {
		if (how !== "Shift+Tab") return await tui.submit(how);
		const intent = vi.spyOn(tui.store.client, "intent");
		tui.terminal.sendInput("\x1b[Z");
		await vi.waitFor(() =>
			expect(intent).toHaveBeenCalledExactlyOnceWith(
				"set_agent_mode",
				{ mode: "plan" },
				{ conversation: tui.store.conversation },
			),
		);
		await intent.mock.results[0]!.value;
	}

	/** The mode status the TUI shows, if any. */
	const modeStatus = (screen: string): string | undefined =>
		screen
			.split("\n")
			.map((line) => line.trim())
			.find((line) => /^(Goal dropped|Already in)/.test(line));

	it.each<{ how: "/build" | "/plan" | "Shift+Tab"; goal: GoalStatus | undefined; status: string | undefined }>([
		...(["active", "stopped", "incomplete"] as const).flatMap((goal) => [
			{ how: "/build" as const, goal, status: "Goal dropped; already in Build mode" },
			{ how: "/plan" as const, goal, status: "Goal dropped" },
			{ how: "Shift+Tab" as const, goal, status: "Goal dropped" },
		]),
		...(["complete", undefined] as const).flatMap((goal) => [
			{ how: "/build" as const, goal, status: "Already in Build mode" },
			{ how: "/plan" as const, goal, status: undefined },
			{ how: "Shift+Tab" as const, goal, status: undefined },
		]),
	])("answers $how in Build mode, with a goal that is $goal, with the status: $status", async (scenario) => {
		const { harness, tui } = await start();
		const { session } = harness.startup;
		if (scenario.goal !== undefined) {
			await session.sessionWriter.appendPlanningState(goalState(scenario.goal));
			await vi.waitFor(() => expect(tui.store.state.planning?.goal?.status).toBe(scenario.goal));
		}
		await selectMode(tui, scenario.how);
		const mode = scenario.how === "/build" ? "build" : "plan";
		await waitForScreen(tui, mode === "build" ? "ASK VOLT · BUILD" : "PLAN · READ-ONLY");
		if (scenario.status !== undefined) await waitForScreen(tui, scenario.status);
		expect(modeStatus(await renderedScreen(tui))).toBe(scenario.status);
		expect(session.planningState).toEqual({ mode, plan: null });
		// No goal is left to drop.
		await tui.submit(`/${mode}`);
		await waitForScreen(tui, mode === "build" ? "Already in Build mode" : "Already in Plan mode");
	});

	const GOAL_STOPPED = "Goal stopped; /goal resumes it";

	/** A conversation with a goal in `status`, and no turn that runs. */
	async function withGoal(status: GoalStatus, options: Parameters<typeof start>[0] = {}) {
		const started = await start(options);
		const { session } = started.harness.startup;
		await session.sessionWriter.appendPlanningState(goalState(status));
		await vi.waitFor(() => expect(started.tui.store.state.planning?.goal?.status).toBe(status));
		return { ...started, session, intent: vi.spyOn(started.tui.store.client, "intent") };
	}

	it.each([
		["/goal Complete the CSV export", "Complete the CSV export"],
		["/goal\nComplete the CSV export,\nwith tests", "Complete the CSV export,\nwith tests"],
	])("starts a goal with %j, and resumes it with /goal", async (command, objective) => {
		const { harness, tui, access } = await start();
		const { session } = harness.startup;
		const intent = vi.spyOn(tui.store.client, "intent");
		const turn = heldTurn("Never");
		harness.faux.setResponses([turn.response]);
		await tui.submit(command);
		await turn.started;
		// The host, and not the terminal, knows which branch it was asked for on.
		expect(intent.mock.calls).toEqual([["start_goal", { objective }]]);
		const shown = await waitForScreen(tui, ...objective.split("\n"), "─ GOAL ─");
		// The message is the model's checkpoint; the user sees the goal it carries.
		expect(shown).not.toContain("VOLT GOAL CHECKPOINT");
		expect(shown).not.toContain("No outcomes yet");
		expect(session.planningState.goal).toMatchObject({ objective, status: "active" });
		expect(access.defaultEditor.getText()).toBe("");
		access.defaultEditor.setText("Also");
		await waitForScreen(tui, "─ STEER · ");
		access.defaultEditor.setText("");
		await waitForScreen(tui, "─ GOAL ─");

		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, GOAL_STOPPED, "─ GOAL · stopped · /goal resumes ─");
		expect(session.planningState.goal?.status).toBe("stopped");
		intent.mockClear();
		const resumed = heldTurn("Never");
		harness.faux.setResponses([resumed.response]);
		await tui.submit("/goal");
		await resumed.started;
		expect(intent.mock.calls).toEqual([["start_goal", {}]]);
		expect(session.planningState.goal).toMatchObject({ objective, status: "active" });
		await waitForScreen(tui, "─ GOAL ─");
		await tui.store.client.intent("abort", {});
	});

	it("shows why a goal cannot start, and puts its text back unless the user typed on", async () => {
		const { tui, access, session } = await withGoal("active");
		await tui.submit("/goal Fix the import");
		await waitForScreen(tui, "A goal is already active");
		expect(access.defaultEditor.getText()).toBe("/goal Fix the import");

		const refused = tui.submit(`/goal ${"x".repeat(8_001)}`);
		access.defaultEditor.setText("a draft");
		await refused;
		await waitForWrappedText(tui, '"objective" must have 1 to 8000 characters');
		expect(access.defaultEditor.getText()).toBe("a draft");
		expect(session.planningState).toEqual(goalState("active"));

		await tui.store.client.intent("set_agent_mode", { mode: "build" });
		access.defaultEditor.setText("");
		await tui.submit("/goal");
		await waitForScreen(tui, "There is no goal to resume");
		expect(access.defaultEditor.getText()).toBe("/goal");
	});

	it("stops a goal between its turns with Escape, but a shell command first", async () => {
		const { tui, session, intent } = await withGoal("active");
		await waitForScreen(tui, "─ GOAL · waiting · Escape stop ─");
		void tui.submit("!sleep 5");
		await vi.waitFor(() => expect(tui.store.value("bash")).toMatchObject({ command: "sleep 5" }));
		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(session.isBashRunning).toBe(false));
		await vi.waitFor(() => expect(tui.store.phase?.busy).toBe(false));
		await vi.waitFor(() => expect(tui.store.value("bash")).toBeUndefined());
		expect(intent.mock.calls.slice(1)).toEqual([["abort_bash"]]);
		expect(session.planningState.goal?.status).toBe("active");
		expect(await renderedScreen(tui)).not.toContain(GOAL_STOPPED);

		tui.terminal.sendInput(ESC);
		expect(intent.mock.calls.slice(2)).toEqual([["abort", { withdrawQueued: true }]]);
		await waitForScreen(tui, GOAL_STOPPED);
		expect(session.planningState.goal?.status).toBe("stopped");

		// Nothing is left to stop.
		tui.terminal.sendInput(ESC);
		expect(intent).toHaveBeenCalledTimes(3);
	});

	it("stops a goal with Escape while its request waits to be retried", async () => {
		const { harness, tui } = await start({
			globalSettings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 30_000 } },
		});
		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "overloaded", retryable: true, message: "overloaded_error" },
			}),
		]);
		await tui.submit("/goal Complete the CSV export");
		await waitForScreen(tui, "Retrying (1/3) in");
		const intent = vi.spyOn(tui.store.client, "intent");
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, GOAL_STOPPED);
		expect(intent.mock.calls).toEqual([["abort_retry"]]);
		expect(harness.startup.session.planningState.goal?.status).toBe("stopped");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("stops a goal with Escape during a compaction", async () => {
		const { harness, tui, session, intent } = await withGoal("active", {
			responses: ["first reply", "second reply"],
		});
		await session.prompt("first prompt");
		await session.prompt("second prompt");
		const summary = heldTurn("Never");
		harness.faux.setResponses([summary.response]);
		const compacting = tui.submit("/compact");
		await summary.started;
		await waitForScreen(tui, "Compacting context...");
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, GOAL_STOPPED);
		await compacting;
		expect(intent.mock.calls.slice(1)).toEqual([["abort", { operation: "compaction" }]]);
		expect(session.planningState.goal?.status).toBe("stopped");
	});

	it.each<{ goal: GoalStatus | undefined; running?: true; sent: string[] }>([
		{ goal: "active", sent: ["abort", "new_session"] },
		{ goal: "active", running: true, sent: ["abort", "new_session"] },
		{ goal: "stopped", sent: ["new_session"] },
		{ goal: undefined, sent: ["new_session"] },
	])("sends $sent for /clear, with a goal that is $goal, its turn running: $running", async (scenario) => {
		const { harness, tui } = await start();
		const { session } = harness.startup;
		if (scenario.running) {
			const turn = heldTurn("Never");
			harness.faux.setResponses([turn.response]);
			await tui.submit("/goal Complete the CSV export");
			await turn.started;
		} else if (scenario.goal !== undefined) {
			await session.sessionWriter.appendPlanningState(goalState(scenario.goal));
		}
		await vi.waitFor(() => expect(tui.store.state.planning?.goal?.status).toBe(scenario.goal));
		const left = tui.store.conversation;
		let goal = scenario.goal;
		session.subscribe((event) => {
			if (event.type === "planning_state_changed") goal = event.planning.goal?.status;
		});
		const intent = vi.spyOn(tui.store.client, "intent");
		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		expect(tui.store.conversation).not.toBe(left);
		expect(intent.mock.calls.map(([name]) => name)).toEqual(scenario.sent);
		expect(goal).toBe(scenario.goal === undefined ? undefined : "stopped");
		expect(harness.faux.state.callCount).toBe(scenario.running ? 1 : 0);
	});

	describe("quitting", () => {
		type Quitting = { shutdown(): Promise<void> };
		const GOAL_CHOICES = ["A goal is active", "Stop goal and quit", "Leave running in background"];

		/**
		 * A TUI that quits without ending the test's process; with `inBackground`, its conversation goes on without it, as
		 * one in a daemon worker does. `goal` is active and waits between its turns.
		 */
		async function quittable({ goal, inBackground }: { goal: boolean; inBackground: boolean }) {
			const harness = await createTuiHarness({ globalSettings: SETTINGS });
			harnesses.push(harness);
			const connector = Object.assign(harness.connector, inBackground ? { runsInBackground: true } : {});
			const tui = await harness.startMode({ connector, columns: 110, rows: 40 });
			const { session } = harness.startup;
			if (goal) {
				await session.sessionWriter.appendPlanningState(goalState("active"));
				await vi.waitFor(() => expect(tui.store.state.planning?.goal?.status).toBe("active"));
			}
			const shutdown = vi.spyOn(tui.mode as unknown as Quitting, "shutdown").mockResolvedValue();
			return { harness, tui, session, shutdown, intent: vi.spyOn(tui.store.client, "intent") };
		}

		/** Have a turn run that ends only as it is stopped. */
		async function runTurn({ harness, tui, session }: Awaited<ReturnType<typeof quittable>>): Promise<void> {
			const turn = heldTurn("Never");
			harness.faux.setResponses([turn.response]);
			void session.prompt("Go on");
			await turn.started;
			await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
		}

		it.each([
			{ turn: false, when: "between a goal's turns" },
			{ turn: true, when: "during a goal's turn" },
		])("asks whether to stop the goal or leave it running, $when", async ({ turn }) => {
			const quitting = await quittable({ goal: true, inBackground: true });
			const { tui, session, shutdown, intent } = quitting;
			if (turn) await runTurn(quitting);

			const dismissed = tui.submit("/quit");
			await waitForScreen(tui, ...GOAL_CHOICES);
			tui.terminal.sendInput(ESC);
			await dismissed;
			expect(shutdown).not.toHaveBeenCalled();

			const left = tui.submit("/quit");
			await choose(tui, "Leave running in background");
			await left;
			expect(shutdown).toHaveBeenCalledTimes(1);
			expect(intent).not.toHaveBeenCalled();
			expect(session.planningState.goal?.status).toBe("active");

			shutdown.mockImplementationOnce(async () => {
				expect(session.planningState.goal?.status).toBe("stopped");
				expect(session.isBusy).toBe(false);
			});
			const stopped = tui.submit("/quit");
			await choose(tui, "Stop goal and quit");
			await stopped;
			expect(intent.mock.calls).toEqual([["abort"]]);
			expect(shutdown).toHaveBeenCalledTimes(2);
		});

		it("asks about the turn without a goal, and nothing when neither runs", async () => {
			const quitting = await quittable({ goal: false, inBackground: true });
			const { tui, shutdown } = quitting;
			await tui.submit("/quit");
			expect(shutdown).toHaveBeenCalledTimes(1);
			await runTurn(quitting);
			const asked = tui.submit("/quit");
			await waitForScreen(tui, "A turn is running", "Stop turn and quit", "Leave running in background");
			await choose(tui, "Stop turn and quit");
			await asked;
			expect(shutdown).toHaveBeenCalledTimes(2);
		});

		it("warns once that a goal is active where the conversation ends with the TUI", async () => {
			const quitting = await quittable({ goal: true, inBackground: false });
			const { tui, shutdown } = quitting;
			// Both quits come in the same moment, however long the turn takes to start between them.
			const now = Date.now();
			const quit = async () => {
				const clock = vi.spyOn(Date, "now").mockReturnValue(now);
				await tui.submit("/quit");
				clock.mockRestore();
			};
			await quit();
			await waitForScreen(tui, "Work is active; quitting will interrupt it.");
			expect(shutdown).not.toHaveBeenCalled();
			await runTurn(quitting);
			await quit();
			expect(shutdown).toHaveBeenCalledTimes(1);
		});
	});

	it("selects a model by reference or in the selector, keeping it as the default", async () => {
		const { harness, tui } = await start({
			extension: fastProvider().extension,
			models: [
				{ id: "faux-1", reasoning: false },
				{ id: "faux-2", reasoning: true },
			],
		});
		await tui.submit("/model faux-2");
		await waitForScreen(tui, "Model: faux-2");
		expect(tui.store.state.model).toEqual({ provider: "faux", modelId: "faux-2" });
		await vi.waitFor(() =>
			expect(settingsFile(harness)).toMatchObject({ defaultProvider: "faux", defaultModel: "faux-2" }),
		);

		// No exact match: the selector opens filtered by the text.
		void tui.submit("/model sol");
		await waitForScreen(tui, "gpt-5.6-sol", "Model Name: GPT-5.6 Sol");
		tui.terminal.sendInput("\r");
		await waitForScreen(tui, "Model: gpt-5.6-sol");
		expect(tui.store.state.model).toEqual({ provider: "openai-codex", modelId: "gpt-5.6-sol" });
		await vi.waitFor(() =>
			expect(settingsFile(harness)).toMatchObject({ defaultProvider: "openai-codex", defaultModel: "gpt-5.6-sol" }),
		);
	});

	it("scopes the model cycle through the host, and saves the scope", async () => {
		const { harness, tui } = await start({
			models: [
				{ id: "faux-1", reasoning: false },
				{ id: "faux-2", reasoning: false },
			],
		});
		void tui.submit("/scoped-models");
		await waitForScreen(tui, "faux-1", "faux-2");
		// Enter enables only the highlighted model: the cycle steps through it alone.
		tui.terminal.sendInput("\r");
		await vi.waitFor(async () =>
			expect((await tui.store.client.query("models")).cycleScope).toEqual([{ provider: "faux", modelId: "faux-1" }]),
		);
		expect(settingsFile(harness).enabledModels).toBeUndefined();
		tui.terminal.sendInput("\x13");
		await vi.waitFor(() => expect(settingsFile(harness).enabledModels).toEqual(["faux/faux-1"]));
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, "Model selection saved to settings");
		expect(harness.startup.session.scopedModels.map((scoped) => scoped.model.id)).toEqual(["faux-1"]);
	});

	it("changes host settings through the host and display settings in the TUI's own settings", async () => {
		const { harness, tui } = await start();
		const hostSettings = harness.startup.session.settingsManager;
		void tui.submit("/settings");
		await waitForScreen(tui, "Personality");
		tui.terminal.sendInput("Personality");
		await waitForScreen(tui, "› Personality");
		tui.terminal.sendInput("\r");
		await choose(tui, "pragmatic");
		await vi.waitFor(() => expect(hostSettings.getPersonality()).toBe("pragmatic"));
		expect((await tui.store.client.query("settings")).personality).toBe("pragmatic");

		// A display setting is the TUI's own: written to the settings file, never through the host.
		// (A space would change the highlighted setting: the search is typed without one.)
		for (let index = 0; index < "Personality".length; index++) tui.terminal.sendInput("\x7f");
		tui.terminal.sendInput("Quiet");
		await waitForScreen(tui, "Quiet startup");
		tui.terminal.sendInput("\r");
		await vi.waitFor(() => expect(settingsFile(harness)).toMatchObject({ quietStartup: false }));
		expect(hostSettings.getQuietStartup()).toBe(true);
		expect(settingsFile(harness)).toMatchObject({ personality: "pragmatic" });
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, "Personality: pragmatic");
	});

	it("switches the settings profile through the host, creating it", async () => {
		const { tui } = await start();
		void tui.submit("/profile");
		await choose(tui, "Create new profile");
		await waitForScreen(tui, "Create profile");
		tui.terminal.sendInput("work");
		tui.terminal.sendInput("\r");
		await waitForScreen(tui, "Created profile work. Profile: work.");
		expect((await tui.store.client.query("settings")).profile).toBe("work");
		await tui.submit("/profile work");
		await waitForScreen(tui, "Current profile: work");
		await tui.submit("/profile missing");
		await waitForScreen(tui, 'Profile "missing" is not defined. Run /profile to create it.');
	});

	it("reloads the TUI's keybindings and theme as an extension's command reloads the conversation", async () => {
		const { harness, tui, access } = await start({
			extension: (volt: ExtensionAPI) => {
				volt.registerCommand("reload-all", {
					description: "Reload",
					handler: async (_args, ctx) => {
						await ctx.reload();
					},
				});
			},
		});
		expect(access.keybindings.getKeys("app.debug")).toEqual(["f12"]);
		writeFileSync(join(harness.tempDir, "keybindings.json"), JSON.stringify({ "app.debug": "f10" }));
		await tui.submit("/reload-all");
		await vi.waitFor(() => expect(access.keybindings.getKeys("app.debug")).toEqual(["f10"]));
	});
});

/** The subscription login a test runs. */
interface TestLogin {
	current: (callbacks: OAuthLoginCallbacks) => Promise<OAuthCredentials>;
}

/** Test providers: one that takes an API key, one with a subscription login and quota usage. */
function signInProviders(login: TestLogin) {
	return (volt: ExtensionAPI) => {
		volt.registerProvider("test-keyed", {
			baseUrl: "https://keyed.invalid",
			apiKey: "$VOLT_TEST_UNSET_KEYED_API_KEY",
			api: "openai-completions",
			models: [
				{
					id: "keyed-1",
					name: "Keyed One",
					reasoning: false,
					input: ["text"],
					cost: MODEL_COST,
					contextWindow: 8_192,
					maxTokens: 1_024,
				},
			],
		});
		volt.registerProvider("test-sub", {
			baseUrl: "https://sub.invalid",
			api: "openai-completions",
			oauth: {
				name: "Test Subscription",
				login: (callbacks) => login.current(callbacks),
				refreshToken: async (credentials) => credentials,
				getApiKey: (credentials) => credentials.access,
				fetchSubscriptionUsage: async () => ({
					status: "success",
					snapshot: {
						providerId: "test-sub",
						fetchedAt: Date.now(),
						plan: "pro_plus",
						limits: [{ id: "weekly", label: "Weekly", usedPercent: 25, limitReached: false }],
					},
				}),
			},
			models: [
				{
					id: "sub-1",
					name: "Sub One",
					reasoning: false,
					input: ["text"],
					cost: MODEL_COST,
					contextWindow: 8_192,
					maxTokens: 1_024,
				},
			],
		});
	};
}

describe("TUI sign-in commands", () => {
	it.each(["regular", "fullscreen"] as const)(
		"saves an API key the TUI masked and kept out of the editor's history, and removes it (%s)",
		async (tuiMode) => {
			const login: TestLogin = { current: () => Promise.reject(new Error("No login")) };
			const { harness, tui, access } = await start({ tuiMode, extension: signInProviders(login) });
			const authStorage = harness.startup.session.modelRegistry.authStorage;

			void tui.submit("/login");
			await choose(tui, "Use an API key");
			await waitForScreen(tui, "Select provider to configure:");
			tui.terminal.sendInput("test-keyed");
			await waitForScreen(tui, "test-keyed");
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, "API key for test-keyed");
			tui.terminal.sendInput(SECRET);
			const typing = await renderedScreen(tui);
			expect(typing).not.toContain(SECRET);
			expect(typing).toContain("•".repeat(SECRET.length));
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, "Saved API key for test-keyed. Credentials saved to");
			expect(authStorage.get("test-keyed")).toEqual({ type: "api_key", key: SECRET });
			expect(tui.screen()).not.toContain(SECRET);

			// The key never reached the editor or its history.
			expect(access.defaultEditor.getText()).toBe("");
			tui.terminal.sendInput("\x1b[A");
			await renderedScreen(tui);
			expect(access.defaultEditor.getText()).not.toContain(SECRET);

			access.defaultEditor.setText("");
			void tui.submit("/logout");
			await waitForScreen(tui, "Select provider to logout:");
			tui.terminal.sendInput("test-keyed");
			await waitForScreen(tui, "test-keyed");
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, "Removed stored API key for test-keyed.");
			expect(authStorage.get("test-keyed")).toBeUndefined();
		},
	);

	it("signs in through a provider_auth sign-in page it opens only as https, then shows subscription usage", async () => {
		const login: TestLogin = {
			current: async (callbacks) => {
				callbacks.onAuth({ url: "https://sub.invalid/authorize?client=volt", instructions: "Authorize Volt" });
				const code = await callbacks.onPrompt({ message: "Paste the authorization code" });
				return { access: `token-${code}`, refresh: "refresh", expires: Date.now() + 3_600_000 };
			},
		};
		const { harness, tui } = await start({ extension: signInProviders(login) });

		await tui.submit("/usage");
		await waitForScreen(tui, "No subscription login is configured.");

		void tui.submit("/login");
		await choose(tui, "Use a subscription");
		await waitForScreen(tui, "Select provider to configure:");
		tui.terminal.sendInput("Test Subscription");
		await waitForScreen(tui, "Test Subscription");
		tui.terminal.sendInput("\r");
		await waitForScreen(
			tui,
			"Login to Test Subscription",
			"https://sub.invalid/authorize?client=volt",
			"Authorize Volt",
			"Paste the authorization code",
		);
		expect(openBrowser).toHaveBeenCalledExactlyOnceWith("https://sub.invalid/authorize?client=volt");
		tui.terminal.sendInput("abc123");
		tui.terminal.sendInput("\r");
		await waitForScreen(tui, "Logged in to Test Subscription. Credentials saved to");
		expect(tui.screen()).not.toContain("Login to Test Subscription");
		expect(harness.startup.session.modelRegistry.authStorage.get("test-sub")).toMatchObject({
			type: "oauth",
			access: "token-abc123",
		});

		await tui.submit("/usage");
		await waitForScreen(tui, "Subscription Usage", "Test Subscription · Pro Plus", "Weekly: 75% remaining");
	});

	it("answers a pasted sign-in code, or the sign-in's cancellation, to a provider_auth request it did not start", async () => {
		const { harness, tui } = await start();
		const live = harness.startup.liveState;
		// The TUI's client, as its host attached it: the anchor of the conversation it shows.
		const client = harness.host.clientsOf(harness.connector.conversation).find((attached) => attached.anchor)?.id;
		if (client === undefined) throw new Error("The TUI's client is not attached");
		const ask = (url: string) =>
			live.request({ kind: "provider_auth", provider: "acme", flow: "manual", url }, { client });

		const pasted = ask("https://acme.invalid/login");
		await waitForScreen(tui, "Login to acme", "https://acme.invalid/login", "Paste redirect URL below");
		tui.terminal.sendInput("http://localhost/callback?code=xyz");
		tui.terminal.sendInput("\r");
		expect(await pasted).toMatchObject({
			status: "answered",
			response: { value: "http://localhost/callback?code=xyz" },
		});

		// Only a sign-in /login started opens its page; only an http or https address shows as one.
		expect(openBrowser).not.toHaveBeenCalled();
		const cancelled = ask("file:///etc/passwd");
		await waitForScreen(tui, "The sign-in address is not an http or https URL.");
		tui.terminal.sendInput(ESC);
		expect(await cancelled).toMatchObject({ status: "answered", response: { cancelled: true } });
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("Login to acme"));
	});
});

describe("TUI status commands", () => {
	it("shows language server health from the host's lsp.status, and restarts lazily", async () => {
		const { tui } = await start();
		await tui.submit("/lsp");
		await waitForScreen(tui, "LSP Health", "LSP is disabled. Enable with --lsp or lsp.enabled=true.");
		await tui.submit("/lsp restart");
		await waitForScreen(tui, "LSP is disabled. Run with --lsp or set lsp.enabled=true in settings.");

		const status: QueryResult<"lsp.status"> = {
			enabled: true,
			workspaceRoot: "/workspace",
			servers: [
				{
					name: "typescript",
					workspaceRoot: "/workspace",
					root: "/workspace",
					alive: true,
					openDocuments: 2,
					idleMs: 61_000,
					resolvedExecutable: "/usr/bin/tsserver",
					launchSource: "path",
					attempts: 1,
					state: "ready",
					version: "5.9.0",
					capabilities: ["hover", "definition"],
					breaker: "closed",
					operations: 4,
					failures: 0,
				},
				{
					name: "sourcekit",
					workspaceRoot: "/workspace",
					root: "/workspace",
					alive: false,
					openDocuments: 0,
					idleMs: 0,
					launchSource: "toolchain",
					attempts: 0,
					state: "unused",
					projectContext: "swiftpm-detected",
				},
			],
		};
		const client = tui.store.client;
		const query = client.query.bind(client);
		vi.spyOn(client, "query").mockImplementation(((name: string, params?: unknown) =>
			name === "lsp.status"
				? Promise.resolve(status)
				: query(name as "models", params as undefined)) as typeof client.query);
		const restart = vi.spyOn(client, "intent");
		await tui.submit("/lsp");
		await waitForScreen(
			tui,
			"typescript ready · version 5.9.0 · breaker closed",
			"Capabilities: hover, definition",
			"idle 1m 1s",
			"sourcekit unused · capabilities unknown; not started",
			"Project context: swiftpm-detected",
		);
		expect(restart).not.toHaveBeenCalled();
	});

	it("says MCP is not configured, from the host's mcp.servers", async () => {
		const { tui } = await start();
		await tui.submit("/mcp");
		await waitForScreen(tui, "MCP is not configured.");
	});

	it("lists, disables, enables, and details extensions through the host", async () => {
		const { tui } = await start({
			extensions: [
				{
					manifest: { id: "demo-ext", displayName: "Demo Extension", description: "A demo" },
					factory: () => {},
				},
			],
		});
		const state = async () =>
			(await tui.store.client.query("extensions")).extensions.find((extension) => extension.id === "demo-ext");
		await tui.submit("/extensions disable demo-ext");
		await waitForScreen(tui, "Disabled demo-ext");
		expect(await state()).toMatchObject({ enabled: false });
		await tui.submit("/extensions enable demo-ext");
		await waitForScreen(tui, "Enabled demo-ext");
		expect(await state()).toMatchObject({ enabled: true, state: "active" });

		void tui.submit("/extensions");
		await choose(tui, "Demo Extension (demo-ext) · enabled");
		await choose(tui, "Details");
		await waitForScreen(tui, "Demo Extension", "A demo");
		tui.terminal.sendInput(ESC);
		await tui.submit("/extensions missing-ext");
		await waitForScreen(tui, 'No extension "missing-ext" in this conversation');
	});

	it("captures diagnostics with F12 and /debug without stopping a turn, and reports a failed capture", async () => {
		const { harness, tui, access } = await start();
		const turn = heldTurn("Done");
		harness.faux.setResponses([turn.response]);
		await tui.submit("Keep working");
		await turn.started;
		access.defaultEditor.setText("draft");
		tui.terminal.sendInput("\x1b[24~");
		await waitForScreen(tui, "✓ Tool progress captured", join(harness.tempDir, "debug", "tool-progress-latest.json"));
		expect(access.defaultEditor.getText()).toBe("draft");
		vi.spyOn(harness.startup.session, "captureToolProgressDiagnostics").mockRejectedValueOnce(
			new Error("fixture capture failure"),
		);
		await tui.submit("/debug");
		await waitForScreen(tui, "Failed to write debug log: fixture capture failure");
		expect(tui.store.phase?.operation).toBe("turn");
		turn.release();
		await vi.waitFor(() => expect(tui.store.phase?.operation ?? null).toBeNull());
	});
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
}

/** A repository with one commit and an uncommitted change in the harness's temp dir. */
function reviewRepository(cwd: string): void {
	mkdirSync(join(cwd, "src"), { recursive: true });
	git(cwd, "init", "--initial-branch=main");
	git(cwd, "config", "user.email", "review@example.com");
	git(cwd, "config", "user.name", "Review Test");
	git(cwd, "config", "commit.gpgsign", "false");
	// The harness keeps its session database here, and a review's start writes to it.
	writeFileSync(join(cwd, ".gitignore"), "sessions/\n");
	writeFileSync(join(cwd, "src", "value.ts"), "export const value = 1;\n");
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "Add the value");
	writeFileSync(join(cwd, "src", "value.ts"), "export const value = 2;\n");
}

/** Hold the TUI's requests to its host that `matches` picks until they are released. */
function holdRequests(
	tui: TuiModeFixture,
	method: "intent" | "query",
	matches: (name: unknown, input: unknown) => boolean,
): { release: () => void } {
	const client = tui.store.client;
	const released = Promise.withResolvers<void>();
	const send = client[method].bind(client) as (...args: unknown[]) => Promise<unknown>;
	vi.spyOn(client, method).mockImplementation((async (...args: unknown[]) => {
		if (matches(args[0], args[1])) await released.promise;
		return await send(...args);
	}) as never);
	return { release: () => released.resolve() };
}

/** The review's discovery and verification passes, reporting nothing. */
function quietReview() {
	return [
		fauxAssistantMessage(
			fauxToolCall("report_review_candidates", { summary: "No candidates.", candidates: [], limitations: [] }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("report_review_verification", {
				summary: "Nothing to verify.",
				assessment: "complete",
				decisions: [],
				priorFindingDecisions: [],
				limitations: [],
			}),
			{ stopReason: "toolUse" },
		),
	];
}

describe("TUI reviews", () => {
	/** The inputs the TUI sent to the review intent. */
	const reviewInputs = (intent: { mock: { calls: unknown[][] } }): unknown[] =>
		intent.mock.calls.filter(([name]) => name === "review").map(([, input]) => input);

	/** The conversation's one review, as the client folds its work. */
	const reviewWork = (tui: TuiModeFixture) =>
		[...tui.store.state.work.values()].find((item) => item.kind === "review");

	it.each(["regular", "fullscreen"] as const)(
		"follows the review on the Review screen, and shows its summary there when it completes (%s)",
		async (tuiMode) => {
			const { harness, tui } = await start({ tuiMode });
			reviewRepository(harness.tempDir);
			const discovery = Promise.withResolvers<void>();
			const [candidates, verification] = quietReview();
			harness.faux.setResponses([
				async () => {
					await discovery.promise;
					return candidates!;
				},
				verification!,
			]);
			const source = tui.store.conversation;
			const intent = vi.spyOn(tui.store.client, "intent");

			// The command returns once the review started; the screen is on it, with its stages and its files.
			await tui.submit("/review uncommitted");
			await waitForScreen(
				tui,
				"THIS CONVERSATION (1)",
				"Uncommitted changes",
				"Discovery pass",
				"Verification",
				"M src/value.ts",
				"Cancel review",
			);
			discovery.resolve();
			// Its summary takes the place of its progress. The findings open when the user asks, and the client stays
			// in its conversation until then.
			const summary = await waitForScreen(tui, "RESULT", "No findings.", "COVERAGE", "Open findings");
			expect(summary).not.toContain("PROGRESS");
			expect(summary).not.toContain("Cancel review");
			expect(tui.store.conversation).toBe(source);
			expect(intent.mock.calls.filter(([name]) => name === "review_open_session")).toEqual([]);
		},
	);

	it("shows the review while it captures what it reviews, and cancels it only once that is confirmed", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const capture = holdGit("add");

		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "Uncommitted changes", "Capturing uncommitted changes…", "Snapshot");
		await capture.held();
		// Ctrl+K asks, with keeping the review selected: Enter by habit cancels nothing.
		tui.terminal.sendInput(CTRL_K);
		await waitForScreen(tui, "CANCEL REVIEW", "A cancelled review keeps no findings.", "Keep reviewing");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Capturing uncommitted changes…");
		expect(reviewWork(tui)?.outcome).toBeUndefined();

		tui.terminal.sendInput(CTRL_K);
		await waitForScreen(tui, "CANCEL REVIEW");
		tui.terminal.sendInput(RIGHT);
		tui.terminal.sendInput(ENTER);
		await vi.waitFor(() => expect(reviewWork(tui)).toMatchObject({ outcome: "cancelled" }));
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Review uncommitted changes cancelled");
		expect(harness.faux.state.callCount).toBe(0);
	});

	it("shows why a review captured nothing, on the screen and in the status line", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		git(harness.tempDir, "commit", "-am", "Commit everything");

		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "ERROR", "No uncommitted changes to review.");
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Review uncommitted changes failed: No uncommitted changes to review.");
	});

	it("shows the screen before the host has looked for the branch's pull request", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const lookup = holdRequests(
			tui,
			"query",
			(name, input) => name === "intent_completions" && (input as { field?: string }).field === "url",
		);

		await tui.submit("/review");
		await waitForScreen(tui, "NEW REVIEW", "Uncommitted changes", "Effort", "Start review");
		lookup.release();
		await selectReviewRow(tui, "Uncommitted changes");
		tui.terminal.sendInput(ENTER);
		await discovery.started;
		// The command of the review it started stays in the conversation.
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Equivalent command: /review uncommitted");
		await stopReviews(tui);
	});

	it("reports working to the terminal while /review runs, and done once it completed", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const discovery = Promise.withResolvers<void>();
		const [candidates, verification] = quietReview();
		harness.faux.setResponses([
			async () => {
				await discovery.promise;
				return candidates!;
			},
			verification!,
		]);
		const source = tui.store.conversation;
		const programStatus = async (expected: Record<string, string>): Promise<void> => {
			await vi.waitFor(async () => expect(await tui.terminal.programStatus()).toEqual(expected), {
				timeout: 10_000,
			});
		};

		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "Discovery pass");
		await programStatus({ state: "working", app: "volt" });
		discovery.resolve();
		await waitForScreen(tui, "RESULT", "No findings.");
		await programStatus({ state: "done", app: "volt" });
		expect(tui.store.conversation).toBe(source);
	});

	it("leaves a completed review to the status line and /work when the screen was closed before it ended", async () => {
		const { harness, tui, access } = await start();
		reviewRepository(harness.tempDir);
		const discovery = Promise.withResolvers<void>();
		const [candidates, verification] = quietReview();
		harness.faux.setResponses([
			async () => {
				await discovery.promise;
				return candidates!;
			},
			verification!,
		]);
		const source = tui.store.conversation;
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "Discovery pass");
		// Close the screen: the conversation is the user's again, and the footer's work line follows the review.
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Work · ⠊⠱ running · review");
		access.defaultEditor.setText("typing while it runs");
		await waitForScreen(tui, "typing while it runs");
		discovery.resolve();
		await waitForScreen(tui, "Review uncommitted changes completed");
		// Nothing opens or moves: opening the findings is a round trip, so give one the time to show itself.
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(intent.mock.calls.filter(([name]) => name === "review_open_session")).toEqual([]);
		expect(tui.store.conversation).toBe(source);
		const work = reviewWork(tui);
		expect(work).toMatchObject({ outcome: "completed" });
		// The findings open from the item in /work.
		const opened = await tui.store.client.intent("review_open_session", { runId: work!.workId });
		expect(opened.conversation).toBeDefined();
	});

	it("cancels the review's work from the screen, and stays in the conversation", async () => {
		const { harness, tui, access } = await start();
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const source = tui.store.conversation;
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review uncommitted");
		await discovery.started;
		await waitForScreen(tui, "Uncommitted changes", "Discovery pass");
		tui.terminal.sendInput(CTRL_K);
		await waitForScreen(tui, "CANCEL REVIEW");
		tui.terminal.sendInput(RIGHT);
		tui.terminal.sendInput(ENTER);
		await vi.waitFor(() => expect(reviewWork(tui)).toMatchObject({ outcome: "cancelled" }));
		// The screen says how it ended, and offers nothing of a review without a result.
		const shown = await waitForScreen(tui, "THIS CONVERSATION (1)", "cancelled");
		expect(shown).not.toContain("Open findings");
		expect(tui.store.conversation).toBe(source);
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Review uncommitted changes cancelled");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(intent.mock.calls.filter(([name]) => name === "review_open_session")).toEqual([]);
		access.defaultEditor.setText("after the review");
		await waitForScreen(tui, "after the review");
	});

	it("runs several reviews at once, each its own work, and lists them", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const first = heldTurn("never");
		const second = heldTurn("never");
		harness.faux.setResponses([first.response, second.response]);

		await tui.submit("/review uncommitted");
		await first.started;
		await closeReviewScreen(tui);
		await tui.submit("/review uncommitted --focus second");
		await second.started;
		await waitForScreen(tui, "THIS CONVERSATION (2)");
		const running = [...tui.store.state.work.values()].filter(
			(item) => item.kind === "review" && item.outcome === undefined,
		);
		expect(running).toHaveLength(2);
		await stopReviews(tui);
		await vi.waitFor(() =>
			expect(
				[...tui.store.state.work.values()].filter((item) => item.kind === "review").map((item) => item.outcome),
			).toEqual(["cancelled", "cancelled"]),
		);
	});

	it("offers base branches and recent commits from the host's review completions", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		git(harness.tempDir, "checkout", "-q", "-b", "topic");
		git(harness.tempDir, "commit", "-q", "-am", "Change the value");
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		// The host finds the base unless one is chosen: its row opens the branches.
		await tui.submit("/review");
		await waitForScreen(tui, "Branch against base", "Base", "auto-detected", "/review branch");
		tui.terminal.sendInput(TAB);
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Review › Base branch", "auto-detected", "topic");
		await choose(tui, "main");
		await waitForScreen(tui, "/review branch main");
		// Back on the rail, Enter starts the review as the screen shows it.
		tui.terminal.sendInput(SHIFT_TAB);
		await waitForScreen(tui, "Enter Start review");
		tui.terminal.sendInput(ENTER);
		await discovery.started;
		await waitForScreen(tui, "Discovery pass");
		expect(reviewInputs(intent)).toEqual([{ target: "branch", base: "main" }]);
		await stopReviews(tui);

		// A commit is chosen from the recent ones before its review can start.
		await tui.submit("/review");
		await selectReviewRow(tui, "Commit…");
		await waitForScreen(tui, "choose a commit");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Review › Commit", "Add the value", "Change the value");
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, "choose a commit");
		tui.terminal.sendInput(ESC);
		// The command line takes the commit as an argument, and does not ask.
		await tui.submit("/review commit");
		await waitForScreen(tui, "Name the commit to review, as in /review commit <ref>.");
		expect(reviewInputs(intent)).toHaveLength(1);
	});

	it("shows the options the host declares in one form, and starts with the ones it changed", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		await waitForScreen(
			tui,
			"OPTIONS",
			"Focus",
			"Scope",
			"Effort",
			"standard",
			"Include optional findings",
			"Scope mode",
			"incremental",
			"/review uncommitted",
		);
		tui.terminal.sendInput(TAB);
		tui.terminal.sendInput("auth");
		tui.terminal.sendInput(DOWN);
		tui.terminal.sendInput("src/**");
		tui.terminal.sendInput(DOWN);
		// Effort: standard to high.
		tui.terminal.sendInput(RIGHT);
		tui.terminal.sendInput(DOWN);
		// Include optional findings: on (the default) to off.
		tui.terminal.sendInput(RIGHT);
		tui.terminal.sendInput(DOWN);
		// Scope mode: incremental to full.
		tui.terminal.sendInput(RIGHT);
		// The command that starts the same review follows the form.
		await waitForScreen(tui, "/review uncommitted --focus auth", "--effort high", "--full");
		tui.terminal.sendInput(ENTER);
		await discovery.started;
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Equivalent command: /review uncommitted --focus auth");
		expect(reviewInputs(intent)).toEqual([
			{
				target: "uncommitted",
				focus: "auth",
				scope: "src/**",
				effort: "high",
				includeOptional: false,
				scopeMode: "full",
			},
		]);
		await stopReviews(tui);
	});

	it("starts with no options when the form is as it opened", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		await waitForScreen(tui, "Enter Start review");
		tui.terminal.sendInput(ENTER);
		await discovery.started;
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Equivalent command: /review uncommitted");
		expect(reviewInputs(intent)).toEqual([{ target: "uncommitted" }]);
		await stopReviews(tui);
	});

	it("shows the review models its settings name, and asks for none when a review starts", async () => {
		const { harness, tui } = await start({
			models: [
				{ id: "faux-1", reasoning: false },
				{ id: "faux-2", reasoning: false },
			],
			globalSettings: { reviewModel: "faux/faux-2" },
		});
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		const shown = await waitForScreen(
			tui,
			"Standard · faux-2",
			"FROM REVIEW SETTINGS",
			"Models: faux/faux-2, verified by the same model",
		);
		// The models are settings, which the form does not edit.
		expect(shown).not.toContain("Review model");
		expect(shown).not.toContain("Verifier model");
		tui.terminal.sendInput(ENTER);
		await discovery.started;
		expect(intent.mock.calls.filter(([name]) => name === "set_settings")).toEqual([]);
		expect(reviewInputs(intent)).toEqual([{ target: "uncommitted" }]);
		await stopReviews(tui);
	});

	it("opens the form with the options a review was last started with, but not the focus", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		const first = heldTurn("never");
		const second = heldTurn("never");
		harness.faux.setResponses([first.response, second.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		await waitForScreen(tui, "Effort");
		tui.terminal.sendInput(TAB);
		tui.terminal.sendInput("auth");
		tui.terminal.sendInput(DOWN);
		tui.terminal.sendInput(DOWN);
		// Effort: standard to high.
		tui.terminal.sendInput(RIGHT);
		tui.terminal.sendInput(ENTER);
		await first.started;
		await stopReviews(tui);
		await vi.waitFor(() => expect(settingsFile(harness).reviewLastOptions).toEqual({ standard: { effort: "high" } }));

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		const shown = await waitForScreen(tui, "/review uncommitted --effort high");
		expect(shown).not.toContain("auth");
		tui.terminal.sendInput(ENTER);
		await second.started;
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Equivalent command: /review uncommitted --effort high");
		expect(reviewInputs(intent).at(-1)).toEqual({ target: "uncommitted", effort: "high" });
		await stopReviews(tui);
	});

	it("starts nothing when the screen is closed", async () => {
		const { harness, tui, access } = await start();
		reviewRepository(harness.tempDir);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review");
		await waitForScreen(tui, "NEW REVIEW", "Escape Close");
		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access.reviewScreen).toBeUndefined());
		expect(reviewInputs(intent)).toEqual([]);
		// The editor is back.
		access.defaultEditor.setText("after the screen");
		await waitForScreen(tui, "after the screen");
	});

	it("closes the screen when the client moves to another conversation, whose reviews are not these", async () => {
		const { harness, tui, access } = await start();
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const source = tui.store.conversation;

		await tui.submit("/review uncommitted");
		await discovery.started;
		await waitForScreen(tui, "THIS CONVERSATION (1)", "Discovery pass");
		await stopReviews(tui);
		await tui.submit("/review");
		await waitForScreen(tui, "THIS CONVERSATION (1)", "cancelled");

		// Something other than the screen moves the client: an extension, or another of its own commands.
		await tui.store.client.intent("new_session", {});
		await vi.waitFor(() => expect(tui.store.conversation).not.toBe(source), { timeout: 10_000 });
		await vi.waitFor(() => expect(access.reviewScreen).toBeUndefined());
		// The conversation it moved to shows, with its editor, and has no reviews.
		access.defaultEditor.setText("in the new conversation");
		const shown = await waitForScreen(tui, "in the new conversation");
		expect(shown).not.toContain("THIS CONVERSATION");
		await tui.submit("/review");
		await waitForScreen(tui, "THIS CONVERSATION (0)", "No reviews yet");
	});

	it("starts at once, on the screen, when the command line says everything", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);
		git(harness.tempDir, "checkout", "-q", "-b", "topic");
		git(harness.tempDir, "commit", "-q", "-am", "Change the value");
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit('/review branch main --effort high --scope "src/**"');
		await discovery.started;
		// The screen is on the review it started, not on a form for another.
		const shown = await waitForScreen(tui, "THIS CONVERSATION (1)", "Discovery pass");
		expect(shown).not.toContain("OPTIONS");
		expect(shown).not.toContain("Equivalent command");
		expect(reviewInputs(intent)).toEqual([{ target: "branch", base: "main", effort: "high", scope: "src/**" }]);
		await stopReviews(tui);
	});

	/** Move a checklist's cursor to the box of `name`. */
	async function selectBox(tui: TuiModeFixture, name: string): Promise<void> {
		for (let moves = 0; ; moves++) {
			const screen = await renderedScreen(tui);
			if (new RegExp(`› \\[[ x]\\] ${name} `).test(screen)) return;
			if (moves > 30) throw new Error(`The checklist never reached ${name}:\n${screen}`);
			tui.terminal.sendInput(DOWN);
		}
	}

	it("opens the auxiliary tools of /settings for /review tools, and refuses arguments after it", async () => {
		const { harness, tui } = await start();
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review tools");
		await waitForScreen(tui, "Settings › Auxiliary Review Tools", "ALWAYS ON", "review_diff", "[ ] bash");
		// Back leaves the tools as they were, on their row of the Review settings.
		tui.terminal.sendInput(ESC);
		await waitForScreen(tui, "▸ ● Review", "› Auxiliary tools", "Checkout setup");
		expect(settingsFile(harness).reviewTools).toBeUndefined();

		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "0 of ", "[ Space Toggle ]");
		await selectBox(tui, "bash");
		tui.terminal.sendInput(" ");
		await waitForScreen(tui, "1 of ", "› [x] bash");
		tui.terminal.sendInput(ENTER);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).toMatch(/› Auxiliary tools +bash ▾/));
		expect(settingsFile(harness).reviewTools).toEqual(["bash"]);
		tui.terminal.sendInput(ESC);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("Auxiliary tools"));

		await tui.submit("/review tools now");
		await waitForScreen(tui, 'Unexpected arguments after "tools"', "Usage: /review");
		expect(reviewInputs(intent)).toEqual([]);
	});

	it("opens the review settings from the screen, and shows what they became when they close", async () => {
		const { harness, tui } = await start();
		reviewRepository(harness.tempDir);

		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		await waitForScreen(tui, "FROM REVIEW SETTINGS", "Tools: none", "s Review settings");
		tui.terminal.sendInput("s");
		const settings = await waitForScreen(tui, "▸ ● Review", "› Review model", "Verifier model", "Default engine");
		expect(settings).not.toContain("NEW REVIEW");
		expect(settings).not.toContain("Auto-compact");

		tui.terminal.sendInput(UP);
		await waitForScreen(tui, "› Checkout setup");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Settings › Review Checkout Setup", "Current: none");
		tui.terminal.sendInput("npm ci");
		tui.terminal.sendInput(ENTER);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).toMatch(/› Checkout setup +npm ci ▾/));
		expect(settingsFile(harness).reviewSetup).toEqual({ command: "npm ci" });

		// Escape closes the settings, not the screen they opened over.
		tui.terminal.sendInput(ESC);
		const screen = await waitForScreen(tui, "NEW REVIEW", "FROM REVIEW SETTINGS", "Setup: npm ci");
		expect(screen).not.toContain("CATEGORIES");
		tui.terminal.sendInput(ESC);
		await vi.waitFor(async () => expect(await renderedScreen(tui)).not.toContain("NEW REVIEW"));
	});

	it("opens /settings on what is configured when the host cannot list review engines or tools", async () => {
		const { tui } = await start({ globalSettings: { reviewTools: ["bash"], reviewEngine: "swarm" } });
		const { client } = tui.store;
		const query = client.query.bind(client);
		vi.spyOn(client, "query").mockImplementation(((...args: Parameters<typeof query>) =>
			args[0] === "review.engines" || args[0] === "tools"
				? Promise.reject(new Error("unavailable"))
				: query(...args)) as typeof client.query);

		await tui.submit("/settings");
		await waitForScreen(tui, "CATEGORIES", "● All settings", "Review");
		tui.terminal.sendInput("Defaultengine");
		await vi.waitFor(async () => expect(await renderedScreen(tui)).toMatch(/› Default engine +swarm ▾/));
		tui.terminal.sendInput(ENTER);
		const engines = await waitForScreen(
			tui,
			"Settings › Default Review Engine",
			"The host's review engines could not be read",
			"standard",
		);
		expect(engines).toMatch(/→ swarm +Currently configured/);
		tui.terminal.sendInput(ESC);

		tui.terminal.sendInput("\x15");
		tui.terminal.sendInput("Auxiliarytools");
		await vi.waitFor(async () => expect(await renderedScreen(tui)).toMatch(/› Auxiliary tools +bash ▾/));
		tui.terminal.sendInput(ENTER);
		const tools = await waitForScreen(
			tui,
			"Settings › Auxiliary Review Tools",
			"The conversation's tools could not be read: only the configured ones are listed.",
		);
		expect([...tools.matchAll(/\[[ x]\] (\S+)/g)].map(([box]) => box)).toEqual(["[x] bash"]);
	});

	it("shows a bad flag with the usage line, and starts nothing", async () => {
		const { tui } = await start();
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review uncommitted --effort extreme");
		await waitForScreen(tui, "--effort must be low, standard, or high", "Usage: /review");
		await tui.submit("/review uncommitted --tools bash");
		await waitForScreen(tui, 'Unknown or misplaced argument "--tools"');
		expect(reviewInputs(intent)).toEqual([]);
	});

	it("says so when the host does not describe how /review reads its arguments, or describes it wrongly", async () => {
		const { tui, access } = await start();
		const intent = vi.spyOn(tui.store.client, "intent");
		const real = access.input.catalog;
		const withReview = (change: (descriptor: IntentDescriptor) => IntentDescriptor | undefined) =>
			vi.spyOn(access.input, "catalog", "get").mockReturnValue({
				...real,
				intents: real.intents.flatMap((i) => (i.name === "review" ? (change(i) ?? []) : [i])),
			});
		vi.spyOn(access.input, "load").mockResolvedValue(false);

		withReview(() => undefined);
		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "does not describe how /review reads its arguments");
		// The screen says the same where its options would be, and starts nothing.
		await tui.submit("/review");
		await waitForScreen(tui, "NEW REVIEW", "does not describe how /review reads its arguments");
		tui.terminal.sendInput(ENTER);
		tui.terminal.sendInput(ESC);
		await vi.waitFor(() => expect(access.reviewScreen).toBeUndefined());

		withReview((descriptor) => {
			const input = structuredClone(descriptor.input) as { "x-volt-command": { keyword: { field: string } } };
			input["x-volt-command"].keyword.field = "nope";
			return { ...descriptor, input };
		});
		await tui.submit("/review uncommitted");
		await waitForScreen(tui, "describes /review wrongly", "not a property of the input");
		expect(reviewInputs(intent)).toEqual([]);
	});

	describe("on an extension's engine", () => {
		const ENGINE = "ext:test-extension/swarm";

		/** What each run of the extension's engine was given, and a way to hold it until it is told to finish. */
		function swarmExtension(
			parameters: ExtensionSettings = {
				type: "object",
				properties: {
					workers: { type: "integer", minimum: 1, maximum: 32, default: 30 },
					waveSize: { type: "integer", minimum: 1, maximum: 32 },
					thinking: { type: "string", enum: ["low", "high"], default: "high" },
				},
			},
		) {
			const runs: Array<{ params: Readonly<Record<string, unknown>>; workId: string; tools: readonly string[] }> =
				[];
			const entered = Promise.withResolvers<void>();
			const extension = (volt: ExtensionAPI): void => {
				volt.registerReviewEngine("swarm", {
					label: "Swarm",
					description: "Many reviewers.",
					cost: "Much slower than standard.",
					targets: ["uncommitted", "branch"],
					parameters,
					async run(ctx) {
						runs.push({ params: ctx.params, workId: ctx.workId, tools: ctx.tools });
						entered.resolve();
						ctx.progress({ text: "Wave 1 of 3" });
						await new Promise<void>((resolve) =>
							ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
						);
					},
				});
			};
			return { extension, runs, entered: entered.promise };
		}

		/**
		 * Open the Review screen on a review of the uncommitted changes, with the focus on the form's first field:
		 * the engine, which the host offers for that target.
		 */
		async function openEngineField(tui: TuiModeFixture): Promise<void> {
			await tui.submit("/review");
			await selectReviewRow(tui, "Uncommitted changes");
			await waitForScreen(tui, "Engine", "Start review");
			tui.terminal.sendInput(TAB);
		}

		it("offers the engine in the form, with what it costs, and adds its options to it", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({ extension: swarm.extension });
			reviewRepository(harness.tempDir);
			const intent = vi.spyOn(tui.store.client, "intent");

			// The standard review is the default.
			await openEngineField(tui);
			const standard = await waitForScreen(tui, "‹ Standard ›", "The built-in review.");
			expect(standard).not.toContain("workers");
			tui.terminal.sendInput(RIGHT);
			// The engine says what it costs; its own options follow the review's.
			await waitForScreen(
				tui,
				"‹ Swarm ›",
				"Many reviewers. Much slower than",
				"Focus",
				"Effort",
				"workers",
				"waveSize",
				"thinking",
				"/review uncommitted --engine swarm",
			);
			// Down through focus, scope, effort, optional findings, scope mode, workers, and wave size to thinking.
			for (let field = 0; field < 8; field++) tui.terminal.sendInput(DOWN);
			tui.terminal.sendInput(LEFT);
			tui.terminal.sendInput(ENTER);
			await swarm.entered;
			await closeReviewScreen(tui);
			await waitForScreen(tui, "Equivalent command: /review uncommitted --engine swarm --thinking low");
			expect(reviewInputs(intent)).toEqual([
				{ target: "uncommitted", engine: ENGINE, engineParams: { thinking: "low" } },
			]);
			expect(swarm.runs[0]?.params).toEqual({ workers: 30, thinking: "low" });
			await stopReviews(tui);
		});

		it("remembers the engine's options apart from the built-in review's", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({ extension: swarm.extension });
			reviewRepository(harness.tempDir);
			const intent = vi.spyOn(tui.store.client, "intent");

			await openEngineField(tui);
			tui.terminal.sendInput(RIGHT);
			await waitForScreen(tui, "thinking");
			// Down to thinking, then high to low.
			for (let field = 0; field < 8; field++) tui.terminal.sendInput(DOWN);
			tui.terminal.sendInput(LEFT);
			tui.terminal.sendInput(ENTER);
			await swarm.entered;
			await stopReviews(tui);
			await vi.waitFor(() =>
				expect(settingsFile(harness).reviewLastOptions).toEqual({ [ENGINE]: { thinking: "low" } }),
			);

			// The built-in review's form knows nothing of them; the engine's opens with them.
			await openEngineField(tui);
			await waitForScreen(tui, "/review uncommitted");
			tui.terminal.sendInput(RIGHT);
			await waitForScreen(tui, "/review uncommitted --engine swarm --thinking low");
			tui.terminal.sendInput(ENTER);
			await vi.waitFor(() => expect(swarm.runs).toHaveLength(2), { timeout: 15_000 });
			expect(reviewInputs(intent).at(-1)).toEqual({
				target: "uncommitted",
				engine: ENGINE,
				engineParams: { thinking: "low" },
			});
			await stopReviews(tui);
		});

		describe("with options marked as models", () => {
			const models = [
				{ id: "faux-1", reasoning: false },
				{ id: "faux-2", reasoning: false },
			];
			const parameters: ExtensionSettings = {
				type: "object",
				properties: {
					workerModel: { type: "string", format: "model" },
					verifierModel: { type: "string", format: "model" },
				},
			};

			/** Open the form on the engine, with the focus on its first option, workerModel. */
			async function openForm(tui: TuiModeFixture): Promise<void> {
				await openEngineField(tui);
				tui.terminal.sendInput(RIGHT);
				await waitForScreen(tui, "‹ Swarm ›", "workerModel");
				// Down past focus, scope, effort, optional findings, and scope mode.
				for (let field = 0; field < 6; field++) tui.terminal.sendInput(DOWN);
			}

			/** Wait until the form's row of option `name` shows exactly `value`. */
			async function waitForRow(tui: TuiModeFixture, name: string, value: string): Promise<void> {
				await vi.waitFor(
					async () => {
						const row = (await renderedScreen(tui))
							.split("\n")
							.flatMap((line) => line.split("│"))
							.find((pane) => pane.includes(name));
						expect(row?.slice(row.indexOf(name) + name.length).trim()).toBe(value);
					},
					{ timeout: 5_000 },
				);
			}

			it("lists the host's models for them, starts with the picked one, and remembers it until Default", async () => {
				const swarm = swarmExtension(parameters);
				const { harness, tui } = await start({ extension: swarm.extension, models });
				reviewRepository(harness.tempDir);
				const intent = vi.spyOn(tui.store.client, "intent");

				// Started as it opened: Default leaves the option out.
				await openForm(tui);
				await waitForRow(tui, "workerModel", "‹ Default ›");
				await waitForRow(tui, "verifierModel", "Default");
				tui.terminal.sendInput(ENTER);
				await vi.waitFor(() => expect(swarm.runs).toHaveLength(1), { timeout: 15_000 });
				expect(reviewInputs(intent)).toEqual([{ target: "uncommitted", engine: ENGINE }]);
				expect(settingsFile(harness).reviewLastOptions ?? {}).not.toHaveProperty([ENGINE]);
				await stopReviews(tui);

				// Typing searches the list.
				await openForm(tui);
				tui.terminal.sendInput("faux-2");
				await waitForRow(tui, "workerModel", "‹ faux/faux-2 ›  faux-2 · 1 match");
				tui.terminal.sendInput(ENTER);
				await vi.waitFor(() => expect(swarm.runs).toHaveLength(2), { timeout: 15_000 });
				await closeReviewScreen(tui);
				await waitForWrappedText(
					tui,
					"Equivalent command: /review uncommitted --engine swarm --worker-model faux/faux-2",
				);
				expect(reviewInputs(intent).at(-1)).toEqual({
					target: "uncommitted",
					engine: ENGINE,
					engineParams: { workerModel: "faux/faux-2" },
				});
				await vi.waitFor(() =>
					expect(settingsFile(harness).reviewLastOptions).toEqual({ [ENGINE]: { workerModel: "faux/faux-2" } }),
				);
				await stopReviews(tui);

				// The next form starts at it; stepping back to Default leaves it out and forgets it.
				await openForm(tui);
				await waitForRow(tui, "workerModel", "‹ faux/faux-2 ›");
				tui.terminal.sendInput(LEFT);
				await waitForRow(tui, "workerModel", "‹ faux/faux-1 ›");
				tui.terminal.sendInput(LEFT);
				await waitForRow(tui, "workerModel", "‹ Default ›");
				tui.terminal.sendInput(ENTER);
				await vi.waitFor(() => expect(swarm.runs).toHaveLength(3), { timeout: 15_000 });
				expect(reviewInputs(intent).at(-1)).toEqual({ target: "uncommitted", engine: ENGINE });
				await vi.waitFor(() => expect(settingsFile(harness).reviewLastOptions ?? {}).not.toHaveProperty([ENGINE]));
				await stopReviews(tui);
			});

			it("keeps a remembered bare id, and one the host no longer has, as they are", async () => {
				const swarm = swarmExtension(parameters);
				const remembered = { workerModel: "faux-1", verifierModel: "gone/model" };
				const { harness, tui } = await start({
					extension: swarm.extension,
					models,
					globalSettings: { reviewLastOptions: { [ENGINE]: remembered } },
				});
				reviewRepository(harness.tempDir);
				const intent = vi.spyOn(tui.store.client, "intent");

				await openForm(tui);
				await waitForRow(tui, "workerModel", "‹ faux-1 ›");
				await waitForRow(tui, "verifierModel", "gone/model (unavailable)");
				tui.terminal.sendInput(ENTER);
				await swarm.entered;
				expect(reviewInputs(intent)).toEqual([{ target: "uncommitted", engine: ENGINE, engineParams: remembered }]);
				await stopReviews(tui);
			});

			it("starts a required one empty, and shows the host's refusal when nothing is chosen", async () => {
				const swarm = swarmExtension({ ...parameters, required: ["workerModel"] });
				const { harness, tui } = await start({ extension: swarm.extension, models });
				reviewRepository(harness.tempDir);

				await openForm(tui);
				await waitForRow(tui, "workerModel", "‹ — ›");
				tui.terminal.sendInput(ENTER);
				// The refusal shows above the form, which is as it was to choose one.
				await waitForScreen(tui, "workerModel is required", "‹ — ›", "Start review");
				expect(swarm.runs).toEqual([]);
			});

			it.each([
				["cannot be read", () => Promise.reject(new Error("no models today"))],
				["are none", () => Promise.resolve({ models: [], cycleScope: [] })],
			])("stays a text field when the models %s", async (_name, answer) => {
				const swarm = swarmExtension(parameters);
				const { harness, tui } = await start({ extension: swarm.extension, models });
				reviewRepository(harness.tempDir);
				const client = tui.store.client;
				const intent = vi.spyOn(client, "intent");
				const query = client.query.bind(client);
				vi.spyOn(client, "query").mockImplementation(((name: string, params?: unknown) =>
					name === "models" ? answer() : query(name as "models", params as undefined)) as typeof client.query);

				await openForm(tui);
				tui.terminal.sendInput("some-model");
				tui.terminal.sendInput(UP);
				await waitForRow(tui, "workerModel", "some-model");
				tui.terminal.sendInput(ENTER);
				await swarm.entered;
				expect(reviewInputs(intent)).toEqual([
					{ target: "uncommitted", engine: ENGINE, engineParams: { workerModel: "some-model" } },
				]);
				await stopReviews(tui);
			});
		});

		it("offers the engine only for a target it reviews", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({ extension: swarm.extension });
			reviewRepository(harness.tempDir);

			// The engine reviews uncommitted changes and branches, not a commit.
			await tui.submit("/review");
			await waitForScreen(tui, "Branch against base", "Engine", "Standard");
			await selectReviewRow(tui, "Commit…");
			const commit = await waitForScreen(tui, "One commit", "Effort");
			expect(commit).not.toContain("Engine");
			await selectReviewRow(tui, "Uncommitted changes");
			await waitForScreen(tui, "Engine", "Standard");
		});

		it("runs the engine the reviewEngine setting names, with its flags, unless the line says standard", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({
				extension: swarm.extension,
				// A setup without auxiliary tools has no checkout to prepare, so it is not sent.
				globalSettings: { reviewEngine: "swarm", reviewSetup: { command: "npm ci" } },
			});
			reviewRepository(harness.tempDir);
			const discovery = heldTurn("never");
			harness.faux.setResponses([discovery.response]);
			const intent = vi.spyOn(tui.store.client, "intent");

			// The engine's flags work without --engine, and the status line names where the engine came from.
			await tui.submit("/review uncommitted --workers 4");
			await swarm.entered;
			await closeReviewScreen(tui);
			await waitForScreen(
				tui,
				"Reviewing with the Swarm engine (the reviewEngine setting). Much slower than standard.",
			);
			expect(reviewInputs(intent)).toEqual([
				{ target: "uncommitted", engine: ENGINE, engineParams: { workers: 4 } },
			]);
			await stopReviews(tui);

			// The line overrides the setting, and the engine's flags are then the review's own flags only.
			await tui.submit("/review uncommitted --engine standard --workers 4");
			await waitForScreen(tui, 'Unknown or misplaced argument "--workers"');
			await tui.submit("/review uncommitted --engine standard");
			await discovery.started;
			expect(reviewInputs(intent).at(-1)).toEqual({ target: "uncommitted" });
			await stopReviews(tui);
		});

		it("opens the form on the engine the setting names", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({
				extension: swarm.extension,
				globalSettings: { reviewEngine: "swarm" },
			});
			reviewRepository(harness.tempDir);
			const intent = vi.spyOn(tui.store.client, "intent");

			await tui.submit("/review");
			await selectReviewRow(tui, "Uncommitted changes");
			await waitForScreen(tui, "Engine", "Swarm", "workers", "/review uncommitted --engine swarm");
			tui.terminal.sendInput(ENTER);
			await swarm.entered;
			expect(reviewInputs(intent)).toEqual([{ target: "uncommitted", engine: ENGINE }]);
			await stopReviews(tui);
		});

		it("warns and runs the standard engine when the setting names one the host does not offer", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({
				extension: swarm.extension,
				globalSettings: { reviewEngine: "nothing" },
			});
			reviewRepository(harness.tempDir);
			const discovery = heldTurn("never");
			harness.faux.setResponses([discovery.response]);
			const intent = vi.spyOn(tui.store.client, "intent");

			await tui.submit("/review uncommitted");
			await discovery.started;
			await closeReviewScreen(tui);
			await waitForWrappedText(
				tui,
				'The reviewEngine setting names "nothing", which this host does not offer. Available: standard, swarm. Reviewing with the standard engine.',
			);
			expect(reviewInputs(intent)).toEqual([{ target: "uncommitted" }]);
			await stopReviews(tui);

			// The screen says the same above a new review, which it starts on the standard engine.
			await tui.submit("/review");
			await waitForScreen(tui, 'The reviewEngine setting names "nothing"', "Engine", "Standard");
		});

		it("starts the engine the line names, with its own flags and the configured auxiliary tools and setup", async () => {
			const swarm = swarmExtension();
			// The tools and checkout setup configured for reviews are every engine's, as the built-in review's.
			const { harness, tui } = await start({
				extension: swarm.extension,
				globalSettings: { reviewTools: ["bash"], reviewSetup: { command: "npm ci --ignore-scripts" } },
			});
			reviewRepository(harness.tempDir);
			const intent = vi.spyOn(tui.store.client, "intent");

			await tui.submit("/review uncommitted --engine swarm --workers 4 --wave-size 2 --focus auth");
			await swarm.entered;
			// The engine's own progress shows on the screen.
			await waitForScreen(tui, "Wave 1 of 3");
			expect(reviewInputs(intent)).toEqual([
				{
					target: "uncommitted",
					engine: ENGINE,
					focus: "auth",
					engineParams: { workers: 4, waveSize: 2 },
					tools: ["bash"],
					setup: { command: "npm ci --ignore-scripts" },
				},
			]);
			expect(swarm.runs[0]).toMatchObject({
				params: { workers: 4, waveSize: 2, thinking: "high" },
				tools: ["bash"],
			});
			await stopReviews(tui);
			await vi.waitFor(() =>
				expect(harness.startup.session.work.get(swarm.runs[0]!.workId)).toMatchObject({ outcome: "cancelled" }),
			);
		});

		it("shows its findings as any review's, and opens the conversation that fixes the chosen ones", async () => {
			const { harness, tui } = await start({
				extension: (volt) => {
					volt.registerReviewEngine("quick", {
						label: "Quick",
						description: "Finds one thing.",
						targets: ["uncommitted"],
						async run(ctx) {
							const hunks = ctx.changedFiles().flatMap((file) => file.hunks.map((hunk) => hunk.id));
							ctx.pass().diff(hunks, 64 * 1024);
							const checked = { method: "Read it.", rationale: "It is there.", confidence: 0.9 };
							await ctx.submit({
								candidates: {
									summary: "One thing found.",
									limitations: [],
									candidates: [
										{
											candidateId: "c1",
											title: "Value changed",
											body: "The constant changed from 1 to 2.",
											trigger: "Read the constant.",
											impact: "Callers see 2.",
											category: "correctness",
											rootCauseKey: "value-changed",
											priority: 1,
											confidence: 0.9,
											changeLocation: { path: "src/value.ts", side: "head", startLine: 1, endLine: 1 },
											evidenceLocations: [],
										},
									],
								},
								verification: {
									summary: "Checked.",
									assessment: "complete",
									decisions: [{ candidateId: "c1", outcome: "accept", ...checked }],
									priorFindingDecisions: [],
									limitations: [],
								},
							});
						},
					});
				},
			});
			reviewRepository(harness.tempDir);
			const source = tui.store.conversation;
			const intent = vi.spyOn(tui.store.client, "intent");

			await tui.submit("/review uncommitted --engine quick");
			// The review completed: its summary shows, and the client is where it was.
			const summary = await waitForScreen(tui, "complete · 1 finding", "P1 Value changed", "Open findings");
			// The host reviews a target again only on the built-in engine.
			expect(summary).not.toContain("Rerun");
			expect(tui.store.conversation).toBe(source);

			tui.terminal.sendInput(ENTER);
			const findings = await waitForScreen(
				tui,
				"FINDINGS (1)",
				"1 blocking · 0 optional",
				"The constant changed from 1 to 2.",
				"Fix this finding",
			);
			expect(findings).not.toContain("Rerun");
			tui.terminal.sendInput(ENTER);
			await vi.waitFor(() => expect(tui.store.conversation).not.toBe(source), { timeout: 10_000 });
			const work = [...harness.startup.session.work.list()].find((item) => item.kind === "review");
			const opened = intent.mock.calls.filter(([name]) => name === "review_open_session");
			expect(opened).toEqual([["review_open_session", { runId: work?.workId, findingIds: [expect.any(String)] }]]);
			// The conversation of the findings, seeded with the one that was chosen.
			await waitForScreen(tui, "Uncommitted changes", "Value changed");
		});

		it("names the engines the host offers when the line names one it does not, and runs standard the built-in way", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({ extension: swarm.extension });
			reviewRepository(harness.tempDir);
			const discovery = heldTurn("never");
			harness.faux.setResponses([discovery.response]);
			const intent = vi.spyOn(tui.store.client, "intent");

			await tui.submit("/review uncommitted --engine nothing");
			await waitForScreen(tui, 'Unknown review engine "nothing". Available: standard, swarm.');
			await tui.submit("/review uncommitted --engine swarm --colour red");
			await waitForScreen(tui, 'Unknown or misplaced argument "--colour"');
			// The engine's flags are not the built-in review's.
			await tui.submit("/review uncommitted --engine standard --workers 4");
			await waitForScreen(tui, 'Unknown or misplaced argument "--workers"');
			expect(reviewInputs(intent)).toEqual([]);
			expect(swarm.runs).toEqual([]);

			await tui.submit("/review uncommitted --engine standard");
			await discovery.started;
			expect(reviewInputs(intent)).toEqual([{ target: "uncommitted" }]);
			await stopReviews(tui);
		});

		it("says what the engine refuses by name, before anything starts", async () => {
			const swarm = swarmExtension();
			const { harness, tui } = await start({ extension: swarm.extension });
			reviewRepository(harness.tempDir);
			await tui.submit("/review uncommitted --engine swarm --workers 99");
			await waitForScreen(tui, "--workers must be an integer from 1 to 32");
			await tui.submit("/review pr --engine swarm");
			await waitForScreen(tui, "The Swarm engine does not review a pr target");
			expect(swarm.runs).toEqual([]);
		});
	});

	it("reviews the branch together with its uncommitted changes", async () => {
		const { harness, tui } = await start();
		// A committed file on main, edited in the workspace: the branch has no commits of its own.
		reviewRepository(harness.tempDir);
		git(harness.tempDir, "checkout", "-q", "-b", "topic");
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review branch-uncommitted main");
		await discovery.started;
		await waitForScreen(tui, "THIS CONVERSATION (1)", "ranch and uncommitted changes");
		expect(intent).toHaveBeenCalledWith(
			"review",
			expect.objectContaining({ target: "branch_uncommitted", base: "main" }),
		);
		await stopReviews(tui);
	});

	it("reviews with the configured auxiliary tools, and says which it omitted", async () => {
		const { harness, tui } = await start({ globalSettings: { reviewTools: ["bash", "missing-tool"] } });
		reviewRepository(harness.tempDir);
		const discovery = heldTurn("never");
		harness.faux.setResponses([discovery.response, heldTurn("never").response]);
		const intent = vi.spyOn(tui.store.client, "intent");

		await tui.submit("/review uncommitted");
		await discovery.started;
		await closeReviewScreen(tui);
		await waitForScreen(tui, "Not available to reviews, left out: missing-tool");
		expect(intent).toHaveBeenCalledWith(
			"review",
			expect.objectContaining({ target: "uncommitted", tools: ["bash"] }),
		);
		await stopReviews(tui);

		// A review started on the screen says it there, where it is read.
		await tui.submit("/review");
		await selectReviewRow(tui, "Uncommitted changes");
		await waitForScreen(tui, "Tools: bash", "Enter Start review");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, "Not available to reviews, left out: missing-tool", "running");
		await stopReviews(tui);
	});
});
