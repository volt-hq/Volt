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
import {
	blendRgb,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	resolveThemeRgb,
	rgbToAnsiFg,
} from "./art/braille-canvas.ts";
import {
	BRAILLE_LOCKUP_WIDTH,
	renderBrailleBoltMark,
	renderBrailleLockup,
	START_ANIMATION_INTERVAL_MS,
	startAnimationStateAt,
} from "./art/volt-wordmark.ts";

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

function renderVersionLabel(version: string, sheen: number): string {
	const text = `v${version}`;
	if (sheen <= 0.05 || isNoColor()) {
		return theme.fg("dim", text);
	}
	const light = isLightTheme();
	const dimRgb = resolveThemeRgb("dim", light ? "#6e6e7a" : "#78788a");
	const accentRgb = resolveThemeRgb("accent", light ? "#7c3aed" : "#dcd0ff");
	const rgb = blendRgb(dimRgb, accentRgb, sheen * 0.85);
	return `${rgbToAnsiFg(rgb, theme.getColorMode())}${text}${RESET_FG}`;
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
	lines[lines.length - 1] = `${(lines[lines.length - 1] ?? "").trimEnd()}  ${theme.fg("dim", `v${version}`)}`;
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
	/** Callback to trigger a TUI redraw on animation frames. Omit for static rendering. */
	requestRender?: () => void;
	/** Return false once the header is no longer live (e.g. conversation has rows or another view is active). */
	shouldAnimate?: () => boolean;
	/** Force reduced-motion static rendering (defaults to REDUCE_MOTION env check). */
	reducedMotion?: boolean;
}

/** Responsive Volt startup lockup and command deck with optional idle/reveal Braille animation. */
export class StartupHeaderComponent implements Component {
	private readonly options: StartupHeaderOptions;
	private readonly reducedMotion: boolean;
	private expanded: boolean;
	private animating = false;
	private startedAt = 0;
	private timer: NodeJS.Timeout | undefined;

	constructor(options: StartupHeaderOptions) {
		this.options = options;
		this.expanded = options.expanded ?? false;
		this.reducedMotion = isReducedMotion(options.reducedMotion);
	}

	get isAnimating(): boolean {
		return this.animating;
	}

	get isReducedMotion(): boolean {
		return this.reducedMotion;
	}

	/** Start the reveal sweep + calm idle sheen animation while the start screen is live and empty. */
	startAnimation(): void {
		if (this.animating || this.reducedMotion || this.expanded || APP_NAME !== "volt") return;
		if (!this.options.requestRender) return;
		if (this.options.shouldAnimate && !this.options.shouldAnimate()) return;

		this.animating = true;
		this.startedAt = performance.now();
		this.timer = setInterval(() => {
			if (this.expanded || (this.options.shouldAnimate && !this.options.shouldAnimate())) {
				this.stopAnimation();
				this.options.requestRender?.();
				return;
			}
			this.options.requestRender?.();
		}, START_ANIMATION_INTERVAL_MS);
		this.timer.unref();
		this.options.requestRender();
	}

	/** Stop the animation timer and settle onto the static frame. */
	stopAnimation(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		this.animating = false;
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		if (expanded) this.stopAnimation();
	}

	invalidate(): void {
		// Styling is resolved during render so theme changes apply immediately.
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		// Stop before rendering when a chat row just arrived so scrollback always commits the settled static frame.
		if (this.animating && (this.expanded || (this.options.shouldAnimate && !this.options.shouldAnimate()))) {
			this.stopAnimation();
		}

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
		const elapsedMs = this.animating && !this.reducedMotion ? performance.now() - this.startedAt : undefined;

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
			const lockup = renderBrailleLockup({ elapsedMs, reducedMotion: this.reducedMotion });
			const versionSheen = elapsedMs === undefined ? 0 : startAnimationStateAt(elapsedMs).versionSheen;
			let dividerWidth = lockup.width;
			for (let i = 0; i < lockup.lines.length; i++) {
				const isLast = i === lockup.lines.length - 1;
				const line = isLast ? lockup.lines[i]!.trimEnd() : lockup.lines[i]!;
				const rendered = isLast ? `${line}  ${renderVersionLabel(this.options.version, versionSheen)}` : line;
				if (isLast) dividerWidth = Math.max(lockup.width, visibleWidth(rendered));
				addLine(rendered);
			}
			lines.push("");
			addLine(renderDivider(Math.min(contentWidth, dividerWidth)));
			addWrapped(this.options.compactInstructions, true);
			addWrapped(this.options.expansionHint);
			if (width >= 100) {
				lines.push("");
				addWrapped(this.options.onboarding);
			}
			return createRenderFrame(lines);
		}

		if (APP_NAME === "volt" && width >= SIDE_LOCKUP_MIN_WIDTH && terminalRows >= SIDE_LOCKUP_MIN_ROWS) {
			const bolt = renderBrailleBoltMark({ elapsedMs, reducedMotion: this.reducedMotion });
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
