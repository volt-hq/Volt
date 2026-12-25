/**
 * Regular mode's plan panel in the whole TUI: where it stands, who has the
 * keys, and what a resize or another TUI mode makes of it.
 */

import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { Component, TuiMode } from "@hansjm10/volt-tui";
import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory, ExtensionUIContext } from "../../src/core/extensions/index.ts";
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

const NO_ROOM = "No room to show the plan";
const DRAFT = Array.from({ length: 10 }, (_, index) => `draft line ${index + 1}`).join("\n");

const ALT_P = "\x1bp";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

/**
 * The TUI at 160x40, or `rows`, on a conversation of three turns with an executing plan of 12 steps on step `running`.
 * At 40 rows, the panel names that step in its header and shows 8 of the plan's 18 rows, whose first step is on the
 * fifth.
 */
async function start(running: number, options: { rows?: number; extension?: ExtensionFactory } = {}) {
	const harness = await createTuiHarness({
		globalSettings: { theme: "dark", quietStartup: true },
		...(options.extension === undefined ? {} : { extension: options.extension }),
	});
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
	/** Give step `step`, which runs, a note of one row. */
	const noteStep = async (step: number): Promise<void> => {
		const { id, revision } = session.planningState.plan!;
		await session.updatePlanProgress({
			planId: id,
			expectedRevision: revision,
			updates: [{ id: stepId(step), status: "in_progress", note: "Half done" }],
		});
	};
	for (let step = 1; step <= running; step++) await startStep(step);

	const tui = await harness.startMode({ columns: 160, rows: options.rows ?? 40 });
	for (let index = 0; index < MESSAGES.length; index += 2) {
		harness.faux.setResponses([fauxAssistantMessage(MESSAGES[index + 1]!)]);
		await session.prompt(MESSAGES[index]!);
		await session.waitForIdle();
	}
	await waitForScreen(tui, MESSAGES.at(-1)!, "⠭⠭ PLAN · EXECUTING");
	return { tui, control: tui.mode as unknown as ModeControl, startStep, noteStep };
}

/** `start` at 160x24, with `setBox` to show or remove an extension panel of 12 rows above the editor. */
async function startSmall() {
	let ui: ExtensionUIContext | undefined;
	const started = await start(1, {
		rows: 24,
		extension: (volt) => {
			volt.on("session_start", (_event, ctx) => {
				ui = ctx.ui;
			});
		},
	});
	const text = Array.from({ length: 14 }, (_, index) => `box line ${index + 1}`).join("\n");
	const setBox = (name: string, shown: boolean): void =>
		ui!.setPanel(name, shown ? { node: { type: "text", text } } : undefined);
	return { ...started, setBox };
}

async function panelRows(tui: TuiModeFixture): Promise<string[]> {
	return planPanelRows(await renderedScreen(tui));
}

/** The plan rows the panel shows, as its header gives them. */
async function position(tui: TuiModeFixture): Promise<string | undefined> {
	return /rows \d+–\d+\/\d+/.exec((await panelRows(tui)).join("\n"))?.[0];
}

/** The plan rows on the panel's page: those between its three header rows and its hint. */
async function page(tui: TuiModeFixture): Promise<string> {
	return (await panelRows(tui)).slice(3, -1).join("\n");
}

/** Wait until the panel's header names `step` as the one that runs. */
async function waitForStep(tui: TuiModeFixture, step: number): Promise<void> {
	await vi.waitFor(async () => expect((await panelRows(tui))[2]).toBe(` ⠊⠱ ${step} Panel step ${step}`), {
		timeout: 5_000,
	});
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
		expect(panel[0]).toMatch(/^ ⠭⠭ PLAN · EXECUTING .*(alt|option)\+p focus$/);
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
		expect(scrolled.join("\n")).toContain("⢎⡱ 12 Panel step 12");
		expect(scrolled).toHaveLength(focused.length);

		tui.terminal.sendInput(ESCAPE);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput("typed after");
		expect(control.defaultEditor.getText()).toBe("typed after");
		expect(await position(tui)).toBe("rows 10–17/18");

		// The next step brings the panel back to where the work is, and leaves the focus and the editor's text alone.
		await startStep(2);
		await waitForStep(tui, 2);
		expect(await position(tui)).toBe("rows 5–12/18");
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expect(control.defaultEditor.getText()).toBe("typed after");

		await tui.submit("/plan-details");
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		tui.terminal.sendInput(ALT_P);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
	});

	it("follows the running step without a key press", async () => {
		const { tui, startStep } = await start(1);
		expect(await position(tui)).toBe("rows 1–8/18");
		for (const step of [2, 3, 4]) {
			await startStep(step);
			await waitForStep(tui, step);
			expect(await position(tui)).toBe("rows 1–8/18");
		}
		await startStep(5);
		await waitForStep(tui, 5);
		expect(await position(tui)).toBe("rows 8–15/18");
		expect(await page(tui)).toMatch(/^ ⢾⡷ 4 +Panel step 4\n ⠊⠱ 5 +Panel step 5\n/);
	});

	it("stays where the user scrolled it until the next step starts", async () => {
		const { tui, startStep, noteStep } = await start(6);
		expect(await position(tui)).toBe("rows 9–16/18");
		tui.terminal.sendInput(ALT_P);
		tui.terminal.sendInput(PAGE_UP);
		tui.terminal.sendInput(ESCAPE);
		expect(await position(tui)).toBe("rows 1–8/18");

		await noteStep(6);
		await vi.waitFor(async () => expect(await position(tui)).toBe("rows 1–8/19"), { timeout: 5_000 });

		await startStep(7);
		await waitForStep(tui, 7);
		expect(await page(tui)).toMatch(/⠊⠱ 7 +Panel step 7/);
	});

	it.each([
		["Escape", ESCAPE],
		["Alt+P", ALT_P],
	])("stays where the user scrolled it past the next step's start until %s leaves it", async (_name, leave) => {
		const { tui, control, startStep } = await start(6);
		tui.terminal.sendInput(ALT_P);
		tui.terminal.sendInput(PAGE_UP);
		expect(await position(tui)).toBe("rows 1–8/18");

		await startStep(7);
		await waitForStep(tui, 7);
		expect(await position(tui)).toBe("rows 1–8/18");
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.sendInput(leave);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expect(await page(tui)).toMatch(/⠊⠱ 7 +Panel step 7/);
	});

	it("gives way to the strip in a smaller terminal and comes back with the focus Plan Details had", async () => {
		const { tui, control } = await start(8);
		tui.terminal.sendInput(ALT_P);
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		tui.terminal.resize(120, 40);
		const strip = await waitForScreen(tui, `⠭⠭ PLAN · EXECUTING  ${PLAN_TITLE}`);
		expect(planPanelRows(strip)).toEqual([]);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expectEachMessageOnce(tui);

		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "── ⠭⠭ PLAN · EXECUTING ─");
		expect(control.renderer.getFocusedComponent()).toBe(control.planDetails);

		tui.terminal.resize(129, 24);
		await vi.waitFor(async () => expect(await panelRows(tui)).toHaveLength(8), { timeout: 5_000 });
		expect(control.planDetails).toBeUndefined();
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
		expect((await panelRows(tui)).join("\n")).toContain("7/12");
		expect(await position(tui)).toBe("rows 11–14/18");
		expect(await page(tui)).toMatch(/⠊⠱ 8 +Panel step 8/);
		expectEachMessageOnce(tui);
	});

	it("becomes fullscreen's pane beside the conversation, and the panel again", async () => {
		const { tui, control, startStep } = await start(1);
		expect(control.switchTuiMode("fullscreen")).toBe(true);
		await waitForScreen(tui, "│ ⠭⠭ PLAN · EXECUTING");
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);

		await startStep(2);
		await waitForScreen(tui, "│ ⠭⠭ PLAN · EXECUTING", "1/12");

		expect(control.switchTuiMode("regular")).toBe(true);
		await vi.waitFor(async () => expect(await panelRows(tui)).toHaveLength(12), { timeout: 5_000 });
		const shown = await renderedScreen(tui);
		expect(planPanelRows(shown).join("\n")).toContain("1/12");
		expect(shown.slice(0, shown.indexOf("╭"))).not.toContain("│");
		expectEachMessageOnce(tui);
	});

	it("shows the running step again after fullscreen, wherever the user had scrolled the panel", async () => {
		const { tui, control } = await start(6);
		tui.terminal.sendInput(ALT_P);
		tui.terminal.sendInput(PAGE_UP);
		tui.terminal.sendInput(ESCAPE);
		expect(await position(tui)).toBe("rows 1–8/18");

		expect(control.switchTuiMode("fullscreen")).toBe(true);
		await waitForScreen(tui, "│ ⠭⠭ PLAN · EXECUTING");
		expect(control.switchTuiMode("regular")).toBe(true);
		await vi.waitFor(async () => expect(await panelRows(tui)).toHaveLength(12), { timeout: 5_000 });
		expect(await page(tui)).toMatch(/⠊⠱ 6 +Panel step 6/);
	});

	it("leaves the keys with the editor and says why when Alt+P finds no row for it", async () => {
		const { tui, control, setBox } = await startSmall();
		control.defaultEditor.setText(DRAFT);
		setBox("one", true);
		const full = await waitForScreen(tui, "box line 1", "draft line 10", "ASK VOLT · BUILD");
		expect(planPanelRows(full)).toEqual([]);

		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, NO_ROOM);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput(" typed");
		expect(control.defaultEditor.getText()).toBe(`${DRAFT} typed`);
		await waitForScreen(tui, "draft line 10 typed", "ASK VOLT · BUILD");
		// The reason was on the border alone: the conversation has none of it.
		expect(tui.terminal.getScrollBuffer().join("\n")).not.toContain(NO_ROOM);

		// It shows again for the same key, and goes without one when the panel closes.
		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, NO_ROOM);
		tui.terminal.resize(120, 24);
		expect(await waitForScreen(tui, "ASK VOLT · BUILD")).not.toContain(NO_ROOM);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		expect(control.defaultEditor.getText()).toBe(`${DRAFT} typed`);
	});

	it("gives the keys back to the editor when it loses its last row", async () => {
		const { tui, control, setBox } = await startSmall();
		control.defaultEditor.setText(DRAFT);
		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "escape back");
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);

		setBox("one", true);
		expect(planPanelRows(await waitForScreen(tui, "box line 1", NO_ROOM))).toEqual([]);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput(" typed");
		expect(control.defaultEditor.getText()).toBe(`${DRAFT} typed`);
	});

	it("says why /plan-details shows nothing until it has rows again", async () => {
		const { tui, control, setBox } = await startSmall();
		// The command empties the editor, so it takes two panels to fill the screen.
		setBox("one", true);
		setBox("two", true);
		await vi.waitFor(async () => expect(await panelRows(tui)).toEqual([]), { timeout: 5_000 });
		await tui.submit("/plan-details");
		await waitForScreen(tui, NO_ROOM);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);

		setBox("one", false);
		setBox("two", false);
		const shown = await waitForScreen(tui, "⠭⠭ PLAN · EXECUTING", "ASK VOLT · BUILD");
		expect(shown).not.toContain(NO_ROOM);
		expect(control.renderer.getFocusedComponent()).toBe(control.defaultEditor);
		tui.terminal.sendInput(ALT_P);
		await waitForScreen(tui, "escape back");
		expect(control.renderer.getFocusedComponent()).toBe(control.planInspector);
	});
});
