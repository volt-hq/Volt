/**
 * The rules of a goal ({@link GoalState}), an objective the agent works on
 * turn after turn until it ends: how each transition changes it, and the
 * checkpoint the model reads. Everything here is pure: `planning.ts` parses a
 * goal as part of the planning state, and `session/planning.ts` commits its
 * transitions.
 */

import { randomUUID } from "node:crypto";
import type { GoalState } from "@hansjm10/volt-protocol";
import { RPC_GOAL_OBJECTIVE_MAX_CHARS } from "@hansjm10/volt-protocol/wire-limits";

export type { GoalState };

/** A new active goal of session `sessionId`. The objective stays exactly as the user wrote it. */
export function createGoal(objective: string, sessionId: string): GoalState {
	if (objective.trim().length === 0) throw new Error("A goal needs an objective");
	const length = [...objective].length;
	if (length > RPC_GOAL_OBJECTIVE_MAX_CHARS) {
		throw new Error(
			`A goal's objective has at most ${RPC_GOAL_OBJECTIVE_MAX_CHARS} characters; this one has ${length}`,
		);
	}
	return { id: randomUUID(), sessionId, objective, status: "active", items: [], assumptions: [], checks: 0 };
}

/** A stopped or incomplete goal, active again in session `sessionId` with its list. */
export function resumedGoal(goal: GoalState | undefined, sessionId: string): GoalState {
	if (goal === undefined) throw new Error("There is no goal to resume");
	if (goal.status === "active" || goal.status === "complete") {
		throw new Error(`Only a stopped or incomplete goal can be resumed; this one is ${goal.status}`);
	}
	const { reason: _reason, ...kept } = goal;
	return { ...kept, sessionId, status: "active", checks: 0 };
}

/** The goal stopped, or undefined when it is not active or is another than `goalId`. */
export function stoppedGoal(goal: GoalState | undefined, goalId?: string): GoalState | undefined {
	if (goal?.status !== "active" || (goalId !== undefined && goal.id !== goalId)) return undefined;
	return { ...goal, status: "stopped" };
}

/** The goal ended as incomplete for `reason`, or undefined when it is not active. */
export function incompleteGoal(goal: GoalState | undefined, reason: string): GoalState | undefined {
	if (reason.trim().length === 0) throw new Error("A goal that ends as incomplete needs a reason");
	if (goal?.status !== "active") return undefined;
	return { ...goal, status: "incomplete", reason };
}

export function cloneGoalState(goal: GoalState): GoalState {
	return { ...goal, items: goal.items.map((item) => ({ ...item })), assumptions: [...goal.assumptions] };
}

/**
 * The goal as the model reads it. The goal's id, session, status, and `checks`
 * stay out, so that the text changes only when the objective, an outcome, or an
 * assumption does.
 */
export function formatGoalCheckpoint(goal: GoalState): string {
	const line = (text: string): string => text.replace(/\s+/g, " ");
	const outcomes = goal.items.map(
		(item) => `- [${item.status}] ${line(item.text)}${item.note ? ` — ${line(item.note)}` : ""} (id: ${item.id})`,
	);
	return [
		"[VOLT GOAL CHECKPOINT — TRUSTED HOST STATE]",
		`Objective, in the user's words:\n${goal.objective}`,
		`Outcomes:\n${outcomes.length === 0 ? "(No outcomes yet.)" : outcomes.join("\n")}`,
		...(goal.assumptions.length === 0
			? []
			: [`Assumptions:\n${goal.assumptions.map((assumption) => `- ${line(assumption)}`).join("\n")}`]),
	].join("\n\n");
}
