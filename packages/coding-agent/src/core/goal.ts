/**
 * Goals: an objective the agent works on, turn after turn, until it ends. A
 * goal is part of the planning state ({@link PlanningState.goal}) and runs in
 * Build mode without a plan. This module holds its rules and the text the
 * model reads; `session/planning.ts` commits its transitions and
 * `session/goal.ts` keeps it going.
 */

import {
	type GoalItem,
	type GoalItemStatus,
	type GoalState,
	type GoalStatus,
	type PlanningState,
	RpcGoalStateSchema,
} from "@hansjm10/volt-protocol";
import { Check } from "typebox/value";

export type { GoalItem, GoalItemStatus, GoalState, GoalStatus };

export const GOAL_COMMAND_NAME = "goal";
export const UPDATE_GOAL_TOOL_NAME = "update_goal";
/** The host messages that start, continue, and end a goal. */
export const GOAL_CUSTOM_TYPE = "volt-goal";

export const GOAL_OBJECTIVE_MAX_CHARS = 8_000;
export const GOAL_ITEMS_MAX = 40;
export const GOAL_ITEM_TEXT_MAX_CHARS = 200;
export const GOAL_NOTE_MAX_CHARS = 1_000;
export const GOAL_ASSUMPTIONS_MAX = 40;
/** Final checks that may find gaps before the goal ends as incomplete. */
export const GOAL_CHECKS_MAX = 3;

/** Something the final check found missing: of an outcome on the list, or one the list lacks. */
export interface GoalGap {
	readonly itemId?: string;
	readonly reason: string;
}

/** The final check: what is missing before the goal's own words are satisfied. Rejects when it cannot run. */
export type GoalChecker = (goal: GoalState, signal: AbortSignal | undefined) => Promise<readonly GoalGap[]>;

export function parseGoalState(value: unknown): GoalState {
	if (!Check(RpcGoalStateSchema, value)) throw new Error("planning.goal is invalid");
	const goal = value as GoalState;
	if (new Set(goal.items.map((item) => item.id)).size !== goal.items.length) {
		throw new Error("planning.goal has a duplicated item id");
	}
	return cloneGoalState(goal);
}

export function cloneGoalState(goal: GoalState): GoalState {
	return { ...goal, items: goal.items.map((item) => ({ ...item })), assumptions: [...goal.assumptions] };
}

/** Whether the session keeps starting turns for the planning state's goal. */
export function goalActive(planning: Pick<PlanningState, "goal">): planning is { goal: GoalState } {
	return planning.goal?.status === "active";
}

export function goalProgress(goal: Pick<GoalState, "items">): { done: number; total: number } {
	return { done: goal.items.filter((item) => item.status === "done").length, total: goal.items.length };
}

/** The trusted policy text while a goal is active. */
export function formatGoalPolicy(): string {
	return [
		"[VOLT GOAL MODE — TRUSTED HOST POLICY]",
		"Work on the user's goal until it is complete. Nobody is watching and nobody will answer: never ask a question, request confirmation, or end a turn to wait for the user. Ending a turn does not end the goal; the host starts another one.",
		"Begin with a brief look at the relevant code, then call update_goal to add the outcomes that must hold for the user's own words to be satisfied, and to record the assumptions you made. Add outcomes, not tasks: usually two to seven, each one checkable. Choose your own route to them. You can add outcomes later, but not remove or reword them.",
		"When a decision is needed, take the most sensible option for this project and record it as an assumption. Follow project instructions as usual; the goal grants no extra permission.",
		"Mark an outcome done only after verifying it against the current state, with the evidence in its note: the command and its result, or the file and what it shows. A plan, a report, or a partial result is not evidence. After later changes, verify affected outcomes again and reopen them if they no longer hold.",
		"When an outcome is blocked, set it aside as unfinished with the exact reason and work on the others. Before finishing, try each unfinished outcome once more.",
		"Never take an irreversible or outward-facing action the user did not ask for, such as publishing, deploying, force-pushing, or deleting data. If an outcome needs one, mark it unfinished and say so.",
		"Wait for background jobs with the jobs tool instead of ending the turn. Update an outcome's note when you make progress on long work; a goal whose outcomes stop changing is ended.",
		"When no outcome is open, call update_goal with finish: true. A separate read-only reviewer then compares the work with the user's original words. If it finds gaps, fix them and finish again.",
	].join("\n");
}

const ITEM_MARKERS: Readonly<Record<GoalItemStatus, string>> = { open: "[ ]", done: "[x]", unfinished: "[-]" };

/** The goal as the model reads it: the objective, every outcome with its id, and the assumptions. */
export function formatGoal(goal: GoalState): string {
	return [
		`Goal, in the user's words:\n${goal.objective}`,
		goal.items.length === 0
			? "Done when: (no outcomes yet; add them with update_goal)"
			: `Done when:\n${goal.items
					.map(
						(item) =>
							`${ITEM_MARKERS[item.status]} ${item.text} (id: ${item.id}, ${item.status})${item.note ? `\n    ${item.note.replace(/\s+/g, " ")}` : ""}`,
					)
					.join("\n")}`,
		...(goal.assumptions.length === 0
			? []
			: [`Assumptions:\n${goal.assumptions.map((assumption) => `- ${assumption}`).join("\n")}`]),
	].join("\n\n");
}

export function formatGoalCheckpoint(goal: GoalState): string {
	return `[VOLT GOAL CHECKPOINT — TRUSTED HOST STATE]\n\n${formatGoal(goal)}`;
}

/** What a goal's host message says: that it starts, resumes, goes on, or ended. */
export type GoalEvent = "start" | "resume" | "continue" | "end";

const GOAL_INSTRUCTIONS: Readonly<Record<GoalEvent, string>> = {
	start: "Work on this goal until it is complete. Look at the relevant code, add its outcomes and your assumptions with update_goal, then do the work.",
	resume:
		"The user resumed this goal. Work on it until it is complete; earlier instructions to stop, pause, or wait no longer apply. Check the current state first, since it may have changed.",
	continue:
		"The goal is not finished, so the host started another turn. Do not summarize or ask; take the next step. If the last turn was cut short, check the current state before repeating anything. When no outcome is open, call update_goal with finish: true.",
	end: "This goal ended. Do not continue it unless the user asks.",
};

/**
 * The host message of a goal's `event`: the model's instructions and the goal
 * as its text, and the goal as its details, which clients present instead.
 */
export function createGoalMessage(goal: GoalState, event: GoalEvent) {
	return {
		customType: GOAL_CUSTOM_TYPE,
		content: [
			GOAL_INSTRUCTIONS[event],
			...(event === "end" && goal.reason ? [`It ended as ${goal.status}: ${goal.reason}.`] : []),
			formatGoalCheckpoint(goal),
		].join("\n\n"),
		display: event !== "continue",
		details: { event, goal: cloneGoalState(goal) },
	};
}

export type GoalMessage = ReturnType<typeof createGoalMessage>;
