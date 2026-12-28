import type { ToolResultMessage } from "@hansjm10/volt-ai";
import type { GoalItem, GoalItemStatus } from "@hansjm10/volt-protocol";
import {
	RPC_GOAL_ASSUMPTIONS_MAX,
	RPC_GOAL_ITEM_TEXT_MAX_CHARS,
	RPC_GOAL_ITEMS_MAX,
	RPC_GOAL_NOTE_MAX_CHARS,
} from "@hansjm10/volt-protocol/wire-limits";
import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { formatGoalList, GOAL_CHECKS_MAX, type GoalState, type GoalUpdate } from "../goal.ts";
import type { GoalCheckProgress, GoalCheckProgressCallback } from "../goal-check.ts";
import type { PlanningState } from "../planning.ts";
import type { GoalFinish } from "../session/planning.ts";
import type { SessionUsageTotals } from "../session-usage.ts";
import { count, ellipsize, oneLine } from "./present-utils.ts";

// The limits are only described here. The goal's parser enforces them, so that a call over one is a rejection the
// model corrects.
const updateGoalSchema = Type.Object(
	{
		add: Type.Optional(
			Type.Array(Type.String(), {
				description: `New outcomes that must hold for the objective to be met, each checkable and at most ${RPC_GOAL_ITEM_TEXT_MAX_CHARS} characters; a goal has at most ${RPC_GOAL_ITEMS_MAX}. They get the next running numbers as ids and cannot be removed or reworded`,
			}),
		),
		update: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ description: "The outcome's id; an outcome added in the same call may be named" }),
						status: Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("unfinished")], {
							description:
								"done: verified against the current state; unfinished: blocked and set aside; open: still to do, or to do again",
						}),
						note: Type.Optional(
							Type.String({
								description: `Replaces the outcome's note, in at most ${RPC_GOAL_NOTE_MAX_CHARS} characters. Required for done, as the evidence, such as the command and its result, and for unfinished, as the exact reason`,
							}),
						),
					},
					{ additionalProperties: false },
				),
				{ description: "New status and note of outcomes, each named once" },
			),
		),
		assumptions: Type.Optional(
			Type.Array(Type.String(), {
				description: `New decisions made instead of asking the user, each at most ${RPC_GOAL_NOTE_MAX_CHARS} characters; a goal has at most ${RPC_GOAL_ASSUMPTIONS_MAX}`,
			}),
		),
		finish: Type.Optional(
			Type.Boolean({
				description:
					"Finish the goal once this call's other changes are made; refused while an outcome is open. A separate read-only check then ends the goal, or opens the outcomes it found gaps in",
			}),
		),
	},
	{ additionalProperties: false },
);

/** Longest error shown for a failed call, including a check that never started. */
export const GOAL_ERROR_MAX_CHARS = 2_000;

/** Facts the result's goal alone cannot tell us. A reopened outcome has lost its accepted status and note. */
export interface GoalFinishReport {
	edits: { id: string; kind: "added" | "updated" | "note"; status: GoalItemStatus }[];
	assumptions: number;
	newRequirements: string[];
	failure?: { reason: string; active: boolean };
}

/** On failure the goal is the list accepted for checking, even if another goal has since taken its place. */
export type UpdateGoalDetails = PlanningState & { check?: SessionUsageTotals; finish?: GoalFinishReport };

/**
 * Whether a tool result is of the `update_goal` call that ended its goal, which the closing report answers. A failed
 * check is an error, and one that found gaps before the last allowed check left the goal active.
 */
export function endedGoal(message: Pick<ToolResultMessage, "toolName" | "isError" | "details">): boolean {
	if (message.toolName !== "update_goal" || message.isError) return false;
	const details = message.details as Partial<UpdateGoalDetails> | undefined;
	return details?.check !== undefined && details.goal !== undefined && details.goal.status !== "active";
}

export interface GoalToolController {
	getPlanningState(): PlanningState;
	/** Change the active goal's list; resolves with the goal once it commits. */
	updateGoal(change: GoalUpdate): Promise<GoalState>;
	/** Have the goal checked, and commit what the check decided if the goal is still active then. */
	finishGoal(goal: GoalState, signal?: AbortSignal, onProgress?: GoalCheckProgressCallback): Promise<GoalFinish>;
}

const CLOSING_REPORT =
	"Write the closing report for the user now: what was done and what shows it, the assumptions you made, and anything left unfinished with its reason.";

/** Outcomes cannot be removed or reworded, and assumptions can only be appended. */
function finishReport(before: GoalState, accepted: GoalState, checked?: GoalState): GoalFinishReport {
	const prior = new Map(before.items.map((item) => [item.id, item]));
	const edits: GoalFinishReport["edits"] = [];
	for (const { id, status, note } of accepted.items) {
		const was = prior.get(id);
		if (!was) edits.push({ id, status, kind: "added" });
		else if (was.status !== status) edits.push({ id, status, kind: "updated" });
		else if (was.note !== note) edits.push({ id, status, kind: "note" });
	}
	const listed = new Set(accepted.items.map((item) => item.id));
	return {
		edits,
		assumptions: accepted.assumptions.length - before.assumptions.length,
		newRequirements: checked?.items.flatMap(({ id }) => (listed.has(id) ? [] : [id])) ?? [],
	};
}

/** Both audiences see the accepted edits separately from what the checker subsequently reopened or added. */
export function savedSummary({ edits, assumptions }: GoalFinishReport): string {
	const parts: string[] = [];
	for (const kind of ["added", "updated", "note"] as const) {
		const group = edits.filter((edit) => edit.kind === kind);
		if (!group.length) continue;
		const label = kind === "note" ? `${count(group.length, "note")} updated` : `${group.length} ${kind}`;
		const ids = group.map(({ id, status }) =>
			kind === "note" ? `#${id}` : `#${id} ${status === "unfinished" ? "blocked" : status}`,
		);
		parts.push(`${label} (${ids.join(", ")})`);
	}
	if (assumptions) parts.push(count(assumptions, "assumption"));
	return parts.length ? `Saved: ${parts.join(" · ")}` : "No edits or assumptions saved";
}

/** A finish cannot start with open outcomes. Old results did not record which open IDs the check added. */
export function goalFinding(item: GoalItem, report?: GoalFinishReport): string | undefined {
	if (item.status === "done") return undefined;
	if (item.status === "unfinished") return "Still blocked";
	if (!report) return "Open";
	return report.newRequirements.includes(item.id) ? "New requirement" : "Reopened";
}

/** A clean check after earlier gaps still leaves the historical count on the goal. */
export function foundGaps(goal: GoalState): boolean {
	return goal.items.some((item) => item.status === "open");
}

/** The model-only block of a finishing call, separate from its canonical list on success. */
export function formatCheck(goal: GoalState, report: GoalFinishReport): string {
	const saved = savedSummary(report);
	if (report.failure) {
		const { reason, active } = report.failure;
		const changed = new Set(report.edits.map((edit) => edit.id));
		return [
			`Final check: no verdict was reached. Reason: ${reason}`,
			`The goal was not finished. ${active ? "It stays active" : "It is no longer active"}.`,
			saved,
			...goal.items.filter((item) => changed.has(item.id)).map(formatOutcome),
			...goal.assumptions
				.slice(goal.assumptions.length - report.assumptions)
				.map((text) => `Assumption: ${oneLine(text, Infinity)}`),
		].join("\n");
	}
	const lines = [foundGaps(goal) ? "The final check found gaps." : "The final check found no gaps.", saved];
	for (const item of goal.items) {
		const finding = goalFinding(item, report);
		if (finding) lines.push(`${finding} ${formatOutcome(item)}`);
	}
	if (goal.status === "active") {
		lines.push(
			`This was check ${goal.checks} of ${GOAL_CHECKS_MAX} that found gaps; the last one ends the goal as incomplete. Address the open outcomes above, then finish again with update_goal when none is open.`,
		);
	} else {
		lines.push(
			goal.status === "complete" ? "The goal is complete." : `The goal ended as incomplete: ${goal.reason}.`,
			CLOSING_REPORT,
		);
	}
	return lines.join("\n");
}

function formatOutcome(item: GoalItem): string {
	return `#${item.id}: ${oneLine(item.text, Infinity)}${item.note ? ` — ${oneLine(item.note, Infinity)}` : ""}`;
}

export function createUpdateGoalToolDefinition(
	controller: GoalToolController,
): ToolDefinition<typeof updateGoalSchema, UpdateGoalDetails | GoalCheckProgress> {
	return {
		name: "update_goal",
		label: "update goal",
		description:
			"Keep the active goal's list current: add the outcomes that must hold, set their status with the evidence or the reason, and record assumptions. The changes apply as a whole or not at all, and the call returns the whole list. Outcomes cannot be removed or reworded. Once no outcome is open, set finish to have the goal checked and ended.",
		promptSnippet: "Record the active goal's outcomes, their evidence, and assumptions",
		parameters: updateGoalSchema,
		// Later calls of the response must see the goal it commits.
		executionMode: "sequential",
		async execute(_toolCallId, input, signal, onUpdate) {
			const before = input.finish ? controller.getPlanningState().goal : undefined;
			const goal = await controller.updateGoal(input);
			if (!input.finish) {
				return {
					content: [{ type: "text", text: formatGoalList(goal) }],
					details: controller.getPlanningState(),
					isError: false,
				};
			}
			const progress = onUpdate && ((details: GoalCheckProgress) => onUpdate({ content: [], details }));
			const finished = await controller.finishGoal(goal, signal, progress).catch((error: unknown) => ({
				usage: undefined,
				failure: error instanceof Error ? error.message : String(error),
			}));
			// updateGoal refuses a call without an active goal before any check can start.
			const finish = finishReport(before!, goal, "goal" in finished ? finished.goal : undefined);
			if ("failure" in finished) {
				const current = controller.getPlanningState().goal;
				const active = current?.id === goal.id && current.status === "active";
				const reason = finished.failure.trim().replace(/^no verdict was reached\.\s*/i, "") || "unknown error";
				finish.failure = { reason: ellipsize(reason, GOAL_ERROR_MAX_CHARS), active };
				return {
					content: [{ type: "text", text: formatCheck(goal, finish) }],
					details: { mode: "build", plan: null, goal, finish, ...(finished.usage && { check: finished.usage }) },
					isError: true,
				};
			}
			// The goal as the check left it, whatever happened to it since.
			const ended = finished.goal.status !== "active";
			return {
				content: [
					{ type: "text", text: formatGoalList(finished.goal) },
					{ type: "text", text: formatCheck(finished.goal, finish) },
				],
				details: { mode: "build", plan: null, goal: finished.goal, finish, check: finished.usage },
				isError: false,
				...(ended ? { disposition: "final_response" as const } : {}),
			};
		},
	};
}
