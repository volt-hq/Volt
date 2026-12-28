/**
 * Presenters of a goal (RFC §8.3, Q9): the calls of `update_goal`, and the
 * host's `volt-goal` messages that start, resume, or end one. Collapsed, a call
 * shows the outcomes it changed, and once the goal was checked those that are
 * not done, why the goal ended as incomplete, and what the check used. A
 * message shows the objective, or the host's sentence about the end. Expanded,
 * both add the goal as it was then: its objective, every outcome with its note,
 * and the assumptions. The outcomes take what the rest of the card leaves of
 * the remote bound, so the largest goal still presents within it.
 *
 * The goal comes from the details. A result's text and the text of a message
 * that starts or resumes a goal are the model's, and never show.
 */

import { isDeepStrictEqual } from "node:util";
import type {
	GoalItem,
	GoalItemStatus,
	GoalState,
	MessagePresentation,
	ToolPresentation,
	UiNode,
	UiNodeToken,
} from "@hansjm10/volt-protocol";
import { goalProgress } from "../goal.ts";
import type { GoalCheckProgress } from "../goal-check.ts";
import { type MessagePresenter, resultText, serializedBytes, type ToolPresenter } from "../ui/presentation.ts";
import {
	type Args,
	CARD_MAX_BYTES,
	clip,
	clipToBytes,
	compactCount,
	count,
	firstWithin,
	isFailed,
	isRecord,
	listNodes,
	numberArg,
	omittedNodes,
	oneLine,
	type Step,
	type StyledSpans,
	textNode,
} from "./present-utils.ts";

/** Most serialized bytes of the objective, and of the assumptions together, in an expanded card. */
const OBJECTIVE_MAX_BYTES = 3 * 1024;
const ASSUMPTIONS_MAX_BYTES = 3 * 1024;
/** Most serialized bytes of one assumption, so that a few show in any script. */
const ASSUMPTION_MAX_BYTES = 1024;
/** Longest objective a collapsed message shows, and its most serialized bytes. */
const OBJECTIVE_LINE_MAX_CHARS = 300;
const OBJECTIVE_LINE_MAX_BYTES = 1024;
/** Most serialized bytes of an outcome's text or a note cut short: 200 characters of any script. */
const TEXT_MAX_BYTES = 800;
/** Longest note in a collapsed list, and in the whole one where the card has no room for whole notes. */
const SHORT_NOTE_MAX_CHARS = 200;
/** Most serialized bytes of why a goal ended: a card holds it twice, in its summary and its body. */
const REASON_MAX_BYTES = 1536;
/** Longest error a failed call shows. */
const ERROR_MAX_CHARS = 2_000;
/** Serialized bytes the list of outcomes takes beside its items: its heading, its node, commas, and the count of the rest. */
const LIST_FRAME_BYTES = 384;

/** How an outcome's status shows: as a step of a collapsed list, and as a mark in the whole one. */
const ITEM_STATUSES: Readonly<
	Record<GoalItemStatus, { readonly step: Step["status"]; readonly mark: string; readonly token: UiNodeToken }>
> = {
	open: { step: "pending", mark: "○", token: "muted" },
	done: { step: "done", mark: "✓", token: "success" },
	unfinished: { step: "failed", mark: "✗", token: "error" },
};

function isGoalItem(value: unknown): value is GoalItem {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		typeof value.text === "string" &&
		typeof value.status === "string" &&
		Object.hasOwn(ITEM_STATUSES, value.status) &&
		(value.note === undefined || typeof value.note === "string")
	);
}

/**
 * The goal a result's or a message's details hold. Not read by the planning state's parser: that refuses the usage a
 * check adds, and a path that remote redaction lengthened can pass its limits. Throws for anything else, which then
 * shows as it would without a presenter.
 */
function goalOf(details: unknown): GoalState {
	const goal = isRecord(details) ? details.goal : undefined;
	if (
		!isRecord(goal) ||
		typeof goal.objective !== "string" ||
		!["active", "stopped", "complete", "incomplete"].includes(String(goal.status)) ||
		!(Array.isArray(goal.items) && goal.items.every(isGoalItem)) ||
		!(Array.isArray(goal.assumptions) && goal.assumptions.every((text) => typeof text === "string")) ||
		!(goal.reason === undefined || typeof goal.reason === "string")
	) {
		throw new Error("The details hold no goal");
	}
	return goal as unknown as GoalState;
}

function line(text: string): string {
	return oneLine(text, Number.POSITIVE_INFINITY);
}

/** Text on one line, cut to `maxBytes` serialized bytes. */
function lineWithin(text: string, maxBytes: number, maxChars = text.length): string {
	return clipToBytes(line(text), maxChars, maxBytes);
}

/** After a card's title: how many outcomes are done, or how the goal ended. */
function stateSpans(goal: GoalState): StyledSpans {
	const progress = goalProgress(goal);
	if (goal.status === "active") return progress === undefined ? [] : [{ text: ` · ${progress}`, token: "muted" }];
	const token = goal.status === "complete" ? "success" : goal.status === "incomplete" ? "warning" : "muted";
	return [
		{ text: " · ", token: "muted" },
		{ text: [goal.status.toUpperCase(), ...(progress === undefined ? [] : [progress])].join(" "), bold: true, token },
	];
}

/** Items under a heading, as many as fit `maxBytes` serialized bytes, then how many more there are. */
function sectionNodes(
	key: string,
	heading: string,
	items: readonly UiNode[],
	{ maxBytes, noun, ordered }: { maxBytes: number; noun: string; ordered: boolean },
): UiNode[] {
	if (items.length === 0) return [];
	const shown = firstWithin(items, items.length, maxBytes);
	const list: UiNode[] = shown.length === 0 ? [] : [{ type: "list", key, ordered, items: shown }];
	return [
		textNode(`${key}-heading`, [{ text: heading, bold: true }]),
		...list,
		...omittedNodes(key, items.length - shown.length, noun),
	];
}

/** Every outcome, its text whole, with its note; notes are cut short when the list does not fit with whole ones. */
function outcomeNodes(items: readonly GoalItem[], maxBytes: number): UiNode[] {
	const nodes = (noteMaxChars?: number): UiNode[] =>
		items.map(({ text, status, note }, index) => {
			const { mark, token } = ITEM_STATUSES[status];
			return textNode(`outcome:${index}`, [
				{ text: `${mark} `, token },
				{ text: lineWithin(text, TEXT_MAX_BYTES) },
				...(note
					? [
							{
								text: `\n${noteMaxChars === undefined ? line(note) : lineWithin(note, TEXT_MAX_BYTES, noteMaxChars)}`,
								token: "muted" as const,
							},
						]
					: []),
			]);
		});
	const room = maxBytes - LIST_FRAME_BYTES;
	const whole = nodes();
	return sectionNodes("outcomes", "Outcomes", serializedBytes(whole) <= room ? whole : nodes(SHORT_NOTE_MAX_CHARS), {
		maxBytes: room,
		noun: "outcome",
		// The numbers are the outcomes' ids.
		ordered: true,
	});
}

/**
 * A goal's card: `summary` collapsed; expanded, the goal between `head` and `tail`. The outcomes get what
 * CARD_MAX_BYTES leaves beside all the rest. A summary that shows the whole body is left out: nothing is left to expand.
 */
function goalCard(
	goal: GoalState,
	title: StyledSpans,
	{ summary, head = [], tail = [] }: { summary: UiNode[]; head?: UiNode[]; tail?: UiNode[] },
): ToolPresentation & MessagePresentation {
	const objective = textNode("objective", clipToBytes(goal.objective, goal.objective.length, OBJECTIVE_MAX_BYTES));
	const assumptions = sectionNodes(
		"assumptions",
		"Assumptions",
		goal.assumptions.map((text, index) => textNode(`assumption:${index}`, lineWithin(text, ASSUMPTION_MAX_BYTES))),
		{ maxBytes: ASSUMPTIONS_MAX_BYTES, noun: "assumption", ordered: false },
	);
	const card = (outcomes: UiNode[]) => {
		const body = [...head, objective, ...outcomes, ...assumptions, ...tail];
		return { title, ...(summary.length === 0 || isDeepStrictEqual(summary, body) ? {} : { summary }), body };
	};
	return card(outcomeNodes(goal.items, CARD_MAX_BYTES - serializedBytes(card([]))));
}

/** What an update_goal call changes, as far as its arguments say. */
function callDetail(args: Args): string {
	const added = Array.isArray(args.add) ? args.add.length : 0;
	const updates: unknown[] = Array.isArray(args.update) ? args.update : [];
	const assumptions = Array.isArray(args.assumptions) ? args.assumptions.length : 0;
	return [
		...(added > 0 ? [`${added} added`] : []),
		...(["done", "unfinished", "open"] as const).flatMap((status) => {
			const updated = updates.filter((update) => isRecord(update) && update.status === status).length;
			return updated > 0 ? [`${updated} ${status}`] : [];
		}),
		...(assumptions > 0 ? [count(assumptions, "assumption")] : []),
		...(args.finish === true ? ["final check"] : []),
	].join(" · ");
}

/** The outcomes a call added or updated and, once it had the goal checked, those that are not done. */
function changedItems(args: Args, goal: GoalState): GoalItem[] {
	const added = new Set(
		(Array.isArray(args.add) ? args.add : []).flatMap((text) => (typeof text === "string" ? [line(text)] : [])),
	);
	const updated = new Set(
		(Array.isArray(args.update) ? args.update : []).flatMap((update) => (isRecord(update) ? [update.id] : [])),
	);
	return goal.items.filter(
		(item) => added.has(line(item.text)) || updated.has(item.id) || (args.finish === true && item.status !== "done"),
	);
}

const CHECK_ACTIVITIES: Record<GoalCheckProgress["activity"], string> = {
	verifying: "Verifying",
	waiting: "Waiting for model",
	inspecting: "Inspecting",
	compacting: "Compacting",
	retrying: "Retrying",
};

/** Only the checker's fixed vocabulary and numeric totals may appear in either view. */
function checkActivity(details: unknown): string | undefined {
	if (!isRecord(details)) return undefined;
	const { activity } = details;
	const completed = numberArg(details, "completedTools");
	if (typeof activity !== "string" || !Object.hasOwn(CHECK_ACTIVITIES, activity)) return undefined;
	if (completed === undefined || !Number.isSafeInteger(completed) || completed < 0) return undefined;
	const cost = numberArg(details, "cost");
	const label = CHECK_ACTIVITIES[activity as GoalCheckProgress["activity"]];
	return `${label} · ${count(completed, "tool")} done${cost !== undefined && cost >= 0 ? ` · $${cost.toFixed(4)}` : ""}`;
}

/** What the session of the final check used, when the call ran one. */
function checkNodes(details: unknown): UiNode[] {
	const check = isRecord(details) ? details.check : undefined;
	if (!isRecord(check)) return [];
	const tokens = ["input", "output", "cacheRead", "cacheWrite"].reduce(
		(sum, key) => sum + (numberArg(check, key) ?? 0),
		0,
	);
	const cost = (numberArg(check, "cost") ?? 0).toFixed(4);
	return [textNode("check", `Final check · ${compactCount(tokens)} tokens · $${cost}`, "muted")];
}

/** update_goal: what the call changes, then what it left of the goal. */
export const presentGoalUpdate: ToolPresenter = (input) => {
	const details = input.result?.details;
	const activity = input.state === "running" && input.result?.partial ? checkActivity(details) : undefined;
	const detail = activity === undefined ? callDetail(input.args) : "final check";
	const title: StyledSpans = [
		{ text: "update goal", bold: true },
		...(detail === "" ? [] : [{ text: ` · ${detail}`, token: "muted" as const }]),
	];
	if (activity !== undefined) return { title, activity, showsDuration: true };
	if (input.state !== "done") return { title };
	const check = checkNodes(details);
	const timing = check.length > 0 ? { showsDuration: true } : {};
	if (isFailed(input)) {
		const error = clip(resultText(input.result), ERROR_MAX_CHARS) || "The goal was not updated";
		return { title, ...timing, summary: [textNode("error", error, "error"), ...check] };
	}
	const goal = goalOf(details);
	const changes = changedItems(input.args, goal).map(
		({ text, status, note }, index): Step => ({
			key: `change:${index}`,
			label: lineWithin(text, TEXT_MAX_BYTES),
			status: ITEM_STATUSES[status].step,
			...(note ? { detail: lineWithin(note, TEXT_MAX_BYTES, SHORT_NOTE_MAX_CHARS) } : {}),
		}),
	);
	const tail = [
		...(goal.reason === undefined ? [] : [textNode("reason", lineWithin(goal.reason, REASON_MAX_BYTES), "warning")]),
		...check,
	];
	return {
		...timing,
		...goalCard(goal, [...title, ...stateSpans(goal)], {
			summary: [...listNodes("changes", changes, "outcome"), ...tail],
			tail,
		}),
	};
};

/** A `volt-goal` message: the objective of a goal that starts or resumes, or the host's sentence about its end. */
export const presentGoalMessage: MessagePresenter = ({ content, details }) => {
	const goal = goalOf(details);
	const title: StyledSpans = [{ text: "goal", bold: true }, ...stateSpans(goal)];
	if (goal.status === "active") {
		const objective = lineWithin(goal.objective, OBJECTIVE_LINE_MAX_BYTES, OBJECTIVE_LINE_MAX_CHARS);
		return goalCard(goal, title, { summary: [textNode("objective", objective)] });
	}
	if (typeof content !== "string") throw new Error("A message about a goal's end is text");
	const end = [textNode("end", clipToBytes(content, content.length, REASON_MAX_BYTES))];
	return goalCard(goal, title, { summary: end, head: end });
};
