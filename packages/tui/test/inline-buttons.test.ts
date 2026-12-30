import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import {
	type Component,
	createRenderFrame,
	HStack,
	hyperlink,
	type InlineButton,
	Markdown,
	ScrollView,
	TuiAltScreen,
	type TuiAltScreenOptions,
	VStack,
	withInlineButtons,
	withTerminalContext,
} from "../src/index.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const url = "https://example.org/";

function row(label: string, buttons: InlineButton[] = []): Component {
	return { invalidate() {}, render: () => withInlineButtons(createRenderFrame([label]), buttons) };
}

async function mount(
	t: TestContext,
	root: Component,
	options: TuiAltScreenOptions = {},
	env: NodeJS.ProcessEnv = { TERM: "foot" },
	width = 20,
) {
	const rawWrites: string[] = [];
	const terminal = new VirtualTerminal(width, 4, { ignoreOsc8: true, rawWrites });
	const tui = new TuiAltScreen(terminal, false, undefined, options);
	withTerminalContext(env, () => {
		// Setting the root schedules the first render, which detects Markdown hyperlink support.
		tui.setLayoutRoot(root);
		tui.start();
	});
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	const send = (code: number, x: number, y = 0, end = "M") =>
		terminal.sendInput(`\x1b[<${code};${x + 1};${y + 1}${end}`);
	const move = async (x: number, y = 0) => {
		send(35, x, y);
		await terminal.waitForRender();
	};
	const click = (x: number, y = 0) => {
		send(0, x, y);
		send(0, x, y, "m");
	};
	const style = (x: number, y = 0) => terminal.getCellStyle(x, y);
	return { terminal, tui, rawWrites, send, move, click, style };
}

it("decorates the same visible cells as a press, including the trailing cell of a wide glyph", async (t) => {
	let presses = 0;
	const child = row(".\x1b[31m修\x1b[0mA.", [{ x: 1, y: 0, width: 3, onPress: () => presses++ }]);
	const { terminal, move, click, style } = await mount(
		t,
		new HStack([
			{ component: row("side"), basis: 4 },
			{ component: child, basis: 16 },
		]),
	);
	await move(6);
	assert.equal(terminal.getViewport()[0]?.trimEnd(), "side.修A.");
	assert.equal(style(5).foreground, 1);
	assert.deepEqual(
		[4, 5, 7, 8].map((x) => style(x).underline),
		[false, true, true, false],
	);
	assert.equal(presses, 0);
	click(7);
	await move(8);
	assert.equal(presses, 1);
	assert.equal(style(7).underline, false);
});

it("insets only the opted-in button, not identical button or link text", async (t) => {
	let presses = 0;
	const label = `修\x1b[31m[ Go ]\x1b[0m [ Go ] ${hyperlink("[ Go ]", url)}`;
	const { move, click, style } = await mount(
		t,
		row(label, [
			{ x: 2, y: 0, width: 6, hoverInset: { left: 1, right: 1 }, onPress: () => presses++ },
			{ x: 9, y: 0, width: 6, onPress() {} },
		]),
		{ openUrl() {} },
		{ TERM: "foot" },
		24,
	);
	await move(2);
	assert.deepEqual(
		[2, 3, 6, 7].map((x) => style(x).underline),
		[false, true, true, false],
	);
	assert.equal(style(3).foreground, 1);
	click(2);
	click(7);
	assert.equal(presses, 2);
	await move(9);
	assert.equal(style(9).underline, true);
	assert.equal(style(14).underline, true);
	await move(16);
	assert.equal(style(16).underline, true);
	assert.equal(style(21).underline, true);
});

it("does not inset clipped edges or cuts around an overlapping button", async (t) => {
	let presses = 0;
	const hoverInset = { left: 1, right: 1 };
	const root = row("abcdefghijklmnopqrst", [
		{ x: 8, y: 0, width: 2, hoverInset, onPress: () => presses++ },
		{ x: -1, y: 0, width: 22, hoverInset, onPress: () => assert.fail("wrong button") },
	]);
	const { move, click, style } = await mount(t, root);
	// Both original edges are offscreen. The first registration owns columns 8 and 9.
	await move(0);
	assert.deepEqual(
		[0, 7, 8, 9, 10, 19].map((x) => style(x).underline),
		[true, true, false, false, true, true],
	);
	await move(8);
	for (let x = 0; x < 20; x++) assert.equal(style(x).underline, false);
	click(8);
	assert.equal(presses, 1, "an empty hover range is still clickable");
});

it("moves between a parent and its nested child without waiting for another paint", async (t) => {
	const events: string[] = [];
	const child = row("leftchildright", [{ x: 4, y: 0, width: 5, onPress: () => events.push("child") }]);
	const card = new VStack([child], {
		buttons: () => [{ x: 0, y: 0, width: 14, onPress: () => events.push("parent") }],
	});
	const { move, click, style } = await mount(t, card);
	const highlights = () => [0, 4, 9].map((x) => style(x).underline);
	await move(0);
	assert.deepEqual(highlights(), [true, false, true]);
	await move(5);
	assert.deepEqual(highlights(), [false, true, false]);
	click(5);
	await move(10);
	assert.deepEqual(highlights(), [true, false, true]);
	click(10);
	assert.deepEqual(events, ["child", "parent"]);
});

it("reconciles scroll, overlay, equal-text replacement and removal without synthetic callbacks", async (t) => {
	let hovers = 0;
	let buttons: InlineButton[] = [{ x: 0, y: 0, width: 3, onPress() {} }];
	const view = new ScrollView({
		invalidate() {},
		render: () => withInlineButtons(createRenderFrame(["run", "run", "three", "four", "five"]), buttons),
	});
	const { tui, terminal, move, style } = await mount(t, view);
	await move(1);
	assert.equal(style(0).underline, true);
	view.scrollTo(1);
	await terminal.waitForRender();
	assert.equal(style(0).underline, false);
	view.scrollTo(0);
	await terminal.waitForRender();
	assert.equal(style(0).underline, true);
	const overlay = tui.showOverlay(row("modal"), { row: 2, col: 0, width: 5 });
	await terminal.waitForRender();
	assert.equal(style(0).underline, false);
	overlay.hide();
	await terminal.waitForRender();
	assert.equal(style(0).underline, true);
	buttons = [{ x: 0, y: 0, width: 3, onPress() {}, onHover: () => hovers++ }];
	tui.requestRender();
	await terminal.waitForRender();
	assert.equal(style(0).underline, false);
	assert.equal(hovers, 0);
	await move(2);
	assert.equal(hovers, 1);
	buttons = [];
	tui.requestRender();
	await terminal.waitForRender();
	await move(1);
	assert.equal(hovers, 1);
});

it("renders only entry and exit for settled motion, while forwarding every real custom hover", async (t) => {
	let hovers = 0;
	const root = row(`run  ${hyperlink("link", url)}  abc`, [
		{ x: 0, y: 0, width: 3, onPress: () => assert.fail("unexpected button press") },
		{ x: 11, y: 0, width: 3, onPress() {}, onHover: () => hovers++ },
	]);
	const { terminal, tui, rawWrites, move, send, style } = await mount(t, root, {
		openUrl: () => assert.fail("unexpected URL activation"),
	});
	const counts = () => {
		const { frames, terminalWrites } = tui.getRenderMetrics();
		return [frames, terminalWrites, rawWrites.length];
	};
	for (const start of [16, 0, 5, 11]) {
		tui.resetRenderMetrics();
		rawWrites.length = 0;
		await move(start);
		assert.deepEqual(counts(), start === 16 ? [0, 0, 0] : [1, 1, 1]);
		assert.equal(style(start).underline, start === 0 || start === 5);
		tui.resetRenderMetrics();
		rawWrites.length = 0;
		for (let i = 1; i <= 100; i++) send(35, start + (i % 3));
		await terminal.waitForRender();
		assert.deepEqual(counts(), [0, 0, 0]);
		assert.equal(hovers, start === 11 ? 101 : 0);
		await move(16);
		assert.deepEqual(counts(), start === 16 ? [0, 0, 0] : [1, 1, 1]);
		assert.equal(style(start).underline, false);
	}
});

it("keeps separate same-URL openings and visible fragments around an overlay", async (t) => {
	const opened: string[] = [];
	const { tui, move, click, style, terminal, rawWrites } = await mount(
		t,
		row(hyperlink("abcdef", url) + hyperlink("g", url)),
		{
			openUrl: (link) => opened.push(link),
		},
	);
	await move(0);
	assert.equal(style(5).underline, true);
	assert.equal(style(6).underline, false);
	const handle = tui.showOverlay(row(hyperlink("X", `${url}top`)), { row: 0, col: 2, width: 2 });
	await terminal.waitForRender();
	assert.deepEqual(
		[0, 2, 3, 4, 6].map((x) => style(x).underline),
		[true, false, false, true, false],
	);
	tui.resetRenderMetrics();
	rawWrites.length = 0;
	await move(4);
	assert.equal(tui.getRenderMetrics().frames, 0);
	assert.equal(tui.getRenderMetrics().terminalWrites, 0);
	assert.equal(rawWrites.length, 0);
	await move(2);
	assert.deepEqual(
		[0, 2, 4].map((x) => style(x).underline),
		[false, true, false],
	);
	click(2);
	handle.hide();
	await terminal.waitForRender();
	click(4);
	assert.deepEqual(opened, [`${url}top`, url]);
});

it("keeps one target across current and non-current search hits without erasing their styles", async (t) => {
	const opened: string[] = [];
	const label = hyperlink("prebookend", url);
	const view = new ScrollView(row(`${label} ${label} ${hyperlink("book", url)}plain`), { primary: true });
	const { terminal, rawWrites, move, click, style, tui } = await mount(
		t,
		view,
		{ openUrl: (link) => opened.push(link) },
		{ TERM: "foot" },
		60,
	);
	terminal.sendInput("\x1b[102;6u");
	for (const key of "book") terminal.sendInput(key);
	await terminal.waitForRender();
	const before = [style(3), style(14)];
	assert.ok(before.some((cell) => cell.inverse));
	for (const [start, index] of [
		[0, 0],
		[11, 1],
	] as const) {
		rawWrites.length = 0;
		await move(start + 4);
		assert.equal(style(start).underline, true);
		assert.equal(style(start + 9).underline, true);
		assert.deepEqual(style(start + 3), before[index]);
		assert.equal(rawWrites.join("").split(url).length - 1, 3);
		tui.resetRenderMetrics();
		await move(start + 8);
		assert.equal(tui.getRenderMetrics().frames, 0);
	}
	await move(23);
	click(23);
	await move(26);
	assert.equal(style(26).underline, false);
	click(26);
	assert.deepEqual(opened, [url]);
});

it("keeps completed selection inverse on an underlined link and opens only an undragged click", async (t) => {
	const opened: string[] = [];
	const copied: string[] = [];
	// Start the drag on a different word so it isn't a double-click selection.
	const { terminal, send, move, style } = await mount(t, row(hyperlink("\x1b[4ma cdef\x1b[24m", url)), {
		openUrl: (link) => opened.push(link),
		copySelection: async (text) => !!copied.push(text),
	});
	await move(0);
	send(0, 0);
	await terminal.waitForRender();
	assert.equal(style(1).inverse, true);
	send(0, 0, 0, "m");
	await terminal.waitForRender();
	send(0, 2);
	send(32, 4);
	await terminal.waitForRender();
	assert.equal(style(0).inverse, false);
	send(0, 4, 0, "m");
	await terminal.waitForRender();
	assert.equal(style(0).inverse, true);
	assert.equal(style(3).inverse, true);
	assert.equal(style(3).underline, true);
	await move(10);
	assert.equal(style(0).inverse, false);
	assert.equal(style(3).inverse, true);
	assert.deepEqual(copied, ["cde"]);
	assert.deepEqual(opened, [url]);
});

it("retains Markdown link colors and underline on hover and exit", async (t) => {
	const opened: string[] = [];
	const { move, click, style } = await mount(
		t,
		new Markdown(`[docs](${url})`, 0, 0, defaultMarkdownTheme),
		{ openUrl: (link) => opened.push(link) },
		{ TERM_PROGRAM: "WezTerm" },
	);
	const before = style(1);
	assert.equal(before.underline, true);
	await move(1);
	assert.deepEqual(style(1), { ...before, inverse: true });
	click(1);
	await move(15);
	assert.deepEqual(style(1), before);
	assert.deepEqual(opened, [url]);
});

it("restores a curly underline across the hovered cell and an overlay cut", async (t) => {
	const { tui, terminal, rawWrites, move } = await mount(
		t,
		row("\x1b[4:3mAB\x1b[24m", [{ x: 0, y: 0, width: 1, onPress() {} }]),
	);
	await move(0);
	assert.ok(rawWrites.at(-1)?.includes("\x1b[4:3m\x1b[7mA\x1b[27mB"));
	tui.showOverlay(row("X"), { row: 0, col: 0, width: 1 });
	await terminal.waitForRender();
	assert.ok(rawWrites.at(-1)?.includes("\x1b[4:3mB"));
});

it("a focused popup replaces the hover owner and dismissal does not click through", async (t) => {
	const events: string[] = [];
	const anchor = row("anchor");
	const { tui, terminal, move, click, send, style } = await mount(
		t,
		new VStack([
			{ component: row(hyperlink("base", url)), basis: 3 },
			{ component: anchor, basis: 1 },
		]),
		{ openUrl: (link) => events.push(link) },
	);
	await move(1);
	assert.equal(style(1).underline, true);
	const show = (label: string) =>
		tui.showOverlay(
			row(label, [{ x: 0, y: 0, width: 5, hoverInset: { left: 1, right: 2 }, onPress: () => events.push(label) }]),
			{
				width: 5,
				popup: { anchor: () => anchor, onHeight() {}, onDismiss: () => tui.hideOverlay() },
			},
		);
	const first = show("first");
	await terminal.waitForRender();
	assert.equal(style(1).underline, false);
	await move(15, 2);
	assert.deepEqual(
		[15, 16, 17, 18, 19].map((x) => style(x, 2).underline),
		[false, true, true, false, false],
	);
	first.hide();
	show("other");
	await terminal.waitForRender();
	click(16, 2);
	send(0, 1);
	await terminal.waitForRender();
	assert.equal(tui.hasOverlay(), false);
	assert.equal(style(1).underline, false);
	send(0, 1, 0, "m");
	await terminal.waitForRender();
	assert.equal(style(1).underline, true);
	assert.deepEqual(events, ["other"]);
});

function scrollingControls(scrollbar: "auto" | "always") {
	return new ScrollView(
		{
			invalidate() {},
			render(width) {
				const lines = Array.from({ length: 12 }, () => `${hyperlink("docs", url)}${" ".repeat(width - 7)}run`);
				return withInlineButtons(
					createRenderFrame(lines),
					lines.map((_, y) => ({ x: width - 3, y, width: 3, onPress: () => assert.fail("unexpected press") })),
				);
			},
		},
		{ scrollbar, scrollbarHideDelayMs: 60000 },
	);
}

it("excludes the overlapping auto thumb on entry and from within the button", async (t) => {
	const view = scrollingControls("auto");
	const { terminal, move, style } = await mount(t, view);
	view.scrollTo(1);
	await terminal.waitForRender();
	assert.notEqual(style(19).background, undefined);
	await move(17);
	assert.equal(style(18).underline, true);
	assert.equal(style(19).underline, false);
	await move(19);
	assert.equal(style(18).underline, false);
});

for (const [label, x] of [
	["button", 17],
	["link", 1],
] as const) {
	it(`restores ${label} feedback on scrollbar release without another move`, async (t) => {
		const view = scrollingControls("always");
		const { terminal, send, style } = await mount(t, view, { openUrl: () => assert.fail("unexpected click") });
		send(0, 19);
		send(32, x, 3);
		await terminal.waitForRender();
		assert.equal(view.scrollTop, 8);
		assert.equal(style(x, 3).underline, false);
		send(0, x, 3, "m");
		await terminal.waitForRender();
		assert.equal(style(x, 3).underline, true);
	});
}

it("never advertises an unopenable link or the button underneath flash padding", async (t) => {
	const { tui, terminal, move, style } = await mount(
		t,
		row(`${hyperlink("docs", url)}${" ".repeat(12)}more`, [{ x: 16, y: 0, width: 4, onPress() {} }]),
	);
	await move(1);
	assert.equal(style(1).underline, false);
	await move(17);
	assert.equal(style(16).underline, true);
	tui.flash("x");
	await terminal.waitForRender();
	assert.equal(style(16).underline, false);
	assert.equal(style(17).underline, false);
});

it("clears feedback on blur and ignores moves until focused, and until repaint after resize", async (t) => {
	const { tui, terminal, move, style } = await mount(t, row("run", [{ x: 0, y: 0, width: 3, onPress() {} }]));
	await move(1);
	assert.equal(style(1).underline, true);
	terminal.setFocus(false);
	await move(2);
	assert.equal(style(1).underline, false);
	terminal.setFocus(true);
	await move(1);
	assert.equal(style(1).underline, true);
	terminal.resize(22, 4);
	await move(1);
	assert.equal(style(1).underline, false);
	await move(1);
	assert.equal(style(1).underline, true);
	tui.setLayoutRoot(row("new", [{ x: 0, y: 0, width: 3, onPress() {} }]));
	await terminal.waitForRender();
	assert.equal(style(1).underline, false);
});

it("changes OSC 22 only on transitions, including custom hover, on supported terminals", async (t) => {
	for (const [env, shape] of [
		[{ TERM_PROGRAM: "iTerm.app" }, "hand2"],
		[{ ITERM_SESSION_ID: "session" }, "hand2"],
		[{ TERM: "xterm-kitty" }, "pointer"],
		[{ TERM_PROGRAM: "ghostty" }, "pointer"],
		[{ TERM: "foot-extra" }, "pointer"],
		[{ TERM: "xterm-256color" }, undefined],
	] as const) {
		let hovers = 0;
		const root = row("run next", [
			{ x: 0, y: 0, width: 3, onPress() {} },
			{ x: 4, y: 0, width: 4, onPress() {}, onHover: () => hovers++ },
		]);
		const { terminal, tui, rawWrites, move, style } = await mount(t, root, {}, env);
		await move(5);
		assert.equal(hovers, 1);
		assert.equal(style(5).underline, false);
		const shapes = () => Array.from(rawWrites.join("").matchAll(/\x1b\]22;(\w*)\x1b\\/g), (match) => match[1]);
		assert.deepEqual(shapes(), shape ? [shape] : []);
		await move(1);
		assert.equal(style(1).underline, true);
		terminal.setFocus(false);
		assert.deepEqual(shapes(), shape ? [shape, ""] : []);
		await terminal.waitForRender();
		terminal.setFocus(true);
		await move(2);
		tui.stop({ preserveScreen: true });
		assert.deepEqual(shapes(), shape ? [shape, "", shape, ""] : []);
		assert.equal(hovers, 1);
	}
});

it("never acquires hover in mouse-disabled or button-motion-only terminals", async (t) => {
	for (const env of [
		{ TERM_PROGRAM: "tmux" },
		{ TMUX: "session" },
		{ ZELLIJ: "0" },
		{ STY: "0" },
		{ TERM: "screen-256color" },
		{ TERM: "tmux-256color" },
		{},
	]) {
		const mouse = Object.keys(env).length > 0;
		const { move, click, style, rawWrites } = await mount(
			t,
			row("run more", [
				{ x: 0, y: 0, width: 3, onPress() {} },
				{ x: 4, y: 0, width: 4, onPress() {}, onHover: () => assert.fail("unexpected hover") },
			]),
			{ mouse },
			env,
		);
		click(1);
		await move(1);
		assert.equal(style(1).underline, false);
		await move(5);
		assert.ok(!rawWrites.join("").includes("\x1b[?1003h"));
		assert.ok(!rawWrites.join("").includes("\x1b]22;"));
	}
});

it("runs passive onPointerDown before button press without blocking link hover or text selection", async (t) => {
	const events: string[] = [];
	const copied: string[] = [];
	const pane = new VStack(
		[row(`btn  ${hyperlink("link", url)}  selectme`, [{ x: 0, y: 0, width: 3, onPress: () => events.push("btn") }])],
		{ onPointerDown: () => events.push("focus-pane") },
	);
	const { terminal, send, move, click, style } = await mount(
		t,
		pane,
		{
			openUrl: () => events.push("open-url"),
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		},
		{ TERM: "foot" },
		30,
	);
	// Hovering over OSC 8 link is NOT suppressed by onPointerDown.
	await move(6);
	assert.equal(style(6).underline, true);
	// Clicking button runs onPointerDown before button.onPress.
	click(1);
	assert.deepEqual(events, ["focus-pane", "btn"]);
	// Drag selection still works inside the pane.
	events.length = 0;
	send(0, 11);
	send(32, 18);
	send(0, 18, 0, "m");
	await terminal.waitForRender();
	assert.deepEqual(events, ["focus-pane"]);
	assert.deepEqual(copied, ["selectme"]);
});
