/**
 * A goal in the TUI: `/goal` starts it, its card and the composer's label show
 * how far it is, Escape stops it also between turns, and only its end alerts.
 */

import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopThemeWatcher } from "../../src/core/theme/runtime.ts";
import type { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import { createTuiHarness, type TuiHarness, waitForScreen } from "./tui-harness.ts";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
	stopThemeWatcher();
});

function call(name: string, input: JsonObject): AssistantMessage {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

const fail = () =>
	fauxAssistantMessage("", {
		stopReason: "error",
		error: { kind: "overloaded", retryable: false, message: "The provider is overloaded" },
	});

async function start() {
	const harness = await createTuiHarness({
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
			terminal: { turnDoneAlert: "notify" },
		},
	});
	harnesses.push(harness);
	const { session } = harness.startup;
	await session.setSessionName("Goal tests");
	const tui = await harness.startMode({ tuiMode: "regular", columns: 110, rows: 40 });
	const notify = vi.spyOn(tui.terminal, "notify").mockImplementation(() => {});
	const press = (key: string) =>
		(tui.mode as unknown as { defaultEditor: CustomEditor }).defaultEditor.handleInput(key);
	return { harness, session, tui, notify, press };
}

describe("a goal in the TUI", () => {
	it("shows its list and progress, and alerts once, when it ends", async () => {
		const { harness, session, tui, notify } = await start();
		harness.faux.setResponses([
			call("update_goal", { add: ["A success resets the count"], assumptions: ["The limit stays at 6"] }),
			fauxAssistantMessage("First step done."),
			call("update_goal", { update: [{ id: "1", status: "done", note: "retry.test.ts passes" }], finish: true }),
			call("report_goal_check", { gaps: [] }),
			fauxAssistantMessage("The retry fix is complete."),
		]);
		await tui.submit("/goal Complete the retry fix");
		await waitForScreen(tui, "The retry fix is complete.");

		const screen = tui.screen();
		expect(screen).toContain("Complete the retry fix");
		expect(screen).toContain("A success resets the count");
		expect(screen).toContain("goal · 1/1 · COMPLETE");
		expect(screen).toContain("ASK VOLT · BUILD");
		for (const internal of ["TRUSTED HOST", "volt-goal", "(id:"]) expect(screen).not.toContain(internal);
		expect(session.planningState.goal?.status).toBe("complete");
		await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
	});

	it("shows that it waits, stops on Escape, and resumes with /goal", async () => {
		const { harness, session, tui, notify, press } = await start();
		harness.faux.setResponses([call("update_goal", { add: ["A success resets the count"] }), fail()]);
		await tui.submit("/goal Complete the retry fix");
		await waitForScreen(tui, "GOAL · 0/1 · waiting");
		expect(session.isBusy).toBe(false);

		press("\x1b");
		await waitForScreen(tui, "GOAL · 0/1 · stopped · /goal resumes");
		expect(session.planningState.goal?.status).toBe("stopped");

		harness.faux.setResponses([
			call("update_goal", { update: [{ id: "1", status: "done", note: "Verified" }], finish: true }),
			call("report_goal_check", { gaps: [] }),
			fauxAssistantMessage("Resumed and complete."),
		]);
		await tui.submit("/goal");
		await waitForScreen(tui, "Resumed and complete.");
		expect(session.planningState.goal?.status).toBe("complete");
		await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
	});

	it("keeps an objective that could not start in the editor", async () => {
		const { session, tui } = await start();
		await tui.submit("/goal");
		await waitForScreen(tui, "Give the goal an objective");

		await session.setAgentMode("plan");
		await session.updatePlan({ steps: [{ text: "Drafted" }] });
		await tui.submit("/goal Complete the retry fix");
		await waitForScreen(tui, "Finish or discard the current plan");
		await waitForScreen(tui, "/goal Complete the retry fix");
	});

	it("leaves the goal with /build", async () => {
		const { harness, session, tui } = await start();
		harness.faux.setResponses([fail()]);
		await tui.submit("/goal Complete the retry fix");
		await waitForScreen(tui, "GOAL · waiting");
		await tui.submit("/build");
		await waitForScreen(tui, "ASK VOLT · BUILD");
		expect(session.planningState).toEqual({ mode: "build", plan: null });
	});
});
