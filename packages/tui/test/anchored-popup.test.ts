import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import type { Component, MouseEvent } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function fixture({ fitContentWidth = false } = {}) {
	const terminal = new VirtualTerminal(24, 7);
	let pastes = 0;
	const tui = new TuiAltScreen(terminal, false, undefined, { onRightClickPaste: () => pastes++ });
	const under: MouseEvent[] = [];
	const anchor: Component = {
		render: () => createRenderFrame(["anchor"]),
		invalidate() {},
		handleMouse: (event) => !!under.push(event),
	};
	const scroller = new ScrollView(new Text("line\n".repeat(20), 0, 0), { primary: true });
	const left = new VStack([
		{ component: scroller, basis: 0, grow: 1 },
		{ component: anchor, basis: 1, shrink: 0 },
	]);
	tui.setLayoutRoot(
		new HStack([
			{ component: left, basis: 0, grow: 1 },
			{ component: new Text("pane", 0, 0), basis: 6 },
		]),
	);
	tui.start();
	tui.setFocus(anchor);
	const events: MouseEvent[] = [];
	const wheel: number[] = [];
	let height = 0;
	const popup: Component = {
		render: () => createRenderFrame([`rows ${height}`, "second", "third"]),
		invalidate() {},
		handleMouse: (event) => !!events.push(event),
	};
	const handle = tui.showOverlay(popup, {
		width: 10,
		fitContentWidth,
		popup: {
			anchor: () => anchor,
			onHeight: (rows) => {
				height = rows;
			},
			onWheel: (direction) => wheel.push(direction),
			onDismiss: () => handle.hide(),
		},
	});
	tui.renderNow();
	return { tui, terminal, handle, scroller, anchor, events, under, wheel, pastes: () => pastes };
}

describe("fullscreen anchored popups", () => {
	it("uses this frame's pane and available height, clips on resize and closes without room", async (t) => {
		const { tui, terminal, events, anchor } = fixture();
		t.after(() => tui.stop());
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[3]?.indexOf("rows 6"), 8);
		terminal.resize(14, 3);
		tui.renderNow();
		await terminal.waitForRender();
		const screen = terminal.getViewport();
		assert.ok(screen[0]?.startsWith("rows 2"));
		assert.ok(screen[1]?.startsWith("second"));
		assert.ok(screen[2]?.startsWith("anchor"));
		terminal.sendInput("\x1b[<0;8;2M");
		assert.equal(events[0]?.x, 7);
		assert.equal(events[0]?.y, 1);
		terminal.resize(14, 1);
		tui.renderNow();
		assert.equal(tui.hasOverlay(), false);
		assert.equal(tui.getFocusedComponent(), anchor);
	});

	it("anchors a fitted popup at the pane's right edge and limits clicks to its rendered width", async (t) => {
		const { tui, terminal, events } = fixture({ fitContentWidth: true });
		t.after(() => tui.stop());
		await terminal.waitForRender();
		// Six columns of content end at column 18, just before the other pane.
		assert.equal(terminal.getViewport()[3]?.indexOf("rows 6"), 12);
		terminal.sendInput("\x1b[<0;18;4M");
		assert.equal(events[0]?.x, 5);
		terminal.sendInput("\x1b[<0;19;4M");
		assert.equal(tui.hasOverlay(), false);
		assert.equal(events.length, 1);
	});

	it("routes local presses, hover and wheel only to the front popup; outside press never clicks through", (t) => {
		const { tui, terminal, events, under, wheel, pastes, scroller } = fixture();
		t.after(() => tui.stop());
		const before = scroller.scrollTop;
		for (const nonCapturing of [false, true]) {
			const other = tui.showOverlay(new Text("top", 0, 0), { nonCapturing });
			tui.renderNow();
			terminal.sendInput("\x1b[<35;10;4M");
			other.hide();
		}
		tui.renderNow();
		for (const code of [35, 0, 2, 65, 64]) terminal.sendInput(`\x1b[<${code};10;4M`);
		terminal.sendInput("\x1b[<65;3;1M");
		assert.deepEqual(
			events.map(({ kind, button, x, y }) => [kind, button, x, y]),
			[
				["move", "none", 1, 0],
				["down", "left", 1, 0],
				["down", "right", 1, 0],
			],
		);
		assert.deepEqual(wheel, [1, -1]);
		assert.equal(scroller.scrollTop, before);
		assert.equal(pastes(), 0);
		terminal.sendInput("\x1b[<0;3;7M");
		terminal.sendInput("\x1b[<0;3;7m");
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(under, []);
		terminal.sendInput("\x1b[<0;3;7M");
		assert.equal(under.length, 1);
	});

	it("drops an unmounted anchor", (t) => {
		const { tui } = fixture();
		t.after(() => tui.stop());
		tui.setLayoutRoot(new Text("other", 0, 0));
		tui.renderNow();
		assert.equal(tui.hasOverlay(), false);
	});
});
