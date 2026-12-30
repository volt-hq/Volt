import { visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getPlanLeafSteps, type PlanItem, type PlanState } from "../../../src/core/planning.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { PlanSummaryView, renderPlanBody } from "../../../src/modes/interactive/components/plan-content.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import {
	createTuiHarness,
	planPanelRows,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const title = "Format prices";
const summary = "Show prices in dollars and cents.";
const zero = "Checked the zero case.";
const dime = "Checked the dime case.";
const longTask = "Verify fractional cents round consistently across currencies";
const longNote =
	"Compared the printed amounts against the expected values for each currency, including refunds and values just below and above the rounding boundary. All examples kept their trailing zeros and matched the reference receipts.";

function done(id: string, text: string, note?: string): PlanItem {
	return { id, text, status: "completed", detail: `PLANNING_DETAIL_${id}`, ...(note ? { note } : {}) };
}

const formatter = {
	...done("formatter", "Fix the formatter"),
	substeps: [
		done("examples", "Add examples for 0, 10 and 100", zero),
		done("dollars", "Use toFixed in dollars", dime),
	],
};
const mixed: PlanState = {
	id: "prices",
	revision: 9,
	phase: "completed",
	title,
	summary,
	execution: {
		id: "execution",
		approvedRevision: 2,
		strategy: "new_session",
		sourceSessionId: "source",
		targetSessionId: "target",
	},
	steps: [
		formatter,
		done("docs", "Update docs", "Read the examples."),
		{
			...done("rounding", "Check rounding"),
			substeps: [done("inputs", "List inputs"), done("verify", longTask, longNote)],
		},
	],
};

const formatterRows = [
	"⠰⠆ 1 Fix the formatter  2/2 tasks",
	"     ⠰⠆ 1.1 Add examples for 0, 10 and 100",
	"            ↳ Checked the zero case.",
	"     ⠰⠆ 1.2 Use toFixed in dollars",
	"            ↳ Checked the dime case.",
];

const PAGE_DOWN = "\x1b[6~";

/** Read only the plan, never the execution card in the transcript above or beside it. */
async function planPage(tui: TuiModeFixture, surface: "viewer" | "panel" | "pane", key?: string) {
	if (key) tui.terminal.sendInput(key);
	const screen = await waitForScreen(tui, "PLAN · COMPLETE", "[ Close Plan ]");
	let rows = screen.split("\n");
	if (surface === "panel") {
		rows = planPanelRows(screen);
	} else if (surface === "viewer") {
		rows = rows.slice(rows.findIndex((row) => row.startsWith("── ⠭⠭ PLAN · COMPLETE")));
	} else {
		rows = rows.filter((row) => row.includes("│")).map((row) => row.slice(row.lastIndexOf("│") + 1).trimEnd());
	}
	expect(rows[0]).toContain("PLAN · COMPLETE");
	const close = rows.findIndex((row) => row.includes("[ Close Plan ]"));
	expect(close).toBeGreaterThan(1);
	return rows.slice(1, close).join("\n");
}

describe("#1994: reviewing a completed checklist", () => {
	let harness: TuiHarness;
	beforeEach(async () => {
		harness = await createTuiHarness({ whenUnattached: "close", responses: ["Working on prices."] });
	});
	afterEach(async () => {
		await harness.cleanup();
	});

	it.each([
		{ tuiMode: "regular", columns: 110, surface: "viewer" },
		{ tuiMode: "regular", columns: 160, surface: "panel" },
		{ tuiMode: "fullscreen", columns: 110, surface: "viewer" },
		{ tuiMode: "fullscreen", columns: 160, surface: "pane" },
	] as const)(
		"shows both notes on completion and after resume ($tuiMode, $columns)",
		async ({ tuiMode, columns, surface }) => {
			const tui = await harness.startMode({ tuiMode, columns, rows: 40 });
			const editor = tui.ui.getFocusedComponent();
			const { session } = harness.startup;
			await session.setAgentMode("plan");
			const { id: planId } = await session.updatePlan({
				steps: [{ text: formatter.text, substeps: formatter.substeps.map(({ text }) => ({ text })) }],
			});
			const ready = await session.submitPlan({ planId, expectedRevision: 1, title, summary });
			await waitForScreen(tui, "Execute Plan", "Change Plan");
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, "PLAN · EXECUTING", "Working on prices.");
			await session.waitForIdle();
			const [first, second] = getPlanLeafSteps(ready);
			await session.updatePlanProgress({
				planId,
				expectedRevision: 3,
				updates: [{ id: first!.id, status: "in_progress" }],
			});
			await session.updatePlanProgress({
				planId,
				expectedRevision: 4,
				updates: [
					{ id: first!.id, status: "completed", note: zero },
					{ id: second!.id, status: "in_progress" },
				],
			});
			const completed = await session.updatePlanProgress({
				planId,
				expectedRevision: 5,
				updates: [{ id: second!.id, status: "completed", note: dime }],
			});
			await waitForScreen(tui, "Plan complete · /plan-details to view");

			const expectEvidence = async () => {
				let page = await planPage(tui, surface);
				expect(tui.ui.getFocusedComponent()).not.toBe(editor);
				// The panel's first page ends at the second task, just above its note.
				if (surface === "panel") page = await planPage(tui, surface, PAGE_DOWN);
				expect(page).toContain(["Checklist · 2/2 complete", ...formatterRows].join("\n "));
			};
			await tui.submit("/plan-details");
			await expectEvidence();
			tui.terminal.sendInput("\x1b");
			expect(tui.ui.getFocusedComponent()).toBe(editor);
			expect(tui.store.state.planning?.plan).toEqual(completed);

			const original = session.sessionRef!;
			expect(await tui.resume(await harness.storeSession())).toMatchObject({ cancelled: false });
			// The conversation reports itself closed before the host finishes releasing it.
			await vi.waitFor(() => expect(harness.host.get(original.sessionId)).toBeUndefined());
			expect(await tui.resume(original)).toEqual({ cancelled: false, sessionId: original.sessionId });
			tui.terminal.sendInput("\x1bp"); // Alt+P
			await expectEvidence();
			tui.terminal.sendInput("\r");
			await waitForScreen(tui, "Plan closed");
			expect(tui.store.state.planning?.plan).toBeNull();
		},
	);

	it.each([
		{ tuiMode: "regular", columns: 110, surface: "viewer" },
		{ tuiMode: "fullscreen", columns: 129, surface: "pane" },
	] as const)("scrolls and pages through wrapped evidence in the $surface", async ({ tuiMode, columns, surface }) => {
		await harness.startup.session.sessionWriter.appendPlanningState({ mode: "build", plan: mixed });
		const tui = await harness.startMode({ tuiMode, columns, rows: 24 });
		await tui.submit("/plan-details");
		const first = await planPage(tui, surface);
		expect(first).toContain("rows 1–");
		expect(first).toContain("Checklist · 5/5 complete");
		expect(first).not.toContain("reference receipts.");
		expect(await planPage(tui, surface, "\x1b[B")).toContain("rows 2–");
		expect(await planPage(tui, surface, "\x1b[A")).toBe(first);
		const last = await planPage(tui, surface, PAGE_DOWN);
		expect(last).toMatch(/rows (?!1–)\d+–/);
		expect(last.replace(/\s+/g, " ")).toContain(`⠰⠆ 3.2 ${longTask} ↳ ${longNote} ${summary}`);
		expect(await planPage(tui, surface, "\x1b[5~")).toBe(first);
	});
});

describe("#1994: grouped and standalone steps in the shared plan body", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it.each([32, 160])("keeps all five tasks and their evidence in order at %i columns", (width) => {
		const { lines } = renderPlanBody(mixed, width, new PlanSummaryView());
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		const body = lines.map(stripAnsi).join("\n");
		expect(body).not.toContain("PLANNING_DETAIL");
		expect(body).toMatch(/⠰⠆ 3\.1 List inputs\n +⠰⠆ 3\.2 /);
		const expected = [
			title,
			"Checklist · 5/5 complete",
			...formatterRows,
			"⠰⠆ 2 Update docs ↳ Read the examples.",
			"⠰⠆ 3 Check rounding  2/2 tasks",
			"⠰⠆ 3.1 List inputs",
			`⠰⠆ 3.2 ${longTask} ↳ ${longNote}`,
			summary,
		].join(" ");
		expect(body.replace(/\s+/g, " ").trim()).toBe(expected.replace(/\s+/g, " "));
	});

	it("keeps the handed-off snapshot's groups collapsed", () => {
		const handoff = { ...mixed, phase: "handed_off" as const };
		const body = renderPlanBody(handoff, 160, new PlanSummaryView()).lines.map(stripAnsi).join("\n");
		expect(body).toContain("Steps done · target");
		expect(body).toContain("1 Fix the formatter  2/2 tasks");
		expect(body).toContain("3 Check rounding  2/2 tasks");
		for (const step of handoff.steps) {
			for (const task of step.substeps ?? []) expect(body).not.toContain(task.text);
		}
	});
});
