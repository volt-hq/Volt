import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	buildInlineRow,
	buildSplitInlineRow,
	getInlineButtons,
	inlineButtonAt,
	ListWindow,
	wrapInlineRows,
} from "../src/index.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";

describe("inline row builders", () => {
	it("buildInlineRow clips items and buttons to width and supports dynamic separators", () => {
		const clicked: string[] = [];
		const frame = buildInlineRow(
			[
				{ text: "hint" },
				{ text: "[ Prev ]", onPress: () => clicked.push("prev") },
				{ text: "[ Next ]", onPress: () => clicked.push("next") },
			],
			24,
			{
				prefix: " ",
				separator: (prev, next) => (prev.onPress || next.onPress ? "  " : " · "),
			},
		);

		assert.equal(frame.lines.length, 1);
		const plain = stripTerminalSequences(frame.lines[0]!);
		assert.equal(plain, " hint  [ Prev ]  [ Next ");
		assert.equal(visibleWidth(plain), 24);

		const buttons = getInlineButtons(frame);
		assert.equal(buttons.length, 2);
		assert.equal(buttons[0]!.x, plain.indexOf("[ Prev ]"));
		assert.equal(buttons[0]!.width, 8);
		assert.equal(buttons[1]!.x, plain.indexOf("[ Next "));
		assert.equal(buttons[1]!.width, 7);

		inlineButtonAt(frame, buttons[0]!.x + 1, 0)?.onPress();
		inlineButtonAt(frame, buttons[1]!.x + 1, 0)?.onPress();
		assert.deepEqual(clicked, ["prev", "next"]);
	});

	it("wrapInlineRows wraps clickable items across lines with per-row prefixes and exact button coordinates", () => {
		const clicked: string[] = [];
		const frame = wrapInlineRows(
			[
				{ text: "move" },
				{ text: "[ Enter choose ]", onPress: () => clicked.push("choose") },
				{ text: "[ n notes ]", onPress: () => clicked.push("notes") },
				{ text: "[ Esc back ]", onPress: () => clicked.push("back") },
			],
			26,
			{ prefix: " ", separator: "  " },
		);

		const plain = frame.lines.map(stripTerminalSequences);
		assert.equal(plain.length, 2);
		assert.equal(plain[0], " move  [ Enter choose ]");
		assert.equal(plain[1], " [ n notes ]  [ Esc back ]");

		const buttons = getInlineButtons(frame);
		assert.equal(buttons.length, 3);
		for (const button of buttons) {
			const slice = plain[button.y]!.slice(button.x, button.x + button.width);
			assert.ok(slice.startsWith("[") && slice.endsWith("]"), `unexpected slice: ${slice}`);
			button.onPress();
		}
		assert.deepEqual(clicked, ["choose", "notes", "back"]);
	});

	it("buildSplitInlineRow right-aligns the button and truncates the left hint first", () => {
		let cancelled = 0;
		const wide = buildSplitInlineRow(
			"  Type to search · Enter to change",
			{ text: " Cancel Esc ", onPress: () => cancelled++ },
			60,
			{ rightMargin: 2 },
		);
		const wideLine = stripTerminalSequences(wide.lines[0]!);
		assert.equal(wideLine.length, 58);
		assert.ok(wideLine.endsWith(" Cancel Esc "));
		const wideBtn = getInlineButtons(wide)[0]!;
		assert.equal(wideBtn.x, 46);
		assert.equal(wideBtn.width, 12);
		wideBtn.onPress();

		const tight = buildSplitInlineRow(
			"  Type to search · Enter to change",
			{ text: " Cancel Esc ", onPress: () => cancelled++ },
			10,
			{ rightMargin: 2 },
		);
		assert.equal(stripTerminalSequences(tight.lines[0]!), " Cancel Es");
		const tightBtn = getInlineButtons(tight)[0]!;
		assert.equal(tightBtn.x, 0);
		assert.equal(tightBtn.width, 10);
		tightBtn.onPress();
		assert.equal(cancelled, 2);
	});
});

describe("ListWindow", () => {
	it("keeps scrollTop sticky while selection moves inside the visible window and scrolls on wheel", () => {
		const win = new ListWindow();
		assert.deepEqual(win.fit(10, 4, 0), { start: 0, end: 4 });
		assert.deepEqual(win.fit(10, 4, 3), { start: 0, end: 4 });
		assert.deepEqual(win.fit(10, 4, 5), { start: 2, end: 6 });
		assert.deepEqual(win.fit(10, 4, 3), { start: 2, end: 6 });

		const down = win.wheel(10, 4, 3, 1);
		assert.deepEqual(down, { handled: true, changed: true, selectedIndex: 4 });
		assert.equal(win.scrollTop, 3);

		const up = win.wheel(10, 4, 4, -1);
		assert.deepEqual(up, { handled: true, changed: true, selectedIndex: 3 });
		assert.equal(win.scrollTop, 2);

		// Non-overflowing list does not consume wheel events.
		assert.deepEqual(win.wheel(3, 4, 1, 1), { handled: false, changed: false, selectedIndex: 1 });
	});

	it("scrolls heterogeneous rows one line at a time and clamps selection only when scrolled offscreen", () => {
		type Row = { kind: "header" } | { kind: "item"; index: number };
		const rows: Row[] = [
			{ kind: "header" },
			{ kind: "item", index: 0 },
			{ kind: "item", index: 1 },
			{ kind: "header" },
			{ kind: "item", index: 2 },
			{ kind: "item", index: 3 },
		];
		const itemOf = (row: Row) => (row.kind === "item" ? row.index : undefined);
		const win = new ListWindow();
		win.fit(rows.length, 4, 1);

		// Hovering row 2 (which becomes header after scrolling down 1) keeps current visible selection unchanged.
		const step1 = win.wheelRows(rows, 4, 0, 1, 2, itemOf);
		assert.deepEqual(step1, { handled: true, changed: true, selectedIndex: 0 });
		assert.equal(win.scrollTop, 1);

		// Scrolling down again pushes item 0 off the top (scrollTop = 2), clamping selection to first visible item (1).
		const step2 = win.wheelRows(rows, 4, 0, 1, 1, itemOf);
		assert.deepEqual(step2, { handled: true, changed: true, selectedIndex: 1 });
		assert.equal(win.scrollTop, 2);
	});
});
