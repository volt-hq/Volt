/**
 * Presenters of a goal (RFC §8.3, Q9): the calls of `update_goal`, and the
 * host's `volt-goal` messages that start, resume, or end one. Collapsed, a call
 * shows the outcomes it changed. A finish separates those edits from the
 * verdict, goal totals, findings, next action and what the check used. A
 * message shows the objective, or the host's sentence about the end. Expanded,
 * both add the goal as it was then: its objective, every outcome with its note,
 * and the assumptions. The outcomes take what the rest of the card leaves of
 * the remote bound, so the largest goal still presents within it.
 *
 * The goal comes from the details. Only errors show result text, without
 * the model's list or instructions. Start and resume messages also keep
 * their model text off the card.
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
import { formatGoalList, goalProgress } from "../goal.ts";
import type { GoalCheckProgress } from "../goal-check.ts";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";
import { type MessagePresenter, resultText, serializedBytes, type ToolPresenter } from "../ui/presentation.ts";
import {
	formatCheck,
	foundGaps,
	GOAL_ERROR_MAX_CHARS,
	type GoalFinishReport,
	goalFinding,
	savedSummary,
} from "./goal.ts";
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
function outcomeNodes(items: readonly GoalItem[], maxBytes: number, finish?: GoalFinishReport): UiNode[] {
	const nodes = (noteMaxChars?: number): UiNode[] =>
		items.map((item, index) => {
			const { text, status, note } = item;
			const { mark, token } = ITEM_STATUSES[status];
			const finding = finish && !finish.failure && goalFinding(item, finish);
			return textNode(`outcome:${index}`, [
				{ text: finding ? `${mark} ${finding}: ` : `${mark} `, token },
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
	{
		summary,
		head = [],
		tail = [],
		finish,
	}: { summary: UiNode[]; head?: UiNode[]; tail?: UiNode[]; finish?: GoalFinishReport },
): ToolPresentation & MessagePresentation {
	const objective = textNode("objective", clipToBytes(goal.objective, goal.objective.length, OBJECTIVE_MAX_BYTES));
	const assumptions = sectionNodes(
		"assumptions",
		"Assumptions",
		goal.assumptions.map((text, index) => {
			const added = finish && index >= goal.assumptions.length - finish.assumptions;
			return textNode(`assumption:${index}`, lineWithin(added ? `Added: ${text}` : text, ASSUMPTION_MAX_BYTES));
		}),
		{ maxBytes: ASSUMPTIONS_MAX_BYTES, noun: "assumption", ordered: false },
	);
	const card = (outcomes: UiNode[]) => {
		const body = [...head, objective, ...outcomes, ...assumptions, ...tail];
		return { title, ...(summary.length === 0 || isDeepStrictEqual(summary, body) ? {} : { summary }), body };
	};
	return card(outcomeNodes(goal.items, CARD_MAX_BYTES - serializedBytes(card([])), finish));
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

/** The outcomes an ordinary call added or updated. */
function changedItems(args: Args, goal: GoalState): GoalItem[] {
	const added = new Set(
		(Array.isArray(args.add) ? args.add : []).flatMap((text) => (typeof text === "string" ? [line(text)] : [])),
	);
	const updated = new Set(
		(Array.isArray(args.update) ? args.update : []).flatMap((update) => (isRecord(update) ? [update.id] : [])),
	);
	return goal.items.filter((item) => added.has(line(item.text)) || updated.has(item.id));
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

function outcomeStep({ text, status, note }: GoalItem, index: number, prefix = ""): Step {
	return {
		key: `change:${index}`,
		label: lineWithin(`${prefix}${text}`, TEXT_MAX_BYTES),
		status: ITEM_STATUSES[status].step,
		...(note ? { detail: lineWithin(note, TEXT_MAX_BYTES, SHORT_NOTE_MAX_CHARS) } : {}),
	};
}

/** An older record without a check can tell us the status, but not how the goal got there. */
function finishTitle(goal: GoalState, checked: boolean, failure?: GoalFinishReport["failure"]): string {
	if (failure) return `No verdict · goal ${failure.active ? "still" : "no longer"} active`;
	if (!checked || goal.status === "stopped") return `goal ${goal.status}`;
	const verdict = foundGaps(goal) ? "Gaps found" : "No gaps found";
	if (goal.status === "active") return `${verdict} · continuing`;
	return `${verdict} · ${goal.status === "complete" ? "complete" : "ended incomplete"} · closing report`;
}

/** A settled finish never counts arguments. */
function finishCard(goal: GoalState, check: UiNode[], finish?: GoalFinishReport): ToolPresentation {
	const failure = finish?.failure;
	const verdict = finishTitle(goal, check.length > 0, failure);
	const title: StyledSpans = [
		{ text: "update goal", bold: true },
		{ text: ` · ${verdict}`, bold: true },
	];
	const done = goal.items.filter((item) => item.status === "done").length;
	const open = goal.items.filter((item) => item.status === "open").length;
	const total = goal.items.length;
	const head = [
		...(failure
			? [textNode("error", lineWithin(stripTerminalControls(failure.reason), REASON_MAX_BYTES), "error")]
			: []),
		textNode(
			"totals",
			`Goal: ${done} of ${count(total, "outcome")} done · ${open} open · ${total - done - open} blocked`,
		),
		...(finish ? [textNode("saved", lineWithin(savedSummary(finish), TEXT_MAX_BYTES), "muted")] : []),
	];
	// Give findings the first places in the bounded list, ahead of any other saved edits.
	const edited = new Set(finish?.edits.map(({ id }) => id));
	const findings: Step[] = [];
	const groups = new Map<string, string[]>();
	const changes: Step[] = [];
	goal.items.forEach((item, index) => {
		const finding = !failure && goalFinding(item, finish);
		if (finding) {
			const ids = groups.get(finding) ?? [];
			ids.push(`#${item.id}`);
			groups.set(finding, ids);
			findings.push(outcomeStep(item, index, `${finding} #${item.id}: `));
		} else if (edited.has(item.id)) changes.push(outcomeStep(item, index, `#${item.id}: `));
	});
	// Both detail lists can omit the same outcome. All 40 IDs fit independently of their notes.
	if (finish && groups.size) {
		const labels = Array.from(groups, ([finding, ids]) => `${finding} ${ids.join(", ")}`);
		head.push(textNode("findings", lineWithin(labels.join(" · "), TEXT_MAX_BYTES)));
	}
	const tail = [
		...(goal.reason === undefined ? [] : [textNode("reason", lineWithin(goal.reason, REASON_MAX_BYTES), "warning")]),
		...check,
	];
	return {
		...(check.length ? { showsDuration: true } : {}),
		...goalCard(goal, title, {
			summary: [...head, ...listNodes("changes", [...findings, ...changes], "outcome"), ...tail],
			// ToolCard shortens its title beside the elapsed time; the expanded text wraps.
			head: [textNode("verdict", verdict), ...head],
			tail,
			finish,
		}),
	};
}

function updateTitle(detail: string): StyledSpans {
	return [
		{ text: "update goal", bold: true },
		...(detail === "" ? [] : [{ text: ` · ${detail}`, token: "muted" as const }]),
	];
}

/** Before finish reports, the model's instructions occupied one line after the list. Stop before any appended error. */
const HISTORICAL_END =
	/^(?:The final check found no gaps, and the goal is complete|The goal ended as incomplete: [^.\n]+)\. Write the closing report .*?with its reason\./gm;
const HISTORICAL_CONTINUATION =
	/^The final check found gaps\. Each is an open outcome above, .*?the last one ends the goal as incomplete\./gm;

/** The arguments predate tool_call hooks. Once the call settles, trust the finalized result first. */
export const presentGoalUpdate: ToolPresenter = (input) => {
	const { args, result } = input;
	const details = result?.details;
	if (input.state !== "done") {
		const activity = input.state === "running" && result?.partial ? checkActivity(details) : undefined;
		if (activity !== undefined) return { title: updateTitle("final check"), activity, showsDuration: true };
		return { title: updateTitle(callDetail(args)) };
	}
	const check = checkNodes(details);
	const report = isRecord(details) ? details.finish : undefined;
	const finish =
		isRecord(report) && Array.isArray(report.edits) && Array.isArray(report.newRequirements)
			? (report as unknown as GoalFinishReport)
			: undefined;
	if (isFailed(input)) {
		const text = resultText(result);
		let error = text;
		if (finish || (check.length && isRecord(details) && details.goal)) {
			// A tool_result hook can replace or append to the explanation, even on a failed check.
			const goal = goalOf(details);
			const explanation = finish
				? formatCheck(goal, finish)
				: goal.status === "active"
					? HISTORICAL_CONTINUATION
					: HISTORICAL_END;
			error = text.replaceAll(explanation, "").replaceAll(formatGoalList(goal), "");
			if (finish?.failure) {
				const reason = error.trim() || finish.failure.reason;
				return finishCard(goal, check, { ...finish, failure: { ...finish.failure, reason } });
			}
		}
		// A hook can replace the entire result, so only the original failure prefix identifies an old checker error.
		const historicalFailure = check.length > 0 && !finish && text.startsWith("The goal was not finished:");
		return {
			title: updateTitle(historicalFailure ? "No verdict" : ""),
			...(check.length ? { showsDuration: true } : {}),
			summary: [
				textNode("error", clip(error, GOAL_ERROR_MAX_CHARS) || "The goal update returned an error", "error"),
				...check,
			],
		};
	}
	const goal = goalOf(details);
	if (finish || check.length) return finishCard(goal, check, finish);
	if (args.finish === true) {
		// An ordinary update returns just the list, even when a hook disabled finish. Otherwise keep the
		// historical fallback: the goal alone cannot tell us which edits were accepted or whether it was checked.
		const list = result?.content[0];
		if (
			goal.status !== "active" ||
			result?.content.length !== 1 ||
			list?.type !== "text" ||
			list.text !== formatGoalList(goal)
		) {
			return finishCard(goal, check);
		}
	}
	const changes = changedItems(args, goal).map((item, index) => outcomeStep(item, index));
	return goalCard(goal, [...updateTitle(callDetail({ ...args, finish: false })), ...stateSpans(goal)], {
		summary: listNodes("changes", changes, "outcome"),
	});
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
