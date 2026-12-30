import type { InlineButton } from "./inline-buttons.ts";
import type { RenderFrame } from "./render-frame.ts";
import type { Component } from "./tui.ts";

export const LAYOUT_NODE = Symbol.for("@hansjm10/volt-tui/layout-node");

export interface LayoutViewport {
	width: number;
	height: number;
}

export type LayoutButtonsProvider = (viewport: LayoutViewport) => readonly InlineButton[];

export interface StackLayoutEntry {
	component: Component;
	basis?: number | "auto";
	grow?: number;
	shrink?: number;
	minSize?: number;
	maxSize?: number;
	visible?: (viewport: LayoutViewport) => boolean;
	onPointerDown?: () => void;
}

export interface StackLayoutNode {
	type: "vstack" | "hstack";
	entries: readonly StackLayoutEntry[];
	gap: number;
	align: "stretch" | "start" | "center" | "end";
	buttons?: LayoutButtonsProvider;
	onPointerDown?: () => void;
}

export type ScrollViewScrollbar = "hidden" | "auto" | "always";

export interface ScrollViewScrollToOptions {
	/** Keep follow-end disabled even when the target is the current content end. */
	disableFollow?: boolean;
}

/** Scroll contract shared by every scrollable layout node (`ScrollView`, `VirtualList`). */
export interface Scrollable {
	/** First content line in view. */
	readonly scrollTop: number;
	readonly viewportHeight: number;
	readonly primary: boolean;
	readonly overscroll: "chain" | "contain";
	readonly isFollowingEnd: boolean;
	readonly isScrollbarVisible: boolean;
	readonly scrollbarStyle: (text: string) => string;
	scrollTo(scrollTop: number, options?: ScrollViewScrollToOptions): void;
	/** Scroll by a line delta and return the part of it that could not be applied. */
	scrollBy(lines: number): number;
	scrollToStart(): void;
	scrollToEnd(): void;
	setScrollbarActive(active: boolean): void;
}

export interface ScrollLayoutState extends Scrollable {
	getContentWidth(width: number): number;
	updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): boolean;
}

export interface ScrollLayoutNode {
	type: "scroll";
	component: Component;
	state: ScrollLayoutState;
	buttons?: LayoutButtonsProvider;
	onPointerDown?: () => void;
}

/** The rows a list shows in its viewport. */
export interface ListViewport {
	/** Every row that intersects the viewport, from the first row's first line. */
	readonly frame: RenderFrame;
	/** Lines of `frame` above the viewport. */
	readonly lineOffset: number;
}

/** Identity and exact height of one row rendered into a `ListViewport` frame. */
export interface ListViewportRow {
	readonly key: string;
	readonly height: number;
}

/** A list row's identity and position at the last laid-out width. */
export interface ListRowInfo {
	readonly key: string;
	/** First content line of the row; rows above it that are not measured yet count with estimated heights. */
	readonly start: number;
	/** The row starts a user prompt. */
	readonly prompt: boolean;
	/** Changes whenever the row's rendered lines may have changed. */
	readonly revision: number;
}

export interface ListLayoutState extends Scrollable {
	/** Content lines at the last laid-out width. Rows not yet measured at that width count with estimated heights. */
	readonly lineCount: number;
	readonly rowCount: number;
	/** The row at `position`, without rendering it. */
	rowAt(position: number): ListRowInfo | undefined;
	rowPosition(key: string): number | undefined;
	/** The row at `position` rendered at the last laid-out width. */
	renderRowAt(position: number): RenderFrame | undefined;
	/** Row and line offset holding content line `line`, without measuring rows. */
	locateLine(line: number): { position: number; offset: number } | undefined;
	getContentWidth(width: number): number;
	/** Exact content height at `width`; measures every row that has no exact height at that width. */
	measureHeight(width: number): number;
	/** Lay out the viewport at a content width and height, rendering only the rows in view. */
	layoutViewport(width: number, viewportHeight: number, requestRender: () => void): ListViewport;
}

export interface ListLayoutNode {
	type: "list";
	state: ListLayoutState;
	/** Rows included in the last `layoutViewport` frame, in order. */
	viewportRows: () => readonly ListViewportRow[];
	/** Exact reusable height at the current width, never a scroll-position estimate. */
	cachedRowHeight: (position: number) => number | undefined;
	buttons?: LayoutButtonsProvider;
	onPointerDown?: () => void;
}

export type LayoutNode = StackLayoutNode | ScrollLayoutNode | ListLayoutNode;

export interface LayoutComponent extends Component {
	[LAYOUT_NODE](): LayoutNode;
}

export function getLayoutNode(component: Component): LayoutNode | undefined {
	const candidate = component as Partial<LayoutComponent>;
	return typeof candidate[LAYOUT_NODE] === "function" ? candidate[LAYOUT_NODE]() : undefined;
}
