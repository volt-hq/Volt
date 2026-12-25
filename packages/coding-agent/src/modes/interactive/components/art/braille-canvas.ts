import { theme } from "../../../../core/theme/runtime.ts";
import { ansi256ToHex, hexToRgb, rgbTo256 } from "../../../../core/theme/tokens.ts";
import type { ColorMode, ThemeBg, ThemeColor, ThemeColorValue } from "../../../../core/theme/types.ts";

/**
 * Reusable 2x4 Unicode Braille rasterizer, responsive size tiers, cached frame banks,
 * theme-aware RGB color blending, and NO_COLOR / reduced-motion helpers.
 *
 * Every emitted glyph is strictly 1 terminal cell wide (space or U+2801..U+28FF).
 */

export interface Rgb {
	readonly r: number;
	readonly g: number;
	readonly b: number;
}

export const RESET_FG = "\x1b[39m";
export const RESET_STYLE = "\x1b[0m";

export type SizeTier = "compact" | "medium" | "large";

export interface TierDimensions {
	readonly cols: number;
	readonly rows: number;
}

/** Responsive terminal cell dimensions (columns x rows) per size tier. */
export const TIER_DIMENSIONS: Readonly<Record<SizeTier, TierDimensions>> = {
	compact: { cols: 26, rows: 9 },
	medium: { cols: 38, rows: 13 },
	large: { cols: 50, rows: 17 },
};

/**
 * Braille dot bit offsets inside a 2x4 sub-cell block (Unicode U+2800..U+28FF):
 * col 0: bits 0,1,2,6 (0x01, 0x02, 0x04, 0x40)
 * col 1: bits 3,4,5,7 (0x08, 0x10, 0x20, 0x80)
 */
export const BRAILLE_BITS = [
	[0x01, 0x08],
	[0x02, 0x10],
	[0x04, 0x20],
	[0x40, 0x80],
] as const;

/** Sparse 1- and 2-dot Braille glyphs (strictly 1 cell wide) for ambient aura fields. */
export const AURA_BRAILLE_GLYPHS = ["⠂", "⠄", "⠐", "⠠", "⠒", "⠤"] as const;

/** Clamp a number to [min, max]. */
export function clamp(value: number, min: number, max: number): number {
	return value < min ? min : value > max ? max : value;
}

/** Whether color output is disabled via the standard NO_COLOR environment variable. */
export function isNoColor(): boolean {
	return process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "";
}

/** Whether animations should render as a static hero frame (explicit override or REDUCE_MOTION). */
export function isReducedMotion(override?: boolean): boolean {
	if (override !== undefined) return override;
	const raw = process.env.REDUCE_MOTION?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}

/** Linearly blend two RGB colors by t in [0, 1]. */
export function blendRgb(from: Rgb, to: Rgb, t: number): Rgb {
	const k = clamp(t, 0, 1);
	return {
		r: Math.round(from.r + (to.r - from.r) * k),
		g: Math.round(from.g + (to.g - from.g) * k),
		b: Math.round(from.b + (to.b - from.b) * k),
	};
}

/** Convert an RGB color to an ANSI foreground escape sequence for the active color mode. */
export function rgbToAnsiFg(rgb: Rgb, mode: ColorMode): string {
	if (mode === "truecolor") {
		return `\x1b[38;2;${rgb.r};${rgb.g};${rgb.b}m`;
	}
	return `\x1b[38;5;${rgbTo256(rgb.r, rgb.g, rgb.b)}m`;
}

/** Resolve a Volt theme color token to an RGB triple, with a safe hex fallback. */
export function resolveThemeRgb(token: ThemeColor | ThemeBg, fallbackHex: string): Rgb {
	const value: ThemeColorValue | undefined = theme.resolvedColors[token];
	if (typeof value === "string" && value.startsWith("#") && value.length === 7) {
		return hexToRgb(value);
	}
	if (typeof value === "number") {
		return hexToRgb(ansi256ToHex(value));
	}
	return hexToRgb(fallbackHex);
}

/** Estimate relative luminance [0, 1] of an RGB color. */
export function relativeLuminance(rgb: Rgb): number {
	return (0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b) / 255;
}

/** True when the active theme is a light theme (dark foreground text on light background). */
export function isLightTheme(): boolean {
	const textRgb = resolveThemeRgb("text", "#d4d4d4");
	return relativeLuminance(textRgb) < 0.45;
}

/** Convert an 8-bit Braille subpixel mask to a single-cell glyph (space when empty). */
export function brailleGlyph(mask: number): string {
	const bits = mask & 0xff;
	return bits === 0 ? " " : String.fromCodePoint(0x2800 + bits);
}

/** Pick the largest responsive size tier that fits inside maxWidth x maxRows. */
export function selectSizeTier(
	maxWidth: number,
	maxRows: number,
	tiers: Readonly<Record<SizeTier, TierDimensions>> = TIER_DIMENSIONS,
): SizeTier | undefined {
	if (maxWidth >= tiers.large.cols && maxRows >= tiers.large.rows) return "large";
	if (maxWidth >= tiers.medium.cols && maxRows >= tiers.medium.rows) return "medium";
	if (maxWidth >= tiers.compact.cols && maxRows >= tiers.compact.rows) return "compact";
	return undefined;
}

/** A single baked terminal cell with its glyph, semantic region tag, and quantized shade (0..10). */
export interface BrailleCell<R extends number = number> {
	readonly glyph: string;
	readonly region: R;
	readonly shade: number;
}

/** A pre-baked frame of Braille cells ready for fast per-theme ANSI rendering. */
export interface BakedBrailleFrame<R extends number = number> {
	readonly width: number;
	readonly rows: readonly (readonly BrailleCell<R>[])[];
}

/** A styled frame ready to center and write into a TUI RenderFrame. */
export interface RenderedBrailleFrame {
	readonly lines: string[];
	readonly width: number;
	readonly frameIndex: number;
}

/** Resolves foreground RGB colors (or NO_COLOR SGR escapes) for baked Braille cells. */
export interface BrailleStyleResolver<R extends number = number> {
	colorForCell(cell: BrailleCell<R>, lightTheme: boolean): Rgb | undefined;
	noColorAnsiForCell?(cell: BrailleCell<R>): string;
}

export interface RenderBrailleOptions {
	readonly mode?: ColorMode;
	readonly noColor?: boolean;
}

/**
 * Mutable 2x4 Braille subpixel canvas for rasterizing vector shapes or procedural fields
 * into a {@link BakedBrailleFrame}.
 */
export class BrailleCanvas<R extends number = number> {
	readonly cols: number;
	readonly rows: number;
	readonly pixelWidth: number;
	readonly pixelHeight: number;
	private readonly masks: Uint8Array;
	private readonly regions: Uint8Array;
	private readonly shades: Uint8Array;
	private readonly customGlyphs: (string | undefined)[];

	constructor(cols: number, rows: number) {
		this.cols = Math.max(0, cols);
		this.rows = Math.max(0, rows);
		this.pixelWidth = this.cols * 2;
		this.pixelHeight = this.rows * 4;
		const totalCells = this.cols * this.rows;
		this.masks = new Uint8Array(totalCells);
		this.regions = new Uint8Array(totalCells);
		this.shades = new Uint8Array(totalCells);
		this.customGlyphs = new Array<string | undefined>(totalCells);
	}

	/** Set a single subpixel dot at (px, py) in [0, cols*2) x [0, rows*4). */
	setDot(px: number, py: number, region: R, shade = 10): void {
		if (px < 0 || py < 0 || px >= this.pixelWidth || py >= this.pixelHeight) return;
		const col = px >> 1;
		const row = py >> 2;
		const idx = row * this.cols + col;
		this.masks[idx] = this.masks[idx]! | BRAILLE_BITS[py & 3]![px & 1]!;
		this.regions[idx] = region;
		this.shades[idx] = clamp(Math.round(shade), 0, 10);
		this.customGlyphs[idx] = undefined;
	}

	/** Set a cell directly with an explicit single-cell glyph, region, and quantized shade (0..10). */
	setCell(col: number, row: number, glyph: string, region: R, shade: number): void {
		if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) return;
		const idx = row * this.cols + col;
		this.customGlyphs[idx] = glyph;
		this.regions[idx] = region;
		this.shades[idx] = clamp(Math.round(shade), 0, 10);
	}

	/** Convert the current canvas state into an immutable {@link BakedBrailleFrame}. */
	toBakedFrame(): BakedBrailleFrame<R> {
		const bakedRows: BrailleCell<R>[][] = [];
		for (let r = 0; r < this.rows; r++) {
			const rowCells: BrailleCell<R>[] = [];
			const rowOffset = r * this.cols;
			for (let c = 0; c < this.cols; c++) {
				const idx = rowOffset + c;
				const region = this.regions[idx]! as R;
				const custom = this.customGlyphs[idx];
				const glyph = custom !== undefined ? custom : brailleGlyph(this.masks[idx]!);
				rowCells.push({
					glyph,
					region,
					shade: this.shades[idx]!,
				});
			}
			bakedRows.push(rowCells);
		}
		return { width: this.cols, rows: bakedRows };
	}
}

/**
 * Lazy per-tier cache of pre-baked looping {@link BakedBrailleFrame} arrays.
 */
export class BrailleFrameBank<R extends number = number> {
	readonly frameCount: number;
	private readonly cache = new Map<SizeTier, readonly BakedBrailleFrame<R>[]>();
	private readonly bake: (tier: SizeTier, frameIndex: number, dims: TierDimensions) => BakedBrailleFrame<R>;
	private readonly tiers: Readonly<Record<SizeTier, TierDimensions>>;

	constructor(
		frameCount: number,
		bake: (tier: SizeTier, frameIndex: number, dims: TierDimensions) => BakedBrailleFrame<R>,
		tiers: Readonly<Record<SizeTier, TierDimensions>> = TIER_DIMENSIONS,
	) {
		this.frameCount = Math.max(1, frameCount);
		this.bake = bake;
		this.tiers = tiers;
	}

	/** Return all baked frames for `tier`, baking and caching them on first access. */
	getFrames(tier: SizeTier): readonly BakedBrailleFrame<R>[] {
		const existing = this.cache.get(tier);
		if (existing) return existing;
		const dims = this.tiers[tier];
		const frames: BakedBrailleFrame<R>[] = [];
		for (let i = 0; i < this.frameCount; i++) {
			frames.push(this.bake(tier, i, dims));
		}
		this.cache.set(tier, frames);
		return frames;
	}

	/** Return a specific frame for `tier`, wrapping `frameIndex` safely into [0, frameCount). */
	getFrame(tier: SizeTier, frameIndex: number): BakedBrailleFrame<R> {
		const frames = this.getFrames(tier);
		const normalized = ((frameIndex % this.frameCount) + this.frameCount) % this.frameCount;
		return frames[normalized]!;
	}

	clear(): void {
		this.cache.clear();
	}
}

/**
 * Render a {@link BakedBrailleFrame} into ANSI-styled terminal lines using the active theme's
 * color mode (truecolor or 256-color fallback), or SGR weight/dim fallbacks under NO_COLOR.
 */
export function renderBrailleFrame<R extends number>(
	frame: BakedBrailleFrame<R>,
	resolver: BrailleStyleResolver<R>,
	options: RenderBrailleOptions = {},
): string[] {
	const noColor = options.noColor ?? isNoColor();
	const mode = options.mode ?? theme.getColorMode();
	const light = !noColor && isLightTheme();
	const lines: string[] = [];

	for (const row of frame.rows) {
		let line = "";
		let activeAnsi = "";
		for (const cell of row) {
			if (cell.region === 0) {
				if (activeAnsi) {
					line += noColor ? RESET_STYLE : RESET_FG;
					activeAnsi = "";
				}
				line += " ";
				continue;
			}

			let ansi = "";
			if (noColor) {
				ansi = resolver.noColorAnsiForCell ? resolver.noColorAnsiForCell(cell) : "";
			} else {
				const rgb = resolver.colorForCell(cell, light);
				if (rgb) ansi = rgbToAnsiFg(rgb, mode);
			}

			if (ansi !== activeAnsi) {
				if (activeAnsi && !ansi) {
					line += noColor ? RESET_STYLE : RESET_FG;
				} else if (noColor && activeAnsi) {
					line += RESET_STYLE + ansi;
				} else {
					line += ansi;
				}
				activeAnsi = ansi;
			}
			line += cell.glyph;
		}
		if (activeAnsi) {
			line += noColor ? RESET_STYLE : RESET_FG;
		}
		lines.push(line);
	}

	return lines;
}
