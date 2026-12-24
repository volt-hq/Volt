import {
	type Component,
	createRenderFrame,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { APP_NAME } from "../../../config.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { isNoColor } from "./art/braille-canvas.ts";
import { BRAILLE_LOCKUP_WIDTH, renderBrailleBoltMark, renderBrailleLockup } from "./art/volt-wordmark.ts";

/** Minimum viewport dimensions for the full 64x6 Braille bolt + "VOLT" lockup. */
const FULL_LOCKUP_MIN_WIDTH = 80;
const FULL_LOCKUP_MIN_ROWS = 28;

/** Minimum viewport dimensions for the side-by-side Braille bolt + info deck. */
const SIDE_LOCKUP_MIN_WIDTH = 60;
const SIDE_LOCKUP_MIN_ROWS = 16;

function renderDivider(length: number): string {
	const rule = "─".repeat(Math.max(1, length));
	return isNoColor() ? rule : theme.fg("borderMuted", rule);
}

function wrapBalanced(text: string, maxWidth: number, balanceShortTail: boolean): string[] {
	let wrapped = wrapTextWithAnsi(text, maxWidth);
	if (balanceShortTail && wrapped.length > 1 && visibleWidth(wrapped[wrapped.length - 1]!) < 12 && maxWidth > 40) {
		wrapped = wrapTextWithAnsi(text, maxWidth - 12);
	}
	return wrapped;
}

/**
 * Render the startup logo: the 2x4 Braille bolt and "VOLT" wordmark with the
 * version appended, or a plain text logo when the app was renamed via voltConfig.name.
 */
export function renderLogo(version: string): string {
	if (APP_NAME !== "volt") {
		return theme.bold(theme.fg("accent", APP_NAME)) + theme.fg("dim", ` v${version}`);
	}
	const lockup = renderBrailleLockup();
	const lines = [...lockup.lines];
	lines[lines.length - 1] = `${lines[lines.length - 1] ?? ""}  ${theme.fg("dim", `v${version}`)}`;
	return lines.join("\n");
}

export interface StartupHeaderOptions {
	version: string;
	compactInstructions: string;
	expandedInstructions: string;
	expansionHint: string;
	onboarding: string;
	expanded?: boolean;
	getTerminalRows?: () => number;
}

/** Responsive Volt startup lockup and command deck. */
export class StartupHeaderComponent implements Component {
	private readonly options: StartupHeaderOptions;
	private expanded: boolean;

	constructor(options: StartupHeaderOptions) {
		this.options = options;
		this.expanded = options.expanded ?? false;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	invalidate(): void {
		// Styling is resolved during render so theme changes apply immediately.
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const contentWidth = Math.max(1, width - 2);
		const lines: string[] = [];
		const addLine = (line: string) => {
			lines.push(truncateToWidth(` ${line}`, width, ""));
		};
		const addWrapped = (text: string, balanceShortTail = false) => {
			for (const line of wrapBalanced(text, contentWidth, balanceShortTail)) {
				addLine(line);
			}
		};

		const terminalRows = this.options.getTerminalRows?.() ?? 30;
		const versionSuffix = `  v${this.options.version}`;
		const fullLockupMinWidth = Math.max(FULL_LOCKUP_MIN_WIDTH, BRAILLE_LOCKUP_WIDTH + versionSuffix.length + 2);

		if (this.expanded) {
			const name = theme.bold(theme.fg("accent", APP_NAME.toUpperCase()));
			const version = theme.fg("dim", ` v${this.options.version}`);
			const descriptor = theme.fg("muted", "  /  agent workspace");
			addLine(`${name}${version}${descriptor}`);
			lines.push("");
			for (const instruction of this.options.expandedInstructions.split("\n")) {
				addWrapped(instruction);
			}
			lines.push("");
			addWrapped(this.options.onboarding);
			return createRenderFrame(lines);
		}

		if (APP_NAME === "volt" && width >= fullLockupMinWidth && terminalRows >= FULL_LOCKUP_MIN_ROWS) {
			const lockup = renderBrailleLockup();
			for (let i = 0; i < lockup.lines.length; i++) {
				const line = lockup.lines[i]!;
				const suffix = i === lockup.lines.length - 1 ? `  ${theme.fg("dim", `v${this.options.version}`)}` : "";
				addLine(`${line}${suffix}`);
			}
			lines.push("");
			addLine(renderDivider(Math.min(contentWidth, lockup.width + versionSuffix.length)));
			addWrapped(this.options.compactInstructions, true);
			addWrapped(this.options.expansionHint);
			if (width >= 100) {
				lines.push("");
				addWrapped(this.options.onboarding);
			}
			return createRenderFrame(lines);
		}

		if (APP_NAME === "volt" && width >= SIDE_LOCKUP_MIN_WIDTH && terminalRows >= SIDE_LOCKUP_MIN_ROWS) {
			const bolt = renderBrailleBoltMark();
			const gutter = 2;
			const rightWidth = Math.max(1, contentWidth - bolt.width - gutter);
			const rightLines: string[] = [];

			const name = theme.bold(theme.fg("accent", "VOLT"));
			const version = theme.fg("dim", `  v${this.options.version}`);
			const sep = theme.fg("dim", "  ·  ");
			const descriptor = theme.fg("muted", "agent workspace");
			const titleLine = `${name}${version}${sep}${descriptor}`;
			rightLines.push(visibleWidth(titleLine) <= rightWidth ? titleLine : `${name}${version}`);
			rightLines.push(renderDivider(Math.min(rightWidth, 52)));

			for (const line of wrapBalanced(this.options.compactInstructions, rightWidth, true)) {
				rightLines.push(line);
			}
			for (const line of wrapBalanced(this.options.expansionHint, rightWidth, false)) {
				rightLines.push(line);
			}

			const totalRows = Math.max(bolt.lines.length, rightLines.length);
			const emptyLeft = " ".repeat(bolt.width);
			const gutterText = " ".repeat(gutter);
			for (let i = 0; i < totalRows; i++) {
				const left = bolt.lines[i] ?? emptyLeft;
				const leftPad = " ".repeat(Math.max(0, bolt.width - visibleWidth(left)));
				const right = rightLines[i] ?? "";
				addLine(right ? `${left}${leftPad}${gutterText}${right}` : left);
			}
			if (width >= 100) {
				lines.push("");
				addWrapped(this.options.onboarding);
			}
			return createRenderFrame(lines);
		}

		const name = theme.bold(theme.fg("accent", APP_NAME.toUpperCase()));
		const version = theme.fg("dim", ` v${this.options.version}`);
		const descriptor = theme.fg("muted", "  /  agent workspace");
		addLine(`${name}${version}${descriptor}`);
		addWrapped(this.options.compactInstructions, true);
		addWrapped(this.options.expansionHint);
		if (width >= 100) {
			lines.push("");
			addWrapped(this.options.onboarding);
		}
		return createRenderFrame(lines);
	}
}
