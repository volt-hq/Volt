import type OpenAI from "openai";
import type {
	Tool as OpenAITool,
	ResponseCreateParamsStreaming,
	ResponseFunctionCallOutputItemList,
	ResponseFunctionToolCall,
	ResponseInput,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputText,
	ResponseOutputMessage,
	ResponseReasoningItem,
	ResponseStreamEvent,
	ToolChoiceAllowed,
} from "openai/resources/responses/responses.js";
import { calculateCost } from "../models.ts";
import { classifyProviderCode, createProviderError, ProviderStreamError } from "../stream/provider-errors.ts";
import type { ProviderStreamSink, StopReasonMapping } from "../stream/runner.ts";
import type {
	Api,
	AssistantMessage,
	Context,
	ImageContent,
	Model,
	ProviderPrefix,
	ServiceTier,
	StopReason,
	TextContent,
	TextSignatureV1,
	Tool,
	ToolCall,
	Usage,
} from "../types.ts";
import { shortHash } from "../utils/hash.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { openingControl } from "./provider-prefix.ts";
import { transformMessages } from "./transform-messages.ts";

// =============================================================================
// Utilities
// =============================================================================

function encodeTextSignatureV1(id: string, phase?: TextSignatureV1["phase"]): string {
	const payload: TextSignatureV1 = { v: 1, id };
	if (phase) payload.phase = phase;
	return JSON.stringify(payload);
}

function parseTextSignature(
	signature: string | undefined,
): { id: string; phase?: TextSignatureV1["phase"] } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed = JSON.parse(signature) as Partial<TextSignatureV1>;
			if (parsed.v === 1 && typeof parsed.id === "string") {
				if (parsed.phase === "commentary" || parsed.phase === "final_answer") {
					return { id: parsed.id, phase: parsed.phase };
				}
				return { id: parsed.id };
			}
		} catch {
			// Fall through to legacy plain-string handling.
		}
	}
	return { id: signature };
}

export interface OpenAIResponsesStreamOptions {
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	resolveServiceTier?: (
		responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
		requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => ResponseCreateParamsStreaming["service_tier"] | undefined;
	/** Returns the cost billed at `serviceTier`, given usage priced at the model's standard rates. */
	priceServiceTier?: (
		usage: Usage,
		serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => Usage["cost"];
}

/** Scales every cost component by a service-tier multiplier, keeping the price version it was derived from. */
export function scaleCost(cost: Usage["cost"], multiplier: number): Usage["cost"] {
	if (multiplier === 1) return cost;
	const input = cost.input * multiplier;
	const output = cost.output * multiplier;
	const cacheRead = cost.cacheRead * multiplier;
	const cacheWrite = cost.cacheWrite * multiplier;
	return { ...cost, input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}

export interface ConvertResponsesMessagesOptions {
	includeSystemPrompt?: boolean;
	prefix?: ProviderPrefix;
}

export function responsesToolChoice(prefix: ProviderPrefix): ToolChoiceAllowed | "none" {
	const active = prefix.controls.at(-1)!.active;
	return active.length
		? { type: "allowed_tools", mode: "auto", tools: active.map((name) => ({ type: "function", name })) }
		: "none";
}

export interface ConvertResponsesToolsOptions {
	strict?: boolean | null;
}

export interface ProcessResponsesStreamResult {
	responseId?: string;
	responseItems: ResponseInput;
}

/** Terminal event of a Responses stream, mapped by `mapResponsesStopReason`. */
export interface ResponsesStop {
	type: "response.completed" | "response.incomplete";
	status: OpenAI.Responses.ResponseStatus | undefined;
	sawToolCall: boolean;
}

/** Usage evidence of a Responses stream, mapped by `mapResponsesUsage`. */
export interface ResponsesUsageReport {
	/** Last reported usage. */
	usage: OpenAI.Responses.ResponseUsage | undefined;
	/** Whether `usage` came from a terminal event that reported both input and output tokens. */
	complete: boolean;
	responseServiceTier: NonNullable<ResponseCreateParamsStreaming["service_tier"]> | undefined;
}

// =============================================================================
// Message conversion
// =============================================================================

export function convertResponsesMessages<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	allowedToolCallProviders: ReadonlySet<string>,
	options?: ConvertResponsesMessagesOptions,
): ResponseInput {
	const messages: ResponseInput = [];

	const normalizeIdPart = (part: string): string => {
		const sanitized = part.replace(/[^a-zA-Z0-9_-]/g, "_");
		const normalized = sanitized.length > 64 ? sanitized.slice(0, 64) : sanitized;
		return normalized.replace(/_+$/, "");
	};

	const buildForeignResponsesItemId = (itemId: string): string => {
		const normalized = `fc_${shortHash(itemId)}`;
		return normalized.length > 64 ? normalized.slice(0, 64) : normalized;
	};

	const normalizeToolCallId = (id: string, _targetModel: Model<TApi>, source: AssistantMessage): string => {
		if (!allowedToolCallProviders.has(model.provider)) return normalizeIdPart(id);
		if (!id.includes("|")) return normalizeIdPart(id);
		const [callId, itemId] = id.split("|");
		const normalizedCallId = normalizeIdPart(callId);
		const isForeignToolCall = source.provider !== model.provider || source.api !== model.api;
		let normalizedItemId = isForeignToolCall ? buildForeignResponsesItemId(itemId) : normalizeIdPart(itemId);
		// OpenAI Responses API requires item id to start with "fc"
		if (!normalizedItemId.startsWith("fc_")) {
			normalizedItemId = normalizeIdPart(`fc_${normalizedItemId}`);
		}
		return `${normalizedCallId}|${normalizedItemId}`;
	};

	const transformedMessages = transformMessages(context.messages, model, normalizeToolCallId);

	const includeSystemPrompt = options?.includeSystemPrompt ?? true;
	const compat = model.compat as { supportsDeveloperRole?: boolean } | undefined;
	const role =
		model.api === "openai-codex-responses" || (model.reasoning && compat?.supportsDeveloperRole !== false)
			? "developer"
			: "system";
	const systemPrompt = options?.prefix?.systemPrompt ?? context.systemPrompt;
	if (includeSystemPrompt && systemPrompt) {
		messages.push({
			role,
			content: sanitizeSurrogates(systemPrompt),
		});
	}

	// The first user message ends the implicit cache prefix. Later updates stay at their anchors.
	const opening = openingControl(options?.prefix, transformedMessages);
	if (opening) messages.push({ role, content: sanitizeSurrogates(opening.instructions) });

	let msgIndex = 0;
	let controlIndex = opening ? 1 : 0;
	for (const [index, msg] of transformedMessages.entries()) {
		const control = options?.prefix?.controls[controlIndex];
		if (control?.before === index) {
			messages.push({ role, content: sanitizeSurrogates(control.instructions) });
			controlIndex++;
		}
		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				messages.push({
					role: "user",
					content: [{ type: "input_text", text: sanitizeSurrogates(msg.content) }],
				});
			} else {
				const content: ResponseInputContent[] = msg.content.map((item): ResponseInputContent => {
					if (item.type === "text") {
						return {
							type: "input_text",
							text: sanitizeSurrogates(item.text),
						} satisfies ResponseInputText;
					}
					return {
						type: "input_image",
						detail: "auto",
						image_url: `data:${item.mimeType};base64,${item.data}`,
					} satisfies ResponseInputImage;
				});
				if (content.length === 0) continue;
				messages.push({
					role: "user",
					content,
				});
			}
		} else if (msg.role === "assistant") {
			const output: ResponseInput = [];
			const assistantMsg = msg as AssistantMessage;
			const isDifferentModel =
				assistantMsg.model !== model.id &&
				assistantMsg.provider === model.provider &&
				assistantMsg.api === model.api;
			let textBlockIndex = 0;

			for (const block of msg.content) {
				if (block.type === "thinking") {
					if (block.thinkingSignature) {
						const reasoningItem = JSON.parse(block.thinkingSignature) as ResponseReasoningItem;
						output.push(reasoningItem);
					}
				} else if (block.type === "text") {
					const textBlock = block as TextContent;
					const parsedSignature = parseTextSignature(textBlock.textSignature);
					const fallbackMessageId =
						textBlockIndex === 0 ? `msg_pi_${msgIndex}` : `msg_pi_${msgIndex}_${textBlockIndex}`;
					textBlockIndex++;
					// OpenAI requires id to be max 64 characters
					let msgId = parsedSignature?.id;
					if (!msgId) {
						msgId = fallbackMessageId;
					} else if (msgId.length > 64) {
						msgId = `msg_${shortHash(msgId)}`;
					}
					output.push({
						type: "message",
						role: "assistant",
						content: [{ type: "output_text", text: sanitizeSurrogates(textBlock.text), annotations: [] }],
						status: "completed",
						id: msgId,
						phase: parsedSignature?.phase,
					} satisfies ResponseOutputMessage);
				} else if (block.type === "toolCall") {
					const toolCall = block as ToolCall;
					const [callId, itemIdRaw] = toolCall.id.split("|");
					let itemId: string | undefined = itemIdRaw;

					// For different-model messages, set id to undefined to avoid pairing validation.
					// OpenAI tracks which fc_xxx IDs were paired with rs_xxx reasoning items.
					// By omitting the id, we avoid triggering that validation (like cross-provider does).
					if (isDifferentModel && itemId?.startsWith("fc_")) {
						itemId = undefined;
					}

					output.push({
						type: "function_call",
						id: itemId,
						call_id: callId,
						name: toolCall.name,
						arguments: JSON.stringify(toolCall.arguments),
					});
				}
			}
			if (output.length === 0) continue;
			messages.push(...output);
		} else if (msg.role === "toolResult") {
			const textResult = msg.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			const hasImages = msg.content.some((c): c is ImageContent => c.type === "image");
			const hasText = textResult.length > 0;
			const [callId] = msg.toolCallId.split("|");

			let output: string | ResponseFunctionCallOutputItemList;
			if (hasImages && model.input.includes("image")) {
				const contentParts: ResponseFunctionCallOutputItemList = [];

				if (hasText) {
					contentParts.push({
						type: "input_text",
						text: sanitizeSurrogates(textResult),
					});
				}

				for (const block of msg.content) {
					if (block.type === "image") {
						contentParts.push({
							type: "input_image",
							detail: "auto",
							image_url: `data:${block.mimeType};base64,${block.data}`,
						});
					}
				}

				output = contentParts;
			} else {
				output = sanitizeSurrogates(hasText ? textResult : "(see attached image)");
			}

			messages.push({
				type: "function_call_output",
				call_id: callId,
				output,
			});
		}
		msgIndex++;
	}
	const tail = options?.prefix?.controls[controlIndex];
	if (tail) messages.push({ role, content: sanitizeSurrogates(tail.instructions) });
	return messages;
}

// =============================================================================
// Tool conversion
// =============================================================================

export function convertResponsesTools(tools: Tool[], options?: ConvertResponsesToolsOptions): OpenAITool[] {
	const strict = options?.strict === undefined ? false : options.strict;
	return tools.map((tool) => ({
		type: "function",
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters as any, // TypeBox already generates JSON Schema
		strict,
	}));
}

// =============================================================================
// Stream processing
// =============================================================================

export async function processResponsesStream(
	openaiStream: AsyncIterable<ResponseStreamEvent>,
	sink: ProviderStreamSink<ResponsesStop, ResponsesUsageReport>,
): Promise<ProcessResponsesStreamResult> {
	type SupportedOutputItem = ResponseReasoningItem | ResponseOutputMessage | ResponseFunctionToolCall;
	type OutputState =
		| {
				kind: "reasoning";
				contentIndex: number;
				ended: boolean;
				outputIndex?: number;
				itemId?: string;
				hasSummaryPart: boolean;
				item: ResponseReasoningItem;
		  }
		| {
				kind: "message";
				contentIndex: number;
				ended: boolean;
				outputIndex?: number;
				itemId?: string;
				activeContentKind?: "output_text" | "refusal";
				item: ResponseOutputMessage;
		  }
		| {
				kind: "function_call";
				contentIndex: number;
				ended: boolean;
				outputIndex?: number;
				itemId?: string;
				callId: string;
				name: string;
				authoritativeArguments?: string;
				item: ResponseFunctionToolCall;
		  };

	const states: OutputState[] = [];
	const statesByOutputIndex = new Map<number, OutputState>();
	const statesByItemId = new Map<string, OutputState>();
	let currentState: OutputState | undefined;
	let nextContentIndex = 0;
	let responseId: string | undefined;
	let sawToolCall = false;
	let sawTerminalResponse = false;
	let sawIncompleteToolCall = false;
	let reportedUsage: OpenAI.Responses.ResponseUsage | undefined;
	let usageComplete = false;

	const eventOutputIndex = (event: ResponseStreamEvent): number | undefined => {
		const value = (event as { output_index?: unknown }).output_index;
		return typeof value === "number" ? value : undefined;
	};
	const eventItemId = (event: ResponseStreamEvent): string | undefined => {
		const value = (event as { item_id?: unknown }).item_id;
		return typeof value === "string" ? value : undefined;
	};
	const rememberState = (state: OutputState): void => {
		states.push(state);
		if (state.outputIndex !== undefined) statesByOutputIndex.set(state.outputIndex, state);
		if (state.itemId) statesByItemId.set(state.itemId, state);
		currentState = state;
	};
	const findState = <Kind extends OutputState["kind"]>(
		event: ResponseStreamEvent,
		kind: Kind,
	): Extract<OutputState, { kind: Kind }> | undefined => {
		const outputIndex = eventOutputIndex(event);
		const itemId = eventItemId(event);
		const state =
			(outputIndex === undefined ? undefined : statesByOutputIndex.get(outputIndex)) ??
			(itemId === undefined ? undefined : statesByItemId.get(itemId)) ??
			currentState;
		return state?.kind === kind ? (state as Extract<OutputState, { kind: Kind }>) : undefined;
	};
	const toolCallId = (state: Extract<OutputState, { kind: "function_call" }>): string | undefined => {
		const itemId = state.item.id ?? state.itemId;
		return itemId ? `${state.callId}|${itemId}` : undefined;
	};
	const updateToolCallIdentity = (
		state: Extract<OutputState, { kind: "function_call" }>,
		event: ResponseStreamEvent,
	): void => {
		const itemId = eventItemId(event);
		if (!state.itemId && itemId) {
			state.itemId = itemId;
			state.item = { ...state.item, id: itemId };
			statesByItemId.set(itemId, state);
		}
	};
	const createState = (event: ResponseStreamEvent, item: SupportedOutputItem): OutputState => {
		const outputIndex = eventOutputIndex(event);
		const itemId = "id" in item && typeof item.id === "string" ? item.id : eventItemId(event);
		const contentIndex = nextContentIndex++;
		if (item.type === "reasoning") {
			const state: OutputState = {
				kind: "reasoning",
				contentIndex,
				ended: false,
				outputIndex,
				itemId,
				hasSummaryPart: false,
				item,
			};
			rememberState(state);
			sink.push({ type: "thinking_start", contentIndex });
			return state;
		}
		if (item.type === "message") {
			const lastPart = item.content[item.content.length - 1];
			const activeContentKind =
				lastPart?.type === "output_text" || lastPart?.type === "refusal" ? lastPart.type : undefined;
			const state: OutputState = {
				kind: "message",
				contentIndex,
				ended: false,
				outputIndex,
				itemId,
				activeContentKind,
				item,
			};
			rememberState(state);
			sink.push({ type: "text_start", contentIndex });
			return state;
		}

		const state: OutputState = {
			kind: "function_call",
			contentIndex,
			ended: false,
			outputIndex,
			itemId,
			callId: item.call_id,
			name: item.name,
			item,
		};
		rememberState(state);
		sawToolCall = true;
		const id = toolCallId(state);
		sink.push({ type: "toolcall_start", contentIndex, id, name: item.name });
		if (item.arguments) {
			sink.push({
				type: "toolcall_delta",
				contentIndex,
				argsTextDelta: item.arguments,
				id,
				name: item.name,
			});
		}
		return state;
	};

	for await (const event of openaiStream) {
		// Usage can arrive before completion or on a failed response. Retain that
		// evidence even if the transport fails or the terminal omits usage.
		if (
			"response" in event &&
			(event.response?.usage || event.type === "response.completed" || event.type === "response.incomplete")
		) {
			const response = event.response;
			const reported = response?.usage;
			if (
				reported &&
				[
					reported.input_tokens,
					reported.output_tokens,
					reported.total_tokens,
					reported.input_tokens_details?.cached_tokens,
				].some((value) => typeof value === "number")
			) {
				reportedUsage = reported;
				usageComplete =
					(event.type === "response.completed" || event.type === "response.incomplete") &&
					typeof reported.input_tokens === "number" &&
					typeof reported.output_tokens === "number";
			}
			sink.usage({
				usage: reportedUsage,
				complete: usageComplete,
				responseServiceTier: response?.service_tier ?? undefined,
			});
		}
		if (event.type === "response.created") {
			responseId = event.response.id;
			sink.push({ type: "meta", patch: { responseId } });
		} else if (event.type === "response.output_item.added") {
			const item = event.item;
			if (item.type === "reasoning" || item.type === "message" || item.type === "function_call") {
				if (item.type === "function_call") {
					const outputIndex = eventOutputIndex(event);
					const existingState =
						(outputIndex === undefined ? undefined : statesByOutputIndex.get(outputIndex)) ??
						(item.id ? statesByItemId.get(item.id) : undefined);
					if (existingState?.kind === "function_call" && existingState.ended) continue;
				}
				createState(event, item);
			}
		} else if (event.type === "response.reasoning_summary_part.added") {
			const state = findState(event, "reasoning");
			if (state) state.hasSummaryPart = true;
		} else if (event.type === "response.reasoning_summary_text.delta") {
			const state = findState(event, "reasoning");
			if (state?.hasSummaryPart) {
				sink.push({ type: "thinking_delta", contentIndex: state.contentIndex, delta: event.delta });
			}
		} else if (event.type === "response.reasoning_summary_part.done") {
			const state = findState(event, "reasoning");
			if (state?.hasSummaryPart) {
				sink.push({ type: "thinking_delta", contentIndex: state.contentIndex, delta: "\n\n" });
			}
		} else if (event.type === "response.reasoning_text.delta") {
			const state = findState(event, "reasoning");
			if (state) {
				sink.push({ type: "thinking_delta", contentIndex: state.contentIndex, delta: event.delta });
			}
		} else if (event.type === "response.content_part.added") {
			const state = findState(event, "message");
			if (state && (event.part.type === "output_text" || event.part.type === "refusal")) {
				state.activeContentKind = event.part.type;
			}
		} else if (event.type === "response.output_text.delta") {
			const state = findState(event, "message");
			if (state?.activeContentKind === "output_text") {
				sink.push({ type: "text_delta", contentIndex: state.contentIndex, delta: event.delta });
			}
		} else if (event.type === "response.refusal.delta") {
			const state = findState(event, "message");
			if (state?.activeContentKind === "refusal") {
				sink.push({ type: "text_delta", contentIndex: state.contentIndex, delta: event.delta });
			}
		} else if (event.type === "response.function_call_arguments.delta") {
			const state = findState(event, "function_call");
			if (state && !state.ended) {
				updateToolCallIdentity(state, event);
				sink.push({
					type: "toolcall_delta",
					contentIndex: state.contentIndex,
					argsTextDelta: event.delta,
					id: toolCallId(state),
					name: state.name,
				});
			}
		} else if (event.type === "response.function_call_arguments.done") {
			const state = findState(event, "function_call");
			if (state && !state.ended) {
				updateToolCallIdentity(state, event);
				if (!sink.checkToolArgumentsText(state.contentIndex, event.arguments)) break;
				state.authoritativeArguments = event.arguments;
				state.name = event.name || state.name;
			}
		} else if (event.type === "response.output_item.done") {
			const item = event.item;
			if (item.type === "reasoning") {
				let state = findState(event, "reasoning");
				if (!state) {
					state = createState(event, item) as Extract<OutputState, { kind: "reasoning" }>;
				}
				state.item = item;
				currentState = state;
				const summaryText = item.summary?.map((s) => s.text).join("\n\n") || "";
				const contentText = item.content?.map((c) => c.text).join("\n\n") || "";
				if (!state.ended) {
					sink.push({
						type: "thinking_end",
						contentIndex: state.contentIndex,
						content: summaryText || contentText,
						thinkingSignature: JSON.stringify(item),
					});
					state.ended = true;
				}
			} else if (item.type === "message") {
				let state = findState(event, "message");
				if (!state) {
					state = createState(event, item) as Extract<OutputState, { kind: "message" }>;
				}
				state.item = item;
				currentState = state;
				const content = item.content?.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("") || "";
				if (!state.ended) {
					sink.push({
						type: "text_end",
						contentIndex: state.contentIndex,
						content,
						textSignature: encodeTextSignatureV1(item.id, item.phase ?? undefined),
					});
					state.ended = true;
				}
			} else if (item.type === "function_call") {
				let state = findState(event, "function_call");
				// Completion freezes the admitted call and its continuation item together.
				if (state?.ended) continue;
				if (item.status === "incomplete" || item.status === "in_progress") sawIncompleteToolCall = true;
				if (!state) {
					state = createState(event, item) as Extract<OutputState, { kind: "function_call" }>;
				}
				const argumentsJson = item.arguments ?? state.authoritativeArguments ?? "";
				if (!sink.checkToolArgumentsText(state.contentIndex, argumentsJson)) break;
				state.callId = item.call_id;
				state.name = item.name;
				if (item.id) state.itemId = item.id;
				state.item = {
					...item,
					...(item.id || state.itemId ? { id: item.id ?? state.itemId } : {}),
					arguments: argumentsJson,
				};
				currentState = state;
				const toolCall: ToolCall = {
					type: "toolCall",
					id: toolCallId(state) ?? item.call_id,
					name: state.name,
					arguments: {},
				};
				if (item.status !== "incomplete" && item.status !== "in_progress") {
					sink.push({
						type: "toolcall_end",
						contentIndex: state.contentIndex,
						toolCall,
						argumentsText: argumentsJson,
					});
					state.ended = true;
				}
			}
		} else if (event.type === "response.completed" || event.type === "response.incomplete") {
			sawTerminalResponse = true;
			const response = event.response;
			for (const state of states) {
				if (state.kind !== "function_call" || state.ended || state.authoritativeArguments === undefined) {
					continue;
				}
				state.item = {
					...state.item,
					name: state.name,
					arguments: state.authoritativeArguments,
				};
				sink.push({
					type: "toolcall_end",
					contentIndex: state.contentIndex,
					argumentsText: state.authoritativeArguments,
					toolCall: {
						type: "toolCall",
						id: toolCallId(state) ?? state.callId,
						name: state.name,
						arguments: {},
					},
				});
				state.ended = true;
			}
			if (response?.id) {
				responseId = response.id;
			}
			sink.push({ type: "meta", patch: { responseId } });
			sink.stop({ type: event.type, status: response?.status, sawToolCall });
		} else if (event.type === "error") {
			const message = `Error Code ${event.code}: ${event.message}`;
			const error = classifyProviderCode(event.code ?? undefined, message);
			throw new ProviderStreamError(error.kind, message, {
				...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
			});
		} else if (event.type === "response.failed") {
			const error = event.response?.error;
			const details = event.response?.incomplete_details;
			const msg = error
				? `${error.code || "unknown"}: ${error.message || "no message"}`
				: details?.reason
					? `incomplete: ${details.reason}`
					: "Unknown error (no error details in response)";
			const classified = classifyProviderCode(error?.code ?? undefined, msg);
			throw new ProviderStreamError(classified.kind, msg, {
				...(classified.providerCode === undefined ? {} : { providerCode: classified.providerCode }),
			});
		}
	}
	if (!sawTerminalResponse) {
		throw new ProviderStreamError("network", "Responses stream ended without response completion");
	}
	if (sawIncompleteToolCall) {
		throw new Error("Responses stream contained an incomplete tool call");
	}

	return {
		...(responseId === undefined ? {} : { responseId }),
		responseItems: states.map((state) => {
			if (state.kind === "reasoning") {
				return state.item;
			}
			if (state.kind === "message") {
				const text = state.item.content
					.map((part) => (part.type === "output_text" ? part.text : part.refusal))
					.join("");
				return {
					type: "message",
					role: "assistant",
					content: [{ type: "output_text", text: sanitizeSurrogates(text), annotations: [] }],
					status: "completed",
					id: state.item.id,
					...(state.item.phase == null ? {} : { phase: state.item.phase }),
				} satisfies ResponseOutputMessage;
			}
			return {
				type: "function_call",
				...(state.item.id === undefined ? {} : { id: state.item.id }),
				call_id: state.item.call_id,
				name: state.item.name,
				arguments: state.item.arguments,
			} satisfies ResponseFunctionToolCall;
		}),
	};
}

/** Map the terminal event of a Responses stream. Tool calls turn a completed response into `toolUse`. */
export function mapResponsesStopReason(stop: ResponsesStop | undefined): StopReasonMapping {
	if (!stop) {
		return {
			stopReason: "error",
			error: createProviderError("network", "Responses stream ended without response completion"),
		};
	}
	if (stop.type === "response.incomplete") return { stopReason: "length" };
	const stopReason = mapStopReason(stop.status);
	if (stopReason === "error") {
		return {
			stopReason: "error",
			error: createProviderError("unknown", "An unknown error occurred", { providerCode: stop.status }),
		};
	}
	return { stopReason: stop.sawToolCall && stopReason === "stop" ? "toolUse" : stopReason };
}

/** Price Responses usage at the model's rates and the request's service tier. */
export function mapResponsesUsage<TApi extends Api>(
	report: ResponsesUsageReport,
	model: Model<TApi>,
	options?: OpenAIResponsesStreamOptions,
): Usage {
	const reported = report.usage;
	const cachedTokens = reported?.input_tokens_details?.cached_tokens || 0;
	const counts: Omit<Usage, "cost"> = reported
		? {
				availability: report.complete ? "complete" : "partial",
				// OpenAI includes cached tokens in input_tokens.
				input: (reported.input_tokens || 0) - cachedTokens,
				output: reported.output_tokens || 0,
				cacheRead: cachedTokens,
				cacheWrite: 0,
				totalTokens: reported.total_tokens || 0,
			}
		: { availability: "unavailable", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const requestedServiceTier = options?.serviceTier ?? undefined;
	const responseServiceTier = report.responseServiceTier;
	const effectiveServiceTier = responseServiceTier ?? requestedServiceTier;
	const usage: Usage = {
		...counts,
		...(requestedServiceTier === undefined && responseServiceTier === undefined
			? {}
			: {
					serviceTier: {
						...(requestedServiceTier === undefined
							? {}
							: { requested: requestedServiceTier satisfies ServiceTier }),
						...(responseServiceTier === undefined
							? {}
							: { effective: responseServiceTier satisfies ServiceTier }),
					},
				}),
		cost: calculateCost(model, counts),
	};
	if (!options?.priceServiceTier) return usage;
	const serviceTier = options.resolveServiceTier
		? options.resolveServiceTier(responseServiceTier, requestedServiceTier)
		: effectiveServiceTier;
	return { ...usage, cost: options.priceServiceTier(usage, serviceTier) };
}

function mapStopReason(
	status: OpenAI.Responses.ResponseStatus | undefined,
): Extract<StopReason, "stop" | "length" | "error"> {
	if (!status) return "stop";
	switch (status) {
		case "completed":
			return "stop";
		case "incomplete":
			return "length";
		case "failed":
		case "cancelled":
			return "error";
		case "in_progress":
		case "queued":
			return "error";
		default: {
			const _exhaustive: never = status;
			throw new Error(`Unhandled stop reason: ${_exhaustive}`);
		}
	}
}
