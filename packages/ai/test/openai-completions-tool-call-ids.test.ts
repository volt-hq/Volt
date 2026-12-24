import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { streamSimpleOpenAICompletions } from "../src/providers/openai-completions.ts";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions, ToolCall } from "../src/types.ts";

interface SentCall {
	index?: number;
	id?: string;
	function: { name: string; arguments: string };
}

/** What the server streams for one request: its calls, and the reasoning details after them. */
interface Reply {
	calls: SentCall[];
	details?: object[];
}

interface RequestMessage {
	role: string;
	content?: unknown;
	tool_calls?: { id: string; function: { arguments: string } }[];
	tool_call_id?: string;
	reasoning_details?: { id: string; data: string }[];
}

const servers: http.Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.close();
		await once(server, "close");
	}
});

/** An OpenAI-compatible server that streams `replies` in order, and records the messages of each request. */
async function serve(replies: Reply[]): Promise<{ model: Model<"openai-completions">; requests: RequestMessage[][] }> {
	const requests: RequestMessage[][] = [];
	const server = http.createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk.toString();
		requests.push((JSON.parse(body) as { messages: RequestMessage[] }).messages);
		const reply = replies.shift();
		res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
		const send = (delta: object, finishReason: string | null = null) =>
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 0,
					model: "local-model",
					choices: [{ index: 0, delta, finish_reason: finishReason }],
				})}\n\n`,
			);
		for (const call of reply?.calls ?? []) send({ tool_calls: [call] });
		if (reply?.details) send({ reasoning_details: reply.details });
		if (!reply) send({ content: "finished" });
		send({}, reply ? "tool_calls" : "stop");
		res.end("data: [DONE]\n\n");
	});
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return {
		requests,
		model: {
			id: "local-model",
			name: "Local Model",
			api: "openai-completions",
			provider: "local",
			baseUrl: `http://127.0.0.1:${port}`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		},
	};
}

/** The call at `index` that echoes `text`, in the chunks servers send it in: its name, then its arguments. */
function call(index: number, text: string, id?: string): SentCall[] {
	return [
		{ index, ...(id === undefined ? {} : { id }), function: { name: "echo", arguments: "" } },
		{ index, function: { name: "", arguments: JSON.stringify({ text }) } },
	];
}

function callsOf(message: AssistantMessage): ToolCall[] {
	return message.content.filter((block) => block.type === "toolCall");
}

/** Answer every call of `model` with the text it echoes, until a response holds none: the responses. */
async function converse(
	model: Model<"openai-completions">,
	options: SimpleStreamOptions = {},
): Promise<AssistantMessage[]> {
	const messages: Message[] = [{ role: "user", content: "go", timestamp: 1 }];
	const context: Context = { messages };
	const responses: AssistantMessage[] = [];
	while (true) {
		const response = await streamSimpleOpenAICompletions(model, context, { apiKey: "test", ...options }).result();
		responses.push(response);
		messages.push(response);
		const calls = callsOf(response);
		if (calls.length === 0) return responses;
		for (const { id, name, arguments: args } of calls) {
			messages.push({
				role: "toolResult",
				toolCallId: id,
				toolName: name,
				content: [{ type: "text", text: `echo ${args.text}` }],
				isError: false,
				timestamp: 1,
			});
		}
	}
}

/** The calls of a request by the text they echo, each with the contents of the tool messages that carry its id. */
function resultsByCall(request: RequestMessage[] | undefined): Record<string, unknown[]> {
	const messages = request ?? [];
	return Object.fromEntries(
		messages
			.flatMap((message) => message.tool_calls ?? [])
			.map((sent) => [
				(JSON.parse(sent.function.arguments) as { text: string }).text,
				messages.filter((message) => message.tool_call_id === sent.id).map((message) => message.content),
			]),
	);
}

describe("openai-completions tool call ids", () => {
	it("gives the calls of a server that sends no ids distinct ones, and sends each its result", async () => {
		const { model, requests } = await serve([
			{ calls: call(0, "a1") },
			{ calls: [...call(0, "b1"), ...call(1, "b2")] },
		]);

		const responses = await converse(model);

		expect(responses.map((response) => response.stopReason)).toEqual(["toolUse", "toolUse", "stop"]);
		expect(requests).toHaveLength(3);
		expect(resultsByCall(requests[2])).toEqual({ a1: ["echo a1"], b1: ["echo b1"], b2: ["echo b2"] });
		const ids = requests[2]!.flatMap((message) => message.tool_calls ?? []).map((sent) => sent.id);
		expect(ids).toEqual(responses.flatMap(callsOf).map((toolCall) => toolCall.id));
		for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{1,40}$/);
	});

	it.each([
		{ chunks: "its first chunk", calls: [...call(0, "a1", "call_x"), ...call(1, "a2", "call_x")] },
		{
			chunks: "every chunk",
			calls: [...call(0, "a1", "call_x"), ...call(1, "a2", "call_x")].map((chunk) => ({ ...chunk, id: "call_x" })),
		},
	])("keeps two calls apart when the server sends one id for both in $chunks", async ({ calls }) => {
		const { model, requests } = await serve([{ calls }]);

		const [response] = await converse(model);

		expect(callsOf(response!)).toMatchObject([
			{ name: "echo", arguments: { text: "a1" } },
			{ name: "echo", arguments: { text: "a2" } },
		]);
		expect(callsOf(response!)[0]?.id).toBe("call_x");
		expect(resultsByCall(requests[1])).toEqual({ a1: ["echo a1"], a2: ["echo a2"] });
	});

	it("gives a call whose id is among usedToolCallIds a fresh one", async () => {
		const { model } = await serve([{ calls: [...call(0, "a1", "call_0"), ...call(1, "a2", "call_1")] }]);

		const [response] = await converse(model, { usedToolCallIds: () => ["call_0"] });

		const [first, second] = callsOf(response!).map((toolCall) => toolCall.id);
		expect(first).not.toBe("call_0");
		expect(second).toBe("call_1");
	});

	it("ties encrypted reasoning to its own call when the server repeats the call's id", async () => {
		const detail = (data: string) => ({ type: "reasoning.encrypted", id: "call_0", format: "test-v1", data });
		const { model, requests } = await serve([
			{ calls: call(0, "a1", "call_0"), details: [detail("first")] },
			{ calls: call(0, "b1", "call_0"), details: [detail("second")] },
		]);

		await converse(model);

		const [first, second] = requests[2]!.filter((message) => message.role === "assistant");
		expect(first?.tool_calls?.[0]?.id).toBe("call_0");
		expect(second?.tool_calls?.[0]?.id).not.toBe("call_0");
		// A call that kept its id is replayed with the text the server sent, so a cached prefix still matches.
		expect(JSON.stringify(first?.reasoning_details)).toBe(JSON.stringify([detail("first")]));
		expect(second?.reasoning_details).toEqual([{ ...detail("second"), id: second?.tool_calls?.[0]?.id }]);
	});
});
