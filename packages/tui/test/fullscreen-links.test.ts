import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { createRenderFrame } from "../src/render-frame.ts";
import { hyperlink } from "../src/terminal-image.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { wrapTextWithAnsi } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const url = "https://example.org/";

async function mount(t: TestContext, lines: string[], columns = 60) {
	const rawWrites: string[] = [];
	const opened: string[] = [];
	const copied: string[] = [];
	const terminal = new VirtualTerminal(columns, 6, { ignoreOsc8: true, rawWrites });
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
