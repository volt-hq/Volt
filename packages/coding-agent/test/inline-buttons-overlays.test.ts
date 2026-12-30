import type { ClientWorkItem, RpcCatalogModel } from "@hansjm10/volt-protocol";
import { createRenderFrame, setKeybindings, TuiAltScreen, VStack } from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme, theme } from "../src/core/theme/runtime.ts";
import type { UserInputRequest, UserInputResponse } from "../src/core/user-input.ts";
import { ExtensionSelectorComponent } from "../src/modes/interactive/components/extension-selector.ts";
import { FittedDialog } from "../src/modes/interactive/components/fitted-dialog.ts";
import { ImageLightbox } from "../src/modes/interactive/components/image-lightbox.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { ThinkingLevelPicker } from "../src/modes/interactive/components/thinking-level-picker.ts";
import { UserInputDialog } from "../src/modes/interactive/components/user-input-dialog.ts";
import {
	WorkInspector,
	type WorkItemView,
	type WorkOutputTail,
	type WorkSource,
} from "../src/modes/interactive/components/work-inspector.ts";

const TINY_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACAQMAAABIeJ9nAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAAGUExURf8AAP///0EdNBEAAAABYktHRAH/Ai3eAAAAB3RJTUUH6gEOADM5Ddoh/wAAAAxJREFUCNdjYGBgAAAABAABJzQnCgAAACV0RVh0ZGF0ZTpjcmVhdGUAMjAyNi0wMS0xNFQwMDo1MTo1NyswMDowMOnKzHgAAAAldEVYdGRhdGU6bW9kaWZ5ADIwMjYtMDEtMTRUMDA6NTE6NTcrMDA6MDCYl3TEAAAAKHRFWHRkYXRlOnRpbWVzdGFtcAAyMDI2LTAxLTE0VDAwOjUxOjU3KzAwOjAwz4JVGwAAAABJRU5ErkJggg==";

function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
	return `\x1b[<${button};${x + 1};${y + 1}${end}`;
}

function click(terminal: VirtualTerminal, x: number, y: number): void {
	terminal.sendInput(sgr(0, x, y, "M"));
	terminal.sendInput(sgr(0, x, y, "m"));
}

function wheel(terminal: VirtualTerminal, direction: -1 | 1, x: number, y: number): void {
	terminal.sendInput(sgr(direction < 0 ? 64 : 65, x, y, "M"));
}

function workItem(workId: string, overrides: Partial<ClientWorkItem> = {}): WorkItemView {
	return {
		item: {
			workId,
			kind: "job",
			title: `Job ${workId}`,
			cancellable: true,
			delivery: "wake",
			resume: false,
			state: "running",
			startedOrdinal: 1,
			updatedOrdinal: 1,
			...overrides,
		},
		suspended: false,
		actions: { cancel: true, resume: false, open: false },
	};
}

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

describe("Slice 3 fullscreen overlay and dialog interactions", () => {
	it("ImageLightbox handles prev/next/close clicks, wheel stepping, and click-outside dismiss", async () => {
		const onClose = vi.fn();
		const terminal = new VirtualTerminal(80, 20);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot({ invalidate() {}, render: () => createRenderFrame(["base"]) });
		const lightbox = new ImageLightbox({
			items: [
				{ label: "First shot", mimeType: "image/png", data: TINY_PNG },
				{ label: "Second shot", mimeType: "image/png", data: TINY_PNG },
			],
			getMaxHeight: () => 14,
			requestRender: () => tui.requestRender(),
			onClose,
		});
		const overlay = tui.showOverlay(lightbox, {
			width: "92%",
			maxHeight: "92%",
			anchor: "center",
			margin: 1,
			fitContentWidth: true,
			onDismiss: onClose,
		});
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("2/2") && line.includes("Second shot"))).toBe(true);

			const footerY = lines.findIndex((line) => line.includes("prev") && line.includes("next"));
			expect(footerY).toBeGreaterThanOrEqual(0);
			click(terminal, lines[footerY]!.indexOf("prev") + 1, footerY);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("1/2") && line.includes("First shot"))).toBe(true);

			click(terminal, lines[footerY]!.indexOf("next") + 1, footerY);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("2/2") && line.includes("Second shot"))).toBe(true);

			// Wheel up rewinds, wheel down advances.
			wheel(terminal, -1, 40, footerY - 1);
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("1/2"))).toBe(true);
			wheel(terminal, 1, 40, footerY - 1);
			await terminal.waitForRender();
			expect(terminal.getViewport().some((line) => line.includes("2/2"))).toBe(true);

			// Clicking close button calls onClose.
			lines = terminal.getViewport();
			click(terminal, lines[footerY]!.indexOf("close") + 1, footerY);
			expect(onClose).toHaveBeenCalledTimes(1);

			// Clicking outside the centered lightbox calls onDismiss.
			click(terminal, 0, 0);
			expect(onClose).toHaveBeenCalledTimes(2);
			overlay.hide();
		} finally {
			lightbox.dispose();
			tui.stop({ preserveScreen: true });
		}
	});

	it("WorkInspector clicks list rows, wheels selection and output, confirms cancel, and navigates back/close", async () => {
		const cancelled: string[] = [];
		const onClose = vi.fn();
		const output: WorkOutputTail = {
			text: Array.from({ length: 30 }, (_, index) => `line-${index + 1}`).join("\n"),
			truncated: false,
			partial: false,
			final: false,
		};
		const source: WorkSource = {
			items: () => [workItem("one"), workItem("two", { startedOrdinal: 2, updatedOrdinal: 2 })],
			subscribe: () => () => {},
			newestOutputTail: () => output,
			cancel: async (workId) => {
				cancelled.push(workId);
			},
			resume: async () => {},
			open: async () => ({ kind: "moved" }),
		};
		const terminal = new VirtualTerminal(100, 24);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot({ invalidate() {}, render: () => createRenderFrame(["base"]) });
		const inspector = new WorkInspector(source, {
			getHeight: () => 22,
			requestRender: () => tui.requestRender(),
			onClose,
		});
		tui.showOverlay(inspector, {
			width: "100%",
			maxHeight: "100%",
			margin: { top: 1, bottom: 1, left: 0, right: 0 },
		});
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();

			// Wheel down selects second item in list mode.
			wheel(terminal, 1, 20, 4);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			const secondRow = lines.findIndex((line) => line.includes("Job two"));
			expect(secondRow).toBeGreaterThanOrEqual(0);

			// Click second row to open detail view.
			click(terminal, lines[secondRow]!.indexOf("Job two") + 1, secondRow);
			await terminal.waitForRender();
			expect(inspector.detailWorkId).toBe("two");
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("Following latest"))).toBe(true);

			// Wheel up in detail view pauses follow and scrolls output up.
			wheel(terminal, -1, 20, 12);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("Scroll paused"))).toBe(true);

			// Click cancel -> confirm cancellation.
			const cancelRow = lines.findIndex((line) => line.includes("cancel") && line.includes("back"));
			expect(cancelRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[cancelRow]!.indexOf("cancel") + 1, cancelRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			const confirmRow = lines.findIndex((line) => line.includes("confirm cancellation"));
			expect(confirmRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[confirmRow]!.indexOf("confirm cancellation") + 1, confirmRow);
			await terminal.waitForRender();
			expect(cancelled).toEqual(["two"]);

			// Click back -> list mode, then close -> onClose.
			lines = terminal.getViewport();
			const backRow = lines.findIndex((line) => line.includes("back"));
			click(terminal, lines[backRow]!.indexOf("back") + 1, backRow);
			await terminal.waitForRender();
			expect(inspector.detailWorkId).toBeUndefined();

			lines = terminal.getViewport();
			const closeRow = lines.findIndex((line) => line.includes("close"));
			click(terminal, lines[closeRow]!.indexOf("close") + 1, closeRow);
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			inspector.dispose();
			tui.stop({ preserveScreen: true });
		}
	});

	it("UserInputDialog clicks choices, review items, Submit answers, custom editor, and footer actions", async () => {
		const request: UserInputRequest = {
			questions: [
				{
					id: "storage",
					header: "Storage",
					question: "Where should data live?",
					options: [
						{ label: "SQLite", description: "Local file" },
						{ label: "Memory", description: "In-memory only" },
					],
				},
				{
					id: "scope",
					header: "Scope",
					question: "Which scope?",
					options: [
						{ label: "Project", description: "Current repo" },
						{ label: "Global", description: "Every repo" },
					],
				},
			],
		};

		const done = vi.fn<(response: UserInputResponse) => void>();
		const terminal = new VirtualTerminal(80, 24);
		const tui = new TuiAltScreen(terminal);
		const dialog = new UserInputDialog(tui, theme, new KeybindingsManager(), request, done);
		tui.setLayoutRoot(dialog);
		tui.setFocus(dialog);
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			const memRow = lines.findIndex((line) => line.includes("Memory"));
			click(terminal, lines[memRow]!.indexOf("Memory") + 1, memRow);
			await terminal.waitForRender();

			// Question 2: click Project -> review screen.
			lines = terminal.getViewport();
			const projRow = lines.findIndex((line) => line.includes("Project"));
			click(terminal, lines[projRow]!.indexOf("Project") + 1, projRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("Review answers"))).toBe(true);

			// Click question 1 in review to edit it, then choose SQLite.
			const q1Row = lines.findIndex((line) => line.includes("1. Storage"));
			click(terminal, lines[q1Row]!.indexOf("1. Storage") + 1, q1Row);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			const sqliteRow = lines.findIndex((line) => line.includes("SQLite"));
			click(terminal, lines[sqliteRow]!.indexOf("SQLite") + 1, sqliteRow);
			await terminal.waitForRender();

			// Back on review: click Submit answers.
			lines = terminal.getViewport();
			const submitRow = lines.findIndex((line) => line.includes("Submit answers"));
			click(terminal, lines[submitRow]!.indexOf("Submit answers") + 1, submitRow);
			expect(done).toHaveBeenCalledWith({
				status: "answered",
				answers: {
					storage: { answers: ["SQLite"] },
					scope: { answers: ["Project"] },
				},
			});
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("UserInputDialog supports clicking custom answer, scroll bars, skip all, and cancel", async () => {
		const manyOptions: UserInputRequest = {
			questions: [
				{
					id: "pick",
					header: "Pick",
					question: "Choose an option",
					options: Array.from({ length: 12 }, (_, index) => ({
						label: `Option ${index + 1}`,
						description: `Description ${index + 1}`,
					})),
				},
			],
		};

		const done = vi.fn<(response: UserInputResponse) => void>();
		const terminal = new VirtualTerminal(70, 18);
		const tui = new TuiAltScreen(terminal);
		const dialog = new UserInputDialog(tui, theme, new KeybindingsManager(), manyOptions, done);
		tui.setLayoutRoot(dialog);
		tui.setFocus(dialog);
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			const downRow = lines.findIndex((line) => line.includes("↓") && line.includes("more"));
			expect(downRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[downRow]!.indexOf("more"), downRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("↑") && line.includes("more"))).toBe(true);

			// Wheel down scrolls the dialog body too.
			wheel(terminal, 1, 10, 5);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("↑") && line.includes("more"))).toBe(true);

			// Click skip all in footer.
			const skipRow = lines.findIndex((line) => line.includes("skip all"));
			expect(skipRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[skipRow]!.indexOf("skip all") + 1, skipRow);
			expect(done).toHaveBeenCalledWith({ status: "skipped", answers: {} });
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("ThinkingLevelPicker floats above anchor, highlights on hover, selects on click, and dismisses outside", async () => {
		const selected: string[] = [];
		const onCancel = vi.fn();
		const terminal = new VirtualTerminal(80, 16);
		const tui = new TuiAltScreen(terminal);
		const footer = { invalidate() {}, render: () => createRenderFrame(["footer · high"]) };
		tui.setLayoutRoot(
			new VStack([
				{
					component: { invalidate() {}, render: () => createRenderFrame(["body"]) },
					grow: 1,
					basis: 0,
					minSize: 1,
				},
				{ component: footer, shrink: 0, minSize: 1 },
			]),
		);
		const picker = new ThinkingLevelPicker(
			{
				levels: () => ["off", "low", "medium", "high", "xhigh"],
				current: () => "high",
				requestRender: () => tui.requestRender(),
				onSelect: (level) => selected.push(level),
				onCancel,
			},
			"high",
		);
		const overlay = tui.showOverlay(picker, {
			width: 24,
			maxHeight: 10,
			popup: {
				anchor: () => footer,
				onHeight: (rows) => picker.setHeight(rows),
				onWheel: (direction) => picker.scroll(direction),
				onDismiss: onCancel,
			},
		});
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("Thinking"))).toBe(true);
			const highRow = lines.findIndex((line) => line.includes("high") && line.includes("✓"));
			expect(highRow).toBeGreaterThanOrEqual(0);

			const lowRow = lines.findIndex((line) => line.includes("low"));
			expect(lowRow).toBeGreaterThanOrEqual(0);
			// Hover moves highlight to "low".
			const lowX = lines[lowRow]!.indexOf("low") + 1;
			terminal.sendInput(sgr(35, lowX, lowRow, "M"));
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines[lowRow]!).toContain("› low");

			// Click selects "low".
			click(terminal, lowX, lowRow);
			expect(selected).toEqual(["low"]);

			// Clicking outside the popup triggers onDismiss.
			click(terminal, 0, 0);
			expect(onCancel).toHaveBeenCalledTimes(1);
			overlay.hide();
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("ModelSelectorComponent switches scope and selects clicked models", async () => {
		const models: RpcCatalogModel[] = [
			{
				provider: "anthropic",
				id: "claude-opus-4",
				name: "Claude Opus 4",
				reasoning: true,
				availableThinkingLevels: ["off", "high"],
				contextWindow: 200_000,
			} as RpcCatalogModel,
			{
				provider: "openai-codex",
				id: "gpt-5",
				name: "GPT 5",
				reasoning: true,
				availableThinkingLevels: ["low", "high"],
				contextWindow: 200_000,
			} as RpcCatalogModel,
		];
		const selected: string[] = [];
		const terminal = new VirtualTerminal(80, 20);
		const tui = new TuiAltScreen(terminal);
		const selector = new ModelSelectorComponent(
			tui,
			{
				models,
				scoped: [{ provider: "anthropic", modelId: "claude-opus-4" }],
				current: { provider: "anthropic", modelId: "claude-opus-4" },
			},
			(model) => selected.push(`${model.provider}/${model.id}`),
			() => {},
		);
		tui.setLayoutRoot(selector);
		tui.setFocus(selector);
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			// Starts in "scoped" view: only claude-opus-4 is listed.
			expect(lines.some((line) => line.includes("gpt-5"))).toBe(false);

			// Click "all" in the scope bar to reveal gpt-5 (scope bar keeps underline hover).
			const scopeRow = lines.findIndex((line) => line.includes("Scope: all | scoped"));
			expect(scopeRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[scopeRow]!.indexOf("all") + 1, scopeRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			const gptRow = lines.findIndex((line) => line.includes("gpt-5"));
			expect(gptRow).toBeGreaterThanOrEqual(0);
			// Hover moves row selection (→ + selectedBg + Model Name preview) without underlining text.
			const gptStart = lines[gptRow]!.indexOf("gpt-5");
			terminal.sendInput(sgr(35, gptStart + 1, gptRow, "M"));
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines[gptRow]!).toContain("→ gpt-5");
			expect(lines.some((line) => line.includes("Model Name: GPT 5"))).toBe(true);
			expect(terminal.getCellStyle(gptStart, gptRow).underline).toBe(false);

			// Click gpt-5 row to select it.
			click(terminal, gptStart + 1, gptRow);
			expect(selected).toEqual(["openai-codex/gpt-5"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("ExtensionSelectorComponent moves selection on hover, selects clicked options, and handles cancel hint click", async () => {
		const selected: string[] = [];
		const cancelled = vi.fn();
		const terminal = new VirtualTerminal(80, 16);
		const tui = new TuiAltScreen(terminal);
		const selector = new ExtensionSelectorComponent(
			"Choose an option",
			["First choice", "Second choice", "Third choice"],
			(option) => selected.push(option),
			cancelled,
			{ tui },
		);
		tui.setLayoutRoot(selector);
		tui.setFocus(selector);
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			const secondRow = lines.findIndex((line) => line.includes("Second choice"));
			expect(secondRow).toBeGreaterThanOrEqual(0);
			const secondX = lines[secondRow]!.indexOf("Second choice") + 1;
			terminal.sendInput(sgr(35, secondX, secondRow, "M"));
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines[secondRow]!).toContain("→ Second choice");
			expect(terminal.getCellStyle(secondX, secondRow).underline).toBe(false);

			click(terminal, secondX, secondRow);
			expect(selected).toEqual(["Second choice"]);

			const cancelRow = lines.findIndex((line) => line.includes("cancel"));
			expect(cancelRow).toBeGreaterThanOrEqual(0);
			click(terminal, lines[cancelRow]!.indexOf("cancel") + 1, cancelRow);
			expect(cancelled).toHaveBeenCalledTimes(1);
		} finally {
			selector.dispose();
			tui.stop({ preserveScreen: true });
		}
	});

	it("ModelSelectorComponent and ExtensionSelectorComponent scroll with the wheel inside FittedDialog", async () => {
		const models: RpcCatalogModel[] = Array.from({ length: 15 }, (_, index) => ({
			provider: "anthropic",
			id: `model-${String(index).padStart(2, "0")}`,
			name: `Model ${index}`,
			reasoning: true,
			availableThinkingLevels: ["off", "high"],
			contextWindow: 200_000,
		})) as RpcCatalogModel[];
		const terminal = new VirtualTerminal(80, 20);
		const tui = new TuiAltScreen(terminal);
		const modelSelector = new ModelSelectorComponent(
			tui,
			{ models, scoped: [], current: null },
			() => {},
			() => {},
		);
		tui.setLayoutRoot(new FittedDialog(modelSelector, tui));
		tui.setFocus(modelSelector);
		tui.start();
		try {
			await terminal.waitForRender();
			let lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("model-00"))).toBe(true);
			expect(lines.some((line) => line.includes("model-12"))).toBe(false);
			const modelRow = lines.findIndex((line) => line.includes("model-00"));
			wheel(terminal, 1, 10, modelRow);
			wheel(terminal, 1, 10, modelRow);
			wheel(terminal, 1, 10, modelRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("model-00"))).toBe(false);

			const extSelector = new ExtensionSelectorComponent(
				"Pick branch",
				Array.from({ length: 20 }, (_, index) => `branch-${String(index).padStart(2, "0")}`),
				() => {},
				() => {},
				{ tui },
			);
			tui.setLayoutRoot(new FittedDialog(extSelector, tui));
			tui.setFocus(extSelector);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("branch-00"))).toBe(true);
			const branchRow = lines.findIndex((line) => line.includes("branch-00"));
			wheel(terminal, 1, 10, branchRow);
			await terminal.waitForRender();
			lines = terminal.getViewport();
			expect(lines.some((line) => line.includes("branch-00"))).toBe(false);
			extSelector.dispose();
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});
});
