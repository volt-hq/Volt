import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { hyperlink } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { wrapTextWithAnsi } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const url = "https://example.org/";

async function mount(t: TestContext, lines: string[], columns = 60, rows = 6) {
	const rawWrites: string[] = [];
	const opened: string[] = [];
	const copied: string[] = [];
	const terminal = new VirtualTerminal(columns, rows, { ignoreOsc8: true, rawWrites });
	const tui = new TuiAltScreen(terminal, false, undefined, {
		openUrl: (target) => opened.push(target),
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	tui.addChild({ render: () => createRenderFrame(lines), invalidate() {} });
	tui.start();
	t.after(() => tui.stop());
	await terminal.waitForRender();
	const click = (x: number, y = 0) => {
		terminal.sendInput(`\x1b[<0;${x + 1};${y + 1}M`);
		terminal.sendInput(`\x1b[<0;${x + 1};${y + 1}m`);
	};
	const search = async (query: string) => {
		rawWrites.length = 0;
		terminal.sendInput("\x1b[102;6u");
		for (const char of query) terminal.sendInput(char);
		await terminal.waitForRender();
	};
	return { terminal, tui, rawWrites, opened, copied, click, search };
}

it("follows fitted overlay links, excludes coverage and restores the uncovered row", async (t) => {
	const top = `${url}top`;
	for (const [x, expected] of [
		[0, url],
		[1, url],
		[2, top],
		[3, undefined],
		[4, url],
	] as const) {
		const { tui, terminal, opened, click } = await mount(t, [hyperlink("界abc", url)]);
		const handle = tui.showOverlay(
			{ render: () => createRenderFrame([`${hyperlink("x", top)} `]), invalidate() {} },
			{ row: 0, col: 2, width: 20, fitContentWidth: true },
		);
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0]?.trimEnd(), "界x c");
		click(x);
		assert.deepEqual(opened, expected ? [expected] : []);
		if (!expected) {
			handle.hide();
			await terminal.waitForRender();
			assert.equal(terminal.getViewport()[0], "界abc");
			click(2);
			assert.deepEqual(opened, [url]);
		}
	}
});

it("does not open a link from the blank half of a cut terminal-wide glyph", async (t) => {
	for (const col of [1, 2]) {
		const { tui, terminal, opened, click } = await mount(t, [hyperlink("a界", url)], 3);
		tui.showOverlay({ render: () => createRenderFrame(["x"]), invalidate() {} }, { row: 0, col, width: 1 });
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0]?.trimEnd(), col === 1 ? "ax" : "a x");
		click(3 - col);
		assert.deepEqual(opened, []);
		click(0);
		assert.deepEqual(opened, [url]);
	}
});

it("clips a non-shrinking child's link to the terminal before indexing", async (t) => {
	const { tui, terminal, opened, click } = await mount(t, [], 4);
	const child = (line: string) => ({ render: () => createRenderFrame([line]), invalidate() {} });
	tui.setLayoutRoot(
		new HStack([
			{ component: child("abc"), basis: 3, shrink: 0 },
			{ component: child(hyperlink("界", url)), basis: 2, shrink: 0 },
		]),
	);
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0]?.trimEnd(), "abc");
	click(3);
	assert.deepEqual(opened, []);
	terminal.resize(5, 6);
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "abc界");
	click(4);
	assert.deepEqual(opened, [url]);
});

it("crops base and overlay links together before painting a flash", async (t) => {
	const base = [hyperlink("0123456789", `${url}base0`), hyperlink("abcdefghij", `${url}base1`)];
	const { tui, terminal, click, opened, rawWrites } = await mount(t, base, 10, 2);
	const lines = ["first", "second", "third"].map((label) => hyperlink(label, url + label));
	tui.showOverlay({ render: () => createRenderFrame(lines), invalidate() {} }, { row: 0, col: 0, width: 7 });
	await terminal.waitForRender();
	assert.deepEqual(
		terminal.getViewport().map((line) => line.trimEnd()),
		["first  hij", "second"],
	);
	click(0);
	click(0, 1);
	assert.deepEqual(opened, [`${url}first`, `${url}second`]);

	t.mock.timers.enable({ apis: ["setTimeout"] });
	tui.flash("x", 1000);
	await new Promise<void>((resolve) => process.nextTick(resolve));
	t.mock.timers.tick(30);
	assert.ok(rawWrites.at(-1)?.includes(" x "));
	click(7);
	assert.equal(opened.length, 2);
	t.mock.timers.tick(1000);
	t.mock.timers.reset();
	await terminal.waitForRender();
	click(7);
	assert.deepEqual(opened, [`${url}first`, `${url}second`, `${url}base1`]);
});

it("keeps wrapped rows independently clickable after scrolling", async (t) => {
	for (const y of [0, 1]) {
		const { tui, terminal, click, opened } = await mount(t, [
			...wrapTextWithAnsi(hyperlink("AB", url), 1),
			...Array.from({ length: 6 }, () => "plain"),
		]);
		assert.equal(terminal.getViewport()[0], "plain");
		tui.scrollToTop();
		await terminal.waitForRender();
		assert.deepEqual(terminal.getViewport().slice(0, 2), ["A", "B"]);
		click(0, y);
		assert.deepEqual(opened, [url]);
	}
});

it("does not activate the underlying link through flash padding", async (t) => {
	const { tui, terminal, opened, click } = await mount(t, [hyperlink("1234567890", url)], 10);
	tui.flash("x");
	await terminal.waitForRender();
	assert.equal(terminal.getViewport()[0], "1234567 x ");
	click(7);
	assert.deepEqual(opened, []);
});

it("never activates the plain suffix of an exact search hit", async (t) => {
	const { opened, click, search, terminal } = await mount(t, [`${hyperlink("book", url)}plain`]);
	await search("book");
	assert.equal(terminal.getCellStyle(3, 0).inverse, true);
	assert.equal(terminal.getCellStyle(4, 0).inverse, false);
	click(4);
	assert.deepEqual(opened, []);
});

it("keeps one opening through partial search and restores the underlying style", async (t) => {
	const line = `\x1b[1;31m${hyperlink("prebookend", url)}\x1b[0m`;
	const { terminal, rawWrites, search, click, opened } = await mount(t, [line]);
	await search("book");
	assert.equal(rawWrites.join("").split(url).length - 1, 1);
	assert.equal(terminal.getCellStyle(3, 0).inverse, true);
	assert.equal(terminal.getCellStyle(7, 0).inverse, false);
	assert.equal(terminal.getCellStyle(7, 0).bold, true);
	assert.equal(terminal.getCellStyle(7, 0).foreground, 1);
	click(5);
	assert.deepEqual(opened, [url]);
	terminal.sendInput("\x1b");
	await terminal.waitForRender();
	assert.equal(terminal.getCellStyle(3, 0).inverse, false);
	assert.equal(terminal.getCellStyle(3, 0).bold, true);
});

it("restores only the active overline and blink family after search", async (t) => {
	const line = hyperlink("\x1b[53;5;6mbookA\x1b[25mbookB\x1b[55mbookC", url);
	const { rawWrites, search } = await mount(t, [line]);
	await search("book");
	const output = rawWrites.join("");
	assert.equal(output.split(url).length - 1, 1);
	assert.ok(output.includes("\x1b[0m\x1b[53;6mA"));
	assert.ok(output.includes("\x1b[0m\x1b[53mB"));
	assert.ok(output.includes("\x1b[0mC"));
});

it("ends inverse before an overlay glyph straddling the selected pane, even after an inline style", async (t) => {
	const { tui, terminal, rawWrites, copied } = await mount(t, [], 12, 5);
	const left = new ScrollView({
		render: () => createRenderFrame(["aaaa", "bbbb", "cccc", "dddd", "eeee"]),
		invalidate() {},
	});
	const right = { render: () => createRenderFrame(Array.from({ length: 5 }, () => "right")), invalidate() {} };
	tui.setLayoutRoot(
		new HStack([
			{ component: left, basis: 4 },
			{ component: right, basis: 8 },
		]),
	);
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;1;1M");
	terminal.sendInput("\x1b[<32;1;4M");
	await terminal.waitForRender();
	rawWrites.length = 0;
	const lines = [hyperlink("ab界cd", url), hyperlink("ab\x1b[31m界cd", url)];
	tui.showOverlay({ render: () => createRenderFrame(lines), invalidate() {} }, { row: 1, col: 1, width: 6 });
	await terminal.waitForRender();
	for (const y of [1, 2]) {
		assert.ok(terminal.getViewport()[y]?.includes("ab界cd"));
		assert.equal(terminal.getCellStyle(2, y).inverse, true);
		for (const x of [3, 4, 5, 6]) assert.equal(terminal.getCellStyle(x, y).inverse, false);
	}
	assert.equal(terminal.getCellStyle(5, 2).foreground, 1);
	assert.equal(rawWrites.join("").split(url).length - 1, 2);
	terminal.sendInput("\x1b[<0;1;4m");
	assert.deepEqual(copied, ["aaaa\nbbbb\ncccc\nd"]);
});

it("protects selection through search resets and copies the original graphemes", async (t) => {
	const { terminal, search, opened, copied, rawWrites } = await mount(t, [hyperlink("a界bo\x1b[0mokxyz", url)]);
	await search("book");
	assert.equal(terminal.getCellStyle(5, 0).inverse, true);
	rawWrites.length = 0;
	terminal.sendInput("\x1b[<0;3;1M");
	terminal.sendInput("\x1b[<32;8;1M");
	await terminal.waitForRender();
	assert.equal(rawWrites.join("").split(url).length - 1, 1);
	for (const column of [1, 3, 5, 7]) assert.equal(terminal.getCellStyle(column, 0).inverse, true);
	assert.equal(terminal.getCellStyle(8, 0).inverse, false);
	terminal.sendInput("\x1b[<0;8;1m");
	await terminal.waitForRender();
	assert.deepEqual(copied, ["界bookx"]);
	assert.deepEqual(opened, []);
});

it("can observe Volt styles independently of the terminal's own hyperlink underline", async () => {
	for (const ignoreOsc8 of [false, true]) {
		const rawWrites: string[] = [];
		const terminal = new VirtualTerminal(40, 4, { ignoreOsc8, rawWrites });
		const tui = new TuiAltScreen(terminal);
		const link = hyperlink("A\x1b[4;7mB\x1b[24;27m", url);
		tui.addChild({ render: () => createRenderFrame([link]), invalidate() {} });
		tui.start();
		try {
			await terminal.waitForRender();
			assert.ok(rawWrites.join("").includes(link));
			assert.equal(terminal.getCellStyle(0, 0).underline, !ignoreOsc8);
			assert.equal(terminal.getCellStyle(1, 0).underline, true);
			assert.equal(terminal.getCellStyle(1, 0).inverse, true);
			assert.equal(terminal.getCellStyle(2, 0).inverse, false);
		} finally {
			tui.stop();
		}
	}
});
