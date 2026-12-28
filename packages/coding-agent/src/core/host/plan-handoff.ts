/**
 * A ready plan executed in a new conversation. The new conversation's log is
 * written before it opens: the source's review state, the approved plan with
 * its execution, and the source's model, thinking level, and fast mode. Once
 * it opened, the source records the plan as handed off through the source
 * conversation while it is still open, before the client leaves it, so the
 * source's log is never reopened by a second writer. If work remains, execution starts
 * in the new conversation after the move, or, for a client redirected to a
 * conversation that opens for it elsewhere, is queued in the new log as
 * durable host input that starts once that conversation recovers its input.
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonValue } from "@hansjm10/volt-ai";
import type { AgentSession } from "../agent-session.ts";
import type { ReplacedSessionContext } from "../extensions/index.ts";
import {
	assertPlanRevision,
	assertSequentialPlanExecution,
	clonePlanState,
	createPlanExecutionMessage,
	getPlanExecutionPhase,
	type PlanExecution,
	type PlanExecutionStrategy,
	type PlanningState,
	type PlanState,
} from "../planning.ts";
import { captureReviewStateForHandoff, restoreReviewStateFromHandoff } from "../review-state.ts";
import type { LogWriter } from "../session-writer.ts";
import type { ConversationHost } from "./conversation-host.ts";
import type { HostedConversation } from "./hosted-conversation.ts";
import { openNewSession } from "./session-intents.ts";
import type { HostClient } from "./targets.ts";

export interface PlanHandoff {
	readonly phase: "active" | "completed";
	/** Writes the new conversation's log before it opens. */
	setup(writer: LogWriter): Promise<void>;
	/** Queues the execution turn in the new conversation's log, after `setup`, instead of `start`. */
	queueStart(writer: LogWriter): Promise<void>;
	/** Records the plan as handed off in the still-open source, once the new conversation opened. */
	beforeMove(source: HostedConversation): Promise<PlanningState>;
	/** Checks the restored plan after the move and starts a turn only if work remains. */
	start(target: AgentSession, context: ReplacedSessionContext): Promise<void>;
}

/** Hand `plan`, ready at `expectedRevision` in `source`, to a new conversation. */
export function createPlanHandoff(source: AgentSession, plan: PlanState, expectedRevision: number): PlanHandoff {
	assertSequentialPlanExecution(plan);
	const sourceSessionId = source.sessionId;
	const model = source.model;
	const thinkingLevel = source.thinkingLevel;
	const fastMode = source.fastModeEnabled;
	const reviewState = captureReviewStateForHandoff(source.sessionManager);
	const phase = getPlanExecutionPhase(plan);
	let approvedPlan: (PlanState & { execution: PlanExecution }) | undefined;
	return {
		phase,
		async setup(writer) {
			await restoreReviewStateFromHandoff(writer, reviewState);
			const execution: PlanExecution = {
				id: randomUUID(),
				approvedRevision: expectedRevision,
				strategy: "new_session",
				sourceSessionId,
				targetSessionId: writer.sessionManager.getSessionId(),
			};
			approvedPlan = { ...clonePlanState(plan), revision: plan.revision + 1, phase, execution };
			await writer.appendPlanningState({ mode: "build", plan: approvedPlan });
			if (model) await writer.appendModelChange(model.provider, model.id);
			await writer.appendThinkingLevelChange(thinkingLevel);
			if (fastMode) await writer.appendFastModeChange(true);
		},
		async queueStart(writer) {
			if (!approvedPlan) throw new Error("Plan execution session was not initialized");
			if (phase === "completed") return;
			// The same message `start` sends: the turn it triggers is the execution.
			const message = createPlanExecutionMessage(approvedPlan);
			// A planning state is plain JSON data: its parser admits nothing else.
			const details = message.details as unknown as JsonValue;
			await writer.queueHostMessages("steer", [{ role: "custom", ...message, details, timestamp: Date.now() }]);
		},
		async beforeMove(from) {
			if (!approvedPlan) throw new Error("Plan execution session was not initialized");
			if (from.session !== source) throw new Error("The plan's source session changed");
			return source.markPlanHandedOff(plan.id, expectedRevision, approvedPlan.execution);
		},
		async start(target, context) {
			const restored = target.planningState;
			if (!approvedPlan || restored.mode !== "build" || !isDeepStrictEqual(restored.plan, approvedPlan)) {
				throw new Error("Plan execution session did not restore its approved plan");
			}
			if (phase === "completed") return;
			void context
				.sendMessage(createPlanExecutionMessage(approvedPlan), { triggerTurn: true })
				.catch(() => undefined);
		},
	};
}

/**
 * Approve one exact ready-plan revision of the conversation
 * `client` is on. The execution snapshot is durable before provider work
 * begins, so retries observe the same execution identity instead of starting
 * a second run. A `new_session` execution moves the client to a new
 * conversation (see `createPlanHandoff`).
 */
export async function executePlan(
	host: ConversationHost,
	client: HostClient,
	planId: string,
	expectedRevision: number,
	strategy: PlanExecutionStrategy,
	assertConversationGenerationCurrent?: () => void,
): Promise<{ planning: PlanningState; selectedSessionId: string; started: boolean }> {
	const source = host.conversationOf(client);
	if (!source) throw new Error("The client is not attached to a conversation");
	const sourceSession = source.session;
	if (sourceSession.isReviewDiscussion && strategy === "new_session") {
		throw new Error("Finding discussions execute plans in the current context; reset through the source review");
	}
	const sourcePlanning = sourceSession.planningState;
	const currentPlan = sourcePlanning.plan;
	if (
		currentPlan?.id === planId &&
		currentPlan.execution?.approvedRevision === expectedRevision &&
		currentPlan.execution.strategy === strategy
	) {
		return {
			planning: sourcePlanning,
			selectedSessionId: currentPlan.execution.targetSessionId,
			started: false,
		};
	}
	assertPlanRevision(sourcePlanning, planId, expectedRevision);
	const sourcePlan = sourcePlanning.plan;
	if (sourcePlan.phase !== "ready") {
		throw new Error("Only a ready plan can be executed");
	}
	assertConversationGenerationCurrent?.();

	if (strategy === "retain_context") {
		const execution: PlanExecution = {
			id: randomUUID(),
			approvedRevision: expectedRevision,
			strategy,
			sourceSessionId: sourceSession.sessionId,
			targetSessionId: sourceSession.sessionId,
		};
		const result = await sourceSession.activatePlan(planId, expectedRevision, execution);
		const approved = result.planning.plan;
		const started = result.activated && approved?.phase === "active";
		if (started) {
			void sourceSession
				.sendCustomMessage(createPlanExecutionMessage(approved), { triggerTurn: true })
				.catch(() => undefined);
		}
		return {
			planning: result.planning,
			selectedSessionId: sourceSession.sessionId,
			started,
		};
	}

	// The new session is written before it opens; the source records the handoff while still open.
	const handoff = createPlanHandoff(sourceSession, sourcePlan, expectedRevision);
	const sourceSessionRef = sourceSession.sessionRef;
	// A redirected client's new conversation opens for it elsewhere or later:
	// if work remains, its log queues the execution turn for input recovery.
	const redirected = client.move.kind === "redirect";
	// Redirecting the last client can dispose the source before openNewSession returns.
	let handedOff: PlanningState | undefined;
	const opened = await openNewSession(host, client, {
		...(sourceSessionRef ? { parentSessionRef: sourceSessionRef } : {}),
		setup: async (writer) => {
			await handoff.setup(writer);
			if (redirected) await handoff.queueStart(writer);
		},
		beforeMove: async (from) => {
			handedOff = await handoff.beforeMove(from);
		},
		...(redirected
			? {}
			: {
					withSession: async (context: ReplacedSessionContext) => {
						const target = host.conversationOf(client);
						if (!target) throw new Error("Plan execution session was not created");
						await handoff.start(target.session, context);
					},
				}),
		...(assertConversationGenerationCurrent ? { assertConversationGenerationCurrent } : {}),
	});
	const planning = redirected ? handedOff : host.conversationOf(client)?.session.planningState;
	if (opened.cancelled || (!redirected && !opened.seeded) || !planning) {
		throw new Error("Plan execution session was not created");
	}
	return {
		planning,
		selectedSessionId: opened.sessionId,
		started: handoff.phase === "active",
	};
}
