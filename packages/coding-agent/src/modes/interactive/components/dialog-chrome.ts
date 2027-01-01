import {
	ActionBar,
	type ActionItem,
	buildInlineRow,
	concatRenderFrames,
	createRenderFrame,
	getInlineButtons,
	getKeybindings,
	type InlineButton,
	type InlineRowItem,
	ListWindow,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	type MouseWheelEvent,
	mapRenderFrameLines,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	type SelectList,
	sanitizeText,
	sliceRenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
	wrapInlineRows,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { formatBracketButton } from "../../../core/theme/buttons.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { TUI_SEMANTIC_THEME } from "../ui-node/semantic-theme.ts";
import { keyBracketButton, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";

const BIDI_OVERRIDE_CHARACTERS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type NoticeTone = "success" | "warning" | "error";
export type RowTone = "text" | "muted" | "dim" | "accent" | "success" | "warning" | "error";

export interface DisplayRow {
	key?: string;
	text: string;
	badge?: string;
	badgeTone?: RowTone;
	wrap?: boolean;
	tone?: RowTone;
	onPress?: () => void;
}

export interface ConfirmDialogSpec {
	title: string;
	tone: RowTone;
	bodyRows: DisplayRow[];
	actions: ActionItem[];
	onConfirm: () => void;
}

/** Wall-clock spinner frame per `animation-clock.ts` (never counts ticks). */
export function currentSpinnerFrame(): string {
	return LOADER_FRAMES[Math.floor(performance.now() / LOADER_INTERVAL_MS) % LOADER_FRAMES.length]!;
}

/** Strip terminal escape sequences (CSI/OSC/DCS/APC), control chars, and BiDi overrides/marks. */
export function sanitizeTerminalText(text: string): string {
	return sanitizeText(text).replace(BIDI_OVERRIDE_CHARACTERS, "").replace(/\r?\n/g, " ");
}

export function padToWidth(styled: string, width: number): string {
	const currentWidth = visibleWidth(styled);
	if (currentWidth <= width) {
		return currentWidth === width ? styled : `${styled}${" ".repeat(width - currentWidth)}`;
	}
	const fitted = truncateToWidth(styled, width, "");
	const gap = Math.max(0, width - visibleWidth(fitted));
	return gap === 0 ? fitted : `${fitted}${" ".repeat(gap)}`;
}

export function makeFooterButton(key: string, label: string, onPress: () => void): InlineRowItem {
	const text = key ? keyBracketButton(key, label) : formatBracketButton(theme, label);
	return {
		text,
		hoverStyle: pillHoverStyle,
		onPress,
	};
}

/**
 * Render a multi-button footer row (1 row when `singleRow` is true, up to 2 wrapped
 * rows otherwise) while guaranteeing `closeItem` (`Close` / `Back` / `Cancel` / `Overview`)
 * is promoted first whenever `normalOrder` would clip or drop it.
 */
export function renderFooterFrame(
	actionItems: readonly InlineRowItem[],
	closeItem: InlineRowItem,
	width: number,
	singleRow: boolean,
	prefix?: string,
): RenderFrame {
	const normalOrder = [...actionItems, closeItem];
	const rowOptions = prefix === undefined ? undefined : { prefix };
	if (singleRow) {
		const prefixCols = prefix ? visibleWidth(prefix) : 0;
		const totalCols =
			prefixCols + normalOrder.reduce((sum, item, idx) => sum + (idx > 0 ? 2 : 0) + visibleWidth(item.text), 0);
		return totalCols <= width
			? buildInlineRow(normalOrder, width, rowOptions)
			: buildInlineRow([closeItem, ...actionItems], width, rowOptions);
	}
	const wrapped = wrapInlineRows(normalOrder, width, rowOptions);
	if (wrapped.lines.length <= 2) return wrapped;
	return sliceRenderFrame(wrapInlineRows([closeItem, ...actionItems], width, rowOptions), 0, 2);
}

export function expandWrappedRows(rows: readonly DisplayRow[], width: number): DisplayRow[] {
	const wrapWidth = Math.max(1, width - 2);
	const expanded: DisplayRow[] = [];
	for (const row of rows) {
		if (!row.wrap) {
			expanded.push(row);
			continue;
		}
		const safeText = sanitizeTerminalText(row.text);
		const wrapped = wrapTextWithAnsi(safeText, wrapWidth);
		for (let index = 0; index < wrapped.length; index++) {
			expanded.push({
				...row,
				...(index === 0 ? {} : { key: undefined, onPress: undefined, badge: undefined }),
				text: wrapped[index]!,
			});
		}
	}
	return expanded;
}

export function renderDisplayRow(
	row: DisplayRow,
	width: number,
	selected: boolean,
	activePane: boolean,
	maxBadgeSpan?: number,
): string {
	if (width <= 0) return "";
	if (row.text === "" && !row.badge) return "";
	const marker = width < 4 ? "" : row.key ? (selected ? (activePane ? "› " : "▸ ") : "  ") : "  ";
	const safeText = sanitizeTerminalText(row.text);
	const color: RowTone = selected && !activePane ? "accent" : (row.tone ?? "text");
	let content: string;
	if (row.badge && width >= 18) {
		const span = maxBadgeSpan !== undefined ? Math.min(width, maxBadgeSpan) : width;
		const safeBadge = sanitizeTerminalText(row.badge);
		const maxBadgeCols = Math.max(4, Math.floor(span * 0.42));
		const fittedBadge = sanitizeText(truncateToWidth(safeBadge, maxBadgeCols, "…"));
		const badgeWidth = visibleWidth(fittedBadge);
		const maxLeft = Math.max(1, span - badgeWidth - 1);
		const leftFitted = sanitizeText(truncateToWidth(`${marker}${safeText}`, maxLeft, "…"));
		const gap = Math.max(1, span - visibleWidth(leftFitted) - badgeWidth);
		const leftStyled = theme.fg(color, leftFitted);
		const badgeStyled = theme.fg(row.badgeTone ?? "muted", fittedBadge);
		content = `${leftStyled}${" ".repeat(gap)}${badgeStyled}`;
	} else {
		const fitted = sanitizeText(truncateToWidth(`${marker}${safeText}`, width, width > 1 ? "…" : ""));
		content = theme.fg(color, fitted);
	}
	if (selected && activePane) {
		return theme.bg("selectedBg", padToWidth(content, width));
	}
	return visibleWidth(content) <= width ? content : truncateToWidth(content, width, "");
}

/** Render a non-interactive static list of `DisplayRow`s without allocating a `ListWindow`. */
export function renderStaticRowsFrame(rows: readonly DisplayRow[], width: number): RenderFrame {
	return createRenderFrame(rows.map((row) => renderDisplayRow(row, width, false, false)));
}

/**
 * Render a scrollable list of `DisplayRow`s using `ListWindow`, attaching full-width
 * clickable `InlineButton`s for interactive rows. `onHover` is only attached when
 * `activePane` is true so inactive panes display declarative `hoverStyle` highlights
 * via `alt-screen-pointer` without stealing focus on passive hover.
 */
export function renderRowListFrame(options: {
	rows: readonly DisplayRow[];
	width: number;
	height: number;
	window: ListWindow;
	selectedKey: string;
	activePane: boolean;
	manualScroll: boolean;
	maxBadgeSpan?: number;
	onRowPress: (row: DisplayRow) => void;
	onRowHover?: (row: DisplayRow) => void;
}): RenderFrame {
	const { rows, width, height, window, selectedKey, activePane, manualScroll, maxBadgeSpan, onRowPress, onRowHover } =
		options;
	if (height <= 0 || width <= 0) return createRenderFrame([]);
	const selectedIdx = rows.findIndex((row) => row.key !== undefined && row.key === selectedKey);
	const range = window.fit(rows.length, height, manualScroll ? -1 : selectedIdx);

	const lines: string[] = [];
	const buttons: InlineButton[] = [];
	for (let i = 0; i < height; i++) {
		const row = rows[range.start + i];
		if (!row) {
			lines.push("");
			continue;
		}
		const isSelected = row.key !== undefined && row.key === selectedKey;
		lines.push(renderDisplayRow(row, width, isSelected, activePane, maxBadgeSpan));
		if (row.onPress) {
			buttons.push({
				x: 0,
				y: i,
				width,
				hoverStyle: isSelected && activePane ? (text) => text : (text) => theme.bg("selectedBg", text),
				onPress: () => onRowPress(row),
				...(activePane && onRowHover ? { onHover: () => onRowHover(row) } : {}),
			});
		}
	}
	const frame = createRenderFrame(lines);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

/**
 * Frame a body `RenderFrame` and footer `RenderFrame` inside a rounded border (or
 * borderless compact chrome in tiny mode) using `prefixRenderFrame`, `concatRenderFrames`,
 * and `sliceRenderFrame` so every `InlineButton` and `ImagePlacement` translates and clips
 * automatically without manual coordinate math, and no line ever exceeds `width` or `height`.
 */
export function wrapBorderedFrame(options: {
	width: number;
	height: number;
	tiny: boolean;
	title: string;
	rightLabel: string;
	rightTone: RowTone;
	dividerColumn?: number;
	bodyFrame: RenderFrame;
	footerFrame: RenderFrame;
}): RenderFrame {
	const safeWidth = Math.max(1, Math.floor(options.width));
	const safeHeight = Math.max(1, Math.floor(options.height));
	const { tiny, title, rightLabel, rightTone, dividerColumn, bodyFrame, footerFrame } = options;
	const safeTitle = sanitizeTerminalText(title);
	const safeRight = sanitizeTerminalText(rightLabel);

	if (tiny || safeWidth < 12 || safeHeight < 5) {
		const maxRight = safeWidth >= 16 ? Math.max(0, Math.floor(safeWidth * 0.45)) : 0;
		const fittedRight = safeRight && maxRight > 0 ? sanitizeText(truncateToWidth(safeRight, maxRight, "…")) : "";
		const maxTitle = Math.max(1, safeWidth - (fittedRight ? visibleWidth(fittedRight) + 1 : 0));
		const fittedTitle = sanitizeText(truncateToWidth(safeTitle, maxTitle, safeWidth > 1 ? "…" : ""));
		const rawHeader = fittedRight
			? `${theme.bold(theme.fg("accent", fittedTitle))} ${theme.fg(rightTone, fittedRight)}`
			: theme.bold(theme.fg("accent", fittedTitle));
		const headerFrame = createRenderFrame([truncateToWidth(rawHeader, safeWidth, "")]);
		if (safeHeight === 1) return headerFrame;

		const clampedFooter = mapRenderFrameLines(
			sliceRenderFrame(footerFrame, 0, Math.min(footerFrame.lines.length, safeHeight - 1)),
			(line) => truncateToWidth(line, safeWidth, ""),
		);
		const bodyHeight = Math.max(0, safeHeight - 1 - clampedFooter.lines.length);
		const clampedBody =
			bodyHeight > 0
				? mapRenderFrameLines(padFrameToHeight(sliceRenderFrame(bodyFrame, 0, bodyHeight), bodyHeight), (line) =>
						truncateToWidth(line, safeWidth, ""),
					)
				: createRenderFrame([]);
		return sliceRenderFrame(concatRenderFrames([headerFrame, clampedBody, clampedFooter]), 0, safeHeight);
	}

	const contentWidth = Math.max(1, safeWidth - 4);
	const border = (text: string) => theme.fg("borderAccent", text);

	// Top border: fit rightBadge first, then title, so the closing `─╮` corner is never clipped.
	const maxBadge = Math.max(0, Math.floor((safeWidth - 10) * 0.5));
	const fittedBadge = safeRight ? sanitizeText(truncateToWidth(safeRight, maxBadge, "…")) : "";
	const badgePart = fittedBadge ? ` ${fittedBadge} ` : "";
	const badgeTailWidth = visibleWidth(badgePart) + (badgePart ? 1 : 0);
	const maxTitle = Math.max(4, safeWidth - 6 - badgeTailWidth);
	const leftTitle = `─ ${sanitizeText(truncateToWidth(safeTitle, maxTitle, "…"))} `;
	const leftTitleWidth = visibleWidth(leftTitle);
	const hasTopJunction =
		dividerColumn !== undefined &&
		dividerColumn > 1 + leftTitleWidth &&
		dividerColumn < safeWidth - 1 - badgeTailWidth;
	const topMiddle = hasTopJunction
		? `${border("─".repeat(dividerColumn - 1 - leftTitleWidth))}${border("┬")}${border("─".repeat(Math.max(0, safeWidth - dividerColumn - 2 - badgeTailWidth)))}`
		: border("─".repeat(Math.max(1, safeWidth - 2 - leftTitleWidth - badgeTailWidth)));
	const topLine = truncateToWidth(
		`${border("╭")}${border(leftTitle)}${topMiddle}${badgePart ? `${theme.fg(rightTone, badgePart)}${border("─")}` : ""}${border("╮")}`,
		safeWidth,
		"",
	);

	const bodyHeight = Math.max(1, safeHeight - 3 - footerFrame.lines.length);
	const paddedBody = padFrameToHeight(sliceRenderFrame(bodyFrame, 0, bodyHeight), bodyHeight);
	const framedBody = frameHorizontal(paddedBody, contentWidth, safeWidth, border);
	const hasBottomJunction = dividerColumn !== undefined && dividerColumn >= 1 && dividerColumn <= safeWidth - 2;
	const dividerLine = hasBottomJunction
		? `${border("├")}${border("─".repeat(dividerColumn - 1))}${border("┴")}${border("─".repeat(safeWidth - 2 - dividerColumn))}${border("┤")}`
		: `${border("├")}${border("─".repeat(safeWidth - 2))}${border("┤")}`;
	const divider = createRenderFrame([truncateToWidth(dividerLine, safeWidth, "")]);
	const framedFooter = frameHorizontal(footerFrame, contentWidth, safeWidth, border);
	const bottom = createRenderFrame([
		truncateToWidth(`${border("╰")}${border("─".repeat(safeWidth - 2))}${border("╯")}`, safeWidth, ""),
	]);

	return sliceRenderFrame(
		concatRenderFrames([createRenderFrame([topLine]), framedBody, divider, framedFooter, bottom]),
		0,
		safeHeight,
	);
}

export function frameHorizontal(
	frame: RenderFrame,
	contentWidth: number,
	outerWidth: number,
	border: (text: string) => string,
	leftPadding = " ",
): RenderFrame {
	const prefixed = prefixRenderFrame(frame, `${border("│")}${leftPadding}`);
	return mapRenderFrameLines(prefixed, (line) =>
		truncateToWidth(`${padToWidth(line, 1 + leftPadding.length + contentWidth)} ${border("│")}`, outerWidth, ""),
	);
}

export function padFrameToHeight(frame: RenderFrame, targetHeight: number): RenderFrame {
	if (targetHeight <= 0) return createRenderFrame([]);
	if (frame.lines.length >= targetHeight) return sliceRenderFrame(frame, 0, targetHeight);
	return padRenderFrameRows(frame, 0, targetHeight - frame.lines.length);
}

// ============================================================================
// Confirm Dialog Controller (backed by ActionBar)
// ============================================================================

export class ConfirmDialogController {
	private readonly spec: ConfirmDialogSpec;
	private readonly actionBar: ActionBar;
	private readonly bodyWindow = new ListWindow();
	private readonly onCancel: () => void;
	private readonly requestRender: () => void;
	private lastTotalRows = 0;
	private lastPageSize = 1;

	constructor(spec: ConfirmDialogSpec, onCancel: () => void, requestRender: () => void) {
		this.spec = spec;
		this.onCancel = onCancel;
		this.requestRender = requestRender;
		this.actionBar = new ActionBar(TUI_SEMANTIC_THEME, {
			actions: spec.actions,
			selectedId: "cancel",
		});
		this.actionBar.focused = true;
		this.actionBar.onCancel = onCancel;
		this.actionBar.onAction = (id) => {
			if (id === "cancel") onCancel();
			else spec.onConfirm();
		};
	}

	invalidate(): void {
		this.actionBar.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.pageUp")) {
			this.scrollBody(-this.lastPageSize);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.pageDown")) {
			this.scrollBody(this.lastPageSize);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.focus.previous")) {
			this.actionBar.moveSelection(-1);
			this.requestRender();
			return;
		}
		if (kb.matches(data, "tui.select.down") || kb.matches(data, "tui.focus.next")) {
			this.actionBar.moveSelection(1);
			this.requestRender();
			return;
		}
		this.actionBar.handleInput(data);
		this.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.scrollBody(event.direction * 3);
		this.requestRender();
		return true;
	}

	private scrollBody(delta: number): void {
		const maxStart = Math.max(0, this.lastTotalRows - this.lastPageSize);
		if (maxStart <= 0) return;
		this.bodyWindow.scrollTop = Math.max(0, Math.min(maxStart, this.bodyWindow.scrollTop + delta));
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const footerFrame = buildInlineRow(
			[makeFooterButton(primaryKeyText("tui.select.cancel"), "Cancel", () => this.onCancel())],
			contentWidth,
		);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const actionFrame = this.actionBar.render(contentWidth);

		// On ultra-short viewports where wrapped ActionBar fills or exceeds bodyHeight,
		// slice around the currently selected button row so the focused button is always visible.
		if (bodyHeight <= actionFrame.lines.length) {
			this.lastTotalRows = 0;
			this.lastPageSize = 1;
			const enabledActions = this.spec.actions.filter((action) => !action.disabled);
			const selectedActionIndex = Math.max(
				0,
				enabledActions.findIndex((action) => action.id === this.actionBar.getSelectedId()),
			);
			const actionButtons = getInlineButtons(actionFrame);
			const selectedButtonRow = actionButtons[selectedActionIndex]?.y ?? 0;
			const maxStart = Math.max(0, actionFrame.lines.length - bodyHeight);
			const startRow = Math.max(0, Math.min(maxStart, selectedButtonRow - bodyHeight + 1));
			return wrapBorderedFrame({
				width,
				height,
				tiny: isTiny,
				title: this.spec.title,
				rightLabel: "Confirm",
				rightTone: this.spec.tone,
				bodyFrame: sliceRenderFrame(actionFrame, startRow, startRow + bodyHeight),
				footerFrame,
			});
		}

		const hasGapRow = bodyHeight > actionFrame.lines.length + 1;
		const textHeight = Math.max(1, bodyHeight - actionFrame.lines.length - (hasGapRow ? 1 : 0));
		const wrappedBody = expandWrappedRows(this.spec.bodyRows, contentWidth);
		this.lastTotalRows = wrappedBody.length;
		this.lastPageSize = textHeight;

		const textFrame = renderRowListFrame({
			rows: wrappedBody,
			width: contentWidth,
			height: textHeight,
			window: this.bodyWindow,
			selectedKey: "",
			activePane: false,
			manualScroll: true,
			onRowPress: () => {},
		});

		const bodyFrame = hasGapRow
			? concatRenderFrames([textFrame, createRenderFrame([""]), actionFrame])
			: concatRenderFrames([textFrame, actionFrame]);

		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: this.spec.title,
			rightLabel: "Confirm",
			rightTone: this.spec.tone,
			bodyFrame,
			footerFrame,
		});
	}
}

// ============================================================================
// Picker Modal Controller (backed by SelectList with dynamic setMaxVisible)
// ============================================================================

export interface PickerModalOptions {
	readonly selectList: SelectList;
	readonly itemCount: number;
	readonly title: string;
	readonly rightLabel: string;
	readonly cancelLabel: string;
	readonly confirmLabel?: string;
	readonly onConfirm?: () => void;
	readonly introRows: readonly DisplayRow[];
	readonly captionRows: readonly DisplayRow[] | (() => readonly DisplayRow[]);
	/** Hide `captionRows` when `contentWidth` already fits the full single-line `SelectList` descriptions. */
	readonly showCaptionBelowWidth?: number;
	readonly onCancel: () => void;
	readonly requestRender: () => void;
}

export class PickerModalController {
	private readonly options: PickerModalOptions;

	constructor(options: PickerModalOptions) {
		this.options = options;
	}

	invalidate(): void {
		this.options.selectList.invalidate();
	}

	handleInput(data: string): void {
		this.options.selectList.handleInput(data === "\n" ? "\r" : data);
		this.options.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		this.options.selectList.handleWheel(event);
		return true;
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const isTiny = tiny || width < 12 || height < 5;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const capitalizeKeys = Boolean(this.options.confirmLabel && this.options.onConfirm);
		const cancelItem = makeFooterButton(
			primaryKeyText("tui.select.cancel", { capitalize: capitalizeKeys }),
			this.options.cancelLabel,
			() => this.options.onCancel(),
		);
		const footerFrame =
			this.options.confirmLabel && this.options.onConfirm
				? renderFooterFrame(
						[
							makeFooterButton(
								primaryKeyText("tui.select.confirm", { capitalize: true }),
								this.options.confirmLabel,
								() => this.options.onConfirm?.(),
							),
						],
						cancelItem,
						contentWidth,
						isTiny,
					)
				: buildInlineRow([cancelItem], contentWidth);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		const fullIntro = expandWrappedRows(this.options.introRows, contentWidth);
		const rawCaptions =
			typeof this.options.captionRows === "function" ? this.options.captionRows() : this.options.captionRows;
		const activeCaptions =
			this.options.showCaptionBelowWidth !== undefined && contentWidth >= this.options.showCaptionBelowWidth
				? []
				: rawCaptions;
		const fullCaption = expandWrappedRows(activeCaptions, contentWidth);
		const minListBudget = this.options.itemCount > 1 && bodyHeight >= 2 ? 2 : 1;

		// Fit SelectList + intro + caption dynamically on every render so resizes and small
		// viewports never clip the selected row or scroll indicator off-screen.
		let intro = fullIntro;
		let includeBlankAfterIntro = bodyHeight >= fullIntro.length + 1 + minListBudget + fullCaption.length;
		let caption = fullCaption;

		let listBudget = bodyHeight - intro.length - (includeBlankAfterIntro ? 1 : 0) - caption.length;
		if (listBudget < minListBudget && caption.length > 0) {
			const trimmedCaption = caption[0]?.text === "" ? caption.slice(1) : caption;
			const maxCap = Math.max(0, bodyHeight - intro.length - minListBudget);
			caption = trimmedCaption.slice(0, maxCap);
			includeBlankAfterIntro = false;
			listBudget = bodyHeight - intro.length - caption.length;
		}
		if (listBudget < minListBudget && intro.length > 0) {
			const maxIntro = Math.max(0, bodyHeight - minListBudget);
			intro = intro.slice(0, maxIntro);
			caption = [];
			includeBlankAfterIntro = false;
			listBudget = Math.max(1, bodyHeight - intro.length);
		}

		// When SelectList overflows (`itemCount > maxVisible`), it appends 1 `(i/n)` scroll info line.
		const maxVisible = listBudget >= this.options.itemCount ? this.options.itemCount : Math.max(1, listBudget - 1);
		this.options.selectList.setMaxVisible(maxVisible);
		const listFrame = this.options.selectList.render(contentWidth);

		const parts: RenderFrame[] = [];
		if (intro.length > 0) parts.push(renderStaticRowsFrame(intro, contentWidth));
		if (includeBlankAfterIntro) parts.push(createRenderFrame([""]));
		parts.push(listFrame);
		if (caption.length > 0) parts.push(renderStaticRowsFrame(caption, contentWidth));

		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: this.options.title,
			rightLabel: this.options.rightLabel,
			rightTone: "muted",
			bodyFrame: concatRenderFrames(parts),
			footerFrame,
		});
	}
}
