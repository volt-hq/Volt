import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanStepStatus } from "../../../src/core/planning.ts";
import { createTuiHarness, planPanelRows, type TuiHarness, waitForScreen } from "../tui-harness.ts";

describe("regression #757: plan views and the footer draw the same symbols in every terminal", () => {
	const harnesses: TuiHarness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.unstubAllEnvs();
	});

	it.each([
		{ name: "TERM_PROGRAM unset", term: "xterm-256color", termProgram: undefined },
		{ name: "TERM=linux", term: "linux", termProgram: "iTerm.app" },
	])("with $name", async ({ term, termProgram }) => {
		vi.stubEnv("TERM", term);
		vi.stubEnv("TERM_PROGRAM", termProgram);
		const harness = await createTuiHarness({ globalSettings: { theme: "dark", quietStartup: true } });
		harnesses.push(harness);
		const session = harness.startup.session;
		await session.setAgentMode("plan");
		// A row between the switches: without one, the Build mode divider would take the place of the Plan mode one.
		await session.sessionWriter.appendMessage({ role: "user", content: "Plan it", timestamp: Date.now() });
		const draft = await session.updatePlan({
			title: "Symbol check",
			summary: "Check every plan view.",
			steps: [{ text: "First step" }, { text: "Second step" }, { text: "Third step" }],
		});
		const ready = await session.submitPlan({
			planId: draft.id,
			expectedRevision: draft.revision,
			title: "Symbol check",
			summary: "Check every plan view.",
		});
		await session.activatePlan(ready.id, ready.revision, {
			id: "symbol-check-execution",
			approvedRevision: ready.revision,
			strategy: "retain_context",
			sourceSessionId: session.sessionId,
			targetSessionId: session.sessionId,
		});
		const [first, second] = draft.steps;
		const progress = async (updates: Array<{ id: string; status: PlanStepStatus; note?: string }>) => {
			const { id, revision } = session.planningState.plan!;
			await session.updatePlanProgress({ planId: id, expectedRevision: revision, updates });
		};
		await progress([{ id: first!.id, status: "in_progress" }]);
		await progress([
			{ id: first!.id, status: "completed", note: "Verified first" },
			{ id: second!.id, status: "in_progress" },
		]);

		// The plan panel above the editor, the mode divider in the transcript, and the footer's phone count.
		const tui = await harness.startMode({ columns: 160, rows: 40 });
		harness.startup.liveState.set("presence", { kind: "presence", remote: 1 });
		const split = await waitForScreen(tui, "📱 1", "── ◆ Plan mode · ", "⠭⠭ PLAN · EXECUTING");
		const panel = planPanelRows(split).join("\n");
		expect(panel).toMatch(/^ ⠭⠭ PLAN · EXECUTING /);
		expect(panel).toMatch(/^ ⠒+⠂+ 1\/3/m);
		expect(panel).toMatch(/^ ⢾⡷ 1 First step/m);
		expect(panel).toMatch(/^ +↳ Verified first/m);
		expect(panel).toMatch(/^ ⠊⠱ 2 Second step/m);
		expect(panel).toMatch(/^ ⢎⡱ 3 Third step/m);

		// The status strip above the editor, where the terminal cannot split.
		tui.terminal.resize(110, 36);
		const strip = await waitForScreen(tui, "⠭⠭ PLAN · EXECUTING  Symbol check");
		expect(strip).toMatch(/⠒+⠂+ 1\/3/);
		expect(strip).toMatch(/^ {3}⢾⡷ 1 First step/m);
		expect(strip).toMatch(/^ {3}⠊⠱ 2 Second step/m);
		expect(strip).toMatch(/^ {3}⢎⡱ 3 Third step/m);

		await tui.submit("/plan-details");
		await waitForScreen(tui, "── ⠭⠭ PLAN · EXECUTING ─", "↳ Verified first");
	});
});
