/**
 * The rules of a goal ({@link GoalState}), an objective the agent works on
 * turn after turn until it ends: how each transition and each `update_goal`
 * call changes it, the policy its requests run under, and the checkpoint the
 * model reads. Everything here is pure: `planning.ts` parses a goal as part of
 * the planning state, and `session/planning.ts` commits its changes.
 */

import { randomUUID } from "node:crypto";
import type { JsonValue } from "@hansjm10/volt-ai";
import type { GoalItemStatus, GoalState, PlanningState } from "@hansjm10/volt-protocol";
import { RPC_GOAL_OBJECTIVE_MAX_CHARS } from "@hansjm10/volt-protocol/wire-limits";
import type { CustomMessage } from "./messages.ts";
import { ToolRejectionError } from "./tool-rejection.ts";

export type { GoalState };

/** The final checks that may find gaps: the last of them ends the goal as incomplete. */
export const GOAL_CHECKS_MAX = 3;
/** The custom type of the host messages that start, resume, continue, and end a goal. */
export const GOAL_CUSTOM_TYPE = "volt-goal";
/** The message that has the model go on with an active goal. The checkpoint and the results after it hold the goal. */
export const GOAL_CONTINUE_TEXT = [
	"[VOLT GOAL — TRUSTED HOST MESSAGE]",
	"The goal is still active, and the last turn ended without finishing it. Go on with it: add its outcomes if it has none, work on the open ones, and call update_goal with finish: true once none is open. Check the current state before you repeat anything: what an interrupted turn started may have finished meanwhile. A goal whose turns change nothing in it ends as incomplete.",
].join("\n");

/** What one `update_goal` call changes. Outcomes can be added, but not removed or reworded. */
export interface GoalUpdate {
	/** Texts of new outcomes. */
	add?: readonly string[];
	/** The new status and note of outcomes, which may be ones `add` adds. */
	update?: ReadonlyArray<{ id: string; status: GoalItemStatus; note?: string }>;
	assumptions?: readonly string[];
	/** Have the goal checked after these changes, which end it unless the check finds gaps. */
	finish?: boolean;
}

/** What a final check found missing: a listed outcome that does not hold, by `id`, or the text of one the list lacks. */
export interface GoalGap {
	id?: string;
	outcome?: string;
	note: string;
}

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

/**
 * The goal with `change` applied: first the new outcomes, then the updates,
 * then the assumptions. An outcome or assumption that is listed already is not
 * added again, so a repeated call changes nothing. The limits are the
 * parser's: `parsePlanningState` still has to accept the result.
 */
export function updatedGoal(goal: GoalState, change: GoalUpdate): GoalState {
	const { items, assumptions, ...rest } = cloneGoalState(goal);
	for (const text of change.add ?? []) {
		if (items.some((item) => oneLine(item.text) === oneLine(text))) continue;
		items.push({ id: `${items.length + 1}`, text: text.trim(), status: "open" });
	}
	const updated = new Set<string>();
	for (const { id, status, note: writtenNote } of change.update ?? []) {
		const index = items.findIndex((item) => item.id === id);
		const item = items[index];
		if (!item) throw new ToolRejectionError(`the goal has no outcome with id ${JSON.stringify(id)}`);
		if (updated.has(id)) throw new ToolRejectionError(`the call updates outcome ${id} twice`);
		updated.add(id);
		const note = writtenNote?.trim();
		if (!note && status !== "open") {
			throw new ToolRejectionError(
				status === "done"
					? `outcome ${id} can be done only with the evidence as its note in this call`
					: `outcome ${id} can be unfinished only with the reason as its note in this call`,
			);
		}
		// Evidence and reasons belong to the status they were given for, so an earlier note is never kept.
		items[index] = { id, text: item.text, status, ...(note ? { note } : {}) };
	}
	for (const assumption of change.assumptions ?? []) {
		if (assumptions.some((listed) => oneLine(listed) === oneLine(assumption))) continue;
		assumptions.push(assumption.trim());
	}
	return { ...rest, items, assumptions };
}

/** Refuse to finish a goal that has no outcomes, or one that is still open. */
export function assertFinishable(goal: GoalState): void {
	if (goal.items.length === 0) {
		throw new ToolRejectionError("a goal without outcomes cannot be finished; add those that must hold first");
	}
	const open = goal.items.flatMap((item) => (item.status === "open" ? [item.id] : []));
	if (open.length > 0) {
		throw new ToolRejectionError(
			`the goal cannot be finished while outcomes are open (${open.map((id) => `id ${id}`).join(", ")})`,
		);
	}
}

/**
 * The goal after a final check. Without gaps it ends: complete when every outcome is done, else incomplete. With gaps
 * each one's outcome is open again, added when the list lacks it, and the goal goes on until its
 * {@link GOAL_CHECKS_MAX}th such check, which ends it as incomplete.
 */
export function checkedGoal(goal: GoalState, gaps: readonly GoalGap[]): GoalState {
	if (gaps.length === 0) {
		const unfinished = goal.items.filter((item) => item.status !== "done").length;
		if (unfinished === 0) return { ...cloneGoalState(goal), status: "complete" };
		const reason = `${unfinished} of ${goal.items.length} outcomes could not be finished`;
		return { ...cloneGoalState(goal), status: "incomplete", reason };
	}
	for (const { id, outcome, note } of gaps) {
		if ((id === undefined) === (outcome === undefined)) {
			throw new ToolRejectionError("a gap names either the id of a listed outcome or the text of a missing one");
		}
		if (note.trim().length === 0) throw new ToolRejectionError("a gap needs a note that says what is missing");
	}
	const grown = updatedGoal(goal, { add: gaps.flatMap(({ outcome }) => outcome ?? []) });
	const reopened = updatedGoal(grown, {
		update: gaps.map(({ id, outcome, note }) => ({
			// `grown` lists every missing outcome, under the id of an equal one it had already.
			id: id ?? grown.items.find((item) => oneLine(item.text) === oneLine(outcome!))!.id,
			status: "open",
			note,
		})),
	});
	const checks = goal.checks + 1;
	return checks < GOAL_CHECKS_MAX
		? { ...reopened, checks }
		: { ...reopened, checks, status: "incomplete", reason: `${checks} final checks found gaps` };
}

export function cloneGoalState(goal: GoalState): GoalState {
	return { ...goal, items: goal.items.map((item) => ({ ...item })), assumptions: [...goal.assumptions] };
}

/**
 * The trusted policy text of an active goal's requests. It is part of the
 * cached prompt prefix, so it is the same whatever the goal's list holds.
 */
export function formatGoalPolicy(): string {
	return [
		"[VOLT GOAL MODE — TRUSTED HOST POLICY]",
		"Work on the goal's objective without the user. Nobody will answer: never ask a question, request confirmation, or end a turn to wait for the user.",
		"When the goal has no outcomes yet, begin with a brief look at the relevant code. Then call update_goal to add the outcomes that must hold for the objective to be met in the user's own words, and the assumptions you make. Add outcomes, not tasks: usually two to seven, each one checkable. You can add more later, but no outcome can be removed or reworded.",
		"When the goal already has outcomes, go on with that list, and add an outcome only when the objective needs one the list lacks.",
		"When something needs a decision, decide instead of asking: take the most sensible option for this project and record it as an assumption.",
		"Project instructions still apply, and the goal grants no extra permission.",
		"Mark an outcome done only after verifying it against the current state, with the evidence as its note: the command and its result, or the file and what it shows. After later changes, verify the outcomes they affect again, and reopen those that no longer hold.",
		"When an outcome is blocked, set it aside as unfinished with the exact reason and work on the others. Once no other outcome is open, try each one you set aside once more.",
		"Take no irreversible or outward-facing action the user did not ask for, such as publishing, deploying, force-pushing, or deleting data. An outcome that needs one is blocked.",
		"Wait for background jobs with the jobs tool instead of ending the turn.",
		"When no outcome is open, call update_goal with finish: true. A separate read-only check then compares the goal with the current state. Close the gaps it reports, which are open outcomes again, and finish again.",
	].join("\n");
}

function oneLine(text: string): string {
	return text.trim().replace(/\s+/g, " ");
}

const CHECKPOINT_HEADING = "[VOLT GOAL CHECKPOINT — TRUSTED HOST STATE]\n\nObjective, in the user's words:\n";
const OUTCOMES_HEADING = "Outcomes:\n";
const OUTCOMES_BOUNDARY = `\n\n${OUTCOMES_HEADING}`;
const NO_OUTCOMES = "(No outcomes yet.)";
const OUTCOME_LINE = /^- \[(?:open|done|unfinished)\] \S.* \(id: \S+\)$/;
const ASSUMPTIONS_HEADING = "Assumptions:";

function formatObjective(objective: string): string {
	return `${CHECKPOINT_HEADING}${objective}`;
}

/**
 * The goal as the model reads it. The goal's id, session, status, and `checks`
 * stay out, so that the text changes only when the objective, an outcome, or an
 * assumption does.
 */
export function formatGoalCheckpoint(goal: GoalState): string {
	return `${formatObjective(goal.objective)}\n\n${formatGoalList(goal)}`;
}

/** Whether `text` is a goal checkpoint, as the message that starts or resumes a goal is. */
export function isGoalCheckpoint(text: string): boolean {
	return text.startsWith(CHECKPOINT_HEADING);
}

/** Whether `text` is a goal checkpoint with this objective, whatever its list was. */
export function isCheckpointOfObjective(text: string, objective: string): boolean {
	return text.startsWith(`${formatObjective(objective)}${OUTCOMES_BOUNDARY}`);
}

/** The user's words for display, only when the whole checkpoint is recognizable. */
export function goalCheckpointObjective(text: string): string | undefined {
	if (!isGoalCheckpoint(text)) return undefined;
	// The objective can contain its own Outcomes section. The host's list has one line per item.
	const end = text.lastIndexOf(OUTCOMES_BOUNDARY);
	if (end <= CHECKPOINT_HEADING.length) return undefined;
	const objective = text.slice(CHECKPOINT_HEADING.length, end);
	if (!objective.trim()) return undefined;

	const [outcomes, assumptions, extra] = text.slice(end + OUTCOMES_BOUNDARY.length).split("\n\n", 3);
	if (extra !== undefined) return undefined;
	if (outcomes !== NO_OUTCOMES && !outcomes.split("\n").every((line) => OUTCOME_LINE.test(line))) return undefined;
	if (assumptions !== undefined) {
		const [heading, ...items] = assumptions.split("\n");
		if (heading !== ASSUMPTIONS_HEADING || items.length === 0 || !items.every((line) => /^- \S/.test(line))) {
			return undefined;
		}
	}
	return objective;
}

/** The part of the checkpoint the model can change: every outcome on a line, and the assumptions. */
export function formatGoalList(goal: Pick<GoalState, "items" | "assumptions">): string {
	const outcomes = goal.items.map(
		(item) =>
			`- [${item.status}] ${oneLine(item.text)}${item.note ? ` — ${oneLine(item.note)}` : ""} (id: ${item.id})`,
	);
	return [
		`${OUTCOMES_HEADING}${outcomes.length === 0 ? NO_OUTCOMES : outcomes.join("\n")}`,
		...(goal.assumptions.length === 0
			? []
			: [`${ASSUMPTIONS_HEADING}\n${goal.assumptions.map((assumption) => `- ${oneLine(assumption)}`).join("\n")}`]),
	].join("\n\n");
}

/** How many of the goal's outcomes are done, as `2/5`; undefined while it has none. */
export function goalProgress({ items }: Pick<GoalState, "items">): string | undefined {
	return items.length === 0 ? undefined : `${items.filter((item) => item.status === "done").length}/${items.length}`;
}

/**
 * A host message about the goal. One that starts, resumes, or ends a goal carries it as it is then: the user sees that
 * goal's card, and the model reads `content`. Without a goal only the model gets the message.
 */
export function createGoalMessage(content: string, goal?: GoalState): CustomMessage {
	const details = goal && ({ mode: "build", plan: null, goal: cloneGoalState(goal) } satisfies PlanningState);
	return {
		role: "custom",
		customType: GOAL_CUSTOM_TYPE,
		content,
		display: goal !== undefined,
		...(details === undefined ? {} : { details: details as unknown as JsonValue }),
		timestamp: Date.now(),
	};
}

/** What the user and the model read when the host stopped or ended a goal: `what` happened, and how it goes on. */
export function formatGoalEnd(what: string): string {
	return `${what}\n\n/goal resumes it.`;
}
