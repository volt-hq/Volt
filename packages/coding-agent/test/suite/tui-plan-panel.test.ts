/**
 * Regular mode's plan panel in the whole TUI: where it stands, who has the
 * keys, and what a resize or another TUI mode makes of it.
 */

import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { Component, TuiMode } from "@hansjm10/volt-tui";
import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomEditor } from "../../src/modes/interactive/components/custom-editor.ts";
import type { PlanInspectorComponent } from "../../src/modes/interactive/components/plan-inspector.ts";
import type { PlanDetailsComponent } from "../../src/modes/interactive/components/plan-status.ts";
import {
	createTuiHarness,
	planPanelRows,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

interface ModeControl {
	renderer: { getFocusedComponent(): Component | null };
	defaultEditor: CustomEditor;
	planDetails: PlanDetailsComponent | undefined;
	planInspector: PlanInspectorComponent;
	switchTuiMode(mode: TuiMode): boolean;
}

const PLAN_TITLE = "Panel check";
const LONG_REPLY = `LONG_START ${"words ".repeat(22)}LONG_END`;
const MESSAGES = ["question one", "answer one", "question two", LONG_REPLY, "question three", "answer three"];

const ALT_P = "\x1bp";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const PAGE_DOWN = "\x1b[6~";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

/**
 * The TUI at 160x40 on a conversation of three turns with an executing plan of 12 steps on step `running`. The
 * panel names that step in its header and shows 8 of the plan's 18 rows, whose first step is on the fifth.
 */
async function start(running: number) {
	const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
	harnesses.push(harness);
	const session = harness.startup.session;
	await session.setAgentMode("plan");
	const draft = await session.updatePlan({
		title: PLAN_TITLE,
		summary: "Check the panel.",
		steps: Array.from({ length: 12 }, (_, index) => ({ text: `Panel step ${index + 1}` })),
	});
	const ready = await session.submitPlan({
		planId: draft.id,
		expectedRevision: draft.revision,
		title: PLAN_TITLE,
		summary: "Check the panel.",
	});
	await session.activatePlan(ready.id, ready.revision, {
		id: "panel-check-execution",
		approvedRevision: ready.revision,
		strategy: "retain_context",
		sourceSessionId: session.sessionId,
		targetSessionId: session.sessionId,
	});
	const stepId = (step: number): string => draft.steps[step - 1]!.id;
	/** Complete the step before `step` and start it, as the agent does in one update. */
	const startStep = async (step: number): Promise<void> => {
		const { id, revision } = session.planningState.plan!;
		await session.updatePlanProgress({
			planId: id,
			expectedRevision: revision,
			updates: [
				...(step > 1 ? [{ id: stepId(step - 1), status: "completed" as const }] : []),
				{ id: stepId(step), status: "in_progress" as const },
			],
		});
	};
	for (let step = 1; step <= running; step++) await startStep(step);

	const tui = await harness.startMode({ columns: 160, rows: 40 });
	for (let index = 0; index < MESSAGES.length; index += 2) {
		harness.faux.setResponses([fauxAssistantMessage(MESSAGES[index + 1]!)]);
		await session.prompt(MESSAGES[index]!);
		await session.waitForIdle();
	}
	await waitForScreen(tui, MESSAGES.at(-1)!, "◆ PLAN · EXECUTING");
	return { tui, control: tui.mode as unknown as ModeControl, startStep };
}

async function panelRows(tui: TuiModeFixture): Promise<string[]> {
	return planPanelRows(await renderedScreen(tui));
}

/** The plan rows the panel shows, as its header gives them. */
async function position(tui: TuiModeFixture): Promise<string | undefined> {
	return /rows \d+–\d+\/\d+/.exec((await panelRows(tui)).join("\n"))?.[0];
}

/** Every message is in the terminal once: in scrollback or on the screen. */
function expectEachMessageOnce(tui: TuiModeFixture): void {
	const rows = tui.terminal.getScrollBuffer();
	for (const message of MESSAGES) {
		expect(rows.filter((row) => row.includes(message.slice(0, 40).trimEnd()))).toHaveLength(1);
	}
}

describe("the plan panel in regular mode", () => {
	it("stands directly above the editor at full width, under a transcript at full width", async () => {
		const { tui, control } = await start(1);
		const screen = await renderedScreen(tui);
		const rows = screen.split("\n");
		const panel = planPanelRows(screen);
		expect(panel).toHaveLength(12);
		expect(panel[0]).toMatch(/^ ◆ PLAN · EXECUTING .*(alt|option)\+p focus$/);
		expect(visibleWidth(panel[0]!)).toBe(159);
		expect(panel.at(-1)).toMatch(/scroll.*page/);
		const border = rows.indexOf(panel[0]!) + panel.length;
		expect(rows[border]).toContain("ASK VOLT · BUILD");
		expect(visibleWidth(rows[border]!)).toBe(160);
		expect(rows.slice(0, border).join("\n")).not.toContain("│");
		expect(rows.some((row) => row.includes("LONG_START") && row.includes("LONG_END"))).toBe(true);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expectEachMessageOnce(tui);
	});

	it("takes the focus for Alt+P and /plan-details, scrolls, and gives it back for Escape", async () => {
		const { tui, control, startStep } = await start(1);
		tui.terminal.sendInput(ALT_P);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		const focused = await panelRows(tui);
		expect(focused[0]).toMatch(/escape back$/);
		expect(focused.join("\n")).not.toContain("Panel step 12");
		expect(await position(tui)).toBe("rows 1–8/18");

		tui.terminal.sendInput(DOWN);
		expect(await position(tui)).toBe("rows 2–9/18");
		tui.terminal.sendInput(PAGE_DOWN);
		expect(await position(tui)).toBe("rows 10–17/18");
		const scrolled = await panelRows(tui);
		expect(scrolled.join("\n")).toContain("○ 12 Panel step 12");
		expect(scrolled).toHaveLength(focused.length);

		tui.terminal.sendInput(ESCAPE);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput("typed after");
		expect(control.defaultEditor.getText()).toBe("typed after");
		expect(await position(tui)).toBe("rows 10–17/18");

		// Progress neither moves the panel nor takes the focus; the header names the step that runs now.
		await startStep(2);
		await waitForScreen(tui, " 1/12");
		expect((await panelRows(tui))[2]).toBe(" ● 2 Panel step 2");
		expect(await position(tui)).toBe("rows 10–17/18");
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expect(control.defaultEditor.getText()).toBe("typed after");

		await tui.submit("/plan-details");
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		tui.terminal.sendInput(ALT_P);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
	});

	it("gives way to the strip in a smaller terminal and comes back with the focus Plan Details had", async () => {
		const { tui, control } = await start(8);
		tui.terminal.sendInput(ALT_P);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.resize(120, 40);
		const strip = await waitForScreen(tui, `◆ PLAN · EXECUTING  ${PLAN_TITLE}`);
		expect(planPanelRows(strip)).toEqual([]);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expectEachMessageOnce(tui);

		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "── ◆ PLAN · EXECUTING ─");
		expect(control.renderer.getFocusedComponent()).toBe(control.planDetails);

		tui.terminal.resize(129, 24);
		await vi.waitFor(async () => expect(await panelRows(tui)).toHaveLength(8), { timeout: 5_000 });
		expect(control.planDetails).toBeUndefined();
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		expect((await panelRows(tui)).join("\n")).toContain("7/12");
		expectEachMessageOnce(tui);
	});

	it("becomes fullscreen's pane beside the conversation, and the panel again", async () => {
		const { tui, control, startStep } = await start(1);
		expect(control.switchTuiMode("fullscreen")).toBe(true);
		await waitForScreen(tui, "│ ◆ PLAN · EXECUTING");
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);

		await startStep(2);
		await waitForScreen(tui, "│ ◆ PLAN · EXECUTING", "1/12");

		expect(control.switchTuiMode("regular")).toBe(true);
		await vi.waitFor(async () => expect(await panelRows(tui)).toHaveLength(12), { timeout: 5_000 });
		const shown = await renderedScreen(tui);
		expect(planPanelRows(shown).join("\n")).toContain("1/12");
		expect(shown.slice(0, shown.indexOf("╭"))).not.toContain("│");
		expectEachMessageOnce(tui);
	});
});
