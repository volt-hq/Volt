import {
	LAYOUT_NODE,
	type LayoutButtonsProvider,
	type ScrollLayoutNode,
	type ScrollLayoutState,
	type ScrollViewScrollbar,
	type ScrollViewScrollToOptions,
} from "../layout-node.ts";
import { mapRenderFrameLines, type RenderFrame } from "../render-frame.ts";
import { type Component, Container } from "../tui.ts";
import { ScrollbarVisibility } from "./scrollbar.ts";

export interface ScrollViewOptions {
	axis?: "vertical";
	follow?: "none" | "end";
	primary?: boolean;
	overscroll?: "chain" | "contain";
	scrollbar?: ScrollViewScrollbar;
	scrollbarStyle?: (text: string) => string;
	scrollbarHideDelayMs?: number;
	buttons?: LayoutButtonsProvider;
	onPointerDown?: () => void;
}

export class ScrollView extends Container implements ScrollLayoutState {
	private readonly child: Component;
	private readonly followEnd: boolean;
	private currentPrimary: boolean;
	readonly overscroll: "chain" | "contain";
	private readonly scrollbarVisibility: ScrollbarVisibility;
	private readonly buttons: LayoutButtonsProvider | undefined;
	private readonly onPointerDown: (() => void) | undefined;
	private currentScrollTop = 0;
	private contentHeight = 0;
	private currentViewportHeight = 0;
	private followingEnd: boolean;
	private followSuppressedAtEnd = false;
	private requestRenderCallback: (() => void) | undefined;

	constructor(component: Component, options: ScrollViewOptions = {}) {
		super();
		if (options.axis !== undefined && options.axis !== "vertical") {
			throw new Error(`Unsupported ScrollView axis: ${options.axis}`);
		}
		this.child = component;
		this.children.push(component);
		this.followEnd = (options.follow ?? "none") === "end";
		this.followingEnd = this.followEnd;
		this.currentPrimary = options.primary ?? false;
		this.overscroll = options.overscroll ?? "chain";
		this.buttons = options.buttons;
		this.onPointerDown = options.onPointerDown;
		this.scrollbarVisibility = new ScrollbarVisibility({
			mode: options.scrollbar,
			style: options.scrollbarStyle,
			hideDelayMs: options.scrollbarHideDelayMs,
			requestRender: () => this.requestRenderCallback?.(),
		});
	}

	get scrollTop(): number {
		return this.currentScrollTop;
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

	get viewportHeight(): number {
		return this.currentViewportHeight;
	}

	get scrollbar(): ScrollViewScrollbar {
		return this.scrollbarVisibility.mode;
	}

	get scrollbarStyle(): (text: string) => string {
		return this.scrollbarVisibility.style;
	}

	get isScrollbarVisible(): boolean {
		return this.scrollbarVisibility.isVisible(this.contentHeight, this.currentViewportHeight);
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		if (!this.scrollbarVisibility.setMode(scrollbar, this.isOverflowing)) return;
		this.requestRenderCallback?.();
	}

	getContentWidth(width: number): number {
		return this.scrollbarVisibility.getContentWidth(width);
	}

	private get isOverflowing(): boolean {
		return this.contentHeight > this.currentViewportHeight;
	}

	private markScrollbarActivity(): void {
		this.scrollbarVisibility.markActivity(this.isOverflowing);
	}

	setScrollbarActive(active: boolean): void {
		this.scrollbarVisibility.setActive(active, this.isOverflowing);
	}

	scrollTo(scrollTop: number, options: ScrollViewScrollToOptions = {}): void {
		const requested = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : this.currentScrollTop;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const next = Math.max(0, Math.min(maxScrollTop, requested));
		const nextFollowSuppressedAtEnd = options.disableFollow === true && next === maxScrollTop;
		const nextFollowingEnd = !nextFollowSuppressedAtEnd && this.followEnd && next === maxScrollTop;
		if (
			next === this.currentScrollTop &&
			nextFollowingEnd === this.followingEnd &&
			nextFollowSuppressedAtEnd === this.followSuppressedAtEnd
		) {
			return;
		}
		const moved = next !== this.currentScrollTop;
		this.currentScrollTop = next;
		this.followingEnd = nextFollowingEnd;
		this.followSuppressedAtEnd = nextFollowSuppressedAtEnd;
		if (moved) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollBy(lines: number): number {
		const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
		if (requested === 0) return 0;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const start = this.followingEnd ? maxScrollTop : this.currentScrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + requested));
		const moved = next - start;
		const wasFollowingEnd = this.followingEnd;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd && next === maxScrollTop;
		this.followSuppressedAtEnd = false;
		if (moved !== 0) this.markScrollbarActivity();
		if (moved !== 0 || this.followingEnd !== wasFollowingEnd) this.requestRenderCallback?.();
		return requested - moved;
	}

	scrollToStart(): void {
		const changed =
			this.currentScrollTop !== 0 ||
			this.followingEnd !== (this.followEnd && this.contentHeight <= this.currentViewportHeight);
		this.currentScrollTop = 0;
		this.followingEnd = this.followEnd && this.contentHeight <= this.currentViewportHeight;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	scrollToEnd(): void {
		const next = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const changed = this.currentScrollTop !== next || this.followingEnd !== this.followEnd;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): boolean {
		const previousViewportHeight = this.currentViewportHeight;
		const previousScrollTop = this.currentScrollTop;
		const previousFollowingEnd = this.followingEnd;
		const previousScrollbarVisible = this.isScrollbarVisible;
		this.contentHeight = Math.max(0, Math.floor(contentHeight));
		this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
		this.requestRenderCallback = requestRender;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		if (this.followingEnd) this.currentScrollTop = maxScrollTop;
		else this.currentScrollTop = Math.max(0, Math.min(this.currentScrollTop, maxScrollTop));
		if (this.currentScrollTop < maxScrollTop) this.followSuppressedAtEnd = false;
		if (this.followEnd && this.currentScrollTop === maxScrollTop && !this.followSuppressedAtEnd) {
			this.followingEnd = true;
		}
		if (!this.isOverflowing) this.scrollbarVisibility.hide();
		return (
			this.currentViewportHeight !== previousViewportHeight ||
			this.currentScrollTop !== previousScrollTop ||
			this.followingEnd !== previousFollowingEnd ||
			this.isScrollbarVisible !== previousScrollbarVisible
		);
	}

	override addChild(_component: Component): void {
		throw new Error("ScrollView has exactly one child");
	}

	override removeChild(_component: Component): void {
		throw new Error("ScrollView child cannot be removed");
	}

	override clear(): void {
		throw new Error("ScrollView child cannot be cleared");
	}

	override render(width: number): RenderFrame {
		const contentWidth = this.getContentWidth(width);
		const frame = this.child.render(contentWidth);
		return contentWidth === width ? frame : mapRenderFrameLines(frame, (line) => `${line} `);
	}

	[LAYOUT_NODE](): ScrollLayoutNode {
		return {
			type: "scroll",
			component: this.child,
			state: this,
			...(this.buttons === undefined ? {} : { buttons: this.buttons }),
			...(this.onPointerDown === undefined ? {} : { onPointerDown: this.onPointerDown }),
		};
	}
}
