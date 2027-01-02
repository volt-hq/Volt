import {
	CURSOR_MARKER,
	Form,
	getInlineButtons,
	inlineButtonAt,
	type MouseWheelEvent,
	type RenderFrame,
	setKeybindings,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { beforeEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import type { DisplayRow } from "../src/modes/interactive/components/dialog-chrome.ts";
import {
	FramePane,
	RowListPane,
	type SplitPane,
	type SplitViewAction,
	SplitViewController,
	type SplitViewNotice,
	type SplitViewState,
	StaticRows,
} from "../src/modes/interactive/components/split-view.ts";
import { TUI_SEMANTIC_THEME } from "../src/modes/interactive/ui-node/semantic-theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const ENTER = "\r";
const ESC = "\x1b";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const CTRL_K = "\x0b";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

function plain(frame: RenderFrame): string[] {
	return frame.lines.map((line) => stripAnsi(line.replaceAll(CURSOR_MARKER, "")));
}

/** The label beside the focus mark, below the title row. */
function focusedLabel(lines: readonly string[]): string | undefined {
	for (const line of lines.slice(1)) {
		const match = /› (.+?)(?: {2}| │|$)/.exec(line);
		if (match) return match[1];
	}
	return undefined;
}

function press(frame: RenderFrame, label: string): void {
	const lines = plain(frame);
	const y = lines.findIndex((line) => line.includes(label));
	if (y === -1) throw new Error(`"${label}" is not in the frame:\n${lines.join("\n")}`);
	const button = inlineButtonAt(frame, visibleWidth(lines[y]!.slice(0, lines[y]!.indexOf(label))), y);
	if (!button) throw new Error(`Nothing to press at "${label}":\n${lines.join("\n")}`);
	button.onPress();
}

function wheel(direction: -1 | 1, x: number, y: number): MouseWheelEvent {
	return { direction, x, y, screenX: x, screenY: y };
}

interface FixtureOptions {
	readonly entities?: number;
	readonly width?: number;
	readonly height?: number;
	readonly wideMinWidth?: number;
	readonly railWidth?: number;
	readonly initialKey?: string;
	readonly closeLabel?: string;
	readonly actions?: (state: SplitViewState, log: string[]) => readonly SplitViewAction[];
}

/**
 * A view of entities `e0`, `e1`, and so on. `e0` has a frame pane: a heading, two rows that can be
 * pressed, and a form. Every other entity has forty lines of text.
 */
function createFixture(options: FixtureOptions = {}) {
	const log: string[] = [];
	const model: { entities: number; notice: SplitViewNotice | undefined } = {
		entities: options.entities ?? 3,
		notice: undefined,
	};
	const size = { width: options.width ?? 110, height: options.height ?? 20 };
	const requestRender = (): void => {};

	const form = new Form(TUI_SEMANTIC_THEME, {
		fields: [
			{ kind: "enum", id: "effort", label: "Effort", options: [{ value: "low" }, { value: "high" }], value: "low" },
			{ kind: "string", id: "focus", label: "Focus" },
			{ kind: "boolean", id: "optional", label: "Optional findings" },
			...Array.from({ length: 6 }, (_, index) => ({
				kind: "string" as const,
				id: `extra${index}`,
				label: `Extra ${index}`,
			})),
		],
		submitLabel: "Start",
	});
	const parameters = new RowListPane({
		rows: () => [
			{ key: "base", text: "Base", badge: "main", onPress: () => log.push("press base") },
			{ key: "head", text: "Head", badge: "HEAD", onPress: () => log.push("press head") },
		],
		requestRender,
	});
	const framePane = new FramePane({
		requestRender,
		sections: [
			{ component: new StaticRows([{ text: "Heading for e0", tone: "accent" }, { text: "" }]) },
			{ component: parameters, focusRow: () => parameters.getFocusRow() },
			{ component: new StaticRows([{ text: "" }, { text: "OPTIONS", tone: "accent" }]) },
			{ component: form, takesText: true, focusRow: () => form.getFocusedRow() },
		],
	});
	const textPanes = new Map<string, RowListPane>();
	const detailPane = (key: string): SplitPane => {
		if (key === "e0") return framePane;
		let pane = textPanes.get(key);
		if (!pane) {
			pane = new RowListPane({
				rows: () => Array.from({ length: 40 }, (_, index) => ({ text: `Line ${index} of ${key}` })),
				requestRender,
			});
			textPanes.set(key, pane);
		}
		return pane;
	};

	const actions =
		options.actions ??
		((_state: SplitViewState, into: string[]): readonly SplitViewAction[] => [
			// Any letter binding serves; these are the defaults `r`, `p` and `c`.
			{ keybinding: "app.remote.refresh", label: "Refresh", run: () => into.push("refresh") },
			{ keybinding: "app.remote.pair", label: "Pin", scope: "rail", run: () => into.push("pin") },
			{ keybinding: "app.remote.copy", label: "Copy", hidden: true, run: () => into.push("copy") },
			{ keybinding: "app.work.cancel", label: "Stop", whileTyping: true, run: () => into.push("stop") },
		]);

	const view = new SplitViewController({
		requestRender,
		...(options.wideMinWidth === undefined ? {} : { wideMinWidth: options.wideMinWidth }),
		...(options.railWidth === undefined ? {} : { railWidth: options.railWidth }),
		...(options.initialKey === undefined ? {} : { initialKey: options.initialKey }),
		model: {
			title: () => "Things",
			badge: () => ({ text: `${model.entities} things`, tone: "muted" }),
			railRows: (): DisplayRow[] => [
				{ text: "ENTITIES", tone: "accent" },
				...Array.from({ length: model.entities }, (_, index) => ({ key: `e${index}`, text: `Entity ${index}` })),
			],
			detailPane,
			detailTitle: (key) => `About ${key}`,
			actions: (state) => actions(state, log),
			notice: () => model.notice,
			onSelect: (key) => log.push(`select ${key}`),
			onClose: () => log.push("close"),
			...(options.closeLabel === undefined ? {} : { closeLabel: options.closeLabel }),
		},
	});

	const frame = (): RenderFrame => view.render(size.width, size.height, false);
	frame();
	return {
		view,
		log,
		model,
		size,
		form,
		frame,
		lines: (): string[] => plain(frame()),
		/** Send keys as a terminal would, with a frame drawn after each. */
		keys(...data: string[]): void {
			for (const key of data) {
				view.handleInput(key);
				frame();
			}
		},
	};
}

describe("SplitViewController layout", () => {
	test("shows the rail and the pane side by side from 100 columns", () => {
		const fixture = createFixture({ width: 100 });
		expect(fixture.view.getState()).toEqual({ layout: "wide", focus: "rail", selectedKey: "e0" });
		const wide = fixture.lines();
		expect(wide[0]).toMatch(/^╭─ Things ─.*┬.* 3 things ─╮$/);
		expect(wide[1]).toMatch(/^│ {3}ENTITIES +│ {3}Heading for e0 +│$/);
		expect(wide.join("\n")).not.toContain("Open");

		fixture.size.width = 99;
		const narrow = fixture.lines();
		expect(fixture.view.getState().layout).toBe("narrow");
		expect(narrow.join("\n")).toContain("Entity 0");
		expect(narrow.join("\n")).not.toContain("Heading for e0");
		expect(narrow.join("\n")).toContain("[ Enter Open ]");
	});

	test("uses the configured wide width and rail width", () => {
		const fixture = createFixture({ width: 60, wideMinWidth: 60, railWidth: 20 });
		expect(fixture.view.getState().layout).toBe("wide");
		// Border, a space, twenty rail columns, a space, then the divider.
		for (const line of fixture.lines().slice(1, 6)) expect(line.indexOf("│", 1)).toBe(23);

		fixture.size.width = 59;
		fixture.frame();
		expect(fixture.view.getState().layout).toBe("narrow");
	});

	test("keeps a badge near its label on a rail shown alone, as far out as the view asks", () => {
		const badgeColumn = (narrowBadgeSpan?: number): number => {
			const view = new SplitViewController({
				requestRender: () => {},
				...(narrowBadgeSpan === undefined ? {} : { narrowBadgeSpan }),
				model: {
					title: () => "Things",
					badge: () => ({ text: "", tone: "muted" }),
					railRows: () => [{ key: "e0", text: "Entity", badge: "ready" }],
					detailPane: () => new RowListPane({ rows: () => [{ text: "About it" }], requestRender: () => {} }),
					actions: () => [],
					onClose: () => {},
				},
			});
			const row = plain(view.render(90, 12, false)).find((line) => line.includes("Entity"))!;
			return row.indexOf("ready") + "ready".length;
		};
		// The row starts after the border and a space; its badge ends at the span, or at the row's end.
		expect(badgeColumn()).toBe(2 + 48);
		expect(badgeColumn(60)).toBe(2 + 60);
		expect(badgeColumn(Number.POSITIVE_INFINITY)).toBe(2 + 86);
	});

	test("keeps every frame inside the terminal, with and without a border", () => {
		const fixture = createFixture();
		fixture.model.notice = { pending: "Working on something that takes a while" };
		for (const focus of ["rail", "detail"] as const) {
			fixture.view.select("e0", focus);
			for (const width of [1, 2, 5, 11, 12, 20, 39, 40, 80, 99, 100, 140]) {
				for (const height of [1, 2, 4, 5, 8, 13, 14, 24]) {
					const tiny = width < 40 || height < 14;
					const frame = fixture.view.render(width, height, tiny);
					const lines = plain(frame);
					const where = `${focus} ${width}x${height}`;
					expect(lines.length, where).toBeLessThanOrEqual(height);
					for (const line of lines) expect(visibleWidth(line), where).toBeLessThanOrEqual(width);
					if (tiny) {
						expect(fixture.view.getState().layout, where).toBe("tiny");
						expect(lines.join("\n"), where).not.toMatch(/[╭╰│]/);
					}
				}
			}
		}
	});

	test("goes borderless by itself when the terminal cannot hold a border", () => {
		const fixture = createFixture();
		fixture.view.render(11, 20, false);
		expect(fixture.view.getState().layout).toBe("tiny");
		fixture.view.render(80, 4, false);
		expect(fixture.view.getState().layout).toBe("tiny");
		fixture.view.render(80, 5, false);
		expect(fixture.view.getState().layout).toBe("narrow");
	});
});

describe("SplitViewController below the wide width", () => {
	test("opens the pane on confirm and returns on cancel", () => {
		const fixture = createFixture({ width: 80 });
		fixture.keys(DOWN, ENTER);
		expect(fixture.view.getState()).toEqual({ layout: "narrow", focus: "detail", selectedKey: "e1" });
		const detail = fixture.lines();
		expect(detail[0]).toMatch(/^╭─ Things › About e1 ─.* ← Back ─╮$/);
		expect(detail.join("\n")).toContain("Line 0 of e1");
		expect(detail.join("\n")).not.toContain("Entity 0");
		expect(detail.join("\n")).toContain("[ Escape Back ]");
		expect(detail.join("\n")).not.toContain("Open");

		fixture.keys(ESC);
		expect(fixture.view.getState().focus).toBe("rail");
		expect(fixture.log).not.toContain("close");
		expect(fixture.lines().join("\n")).toContain("[ Escape Close ]");

		fixture.keys(ESC);
		expect(fixture.log.filter((entry) => entry === "close")).toHaveLength(1);
	});

	test("takes the same two steps without a border", () => {
		const fixture = createFixture({ width: 50, height: 10 });
		const rail = plain(fixture.view.render(50, 10, true));
		expect(rail[0]).toContain("Things");
		fixture.view.handleInput(ENTER);
		const detail = plain(fixture.view.render(50, 10, true));
		expect(detail[0]).toContain("Things › About e0");
		expect(detail.join("\n")).toContain("Heading for e0");
		fixture.view.handleInput(ESC);
		expect(fixture.view.getState()).toEqual({ layout: "tiny", focus: "rail", selectedKey: "e0" });
		expect(fixture.log).not.toContain("close");
	});

	test("a press on a rail row opens its pane, also under a notice", () => {
		const fixture = createFixture({ width: 80 });
		fixture.model.notice = { text: "Saved", tone: "success" };
		const rail = fixture.frame();
		expect(plain(rail).join("\n")).toContain("Saved");
		press(rail, "Entity 2");
		expect(fixture.view.getState()).toEqual({ layout: "narrow", focus: "detail", selectedKey: "e2" });
		expect(fixture.lines().join("\n")).toContain("Line 0 of e2");
	});

	test("a confirm action takes the key from Open", () => {
		const fixture = createFixture({
			width: 80,
			actions: (state, log) =>
				state.focus === "rail"
					? [{ keybinding: "tui.select.confirm", label: "Start", scope: "rail", run: () => log.push("start") }]
					: [],
		});
		const footer = fixture.lines().join("\n");
		expect(footer).toContain("[ Enter Start ]");
		expect(footer).not.toContain("Open");
		fixture.keys(ENTER);
		expect(fixture.log).toContain("start");
		expect(fixture.view.getState().focus).toBe("rail");
		fixture.keys(RIGHT);
		expect(fixture.view.getState().focus).toBe("detail");
	});
});

describe("SplitViewController focus", () => {
	test("the focus keys walk the pane and come back to the rail", () => {
		const fixture = createFixture({ height: 30 });
		expect(focusedLabel(fixture.lines())).toBe("Entity 0");

		const visited: string[] = [];
		for (let step = 0; step < 30; step++) {
			fixture.keys(TAB);
			if (fixture.view.getState().focus === "rail") break;
			visited.push(focusedLabel(fixture.lines()) ?? "");
		}
		expect(fixture.view.getState().focus).toBe("rail");
		expect(visited.slice(0, 5)).toEqual(["Base", "Head", "Effort", "Focus", "Optional findings"]);
		expect(visited).toContain("Extra 5");
		expect(focusedLabel(fixture.lines())).toBe("Entity 0");

		// Backwards enters at the pane's last stop, so one step forward leaves it again.
		fixture.keys(SHIFT_TAB);
		expect(fixture.view.getState().focus).toBe("detail");
		fixture.keys(TAB);
		expect(fixture.view.getState().focus).toBe("rail");
	});

	test("right and confirm enter the pane, left leaves it", () => {
		const fixture = createFixture();
		fixture.keys(RIGHT);
		expect(fixture.view.getState().focus).toBe("detail");
		expect(focusedLabel(fixture.lines())).toBe("Base");
		fixture.keys(LEFT);
		expect(fixture.view.getState().focus).toBe("rail");
		fixture.keys(ENTER);
		expect(fixture.view.getState().focus).toBe("detail");
	});

	test("left and typed letters belong to a text field", () => {
		const fixture = createFixture();
		fixture.keys(TAB, TAB, TAB, TAB);
		expect(focusedLabel(fixture.lines())).toBe("Focus");
		fixture.keys("a", "b", LEFT, "r");
		expect(fixture.view.getState().focus).toBe("detail");
		expect(fixture.form.getValues().focus).toBe("arb");
		expect(fixture.log).not.toContain("refresh");
	});

	test("cancel closes from either side in the wide layout", () => {
		const fixture = createFixture();
		fixture.keys(TAB, ESC);
		expect(fixture.log).toContain("close");
	});

	test("a press moves focus to the side pressed", () => {
		const fixture = createFixture();
		press(fixture.frame(), "HEAD");
		expect(fixture.view.getState().focus).toBe("detail");
		expect(fixture.log).toContain("press head");
		expect(focusedLabel(fixture.lines())).toBe("Head");

		press(fixture.frame(), "Entity 1");
		expect(fixture.view.getState()).toEqual({ layout: "wide", focus: "rail", selectedKey: "e1" });
	});
});

describe("SplitViewController actions", () => {
	test("draws the footer from the actions, with close last", () => {
		const fixture = createFixture();
		const footer = fixture.lines().at(-2) ?? "";
		expect(footer).toMatch(/\[ r Refresh \] {2}\[ p Pin \] {2}\[ Ctrl\+K Stop \] {2}\[ Escape Close \]/);
		expect(footer).not.toContain("Copy");

		press(fixture.frame(), "Refresh");
		press(fixture.frame(), "Close");
		expect(fixture.log).toEqual(["select e0", "refresh", "close"]);
	});

	test("names close as the screen asks", () => {
		const fixture = createFixture({ closeLabel: "Back" });
		expect(fixture.lines().at(-2)).toContain("[ Escape Back ]");
	});

	test("runs an action by its key, a hidden one too", () => {
		const fixture = createFixture();
		fixture.keys("r", "p", "c", CTRL_K);
		expect(fixture.log).toEqual(["select e0", "refresh", "pin", "copy", "stop"]);
	});

	test("keeps a rail action for the rail", () => {
		const fixture = createFixture();
		fixture.keys(TAB, "p", "r");
		expect(fixture.log).toEqual(["select e0", "refresh"]);
	});

	test("while the pane takes text, only an action that asks for it runs", () => {
		const fixture = createFixture();
		fixture.keys(TAB, TAB, TAB, TAB, "r", "p", "c", CTRL_K);
		expect(fixture.log).toEqual(["select e0", "stop"]);
		expect(fixture.form.getValues().focus).toBe("rpc");
	});
});

describe("SplitViewController wheel", () => {
	test("goes to the side under the pointer", () => {
		const fixture = createFixture();
		fixture.keys(DOWN);
		const firstPaneLine = (): string | undefined =>
			fixture
				.lines()
				.map((line) => /Line \d+ of e\d+/.exec(line)?.[0])
				.find((match) => match !== undefined);
		expect(firstPaneLine()).toBe("Line 0 of e1");

		fixture.view.handleWheel(wheel(1, 60, 4));
		expect(firstPaneLine()).toBe("Line 3 of e1");
		expect(fixture.view.getState().selectedKey).toBe("e1");

		// A rail that fits has nothing to scroll, so the wheel moves its selection.
		fixture.view.handleWheel(wheel(1, 5, 4));
		expect(fixture.view.getState().selectedKey).toBe("e2");
		fixture.view.handleWheel(wheel(-1, 5, 4));
		expect(fixture.view.getState().selectedKey).toBe("e1");
		expect(firstPaneLine()).toBe("Line 3 of e1");
	});

	test("scrolls a long rail and selects the row under the pointer", () => {
		const fixture = createFixture({ entities: 40, height: 12 });
		expect(fixture.lines()[1]).toContain("ENTITIES");
		// The third rail row shows Entity 1; one step down brings Entity 2 under the pointer.
		fixture.view.handleWheel(wheel(1, 5, 3));
		expect(fixture.view.getState().selectedKey).toBe("e2");
		const lines = fixture.lines();
		expect(lines[1]).toContain("Entity 0");
		expect(lines[3]).toContain("› Entity 2");
	});

	test("counts the rail's rows from under a notice", () => {
		const fixture = createFixture({ entities: 40, width: 80, height: 14 });
		fixture.model.notice = { text: "Saved" };
		const before = fixture.lines();
		expect(before[1]).toContain("Saved");
		expect(before[5]).toContain("Entity 1");
		fixture.view.handleWheel(wheel(1, 5, 5));
		expect(fixture.view.getState().selectedKey).toBe("e2");
		expect(fixture.lines()[5]).toContain("› Entity 2");
	});

	test("goes to the side on show below the wide width", () => {
		const fixture = createFixture({ width: 80 });
		fixture.keys(DOWN, ENTER);
		fixture.view.handleWheel(wheel(1, 5, 4));
		expect(fixture.lines().join("\n")).toContain("Line 3 of e1");
		expect(fixture.lines().join("\n")).not.toContain("Line 2 of e1");

		fixture.keys(ESC);
		fixture.view.handleWheel(wheel(1, 60, 4));
		expect(fixture.view.getState().selectedKey).toBe("e2");
	});
});

describe("SplitViewController selection", () => {
	test("keeps the selected entity in view", () => {
		const fixture = createFixture({ entities: 40, height: 12 });
		fixture.keys(...Array.from({ length: 30 }, () => DOWN));
		expect(fixture.view.getState().selectedKey).toBe("e30");
		expect(focusedLabel(fixture.lines())).toBe("Entity 30");

		fixture.keys(PAGE_UP);
		const paged = fixture.view.getState().selectedKey;
		expect(Number(paged.slice(1))).toBeLessThan(30);
		expect(focusedLabel(fixture.lines())).toBe(`Entity ${paged.slice(1)}`);

		fixture.keys(PAGE_DOWN, PAGE_DOWN, PAGE_DOWN, PAGE_DOWN);
		expect(fixture.view.getState().selectedKey).toBe("e39");
		expect(focusedLabel(fixture.lines())).toBe("Entity 39");
		// The way back up ends on the heading over the first entity, which cannot be selected.
		fixture.keys(...Array.from({ length: 45 }, () => UP));
		expect(fixture.view.getState().selectedKey).toBe("e0");
		const top = fixture.lines();
		expect(top[1]).toContain("ENTITIES");
		expect(top[2]).toContain("› Entity 0");
	});

	test("reports each entity selected, and shows its pane", () => {
		const fixture = createFixture();
		fixture.keys(DOWN, DOWN, UP);
		expect(fixture.log).toEqual(["select e0", "select e1", "select e2", "select e1"]);
		expect(fixture.lines().join("\n")).toContain("Line 0 of e1");
	});

	test("starts on the entity asked for", () => {
		const fixture = createFixture({ initialKey: "e2" });
		expect(fixture.view.getState().selectedKey).toBe("e2");
		expect(fixture.log).toEqual(["select e2"]);
	});

	test("moves to the first entity when the selected one is gone", () => {
		const fixture = createFixture();
		fixture.keys(DOWN, DOWN);
		fixture.model.entities = 2;
		fixture.frame();
		expect(fixture.view.getState().selectedKey).toBe("e0");
		expect(fixture.log.at(-1)).toBe("select e0");
	});

	test("selects an entity asked for once the rail lists it", () => {
		const fixture = createFixture();
		fixture.view.select("e3");
		fixture.frame();
		expect(fixture.view.getState().selectedKey).toBe("e0");

		fixture.model.entities = 4;
		fixture.frame();
		expect(fixture.view.getState().selectedKey).toBe("e3");
		expect(fixture.log).toEqual(["select e0", "select e3"]);
	});

	test("another selection withdraws the one asked for", () => {
		const fixture = createFixture();
		fixture.view.select("e3");
		fixture.keys(DOWN);
		fixture.model.entities = 4;
		fixture.frame();
		expect(fixture.view.getState().selectedKey).toBe("e1");
	});

	test("select can move focus with the selection", () => {
		const fixture = createFixture({ width: 80 });
		fixture.view.select("e2", "detail");
		expect(fixture.view.getState()).toEqual({ layout: "narrow", focus: "detail", selectedKey: "e2" });
		expect(fixture.lines().join("\n")).toContain("Line 0 of e2");
		fixture.view.select("e1", "rail");
		expect(fixture.view.getState()).toEqual({ layout: "narrow", focus: "rail", selectedKey: "e1" });
	});
});

describe("SplitViewController notice", () => {
	test("shows a pending action above the pane, then its outcome", () => {
		const fixture = createFixture();
		fixture.model.notice = { pending: "Starting", text: "ignored while pending" };
		const pending = fixture.lines();
		expect(pending[1]).toMatch(/Entity|ENTITIES/);
		expect(pending[1]).toMatch(/│ {3}\S Starting/);
		expect(pending.join("\n")).not.toContain("ignored while pending");
		expect(pending.join("\n")).toContain("Heading for e0");

		fixture.model.notice = { text: "The host refused: three reviews are already running", tone: "error" };
		expect(fixture.lines()[1]).toContain("The host refused: three reviews are already running");

		fixture.model.notice = undefined;
		expect(fixture.lines()[1]).toContain("Heading for e0");
	});
});

describe("RowListPane", () => {
	function createPane(rows: () => readonly DisplayRow[]) {
		const pane = new RowListPane({ rows, requestRender: () => {} });
		pane.focused = true;
		return pane;
	}

	test("moves among the rows that can be selected and presses the selected one", () => {
		const log: string[] = [];
		const pane = createPane(() => [
			{ text: "FINDINGS", tone: "accent" },
			{ key: "one", text: "First", onPress: () => log.push("one") },
			{ text: "" },
			{ key: "two", text: "Second", onPress: () => log.push("two") },
		]);
		expect(plain(pane.render(40, 6))[1]).toContain("› First");
		expect(pane.getFocusRow()).toBe(1);

		pane.handleInput(DOWN);
		expect(pane.getSelectedKey()).toBe("two");
		expect(plain(pane.render(40, 6))[3]).toContain("› Second");
		expect(pane.getFocusRow()).toBe(3);
		pane.handleInput(ENTER);
		pane.handleInput(" ");
		expect(log).toEqual(["two", "two"]);

		pane.handleInput(UP);
		press(pane.render(40, 6), "Second");
		expect(pane.getSelectedKey()).toBe("two");
		expect(log).toEqual(["two", "two", "two"]);
	});

	test("follows the pointer only while it has focus", () => {
		const pane = createPane(() => [
			{ key: "one", text: "First", onPress: () => {} },
			{ key: "two", text: "Second", onPress: () => {} },
		]);
		inlineButtonAt(pane.render(40, 4), 3, 1)?.onHover?.();
		expect(pane.getSelectedKey()).toBe("two");

		pane.focused = false;
		expect(inlineButtonAt(pane.render(40, 4), 3, 0)?.onHover).toBeUndefined();
	});

	test("is a stop in a focus order, exhausted past its last row", () => {
		const pane = createPane(() => [
			{ key: "one", text: "First" },
			{ key: "two", text: "Second" },
		]);
		expect(pane.enterFocus(-1)).toBe(true);
		expect(pane.getSelectedKey()).toBe("two");
		expect(pane.moveFocus(1)).toBe(false);
		expect(pane.moveFocus(-1)).toBe(true);
		expect(pane.getSelectedKey()).toBe("one");
		expect(pane.moveFocus(-1)).toBe(false);
	});

	test("scrolls when there is nothing to select", () => {
		const pane = createPane(() => Array.from({ length: 30 }, (_, index) => ({ text: `Line ${index}` })));
		expect(pane.enterFocus(1)).toBe(false);
		expect(plain(pane.render(40, 5))[0]).toContain("Line 0");
		pane.handleInput(DOWN);
		expect(plain(pane.render(40, 5))[0]).toContain("Line 3");
		pane.handleInput(PAGE_DOWN);
		expect(plain(pane.render(40, 5))[0]).toContain("Line 8");
		pane.handleWheel(wheel(-1, 1, 1));
		expect(plain(pane.render(40, 5))[0]).toContain("Line 5");
		pane.handleInput(PAGE_UP);
		pane.handleInput(PAGE_UP);
		expect(plain(pane.render(40, 5))[0]).toContain("Line 0");
		pane.handleInput(PAGE_DOWN);
		pane.resetScroll();
		expect(plain(pane.render(40, 5))[0]).toContain("Line 0");
	});

	test("brings a selection made off screen back into view", () => {
		const pane = createPane(() =>
			Array.from({ length: 30 }, (_, index) => ({ key: `k${index}`, text: `Row ${index}` })),
		);
		pane.render(40, 5);
		pane.handleWheel(wheel(1, 1, 1));
		expect(plain(pane.render(40, 5))[0]).toContain("Row 3");
		pane.handleInput(DOWN);
		expect(plain(pane.render(40, 5))[0]).toContain("› Row 1");
	});
});

describe("FramePane", () => {
	function createForm(fields = 12): Form {
		return new Form(TUI_SEMANTIC_THEME, {
			fields: Array.from({ length: fields }, (_, index) => ({
				kind: "string" as const,
				id: `field${index}`,
				label: `Field ${index}`,
			})),
			submitLabel: "Go",
		});
	}

	test("keeps the focused field in view while focus moves", () => {
		const form = createForm();
		const pane = new FramePane({
			requestRender: () => {},
			sections: [
				{ component: new StaticRows([{ text: "TOP" }, { text: "" }]) },
				{ component: form, takesText: true, focusRow: () => form.getFocusedRow() },
				{ component: new StaticRows([{ text: "" }, { text: "BOTTOM" }]) },
			],
		});
		pane.focused = true;
		expect(pane.enterFocus(1)).toBe(true);
		expect(plain(pane.render(40, 6))[0]).toContain("TOP");

		for (let index = 1; index < 12; index++) {
			pane.handleInput(DOWN);
			const lines = plain(pane.render(40, 6));
			expect(lines).toHaveLength(6);
			expect(
				lines.some((line) => line.includes(`› Field ${index}`)),
				lines.join("\n"),
			).toBe(true);
		}
		expect(plain(pane.render(40, 6)).join("\n")).not.toContain("TOP");

		for (let index = 0; index < 11; index++) pane.handleInput(UP);
		const top = plain(pane.render(40, 6));
		expect(top[0]).toContain("TOP");
		expect(top.some((line) => line.includes("› Field 0"))).toBe(true);
	});

	test("forwards typed text to the focused section", () => {
		const form = createForm(2);
		const pane = new FramePane({
			requestRender: () => {},
			sections: [{ component: form, takesText: true, focusRow: () => form.getFocusedRow() }],
		});
		pane.focused = true;
		pane.enterFocus(1);
		expect(pane.capturesText()).toBe(true);
		for (const key of ["s", "r", "c"]) pane.handleInput(key);
		pane.handleInput(DOWN);
		pane.handleInput("x");
		expect(form.getValues()).toMatchObject({ field0: "src", field1: "x" });
	});

	test("the wheel scrolls three rows, and the next key returns to the focus", () => {
		const form = createForm();
		const pane = new FramePane({
			requestRender: () => {},
			sections: [{ component: form, takesText: true, focusRow: () => form.getFocusedRow() }],
		});
		pane.focused = true;
		pane.enterFocus(1);
		expect(plain(pane.render(40, 5))[0]).toContain("› Field 0");
		pane.handleWheel(wheel(1, 1, 1));
		const scrolled = plain(pane.render(40, 5));
		expect(scrolled[0]).toContain("Field 3");
		expect(scrolled.join("\n")).not.toContain("›");

		pane.handleInput("a");
		expect(plain(pane.render(40, 5))[0]).toContain("› Field 0");
		expect(form.getValues().field0).toBe("a");
	});

	test("one focus order for rows and fields, by arrows and by a press", () => {
		const log: string[] = [];
		const form = createForm(2);
		const rows = new RowListPane({
			rows: () => [
				{ key: "base", text: "Base", onPress: () => log.push("base") },
				{ key: "head", text: "Head", onPress: () => log.push("head") },
			],
			requestRender: () => {},
		});
		const pane = new FramePane({
			requestRender: () => {},
			sections: [
				{ component: rows, focusRow: () => rows.getFocusRow() },
				{ component: form, takesText: true, focusRow: () => form.getFocusedRow() },
			],
		});
		pane.focused = true;
		pane.enterFocus(1);
		const marks = (): string[] =>
			plain(pane.render(40)).flatMap((line) => {
				const match = /^› (\S+(?: \S+)?)/.exec(line);
				return match ? [match[1]!] : [];
			});
		expect(marks()).toEqual(["Base"]);
		pane.handleInput(DOWN);
		expect(marks()).toEqual(["Head"]);
		expect(pane.capturesText()).toBe(false);
		pane.handleInput(DOWN);
		expect(marks()).toEqual(["Field 0"]);
		expect(pane.capturesText()).toBe(true);
		pane.handleInput(UP);
		expect(marks()).toEqual(["Head"]);
		pane.handleInput(ENTER);
		expect(log).toEqual(["head"]);

		pane.handleInput(DOWN);
		press(pane.render(40), "Base");
		expect(log).toEqual(["head", "base"]);
		expect(pane.capturesText()).toBe(false);
		expect(marks()).toEqual(["Base"]);
	});

	test("scrolls by the arrows when nothing takes focus", () => {
		const pane = new FramePane({
			requestRender: () => {},
			sections: [
				{ component: new StaticRows(Array.from({ length: 20 }, (_, index) => ({ text: `Row ${index}` }))) },
			],
		});
		pane.focused = true;
		expect(pane.enterFocus(1)).toBe(false);
		expect(plain(pane.render(40, 5))[0]).toContain("Row 0");
		pane.handleInput(DOWN);
		expect(plain(pane.render(40, 5))[0]).toContain("Row 1");
		pane.handleInput(PAGE_DOWN);
		expect(plain(pane.render(40, 5))[0]).toContain("Row 6");
		pane.resetScroll();
		expect(plain(pane.render(40, 5))[0]).toContain("Row 0");
	});

	test("keeps focus on a section that stays when the content changes", () => {
		const form = createForm(2);
		const section = { component: form, takesText: true, focusRow: () => form.getFocusedRow() };
		const pane = new FramePane({ requestRender: () => {}, sections: [section] });
		pane.focused = true;
		pane.enterFocus(1);
		pane.handleInput("a");

		pane.setSections([{ component: new StaticRows([{ text: "Loaded" }]) }, section]);
		pane.handleInput("b");
		expect(form.getValues().field0).toBe("ab");
		const lines = plain(pane.render(40));
		expect(lines[0]).toContain("Loaded");
		expect(lines[1]).toContain("› Field 0");
	});

	test("aligns SplitViewController tiny threshold with 2-row wrapped footers and gates allowAction/allowCancel", () => {
		let allowed = false;
		let cancelAllowed = true;
		const log: string[] = [];
		const pane = new RowListPane({
			rows: () => [{ key: "item", text: "Item", onPress: () => log.push("item") }],
			requestRender: () => {},
		});
		const view = new SplitViewController({
			requestRender: () => {},
			model: {
				title: () => "Review",
				badge: () => ({ text: "Standard", tone: "muted" }),
				railRows: () => [{ key: "a", text: "Alpha", onPress: () => log.push("rail") }],
				detailPane: () => pane,
				actions: () => [
					{ keybinding: "tui.select.confirm", label: "Start review", run: () => log.push("start") },
					{ keybinding: "app.review.settings", label: "Review settings", run: () => log.push("settings") },
					{ keybinding: "app.review.rerun", label: "Rerun", run: () => log.push("rerun") },
				],
				allowAction: () => allowed,
				allowCancel: () => cancelAllowed,
				onClose: () => log.push("close"),
			},
		});
		// Height 5 with wrapped 2-row footer triggers borderless tiny mode cleanly with exact 5-row height
		const compact = view.render(42, 5, false);
		expect(compact.lines).toHaveLength(5);
		expect(plain(compact).join("\n")).not.toContain("╭");
		expect(view.getState().layout).toBe("tiny");
		// Only the Escape Close button remains interactive when allowAction is false
		expect(getInlineButtons(compact)).toHaveLength(1);
		expect(view.handleWheel({ x: 5, y: 2, screenX: 5, screenY: 2, direction: 1 })).toBe(false);

		// allowAction=false blocks non-cancel input while keeping Escape Close working
		view.handleInput(ENTER);
		expect(log).toEqual([]);
		cancelAllowed = false;
		view.handleInput(ESC);
		press(compact, "Escape Close");
		expect(log).toEqual([]);
		cancelAllowed = true;
		view.handleInput(ESC);
		expect(log).toEqual(["close"]);

		// Detail pane buttons rendered while focus === "detail" still enforce runtime allowAction
		allowed = true;
		view.select("a", "detail");
		const detailFrame = view.render(110, 12, false);
		allowed = false;
		press(detailFrame, "Item");
		expect(log).toEqual(["close"]);
		allowed = true;
		press(detailFrame, "Item");
		expect(log).toEqual(["close", "item"]);
	});

	test("syncs detail pane before computing footer actions so capturesText changes show in the same frame", () => {
		const form = createForm(1);
		const pane = new FramePane({ requestRender: () => {} });
		let loaded = false;
		const view = new SplitViewController({
			requestRender: () => {},
			model: {
				title: () => "Review",
				badge: () => ({ text: "Standard", tone: "muted" }),
				railRows: () => [{ key: "target", text: "Target" }],
				detailPane: () => {
					pane.setSections(
						loaded
							? [{ component: form, takesText: true, focusRow: () => form.getFocusedRow() }]
							: [{ component: new StaticRows([{ text: "Loading…" }]) }],
					);
					return pane;
				},
				actions: (state) =>
					state.focus === "detail" && pane.capturesText()
						? []
						: [{ keybinding: "app.review.settings", label: "Review settings", run: () => {} }],
				onClose: () => {},
			},
		});
		view.select("target", "detail");
		expect(plain(view.render(110, 12, false)).join("\n")).toContain("Review settings");
		loaded = true;
		// First render after options load updates pane sections & capturesText before rendering the footer
		expect(plain(view.render(110, 12, false)).join("\n")).not.toContain("Review settings");
	});
});
