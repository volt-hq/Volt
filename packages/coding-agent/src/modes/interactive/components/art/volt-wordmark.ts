import { theme } from "../../../../core/theme/runtime.ts";
import { hexToRgb } from "../../../../core/theme/tokens.ts";
import {
	BRAILLE_BITS,
	blendRgb,
	clamp,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	RESET_STYLE,
	type RenderBrailleOptions,
	type Rgb,
	rgbToAnsiFg,
} from "./braille-canvas.ts";
import { type BoltPalette, getBoltPalette, isInsidePolygon, transformHalves } from "./volt-bolt.ts";

/**
 * 2x4 Unicode Braille brand lockups for Volt's startup header and banners:
 * - Full lockup (64x6): two-piece bolt with sparse ambient aura + kerned "VOLT" wordmark.
 * - Side bolt mark (14x6): compact two-piece bolt with ambient aura for side-by-side layouts.
 *
 * Supports both static rendering (reduced motion / settled scrollback) and Option 3 animation:
 * a crisp ~1s one-shot reveal (bolt spring-snap + electric sheen sweep across "VOLT") followed
 * by a calm idle state (stationary bolt/wordmark, breathing aura dots, and periodic soft sheen).
 *
 * Every emitted glyph is strictly 1 terminal cell wide (space or U+2801..U+28FF).
 */

export interface RenderedBrailleArt {
	readonly lines: string[];
	readonly width: number;
}

export interface RenderBrailleLockupOptions extends RenderBrailleOptions {
	/** Elapsed animation time in milliseconds since reveal started; omit for settled static frame. */
	readonly elapsedMs?: number;
	/** Render the static settled frame (defaults to REDUCE_MOTION env check when elapsedMs is provided). */
	readonly reducedMotion?: boolean;
}

export interface StartAnimationState {
	/** Bolt separation during the initial reveal snap (0 once settled). */
	readonly separation: number;
	/** Diagonal sheen center position in normalized [0..1] lockup space (-1 when inactive). */
	readonly sheenPos: number;
	readonly sheenWidth: number;
	readonly sheenStrength: number;
	/** Wordmark brightness wake factor [0..1] during reveal (1 once settled). */
	readonly wordmarkWake: number;
	/** Continuous phase in radians for subtle idle aura breathing. */
	readonly auraPhase: number;
	/** Subtle highlight intensity [0..1] for the version suffix as the sheen passes the right edge. */
	readonly versionSheen: number;
}

export const BRAILLE_LOCKUP_WIDTH = 64;
export const BRAILLE_LOCKUP_ROWS = 6;
export const BRAILLE_BOLT_MARK_WIDTH = 14;
export const BRAILLE_BOLT_MARK_ROWS = 6;

/** Frame interval (~12.5 fps) for smooth reveal snap and low-CPU idle sheen/aura breathing. */
export const START_ANIMATION_INTERVAL_MS = 80;
/** Duration of the one-shot reveal (bolt snap-in + initial electric sheen across VOLT). */
export const START_REVEAL_MS = 1050;
/** Period of the calm idle sheen sweep after reveal finishes. */
export const START_IDLE_CYCLE_MS = 4500;

const REVEAL_SNAP_MS = 580;
const REVEAL_SHEEN_START_MS = 280;
const REVEAL_SHEEN_DURATION_MS = 760;
const IDLE_SHEEN_DURATION_MS = 1150;
const IDLE_INITIAL_DELAY_MS = 2400;
const AURA_BREATH_PERIOD_MS = 3200;

const AURA_DOTS = ["⠂", "⠄", "⠐", "⠠"] as const;
const AURA_ANGLES = [0.35, 1.35, 2.35, 3.25, 4.25, 5.25] as const;

const STATIC_STATE: StartAnimationState = {
	separation: 0,
	sheenPos: -1,
	sheenWidth: 0.2,
	sheenStrength: 0,
	wordmarkWake: 1,
	auraPhase: 0,
	versionSheen: 0,
};

/**
 * Compute deterministic startup animation state at `elapsedMs` since the header appeared:
 * - `0..1050ms`: bolt halves spring-snap together while VOLT wakes up and an electric sheen sweeps across.
 * - `1050ms+`: bolt and VOLT stay stationary while aura dots gently breathe and a soft sheen glides every 4.5s.
 */
export function startAnimationStateAt(elapsedMs: number): StartAnimationState {
	const elapsed = Math.max(0, elapsedMs);
	if (elapsed < START_REVEAL_MS) {
		let separation = 0;
		if (elapsed < REVEAL_SNAP_MS) {
			const s = elapsed / REVEAL_SNAP_MS;
			separation = 0.72 * Math.exp(-3.8 * s) * Math.cos(Math.PI * 1.65 * s);
		}
		const wordmarkWake = clamp(0.28 + (elapsed / 460) * 0.72, 0.28, 1);
		const inSheen = elapsed >= REVEAL_SHEEN_START_MS && elapsed <= REVEAL_SHEEN_START_MS + REVEAL_SHEEN_DURATION_MS;
		const sheenPos = inSheen ? -0.18 + ((elapsed - REVEAL_SHEEN_START_MS) / REVEAL_SHEEN_DURATION_MS) * 1.38 : -1;
		const sheenStrength = inSheen ? 0.95 : 0;
		const versionDist = Math.abs(1.04 - sheenPos);
		const versionSheen =
			inSheen && versionDist < 0.2 ? 0.5 * (1 + Math.cos((Math.PI * versionDist) / 0.2)) * sheenStrength : 0;
		return {
			separation,
			sheenPos,
			sheenWidth: 0.22,
			sheenStrength,
			wordmarkWake,
			auraPhase: 0,
			versionSheen,
		};
	}

	const idleMs = elapsed - START_REVEAL_MS;
	const phase = (idleMs + (START_IDLE_CYCLE_MS - IDLE_INITIAL_DELAY_MS)) % START_IDLE_CYCLE_MS;
	const inSheen = phase < IDLE_SHEEN_DURATION_MS;
	const sheenPos = inSheen ? -0.2 + (phase / IDLE_SHEEN_DURATION_MS) * 1.4 : -1;
	const sheenStrength = inSheen ? 0.78 : 0;
	const auraPhase = (idleMs / AURA_BREATH_PERIOD_MS) * Math.PI * 2;
	const versionDist = Math.abs(1.04 - sheenPos);
	const versionSheen =
		inSheen && versionDist < 0.2 ? 0.5 * (1 + Math.cos((Math.PI * versionDist) / 0.2)) * sheenStrength : 0;
	return {
		separation: 0,
		sheenPos,
		sheenWidth: 0.2,
		sheenStrength,
		wordmarkWake: 1,
		auraPhase,
		versionSheen,
	};
}

interface BakedWordmark {
	readonly masks: Uint8Array;
	readonly shades: Float32Array;
}

interface BakedBoltLayer {
	readonly cols: number;
	readonly rows: number;
	readonly masks: Uint8Array;
	/** 0 = empty, 1 = ambient aura, 2 = upper/dark bolt half, 3 = lower/light bolt half. */
	readonly regions: Uint8Array;
	readonly shades: Float32Array;
	readonly customGlyphs: (string | undefined)[];
	readonly auraIndex: Int8Array;
}

function inLetterV(u: number, v: number): boolean {
	const stroke = 0.24;
	const leftCenter = 0.13 + v * 0.37;
	const rightCenter = 0.87 - v * 0.37;
	if (Math.abs(u - leftCenter) <= stroke / 2) return true;
	if (Math.abs(u - rightCenter) <= stroke / 2) return true;
	return v > 0.84 && Math.abs(u - 0.5) <= 0.13;
}

function inLetterO(u: number, v: number): boolean {
	const dx = Math.abs(u - 0.5) / 0.5;
	const dy = Math.abs(v - 0.5) / 0.5;
	const outer = (dx ** 2.7 + dy ** 2.7) ** (1 / 2.7);
	const ix = Math.abs(u - 0.5) / 0.26;
	const iy = Math.abs(v - 0.5) / 0.29;
	const inner = (ix ** 2.7 + iy ** 2.7) ** (1 / 2.7);
	return outer <= 1.0 && inner >= 1.0;
}

function inLetterL(u: number, v: number): boolean {
	return (u >= 0 && u <= 0.27) || (v >= 0.78 && u <= 0.9);
}

function inLetterT(u: number, v: number): boolean {
	return v <= 0.22 || Math.abs(u - 0.5) <= 0.13;
}

interface LetterSpec {
	readonly test: (u: number, v: number) => boolean;
	readonly widthScale: number;
	readonly kernAfter: number;
}

const VOLT_LETTERS: readonly LetterSpec[] = [
	{ test: inLetterV, widthScale: 1.08, kernAfter: -1 },
	{ test: inLetterO, widthScale: 1.04, kernAfter: 0 },
	{ test: inLetterL, widthScale: 0.84, kernAfter: -5 },
	{ test: inLetterT, widthScale: 1.0, kernAfter: 0 },
];

function bakeWordmark(): BakedWordmark {
	const totalCells = BRAILLE_LOCKUP_WIDTH * BRAILLE_LOCKUP_ROWS;
	const masks = new Uint8Array(totalCells);
	const shades = new Float32Array(totalCells);
	const ox = 28;
	const oy = 0;
	const heightPx = 24;
	const letterWidth = 22;
	const gapPx = 5;

	let totalWidth = 0;
	for (let i = 0; i < VOLT_LETTERS.length; i++) {
		const spec = VOLT_LETTERS[i]!;
		totalWidth += letterWidth * spec.widthScale;
		if (i < VOLT_LETTERS.length - 1) totalWidth += gapPx + spec.kernAfter;
	}

	let curX = ox;
	for (const spec of VOLT_LETTERS) {
		const width = letterWidth * spec.widthScale;
		const startX = Math.floor(curX);
		const endX = Math.ceil(curX + width);
		for (let py = 0; py < heightPx; py++) {
			const v = (py + 0.5 - oy) / heightPx;
			for (let px = startX; px < endX; px++) {
				const u = (px + 0.5 - curX) / width;
				if (u < 0 || u > 1) continue;
				if (spec.test(u, v)) {
					const col = px >> 1;
					const row = py >> 2;
					if (col >= 0 && row >= 0 && col < BRAILLE_LOCKUP_WIDTH && row < BRAILLE_LOCKUP_ROWS) {
						const idx = row * BRAILLE_LOCKUP_WIDTH + col;
						masks[idx] = masks[idx]! | BRAILLE_BITS[py & 3]![px & 1]!;
						const nx = clamp((px - ox) / Math.max(1, totalWidth), 0, 1);
						shades[idx] = clamp(nx * 0.4 + (1 - v) * 0.6, 0, 1);
					}
				}
			}
		}
		curX += width + gapPx + spec.kernAfter;
	}

	return { masks, shades };
}

function bakeBoltLayer(
	cols: number,
	rows: number,
	ox: number,
	widthPx: number,
	heightPx: number,
	maxBoltCol: number,
	separation: number,
): BakedBoltLayer {
	const totalCells = cols * rows;
	const masks = new Uint8Array(totalCells);
	const regions = new Uint8Array(totalCells);
	const shades = new Float32Array(totalCells);
	const customGlyphs = new Array<string | undefined>(totalCells);
	const auraIndex = new Int8Array(totalCells);
	auraIndex.fill(-1);

	const minX = 12;
	const minY = 2;
	const spanX = 76;
	const spanY = 130;
	const scale = Math.min(widthPx / spanX, heightPx / spanY);
	const padX = ox + (widthPx - spanX * scale) / 2;
	const padY = (heightPx - spanY * scale) / 2;
	const halves = transformHalves(separation);
	const maxPx = Math.min(cols * 2, (maxBoltCol + 1) * 2);

	for (let py = 0; py < heightPx; py++) {
		const shade = clamp(py / Math.max(1, heightPx), 0, 1);
		for (let px = 0; px < maxPx; px++) {
			const dx = (px + 0.5 - padX) / scale + minX;
			const dy = (py + 0.5 - padY) / scale + minY;
			for (const half of halves) {
				if (isInsidePolygon(half.points, dx, dy)) {
					const col = px >> 1;
					const row = py >> 2;
					if (col >= 0 && row >= 0 && col <= maxBoltCol && col < cols && row < rows) {
						const idx = row * cols + col;
						masks[idx] = masks[idx]! | BRAILLE_BITS[py & 3]![px & 1]!;
						regions[idx] = half.kind === "dark" ? 2 : 3;
						shades[idx] = shade;
					}
				}
			}
		}
	}

	const cx = (ox + widthPx / 2) / 2;
	const cy = heightPx / 8;
	const rx = Math.max(3.5, (widthPx / 2) * 0.72);
	const ry = Math.max(2.0, (heightPx / 4) * 0.52);
	const placed: Array<readonly [number, number]> = [];

	for (let i = 0; i < AURA_ANGLES.length; i++) {
		const angle = AURA_ANGLES[i]!;
		const radius = i % 2 === 0 ? 1.0 : 1.18;
		const col = Math.round(cx + Math.cos(angle) * rx * radius);
		const row = Math.round(cy + Math.sin(angle) * ry * radius);
		if (col < 0 || row < 0 || col > maxBoltCol || col >= cols || row >= rows) continue;
		const idx = row * cols + col;
		if (masks[idx] !== 0) continue;
		if (placed.some(([pc, pr]) => Math.abs(pc - col) <= 1 && Math.abs(pr - row) <= 1)) continue;
		placed.push([col, row]);
		customGlyphs[idx] = AURA_DOTS[i % AURA_DOTS.length]!;
		regions[idx] = 1;
		shades[idx] = i % 2 === 0 ? 0.7 : 0.4;
		auraIndex[idx] = i;
	}

	return { cols, rows, masks, regions, shades, customGlyphs, auraIndex };
}

let cachedWordmark: BakedWordmark | undefined;
const lockupBoltCache = new Map<number, BakedBoltLayer>();
const sideBoltCache = new Map<number, BakedBoltLayer>();

function getWordmark(): BakedWordmark {
	if (!cachedWordmark) cachedWordmark = bakeWordmark();
	return cachedWordmark;
}

function quantizeSeparation(separation: number): number {
	const quantized = Math.round(separation * 20);
	return Math.abs(quantized) === 0 ? 0 : quantized;
}

function getLockupBolt(separation: number): BakedBoltLayer {
	const key = quantizeSeparation(separation);
	const existing = lockupBoltCache.get(key);
	if (existing) return existing;
	const baked = bakeBoltLayer(BRAILLE_LOCKUP_WIDTH, BRAILLE_LOCKUP_ROWS, 3, 20, 24, 12, key / 20);
	lockupBoltCache.set(key, baked);
	return baked;
}

function getSideBolt(separation: number): BakedBoltLayer {
	const key = quantizeSeparation(separation);
	const existing = sideBoltCache.get(key);
	if (existing) return existing;
	const baked = bakeBoltLayer(
		BRAILLE_BOLT_MARK_WIDTH,
		BRAILLE_BOLT_MARK_ROWS,
		4,
		20,
		24,
		BRAILLE_BOLT_MARK_WIDTH - 1,
		key / 20,
	);
	sideBoltCache.set(key, baked);
	return baked;
}

function resolveAnimationState(options: RenderBrailleLockupOptions): StartAnimationState {
	if (options.elapsedMs === undefined) return STATIC_STATE;
	if (isReducedMotion(options.reducedMotion)) return STATIC_STATE;
	return startAnimationStateAt(options.elapsedMs);
}

function sheenAt(diag: number, state: StartAnimationState): number {
	if (state.sheenStrength <= 0 || state.sheenPos < -0.5) return 0;
	const dist = Math.abs(diag - state.sheenPos);
	if (dist >= state.sheenWidth) return 0;
	return 0.5 * (1 + Math.cos((Math.PI * dist) / state.sheenWidth)) * state.sheenStrength;
}

function mutedBase(lightTheme: boolean): Rgb {
	return lightTheme ? hexToRgb("#b5a6db") : hexToRgb("#543e8a");
}

function sheenHighlight(palette: BoltPalette, lightTheme: boolean): Rgb {
	return lightTheme ? hexToRgb("#3b0764") : palette.sheen;
}

function renderStyledLayers(
	bolt: BakedBoltLayer,
	wordmark: BakedWordmark | undefined,
	state: StartAnimationState,
	options: RenderBrailleOptions,
): string[] {
	const noColor = options.noColor ?? isNoColor();
	const mode = options.mode ?? theme.getColorMode();
	const light = !noColor && isLightTheme();
	const palette = noColor ? undefined : getBoltPalette(light);
	const muted = noColor ? undefined : mutedBase(light);
	const highlight = palette ? sheenHighlight(palette, light) : undefined;
	const animated = state !== STATIC_STATE;

	const lines: string[] = [];
	for (let r = 0; r < bolt.rows; r++) {
		let line = "";
		let activeAnsi = "";
		const v = r / Math.max(1, bolt.rows - 1);

		for (let c = 0; c < bolt.cols; c++) {
			const idx = r * bolt.cols + c;
			const u = c / Math.max(1, bolt.cols - 1);
			const diag = u * 0.82 + v * 0.18;

			const wordMask = wordmark ? wordmark.masks[idx]! : 0;
			const boltRegion = bolt.regions[idx]!;
			if (wordMask === 0 && boltRegion === 0) {
				if (activeAnsi) {
					line += noColor ? RESET_STYLE : RESET_FG;
					activeAnsi = "";
				}
				line += " ";
				continue;
			}

			let glyph: string;
			let ansi = "";

			if (wordMask !== 0 && wordmark) {
				glyph = String.fromCodePoint(0x2800 + wordMask);
				if (noColor) {
					ansi = "\x1b[1m";
				} else if (palette && muted && highlight) {
					const base = light
						? blendRgb(palette.boltDarkLo, palette.boltLightHi, wordmark.shades[idx]! * 0.75)
						: blendRgb(palette.boltLightHi, palette.sheen, wordmark.shades[idx]! * 0.55);
					const woken = state.wordmarkWake < 1 ? blendRgb(muted, base, state.wordmarkWake) : base;
					const s = sheenAt(diag, state);
					const rgb = s > 0 ? blendRgb(woken, highlight, s) : woken;
					ansi = rgbToAnsiFg(rgb, mode);
				}
			} else {
				const custom = bolt.customGlyphs[idx];
				glyph = custom !== undefined ? custom : String.fromCodePoint(0x2800 + bolt.masks[idx]!);
				if (noColor) {
					ansi = boltRegion === 1 ? "\x1b[2m" : "";
				} else if (palette && highlight) {
					let rgb: Rgb;
					if (boltRegion === 1) {
						const baseShade = bolt.shades[idx]!;
						const t = animated
							? clamp(
									baseShade * 0.4 + (0.5 + 0.5 * Math.sin(state.auraPhase + bolt.auraIndex[idx]! * 1.1)) * 0.6,
									0,
									1,
								) * state.wordmarkWake
							: baseShade;
						rgb = blendRgb(palette.auraDim, palette.auraBright, t);
					} else if (boltRegion === 2) {
						const base = blendRgb(palette.boltDarkLo, palette.boltDarkHi, bolt.shades[idx]! * 0.85);
						const s = sheenAt(diag, state);
						rgb = s > 0 ? blendRgb(base, highlight, s * 0.8) : base;
					} else {
						const base = blendRgb(palette.boltLightLo, palette.boltLightHi, bolt.shades[idx]! * 0.9);
						const s = sheenAt(diag, state);
						rgb = s > 0 ? blendRgb(base, highlight, s * 0.9) : base;
					}
					ansi = rgbToAnsiFg(rgb, mode);
				}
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
			line += glyph;
		}
		if (activeAnsi) {
			line += noColor ? RESET_STYLE : RESET_FG;
		}
		lines.push(line);
	}
	return lines;
}

/**
 * Render the 64x6 2x4 Braille Volt lockup (two-piece bolt + kerned "VOLT" wordmark),
 * static by default or animated at `options.elapsedMs` (honoring REDUCE_MOTION and NO_COLOR).
 */
export function renderBrailleLockup(options: RenderBrailleLockupOptions = {}): RenderedBrailleArt {
	const state = resolveAnimationState(options);
	const bolt = getLockupBolt(state.separation);
	return {
		lines: renderStyledLayers(bolt, getWordmark(), state, options),
		width: BRAILLE_LOCKUP_WIDTH,
	};
}

/**
 * Render the 14x6 2x4 Braille Volt bolt emblem with sparse radial aura for side-by-side headers,
 * static by default or animated at `options.elapsedMs` (honoring REDUCE_MOTION and NO_COLOR).
 */
export function renderBrailleBoltMark(options: RenderBrailleLockupOptions = {}): RenderedBrailleArt {
	const state = resolveAnimationState(options);
	const bolt = getSideBolt(state.separation);
	return {
		lines: renderStyledLayers(bolt, undefined, state, options),
		width: BRAILLE_BOLT_MARK_WIDTH,
	};
}
