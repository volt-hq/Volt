/**
 * The TUI's transcript (architecture rewrite §10): the store's transcript as
 * rows in the transcript's row model (user and assistant messages, tool calls, user shell
 * commands, custom messages, summaries, and a divider where a planning change
 * switches between Build and Plan mode), then what streams: the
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
 * the command's `bashExecution` entry once that commits.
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
import type { TruncationResult } from "../../../core/tools/truncate.ts";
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
import { UserMessageComponent } from "../components/user-message.ts";
import type { ToolCardWork } from "../ui-node/tool-card.ts";
import type { TranscriptRowOptions, TranscriptRows } from "./transcript-rows.ts";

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
}

interface Streaming {
	readonly component: AssistantMessageComponent;
	readonly coalescer: StreamingRenderCoalescer<DeepReadonly<AssistantMessage>>;
	/** When the streaming message started: another start is another message. */
	readonly timestamp: number;
	/** The tool calls the message made so far, whose rows leave with it unless it commits. */
	readonly calls: string[];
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

/** Whether a shell command's live value says how it ended. */
function shellEnded(value: ShellValue): boolean {
	return value.exitCode !== undefined || value.cancelled === true;
}

function textOf(content: string | readonly (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("");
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
	/** Shell commands shown before their entries commit, oldest first. */
	private shellRows: ShellRow[] = [];
	/** The row of the shell command the live `bash` value shows. */
	private liveShell: ShellRow | undefined;
	/** The command whose entry committed while the live `bash` value still showed it: its row stands for the entry. */
	private committedShellCommand: string | undefined;
	/** The agent mode as of the entries drawn; a conversation starts in Build mode. */
	private agentMode: AgentMode = "build";
	/** Which log the rows' keys name entries of: each other log drawn takes the next. */
	private log = 0;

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
		const transcript = this.store.transcript();
		for (const entry of transcript) this.append(entry, false);
		this.rendered = [...transcript];
		this.showLive([]);
		this.placeExpandHint();
		this.host.ui.requestRender();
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
		this.placeExpandHint();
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
		for (const entry of next.slice(this.rendered.length)) this.append(entry, false);
		this.rendered = [...next];
		this.showLive([]);
		this.placeExpandHint();
		this.host.ui.requestRender();
	}

	/** Only the newest call that expanding shows more of says how to expand: the hint under every call is noise. */
	private placeExpandHint(): void {
		let newest: ToolCallRow | undefined;
		for (const row of this.tools.values()) if (row.expandable) newest = row;
		for (const row of this.tools.values()) row.setExpandHint(row === newest);
	}

	/** Re-read the work of the tool calls in `toolCallIds`: it changed. */
	invalidateWork(toolCallIds: ReadonlySet<string>): void {
		for (const toolCallId of toolCallIds) this.tools.get(toolCallId)?.invalidate();
	}

	/** Apply `change` to every tool call row. */
	forEachToolRow(change: (row: ToolCallRow) => void): void {
		for (const row of this.tools.values()) change(row);
	}

	/** Release the rows' timers and coalescers; shell rows waiting for their entries leave. */
	dispose(): void {
		this.streaming?.coalescer.dispose();
		this.streaming = undefined;
		for (const row of this.shellRows) this.removeShell(row);
		this.shellRows = [];
		this.liveShell = undefined;
		this.committedShellCommand = undefined;
		for (const row of this.tools.values()) row.dispose();
		for (const message of this.messages.values()) message.dispose();
		this.tools.clear();
		this.committed.clear();
		this.messages.clear();
		this.shownTools.clear();
		this.entries.clear();
		this.rendered = [];
		this.agentMode = "build";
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
				if (this.container.children.length > 0) this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				this.add(new AgentModeDividerComponent(mode), { key: this.entryKey(entry.id, "divider") });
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
				if (!text) return;
				if (this.container.children.length > 0) this.add(new Spacer(1), { key: this.entryKey(entry.id, "gap") });
				const skillBlock = parseSkillBlock(text);
				const user = { prompt: true, key: this.entryKey(entry.id, "user") };
				if (!skillBlock) {
					this.add(new UserMessageComponent(text, this.host.markdownTheme()), user);
					return;
				}
				this.addExpandable(new SkillInvocationMessageComponent(skillBlock, this.host.markdownTheme()), {
					key: this.entryKey(entry.id, "skill"),
				});
				if (skillBlock.userMessage) {
					this.add(new Spacer(1), { key: this.entryKey(entry.id, "skill-gap") });
					this.add(new UserMessageComponent(skillBlock.userMessage, this.host.markdownTheme()), user);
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
			streaming.coalescer.finish(shown);
			this.container.identify(streaming.component, key);
		} else {
			this.add(new AssistantMessageComponent(shown, this.host.hideThinkingBlock(), this.host.markdownTheme()), {
				key,
			});
		}
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const row = this.tools.get(block.id) ?? this.createRow(block.name, block.id);
			if (aborted && !this.committed.has(block.id)) {
				this.committed.add(block.id);
				row.update({
					presentation: {
						title: row.presentation?.title ?? block.name,
						summary: [{ type: "text", key: "error", text: reason, token: "error" }],
					},
					state: "done",
					isError: true,
				});
			}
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
		if (inTranscript) this.container.addChild(component, { final: () => !component.running });
		else this.host.pendingShellRows.addChild(component);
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
			...(result.durationMs === undefined ? {} : { durationMs: result.durationMs }),
		});
	}

	private createRow(toolName: string, toolCallId: string): ToolCallRow {
		const row = new ToolCallRow(toolName, this.host.ui, {
			showImages: this.host.showImages(),
			imageWidthCells: this.host.imageWidthCells(),
			work: () => this.host.toolCallWork(toolCallId),
			onChange: () => this.container.markDirty(row),
		});
		this.tools.set(toolCallId, row);
		this.addExpandable(row, { key: this.toolKey(toolCallId), final: () => row.settled });
		return row;
	}

	/** What streams: the assistant message the live lane builds, with its calls, the calls that run, and the shell command that runs. */
	private showLive(items: readonly LiveItem[]): void {
		this.showShell();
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
				});
				const coalescer = new StreamingRenderCoalescer<DeepReadonly<AssistantMessage>>((message) => {
					component.updateContent(message);
					this.container.markDirty(component);
					this.host.ui.requestRender();
				});
				streaming = { component, coalescer, timestamp: assistant.message.timestamp, calls: [] };
				this.streaming = streaming;
				coalescer.commitNow(assistant.message);
			} else if (items.some(isStreamBoundary)) {
				streaming.coalescer.commitNow(assistant.message);
			} else {
				streaming.coalescer.update(assistant.message);
			}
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
		for (const toolCallId of streaming.calls) {
			const row = this.tools.get(toolCallId);
			if (!row || this.committed.has(toolCallId)) continue;
			row.dispose();
			this.container.removeChild(row);
			this.tools.delete(toolCallId);
		}
	}
}
