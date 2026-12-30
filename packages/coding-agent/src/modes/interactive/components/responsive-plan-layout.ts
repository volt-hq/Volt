import {
	type Component,
	Container,
	concatRenderFrames,
	createRenderFrame,
	HStack,
	type RenderFrame,
	type ScrollbackCommit,
	type ScrollbackSource,
	sliceRenderFrame,
	VStack,
} from "@hansjm10/volt-tui";
import type { PlanningState } from "../../../core/planning.ts";
import { theme } from "../../../core/theme/runtime.ts";
import type { TranscriptRows } from "../client/transcript-rows.ts";
import type { PlanInspectorComponent } from "./plan-inspector.ts";

export const PLAN_SPLIT_MIN_COLUMNS = 129;
export const PLAN_SPLIT_MIN_ROWS = 24;
/** Most rows regular mode's plan panel takes; a terminal's third is less below 36 rows. */
export const PLAN_PANEL_MAX_ROWS = 12;
export const PLAN_PANE_MIN_COLUMNS = 48;
export const PLAN_PANE_MAX_COLUMNS = 72;
export const CONVERSATION_PANE_MIN_COLUMNS = 80;
export const PLAN_PANE_DIVIDER_COLUMNS = 1;
const CONVERSATION_PANE_BASIS_COLUMNS = 108;

function safeTailStart(frame: RenderFrame, maximumRows: number): number {
	let start = Math.max(0, frame.lines.length - Math.max(0, maximumRows));
	while (true) {
		let nextStart = start;
		for (const image of frame.images) {
			const end = Math.min(frame.lines.length, image.top + image.rows);
			if (image.top < start && start < end) nextStart = Math.max(nextStart, end);
		}
		if (nextStart === start) return start;
		start = nextStart;
	}
}

function renderComponents(components: readonly Component[], width: number): RenderFrame {
	return concatRenderFrames(components.map((component) => component.render(width)));
}

/** Fullscreen's divider between the panes: the plan's chrome color while the pane holds attention, else quiet. */
class PlanPaneDivider implements Component {
	private readonly getTerminalRows: () => number;
	private readonly isHighlighted: () => boolean;

	constructor(getTerminalRows: () => number, isHighlighted: () => boolean) {
		this.getTerminalRows = getTerminalRows;
		this.isHighlighted = isHighlighted;
	}

	invalidate(): void {
		// Theme styling is resolved during render.
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const divider = theme.fg(this.isHighlighted() ? "planMode" : "borderMuted", "│");
		return createRenderFrame(Array.from({ length: Math.max(1, this.getTerminalRows()) }, () => divider));
	}
}

/**
 * Renderer-aware interactive plan layout. Main-screen mode writes finished
 * transcript rows to native terminal scrollback once and renders only the live
 * rows, the controls, and the footer, all at the terminal's width: a terminal
 * large enough shows the plan as a panel among the controls, a smaller one the
 * compact plan in its place. Fullscreen mode uses constrained stacks and
 * scroll views, with the plan in a pane beside the conversation.
 */
export class ResponsivePlanLayoutComponent extends Container implements ScrollbackSource {
	private planning: PlanningState;
	private readonly footer: Component;
	private readonly transcript: TranscriptRows;
	private readonly abovePlan: readonly Component[];
	private readonly compactPlan: readonly Component[];
	private readonly belowPlan: readonly Component[];
	private readonly inspector: PlanInspectorComponent;
	private readonly getTerminalColumns: () => number;
	private readonly getTerminalRows: () => number;
	private readonly onSplitChange: (split: boolean) => void;
	private readonly fullscreenRoot: VStack;
	private lastSplit: boolean | undefined;

	constructor(options: {
		planning: PlanningState;
		/** The transcript, header first: main-screen mode renders its live rows above the controls. */
		transcript: TranscriptRows;
		/** The controls between the transcript and the plan. */
		abovePlan: readonly Component[];
		/** What shows the plan where the plan panel does not fit. */
		compactPlan: readonly Component[];
		/** The controls between the plan and the footer, the editor first. */
		belowPlan: readonly Component[];
		fullscreenConversation: Component;
		inspector: PlanInspectorComponent;
		footer: Component;
		getTerminalColumns: () => number;
		getTerminalRows: () => number;
		/** The plan panel or pane opened (`true`) or closed since the last render. */
		onSplitChange: (split: boolean) => void;
		onFocusConversation?: () => void;
		onFocusPlan?: () => void;
	}) {
		super();
		this.planning = options.planning;
		this.transcript = options.transcript;
		this.abovePlan = options.abovePlan;
		this.compactPlan = options.compactPlan;
		this.belowPlan = options.belowPlan;
		this.inspector = options.inspector;
		this.footer = options.footer;
		this.getTerminalColumns = options.getTerminalColumns;
		this.getTerminalRows = options.getTerminalRows;
		this.onSplitChange = options.onSplitChange;

		const fullscreenSplit = new HStack([
			{
				component: options.fullscreenConversation,
				basis: CONVERSATION_PANE_BASIS_COLUMNS,
				grow: 1,
				shrink: 1,
				minSize: CONVERSATION_PANE_MIN_COLUMNS,
				...(options.onFocusConversation ? { onPointerDown: options.onFocusConversation } : {}),
			},
			{
				component: new PlanPaneDivider(options.getTerminalRows, () => options.inspector.highlighted),
				basis: PLAN_PANE_DIVIDER_COLUMNS,
				grow: 0,
				shrink: 0,
				minSize: PLAN_PANE_DIVIDER_COLUMNS,
				maxSize: PLAN_PANE_DIVIDER_COLUMNS,
			},
			{
				component: this.inspector.getFullscreenLayout(),
				basis: PLAN_PANE_MAX_COLUMNS,
				grow: 0,
				shrink: 1,
				minSize: PLAN_PANE_MIN_COLUMNS,
				maxSize: PLAN_PANE_MAX_COLUMNS,
				...(options.onFocusPlan ? { onPointerDown: options.onFocusPlan } : {}),
			},
		]);
		const fullscreenBody = new VStack([
			{
				component: options.fullscreenConversation,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 0,
				visible: (viewport) => !this.resolveSplit(viewport.width, viewport.height),
			},
			{
				component: fullscreenSplit,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 0,
				visible: (viewport) => this.resolveSplit(viewport.width, viewport.height),
			},
		]);
		this.fullscreenRoot = new VStack([
			{ component: fullscreenBody, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: this.footer, shrink: 1, minSize: 0 },
		]);
		this.children = [
			this.transcript,
			...this.abovePlan,
			...this.compactPlan,
			this.inspector,
			...this.belowPlan,
			this.footer,
		];
	}

	setPlanning(planning: PlanningState): void {
		this.planning = planning;
	}

	/**
	 * Whether a terminal of this size shows the plan as a panel (fullscreen: a pane) of its own. A plan in any phase
	 * does, so a working draft shows as it evolves; research before the first draft has none to show.
	 */
	isSplit(width: number, rows: number): boolean {
		return width >= PLAN_SPLIT_MIN_COLUMNS && rows >= PLAN_SPLIT_MIN_ROWS && this.planning.plan !== null;
	}

	isTerminalSplit(): boolean {
		return this.isSplit(this.getTerminalColumns(), this.getTerminalRows());
	}

	getFullscreenLayout(): Component {
		return this.fullscreenRoot;
	}

	override render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const rows = this.getTerminalRows();
		// A split change opens or closes Plan Details, so it resolves before any component renders.
		const split = this.resolveSplit(width, rows);
		const footer = this.footer.render(width);
		const bodyRows = Math.max(0, rows - footer.lines.length);
		const above = renderComponents(this.abovePlan, width);
		const below = renderComponents(this.belowPlan, width);
		let controls: RenderFrame;
		if (split) {
			// The panel gives up its rows before any other control does.
			const freeRows = bodyRows - above.lines.length - below.lines.length;
			this.inspector.setViewportRows(Math.max(0, Math.min(PLAN_PANEL_MAX_ROWS, Math.floor(rows / 3), freeRows)));
			controls = concatRenderFrames([above, this.inspector.render(width), below]);
			controls = sliceRenderFrame(controls, safeTailStart(controls, bodyRows));
		} else {
			controls = concatRenderFrames([above, renderComponents(this.compactPlan, width), below]);
		}
		const transcript = this.transcript.renderLive(width, Math.max(0, bodyRows - controls.lines.length));
		return concatRenderFrames([transcript, controls, footer]);
	}

	requestReplay(): void {
		this.transcript.requestReplay();
	}

	takeCommitted(width: number): ScrollbackCommit {
		return this.transcript.takeCommitted(width);
	}

	/** Whether the plan panel or pane shows at this size, after telling `onSplitChange` when that changed. */
	private resolveSplit(width: number, rows: number): boolean {
		const split = this.isSplit(width, rows);
		const previous = this.lastSplit;
		this.lastSplit = split;
		if (previous !== undefined && previous !== split) this.onSplitChange(split);
		return split;
	}
}
