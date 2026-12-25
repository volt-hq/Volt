import { afterEach, describe, expect, it, vi } from "vitest";
import { streamOpenAICodexResponses } from "../src/providers/openai-codex-responses.ts";
import type { AssistantMessageEvent, Context, Model, ProviderError } from "../src/types.ts";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-codex-test",
	name: "Codex Test",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_000,
	maxTokens: 4_000,
};

const context: Context = {
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
};

function mockToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
		"utf8",
	).toString("base64");
	return `aaa.${payload}.bbb`;
}

function createSseResponse(events: ReadonlyArray<Record<string, unknown>>): Response {
	const body = `${events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function runCodexStream(events: ReadonlyArray<Record<string, unknown>>) {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => createSseResponse(events)),
	);
	const stream = streamOpenAICodexResponses(model, context, {
		apiKey: mockToken(),
		transport: "sse",
	});
	const received: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		received.push(event);
	}
	return { events: received, message: await stream.result() };
}

function textEvents(text: string): Array<Record<string, unknown>> {
	return [
		{
			type: "response.output_item.added",
			item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: text },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text }],
			},
		},
	];
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("Codex SSE terminal normalization", () => {
	it.each([undefined, "incomplete", "completed"])(
		"rejects response.incomplete with status %j after a completed tool block",
		async (status) => {
			const item = {
				type: "function_call",
				id: "fc_1",
				call_id: "call-1",
				name: "edit",
				arguments: '{"text":"done"}',
			};
			const { events, message } = await runCodexStream([
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, arguments: "", status: "in_progress" },
				},
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments },
				{ type: "response.output_item.done", output_index: 0, item: { ...item, status: "completed" } },
				{ type: "response.incomplete", response: { status } },
			]);
			expect(events.at(-1)?.type).toBe("error");
			expect(message.stopReason).toBe("error");
			expect(message.diagnostics).toContainEqual(
				expect.objectContaining({
					type: "invalid_tool_arguments",
					details: { code: "length_limit", contentIndex: 0 },
				}),
			);
		},
	);

	it("turns clean SSE exhaustion without a response terminal into a protocol error", async () => {
		const { events, message } = await runCodexStream(textEvents("partial"));

		expect(events.at(-1)?.type).toBe("error");
		expect(message.stopReason).toBe("error");
		expect(message.error?.message).toBe("Codex stream ended before response.completed");
		expect(message.content).toContainEqual(expect.objectContaining({ type: "text", text: "partial" }));
	});

	it("still accepts an explicit completed response", async () => {
		const { events, message } = await runCodexStream([
			...textEvents("complete"),
			{
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: {
						input_tokens: 2,
						output_tokens: 1,
						total_tokens: 3,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		]);

		expect(events.at(-1)?.type).toBe("done");
		expect(message).toMatchObject({ stopReason: "stop", responseId: "resp_1" });
	});

	it("preserves explicit response.failed errors", async () => {
		const { events, message } = await runCodexStream([
			{
				type: "response.failed",
				response: { error: { code: "server_error", message: "provider failed" } },
			},
		]);

		expect(events.at(-1)?.type).toBe("error");
		expect(message.error?.message).toBe("provider failed");
	});

	it.each<{ name: string; event: Record<string, unknown>; error: ProviderError }>([
		{
			name: "a code and a message at the top",
			event: { type: "error", code: "bad_request", message: "invalid request" },
			error: {
				kind: "unknown",
				retryable: false,
				providerCode: "bad_request",
				message: "Codex error: invalid request",
			},
		},
		{
			name: "a usage limit at the top",
			event: { type: "error", code: "usage_limit_reached", message: "The usage limit has been reached" },
			error: {
				kind: "quota",
				retryable: false,
				providerCode: "usage_limit_reached",
				message: "Codex error: The usage limit has been reached",
			},
		},
		{
			name: "only a code at the top",
			event: { type: "error", code: "bad_request" },
			error: {
				kind: "unknown",
				retryable: false,
				providerCode: "bad_request",
				message: "Codex error: bad_request",
			},
		},
		{
			name: "neither a code nor a message",
			event: { type: "error", status_code: 500 },
			error: { kind: "unknown", retryable: false, message: 'Codex error: {"type":"error","status_code":500}' },
		},
		{
			name: "a type and a message inside error",
			event: { type: "error", error: { type: "server_error", message: "provider failed" }, status_code: 500 },
			error: { kind: "server", retryable: true, providerCode: "server_error", message: "provider failed" },
		},
		{
			name: "a code beside the type inside error",
			event: {
				type: "error",
				error: { type: "invalid_request_error", code: "context_length_exceeded", message: "input refused" },
			},
			error: {
				kind: "context_overflow",
				retryable: false,
				providerCode: "context_length_exceeded",
				message: "input refused",
			},
		},
		{
			name: "an unlisted type inside error, with status 429",
			event: { type: "error", error: { type: "account_paused", message: "account paused" }, status_code: 429 },
			error: { kind: "unknown", retryable: false, providerCode: "account_paused", message: "account paused" },
		},
		{
			name: "only a type inside error",
			event: { type: "error", error: { type: "server_error" } },
			error: {
				kind: "server",
				retryable: true,
				providerCode: "server_error",
				message: "Codex error: server_error",
			},
		},
	])("reads an error event with $name", async ({ event, error }) => {
		const { events, message } = await runCodexStream([event]);

		expect(events.at(-1)?.type).toBe("error");
		expect(message.error).toEqual(error);
	});
});
