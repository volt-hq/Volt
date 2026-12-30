/** Shared interactive button and hover formatters parameterized by `Theme`. */
import type { Theme } from "./theme.ts";

/** Filled pill button at rest: subtle surface fill with readable label and optional muted key badge. */
export function formatPillButton(t: Theme, label: string, key?: string): string {
	const inner = key ? `${t.fg("text", label)} ${t.fg("muted", key)}` : t.fg("text", label);
	return t.bg("userMessageBg", ` ${inner} `);
}

/** Key-first filled pill button at rest (e.g. ` ← prev `, ` Esc close `). */
export function formatKeyPillButton(t: Theme, key: string, label: string): string {
	return t.bg("userMessageBg", ` ${t.fg("muted", key)} ${t.fg("text", label)} `);
}

/** Transparent bracketed button for multi-row/wrapping action bars (e.g. `[ label ]`). */
export function formatBracketButton(t: Theme, label: string): string {
	return `${t.fg("borderMuted", "[")} ${t.fg("text", label)} ${t.fg("borderMuted", "]")}`;
}

/** Key-first transparent bracketed button for multi-row/wrapping action bars (e.g. `[ Esc cancel ]`). */
export function formatKeyBracketButton(t: Theme, key: string, label: string): string {
	return `${t.fg("borderMuted", "[")} ${t.fg("muted", key)} ${t.fg("text", label)} ${t.fg("borderMuted", "]")}`;
}

/** Hover fill for interactive buttons and chrome triggers. */
export function formatButtonHover(t: Theme, text: string): string {
	return t.bg("selectedBg", t.fg("accent", text));
}
