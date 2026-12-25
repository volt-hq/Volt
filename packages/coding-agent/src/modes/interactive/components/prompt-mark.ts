import { mapRenderFrameLines, prefixRenderFrame, type RenderFrame } from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import type { ThemeColor } from "../../../core/theme/types.ts";

const PROMPT_MARK = "⡱";

/**
 * `frame`, which the user's input leads, after the prompt's mark and moved in by `columns`. Only the first line
 * carries the mark, so text copied from the terminal's scrollback picks up one mark at most.
 */
export function markPrompt(frame: RenderFrame, color: ThemeColor, columns: number): RenderFrame {
	return mapRenderFrameLines(prefixRenderFrame(frame, " ".repeat(columns)), (line, row) =>
		row === 0 ? `${theme.fg(color, PROMPT_MARK)}${line.slice(1)}` : line,
	);
}
