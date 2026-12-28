import type { ToolResultMessage } from "@hansjm10/volt-ai";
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

/** The planning state after the call and, when it finished the goal, what the check's session used. */
export type UpdateGoalDetails = PlanningState & { check?: SessionUsageTotals };

/**
 * Whether a tool result is of the `update_goal` call that ended its goal, which the closing report answers. A failed
 * check is an error, and one that found gaps left the goal active.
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

/** What a check decided about the goal it left, as the model reads it after the list. */
function formatCheck(goal: GoalState): string {
	if (goal.status === "complete") return `The final check found no gaps, and the goal is complete. ${CLOSING_REPORT}`;
	if (goal.status === "incomplete") return `The goal ended as incomplete: ${goal.reason}. ${CLOSING_REPORT}`;
	return `The final check found gaps. Each is an open outcome above, with what is missing as its note: close them, then finish again. This was check ${goal.checks} of ${GOAL_CHECKS_MAX} that found gaps; the last one ends the goal as incomplete.`;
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
			if ("failure" in finished) {
				const planning = controller.getPlanningState();
				const active = planning.goal?.id === goal.id && planning.goal.status === "active";
				const text = `The goal was not finished: ${finished.failure}. ${active ? "It stays active" : "It is no longer active"}, and what this call changed in its list was kept.`;
				return {
					content: [{ type: "text", text }],
					details: { ...planning, ...(finished.usage && { check: finished.usage }) },
					isError: true,
				};
			}
			// The goal as the check left it, whatever happened to it since.
			const ended = finished.goal.status !== "active";
			return {
				content: [
					{ type: "text", text: formatGoalList(finished.goal) },
					{ type: "text", text: formatCheck(finished.goal) },
				],
				details: { mode: "build", plan: null, goal: finished.goal, check: finished.usage },
				isError: false,
				...(ended ? { disposition: "final_response" as const } : {}),
			};
		},
	};
}
