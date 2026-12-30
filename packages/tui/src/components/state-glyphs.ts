/**
 * State marks drawn in 2x4 Braille dots, each `STATE_GLYPH_WIDTH` cells: an
 * empty ring waits, an arc of it runs, four centered dots mark success,
 * and a cross marks failure. Every state reads without color.
 */
export const STATE_GLYPHS = {
	pending: "⢎⡱",
	active: "⠊⠱",
	done: "⠰⠆",
	failed: "⡱⢎",
	skipped: "⠒⠒",
} as const;

/** Columns a state glyph takes. */
export const STATE_GLYPH_WIDTH = 2;

/** A progress bar's cells: a dotted line that thins out where work remains. */
export const PROGRESS_GLYPHS = { filled: "⠒", remaining: "⠂" } as const;
