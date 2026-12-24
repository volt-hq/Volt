import { Type } from "typebox";
import { stringEnum } from "./helpers.ts";
import {
	RPC_GOAL_ASSUMPTIONS_MAX,
	RPC_GOAL_ITEM_TEXT_MAX_CHARS,
	RPC_GOAL_ITEMS_MAX,
	RPC_GOAL_NOTE_MAX_CHARS,
	RPC_GOAL_OBJECTIVE_MAX_CHARS,
} from "./wire-limits.ts";

export type AgentMode = "build" | "plan";
export type PlanPhase = "draft" | "ready" | "active" | "completed" | "handed_off";
export type PlanStepStatus = "pending" | "in_progress" | "completed";
export type PlanExecutionStrategy = "retain_context" | "new_session";
/** Only an `active` goal is worked on; the user can resume a `stopped` or an `incomplete` one. */
export type GoalStatus = "active" | "stopped" | "complete" | "incomplete";
/** `unfinished` is an outcome that was set aside. */
export type GoalItemStatus = "open" | "done" | "unfinished";

export interface PlanItem {
	id: string;
	/** The item's short one-line name, as a checklist or status line shows it. */
	text: string;
	/** What the item must change and how it is verified, where its text does not say it all. */
	detail?: string;
	status: PlanStepStatus;
	note?: string;
}

export type PlanSubstep = PlanItem;

export interface PlanStep extends PlanItem {
	/** Optional executable children. Group status is derived from these leaves. */
	substeps?: PlanSubstep[];
}

export interface PlanExecution {
	id: string;
	approvedRevision: number;
	strategy: PlanExecutionStrategy;
	sourceSessionId: string;
	targetSessionId: string;
}

export interface PlanState {
	id: string;
	revision: number;
	phase: PlanPhase;
	title?: string;
	summary?: string;
	steps: PlanStep[];
	execution?: PlanExecution;
}

/** An outcome that must hold before a goal is complete. */
export interface GoalItem {
	id: string;
	text: string;
	status: GoalItemStatus;
	/** The evidence for a `done` outcome, or why it is `unfinished`. */
	note?: string;
}

/** An objective the agent works on, turn after turn, until it ends. */
export interface GoalState {
	id: string;
	/** The session that runs the goal; the copy in a fork names its source. */
	sessionId: string;
	/** The user's own words; nothing changes them. */
	objective: string;
	status: GoalStatus;
	items: GoalItem[];
	/** What the agent decided instead of asking the user. */
	assumptions: string[];
	/** Final checks that found gaps. */
	checks: number;
	/** Why an `incomplete` goal ended. */
	reason?: string;
}

/** Complete branch-local Plan mode snapshot. */
export interface PlanningState {
	mode: AgentMode;
	plan: PlanState | null;
	/** Only in Build mode without a plan. */
	goal?: GoalState;
}

export const RpcAgentModeSchema = stringEnum(["build", "plan"]);
export const RpcPlanStepStatusSchema = stringEnum(["pending", "in_progress", "completed"]);
export const RpcPlanExecutionStrategySchema = stringEnum(["retain_context", "new_session"]);

export const RpcPlanSubstepSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		text: Type.String({ minLength: 1 }),
		detail: Type.Optional(Type.String({ minLength: 1 })),
		status: RpcPlanStepStatusSchema,
		note: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);

export const RpcPlanStepSchema = Type.Union([
	RpcPlanSubstepSchema,
	Type.Object(
		{
			id: Type.String({ minLength: 1 }),
			text: Type.String({ minLength: 1 }),
			detail: Type.Optional(Type.String({ minLength: 1 })),
			status: RpcPlanStepStatusSchema,
			substeps: Type.Array(RpcPlanSubstepSchema, { minItems: 1 }),
		},
		{ additionalProperties: false },
	),
]);

export const RpcPlanExecutionSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		approvedRevision: Type.Integer({ minimum: 0 }),
		strategy: RpcPlanExecutionStrategySchema,
		sourceSessionId: Type.String({ minLength: 1 }),
		targetSessionId: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);

const rpcPlanStateFields = {
	id: Type.String({ minLength: 1 }),
	revision: Type.Integer({ minimum: 0 }),
	title: Type.Optional(Type.String({ minLength: 1 })),
	summary: Type.Optional(Type.String({ minLength: 1 })),
	steps: Type.Array(RpcPlanStepSchema),
};

export const RpcPlanStateSchema = Type.Unsafe<PlanState>(
	Type.Union([
		Type.Object(
			{
				...rpcPlanStateFields,
				phase: stringEnum(["draft", "ready"]),
			},
			{ additionalProperties: false },
		),
		Type.Object(
			{
				...rpcPlanStateFields,
				phase: stringEnum(["active", "completed", "handed_off"]),
				execution: RpcPlanExecutionSchema,
			},
			{ additionalProperties: false },
		),
	]),
);

const goalNote = Type.String({ minLength: 1, maxLength: RPC_GOAL_NOTE_MAX_CHARS });

export const RpcGoalStateSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		sessionId: Type.String({ minLength: 1 }),
		objective: Type.String({ minLength: 1, maxLength: RPC_GOAL_OBJECTIVE_MAX_CHARS }),
		status: stringEnum(["active", "stopped", "complete", "incomplete"]),
		items: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1 }),
					text: Type.String({ minLength: 1, maxLength: RPC_GOAL_ITEM_TEXT_MAX_CHARS }),
					status: stringEnum(["open", "done", "unfinished"]),
					note: Type.Optional(goalNote),
				},
				{ additionalProperties: false },
			),
			{ maxItems: RPC_GOAL_ITEMS_MAX },
		),
		assumptions: Type.Array(goalNote, { maxItems: RPC_GOAL_ASSUMPTIONS_MAX }),
		checks: Type.Integer({ minimum: 0 }),
		reason: Type.Optional(goalNote),
	},
	{ additionalProperties: false },
);

export const RpcPlanningStateSchema = Type.Object(
	{
		mode: RpcAgentModeSchema,
		plan: Type.Union([RpcPlanStateSchema, Type.Null()]),
		goal: Type.Optional(RpcGoalStateSchema),
	},
	{ additionalProperties: false },
);
