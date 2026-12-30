/**
 * The row that stands for a finished turn's folded activity in fullscreen's
 * transcript: how long the turn ran as the host timed it, how many tool calls
 * it made, and how many of them failed.
 */

import {
	type Component,
	createRenderFrame,
	type RenderFrame,
	STATE_GLYPHS,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";

export interface TurnSummary {
	/** How long the turn ran, in milliseconds; none when the host's times do not say. */
	readonly durationMs?: number;
	readonly toolCalls: number;
	readonly failedToolCalls: number;
	/** The row says how to expand the folded turns. */
	readonly expandHint: boolean;
}

export class TurnSummaryComponent implements Component {
	readonly summary: TurnSummary;
	private readonly onToggleExpand: (() => void) | undefined;

	constructor(summary: TurnSummary, onToggleExpand?: () => void) {
		this.summary = summary;
		this.onToggleExpand = onToggleExpand;
	}

	invalidate(): void {
		// The row reads the theme and keybindings at every render.
	}

	render(width: number): RenderFrame {
		const { durationMs, toolCalls, failedToolCalls, expandHint } = this.summary;
		const parts = [durationMs === undefined ? "Worked" : `Worked for ${formatDuration(durationMs)}`];
		if (toolCalls > 0) parts.push(`${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`);
		let line = `${theme.fg("muted", STATE_GLYPHS.skipped)} ${theme.fg("muted", parts.join(" · "))}`;
		if (failedToolCalls > 0) line += theme.fg("muted", " · ") + theme.fg("error", `${failedToolCalls} failed`);
		if (expandHint && keyText("app.turns.expand") !== "") {
			line += `${theme.fg("muted", " · ")}${keyHint("app.turns.expand", "to expand")}`;
		}
		const rendered = truncateToWidth(line, Math.max(1, width), "…");
		const frame = createRenderFrame(["", rendered]);
		const buttonWidth = visibleWidth(rendered);
		if (!this.onToggleExpand || buttonWidth <= 0) return frame;
		return withInlineButtons(frame, [{ x: 0, y: 1, width: buttonWidth, onPress: this.onToggleExpand }]);
	}
}
