import { type Component, createRenderFrame, type RenderFrame, truncateToWidth, visibleWidth } from "@hansjm10/volt-tui";
import type { AgentMode } from "../../../core/planning.ts";
import { theme } from "../../../core/theme/runtime.ts";

/**
 * A rule across the transcript where the conversation switched between Build
 * and Plan mode, so its history shows where planning began and ended. Plan
 * mode draws in the theme's `planMode` color, as the composer's border does,
 * and Build mode in its `accent`.
 */
export class AgentModeDividerComponent implements Component {
	private mode: AgentMode;

	constructor(mode: AgentMode) {
		this.mode = mode;
	}

	/** The conversation switched again before anything followed the divider: it shows the newest mode. */
	setMode(mode: AgentMode): void {
		this.mode = mode;
	}

	invalidate(): void {
		// Theme styling is resolved during render.
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const plan = this.mode === "plan";
		const ruleColor = plan ? "planMode" : "accent";
		// Plan mode carries the plan's mark, as its badge does.
		const label = plan
			? `${theme.bold(theme.fg("planMode", "◆ Plan mode"))}${theme.fg("muted", " · agent tools are read-only")}`
			: theme.bold(theme.fg("accent", "Build mode"));
		const head = " ── ";
		const tail = "─".repeat(Math.max(0, width - 1 - visibleWidth(head) - visibleWidth(label) - 1));
		const line = theme.fg(ruleColor, head) + label + theme.fg(ruleColor, ` ${tail}`);
		return createRenderFrame([truncateToWidth(line, width, "")]);
	}
}
