/**
 * The TUI's transcript (architecture rewrite §10): the store's transcript as
 * rows in the transcript's row model (user and assistant messages, tool calls, user shell
 * commands, custom messages, summaries, and a divider where a planning change
 * switches between Build and Plan mode, which further switches update while
 * no row follows it), then what streams: the
 * assistant message the live lane builds and the tool calls it runs. Rows
 * draw the projected entries' payloads and the presentations the host
 * computed: a committed call's `view.presentation`, a running call's live
 * `presentation` as its `patch`es left it, a call whose arguments still
 * stream as the host presents them as they stand, a custom message's
 * `view.presentation`. The view runs no presenter; a call the host has not
 * presented yet shows its tool's name. A call's duration is the host's too: a
 * running call's live `startedAt` and `endedAt`, a committed call's result's
 * `durationMs`.
 *
 * A user shell command the live `bash` value shows has a row from when it
 * starts: at the end of the transcript, or below it while a turn holds the
 * conversation (its entry commits once the turn settles). The row stands for
 * the command's `bashExecution` entry once that commits. Its duration is the
 * `durationMs` of the value or the entry: a result an extension returned has
 * none.
 *
 * Entries appended to the transcript append rows; any other change of the
 * transcript (a compaction, another branch) draws it afresh. A snapshot of
 * the same log keeps the rows of the entries it still shows and presents
 * them as the snapshot does.
 *
 * A row whose content changes after it is added is marked dirty in the row
 * model, so fullscreen measures it again: a tool call row reports its own
 * changes, the streaming message each draw, a shell row each output.
 *
 * Rows are kept by entry id, which names the same entry only within one log
 * generation: a snapshot of another log, even of the same conversation id,
 * is drawn with `showAnotherLog`, never `sync` or `refresh`.
 *
 * Each row's key in the row model names what it stands for: an entry and its
 * part, or a tool call. Drawing the same log afresh adds the rows under the
 * same keys, so fullscreen keeps its scroll position; rows of another log
 * take new keys.
 *
 * Fullscreen folds each finished turn's activity while the host collapses
 * finished turns: a turn is the assistant messages after a user message (or
 * after the turn before it ended) up to its final reply, with their tool calls.
 * Once its run settled, a turn that ended in a reply with text folds its tool
 * calls, thinking, and the assistant messages before the reply into one
 * summary row, and the reply shows without its thinking. A turn a user message
 * cut off (a steering or follow-up message) folds as the turn after it does;
 * a turn that ended in an error or an abort, or never ended, does not fold.
 * Late LSP diagnostics fold with the call they report on, even across turns.
 * Everything else in the turn, such as notices and summaries, still shows.
 */

import {
	type AssistantMessage,
	createProviderError,
	type DeepReadonly,
	type ImageContent,
	type JsonValue,
	type TextContent,
} from "@hansjm10/volt-ai";
import {
	type LiveFoldState,
	type LiveItem,
	type LiveStreamingTool,
	type LiveValue,
	type MessagePresentation,
	type ProjectedEntry,
	type ToolPresentation,
	type TranscriptItem,
	WORK_NOTICE_CUSTOM_TYPE,
} from "@hansjm10/volt-protocol";
import { type Component, type Container, type MarkdownTheme, Spacer, type TUI } from "@hansjm10/volt-tui";
import {
	type CustomMessage,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
} from "../../../core/messages.ts";
import type { AgentMode } from "../../../core/planning.ts";
import { parseSkillBlock } from "../../../core/skill-block.ts";
import { isRecord } from "../../../core/tools/present-utils.ts";
import type { TruncationResult } from "../../../core/tools/truncate.ts";
import { LSP_DIAGNOSTICS_CUSTOM_TYPE } from "../../../core/ui/message-presenters.ts";
import { readCompactionOutcome } from "../compaction-outcome.ts";
import { AgentModeDividerComponent } from "../components/agent-mode-divider.ts";
import { AssistantMessageComponent } from "../components/assistant-message.ts";
import { BashExecutionComponent } from "../components/bash-execution.ts";
import { BranchSummaryMessageComponent } from "../components/branch-summary-message.ts";
import { CompactionSummaryMessageComponent } from "../components/compaction-summary-message.ts";
import { PresentedMessageComponent } from "../components/presented-message.ts";
import { SkillInvocationMessageComponent } from "../components/skill-invocation-message.ts";
import { isCoalescableAssistantUpdate, StreamingRenderCoalescer } from "../components/streaming-render-coalescer.ts";
import { ToolCallRow } from "../components/tool-call-row.ts";
import { TurnSummaryComponent } from "../components/turn-summary.ts";
import { UserMessageComponent } from "../components/user-message.ts";
import type { ToolCardWork } from "../ui-node/tool-card.ts";
import type { TranscriptFold, TranscriptRowOptions, TranscriptRows } from "./transcript-rows.ts";

type PhaseValue = Extract<LiveValue, { kind: "phase" }>;

/**
 * What a transcript draws: the TUI's store, or a conversation the TUI
 * observes, such as a review's pass.
 */
export interface TranscriptSource {
	/** The entries the transcript shows, in order. */
	transcript(): readonly ProjectedEntry[];
	/** The live state: what streams, and the live values. */
	readonly live: LiveFoldState;
	readonly phase: PhaseValue | undefined;
}

type MessageEntry = Extract<ProjectedEntry, { type: "message" }>;
type ShellMessage = Extract<NonNullable<MessageEntry["payload"]>["message"], { role: "bashExecution" }>;
type ShellValue = Extract<LiveValue, { kind: "bash" }>;

/** What the transcript draws with, from the TUI. */
export interface TranscriptViewHost {
	readonly ui: TUI;
	markdownTheme(): MarkdownTheme;
	hideThinkingBlock(): boolean;
	toolsExpanded(): boolean;
	showImages(): boolean;
	imageWidthCells(): number;
	/** The work a tool call started, read at every render of its row. */
	toolCallWork(toolCallId: string): readonly ToolCardWork[];
	/** Where a user shell command run while a turn holds the conversation shows until its entry commits. */
	readonly pendingShellRows: Container;
	/** A work notice entered the transcript: it left the queue. */
	workNoticeShown(): void;
	/** Whether fullscreen folds finished turns now. */
	collapseFinishedTurns(): boolean;
	/** Expand or collapse finished turns. */
	toggleTurns?(): void;
}

/** The assistant messages of one turn, up to the one that ended it. */
interface Turn {
	/** The entry id of its first assistant message. */
	readonly id: string;
	/** When what started it entered the log, as the host timed it. */
	readonly start: string | undefined;
	/** When its last message entered the log. */
	end: string;
	readonly messages: { readonly entryId: string; readonly message: AssistantMessage }[];
	/** Entry IDs of later reports owned by calls in this turn, even across runs. */
	readonly diagnostics: string[];
	/** The tool calls it shows: a call whose presentation the host hides, such as a rejection the agent corrects, is not one. */
	toolCalls: number;
	/** The tool calls it shows that failed. */
	failedToolCalls: number;
	thinking: boolean;
	/**
	 * How it ended: in a reply with text; stopped (an error, an abort, or no text); with its run after a tool call, as
	 * a tool that stops the run ends it (the next run's first message says so); cut off by a user message sent while
	 * its run went on; or not yet. An error or abort the run recovered from, by a retry or a compaction, does not end
	 * it: the assistant message after it, with no user message between, goes on in the same turn.
	 */
	ending: "reply" | "stopped" | "ended" | "continued" | "open";
}

function hasThinking(message: AssistantMessage): boolean {
	return message.content.some((block) => block.type === "thinking" && block.thinking.trim() !== "");
}

/** Only fold a report when its committed outer call is still present in this transcript. */
function diagnosticOwner(
	details: unknown,
	calls: ReadonlyMap<string, { turn: Turn; count: number }>,
): Turn | undefined {
	if (!isRecord(details) || !isRecord(details.origin)) return undefined;
	const { assistantEntryId, toolCallIndex } = details.origin;
	if (
		typeof assistantEntryId !== "string" ||
		typeof toolCallIndex !== "number" ||
		!Number.isSafeInteger(toolCallIndex)
	) {
		return undefined;
	}
	const owner = calls.get(assistantEntryId);
	return owner && toolCallIndex >= 0 && toolCallIndex < owner.count ? owner.turn : undefined;
}

/** The turns among `entries`, in order. */
function turnsOf(entries: readonly ProjectedEntry[]): Turn[] {
	const turns: Turn[] = [];
	const callsByEntry = new Map<string, { turn: Turn; count: number }>();
	let current: Turn | undefined;
	let previous: ProjectedEntry | undefined;
	for (const entry of entries) {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if ((entry.type === "message" || entry.type === "custom_message") && entry.payload?.startsRun) {
			// Another run starts: the turn of the run before ended, without a reply if it was still open.
			if (current?.ending === "open") current.ending = "ended";
			current = undefined;
		}
		if (message?.role === "user") {
			if (current?.ending === "open") current.ending = "continued";
			current = undefined;
		} else if (message?.role === "assistant") {
			if (current === undefined) {
				current = {
					id: entry.id,
					start: previous?.timestamp,
					end: entry.timestamp,
					messages: [],
					diagnostics: [],
					toolCalls: 0,
					failedToolCalls: 0,
					thinking: false,
					ending: "open",
				};
				turns.push(current);
			}
			current.messages.push({ entryId: entry.id, message });
			current.end = entry.timestamp;
			current.ending = "open";
			const calls = message.content.filter((block) => block.type === "toolCall");
			current.toolCalls += calls.length;
			if (hasThinking(message)) current.thinking = true;
			const stopped = message.stopReason === "error" || message.stopReason === "aborted";
			if (!stopped && calls.length > 0) callsByEntry.set(entry.id, { turn: current, count: calls.length });
			if (stopped) {
				// Stays current: a retry goes on in this turn.
				current.ending = "stopped";
			} else if (calls.length === 0) {
				const text = message.content.some((block) => block.type === "text" && block.text.trim() !== "");
				current.ending = text ? "reply" : "stopped";
				current = undefined;
			}
		} else if (message?.role === "toolResult" && current !== undefined) {
			// The call's assistant message, earlier in this turn, counted it.
			if (entry.type === "message" && toolPresentation(entry.view)?.hidden === true) current.toolCalls--;
			else if (message.isError) current.failedToolCalls++;
			current.end = entry.timestamp;
		} else {
			const custom =
				entry.type === "custom_message" ? entry.payload : message?.role === "custom" ? message : undefined;
			if (custom?.display && custom.customType === LSP_DIAGNOSTICS_CUSTOM_TYPE) {
				diagnosticOwner(custom.details, callsByEntry)?.diagnostics.push(entry.id);
			}
		}
		previous = entry;
	}
	return turns;
}

/** How long a turn ran as the host's timestamps say; none when they do not. */
function turnDuration(turn: Turn): number | undefined {
	if (turn.start === undefined) return undefined;
	const duration = Date.parse(turn.end) - Date.parse(turn.start);
	return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

interface Streaming {
	readonly component: AssistantMessageComponent;
	readonly coalescer: StreamingRenderCoalescer<DeepReadonly<AssistantMessage>>;
	/** When the streaming message started: another start is another message. */
	readonly timestamp: number;
	/** The tool calls the message made so far, whose rows leave with it unless it commits. */
	readonly calls: string[];
	/** The retry attempt the message is of, 0 for none: a higher one retries the message itself. */
	readonly retryAttempt: number;
}

/** Scripts of a reply that a stream limit stopped, while it can still be retried. */
interface StoppedScripts {
	readonly toolCallIds: readonly string[];
	/** The retry attempt the reply was of. */
	readonly retryAttempt: number;
}

/** A user shell command shown before its entry commits. */
interface ShellRow {
	readonly command: string;
	readonly component: BashExecutionComponent;
	/** Whether it shows in the transcript, or below it while a turn holds the conversation. */
	readonly inTranscript: boolean;
	/** The live value it shows. */
	value: ShellValue;
}

/** Whether a shell command's live value says it ended. One a signal ended has only its duration. */
function shellEnded(value: ShellValue): boolean {
	return value.exitCode !== undefined || value.cancelled === true || value.durationMs !== undefined;
}

const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

function textOf(content: string | readonly (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function imagesOf(content: string | readonly (TextContent | ImageContent)[]): ImageContent[] {
	if (typeof content === "string") return [];
	return content.filter(
		(block): block is ImageContent =>
			block.type === "image" && block.data.length > 0 && IMAGE_MIME_TYPES.has(block.mimeType),
	);
}

/** A tool item's presentation. */
function toolPresentation(view: TranscriptItem | undefined): ToolPresentation | undefined {
	const presentation = view?.presentation;
	return presentation !== undefined && "title" in presentation && presentation.title !== undefined
		? { ...presentation, title: presentation.title }
		: undefined;
}

/** A presented custom message's presentation. */
function messagePresentation(view: TranscriptItem | undefined): MessagePresentation | undefined {
	const presentation = view?.presentation;
	if (presentation?.body === undefined) return undefined;
	return {
		...(presentation.title === undefined ? {} : { title: presentation.title }),
		...(presentation.summary === undefined ? {} : { summary: presentation.summary }),
		body: presentation.body,
	};
}

/** An item that starts, ends, or structures the streaming message: drawn at once, never coalesced. */
function isStreamBoundary(item: LiveItem): boolean {
	if (item.type === "assistant_delta") return !isCoalescableAssistantUpdate(item.event.type);
	return item.type === "assistant_start" || item.type === "assistant_end";
}

/** Whether `next` is `rendered` with entries appended, both of one log: its entry ids name the same entries. */
function extendsRendered(rendered: readonly ProjectedEntry[], next: readonly ProjectedEntry[]): boolean {
	if (rendered.length === 0) return true;
	return (
		next.length >= rendered.length &&
		next[0]?.id === rendered[0]?.id &&
		next[rendered.length - 1]?.id === rendered[rendered.length - 1]?.id
	);
}

export class TranscriptView {
	private readonly store: TranscriptSource;
	private readonly container: TranscriptRows;
	private readonly host: TranscriptViewHost;
	/** The transcript entries drawn, in order. */
	private rendered: ProjectedEntry[] = [];
	/** The newest projection of each entry drawn, by id: what its row presents. */
	private readonly entries = new Map<string, ProjectedEntry>();
	/** Tool call rows, by tool call id. */
	private readonly tools = new Map<string, ToolCallRow>();
	/** Tool calls whose result entry is drawn. */
	private readonly committed = new Set<string>();
	/** Custom message rows, by entry id. */
	private readonly messages = new Map<string, PresentedMessageComponent>();
	/** The running calls as their rows show them: a call the live lane did not change draws nothing new. */
	private readonly shownTools = new Map<string, LiveStreamingTool>();
	private streaming: Streaming | undefined;
	/** Set from when a stream limit stopped a reply until another reply follows or the conversation is idle. */
	private stoppedScripts: StoppedScripts | undefined;
	/** Shell commands shown before their entries commit, oldest first. */
	private shellRows: ShellRow[] = [];
	/** The row of the shell command the live `bash` value shows. */
	private liveShell: ShellRow | undefined;
	/** The command whose entry committed while the live `bash` value still showed it: its row stands for the entry. */
	private committedShellCommand: string | undefined;
	/** The agent mode as of the entries drawn; a conversation starts in Build mode. */
	private agentMode: AgentMode = "build";
	/** The newest mode divider: while it is the last row, another switch updates it. */
	private modeDivider: AgentModeDividerComponent | undefined;
	/** Which log the rows' keys name entries of: each other log drawn takes the next. */
	private log = 0;
	/** Assistant message rows, by entry id. */
	private readonly assistants = new Map<string, AssistantMessageComponent>();
	/** User message rows, by entry id. */
	private readonly users = new Map<string, UserMessageComponent>();
	/** The reply of a folded turn as the fold shows it, without its thinking, by the row it replaces. */
	private readonly replies = new Map<AssistantMessageComponent, AssistantMessageComponent>();
	/** The summary rows of folded turns, by turn id. */
	private readonly summaries = new Map<string, TurnSummaryComponent>();
	/** What the folds were placed for: the folds change only when it does. */
	private foldedFor: string | undefined;
	/** The display settings the rows drawn hold; none before the transcript is drawn. */
	private drawnWith: string | undefined;

	constructor(store: TranscriptSource, container: TranscriptRows, host: TranscriptViewHost) {
		this.store = store;
		this.container = container;
		this.host = host;
	}

	/** Draw the store's transcript afresh in the cleared container, then what streams. */
	rebuild(): void {
		this.container.clear();
		this.show();
	}

	/** Draw the store's transcript of another log afresh: no row stands for one drawn before. */
	showAnotherLog(): void {
		this.log++;
		this.redraw();
	}

	/** The transcript changed otherwise than by appending: draw it afresh, and regular mode replays its scrollback. */
	private redraw(): void {
		this.container.restartScrollback();
		this.rebuild();
	}

	/** Draw the store's transcript after what the container shows, then what streams. */
	show(): void {
		this.dispose();
		this.drawnWith = this.displaySettings();
		const transcript = this.store.transcript();
		for (const entry of transcript) this.append(entry, false);
		this.rendered = [...transcript];
		this.showLive([]);
		this.placeActivity();
		this.placeFolds();
		this.host.ui.requestRender();
	}

	/** Whether fullscreen folds finished turns changed: fold them as it says now. */
	refold(): void {
		this.foldedFor = undefined;
		this.placeFolds();
		this.host.ui.requestRender();
	}

	/**
	 * The display settings may have changed: every row drawn, what streams included, follows them as they are now:
	 * whether thinking shows, whether images show and how wide, and how far code is indented. Every row stays where it
	 * is, also those the log does not hold, such as notices. Returns whether the rows drawn held other settings.
	 */
	applyDisplaySettings(): boolean {
		const settings = this.displaySettings();
		if (this.drawnWith === undefined || this.drawnWith === settings) return false;
		this.drawnWith = settings;
		const hidden = this.host.hideThinkingBlock();
		for (const component of this.assistants.values()) component.setHideThinkingBlock(hidden);
		this.streaming?.component.setHideThinkingBlock(hidden);
		for (const row of this.tools.values()) {
			row.setShowImages(this.host.showImages());
			row.setImageWidthCells(this.host.imageWidthCells());
		}
		for (const user of this.users.values()) {
			user.setShowImages(this.host.showImages());
			user.setImageWidthCells(this.host.imageWidthCells());
		}
		// The Markdown theme reads the indentation as it draws: what is drawn already has to draw again.
		this.container.invalidate();
		// While no turn folds, the rows do not hold the replies kept for the folds.
		for (const reply of this.replies.values()) reply.invalidate();
		// Image settings can replace the gallery a fold shows in place of a tool card.
		this.foldedFor = undefined;
		this.placeFolds();
		this.container.recutCommitPoint();
		this.host.ui.requestRender();
		return true;
	}

	/** The display settings a row holds from when it is drawn, as they are now. */
	private displaySettings(): string {
		const { host } = this;
		return `${host.hideThinkingBlock()}:${host.showImages()}:${host.imageWidthCells()}:${host.markdownTheme().codeBlockIndent}`;
	}

	/**
	 * Show what the store changed: rows for entries appended to the
	 * transcript, or the transcript afresh when it changed otherwise; then
	 * what streams, after `items`.
	 */
	sync(items: readonly LiveItem[] = []): void {
		const next = this.store.transcript();
		if (!extendsRendered(this.rendered, next)) {
			this.redraw();
			return;
		}
		for (const entry of next.slice(this.rendered.length)) {
			this.append(entry, true);
			this.rendered.push(entry);
		}
		this.showLive(items);
		this.placeActivity();
		this.placeFolds();
		this.host.ui.requestRender();
	}

	/**
	 * The store holds a snapshot of the log it showed: keep the rows of the
	 * entries the transcript still shows, presented as the snapshot presents
	 * them, and draw the rest; afresh when the transcript changed otherwise.
	 */
	refresh(): void {
		const next = this.store.transcript();
		if (!extendsRendered(this.rendered, next)) {
			this.redraw();
			return;
		}
		for (const entry of next.slice(0, this.rendered.length)) this.represent(entry);
		this.foldedFor = undefined;
		for (const entry of next.slice(this.rendered.length)) this.append(entry, false);
		this.rendered = [...next];
		this.showLive([]);
		this.placeActivity();
		this.placeFolds();
		this.host.ui.requestRender();
	}

	/** Separate activity from prose, skipping invisible rows, and hint only the newest expandable row. */
	private placeActivity(): void {
		let gap = false;
		let newest: ToolCallRow | PresentedMessageComponent | undefined;
		for (const row of this.container.children) {
			if (row instanceof ToolCallRow) {
				if (row.presentation?.hidden) continue;
				row.setActivityGap(gap);
				gap = false;
				if (row.expandable) newest = row;
			} else if (row instanceof PresentedMessageComponent && row.isDiagnostic) {
				if (row.setActivityGap(gap)) this.container.markDirty(row);
				gap = false;
				newest = row;
			} else if (row instanceof AssistantMessageComponent) {
				if (row.setActivityGap(gap)) this.container.markDirty(row);
				if (row.trailingBlock) gap = row.trailingBlock === "text";
			} else {
				gap = !(row instanceof Spacer);
			}
		}
		for (const row of this.tools.values()) row.setExpandHint(row === newest);
		for (const row of this.messages.values()) {
			if (row.isDiagnostic && row.setExpandHint(row === newest)) this.container.markDirty(row);
		}
	}

	/**
	 * Fold the finished turns in fullscreen's list, when the entries drawn, the run, or whether to fold changed. Turns of
	 * the run still going stay as they are; the newest summary says how to expand.
	 */
	private placeFolds(): void {
		const enabled = this.host.collapseFinishedTurns();
		const runStart = this.store.phase?.run?.startedAt;
		const foldFor = `${enabled}:${runStart}:${this.rendered.length}:${this.rendered.at(-1)?.id}`;
		if (foldFor === this.foldedFor) return;
		this.foldedFor = foldFor;
		if (!enabled) {
			this.container.setFolds([]);
			return;
		}
		const turns = turnsOf(this.rendered);
		const folding: Turn[] = [];
		// A turn a user message cut off folds as the turn after it does: both are of one run.
		let collapseNext = false;
		for (let index = turns.length - 1; index >= 0; index--) {
			const turn = turns[index]!;
			const running = runStart !== undefined && Date.parse(turn.end) >= runStart;
			const collapse: boolean =
				!running &&
				(turn.ending === "reply" || turn.ending === "ended" || (turn.ending === "continued" && collapseNext));
			collapseNext = collapse;
			if (collapse && (turn.toolCalls > 0 || turn.thinking)) folding.push(turn);
		}
		const folds: TranscriptFold[] = [];
		const summaries = new Map<string, TurnSummaryComponent>();
		for (const [index, turn] of folding.entries()) {
			const reply = turn.ending === "reply" ? turn.messages.at(-1) : undefined;
			const hidden: Component[] = [];
			const replaced = new Map<Component, Component>();
			for (const { entryId, message } of turn.messages) {
				const component = this.assistants.get(entryId);
				if (component !== undefined && entryId !== reply?.entryId) hidden.push(component);
				else if (component !== undefined && hasThinking(message)) {
					replaced.set(component, this.replyOf(component, message));
				}
				for (const block of message.content) {
					const row = block.type === "toolCall" ? this.tools.get(block.id) : undefined;
					if (row?.finalGallery) replaced.set(row, row.finalGallery);
					else if (row !== undefined) hidden.push(row);
				}
			}
			for (const entryId of turn.diagnostics) {
				const diagnostic = this.messages.get(entryId);
				if (diagnostic !== undefined) hidden.push(diagnostic);
			}
			const summary = this.summaryOf(turn, index === 0);
			summaries.set(turn.id, summary);
			folds.push({ summary, hidden, replaced });
		}
		// Summaries of turns that no longer fold, or say otherwise now, leave.
		this.summaries.clear();
		for (const [id, summary] of summaries) this.summaries.set(id, summary);
		this.container.setFolds(folds.reverse());
	}

	/** The summary row of a folded turn: the one shown before, unless it says otherwise now. */
	private summaryOf(turn: Turn, expandHint: boolean): TurnSummaryComponent {
		const durationMs = turnDuration(turn);
		const shown = this.summaries.get(turn.id);
		if (
			shown !== undefined &&
			shown.summary.durationMs === durationMs &&
			shown.summary.toolCalls === turn.toolCalls &&
			shown.summary.failedToolCalls === turn.failedToolCalls &&
			shown.summary.expandHint === expandHint
		) {
			return shown;
		}
		return new TurnSummaryComponent(
			{
				...(durationMs === undefined ? {} : { durationMs }),
				toolCalls: turn.toolCalls,
				failedToolCalls: turn.failedToolCalls,
				expandHint,
			},
			this.host.toggleTurns ? () => this.host.toggleTurns?.() : undefined,
		);
	}

	/** A folded turn's reply as the fold shows it: its text, without its thinking. */
	private replyOf(component: AssistantMessageComponent, message: AssistantMessage): AssistantMessageComponent {
		let reply = this.replies.get(component);
		if (reply === undefined) {
			reply = new AssistantMessageComponent(
				{ ...message, content: message.content.filter((block) => block.type === "text") },
				false,
				this.host.markdownTheme(),
			);
			this.replies.set(component, reply);
		}
		return reply;
	}

	/** Re-read the work of the tool calls in `toolCallIds`: it changed. */
	invalidateWork(toolCallIds: ReadonlySet<string>): void {
		for (const toolCallId of toolCallIds) this.tools.get(toolCallId)?.invalidate();
	}

	/** Release the rows' timers and coalescers; shell rows waiting for their entries leave. */
	dispose(): void {
		this.streaming?.coalescer.dispose();
		this.streaming = undefined;
		this.stoppedScripts = undefined;
		for (const row of this.shellRows) this.removeShell(row);
		this.shellRows = [];
		this.liveShell = undefined;
		this.committedShellCommand = undefined;
		for (const row of this.tools.values()) row.dispose();
		for (const user of this.users.values()) user.dispose();
		for (const message of this.messages.values()) message.dispose();
		this.tools.clear();
		this.users.clear();
		this.committed.clear();
		this.messages.clear();
		this.shownTools.clear();
		this.entries.clear();
		this.assistants.clear();
		this.replies.clear();
		this.summaries.clear();
		this.foldedFor = undefined;
		this.drawnWith = undefined;
		this.rendered = [];
		this.agentMode = "build";
		this.modeDivider = undefined;
	}

	/** Every transcript row names what it stands for, so drawing the same log afresh keeps fullscreen's scroll position. */
	private add(component: Component, options: TranscriptRowOptions): void {
		this.container.addChild(component, options);
	}

	/** Expandable components follow the TUI's tool expansion. */
	private addExpandable(
		component: Component & { setExpanded(expanded: boolean): void },
		options: TranscriptRowOptions,
	): void {
		component.setExpanded(this.host.toolsExpanded());
		this.add(component, options);
	}

	/** The key of the row that draws `part` of the entry `entryId` in this log. */
	private entryKey(entryId: string, part: string): string {
		return `${this.log}:entry:${entryId}:${part}`;
	}

	/** The key of the row that draws the tool call `toolCallId` in this log. */
	private toolKey(toolCallId: string): string {
		return `${this.log}:tool:${toolCallId}`;
	}

	private append(entry: ProjectedEntry, live: boolean): void {
		this.entries.set(entry.id, entry);
		switch (entry.type) {
			case "message":
				this.appendMessage(entry, live);
				return;
			case "custom_message":
				if (entry.payload?.display) {
					this.appendCustom(entry, {
						role: "custom",
						customType: entry.payload.customType,
						content: entry.payload.content,
						display: true,
						...(entry.payload.details === undefined ? {} : { details: entry.payload.details }),
						timestamp: new Date(entry.timestamp).getTime(),
					});
				}
				return;
			case "compaction":
				if (!entry.payload) return;
				this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				this.addExpandable(
					new CompactionSummaryMessageComponent(
						createCompactionSummaryMessage(entry.payload.summary, entry.payload.tokensBefore, entry.timestamp),
						this.host.markdownTheme(),
						readCompactionOutcome(entry.payload.fromHook ? undefined : entry.payload.details),
					),
					{ key: this.entryKey(entry.id, "summary") },
				);
				return;
			case "branch_summary":
				if (!entry.payload?.summary) return;
				this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				this.addExpandable(
					new BranchSummaryMessageComponent(
						createBranchSummaryMessage(entry.payload.summary, entry.payload.fromId, entry.timestamp),
						this.host.markdownTheme(),
					),
					{ key: this.entryKey(entry.id, "summary") },
				);
				return;
			case "planning_state_change": {
				const mode = entry.payload?.planning.mode;
				if (mode === undefined || mode === this.agentMode) return;
				this.agentMode = mode;
				const last = this.container.children.at(-1);
				if (this.modeDivider !== undefined && this.modeDivider === last) {
					this.modeDivider.setMode(mode);
					this.container.markDirty(this.modeDivider);
					return;
				}
				if (last !== undefined) this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				const divider = new AgentModeDividerComponent(mode);
				this.modeDivider = divider;
				this.add(divider, {
					key: this.entryKey(entry.id, "divider"),
					final: () => this.container.children.at(-1) !== divider,
				});
				return;
			}
			default:
				return;
		}
	}

	private appendMessage(entry: MessageEntry, live: boolean): void {
		const message = entry.payload?.message;
		if (!message) return;
		switch (message.role) {
			case "user": {
				const text = textOf(message.content);
				const images = imagesOf(message.content);
				if (!text && images.length === 0) return;
				if (this.container.children.length > 0) this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				const skillBlock = text ? parseSkillBlock(text) : null;
				const user = { prompt: true, key: this.entryKey(entry.id, "user") };
				const imageOptions = {
					images,
					showImages: this.host.showImages(),
					imageWidthCells: this.host.imageWidthCells(),
				};
				if (!skillBlock) {
					const component = new UserMessageComponent(text, this.host.markdownTheme(), imageOptions);
					this.users.set(entry.id, component);
					this.add(component, user);
					return;
				}
				this.addExpandable(new SkillInvocationMessageComponent(skillBlock, this.host.markdownTheme()), {
					key: this.entryKey(entry.id, "skill"),
				});
				if (skillBlock.userMessage || images.length > 0) {
					this.add(new Spacer(1), { key: this.entryKey(entry.id, "skill-gap") });
					const component = new UserMessageComponent(
						skillBlock.userMessage ?? "",
						this.host.markdownTheme(),
						imageOptions,
					);
					this.users.set(entry.id, component);
					this.add(component, user);
				}
				return;
			}
			case "assistant":
				this.appendAssistant(entry.id, message, live);
				return;
			case "toolResult": {
				const row = this.tools.get(message.toolCallId) ?? this.createRow(message.toolName, message.toolCallId);
				this.committed.add(message.toolCallId);
				this.shownTools.delete(message.toolCallId);
				row.update({
					...this.presentationOf(row, toolPresentation(entry.view)),
					state: "done",
					isError: message.isError,
					content: message.content,
					finalImages: entry.view?.finalImages,
					...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
				});
				return;
			}
			case "bashExecution":
				this.appendShell(entry.id, message, live);
				return;
			case "custom":
				if (message.display) this.appendCustom(entry, { ...message, display: true });
				return;
			default:
				return;
		}
	}

	/**
	 * An assistant message and its tool calls: the message that streamed
	 * becomes the committed one, with the rows of the calls it made. The calls
	 * of a message that was aborted or failed show why they never ran.
	 */
	private appendAssistant(entryId: string, message: AssistantMessage, live: boolean): void {
		const streaming = this.streaming;
		const aborted = message.stopReason === "aborted" || message.stopReason === "error";
		let shown = message;
		let reason = message.stopReason === "error" ? message.error?.message || "Error" : "Operation aborted";
		if (live && message.stopReason === "aborted") {
			const attempts = this.store.phase?.retry?.attempt ?? 0;
			if (attempts > 0) reason = `Aborted after ${attempts} retry attempt${attempts > 1 ? "s" : ""}`;
			shown = { ...message, error: createProviderError("aborted", reason) };
		}
		const key = this.entryKey(entryId, "assistant");
		if (live && streaming !== undefined) {
			this.streaming = undefined;
			this.dropStreamedCalls(streaming, message);
			streaming.coalescer.finish(shown);
			this.container.identify(streaming.component, key);
			this.assistants.set(entryId, streaming.component);
		} else {
			const component = new AssistantMessageComponent(
				shown,
				this.host.hideThinkingBlock(),
				this.host.markdownTheme(),
			);
			this.assistants.set(entryId, component);
			this.add(component, { key });
		}
		// Another reply follows the one before, also where the terminal did not see it stream.
		this.labelStoppedScripts("Not run");
		this.stoppedScripts =
			live && streaming !== undefined && message.stopReason === "error" && message.error?.kind === "stream_limit"
				? {
						toolCallIds: message.content.flatMap((block) =>
							block.type === "toolCall" && block.name === "run_code" ? [block.id] : [],
						),
						retryAttempt: streaming.retryAttempt,
					}
				: undefined;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const row = this.tools.get(block.id) ?? this.createRow(block.name, block.id);
			if (aborted && !this.committed.has(block.id)) {
				this.committed.add(block.id);
				row.update({
					presentation: {
						title: row.presentation?.title ?? block.name,
						// A script that ran and failed says so otherwise: its calls may have applied.
						...(block.name === "run_code" ? { activity: "Not run" } : {}),
						summary: [{ type: "text", key: "error", text: reason, token: "error" }],
					},
					state: "done",
					isError: true,
				});
			}
		}
	}

	/**
	 * Say on the scripts of a reply a stream limit stopped whether the reply is retried now. Such a reply is retried
	 * once at most, at once, so nothing else says it: other failures show their countdown. From when the retry's reply
	 * streams, or the conversation is idle, they only did not run. A transcript drawn afresh meanwhile says that too.
	 */
	private showStoppedScripts(): void {
		if (this.stoppedScripts === undefined) return;
		const { phase, live } = this.store;
		const waiting = phase?.busy === true && live.assistant === undefined;
		const retried = (phase?.retry?.attempt ?? 0) > this.stoppedScripts.retryAttempt;
		this.labelStoppedScripts(waiting && retried ? "Retrying once" : "Not run");
		if (!waiting) this.stoppedScripts = undefined;
	}

	private labelStoppedScripts(activity: "Retrying once" | "Not run"): void {
		for (const toolCallId of this.stoppedScripts?.toolCallIds ?? []) {
			const row = this.tools.get(toolCallId);
			if (row?.presentation === undefined || row.presentation.activity === activity) continue;
			row.update({ presentation: { ...row.presentation, activity }, state: "done", isError: true });
		}
	}

	/**
	 * A user shell command's entry: the row that showed the command while it
	 * ran stands for it, moved into the transcript when it waited below it;
	 * without one, a new row.
	 */
	private appendShell(entryId: string, message: ShellMessage, live: boolean): void {
		const index = live ? this.shellRows.findIndex((row) => row.command === message.command) : -1;
		const row = index === -1 ? undefined : this.shellRows[index];
		if (row !== undefined) {
			this.shellRows.splice(index, 1);
			if (this.liveShell === row) {
				this.liveShell = undefined;
				this.committedShellCommand = row.command;
			}
		}
		const component =
			row?.component ?? new BashExecutionComponent(message.command, this.host.ui, message.excludeFromContext);
		component.setOutput(message.output);
		component.setComplete(
			message.exitCode,
			message.cancelled,
			message.truncated ? ({ truncated: true } as TruncationResult) : undefined,
			message.fullOutputPath,
			message.durationMs,
		);
		const key = this.entryKey(entryId, "shell");
		if (row?.inTranscript === true) {
			this.container.identify(component, key);
			this.container.markDirty(component);
			return;
		}
		if (row !== undefined) this.host.pendingShellRows.removeChild(row.component);
		this.addExpandable(component, { key });
	}

	/**
	 * The shell command the live `bash` value shows: a row from when it
	 * starts, showing its output and how it ended. A value that leaves before
	 * the command's entry commits (the command failed to run or record) takes
	 * its row along. A value that stays after the entry committed shows
	 * nothing more: the entry's row shows the command.
	 */
	private showShell(): void {
		const value = this.store.live.values.get("bash");
		const shell = value?.kind === "bash" ? value : undefined;
		const row = this.liveShell;
		if (shell === undefined) {
			this.committedShellCommand = undefined;
			if (row !== undefined) {
				this.shellRows = this.shellRows.filter((candidate) => candidate !== row);
				this.removeShell(row);
				this.liveShell = undefined;
			}
			return;
		}
		if (row !== undefined && row.value === shell) return;
		if (row === undefined && shellEnded(shell) && shell.command === this.committedShellCommand) return;
		this.committedShellCommand = undefined;
		// Another command replaced the one the value showed, which waits for its entry where it shows.
		const current =
			row === undefined || row.command !== shell.command || (shellEnded(row.value) && !shellEnded(shell))
				? this.createShell(shell)
				: row;
		current.value = shell;
		current.component.setOutput(shell.output.lines.join("\n"));
		if (shellEnded(shell)) {
			current.component.setComplete(
				shell.exitCode,
				shell.cancelled === true,
				shell.truncated === true ? ({ truncated: true } as TruncationResult) : undefined,
				undefined,
				shell.durationMs,
			);
		}
		this.container.markDirty(current.component);
	}

	private createShell(value: ShellValue): ShellRow {
		const component = new BashExecutionComponent(value.command, this.host.ui, value.excludeFromContext === true);
		component.setExpanded(this.host.toolsExpanded());
		// While a turn holds the conversation, the command's entry commits after the turn's.
		const inTranscript = this.store.phase?.operation !== "turn";
		// A running command has no entry to stand for yet: its row is new to the list until `appendShell` identifies it.
		// An ended one waits for its entry, which draws it again, and only then is final. While a turn holds the
		// conversation, the entry commits after the turn's: the row is final as it ended, and commits whole.
		if (inTranscript) {
			this.container.addChild(component, {
				final: () =>
					!component.running &&
					(this.store.phase?.operation === "turn" || !this.shellRows.some((row) => row.component === component)),
			});
		} else this.host.pendingShellRows.addChild(component);
		const row: ShellRow = { command: value.command, component, inTranscript, value };
		this.shellRows.push(row);
		this.liveShell = row;
		return row;
	}

	private removeShell(row: ShellRow): void {
		row.component.setComplete(undefined, false);
		if (row.inTranscript) this.container.removeChild(row.component);
		else this.host.pendingShellRows.removeChild(row.component);
	}

	/** A row's presentation: `presentation`, else the one it shows, else none (its tool's name). */
	private presentationOf(
		row: ToolCallRow,
		presentation: ToolPresentation | undefined,
	): { presentation?: ToolPresentation } {
		const shown = presentation ?? row.presentation;
		return shown === undefined ? {} : { presentation: shown };
	}

	private appendCustom(entry: ProjectedEntry, message: CustomMessage<JsonValue>): void {
		const component = new PresentedMessageComponent(
			message,
			() => {
				const current = this.entries.get(entry.id);
				return current?.type === "message" || current?.type === "custom_message"
					? messagePresentation(current.view)
					: undefined;
			},
			this.host.markdownTheme(),
		);
		this.messages.set(entry.id, component);
		this.addExpandable(component, { key: this.entryKey(entry.id, "message") });
		if (message.customType === WORK_NOTICE_CUSTOM_TYPE) this.host.workNoticeShown();
	}

	/** Present a drawn entry as its newer projection does. */
	private represent(entry: ProjectedEntry): void {
		this.entries.set(entry.id, entry);
		const message = this.messages.get(entry.id);
		if (message) {
			message.refreshPresentation();
			this.container.markDirty(message);
		}
		if (entry.type !== "message") return;
		const result = entry.payload?.message;
		if (result?.role !== "toolResult") return;
		const row = this.tools.get(result.toolCallId);
		const presentation = toolPresentation(entry.view);
		if (!row || presentation === undefined) return;
		row.update({
			presentation,
			state: "done",
			isError: result.isError,
			content: result.content,
			finalImages: entry.view?.finalImages,
			...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
		});
	}

	private createRow(toolName: string, toolCallId: string): ToolCallRow {
		const row = new ToolCallRow(toolName, this.host.ui, {
			showImages: this.host.showImages(),
			imageWidthCells: this.host.imageWidthCells(),
			work: () => this.host.toolCallWork(toolCallId),
			onChange: () => this.container.markDirty(row),
			onToggleExpand: () => {
				row.setExpanded(!row.isExpanded);
				this.host.ui.requestRender();
			},
		});
		this.tools.set(toolCallId, row);
		this.addExpandable(row, {
			key: this.toolKey(toolCallId),
			final: () => row.settled && this.stoppedScripts?.toolCallIds.includes(toolCallId) !== true,
		});
		return row;
	}

	/** What streams: the assistant message the live lane builds, with its calls, the calls that run, and the shell command that runs. */
	private showLive(items: readonly LiveItem[]): void {
		this.showShell();
		this.showStoppedScripts();
		const live = this.store.live;
		const assistant = live.assistant;
		let streaming = this.streaming;
		if (streaming !== undefined && streaming.timestamp !== assistant?.message.timestamp) {
			// The message stopped streaming without its entry, or another one started: its rows leave with it.
			this.dropStreaming(streaming);
			streaming = undefined;
		}
		if (assistant !== undefined) {
			if (streaming === undefined) {
				const component = new AssistantMessageComponent(
					undefined,
					this.host.hideThinkingBlock(),
					this.host.markdownTheme(),
				);
				// The message streams under its timestamp's key until its entry commits: drawn afresh, it keeps its row.
				this.add(component, {
					key: `${this.log}:stream:${assistant.message.timestamp}`,
					final: () => this.streaming?.component !== component,
					settled: (width) => component.settledLines(width),
				});
				const coalescer = new StreamingRenderCoalescer<DeepReadonly<AssistantMessage>>((message) => {
					component.updateContent(message);
					this.container.markDirty(component);
					this.host.ui.requestRender();
				});
				streaming = {
					component,
					coalescer,
					timestamp: assistant.message.timestamp,
					calls: [],
					retryAttempt: this.store.phase?.retry?.attempt ?? 0,
				};
				this.streaming = streaming;
				coalescer.commitNow(assistant.message);
			} else if (items.some(isStreamBoundary)) {
				streaming.coalescer.commitNow(assistant.message);
			} else {
				streaming.coalescer.update(assistant.message);
			}
			this.dropStreamedCalls(streaming, assistant.message);
			for (const block of assistant.message.content) {
				if (block.type !== "toolCall") continue;
				let row = this.tools.get(block.id);
				if (row === undefined) {
					row = this.createRow(block.name, block.id);
					streaming.calls.push(block.id);
				}
				// A call that does not run yet looks as its arguments stand.
				const presentation = assistant.presentations.get(block.id);
				if (presentation !== undefined && row.state === "pending" && row.presentation !== presentation) {
					row.update({ presentation, state: "pending" });
				}
			}
		}
		for (const [toolCallId, tool] of live.tools) {
			if (this.committed.has(toolCallId) || this.shownTools.get(toolCallId) === tool) continue;
			this.shownTools.set(toolCallId, tool);
			const row = this.tools.get(toolCallId) ?? this.createRow(tool.toolName, toolCallId);
			row.update({
				...this.presentationOf(row, tool.presentation),
				state: tool.ended ? "done" : "running",
				...(tool.isError === undefined ? {} : { isError: tool.isError }),
				...(tool.startedAt === undefined ? {} : { startedAt: tool.startedAt }),
				...(tool.endedAt === undefined ? {} : { endedAt: tool.endedAt }),
			});
		}
	}

	private dropStreaming(streaming: Streaming): void {
		if (this.streaming === streaming) this.streaming = undefined;
		streaming.coalescer.dispose();
		this.container.removeChild(streaming.component);
		this.dropStreamedCalls(streaming);
	}

	/**
	 * Remove the rows of the calls `streaming` made that `message` does not hold: every one without a message, and
	 * else the row of a call that has another id now, since a provider can send a call's id after the call started.
	 */
	private dropStreamedCalls(streaming: Streaming, message?: DeepReadonly<AssistantMessage>): void {
		for (const toolCallId of streaming.calls) {
			if (message?.content.some((block) => block.type === "toolCall" && block.id === toolCallId)) continue;
			const row = this.tools.get(toolCallId);
			if (!row || this.committed.has(toolCallId)) continue;
			row.dispose();
			this.container.removeChild(row);
			this.tools.delete(toolCallId);
		}
	}
}
