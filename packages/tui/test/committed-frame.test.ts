import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { it, type TestContext } from "node:test";
import { VStack } from "../src/components/v-stack.ts";
import { VirtualList } from "../src/components/virtual-list.ts";
import { withInlineButtons } from "../src/inline-buttons.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { ProcessTerminal } from "../src/terminal.ts";
import { withTerminalContext } from "../src/terminal-context.ts";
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
		assert.deepEqual(first.visibleLines?.get(0), { key: "row0", offset: 1, source: "b0" });
		assert.deepEqual(first.visibleLines?.get(1), { key: "row1", offset: 0, source: "a1" });
		assert.equal(last.scrollbar?.thumbTop, 1);
		assert.deepEqual(last.visibleLines?.get(0), { key: "row98", offset: 1, source: "b98" });
	} finally {
		list.dispose();
	}
});

it("highlights row-local matches when the search itself measures an earlier row", async (t) => {
	const terminal = new VirtualTerminal(60, 5);
	const rows = Array.from({ length: 12 }, (_, index) => ({
		key: String(index),
		component: {
			render(width: number) {
				if (index === 0 && width === 59) return createRenderFrame(["grew", "above"]);
				return createRenderFrame(index === 4 ? ["the needle", "here!"] : [`other${index}`]);
			},
			invalidate() {},
		},
	}));
	const list = new VirtualList(rows, { primary: true });
	const tui = new TuiAltScreen(terminal);
	tui.setLayoutRoot(list);
	tui.start();
	t.after(() => {
		tui.stop({ preserveScreen: true });
		list.dispose();
	});
	await terminal.waitForRender();
	list.scrollTo(4);
	await terminal.waitForRender();
	// Resize and scan in the same render before idle measurement refines row 0.
	terminal.resize(59, 5);
	terminal.sendInput("\x1b[102;6u");
	terminal.sendInput("needle here");
	await terminal.waitForRender();
	assert.equal(list.scrollTop, 5);
	assert.equal(terminal.getViewport()[0], "the needle");
	assert.equal(terminal.getCellStyle(4, 0).inverse, true);
	assert.equal(terminal.getCellStyle(0, 1).inverse, true);
	assert.equal(terminal.getCellStyle(4, 1).inverse, false);
	assert.equal(terminal.getCellStyle(0, 2).inverse, false);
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

it("repaints A after a submitted B invalidates the layout inside write", async (t) => {
	const terminal = new VirtualTerminal(20, 2);
	const tui = new TuiAltScreen(terminal);
	const root = (line: string) => ({ render: () => createRenderFrame([line]), invalidate() {} });
	const first = root("first");
	tui.setLayoutRoot(first);
	tui.start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		write(data);
		if (data.includes("second")) tui.setLayoutRoot(first);
	};
	tui.setLayoutRoot(root("second"));
	await terminal.waitForRender();
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "first");
});

for (const action of ["resize", "replace", "repaint", "stop", "restart"] as const) {
	it(`accounts for alternate-screen entry across synchronous ${action} in ProcessTerminal output`, async (t) => {
		const writes: string[] = [];
		const submitted = Promise.withResolvers<void>();
		let remaining = action === "restart" || action === "resize" || action === "repaint" ? 2 : 1;
		const input = new PassThrough();
		const output = Object.assign(
			new Writable({
				write(chunk: Buffer, _encoding, done) {
					const data = chunk.toString();
					writes.push(data);
					if (data.includes("session frame") && --remaining === 0) submitted.resolve();
					if (data.includes("\x1b[?1049h") && !entered) {
						entered = true;
						if (action === "resize") output.emit("resize");
						else if (action === "repaint") tui.renderNow();
						else if (action === "replace") {
							tui.suspendRendering();
							tui.setLayoutRoot({ render: () => createRenderFrame(["changed"]), invalidate() {} });
						} else {
							tui.stop({ preserveScreen: true });
							if (action === "restart") tui.start();
						}
					}
					done();
				},
			}),
			{ columns: 20, rows: 2 },
		);
		let entered = false;
		const tui = new TuiAltScreen(new ProcessTerminal({ input, output }));
		t.after(() => {
			tui.stop({ preserveScreen: true });
			input.destroy();
			output.end();
		});
		tui.setLayoutRoot({ render: () => createRenderFrame(["session frame"]), invalidate() {} });
		tui.start();
		await submitted.promise;
		tui.stop({ preserveScreen: true });
		const all = writes.join("");
		const sessions = action === "restart" ? 2 : 1;
		for (const code of ["?1049h", "?7l", "?7h", "?1049l"]) {
			assert.equal(all.split(`\x1b[${code}`).length - 1, sessions, code);
		}
		const setups = action === "stop" ? 0 : 1;
		assert.equal(all.split("\x1b[?u").length - 1, setups);
		assert.equal(all.split("\x1b[?1006h").length - 1, setups);
		if (setups) assert.ok(all.indexOf("\x1b[?u") < all.indexOf("\x1b[?1006h"));
	});
}

it("retains entry cleanup when a terminal write throws", () => {
	const rawWrites: string[] = [];
	const terminal = new VirtualTerminal(20, 2, { rawWrites });
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		write(data);
		if (data.includes("\x1b[?1049h")) throw new Error("output interrupted");
	};
	const tui = new TuiAltScreen(terminal);
	tui.start();
	try {
		// Catch the synchronous write error in the caller, rather than in a scheduled timer.
		assert.throws(() => tui.renderNow(), /output interrupted/);
	} finally {
		tui.stop({ preserveScreen: true });
	}
	assert.ok(rawWrites.join("").includes("\x1b[?1049l"));
});

for (const timing of ["before", "after"]) {
	it(`retries fullscreen entry and input setup when write throws ${timing} forwarding the frame`, (t) => {
		const input = new PassThrough();
		const output = Object.assign(new PassThrough(), { columns: 20, rows: 2 });
		const writes: string[] = [];
		output.on("data", (chunk: Buffer) => writes.push(chunk.toString()));
		const terminal = new ProcessTerminal({ input, output });
		const tui = new TuiAltScreen(terminal);
		t.after(() => {
			tui.stop({ preserveScreen: true });
			input.destroy();
			output.destroy();
		});
		tui.setLayoutRoot({ render: () => createRenderFrame(["first frame"]), invalidate() {} });
		tui.start();
		const write = terminal.write.bind(terminal);
		terminal.write = (data) => {
			terminal.write = write;
			if (timing === "after") write(data);
			throw new Error("interrupted frame");
		};
		assert.throws(() => tui.renderNow(), /interrupted frame/);
		assert.doesNotMatch(writes.join(""), /\x1b\[\?(?:u|1006h)/);
		writes.length = 0;
		tui.renderNow();
		input.write("\x1b[?7u");
		assert.equal(terminal.kittyProtocolActive, true);
		tui.renderNow();
		tui.stop({ preserveScreen: true });
		const all = writes.join("");
		assert.match(all, /\x1b\[\?1049h\x1b\[\?7l.*first frame.*\x1b\[\?u.*\x1b\[\?1006h/s);
		for (const code of ["?1049h", "?u", "?1006h", "<u", "?1049l"]) {
			assert.equal(all.split(`\x1b[${code}`).length - 1, 1, code);
		}
	});
}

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

const hand = "\x1b]22;pointer\x1b\\";
const reset = "\x1b]22;\x1b\\";

async function hoverSession(t: TestContext) {
	const writes: string[] = [];
	const terminal = new VirtualTerminal(20, 2, { rawWrites: writes });
	const tui = new TuiAltScreen(terminal);
	const start = () => withTerminalContext({ TERM: "foot" }, () => tui.start());
	tui.setLayoutRoot({
		render: () => withInlineButtons(createRenderFrame(["run"]), [{ x: 0, y: 0, width: 3, onPress() {} }]),
		invalidate() {},
	});
	start();
	t.after(() => tui.stop({ preserveScreen: true }));
	await terminal.waitForRender();
	const enter = () => terminal.sendInput("\x1b[<35;1;1M");
	const leave = () => terminal.sendInput("\x1b[<35;9;1M");
	const shapes = () => writes.join("").match(/\x1b\]22;\w*\x1b\\/g) ?? [];
	return { terminal, tui, writes, start, enter, leave, shapes };
}

for (const action of ["stop", "restart", "blur", "resize", "replace", "leave", "repaint"] as const) {
	it(`retains cleanup and newer input across synchronous ${action} in the first hand write`, async (t) => {
		const { terminal, tui, writes, start, enter, leave, shapes } = await hoverSession(t);
		const write = terminal.write.bind(terminal);
		let interrupted = false;
		terminal.write = (data) => {
			write(data);
			if (!data.includes(hand) || interrupted) return;
			interrupted = true;
			if (action === "stop" || action === "restart") {
				tui.stop({ preserveScreen: true });
				if (action === "restart") start();
				assert.equal(tui.buttonAt(0, 0), undefined);
			} else if (action === "blur") terminal.setFocus(false);
			else if (action === "resize") terminal.resize(21, 2);
			else if (action === "replace") {
				tui.setLayoutRoot({ render: () => createRenderFrame(["new"]), invalidate() {} });
			} else {
				leave();
				if (action === "repaint") tui.renderNow();
			}
		};
		enter();
		await terminal.waitForRender();
		await terminal.waitForRender();
		assert.ok(interrupted);
		assert.deepEqual(shapes(), [hand, reset]);
		if (action !== "stop") {
			assert.equal(terminal.getCellStyle(0, 0).underline, false);
			assert.equal(terminal.getViewport()[0], action === "replace" ? "new" : "run");
			assert.equal(!!tui.buttonAt(0, 0), action !== "replace");
		}
		tui.stop({ preserveScreen: true });
		const all = writes.join("");
		assert.ok(all.indexOf(reset) < all.indexOf("\x1b[?1049l"));
		assert.deepEqual(shapes(), [hand, reset]);
		for (const code of ["?1049h", "?1006h", "?1049l"]) {
			assert.equal(all.split(`\x1b[${code}`).length - 1, action === "restart" ? 2 : 1, code);
		}
	});
}

it("keeps the newer hover when a real move arrives inside a pointer reset", async (t) => {
	const { terminal, enter, leave, shapes } = await hoverSession(t);
	enter();
	await terminal.waitForRender();
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		write(data);
		if (data.includes(reset)) {
			terminal.write = write;
			enter();
		}
	};
	leave();
	await terminal.waitForRender();
	await terminal.waitForRender();
	assert.deepEqual(shapes(), [hand, reset, hand]);
	assert.equal(terminal.getCellStyle(0, 0).underline, true);
});

it("does not publish the outer frame over a nested equal-text button removal", async (t) => {
	const { terminal, tui, enter, shapes } = await hoverSession(t);
	let enabled = true;
	tui.setLayoutRoot({
		render: () =>
			withInlineButtons(createRenderFrame(["run"]), enabled ? [{ x: 0, y: 0, width: 3, onPress() {} }] : []),
		invalidate() {},
	});
	await terminal.waitForRender();
	const write = terminal.write.bind(terminal);
	terminal.write = (data) => {
		write(data);
		if (data.includes(hand)) {
			enabled = false;
			tui.renderNow();
		}
	};
	enter();
	await terminal.waitForRender();
	assert.deepEqual(shapes(), [hand, reset]);
	assert.equal(terminal.getCellStyle(0, 0).underline, false);
	assert.equal(tui.buttonAt(0, 0), undefined);
});

for (const timing of ["before", "after"]) {
	for (const recovery of ["stop", "retry", "blur"]) {
		it(`repairs pointer state on ${recovery} when a hand write throws ${timing} forwarding`, async (t) => {
			const { terminal, tui, writes, enter, leave, shapes } = await hoverSession(t);
			const write = terminal.write.bind(terminal);
			terminal.write = (data) => {
				terminal.write = write;
				assert.ok(data.includes(hand));
				if (timing === "after") write(data);
				throw new Error("interrupted hover");
			};
			enter();
			// Catch a synchronous error rather than failing inside the scheduled timer.
			assert.throws(() => tui.renderNow(), /interrupted hover/);
			assert.equal(tui.buttonAt(0, 0), undefined);
			if (recovery === "retry") {
				tui.renderNow();
				assert.ok(tui.buttonAt(0, 0));
				assert.equal(shapes().at(-1), hand);
				leave();
				await terminal.waitForRender();
				assert.equal(shapes().at(-1), reset);
			} else if (recovery === "blur") {
				terminal.setFocus(false);
				assert.equal(shapes().at(-1), reset);
			}
			tui.stop({ preserveScreen: true });
			assert.equal(shapes().at(-1), reset);
			const all = writes.join("");
			assert.ok(all.lastIndexOf(reset) < all.indexOf("\x1b[?1049l"));
			for (const code of ["?1049h", "?1006h", "?1049l"]) assert.equal(all.split(`\x1b[${code}`).length - 1, 1);
		});
	}
}
