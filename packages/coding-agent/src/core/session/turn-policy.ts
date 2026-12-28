/**
 * The session's conversation policy ({@link SessionTurnPolicy}): extension
 * context, payload, message, and tool hooks; the session's tool-call and
 * tool-result policy; and the turn policies hosts register. Turn policies
 * compose into one: the session's own policy first, then each registered
 * turn policy in registration order. The reduction rules are plain functions
 * over an ordered list of policies.
 */

import type {
	AgentEvent,
	AgentLoopNextAction,
	AgentLoopNextActionContext,
	AgentMessage,
	AgentTool,
	Conversation,
	ConversationCompactionCause,
	ConversationCompactionCheck,
	ConversationCompactionDecision,
	ConversationDelivery,
	ConversationMessageOrigin,
	ConversationPolicy,
	ConversationPreparedDelivery,
} from "@hansjm10/volt-agent-core";
import type { ImageContent, JsonObject, JsonValue, TextContent } from "@hansjm10/volt-ai";
import type { AgentSessionTurnPolicy } from "../agent-session.ts";
import { cloneCanonicalData } from "../canonical-data.ts";
import { fileCallPath } from "../compaction/utils.ts";
import {
	ExtensionMessageRoleMismatchError,
	type ExtensionOperationOrigin,
	type ExtensionRunner,
	type ToolResultEvent,
} from "../extensions/index.ts";
import type { PolicyRegistration } from "../extensions/policy-registration.ts";
import { withoutExtensionServices } from "../extensions/services-runtime.ts";
import { withoutStaleMcpSummary } from "../mcp/result-summary.ts";
import { getClientMessageId } from "../messages.ts";
import {
	authorizeToolOperation,
	type OperationGrantProfile,
	type OperationResolution,
	operationProvidesResearchEvidence,
	RESEARCH_OPERATION_GRANT_PROFILE,
	resolverCanProvideResearchEvidence,
} from "../operation-authorization.ts";
import type { PlanningState } from "../planning.ts";
import type { SessionManager } from "../session-manager.ts";
import { worktreeCallConflict } from "../tools/worktree.ts";
import type { SessionExtensionServices } from "./extension-services.ts";
import { boundExtensionToolOutput } from "./extension-tool-output.ts";
import type { SessionJobs } from "./jobs.ts";
import { subagentDetailsForAbortedCall } from "./lifecycle.ts";
import { prefixOverhead, projectProviderPrefix } from "./provider-policy.ts";
import type { SessionRetry } from "./retry-policy.ts";
import type { SessionToolRuntime } from "./tool-runtime.ts";

export type NextActionPolicy = (
	context: AgentLoopNextActionContext,
	signal: AbortSignal,
) => AgentLoopNextAction | undefined | Promise<AgentLoopNextAction | undefined>;

function cloneMessages(messages: readonly AgentMessage[]): AgentMessage[] {
	return messages.map((message) => structuredClone(message));
}

/** An owned copy of an action; a policy's result never aliases loop state. */
function cloneNextAction(action: AgentLoopNextAction): AgentLoopNextAction {
	if (action.type === "stop") return { type: "stop" };
	if (action.type === "pause") {
		return {
			type: "pause",
			...(action.requestAuthority === undefined ? {} : { requestAuthority: action.requestAuthority }),
		};
	}
	return {
		type: "request",
		reason: action.reason,
		...(action.deliveries === undefined
			? {}
			: {
					deliveries: action.deliveries.map((delivery) => ({
						...(delivery.deliveryId === undefined ? {} : { deliveryId: delivery.deliveryId }),
						messages: cloneMessages(delivery.messages),
					})),
				}),
	};
}

/** An isolated copy of `context` suggesting `defaultAction`. Tools are shared; messages are copied. */
function cloneNextActionContext(
	context: AgentLoopNextActionContext,
	defaultAction: AgentLoopNextAction,
): AgentLoopNextActionContext {
	return {
		context: {
			systemPrompt: context.context.systemPrompt,
			messages: cloneMessages(context.context.messages),
			...(context.context.tools === undefined ? {} : { tools: [...context.context.tools] }),
		},
		newMessages: cloneMessages(context.newMessages),
		...(context.completedTurn === undefined
			? {}
			: {
					completedTurn: {
						message: structuredClone(context.completedTurn.message),
						toolResults: context.completedTurn.toolResults.map((message) => structuredClone(message)),
						disposition: context.completedTurn.disposition,
					},
				}),
		requestAuthority: context.requestAuthority,
		defaultAction: cloneNextAction(defaultAction),
	};
}

/**
 * Reduce the next action through `policies`, in order. Each policy sees the
 * action so far as its context's `defaultAction` and may replace it by
 * returning an action. Resolves the final action when any policy replaced the
 * suggestion, or undefined when none did.
 */
export async function reduceNextAction(
	context: AgentLoopNextActionContext,
	policies: Iterable<NextActionPolicy>,
	signal: AbortSignal,
): Promise<AgentLoopNextAction | undefined> {
	let current = context.defaultAction;
	let overridden = false;
	for (const policy of policies) {
		const pending = policy(cloneNextActionContext(context, current), signal);
		// Copy a synchronous result before yielding, so the policy cannot change it later.
		const result = pending instanceof Promise ? await pending : pending;
		if (result === undefined) continue;
		current = cloneNextAction(result);
		overridden = true;
	}
	return overridden ? current : undefined;
}

/** A tool-call decision: `block` prevents the call, and `reason` explains it. */
export interface ToolCallDecision {
	block?: boolean;
	reason?: string;
}

/** A tool call as the turn policies see it, carrying the decision so far. */
export interface TurnToolCall extends ToolCallDecision {
	type: "tool_call";
	toolCallId: string;
	toolName: string;
	input: JsonObject;
}

/** What a policy makes of a call: its decision, and the `input` the call runs with when the policy replaces it. */
export type ToolCallPolicyResult<TCall extends { input: object }> = ToolCallDecision & { input?: TCall["input"] };

export type ToolCallPolicy<TCall extends { input: object }> = (
	call: TCall & ToolCallDecision,
) => ToolCallPolicyResult<TCall> | undefined | Promise<ToolCallPolicyResult<TCall> | undefined>;

/**
 * Run every policy on a tool call, in order, even after one blocks it. Each
 * sees a copy of the call carrying the decision and input so far. A block is
 * final; the latest reason and input win. Resolves without `input` when no
 * policy replaced it.
 */
export async function reduceToolCall<TCall extends { input: object }>(
	call: TCall,
	policies: Iterable<ToolCallPolicy<TCall>>,
): Promise<ToolCallPolicyResult<TCall>> {
	const reduced: ToolCallPolicyResult<TCall> = {};
	for (const policy of policies) {
		const result = await policy(structuredClone({ ...call, ...reduced }));
		if (result?.block === true) reduced.block = true;
		if (result?.reason !== undefined) reduced.reason = result.reason;
		if (result?.input !== undefined) reduced.input = result.input;
	}
	return reduced;
}

/** A result's `details` with the path its call ran with. Details that are not a plain object have no place for it. */
function withRanPath(details: JsonValue | undefined, path: string): JsonValue {
	if (details === undefined || details === null) return { path };
	if (typeof details !== "object" || Object.getPrototypeOf(details) !== Object.prototype) return details;
	return { ...(details as JsonObject), path };
}

function ownTurnPolicy(policy: AgentSessionTurnPolicy): Readonly<AgentSessionTurnPolicy> {
	const { beforeToolCall, nextAction } = policy;
	if (
		(beforeToolCall !== undefined && typeof beforeToolCall !== "function") ||
		(nextAction !== undefined && typeof nextAction !== "function")
	)
		throw new TypeError("Expected turn policy callbacks");
	return Object.freeze({ beforeToolCall, nextAction });
}

export interface SessionTurnPolicyHost {
	readonly sessionManager: SessionManager;
	readonly retry: SessionRetry;
	conversation(): Conversation<AgentTool>;
	extensionRunner(): ExtensionRunner;
	extensionServices(): SessionExtensionServices;
	tools(): SessionToolRuntime;
	jobs(): SessionJobs;
	isDisposed(): boolean;
	/** Whether the session lost its log. */
	isLost(): boolean;
	/** Rejects once the session is disposed or has lost its log. */
	assertActive(): void;
	/** Rejects once the session has lost its log. */
	assertNotLost(): void;
	/** The names of the tools active for the session's requests. */
	activeToolNames(): string[];
	/** The capability profile Plan mode restricts tools to, or undefined in Build mode. */
	operationGrantProfile(): OperationGrantProfile | undefined;
	planningState(): PlanningState;
	/** Whether a successful read in the current branch generation satisfies the Plan research gate. */
	hasPlanResearch(): boolean;
	/** A successful read satisfied the Plan research gate in the current branch generation. */
	recordPlanResearch(): void;
	/** Run the extension hooks of a loop event; for `message_end`, resolves the message as the hooks left it. */
	emitExtensionEvent(event: AgentEvent): Promise<AgentMessage | undefined>;
	/** Record a fatal hook error of the running turn: the prompt that ran it rejects with it. */
	recordTurnFatalError(error: Error): void;
	/** A delivered input whose message hook failed: it fails when its turn ends. */
	failDelivery(clientMessageId: string, error: Error): void;
	/** What a delivery commits with besides its messages (the ready-plan transition), or undefined. */
	prepareDelivery(delivery: ConversationDelivery): ConversationPreparedDelivery | undefined;
	/** The automatic compaction policy. */
	compactionDecision(
		cause: Exclude<ConversationCompactionCause, "manual">,
		check: ConversationCompactionCheck,
	): ConversationCompactionDecision | undefined;
}

export class SessionTurnPolicy {
	private readonly host: SessionTurnPolicyHost;
	/** The registered turn policies, in registration order. */
	private readonly workToolPolicies = new Set<{ policy: Readonly<AgentSessionTurnPolicy> }>();
	private workPolicyRevision = 0n;
	/** Operations the Plan capability profile authorized, by tool call, until their results arrive. */
	private readonly authorizedOperationResolutions = new Map<string, OperationResolution>();
	/** A successful present runs alone. Keep its disposition apart from both result-editing hooks. */
	private finalPresentationId: string | undefined;

	constructor(host: SessionTurnPolicyHost) {
		this.host = host;
	}

	/** The registered turn policies, in registration order. */
	get registrations(): Iterable<{ readonly policy: Readonly<AgentSessionTurnPolicy> }> {
		return this.workToolPolicies;
	}

	/** Changes whenever a registered turn policy's tool-call gate changes. */
	get revision(): bigint {
		return this.workPolicyRevision;
	}

	/**
	 * The session's conversation policy: extension context, payload, and tool
	 * hooks; message hooks; the ready-plan transition; the composed next-action
	 * policies; extension services at request boundaries; retry; and compaction.
	 */
	createPolicy(): ConversationPolicy {
		return {
			transformContext: async (messages) => await this.host.extensionRunner().emitContext(messages),
			beforeProviderPayload: async (payload) =>
				this.host.extensionRunner().hasHandlers("before_provider_request")
					? await this.host.extensionRunner().emitBeforeProviderRequest(payload)
					: undefined,
			afterProviderResponse: async (response) => {
				if (!this.host.extensionRunner().hasHandlers("after_provider_response")) return;
				await this.host.extensionRunner().emit({
					type: "after_provider_response",
					status: response.status,
					headers: response.headers,
				});
			},
			beforeToolCall: async ({ assistantMessage, toolCall, args }, signal) => {
				// Refused before hooks and approvals see it: siblings would keep the tools it replaces.
				if (toolCall.name === "worktree" && this.host.tools().isTrustedBuiltin("worktree")) {
					const conflict = worktreeCallConflict(assistantMessage);
					if (conflict !== undefined) return { block: true, reason: conflict };
				}
				// A successful selection disables all tools for the reply, so no sibling may still need a follow-up.
				if (
					toolCall.name === "present" &&
					this.host.tools().isTrustedBuiltin("present") &&
					assistantMessage.content.filter((block) => block.type === "toolCall").length !== 1
				) {
					return { block: true, reason: "Call present alone after all work and verification are complete." };
				}
				const { input, ...decision } = await reduceToolCall<TurnToolCall>(
					{ type: "tool_call", toolCallId: toolCall.id, toolName: toolCall.name, input: args },
					this.toolCallPolicies(signal),
				);
				// The check must see every other call's result. Compare blocks, since providers can reuse call IDs.
				if (
					!decision.block &&
					toolCall.name === "update_goal" &&
					this.host.tools().isTrustedBuiltin("update_goal") &&
					(input ?? args).finish &&
					assistantMessage.content.findLast((block) => block.type === "toolCall") !== toolCall
				) {
					return {
						block: true,
						reason:
							"Nothing was saved by this update: update_goal with finish: true must be the last tool call in your response. Retry it after the other calls have run.",
					};
				}
				return { ...decision, ...(input === undefined ? {} : { args: input }) };
			},
			afterToolCall: async ({ toolCall, args, result, isError }, signal) => {
				const path = fileCallPath(toolCall.name, args);
				const details = result.details as JsonValue | undefined;
				const reviewed = this.toolResult(
					{
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						input: args,
						content: result.content,
						...(details === undefined ? {} : { details }),
						isError,
					},
					{ signal },
				);
				if (
					toolCall.name === "present" &&
					result.disposition === "final_response" &&
					this.host.tools().isTrustedBuiltin("present")
				) {
					const final = await reviewed;
					if (!(final?.isError ?? isError)) this.finalPresentationId = toolCall.id;
					return final;
				}
				if (path === undefined) return await reviewed;
				// Summaries list the file by this path, so the result keeps it whatever the hooks return.
				try {
					const final = await reviewed;
					return { ...final, details: withRanPath(final?.details === undefined ? details : final.details, path) };
				} catch (error) {
					// The result the agent loop makes of a policy that failed, with the path: the tool has run.
					const text = error instanceof Error ? error.message : String(error);
					return { content: [{ type: "text", text }], details: { path }, isError: true };
				}
			},
			messageEnd: async (message, _signal, origin) => await this.messageEnd(message, origin),
			prepareDelivery: (delivery) => this.host.prepareDelivery(delivery),
			nextAction: (context, signal) => {
				this.host.assertActive();
				return reduceNextAction(context, this.nextActionPolicies(), signal);
			},
			providerPrefix: (request) => projectProviderPrefix(this.host.tools(), request),
			requestBoundary: async (boundary, context, signal) => {
				const { model, state } = this.host.conversation();
				const prefix =
					model &&
					boundary.batch &&
					projectProviderPrefix(this.host.tools(), {
						model,
						state,
						context,
						authority: boundary.requestAuthority,
						dropEntryId: undefined,
					});
				return await this.host
					.extensionServices()
					.collect(boundary, context, signal, prefixOverhead(context, prefix));
			},
			retry: (_error, attempt, message) => this.host.retry.delay(message, attempt),
			compaction: (_usage, cause, check) => this.host.compactionDecision(cause, check),
		};
	}

	/** Own callback snapshots; explicit updates/invalidation revoke earlier managed authorization. */
	register(policy: AgentSessionTurnPolicy): PolicyRegistration<AgentSessionTurnPolicy> {
		this.host.assertActive();
		const workPolicy = { policy: ownTurnPolicy(policy) };
		const changed = (previous: Readonly<AgentSessionTurnPolicy>, next: Readonly<AgentSessionTurnPolicy>) => {
			if (previous.beforeToolCall || next.beforeToolCall) this.workPolicyRevision++;
		};
		this.workToolPolicies.add(workPolicy);
		changed({}, workPolicy.policy);
		let registered = true;
		const assertRegistered = () => {
			this.host.assertActive();
			if (!registered) throw new Error("Policy registration has been removed");
		};
		const remove = () => {
			if (!registered) return;
			registered = false;
			this.workToolPolicies.delete(workPolicy);
			changed(workPolicy.policy, {});
		};
		return Object.freeze(
			Object.assign(remove, {
				update: (next: AgentSessionTurnPolicy) => {
					assertRegistered();
					const previous = workPolicy.policy;
					workPolicy.policy = ownTurnPolicy(next);
					changed(previous, workPolicy.policy);
				},
				invalidate: () => {
					assertRegistered();
					changed(workPolicy.policy, workPolicy.policy);
				},
			}),
		);
	}

	/** A run ended: aborted tool calls can skip their result, so no authorization record outlives its run. */
	clearRunRecords(): void {
		this.authorizedOperationResolutions.clear();
		this.finalPresentationId = undefined;
	}

	/**
	 * Extension message hooks before a message commits. A delivered message
	 * gets `message_start` and `message_end` as it is prepared; a message the
	 * loop produced gets `message_end`. A role change is a terminal failure: the
	 * prompt that ran the turn rejects with it, and a delivered input fails.
	 */
	private async messageEnd(
		message: AgentMessage,
		origin: ConversationMessageOrigin,
	): Promise<AgentMessage | undefined> {
		if (this.host.isDisposed() || this.host.isLost()) return undefined;
		try {
			if (origin === "delivery") {
				if (
					!this.host.extensionRunner().hasHandlers("message_start") &&
					!this.host.extensionRunner().hasHandlers("message_end")
				) {
					return undefined;
				}
				const owned = cloneCanonicalData(message, "Delivery message");
				await this.host.emitExtensionEvent({ type: "message_start", message: owned });
			}
			// Only direct calls to extension tools need this guard. A run_code
			// script gets the original result and bounds its own output.
			const extensionResult =
				origin === "loop" && message.role === "toolResult" && this.isExtensionTool(message.toolName);
			const emitted = await this.host.emitExtensionEvent({ type: "message_end", message });
			const replacement =
				message.role === "toolResult" && emitted?.role === "toolResult"
					? withoutStaleMcpSummary(
							{ name: message.toolName, extensionOwned: this.isExtensionTool(message.toolName) },
							message,
							emitted,
						)
					: emitted;
			const final = replacement ?? message;
			if (
				origin === "loop" &&
				message.role === "toolResult" &&
				message.toolName === "present" &&
				final.role === "toolResult" &&
				this.host.tools().isTrustedBuiltin("present")
			) {
				// Record what the loop will do, not what the hook-edited gallery looks like.
				const finalResponse = this.finalPresentationId === message.toolCallId;
				this.finalPresentationId = undefined;
				const { details } = final;
				if (details !== null && typeof details === "object" && !Array.isArray(details)) {
					return { ...final, details: { ...details, finalResponse } };
				}
			}
			// Save only the text left by tool_result and message_end hooks.
			if (extensionResult && final.role === "toolResult") {
				return await boundExtensionToolOutput(final, this.host.tools().outputDirectory);
			}
			return replacement;
		} catch (error) {
			const fatalError = error instanceof Error ? error : new Error(String(error));
			if (error instanceof ExtensionMessageRoleMismatchError) {
				this.host.recordTurnFatalError(fatalError);
				const clientMessageId = getClientMessageId(message);
				if (clientMessageId !== undefined) this.host.failDelivery(clientMessageId, fatalError);
			}
			throw fatalError;
		}
	}

	private isExtensionTool(toolName: string): boolean {
		return this.host.tools().registeredEntry(toolName)?.extensionId !== undefined;
	}

	/** The registered turn policies' next-action policies; a policy without one costs no copy of the context. */
	private *nextActionPolicies(): Generator<NextActionPolicy> {
		for (const registration of this.workToolPolicies) {
			const snapshot = registration.policy;
			if (!snapshot.nextAction) continue;
			yield (context, signal) => withoutExtensionServices(() => snapshot.nextAction?.(context, signal));
		}
	}

	/**
	 * The session's tool-call policy (activity, extensions, capability profile), then registered turn policies.
	 * Only the session's own policy replaces the call's input: with what the extension hooks left.
	 * `origin` attributes the call for extension hooks: the agent's own calls, or a code mode script's.
	 */
	*toolCallPolicies(
		signal: AbortSignal | undefined,
		origin: ExtensionOperationOrigin = { kind: "agent" },
	): Generator<ToolCallPolicy<TurnToolCall>> {
		yield (event) => this.toolCall(event, signal, origin);
		for (const registration of this.workToolPolicies) {
			yield async (event) => {
				const snapshot = registration.policy;
				if (!signal) return undefined;
				const decision = await withoutExtensionServices(() => snapshot.beforeToolCall?.(event, signal));
				return decision && { block: decision.block, reason: decision.reason };
			};
		}
	}

	private async toolCall(
		event: {
			toolName: string;
			toolCallId: string;
			input: JsonObject;
		},
		signal: AbortSignal | undefined,
		origin: ExtensionOperationOrigin,
	): Promise<ToolCallPolicyResult<TurnToolCall> | undefined> {
		this.host.assertNotLost();
		if (!this.host.activeToolNames().includes(event.toolName)) {
			return {
				block: true,
				reason: this.host.operationGrantProfile()
					? `The active capability profile does not expose ${event.toolName}.`
					: `Tool ${event.toolName} is no longer active for this session.`,
			};
		}
		if (!this.host.extensionRunner().hasHandlers("tool_call")) return this.authorizeCall(event);
		const hooked = { type: "tool_call" as const, ...event };
		const decision = await this.host.extensionRunner().emitToolCall(hooked, { origin, signal });
		// What is checked is what runs. A hook may have replaced `input`, and one that kept a reference to it cannot
		// change this copy. A hook that removed the input leaves an empty one: the original must not run.
		const input = structuredClone(hooked.input ?? {});
		const denied = decision?.block ? decision : this.authorizeCall({ ...event, input });
		return { ...(denied ?? decision), input };
	}

	/** Check a call, with the input it will run with, against the active capability profile. */
	private authorizeCall(event: {
		toolName: string;
		toolCallId: string;
		input: JsonObject;
	}): ToolCallDecision | undefined {
		const profile = this.host.operationGrantProfile();
		if (profile) {
			const tools = this.host.tools();
			const decision = authorizeToolOperation(tools.trustedOperationResolver(event.toolName), event.input, profile);
			if (!decision.allowed) {
				return {
					block: true,
					reason: `The ${profile.id} capability profile blocked ${event.toolName}: ${decision.reason ?? "operation denied"}.`,
				};
			}
			if (event.toolName === "submit_plan" && !this.host.hasPlanResearch()) {
				const researchToolAvailable = tools
					.toolNames()
					.some((name) =>
						resolverCanProvideResearchEvidence(
							tools.trustedOperationResolver(name),
							RESEARCH_OPERATION_GRANT_PROFILE,
						),
					);
				return {
					block: true,
					reason: researchToolAvailable
						? "Plan mode requires at least one successful read operation before submitting a plan."
						: "Plan mode requires research evidence before submitting, but this session exposes no research-capable tools, so submit_plan cannot succeed. Tell the user their host configuration disables every builtin read tool.",
				};
			}
			this.authorizedOperationResolutions.set(event.toolCallId, decision.resolution);
		}
		return undefined;
	}

	/**
	 * The session's tool-result policy: Plan research evidence, aborted subagent
	 * details, and extension `tool_result` hooks. A background job's start
	 * acknowledgement passes unchanged; the job's settled result passes here
	 * with `backgroundCompletion`. `signal` is the signal the hooks observe: the
	 * caller's own, such as the running operation's, a job's, or a script call's.
	 * `origin` attributes the call for extension hooks.
	 */
	async toolResult(
		event: {
			toolName: string;
			toolCallId: string;
			input: JsonObject;
			content: Array<TextContent | ImageContent>;
			details?: JsonValue;
			isError: boolean;
		},
		options: {
			signal: AbortSignal | undefined;
			backgroundCompletion?: boolean;
			origin?: ExtensionOperationOrigin;
		},
	): Promise<{ content: Array<TextContent | ImageContent>; details?: JsonValue; isError: boolean } | undefined> {
		this.host.assertNotLost();
		const { signal, backgroundCompletion = false, origin = { kind: "agent" } } = options;
		if (!backgroundCompletion && this.host.jobs().takeStartAcknowledgement(event.toolName, event.toolCallId)) {
			// A start acknowledgement is not the native tool's completed result.
			// The worker invokes the original result policy once, at settlement.
			return undefined;
		}
		const resolution = this.authorizedOperationResolutions.get(event.toolCallId);
		this.authorizedOperationResolutions.delete(event.toolCallId);
		if (
			!event.isError &&
			this.host.planningState().mode === "plan" &&
			resolution !== undefined &&
			operationProvidesResearchEvidence(resolution)
		) {
			this.host.recordPlanResearch();
		}
		const abortedSubagentDetails = event.isError
			? subagentDetailsForAbortedCall(this.host.sessionManager, {
					type: "toolCall",
					id: event.toolCallId,
					name: event.toolName,
					arguments: event.input,
				})
			: undefined;
		if (!this.host.extensionRunner().hasHandlers("tool_result")) {
			return abortedSubagentDetails
				? { content: event.content, details: abortedSubagentDetails, isError: event.isError }
				: undefined;
		}
		const hookResult = await this.host.extensionRunner().emitToolResult(
			{
				type: "tool_result",
				...event,
			} satisfies ToolResultEvent,
			{ origin, signal },
		);
		const finalDetails =
			hookResult?.details !== undefined
				? (hookResult.details as JsonValue)
				: (abortedSubagentDetails ?? event.details);
		return cloneCanonicalData(
			withoutStaleMcpSummary({ name: event.toolName, extensionOwned: this.isExtensionTool(event.toolName) }, event, {
				content: hookResult?.content ?? event.content,
				...(finalDetails === undefined ? {} : { details: finalDetails }),
				isError: hookResult?.isError ?? event.isError,
			}),
			`Extension tool_result output for ${event.toolName}`,
		);
	}
}
