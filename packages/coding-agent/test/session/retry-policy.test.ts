import type { AssistantMessage, AssistantMessageDiagnostic, ProviderErrorKind } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import {
	hasLocalStreamFailure,
	isRejectedToolCallResponse,
	isRetryableError,
	type RetrySettings,
	retryDelayMs,
} from "../../src/core/session/retry-policy.ts";

const SETTINGS: RetrySettings = { enabled: true, maxRetries: 3, baseDelayMs: 100 };
const USAGE = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function failure(
	options: { retryable?: boolean; kind?: ProviderErrorKind; diagnostics?: AssistantMessageDiagnostic[] } = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: 1 } }],
		api: "test-api",
		provider: "test",
		model: "model",
		usage: USAGE,
		stopReason: "error",
		error: { kind: options.kind ?? "server", retryable: options.retryable ?? true, message: "failed" },
		...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
		timestamp: 1,
	};
}

const REJECTED: AssistantMessageDiagnostic = {
	type: "invalid_tool_arguments",
	timestamp: 1,
	details: { contentIndex: 0 },
};
const QUEUE_LIMIT: AssistantMessageDiagnostic = { type: "assistant_stream_queue_limit", timestamp: 1 };
const WHITESPACE: AssistantMessageDiagnostic = {
	type: "tool_argument_generation_limit",
	timestamp: 1,
	details: { limit: "maxStructuralWhitespaceBytes", limitValue: 2048 },
};

function success(): AssistantMessage {
	return { ...failure(), content: [{ type: "text", text: "done" }], stopReason: "stop", error: undefined };
}

describe("retry policy", () => {
	it("retries retryable provider failures and rejected tool calls, never queue failures", () => {
		expect(isRetryableError(failure())).toBe(true);
		expect(isRetryableError(failure({ retryable: false }))).toBe(false);
		expect(isRetryableError(failure({ retryable: false, diagnostics: [REJECTED] }))).toBe(true);
		expect(isRetryableError(failure({ diagnostics: [QUEUE_LIMIT] }))).toBe(false);
		expect(isRetryableError(failure({ retryable: false, diagnostics: [REJECTED, QUEUE_LIMIT] }))).toBe(false);
		expect(isRetryableError(success())).toBe(false);
		expect(hasLocalStreamFailure([QUEUE_LIMIT])).toBe(true);
		expect(hasLocalStreamFailure(undefined)).toBe(false);
		expect(isRejectedToolCallResponse([REJECTED])).toBe(true);
		expect(isRejectedToolCallResponse([REJECTED, QUEUE_LIMIT])).toBe(false);
	});

	it("allows corrective feedback only for a typed structural whitespace limit within the retry budget", () => {
		const stalled = failure({ retryable: false, kind: "stream_limit", diagnostics: [WHITESPACE] });
		expect(retryDelayMs(stalled, 1, SETTINGS)).toBe(0);
		expect(retryDelayMs(stalled, 4, SETTINGS)).toBeUndefined();
		expect(retryDelayMs(stalled, 1, { ...SETTINGS, enabled: false })).toBeUndefined();
		expect(retryDelayMs({ ...stalled, stopReason: "aborted" }, 1, SETTINGS)).toBeUndefined();
		expect(retryDelayMs(failure({ diagnostics: [WHITESPACE] }), 1, SETTINGS)).toBeUndefined();
		expect(retryDelayMs(failure({ kind: "stream_limit", diagnostics: [REJECTED] }), 1, SETTINGS)).toBeUndefined();
		const mixed = { ...stalled, diagnostics: [REJECTED, WHITESPACE] };
		expect(isRejectedToolCallResponse(mixed.diagnostics)).toBe(false);
		expect(retryDelayMs(mixed, 2, SETTINGS)).toBe(0);
	});

	it.each([
		QUEUE_LIMIT,
		{ type: "assistant_stream_processing_error", timestamp: 1 },
		{ type: "runtime_abort", timestamp: 1 },
		{ type: "runtime_final_response", timestamp: 1 },
		{ ...WHITESPACE, details: { limit: "maxBytes" } },
		{ ...WHITESPACE, details: { code: "invalid_configuration" } },
	])("suppresses stall recovery alongside $type", (veto) => {
		const mixed = failure({ kind: "stream_limit", diagnostics: [WHITESPACE, veto] });
		expect(retryDelayMs(mixed, 1, SETTINGS)).toBeUndefined();
	});

	it("backs off exponentially up to the retry limit and retries rejected tool calls and empty replies at once", () => {
		expect([1, 2, 3, 4].map((attempt) => retryDelayMs(failure(), attempt, SETTINGS))).toEqual([
			100,
			200,
			400,
			undefined,
		]);
		expect(retryDelayMs(failure({ retryable: false, diagnostics: [REJECTED] }), 2, SETTINGS)).toBe(0);
		const emptyReply = failure();
		emptyReply.error = { kind: "server", retryable: true, providerCode: "empty_response", message: "empty" };
		expect([1, 3, 4].map((attempt) => retryDelayMs(emptyReply, attempt, SETTINGS))).toEqual([0, 0, undefined]);
		expect(retryDelayMs(failure(), 1, { ...SETTINGS, enabled: false })).toBeUndefined();
		expect(retryDelayMs(failure({ retryable: false }), 1, SETTINGS)).toBeUndefined();
	});
});
