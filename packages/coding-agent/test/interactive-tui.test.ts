import type { Component, RenderSuspensionLease, Terminal, TUI, TuiMode } from "@hansjm10/volt-tui";
import { createRenderFrame, Image, isViewportTUI, resetCapabilitiesCache, setCapabilities } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { solidPngBase64 } from "../../tui/test/test-png.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import type { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import { createInteractiveTui, createInteractiveTuiReference } from "../src/modes/interactive/interactive-mode.ts";
import { readClipboardText } from "../src/utils/clipboard.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "./suite/tui-harness.ts";

vi.mock("../src/utils/clipboard.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	readClipboardText: vi.fn(),
}));

class RecordingTerminal extends VirtualTerminal implements Terminal {
	readonly writes: string[] = [];
	startCount = 0;
	stopCount = 0;

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.startCount += 1;
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	override stop(): void {
		this.stopCount += 1;
		super.stop();
	}
}

type ModeAccess = {
	renderer: ReturnType<typeof createInteractiveTui>;
	chatContainer: TranscriptRows;
	editor: Component & { getText(): string };
	sessionRenderSuspension: RenderSuspensionLease | undefined;
	switchTuiMode(mode: TuiMode, startRenderer?: boolean): boolean;
	handleRightClickPaste(): Promise<void>;
	handleClipboardImagePaste(): Promise<void>;
};

const harnesses: TuiHarness[] = [];

async function startRecordedMode(
	options: { tuiMode?: TuiMode; columns?: number; rows?: number } = {},
): Promise<{ harness: TuiHarness; tui: TuiModeFixture; terminal: RecordingTerminal; access: ModeAccess }> {
	const harness = await createTuiHarness();
	harnesses.push(harness);
	const terminal = new RecordingTerminal(options.columns ?? 80, options.rows ?? 24);
	const tui = await harness.startMode({
		tuiMode: options.tuiMode ?? "regular",
		terminal,
	});
	return { harness, tui, terminal, access: tui.mode as unknown as ModeAccess };
}

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	resetCapabilitiesCache();
	vi.restoreAllMocks();
	vi.mocked(readClipboardText).mockReset();
});

describe("createInteractiveTui", () => {
	it("selects the alternate-screen renderer only when requested", async () => {
		const mainTerminal = new RecordingTerminal();
		const mainTui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: mainTerminal,
		});
		expect(mainTui.mode).toBe("regular");
		expect(isViewportTUI(mainTui)).toBe(false);
		mainTui.start();
		await mainTerminal.waitForRender();
		expect(mainTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(false);
		mainTui.stop();

		const altTerminal = new RecordingTerminal();
		const altTui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal: altTerminal,
		});
		expect(altTui.mode).toBe("fullscreen");
		expect(isViewportTUI(altTui)).toBe(true);
		altTui.start();
		await altTerminal.waitForRender();
		expect(altTerminal.writes.some((write) => write.includes("\x1b[?1049h"))).toBe(true);
		altTui.stop();
	});

	it("keeps a stable reference and active view while replacing renderers", async () => {
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "regular", columns: 60, rows: 16 });
		const stableUi = tui.ui;
		const invalidatedModes: TuiMode[] = [];
		const originalInvalidate = access.editor.invalidate.bind(access.editor);
		vi.spyOn(access.editor, "invalidate").mockImplementation(() => {
			invalidatedModes.push(stableUi.mode);
			originalInvalidate();
		});

		const writesBeforeSwitch = terminal.writes.length;
		access.sessionRenderSuspension = stableUi.suspendRendering();
		expect(access.switchTuiMode("fullscreen")).toBe(true);
		terminal.sendInput("x");
		await terminal.waitForRender();

		expect(stableUi.mode).toBe("fullscreen");
		expect(access.renderer.getFocusedComponent()).toBe(access.editor);
		expect(invalidatedModes.length).toBeGreaterThan(0);
		expect(new Set(invalidatedModes)).toEqual(new Set(["fullscreen"]));
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);
		expect(access.renderer.getRenderMetrics().frames).toBe(0);
		expect(access.editor.getText()).toBe("x");
		expect(terminal.writes.slice(writesBeforeSwitch).join("")).not.toMatch(/\x1b\[\?(?:1049|1000|1002|1003|1006)h/);

		access.sessionRenderSuspension?.release();
		access.sessionRenderSuspension = undefined;
		await terminal.waitForRender();
		expect(access.renderer.getRenderMetrics().frames).toBeGreaterThan(0);
		expect(terminal.writes.slice(writesBeforeSwitch).filter((data) => data.includes("\x1b[?1049h"))).toHaveLength(1);
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);

		tui.mode.stop("resume-hint");
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
	});

	it("re-renders a hidden conversation image for each renderer protocol", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "regular", columns: 60, rows: 16 });
		const image = new Image(
			solidPngBase64(20, 20),
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
		);
		access.chatContainer.addChild(image);
		tui.ui.requestRender(true);
		await terminal.waitForRender();

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		expect(access.switchTuiMode("fullscreen")).toBe(true);
		await terminal.waitForRender();

		let writeStart = terminal.writes.length;
		terminal.sendInput("\x1b");
		await waitForScreen(tui, "[Image:");
		const fullscreenWrites = terminal.writes.slice(writeStart).join("");
		expect(fullscreenWrites).toContain("[Image:");
		expect(fullscreenWrites).not.toContain("\x1b]1337;File=");

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		expect(access.switchTuiMode("regular")).toBe(true);
		await terminal.waitForRender();

		writeStart = terminal.writes.length;
		terminal.sendInput("\x1b");
		await vi.waitFor(async () => {
			await terminal.flush();
			expect(terminal.writes.slice(writeStart).join("")).toContain("\x1b]1337;File=");
		});
	});

	it.each([
		{
			name: "visible",
			initiallyVisible: true,
			prepare: (ui: TUI, overlay: Component) => {
				ui.showOverlay(overlay);
				return () => {};
			},
		},
		{
			name: "temporarily hidden",
			initiallyVisible: false,
			prepare: (ui: TUI, overlay: Component) => {
				const handle = ui.showOverlay(overlay);
				handle.setHidden(true);
				return () => handle.setHidden(false);
			},
		},
		{
			name: "responsively invisible",
			initiallyVisible: false,
			prepare: (ui: TUI, overlay: Component) => {
				let visible = false;
				ui.showOverlay(overlay, { visible: () => visible });
				return () => {
					visible = true;
				};
			},
		},
	] satisfies Array<{
		name: string;
		initiallyVisible: boolean;
		prepare: (ui: TUI, overlay: Component) => () => void;
	}>)("blocks renderer replacement while it owns a $name overlay entry", async ({ initiallyVisible, prepare }) => {
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "regular", columns: 40, rows: 8 });
		const previousRenderer = access.renderer;
		const overlay = { render: () => createRenderFrame(["overlay"]), invalidate: () => {} } satisfies Component;

		const makeVisible = prepare(tui.ui, overlay);
		expect(previousRenderer.hasOverlay()).toBe(initiallyVisible);
		expect(previousRenderer.hasOverlayEntries).toBe(true);

		const switched = access.switchTuiMode("fullscreen");
		await terminal.waitForRender();
		makeVisible();

		expect.soft(switched).toBe(false);
		expect.soft(access.renderer === previousRenderer).toBe(true);
		expect.soft(previousRenderer.hasOverlayEntries).toBe(true);
		expect.soft(previousRenderer.hasOverlay()).toBe(true);
		expect.soft(access.renderer.hasOverlayEntries).toBe(true);
		expect.soft(access.renderer.hasOverlay()).toBe(true);
	});

	it("prints the transcript's rows one at a time instead of a temporary active view on fullscreen exit", async () => {
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "fullscreen", columns: 60, rows: 16 });
		for (const text of ["FIRST ROW", "FINAL TRANSCRIPT"]) {
			access.chatContainer.addChild({ render: () => createRenderFrame([text]), invalidate: () => {} });
		}
		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		const writesBefore = terminal.writes.length;

		tui.mode.stop("transcript");
		await terminal.flush();

		const exitOutput = terminal.getScrollBuffer().join("\n");
		expect(exitOutput).toContain("FIRST ROW");
		expect(exitOutput.indexOf("FIRST ROW")).toBeLessThan(exitOutput.indexOf("FINAL TRANSCRIPT"));
		expect(
			terminal.writes.slice(writesBefore).filter((data) => /FIRST ROW|FINAL TRANSCRIPT/.test(data)),
		).toHaveLength(2);
		expect(exitOutput).not.toContain("Auto-compact");
		expect([terminal.startCount, terminal.stopCount]).toEqual([1, 1]);
	});

	it("draws iTerm2 transcript images on fullscreen exit while a temporary view is active", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "fullscreen", columns: 60, rows: 16 });
		const image = new Image(
			solidPngBase64(20, 20),
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
		);
		// Transcript rows such as tool cards cache their frame: fullscreen caches the image fallback.
		let cached: { width: number; frame: ReturnType<Component["render"]> } | undefined;
		access.chatContainer.addChild({
			render: (width) => {
				if (cached?.width !== width) cached = { width, frame: image.render(width) };
				return cached.frame;
			},
			invalidate: () => {
				cached = undefined;
				image.invalidate();
			},
		});
		tui.ui.requestRender(true);
		await waitForScreen(tui, "[Image:");

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		const writesBefore = terminal.writes.length;

		tui.mode.stop("transcript");
		await terminal.flush();

		const writes = terminal.writes.slice(writesBefore);
		const exitIndex = writes.findIndex((data) => data.includes("\x1b[?1049l"));
		expect(exitIndex).toBeGreaterThanOrEqual(0);
		const mainScreen = writes.slice(exitIndex).join("");
		expect(mainScreen).toContain("\x1b]1337;File=");
		expect(mainScreen).not.toContain("[Image:");
		expect(mainScreen).not.toContain("Auto-compact");
	});
});

describe("InteractiveMode active views", () => {
	it("mounts a bounded fullscreen selector and restores the conversation descriptor", async () => {
		const { tui, terminal, access } = await startRecordedMode({ tuiMode: "fullscreen", columns: 80, rows: 20 });
		expect(access.renderer.getFocusedComponent()).toBe(access.editor);

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		expect(tui.screen()).not.toContain("Type a request or / for commands");
		expect(access.renderer.getFocusedComponent()).not.toBe(access.editor);

		terminal.sendInput("\x1b");
		await waitForScreen(tui, "Type a request or / for commands");
		expect(tui.screen()).not.toContain("Auto-compact");
		expect(access.renderer.getFocusedComponent()).toBe(access.editor);
	});
});

describe("createInteractiveTuiReference", () => {
	it("rebinds a previously-read method after renderer replacement", () => {
		const regularRequestRender = vi.fn();
		const fullscreenRequestRender = vi.fn();
		let renderer = { requestRender: regularRequestRender } as unknown as TUI;
		const tui = createInteractiveTuiReference(() => renderer);
		const requestRender = tui.requestRender;

		requestRender();
		renderer = { requestRender: fullscreenRequestRender } as unknown as TUI;
		requestRender(true);

		expect(regularRequestRender).toHaveBeenCalledOnce();
		expect(fullscreenRequestRender).toHaveBeenCalledWith(true);
	});
});

describe("InteractiveMode right-click paste", () => {
	it("feeds clipboard text to the focused component as a bracketed paste", async () => {
		const { tui, access } = await startRecordedMode({ tuiMode: "regular", columns: 80, rows: 20 });
		vi.mocked(readClipboardText).mockResolvedValue("clipboard text");

		await access.handleRightClickPaste();

		await waitForScreen(tui, "clipboard text");
		expect(access.editor.getText()).toBe("clipboard text");
	});

	it("falls back to clipboard image paste when clipboard has no text and the editor is focused", async () => {
		const { tui, access } = await startRecordedMode({ tuiMode: "regular", columns: 80, rows: 20 });
		vi.mocked(readClipboardText).mockResolvedValue(null);
		const handleClipboardImagePaste = vi.spyOn(access, "handleClipboardImagePaste").mockResolvedValue(undefined);

		await access.handleRightClickPaste();
		expect(handleClipboardImagePaste).toHaveBeenCalledOnce();

		await tui.submit("/settings");
		await waitForScreen(tui, "Auto-compact");
		await access.handleRightClickPaste();
		expect(handleClipboardImagePaste).toHaveBeenCalledOnce();
	});
});
