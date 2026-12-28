/**
 * `Main` and a pill for each job and other non-agent work item, oldest first.
 * Live subagents share a count in the editor border or, without that, here.
 * The navigation order still includes each agent and the selected transcript.
 *
 * A row too long for the terminal gives way in steps: the titles are cut to
 * one width, no less than {@link MIN_TITLE_WIDTH} cells; then the last
 * inactive pills go into a `+N` badge; then the active pill's own text is cut.
 *
 * Clicks arrive in fullscreen mode, and only when the strip has a layout box
 * of its own: as an entry of a `VStack`, not as a child of a `Container`.
 */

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
import { AgentCount, type WorkEditorContainer } from "./subagent-picker.ts";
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
	readonly editor?: () => WorkEditorContainer;
	readonly requestRender: () => void;
	/** `Main` or a pill was clicked, the active one included. */
	readonly onSelect: (tabId: string) => void;
	/** The `+N` badge was clicked. */
	readonly onOpenInspector: () => void;
}

/** A work item that has a pill. */
interface WorkPill {
	readonly view: WorkItemView;
	readonly active: boolean;
	/** The open child under its own title, not its wrapper job's. */
	readonly agent?: WorkItemView;
	/** When the first work of its call started, as an ordinal. */
	readonly callStart: number;
}

/** What is drawn between a pair of brackets. */
interface Tab {
	readonly active: boolean;
	/** The state of the tab's work, styled: one or two cells. */
	readonly glyph?: string;
	readonly text: string;
	/** How long the work runs or ran. */
	readonly time?: string;
	readonly running?: boolean;
	/** The work waits for the user's approval. */
	readonly waiting?: boolean;
	readonly onClick: () => void;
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
	readonly count = new AgentCount();
	private readonly options: WorkTabStripOptions;
	/** The active pill as last drawn, and the active tab it was drawn for: the source drops old finished work. */
	private lastActive?: { readonly tabId: string; readonly pill: WorkPill };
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

	/** Live agents in the same order as keyboard navigation, never a finished selection. */
	agents(): WorkItemView[] {
		return this.pills(this.options.activeTab()).flatMap(({ agent }) => (agent ? [agent] : []));
	}

	dispose(): void {
		this.disposed = true;
		this.count.anchor = undefined;
		this.stopSpinner();
	}

	handleMouse(event: MouseEvent): boolean {
		if (this.count.press(this, event)) return true;
		if (event.kind !== "down" || event.y !== 0) return false;
		const target = this.targets.find(({ start, end }) => event.x >= start && event.x < end);
		if (!target) return false;
		if (event.button !== "left") return false;
		target.tab.onClick();
		return true;
	}

	render(width: number): RenderFrame {
		this.targets = [];
		this.count.anchor = undefined;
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
		const agents = pills.flatMap(({ agent }) => (agent ? [agent] : []));
		const onBorder = agents.length > 0 && main.active && this.options.editor?.().placeCount(width, agents);
		const works = pills
			.filter(({ view }) => view.item.kind !== "subagent")
			.map(({ view, active }): WorkTab => {
				const { workId, kind } = view.item;
				const noun = workNoun(kind);
				const state = workStateLabel(view);
				return {
					active,
					glyph: styledWorkGlyph(view, spinner),
					prefix: `${noun.charAt(0).toUpperCase()}${noun.slice(1)}:`,
					title: workTitle(view.item),
					text: "",
					time: workTiming(view, now),
					running: state === "running",
					waiting: state === "awaiting approval",
					onClick: () => this.options.onSelect(workId),
				};
			});
		const showTabs = !main.active || works.length > 0;
		const badge = onBorder ? "" : this.count.place(this, agents, width, showTabs ? tabWidth(main) + 1 : 0);
		const space = width - (badge ? visibleWidth(badge) + 1 : 0);
		const drawn: string[] = [];
		let start = 0;
		let running = agents.some((agent) => workStateLabel(agent) === "running");
		for (const tab of showTabs ? fitTabs(main, works, this.options.onOpenInspector, space) : []) {
			if (start >= space) break;
			const end = start + tabWidth(tab);
			this.targets.push({ start, end: Math.min(end, space), tab });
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
		if (!drawn.length && !badge) return createRenderFrame([]);
		const tabs = truncateToWidth(drawn.join(" "), Math.max(0, space), "");
		const gap = badge ? " ".repeat(width - visibleWidth(tabs) - visibleWidth(badge)) : "";
		return createRenderFrame([tabs + gap + badge]);
	}

	/** The open work and the active item, in the order their calls started them. */
	private pills(activeTab: string): WorkPill[] {
		const pills: WorkPill[] = [];
		for (const { view, members, job } of semanticWorkGroups(this.options.source()?.items() ?? [])) {
			const first = members[0]!;
			const callStart = Math.min(first.item.startedOrdinal, job?.item.startedOrdinal ?? first.item.startedOrdinal);
			const open = members.find(isOpen);
			// Between chain steps the wrapper is running, not the first (already finished) child.
			if (job && !open && (isOpen(job) || job.item.workId === activeTab)) {
				pills.push({ view: job, active: job.item.workId === activeTab, callStart });
			}
			const activeId = job?.item.workId === activeTab && open ? open.item.workId : activeTab;
			for (const member of members) {
				const active = member.item.workId === activeId;
				if (!active && !isOpen(member)) continue;
				const agent = member.item.kind === "subagent";
				// A single background child inherits the job title, never the job's state or outcome.
				const shown =
					members.length !== 1 || !job
						? member
						: agent
							? { ...member, item: { ...member.item, title: job.item.title } }
							: view;
				pills.push({ view: shown, active, callStart, ...(agent && isOpen(member) && { agent: member }) });
			}
		}
		const active = pills.find((pill) => pill.active);
		if (active) this.lastActive = { tabId: activeTab, pill: active };
		else if (this.lastActive?.tabId === activeTab && !this.lastActive.pill.agent) pills.push(this.lastActive.pill);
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
