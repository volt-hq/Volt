import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	ActionBar,
	CombinedAutocompleteProvider,
	createRenderFrame,
	Editor,
	getInlineButtons,
	MultiSelectList,
	PLAIN_SEMANTIC_THEME,
	SelectList,
	SettingsList,
	Tabs,
	TreeView,
	TuiAltScreen,
	withInlineButtons,
} from "../src/index.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { defaultEditorTheme, defaultSelectListTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
	return `\x1b[<${button};${x + 1};${y + 1}${end}`;
}

function click(terminal: VirtualTerminal, x: number, y: number): void {
	terminal.sendInput(sgr(0, x, y, "M"));
	terminal.sendInput(sgr(0, x, y, "m"));
}

describe("Slice 2 shared TUI inline button primitives", () => {
	it("ActionBar clicks enabled actions across wrapped rows, skips disabled items, and guards stale actions", async (t) => {
		const activated: string[] = [];
		const bar = new ActionBar(PLAIN_SEMANTIC_THEME, {
			actions: [
				{ id: "save", label: "Save" },
				{ id: "noop", label: "Disabled", disabled: true },
				{ id: "discard", label: "Discard" },
			],
		});
		bar.onAction = (id) => activated.push(id);

		const terminal = new VirtualTerminal(18, 4);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(bar);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		const lines = terminal.getViewport();
		const saveRow = lines.findIndex((line) => line.includes("[ Save ]"));
		const discardRow = lines.findIndex((line) => line.includes("[ Discard ]"));
		assert.ok(saveRow >= 0 && discardRow > saveRow);
		const disabledRow = lines.findIndex((line) => line.includes("[ Disabled ]"));
		assert.equal(tui.buttonAt(2, disabledRow), undefined);

		const staleSave = tui.buttonAt(lines[saveRow]!.indexOf("[ Save ]") + 2, saveRow);
		assert.ok(staleSave);
		click(terminal, lines[discardRow]!.indexOf("[ Discard ]") + 2, discardRow);
		assert.deepEqual(activated, ["discard"]);
		assert.equal(bar.getSelectedId(), "discard");

		bar.setProps({ actions: [{ id: "save", label: "Save", disabled: true }] });
		staleSave.button.onPress();
		assert.deepEqual(activated, ["discard"]);
	});

	it("Tabs switches tabs on strip click while preserving active child buttons", async (t) => {
		const events: string[] = [];
		const tabs = new Tabs(PLAIN_SEMANTIC_THEME, {
			tabs: [
				{
					id: "one",
					label: "First",
					content: new ActionBar(PLAIN_SEMANTIC_THEME, {
						actions: [{ id: "a", label: "Go" }],
					}),
				},
				{
					id: "two",
					label: "Second",
					content: {
						invalidate() {},
						render: () => createRenderFrame(["Body 2"]),
					},
				},
			],
		});
		(tabs.getActiveId() === "one" && getInlineButtons(tabs.render(30)).find((btn) => btn.y === 2)?.onPress) ||
			assert.fail("expected child ActionBar button to propagate through Tabs");
		tabs.onChange = (id) => events.push(`tab:${id}`);

		const terminal = new VirtualTerminal(30, 5);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(tabs);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		const strip = terminal.getViewport()[0]!;
		const secondCol = strip.indexOf("Second");
		assert.ok(secondCol > 0);
		click(terminal, secondCol + 1, 0);
		await terminal.waitForRender();
		assert.equal(tabs.getActiveId(), "two");
		assert.deepEqual(events, ["tab:two"]);
		assert.ok(terminal.getViewport()[2]?.includes("Body 2"));
	});

	it("SelectList clicks visible items and ignores stale callbacks after filtering", () => {
		const selected: string[] = [];
		const list = new SelectList(
			[
				{ value: "alpha", label: "Alpha" },
				{ value: "beta", label: "Beta" },
				{ value: "gamma", label: "Gamma" },
			],
			3,
			defaultSelectListTheme,
		);
		list.onSelect = (item) => selected.push(item.value);

		const frame = list.render(30);
		const buttons = getInlineButtons(frame);
		assert.equal(buttons.length, 3);
		buttons[1]!.onPress();
		assert.deepEqual(selected, ["beta"]);

		list.setFilter("alp");
		buttons[1]!.onPress();
		assert.deepEqual(selected, ["beta"]);
	});

	it("SelectList and SettingsList move selection on hover when requestRender is wired", () => {
		let renders = 0;
		const list = new SelectList(
			[
				{ value: "one", label: "One" },
				{ value: "two", label: "Two" },
			],
			4,
			{ ...defaultSelectListTheme, selectedRow: (text) => `[ROW:${text}]` },
			{ requestRender: () => renders++ },
		);
		const listButtons = getInlineButtons(list.render(20));
		listButtons[1]!.onHover?.();
		assert.equal(list.getSelectedItem()?.value, "two");
		assert.equal(renders, 1);
		assert.ok(list.render(20).lines[1]?.startsWith("[ROW:"));

		let settingsRenders = 0;
		const settings = new SettingsList(
			[
				{ id: "a", label: "Alpha", currentValue: "1", values: ["1", "2"] },
				{ id: "b", label: "Beta", currentValue: "x", values: ["x", "y"] },
			],
			4,
			{
				label: (text) => text,
				value: (text) => text,
				selectedRow: (text) => `[ROW:${text}]`,
				description: (text) => text,
				cursor: "> ",
				hint: (text) => text,
			},
			() => {},
			() => {},
			{ requestRender: () => settingsRenders++ },
		);
		const settingsButtons = getInlineButtons(settings.render(30));
		settingsButtons[1]!.onHover?.();
		assert.equal(settingsRenders, 1);
		assert.ok(settings.render(30).lines[1]?.startsWith("[ROW:> Beta"));
	});

	it("SettingsList attaches buttons on setting rows and cancel hint, skipping section headings", () => {
		const changes: Array<[string, string]> = [];
		let cancelled = 0;
		const settings = new SettingsList(
			[
				{ id: "theme", label: "Theme", currentValue: "dark", values: ["dark", "light"], section: "Look" },
				{ id: "mode", label: "Mode", currentValue: "plan", values: ["plan", "build"] },
			],
			5,
			{
				label: (text) => text,
				value: (text) => text,
				description: (text) => text,
				cursor: "> ",
				hint: (text) => text,
				section: (text) => text,
			},
			(id, next) => changes.push([id, next]),
			() => {
				cancelled++;
			},
		);

		const frame = settings.render(40);
		const plain = frame.lines.map(stripTerminalSequences);
		const buttons = getInlineButtons(frame);
		assert.equal(buttons.length, 3);
		assert.equal(plain[buttons[0]!.y]?.includes("Theme"), true);
		assert.equal(plain[buttons[1]!.y]?.includes("Mode"), true);
		assert.equal(plain[buttons[2]!.y]?.includes("Esc to cancel"), true);
		buttons[0]!.onPress();
		buttons[1]!.onPress();
		buttons[2]!.onPress();
		assert.deepEqual(changes, [
			["theme", "light"],
			["mode", "build"],
		]);
		assert.equal(cancelled, 1);
	});

	it("MultiSelectList toggles clicked enabled rows and skips disabled rows", () => {
		const changes: string[][] = [];
		const list = new MultiSelectList(PLAIN_SEMANTIC_THEME, {
			items: [
				{ value: "a", label: "Alpha" },
				{ value: "b", label: "Beta", disabled: true },
				{ value: "c", label: "Gamma" },
			],
		});
		list.onChange = (values) => changes.push(values);

		const buttons = getInlineButtons(list.render(40));
		assert.equal(buttons.length, 2);
		buttons[0]!.onPress();
		buttons[1]!.onPress();
		assert.deepEqual(changes, [["a"], ["a", "c"]]);
	});

	it("TreeView toggles disclosure glyphs and selects rows on click elsewhere", () => {
		const events: string[] = [];
		const tree = new TreeView(PLAIN_SEMANTIC_THEME, {
			items: [
				{
					id: "root",
					label: "Root",
					children: [{ id: "child", label: "Child" }],
				},
			],
		});
		tree.onToggle = (id, expanded) => events.push(`toggle:${id}:${expanded}`);
		tree.onSelect = (id) => events.push(`select:${id}`);

		const frame = tree.render(40);
		const buttons = getInlineButtons(frame);
		assert.equal(buttons.length, 2);
		// First button covers disclosure glyph at x=2, width=2; second covers label after it without overlap.
		assert.equal(buttons[0]!.x, 2);
		assert.equal(buttons[0]!.width, 2);
		assert.ok(buttons[0]!.x + buttons[0]!.width <= buttons[1]!.x);
		assert.equal(buttons[1]!.x, 4);
		assert.equal(buttons[1]!.width, "Root".length);
		buttons[0]!.onPress();
		assert.equal(tree.isExpanded("root"), true);
		buttons[1]!.onPress();
		assert.deepEqual(events, ["toggle:root:true", "select:root"]);
	});

	it("Editor propagates autocomplete SelectList buttons and completes clicked items", async (t) => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiAltScreen(terminal);
		const editor = new Editor(tui, defaultEditorTheme, { paddingX: 1, autocompleteMaxVisible: 4 });
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				[
					{ name: "help", description: "Show help" },
					{ name: "model", description: "Choose model" },
				],
				process.cwd(),
			),
		);
		tui.setLayoutRoot(editor);
		tui.setFocus(editor);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		editor.handleInput("/");
		await terminal.waitForRender();
		const lines = terminal.getViewport();
		const modelRow = lines.findIndex((line) => line.includes("model"));
		assert.ok(modelRow >= 0);
		click(terminal, lines[modelRow]!.indexOf("model") + 1, modelRow);
		await terminal.waitForRender();
		assert.equal(editor.getText(), "/model ");
	});

	it("Editor autocomplete and SettingsList scroll with the mouse wheel when hovered", async (t) => {
		const terminal = new VirtualTerminal(50, 12);
		const tui = new TuiAltScreen(terminal);
		const editor = new Editor(tui, defaultEditorTheme, { paddingX: 1, autocompleteMaxVisible: 3 });
		editor.setAutocompleteProvider(
			new CombinedAutocompleteProvider(
				Array.from({ length: 8 }, (_, index) => ({ name: `cmd${index}`, description: `Command ${index}` })),
				process.cwd(),
			),
		);
		tui.setLayoutRoot(editor);
		tui.setFocus(editor);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		editor.handleInput("/");
		await terminal.waitForRender();
		let lines = terminal.getViewport();
		const firstAutoRow = lines.findIndex((line) => line.includes("cmd0"));
		assert.ok(firstAutoRow >= 0);
		assert.ok(!lines.some((line) => line.includes("cmd3")));

		// Wheel down over the autocomplete dropdown scrolls items into view.
		terminal.sendInput(sgr(65, 5, firstAutoRow, "M"));
		await terminal.waitForRender();
		lines = terminal.getViewport();
		assert.ok(lines.some((line) => line.includes("cmd3")));

		// SettingsList mounted in layout scrolls with the mouse wheel too.
		const settings = new SettingsList(
			Array.from({ length: 8 }, (_, index) => ({
				id: `s${index}`,
				label: `Setting ${index}`,
				currentValue: "on",
				values: ["on", "off"],
			})),
			3,
			{
				label: (text) => text,
				value: (text) => text,
				description: (text) => text,
				cursor: "> ",
				hint: (text) => text,
			},
			() => {},
			() => {},
			{ requestRender: () => tui.requestRender() },
		);
		tui.setLayoutRoot(settings);
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("Setting 3")));
		terminal.sendInput(sgr(65, 5, 1, "M"));
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("Setting 3")));
	});

	it("applies custom InlineButton.hoverStyle on hover entry and clears it on exit", async (t) => {
		const terminal = new VirtualTerminal(40, 4);
		const tui = new TuiAltScreen(terminal);
		const hoverFill = (text: string) => `\x1b[48;2;57;48;79m\x1b[38;2;191;90;242m${text}\x1b[39m\x1b[49m`;
		tui.setLayoutRoot({
			invalidate() {},
			render: () =>
				withInlineButtons(createRenderFrame(["  Cancel Esc  "]), [
					{ x: 1, y: 0, width: 12, hoverStyle: hoverFill, onPress: () => {} },
				]),
		});
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// Move pointer onto the button -> custom background fill appears without underline.
		terminal.sendInput(sgr(35, 3, 0, "M"));
		await terminal.waitForRender();
		const hovered = terminal.getCellStyle(3, 0);
		assert.strictEqual(hovered.background, (57 << 16) | (48 << 8) | 79);
		assert.strictEqual(hovered.foreground, (191 << 16) | (90 << 8) | 242);
		assert.strictEqual(hovered.underline, false);

		// Move pointer off the button -> custom background fill clears.
		terminal.sendInput(sgr(35, 25, 0, "M"));
		await terminal.waitForRender();
		const unhovered = terminal.getCellStyle(3, 0);
		assert.strictEqual(unhovered.background, undefined);
		assert.strictEqual(unhovered.foreground, undefined);
	});
});
