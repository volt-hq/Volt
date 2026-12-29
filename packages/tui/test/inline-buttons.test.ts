import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type Component,
	createRenderFrame,
	HStack,
	hyperlink,
	InlineButtons,
	ScrollView,
	Text,
	TuiAltScreen,
	type TuiAltScreenOptions,
	withTerminalContext,
} from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function mount(root: Component, env: NodeJS.ProcessEnv, options: TuiAltScreenOptions = {}) {
	const terminal = new VirtualTerminal(20, 3);
	const tui = new TuiAltScreen(terminal, false, undefined, options);
	tui.setLayoutRoot(root);
	withTerminalContext(env, () => tui.start());
	tui.renderNow();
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
