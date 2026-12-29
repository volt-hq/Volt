import assert from "node:assert/strict";
import { it } from "node:test";
import { VStack } from "../src/components/v-stack.ts";
import { VirtualList } from "../src/components/virtual-list.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import type { Component } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

it("freezes the visible row keys, offsets, and thumb without reading offscreen frames", () => {
	const rendered: string[] = [];
	const rows = Array.from({ length: 100 }, (_, i) => ({
		key: `row${i}`,
		component: {
			render() {
				rendered.push(`row${i}`);
				return createRenderFrame([`a${i}`, `b${i}`]);
			},
			invalidate() {},
		},
	}));
	const list = new VirtualList(rows, { estimatedRowHeight: 2, scrollbar: "always" });
	try {
		renderLayoutFrame(list, 20, 3, () => {});
		list.scrollTo(1);
		rendered.length = 0;
		const first = renderLayoutFrame(list, 20, 3, () => {}).root;
		assert.deepEqual(rendered, ["row0", "row1"]);
		list.scrollToEnd();
		const last = renderLayoutFrame(list, 20, 3, () => {}).root;
		assert.equal(first.scrollTop, 1);
		assert.equal(first.scrollbar?.thumbTop, 0);
		assert.deepEqual(first.visibleLines?.get(0), { key: "row0", offset: 1 });
		assert.deepEqual(first.visibleLines?.get(1), { key: "row1", offset: 0 });
		assert.equal(last.scrollbar?.thumbTop, 1);
		assert.deepEqual(last.visibleLines?.get(0), { key: "row98", offset: 1 });
	} finally {
		list.dispose();
	}
});

it("discards a frame whose root was replaced while rendering", async (t) => {
	const rawWrites: string[] = [];
	const terminal = new VirtualTerminal(20, 2, { rawWrites });
	const tui = new TuiAltScreen(terminal);
	const events: string[] = [];
	const replacement: Component = {
		render: () => createRenderFrame(["replacement"]),
		invalidate() {},
		handleMouse: () => !!events.push("replacement"),
	};
	tui.setLayoutRoot({
		render() {
			tui.setLayoutRoot(replacement);
			return createRenderFrame(["aborted"]);
		},
		invalidate() {},
		handleMouse: () => !!events.push("aborted"),
	});
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	await terminal.waitForRender();
	assert.ok(!rawWrites.join("").includes("aborted"));
	assert.equal(terminal.getViewport()[0], "replacement");
	terminal.sendInput("\x1b[<35;1;1M");
	assert.deepEqual(events, ["replacement"]);
});

it("publishes identical-text target changes only at commit, not on resize or root replacement", async (t) => {
	const terminal = new VirtualTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	const events: string[] = [];
	let second = false;
	const target = (name: string): Component => ({
		render: () => createRenderFrame(["same"]),
		invalidate() {},
		handleMouse: () => !!events.push(name),
	});
	tui.setLayoutRoot(
		new VStack([
			{ component: target("first"), visible: () => !second },
			{ component: target("second"), visible: () => second },
		]),
	);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	const move = () => terminal.sendInput("\x1b[<35;1;1M");
	tui.resetRenderMetrics();
	const lease = tui.suspendRendering();
	second = true;
	tui.requestRender();
	move();
	lease.release();
	await terminal.waitForRender();
	move();
	assert.deepEqual(events, ["first", "second"]);
	assert.equal(tui.getRenderMetrics().frames, 1);
	const resize = tui.suspendRendering();
	terminal.resize(21, 2);
	move();
	resize.release();
	await terminal.waitForRender();
	move();
	tui.setLayoutRoot(target("third"));
	move();
	await terminal.waitForRender();
	move();
	assert.deepEqual(events, ["first", "second", "second", "third"]);
});
