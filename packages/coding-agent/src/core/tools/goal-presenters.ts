/**
 * Presenters of the goal tool (`update_goal`) and of a goal's host messages
 * (`volt-goal`). A card's title shows how far the goal is; collapsed, a call
 * shows the outcomes it changed, and a start or an end shows the objective or
 * the result. Expanded, every card adds the whole list and the assumptions.
 * The model's instructions and ids stay out of them.
 */

import { Buffer } from "node:buffer";
import type { UiNode, UiNodeToken } from "@hansjm10/volt-protocol";
import {
	type GoalEvent,
	type GoalItem,
	type GoalItemStatus,
	type GoalState,
	goalProgress,
	parseGoalState,
} from "../goal.ts";
import { type MessagePresenter, resultText, type ToolPresenter } from "../ui/presentation.ts";
import { clipToBytes } from "./planning-presenters.ts";
import { type Args, ellipsize, isFailed, isRecord, oneLine, type StyledSpans, textNode } from "./present-utils.ts";

type Step = Extract<UiNode, { type: "progress"; kind: "steps" }>["steps"][number];

const LABEL = "goal";
const ERROR_MAX_CHARS = 2_000;
/** Longest note a list shows on its outcome's line, and longest assumption. */
const NOTE_MAX_CHARS = 200;
/** Most outcomes a collapsed call shows; the rest are counted. */
const CHANGED_MAX = 6;
/**
 * Most serialized bytes of each part. A card holds its collapsed parts beside
 * its expanded ones, and all of them fit the remote bound of 16 KiB.
 */
const OBJECTIVE_MAX_BYTES = 2 * 1024;
const REASON_MAX_BYTES = 1024;
const CHANGED_MAX_BYTES = 2 * 1024;
const LIST_MAX_BYTES = 5 * 1024;
const ASSUMPTIONS_MAX_BYTES = 2 * 1024;

const STEP_STATUS: Readonly<Record<GoalItemStatus, Step["status"]>> = {
	open: "pending",
	done: "done",
	unfinished: "skipped",
};

const STATE_LABELS: Readonly<Record<Exclude<GoalState["status"], "active">, { text: string; token: UiNodeToken }>> = {
	stopped: { text: "stopped", token: "muted" },
	complete: { text: "COMPLETE", token: "success" },
	incomplete: { text: "INCOMPLETE", token: "warning" },
};

function stepOf(item: GoalItem): Step {
	return {
		key: `item:${item.id}`,
		label: item.text,
		status: STEP_STATUS[item.status],
		...(item.note ? { detail: oneLine(item.note, NOTE_MAX_CHARS) } : {}),
	};
}

/** Outcomes as steps, as many as fit `max` and `maxBytes`; the rest are counted. */
function listNodes(key: string, items: readonly GoalItem[], max: number, maxBytes: number): UiNode[] {
	const steps: Step[] = [];
	let bytes = 0;
	for (const step of items.map(stepOf)) {
		bytes += Buffer.byteLength(JSON.stringify(step), "utf8");
		if (steps.length === max || bytes > maxBytes) break;
		steps.push(step);
	}
	const more = items.length - steps.length;
	return [
		...(steps.length === 0 ? [] : [{ type: "progress", kind: "steps", key, steps } satisfies UiNode]),
		...(more === 0 ? [] : [textNode(`${key}-more`, `… ${more} more`, "muted")]),
	];
}

function titleOf(goal: GoalState, detail?: string): StyledSpans {
	const { done, total } = goalProgress(goal);
	return [
		{ text: LABEL, bold: true },
		...(total === 0 ? [] : [{ text: ` · ${done}/${total}`, token: "muted" as const }]),
		...(goal.status === "active" ? [] : [{ text: " · " }, { ...STATE_LABELS[goal.status], bold: true }]),
		...(detail === undefined ? [] : [{ text: ` · ${detail}`, token: "muted" as const }]),
	];
}

const objectiveNode = (goal: GoalState): UiNode =>
	textNode("objective", clipToBytes(goal.objective, goal.objective.length, OBJECTIVE_MAX_BYTES));

const reasonNodes = (goal: GoalState): UiNode[] =>
	goal.reason
		? [
				textNode(
					"reason",
					`Ended because ${clipToBytes(goal.reason, goal.reason.length, REASON_MAX_BYTES)}`,
					"warning",
				),
			]
		: [];

function assumptionNodes(goal: GoalState): UiNode[] {
	if (goal.assumptions.length === 0) return [];
	const list = goal.assumptions.map((assumption) => `- ${oneLine(assumption, NOTE_MAX_CHARS)}`).join("\n");
	return [
		textNode("assumptions", [
			{ text: "Assumptions", bold: true },
			{ text: `\n${clipToBytes(list, list.length, ASSUMPTIONS_MAX_BYTES)}` },
		]),
	];
}

function goalBody(goal: GoalState): UiNode[] {
	return [
		objectiveNode(goal),
		...reasonNodes(goal),
		...listNodes("items", goal.items, goal.items.length, LIST_MAX_BYTES),
		...assumptionNodes(goal),
	];
}

function goalOf(value: unknown): GoalState | undefined {
	if (!isRecord(value)) return undefined;
	try {
		return parseGoalState(value.goal);
	} catch {
		return undefined;
	}
}

/** The outcomes a call added or updated, as the goal holds them after it. */
function changedItems(args: Args, goal: GoalState): GoalItem[] {
	const ids = new Set(
		(Array.isArray(args.update) ? args.update : []).flatMap((update) => (isRecord(update) ? [update.id] : [])),
	);
	const texts = new Set(
		(Array.isArray(args.add) ? args.add : []).flatMap((text) =>
			typeof text === "string" ? [text.trim().replace(/\s+/g, " ")] : [],
		),
	);
	return goal.items.filter((item) => ids.has(item.id) || texts.has(item.text));
}

export const presentUpdateGoal: ToolPresenter = (input) => {
	const finishing = input.args.finish === true;
	const pendingTitle: StyledSpans = [
		{ text: LABEL, bold: true },
		...(finishing ? [{ text: " · final check", token: "muted" as const }] : []),
	];
	if (input.state !== "done") {
		return {
			title: pendingTitle,
			...(finishing && input.state === "running"
				? { activity: "Checking the work against the goal", showsDuration: true }
				: {}),
		};
	}
	const error = ellipsize(resultText(input.result).trim() || "The goal was not updated", ERROR_MAX_CHARS);
	if (isFailed(input)) return { title: pendingTitle, summary: [textNode("error", error, "error")] };
	const goal = goalOf(input.result?.details);
	if (!goal) return { title: pendingTitle };
	// A check that found gaps leaves the goal active: what it opened is what matters.
	const gaps = finishing && goal.status === "active";
	const shown = gaps ? goal.items.filter((item) => item.status === "open") : changedItems(input.args, goal);
	return {
		title: titleOf(goal, gaps ? "the final check found gaps" : undefined),
		summary: [...reasonNodes(goal), ...listNodes("changed", shown, CHANGED_MAX, CHANGED_MAX_BYTES)],
		body: goalBody(goal),
	};
};

/** A goal's host message: its details hold what happened and the goal; without them only its first line shows. */
export const presentGoalMessage: MessagePresenter = (message) => {
	const goal = goalOf(message.details);
	if (!goal) {
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
		return { title: [{ text: LABEL, bold: true }], body: [textNode("text", oneLine(text.split("\n", 1)[0] ?? ""))] };
	}
	const event = (message.details as { event?: GoalEvent }).event;
	return {
		title: titleOf(goal, event === "resume" ? "resumed" : undefined),
		summary: [objectiveNode(goal), ...reasonNodes(goal)],
		body: goalBody(goal),
	};
};
