import type Anthropic from "@anthropic-ai/sdk";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import { streamAnthropic } from "../src/providers/anthropic.ts";
import type { Context } from "../src/types.ts";

function createSseResponse(events: Array<{ event: string; data: string }>): Response {
	const body = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n`).join("\n");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

const minimalAnthropicEvents = [
	{
		event: "message_start",
		data: JSON.stringify({
			type: "message_start",
			message: {
				id: "msg_test",
				usage: {
					input_tokens: 12,
					output_tokens: 0,
					cache_read_input_tokens: 0,
					cache_creation_input_tokens: 0,
				},
			},
		}),
	},
	{
		event: "content_block_start",
		data: JSON.stringify({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
	},
	{
		event: "content_block_delta",
		data: JSON.stringify({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: "Hello" },
		}),
	},
	{
		event: "content_block_stop",
		data: JSON.stringify({ type: "content_block_stop", index: 0 }),
	},
	{
		event: "message_delta",
		data: JSON.stringify({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: {
				input_tokens: 12,
				output_tokens: 5,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		}),
	},
	{
		event: "message_stop",
		data: JSON.stringify({ type: "message_stop" }),
	},
];

function createFakeAnthropicClient(response: Response): Anthropic {
	return {
		messages: {
			create: () => ({
				asResponse: async () => response,
			}),
		},
	} as unknown as Anthropic;
}

describe("Anthropic raw SSE parsing", () => {
	it.each([
		{ input: {}, parts: ['{"text":"unfinished'], blockStop: true, stopReason: "tool_use", expected: "error" },
		{ input: {}, parts: ['{"text":"done"}'], blockStop: false, stopReason: "tool_use", expected: "error" },
		{ input: {}, parts: ['{"text":"done"}'], blockStop: true, stopReason: "max_tokens", expected: "error" },
		{ input: null, parts: [], blockStop: true, stopReason: "tool_use", expected: "error" },
		{ input: {}, parts: [], blockStop: true, stopReason: "tool_use", expected: "toolUse" },
		{ input: {}, parts: ['{"text":', '"done"}'], blockStop: true, stopReason: "tool_use", expected: "toolUse" },
	])("requires complete strict arguments: %j", async ({ input, parts, blockStop, stopReason, expected }) => {
		const events = [
			JSON.parse(minimalAnthropicEvents[0].data),
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "tool_use", id: "call-1", name: "edit", input },
			},
			...parts.map((partial_json) => ({
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json },
			})),
			...(blockStop ? [{ type: "content_block_stop", index: 0 }] : []),
			{ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		];
		const result = await streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{
				messages: [{ role: "user", content: "edit", timestamp: 0 }],
			},
			{
				client: createFakeAnthropicClient(
					createSseResponse(events.map((event) => ({ event: event.type, data: JSON.stringify(event) }))),
				),
			},
		).result();
		expect(result.stopReason).toBe(expected);
		if (expected === "error") {
			expect(result.diagnostics).toContainEqual(expect.objectContaining({ type: "invalid_tool_arguments" }));
		} else {
			expect(result.content[0]).toMatchObject({ arguments: parts.length > 0 ? { text: "done" } : {} });
		}
	});

	it("never emits a local tool call for server-side web search arguments", async () => {
		const events = [
			{
				type: "content_block_start",
				index: 0,
				content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} },
			},
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "input_json_delta", partial_json: '{"query":"Volt"}' },
			},
			{ type: "content_block_stop", index: 0 },
			{
				type: "content_block_start",
				index: 1,
				content_block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] },
			},
			{ type: "content_block_stop", index: 1 },
			{
				type: "content_block_start",
				index: 2,
				content_block: { type: "tool_use", id: "toolu_2", name: "read", input: {} },
			},
			{
				type: "content_block_delta",
				index: 2,
				delta: { type: "input_json_delta", partial_json: '{"path":"README.md"}' },
			},
			{ type: "content_block_stop", index: 2 },
			{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
			{ type: "message_stop" },
		];
		const stream = streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{ messages: [] },
			{
				client: createFakeAnthropicClient(
					createSseResponse([
						minimalAnthropicEvents[0],
						...events.map((event) => ({ event: event.type, data: JSON.stringify(event) })),
					]),
				),
			},
		);
		const calls = [];
		for await (const event of stream) {
			if (event.type === "toolcall_start") calls.push(event.name);
		}
		expect(calls).toEqual(["read"]);
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toEqual([
			{ type: "toolCall", id: "toolu_2", name: "read", arguments: { path: "README.md" } },
		]);
	});

	it("rejects malformed SSE JSON instead of repairing authoritative tool input", async () => {
		const model = getModel("anthropic", "claude-haiku-4-5");
		const context: Context = {
			messages: [{ role: "user", content: "Use the edit tool.", timestamp: Date.now() }],
			tools: [
				{
					name: "edit",
					description: "Edit a file.",
					parameters: Type.Object({
						path: Type.String(),
						text: Type.String(),
					}),
				},
			],
		};

		const malformedToolJsonDelta = String.raw`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"A\H\",\"text\":\"col1	col2\"}"}}`;

		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_test",
						usage: {
							input_tokens: 12,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "content_block_start",
				data: JSON.stringify({
					type: "content_block_start",
					index: 0,
					content_block: {
						type: "tool_use",
						id: "toolu_test",
						name: "edit",
						input: {},
					},
				}),
			},
			{ event: "content_block_delta", data: malformedToolJsonDelta },
			{
				event: "content_block_stop",
				data: JSON.stringify({ type: "content_block_stop", index: 0 }),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: { stop_reason: "tool_use" },
					usage: {
						input_tokens: 12,
						output_tokens: 5,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.error).toMatchObject({ kind: "invalid_tool_call", retryable: false });
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ type: "invalid_tool_arguments" }));
	});

	it("classifies malformed native tool input before the tool starts without exposing the payload", async () => {
		const response = createSseResponse([
			minimalAnthropicEvents[0],
			{
				event: "content_block_start",
				data: String.raw`{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call-1","name":"edit","input":{"text":"sensitive timeout \q"}}}`,
			},
		]);
		const result = await streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{
				messages: [{ role: "user", content: "edit", timestamp: 0 }],
			},
			{ client: createFakeAnthropicClient(response) },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.error?.message).not.toContain("sensitive");
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ type: "invalid_tool_arguments" }));
	});

	it.each([
		{
			event: "content_block_start",
			data: '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"call","name":"edit","input":{"text":"sensitive timeout"',
		},
		{
			event: "content_block_delta",
			data: '{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"sensitive timeout',
		},
		{ event: "content_block_start", data: '{"type":"content_block_start","input":{"text":"sensitive timeout"}}' },
	])("classifies unparseable potentially tool-bearing $event events before a block exists", async (event) => {
		const response = createSseResponse([minimalAnthropicEvents[0], event]);
		const result = await streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{ messages: [] },
			{ client: createFakeAnthropicClient(response) },
		).result();
		expect(result.stopReason).toBe("error");
		expect(result.content).toEqual([]);
		expect(JSON.stringify(result)).not.toContain("sensitive");
		expect(result.diagnostics).toContainEqual(expect.objectContaining({ type: "invalid_tool_arguments" }));
	});

	it("preserves refusal stop details from message_delta", async () => {
		const model = getModel("anthropic", "claude-fable-5");
		const context: Context = {
			messages: [{ role: "user", content: "blocked request", timestamp: Date.now() }],
		};
		const explanation =
			"This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy. To learn more, provide feedback, or request an exemption based on how you use Claude, visit our help center: https://support.claude.com/en/articles/14604842-real-time-cyber-safeguards-on-claude.";
		const response = createSseResponse([
			{
				event: "message_start",
				data: JSON.stringify({
					type: "message_start",
					message: {
						id: "msg_01XFUDYJgAACzvnptvVoYEL",
						usage: {
							input_tokens: 412,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					},
				}),
			},
			{
				event: "message_delta",
				data: JSON.stringify({
					type: "message_delta",
					delta: {
						stop_reason: "refusal",
						stop_details: {
							type: "refusal",
							category: "cyber",
							explanation,
						},
					},
					usage: {
						input_tokens: 412,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				}),
			},
			{
				event: "message_stop",
				data: JSON.stringify({ type: "message_stop" }),
			},
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("error");
		expect(result.error).toEqual({
			kind: "refusal",
			retryable: false,
			providerCode: "refusal",
			message: explanation,
		});
	});

	it("ignores unknown SSE events after message_stop", async () => {
		const model = getModel("anthropic", "claude-haiku-4-5");
		const context: Context = {
			messages: [{ role: "user", content: "Say hello.", timestamp: Date.now() }],
		};
		const response = createSseResponse([
			...minimalAnthropicEvents,
			{ event: "done", data: "[DONE]" },
			{ event: "proxy.stats", data: "not json" },
		]);

		const stream = streamAnthropic(model, context, {
			client: createFakeAnthropicClient(response),
		});
		const result = await stream.result();

		expect(result.stopReason).toBe("stop");
		expect(result.error?.message).toBeUndefined();
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});
	it.each([
		["overloaded_error", "overloaded", true],
		["rate_limit_error", "rate_limit", true],
		["invalid_request_error", "invalid_request", false],
	] as const)("classifies a mid-stream %s error event", async (type, kind, retryable) => {
		const data = JSON.stringify({ type: "error", error: { type, message: "upstream says no" } });
		const response = createSseResponse([minimalAnthropicEvents[0], { event: "error", data }]);
		const result = await streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ client: createFakeAnthropicClient(response) },
		).result();
		expect(result).toMatchObject({
			stopReason: "error",
			error: { kind, retryable, providerCode: type, message: data },
		});
	});

	it("classifies a stream that ends before message_stop as a retryable network failure", async () => {
		const response = createSseResponse(minimalAnthropicEvents.slice(0, 3));
		const result = await streamAnthropic(
			getModel("anthropic", "claude-haiku-4-5"),
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{ client: createFakeAnthropicClient(response) },
		).result();
		expect(result.error).toEqual({
			kind: "network",
			retryable: true,
			message: "Anthropic stream ended before message_stop",
		});
	});
});
