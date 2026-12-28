/**
 * The plan's visual language, shared by every TUI plan surface (the status
 * strip, the plan pane, and Plan Details) and matching the planning tools'
 * transcript cards:
 *
 * - a `⠭⠭ PLAN · PHASE` badge: the plan's mark in the theme's `planMode`
 *   color, its phase in the color the cards give it;
 * - checklist items as a status glyph, their checklist number, and their
 *   text, with an outcome's task count muted two spaces after it, then the
 *   item's detail and its note below, all with code spans in the Markdown
 *   code color and any other Markdown as written;
 * - the summary as Markdown, as the expanded cards set it, with its section
 *   labels as compact headings;
 * - the cards' `Checklist · …` heading;
 * - progress as the TUI's dotted bar.
 *
 * Plan chrome (the badge mark, rules, the focused pane's divider) is
 * `planMode`; plan content uses the semantic status colors the cards do.
 */

import {
	Markdown,
	PROGRESS_GLYPHS,
	STATE_GLYPHS,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import {
	getPlanExecutionPhase,
	getPlanLeafSteps,
	type PlanItem,
	type PlanPhase,
	type PlanState,
	type PlanStep,
	type PlanStepStatus,
} from "../../../core/planning.ts";
import { getMarkdownTheme, type ThemeColor, theme } from "../../../core/theme/runtime.ts";

export interface PlanProgress {
	completed: number;
	total: number;
	percent: number;
}

/** A checklist leaf with the number the checklist gives it ("3", or "3.2" for a substep). */
export interface NumberedPlanItem {
	readonly item: PlanItem;
	readonly number: string;
}

export function planPhaseLabel(plan: PlanState): string {
	switch (plan.phase) {
		case "ready":
			return "READY";
		case "active":
			return "EXECUTING";
		case "completed":
			return "COMPLETE";
		case "handed_off":
			return "HANDED OFF";
		default:
			return "DRAFT";
	}
}

/** The source retains the checklist as it was at handoff. */
export function planHandoffLabel(plan: PlanState): string {
	const target = plan.execution!.targetSessionId;
	return getPlanExecutionPhase(plan) === "completed" ? `Steps done · ${target}` : `Sent to session ${target}`;
}

/** A phase's color, as the planning tools' cards give it: a ready plan waits on the user. */
function planPhaseColor(phase: PlanPhase): ThemeColor {
	return phase === "ready" ? "warning" : phase === "completed" ? "success" : phase === "draft" ? "muted" : "accent";
}

/** `⠭⠭ PLAN · PHASE`, or the mark alone before there is a plan. */
export function renderPlanBadge(plan: PlanState | null | undefined): string {
	const mark = theme.bold(theme.fg("planMode", "⠭⠭ PLAN"));
	if (!plan) return mark;
	return `${mark}${theme.fg("dim", " · ")}${theme.bold(theme.fg(planPhaseColor(plan.phase), planPhaseLabel(plan)))}`;
}

/** A rule across `width` in the plan's chrome color, with `label` near its start. */
export function renderPlanRule(width: number, label?: string): string {
	if (width <= 0) return "";
	if (label === undefined) return theme.fg("planMode", "─".repeat(width));
	const head = "── ";
	const tail = "─".repeat(Math.max(0, width - visibleWidth(head) - visibleWidth(label) - 1));
	return truncateToWidth(`${theme.fg("planMode", head)}${label}${theme.fg("planMode", ` ${tail}`)}`, width, "");
}

/** A plan's size: its outcomes and tasks when outcomes have substeps, else its steps. */
export function planSizeText(plan: PlanState): string {
	const { total } = getPlanProgress(plan);
	const outcomes = plan.steps.length;
	return plan.steps.some((step) => step.substeps !== undefined)
		? `${outcomes} ${outcomes === 1 ? "outcome" : "outcomes"} · ${total} ${total === 1 ? "task" : "tasks"}`
		: `${total} ${total === 1 ? "step" : "steps"}`;
}

/** `left` truncated with `ellipsis` so `right` stays flush with the right edge of `width`. */
export function fitPlanSides(left: string, right: string, width: number, ellipsis = ""): string {
	if (width <= 0) return "";
	const rightWidth = visibleWidth(right);
	if (rightWidth === 0) return truncateToWidth(left, width, ellipsis, true);
	if (rightWidth >= width) return truncateToWidth(right, width, "");
	const fittedLeft = truncateToWidth(left, Math.max(0, width - rightWidth - 1), ellipsis);
	const gap = " ".repeat(Math.max(1, width - visibleWidth(fittedLeft) - rightWidth));
	return truncateToWidth(`${fittedLeft}${gap}${right}`, width, "");
}

/**
 * Lines `render` draws one column in from both edges of `width`, so a plan
 * surface's content never touches a divider or the terminal's edge.
 */
export function insetPlanLines(width: number, render: (innerWidth: number) => readonly string[]): string[] {
	if (width <= 0) return [];
	if (width < 3) return [...render(width)];
	return render(width - 2).map((line) => ` ${line}`);
}

export function getPlanProgress(plan: PlanState): PlanProgress {
	const leaves = getPlanLeafSteps(plan);
	const total = leaves.length;
	const completed = leaves.filter((step) => step.status === "completed").length;
	return { completed, total, percent: total === 0 ? 0 : Math.round((completed / total) * 100) };
}

/** A checklist leaf with its number and, for a substep, the position of the outcome holding it in the plan. */
export interface NumberedPlanLeaf extends NumberedPlanItem {
	readonly outcomeIndex?: number;
}

/** Where execution is in a plan's checklist: the leaf it is on, and the leaves before and after it. */
export interface PlanExecutionPosition {
	readonly previous: NumberedPlanLeaf | undefined;
	readonly current: NumberedPlanLeaf;
	readonly next: NumberedPlanLeaf | undefined;
}

/** The leaf execution is on (the first in progress, else the first pending) and its neighbors in checklist order. */
export function getPlanExecutionPosition(plan: PlanState): PlanExecutionPosition | undefined {
	const leaves = plan.steps.flatMap((step, index): NumberedPlanLeaf[] =>
		step.substeps
			? step.substeps.map((item, subindex) => ({
					item,
					number: `${index + 1}.${subindex + 1}`,
					outcomeIndex: index,
				}))
			: [{ item: step, number: `${index + 1}` }],
	);
	let at = leaves.findIndex((leaf) => leaf.item.status === "in_progress");
	if (at === -1) at = leaves.findIndex((leaf) => leaf.item.status === "pending");
	const current = leaves[at];
	return current && { previous: leaves[at - 1], current, next: leaves[at + 1] };
}

/** The leaf an executing plan is on; none for a plan that is not executing. */
export function getPlanRunningStep(plan: PlanState | null): NumberedPlanLeaf | undefined {
	return plan?.phase === "active" ? getPlanExecutionPosition(plan)?.current : undefined;
}

/**
 * A plan's progress as the TUI's dotted bar, at most `maxBarWidth` cells, then
 * its count: the bar fills the rest of `width`. A finished plan's bar is
 * complete in the success color.
 */
export function renderPlanProgressBar(plan: PlanState, width: number, maxBarWidth = 40): string {
	const { completed, total } = getPlanProgress(plan);
	const count = ` ${completed}/${total}`;
	const barWidth = Math.max(4, Math.min(maxBarWidth, width - visibleWidth(count)));
	const filled = total === 0 ? 0 : Math.round((completed / total) * barWidth);
	const fill = total > 0 && completed === total ? "success" : "accent";
	return truncateToWidth(
		theme.fg(fill, PROGRESS_GLYPHS.filled.repeat(filled)) +
			theme.fg("muted", PROGRESS_GLYPHS.remaining.repeat(barWidth - filled) + count),
		width,
		"",
	);
}

/** Only the execution conversation shows the progress bar, while running or done. */
export function renderPlanMeta(plan: PlanState, width: number, maxBarWidth?: number): string {
	if (plan.phase === "draft") return theme.fg("dim", `${planSizeText(plan)} · revision ${plan.revision}`);
	if (plan.phase === "ready") return theme.fg("dim", planSizeText(plan));
	if (plan.phase === "handed_off") {
		const label = "Snapshot at handoff";
		const withSize = `${label} · ${planSizeText(plan)}`;
		return theme.fg("dim", visibleWidth(withSize) <= width ? withSize : label);
	}
	return renderPlanProgressBar(plan, width, maxBarWidth);
}

/**
 * `content` after `prefix`, wrapped to `width` with continuation lines under
 * the content. `suffix` stays whole: on the last line where it fits, else on
 * a continuation line of its own.
 */
export function appendWrappedPlanLine(
	lines: string[],
	prefix: string,
	content: string,
	width: number,
	suffix = "",
): void {
	if (width <= 0) return;
	const safePrefix = truncateToWidth(prefix, Math.max(0, width - 1), "");
	const prefixWidth = visibleWidth(safePrefix);
	const contentWidth = Math.max(1, width - prefixWidth);
	const wrapped = wrapTextWithAnsi(content, contentWidth);
	if (suffix) {
		const last = wrapped.length - 1;
		if (last >= 0 && visibleWidth(wrapped[last] ?? "") + visibleWidth(suffix) <= contentWidth) {
			wrapped[last] = `${wrapped[last] ?? ""}${suffix}`;
		} else {
			wrapped.push(suffix.trimStart());
		}
	}
	for (let index = 0; index < wrapped.length; index += 1) {
		const linePrefix = index === 0 ? safePrefix : " ".repeat(prefixWidth);
		lines.push(truncateToWidth(`${linePrefix}${wrapped[index] ?? ""}`, width, ""));
	}
}

const ITEM_GLYPHS: Readonly<Record<PlanStepStatus, { glyph: string; color: ThemeColor }>> = {
	completed: { glyph: STATE_GLYPHS.done, color: "success" },
	in_progress: { glyph: STATE_GLYPHS.active, color: "accent" },
	pending: { glyph: STATE_GLYPHS.pending, color: "muted" },
};

/** An item's status glyph, as the cards draw a step's. */
export function planItemGlyph(status: PlanStepStatus): string {
	const { glyph, color } = ITEM_GLYPHS[status];
	return theme.fg(color, glyph);
}

/** A code span: a run of backticks, closed on its line by the next run of the same length. */
const CODE_SPAN = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g;

/**
 * `text` in `color`, its code spans in `codeColor` without their backticks.
 * Segments are colored apart: a color's end resets the one around it.
 */
function styleInlineCode(text: string, color: ThemeColor, codeColor: ThemeColor = "mdCode"): string {
	let styled = "";
	let end = 0;
	for (const span of text.matchAll(CODE_SPAN)) {
		if (span.index > end) styled += theme.fg(color, text.slice(end, span.index));
		// One space at each side only separates the code from backticks.
		styled += theme.fg(codeColor, (span[2] ?? "").replace(/^ (.*[^ ].*) $/, "$1"));
		end = span.index + span[0].length;
	}
	return end < text.length ? styled + theme.fg(color, text.slice(end)) : styled;
}

/** An outcome's task count as the cards give it: done of all. */
function outcomeTaskCount(step: PlanStep): string | undefined {
	if (step.substeps === undefined) return undefined;
	const done = step.substeps.filter((substep) => substep.status === "completed").length;
	return `${done}/${step.substeps.length} ${step.substeps.length === 1 ? "task" : "tasks"}`;
}

export interface PlanItemLineOptions {
	/** Columns before the glyph. */
	readonly indent?: number;
	/** The width the number pads to, so the texts of sibling items align. */
	readonly numberWidth?: number;
	/** Muted text two spaces after the item's text. */
	readonly aside?: string;
	/** One truncated line without the detail and note, for bounded summaries; else wrapped, with both below. */
	readonly singleLine?: boolean;
}

/**
 * One checklist item: its glyph, its number, and its text, which finished
 * items mute, then `aside`. Wrapped lines align with the text. An unfinished
 * item's detail follows on its own lines, then the note. Returns the column
 * the text starts at.
 */
export function appendPlanItemLines(
	lines: string[],
	{ item, number }: NumberedPlanItem,
	width: number,
	options: PlanItemLineOptions = {},
): number {
	const prefix = `${" ".repeat(options.indent ?? 0)}${planItemGlyph(item.status)} ${theme.fg(
		"dim",
		number.padEnd(options.numberWidth ?? number.length),
	)} `;
	const textColumn = visibleWidth(prefix);
	const name = item.text.replace(/\s+/g, " ");
	const text = item.status === "completed" ? styleInlineCode(name, "muted", "muted") : styleInlineCode(name, "text");
	if (options.singleLine) {
		const aside = options.aside === undefined ? "" : theme.fg("muted", `  ${options.aside}`);
		// The text gives way so its aside stays beside it.
		const room = Math.max(1, width - textColumn - visibleWidth(aside));
		lines.push(truncateToWidth(`${prefix}${truncateToWidth(text, room, "…")}${aside}`, width, ""));
		return textColumn;
	}
	// The aside stays whole, as a styled suffix the wrap keeps together.
	appendWrappedPlanLine(
		lines,
		prefix,
		text,
		width,
		options.aside === undefined ? "" : `  ${theme.fg("muted", options.aside)}`,
	);
	if (item.detail && item.status !== "completed") {
		appendWrappedPlanLine(
			lines,
			" ".repeat(textColumn),
			styleInlineCode(item.detail.replace(/\s+/g, " "), "muted"),
			width,
		);
	}
	if (item.note) {
		appendWrappedPlanLine(
			lines,
			`${" ".repeat(textColumn)}${theme.fg("dim", "↳")} `,
			styleInlineCode(item.note, "dim"),
			width,
		);
	}
	return textColumn;
}

/**
 * The item an executing plan is on, as the one line a plan view's header keeps
 * in sight while its body scrolls; no line for a plan that is not executing.
 */
export function renderPlanCurrentStep(plan: PlanState | null, width: number): string[] {
	const lines: string[] = [];
	const running = getPlanRunningStep(plan);
	if (running) appendPlanItemLines(lines, running, width, { singleLine: true });
	return lines;
}

/**
 * A plan's outcomes as single item lines, with the cards' task counts. `steps`
 * are consecutive outcomes of the plan, the first at position `start` (0 by default).
 */
export function appendPlanOutcomeLines(
	lines: string[],
	steps: readonly PlanStep[],
	width: number,
	options: { indent: number; numberWidth: number; start?: number },
): void {
	for (const [index, step] of steps.entries()) {
		const aside = outcomeTaskCount(step);
		appendPlanItemLines(lines, { item: step, number: `${(options.start ?? 0) + index + 1}` }, width, {
			indent: options.indent,
			numberWidth: options.numberWidth,
			singleLine: true,
			...(aside === undefined ? {} : { aside }),
		});
	}
}

/**
 * A plan view's summary as Markdown, kept between renders because a frame can
 * draw the body more than once. It checks what it was rendered from itself: a
 * theme change does not reach a view that is unmounted or a fullscreen root.
 */
export class PlanSummaryView {
	private summary: string | undefined;
	private colors: typeof theme.resolvedColors | undefined;
	private markdown: Markdown | undefined;

	render(summary: string, width: number): readonly string[] {
		// Each theme has its own colors object.
		const colors = theme.resolvedColors;
		if (!this.markdown || this.summary !== summary || this.colors !== colors) {
			this.summary = summary;
			this.colors = colors;
			this.markdown = new Markdown(
				summary,
				0,
				0,
				getMarkdownTheme(),
				{ color: (text) => theme.fg("text", text) },
				{ compactHeadings: true },
			);
		}
		return this.markdown.render(width).lines;
	}
}

/** Whether a plan in `phase` is still being decided on: its summary leads its body, where an approved plan's checklist does. */
function isPlanUnderReview(phase: PlanPhase): boolean {
	return phase === "draft" || phase === "ready";
}

/** Whether a view that showed `previous` starts at the top for `next`: another plan, or the same one with its body reordered. */
export function planBodyRestarts(previous: PlanState | null, next: PlanState | null): boolean {
	if (previous?.id !== next?.id) return true;
	return previous !== null && next !== null && isPlanUnderReview(previous.phase) !== isPlanUnderReview(next.phase);
}

/** Rows of a plan's body, from `start` up to but not including `end`. */
export interface PlanRowRange {
	readonly start: number;
	readonly end: number;
}

export interface PlanBody {
	readonly lines: string[];
	/** The rows of the step execution is on, with its wrapped text, detail, and note. */
	readonly runningStep: PlanRowRange | undefined;
}

/**
 * A plan's body, as the plan pane and Plan Details show it: its title, where
 * it was sent at handoff, then its summary and its checklist under the
 * cards' heading. The summary leads while the plan is a draft or ready, and
 * the checklist once it is approved. Draft, ready, and completed plans show
 * every group; execution opens only the group it is on.
 */
export function renderPlanBody(plan: PlanState, width: number, summaryView: PlanSummaryView): PlanBody {
	if (width <= 0) return { lines: [], runningStep: undefined };
	const lines: string[] = [];
	appendWrappedPlanLine(lines, "", theme.bold(theme.fg("text", plan.title ?? "Untitled plan")), width);
	const appendSummary = (): void => {
		if (!plan.summary) return;
		lines.push("");
		for (const line of summaryView.render(plan.summary, width)) lines.push(line);
	};
	const underReview = isPlanUnderReview(plan.phase);
	if (underReview) appendSummary();
	if (plan.phase === "handed_off" && plan.execution) {
		lines.push("");
		appendWrappedPlanLine(lines, "", theme.fg("accent", planHandoffLabel(plan)), width);
	}
	lines.push("");
	const runningStep = appendPlanChecklist(lines, plan, width);
	if (!underReview) appendSummary();
	return { lines, runningStep };
}

/** A plan's checklist under the cards' heading. Returns the rows of the step execution is on. */
function appendPlanChecklist(lines: string[], plan: PlanState, width: number): PlanRowRange | undefined {
	const progress =
		plan.phase !== "handed_off" && getPlanLeafSteps(plan).some((leaf) => leaf.status !== "pending")
			? getPlanProgress(plan)
			: undefined;
	lines.push(
		truncateToWidth(
			`${theme.bold(theme.fg("text", "Checklist"))}${theme.fg(
				"muted",
				` · ${progress ? `${progress.completed}/${progress.total} complete` : planSizeText(plan)}`,
			)}`,
			width,
			"",
		),
	);
	if (plan.steps.length === 0) {
		lines.push(truncateToWidth(theme.fg("muted", "No steps yet"), width, ""));
		return undefined;
	}
	const running = getPlanRunningStep(plan);
	const showAllGroups = isPlanUnderReview(plan.phase) || plan.phase === "completed";
	let runningStep: PlanRowRange | undefined;
	const numberWidth = `${plan.steps.length}`.length;
	for (const [index, step] of plan.steps.entries()) {
		const number = `${index + 1}`;
		const aside = outcomeTaskCount(step);
		const start = lines.length;
		const textColumn = appendPlanItemLines(lines, { item: step, number }, width, {
			numberWidth,
			...(aside === undefined ? {} : { aside }),
		});
		if (running?.item === step) runningStep = { start, end: lines.length };
		if (!step.substeps || (!showAllGroups && running?.outcomeIndex !== index)) continue;
		const substepNumberWidth = `${number}.${step.substeps.length}`.length;
		for (const [subindex, substep] of step.substeps.entries()) {
			const substepStart = lines.length;
			appendPlanItemLines(lines, { item: substep, number: `${number}.${subindex + 1}` }, width, {
				indent: textColumn,
				numberWidth: substepNumberWidth,
			});
			if (running?.item === substep) runningStep = { start: substepStart, end: lines.length };
		}
	}
	return runningStep;
}
