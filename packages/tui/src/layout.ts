import type { ScrollView } from "./components/scroll-view.ts";
import { allocateStackSizes, visibleStackEntries } from "./components/stack.ts";
import {
	getInlineButtons,
	type InlineButton,
	normalizeInlineButtons,
	type PlacedInlineButton,
	placeInlineButtons,
} from "./inline-buttons.ts";
import {
	getLayoutNode,
	type LayoutButtonsProvider,
	type ListLayoutNode,
	type ListLayoutState,
	type ListViewportRow,
	type Scrollable,
} from "./layout-node.ts";
import { compositeLayoutLine, FrameLinks } from "./line-compositor.ts";
import type { ImagePlacement, RenderFrame } from "./render-frame.ts";
import { type Component, CURSOR_MARKER } from "./tui.ts";
import { decorateCells, getGraphemeCellRange, visibleWidth } from "./utils.ts";

const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const MAX_LAYOUT_PASSES = 8;

export interface LayoutRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface CommittedWindowRow {
	readonly key: string;
	readonly windowIndex: number;
	readonly height: number;
	readonly frameStart: number;
}

export interface CommittedVisibleLine {
	readonly key: string;
	readonly offset: number;
	readonly source: string;
}

export interface CommittedScrollerSnapshot {
	readonly scroller: Scrollable;
	readonly contentWidth: number;
	readonly scrollTop: number;
	readonly frameLines: readonly string[];
	readonly rows: readonly CommittedWindowRow[];
	readonly rowByKey: ReadonlyMap<string, CommittedWindowRow>;
	readonly visibleLines: ReadonlyMap<number, CommittedVisibleLine>;
	readonly firstPaintedRow: number;
	readonly lastPaintedRow: number;
}

export interface LayoutBox {
	component: Component;
	rect: LayoutRect;
	clip: LayoutRect;
	children: LayoutBox[];
	parent?: LayoutBox;
	lines?: readonly string[];
	images?: readonly ImagePlacement[];
	localButtons?: readonly InlineButton[];
	listRowButtons?: readonly InlineButton[];
	buttons?: readonly PlacedInlineButton[];
	onPointerDown?: readonly (() => void)[];
	lineOffset?: number;
	/** Paint-time values: the backing scroller can change before the next frame. */
	scrollTop?: number;
	contentWidth?: number;
	scrollbar?: ScrollbarGeometry;
	visibleLines?: Map<number, CommittedVisibleLine>;
	/** Content origins of painted rows, in the same coordinates as the frozen scrollTop. */
	visibleRowStarts?: Map<string, number>;
	scrollerSnapshot?: CommittedScrollerSnapshot;
	scrollView?: ScrollView;
	scrollContentLines?: readonly string[];
	/** Virtualized list whose visible rows are this box's `lines`, starting `lineOffset` lines above the viewport. */
	list?: ListLayoutState;
	viewportRows?: readonly ListViewportRow[];
	cachedRowHeight?: ListLayoutNode["cachedRowHeight"];
	layer: number;
}

export interface CommittedOverlay {
	readonly bounds: LayoutRect;
	readonly buttons: readonly PlacedInlineButton[];
}

export interface FrameTargets {
	links: FrameLinks;
	overlays: Map<object, CommittedOverlay>;
	/** Right-aligned flash coverage, including padding and any clipped wide cell. */
	flashStarts?: Map<number, number>;
}

export interface LayoutFrame {
	root: LayoutBox & FrameTargets;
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
	const frame = renderCached(context, component, width);
	let max = 0;
	for (const line of frame.lines) max = Math.max(max, visibleWidth(line));
	for (const image of frame.images) max = Math.max(max, image.left + image.columns);
	return max;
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

function addPointerDown(box: LayoutBox, handler: (() => void) | undefined): void {
	if (!handler) return;
	box.onPointerDown = box.onPointerDown ? [...box.onPointerDown, handler] : [handler];
}

function resolveStructuralButtons(
	provider: LayoutButtonsProvider | undefined,
	width: number,
	height: number,
): readonly InlineButton[] | undefined {
	if (!provider || width <= 0 || height <= 0) return undefined;
	const buttons = normalizeInlineButtons(provider({ width, height }));
	return buttons.length > 0 ? buttons : undefined;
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
		const localButtons = getInlineButtons(frame);
		return {
			component,
			rect: { x, y, width: safeWidth, height: allocatedHeight },
			clip: intersect(clip, { x, y, width: safeWidth, height: allocatedHeight }),
			children: [],
			lines: frame.lines,
			images: frame.images,
			...(localButtons.length > 0 ? { localButtons } : {}),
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
		const localButtons = resolveStructuralButtons(node.buttons, safeWidth, viewportHeight);
		const box: LayoutBox = {
			component,
			rect,
			clip: childClip,
			children: [childBox],
			...(localButtons === undefined ? {} : { localButtons }),
			...(node.onPointerDown === undefined ? {} : { onPointerDown: [node.onPointerDown] }),
			scrollView,
			contentWidth,
			scrollTop: scrollView.scrollTop,
			scrollContentLines: renderCached(context, node.component, contentWidth).lines,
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
		const viewportRows = node.viewportRows();
		if (node.state.primary || !context.primaryScroller) context.primaryScroller = node.state;
		const rect = { x, y, width: safeWidth, height: viewportHeight };
		const localButtons = resolveStructuralButtons(node.buttons, safeWidth, viewportHeight);
		const rowButtons = getInlineButtons(viewport.frame);
		return {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			lines: viewport.frame.lines,
			images: viewport.frame.images,
			...(localButtons === undefined ? {} : { localButtons }),
			...(rowButtons.length > 0 ? { listRowButtons: rowButtons } : {}),
			...(node.onPointerDown === undefined ? {} : { onPointerDown: [node.onPointerDown] }),
			lineOffset: viewport.lineOffset,
			list: node.state,
			contentWidth,
			viewportRows,
			cachedRowHeight: node.cachedRowHeight,
			scrollTop: node.state.scrollTop,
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
		const localButtons = resolveStructuralButtons(node.buttons, safeWidth, allocatedHeight);
		const box: LayoutBox = {
			component,
			rect,
			clip: intersect(clip, rect),
			children: [],
			...(localButtons === undefined ? {} : { localButtons }),
			...(node.onPointerDown === undefined ? {} : { onPointerDown: [node.onPointerDown] }),
			layer: 0,
		};
		let childY = y;
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index]!;
			const childBox = withParent(
				layoutComponent(context, entry.component, x, childY, safeWidth, sizes[index]!, box.clip),
				box,
			);
			addPointerDown(childBox, entry.onPointerDown);
			box.children.push(childBox);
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
	const localButtons = resolveStructuralButtons(node.buttons, safeWidth, allocatedHeight);
	const box: LayoutBox = {
		component,
		rect,
		clip: intersect(clip, rect),
		children: [],
		...(localButtons === undefined ? {} : { localButtons }),
		...(node.onPointerDown === undefined ? {} : { onPointerDown: [node.onPointerDown] }),
		layer: 0,
	};
	let childX = x;
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		const childHeight =
			node.align === "stretch" ? allocatedHeight : Math.min(allocatedHeight, intrinsicHeight(index));
		let childY = y;
		if (node.align === "center") childY += Math.floor((allocatedHeight - childHeight) / 2);
		else if (node.align === "end") childY += allocatedHeight - childHeight;
		const childWidth = widths[index]!;
		if (childWidth === 0) {
			const childBox: LayoutBox = {
				component: entry.component,
				rect: { x: childX, y: childY, width: 0, height: childHeight },
				clip: { x: childX, y: childY, width: 0, height: 0 },
				children: [],
				parent: box,
				layer: 0,
			};
			addPointerDown(childBox, entry.onPointerDown);
			box.children.push(childBox);
		} else {
			const childBox = withParent(
				layoutComponent(context, entry.component, childX, childY, childWidth, childHeight, box.clip),
				box,
			);
			addPointerDown(childBox, entry.onPointerDown);
			box.children.push(childBox);
		}
		childX += childWidth + node.gap;
	}
	return box;
}

function getBoxScroller(box: LayoutBox): Scrollable | undefined {
	return box.scrollView ?? box.list;
}

function measureScrollbar(box: LayoutBox): ScrollbarGeometry | undefined {
	const scroller = getBoxScroller(box);
	if (!scroller?.isScrollbarVisible || box.rect.width <= 0 || box.rect.height <= 0) return undefined;

	const contentHeight = box.list ? box.list.lineCount : (box.children[0]?.rect.height ?? 0);
	const trackHeight = box.rect.height;

	const minThumbHeight = Math.min(2, trackHeight);
	const thumbHeight = Math.max(
		minThumbHeight,
		Math.min(trackHeight, Math.round((trackHeight * trackHeight) / contentHeight)),
	);
	const maxScrollTop = Math.max(0, contentHeight - trackHeight);
	const maxThumbTop = trackHeight - thumbHeight;
	const thumbOffset = maxScrollTop === 0 ? 0 : Math.round(((box.scrollTop ?? 0) / maxScrollTop) * maxThumbTop);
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

function paintScrollbar(box: LayoutBox, screen: string[]): void {
	const geometry = measureScrollbar(box);
	const scroller = getBoxScroller(box);
	if (!geometry || !scroller) return;
	box.scrollbar = geometry;

	for (let offset = 0; offset < geometry.thumbHeight; offset++) {
		const row = geometry.thumbTop + offset;
		if (row < box.clip.y || row >= box.clip.y + box.clip.height || row < 0 || row >= screen.length) continue;
		const line = screen[row] ?? "";
		const column = geometry.column;
		const range = getGraphemeCellRange(line, column);
		const padded = range ? line : line + " ".repeat(Math.max(0, column + 1 - visibleWidth(line)));
		screen[row] = decorateCells(padded, [
			{ start: range?.start ?? column, end: range?.end ?? column + 1, style: scroller.scrollbarStyle },
		]);
	}
}

function paintBox(
	box: LayoutBox,
	screen: string[],
	totalWidth: number,
	screenImages: ImagePlacement[],
	links: FrameLinks,
): void {
	let listRows: CommittedWindowRow[] | undefined;
	let listRowByKey: Map<string, CommittedWindowRow> | undefined;
	if (box.list) {
		listRows = [];
		listRowByKey = new Map();
		let frameStart = 0;
		for (const [windowIndex, entry] of (box.viewportRows ?? []).entries()) {
			const committed: CommittedWindowRow = {
				key: entry.key,
				windowIndex,
				height: entry.height,
				frameStart,
			};
			listRows.push(committed);
			listRowByKey.set(entry.key, committed);
			frameStart += entry.height;
		}
	}
	let firstPaintedRow = Number.POSITIVE_INFINITY;
	let lastPaintedRow = -1;
	if ((box.localButtons || box.listRowButtons) && box.clip.width > 0 && box.clip.height > 0) {
		const screenClip = intersect(box.clip, { x: 0, y: 0, width: totalWidth, height: screen.length });
		const placedRows =
			box.list && box.listRowButtons
				? placeInlineButtons(
						box.listRowButtons,
						box.rect.x,
						box.rect.y - (box.lineOffset ?? 0),
						box.lines?.length ?? 0,
						intersect(screenClip, {
							x: box.rect.x,
							y: box.rect.y,
							width: box.contentWidth ?? box.rect.width,
							height: box.rect.height,
						}),
					)
				: [];
		const offset = box.list ? 0 : (box.lineOffset ?? 0);
		const maxLocalRows = !box.list && box.lines ? box.lines.length : box.rect.height;
		const placedStructural = box.localButtons
			? placeInlineButtons(box.localButtons, box.rect.x, box.rect.y - offset, maxLocalRows, screenClip)
			: [];
		if (placedRows.length > 0 && placedStructural.length > 0) {
			box.buttons = [...placedRows, ...placedStructural];
		} else if (placedRows.length > 0) {
			box.buttons = placedRows;
		} else if (placedStructural.length > 0) {
			box.buttons = placedStructural;
		}
	}
	if (box.lines && box.clip.width > 0) {
		const offset = box.lineOffset ?? 0;
		const firstRow = Math.max(box.rect.y, box.clip.y, 0);
		const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
		let rowCursor = 0;
		for (let row = firstRow; row < lastRow; row++) {
			const sourceRow = offset + row - box.rect.y;
			const sourceLine = box.lines[sourceRow];
			if (sourceLine === undefined) continue;
			if (box.list && listRows) {
				while (
					rowCursor < listRows.length &&
					sourceRow >= listRows[rowCursor]!.frameStart + listRows[rowCursor]!.height
				) {
					rowCursor++;
				}
				const winRow = listRows[rowCursor];
				if (winRow && sourceRow >= winRow.frameStart) {
					const localOffset = sourceRow - winRow.frameStart;
					box.visibleLines ??= new Map();
					box.visibleRowStarts ??= new Map();
					box.visibleLines.set(row, { key: winRow.key, offset: localOffset, source: sourceLine });
					box.visibleRowStarts.set(winRow.key, (box.scrollTop ?? 0) + winRow.frameStart - offset);
					if (row < firstPaintedRow) firstPaintedRow = row;
					lastPaintedRow = row;
				}
			}
			const line = sourceLine.startsWith("\x1b]133;") ? sourceLine.replace(OSC133_ZONE_PREFIX, "") : sourceLine;
			// Fast path: a full-width box painting onto an untouched row can use the
			// source line reference directly. Compositing here would rebuild the row
			// string through ANSI/grapheme segmentation every frame.
			if (box.clip.x === 0 && box.clip.width === totalWidth && !screen[row]) {
				screen[row] = line;
				links.set(row, line, totalWidth);
			} else {
				screen[row] = compositeLayoutLine(
					screen[row] ?? "",
					line,
					box.clip.x,
					box.clip.width,
					totalWidth,
					links,
					row,
				);
			}
		}

		for (const image of box.images ?? []) {
			const imageTop = box.rect.y + image.top - offset;
			const imageBottom = imageTop + image.rows;
			const visibleTop = Math.max(imageTop, box.clip.y, 0);
			const visibleBottom = Math.min(imageBottom, box.clip.y + box.clip.height, screen.length);
			if (visibleBottom <= visibleTop) continue;

			const hiddenDelta = visibleTop - imageTop;
			const visibleRows = visibleBottom - visibleTop;
			const partial = hiddenDelta > 0 || visibleRows < image.rows;
			if (partial && image.protocol === "iterm2") continue;

			const left = box.rect.x + image.left;
			const clipLeft = Math.max(box.clip.x, 0);
			const clipRight = Math.min(box.clip.x + box.clip.width, totalWidth);
			// Protocols do not crop horizontally, so drop placements that would bleed outside box.clip.
			if (image.columns <= 0 || left < clipLeft || left + image.columns > clipRight) continue;

			screenImages.push({
				...image,
				top: visibleTop,
				left,
				columns: image.columns,
				rows: visibleRows,
				hiddenTopRows: image.hiddenTopRows + hiddenDelta,
			});
		}
	}
	if (box.list && listRows && listRowByKey) {
		box.scrollerSnapshot = {
			scroller: box.list,
			contentWidth: box.contentWidth ?? box.rect.width,
			scrollTop: box.scrollTop ?? 0,
			frameLines: box.lines ?? [],
			rows: listRows,
			rowByKey: listRowByKey,
			visibleLines: box.visibleLines ?? new Map(),
			firstPaintedRow,
			lastPaintedRow,
		};
	} else if (box.scrollView && box.scrollContentLines) {
		const contentLines = box.scrollContentLines;
		const scrollTop = box.scrollTop ?? 0;
		const rows: CommittedWindowRow[] =
			contentLines.length > 0 ? [{ key: "", windowIndex: 0, height: contentLines.length, frameStart: 0 }] : [];
		const rowByKey = new Map<string, CommittedWindowRow>();
		if (rows[0]) rowByKey.set("", rows[0]);
		const visibleLines = new Map<number, CommittedVisibleLine>();
		let scrollFirstRow = Number.POSITIVE_INFINITY;
		let scrollLastRow = -1;
		if (box.clip.width > 0) {
			const firstRow = Math.max(box.rect.y, box.clip.y, 0);
			const lastRow = Math.min(box.rect.y + box.rect.height, box.clip.y + box.clip.height, screen.length);
			for (let row = firstRow; row < lastRow; row++) {
				const lineOffset = scrollTop + row - box.rect.y;
				const source = contentLines[lineOffset];
				if (source === undefined) continue;
				visibleLines.set(row, { key: "", offset: lineOffset, source });
				if (row < scrollFirstRow) scrollFirstRow = row;
				scrollLastRow = row;
			}
		}
		box.scrollerSnapshot = {
			scroller: box.scrollView,
			contentWidth: box.contentWidth ?? box.rect.width,
			scrollTop,
			frameLines: contentLines,
			rows,
			rowByKey,
			visibleLines,
			firstPaintedRow: scrollFirstRow,
			lastPaintedRow: scrollLastRow,
		};
	}
	for (const child of box.children) paintBox(child, screen, totalWidth, screenImages, links);
	paintScrollbar(box, screen);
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
		const links = new FrameLinks();
		paintBox(rootBox, lines, safeWidth, images, links);
		return {
			root: Object.assign(rootBox, { links, overlays: new Map<object, CommittedOverlay>() }),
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

/** Highest layer first, then deepest first. Optionally bound the run until the hit set can change. */
export function hitTestBox(root: LayoutBox, x: number, y: number, run?: { end: number }): LayoutBox[] {
	const hits: Array<{ box: LayoutBox; depth: number }> = [];
	const visit = (box: LayoutBox, depth: number): void => {
		if (!containsPoint(box.clip, x, y)) {
			if (run && box.clip.x > x && y >= box.clip.y && y < box.clip.y + box.clip.height) {
				run.end = Math.min(run.end, box.clip.x);
			}
			return;
		}
		if (run) run.end = Math.min(run.end, box.clip.x + box.clip.width);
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
