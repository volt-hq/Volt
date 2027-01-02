import {
	type Component,
	CURSOR_MARKER,
	concatRenderFrames,
	createRenderFrame,
	type Focusable,
	type FocusDirection,
	FocusGroup,
	type FocusScope,
	getInlineButtons,
	getKeybindings,
	type InlineRowItem,
	isFocusScope,
	type Keybinding,
	ListWindow,
	type MouseWheelEvent,
	type RenderFrame,
	sliceRenderFrame,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import {
	currentSpinnerFrame,
	type DisplayRow,
	expandWrappedRows,
	joinSideBySideFrames,
	makeFooterButton,
	type NoticeTone,
	type RowTone,
	renderFooterFrame,
	renderRowListFrame,
	renderStaticRowsFrame,
	wrapBorderedFrame,
} from "./dialog-chrome.ts";
import { primaryKeyText } from "./keybinding-hints.ts";

const DEFAULT_WIDE_MIN_WIDTH = 100;
const DEFAULT_RAIL_WIDTH = 34;
const DEFAULT_NARROW_BADGE_SPAN = 48;
const WHEEL_ROWS = 3;
/** Rows kept in view below a focused row, for the description a form draws under its focused field. */
const FOCUS_LOOKAHEAD = 2;

export type SplitLayoutMode = "wide" | "narrow" | "tiny";
export type SplitFocus = "rail" | "detail";

/**
 * The right-hand side of a split view, and the whole body once the rail is left below the wide width.
 * A pane is also a component that a `FocusGroup` can traverse, so panes nest in a `FramePane`.
 */
export interface SplitPane extends Component, Focusable, FocusScope {
	/** The pane's frame: `height` rows when given, its natural height otherwise. */
	render(width: number, height?: number): RenderFrame;
	handleInput(data: string): void;
	handleWheel(event: MouseWheelEvent): boolean;
	/** While true, typed characters and arrows belong to the pane, and the view holds its own shortcuts. */
	capturesText?(): boolean;
}

export interface SplitViewState {
	readonly layout: SplitLayoutMode;
	readonly focus: SplitFocus;
	readonly selectedKey: string;
}

/** One declaration for a key and its footer button. */
export interface SplitViewAction {
	/** The keybinding that runs the action. Its first key shows on the footer button. */
	readonly keybinding: Keybinding;
	readonly label: string;
	readonly run: () => void;
	/** `rail`: the key applies only while the rail has focus. The default is anywhere. */
	readonly scope?: "rail";
	/** Also runs while the pane takes typed text. For chords only, never for a letter. */
	readonly whileTyping?: boolean;
	/** Keeps the action off the footer. */
	readonly hidden?: boolean;
}

export interface SplitViewNotice {
	/** An action in progress, drawn with a spinner. It wins over `text`. */
	readonly pending?: string;
	readonly text?: string;
	readonly tone?: NoticeTone;
}

/** What a screen supplies. The controller owns the layout, the rail, focus, the wheel and the footer. */
export interface SplitViewModel {
	title(): string;
	badge(): { text: string; tone: RowTone };
	/** Rail rows for `width`. A row with a `key` is an entity the rail can select. */
	railRows(width: number): readonly DisplayRow[];
	/** The pane of the selected entity. Returning the same pane keeps its scroll and focus. */
	detailPane(key: string): SplitPane;
	/** Names the pane in the title once it shows alone. */
	detailTitle?(key: string): string;
	/** Keys and footer buttons for the current state, left to right, before Close or Back. */
	actions(state: SplitViewState): readonly SplitViewAction[];
	/** A pending action or its outcome, shown above the pane. */
	notice?(): SplitViewNotice | undefined;
	/** The rail moved to another entity. */
	onSelect?(key: string): void;
	/** Cancel with nothing left to back out of. */
	onClose(): void;
	/** Guard non-cancel keyboard/wheel/pointer actions during disconnects or moves. */
	allowAction?(): boolean;
	/** Guard cancel/back actions when the view is already closed. */
	allowCancel?(): boolean;
	/** `Back` for a view opened from another. The default is `Close`. */
	readonly closeLabel?: string;
}

export interface SplitViewOptions {
	readonly model: SplitViewModel;
	readonly requestRender: () => void;
	/** Columns from which the rail and the pane show side by side. The default is 100. */
	readonly wideMinWidth?: number;
	/** The rail's columns in the wide layout. The default is 34. */
	readonly railWidth?: number;
	/**
	 * How far from a rail row's start its badge may sit while the rail shows alone, so that a short label and its
	 * badge stay together on a long row. The default is 48; a rail of long labels asks for more.
	 */
	readonly narrowBadgeSpan?: number;
	/** The entity selected first. The default is the first the rail lists. */
	readonly initialKey?: string;
}

/**
 * A master-detail view: a rail of entities and the pane of the selected one. At `wideMinWidth`
 * columns both show, divided; below it the rail shows alone and confirm opens the pane, which
 * cancel leaves; a tiny terminal gets the same two steps without a border.
 */
export class SplitViewController implements Focusable {
	private readonly model: SplitViewModel;
	private readonly requestRender: () => void;
	private readonly wideMinWidth: number;
	private readonly railWidth: number;
	private readonly narrowBadgeSpan: number;
	private readonly railWindow = new ListWindow();

	private selectedKey = "";
	/** The entity asked for, until the rail lists it. */
	private awaitedKey: string | undefined;
	private focus: SplitFocus = "rail";
	private hasFocus = true;
	private layout: SplitLayoutMode = "wide";
	private pane: SplitPane | undefined;

	private lastRailWidth = DEFAULT_RAIL_WIDTH;
	private lastDividerX = 0;
	private lastRailTopRow = 1;
	private lastRailRows: DisplayRow[] = [];
	private lastRailPageSize = 1;

	constructor(options: SplitViewOptions) {
		this.model = options.model;
		this.requestRender = options.requestRender;
		this.wideMinWidth = options.wideMinWidth ?? DEFAULT_WIDE_MIN_WIDTH;
		this.railWidth = options.railWidth ?? DEFAULT_RAIL_WIDTH;
		this.narrowBadgeSpan = options.narrowBadgeSpan ?? DEFAULT_NARROW_BADGE_SPAN;
		this.awaitedKey = options.initialKey;
		this.lastRailWidth = this.railWidth;
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.pane) this.pane.focused = this.hasFocus && this.focus === "detail";
	}

	getState(): SplitViewState {
		return { layout: this.layout, focus: this.focus, selectedKey: this.selectedKey };
	}

	/**
	 * Select an entity, and optionally move focus. An entity the rail does not list yet, such as one
	 * being created, is selected when the rail lists it, unless another selection is made first.
	 */
	select(key: string, focus?: SplitFocus): void {
		this.awaitedKey = key;
		this.reconcileSelection(this.model.railRows(this.lastRailWidth));
		if (focus === "rail") this.focusRail();
		else if (focus === "detail") this.enterDetail(1);
	}

	/** Select `key` and move focus to the detail pane without resetting its inner focus position. */
	focusDetail(key: string): void {
		this.awaitedKey = key;
		this.reconcileSelection(this.model.railRows(this.lastRailWidth));
		const pane = this.syncPane();
		if (!pane) return;
		this.focus = "detail";
		pane.focused = this.hasFocus;
	}

	invalidate(): void {
		this.pane?.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			if (this.model.allowCancel?.() === false) return;
			this.backOrClose();
			return;
		}
		if (this.model.allowAction?.() === false) return;
		const keys = this.reconcileSelection(this.model.railRows(this.lastRailWidth));
		const pane = this.syncPane();
		const typing = this.focus === "detail" && pane?.capturesText?.() === true;

		const next = kb.matches(data, "tui.focus.next");
		if (next || kb.matches(data, "tui.focus.previous")) {
			const direction: FocusDirection = next ? 1 : -1;
			if (this.focus === "rail") this.enterDetail(direction);
			else if (!pane?.moveFocus(direction)) this.focusRail();
			this.requestRender();
			return;
		}

		for (const action of this.model.actions(this.getState())) {
			if (!kb.matches(data, action.keybinding)) continue;
			if (action.scope === "rail" && this.focus !== "rail") continue;
			if (typing && !action.whileTyping) continue;
			action.run();
			this.requestRender();
			return;
		}

		if (this.focus === "rail") {
			if (kb.matches(data, "tui.select.up")) this.moveRail(keys, -1);
			else if (kb.matches(data, "tui.select.down")) this.moveRail(keys, 1);
			else if (kb.matches(data, "tui.select.pageUp")) this.moveRail(keys, -Math.max(1, this.lastRailPageSize - 2));
			else if (kb.matches(data, "tui.select.pageDown")) this.moveRail(keys, Math.max(1, this.lastRailPageSize - 2));
			else if (kb.matches(data, "tui.select.right") || kb.matches(data, "tui.select.confirm")) this.enterDetail(1);
			else return;
			this.requestRender();
			return;
		}

		if (!typing && kb.matches(data, "tui.select.left")) this.focusRail();
		else pane?.handleInput(data);
		this.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.model.allowAction?.() === false) return false;
		const overRail = this.layout === "wide" ? event.x <= this.lastDividerX : this.focus === "rail";
		if (overRail) this.wheelRail(event.direction, event.y - this.lastRailTopRow);
		else this.syncPane()?.handleWheel(event);
		this.requestRender();
		return true;
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.floor(height));
		const prelimTiny = tiny || safeWidth < 12 || safeHeight < 5;
		const prelimLayout: SplitLayoutMode = prelimTiny ? "tiny" : safeWidth >= this.wideMinWidth ? "wide" : "narrow";
		const prelimContentWidth = prelimTiny ? safeWidth : Math.max(1, safeWidth - 4);
		const prelimRailWidth =
			prelimLayout === "wide" ? Math.min(this.railWidth, Math.max(1, prelimContentWidth - 4)) : prelimContentWidth;
		this.layout = prelimLayout;
		this.lastRailWidth = prelimRailWidth;

		const prelimRailRows = this.model.railRows(prelimRailWidth);
		this.reconcileSelection(prelimRailRows);
		let pane = this.syncPane();
		const prelimFooter = this.renderFooter(prelimContentWidth, prelimTiny);

		const isTiny = tiny || safeWidth < 12 || safeHeight < 4 + prelimFooter.lines.length;
		this.layout = isTiny ? "tiny" : safeWidth >= this.wideMinWidth ? "wide" : "narrow";
		const wide = this.layout === "wide";
		const contentWidth = isTiny ? safeWidth : Math.max(1, safeWidth - 4);
		const railWidth = wide ? Math.min(this.railWidth, Math.max(1, contentWidth - 4)) : contentWidth;
		this.lastRailWidth = railWidth;

		const railRows = railWidth === prelimRailWidth ? prelimRailRows : this.model.railRows(railWidth);
		if (railRows !== prelimRailRows) {
			this.reconcileSelection(railRows);
			pane = this.syncPane();
		}
		const footerFrame =
			contentWidth === prelimContentWidth && isTiny === prelimTiny && this.layout === prelimLayout
				? prelimFooter
				: this.renderFooter(contentWidth, isTiny);
		const bodyHeight = Math.max(1, safeHeight - (isTiny ? 1 : 3) - footerFrame.lines.length);
		const badge = this.model.badge();

		if (wide) {
			const detailWidth = Math.max(1, contentWidth - railWidth - 3);
			this.lastDividerX = 2 + railWidth + 1;
			this.lastRailTopRow = 1;
			const railFrame = this.renderRail(railRows, railWidth, bodyHeight, this.focus === "rail");
			const detailFrame = this.renderDetail(pane, detailWidth, bodyHeight);
			return wrapBorderedFrame({
				width: safeWidth,
				height: safeHeight,
				tiny: false,
				title: this.model.title(),
				rightLabel: badge.text,
				rightTone: badge.tone,
				dividerColumn: this.lastDividerX,
				bodyFrame: joinSideBySideFrames(
					railFrame,
					railWidth,
					` ${theme.fg("borderMuted", "│")} `,
					detailFrame,
					detailWidth,
				),
				footerFrame,
			});
		}

		if (this.focus === "rail") {
			// Keep at least three rail rows under a notice, however short the terminal.
			const notice = this.noticeRows(contentWidth).slice(0, Math.max(0, bodyHeight - 3));
			this.lastRailTopRow = 1 + notice.length;
			const railFrame = this.renderRail(
				railRows,
				contentWidth,
				Math.max(1, bodyHeight - notice.length),
				true,
				this.narrowBadgeSpan,
			);
			return wrapBorderedFrame({
				width: safeWidth,
				height: safeHeight,
				tiny: isTiny,
				title: this.model.title(),
				rightLabel: badge.text,
				rightTone: badge.tone,
				bodyFrame:
					notice.length > 0
						? concatRenderFrames([renderStaticRowsFrame(notice, contentWidth), railFrame])
						: railFrame,
				footerFrame,
			});
		}

		const detailTitle = this.selectedKey ? this.model.detailTitle?.(this.selectedKey) : undefined;
		return wrapBorderedFrame({
			width: safeWidth,
			height: safeHeight,
			tiny: isTiny,
			title: detailTitle ? `${this.model.title()} › ${detailTitle}` : this.model.title(),
			rightLabel: "← Back",
			rightTone: "muted",
			bodyFrame: this.renderDetail(pane, contentWidth, bodyHeight),
			footerFrame,
		});
	}

	/**
	 * The selectable rail keys, after selecting the awaited entity if the rail now lists it, or else
	 * moving the selection off an entity the rail no longer lists.
	 */
	private reconcileSelection(rows: readonly DisplayRow[]): string[] {
		const keys: string[] = [];
		for (const row of rows) if (row.key !== undefined) keys.push(row.key);
		let next = this.selectedKey;
		if (this.awaitedKey !== undefined && keys.includes(this.awaitedKey)) {
			next = this.awaitedKey;
			this.awaitedKey = undefined;
		} else if (!keys.includes(next)) {
			next = keys[0] ?? "";
		}
		if (next !== this.selectedKey) {
			this.selectedKey = next;
			if (next) this.model.onSelect?.(next);
		}
		return keys;
	}

	/** The selected entity's pane, holding focus only while the detail side does. */
	private syncPane(): SplitPane | undefined {
		const pane = this.selectedKey ? this.model.detailPane(this.selectedKey) : undefined;
		if (this.pane && this.pane !== pane) this.pane.focused = false;
		this.pane = pane;
		if (pane) pane.focused = this.hasFocus && this.focus === "detail";
		return pane;
	}

	private focusRail(): void {
		this.focus = "rail";
		if (this.pane) this.pane.focused = false;
	}

	private enterDetail(direction: FocusDirection): void {
		const pane = this.syncPane();
		if (!pane) return;
		this.focus = "detail";
		pane.focused = this.hasFocus;
		pane.enterFocus(direction);
	}

	private backOrClose(): void {
		if (this.layout !== "wide" && this.focus === "detail") {
			this.focusRail();
			this.requestRender();
			return;
		}
		this.model.onClose();
	}

	private moveRail(keys: readonly string[], delta: number): void {
		if (keys.length === 0) return;
		const index = keys.indexOf(this.selectedKey);
		const next = Math.max(0, Math.min(keys.length - 1, (index < 0 ? 0 : index) + delta));
		this.select(keys[next]!);
		if (delta >= 0) return;
		// Moving up, show the heading over the entity reached without pulling a leading blank spacer to row 0.
		let top = this.lastRailRows.findIndex((row) => row.key === this.selectedKey);
		while (top > 0 && this.lastRailRows[top - 1]!.key === undefined && this.lastRailRows[top - 1]!.text !== "") {
			top--;
		}
		if (top >= 0 && top < this.railWindow.scrollTop) this.railWindow.scrollTop = top;
	}

	private wheelRail(direction: -1 | 1, hoveredLocalRow: number): void {
		const keys = this.lastRailRows.flatMap((row) => (row.key === undefined ? [] : [row.key]));
		const keyToIndex = new Map(keys.map((key, index) => [key, index] as const));
		const result = this.railWindow.wheelRows(
			this.lastRailRows,
			this.lastRailPageSize,
			keyToIndex.get(this.selectedKey) ?? 0,
			direction,
			hoveredLocalRow,
			(row) => (row.key === undefined ? undefined : keyToIndex.get(row.key)),
		);
		if (!result.handled) this.moveRail(keys, direction);
		else if (result.changed && keys[result.selectedIndex] !== undefined) this.select(keys[result.selectedIndex]!);
	}

	private renderRail(
		rows: readonly DisplayRow[],
		width: number,
		height: number,
		active: boolean,
		maxBadgeSpan?: number,
	): RenderFrame {
		const actionAllowed = this.model.allowAction?.() !== false;
		// A press selects, and below the wide width it opens the pane as confirm does.
		const pressable = rows.map((row): DisplayRow => {
			const key = row.key;
			if (key === undefined) return row;
			return {
				...row,
				onPress: () => {
					if (this.model.allowAction?.() === false) return;
					this.select(key);
					if (this.layout === "wide") this.focusRail();
					else this.enterDetail(1);
					row.onPress?.();
				},
			};
		});
		this.lastRailRows = pressable;
		this.lastRailPageSize = height;
		const frame = renderRowListFrame({
			rows: pressable,
			width,
			height,
			window: this.railWindow,
			selectedKey: this.selectedKey,
			activePane: active,
			manualScroll: false,
			...(maxBadgeSpan === undefined ? {} : { maxBadgeSpan }),
			onRowPress: (row) => {
				if (this.model.allowAction?.() === false) return;
				row.onPress?.();
				this.requestRender();
			},
		});
		return actionAllowed ? frame : createRenderFrame(frame.lines, frame.images);
	}

	private noticeRows(width: number): DisplayRow[] {
		const notice = this.model.notice?.();
		if (notice?.pending) {
			return expandWrappedRows(
				[{ text: `${currentSpinnerFrame()} ${notice.pending}`, tone: "accent", wrap: true }, { text: "" }],
				width,
			);
		}
		if (notice?.text) {
			return expandWrappedRows(
				[{ text: notice.text, tone: notice.tone ?? "success", wrap: true }, { text: "" }],
				width,
			);
		}
		return [];
	}

	private renderDetail(pane: SplitPane | undefined, width: number, height: number): RenderFrame {
		const actionAllowed = this.model.allowAction?.() !== false;
		const notice = this.noticeRows(width).slice(0, Math.max(0, height - 3));
		const rawPaneFrame = pane ? pane.render(width, Math.max(1, height - notice.length)) : undefined;
		const paneFrame = rawPaneFrame
			? actionAllowed
				? this.focusDetailOnPress(rawPaneFrame)
				: createRenderFrame(rawPaneFrame.lines, rawPaneFrame.images)
			: undefined;
		const frames: RenderFrame[] = [];
		if (notice.length > 0) frames.push(renderStaticRowsFrame(notice, width));
		if (paneFrame) frames.push(paneFrame);
		return frames.length === 1 ? frames[0]! : concatRenderFrames(frames);
	}

	/** A press in the pane gives it focus, as a press on the rail gives the rail focus, and enforces allowAction. */
	private focusDetailOnPress(frame: RenderFrame): RenderFrame {
		const buttons = getInlineButtons(frame);
		if (buttons.length === 0) return frame;
		return withInlineButtons(
			frame,
			buttons.map((button) => ({
				...button,
				onPress: () => {
					if (this.model.allowAction?.() === false) return;
					this.focus = "detail";
					if (this.pane) this.pane.focused = this.hasFocus;
					button.onPress();
				},
				...(button.onHover
					? {
							onHover: () => {
								if (this.model.allowAction?.() === false) return;
								button.onHover?.();
							},
						}
					: {}),
			})),
		);
	}

	private renderFooter(width: number, tiny: boolean): RenderFrame {
		const actionAllowed = this.model.allowAction?.() !== false;
		const cancelAllowed = this.model.allowCancel?.() !== false;
		const actions = this.model.actions(this.getState());
		const items: InlineRowItem[] = [];
		for (const action of actions) {
			if (action.hidden) continue;
			items.push(
				makeFooterButton(
					primaryKeyText(action.keybinding, { capitalize: true }),
					action.label,
					actionAllowed
						? () => {
								if (this.model.allowAction?.() === false) return;
								action.run();
								this.requestRender();
							}
						: undefined,
				),
			);
		}
		const alone = this.layout !== "wide";
		// Below the wide width confirm opens the pane unless the screen gave the key another use.
		if (alone && this.focus === "rail" && !actions.some((action) => action.keybinding === "tui.select.confirm")) {
			items.unshift(
				makeFooterButton(
					primaryKeyText("tui.select.confirm", { capitalize: true }),
					"Open",
					actionAllowed
						? () => {
								if (this.model.allowAction?.() === false) return;
								this.enterDetail(1);
								this.requestRender();
							}
						: undefined,
				),
			);
		}
		const closeItem = makeFooterButton(
			primaryKeyText("tui.select.cancel", { capitalize: true }),
			alone && this.focus === "detail" ? "Back" : (this.model.closeLabel ?? "Close"),
			cancelAllowed
				? () => {
						if (this.model.allowCancel?.() === false) return;
						this.backOrClose();
					}
				: undefined,
		);
		return renderFooterFrame(items, closeItem, width, tiny);
	}
}

// ============================================================================
// Row-list pane
// ============================================================================

export interface RowListPaneOptions {
	/** Rows for `width`. A row with a `key` can be selected, and its `onPress` runs on confirm or a press. */
	readonly rows: (width: number, selectedKey: string) => readonly DisplayRow[];
	readonly requestRender: () => void;
	/** How far right a badge may sit from its label on a wide pane. */
	readonly maxBadgeSpan?: number;
}

/**
 * A scrolling list of rows, some of them selectable. Selection follows the arrow keys, a press and,
 * while the pane has focus, the pointer; a list with nothing to select scrolls instead.
 */
export class RowListPane implements SplitPane {
	focused = false;
	private readonly options: RowListPaneOptions;
	private readonly window = new ListWindow();
	private selectedKey = "";
	private manualScroll = false;
	private lastWidth = 80;
	private lastRows: DisplayRow[] = [];
	private lastPageSize = 1;

	constructor(options: RowListPaneOptions) {
		this.options = options;
	}

	getSelectedKey(): string {
		return this.selectedKey;
	}

	setSelectedKey(key: string): void {
		this.selectedKey = key;
		this.manualScroll = false;
	}

	/** Show the top again, for rows about another subject. */
	resetScroll(): void {
		this.window.reset();
		this.manualScroll = false;
	}

	/** The selected row in the frame `render` last returned, for a host that scrolls the pane. */
	getFocusRow(): number | undefined {
		const index = this.lastRows.findIndex((row) => row.key !== undefined && row.key === this.selectedKey);
		return index === -1 ? undefined : index;
	}

	invalidate(): void {}

	render(width: number, height?: number): RenderFrame {
		this.lastWidth = width;
		let rows = this.expandedRows(width);
		const keys = rows.flatMap((row) => (row.key === undefined ? [] : [row.key]));
		if (!keys.includes(this.selectedKey)) {
			const first = keys[0] ?? "";
			// Rows can depend on the selection, so a changed selection builds them again.
			if (first !== this.selectedKey) {
				this.selectedKey = first;
				rows = this.expandedRows(width);
			}
		}
		this.lastRows = rows;
		const rowsHeight = height ?? rows.length;
		this.lastPageSize = Math.max(1, rowsHeight);
		return renderRowListFrame({
			rows,
			width,
			height: rowsHeight,
			window: this.window,
			// A pane of its own keeps its mark without focus, as the rail does. Among other sections a
			// second mark would compete with the section that has focus.
			selectedKey: this.focused || height !== undefined ? this.selectedKey : "",
			activePane: this.focused,
			manualScroll: height === undefined || this.manualScroll,
			...(this.options.maxBadgeSpan === undefined ? {} : { maxBadgeSpan: this.options.maxBadgeSpan }),
			onRowPress: (row) => {
				if (row.key !== undefined) this.setSelectedKey(row.key);
				row.onPress?.();
				this.options.requestRender();
			},
			onRowHover: (row) => {
				if (row.key === undefined || row.key === this.selectedKey) return;
				this.selectedKey = row.key;
				this.options.requestRender();
			},
		});
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) this.moveSelection(-1);
		else if (kb.matches(data, "tui.select.down")) this.moveSelection(1);
		else if (kb.matches(data, "tui.select.pageUp")) this.scroll(-this.lastPageSize);
		else if (kb.matches(data, "tui.select.pageDown")) this.scroll(this.lastPageSize);
		else if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.toggle")) {
			const selectable = this.selectableRows();
			(selectable.find((row) => row.key === this.selectedKey) ?? selectable[0])?.onPress?.();
		} else return;
		this.options.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.scroll(event.direction * WHEEL_ROWS);
		return true;
	}

	moveFocus(direction: FocusDirection): boolean {
		const selectable = this.selectableRows();
		const index = selectable.findIndex((row) => row.key === this.selectedKey);
		const target = selectable[index === -1 ? (direction === 1 ? 0 : selectable.length - 1) : index + direction];
		if (!target?.key) return false;
		this.setSelectedKey(target.key);
		return true;
	}

	enterFocus(direction: FocusDirection): boolean {
		const selectable = this.selectableRows();
		const target = direction === 1 ? selectable[0] : selectable[selectable.length - 1];
		if (!target?.key) return false;
		this.setSelectedKey(target.key);
		return true;
	}

	private expandedRows(width: number): DisplayRow[] {
		return expandWrappedRows(this.options.rows(width, this.selectedKey), width, this.options.maxBadgeSpan);
	}

	private selectableRows(): DisplayRow[] {
		return this.options.rows(this.lastWidth, this.selectedKey).filter((row) => row.key !== undefined);
	}

	private moveSelection(delta: -1 | 1): void {
		const selectable = this.selectableRows();
		const index = selectable.findIndex((row) => row.key === this.selectedKey);
		const next = Math.max(0, Math.min(selectable.length - 1, (index < 0 ? 0 : index) + delta));
		const target = selectable[next];
		// Past either end, and with nothing to select, the keys reveal the rows around the selection.
		if (!target?.key || (index !== -1 && next === index)) {
			this.scroll(delta * WHEEL_ROWS);
			return;
		}
		this.setSelectedKey(target.key);
	}

	private scroll(delta: number): void {
		const maxStart = Math.max(0, this.lastRows.length - this.lastPageSize);
		if (maxStart <= 0) return;
		this.window.scrollTop = Math.max(0, Math.min(maxStart, this.window.scrollTop + delta));
		this.manualScroll = true;
	}
}

// ============================================================================
// Frame pane
// ============================================================================

export interface FramePaneSection {
	readonly component: Component;
	/** Whether focus can stop on it. The default is whether the component handles input. */
	readonly focusable?: boolean;
	/** While it has focus, typed characters and arrows are its own, as in a form. */
	readonly takesText?: boolean;
	/** The row of its focus in its own frame, which the pane keeps in view. The default is the text cursor's row. */
	readonly focusRow?: () => number | undefined;
}

export interface FramePaneOptions {
	readonly sections?: readonly FramePaneSection[];
	readonly requestRender: () => void;
}

/** Rows that take no input, as a section of a `FramePane`. */
export class StaticRows implements Component {
	private readonly rows: (width: number) => readonly DisplayRow[];

	constructor(rows: readonly DisplayRow[] | ((width: number) => readonly DisplayRow[])) {
		this.rows = typeof rows === "function" ? rows : () => rows;
	}

	invalidate(): void {}

	render(width: number): RenderFrame {
		return renderStaticRowsFrame(expandWrappedRows(this.rows(width), width), width);
	}
}

/**
 * Stacks the frames of existing components and scrolls them as one. Focus moves through the
 * sections that take input, by the focus keys and by the arrows, and the pane keeps the focused
 * row in view. With nothing to focus, the arrows scroll.
 */
export class FramePane implements SplitPane {
	private readonly group = new FocusGroup([], { wrap: false });
	private readonly window = new ListWindow();
	private readonly requestRender: () => void;
	private sections: readonly FramePaneSection[] = [];
	private manualScroll = false;
	private lastTotalRows = 0;
	private lastPageSize = 1;

	constructor(options: FramePaneOptions) {
		this.requestRender = options.requestRender;
		if (options.sections) this.setSections(options.sections);
	}

	get focused(): boolean {
		return this.group.focused;
	}

	set focused(focused: boolean) {
		this.group.focused = focused;
	}

	/** Replace the content. Focus stays on a component that is still present. */
	setSections(sections: readonly FramePaneSection[]): void {
		this.sections = sections;
		this.group.setChildren(sections.map((section) => section.component));
		for (const section of sections) this.group.setChildFocusable(section.component, section.focusable !== false);
	}

	/** Move focus to the component of a section. */
	focusSection(component: Component): boolean {
		this.manualScroll = false;
		return this.group.focus(component);
	}

	/** Show the top again, for content about another subject. */
	resetScroll(): void {
		this.window.reset();
		this.manualScroll = false;
	}

	capturesText(): boolean {
		const active = this.group.getFocusedChild();
		return this.sections.some((section) => section.component === active && section.takesText === true);
	}

	invalidate(): void {
		for (const section of this.sections) section.component.invalidate();
	}

	render(width: number, height?: number): RenderFrame {
		const active = this.group.getFocusedChild();
		const frames: RenderFrame[] = [];
		let focusRow = -1;
		let offset = 0;
		for (const section of this.sections) {
			const { component } = section;
			const frame = component.render(width);
			if (component === active) {
				const cursorRow = frame.lines.findIndex((line) => line.includes(CURSOR_MARKER));
				focusRow = offset + Math.max(0, section.focusRow?.() ?? cursorRow);
			}
			const takesFocus = section.focusable !== false && typeof component.handleInput === "function";
			frames.push(takesFocus ? this.focusSectionOnPress(frame, component) : frame);
			offset += frame.lines.length;
		}
		const full = concatRenderFrames(frames);
		if (height === undefined) return full;

		const total = full.lines.length;
		const visible = Math.max(1, height);
		this.lastTotalRows = total;
		this.lastPageSize = visible;
		const follow = this.focused && !this.manualScroll && focusRow >= 0;
		if (follow) {
			// Prefer the top, which holds the pane's heading, then room under the focused row.
			if (focusRow + FOCUS_LOOKAHEAD < visible) this.window.scrollTop = 0;
			else this.window.fit(total, visible, Math.min(total - 1, focusRow + FOCUS_LOOKAHEAD));
		}
		const range = this.window.fit(total, visible, follow ? focusRow : -1);
		return range.start === 0 && range.end === total ? full : sliceRenderFrame(full, range.start, range.end);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const active = this.group.getFocusedChild();
		const up = kb.matches(data, "tui.select.up");
		const vertical = up || kb.matches(data, "tui.select.down");
		const direction: FocusDirection = up ? -1 : 1;
		if (kb.matches(data, "tui.select.pageUp")) {
			this.scroll(-this.lastPageSize);
		} else if (kb.matches(data, "tui.select.pageDown")) {
			this.scroll(this.lastPageSize);
		} else if (!active) {
			if (vertical) this.scroll(direction);
		} else if (vertical && isFocusScope(active)) {
			// One order for rows and form fields alike. Past either end the keys reveal the rest.
			if (this.group.moveFocus(direction)) this.manualScroll = false;
			else this.scroll(direction * WHEEL_ROWS);
		} else {
			this.manualScroll = false;
			this.group.handleInput(data);
		}
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.scroll(event.direction * WHEEL_ROWS);
		return true;
	}

	moveFocus(direction: FocusDirection): boolean {
		this.manualScroll = false;
		return this.group.moveFocus(direction);
	}

	enterFocus(direction: FocusDirection): boolean {
		this.manualScroll = false;
		return this.group.enterFocus(direction);
	}

	private focusSectionOnPress(frame: RenderFrame, component: Component): RenderFrame {
		const buttons = getInlineButtons(frame);
		if (buttons.length === 0) return frame;
		return withInlineButtons(
			frame,
			buttons.map((button) => ({
				...button,
				onPress: () => {
					this.focusSection(component);
					button.onPress();
					this.requestRender();
				},
			})),
		);
	}

	private scroll(delta: number): void {
		const maxStart = Math.max(0, this.lastTotalRows - this.lastPageSize);
		if (maxStart <= 0) return;
		this.window.scrollTop = Math.max(0, Math.min(maxStart, this.window.scrollTop + delta));
		this.manualScroll = true;
	}
}
