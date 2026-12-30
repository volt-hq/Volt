/**
 * Utilities for formatting keybinding hints in the UI.
 */

import type { GoalState } from "@hansjm10/volt-protocol";
import { getKeybindings, type Keybinding, type KeyId } from "@hansjm10/volt-tui";
import { goalProgress } from "../../../core/goal.ts";
import { theme } from "../../../core/theme/runtime.ts";

export interface KeyTextFormatOptions {
	capitalize?: boolean;
}

function formatKeyPart(part: string, options: KeyTextFormatOptions): string {
	const displayPart = process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part;
	return options.capitalize ? displayPart.charAt(0).toUpperCase() + displayPart.slice(1) : displayPart;
}

/** Keys as text; a letter bound on its own stays in lower case, since its capital is another key. */
export function formatKeyText(key: string, options: KeyTextFormatOptions = {}): string {
	return key
		.split("/")
		.map((k) =>
			k.length === 1
				? k
				: k
						.split("+")
						.map((part) => formatKeyPart(part, options))
						.join("+"),
		)
		.join("/");
}

function formatKeys(keys: KeyId[], options: KeyTextFormatOptions = {}): string {
	if (keys.length === 0) return "";
	return formatKeyText(keys.join("/"), options);
}

export function keyText(keybinding: Keybinding): string {
	return formatKeys(getKeybindings().getKeys(keybinding));
}

export function keyDisplayText(keybinding: Keybinding): string {
	return formatKeys(getKeybindings().getKeys(keybinding), { capitalize: true });
}

/** The first key bound to `keybinding`, for hint rows with no room to name every alternative. */
export function primaryKeyText(keybinding: Keybinding, options: KeyTextFormatOptions = {}): string {
	return formatKeys(getKeybindings().getKeys(keybinding).slice(0, 1), options);
}

export function editorTopBorderLabel(mode: "ask" | "steer" | "shell"): string {
	if (mode === "shell") return "SHELL";
	if (mode === "ask") return "ASK VOLT";
	return `STEER · ${keyDisplayText("tui.input.submit")} now · ${keyDisplayText("app.message.followUp")} later · ${keyDisplayText("app.interrupt")} stop`;
}

/** The composer's label in Plan mode; its border takes the theme's `planMode` color. */
export const PLAN_MODE_EDITOR_LABEL = "PLAN · READ-ONLY";

/** The composer's label with a goal that is not complete: its progress, and what it waits for or how it goes on. */
function goalEditorLabel(goal: Pick<GoalState, "status" | "items">, running: boolean): string {
	const progress = goalProgress(goal);
	const label = progress === undefined ? "GOAL" : `GOAL · ${progress}`;
	if (goal.status !== "active") return `${label} · ${goal.status} · /goal resumes`;
	return running ? label : `${label} · waiting · ${keyDisplayText("app.interrupt")} stop`;
}

export function editorTopBorderLabelForState(state: {
	bashMode: boolean;
	/** A run is on: from its start until it settles. */
	streaming: boolean;
	hasText: boolean;
	agentMode: "build" | "plan";
	planReady: boolean;
	/** The ready-plan chooser (plan pane or Plan Details) holds focus; typing there still reaches the composer. */
	planChooserFocused?: boolean;
	/** The plan panel was asked for, or had the focus, on a screen without a row for it. */
	planHasNoRoom?: boolean;
	goal?: Pick<GoalState, "status" | "items">;
}): string {
	// This answers the user's last key, and goes with the next one.
	if (state.planHasNoRoom) return "No room to show the plan · enlarge the terminal";
	if (state.bashMode) return editorTopBorderLabel("shell");
	// A ready plan blocks on the user in either mode, so its cue outranks the mode label.
	if (state.planReady && !state.streaming) {
		if (state.planChooserFocused) return "PLAN READY · Type to send feedback";
		return `PLAN READY · ${keyDisplayText("app.plan.togglePane")} choose next step · ${keyDisplayText("tui.input.submit")} send feedback`;
	}
	if (state.agentMode === "plan") return PLAN_MODE_EDITOR_LABEL;
	if (state.streaming && state.hasText) return editorTopBorderLabel("steer");
	if (state.goal && state.goal.status !== "complete") return goalEditorLabel(state.goal, state.streaming);
	return "ASK VOLT · BUILD";
}

export function keyHint(keybinding: Keybinding, description: string): string {
	return theme.fg("dim", keyText(keybinding)) + theme.fg("muted", ` ${description}`);
}

export function rawKeyHint(key: string, description: string): string {
	return theme.fg("dim", formatKeyText(key)) + theme.fg("muted", ` ${description}`);
}

/** Filled pill button at rest: subtle surface fill with readable label and optional muted key badge. */
export function pillButton(label: string, key?: string): string {
	const inner = key ? `${theme.fg("text", label)} ${theme.fg("muted", key)}` : theme.fg("text", label);
	return theme.bg("userMessageBg", ` ${inner} `);
}

/** Key-first filled pill button at rest (e.g. ` ← prev `, ` Esc close `). */
export function keyPillButton(key: string, label: string): string {
	return theme.bg("userMessageBg", ` ${theme.fg("muted", key)} ${theme.fg("text", label)} `);
}

/** Transparent bracketed button for multi-row/wrapping action bars (e.g. `[ Esc cancel ]`). */
export function keyBracketButton(key: string, label: string): string {
	return `${theme.fg("borderMuted", "[")} ${theme.fg("muted", key)} ${theme.fg("text", label)} ${theme.fg("borderMuted", "]")}`;
}

/** Hover fill for filled pill buttons and interactive chrome triggers. */
export function pillHoverStyle(text: string): string {
	return theme.bg("selectedBg", theme.fg("accent", text));
}

/** Hover fill for an already-selected active pill button (underline keeps it visible on light themes too). */
export function activePillHoverStyle(text: string): string {
	return theme.bg("selectedBg", theme.bold(theme.underline(theme.fg("borderAccent", text))));
}
