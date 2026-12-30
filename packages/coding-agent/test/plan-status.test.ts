import { getInlineButtons, setKeybindings, TuiAltScreen, visibleWidth } from "@hansjm10/volt-tui";
import { describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { PlanState } from "../src/core/planning.ts";
import { initTheme, setTheme } from "../src/core/theme/runtime.ts";
import {
	type PlanActionItem,
	type PlanDetailsAction,
	PlanDetailsComponent,
	PlanStatusComponent,
	renderPlanActionRows,
} from "../src/modes/interactive/components/plan-status.ts";

function readyPlan(stepCount = 12): PlanState {
	return {
		id: "plan-1",
		revision: 4,
		phase: "ready",
		title: "Native Plan Mode",
		summary: "Keep planning durable and responsive.",
		steps: Array.from({ length: stepCount }, (_, index) => ({
			id: `step-${index + 1}`,
			text: `Plan step ${index + 1}`,
			status: index < 4 ? ("completed" as const) : index === 4 ? ("in_progress" as const) : ("pending" as const),
		})),
	};
}

function longPlan(): PlanState {
	return {
		...readyPlan(3),
		title: "A deliberately long Plan title that must wrap instead of disappearing beyond the terminal edge",
		summary:
			"Keep every decision-complete finding visible in compact terminals, including the final summary words SUMMARY_TAIL.",
		steps: [
			{
				id: "step-1",
				text: "Render a long completed checklist item across multiple visual rows without truncating its final token STEP_TAIL",
				status: "completed",
				note: "Verified with deterministic narrow and wide captures NOTE_TAIL",
			},
			{
				id: "step-2",
				text: "Keep the active implementation step visually distinct",
				status: "in_progress",
			},
			{ id: "step-3", text: "Leave remaining work visible", status: "pending" },
		],
	};
}

function finishedPlan(phase: "completed" | "handed_off", stepCount = 12): PlanState {
	const plan = readyPlan(stepCount);
	return {
		...plan,
		phase,
		steps: plan.steps.map((step) => ({ ...step, status: "completed" as const })),
		execution: {
			id: "execution-1",
			approvedRevision: plan.revision,
			strategy: "new_session",
			sourceSessionId: "source-session",
			targetSessionId: "eacb67d8-5b44-43c7-afeb-3d434d9f008f",
		},
	};
}

function plain(lines: readonly string[]): string {
	return lines.join("\n").replace(/\u001b\[[0-9;]*m/g, "");
}

function normalized(lines: readonly string[]): string {
	return plain(lines).replace(/\s+/g, " ");
}

function createDetails(
	plan: PlanState,
	widthRows = 24,
	onAction: (action: PlanDetailsAction) => void = () => undefined,
) {
	return new PlanDetailsComponent({
		plan,
		getTerminalRows: () => widthRows,
		onAction,
		onClose: () => undefined,
		requestRender: () => undefined,
	});
}

describe("Plan TUI components", () => {
	it("shows the strip only once there is a plan and bounds it at narrow widths", () => {
		initTheme("dark");
		expect(new PlanStatusComponent({ mode: "build", plan: null }).render(80).lines).toEqual([]);
		// The composer's border and label carry Plan mode before a plan exists.
		expect(new PlanStatusComponent({ mode: "plan", plan: null }).render(80).lines).toEqual([]);

		const active = { ...readyPlan(), phase: "active" as const };
		const rendered = new PlanStatusComponent({ mode: "build", plan: active }).render(80).lines;
		expect(plain(rendered)).toMatch(/PLAN · EXECUTING {2}Native Plan Mode +\S+ 4\/12\n/);
		// The item execution is on, numbered as the cards number it, between the one before it and the one after.
		expect(plain(rendered.slice(1))).toMatch(/^ {3}⠰⠆ 4 Plan step 4\n {3}⠊⠱ 5 Plan step 5\n {3}⢎⡱ 6 Plan step 6$/);
		for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(80);

		// The strip keeps to an item's text; its detail is the plan pane's to show.
		const detailed = { ...active, steps: active.steps.map((step) => ({ ...step, detail: "STRIP_DETAIL" })) };
		const strip = new PlanStatusComponent({ mode: "build", plan: detailed }).render(80).lines;
		expect(strip).toHaveLength(4);
		expect(plain(strip)).not.toContain("STRIP_DETAIL");
	});

	it("shows where execution is in a grouped plan, as much of it as the terminal's height allows", () => {
		initTheme("dark");
		const item = (id: string, status: "completed" | "in_progress" | "pending") => ({
			id,
			text: `Task ${id}`,
			status,
		});
		const plan: PlanState = {
			...readyPlan(0),
			phase: "active",
			steps: [
				{
					id: "a",
					text: "First outcome",
					status: "completed",
					substeps: [item("a1", "completed"), item("a2", "completed")],
				},
				{
					id: "b",
					text: "Second outcome",
					status: "in_progress",
					substeps: [item("b1", "in_progress"), item("b2", "pending")],
				},
				{ id: "c", text: "Flat outcome", status: "pending" },
			],
		};
		let rows = 40;
		const status = new PlanStatusComponent({ mode: "build", plan }, { getTerminalRows: () => rows });
		const body = (): string[] => plain(status.render(80).lines.slice(1)).split("\n");
		const [done, on, todo] = ["⠰⠆", "⠊⠱", "⢎⡱"];
		const matches = (lines: string[], patterns: string[]): void => {
			expect(lines).toHaveLength(patterns.length);
			for (const [index, pattern] of patterns.entries()) expect(lines[index]).toMatch(new RegExp(`^${pattern}$`));
		};

		// Entering an outcome: the item finished before it, then the outcome with its substeps under it.
		matches(body(), [
			`   ${done} 1\\.2 Task a2`,
			`   ${on} 2 Second outcome {2}0/2 tasks`,
			`      ${on} 2\\.1 Task b1`,
			`      ${todo} 2\\.2 Task b2`,
		]);
		// A terminal of 24 rows leaves the outcome out; a shorter one keeps to the item execution is on.
		rows = 24;
		matches(body(), [`   ${done} 1\\.2 Task a2`, `   ${on} 2\\.1 Task b1`, `   ${todo} 2\\.2 Task b2`]);
		rows = 23;
		matches(body(), [`   ${on} 2\\.1 Task b1`]);

		// Within an outcome, the finished substep sits under it too; the item after it may be another outcome's.
		rows = 40;
		const second = plan.steps[1]!;
		status.setPlanning({
			mode: "build",
			plan: {
				...plan,
				steps: [
					plan.steps[0]!,
					{ ...second, substeps: [item("b1", "completed"), item("b2", "in_progress")] },
					plan.steps[2]!,
				],
			},
		});
		matches(body(), [
			`   ${on} 2 Second outcome {2}1/2 tasks`,
			`      ${done} 2\\.1 Task b1`,
			`      ${on} 2\\.2 Task b2`,
			`   ${todo} 3 Flat outcome`,
		]);
		// The last item has nothing after it, and an outcome without substeps has no row of its own.
		status.setPlanning({
			mode: "build",
			plan: {
				...plan,
				steps: [
					plan.steps[0]!,
					{ ...second, status: "completed", substeps: [item("b1", "completed"), item("b2", "completed")] },
					{ ...plan.steps[2]!, status: "in_progress" },
				],
			},
		});
		matches(body(), [`   ${done} 2\\.2 Task b2`, `   ${on} 3 Flat outcome`]);
	});

	it("names a ready plan and its size on one row at every width, leaving its keys to the composer", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({ "app.plan.togglePane": "alt+x" }));
		try {
			const status = new PlanStatusComponent({ mode: "plan", plan: readyPlan() });
			for (const width of [60, 80, 120]) {
				const rendered = status.render(width).lines;
				expect(rendered).toHaveLength(1);
				const text = plain(rendered);
				expect(text).toMatch(/PLAN · READY {2}Native Plan Mode +12 steps$/);
				expect(text).not.toContain("choose next step");
				expect(visibleWidth(rendered[0]!)).toBeLessThanOrEqual(width);
			}
			// A long title gives way to the size.
			const long = plain(new PlanStatusComponent({ mode: "plan", plan: longPlan() }).render(60).lines);
			expect(long).toMatch(/^⠭⠭ PLAN · READY {2}A deliberately.*… +3 steps$/);
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	it("lists a working draft's outcomes as many as the terminal's height allows", () => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({ "app.plan.togglePane": "alt+x" }));
		try {
			const draft = { ...readyPlan(), phase: "draft" as const };
			let rows = 40;
			const status = new PlanStatusComponent({ mode: "plan", plan: draft }, { getTerminalRows: () => rows });
			for (const width of [60, 120]) {
				const rendered = status.render(width).lines;
				const text = plain(rendered);
				expect(text).toMatch(/PLAN · DRAFT {2}Native Plan Mode +12 steps\n/);
				expect(text).toMatch(/^ {3}⠰⠆ 1 Plan step 1$/m);
				expect(text).toMatch(/^ {3}⠊⠱ 5 Plan step 5$/m);
				expect(text).not.toContain("Plan step 6");
				expect(text).toMatch(/^ {3}… 7 more · revision 4 · (alt|option)\+x details$/m);
				for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}

			// A short terminal lists fewer; a draft that fits lists them all.
			rows = 24;
			expect(status.render(120).lines).toHaveLength(5);
			const small = new PlanStatusComponent(
				{ mode: "plan", plan: { ...readyPlan(2), phase: "draft" } },
				{ getTerminalRows: () => 24 },
			);
			const text = plain(small.render(120).lines);
			expect(text).toContain("2 Plan step 2");
			expect(text).not.toContain("more");
			expect(text).toMatch(/^ {3}revision 4 · (alt|option)\+x details$/m);
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	it("counts grouped draft outcomes and executable tasks", () => {
		initTheme("dark");
		const draft = { ...readyPlan(1), phase: "draft" as const };
		draft.steps = [
			{
				id: "group-1",
				text: "Implement hierarchy",
				status: "pending",
				substeps: [
					{ id: "substep-1", text: "Persist hierarchy", status: "pending" },
					{ id: "substep-2", text: "Render hierarchy", status: "pending" },
				],
			},
		];
		const rendered = plain(new PlanStatusComponent({ mode: "plan", plan: draft }).render(120).lines);
		expect(rendered).toContain("1 outcome · 2 tasks");
		// An outcome keeps its task count beside its text, as the cards give it, even where the text gives way.
		expect(rendered).toContain("1 Implement hierarchy  0/2 tasks");
		draft.steps[0]!.text = "Implement a hierarchy whose outcome text is far too long to fit beside its task count";
		expect(plain(new PlanStatusComponent({ mode: "plan", plan: draft }).render(48).lines)).toMatch(
			/1 Implement a hierarchy.*… {2}0\/2 tasks\n/,
		);
	});

	it("renders grouped draft outcomes and substeps in plan details", () => {
		initTheme("dark");
		const grouped = readyPlan(1);
		grouped.phase = "draft";
		grouped.steps = [
			{
				id: "group-1",
				text: "Implement hierarchy",
				status: "in_progress",
				substeps: [
					{ id: "substep-1", text: "Persist hierarchy", status: "completed", note: "Stored" },
					{ id: "substep-2", text: "Render hierarchy", status: "in_progress" },
				],
			},
		];
		const rendered = normalized(createDetails(grouped, 30).render(80).lines);
		expect(rendered).toContain("1 Implement hierarchy 1/2 tasks");
		expect(rendered).toContain("1.1 Persist hierarchy");
		expect(rendered).toContain("↳ Stored");
		expect(rendered).toContain("1.2 Render hierarchy");
	});

	it("wraps all authored plan content at compact and wide widths", () => {
		initTheme("dark");
		for (const width of [80, 120]) {
			const details = createDetails(longPlan(), 60);
			const rendered = details.render(width).lines;
			const text = normalized(rendered);
			expect(text).toContain("SUMMARY_TAIL");
			expect(text).toContain("STEP_TAIL");
			expect(text).toContain("NOTE_TAIL");
			expect(text).toContain("Execute Plan");
			expect(text).toContain("Execute Plan & Clear Context");
			expect(text).toContain("Change Plan");
			for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		}
	});

	it("keeps strip rows and their task counts within the width when items hold code spans", () => {
		initTheme("dark");
		const draft: PlanState = {
			...readyPlan(0),
			phase: "draft",
			steps: [
				{
					id: "group",
					text: "Render `renderPlanBody()` and `appendPlanItemLines()` in every view",
					status: "pending",
					substeps: [{ id: "task", text: "One task", status: "pending" }],
				},
			],
		};
		const status = new PlanStatusComponent({ mode: "plan", plan: draft });
		for (const width of [48, 72, 120]) {
			const rendered = status.render(width).lines;
			for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(plain(rendered)).toMatch(/1 Render renderPlanBody\(\) and .* {2}0\/1 task$/m);
		}
		expect(plain(status.render(48).lines)).toContain("…  0/1 task");
	});

	it("renders the summary as Markdown and follows its edits in place", () => {
		initTheme("dark");
		const plan = readyPlan(30);
		plan.summary = [
			"**Why:** `/plan` output is hard to read.",
			"",
			"**Approach**",
			"- Render the summary with the Markdown component that the transcript already uses for the same text",
			"",
			"| Mode | Body |",
			"| --- | --- |",
			"| regular | `render()` |",
			"",
			"```ts",
			"const ready = true;",
			"```",
		].join("\n");
		const tall = createDetails(plan, 80);
		for (const width of [48, 72, 120]) {
			const rendered = tall.render(width).lines;
			for (const line of rendered) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const text = plain(rendered);
			expect(text).toContain("Why: /plan output is hard to read.");
			expect(text).toMatch(/^ Approach *\n - Render the summary/m);
			expect(text).toMatch(/│ regular │ render\(\) │/);
			expect(text).toContain("const ready = true;");
			expect(text).not.toContain("**");
		}
		expect(plain(tall.render(48).lines)).toMatch(/^ - Render the summary .*\n {3}\S/m);

		const details = createDetails(plan, 24);
		details.render(80);
		details.handleInput("\u001b[B");
		plan.summary = "Edited in place";
		details.setPlan(plan);
		const edited = plain(details.render(80).lines);
		expect(edited).toContain("rows 2–");
		expect(edited).toContain("Edited in place");
		delete plan.summary;
		details.setPlan(plan);
		expect(plain(details.render(80).lines)).not.toContain("Edited in place");
	});

	it("leads with the checklist once a plan is approved, from the top when that reorders it", () => {
		initTheme("dark");
		const ready = readyPlan(40);
		const order = (plan: PlanState): boolean => {
			const text = plain(createDetails(plan, 80).render(80).lines);
			expect(text).toContain("Keep planning durable");
			return text.indexOf("Checklist ·") < text.indexOf("Keep planning durable");
		};
		const active: PlanState = { ...ready, phase: "active" };
		expect([ready, { ...ready, phase: "draft" as const }].map(order)).toEqual([false, false]);
		expect([active, finishedPlan("completed", 40), finishedPlan("handed_off", 40)].map(order)).toEqual([
			true,
			true,
			true,
		]);

		const details = createDetails(ready, 24);
		const rows = (): string | undefined => /rows (\d+)–/.exec(plain(details.render(80).lines))?.[1];
		const scroll = (): void => {
			details.render(80);
			details.handleInput("\u001b[B");
			expect(rows()).toBe("2");
		};
		scroll();
		details.setPlan(active);
		expect(rows()).toBe("1");
		scroll();
		details.setPlan({ ...active, revision: 5 });
		expect(rows()).toBe("2");
		details.setPlan(finishedPlan("completed", 40));
		expect(rows()).toBe("2");
		details.setPlan({ ...ready, phase: "draft" });
		expect(rows()).toBe("1");
	});

	it("does not follow the running step", () => {
		initTheme("dark");
		const running = (step: number): PlanState => ({
			...readyPlan(40),
			phase: "active",
			steps: readyPlan(40).steps.map((item, index) => ({
				...item,
				status: index + 1 < step ? "completed" : index + 1 === step ? "in_progress" : "pending",
			})),
		});
		const details = createDetails(running(1), 24);
		const rows = (): string | undefined => /rows \d+–\d+/.exec(plain(details.render(80).lines))?.[0];
		const top = rows();
		expect(top).toMatch(/^rows 1–/);
		details.setPlan(running(30));
		expect(rows()).toBe(top);
		expect(plain(details.render(80).lines).split("\n")[2]).toContain("⠊⠱ 30 Plan step 30");

		details.handleInput("\u001b[B");
		expect(rows()).toMatch(/^rows 2–/);
		details.setPlan(running(31));
		expect(rows()).toMatch(/^rows 2–/);
	});

	it("keeps an executing plan's current step above the scrolling body where there is a row for it", async () => {
		initTheme("dark");
		const active: PlanState = { ...readyPlan(40), phase: "active" };
		active.steps[4]!.text = "Render `renderPlanBody()` and `appendPlanItemLines()` in every single plan view";
		const details = createDetails(active, 24);
		const headerRow = (width = 80): string => plain(details.render(width).lines).split("\n")[2]!.trimEnd();
		for (const width of [48, 72, 120]) {
			for (const line of details.render(width).lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(headerRow(width)).toMatch(/^ ⠊⠱ 5 Render renderPlanBody\(\) and /);
		}
		details.handleInput("\u001b[6~");
		expect(headerRow()).toMatch(/^ ⠊⠱ 5 Render/);
		for (const plan of [readyPlan(40), finishedPlan("completed", 40), finishedPlan("handed_off", 40)]) {
			details.setPlan(plan);
			expect(headerRow()).toBe("");
		}

		// At its shortest the executing view keeps two header, two body and three footer rows, without the step.
		for (const rows of [30, 24, 15, 14, 8]) {
			const lines = createDetails(active, rows).render(80).lines;
			expect(lines).toHaveLength(Math.max(7, rows - 7));
			expect(plain(lines).includes(" ⠊⠱ 5 Render")).toBe(rows >= 15);
		}

		const terminal = new VirtualTerminal(80, 16);
		const fullscreen = createDetails(active, 16);
		fullscreen.setFullscreenActive(true);
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(fullscreen);
		tui.setLayoutRoot(fullscreen.getFullscreenLayout());
		tui.setFocus(fullscreen);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\u001b[6~");
			await terminal.waitForRender();
			expect(terminal.getViewport()[1]).toMatch(/rows (?!1–)\d+–/);
			expect(terminal.getViewport()[2]).toMatch(/^ ⠊⠱ 5 Render/);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("recolors the summary when the theme changes in fullscreen or while the view is hidden", async () => {
		initTheme("dark");
		const terminal = new VirtualTerminal(80, 24);
		const details = createDetails(readyPlan(6), 24);
		const hidden = createDetails(readyPlan(6), 24);
		const dark = hidden.render(80).lines;
		details.setFullscreenActive(true);
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(details);
		tui.setLayoutRoot(details.getFullscreenLayout());
		const colorOf = (word: string): number | undefined => {
			const rows = terminal.getViewport();
			const row = rows.findIndex((line) => line.includes(word));
			return terminal.getCellStyle(rows[row]!.indexOf(word), row).foreground;
		};
		tui.start();
		try {
			await terminal.waitForRender();
			const before = colorOf("Keep planning");
			expect(before).toBe(colorOf("Plan step 6"));

			setTheme("light");
			tui.invalidate();
			tui.requestRender();
			await terminal.waitForRender();
			expect(colorOf("Keep planning")).not.toBe(before);
			expect(colorOf("Keep planning")).toBe(colorOf("Plan step 6"));

			const light = hidden.render(80).lines;
			expect(light).not.toEqual(dark);
			expect(light).toEqual(createDetails(readyPlan(6), 24).render(80).lines);
		} finally {
			tui.stop({ preserveScreen: true });
			initTheme("dark");
		}
	});

	it("uses terminal height for the rendered-row viewport and reports its position", () => {
		initTheme("light");
		const details = createDetails(readyPlan(40), 36);
		const rendered = plain(details.render(120).lines);
		expect(rendered).toContain("rows 1–23/46");
		expect(rendered).toContain("Plan step 17");
		expect(rendered).not.toContain("Plan step 18");
	});

	it("scrolls by rendered visual rows rather than logical checklist items", () => {
		initTheme("light");
		let renders = 0;
		const plan = readyPlan(30);
		plan.summary = "A summary that occupies the first rendered body row.";
		plan.steps[0]!.text =
			"A first checklist item that wraps over several visual rows at compact width and therefore consumes viewport space before later steps.";
		const details = new PlanDetailsComponent({
			plan,
			getTerminalRows: () => 24,
			onAction: () => undefined,
			onClose: () => undefined,
			requestRender: () => {
				renders += 1;
			},
		});
		const before = plain(details.render(80).lines);
		expect(before).toContain("rows 1–11/");
		expect(before).toContain("first checklist item");

		details.handleInput("\u001b[6~");
		const after = plain(details.render(80).lines);
		expect(renders).toBe(1);
		expect(after).toContain("rows 12–22/");
		expect(after).not.toContain("A summary that occupies");
		// The wrapped first item spends two rows, so the page opens at the fifth.
		expect(after).toMatch(/ 5 {2}Plan step 5$/m);
		expect(after).not.toMatch(/ 4 {2}Plan step 4$/m);
	});

	it("settles fullscreen plan metadata before display, resize, and body scrolling", async () => {
		initTheme("dark");
		for (const seedRegularGeometry of [false, true]) {
			const terminal = new VirtualTerminal(80, 16);
			const details = createDetails(readyPlan(40), 16);
			if (seedRegularGeometry) details.render(80).lines;
			details.setFullscreenActive(true);
			const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
			tui.addChild(details);
			tui.setLayoutRoot(details.getFullscreenLayout());
			tui.setFocus(details);
			tui.start();
			try {
				await terminal.waitForRender();
				const before = plain(terminal.getViewport());
				expect(before).toContain("Native Plan Mode");
				expect(before).toContain("rows 1–10/46");
				expect(before).toContain("Execute Plan");
				expect(before).toContain("Plan step 1");

				terminal.resize(80, 20);
				await terminal.waitForRender();
				const resized = plain(terminal.getViewport());
				expect(resized).toContain("rows 1–14/46");
				expect(resized).toContain("Native Plan Mode");
				expect(resized).toContain("Execute Plan");

				terminal.sendInput("\u001b[6~");
				await terminal.waitForRender();
				const after = plain(terminal.getViewport());
				expect(after).toContain("rows 11–24/46");
				// The badge and meta stay fixed while the body, title included, scrolls.
				expect(after).toContain("PLAN · READY");
				expect(after).not.toContain("Native Plan Mode");
				expect(after).toContain("Execute Plan");
				expect(after).not.toMatch(/Plan step 1\s*$/m);
			} finally {
				tui.stop({ preserveScreen: true });
			}
		}
	});

	it("names the phase above the plan and offers its actions as one row of buttons at every width", () => {
		initTheme("dark");
		for (const width of [80, 120]) {
			const rendered = plain(createDetails(readyPlan(), 36).render(width).lines);
			// The badge rides the top rule, as the composer's label rides its border.
			expect(rendered).toMatch(/^── ⠭⠭ PLAN · READY ─+$/m);
			expect(rendered).toMatch(/^ 12 steps *$/m);
			expect(rendered).toMatch(/\[ Execute Plan \] +Execute Plan & Clear Context +Change Plan/);
			expect(rendered).toMatch(
				/←\/→ choose {2}enter confirm {2}up\/down scroll {2}pageUp\/pageDown page {2}escape back/,
			);
		}
		// Too narrow for one row, actions switch to a vertical list; moving the selection does not reflow them.
		const narrow = createDetails(readyPlan(), 36);
		const before = plain(narrow.render(40).lines);
		expect(before).toMatch(/› Execute Plan *\n +Execute Plan & Clear Context *\n +Change Plan/);
		narrow.handleInput("\u001b[C");
		const after = plain(narrow.render(40).lines);
		expect(after).toMatch(/Execute Plan *\n › Execute Plan & Clear Context *\n +Change Plan/);
		expect(after.split("\n")).toHaveLength(before.split("\n").length);

		const completed = plain(createDetails(finishedPlan("completed"), 36).render(120).lines);
		expect(completed).toContain("PLAN · COMPLETE");
		expect(completed).toMatch(/^ ⠒+ 12\/12/m);
		expect(completed).not.toContain("READY");
	});

	it("scrolls a ready plan with the vertical keys while the horizontal keys choose its action", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const details = createDetails(readyPlan(40), 24, (action) => actions.push(action));
		expect(plain(details.render(80).lines)).toContain("rows 1–");
		details.handleInput("\u001b[B");
		details.handleInput("\u001b[B");
		expect(plain(details.render(80).lines)).toContain("rows 3–");
		details.handleInput("\u001b[A");
		expect(plain(details.render(80).lines)).toContain("rows 2–");
		details.handleInput("\r");
		expect(actions).toEqual(["retain_context"]);
	});

	it("hands typed and pasted text to the composer instead of confirming a ready action", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const typed: string[] = [];
		const options = {
			getTerminalRows: () => 36,
			onAction: (action: PlanDetailsAction) => actions.push(action),
			onClose: () => undefined,
			onTextInput: (data: string) => typed.push(data),
			requestRender: () => undefined,
		};
		const details = new PlanDetailsComponent({ ...options, plan: readyPlan() });
		for (const data of ["l", "é", "\x1b[108u", "\x1b[200~pasted\x1b[201~"]) details.handleInput(data);
		expect(typed).toEqual(["l", "é", "\x1b[108u", "\x1b[200~pasted\x1b[201~"]);
		expect(actions).toEqual([]);

		details.handleInput("\x1b[C");
		details.handleInput("\x01");
		expect(typed).toHaveLength(4);
		details.handleInput("\r");
		expect(actions).toEqual(["new_session"]);

		const finished = new PlanDetailsComponent({ ...options, plan: finishedPlan("completed") });
		finished.handleInput("x");
		expect(typed).toHaveLength(4);
	});

	it("moves through ready actions and confirms the exact selected strategy", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		let renders = 0;
		const details = new PlanDetailsComponent({
			plan: readyPlan(),
			getTerminalRows: () => 36,
			onAction: (action) => actions.push(action),
			onClose: () => undefined,
			requestRender: () => {
				renders += 1;
			},
		});

		details.handleInput("\u001b[C");
		details.handleInput("\r");
		details.handleInput("\u001b[C");
		details.handleInput("\r");

		expect(renders).toBe(2);
		expect(actions).toEqual(["new_session", "change"]);
	});

	it("offers Discard Draft on Enter only while the plan is a draft", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const plan = readyPlan(40);
		const details = createDetails({ ...plan, phase: "draft" }, 24, (action) => actions.push(action));
		const draft = plain(details.render(80).lines);
		expect(draft).toContain("[ Discard Draft ]");
		expect(draft).toContain("enter discard draft");
		expect(draft).not.toMatch(/Close Plan|Execute Plan/);
		details.handleInput("\x1b[B");
		expect(plain(details.render(80).lines)).toContain("rows 2–");
		details.handleInput("\r");
		expect(actions).toEqual(["discard"]);
		details.setPlan({ ...plan, phase: "active" });
		expect(plain(details.render(80).lines)).not.toContain("Discard Draft");
		details.handleInput("\r");
		expect(actions).toEqual(["discard"]);
	});

	it.each(["regular", "fullscreen"])("waits for changed plan actions to render in %s mode", (mode) => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const ready = readyPlan();
		const details = createDetails({ ...ready, phase: "draft" }, 24, (action) => actions.push(action));
		details.setFullscreenActive(mode === "fullscreen");
		const view = mode === "fullscreen" ? details.getFullscreenLayout() : details;
		expect(plain(view.render(80).lines)).toContain("[ Discard Draft ]");
		const update = (plan: PlanState) => {
			details.setPlan(plan);
			details.handleInput("\r");
			expect(actions).toEqual([]);
		};
		update(ready);
		expect(plain(view.render(80).lines)).toContain("[ Execute Plan ]");
		details.handleInput("\r");
		expect(actions.splice(0)).toEqual(["retain_context"]);

		details.handleInput("\x1b[C");
		ready.revision++;
		update(ready);
		expect(plain(view.render(80).lines)).toContain("[ Execute Plan & Clear Context ]");
		details.handleInput("\r");
		expect(actions.splice(0)).toEqual(["new_session"]);

		update({ ...ready, id: "another" });
		details.handleInput("\x1b[D");
		expect(plain(view.render(80).lines)).toContain("[ Change Plan ]");
		details.handleInput("\r");
		expect(actions).toEqual(["change"]);
	});

	it("scrolls a completed plan with the vertical keys and closes it with Enter", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const details = createDetails(finishedPlan("completed", 40), 24, (action) => actions.push(action));
		for (const width of [80, 120]) {
			const rendered = plain(details.render(width).lines);
			expect(rendered).toContain("Close Plan");
			expect(rendered).toContain("close plan");
			expect(rendered).not.toContain("Execute Plan");
		}
		for (const width of [100, 120]) {
			expect(plain(details.render(width).lines)).toMatch(/^ enter close plan {2}up\/down scroll .*escape back ?$/m);
		}

		expect(plain(details.render(80).lines)).toContain("rows 1–");
		details.handleInput("\u001b[B");
		expect(plain(details.render(80).lines)).toContain("rows 2–");
		details.handleInput("\u001b[A");
		expect(plain(details.render(80).lines)).toContain("rows 1–");
		expect(actions).toEqual([]);

		details.handleInput("\r");
		expect(actions).toEqual(["close"]);
	});

	it("selects Close Plan when a ready plan in Plan Details completes", () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		const details = createDetails(readyPlan(), 36, (action) => actions.push(action));
		details.handleInput("\u001b[C");
		details.handleInput("\u001b[C");
		details.setPlan(finishedPlan("handed_off"));
		expect(plain(details.render(80).lines)).toContain("[ Close Plan ]");
		details.handleInput("\r");
		expect(actions).toEqual(["close"]);
	});

	it("says how to close a finished plan at every width", () => {
		initTheme("dark");
		const completed = new PlanStatusComponent({ mode: "build", plan: finishedPlan("completed") });
		for (const width of [80, 120]) {
			const lines = completed.render(width).lines;
			expect(lines).toHaveLength(2);
			expect(plain(lines)).toMatch(/PLAN · COMPLETE {2}Native Plan Mode +\S+ 12\/12\n/);
			expect(plain(lines)).toMatch(/^ {3}All steps complete · \/plan-close to close$/m);
		}
	});

	it.each(["pending", "partial"])("shows a %s handoff as a snapshot in the strip and details", (progress) => {
		initTheme("dark");
		const plan = finishedPlan("handed_off", 3);
		const target = plan.execution!.targetSessionId;
		plan.steps = plan.steps.map((step) => ({ ...step, status: "pending" }));
		if (progress === "partial") {
			plan.steps[0] = { ...plan.steps[0]!, status: "completed", note: "Checked before handoff" };
			plan.steps[1] = {
				...plan.steps[1]!,
				status: "in_progress",
				substeps: [
					{ id: "a", text: "First task", status: "completed" },
					{ id: "b", text: "Second task", status: "pending" },
				],
			};
		}
		const size = progress === "partial" ? "3 outcomes · 4 tasks" : "3 steps";
		const status = new PlanStatusComponent({ mode: "build", plan });
		const details = createDetails(plan, 36);
		for (const width of [40, 44, 48, 80, 120]) {
			const strip = status.render(width).lines;
			const view = details.render(width).lines;
			if (width >= 44) expect(plain([view[1]!]).trim()).toBe(`Snapshot at handoff · ${size}`);
			for (const lines of [strip, view]) {
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				expect(plain(lines)).toContain("PLAN · HANDED OFF");
				expect(plain(lines)).toContain("Snapshot at handoff");
				expect(plain(lines)).not.toMatch(/Executing in session|[⠒⠂]|\d+\/\d+ complete/);
			}
			expect(strip).toHaveLength(2);
			expect(plain(strip)).toContain(`Sent to session ${target.slice(0, 8)}`);
			if (width >= 80) {
				expect(plain(strip)).toContain(`Snapshot at handoff · ${size}`);
				expect(plain(strip)).toContain(`Sent to session ${target} · /plan-close to close`);
			}
			const body = normalized(view);
			expect(body).toContain("Native Plan Mode");
			expect(body).toContain("Keep planning durable and responsive.");
			expect(body).toContain(`Sent to session ${target}`);
			expect(body).toContain(`Checklist · ${size}`);
			expect(body).toContain("⢎⡱ 3 Plan step 3");
			expect(body).toContain("[ Close Plan ]");
			if (progress === "partial") {
				expect(body).toContain("⠰⠆ 1 Plan step 1 ↳ Checked before handoff");
				expect(body).toContain("⠊⠱ 2 Plan step 2 1/2 tasks");
			} else {
				expect(body).toContain("⢎⡱ 1 Plan step 1 ⢎⡱ 2 Plan step 2");
			}
		}
	});

	it("keeps the snapshot label beside the row position when paging through narrow details", () => {
		initTheme("dark");
		const plan = finishedPlan("handed_off", 40);
		plan.steps = readyPlan(40).steps;
		const details = createDetails(plan);
		const before = plain(details.render(40).lines);
		expect(before).toMatch(/Snapshot at handoff +rows 1–/);
		expect(before).toMatch(/Plan step 1\b/);
		details.handleInput("\x1b[6~");
		const after = plain(details.render(40).lines);
		expect(after).toMatch(/Snapshot at handoff +rows (?!1–)\d+–/);
		expect(after).not.toMatch(/Plan step 1\b|[⠒⠂]/);
		expect(after).toContain("Plan step 10");
	});

	it.each([76, 80, 120])("keeps the handoff target and /plan-close visible at %i columns", (width) => {
		initTheme("dark");
		const handoff = finishedPlan("handed_off");
		const target = handoff.execution!.targetSessionId;
		for (const [plan, label] of [
			[handoff, `Steps done · ${target}`],
			[{ ...handoff, steps: readyPlan().steps }, `Sent to session ${target}`],
		] as const) {
			const strip = new PlanStatusComponent({ mode: "build", plan }).render(width).lines;
			const details = createDetails(plan).render(width).lines;
			const hint = plan === handoff || width >= 80 ? "/plan-close to close" : "/plan-close";
			expect(plain(strip)).toContain(`${label} · ${hint}`);
			expect(plain(details)).toContain(label);
			for (const lines of [strip, details]) {
				expect(plain(lines)).toContain("Snapshot at handoff · 12 steps");
				expect(plain(lines)).not.toMatch(/Executing in session|[⠒⠂]|\d+\/12 complete/);
			}
		}
	});

	it("renders Unicode markers in plan details", () => {
		initTheme("dark");
		const rendered = plain(createDetails(longPlan(), 60).render(120).lines);
		expect(rendered).toContain("⠰⠆");
		expect(rendered).toContain("⠊⠱");
		expect(rendered).toContain("→");
		expect(rendered).toContain("⢎⡱");
	});

	it("returns exact button layouts from renderPlanActionRows for single-row and wrapped layouts", () => {
		initTheme("dark");
		const actions: PlanActionItem[] = [
			{ label: "Execute Plan", action: "retain_context" },
			{ label: "Execute Plan & Clear Context", action: "new_session" },
			{ label: "Change Plan", action: "change" },
		];
		const wide = renderPlanActionRows(actions, 0, 100);
		expect(wide.rows).toHaveLength(1);
		expect(wide.buttons).toHaveLength(3);
		expect(wide.buttons.map((b) => b.y)).toEqual([0, 0, 0]);
		expect(wide.buttons.map((b) => b.action)).toEqual(["retain_context", "new_session", "change"]);

		const narrow = renderPlanActionRows(actions, 1, 36);
		expect(narrow.rows.length).toBeGreaterThan(1);
		expect(narrow.buttons).toHaveLength(3);
		for (const btn of narrow.buttons) {
			const rowText = plain([narrow.rows[btn.y]!]);
			expect(rowText.slice(btn.x, btn.x + btn.width)).toContain(actions[btn.index]!.label);
		}
	});

	it("binds clickable buttons on PlanDetailsComponent and compact PlanStatusComponent", async () => {
		initTheme("dark");
		const actions: PlanDetailsAction[] = [];
		let closed = 0;
		const details = new PlanDetailsComponent({
			plan: readyPlan(),
			getTerminalRows: () => 24,
			onAction: (action) => actions.push(action),
			onClose: () => {
				closed++;
			},
			requestRender: () => undefined,
		});
		details.setFullscreenActive(true);
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(details.getFullscreenLayout());
		tui.start();
		try {
			await terminal.waitForRender();
			const lines = terminal.getViewport();
			const actionRow = lines.findIndex((line) => line.includes("Change Plan"));
			expect(actionRow).toBeGreaterThan(0);
			const changeCol = lines[actionRow]!.indexOf("Change Plan");
			terminal.sendInput(`\x1b[<0;${changeCol + 2};${actionRow + 1}M`);
			terminal.sendInput(`\x1b[<0;${changeCol + 2};${actionRow + 1}m`);
			expect(actions).toEqual(["change"]);

			const backRow = lines.findIndex((line) => line.includes("back"));
			expect(backRow).toBeGreaterThan(0);
			const backCol = lines[backRow]!.indexOf("back");
			terminal.sendInput(`\x1b[<0;${backCol + 1};${backRow + 1}M`);
			terminal.sendInput(`\x1b[<0;${backCol + 1};${backRow + 1}m`);
			expect(closed).toBe(1);
		} finally {
			tui.stop({ preserveScreen: true });
		}

		let opened = 0;
		let closedStrip = 0;
		const status = new PlanStatusComponent(
			{ mode: "build", plan: finishedPlan("completed") },
			{
				onOpenDetails: () => {
					opened++;
				},
				onClosePlan: () => {
					closedStrip++;
				},
			},
		);
		const frame = status.render(80);
		const buttons = getInlineButtons(frame);
		expect(buttons.length).toBeGreaterThanOrEqual(2);
		buttons[0]!.onPress();
		buttons[1]!.onPress();
		expect(opened).toBe(1);
		expect(closedStrip).toBe(1);
	});
});
