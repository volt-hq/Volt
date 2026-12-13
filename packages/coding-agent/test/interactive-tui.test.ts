import { PassThrough } from "node:stream";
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
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	InteractiveMode,
} from "../src/modes/interactive/interactive-mode.ts";
import { TerminalLifecycle } from "../src/modes/interactive/terminal-handoff.ts";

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

describe("TerminalLifecycle", () => {
	it.each(["throw", "reject"])("restores input and permits a retry after a drain failure (%s)", async (failure) => {
		const terminal = new RecordingTerminal();
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: ".",
			terminal,
		});
		const lifecycle = new TerminalLifecycle(() => renderer);
		const seen: string[] = [];
		renderer.addInputListener((key) => {
			seen.push(key);
		});
		const detach = terminal.drainInput.bind(terminal);
		const drain = vi.spyOn(terminal, "drainInput").mockImplementationOnce(() => {
			if (failure === "throw") throw new Error("drain failed");
			return detach().then(() => {
				throw new Error("drain failed");
			});
		});
		renderer.start();
		try {
			await expect(lifecycle.acquire()).rejects.toThrow("drain failed");
			terminal.sendInput("a");
			expect(seen).toEqual(["a"]);
			const retry = await lifecycle.acquire();
			expect(drain).toHaveBeenCalledTimes(2);
			terminal.sendInput("b");
			retry?.resume();
			terminal.sendInput("c");
			expect(seen).toEqual(["a", "c"]);
		} finally {
			renderer.stop();
			drain.mockRestore();
		}
	});

	it.each(["progress reset", "adapter stop", "fullscreen exit", "shutdown"])(
		"recovers a failed handoff during %s unless closing",
		async (failure) => {
			const terminal = new RecordingTerminal();
			const renderer = createInteractiveTui({
				tuiMode: "fullscreen",
				showHardwareCursor: false,
				logDirectory: ".",
				terminal,
			});
			const lifecycle = new TerminalLifecycle(() => renderer);
			const seen: string[] = [];
			renderer.addInputListener((key) => {
				seen.push(key);
			});
			const attributes = vi.fn();
			const focus = vi.fn();
			renderer.terminal.onDeviceAttributes = attributes;
			terminal.onFocusChange = focus;
			renderer.start();
			renderer.setTerminalProgress("indeterminate");
			const shutdown = failure === "shutdown";
			const sequence = failure === "progress reset" ? "\x1b]9;4;0;" : "\x1b[?1049l";
			const error = new Error(`${failure} failed`);
			const stop = terminal.stop.bind(terminal);
			const write = terminal.write.bind(terminal);
			const fault =
				failure === "adapter stop"
					? vi.spyOn(terminal, "stop").mockImplementationOnce(() => {
							stop();
							throw error;
						})
					: vi.spyOn(terminal, "write").mockImplementation((data) => {
							if (data.includes(sequence)) {
								if (shutdown) lifecycle.beginShutdown();
								throw error;
							}
							write(data);
						});
			try {
				await expect(lifecycle.acquire()).rejects.toBe(error);
				fault.mockRestore();
				terminal.sendInput("a");
				expect(seen).toEqual(shutdown ? [] : ["a"]);
				expect(lifecycle.active).toBe(!shutdown);
				expect(terminal.startCount).toBe(shutdown ? 1 : 2);
				if (!shutdown) {
					renderer.terminal.onDeviceAttributes?.([1]);
					expect(attributes).toHaveBeenCalledExactlyOnceWith([1]);
					terminal.setFocus(true);
					expect(focus).toHaveBeenCalledExactlyOnceWith(true);
					await terminal.waitForRender();
					expect(renderer.getRenderMetrics().frames).toBeGreaterThan(0);
					const retry = await lifecycle.acquire();
					expect(retry).toBeDefined();
					retry?.resume();
				}
			} finally {
				fault.mockRestore();
				renderer.stop({ preserveScreen: true });
			}
		},
	);

	it.each(["resume", "drain recovery", "shutdown", "cursor", "adapter start"])(
		"releases a failed restart claim during %s",
		async (path) => {
			const terminal = new RecordingTerminal();
			const renderer = createInteractiveTui({
				tuiMode: "regular",
				showHardwareCursor: false,
				logDirectory: ".",
				terminal,
			});
			const lifecycle = new TerminalLifecycle(() => renderer);
			const seen: string[] = [];
			renderer.addInputListener((data) => {
				seen.push(data);
			});
			renderer.start();
			renderer.setTerminalProgress("indeterminate");
			const failure = new Error("restart failed");
			if (path === "cursor") {
				vi.spyOn(terminal, "hideCursor").mockImplementationOnce(() => {
					throw failure;
				});
			} else if (path === "adapter start") {
				const start = terminal.start.bind(terminal);
				vi.spyOn(terminal, "start").mockImplementationOnce((...args) => {
					start(...args);
					throw failure;
				});
			} else {
				const write = terminal.write.bind(terminal);
				const fault = vi.spyOn(terminal, "write").mockImplementation((data) => {
					if (data === "\x1b]9;4;3\x07") {
						fault.mockRestore();
						if (path === "shutdown") lifecycle.beginShutdown();
						throw failure;
					}
					write(data);
				});
			}
			try {
				if (path === "drain recovery") {
					vi.spyOn(terminal, "drainInput").mockRejectedValueOnce(new Error("drain failed"));
					await expect(lifecycle.acquire()).rejects.toBe(failure);
				} else {
					const handoff = await lifecycle.acquire();
					expect(() => handoff?.resume()).toThrow(failure);
					handoff?.resume(); // A failed resume still consumes the handoff.
				}
				terminal.sendInput("a");
				const retry = await lifecycle.acquire();
				if (path === "shutdown") {
					expect(retry).toBeUndefined();
					expect(lifecycle.closing).toBe(true);
				} else {
					expect(retry).toBeDefined();
					terminal.sendInput("b");
					retry?.resume();
					terminal.sendInput("c");
					expect(seen).toEqual(["a", "c"]);
					expect(terminal.startCount).toBe(4); // Initial, failed, clean recovery, subsequent handoff.
				}
			} finally {
				vi.restoreAllMocks();
				renderer.stop();
			}
		},
	);

	it("recovers process stdin after a failed restart rolls back the Kitty query", async () => {
		const stdin = new PassThrough();
		vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
		vi.spyOn(process, "kill").mockReturnValue(true);
		let failQuery = false;
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			if (failQuery && String(chunk).includes("\x1b[?u")) {
				failQuery = false;
				throw new Error("query failed");
			}
			return true;
		});
		const renderer = createInteractiveTui({ tuiMode: "regular", showHardwareCursor: false, logDirectory: "." });
		const lifecycle = new TerminalLifecycle(() => renderer);
		const seen: string[] = [];
		renderer.addInputListener((key) => {
			seen.push(key);
		});
		try {
			renderer.start();
			const handoff = await lifecycle.acquire();
			failQuery = true;
			expect(() => handoff?.resume()).toThrow("query failed");
			handoff?.resume();
			expect(lifecycle.active).toBe(true);
			expect(stdin.listenerCount("data")).toBe(1);
			stdin.write("a");
			expect(seen).toEqual(["a"]);
		} finally {
			renderer.stop();
			vi.restoreAllMocks();
			stdin.destroy();
		}
	});

	it("reports a persistent restart failure once without marking a disconnected renderer active", async () => {
		const terminal = new RecordingTerminal();
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: ".",
			terminal,
		});
		const fatal = vi.fn();
		const lifecycle = new TerminalLifecycle(() => renderer, fatal);
		renderer.start();
		try {
			const handoff = await lifecycle.acquire();
			const error = new Error("stdin disconnected");
			vi.spyOn(terminal, "start").mockImplementation(() => {
				throw error;
			});
			handoff?.resume();
			handoff?.resume();
			expect(fatal).toHaveBeenCalledExactlyOnceWith(error);
			expect(lifecycle.active).toBe(false);
			await expect(lifecycle.acquire()).resolves.toBeUndefined();
		} finally {
			vi.restoreAllMocks();
			renderer.stop();
		}
	});

	it("does not restart when shutdown takes ownership before the drain rejects", async () => {
		const terminal = new RecordingTerminal();
		const renderer = createInteractiveTui({
			tuiMode: "fullscreen",
			showHardwareCursor: false,
			logDirectory: ".",
			terminal,
		});
		const lifecycle = new TerminalLifecycle(() => renderer);
		const pending = Promise.withResolvers<void>();
		const drain = vi.spyOn(terminal, "drainInput").mockReturnValueOnce(pending.promise);
		renderer.start();
		try {
			const attempt = lifecycle.acquire();
			lifecycle.beginShutdown();
			renderer.quiesceForShutdown();
			pending.reject(new Error("drain failed"));
			await expect(attempt).rejects.toThrow("drain failed");
			expect(lifecycle.closing).toBe(true);
			expect([terminal.startCount, terminal.stopCount]).toEqual([1, 0]);
		} finally {
			renderer.stop({ preserveScreen: true });
			drain.mockRestore();
		}
	});

	it("keeps exclusive ownership until resume and rejects stale resumes", async () => {
		const terminal = new RecordingTerminal();
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: ".",
			terminal,
		});
		const lifecycle = new TerminalLifecycle(() => renderer);
		renderer.start();
		try {
			const pending = lifecycle.acquire();
			expect(lifecycle.active).toBe(false);
			await expect(lifecycle.acquire()).resolves.toBeUndefined();
			const first = await pending;
			expect(first).toBeDefined();
			await expect(lifecycle.acquire()).resolves.toBeUndefined();
			first?.resume();
			const second = await lifecycle.acquire();
			first?.resume();
			expect(lifecycle.beginShutdown()).toBe(true);
			expect(second?.signal.aborted).toBe(true);
			second?.resume();
			lifecycle.stop();
			await expect(lifecycle.acquire()).resolves.toBeUndefined();
			expect([terminal.startCount, terminal.stopCount]).toEqual([2, 2]);
		} finally {
			renderer.stop();
		}
	});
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
		const terminal = new RecordingTerminal(40, 8);
		const renderer = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: "/tmp",
			terminal,
		});
		let stableUi: TUI;
		const invalidatedModes: TuiMode[] = [];
		const component: Component & { focused: boolean } = {
			focused: false,
			render: () => createRenderFrame(["content"]),
			invalidate: () => invalidatedModes.push(stableUi.mode),
		};
		const view = { regularComponents: [component], fullscreenRoot: component };
		renderer.addChild(component);
		renderer.setFocus(component);

		const context = Object.assign(Object.create(InteractiveMode.prototype), {
			terminalLifecycle: new TerminalLifecycle(() => renderer),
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
		await terminal.waitForRender();

		expect(stableUi.mode).toBe("fullscreen");
		expect(context.renderer.children).toEqual([component]);
		expect(context.renderer.getFocusedComponent()).toBe(component);
		expect(component.focused).toBe(true);
		expect(invalidatedModes.length).toBeGreaterThan(0);
		expect(new Set(invalidatedModes)).toEqual(new Set(["fullscreen"]));
		expect([terminal.startCount, terminal.stopCount]).toEqual([2, 1]);
		expect(context.renderer.getRenderMetrics().frames).toBe(0);
		context.sessionRenderSuspension?.release();
		context.sessionRenderSuspension = undefined;
		await terminal.waitForRender();
		expect(context.renderer.getRenderMetrics().frames).toBeGreaterThan(0);

		const pending = context.terminalLifecycle.acquire();
		expect(prototype.switchTuiMode.call(context, "regular")).toBe(false);
		context.terminalLifecycle.beginShutdown();
		await expect(pending).resolves.toBeUndefined();
		expect(terminal.stopCount).toBe(1);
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
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
			{ widthPx: 20, heightPx: 20 },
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
			terminalLifecycle: new TerminalLifecycle(() => renderer),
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
			terminalLifecycle: new TerminalLifecycle(() => previousRenderer),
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
			"AAAA",
			"image/png",
			{ fallbackColor: (value) => value },
			{ maxWidthCells: 2 },
			{ widthPx: 20, heightPx: 20 },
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
});
