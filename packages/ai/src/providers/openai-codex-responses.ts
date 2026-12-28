import type * as NodeOs from "node:os";
import type {
	Tool as OpenAITool,
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseStreamEvent,
} from "openai/resources/responses/responses.js";

// NEVER convert to top-level runtime imports - breaks browser/Vite builds
let _os: typeof NodeOs | null = null;

type DynamicImport = (specifier: string) => Promise<unknown>;

const dynamicImport: DynamicImport = (specifier) => import(specifier);
const NODE_OS_SPECIFIER = "node:" + "os";

if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) {
	dynamicImport(NODE_OS_SPECIFIER).then((m) => {
		_os = m as typeof NodeOs;
	});
}

import { clampThinkingLevel } from "../models.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import {
	classifyHttpStatus,
	classifyProviderCode,
	classifyProviderError,
	createProviderError,
	missingApiKeyError,
	ProviderStreamError,
	parseRetryAfterMs,
} from "../stream/provider-errors.ts";
import { createProviderStream, type ProviderSendResult } from "../stream/runner.ts";
import type { Context, Model, ProviderEnv, SimpleStreamOptions, StreamFunction, StreamOptions } from "../types.ts";
import { combineAbortSignals } from "../utils/abort-signals.ts";
import type { AssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { createAssistantMessageDiagnostic, formatThrownValue } from "../utils/diagnostics.ts";
import { headersToRecord } from "../utils/headers.ts";
import { resolveHttpProxyUrlForTarget } from "../utils/node-http-proxy.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { type CodexRequestDispatch, createCodexRequestDiagnostic } from "./openai-codex-request-diagnostics.ts";
import { getFastInferenceServiceTier } from "./openai-fast-inference.ts";
import { clampOpenAIPromptCacheKey } from "./openai-prompt-cache.ts";
import {
	convertResponsesMessages,
	convertResponsesTools,
	mapResponsesStopReason,
	mapResponsesUsage,
	processResponsesStream,
	type ResponsesStop,
	type ResponsesUsageReport,
	responsesToolChoice,
	scaleCost,
} from "./openai-responses-shared.ts";
import { resolvePromptCacheRetention } from "./prompt-cache.ts";
import { rememberRejection, unsupportedControl, usablePrefix } from "./provider-prefix.ts";
import { buildBaseOptions } from "./simple-options.ts";

// ============================================================================
// Configuration
// ============================================================================

const DEFAULT_CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;
// Keep a bounded pre-header timeout so zero-event Codex SSE stalls fail instead of
// leaving callers stuck on "Working..." indefinitely. See #4945.
const DEFAULT_SSE_HEADER_TIMEOUT_MS = 20_000;
const DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS = 15_000;
const CODEX_TOOL_CALL_PROVIDERS = new Set(["openai", "openai-codex", "opencode"]);
const WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE = 1009;

const CODEX_RESPONSE_STATUSES = new Set<CodexResponseStatus>([
	"completed",
	"incomplete",
	"failed",
	"cancelled",
	"queued",
	"in_progress",
]);

// ============================================================================
// Types
// ============================================================================

export interface OpenAICodexResponsesOptions extends StreamOptions {
	reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	reasoningSummary?: "auto" | "concise" | "detailed" | "off" | "on" | null;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	textVerbosity?: "low" | "medium" | "high";
}

type CodexResponseStatus = "completed" | "incomplete" | "failed" | "cancelled" | "queued" | "in_progress";

interface RequestBody {
	model: string;
	store?: boolean;
	stream?: boolean;
	previous_response_id?: string;
	input?: ResponseInput;
	tools?: OpenAITool[];
	tool_choice?: ResponseCreateParamsStreaming["tool_choice"];
	parallel_tool_calls?: boolean;
	temperature?: number;
	reasoning?: { effort?: string; summary?: string };
	service_tier?: ResponseCreateParamsStreaming["service_tier"];
	text?: { verbosity?: string };
	include?: string[];
	prompt_cache_key?: string;
	[key: string]: unknown;
}

// ============================================================================
// Timeouts
// ============================================================================

function normalizeTimeoutMs(value: number | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isFinite(value) || value < 0) {
		throw new Error(`Invalid timeoutMs: ${String(value)}`);
	}
	return Math.floor(value);
}

function createSSEHeaderTimeout(): { signal: AbortSignal; clear: () => void; error: () => Error | undefined } {
	const controller = new AbortController();
	let error: Error | undefined;
	const timeout = setTimeout(() => {
		error = new ProviderStreamError(
			"timeout",
			`Codex SSE response headers timed out after ${DEFAULT_SSE_HEADER_TIMEOUT_MS}ms`,
		);
		controller.abort(error);
	}, DEFAULT_SSE_HEADER_TIMEOUT_MS);
	return {
		signal: controller.signal,
		clear: () => clearTimeout(timeout),
		error: () => error,
	};
}

// ============================================================================
// Main Stream Function
// ============================================================================

/** An accepted Codex response: its events, plus the WebSocket exchange to settle after parsing. */
interface CodexStreamBody {
	events: AsyncIterable<ResponseStreamEvent>;
	websocket?: CodexWebSocketExchange;
}

interface CodexWebSocketExchange {
	entry?: CachedWebSocketConnection;
	release: (options?: { keep?: boolean }) => void;
	useCachedContext: boolean;
	fullBody: RequestBody;
	transportSessionId: string | undefined;
	configuredTransport: NonNullable<StreamOptions["transport"]>;
	requestBytes: number;
}

export const streamOpenAICodexResponses: StreamFunction<"openai-codex-responses", OpenAICodexResponsesOptions> =
	createProviderStream<
		"openai-codex-responses",
		OpenAICodexResponsesOptions,
		RequestBody,
		CodexStreamBody,
		ResponsesStop,
		ResponsesUsageReport
	>({
		async buildRequest({ model, context, options, fragments }) {
			const apiKey = options.apiKey;
			if (!apiKey) throw missingApiKeyError(model.provider);

			const accountId = extractAccountId(apiKey);
			const cacheRetention = resolvePromptCacheRetention(model, options.cacheRetention);
			const transportSessionId = options.sessionId;
			const cacheSessionId = cacheRetention === "none" ? undefined : transportSessionId;
			// Cached WebSocket continuation removes only a verified prefix already present in model context.
			const payload = buildRequestBody(model, context, { ...options, sessionId: cacheSessionId });
			const projected = payload.tool_choice !== "auto";
			// ChatGPT routes on session-id. Keep the body key, client request ID and socket ownership per conversation.
			const routeId = cacheSessionId
				? await codexCacheRoute(model, accountId, options.metadata?.codexCacheWorkspace)
				: undefined;
			const sseHeaders = buildSSEHeaders(model.headers, options.headers, accountId, apiKey, cacheSessionId, routeId);
			const websocketHeaders = buildWebSocketHeaders(
				model.headers,
				options.headers,
				accountId,
				apiKey,
				cacheSessionId || createCodexRequestId(),
				routeId,
			);
			const idleTimeoutMs = normalizeTimeoutMs(options.timeoutMs);
			const websocketConnectTimeoutMs = normalizeTimeoutMs(options.websocketConnectTimeoutMs);
			const transport = options.transport || "auto";
			// A hook can shorten input in place. Keep the original for verifying its delta before rotation.
			const originalInputJson =
				options.onPayload &&
				transport !== "sse" &&
				cacheSessionId &&
				websocketSessionCache.get(cacheSessionId)?.continuation
					? JSON.stringify(payload.input)
					: undefined;
			const diagnosticsEnabled = options.requestDiagnostics === true;
			const requestDiagnostics: (AssistantMessageDiagnostic | Promise<AssistantMessageDiagnostic | undefined>)[] =
				[];
			let websocketBodyJson: string | undefined;
			let transportFailed = false;
			let cleanupResponseSignal: (() => void) | undefined;

			return {
				payload,
				prefixRejected(error) {
					if (transportFailed || !projected) return false;
					const firstError =
						error instanceof CodexApiError &&
						error.payload?.type === "error" &&
						!error.payload.response_id &&
						!error.payload.response &&
						(error.payload.status === undefined ||
							error.payload.status === 400 ||
							error.payload.status === 422) &&
						unsupportedControl(400, error.payload, "responses");
					if (!firstError && !(error instanceof UnsupportedPrefixError)) return false;
					rememberRejection(model, options.sessionId);
					const entry = cacheSessionId && websocketSessionCache.get(cacheSessionId);
					if (entry) entry.continuation = undefined;
					return true;
				},
				async send(body, { signal, index }) {
					let bodyJson = websocketBodyJson ?? JSON.stringify(body);
					const recordRequest = (wireJson: string, dispatch: CodexRequestDispatch): void => {
						requestDiagnostics.push(
							diagnosticsEnabled
								? createCodexRequestDiagnostic(
										bodyJson,
										wireJson,
										transport,
										requestDiagnostics.length + 1,
										dispatch,
									).catch(() => undefined)
								: { type: "codex_request", timestamp: Date.now(), details: { ...dispatch } },
						);
					};

					// Only the first attempt tries the WebSocket; retries and fallbacks use SSE.
					if (transport !== "sse" && index === 0 && websocketBodyJson === undefined) {
						if (isWebSocketSseFallbackActive(transportSessionId)) {
							recordWebSocketSseFallback(transportSessionId);
						} else {
							// Inspect and dispatch the same snapshot, even for hooks with getters or toJSON.
							body = JSON.parse(bodyJson) as RequestBody;
							let replacementBody = body;
							if (body.previous_response_id && cacheSessionId) {
								const continuation = websocketSessionCache.get(cacheSessionId)?.continuation;
								if (continuation && getCachedWebSocketInputDelta(body, continuation).delta) {
									// The hook already supplied full input. Its socket-specific ID is redundant.
									delete body.previous_response_id;
								} else if (continuation && originalInputJson) {
									replacementBody = expandVerifiedHookDelta(body, continuation, originalInputJson);
								}
								bodyJson = JSON.stringify(replacementBody);
							}
							const requestBytes = new TextEncoder().encode(bodyJson).byteLength;
							try {
								return await openWebSocketStream(
									resolveCodexWebSocketUrl(model.baseUrl),
									body,
									replacementBody,
									websocketHeaders,
									idleTimeoutMs,
									websocketConnectTimeoutMs,
									cacheSessionId,
									{ transportSessionId, configuredTransport: transport, requestBytes },
									options,
									recordRequest,
								);
							} catch (error) {
								// Any subsequent SSE send must use the same snapshot, not the live hook payload.
								websocketBodyJson = bodyJson;
								if (signal.aborted || isCodexNonTransportError(error)) throw error;
								transportFailed = true;
								fragments.push({
									type: "meta",
									patch: {
										diagnostics: [
											createAssistantMessageDiagnostic("provider_transport_failure", error, {
												configuredTransport: transport,
												fallbackTransport: "sse",
												eventsEmitted: false,
												phase: "before_message_stream_start",
												requestBytes,
											}),
										],
									},
								});
								recordWebSocketFailure(transportSessionId, error);
								recordWebSocketSseFallback(transportSessionId);
							}
						}
					}

					cleanupResponseSignal?.();
					const headerTimeout = createSSEHeaderTimeout();
					const combinedSignal = combineAbortSignals([signal, headerTimeout.signal]);
					// Keep caller/limit cancellation connected through the streamed body.
					cleanupResponseSignal = combinedSignal.cleanup;
					let response: Response;
					try {
						recordRequest(bodyJson, {
							transport: "sse",
							continuationReason: transport === "sse" ? "sse_requested" : "websocket_fallback",
						});
						response = await fetch(resolveCodexUrl(model.baseUrl), {
							method: "POST",
							headers: sseHeaders,
							body: bodyJson,
							signal: combinedSignal.signal,
						});
					} catch (error) {
						const timeoutError = headerTimeout.error();
						throw timeoutError && !signal.aborted ? timeoutError : error;
					} finally {
						headerTimeout.clear();
					}
					if (!response.ok) throw await parseErrorResponse(response);
					if (!response.body) throw new Error("No response body");
					return {
						response: { status: response.status, headers: headersToRecord(response.headers) },
						body: { events: mapCodexEvents(parseSSE(response, signal)) },
					};
				},
				async finish() {
					cleanupResponseSignal?.();
					cleanupResponseSignal = undefined;
					for (const diagnostic of await Promise.all(requestDiagnostics.splice(0))) {
						if (diagnostic) fragments.push({ type: "meta", patch: { diagnostics: [diagnostic] } });
					}
				},
			};
		},

		async parse({ events, websocket }, sink, { options }) {
			if (!websocket) {
				await processResponsesStream(events, sink);
				return;
			}
			let keepConnection = true;
			try {
				const result = await processResponsesStream(events, sink);
				if (options.signal.aborted) {
					keepConnection = false;
				} else if (
					websocket.useCachedContext &&
					websocket.entry &&
					result.responseId &&
					!websocket.fullBody.previous_response_id
				) {
					websocket.entry.continuation = {
						lastRequestBody: websocket.fullBody,
						lastResponseId: result.responseId,
						lastResponseItems: result.responseItems,
					};
				}
			} catch (error) {
				if (websocket.entry) {
					websocket.entry.continuation = undefined;
				}
				keepConnection = false;
				if (!options.signal.aborted && !isCodexNonTransportError(error)) {
					sink.push({
						type: "meta",
						patch: {
							diagnostics: [
								createAssistantMessageDiagnostic("provider_transport_failure", error, {
									configuredTransport: websocket.configuredTransport,
									eventsEmitted: true,
									phase: "after_message_stream_start",
									requestBytes: websocket.requestBytes,
								}),
							],
						},
					});
					recordWebSocketFailure(websocket.transportSessionId, error);
				}
				throw error;
			} finally {
				websocket.release({ keep: keepConnection });
			}
		},

		mapStopReason: mapResponsesStopReason,

		mapUsage: (report, { model, options }) =>
			mapResponsesUsage(report, model, {
				serviceTier: options.serviceTier,
				resolveServiceTier: resolveCodexServiceTier,
				priceServiceTier: (usage, serviceTier) =>
					scaleCost(usage.cost, getServiceTierCostMultiplier(model, serviceTier)),
			}),

		mapError(error) {
			if (error instanceof CodexApiError) return classifyProviderCode(error.code, error.message);
			if (error instanceof CodexProtocolError) return createProviderError(error.kind, error.message);
			return classifyProviderError(error);
		},
	});

export const streamSimpleOpenAICodexResponses: StreamFunction<"openai-codex-responses", SimpleStreamOptions> = (
	model: Model<"openai-codex-responses">,
	context: Context,
	options?: SimpleStreamOptions,
) => {
	const apiKey = options?.apiKey;
	if (!apiKey) throw missingApiKeyError(model.provider);

	const base = buildBaseOptions(model, options, apiKey);
	const clampedReasoning = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	const reasoningEffort = clampedReasoning === "off" ? undefined : clampedReasoning;

	return streamOpenAICodexResponses(model, context, {
		...base,
		reasoningEffort,
		serviceTier: getFastInferenceServiceTier(model, options?.inferenceSpeed),
	} satisfies OpenAICodexResponsesOptions);
};

// ============================================================================
// Request Building
// ============================================================================

function buildRequestBody(
	model: Model<"openai-codex-responses">,
	context: Context,
	options: OpenAICodexResponsesOptions | undefined,
): RequestBody {
	const prefix = usablePrefix(model, context, options);
	const messages = convertResponsesMessages(model, context, CODEX_TOOL_CALL_PROVIDERS, {
		prefix,
		includeSystemPrompt: false,
	});
	// GPT-6.2+ appends top-level instructions after the cacheable prefix. Keep them
	// in input so WebSocket continuations also verify and reuse the developer message.
	messages.unshift({
		role: "developer",
		content: [
			{
				type: "input_text",
				text: sanitizeSurrogates(prefix?.systemPrompt || context.systemPrompt || "You are a helpful assistant."),
			},
		],
	});

	const body: RequestBody = {
		model: model.id,
		store: false,
		stream: true,
		input: messages,
		text: { verbosity: options?.textVerbosity || "low" },
		include: ["reasoning.encrypted_content"],
		prompt_cache_key: clampOpenAIPromptCacheKey(options?.sessionId),
		tool_choice: prefix ? responsesToolChoice(prefix) : "auto",
		parallel_tool_calls: true,
	};

	if (options?.temperature !== undefined) {
		body.temperature = options.temperature;
	}

	if (options?.serviceTier !== undefined) {
		body.service_tier = options.serviceTier;
	}

	const tools = prefix?.tools ?? context.tools;
	if (tools?.length) {
		body.tools = convertResponsesTools(tools, { strict: null });
	}

	if (options?.reasoningEffort !== undefined) {
		const effort =
			options.reasoningEffort === "none"
				? (model.thinkingLevelMap?.off ?? "none")
				: (model.thinkingLevelMap?.[options.reasoningEffort] ?? options.reasoningEffort);
		if (effort !== null) {
			body.reasoning = {
				effort,
				summary: options.reasoningSummary ?? "auto",
			};
		}
	}

	return body;
}

function getServiceTierCostMultiplier(
	model: Pick<Model<"openai-codex-responses">, "id">,
	serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): number {
	switch (serviceTier) {
		case "flex":
			return 0.5;
		case "priority":
			return model.id === "gpt-5.5" || model.id.startsWith("gpt-5.6-") ? 2.5 : 2;
		default:
			return 1;
	}
}

function resolveCodexServiceTier(
	responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
): ResponseCreateParamsStreaming["service_tier"] | undefined {
	if (responseServiceTier === "default" && (requestServiceTier === "flex" || requestServiceTier === "priority")) {
		return requestServiceTier;
	}
	return responseServiceTier ?? requestServiceTier;
}

function resolveCodexUrl(baseUrl?: string): string {
	const raw = baseUrl && baseUrl.trim().length > 0 ? baseUrl : DEFAULT_CODEX_BASE_URL;
	const normalized = raw.replace(/\/+$/, "");
	if (normalized.endsWith("/codex/responses")) return normalized;
	if (normalized.endsWith("/codex")) return `${normalized}/responses`;
	return `${normalized}/codex/responses`;
}

function resolveCodexWebSocketUrl(baseUrl?: string): string {
	const url = new URL(resolveCodexUrl(baseUrl));
	if (url.protocol === "https:") url.protocol = "wss:";
	if (url.protocol === "http:") url.protocol = "ws:";
	return url.toString();
}

// ============================================================================
// Response Processing
// ============================================================================

class CodexApiError extends Error {
	readonly code?: string;
	readonly payload?: Record<string, unknown>;

	constructor(message: string, options?: { code?: string; payload?: Record<string, unknown>; cause?: unknown }) {
		super(message);
		this.name = "CodexApiError";
		this.code = options?.code;
		this.payload = options?.payload;
		this.cause = options?.cause;
	}
}

class CodexProtocolError extends Error {
	readonly kind: "network" | "unknown";
	readonly payload?: unknown;

	constructor(message: string, options: { kind: "network" | "unknown"; payload?: unknown; cause?: unknown }) {
		super(message);
		this.name = "CodexProtocolError";
		this.kind = options.kind;
		this.payload = options.payload;
		this.cause = options.cause;
	}
}

function isCodexNonTransportError(error: unknown): boolean {
	return error instanceof CodexApiError || error instanceof CodexProtocolError;
}

async function* mapCodexEvents(events: AsyncIterable<Record<string, unknown>>): AsyncGenerator<ResponseStreamEvent> {
	for await (const event of events) {
		const type = typeof event.type === "string" ? event.type : undefined;
		if (!type) continue;

		if (type === "error") {
			const top = event as { code?: string; message?: string; error?: CodexErrorBody };
			const nested = !top.code && !top.message && top.error ? readCodexError(top.error) : undefined;
			const code = top.code || nested?.code;
			throw new CodexApiError(nested?.message || `Codex error: ${top.message || code || JSON.stringify(event)}`, {
				code,
				payload: event,
			});
		}

		if (type === "response.failed") {
			const response = (event as { response?: { error?: { code?: string; message?: string } } }).response;
			const code = response?.error?.code;
			const message = response?.error?.message;
			throw new CodexApiError(message || "Codex response failed", { code, payload: event });
		}

		if (type === "response.done" || type === "response.completed" || type === "response.incomplete") {
			const response = (event as { response?: { status?: unknown } }).response;
			const normalizedResponse = response
				? { ...response, status: normalizeCodexStatus(response.status) }
				: response;
			yield {
				...event,
				type: type === "response.incomplete" ? "response.incomplete" : "response.completed",
				response: normalizedResponse,
			} as ResponseStreamEvent;
			return;
		}

		yield event as unknown as ResponseStreamEvent;
	}

	throw new CodexProtocolError("Codex stream ended before response.completed", { kind: "network" });
}

function normalizeCodexStatus(status: unknown): CodexResponseStatus | undefined {
	if (typeof status !== "string") return undefined;
	return CODEX_RESPONSE_STATUSES.has(status as CodexResponseStatus) ? (status as CodexResponseStatus) : undefined;
}

// ============================================================================
// SSE Parsing
// ============================================================================

async function* parseSSE(response: Response, signal?: AbortSignal): AsyncGenerator<Record<string, unknown>> {
	if (!response.body) return;

	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const onAbort = () => {
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			const { done, value } = await reader.read();
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			let idx = buffer.indexOf("\n\n");
			while (idx !== -1) {
				const chunk = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);

				const dataLines = chunk
					.split("\n")
					.filter((l) => l.startsWith("data:"))
					.map((l) => l.slice(5).trim());
				if (dataLines.length > 0) {
					const data = dataLines.join("\n").trim();
					if (data && data !== "[DONE]") {
						try {
							yield JSON.parse(data) as Record<string, unknown>;
						} catch (cause) {
							throw new CodexProtocolError(`Invalid Codex SSE JSON: ${formatThrownValue(cause)}`, {
								kind: "unknown",
								cause,
								payload: data,
							});
						}
					}
				}
				idx = buffer.indexOf("\n\n");
			}
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		try {
			await reader.cancel();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}

// ============================================================================
// WebSocket Parsing
// ============================================================================

const OPENAI_BETA_RESPONSES_WEBSOCKETS = "responses_websockets=2026-02-06";
const SESSION_WEBSOCKET_CACHE_TTL_MS = 5 * 60 * 1000;
// Rotate between turns, before the server's 60-minute connection limit.
const SESSION_WEBSOCKET_MAX_AGE_MS = 55 * 60 * 1000;

type WebSocketEventType = "open" | "message" | "error" | "close";
type WebSocketListener = (event: unknown) => void;

interface WebSocketLike {
	close(code?: number, reason?: string): void;
	send(data: string): void;
	addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
	removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
}

interface CachedWebSocketContinuationState {
	lastRequestBody: RequestBody;
	lastResponseId: string;
	lastResponseItems: ResponseInput;
}

interface CachedWebSocketConnection {
	socket: WebSocketLike;
	openedAt: number;
	routeId: string | null;
	busy: boolean;
	idleTimer?: ReturnType<typeof setTimeout>;
	continuation?: CachedWebSocketContinuationState;
}

export interface OpenAICodexWebSocketDebugStats {
	requests: number;
	connectionsCreated: number;
	connectionsReused: number;
	cachedContextRequests: number;
	storeTrueRequests: number;
	fullContextRequests: number;
	deltaRequests: number;
	lastInputItems: number;
	lastDeltaInputItems?: number;
	lastPreviousResponseId?: string;
	websocketFailures: number;
	sseFallbacks: number;
	websocketFallbackActive?: boolean;
	lastWebSocketError?: string;
}

const websocketSessionCache = new Map<string, CachedWebSocketConnection>();
const websocketDebugStats = new Map<string, OpenAICodexWebSocketDebugStats>();
const websocketSseFallbackSessions = new Set<string>();

function getOrCreateWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats {
	let stats = websocketDebugStats.get(sessionId);
	if (!stats) {
		stats = {
			requests: 0,
			connectionsCreated: 0,
			connectionsReused: 0,
			cachedContextRequests: 0,
			storeTrueRequests: 0,
			fullContextRequests: 0,
			deltaRequests: 0,
			lastInputItems: 0,
			websocketFailures: 0,
			sseFallbacks: 0,
		};
		websocketDebugStats.set(sessionId, stats);
	}
	return stats;
}

export function getOpenAICodexWebSocketDebugStats(sessionId: string): OpenAICodexWebSocketDebugStats | undefined {
	const stats = websocketDebugStats.get(sessionId);
	return stats ? { ...stats } : undefined;
}

export function resetOpenAICodexWebSocketDebugStats(sessionId?: string): void {
	if (sessionId) {
		websocketDebugStats.delete(sessionId);
		websocketSseFallbackSessions.delete(sessionId);
		return;
	}
	websocketDebugStats.clear();
	websocketSseFallbackSessions.clear();
}

export function closeOpenAICodexWebSocketSessions(sessionId?: string): void {
	const closeEntry = (entry: CachedWebSocketConnection) => {
		if (entry.idleTimer) clearTimeout(entry.idleTimer);
		closeWebSocketSilently(entry.socket, 1000, "debug_close");
	};
	if (sessionId) {
		const entry = websocketSessionCache.get(sessionId);
		if (entry) closeEntry(entry);
		websocketSessionCache.delete(sessionId);
		return;
	}
	for (const entry of websocketSessionCache.values()) {
		closeEntry(entry);
	}
	websocketSessionCache.clear();
}

registerSessionResourceCleanup(closeOpenAICodexWebSocketSessions);

function isWebSocketSseFallbackActive(sessionId: string | undefined): boolean {
	return sessionId ? websocketSseFallbackSessions.has(sessionId) : false;
}

function recordWebSocketSseFallback(sessionId: string | undefined): void {
	if (!sessionId) return;
	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.sseFallbacks++;
	stats.websocketFallbackActive = isWebSocketSseFallbackActive(sessionId);
}

function recordWebSocketFailure(sessionId: string | undefined, error: unknown): void {
	if (!sessionId) return;
	websocketSseFallbackSessions.add(sessionId);

	const stats = getOrCreateWebSocketDebugStats(sessionId);
	stats.websocketFailures++;
	stats.lastWebSocketError = formatThrownValue(error);
	stats.websocketFallbackActive = true;
}

type WebSocketConstructor = new (
	url: string,
	protocols?: string | string[] | { headers?: Record<string, string> },
) => WebSocketLike;

let _cachedWebsocket: WebSocketConstructor | null = null;
async function getWebSocketConstructor(env?: ProviderEnv): Promise<WebSocketConstructor | null> {
	if (!env && _cachedWebsocket) return _cachedWebsocket;

	// bun doesn't respect http proxy envs, ref: https://github.com/oven-sh/bun/issues/15489
	// TODO: remove this when bun supports proxy envs in websocket.
	if (typeof process !== "undefined" && process.versions?.bun) {
		const WebSocketWithProxy = class extends WebSocket {
			constructor(url: string | URL, options?: string | string[] | Record<string, unknown>) {
				let _opts: Record<string, unknown> = {};
				if (Array.isArray(options) || typeof options === "string") {
					_opts = { protocols: options };
				} else {
					_opts = { ...options };
				}

				const proxyUrl = resolveHttpProxyUrlForTarget(
					url.toString().replace(/^wss:/, "https:").replace(/^ws:/, "http:"),
					env,
				);
				super(url, { ..._opts, ...(proxyUrl ? { proxy: proxyUrl.toString() } : {}) } as any);
			}
		};
		if (!env) {
			_cachedWebsocket = WebSocketWithProxy;
		}
		return WebSocketWithProxy;
	}

	const ctor = (globalThis as { WebSocket?: unknown }).WebSocket;
	if (typeof ctor !== "function") return null;
	return ctor as unknown as WebSocketConstructor;
}

class WebSocketCloseError extends ProviderStreamError {
	readonly code?: number;
	readonly reason?: string;
	readonly wasClean?: boolean;

	constructor(message: string, options?: { code?: number; reason?: string; wasClean?: boolean }) {
		super("network", message);
		this.name = "WebSocketCloseError";
		this.code = options?.code;
		this.reason = options?.reason;
		this.wasClean = options?.wasClean;
	}
}

function getWebSocketReadyState(socket: WebSocketLike): number | undefined {
	const readyState = (socket as { readyState?: unknown }).readyState;
	return typeof readyState === "number" ? readyState : undefined;
}

function isWebSocketReusable(socket: WebSocketLike): boolean {
	const readyState = getWebSocketReadyState(socket);
	// If readyState is unavailable, assume the runtime keeps it open/reusable.
	return readyState === undefined || readyState === 1;
}

function closeWebSocketSilently(socket: WebSocketLike, code = 1000, reason = "done"): void {
	try {
		socket.close(code, reason);
	} catch {}
}

function scheduleSessionWebSocketExpiry(sessionId: string, entry: CachedWebSocketConnection): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
	}
	entry.idleTimer = setTimeout(() => {
		if (entry.busy) return;
		closeWebSocketSilently(entry.socket, 1000, "idle_timeout");
		websocketSessionCache.delete(sessionId);
	}, SESSION_WEBSOCKET_CACHE_TTL_MS);
}

async function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = DEFAULT_WEBSOCKET_CONNECT_TIMEOUT_MS,
	env?: ProviderEnv,
): Promise<WebSocketLike> {
	const WebSocketCtor = await getWebSocketConstructor(env);
	if (!WebSocketCtor) {
		throw new Error("WebSocket transport is not available in this runtime");
	}

	const wsHeaders = headersToRecord(headers);
	delete wsHeaders["OpenAI-Beta"];

	return new Promise<WebSocketLike>((resolve, reject) => {
		let settled = false;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		let socket: WebSocketLike;

		try {
			socket = new WebSocketCtor(url, { headers: wsHeaders });
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		const cleanup = () => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onClose);
			signal?.removeEventListener("abort", onAbort);
		};
		const fail = (error: Error, closeReason?: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (closeReason) {
				closeWebSocketSilently(socket, 1000, closeReason);
			}
			reject(error);
		};
		const onOpen: WebSocketListener = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(socket);
		};
		const onError: WebSocketListener = (event) => {
			fail(extractWebSocketError(event));
		};
		const onClose: WebSocketListener = (event) => {
			fail(extractWebSocketCloseError(event));
		};
		const onAbort = () => {
			fail(new Error("Request was aborted"), "aborted");
		};

		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onClose);
		signal?.addEventListener("abort", onAbort);

		if (connectTimeoutMs > 0) {
			timeout = setTimeout(() => {
				fail(
					new ProviderStreamError("timeout", `WebSocket connect timeout after ${connectTimeoutMs}ms`),
					"connect_timeout",
				);
			}, connectTimeoutMs);
		}
		if (signal?.aborted) {
			onAbort();
		}
	});
}

async function acquireWebSocket(
	url: string,
	headers: Headers,
	sessionId: string | undefined,
	signal?: AbortSignal,
	connectTimeoutMs?: number,
	env?: ProviderEnv,
	forceFresh = false,
): Promise<{
	socket: WebSocketLike;
	entry?: CachedWebSocketConnection;
	reused: boolean;
	release: (options?: { keep?: boolean }) => void;
}> {
	if (!sessionId) {
		const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
		return {
			socket,
			reused: false,
			release: () => closeWebSocketSilently(socket),
		};
	}

	// Handshake headers cannot change on a live socket. A new route needs a fresh continuation too.
	const routeId = headers.get("session-id");
	const cached = websocketSessionCache.get(sessionId);
	if (cached) {
		if (cached.idleTimer) {
			clearTimeout(cached.idleTimer);
			cached.idleTimer = undefined;
		}
		if (
			!cached.busy &&
			!forceFresh &&
			cached.routeId === routeId &&
			Date.now() - cached.openedAt < SESSION_WEBSOCKET_MAX_AGE_MS &&
			isWebSocketReusable(cached.socket)
		) {
			cached.busy = true;
			return {
				socket: cached.socket,
				entry: cached,
				reused: true,
				release: ({ keep } = {}) => {
					if (!keep || !isWebSocketReusable(cached.socket)) {
						closeWebSocketSilently(cached.socket);
						websocketSessionCache.delete(sessionId);
						return;
					}
					cached.busy = false;
					scheduleSessionWebSocketExpiry(sessionId, cached);
				},
			};
		}
		if (cached.busy) {
			const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
			return {
				socket,
				reused: false,
				release: () => {
					closeWebSocketSilently(socket);
				},
			};
		}
		closeWebSocketSilently(cached.socket);
		websocketSessionCache.delete(sessionId);
	}

	const socket = await connectWebSocket(url, headers, signal, connectTimeoutMs, env);
	const entry: CachedWebSocketConnection = { socket, openedAt: Date.now(), routeId, busy: true };
	websocketSessionCache.set(sessionId, entry);
	return {
		socket,
		entry,
		reused: false,
		release: ({ keep } = {}) => {
			if (!keep || !isWebSocketReusable(entry.socket)) {
				closeWebSocketSilently(entry.socket);
				if (entry.idleTimer) clearTimeout(entry.idleTimer);
				if (websocketSessionCache.get(sessionId) === entry) {
					websocketSessionCache.delete(sessionId);
				}
				return;
			}
			entry.busy = false;
			scheduleSessionWebSocketExpiry(sessionId, entry);
		},
	};
}

function extractWebSocketError(event: unknown): Error {
	if (event && typeof event === "object") {
		const message = "message" in event ? (event as { message?: unknown }).message : undefined;
		if (typeof message === "string" && message.length > 0) {
			return new ProviderStreamError("network", message);
		}

		const nestedError = "error" in event ? (event as { error?: unknown }).error : undefined;
		if (nestedError instanceof Error && nestedError.message.length > 0) {
			return new ProviderStreamError("network", nestedError.message, { cause: nestedError });
		}
		if (nestedError && typeof nestedError === "object" && "message" in nestedError) {
			const nestedMessage = (nestedError as { message?: unknown }).message;
			if (typeof nestedMessage === "string" && nestedMessage.length > 0) {
				return new ProviderStreamError("network", nestedMessage);
			}
		}
	}
	return new ProviderStreamError("network", "WebSocket error");
}

function extractWebSocketCloseError(event: unknown): Error {
	if (event && typeof event === "object") {
		const code = "code" in event ? (event as { code?: unknown }).code : undefined;
		const reason = "reason" in event ? (event as { reason?: unknown }).reason : undefined;
		const wasClean = "wasClean" in event ? (event as { wasClean?: unknown }).wasClean : undefined;
		const codeText = typeof code === "number" ? ` ${code}` : "";
		let reasonText = typeof reason === "string" && reason.length > 0 ? ` ${reason}` : "";
		if (!reasonText && code === WEBSOCKET_MESSAGE_TOO_BIG_CLOSE_CODE) {
			reasonText = " message too big";
		}
		return new WebSocketCloseError(`WebSocket closed${codeText}${reasonText}`.trim(), {
			code: typeof code === "number" ? code : undefined,
			reason: typeof reason === "string" && reason.length > 0 ? reason : undefined,
			wasClean: typeof wasClean === "boolean" ? wasClean : undefined,
		});
	}
	return new ProviderStreamError("network", "WebSocket closed");
}

async function decodeWebSocketData(data: unknown): Promise<string | null> {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) {
		return new TextDecoder().decode(new Uint8Array(data));
	}
	if (ArrayBuffer.isView(data)) {
		const view = data as ArrayBufferView;
		return new TextDecoder().decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
	}
	if (data && typeof data === "object" && "arrayBuffer" in data) {
		const blobLike = data as { arrayBuffer: () => Promise<ArrayBuffer> };
		const arrayBuffer = await blobLike.arrayBuffer();
		return new TextDecoder().decode(new Uint8Array(arrayBuffer));
	}
	return null;
}

async function* parseWebSocket(
	socket: WebSocketLike,
	signal?: AbortSignal,
	idleTimeoutMs?: number,
): AsyncGenerator<Record<string, unknown>> {
	const queue: Record<string, unknown>[] = [];
	let pending: (() => void) | null = null;
	let done = false;
	let failed: Error | null = null;
	let sawCompletion = false;

	const wake = () => {
		if (!pending) return;
		const resolve = pending;
		pending = null;
		resolve();
	};

	const onMessage: WebSocketListener = (event) => {
		void (async () => {
			let text: string | null = null;
			try {
				if (!event || typeof event !== "object" || !("data" in event)) return;
				text = await decodeWebSocketData((event as { data?: unknown }).data);
				if (!text) return;
				const parsed = JSON.parse(text) as Record<string, unknown>;
				const type = typeof parsed.type === "string" ? parsed.type : "";
				if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
					sawCompletion = true;
					done = true;
				}
				queue.push(parsed);
				wake();
			} catch (cause) {
				failed = new CodexProtocolError(`Invalid Codex WebSocket JSON: ${formatThrownValue(cause)}`, {
					kind: "unknown",
					cause,
					payload: text,
				});
				done = true;
				wake();
			}
		})();
	};

	const onError: WebSocketListener = (event) => {
		failed = extractWebSocketError(event);
		done = true;
		wake();
	};

	const onClose: WebSocketListener = (event) => {
		if (sawCompletion) {
			done = true;
			wake();
			return;
		}
		if (!failed) {
			failed = extractWebSocketCloseError(event);
		}
		done = true;
		wake();
	};

	const onAbort = () => {
		failed = new Error("Request was aborted");
		done = true;
		wake();
	};

	socket.addEventListener("message", onMessage);
	socket.addEventListener("error", onError);
	socket.addEventListener("close", onClose);
	signal?.addEventListener("abort", onAbort);

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}
			if (queue.length > 0) {
				yield queue.shift()!;
				continue;
			}
			if (done) break;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			await new Promise<void>((resolve, reject) => {
				pending = resolve;
				if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) {
					timeout = setTimeout(() => {
						const error = new ProviderStreamError("timeout", `WebSocket idle timeout after ${idleTimeoutMs}ms`);
						failed = error;
						done = true;
						pending = null;
						closeWebSocketSilently(socket, 1000, "idle_timeout");
						reject(error);
					}, idleTimeoutMs);
				}
			}).finally(() => {
				if (timeout) {
					clearTimeout(timeout);
				}
			});
		}

		if (failed) {
			throw failed;
		}
		if (!sawCompletion) {
			throw new ProviderStreamError("network", "WebSocket stream closed before response.completed");
		}
	} finally {
		socket.removeEventListener("message", onMessage);
		socket.removeEventListener("error", onError);
		socket.removeEventListener("close", onClose);
		signal?.removeEventListener("abort", onAbort);
	}
}

function requestBodyWithoutInput(body: RequestBody): RequestBody {
	const { input: _input, previous_response_id: _previousResponseId, ...rest } = body;
	return rest;
}

function responseInputsEqual(a: ResponseInput | undefined, b: ResponseInput | undefined): boolean {
	return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function requestBodiesMatchExceptInput(a: RequestBody, b: RequestBody): boolean {
	return JSON.stringify(requestBodyWithoutInput(a)) === JSON.stringify(requestBodyWithoutInput(b));
}

function getCachedWebSocketInputDelta(
	body: RequestBody,
	continuation: CachedWebSocketContinuationState,
): { delta?: ResponseInput; reason: CodexRequestDispatch["continuationReason"] } {
	const currentInput = body.input ?? [];
	const baseline = [...(continuation.lastRequestBody.input ?? []), ...continuation.lastResponseItems];
	if (currentInput.length < baseline.length) {
		return { reason: "input_shorter" };
	}

	const prefix = currentInput.slice(0, baseline.length);
	if (!responseInputsEqual(prefix, baseline)) {
		return { reason: "input_prefix_changed" };
	}

	return { delta: currentInput.slice(baseline.length), reason: "eligible" };
}

/** Only replace a socket-dependent delta if the original conversation proves both its prefix and suffix. */
function expandVerifiedHookDelta(
	body: RequestBody,
	continuation: CachedWebSocketContinuationState,
	originalInputJson: string,
): RequestBody {
	if (body.previous_response_id !== continuation.lastResponseId || !Array.isArray(body.input)) return body;
	const full = { ...body, input: JSON.parse(originalInputJson) as ResponseInput };
	const { delta } = getCachedWebSocketInputDelta(full, continuation);
	if (!delta || !responseInputsEqual(body.input, delta)) return body;
	delete full.previous_response_id;
	return full;
}

function buildCachedWebSocketRequestBody(
	entry: CachedWebSocketConnection,
	body: RequestBody,
): { body: RequestBody; reason: CodexRequestDispatch["continuationReason"] } {
	const continuation = entry.continuation;
	if (!continuation) {
		return { body, reason: "no_previous_response" };
	}
	if (!requestBodiesMatchExceptInput(body, continuation.lastRequestBody)) {
		entry.continuation = undefined;
		return { body, reason: "non_input_changed" };
	}

	const { delta, reason } = getCachedWebSocketInputDelta(body, continuation);
	if (!delta || !continuation.lastResponseId) {
		entry.continuation = undefined;
		return { body, reason: delta ? "missing_response_id" : reason };
	}

	return {
		body: {
			...body,
			previous_response_id: continuation.lastResponseId,
			input: delta,
		},
		reason: "eligible",
	};
}

async function* resumeAfterFirstEvent(
	first: IteratorResult<ResponseStreamEvent>,
	rest: AsyncGenerator<ResponseStreamEvent>,
): AsyncGenerator<ResponseStreamEvent> {
	if (first.done) return;
	yield first.value;
	yield* rest;
}

/**
 * Send the request over a WebSocket and wait for its first event. A transport failure before
 * that event leaves nothing emitted, so the caller may fall back to SSE.
 */
async function openWebSocketStream(
	url: string,
	hookBody: RequestBody,
	fullBody: RequestBody,
	headers: Headers,
	idleTimeoutMs: number | undefined,
	websocketConnectTimeoutMs: number | undefined,
	cacheSessionId: string | undefined,
	exchange: Pick<CodexWebSocketExchange, "transportSessionId" | "configuredTransport" | "requestBytes">,
	options: OpenAICodexResponsesOptions & { signal: AbortSignal },
	recordRequest: (wireJson: string, dispatch: CodexRequestDispatch) => void,
): Promise<ProviderSendResult<CodexStreamBody>> {
	const useCachedContext =
		cacheSessionId !== undefined && (options.transport === "websocket-cached" || options.transport === "auto");
	for (let attempt = 0; ; attempt++) {
		const { socket, entry, reused, release } = await acquireWebSocket(
			url,
			headers,
			cacheSessionId,
			options.signal,
			websocketConnectTimeoutMs,
			options.env,
			attempt > 0,
		);
		let canReplay = false;
		try {
			options.signal.throwIfAborted();
			// ChatGPT Codex Responses rejects `store: true` ("Store must be set to false").
			// WebSocket continuation still works via connection-scoped previous_response_id state.
			const selection: { body: RequestBody; reason: CodexRequestDispatch["continuationReason"] } =
				useCachedContext && entry
					? buildCachedWebSocketRequestBody(entry, fullBody)
					: {
							body: reused ? hookBody : fullBody,
							reason:
								cacheSessionId === undefined
									? "cache_disabled"
									: !useCachedContext
										? "transport_not_cached"
										: "connection_not_cached",
						};
			const requestBody = selection.body;
			// Only replay from a complete snapshot, never a hook delta sent with its socket-scoped ID.
			canReplay =
				!fullBody.previous_response_id && !(hookBody.previous_response_id && requestBody.previous_response_id);
			const stats = options.sessionId ? getOrCreateWebSocketDebugStats(options.sessionId) : undefined;
			if (stats) {
				stats.requests++;
				if (reused) stats.connectionsReused++;
				else stats.connectionsCreated++;
				if (useCachedContext) stats.cachedContextRequests++;
				if (requestBody.store === true) stats.storeTrueRequests++;
				stats.lastInputItems = requestBody.input?.length ?? 0;
				if (requestBody.previous_response_id) {
					stats.deltaRequests++;
					stats.lastDeltaInputItems = requestBody.input?.length ?? 0;
					stats.lastPreviousResponseId = requestBody.previous_response_id;
				} else {
					stats.fullContextRequests++;
					stats.lastDeltaInputItems = undefined;
					stats.lastPreviousResponseId = undefined;
				}
			}
			const wireJson = JSON.stringify({ type: "response.create", ...requestBody });
			try {
				recordRequest(wireJson, {
					transport: "websocket",
					continuationReason: selection.reason,
					connectionReused: reused,
				});
			} catch {
				// Diagnostic snapshotting must not change request dispatch or fallback.
			}
			socket.send(wireJson);
			const events = mapCodexEvents(parseWebSocket(socket, options.signal, idleTimeoutMs));
			const first = await events.next();
			return {
				body: {
					events: resumeAfterFirstEvent(first, events),
					websocket: { ...exchange, entry, release, useCachedContext, fullBody },
				},
			};
		} catch (error) {
			if (entry) {
				entry.continuation = undefined;
			}
			release({ keep: false });
			if (
				attempt !== 0 ||
				!canReplay ||
				options.signal.aborted ||
				(options.maxRetries ?? 1) < 1 ||
				!(error instanceof CodexApiError) ||
				error.code !== "websocket_connection_limit_reached"
			) {
				throw error;
			}

			// Spend one configured retry without advancing the ordinary backoff sequence.
			if (options.maxRetries !== undefined) options.maxRetries--;
		}
	}
}

// ============================================================================
// Error Handling
// ============================================================================

class UnsupportedPrefixError extends ProviderStreamError {}

/** The `error` object of a refusal, in an HTTP body and in an `error` event alike. */
interface CodexErrorBody {
	code?: string;
	type?: string;
	message?: string;
	plan_type?: string;
	resets_at?: number;
}

/** The code and message of a refusal. A ChatGPT usage limit gets a friendly message of its own. */
function readCodexError(err: CodexErrorBody, limited = false): { code?: string; message?: string } {
	const code = err.code || err.type || undefined;
	if (!limited && !/usage_limit_reached|usage_not_included|rate_limit_exceeded/i.test(code ?? "")) {
		return { code, message: err.message };
	}
	const plan = err.plan_type ? ` (${err.plan_type.toLowerCase()} plan)` : "";
	const mins = err.resets_at ? Math.max(0, Math.round((err.resets_at * 1000 - Date.now()) / 60000)) : undefined;
	const when = mins !== undefined ? ` Try again in ~${mins} min.` : "";
	return { code, message: `You have hit your ChatGPT usage limit${plan}.${when}` };
}

/** Classify a failed SSE response, keeping the friendly ChatGPT usage-limit message. */
async function parseErrorResponse(response: Response): Promise<ProviderStreamError> {
	const raw = await response.text();
	let refusal: ReturnType<typeof readCodexError> = {};
	let unsupported = false;

	try {
		const parsed = JSON.parse(raw) as { error?: CodexErrorBody };
		unsupported = unsupportedControl(response.status, parsed, "responses");
		if (parsed?.error) refusal = readCodexError(parsed.error, response.status === 429);
	} catch {}

	const message = refusal.message || raw || response.statusText || "Request failed";
	const error = classifyHttpStatus(response.status, message, refusal.code);
	const retryAfterMs = parseRetryAfterMs(
		response.headers.get("retry-after-ms") ?? undefined,
		response.headers.get("retry-after") ?? undefined,
	);
	const Failure = unsupported ? UnsupportedPrefixError : ProviderStreamError;
	return new Failure(error.kind, error.message, {
		...(error.providerCode === undefined ? {} : { providerCode: error.providerCode }),
		...(retryAfterMs === undefined ? {} : { retryAfterMs }),
	});
}

// ============================================================================
// Auth & Headers
// ============================================================================

function extractAccountId(token: string): string {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) throw new Error("Invalid token");
		const payload = JSON.parse(atob(parts[1]));
		const accountId = payload?.[JWT_CLAIM_PATH]?.chatgpt_account_id;
		if (!accountId) throw new Error("No account ID in token");
		return accountId;
	} catch {
		throw new ProviderStreamError("auth", "Failed to extract accountId from token");
	}
}

async function codexCacheRoute(
	model: Model<"openai-codex-responses">,
	accountId: string,
	workspace: unknown,
): Promise<string | undefined> {
	if (
		model.provider !== "openai-codex" ||
		resolveCodexUrl(model.baseUrl) !== resolveCodexUrl(DEFAULT_CODEX_BASE_URL) ||
		typeof workspace !== "string" ||
		!/^[a-f0-9]{64}$/.test(workspace)
	) {
		return undefined;
	}

	// Derive an opaque UUIDv8 from the actual request account, not the stored login or access token.
	const input = new TextEncoder().encode(`volt:codex:cache:${workspace}:${accountId}`);
	const digest = await globalThis.crypto?.subtle?.digest("SHA-256", input).catch(() => undefined);
	if (!digest) return undefined;
	const bytes = new Uint8Array(digest, 0, 16);
	bytes[6] = (bytes[6] & 0x0f) | 0x80;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function createCodexRequestId(): string {
	if (typeof globalThis.crypto?.randomUUID === "function") {
		return globalThis.crypto.randomUUID();
	}
	return `codex_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function buildBaseCodexHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
): Headers {
	const headers = new Headers(initHeaders);
	for (const [key, value] of Object.entries(additionalHeaders || {})) {
		headers.set(key, value);
	}
	headers.set("Authorization", `Bearer ${token}`);
	headers.set("chatgpt-account-id", accountId);
	headers.set("originator", "volt");
	const userAgent = _os ? `volt (${_os.platform()} ${_os.release()}; ${_os.arch()})` : "volt (browser)";
	headers.set("User-Agent", userAgent);
	return headers;
}

function buildSSEHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
	sessionId?: string,
	routeId?: string,
): Headers {
	const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);
	headers.set("OpenAI-Beta", "responses=experimental");
	headers.set("accept", "text/event-stream");
	headers.set("content-type", "application/json");

	if (sessionId) {
		headers.set("session-id", routeId ?? sessionId);
		headers.set("x-client-request-id", sessionId);
	}

	return headers;
}

function buildWebSocketHeaders(
	initHeaders: Record<string, string> | undefined,
	additionalHeaders: Record<string, string> | undefined,
	accountId: string,
	token: string,
	requestId: string,
	routeId?: string,
): Headers {
	const headers = buildBaseCodexHeaders(initHeaders, additionalHeaders, accountId, token);
	headers.delete("accept");
	headers.delete("content-type");
	headers.delete("OpenAI-Beta");
	headers.delete("openai-beta");
	headers.set("OpenAI-Beta", OPENAI_BETA_RESPONSES_WEBSOCKETS);
	headers.set("x-client-request-id", requestId);
	headers.set("session-id", routeId ?? requestId);
	return headers;
}
