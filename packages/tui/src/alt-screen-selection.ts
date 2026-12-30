import {
	type CommittedScrollerSnapshot,
	type CommittedWindowRow,
	getScrollerBox,
	type LayoutBox,
	type LayoutFrame,
} from "./layout.ts";
import type { Scrollable } from "./layout-node.ts";
import { createRenderFrame, type RenderFrame } from "./render-frame.ts";
import {
	decorateCells,
	getGraphemeCellRange,
	getWordSegmenter,
	sliceByColumn,
	stripTerminalSequences,
	visibleWidth,
} from "./utils.ts";

const DOUBLE_CLICK_INTERVAL_MS = 500;
const AUTO_SCROLL_INTERVAL_MS = 50;
const wordSegmenter = getWordSegmenter();

export type SelectionGranularity = "character" | "word" | "line";

/**
 * One selection endpoint. Inside a scroller, `key` names the content row (`""` for `ScrollView`) and `line` counts
 * from that row's own first line. Outside any scroller, `scroller` is `undefined` and `line` is the terminal row.
 * `col === Number.POSITIVE_INFINITY` with `boundary === true` denotes logical end-of-line.
 */
export interface SelectionPoint {
	readonly scroller: Scrollable | undefined;
	readonly key: string;
	readonly line: number;
	readonly col: number;
	readonly source: string | undefined;
	readonly boundary: boolean;
}

export interface SelectionRange {
	readonly start: SelectionPoint;
	readonly end: SelectionPoint;
}

export interface SgrPointerEvent {
	readonly button: number;
	readonly x: number;
	readonly y: number;
	readonly release: boolean;
}

interface ClickTarget {
	readonly timestamp: number;
	readonly count: number;
	readonly key: string;
	readonly line: number;
	readonly scroller: Scrollable | undefined;
	readonly wordStart: number;
	readonly wordEnd: number;
}

interface ReconciledEndpoint {
	readonly key: string;
	readonly pos: number;
	readonly line: number;
	readonly col: number;
	readonly boundary: boolean;
}

type ReconciledSelection =
	| {
			readonly domain: "screen";
			readonly startRow: number;
			readonly startCol: number;
			readonly startBoundary: boolean;
			readonly endRow: number;
			readonly endCol: number;
			readonly endBoundary: boolean;
	  }
	| {
			readonly domain: "scroller";
			readonly scroller: Scrollable;
			readonly box: LayoutBox;
			readonly snapshot: CommittedScrollerSnapshot;
			readonly mode: "committed" | "bridged";
			readonly start: ReconciledEndpoint;
			readonly end: ReconciledEndpoint;
			readonly startClamped: boolean;
			readonly endClamped: boolean;
	  };

function comparePoints(
	posA: number,
	lineA: number,
	colA: number,
	boundaryA: boolean,
	posB: number,
	lineB: number,
	colB: number,
	boundaryB: boolean,
): number {
	if (posA !== posB) return posA - posB;
	if (lineA !== lineB) return lineA - lineB;
	if (colA !== colB) return colA < colB ? -1 : 1;
	if (boundaryA === boundaryB) return 0;
	return boundaryA ? -1 : 1;
}

function maxMapKey(map: ReadonlyMap<number, string> | undefined): number {
	if (!map || map.size === 0) return -1;
	let max = -1;
	for (const offset of map.keys()) {
		if (offset > max) max = offset;
	}
	return max;
}

/**
 * Columns `[start, end)` selected on `line`. `first` and `last` indicate whether `line` is the first or last line of
 * the reconciled selection.
 */
function getSelectionColumns(
	line: string,
	startPoint: { readonly col: number; readonly boundary: boolean },
	endPoint: { readonly col: number; readonly boundary: boolean },
	first: boolean,
	last: boolean,
	minColumn = 0,
	maxColumn = visibleWidth(line),
): { start: number; end: number } {
	const lineWidth = visibleWidth(line);
	let start = Math.max(0, minColumn);
	let end = Math.min(lineWidth, maxColumn);
	if (first) {
		start = startPoint.boundary
			? Math.min(startPoint.col, lineWidth)
			: (getGraphemeCellRange(line, startPoint.col)?.start ?? Math.min(startPoint.col, lineWidth));
	}
	if (last) {
		end = endPoint.boundary
			? Math.min(endPoint.col, lineWidth)
			: (getGraphemeCellRange(line, endPoint.col)?.end ?? Math.min(endPoint.col + 1, lineWidth));
	}
	return { start: Math.max(minColumn, start), end: Math.min(maxColumn, end) };
}

/**
 * Owns fullscreen mouse text selection, offscreen drag line retention, structural range reconciliation, viewport
 * highlighting, and clipboard extraction.
 */
export class AltScreenSelection {
	/** Selected painted fragments currently outside the committed viewport during an active drag. */
	private readonly dragRows = new Map<string, Map<number, string>>();
	private anchor: SelectionPoint | undefined;
	private focus: SelectionPoint | undefined;
	/** Content width (or terminal width for screen selections) at which the current selection was created. */
	private selectionWidth: number | undefined;
	/** Terminal height at which a screen-domain selection was created. */
	private selectionScreenHeight: number | undefined;
	private granularity: SelectionGranularity = "character";
	private initialRange: SelectionRange | undefined;
	private lastClick: ClickTarget | undefined;
	private dragPointer: { x: number; y: number } | undefined;
	private autoScrollDirection: -1 | 0 | 1 = 0;
	private autoScrollTimer: NodeJS.Timeout | undefined;
	private pressActive = false;
	private pressedUrl: string | undefined;
	private dragged = false;

	get isPressActive(): boolean {
		return this.pressActive;
	}

	/** A single press stays on its link until it becomes a drag or a text selection. */
	get pendingLink(): string | undefined {
		return this.pressedUrl;
	}

	get currentAnchor(): SelectionPoint | undefined {
		return this.anchor;
	}

	clear(): void {
		this.clearRange();
		this.lastClick = undefined;
	}

	private clearRange(): void {
		this.dragRows.clear();
		this.stopAutoScroll();
		this.pressActive = false;
		this.anchor = undefined;
		this.focus = undefined;
		this.selectionWidth = undefined;
		this.selectionScreenHeight = undefined;
		this.granularity = "character";
		this.initialRange = undefined;
		this.pressedUrl = undefined;
		this.dragged = false;
	}

	/**
	 * Cancel active pointer interaction on blur, resize, or root replacement.
	 * Returns `true` when an active visible selection was cleared and needs a repaint.
	 */
	cancelInteraction(reason: "layout" | "gesture", currentLayout: LayoutFrame | undefined): boolean {
		this.dragRows.clear();
		const hadActive = this.pressActive;
		const hadVisibleActive = hadActive && this.reconcile(currentLayout) !== undefined;
		this.pressActive = false;
		this.stopAutoScroll();
		this.pressedUrl = undefined;
		this.dragged = false;
		this.lastClick = undefined;
		if (hadActive || (reason === "layout" && this.anchor && !this.anchor.scroller)) {
			this.anchor = undefined;
			this.focus = undefined;
			this.selectionWidth = undefined;
			this.selectionScreenHeight = undefined;
			this.granularity = "character";
			this.initialRange = undefined;
			return hadVisibleActive;
		}
		return false;
	}

	pointInScroller(
		scroller: Scrollable,
		x: number,
		y: number,
		layout: LayoutFrame | undefined,
	): SelectionPoint | undefined {
		const box = layout && getScrollerBox(layout, scroller);
		const snapshot = box?.scrollerSnapshot;
		if (!box || !snapshot || !box.clip.height || !box.clip.width || snapshot.visibleLines.size === 0) {
			return undefined;
		}
		const clampedY = Math.max(box.clip.y, Math.min(box.clip.y + box.clip.height - 1, y));
		const targetRow = Math.max(snapshot.firstPaintedRow, Math.min(snapshot.lastPaintedRow, clampedY));
		const visible = snapshot.visibleLines.get(targetRow);
		if (!visible) return undefined;
		return {
			scroller,
			key: visible.key,
			line: visible.offset,
			col: Math.max(0, Math.min(box.rect.width - 1, x - box.rect.x)),
			source: visible.source,
			boundary: false,
		};
	}

	pointOnScreen(
		x: number,
		y: number,
		terminalColumns: number,
		terminalRows: number,
		previousScreen: readonly string[],
	): SelectionPoint {
		const cols = Math.max(1, Math.floor(terminalColumns));
		const rows = Math.max(1, Math.floor(terminalRows));
		const line = Math.max(0, Math.min(rows - 1, y));
		return {
			scroller: undefined,
			key: "",
			line,
			col: Math.max(0, Math.min(cols - 1, x)),
			source: previousScreen[line],
			boundary: false,
		};
	}

	/**
	 * Resolve a pointer target against the committed layout. Clicking inside an empty scroller yields `undefined`
	 * rather than falling through to a screen-coordinate selection across sibling panes.
	 */
	resolvePointerPoint(
		event: SgrPointerEvent,
		hitScroller: Scrollable | undefined,
		down: boolean,
		layout: LayoutFrame | undefined,
		terminalColumns: number,
		terminalRows: number,
		previousScreen: readonly string[],
	): SelectionPoint | undefined {
		if (down) {
			if (hitScroller) return this.pointInScroller(hitScroller, event.x, event.y, layout);
			return this.pointOnScreen(event.x, event.y, terminalColumns, terminalRows, previousScreen);
		}
		if (!this.pressActive || !this.anchor) return undefined;
		if (this.anchor.scroller) return this.pointInScroller(this.anchor.scroller, event.x, event.y, layout);
		return this.pointOnScreen(event.x, event.y, terminalColumns, terminalRows, previousScreen);
	}

	handleMouseEvent(
		event: SgrPointerEvent,
		point: SelectionPoint,
		url: string | undefined,
		context: {
			readonly layout: LayoutFrame | undefined;
			readonly previousScreen: readonly string[];
			readonly terminalColumns: number;
			readonly terminalRows: number;
			readonly requestRender: () => void;
			readonly onAutoScrollStep: (scroller: Scrollable, direction: -1 | 1) => boolean;
			readonly openUrl: ((url: string) => void) | undefined;
			readonly onCopy: (text: string) => void;
		},
	): void {
		if (event.release) {
			if (!this.pressActive) return;
			this.stopAutoScroll();
			if (!this.anchor) {
				this.pressActive = false;
				return;
			}
			this.setRange(this.extendedSelection(point, context.layout, context.previousScreen));
			const clickedUrl =
				!this.dragged &&
				this.anchor.scroller === point.scroller &&
				this.anchor.key === point.key &&
				this.anchor.line === point.line &&
				this.anchor.col === point.col &&
				this.anchor.boundary === point.boundary
					? this.pressedUrl
					: undefined;
			this.pressedUrl = undefined;
			if (clickedUrl && context.openUrl) {
				this.pressActive = false;
				this.dragRows.clear();
				this.anchor = undefined;
				this.focus = undefined;
				this.selectionWidth = undefined;
				this.selectionScreenHeight = undefined;
				try {
					context.openUrl(clickedUrl);
				} catch {
					// URL activation is best-effort.
				}
				context.requestRender();
				return;
			}
			const text = this.selectedText(context.layout, context.previousScreen);
			this.pressActive = false;
			this.dragRows.clear();
			// Now that `dragRows` is cleared, reconcile and persist clamped endpoints for the completed selection.
			this.persistClampedEndpoints(context.layout);
			if (text) context.onCopy(text);
			context.requestRender();
			return;
		}

		if ((event.button & 32) !== 0) {
			if (!this.pressActive || !this.anchor) return;
			this.dragged = true;
			this.lastClick = undefined;
			this.pressedUrl = undefined;
			this.setRange(this.extendedSelection(point, context.layout, context.previousScreen));
			this.updateAutoScroll(event, context.layout, context.terminalRows, context.onAutoScrollStep);
			context.requestRender();
			return;
		}

		this.stopAutoScroll();
		this.dragRows.clear();
		this.pressActive = true;
		if (point.scroller) {
			const snap = context.layout && getScrollerBox(context.layout, point.scroller)?.scrollerSnapshot;
			this.selectionWidth = snap?.contentWidth;
			this.selectionScreenHeight = undefined;
		} else {
			this.selectionWidth = context.layout?.width ?? Math.max(1, Math.floor(context.terminalColumns));
			this.selectionScreenHeight = context.layout?.height ?? Math.max(1, Math.floor(context.terminalRows));
		}
		const strictWord = this.getWordAtColumn(point, context.previousScreen);
		const clickCount = this.getClickCount(point, strictWord);
		const range = clickCount === 2 ? strictWord : clickCount === 3 ? this.getLineSelection(point) : undefined;
		this.granularity = range ? (clickCount === 2 ? "word" : "line") : "character";
		this.initialRange = range;
		this.anchor = range?.start ?? point;
		this.focus = range?.end ?? point;
		this.dragged = false;
		this.pressedUrl = range ? undefined : url;
		context.requestRender();
	}

	/** Compute the preview range for an active auto-scroll pointer before `nextLayout` commits. */
	previewAutoScroll(nextLayout: LayoutFrame, previousScreen: readonly string[]): SelectionRange | undefined {
		const drag = this.dragPointer;
		if (!drag || !this.anchor?.scroller) return undefined;
		const point = this.pointInScroller(this.anchor.scroller, drag.x, drag.y, nextLayout);
		return point ? this.extendedSelection(point, nextLayout, previousScreen) : undefined;
	}

	/** Decorate `frame` with selection inverse highlighting against `layout`. */
	applyHighlight(
		frame: RenderFrame,
		layout: LayoutFrame,
		candidate: SelectionRange | undefined,
		terminalColumns: number,
	): RenderFrame {
		const reconciled = this.reconcile(layout, candidate);
		if (!reconciled) return frame;
		const safeColumns = Math.max(1, Math.floor(terminalColumns));
		const screen = frame.lines;

		if (reconciled.domain === "screen") {
			const startPoint = { col: reconciled.startCol, boundary: reconciled.startBoundary };
			const endPoint = { col: reconciled.endCol, boundary: reconciled.endBoundary };
			const result = screen.map((line, row) => {
				if (row < reconciled.startRow || row > reconciled.endRow) return line;
				const columns = getSelectionColumns(
					line,
					startPoint,
					endPoint,
					row === reconciled.startRow,
					row === reconciled.endRow,
					0,
					safeColumns,
				);
				if (columns.end <= columns.start) return line;
				layout.root.links.protect(row, columns);
				return decorateCells(line, [{ ...columns, style: "selection" }]);
			});
			return createRenderFrame(
				result,
				frame.images.map((image) => ({ ...image })),
			);
		}

		const { box, snapshot, mode, start, end } = reconciled;
		const list = box.list;
		const minRow = Math.max(0, box.rect.y, box.clip.y);
		const maxRow = Math.min(screen.length - 1, box.rect.y + box.rect.height - 1, box.clip.y + box.clip.height - 1);
		const minColumn = Math.max(0, box.rect.x, box.clip.x);
		const maxColumn = Math.min(safeColumns, box.rect.x + box.rect.width, box.clip.x + box.clip.width);
		const shiftedStart = { col: box.rect.x + start.col, boundary: start.boundary };
		const shiftedEnd = { col: box.rect.x + end.col, boundary: end.boundary };

		let changed = false;
		const result = screen.map((line, row) => {
			if (row < minRow || row > maxRow) return line;
			const painted = snapshot.visibleLines.get(row);
			if (!painted) return line;
			const pos =
				mode === "committed"
					? snapshot.rowByKey.get(painted.key)?.windowIndex
					: list
						? list.rowPosition(painted.key)
						: snapshot.rowByKey.get(painted.key)?.windowIndex;
			if (pos === undefined) return line;
			if (pos < start.pos || (pos === start.pos && painted.offset < start.line)) return line;
			if (pos > end.pos || (pos === end.pos && painted.offset > end.line)) return line;

			const columns = getSelectionColumns(
				line,
				shiftedStart,
				shiftedEnd,
				pos === start.pos && painted.offset === start.line,
				pos === end.pos && painted.offset === end.line,
				minColumn,
				maxColumn,
			);
			if (columns.end <= columns.start) return line;
			changed = true;
			layout.root.links.protect(row, columns);
			return decorateCells(line, [{ ...columns, style: "selection" }]);
		});

		if (!changed) return frame;
		return createRenderFrame(
			result,
			frame.images.map((image) => ({ ...image })),
		);
	}

	/**
	 * Reconcile selection state when `nextLayout` commits to the terminal: commit any auto-scroll extension, capture
	 * newly offscreen drag lines from `previousLayout`, supersede `dragRows` for repainted or shrunk rows, and clear
	 * invalidated or collapsed selections (both active drags and completed selections).
	 */
	commitFrame(
		previousLayout: LayoutFrame | undefined,
		nextLayout: LayoutFrame,
		autoScrollPreview: {
			readonly pointer: { x: number; y: number } | undefined;
			readonly extension: SelectionRange | undefined;
		},
	): void {
		if (autoScrollPreview.pointer && autoScrollPreview.pointer === this.dragPointer) {
			this.setRange(autoScrollPreview.extension);
			if (!this.autoScrollTimer) this.dragPointer = undefined;
		}
		if (!this.anchor || !this.focus) return;

		if (!this.anchor.scroller) {
			if (
				(this.selectionWidth !== undefined && nextLayout.width !== this.selectionWidth) ||
				(this.selectionScreenHeight !== undefined && nextLayout.height !== this.selectionScreenHeight)
			) {
				this.clearRange();
			}
			return;
		}

		const scroller = this.anchor.scroller;
		if (this.pressActive && previousLayout) {
			const prevBox = getScrollerBox(previousLayout, scroller);
			if (prevBox?.list && prevBox.scrollerSnapshot) {
				this.captureVisibleLines(prevBox.scrollerSnapshot);
			}
		}

		const reconciled = this.reconcile(nextLayout);
		if (!reconciled || reconciled.domain !== "scroller") {
			if (this.pressActive && this.keepCollapsedPressAlive(nextLayout)) {
				return;
			}
			this.clearRange();
			return;
		}

		const { box: nextBox, snapshot: nextSnap, mode, start, end } = reconciled;
		if (this.pressActive) {
			if (!nextBox.list) {
				this.dragRows.clear();
			} else {
				// Any offset newly painted on screen is superseded by the committed viewport.
				for (const { key, offset } of nextSnap.visibleLines.values()) {
					this.dragRows.get(key)?.delete(offset);
				}
				for (const [key, lineMap] of this.dragRows) {
					const pos =
						mode === "committed" ? nextSnap.rowByKey.get(key)?.windowIndex : nextBox.list.rowPosition(key);
					if (pos === undefined || pos < start.pos || pos > end.pos) {
						this.dragRows.delete(key);
						continue;
					}
					const committedRow = nextSnap.rowByKey.get(key);
					for (const offset of lineMap.keys()) {
						if (
							(committedRow !== undefined && offset >= committedRow.height) ||
							(pos === start.pos && offset < start.line) ||
							(pos === end.pos && offset > end.line)
						) {
							lineMap.delete(offset);
						}
					}
					if (lineMap.size === 0) this.dragRows.delete(key);
				}
			}
		}

		// Persist clamped bounds when a row visibly shrank on screen (or on any completed selection).
		this.persistReconciledClamps(reconciled);
	}

	get activeDragPointer(): { x: number; y: number } | undefined {
		return this.dragPointer;
	}

	selectedText(layout: LayoutFrame | undefined, previousScreen: readonly string[]): string | undefined {
		const reconciled = this.reconcile(layout);
		if (!reconciled) return undefined;

		const lines: string[] = [];
		const pushLine = (
			line: string,
			startPoint: { readonly col: number; readonly boundary: boolean },
			endPoint: { readonly col: number; readonly boundary: boolean },
			first: boolean,
			last: boolean,
		): void => {
			const columns = getSelectionColumns(line, startPoint, endPoint, first, last);
			lines.push(
				stripTerminalSequences(
					sliceByColumn(line, columns.start, Math.max(0, columns.end - columns.start), true),
				).trimEnd(),
			);
		};

		if (reconciled.domain === "screen") {
			const startPoint = { col: reconciled.startCol, boundary: reconciled.startBoundary };
			const endPoint = { col: reconciled.endCol, boundary: reconciled.endBoundary };
			for (let row = reconciled.startRow; row <= reconciled.endRow; row++) {
				pushLine(
					previousScreen[row] ?? "",
					startPoint,
					endPoint,
					row === reconciled.startRow,
					row === reconciled.endRow,
				);
			}
			return lines.join("\n");
		}

		const { box, snapshot, mode, start, end } = reconciled;
		if (mode === "committed") {
			for (let w = start.pos; w <= end.pos; w++) {
				const winRow = snapshot.rows[w];
				if (!winRow || winRow.height <= 0) continue;
				const from = w === start.pos ? start.line : 0;
				const to = w === end.pos ? end.line : winRow.height - 1;
				const retained = this.dragRows.get(winRow.key);
				for (let offset = from; offset <= to; offset++) {
					const isFirst = w === start.pos && offset === from;
					const isLast = w === end.pos && offset === to;
					if (isFirst && !isLast && start.boundary && !Number.isFinite(start.col)) continue;
					if (isLast && !isFirst && end.boundary && end.col === 0) continue;
					const source = retained?.get(offset) ?? snapshot.frameLines[winRow.frameStart + offset];
					if (source === undefined) continue;
					pushLine(source, start, end, isFirst, isLast);
				}
			}
			return lines.length > 0 ? lines.join("\n") : undefined;
		}

		const list = box.list;
		if (!list) return undefined;

		// Materialize the row slices in `[start.pos .. end.pos]`, measuring only uncached/unretained offscreen gaps.
		// An offscreen endpoint whose unmeasured height was treated optimistically before release is clamped here
		// against its actual materialized line count so neither highlight nor copy can fail silently.
		const rowSlices: Array<{
			readonly pos: number;
			readonly key: string;
			readonly height: number;
			readonly getLine: (offset: number) => string | undefined;
		}> = [];

		for (let pos = start.pos; pos <= end.pos; pos++) {
			const key = list.rowAt(pos)?.key;
			if (key === undefined) return undefined;
			const winRow = snapshot.rowByKey.get(key);
			const retained = this.dragRows.get(key);
			if (winRow) {
				rowSlices.push({
					pos,
					key,
					height: winRow.height,
					getLine: (offset) => retained?.get(offset) ?? snapshot.frameLines[winRow.frameStart + offset],
				});
				continue;
			}
			let gap: readonly string[] | undefined;
			let baseHeight = box.cachedRowHeight?.(pos);
			if (baseHeight === undefined) {
				gap = list.renderRowAt(pos)?.lines ?? [];
				baseHeight = gap.length;
			}
			const height = Math.max(baseHeight, maxMapKey(retained) + 1);
			rowSlices.push({
				pos,
				key,
				height,
				getLine: (offset) => {
					const held = retained?.get(offset);
					if (held !== undefined) return held;
					gap ??= list.renderRowAt(pos)?.lines ?? [];
					return gap[offset];
				},
			});
		}

		// Finalize endpoint clamping against materialized offscreen heights.
		let effStart = start;
		const firstSlice = rowSlices[0];
		if (firstSlice && effStart.line >= firstSlice.height) {
			if (firstSlice.height > 0) {
				effStart = {
					key: firstSlice.key,
					pos: firstSlice.pos,
					line: firstSlice.height - 1,
					col: Number.POSITIVE_INFINITY,
					boundary: true,
				};
			} else {
				const nextNonEmpty = rowSlices.find((s) => s.height > 0);
				if (!nextNonEmpty) return undefined;
				effStart = { key: nextNonEmpty.key, pos: nextNonEmpty.pos, line: 0, col: 0, boundary: true };
			}
		}

		let effEnd = end;
		const lastSlice = rowSlices[rowSlices.length - 1];
		if (lastSlice && effEnd.line >= lastSlice.height) {
			let found: (typeof rowSlices)[number] | undefined;
			for (let i = rowSlices.length - 1; i >= 0; i--) {
				if (rowSlices[i]!.height > 0) {
					found = rowSlices[i];
					break;
				}
			}
			if (!found) return undefined;
			effEnd = {
				key: found.key,
				pos: found.pos,
				line: found.height - 1,
				col: Number.POSITIVE_INFINITY,
				boundary: true,
			};
		}

		if (
			comparePoints(
				effStart.pos,
				effStart.line,
				effStart.col,
				effStart.boundary,
				effEnd.pos,
				effEnd.line,
				effEnd.col,
				effEnd.boundary,
			) >= 0
		) {
			return undefined;
		}

		for (const slice of rowSlices) {
			if (slice.pos < effStart.pos || slice.pos > effEnd.pos || slice.height <= 0) continue;
			const from = slice.pos === effStart.pos ? effStart.line : 0;
			const to = slice.pos === effEnd.pos ? effEnd.line : slice.height - 1;
			for (let offset = from; offset <= to; offset++) {
				const isFirst = slice.pos === effStart.pos && offset === from;
				const isLast = slice.pos === effEnd.pos && offset === to;
				if (isFirst && !isLast && effStart.boundary && !Number.isFinite(effStart.col)) continue;
				if (isLast && !isFirst && effEnd.boundary && effEnd.col === 0) continue;
				const source = slice.getLine(offset);
				// An unseen interior line in an offscreen row may have disappeared before retained suffix lines.
				if (source === undefined) continue;
				pushLine(source, effStart, effEnd, isFirst, isLast);
			}
		}

		return lines.length > 0 ? lines.join("\n") : undefined;
	}

	// --- Internal Helpers ------------------------------------------------------------------------------------

	private setRange(range: SelectionRange | undefined): void {
		if (!range) return;
		this.anchor = range.start;
		this.focus = range.end;
	}

	private getSourceLine(point: SelectionPoint, previousScreen: readonly string[]): string {
		return point.source ?? previousScreen[point.line] ?? "";
	}

	/** Strict word hit used for double-click detection at pointer-down (`point.col < lineWidth`). */
	private getWordAtColumn(point: SelectionPoint, previousScreen: readonly string[]): SelectionRange | undefined {
		const line = stripTerminalSequences(this.getSourceLine(point, previousScreen));
		let start = 0;
		for (const segment of wordSegmenter.segment(line)) {
			const end = start + visibleWidth(segment.segment);
			if (point.col >= start && point.col < end) {
				return {
					start: { ...point, col: start, boundary: false },
					end: { ...point, col: end, boundary: true },
				};
			}
			start = end;
		}
		return undefined;
	}

	/** Total word-target lookup during a word drag: clamps `col >= lineWidth` to the trailing segment on `line`. */
	private getWordTargetForDrag(point: SelectionPoint, previousScreen: readonly string[]): SelectionRange {
		const line = stripTerminalSequences(this.getSourceLine(point, previousScreen));
		const lineWidth = visibleWidth(line);
		if (lineWidth === 0) {
			return {
				start: { ...point, col: 0, boundary: false },
				end: { ...point, col: Number.POSITIVE_INFINITY, boundary: true },
			};
		}
		const targetCol = Math.min(point.col, lineWidth - 1);
		let start = 0;
		for (const segment of wordSegmenter.segment(line)) {
			const end = start + visibleWidth(segment.segment);
			if (targetCol >= start && targetCol < end) {
				return {
					start: { ...point, col: start, boundary: false },
					end: { ...point, col: end, boundary: true },
				};
			}
			start = end;
		}
		return {
			start: { ...point, col: 0, boundary: false },
			end: { ...point, col: lineWidth, boundary: true },
		};
	}

	private getLineSelection(point: SelectionPoint): SelectionRange {
		return {
			start: { ...point, col: 0, boundary: false },
			end: { ...point, col: Number.POSITIVE_INFINITY, boundary: true },
		};
	}

	private isPointBefore(a: SelectionPoint, b: SelectionPoint, layout: LayoutFrame | undefined): boolean {
		if (!a.scroller) return comparePoints(0, a.line, a.col, a.boundary, 0, b.line, b.col, b.boundary) < 0;
		const box = layout && getScrollerBox(layout, a.scroller);
		const snap = box?.scrollerSnapshot;
		if (!box || !snap) return false;
		const winA = snap.rowByKey.get(a.key);
		const winB = snap.rowByKey.get(b.key);
		if (winA && winB) {
			return (
				comparePoints(winA.windowIndex, a.line, a.col, a.boundary, winB.windowIndex, b.line, b.col, b.boundary) < 0
			);
		}
		const list = box.list;
		if (!list) return false;
		const posA = list.rowPosition(a.key);
		const posB = list.rowPosition(b.key);
		if (posA === undefined || posB === undefined) return false;
		return comparePoints(posA, a.line, a.col, a.boundary, posB, b.line, b.col, b.boundary) < 0;
	}

	private extendedSelection(
		point: SelectionPoint,
		layout: LayoutFrame | undefined,
		previousScreen: readonly string[],
	): SelectionRange | undefined {
		if (!this.anchor) return undefined;
		if (this.granularity === "character" || !this.initialRange) {
			return { start: this.anchor, end: point };
		}
		const range =
			this.granularity === "word" ? this.getWordTargetForDrag(point, previousScreen) : this.getLineSelection(point);
		const initial = this.initialRange;
		return this.isPointBefore(range.start, initial.start, layout)
			? { start: initial.end, end: range.start }
			: { start: initial.start, end: range.end };
	}

	private getClickCount(point: SelectionPoint, word: SelectionRange | undefined): number {
		const now = Date.now();
		const previous = this.lastClick;
		const count =
			word &&
			previous &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.key === point.key &&
			previous.line === point.line &&
			previous.scroller === point.scroller &&
			previous.wordStart === word.start.col &&
			previous.wordEnd === word.end.col
				? (previous.count % 3) + 1
				: 1;
		this.lastClick = word
			? {
					timestamp: now,
					count,
					key: point.key,
					line: point.line,
					scroller: point.scroller,
					wordStart: word.start.col,
					wordEnd: word.end.col,
				}
			: undefined;
		return count;
	}

	private updateAutoScroll(
		event: SgrPointerEvent,
		layout: LayoutFrame | undefined,
		terminalRows: number,
		onStep: (scroller: Scrollable, direction: -1 | 1) => boolean,
	): void {
		const scroller = this.anchor?.scroller;
		if (!scroller || !layout) {
			this.stopAutoScroll();
			return;
		}
		const box = getScrollerBox(layout, scroller);
		if (!box || box.rect.height <= 0 || box.clip.height <= 0) {
			this.stopAutoScroll();
			return;
		}
		const visibleTop = Math.max(0, box.rect.y, box.clip.y);
		const visibleBottom = Math.min(
			Math.max(1, Math.floor(terminalRows)) - 1,
			box.rect.y + box.rect.height - 1,
			box.clip.y + box.clip.height - 1,
		);
		this.dragPointer = { x: event.x, y: event.y };
		this.autoScrollDirection = event.y <= visibleTop ? -1 : event.y >= visibleBottom ? 1 : 0;
		if (this.autoScrollDirection === 0) {
			this.stopAutoScroll();
			return;
		}
		if (this.autoScrollTimer) return;
		this.autoScrollTimer = setInterval(() => {
			const targetScroller = this.anchor?.scroller;
			const pointer = this.dragPointer;
			const direction = this.autoScrollDirection;
			if (!targetScroller || !pointer || direction === 0) {
				this.stopAutoScroll();
				return;
			}
			if (!onStep(targetScroller, direction)) {
				// The previous step may still be waiting for its viewport to paint.
				this.stopTimerOnly();
			}
		}, AUTO_SCROLL_INTERVAL_MS);
		this.autoScrollTimer.unref();
	}

	private stopTimerOnly(): void {
		if (this.autoScrollTimer) {
			clearInterval(this.autoScrollTimer);
			this.autoScrollTimer = undefined;
		}
		this.autoScrollDirection = 0;
	}

	private stopAutoScroll(): void {
		this.stopTimerOnly();
		this.dragPointer = undefined;
	}

	private captureVisibleLines(snapshot: CommittedScrollerSnapshot): void {
		for (const { key, offset, source } of snapshot.visibleLines.values()) {
			let lineMap = this.dragRows.get(key);
			if (!lineMap) {
				lineMap = new Map();
				this.dragRows.set(key, lineMap);
			}
			lineMap.set(offset, source);
		}
	}

	private clampPointToWindowRow(point: SelectionPoint, snapshot: CommittedScrollerSnapshot): SelectionPoint {
		const win = snapshot.rowByKey.get(point.key);
		if (!win || point.line < win.height) return point;
		if (win.height > 0) {
			if (point.line === win.height - 1 && point.col === Number.POSITIVE_INFINITY && point.boundary) {
				return point;
			}
			return {
				scroller: point.scroller,
				key: point.key,
				line: win.height - 1,
				col: Number.POSITIVE_INFINITY,
				source: undefined,
				boundary: true,
			};
		}
		if (point.line === 0 && point.col === 0 && point.boundary) return point;
		return {
			scroller: point.scroller,
			key: point.key,
			line: 0,
			col: 0,
			source: undefined,
			boundary: true,
		};
	}

	private clampInitialRangeToWindow(snapshot: CommittedScrollerSnapshot): void {
		if (!this.initialRange) return;
		const start = this.clampPointToWindowRow(this.initialRange.start, snapshot);
		const end = this.clampPointToWindowRow(this.initialRange.end, snapshot);
		if (start !== this.initialRange.start || end !== this.initialRange.end) {
			this.initialRange = { start, end };
		}
	}

	private keepCollapsedPressAlive(layout: LayoutFrame): boolean {
		const a = this.anchor;
		const b = this.focus;
		if (!a || !b || !a.scroller || a.scroller !== b.scroller) return false;
		const box = getScrollerBox(layout, a.scroller);
		const snap = box?.scrollerSnapshot;
		if (!box || !snap) return false;
		if (this.selectionWidth !== undefined && snap.contentWidth !== this.selectionWidth) return false;

		const list = box.list;
		if (!list) {
			if (!snap.rowByKey.has(a.key) || !snap.rowByKey.has(b.key)) return false;
			this.dragRows.clear();
		} else {
			const posA = list.rowPosition(a.key);
			const posB = list.rowPosition(b.key);
			if (posA === undefined || posB === undefined) return false;
			const minPos = Math.min(posA, posB);
			const maxPos = Math.max(posA, posB);
			for (const { key, offset } of snap.visibleLines.values()) {
				this.dragRows.get(key)?.delete(offset);
			}
			for (const [key, lineMap] of this.dragRows) {
				const pos = list.rowPosition(key);
				if (pos === undefined || pos < minPos || pos > maxPos) {
					this.dragRows.delete(key);
					continue;
				}
				const committedRow = snap.rowByKey.get(key);
				if (committedRow !== undefined) {
					for (const offset of lineMap.keys()) {
						if (offset >= committedRow.height) lineMap.delete(offset);
					}
				}
				if (lineMap.size === 0) this.dragRows.delete(key);
			}
		}

		const nextAnchor = this.clampPointToWindowRow(a, snap);
		if (nextAnchor !== a) this.pressedUrl = undefined;
		this.anchor = nextAnchor;
		this.focus = this.clampPointToWindowRow(b, snap);
		this.clampInitialRangeToWindow(snap);
		return true;
	}

	private persistClampedEndpoints(layout: LayoutFrame | undefined): void {
		const reconciled = this.reconcile(layout);
		if (!reconciled) {
			if (!this.pressActive) this.clearRange();
			return;
		}
		if (reconciled.domain === "scroller") {
			this.persistReconciledClamps(reconciled);
		}
	}

	private persistReconciledClamps(reconciled: Extract<ReconciledSelection, { domain: "scroller" }>): void {
		if (!this.anchor || !this.focus) return;
		const { scroller, snapshot, start, end, startClamped, endClamped } = reconciled;
		if (this.pressActive) {
			// During an active drag, clamp only visibly committed rows within their own keys so offscreen retained
			// lines stay intact and 0-height shrinkage never migrates an endpoint key into a neighbor row.
			const nextAnchor = this.clampPointToWindowRow(this.anchor, snapshot);
			if (nextAnchor !== this.anchor) this.pressedUrl = undefined;
			this.anchor = nextAnchor;
			this.focus = this.clampPointToWindowRow(this.focus, snapshot);
			this.clampInitialRangeToWindow(snapshot);
			return;
		}
		if (!startClamped && !endClamped) return;

		const anchorBefore =
			comparePoints(
				this.lookupPos(this.anchor.key, reconciled) ?? 0,
				this.anchor.line,
				this.anchor.col,
				this.anchor.boundary,
				this.lookupPos(this.focus.key, reconciled) ?? 0,
				this.focus.line,
				this.focus.col,
				this.focus.boundary,
			) <= 0;

		const toSelectionPoint = (ep: ReconciledEndpoint, fallback: SelectionPoint): SelectionPoint => ({
			scroller,
			key: ep.key,
			line: ep.line,
			col: ep.col,
			source: fallback.key === ep.key && fallback.line === ep.line ? fallback.source : undefined,
			boundary: ep.boundary,
		});

		if (anchorBefore) {
			if (startClamped) this.anchor = toSelectionPoint(start, this.anchor);
			if (endClamped) this.focus = toSelectionPoint(end, this.focus);
		} else {
			if (endClamped) this.anchor = toSelectionPoint(end, this.anchor);
			if (startClamped) this.focus = toSelectionPoint(start, this.focus);
		}
	}

	private lookupPos(
		key: string,
		reconciled: Extract<ReconciledSelection, { domain: "scroller" }>,
	): number | undefined {
		if (reconciled.mode === "committed") return reconciled.snapshot.rowByKey.get(key)?.windowIndex;
		return reconciled.box.list?.rowPosition(key);
	}

	/**
	 * Reconcile `candidate` (or `[this.anchor, this.focus]`) against `layout` using structural `(rowOrder, line, col)`
	 * ordering and interval-deletion clamping. Never queries `HeightIndex` or triggers offscreen component renders.
	 */
	private reconcile(layout: LayoutFrame | undefined, candidate?: SelectionRange): ReconciledSelection | undefined {
		const a = candidate?.start ?? this.anchor;
		const b = candidate?.end ?? this.focus;
		if (!layout || !a || !b || a.scroller !== b.scroller) return undefined;

		if (!a.scroller) {
			if (
				(this.selectionWidth !== undefined && layout.width !== this.selectionWidth) ||
				(this.selectionScreenHeight !== undefined && layout.height !== this.selectionScreenHeight)
			) {
				return undefined;
			}
			const height = layout.height;
			if (height <= 0) return undefined;
			const cmp = comparePoints(0, a.line, a.col, a.boundary, 0, b.line, b.col, b.boundary);
			if (cmp === 0) return undefined;
			const rawStart = cmp < 0 ? a : b;
			const rawEnd = cmp < 0 ? b : a;
			if (rawStart.line >= height) return undefined;
			const endClamped = rawEnd.line >= height;
			const endRow = endClamped ? height - 1 : rawEnd.line;
			const endCol = endClamped ? Number.POSITIVE_INFINITY : rawEnd.col;
			const endBoundary = endClamped ? true : rawEnd.boundary;
			if (comparePoints(0, rawStart.line, rawStart.col, rawStart.boundary, 0, endRow, endCol, endBoundary) >= 0) {
				return undefined;
			}
			return {
				domain: "screen",
				startRow: rawStart.line,
				startCol: rawStart.col,
				startBoundary: rawStart.boundary,
				endRow,
				endCol,
				endBoundary,
			};
		}

		const scroller = a.scroller;
		const box = getScrollerBox(layout, scroller);
		const snapshot = box?.scrollerSnapshot;
		if (!box || !snapshot) return undefined;
		if (this.selectionWidth !== undefined && snapshot.contentWidth !== this.selectionWidth) return undefined;

		const winA = snapshot.rowByKey.get(a.key);
		const winB = snapshot.rowByKey.get(b.key);

		if (winA && winB) {
			const cmp = comparePoints(
				winA.windowIndex,
				a.line,
				a.col,
				a.boundary,
				winB.windowIndex,
				b.line,
				b.col,
				b.boundary,
			);
			if (cmp === 0) return undefined;
			const rawStart = cmp < 0 ? a : b;
			const rawEnd = cmp < 0 ? b : a;
			const startWin = cmp < 0 ? winA : winB;
			const endWin = cmp < 0 ? winB : winA;

			const clampedStart = this.clampWindowStart(startWin, rawStart, endWin.windowIndex, snapshot.rows);
			const clampedEnd = this.clampWindowEnd(endWin, rawEnd, startWin.windowIndex, snapshot.rows);
			if (!clampedStart || !clampedEnd) return undefined;
			if (
				comparePoints(
					clampedStart.ep.pos,
					clampedStart.ep.line,
					clampedStart.ep.col,
					clampedStart.ep.boundary,
					clampedEnd.ep.pos,
					clampedEnd.ep.line,
					clampedEnd.ep.col,
					clampedEnd.ep.boundary,
				) >= 0
			) {
				return undefined;
			}
			return {
				domain: "scroller",
				scroller,
				box,
				snapshot,
				mode: "committed",
				start: clampedStart.ep,
				end: clampedEnd.ep,
				startClamped: clampedStart.clamped,
				endClamped: clampedEnd.clamped,
			};
		}

		const list = box.list;
		if (!list) return undefined;
		const posA = list.rowPosition(a.key);
		const posB = list.rowPosition(b.key);
		if (posA === undefined || posB === undefined) return undefined;

		const cmp = comparePoints(posA, a.line, a.col, a.boundary, posB, b.line, b.col, b.boundary);
		if (cmp === 0) return undefined;
		const rawStart = cmp < 0 ? a : b;
		const rawEnd = cmp < 0 ? b : a;
		const startPos = cmp < 0 ? posA : posB;
		const endPos = cmp < 0 ? posB : posA;

		// Non-rendering height oracle: committed height for visible rows; cached height (plus any retained drag lines)
		// for offscreen rows; `undefined` if unmeasured so we never force offscreen renders.
		const knownHeight = (pos: number, key: string): number | undefined => {
			const win = snapshot.rowByKey.get(key);
			if (win) return win.height;
			const cached = box.cachedRowHeight?.(pos);
			if (cached === undefined) return undefined;
			const retained = this.dragRows.get(key);
			return retained ? Math.max(cached, maxMapKey(retained) + 1) : cached;
		};

		const clampedStart = this.clampBridgedStart(startPos, rawStart, endPos, list.rowCount, (p) => {
			const key = list.rowAt(p)?.key;
			return key === undefined ? undefined : { key, height: knownHeight(p, key) };
		});
		const clampedEnd = this.clampBridgedEnd(endPos, rawEnd, startPos, (p) => {
			const key = list.rowAt(p)?.key;
			return key === undefined ? undefined : { key, height: knownHeight(p, key) };
		});
		if (!clampedStart || !clampedEnd) return undefined;
		if (
			comparePoints(
				clampedStart.ep.pos,
				clampedStart.ep.line,
				clampedStart.ep.col,
				clampedStart.ep.boundary,
				clampedEnd.ep.pos,
				clampedEnd.ep.line,
				clampedEnd.ep.col,
				clampedEnd.ep.boundary,
			) >= 0
		) {
			return undefined;
		}
		return {
			domain: "scroller",
			scroller,
			box,
			snapshot,
			mode: "bridged",
			start: clampedStart.ep,
			end: clampedEnd.ep,
			startClamped: clampedStart.clamped,
			endClamped: clampedEnd.clamped,
		};
	}

	private clampWindowStart(
		win: CommittedWindowRow,
		point: SelectionPoint,
		maxIndex: number,
		rows: readonly CommittedWindowRow[],
	): { ep: ReconciledEndpoint; clamped: boolean } | undefined {
		if (point.line < win.height) {
			return {
				ep: {
					key: point.key,
					pos: win.windowIndex,
					line: point.line,
					col: point.col,
					boundary: point.boundary,
				},
				clamped: false,
			};
		}
		if (win.height > 0) {
			return {
				ep: {
					key: point.key,
					pos: win.windowIndex,
					line: win.height - 1,
					col: Number.POSITIVE_INFINITY,
					boundary: true,
				},
				clamped: true,
			};
		}
		for (let i = win.windowIndex + 1; i <= maxIndex && i < rows.length; i++) {
			const next = rows[i]!;
			if (next.height > 0) {
				return {
					ep: { key: next.key, pos: next.windowIndex, line: 0, col: 0, boundary: true },
					clamped: true,
				};
			}
		}
		return undefined;
	}

	private clampWindowEnd(
		win: CommittedWindowRow,
		point: SelectionPoint,
		minIndex: number,
		rows: readonly CommittedWindowRow[],
	): { ep: ReconciledEndpoint; clamped: boolean } | undefined {
		if (point.line < win.height) {
			return {
				ep: {
					key: point.key,
					pos: win.windowIndex,
					line: point.line,
					col: point.col,
					boundary: point.boundary,
				},
				clamped: false,
			};
		}
		for (let i = win.windowIndex; i >= minIndex && i >= 0; i--) {
			const prev = rows[i]!;
			if (prev.height > 0) {
				return {
					ep: {
						key: prev.key,
						pos: prev.windowIndex,
						line: prev.height - 1,
						col: Number.POSITIVE_INFINITY,
						boundary: true,
					},
					clamped: true,
				};
			}
		}
		return undefined;
	}

	private clampBridgedStart(
		pos: number,
		point: SelectionPoint,
		maxPos: number,
		rowCount: number,
		infoAt: (p: number) => { key: string; height: number | undefined } | undefined,
	): { ep: ReconciledEndpoint; clamped: boolean } | undefined {
		const info = infoAt(pos);
		if (!info) return undefined;
		if (info.height === undefined || point.line < info.height) {
			return {
				ep: { key: point.key, pos, line: point.line, col: point.col, boundary: point.boundary },
				clamped: false,
			};
		}
		if (info.height > 0) {
			return {
				ep: {
					key: point.key,
					pos,
					line: info.height - 1,
					col: Number.POSITIVE_INFINITY,
					boundary: true,
				},
				clamped: true,
			};
		}
		for (let next = pos + 1; next <= maxPos && next < rowCount; next++) {
			const candidate = infoAt(next);
			if (!candidate) return undefined;
			if (candidate.height === undefined || candidate.height > 0) {
				return {
					ep: { key: candidate.key, pos: next, line: 0, col: 0, boundary: true },
					clamped: true,
				};
			}
		}
		return undefined;
	}

	private clampBridgedEnd(
		pos: number,
		point: SelectionPoint,
		minPos: number,
		infoAt: (p: number) => { key: string; height: number | undefined } | undefined,
	): { ep: ReconciledEndpoint; clamped: boolean } | undefined {
		const info = infoAt(pos);
		if (!info) return undefined;
		if (info.height === undefined || point.line < info.height) {
			return {
				ep: { key: point.key, pos, line: point.line, col: point.col, boundary: point.boundary },
				clamped: false,
			};
		}
		for (let prev = pos; prev >= minPos && prev >= 0; prev--) {
			const candidate = infoAt(prev);
			if (!candidate) return undefined;
			if (candidate.height === undefined) {
				return {
					ep: {
						key: candidate.key,
						pos: prev,
						line: Number.MAX_SAFE_INTEGER,
						col: Number.POSITIVE_INFINITY,
						boundary: true,
					},
					clamped: true,
				};
			}
			if (candidate.height > 0) {
				return {
					ep: {
						key: candidate.key,
						pos: prev,
						line: candidate.height - 1,
						col: Number.POSITIVE_INFINITY,
						boundary: true,
					},
					clamped: true,
				};
			}
		}
		return undefined;
	}
}
