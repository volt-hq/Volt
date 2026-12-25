import type { LoaderIndicatorOptions } from "@hansjm10/volt-tui";
import { theme } from "../../../../core/theme/runtime.ts";
import type { ColorMode, ThemeColor } from "../../../../core/theme/types.ts";
import {
	BRAILLE_BITS,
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
import { distanceToPolygon, getBoltPalette, transformHalves } from "./volt-bolt.ts";

/**
 * Compact 1-row, 3-cell inline 2x4 Braille snapping Volt bolt indicator for the working status row.
 *
 * Uses Volt's two-piece bolt geometry (`BOLT_HALVES`) with a subtle spring-snap cycle
 * (apart -> damped spring snap -> brief joined hold with bright impact -> ease apart),
 * tinted to match the active mode (Build violet, Plan cyan, Bash green).
 *
 * Every emitted glyph is strictly 1 terminal cell wide (visibleWidth === 3 per frame).
 */

export const WORKING_BOLT_COLS = 3;
export const WORKING_BOLT_FRAME_COUNT = 24;
export const WORKING_BOLT_INTERVAL_MS = 85;
export const WORKING_BOLT_CYCLE_MS = WORKING_BOLT_FRAME_COUNT * WORKING_BOLT_INTERVAL_MS;

const APART_HOLD_MS = 240;
const SNAP_DURATION_MS = 720;
const JOINED_HOLD_MS = 560;
const DRIFT_DURATION_MS = WORKING_BOLT_CYCLE_MS - APART_HOLD_MS - SNAP_DURATION_MS - JOINED_HOLD_MS;

const FIELD_LEFT = -14;
const FIELD_TOP = 0;
const FIELD_SPAN_X = 128;
const FIELD_SPAN_Y = 136;
const MICRO_DILATION = 10;

interface BakedWorkingCell {
	readonly glyph: string;
	/** 0 = empty, 1 = upper/dark bolt half, 2 = lower/light bolt half. */
	readonly half: 0 | 1 | 2;
}

interface BakedWorkingFrame {
	readonly cells: readonly BakedWorkingCell[];
	readonly snapGlow: number;
}

export interface WorkingBoltOptions {
	/** Mode accent token (`planMode`, `bashMode`, or Build/default violet). */
	readonly modeToken?: ThemeColor;
	/** Render a single static joined frame (defaults to REDUCE_MOTION env check). */
	readonly reducedMotion?: boolean;
	/** Disable ANSI color escapes (defaults to NO_COLOR env check). */
	readonly noColor?: boolean;
	/** Override active color mode (defaults to theme.getColorMode()). */
	readonly colorMode?: ColorMode;
}

/** Bolt separation in [~-0.1, 1] at `elapsedMs` within the working indicator loop. */
export function workingBoltSeparationAt(elapsedMs: number): number {
	const phase = ((elapsedMs % WORKING_BOLT_CYCLE_MS) + WORKING_BOLT_CYCLE_MS) % WORKING_BOLT_CYCLE_MS;
	if (phase < APART_HOLD_MS) return 1;
	const joinedStart = APART_HOLD_MS + SNAP_DURATION_MS;
	if (phase < joinedStart) {
		const s = (phase - APART_HOLD_MS) / SNAP_DURATION_MS;
		return Math.exp(-3.9 * s) * Math.cos(Math.PI * 1.65 * s);
	}
	const driftStart = joinedStart + JOINED_HOLD_MS;
	if (phase < driftStart) return 0;
	const p = clamp((phase - driftStart) / Math.max(1, DRIFT_DURATION_MS), 0, 1);
	return 3 * p * p - 2 * p * p * p;
}

function bakeWorkingFrame(separation: number): BakedWorkingFrame {
	const pw = WORKING_BOLT_COLS * 2;
	const ph = 4;
	const halves = transformHalves(separation);
	const darkPoly = halves[0]!.points;
	const lightPoly = halves[1]!.points;
	const snapGlow = Math.exp(-((separation * 3.0) ** 2));

	const cells: BakedWorkingCell[] = [];
	for (let c = 0; c < WORKING_BOLT_COLS; c++) {
		let mask = 0;
		let darkHits = 0;
		let lightHits = 0;
		for (let sy = 0; sy < 4; sy++) {
			for (let sx = 0; sx < 2; sx++) {
				const u = (c * 2 + sx + 0.5) / pw;
				const v = (sy + 0.5) / ph;
				const dx = FIELD_LEFT + u * FIELD_SPAN_X;
				const dy = FIELD_TOP + v * FIELD_SPAN_Y;
				const dDark = distanceToPolygon(darkPoly, dx, dy);
				const dLight = distanceToPolygon(lightPoly, dx, dy);
				if (dDark <= MICRO_DILATION || dLight <= MICRO_DILATION) {
					mask |= BRAILLE_BITS[sy]![sx]!;
					if (dLight <= dDark) lightHits++;
					else darkHits++;
				}
			}
		}
		if (mask === 0) {
			cells.push({ glyph: " ", half: 0 });
		} else {
			cells.push({
				glyph: String.fromCodePoint(0x2800 + mask),
				half: lightHits >= darkHits ? 2 : 1,
			});
		}
	}

	return { cells, snapGlow };
}

let cachedFrames: readonly BakedWorkingFrame[] | undefined;
let cachedJoinedFrame: BakedWorkingFrame | undefined;

function getBakedFrames(): readonly BakedWorkingFrame[] {
	if (!cachedFrames) {
		const list: BakedWorkingFrame[] = [];
		for (let i = 0; i < WORKING_BOLT_FRAME_COUNT; i++) {
			const elapsedMs = (i / WORKING_BOLT_FRAME_COUNT) * WORKING_BOLT_CYCLE_MS;
			list.push(bakeWorkingFrame(workingBoltSeparationAt(elapsedMs)));
		}
		cachedFrames = list;
	}
	return cachedFrames;
}

function getJoinedFrame(): BakedWorkingFrame {
	if (!cachedJoinedFrame) {
		cachedJoinedFrame = bakeWorkingFrame(0);
	}
	return cachedJoinedFrame;
}

interface WorkingBoltColors {
	readonly dark: Rgb;
	readonly light: Rgb;
	readonly bright: Rgb;
}

function colorsForMode(modeToken: ThemeColor | undefined, lightTheme: boolean): WorkingBoltColors {
	if (modeToken === "planMode" || modeToken === "bashMode") {
		const fallback =
			modeToken === "planMode" ? (lightTheme ? "#0e7490" : "#56b6c2") : lightTheme ? "#15803d" : "#73d13d";
		const primary = resolveThemeRgb(modeToken, fallback);
		if (lightTheme) {
			return {
				dark: blendRgb(primary, { r: 16, g: 24, b: 36 }, 0.35),
				light: primary,
				bright: blendRgb(primary, { r: 10, g: 16, b: 28 }, 0.55),
			};
		}
		return {
			dark: blendRgb(primary, { r: 18, g: 26, b: 38 }, 0.42),
			light: primary,
			bright: blendRgb(primary, { r: 240, g: 252, b: 255 }, 0.72),
		};
	}

	const palette = getBoltPalette(lightTheme);
	return {
		dark: palette.boltDarkHi,
		light: palette.boltLightHi,
		bright: palette.sheen,
	};
}

function styleFrame(
	frame: BakedWorkingFrame,
	colors: WorkingBoltColors | undefined,
	colorMode: ColorMode,
	noColor: boolean,
): string {
	if (noColor || colors === undefined) {
		return frame.cells.map((cell) => cell.glyph).join("");
	}

	let out = "";
	let activeAnsi = "";
	for (const cell of frame.cells) {
		if (cell.half === 0) {
			if (activeAnsi) {
				out += RESET_FG;
				activeAnsi = "";
			}
			out += cell.glyph;
			continue;
		}
		const base = cell.half === 2 ? colors.light : colors.dark;
		const rgb = blendRgb(base, colors.bright, frame.snapGlow * 0.48);
		const ansi = rgbToAnsiFg(rgb, colorMode);
		if (ansi !== activeAnsi) {
			out += ansi;
			activeAnsi = ansi;
		}
		out += cell.glyph;
	}
	if (activeAnsi) out += RESET_FG;
	return out;
}

/**
 * Render the 1-row, 3-cell Braille snapping Volt bolt indicator frames for `Loader`.
 * Returns a single joined static frame under REDUCE_MOTION=1 so `Loader` schedules no timer.
 */
export function renderWorkingBoltFrames(options: WorkingBoltOptions = {}): string[] {
	const reduced = isReducedMotion(options.reducedMotion);
	const noColor = options.noColor ?? isNoColor();
	const colorMode = options.colorMode ?? theme.getColorMode();
	const colors = noColor ? undefined : colorsForMode(options.modeToken, isLightTheme());

	if (reduced) {
		return [styleFrame(getJoinedFrame(), colors, colorMode, noColor)];
	}
	return getBakedFrames().map((frame) => styleFrame(frame, colors, colorMode, noColor));
}

/** Build a `LoaderIndicatorOptions` config for Volt's 1-row snapping Braille bolt working indicator. */
export function createWorkingBoltIndicator(options: WorkingBoltOptions = {}): LoaderIndicatorOptions {
	return {
		frames: renderWorkingBoltFrames(options),
		intervalMs: WORKING_BOLT_INTERVAL_MS,
	};
}
