/**
 * The bar under the transcript viewer, which `/transcript` opens from regular
 * mode on the alternate screen: what closes it and how to search. It holds
 * the viewer's focus, so the keys that close it, toggle tool output and
 * thinking blocks, and expand finished turns reach it; scrolling, search, and selection are the
 * alternate screen's own.
 */

import {
	buildInlineRow,
	type Component,
	type Focusable,
	type InlineRowItem,
	mapRenderFrameLines,
	type RenderFrame,
} from "@hansjm10/volt-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { keyText } from "./keybinding-hints.ts";

export interface TranscriptViewerActions {
	close(): void;
	toggleToolOutput(): void;
	toggleThinking(): void;
	toggleTurns(): void;
	openSearch?(): void;
}

export class TranscriptViewerBar implements Component, Focusable {
	focused = false;
	private readonly keybindings: KeybindingsManager;
	private readonly actions: TranscriptViewerActions;

	constructor(keybindings: KeybindingsManager, actions: TranscriptViewerActions) {
		this.keybindings = keybindings;
		this.actions = actions;
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel")) this.actions.close();
		else if (this.keybindings.matches(data, "app.tools.expand")) this.actions.toggleToolOutput();
		else if (this.keybindings.matches(data, "app.thinking.toggle")) this.actions.toggleThinking();
		else if (this.keybindings.matches(data, "app.turns.expand")) this.actions.toggleTurns();
	}

	invalidate(): void {
		// The hint is read from the keybindings and theme at every render.
	}

	render(width: number): RenderFrame {
		const maxWidth = Math.max(1, width);
		const hints: InlineRowItem[] = [
			{ text: theme.bold("Transcript") },
			{ text: `${keyText("tui.select.cancel")} close`, onPress: () => this.actions.close() },
			{
				text: `${keyText("tui.altScreen.search")} find`,
				...(this.actions.openSearch ? { onPress: () => this.actions.openSearch?.() } : {}),
			},
			{ text: `${keyText("app.tools.expand")} tool output`, onPress: () => this.actions.toggleToolOutput() },
			{ text: `${keyText("app.thinking.toggle")} thinking`, onPress: () => this.actions.toggleThinking() },
			{ text: `${keyText("app.turns.expand")} turns`, onPress: () => this.actions.toggleTurns() },
		];
		return mapRenderFrameLines(buildInlineRow(hints, maxWidth, { separator: " · ", ellipsis: "…" }), (line) =>
			theme.fg("dim", line),
		);
	}
}
