/**
 * What the Review screen shows, built from data alone: rows for its rails and the `UiNode`s of its inspectors.
 * Nothing here reads the host or the clock, so each function is the same for the same arguments. Text that came
 * from the host, a repository or a model is cleaned of terminal controls before it is placed.
 */

import type {
	UiNode,
	UiNodeAction,
	UiNodeFormField,
	UiNodeStyledText,
	UiNodeToken,
	UiTreeItem,
} from "@hansjm10/volt-protocol";
import { STATE_GLYPHS, truncateToWidth, visibleWidth } from "@hansjm10/volt-tui";
import { reviewUsageBrief } from "../../../core/review-presentation.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { type DisplayRow, type RowTone, sanitizeTerminalText } from "./dialog-chrome.ts";
import type {
	ReviewEntry,
	ReviewFiles,
	ReviewFinding,
	ReviewResult,
	ReviewRunDescriptor,
	ReviewSettingsSummary,
} from "./review-screen-backend.ts";
import {
	type WorkItemView,
	type WorkOutputTail,
	workDisplayText,
	workOutputNotice,
	workProgress,
} from "./work-inspector.ts";

// ============================================================================
// Targets
// ============================================================================

export type ReviewTargetId = "branch" | "branch_uncommitted" | "uncommitted" | "current_pr" | "pr" | "commit";

/** The one thing a target asks the user to choose. */
export interface ReviewTargetParameter {
	/** The field of the review's input it fills, which is also the field the host completes. */
	readonly field: "base" | "number" | "ref";
	readonly label: string;
	/** A review of the target cannot start without it. */
	readonly required: boolean;
	/** What its row says while nothing is chosen. */
	readonly unset: string;
}

export interface ReviewTargetChoice {
	readonly id: ReviewTargetId;
	/** The review input's `target`. */
	readonly target: "branch" | "branch_uncommitted" | "uncommitted" | "pr" | "commit";
	/** Its row in the rail. */
	readonly label: string;
	/** Its inspector's heading, and what a review of it covers. */
	readonly title: string;
	readonly explanation: string;
	readonly parameter?: ReviewTargetParameter;
}

/** The host detects the base of a branch review that names none. */
const BASE: ReviewTargetParameter = { field: "base", label: "Base", required: false, unset: "auto-detected" };

/** What a review can be of, in the rail's order. `current_pr` is offered only while the branch has a pull request. */
export const REVIEW_TARGETS: readonly ReviewTargetChoice[] = [
	{
		id: "branch",
		target: "branch",
		label: "Branch vs base",
		title: "Branch against base",
		explanation: "The commits on this branch that the base does not have. Uncommitted changes are left out.",
		parameter: BASE,
	},
	{
		id: "branch_uncommitted",
		target: "branch_uncommitted",
		label: "Branch + uncommitted",
		title: "Branch and uncommitted changes",
		explanation: "The commits on this branch that the base does not have, and the changes not yet committed.",
		parameter: BASE,
	},
	{
		id: "uncommitted",
		target: "uncommitted",
		label: "Uncommitted changes",
		title: "Uncommitted changes",
		explanation: "The changes in the working tree that are not committed.",
	},
	{
		id: "current_pr",
		target: "pr",
		label: "Current PR",
		title: "This branch's pull request",
		explanation: "The pull request of the current branch, read with its description and discussion.",
	},
	{
		id: "pr",
		target: "pr",
		label: "Pull request…",
		title: "A pull request",
		explanation: "A pull request of this repository, by number. Without a number it is the current branch's.",
		parameter: { field: "number", label: "Number", required: false, unset: "the current branch's" },
	},
	{
		id: "commit",
		target: "commit",
		label: "Commit…",
		title: "One commit",
		explanation: "The changes one commit made.",
		parameter: { field: "ref", label: "Commit", required: true, unset: "choose a commit" },
	},
];

export const targetKey = (id: ReviewTargetId): string => `target:${id}`;
export const reviewKey = (id: string): string => `review:${id}`;
export const findingKey = (id: string): string => `finding:${id}`;

/** A target's inspector heading. */
export function targetHeaderRows(choice: ReviewTargetChoice): DisplayRow[] {
	return [{ text: choice.title }, { text: choice.explanation, tone: "muted", wrap: true }, { text: "" }];
}

/** The row that shows a target's parameter and opens its picker. */
export function targetParameterRow(parameter: ReviewTargetParameter, value: string | undefined): DisplayRow {
	return {
		key: `parameter:${parameter.field}`,
		text: parameter.label,
		badge: value ?? parameter.unset,
		badgeTone: value === undefined ? (parameter.required ? "warning" : "dim") : "text",
	};
}

// ============================================================================
// Reviews
// ============================================================================

export type ReviewState =
	| "running"
	| "cancelling"
	| "awaiting approval"
	| "suspended"
	| "completed"
	| "incomplete"
	| "failed"
	| "cancelled"
	| "interrupted";

/** How a review stands: its work's state while it is open, and how it ended after. */
export function reviewState(entry: ReviewEntry): ReviewState {
	const { work, run } = entry;
	if (work && work.item.outcome === undefined) {
		if (work.suspended) return "suspended";
		return work.item.state === "awaiting_approval" ? "awaiting approval" : work.item.state;
	}
	// The run tells a complete review from an incomplete one, which its work does not.
	return run?.status ?? work?.item.outcome ?? "interrupted";
}

export function isOpenReview(state: ReviewState): boolean {
	return state === "running" || state === "cancelling" || state === "awaiting approval" || state === "suspended";
}

/** What a review is of: as its run describes it, or as its work is titled until there is one. */
export function reviewLabel(entry: ReviewEntry): string {
	const description = entry.run?.target.description;
	if (description) return sanitizeTerminalText(description);
	const title = sanitizeTerminalText(entry.work?.item.title ?? "").replace(/^Review\s+/, "");
	return title === "" ? "Review" : title.charAt(0).toUpperCase() + title.slice(1);
}

/** How long a review has run, or ran: undefined when the log gave its start no time. */
export function reviewElapsedMs(entry: ReviewEntry, now: number): number | undefined {
	const { work, run } = entry;
	const startedAt = work?.startedAt ?? run?.startedAt;
	if (startedAt === undefined) return undefined;
	const endedAt = work?.finishedAt ?? (work?.item.outcome === undefined && work ? now : run?.endedAt);
	return endedAt === undefined ? undefined : Math.max(0, endedAt - startedAt);
}

const duration = (ms: number): string => formatDuration(ms, { wholeSeconds: true });

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

const STATE_GLYPH: Record<ReviewState, string> = {
	running: STATE_GLYPHS.active,
	cancelling: STATE_GLYPHS.pending,
	"awaiting approval": STATE_GLYPHS.pending,
	suspended: STATE_GLYPHS.pending,
	completed: STATE_GLYPHS.done,
	incomplete: STATE_GLYPHS.done,
	failed: STATE_GLYPHS.failed,
	cancelled: STATE_GLYPHS.skipped,
	interrupted: STATE_GLYPHS.skipped,
};

/**
 * A review in a few words, for the end of its row and the corner of its inspector: how long it has run, what it
 * found, or how it ended.
 */
export function reviewBadge(entry: ReviewEntry, now: number): { text: string; tone: RowTone } {
	const state = reviewState(entry);
	if (state === "running") {
		const elapsed = reviewElapsedMs(entry, now);
		return { text: elapsed === undefined ? "running" : duration(elapsed), tone: "accent" };
	}
	if (isOpenReview(state)) return { text: state, tone: "warning" };
	if (state === "failed") return { text: "failed", tone: "error" };
	if (state === "cancelled" || state === "interrupted") return { text: state, tone: "muted" };
	if (state === "incomplete") return { text: "incomplete", tone: "warning" };
	const count = entry.run?.findingsCount;
	if (count === undefined) return { text: "complete", tone: "success" };
	return count === 0 ? { text: "no findings", tone: "success" } : { text: plural(count, "finding"), tone: "warning" };
}

/** A review for the corner of its inspector: `running · 2m 14s`, `complete · 3 findings`, or how it ended. */
export function reviewStatusBadge(entry: ReviewEntry, now: number): { text: string; tone: RowTone } {
	const state = reviewState(entry);
	const badge = reviewBadge(entry, now);
	if (state === "running") return { text: badge.text === state ? state : `running · ${badge.text}`, tone: badge.tone };
	// A run whose findings were not counted is only `complete`.
	if (state === "completed" && badge.text !== "complete")
		return { text: `complete · ${badge.text}`, tone: badge.tone };
	return badge;
}

/**
 * The estimate in a running review's accounting, as the built-in review sends it (`reviewUsageDetail`). Undefined
 * for an engine's own detail, and before the review made a request.
 */
export function liveReviewEstimate(entry: ReviewEntry): string | undefined {
	const detail = entry.work ? workProgress(entry.work).detail : undefined;
	if (detail?.type !== "keyValue" || detail.key !== "review-usage") return undefined;
	const value = detail.items.find((item) => item.key === "estimate")?.value;
	return typeof value === "string" && value !== "unavailable" ? sanitizeTerminalText(value) : undefined;
}

/**
 * The rail of the review list: the targets a new review can be of, each with the parameter chosen for it, then
 * the conversation's reviews.
 */
export function reviewRailRows(options: {
	readonly targets: readonly ReviewTargetChoice[];
	/** What a target's row shows at its end: the base, the pull request, the commit. */
	readonly targetBadge: (choice: ReviewTargetChoice) => string | undefined;
	readonly reviews: readonly ReviewEntry[];
	readonly now: number;
}): DisplayRow[] {
	const { targets, reviews, now } = options;
	return [
		{ text: "NEW REVIEW", tone: "accent" },
		...targets.map((choice): DisplayRow => {
			const badge = options.targetBadge(choice);
			return {
				key: targetKey(choice.id),
				text: choice.label,
				...(badge === undefined ? {} : { badge: sanitizeTerminalText(badge) }),
			};
		}),
		{ text: "" },
		{ text: `THIS CONVERSATION (${reviews.length})`, tone: "accent" },
		...(reviews.length === 0
			? [{ text: "No reviews yet", tone: "dim" } satisfies DisplayRow]
			: reviews.map((entry): DisplayRow => {
					const badge = reviewBadge(entry, now);
					return {
						key: reviewKey(entry.id),
						text: `${STATE_GLYPH[reviewState(entry)]} ${reviewLabel(entry)}`,
						badge: badge.text,
						badgeTone: badge.tone,
					};
				})),
	];
}

// ============================================================================
// Findings
// ============================================================================

export interface FindingCounts {
	/** Open or accepted findings of P0 to P2: what stands between the change and a merge. */
	readonly blocking: number;
	/** Open or accepted P3 findings. */
	readonly optional: number;
	/** Findings the verifier could not decide. */
	readonly uncertain: number;
	readonly dismissed: number;
	readonly fixed: number;
}

export function findingCounts(findings: readonly ReviewFinding[]): FindingCounts {
	const counts = { blocking: 0, optional: 0, uncertain: 0, dismissed: 0, fixed: 0 };
	for (const finding of findings) {
		if (finding.status === "open" || finding.status === "accepted") {
			counts[finding.priority <= 2 ? "blocking" : "optional"]++;
		} else {
			counts[finding.status]++;
		}
	}
	return counts;
}

/** `2 blocking · 1 optional`, for the corner of the findings view. */
export function findingCountsBadge(findings: readonly ReviewFinding[]): { text: string; tone: RowTone } {
	const counts = findingCounts(findings);
	if (findings.length === 0) return { text: "no findings", tone: "success" };
	return {
		text: `${counts.blocking} blocking · ${counts.optional} optional`,
		tone: counts.blocking > 0 ? "warning" : "muted",
	};
}

function priorityToken(priority: ReviewFinding["priority"]): "error" | "warning" | "muted" {
	return priority <= 1 ? "error" : priority === 2 ? "warning" : "muted";
}

/**
 * The rail of the findings view: each finding with the mark of the selection to fix, its priority at the end of
 * its row, and its status once it is no longer open; then a row each for the coverage and the usage.
 */
export function findingRailRows(result: ReviewResult, selected: ReadonlySet<string>): DisplayRow[] {
	const findings = result.findings ?? [];
	const coverage = result.coverage;
	const usage = result.usage && "requests" in result.usage ? reviewUsageBrief(result.usage) : undefined;
	return [
		{ text: `FINDINGS (${findings.length})`, tone: "accent" },
		...(findings.length === 0 ? [{ text: "No findings", tone: "dim" } satisfies DisplayRow] : []),
		...findings.map((finding): DisplayRow => {
			const settled = finding.status === "dismissed" || finding.status === "fixed";
			return {
				key: findingKey(finding.id),
				text: `${selected.has(finding.id) ? "[x]" : "[ ]"} ${sanitizeTerminalText(finding.title)}`,
				badge: finding.status === "open" ? `P${finding.priority}` : `P${finding.priority} ${finding.status}`,
				badgeTone: settled ? "dim" : priorityToken(finding.priority),
				...(settled ? { tone: "dim" as const } : {}),
			};
		}),
		{ text: "" },
		{ text: "REVIEW", tone: "accent" },
		{
			key: "coverage",
			text: "Coverage",
			...(coverage === undefined ? {} : { badge: plural(coverage.filesInspected.length, "file") }),
		},
		{ key: "usage", text: "Usage", badge: usage?.estimate ?? "unavailable" },
	];
}

// ============================================================================
// Inspector nodes
// ============================================================================

const blank = (key: string): UiNode => ({ type: "text", key: `${key}:gap`, text: "" });

function text(key: string, content: UiNodeStyledText, token?: UiNodeToken): UiNode {
	return { type: "text", key, text: content, ...(token === undefined ? {} : { token }) };
}

/** A blank row, then a section's name. */
function section(key: string, name: string): UiNode[] {
	return [blank(key), text(key, name, "accent")];
}

/** Text of several lines, each cleaned, for a node that wraps or reads Markdown. */
function cleanBlock(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => sanitizeTerminalText(line))
		.join("\n")
		.trim();
}

/**
 * `path` in at most `width` columns: whole when it fits, else its end from a separator on, after `…`. A file name
 * too long by itself is cut at its end.
 */
export function shortenPath(path: string, width: number): string {
	const clean = sanitizeTerminalText(path);
	if (visibleWidth(clean) <= width) return clean;
	const segments = clean.split("/");
	for (let index = 1; index < segments.length; index++) {
		const tail = `…/${segments.slice(index).join("/")}`;
		if (visibleWidth(tail) <= width) return tail;
	}
	// The truncation resets the style after its ellipsis, which plain text has no use for.
	return sanitizeTerminalText(truncateToWidth(segments.at(-1) ?? clean, Math.max(1, width), "…"));
}

const FILE_STATUS: Record<ReviewFiles["items"][number]["status"], { letter: string; token: UiNodeToken }> = {
	added: { letter: "A", token: "success" },
	modified: { letter: "M", token: "info" },
	deleted: { letter: "D", token: "error" },
	renamed: { letter: "R", token: "warning" },
	copied: { letter: "C", token: "warning" },
	"type-changed": { letter: "T", token: "warning" },
};

/** The files a review captured: a status letter and the path, fitted to `width`. */
function fileNodes(files: ReviewFiles, width: number): UiNode[] {
	const hidden = files.totalCount - files.items.length;
	return [
		...section("files", `FILES (${files.totalCount})`),
		...files.items.map((file, index) => {
			const status = FILE_STATUS[file.status];
			return text(`file:${index}`, [
				{ text: status.letter, token: status.token },
				{ text: ` ${shortenPath(file.path, Math.max(8, width - 2))}` },
			]);
		}),
		...(hidden > 0 ? [text("files:more", `… ${hidden} more`, "muted")] : []),
	];
}

/** A review's accounting in short: requests, tokens, the estimate, and how long it took. */
function usageValues(run: ReviewRunDescriptor | ReviewResult, elapsed: number | undefined): UiNode {
	const usage = run.usage && "requests" in run.usage ? reviewUsageBrief(run.usage) : undefined;
	return {
		type: "keyValue",
		key: "usage:values",
		items: [
			{ key: "requests", label: "Requests", value: usage?.requests ?? "unavailable" },
			{ key: "tokens", label: "Tokens", value: usage?.tokens ?? "unavailable" },
			{
				key: "estimate",
				// The label a running review's accounting has, so the row keeps its place when the review ends.
				label: "Model-priced estimate",
				value: usage ? [{ text: usage.estimate }, { text: "  not an invoice", token: "muted" }] : "unavailable",
			},
			...(elapsed === undefined ? [] : [{ key: "took", label: "Took", value: duration(elapsed) }]),
		],
	};
}

function headerNodes(entry: ReviewEntry, now: number): UiNode[] {
	const state = reviewState(entry);
	const { run } = entry;
	const elapsed = reviewElapsedMs(entry, now);
	const endedAt = entry.work?.finishedAt ?? run?.endedAt;
	const facts = [
		...(run ? [`${sanitizeTerminalText(run.engineLabel)} engine`, `effort ${run.options.effort}`] : []),
		...(isOpenReview(state)
			? [elapsed === undefined ? state : `started ${duration(elapsed)} ago`]
			: [
					...(endedAt === undefined ? [] : [`ended ${duration(Math.max(0, now - endedAt))} ago`]),
					...(elapsed === undefined ? [] : [`took ${duration(elapsed)}`]),
				]),
	];
	return [
		text("title", [{ text: `${STATE_GLYPH[state]} ` }, { text: reviewLabel(entry), bold: true }]),
		...(facts.length === 0 ? [] : [text("facts", facts.join(" · "), "muted")]),
	];
}

export interface ReviewDetailOptions {
	readonly entry: ReviewEntry;
	readonly now: number;
	/** The columns the nodes are drawn in, which the paths are fitted to. */
	readonly width: number;
	/** The files the review captured, once it has. A finished run's record has its own. */
	readonly files?: ReviewFiles;
	/** The run's findings and coverage, once read. */
	readonly result?: ReviewResult;
	/** The review's output, shown in place of its files. */
	readonly output?: { readonly tail: WorkOutputTail | undefined };
}

/**
 * The inspector of a review. Running: its stages, accounting and files. Ended with a result: what it found, what
 * it covered and what it used. Otherwise how it ended. An ended review shows no stages: the host drops the
 * checkpoint an end cuts short, so its last recorded stage may be older than the one it stopped in.
 */
export function reviewDetailNodes(options: ReviewDetailOptions): UiNode[] {
	const { entry, now, width, result } = options;
	const state = reviewState(entry);
	const files = options.files ?? result?.target.files ?? entry.run?.target.files;
	const tail = options.output
		? outputNodes(options.output.tail)
		: files && files.totalCount > 0
			? fileNodes(files, width)
			: [];
	if (isOpenReview(state) && entry.work) {
		return [
			...headerNodes(entry, now),
			...runningNodes(entry.work),
			...tail,
			blank("hint"),
			text("hint", "Close this screen and keep working. The review continues and the footer follows it.", "muted"),
		];
	}
	const error = entry.run?.errorMessage ?? entry.work?.item.error;
	const accounted = result ?? entry.run;
	return [
		...headerNodes(entry, now),
		...(state === "failed" && error
			? [...section("error", "ERROR"), text("error:text", cleanBlock(error), "error")]
			: []),
		...(state === "cancelled" || state === "interrupted"
			? [
					blank("outcome"),
					text(
						"outcome",
						state === "cancelled"
							? "Cancelled before it finished. It has no findings."
							: "Interrupted when the host stopped. It has no findings.",
						"muted",
					),
				]
			: []),
		...(result?.findings === undefined ? [] : resultNodes(result)),
		...coverageSummaryNodes(result),
		...(accounted ? [...section("usage", "USAGE"), usageValues(accounted, reviewElapsedMs(entry, now))] : []),
		...tail,
	];
}

/** What a running review reports: the stage it is in, its stages, and its accounting so far. */
function sanitizeStyledNodeText(value: UiNodeStyledText): UiNodeStyledText {
	if (typeof value === "string") return workDisplayText(value);
	return value.map((span) => ({ ...span, text: workDisplayText(span.text) }));
}

function sanitizeNodeAction(action: UiNodeAction): UiNodeAction {
	return { ...action, label: sanitizeTerminalText(action.label) };
}

function sanitizeTreeItem(item: UiTreeItem): UiTreeItem {
	return {
		...item,
		label: sanitizeStyledNodeText(item.label),
		...(item.description === undefined ? {} : { description: sanitizeStyledNodeText(item.description) }),
		...(item.children === undefined ? {} : { children: item.children.map(sanitizeTreeItem) }),
	};
}

function sanitizeUiNodeFormField(field: UiNodeFormField): UiNodeFormField {
	const base = {
		...field,
		label: sanitizeTerminalText(field.label),
		...(field.description === undefined ? {} : { description: sanitizeStyledNodeText(field.description) }),
	};
	if (base.kind === "string") {
		return {
			...base,
			...(base.placeholder === undefined ? {} : { placeholder: sanitizeTerminalText(base.placeholder) }),
			...(base.value === undefined
				? {}
				: { value: base.multiline ? workDisplayText(base.value) : sanitizeTerminalText(base.value) }),
		};
	}
	if (base.kind === "enum") {
		return {
			...base,
			options: base.options.map((option) => ({
				...option,
				...(option.label === undefined ? {} : { label: sanitizeTerminalText(option.label) }),
				...(option.description === undefined ? {} : { description: sanitizeTerminalText(option.description) }),
			})),
		};
	}
	return base;
}

function sanitizeDetailNode(node: UiNode): UiNode {
	switch (node.type) {
		case "text":
			return { ...node, text: sanitizeStyledNodeText(node.text) };
		case "markdown":
			return { ...node, markdown: workDisplayText(node.markdown) };
		case "keyValue":
			return {
				...node,
				items: node.items.map((item) => ({
					...item,
					label: sanitizeStyledNodeText(item.label),
					value: sanitizeStyledNodeText(item.value),
				})),
			};
		case "table":
			return {
				...node,
				columns: node.columns.map((col) => ({ ...col, header: sanitizeStyledNodeText(col.header) })),
				rows: node.rows.map((row) => ({ ...row, cells: row.cells.map(sanitizeStyledNodeText) })),
				...(node.emptyText === undefined ? {} : { emptyText: sanitizeStyledNodeText(node.emptyText) }),
			};
		case "list":
			return { ...node, items: node.items.map(sanitizeDetailNode) };
		case "terminal":
			return {
				...node,
				...(node.title === undefined ? {} : { title: sanitizeStyledNodeText(node.title) }),
				lines: node.lines.map((line) =>
					typeof line === "string"
						? sanitizeTerminalText(line)
						: line.map((span) => ({ ...span, text: sanitizeTerminalText(span.text) })),
				),
			};
		case "code":
			return {
				...node,
				...(node.title === undefined ? {} : { title: sanitizeStyledNodeText(node.title) }),
				code: workDisplayText(node.code),
			};
		case "diff":
			return {
				...node,
				...(node.path === undefined ? {} : { path: sanitizeTerminalText(node.path) }),
				lines: node.lines.map((line) => ({ ...line, text: sanitizeTerminalText(line.text) })),
			};
		case "progress":
			return node.kind === "steps"
				? {
						...node,
						...(node.title === undefined ? {} : { title: sanitizeStyledNodeText(node.title) }),
						...(node.description === undefined ? {} : { description: sanitizeStyledNodeText(node.description) }),
						steps: node.steps.map((step) => ({
							...step,
							label: sanitizeStyledNodeText(step.label),
							...(step.detail === undefined ? {} : { detail: sanitizeStyledNodeText(step.detail) }),
							...(step.description === undefined
								? {}
								: { description: sanitizeStyledNodeText(step.description) }),
						})),
					}
				: {
						...node,
						...(node.label === undefined ? {} : { label: sanitizeStyledNodeText(node.label) }),
					};
		case "card":
			return {
				...node,
				title: sanitizeStyledNodeText(node.title),
				...(node.badges === undefined
					? {}
					: { badges: node.badges.map((badge) => ({ ...badge, label: sanitizeTerminalText(badge.label) })) }),
				...(node.sections === undefined
					? {}
					: {
							sections: node.sections.map((sec) => ({
								...sec,
								...(sec.title === undefined ? {} : { title: sanitizeStyledNodeText(sec.title) }),
								children: sec.children.map(sanitizeDetailNode),
							})),
						}),
				...(node.actions === undefined ? {} : { actions: node.actions.map(sanitizeNodeAction) }),
			};
		case "actions":
			return { ...node, actions: node.actions.map(sanitizeNodeAction) };
		case "image":
			return { ...node, ...(node.alt === undefined ? {} : { alt: sanitizeTerminalText(node.alt) }) };
		case "tree":
			return { ...node, items: node.items.map(sanitizeTreeItem) };
		case "form":
			return {
				...node,
				...(node.title === undefined ? {} : { title: sanitizeStyledNodeText(node.title) }),
				...(node.submitLabel === undefined ? {} : { submitLabel: sanitizeTerminalText(node.submitLabel) }),
				...(node.cancelLabel === undefined ? {} : { cancelLabel: sanitizeTerminalText(node.cancelLabel) }),
				fields: node.fields.map(sanitizeUiNodeFormField),
			};
		default: {
			const _exhaustive: never = node;
			return _exhaustive;
		}
	}
}

function runningNodes(view: WorkItemView): UiNode[] {
	const { progress, detail } = workProgress(view);
	const steps = progress?.steps ?? [];
	const safeDetail = detail ? sanitizeDetailNode(detail) : undefined;
	return [
		...(progress?.text || steps.length > 0 ? section("progress", "PROGRESS") : []),
		...(progress?.text ? [text("progress:text", sanitizeTerminalText(progress.text), "muted")] : []),
		...(steps.length === 0
			? []
			: [
					{
						type: "progress",
						key: "progress:steps",
						kind: "steps",
						steps: steps.map((step) => ({ ...step, label: sanitizeTerminalText(step.label) })),
					} satisfies UiNode,
				]),
		// The built-in review's accounting gets its name; an engine's own detail shows as it sent it.
		...(safeDetail
			? [...(safeDetail.key === "review-usage" ? section("usage", "USAGE") : [blank("detail")]), safeDetail]
			: []),
	];
}

function outputNodes(tail: WorkOutputTail | undefined): UiNode[] {
	const notice = workOutputNotice(tail);
	const body = tail === undefined ? "" : workDisplayText(tail.text).trimEnd();
	return [
		...section("output", notice === undefined ? "OUTPUT" : `OUTPUT (${notice})`),
		body === ""
			? text("output:empty", tail === undefined ? "Reading the output…" : "No output yet.", "muted")
			: { type: "terminal", key: "output:text", lines: body.split("\n") },
	];
}

/** How many findings a summary lists before it says how many more there are. */
const FINDINGS_PREVIEW = 6;

function resultNodes(result: ReviewResult): UiNode[] {
	const findings = result.findings ?? [];
	const counts = findingCounts(findings);
	const rest = [
		`${counts.optional} optional`,
		...(counts.uncertain > 0 ? [`${counts.uncertain} uncertain`] : []),
		`${counts.dismissed} dismissed`,
		...(counts.fixed > 0 ? [`${counts.fixed} fixed`] : []),
	];
	return [
		...section("result", "RESULT"),
		findings.length === 0
			? text("result:counts", "No findings.", "success")
			: text("result:counts", [
					{ text: `${counts.blocking} blocking`, token: counts.blocking > 0 ? "warning" : "muted", bold: true },
					{ text: ` · ${rest.join(" · ")}`, token: "muted" },
				]),
		...(result.completionStatus === "incomplete"
			? [
					text(
						"result:incomplete",
						`Incomplete: ${cleanBlock(result.verificationChallenge ?? "the review could not finish its verification.")}`,
						"warning",
					),
				]
			: []),
		...findings.slice(0, FINDINGS_PREVIEW).map((finding, index) => {
			const settled = finding.status === "dismissed" || finding.status === "fixed";
			return text(`result:finding:${index}`, [
				{ text: `P${finding.priority}`, token: settled ? "muted" : priorityToken(finding.priority), bold: true },
				{ text: ` ${sanitizeTerminalText(finding.title)}`, ...(settled ? { token: "muted" as const } : {}) },
				...(finding.status === "open" ? [] : [{ text: `  ${finding.status}`, token: "muted" as const }]),
			]);
		}),
		...(findings.length > FINDINGS_PREVIEW
			? [text("result:more", `… ${findings.length - FINDINGS_PREVIEW} more`, "muted")]
			: []),
	];
}

/** What a review looked at, in three lines at most: the inventory, the commands it ran, and the first caveat. */
function coverageSummaryNodes(result: ReviewResult | undefined): UiNode[] {
	const coverage = result?.coverage;
	if (!result || !coverage) return [];
	const total = result.target.files.totalCount;
	const caveats = [...coverage.uncheckedAreas, ...coverage.residualRisk];
	return [
		...section("coverage", "COVERAGE"),
		text(
			"coverage:files",
			`${coverage.filesInspected.length} of ${plural(total, "changed file")} inspected${coverage.changedFileInventoryComplete ? "" : " (the inventory is incomplete)"}`,
			coverage.changedFileInventoryComplete ? undefined : "warning",
		),
		...(coverage.commandsRun.length === 0
			? []
			: [text("coverage:commands", `${plural(coverage.commandsRun.length, "command")} run`)]),
		...(caveats.length === 0
			? []
			: [
					text(
						"coverage:caveat",
						caveats.length === 1
							? cleanBlock(caveats[0]!)
							: `${cleanBlock(caveats[0]!)} (+${caveats.length - 1} more)`,
						"muted",
					),
				]),
	];
}

function locationText(location: ReviewFinding["changeLocation"], width: number): string {
	const lines =
		location.startLine === location.endLine ? `${location.startLine}` : `${location.startLine}-${location.endLine}`;
	const suffix = `:${lines}${location.side === "base" ? " (base)" : ""}`;
	return `${shortenPath(location.path, Math.max(8, width - visibleWidth(suffix)))}${suffix}`;
}

/** The inspector of one finding: what it is, where, why it matters, and how it was verified. */
export function findingDetailNodes(finding: ReviewFinding, width: number): UiNode[] {
	const priority = priorityToken(finding.priority);
	const paragraph = (key: string, name: string, value: string): UiNode[] =>
		value.trim() === "" ? [] : [...section(key, name), text(`${key}:text`, cleanBlock(value))];
	return [
		text("head", [
			{ text: `P${finding.priority}`, token: priority, bold: true },
			{
				text: ` · ${finding.status} · ${sanitizeTerminalText(finding.category)} · confidence ${Math.round(finding.confidence * 100)}% · ${sanitizeTerminalText(finding.id)}`,
				token: "muted",
			},
		]),
		text("title", [{ text: sanitizeTerminalText(finding.title), bold: true }]),
		text("where", locationText(finding.changeLocation, width), "info"),
		blank("body"),
		{ type: "markdown", key: "body", markdown: cleanBlock(finding.body) },
		...paragraph("trigger", "TRIGGER", finding.trigger),
		...paragraph("impact", "IMPACT", finding.impact),
		...section("verified", "VERIFIED"),
		text("verified:method", cleanBlock(finding.verification.method)),
		text("verified:rationale", cleanBlock(finding.verification.rationale), "muted"),
		...(finding.evidenceLocations.length === 0 ? [] : section("evidence", "EVIDENCE")),
		...finding.evidenceLocations.map((location, index) =>
			text(`evidence:${index}`, locationText(location, width), "info"),
		),
	];
}

/** The inspector of a review's coverage: everything the host observed it look at, and what it left. */
export function coverageDetailNodes(result: ReviewResult, width: number): UiNode[] {
	const coverage = result.coverage;
	if (!coverage) return [text("coverage:none", "This review recorded no coverage.", "muted")];
	const list = (key: string, name: string, entries: readonly string[], token?: UiNodeToken): UiNode[] =>
		entries.length === 0
			? []
			: [
					...section(key, `${name} (${entries.length})`),
					...entries.map((entry, index) => text(`${key}:${index}`, cleanBlock(entry), token)),
				];
	return [
		text("title", [{ text: "Coverage", bold: true }]),
		text(
			"files",
			`${coverage.filesInspected.length} of ${plural(result.target.files.totalCount, "changed file")} inspected · ${plural(coverage.hunksInspected.length, "hunk")}`,
			"muted",
		),
		...(coverage.changedFileInventoryComplete
			? []
			: [text("inventory", "The inventory of changed files is incomplete.", "warning")]),
		...list("unchecked", "NOT CHECKED", coverage.uncheckedAreas, "warning"),
		...list("risk", "RESIDUAL RISK", coverage.residualRisk),
		...list("limits", "REPORTED LIMITS", coverage.modelReportedLimitations, "muted"),
		...list("commands", "COMMANDS RUN", coverage.commandsRun),
		...list("failed", "FAILED ATTEMPTS", coverage.failedVerificationAttempts, "warning"),
		...list(
			"excluded",
			"EXCLUDED",
			coverage.exclusions.map((exclusion) => `${exclusion.path}: ${exclusion.reason}`),
			"muted",
		),
		...list(
			"inspected",
			"FILES INSPECTED",
			coverage.filesInspected.map((path) => shortenPath(path, Math.max(8, width))),
		),
	];
}

type UsageAttempt = NonNullable<ReviewResult["usageBreakdown"]>[number];
type UsageTotals = Parameters<typeof reviewUsageBrief>[0];

const USAGE_PHASES: readonly { readonly phase: UsageAttempt["phase"]; readonly label: string }[] = [
	{ phase: "discovery", label: "Discovery" },
	{ phase: "verification", label: "Verification" },
	{ phase: "presentation", label: "Report" },
];

/** The attempts of one stage added up, with the models that served them. */
function phaseUsage(attempts: readonly UsageAttempt[]): { totals: UsageTotals; models: string[] } {
	let tokens: UsageTotals["tokens"];
	let estimatedCost: UsageTotals["estimatedCost"];
	let requests = 0;
	let pendingRequests = 0;
	for (const attempt of attempts) {
		requests += attempt.requests;
		pendingRequests += attempt.pendingRequests;
		if (attempt.tokens) {
			tokens = {
				input: (tokens?.input ?? 0) + attempt.tokens.input,
				output: (tokens?.output ?? 0) + attempt.tokens.output,
				cacheRead: (tokens?.cacheRead ?? 0) + attempt.tokens.cacheRead,
				cacheWrite: (tokens?.cacheWrite ?? 0) + attempt.tokens.cacheWrite,
			};
		}
		if (attempt.estimatedCost) {
			estimatedCost = {
				input: (estimatedCost?.input ?? 0) + attempt.estimatedCost.input,
				output: (estimatedCost?.output ?? 0) + attempt.estimatedCost.output,
				cacheRead: (estimatedCost?.cacheRead ?? 0) + attempt.estimatedCost.cacheRead,
				cacheWrite: (estimatedCost?.cacheWrite ?? 0) + attempt.estimatedCost.cacheWrite,
				total: (estimatedCost?.total ?? 0) + attempt.estimatedCost.total,
			};
		}
	}
	return {
		totals: {
			requests,
			pendingRequests,
			...(tokens === undefined ? {} : { tokens }),
			...(estimatedCost === undefined ? {} : { estimatedCost }),
		},
		models: [...new Set(attempts.map((attempt) => sanitizeTerminalText(attempt.model)))],
	};
}

/** The inspector of a review's accounting, with its totals by stage when the host kept its attempts. */
export function usageDetailNodes(result: ReviewResult): UiNode[] {
	const attempts = result.usageBreakdown ?? [];
	const stages = USAGE_PHASES.flatMap(({ phase, label }) => {
		const ofPhase = attempts.filter((attempt) => attempt.phase === phase);
		return ofPhase.length === 0 ? [] : [{ phase, label, ...phaseUsage(ofPhase) }];
	});
	return [
		text("title", [{ text: "Usage", bold: true }]),
		usageValues(result, Math.max(0, result.endedAt - result.startedAt)),
		...(stages.length === 0 ? [] : section("stages", "BY STAGE")),
		...stages.flatMap(({ phase, label, totals, models }) => {
			const brief = reviewUsageBrief(totals);
			return [
				text(`stage:${phase}`, [{ text: label }, { text: ` · ${models.join(", ")}`, token: "muted" }]),
				text(`stage:${phase}:totals`, `${brief.requests} requests · ${brief.tokens} · ${brief.estimate}`, "muted"),
			];
		}),
	];
}

/** The settings a new review runs with that its form does not ask for, and where the command line names them. */
export function reviewSettingsNodes(
	settings: ReviewSettingsSummary | undefined,
	/** What follows `/review` for the same review; undefined while the host's grammar is not read. */
	command: string | undefined,
): UiNode[] {
	const models = settings?.models;
	const items =
		settings === undefined
			? []
			: [
					{
						key: "models",
						label: "Models",
						value:
							models === undefined
								? "unavailable"
								: `${sanitizeTerminalText(models.review ?? "the conversation's model")}, verified by ${sanitizeTerminalText(models.verifier ?? "the same model")}`,
					},
					{
						key: "tools",
						label: "Tools",
						value:
							settings.tools.length === 0
								? "none besides the snapshot tools"
								: settings.tools.map((tool) => sanitizeTerminalText(tool)).join(", "),
					},
					...(settings.setup === undefined
						? []
						: [{ key: "setup", label: "Setup", value: sanitizeTerminalText(settings.setup) }]),
				];
	return [
		...(items.length === 0
			? []
			: [
					...section("settings", "FROM REVIEW SETTINGS"),
					{ type: "keyValue" as const, key: "settings:values", items },
				]),
		...(command === undefined
			? []
			: [
					...section("command", "COMMAND"),
					text("command:text", `/review ${sanitizeTerminalText(command)}`.trimEnd(), "info"),
				]),
	];
}
