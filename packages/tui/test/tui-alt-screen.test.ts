import assert from "node:assert";
import { describe, it } from "node:test";
import { findAltScreenSearchMatches } from "../src/alt-screen-search.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { VirtualList, type VirtualListRow } from "../src/components/virtual-list.ts";
import { type Component, Container, type MouseEvent } from "../src/index.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { concatRenderFrames, createRenderFrame, type ImagePlacement, type RenderFrame } from "../src/render-frame.ts";
import { ProcessTerminal } from "../src/terminal.ts";
import {
	getCapabilities,
	getPreparedImageStats,
	hyperlink,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import { CURSOR_MARKER } from "../src/tui.ts";
import { TuiAltScreen, type TuiAltScreenOptions } from "../src/tui-alt-screen.ts";
import { encodeRgbaPng, solidPngBase64 } from "./test-png.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";

function noisyPngBase64(width: number, height: number): string {
	const data = new Uint8Array(width * height * 4);
	let state = 0x12345678;
	for (let i = 0; i < data.length; i += 4) {
		state = (state * 1664525 + 1013904223) >>> 0;
		data[i] = state & 0xff;
		data[i + 1] = (state >>> 8) & 0xff;
		data[i + 2] = (state >>> 16) & 0xff;
		data[i + 3] = 255;
	}
	return encodeRgbaPng(width, height, data).toString("base64");
}

function syntheticKittyPlacement(
	imageId: number,
	options: { top?: number; left?: number; columns?: number; rows?: number; decodedBytes?: number } = {},
): ImagePlacement {
	const columns = options.columns ?? 2;
	const rows = options.rows ?? 1;
	return {
		top: options.top ?? 0,
		left: options.left ?? 0,
		columns,
		rows,
		protocol: "kitty",
		imageId,
		hiddenTopRows: 0,
		contentKey: `kitty-${imageId}`,
		transmissionBytes: 1024,
		decodedBytes: options.decodedBytes ?? 100 * 50 * 4,
		renderSequence: (_hidden, vis, opts) =>
			opts?.placementOnly
				? `\x1b_Ga=p,q=2,C=1,i=${imageId},c=${columns},r=${vis}\x1b\\`
				: `\x1b_Ga=T,f=100,q=2,C=1,i=${imageId},c=${columns},r=${vis};AAAA\x1b\\`,
	};
}

class InputOverlay {
	focused = false;
	inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): RenderFrame {
		return createRenderFrame(["overlay"]);
	}

	invalidate(): void {}
}

class RecordingTerminal extends VirtualTerminal {
	readonly events: Array<{ type: "write"; data: string } | { type: "start" } | { type: "stop" }> = [];

	get writes(): string[] {
		return this.events.flatMap((event) => (event.type === "write" ? [event.data] : []));
	}

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.events.push({ type: "start" });
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.events.push({ type: "write", data });
		super.write(data);
	}

	override stop(): void {
		this.events.push({ type: "stop" });
		super.stop();
	}
}

interface ProcessTerminalTestInternals {
	inputHandler: ((data: string) => void) | undefined;
	resizeHandler: (() => void) | undefined;
	stdinBuffer: { destroy(): void } | undefined;
	stdinDataHandler: ((data: string) => void) | undefined;
	setupStdinBuffer(): void;
}

class RecordingProcessTerminal extends ProcessTerminal {
	readonly writes: string[] = [];
	private readonly testColumns: number;
	private readonly testRows: number;

	constructor(columns = 80, rows = 24) {
		super();
		this.testColumns = columns;
		this.testRows = rows;
	}

	override start(onInput: (data: string) => void, onResize: () => void): void {
		const internals = this as unknown as ProcessTerminalTestInternals;
		internals.inputHandler = onInput;
		internals.resizeHandler = onResize;
		internals.setupStdinBuffer();
	}

	override stop(): void {
		const internals = this as unknown as ProcessTerminalTestInternals;
		internals.stdinBuffer?.destroy();
		internals.stdinBuffer = undefined;
		internals.stdinDataHandler = undefined;
		internals.inputHandler = undefined;
		internals.resizeHandler = undefined;
	}

	override write(data: string): void {
		this.writes.push(data);
	}

	override get columns(): number {
		return this.testColumns;
	}

	override get rows(): number {
		return this.testRows;
	}

	override hideCursor(): void {
		this.write("\x1b[?25l");
	}

	override showCursor(): void {
		this.write("\x1b[?25h");
	}

	sendInput(data: string): void {
		const handler = (this as unknown as ProcessTerminalTestInternals).stdinDataHandler;
		assert.ok(handler, "ProcessTerminal input must be initialized");
		handler(data);
	}

	async waitForRender(): Promise<void> {
		await new Promise<void>((resolve) => process.nextTick(resolve));
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
	}
}

describe("TuiAltScreen", () => {
	it("renders a terminal-height viewport and preserves manual scroll position", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10"],
		);
		assert.strictEqual(tui.isFollowingOutput, true);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7"],
		);
		assert.strictEqual(tui.viewportTop, 3);
		assert.strictEqual(tui.isFollowingOutput, false);

		text.setText(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7"],
		);

		tui.stop();
	});

	it("keeps an explicit dock fixed while the transcript scrolls", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const dock = new VStack([new Text("editor", 0, 0), new Text("footer", 0, 0)]);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);

		// Wheel over the dock falls back to the primary transcript scroll view.
		terminal.sendInput("\x1b[<64;1;6M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 2", "line 3", "line 4", "line 5", "editor", "footer"],
		);
		assert.strictEqual(transcript.isFollowingEnd, false);

		transcriptText.setText(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 2", "line 3", "line 4", "line 5", "editor", "footer"],
		);

		tui.scrollToBottom();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10", "editor", "footer"],
		);
		tui.stop();
	});

	it("invalidates overlays with an explicit layout root", () => {
		const tui = new TuiAltScreen(new VirtualTerminal());
		const overlay = new Text("overlay", 0, 0);
		let invalidated = false;
		overlay.invalidate = () => {
			invalidated = true;
		};
		tui.setLayoutRoot(new Text("root", 0, 0));
		tui.showOverlay(overlay);

		tui.invalidate();

		assert.strictEqual(invalidated, true);
		tui.stop();
	});

	it("routes wheel input to the scroll view under the pointer", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const left = new ScrollView(new Text("a1\na2\na3\na4\na5\na6\na7", 0, 0), {
			follow: "end",
			primary: true,
		});
		const right = new ScrollView(new Text("b1\nb2\nb3\nb4\nb5\nb6\nb7", 0, 0), { follow: "end" });
		tui.setLayoutRoot(
			new HStack([
				{ component: left, basis: 10, shrink: 0 },
				{ component: right, basis: 10, shrink: 0 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;15;1M");
		await terminal.waitForRender();
		assert.strictEqual(left.scrollTop, 3);
		assert.strictEqual(right.scrollTop, 0);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["a4        b1", "a5        b2", "a6        b3", "a7        b4"],
		);
		tui.stop();
	});

	it("#2009 keeps the conversation visible until each complete first frame enters fullscreen", async () => {
		const terminal = new RecordingTerminal(40, 4);
		terminal.write("Earlier history\r\nQuestion\r\nCompleted reply\r\nEditor\r\nFooter");
		const viewport = await terminal.flushAndGetViewport();
		const history = terminal.getScrollBuffer();
		assert.deepStrictEqual(viewport, ["Question", "Completed reply", "Editor", "Footer"]);
		assert.deepStrictEqual(history, ["Earlier history", ...viewport]);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(new Text("Question\nDetails\nCompleted reply", 0, 0), { primary: true });
		const bar = "Transcript · esc close";
		tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, new Text(bar, 0, 0)]));

		for (let cycle = 0; cycle < 2; cycle++) {
			const lease = tui.suspendRendering();
			terminal.events.length = 0;
			tui.start();
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), viewport);
			assert.deepStrictEqual(terminal.getScrollBuffer(), history);
			assert.doesNotMatch(terminal.writes.join(""), /\x1b\[(?:\?1049h|2J|\?2026h)/);

			lease.release();
			const frame = firstPaint(tui, terminal);
			assert.ok(frame.startsWith("\x1b[?2026h\x1b[?1049h\x1b[?7l"));
			assert.match(frame, /\x1b\[2J.*Question.*Details.*Completed reply.*Transcript · esc close/s);
			assert.ok(frame.endsWith("\x1b[?25l\x1b[?2026l"));
			assert.deepStrictEqual(
				(await terminal.flushAndGetViewport()).map((line) => line.trimEnd()),
				["Question", "Details", "Completed reply", bar],
			);
			tui.renderNow(true);
			assert.strictEqual(terminal.writes.join("").match(/\x1b\[\?1049h/g)?.length, 1);
			tui.stop({ preserveScreen: true });
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), viewport);
			assert.deepStrictEqual(terminal.getScrollBuffer(), history);
		}
	});

	it("waits for the edited draft before painting the scheduled restart frame", async () => {
		const terminal = new RecordingTerminal(40, 4);
		const tui = new TuiAltScreen(terminal);
		const draft = new Text("original draft", 0, 0);
		tui.addChild(draft);
		tui.start();
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		terminal.events.length = 0;
		tui.resetRenderMetrics();

		tui.start();
		tui.requestRender(true);
		assert.strictEqual(tui.getRenderMetrics().frames, 0);
		assert.ok(!terminal.writes.join("").includes("\x1b[?1049h"));
		draft.setText("edited draft");
		await new Promise<void>((resolve) => process.nextTick(resolve));
		assert.strictEqual(tui.getRenderMetrics().frames, 1);
		assert.strictEqual(tui.getRenderMetrics().terminalWrites, 1);
		assert.ok(terminal.writes.some((write) => write.includes("\x1b[?1049h") && write.includes("edited draft")));
		assert.ok(!terminal.writes.join("").includes("original draft"));
		tui.stop({ preserveScreen: true });
	});

	it("restores callbacks, capabilities and cursor when stopped before entry, then restarts", (t) => {
		const capabilities = { images: "iterm2" as const, trueColor: true, hyperlinks: true };
		setCapabilities(capabilities);
		t.after(resetCapabilitiesCache);
		const focus = () => {};
		const attributes = () => {};
		const terminal = Object.assign(new RecordingTerminal(), { onFocusChange: focus, onDeviceAttributes: attributes });
		const hide = t.mock.method(terminal, "hideCursor");
		const show = t.mock.method(terminal, "showCursor");
		const tui = new TuiAltScreen(terminal);
		tui.start();
		assert.strictEqual(getCapabilities().images, null);
		assert.notStrictEqual(terminal.onFocusChange, focus);
		assert.notStrictEqual(terminal.onDeviceAttributes, attributes);
		assert.strictEqual(hide.mock.callCount(), 0);
		tui.stop({ preserveScreen: true, exitTranscript: () => assert.fail("must preserve the main screen") });
		assert.strictEqual(terminal.onFocusChange, focus);
		assert.strictEqual(terminal.onDeviceAttributes, attributes);
		assert.deepStrictEqual(getCapabilities(), capabilities);
		assert.strictEqual(show.mock.callCount(), 1);
		assert.doesNotMatch(terminal.writes.join(""), /\x1b\[\?(?:1049|2026|1006|7)[hl]/);

		tui.start();
		firstPaint(tui, terminal);
		tui.stop({ preserveScreen: true });
		assert.ok(terminal.writes.join("").includes("\x1b[?1049l"));
		assert.deepStrictEqual(getCapabilities(), capabilities);
	});

	it("discards the entry buffer if stopped while preparing the first frame's images", () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const image = {
			...syntheticKittyPlacement(1),
			renderSequence: () => {
				tui.stop({ preserveScreen: true });
				return null;
			},
		};
		tui.addChild({ render: () => createRenderFrame(["image"], [image]), invalidate: () => {} });
		tui.start();
		tui.renderNow();
		assert.ok(terminal.events.some((event) => event.type === "stop"));
		assert.doesNotMatch(terminal.writes.join(""), /\x1b\[\?(?:1049|2026)[hl]/);
	});

	it("enables mouse reporting after terminal input initialization on startup and restart", () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal);
		try {
			for (let cycle = 0; cycle < 2; cycle++) {
				const eventCount = terminal.events.length;
				tui.start();
				tui.renderNow();
				const events = terminal.events.slice(eventCount);
				const startIndex = events.findIndex((event) => event.type === "start");
				assert.ok(startIndex >= 0);
				for (const mode of [1000, 1002, 1006]) {
					const mouseEnableIndex = events.findIndex(
						(event) => event.type === "write" && event.data.includes(`\x1b[?${mode}h`),
					);
					assert.ok(mouseEnableIndex > startIndex, `mouse mode ${mode} must be enabled after input setup`);
				}
				tui.stop({ preserveScreen: true });
			}
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("does not enable mouse reporting when mouse capture is disabled", () => {
		const terminal = new RecordingTerminal();
		const tui = new TuiAltScreen(terminal, undefined, undefined, { mouse: false });
		try {
			tui.start();
			tui.renderNow();
			assert.ok(
				terminal.events.every(
					(event) => event.type !== "write" || !/\x1b\[\?(?:1000|1002|1003|1006)h/.test(event.data),
				),
			);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("uses button-motion tracking inside terminal multiplexers", () => {
		const environmentKeys = ["TMUX", "ZELLIJ", "STY", "TERM"] as const;
		const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
		try {
			for (const key of environmentKeys) delete process.env[key];
			process.env["TERM"] = "xterm-256color";
			const directTerminal = new RecordingTerminal();
			const directTui = new TuiAltScreen(directTerminal);
			directTui.start();
			directTui.renderNow();
			const directWrites = directTerminal.writes.join("");
			assert.ok(directWrites.includes("\x1b[?1003h"));
			directTui.stop();

			const multiplexers = [
				{ name: "tmux environment", environment: { TMUX: "/tmp/tmux/default,1,0" } },
				{ name: "tmux TERM", environment: { TERM: "tmux-256color" } },
				{ name: "Zellij environment", environment: { ZELLIJ: "0" } },
				{ name: "Screen environment", environment: { STY: "123.session" } },
				{ name: "Screen TERM", environment: { TERM: "screen-256color" } },
			];
			for (const { name, environment } of multiplexers) {
				for (const key of environmentKeys) delete process.env[key];
				for (const [key, value] of Object.entries(environment)) process.env[key] = value;
				const terminal = new RecordingTerminal();
				const tui = new TuiAltScreen(terminal);
				tui.start();
				tui.renderNow();
				const writes = terminal.writes.join("");
				assert.ok(writes.includes("\x1b[?1002h"), `${name} should enable button-motion tracking`);
				assert.ok(!writes.includes("\x1b[?1003h"), `${name} should not enable all-motion tracking`);
				assert.ok(writes.includes("\x1b[?1006h"), `${name} should enable SGR mouse encoding`);
				tui.stop();
			}
		} finally {
			for (const key of environmentKeys) {
				const value = previousEnvironment.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("invokes the right-click paste handler only on Windows", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(platformDescriptor);
		const terminal = new VirtualTerminal();
		let pasteCount = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onRightClickPaste: () => {
				pasteCount += 1;
			},
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			tui.start();
			terminal.sendInput("\x1b[<2;1;1M");
			terminal.sendInput("\x1b[<2;1;1m");
			assert.strictEqual(pasteCount, 1);

			Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);
		} finally {
			tui.stop();
			Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	it("drags a visible scrollbar thumb and keeps it visible until release", async (t) => {
		// Mocked timers keep the 50 ms hide timer from racing the assertions on slow runners (#663).
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const advance = async (ms: number): Promise<void> => {
			for (let elapsed = 0; elapsed < ms; elapsed++) {
				await new Promise<void>((resolve) => setImmediate(resolve));
				t.mock.timers.tick(1);
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
		};
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{
				primary: true,
				scrollbar: "auto",
				scrollbarHideDelayMs: 50,
			},
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await advance(20);
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		terminal.sendInput("\x1b[<65;10;1M");
		await advance(20);
		assert.strictEqual(scrollView.scrollTop, 3);
		assert.strictEqual(scrollView.isScrollbarVisible, true);

		terminal.sendInput("\x1b[<0;10;2M");
		await advance(90);
		assert.strictEqual(scrollView.isScrollbarVisible, true);

		terminal.sendInput("\x1b[<32;10;4M");
		await advance(20);
		assert.strictEqual(scrollView.scrollTop, 15);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 16", "line 17", "line 18", "line 19", "line 20"],
		);

		terminal.sendInput("\x1b[<0;10;4m");
		await advance(20);
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		await advance(70);
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		terminal.sendInput("\x1b[<35;9;4M");
		await advance(70);
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		terminal.sendInput("\x1b[<64;10;4M");
		await advance(20);
		assert.strictEqual(scrollView.scrollTop, 12);
		await advance(70);
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		terminal.sendInput("\x1b[<35;9;5M");
		await advance(70);
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("keeps the scrollbar column selectable while the thumb is hidden", async () => {
		const terminal = new RecordingTerminal(10, 2);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(new Text("123456789A\nabcdefghij\nmore\nlines", 0, 0), {
			scrollbar: "auto",
		});
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		terminal.sendInput("\x1b[<0;10;1M");
		terminal.sendInput("\x1b[<32;10;2M");
		terminal.sendInput("\x1b[<0;10;2m");
		await terminal.waitForRender();

		const expected = `\x1b]52;c;${Buffer.from("A\nabcdefghij").toString("base64")}\x07`;
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes(expected)),
			JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
		);
		tui.stop();
	});

	it("chains unused wheel delta to an outer scroll view", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0));
		const outer = new ScrollView(
			new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
			{ primary: true },
		);
		tui.setLayoutRoot(outer);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 3);
		assert.strictEqual(outer.scrollTop, 0);

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 2);
		tui.stop();
	});

	it("contains unused wheel delta inside a nested scroll view", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0), { overscroll: "contain" });
		const outer = new ScrollView(
			new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
			{ primary: true },
		);
		tui.setLayoutRoot(outer);
		tui.start();
		await terminal.waitForRender();

		inner.scrollToEnd();
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 0);

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 0);
		tui.stop();
	});

	it("supports configurable keyboard viewport navigation with four rows of page overlap", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[57421u");
		terminal.sendInput("\x1b[57421;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[57422u");
		terminal.sendInput("\x1b[57422;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		terminal.sendInput("\x1bOH");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1bOF");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		tui.stop();
	});

	it("routes paging keys to focused dedicated layouts without a primary scroll view", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const selector = new InputOverlay();
		tui.setLayoutRoot(new VStack([{ component: selector, grow: 1, shrink: 1, minSize: 0 }]));
		tui.setFocus(selector);
		tui.start();
		await terminal.waitForRender();

		const keys = ["\x1b[5~", "\x1b[6~"];
		for (const key of keys) terminal.sendInput(key);
		await terminal.waitForRender();

		assert.deepStrictEqual(selector.inputs, keys);
		tui.stop();
	});

	it("searches normalized rendered transcript text across rows", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["alpha QUICK", "brown fox"], "quick brown"), [
			{
				segments: [
					{ row: 0, startCol: 6, endCol: 11 },
					{ row: 1, startCol: 0, endCol: 5 },
				],
			},
		]);
	});

	it("uses configured styles for current and non-current search matches", async () => {
		const terminal = new RecordingTerminal(60, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			searchMatchStyle: (text) => `\x1b[41m${text}\x1b[49m`,
			searchCurrentMatchStyle: (text) => `\x1b[42m${text}\x1b[49m`,
		});
		tui.addChild(new Text("needle first\nmiddle\nneedle second\nend", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[42mneedle\x1b[49m")),
		);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[41mneedle\x1b[49m")),
		);
		tui.stop();
	});

	it("searches the transcript with Ctrl+Shift+F and restores editor focus on close", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(
			Array.from({ length: 12 }, (_, index) => {
				if (index === 4) return "line 5 needle one";
				if (index === 9) return "line 10 needle two";
				return `line ${index + 1}`;
			}).join("\n"),
			0,
			0,
		);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => createRenderFrame(["editor"]),
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript") && line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));
		assert.deepStrictEqual(editorInputs, []);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[1;7mneedle\x1b[22;27m")),
		);

		for (let index = 0; index < 6; index++) terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.ok(terminal.getViewport().some((line) => line.includes("> needle")));

		terminal.sendInput("\x07");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript") && line.includes("1/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 5 needle one")));

		terminal.sendInput("\x1b[103;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript") && line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));

		terminal.sendInput("\x1b");
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("Find transcript")));
		assert.deepStrictEqual(editorInputs, ["x"]);

		tui.stop();
	});

	it("scrolls the transcript by half a page with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x15");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 15);

			terminal.sendInput("\x04");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("scrolls the transcript by one line with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.lineUp": "ctrl+y",
				"tui.altScreen.lineDown": "ctrl+e",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x19");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 19);

			terminal.sendInput("\x05");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("routes Ctrl-modified viewport navigation to the focused component", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => createRenderFrame(["editor"]),
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1bOH");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.deepStrictEqual(editorInputs, []);

		const modifiedInputs = ["\x1b[1;5H", "\x1b[1;5F", "\x1b[5;5~", "\x1b[6;5~", "\x1b[57423;5u"];
		for (const input of modifiedInputs) terminal.sendInput(input);
		terminal.sendInput("\x1b[57423;5:3u");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.deepStrictEqual(editorInputs, modifiedInputs);

		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 1);
		assert.deepStrictEqual(editorInputs, modifiedInputs);

		tui.stop();
	});

	it("jumps between OSC 133 semantic prompt markers", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[1, 2, 3, 4].flatMap((message) => [`${OSC133_ZONE_START}message ${message}`, "detail"]).join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);

		terminal.sendInput("\x1b[57419;6u");
		terminal.sendInput("\x1b[57419;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6A");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 2");

		terminal.sendInput("\x1b[57420;6u");
		terminal.sendInput("\x1b[57420;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(terminal.getViewport()[1]?.trimEnd(), "message 4");
		assert.strictEqual(tui.isFollowingOutput, true);

		tui.stop();
	});

	it("does not emit Kitty graphics commands or OSC 133 zones in iTerm2", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			tui.addChild({
				render: () => createRenderFrame(["\x1b]133;B\x07\x1b]133;C\x07\x1b]133;A\x07content"]),
				invalidate: () => {},
			});
			tui.addChild(
				new Image(
					solidPngBase64(10, 10),
					"image/png",
					{ fallbackColor: (value) => value },
					{ filename: "example.png" },
				),
			);
			tui.start();
			await terminal.waitForRender();
			const fullscreenEvents = terminal.events.slice();
			tui.stop();
			assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b_G")));
			assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]133;")));
			assert.ok(
				fullscreenEvents.every((event) => event.type !== "write" || !event.data.includes("\x1b]1337;File=")),
			);
			assert.ok(fullscreenEvents.some((event) => event.type === "write" && event.data.includes("[Image:")));
		} finally {
			resetCapabilitiesCache();
		}
	});

	for (const exit of ["document", "exit transcript"] as const) {
		it(`draws iTerm2 images in the ${exit} written to the main screen`, async () => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
			try {
				const terminal = new RecordingTerminal(20, 3);
				const tui = new TuiAltScreen(terminal);
				const image = new Image(
					solidPngBase64(10, 10),
					"image/png",
					{ fallbackColor: (value) => value },
					{ filename: "example.png" },
				);
				// A parent that caches its frame, as transcript rows do: fullscreen caches the fallback.
				let cached: { width: number; frame: RenderFrame } | undefined;
				const row = {
					render: (width: number) => {
						if (cached?.width !== width) cached = { width, frame: image.render(width) };
						return cached.frame;
					},
					invalidate: () => {
						cached = undefined;
						image.invalidate();
					},
				};
				tui.addChild(row);
				tui.start();
				await terminal.waitForRender();
				assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("[Image:")));
				const eventsBefore = terminal.events.length;
				tui.stop(exit === "exit transcript" ? { exitTranscript: (width) => [row.render(width)] } : {});

				const writes = terminal.events
					.slice(eventsBefore)
					.flatMap((event) => (event.type === "write" ? [event.data] : []));
				const exitIndex = writes.findIndex((data) => data.includes("\x1b[?1049l"));
				assert.ok(exitIndex >= 0);
				const mainScreen = writes.slice(exitIndex).join("");
				assert.ok(mainScreen.includes("\x1b]1337;File="), JSON.stringify(mainScreen));
				assert.ok(!mainScreen.includes("[Image:"), JSON.stringify(mainScreen));
			} finally {
				resetCapabilitiesCache();
			}
		});
	}

	it("clears stale iTerm2 image placements when they leave the viewport", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const placement: ImagePlacement = {
				top: 0,
				left: 0,
				columns: 2,
				rows: 3,
				protocol: "iterm2",
				hiddenTopRows: 0,
				contentKey: "iterm2-test",
				renderSequence: (hidden, vis) =>
					hidden === 0 && vis === 3 ? "\x1b]1337;File=inline=1;width=2;height=auto:AAAA\x07" : null,
			};
			tui.addChild({
				render: () => createRenderFrame(["", "", "", "after", "more", "end"], [placement]),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();
			tui.scrollToTop();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			tui.scrollBy(1);
			await terminal.waitForRender();
			assert.ok(
				terminal.events.slice(eventCount).some((event) => event.type === "write" && event.data.includes("\x1b[2J")),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("clears stale Sixel raster content while retaining text-only differential renders", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 3, [255, 0, 0, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			let showImage = true;
			let lines = ["gone", "middle", "end"];
			tui.addChild({
				render: (width) => (showImage ? image.render(width) : createRenderFrame(lines)),
				invalidate: () => image.invalidate(),
			});
			tui.start();
			await terminal.waitForRender();
			const initialRender = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(initialRender.lastIndexOf("\x1b[2K") < initialRender.indexOf("\x1bP0;1;0q"));

			let eventCount = terminal.events.length;
			showImage = false;
			tui.requestRender();
			await terminal.waitForRender();
			const imageRemoval = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(imageRemoval.includes("\x1b[2J"));
			assert.ok(imageRemoval.includes("gone"));
			assert.ok(imageRemoval.includes("middle"));
			assert.ok(imageRemoval.includes("end"));

			eventCount = terminal.events.length;
			lines = ["gone", "changed", "end"];
			tui.requestRender();
			await terminal.waitForRender();
			const textChange = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(!textChange.includes("\x1b[2J"));
			assert.ok(textChange.includes("changed"));
			assert.strictEqual(getPreparedImageStats().images, 1);
			tui.stop();
			assert.strictEqual(getPreparedImageStats().images, 0);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("repaints a Sixel image when text inside its span changes, but updates right-of-image scrollbars in place", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 3, [255, 0, 0, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			let rowLines = ["", "", ""];
			tui.addChild({
				render: (width) => createRenderFrame(rowLines, image.render(width).images),
				invalidate: () => image.invalidate(),
			});
			tui.start();
			await terminal.waitForRender();

			// Updating a column strictly to the right of the Sixel image (like a scrollbar) must NOT clear or resend Sixel.
			let eventCount = terminal.events.length;
			rowLines = ["", `${" ".repeat(19)}\x1b[48;5;8m \x1b[49m`, ""];
			tui.requestRender();
			await terminal.waitForRender();
			const scrollbarWrite = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(!scrollbarWrite.includes("\x1b[2J"), "right-of-image update must not clear screen");
			assert.ok(!scrollbarWrite.includes("\x1bP0;1;0q"), "right-of-image update must not resend Sixel");
			assert.ok(scrollbarWrite.includes("\x1b[2;3H\x1b[0m\x1b[0K"), "partial row update starts right of Sixel");

			// Updating text inside the Sixel span clears and repaints Sixel after the text.
			eventCount = terminal.events.length;
			rowLines = ["", "Working...", ""];
			tui.requestRender();
			await terminal.waitForRender();
			const redraw = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(redraw.includes("\x1b[2J"));
			assert.ok(redraw.includes("Working..."));
			assert.ok(redraw.lastIndexOf("\x1bP0;1;0q") > redraw.indexOf("Working..."));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("occludes underlying images when a modal overlay overlaps them and restores them on hide", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(4, 3, [255, 0, 0, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 4, maxHeightCells: 3 },
			);
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot(image);
			tui.start();
			await terminal.waitForRender();

			let eventCount = terminal.events.length;
			const handle = tui.showOverlay(new Text("modal", 0, 0), { anchor: "top-left", width: 10 });
			await terminal.waitForRender();
			const overlayWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(overlayWrites.includes("\x1b[2J"));
			assert.ok(overlayWrites.includes("modal"));
			assert.ok(!overlayWrites.includes("\x1bP0;1;0q"), "occluded image must not paint over overlay");

			eventCount = terminal.events.length;
			handle.hide();
			await terminal.waitForRender();
			const restoredWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(restoredWrites.includes("\x1bP0;1;0q"), "underlying image returns after overlay hides");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("crops a Sixel image whose first line is above the viewport", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 4 });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const image = new Image(
				solidPngBase64(2, 12, [0, 0, 255, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			tui.addChild({
				render: (width) =>
					concatRenderFrames([
						createRenderFrame(["before"]),
						image.render(width),
						createRenderFrame(["after", "end"]),
					]),
				invalidate: () => image.invalidate(),
			});
			tui.start();
			await terminal.waitForRender();

			assert.strictEqual(tui.viewportTop, 3);
			const writes = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(writes.includes("\x1bP0;1;0q"));
			assert.ok(writes.includes('"1;1;2;4'));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("rebuilds clipped Sixel images after stop and restart", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const terminal = new RecordingTerminal(20, 2);
			const tui = new TuiAltScreen(terminal);
			const image = new Image(
				solidPngBase64(2, 3, [0, 0, 255, 255]),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			tui.setLayoutRoot(image);
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(getPreparedImageStats().images, 1);

			tui.stop({ preserveScreen: true });
			assert.strictEqual(getPreparedImageStats().images, 0);
			const eventCount = terminal.events.length;

			tui.start();
			await terminal.waitForRender();
			const restartWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.strictEqual(getPreparedImageStats().images, 1);
			assert.ok(restartWrites.includes("\x1bP0;1;0q"));
			assert.ok(restartWrites.includes('"1;1;2;2'));
			tui.stop({ preserveScreen: true });
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("crops a Kitty image whose first line is above the viewport", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const image = new Image(
				solidPngBase64(20, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3, imageId: 123 },
			);
			tui.addChild({
				render: (width) =>
					concatRenderFrames([
						createRenderFrame(["before"]),
						image.render(width),
						createRenderFrame(["after", "end"]),
					]),
				invalidate: () => image.invalidate(),
			});
			tui.start();
			await terminal.waitForRender();

			assert.strictEqual(tui.viewportTop, 3);
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes("i=123") && event.data.includes("y=20,h=10"),
				),
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("reuses moved Kitty images without dropping HStack siblings", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const label = new Text("left", 0, 0);
			const image = new Image(
				noisyPngBase64(64, 64),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6, maxHeightCells: 3 },
			);
			const header = new Text("header", 0, 0);
			const row = new HStack([
				{ component: label, basis: 10 },
				{ component: image, basis: 10 },
			]);
			tui.setLayoutRoot(
				new VStack([
					{ component: header, basis: "auto" },
					{ component: row, basis: 4 },
				]),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			label.setText("changed");
			header.setText("header\nsecond");
			tui.requestRender();
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(redrawWrites.length < 2000, `expected placement-only redraw, got ${redrawWrites.length} bytes`);
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "changed"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("does not publish a Kitty upload from a discarded entry frame", async (t) => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const image = syntheticKittyPlacement(42);
		const replacement = { render: () => createRenderFrame(["next"], [image]), invalidate() {} };
		const aborted: ImagePlacement = {
			...image,
			renderSequence(...args) {
				tui.setLayoutRoot(replacement);
				return image.renderSequence(...args);
			},
		};
		tui.setLayoutRoot({ render: () => createRenderFrame(["discard"], [aborted]), invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "next");
		assert.deepEqual(terminal.writes.join("").match(/a=[Tp],/g), ["a=T,"]);
		tui.setLayoutRoot({ render: () => createRenderFrame(["moved"], [{ ...image, left: 2 }]), invalidate() {} });
		await terminal.waitForRender();
		assert.deepEqual(terminal.writes.join("").match(/a=[Tp],/g), ["a=T,", "a=p,"]);
	});

	it("repaints text and uploads Kitty data again after a failed frame write", async (t) => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const image = syntheticKittyPlacement(42, { top: 1 });
		let text = "original";
		tui.setLayoutRoot({ render: () => createRenderFrame([text, "xx"], [image]), invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		assert.ok(terminal.writes.join("").includes("a=T,"));
		const write = terminal.write.bind(terminal);
		terminal.write = (data) => {
			write(data);
			if (data.includes("interrupted")) throw new Error("write failed");
		};
		text = "interrupted";
		assert.throws(() => tui.renderNow(), /write failed/);
		assert.equal((await terminal.flushAndGetViewport())[0], "interrupted");
		// The last good frame matches what we want, but the terminal may have received the failed write.
		const start = terminal.writes.length;
		text = "original";
		tui.requestRender();
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "original");
		const retry = terminal.writes.slice(start).join("");
		assert.ok(retry.includes("\x1b[2J"));
		assert.deepEqual(retry.match(/a=[Tp],/g), ["a=T,"]);
		assert.doesNotMatch(retry, /\x1b\[\?(?:1049h|1006h)/);
	});

	it("keeps an uploaded Kitty image when its eviction frame is discarded", async (t) => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const image = syntheticKittyPlacement(1, { decodedBytes: 65 * 1024 * 1024 });
		tui.setLayoutRoot({ render: () => createRenderFrame(["first"], [image]), invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		const other = syntheticKittyPlacement(2);
		const aborted: ImagePlacement = {
			...other,
			renderSequence(...args) {
				tui.setLayoutRoot({ render: () => createRenderFrame(["back"], [{ ...image, left: 2 }]), invalidate() {} });
				return other.renderSequence(...args);
			},
		};
		tui.setLayoutRoot({ render: () => createRenderFrame(["discard"], [aborted]), invalidate() {} });
		await terminal.waitForRender();
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "back");
		assert.deepEqual(terminal.writes.join("").match(/a=[Tp],/g), ["a=T,", "a=p,"]);
	});

	it("retains recently offscreen Kitty images for placement-only reuse", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const imageId = 321;
			const placement = syntheticKittyPlacement(imageId);
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => createRenderFrame(["", "after"], [placement]),
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			tui.scrollBy(1);
			await terminal.waitForRender();
			tui.scrollBy(-1);
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!reentryWrites.includes("\x1b_Ga=T"));
			assert.ok(!reentryWrites.includes(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts the least recently visible Kitty image when the cache is full", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 500;
			const placements = Array.from({ length: 18 }, (_, index) =>
				syntheticKittyPlacement(firstImageId + index, { top: index }),
			);
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () =>
							createRenderFrame(
								Array.from({ length: 18 }, () => ""),
								placements,
							),
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < placements.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);

			const eventCount = terminal.events.length;
			tui.scrollToTop();
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=T"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts offscreen Kitty images when decoded raster memory exceeds the cache quota", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 600;
			const placements = Array.from({ length: 4 }, (_, index) =>
				syntheticKittyPlacement(firstImageId + index, { top: index, decodedBytes: 3840 * 2160 * 4 }),
			);
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () =>
							createRenderFrame(
								Array.from({ length: 4 }, () => ""),
								placements,
							),
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < placements.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("opens an OSC 8 hyperlink with specific or generic release codes, but not on drag", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const openedUrls: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			openUrl: (url) => openedUrls.push(url),
		});
		const url = "https://example.com/path?q=1";
		const belUrl = "https://example.com/bel";
		const emojiUrl = "https://example.com/emoji";
		tui.addChild(
			new Text(
				`${hyperlink("link", url)}\n\x1b]8;;${belUrl}\x07link\x1b]8;;\x07\n${hyperlink("🙂", emojiUrl)}`,
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<3;2;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url]);

		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl]);

		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<0;2;3m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		tui.stop();
	});

	it("selects visible text with the mouse and copies it with OSC 52 after a generic release", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("\x1b[1mal\x1b[0mpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<3;4;2m");
		await terminal.waitForRender();

		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from("alpha\nbeta").toString("base64")}\x07`;
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.ok(
			clipboardWrites.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(clipboardWrites),
		);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("al\x1b[0m\x1b[7mpha")),
			"selection inverse must be reapplied after a reset inside the selection",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("uses an injected copySelection handler instead of OSC 52 and reports success", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("flashes an error when the injected copySelection handler fails", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async () => false,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.ok(terminal.getViewport().some((line) => line.includes("Copy failed")));
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);

		tui.stop();
	});

	it("does not append whitespace to double-click word highlighting", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;3;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo\x1b[27m")));
		tui.stop();
	});

	it("highlights a complete whitespace segment during a word drag", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo  \x1b[27m")));
		tui.stop();
	});

	it("selects whole words on double click, extends word drags, and selects lines on triple click", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("zero alpha beta\ngamma delta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// The second click lands on a different character in alpha.
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		terminal.sendInput("\x1b[<0;10;1M");
		terminal.sendInput("\x1b[<0;10;1m");
		await terminal.waitForRender();
		const alpha = `\x1b]52;c;${Buffer.from("alpha").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(alpha)));

		// A double-click drag includes each word touched, rather than partial words.
		terminal.sendInput("\x1b[<0;12;1M");
		terminal.sendInput("\x1b[<0;12;1m");
		terminal.sendInput("\x1b[<0;14;1M");
		terminal.sendInput("\x1b[<32;3;2M");
		terminal.sendInput("\x1b[<0;3;2m");
		await terminal.waitForRender();
		const words = `\x1b]52;c;${Buffer.from("beta\ngamma").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(words)));

		terminal.sendInput("\x1b[<0;7;2M");
		terminal.sendInput("\x1b[<0;7;2m");
		terminal.sendInput("\x1b[<0;9;2M");
		terminal.sendInput("\x1b[<0;9;2m");
		terminal.sendInput("\x1b[<0;11;2M");
		terminal.sendInput("\x1b[<0;11;2m");
		await terminal.waitForRender();
		const line = `\x1b]52;c;${Buffer.from("gamma delta").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(line)));

		tui.stop();
	});

	it("cleans up active selection through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(20, 4);
		const existingFocusChanges: boolean[] = [];
		const existingFocusCallback = (focused: boolean) => existingFocusChanges.push(focused);
		terminal.onFocusChange = existingFocusCallback;
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		await terminal.waitForRender();
		const focusLossWriteCount = terminal.writes.length;

		terminal.sendInput("\x1b[O");
		await terminal.waitForRender();
		const focusLossWrites = terminal.writes.slice(focusLossWriteCount).join("");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		const copiedAfterFocusLoss = terminal.writes.some((write) => write.includes("\x1b]52;c;"));

		tui.stop();
		assert.deepStrictEqual(existingFocusChanges, [false]);
		assert.strictEqual(terminal.onFocusChange, existingFocusCallback);
		assert.ok(focusLossWrites.includes("alpha"));
		assert.ok(focusLossWrites.includes("beta"));
		assert.ok(!focusLossWrites.includes("\x1b[7m"));
		assert.strictEqual(copiedAfterFocusLoss, false);
	});

	it("stops selection auto-scroll through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 6);

		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		await new Promise((resolve) => setTimeout(resolve, 80));
		const viewportTopAtFocusLoss = tui.viewportTop;
		terminal.sendInput("\x1b[O");
		await new Promise((resolve) => setTimeout(resolve, 130));
		const viewportTopAfterFocusLoss = tui.viewportTop;

		tui.stop();
		assert.ok(viewportTopAtFocusLoss < 6);
		assert.strictEqual(viewportTopAfterFocusLoss, viewportTopAtFocusLoss);
	});

	it("stops scrollbar dragging through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;10;1M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 3);
		terminal.sendInput("\x1b[<0;10;2M");
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[<32;10;4M");
		await terminal.waitForRender();
		const scrollTopAfterOrphanedDrag = scrollView.scrollTop;
		terminal.sendInput("\x1b[<0;10;4m");

		tui.stop();
		assert.strictEqual(scrollTopAfterOrphanedDrag, 3);
	});

	it("clears scrollbar hover through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto", scrollbarHideDelayMs: 50 },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;10;1M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		terminal.sendInput("\x1b[O");
		await new Promise((resolve) => setTimeout(resolve, 70));
		const visibleAfterFocusLoss = scrollView.isScrollbarVisible;

		tui.stop();
		assert.strictEqual(visibleAfterFocusLoss, false);
	});

	it("cancels pressed hyperlinks through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(20, 1);
		const openedUrls: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			openUrl: (url) => openedUrls.push(url),
		});
		tui.addChild(new Text(hyperlink("link", "https://example.com"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();

		tui.stop();
		assert.deepStrictEqual(openedUrls, []);
	});

	it("resets click counting through ProcessTerminal semantic focus loss", async () => {
		const terminal = new RecordingProcessTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha beta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		const copiedAfterFocusLoss = terminal.writes.some((write) => write.includes("\x1b]52;c;"));

		tui.stop();
		assert.strictEqual(copiedAfterFocusLoss, false);
	});

	it("preserves a ProcessTerminal focus callback across TUI restarts", () => {
		const terminal = new RecordingProcessTerminal();
		const focusChanges: boolean[] = [];
		const callbackReceivers: unknown[] = [];
		function existingFocusCallback(this: unknown, focused: boolean): void {
			callbackReceivers.push(this);
			focusChanges.push(focused);
		}
		terminal.onFocusChange = existingFocusCallback;
		const tui = new TuiAltScreen(terminal);

		tui.start();
		terminal.sendInput("\x1b[O");
		tui.stop();
		assert.strictEqual(terminal.onFocusChange, existingFocusCallback);

		tui.start();
		terminal.sendInput("\x1b[I");
		tui.stop();
		assert.strictEqual(terminal.onFocusChange, existingFocusCallback);
		assert.deepStrictEqual(focusChanges, [false, true]);
		assert.ok(callbackReceivers.every((receiver) => receiver === terminal));
	});

	it("does not repaint idle or zero-width selections on focus loss", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const writeCount = () => terminal.events.filter((event) => event.type === "write").length;
		const clipboardWriteCount = () =>
			terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;")).length;

		const idleWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), idleWriteCount);

		// A completed click leaves a zero-width anchor, but later orphaned drag/release events must not extend it.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);

		// Losing focus after a press without a drag cancels the press without repainting.
		terminal.sendInput("\x1b[<0;1;3M");
		await terminal.waitForRender();
		const pressedWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), pressedWriteCount);
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004h")));

		tui.stop();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004l")));
	});

	it("clears an active visible selection on focus loss and ignores orphan events", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		await terminal.waitForRender();
		const focusLossEventCount = terminal.events.length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		const focusLossWrites = terminal.events
			.slice(focusLossEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(focusLossWrites.includes("alpha"));
		assert.ok(focusLossWrites.includes("beta"));
		assert.ok(!focusLossWrites.includes("\x1b[7m"));

		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("retains a completed visible selection across focus changes", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		const completedWriteCount = terminal.events.filter((event) => event.type === "write").length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, completedWriteCount);

		const redrawEventCount = terminal.events.length;
		tui.renderNow(true);
		const redrawWrites = terminal.events
			.slice(redrawEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(redrawWrites.includes("alpha"));
		assert.ok(redrawWrites.includes("beta"));
		assert.ok(redrawWrites.includes("\x1b[7m"));
		tui.stop();
	});

	it("stacks flash messages and collapses them as they expire", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
		tui.start();
		await terminal.waitForRender();

		tui.flash("First", 80);
		tui.flash("Second", 500);
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" First "));
		assert.ok(viewport[1]?.endsWith(" Second "));

		await new Promise((resolve) => setTimeout(resolve, 100));
		await terminal.waitForRender();
		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" Second "));
		assert.ok(!viewport.some((line) => line.includes("First")));

		tui.stop();
	});

	it("auto-scrolls and extends a drag selection held at the viewport edge", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 6);

		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		t.mock.timers.tick(100);
		await terminal.waitForRender();

		const selectionTop = tui.viewportTop;
		assert.strictEqual(selectionTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "line 5");
		// A third tick changes scrollTop, but the release still targets the painted top line.
		t.mock.timers.tick(50);
		assert.strictEqual(tui.viewportTop, 3);
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();

		const selectedLines = Array.from({ length: 8 - selectionTop }, (_, index) => `line ${selectionTop + index + 1}`);
		selectedLines.push("l");
		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from(selectedLines.join("\n")).toString("base64")}\x07`;
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
		);
		tui.stop();
	});

	it("snaps mouse selection to CJK, emoji, and combining grapheme boundaries", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("A界🙂éZ", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const wideSelection = `\x1b]52;c;${Buffer.from("界🙂").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;3;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			1,
		);

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			2,
		);

		const combiningSelection = `\x1b]52;c;${Buffer.from("éZ").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		terminal.sendInput("\x1b[<0;7;1m");
		await terminal.waitForRender();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(combiningSelection)));

		tui.stop();
	});

	it("ignores horizontal trackpad wheel events", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<66;1;1M");
		terminal.sendInput("\x1b[<67;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		tui.stop();
	});

	it("restores keyboard state before leaving alt mode and prints the full document", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first\nsecond\nthird\nfourth\nfifth\nsixth", 0, 0));
		tui.start();
		await terminal.waitForRender();
		tui.stop();

		const startIndex = terminal.events.findIndex((event) => event.type === "start");
		const altScreenEnterIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049h"),
		);
		const stopIndex = terminal.events.findIndex((event) => event.type === "stop");
		const mouseDisableIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1006l"),
		);
		const mainScreenRestoreIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049l"),
		);
		assert.ok(startIndex >= 0 && startIndex < altScreenEnterIndex);
		assert.ok(mouseDisableIndex >= 0 && mouseDisableIndex < stopIndex);
		assert.ok(mainScreenRestoreIndex > stopIndex);

		const restoreEvent = terminal.events[mainScreenRestoreIndex];
		assert.strictEqual(restoreEvent?.type, "write");
		if (restoreEvent?.type === "write") {
			assert.ok(restoreEvent.data.includes("first"));
			assert.ok(restoreEvent.data.includes("second"));
			assert.ok(restoreEvent.data.includes("third"));
			assert.ok(restoreEvent.data.includes("fourth"));
			assert.ok(restoreEvent.data.includes("fifth"));
			assert.ok(restoreEvent.data.includes("sixth"));
			assert.ok(restoreEvent.data.indexOf("first") < restoreEvent.data.indexOf("sixth"));
		}
	});

	it("prints the complete document on stop before first paint unless preserving the screen", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first\nsecond\nthird\nfourth", 0, 0));
		tui.start();
		tui.stop({ preserveScreen: true });
		assert.deepStrictEqual(await terminal.flushAndGetViewport(), ["", "", ""]);
		assert.doesNotMatch(terminal.writes.join(""), /\x1b\[\?(?:2026|7)[hl]/);

		tui.start();
		tui.stop();
		await terminal.flush();
		assert.deepStrictEqual(
			terminal.getScrollBuffer().map((line) => line.trimEnd()),
			["first", "second", "third", "fourth", ""],
		);
		assert.doesNotMatch(terminal.writes.join(""), /\x1b\[\?1049[hl]/);
	});

	it("clips expanded tabs without leaking style into the next exit transcript frame", async () => {
		const terminal = new RecordingTerminal(8, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		tui.stop({ exitTranscript: () => [createRenderFrame(["\x1b[1mabc\tdef\x1b[0m"]), createRenderFrame(["plain"])] });
		assert.doesNotMatch(terminal.writes.join(""), /\x1b\[\?1049[hl]/);
		assert.deepStrictEqual((await terminal.flushAndGetViewport()).slice(0, 2), ["abc   de", "plain"]);
		assert.strictEqual(terminal.getCellStyle(0, 0).bold, true);
		assert.strictEqual(terminal.getCellStyle(0, 1).bold, false);
	});

	it("prints the complete grow-region document when leaving alt mode", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const transcriptLines = Array.from({ length: 6 }, (_, index) => `transcript ${index + 1}`);
		const transcript = new ScrollView(new Text(transcriptLines.join("\n"), 0, 0), {
			follow: "end",
			primary: true,
		});
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("dock", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();
		tui.stop();

		const restoreEvent = terminal.events.find(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049l"),
		);
		assert.strictEqual(restoreEvent?.type, "write");
		if (restoreEvent?.type === "write") {
			for (const line of [...transcriptLines, "dock"]) {
				assert.ok(restoreEvent.data.includes(line), `expected restored document to include ${line}`);
			}
		}
	});

	it("gives wheel and viewport keys to a focused overlay", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;
		const handle = tui.showOverlay(overlay);
		await terminal.waitForRender();
		assert.strictEqual(overlay.focused, true);

		const wheel = "\x1b[<64;10;3M";
		const keys = ["\x1b[5~", "\x1b[6~", "\x1bOH", "\x1bOF", wheel];
		for (const key of keys) terminal.sendInput(key);
		await terminal.waitForRender();

		assert.deepStrictEqual(overlay.inputs, keys);
		assert.strictEqual(tui.viewportTop, topBefore);

		handle.hide();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		tui.stop();
	});

	it("keeps viewport scrolling when an overlay is not focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const editor = new InputOverlay();
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		const hidden = tui.showOverlay(new InputOverlay());
		hidden.setHidden(true);
		const nonCapturing = new InputOverlay();
		tui.showOverlay(nonCapturing, { nonCapturing: true });
		const unfocused = new InputOverlay();
		const unfocusedHandle = tui.showOverlay(unfocused);
		unfocusedHandle.unfocus();
		await terminal.waitForRender();
		assert.strictEqual(nonCapturing.focused, false);
		assert.strictEqual(unfocused.focused, false);

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;10;3M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.deepStrictEqual(nonCapturing.inputs, []);
		assert.deepStrictEqual(unfocused.inputs, []);
		tui.stop();
	});

	it("keeps viewport scrolling while transcript search is focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript")));

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript")));
		tui.stop();
	});
});

/** A list row of fixed lines; `delayMs` makes each render take that long, so a search spans several frames. */
class ListRow {
	lines: string[];
	renders = 0;
	private readonly delayMs: number;

	constructor(lines: string[], delayMs = 0) {
		this.lines = lines;
		this.delayMs = delayMs;
	}

	render(): RenderFrame {
		this.renders++;
		const until = performance.now() + this.delayMs;
		while (performance.now() < until) {
			// Busy wait: a slow row.
		}
		return createRenderFrame([...this.lines]);
	}

	invalidate(): void {}
}

function listRows(rows: readonly ListRow[], prompts: ReadonlySet<number> = new Set()): VirtualListRow[] {
	return rows.map((component, index) => ({ key: `row${index}`, component, prompt: prompts.has(index) }));
}

function startWithTerm(tui: TuiAltScreen, term: string, extra: NodeJS.ProcessEnv = {}): void {
	const keys = ["TERM", "TERM_PROGRAM", "TMUX", "STY", "ZELLIJ"];
	const saved = new Map(keys.map((key) => [key, process.env[key]]));
	try {
		for (const key of keys) delete process.env[key];
		Object.assign(process.env, { TERM: term, ...extra });
		tui.start();
	} finally {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function firstPaint(tui: TuiAltScreen, terminal: RecordingTerminal): string {
	const start = terminal.writes.length;
	tui.renderNow();
	const writes = terminal.writes.slice(start);
	assert.strictEqual(writes.length, 2);
	assert.ok(writes[0]!.startsWith("\x1b[?2026h\x1b[?1049h") && writes[0]!.endsWith("\x1b[?2026l"));
	assert.ok(writes[1]!.includes("\x1b[?1006h"));
	return writes[0]!;
}

function paint(tui: TuiAltScreen, terminal: RecordingTerminal): string {
	const start = terminal.events.length;
	tui.renderNow();
	const writes = terminal.events.slice(start).filter((event) => event.type === "write");
	assert.strictEqual(writes.length, 1);
	const output = writes[0]!.data;
	assert.ok(output.startsWith("\x1b[?2026h") && output.endsWith("\x1b[?2026l"));
	return output;
}

async function scrollReplay(term: string, kind: "list" | "scroll") {
	const terminal = new RecordingTerminal(80, 35);
	const tui = new TuiAltScreen(terminal, true);
	const lines = Array.from(
		{ length: 80 },
		(_, i) => `\x1b[1;3${1 + (i % 6)}mLine ${100 + i} — styled transcript text\x1b[0m`,
	);
	const options = { follow: "end", primary: true, scrollbar: "hidden" } as const;
	const transcript =
		kind === "list"
			? new VirtualList(listRows(lines.map((line) => new ListRow([line]))), options)
			: new ScrollView(new ListRow(lines), options);
	tui.setLayoutRoot(
		new VStack([
			new ListRow(["header"]),
			{ component: transcript, basis: 0, grow: 1 },
			new ListRow([`edit${CURSOR_MARKER}or`, "footer"]),
		]),
	);
	startWithTerm(tui, term);
	try {
		tui.renderNow();
		const frames = [];
		for (const key of ["\x1b[<64;1;2M", "\x1b[<65;1;2M", "\x1b[5~", "\x1b[6~"]) {
			const before = tui.getRenderMetrics();
			terminal.sendInput(key);
			const output = paint(tui, terminal);
			const after = tui.getRenderMetrics();
			assert.strictEqual(after.fullRedraws, before.fullRedraws);
			const viewport = await terminal.flushAndGetViewport();
			const styles = viewport.map((_, y) => terminal.getCellStyle(0, y));
			frames.push({
				output,
				bytes: after.terminalBytes - before.terminalBytes,
				display: {
					viewport,
					styles,
					cursor: terminal.getCursorPosition(),
					top: tui.viewportTop,
					follow: tui.isFollowingOutput,
				},
			});
		}
		return frames;
	} finally {
		tui.stop({ preserveScreen: true });
		if (transcript instanceof VirtualList) transcript.dispose();
	}
}

for (const kind of ["list", "scroll"] as const) {
	it(`replays fullscreen wheel and page moves with a fixed dock (${kind})`, async (t) => {
		const baseline = await scrollReplay("dumb", kind);
		const direct = await scrollReplay("xterm-256color", kind);
		assert.deepStrictEqual(
			direct.map((f) => f.display),
			baseline.map((f) => f.display),
		);
		assert.deepStrictEqual(
			baseline.map((f) => f.display.top),
			[45, 48, 20, 48],
		);
		for (const [index, { display, bytes, output }] of baseline.entries()) {
			assert.doesNotMatch(output, /\x1b\[\d+;\d+r/);
			const shifted = direct[index]!;
			const move = ["3T", "3S", "28T", "28S"][index];
			assert.ok(shifted.output.startsWith(`\x1b[?2026h\x1b[2;33r\x1b[2;1H\x1b[${move}\x1b[r`));
			assert.ok(shifted.bytes < bytes);
			if (index < 2)
				assert.ok(shifted.bytes <= bytes / 4, `three-row scroll used ${shifted.bytes} of ${bytes} bytes`);
			assert.ok(display.styles[1]!.bold);
			assert.strictEqual(display.follow, display.top === 48);
			assert.deepStrictEqual(display.cursor, { x: 4, y: 33 });
			assert.deepStrictEqual(display.viewport, [
				"header",
				...Array.from({ length: 32 }, (_, i) => `Line ${100 + display.top + i} — styled transcript text`),
				"editor",
				"footer",
			]);
		}
		t.diagnostic(
			`UTF-8 bytes (wheel up/down, page up/down): baseline ${baseline.map((f) => f.bytes)}; direct ${direct.map((f) => f.bytes)}`,
		);
	});
}

describe("fullscreen row shifts", () => {
	const margins = /\x1b\[\d+;\d+r/;
	const numberedLines = Array.from({ length: 80 }, (_, i) => `line ${i}`);

	it("repairs streaming rows, scrollbar and dock after coalesced scrolls and reversals", async () => {
		const terminal = new RecordingTerminal(40, 17);
		const tui = new TuiAltScreen(terminal);
		const rows = numberedLines.map((line) => new ListRow([line]));
		const list = new VirtualList(listRows(rows), { follow: "end", primary: true, scrollbar: "auto" });
		const dock = new ListRow(["working"]);
		tui.setLayoutRoot(new VStack([{ component: list, basis: 0, grow: 1 }, dock]));
		startWithTerm(tui, "xterm");
		try {
			tui.renderNow();
			tui.scrollBy(-3);
			tui.scrollBy(-3);
			tui.scrollBy(2);
			rows[69]!.lines = ["streaming"];
			list.markDirty("row69");
			dock.lines = ["done"];
			assert.ok(paint(tui, terminal).includes("\x1b[4T\x1b[r"));
			const expected = [...numberedLines];
			expected[69] = "streaming";
			// The thumb paints a styled space in the last column of rows 12–14.
			const withThumb = (await terminal.flushAndGetViewport()).map((line) => line.trimEnd());
			assert.deepStrictEqual(withThumb, [...expected.slice(60, 76), "done"]);
			for (let y = 0; y < 16; y++)
				assert.strictEqual(terminal.getCellStyle(39, y).background, y >= 12 && y <= 14 ? 8 : undefined);

			list.setScrollbar("hidden");
			tui.scrollBy(2);
			assert.ok(paint(tui, terminal).includes("\x1b[2S\x1b[r"));
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), [...expected.slice(62, 78), "done"]);
			for (let y = 0; y < 16; y++) assert.strictEqual(terminal.getCellStyle(39, y).background, undefined);
			dock.lines = ["idle"];
			const output = paint(tui, terminal);
			assert.doesNotMatch(output, margins);
			assert.ok(!output.includes("line "));
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), [...expected.slice(62, 78), "idle"]);
		} finally {
			tui.stop({ preserveScreen: true });
			list.dispose();
		}
	});

	it("repaints after a shrink and restore in one frame, then resumes row reuse", async () => {
		const terminal = new RecordingTerminal(36, 10);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(new ScrollView(new ListRow(numberedLines), { follow: "end", primary: true }));
		startWithTerm(tui, "xterm");
		try {
			tui.renderNow();
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), numberedLines.slice(-10));

			terminal.resize(36, 5);
			terminal.resize(36, 10);
			tui.scrollBy(-1);
			const output = paint(tui, terminal);
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), numberedLines.slice(69, 79));
			assert.doesNotMatch(output, margins);

			tui.scrollBy(1);
			assert.match(paint(tui, terminal), margins);
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), numberedLines.slice(-10));

			// The ordinary diff would also miss discarded rows when nothing scrolls.
			terminal.resize(36, 5);
			terminal.resize(36, 10);
			paint(tui, terminal);
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), numberedLines.slice(-10));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("closes clipped styles and links before skipping reused rows and painting the dock", async () => {
		const terminal = new RecordingTerminal(8, 5);
		const tui = new TuiAltScreen(terminal);
		const styled = `\x1b[31m${hyperlink("123456789", "https://example.com")}\x1b[0m`;
		const transcript = new ScrollView(new ListRow([styled, "one", "two", "three", "four"]), {
			follow: "end",
			primary: true,
		});
		const dock = new ListRow(["old"]);
		tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, dock]));
		startWithTerm(tui, "xterm");
		try {
			tui.renderNow();
			tui.scrollBy(-1);
			dock.lines = ["new"];
			const output = paint(tui, terminal);
			assert.match(output, margins);
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), ["12345678", "one", "two", "three", "new"]);
			assert.strictEqual(terminal.getCellStyle(0, 0).foreground, 1);
			assert.strictEqual(terminal.getCellStyle(0, 4).foreground, undefined);
			assert.ok(output.slice(0, output.indexOf("new")).includes("\x1b]8;;\x07"));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("uses the ordinary diff across layout changes, large jumps and restart", async () => {
		const terminal = new RecordingTerminal(36, 10);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(new ListRow(numberedLines), { follow: "end" });
		const dock = new ListRow(["dock"]);
		const root = () => new VStack([{ component: transcript, basis: 0, grow: 1 }, dock]);
		tui.setLayoutRoot(root());
		startWithTerm(tui, "xterm-kitty");
		try {
			tui.renderNow();
			tui.scrollBy(-1);
			tui.setLayoutRoot(root());
			assert.doesNotMatch(paint(tui, terminal), margins);
			tui.scrollBy(-1);
			terminal.resize(38, 10);
			assert.doesNotMatch(paint(tui, terminal), margins);
			tui.scrollBy(-1);
			dock.lines = ["editor", "dock"];
			assert.doesNotMatch(paint(tui, terminal), margins);
			tui.scrollBy(-8);
			assert.doesNotMatch(paint(tui, terminal), margins);
			tui.scrollBy(-1);
			assert.ok(paint(tui, terminal).includes("\x1b[1T\x1b[r"));
			// An independent terminal scroll must now include the dock, not just the transcript.
			terminal.write("\x1b[1S");
			assert.deepStrictEqual((await terminal.flushAndGetViewport()).slice(-2), ["dock", ""]);
			tui.stop({ preserveScreen: true });
			startWithTerm(tui, "xterm-kitty");
			assert.doesNotMatch(firstPaint(tui, terminal), margins);
			assert.deepStrictEqual((await terminal.flushAndGetViewport()).slice(-2), ["editor", "dock"]);
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("uses the ordinary diff when a full-width scroller is clipped by its parent", async () => {
		const scroll = async (term: string) => {
			const terminal = new RecordingTerminal(40, 10);
			const tui = new TuiAltScreen(terminal);
			const view = new ScrollView(new ListRow(numberedLines), { follow: "end", primary: true });
			tui.setLayoutRoot(new VStack([{ component: view, basis: 12, shrink: 0 }]));
			startWithTerm(tui, term);
			try {
				tui.renderNow();
				assert.equal(view.viewportHeight, 12);
				tui.scrollBy(-2);
				assert.doesNotMatch(paint(tui, terminal), margins);
				return await terminal.flushAndGetViewport();
			} finally {
				tui.stop({ preserveScreen: true });
			}
		};
		const baseline = await scroll("dumb");
		assert.deepStrictEqual(baseline, numberedLines.slice(66, 76));
		assert.deepStrictEqual(await scroll("xterm"), baseline);
	});

	it("does not shift partial-width panes or a replacement scroller", async () => {
		const terminal = new RecordingTerminal(40, 10);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(new ListRow(numberedLines), { follow: "end" });
		const body = new HStack([
			{ component: transcript, basis: 0, grow: 1 },
			{ component: new Text("side", 0, 0), basis: 10 },
		]);
		tui.setLayoutRoot(body);
		startWithTerm(tui, "xterm");
		try {
			tui.renderNow();
			tui.scrollBy(-2);
			assert.doesNotMatch(paint(tui, terminal), margins);
			assert.strictEqual((await terminal.flushAndGetViewport())[0], "line 68".padEnd(30) + "side".padEnd(10));
			const root = new VStack([transcript]);
			tui.setLayoutRoot(root);
			tui.renderNow();
			root.removeChild(transcript);
			root.addChild(new ScrollView(new ListRow(numberedLines), { follow: "end" }));
			assert.doesNotMatch(paint(tui, terminal), margins);
			assert.deepStrictEqual(await terminal.flushAndGetViewport(), numberedLines.slice(-10));
		} finally {
			tui.stop({ preserveScreen: true });
		}
	});

	it("shifts partially reusable rows only when UTF-8 savings exceed command bytes", async () => {
		// Reusing the first row costs an extra repaint of the exposed final x.
		// The row controls cancel out, leaving 1, 19 or 20 bytes saved before the 19-byte shift.
		const commands = "\x1b[1;4r\x1b[1;1H\x1b[2S\x1b[r";
		for (const [reused, shift] of [
			["é", false],
			["é".repeat(10), false],
			[`${"é".repeat(10)}z`, true],
		] as const) {
			const terminal = new RecordingTerminal(40, 4);
			const tui = new TuiAltScreen(terminal);
			const lines = ["a", "x", reused, "x", "b", "x"];
			tui.setLayoutRoot(new ScrollView(new ListRow(lines), { primary: true, scrollbar: "hidden" }));
			startWithTerm(tui, "xterm");
			try {
				tui.renderNow();
				tui.scrollBy(2);
				const output = paint(tui, terminal);
				if (shift) assert.ok(output.includes(commands));
				else assert.doesNotMatch(output, margins);
				assert.deepStrictEqual(await terminal.flushAndGetViewport(), lines.slice(2));
			} finally {
				tui.stop({ preserveScreen: true });
			}
		}
	});

	it("counts one status report per write that repaints a prompt mark, including marks outside the scroller", async () => {
		const marked = `x${OSC133_ZONE_START}`;
		const parameterized = "\x1b]133;A;aid=1\x07";
		const long = "r".repeat(29);
		for (const [reused, exposed, updateDock, savings] of [
			// The shift saves one byte but only it needs the 21-byte report.
			[long, marked, false, 0],
			// A changed dock now makes both writes report, so the one-byte saving stands.
			[long, marked, true, 1],
			// Only the ordinary diff needs the report, offsetting 11 extra bytes for the shift.
			[marked, "x", false, 10],
			// Both forms clear working status. Each write must restore it, whichever wins.
			["r".repeat(10) + OSC133_ZONE_START, `x${parameterized}`, false, 0],
			["r".repeat(18) + parameterized, marked, false, 4],
		] as const) {
			const scrollBytes = async (term: string) => {
				const terminal = new RecordingTerminal(40, 5);
				const tui = new TuiAltScreen(terminal);
				const lines = ["a", exposed, reused, exposed, "b", exposed];
				const transcript = new ScrollView(new ListRow(lines), { primary: true, scrollbar: "hidden" });
				const dock = new ListRow(["dock"]);
				tui.setLayoutRoot(new VStack([{ component: transcript, basis: 0, grow: 1 }, dock]));
				tui.setProgramStatus({ state: "working" });
				startWithTerm(tui, term);
				try {
					tui.renderNow();
					tui.resetRenderMetrics();
					tui.scrollBy(2);
					if (updateDock) dock.lines = [marked];
					tui.renderNow();
					assert.deepStrictEqual(await terminal.programStatus(), { state: "working" });
					return tui.getRenderMetrics().terminalBytes;
				} finally {
					tui.stop({ preserveScreen: true });
				}
			};
			assert.strictEqual((await scrollBytes("dumb")) - (await scrollBytes("xterm")), savings);
		}
	});

	it("skips shifts for multiplexers, unknown terminals, unchanged rows and visible graphics", () => {
		const cases: [string, NodeJS.ProcessEnv, string[], RenderFrame][] = [
			["unknown", {}, numberedLines, createRenderFrame([""])],
			["xterm-256color", { TMUX: "session" }, numberedLines, createRenderFrame([""])],
			["xterm", { ZELLIJ: "0" }, numberedLines, createRenderFrame([""])],
			["xterm", { STY: "screen" }, numberedLines, createRenderFrame([""])],
			["xterm", {}, numberedLines.map(() => "same"), createRenderFrame([""])],
			["xterm", {}, numberedLines, createRenderFrame([""], [syntheticKittyPlacement(7)])],
		];
		for (const [term, env, lines, headerFrame] of cases) {
			const terminal = new RecordingTerminal(36, 10);
			const tui = new TuiAltScreen(terminal);
			const transcript = new ScrollView(new ListRow(lines), { follow: "end" });
			const header: Component = { render: () => headerFrame, invalidate: () => {} };
			tui.setLayoutRoot(new VStack([header, { component: transcript, basis: 0, grow: 1 }]));
			startWithTerm(tui, term, env);
			try {
				tui.renderNow();
				tui.scrollBy(-1);
				assert.doesNotMatch(paint(tui, terminal), margins);
				assert.strictEqual(tui.viewportTop, 70);
			} finally {
				tui.stop({ preserveScreen: true });
			}
		}
	});
});

async function waitForViewport(
	terminal: VirtualTerminal,
	predicate: (viewport: string[]) => boolean,
): Promise<string[]> {
	for (let attempt = 0; attempt < 200; attempt++) {
		await terminal.waitForRender();
		const viewport = terminal.getViewport();
		if (predicate(viewport)) return viewport;
	}
	assert.fail(`viewport never matched: ${JSON.stringify(terminal.getViewport())}`);
}

describe("TuiAltScreen with a VirtualList transcript", () => {
	function mount(terminal: VirtualTerminal, list: VirtualList, options: TuiAltScreenOptions = {}): TuiAltScreen {
		const tui = new TuiAltScreen(terminal, undefined, undefined, options);
		tui.setLayoutRoot(
			new VStack([
				{ component: list, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor", 0, 0), basis: 1, shrink: 0 },
			]),
		);
		return tui;
	}

	it("scrolls the primary list with the wheel and keys and jumps between prompt rows", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const rows = [1, 2, 3, 4].map((message) => new ListRow([`message ${message}`, "detail"]));
		const list = new VirtualList(listRows(rows, new Set([0, 1, 2, 3])), { follow: "end", primary: true });
		const tui = mount(terminal, list);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(tui.isFollowingOutput, false);

		terminal.sendInput("\x1b[1;6A");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 0);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 1");

		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 2");

		terminal.sendInput("\x1b[1;6B");
		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(tui.isFollowingOutput, true);
		tui.stop({ preserveScreen: true });
		list.dispose();
	});

	it("searches rows across frames and keeps the current match on its text when rows above grow", async () => {
		const terminal = new RecordingTerminal(40, 6);
		const rows = Array.from({ length: 40 }, (_, index) => new ListRow([`row ${index}`], 1));
		rows[5]!.lines = ["row 5 needle one"];
		rows[30]!.lines = ["row 30 needle two"];
		const list = new VirtualList(listRows(rows), { follow: "end", primary: true });
		const tui = mount(terminal, list);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		// The scan starts at the row in view and wraps around; each frame scans only a few slow rows.
		// No match follows the end the view was at, so the search wraps to the first one once the rows before it are scanned.
		const first = await waitForViewport(terminal, (lines) => lines.some((line) => / 1\/2 *$/.test(line)));
		assert.ok(
			first.some((line) => line.includes("row 5 needle")),
			JSON.stringify(first),
		);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && /Searching|\d+\/\d+\+/.test(event.data)),
			"the status shows the search is still running before every row is scanned",
		);
		terminal.sendInput("\x1b[103;6u");
		const second = await waitForViewport(terminal, (lines) => lines.some((line) => / 2\/2 *$/.test(line)));
		assert.ok(
			second.some((line) => line.includes("row 30 needle")),
			JSON.stringify(second),
		);

		// A row above both matches grows: the current match stays on its text.
		rows[1]!.lines = ["row 1", "grown", "grown"];
		list.markDirty("row1");
		const grown = await waitForViewport(terminal, (lines) => lines.some((line) => / 2\/2 *$/.test(line)));
		assert.ok(
			grown.some((line) => line.includes("row 30 needle")),
			JSON.stringify(grown),
		);
		terminal.sendInput("\x07");
		const previous = await waitForViewport(terminal, (lines) => lines.some((line) => / 1\/2 *$/.test(line)));
		assert.ok(
			previous.some((line) => line.includes("row 5 needle")),
			JSON.stringify(previous),
		);
		tui.stop({ preserveScreen: true });
		list.dispose();
	});

	it("steps to the previous match only after scanning the rows between, even once the scan has wrapped", async () => {
		const terminal = new VirtualTerminal(40, 6);
		const rows = Array.from({ length: 40 }, (_, index) => new ListRow([`row ${index}`], 5));
		rows[2]!.lines = ["row 2 needle"];
		rows[20]!.lines = ["row 20 needle"];
		rows[37]!.lines = ["row 37 needle"];
		const list = new VirtualList(listRows(rows), { follow: "end", primary: true });
		const tui = mount(terminal, list);
		tui.start();
		try {
			// Search before idle measuring has rendered the rows, so each scanned row renders slowly.
			terminal.sendInput("\x1b[102;6u");
			terminal.sendInput("needle");
			// The view is at row 35: the query selects row 37, and the scan wraps past the end to row 2 while row 20 is
			// not scanned yet.
			const first = await waitForViewport(terminal, (lines) => lines.some((line) => / 2\/2\+ *$/.test(line)));
			assert.ok(
				first.some((line) => line.includes("row 37 needle")),
				JSON.stringify(first),
			);
			terminal.sendInput("\x1b[103;6u");
			const previous = await waitForViewport(terminal, (lines) => lines.some((line) => / \d+\/3 *$/.test(line)));
			assert.ok(
				previous.some((line) => / 2\/3 *$/.test(line)) && previous.some((line) => line.includes("row 20 needle")),
				JSON.stringify(previous),
			);
		} finally {
			tui.stop({ preserveScreen: true });
			list.dispose();
		}
	});

	it("selects across rows and copies the selected range rendered row by row", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const copied: string[] = [];
		const rows = Array.from({ length: 20 }, (_, index) => new ListRow([`a${index}`, `b${index}`]));
		const list = new VirtualList(listRows(rows), { follow: "end", primary: true });
		const tui = mount(terminal, list, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.start();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["b18", "a19", "b19", "editor"],
		);

		// Drag from the top line to the end of the next row; a row above the view grows in between.
		terminal.sendInput("\x1b[<0;1;1M");
		rows[3]!.lines = ["a3", "x", "x", "b3"];
		list.markDirty("row3");
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<32;3;3M");
		terminal.sendInput("\x1b[<0;3;3m");
		await waitForViewport(terminal, (viewport) => viewport.some((line) => line.includes("Copied!")));
		assert.deepStrictEqual(copied, ["b18\na19\nb19"]);
		tui.stop({ preserveScreen: true });
		list.dispose();
	});

	it("writes an exit transcript to the main screen one frame at a time", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("screen only", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const writesBefore = terminal.events.length;
		const frames = ["first", "second", "third"].map((text) => createRenderFrame([`${OSC133_ZONE_START}${text}`, ""]));
		tui.stop({ exitTranscript: () => frames });
		await terminal.flush();

		const writes = terminal.events
			.slice(writesBefore)
			.flatMap((event) => (event.type === "write" ? [event.data] : []));
		const exitIndex = writes.findIndex((data) => data.includes("\x1b[?1049l"));
		assert.ok(exitIndex >= 0);
		const frameWrites = writes.slice(exitIndex + 1).filter((data) => /first|second|third/.test(data));
		assert.strictEqual(frameWrites.length, 3);
		assert.ok(frameWrites.every((data) => !data.includes("\x1b]133;")));
		const scrollBuffer = terminal.getScrollBuffer().join("\n");
		assert.ok(scrollBuffer.indexOf("first") < scrollBuffer.indexOf("third"));
		assert.ok(!writes.slice(exitIndex).some((data) => data.includes("screen only")));
	});
});

describe("TuiAltScreen component mouse events", () => {
	class MouseRecorder implements Component {
		readonly events: MouseEvent[] = [];
		lines: string[];
		result: boolean | undefined;
		onMouse: ((event: MouseEvent) => void) | undefined;

		constructor(lines: string[], result: boolean | undefined = true) {
			this.lines = lines;
			this.result = result;
		}

		render(): RenderFrame {
			return createRenderFrame(this.lines);
		}

		handleMouse(event: MouseEvent): boolean | undefined {
			this.events.push(event);
			this.onMouse?.(event);
			return this.result;
		}

		invalidate(): void {}
	}

	class MouseStack extends VStack {
		readonly events: MouseEvent[] = [];

		handleMouse(event: MouseEvent): boolean {
			this.events.push(event);
			return true;
		}
	}

	class MouseList extends VirtualList {
		readonly events: MouseEvent[] = [];

		handleMouse(event: MouseEvent): boolean {
			this.events.push(event);
			return true;
		}
	}

	/** An SGR mouse report for a screen cell counted from 0. */
	function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
		return `\x1b[<${button};${x + 1};${y + 1}${end}`;
	}

	function mount(terminal: VirtualTerminal, root: Component, options: TuiAltScreenOptions = {}) {
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
			...options,
		});
		tui.setLayoutRoot(root);
		tui.start();
		tui.renderNow();
		return { tui, copied };
	}

	/** What a forced repaint writes. */
	function repaint(tui: TuiAltScreen, terminal: RecordingTerminal): string {
		const start = terminal.events.length;
		tui.renderNow(true);
		return terminal.events
			.slice(start)
			.map((event) => (event.type === "write" ? event.data : ""))
			.join("");
	}

	it("gives a clicked component its own coordinates and starts no text selection", async () => {
		const terminal = new RecordingTerminal(30, 6);
		const button = new MouseRecorder(["button one", "button two", "button three"]);
		const { tui, copied } = mount(
			terminal,
			new VStack([
				{ component: new Text("header", 0, 0), basis: 1, shrink: 0 },
				{
					component: new HStack(
						[
							{ component: new Text("side", 0, 0), basis: 5, shrink: 0 },
							{ component: button, basis: 12, shrink: 0 },
						],
						{ gap: 1 },
					),
					basis: 3,
					shrink: 0,
				},
			]),
		);

		terminal.sendInput(sgr(0, 8, 2));
		terminal.sendInput(sgr(32, 10, 3));
		terminal.sendInput(sgr(0, 10, 3, "m"));
		await terminal.waitForRender();

		const modifiers = { shift: false, ctrl: false, alt: false };
		assert.deepStrictEqual(button.events, [
			{ kind: "down", button: "left", x: 2, y: 1, screenX: 8, screenY: 2, ...modifiers },
			{ kind: "move", button: "left", x: 4, y: 2, screenX: 10, screenY: 3, ...modifiers },
			{ kind: "up", button: "left", x: 4, y: 2, screenX: 10, screenY: 3, ...modifiers },
		]);
		assert.deepStrictEqual(copied, []);
		repaint(tui, terminal);
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b[7m")));
		tui.stop();
	});

	it("reports the kind, button and modifiers of an SGR sequence", () => {
		const terminal = new VirtualTerminal(10, 2);
		const recorder = new MouseRecorder(["button"]);
		const { tui } = mount(terminal, recorder);
		const cases: Array<[input: string, kind: string, button: string, modifiers: string]> = [
			[sgr(0, 1, 0), "down", "left", ""],
			[sgr(1, 1, 0), "down", "middle", ""],
			[sgr(2, 1, 0), "down", "right", ""],
			[sgr(4, 1, 0), "down", "left", "shift"],
			[sgr(8, 1, 0), "down", "left", "alt"],
			[sgr(16, 1, 0), "down", "left", "ctrl"],
			[sgr(28, 1, 0), "down", "left", "shift alt ctrl"],
			[sgr(32, 1, 0), "move", "left", ""],
			[sgr(35, 1, 0), "move", "none", ""],
			[sgr(0, 1, 0, "m"), "up", "left", ""],
			[sgr(3, 1, 0, "m"), "up", "none", ""],
		];
		for (const [input] of cases) terminal.sendInput(input);
		assert.deepStrictEqual(
			recorder.events.map((event) => [
				event.kind,
				event.button,
				(["shift", "alt", "ctrl"] as const).filter((modifier) => event[modifier]).join(" "),
			]),
			cases.map(([, ...expected]) => expected),
		);
		tui.stop();
	});

	it("passes an event up the parents until one handles it", () => {
		const terminal = new VirtualTerminal(20, 4);
		const child = new MouseRecorder(["child", "child"], false);
		const parent = new MouseStack([
			{ component: new Text("title", 0, 0), basis: 1, shrink: 0 },
			{ component: child, basis: 2, shrink: 0 },
		]);
		const { tui } = mount(
			terminal,
			new HStack([
				{ component: new Text("side", 0, 0), basis: 4, shrink: 0 },
				{ component: parent, basis: 10, shrink: 0 },
			]),
		);
		const cells = (events: readonly MouseEvent[]) => events.map(({ x, y }) => [x, y]);

		terminal.sendInput(sgr(0, 6, 2));
		child.result = undefined;
		terminal.sendInput(sgr(0, 7, 1));
		assert.deepStrictEqual(cells(child.events), [
			[2, 1],
			[3, 0],
		]);
		assert.deepStrictEqual(cells(parent.events), [
			[2, 2],
			[3, 1],
		]);

		child.result = true;
		terminal.sendInput(sgr(0, 6, 2));
		assert.strictEqual(child.events.length, 3);
		assert.strictEqual(parent.events.length, 2);
		tui.stop();
	});

	it("keeps links, text selection and scrollbar drags working beside a component that handles the mouse", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const openedUrls: string[] = [];
		const url = "https://example.com/";
		const button = new MouseRecorder(["button"]);
		const content = new MouseRecorder(Array.from({ length: 12 }, (_, index) => `line ${index}`));
		const scrollView = new ScrollView(content, { scrollbar: "auto", scrollbarHideDelayMs: 60_000 });
		const { tui, copied } = mount(
			terminal,
			new VStack([
				{ component: new Text(`${hyperlink("link", url)}\nplain text`, 0, 0), basis: 2, shrink: 0 },
				{ component: button, basis: 1, shrink: 0 },
				{ component: scrollView, basis: 3, shrink: 0 },
			]),
			{ openUrl: (opened) => openedUrls.push(opened) },
		);

		terminal.sendInput(sgr(0, 1, 0));
		terminal.sendInput(sgr(0, 1, 0, "m"));
		assert.deepStrictEqual(openedUrls, [url]);

		terminal.sendInput(sgr(0, 0, 1));
		terminal.sendInput(sgr(32, 4, 1));
		terminal.sendInput(sgr(0, 4, 1, "m"));
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["plain"]);

		// The wheel shows the thumb in the last column, over the content.
		terminal.sendInput("\x1b[<65;1;4M");
		tui.renderNow();
		assert.strictEqual(scrollView.scrollTop, 3);
		terminal.sendInput(sgr(0, 19, 3));
		terminal.sendInput(sgr(32, 10, 5));
		terminal.sendInput(sgr(0, 10, 5, "m"));
		assert.strictEqual(scrollView.scrollTop, 9);
		assert.deepStrictEqual(content.events, []);

		terminal.sendInput(sgr(0, 0, 3));
		assert.strictEqual(content.events.length, 1);
		assert.deepStrictEqual(button.events, []);
		tui.stop();
	});

	it("pastes on a right press on Windows instead of dispatching it", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		assert.ok(platformDescriptor);
		const terminal = new VirtualTerminal(10, 2);
		const button = new MouseRecorder(["button"]);
		let pasteCount = 0;
		const { tui } = mount(terminal, button, {
			onRightClickPaste: () => {
				pasteCount += 1;
			},
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			terminal.sendInput(sgr(2, 1, 0));
			assert.strictEqual(pasteCount, 1);
			assert.deepStrictEqual(button.events, []);
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
			tui.stop();
		}
	});

	it("leaves the mouse to a text selection until its release", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const button = new MouseRecorder(["button"]);
		const { tui, copied } = mount(
			terminal,
			new VStack([
				{ component: new ScrollView(new Text("alpha\nbeta", 0, 0), { primary: true }), basis: 2, shrink: 0 },
				{ component: button, basis: 1, shrink: 0 },
			]),
		);

		terminal.sendInput(sgr(0, 0, 0));
		terminal.sendInput(sgr(32, 3, 2));
		terminal.sendInput(sgr(0, 3, 2, "m"));
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.strictEqual(button.events.length, 0);

		// A press the component does not handle starts a selection too.
		button.result = undefined;
		terminal.sendInput(sgr(0, 0, 2));
		terminal.sendInput(sgr(32, 2, 2));
		terminal.sendInput(sgr(0, 2, 2, "m"));
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["alpha\nbeta", "but"]);
		assert.deepStrictEqual(
			button.events.map((event) => event.kind),
			["down"],
		);
		tui.stop();
	});

	it("dispatches nothing while an overlay is visible, focused or not", () => {
		const terminal = new VirtualTerminal(40, 6);
		const button = new MouseRecorder(["button"]);
		const { tui } = mount(terminal, button);
		const overlays: Array<[name: string, focused: boolean, show: () => () => void]> = [
			["focused", true, () => tui.showOverlay(new InputOverlay()).hide],
			["non-capturing", false, () => tui.showOverlay(new InputOverlay(), { nonCapturing: true }).hide],
			[
				"unfocused",
				false,
				() => {
					const handle = tui.showOverlay(new InputOverlay());
					handle.unfocus();
					return handle.hide;
				},
			],
			[
				"transcript search",
				true,
				() => {
					terminal.sendInput("\x1b[102;6u");
					return () => terminal.sendInput("\x1b");
				},
			],
		];
		for (const [name, focused, show] of overlays) {
			button.events.length = 0;
			const hide = show();
			tui.renderNow();
			assert.strictEqual(tui.hasOverlay(), true, name);
			assert.strictEqual(tui.getFocusedComponent() !== null, focused, name);
			terminal.sendInput(sgr(0, 1, 0));
			terminal.sendInput(sgr(32, 2, 0));
			terminal.sendInput(sgr(0, 2, 0, "m"));
			terminal.sendInput(sgr(35, 1, 0));
			assert.strictEqual(button.events.length, 0, name);

			hide();
			tui.renderNow();
			terminal.sendInput(sgr(0, 1, 0));
			terminal.sendInput(sgr(0, 1, 0, "m"));
			assert.deepStrictEqual(
				button.events.map((event) => event.kind),
				["down", "up"],
				name,
			);
		}
		tui.stop();
	});

	it("never dispatches horizontal wheel steps or the back and forward buttons", () => {
		const terminal = new VirtualTerminal(10, 2);
		const button = new MouseRecorder(["button"]);
		const { tui } = mount(terminal, button);
		for (const code of [66, 67, 128, 129]) {
			terminal.sendInput(sgr(code, 1, 0));
			terminal.sendInput(sgr(code, 1, 0, "m"));
		}
		assert.deepStrictEqual(button.events, []);
		tui.stop();
	});

	it("counts y from the component's own first line when its top is out of view", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const cropped = new MouseRecorder(["one", "two", "three", `four${CURSOR_MARKER}`]);
		const scrolled = new MouseRecorder(Array.from({ length: 10 }, (_, index) => `content ${index}`));
		const scrollView = new ScrollView(scrolled);
		const rows = [new ListRow(["a0", "a1", "a2", "a3", "a4"]), new ListRow(["b0", "b1", "b2"])];
		const list = new MouseList(listRows(rows));
		const { tui } = mount(
			terminal,
			new VStack([
				{ component: cropped, basis: 2, shrink: 0 },
				{ component: scrollView, basis: 3, shrink: 0 },
				{ component: list, basis: 3, shrink: 0 },
			]),
		);
		scrollView.scrollTo(4);
		list.scrollTo(2);
		tui.renderNow();
		assert.deepStrictEqual(
			(await terminal.flushAndGetViewport()).map((line) => line.trimEnd()),
			["three", "four", "content 4", "content 5", "content 6", "a2", "a3", "a4"],
		);

		terminal.sendInput(sgr(0, 0, 0));
		terminal.sendInput(sgr(0, 0, 3));
		// A list counts from the top of its viewport, though its first row starts above it.
		terminal.sendInput(sgr(0, 0, 5));
		terminal.sendInput(sgr(0, 0, 7));
		assert.deepStrictEqual(
			[cropped, scrolled, list].map(({ events }) => events.map((event) => event.y)),
			[[2], [5], [0, 2]],
		);
		tui.stop({ preserveScreen: true });
		list.dispose();
	});

	it("clears an existing selection on a handled press", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const button = new MouseRecorder(["button"]);
		const { tui, copied } = mount(
			terminal,
			new VStack([
				{ component: new Text("alpha", 0, 0), basis: 1, shrink: 0 },
				{ component: button, basis: 1, shrink: 0 },
			]),
		);
		terminal.sendInput(sgr(0, 0, 0));
		terminal.sendInput(sgr(32, 4, 0));
		terminal.sendInput(sgr(0, 4, 0, "m"));
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["alpha"]);
		const highlighted = "\x1b[7malpha\x1b[27m";
		assert.ok(repaint(tui, terminal).includes(highlighted));

		terminal.sendInput(sgr(0, 0, 1));
		const repainted = repaint(tui, terminal);
		assert.ok(repainted.includes("alpha"));
		assert.ok(!repainted.includes(highlighted));
		tui.stop();
	});

	it("renders after a handled press or release, but not after a move", async () => {
		const terminal = new VirtualTerminal(20, 2);
		const button = new MouseRecorder(["idle"]);
		button.onMouse = (event) => {
			button.lines = [event.kind];
		};
		const { tui } = mount(terminal, button);
		await terminal.waitForRender();
		const frames = () => tui.getRenderMetrics().frames;

		let before = frames();
		terminal.sendInput(sgr(35, 1, 0));
		await terminal.waitForRender();
		assert.strictEqual(button.events.length, 1);
		assert.strictEqual(frames(), before);

		for (const [end, shown] of [
			["M", "down"],
			["m", "up"],
		] as const) {
			before = frames();
			terminal.sendInput(sgr(0, 1, 0, end));
			await waitForViewport(terminal, (viewport) => viewport[0]?.trimEnd() === shown);
			assert.ok(frames() > before);
		}
		tui.stop();
	});

	it("gives no events to components without a layout box of their own", () => {
		const terminal = new VirtualTerminal(20, 3);
		const boxed = new MouseRecorder(["boxed"]);
		const nested = new MouseRecorder(["nested"]);
		const container = new Container();
		container.addChild(nested);
		const row = new MouseRecorder(["row"]);
		const list = new VirtualList([{ key: "row", component: row }]);
		const added = new MouseRecorder(["added"]);
		const { tui } = mount(
			terminal,
			new VStack([
				{ component: boxed, basis: 1, shrink: 0 },
				{ component: container, basis: 1, shrink: 0 },
				{ component: list, basis: 1, shrink: 0 },
			]),
		);
		const click = (y: number): void => {
			terminal.sendInput(sgr(0, 1, y));
			terminal.sendInput(sgr(0, 1, y, "m"));
		};
		for (const y of [0, 1, 2]) click(y);

		tui.addChild(added);
		tui.setLayoutRoot(undefined);
		tui.renderNow();
		click(0);

		assert.deepStrictEqual(
			[boxed, nested, row, added].map((recorder) => recorder.events.length),
			[2, 0, 0, 0],
		);
		tui.stop({ preserveScreen: true });
		list.dispose();
	});

	it("formatExitFrame aligns an image block matching terminalRows without scrolling its top row off", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();

		const eventCount = terminal.events.length;
		const fullHeightImage = {
			top: 0,
			left: 0,
			columns: 4,
			rows: 4,
			protocol: "kitty" as const,
			imageId: 404,
			hiddenTopRows: 0,
			contentKey: "exit-full-height",
			renderSequence: () => "\x1b_Ga=T,f=100,q=2,C=1,c=4,r=4,i=404;AAAA\x1b\\",
		};
		tui.stop({
			exitTranscript: () => [createRenderFrame(["r0", "r1", "r2", "r3"], [fullHeightImage])],
		});

		const writes = terminal.events
			.slice(eventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(writes.includes("\x1b[3A"), "4-row block in 4-row terminal must move up blockRows - 1 (3) rows");
		assert.ok(!writes.includes("\x1b[4A"), "must not emit trailing CRLF + blockRows cursor-up");
		assert.ok(
			!writes.includes("r3\x1b[0m\x1b]8;;\x07\r\n\x1b[3A"),
			"final block row must not emit CRLF before cursor-up",
		);
	});

	it("uploads Kitty data before emitting placement-only when two placements share imageId and contentKey in one frame", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			const makePlacement = (top: number, left: number) => ({
				top,
				left,
				columns: 2,
				rows: 1,
				protocol: "kitty" as const,
				imageId: 505,
				hiddenTopRows: 0,
				contentKey: "shared-key",
				renderSequence: (_hidden: number, _visible: number, opts?: { placementOnly?: boolean }) =>
					opts?.placementOnly
						? "\x1b_Ga=p,q=2,C=1,c=2,r=1,i=505;\x1b\\"
						: "\x1b_Ga=T,f=100,q=2,C=1,c=2,r=1,i=505;AAAA\x1b\\",
			});
			tui.setLayoutRoot({
				render: () => createRenderFrame(["", "", "", ""], [makePlacement(0, 0), makePlacement(1, 0)]),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const transmitIndex = writes.indexOf("a=T,f=100,q=2,C=1,c=2,r=1,i=505;");
			const placeIndex = writes.indexOf("a=p,q=2,C=1,c=2,r=1,i=505;");
			assert.ok(transmitIndex >= 0, "first placement must transmit image data with a=T");
			assert.ok(placeIndex > transmitIndex, "second placement in same frame may reuse uploaded ID with a=p");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("does not mark out-of-viewport Kitty placements as uploaded before they become visible", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			let placementTop = 10;
			tui.setLayoutRoot({
				render: () =>
					createRenderFrame(
						["a", "b", "c"],
						[
							{
								top: placementTop,
								left: 0,
								columns: 2,
								rows: 1,
								protocol: "kitty",
								imageId: 606,
								hiddenTopRows: 0,
								contentKey: "offscreen-key",
								renderSequence: (_hidden, _visible, opts) =>
									opts?.placementOnly
										? "\x1b_Ga=p,q=2,C=1,c=2,r=1,i=606;\x1b\\"
										: "\x1b_Ga=T,f=100,q=2,C=1,c=2,r=1,i=606;BBBB\x1b\\",
							},
						],
					),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			const eventCount = terminal.events.length;
			placementTop = 1;
			tui.requestRender();
			await terminal.waitForRender();

			const secondFrameWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(
				secondFrameWrites.includes("a=T,f=100,q=2,C=1,c=2,r=1,i=606;"),
				"placement entering viewport for the first time must upload with a=T, not a=p",
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("triggers Sixel redraw instead of dropping a wide grapheme straddling the right boundary", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const terminal = new RecordingTerminal(12, 3);
			const tui = new TuiAltScreen(terminal);
			let row0 = "    ok";
			const placement = {
				top: 0,
				left: 0,
				columns: 4,
				rows: 2,
				protocol: "sixel" as const,
				imageId: 707,
				hiddenTopRows: 0,
				contentKey: "sixel-wide-boundary",
				renderSequence: () => "\x1bP0;1;0q#0;2;0;0;0#0~~\x1b\\",
			};
			tui.setLayoutRoot({
				render: () => createRenderFrame([row0, "    ", "bottom"], [placement]),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			const eventCount = terminal.events.length;
			// Wide CJK glyph '界' occupies columns [3, 4], straddling rightCol = 4.
			row0 = "   界ok";
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(writes.includes("界"), "wide grapheme straddling rightCol must not be dropped");
			assert.ok(writes.includes("\x1b[2J"), "boundary-straddling wide grapheme must trigger full Sixel redraw");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("formatExitFrame slices Kitty/Sixel blocks taller than terminalRows and emits tall iTerm2 without erasing rows", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();

		const eventCount = terminal.events.length;
		const slices: Array<{ hidden: number; visible: number; placementOnly: boolean }> = [];
		const tallKitty = {
			top: 0,
			left: 0,
			columns: 4,
			rows: 7,
			protocol: "kitty" as const,
			imageId: 808,
			hiddenTopRows: 0,
			contentKey: "exit-tall-kitty",
			renderSequence: (hidden: number, visible: number, opts?: { placementOnly?: boolean }) => {
				slices.push({ hidden, visible, placementOnly: opts?.placementOnly ?? false });
				return opts?.placementOnly
					? `\x1b_Ga=p,q=2,C=1,i=808,r=${visible},y=${hidden};\x1b\\`
					: `\x1b_Ga=T,f=100,q=2,C=1,i=808,r=${visible},y=${hidden};AAAA\x1b\\`;
			},
		};
		const tallIterm = {
			top: 7,
			left: 0,
			columns: 4,
			rows: 5,
			protocol: "iterm2" as const,
			hiddenTopRows: 0,
			contentKey: "exit-tall-iterm",
			renderSequence: () => "\x1b]1337;File=inline=1:BBBB\x07",
		};
		tui.stop({
			exitTranscript: () => [
				createRenderFrame(
					["k0", "k1", "k2", "k3", "k4", "k5", "k6", "i0", "i1", "i2", "i3", "i4", "tail"],
					[tallKitty, tallIterm],
				),
			],
		});

		assert.deepStrictEqual(slices, [
			{ hidden: 0, visible: 3, placementOnly: false },
			{ hidden: 3, visible: 3, placementOnly: true },
			{ hidden: 6, visible: 1, placementOnly: true },
		]);
		const writes = terminal.events
			.slice(eventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(!writes.includes("\x1b[6A"), "must not move cursor up more than terminalRows - 1");
		assert.ok(writes.includes("\x1b]1337;File=inline=1:BBBB\x07\r\n"));
		assert.ok(
			!writes.includes("\x1b7\x1b]1337;File=inline=1:BBBB\x07\x1b8"),
			"tall iTerm2 must not wrap in DECSC/DECRC",
		);
		assert.ok(!writes.includes("i1"), "must not emit erase rows over tall iTerm2 image body");
		assert.ok(writes.includes("tail"));
	});

	it("uploads a new Kitty payload when a second placement in the same frame reuses an uploaded imageId with a different contentKey", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			const makePlacement = (top: number, key: string, payload: string) => ({
				top,
				left: 0,
				columns: 2,
				rows: 1,
				protocol: "kitty" as const,
				imageId: 909,
				hiddenTopRows: 0,
				contentKey: key,
				renderSequence: (_hidden: number, _visible: number, opts?: { placementOnly?: boolean }) =>
					opts?.placementOnly
						? `\x1b_Ga=p,q=2,C=1,c=2,r=1,i=909;\x1b\\`
						: `\x1b_Ga=T,f=100,q=2,C=1,c=2,r=1,i=909;${payload}\x1b\\`,
			});

			let placements = [makePlacement(0, "key-A", "AAAA")];
			tui.setLayoutRoot({
				render: () => createRenderFrame(["", "", "", ""], placements),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			const eventCount = terminal.events.length;
			placements = [makePlacement(0, "key-A", "AAAA"), makePlacement(1, "key-B", "BBBB")];
			tui.requestRender();
			await terminal.waitForRender();

			const secondWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const reuseA = secondWrites.indexOf("a=p,q=2,C=1,c=2,r=1,i=909;");
			const uploadB = secondWrites.indexOf("a=T,f=100,q=2,C=1,c=2,r=1,i=909;BBBB");
			assert.ok(reuseA >= 0, "first placement matching previously uploaded key-A should reuse with a=p");
			assert.ok(uploadB > reuseA, "second placement with different key-B must transmit with a=T, not reuse key-A");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("preserves cell-backed Kitty images on right-side edits with EL0 and re-places via a=p on overlapping row edits", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(16, 3);
			const tui = new TuiAltScreen(terminal);
			let row0 = "    right-1";
			const placement = {
				top: 0,
				left: 0,
				columns: 4,
				rows: 2,
				protocol: "kitty" as const,
				imageId: 910,
				hiddenTopRows: 0,
				contentKey: "kitty-cell-backed",
				renderSequence: (_hidden: number, _visible: number, opts?: { placementOnly?: boolean }) =>
					opts?.placementOnly
						? "\x1b_Ga=p,q=2,C=1,c=4,r=2,i=910;\x1b\\"
						: "\x1b_Ga=T,f=100,q=2,C=1,c=4,r=2,i=910;AAAA\x1b\\",
			};
			tui.setLayoutRoot({
				render: () => createRenderFrame([row0, "    ", "bottom"], [placement]),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			// Edit strictly to the right of the Kitty image: should use \x1b[0K without \x1b[2K or Kitty redraw.
			let eventCount = terminal.events.length;
			row0 = "    right-2";
			tui.requestRender();
			await terminal.waitForRender();
			const rightEditWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(rightEditWrites.includes("\x1b[1;5H\x1b[0m\x1b[0Kright-2"));
			assert.ok(!rightEditWrites.includes("\x1b[2K"), "right-side edit must not erase Kitty cells with EL2");
			assert.ok(!rightEditWrites.includes("i=910"), "right-side edit should not need Kitty re-placement");

			// Edit intersecting columns < rightCol: must re-place via cheap a=p (without \x1b[2J or a=T re-upload).
			eventCount = terminal.events.length;
			row0 = "X   right-2";
			tui.requestRender();
			await terminal.waitForRender();
			const overlapEditWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(
				overlapEditWrites.includes("a=p,q=2,C=1,c=4,r=2,i=910;"),
				"overlapping edit must re-place Kitty via a=p",
			);
			assert.ok(!overlapEditWrites.includes("a=T,"), "overlapping edit must not re-upload Kitty payload");
			assert.ok(!overlapEditWrites.includes("\x1b[2J"), "Kitty-only re-placement must not clear the screen");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("does not treat a bare OSC 8 close as an SGR reset when normalizing image row prefixes", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const terminal = new RecordingTerminal(16, 2);
			const tui = new TuiAltScreen(terminal);
			let row0 = "\x1b[41m\x1b]8;;https://example.com\x07hi\x1b[0m\x1b]8;;\x07  ok";
			const placement = {
				top: 0,
				left: 4,
				columns: 4,
				rows: 1,
				protocol: "sixel" as const,
				imageId: 911,
				hiddenTopRows: 0,
				contentKey: "sixel-osc8-prefix",
				renderSequence: () => "\x1b7\x1bP0;1;0q#0;2;0;0;0#0~~\x1b\\\x1b8",
			};
			tui.setLayoutRoot({
				render: () => createRenderFrame([row0, "bottom"], [placement]),
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();

			const eventCount = terminal.events.length;
			// Remove \x1b[0m before OSC 8 close so spaces after hyperlink now inherit red background (\x1b[41m).
			row0 = "\x1b[41m\x1b]8;;https://example.com\x07hi\x1b]8;;\x07  ok";
			tui.requestRender();
			await terminal.waitForRender();
			const writes = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(
				writes.includes("\x1b[2J"),
				"SGR background change after bare OSC 8 close must trigger Sixel redraw",
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("formatExitFrame transmits a=T when two placements reuse an imageId with different contentKeys", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();

		const eventCount = terminal.events.length;
		const makePlacement = (top: number, key: string, payload: string) => ({
			top,
			left: 0,
			columns: 2,
			rows: 1,
			protocol: "kitty" as const,
			imageId: 912,
			hiddenTopRows: 0,
			contentKey: key,
			renderSequence: (_hidden: number, _visible: number, opts?: { placementOnly?: boolean }) =>
				opts?.placementOnly
					? "\x1b_Ga=p,q=2,C=1,c=2,r=1,i=912;\x1b\\"
					: `\x1b_Ga=T,f=100,q=2,C=1,c=2,r=1,i=912;${payload}\x1b\\`,
		});
		tui.stop({
			exitTranscript: () => [
				createRenderFrame(["r0", "r1"], [makePlacement(0, "exit-A", "AAAA"), makePlacement(1, "exit-B", "BBBB")]),
			],
		});

		const writes = terminal.events
			.slice(eventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(writes.includes("a=T,f=100,q=2,C=1,c=2,r=1,i=912;AAAA"));
		assert.ok(writes.includes("a=T,f=100,q=2,C=1,c=2,r=1,i=912;BBBB"));
		assert.ok(!writes.includes("a=p,"), "different contentKey with same imageId must not reuse via a=p");
	});
});
