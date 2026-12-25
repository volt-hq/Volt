import { ANIMATION_INTERVAL_MS, onAnimationTick } from "../animation-clock.ts";
import { concatRenderFrames, createRenderFrame, type RenderFrame } from "../render-frame.ts";
import type { TUI } from "../tui.ts";
import { tuiProfiles } from "../tui-profile.ts";
import { Text } from "./text.ts";

export interface LoaderIndicatorOptions {
	/** Animation frames. Use an empty array to hide the indicator. */
	frames?: string[];
	/**
	 * Frame interval in milliseconds for animated indicators. Frames change on the shared animation clock, which ticks
	 * every {@link ANIMATION_INTERVAL_MS}: a shorter interval keeps its speed and skips frames.
	 */
	intervalMs?: number;
}

/** The spinner a loader shows unless it is given an indicator, one frame every {@link LOADER_INTERVAL_MS}. */
export const LOADER_FRAMES: readonly string[] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const LOADER_INTERVAL_MS = 80;

/**
 * Loader component that updates with an optional spinning animation.
 */
export class Loader extends Text {
	private frames = [...LOADER_FRAMES];
	private intervalMs = LOADER_INTERVAL_MS;
	private currentFrame = 0;
	private endTicks: (() => void) | undefined;
	private ui: TUI | null = null;
	private renderIndicatorVerbatim = false;
	private spinnerColorFn: (str: string) => string;
	private messageColorFn: (str: string) => string;
	private message: string = "Loading...";

	constructor(
		ui: TUI,
		spinnerColorFn: (str: string) => string,
		messageColorFn: (str: string) => string,
		message: string = "Loading...",
		indicator?: LoaderIndicatorOptions,
	) {
		super("", 1, 0);
		this.ui = ui;
		this.spinnerColorFn = spinnerColorFn;
		this.messageColorFn = messageColorFn;
		this.message = message;
		this.setIndicator(indicator);
	}

	override render(width: number): RenderFrame {
		return concatRenderFrames([createRenderFrame([""]), super.render(width)]);
	}

	start(): void {
		this.currentFrame = 0;
		this.updateDisplay();
		this.restartAnimation();
	}

	stop(): void {
		this.endTicks?.();
		this.endTicks = undefined;
	}

	setMessage(message: string): void {
		this.message = message;
		this.updateDisplay();
	}

	setIndicator(indicator?: LoaderIndicatorOptions): void {
		this.renderIndicatorVerbatim = indicator !== undefined;
		this.frames = indicator?.frames !== undefined ? [...indicator.frames] : [...LOADER_FRAMES];
		this.intervalMs = indicator?.intervalMs && indicator.intervalMs > 0 ? indicator.intervalMs : LOADER_INTERVAL_MS;
		this.start();
	}

	private restartAnimation(): void {
		this.stop();
		if (this.frames.length <= 1) {
			return;
		}
		let profile = this.ui ? tuiProfiles.get(this.ui.terminal) : undefined;
		const startedAt = performance.now();
		let lastTick = profile ? startedAt : undefined;
		this.endTicks = onAnimationTick(() => {
			const current = this.ui ? tuiProfiles.get(this.ui.terminal) : undefined;
			lastTick = current?.loaderTick(current === profile ? lastTick : undefined, ANIMATION_INTERVAL_MS);
			profile = current;
			const frame = Math.floor((performance.now() - startedAt) / this.intervalMs) % this.frames.length;
			if (frame === this.currentFrame) return;
			this.currentFrame = frame;
			this.updateDisplay();
		});
	}

	private updateDisplay(): void {
		const frame = this.frames[this.currentFrame] ?? "";
		const renderedFrame = this.renderIndicatorVerbatim ? frame : this.spinnerColorFn(frame);
		const indicator = frame.length > 0 ? `${renderedFrame} ` : "";
		this.setText(`${indicator}${this.messageColorFn(this.message)}`);
		if (this.ui) {
			this.ui.requestRender();
		}
	}
}
