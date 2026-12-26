import { ANIMATION_INTERVAL_MS, type LoaderIndicatorOptions } from "@hansjm10/volt-tui";
import { theme } from "../../../../core/theme/runtime.ts";
import type { ThemeColor } from "../../../../core/theme/types.ts";
import {
	blendRgb,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	resolveThemeRgb,
	rgbToAnsiFg,
} from "./braille-canvas.ts";

/**
 * The label of a run, with the color of its mode (Build accent, Plan cyan, Bash green) traveling through its letters
 * from left to right. The letters it has not reached or has left are muted, like the rest of the row.
 */

/** Letters the color passes in a second. */
const LETTERS_PER_SECOND = 9;
/** Letters on each side of the color's center that it still tints. */
const HALF_WIDTH = 4;
/** How long the label is all muted before the color enters again. */
const REST_MS = 400;

export type WorkingSweepColor = Extract<ThemeColor, "accent" | "planMode" | "bashMode">;

/** The color of a mode in a theme that leaves it to the terminal. */
const FALLBACK_TINTS: Readonly<Record<WorkingSweepColor, { readonly dark: string; readonly light: string }>> = {
	accent: { dark: "#bf5af2", light: "#7c3aed" },
	planMode: { dark: "#56b6c2", light: "#0e7490" },
	bashMode: { dark: "#73d13d", light: "#15803d" },
};

/** The sweep's color while the composer's border has `border`: Build has one for all its thinking levels. */
export function workingSweepColor(border: ThemeColor): WorkingSweepColor {
	return border === "planMode" || border === "bashMode" ? border : "accent";
}

/**
 * The label as the frames of a `Loader`'s indicator. It stands still in the mode's color under REDUCE_MOTION, and
 * without color under NO_COLOR.
 */
export function createWorkingSweep(label: string, color: WorkingSweepColor): LoaderIndicatorOptions {
	if (isNoColor()) return { frames: [label] };

	const light = isLightTheme();
	const tint = resolveThemeRgb(color, FALLBACK_TINTS[color][light ? "light" : "dark"]);
	const mode = theme.getColorMode();
	if (isReducedMotion()) return { frames: [rgbToAnsiFg(tint, mode) + label + RESET_FG] };

	const muted = resolveThemeRgb("muted", light ? "#6c6c6c" : "#808080");
	const letters = Array.from(label);

	const step = (LETTERS_PER_SECOND * ANIMATION_INTERVAL_MS) / 1000;
	// The center starts and ends where it tints no letter.
	const sweepFrames = Math.ceil((letters.length - 1 + 2 * HALF_WIDTH) / step);
	const restFrames = Math.round(REST_MS / ANIMATION_INTERVAL_MS);
	const frames = Array.from({ length: sweepFrames + restFrames }, (_, frame) => {
		const center = frame * step - HALF_WIDTH;
		let line = "";
		let active = "";
		for (const [index, letter] of letters.entries()) {
			const distance = Math.min(1, Math.abs(index - center) / HALF_WIDTH);
			const ansi = rgbToAnsiFg(blendRgb(muted, tint, 0.5 * (1 + Math.cos(Math.PI * distance))), mode);
			if (ansi !== active) {
				line += ansi;
				active = ansi;
			}
			line += letter;
		}
		return line + RESET_FG;
	});
	return { frames, intervalMs: ANIMATION_INTERVAL_MS };
}
