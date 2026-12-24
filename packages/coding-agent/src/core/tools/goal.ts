import {
	RPC_GOAL_ASSUMPTIONS_MAX,
	RPC_GOAL_ITEM_TEXT_MAX_CHARS,
	RPC_GOAL_ITEMS_MAX,
	RPC_GOAL_NOTE_MAX_CHARS,
} from "@hansjm10/volt-protocol/wire-limits";
import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { formatGoalList, type GoalState, type GoalUpdate } from "../goal.ts";
import type { PlanningState } from "../planning.ts";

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
	},
	{ additionalProperties: false },
);

export interface GoalToolController {
	getPlanningState(): PlanningState;
	/** Change the active goal's list; resolves with the goal once it commits. */
	updateGoal(change: GoalUpdate): Promise<GoalState>;
}

export function createUpdateGoalToolDefinition(
	controller: GoalToolController,
): ToolDefinition<typeof updateGoalSchema, PlanningState> {
	return {
		name: "update_goal",
		label: "update goal",
		description:
			"Keep the active goal's list current: add the outcomes that must hold, set their status with the evidence or the reason, and record assumptions. The call applies as a whole or not at all, and returns the whole list. Outcomes cannot be removed or reworded.",
		promptSnippet: "Record the active goal's outcomes, their evidence, and assumptions",
		parameters: updateGoalSchema,
		// Later calls of the response must see the goal it commits.
		executionMode: "sequential",
		async execute(_toolCallId, input) {
			const goal = await controller.updateGoal(input);
			return {
				content: [{ type: "text", text: formatGoalList(goal) }],
				details: controller.getPlanningState(),
				isError: false,
			};
		},
	};
}
