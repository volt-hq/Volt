import {
	CURSOR_MARKER,
	getInlineButtons,
	Input,
	inlineButtonAt,
	MultiSelectList,
	type MultiSelectListProps,
	type RenderFrame,
	type SelectItem,
	SelectList,
	setKeybindings,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { beforeEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { getSelectListTheme, initTheme } from "../src/core/theme/runtime.ts";
import {
	ConfirmDialogController,
	type ConfirmDialogSpec,
	checklistPickerList,
	makeFooterButton,
	PickerModalController,
	type PickerModalOptions,
	sanitizeStyledTerminalText,
} from "../src/modes/interactive/components/dialog-chrome.ts";
import { TUI_SEMANTIC_THEME } from "../src/modes/interactive/ui-node/semantic-theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";
const SPACE = " ";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

function plain(frame: RenderFrame): string[] {
	return frame.lines.map((line) => stripAnsi(line.replaceAll(CURSOR_MARKER, "")).trimEnd());
}

/** The text field's row and the row under it. */
function fieldRows(lines: readonly string[]): [string, string] {
	const index = lines.findIndex((line) => line.startsWith("│ >"));
	if (index === -1) throw new Error(`No text field in the frame:\n${lines.join("\n")}`);
	return [lines[index]!, lines[index + 1] ?? ""];
}

function press(frame: RenderFrame, label: string): void {
	const lines = plain(frame);
	const y = lines.findIndex((line) => line.includes(label));
	if (y === -1) throw new Error(`"${label}" is not in the frame:\n${lines.join("\n")}`);
	const button = inlineButtonAt(frame, visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(label))), y);
	if (!button) throw new Error(`Nothing to press at "${label}":\n${lines.join("\n")}`);
	button.onPress();
}

const BRANCHES: SelectItem[] = [
	{ value: "main", label: "main", description: "default branch" },
	{ value: "dev", label: "dev" },
	{ value: "release", label: "release" },
];

function branchList(items: SelectItem[], log: string[]): SelectList {
	const list = new SelectList(items, 10, getSelectListTheme());
	list.onSelect = (item) => log.push(`select ${item.value}`);
	list.onCancel = () => log.push("list cancel");
	return list;
}

/** A picker of branches, 50 columns by 10 rows. */
function createPicker(build: (log: string[]) => Partial<PickerModalOptions> = () => ({})) {
	const log: string[] = [];
	const picker = new PickerModalController({
		selectList: branchList(BRANCHES, log),
		items: BRANCHES,
		itemCount: BRANCHES.length,
		title: "Base",
		rightLabel: "Current: main",
		cancelLabel: "Back",
		introRows: [],
		captionRows: [],
		onCancel: () => log.push("cancel"),
		requestRender: () => {},
		...build(log),
	});
	const frame = (width = 50, height = 10): RenderFrame => picker.render(width, height, false);
	return {
		picker,
		log,
		frame,
		lines: (width?: number, height?: number): string[] => plain(frame(width, height)),
		keys(...data: string[]): void {
			for (const key of data) picker.handleInput(key);
		},
	};
}

describe("PickerModalController with a list alone", () => {
	test("draws the list picker as it always has", () => {
		const { lines } = createPicker();
		expect(lines()).toEqual([
			"╭─ Base ───────────────────────── Current: main ─╮",
			"│                                                │",
			"│ → main                                         │",
			"│   dev                                          │",
			"│   release                                      │",
			"│                                                │",
			"│                                                │",
			"├────────────────────────────────────────────────┤",
			"│ [ escape Back ]                                │",
			"╰────────────────────────────────────────────────╯",
		]);
	});

	test("gives every key to the list, which reports its own choice and cancel", () => {
		const { keys, log, lines } = createPicker();
		keys("x", DOWN);
		expect(lines().join("\n")).toContain("→ dev");
		keys(ENTER, ESC);
		expect(log).toEqual(["select dev", "list cancel"]);
	});
});

describe("PickerModalController with a text field", () => {
	function createFilterPicker() {
		const input = new Input();
		const typed: string[] = [];
		const fixture = createPicker((log) => ({
			inputRow: {
				input,
				placeholder: "Filter branches",
				emptyText: "No branch matches",
				onChange: (text) => typed.push(text),
			},
			confirmLabel: "Select",
			onConfirm: () => log.push(`confirm ${input.getValue()}`),
		}));
		return { ...fixture, input, typed };
	}

	test("draws the field above the list, with a hint while it is empty", () => {
		const { lines, input } = createFilterPicker();
		expect(input.focused).toBe(true);
		const frame = lines();
		const [field, below] = fieldRows(frame);
		expect(field).toMatch(/^│ > +Filter branches +│$/);
		expect(below).toContain("→ main");
		expect(frame.at(-2)).toContain("[ Enter Select ]  [ Escape Back ]");
	});

	test("reports the text after each change", () => {
		const { keys, lines, typed, input } = createFilterPicker();
		keys("r", "e", BACKSPACE);
		expect(typed).toEqual(["r", "re", "r"]);
		expect(input.getValue()).toBe("r");
		const frame = lines();
		expect(fieldRows(frame)[0]).toMatch(/^│ > r +│$/);
		expect(frame.join("\n")).not.toContain("Filter branches");
	});

	test("reports pasted text without its control sequences", () => {
		const { keys, typed, input } = createFilterPicker();
		keys("\x1b[200~ma\x1b[31min\x1b[201~");
		expect(input.getValue()).not.toContain("\x1b");
		expect(typed.at(-1)).toBe(input.getValue());
		expect(input.getValue()).toMatch(/^ma.*in$/);
	});

	test("leaves the selection keys to the list", () => {
		const { keys, lines, typed, log } = createFilterPicker();
		keys("r", DOWN);
		expect(typed).toEqual(["r"]);
		expect(lines().join("\n")).toContain("→ dev");
		keys(ENTER);
		expect(log).toEqual(["select dev"]);
	});

	test("shows the items that replace the list, and chooses among them", () => {
		const { picker, keys, lines, log } = createFilterPicker();
		const found: SelectItem[] = [{ value: "release", label: "release" }];
		picker.setList({ selectList: branchList(found, log), items: found, itemCount: found.length });
		const frame = lines().join("\n");
		expect(frame).toContain("→ release");
		expect(frame).not.toContain("dev");
		keys(ENTER);
		expect(log).toEqual(["select release"]);
	});

	test("says so when nothing matches, and confirm then offers the typed text", () => {
		const { picker, keys, lines, log } = createFilterPicker();
		keys("z", "z");
		picker.setList({ selectList: branchList([], log), items: [], itemCount: 0 });
		const [field, below] = fieldRows(lines());
		expect(field).toMatch(/^│ > zz +│$/);
		expect(below).toContain("No branch matches");
		// The field keeps its row in a terminal with room for little else.
		expect(fieldRows(lines(50, 6))).toEqual([field, below]);
		keys(DOWN, ENTER);
		expect(log).toEqual(["confirm zz"]);
	});

	test("cancels by itself, since a text field cannot", () => {
		const { keys, log } = createFilterPicker();
		keys(ESC);
		expect(log).toEqual(["cancel"]);
	});

	test("takes no text and no cancel while the caller holds them", () => {
		const input = new Input();
		const typed: string[] = [];
		const { keys, log } = createPicker(() => ({
			inputRow: { input, onChange: (text) => typed.push(text) },
			allowAction: () => false,
			allowCancel: () => false,
		}));
		keys("a", ENTER, ESC);
		expect(typed).toEqual([]);
		expect(input.getValue()).toBe("");
		expect(log).toEqual([]);
	});

	test("asks for text alone when it has no list", () => {
		const input = new Input();
		const { keys, lines, log, picker } = createPicker((into) => ({
			selectList: undefined,
			items: undefined,
			itemCount: 0,
			title: "Pull request",
			rightLabel: "",
			inputRow: { input, placeholder: "Number" },
			confirmLabel: "Review",
			onConfirm: () => into.push(`confirm ${input.getValue()}`),
		}));
		const empty = lines();
		expect(fieldRows(empty)[0]).toMatch(/^│ > +Number +│$/);
		expect(empty.at(-2)).toContain("[ Enter Review ]  [ Escape Back ]");

		keys("1", "2", DOWN, "3", ENTER);
		expect(log).toEqual(["confirm 123"]);
		press(picker.render(50, 10, false), "Review");
		keys(ESC);
		expect(log).toEqual(["confirm 123", "confirm 123", "cancel"]);
	});
});

describe("PickerModalController with a checklist", () => {
	function createChecklistPicker() {
		const props: MultiSelectListProps = {
			items: [
				{ value: "lsp", label: "lsp", description: "Language servers" },
				{ value: "web_search", label: "web_search" },
				{ value: "mcp", label: "mcp" },
			],
			selected: ["web_search"],
		};
		const list = new MultiSelectList(TUI_SEMANTIC_THEME, props);
		const fixture = createPicker((log) => {
			list.onSubmit = (values) => log.push(`submit ${values.join(",")}`);
			list.onCancel = () => log.push("list cancel");
			return {
				selectList: checklistPickerList(list, props),
				items: undefined,
				itemCount: props.items.length,
				title: "Auxiliary tools",
				rightLabel: "",
				introRows: [{ text: "Snapshot tools are always on.", tone: "muted", wrap: true }],
				footerItems: [makeFooterButton("Space", "Toggle")],
				confirmLabel: "Save",
				onConfirm: () => log.push(`save ${list.getSelectedValues().join(",")}`),
			};
		});
		return { ...fixture, list };
	}

	const boxes = (lines: readonly string[]): string[] =>
		lines.flatMap((line) => {
			const match = /\[[x ]\] \w+/.exec(line);
			return match ? [match[0]] : [];
		});

	test("draws the boxes under the intro, with the toggle hint before confirm", () => {
		const { lines } = createChecklistPicker();
		const frame = lines(60, 12);
		expect(frame[1]).toContain("Snapshot tools are always on.");
		expect(boxes(frame)).toEqual(["[ ] lsp", "[x] web_search", "[ ] mcp"]);
		expect(frame.at(-2)).toContain("[ Space Toggle ]  [ Enter Save ]  [ Escape Back ]");
	});

	test("toggles by key and by a press, and submits the ticked values in list order", () => {
		const { keys, lines, log, picker } = createChecklistPicker();
		keys(DOWN, DOWN, SPACE);
		expect(boxes(lines(60, 12))).toEqual(["[ ] lsp", "[x] web_search", "[x] mcp"]);
		press(picker.render(60, 12, false), "lsp");
		press(picker.render(60, 12, false), "web_search");
		expect(boxes(lines(60, 12))).toEqual(["[x] lsp", "[ ] web_search", "[x] mcp"]);

		keys(ENTER);
		press(picker.render(60, 12, false), "Save");
		keys(ESC);
		expect(log).toEqual(["submit lsp,mcp", "save lsp,mcp", "list cancel"]);
	});

	test("keeps the ticks when the terminal leaves room for fewer rows", () => {
		const { keys, lines } = createChecklistPicker();
		keys(SPACE);
		const short = lines(60, 8);
		expect(short).toHaveLength(8);
		expect(boxes(short)).toEqual(["[x] lsp"]);
		expect(short.join("\n")).toContain("(1/3)");
		expect(boxes(lines(60, 12))).toEqual(["[x] lsp", "[x] web_search", "[ ] mcp"]);
	});
});

describe("ConfirmDialogController", () => {
	function createConfirm(spec: Partial<ConfirmDialogSpec> = {}) {
		const log: string[] = [];
		const confirm = new ConfirmDialogController(
			{
				title: "Revoke device",
				tone: "warning",
				bodyRows: [{ text: "The phone must pair again." }],
				actions: [
					{ id: "cancel", label: "Keep" },
					{ id: "confirm", label: "Revoke", token: "error" },
				],
				onConfirm: () => log.push("confirm"),
				...spec,
			},
			() => log.push("cancel"),
			() => {},
		);
		return { confirm, log, lines: () => plain(confirm.render(60, 10, false)) };
	}

	test("says its cancel key cancels, in the key's own case", () => {
		const { confirm, lines, log } = createConfirm();
		const frame = lines();
		expect(frame).toHaveLength(10);
		expect(frame[0]).toMatch(/^╭─ Revoke device ─+ Confirm ─╮$/);
		expect(frame.at(-2)).toMatch(/^│ \[ escape Cancel \] +│$/);
		expect(frame.map((line) => visibleWidth(line))).toEqual(Array(10).fill(60));

		press(confirm.render(60, 10, false), "escape Cancel");
		confirm.handleInput(ESC);
		expect(log).toEqual(["cancel", "cancel"]);
	});

	test("names what its cancel key keeps when the dialog asks about cancelling", () => {
		const { confirm, lines, log } = createConfirm({ cancelLabel: "Keep reviewing", capitalizeKeys: true });
		expect(lines().at(-2)).toMatch(/^│ \[ Escape Keep reviewing \] +│$/);
		expect(lines().join("\n")).not.toContain("Cancel ]");

		press(confirm.render(60, 10, false), "Escape Keep reviewing");
		expect(log).toEqual(["cancel"]);
		// The dialog still opens on its first action, which Enter takes.
		confirm.handleInput(ENTER);
		expect(log).toEqual(["cancel", "cancel"]);
	});

	test("anchors action buttons directly below body text on tall viewports and gates wheel/cancel at runtime", () => {
		let actionAllowed = true;
		let cancelAllowed = true;
		const { confirm, log } = createConfirm({
			allowAction: () => actionAllowed,
			allowCancel: () => cancelAllowed,
		});
		const tall = plain(confirm.render(60, 40, false));
		const bodyRow = tall.findIndex((line) => line.includes("The phone must pair again."));
		const buttonRow = tall.findIndex((line) => line.includes("[ Keep ]"));
		expect(bodyRow).toBeGreaterThan(0);
		expect(buttonRow).toBe(bodyRow + 2);

		// Runtime allowCancel blocks stale footer cancel clicks; allowAction blocks wheel
		const frame = confirm.render(60, 10, false);
		cancelAllowed = false;
		press(frame, "escape Cancel");
		expect(log).toEqual([]);
		actionAllowed = false;
		expect(confirm.handleWheel({ x: 5, y: 2, screenX: 5, screenY: 2, direction: 1 })).toBe(false);

		// Ultra-short viewport still resolves the selected button row when allowAction is false
		const ultraShort = plain(confirm.render(60, 5, false)).join("\n");
		expect(ultraShort).toContain("Keep");
	});
});

describe("PickerModalController guards and layout", () => {
	test("gates footerItems and list row clicks on allowAction, propagates Focusable, and strips leading-zero conceal SGR", () => {
		expect(sanitizeStyledTerminalText("\x1b[08mhidden\x1b[38;5;8mvisible")).not.toContain("\x1b[08m");
		expect(sanitizeStyledTerminalText("\x1b[08mhidden\x1b[38;5;8mvisible")).toContain("\x1b[38;5;8m");

		let allowed = false;
		let cancelAllowed = true;
		const clicked: string[] = [];
		const input = new Input();
		input.setValue("init\u202e\x1b]52;c;x\x07");
		const picker = new PickerModalController({
			itemCount: 0,
			title: "Review › Pull request",
			rightLabel: "",
			cancelLabel: "Back",
			confirmLabel: "Select",
			allowAction: () => allowed,
			allowCancel: () => cancelAllowed,
			onConfirm: () => clicked.push("confirm"),
			footerItems: [makeFooterButton("Space", "Toggle", () => clicked.push("toggle"))],
			introRows: [{ text: "Enter a PR number.", tone: "muted", wrap: true }],
			captionRows: [],
			inputRow: { input },
			onCancel: () => clicked.push("cancel"),
			requestRender: () => {},
		});
		// Constructor sanitizes initial input value
		expect(input.getValue()).toBe("init");

		// Locked: footerItems and Select button are omitted; only Back remains
		const lockedText = plain(picker.render(60, 10, false)).join("\n");
		expect(lockedText).not.toContain("Toggle");
		expect(lockedText).not.toContain("Select");
		expect(lockedText).toContain("Back");

		// Text-only modal does not waste a row for a nonexistent list at tight height (height=6 -> bodyHeight=2)
		const tightText = plain(picker.render(60, 6, false)).join("\n");
		expect(tightText).toContain("Enter a PR number.");
		expect(tightText).toContain("> init");

		// Focusable suppresses CURSOR_MARKER when unfocused
		picker.focused = false;
		expect(picker.render(60, 10, false).lines.join("\n")).not.toContain(CURSOR_MARKER);
		picker.focused = true;
		expect(picker.render(60, 10, false).lines.join("\n")).toContain(CURSOR_MARKER);

		allowed = true;
		press(picker.render(60, 10, false), "Space Toggle");
		expect(clicked).toEqual(["toggle"]);

		// Empty introRows does not prepend a blank line, and list clicks honor runtime allowAction/allowCancel
		const items: SelectItem[] = [
			{ value: "alpha", label: "Alpha" },
			{ value: "beta", label: "Beta" },
		];
		const selectList = new SelectList(items, 5, getSelectListTheme());
		selectList.onSelect = (item) => clicked.push(`pick:${item.value}`);
		const listPicker = new PickerModalController({
			selectList,
			items,
			itemCount: items.length,
			title: "Pick",
			rightLabel: "",
			cancelLabel: "Back",
			allowAction: () => allowed,
			allowCancel: () => cancelAllowed,
			introRows: [],
			captionRows: [],
			onCancel: () => clicked.push("list-cancel"),
			requestRender: () => {},
		});
		const listFrame = listPicker.render(50, 8, false);
		expect(plain(listFrame).join("\n")).toContain("Alpha");
		expect(getInlineButtons(listFrame).length).toBeGreaterThan(0);

		// Stale frame clicks are blocked if allowAction / allowCancel flip false after render
		allowed = false;
		cancelAllowed = false;
		press(listFrame, "Alpha");
		press(listFrame, "Back");
		expect(clicked).toEqual(["toggle"]);
	});
});
