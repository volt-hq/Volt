import {
	ActionBar,
	type ActionItem,
	buildInlineRow,
	concatRenderFrames,
	createRenderFrame,
	type Focusable,
	getInlineButtons,
	getKeybindings,
	type ImagePlacement,
	type InlineButton,
	type InlineRowItem,
	type Input,
	ListWindow,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	type MouseWheelEvent,
	type MultiSelectList,
	type MultiSelectListProps,
	mapRenderFrameLines,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	type SelectItem,
	SelectList,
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
const SGR_SEQUENCE_SPLIT = /(\x1b\[[0-9;:]*m)/g;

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
	/**
	 * What the footer says its cancel key does, "Cancel" when not given. A dialog that asks about cancelling
	 * something names what the key keeps, so the footer cannot be read as the cancelling it asks about.
	 */
	cancelLabel?: string;
	/** Write the footer's key with a capital, as the screens that capitalize their footer keys do. */
	capitalizeKeys?: boolean;
	/** Guard non-cancel confirmation actions during disconnects or moves. */
	allowAction?: () => boolean;
	/** Guard cancel/back actions when the dialog is already closed. */
	allowCancel?: () => boolean;
}

/** Wall-clock spinner frame per `animation-clock.ts` (never counts ticks). */
export function currentSpinnerFrame(): string {
	return LOADER_FRAMES[Math.floor(performance.now() / LOADER_INTERVAL_MS) % LOADER_FRAMES.length]!;
}

/** Strip terminal escape sequences (CSI/OSC/DCS/APC), control chars, lone surrogates, and BiDi overrides/marks. */
export function sanitizeTerminalText(text: string): string {
	return sanitizeText(text.toWellFormed().replace(/\r\n?/g, "\n"))
		.replace(BIDI_OVERRIDE_CHARACTERS, "")
		.replace(/[\n\u2028\u2029]+/g, " ");
}

function stripConcealSgr(sgr: string): string {
	const inner = sgr.slice(2, -1);
	if (!inner || !inner.includes("8")) return sgr;
	const parts = inner.split(";");
	const out: string[] = [];
	for (let i = 0; i < parts.length; i++) {
		const code = parts[i]!;
		if ((code === "38" || code === "48" || code === "58") && parts[i + 1] === "5") {
			out.push(code, parts[i + 1]!);
			if (parts[i + 2] !== undefined) out.push(parts[i + 2]!);
			i += 2;
		} else if ((code === "38" || code === "48" || code === "58") && parts[i + 1] === "2") {
			for (let k = 0; k < 5 && i + k < parts.length; k++) out.push(parts[i + k]!);
			i += 4;
		} else if (!/^0*8(?::|$)/.test(code)) {
			out.push(code);
		}
	}
	return out.length === 0 ? "" : `\x1b[${out.join(";")}m`;
}

/**
 * Sanitize pre-styled feedback text while preserving valid SGR color sequences (`\x1b[...m`) and `\n`.
 * Strips non-SGR escape sequences (OSC/CSI/DCS/APC), conceal SGR (`8`), C0/C1 control characters, lone surrogates, and BiDi overrides.
 */
export function sanitizeStyledTerminalText(text: string): string {
	const parts = text
		.toWellFormed()
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		.split(SGR_SEQUENCE_SPLIT);
	let hasSgr = false;
	let out = "";
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		if (i % 2 === 1) {
			const safeSgr = stripConcealSgr(part);
			if (safeSgr.length > 0) {
				hasSgr = true;
				out += safeSgr;
			}
		} else if (part.length > 0) {
			out += sanitizeText(part).replace(BIDI_OVERRIDE_CHARACTERS, "");
		}
	}
	return hasSgr ? `${out}\x1b[0m` : out;
}

export function makeFooterButton(key: string, label: string, onPress?: () => void): InlineRowItem {
	const text = key ? keyBracketButton(key, label) : formatBracketButton(theme, label);
	if (!onPress) return { text };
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

export function expandWrappedRows(rows: readonly DisplayRow[], width: number, maxBadgeSpan?: number): DisplayRow[] {
	const baseWrapWidth = Math.max(1, width - 2);
	const expanded: DisplayRow[] = [];
	for (const row of rows) {
		if (!row.wrap) {
			expanded.push(row);
			continue;
		}
		const safeText = sanitizeTerminalText(row.text);
		if (row.badge && width >= 18) {
			const span = maxBadgeSpan !== undefined ? Math.min(width, maxBadgeSpan) : width;
			const safeBadge = sanitizeTerminalText(row.badge);
			const maxBadgeCols = Math.max(4, Math.floor(span * 0.42));
			const fittedBadge = sanitizeText(truncateToWidth(safeBadge, maxBadgeCols, "…"));
			const badgeWidth = visibleWidth(fittedBadge);
			const firstLineWidth = Math.max(1, span - badgeWidth - 3);
			const firstPass = wrapTextWithAnsi(safeText, firstLineWidth);
			if (firstPass.length <= 1) {
				expanded.push({ ...row, text: firstPass[0] ?? "" });
				continue;
			}
			const firstLine = firstPass[0]!;
			expanded.push({ ...row, text: firstLine });
			const rest = safeText.slice(firstLine.length).trimStart();
			if (rest.length > 0) {
				for (const line of wrapTextWithAnsi(rest, baseWrapWidth)) {
					expanded.push({
						...row,
						key: undefined,
						onPress: undefined,
						badge: undefined,
						text: line,
					});
				}
			}
			continue;
		}
		const wrapped = wrapTextWithAnsi(safeText, baseWrapWidth);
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
		return theme.bg("selectedBg", truncateToWidth(content, width, "", true));
	}
	if (row.onPress) {
		return truncateToWidth(content, width, "", true);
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
				hoverStyle: isSelected && activePane ? (text) => text : (text) => theme.bg("buttonHoverBg", text),
				onPress: () => onRowPress(row),
				...(activePane && onRowHover ? { onHover: () => onRowHover(row) } : {}),
			});
		}
	}
	const frame = createRenderFrame(lines);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

function clipFrameToBox(frame: RenderFrame, maxWidth: number): RenderFrame {
	const safeMaxWidth = Math.max(0, Math.floor(maxWidth));
	const rowCount = frame.lines.length;
	const images = frame.images.filter(
		(image) =>
			image.columns > 0 &&
			image.left >= 0 &&
			image.left + image.columns <= safeMaxWidth &&
			image.top >= 0 &&
			image.top < rowCount,
	);
	const rawButtons = getInlineButtons(frame);
	const buttons: InlineButton[] = [];
	for (const button of rawButtons) {
		if (button.y < 0 || button.y >= rowCount) continue;
		const start = Math.max(0, button.x);
		const end = Math.min(safeMaxWidth, button.x + button.width);
		if (end <= start) continue;
		const leftTrim = start - button.x;
		const rightTrim = button.x + button.width - end;
		const inset = button.hoverInset;
		const hoverInset = inset
			? {
					left: Math.max(0, inset.left - leftTrim),
					right: Math.max(0, inset.right - rightTrim),
				}
			: undefined;
		buttons.push({
			...button,
			x: start,
			width: end - start,
			...(hoverInset ? { hoverInset } : {}),
		});
	}
	const clipped = images.length === frame.images.length ? frame : createRenderFrame(frame.lines, images);
	return buttons.length > 0 || rawButtons.length > 0 ? withInlineButtons(clipped, buttons) : clipped;
}

/**
 * Join two pre-rendered column frames side-by-side with a fixed divider string, translating
 * right-column `InlineButton`s and `ImagePlacement`s directly without ephemeral `HStack` re-parsing.
 */
export function joinSideBySideFrames(
	leftFrame: RenderFrame,
	leftWidth: number,
	dividerText: string,
	rightFrame: RenderFrame,
	rightWidth: number,
): RenderFrame {
	const clippedLeft = clipFrameToBox(leftFrame, leftWidth);
	const clippedRight = clipFrameToBox(rightFrame, rightWidth);
	const dividerCols = visibleWidth(dividerText);
	const rightOffset = leftWidth + dividerCols;
	const rowCount = Math.max(clippedLeft.lines.length, clippedRight.lines.length);
	const lines: string[] = [];
	for (let row = 0; row < rowCount; row++) {
		const leftLine = truncateToWidth(clippedLeft.lines[row] ?? "", leftWidth, "", true);
		const rightLine = truncateToWidth(clippedRight.lines[row] ?? "", rightWidth, "");
		lines.push(`${leftLine}\x1b[0m${dividerText}\x1b[0m${rightLine}\x1b[0m`);
	}
	const images: ImagePlacement[] = [];
	for (const image of clippedLeft.images) images.push({ ...image });
	for (const image of clippedRight.images) images.push({ ...image, left: image.left + rightOffset });
	const buttons: InlineButton[] = [];
	for (const button of getInlineButtons(clippedLeft)) {
		buttons.push(button);
	}
	for (const button of getInlineButtons(clippedRight)) {
		buttons.push({ ...button, x: button.x + rightOffset });
	}
	const frame = createRenderFrame(lines, images);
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
	const minBorderedHeight = 4 + Math.max(1, footerFrame.lines.length);

	if (tiny || safeWidth < 12 || safeHeight < minBorderedHeight) {
		const maxRight = safeWidth >= 16 ? Math.max(0, Math.floor(safeWidth * 0.45)) : 0;
		const fittedRight = safeRight && maxRight > 0 ? sanitizeText(truncateToWidth(safeRight, maxRight, "…")) : "";
		const maxTitle = Math.max(1, safeWidth - (fittedRight ? visibleWidth(fittedRight) + 1 : 0));
		const fittedTitle = sanitizeText(truncateToWidth(safeTitle, maxTitle, safeWidth > 1 ? "…" : ""));
		const rawHeader = fittedRight
			? `${theme.bold(theme.fg("accent", fittedTitle))} ${theme.fg(rightTone, fittedRight)}`
			: theme.bold(theme.fg("accent", fittedTitle));
		const headerFrame = createRenderFrame([truncateToWidth(rawHeader, safeWidth, "")]);
		if (safeHeight === 1) return headerFrame;

		const clampedFooter = clipFrameToBox(
			mapRenderFrameLines(
				sliceRenderFrame(footerFrame, 0, Math.min(footerFrame.lines.length, safeHeight - 1)),
				(line) => truncateToWidth(line, safeWidth, ""),
			),
			safeWidth,
		);
		const bodyHeight = Math.max(0, safeHeight - 1 - clampedFooter.lines.length);
		const clampedBody =
			bodyHeight > 0
				? clipFrameToBox(
						mapRenderFrameLines(
							padFrameToHeight(sliceRenderFrame(bodyFrame, 0, bodyHeight), bodyHeight),
							(line) => truncateToWidth(line, safeWidth, ""),
						),
						safeWidth,
					)
				: createRenderFrame([]);
		return sliceRenderFrame(concatRenderFrames([headerFrame, clampedBody, clampedFooter]), 0, safeHeight);
	}

	const contentWidth = Math.max(1, safeWidth - 4);
	const border = (text: string) => theme.fg("borderAccent", text);

	// Top border: fit rightBadge first, then title, so the closing `─╮` corner is never clipped.
	const maxBadge = safeWidth >= 16 ? Math.max(0, Math.floor((safeWidth - 10) * 0.5)) : 0;
	const fittedBadge = safeRight && maxBadge > 0 ? sanitizeText(truncateToWidth(safeRight, maxBadge, "…")) : "";
	const badgePart = fittedBadge ? ` ${fittedBadge} ` : "";
	const badgeTailWidth = visibleWidth(badgePart) + (badgePart ? 1 : 0);
	const maxTitle = Math.max(1, safeWidth - 6 - badgeTailWidth);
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
	const clipped = clipFrameToBox(frame, contentWidth);
	const padCols = visibleWidth(leftPadding);
	const prefixed = prefixRenderFrame(clipped, `${border("│")}${leftPadding}`);
	return mapRenderFrameLines(prefixed, (line) =>
		truncateToWidth(
			`${truncateToWidth(line, 1 + padCols + contentWidth, "", true)}\x1b[0m ${border("│")}`,
			outerWidth,
			"",
		),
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

export class ConfirmDialogController implements Focusable {
	private readonly spec: ConfirmDialogSpec;
	private readonly actionBar: ActionBar;
	private readonly bodyWindow = new ListWindow();
	private readonly onCancel: () => void;
	private readonly requestRender: () => void;
	private hasFocus = true;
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
		this.actionBar.onCancel = () => {
			if (this.spec.allowCancel?.() === false) return;
			onCancel();
		};
		this.actionBar.onAction = (id) => {
			if (id === "cancel") {
				if (this.spec.allowCancel?.() === false) return;
				onCancel();
			} else {
				if (this.spec.allowAction?.() === false) return;
				spec.onConfirm();
			}
		};
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.actionBar.focused = value;
	}

	invalidate(): void {
		this.actionBar.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isCancel = kb.matches(data, "tui.select.cancel");
		if (isCancel ? this.spec.allowCancel?.() === false : this.spec.allowAction?.() === false) return;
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
		if (this.spec.allowAction?.() === false) return false;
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
		const footerContentWidth = tiny || width < 12 || height < 5 ? width : Math.max(1, width - 4);
		const cancelAllowed = this.spec.allowCancel?.() !== false;
		const actionAllowed = this.spec.allowAction?.() !== false;
		const footerFrame = buildInlineRow(
			[
				makeFooterButton(
					primaryKeyText("tui.select.cancel", { capitalize: this.spec.capitalizeKeys === true }),
					this.spec.cancelLabel ?? "Cancel",
					cancelAllowed
						? () => {
								if (this.spec.allowCancel?.() === false) return;
								this.onCancel();
							}
						: undefined,
				),
			],
			footerContentWidth,
		);
		const isTiny = tiny || width < 12 || height < 4 + footerFrame.lines.length;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));
		const rawActionFrame = this.actionBar.render(contentWidth);
		const actionFrame = actionAllowed
			? rawActionFrame
			: createRenderFrame(rawActionFrame.lines, rawActionFrame.images);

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
			const actionButtons = getInlineButtons(rawActionFrame);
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
			height: Math.min(textHeight, Math.max(1, wrappedBody.length)),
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
// Picker Modal Controller (a list with dynamic setMaxVisible, and an optional text field)
// ============================================================================

function sliceRowsWithEllipsis(rows: readonly DisplayRow[], maxRows: number, contentWidth: number): DisplayRow[] {
	if (maxRows <= 0) return [];
	if (rows.length <= maxRows) return [...rows];
	const sliced = rows.slice(0, maxRows);
	for (let i = sliced.length - 1; i >= 0; i--) {
		const candidate = sliced[i]!;
		if (candidate.text.length > 0) {
			sliced[i] = {
				...candidate,
				text: sanitizeText(truncateToWidth(`${candidate.text}…`, Math.max(1, contentWidth - 2), "…")),
			};
			break;
		}
	}
	return sliced;
}

/** What a picker hosts. `SelectList` satisfies it as is; `checklistPickerList` adapts a `MultiSelectList`. */
export interface PickerList {
	render(width: number): RenderFrame;
	handleInput(data: string): void;
	handleWheel(event: MouseWheelEvent): boolean;
	invalidate(): void;
	setMaxVisible(maxVisible: number): void;
}

/** The list a picker shows. `PickerModalController.setList` replaces it as a whole. */
export interface PickerListState {
	/** Absent when the picker only asks for text. */
	readonly selectList?: PickerList;
	/** A `SelectList`'s items, so PageUp and PageDown can step it by a page. */
	readonly items?: readonly SelectItem[];
	readonly itemCount: number;
}

/** A text field above the list, to narrow the list or to enter free text. */
export interface PickerInputRow {
	readonly input: Input;
	/** Shown dimmed while the field is empty. */
	readonly placeholder?: string;
	/** The typed text, after each change. */
	readonly onChange?: (text: string) => void;
	/** Shown in place of a list that has no items. */
	readonly emptyText?: string;
}

export interface PickerModalOptions extends PickerListState {
	readonly title: string;
	readonly rightLabel: string | (() => string);
	readonly cancelLabel: string;
	readonly confirmLabel?: string;
	readonly onConfirm?: () => void;
	/** Guard non-cancel keyboard/wheel/pointer actions during disconnects/moves. */
	readonly allowAction?: () => boolean;
	/** Guard cancel/back keyboard/pointer actions when the dialog is already closed. */
	readonly allowCancel?: () => boolean;
	readonly introRows: readonly DisplayRow[];
	readonly captionRows: readonly DisplayRow[] | (() => readonly DisplayRow[]);
	/** Reserve a constant caption height below `SelectList` so hovering items never resizes `SelectList`. */
	readonly captionSlotRows?: number;
	/** Hide `captionRows` when `contentWidth` already fits the full single-line `SelectList` descriptions. */
	readonly showCaptionBelowWidth?: number;
	/**
	 * With a text field the picker takes typed keys itself. The list keeps the selection keys, and
	 * confirm calls `onConfirm` while no item can be chosen, so the caller can accept the typed text.
	 */
	readonly inputRow?: PickerInputRow;
	/** Footer hints before the confirm button, such as a checklist's toggle key. */
	readonly footerItems?: readonly InlineRowItem[];
	readonly onCancel: () => void;
	readonly requestRender: () => void;
}

/** Host a `MultiSelectList` in a picker, which sets how many rows the list may show. */
export function checklistPickerList(list: MultiSelectList, props: MultiSelectListProps): PickerList {
	let current = props;
	return {
		render: (width) => list.render(width),
		handleInput: (data) => list.handleInput(data),
		handleWheel: (event) => list.handleWheel(event),
		invalidate: () => list.invalidate(),
		setMaxVisible: (maxVisible) => {
			if (current.maxVisible === maxVisible) return;
			// The same `selected` array keeps the boxes ticked since the list opened.
			current = { ...current, maxVisible };
			list.setProps(current);
		},
	};
}

function renderPickerInputRow(inputRow: PickerInputRow, width: number): RenderFrame {
	const { input, placeholder } = inputRow;
	if (input.getValue().length === 0 && placeholder && width >= 20) {
		const prompt = (input.render(3).lines[0] ?? "> ").trimEnd();
		const hint = theme.fg("dim", sanitizeTerminalText(placeholder));
		return createRenderFrame([truncateToWidth(`${prompt}${hint}`, width, "")]);
	}
	return createRenderFrame([truncateToWidth(input.render(width).lines[0] ?? "", width, "")]);
}

export class PickerModalController implements Focusable {
	private readonly options: PickerModalOptions;
	private list: PickerListState;
	private hasFocus = true;
	private lastMaxVisible = 1;

	constructor(options: PickerModalOptions) {
		this.options = options;
		this.list = options;
		if (options.inputRow) {
			const { input } = options.inputRow;
			const initial = input.getValue();
			const clean = sanitizeTerminalText(initial);
			if (clean !== initial) input.setValue(clean);
			input.focused = true;
		}
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		if (this.options.inputRow) this.options.inputRow.input.focused = value;
	}

	/** Replace the list, for results that arrive after the picker opened. */
	setList(list: PickerListState): void {
		this.list = list;
	}

	invalidate(): void {
		this.list.selectList?.invalidate();
		this.options.inputRow?.input.invalidate();
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isCancel = kb.matches(data, "tui.select.cancel");
		if (isCancel ? this.options.allowCancel?.() === false : this.options.allowAction?.() === false) return;

		const { selectList, items } = this.list;
		const inputRow = this.options.inputRow;
		// A list reports cancel itself. A text field, or a picker without a list, cannot.
		if (isCancel && (inputRow || !selectList)) {
			this.options.onCancel();
			return;
		}

		const isPageUp = kb.matches(data, "tui.select.pageUp");
		const isPageDown = kb.matches(data, "tui.select.pageDown");
		if ((isPageUp || isPageDown) && items && items.length > 0 && selectList instanceof SelectList) {
			const current = selectList.getSelectedItem();
			const currentIndex = current ? items.indexOf(current) : -1;
			if (currentIndex !== -1) {
				const step = Math.max(2, this.lastMaxVisible - 1);
				const nextIndex = Math.max(0, Math.min(items.length - 1, currentIndex + (isPageDown ? step : -step)));
				if (nextIndex !== currentIndex) {
					selectList.setSelectedIndex(nextIndex);
					const nextItem = selectList.getSelectedItem();
					if (nextItem) selectList.onSelectionChange?.(nextItem);
				}
			}
			this.options.requestRender();
			return;
		}

		if (inputRow || !selectList) {
			const canChoose = selectList !== undefined && this.list.itemCount > 0;
			const isConfirm = kb.matches(data, "tui.select.confirm");
			if (isConfirm && !canChoose) {
				this.options.onConfirm?.();
				this.options.requestRender();
				return;
			}
			const movesSelection =
				isConfirm ||
				isPageUp ||
				isPageDown ||
				kb.matches(data, "tui.select.up") ||
				kb.matches(data, "tui.select.down");
			if (inputRow && !movesSelection) {
				const { input } = inputRow;
				const before = input.getValue();
				input.handleInput(data);
				const typed = sanitizeTerminalText(input.getValue());
				if (typed !== input.getValue()) input.setValue(typed);
				if (typed !== before) inputRow.onChange?.(typed);
				this.options.requestRender();
				return;
			}
			if (!canChoose) return;
		}

		selectList?.handleInput(data);
		this.options.requestRender();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.options.allowAction?.() === false) return false;
		this.list.selectList?.handleWheel(event);
		this.options.requestRender();
		return true;
	}

	render(width: number, height: number, tiny: boolean): RenderFrame {
		const prelimTiny = tiny || width < 12 || height < 5;
		const prelimWidth = prelimTiny ? width : Math.max(1, width - 4);
		const { confirmLabel, onConfirm } = this.options;
		const capitalizeKeys = Boolean(confirmLabel && onConfirm);
		const cancelAllowed = this.options.allowCancel?.() !== false;
		const cancelItem = makeFooterButton(
			primaryKeyText("tui.select.cancel", { capitalize: capitalizeKeys }),
			this.options.cancelLabel,
			cancelAllowed
				? () => {
						if (this.options.allowCancel?.() === false) return;
						this.options.onCancel();
					}
				: undefined,
		);
		const actionAllowed = this.options.allowAction?.() !== false;
		const footerActions: InlineRowItem[] = actionAllowed
			? (this.options.footerItems ?? []).map((item) =>
					item.onPress
						? {
								...item,
								onPress: () => {
									if (this.options.allowAction?.() === false) return;
									item.onPress?.();
								},
							}
						: item,
				)
			: [];
		if (actionAllowed && confirmLabel && onConfirm) {
			footerActions.push(
				makeFooterButton(primaryKeyText("tui.select.confirm", { capitalize: true }), confirmLabel, () => {
					if (this.options.allowAction?.() === false) return;
					onConfirm();
				}),
			);
		}
		const footerFor = (footerWidth: number, footerTiny: boolean): RenderFrame =>
			footerActions.length > 0
				? renderFooterFrame(footerActions, cancelItem, footerWidth, footerTiny)
				: buildInlineRow([cancelItem], footerWidth);
		const prelimFooter = footerFor(prelimWidth, prelimTiny);

		const isTiny = tiny || width < 12 || height < 4 + prelimFooter.lines.length;
		const contentWidth = isTiny ? width : Math.max(1, width - 4);
		const footerFrame =
			contentWidth === prelimWidth && isTiny === prelimTiny ? prelimFooter : footerFor(contentWidth, isTiny);
		const bodyHeight = Math.max(1, height - (isTiny ? 1 + footerFrame.lines.length : 3 + footerFrame.lines.length));

		const inputRow = this.options.inputRow;
		const { selectList, itemCount } = this.list;
		// A text field keeps its row whatever the list holds; the rest is laid out in what remains.
		const listAreaHeight = inputRow ? Math.max(0, bodyHeight - 1) : bodyHeight;
		const emptyText = !selectList || (itemCount === 0 && inputRow) ? inputRow?.emptyText : undefined;
		const hasListSlot = Boolean((selectList && (itemCount > 0 || !inputRow)) || emptyText);

		const fullIntro = expandWrappedRows(this.options.introRows, contentWidth);
		const hideCaption =
			this.options.showCaptionBelowWidth !== undefined && contentWidth >= this.options.showCaptionBelowWidth;
		const rawCaptions = hideCaption
			? []
			: typeof this.options.captionRows === "function"
				? this.options.captionRows()
				: this.options.captionRows;
		const expandedCaption = expandWrappedRows(rawCaptions, contentWidth);
		const fixedSlot = !hideCaption && this.options.captionSlotRows ? this.options.captionSlotRows : 0;
		const clippedFixedCaption =
			fixedSlot > 0 ? sliceRowsWithEllipsis(expandedCaption, fixedSlot, contentWidth) : expandedCaption;
		const fullCaption: DisplayRow[] =
			fixedSlot > 0
				? Array.from({ length: fixedSlot }, (_, idx) => clippedFixedCaption[idx] ?? { text: "" })
				: expandedCaption;
		const minListBudget = !hasListSlot ? 0 : itemCount > 1 && listAreaHeight >= 2 ? 2 : 1;

		// Fit the list + intro + caption dynamically on every render so resizes and small
		// viewports never clip the selected row or scroll indicator off-screen.
		let intro = fullIntro;
		let includeBlankAfterIntro = listAreaHeight >= fullIntro.length + 1 + minListBudget + fullCaption.length;
		let caption = fullCaption;

		let listBudget = listAreaHeight - intro.length - (includeBlankAfterIntro ? 1 : 0) - caption.length;
		if (listBudget < minListBudget && caption.length > 0) {
			const rawTrimmed = expandedCaption[0]?.text === "" ? expandedCaption.slice(1) : expandedCaption;
			const maxCap = Math.max(0, listAreaHeight - intro.length - minListBudget);
			caption = sliceRowsWithEllipsis(rawTrimmed, maxCap, contentWidth);
			includeBlankAfterIntro = false;
			listBudget = listAreaHeight - intro.length - caption.length;
		}
		if (listBudget < minListBudget && intro.length > 0) {
			const maxIntro = Math.max(0, listAreaHeight - minListBudget);
			intro = sliceRowsWithEllipsis(intro, maxIntro, contentWidth);
			caption = [];
			includeBlankAfterIntro = false;
			listBudget = Math.max(minListBudget, listAreaHeight - intro.length);
		}

		const parts: RenderFrame[] = [];
		if (intro.length > 0) parts.push(renderStaticRowsFrame(intro, contentWidth));
		if (includeBlankAfterIntro) parts.push(createRenderFrame([""]));
		if (inputRow) parts.push(renderPickerInputRow(inputRow, contentWidth));
		if (selectList && (itemCount > 0 || !inputRow)) {
			// When the list overflows (`itemCount > maxVisible`), it appends 1 `(i/n)` scroll info line.
			const maxVisible = listBudget >= itemCount ? itemCount : Math.max(1, listBudget - 1);
			this.lastMaxVisible = maxVisible;
			selectList.setMaxVisible(maxVisible);
			const rawListFrame = selectList.render(contentWidth);
			if (!actionAllowed) {
				parts.push(createRenderFrame(rawListFrame.lines, rawListFrame.images));
			} else {
				const listButtons = getInlineButtons(rawListFrame);
				parts.push(
					listButtons.length === 0
						? rawListFrame
						: withInlineButtons(
								rawListFrame,
								listButtons.map((button) => ({
									...button,
									onPress: () => {
										if (this.options.allowAction?.() === false) return;
										button.onPress();
									},
									...(button.onHover
										? {
												onHover: () => {
													if (this.options.allowAction?.() === false) return;
													button.onHover?.();
												},
											}
										: {}),
								})),
							),
				);
			}
		} else if (emptyText) {
			const wrappedEmpty = sliceRowsWithEllipsis(
				expandWrappedRows([{ text: emptyText, tone: "muted", wrap: true }], contentWidth),
				Math.max(1, listBudget),
				contentWidth,
			);
			parts.push(renderStaticRowsFrame(wrappedEmpty, contentWidth));
		}
		if (caption.length > 0) parts.push(renderStaticRowsFrame(caption, contentWidth));

		const resolvedRightLabel =
			typeof this.options.rightLabel === "function" ? this.options.rightLabel() : this.options.rightLabel;
		return wrapBorderedFrame({
			width,
			height,
			tiny: isTiny,
			title: this.options.title,
			rightLabel: resolvedRightLabel,
			rightTone: "muted",
			bodyFrame: concatRenderFrames(parts),
			footerFrame,
		});
	}
}
