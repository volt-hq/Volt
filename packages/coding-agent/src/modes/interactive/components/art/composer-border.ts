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
 * - Calm static border while idle/typing (zero timer, zero per-character overhead).
 * - Crisp left-to-right color wipe (~550ms) with bright leading edge when switching modes
 *   (e.g. Build violet <-> Plan cyan <-> Bash green).
 * - Smooth orbiting perimeter glint around the composer border while Volt is working.
 * - Static under REDUCE_MOTION=1 and NO_COLOR.
 */

export const COMPOSER_BORDER_INTERVAL_MS = 60;
export const COMPOSER_WIPE_DURATION_MS = 550;
export const COMPOSER_GLINT_CYCLE_MS = 3200;

export type ComposerBorderEdge = "top" | "bottom" | "left" | "right";

export interface ComposerBorderOptions {
	/** Force reduced-motion static rendering (defaults to REDUCE_MOTION env check). */
	readonly reducedMotion?: boolean;
	/** Optional clock injection for deterministic tests (defaults to performance.now). */
	readonly now?: () => number;
}

const DARK_GLINT_TARGET: Rgb = { r: 245, g: 240, b: 255 };
const LIGHT_GLINT_TARGET: Rgb = { r: 24, g: 18, b: 42 };
const WIPE_LEADING_WIDTH = 0.18;
const GLINT_HALF_WIDTH = 0.14;

function fallbackHexForToken(token: ThemeColor, lightTheme: boolean): string {
	if (token === "planMode") return lightTheme ? "#0e7490" : "#56b6c2";
	if (token === "bashMode") return lightTheme ? "#15803d" : "#73d13d";
	if (token === "thinkingOff" || token === "thinkingMinimal") return lightTheme ? "#767676" : "#6e6e6e";
	return lightTheme ? "#7c3aed" : "#9575e0";
}

function glintTargetRgb(base: Rgb, lightTheme: boolean): Rgb {
	return lightTheme ? blendRgb(base, LIGHT_GLINT_TARGET, 0.5) : blendRgb(base, DARK_GLINT_TARGET, 0.78);
}

/** Map a normalized edge coordinate to a continuous clockwise [0, 1) perimeter position. */
export function perimeterPosition(edge: ComposerBorderEdge, u: number): number {
	const t = clamp(u, 0, 1);
	if (edge === "top") return t * 0.46;
	if (edge === "right") return 0.46 + t * 0.04;
	if (edge === "bottom") return 0.5 + (1 - t) * 0.46;
	return 0.96 + (1 - t) * 0.04;
}

/**
 * Stateful animator for the interactive composer border.
 * Keeps zero timers running while idle; schedules ~60ms redraws only during a
 * mode-switch wipe or while a turn is actively running.
 */
export class ComposerBorderAnimator {
	private readonly requestRender: () => void;
	private readonly reducedMotion: boolean;
	private readonly now: () => number;

	private token: ThemeColor = "thinkingMedium";
	private initialized = false;
	private working = false;
	private workingStartedAt = 0;

	private wiping = false;
	private wipeStartedAt = 0;
	private previousRgb: Rgb | undefined;

	private cachedBaseRgb: Rgb | undefined;
	private cachedBrightRgb: Rgb | undefined;
	private cachedLight: boolean | undefined;

	private timer: NodeJS.Timeout | undefined;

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
		return !this.reducedMotion && !isNoColor() && (this.wiping || this.working);
	}

	/** Update the composer's border theme token and working state. */
	setMode(token: ThemeColor, working: boolean): void {
		const timestamp = this.now();
		if (!this.initialized) {
			this.initialized = true;
			this.token = token;
			this.working = working;
			if (working) this.workingStartedAt = timestamp;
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
				this.wipeStartedAt = timestamp;
				this.wiping = true;
			}
		}

		if (working !== this.working) {
			this.working = working;
			if (working) {
				this.workingStartedAt = timestamp;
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

	/** Stop any active border animation timer. */
	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		this.wiping = false;
		this.working = false;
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
		if (text.startsWith("╭")) {
			return this.styleHorizontalBorder(text, "top");
		}
		if (text.startsWith("╰")) {
			return this.styleHorizontalBorder(text, "bottom");
		}
		return theme.fg(this.token, text);
	}

	/** Render a left or right vertical border cell (`│`) while animating, or undefined when idle. */
	renderSide(side: "left" | "right", rowIndex: number, rowCount: number): string | undefined {
		if (!this.refreshActiveState() || isNoColor()) {
			return undefined;
		}
		const u = (rowIndex + 0.5) / Math.max(1, rowCount);
		const rgb = this.colorAt(side, u, this.now());
		const mode: ColorMode = theme.getColorMode();
		return `${rgbToAnsiFg(rgb, mode)}│${RESET_FG}`;
	}

	private resolveColors(): { base: Rgb; bright: Rgb } {
		const light = isLightTheme();
		if (this.cachedBaseRgb === undefined || this.cachedBrightRgb === undefined || this.cachedLight !== light) {
			const base = resolveThemeRgb(this.token, fallbackHexForToken(this.token, light));
			this.cachedBaseRgb = base;
			this.cachedBrightRgb = glintTargetRgb(base, light);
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
		return this.wiping || this.working;
	}

	private syncTimer(): void {
		const active = !this.reducedMotion && !isNoColor() && (this.wiping || this.working);
		if (!active) {
			if (this.timer !== undefined) {
				clearInterval(this.timer);
				this.timer = undefined;
			}
			return;
		}
		if (this.timer !== undefined) return;
		this.timer = setInterval(() => {
			if (this.wiping && this.now() - this.wipeStartedAt >= COMPOSER_WIPE_DURATION_MS) {
				this.wiping = false;
				this.previousRgb = undefined;
				if (!this.working) {
					this.syncTimer();
				}
			}
			this.requestRender();
		}, COMPOSER_BORDER_INTERVAL_MS);
		this.timer.unref();
	}

	private styleHorizontalBorder(text: string, edge: "top" | "bottom"): string {
		const chars = Array.from(text);
		if (chars.length === 0) return "";
		const timestamp = this.now();
		const mode: ColorMode = theme.getColorMode();
		const denom = Math.max(1, chars.length - 1);

		let out = "";
		let activeAnsi = "";
		for (let i = 0; i < chars.length; i++) {
			const rgb = this.colorAt(edge, i / denom, timestamp);
			const ansi = rgbToAnsiFg(rgb, mode);
			if (ansi !== activeAnsi) {
				out += ansi;
				activeAnsi = ansi;
			}
			out += chars[i]!;
		}
		return activeAnsi ? `${out}${RESET_FG}` : out;
	}

	private colorAt(edge: ComposerBorderEdge, u: number, timestamp: number): Rgb {
		const { base, bright } = this.resolveColors();
		if (this.wiping && this.previousRgb !== undefined) {
			const progress = clamp((timestamp - this.wipeStartedAt) / COMPOSER_WIPE_DURATION_MS, 0, 1);
			const edgeU = edge === "left" ? 0 : edge === "right" ? 1 : u;
			if (edgeU > progress) {
				return this.previousRgb;
			}
			const dist = progress - edgeU;
			const flash = dist < WIPE_LEADING_WIDTH ? 0.5 * (1 + Math.cos((Math.PI * dist) / WIPE_LEADING_WIDTH)) : 0;
			return blendRgb(base, bright, flash * 0.92);
		}

		if (this.working) {
			const elapsed = Math.max(0, timestamp - this.workingStartedAt);
			const orbit = (elapsed % COMPOSER_GLINT_CYCLE_MS) / COMPOSER_GLINT_CYCLE_MS;
			const pos = perimeterPosition(edge, u);
			let dist = Math.abs(pos - orbit);
			if (dist > 0.5) dist = 1 - dist;
			const glow = dist < GLINT_HALF_WIDTH ? 0.5 * (1 + Math.cos((Math.PI * dist) / GLINT_HALF_WIDTH)) : 0;
			return blendRgb(base, bright, glow * 0.9);
		}

		return base;
	}
}
