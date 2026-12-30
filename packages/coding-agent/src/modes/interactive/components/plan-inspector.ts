import {
	type Component,
	createRenderFrame,
	type Focusable,
	getKeybindings,
	type InlineButton,
	type RenderFrame,
	ScrollView,
	type ScrollViewScrollbar,
	truncateToWidth,
	VStack,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import type { PlanningState } from "../../../core/planning.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { keyText, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";
import {
	appendWrappedPlanLine,
	fitPlanSides,
	getPlanRunningStep,
	insetPlanLines,
	type PlanBody,
	type PlanRowRange,
	PlanSummaryView,
	planBodyRestarts,
	renderPlanBadge,
	renderPlanBody,
	renderPlanCurrentStep,
	renderPlanMeta,
} from "./plan-content.ts";
import {
	getPlanActions,
	isComposerInput,
	type PlanDetailsAction,
	pendingPlanActionLabel,
	renderPlanActionRows,
	renderPlanChooserHint,
} from "./plan-status.ts";

/** The footer of the inspector: its action rows, then its hint row. */
interface InspectorFooter {
	readonly lines: string[];
	/** The index in `lines` of the row holding the selected action, when there are actions. */
	readonly selectedRow: number | undefined;
	readonly buttons: readonly InlineButton[];
}

class PlanInspectorSection implements Component {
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
 * Persistent, focusable rendering of canonical branch-local planning state:
 * the plan's badge with its focus key, its size or progress, the step
 * execution is on, the shared plan body, then its actions and one hint row,
 * every row inset one column from its edges. Regular mode shows it as a panel
 * of at most the viewport rows it is given, fullscreen as a pane that fills
 * its height. Another plan or a reordered body starts either at the top. From
 * there only the user scrolls the pane, while the panel follows the step
 * execution is on, unless the user scrolled it since that step started.
 */
export class PlanInspectorComponent implements Component, Focusable {
	private planning: PlanningState;
	private readonly onAction: (action: PlanDetailsAction) => void;
	private readonly onReturnFocus: () => void;
	private readonly onToggleFocus: () => void;
	private readonly onTextInput: ((data: string) => void) | undefined;
	private readonly onHidden: ((hidden: boolean) => void) | undefined;
	private readonly requestRender: () => void;
	private readonly summaryView = new PlanSummaryView();
	private readonly bodyScroll: ScrollView;
	private readonly fullscreenLayout: VStack;
	private _focused = false;
	private selected = false;
	private actionIndex = 0;
	private pendingAction: PlanDetailsAction | undefined;
	private regularViewportRows = 1;
	private regularPageSize = 1;
	private selectedActionVisible = false;
	private fullscreenActive = false;
	/** The id of the step that ran when the user last scrolled, while the panel stays where that left it. */
	private heldStepId: string | undefined;

	constructor(options: {
		planning: PlanningState;
		fullscreenScrollbar?: ScrollViewScrollbar;
		onAction: (action: PlanDetailsAction) => void;
		onReturnFocus: () => void;
		onToggleFocus: () => void;
		/** Receives text typed or pasted while a ready plan is focused, so it can reach the composer. */
		onTextInput?: (data: string) => void;
		/** The panel rendered: `true` when it is highlighted and has no row to show it, `false` whenever it has rows. */
		onHidden?: (hidden: boolean) => void;
		requestRender: () => void;
	}) {
		this.planning = options.planning;
		this.onAction = options.onAction;
		this.onReturnFocus = options.onReturnFocus;
		this.onToggleFocus = options.onToggleFocus;
		this.onTextInput = options.onTextInput;
		this.onHidden = options.onHidden;
		this.requestRender = options.requestRender;

		this.bodyScroll = new ScrollView(
			new PlanInspectorSection((width) => createRenderFrame(this.renderBody(width).lines)),
			{
				overscroll: "contain",
				scrollbar: options.fullscreenScrollbar ?? "auto",
				scrollbarStyle: (text) => theme.bg("scrollbarThumb", text),
			},
		);
		this.fullscreenLayout = new VStack([
			{ component: new PlanInspectorSection((width) => this.renderFullscreenHeader(width)), shrink: 1, minSize: 0 },
			{ component: this.bodyScroll, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{
				component: new PlanInspectorSection((width) => {
					const footer = this.renderFooter(width);
					this.selectedActionVisible = footer.selectedRow !== undefined;
					const frame = createRenderFrame(footer.lines);
					return footer.buttons.length > 0 ? withInlineButtons(frame, footer.buttons) : frame;
				}),
				shrink: 1,
				minSize: 0,
			},
		]);
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(focused: boolean) {
		this._focused = focused;
	}

	/** Whether the pane holds the user's attention: focused, or selected while a search overlay has focus. */
	get highlighted(): boolean {
		return this._focused || this.selected;
	}

	setSelected(selected: boolean): void {
		this.selected = selected;
		this.bodyScroll.setPrimary(this.fullscreenActive && selected);
	}

	setPlanning(planning: PlanningState): void {
		if (planBodyRestarts(this.planning.plan, planning.plan)) this.bodyScroll.scrollToStart();
		if (planning.plan?.id !== this.planning.plan?.id || planning.plan?.phase !== this.planning.plan?.phase) {
			this.actionIndex = 0;
			this.pendingAction = undefined;
			this.heldStepId = undefined;
		}
		this.planning = planning;
		this.selectedActionVisible = false;
	}

	setPendingAction(action: PlanDetailsAction | undefined): void {
		if (this.pendingAction === action) return;
		this.pendingAction = action;
		this.requestRender();
	}

	setViewportRows(rows: number): void {
		const nextRows = Math.max(0, rows);
		if (nextRows !== this.regularViewportRows) this.selectedActionVisible = false;
		this.regularViewportRows = nextRows;
	}

	setFullscreenActive(active: boolean): void {
		// Panel and pane share a scroll position, but not a hold on it.
		if (active !== this.fullscreenActive) this.heldStepId = undefined;
		this.fullscreenActive = active;
		this.bodyScroll.setPrimary(active && this.selected);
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
		if (width <= 0 || this.regularViewportRows <= 0) {
			this.selectedActionVisible = false;
			if (this.highlighted) this.onHidden?.(true);
			return createRenderFrame([]);
		}
		this.onHidden?.(false);

		const { lines: body, runningStep } = this.renderBody(width);
		const footer = this.renderFooter(width);
		// The current step gives up its row before the body and the hint do.
		const stepRows = this.regularViewportRows < 5 ? 0 : renderPlanCurrentStep(this.planning.plan, width).length;
		const headerRows = Math.min(2 + stepRows, this.regularViewportRows);
		const footerRows = Math.min(footer.lines.length, Math.max(0, this.regularViewportRows - headerRows - 1));
		// One row even where the header takes all of them, which keeps the scroll position valid.
		const pageSize = Math.max(1, this.regularViewportRows - headerRows - footerRows);
		this.regularPageSize = pageSize;
		this.bodyScroll.updateLayout(body.length, pageSize, this.requestRender);
		if (runningStep) this.followRunningStep(runningStep, pageSize);
		const end = Math.min(body.length, this.bodyScroll.scrollTop + pageSize);
		const header = this.renderHeader(width, body.length, end).lines.slice(0, headerRows);
		const page = body.slice(this.bodyScroll.scrollTop, end);
		const shownRows = this.selectVisibleFooterRows(footer, footerRows);
		const visibleFooter = shownRows.map((row) => footer.lines[row] ?? "");
		this.selectedActionVisible = footer.selectedRow !== undefined && shownRows.includes(footer.selectedRow);
		return createRenderFrame(
			[...header, ...page, ...visibleFooter]
				.slice(0, this.regularViewportRows)
				.map((line) => truncateToWidth(line, width, "")),
		);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		if (kb.matches(data, "app.plan.togglePane")) {
			this.onToggleFocus();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			this.onReturnFocus();
			return;
		}
		const actions = getPlanActions(this.planning.plan?.phase);
		if (actions.length > 1) {
			if (kb.matches(data, "tui.editor.cursorLeft")) {
				this.actionIndex = (this.actionIndex + actions.length - 1) % actions.length;
				this.selectedActionVisible = false;
				this.requestRender();
				return;
			}
			if (kb.matches(data, "tui.editor.cursorRight")) {
				this.actionIndex = (this.actionIndex + 1) % actions.length;
				this.selectedActionVisible = false;
				this.requestRender();
				return;
			}
		}
		if (actions.length > 0 && kb.matches(data, "tui.select.confirm")) {
			if (this.pendingAction !== undefined) return;
			const selected = actions[this.actionIndex];
			if (selected && this.selectedActionVisible) this.onAction(selected.action);
			return;
		}
		let scrollRows = 0;
		if (kb.matches(data, "tui.select.up")) scrollRows = -1;
		else if (kb.matches(data, "tui.select.down")) scrollRows = 1;
		else if (kb.matches(data, "tui.editor.pageUp")) scrollRows = -this.getPageSize();
		else if (kb.matches(data, "tui.editor.pageDown")) scrollRows = this.getPageSize();
		if (scrollRows !== 0) {
			this.heldStepId = getPlanRunningStep(this.planning.plan)?.item.id;
			this.bodyScroll.scrollBy(scrollRows);
		} else if (this.planning.plan?.phase === "ready" && isComposerInput(data)) {
			this.onTextInput?.(data);
		}
	}

	/**
	 * Scroll the running step's `rows` onto the panel's page when they are not
	 * wholly there, with one row above them where they do not fill the page. A
	 * position the user scrolled to holds until another step runs or this one
	 * is on the page, and in either case for as long as the panel is highlighted.
	 */
	private followRunningStep(rows: PlanRowRange, pageSize: number): void {
		const top = this.bodyScroll.scrollTop;
		const height = rows.end - rows.start;
		// Of a step taller than the page, the first row is the one to see.
		const inView = height > pageSize ? top === rows.start : top <= rows.start && rows.end <= top + pageSize;
		if (!this.highlighted && (inView || this.heldStepId !== getPlanRunningStep(this.planning.plan)?.item.id)) {
			this.heldStepId = undefined;
		}
		if (this.heldStepId !== undefined || inView) return;
		this.bodyScroll.scrollTo(height < pageSize ? rows.start - 1 : rows.start);
	}

	private getPageSize(): number {
		return Math.max(1, this.fullscreenActive ? this.bodyScroll.viewportHeight : this.regularPageSize);
	}

	private renderFullscreenHeader(width: number): RenderFrame {
		const bodyLength = this.renderBody(this.bodyScroll.getContentWidth(width)).lines.length;
		const end = Math.min(bodyLength, this.bodyScroll.scrollTop + this.bodyScroll.viewportHeight);
		return this.renderHeader(width, bodyLength, end);
	}

	private renderHeader(width: number, bodyRows: number, end: number): RenderFrame {
		const plan = this.planning.plan;
		const wasHighlighted = this.highlighted;
		const hint = wasHighlighted
			? `${primaryKeyText("tui.select.cancel")} back`
			: `${keyText("app.plan.togglePane")} ${plan?.phase === "ready" ? "choose" : "focus"}`;
		const position =
			bodyRows > this.getPageSize()
				? theme.fg("dim", `rows ${this.bodyScroll.scrollTop + 1}–${end}/${bodyRows}`)
				: "";
		const inset = width >= 3 ? 1 : 0;
		const innerWidth = width >= 3 ? width - 2 : width;
		const lines = insetPlanLines(width, (inner) => {
			const metaWidth = Math.max(1, inner - visibleWidth(position) - (position ? 1 : 0));
			return [
				fitPlanSides(renderPlanBadge(plan), theme.fg("dim", hint), inner),
				fitPlanSides(plan ? renderPlanMeta(plan, metaWidth) : "", position, inner),
				...renderPlanCurrentStep(plan, inner),
			];
		});
		const hintWidth = Math.min(innerWidth, visibleWidth(hint));
		const frame = createRenderFrame(lines);
		if (hintWidth <= 0) return frame;
		return withInlineButtons(frame, [
			{
				x: inset + (innerWidth - hintWidth),
				y: 0,
				width: hintWidth,
				onPress: () => {
					if (wasHighlighted) this.onReturnFocus();
					else if (!this.highlighted) this.onToggleFocus();
				},
			},
		]);
	}

	/** The shared plan body, inset, after a blank row below the header. */
	private renderBody(width: number): PlanBody {
		const plan = this.planning.plan;
		let runningStep: PlanRowRange | undefined;
		const inset = insetPlanLines(width, (inner) => {
			if (plan) {
				const body = renderPlanBody(plan, inner, this.summaryView);
				const rows = body.runningStep;
				runningStep = rows && { start: rows.start + 1, end: rows.end + 1 };
				return ["", ...body.lines];
			}
			const lines = [""];
			appendWrappedPlanLine(lines, "", theme.bold(theme.fg("text", "No plan yet")), inner);
			appendWrappedPlanLine(
				lines,
				"",
				theme.fg("muted", "Volt drafts the plan here after its initial research orientation."),
				inner,
			);
			return lines;
		});
		return { lines: inset, runningStep };
	}

	/**
	 * The footer rows that fit `rows`, in order. When not all fit, the row
	 * holding the selected action comes first, then the hint, then the other
	 * action rows: Enter confirms only an action that shows.
	 */
	private selectVisibleFooterRows(footer: InspectorFooter, rows: number): number[] {
		if (rows <= 0) return [];
		const all = footer.lines.map((_, index) => index);
		if (rows >= all.length) return all;
		if (footer.selectedRow === undefined) return all.slice(-rows);
		const hintRow = all.length - 1;
		const priority = [
			footer.selectedRow,
			hintRow,
			...all.filter((row) => row !== footer.selectedRow && row !== hintRow),
		];
		return priority.slice(0, rows).sort((left, right) => left - right);
	}

	private renderFooter(width: number): InspectorFooter {
		const planId = this.planning.plan?.id;
		const planPhase = this.planning.plan?.phase;
		const planRevision = this.planning.plan?.revision;
		const actions = getPlanActions(planPhase);
		const inset = width >= 3 ? 1 : 0;
		const buttons: InlineButton[] = [];
		let selectedRow: number | undefined;
		const lines = insetPlanLines(width, (inner) => {
			if (this.pendingAction !== undefined && actions.length > 0) {
				const pendingLine = theme.fg("accent", `  ${pendingPlanActionLabel(this.pendingAction)}`);
				const hint = renderPlanChooserHint([], inner, { back: false });
				return [truncateToWidth(pendingLine, inner, "…"), hint];
			}
			const hint = renderPlanChooserHint(actions, inner, { back: false });
			if (actions.length === 0) return [hint];
			const selectedIndex = Math.min(this.actionIndex, actions.length - 1);
			const actionRows = renderPlanActionRows(actions, selectedIndex, inner, { focused: this.highlighted });
			selectedRow = actionRows.selectedRow;
			for (const btn of actionRows.buttons) {
				buttons.push({
					x: inset + btn.x,
					y: btn.y,
					width: btn.width,
					...(this.highlighted && actions.length > 1
						? {
								onHover: () => {
									if (this.pendingAction !== undefined) return;
									const current = this.planning.plan;
									if (
										current?.id !== planId ||
										current?.phase !== planPhase ||
										current?.revision !== planRevision
									)
										return;
									if (this.actionIndex === btn.index) return;
									this.actionIndex = btn.index;
									this.requestRender();
								},
							}
						: { hoverStyle: pillHoverStyle }),
					onPress: () => {
						if (this.pendingAction !== undefined) return;
						const current = this.planning.plan;
						if (current?.id !== planId || current?.phase !== planPhase || current?.revision !== planRevision)
							return;
						this.actionIndex = btn.index;
						this.onAction(btn.action);
					},
				});
			}
			return [...actionRows.rows, hint];
		});
		return { lines, selectedRow, buttons };
	}
}
