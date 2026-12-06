import type { ScrollViewScrollbar } from "../layout-node.ts";

export interface ScrollbarVisibilityOptions {
	mode?: ScrollViewScrollbar | undefined;
	style?: ((text: string) => string) | undefined;
	hideDelayMs?: number | undefined;
	/** Called when visibility changes on its own, after the hide delay. */
	requestRender: () => void;
}

/** Scrollbar mode and the transient visibility of an `auto` scrollbar, shared by scrollable components. */
export class ScrollbarVisibility {
	readonly style: (text: string) => string;
	private currentMode: ScrollViewScrollbar;
	private readonly hideDelayMs: number;
	private readonly requestRender: () => void;
	private transientVisible = false;
	private active = false;
	private hideTimer: NodeJS.Timeout | undefined;

	constructor(options: ScrollbarVisibilityOptions) {
		this.currentMode = options.mode ?? "hidden";
		this.style = options.style ?? ((text) => `\x1b[100m${text}\x1b[49m`);
		this.hideDelayMs = Math.max(0, Math.floor(options.hideDelayMs ?? 1000));
		this.requestRender = options.requestRender;
	}

	get mode(): ScrollViewScrollbar {
		return this.currentMode;
	}

	isVisible(contentHeight: number, viewportHeight: number): boolean {
		if (this.currentMode === "always") return viewportHeight > 0;
		return this.currentMode === "auto" && contentHeight > viewportHeight && this.transientVisible;
	}

	/** Content width left beside the scrollbar column. */
	getContentWidth(width: number): number {
		return this.currentMode === "always" && width > 1 ? width - 1 : width;
	}

	/** Returns whether the mode changed. */
	setMode(mode: ScrollViewScrollbar, overflowing: boolean): boolean {
		if (mode === this.currentMode) return false;
		this.currentMode = mode;
		if (mode !== "auto") this.hide();
		else if (this.active) this.markActivity(overflowing);
		return true;
	}

	setActive(active: boolean, overflowing: boolean): void {
		if (active === this.active) return;
		this.active = active;
		this.markActivity(overflowing);
	}

	/** Show an `auto` scrollbar after scrolling, and hide it again after the delay unless it is active. */
	markActivity(overflowing: boolean): void {
		if (this.currentMode !== "auto" || !overflowing) return;
		this.transientVisible = true;
		this.clearTimer();
		if (this.active) return;
		this.hideTimer = setTimeout(() => {
			this.hideTimer = undefined;
			this.transientVisible = false;
			this.requestRender();
		}, this.hideDelayMs);
		this.hideTimer.unref();
	}

	hide(): void {
		this.transientVisible = false;
		this.clearTimer();
	}

	private clearTimer(): void {
		if (!this.hideTimer) return;
		clearTimeout(this.hideTimer);
		this.hideTimer = undefined;
	}
}
