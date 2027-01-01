/**
 * The generic tool card (RFC §8.3, Q9): a tool call renders from its
 * presentation, the `UiNode` data its tool presents, inside chrome the client
 * owns: the state glyph before the title, elapsed time (when the presentation
 * `showsDuration`), collapsed or expanded content, the actions, the result's
 * images, and the work the call started (a background job), live. Work the
 * presentation binds an `open_work` or `cancel_work` action to is the
 * presentation's to show, and the card does not list it again. Collapsed, the
 * card shows the summary, each terminal line in at most three rows; expanded,
 * the body, or the summary when there is no body, in full. The glyph starts in the margin of the assistant's text,
 * and the content sits under the title, past the glyph, in the theme's tool output colors, so it stands apart from the assistant's text. A hidden
 * presentation renders nothing.
 */

import {
	type ToolPresentation,
	UI_NODE_LINE_MAX_CHARS,
	UI_NODE_TERMINAL_MAX_LINES,
	type UiImageNode,
	type UiNode,
	type UiNodeAction,
	type UiNodeStyledText,
	type UiNodeToken,
} from "@hansjm10/volt-protocol";
import {
	type Component,
	concatRenderFrames,
	createRenderFrame,
	prefixRenderFrame,
	type RenderFrame,
	renderStyledText,
	STATE_GLYPH_WIDTH,
	STATE_GLYPHS,
	styledTextWidth,
	truncateStyledText,
	truncateToWidth,
	type ViewReconciler,
	visibleWidth,
	withInlineButtons,
	wrapStyledText,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { stripTerminalControls } from "../../../core/ui/ansi-tokens.ts";
import { renderRunningOrbit, runningOrbitAnimates } from "../components/art/running-orbit.ts";
import { keyHint, primaryKeyText } from "../components/keybinding-hints.ts";
import { createUiNodeView, isRenderVolatile, type UiNodeViewOptions } from "./registry.ts";
import {
	SHELL_TOOL_TITLE_SEMANTIC_THEME,
	TOOL_OUTPUT_SEMANTIC_THEME,
	TOOL_TITLE_SEMANTIC_THEME,
	TUI_SEMANTIC_THEME,
} from "./semantic-theme.ts";

export type ToolCardState = "pending" | "running" | "done";

export interface ToolCardImage {
	readonly data: string;
	readonly mimeType: UiImageNode["mimeType"];
}

/** A work item the call started, as the client folds it: shown live under the call. */
export interface ToolCardWork {
	readonly workId: string;
	readonly title: string;
	/** Its state or outcome: `running`, `cancelling`, `suspended`, `completed`, `failed`, `cancelled`, `interrupted`. */
	readonly status: string;
	/** How long it ran, or runs so far. */
	readonly elapsedMs?: number;
	/** Its latest progress text, or its result's summary or error once it ended. */
	readonly text?: string;
	/** Its kind's detail. */
	readonly detail?: UiNode;
	/** Its newest output: collapsed, the card shows the last lines of it; expanded, all. */
	readonly output?: string;
	/** Its output is being read again, so `output` may be older. The card draws nothing for it. */
	readonly reading?: boolean;
}

/** A terminal-only alternative to the host summary. Expansion always uses the original nodes. */
export interface CompactToolSummary {
	/** A heading that replaces the title and activity together. */
	readonly title?: UiNodeStyledText;
	readonly metadata?: UiNodeStyledText;
	/** One physical line per item, before any notices in the preview. */
	readonly rows?: readonly UiNodeStyledText[];
	readonly preview?: UiNode[];
	/** Shell failures show the tail; file and search errors show the start. */
	readonly diagnostic?: { lines: readonly UiNodeStyledText[]; tail: boolean };
	/** Some output from the original summary is only available on expansion. */
	readonly folded: boolean;
}

export interface ToolCardProps {
	readonly compact?: CompactToolSummary;
	readonly presentation: ToolPresentation;
	readonly state: ToolCardState;
	readonly leadingGap?: boolean;
	/** The call is done and its result is an error. */
	readonly isError?: boolean;
	readonly expanded?: boolean;
	/** How long the call ran, or runs so far; shown when the presentation `showsDuration`. */
	readonly elapsedMs?: number;
	/** The result's images. */
	readonly images?: readonly ToolCardImage[];
	/** The work the call started. */
	readonly work?: readonly ToolCardWork[];
	/** Collapsed with a body, the card says how to expand it. True by default. */
	readonly expandHint?: boolean;
	/** The call runs a shell command: the title's code shows highlighted as Bash. */
	readonly shellTitle?: boolean;
	/** Toggle this card's expanded state when the expand hint is clicked. */
	readonly onToggleExpand?: () => void;
}

/** Narrowest title, in cells, the header keeps beside the activity and elapsed time before it moves them below. */
const HEADER_TITLE_MIN_WIDTH = 16;

/** What the content is indented by: it sits under the title, past the state glyph. */
const CONTENT_INDENT = " ".repeat(STATE_GLYPH_WIDTH + 1);

/** Most rows one terminal line takes in a collapsed card: one long line cannot fill the transcript. */
const COLLAPSED_TERMINAL_ROWS_PER_LINE = 3;

/** A finished call whose presentation shows its duration shows it from this long on. */
const DURATION_DISPLAY_THRESHOLD_MS = 1000;

const WORK_STATUS_TOKENS: Readonly<Record<string, UiNodeToken>> = {
	running: "warning",
	cancelling: "warning",
	suspended: "muted",
	completed: "success",
	failed: "error",
	cancelled: "muted",
	interrupted: "muted",
};

/** Work statuses whose time still runs: their elapsed time shows in whole seconds, as the clock ticks it. */
const LIVE_WORK_STATUSES: ReadonlySet<string> = new Set(["running", "cancelling", "suspended"]);

/** The call's state as a glyph, as steps and work items show theirs. */
function stateGlyph(state: ToolCardState, isError: boolean): string {
	if (state === "done")
		return isError ? theme.fg("error", STATE_GLYPHS.failed) : theme.fg("success", STATE_GLYPHS.done);
	return state === "running" ? renderRunningOrbit(Date.now()) : theme.fg("muted", STATE_GLYPHS.pending);
}

/** Output lines a collapsed card shows of the work its call started. */
const WORK_OUTPUT_PREVIEW_LINES = 3;

/** Work output as terminal lines: collapsed, its last non-empty lines; expanded, every line. */
function workOutput(work: ToolCardWork, expanded: boolean): UiNode[] {
	const lines = (work.output ?? "").replace(/\s+$/, "").split("\n");
	if (lines.length === 1 && lines[0] === "") return [];
	const shown = expanded
		? lines.slice(-UI_NODE_TERMINAL_MAX_LINES)
		: lines.filter((line) => line.trim()).slice(-WORK_OUTPUT_PREVIEW_LINES);
	const omitted = lines.length - shown.length;
	return [
		{
			type: "terminal",
			key: `work:${work.workId}:output`,
			lines: shown.map((line) => stripTerminalControls(line).slice(0, UI_NODE_LINE_MAX_CHARS)),
			...(omitted > 0 ? { omittedLines: omitted } : {}),
		},
	];
}

/** A work item the call started, as nodes: its state, title, and time on one line, then its text, detail, and output. */
function workNodes(work: ToolCardWork, expanded: boolean): UiNode[] {
	const line: UiNodeStyledText = [
		{
			text: work.status.charAt(0).toUpperCase() + work.status.slice(1),
			token: WORK_STATUS_TOKENS[work.status] ?? "muted",
		},
		{ text: ` · ${work.title.replace(/\s+/g, " ").trim()}` },
		...(work.elapsedMs === undefined
			? []
			: [
					{
						text: ` · ${formatDuration(work.elapsedMs, { wholeSeconds: LIVE_WORK_STATUSES.has(work.status) })}`,
						token: "muted" as const,
					},
				]),
	];
	return [
		{ type: "text", key: `work:${work.workId}`, text: line },
		...(work.text === undefined || work.text.trim() === "" || work.output?.trim()
			? []
			: [
					{
						type: "text" as const,
						key: `work:${work.workId}:text`,
						text: work.text.trim(),
						token: "muted" as const,
					},
				]),
		...(work.detail === undefined ? [] : [{ ...work.detail, key: `work:${work.workId}:detail` }]),
		...workOutput(work, expanded),
	];
}

/** The work ids a presentation's `open_work` and `cancel_work` actions name, in any of its trees. */
function boundWorkIds(presentation: ToolPresentation): Set<string> {
	const ids = new Set<string>();
	const visitActions = (actions: readonly UiNodeAction[] | undefined): void => {
		for (const action of actions ?? []) {
			const workId = action.intent.input?.workId;
			if (
				(action.intent.type === "open_work" || action.intent.type === "cancel_work") &&
				typeof workId === "string"
			) {
				ids.add(workId);
			}
		}
	};
	const visit = (nodes: readonly UiNode[] | undefined): void => {
		for (const node of nodes ?? []) {
			if (node.type === "actions") visitActions(node.actions);
			else if (node.type === "list") visit(node.items);
			else if (node.type === "card") {
				visitActions(node.actions);
				for (const section of node.sections ?? []) visit(section.children);
			}
		}
	};
	visitActions(presentation.actions);
	visit(presentation.summary);
	visit(presentation.body);
	return ids;
}

/** Fit the expansion shortcut beside an activity row without shortening its title. */
export function withInlineExpandHint(lines: string[], width: number, onToggleExpand?: () => void): RenderFrame {
	const y = lines.length - 1;
	const x = visibleWidth(lines[y]!) + 1;
	const full = keyHint("app.tools.expand", "to expand");
	const hint = x + visibleWidth(full) <= width ? full : theme.fg("dim", primaryKeyText("app.tools.expand"));
	const cells = visibleWidth(hint);
	if (!cells || x + cells > width) return createRenderFrame(lines);
	lines[y] += ` ${hint}`;
	const frame = createRenderFrame(lines);
	return onToggleExpand ? withInlineButtons(frame, [{ x, y, width: cells, onPress: onToggleExpand }]) : frame;
}

/**
 * One tool call: its presentation in the client's chrome.
 *
 * A transcript renders every card on every frame, and a card's output changes only when its props do. So the card
 * keeps the frame it last rendered and returns it for the same width until `setProps` or `invalidate`, except
 * while its nodes can render differently on their own (`isRenderVolatile`). While the call runs, its glyph orbits:
 * the header renders afresh over the content the card keeps.
 */
export class ToolCard implements Component {
	private props: ToolCardProps;
	/** The content collapsed, its terminal lines bounded in rows. */
	private readonly collapsedContent: ViewReconciler<UiNode>;
	/** The content expanded, in full. */
	private readonly expandedContent: ViewReconciler<UiNode>;
	/** The actions, images, and work below the content. */
	private readonly extras: ViewReconciler<UiNode>;
	private cache: { width: number; frame: RenderFrame } | undefined;
	/** The content below the header, kept as the frame is. */
	private contentCache: { width: number; frame: RenderFrame } | undefined;
	/** The nodes shown can render differently from one render to the next, so no frame is kept. */
	private volatile = false;

	constructor(props: ToolCardProps, options: UiNodeViewOptions = {}) {
		this.props = props;
		const views = { semanticTheme: TOOL_OUTPUT_SEMANTIC_THEME, ...options };
		this.collapsedContent = createUiNodeView({
			...views,
			fullTerminals: true,
			terminalRowsPerLine: COLLAPSED_TERMINAL_ROWS_PER_LINE,
		});
		this.expandedContent = createUiNodeView({ ...views, fullTerminals: true });
		this.extras = createUiNodeView(views);
		this.sync();
	}

	get expandable(): boolean {
		const { presentation, compact } = this.props;
		return (
			!presentation.hidden && Boolean(presentation.body?.length || (compact?.folded && presentation.summary?.length))
		);
	}

	private get inlineHint(): boolean {
		return (
			this.props.compact !== undefined || (this.props.state === "done" && !this.props.presentation.summary?.length)
		);
	}

	/** The work the card draws. */
	get work(): readonly ToolCardWork[] {
		return this.props.work ?? [];
	}

	setProps(props: ToolCardProps): void {
		this.props = props;
		this.sync();
	}

	invalidate(): void {
		this.cache = undefined;
		this.contentCache = undefined;
		this.collapsedContent.invalidate();
		this.expandedContent.invalidate();
		this.extras.invalidate();
	}

	dispose(): void {
		this.cache = undefined;
		this.contentCache = undefined;
		this.collapsedContent.dispose();
		this.expandedContent.dispose();
		this.extras.dispose();
	}

	render(width: number): RenderFrame {
		if (this.cache?.width === width) return this.cache.frame;
		const frame = this.renderFrame(width);
		if (!this.volatile && !this.orbits) this.cache = { width, frame };
		return frame;
	}

	/** The glyph moves on its own. */
	private get orbits(): boolean {
		return this.props.state === "running" && runningOrbitAnimates();
	}

	private renderFrame(width: number): RenderFrame {
		if (this.props.presentation.hidden) return createRenderFrame([]);
		// A column of margin at the right; the glyph takes the left one.
		return concatRenderFrames([this.headerFrame(Math.max(1, width - 1)), this.contentFrame(width)]);
	}

	private headerFrame(width: number): RenderFrame {
		const { leadingGap, expanded, expandHint = true, onToggleExpand } = this.props;
		const lines = this.header(width);
		if (leadingGap) lines.unshift("");
		if (!this.inlineHint || expanded || !expandHint || !this.expandable) return createRenderFrame(lines);

		return withInlineExpandHint(lines, width, onToggleExpand);
	}

	/** The content, under the title. */
	private contentFrame(width: number): RenderFrame {
		if (this.contentCache?.width === width) return this.contentCache.frame;
		const { expanded, expandHint = true } = this.props;
		const contentWidth = Math.max(1, width - 1 - CONTENT_INDENT.length);
		const content: RenderFrame[] = [];
		const rows = expanded ? undefined : this.props.compact?.rows;
		if (rows?.length) {
			content.push(
				createRenderFrame(rows.map((row) => truncateStyledText(row, contentWidth, TOOL_OUTPUT_SEMANTIC_THEME))),
			);
		}
		content.push((expanded ? this.expandedContent : this.collapsedContent).render(contentWidth));
		const diagnostic = !expanded && this.props.compact?.diagnostic;
		if (diagnostic) {
			const { lines, tail } = diagnostic;
			const rows = lines.flatMap((line) =>
				wrapStyledText(line, contentWidth, TOOL_OUTPUT_SEMANTIC_THEME, tail ? "text" : "error"),
			);
			content.push(createRenderFrame(tail ? rows.slice(-3) : rows.slice(0, 3)));
		}
		if (expandHint && !expanded && !this.inlineHint && this.expandable) {
			const hintLine = truncateToWidth(keyHint("app.tools.expand", "to expand"), contentWidth, "");
			const hintFrame = createRenderFrame([hintLine]);
			const hintWidth = visibleWidth(hintLine);
			const toggle = this.props.onToggleExpand;
			content.push(
				toggle && hintWidth > 0
					? withInlineButtons(hintFrame, [{ x: 0, y: 0, width: hintWidth, onPress: toggle }])
					: hintFrame,
			);
		}
		content.push(this.extras.render(contentWidth));
		const frame = prefixRenderFrame(concatRenderFrames(content), CONTENT_INDENT);
		if (!this.volatile) this.contentCache = { width, frame };
		return frame;
	}

	private sync(): void {
		this.cache = undefined;
		this.contentCache = undefined;
		const { presentation, expanded, images = [], work = [] } = this.props;
		const shown = expanded
			? (presentation.body ?? presentation.summary ?? [])
			: this.props.compact
				? (this.props.compact.preview ?? [])
				: (presentation.summary ?? []);
		// Only the shown view retains components; the other is reconciled afresh when the card toggles.
		(expanded ? this.expandedContent : this.collapsedContent).update(shown);
		(expanded ? this.collapsedContent : this.expandedContent).update([]);
		const extras: UiNode[] = [];
		if (presentation.actions && presentation.actions.length > 0) {
			extras.push({ type: "actions", key: "actions", actions: [...presentation.actions] });
		}
		images.forEach((image, index) => {
			extras.push({ type: "image", key: `image:${index}`, mimeType: image.mimeType, data: image.data });
		});
		const presented = boundWorkIds(presentation);
		for (const item of work) {
			if (presented.has(item.workId)) continue;
			for (const node of workNodes(item, expanded === true)) extras.push(node);
		}
		this.extras.update(extras);
		this.volatile = isRenderVolatile([...shown, ...extras]);
	}

	/** Keep the time beside the full title before fitting activity and counts. */
	private header(width: number): string[] {
		const { presentation, state, isError = false, elapsedMs } = this.props;
		const glyph = `${stateGlyph(state, isError)} `;
		const titleWidth = Math.max(1, width - visibleWidth(glyph));
		const compact = !this.props.expanded ? this.props.compact : undefined;
		const title = compact?.title ?? presentation.title;
		const meta: string[] = [];
		if (compact?.title === undefined && presentation.activity !== undefined) {
			meta.push(renderStyledText(presentation.activity, TUI_SEMANTIC_THEME, "muted").replace(/\n/g, " "));
		}
		if (compact?.metadata) meta.push(renderStyledText(compact.metadata, TUI_SEMANTIC_THEME, "muted"));
		const showsElapsed =
			presentation.showsDuration === true &&
			elapsedMs !== undefined &&
			(state === "running" || elapsedMs >= DURATION_DISPLAY_THRESHOLD_MS);
		// A running call's time ticks once a second, so it shows whole seconds; a finished one shows tenths.
		const fullWidth = styledTextWidth(title);
		let timer = "";
		if (showsElapsed) {
			const time = theme.fg("dim", `(${formatDuration(elapsedMs, { wholeSeconds: state === "running" })})`);
			if (fullWidth + 1 + visibleWidth(time) <= titleWidth) timer = ` ${time}`;
			else meta.unshift(time);
		}
		if (meta.length === 0) return [truncateToWidth(glyph + this.title(title, titleWidth) + timer, width, "…")];
		const suffix = meta.join(compact ? " · " : " ");
		const separator = compact && state === "done" ? theme.fg("dim", " · ") : " ";
		const room = titleWidth - visibleWidth(timer) - visibleWidth(suffix) - visibleWidth(separator);
		const keepTitle = showsElapsed || (state === "done" && !compact);
		if (room < (keepTitle ? fullWidth : Math.min(fullWidth, HEADER_TITLE_MIN_WIDTH))) {
			return [
				truncateToWidth(glyph + this.title(title, titleWidth) + timer, width, "…"),
				...(compact
					? wrapTextWithAnsi(suffix, titleWidth).map((part) => truncateToWidth(CONTENT_INDENT + part, width, "…"))
					: [truncateToWidth(CONTENT_INDENT + suffix, width, "…")]),
			];
		}
		const heading = this.title(title, Math.min(fullWidth, Math.max(1, room)));
		return [truncateToWidth(`${glyph}${heading}${timer}${separator}${suffix}`, width, "…")];
	}

	/** The title within `width`: styled as its spans say, or bold when it is plain text. */
	private title(title: UiNodeStyledText, width: number): string {
		const titleTheme = this.props.shellTitle ? SHELL_TOOL_TITLE_SEMANTIC_THEME : TOOL_TITLE_SEMANTIC_THEME;
		const text = truncateStyledText(title, width, titleTheme);
		return typeof title === "string" ? titleTheme.bold(text) : text;
	}
}
