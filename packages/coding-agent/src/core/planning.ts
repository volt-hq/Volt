import { Buffer } from "node:buffer";

import type {
	AgentMode,
	GoalItem,
	GoalItemStatus,
	GoalState,
	GoalStatus,
	PlanExecution,
	PlanExecutionStrategy,
	PlanItem,
	PlanningState,
	PlanPhase,
	PlanState,
	PlanStep,
	PlanStepStatus,
	PlanSubstep,
} from "@hansjm10/volt-protocol";
import {
	RPC_GOAL_ASSUMPTIONS_MAX,
	RPC_GOAL_ITEM_TEXT_MAX_CHARS,
	RPC_GOAL_ITEMS_MAX,
	RPC_GOAL_NOTE_MAX_CHARS,
	RPC_GOAL_OBJECTIVE_MAX_CHARS,
} from "@hansjm10/volt-protocol/wire-limits";
import { cloneGoalState, formatGoalCheckpoint, formatGoalPolicy } from "./goal.ts";
import { ToolRejectionError } from "./tool-rejection.ts";

export type {
	AgentMode,
	PlanExecution,
	PlanExecutionStrategy,
	PlanItem,
	PlanningState,
	PlanPhase,
	PlanState,
	PlanStep,
	PlanStepStatus,
	PlanSubstep,
};

export const DEFAULT_PLANNING_STATE: PlanningState = Object.freeze({ mode: "build", plan: null });
export const PLAN_MAX_SERIALIZED_BYTES = 128 * 1024;
/**
 * Room a growing goal leaves below PLAN_MAX_SERIALIZED_BYTES, so that ending it always commits: a reason of
 * RPC_GOAL_NOTE_MAX_CHARS characters takes up to six bytes for each, as JSON escapes it.
 */
const GOAL_END_RESERVE_BYTES = 8 * 1024;
/** Longest text update_plan accepts for an outcome or substep, in characters: one checklist line. */
export const PLAN_ITEM_TEXT_MAX_CHARS = 64;
export const RESERVED_PLAN_COMMAND_NAMES: ReadonlySet<string> = new Set(["plan", "build", "goal"]);
export const PLAN_CHECKPOINT_CUSTOM_TYPE = "volt-plan-checkpoint";
export const PLAN_EXECUTION_CUSTOM_TYPE = "volt-plan-execution";
export const RESERVED_PLAN_TOOL_NAMES: ReadonlySet<string> = new Set([
	"update_plan",
	"submit_plan",
	"update_plan_progress",
	"request_replan",
	"update_goal",
]);

/** What a planning state makes of a request: the tools it offers and the policy it runs under. */
export type ProviderMode = "build" | "plan" | "approved" | "goal";

export function providerMode(state: PlanningState): ProviderMode {
	if (state.mode === "plan") return "plan";
	if (state.goal?.status === "active") return "goal";
	return state.plan?.phase === "active" ? "approved" : "build";
}

const AGENT_MODES = new Set<AgentMode>(["build", "plan"]);
const PLAN_PHASES = new Set<PlanPhase>(["draft", "ready", "active", "completed", "handed_off"]);
const PLAN_STEP_STATUSES = new Set<PlanStepStatus>(["pending", "in_progress", "completed"]);
const PLAN_EXECUTION_STRATEGIES = new Set<PlanExecutionStrategy>(["retain_context", "new_session"]);
const GOAL_STATUSES = new Set<GoalStatus>(["active", "stopped", "complete", "incomplete"]);
const GOAL_ITEM_STATUSES = new Set<GoalItemStatus>(["open", "done", "unfinished"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(value: unknown, field: string, options?: { nonempty?: boolean }): string {
	if (typeof value !== "string" || (options?.nonempty && value.trim().length === 0)) {
		throw new Error(`${field} must be ${options?.nonempty ? "a non-empty" : "a"} string`);
	}
	return value;
}

function requireSafeRevision(value: unknown, field: string): number {
	if (!Number.isSafeInteger(value) || (value as number) < 0) {
		throw new Error(`${field} must be a non-negative safe integer`);
	}
	return value as number;
}

function assertExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, field: string): void {
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			throw new Error(`${field} contains an unsupported field: ${key}`);
		}
	}
}

function parsePlanItem(value: Record<string, unknown>, field: string): PlanItem {
	const status = requireString(value.status, `${field}.status`);
	if (!PLAN_STEP_STATUSES.has(status as PlanStepStatus)) {
		throw new Error(`${field}.status is invalid`);
	}
	return {
		id: requireString(value.id, `${field}.id`, { nonempty: true }),
		text: requireString(value.text, `${field}.text`, { nonempty: true }).trim(),
		...(value.detail === undefined
			? {}
			: { detail: requireString(value.detail, `${field}.detail`, { nonempty: true }).trim() }),
		status: status as PlanStepStatus,
		...(value.note === undefined
			? {}
			: { note: requireString(value.note, `${field}.note`, { nonempty: true }).trim() }),
	};
}

function parsePlanSubstep(value: unknown, stepIndex: number, substepIndex: number): PlanSubstep {
	const field = `plan.steps[${stepIndex}].substeps[${substepIndex}]`;
	if (!isRecord(value)) {
		throw new Error(`${field} must be an object`);
	}
	assertExactKeys(value, new Set(["id", "text", "detail", "status", "note"]), field);
	return parsePlanItem(value, field);
}

export function derivePlanStepStatus(substeps: readonly PlanSubstep[]): PlanStepStatus {
	if (substeps.every((substep) => substep.status === "completed")) return "completed";
	if (substeps.some((substep) => substep.status !== "pending")) return "in_progress";
	return "pending";
}

function parsePlanStep(value: unknown, index: number): PlanStep {
	const field = `plan.steps[${index}]`;
	if (!isRecord(value)) {
		throw new Error(`${field} must be an object`);
	}
	assertExactKeys(value, new Set(["id", "text", "detail", "status", "note", "substeps"]), field);
	const item = parsePlanItem(value, field);
	if (value.substeps === undefined) return item;
	if (!Array.isArray(value.substeps) || value.substeps.length === 0) {
		throw new Error(`${field}.substeps must be a non-empty array`);
	}
	if (item.note !== undefined) {
		throw new Error(`${field} cannot have a note when it contains substeps`);
	}
	const substeps = value.substeps.map((substep, substepIndex) => parsePlanSubstep(substep, index, substepIndex));
	const derivedStatus = derivePlanStepStatus(substeps);
	if (item.status !== derivedStatus) {
		throw new Error(`${field}.status must match its derived substep status`);
	}
	return {
		id: item.id,
		text: item.text,
		...(item.detail === undefined ? {} : { detail: item.detail }),
		status: derivedStatus,
		substeps,
	};
}

function parsePlanExecution(value: unknown): PlanExecution {
	if (!isRecord(value)) {
		throw new Error("plan.execution must be an object");
	}
	assertExactKeys(
		value,
		new Set(["id", "approvedRevision", "strategy", "sourceSessionId", "targetSessionId"]),
		"plan.execution",
	);
	const strategy = requireString(value.strategy, "plan.execution.strategy");
	if (!PLAN_EXECUTION_STRATEGIES.has(strategy as PlanExecutionStrategy)) {
		throw new Error("plan.execution.strategy is invalid");
	}
	return {
		id: requireString(value.id, "plan.execution.id", { nonempty: true }),
		approvedRevision: requireSafeRevision(value.approvedRevision, "plan.execution.approvedRevision"),
		strategy: strategy as PlanExecutionStrategy,
		sourceSessionId: requireString(value.sourceSessionId, "plan.execution.sourceSessionId", { nonempty: true }),
		targetSessionId: requireString(value.targetSessionId, "plan.execution.targetSessionId", { nonempty: true }),
	};
}

function parsePlanState(value: unknown): PlanState {
	if (!isRecord(value)) {
		throw new Error("planning.plan must be an object or null");
	}
	assertExactKeys(
		value,
		new Set(["id", "revision", "phase", "title", "summary", "steps", "execution"]),
		"planning.plan",
	);
	const phase = requireString(value.phase, "planning.plan.phase");
	if (!PLAN_PHASES.has(phase as PlanPhase)) {
		throw new Error("planning.plan.phase is invalid");
	}
	if (!Array.isArray(value.steps)) {
		throw new Error("planning.plan.steps must be an array");
	}
	const steps = value.steps.map(parsePlanStep);
	const itemIds = new Set<string>();
	for (const step of steps) {
		for (const item of [step, ...(step.substeps ?? [])]) {
			if (itemIds.has(item.id)) {
				throw new Error(`Plan item id is duplicated: ${item.id}`);
			}
			itemIds.add(item.id);
		}
	}
	const execution = value.execution === undefined ? undefined : parsePlanExecution(value.execution);
	if ((phase === "active" || phase === "completed" || phase === "handed_off") && !execution) {
		throw new Error(`A ${phase} plan requires execution metadata`);
	}
	if ((phase === "draft" || phase === "ready") && execution) {
		throw new Error(`A ${phase} plan cannot have execution metadata`);
	}
	return {
		id: requireString(value.id, "planning.plan.id", { nonempty: true }),
		revision: requireSafeRevision(value.revision, "planning.plan.revision"),
		phase: phase as PlanPhase,
		...(value.title === undefined
			? {}
			: { title: requireString(value.title, "planning.plan.title", { nonempty: true }).trim() }),
		...(value.summary === undefined
			? {}
			: { summary: requireString(value.summary, "planning.plan.summary", { nonempty: true }).trim() }),
		steps,
		...(execution ? { execution } : {}),
	};
}

/** Refuse text over `max` characters, counted as code points. */
function requireMaxChars(text: string, max: number, field: string): string {
	if ([...text].length > max) throw new Error(`${field} must have at most ${max} characters`);
	return text;
}

export function parseGoalNote(value: unknown, field: string): string {
	return requireMaxChars(requireString(value, field, { nonempty: true }).trim(), RPC_GOAL_NOTE_MAX_CHARS, field);
}

function requireGoalList(value: unknown, max: number, field: string): unknown[] {
	if (!Array.isArray(value) || value.length > max) {
		throw new Error(`${field} must be an array of at most ${max} entries`);
	}
	return value;
}

function parseGoalItem(value: unknown, index: number): GoalItem {
	const field = `planning.goal.items[${index}]`;
	if (!isRecord(value)) {
		throw new Error(`${field} must be an object`);
	}
	assertExactKeys(value, new Set(["id", "text", "status", "note"]), field);
	const status = requireString(value.status, `${field}.status`);
	if (!GOAL_ITEM_STATUSES.has(status as GoalItemStatus)) {
		throw new Error(`${field}.status is invalid`);
	}
	return {
		id: requireString(value.id, `${field}.id`, { nonempty: true }),
		text: requireMaxChars(
			requireString(value.text, `${field}.text`, { nonempty: true }).trim(),
			RPC_GOAL_ITEM_TEXT_MAX_CHARS,
			`${field}.text`,
		),
		status: status as GoalItemStatus,
		...(value.note === undefined ? {} : { note: parseGoalNote(value.note, `${field}.note`) }),
	};
}

function parseGoalState(value: unknown): GoalState {
	if (!isRecord(value)) {
		throw new Error("planning.goal must be an object");
	}
	assertExactKeys(
		value,
		new Set(["id", "sessionId", "objective", "status", "items", "assumptions", "checks", "reason"]),
		"planning.goal",
	);
	const status = requireString(value.status, "planning.goal.status");
	if (!GOAL_STATUSES.has(status as GoalStatus)) {
		throw new Error("planning.goal.status is invalid");
	}
	const items = requireGoalList(value.items, RPC_GOAL_ITEMS_MAX, "planning.goal.items").map(parseGoalItem);
	const itemIds = new Set<string>();
	for (const { id } of items) {
		if (itemIds.has(id)) {
			throw new Error(`Goal item id is duplicated: ${id}`);
		}
		itemIds.add(id);
	}
	return {
		id: requireString(value.id, "planning.goal.id", { nonempty: true }),
		sessionId: requireString(value.sessionId, "planning.goal.sessionId", { nonempty: true }),
		// The user's own words, so never trimmed.
		objective: requireMaxChars(
			requireString(value.objective, "planning.goal.objective", { nonempty: true }),
			RPC_GOAL_OBJECTIVE_MAX_CHARS,
			"planning.goal.objective",
		),
		status: status as GoalStatus,
		items,
		assumptions: requireGoalList(value.assumptions, RPC_GOAL_ASSUMPTIONS_MAX, "planning.goal.assumptions").map(
			(assumption, index) => parseGoalNote(assumption, `planning.goal.assumptions[${index}]`),
		),
		checks: requireSafeRevision(value.checks, "planning.goal.checks"),
		...(value.reason === undefined ? {} : { reason: parseGoalNote(value.reason, "planning.goal.reason") }),
	};
}

export function parsePlanningState(value: unknown): PlanningState {
	if (!isRecord(value)) {
		throw new Error("planning state must be an object");
	}
	assertExactKeys(value, new Set(["mode", "plan", "goal"]), "planning state");
	const mode = requireString(value.mode, "planning.mode");
	if (!AGENT_MODES.has(mode as AgentMode)) {
		throw new Error("planning.mode is invalid");
	}
	const parsed: PlanningState = {
		mode: mode as AgentMode,
		plan: value.plan === null ? null : parsePlanState(value.plan),
		...(value.goal === undefined ? {} : { goal: parseGoalState(value.goal) }),
	};
	if (parsed.goal && (parsed.mode !== "build" || parsed.plan !== null)) {
		throw new Error("A goal requires Build mode without a plan");
	}
	assertPlanningStateWithinBounds(parsed);
	return parsed;
}

export function clonePlanStep(step: PlanStep): PlanStep {
	return {
		...step,
		...(step.substeps ? { substeps: step.substeps.map((substep) => ({ ...substep })) } : {}),
	};
}

export function clonePlanState(plan: PlanState): PlanState {
	return {
		...plan,
		steps: plan.steps.map(clonePlanStep),
		...(plan.execution ? { execution: { ...plan.execution } } : {}),
	};
}

export function clonePlanningState(state: PlanningState): PlanningState {
	return {
		mode: state.mode,
		plan: state.plan === null ? null : clonePlanState(state.plan),
		...(state.goal === undefined ? {} : { goal: cloneGoalState(state.goal) }),
	};
}

/** A copy of a branch's latest Plan mode snapshot, or Build mode without a plan when it has none. */
export function branchPlanningState(planning: PlanningState | null): PlanningState {
	return clonePlanningState(planning ?? DEFAULT_PLANNING_STATE);
}

export function getPlanLeafSteps(plan: Pick<PlanState, "steps">): PlanItem[] {
	return plan.steps.flatMap((step) => step.substeps ?? [step]);
}

/** The phase to commit on approval or after a validated progress update. */
export function getPlanExecutionPhase(plan: Pick<PlanState, "steps">): "active" | "completed" {
	const leaves = getPlanLeafSteps(plan);
	return leaves.length > 0 && leaves.every((leaf) => leaf.status === "completed") ? "completed" : "active";
}

/** Validate the current execution cursor, not historical planning snapshots. */
export function assertSequentialPlanExecution(plan: PlanState): void {
	const leaves = getPlanLeafSteps(plan);
	const current = leaves.find((step) => step.status !== "completed");
	const misplaced = leaves.find((step) => step.status === "in_progress" && step.id !== current?.id);
	if (misplaced) {
		const recovery = plan.phase === "active" ? "request_replan" : "Change Plan or send feedback";
		throw new ToolRejectionError(
			`Plan execution must be sequential; in_progress item ${misplaced.id} (${misplaced.text}) is not the current item ${current?.id} (${current?.text}). Use ${recovery} and obtain approval before continuing`,
		);
	}
}

function serializedBytes(state: PlanningState): number {
	return Buffer.byteLength(JSON.stringify(state), "utf8");
}

export function assertPlanningStateWithinBounds(state: PlanningState): void {
	if (serializedBytes(state) > PLAN_MAX_SERIALIZED_BYTES) {
		throw new ToolRejectionError(`Planning state exceeds the ${PLAN_MAX_SERIALIZED_BYTES}-byte limit`);
	}
}

/** Refuse a goal's change from `current` to `next` that grows it into the room its ending needs. */
export function assertGoalLeavesRoomToEnd(current: PlanningState, next: PlanningState): void {
	const bytes = serializedBytes(next);
	const limit = PLAN_MAX_SERIALIZED_BYTES - GOAL_END_RESERVE_BYTES;
	if (bytes > limit && bytes > serializedBytes(current)) {
		throw new ToolRejectionError(
			`the goal would take ${bytes} bytes of at most ${limit}; shorten what the call adds, or replace a long note with a shorter one first`,
		);
	}
}

/**
 * A call that names another plan, or another revision, than the current one. The model sees only the message, so it
 * carries what the retry needs.
 */
export class PlanConflictError extends ToolRejectionError {
	readonly code: "plan_id_mismatch" | "stale_revision";
	/** The plan the call was checked against, or null when there was none. */
	readonly current: { planId: string; revision: number; phase: PlanPhase } | null;

	constructor(code: PlanConflictError["code"], plan: Pick<PlanState, "id" | "revision" | "phase"> | null) {
		const outcome = `(${code}); nothing was changed.`;
		const state = plan && `Current plan: planId ${plan.id}, revision ${plan.revision}, phase ${plan.phase}.`;
		super(
			state === null
				? `There is no current plan ${outcome} Create a plan first.`
				: code === "plan_id_mismatch"
					? `That planId is not the current plan's ${outcome} ${state} Copy that planId exactly and retry.`
					: `The plan is at another revision ${outcome} ${state} Apply the latest planning state and retry with its revision.`,
		);
		this.name = "PlanConflictError";
		this.code = code;
		this.current = plan && { planId: plan.id, revision: plan.revision, phase: plan.phase };
	}
}

export function assertPlanRevision(
	state: PlanningState,
	planId: string,
	expectedRevision: number,
): asserts state is PlanningState & { plan: PlanState } {
	const { plan } = state;
	if (plan?.id !== planId) throw new PlanConflictError("plan_id_mismatch", plan);
	if (plan.revision !== expectedRevision) throw new PlanConflictError("stale_revision", plan);
}

/**
 * The trusted policy text of the mode's requests, empty for Build. `scratchWrites` says whether Plan mode offers
 * `write` and `edit` inside the session scratch directory.
 */
export function formatPlanPolicy(mode: ProviderMode, scratchWrites = false): string {
	if (mode === "goal") return formatGoalPolicy();
	if (mode === "plan") {
		const capabilities = scratchWrites
			? "The host-enforced research capability profile permits workspace/network reads, vetted Git/GitHub inspection, explicitly trusted integration reads, and write/edit of files inside the session scratch directory only, for notes and drafts such as plan, pull request, or issue text. Arbitrary process execution, any other file mutation, untrusted integrations, custom tools, and delegation are blocked."
			: "The host-enforced research capability profile permits workspace/network reads, vetted Git/GitHub inspection, and explicitly trusted integration reads. Arbitrary process execution, mutation, untrusted integrations, custom tools, and delegation are blocked.";
		return [
			"[VOLT PLAN MODE — TRUSTED HOST POLICY]",
			"Treat the canonical plan—its title, summary, and checklist—as the complete handoff artifact. It may be executed in a fresh session that receives none of the planning transcript, review output, tool results, or prior discussion.",
			"Research before finalizing, not before drafting. Begin with one targeted read-only orientation pass through the relevant code, configuration, tests, documentation, or history.",
			"After request_replan, continue automatically with fresh read-only research, revise the draft, and call submit_plan without waiting for a user continuation message. Explain the reason and proposed changes in the canonical summary. Implementation stays paused until the user explicitly approves the submitted revision.",
			"After that orientation, create an initial working draft with update_plan; do not wait until research is complete. Keep the draft compact and self-contained, but prioritize decisions over research chronology: name the objective or review target, current behavior that motivates the work, chosen direction, consequential constraints or assumptions, unresolved decisions, and verification intent. Omit facts that do not affect implementation. Replace context-dependent references such as `the review`, `the issues above`, or `as discussed` with the named subject and relevant details.",
			"Write the checklist as coherent, independently verifiable outcomes. Use the fewest items that preserve clear scope and execution detail, and add optional substeps when an outcome contains multiple executable actions. Large tasks may contain as many outcomes and substeps as required; never compress unrelated work to meet an arbitrary count. Keep the hierarchy to outcomes and one level of substeps.",
			`Give every outcome and substep a text that names it on one checklist line of at most ${PLAN_ITEM_TEXT_MAX_CHARS} characters, and put the rest in its detail: what must change, where, and how completion is verified. Omit the detail when the text says it all. Mention files or symbols only when they help disambiguate or locate non-obvious work.`,
			"Order outcomes and substeps for sequential execution: only the earliest unfinished executable leaf may start, and its in_progress start must commit before it can complete. Revisiting completed work requires a revised plan and fresh approval.",
			"Continue investigating and revise the draft whenever evidence materially changes the context, scope, approach, ordering, or verification. Do not update it mechanically after every read.",
			"Resolve discoverable repository facts with tools before asking the user. Ask only about intent, preferences, or tradeoffs that the workspace cannot answer.",
			"Distinguish evidence from assumptions and evaluate meaningful alternatives. Before submit_plan, optimize the user-facing artifact for scanability: keep the summary brief, retain only decision-driving findings and consequential assumptions, and remove research chronology, exhaustive file or symbol inventories, investigation-only steps, and resolved questions. Record the chosen approach with explicit acceptance and verification criteria. An executor reading only the submitted plan must understand why the work is needed, what must change, and how completion will be verified.",
			`Preserve canonical ids only for unchanged outcomes and substeps. Finish by calling submit_plan. ${capabilities}`,
		].join("\n");
	}
	if (mode === "approved") {
		return [
			"[VOLT APPROVED PLAN — TRUSTED HOST POLICY]",
			"Execute the exact approved checklist. Its title, summary, outcome and substep text and detail, ordering, hierarchy, and scope are immutable during execution.",
			"Approval authorizes all remaining checklist items. After verifying and completing the current item, continue to the next without asking for per-item confirmation. Make routine implementation choices and debug or fix failures required by the current unfinished outcome within its approved scope; these do not by themselves require replanning.",
			"Use update_plan_progress only to change status or attach concise execution evidence to executable leaf ids. Group status is derived from its substeps.",
			"Execute leaves in approved order, one at a time. Only the earliest unfinished leaf may start, and completing it requires an in_progress state committed in a previous call. Skipping items, parallel active leaves, and completing multiple leaves together are rejected.",
			"Keep progress synchronized at meaningful execution boundaries, not just at kickoff and final verification. Mark a leaf in_progress when beginning its work, and completed once its required outcome and verification are supported by evidence, before moving to unrelated work. Keep unfinished or unverified work open.",
			"Batch related transitions only to complete the current leaf and start the next, in either argument order. Same-status evidence edits or clearing are allowed on any leaf; returning the current in_progress leaf to pending pauses it without advancing. Do not update mechanically after every tool call or defer unrelated updates until the end. Never infer completion from elapsed time or fabricate evidence. After compaction or resumption, reconcile the canonical checklist with available execution evidence and continue updating at these boundaries.",
			"If implementation evidence requires a structural change or revisiting completed work, call request_replan with the reason. Completed leaves cannot be reopened through progress updates. Replanning preserves completed work and evidence, resets active leaves to pending, and returns the plan to draft. After it succeeds, continue automatically with fresh read-only research, revise the draft, and call submit_plan; do not ask the user to restart planning. Explain the reason and proposed changes in the canonical summary, then wait for explicit approval before resuming implementation.",
			"Continuous execution does not override user pauses, genuine blockers, unresolved decisions requiring user input, or required project/host approval gates. Stop when those boundaries require it; never treat silence or elapsed time as approval.",
		].join("\n");
	}
	return "";
}

/** Whether the model needs the state's checkpoint in its context: for a draft or active plan, or an active goal. */
export function planningStateNeedsCheckpoint(state: PlanningState): boolean {
	return (
		state.goal?.status === "active" ||
		(state.plan !== null && (state.mode === "plan" || state.plan.phase === "active"))
	);
}

export function formatPlanCheckpoint(state: PlanningState): string {
	if (state.goal) return formatGoalCheckpoint(state.goal);
	if (!state.plan) return "";
	const marker = (status: PlanStepStatus): string =>
		status === "completed" ? "[x]" : status === "in_progress" ? "[>]" : "[ ]";
	/** An item's line, then its detail on a line of its own under it. */
	const itemLines = (item: PlanItem, number: string, indent: string): string[] => [
		`${indent}${number}. ${marker(item.status)} ${item.text}${item.note ? ` — ${item.note}` : ""} (id: ${item.id})`,
		...(item.detail ? [`${indent}   Detail: ${item.detail.replace(/\s+/g, " ")}`] : []),
	];
	const steps =
		state.plan.steps.length === 0
			? "(No checklist steps yet.)"
			: state.plan.steps
					.flatMap((step, index) => [
						...itemLines(step, `${index + 1}`, ""),
						...(step.substeps ?? []).flatMap((substep, substepIndex) =>
							itemLines(substep, `${index + 1}.${substepIndex + 1}`, "   "),
						),
					])
					.join("\n");
	return [
		"[VOLT PLAN CHECKPOINT — TRUSTED HOST STATE]",
		`Mode: ${state.mode}`,
		`Plan id: ${state.plan.id}`,
		`Revision: ${state.plan.revision}`,
		`Phase: ${state.plan.phase}`,
		state.plan.title ? `Title: ${state.plan.title}` : "",
		state.plan.summary ? `Summary: ${state.plan.summary}` : "",
		`Checklist:\n${steps}`,
	]
		.filter(Boolean)
		.join("\n\n");
}

/**
 * The host message that starts executing `plan`: the model's instructions and
 * checkpoint as its text, and the active planning state as its details, which
 * clients present instead of that text.
 */
export function createPlanExecutionMessage(plan: PlanState): {
	customType: typeof PLAN_EXECUTION_CUSTOM_TYPE;
	content: string;
	display: true;
	details: PlanningState;
} {
	return {
		customType: PLAN_EXECUTION_CUSTOM_TYPE,
		content: createPlanExecutionPrompt(plan),
		display: true,
		details: { mode: "build", plan: clonePlanState(plan) },
	};
}

export function createPlanExecutionPrompt(plan: PlanState): string {
	return [
		`Execute the approved plan${plan.title ? `: ${plan.title}` : "."}`,
		"Approval authorizes all remaining checklist items. Continue automatically after each verified item without per-item confirmation. Make routine implementation choices and debug or fix failures required by the current unfinished outcome within its approved scope.",
		"Work through the immutable checklist in order, one executable leaf at a time. Use update_plan_progress to start the earliest unfinished leaf as in_progress in a separate committed call before completing it. Completing the current leaf and starting the next may share one call. Group status is derived from its substeps. Verify the completed result. If the approved scope must change or completed work must be revisited, pause implementation with request_replan instead of rewriting or reopening it. After it succeeds, automatically research read-only, revise the draft with the reason and proposed changes in its summary, and call submit_plan. Wait for explicit approval before implementation resumes. Honor user pauses, genuine blockers, and required project/host approval gates.",
		formatPlanCheckpoint({ mode: "build", plan }),
	].join("\n\n");
}
