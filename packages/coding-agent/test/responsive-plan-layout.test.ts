import type { AssistantMessage } from "@hansjm10/volt-ai";
import {
	type Component,
	concatRenderFrames,
	createRenderFrame,
	Image,
	type RenderFrame,
	ScrollView,
	setKeybindings,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../../tui/src/terminal-image.ts";
import { solidPngBase64 } from "../../tui/test/test-png.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { PlanningState, PlanState } from "../src/core/planning.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import { type TranscriptRowOptions, TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { PlanInspectorComponent } from "../src/modes/interactive/components/plan-inspector.ts";
import type { PlanDetailsAction } from "../src/modes/interactive/components/plan-status.ts";
import { ResponsivePlanLayoutComponent } from "../src/modes/interactive/components/responsive-plan-layout.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

class LinesComponent implements Component {
	lines: string[];
	images: RenderFrame["images"] = [];
	widths: number[] = [];

	constructor(lines: string[], images: RenderFrame["images"] = []) {
		this.lines = lines;
		this.images = images;
	}

	render(width: number): RenderFrame {
		this.widths.push(width);
		return createRenderFrame(this.lines, this.images);
	}

	invalidate(): void {}
}

/** Text wrapped at the render width, as a message is. */
class WrappedLines extends LinesComponent {
	private readonly text: string;

	constructor(text: string) {
		super([]);
		this.text = text;
	}

	override render(width: number): RenderFrame {
		const lines: string[] = [];
		for (let start = 0; start < this.text.length; start += width) lines.push(this.text.slice(start, start + width));
		return createRenderFrame(lines);
	}
}

class FullWidthFooter implements Component {
	render(width: number): RenderFrame {
		return createRenderFrame(["F".repeat(width)]);
	}

	invalidate(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function plan(phase: PlanState["phase"] = "active"): PlanState {
	const execution =
		phase === "active" || phase === "completed" || phase === "handed_off"
			? {
					id: "execution-1",
					approvedRevision: 2,
					strategy: "retain_context" as const,
					sourceSessionId: "source-session",
					targetSessionId: "target-session",
				}
			: undefined;
	return {
		id: "plan-1",
		revision: 2,
		phase,
		title: "Responsive Plan",
		summary: "Keep the conversation and canonical plan visible.",
		steps: [
			{ id: "step-1", text: "Finished work", status: "completed", note: "Verified" },
			{ id: "step-2", text: "Current work", status: "in_progress" },
			{ id: "step-3", text: "Remaining work", status: "pending" },
		],
		...(execution ? { execution } : {}),
	};
}

/** An executing plan of one-row steps, on step `running`. */
function longPlan(running = 1, stepCount = 30): PlanState {
	return {
		...plan("active"),
		steps: Array.from({ length: stepCount }, (_, index) => ({
			id: `step-${index + 1}`,
			text: `Long plan step ${index + 1}`,
			status:
				index + 1 < running
					? ("completed" as const)
					: index + 1 === running
						? ("in_progress" as const)
						: ("pending" as const),
		})),
	};
}

/** The transcript as one row under an empty header: the row is the last, so it stays live until it no longer fits. */
function createLayout(options: {
	columns: number;
	rows: number;
	planning?: PlanningState;
	transcript?: Component;
	transcriptOptions?: TranscriptRowOptions;
	header?: Component;
	above?: LinesComponent[];
	compact?: LinesComponent[];
	below?: LinesComponent[];
	fullscreenConversation?: Component;
	footer?: Component;
	actions?: PlanDetailsAction[];
	onSplitChange?: (split: boolean) => void;
	onFocusConversation?: () => void;
	onFocusPlan?: () => void;
}) {
	let rows = options.rows;
	const planning = options.planning ?? { mode: "build", plan: plan() };
	const transcript = options.transcript ?? new LinesComponent(["conversation"]);
	const transcriptRows = new TranscriptRows(options.header ?? new LinesComponent([]));
	transcriptRows.addChild(transcript, options.transcriptOptions);
	const inspector = new PlanInspectorComponent({
		planning,
		onAction: (action) => options.actions?.push(action),
		onReturnFocus: () => undefined,
		onToggleFocus: () => undefined,
		requestRender: () => undefined,
	});
	const splitChanges: boolean[] = [];
	const layout = new ResponsivePlanLayoutComponent({
		planning,
		transcript: transcriptRows,
		abovePlan: options.above ?? [],
		compactPlan: options.compact ?? [],
		belowPlan: options.below ?? [new LinesComponent(["editor"])],
		fullscreenConversation: options.fullscreenConversation ?? new LinesComponent(["FULLSCREEN_CONVERSATION"]),
		inspector,
		footer: options.footer ?? new FullWidthFooter(),
		getTerminalColumns: () => options.columns,
		getTerminalRows: () => rows,
		onSplitChange: (split) => {
			splitChanges.push(split);
			options.onSplitChange?.(split);
		},
		onFocusConversation: options.onFocusConversation,
		onFocusPlan: options.onFocusPlan,
	});
	return {
		layout,
		inspector,
		transcript,
		transcriptRows,
		splitChanges,
		setRows: (next: number) => {
			rows = next;
		},
	};
}

/** One main-screen frame: the lines that committed to scrollback during it, and the live lines. */
function renderFrame(layout: ResponsivePlanLayoutComponent, width: number): { committed: string[]; live: string[] } {
	const live = [...layout.render(width).lines];
	const committed = layout.takeCommitted(width).frames.flatMap((frame) => frame.lines);
	return { committed, live };
}

/** The plan panel's rows among a frame's `lines`: from the plan's badge to the row above `below`. */
function panelRows(lines: readonly string[], below = "editor"): string[] {
	const shown = lines.map(stripAnsi);
	const start = shown.findIndex((line) => line.startsWith(" ⠭⠭ PLAN"));
	return start === -1 ? [] : shown.slice(start, shown.indexOf(below));
}

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

describe("plan split", () => {
	const isSplit = (columns: number, rows: number, planning: PlanningState): boolean =>
		createLayout({ columns, rows, planning }).layout.isTerminalSplit();

	it("shows a plan in any phase from exactly 129 columns and 24 rows", () => {
		for (const phase of ["draft", "ready", "active", "completed", "handed_off"] as const) {
			const planning: PlanningState = {
				mode: phase === "draft" || phase === "ready" ? "plan" : "build",
				plan: plan(phase),
			};
			expect(isSplit(128, 24, planning)).toBe(false);
			expect(isSplit(129, 23, planning)).toBe(false);
			expect(isSplit(129, 24, planning)).toBe(true);
		}
	});

	it("shows nothing before there is a plan", () => {
		for (const mode of ["build", "plan"] as const) expect(isSplit(160, 30, { mode, plan: null })).toBe(false);
	});
});

describe("ResponsivePlanLayoutComponent", () => {
	it("retains compact flow below either breakpoint", () => {
		for (const [columns, rows] of [
			[128, 24],
			[129, 23],
		] as const) {
			const { layout } = createLayout({
				columns,
				rows,
				above: [new LinesComponent(["WORKING"]), new LinesComponent(["WIDGET_ABOVE"])],
				compact: [new LinesComponent(["COMPACT_PLAN_STATUS"]), new LinesComponent(["PLAN_DETAILS"])],
				below: [new LinesComponent(["EDITOR"]), new LinesComponent(["WIDGET_BELOW"])],
			});
			expect(layout.render(columns).lines.map(stripAnsi)).toEqual([
				"conversation",
				"WORKING",
				"WIDGET_ABOVE",
				"COMPACT_PLAN_STATUS",
				"PLAN_DETAILS",
				"EDITOR",
				"WIDGET_BELOW",
				"F".repeat(columns),
			]);
		}
	});

	it("shows the plan as a full-width panel between the controls above it and the editor", () => {
		const transcript = new LinesComponent(["conversation"]);
		const above = [new LinesComponent(["WORKING"]), new LinesComponent(["WIDGET_ABOVE"])];
		const below = [new LinesComponent(["EDITOR"]), new LinesComponent(["WIDGET_BELOW"])];
		const compact = new LinesComponent(["COMPACT_PLAN_STATUS"]);
		const { layout } = createLayout({ columns: 160, rows: 40, transcript, above, compact: [compact], below });
		const lines = layout.render(160).lines.map(stripAnsi);
		const panel = panelRows(lines, "EDITOR");
		expect(lines).toEqual([
			"conversation",
			"WORKING",
			"WIDGET_ABOVE",
			...panel,
			"EDITOR",
			"WIDGET_BELOW",
			"F".repeat(160),
		]);
		// The badge and the focus key stand at the two ends of the terminal's width, and the hint closes the panel.
		expect(panel[0]).toMatch(/^ ⠭⠭ PLAN · EXECUTING .* focus$/);
		expect(visibleWidth(panel[0] ?? "")).toBe(159);
		expect(panel.at(-1)).toMatch(/scroll.*page/);
		expect(lines.join("\n")).not.toContain("│");
		for (const component of [transcript, ...above, ...below])
			expect(new Set(component.widths)).toEqual(new Set([160]));
		expect(compact.widths).toEqual([]);
	});

	it("gives the panel a third of the rows, at most 12, and no more than a short plan needs", () => {
		for (const [rows, expected] of [
			[24, 8],
			[30, 10],
			[36, 12],
			[60, 12],
		] as const) {
			const { layout } = createLayout({ columns: 129, rows, planning: { mode: "build", plan: longPlan() } });
			expect(panelRows(layout.render(129).lines)).toHaveLength(expected);
		}

		const short = plan();
		delete short.summary;
		short.steps = [{ id: "only", text: "Only step", status: "in_progress" }];
		const { layout } = createLayout({ columns: 129, rows: 60, planning: { mode: "build", plan: short } });
		const panel = panelRows(layout.render(129).lines);
		// Header (3), a blank row, the title, a blank row, the heading, the step, and the hint.
		expect(panel).toHaveLength(9);
		expect(panel.at(-2)).toBe(" ⠊⠱ 1 Only step");
	});

	it("shows the running step on the panel's page in the smallest terminal that has the panel", () => {
		const { layout, inspector } = createLayout({
			columns: 129,
			rows: 24,
			planning: { mode: "build", plan: longPlan(1, 12) },
		});
		for (let running = 1; running <= 12; running++) {
			const planning: PlanningState = { mode: "build", plan: longPlan(running, 12) };
			inspector.setPlanning(planning);
			layout.setPlanning(planning);
			const panel = panelRows(layout.render(129).lines);
			expect(panel).toHaveLength(8);
			expect(panel[2]).toBe(` ⠊⠱ ${running} Long plan step ${running}`);
			expect(panel.slice(3, -1)).toContain(` ⠊⠱ ${`${running}`.padEnd(2)} Long plan step ${running}`);
		}
	});

	it("takes the panel's rows first when the controls grow, then cuts the controls from the top", () => {
		const rows = 36;
		const above = new LinesComponent([]);
		const { layout } = createLayout({
			columns: 129,
			rows,
			planning: { mode: "build", plan: longPlan() },
			above: [above],
		});
		for (const [controls, panel, cut] of [
			[22, 12, 0],
			[24, 10, 0],
			[32, 2, 0],
			[33, 1, 0],
			[34, 0, 0],
			[36, 0, 2],
			[60, 0, 26],
		] as const) {
			above.lines = Array.from({ length: controls }, (_, index) => `CONTROL_${index + 1}`);
			const lines = layout.render(129).lines.map(stripAnsi);
			expect(lines).toHaveLength(rows);
			expect(panelRows(lines)).toHaveLength(panel);
			expect(lines.filter((line) => line.startsWith("CONTROL_"))).toEqual(above.lines.slice(cut));
			expect(lines.slice(-2)).toEqual(["editor", "F".repeat(129)]);
		}
	});

	it("does not cut the controls of compact flow", () => {
		const above = new LinesComponent(Array.from({ length: 40 }, (_, index) => `CONTROL_${index + 1}`));
		const { layout } = createLayout({ columns: 128, rows: 24, above: [above] });
		const lines = layout.render(128).lines.map(stripAnsi);
		expect(lines.slice(-42)).toEqual([...above.lines, "editor", "F".repeat(128)]);
	});

	it("renders a transcript of 300k lines in the split and compact layouts", () => {
		// More lines than V8 accepts as call arguments, so a spread of the transcript frame throws (#1161).
		const count = 300_000;
		const transcript = new LinesComponent(Array.from({ length: count }, (_, index) => `message-${index + 1}`));
		for (const columns of [160, 100]) {
			const { layout } = createLayout({ columns, rows: 24, transcript });
			const { committed, live } = renderFrame(layout, columns);
			const shown = live.map(stripAnsi).join("\n");
			expect(live).toHaveLength(24);
			// One take writes at most the replay cap (3000 lines by default): the newest, just above the live rows.
			expect(committed).toHaveLength(3000);
			const newestCommitted = Number(stripAnsi(committed.at(-1) ?? "").replace("message-", ""));
			expect(shown).toMatch(new RegExp(`message-${newestCommitted + 1}(?!\\d)`));
			expect(shown).toContain(`message-${count}`);
		}
	});

	it("shows a working draft in the plan panel once the terminal can split", () => {
		const compactOnly = new LinesComponent(["COMPACT_WORKING_DRAFT"]);
		const planning: PlanningState = { mode: "plan", plan: plan("draft") };
		const { layout } = createLayout({ columns: 160, rows: 30, planning, compact: [compactOnly] });
		const rendered = layout.render(160).lines.map(stripAnsi).join("\n");
		expect(rendered).not.toContain("COMPACT_WORKING_DRAFT");
		expect(rendered).toContain("PLAN · DRAFT");
		expect(rendered).toContain("Responsive Plan");
		expect(rendered).toContain("revision 2");

		const research = createLayout({
			columns: 160,
			rows: 30,
			planning: { mode: "plan", plan: null },
			compact: [compactOnly],
		});
		expect(research.layout.render(160).lines.map(stripAnsi).join("\n")).toContain("COMPACT_WORKING_DRAFT");
	});

	it("pins controls and inspector while committing older conversation rows to scrollback", () => {
		const transcript = new LinesComponent(Array.from({ length: 40 }, (_, index) => `message-${index + 1}`));
		const editor = new LinesComponent(["EDITOR_TOP", "EDITOR_BOTTOM"]);
		const { layout } = createLayout({ columns: 160, rows: 24, transcript, below: [editor] });
		const { committed, live } = renderFrame(layout, 160);
		const viewport = live.map(stripAnsi);
		expect(viewport).toHaveLength(24);
		expect(committed.map(stripAnsi)).toContain("message-1");
		expect(viewport.join("\n")).toContain("message-40");
		expect(viewport.join("\n")).not.toContain("message-1\n");
		expect(viewport.join("\n")).toContain("EDITOR_BOTTOM");
		expect(viewport.join("\n")).toContain("⠭⠭ PLAN · EXECUTING");
		expect(panelRows(live, "EDITOR_TOP").slice(3, -1).join("\n")).toContain("⠊⠱ 2 Current work");
		expect(viewport.at(-1)).toBe("F".repeat(160));
		for (const line of [...committed, ...live]) expect(visibleWidth(line)).toBeLessThanOrEqual(160);
	});

	it("commits finished rows at once, above the plan panel as in compact flow", () => {
		for (const columns of [160, 100]) {
			const { layout, transcriptRows } = createLayout({
				columns,
				rows: 24,
				header: new LinesComponent(["HEADER"]),
				transcript: new LinesComponent(["PROMPT"]),
			});
			transcriptRows.addChild(new LinesComponent(["TOOL_CALL", "TOOL_OUTPUT"]));
			transcriptRows.addChild(new LinesComponent(["REPLY"]));
			const { committed, live } = renderFrame(layout, columns);
			expect(committed).toEqual(["HEADER", "PROMPT", "TOOL_CALL", "TOOL_OUTPUT"]);
			const panel = panelRows(live);
			expect(panel).toHaveLength(columns === 160 ? 8 : 0);
			expect(live.map(stripAnsi)).toEqual(["REPLY", ...panel, "editor", "F".repeat(columns)]);
		}
	});

	it("uses native fullscreen layout, plan scrolling, and compact resize fallback", async () => {
		const readyPlan = plan("ready");
		readyPlan.steps = Array.from({ length: 40 }, (_, index) => ({
			id: `step-${index + 1}`,
			text: `Fullscreen plan step ${index + 1}`,
			status: index < 4 ? ("completed" as const) : index === 4 ? ("in_progress" as const) : ("pending" as const),
		}));
		const planning: PlanningState = { mode: "plan", plan: readyPlan };
		const terminal = new VirtualTerminal(160, 30);
		const { layout, inspector, splitChanges } = createLayout({
			columns: 160,
			rows: 30,
			planning,
			fullscreenConversation: new LinesComponent(["FULLSCREEN_CONVERSATION"]),
		});
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(layout);
		tui.setLayoutRoot(layout.getFullscreenLayout());
		inspector.setFullscreenActive(true);
		tui.setFocus(inspector);
		tui.start();
		try {
			await terminal.waitForRender();
			const before = terminal.getViewport().map(stripAnsi).join("\n");
			expect(before).toContain("FULLSCREEN_CONVERSATION");
			expect(before).toContain("Responsive Plan");
			expect(before).toContain("rows 1–");
			expect(before).toContain("Execute Plan");
			expect(before).toContain("│");
			expect(terminal.getViewport().at(-1)).toBe("F".repeat(160));

			terminal.sendInput("\x1b[6~");
			await terminal.waitForRender();
			const scrolled = terminal.getViewport().map(stripAnsi).join("\n");
			expect(scrolled).not.toContain("rows 1–");
			expect(scrolled).toContain("Fullscreen plan step 35");

			terminal.resize(128, 30);
			await terminal.waitForRender();
			const compact = terminal.getViewport().map(stripAnsi).join("\n");
			expect(compact).toContain("FULLSCREEN_CONVERSATION");
			expect(compact).not.toContain("Responsive Plan");
			expect(terminal.getViewport().at(-1)).toBe("F".repeat(128));
			expect(splitChanges).toEqual([false]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("moves the fullscreen pane only for the user, and the panel follows again after it", async () => {
		const terminal = new VirtualTerminal(160, 30);
		const { layout, inspector } = createLayout({
			columns: 160,
			rows: 30,
			planning: { mode: "build", plan: longPlan() },
		});
		const run = (step: number): void => {
			const planning: PlanningState = { mode: "build", plan: longPlan(step) };
			inspector.setPlanning(planning);
			layout.setPlanning(planning);
		};
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		const screen = async (): Promise<string> => {
			tui.requestRender();
			await terminal.waitForRender();
			return terminal.getViewport().map(stripAnsi).join("\n");
		};
		const position = async (): Promise<string | undefined> => /rows \d+–\d+\/\d+/.exec(await screen())?.[0];
		tui.addChild(layout);
		tui.setLayoutRoot(layout.getFullscreenLayout());
		inspector.setFullscreenActive(true);
		tui.start();
		try {
			await terminal.waitForRender();
			const top = await position();
			expect(top).toMatch(/^rows 1–/);
			for (const step of [2, 29, 30]) {
				run(step);
				expect(await screen()).toContain(`⠊⠱ ${step} Long plan step ${step}`);
				expect(await position()).toBe(top);
			}

			run(2);
			tui.setFocus(inspector);
			terminal.sendInput("\x1b[6~");
			const scrolled = await position();
			expect(scrolled).not.toBe(top);
			tui.setFocus(null);
			run(3);
			expect(await position()).toBe(scrolled);
			tui.setFocus(inspector);
			terminal.sendInput("\x1b[A");
			expect(await position()).not.toBe(scrolled);
			tui.setFocus(null);
		} finally {
			tui.stop({ preserveScreen: true });
		}

		// Back in regular mode while the step the user scrolled away from still runs.
		inspector.setFullscreenActive(false);
		expect(panelRows(layout.render(160).lines).slice(3, -1)).toContain(" ⠊⠱ 3  Long plan step 3");
	});

	it("keeps the selected plan pane searchable while the search overlay owns focus", async () => {
		const columns = 160;
		const rows = 30;
		const planning: PlanningState = { mode: "build", plan: plan("active") };
		const conversation = new ScrollView(new LinesComponent(["CONVERSATION ONLY"]));
		const terminal = new VirtualTerminal(columns, rows);
		const { layout, inspector } = createLayout({
			columns,
			rows,
			planning,
			fullscreenConversation: conversation,
		});
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(layout);
		tui.setLayoutRoot(layout.getFullscreenLayout());
		inspector.setFullscreenActive(true);
		inspector.setSelected(true);
		tui.setFocus(inspector);
		tui.start();
		try {
			await terminal.waitForRender();
			expect(inspector.focused).toBe(true);

			terminal.sendInput("\x1b[102;6u");
			terminal.sendInput("Current work");
			await terminal.waitForRender();

			expect(inspector.focused).toBe(false);
			expect(terminal.getViewport().some((line) => line.includes("Find transcript") && line.includes("1/1"))).toBe(
				true,
			);

			terminal.sendInput("\x1b");
			await terminal.waitForRender();
			expect(inspector.focused).toBe(true);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("keeps the fullscreen conversation dock aligned with the inspector footer", async () => {
		const columns = 191;
		const rows = 40;
		const planning: PlanningState = { mode: "plan", plan: plan("ready") };
		const compactStatus = new LinesComponent(["COMPACT_STATUS_TOP", "COMPACT_STATUS_BOTTOM"]);
		const editor = new LinesComponent(["EDITOR_TOP", "EDITOR_BOTTOM"]);
		const conversationBody = new LinesComponent(["FULLSCREEN_CONVERSATION"]);
		const terminal = new VirtualTerminal(columns, rows);
		let layout: ResponsivePlanLayoutComponent;
		const conversationDock = new VStack([
			{
				component: compactStatus,
				shrink: 2,
				minSize: 0,
				visible: () => !layout.isTerminalSplit(),
			},
			{ component: editor, shrink: 1, minSize: 1 },
		]);
		const fullscreenConversation = new VStack([
			{ component: conversationBody, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: conversationDock, shrink: 1, minSize: 0 },
		]);
		({ layout } = createLayout({
			columns,
			rows,
			planning,
			fullscreenConversation,
		}));
		const tui = new TuiAltScreen(terminal, false, "/tmp", { mouse: false });
		tui.addChild(layout);
		tui.setLayoutRoot(layout.getFullscreenLayout());
		tui.start();
		try {
			await terminal.waitForRender();
			const viewport = terminal.getViewport().map(stripAnsi);
			const editorBottomRow = viewport.findIndex((line) => line.includes("EDITOR_BOTTOM"));
			const inspectorFooterRow = viewport.findIndex((line) => line.includes("scroll") && line.includes("page"));
			const appFooterRow = viewport.findIndex((line) => line === "F".repeat(columns));
			expect(viewport.join("\n")).not.toContain("COMPACT_STATUS");
			expect(editorBottomRow).toBe(inspectorFooterRow);
			expect(inspectorFooterRow).toBe(appFooterRow - 1);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("keeps fullscreen's divider quiet and lights it in the plan's color while the pane holds attention", () => {
		// The panes' stack closes the glyph's color with a reset of its own.
		const quiet = `${theme.getFgAnsi("borderMuted")}│`;
		const lit = `${theme.getFgAnsi("planMode")}│`;
		const { layout, inspector } = createLayout({ columns: 160, rows: 24 });
		const output = () => layout.getFullscreenLayout().render(160).lines.join("\n");
		expect(output()).toContain(quiet);
		expect(output()).not.toContain(lit);

		inspector.focused = true;
		expect(output()).toContain(lit);
		expect(output()).not.toContain(quiet);

		// A search overlay may hold focus while the pane stays selected.
		inspector.focused = false;
		inspector.setSelected(true);
		expect(output()).toContain(lit);
		inspector.setSelected(false);
		expect(output()).toContain(quiet);
	});

	it("commits each transcript line to scrollback once, in order, as it scrolls out of the viewport", () => {
		const lines: string[] = [];
		const transcript = new LinesComponent(lines);
		const editor = new LinesComponent(["EDITOR_TOP", "EDITOR_BOTTOM"]);
		const rows = 24;
		const { layout } = createLayout({ columns: 160, rows, transcript, below: [editor] });

		const scrollback: string[] = [];
		let live: string[] = [];
		for (let index = 1; index <= 60; index++) {
			lines.push(`message-${index}`);
			const frame = renderFrame(layout, 160);
			scrollback.push(...frame.committed);
			live = frame.live;
			expect(live.length).toBeLessThanOrEqual(rows);
		}
		expect(scrollback.length).toBeGreaterThan(0);
		expect(scrollback).toEqual(lines.slice(0, scrollback.length));
		expect(live.map(stripAnsi).join("\n")).toContain(`message-${scrollback.length + 1}`);
		expect(live.map(stripAnsi).join("\n")).toContain("message-60");
	});

	it("preserves committed history when the working loader disappears", async () => {
		const columns = 160;
		const rows = 24;
		const transcript = new LinesComponent(Array.from({ length: 40 }, (_, index) => `message-${index + 1}`));
		const workingLoader = new LinesComponent(["WORKING"]);
		const editor = new LinesComponent(["EDITOR"]);
		const { layout } = createLayout({
			columns,
			rows,
			transcript,
			above: [workingLoader],
			below: [editor],
		});
		const terminal = new LoggingVirtualTerminal(columns, rows);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			await terminal.waitForRender();
			const initialFullRedraws = tui.fullRedraws;
			terminal.clearWrites();

			workingLoader.lines = [];
			tui.requestRender();
			await terminal.waitForRender();

			const scrollback = terminal.getScrollBuffer().map(stripAnsi);
			expect(tui.fullRedraws).toBe(initialFullRedraws);
			expect(terminal.getWrites()).not.toContain("\x1b[3J");
			expect(scrollback).toContain("SHELL_SENTINEL");
			for (let index = 1; index <= 40; index++) {
				expect(
					scrollback.filter((line) => line.startsWith(`message-${index} `) || line === `message-${index}`),
				).toHaveLength(1);
			}
		} finally {
			tui.stop();
		}
	});

	it("preserves committed history when visible transcript rows contract", async () => {
		const columns = 160;
		const rows = 24;
		const transcript = new LinesComponent(Array.from({ length: 90 }, (_, index) => `message-${index + 1}`));
		const editor = new LinesComponent(["EDITOR"]);
		const { layout } = createLayout({ columns, rows, transcript, below: [editor] });
		const terminal = new LoggingVirtualTerminal(columns, rows);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			await terminal.waitForRender();
			const initialFullRedraws = tui.fullRedraws;
			terminal.clearWrites();

			transcript.lines.splice(80, 5);
			tui.requestRender();
			await terminal.waitForRender();

			expect(tui.fullRedraws).toBe(initialFullRedraws);
			expect(terminal.getWrites()).not.toContain("\x1b[3J");
			expect(terminal.getScrollBuffer().join("\n")).toContain("SHELL_SENTINEL");
			expect(terminal.getScrollBuffer().map(stripAnsi).join("\n")).toContain("message-1");
			expect(terminal.getViewport().map(stripAnsi).join("\n")).toContain("message-90");
		} finally {
			tui.stop();
		}
	});

	it("leaves scrollback as written when rows already committed change", async () => {
		const columns = 160;
		const rows = 24;
		const transcript = new LinesComponent(Array.from({ length: 90 }, (_, index) => `message-${index + 1}`));
		const editor = new LinesComponent(["EDITOR"]);
		const terminal = new LoggingVirtualTerminal(columns, rows);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		const { layout } = createLayout({ columns, rows, transcript, below: [editor] });
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			await terminal.waitForRender();
			const initialFullRedraws = tui.fullRedraws;
			terminal.clearWrites();

			transcript.lines.splice(10, 10);
			tui.requestRender();
			await terminal.waitForRender();

			expect(tui.fullRedraws).toBe(initialFullRedraws);
			expect(terminal.getWrites()).not.toContain("\x1b[2J");
			expect(terminal.getWrites()).not.toContain("\x1b[3J");
			expect(terminal.getScrollBuffer().map(stripAnsi).join("\n")).toContain("message-11");
			expect(terminal.getViewport().map(stripAnsi).join("\n")).toContain("message-90");
		} finally {
			tui.stop();
		}
	});

	it("keeps streamed lines that move end markers in scrollback", async () => {
		const columns = 160;
		const rows = 24;
		const endMarker = "\x1b]133;D\x07";
		const transcript = new LinesComponent([`assistant chunk${endMarker}`]);
		const controls = new LinesComponent(Array.from({ length: rows - 1 }, (_, index) => `CONTROL_${index + 1}`));
		const terminal = new LoggingVirtualTerminal(columns, rows);
		const tui = new TuiMainScreen(terminal);
		const { layout } = createLayout({ columns, rows, transcript, below: [controls] });
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			await terminal.waitForRender();
			const initialFullRedraws = tui.fullRedraws;
			terminal.clearWrites();

			transcript.lines = ["assistant chunk", "continued", `ended${endMarker}`];
			tui.requestRender();
			await terminal.waitForRender();

			// Ten rows come free, and the panel takes 8 of them.
			controls.lines = controls.lines.slice(10);
			tui.requestRender();
			await terminal.waitForRender();

			expect(tui.fullRedraws).toBe(initialFullRedraws);
			const streamed = terminal.getScrollBuffer().filter((line) => /^(assistant chunk|continued|ended)/.test(line));
			expect(streamed.map((line) => line.trimEnd())).toEqual(["assistant chunk", "continued", "ended"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps all of a streaming message under the plan panel when the controls leave it one row or none", async () => {
		const columns = 129;
		const rows = 24;
		const words = Array.from({ length: 200 }, (_, index) => `word-${index + 1}`).join(" ");
		const code = Array.from({ length: 30 }, (_, index) => `code ${index + 1}`).join("\n");
		const text = `${words}\n\n\`\`\`\n${code}\n\`\`\`\n\n| a |\n| - |\n| wide |\n| wider cell |\n\n${words}`;
		const message = (length: number): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text: text.slice(0, length) }],
			api: "test-api",
			provider: "test-provider",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 0,
		});
		const plain = (lines: readonly string[]): string[] => lines.map((line) => stripAnsi(line).trimEnd());
		const streaming = new AssistantMessageComponent();
		let ended = false;
		const above = new LinesComponent([]);
		const { layout } = createLayout({
			columns,
			rows,
			planning: { mode: "build", plan: longPlan() },
			transcript: streaming,
			transcriptOptions: { final: () => ended, settled: (width) => streaming.settledLines(width) },
			above: [above],
		});
		const terminal = new VirtualTerminal(columns, rows);
		const tui = new TuiMainScreen(terminal);
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			// The panel keeps its 8 rows: beside it, the editor, and the footer, the transcript has 14, 1, or 0.
			const controls = [0, 13, 14, 14, 13, 0];
			for (let step = 0, length = 0; !ended; step++) {
				length += 40;
				ended = length >= text.length;
				streaming.updateContent(message(length));
				above.lines = Array.from({ length: ended ? 0 : controls[step % controls.length]! }, () => "CONTROL");
				const shown = layout.render(columns).lines;
				expect(shown.length).toBeLessThanOrEqual(rows);
				expect(panelRows(shown)).toHaveLength(8);
				tui.requestRender();
				await terminal.waitForRender();
			}
			const buffer = plain(terminal.getScrollBuffer());
			const panel = buffer.findIndex((line) => line.startsWith(" ⠭⠭ PLAN"));
			const fresh = new AssistantMessageComponent(message(text.length)).render(columns).lines;
			expect(buffer.slice(0, panel)).toEqual(plain(fresh));
		} finally {
			tui.stop();
		}
	});

	it("shows a partly committed row whole again when it shrinks within its committed lines", async () => {
		const columns = 160;
		const rows = 24;
		const transcript = new LinesComponent(Array.from({ length: 40 }, (_, index) => `message-${index + 1}`));
		const editor = new LinesComponent(["EDITOR"]);
		const terminal = new LoggingVirtualTerminal(columns, rows);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		const { layout } = createLayout({ columns, rows, transcript, below: [editor] });
		tui.setScrollback(layout);
		tui.addChild(layout);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.clearWrites();

			transcript.lines = Array.from({ length: 5 }, (_, index) => `collapsed-message-${index + 1}`);
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			for (const line of transcript.lines) expect(viewport).toContain(line);
			expect(terminal.getWrites()).not.toContain("\x1b[3J");
			expect(terminal.getScrollBuffer().join("\n")).toContain("SHELL_SENTINEL");
		} finally {
			tui.stop();
		}
	});

	it("renders extensions and a custom footer at full width", () => {
		const header = new LinesComponent(["EXTENSION_HEADER"]);
		const widget = new LinesComponent(["EXTENSION_WIDGET"]);
		const editor = new LinesComponent(["EXTENSION_EDITOR"]);
		const footer = new LinesComponent(["EXTENSION_FOOTER"]);
		const planning: PlanningState = { mode: "plan", plan: plan("ready") };
		const inspector = new PlanInspectorComponent({
			planning,
			onAction: () => undefined,
			onReturnFocus: () => undefined,
			onToggleFocus: () => undefined,
			requestRender: () => undefined,
		});
		const layout = new ResponsivePlanLayoutComponent({
			planning,
			transcript: new TranscriptRows(header),
			abovePlan: [widget],
			compactPlan: [],
			belowPlan: [editor],
			fullscreenConversation: new LinesComponent(["FULLSCREEN_CONVERSATION"]),
			inspector,
			footer,
			getTerminalColumns: () => 129,
			getTerminalRows: () => 24,
			onSplitChange: () => undefined,
		});
		const rendered = layout.render(129).lines.map(stripAnsi).join("\n");
		expect(rendered).toContain("EXTENSION_HEADER");
		expect(rendered).toContain("EXTENSION_WIDGET");
		expect(rendered).toContain("EXTENSION_EDITOR");
		expect(rendered).toContain("EXTENSION_FOOTER");
		expect(header.widths).toEqual([129]);
		expect(widget.widths).toEqual([129]);
		expect(editor.widths).toEqual([129]);
		expect(footer.widths).toEqual([129]);
	});

	it("preserves Kitty image placement and reserved rows", () => {
		const image = "\x1b_Ga=T,f=100,q=2,C=1,c=2,r=3,i=42;AAAA\x1b\\";
		const transcript = new LinesComponent(
			["before", "", "", "", "after"],
			[
				{
					top: 1,
					left: 0,
					columns: 2,
					rows: 3,
					protocol: "kitty",
					imageId: 42,
					hiddenTopRows: 0,
					contentKey: "kitty-42",
					renderSequence: () => image,
				},
			],
		);
		const { layout } = createLayout({ columns: 129, rows: 24, transcript });
		const rendered = layout.render(129);
		const placement = rendered.images.find((entry) => entry.imageId === 42);
		expect(placement).toBeDefined();
		expect(placement?.rows).toBe(3);
		expect(placement?.renderSequence(0, 3)).toBe(image);
		const imageIndex = placement!.top;
		expect(rendered.lines[imageIndex]).toBe("");
		expect(rendered.lines[imageIndex + 1]).toBe("");
		expect(rendered.lines[imageIndex + 2]).toBe("");
		expect(stripAnsi(rendered.lines[imageIndex + 3] ?? "")).toContain("after");
	});

	it("preserves multi-row iTerm protocol rows in the viewport and committed scrollback", () => {
		const image = `\x1b]1337;File=inline=1;width=60;height=auto:${"iVBORw0KGgoAAAANSUhEUg".repeat(8)}\x07`;
		const transcript = new LinesComponent(
			["before", "", "", "", "after"],
			[
				{
					top: 1,
					left: 0,
					columns: 60,
					rows: 3,
					protocol: "iterm2",
					hiddenTopRows: 0,
					contentKey: "iterm2-test",
					renderSequence: () => image,
				},
			],
		);
		const { layout } = createLayout({ columns: 129, rows: 24, transcript });

		const visible = layout.render(129);
		expect(visible.images.find((entry) => entry.protocol === "iterm2")?.renderSequence(0, 3)).toBe(image);

		transcript.lines.push(...Array.from({ length: 30 }, (_, index) => `later-${index + 1}`));
		layout.render(129);
		const committedFrames = layout.takeCommitted(129).frames;
		expect(
			committedFrames
				.flatMap((frame) => frame.images)
				.find((entry) => entry.protocol === "iterm2")
				?.renderSequence(0, 3),
		).toBe(image);
	});

	it("offers a ready plan's actions in the panel at the smallest size that shows it", () => {
		const actions: PlanDetailsAction[] = [];
		const { layout, inspector } = createLayout({
			columns: 129,
			rows: 24,
			planning: { mode: "plan", plan: plan("ready") },
			actions,
		});
		inspector.focused = true;
		expect(panelRows(layout.render(129).lines).join("\n")).toContain("[ Execute Plan ]");
		inspector.handleInput("\r");
		expect(actions).toEqual(["retain_context"]);
	});

	it("keeps the inspector present through streaming-like transcript and plan updates", () => {
		const transcript = new LinesComponent(["assistant chunk 1"]);
		const planning: PlanningState = { mode: "build", plan: plan("active") };
		const { layout, inspector } = createLayout({ columns: 160, rows: 24, planning, transcript });
		const render = (): string => layout.render(160).lines.map(stripAnsi).join("\n");
		expect(render()).toContain("⠊⠱ 2 Current work");
		inspector.handleInput("\x1b[6~");
		transcript.lines.push("assistant chunk 2");
		const updated = plan("active");
		updated.steps[1] = { ...updated.steps[1]!, status: "completed", note: "Stream-safe update" };
		updated.steps[2] = { ...updated.steps[2]!, status: "in_progress" };
		const nextPlanning = { mode: "build" as const, plan: updated };
		inspector.setPlanning(nextPlanning);
		layout.setPlanning(nextPlanning);
		const output = render();
		expect(output).toContain("assistant chunk 2");
		expect(output).toContain("Stream-safe update");
		expect(output).toContain("⠊⠱ 3 Remaining work");
	});

	it("does not replay a partial iTerm2 block during a row-triggered viewport reset", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
			setCellDimensions({ widthPx: 10, heightPx: 10 });
			try {
				const columns = 129;
				const image = new Image(
					solidPngBase64(20, 30),
					"image/png",
					{ fallbackColor: (value) => value },
					{ maxWidthCells: 2, maxHeightCells: 3 },
				);
				// These counts put the image at the top of the screen at 24 rows, where the viewport top cuts it at 23.
				const compactPlan = new LinesComponent(
					Array.from({ length: 9 }, (_, index) => `COMPACT_PLAN_${index + 1}`),
				);
				const transcriptFrame = concatRenderFrames([
					createRenderFrame(["before-image"]),
					image.render(columns),
					createRenderFrame(Array.from({ length: 11 }, (_, index) => `later-${index + 1}`)),
				]);
				const transcript = new LinesComponent([...transcriptFrame.lines], transcriptFrame.images);
				const terminal = new LoggingVirtualTerminal(columns, 24);
				terminal.write("SHELL_SENTINEL\r\n");
				const tui = new TuiMainScreen(terminal);
				const { layout, setRows } = createLayout({
					columns,
					rows: 24,
					transcript,
					compact: [compactPlan],
					onSplitChange: () => tui.resetViewportOnNextRender(),
				});
				tui.setScrollback(layout);
				tui.addChild(layout);
				tui.start();
				try {
					await terminal.waitForRender();
					expect(terminal.getWrites()).toContain("\x1b]1337;File=");
					// The image is still on the screen: it holds the three rows above this line.
					expect(terminal.getViewport()[3]).toBe("later-1");
					terminal.clearWrites();

					setRows(23);
					terminal.resize(columns, 23);
					await terminal.waitForRender();

					const writes = terminal.getWrites();
					expect(writes).not.toContain("\x1b[3J");
					expect(writes).not.toContain("\x1b]1337;File=");
					expect(terminal.getViewport().map(stripAnsi).join("\n")).toContain("later-11");
					expect(terminal.getScrollBuffer().join("\n")).toContain("SHELL_SENTINEL");
				} finally {
					tui.stop();
				}
			} finally {
				resetCapabilitiesCache();
				setCellDimensions({ widthPx: 9, heightPx: 18 });
			}
		});
	});

	it("preserves Termux scrollback when a row resize crosses the split breakpoint", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const columns = 129;
			const transcript = new LinesComponent(Array.from({ length: 40 }, (_, index) => `message-${index + 1}`));
			const compactStatus = new LinesComponent(["COMPACT_PLAN_STATUS"]);
			const editor = new LinesComponent(["EDITOR"]);
			const terminal = new LoggingVirtualTerminal(columns, 24);
			terminal.write("SHELL_SENTINEL\r\n");
			const tui = new TuiMainScreen(terminal);
			const { layout, setRows } = createLayout({
				columns,
				rows: 24,
				transcript,
				compact: [compactStatus],
				below: [editor],
				onSplitChange: () => tui.resetViewportOnNextRender(),
			});
			tui.setScrollback(layout);
			tui.addChild(layout);
			tui.start();
			try {
				await terminal.waitForRender();
				expect(terminal.getViewport().map(stripAnsi).join("\n")).not.toContain("COMPACT_PLAN_STATUS");
				terminal.clearWrites();

				setRows(23);
				terminal.resize(columns, 23);
				await terminal.waitForRender();

				const writes = terminal.getWrites();
				const viewport = terminal.getViewport().map(stripAnsi).join("\n");
				expect(writes).not.toContain("\x1b[3J");
				expect(viewport).toContain("COMPACT_PLAN_STATUS");
				expect(viewport).toContain("message-40");
				expect(terminal.getScrollBuffer().map(stripAnsi).join("\n")).toContain("SHELL_SENTINEL");
			} finally {
				tui.stop();
			}
		});
	});

	it("reports a split change for a row-only layout transition", () => {
		const { layout, setRows, splitChanges } = createLayout({ columns: 129, rows: 24 });
		layout.render(129).lines;
		setRows(23);
		layout.render(129).lines;
		setRows(24);
		layout.render(129).lines;
		expect(splitChanges).toEqual([false, true]);
	});

	it("reports a split change for a width-triggered layout transition", () => {
		const { layout, splitChanges } = createLayout({ columns: 129, rows: 24 });
		layout.render(129).lines;
		layout.render(128).lines;
		layout.render(129).lines;
		expect(splitChanges).toEqual([false, true]);
	});

	it("reports a split change for a state-only layout transition", () => {
		// Research gives way to the first draft's panel, which leaves when the plan does.
		const compactPlanning: PlanningState = { mode: "plan", plan: null };
		const { layout, inspector, splitChanges } = createLayout({
			columns: 160,
			rows: 24,
			planning: compactPlanning,
		});
		layout.render(160).lines;
		const splitPlanning: PlanningState = { mode: "plan", plan: plan("draft") };
		layout.setPlanning(splitPlanning);
		inspector.setPlanning(splitPlanning);
		layout.render(160).lines;
		layout.setPlanning(compactPlanning);
		inspector.setPlanning(compactPlanning);
		layout.render(160).lines;
		expect(splitChanges).toEqual([true, false]);
	});

	it("keeps scrollback when the panel opens and closes under a tall row partly committed", () => {
		const compactPlanning: PlanningState = { mode: "plan", plan: null };
		const splitPlanning: PlanningState = { mode: "plan", plan: plan("draft") };
		const text = Array.from({ length: 6000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
		const { layout, inspector } = createLayout({
			columns: 160,
			rows: 24,
			planning: compactPlanning,
			transcript: new WrappedLines(text),
		});
		const scrollback: string[] = [];
		const frame = (): { text: string; transcriptRows: number; replay: boolean } => {
			const live = layout.render(160).lines.map(stripAnsi);
			const commit = layout.takeCommitted(160);
			scrollback.push(...commit.frames.flatMap((committed) => committed.lines));
			const shown = live.slice(0, live.indexOf("editor") - panelRows(live).length);
			return { text: [...scrollback, ...shown].join(""), transcriptRows: shown.length, replay: commit.replay };
		};
		expect(frame()).toEqual({ text, transcriptRows: 22, replay: false });

		// The panel's 8 rows come from the row above it, whose lines commit where they were cut.
		layout.setPlanning(splitPlanning);
		inspector.setPlanning(splitPlanning);
		expect(frame()).toEqual({ text, transcriptRows: 14, replay: false });

		layout.setPlanning(compactPlanning);
		inspector.setPlanning(compactPlanning);
		expect(frame()).toEqual({ text, transcriptRows: 14, replay: false });
	});

	it("focuses conversation or plan pane on passive left-click while keeping action buttons clickable", async () => {
		const events: string[] = [];
		const actions: PlanDetailsAction[] = [];
		let planFocused = false;
		const { layout, inspector } = createLayout({
			columns: 140,
			rows: 24,
			planning: { mode: "plan", plan: plan("ready") },
			actions,
			onFocusConversation: () => {
				if (planFocused) {
					planFocused = false;
					inspector.focused = false;
					events.push("focus-conversation");
				}
			},
			onFocusPlan: () => {
				if (!planFocused) {
					planFocused = true;
					inspector.focused = true;
					events.push("focus-plan");
				}
			},
		});
		inspector.setFullscreenActive(true);
		const terminal = new VirtualTerminal(140, 24);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(layout.getFullscreenLayout());
		tui.start();
		try {
			await terminal.waitForRender();
			const viewport = terminal.getViewport();
			const actionRow = viewport.findIndex((line) => line.includes("Execute Plan"));
			expect(actionRow).toBeGreaterThan(0);
			const execCol = viewport[actionRow]!.indexOf("Execute Plan");
			expect(execCol).toBeGreaterThan(80);

			// Clicking Execute Plan in unfocused plan pane focuses the pane AND invokes the action.
			terminal.sendInput(`\x1b[<0;${execCol + 2};${actionRow + 1}M`);
			terminal.sendInput(`\x1b[<0;${execCol + 2};${actionRow + 1}m`);
			expect(events).toEqual(["focus-plan"]);
			expect(actions).toEqual(["retain_context"]);

			// Clicking the conversation pane returns focus to conversation.
			terminal.sendInput(`\x1b[<0;5;2M`);
			terminal.sendInput(`\x1b[<0;5;2m`);
			expect(events).toEqual(["focus-plan", "focus-conversation"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
});
