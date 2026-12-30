import { setKeybindings, TuiAltScreen, visibleWidth } from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { PlanningState, PlanPhase, PlanState, PlanStep } from "../src/core/planning.ts";
import { initTheme, setTheme, theme } from "../src/core/theme/runtime.ts";
import { PlanInspectorComponent } from "../src/modes/interactive/components/plan-inspector.ts";
import type { PlanDetailsAction } from "../src/modes/interactive/components/plan-status.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

function planning(phase: PlanPhase, stepCount = 3): PlanningState {
	const execution =
		phase === "active" || phase === "completed" || phase === "handed_off"
			? {
					id: "execution-1",
					approvedRevision: 4,
					strategy: "new_session" as const,
					sourceSessionId: "source-session",
					targetSessionId: "target-session",
				}
			: undefined;
	const plan: PlanState = {
		id: "plan-1",
		revision: 4,
		phase,
		title: `${phase} lifecycle title`,
		summary: `Canonical ${phase} lifecycle summary`,
		steps: Array.from({ length: stepCount }, (_, index) => ({
			id: `step-${index + 1}`,
			text: `Lifecycle step ${index + 1}`,
			status: index === 0 ? ("completed" as const) : index === 1 ? ("in_progress" as const) : ("pending" as const),
			...(index === 0 ? { note: "Observed verification note" } : {}),
		})),
		...(execution ? { execution } : {}),
	};
	return { mode: phase === "draft" || phase === "ready" ? "plan" : "build", plan };
}

/**
 * An executing plan of 12 one-row steps on step `running`, which `changes`
 * modify. Its body has 18 rows, and the first step is on the fifth.
 */
function executing(running: number, changes: Partial<PlanStep> = {}): PlanningState {
	const state = planning("active", 12);
	state.plan!.steps = Array.from({ length: 12 }, (_, index) => ({
		id: `step-${index + 1}`,
		text: `Lifecycle step ${index + 1}`,
		status: index + 1 < running ? "completed" : index + 1 === running ? "in_progress" : "pending",
		...(index + 1 === running ? changes : {}),
	}));
	return state;
}

function createInspector(
	state: PlanningState,
	options: {
		actions?: PlanDetailsAction[];
		onReturnFocus?: () => void;
		onToggleFocus?: () => void;
		onHidden?: (hidden: boolean) => void;
		requestRender?: () => void;
	} = {},
): PlanInspectorComponent {
	const inspector = new PlanInspectorComponent({
		planning: state,
		onAction: (action) => options.actions?.push(action),
		onReturnFocus: options.onReturnFocus ?? (() => undefined),
		onToggleFocus: options.onToggleFocus ?? (() => undefined),
		onHidden: options.onHidden,
		requestRender: options.requestRender ?? (() => undefined),
	});
	inspector.setViewportRows(22);
	return inspector;
}

function text(inspector: PlanInspectorComponent, width = 60): string {
	return inspector.render(width).lines.map(stripAnsi).join("\n");
}

/** The plan rows the inspector shows, as its header gives them. */
function position(inspector: PlanInspectorComponent): string | undefined {
	return /rows \d+–\d+\/\d+/.exec(text(inspector))?.[0];
}

/** The plan rows on the inspector's page: those between its three header rows and its hint. */
function page(inspector: PlanInspectorComponent): string[] {
	return text(inspector).split("\n").slice(3, -1);
}

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

describe("PlanInspectorComponent", () => {
	it("renders Plan mode before its first draft from PlanningState", () => {
		const output = text(createInspector({ mode: "plan", plan: null }));
		expect(output.split("\n")[0]).toMatch(/^ ⠭⠭ PLAN +/);
		expect(output).not.toContain("DRAFT");
		expect(output).toContain("No plan yet");
		expect(output.replace(/\s+/g, " ")).toContain("initial research orientation");
	});

	it("renders every canonical lifecycle without proof-of-concept controls", () => {
		for (const phase of ["draft", "ready", "active", "completed", "handed_off"] as const) {
			const output = text(createInspector(planning(phase)));
			expect(output).toContain(`${phase} lifecycle title`);
			expect(output).toContain(`Canonical ${phase} lifecycle summary`);
			// Items read as the cards draw them: glyph, checklist number, text; notes below.
			expect(output).toMatch(/^ ⠰⠆ 1 Lifecycle step 1$/m);
			expect(output).toMatch(/^ {5,}↳ Observed verification note$/m);
			expect(output).not.toContain("Elapsed");
			expect(output).not.toContain("Pause");
			expect(output).not.toContain("Maximize");
			if (phase === "active") expect(output).toContain("PLAN · EXECUTING");
			if (phase === "completed") expect(output).toContain("PLAN · COMPLETE");
			if (phase === "handed_off") expect(output).toContain("Sent to session target-session");
		}
	});

	it("shows progress and focused state while bounding every line", () => {
		const inspector = createInspector(planning("active"));
		const unfocused = inspector.render(48).lines.map(stripAnsi);
		expect(unfocused[0]).toMatch(/(alt|option)\+p focus$/);
		inspector.focused = true;
		const lines = inspector.render(48).lines;
		const output = lines.map(stripAnsi).join("\n");
		// Focused, the header says how to leave; the progress bar and the cards' heading carry progress.
		expect(output.split("\n")[0]).toMatch(/escape back$/);
		expect(output.split("\n")[1]).toMatch(/^ ⠒+⠂+ 1\/3/);
		expect(output).toContain("Checklist · 1/3 complete");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(48);
	});

	it("expands every group for review and only the active group during execution", () => {
		const state = planning("active", 2);
		state.plan!.steps = [
			{
				id: "group-complete",
				text: "Completed outcome",
				status: "completed",
				substeps: [{ id: "completed-child", text: "Hidden completed child", status: "completed" }],
			},
			{
				id: "group-partial",
				text: "Earlier partial outcome",
				status: "in_progress",
				substeps: [
					{ id: "partial-complete", text: "Hidden partial completed child", status: "completed" },
					{ id: "partial-pending", text: "Hidden partial pending child", status: "pending" },
				],
			},
			{
				id: "group-active",
				text: "Active outcome",
				status: "in_progress",
				substeps: [
					{ id: "active-child", text: "Visible active child", status: "in_progress" },
					{ id: "pending-child", text: "Visible pending child", status: "pending" },
				],
			},
		];
		const inspector = createInspector(state);
		const executing = text(inspector);
		expect(executing).toContain("Completed outcome");
		expect(executing).not.toContain("Hidden completed child");
		expect(executing).not.toContain("Hidden partial completed child");
		expect(executing).not.toContain("Hidden partial pending child");
		expect(executing).toContain("Visible active child");
		expect(executing).toContain("Visible pending child");

		state.mode = "plan";
		state.plan!.phase = "ready";
		delete state.plan!.execution;
		inspector.setPlanning(state);
		const ready = text(inspector);
		expect(ready).toContain("Hidden completed child");
		expect(ready).toContain("Hidden partial pending child");
		expect(ready).toContain("Visible active child");

		// A working draft is reviewed as it evolves, so it shows its whole hierarchy too.
		state.plan!.phase = "draft";
		inspector.setPlanning(state);
		const draft = text(inspector);
		expect(draft).toContain("Hidden completed child");
		expect(draft).toContain("Hidden partial pending child");
		expect(draft).toContain("3 outcomes · 5 tasks · revision 4");
	});

	it("marks a ready plan as waiting for a decision", () => {
		setKeybindings(new KeybindingsManager({ "app.plan.togglePane": "alt+x" }));
		try {
			const inspector = createInspector(planning("ready"));
			const lines = inspector.render(48).lines;
			const header = stripAnsi(lines[0] ?? "");
			expect(header).toContain("PLAN · READY");
			expect(header).toMatch(/(alt|option)\+x choose$/);
			// Before approval the plan has a size, not progress.
			expect(stripAnsi(lines[1] ?? "")).toMatch(/^ 3 steps *$/);
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(48);

			inspector.focused = true;
			expect(stripAnsi(inspector.render(60).lines[0] ?? "")).toMatch(/PLAN · READY.*escape back$/);

			const active = stripAnsi(createInspector(planning("active")).render(60).lines[0] ?? "");
			expect(active).toContain("PLAN · EXECUTING");
			expect(active).toMatch(/(alt|option)\+x focus$/);
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	it("hands typed and pasted text to the composer while a ready plan is focused", () => {
		const actions: PlanDetailsAction[] = [];
		const typed: string[] = [];
		const create = (phase: PlanPhase) =>
			new PlanInspectorComponent({
				planning: planning(phase),
				onAction: (action) => actions.push(action),
				onReturnFocus: () => undefined,
				onToggleFocus: () => undefined,
				onTextInput: (data) => typed.push(data),
				requestRender: () => undefined,
			});
		const inspector = create("ready");
		inspector.setViewportRows(22);
		inspector.render(60);
		for (const data of ["o", "\x1b[111u", "\x1b[200~pasted\x1b[201~"]) inspector.handleInput(data);
		expect(typed).toEqual(["o", "\x1b[111u", "\x1b[200~pasted\x1b[201~"]);
		expect(actions).toEqual([]);
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context"]);

		for (const phase of ["draft", "active", "completed"] as const) create(phase).handleInput("x");
		expect(typed).toHaveLength(3);
	});

	it("routes ready actions without changing planning state", () => {
		const actions: PlanDetailsAction[] = [];
		const state = planning("ready");
		const inspector = createInspector(state, { actions });
		inspector.render(60).lines;
		inspector.handleInput("\r");
		inspector.handleInput("\x1b[C");
		inspector.render(60).lines;
		inspector.handleInput("\r");
		inspector.handleInput("\x1b[C");
		inspector.render(60).lines;
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context", "new_session", "change"]);
		expect(state.plan?.phase).toBe("ready");
	});

	it("does not execute a newly ready plan over the fullscreen pane's displayed Discard Draft", () => {
		const actions: PlanDetailsAction[] = [];
		const inspector = createInspector(planning("draft"), { actions });
		inspector.focused = true;
		inspector.setFullscreenActive(true);
		const render = () => inspector.getFullscreenLayout().render(72).lines.map(stripAnsi).join("\n");
		expect(render()).toContain("[ Discard Draft ]");
		inspector.setPlanning(planning("ready"));
		inspector.handleInput("\r");
		expect(actions).toEqual([]);
		for (const label of ["Execute Plan", "Execute Plan & Clear Context", "Change Plan"]) {
			expect(render()).toContain(`[ ${label} ]`);
			inspector.handleInput("\r");
			inspector.handleInput("\x1b[C");
		}
		expect(actions).toEqual(["retain_context", "new_session", "change"]);
	});

	it("keeps the selected ready action visible before accepting confirmation", () => {
		const actions: PlanDetailsAction[] = [];
		const inspector = createInspector(planning("ready"), { actions });
		inspector.focused = true;
		inspector.setViewportRows(7);
		let output = text(inspector, 48);
		expect(output).toContain("› Execute Plan");
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context"]);

		inspector.handleInput("\x1b[C");
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context"]);
		output = text(inspector, 48);
		expect(output).toContain("› Execute Plan & Clear Context");
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context", "new_session"]);

		inspector.setViewportRows(3);
		text(inspector, 48);
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context", "new_session"]);
	});

	it("lays ready actions out as buttons that wrap in a narrow pane and keeps the selected one visible", () => {
		const wide = createInspector(planning("ready"));
		wide.focused = true;
		const wideLines = wide.render(72).lines.map(stripAnsi);
		const buttonRow = wideLines.find((line) => line.includes("[ Execute Plan ]"));
		expect(buttonRow).toContain("Execute Plan & Clear Context");
		expect(buttonRow).toContain("Change Plan");
		expect(wideLines.at(-1)).toMatch(/←\/→ choose {2}enter confirm {2}up\/down scroll/);

		const actions: PlanDetailsAction[] = [];
		const narrow = createInspector(planning("ready"), { actions });
		narrow.focused = true;
		narrow.handleInput("\x1b[C");
		narrow.handleInput("\x1b[C");
		// Room for one button row and the hint: the selected button's row shows, the others do not.
		narrow.setViewportRows(5);
		const output = text(narrow, 48);
		expect(output).toContain("› Change Plan");
		expect(output).not.toContain("Execute Plan & Clear Context");
		expect(output).toContain("choose");
		narrow.handleInput("\r");
		expect(actions).toEqual(["change"]);
	});

	it("shows an unfinished item's detail under its text and leaves a finished item's out", () => {
		const state = planning("active", 1);
		state.plan!.steps = [
			{ id: "done", text: "Parse config", detail: "FINISHED_DETAIL", status: "completed", note: "Verified" },
			{
				id: "group",
				text: "Fetch client",
				detail: "Retries are bounded and observable.",
				status: "in_progress",
				substeps: [
					{
						id: "leaf",
						text: "Retry transient errors",
						detail:
							"Retry idempotent requests on 502, 503, and 504 with capped backoff;\n the fetch tests cover each status.",
						status: "in_progress",
					},
				],
			},
		];
		const lines = createInspector(state).render(60).lines;
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		const output = lines.map(stripAnsi).join("\n");
		expect(output).not.toContain("FINISHED_DETAIL");
		expect(output).toMatch(/^ ⠰⠆ 1 Parse config\n {5,}↳ Verified$/m);
		// Each detail starts under its item's text and wraps there.
		expect(output).toMatch(/^( +)⠊⠱ 2 (Fetch client) {2}0\/1 task\n {5,}Retries are bounded and observable\.$/m);
		const leaf = /^( +⠊⠱ 2\.1 )Retry transient errors\n( +)Retry idempotent requests .*\n( +)\S/m.exec(output);
		expect(leaf?.[2]).toHaveLength(leaf?.[1]?.length ?? -1);
		expect(leaf?.[3]).toBe(leaf?.[2]);
		expect(output.replace(/\s+/g, " ")).toContain("capped backoff; the fetch tests cover each status.");
	});

	it("renders the summary as Markdown at every pane width", () => {
		const state = planning("ready");
		state.plan!.summary = [
			"**Why:** `/plan` output is hard to read.",
			"",
			"**Approach**",
			"- Render the summary with the Markdown component that the transcript already uses for the same text",
			"",
			"### Constraints",
			"| Mode | Body |",
			"| --- | --- |",
			"| regular | `render()` |",
			"",
			"```ts",
			"const ready = true;",
			"```",
		].join("\n");
		const inspector = createInspector(state);
		inspector.setViewportRows(60);
		for (const width of [48, 72, 120]) {
			const lines = inspector.render(width).lines;
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			const output = lines.map((line) => stripAnsi(line).trimEnd()).join("\n");
			expect(output).toContain(" Why: /plan output is hard to read.");
			// A label or heading sits directly above what it heads.
			expect(output).toMatch(/^ Approach\n - Render the summary/m);
			expect(output).toMatch(/^ Constraints\n ┌/m);
			expect(output).toMatch(/│ regular │ render\(\) │/);
			expect(output).toContain("const ready = true;");
			expect(output).not.toContain("**");
			expect(output).not.toContain("###");
			expect(output).not.toContain("`render()`");
		}
		// A wrapped list item continues under its text.
		expect(text(inspector, 48)).toMatch(/^ - Render the summary .*\n {3}\S/m);
	});

	it("leads with the summary while a plan is reviewed and with the checklist once it is approved", () => {
		for (const phase of ["draft", "ready", "active", "completed", "handed_off"] as const) {
			const state = planning(phase);
			const lines = createInspector(state)
				.render(60)
				.lines.map((line) => stripAnsi(line).trim());
			const title = lines.indexOf(`${phase} lifecycle title`);
			const summary = lines.indexOf(`Canonical ${phase} lifecycle summary`);
			const checklist = lines.findIndex((line) => line.startsWith("Checklist ·"));
			const last = lines.indexOf("⢎⡱ 3 Lifecycle step 3");
			expect(title).toBeGreaterThan(0);
			// One blank row parts the title, the summary, and the checklist.
			if (phase === "draft" || phase === "ready") {
				expect([summary, checklist]).toEqual([title + 2, title + 4]);
			} else {
				if (phase === "handed_off") expect(lines[title + 2]).toBe("Sent to session target-session");
				expect(checklist).toBe(title + (phase === "handed_off" ? 4 : 2));
				expect(summary).toBe(last + 2);
			}
		}
	});

	it("shows the running step on the first page however long the summary is, and ends with the checklist without one", () => {
		const state = planning("active");
		state.plan!.summary = Array.from({ length: 40 }, (_, index) => `- Point ${index + 1}`).join("\n");
		const inspector = createInspector(state);
		inspector.setViewportRows(23);
		expect(text(inspector, 48)).toContain("⠊⠱ 2 Lifecycle step 2");

		delete state.plan!.summary;
		inspector.setViewportRows(5);
		text(inspector, 48);
		for (let row = 0; row < 40; row++) inspector.handleInput("\x1b[B");
		const lines = text(inspector, 48).split("\n");
		expect(lines.at(-2)).toContain("⢎⡱ 3 Lifecycle step 3");
	});

	it("keeps the current step in the header of an executing plan, and only there", () => {
		const state = planning("active", 40);
		const inspector = createInspector(state);
		const headerRow = (): string => text(inspector).split("\n")[2]!.trimEnd();
		expect(headerRow()).toBe(" ⠊⠱ 2 Lifecycle step 2");
		inspector.handleInput("\x1b[6~");
		expect(text(inspector)).not.toContain("rows 1–");
		expect(headerRow()).toBe(" ⠊⠱ 2 Lifecycle step 2");

		// A substep by its own number; between steps, the one that comes next.
		const group = {
			id: "group",
			text: "Grouped outcome",
			status: "in_progress" as const,
			substeps: [
				{ id: "a", text: "First task", status: "completed" as const },
				{ id: "b", text: "Second task", status: "in_progress" as const },
			],
		};
		const first = state.plan!.steps[0]!;
		inspector.setPlanning({ ...state, plan: { ...state.plan!, steps: [first, group] } });
		expect(headerRow()).toBe(" ⠊⠱ 2.2 Second task");
		const paused = {
			...group,
			substeps: group.substeps.map((step) => (step.id === "b" ? { ...step, status: "pending" as const } : step)),
		};
		inspector.setPlanning({ ...state, plan: { ...state.plan!, steps: [first, paused] } });
		expect(headerRow()).toBe(" ⢎⡱ 2.2 Second task");

		for (const phase of ["draft", "ready", "completed", "handed_off"] as const) {
			inspector.setPlanning(planning(phase));
			expect(headerRow()).toBe("");
		}
	});

	it("fits the current step to the pane's width and height", () => {
		const state = planning("active", 40);
		state.plan!.steps[1]!.text = "Render `renderPlanBody()` and `appendPlanItemLines()` in every single plan view";
		const inspector = createInspector(state);
		for (const width of [48, 72, 120]) {
			const lines = inspector.render(width).lines;
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			expect(stripAnsi(lines[2]!)).toMatch(/^ ⠊⠱ 2 Render renderPlanBody\(\) and /);
		}
		expect(stripAnsi(inspector.render(48).lines[2]!).trimEnd()).toMatch(/…$/);

		// A pane of 5 rows still has the step, a body row and the hint; a shorter one leaves the step out. Only the
		// header cuts the step short: the body, whose one row shows it too, wraps it.
		for (const rows of [23, 12, 5, 4]) {
			inspector.setViewportRows(rows);
			const output = text(inspector, 72);
			expect(output.split("\n")).toHaveLength(rows);
			expect(output).toContain("scroll");
			expect(/⠊⠱ 2 Render.*…$/.test(output.split("\n")[2]!.trimEnd())).toBe(rows >= 5);
		}
	});

	it.each(["pending", "partial"])(
		"keeps a %s handoff's snapshot header as the panel and pane scroll",
		async (progress) => {
			const state = planning("handed_off", 40);
			const target = "01a2b963-ab87-7803-8cfd-77c87514f45d";
			state.plan!.execution!.targetSessionId = target;
			if (progress === "pending") {
				state.plan!.steps = state.plan!.steps.map(({ id, text }) => ({ id, text, status: "pending" }));
			}
			const checkPages = (before: string[], after: string[], width: number): void => {
				for (const rows of [before, after]) {
					for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
					expect(rows[0]).toContain("PLAN · HANDED OFF");
					expect(rows[1]).toContain("Snapshot at handoff · 40 steps");
					expect(rows.join("\n")).not.toMatch(/Executing in session|[⠒⠂]|\d+\/40 complete/);
					expect(rows.join("\n")).toContain("[ Close Plan ]");
				}
				expect(before[1]).toMatch(/rows 1–/);
				expect(before[2]!.trim()).toBe("");
				const top = before.join(" ").replace(/\s+/g, " ");
				expect(top).toContain(`Sent to session ${target}`);
				expect(top).toContain("Checklist · 40 steps");
				expect(top).toContain(
					progress === "partial" ? "⠰⠆ 1 Lifecycle step 1 ↳ Observed verification note" : "⢎⡱ 1 Lifecycle step 1",
				);
				expect(after[1]).toMatch(/rows (?!1–)\d+–/);
				expect(after.join("\n")).not.toMatch(/Lifecycle step 1\b/);
				expect(after.join("\n")).toContain("Lifecycle step 9");
			};

			const panel = createInspector(state);
			panel.setViewportRows(12);
			const before = panel.render(140).lines.map(stripAnsi);
			panel.handleInput("\x1b[6~");
			checkPages(before, panel.render(140).lines.map(stripAnsi), 140);

			for (const width of [48, 72]) {
				const terminal = new VirtualTerminal(width, 16);
				const pane = createInspector(state);
				pane.setFullscreenActive(true);
				const tui = new TuiAltScreen(terminal, false, undefined, { mouse: false });
				tui.addChild(pane);
				tui.setLayoutRoot(pane.getFullscreenLayout());
				tui.setFocus(pane);
				tui.start();
				try {
					await terminal.waitForRender();
					const top = terminal.getViewport();
					terminal.sendInput("\x1b[6~");
					await terminal.waitForRender();
					checkPages(top, terminal.getViewport(), width);
				} finally {
					tui.stop({ preserveScreen: true });
				}
			}
		},
	);

	it("keeps the current step in sight while the fullscreen pane scrolls", async () => {
		const terminal = new VirtualTerminal(60, 16);
		const inspector = createInspector(planning("active", 40));
		inspector.setFullscreenActive(true);
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(inspector);
		tui.setLayoutRoot(inspector.getFullscreenLayout());
		tui.setFocus(inspector);
		tui.start();
		try {
			await terminal.waitForRender();
			expect(terminal.getViewport()[1]).toContain("rows 1–12/");
			expect(terminal.getViewport()[2]).toContain("⠊⠱ 2 Lifecycle step 2");
			terminal.sendInput("\x1b[6~");
			await terminal.waitForRender();
			expect(terminal.getViewport()[1]).toMatch(/rows (?!1–)\d+–/);
			expect(terminal.getViewport()[2]).toContain("⠊⠱ 2 Lifecycle step 2");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("returns to the top when approval or a replan reorders the plan, and only then", () => {
		const ready = planning("ready", 40);
		const inspector = createInspector(ready);
		const scrolled = (): void => {
			text(inspector);
			for (let row = 0; row < 3; row++) inspector.handleInput("\x1b[B");
			expect(text(inspector)).toContain("rows 4–");
		};
		scrolled();
		const active = planning("active", 40);
		inspector.setPlanning(active);
		expect(text(inspector)).toContain("rows 1–");

		scrolled();
		const steps = active.plan!.steps.map((step, index) =>
			index === 1 ? { ...step, status: "completed" as const } : step,
		);
		inspector.setPlanning({ ...active, plan: { ...active.plan!, revision: 5, steps } });
		expect(text(inspector)).toContain("rows 4–");
		inspector.setPlanning(planning("completed", 40));
		expect(text(inspector)).toContain("rows 4–");
		inspector.setPlanning(planning("active", 40));
		inspector.setPlanning(planning("draft", 40));
		expect(text(inspector)).toContain("rows 1–");
	});

	it("follows the running step, one row above it, and moves only when the step is not wholly on the page", () => {
		const inspector = createInspector(executing(1));
		inspector.setViewportRows(12);
		for (const [running, rows] of [
			[1, "rows 1–8/18"],
			[2, "rows 1–8/18"],
			[3, "rows 1–8/18"],
			[4, "rows 1–8/18"],
			[5, "rows 8–15/18"],
			[11, "rows 8–15/18"],
			[12, "rows 11–18/18"],
		] as const) {
			inspector.setPlanning(executing(running));
			expect(position(inspector)).toBe(rows);
			// The position stays when nothing changed.
			expect(position(inspector)).toBe(rows);
		}
		// A note that no longer fits the page counts as part of the step.
		inspector.setPlanning(executing(4));
		expect(position(inspector)).toBe("rows 7–14/18");
		inspector.setPlanning(executing(10));
		expect(position(inspector)).toBe("rows 7–14/18");
		inspector.setPlanning(executing(10, { note: "Half done" }));
		expect(position(inspector)).toBe("rows 12–19/19");
	});

	it("follows a running substep by its own rows", () => {
		// On the first of an outcome's two tasks.
		const grouped = (outcome: number): PlanningState => {
			const state = executing(outcome);
			state.plan!.steps = state.plan!.steps.map((step, index) => ({
				...step,
				substeps: [1, 2].map((number) => ({
					id: `${step.id}-${number}`,
					text: `Task ${index + 1}.${number}`,
					status: index + 1 === outcome && number === 2 ? "pending" : step.status,
				})),
			}));
			return state;
		};
		const inspector = createInspector(grouped(1));
		inspector.setViewportRows(8);
		for (let outcome = 1; outcome <= 12; outcome++) {
			inspector.setPlanning(grouped(outcome));
			const shown = page(inspector);
			expect(shown).toHaveLength(4);
			const row = shown.findIndex((line) => line.includes(`⠊⠱ ${outcome}.1 Task ${outcome}.1`));
			expect(row).toBeGreaterThan(0);
			expect(shown[row - 1]).toMatch(new RegExp(`⠊⠱ ${outcome} +Lifecycle step ${outcome} +0/2 tasks`));
		}
	});

	it("moves at most once when a step finishes in one update and the next starts in another", () => {
		const inspector = createInspector(executing(4));
		inspector.setViewportRows(12);
		expect(position(inspector)).toBe("rows 1–8/18");
		inspector.setPlanning(executing(4, { status: "completed" }));
		expect(position(inspector)).toBe("rows 8–15/18");
		inspector.setPlanning(executing(5));
		expect(position(inspector)).toBe("rows 8–15/18");

		// The same from an outcome's last substep to the next outcome's first, which closes one group and opens the other.
		type Status = PlanStep["status"];
		const grouped = (last: Status, first: Status): PlanningState => {
			const outcome = (index: number, statuses: Status[], status: Status): PlanStep => ({
				id: `outcome-${index}`,
				text: `Outcome ${index}`,
				status,
				substeps: statuses.map((item, task) => ({
					id: `${index}-${task}`,
					text: `Task ${task + 1}`,
					status: item,
				})),
			});
			const next = executing(1);
			next.plan!.steps = [
				outcome(1, ["completed", "completed", "completed", "completed", last], last),
				outcome(2, [first, "pending", "pending", "pending", "pending"], first),
				...executing(0).plan!.steps.slice(2),
			];
			return next;
		};
		const groups = createInspector(grouped("in_progress", "pending"));
		groups.setViewportRows(8);
		expect(page(groups).join("\n")).toContain("⠊⠱ 1.5 Task 5");
		groups.setPlanning(grouped("completed", "pending"));
		const moved = position(groups);
		expect(page(groups).join("\n")).toContain("⢎⡱ 2.1 Task 1");
		groups.setPlanning(grouped("completed", "in_progress"));
		expect(position(groups)).toBe(moved);
		expect(page(groups).join("\n")).toContain("⠊⠱ 2.1 Task 1");
	});

	it("shows a step that fills the page or more from its first row, without moving back and forth", () => {
		// A page of 8 rows; each word of the detail takes one.
		for (const [detailRows, first] of [
			[6, " ⠰⠆ 2  Lifecycle step 2"],
			[7, " ⠊⠱ 3  Lifecycle step 3"],
			[12, " ⠊⠱ 3  Lifecycle step 3"],
		] as const) {
			const requestRender = vi.fn();
			const inspector = createInspector(executing(1), { requestRender });
			inspector.setViewportRows(12);
			expect(position(inspector)).toBe("rows 1–8/18");
			// Its first row is on this page already, which is not enough.
			inspector.setPlanning(executing(3, { detail: Array(detailRows).fill("x".repeat(40)).join(" ") }));
			const shown = page(inspector);
			expect(shown[0]).toBe(first);
			const requested = requestRender.mock.calls.length;
			for (let frame = 0; frame < 3; frame++) expect(page(inspector)).toEqual(shown);
			expect(requestRender).toHaveBeenCalledTimes(requested);

			// Scrolled away and back, the panel follows again: its narrower page, whose rows wrap, starts the same.
			inspector.focused = true;
			inspector.handleInput("\x1b[B");
			inspector.handleInput("\x1b[A");
			inspector.focused = false;
			expect(page(inspector)).toEqual(shown);
			if (detailRows >= 7) expect(text(inspector, 20).split("\n")[3]).toContain("⠊⠱ 3");
		}
	});

	it("holds a position the user scrolled to while the step runs, and while the panel is highlighted", () => {
		const scrolledUp = (): PlanInspectorComponent => {
			const inspector = createInspector(executing(6));
			inspector.setViewportRows(12);
			expect(position(inspector)).toBe("rows 9–16/18");
			inspector.focused = true;
			inspector.handleInput("\x1b[5~");
			expect(position(inspector)).toBe("rows 1–8/18");
			return inspector;
		};
		const left = scrolledUp();
		left.focused = false;
		left.setPlanning(executing(6, { note: "Half done" }));
		expect(position(left)).toBe("rows 1–8/19");
		left.setPlanning(executing(7));
		expect(position(left)).toBe("rows 10–17/18");

		// Selected without the focus, as under a search, is highlighted too.
		const selected = scrolledUp();
		selected.setSelected(true);
		selected.focused = false;
		selected.setPlanning(executing(7));
		expect(position(selected)).toBe("rows 1–8/18");
		selected.setSelected(false);
		expect(position(selected)).toBe("rows 10–17/18");
	});

	it("ends the hold once the running step is on the page and the user left, and with a new approval", () => {
		const inspector = createInspector(executing(6));
		inspector.setViewportRows(12);
		text(inspector);
		inspector.focused = true;
		inspector.handleInput("\x1b[5~");
		inspector.handleInput("\x1b[B");
		inspector.handleInput("\x1b[B");
		expect(position(inspector)).toBe("rows 3–10/18");
		expect(page(inspector).at(-1)).toBe(" ⠊⠱ 6  Lifecycle step 6");
		// A note pushes the step off the page: the panel holds while it has the focus.
		inspector.setPlanning(executing(6, { note: "Half done" }));
		expect(position(inspector)).toBe("rows 3–10/19");
		inspector.setPlanning(executing(6));
		inspector.focused = false;
		expect(position(inspector)).toBe("rows 3–10/18");
		inspector.setPlanning(executing(6, { note: "Half done" }));
		expect(position(inspector)).toBe("rows 9–16/19");

		inspector.handleInput("\x1b[5~");
		expect(position(inspector)).toBe("rows 1–8/19");
		inspector.setPlanning(planning("draft", 12));
		inspector.setPlanning(planning("ready", 12));
		expect(position(inspector)).toMatch(/^rows 1–/);
		inspector.setPlanning(executing(6));
		expect(position(inspector)).toBe("rows 9–16/18");
	});

	it("follows the summary when it changes, goes away, or comes with another plan", () => {
		const state = planning("ready", 30);
		const inspector = createInspector(state);
		expect(text(inspector)).toContain("Canonical ready lifecycle summary");

		// The same plan object, edited in place.
		state.plan!.summary = "Edited **summary**";
		inspector.setPlanning(state);
		expect(text(inspector)).toContain("Edited summary");
		expect(text(inspector)).not.toContain("Canonical ready");

		inspector.handleInput("\x1b[B");
		inspector.handleInput("\x1b[B");
		expect(text(inspector)).toContain("rows 3–");
		inspector.setPlanning({ ...state, plan: { ...state.plan!, revision: 5, summary: "Edited again" } });
		expect(text(inspector)).toContain("rows 3–");
		expect(text(inspector)).toContain("Edited again");

		const { summary: _summary, ...bare } = state.plan!;
		inspector.setPlanning({ ...state, plan: bare });
		expect(text(inspector)).not.toContain("Edited");

		inspector.setPlanning({ ...state, plan: { ...state.plan!, id: "plan-2", summary: "Another plan" } });
		expect(text(inspector)).toContain("rows 1–");
		expect(text(inspector)).toContain("Another plan");
	});

	it("recolors the summary when the theme changes in fullscreen", async () => {
		const terminal = new VirtualTerminal(60, 24);
		const inspector = createInspector(planning("ready"));
		inspector.setFullscreenActive(true);
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(inspector);
		tui.setLayoutRoot(inspector.getFullscreenLayout());
		const colorOf = (word: string): number | undefined => {
			const rows = terminal.getViewport();
			const row = rows.findIndex((line) => line.includes(word));
			return terminal.getCellStyle(rows[row]!.indexOf(word), row).foreground;
		};
		tui.start();
		try {
			await terminal.waitForRender();
			const dark = colorOf("Canonical");
			expect(dark).toBe(colorOf("Lifecycle step 3"));

			setTheme("light");
			tui.invalidate();
			tui.requestRender();
			await terminal.waitForRender();
			expect(colorOf("Canonical")).not.toBe(dark);
			expect(colorOf("Canonical")).toBe(colorOf("Lifecycle step 3"));
		} finally {
			tui.stop({ preserveScreen: true });
			initTheme("dark");
		}
	});

	it("recolors the summary when the theme changed while the pane was hidden", () => {
		const state = planning("ready");
		state.plan!.summary = "**Why:** `code` and prose";
		const inspector = createInspector(state);
		const dark = inspector.render(60).lines;
		try {
			setTheme("light");
			const light = inspector.render(60).lines;
			expect(light).not.toEqual(dark);
			expect(light).toEqual(createInspector(state).render(60).lines);
		} finally {
			initTheme("dark");
		}
	});

	it("styles code spans in checklist items and leaves other Markdown as written", () => {
		const state = planning("draft", 1);
		state.plan!.steps = [
			{ id: "done", text: "Parse `config`", status: "completed", note: "Ran `npm test`" },
			{
				id: "next",
				text: "Call `settle()` next",
				detail: "Match *.ts and **/*.js, not ``a`b``; an open ` stays",
				status: "pending",
			},
		];
		const rendered = createInspector(state).render(72).lines.join("\n");
		const output = stripAnsi(rendered);
		expect(output).toContain("1 Parse config");
		expect(output).toContain("↳ Ran npm test");
		expect(output).toContain("2 Call settle() next");
		expect(output).toContain("Match *.ts and **/*.js, not a`b; an open ` stays");
		// The text after a span returns to its own color, and a finished item stays muted throughout.
		expect(rendered).toContain(
			`${theme.fg("text", "Call ")}${theme.fg("mdCode", "settle()")}${theme.fg("text", " next")}`,
		);
		expect(rendered).toContain(`${theme.fg("dim", "Ran ")}${theme.fg("mdCode", "npm test")}`);
		expect(rendered).toContain(`${theme.fg("muted", "Parse ")}${theme.fg("muted", "config")}`);
	});

	it("keeps an outcome's task count whole: beside its text where it fits, else below it", () => {
		const state = planning("ready", 1);
		state.plan!.steps = [
			{
				id: "group",
				text: "Integrate the hierarchical plan presentation",
				status: "pending",
				substeps: [
					{ id: "a", text: "First task", status: "pending" },
					{ id: "b", text: "Second task", status: "pending" },
				],
			},
		];
		const wide = text(createInspector(state), 72);
		expect(wide).toMatch(/1 Integrate the hierarchical plan presentation {2}0\/2 tasks$/m);
		// Too narrow for both, the count moves to a line of its own under the text, never split.
		const narrow = text(createInspector(state), 52);
		expect(narrow).toMatch(/1 Integrate the hierarchical plan presentation\n {5,}0\/2 tasks$/m);
	});

	it("offers Close Plan only for finished plans and confirms it with Enter", () => {
		for (const phase of ["completed", "handed_off"] as const) {
			const actions: PlanDetailsAction[] = [];
			const inspector = createInspector(planning(phase), { actions });
			const output = text(inspector);
			expect(output).toContain("[ Close Plan ]");
			expect(output).toContain("close plan");
			expect(output).not.toContain("choose");
			inspector.handleInput("\x1b[C");
			inspector.handleInput("\x1b[D");
			expect(text(inspector)).toContain("[ Close Plan ]");
			inspector.handleInput("\r");
			expect(actions).toEqual(["close"]);
		}

		const actions: PlanDetailsAction[] = [];
		const inspector = createInspector(planning("draft"), { actions });
		const draft = text(inspector);
		expect(draft).not.toMatch(/Close Plan|Execute Plan/);
		expect(draft).toContain("[ Discard Draft ]");
		// Unfocused draft pane keeps Discard Draft unhighlighted until focused or hovered.
		const unfocusedRaw =
			inspector.render(60).lines.find((line) => stripAnsi(line).includes("[ Discard Draft ]")) ?? "";
		expect(unfocusedRaw).not.toContain("\x1b[48;");
		inspector.focused = true;
		const focusedRaw = inspector.render(60).lines.find((line) => stripAnsi(line).includes("[ Discard Draft ]")) ?? "";
		expect(focusedRaw).toContain("\x1b[48;");
		inspector.focused = false;
		expect(draft).toContain("enter discard draft");
		inspector.handleInput("\r");
		expect(actions).toEqual(["discard"]);

		inspector.setPlanning(planning("active"));
		expect(text(inspector)).not.toMatch(/Close Plan|Execute Plan|Discard Draft/);
		inspector.handleInput("\r");
		expect(actions).toEqual(["discard"]);
	});

	it("selects Close Plan when a ready plan with another action selected completes", () => {
		const actions: PlanDetailsAction[] = [];
		const inspector = createInspector(planning("ready"), { actions });
		inspector.focused = true;
		inspector.handleInput("\x1b[C");
		inspector.handleInput("\x1b[C");
		expect(text(inspector)).toContain("› Change Plan");

		// Unfocused ready pane highlights no action row until focused.
		inspector.focused = false;
		const unfocusedReady = inspector.render(60).lines;
		expect(unfocusedReady.some((line) => line.includes("\x1b[48;"))).toBe(false);
		expect(unfocusedReady.map(stripAnsi).join("\n")).not.toContain("› ");
		inspector.focused = true;

		inspector.setPlanning(planning("completed"));
		const output = text(inspector);
		expect(output).toContain("[ Close Plan ]");
		expect(output).not.toContain("Change Plan");
		inspector.handleInput("\r");
		expect(actions).toEqual(["close"]);
	});

	it.each([
		["completed", "Close Plan", "close"],
		["draft", "Discard Draft", "discard"],
	] as const)("ignores confirmation for a %s plan while the action footer is hidden", (phase, label, action) => {
		const actions: PlanDetailsAction[] = [];
		const inspector = createInspector(planning(phase), { actions });
		inspector.setViewportRows(2);
		expect(text(inspector, 48)).not.toContain(label);
		inspector.handleInput("\r");
		expect(actions).toEqual([]);

		inspector.setViewportRows(4);
		expect(text(inspector, 48)).toContain(`[ ${label} ]`);
		inspector.handleInput("\r");
		expect(actions).toEqual([action]);
	});

	it("scrolls long wrapped content and reports page position", () => {
		const state = planning("active", 30);
		state.plan!.steps[0]!.text =
			"A very long completed lifecycle step that wraps across several rows before the remaining checklist can be shown";
		const inspector = createInspector(state);
		inspector.setViewportRows(16);
		const before = text(inspector, 48);
		expect(before).toContain("rows 1–");
		expect(before).toContain("very long completed lifecycle");
		inspector.handleInput("\x1b[6~");
		const after = text(inspector, 48);
		expect(after).toMatch(/rows (?!1–)\d+–\d+\/\d+/);
		expect(after).not.toContain("active lifecycle title");

		// The next step brings itself and the row above it onto the page, and another plan opens at its start.
		const progressed = structuredClone(state);
		progressed.plan!.steps[1]!.status = "completed";
		progressed.plan!.steps[2]!.status = "in_progress";
		inspector.setPlanning(progressed);
		const updated = text(inspector, 48);
		expect(updated).toContain("2/30");
		expect(updated.split("\n").slice(3, 5)).toEqual([" ⠰⠆ 2  Lifecycle step 2", " ⠊⠱ 3  Lifecycle step 3"]);
		inspector.setPlanning({ ...progressed, plan: { ...progressed.plan!, id: "plan-2" } });
		expect(text(inspector, 48)).toContain("rows 1–");
	});

	it("never shows more rows than its budget and pads none of them", () => {
		for (const phase of ["active", "ready"] as const) {
			const inspector = createInspector(planning(phase));
			let rows: string[] = [];
			for (let budget = 1; budget <= 22; budget++) {
				inspector.setViewportRows(budget);
				rows = text(inspector, 100).split("\n");
				expect(rows.length).toBeLessThanOrEqual(budget);
			}
			// With rows to spare, the hint still follows the plan's last row, or a ready plan's actions, directly.
			expect(rows.length).toBeLessThan(22);
			expect(rows.at(-1)).toContain("up/down scroll");
			expect(rows.at(-2)).toContain(phase === "ready" ? "[ Execute Plan ]" : "Canonical active lifecycle summary");
		}
	});

	it("reports each render that leaves it highlighted without a row, and each that has rows", () => {
		const reported: boolean[] = [];
		const inspector = createInspector(planning("active"), { onHidden: (hidden) => reported.push(hidden) });
		const render = (rows: number): boolean[] => {
			inspector.setViewportRows(rows);
			inspector.render(60);
			return reported.splice(0);
		};
		expect(render(0)).toEqual([]);
		expect(render(1)).toEqual([false]);

		inspector.focused = true;
		expect(render(1)).toEqual([false]);
		expect(render(0)).toEqual([true]);
		expect(render(0)).toEqual([true]);

		// Selected without the focus, as under a search.
		inspector.setSelected(true);
		inspector.focused = false;
		expect(render(0)).toEqual([true]);
		expect(render(12)).toEqual([false]);

		inspector.setSelected(false);
		expect(render(0)).toEqual([]);
	});

	it("routes focus controls through configurable keybindings", () => {
		const toggled = vi.fn();
		const returned = vi.fn();
		setKeybindings(new KeybindingsManager({ "app.plan.togglePane": "alt+x" }));
		try {
			const inspector = createInspector(planning("active"), {
				onToggleFocus: toggled,
				onReturnFocus: returned,
			});
			inspector.handleInput("\x1bx");
			inspector.handleInput("\x1b");
			expect(toggled).toHaveBeenCalledTimes(1);
			expect(returned).toHaveBeenCalledTimes(1);
		} finally {
			setKeybindings(new KeybindingsManager());
		}
	});

	it("clicks action buttons, ignores stale phase clicks, and handles header focus/back hint in fullscreen", async () => {
		const actions: PlanDetailsAction[] = [];
		const toggled = vi.fn();
		const returned = vi.fn();
		const state = planning("ready");
		const terminal = new VirtualTerminal(64, 24);
		const tui = new TuiAltScreen(terminal);
		const inspector = createInspector(state, {
			actions,
			onToggleFocus: toggled,
			onReturnFocus: returned,
			requestRender: () => tui.requestRender(),
		});
		inspector.focused = true;
		inspector.setFullscreenActive(true);
		tui.setLayoutRoot(inspector.getFullscreenLayout());
		tui.start();
		try {
			await terminal.waitForRender();
			const lines = terminal.getViewport();
			const executeRow = lines.findIndex((line) => line.includes("› Execute Plan"));
			const clearRow = lines.findIndex((line) => line.includes("Execute Plan & Clear Context"));
			expect(executeRow).toBeGreaterThan(0);
			expect(clearRow).toBeGreaterThan(executeRow);
			const clearCol = lines[clearRow]!.indexOf("Execute Plan & Clear Context");
			expect(clearCol).toBeGreaterThanOrEqual(0);
			// Hover moves the active highlight cleanly so only one action is highlighted.
			terminal.sendInput(`\x1b[<35;${clearCol + 2};${clearRow + 1}M`);
			await terminal.waitForRender();
			expect(terminal.getViewport()[executeRow]).not.toContain("› Execute Plan");
			expect(terminal.getViewport()[clearRow]).toContain("› Execute Plan & Clear Context");
			// Click Execute Plan & Clear Context.
			terminal.sendInput(`\x1b[<0;${clearCol + 2};${clearRow + 1}M`);
			terminal.sendInput(`\x1b[<0;${clearCol + 2};${clearRow + 1}m`);
			expect(actions).toEqual(["new_session"]);

			// While an action is pending, action buttons disappear and stale/repeated presses are ignored.
			const staleButton = tui.buttonAt(clearCol + 2, clearRow);
			expect(staleButton).toBeDefined();
			inspector.setPendingAction("new_session");
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("Opening new session…"))).toBe(true);
			staleButton!.button.onPress();
			inspector.handleInput("\r");
			expect(actions).toEqual(["new_session"]);

			// Clearing pending action restores buttons, and stale phase buttons remain ignored.
			inspector.setPendingAction(undefined);
			await terminal.waitForRender();
			const phaseButton = tui.buttonAt(clearCol + 2, clearRow);
			expect(phaseButton).toBeDefined();
			inspector.setPlanning(planning("active"));
			phaseButton!.button.onPress();
			expect(actions).toEqual(["new_session"]);

			// Unfocused header hint calls onToggleFocus; focused header hint calls onReturnFocus.
			inspector.focused = false;
			tui.requestRender();
			await terminal.waitForRender();
			const headerLine = terminal.getViewport()[0]!;
			const focusHintCol = headerLine.indexOf("focus");
			expect(focusHintCol).toBeGreaterThan(0);
			terminal.sendInput(`\x1b[<0;${focusHintCol + 1};1M`);
			terminal.sendInput(`\x1b[<0;${focusHintCol + 1};1m`);
			expect(toggled).toHaveBeenCalledTimes(1);

			inspector.focused = true;
			tui.requestRender();
			await terminal.waitForRender();
			const backHintCol = terminal.getViewport()[0]!.indexOf("back");
			expect(backHintCol).toBeGreaterThan(0);
			terminal.sendInput(`\x1b[<0;${backHintCol + 1};1M`);
			terminal.sendInput(`\x1b[<0;${backHintCol + 1};1m`);
			expect(returned).toHaveBeenCalledTimes(1);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
});
