import { HeightIndex } from "../height-index.ts";
import {
	LAYOUT_NODE,
	type LayoutButtonsProvider,
	type ListLayoutNode,
	type ListLayoutState,
	type ListRowInfo,
	type ListViewport,
	type ListViewportRow,
	type ScrollViewScrollbar,
	type ScrollViewScrollToOptions,
} from "../layout-node.ts";
import {
	concatRenderFrames,
	createRenderFrame,
	mapRenderFrameLines,
	type RenderFrame,
	sliceRenderFrame,
} from "../render-frame.ts";
import { getImageRenderGeneration } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { ScrollbarVisibility } from "./scrollbar.ts";

export interface VirtualListRow {
	/** Stable identity. Scroll anchoring and cached heights follow the key across `setRows` calls. */
	readonly key: string;
	readonly component: Component;
	/**
	 * The row's content changes without `markDirty`, e.g. a streaming message. A live row re-renders on every
	 * layout and keeps only the height from its latest render. Default false.
	 */
	readonly live?: boolean;
	/** The row starts a user prompt: prompt navigation stops at its first line. Default false. */
	readonly prompt?: boolean;
}

export interface VirtualListOptions {
	follow?: "none" | "end";
	primary?: boolean;
	overscroll?: "chain" | "contain";
	scrollbar?: ScrollViewScrollbar;
	scrollbarStyle?: (text: string) => string;
	scrollbarHideDelayMs?: number;
	/** Height assumed for a row until it is first measured. Default 1. */
	estimatedRowHeight?: number;
	/** Rendered lines kept in the row frame cache. Row heights are always kept. Default 10000. */
	frameCacheLines?: number;
	/** Time one idle batch may spend measuring rows that only have estimated heights. Default 8 ms. */
	idleBatchMs?: number;
	buttons?: LayoutButtonsProvider;
	onPointerDown?: () => void;
}

interface RowState {
	readonly key: string;
	component: Component;
	live: boolean;
	prompt: boolean;
	revision: number;
	/**
	 * Exact heights by content width, valid until the row is marked dirty. A live row keeps only the width of its
	 * latest render, since its content may have changed since any earlier one.
	 */
	readonly heights: Map<number, number>;
	frame: RenderFrame | undefined;
	frameWidth: number;
}

/** Widths whose exact heights a row keeps, so resizing back and forth does not re-measure. */
const MAX_HEIGHT_WIDTHS = 4;
/** Dirty rows measured during one layout; the rest are measured in idle batches. */
const MAX_LAYOUT_DIRTY_ROWS = 256;

/**
 * A scrollable list of keyed rows of varying height that renders only the rows in view.
 *
 * Row heights live in a prefix-sum index at the laid-out width. Rows in view re-render on every layout, so what
 * the viewport shows is always current. Off-screen rows keep their cached frame and their heights at every measured
 * width until `markDirty`, `markAllDirty`, or a component change through `setRows`, so callers mark a row dirty
 * whenever its content changes to keep line counts, scroll positions, and line reads exact. Rows whose content
 * changes continuously are marked `live` instead: they re-render on every layout, in view or not, and never reuse a
 * height from an earlier render at another width.
 *
 * The scroll position is an anchor (row key and line offset): height changes above the anchor do not move the
 * view, and follow-end keeps the tail in view as it grows. After a width change or `markAllDirty`, rows near the
 * anchor are measured first and the rest keep their previous heights as estimates until idle batches refine them.
 *
 * Rendered frames depend on the terminal's image support and cell size. When either changes, the list invalidates
 * every row before it reads a frame again, whether or not the change reached it through `invalidate`.
 */
export class VirtualList implements Component, ListLayoutState {
	readonly overscroll: "chain" | "contain";
	private readonly followEnd: boolean;
	private currentPrimary: boolean;
	private readonly scrollbarVisibility: ScrollbarVisibility;
	private readonly estimatedRowHeight: number;
	private readonly frameCacheLines: number;
	private readonly idleBatchMs: number;
	private readonly buttons: LayoutButtonsProvider | undefined;
	private readonly onPointerDown: (() => void) | undefined;

	private rows: RowState[] = [];
	private readonly keyIndex = new Map<string, number>();
	private readonly index = new HeightIndex();
	/** Content width the height index describes; undefined until the first layout. */
	private width: number | undefined;
	private currentViewportHeight = 0;

	private anchor: RowState | undefined;
	private anchorOffset = 0;
	private followingEnd: boolean;
	private followSuppressedAtEnd = false;
	private endRequested = false;

	/** Rows marked dirty one by one, measured at the next layout. */
	private readonly pendingRows = new Set<RowState>();
	/** Rows marked `live`, re-rendered on every layout. */
	private readonly liveRows = new Set<RowState>();
	/** Rows holding a cached frame, least recently used first. */
	private readonly frameCache = new Set<RowState>();
	private cachedLines = 0;
	private lastViewportRows: readonly ListViewportRow[] = [];

	private requestRenderCallback: (() => void) | undefined;
	private idleTimer: NodeJS.Timeout | undefined;
	private refineUp = -1;
	private refineDown = 0;
	/** Leading rows known to have exact heights at `width`; line positions within them are final. */
	private exactRows = 0;
	/** Image render generation the cached frames and heights were rendered at. */
	private imageGeneration = getImageRenderGeneration();
	private disposed = false;

	constructor(rows: readonly VirtualListRow[] = [], options: VirtualListOptions = {}) {
		this.followEnd = (options.follow ?? "none") === "end";
		this.followingEnd = this.followEnd;
		this.currentPrimary = options.primary ?? false;
		this.overscroll = options.overscroll ?? "chain";
		this.scrollbarVisibility = new ScrollbarVisibility({
			mode: options.scrollbar,
			style: options.scrollbarStyle,
			hideDelayMs: options.scrollbarHideDelayMs,
			requestRender: () => this.requestRenderCallback?.(),
		});
		this.estimatedRowHeight = Math.max(0, Math.floor(options.estimatedRowHeight ?? 1));
		this.frameCacheLines = Math.max(0, Math.floor(options.frameCacheLines ?? 10_000));
		this.idleBatchMs = Math.max(0, options.idleBatchMs ?? 8);
		this.buttons = options.buttons;
		this.onPointerDown = options.onPointerDown;
		this.setRows(rows);
	}

	// --- Rows -----------------------------------------------------------------------------------------------

	get rowCount(): number {
		return this.rows.length;
	}

	/**
	 * Replace the rows, matching existing rows by key. A row whose component or `live` flag changed is re-measured;
	 * a removed anchor row moves the anchor to the next remaining row.
	 */
	setRows(rows: readonly VirtualListRow[]): void {
		const previous = this.rows;
		const byKey = new Map<string, RowState>();
		for (const row of previous) byKey.set(row.key, row);

		const next: RowState[] = [];
		const seen = new Set<string>();
		let appendOnly = rows.length >= previous.length;
		let changed = rows.length !== previous.length;
		let componentChanged = false;
		for (const [position, row] of rows.entries()) {
			if (seen.has(row.key)) throw new Error(`Duplicate VirtualList row key: ${row.key}`);
			seen.add(row.key);
			const live = row.live ?? false;
			let state = byKey.get(row.key);
			if (!state) {
				state = {
					key: row.key,
					component: row.component,
					live,
					prompt: row.prompt ?? false,
					revision: 0,
					heights: new Map(),
					frame: undefined,
					frameWidth: 0,
				};
				this.pendingRows.add(state);
				if (live) this.liveRows.add(state);
			} else if (state.component !== row.component || state.live !== live) {
				state.component = row.component;
				state.live = live;
				if (live) this.liveRows.add(state);
				else this.liveRows.delete(state);
				this.invalidateRow(state);
				componentChanged = true;
			}
			state.prompt = row.prompt ?? false;
			if (previous[position] !== state) {
				changed = true;
				this.lowerExactRows(position);
				if (position < previous.length) appendOnly = false;
			}
			next.push(state);
		}
		if (!changed) {
			if (componentChanged) this.requestRenderCallback?.();
			return;
		}

		for (const row of previous) {
			if (seen.has(row.key)) continue;
			this.pendingRows.delete(row);
			this.liveRows.delete(row);
			this.dropFrame(row);
		}
		if (this.anchor && !seen.has(this.anchor.key)) {
			this.anchor = this.nextSurvivingRow(previous, this.keyIndex.get(this.anchor.key) ?? 0, seen);
			this.anchorOffset = 0;
		}

		if (appendOnly) {
			for (let position = previous.length; position < next.length; position++) {
				const row = next[position]!;
				this.keyIndex.set(row.key, position);
				this.index.push(this.estimateHeight(row, this.estimatedRowHeight));
			}
		} else {
			const heights = next.map((row) => {
				const position = this.keyIndex.get(row.key);
				return this.estimateHeight(
					row,
					position === undefined ? this.estimatedRowHeight : this.index.get(position),
				);
			});
			this.keyIndex.clear();
			for (const [position, row] of next.entries()) this.keyIndex.set(row.key, position);
			this.index.reset(heights);
		}
		this.rows = next;
		this.restartRefinement();
		this.requestRenderCallback?.();
	}

	/** Re-render one row at the next layout after its content changed. Unknown keys are ignored. */
	markDirty(key: string): void {
		const position = this.keyIndex.get(key);
		if (position === undefined) return;
		this.invalidateRow(this.rows[position]!);
		this.requestRenderCallback?.();
	}

	/**
	 * Re-measure every row. Rows near the anchor are measured at the next layout; the rest keep their current
	 * heights as estimates until idle batches refine them.
	 */
	markAllDirty(): void {
		for (const row of this.rows) {
			row.heights.clear();
			this.dropFrame(row);
		}
		this.pendingRows.clear();
		this.exactRows = 0;
		this.restartRefinement();
		this.requestRenderCallback?.();
	}

	invalidate(): void {
		this.imageGeneration = getImageRenderGeneration();
		for (const row of this.rows) row.component.invalidate();
		this.markAllDirty();
	}

	dispose(): void {
		this.disposed = true;
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
		this.scrollbarVisibility.hide();
	}

	// --- Line access -----------------------------------------------------------------------------------------

	/**
	 * Content lines at the last laid-out width. Rows not yet measured at that width count with estimated heights,
	 * so the count can change as idle batches refine them.
	 */
	get lineCount(): number {
		return this.width === undefined ? 0 : this.index.total;
	}

	/**
	 * One content line at the last laid-out width. Every row up to the one holding the line is measured first, so
	 * the positions of lines read this way do not shift until a row above them changes.
	 */
	lineAt(line: number): string | undefined {
		this.syncImageGeneration();
		const located = this.locateMeasuredLine(line);
		return located?.frame.lines[located.offset];
	}

	/** Content lines `[start, end)` at the last laid-out width, with their image placements. Measures like `lineAt`. */
	renderRange(start: number, end: number): RenderFrame {
		this.syncImageGeneration();
		const width = this.width;
		const safeStart = Number.isFinite(start) ? Math.max(0, Math.floor(start)) : 0;
		// Not `index.total`: it still counts estimated heights, while the loop below measures each row it reads.
		const safeEnd = Number.isFinite(end) ? Math.floor(end) : Number.POSITIVE_INFINITY;
		const first = safeEnd > safeStart ? this.locateMeasuredLine(safeStart) : undefined;
		if (width === undefined || !first) return createRenderFrame([]);
		const firstRowStart = safeStart - first.offset;
		const frames = [first.frame];
		let covered = firstRowStart + first.frame.lines.length;
		for (let position = first.position + 1; position < this.rows.length && covered < safeEnd; position++) {
			const frame = this.rowFrame(this.rows[position]!, width);
			frames.push(frame);
			covered += frame.lines.length;
		}
		return sliceRenderFrame(concatRenderFrames(frames), first.offset, Math.min(safeEnd, covered) - firstRowStart);
	}

	/** The row at `position`, without rendering it. */
	rowAt(position: number): ListRowInfo | undefined {
		const row = Number.isInteger(position) ? this.rows[position] : undefined;
		if (!row) return undefined;
		return {
			key: row.key,
			start: this.width === undefined ? 0 : this.index.prefix(position),
			prompt: row.prompt,
			revision: row.revision,
		};
	}

	/** Position of the row with `key`, if the list holds it. */
	rowPosition(key: string): number | undefined {
		return this.keyIndex.get(key);
	}

	/** The row at `position` rendered at the last laid-out width. Measures only that row. */
	renderRowAt(position: number): RenderFrame | undefined {
		const row = Number.isInteger(position) ? this.rows[position] : undefined;
		if (!row || this.width === undefined) return undefined;
		this.syncImageGeneration();
		return this.rowFrame(row, this.width);
	}

	/**
	 * Row and line offset holding content line `line` at the last laid-out width, without measuring: rows not yet
	 * measured count with estimated heights, as in `scrollTop`.
	 */
	locateLine(line: number): { position: number; offset: number } | undefined {
		if (this.width === undefined || !Number.isFinite(line) || line < 0) return undefined;
		const target = Math.floor(line);
		if (target >= this.index.total) return undefined;
		const position = this.index.find(target);
		return position < 0 ? undefined : { position, offset: target - this.index.prefix(position) };
	}

	/** Every row rendered at `width`, for callers that need the whole content. */
	render(width: number): RenderFrame {
		this.syncImageGeneration();
		const safeWidth = Math.max(1, Math.floor(width));
		const contentWidth = this.getContentWidth(safeWidth);
		const frame = concatRenderFrames(this.rows.map((row) => this.rowFrame(row, contentWidth)));
		return contentWidth === safeWidth ? frame : mapRenderFrameLines(frame, (line) => `${line} `);
	}

	// --- Scrolling --------------------------------------------------------------------------------------------

	get scrollTop(): number {
		const maxScrollTop = this.maxScrollTop;
		if (this.followingEnd) return maxScrollTop;
		const position = this.anchorPosition();
		if (position === undefined) return 0;
		return Math.max(0, Math.min(maxScrollTop, this.index.prefix(position) + this.anchorOffset));
	}

	get viewportHeight(): number {
		return this.currentViewportHeight;
	}

	get primary(): boolean {
		return this.currentPrimary;
	}

	setPrimary(primary: boolean): void {
		if (primary === this.currentPrimary) return;
		this.currentPrimary = primary;
		this.requestRenderCallback?.();
	}

	get isFollowingEnd(): boolean {
		return this.followingEnd;
	}

	get scrollbar(): ScrollViewScrollbar {
		return this.scrollbarVisibility.mode;
	}

	get scrollbarStyle(): (text: string) => string {
		return this.scrollbarVisibility.style;
	}

	get isScrollbarVisible(): boolean {
		return this.scrollbarVisibility.isVisible(this.lineCount, this.currentViewportHeight);
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		if (!this.scrollbarVisibility.setMode(scrollbar, this.isOverflowing)) return;
		this.requestRenderCallback?.();
	}

	setScrollbarActive(active: boolean): void {
		this.scrollbarVisibility.setActive(active, this.isOverflowing);
	}

	getContentWidth(width: number): number {
		return this.scrollbarVisibility.getContentWidth(width);
	}

	scrollTo(scrollTop: number, options: ScrollViewScrollToOptions = {}): void {
		const current = this.scrollTop;
		const requested = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : current;
		const maxScrollTop = this.maxScrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, requested));
		const nextFollowSuppressedAtEnd = options.disableFollow === true && next === maxScrollTop;
		const nextFollowingEnd = !nextFollowSuppressedAtEnd && this.followEnd && next === maxScrollTop;
		if (
			next === current &&
			nextFollowingEnd === this.followingEnd &&
			nextFollowSuppressedAtEnd === this.followSuppressedAtEnd
		) {
			return;
		}
		this.setAnchorAt(next);
		this.followingEnd = nextFollowingEnd;
		this.followSuppressedAtEnd = nextFollowSuppressedAtEnd;
		if (next !== maxScrollTop) this.endRequested = false;
		if (next !== current) this.scrollbarVisibility.markActivity(this.isOverflowing);
		this.requestRenderCallback?.();
	}

	scrollBy(lines: number): number {
		const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
		if (requested === 0) return 0;
		const width = this.width;
		const last = this.rows.length - 1;
		const height = this.currentViewportHeight;
		const wasFollowingEnd = this.followingEnd;
		let moved = 0;
		let atEnd = true;
		if (width === undefined || last < 0) {
			this.setAnchorAt(0);
		} else {
			// Walk from the first line in view rather than resolving `scrollTop + lines` through the height index:
			// rows the walk crosses may only have estimated heights, so each one is measured first.
			const measure = (position: number): number => this.rowHeight(this.rows[position]!, width);
			let [position, offset] = this.viewStart(last, height, measure);
			offset += requested;
			while (offset < 0 && position > 0) offset += measure(--position);
			while (position < last && offset >= measure(position)) offset -= measure(position++);
			moved = requested;
			if (offset < 0) {
				moved -= offset;
				offset = 0;
			}
			let below = -offset;
			for (let next = position; next <= last && below <= height; next++) below += measure(next);
			atEnd = below <= height;
			if (below < height) {
				// Past the end: stop where the last line is at the bottom.
				if (requested > 0) moved = Math.max(0, moved - (height - below));
				[position, offset] = this.fillFromEnd(last, height, measure);
			}
			this.anchor = this.rows[position];
			this.anchorOffset = offset;
		}
		this.followingEnd = this.followEnd && atEnd;
		this.followSuppressedAtEnd = false;
		if (!atEnd) this.endRequested = false;
		if (moved !== 0) this.scrollbarVisibility.markActivity(this.isOverflowing);
		if (moved !== 0 || this.followingEnd !== wasFollowingEnd) this.requestRenderCallback?.();
		return requested - moved;
	}

	scrollToStart(): void {
		const nextFollowingEnd = this.followEnd && !this.isOverflowing;
		const changed = this.scrollTop !== 0 || this.followingEnd !== nextFollowingEnd;
		this.setAnchorAt(0);
		this.followingEnd = nextFollowingEnd;
		this.followSuppressedAtEnd = false;
		this.endRequested = false;
		if (changed) {
			this.scrollbarVisibility.markActivity(this.isOverflowing);
			this.requestRenderCallback?.();
		}
	}

	scrollToEnd(): void {
		const changed = this.scrollTop !== this.maxScrollTop || this.followingEnd !== this.followEnd;
		this.setAnchorAt(this.maxScrollTop);
		this.followingEnd = this.followEnd;
		this.followSuppressedAtEnd = false;
		// Rows above the end may only have estimated heights, so the next layout fills the viewport from the tail.
		this.endRequested = true;
		if (changed) {
			this.scrollbarVisibility.markActivity(this.isOverflowing);
			this.requestRenderCallback?.();
		}
	}

	// --- Layout -----------------------------------------------------------------------------------------------

	measureHeight(width: number): number {
		this.syncImageGeneration();
		const safeWidth = Math.max(1, Math.floor(width));
		let total = 0;
		for (const row of this.rows) {
			const exact = row.live ? undefined : row.heights.get(safeWidth);
			total += exact ?? this.renderRow(row, safeWidth).lines.length;
		}
		return total;
	}

	layoutViewport(width: number, viewportHeight: number, requestRender: () => void): ListViewport {
		const safeWidth = Math.max(1, Math.floor(width));
		this.requestRenderCallback = requestRender;
		this.syncImageGeneration();
		this.syncWidth(safeWidth);
		this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
		const height = this.currentViewportHeight;

		// Every row this layout reads renders once: the rows in view, live rows, and dirty rows within the budget.
		const frames = new Map<RowState, RenderFrame>();
		const fresh = (position: number): RenderFrame => {
			const row = this.rows[position]!;
			let frame = frames.get(row);
			if (!frame) {
				frame = this.renderRow(row, safeWidth);
				frames.set(row, frame);
			}
			return frame;
		};

		for (const row of this.liveRows) {
			const position = this.keyIndex.get(row.key);
			if (position !== undefined) fresh(position);
		}
		let budget = MAX_LAYOUT_DIRTY_ROWS;
		for (const row of this.pendingRows) {
			if (budget-- <= 0) break;
			const position = this.keyIndex.get(row.key);
			if (position !== undefined) fresh(position);
		}
		if (this.pendingRows.size > 0) this.scheduleRefinement();

		const last = this.rows.length - 1;
		if (last < 0) {
			this.anchor = undefined;
			this.anchorOffset = 0;
			this.followingEnd = this.followEnd && !this.followSuppressedAtEnd;
			this.scrollbarVisibility.hide();
			this.lastViewportRows = [];
			return { frame: createRenderFrame([]), lineOffset: 0 };
		}

		const [startPosition, startOffset] = this.viewStart(last, height, (position) => fresh(position).lines.length);
		this.endRequested = false;
		this.anchor = this.rows[startPosition];
		this.anchorOffset = startOffset;

		const windowFrames: RenderFrame[] = [];
		const windowRows: ListViewportRow[] = [];
		let covered = -startOffset;
		for (let position = startPosition; position <= last && covered < height; position++) {
			const frame = fresh(position);
			windowFrames.push(frame);
			windowRows.push({ key: this.rows[position]!.key, height: frame.lines.length });
			covered += frame.lines.length;
		}
		if (windowFrames.length === 0) {
			const frame = fresh(startPosition);
			windowFrames.push(frame);
			windowRows.push({ key: this.rows[startPosition]!.key, height: frame.lines.length });
		}
		this.lastViewportRows = windowRows;

		const scrollTop = this.index.prefix(startPosition) + startOffset;
		const maxScrollTop = this.maxScrollTop;
		if (scrollTop < maxScrollTop) {
			this.followSuppressedAtEnd = false;
			this.followingEnd = false;
		} else if (this.followEnd && !this.followSuppressedAtEnd) {
			this.followingEnd = true;
		}
		if (!this.isOverflowing) this.scrollbarVisibility.hide();
		return { frame: concatRenderFrames(windowFrames), lineOffset: startOffset };
	}

	[LAYOUT_NODE](): ListLayoutNode {
		return {
			type: "list",
			state: this,
			viewportRows: () => this.lastViewportRows,
			cachedRowHeight: (position) => {
				const row = this.rows[position];
				if (!row || row.live || this.width === undefined) return undefined;
				return row.heights.get(this.width);
			},
			...(this.buttons === undefined ? {} : { buttons: this.buttons }),
			...(this.onPointerDown === undefined ? {} : { onPointerDown: this.onPointerDown }),
		};
	}

	// --- Internals --------------------------------------------------------------------------------------------

	/** Frames rendered before the image support or cell size changed are stale: invalidate every row first. */
	private syncImageGeneration(): void {
		if (this.imageGeneration !== getImageRenderGeneration()) this.invalidate();
	}

	private get maxScrollTop(): number {
		return Math.max(0, this.lineCount - this.currentViewportHeight);
	}

	private get isOverflowing(): boolean {
		return this.lineCount > this.currentViewportHeight;
	}

	private anchorPosition(): number | undefined {
		if (!this.anchor) return this.rows.length > 0 ? 0 : undefined;
		return this.keyIndex.get(this.anchor.key);
	}

	private setAnchorAt(line: number): void {
		const position = this.index.find(line);
		if (position < 0) {
			this.anchor = undefined;
			this.anchorOffset = 0;
			return;
		}
		this.anchor = this.rows[position];
		this.anchorOffset = Math.max(0, line - this.index.prefix(position));
	}

	/**
	 * First row and line offset in view: the anchor, or the end when following it or when the content below the
	 * anchor no longer fills a viewport of `height`.
	 */
	private viewStart(last: number, height: number, measure: (position: number) => number): [number, number] {
		if (this.followingEnd || this.endRequested) return this.fillFromEnd(last, height, measure);
		let position = this.anchorPosition() ?? 0;
		let offset = this.anchorOffset;
		// A row above may have shrunk past the offset: carry it into the following rows.
		while (position < last && offset >= measure(position)) offset -= measure(position++);
		offset = Math.max(0, Math.min(offset, measure(position) - 1));
		let below = -offset;
		for (let next = position; next <= last && below < height; next++) below += measure(next);
		return below < height ? this.fillFromEnd(last, height, measure) : [position, offset];
	}

	/** First row and line offset that put the last line at the bottom of a viewport of `height`. */
	private fillFromEnd(last: number, height: number, measure: (position: number) => number): [number, number] {
		let remaining = height;
		for (let position = last; position >= 0; position--) {
			const rowHeight = measure(position);
			if (rowHeight >= remaining) return [position, rowHeight - remaining];
			remaining -= rowHeight;
		}
		return [0, 0];
	}

	private nextSurvivingRow(previous: readonly RowState[], from: number, kept: Set<string>): RowState | undefined {
		for (let position = from + 1; position < previous.length; position++) {
			if (kept.has(previous[position]!.key)) return previous[position];
		}
		for (let position = from - 1; position >= 0; position--) {
			if (kept.has(previous[position]!.key)) return previous[position];
		}
		return undefined;
	}

	private estimateHeight(row: RowState, fallback: number): number {
		return (this.width === undefined ? undefined : row.heights.get(this.width)) ?? fallback;
	}

	private syncWidth(width: number): void {
		if (width === this.width) return;
		const hadWidth = this.width !== undefined;
		this.width = width;
		this.exactRows = 0;
		this.index.reset(
			this.rows.map(
				(row, position) =>
					row.heights.get(width) ?? (hadWidth ? this.index.get(position) : this.estimatedRowHeight),
			),
		);
		this.restartRefinement();
	}

	private invalidateRow(row: RowState): void {
		row.revision++;
		row.heights.clear();
		this.dropFrame(row);
		this.pendingRows.add(row);
		const position = this.keyIndex.get(row.key);
		if (position !== undefined) this.lowerExactRows(position);
	}

	private renderRow(row: RowState, width: number): RenderFrame {
		const frame = row.component.render(width);
		if (frame !== row.frame) row.revision++;
		this.storeFrame(row, width, frame);
		if (row.live) row.heights.clear();
		else if (!row.heights.has(width) && row.heights.size >= MAX_HEIGHT_WIDTHS) {
			const oldest = row.heights.keys().next().value;
			if (oldest !== undefined) row.heights.delete(oldest);
		}
		row.heights.set(width, frame.lines.length);
		if (width === this.width) {
			this.pendingRows.delete(row);
			const position = this.keyIndex.get(row.key);
			if (position !== undefined && this.rows[position] === row) this.index.set(position, frame.lines.length);
		}
		return frame;
	}

	/** Exact height of a row at `width`, rendering it only when that height is not known. */
	private rowHeight(row: RowState, width: number): number {
		return row.heights.get(width) ?? this.renderRow(row, width).lines.length;
	}

	private rowFrame(row: RowState, width: number): RenderFrame {
		if (!row.live && row.frame && row.frameWidth === width) {
			this.frameCache.delete(row);
			this.frameCache.add(row);
			return row.frame;
		}
		return this.renderRow(row, width);
	}

	private locateMeasuredLine(line: number): { frame: RenderFrame; position: number; offset: number } | undefined {
		const width = this.width;
		if (width === undefined || !Number.isFinite(line) || line < 0) return undefined;
		const target = Math.floor(line);
		this.measureThrough(target, width);
		if (target >= this.index.total) return undefined;
		const position = this.index.find(target);
		return {
			frame: this.rowFrame(this.rows[position]!, width),
			position,
			offset: target - this.index.prefix(position),
		};
	}

	/** Make every row up to and including the one holding `line` exact, so line positions up to it are final. */
	private measureThrough(line: number, width: number): void {
		let start = this.index.prefix(this.exactRows);
		while (this.exactRows < this.rows.length && start <= line) {
			const row = this.rows[this.exactRows]!;
			const height = row.heights.has(width)
				? this.index.get(this.exactRows)
				: this.renderRow(row, width).lines.length;
			start += height;
			this.exactRows++;
		}
	}

	private lowerExactRows(position: number): void {
		this.exactRows = Math.min(this.exactRows, position);
	}

	private storeFrame(row: RowState, width: number, frame: RenderFrame): void {
		this.dropFrame(row);
		row.frame = frame;
		row.frameWidth = width;
		this.frameCache.add(row);
		this.cachedLines += frame.lines.length;
		for (const cached of this.frameCache) {
			if (this.cachedLines <= this.frameCacheLines || cached === row) break;
			this.dropFrame(cached);
		}
	}

	private dropFrame(row: RowState): void {
		if (!row.frame) return;
		this.cachedLines -= row.frame.lines.length;
		this.frameCache.delete(row);
		row.frame = undefined;
	}

	private restartRefinement(): void {
		const anchor = this.anchorPosition() ?? 0;
		this.refineDown = anchor;
		this.refineUp = anchor - 1;
		this.scheduleRefinement();
	}

	private scheduleRefinement(): void {
		if (this.idleTimer || this.disposed || this.width === undefined) return;
		this.idleTimer = setTimeout(() => this.refineBatch(), 0);
		this.idleTimer.unref();
	}

	/** Measure rows that only have estimated heights, nearest to the anchor first, within the idle time budget. */
	private refineBatch(): void {
		this.idleTimer = undefined;
		const width = this.width;
		if (width === undefined || this.disposed) return;
		this.syncImageGeneration();
		const deadline = performance.now() + this.idleBatchMs;
		let changed = false;
		let position = this.nextInexactPosition(width);
		while (position !== undefined) {
			const estimate = this.index.get(position);
			if (this.renderRow(this.rows[position]!, width).lines.length !== estimate) changed = true;
			if (performance.now() >= deadline) break;
			position = this.nextInexactPosition(width);
		}
		if (changed) this.requestRenderCallback?.();
		if (position !== undefined) this.scheduleRefinement();
	}

	/**
	 * Next row without an exact height at `width`: rows marked dirty first, since the refinement cursors may have
	 * already passed them, then rows alternating below and above the anchor.
	 */
	private nextInexactPosition(width: number): number | undefined {
		for (const row of this.pendingRows) {
			const position = this.keyIndex.get(row.key);
			if (position !== undefined) return position;
		}
		while (this.refineDown < this.rows.length || this.refineUp >= 0) {
			if (this.refineDown < this.rows.length) {
				const position = this.refineDown++;
				if (!this.rows[position]!.heights.has(width)) return position;
			}
			if (this.refineUp >= 0) {
				const position = this.refineUp--;
				if (!this.rows[position]!.heights.has(width)) return position;
			}
		}
		return undefined;
	}
}
