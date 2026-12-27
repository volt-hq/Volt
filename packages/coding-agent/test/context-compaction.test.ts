import type { StreamFn } from "@hansjm10/volt-agent-core";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	createProviderError,
	fauxAssistantMessage,
	fauxToolCall,
	type Model,
	type ProviderError,
	type SimpleStreamOptions,
	type Usage,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_INSTRUCTION_TOKENS } from "../src/core/compaction/budget.ts";
import { type CompactionPreparation, estimateRequestTokens } from "../src/core/compaction/compaction.ts";
import {
	COMPACTION_REQUEST_TIMEOUT_MS,
	COMPACTION_TOTAL_TIMEOUT_MS,
	type CompactionFailureReport,
	compactContext,
} from "../src/core/compaction/context-compaction.ts";
import { SUMMARIZATION_SYSTEM_PROMPT } from "../src/core/compaction/utils.ts";

const model: Model<"anthropic-messages"> = {
	id: "summary-test",
	name: "Summary Test",
	api: "anthropic-messages",
	provider: "test",
	baseUrl: "https://test.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 32_768,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context: Context = {
	systemPrompt: "UNCHANGED SYSTEM",
	tools: [{ name: "read", description: "UNCHANGED TOOL", parameters: { type: "object" } }],
	messages: [{ role: "user", content: "Original goal", timestamp: 1 }],
};
function preparation(): CompactionPreparation {
	return {
		firstKeptEntryId: "kept",
		messagesToSummarize: context.messages,
		turnPrefixMessages: [],
		isSplitTurn: false,
		tokensBefore: 580_000,
		previousSummary: "Prior constraint",
		fileOps: { read: new Set(["src/example.ts"]), written: new Set(), edited: new Set() },
		settings: { enabled: true, reserveTokens: 500_000, keepRecentTokens: 20_000 },
	};
}
function streamResponse(
	text = "## Goal\nPreserve original goal",
	stopReason: "stop" | "length" | "toolUse" | "error" | "aborted" = "stop",
	error?: ProviderError,
	usage?: Partial<Usage>,
	diagnostics?: AssistantMessage["diagnostics"],
) {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => {
		const message = fauxAssistantMessage(text, { stopReason, error });
		message.usage = { ...message.usage, ...usage };
		if (diagnostics !== undefined) message.diagnostics = diagnostics;
		if (stopReason === "error" || stopReason === "aborted")
			stream.push({ type: "error", seq: 1, reason: stopReason, error: message });
		else stream.push({ type: "done", seq: 1, reason: stopReason, message });
	});
	return stream;
}
const retry = { maxRetries: 3, baseDelayMs: 0, maxDelayMs: 30_000 };
/** Limits of a native checkpoint request on a model with the full 4,096-token checkpoint budget. */
const nativeLimits = { purpose: "native", targetChars: 9830, maxChars: 16_384 } as const;
/** Limits of a chunked fallback request, whose budget follows the chunk's token plan. */
const chunkedLimits = { purpose: "history", targetChars: expect.any(Number), maxChars: expect.any(Number) };
const MINUTE = 60_000;
/** Timing for a request whose stream produced events but no text deltas. */
const timing = {
	startedAt: expect.any(Number),
	timeToFirstEventMs: expect.any(Number),
	durationMs: expect.any(Number),
};
/** Push a terminal response, optionally preceded by a text delta, after fake-clock delays. */
function delayedResponse(
	doneAfterMs: number,
	response: AssistantMessage,
	textAfterMs?: number,
): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream();
	if (textAfterMs !== undefined) {
		setTimeout(
			() =>
				stream.push({
					type: "text_delta",
					seq: 1,
					contentIndex: 0,
					delta: "checkpoint",
					snapshot: fauxAssistantMessage(""),
					toolState: [],
				}),
			textAfterMs,
		);
	}
	setTimeout(() => {
		if (response.stopReason === "error" || response.stopReason === "aborted")
			stream.push({ type: "error", seq: 2, reason: response.stopReason, error: response });
		else stream.push({ type: "done", seq: 2, reason: response.stopReason, message: response });
	}, doneAfterMs);
	return stream;
}
/** The session-side estimate of a request with this context, as compactContext receives it. */
function estimateFor(source: Context): number {
	return estimateRequestTokens({ messages: source.messages, tools: source.tools, systemPrompt: source.systemPrompt });
}
const options = (streamFn: StreamFn, signal = new AbortController().signal) => ({
	context: async () => context,
	estimatedContextTokens: estimateFor(context),
	sourceMessageCount: context.messages.length,
	retainedMessageCount: 0,
	streamFn,
	signal,
	thinkingLevel: "high" as const,
	retry,
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("cache-preserving compaction", () => {
	it("sends the full unchanged native context plus a bounded checkpoint request", async () => {
		const calls: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
		const source = {
			...context,
			messages: [...context.messages, { role: "user" as const, content: "x".repeat(600_000), timestamp: 2 }],
		};
		const result = await compactContext(preparation(), model, {
			...options((_model, request, requestOptions) => {
				calls.push({ context: request, options: requestOptions });
				return streamResponse(undefined, "stop", undefined, {
					input: 1000,
					output: 300,
					cacheRead: 68000,
					cacheWrite: 1000,
					totalTokens: 70300,
				});
			}),
			context: async () => source,
			estimatedContextTokens: estimateFor(source),
			customInstructions: "Keep the active deadline",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0].context.messages.slice(0, -1)).toEqual(source.messages);
		expect(calls[0].context.systemPrompt).toBe(source.systemPrompt);
		expect(calls[0].context.tools).toEqual(source.tools);
		expect(calls[0].context.messages.at(-1)?.content).toContain("Keep the active deadline");
		expect(calls[0].options).toMatchObject({ maxTokens: 4096, maxRetries: 0, reasoning: "high" });
		expect(result).toMatchObject({
			firstKeptEntryId: "kept",
			tokensBefore: 580_000,
			details: { readFiles: ["src/example.ts"], modifiedFiles: [], strategyReason: "native" },
		});
		// The session composes the host-owned blocks; this returns the generated text.
		expect(result.summary).toBe("## Goal\nPreserve original goal");
		expect(result.details.requests).toEqual([
			{
				strategy: "native",
				...nativeLimits,
				attempt: 1,
				provider: model.provider,
				model: model.id,
				...timing,
				stopReason: "stop",
				textChars: "## Goal\nPreserve original goal".length,
				usage: { input: 1000, output: 300, cacheRead: 68000, cacheWrite: 1000, totalTokens: 70300 },
			},
		]);
	});

	it("keeps retained messages and signatures untouched while appending a bounded summary boundary", async () => {
		const retained: AssistantMessage = {
			...fauxAssistantMessage(""),
			content: [
				{ type: "thinking", thinking: "Recent reasoning", thinkingSignature: "unchanged-reasoning-signature" },
				{
					type: "text",
					text: `RETAINED-BEGIN ${"recent content ".repeat(2000)} RETAINED-END`,
					textSignature: "unchanged-text-signature",
				},
			],
		};
		const source: Context = { ...context, messages: [...context.messages, retained] };
		const original = structuredClone(source);
		let request: Context | undefined;
		await compactContext(preparation(), model, {
			...options((_model, sent) => {
				request = sent;
				return streamResponse();
			}),
			context: async () => source,
			sourceMessageCount: source.messages.length,
			retainedMessageCount: 1,
		});
		expect(source).toEqual(original);
		expect(request?.messages.slice(0, -1)).toEqual(original.messages);
		expect(request?.messages.at(-2)).toEqual(retained);
		const instruction = request?.messages.at(-1)?.content;
		expect(typeof instruction).toBe("string");
		expect(instruction).toContain("Summarize only the older history");
		expect(instruction).toContain("last 1 saved conversation messages");
		expect(instruction).toContain("RETAINED-BEGIN");
		expect(instruction).not.toContain("RETAINED-END");
		// The trigger reserves this much for the instruction; the excerpt is bounded.
		expect(instruction!.length).toBeLessThanOrEqual(NATIVE_INSTRUCTION_TOKENS * 4);
	});

	it.each(["preflight", "provider"] as const)(
		"keeps the fallback older-only when the full warm context exceeds the %s budget",
		async (overflow) => {
			const retained = { role: "user" as const, content: `RECENT-ONLY ${"r".repeat(160_000)}`, timestamp: 2 };
			const source: Context = { ...context, messages: [...context.messages, retained] };
			const calls: Context[] = [];
			const result = await compactContext(
				preparation(),
				overflow === "preflight" ? { ...model, contextWindow: 40_000 } : model,
				{
					...options((_model, request) => {
						calls.push(request);
						return overflow === "provider" && calls.length === 1
							? streamResponse(
									"",
									"error",
									createProviderError(
										"context_overflow",
										"Your input exceeds the context window of this model",
									),
								)
							: streamResponse("Older-only checkpoint");
					}),
					context: async () => source,
					estimatedContextTokens: estimateFor(source),
					sourceMessageCount: source.messages.length,
					retainedMessageCount: 1,
				},
			);
			expect(calls).toHaveLength(overflow === "preflight" ? 1 : 2);
			if (overflow === "provider") expect(calls[0].messages.slice(0, -1)).toEqual(source.messages);
			expect(JSON.stringify(calls.at(-1))).toContain("Original goal");
			expect(JSON.stringify(calls.at(-1))).not.toContain("RECENT-ONLY");
			expect(result.firstKeptEntryId).toBe("kept");
			expect(result.details.requests?.at(-1)?.strategy).toBe("chunked");
			expect(result.details.strategyReason).toBe(
				overflow === "preflight" ? "preflight_overflow" : "provider_overflow",
			);
		},
	);

	it("copies provider token counts without retaining mutable response usage", async () => {
		const response = fauxAssistantMessage("checkpoint");
		response.usage = { ...response.usage, input: 100, cacheRead: 900, totalTokens: 1000 };
		const result = await compactContext(
			preparation(),
			model,
			options(() => {
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", seq: 1, reason: "stop", message: response });
				return stream;
			}),
		);
		expect(result.details.requests?.[0].usage).not.toBe(response.usage);
		response.usage.cacheRead = 0;
		expect(result.details.requests?.[0].usage).toEqual({
			input: 100,
			output: 0,
			cacheRead: 900,
			cacheWrite: 0,
			totalTokens: 1000,
		});
	});

	it("owns only redacted Codex request diagnostics without raw errors or undefined properties", async () => {
		const details = { payload: { sha256: "a".repeat(64) }, transport: { sseAttempts: 1 } };
		const expectedDetails = structuredClone(details);
		const response = fauxAssistantMessage("checkpoint");
		response.diagnostics = [
			{ type: "codex_request", timestamp: 1, details, error: { message: "RAW TRANSPORT ERROR" } },
			{ type: "websocket_fallback", timestamp: 2, error: { message: "UNRELATED ERROR" } },
			{ type: "codex_request", timestamp: 3, details: undefined },
		];
		const result = await compactContext(
			preparation(),
			model,
			options(() => {
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", seq: 1, reason: "stop", message: response });
				return stream;
			}),
		);
		const captured = result.details.requests?.[0].diagnostics;
		expect(captured).not.toBe(response.diagnostics);
		expect(captured?.[0]).not.toBe(response.diagnostics[0]);
		expect(captured?.[0].details).not.toBe(details);
		response.diagnostics[0].timestamp = 99;
		details.payload.sha256 = "mutated";
		details.transport.sseAttempts = 99;
		response.diagnostics.length = 0;
		expect(captured).toEqual([
			{ type: "codex_request", timestamp: 1, details: expectedDetails },
			{ type: "codex_request", timestamp: 3 },
		]);
		expect(JSON.parse(JSON.stringify(result.details))).toEqual(result.details);
		expect(result.summary).not.toContain("codex_request");
	});

	it("omits malformed diagnostic records without failing a valid summary or losing valid records", async () => {
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const invalidDetails: unknown[] = [
			cyclic,
			{ count: NaN },
			{ count: Infinity },
			{ count: -0 },
			{ missing: undefined },
			{ date: new Date() },
			{ callback: () => "invalid" },
			Object.defineProperty({}, "count", {
				enumerable: true,
				get: () => {
					throw new Error("Invalid diagnostic getter");
				},
			}),
			null,
			"not an object",
			42,
			[],
		];
		const valid = { type: "codex_request", timestamp: 1, details: { sha256: "b".repeat(64) } };
		const response = Object.assign(fauxAssistantMessage("valid checkpoint"), {
			diagnostics: [
				valid,
				...invalidDetails.map((details) => ({ type: "codex_request", timestamp: 2, details })),
				...[undefined, null, "3", NaN, Infinity, -0].map((timestamp) => ({ type: "codex_request", timestamp })),
				null,
				undefined,
				{ type: 42, timestamp: 3 },
				{ type: "unrelated", timestamp: 4, details: cyclic },
				{ type: "codex_request", timestamp: 5 },
			],
		});
		const result = await compactContext(
			preparation(),
			model,
			options(() => {
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", seq: 1, reason: "stop", message: response });
				return stream;
			}),
		);
		expect(result.summary).toContain("valid checkpoint");
		expect(result.details.requests?.[0].diagnostics).toEqual([valid, { type: "codex_request", timestamp: 5 }]);
		expect(JSON.parse(JSON.stringify(result.details))).toEqual(result.details);
	});

	it.each([undefined, null, "invalid", {}, [], [{ type: "unrelated", timestamp: 1 }]])(
		"omits unavailable diagnostics (%j) without failing a valid summary",
		async (diagnostics) => {
			const response = Object.assign(fauxAssistantMessage("valid checkpoint"), { diagnostics });
			const result = await compactContext(
				preparation(),
				model,
				options(() => {
					const stream = createAssistantMessageEventStream();
					stream.push({ type: "done", seq: 1, reason: "stop", message: response });
					return stream;
				}),
			);
			expect(result.summary).toContain("valid checkpoint");
			expect(result.details.requests?.[0]).not.toHaveProperty("diagnostics");
		},
	);

	it.each([NaN, Infinity, -1, -0, 0.5])("omits invalid usage (%s) without failing a valid summary", async (output) => {
		const result = await compactContext(
			preparation(),
			model,
			options(() => streamResponse("valid checkpoint", "stop", undefined, { output })),
		);
		expect(result.summary).toContain("valid checkpoint");
		expect(result.details.requests).toEqual([
			{
				strategy: "native",
				...nativeLimits,
				attempt: 1,
				provider: model.provider,
				model: model.id,
				...timing,
				stopReason: "stop",
				textChars: "valid checkpoint".length,
			},
		]);
	});

	it("keeps reported errors, missing responses, and successful retries separate", async () => {
		let calls = 0;
		const result = await compactContext(
			preparation(),
			model,
			options(() => {
				calls++;
				if (calls === 1)
					return streamResponse(
						"",
						"error",
						createProviderError("overloaded", "service unavailable"),
						{ input: 10, totalTokens: 10 },
						[{ type: "codex_request", timestamp: 1, details: { sseAttempts: 1 } }],
					);
				if (calls === 2) throw Object.assign(new Error("service unavailable"), { status: 503 });
				return streamResponse(
					"retry checkpoint",
					"stop",
					undefined,
					{ input: 20, cacheRead: 80, totalTokens: 100 },
					[{ type: "codex_request", timestamp: 3, details: { sseAttempts: 1 } }],
				);
			}),
		);
		expect(calls).toBe(3);
		expect(result.details.requests).toEqual([
			{
				strategy: "native",
				...nativeLimits,
				attempt: 1,
				provider: model.provider,
				model: model.id,
				...timing,
				stopReason: "error",
				usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
				diagnostics: [{ type: "codex_request", timestamp: 1, details: { sseAttempts: 1 } }],
			},
			{
				strategy: "native",
				...nativeLimits,
				attempt: 2,
				provider: model.provider,
				model: model.id,
				startedAt: expect.any(Number),
				durationMs: expect.any(Number),
			},
			{
				strategy: "native",
				...nativeLimits,
				attempt: 3,
				provider: model.provider,
				model: model.id,
				...timing,
				stopReason: "stop",
				textChars: "retry checkpoint".length,
				usage: { input: 20, output: 0, cacheRead: 80, cacheWrite: 0, totalTokens: 100 },
				diagnostics: [{ type: "codex_request", timestamp: 3, details: { sseAttempts: 1 } }],
			},
		]);
	});

	it("records each chunk and retry without inventing a native preflight request", async () => {
		const prepared = preparation();
		prepared.messagesToSummarize = Array.from({ length: 3 }, (_, index) => ({
			role: "user",
			content: `${index}: ${"source".repeat(500)}`,
			timestamp: index + 1,
		}));
		let calls = 0;
		const result = await compactContext(
			prepared,
			{ ...model, contextWindow: 16_384 },
			options(() => {
				calls++;
				return streamResponse(
					calls === 1 ? "" : `checkpoint ${calls}`,
					calls === 1 ? "error" : "stop",
					calls === 1 ? createProviderError("overloaded", "service unavailable") : undefined,
					{ input: calls * 10, cacheRead: calls * 100, totalTokens: calls * 110 },
					[{ type: "codex_request", timestamp: calls, details: { sha256: String(calls).repeat(64) } }],
				);
			}),
		);
		expect(calls).toBe(4);
		expect(result.summary).toContain("checkpoint 4");
		expect(result.details.requests).toEqual(
			Array.from({ length: 4 }, (_, index) => ({
				strategy: "chunked",
				...chunkedLimits,
				attempt: index + 1,
				provider: model.provider,
				model: model.id,
				...timing,
				stopReason: index === 0 ? "error" : "stop",
				...(index === 0 ? {} : { textChars: `checkpoint ${index + 1}`.length }),
				usage: {
					input: (index + 1) * 10,
					output: 0,
					cacheRead: (index + 1) * 100,
					cacheWrite: 0,
					totalTokens: (index + 1) * 110,
				},
				diagnostics: [
					{ type: "codex_request", timestamp: index + 1, details: { sha256: String(index + 1).repeat(64) } },
				],
			})),
		);
	});

	it("records sequential split fallback requests in dispatch order", async () => {
		const prepared = preparation();
		prepared.isSplitTurn = true;
		prepared.turnPrefixMessages = [{ role: "user", content: "turn prefix", timestamp: 2 }];
		const historyStream = createAssistantMessageEventStream();
		let markHistoryStarted!: () => void;
		const historyStarted = new Promise<void>((resolve) => {
			markHistoryStarted = resolve;
		});
		let historySettled = false;
		let prefixStartedAfterHistory: boolean | undefined;
		let calls = 0;
		const compaction = compactContext(
			prepared,
			{ ...model, contextWindow: 16_384 },
			options(() => {
				calls++;
				if (calls === 1) {
					markHistoryStarted();
					return historyStream;
				}
				// Record instead of asserting: the bounded stream would swallow a thrown expectation.
				prefixStartedAfterHistory = historySettled;
				return streamResponse("Prefix checkpoint", "stop", undefined, { input: 200, totalTokens: 200 });
			}),
		);
		await historyStarted;
		// Give a parallel dispatch every chance to start before the history request settles.
		await new Promise((resolve) => setTimeout(resolve, 0));
		historySettled = true;
		const message = fauxAssistantMessage("History checkpoint");
		message.usage = { ...message.usage, input: 100, totalTokens: 100 };
		historyStream.push({ type: "done", seq: 1, reason: "stop", message });
		const result = await compaction;
		expect(calls).toBe(2);
		expect(prefixStartedAfterHistory).toBe(true);
		expect(result.summary).toContain("History checkpoint");
		expect(result.summary).toContain("Prefix checkpoint");
		expect(result.details.requests).toMatchObject([
			{ strategy: "chunked", attempt: 1, usage: { input: 100 } },
			{ strategy: "chunked", attempt: 2, usage: { input: 200 } },
		]);
	});

	it.each(["preflight", "provider"] as const)("uses chunking only for %s overflow", async (overflow) => {
		const calls: Context[] = [];
		const opts = options((_model, request) => {
			calls.push(request);
			if (overflow === "provider" && calls.length === 1)
				return streamResponse(
					"",
					"error",
					createProviderError("context_overflow", "Your input exceeds the context window of this model"),
				);
			return streamResponse();
		});
		const result = await compactContext(
			preparation(),
			overflow === "preflight" ? { ...model, contextWindow: 16_384 } : model,
			opts,
		);
		expect(calls).toHaveLength(overflow === "preflight" ? 1 : 2);
		expect(calls.at(-1)?.systemPrompt).not.toBe(context.systemPrompt);
		expect(calls.at(-1)?.messages[0].content).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("<previous-summary>") })]),
		);
		expect(result.summary).toContain("Preserve original goal");
		expect(result.details.requests).toMatchObject(
			overflow === "preflight"
				? [{ strategy: "chunked", attempt: 1, stopReason: "stop" }]
				: [
						{ strategy: "native", attempt: 1, stopReason: "error" },
						{ strategy: "chunked", attempt: 2, stopReason: "stop" },
					],
		);
	});

	it.each([
		{ name: "length-stop overflow", stopReason: "length", usage: { input: model.contextWindow, output: 0 } },
		{
			name: "length-stop overflow at the detection threshold",
			stopReason: "length",
			usage: { input: model.contextWindow * 0.99, output: 0 },
		},
		{
			name: "cached length-stop overflow",
			stopReason: "length",
			usage: { input: model.contextWindow * 0.01, cacheRead: model.contextWindow * 0.98, output: 0 },
		},
		{ name: "silent overflow", stopReason: "stop", usage: { input: model.contextWindow + 1, output: 0 } },
	] as const)("uses chunking for $name before validating an empty response", async ({ stopReason, usage }) => {
		const calls: Context[] = [];
		const result = await compactContext(
			preparation(),
			model,
			options((_model, request) => {
				calls.push(request);
				return calls.length === 1
					? streamResponse("", stopReason, undefined, usage, [
							{ type: "codex_request", timestamp: 1, details: { sseAttempts: 1 } },
						])
					: streamResponse("Recovered checkpoint");
			}),
		);
		expect(calls).toHaveLength(2);
		expect(calls[0].messages.slice(0, -1)).toEqual(context.messages);
		expect(calls[0].systemPrompt).toBe(context.systemPrompt);
		expect(calls[1].systemPrompt).not.toBe(context.systemPrompt);
		expect(calls[1].messages[0].content).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("Original goal") })]),
		);
		expect(result.summary).toContain("Recovered checkpoint");
		expect(result.firstKeptEntryId).toBe("kept");
		expect(result.details.requests).toMatchObject([
			{
				strategy: "native",
				attempt: 1,
				stopReason,
				usage,
				diagnostics: [{ type: "codex_request", timestamp: 1, details: { sseAttempts: 1 } }],
			},
			{ strategy: "chunked", attempt: 2, stopReason: "stop" },
		]);
	});

	it.each([
		{ usage: { input: model.contextWindow * 0.99 - 1, output: 0 }, calls: 1 },
		// Visible text at the output limit is an oversized checkpoint: it is regenerated shorter, twice.
		{ usage: { input: model.contextWindow, output: 1 }, calls: 3 },
	])("rejects non-overflow length stops with usage $usage without changing strategies", async ({ usage, calls }) => {
		const stream = vi.fn(() => streamResponse(usage.output === 0 ? "" : "partial", "length", undefined, usage));
		await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow("truncated");
		expect(stream).toHaveBeenCalledTimes(calls);
	});

	it("keeps split context in a single request", async () => {
		const prepared = preparation();
		prepared.isSplitTurn = true;
		prepared.turnPrefixMessages = [{ role: "user", content: "prefix task", timestamp: 2 }];
		const source = { ...context, messages: [...context.messages, ...prepared.turnPrefixMessages] } as Context;
		const stream = vi.fn(() => streamResponse());
		await compactContext(prepared, model, { ...options(stream), context: async () => source });
		expect(stream).toHaveBeenCalledTimes(1);
	});

	it.each([
		["insufficient_quota", "quota"],
		["invalid api key", "auth"],
		["invalid request", "invalid_request"],
	] as const)("does not retry or change strategies after %s", async (message, kind) => {
		const stream = vi.fn(() => streamResponse("", "error", createProviderError(kind, message)));
		await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow(message);
		expect(stream).toHaveBeenCalledTimes(1);
	});

	it("bounds transient retries at two while retaining the same native request", async () => {
		const calls: Context[] = [];
		await expect(
			compactContext(
				preparation(),
				model,
				options((_model, request) => {
					calls.push(request);
					return streamResponse("", "error", createProviderError("overloaded", "service unavailable"));
				}),
			),
		).rejects.toThrow("failed after 3 attempts");
		expect(calls).toHaveLength(3);
		expect(calls[1]).toEqual(calls[0]);
		expect(calls[2]).toEqual(calls[0]);
	});

	it.each([
		{ stopReason: "length", calls: 3 },
		{ stopReason: "toolUse", calls: 1 },
		{ stopReason: "aborted", calls: 1 },
	] as const)("rejects $stopReason results instead of committing partial context", async ({ stopReason, calls }) => {
		const stream = vi.fn(() => streamResponse("partial", stopReason));
		await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow();
		expect(stream).toHaveBeenCalledTimes(calls);
	});

	it("rejects empty text and overlong terminal text even if the provider ignores maxTokens", async () => {
		for (const [text, calls, error] of [
			["", 1, "empty summary"],
			["x".repeat(16_385), 3, "character limit after 3 attempts; original context was kept"],
		] as const) {
			const stream = vi.fn(() => streamResponse(text));
			await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow(error);
			expect(stream).toHaveBeenCalledTimes(calls);
		}
	});

	it("stops oversized streaming text without waiting for a terminal message", async () => {
		let requestSignal: AbortSignal | undefined;
		const stream: StreamFn = (_model, _request, opts) => {
			requestSignal = opts?.signal;
			const output = createAssistantMessageEventStream();
			output.push({
				type: "text_delta",
				seq: 1,
				contentIndex: 0,
				delta: "x".repeat(16_385),
				snapshot: fauxAssistantMessage(""),
				toolState: [],
			});
			return output;
		};
		await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow("character limit");
		expect(requestSignal?.aborted).toBe(true);
	});

	it("rejects a streamed tool call immediately without waiting for arguments", async () => {
		let requestSignal: AbortSignal | undefined;
		const stream: StreamFn = (_model, _request, opts) => {
			requestSignal = opts?.signal;
			return toolCallStream();
		};
		await expect(compactContext(preparation(), model, options(stream))).rejects.toThrow("tool call");
		expect(requestSignal?.aborted).toBe(true);
	});

	it.each([
		{ name: "truncated", text: "partial", stopReason: "length", input: 0, error: "truncated", attempts: 3 },
		{ name: "length-stop overflow", text: "", stopReason: "length", input: 16_384, error: "truncated", attempts: 1 },
		{ name: "empty", text: "", stopReason: "stop", input: 0, error: "empty summary", attempts: 1 },
		{ name: "tool-calling", text: "", stopReason: "toolUse", input: 0, error: "tool call", attempts: 1 },
		{
			name: "overlong",
			text: "x".repeat(16_385),
			stopReason: "stop",
			input: 0,
			error: "character limit",
			attempts: 3,
		},
	] as const)(
		"rejects $name summaries in the bounded chunked fallback",
		async ({ text, stopReason, input, error, attempts }) => {
			const calls: SimpleStreamOptions[] = [];
			await expect(
				compactContext(
					preparation(),
					{ ...model, contextWindow: 16_384 },
					options((_model, _context, opts) => {
						calls.push(opts!);
						return streamResponse(text, stopReason, undefined, { input, output: 0 });
					}),
				),
			).rejects.toThrow(error);
			expect(calls).toHaveLength(attempts);
			expect(calls[0].maxTokens).toBeLessThanOrEqual(4096);
		},
	);

	it.each([
		{
			stage: "provider",
			limit: COMPACTION_REQUEST_TIMEOUT_MS,
			error: "Compaction native request 1 timed out after 10 minutes; original context was kept",
		},
		{
			stage: "fallback",
			limit: COMPACTION_REQUEST_TIMEOUT_MS,
			error: "Compaction chunked request 1 timed out after 10 minutes; original context was kept",
		},
		{
			stage: "context",
			limit: COMPACTION_TOTAL_TIMEOUT_MS,
			error: "Compaction timed out after 30 minutes (preparing context); original context was kept",
		},
	] as const)("bounds an uncooperative $stage at its deadline", async ({ stage, limit, error }) => {
		vi.useFakeTimers();
		let requestSignal: AbortSignal | undefined;
		const stream = vi.fn((_model, _context, opts) => {
			requestSignal = opts?.signal;
			return createAssistantMessageEventStream();
		});
		const opts = options(stream);
		const promise = compactContext(
			preparation(),
			stage === "fallback" ? { ...model, contextWindow: 16_384 } : model,
			{
				...opts,
				context: stage === "context" ? () => new Promise<Context>(() => {}) : opts.context,
			},
		);
		let settled = false;
		promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);
		const assertion = expect(promise).rejects.toThrow(error);
		await vi.advanceTimersByTimeAsync(limit - 1);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await assertion;
		if (stage !== "context") expect(requestSignal?.aborted).toBe(true);
		else expect(stream).not.toHaveBeenCalled();
	});

	it("gives each retry its own request deadline and records request timing", async () => {
		vi.useFakeTimers();
		const start = Date.now();
		const onFailure = vi.fn(async () => {});
		let calls = 0;
		const promise = compactContext(preparation(), model, {
			...options(() => {
				calls++;
				// Together these exceed a single request deadline; individually they do not.
				return calls === 1
					? delayedResponse(
							9 * MINUTE,
							fauxAssistantMessage("", {
								stopReason: "error",
								error: { kind: "overloaded", retryable: true, message: "service unavailable" },
							}),
						)
					: delayedResponse(9 * MINUTE, fauxAssistantMessage("## Goal\nSlow checkpoint"), 7 * MINUTE);
			}),
			retry: { ...retry, baseDelayMs: 1000 },
			onFailure,
		});
		await vi.advanceTimersByTimeAsync(18 * MINUTE + 1000);
		const result = await promise;
		expect(result.summary).toContain("Slow checkpoint");
		expect(onFailure).not.toHaveBeenCalled();
		expect(result.details.requests).toMatchObject([
			{
				attempt: 1,
				stopReason: "error",
				startedAt: start,
				timeToFirstEventMs: 9 * MINUTE,
				durationMs: 9 * MINUTE,
			},
			{
				attempt: 2,
				stopReason: "stop",
				startedAt: start + 9 * MINUTE + 1000,
				timeToFirstEventMs: 7 * MINUTE,
				timeToFirstTextMs: 7 * MINUTE,
				durationMs: 9 * MINUTE,
			},
		]);
		expect(result.details.requests?.[0]).not.toHaveProperty("timeToFirstTextMs");
	});

	it("bounds sequential fallback requests with the overall deadline and reports the failure", async () => {
		vi.useFakeTimers();
		const start = Date.now();
		const prepared = preparation();
		prepared.messagesToSummarize = Array.from({ length: 3 }, (_, index) => ({
			role: "user",
			content: `${index}: ${"source".repeat(500)}`,
			timestamp: index + 1,
		}));
		const reports: CompactionFailureReport[] = [];
		let calls = 0;
		const promise = compactContext(
			prepared,
			{ ...model, contextWindow: 16_384 },
			{
				...options(() => {
					calls++;
					return delayedResponse(
						9 * MINUTE,
						calls === 1
							? fauxAssistantMessage("", {
									stopReason: "error",
									error: { kind: "overloaded", retryable: true, message: "service unavailable" },
								})
							: fauxAssistantMessage(`checkpoint ${calls}`),
					);
				}),
				retry: { ...retry, baseDelayMs: 1000 },
				onFailure: async (report) => {
					reports.push(report);
				},
			},
		);
		const error = "Compaction timed out after 30 minutes (chunked request 4 in progress); original context was kept";
		const assertion = expect(promise).rejects.toThrow(error);
		await vi.advanceTimersByTimeAsync(COMPACTION_TOTAL_TIMEOUT_MS);
		await assertion;
		expect(calls).toBe(4);
		expect(reports).toEqual([
			{
				error,
				phase: "chunked request 4 in progress",
				elapsedMs: COMPACTION_TOTAL_TIMEOUT_MS,
				requestTimeoutMs: COMPACTION_REQUEST_TIMEOUT_MS,
				totalTimeoutMs: COMPACTION_TOTAL_TIMEOUT_MS,
				requests: [
					expect.objectContaining({ attempt: 1, stopReason: "error", startedAt: start, durationMs: 9 * MINUTE }),
					expect.objectContaining({ attempt: 2, stopReason: "stop", durationMs: 9 * MINUTE }),
					expect.objectContaining({ attempt: 3, stopReason: "stop", durationMs: 9 * MINUTE }),
					{
						strategy: "chunked",
						...chunkedLimits,
						attempt: 4,
						provider: model.provider,
						model: model.id,
						startedAt: start + 27 * MINUTE + 1000,
						durationMs: 3 * MINUTE - 1000,
					},
				],
				budget: expect.objectContaining({ contextWindow: 16_384, estimatedContextTokens: expect.any(Number) }),
				strategyReason: "preflight_overflow",
			},
		]);
	});

	it("keeps the compaction error when failure reporting fails", async () => {
		const onFailure = vi.fn(async (_report: CompactionFailureReport) => {
			throw new Error("diagnostic write failed");
		});
		await expect(
			compactContext(preparation(), model, {
				...options(() => streamResponse("", "error", createProviderError("invalid_request", "invalid request"))),
				onFailure,
			}),
		).rejects.toThrow("invalid request");
		expect(onFailure).toHaveBeenCalledTimes(1);
		expect(onFailure.mock.calls[0][0]).toMatchObject({
			error: "Summarization failed: invalid request",
			phase: "after native request 1 finished",
			requests: [{ strategy: "native", attempt: 1, stopReason: "error", durationMs: expect.any(Number) }],
		});
	});

	it("cancels a request and backoff without another attempt", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const stream = vi.fn(() => streamResponse("", "error", createProviderError("overloaded", "service unavailable")));
		const promise = compactContext(preparation(), model, {
			...options(stream, controller.signal),
			retry: { ...retry, baseDelayMs: 10_000 },
		});
		const assertion = expect(promise).rejects.toMatchObject({ name: "AbortError" });
		await vi.advanceTimersByTimeAsync(1);
		controller.abort();
		await assertion;
		expect(stream).toHaveBeenCalledTimes(1);
	});
});

/** The text of a chunked fallback request's single prompt message. */
function chunkPrompt(request: Context): string {
	const content = request.messages[0]?.content;
	return Array.isArray(content) ? content.map((block) => (block.type === "text" ? block.text : "")).join("") : "";
}

/** A stream that emits more visible text than any limit and never finishes, as a provider ignoring maxTokens does. */
function runawayStream(chars: number) {
	const output = createAssistantMessageEventStream();
	output.push({
		type: "text_delta",
		seq: 1,
		contentIndex: 0,
		delta: "x".repeat(chars),
		snapshot: fauxAssistantMessage(""),
		toolState: [],
	});
	return output;
}

/** A tool call whose arguments and terminal message never arrive. */
function toolCallStream() {
	const output = createAssistantMessageEventStream();
	output.push({
		type: "toolcall_start",
		seq: 1,
		contentIndex: 0,
		id: "never-execute",
		name: "bash",
		snapshot: fauxAssistantMessage(""),
		toolState: [],
	});
	return output;
}

describe("bounded checkpoint recovery", () => {
	it.each(["streamed call", "terminal toolUse", "mixed terminal message"])(
		"discards a %s and asks for text alone from the same native source",
		async (failure) => {
			const source: Context = {
				...context,
				providerPrefix: { systemPrompt: "old policy", tools: context.tools!, controls: [] },
				messages: [...context.messages, fauxAssistantMessage("retained work")],
			};
			const caller = new AbortController();
			const calls: Context[] = [];
			let firstSignal: AbortSignal | undefined;
			let cancelledBeforeCorrection: boolean | undefined;
			const result = await compactContext(preparation(), model, {
				...options((_model, request, opts) => {
					calls.push(request);
					if (calls.length > 1) {
						cancelledBeforeCorrection = firstSignal?.aborted;
						return streamResponse("accepted");
					}
					firstSignal = opts?.signal;
					if (failure === "streamed call") return toolCallStream();
					if (failure === "terminal toolUse") return streamResponse("discard", "toolUse");
					const stream = createAssistantMessageEventStream();
					const message = fauxAssistantMessage([{ type: "text", text: "discard" }, fauxToolCall("read", {})]);
					stream.push({ type: "done", seq: 1, reason: "stop", message });
					return stream;
				}, caller.signal),
				context: async () => source,
				sourceMessageCount: source.messages.length,
				retainedMessageCount: 1,
				allowToolCallCorrection: true,
			});
			if (failure === "streamed call") expect(cancelledBeforeCorrection).toBe(true);
			expect(caller.signal.aborted).toBe(false);
			expect(calls).toHaveLength(2);
			expect(calls[0]).toMatchObject({ ...source, messages: [...source.messages, expect.anything()] });
			expect(calls[0].messages.at(-1)?.content).toContain("retained work");
			expect(calls[1]).toStrictEqual({ systemPrompt: SUMMARIZATION_SYSTEM_PROMPT, messages: calls[0].messages });
			expect(result.details.requests).toMatchObject([nativeLimits, nativeLimits]);
			expect(result.summary).toBe("accepted");
		},
	);

	it.each(["history", "turn_prefix"])("regenerates only the rejected %s chunk", async (purpose) => {
		const prepared = preparation();
		prepared.messagesToSummarize = [
			{ role: "user", content: `first ${"a".repeat(3000)}`, timestamp: 1 },
			{ role: "user", content: `second ${"b".repeat(3000)}`, timestamp: 2 },
		];
		prepared.isSplitTurn = true;
		prepared.turnPrefixMessages = [{ role: "user", content: "prefix task", timestamp: 3 }];
		const rejected = purpose === "history" ? 1 : 2;
		const calls: Context[] = [];
		const result = await compactContext(
			prepared,
			{ ...model, contextWindow: 16_384 },
			{
				...options((_model, request) => {
					const index = calls.push(request) - 1;
					return index === rejected ? toolCallStream() : streamResponse(`accepted ${index}`);
				}),
				allowToolCallCorrection: true,
			},
		);
		expect(calls).toHaveLength(4);
		expect(chunkPrompt(calls[0])).toContain("first ");
		expect(chunkPrompt(calls[0])).toContain("Prior constraint");
		expect(chunkPrompt(calls[1])).toContain("second ");
		expect(chunkPrompt(calls[1])).toContain("<previous-summary>\naccepted 0\n</previous-summary>");
		expect(chunkPrompt(calls[3])).toContain("prefix task");
		expect(calls[rejected + 1]).toStrictEqual(calls[rejected]);
		expect(result.details.requests?.map((request) => request.purpose)).toEqual([
			"history",
			"history",
			purpose,
			"turn_prefix",
		]);
		expect(result.summary).toContain(`accepted ${purpose === "history" ? 2 : 1}`);
		expect(result.summary).toContain("accepted 3");
	});

	it.each(["another chunk", "native overflow"])(
		"shares one correction across %s, not across compactions",
		async (path) => {
			const prepared = preparation();
			prepared.isSplitTurn = true;
			prepared.turnPrefixMessages = [{ role: "user", content: "prefix task", timestamp: 2 }];
			const calls: Context[] = [];
			const opts = {
				...options((_model, request) => {
					calls.push(request);
					if (calls.length === 2)
						return path === "another chunk"
							? streamResponse("accepted history")
							: streamResponse("", "error", createProviderError("context_overflow", "input too long"));
					return toolCallStream();
				}),
				estimatedContextTokens: path === "another chunk" ? model.contextWindow : 100,
				allowToolCallCorrection: true,
			};
			for (let i = 0; i < 2; i++) {
				calls.length = 0;
				await expect(compactContext(prepared, model, opts)).rejects.toThrow("tool call");
				expect(calls).toHaveLength(3);
				expect(chunkPrompt(calls[2])).toContain(path === "another chunk" ? "prefix task" : "Original goal");
			}
		},
	);

	it.each(["oversized", "transient"])(
		"keeps the %s limit across tool correction and never restores tools",
		async (last) => {
			const calls: Context[] = [];
			const oversized = () => streamResponse("x".repeat(16_385));
			const transient = () => streamResponse("", "error", createProviderError("overloaded", "service unavailable"));
			const responses = [
				oversized,
				transient,
				toolCallStream,
				transient,
				oversized,
				last === "oversized" ? oversized : transient,
			];
			await expect(
				compactContext(preparation(), model, {
					...options((_model, request) => {
						calls.push(request);
						return responses.shift()!();
					}),
					allowToolCallCorrection: true,
				}),
			).rejects.toThrow("after 6 attempts");
			expect(calls).toHaveLength(6);
			expect(calls[2].tools).toEqual(context.tools);
			expect(calls[2].messages.at(-1)?.content).toContain("6,553 characters");
			expect(calls[3].messages).toEqual(calls[2].messages);
			expect(calls[4]).toEqual(calls[3]);
			expect(calls[5].messages.at(-1)?.content).toContain("4,096 characters");
			for (const call of calls.slice(3)) {
				expect(call.systemPrompt).toBe(SUMMARIZATION_SYSTEM_PROMPT);
				expect(call.tools).toBeUndefined();
			}
		},
	);

	it.each(["request", "overall"])("bounds a held tool correction by the %s deadline", async (deadline) => {
		vi.useFakeTimers();
		const signals: AbortSignal[] = [];
		const attempts = deadline === "request" ? 2 : 4;
		const promise = compactContext(preparation(), model, {
			...options((_model, _context, opts) => {
				signals.push(opts!.signal!);
				if (signals.length === attempts) return createAssistantMessageEventStream();
				return delayedResponse(
					9 * MINUTE,
					fauxAssistantMessage("partial", {
						stopReason: signals.length === attempts - 1 ? "toolUse" : "length",
					}),
				);
			}),
			allowToolCallCorrection: true,
		});
		const assertion = expect(promise).rejects.toThrow(
			deadline === "request"
				? "native request 2 timed out after 10 minutes"
				: "timed out after 30 minutes (native request 4 in progress)",
		);
		const limit = deadline === "request" ? 9 * MINUTE + COMPACTION_REQUEST_TIMEOUT_MS : COMPACTION_TOTAL_TIMEOUT_MS;
		await Promise.all([assertion, vi.advanceTimersByTimeAsync(limit)]);
		expect(signals).toHaveLength(attempts);
		expect(signals.at(-1)?.aborted).toBe(true);
	});

	it("does not start a correction if the caller cancels as the rejected stream stops", async () => {
		const controller = new AbortController();
		const stream = vi.fn((_model, _context, opts) => {
			opts.signal.addEventListener("abort", () => controller.abort());
			return toolCallStream();
		});
		await expect(
			compactContext(preparation(), model, {
				...options(stream, controller.signal),
				allowToolCallCorrection: true,
			}),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(stream).toHaveBeenCalledTimes(1);
	});

	it("recovers the incident: a fourth chunk that overruns its limit is regenerated alone", async () => {
		// openai-codex/gpt-6-astra: a 272k window ~265k tokens full, which the native request cannot fit.
		const astra = { ...model, contextWindow: 272_000, maxTokens: 128_000 };
		const prepared = preparation();
		prepared.messagesToSummarize = Array.from({ length: 4 }, (_, index) => ({
			role: "user",
			content: `chunk-${index} ${"source ".repeat(8_500)}`,
			timestamp: index + 1,
		}));
		const calls: Context[] = [];
		const reports: CompactionFailureReport[] = [];
		const result = await compactContext(prepared, astra, {
			...options((_model, request) => {
				calls.push(request);
				if (calls.length === 4) return runawayStream(16_385);
				return streamResponse(calls.length === 5 ? "Checkpoint 4 corrected" : `Checkpoint ${calls.length}`);
			}),
			estimatedContextTokens: 265_095,
			onFailure: async (report) => {
				reports.push(report);
			},
		});
		expect(reports).toEqual([]);
		expect(calls).toHaveLength(5);
		const prompts = calls.map(chunkPrompt);
		// Chunks one to three were each summarized once; the correction reuses chunk four and checkpoint three.
		for (const index of [0, 1, 2])
			expect(prompts.filter((prompt) => prompt.includes(`chunk-${index} `))).toHaveLength(1);
		expect(prompts.filter((prompt) => prompt.includes("chunk-3 "))).toHaveLength(2);
		const source = (prompt: string) => prompt.slice(0, prompt.indexOf("</previous-summary>"));
		expect(source(prompts[4])).toBe(source(prompts[3]));
		expect(prompts[4]).toContain("<previous-summary>\nCheckpoint 3\n</previous-summary>");
		expect(prompts[4]).toContain("A previous attempt reached 16,385 characters and was rejected");
		const requests = result.details.requests ?? [];
		expect(requests.map(({ strategy, purpose, rejected }) => ({ strategy, purpose, rejected }))).toEqual([
			{ strategy: "chunked", purpose: "history", rejected: undefined },
			{ strategy: "chunked", purpose: "history", rejected: undefined },
			{ strategy: "chunked", purpose: "history", rejected: undefined },
			{ strategy: "chunked", purpose: "history", rejected: "oversized" },
			{ strategy: "chunked", purpose: "history", rejected: undefined },
		]);
		expect(requests[3]).toMatchObject({ maxChars: 16_384, targetChars: 7372, textChars: 16_385 });
		expect(requests[4]).toMatchObject({ maxChars: 16_384, targetChars: 4915 });
		expect(result.summary.startsWith("Checkpoint 4 corrected")).toBe(true);
		expect(result.summary).not.toContain("xxxx");
	});

	it("keeps fallback checkpoints within their limits when the model overshoots its target 1.7 times", async () => {
		// Measured openai-codex/gpt-6-astra fallback checkpoints ran 1.32 to 1.67 times their target.
		const astra = { ...model, contextWindow: 272_000, maxTokens: 128_000 };
		const prepared = preparation();
		prepared.messagesToSummarize = Array.from({ length: 4 }, (_, index) => ({
			role: "user",
			content: `chunk-${index} ${"source ".repeat(8_500)}`,
			timestamp: index + 1,
		}));
		const result = await compactContext(prepared, astra, {
			...options((_model, request) => {
				const target = /aim for at most ([\d,]+) characters/.exec(chunkPrompt(request))?.[1];
				if (target === undefined) throw new Error("fallback prompt has no length target");
				return streamResponse("x".repeat(Math.ceil(Number(target.replaceAll(",", "")) * 1.67)));
			}),
			estimatedContextTokens: 265_095,
		});
		const requests = result.details.requests ?? [];
		expect(requests.map(({ strategy, rejected }) => ({ strategy, rejected }))).toEqual(
			Array.from({ length: 4 }, () => ({ strategy: "chunked", rejected: undefined })),
		);
		for (const request of requests) expect(request.textChars).toBeLessThan(request.maxChars);
	});

	it("recovers a terminal-only overrun natively, keeping the conversation prefix identical", async () => {
		const calls: Context[] = [];
		const result = await compactContext(
			preparation(),
			model,
			options((_model, request) => {
				calls.push(request);
				return streamResponse(calls.length === 1 ? "x".repeat(20_000) : "## Goal\nShort checkpoint");
			}),
		);
		expect(calls).toHaveLength(2);
		expect(calls[1].messages.slice(0, -1)).toEqual(calls[0].messages.slice(0, -1));
		expect(calls[1].systemPrompt).toBe(calls[0].systemPrompt);
		expect(calls[1].tools).toEqual(calls[0].tools);
		expect(calls[0].messages.at(-1)?.content).not.toContain("A previous attempt");
		expect(calls[1].messages.at(-1)?.content).toContain("A previous attempt reached 20,000 characters");
		expect(result.summary.startsWith("## Goal\nShort checkpoint")).toBe(true);
		expect(result.details.requests).toMatchObject([
			{ ...nativeLimits, textChars: 20_000, rejected: "oversized" },
			{ ...nativeLimits, targetChars: 6553, textChars: "## Goal\nShort checkpoint".length },
		]);
		expect(result.details.requests?.[1]).not.toHaveProperty("rejected");
	});

	it("fails with the original context kept once corrections run out", async () => {
		const reports: CompactionFailureReport[] = [];
		const stream = vi.fn(() => streamResponse("x".repeat(16_385)));
		await expect(
			compactContext(preparation(), model, {
				...options(stream),
				onFailure: async (report) => {
					reports.push(report);
				},
			}),
		).rejects.toThrow(
			"Compaction checkpoint exceeded the 16,384-character limit after 3 attempts; original context was kept",
		);
		expect(stream).toHaveBeenCalledTimes(3);
		expect(reports).toHaveLength(1);
		expect(reports[0].strategyReason).toBe("native");
		expect(reports[0].requests.map(({ targetChars, rejected }) => ({ targetChars, rejected }))).toEqual([
			{ targetChars: 9830, rejected: "oversized" },
			{ targetChars: 6553, rejected: "oversized" },
			{ targetChars: 4096, rejected: "oversized" },
		]);
		expect(JSON.stringify(reports[0])).not.toContain("xxxx");
	});

	it("issues no further requests when cancelled during a correction", async () => {
		const controller = new AbortController();
		let calls = 0;
		const promise = compactContext(preparation(), model, {
			...options(() => {
				calls++;
				if (calls === 1) return streamResponse("x".repeat(16_385));
				controller.abort();
				return createAssistantMessageEventStream();
			}, controller.signal),
		});
		await expect(promise).rejects.toMatchObject({ name: "AbortError", message: "Compaction cancelled" });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(calls).toBe(2);
	});
});
