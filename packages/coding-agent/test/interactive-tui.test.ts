import type { Component, RenderSuspensionLease, Terminal, TUI, TuiMode } from "@hansjm10/volt-tui";
import {
	Container,
	createRenderFrame,
	Image,
	isViewportTUI,
	resetCapabilitiesCache,
	setCapabilities,
	VStack,
} from "@hansjm10/volt-tui";
import { describe, expect, it, vi } from "vitest";
import { solidPngBase64 } from "../../tui/test/test-png.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../src/modes/interactive/interactive-mode.ts";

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
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		let stableUi: TUI;
		const invalidatedModes: TuiMode[] = [];
		const inputs: string[] = [];
		const component: Component & { focused: boolean } = {
			focused: false,
			handleInput: (data) => inputs.push(data),
			render: () => createRenderFrame(["content"]),
			invalidate: () => invalidatedModes.push(stableUi.mode),
		};
		const view = { regularComponents: [component], fullscreenRoot: component };
		renderer.addChild(component);
		renderer.setFocus(component);

		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer,
			ui: undefined as unknown as TUI,
			activeView: view,
			conversationView: view,
			keybindings: new KeybindingsManager(),
			planDetails: undefined,
			mainScreenRenderState: undefined,
			sessionRenderSuspension: undefined as RenderSuspensionLease | undefined,
			options: { tuiMode: "regular" as TuiMode },
			onRightClickPaste: () => undefined,
		});
		stableUi = createInteractiveTuiReference(() => context.renderer);
		context.ui = stableUi;
		const prototype = InteractiveMode.prototype as unknown as {
			switchTuiMode(this: typeof context, mode: TuiMode, startRenderer?: boolean): boolean;
			stopInteractiveTui(this: typeof context, output: "transcript" | "resume-hint"): void;
		};

		renderer.start();
		await terminal.waitForRender();
		invalidatedModes.length = 0;
		context.sessionRenderSuspension = stableUi.suspendRendering();
		expect(prototype.switchTuiMode.call(context, "fullscreen")).toBe(true);
		terminal.sendInput("x");
		await terminal.waitForRender();

		expect(stableUi.mode).toBe("fullscreen");
		expect(context.renderer.children).toEqual([component]);
		expect(context.renderer.getFocusedComponent()).toBe(component);
		expect(component.focused).toBe(true);
		expect(invalidatedModes.length).toBeGreaterThan(0);
		expect(new Set(invalidatedModes)).toEqual(new Set(["fullscreen"]));
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);
		expect(context.renderer.getRenderMetrics().frames).toBe(0);
		expect(inputs).toEqual(["x"]);
		expect(terminal.writes.join("")).not.toMatch(/\x1b\[\?(?:1049|1000|1002|1003|1006)h/);
		context.sessionRenderSuspension?.release();
		context.sessionRenderSuspension = undefined;
		await terminal.waitForRender();
		expect(context.renderer.getRenderMetrics().frames).toBeGreaterThan(0);
		expect(terminal.writes.filter((data) => data.includes("\x1b[?1049h"))).toHaveLength(1);
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);
		expect(inputs).toEqual(["x"]);

		prototype.stopInteractiveTui.call(context, "resume-hint");
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
	});

	it("re-renders a hidden conversation image for each renderer protocol", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const image = new Image(
			solidPngBase64(20, 20),
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
		);
		const temporary = { render: () => createRenderFrame(["settings"]), invalidate: () => {} } satisfies Component;
		const conversationView: { regularComponents: Component[]; fullscreenRoot: Component } = {
			regularComponents: [image],
			fullscreenRoot: image,
		};
		const temporaryView: { regularComponents: Component[]; fullscreenRoot: Component } = {
			regularComponents: [temporary],
			fullscreenRoot: temporary,
		};
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer,
			ui: undefined as unknown as TUI,
			activeView: conversationView,
			conversationView,
			planDetails: undefined,
			mainScreenRenderState: undefined,
			sessionRenderSuspension: undefined as RenderSuspensionLease | undefined,
			options: { tuiMode: "regular" as TuiMode },
			onRightClickPaste: () => undefined,
			extensionTerminalInputSubscriptions: new Set(),
		});
		context.ui = createInteractiveTuiReference(() => context.renderer);
		const prototype = InteractiveMode.prototype as unknown as {
			activateView(
				this: typeof context,
				view: typeof conversationView,
				focus: Component | null,
				forceRender?: boolean,
			): void;
			switchTuiMode(this: typeof context, mode: TuiMode, startRenderer?: boolean): boolean;
		};

		renderer.addChild(image);
		renderer.start();
		try {
			await terminal.waitForRender();
			prototype.activateView.call(context, temporaryView, null);
			await terminal.waitForRender();
			expect(prototype.switchTuiMode.call(context, "fullscreen")).toBe(true);
			await terminal.waitForRender();

			let writeStart = terminal.writes.length;
			prototype.activateView.call(context, conversationView, null);
			await terminal.waitForRender();
			const fullscreenWrites = terminal.writes.slice(writeStart).join("");
			expect(fullscreenWrites).toContain("[Image:");
			expect(fullscreenWrites).not.toContain("\x1b]1337;File=");

			prototype.activateView.call(context, temporaryView, null);
			await terminal.waitForRender();
			expect(prototype.switchTuiMode.call(context, "regular")).toBe(true);
			await terminal.waitForRender();

			writeStart = terminal.writes.length;
			prototype.activateView.call(context, conversationView, null);
			await terminal.waitForRender();
			const regularWrites = terminal.writes.slice(writeStart).join("");
			expect(regularWrites).toContain("\x1b]1337;File=");
		} finally {
			context.renderer.stop({ preserveScreen: true });
			resetCapabilitiesCache();
		}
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
		const terminal = new RecordingTerminal(40, 8);
		const previousRenderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const component = { render: () => createRenderFrame(["content"]), invalidate: () => {} } satisfies Component;
		const overlay = { render: () => createRenderFrame(["overlay"]), invalidate: () => {} } satisfies Component;
		const view = { regularComponents: [component], fullscreenRoot: component };
		previousRenderer.addChild(component);

		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer: previousRenderer,
			ui: undefined as unknown as TUI,
			activeView: view,
			conversationView: view,
			planDetails: undefined,
			mainScreenRenderState: undefined,
			sessionRenderSuspension: undefined as RenderSuspensionLease | undefined,
			options: { tuiMode: "regular" as TuiMode },
			onRightClickPaste: () => undefined,
			extensionTerminalInputSubscriptions: new Set(),
		});
		context.ui = createInteractiveTuiReference(() => context.renderer);
		const prototype = InteractiveMode.prototype as unknown as {
			switchTuiMode(this: typeof context, mode: TuiMode, startRenderer?: boolean): boolean;
		};

		previousRenderer.start();
		try {
			await terminal.waitForRender();
			const makeVisible = prepare(context.ui, overlay);
			expect(previousRenderer.hasOverlay()).toBe(initiallyVisible);
			expect(previousRenderer.hasOverlayEntries).toBe(true);

			const switched = prototype.switchTuiMode.call(context, "fullscreen");
			await terminal.waitForRender();
			makeVisible();

			expect.soft(switched).toBe(false);
			expect.soft(context.renderer === previousRenderer).toBe(true);
			expect.soft(previousRenderer.hasOverlayEntries).toBe(true);
			expect.soft(previousRenderer.hasOverlay()).toBe(true);
			expect.soft(context.renderer.hasOverlayEntries).toBe(true);
			expect.soft(context.renderer.hasOverlay()).toBe(true);
		} finally {
			context.renderer.stop({ preserveScreen: true });
			previousRenderer.stop({ preserveScreen: true });
		}
	});

	it("prints the transcript's rows one at a time instead of a temporary active view on fullscreen exit", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const header = {
			render: () => createRenderFrame(["HEADER"]),
			invalidate: () => {},
		} satisfies Component;
		const chatContainer = new TranscriptRows(header);
		for (const text of ["FIRST ROW", "FINAL TRANSCRIPT"]) {
			chatContainer.addChild({ render: () => createRenderFrame([text]), invalidate: () => {} });
		}
		const temporary = {
			render: () => createRenderFrame(["TEMP SETTINGS"]),
			invalidate: () => {},
		} satisfies Component;
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer,
			ui: undefined as unknown as TUI,
			chatContainer,
			conversationView: { regularComponents: [chatContainer], fullscreenRoot: chatContainer.list },
			sessionRenderSuspension: undefined,
		});
		context.ui = createInteractiveTuiReference(() => context.renderer);
		renderer.addChild(temporary);
		if (!isViewportTUI(renderer)) throw new Error("expected fullscreen renderer");
		renderer.setLayoutRoot(temporary);
		renderer.start();
		await terminal.waitForRender();
		const writesBefore = terminal.writes.length;

		const prototype = InteractiveMode.prototype as unknown as {
			stopInteractiveTui(this: typeof context, output: "transcript" | "resume-hint"): void;
		};
		prototype.stopInteractiveTui.call(context, "transcript");
		await terminal.flush();

		const exitOutput = terminal.getScrollBuffer().join("\n");
		expect(exitOutput).toContain("HEADER");
		expect(exitOutput.indexOf("FIRST ROW")).toBeLessThan(exitOutput.indexOf("FINAL TRANSCRIPT"));
		expect(
			terminal.writes.slice(writesBefore).filter((data) => /HEADER|FIRST ROW|FINAL TRANSCRIPT/.test(data)),
		).toHaveLength(3);
		expect(exitOutput).not.toContain("TEMP SETTINGS");
		expect([terminal.startCount, terminal.stopCount]).toEqual([1, 1]);
	});

	it("draws iTerm2 transcript images on fullscreen exit while a temporary view is active", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const chatContainer = new TranscriptRows({ render: () => createRenderFrame(["HEADER"]), invalidate: () => {} });
		const image = new Image(
			solidPngBase64(20, 20),
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
		);
		// Transcript rows such as tool cards cache their frame: fullscreen caches the image fallback.
		let cached: { width: number; frame: ReturnType<Component["render"]> } | undefined;
		chatContainer.addChild({
			render: (width) => {
				if (cached?.width !== width) cached = { width, frame: image.render(width) };
				return cached.frame;
			},
			invalidate: () => {
				cached = undefined;
				image.invalidate();
			},
		});
		const temporary = {
			render: () => createRenderFrame(["TEMP SETTINGS"]),
			invalidate: () => {},
		} satisfies Component;
		const conversationView = { regularComponents: [chatContainer], fullscreenRoot: chatContainer.list };
		const temporaryView = { regularComponents: [temporary], fullscreenRoot: temporary };
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			renderer,
			ui: undefined as unknown as TUI,
			chatContainer,
			activeView: conversationView,
			conversationView,
			fullscreenTranscript: chatContainer.list,
			sessionRenderSuspension: undefined,
		});
		context.ui = createInteractiveTuiReference(() => context.renderer);
		const prototype = InteractiveMode.prototype as unknown as {
			activateView(
				this: typeof context,
				view: typeof conversationView | typeof temporaryView,
				focus: Component | null,
			): void;
			stopInteractiveTui(this: typeof context, output: "transcript" | "resume-hint"): void;
		};
		try {
			prototype.activateView.call(context, conversationView, null);
			renderer.start();
			await terminal.waitForRender();
			expect(terminal.writes.join("")).toContain("[Image:");
			prototype.activateView.call(context, temporaryView, null);
			await terminal.waitForRender();
			const writesBefore = terminal.writes.length;

			prototype.stopInteractiveTui.call(context, "transcript");
			await terminal.flush();

			const writes = terminal.writes.slice(writesBefore);
			const exitIndex = writes.findIndex((data) => data.includes("\x1b[?1049l"));
			expect(exitIndex).toBeGreaterThanOrEqual(0);
			const mainScreen = writes.slice(exitIndex).join("");
			expect(mainScreen).toContain("\x1b]1337;File=");
			expect(mainScreen).not.toContain("[Image:");
			expect(mainScreen).not.toContain("TEMP SETTINGS");
		} finally {
			resetCapabilitiesCache();
		}
	});
});

describe("InteractiveMode active views", () => {
	it("mounts a bounded fullscreen selector and restores the conversation descriptor", async () => {
		const terminal = new RecordingTerminal(40, 8);
		const ui = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		const main = { render: () => createRenderFrame(["MAIN"]), invalidate: () => {} } satisfies Component;
		const editor = {
			focused: false,
			render: () => createRenderFrame(["EDITOR"]),
			invalidate: () => {},
		} satisfies Component & { focused: boolean };
		const editorContainer = new Container();
		editorContainer.addChild(editor);
		const conversationView = {
			regularComponents: [main, editorContainer],
			fullscreenRoot: new VStack([{ component: main, basis: 0, grow: 1, minSize: 0 }, editorContainer]),
		};
		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			ui,
			activeView: conversationView,
			conversationView,
			planDetails: undefined,
			editor,
			editorContainer,
			dismissWorkInspector: undefined,
		});
		const prototype = InteractiveMode.prototype as unknown as {
			activateView(this: typeof context, view: typeof conversationView, focus: Component | null): void;
			showSelector(
				this: typeof context,
				create: (done: () => void) => { component: Component; focus: Component },
			): void;
		};
		prototype.activateView.call(context, conversationView, editor);
		ui.start();
		try {
			await terminal.waitForRender();
			let close: () => void = () => undefined;
			const selector = {
				focused: false,
				render: () => createRenderFrame(["SELECTOR"]),
				invalidate: () => {},
			} satisfies Component & { focused: boolean };
			prototype.showSelector.call(context, (done) => {
				close = done;
				return { component: selector, focus: selector };
			});
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("SELECTOR");
			expect(terminal.getViewport().join("\n")).not.toContain("MAIN");
			expect(selector.focused).toBe(true);

			close();
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("MAIN");
			expect(editor.focused).toBe(true);
		} finally {
			ui.stop({ preserveScreen: true });
		}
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
		const clipboard = await import("../src/utils/clipboard.ts");
		const readClipboardText = vi.spyOn(clipboard, "readClipboardText").mockResolvedValue("clipboard text");
		const handleInput = vi.fn<(data: string) => void>();
		const target = { render: () => createRenderFrame([]), invalidate: () => {}, handleInput } satisfies Component;
		const requestRender = vi.fn();
		const context = {
			renderer: { getFocusedComponent: () => target },
			ui: { requestRender },
		};
		const prototype = InteractiveMode.prototype as unknown as {
			handleRightClickPaste(this: typeof context): Promise<void>;
		};

		await prototype.handleRightClickPaste.call(context);

		expect(handleInput).toHaveBeenCalledWith("\x1b[200~clipboard text\x1b[201~");
		expect(requestRender).toHaveBeenCalledOnce();
		readClipboardText.mockRestore();
	});

	it("falls back to clipboard image paste when clipboard has no text and the editor is focused", async () => {
		const clipboard = await import("../src/utils/clipboard.ts");
		const readClipboardText = vi.spyOn(clipboard, "readClipboardText").mockResolvedValue(null);
		const handleInput = vi.fn<(data: string) => void>();
		const editor = { render: () => createRenderFrame([]), invalidate: () => {}, handleInput } satisfies Component;
		const other = { render: () => createRenderFrame([]), invalidate: () => {}, handleInput } satisfies Component;
		const handleClipboardImagePaste = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
		let focused: Component = editor;
		const context = {
			editor,
			renderer: { getFocusedComponent: () => focused },
			ui: { requestRender: vi.fn() },
			handleClipboardImagePaste,
		};
		const prototype = InteractiveMode.prototype as unknown as {
			handleRightClickPaste(this: typeof context): Promise<void>;
		};

		await prototype.handleRightClickPaste.call(context);
		expect(handleClipboardImagePaste).toHaveBeenCalledOnce();
		expect(handleInput).not.toHaveBeenCalled();

		focused = other;
		await prototype.handleRightClickPaste.call(context);
		expect(handleClipboardImagePaste).toHaveBeenCalledOnce();
		readClipboardText.mockRestore();
	});
});
