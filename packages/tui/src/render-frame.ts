import { getInlineButtons, type InlineButton, withInlineButtons } from "./inline-buttons.ts";
import { visibleWidth } from "./utils.ts";

function attachButtons(frame: RenderFrame, buttons: readonly InlineButton[]): RenderFrame {
	return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
}

export interface ImagePlacementRenderOptions {
	/** Kitty only: emit a placement-only command (`a=p`) instead of transmitting image bytes. */
	readonly placementOnly?: boolean;
	/** Kitty only: allow terminal cursor advance after placement. Defaults to false. */
	readonly moveCursor?: boolean;
}

export interface ImagePlacement {
	/** First row occupied by the image, relative to the rendered lines. */
	readonly top: number;
	/** First occupied terminal column. */
	readonly left: number;
	readonly columns: number;
	readonly rows: number;
	readonly protocol: "kitty" | "iterm2" | "sixel";
	/** Stable identifier used for Kitty placement reuse/cleanup and resource tracking. */
	readonly imageId?: number;
	/** Rows clipped off the top of the source image by viewport scrolling or slicing. */
	readonly hiddenTopRows: number;
	/** Stable identity token that changes only when source bytes, dimensions, or quality change. */
	readonly contentKey: unknown;
	/** Estimated wire payload bytes (used for Kitty offscreen cache eviction). */
	readonly transmissionBytes?: number;
	/** Estimated decoded pixel bytes (used for Kitty offscreen cache eviction). */
	readonly decodedBytes?: number;
	/** Materialize protocol escape bytes for `[hiddenTopRows, hiddenTopRows + rows)` at terminal write time. */
	readonly renderSequence: (
		hiddenTopRows: number,
		visibleRows: number,
		options?: ImagePlacementRenderOptions,
	) => string | null;
}

/** Complete component render output. Lines hold plain/styled text; images are always out-of-band. */
export interface RenderFrame {
	readonly lines: readonly string[];
	readonly images: readonly ImagePlacement[];
}

export function createRenderFrame(lines: readonly string[], images: readonly ImagePlacement[] = []): RenderFrame {
	return { lines, images };
}

export function imagePlacementsEqual(a: ImagePlacement, b: ImagePlacement): boolean {
	return (
		a.top === b.top &&
		a.left === b.left &&
		a.columns === b.columns &&
		a.rows === b.rows &&
		a.protocol === b.protocol &&
		a.imageId === b.imageId &&
		a.hiddenTopRows === b.hiddenTopRows &&
		a.contentKey === b.contentKey
	);
}

export function imagePlacementListsEqual(a: readonly ImagePlacement[], b: readonly ImagePlacement[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!imagePlacementsEqual(a[i]!, b[i]!)) return false;
	}
	return true;
}

export function translateRenderFrame(frame: RenderFrame, rows: number, columns: number): RenderFrame {
	if (rows === 0 && columns === 0) return frame;
	const sourceButtons = getInlineButtons(frame);
	const buttons =
		sourceButtons.length > 0
			? sourceButtons.map((button) => ({
					...button,
					x: button.x + columns,
					y: button.y + rows,
				}))
			: sourceButtons;
	return attachButtons(
		createRenderFrame(
			frame.lines,
			frame.images.map((image) => ({
				...image,
				top: image.top + rows,
				left: image.left + columns,
			})),
		),
		buttons,
	);
}

/** Concatenate frames vertically and translate every image and inline button by its output row. */
export function concatRenderFrames(frames: readonly RenderFrame[], gap = 0): RenderFrame {
	const safeGap = Math.max(0, Math.floor(gap));
	const lines: string[] = [];
	const images: ImagePlacement[] = [];
	const buttons: InlineButton[] = [];
	for (const [index, frame] of frames.entries()) {
		if (index > 0) {
			for (let row = 0; row < safeGap; row++) lines.push("");
		}
		const top = lines.length;
		// A spread passes every line as a call argument and throws RangeError for large frames.
		for (const line of frame.lines) lines.push(line);
		for (const image of frame.images) {
			images.push({ ...image, top: image.top + top });
		}
		for (const button of getInlineButtons(frame)) {
			if (button.y < frame.lines.length) {
				buttons.push({ ...button, y: button.y + top });
			}
		}
	}
	return attachButtons(createRenderFrame(lines, images), buttons);
}

/**
 * Slice frame rows and clip placements and inline buttons to the visible range.
 * iTerm2 placements are dropped when partially clipped because OSC 1337 cannot crop vertically.
 */
export function sliceRenderFrame(frame: RenderFrame, start: number, end = frame.lines.length): RenderFrame {
	const safeStart = Math.max(0, Math.min(frame.lines.length, Math.floor(start)));
	const safeEnd = Math.max(safeStart, Math.min(frame.lines.length, Math.floor(end)));
	const lines = frame.lines.slice(safeStart, safeEnd);
	const images: ImagePlacement[] = [];
	for (const image of frame.images) {
		const visibleTop = Math.max(safeStart, image.top);
		const visibleBottom = Math.min(safeEnd, image.top + image.rows);
		if (visibleBottom <= visibleTop) continue;

		const hiddenDelta = visibleTop - image.top;
		const visibleRows = visibleBottom - visibleTop;
		const partial = hiddenDelta > 0 || visibleRows < image.rows;
		if (partial && image.protocol === "iterm2") continue;

		images.push({
			...image,
			top: visibleTop - safeStart,
			rows: visibleRows,
			hiddenTopRows: image.hiddenTopRows + hiddenDelta,
		});
	}
	const buttons: InlineButton[] = [];
	for (const button of getInlineButtons(frame)) {
		if (button.y >= safeStart && button.y < safeEnd) {
			buttons.push({ ...button, y: button.y - safeStart });
		}
	}
	return attachButtons(createRenderFrame(lines, images), buttons);
}

/** Insert or replace complete rows while translating placements and inline buttons below an image-safe edit boundary. */
export function spliceRenderFrameRows(
	frame: RenderFrame,
	start: number,
	deleteCount: number,
	insert: RenderFrame = createRenderFrame([]),
): RenderFrame {
	const safeStart = Math.max(0, Math.min(frame.lines.length, Math.floor(start)));
	const safeDeleteCount = Math.max(0, Math.min(frame.lines.length - safeStart, Math.floor(deleteCount)));
	const deleteEnd = safeStart + safeDeleteCount;
	const delta = insert.lines.length - safeDeleteCount;
	const images: ImagePlacement[] = insert.images.map((image) => ({
		...image,
		top: image.top + safeStart,
	}));

	for (const image of frame.images) {
		const imageEnd = image.top + image.rows;
		if (safeDeleteCount === 0 && safeStart > image.top && safeStart < imageEnd) {
			throw new Error(`Render-frame row insertion splits an image at row ${safeStart}`);
		}
		const intersectsDeletion = safeDeleteCount > 0 && image.top < deleteEnd && imageEnd > safeStart;
		if (intersectsDeletion) {
			if (safeStart <= image.top && deleteEnd >= imageEnd) continue;
			throw new Error(`Render-frame row deletion splits an image at rows ${safeStart}-${deleteEnd}`);
		}
		images.push(image.top >= deleteEnd ? { ...image, top: image.top + delta } : { ...image });
	}

	const buttons: InlineButton[] = [];
	const existingButtons = getInlineButtons(frame);
	for (const button of existingButtons) {
		if (button.y < safeStart) buttons.push(button);
	}
	for (const button of getInlineButtons(insert)) {
		if (button.y < insert.lines.length) {
			buttons.push({ ...button, y: button.y + safeStart });
		}
	}
	for (const button of existingButtons) {
		if (button.y >= deleteEnd) {
			buttons.push({ ...button, y: button.y + delta });
		}
	}

	images.sort((left, right) => left.top - right.top || left.left - right.left);
	return attachButtons(
		createRenderFrame([...frame.lines.slice(0, safeStart), ...insert.lines, ...frame.lines.slice(deleteEnd)], images),
		buttons,
	);
}

/** Replace line text without changing row count, image positions, or inline buttons. */
export function mapRenderFrameLines(frame: RenderFrame, mapLine: (line: string, row: number) => string): RenderFrame {
	return attachButtons(
		createRenderFrame(
			frame.lines.map(mapLine),
			frame.images.map((image) => ({ ...image })),
		),
		getInlineButtons(frame),
	);
}

/** Prefix every row and translate image and inline button columns by the prefix's visible width. */
export function prefixRenderFrame(frame: RenderFrame, prefix: string): RenderFrame {
	if (!prefix) return frame;
	const prefixWidth = visibleWidth(prefix);
	const sourceButtons = getInlineButtons(frame);
	const buttons =
		sourceButtons.length > 0
			? sourceButtons.map((button) => ({ ...button, x: button.x + prefixWidth }))
			: sourceButtons;
	return attachButtons(
		createRenderFrame(
			frame.lines.map((line) => `${prefix}${line}`),
			frame.images.map((image) => ({ ...image, left: image.left + prefixWidth })),
		),
		buttons,
	);
}

/** Add blank rows around a frame and translate placements by the top padding. */
export function padRenderFrameRows(frame: RenderFrame, top: number, bottom: number): RenderFrame {
	const safeTop = Math.max(0, Math.floor(top));
	const safeBottom = Math.max(0, Math.floor(bottom));
	return concatRenderFrames([
		createRenderFrame(Array.from({ length: safeTop }, () => "")),
		frame,
		createRenderFrame(Array.from({ length: safeBottom }, () => "")),
	]);
}
