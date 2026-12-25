/**
 * The work list of the footer: the conversation's open work at a glance,
 * whatever its kind. Work one tool call started is one group (a background
 * subagent and its job, a parallel call's children); other work is a group of
 * its own. A group shows as one item (`semanticWorkGroups`): a background
 * subagent call as its first subagent under the job's title, other calls as
 * their first open item, with the group's most active state and its elapsed
 * time, its newest progress text, and how many more items are open: the
 * subagents of a background call past one, the items of other calls past two.
 * A line too long for the terminal is cut before that count.
 *
 * One group is one line. Several show a line of counts per state, then one
 * row per group, at most {@link WORK_LIST_MAX_ROWS} lines of them; a terminal
 * shorter than {@link WORK_LIST_MIN_TERMINAL_ROWS} rows shows only the counts.
 * The inspector's key closes the first line. Nothing shows while no work is
 * open.
 *
 * Fullscreen shows open work as tabs (`WorkTabStrip`), and in the footer one
 * line about them in place of the list: {@link WorkTabStatus}.
 */

import {
	type Component,
	createRenderFrame,
	getKeybindings,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { formatKeyText, primaryKeyText } from "./keybinding-hints.ts";
import {
	progressText,
	type SemanticWorkGroup,
	semanticWorkGroups,
	styledWorkGlyph,
	styledWorkState,
	type WorkItemView,
	type WorkSource,
	workDisplayText,
	workStateLabel,
	workTiming,
	workTitle,
} from "./work-inspector.ts";
import { workNoun } from "./work-tab-strip.ts";

/** Most lines the rows of several groups take below the counts; the last says how many more groups there are. */
export const WORK_LIST_MAX_ROWS = 3;

/** Fewest terminal rows at which several groups show as rows; shorter terminals show only the counts. */
export const WORK_LIST_MIN_TERMINAL_ROWS = 20;

export interface WorkStatusOptions {
	/** The terminal's height, in rows; without it, several groups always show as rows. */
	readonly terminalRows?: () => number;
}

/** What follows a group's state: its kind, title, elapsed time, and progress, then how many `more` items are open. */
function groupParts({ view, members, job }: SemanticWorkGroup, now: number): { parts: string[]; more: string } {
	const progress = progressText(view);
	const elapsed = workTiming(view, now);
	const open = members.filter((member) => member.item.outcome === undefined).length;
	return {
		parts: [
			theme.fg("muted", workDisplayText(view.item.kind)),
			workTitle(view.item),
			...(elapsed ? [theme.fg("dim", elapsed)] : []),
			...(progress ? [theme.fg("dim", progress)] : []),
		],
		more: open > (job ? 1 : 2) ? theme.fg("dim", ` · +${open - 1}`) : "",
	};
}

/** `content` followed by `more` in `width` columns, `content` cut to what `more` leaves. */
function fitLine(content: string, more: string, width: number): string {
	return truncateToWidth(truncateToWidth(content, width - visibleWidth(more)) + more, width);
}

/** `content` and `more` with the inspector's key right-aligned; narrow widths keep the content, not the key. */
function withHint(content: string, width: number, more = ""): string {
	const hint = primaryKeyText("app.work.open", { capitalize: true }) || "/work";
	const hintWidth = visibleWidth(hint);
	if (width < hintWidth + 16) return fitLine(content, more, width);
	const shown = fitLine(content, more, width - hintWidth - 2);
	return `${shown}${" ".repeat(width - visibleWidth(shown) - hintWidth)}${theme.fg("dim", hint)}`;
}

export class WorkStatus implements Component {
	private readonly source: () => WorkSource | undefined;
	private readonly terminalRows: (() => number) | undefined;

	constructor(source: () => WorkSource | undefined, options: WorkStatusOptions = {}) {
		this.source = source;
		this.terminalRows = options.terminalRows;
	}

	invalidate(): void {}

	render(width: number): RenderFrame {
		const open = semanticWorkGroups(this.source()?.items() ?? []).filter(
			(group) => group.view.item.outcome === undefined,
		);
		if (open.length === 0 || width <= 0) return createRenderFrame([]);
		const separator = theme.fg("dim", " · ");
		const title = theme.fg("accent", "Work");
		const now = Date.now();
		const groups = open.map((group) => ({ view: group.view, ...groupParts(group, now) }));
		if (groups.length === 1) {
			const { view, parts, more } = groups[0]!;
			return createRenderFrame([withHint([title, styledWorkState(view), ...parts].join(separator), width, more)]);
		}
		const counts = new Map<string, number>();
		for (const { view } of groups) {
			counts.set(workStateLabel(view), (counts.get(workStateLabel(view)) ?? 0) + 1);
		}
		const header = withHint(
			[title, ...[...counts].map(([label, count]) => theme.fg("muted", `${count} ${label}`))].join(separator),
			width,
		);
		const terminalRows = this.terminalRows?.();
		if (terminalRows !== undefined && terminalRows < WORK_LIST_MIN_TERMINAL_ROWS) return createRenderFrame([header]);
		const shown = groups.length > WORK_LIST_MAX_ROWS ? groups.slice(0, WORK_LIST_MAX_ROWS - 1) : groups;
		const rows = shown.map(({ view, parts, more }) => {
			const state = workStateLabel(view) === "running" ? styledWorkGlyph(view) : styledWorkState(view);
			return fitLine(`  ${[state, ...parts].join(separator)}`, more, width);
		});
		if (shown.length < groups.length) {
			rows.push(truncateToWidth(theme.fg("dim", `  +${groups.length - shown.length} more`), width));
		}
		return createRenderFrame([header, ...rows]);
	}
}

/** Fullscreen's footer line on `Main`: how much open work there is, and the keys to its tabs and to the inspector. */
export class WorkTabStatus implements Component {
	private readonly works: () => readonly WorkItemView[];
	private readonly switchesTabs: () => boolean;

	/** `works` are the tabs' work; `switchesTabs` is whether the tab key goes to one now, and does not open the inspector. */
	constructor(works: () => readonly WorkItemView[], switchesTabs: () => boolean) {
		this.works = works;
		this.switchesTabs = switchesTabs;
	}

	invalidate(): void {}

	render(width: number): RenderFrame {
		const counts = new Map<string, number>();
		for (const { item } of this.works()) counts.set(workNoun(item.kind), (counts.get(workNoun(item.kind)) ?? 0) + 1);
		if (counts.size === 0 || width <= 0) return createRenderFrame([]);
		const summary = [...counts]
			.map(([noun, count]) => `${count} ${noun === "work" ? "work item" : noun}${count === 1 ? "" : "s"}`)
			.join(", ");
		const content = `Viewing Main conversation · ${summary}`;
		const keys = getKeybindings();
		const tabKeys = this.switchesTabs() ? keys.getKeys("app.work.tab.next") : [];
		const openKey = keys.getKeys("app.work.open").find((key) => !tabKeys.includes(key));
		const hints = [
			...tabKeys.slice(0, 1).map((key) => [formatKeyText(key, { capitalize: true }), "next tab"]),
			openKey ? [formatKeyText(openKey, { capitalize: true }), "work list"] : ["/work"],
		];
		// The labels go first where the terminal is too narrow, then the keys.
		const hint = [hints.map((parts) => parts.join(" ")), hints.map(([key]) => key)]
			.map((parts) => parts.join(" · "))
			.find((candidate) => visibleWidth(content) + 2 + visibleWidth(candidate) <= width);
		const line =
			hint === undefined
				? truncateToWidth(content, width)
				: `${content}${" ".repeat(width - visibleWidth(content) - visibleWidth(hint))}${hint}`;
		return createRenderFrame([theme.fg("dim", line)]);
	}
}
