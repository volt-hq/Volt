/**
 * The TUI's terminal title: a mark for the shown conversation's status, what
 * it does or what it is named, and the directory it works in:
 *
 *   ○ my-repo                        idle
 *   ○ Fix auth flow · my-repo        idle, named
 *   ● Reviewing PR #482 · my-repo    a review runs
 *   ? Needs approval · my-repo       an approval waits on the user
 *   ✗ Fix auth flow · my-repo        the last run failed
 *
 * The marks are the ones the TUI already draws for these states (tool cards,
 * the work inspector), and the label comes first so a tab bar that cuts the
 * title keeps what changes.
 */

import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import type { ProgramStatus, ProgramStatusBlockedKind } from "@hansjm10/volt-tui";
import { stripTerminalControls } from "../../core/ui/ansi-tokens.ts";

/** Longest label or directory name the title shows, in characters; a longer one is cut and ends in "…". */
export const TERMINAL_TITLE_PART_MAX_CHARS = 60;

/** What the title says while a host request waits on the user. */
const BLOCKED_LABELS: Readonly<Record<ProgramStatusBlockedKind, string>> = {
	permission: "Needs approval",
	auth: "Needs sign-in",
	question: "Needs input",
};

/** A full commit id, SHA-1 or SHA-256, as a commit review's title names it. */
const FULL_COMMIT_ID = /\b(?:[0-9a-f]{64}|[0-9a-f]{40})\b/g;

export interface TerminalTitleInput {
	/** The TUI's program status (`programStatus`), whether or not it reports it to the terminal. */
	readonly status: ProgramStatus | undefined;
	/** The shown conversation compacts. */
	readonly compacting: boolean;
	/** The shown conversation's work that an executor holds. */
	readonly work: Iterable<Pick<ClientWorkItem, "kind" | "title" | "state" | "startedOrdinal">>;
	/** The conversation's name, if it has one. */
	readonly name: string | undefined;
	/** The name of the directory the conversation works in. */
	readonly directory: string;
}

/** The terminal title for `input`: `<mark> <label> · <directory>`, or `<mark> <directory>` without a label. */
export function terminalTitle(input: TerminalTitleInput): string {
	const label = titleLabel(input);
	const directory = titlePart(input.directory);
	return label ? `${titleMark(input.status)} ${label} · ${directory}` : `${titleMark(input.status)} ${directory}`;
}

/** The work inspector's marks: running, awaiting approval, failed; idle and done share the idle mark. */
function titleMark(status: ProgramStatus | undefined): string {
	switch (status?.state) {
		case "working":
			return "●";
		case "blocked":
			return "?";
		case "error":
			return "✗";
		default:
			return "○";
	}
}

/**
 * What the user waits on while blocked; while working, the compaction or the
 * newest running review; otherwise, and while a plain run works, the
 * conversation's name.
 */
function titleLabel(input: TerminalTitleInput): string {
	const { status } = input;
	if (status?.state === "blocked") return BLOCKED_LABELS[status.kind];
	if (status?.state === "working") {
		if (input.compacting) return "Compacting";
		const review = newestRunningReview(input.work);
		if (review !== undefined) return titlePart(reviewingLabel(review.title));
	}
	return input.name === undefined ? "" : titlePart(input.name);
}

function newestRunningReview(
	work: TerminalTitleInput["work"],
): Pick<ClientWorkItem, "title" | "startedOrdinal"> | undefined {
	let newest: Pick<ClientWorkItem, "title" | "startedOrdinal"> | undefined;
	for (const item of work) {
		if (item.kind !== "review" || item.state !== "running") continue;
		if (newest === undefined || item.startedOrdinal > newest.startedOrdinal) newest = item;
	}
	return newest;
}

/**
 * A review's work title, `Review <target>` (`reviewWorkKind`), as what runs:
 * `Reviewing <target>`, with a full commit id cut to git's short form.
 */
function reviewingLabel(title: string): string {
	const label = title.startsWith("Review ") ? `Reviewing ${title.slice("Review ".length)}` : title;
	return label.replace(FULL_COMMIT_ID, (id) => id.slice(0, 7));
}

/** `text` as one plain line: terminal controls removed, whitespace collapsed, cut to the part bound. */
function titlePart(text: string): string {
	const line = stripTerminalControls(text).replace(/\s+/g, " ").trim();
	const scalars = [...line];
	if (scalars.length <= TERMINAL_TITLE_PART_MAX_CHARS) return line;
	return `${scalars
		.slice(0, TERMINAL_TITLE_PART_MAX_CHARS - 1)
		.join("")
		.trimEnd()}…`;
}
