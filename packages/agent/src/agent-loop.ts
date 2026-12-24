/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	applyReplayPolicy,
	type Context,
	createProviderError,
	EMPTY_RESPONSE_CODE,
	EventStream,
	type JsonObject,
	type ToolResultMessage,
	validateToolArguments,
} from "@hansjm10/volt-ai";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentLoopDelivery,
	AgentLoopDeliveryOutcome,
	AgentLoopNextAction,
	AgentLoopNextActionContext,
	AgentMessage,
	AgentRequestAuthority,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	InvalidArgumentsDetails,
	StreamFn,
	ToolBatchDisposition,
	ToolCallOrigin,
	ToolExecutionMode,
} from "./types.ts";

export const FINAL_RESPONSE_POLICY =
	"[VOLT FINAL RESPONSE — TRUSTED RUNTIME POLICY]\nProvide one final assistant response summarizing the completed work and verification. Do not call tools or begin additional implementation.";

type PassiveAgentEventSink = (event: AgentEvent) => void;
type AsyncPassiveAgentEventSink = (event: AgentEvent) => Promise<void>;
type ReplacingAgentEventSink = (event: AgentEvent) => AgentMessage | undefined;
type AsyncReplacingAgentEventSink = (event: AgentEvent) => Promise<AgentMessage | undefined>;

export type AgentEventSink =
	| PassiveAgentEventSink
	| AsyncPassiveAgentEventSink
	| ReplacingAgentEventSink
	| AsyncReplacingAgentEventSink;

type AgentEventSinkResult = Awaited<ReturnType<AgentEventSink>>;

/** Delivery settlement that stops the current low-level loop before a provider request. */
export class AgentDeliverySettlementError extends Error {
	readonly outcome: "retained" | "terminally_failed";
	readonly deliveryId: string | undefined;
	readonly settlementError: Error;

	constructor(outcome: "retained" | "terminally_failed", deliveryId: string | undefined, settlementError: Error) {
		super(settlementError.message);
		this.name = "AgentDeliverySettlementError";
		this.outcome = outcome;
		this.deliveryId = deliveryId;
		this.settlementError = settlementError;
	}
}

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => {
			stream.end(messages);
		},
		(error: unknown) => {
			stream.fail(error);
		},
	);

	return stream;
}

/**
 * Continue an agent loop from the current context without an initial delivery.
 * The next-action dispatcher may still attach a user delivery before the first
 * request, including when the retained transcript ends with an assistant.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then(
		(messages) => {
			stream.end(messages);
		},
		(error: unknown) => {
			stream.fail(error);
		},
	);

	return stream;
}

export async function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context, messages: [...context.messages] };
	const initialAction: AgentLoopNextAction = {
		type: "request",
		reason: prompts.length > 0 ? "delivery" : "continuation",
		...(prompts.length > 0 ? { deliveries: [{ messages: prompts }] } : {}),
	};

	await emit({ type: "agent_start" });
	await runDispatchedLoop(currentContext, newMessages, config, initialAction, signal, emit, streamFn);
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}
	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context, messages: [...context.messages] };
	await emit({ type: "agent_start" });
	await runDispatchedLoop(
		currentContext,
		newMessages,
		config,
		{ type: "request", reason: "continuation" },
		signal,
		emit,
		streamFn,
	);
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/** Main request state machine shared by prompt and continuation runs. */
async function runDispatchedLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	initialAction: AgentLoopNextAction,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFn: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let completedTurn: AgentLoopNextActionContext["completedTurn"];
	let requestAuthority: AgentRequestAuthority = "provider";
	let defaultAction = initialAction;

	while (true) {
		if (signal?.aborted) {
			if (completedTurn) {
				await emitBoundaryAbort(currentContext, newMessages, config, emit);
			}
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}

		const actionContext: AgentLoopNextActionContext = {
			context: currentContext,
			newMessages,
			...(completedTurn === undefined ? {} : { completedTurn }),
			requestAuthority,
			defaultAction,
		};
		const hostAction = await resolveNextAction(config, actionContext);
		if (signal?.aborted && completedTurn) {
			await emitBoundaryAbort(currentContext, newMessages, config, emit);
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}
		const action =
			requestAuthority === "final_response" && hostAction.type !== "pause"
				? ({ type: "request", reason: "final_response" } as const)
				: hostAction;

		if (action.type !== "request") {
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}

		const finalizedDeliveries = await emitDeliveries(
			"deliveries" in action ? (action.deliveries ?? []) : [],
			currentContext,
			newMessages,
			emit,
			signal,
			config.beginDelivery,
		);
		if (action.reason === "delivery" && finalizedDeliveries.length === 0) {
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}
		const requestContext = {
			...actionContext,
			context: currentContext,
			reason: action.reason,
			deliveries: finalizedDeliveries,
		};
		const requestSnapshot = signal?.aborted ? undefined : await config.prepareRequest?.(requestContext);
		if (requestSnapshot) {
			currentContext = requestSnapshot.context ?? currentContext;
			config = {
				...config,
				model: requestSnapshot.model ?? config.model,
			};
			if (requestSnapshot.thinkingLevel === "off") {
				delete config.reasoning;
			} else if (requestSnapshot.thinkingLevel !== undefined) {
				config.reasoning = requestSnapshot.thinkingLevel;
			}
		}

		let turnStarted = false;
		if (!signal?.aborted) {
			await emit({ type: "turn_start" });
			turnStarted = true;
		}
		const isFinalResponse = action.reason === "final_response";
		const providerContext = isFinalResponse
			? {
					...currentContext,
					tools: [],
					systemPrompt: `${currentContext.systemPrompt}\n\n${FINAL_RESPONSE_POLICY}`,
				}
			: currentContext;
		const message = signal?.aborted
			? undefined
			: await streamAssistantResponse(
					providerContext,
					config,
					signal,
					emit,
					{ cancelOnPreflightAbort: true, validateProviderTail: true },
					streamFn,
				);
		if (!message) {
			if (!turnStarted) await emit({ type: "turn_start" });
			const preflightAbortedMessage = {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				api: config.model.api,
				provider: config.model.provider,
				model: config.model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "aborted",
				error: createProviderError("aborted", "Request was aborted"),
				timestamp: Date.now(),
			} satisfies AssistantMessage;
			currentContext.messages.push(preflightAbortedMessage);
			await emit({ type: "message_start", message: preflightAbortedMessage });
			const replacement = await emit({ type: "message_end", message: preflightAbortedMessage });
			const abortedMessage = resolveMessageReplacement(preflightAbortedMessage, replacement);
			currentContext.messages[currentContext.messages.length - 1] = abortedMessage;
			newMessages.push(abortedMessage);
			await emit({ type: "turn_end", message: abortedMessage, toolResults: [] });
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}
		if (providerContext !== currentContext) {
			currentContext.messages = providerContext.messages;
		}
		newMessages.push(message);
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			await emit({ type: "turn_end", message, toolResults: [] });
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}

		const toolCalls = message.content.filter((content) => content.type === "toolCall");
		const toolResults: ToolResultMessage[] = [];
		let disposition: ToolBatchDisposition = "continue";
		if (toolCalls.length > 0) {
			if (isFinalResponse) {
				for (const toolCall of toolCalls) {
					const result: ToolResultMessage = {
						role: "toolResult",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						content: [{ type: "text", text: "Tools are disabled for the final response." }],
						details: {},
						isError: true,
						timestamp: Date.now(),
					};
					toolResults.push(await emitCompletedMessage(result, emit));
				}
			} else {
				const executedToolBatch = await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				disposition = executedToolBatch.disposition;
			}
			for (const result of toolResults) {
				currentContext.messages.push(result);
				newMessages.push(result);
			}
		}

		const abortedBeforeTurnEnd = signal?.aborted === true;
		await emit({ type: "turn_end", message, toolResults });
		completedTurn = { message, toolResults, disposition };
		if (signal?.aborted) {
			if (toolCalls.length > 0 || !abortedBeforeTurnEnd) {
				await emitBoundaryAbort(currentContext, newMessages, config, emit);
			}
			await emit({ type: "agent_end", messages: newMessages });
			return;
		}
		if (isFinalResponse) {
			requestAuthority = "provider";
			defaultAction = { type: "stop" };
		} else if (disposition === "final_response") {
			requestAuthority = "final_response";
			defaultAction = { type: "request", reason: "final_response" };
		} else if (toolCalls.length > 0 && disposition === "continue") {
			requestAuthority = "tool_continuation";
			defaultAction = { type: "request", reason: "continuation" };
		} else {
			requestAuthority = "provider";
			defaultAction = { type: "stop" };
		}
	}
}

async function emitBoundaryAbort(
	currentContext: AgentContext,
	newMessages: AgentMessage[],
	config: AgentLoopConfig,
	emit: AgentEventSink,
): Promise<void> {
	const marker = {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: config.model.api,
		provider: config.model.provider,
		model: config.model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "aborted",
		error: createProviderError("aborted", "Request was aborted"),
		timestamp: Date.now(),
	} satisfies AssistantMessage;
	await emit({ type: "turn_start" });
	await emit({ type: "message_start", message: marker });
	const replacement = await emit({ type: "message_end", message: marker });
	const finalizedMarker = resolveMessageReplacement(marker, replacement);
	currentContext.messages.push(finalizedMarker);
	newMessages.push(finalizedMarker);
	await emit({ type: "turn_end", message: finalizedMarker, toolResults: [] });
}

async function resolveNextAction(
	config: AgentLoopConfig,
	context: AgentLoopNextActionContext,
): Promise<AgentLoopNextAction> {
	return config.nextAction ? await config.nextAction(context) : context.defaultAction;
}

async function emitDeliveries(
	deliveries: AgentLoopDelivery[],
	context: AgentContext,
	newMessages: AgentMessage[],
	emit: AgentEventSink,
	signal: AbortSignal | undefined,
	beginDelivery:
		| ((delivery: AgentLoopDelivery) => AgentLoopDeliveryOutcome | Promise<AgentLoopDeliveryOutcome>)
		| undefined,
): Promise<AgentLoopDelivery[]> {
	const finalizedDeliveries: AgentLoopDelivery[] = [];
	for (const delivery of deliveries) {
		if (signal?.aborted) continue;
		const settlement = beginDelivery ? await beginDelivery(delivery) : { outcome: "committed" as const };
		if (settlement.outcome === "revoked") continue;
		if (settlement.outcome === "retained" || settlement.outcome === "terminally_failed") {
			throw new AgentDeliverySettlementError(settlement.outcome, delivery.deliveryId, settlement.error);
		}
		await emit({
			type: "delivery_start",
			...(delivery.deliveryId === undefined ? {} : { deliveryId: delivery.deliveryId }),
			messages: delivery.messages,
		});
		const finalizedMessages: AgentMessage[] = [];
		for (const message of delivery.messages) {
			const finalizedMessage = await emitCompletedMessage(message, emit, delivery.deliveryId);
			context.messages.push(finalizedMessage);
			newMessages.push(finalizedMessage);
			finalizedMessages.push(finalizedMessage);
		}
		finalizedDeliveries.push({
			...delivery,
			messages: finalizedMessages,
		});
	}
	return finalizedDeliveries;
}

/**
 * A response that ends the turn after tool results with nothing to show or run: no blocks, or only
 * blank text. Some models do this when a tool result already holds the answer, and the user would
 * get no reply. It becomes a retryable error, so the host's retry policy asks again and reports the
 * failure when retries run out.
 */
function failEmptyReply(message: AssistantMessage, afterToolResult: boolean): AssistantMessage {
	if (!afterToolResult || message.stopReason !== "stop") return message;
	if (!message.content.every((block) => block.type === "text" && block.text.trim().length === 0)) return message;
	return {
		...message,
		stopReason: "error",
		error: createProviderError("server", "The model ended its turn without replying after a tool result.", {
			providerCode: EMPTY_RESPONSE_CODE,
		}),
	};
}

/** Whether a request answers tool results: its transcript ends with one, ignoring failed attempts after it. */
function answersToolResult(messages: readonly AgentMessage[]): boolean {
	const last = messages.findLast((message) => !(message.role === "assistant" && message.stopReason === "error"));
	return last?.role === "toolResult";
}

interface StreamAssistantResponsePolicy {
	cancelOnPreflightAbort: boolean;
	validateProviderTail: boolean;
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	policy: StreamAssistantResponsePolicy,
	streamFn: StreamFn,
): Promise<AssistantMessage | undefined> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}
	if (policy.cancelOnPreflightAbort && signal?.aborted) return undefined;
	// Read before conversion: the replay policy replaces a failed attempt with a note to the model.
	const afterToolResult = answersToolResult(messages);

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);
	if (policy.cancelOnPreflightAbort && signal?.aborted) return undefined;
	if (policy.validateProviderTail && llmMessages.at(-1)?.role === "assistant") {
		throw new Error("Cannot request with an assistant message at the provider transcript tail");
	}

	// Build LLM context; providers apply only model-dependent normalization to the replayed messages.
	const llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: applyReplayPolicy(llmMessages),
		...(context.tools === undefined ? {} : { tools: context.tools }),
	};

	const streamOptions = {
		...config,
		...(signal === undefined ? {} : { signal }),
	};
	if (policy.cancelOnPreflightAbort && signal?.aborted) return undefined;
	const response = await streamFn(config.model, llmContext, streamOptions);

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = event.snapshot;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: partialMessage });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.snapshot;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: partialMessage,
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = failEmptyReply(await response.result(), afterToolResult);
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: finalMessage });
				}
				const replacement = await emit({ type: "message_end", message: finalMessage });
				const emittedMessage = resolveMessageReplacement(finalMessage, replacement);
				context.messages[context.messages.length - 1] = emittedMessage;
				return emittedMessage;
			}
		}
	}

	const finalMessage = failEmptyReply(await response.result(), afterToolResult);
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: finalMessage });
	}
	const replacement = await emit({ type: "message_end", message: finalMessage });
	const emittedMessage = resolveMessageReplacement(finalMessage, replacement);
	context.messages[context.messages.length - 1] = emittedMessage;
	return emittedMessage;
}

/**
 * The execution mode a tool declares for a call with these arguments, or undefined when it declares none.
 * A mode function that throws counts as "sequential".
 */
export function toolExecutionMode(
	tool: Pick<AgentTool, "executionMode">,
	args: JsonObject,
): ToolExecutionMode | undefined {
	if (typeof tool.executionMode !== "function") return tool.executionMode;
	try {
		return tool.executionMode(args);
	} catch {
		return "sequential";
	}
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some((tc) => {
		const tool = currentContext.tools?.find((t) => t.name === tc.name);
		return tool !== undefined && toolExecutionMode(tool, tc.arguments) === "sequential";
	});
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(currentContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(currentContext, assistantMessage, toolCalls, config, signal, emit);
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	disposition: ToolBatchDisposition;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const [toolCallIndex, toolCall] of toolCalls.entries()) {
		const startedAt = Date.now();
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(
			currentContext,
			assistantMessage,
			toolCall,
			toolCallIndex,
			config,
			signal,
		);
		let finalized: FinalizedToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
		}

		const ended = await endToolCall(finalized, startedAt, emit);
		const toolResultMessage = createToolResultMessage(ended);
		const finalizedToolResultMessage = await emitCompletedMessage(toolResultMessage, emit);
		finalizedCalls.push(ended);
		messages.push(finalizedToolResultMessage);

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages,
		disposition: reduceToolBatchDisposition(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: EndedToolCallEntry[] = [];

	for (const [toolCallIndex, toolCall] of toolCalls.entries()) {
		const startedAt = Date.now();
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(
			currentContext,
			assistantMessage,
			toolCall,
			toolCallIndex,
			config,
			signal,
		);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies FinalizedToolCallOutcome;
			finalizedCalls.push(await endToolCall(finalized, startedAt, emit));
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedCalls.push(async () => {
			const executed = await executePreparedToolCall(preparation, signal, emit);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				preparation,
				executed,
				config,
				signal,
			);
			return endToolCall(finalized, startedAt, emit);
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		messages.push(await emitCompletedMessage(toolResultMessage, emit));
	}

	return {
		messages,
		disposition: reduceToolBatchDisposition(orderedFinalizedCalls),
	};
}

type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	origin: ToolCallOrigin | undefined;
	tool: AgentTool<any, any>;
	args: JsonObject;
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
};

type FinalizedToolCallOutcome = {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
};

/** A finalized call that ended: how long it took from its execution start to its end, in milliseconds. */
type EndedToolCall = FinalizedToolCallOutcome & { durationMs: number };

type EndedToolCallEntry = EndedToolCall | (() => Promise<EndedToolCall>);

function reduceToolBatchDisposition(finalizedCalls: FinalizedToolCallOutcome[]): ToolBatchDisposition {
	if (finalizedCalls.some((finalized) => !finalized.isError && finalized.result.disposition === "final_response")) {
		return "final_response";
	}
	if (finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.disposition === "stop")) {
		return "stop";
	}
	return "continue";
}

function prepareToolCallArguments(tool: AgentTool<any, any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as JsonObject,
	};
}

async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	toolCallIndex: number,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(`Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		let validatedArgs: JsonObject;
		try {
			validatedArgs = validateToolArguments(tool, preparedToolCall) as JsonObject;
		} catch (error) {
			return {
				kind: "immediate",
				result: createErrorToolResult(error instanceof Error ? error.message : String(error), {
					invalidArguments: true,
				}),
				isError: true,
			};
		}
		if (config.beforeToolCall) {
			const beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
				},
				signal,
			);
			if (signal?.aborted) {
				return {
					kind: "immediate",
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				};
			}
			if (beforeResult?.block) {
				return {
					kind: "immediate",
					result: createErrorToolResult(beforeResult.reason || "Tool execution was blocked"),
					isError: true,
				};
			}
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall,
			origin: config.toolCallOrigin?.(toolCallIndex),
			tool,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

async function executePreparedToolCall(
	prepared: PreparedToolCall,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;

	try {
		if (signal?.aborted) throw new Error("Operation aborted");
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(
					Promise.resolve(
						emit({
							type: "tool_execution_update",
							toolCallId: prepared.toolCall.id,
							toolName: prepared.toolCall.name,
							args: prepared.toolCall.arguments,
							partialResult,
						}),
					).then(() => {}),
				);
			},
			undefined,
			prepared.origin,
		);
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true };
	} catch (error) {
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	} finally {
		acceptingUpdates = false;
	}
}

async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
				},
				signal,
			);
			if (afterResult) {
				const details = afterResult.details !== undefined ? afterResult.details : result.details;
				const disposition = afterResult.disposition ?? result.disposition;
				result = {
					content: afterResult.content ?? result.content,
					...(details === undefined ? {} : { details }),
					...(disposition === undefined ? {} : { disposition }),
				};
				isError = afterResult.isError ?? isError;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
	};
}

function createErrorToolResult(message: string, details?: InvalidArgumentsDetails): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: details ?? {},
	};
}

/** End a call that started at `startedAt`: it took until now, and its end is emitted. */
async function endToolCall(
	finalized: FinalizedToolCallOutcome,
	startedAt: number,
	emit: AgentEventSink,
): Promise<EndedToolCall> {
	const ended = { ...finalized, durationMs: Math.max(0, Date.now() - startedAt) };
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
	});
	return ended;
}

function createToolResultMessage(finalized: EndedToolCall): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		content: finalized.result.content,
		...(finalized.result.details === undefined ? {} : { details: finalized.result.details }),
		isError: finalized.isError,
		timestamp: Date.now(),
		durationMs: finalized.durationMs,
	};
}

async function emitCompletedMessage<MessageType extends AgentMessage>(
	message: MessageType,
	emit: AgentEventSink,
	deliveryId?: string,
): Promise<MessageType> {
	const delivery = deliveryId === undefined ? {} : { deliveryId };
	await emit({ type: "message_start", message, ...delivery });
	const replacement = await emit({ type: "message_end", message, ...delivery });
	return resolveMessageReplacement(message, replacement);
}

function resolveMessageReplacement<MessageType extends AgentMessage>(
	message: MessageType,
	replacement: AgentEventSinkResult,
): MessageType {
	if (replacement === undefined) {
		return message;
	}
	if (replacement.role !== message.role) {
		throw new Error("message_end listeners must return a message with the same role");
	}
	return replacement as MessageType;
}
