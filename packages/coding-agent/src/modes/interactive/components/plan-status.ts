import {
	type Component,
	createRenderFrame,
	decodePrintableKey,
	getKeybindings,
	type InlineButton,
	type RenderFrame,
	ScrollView,
	type ScrollViewScrollbar,
	STATE_GLYPH_WIDTH,
	truncateToWidth,
	VStack,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import type { PlanningState, PlanPhase, PlanState } from "../../../core/planning.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { keyText, pillHoverStyle, primaryKeyText, rawKeyHint } from "./keybinding-hints.ts";
import {
	appendPlanItemLines,
	appendPlanOutcomeLines,
	fitPlanSides,
	getPlanExecutionPosition,
	insetPlanLines,
	type NumberedPlanLeaf,
	PlanSummaryView,
	planBodyRestarts,
	planHandoffLabel,
	planSizeText,
	renderPlanBadge,
	renderPlanBody,
	renderPlanCurrentStep,
	renderPlanMeta,
	renderPlanRule,
} from "./plan-content.ts";

/** The most outcomes a working draft lists in the status strip, for a terminal of `rows`. */
function draftOutcomeRows(rows: number): number {
	return Math.max(2, Math.min(5, Math.floor(rows / 8)));
}

/** Columns the status strip indents its rows under its badge: past the plan's mark. */
const STRIP_INDENT = 3;

/** The shortest terminal whose strip shows the items before and after the one execution is on. */
const STRIP_NEIGHBORS_MIN_ROWS = 24;
/** The shortest terminal whose strip also names the outcome execution is in. */
const STRIP_OUTCOME_MIN_ROWS = 32;

/**
 * Bounded branch-local plan summary kept directly above the editor where the
 * plan pane does not fit: the plan's badge, title, and size or progress, then
 * what matters in its phase. A working draft lists its outcomes as they
 * evolve, as many as the terminal's height allows. Execution shows where it
 * is in the checklist, one row an item: the item it is on, between the one
 * finished before it and the one that follows, under the outcome it is in; a
 * short terminal keeps to the item it is on. Plan mode itself shows in the
 * composer's border and label, so the strip appears once there is a plan,
 * and a ready plan leaves its next-step keys to the composer's label.
 */
export class PlanStatusComponent implements Component {
	private planning: PlanningState;
	private readonly getTerminalRows: () => number;
	private readonly onOpenDetails: (() => void) | undefined;
	private readonly onClosePlan: (() => void) | undefined;

	constructor(
		planning: PlanningState,
		options: {
			getTerminalRows?: () => number;
			onOpenDetails?: () => void;
			onClosePlan?: () => void;
		} = {},
	) {
		this.planning = planning;
		this.getTerminalRows = options.getTerminalRows ?? (() => Number.POSITIVE_INFINITY);
		this.onOpenDetails = options.onOpenDetails;
		this.onClosePlan = options.onClosePlan;
	}

	setPlanning(planning: PlanningState): void {
		this.planning = planning;
	}

	invalidate(): void {
		// Theme styling is resolved during render.
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const plan = this.planning.plan;
		if (!plan) return createRenderFrame([]);

		const badge = renderPlanBadge(plan);
		// Keep the handoff badge and snapshot label together before adding the size or title.
		const metaWidth = plan.phase === "handed_off" ? width - visibleWidth(badge) - 1 : width;
		const right = plan.phase === "draft" ? theme.fg("dim", planSizeText(plan)) : renderPlanMeta(plan, metaWidth, 10);
		const left =
			plan.title && visibleWidth(right) + 2 < metaWidth ? `${badge}  ${theme.fg("text", plan.title)}` : badge;
		const lines = [fitPlanSides(left, right, width, "…")];
		const buttons: InlineButton[] = [];
		const planId = plan.id;
		const planPhase = plan.phase;
		const planRevision = plan.revision;
		const matchesCurrentPlan = (requirePhase: boolean): boolean => {
			const current = this.planning.plan;
			if (!current || current.id !== planId || current.revision !== planRevision) return false;
			return !requirePhase || current.phase === planPhase;
		};
		if (this.onOpenDetails) {
			const rightWidth = visibleWidth(right);
			const headerWidth =
				rightWidth >= width
					? Math.min(width, visibleWidth(lines[0]!))
					: Math.min(width, visibleWidth(truncateToWidth(left, Math.max(0, width - rightWidth - 1), "…")));
			if (headerWidth > 0) {
				buttons.push({
					x: 0,
					y: 0,
					width: headerWidth,
					onPress: () => {
						if (!matchesCurrentPlan(false)) return;
						this.onOpenDetails?.();
					},
				});
			}
		}
		const pushFooter = (parts: readonly string[], action?: { label: string; onPress: () => void }): void => {
			const indent = " ".repeat(STRIP_INDENT);
			const row = lines.length;
			lines.push(truncateToWidth(theme.fg("dim", `${indent}${parts.join(" · ")}`), width, ""));
			if (!action) return;
			const actionIndex = parts.lastIndexOf(action.label);
			if (actionIndex < 0) return;
			const prefixParts = parts.slice(0, actionIndex);
			const prefix = `${indent}${prefixParts.length > 0 ? `${prefixParts.join(" · ")} · ` : ""}`;
			const startX = visibleWidth(prefix);
			const buttonWidth = Math.min(visibleWidth(action.label), width - startX);
			if (startX < width && buttonWidth > 0) {
				buttons.push({ x: startX, y: row, width: buttonWidth, onPress: action.onPress });
			}
		};
		switch (plan.phase) {
			case "draft": {
				const shown = plan.steps.slice(0, draftOutcomeRows(this.getTerminalRows()));
				appendPlanOutcomeLines(lines, shown, width, {
					indent: STRIP_INDENT,
					numberWidth: `${shown.length}`.length,
				});
				const more = plan.steps.length - shown.length;
				const details = keyText("app.plan.togglePane");
				const detailsLabel = details ? `${details} details` : "/plan-details to inspect";
				pushFooter(
					[...(more > 0 ? [`… ${more} more`] : []), `revision ${plan.revision}`, detailsLabel],
					this.onOpenDetails
						? {
								label: detailsLabel,
								onPress: () => {
									if (!matchesCurrentPlan(false)) return;
									this.onOpenDetails?.();
								},
							}
						: undefined,
				);
				break;
			}
			case "active": {
				const position = getPlanExecutionPosition(plan);
				if (!position) break;
				const rows = this.getTerminalRows();
				const [previous, next] =
					rows >= STRIP_NEIGHBORS_MIN_ROWS ? [position.previous, position.next] : [undefined, undefined];
				const outcome = rows >= STRIP_OUTCOME_MIN_ROWS ? position.current.outcomeIndex : undefined;
				// The substeps of the outcome execution is in sit under its row; an item of another outcome does not.
				const under = (leaf: NumberedPlanLeaf): boolean => outcome !== undefined && leaf.outcomeIndex === outcome;
				const row = (leaf: NumberedPlanLeaf): void => {
					appendPlanItemLines(lines, leaf, width, {
						indent: STRIP_INDENT + (under(leaf) ? STATE_GLYPH_WIDTH + 1 : 0),
						singleLine: true,
					});
				};
				if (previous && !under(previous)) row(previous);
				const step = outcome === undefined ? undefined : plan.steps[outcome];
				if (step && outcome !== undefined) {
					appendPlanOutcomeLines(lines, [step], width, {
						indent: STRIP_INDENT,
						numberWidth: `${outcome + 1}`.length,
						start: outcome,
					});
				}
				if (previous && under(previous)) row(previous);
				row(position.current);
				if (next) row(next);
				break;
			}
			case "completed": {
				const closeLabel = "/plan-close to close";
				pushFooter(
					["All steps complete", closeLabel],
					this.onClosePlan
						? {
								label: closeLabel,
								onPress: () => {
									if (!matchesCurrentPlan(true)) return;
									this.onClosePlan?.();
								},
							}
						: undefined,
				);
				break;
			}
			case "handed_off":
				if (plan.execution) {
					const closeLabel = "/plan-close to close";
					pushFooter(
						[planHandoffLabel(plan), closeLabel],
						this.onClosePlan
							? {
									label: closeLabel,
									onPress: () => {
										if (!matchesCurrentPlan(true)) return;
										this.onClosePlan?.();
									},
								}
							: undefined,
					);
				}
				break;
			default:
				break;
		}
		const frame = createRenderFrame(lines);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}

export type PlanDetailsAction = "retain_context" | "new_session" | "change" | "discard" | "close";

export interface PlanActionItem {
	label: string;
	action: PlanDetailsAction;
}

export const DISCARD_DRAFT = "Discard Draft";
const DRAFT_PLAN_ACTIONS: ReadonlyArray<PlanActionItem> = [{ label: DISCARD_DRAFT, action: "discard" }];

const READY_PLAN_ACTIONS: ReadonlyArray<PlanActionItem> = [
	{ label: "Execute Plan", action: "retain_context" },
	{ label: "Execute Plan & Clear Context", action: "new_session" },
	{ label: "Change Plan", action: "change" },
];

const FINISHED_PLAN_ACTIONS: ReadonlyArray<PlanActionItem> = [{ label: "Close Plan", action: "close" }];

/** Actions offered by the plan views for a lifecycle phase; active plans offer none. */
export function getPlanActions(phase: PlanPhase | undefined): ReadonlyArray<PlanActionItem> {
	if (phase === "draft") return DRAFT_PLAN_ACTIONS;
	if (phase === "ready") return READY_PLAN_ACTIONS;
	if (phase === "completed" || phase === "handed_off") return FINISHED_PLAN_ACTIONS;
	return [];
}

/** Status label shown in place of plan action buttons while a clicked/confirmed action is in flight. */
export function pendingPlanActionLabel(action: PlanDetailsAction): string {
	switch (action) {
		case "retain_context":
			return "Starting execution…";
		case "new_session":
			return "Opening new session…";
		case "change":
			return "Returning to draft…";
		case "discard":
		case "close":
			return "Closing plan…";
	}
}

export interface PlanActionButtonLayout {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly index: number;
	readonly action: PlanDetailsAction;
}

/** The action buttons of a plan chooser, their cell positions, and the row of them holding the selected one. */
export interface PlanActionRows {
	readonly rows: string[];
	readonly selectedRow: number;
	readonly buttons: readonly PlanActionButtonLayout[];
}

/**
 * Plan actions as one horizontal row of filled pills when all fit `width`,
 * switching to a full-width vertical selector list in narrow panes so filled
 * pills never wrap into vertically touching blocks.
 */
export function renderPlanActionRows(
	actions: ReadonlyArray<PlanActionItem>,
	selected: number,
	width: number,
	options?: { readonly focused?: boolean },
): PlanActionRows {
	const safeWidth = Math.max(0, width);
	const focused = options?.focused !== false;
	const singleRowWidth = actions.reduce(
		(total, item, index) => total + visibleWidth(item.label) + 4 + (index > 0 ? 1 : 0),
		0,
	);
	if (actions.length <= 1 || singleRowWidth <= safeWidth) {
		const buttons: PlanActionButtonLayout[] = [];
		let row = "";
		let rowWidth = 0;
		for (const [index, item] of actions.entries()) {
			const isSelected = focused && index === selected;
			const cell = isSelected
				? theme.bg("selectedBg", theme.bold(theme.fg("accent", `[ ${item.label} ]`)))
				: !focused
					? `${theme.fg("borderMuted", "[")} ${theme.fg("muted", item.label)} ${theme.fg("borderMuted", "]")}`
					: theme.bg("userMessageBg", theme.fg("text", `  ${item.label}  `));
			const cellWidth = visibleWidth(cell);
			if (rowWidth > 0) {
				row += " ";
				rowWidth += 1;
			}
			const startCol = rowWidth;
			row += cell;
			rowWidth += cellWidth;
			if (safeWidth > startCol) {
				buttons.push({
					x: startCol,
					y: 0,
					width: Math.min(cellWidth, Math.max(0, safeWidth - startCol)),
					index,
					action: item.action,
				});
			}
		}
		return {
			rows: rowWidth > 0 ? [truncateToWidth(row, safeWidth, "")] : [],
			selectedRow: 0,
			buttons,
		};
	}

	const rows: string[] = [];
	const buttons: PlanActionButtonLayout[] = [];
	let selectedRow = 0;
	for (const [index, item] of actions.entries()) {
		const isSelected = focused && index === selected;
		const content = isSelected
			? truncateToWidth(`${theme.fg("accent", "› ")}${theme.bold(theme.fg("accent", item.label))}`, safeWidth, "…")
			: truncateToWidth(`  ${theme.fg(focused ? "text" : "muted", item.label)}`, safeWidth, "…");
		const padded = content + " ".repeat(Math.max(0, safeWidth - visibleWidth(content)));
		rows.push(isSelected ? theme.bg("selectedBg", padded) : padded);
		if (safeWidth > 0) {
			buttons.push({ x: 0, y: index, width: safeWidth, index, action: item.action });
		}
		if (index === selected) selectedRow = index;
	}
	return { rows, selectedRow, buttons };
}

function buildPlanChooserHint(
	actions: ReadonlyArray<PlanActionItem>,
	width: number,
	options: { back: boolean },
): { text: string; backSpan?: { x: number; width: number } } {
	const hints: string[] = [];
	if (actions.length > 1) {
		hints.push(rawKeyHint("←/→", "choose"), rawKeyHint(primaryKeyText("tui.select.confirm"), "confirm"));
	} else if (actions[0]) {
		hints.push(rawKeyHint(primaryKeyText("tui.select.confirm"), actions[0].label.toLowerCase()));
	}
	hints.push(
		rawKeyHint(`${primaryKeyText("tui.select.up")}/${primaryKeyText("tui.select.down")}`, "scroll"),
		rawKeyHint(`${primaryKeyText("tui.editor.pageUp")}/${primaryKeyText("tui.editor.pageDown")}`, "page"),
	);
	let backSpan: { x: number; width: number } | undefined;
	if (options.back) {
		const prefix = hints.join("  ");
		const backHint = `${theme.fg("muted", primaryKeyText("tui.select.cancel"))} ${theme.fg("text", "back")}`;
		const sep = prefix.length > 0 ? "  " : "";
		const startX = visibleWidth(prefix) + sep.length;
		const spanWidth = Math.min(visibleWidth(backHint), Math.max(0, width - startX));
		if (spanWidth > 0) backSpan = { x: startX, width: spanWidth };
		return {
			text: truncateToWidth(`${prefix}${sep}${backHint}`, width, ""),
			...(backSpan === undefined ? {} : { backSpan }),
		};
	}
	return {
		text: truncateToWidth(hints.join("  "), width, ""),
	};
}

/** The one hint row under a plan chooser: how to choose or confirm its actions, scroll it, and (`back`) leave it. */
export function renderPlanChooserHint(
	actions: ReadonlyArray<PlanActionItem>,
	width: number,
	options: { back: boolean },
): string {
	return buildPlanChooserHint(actions, width, options).text;
}

/** Printable keystrokes and pastes that belong in the composer rather than the ready-plan chooser. */
export function isComposerInput(data: string): boolean {
	return data.includes("\x1b[200~") || decodePrintableKey(data) !== undefined || /^[^\x00-\x1f\x7f]/u.test(data);
}

class PlanDetailsSection implements Component {
	private readonly renderSection: (width: number) => RenderFrame;

	constructor(renderSection: (width: number) => RenderFrame) {
		this.renderSection = renderSection;
	}

	invalidate(): void {
		// Theme styling is resolved during render.
	}

	render(width: number): RenderFrame {
		return this.renderSection(width);
	}
}

/**
 * Scrollable plan viewer where the plan pane does not fit, laid out as the
 * pane is: a rule carrying the plan's badge, the plan's size or progress,
 * the step execution is on, the shared plan body, then its actions and one
 * hint row above a closing rule. Regular mode keeps its bounded
 * native-scrollback rendering; fullscreen mode uses a fixed header/actions layout around one body
 * ScrollView while sharing the same plan, action, and scroll state. Its
 * actions are one row of buttons at every width, chosen with the horizontal
 * keys; the vertical keys always scroll.
 */
export class PlanDetailsComponent implements Component {
	private static readonly RESERVED_OUTSIDE_ROWS = 7;
	/** The badge's rule and the plan's size or progress. */
	private static readonly HEADER_ROWS = 2;
	private static readonly MIN_BODY_ROWS = 2;
	private plan: PlanState;
	private readonly getTerminalRows: () => number;
	private readonly onAction: (action: PlanDetailsAction) => void;
	private readonly onClose: () => void;
	private readonly onTextInput: ((data: string) => void) | undefined;
	private readonly requestRender: () => void;
	private readonly summaryView = new PlanSummaryView();
	private readonly bodyScroll: ScrollView;
	private readonly fullscreenLayout: VStack;
	private actionIndex = 0;
	private pendingAction: PlanDetailsAction | undefined;
	private awaitingPlanRender = false;
	private regularPageSize = 1;
	private fullscreenActive = false;

	constructor(options: {
		plan: PlanState;
		getTerminalRows: () => number;
		fullscreenScrollbar?: ScrollViewScrollbar;
		onAction: (action: PlanDetailsAction) => void;
		onClose: () => void;
		/** Receives text typed or pasted while a ready plan is shown, so it can reach the composer. */
		onTextInput?: (data: string) => void;
		requestRender: () => void;
	}) {
		this.plan = options.plan;
		this.getTerminalRows = options.getTerminalRows;
		this.onAction = options.onAction;
		this.onClose = options.onClose;
		this.onTextInput = options.onTextInput;
		this.requestRender = options.requestRender;

		const body = new PlanDetailsSection((width) => createRenderFrame(this.renderBody(width)));
		this.bodyScroll = new ScrollView(body, {
			overscroll: "contain",
			scrollbar: options.fullscreenScrollbar ?? "auto",
			scrollbarStyle: (text) => theme.bg("scrollbarThumb", text),
		});
		const header = new PlanDetailsSection((width) => createRenderFrame(this.renderFullscreenHeader(width)));
		const actions = new PlanDetailsSection((width) => this.renderFooter(width));
		this.fullscreenLayout = new VStack([
			{ component: header, shrink: 1, minSize: 0 },
			{ component: this.bodyScroll, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: actions, shrink: 1, minSize: 0 },
		]);
	}

	setPlan(plan: PlanState): void {
		if (planBodyRestarts(this.plan, plan)) this.bodyScroll.scrollToStart();
		if (plan.id !== this.plan.id || plan.phase !== this.plan.phase) {
			this.actionIndex = 0;
			this.pendingAction = undefined;
		}
		this.plan = plan;
		// Enter on a displayed Discard Draft must not approve a plan submitted before the next frame.
		this.awaitingPlanRender = true;
	}

	setPendingAction(action: PlanDetailsAction | undefined): void {
		if (this.pendingAction === action) return;
		this.pendingAction = action;
		this.requestRender();
	}

	setFullscreenActive(active: boolean): void {
		this.fullscreenActive = active;
	}

	setFullscreenScrollbar(scrollbar: ScrollViewScrollbar): void {
		this.bodyScroll.setScrollbar(scrollbar);
	}

	getFullscreenLayout(): Component {
		return this.fullscreenLayout;
	}

	invalidate(): void {
		this.fullscreenLayout.invalidate();
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const bodyContent = this.renderBody(width);
		const footer = this.renderFooter(width);
		const minRows = PlanDetailsComponent.HEADER_ROWS + footer.lines.length + PlanDetailsComponent.MIN_BODY_ROWS;
		const targetRows = Math.max(minRows, this.getTerminalRows() - PlanDetailsComponent.RESERVED_OUTSIDE_ROWS);
		// The current step takes a row only where the view has one to spare.
		const stepRows = targetRows > minRows ? renderPlanCurrentStep(this.plan, width).length : 0;
		const headerRows = PlanDetailsComponent.HEADER_ROWS + stepRows;
		const pageSize = targetRows - headerRows - footer.lines.length;
		this.regularPageSize = pageSize;
		this.bodyScroll.updateLayout(bodyContent.length, pageSize, this.requestRender);
		const end = Math.min(bodyContent.length, this.bodyScroll.scrollTop + pageSize);

		return createRenderFrame([
			...this.renderHeader(width, bodyContent.length, end).slice(0, headerRows),
			...bodyContent.slice(this.bodyScroll.scrollTop, end),
			...footer.lines,
		]);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.cancel")) {
			this.onClose();
			return;
		}
		const actions = getPlanActions(this.plan.phase);
		if (actions.length > 0 && kb.matches(data, "tui.select.confirm")) {
			if (this.pendingAction !== undefined) return;
			const selected = actions[Math.min(this.actionIndex, actions.length - 1)];
			if (selected && !this.awaitingPlanRender) this.onAction(selected.action);
			return;
		}
		if (actions.length > 1) {
			if (kb.matches(data, "tui.editor.cursorLeft")) {
				this.actionIndex = (this.actionIndex + actions.length - 1) % actions.length;
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.editor.cursorRight")) {
				this.actionIndex = (this.actionIndex + 1) % actions.length;
				this.requestRender();
				return;
			}
		}

		const pageSize = Math.max(1, this.fullscreenActive ? this.bodyScroll.viewportHeight : this.regularPageSize);
		if (kb.matches(data, "tui.select.up")) {
			this.bodyScroll.scrollBy(-1);
		} else if (kb.matches(data, "tui.select.down")) {
			this.bodyScroll.scrollBy(1);
		} else if (kb.matches(data, "tui.editor.pageUp")) {
			this.bodyScroll.scrollBy(-pageSize);
		} else if (kb.matches(data, "tui.editor.pageDown")) {
			this.bodyScroll.scrollBy(pageSize);
		} else if (this.plan.phase === "ready" && isComposerInput(data)) {
			this.onTextInput?.(data);
		}
	}

	/** The shared plan body, inset, after a blank row below the header. */
	private renderBody(width: number): string[] {
		return insetPlanLines(width, (inner) => ["", ...renderPlanBody(this.plan, inner, this.summaryView).lines]);
	}

	private renderFullscreenHeader(width: number): string[] {
		const bodyLength = this.renderBody(this.bodyScroll.getContentWidth(width)).length;
		const end = Math.min(bodyLength, this.bodyScroll.scrollTop + this.bodyScroll.viewportHeight);
		return this.renderHeader(width, bodyLength, end);
	}

	/** The rule carrying the plan's badge, its size or progress with the scroll position at its right, then the current step. */
	private renderHeader(width: number, bodyLength: number, end: number): string[] {
		const pageRows = this.fullscreenActive ? this.bodyScroll.viewportHeight : this.regularPageSize;
		const position =
			bodyLength > Math.max(1, pageRows)
				? theme.fg("dim", `rows ${this.bodyScroll.scrollTop + 1}–${end}/${bodyLength}`)
				: "";
		return [
			renderPlanRule(width, renderPlanBadge(this.plan)),
			...insetPlanLines(width, (inner) => {
				const metaWidth = Math.max(1, inner - visibleWidth(position) - (position ? 1 : 0));
				return [
					fitPlanSides(renderPlanMeta(this.plan, metaWidth), position, inner),
					...renderPlanCurrentStep(this.plan, inner),
				];
			}),
		];
	}

	private renderFooter(width: number): RenderFrame {
		this.awaitingPlanRender = false;
		const planId = this.plan.id;
		const planPhase = this.plan.phase;
		const planRevision = this.plan.revision;
		const actions = getPlanActions(planPhase);
		const inset = width >= 3 ? 1 : 0;
		const buttons: InlineButton[] = [];
		const lines = [
			...insetPlanLines(width, (inner) => {
				if (this.pendingAction !== undefined && actions.length > 0) {
					const pendingLine = theme.fg("accent", `  ${pendingPlanActionLabel(this.pendingAction)}`);
					const hint = buildPlanChooserHint([], inner, { back: true });
					if (hint.backSpan) {
						buttons.push({
							x: inset + hint.backSpan.x,
							y: 2,
							width: hint.backSpan.width,
							hoverStyle: pillHoverStyle,
							onPress: () => this.onClose(),
						});
					}
					return ["", truncateToWidth(pendingLine, inner, "…"), hint.text];
				}
				const selectedIndex = Math.min(this.actionIndex, Math.max(0, actions.length - 1));
				const actionRows = actions.length > 0 ? renderPlanActionRows(actions, selectedIndex, inner) : undefined;
				if (actionRows) {
					for (const btn of actionRows.buttons) {
						buttons.push({
							x: inset + btn.x,
							y: btn.y + 1,
							width: btn.width,
							...(actions.length > 1
								? {
										onHover: () => {
											if (this.pendingAction !== undefined) return;
											if (
												this.plan.id !== planId ||
												this.plan.phase !== planPhase ||
												this.plan.revision !== planRevision
											) {
												return;
											}
											if (this.actionIndex === btn.index) return;
											this.actionIndex = btn.index;
											this.requestRender();
										},
									}
								: { hoverStyle: pillHoverStyle }),
							onPress: () => {
								if (this.pendingAction !== undefined) return;
								if (
									this.plan.id !== planId ||
									this.plan.phase !== planPhase ||
									this.plan.revision !== planRevision
								) {
									return;
								}
								this.actionIndex = btn.index;
								this.onAction(btn.action);
							},
						});
					}
				}
				const hintRowY = 1 + (actionRows ? actionRows.rows.length : 0);
				const hint = buildPlanChooserHint(actions, inner, { back: true });
				if (hint.backSpan) {
					buttons.push({
						x: inset + hint.backSpan.x,
						y: hintRowY,
						width: hint.backSpan.width,
						hoverStyle: pillHoverStyle,
						onPress: () => this.onClose(),
					});
				}
				return ["", ...(actionRows ? actionRows.rows : []), hint.text];
			}),
			renderPlanRule(width),
		];
		const frame = createRenderFrame(lines);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}
