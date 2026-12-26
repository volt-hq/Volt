import type { ScrollView } from "./components/scroll-view.ts";
import { allocateStackSizes, visibleStackEntries } from "./components/stack.ts";
import { getLayoutNode, type ListLayoutState, type Scrollable } from "./layout-node.ts";
import { compositeImageSequence, compositeLayoutLine } from "./line-compositor.ts";
import type { ImagePlacement, RenderFrame } from "./render-frame.ts";
import { cropImageLine, getImageMetadata, isImageLine } from "./terminal-image.ts";
import { type Component, CURSOR_MARKER } from "./tui.ts";
import { extractAnsiCode, getGraphemeCellRange, sliceByColumn, visibleWidth } from "./utils.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const MAX_LAYOUT_PASSES = 8;
const IMAGE_STRIP_CACHE_SIZE = 8;

interface CachedStrippedImageLine {
	readonly line: string;
	readonly sequence: string;
	readonly result: string;
}

const stripImageCache: CachedStrippedImageLine[] = [];
let stripImageCacheNext = 0;

function stripExactImageSequence(line: string, sequence: string): string {
	if (line === sequence) return "";
	for (let i = 0; i < stripImageCache.length; i++) {
		const entry = stripImageCache[i]!;
		if (entry.line === line && entry.sequence === sequence) return entry.result;
	}
	const result = line.replace(sequence, "");
	const entry: CachedStrippedImageLine = { line, sequence, result };
	if (stripImageCache.length < IMAGE_STRIP_CACHE_SIZE) {
		stripImageCache.push(entry);
	} else {
		stripImageCache[stripImageCacheNext] = entry;
		stripImageCacheNext = (stripImageCacheNext + 1) % IMAGE_STRIP_CACHE_SIZE;
	}
	return result;
}

export interface LayoutRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: LayoutRect;
	clip: LayoutRect;
	children: LayoutBox[];
	parent?: LayoutBox;
	lines?: readonly string[];
	images?: readonly ImagePlacement[];
	lineOffset?: number;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
	scrollContentImages?: readonly ImagePlacement[];
	/** Virtualized list whose visible rows are this box's `lines`, starting `lineOffset` lines above the viewport. */
	list?: ListLayoutState;
	layer: number;
}

export interface LayoutFrame {
	root: LayoutBox;
	width: number;
	height: number;
	lines: string[];
	images: ImagePlacement[];
	/** The scroller that keyboard scrolling, search, and prompt navigation act on. */
	primaryScroller?: Scrollable;
}

export interface ScrollbarGeometry {
	column: number;
	trackTop: number;
	trackHeight: number;
	thumbTop: number;
	thumbHeight: number;
	maxScrollTop: number;
}

interface LayoutContext {
	viewport: { width: number; height: number };
	renderCache: Map<Component, Map<number, RenderFrame>>;
	requestRender: () => void;
	primaryScroller: Scrollable | undefined;
	geometryChanged: boolean;
}

function intersect(a: LayoutRect, b: LayoutRect): LayoutRect {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}

function renderCached(context: LayoutContext, component: Component, width: number): RenderFrame {
	const safeWidth = Math.max(1, Math.floor(width));
	let widths = context.renderCache.get(component);
	if (!widths) {
		widths = new Map<number, RenderFrame>();
		context.renderCache.set(component, widths);
	}
	let frame = widths.get(safeWidth);
	if (!frame) {
		frame = component.render(safeWidth);
		widths.set(safeWidth, frame);
	}
	return frame;
}

function measureHeight(context: LayoutContext, component: Component, width: number): number {
	const node = getLayoutNode(component);
	if (node?.type === "scroll") {
		// A scroll view is as tall as its content. Measuring the content through the pass cache lets layout reuse
		// that render; rendering the scroll view itself would render its content a second time.
		const contentWidth = node.state.getContentWidth(Math.max(1, Math.floor(width)));
		return renderCached(context, node.component, contentWidth).lines.length;
	}
	if (node?.type === "list")
		return node.state.measureHeight(node.state.getContentWidth(Math.max(1, Math.floor(width))));
	return renderCached(context, component, width).lines.length;
}

function measureWidth(context: LayoutContext, component: Component, width: number): number {
	return renderCached(context, component, width).lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
}

function withParent(box: LayoutBox, parent: LayoutBox): LayoutBox {
	box.parent = parent;
	return box;
}

function translateBox(box: LayoutBox, deltaY: number): void {
	box.rect.y += deltaY;
	for (const child of box.children) translateBox(child, deltaY);
}

function updateClips(box: LayoutBox, parentClip: LayoutRect): void {
	box.clip = intersect(parentClip, box.rect);
	for (const child of box.children) updateClips(child, box.clip);
}

function layoutComponent(
	context: LayoutContext,
	component: Component,
	x: number,
	y: number,
	width: number,
	height: number | undefined,
	clip: LayoutRect,
): LayoutBox {
	const safeWidth = Math.max(1, Math.floor(width));
	const node = getLayoutNode(component);
	if (!node) {
		const frame = renderCached(context, component, safeWidth);
		const allocatedHeight = height === undefined ? frame.lines.length : Math.max(0, Math.floor(height));
		let lineOffset = 0;
		if (frame.lines.length > allocatedHeight && allocatedHeight > 0) {
			const cursorLine = frame.lines.findIndex((line) => line.includes(CURSOR_MARKER));
			if (cursorLine >= allocatedHeight) lineOffset = cursorLine - allocatedHeight + 1;
		}
		return {
			component,
			rect: { x, y, width: safeWidth, height: allocatedHeight },
			clip: intersect(clip, { x, y, width: safeWidth, height: allocatedHeight }),
			children: [],
			lines: frame.lines,
			images: frame.images,
			lineOffset,
			layer: 0,
		};
	}

	if (node.type === "scroll") {
		const previousScrollTop = node.state.scrollTop;
		const contentWidth = node.state.getContentWidth(safeWidth);
		const childBox = layoutComponent(
			context,
			node.component,
			x,
			y - previousScrollTop,
			contentWidth,
			undefined,
			clip,
		);
		const contentHeight = childBox.rect.height;
		const viewportHeight = height === undefined ? contentHeight : Math.max(0, Math.floor(height));
		if (node.state.updateLayout(contentHeight, viewportHeight, context.requestRender)) {
			context.geometryChanged = true;
		}
		translateBox(childBox, previousScrollTop - node.state.scrollTop);
		const scrollView = node.state as ScrollView;
		if (node.state.primary || !context.primaryScroller) context.primaryScroller = scrollView;
		const rect = { x, y, width: safeWidth, height: viewportHeight };
		const childClip = intersect(clip, rect);
		const box: LayoutBox = {
			component,
			rect,
			clip: childClip,
			children: [childBox],
			scrollView,
			scrollContentLines: renderCached(context, node.component, contentWidth).lines,
			scrollContentImages: renderCached(context, node.component, contentWidth).images,
			layer: 0,
		};
		childBox.parent = box;
		updateClips(childBox, childClip);
		return box;
	}

	if (node.type === "list") {
		const contentWidth = node.state.getContentWidth(safeWidth);
		const viewportHeight =
			height === undefined ? node.state.measureHeight(contentWidth) : Math.max(0, Math.floor(height));
		const viewport = node.state.layoutViewport(contentWidth, viewportHeight, context.requestRender);
		if (node.state.primary || !context.primaryScroller) context.primaryScroller = node.state;
		const rect = { x, y, width: safeWidth, height: viewportHeight };
		return {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			lines: viewport.frame.lines,
			images: viewport.frame.images,
			lineOffset: viewport.lineOffset,
			list: node.state,
			layer: 0,
		};
	}

	const entries = visibleStackEntries(node.entries, context.viewport);
	const gapTotal = Math.max(0, entries.length - 1) * node.gap;
	if (node.type === "vstack") {
		const intrinsicHeights = entries.map((entry) =>
			typeof entry.basis === "number" && (height !== undefined || (entry.grow ?? 0) === 0)
				? entry.basis
				: measureHeight(context, entry.component, safeWidth),
		);
		const sizes = allocateStackSizes(entries, intrinsicHeights, height, node.gap);
		const naturalHeight = sizes.reduce((sum, size) => sum + size, 0) + gapTotal;
		const allocatedHeight = height === undefined ? naturalHeight : Math.max(0, Math.floor(height));
		const rect = { x, y, width: safeWidth, height: allocatedHeight };
		const box: LayoutBox = {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			layer: 0,
		};
		let childY = y;
		for (let index = 0; index < entries.length; index++) {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, x, childY, safeWidth, sizes[index]!, box.clip),
					box,
				),
			);
			childY += sizes[index]! + node.gap;
		}
		return box;
	}

	const intrinsicWidths = entries.map((entry) =>
		typeof entry.basis === "number" ? entry.basis : measureWidth(context, entry.component, safeWidth),
	);
	const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, node.gap);
	// Child heights size the row only when its height is open or its children are not stretched across it, so a
	// stretched row of a known height never renders its children just to measure them.
	const intrinsicHeight = (index: number): number =>
		measureHeight(context, entries[index]!.component, Math.max(1, widths[index]!));
	const allocatedHeight =
		height === undefined
			? entries.reduce((max, _entry, index) => Math.max(max, intrinsicHeight(index)), 0)
			: Math.max(0, height);
	const rect = { x, y, width: safeWidth, height: allocatedHeight };
	const box: LayoutBox = {
		component,
		rect,
		clip: intersect(clip, rect),
		children: [],
		layer: 0,
	};
	let childX = x;
	for (let index = 0; index < entries.length; index++) {
		const childHeight =
			node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, intrinsicHeight(index));
		let childY = y;
		if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
		else if (node.align === "end") childY += allocatedHeight - childHeight;
		const childWidth = widths[index]!;
		if (childWidth === 0) {
			box.children.push({
				component: entries[index]!.component,
				rect: { x: childX, y: childY, width: 0, height: childHeight },
				clip: { x: childX, y: childY, width: 0, height: 0 },
				children: [],
				parent: box,
				layer: 0,
			});
		} else {
			box.children.push(
				withParent(
					layoutComponent(context, entries[index]!.component, childX, childY, childWidth, childHeight, box.clip),
					box,
				),
			);
		}
		childX += childWidth + node.gap;
	}
	return box;
}

function styleScrollbarCell(line: string, column: number, totalWidth: number, style: (text: string) => string): string {
	if (isImageLine(line)) return line;

	const graphemeRange = getGraphemeCellRange(line, column);
	const start = graphemeRange?.start ?? column;
	const end = graphemeRange?.end ?? column + 1;
	const before = sliceByColumn(line, 0, start, true);
	const target = sliceByColumn(line, start, end - start, true);
	const after = sliceByColumn(line, end, Math.max(0, totalWidth - end), true);

	let targetPrefix = "";
	let targetIndex = 0;
	while (targetIndex < target.length) {
		const ansi = extractAnsiCode(target, targetIndex);
		if (!ansi) break;
		targetPrefix += ansi.code;
		targetIndex += ansi.length;
	}
	const targetText = target.slice(targetIndex) || " ".repeat(end - start);
	const beforePadding = " ".repeat(Math.max(0, start - visibleWidth(before)));
	return `${before}${beforePadding}${targetPrefix}${style(targetText)}${after}`;
}

function getBoxScroller(box: LayoutBox): Scrollable | undefined {
	return box.scrollView ?? box.list;
}

export function getScrollbarGeometry(box: LayoutBox): ScrollbarGeometry | undefined {
	const scroller = getBoxScroller(box);
	if (!scroller?.isScrollbarVisible || box.rect.width <= 0 || box.rect.height <= 0) return undefined;

	const contentHeight = box.list
		? box.list.lineCount
		: (box.children[0]?.rect.height ?? box.scrollContentLines?.length ?? 0);
	const trackHeight = box.rect.height;

	const minThumbHeight = Math.min(2, trackHeight);
	const thumbHeight = Math.max(
		minThumbHeight,
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const thumbOffset = maxScrollTop === 0 ? 0 : Math.round((scroller.scrollTop / maxScrollTop) * maxThumbTop);
	const column = box.rect.x + box.rect.width - 1;
	if (column < box.clip.x || column >= box.clip.x + box.clip.width) return undefined;

	return {
		column,
		trackTop: box.rect.y,
		trackHeight,
		thumbTop: box.rect.y + thumbOffset,
		thumbHeight,
		maxScrollTop,
	};
}

function paintScrollbar(box: LayoutBox, screen: string[], totalWidth: number): void {
	const geometry = getScrollbarGeometry(box);
	const scroller = getBoxScroller(box);
	if (!geometry || !scroller) return;

	for (let offset = 0; offset < geometry.thumbHeight; offset++) {
		const row = geometry.thumbTop + offset;
		if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
		screen[row] = styleScrollbarCell(screen[row] ?? "", geometry.column, totalWidth, scroller.scrollbarStyle);
	}
}

function paintBox(box: LayoutBox, screen: string[], totalWidth: number, screenImages: ImagePlacement[]): void {
	if (box.lines) {
		const offset = box.lineOffset ?? 0;
		const firstRow = Math.max(box.rect.y, box.clip.y, 0);
		const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
		for (let row = firstRow; row < lastRow; row++) {
			const sourceRow = offset + row - box.rect.y;
			const sourceLine = box.lines[sourceRow];
			if (sourceLine === undefined) continue;
			let line = sourceLine.startsWith("\x1b]133;") ? sourceLine.replace(OSC133_ZONE_PREFIX, "") : sourceLine;
			let hasExactImageAnchor = false;
			for (const image of box.images ?? []) {
				if (!image.exactSequence || image.anchor !== sourceRow) continue;
				hasExactImageAnchor = true;
				line = stripExactImageSequence(line, image.sequence);
			}
			if (!hasExactImageAnchor) {
				const metadata = getImageMetadata(line);
				if (metadata) {
					const clipBottom = Math.min(screen.length, box.clip.y + box.clip.height);
					const visibleRows = Math.min(metadata.rows, clipBottom - row);
					if (visibleRows < metadata.rows) line = cropImageLine(line, 0, visibleRows);
				}
			}
			// Fast path: a full-width box painting onto an untouched row can use the
			// source line reference directly. Compositing here would rebuild the row
			// string through ANSI/grapheme segmentation every frame.
			if (box.rect.x === 0 && box.rect.width >= totalWidth && !screen[row]) {
				screen[row] = line;
			} else {
				screen[row] = compositeLayoutLine(screen[row] ?? "", line, box.rect.x, box.rect.width, totalWidth);
			}
		}

		for (const image of box.images ?? []) {
			const imageTop = box.rect.y + image.top - offset;
			const imageBottom = imageTop + image.rows;
			const visibleTop = Math.max(imageTop, box.clip.y, 0);
			const visibleBottom = Math.min(imageBottom, box.clip.y + box.clip.height, screen.length);
			if (visibleBottom <= visibleTop) continue;

			const hiddenRows = visibleTop - imageTop;
			const visibleRows = visibleBottom - visibleTop;
			const anchorRow = box.rect.y + image.anchor - offset;
			const drawRow = hiddenRows > 0 ? visibleTop : anchorRow;
			if (drawRow < visibleTop || drawRow >= visibleBottom) continue;
			const sequence =
				hiddenRows > 0 || visibleRows < image.rows
					? cropImageLine(image.sequence, hiddenRows, visibleRows)
					: image.sequence;
			const left = box.rect.x + image.left;
			if (image.exactSequence) {
				screen[drawRow] = compositeImageSequence(
					screen[drawRow] ?? "",
					sequence,
					left,
					Math.min(image.columns, Math.max(0, totalWidth - left)),
					totalWidth,
				);
			}
			screenImages.push({
				...image,
				top: visibleTop,
				anchor: drawRow,
				left,
				rows: visibleRows,
				sequence,
			});
		}
	}
	for (const child of box.children) paintBox(child, screen, totalWidth, screenImages);

	if (box.scrollView && box.scrollContentLines) {
		paintTopCroppedImageLine(
			box,
			box.scrollContentLines,
			box.scrollContentImages,
			box.scrollView.scrollTop,
			screen,
			totalWidth,
		);
	} else if (box.list && box.lines) {
		paintTopCroppedImageLine(box, box.lines, box.images, box.lineOffset ?? 0, screen, totalWidth);
	}

	paintScrollbar(box, screen, totalWidth);
}

/**
 * Paint the visible part of a line-encoded image that starts above a scrolled viewport. Its anchor line is not
 * painted, so the image is cropped and drawn on the viewport's first row.
 */
function paintTopCroppedImageLine(
	box: LayoutBox,
	contentLines: readonly string[],
	contentImages: readonly ImagePlacement[] | undefined,
	hiddenTop: number,
	screen: string[],
	totalWidth: number,
): void {
	if (hiddenTop <= 0 || box.rect.height <= 0) return;
	const structuredTopCropAnchors = new Set(
		(contentImages ?? [])
			.filter((image) => image.exactSequence && image.top < hiddenTop && image.top + image.rows > hiddenTop)
			.map((image) => image.anchor),
	);
	for (let imageRow = hiddenTop - 1; imageRow >= 0; imageRow--) {
		const imageLine = contentLines[imageRow] ?? "";
		const metadata = getImageMetadata(imageLine);
		if (metadata) {
			if (!structuredTopCropAnchors.has(imageRow)) {
				const hiddenRows = hiddenTop - imageRow;
				if (hiddenRows < metadata.rows) {
					const visibleRows = Math.min(box.rect.height, metadata.rows - hiddenRows);
					const cropped = cropImageLine(imageLine, hiddenRows, visibleRows);
					screen[box.rect.y] = compositeLayoutLine(
						screen[box.rect.y] ?? "",
						cropped,
						box.rect.x,
						box.rect.width,
						totalWidth,
					);
				}
			}
			break;
		}
		if (imageLine !== "") break;
	}
}

export function renderLayoutFrame(
	root: Component,
	width: number,
	height: number,
	requestRender: () => void,
): LayoutFrame {
	const safeWidth = Math.max(1, Math.floor(width));
	const safeHeight = Math.max(1, Math.floor(height));
	for (let pass = 1; pass <= MAX_LAYOUT_PASSES; pass++) {
		const context: LayoutContext = {
			viewport: { width: safeWidth, height: safeHeight },
			renderCache: new Map(),
			requestRender,
			primaryScroller: undefined,
			geometryChanged: false,
		};
		const rootBox = layoutComponent(context, root, 0, 0, safeWidth, safeHeight, {
			x: 0,
			y: 0,
			width: safeWidth,
			height: safeHeight,
		});
		if (context.geometryChanged) {
			if (pass === MAX_LAYOUT_PASSES) {
				throw new Error(`Viewport layout did not stabilize after ${MAX_LAYOUT_PASSES} passes`);
			}
			continue;
		}
		const lines = Array.from({ length: safeHeight }, () => "");
		const images: ImagePlacement[] = [];
		paintBox(rootBox, lines, safeWidth, images);
		return {
			root: rootBox,
			width: safeWidth,
			height: safeHeight,
			lines,
			images,
			...(context.primaryScroller === undefined ? {} : { primaryScroller: context.primaryScroller }),
		};
	}
	throw new Error("Viewport layout failed to produce a frame");
}

function containsPoint(rect: LayoutRect, x: number, y: number): boolean {
	return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

/** The box a scroll view or list was laid out in. */
export function getScrollerBox(frame: LayoutFrame, scroller: Scrollable): LayoutBox | undefined {
	const visit = (box: LayoutBox): LayoutBox | undefined => {
		if (getBoxScroller(box) === scroller) return box;
		for (const child of box.children) {
			const match = visit(child);
			if (match) return match;
		}
		return undefined;
	};
	return visit(frame.root);
}

/** The boxes whose visible part covers a cell: highest layer first, then deepest first. */
export function hitTestBox(root: LayoutBox, x: number, y: number): LayoutBox[] {
	const hits: Array<{ box: LayoutBox; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) return;
		hits.push({ box, depth });
		for (const child of box.children) visit(child, depth + 1);
	};
	visit(root, 0);
	hits.sort((a, b) => b.box.layer - a.box.layer || b.depth - a.depth);
	return hits.map((hit) => hit.box);
}

/** The scroll views and lists under a cell, innermost first. */
export function getScrollersAt(frame: LayoutFrame, x: number, y: number): Scrollable[] {
	return hitTestBox(frame.root, x, y)
		.map(getBoxScroller)
		.filter((scroller) => scroller !== undefined);
}
