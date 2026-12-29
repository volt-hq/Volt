import assert from "node:assert/strict";
import { it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { VirtualList } from "../src/components/virtual-list.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { hyperlink } from "../src/terminal-image.ts";
import type { Component } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function press(terminal: VirtualTerminal, column: number, row: number): void {
	terminal.sendInput(`\x1b[<0;${column + 1};${row + 1}M`);
	terminal.sendInput(`\x1b[<0;${column + 1};${row + 1}m`);
}

it("honors the painted thumb, not the pending one, above a mouse handler", async (t) => {
	const terminal = new VirtualTerminal(10, 6);
	const events: string[] = [];
	const frame = createRenderFrame(Array.from({ length: 24 }, () => "0123456789"));
	const child: Component = {
		render: () => frame,
		invalidate() {},
		handleMouse: ({ kind, x, y }) => !!events.push(`${kind}:${x},${y}`),
	};
	const view = new ScrollView(child, { scrollbar: "auto", scrollbarHideDelayMs: 60000 });
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(view);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	view.scrollTo(1);
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(9, 0).background, 8);
	const lease = tui.suspendRendering();
	view.scrollToEnd();
	press(terminal, 9, 0);
	assert.deepEqual(events, []);
	press(terminal, 9, 5);
	assert.deepEqual(events, ["down:9,6", "up:9,6"]);
	events.length = 0;
	lease.release();
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(9, 5).background, 8);
	press(terminal, 9, 5);
	assert.deepEqual(events, []);
	press(terminal, 9, 0);
	assert.deepEqual(events, ["down:9,18", "up:9,18"]);
});

it("resolves keyed virtual rows before and after a pending scroll without rendering for hit tests", async (t) => {
	const terminal = new VirtualTerminal(30, 3);
	const opened: string[] = [];
	const copied: string[] = [];
	let renders = 0;
	const rows = Array.from({ length: 10 }, (_, i) => ({
		key: `row${i}`,
		component: {
			render() {
				renders++;
				return createRenderFrame([hyperlink(`line${i}`, `https://example.org/${i}`)]);
			},
			invalidate() {},
		},
	}));
	const list = new VirtualList(rows, { frameCacheLines: 1 });
	const tui = new TuiAltScreen(terminal, false, undefined, {
		openUrl: (url) => opened.push(url),
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.setLayoutRoot(list);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();
	const lease = tui.suspendRendering();
	list.setRows([{ key: "new", component: rows[0]!.component }, ...rows]);
	list.scrollToEnd();
	const before = renders;
	press(terminal, 1, 1);
	assert.equal(renders, before);
	assert.deepEqual(opened, ["https://example.org/1"]);
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;1M");
	terminal.sendInput("\x1b[<0;5;1m");
	assert.deepEqual(copied, ["line0"]);
	lease.release();
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[1], "line8");
	press(terminal, 1, 1);
	assert.deepEqual(opened, ["https://example.org/1", "https://example.org/8"]);
});

it("offers only real events and lets a declining handler fall through to a link", async (t) => {
	for (const consume of [true, false]) {
		const terminal = new VirtualTerminal(20, 3);
		const opened: string[] = [];
		const events: string[] = [];
		const url = "https://example.org/";
		const tui = new TuiAltScreen(terminal, false, undefined, { openUrl: (target) => opened.push(target) });
		tui.setLayoutRoot({
			render: () => createRenderFrame([hyperlink("label", url)]),
			invalidate() {},
			handleMouse({ kind }) {
				events.push(kind);
				return consume;
			},
		});
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		tui.resetRenderMetrics();
		terminal.sendInput("\x1b[<35;1;1M");
		await terminal.waitForRender();
		assert.equal(tui.getRenderMetrics().frames, 0);
		assert.equal(tui.getRenderMetrics().terminalWrites, 0);
		press(terminal, 0, 0);
		await terminal.waitForRender();
		assert.deepEqual(events, consume ? ["move", "down", "up"] : ["move", "down"]);
		assert.deepEqual(opened, consume ? [] : [url]);
	}
});
