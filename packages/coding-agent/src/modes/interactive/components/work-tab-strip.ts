/**
 * The work tabs: one row with `Main` and a pill for each open subagent, job
 * and other work item of the conversation, oldest first, so that pills keep
 * their place. A call that runs several subagents has a pill for each one
 * still open, and none for the job that runs them; a background subagent
 * shows under its job's title (`semanticWorkGroups`). The active tab's item
 * keeps its pill after it ended, until another tab is active. So does a
 * subagent the strip saw open that completed or failed behind another tab: its
 * pill says how it ended and stays until its tab was shown, it is dismissed, or
 * the tool call that waits for it returned. Nothing shows while no work is open
 * or unread and `Main` is active.
 *
 * A row too long for the terminal gives way in steps: the titles are cut to
 * one width, no less than {@link MIN_TITLE_WIDTH} cells; then the last
 * inactive pills go into a `+N` badge; then the active pill's own text is cut.
 *
 * Clicks arrive in fullscreen mode, and only when the strip has a layout box
 * of its own: as an entry of a `VStack`, not as a child of a `Container`.
 */

import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import {
	type Component,
	createRenderFrame,
	LOADER_FRAMES,
	LOADER_INTERVAL_MS,
	type MouseEvent,
	onAnimationTick,
	type RenderFrame,
	sliceByColumn,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { isReducedMotion } from "./art/braille-canvas.ts";
import {
	semanticWorkGroups,
	styledWorkGlyph,
	type WorkItemView,
	type WorkSource,
	workStateLabel,
	workTiming,
	workTitle,
} from "./work-inspector.ts";

/** The id of the `Main` tab; every other tab's is the id of its work. */
export const MAIN_WORK_TAB = "main";

/** The fewest cells a title is cut to while an inactive pill can still go into the badge. */
const MIN_TITLE_WIDTH = 12;

/** Ends the pill of an unread subagent; a click from here to the bracket dismisses the pill. */
const DISMISS_MARK = "×";

const KIND_NOUNS: Record<string, string> = {
	subagent: "subagent",
	job: "job",
	review: "review",
	host_action: "action",
};

/** What a tab of work of `kind` shows, as one word. */
export function workNoun(kind: string): string {
	return KIND_NOUNS[kind] ?? "work";
}

export interface WorkTabStripOptions {
	/** The work of the conversation, read at each render: the owner renders when it changes. */
	readonly source: () => WorkSource | undefined;
	/**
	 * The active tab: {@link MAIN_WORK_TAB} or a work id. The owner decides it, and must set it back to `main` when the
	 * conversation changes: the strip keeps the active pill also when the source no longer has its work.
	 */
	readonly activeTab: () => string;
	/** Whether the tool call that started `item` waited for its end, and returned. */
	readonly callReturned: (item: ClientWorkItem) => boolean;
	readonly requestRender: () => void;
	/** `Main` or a pill was clicked, the active one included. */
	readonly onSelect: (tabId: string) => void;
	/** An ended subagent's pill was dismissed, and is gone. */
	readonly onDismiss: () => void;
	/** The `+N` badge was clicked. */
	readonly onOpenInspector: () => void;
}

/** A work item that has a pill. */
interface WorkPill {
	readonly view: WorkItemView;
	readonly active: boolean;
	/** The pill stays only because nobody read how its work ended. */
	readonly unread: boolean;
	/** When the first work of its call started, as an ordinal. */
	readonly callStart: number;
}

/** What is drawn between a pair of brackets. */
interface Tab {
	readonly active: boolean;
	/** The state of the tab's work, styled: one or two cells. */
	readonly glyph?: string;
	readonly text: string;
	/** How long the work runs or ran; for an ended subagent how it ended, and the mark that dismisses its pill. */
	readonly time?: string;
	readonly running?: boolean;
	/** The work waits for the user's approval. */
	readonly waiting?: boolean;
	readonly onClick: () => void;
	/** Dismisses the pill, whose `time` then ends in {@link DISMISS_MARK}. */
	readonly onDismiss?: () => void;
}

/** A work item's tab, with the title its text ends in. */
interface WorkTab extends Tab {
	readonly prefix: string;
	readonly title: string;
}

function isOpen(view: WorkItemView): boolean {
	return view.item.outcome === undefined;
}

/** Plain `text` in at most `width` cells. */
function cut(text: string, width: number): string {
	if (visibleWidth(text) <= width) return text;
	return width < 1 ? "" : `${sliceByColumn(text, 0, width - 1, true)}…`;
}

/**
 * The cells of a tab. Letters as wide as its glyph stand for it: the spinner's frames would fill the cache of
 * measured texts.
 */
function tabWidth({ glyph, text, time }: Tab): number {
	return visibleWidth(`[ ${[glyph && "x".repeat(visibleWidth(glyph)), text, time].filter(Boolean).join(" ")} ]`);
}

/** The cells of `tabs` side by side, one cell apart. */
function rowWidth(tabs: readonly Tab[]): number {
	return tabs.reduce((width, tab) => width + tabWidth(tab) + 1, -1);
}

function drawTab({ active, glyph, text, time, waiting }: Tab): string {
	const style = (color: "accent" | "muted" | "dim" | "warning") => (part: string) =>
		active ? theme.bold(theme.fg(color, part)) : theme.fg(color, part);
	const label = style(waiting ? "warning" : active ? "accent" : "muted");
	const subtle = style(active ? "accent" : "dim");
	const content = [glyph, text && label(text), time && subtle(time)].filter(Boolean).join(" ");
	return `${subtle("[ ")}${content}${subtle(" ]")}`;
}

/** `Main`, `works` and the badge of those left out, in at most `width` cells where `Main` and the active one can. */
function fitTabs(main: Tab, works: readonly WorkTab[], onOpenInspector: () => void, width: number): Tab[] {
	const shown = [...works];
	const badge = (): Tab[] =>
		shown.length === works.length
			? []
			: [{ active: false, text: `+${works.length - shown.length}`, onClick: onOpenInspector }];
	const row = (titleWidth: number): Tab[] => [
		main,
		...shown.map((tab) => ({ ...tab, text: `${tab.prefix} ${cut(tab.title, titleWidth)}` })),
		...badge(),
	];
	while (rowWidth(row(MIN_TITLE_WIDTH)) > width) {
		const last = shown.findLastIndex((tab) => !tab.active);
		if (last !== -1) {
			shown.splice(last, 1);
			continue;
		}
		// Only the active pill is left: its time goes, then its text from the end, then the badge.
		const bare = shown.map((tab) => ({ ...tab, text: "", time: "" }));
		for (const end of [badge(), []]) {
			const room = width - rowWidth([main, ...bare, ...end]);
			if (room < 0) continue;
			return [main, ...bare.map((tab) => ({ ...tab, text: cut(`${tab.prefix} ${tab.title}`, room - 1) })), ...end];
		}
		return [main, ...bare];
	}
	let titleWidth = MIN_TITLE_WIDTH;
	let widest = width;
	while (titleWidth < widest) {
		const middle = Math.ceil((titleWidth + widest) / 2);
		if (rowWidth(row(middle)) <= width) titleWidth = middle;
		else widest = middle - 1;
	}
	return row(titleWidth);
}

export class WorkTabStrip implements Component {
	private readonly options: WorkTabStripOptions;
	/** The active pill as last drawn, and the active tab it was drawn for: the source drops old finished work. */
	private lastActive?: { readonly tabId: string; readonly pill: WorkPill };
	/** The subagents seen open whose end was not read yet, by id: once they ended, only this keeps their pills. */
	private readonly unread = new Set<string>();
	/** The tabs as last drawn, over the columns from `start` up to `end`. */
	private targets: { readonly start: number; readonly end: number; readonly tab: Tab }[] = [];
	/** Ends the spinner's ticks, which a render that draws running work starts. */
	private endSpinner?: () => void;
	/** Running work was drawn since the last tick. Without it the ticks end: a strip is not told that it is hidden. */
	private spinnerDrawn = false;
	private disposed = false;

	constructor(options: WorkTabStripOptions) {
		this.options = options;
	}

	invalidate(): void {}

	/** The work of every pill in row order, those the badge stands for included. */
	works(): WorkItemView[] {
		return this.pills(this.options.activeTab()).map(({ view }) => view);
	}

	/** Another conversation shows: none of its subagents was seen open yet. */
	forget(): void {
		this.unread.clear();
	}

	dispose(): void {
		this.disposed = true;
		this.stopSpinner();
	}

	handleMouse(event: MouseEvent): boolean {
		if (event.kind !== "down" || event.y !== 0) return false;
		const target = this.targets.find(({ start, end }) => event.x >= start && event.x < end);
		if (!target) return false;
		const { onClick, onDismiss } = target.tab;
		const onMark = event.x >= target.end - visibleWidth(`${DISMISS_MARK} ]`);
		let action = event.button === "left" ? onClick : undefined;
		if (event.button === "middle" || (action && onMark)) action = onDismiss ?? action;
		action?.();
		return action !== undefined;
	}

	render(width: number): RenderFrame {
		this.targets = [];
		const activeTab = this.options.activeTab();
		const pills = this.pills(activeTab);
		if (pills.length === 0 || width <= 0) {
			this.stopSpinner();
			return createRenderFrame([]);
		}
		// The clock gives the frame: a row can render more than once per frame.
		const now = Date.now();
		const animated = !this.disposed && !isReducedMotion();
		const spinner = animated ? LOADER_FRAMES[Math.floor(now / LOADER_INTERVAL_MS) % LOADER_FRAMES.length] : undefined;
		const main: Tab = {
			active: activeTab === MAIN_WORK_TAB,
			text: "Main",
			onClick: () => this.options.onSelect(MAIN_WORK_TAB),
		};
		const works = pills.map(({ view, active, unread }): WorkTab => {
			const { workId, kind, outcome } = view.item;
			const noun = workNoun(kind);
			const state = workStateLabel(view);
			const end = kind === "subagent" && outcome !== undefined && `· ${outcome === "completed" ? "done" : outcome}`;
			return {
				active,
				glyph: styledWorkGlyph(view, spinner),
				prefix: `${noun.charAt(0).toUpperCase()}${noun.slice(1)}:`,
				title: workTitle(view.item),
				text: "",
				time: end ? `${end}${unread ? ` ${DISMISS_MARK}` : ""}` : workTiming(view, now),
				running: state === "running",
				waiting: state === "awaiting approval",
				onClick: () => this.options.onSelect(workId),
				...(unread && { onDismiss: () => this.dismiss(workId) }),
			};
		});
		const drawn: string[] = [];
		let start = 0;
		let running = false;
		for (const tab of fitTabs(main, works, this.options.onOpenInspector, width)) {
			if (start >= width) break;
			const end = start + tabWidth(tab);
			this.targets.push({ start, end: Math.min(end, width), tab });
			drawn.push(drawTab(tab));
			running ||= tab.running === true;
			start = end + 1;
		}
		if (animated && running) {
			this.spinnerDrawn = true;
			this.endSpinner ??= onAnimationTick(() => {
				if (!this.spinnerDrawn) {
					this.stopSpinner();
					return;
				}
				this.spinnerDrawn = false;
				this.options.requestRender();
			});
		} else {
			this.stopSpinner();
		}
		return createRenderFrame([truncateToWidth(drawn.join(" "), width, "")]);
	}

	private dismiss(workId: string): void {
		this.unread.delete(workId);
		this.options.onDismiss();
	}

	/**
	 * Follow one member of a group, not the group: a chain's group shows as open under its first subagent between two
	 * steps, which must not make that one unread again. Returns whether it ended unread.
	 */
	private endedUnread({ item }: WorkItemView, active: boolean, foreground: boolean): boolean {
		const { workId, kind, outcome } = item;
		if (outcome === undefined) {
			if (kind === "subagent") this.unread.add(workId);
			return false;
		}
		if (!this.unread.has(workId)) return false;
		const news = outcome === "completed" || outcome === "failed";
		if (!active && news && !(foreground && this.options.callReturned(item))) return true;
		this.unread.delete(workId);
		return false;
	}

	/** The open work, the active item and the unread subagents, in the order their calls started them. */
	private pills(activeTab: string): WorkPill[] {
		const pills: WorkPill[] = [];
		for (const { view, members, job } of semanticWorkGroups(this.options.source()?.items() ?? [])) {
			const first = members[0]!;
			const callStart = Math.min(first.item.startedOrdinal, job?.item.startedOrdinal ?? first.item.startedOrdinal);
			// A job's id stands for its first subagent: the job can be clicked before that one is recorded.
			const activeId = job?.item.workId === activeTab ? first.item.workId : activeTab;
			// The group stands for its only member, and for its first one while the job is between two of them.
			const asGroup = members.length === 1 || (isOpen(view) && !members.some(isOpen));
			for (const member of members) {
				const shown = asGroup && member === first ? view : member;
				const active = member.item.workId === activeId;
				const ended = this.endedUnread(member, active, job === undefined);
				if (active || ended || isOpen(shown)) {
					pills.push({ view: shown, active, unread: ended && !isOpen(shown), callStart });
				}
			}
		}
		const active = pills.find((pill) => pill.active);
		if (active) this.lastActive = { tabId: activeTab, pill: active };
		else if (this.lastActive?.tabId === activeTab) pills.push(this.lastActive.pill);
		else this.lastActive = undefined;
		return pills.sort(
			(left, right) =>
				left.callStart - right.callStart || left.view.item.startedOrdinal - right.view.item.startedOrdinal,
		);
	}

	private stopSpinner(): void {
		this.endSpinner?.();
		this.endSpinner = undefined;
	}
}
