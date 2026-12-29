import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Component,
	createRenderFrame,
	HStack,
	hyperlink,
	InlineButtons,
	Markdown,
	ScrollView,
	Text,
	TuiAltScreen,
	type TuiAltScreenOptions,
	VStack,
	withTerminalContext,
} from "../src/index.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function mount(root: Component, env: NodeJS.ProcessEnv, options: TuiAltScreenOptions = {}) {
	const terminal = new VirtualTerminal(20, 3);
	const tui = new TuiAltScreen(terminal, false, undefined, options);
	tui.setLayoutRoot(root);
	withTerminalContext(env, () => {
		tui.start();
		tui.renderNow();
	});
	const move = (x: number, y = 0) => terminal.sendInput(`\x1b[<35;${x + 1};${y + 1}M`);
	return { terminal, tui, move };
}

function control() {
	const buttons = new InlineButtons();
	const component = {
		presses: 0,
		visible: true,
		handleMouse: buttons.handleMouse,
		invalidate() {},
		render() {
			buttons.clear();
			if (this.visible) buttons.add({ x: 1, y: 0, width: 3, onPress: () => this.presses++ });
			return createRenderFrame([".\x1b[31m修\x1b[0mA."]);
		},
	};
	return component;
}

function scrollingControls(scrollbar: "auto" | "always") {
	const buttons = new InlineButtons();
	const presses: number[] = [];
	const view = new ScrollView(
		{
			handleMouse: buttons.handleMouse,
			invalidate() {},
			render(width) {
				buttons.clear();
				const lines = Array.from({ length: 12 }, (_, y) => {
					buttons.add({ x: width - 3, y, width: 3, onPress: () => presses.push(y) });
					return `${hyperlink("docs", "https://example.com/")}${" ".repeat(width - 7)}run`;
				});
				return createRenderFrame(lines);
			},
		},
		{ scrollbar, scrollbarHideDelayMs: 60_000 },
	);
	return { view, presses };
}

describe("fullscreen inline buttons", () => {
	it("uses the same cells for a press and the underline, without repainting each movement", async (t) => {
		const button = control();
		const root = new HStack([
			{ component: new Text("side", 0, 0), basis: 4 },
			{ component: button, basis: 16 },
		]);
		const { terminal, tui, move } = mount(root, { TERM: "xterm-ghostty" });
		t.after(() => tui.stop());
		move(6);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer"]);
		assert.equal(button.presses, 0);
		assert.equal(terminal.getViewport()[0]?.trimEnd(), "side.修A.");
		assert.equal(terminal.getCellStyle(4, 0).underline, false);
		assert.equal(terminal.getCellStyle(5, 0).underline, true);
		assert.equal(terminal.getCellStyle(5, 0).foreground, 1);
		assert.equal(terminal.getCellStyle(7, 0).underline, true);
		assert.equal(terminal.getCellStyle(8, 0).underline, false);
		const frames = tui.getRenderMetrics().frames;
		move(5);
		move(7);
		await terminal.waitForRender();
		assert.equal(tui.getRenderMetrics().frames, frames);
		terminal.sendInput("\x1b[<0;8;1M");
		terminal.sendInput("\x1b[<0;8;1m");
		assert.equal(button.presses, 1);
		move(8);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer", ""]);
		assert.equal(terminal.getCellStyle(7, 0).underline, false);
	});

	it("updates a stationary pointer after scrolling, overlays and button removal", async (t) => {
		const button = control();
		const view = new ScrollView({
			handleMouse: button.handleMouse,
			invalidate() {},
			render: () => createRenderFrame([...button.render().lines, "second", "third", "fourth"]),
		});
		const { terminal, tui, move } = mount(view, { TERM_PROGRAM: "iTerm.app" });
		t.after(() => tui.stop());
		move(1);
		tui.renderNow();
		view.scrollTo(1);
		tui.renderNow();
		view.scrollTo(0);
		tui.renderNow();
		const overlay = tui.showOverlay(new Text("modal", 0, 0));
		tui.renderNow();
		overlay.hide();
		tui.renderNow();
		button.visible = false;
		tui.renderNow();
		await terminal.flush();
		assert.deepEqual(terminal.pointerShapes, ["hand2", "", "hand2", "", "hand2", ""]);
		assert.equal(terminal.getCellStyle(1, 0).underline, false);
	});

	it("restores the terminal pointer on blur and before leaving fullscreen", async () => {
		const { terminal, tui, move } = mount(control(), { TERM: "xterm-kitty" });
		move(1);
		tui.renderNow();
		terminal.setFocus(false);
		terminal.setFocus(true);
		tui.renderNow();
		await terminal.flush();
		assert.equal(terminal.getCellStyle(1, 0).underline, false);
		move(1);
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		await terminal.flush();
		assert.deepEqual(terminal.pointerShapes, ["pointer", "", "pointer", ""]);
	});

	it("only highlights an actionable OSC 8 span, retaining click versus drag behavior", async (t) => {
		const url = "https://example.com/";
		const opened: string[] = [];
		const link = `\x1b]8;id=target;${url}\x07修\x1b[1mA\x1b[0m\x1b]8;;\x07`;
		const { terminal, tui, move } = mount(
			new Text(`${link} ${hyperlink("more", url)}`, 0, 0),
			{ TERM: "foot" },
			{
				openUrl: (target) => opened.push(target),
			},
		);
		t.after(() => tui.stop());
		// xterm itself underlines every OSC 8 link. Check the SGR that Volt sends to other terminals.
		const writes = t.mock.method(terminal, "write");
		move(1);
		tui.renderNow();
		await terminal.flush();
		assert.deepEqual(terminal.pointerShapes, ["pointer"]);
		const output = writes.mock.calls.map(({ arguments: [data] }) => data).join("");
		assert.ok(output.includes("\x1b[4m修"));
		assert.ok(output.includes("\x1b[4mA\x1b[24m"));
		assert.ok(output.includes(hyperlink("more", url)));
		assert.deepEqual(opened, []);
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		tui.renderNow();
		await terminal.flush();
		assert.deepEqual(terminal.pointerShapes, ["pointer", ""]);
		terminal.sendInput("\x1b[<0;7;1m");
		assert.deepEqual(opened, [url]);
	});

	it("visibly highlights and restores an underlined Markdown link without a pointing hand", async (t) => {
		const url = "https://example.com/";
		const opened: string[] = [];
		const markdown = new Markdown(`[docs](${url})`, 0, 0, defaultMarkdownTheme);
		const { terminal, tui, move } = mount(
			markdown,
			{ TERM_PROGRAM: "WezTerm" },
			{ openUrl: (target) => opened.push(target) },
		);
		t.after(() => tui.stop());
		const resting = markdown.render(terminal.columns).lines[0]!;
		assert.ok(resting.includes("\x1b[4mdocs\x1b[24m"));
		const writes = t.mock.method(terminal, "write");
		move(1);
		await terminal.waitForRender();
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes(resting.replace("docs", "\x1b[7mdocs\x1b[27m")));
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		assert.deepEqual(opened, [url]);
		move(5);
		await terminal.waitForRender();
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes(resting));
		assert.deepEqual(terminal.pointerShapes, []);
	});

	it("leaves the curly underline on the cell after a hovered button", async (t) => {
		const buttons = new InlineButtons();
		buttons.add({ x: 0, y: 0, width: 1, onPress() {} });
		const row = "\x1b[4:3mAB\x1b[24m";
		const root = { handleMouse: buttons.handleMouse, invalidate() {}, render: () => createRenderFrame([row]) };
		const { terminal, tui, move } = mount(root, { TERM: "foot" });
		t.after(() => tui.stop());
		const writes = t.mock.method(terminal, "write");
		move(0);
		await terminal.waitForRender();
		assert.equal(terminal.getCellStyle(1, 0).underline, true);
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes("\x1b[4:3m\x1b[7mA\x1b[27mB"));
		move(1);
		await terminal.waitForRender();
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes(row));

		// Compositing over A must replay the original underline, not a plain one, on B.
		tui.showOverlay(new Text("X", 0, 0), { row: 0, col: 0, width: 1 });
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("XB"));
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes("\x1b[4:3mB"));
	});

	it("treats an omitted SGR parameter as a reset before restoring the next cell", async (t) => {
		const buttons = new InlineButtons();
		buttons.add({ x: 1, y: 0, width: 1, onPress() {} });
		const row = "\x1b[7mZ\x1b[;4mAB\x1b[0m";
		const root = { handleMouse: buttons.handleMouse, invalidate() {}, render: () => createRenderFrame([row]) };
		const { terminal, tui, move } = mount(root, { TERM: "foot" });
		t.after(() => tui.stop());
		const writes = t.mock.method(terminal, "write");
		move(1);
		await terminal.waitForRender();
		assert.ok(writes.mock.calls.at(-1)?.arguments[0].includes("\x1b[;4m\x1b[7mA\x1b[27mB"));
	});

	it("restores inverse video and re-evaluates the style after a reset inside a label", async (t) => {
		const label = "\x1b[7;4:2m修\x1b[0m\x1b[58;5;4mA\x1b[4:0mB";
		const link = hyperlink(label, "https://example.com/");
		const { terminal, tui, move } = mount(new Text(link, 0, 0), { TERM: "foot" }, { openUrl() {} });
		t.after(() => tui.stop());
		const writes = t.mock.method(terminal, "write");
		move(1);
		await terminal.waitForRender();
		const output = writes.mock.calls.at(-1)?.arguments[0];
		assert.ok(output);
		assert.ok(output.includes("\x1b[7;4:2m\x1b[27m修\x1b[7m\x1b[0m"));
		assert.ok(output.includes("\x1b[58;5;4m\x1b[4mA\x1b[24m\x1b[4:0m\x1b[4mB\x1b[24m"));
	});

	it("highlights and opens an uncovered link during transcript search", async (t) => {
		const url = "https://example.com/";
		const opened: string[] = [];
		const { terminal, tui, move } = mount(
			new Text(hyperlink("docs", url), 0, 0),
			{ TERM: "foot" },
			{
				openUrl: (target) => opened.push(target),
			},
		);
		t.after(() => tui.stop());
		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("Find transcript")));
		const writes = t.mock.method(terminal, "write");
		move(1);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer"]);
		assert.ok(writes.mock.calls.some(({ arguments: [data] }) => data.includes("\x1b[4mdocs\x1b[24m")));
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		assert.deepEqual(opened, [url]);
	});

	it("keeps text after an exact search match outside the matched link", async (t) => {
		const url = "https://example.com/";
		const opened: string[] = [];
		const view = new ScrollView(new Text(`see ${hyperlink("book", url)} plain`, 0, 0), { primary: true });
		const { terminal, tui, move } = mount(view, { TERM: "foot" }, { openUrl: (target) => opened.push(target) });
		t.after(() => tui.stop());
		terminal.resize(40, 6);
		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		for (const key of "book") terminal.sendInput(key);
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/1")));
		move(6);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer"]);
		terminal.sendInput("\x1b[<0;7;1M");
		terminal.sendInput("\x1b[<0;7;1m");
		assert.deepEqual(opened, [url]);
		move(10);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer", ""]);
		assert.equal(terminal.getCellStyle(10, 0).underline, false);
		terminal.sendInput("\x1b[<0;11;1M");
		terminal.sendInput("\x1b[<0;11;1m");
		assert.deepEqual(opened, [url]);
	});

	it("uses the visible overlay link but never clicks through a focused popup", async (t) => {
		const anchor = new Text("anchor", 0, 0);
		const root = new VStack([new Text(hyperlink("base", "https://example.com/base"), 0, 0), anchor]);
		const opened: string[] = [];
		const { terminal, tui, move } = mount(root, { TERM: "foot" }, { openUrl: (url) => opened.push(url) });
		t.after(() => tui.stop());
		const popup = tui.showOverlay(new Text("popup", 0, 0), {
			width: 5,
			popup: { anchor: () => anchor, onHeight() {}, onDismiss: () => popup.hide() },
		});
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.includes("popup"));
		move(1);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, []);
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(opened, []);

		const url = "https://example.com/top";
		tui.showOverlay(new Text(hyperlink("top", url), 0, 0), { row: 0, col: 0, width: 5 });
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, ["pointer"]);
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		assert.deepEqual(opened, [url]);
	});

	it("clears a right-edge button's hover on entering an overlapping auto thumb", async (t) => {
		const { view, presses } = scrollingControls("auto");
		const { terminal, tui, move } = mount(view, { TERM: "foot" });
		t.after(() => tui.stop());
		view.scrollTo(1);
		await terminal.waitForRender();
		assert.notEqual(terminal.getCellStyle(19, 0).background, undefined);
		move(17);
		await terminal.waitForRender();
		assert.equal(terminal.getCellStyle(17, 0).underline, true);
		const frames = tui.getRenderMetrics().frames;
		move(18);
		await terminal.waitForRender();
		assert.equal(tui.getRenderMetrics().frames, frames);
		move(19);
		await terminal.waitForRender();
		assert.equal(terminal.getCellStyle(17, 0).underline, false);
		assert.deepEqual(terminal.pointerShapes, ["pointer", ""]);
		terminal.sendInput("\x1b[<0;20;1M");
		terminal.sendInput("\x1b[<32;20;3M");
		terminal.sendInput("\x1b[<0;20;3m");
		assert.equal(view.scrollTop, 9);
		assert.deepEqual(presses, []);
	});

	for (const [label, column] of [
		["run", 18],
		["docs", 2],
	] as const) {
		it(`restores hover on ${label} when a scrollbar drag ends without another move`, async (t) => {
			const { view, presses } = scrollingControls("always");
			const opened: string[] = [];
			const { terminal, tui } = mount(view, { TERM: "foot" }, { openUrl: (url) => opened.push(url) });
			t.after(() => tui.stop());
			const writes = t.mock.method(terminal, "write");
			const highlighted = () =>
				writes.mock.calls.some(({ arguments: [data] }) => data.includes(`\x1b[4m${label}\x1b[24m`));
			terminal.sendInput("\x1b[<0;20;1M");
			terminal.sendInput(`\x1b[<32;${column};3M`);
			await terminal.waitForRender();
			assert.equal(view.scrollTop, 9);
			assert.equal(highlighted(), false);
			assert.deepEqual(terminal.pointerShapes, []);
			terminal.sendInput(`\x1b[<0;${column};3m`);
			await terminal.waitForRender();
			assert.equal(highlighted(), true);
			assert.deepEqual(terminal.pointerShapes, ["pointer"]);
			assert.deepEqual(presses, []);
			assert.deepEqual(opened, []);
		});
	}

	it("does not advertise a hyperlink without an opener", async (t) => {
		const { terminal, tui, move } = mount(new Text(hyperlink("link", "https://example.com"), 0, 0), { TERM: "foot" });
		t.after(() => tui.stop());
		const frames = tui.getRenderMetrics().frames;
		move(1);
		await terminal.waitForRender();
		assert.deepEqual(terminal.pointerShapes, []);
		assert.equal(tui.getRenderMetrics().frames, frames);
	});

	it("falls back to styling alone, and avoids sticky hover without passive motion", async () => {
		for (const { env, mouse, underline } of [
			{ env: { TERM_PROGRAM: "unknown" }, mouse: true, underline: true },
			{ env: { TERM_PROGRAM: "ghostty", TMUX: "session" }, mouse: true, underline: false },
			{ env: { TERM_PROGRAM: "ghostty", STY: "session" }, mouse: true, underline: false },
			{ env: { TERM_PROGRAM: "ghostty", ZELLIJ: "session" }, mouse: true, underline: false },
			{ env: { TERM_PROGRAM: "ghostty" }, mouse: false, underline: false },
		]) {
			const { terminal, tui, move } = mount(control(), env, { mouse });
			move(1);
			tui.renderNow();
			await terminal.flush();
			assert.deepEqual(terminal.pointerShapes, []);
			assert.equal(terminal.getCellStyle(1, 0).underline, underline);
			tui.stop();
		}
	});
});
