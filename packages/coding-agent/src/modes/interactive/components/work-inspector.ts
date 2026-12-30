/**
 * The work inspector (RFC §7.3, §10): every work item of the conversation in
 * one list, whatever its kind. A background job that runs one subagent shares
 * a row with it: the subagent under the job's title, cancelled through the
 * job. Every other item has a row of its own. The groups a tool call's items
 * form ({@link semanticWorkGroups}) are the footer's work list's too. An
 * item's detail shows its state, progress, kind detail (`UiNode`), result
 * summary or error, and its output's newest text, read with `work_output`
 * again whenever its live value changes; the actions are the ones its kind
 * allows: cancel, resume suspended work, and open the conversation it runs in
 * or produced. A conversation the work runs in opens as a read-only view,
 * which loads its older entries as it scrolls up when it has them, and lists
 * its own work, whose conversations open the same way at any depth.
 * Inspecting never starts inference or stops work by itself.
 */

import type { AssistantMessage } from "@hansjm10/volt-ai";
import type { ClientWorkItem, LiveValue, UiNode } from "@hansjm10/volt-protocol";
import {
	type Component,
	createRenderFrame,
	getInlineButtons,
	getKeybindings,
	type InlineButton,
	type Keybinding,
	Markdown,
	type MouseWheelEvent,
	type RenderFrame,
	SelectList,
	STATE_GLYPHS,
	sliceRenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { getMarkdownTheme, theme } from "../../../core/theme/runtime.ts";
import { isCorrectableRejection } from "../../../core/tool-rejection.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { stripAnsi } from "../../../utils/ansi.ts";
import { createUiNodeView } from "../ui-node/registry.ts";
import { assistantFailureText } from "./assistant-message.ts";
import { keyBracketButton, keyDisplayText, pillHoverStyle, primaryKeyText } from "./keybinding-hints.ts";

/** A live `work/<workId>` value: present while this host's executor runs the work. */
export type LiveWorkValue = Extract<LiveValue, { kind: "work" }>;

/** What a client may do with an item, as its kind and state allow. */
export interface WorkActions {
	readonly cancel: boolean;
	readonly resume: boolean;
	readonly open: boolean;
}

/** One work item as the inspector shows it: its record as a client folds it, and its live value. */
export interface WorkItemView {
	readonly item: ClientWorkItem;
	readonly live?: LiveWorkValue;
	/** Open work of a resumable kind that no executor runs: it waits for a resume or a cancel. */
	readonly suspended: boolean;
	/** When the item started and finished, in epoch milliseconds, as the log recorded it. */
	readonly startedAt?: number;
	readonly finishedAt?: number;
	readonly actions: WorkActions;
}

/** The newest output of an item. */
export interface WorkOutputTail {
	readonly text: string;
	/** The work dropped older output. */
	readonly truncated: boolean;
	/** Only the newest part of the output was read. */
	readonly partial: boolean;
	/** The work finished: the output no longer changes. */
	readonly final: boolean;
}

/** A conversation an item runs in or produced, read-only. */
export interface WorkConversation {
	readonly title: string;
	/** Whether the conversation is open and may still change. */
	readonly live: boolean;
	/** Whether older entries than its messages show remain to load. */
	readonly earlier?: boolean;
	/** Its own work: the conversations it links open from it. */
	readonly work?: WorkSource;
	/** Its messages, oldest first, and the one streaming now. */
	messages(): readonly unknown[];
	/** Load the messages before the oldest one shown. */
	loadEarlier?(): Promise<void>;
	subscribe(listener: () => void): () => void;
	dispose(): void;
}

/** What opening an item did: moved the client, or gave a read-only view of a conversation. */
export type WorkOpenResult =
	| { readonly kind: "moved" }
	| { readonly kind: "view"; readonly conversation: WorkConversation };

/** What the inspector reads and acts through. */
export interface WorkSource {
	/** The conversation's work: open items, then the newest finished ones. */
	items(): readonly WorkItemView[];
	/** Observe changes of the items, their live values and the end of each output read. */
	subscribe(listener: () => void): () => void;
	/** The latest available tail, starting a read if the output changed. Retry a failed read on user request only. */
	newestOutputTail(workId: string, options?: { retryFailed?: boolean }): WorkOutputTail | undefined;
	cancel(workId: string): Promise<void>;
	resume(workId: string): Promise<void>;
	open(workId: string): Promise<WorkOpenResult>;
}

export interface WorkInspectorOptions {
	getHeight: () => number;
	requestRender: () => void;
	onClose: () => void;
	/** The item to show first. */
	workId?: string;
	/** The conversation whose work it shows, when it is not the TUI's own. */
	title?: string;
}

const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Work text stays literal: no terminal controls or bidi overrides; tabs become spaces. */
export function workDisplayText(text: string): string {
	return stripAnsi(text).replace(/\r\n?/g, "\n").replace(CONTROL_CHARACTERS, "").replace(/\t/g, "   ");
}

/** Why the displayed tail lacks earlier output, if it does. */
export function workOutputNotice(tail: WorkOutputTail | undefined): string | undefined {
	return tail?.truncated ? "older output dropped" : tail?.partial ? "newest part" : undefined;
}

/** An item's state as one word: its outcome once finished, else its open state. */
export function workStateLabel(view: Pick<WorkItemView, "item" | "live" | "suspended">): string {
	const { item } = view;
	if (item.outcome !== undefined) return item.outcome;
	if (view.suspended) return "suspended";
	if (item.state === "awaiting_approval") return "awaiting approval";
	return item.state;
}

const STATE_STYLES: Record<string, { glyph: string; color: "accent" | "warning" | "success" | "error" | "muted" }> = {
	running: { glyph: STATE_GLYPHS.active, color: "accent" },
	cancelling: { glyph: STATE_GLYPHS.pending, color: "warning" },
	"awaiting approval": { glyph: "?", color: "warning" },
	suspended: { glyph: "⡇⢸", color: "warning" },
	completed: { glyph: STATE_GLYPHS.done, color: "success" },
	failed: { glyph: STATE_GLYPHS.failed, color: "error" },
	cancelled: { glyph: STATE_GLYPHS.skipped, color: "muted" },
	interrupted: { glyph: STATE_GLYPHS.skipped, color: "muted" },
};

function stateStyle(label: string): { glyph: string; color: "accent" | "warning" | "success" | "error" | "muted" } {
	return STATE_STYLES[label] ?? { glyph: STATE_GLYPHS.active, color: "muted" };
}

/** An item's state, styled, with its glyph. */
export function styledWorkState(view: Pick<WorkItemView, "item" | "live" | "suspended">): string {
	const label = workStateLabel(view);
	const style = stateStyle(label);
	return theme.fg(style.color, `${style.glyph} ${label}`);
}

/** An item's state as its glyph alone, styled; running work shows `spinner` in its place, when given. */
export function styledWorkGlyph(view: Pick<WorkItemView, "item" | "live" | "suspended">, spinner?: string): string {
	const label = workStateLabel(view);
	const style = stateStyle(label);
	return theme.fg(style.color, label === "running" && spinner !== undefined ? spinner : style.glyph);
}

/** How long an item ran or runs (in whole seconds while it runs); empty for suspended work, and when the log has no start time. */
export function workTiming(
	view: Pick<WorkItemView, "startedAt" | "finishedAt" | "item" | "suspended">,
	now = Date.now(),
): string {
	if (view.startedAt === undefined || view.suspended) return "";
	if (view.item.outcome === undefined)
		return formatDuration(Math.max(0, now - view.startedAt), { wholeSeconds: true });
	return formatDuration(Math.max(0, (view.finishedAt ?? now) - view.startedAt));
}

/** The title on one line. */
export function workTitle(item: Pick<ClientWorkItem, "title">): string {
	return workDisplayText(item.title).replace(/\s+/g, " ").trim() || "(untitled)";
}

/** An item's progress text on one line: its live value's while it runs here, else its latest checkpoint's. */
export function progressText(view: WorkItemView): string | undefined {
	const text = (view.live?.progress ?? view.item.progress)?.text;
	const line = text === undefined ? "" : workDisplayText(text).replace(/\s+/g, " ").trim();
	return line || undefined;
}

/** Open states from most to least active: a group shows its most active item's. */
const OPEN_STATE_ORDER = ["running", "cancelling", "awaiting approval", "suspended"];

function activityRank(view: WorkItemView): number {
	const rank = OPEN_STATE_ORDER.indexOf(workStateLabel(view));
	return rank === -1 ? OPEN_STATE_ORDER.length : rank;
}

/** The work one tool call started, or one item no tool call started. */
export interface SemanticWorkGroup {
	/** The group as one item. */
	readonly view: WorkItemView;
	/** What the call works on, first-started first: every item, or, with a `job`, the subagents and items that open. */
	readonly members: readonly WorkItemView[];
	/** The background job that runs the members. */
	readonly job?: WorkItemView;
}

/**
 * A group as one item: the first member of a `job` under the job's title, else the first-started open item. Its state
 * and times are its most active open item's, first-started among equals, and its progress is the newest one an open
 * item reports. Once every item ended, all but the job's title is the first member's.
 */
function groupView(
	byStart: readonly WorkItemView[],
	members: readonly WorkItemView[],
	job: WorkItemView | undefined,
): WorkItemView {
	const open = byStart.filter((view) => view.item.outcome === undefined);
	const lead = (job ? members[0] : (open[0] ?? byStart[0]))!;
	const active = open.length === 0 ? lead : open.reduce((a, b) => (activityRank(b) < activityRank(a) ? b : a));
	const reporting = open.findLast((view) => progressText(view) !== undefined) ?? lead;
	return {
		item: {
			...lead.item,
			title: (job ?? lead).item.title,
			state: active.item.state,
			outcome: active.item.outcome,
			progress: reporting.item.progress,
			detail: reporting.item.detail,
		},
		live: reporting.live,
		suspended: active.suspended,
		startedAt: active.startedAt,
		finishedAt: active.finishedAt,
		actions: { ...lead.actions, cancel: lead.actions.cancel || job?.actions.cancel === true },
	};
}

/**
 * `items` grouped by the tool call that started them, in source order by each group's first item. A job whose call also
 * started a subagent, or an item that opens, only runs it: the group shows as that work, not as a job.
 */
export function semanticWorkGroups(items: readonly WorkItemView[]): SemanticWorkGroup[] {
	const groups = new Map<string | WorkItemView, WorkItemView[]>();
	for (const view of items) {
		const key = view.item.toolCallId ?? view;
		const group = groups.get(key);
		if (group) group.push(view);
		else groups.set(key, [view]);
	}
	return [...groups.values()].map((group) => {
		const byStart = group.sort((left, right) => left.item.startedOrdinal - right.item.startedOrdinal);
		const job = byStart.find((view) => view.item.kind === "job");
		const wrapped = job
			? byStart.filter((view) => view !== job && (view.item.kind === "subagent" || view.actions.open))
			: [];
		if (!job || wrapped.length === 0) return { view: groupView(byStart, byStart, undefined), members: byStart };
		return { view: groupView(byStart, wrapped, job), members: wrapped, job };
	});
}

/** A row of the inspector: an item, or a background job's only subagent together with the `job`. */
interface WorkRow extends WorkItemView {
	readonly job?: WorkItemView;
}

/** The inspector's rows, in source order; a job and its only member share the place of the one that comes first. */
function workRows(items: readonly WorkItemView[]): WorkRow[] {
	const shared = new Map<WorkItemView, WorkRow>();
	for (const { view, members, job } of semanticWorkGroups(items)) {
		if (!job || members.length !== 1) continue;
		const row = { ...view, job };
		shared.set(job, row);
		shared.set(members[0]!, row);
	}
	return [...new Set(items.map((view) => shared.get(view) ?? view))];
}

/** The row of the item `workId`, or of the job that shares it. */
function workRow(rows: readonly WorkRow[], workId: string | undefined): WorkRow | undefined {
	return rows.find((row) => row.item.workId === workId) ?? rows.find((row) => row.job?.item.workId === workId);
}

/**
 * What a cancel of `workId` cancels: the job for its only subagent, since a job cancelled ends its subagent with it and
 * a subagent cancelled alone fails its job; otherwise the item itself.
 */
export function workToCancel(items: readonly WorkItemView[], workId: string): WorkItemView | undefined {
	const row = workRow(workRows(items), workId);
	return row?.job?.actions.cancel ? row.job : row;
}

/** The progress an item reports: its live value's while it runs here, else its latest checkpoint's. */
function progressOf(view: WorkItemView): { progress?: ClientWorkItem["progress"]; detail?: UiNode } {
	if (view.live) {
		return {
			...(view.live.progress === undefined ? {} : { progress: view.live.progress }),
			...(view.live.detail === undefined ? {} : { detail: view.live.detail }),
		};
	}
	return {
		...(view.item.progress === undefined ? {} : { progress: view.item.progress }),
		...(view.item.detail === undefined ? {} : { detail: view.item.detail }),
	};
}

/** An item's progress and kind detail as `UiNode` data. */
export function workProgressNodes(view: WorkItemView): UiNode[] {
	const { progress, detail } = progressOf(view);
	const nodes: UiNode[] = [];
	if (progress?.text) nodes.push({ type: "text", key: "work:progress-text", text: progress.text, token: "muted" });
	if (progress?.value !== undefined) {
		nodes.push({
			type: "progress",
			key: "work:progress-value",
			kind: "determinate",
			value: progress.value,
			...(progress.max === undefined ? {} : { max: progress.max }),
		});
	}
	if (progress?.steps && progress.steps.length > 0) {
		nodes.push({
			type: "progress",
			key: "work:progress-steps",
			kind: "steps",
			steps: progress.steps.map((step) => ({ key: step.key, label: step.label, status: step.status })),
		});
	}
	// The kind's own key is replaced: keys are unique among the nodes above.
	if (detail) nodes.push({ ...detail, key: "work:detail" });
	return nodes;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return workDisplayText(content);
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) => {
			if (!isRecord(block)) return [];
			if (block.type === "text" && typeof block.text === "string") return [workDisplayText(block.text)];
			return block.type === "image" ? ["[image]"] : [];
		})
		.join("\n")
		.trim();
}

function toolSummary(args: unknown): string {
	if (!isRecord(args)) return "";
	for (const key of ["command", "task", "agent", "path", "query", "symbol", "action", "tool", "server"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return workDisplayText(value).replace(/\s+/g, " ").trim();
	}
	return "";
}

/**
 * A conversation's messages as transcript lines: user and assistant text, tool calls with their outcome, and why a
 * response failed or was stopped, which also ends its calls without a result. A call the tool rejected for the agent
 * to correct is left out, as the transcript leaves it out (`isCorrectableRejection`).
 */
export function conversationLines(messages: readonly unknown[], width: number): string[] {
	const lines: string[] = [];
	const failed = new Set<string>();
	const settled = new Set<string>();
	const corrected = new Set<string>();
	for (const message of messages) {
		if (isRecord(message) && message.role === "toolResult" && typeof message.toolCallId === "string") {
			settled.add(message.toolCallId);
			if (message.isError === true && isCorrectableRejection(message.details)) corrected.add(message.toolCallId);
			else if (message.isError === true) failed.add(message.toolCallId);
		}
	}
	for (const message of messages) {
		if (!isRecord(message)) continue;
		if (message.role === "user" || message.role === "custom") {
			const text = contentText(message.content);
			if (!text) continue;
			lines.push("");
			for (const line of wrapTextWithAnsi(theme.fg("userMessageText", text), Math.max(1, width - 2))) {
				lines.push(`${theme.fg("dim", "› ")}${line}`);
			}
			continue;
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		const failure = assistantFailureText(message as Pick<AssistantMessage, "stopReason" | "error">);
		for (const block of message.content) {
			if (!isRecord(block)) continue;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				lines.push("");
				const markdown = new Markdown(workDisplayText(block.text), 0, 0, getMarkdownTheme());
				for (const line of markdown.render(width).lines) lines.push(line);
			} else if (
				block.type === "toolCall" &&
				typeof block.id === "string" &&
				typeof block.name === "string" &&
				!corrected.has(block.id)
			) {
				const unanswered = !settled.has(block.id);
				const glyph =
					failed.has(block.id) || (unanswered && failure !== undefined)
						? theme.fg("error", STATE_GLYPHS.failed)
						: unanswered
							? theme.fg("accent", STATE_GLYPHS.active)
							: theme.fg("success", STATE_GLYPHS.done);
				const summary = toolSummary(block.arguments);
				lines.push(
					truncateToWidth(
						`${glyph} ${theme.bold(theme.fg("toolTitle", workDisplayText(block.name)))}${summary ? theme.fg("muted", `  ${summary}`) : ""}`,
						width,
					),
				);
			}
		}
		if (failure !== undefined) {
			lines.push("");
			for (const line of wrapTextWithAnsi(theme.fg("error", workDisplayText(failure)), width)) lines.push(line);
		}
	}
	return lines;
}

type Mode = "list" | "detail" | "confirm" | "conversation";

/** Local UI only: inspecting and closing this view never starts inference or stops work. */
export class WorkInspector implements Component {
	private readonly source: WorkSource;
	private readonly options: WorkInspectorOptions;
	private readonly unsubscribe: () => void;
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly detailView = createUiNodeView();
	private list?: SelectList;
	private listScrollTop = 0;
	private mode: Mode = "list";
	private selectedId?: string;
	private notice?: string;
	private disposed = false;
	/** The tail last drawn, not a newer one that may have arrived between that frame and a scroll key. */
	private displayedOutput?: { tail: WorkOutputTail; width: number; height: number; metadataRows: number };
	private retryOutput = true;
	private follow = true;
	private scrollTop = 0;
	private viewportRows = 1;
	private rowCount = 0;
	// The conversation opened from the item in detail.
	private conversation?: { view: WorkConversation; unsubscribe: () => void };
	/** The opened conversation's own work, shown over this inspector until it closes. */
	private nested?: WorkInspector;

	constructor(source: WorkSource, options: WorkInspectorOptions) {
		this.source = source;
		this.options = options;
		this.selectedId = options.workId;
		if (options.workId !== undefined) this.mode = "detail";
		this.unsubscribe = source.subscribe(() => this.refresh());
		// Running work's timing ticks.
		this.timer = setInterval(() => {
			if (this.disposed || !this.source.items().some((view) => view.item.outcome === undefined)) return;
			this.options.requestRender();
		}, 1000);
		this.timer.unref?.();
	}

	/** The item the inspector shows in detail, when it shows one (not the list). */
	get detailWorkId(): string | undefined {
		return this.mode === "list" ? undefined : this.selectedId;
	}

	/** Show `workId` in detail. */
	show(workId: string): void {
		if (this.disposed) return;
		this.closeConversation();
		this.showDetail(workId);
		this.options.requestRender();
	}

	refresh(): void {
		if (!this.disposed) this.options.requestRender();
	}

	invalidate(): void {
		this.detailView.invalidate();
		this.nested?.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribe();
		clearInterval(this.timer);
		this.closeNested();
		this.closeConversation();
		this.detailView.dispose();
	}

	private close(): void {
		this.dispose();
		this.options.onClose();
	}

	/** Select the selected row by its own id; in the list, the first row once the selected one is gone. */
	private ensureSelection(rows: readonly WorkRow[]): WorkRow | undefined {
		const row = workRow(rows, this.selectedId) ?? (this.mode === "list" ? rows[0] : undefined);
		if (row?.item.workId !== this.selectedId) this.resetScroll();
		if (row || this.mode === "list") this.selectedId = row?.item.workId;
		return row;
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const keys = getKeybindings();
		if (keys.matches(data, "app.work.open")) {
			this.close();
			return;
		}
		if (this.nested) {
			this.nested.handleInput(data);
			return;
		}
		const view = this.ensureSelection(workRows(this.source.items()));
		switch (this.mode) {
			case "confirm":
				if (keys.matches(data, "tui.select.confirm") && view) {
					this.mode = "detail";
					const { workId } = (workToCancel(this.source.items(), view.item.workId) ?? view).item;
					this.act(() => this.source.cancel(workId), "This work can no longer be cancelled");
				} else if (keys.matches(data, "tui.select.cancel")) {
					this.mode = "detail";
				}
				break;
			case "conversation":
				if (keys.matches(data, "tui.select.cancel")) {
					this.closeConversation();
					this.mode = "detail";
					this.resetScroll();
				} else if (keys.matches(data, "tui.select.confirm")) {
					this.openNested();
				} else {
					this.loadEarlierAtTop(data);
					this.scroll(data);
				}
				break;
			case "detail":
				if (keys.matches(data, "tui.select.cancel")) {
					this.mode = "list";
					this.resetScroll();
					this.notice = undefined;
				} else if (
					!this.action(data, view) &&
					!(view && keys.matches(data, "tui.select.confirm") && this.open(view))
				) {
					this.scroll(data);
				}
				break;
			case "list":
				if (keys.matches(data, "tui.select.cancel")) {
					this.close();
					return;
				}
				if (keys.matches(data, "tui.select.confirm")) {
					if (view) this.showDetail(view.item.workId);
				} else if (!this.action(data, view)) this.list?.handleInput(data);
				break;
		}
		this.options.requestRender();
	}

	/** Cancel or resume `view` when `data` asks to and its kind allows it. */
	private action(data: string, view: WorkRow | undefined): boolean {
		const keys = getKeybindings();
		if (!view) return false;
		if (keys.matches(data, "app.work.cancel")) {
			if (view.actions.cancel) {
				this.mode = "confirm";
				this.notice = undefined;
			}
			return true;
		}
		if (keys.matches(data, "app.work.resume")) {
			if (view.actions.resume) this.act(() => this.source.resume(view.item.workId), "This work could not resume");
			return true;
		}
		return false;
	}

	/** Open the conversation `view` runs in or produced, when its kind opens it. */
	private open(view: WorkItemView): boolean {
		if (!view.actions.open) return false;
		const workId = view.item.workId;
		this.notice = undefined;
		void this.source.open(workId).then(
			(opened) => {
				if (opened.kind !== "view") return;
				if (this.disposed || this.selectedId !== workId || this.mode !== "detail") {
					opened.conversation.dispose();
					return;
				}
				this.closeConversation();
				this.conversation = {
					view: opened.conversation,
					unsubscribe: opened.conversation.subscribe(() => this.options.requestRender()),
				};
				this.mode = "conversation";
				this.resetScroll();
				this.options.requestRender();
			},
			(error: unknown) => {
				this.notice = error instanceof Error ? error.message : String(error);
				this.options.requestRender();
			},
		);
		return true;
	}

	private act(run: () => Promise<void>, failure: string): void {
		this.notice = undefined;
		void run().catch((error: unknown) => {
			this.notice = error instanceof Error && error.message ? error.message : failure;
			this.options.requestRender();
		});
	}

	private showDetail(workId: string): void {
		this.selectedId = workId;
		this.mode = "detail";
		this.notice = undefined;
		this.resetScroll();
	}

	private closeConversation(): void {
		this.closeNested();
		const conversation = this.conversation;
		this.conversation = undefined;
		conversation?.unsubscribe();
		conversation?.view.dispose();
	}

	/** Show the opened conversation's own work over this inspector, when it has any. */
	private openNested(): void {
		const view = this.conversation?.view;
		const work = view?.work;
		if (!view || !work || work.items().length === 0) return;
		this.closeNested();
		const nested = new WorkInspector(work, {
			getHeight: this.options.getHeight,
			requestRender: this.options.requestRender,
			title: view.title,
			onClose: () => {
				if (this.nested === nested) this.nested = undefined;
				this.options.requestRender();
			},
		});
		this.nested = nested;
	}

	private closeNested(): void {
		const nested = this.nested;
		this.nested = undefined;
		nested?.dispose();
	}

	/** Moving up from the top of a conversation that has older entries loads them. */
	private loadEarlierAtTop(data: string): void {
		const keys = getKeybindings();
		const upward =
			keys.matches(data, "tui.select.up") ||
			keys.matches(data, "tui.select.pageUp") ||
			keys.matches(data, "tui.altScreen.top");
		if (!upward) return;
		this.triggerLoadEarlier();
	}

	private triggerLoadEarlier(): void {
		const view = this.conversation?.view;
		if (!view?.earlier || !view.loadEarlier || (this.follow && this.rowCount > this.viewportRows)) return;
		if (this.scrollTop > 0) return;
		const before = this.rowCount;
		void view.loadEarlier().then(
			() => {
				if (this.disposed || this.conversation?.view !== view) return;
				// The rows shown stay where they are: the loaded ones come before them.
				this.follow = false;
				this.scrollTop = Math.max(0, this.scrollTop + (this.rowCount - before));
				this.options.requestRender();
			},
			(error: unknown) => {
				this.notice = error instanceof Error ? error.message : String(error);
				this.options.requestRender();
			},
		);
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (this.disposed) return false;
		if (this.nested) {
			return this.nested.handleWheel(event);
		}
		const { direction } = event;
		if (this.mode === "list") {
			const rows = workRows(this.source.items());
			if (rows.length === 0) return true;
			const current = Math.max(
				0,
				rows.findIndex((row) => row.item.workId === this.selectedId),
			);
			const next = Math.max(0, Math.min(rows.length - 1, current + direction));
			const nextId = rows[next]?.item.workId;
			if (nextId !== undefined && nextId !== this.selectedId) {
				this.selectedId = nextId;
				this.notice = undefined;
				this.resetScroll();
				this.options.requestRender();
			}
			return true;
		}
		if (this.mode === "detail" || this.mode === "conversation") {
			if (this.mode === "conversation" && direction < 0 && this.scrollTop === 0) {
				this.triggerLoadEarlier();
			}
			if (this.mode === "detail" && this.rowCount === 0) return true;
			const movement = direction * 3;
			this.follow = false;
			this.scrollTop = Math.max(
				0,
				Math.min(this.scrollTop + movement, Math.max(0, this.rowCount - this.viewportRows)),
			);
			if (movement > 0 && this.scrollTop >= this.rowCount - this.viewportRows) this.followLatest();
			this.options.requestRender();
			return true;
		}
		return true;
	}

	private resetScroll(): void {
		this.displayedOutput = undefined;
		this.rowCount = 0;
		this.scrollTop = 0;
		this.followLatest();
	}

	private followLatest(): void {
		this.follow = true;
		this.retryOutput = true;
	}

	private scroll(data: string): void {
		const keys = getKeybindings();
		if (keys.matches(data, "app.work.follow")) {
			this.followLatest();
			return;
		}
		if (this.mode === "detail" && this.rowCount === 0) return;
		if (keys.matches(data, "tui.altScreen.top")) {
			this.follow = false;
			this.scrollTop = 0;
			return;
		}
		const movement = keys.matches(data, "tui.select.pageUp")
			? -this.viewportRows
			: keys.matches(data, "tui.select.pageDown")
				? this.viewportRows
				: keys.matches(data, "tui.select.up")
					? -1
					: keys.matches(data, "tui.select.down")
						? 1
						: 0;
		if (movement === 0) return;
		this.follow = false;
		this.scrollTop = Math.max(0, Math.min(this.scrollTop + movement, this.rowCount - this.viewportRows));
		if (movement > 0 && this.scrollTop >= this.rowCount - this.viewportRows) this.followLatest();
	}

	render(width: number): RenderFrame {
		if (this.nested) return this.nested.render(width);
		const height = Math.max(1, this.options.getHeight());
		const innerWidth = Math.max(1, width - 4);
		const rows = workRows(this.source.items());
		const view = this.ensureSelection(rows);
		if (this.mode !== "list" && !view) this.mode = "list";
		let lines: string[];
		let bodyButtons: InlineButton[] | undefined;
		let footer: RenderFrame;
		switch (this.mode) {
			case "confirm":
				({ lines, footer } = this.renderConfirm(view!, innerWidth));
				break;
			case "conversation":
				({ lines, buttons: bodyButtons, footer } = this.renderConversation(innerWidth, height));
				break;
			case "detail":
				({ lines, buttons: bodyButtons, footer } = this.renderDetail(view!, innerWidth, height));
				break;
			default:
				({ lines, buttons: bodyButtons, footer } = this.renderList(rows, view, innerWidth, height));
		}
		if (this.notice) {
			for (const line of wrapTextWithAnsi(theme.fg("warning", this.notice), innerWidth)) lines.push(line);
		}
		// Fixed-height framing keeps the overlay stationary as work reports progress; controls are reserved first.
		if (height < 6 || width < 8) {
			return createRenderFrame(
				[...lines, ...footer.lines].slice(-height).map((line) => truncateToWidth(line, width)),
			);
		}
		const footerCount = Math.min(footer.lines.length, height - 4);
		const visibleFooterFrame = sliceRenderFrame(footer, footer.lines.length - footerCount);
		const bodyRows = Math.max(0, height - footerCount - 3);
		const body = lines.slice(0, bodyRows);
		while (body.length < bodyRows) body.push("");
		const heading = this.options.title === undefined ? "Work" : `Work · ${workDisplayText(this.options.title)}`;
		const title = truncateToWidth(`─ ${heading.replace(/\s+/g, " ")} `, width - 2, "");
		const border = (text: string) => theme.fg("borderAccent", text);
		const frame = createRenderFrame([
			border(`╭${title}${"─".repeat(Math.max(0, width - 2 - visibleWidth(title)))}╮`),
			...[...body, "", ...visibleFooterFrame.lines].map((line) => {
				const content = truncateToWidth(line, innerWidth);
				return `${border("│")} ${content}${" ".repeat(Math.max(0, innerWidth - visibleWidth(content)))} ${border("│")}`;
			}),
			border(`╰${"─".repeat(width - 2)}╯`),
		]);
		const buttons: InlineButton[] = [];
		if (bodyButtons) {
			for (const button of bodyButtons) {
				if (button.y < 0 || button.y >= bodyRows || button.x >= innerWidth) continue;
				const x = Math.max(0, button.x);
				const end = Math.min(innerWidth, button.x + button.width);
				if (end > x) buttons.push({ ...button, x: x + 2, y: button.y + 1, width: end - x });
			}
		}
		const footerY = bodyRows + 2;
		for (const button of getInlineButtons(visibleFooterFrame)) {
			if (button.x >= innerWidth) continue;
			const x = Math.max(0, button.x);
			const end = Math.min(innerWidth, button.x + button.width);
			if (end > x) buttons.push({ ...button, x: x + 2, y: button.y + footerY, width: end - x });
		}
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}

	private heading(view: WorkItemView): string {
		const timing = workTiming(view);
		return `${theme.bold(theme.fg("toolTitle", workDisplayText(view.item.kind)))} · ${styledWorkState(view)}${timing ? theme.fg("dim", ` · ${timing}`) : ""}`;
	}

	private renderList(
		items: readonly WorkItemView[],
		selected: WorkItemView | undefined,
		width: number,
		height: number,
	): { lines: string[]; buttons?: InlineButton[]; footer: RenderFrame } {
		const lines: string[] = [];
		const currentSelected = () =>
			this.mode === "list" ? workRow(workRows(this.source.items()), this.selectedId) : undefined;
		const footer = this.hints(
			[
				{ keys: ["tui.select.up", "tui.select.down"], description: "select" },
				{
					keys: "tui.select.confirm",
					description: "details",
					onPress: () => {
						const row = currentSelected();
						if (!row) return;
						this.showDetail(row.item.workId);
						this.options.requestRender();
					},
				},
				...(selected?.actions.cancel
					? [
							{
								keys: "app.work.cancel" as const,
								description: "cancel",
								onPress: () => {
									const row = currentSelected();
									if (!row?.actions.cancel) return;
									this.mode = "confirm";
									this.notice = undefined;
									this.options.requestRender();
								},
							},
						]
					: []),
				...(selected?.actions.resume
					? [
							{
								keys: "app.work.resume" as const,
								description: "resume",
								onPress: () => {
									const row = currentSelected();
									if (!row?.actions.resume) return;
									this.act(() => this.source.resume(row.item.workId), "This work could not resume");
									this.options.requestRender();
								},
							},
						]
					: []),
				{
					keys: "tui.select.cancel",
					description: "close",
					onPress: () => {
						if (this.disposed || this.mode !== "list") return;
						this.close();
					},
				},
			],
			width,
		);
		if (items.length === 0) {
			this.list = undefined;
			lines.push(theme.fg("muted", "No work in this conversation."));
			return { lines, footer };
		}
		const counts = new Map<string, number>();
		for (const view of items) counts.set(workStateLabel(view), (counts.get(workStateLabel(view)) ?? 0) + 1);
		lines.push(theme.fg("muted", [...counts].map(([label, count]) => `${count} ${label}`).join(" · ")));
		const maxVisible = Math.max(1, Math.min(8, height - footer.lines.length - 10));
		this.list = new SelectList(
			items.map((view) => ({
				value: view.item.workId,
				label: [styledWorkState(view), workDisplayText(view.item.kind), workTiming(view), workTitle(view.item)]
					.filter(Boolean)
					.join(" · "),
			})),
			maxVisible,
			{
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				selectedRow: (text) => theme.bg("selectedBg", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("muted", text),
			},
			{ requestRender: () => this.options.requestRender() },
		);
		this.list.setScrollTop(this.listScrollTop);
		this.list.setSelectedIndex(items.findIndex((view) => view.item.workId === this.selectedId));
		this.list.onSelectionChange = (item) => {
			this.selectedId = item.value;
			this.notice = undefined;
		};
		this.list.onSelect = (item) => {
			if (this.disposed || this.mode !== "list") return;
			this.showDetail(item.value);
			this.options.requestRender();
		};
		const listStartY = lines.length;
		const listFrame = this.list.render(width);
		this.listScrollTop = this.list.getScrollTop();
		for (const line of listFrame.lines) lines.push(line);
		const buttons = getInlineButtons(listFrame).map((button) => ({ ...button, y: button.y + listStartY }));
		if (selected) {
			lines.push("", this.heading(selected), truncateToWidth(workTitle(selected.item), width));
			for (const line of this.summaryLines(selected, width).slice(0, 4)) lines.push(line);
		}
		return { lines, buttons, footer };
	}

	/** Progress while open; the result summary or error once finished. */
	private summaryLines(view: WorkItemView, width: number): string[] {
		const { item } = view;
		const lines: string[] = [];
		const progress = progressOf(view).progress;
		if (item.outcome === undefined && progress?.text) {
			for (const line of wrapTextWithAnsi(theme.fg("muted", workDisplayText(progress.text)), width))
				lines.push(line);
		}
		if (item.result?.summary) {
			for (const line of wrapTextWithAnsi(theme.fg("text", workDisplayText(item.result.summary)), width)) {
				lines.push(line);
			}
		}
		if (item.error) {
			for (const line of wrapTextWithAnsi(theme.fg("error", workDisplayText(item.error)), width)) lines.push(line);
		}
		return lines;
	}

	private renderDetail(
		view: WorkItemView,
		width: number,
		height: number,
	): { lines: string[]; buttons?: InlineButton[]; footer: RenderFrame } {
		const currentDetail = () =>
			this.mode === "detail" ? workRow(workRows(this.source.items()), this.selectedId) : undefined;
		const footer = this.hints(
			[
				{ keys: ["tui.select.up", "tui.select.down"], description: "scroll" },
				{
					keys: "app.work.follow",
					description: "follow",
					onPress: () => {
						if (this.mode !== "detail") return;
						this.followLatest();
						this.options.requestRender();
					},
				},
				...(view.actions.open
					? [
							{
								keys: "tui.select.confirm" as const,
								description: "open",
								onPress: () => {
									const row = currentDetail();
									if (row) this.open(row);
								},
							},
						]
					: []),
				...(view.actions.cancel
					? [
							{
								keys: "app.work.cancel" as const,
								description: "cancel",
								onPress: () => {
									const row = currentDetail();
									if (!row?.actions.cancel) return;
									this.mode = "confirm";
									this.notice = undefined;
									this.options.requestRender();
								},
							},
						]
					: []),
				...(view.actions.resume
					? [
							{
								keys: "app.work.resume" as const,
								description: "resume",
								onPress: () => {
									const row = currentDetail();
									if (!row?.actions.resume) return;
									this.act(() => this.source.resume(row.item.workId), "This work could not resume");
									this.options.requestRender();
								},
							},
						]
					: []),
				{
					keys: "tui.select.cancel",
					description: "back",
					onPress: () => {
						if (this.mode !== "detail") return;
						this.mode = "list";
						this.resetScroll();
						this.notice = undefined;
						this.options.requestRender();
					},
				},
			],
			width,
		);
		const lines = [this.heading(view), ...wrapTextWithAnsi(workTitle(view.item), width)];
		lines.push(theme.fg("dim", view.item.workId));
		let detail: string[] = [];
		let detailButtons: InlineButton[] = [];
		let detailStartY = 0;
		try {
			this.detailView.update(workProgressNodes(view));
			const detailFrame = this.detailView.render(width);
			detail = [...detailFrame.lines];
			detailButtons = [...getInlineButtons(detailFrame)];
		} catch {
			// Detail the mapping cannot reconcile shows nothing rather than stopping the inspector.
			this.detailView.dispose();
			detail = [];
			detailButtons = [];
		}
		if (detail.length > 0) {
			lines.push("");
			detailStartY = lines.length;
			for (const line of detail) lines.push(line);
		}
		const summary = view.item.outcome === undefined ? [] : this.summaryLines(view, width);
		if (summary.length > 0) {
			lines.push("");
			for (const line of summary) lines.push(line);
		}
		const footerRows = Math.min(footer.lines.length, Math.max(1, height - 4));
		// Metadata keeps at most half the body; the output scrolls below it.
		const metadataRows = Math.max(1, Math.floor((height - footerRows - 4) / 2));
		const keptLimit = lines.length <= metadataRows ? metadataRows : metadataRows - 1;
		const kept = lines.length <= metadataRows ? lines : [...lines.slice(0, metadataRows - 1), theme.fg("dim", "…")];
		const buttons = detailButtons
			.map((button) => ({ ...button, y: button.y + detailStartY }))
			.filter((button) => button.y >= 0 && button.y < keptLimit && button.x < width);
		const latest = this.source.newestOutputTail(view.item.workId, { retryFailed: this.retryOutput });
		this.retryOutput = false;
		const paused = this.follow ? undefined : this.displayedOutput;
		const output = paused?.tail ?? latest;
		const notice = workOutputNotice(output);
		const text = output && workDisplayText(output.text).trimEnd();
		if (!text) {
			const message = notice ?? (output?.final ? "No output was produced" : undefined);
			if (message) kept.push("", theme.fg("dim", message));
			this.displayedOutput = undefined;
			this.rowCount = 0;
			return { lines: kept, buttons, footer };
		}
		const outputLines = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, width));
		kept.push("");
		let metadataLimit = keptLimit;
		const fixed = paused?.width === width && paused.height === height;
		if (fixed) {
			// Live progress can wrap or disappear. Keep its original space, using the blank separator for a
			// first progress line if it arrives while paused, so the output and its range stay put.
			const room = Math.min(metadataRows + 1, paused.metadataRows);
			if (kept.length > room && kept[room - 1] === "") kept.splice(room - 1, 1);
			kept.splice(room);
			metadataLimit = Math.min(metadataLimit, room);
			while (kept.length < room) kept.push("");
		} else {
			this.displayedOutput = { tail: output, width, height, metadataRows: kept.length };
		}
		// A shorter footer on completion must not expand the paused range or change the page step.
		const available = Math.max(1, height - kept.length - footerRows - 5);
		this.viewportRows = fixed ? Math.min(this.viewportRows, available) : available;
		this.rowCount = outputLines.length;
		const maximum = Math.max(0, outputLines.length - this.viewportRows);
		this.scrollTop = this.follow ? maximum : Math.min(this.scrollTop, maximum);
		kept.push(
			theme.fg(
				"dim",
				`${this.follow ? "Following latest" : "Scroll paused"}${notice ? ` · ${notice}` : ""} · lines ${this.scrollTop + 1}-${Math.min(this.scrollTop + this.viewportRows, outputLines.length)} / ${outputLines.length}`,
			),
		);
		for (const line of outputLines.slice(this.scrollTop, this.scrollTop + this.viewportRows)) {
			kept.push(theme.fg("toolOutput", line));
		}
		return { lines: kept, buttons: buttons.filter((button) => button.y < metadataLimit), footer };
	}

	private renderConfirm(view: WorkItemView, width: number): { lines: string[]; footer: RenderFrame } {
		return {
			lines: [
				"",
				...wrapTextWithAnsi(theme.fg("warning", "Cancel this work? Other work continues."), width),
				...wrapTextWithAnsi(workTitle(view.item), width),
				theme.fg("dim", view.item.workId),
			],
			footer: this.hints(
				[
					{
						keys: "tui.select.confirm",
						description: "confirm cancellation",
						onPress: () => {
							if (this.mode !== "confirm") return;
							const row = workRow(workRows(this.source.items()), this.selectedId);
							if (!row) return;
							this.mode = "detail";
							const { workId } = (workToCancel(this.source.items(), row.item.workId) ?? row).item;
							this.act(() => this.source.cancel(workId), "This work can no longer be cancelled");
							this.options.requestRender();
						},
					},
					{
						keys: "tui.select.cancel",
						description: "keep it",
						onPress: () => {
							if (this.mode !== "confirm") return;
							this.mode = "detail";
							this.options.requestRender();
						},
					},
				],
				width,
			),
		};
	}

	private renderConversation(
		width: number,
		height: number,
	): { lines: string[]; buttons?: InlineButton[]; footer: RenderFrame } {
		const conversation = this.conversation?.view;
		const work = workRows(conversation?.work?.items() ?? []).length;
		const footer = this.hints(
			[
				{ keys: ["tui.select.up", "tui.select.down"], description: "scroll" },
				{
					keys: "app.work.follow",
					description: "follow",
					onPress: () => {
						if (this.mode !== "conversation") return;
						this.followLatest();
						this.options.requestRender();
					},
				},
				...(work > 0
					? [
							{
								keys: "tui.select.confirm" as const,
								description: `its work (${work})`,
								onPress: () => {
									if (this.mode !== "conversation") return;
									this.openNested();
									this.options.requestRender();
								},
							},
						]
					: []),
				{
					keys: "tui.select.cancel",
					description: "back",
					onPress: () => {
						if (this.mode !== "conversation") return;
						this.closeConversation();
						this.mode = "detail";
						this.resetScroll();
						this.options.requestRender();
					},
				},
			],
			width,
		);
		if (!conversation) return { lines: [], footer };
		const heading = `${theme.bold(theme.fg("accent", workDisplayText(conversation.title)))}${theme.fg("dim", conversation.live ? " · read-only" : " · closed, read-only")}`;
		const transcript = conversationLines(conversation.messages(), width);
		const content = transcript.length > 0 ? transcript : ["", theme.fg("muted", "No messages yet.")];
		const earlierBanner = conversation.earlier
			? theme.fg("dim", `↑ Earlier entries: ${keyDisplayText("tui.select.up")} at the top loads them`)
			: undefined;
		if (earlierBanner !== undefined) content.unshift(earlierBanner);
		const footerRows = Math.min(footer.lines.length, Math.max(1, height - 4));
		this.viewportRows = Math.max(1, height - footerRows - 5);
		this.rowCount = content.length;
		const maximum = Math.max(0, content.length - this.viewportRows);
		this.scrollTop = this.follow ? maximum : Math.min(this.scrollTop, maximum);
		const buttons: InlineButton[] = [];
		if (earlierBanner !== undefined && this.scrollTop === 0) {
			const bannerWidth = Math.min(width, visibleWidth(earlierBanner));
			if (bannerWidth > 0) {
				buttons.push({
					x: 0,
					y: 1,
					width: bannerWidth,
					onPress: () => {
						if (this.mode !== "conversation") return;
						this.triggerLoadEarlier();
					},
				});
			}
		}
		return {
			lines: [truncateToWidth(heading, width), ...content.slice(this.scrollTop, this.scrollTop + this.viewportRows)],
			buttons,
			footer,
		};
	}

	private hints(
		items: readonly {
			readonly keys: Keybinding | readonly Keybinding[];
			readonly description: string;
			readonly onPress?: () => void;
		}[],
		width: number,
	): RenderFrame {
		const maxWidth = Math.max(1, width);
		const entries: Array<{ rendered: string; onPress?: () => void }> = [];
		for (const item of items) {
			const actions = typeof item.keys === "string" ? [item.keys] : item.keys;
			const keys = actions
				.map((action) => primaryKeyText(action, { capitalize: true }))
				.filter(Boolean)
				.join(" / ");
			if (!keys) continue;
			entries.push(
				item.onPress
					? { rendered: keyBracketButton(keys, item.description), onPress: item.onPress }
					: { rendered: theme.fg("dim", `${keys} ${item.description}`) },
			);
		}
		if (entries.length === 0) return createRenderFrame([]);
		const lines: string[] = [];
		const buttons: InlineButton[] = [];
		let line = "";
		let lineWidth = 0;
		let prevClickable = false;
		for (const entry of entries) {
			const clickable = entry.onPress !== undefined;
			const entryWidth = visibleWidth(entry.rendered);
			const sep = lineWidth === 0 ? "" : clickable || prevClickable ? "  " : theme.fg("dim", " · ");
			const sepWidth = visibleWidth(sep);
			if (lineWidth > 0 && lineWidth + sepWidth + entryWidth > maxWidth) {
				lines.push(truncateToWidth(line, maxWidth));
				line = "";
				lineWidth = 0;
			}
			const nextSep = lineWidth === 0 ? "" : clickable || prevClickable ? "  " : theme.fg("dim", " · ");
			const nextSepWidth = visibleWidth(nextSep);
			const startX = lineWidth + nextSepWidth;
			line += nextSep + entry.rendered;
			lineWidth = startX + entryWidth;
			const spanWidth = Math.min(entryWidth, maxWidth - startX);
			if (entry.onPress && spanWidth > 0) {
				buttons.push({
					x: startX,
					y: lines.length,
					width: spanWidth,
					hoverStyle: pillHoverStyle,
					onPress: entry.onPress,
				});
			}
			prevClickable = clickable;
		}
		if (line.length > 0) lines.push(truncateToWidth(line, maxWidth));
		const frame = createRenderFrame(lines);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}
