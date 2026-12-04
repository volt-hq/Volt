/**
 * Progress state (OSC 9;4, from ConEmu): a terminal that implements it shows
 * a progress indicator in its tab, title bar, or taskbar.
 * https://conemu.github.io/en/AnsiEscapeCodes.html#ConEmu_specific_OSC
 * https://ghostty.org/docs/vt/osc/conemu
 */

/** The progress shown: running with no known amount, paused (waiting), or failed. */
export type TerminalProgress = "indeterminate" | "paused" | "error";

/**
 * The OSC 9;4 sequence for `progress`, BEL-terminated; `undefined` removes
 * the indicator. Paused and error carry a full bar (100): terminals disagree
 * on a missing value (Ghostty keeps the previous one, ConEmu inherits it or
 * uses a small minimum), so an explicit one looks the same everywhere.
 */
export function terminalProgressSequence(progress: TerminalProgress | undefined): string {
	switch (progress) {
		case "indeterminate":
			return "\x1b]9;4;3\x07";
		case "paused":
			return "\x1b]9;4;4;100\x07";
		case "error":
			return "\x1b]9;4;2;100\x07";
		case undefined:
			return "\x1b]9;4;0;\x07";
	}
}
