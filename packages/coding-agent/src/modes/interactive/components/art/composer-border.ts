import { onAnimationTick } from "@hansjm10/volt-tui";
import { theme } from "../../../../core/theme/runtime.ts";
import type { ColorMode, ThemeColor } from "../../../../core/theme/types.ts";
import {
	blendRgb,
	clamp,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	type Rgb,
	resolveThemeRgb,
	rgbToAnsiFg,
} from "./braille-canvas.ts";

/**
 * Animated composer border styling for Build, Plan, and Bash modes:
 * - Calm static border except during a switch (zero timer, zero per-character overhead).
 * - Crisp left-to-right color wipe (~550ms) with bright leading edge when switching modes
 *   (e.g. Build violet <-> Plan cyan <-> Bash green).
 * - Static under REDUCE_MOTION=1 and NO_COLOR.
 */

export const COMPOSER_WIPE_DURATION_MS = 550;

export interface ComposerBorderOptions {
	/** Force reduced-motion static rendering (defaults to REDUCE_MOTION env check). */
	readonly reducedMotion?: boolean;
	/** Optional clock injection for deterministic tests (defaults to performance.now). */
	readonly now?: () => number;
}

const DARK_FLASH_TARGET: Rgb = { r: 245, g: 240, b: 255 };
const LIGHT_FLASH_TARGET: Rgb = { r: 24, g: 18, b: 42 };
const WIPE_LEADING_WIDTH = 0.18;

function fallbackHexForToken(token: ThemeColor, lightTheme: boolean): string {
	if (token === "planMode") return lightTheme ? "#0e7490" : "#56b6c2";
	if (token === "bashMode") return lightTheme ? "#15803d" : "#73d13d";
	if (token === "thinkingOff" || token === "thinkingMinimal") return lightTheme ? "#767676" : "#6e6e6e";
	return lightTheme ? "#7c3aed" : "#9575e0";
}

function flashTargetRgb(base: Rgb, lightTheme: boolean): Rgb {
	return lightTheme ? blendRgb(base, LIGHT_FLASH_TARGET, 0.5) : blendRgb(base, DARK_FLASH_TARGET, 0.78);
}

/**
 * Stateful animator for the interactive composer border.
 * Listens to the shared animation clock only during a mode-switch wipe, and
 * keeps zero timers running otherwise.
 */
export class ComposerBorderAnimator {
	private readonly requestRender: () => void;
	private readonly reducedMotion: boolean;
	private readonly now: () => number;

	private token: ThemeColor = "thinkingMedium";
	private initialized = false;

	private wiping = false;
	private wipeStartedAt = 0;
	private previousRgb: Rgb | undefined;

	private cachedBaseRgb: Rgb | undefined;
	private cachedBrightRgb: Rgb | undefined;
	private cachedLight: boolean | undefined;

	private endTicks: (() => void) | undefined;

	constructor(requestRender: () => void, options: ComposerBorderOptions = {}) {
		this.requestRender = requestRender;
		this.reducedMotion = isReducedMotion(options.reducedMotion);
		this.now = options.now ?? (() => performance.now());
	}

	get activeToken(): ThemeColor {
		return this.token;
	}

	get isReducedMotion(): boolean {
		return this.reducedMotion;
	}

	get isAnimating(): boolean {
		return !this.reducedMotion && !isNoColor() && this.wiping;
	}

	/** Update the composer's border theme token. */
	setMode(token: ThemeColor): void {
		if (!this.initialized) {
			this.initialized = true;
			this.token = token;
			this.invalidate();
			this.syncTimer();
			return;
		}

		if (token !== this.token) {
			const prevRgb = this.resolveColors().base;
			this.token = token;
			this.invalidate();
			if (!this.reducedMotion && !isNoColor()) {
				this.previousRgb = prevRgb;
				this.wipeStartedAt = this.now();
				this.wiping = true;
			}
		}

		this.syncTimer();
	}

	/** Clear cached theme RGB colors so theme switches take effect immediately. */
	invalidate(): void {
		this.cachedBaseRgb = undefined;
		this.cachedBrightRgb = undefined;
		this.cachedLight = undefined;
	}

	/** Stop any active border animation. */
	stop(): void {
		this.endTicks?.();
		this.endTicks = undefined;
		this.wiping = false;
	}

	/**
	 * Render a border string passed through `Editor.borderColor`.
	 * Styles top (`╭...╮`) and bottom (`╰...╯`) borders per character while animating;
	 * falls back to flat `theme.fg(token, text)` while idle or under NO_COLOR/REDUCE_MOTION.
	 */
	renderLine(text: string): string {
		if (!this.refreshActiveState() || isNoColor()) {
			return theme.fg(this.token, text);
		}
		if (text.startsWith("╭") || text.startsWith("╰")) {
			return this.styleHorizontalBorder(text);
		}
		return theme.fg(this.token, text);
	}

	/** Render a left or right vertical border cell (`│`) while animating, or undefined when idle. */
	renderSide(side: "left" | "right"): string | undefined {
		if (!this.refreshActiveState() || isNoColor()) {
			return undefined;
		}
		const rgb = this.colorAt(side === "left" ? 0 : 1, this.now());
		const mode: ColorMode = theme.getColorMode();
		return `${rgbToAnsiFg(rgb, mode)}│${RESET_FG}`;
	}

	private resolveColors(): { base: Rgb; bright: Rgb } {
		const light = isLightTheme();
		if (this.cachedBaseRgb === undefined || this.cachedBrightRgb === undefined || this.cachedLight !== light) {
			const base = resolveThemeRgb(this.token, fallbackHexForToken(this.token, light));
			this.cachedBaseRgb = base;
			this.cachedBrightRgb = flashTargetRgb(base, light);
			this.cachedLight = light;
		}
		return { base: this.cachedBaseRgb, bright: this.cachedBrightRgb };
	}

	private refreshActiveState(): boolean {
		if (this.reducedMotion || isNoColor()) return false;
		if (this.wiping && this.now() - this.wipeStartedAt >= COMPOSER_WIPE_DURATION_MS) {
			this.wiping = false;
			this.previousRgb = undefined;
			this.syncTimer();
		}
		return this.wiping;
	}

	private syncTimer(): void {
		if (!this.isAnimating) {
			this.endTicks?.();
			this.endTicks = undefined;
			return;
		}
		this.endTicks ??= onAnimationTick(() => {
			if (this.wiping && this.now() - this.wipeStartedAt >= COMPOSER_WIPE_DURATION_MS) {
				this.wiping = false;
				this.previousRgb = undefined;
				this.syncTimer();
			}
			this.requestRender();
		});
	}

	private styleHorizontalBorder(text: string): string {
		const chars = Array.from(text);
		if (chars.length === 0) return "";
		const timestamp = this.now();
		const mode: ColorMode = theme.getColorMode();
		const denom = Math.max(1, chars.length - 1);

		let out = "";
		let activeAnsi = "";
		for (let i = 0; i < chars.length; i++) {
			const rgb = this.colorAt(i / denom, timestamp);
			const ansi = rgbToAnsiFg(rgb, mode);
			if (ansi !== activeAnsi) {
				out += ansi;
				activeAnsi = ansi;
			}
			out += chars[i]!;
		}
		return activeAnsi ? `${out}${RESET_FG}` : out;
	}

	/** The color at `u`, from 0 at the border's left end to 1 at its right one. */
	private colorAt(u: number, timestamp: number): Rgb {
		const { base, bright } = this.resolveColors();
		if (!this.wiping || this.previousRgb === undefined) return base;
		const progress = clamp((timestamp - this.wipeStartedAt) / COMPOSER_WIPE_DURATION_MS, 0, 1);
		if (u > progress) {
			return this.previousRgb;
		}
		const dist = progress - u;
		const flash = dist < WIPE_LEADING_WIDTH ? 0.5 * (1 + Math.cos((Math.PI * dist) / WIPE_LEADING_WIDTH)) : 0;
		return blendRgb(base, bright, flash * 0.92);
	}
}
