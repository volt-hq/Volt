import type { RenderFrame } from "./render-frame.ts";
import type { MouseEvent } from "./tui.ts";

/** One horizontal span of terminal cells in a component's local coordinates. */
export interface InlineButton {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly onPress: () => void;
	/** Cells to exclude from automatic hover decoration at each edge, not from pointer input. */
	readonly hoverInset?: { readonly left: number; readonly right: number };
	/** Custom ANSI formatter applied to the hovered span instead of the default underline. */
	readonly hoverStyle?: (text: string) => string;
	/** Handle passive pointer motion over the span. */
	readonly onHover?: () => void;
}

/** A committed button registration projected and clipped to screen coordinates. */
export interface PlacedInlineButton {
	readonly row: number;
	readonly start: number;
	readonly end: number;
	/** Half-open screen columns for automatic hover, if inset. An empty range paints nothing. */
	readonly hoverRange?: { readonly start: number; readonly end: number };
	readonly button: InlineButton;
}

export interface InlineButtonClip {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

const EMPTY_BUTTONS: readonly InlineButton[] = Object.freeze([]);
const EMPTY_PLACED_BUTTONS: readonly PlacedInlineButton[] = Object.freeze([]);
const frameButtons = new WeakMap<RenderFrame, readonly InlineButton[]>();

function insetCells(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function normalizeInlineButtons(buttons: readonly InlineButton[]): readonly InlineButton[] {
	if (buttons.length === 0) return EMPTY_BUTTONS;
	const normalized: InlineButton[] = [];
	for (const button of buttons) {
		if (!Number.isFinite(button.x) || !Number.isFinite(button.y) || !Number.isFinite(button.width) || button.y < 0) {
			continue;
		}
		const row = Math.trunc(button.y) || 0;
		const rawStart = Math.trunc(button.x);
		const rawEnd = rawStart + Math.trunc(button.width);
		const start = Math.max(0, rawStart) || 0;
		if (rawEnd <= start) continue;
		const inset = button.hoverInset;
		const hoverInset =
			inset &&
			Object.freeze({
				left: Math.max(0, insetCells(inset.left) - (start - rawStart)),
				right: insetCells(inset.right),
			});
		normalized.push(
			Object.freeze({
				x: start,
				y: row,
				width: rawEnd - start,
				onPress: button.onPress,
				...(hoverInset && { hoverInset }),
				...(button.hoverStyle === undefined ? {} : { hoverStyle: button.hoverStyle }),
				...(button.onHover === undefined ? {} : { onHover: button.onHover }),
			}),
		);
	}
	return normalized.length > 0 ? Object.freeze(normalized) : EMPTY_BUTTONS;
}

export function inlineButtonsEqual(a: readonly InlineButton[], b: readonly InlineButton[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i]!;
		const right = b[i]!;
		if (
			left.x !== right.x ||
			left.y !== right.y ||
			left.width !== right.width ||
			left.onPress !== right.onPress ||
			left.hoverStyle !== right.hoverStyle ||
			left.onHover !== right.onHover
		) {
			return false;
		}
	}
	return true;
}

/**
 * Bind an immutable snapshot of button registrations to a fresh `RenderFrame` wrapper.
 * Passing an empty list produces an authoritative frame with no button registrations.
 */
export function withInlineButtons(frame: RenderFrame, buttons: readonly InlineButton[]): RenderFrame {
	const wrapped: RenderFrame = { lines: frame.lines, images: frame.images };
	frameButtons.set(wrapped, normalizeInlineButtons(buttons));
	return wrapped;
}

/** Read the immutable button registrations bound to `frame`. */
export function getInlineButtons(frame: RenderFrame): readonly InlineButton[] {
	return frameButtons.get(frame) ?? EMPTY_BUTTONS;
}

/** Find the first button registration covering cell `(x, y)` within `frame`'s rendered rows. */
export function inlineButtonAt(frame: RenderFrame, x: number, y: number): InlineButton | undefined {
	if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || y >= frame.lines.length) return undefined;
	return getInlineButtons(frame).find((button) => button.y === y && x >= button.x && x < button.x + button.width);
}

export function placeInlineButtons(
	buttons: readonly InlineButton[],
	originX: number,
	originY: number,
	maxLocalRows: number,
	clip: InlineButtonClip,
): readonly PlacedInlineButton[] {
	if (buttons.length === 0 || maxLocalRows <= 0 || clip.width <= 0 || clip.height <= 0) return EMPTY_PLACED_BUTTONS;
	const clipRight = clip.x + clip.width;
	const clipBottom = clip.y + clip.height;
	const placed: PlacedInlineButton[] = [];
	for (const button of buttons) {
		if (button.y < 0 || button.y >= maxLocalRows) continue;
		const row = originY + button.y;
		if (row < clip.y || row >= clipBottom) continue;
		const rawStart = originX + button.x;
		const rawEnd = rawStart + button.width;
		const start = Math.max(clip.x, rawStart);
		const end = Math.min(clipRight, rawEnd);
		if (end <= start) continue;
		let hoverRange: PlacedInlineButton["hoverRange"];
		if (button.hoverInset) {
			// Inset the original span, not the edges exposed by clipping.
			const left = Math.min(end, Math.max(start, rawStart + button.hoverInset.left));
			const right = Math.max(left, Math.min(end, rawEnd - button.hoverInset.right));
			hoverRange = Object.freeze({ start: left, end: right });
		}
		placed.push(Object.freeze({ row, start, end, button, ...(hoverRange && { hoverRange }) }));
	}
	return placed.length > 0 ? Object.freeze(placed) : EMPTY_PLACED_BUTTONS;
}

export function placedButtonAt(
	buttons: readonly PlacedInlineButton[] | undefined,
	screenX: number,
	screenY: number,
): PlacedInlineButton | undefined {
	return buttons?.find((entry) => entry.row === screenY && screenX >= entry.start && screenX < entry.end);
}

export function activatePlacedButton(
	placed: PlacedInlineButton | undefined,
	event: Pick<MouseEvent, "kind" | "button">,
): "press" | "hover" | undefined {
	if (!placed) return undefined;
	if (event.kind === "down" && event.button === "left") {
		placed.button.onPress();
		return "press";
	}
	if (event.kind === "move" && event.button === "none" && placed.button.onHover) {
		placed.button.onHover();
		return "hover";
	}
	return undefined;
}
