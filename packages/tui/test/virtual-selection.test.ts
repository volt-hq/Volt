import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { VirtualList, type VirtualListRow } from "../src/components/virtual-list.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

async function mount(t: TestContext, labels: string[], liveRow?: number) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const terminal = new VirtualTerminal(20, 3);
	const copies: string[] = [];
	const rendered: string[] = [];
	const rows = (values: string[]): VirtualListRow[] =>
		values.map((_, i) => ({
			key: String(i),
			live: i === liveRow,
			component: {
				render() {
					const value = values[i]!;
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

for (const change of ["pending", "measured", "live"]) {
	it(`copies ${change} offscreen growth without changing the painted window`, async (t) => {
		const labels = ["start", "tool", "next", "reply", "body", "end"];
		const { terminal, list, copies, rendered } = await mount(t, labels, change === "live" ? 1 : undefined);
		assert.deepEqual(terminal.getViewport(), ["start", "tool", "next"]);
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;3M");
		list.scrollToEnd();
		await terminal.waitForRender();
		assert.deepEqual(terminal.getViewport(), ["reply", "body", "end"]);
		labels[1] = "changed\nadded\nmore";
		if (change !== "live") list.markDirty("1");
		if (change === "measured") await terminal.waitForRender();
		// A pending update cannot insert lines between two rows still on screen.
		labels[3] = "reply\nnot painted";
		list.markDirty("3");
		rendered.length = 0;
		terminal.sendInput("\x1b[<0;4;2m");
		assert.deepEqual(copies, ["start\ntool\nadded\nmore\nnext\nreply\nbody"]);
		assert.deepEqual(rendered, [labels[1]]);
	});
}

it("keeps painted lines and skips a vanished unseen tail when an offscreen row shrinks", async (t) => {
	const { terminal, list, rows, copies } = await mount(t, ["start", "one\ntwo\nthree\nfour", "reply", "next", "last"]);
	assert.deepEqual(terminal.getViewport(), ["start", "one", "two"]);
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;3M");
	list.scrollToEnd();
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "reply");
	list.setRows(rows(["start", "changed", "reply", "next", "last"]));
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	terminal.sendInput("\x1b[<0;5;1m");
	assert.deepEqual(copies, ["start\none\ntwo\nreply"]);
});

it("keeps a painted suffix after a missing line in a reverse drag", async (t) => {
	const labels = ["start", "middle", "before", "one\ntwo\nthree\nfour", "reply"];
	const { terminal, list, rows, copies } = await mount(t, labels);
	list.scrollToEnd();
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["three", "four", "reply"]);
	terminal.sendInput("\x1b[<0;5;3M");
	terminal.sendInput("\x1b[<32;1;1M");
	list.scrollToStart();
	await terminal.waitForRender();
	labels[3] = "new first";
	list.setRows(rows(labels));
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;1m");
	assert.deepEqual(copies, ["start\nmiddle\nbefore\nnew first\nthree\nfour\nreply"]);
});

it("keeps dragging between surviving endpoints when intermediate rows fold", async (t) => {
	const labels = ["header", "start", "tool1", "tool2", "tool3", "reply\nbody\nend"];
	const { terminal, list, rows, copies } = await mount(t, labels);
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;3;3M");
	for (let step = 0; step < 5; step++) {
		t.mock.timers.tick(50);
		await terminal.waitForRender();
	}
	assert.deepEqual(terminal.getViewport(), ["reply", "body", "end"]);
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	const folded = rows(labels);
	folded.splice(2, 3, { key: "summary", component: rows(["folded tools"])[0]!.component });
	list.setRows(folded);
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<32;2;2M");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(2, 1).inverse, false);
	terminal.sendInput("\x1b[<0;2;2m");
	assert.deepEqual(copies, ["start\nfolded tools\nreply\nbo"]);
});

for (const keepAnchor of [true, false]) {
	it(`releases before a fold repaints the first visible rows: anchor ${keepAnchor ? "kept" : "removed"}`, async (t) => {
		const { terminal, tui, list, rows, copies } = await mount(t, Array.from("abcdef"));
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<32;1;3M");
		list.scrollToEnd();
		await terminal.waitForRender();
		assert.deepEqual(terminal.getViewport(), ["d", "e", "f"]);
		assert.equal(terminal.getCellStyle(0, 2).inverse, true);
		const lease = tui.suspendRendering();
		const next = rows(Array.from("ABCDEF"));
		next.splice(3, 2, { key: "summary", component: rows(["folded"])[0]!.component });
		if (!keepAnchor) next.splice(1, 1);
		list.setRows(next);
		terminal.sendInput("\x1b[<0;1;3m");
		lease.release();
		await terminal.waitForRender();
		assert.deepEqual(copies, keepAnchor ? ["b\nc\nfolded\nf"] : []);
		assert.equal(
			terminal.getViewport().some((line) => line.includes("Copied!")),
			keepAnchor,
		);
	});
}

it("copies a reverse drag when the first visible row disappears outside the selection", async (t) => {
	const { terminal, tui, list, rows, copies } = await mount(t, Array.from("abcdef"));
	list.scrollToEnd();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;1;1M");
	list.scrollToStart();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<32;1;2M");
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["a", "b", "c"]);
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	const lease = tui.suspendRendering();
	list.setRows(rows(Array.from("ABCDEF")).slice(1));
	terminal.sendInput("\x1b[<0;1;2m");
	lease.release();
	assert.deepEqual(copies, ["b\nc\nd\ne\nf"]);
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

for (const timing of ["before", "after"]) {
	it(`copies the highlighted range ${timing} a ScrollView paints a shorter document`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const terminal = new VirtualTerminal(24, 4);
		const copies: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async (text) => {
				copies.push(text);
				return true;
			},
		});
		let lines = ["alpha", "beta界", "gamma", "delta"];
		tui.setLayoutRoot(new ScrollView({ render: () => createRenderFrame(lines), invalidate() {} }));
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;3;4M");
		terminal.sendInput("\x1b[<32;2;1M");
		await terminal.waitForRender();
		const lease = tui.suspendRendering();
		lines = lines.slice(0, 2);
		tui.requestRender();
		if (timing === "after") {
			lease.release();
			await terminal.waitForRender();
		}
		assert.equal(terminal.getViewport()[3], timing === "after" ? "" : "delta");
		assert.equal(terminal.getCellStyle(0, 0).inverse, false);
		assert.equal(terminal.getCellStyle(1, 0).inverse, true);
		assert.equal(terminal.getCellStyle(4, 1).inverse, true);
		terminal.sendInput("\x1b[<0;2;1m");
		lease.release();
		await terminal.waitForRender();
		assert.deepEqual(copies, [timing === "after" ? "lpha\nbeta界" : "lpha\nbeta界\ngamma\ndel"]);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));
	});
}
