/**
 * What fullscreen shows of one work tab in place of the transcript: a heading
 * over a list that follows its end. A subagent's tab shows its conversation,
 * one row per message together with the results of its tool calls; a tab of
 * any other kind shows the work's newest output in one row. A row draws once
 * per width and is drawn again only when its content changes, so a redraw for
 * a spinner costs the rows in view and no message.
 *
 * A message's row is known by its position, so the message that streams keeps
 * its row when its entry commits. While a tab is left its view keeps its rows
 * and scroll position, but observes nothing: showing it opens the conversation
 * again, and the old rows stay until the new snapshot is there.
 *
 * The bar that takes the editor's place under a tab is {@link WorkTabBar}.
 */

import {
	type Component,
	createRenderFrame,
	type Focusable,
	getKeybindings,
	type InlineButton,
	isKeyRepeat,
	type Keybinding,
	type RenderFrame,
	type ScrollViewScrollbar,
	truncateToWidth,
	type VirtualList,
	type VirtualListRow,
	VStack,
	visibleWidth,
	withInlineButtons,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { TranscriptList } from "../client/transcript-rows.ts";
import { primaryKeyText } from "./keybinding-hints.ts";
import {
	conversationLines,
	isRecord,
	progressText,
	styledWorkState,
	type WorkConversation,
	type WorkItemView,
	type WorkOutputTail,
	type WorkSource,
	workDisplayText,
	workOutputNotice,
	workTitle,
} from "./work-inspector.ts";
import { workNoun } from "./work-tab-strip.ts";

/** The work a tab reads: its items, the conversations they open, and their newest output. */
export type WorkTabSource = Pick<WorkSource, "items" | "subscribe" | "open" | "newestOutputTail">;

export interface WorkTabViewOptions {
	readonly source: WorkTabSource;
	readonly workId: string;
	/** The work as its pill shows it. */
	readonly pill: () => WorkItemView | undefined;
	readonly scrollbar: ScrollViewScrollbar;
	readonly requestRender: () => void;
}

/** A row that draws its content once per width, until the content or the theme changes. */
class WorkTabRow implements Component {
	private content: readonly unknown[] | undefined;
	private draw: (width: number) => string[] = () => [];
	private drawn: { readonly width: number; readonly frame: RenderFrame } | undefined;

	/** Show `content` as `draw` draws it; false when the row shows it already. */
	show(content: readonly unknown[], draw: (width: number) => string[]): boolean {
		const held = this.content;
		if (held?.length === content.length && content.every((part, index) => part === held[index])) return false;
		this.content = content;
		this.draw = draw;
		this.drawn = undefined;
		return true;
	}

	invalidate(): void {
		this.drawn = undefined;
	}

	render(width: number): RenderFrame {
		if (this.drawn?.width !== width) this.drawn = { width, frame: createRenderFrame(this.draw(width)) };
		return this.drawn.frame;
	}
}

/** `text` below a blank line, in `color`. */
function textLines(text: string, color: "toolOutput" | "muted" | "warning", width: number): string[] {
	return ["", ...text.split("\n").flatMap((line) => wrapTextWithAnsi(theme.fg(color, line), width))];
}

/** One visited work tab; it observes its work only between {@link show} and {@link hide}. */
export class WorkTabView extends VStack {
	readonly workId: string;
	readonly list: VirtualList;
	private readonly options: WorkTabViewOptions;
	/** The tab shows a conversation, not output. */
	private readonly conversational: boolean;
	private rows = new Map<string, WorkTabRow>();
	/** What the rows show may have changed since the last layout. */
	private stale = true;
	private unsubscribeSource: (() => void) | undefined;
	/** The opening under way: one that ends after the tab was left, or opened again, is not this one. */
	private opening: object | undefined;
	private conversation: { readonly view: WorkConversation; readonly unsubscribe: () => void } | undefined;
	/** The messages of the conversation held last. */
	private messages: readonly unknown[] = [];
	/** Why the conversation could not be opened. */
	private failure: string | undefined;
	/** The work's `updatedOrdinal` when its conversation was last opened. */
	private openedOrdinal: number | undefined;
	/** The tail shared by the output row and the notice in the heading. */
	private displayedOutput: WorkOutputTail | undefined;

	constructor(options: WorkTabViewOptions) {
		super();
		this.options = options;
		this.workId = options.workId;
		this.conversational = this.item()?.item.kind === "subagent";
		this.list = new TranscriptList(() => this.syncRows(), {
			follow: "end",
			primary: true,
			scrollbar: options.scrollbar,
			scrollbarStyle: (text) => theme.bg("scrollbarThumb", text),
		});
		this.addChild({ render: (width) => this.renderHeading(width), invalidate: () => undefined }, { shrink: 0 });
		this.addChild(this.list, { basis: 0, grow: 1, shrink: 1, minSize: 0 });
	}

	/** The tab shows from now on. */
	show(): void {
		if (this.unsubscribeSource) return;
		// The theme may have changed while nothing here was mounted.
		this.invalidate();
		this.unsubscribeSource = this.options.source.subscribe(() => this.workChanged());
		if (this.conversational) this.open();
		this.changed();
	}

	/** The tab was left: its observation ends, its rows and scroll position stay. */
	hide(): void {
		this.unsubscribeSource?.();
		this.unsubscribeSource = undefined;
		this.opening = undefined;
		this.releaseConversation();
	}

	dispose(): void {
		this.hide();
		this.list.dispose();
	}

	/** Hold the lines in view while the list follows its end; else follow it again. */
	toggleFollow(): void {
		if (this.list.isFollowingEnd) this.list.scrollTo(this.list.scrollTop, { disableFollow: true });
		else this.list.scrollToEnd();
	}

	/** The client is connected again after a loss, which ended what it observed: open the conversation again. */
	reconnected(): void {
		if (this.unsubscribeSource && this.conversational && !this.conversation?.view.live) this.open();
	}

	private item(): WorkItemView | undefined {
		return this.options.source.items().find((view) => view.item.workId === this.workId);
	}

	private workChanged(): void {
		if (!this.unsubscribeSource) return;
		const view = this.item();
		// Suspended work shows from its closed log. Resumed, it is live before its conversation is open again; the
		// record that it runs comes after, so an opening older than the newest record may have read the closed log.
		if (
			view &&
			view.item.outcome === undefined &&
			!view.suspended &&
			view.item.updatedOrdinal !== this.openedOrdinal
		) {
			this.reconnected();
		}
		if (!this.conversational) this.changed();
	}

	private changed(): void {
		this.stale = true;
		this.options.requestRender();
	}

	private open(): void {
		const opening = {};
		this.opening = opening;
		this.openedOrdinal = this.item()?.item.updatedOrdinal;
		this.failure = undefined;
		void this.options.source.open(this.workId).then(
			(opened) => {
				if (this.opening !== opening) {
					if (opened.kind === "view") opened.conversation.dispose();
					return;
				}
				this.opening = undefined;
				if (opened.kind !== "view") return;
				this.releaseConversation();
				const view = opened.conversation;
				this.conversation = { view, unsubscribe: view.subscribe(() => this.changed()) };
				this.changed();
			},
			(error: unknown) => {
				if (this.opening !== opening) return;
				this.opening = undefined;
				this.failure = error instanceof Error ? error.message : String(error);
				this.changed();
			},
		);
	}

	private releaseConversation(): void {
		this.conversation?.unsubscribe();
		this.conversation?.view.dispose();
		this.conversation = undefined;
	}

	/** Give the list what changed since its last layout. */
	private syncRows(): void {
		// The newest output is a window that slides over the text: scrolled up, the lines in view stay what they are.
		if (!this.stale || (!this.list.isFollowingEnd && this.rows.has("output"))) return;
		const view = this.item();
		if (!view) return;
		this.stale = false;
		const held = this.rows;
		this.rows = new Map();
		const rows: VirtualListRow[] = [];
		const add = (key: string, content: readonly unknown[], draw: (width: number) => string[], prompt = false) => {
			const row = held.get(key) ?? new WorkTabRow();
			this.rows.set(key, row);
			if (row.show(content, draw)) this.list.markDirty(key);
			rows.push({ key, component: row, prompt });
		};
		const addNotice = (text: string, color: "muted" | "warning") =>
			add("notice", [text, color], (width) => textLines(text, color, width));

		if (this.conversational) {
			this.messages = this.conversation?.view.messages() ?? this.messages;
			this.addMessages(this.messages, add);
			if (this.failure !== undefined) addNotice(workDisplayText(this.failure), "warning");
			else if (rows.length === 0) {
				addNotice(this.conversation ? "No messages yet." : "Opening the conversation…", "muted");
			}
		} else {
			this.displayedOutput = this.options.source.newestOutputTail(this.workId);
			const output = workDisplayText(this.displayedOutput?.text ?? "").trimEnd();
			if (output) add("output", [output], (width) => textLines(output, "toolOutput", width));
			else {
				const lines: string[] = [];
				if (!workOutputNotice(this.displayedOutput)) {
					lines.push(view.item.outcome === undefined ? "No output yet." : "No output was produced.");
				}
				const progress = progressText(view);
				if (progress) lines.push(progress);
				if (lines.length > 0) addNotice(lines.join("\n"), "muted");
			}
		}
		this.list.setRows(rows);
	}

	private addMessages(
		messages: readonly unknown[],
		add: (key: string, content: readonly unknown[], draw: (width: number) => string[], prompt: boolean) => void,
	): void {
		const results = new Map<unknown, unknown>();
		for (const message of messages) {
			if (isRecord(message) && message.role === "toolResult") results.set(message.toolCallId, message);
		}
		for (const [index, message] of messages.entries()) {
			if (!isRecord(message) || message.role === "toolResult") continue;
			const blocks = message.role === "assistant" && Array.isArray(message.content) ? message.content : [];
			const content = [
				message,
				...blocks.flatMap((block) => {
					const result = isRecord(block) && block.type === "toolCall" ? results.get(block.id) : undefined;
					return result === undefined ? [] : [result];
				}),
			];
			add(`message-${index}`, content, (width) => conversationLines(content, width), message.role === "user");
		}
	}

	/** The title, its state, and whether the list follows its end; the title is cut first. */
	private renderHeading(width: number): RenderFrame {
		const view = this.options.pill();
		if (!view) return createRenderFrame([""]);
		// The heading can draw before the list lays out, including on the first frame after resuming.
		if (!this.conversational) this.syncRows();
		const notice = workOutputNotice(this.displayedOutput);
		const separator = theme.fg("dim", " · ");
		const state = [
			styledWorkState(view),
			theme.fg("dim", "read-only"),
			theme.fg("dim", this.list.isFollowingEnd ? "Following latest" : "Scroll paused"),
			...(notice ? [theme.fg("dim", notice)] : []),
		].join(separator);
		const room = width - visibleWidth(state) - visibleWidth(separator);
		const title = theme.bold(theme.fg("accent", truncateToWidth(workTitle(view.item), Math.max(0, room), "…")));
		return createRenderFrame([truncateToWidth(room > 0 ? `${title}${separator}${state}` : state, width)]);
	}
}

export interface WorkTabBarOptions {
	/** The work of the tab that shows, as its pill shows it. */
	readonly pill: () => WorkItemView | undefined;
	/** Whether the tab follows its latest text. */
	readonly following: () => boolean;
	/** The id of the work a cancel in the tab cancels; undefined while there is none to cancel. */
	readonly cancelId: () => string | undefined;
	readonly onClose: () => void;
	/** The cancel of `workId` was confirmed. */
	readonly onCancel: (workId: string) => void;
	readonly onDetail: () => void;
	readonly onToggleFollow: () => void;
	readonly onNextTab?: () => void;
}

/**
 * The dim bar in the editor's place while a tab shows. It takes the keyboard: its keys act on the tab, cancel goes
 * back, and the rest is ignored. The key that cancels the work asks in the bar first: the next key answers and does
 * nothing else, and only confirm cancels.
 */
export class WorkTabBar implements Component, Focusable {
	focused = false;
	private readonly options: WorkTabBarOptions;
	/** The id of the work whose cancel the bar asks to confirm. */
	private asked: string | undefined;

	constructor(options: WorkTabBarOptions) {
		this.options = options;
	}

	invalidate(): void {}

	/** Another tab shows: the question was about the one before. */
	reset(): void {
		this.asked = undefined;
	}

	/** The work the bar asks about, while that is still what a cancel cancels. */
	private question(): string | undefined {
		if (this.asked !== this.options.cancelId()) this.asked = undefined;
		return this.asked;
	}

	handleInput(data: string): void {
		// A key held down acts once, also when its press closed what showed above the bar.
		if (isKeyRepeat(data)) return;
		const keys = getKeybindings();
		const asked = this.question();
		if (asked !== undefined) {
			// Any other key keeps the work: text typed here by mistake often ends in the key that confirms.
			this.asked = undefined;
			if (keys.matches(data, "tui.select.confirm")) this.options.onCancel(asked);
		} else if (keys.matches(data, "tui.select.cancel")) this.options.onClose();
		else if (keys.matches(data, "app.work.tab.cancel")) this.asked = this.options.cancelId();
		else if (keys.matches(data, "app.work.tab.detail")) this.options.onDetail();
		else if (keys.matches(data, "app.work.tab.follow")) this.options.onToggleFollow();
	}

	render(width: number): RenderFrame {
		const maxWidth = Math.max(1, width);
		type BarPart = { text: string; onPress?: () => void };
		const separator = " · ";
		const hint = (keybinding: Keybinding, description: string, onPress?: () => void): BarPart[] => {
			const key = primaryKeyText(keybinding, { capitalize: true }).replace(/^Escape$/, "Esc");
			return key ? [{ text: `${key} ${description}`, ...(onPress ? { onPress } : {}) }] : [];
		};
		const lineOf = (parts: readonly BarPart[]): string => parts.map((part) => part.text).join(separator);
		const buildButtons = (parts: readonly BarPart[], prefixWidth: number): InlineButton[] => {
			const buttons: InlineButton[] = [];
			let x = prefixWidth;
			for (const [index, part] of parts.entries()) {
				if (index > 0) x += separator.length;
				if (x >= maxWidth) break;
				const partWidth = visibleWidth(part.text);
				const spanWidth = Math.min(partWidth, maxWidth - x);
				if (part.onPress && spanWidth > 0) {
					buttons.push({ x, y: 0, width: spanWidth, onPress: part.onPress });
				}
				x += partWidth;
			}
			return buttons;
		};
		const asked = this.question();
		if (asked !== undefined) {
			const answers: BarPart[] = [
				...hint("tui.select.confirm", "confirm", () => {
					const id = this.question();
					if (id === undefined) return;
					this.asked = undefined;
					this.options.onCancel(id);
				}),
				...hint("tui.select.cancel", "keep", () => {
					this.asked = undefined;
				}),
			];
			const prefix = "Cancel this work? ";
			const question = `${prefix}${lineOf(answers)}`;
			const frame = createRenderFrame([truncateToWidth(theme.fg("warning", question), maxWidth)]);
			const buttons = buildButtons(answers, prefix.length);
			return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
		}
		const cancelId = this.options.cancelId();
		const back = hint("tui.select.cancel", "back to Main", () => this.options.onClose());
		const parts: BarPart[] = [
			{ text: `Viewing ${workNoun(this.options.pill()?.item.kind ?? "")} (read-only)` },
			...back,
			...(cancelId === undefined
				? []
				: hint("app.work.tab.cancel", "cancel", () => {
						const current = this.options.cancelId();
						if (current !== undefined) this.asked = current;
					})),
			...hint("app.work.tab.detail", "detail", () => this.options.onDetail()),
			...hint("app.work.tab.follow", this.options.following() ? "pause" : "follow", () =>
				this.options.onToggleFollow(),
			),
			...hint("app.work.tab.next", "next tab", this.options.onNextTab),
		];
		// The hints give way from the right, then what the tab shows; the way back stays.
		while (parts.length > 1 + back.length && visibleWidth(lineOf(parts)) > maxWidth) parts.pop();
		if (back.length > 0 && visibleWidth(lineOf(parts)) > maxWidth) parts.shift();
		const frame = createRenderFrame([truncateToWidth(theme.fg("dim", lineOf(parts)), maxWidth)]);
		const buttons = buildButtons(parts, 0);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}
