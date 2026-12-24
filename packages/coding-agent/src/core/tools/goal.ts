import { type Static, Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import {
	formatGoal,
	GOAL_ASSUMPTIONS_MAX,
	GOAL_ITEM_TEXT_MAX_CHARS,
	GOAL_ITEMS_MAX,
	GOAL_NOTE_MAX_CHARS,
	type GoalGap,
	type GoalState,
	UPDATE_GOAL_TOOL_NAME,
} from "../goal.ts";
import type { PlanningState } from "../planning.ts";
import { presentUpdateGoal } from "./goal-presenters.ts";

const updateGoalSchema = Type.Object(
	{
		add: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: GOAL_ITEM_TEXT_MAX_CHARS }), {
				maxItems: GOAL_ITEMS_MAX,
				description:
					"Outcomes that must hold before the goal is complete, each one checkable. They stay on the list.",
			}),
		),
		update: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String({ minLength: 1, description: "The outcome's id" }),
						status: Type.Union([Type.Literal("open"), Type.Literal("done"), Type.Literal("unfinished")], {
							description: "unfinished: set aside, because it cannot be finished without the user",
						}),
						note: Type.Optional(
							Type.String({
								minLength: 1,
								maxLength: GOAL_NOTE_MAX_CHARS,
								description:
									"done: the evidence, such as the command and its result. unfinished: the exact reason. open: progress so far",
							}),
						),
					},
					{ additionalProperties: false },
				),
				{ maxItems: GOAL_ITEMS_MAX },
			),
		),
		assumptions: Type.Optional(
			Type.Array(Type.String({ minLength: 1, maxLength: GOAL_NOTE_MAX_CHARS }), {
				maxItems: GOAL_ASSUMPTIONS_MAX,
				description: "New decisions you made instead of asking the user",
			}),
		),
		finish: Type.Optional(
			Type.Boolean({
				description: "Run the final check. Only when no outcome is open; call it without other tools",
			}),
		),
	},
	{ additionalProperties: false },
);

export type UpdateGoalInput = Static<typeof updateGoalSchema>;

/** Goal mutations resolve after the new planning state commits. */
export interface GoalToolController {
	getPlanningState(): PlanningState;
	/**
	 * Commit an update of the active goal. With `finish`, also run the final
	 * check and commit its outcome; `gaps` are what it found.
	 */
	updateGoal(
		input: UpdateGoalInput,
		signal: AbortSignal | undefined,
		onCheck: () => void,
	): Promise<{ goal: GoalState; gaps?: readonly GoalGap[] }>;
}

function resultText(goal: GoalState, gaps: readonly GoalGap[] | undefined): string {
	const report =
		"Write a short final report for the user: what was done and how it was verified, what was not finished and why, and the assumptions you made.";
	switch (goal.status) {
		case "complete":
			return `The final check found no gaps. The goal is complete. ${report}`;
		case "incomplete":
			return `The goal ended as incomplete: ${goal.reason}. ${report}`;
		default:
			return gaps === undefined
				? "Goal updated."
				: "The final check found gaps, which are open again below. Fix them, verify them, and finish again.";
	}
}

export function createUpdateGoalToolDefinition(
	controller: GoalToolController,
): ToolDefinition<typeof updateGoalSchema, PlanningState> {
	return {
		name: UPDATE_GOAL_TOOL_NAME,
		label: "update goal",
		description:
			"Keep the active goal's list current: add outcomes that must hold, record evidence as you finish them, set blocked ones aside, and record assumptions. Outcomes cannot be removed or reworded. When none is open, finish runs a separate read-only check that ends the goal or returns the gaps it found.",
		promptSnippet: "Record the goal's outcomes, evidence, and assumptions, and finish the goal",
		parameters: updateGoalSchema,
		present: presentUpdateGoal,
		executionMode: "sequential",
		async execute(_toolCallId, input, signal, onUpdate) {
			const { goal, gaps } = await controller.updateGoal(input, signal, () =>
				onUpdate?.({
					content: [{ type: "text", text: "Checking the work against the goal" }],
					details: controller.getPlanningState(),
				}),
			);
			return {
				content: [{ type: "text", text: `${resultText(goal, gaps)}\n\n${formatGoal(goal)}` }],
				details: controller.getPlanningState(),
				...(goal.status === "complete" || goal.status === "incomplete"
					? { disposition: "final_response" as const }
					: {}),
			};
		},
	};
}
