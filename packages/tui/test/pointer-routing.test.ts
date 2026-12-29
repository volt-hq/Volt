import assert from "node:assert/strict";
import { it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { VStack } from "../src/components/v-stack.ts";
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

it("clears the previous selection when a handled press opens a popup", async (t) => {
	const terminal = new VirtualTerminal(20, 4);
	const tui = new TuiAltScreen(terminal, false, undefined, { copySelection: async () => true });
	const anchor: Component = {
		render: () => createRenderFrame(["agents"]),
		invalidate() {},
		handleMouse({ kind }) {
			if (kind !== "down") return false;
			const popup = tui.showOverlay(
				{ render: () => createRenderFrame(["picker"]), invalidate() {}, handleInput: () => popup.hide() },
				{ width: 6, popup: { anchor: () => anchor, onHeight() {}, onDismiss: () => popup.hide() } },
			);
			return true;
		},
	};
	const view = new ScrollView({
		render: () => createRenderFrame(["first", "second", "transcript text here"]),
		invalidate() {},
	});
	tui.setLayoutRoot(
		new VStack([
			{ component: view, basis: 3 },
			{ component: anchor, basis: 1 },
		]),
	);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;3M");
	terminal.sendInput("\x1b[<32;20;3M");
	terminal.sendInput("\x1b[<0;20;3m");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(15, 2).inverse, true);
	press(terminal, 0, 3);
	await terminal.waitForRender();
	assert.ok(terminal.getViewport()[2]?.endsWith("picker"));
	assert.equal(terminal.getCellStyle(15, 2).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
	terminal.sendInput("\x1b");
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[2], "transcript text here");
	assert.equal(terminal.getCellStyle(15, 2).inverse, false);
});

for (const drag of ["selection", "scrollbar"]) {
	for (const release of ["before", "after"]) {
		it(`resize cancels a ${drag} drag released ${release} repaint`, async (t) => {
			t.mock.timers.enable({ apis: ["setInterval"] });
			const terminal = new VirtualTerminal(24, 6);
			const copies: string[] = [];
			const tui = new TuiAltScreen(terminal, false, undefined, {
				copySelection: async (text) => {
					copies.push(text);
					return true;
				},
			});
			const frame = createRenderFrame(Array.from({ length: 40 }, (_, i) => `row ${i}`));
			const view = new ScrollView({ render: () => frame, invalidate() {} }, { scrollbar: "always" });
			tui.setLayoutRoot(view);
			tui.start();
			t.after(() => tui.stop({ preserveScreen: true }));
			await terminal.waitForRender();
			if (drag === "selection") {
				terminal.sendInput("\x1b[<0;1;2M");
				terminal.sendInput("\x1b[<32;4;6M");
				t.mock.timers.tick(50);
			} else {
				terminal.sendInput("\x1b[<0;24;1M");
				terminal.sendInput("\x1b[<32;24;3M");
			}
			await terminal.waitForRender();
			const top = view.scrollTop;
			assert.ok(top > 0);
			assert.equal(terminal.getCellStyle(1, 3).inverse, drag === "selection");
			const lease = tui.suspendRendering();
			terminal.resize(26, 7);
			t.mock.timers.tick(150);
			assert.equal(view.scrollTop, top);
			if (release === "after") {
				lease.release();
				await terminal.waitForRender();
			}
			terminal.sendInput("\x1b[<32;24;6M");
			terminal.sendInput("\x1b[<0;24;6m");
			lease.release();
			await terminal.waitForRender();
			assert.equal(view.scrollTop, top);
			assert.equal(terminal.getCellStyle(1, 3).inverse, false);
			assert.deepEqual(copies, []);
			terminal.sendInput("\x1b[<0;1;3M");
			terminal.sendInput("\x1b[<32;3;3M");
			terminal.sendInput("\x1b[<0;3;3m");
			assert.deepEqual(copies, ["row"]);
		});
	}
}

for (const change of ["resize", "replace", "blur"] as const) {
	it(`keeps a dismissed popup's gesture separate from the next click across ${change}`, async (t) => {
		const terminal = new VirtualTerminal(20, 4);
		const events: string[] = [];
		const tui = new TuiAltScreen(terminal);
		const anchor: Component = {
			render: () => createRenderFrame(["anchor"]),
			invalidate() {},
			handleMouse: ({ kind }) => !!events.push(kind),
		};
		const root = () =>
			new VStack([
				{ component: { render: () => createRenderFrame([]), invalidate() {} }, basis: 3 },
				{ component: anchor, basis: 1 },
			]);
		tui.setLayoutRoot(root());
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.setFocus(anchor);
		const handle = tui.showOverlay(
			{ render: () => createRenderFrame(["popup"]), invalidate() {} },
			{
				width: 6,
				popup: { anchor: () => anchor, onHeight() {}, onDismiss: () => handle.hide() },
			},
		);
		await terminal.waitForRender();
		assert.equal(tui.hasOverlay(), true);
		terminal.sendInput("\x1b[<0;1;4M");
		assert.equal(tui.hasOverlay(), false);
		if (change === "resize") terminal.resize(21, 4);
		else if (change === "replace") tui.setLayoutRoot(root());
		else {
			terminal.setFocus(false);
			terminal.setFocus(true);
		}
		await terminal.waitForRender();
		tui.resetRenderMetrics();
		terminal.sendInput("\x1b[<32;1;4M");
		if (change !== "blur") terminal.sendInput(change === "resize" ? "\x1b[<3;1;4m" : "\x1b[<0;1;4m");
		await terminal.waitForRender();
		assert.equal(tui.getRenderMetrics().frames, 0);
		assert.deepEqual(events, change === "blur" ? ["move"] : []);
		events.length = 0;
		press(terminal, 0, 3);
		assert.deepEqual(events, ["down", "up"]);
	});
}

for (const change of ["release before paint", "release after paint", "blur", "none"] as const) {
	it(`only bubbles a declined press while its route is current: ${change}`, async (t) => {
		const terminal = new VirtualTerminal(20, 3);
		const events: string[] = [];
		const opened: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, { openUrl: (url) => opened.push(url) });
		const link = (name: string) => createRenderFrame([hyperlink("label", `https://example.org/${name}`)]);
		const replacement: Component = {
			render: () => link("new"),
			invalidate() {},
			handleMouse({ kind }) {
				events.push(`new:${kind}`);
				return false;
			},
		};
		class Parent extends VStack {
			handleMouse() {
				events.push("parent");
				return false;
			}
		}
		const child: Component = {
			render: () => link("old"),
			invalidate() {},
			handleMouse({ kind }) {
				events.push(`old:${kind}`);
				if (kind === "down") {
					if (change === "blur") terminal.setFocus(false);
					else if (change !== "none") tui.setLayoutRoot(replacement);
				}
				return false;
			},
		};
		tui.setLayoutRoot(new Parent([child]));
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;1;1M");
		if (change === "release after paint") await terminal.waitForRender();
		if (change === "blur") terminal.setFocus(true);
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();
		if (change === "none") {
			assert.deepEqual(events, ["old:down", "parent"]);
			assert.deepEqual(opened, ["https://example.org/old"]);
		} else if (change === "blur") {
			assert.deepEqual(opened, []);
			assert.deepEqual(events, ["old:down", "old:up", "parent"]);
		} else {
			press(terminal, 0, 0);
			assert.deepEqual(opened, ["https://example.org/new"]);
			assert.deepEqual(
				events,
				change === "release after paint" ? ["old:down", "new:up", "new:down"] : ["old:down", "new:down"],
			);
		}
	});
}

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
