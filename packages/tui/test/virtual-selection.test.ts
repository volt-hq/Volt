import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { VirtualList } from "../src/components/virtual-list.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

async function mount(t: TestContext, labels: string[]) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new VirtualTerminal(20, 3);
	const copies: string[] = [];
	const rendered: string[] = [];
	const rows = (values: string[]) =>
		values.map((value, i) => ({
			key: String(i),
			component: {
				render() {
					rendered.push(value);
					return createRenderFrame(value.split("\n"));
				},
				invalidate() {},
			},
		}));
	const list = new VirtualList(rows(labels), { frameCacheLines: 1 });
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copySelection: async (text) => {
			copies.push(text);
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
	return { terminal, tui, list, rows, copies, rendered };
}

for (const up of [false, true]) {
	for (const early of [false, true]) {
		it(`keeps the last ${up ? "up" : "down"} step when released ${early ? "before" : "after"} paint`, async (t) => {
			const { terminal, tui, list, copies } = await mount(t, ["aa", "bb", "cc", "dd"]);
			if (up) {
				list.scrollToEnd();
				await terminal.waitForRender();
			}
			const edge = up ? 1 : 3;
			const lease = tui.suspendRendering();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput(`\x1b[<32;1;${edge}M`);
			t.mock.timers.tick(100); // one step succeeds, the next hits the boundary
			assert.equal(list.scrollTop, up ? 0 : 1);
			if (!early) {
				lease.release();
				await terminal.waitForRender();
				assert.equal(terminal.getCellStyle(0, edge - 1).inverse, true);
			}
			terminal.sendInput(`\x1b[<0;1;${edge}m`);
			lease.release();
			await terminal.waitForRender();
			assert.deepEqual(copies, [early ? "bb\nc" : up ? "aa\nbb\nc" : "bb\ncc\nd"]);
		});
	}
}

it("discards the pending edge step on focus loss", async (t) => {
	const { terminal, tui, copies } = await mount(t, ["aa", "bb", "cc", "dd"]);
	const lease = tui.suspendRendering();
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;1;3M");
	t.mock.timers.tick(100);
	terminal.setFocus(false);
	lease.release();
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[2], "dd");
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	terminal.setFocus(true);
	terminal.sendInput("\x1b[<0;1;3m");
	assert.deepEqual(copies, []);
});

for (const change of ["clear", "replace"] as const) {
	it(`copies the painted window in reverse before a pending ${change}`, async (t) => {
		const { tui, list, rows, copies, terminal, rendered } = await mount(t, ["a界b", "middle", "end"]);
		const lease = tui.suspendRendering();
		list.setRows(change === "clear" ? [] : rows(["new", "unseen", "xyz"]));
		rendered.length = 0;
		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<32;3;1M");
		terminal.sendInput("\x1b[<0;3;1m");
		assert.deepEqual(copies, ["界b\nmiddle\nen"]);
		assert.deepEqual(rendered, []);
		lease.release();
		await terminal.waitForRender();
		if (change === "replace") {
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<32;6;2M");
			terminal.sendInput("\x1b[<0;6;2m");
			assert.deepEqual(copies, ["界b\nmiddle\nen", "unseen"]);
		}
	});
}

it("retains selected lines that scroll out, but uses the latest paint on return", async (t) => {
	const { terminal, list, rows, copies, rendered } = await mount(t, ["one\ntwo", "three", "four", "five", "six"]);
	terminal.sendInput("\x1b[<0;2;1M");
	terminal.sendInput("\x1b[<32;5;3M");
	list.scrollBy(3);
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "four");
	list.setRows(rows(["OLD\nOLD", "changed", "four", "five", "six"]));
	await terminal.waitForRender();
	list.scrollBy(-1);
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "changed");
	rendered.length = 0;
	terminal.sendInput("\x1b[<0;3;3m");
	assert.deepEqual(copies, ["ne\ntwo\nchanged\nfour\nfiv"]);
	assert.deepEqual(rendered, []);
});

it("retains a reverse drag and cancels when the committed anchor disappears", async (t) => {
	const { terminal, list, rows, copies } = await mount(t, ["a", "b", "c", "d", "e", "f"]);
	list.scrollToEnd();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;1;1M");
	list.scrollToStart();
	await terminal.waitForRender();
	list.setRows(rows(["a", "b", "c", "D", "E", "F"]));
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;2m");
	assert.deepEqual(copies, ["b\nc\nd\ne\nf"]);
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;1;3M");
	list.setRows([]);
	await terminal.waitForRender();
	list.setRows(rows(["x", "y", "z"]));
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;3m");
	assert.equal(copies.length, 1);
});

it("drops offscreen fragments after the drag contracts past them", async (t) => {
	const { terminal, list, rows, copies } = await mount(t, Array.from("abcdefghi"));
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;1;3M");
	for (const top of [3, 6, 0]) {
		list.scrollTo(top);
		await terminal.waitForRender();
	}
	// Jump over the now unselected rows without painting them again.
	list.setRows(rows(Array.from("abcDEFghi")));
	list.scrollToEnd();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;2m");
	assert.deepEqual(copies, ["a\nb\nc\nD\nE\nF\ng\nh"]);
});

it("fills never-painted gaps lazily without rendering the painted endpoints", async (t) => {
	const { terminal, list, copies, rendered } = await mount(t, ["a", "b", "c", "d", "e", "f", "g", "h"]);
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;1;3M");
	list.scrollToEnd();
	await terminal.waitForRender();
	rendered.length = 0;
	terminal.sendInput("\x1b[<0;1;2m");
	assert.deepEqual(copies, ["a\nb\nc\nd\ne\nf\ng"]);
	assert.deepEqual(rendered, ["d", "e"]);
});
