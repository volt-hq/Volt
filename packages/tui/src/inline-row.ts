import { type InlineButton, withInlineButtons } from "./inline-buttons.ts";
import { createRenderFrame, type RenderFrame } from "./render-frame.ts";
import { truncateToWidth, visibleWidth } from "./utils.ts";

/** One styled segment in an inline row; segments with `onPress` register a clipped `InlineButton`. */
export interface InlineRowItem {
	readonly text: string;
	readonly onPress?: () => void;
	readonly hoverInset?: { readonly left: number; readonly right: number };
	readonly hoverStyle?: (text: string) => string;
	readonly onHover?: () => void;
}

export type InlineRowSeparator = string | ((previous: InlineRowItem, next: InlineRowItem) => string);

export interface InlineRowOptions {
	/** Separator inserted between adjacent items (defaults to `"  "`). */
	readonly separator?: InlineRowSeparator;
	/** Prefix rendered at the start of every output row (defaults to `""`). */
	readonly prefix?: string;
	/** Suffix appended to the end of single-row output before button clipping (defaults to `""`). */
	readonly suffix?: string;
	/** Ellipsis used when truncating to `width` (defaults to `""`). */
	readonly ellipsis?: string;
}

export interface SplitInlineRowOptions {
	/** Minimum gap between left and right sides when both are shown (defaults to `2`). */
	readonly gap?: number;
	/** Trailing cells kept clear on the right when room allows (defaults to `0`). */
	readonly rightMargin?: number;
	/** Ellipsis used when truncating the left side (defaults to `"…"`). */
	readonly ellipsis?: string;
}

function resolveSeparator(
	separator: InlineRowSeparator | undefined,
	previous: InlineRowItem,
	next: InlineRowItem,
): string {
	if (separator === undefined) return "  ";
	return typeof separator === "function" ? separator(previous, next) : separator;
}

function pushRowButton(buttons: InlineButton[], item: InlineRowItem, x: number, y: number, spanWidth: number): void {
	if (!item.onPress || spanWidth <= 0) return;
	buttons.push({
		x,
		y,
		width: spanWidth,
		onPress: item.onPress,
		...(item.hoverInset ? { hoverInset: item.hoverInset } : {}),
		...(item.hoverStyle ? { hoverStyle: item.hoverStyle } : {}),
		...(item.onHover ? { onHover: item.onHover } : {}),
	});
}

/**
 * Render `items` on a single horizontal line truncated to `width`, attaching
 * clipped `InlineButton` registrations for every item with `onPress`.
 */
export function buildInlineRow(
	items: readonly InlineRowItem[],
	width: number,
	options: InlineRowOptions = {},
): RenderFrame {
	const safeWidth = Math.max(0, width);
	const prefix = options.prefix ?? "";
	const suffix = options.suffix ?? "";
	const ellipsis = options.ellipsis ?? "";
	const prefixWidth = visibleWidth(prefix);
	const suffixWidth = visibleWidth(suffix);
	const contentLimit = Math.max(0, safeWidth - suffixWidth);
	const buttons: InlineButton[] = [];
	let content = prefix;
	let x = prefixWidth;
	let previous: InlineRowItem | undefined;
	for (const item of items) {
		if (previous !== undefined) {
			const sep = resolveSeparator(options.separator, previous, item);
			content += sep;
			x += visibleWidth(sep);
		}
		const itemWidth = visibleWidth(item.text);
		if (x < contentLimit) {
			pushRowButton(buttons, item, x, 0, Math.min(itemWidth, contentLimit - x));
		}
		content += item.text;
		x += itemWidth;
		previous = item;
	}
	const fitted = truncateToWidth(content, contentLimit, ellipsis);
	const line = suffix ? `${fitted}${suffix}` : fitted;
	const frame = createRenderFrame([line]);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

/**
 * Wrap `items` across one or more rows within `width`, attaching exact clipped
 * `InlineButton` registrations for every item with `onPress`.
 */
export function wrapInlineRows(
	items: readonly InlineRowItem[],
	width: number,
	options: InlineRowOptions = {},
): RenderFrame {
	const safeWidth = Math.max(1, width);
	const prefix = options.prefix ?? "";
	const ellipsis = options.ellipsis ?? "";
	const prefixWidth = visibleWidth(prefix);
	const lines: string[] = [];
	const buttons: InlineButton[] = [];
	let line = prefix;
	let lineWidth = prefixWidth;
	let previousOnRow: InlineRowItem | undefined;

	for (const item of items) {
		const itemWidth = visibleWidth(item.text);
		const sep = previousOnRow === undefined ? "" : resolveSeparator(options.separator, previousOnRow, item);
		const sepWidth = visibleWidth(sep);
		if (previousOnRow !== undefined && lineWidth + sepWidth + itemWidth > safeWidth) {
			lines.push(truncateToWidth(line, safeWidth, ellipsis));
			line = prefix;
			lineWidth = prefixWidth;
			previousOnRow = undefined;
		}
		const activeSep = previousOnRow === undefined ? "" : resolveSeparator(options.separator, previousOnRow, item);
		const activeSepWidth = visibleWidth(activeSep);
		const startX = lineWidth + activeSepWidth;
		line += activeSep + item.text;
		lineWidth = startX + itemWidth;
		if (startX < safeWidth) {
			pushRowButton(buttons, item, startX, lines.length, Math.min(itemWidth, safeWidth - startX));
		}
		previousOnRow = item;
	}
	if (previousOnRow !== undefined) {
		lines.push(truncateToWidth(line, safeWidth, ellipsis));
	}
	const frame = createRenderFrame(lines);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

/**
 * Render a left-aligned label/hint alongside a right-aligned clickable item on one row.
 * Truncates the left side first so the right-side button remains visible and clickable.
 */
export function buildSplitInlineRow(
	left: string,
	right: InlineRowItem,
	width: number,
	options: SplitInlineRowOptions = {},
): RenderFrame {
	const safeWidth = Math.max(0, width);
	const minGap = Math.max(0, options.gap ?? 2);
	const ellipsis = options.ellipsis ?? "…";
	const rightWidth = visibleWidth(right.text);
	const buttons: InlineButton[] = [];

	if (rightWidth >= safeWidth) {
		const truncated = truncateToWidth(right.text, safeWidth, "");
		pushRowButton(buttons, right, 0, 0, visibleWidth(truncated));
		const frame = createRenderFrame([truncated]);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	const preferredMargin = Math.max(0, options.rightMargin ?? 0);
	const rightMargin = safeWidth - rightWidth >= preferredMargin + 2 ? preferredMargin : 0;
	const maxLeftWidth = Math.max(0, safeWidth - rightWidth - rightMargin - minGap);
	const fittedLeft = maxLeftWidth > 0 && left.length > 0 ? truncateToWidth(left, maxLeftWidth, ellipsis) : "";
	const leftWidth = visibleWidth(fittedLeft);
	const gap = Math.max(leftWidth > 0 ? minGap : 0, safeWidth - leftWidth - rightWidth - rightMargin);
	const rightX = leftWidth + gap;
	if (rightX < safeWidth) {
		pushRowButton(buttons, right, rightX, 0, Math.min(rightWidth, safeWidth - rightX));
	}
	const frame = createRenderFrame([`${fittedLeft}${" ".repeat(gap)}${right.text}`]);
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}
