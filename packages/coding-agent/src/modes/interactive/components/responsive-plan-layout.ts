import {
	type Component,
	Container,
	concatRenderFrames,
	createRenderFrame,
	HStack,
	mapRenderFrameLines,
	type RenderFrame,
	type ScrollbackCommit,
	type ScrollbackSource,
	sliceRenderFrame,
	truncateToWidth,
	VStack,
	visibleWidth,
} from "@hansjm10/volt-tui";
import type { PlanningState } from "../../../core/planning.ts";
import { theme } from "../../../core/theme/runtime.ts";
import type { TranscriptRows } from "../client/transcript-rows.ts";
import { usesAsciiPlanMarkers } from "./plan-content.ts";
import type { PlanInspectorComponent } from "./plan-inspector.ts";

export const PLAN_SPLIT_MIN_COLUMNS = 129;
export const PLAN_SPLIT_MIN_ROWS = 24;
export const PLAN_PANE_MIN_COLUMNS = 48;
export const PLAN_PANE_MAX_COLUMNS = 72;
export const PLAN_PANE_MAX_RATIO = 0.4;
export const CONVERSATION_PANE_MIN_COLUMNS = 80;
export const PLAN_PANE_DIVIDER_COLUMNS = 1;
const CONVERSATION_PANE_BASIS_COLUMNS = 108;
const PANE_SEGMENT_RESET = "\x1b[0m\x1b]8;;\x07";

export interface ResponsivePlanDimensions {
	conversationColumns: number;
	dividerColumns: number;
	planColumns: number;
}

/**
 * Resolve the exact responsive contract for a plan in any phase, so a working
 * draft shows beside the conversation as it evolves; research before the
 * first draft keeps the conversation full width.
 */
export function getResponsivePlanDimensions(
	terminalColumns: number,
	terminalRows: number,
	planning: PlanningState,
): ResponsivePlanDimensions | undefined {
	if (terminalColumns < PLAN_SPLIT_MIN_COLUMNS || terminalRows < PLAN_SPLIT_MIN_ROWS) return undefined;
	if (!planning.plan) return undefined;

	const planColumns = Math.min(
		PLAN_PANE_MAX_COLUMNS,
		Math.floor(terminalColumns * PLAN_PANE_MAX_RATIO),
		terminalColumns - PLAN_PANE_DIVIDER_COLUMNS - CONVERSATION_PANE_MIN_COLUMNS,
	);
	if (planColumns < PLAN_PANE_MIN_COLUMNS) return undefined;
	return {
		conversationColumns: terminalColumns - PLAN_PANE_DIVIDER_COLUMNS - planColumns,
		dividerColumns: PLAN_PANE_DIVIDER_COLUMNS,
		planColumns,
	};
}

function protectedImageRows(frame: RenderFrame): Set<number> {
	const rows = new Set<number>();
	for (const image of frame.images) {
		const end = Math.min(frame.lines.length, image.top + image.rows);
		for (let row = Math.max(0, image.top); row < end; row++) rows.add(row);
	}
	return rows;
}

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

function fitLine(line: string, width: number): string {
	const fitted = truncateToWidth(line, width, "");
	return `${fitted}${" ".repeat(Math.max(0, width - visibleWidth(fitted)))}`;
}

/** The divider glyph between the panes: the plan's chrome color while the pane holds attention, else quiet. */
function paneDivider(highlighted: boolean): string {
	return theme.fg(highlighted ? "planMode" : "borderMuted", usesAsciiPlanMarkers() ? "|" : "│");
}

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
		const divider = paneDivider(this.isHighlighted());
		return createRenderFrame(Array.from({ length: Math.max(1, this.getTerminalRows()) }, () => divider));
	}
}

/**
 * Renderer-aware interactive plan layout. Main-screen mode writes finished
 * transcript rows to native terminal scrollback once and renders only the live
 * rows, the controls, and the footer, at conversation width beside the plan
 * pane when the terminal splits; fullscreen mode uses constrained stacks and
 * scroll views.
 */
export class ResponsivePlanLayoutComponent extends Container implements ScrollbackSource {
	private planning: PlanningState;
	private readonly footer: Component;
	private readonly transcript: TranscriptRows;
	private readonly controlComponents: readonly Component[];
	private readonly compactComponents: readonly Component[];
	private readonly inspector: PlanInspectorComponent;
	private readonly getTerminalColumns: () => number;
	private readonly getTerminalRows: () => number;
	private readonly onSplitChange: (split: boolean, preserveScrollback: boolean) => void;
	private readonly fullscreenRoot: VStack;
	private lastSplit: boolean | undefined;
	private lastWidth: number | undefined;
	private lastRows: number | undefined;

	constructor(options: {
		planning: PlanningState;
		/** The transcript, header first: main-screen mode renders its live rows above the controls. */
		transcript: TranscriptRows;
		/** What shows below the transcript beside the plan pane. */
		controlComponents: readonly Component[];
		/** What shows below the transcript without the plan pane. */
		compactComponents: readonly Component[];
		fullscreenConversation: Component;
		inspector: PlanInspectorComponent;
		footer: Component;
		getTerminalColumns: () => number;
		getTerminalRows: () => number;
		onSplitChange: (split: boolean, preserveScrollback: boolean) => void;
	}) {
		super();
		this.planning = options.planning;
		this.transcript = options.transcript;
		this.controlComponents = options.controlComponents;
		this.compactComponents = options.compactComponents;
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
			},
		]);
		const fullscreenBody = new VStack([
			{
				component: options.fullscreenConversation,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 0,
				visible: (viewport) => !this.resolveFullscreenSplit(viewport.width, viewport.height),
			},
			{
				component: fullscreenSplit,
				basis: 0,
				grow: 1,
				shrink: 1,
				minSize: 0,
				visible: (viewport) => this.resolveFullscreenSplit(viewport.width, viewport.height),
			},
		]);
		this.fullscreenRoot = new VStack([
			{ component: fullscreenBody, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: this.footer, shrink: 1, minSize: 0 },
		]);
		this.children = [
			...new Set([
				this.transcript,
				...this.compactComponents,
				...this.controlComponents,
				this.inspector,
				this.footer,
			]),
		];
	}

	setPlanning(planning: PlanningState): void {
		this.planning = planning;
	}

	isSplit(width: number, rows = this.getTerminalRows()): boolean {
		return getResponsivePlanDimensions(width, rows, this.planning) !== undefined;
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
		const dimensions = getResponsivePlanDimensions(width, rows, this.planning);
		this.syncSplit(dimensions !== undefined, this.lastWidth === width);
		this.lastWidth = width;
		// The main screen replays scrollback for a row resize except where it keeps it (Termux, whose keyboard resizes
		// the rows), so the transcript must not replay for the width a split change gives it then.
		const keepScrollback = this.lastRows !== undefined && this.lastRows !== rows;
		this.lastRows = rows;
		const footerFrame = this.footer.render(width);
		if (!dimensions) {
			const controls = renderComponents(this.compactComponents, width);
			const transcriptRows = Math.max(0, rows - controls.lines.length - footerFrame.lines.length);
			return concatRenderFrames([
				this.transcript.renderLive(width, transcriptRows, { keepScrollback }),
				controls,
				footerFrame,
			]);
		}

		const mainRows = Math.max(0, rows - footerFrame.lines.length);
		if (mainRows === 0) return footerFrame;
		const controls = renderComponents(this.controlComponents, dimensions.conversationColumns);
		const controlStart = safeTailStart(controls, mainRows);
		const visibleControls = sliceRenderFrame(controls, controlStart);
		const transcriptRows = Math.max(0, mainRows - visibleControls.lines.length);
		// The split fills the screen, so rows committed now would land above it: final rows stay live while they fit.
		const visibleTranscript = this.transcript.renderLive(dimensions.conversationColumns, transcriptRows, {
			keepScrollback,
			commitFinal: false,
		});
		const padding = createRenderFrame(
			Array.from({ length: Math.max(0, transcriptRows - visibleTranscript.lines.length) }, () => ""),
		);
		const visibleConversation = concatRenderFrames([visibleTranscript, padding, visibleControls]);
		const protectedVisibleRows = protectedImageRows(visibleConversation);
		const availableInspectorRows = Math.max(0, mainRows - protectedVisibleRows.size);
		this.inspector.setViewportRows(availableInspectorRows);
		const inspectorFrame = this.inspector.render(dimensions.planColumns);
		const divider = paneDivider(this.inspector.highlighted);
		let inspectorIndex = 0;
		const visibleFrame = mapRenderFrameLines(visibleConversation, (line, row) => {
			if (protectedVisibleRows.has(row)) return line;
			const right = inspectorFrame.lines[inspectorIndex++] ?? "";
			return `${fitLine(line, dimensions.conversationColumns)}${PANE_SEGMENT_RESET}${divider}${fitLine(right, dimensions.planColumns)}`;
		});
		return concatRenderFrames([visibleFrame, footerFrame]);
	}

	requestReplay(): void {
		this.transcript.requestReplay();
	}

	/** Committed transcript rows, at conversation width while the terminal splits. */
	takeCommitted(width: number): ScrollbackCommit {
		const dimensions = getResponsivePlanDimensions(width, this.getTerminalRows(), this.planning);
		return this.transcript.takeCommitted(dimensions?.conversationColumns ?? width);
	}

	private resolveFullscreenSplit(width: number, rows: number): boolean {
		const split = this.isSplit(width, rows);
		this.syncSplit(split, false);
		this.lastWidth = width;
		return split;
	}

	private syncSplit(split: boolean, preserveScrollback: boolean): void {
		const previous = this.lastSplit;
		this.lastSplit = split;
		if (previous !== undefined && previous !== split) this.onSplitChange(split, preserveScrollback);
	}
}
