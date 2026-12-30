import assert from "node:assert";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { SettingsList, type SettingsListTheme } from "../src/components/settings-list.ts";
import { inlineButtonAt } from "../src/inline-buttons.ts";
import { visibleWidth } from "../src/utils.ts";

const theme: SettingsListTheme = {
	label: (text) => text,
	value: (text) => text,
	description: (text) => text,
	cursor: "→ ",
	hint: (text) => text,
	section: (text) => text,
};

const ENTER = "\r";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";

function createList(enableSearch = true) {
	const changes: [id: string, value: string][] = [];
	let submenusOpened = 0;
	const list = new SettingsList(
		[
			{ id: "autocompact", label: "Auto-compact", currentValue: "true", values: ["true", "false"] },
			{
				id: "thinking",
				label: "Thinking level",
				currentValue: "medium",
				submenu: () => {
					submenusOpened++;
					return new SettingsList(
						[],
						5,
						theme,
						() => {},
						() => {},
					);
				},
			},
			{ id: "steering-mode", label: "Steering mode", currentValue: "one", values: ["one", "all"] },
			{ id: "tui-mode", label: "TUI mode", currentValue: "regular", values: ["regular", "fullscreen"] },
		],
		5,
		theme,
		(id, value) => changes.push([id, value]),
		() => {},
		{ enableSearch },
	);
	const lines = () => list.render(80).lines.map((line) => stripVTControlCharacters(line).trimEnd());
	return {
		changes,
		submenusOpened: () => submenusOpened,
		type: (text: string) => {
			for (const character of text) list.handleInput(character);
		},
		press: (key: string) => list.handleInput(key),
		searchLine: () => lines()[0],
		selectedRow: () => lines().find((line) => line.startsWith(theme.cursor)),
		screen: () => lines().join("\n"),
	};
}

describe("SettingsList", () => {
	it("renders section headings while keeping every line within width", () => {
		const width = 36;
		const list = new SettingsList(
			[
				{ id: "one", label: "First", currentValue: "true", section: "Agent" },
				{ id: "two", label: "Second", currentValue: "false", section: "Agent" },
				{ id: "three", label: "Third", currentValue: "auto", section: "Interface" },
			],
			5,
			theme,
			() => {},
			() => {},
		);

		const lines = list.render(width).lines;
		assert.ok(lines.some((line) => line.includes("AGENT")));
		assert.ok(lines.some((line) => line.includes("INTERFACE")));
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width);
		}
	});

	it("cycles from the last choice when the displayed value is reconciled in place", () => {
		const item = { id: "mode", label: "Mode", currentValue: "one", values: ["one", "two", "three"] };
		const changes: string[] = [];
		const list = new SettingsList(
			[item],
			5,
			theme,
			(_id, value) => {
				changes.push(value);
				item.currentValue = "one";
			},
			() => {},
		);
		for (let index = 0; index < 3; index++) {
			list.handleInput(ENTER);
			assert.strictEqual(list.render(80).lines[0], "→ Mode  one");
		}
		assert.deepStrictEqual(changes, ["two", "three", "one"]);
	});

	it("resets the cycle on explicit update after a refusal", () => {
		const changes: string[] = [];
		const list = new SettingsList(
			[{ id: "option", label: "Option", currentValue: "off", values: ["off", "on"] }],
			5,
			theme,
			(_id, value) => changes.push(value),
			() => {},
		);
		list.handleInput(ENTER);
		assert.strictEqual(list.render(80).lines[0], "→ Option  on");
		list.updateValue("option", "off");
		assert.strictEqual(list.render(80).lines[0], "→ Option  off");
		list.handleInput(ENTER);
		assert.deepStrictEqual(changes, ["on", "on"]);
	});

	it("takes a space into the search and changes the setting only on Enter", () => {
		const list = createList();
		list.type("TUI mode");
		assert.strictEqual(list.searchLine(), "> TUI mode");
		assert.match(list.selectedRow() ?? "", /^→ TUI mode +regular$/);
		assert.deepStrictEqual(list.changes, []);

		list.press(ENTER);
		assert.deepStrictEqual(list.changes, [["tui-mode", "fullscreen"]]);
	});

	it("opens a submenu found by a name with a space only on Enter", () => {
		const list = createList();
		list.type("Thinking level");
		assert.match(list.selectedRow() ?? "", /^→ Thinking level +medium$/);
		assert.strictEqual(list.submenusOpened(), 0);

		list.press(ENTER);
		assert.strictEqual(list.submenusOpened(), 1);
	});

	it("finds a setting by its words in any order", () => {
		const list = createList();
		list.type("mode tui");
		assert.match(list.selectedRow() ?? "", /^→ TUI mode +regular$/);
		assert.deepStrictEqual(list.changes, []);
	});

	it("changes the selected setting on a space while the search is empty", () => {
		const list = createList();
		list.press(" ");
		assert.deepStrictEqual(list.changes, [["autocompact", "false"]]);

		list.type("TUI mode");
		for (let index = 0; index < "TUI mode".length; index++) list.press(BACKSPACE);
		assert.strictEqual(list.searchLine(), ">");
		assert.strictEqual(list.changes.length, 1);

		list.press(" ");
		assert.deepStrictEqual(list.changes.slice(1), [["autocompact", "true"]]);
	});

	it("keeps the selected row when a space follows a search and the down key", () => {
		const list = createList();
		list.type("mode");
		assert.match(list.selectedRow() ?? "", /^→ TUI mode/);
		list.press(DOWN);
		const selected = list.selectedRow();
		assert.match(selected ?? "", /^→ Steering mode +one$/);

		list.type("  ");
		assert.strictEqual(list.selectedRow(), selected);
		assert.deepStrictEqual(list.changes, []);

		list.press(ENTER);
		assert.deepStrictEqual(list.changes, [["steering-mode", "all"]]);
	});

	it("finds a pasted name with a space without changing the setting", () => {
		const list = createList();
		list.press("\x1b[200~TUI mode\x1b[201~");
		assert.strictEqual(list.searchLine(), "> TUI mode");
		assert.match(list.selectedRow() ?? "", /^→ TUI mode +regular$/);
		assert.deepStrictEqual(list.changes, []);
	});

	it("changes nothing on a space when no setting matches", () => {
		const list = createList();
		list.type("zzz ");
		assert.ok(list.screen().includes("No matching settings"));
		assert.deepStrictEqual(list.changes, []);
	});

	it("changes the selected setting on every space without a search field", () => {
		const list = createList(false);
		list.press(" ");
		list.press(" ");
		assert.deepStrictEqual(list.changes, [
			["autocompact", "false"],
			["autocompact", "true"],
		]);
		assert.ok(list.screen().endsWith("\n  Enter/Space to change · Esc to cancel"));
	});

	it("names the keys that change the setting in the hint", () => {
		const emptyHint = "\n  Type to search · Enter/Space to change · Esc to cancel";
		const list = createList();
		assert.ok(list.screen().endsWith(emptyHint));

		list.type("tui");
		assert.ok(list.screen().endsWith("\n  Type to search · Enter to change · Esc to cancel"));

		for (let index = 0; index < "tui".length; index++) list.press(BACKSPACE);
		assert.ok(list.screen().endsWith(emptyHint));
	});

	it("keeps a constant visual height and scrolls one row at a time across section headings", () => {
		const list = new SettingsList(
			[
				{ id: "a1", label: "Alpha 1", currentValue: "true", section: "Alpha" },
				{ id: "a2", label: "Alpha 2", currentValue: "true", section: "Alpha" },
				{ id: "b1", label: "Beta 1", currentValue: "false", section: "Beta" },
				{ id: "b2", label: "Beta 2", currentValue: "false", section: "Beta" },
				{ id: "c1", label: "Gamma 1", currentValue: "auto", section: "Gamma" },
				{ id: "c2", label: "Gamma 2", currentValue: "auto", section: "Gamma" },
			],
			6,
			theme,
			() => {},
			() => {},
			{ requestRender: () => {} },
		);

		const plain = () => list.render(50).lines.map((line) => stripVTControlCharacters(line).trimEnd());
		let prev = plain();
		const initialHeight = prev.length;

		// Scroll down one row at a time across blank separators and section headings.
		for (let step = 0; step < 5; step++) {
			assert.strictEqual(list.handleWheel({ direction: 1, x: 4, y: 2, screenX: 4, screenY: 2 }), true);
			const next = plain();
			assert.strictEqual(next.length, initialHeight);
			// Visible window shifted by exactly one visual row (ignoring the cursor marker on the moved row).
			const stripCursor = (line: string) => line.replace(/^→ /, "  ");
			assert.deepStrictEqual(next.slice(0, 5).map(stripCursor), prev.slice(1, 6).map(stripCursor));
			prev = next;
		}
	});

	it("exposes a clickable Cancel button on the hint row in both plain and pill-button themes", () => {
		let cancelled = 0;
		const plainList = new SettingsList(
			[{ id: "a", label: "Alpha", currentValue: "true", values: ["true", "false"] }],
			5,
			theme,
			() => {},
			() => {
				cancelled++;
			},
			{ enableSearch: true },
		);
		const plainFrame = plainList.render(80);
		const plainHintY = plainFrame.lines.findIndex((line) => stripVTControlCharacters(line).includes("Esc to cancel"));
		assert.ok(plainHintY >= 0);
		const plainCancelX = stripVTControlCharacters(plainFrame.lines[plainHintY]!).indexOf("Esc to cancel");
		const plainButton = inlineButtonAt(plainFrame, plainCancelX + 1, plainHintY);
		assert.ok(plainButton);
		plainButton.onPress();
		assert.strictEqual(cancelled, 1);

		const pillHover = (text: string) => `[HOVER:${text}]`;
		const pillList = new SettingsList(
			[{ id: "a", label: "Alpha", currentValue: "true", values: ["true", "false"] }],
			5,
			{
				...theme,
				button: (label, key) => (key ? ` ${label} ${key} ` : ` ${label} `),
				buttonHover: pillHover,
			},
			() => {},
			() => {
				cancelled++;
			},
			{ enableSearch: true },
		);
		const pillFrame = pillList.render(80);
		const pillHintY = pillFrame.lines.findIndex((line) => stripVTControlCharacters(line).includes("Cancel Esc"));
		assert.ok(pillHintY >= 0);
		const pillCancelX = stripVTControlCharacters(pillFrame.lines[pillHintY]!).indexOf(" Cancel Esc ");
		const pillButton = inlineButtonAt(pillFrame, pillCancelX + 2, pillHintY);
		assert.ok(pillButton);
		assert.strictEqual(pillButton.hoverStyle, pillHover);
		pillButton.onPress();
		assert.strictEqual(cancelled, 2);
	});
});
