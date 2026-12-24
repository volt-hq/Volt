import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";
import { UPDATE_GOAL_TOOL_NAME } from "../goal.ts";
import {
	derivePlanStepStatus,
	PLAN_ITEM_TEXT_MAX_CHARS,
	type PlanningState,
	type PlanState,
	type PlanStep,
	type PlanStepStatus,
	type PlanSubstep,
} from "../planning.ts";
import { ToolRejectionError } from "../tool-rejection.ts";
import { presentPlanning } from "./planning-presenters.ts";

const planItemDetailSchema = Type.Optional(
	Type.String({
		description:
			"What the item must change, where, and how completion is verified, for the executor; omit it when the text says it all",
	}),
);

const planSubstepInputSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ description: "Existing canonical substep id; omit for a new substep" })),
		text: Type.String({
			description: `One-line name of an executable, independently verifiable action within its parent outcome, at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters; specifics go in detail`,
		}),
		detail: planItemDetailSchema,
	},
	{ additionalProperties: false },
);

const planStepInputSchema = Type.Object(
	{
		id: Type.Optional(Type.String({ description: "Existing canonical outcome id; omit for a new outcome" })),
		text: Type.String({
			description: `One-line name of a self-contained, independently verifiable outcome grouped by behavior or subsystem, at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters; specifics go in detail; refine it as research changes`,
		}),
		detail: planItemDetailSchema,
		substeps: Type.Optional(
			Type.Array(planSubstepInputSchema, {
				minItems: 1,
				description: "Optional executable actions when this outcome contains multiple distinct pieces of work",
			}),
		),
	},
	{ additionalProperties: false },
);

const updatePlanSchema = Type.Object(
	{
		planId: Type.Optional(Type.String({ description: "Current canonical plan id" })),
		expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
		title: Type.Optional(
			Type.String({ description: "Concise title naming the concrete task, feature, defect, or reviewed surface" }),
		),
		summary: Type.Optional(
			Type.String({
				description:
					"Compact, self-contained working understanding covering the objective, decision-driving findings or current behavior, chosen direction, consequential constraints or assumptions, unresolved decisions, and verification intent; omit research chronology and low-impact detail",
			}),
		),
		steps: Type.Array(planStepInputSchema),
	},
	{ additionalProperties: false },
);

const submitPlanSchema = Type.Object(
	{
		planId: Type.String(),
		expectedRevision: Type.Integer({ minimum: 0 }),
		title: Type.String({
			description: "Concise title naming the concrete task, feature, defect, or reviewed surface",
		}),
		summary: Type.String({
			description:
				"Brief, scannable handoff covering why the work is needed, the chosen approach, consequential constraints or assumptions, and acceptance and verification criteria; include only decision-driving current-state facts and omit research chronology, exhaustive inventories, and resolved questions",
		}),
	},
	{ additionalProperties: false },
);

const planProgressUpdateSchema = Type.Object(
	{
		id: Type.String({ description: "Existing approved executable leaf id" }),
		status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
		note: Type.Optional(Type.String({ description: "Concise execution evidence; an empty string clears it" })),
	},
	{ additionalProperties: false },
);

const updatePlanProgressSchema = Type.Object(
	{
		planId: Type.String(),
		expectedRevision: Type.Integer({ minimum: 0 }),
		updates: Type.Array(planProgressUpdateSchema, { minItems: 1 }),
	},
	{ additionalProperties: false },
);

const requestReplanSchema = Type.Object(
	{
		planId: Type.String(),
		expectedRevision: Type.Integer({ minimum: 0 }),
		reason: Type.String({
			description: "Implementation evidence requiring revised scope or revisiting completed work",
		}),
	},
	{ additionalProperties: false },
);

/** The tools the planning state activates; the user's tool selection neither adds nor removes them. */
export const NATIVE_PLAN_TOOL_NAMES = new Set([
	"update_plan",
	"submit_plan",
	"update_plan_progress",
	"request_replan",
	UPDATE_GOAL_TOOL_NAME,
]);

export interface PlanSubstepInput {
	id?: string;
	text: string;
	detail?: string;
}

export interface PlanStepInput extends PlanSubstepInput {
	substeps?: PlanSubstepInput[];
}

/** Plan mutations resolve after the new planning state commits. */
export interface PlanningToolController {
	getPlanningState(): PlanningState;
	updatePlan(input: {
		planId?: string;
		expectedRevision?: number;
		title?: string;
		summary?: string;
		steps: PlanStepInput[];
	}): Promise<PlanState>;
	submitPlan(input: { planId: string; expectedRevision: number; title: string; summary: string }): Promise<PlanState>;
	updatePlanProgress(input: {
		planId: string;
		expectedRevision: number;
		updates: Array<{ id: string; status: PlanStepStatus; note?: string }>;
	}): Promise<PlanState>;
	requestReplan(input: { planId: string; expectedRevision: number; reason: string }): Promise<PlanningState>;
}

function stateResultText(state: PlanningState): string {
	if (!state.plan) {
		return JSON.stringify({ mode: state.mode, plan: null });
	}
	return JSON.stringify({
		mode: state.mode,
		planId: state.plan.id,
		revision: state.plan.revision,
		phase: state.plan.phase,
		steps: state.plan.steps,
	});
}

export function createPlanningToolDefinitions(
	controller: PlanningToolController,
): [
	ToolDefinition<typeof updatePlanSchema, PlanningState>,
	ToolDefinition<typeof submitPlanSchema, PlanningState>,
	ToolDefinition<typeof updatePlanProgressSchema, PlanningState>,
	ToolDefinition<typeof requestReplanSchema, PlanningState>,
] {
	return [
		{
			name: "update_plan",
			label: "update plan",
			description:
				"Create or replace the current working draft after an initial orientation. The title, summary, and checklist form a handoff artifact that may be executed in a fresh session without the planning transcript. Keep them compact and decision-focused, explicitly name referenced reviews and findings only when they affect implementation, and revise them whenever material evidence changes the context, scope, approach, ordering, or verification. Use the fewest independently verifiable outcomes that preserve clear scope, add one level of executable substeps where useful, and allow large tasks as many items as required. Name each outcome and substep in a short one-line text and put what it must change and how it is verified in its detail. Order outcomes and substeps for sequential execution. Preserve canonical ids only for unchanged outcomes and substeps. Approved execution scope cannot be changed with this tool.",
			promptSnippet: "Create or refine the self-contained working plan as research changes understanding",
			parameters: updatePlanSchema,
			present: presentPlanning("update_plan"),
			async execute(_toolCallId, input) {
				await controller.updatePlan({
					...input,
					steps: input.steps.map((step) => ({
						id: step.id?.trim() || undefined,
						text: step.text.trim(),
						detail: step.detail?.trim() || undefined,
						...(step.substeps
							? {
									substeps: step.substeps.map((substep) => ({
										id: substep.id?.trim() || undefined,
										text: substep.text.trim(),
										detail: substep.detail?.trim() || undefined,
									})),
								}
							: {}),
					})),
				});
				const planning = controller.getPlanningState();
				return {
					content: [{ type: "text", text: stateResultText(planning) }],
					details: planning,
					isError: false,
				};
			},
		},
		{
			name: "submit_plan",
			label: "submit plan",
			description:
				"Finalize and submit a researched, decision-complete, scannable handoff artifact for user approval. Resolve discoverable facts, remove investigation-only steps, resolved questions, research chronology, and exhaustive inventories, and retain only findings and assumptions that affect implementation. Use independently verifiable outcomes with one level of executable substeps where useful; large tasks may use as many items as required. The submitted title, summary, and checklist must be sufficient for execution without the planning transcript. Provide the exact canonical plan id and revision plus a non-empty title and summary. This ends the planning run.",
			promptSnippet: "Submit a self-contained, decision-complete plan for user approval",
			parameters: submitPlanSchema,
			present: presentPlanning("submit_plan"),
			async execute(_toolCallId, input) {
				await controller.submitPlan({
					planId: input.planId,
					expectedRevision: input.expectedRevision,
					title: input.title.trim(),
					summary: input.summary.trim(),
				});
				const planning = controller.getPlanningState();
				return {
					content: [{ type: "text", text: stateResultText(planning) }],
					details: planning,
					isError: false,
					disposition: "stop",
				};
			},
		},
		{
			name: "update_plan_progress",
			label: "update plan progress",
			description:
				"Update only status and execution evidence for existing approved executable leaf ids. Mark work in_progress when starting it and completed once its required outcome and verification are supported by evidence, before moving to unrelated work; do not wait until the end. Only the earliest unfinished leaf may start, and its in_progress start must commit in a previous call before completion. Batch status transitions only to complete the current leaf and start the next, in either argument order; never skip items, activate parallel leaves, or complete multiple leaves together. Same-status evidence edits/clearing are allowed on any leaf, and returning the current active leaf to pending pauses it. Completed work requires request_replan and reapproval to revisit. Group outcome status is derived from its substeps. The approved title, summary, outcome and substep text and detail, order, hierarchy, and scope are immutable.",
			promptSnippet: "Keep approved plan progress current as work starts and verified outcomes finish",
			parameters: updatePlanProgressSchema,
			present: presentPlanning("update_plan_progress"),
			async execute(_toolCallId, input) {
				const plan = await controller.updatePlanProgress({
					planId: input.planId,
					expectedRevision: input.expectedRevision,
					updates: input.updates.map((update) => ({
						id: update.id.trim(),
						status: update.status,
						...(update.note === undefined ? {} : { note: update.note.trim() }),
					})),
				});
				const planning = controller.getPlanningState();
				return {
					content: [{ type: "text", text: stateResultText(planning) }],
					details: planning,
					isError: false,
					...(plan.phase === "completed" ? { disposition: "final_response" as const } : {}),
				};
			},
		},
		{
			name: "request_replan",
			label: "request replan",
			description:
				"Pause implementation when evidence requires a structural plan change or revisiting completed work. This preserves completed leaves and evidence, resets in_progress leaves to pending, clears execution approval, and returns the plan to a read-only draft. After success, continue automatically with fresh read-only research, revise with update_plan, explain the reason and proposed changes in the canonical summary, and call submit_plan without waiting for a user continuation message. Implementation resumes only after explicit approval of the submitted revision.",
			promptSnippet: "Pause implementation, automatically revise read-only, and submit for reapproval",
			parameters: requestReplanSchema,
			present: presentPlanning("request_replan"),
			// Calls after it in the response must be checked against the draft it commits.
			executionMode: "sequential",
			async execute(_toolCallId, input) {
				await controller.requestReplan({
					planId: input.planId,
					expectedRevision: input.expectedRevision,
					reason: input.reason.trim(),
				});
				const planning = controller.getPlanningState();
				return {
					content: [{ type: "text", text: stateResultText(planning) }],
					details: planning,
					isError: false,
				};
			},
		},
	];
}

/**
 * An item's text and detail as the plan holds them: the text on one line of
 * at most PLAN_ITEM_TEXT_MAX_CHARS characters, so a checklist never has to
 * cut it, and the detail trimmed, or absent when empty.
 */
function canonicalItemText(input: PlanSubstepInput, kind: "steps" | "substeps"): { text: string; detail?: string } {
	const text = input.text.trim().replace(/\s+/g, " ");
	if (!text) throw new ToolRejectionError(`Plan ${kind} must have non-empty text`);
	const length = [...text].length;
	if (length > PLAN_ITEM_TEXT_MAX_CHARS) {
		throw new ToolRejectionError(
			`Plan item text must be one line of at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters; this one has ${length}: "${text}". Shorten it to a name for the item and move the specifics to its detail`,
		);
	}
	const detail = input.detail?.trim();
	return { text, ...(detail ? { detail } : {}) };
}

function canonicalizePlanSubsteps(
	substeps: PlanSubstepInput[],
	previous: readonly PlanSubstep[] | undefined,
	used: Set<string>,
): PlanSubstep[] {
	if (substeps.length === 0) throw new ToolRejectionError("Plan substeps must be non-empty when provided");
	const previousSubsteps = new Map(previous?.map((substep) => [substep.id, substep]) ?? []);
	return substeps.map((substep) => {
		const content = canonicalItemText(substep, "substeps");
		const requestedId = substep.id?.trim();
		const retained = requestedId && !used.has(requestedId) ? previousSubsteps.get(requestedId) : undefined;
		const id = retained?.id ?? randomUUID();
		const preserveProgress = retained?.text === content.text && retained.detail === content.detail;
		used.add(id);
		return {
			id,
			...content,
			status: preserveProgress ? retained.status : "pending",
			...(preserveProgress && retained.note ? { note: retained.note } : {}),
		};
	});
}

export function canonicalizePlanSteps(steps: PlanStepInput[], previous?: PlanState): PlanState["steps"] {
	const previousSteps = new Map(previous?.steps.map((step) => [step.id, step]) ?? []);
	const used = new Set<string>();
	return steps.map((step) => {
		const content = canonicalItemText(step, "steps");
		const requestedId = step.id?.trim();
		const retained = requestedId && !used.has(requestedId) ? previousSteps.get(requestedId) : undefined;
		const id = retained?.id ?? randomUUID();
		used.add(id);
		if (step.substeps) {
			const substeps = canonicalizePlanSubsteps(step.substeps, retained?.substeps, used);
			return { id, ...content, status: derivePlanStepStatus(substeps), substeps };
		}
		const preserveProgress =
			retained?.substeps === undefined && retained?.text === content.text && retained.detail === content.detail;
		return {
			id,
			...content,
			status: preserveProgress ? retained.status : "pending",
			...(preserveProgress && retained.note ? { note: retained.note } : {}),
		};
	});
}

function planItemsSemanticallyEqual(left: PlanStep | PlanSubstep, right: PlanStep | PlanSubstep): boolean {
	if (
		left.text !== right.text ||
		left.detail !== right.detail ||
		left.status !== right.status ||
		left.note !== right.note
	) {
		return false;
	}
	const leftSubsteps = "substeps" in left ? left.substeps : undefined;
	const rightSubsteps = "substeps" in right ? right.substeps : undefined;
	if (leftSubsteps === undefined || rightSubsteps === undefined) return leftSubsteps === rightSubsteps;
	return (
		leftSubsteps.length === rightSubsteps.length &&
		leftSubsteps.every((substep, index) => {
			const next = rightSubsteps[index];
			return next !== undefined && planItemsSemanticallyEqual(substep, next);
		})
	);
}

export function planStepsSemanticallyEqual(left: readonly PlanStep[], right: readonly PlanStep[]): boolean {
	return (
		left.length === right.length &&
		left.every((step, index) => {
			const next = right[index];
			return next !== undefined && planItemsSemanticallyEqual(step, next);
		})
	);
}
