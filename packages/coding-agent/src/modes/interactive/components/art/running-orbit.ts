import { STATE_GLYPHS } from "@hansjm10/volt-tui";
import { theme } from "../../../../core/theme/runtime.ts";
import {
	BRAILLE_BITS,
	blendRgb,
	brailleGlyph,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	resolveThemeRgb,
	rgbToAnsiFg,
} from "./braille-canvas.ts";
import { getBoltPalette } from "./volt-bolt.ts";

/**
 * The mark of a running tool call: an arc of the pending ring that orbits
 * clockwise until the call finishes and the result mark takes its place. A
 * terminal colors whole cells, not dots, so the arc shimmers by cell: the half
 * of the ring its head enters flashes, then fades into the tail.
 *
 * The frame follows the wall clock, so every running call orbits in step.
 */

export const RUNNING_ORBIT_INTERVAL_MS = 100;

/** The ring's dots as [column, row] of the 4x4 dots of two cells, clockwise. */
const RING_DOTS = [
	[1, 0],
	[2, 0],
	[3, 1],
	[3, 2],
	[2, 3],
	[1, 3],
	[0, 2],
	[0, 1],
] as const;
const ARC_DOTS = 5;

/** The frames at which the arc's head enters the left and the right cell. */
const HEAD_ENTERS = [5, 1] as const;

/** A cell's glow by frames since the head entered it: above 0 toward the sheen, below 0 toward the tail's color. */
const GLOW = [1, 0.75, 0.5, 0.25, 0, -0.25, -0.45, -0.6] as const;

/** The two cells of each frame, whose head is the ring dot of the frame's index. */
const FRAMES = RING_DOTS.map((_, head) => {
	const masks: [number, number] = [0, 0];
	for (let offset = 0; offset < ARC_DOTS; offset++) {
		const [x, y] = RING_DOTS[(head - offset + RING_DOTS.length) % RING_DOTS.length]!;
		masks[x < 2 ? 0 : 1] |= BRAILLE_BITS[y][x % 2]!;
	}
	return masks.map(brailleGlyph);
});

/** Whether the mark moves: not under REDUCE_MOTION. */
export function runningOrbitAnimates(): boolean {
	return !isReducedMotion();
}

/** The mark at `now`: the still arc under REDUCE_MOTION, and without its shimmer under NO_COLOR. */
export function renderRunningOrbit(now: number): string {
	if (!runningOrbitAnimates()) return theme.fg("accent", STATE_GLYPHS.active);
	const head = Math.floor(now / RUNNING_ORBIT_INTERVAL_MS) % FRAMES.length;
	const cells = FRAMES[head]!;
	if (isNoColor()) return theme.fg("accent", cells.join(""));
	const light = isLightTheme();
	const { sheen, boltDarkLo } = getBoltPalette(light);
	const accent = resolveThemeRgb("accent", light ? "#7c3aed" : "#bf5af2");
	const mode = theme.getColorMode();
	const styled = cells.map((glyph, cell) => {
		const glow = GLOW[(head - HEAD_ENTERS[cell]! + GLOW.length) % GLOW.length]!;
		return rgbToAnsiFg(blendRgb(accent, glow > 0 ? sheen : boltDarkLo, Math.abs(glow)), mode) + glyph;
	});
	return styled.join("") + RESET_FG;
}
