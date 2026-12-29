import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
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

it("clips a completed selection within its row when the row shrinks, and clears if only vanished lines were selected", async (t) => {
	const labels = ["L0\nL1\nL2\nL3", "unrelated-1", "unrelated-2"];
	const terminal = new VirtualTerminal(24, 5);
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: { render: () => createRenderFrame(labels[i]!.split("\n")), invalidate() {} },
		})),
	);
	const tui = new TuiAltScreen(terminal, false, undefined, { copySelection: async () => true });
	tui.setLayoutRoot(list);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();

	// Select L0..L3 inside row "0" and complete the selection.
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;2;4M");
	terminal.sendInput("\x1b[<0;2;4m");
	await terminal.waitForRender();

	// Shrink row "0" to 2 lines: surviving L0..L1 stay highlighted; unrelated rows stay unhighlighted.
	labels[0] = "L0\nL1";
	list.markDirty("0");
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[2], "unrelated-1");
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(1, 1).inverse, true);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	assert.equal(terminal.getCellStyle(0, 3).inverse, false);

	// Re-growing row "0" must not expand the already-clamped completed selection onto newly appended lines.
	labels[0] = "L0\nL1\nNEW2\nNEW3";
	list.markDirty("0");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(1, 1).inverse, true);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	assert.equal(terminal.getCellStyle(0, 3).inverse, false);

	// Select solely within tail lines NEW2..NEW3, then shrink row "0" back to L0\nL1: selection collapses cleanly.
	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;4;4M");
	terminal.sendInput("\x1b[<0;4;4m");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 2).inverse, true);

	labels[0] = "L0\nL1";
	list.markDirty("0");
	await terminal.waitForRender();
	for (let y = 0; y < 5; y++) assert.equal(terminal.getCellStyle(0, y).inverse, false);
});

it("keeps highlight and clipboard aligned when a multi-line anchor row shrinks during forward and reverse drags", async (t) => {
	const labels = ["A0\nA1\nA2\nA3", "B0", "C0", "D0"];
	const copies: string[] = [];
	const terminal = new VirtualTerminal(20, 6);
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: { render: () => createRenderFrame(labels[i]!.split("\n")), invalidate() {} },
		})),
	);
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

	// Forward drag from A3 (y=4) to B0 (y=5), then row "0" shrinks to "A0".
	terminal.sendInput("\x1b[<0;1;4M");
	terminal.sendInput("\x1b[<32;2;5M");
	await terminal.waitForRender();
	labels[0] = "A0";
	list.markDirty("0");
	await terminal.waitForRender();

	// Vanished A3 does not highlight surviving A0 or unrelated C0/D0; only B0 remains highlighted.
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	assert.equal(terminal.getCellStyle(1, 1).inverse, true);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	assert.equal(terminal.getCellStyle(0, 3).inverse, false);

	// Release on B0 (now at y=2): copies "B0" instead of silently failing.
	terminal.sendInput("\x1b[<0;2;2m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["B0"]);

	// Same-row reverse drag from A3 (y=4) up to A0 (y=1), then row "0" shrinks to "NEW".
	labels[0] = "A0\nA1\nA2\nA3";
	list.markDirty("0");
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;2;4M");
	terminal.sendInput("\x1b[<32;1;1M");
	await terminal.waitForRender();
	labels[0] = "NEW";
	list.markDirty("0");
	await terminal.waitForRender();

	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	terminal.sendInput("\x1b[<0;1;1m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["B0", "NEW"]);
});

it("keeps viewport highlights unchanged when an offscreen anchor row shrinks", async (t) => {
	const labels = ["A0\nA1\nA2\nA3", "B0", "C0", "D0", "E0"];
	const copies: string[] = [];
	const terminal = new VirtualTerminal(20, 4);
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: { render: () => createRenderFrame(labels[i]!.split("\n")), invalidate() {} },
		})),
	);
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
	list.scrollTo(2);
	await terminal.waitForRender();

	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;2;3M");
	await terminal.waitForRender();

	list.scrollBy(2);
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["B0", "C0", "D0", "E0"]);
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);

	labels[0] = "A0";
	list.markDirty("0");
	await terminal.waitForRender();

	assert.deepEqual(terminal.getViewport(), ["B0", "C0", "D0", "E0"]);
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);

	// Releasing on B0 still retains painted offscreen A3 while row "0" stayed offscreen.
	terminal.sendInput("\x1b[<0;2;1m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["A3\nB0"]);
});

it("purges superseded tail lines when a shrunk row returns to the viewport during a drag", async (t) => {
	const labels = ["top", "mid1", "mid2", "R0\nR1\nR2\nR3", "bot1", "bot2"];
	const { terminal, list, copies } = await mount(t, labels);
	list.scrollTo(4);
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["R1", "R2", "R3"]);

	terminal.sendInput("\x1b[<0;2;3M");
	terminal.sendInput("\x1b[<32;1;1M");
	await terminal.waitForRender();

	list.scrollToStart();
	await terminal.waitForRender();

	labels[3] = "NEW_R";
	list.markDirty("3");
	await terminal.waitForRender();
	list.scrollTo(1);
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["mid1", "mid2", "NEW_R"]);

	list.scrollToStart();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;1m");
	await terminal.waitForRender();

	assert.deepEqual(copies, ["top\nmid1\nmid2\nNEW_R"]);
});

it("preserves reverse-drag ordering when a painted row shrinks and is measured before repaint", async (t) => {
	const labels = ["A0\nA1\nA2", "B0"];
	const { terminal, tui, list, copies } = await mount(t, labels);
	list.scrollToEnd();
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["A1", "A2", "B0"]);

	terminal.sendInput("\x1b[<0;2;3M");
	terminal.sendInput("\x1b[<32;1;2M");
	list.scrollToStart();
	await terminal.waitForRender();
	assert.deepEqual(terminal.getViewport(), ["A0", "A1", "A2"]);

	const lease = tui.suspendRendering();
	labels[0] = "A0";
	list.markDirty("0");
	list.measureHeight(20);
	terminal.sendInput("\x1b[<0;1;3m");
	lease.release();
	await terminal.waitForRender();

	assert.deepEqual(copies, ["A2\nB0"]);
});

it("extends double-click word drags across shorter lines and grows triple-click line selections", async (t) => {
	const labels = ["alpha beta gamma", "hi", "tail"];
	const { terminal, list, copies } = await mount(t, labels);

	// Double-click "gamma" at col 13, then drag straight down past "hi"'s width and release.
	terminal.sendInput("\x1b[<0;13;1M");
	terminal.sendInput("\x1b[<0;13;1m");
	terminal.sendInput("\x1b[<0;13;1M");
	terminal.sendInput("\x1b[<32;13;2M");
	terminal.sendInput("\x1b[<0;13;2m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["gamma\nhi"]);

	// Triple-click "hi", stream additional text into row "1" before release, and verify full line copies.
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<0;1;2m");
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<0;1;2m");
	terminal.sendInput("\x1b[<0;1;2M");
	labels[1] = "hi streamed longer";
	list.markDirty("1");
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;2m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["gamma\nhi", "hi", "hi streamed longer"]);
});

it("clears completed selections on width reflow or root replacement, but preserves them on height-only resize", async (t) => {
	const terminal = new VirtualTerminal(10, 4);
	const list = new VirtualList([
		{ key: "0", component: new Text("hello world", 0, 0) },
		{ key: "1", component: new Text("unrelated", 0, 0) },
	]);
	const tui = new TuiAltScreen(terminal, false, undefined, { copySelection: async () => true });
	tui.setLayoutRoot(list);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();

	// Select "world" on wrapped line 1 of row "0" and complete the selection.
	terminal.sendInput("\x1b[<0;1;2M");
	terminal.sendInput("\x1b[<32;5;2M");
	terminal.sendInput("\x1b[<0;5;2m");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);

	// Height-only resize keeps contentWidth=10, preserving the completed selection on "world".
	terminal.resize(10, 5);
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);

	// Width resize unwraps "hello world" onto 1 line and clears the width-dependent selection.
	terminal.resize(20, 5);
	await terminal.waitForRender();
	for (let y = 0; y < 5; y++) assert.equal(terminal.getCellStyle(0, y).inverse, false);

	// Non-scroller completed screen selection clears when setLayoutRoot replaces the view.
	tui.setLayoutRoot(new Text("plain header\nplain body", 0, 0));
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;1M");
	terminal.sendInput("\x1b[<0;5;1m");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);

	tui.setLayoutRoot(new Text("brand new screen\nnothing selected", 0, 0));
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
});

it("does not resurrect a completed selection when a removed key reappears or drag out of an empty list", async (t) => {
	const terminal = new VirtualTerminal(20, 4);
	const copies: string[] = [];
	const list = new VirtualList([{ key: "notice", component: new Text("Opening...", 0, 0) }]);
	const tui = new TuiAltScreen(terminal, false, undefined, {
		copySelection: async (text) => {
			copies.push(text);
			return true;
		},
	});
	tui.setLayoutRoot(
		new VStack([
			{ component: list, basis: 3 },
			{ component: new Text("dock", 0, 0), basis: 1 },
		]),
	);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();

	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;1M");
	terminal.sendInput("\x1b[<0;4;1m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["Open"]);
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);

	// Remove "notice" -> empty list: pressing inside empty list and dragging across dock selects nothing.
	list.setRows([]);
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;4;4M");
	terminal.sendInput("\x1b[<0;4;4m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["Open"]);
	assert.equal(terminal.getCellStyle(0, 3).inverse, false);

	// Re-mount a new row under recycled key "notice": no ghost highlight resurrects.
	list.setRows([{ key: "notice", component: new Text("Failure occurred", 0, 0) }]);
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
});

it("avoids offscreen row renders during pointer motion and paint across a 10,000-row virtualized drag", async (t) => {
	const terminal = new VirtualTerminal(40, 6);
	const renderedKeys: string[] = [];
	const rows: VirtualListRow[] = Array.from({ length: 10_000 }, (_, i) => ({
		key: `r${i}`,
		component: {
			render() {
				renderedKeys.push(`r${i}`);
				return createRenderFrame([`row ${i} alpha beta`, `row ${i} second line`]);
			},
			invalidate() {},
		},
	}));
	const list = new VirtualList(rows, { estimatedRowHeight: 2, frameCacheLines: 1, idleBatchMs: 0 });
	const tui = new TuiAltScreen(terminal, false, undefined, { copySelection: async () => true });
	tui.setLayoutRoot(list);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();

	// Start drag at row 0, then jump to the bottom of the 10,000-row transcript so row 0 is evicted from frameCache.
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;5;2M");
	await terminal.waitForRender();
	list.scrollToEnd();
	await terminal.waitForRender();

	// Pointer motion at the tail must never re-render offscreen anchor r0, and the frame itself renders only visible rows.
	const lease = tui.suspendRendering();
	renderedKeys.length = 0;
	terminal.sendInput("\x1b[<32;8;4M");
	assert.deepEqual(renderedKeys, []);
	lease.release();
	const frameStart = performance.now();
	tui.renderNow();
	const frameMs = performance.now() - frameStart;
	assert.deepEqual(renderedKeys, ["r9997", "r9998", "r9999"]);
	assert.ok(frameMs < 50, `expected fast tail frame render, took ${frameMs.toFixed(2)}ms`);
	await terminal.flush();
	assert.equal(terminal.getCellStyle(0, 0).inverse, true);
	assert.equal(terminal.getCellStyle(7, 3).inverse, true);
});

it("preserves retained offscreen lines and exact endpoint columns when offscreen start or end rows shrink before release", async (t) => {
	for (const shrunkText of ["A0", ""]) {
		const labels = ["A0\nA1\nA2\nA3_tail", "B0", "C0", "D0", "E0"];
		const terminal = new VirtualTerminal(20, 4);
		const copies: string[] = [];
		const list = new VirtualList(
			labels.map((_, i) => ({
				key: String(i),
				component: {
					render: () => createRenderFrame(labels[i]!.length > 0 ? labels[i]!.split("\n") : []),
					invalidate() {},
				},
			})),
		);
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
		list.scrollTo(2);
		await terminal.waitForRender();

		// Forward drag from "A3_tail" col 2 ("_tail") to "B0", scroll row "0" offscreen, then shrink row "0".
		terminal.sendInput("\x1b[<0;3;2M");
		terminal.sendInput("\x1b[<32;2;3M");
		await terminal.waitForRender();
		list.scrollBy(2);
		await terminal.waitForRender();
		labels[0] = shrunkText;
		list.markDirty("0");
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.deepEqual(copies, ["_tail\nB0"]);
	}

	// Reverse drag: offscreen end row shrinks and is measured before release.
	for (const shrunkEnd of ["B0_shrunk", ""]) {
		const labels = ["top1", "top2", "top3", "B0\nB1\nB2_end"];
		const terminal = new VirtualTerminal(20, 3);
		const copies: string[] = [];
		const list = new VirtualList(
			labels.map((_, i) => ({
				key: String(i),
				component: {
					render: () => createRenderFrame(labels[i]!.length > 0 ? labels[i]!.split("\n") : []),
					invalidate() {},
				},
			})),
			{ frameCacheLines: 1 },
		);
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
		list.scrollToEnd();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;4;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		list.scrollToStart();
		await terminal.waitForRender();

		labels[3] = shrunkEnd;
		list.markDirty("3");
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();
		assert.deepEqual(copies, ["top1\ntop2\ntop3\nB0\nB1\nB2_e"]);
	}
});

it("clamps a zero-height anchor at the start boundary without spilling into the next row on drag reversal", async (t) => {
	const labels = ["A0_top", "B0_mid", "C0_bot"];
	const terminal = new VirtualTerminal(20, 4);
	const copies: string[] = [];
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: {
				render: () => createRenderFrame(labels[i]!.length > 0 ? labels[i]!.split("\n") : []),
				invalidate() {},
			},
		})),
	);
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

	// Forward drag from "B0_mid" (y=2) to cell 0 ("C") of "C0_bot" (x=1, y=3).
	terminal.sendInput("\x1b[<0;2;2M");
	terminal.sendInput("\x1b[<32;1;3M");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 2).inverse, true);

	// Shrink "B0_mid" to 0 lines: "C" on "C0_bot" (now at y=1) remains selected.
	labels[1] = "";
	list.markDirty("1");
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[1], "C0_bot");
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	assert.equal(terminal.getCellStyle(1, 1).inverse, false);

	// Reverse drag upward onto "A0_top" col 2 ("_top"): "C0_bot" must have zero highlighted cells and not copy.
	terminal.sendInput("\x1b[<32;3;1M");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(2, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);

	terminal.sendInput("\x1b[<0;3;1m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["_top"]);
});

it("retains painted anchor lines when the anchor scrolls offscreen before the first drag motion", async (t) => {
	const { terminal, list, rows, copies } = await mount(t, ["one\ntwo", "three", "four", "five", "six"]);

	// Press down on "one" col 1 without moving the pointer yet.
	terminal.sendInput("\x1b[<0;2;1M");
	await terminal.waitForRender();

	// Scroll row "0" offscreen while pressed, then mutate row "0" while offscreen.
	list.scrollBy(3);
	await terminal.waitForRender();
	list.setRows(rows(["OLD\nOLD", "three", "four", "five", "six"]));
	await terminal.waitForRender();

	// Now drag onto "five" and release.
	terminal.sendInput("\x1b[<32;3;2M");
	terminal.sendInput("\x1b[<0;3;2m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["ne\ntwo\nthree\nfour\nfiv"]);
});

it("keeps a zero-height anchor pinned to its own key across drag reversals and neighbor mutations", async (t) => {
	const entries = [
		{ key: "0", text: "A0_top" },
		{ key: "1", text: "B0_mid" },
		{ key: "2", text: "C0_bot" },
	];
	const terminal = new VirtualTerminal(20, 5);
	const copies: string[] = [];
	const buildRows = (): VirtualListRow[] =>
		entries.map((entry) => ({
			key: entry.key,
			component: {
				render: () => createRenderFrame(entry.text.length > 0 ? entry.text.split("\n") : []),
				invalidate() {},
			},
		}));
	const list = new VirtualList(buildRows());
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

	// Drag upward from "1" (y=2) to "0" (y=1), shrink "1" to 0 lines, grow "0" by a line, then reverse down to "2".
	terminal.sendInput("\x1b[<0;2;2M");
	terminal.sendInput("\x1b[<32;3;1M");
	await terminal.waitForRender();

	entries[1]!.text = "";
	list.markDirty("1");
	await terminal.waitForRender();

	entries[0]!.text = "A0_top\nA1_extra";
	list.markDirty("0");
	await terminal.waitForRender();

	// Reversing downward to "C0_bot" (now at y=3, col 2 -> "C0_") must not leak "A1_extra" from row "0".
	terminal.sendInput("\x1b[<32;3;3M");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, true);

	terminal.sendInput("\x1b[<0;3;3m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["C0_"]);

	// Forward drag from restored "1" to "2", shrink "1" to 0 lines, reverse up to "0", and remove unrelated "2".
	entries[0]!.text = "A0_top";
	entries[1]!.text = "B0_mid";
	list.markDirty("0");
	list.markDirty("1");
	await terminal.waitForRender();

	terminal.sendInput("\x1b[<0;2;2M");
	terminal.sendInput("\x1b[<32;2;3M");
	await terminal.waitForRender();

	entries[1]!.text = "";
	list.markDirty("1");
	await terminal.waitForRender();

	entries.splice(2, 0, { key: "1b", text: "inserted_below" });
	list.setRows(buildRows());
	await terminal.waitForRender();

	// Reversing up to "A0_top" col 2 ("_top") must neither include "1b" nor cancel when "2" disappears.
	terminal.sendInput("\x1b[<32;3;1M");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(2, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);

	entries.pop();
	list.setRows(buildRows());
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(2, 0).inverse, true);

	terminal.sendInput("\x1b[<0;3;1m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["C0_", "_top"]);
});

it("keeps an active drag alive and captured when selected lines collapse mid-gesture", async (t) => {
	const labels = ["L0\nL1\nL2\nL3", "after"];
	const mouseEvents: string[] = [];
	const copies: string[] = [];
	const terminal = new VirtualTerminal(20, 6);
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: {
				render: () => createRenderFrame(labels[i]!.length > 0 ? labels[i]!.split("\n") : []),
				invalidate() {},
				handleMouse(event) {
					mouseEvents.push(`${event.kind}:${i}`);
					return false;
				},
			},
		})),
	);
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

	// Drag across L2..L3 inside row "0" while keeping the button pressed.
	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;2;4M");
	await terminal.waitForRender();
	mouseEvents.length = 0;

	// Collapse L2..L3 away while the button is still held: highlight clears, but the gesture stays captured and alive.
	labels[0] = "L0\nL1";
	list.markDirty("0");
	await terminal.waitForRender();
	for (let y = 0; y < 6; y++) assert.equal(terminal.getCellStyle(0, y).inverse, false);

	// Continuing the drag down onto "after" (now at y=3, col 2 -> "aft") stays captured and selects "aft".
	terminal.sendInput("\x1b[<32;3;3M");
	await terminal.waitForRender();
	assert.deepEqual(mouseEvents, []);
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
	assert.equal(terminal.getCellStyle(0, 1).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, true);

	terminal.sendInput("\x1b[<0;3;3m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["aft"]);
});

it("clamps initialRange during word drags when the anchor row shrinks and regrows before release", async (t) => {
	const labels = ["L0_top\nL1\nL2\nword3", "below_word"];
	const copies: string[] = [];
	const terminal = new VirtualTerminal(20, 6);
	const list = new VirtualList(
		labels.map((_, i) => ({
			key: String(i),
			component: { render: () => createRenderFrame(labels[i]!.split("\n")), invalidate() {} },
		})),
	);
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

	// Double-click and hold on "word3" (y=4), then drag down to "below_word" (y=5).
	terminal.sendInput("\x1b[<0;2;4M");
	terminal.sendInput("\x1b[<0;2;4m");
	terminal.sendInput("\x1b[<0;2;4M");
	terminal.sendInput("\x1b[<32;2;5M");
	await terminal.waitForRender();

	// Shrink row "0" to 1 line, then regrow it to 4 lines while the button remains held.
	labels[0] = "L0_top";
	list.markDirty("0");
	await terminal.waitForRender();

	labels[0] = "L0_top\nNEW1\nNEW2\nNEW3";
	list.markDirty("0");
	await terminal.waitForRender();

	// NEW1..NEW3 and below_word are highlighted; releasing without further motion copies the exact highlighted lines.
	assert.equal(terminal.getCellStyle(0, 0).inverse, false);
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	assert.equal(terminal.getCellStyle(0, 2).inverse, true);
	assert.equal(terminal.getCellStyle(0, 3).inverse, true);
	assert.equal(terminal.getCellStyle(0, 4).inverse, true);

	terminal.sendInput("\x1b[<0;2;5m");
	await terminal.waitForRender();
	assert.deepEqual(copies, ["NEW1\nNEW2\nNEW3\nbelow_word"]);
});
