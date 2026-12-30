import { getInlineButtons, setKeybindings, TuiAltScreen, VirtualList } from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { FooterComponent, type FooterViewModel } from "../src/modes/interactive/components/footer.ts";
import { ImageAttachmentStrip } from "../src/modes/interactive/components/image-attachment-strip.ts";
import { ToolCallRow } from "../src/modes/interactive/components/tool-call-row.ts";
import { TranscriptViewerBar } from "../src/modes/interactive/components/transcript-viewer-bar.ts";
import { TurnSummaryComponent } from "../src/modes/interactive/components/turn-summary.ts";
import { WorkTabBar } from "../src/modes/interactive/components/work-tab-view.ts";
import { createUiNodeView } from "../src/modes/interactive/ui-node/registry.ts";

function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
	return `\x1b[<${button};${x + 1};${y + 1}${end}`;
}

function click(terminal: VirtualTerminal, x: number, y: number): void {
	terminal.sendInput(sgr(0, x, y, "M"));
	terminal.sendInput(sgr(0, x, y, "m"));
}

function footerModel(overrides: Partial<FooterViewModel> = {}): FooterViewModel {
	return {
		cwd: "/workspace/demo",
		gitBranch: "main",
		sessionName: null,
		model: { provider: "anthropic", id: "claude-sonnet-4", reasoning: true, contextWindow: 200_000 },
		thinkingLevel: "high",
		fastMode: true,
		availableProviderCount: 2,
		usingSubscription: false,
		autoCompact: true,
		contextWarningTokens: 0,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.01 },
		promptCache: undefined,
		statuses: new Map(),
		...overrides,
	};
}

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

describe("Slice 2 conversation chrome & transcript inline buttons", () => {
	it("TurnSummaryComponent toggles expand when clicked", () => {
		const toggle = vi.fn();
		const summary = new TurnSummaryComponent(
			{ durationMs: 2500, toolCalls: 3, failedToolCalls: 1, expandHint: true },
			toggle,
		);
		const buttons = getInlineButtons(summary.render(80));
		expect(buttons).toHaveLength(1);
		expect(buttons[0]!.y).toBe(1);
		buttons[0]!.onPress();
		expect(toggle).toHaveBeenCalledTimes(1);
	});

	it("ToolCallRow toggles expansion and forwards ActionBar intent clicks inside VirtualList", async () => {
		const sent: unknown[] = [];
		const requestRender = vi.fn();
		const row = new ToolCallRow("bash", { requestRender } as never, {
			intents: { send: (intent) => sent.push(intent) },
			onToggleExpand: () => {
				row.setExpanded(!row.isExpanded);
			},
		});
		row.update({
			state: "done",
			presentation: {
				title: "Run tests",
				summary: [{ type: "text", key: "s", text: "summary" }],
				body: [{ type: "text", key: "b", text: "EXPANDED_BODY" }],
				actions: [{ id: "open", label: "Open Job", intent: { type: "open_work", workId: "w-1" } as never }],
			},
		});

		const list = new VirtualList([{ key: "t1", component: row, live: true }]);
		const terminal = new VirtualTerminal(80, 10);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(list);
		tui.start();
		try {
			await terminal.waitForRender();
			const lines = terminal.getViewport();
			const actionRow = lines.findIndex((line) => line.includes("[ Open Job ]"));
			expect(actionRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[actionRow]!.indexOf("[ Open Job ]") + 2, actionRow);
			expect(sent).toEqual([{ type: "open_work", workId: "w-1" }]);

			const expandRow = lines.findIndex((line) => line.includes("to expand"));
			expect(expandRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[expandRow]!.indexOf("to expand") + 1, expandRow);
			await terminal.waitForRender();
			expect(row.isExpanded).toBe(true);
			expect(terminal.getViewport().join("\n")).toContain("EXPANDED_BODY");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("preserves inline buttons inside UiNode list views", () => {
		const sent: unknown[] = [];
		const view = createUiNodeView({ intents: { send: (intent) => sent.push(intent) } });
		view.update([
			{
				type: "list",
				key: "l1",
				items: [
					{
						type: "actions",
						key: "a1",
						actions: [{ id: "go", label: "Go", intent: { type: "open_work", workId: "w-9" } as never }],
					},
				],
			},
		]);
		const buttons = getInlineButtons(view.render(40));
		expect(buttons).toHaveLength(1);
		buttons[0]!.onPress();
		expect(sent).toEqual([{ type: "open_work", workId: "w-9" }]);
	});

	it("ImageAttachmentStrip opens lightbox at clicked chip or default on hint", () => {
		const inspected: Array<number | undefined> = [];
		const strip = new ImageAttachmentStrip({
			getAttachments: () => [
				{
					id: 1,
					marker: "[Image #1]",
					label: "a.png",
					mimeType: "image/png",
					sizeBytes: 1024,
				},
				{
					id: 2,
					marker: "[Image #2]",
					label: "b.png",
					mimeType: "image/png",
					sizeBytes: 2048,
				},
			],
			onInspect: (index) => inspected.push(index),
		});
		const frame = strip.render(100);
		const buttons = getInlineButtons(frame);
		expect(buttons.length).toBeGreaterThanOrEqual(3);
		buttons[1]!.onPress();
		buttons[2]!.onPress();
		expect(inspected).toEqual([1, undefined]);
	});

	it("FooterComponent triggers model, fast, and thinking actions on row 0 clicks", async () => {
		const events: string[] = [];
		const footer = new FooterComponent(() => footerModel(), undefined, {
			onSelectModel: () => events.push("model"),
			onToggleFast: () => events.push("fast"),
			onSelectThinking: () => events.push("thinking"),
		});
		const terminal = new VirtualTerminal(120, 3);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(footer);
		tui.start();
		try {
			await terminal.waitForRender();
			const row0 = terminal.getViewport()[0]!;
			expect(row0).toContain("claude-sonnet-4 ▾");
			expect(row0).toContain("high ▾");
			expect(row0).not.toContain("fast ▾");
			// Clicking on the disclosure caret itself activates the model/thinking pickers.
			click(terminal, row0.indexOf("claude-sonnet-4 ▾") + "claude-sonnet-4 ".length, 0);
			click(terminal, row0.indexOf("fast") + 1, 0);
			click(terminal, row0.indexOf("high ▾") + "high ".length, 0);
			expect(events).toEqual(["model", "fast", "thinking"]);
			// Narrow width drops decorative carets before dropping fast · high.
			const narrowLine = footer.render(11).lines[0]!;
			expect(narrowLine.replace(/\x1b\[[0-9;]*m/g, "")).toContain("fast · high");
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("WorkTabBar handles normal actions and cancel confirmation clicks", async () => {
		const events: string[] = [];
		const bar = new WorkTabBar({
			pill: () => ({ item: { kind: "subagent" } }) as never,
			following: () => true,
			cancelId: () => "work-1",
			onClose: () => events.push("close"),
			onCancel: (id) => events.push(`cancel:${id}`),
			onDetail: () => events.push("detail"),
			onToggleFollow: () => events.push("follow"),
			onNextTab: () => events.push("next"),
		});
		const terminal = new VirtualTerminal(120, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(bar);
		tui.start();
		try {
			await terminal.waitForRender();
			const row = terminal.getViewport()[0]!;
			click(terminal, row.indexOf("detail") + 1, 0);
			click(terminal, row.indexOf("pause") + 1, 0);
			click(terminal, row.indexOf("next tab") + 1, 0);
			click(terminal, row.indexOf("cancel") + 1, 0);
			await terminal.waitForRender();
			const confirmRow = terminal.getViewport()[0]!;
			expect(confirmRow).toContain("Cancel this work?");
			click(terminal, confirmRow.indexOf("confirm") + 1, 0);
			expect(events).toEqual(["detail", "follow", "next", "cancel:work-1"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("TranscriptViewerBar invokes clicked viewer actions", async () => {
		const events: string[] = [];
		const bar = new TranscriptViewerBar(new KeybindingsManager(), {
			close: () => events.push("close"),
			openSearch: () => events.push("search"),
			toggleToolOutput: () => events.push("tools"),
			toggleThinking: () => events.push("thinking"),
			toggleTurns: () => events.push("turns"),
		});
		const terminal = new VirtualTerminal(120, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(bar);
		tui.start();
		try {
			await terminal.waitForRender();
			const row = terminal.getViewport()[0]!;
			click(terminal, row.indexOf("close") + 1, 0);
			click(terminal, row.indexOf("find") + 1, 0);
			click(terminal, row.indexOf("tool output") + 1, 0);
			click(terminal, row.indexOf("thinking") + 1, 0);
			click(terminal, row.indexOf("turns") + 1, 0);
			expect(events).toEqual(["close", "search", "tools", "thinking", "turns"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
});
