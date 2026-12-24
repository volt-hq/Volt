import { Type } from "typebox";
import { stringEnum } from "./helpers.ts";

export type AgentMode = "build" | "plan";
export type PlanPhase = "draft" | "ready" | "active" | "completed" | "handed_off";
export type PlanStepStatus = "pending" | "in_progress" | "completed";
export type PlanExecutionStrategy = "retain_context" | "new_session";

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

/** `active` goals keep starting turns; a `stopped` one waits for the user; the others ended. */
export type GoalStatus = "active" | "stopped" | "complete" | "incomplete";
/** `unfinished` is an item the agent set aside, with the reason in its note. */
export type GoalItemStatus = "open" | "done" | "unfinished";

/** One outcome that must hold before a goal is complete. */
export interface GoalItem {
	id: string;
	text: string;
	status: GoalItemStatus;
	/** The evidence for a done item, or why it is open again or unfinished. */
	note?: string;
}

/** An objective the agent works on, turn after turn, until it ends. */
export interface GoalState {
	id: string;
	/** The session the goal runs in: a copy of it in a forked session never starts turns. */
	sessionId: string;
	/** The user's own words; nothing changes them. */
	objective: string;
	status: GoalStatus;
	items: GoalItem[];
	/** Decisions the agent made instead of asking the user. */
	assumptions: string[];
	/** Final checks that found gaps so far. */
	checks: number;
	/** Why an `incomplete` goal ended. */
	reason?: string;
}

/** Complete branch-local Plan mode and goal snapshot. A goal runs in Build mode without a plan. */
export interface PlanningState {
	mode: AgentMode;
	plan: PlanState | null;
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

export const RpcGoalStatusSchema = stringEnum(["active", "stopped", "complete", "incomplete"]);
export const RpcGoalItemStatusSchema = stringEnum(["open", "done", "unfinished"]);

export const RpcGoalStateSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		sessionId: Type.String({ minLength: 1 }),
		objective: Type.String({ minLength: 1 }),
		status: RpcGoalStatusSchema,
		items: Type.Array(
			Type.Object(
				{
					id: Type.String({ minLength: 1 }),
					text: Type.String({ minLength: 1 }),
					status: RpcGoalItemStatusSchema,
					note: Type.Optional(Type.String({ minLength: 1 })),
				},
				{ additionalProperties: false },
			),
		),
		assumptions: Type.Array(Type.String({ minLength: 1 })),
		checks: Type.Integer({ minimum: 0 }),
		reason: Type.Optional(Type.String({ minLength: 1 })),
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
