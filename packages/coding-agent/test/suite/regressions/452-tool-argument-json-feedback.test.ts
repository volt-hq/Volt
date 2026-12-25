import type { AgentTool } from "@hansjm10/volt-agent-core";
import { fauxAssistantMessage, getModel } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AnthropicOptions, streamAnthropic } from "../../../../ai/src/providers/anthropic.ts";
import { createHarness, type Harness } from "../harness.ts";

type AnthropicClient = NonNullable<AnthropicOptions["client"]>;
type AnthropicRequest = Parameters<AnthropicClient["messages"]["create"]>[0];

const model = getModel("anthropic", "claude-haiku-4-5");

function sse(events: object[]): Response {
	return new Response(
		events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
	);
}

/**
 * Stream one complete tool call per argument text, whose raw `partial_json` fragments concatenate to it.
 * The calls are named `toolu_452`, `toolu_453`, and so on.
 */
function toolUseResponse(...argumentsTexts: string[]): Response {
	return sse([
		{ type: "message_start", message: { id: "msg_tool", usage: { input_tokens: 1, output_tokens: 0 } } },
		...argumentsTexts.flatMap((argumentsText, index) => [
			{
				type: "content_block_start",
				index,
				content_block: { type: "tool_use", id: `toolu_${452 + index}`, name: "edit", input: {} },
			},
			...(argumentsText.match(/[\s\S]{1,5}/g) ?? []).map((partial_json) => ({
				type: "content_block_delta",
				index,
				delta: { type: "input_json_delta", partial_json },
			})),
			{ type: "content_block_stop", index },
		]),
		{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function textResponse(text: string): Response {
	return sse([
		{ type: "message_start", message: { id: "msg_text", usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

function messageTexts(request: AnthropicRequest): string[] {
	return request.messages.map((message) =>
		typeof message.content === "string"
			? message.content
			: message.content.map((block) => (block.type === "text" ? block.text : `[${block.type}]`)).join("\n"),
	);
}

const TAB_FEEDBACK =
	"Your previous response was discarded and none of its tool calls were executed. " +
	"The arguments for the `edit` tool call contained an unescaped tab (U+0009) inside a JSON string; encode it as \\t.";

describe("issue #452 tool argument JSON feedback", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	});

	async function setup(responses: Response[]) {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "applied" }], details: {} }));
		const tool: AgentTool = {
			name: "edit",
			label: "Edit",
			description: "Test edit boundary",
			parameters: Type.Object({ text: Type.String() }),
			execute,
		};
		const harness = await createHarness({
			tools: [tool],
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		const requests: AnthropicRequest[] = [];
		const client = {
			messages: {
				create: (params: AnthropicRequest) => {
					requests.push(structuredClone(params));
					const response = responses.shift();
					if (!response) throw new Error("No Anthropic response queued");
					return { asResponse: async () => response };
				},
			},
		} as unknown as AnthropicClient;
		const anthropicStep = async (context: Parameters<typeof streamAnthropic>[1]) =>
			streamAnthropic(model, context, { client }).result();
		return { harness, execute, requests, anthropicStep };
	}

	it("rejects a backslash before a literal tab with a specific reason and continues the turn with that feedback", async () => {
		const { harness, execute, requests, anthropicStep } = await setup([
			toolUseResponse('{"text":"private\\\tindented\tvalue"}'),
			toolUseResponse('{"text":"a\\tb"}'),
			textResponse("Applied with escaped tabs."),
			textResponse("You're welcome."),
		]);
		harness.setResponses([anthropicStep, anthropicStep, anthropicStep, anthropicStep]);

		await harness.session.prompt("Apply the edit");

		// The rejected call never runs; the corrected retry runs exactly once in the same prompt.
		expect(execute).toHaveBeenCalledTimes(1);
		// The retry repeats the rejected call's id, so it is stored and runs under an id of its own (#1707).
		const corrected = harness.session.messages
			.flatMap((message) =>
				message.role === "assistant" && message.stopReason === "toolUse" ? message.content : [],
			)
			.find((block) => block.type === "toolCall");
		if (!corrected) throw new Error("Expected the stored corrected call");
		expect(corrected.id).not.toBe("toolu_452");
		expect(execute.mock.calls[0]).toEqual(expect.arrayContaining([corrected.id, { text: "a\tb" }]));
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.eventsOfType("auto_retry_start")).toMatchObject([
			{
				attempt: 1,
				delayMs: 0,
				errorMessage:
					"Tool arguments contained an unescaped tab (U+0009) inside a JSON string; encode it as \\t. No tools were executed.",
			},
		]);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(harness.eventsOfType("agent_settled")).toHaveLength(1);
		expect(harness.session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		const failure = harness.session.messages.find(
			(message) => message.role === "assistant" && message.stopReason === "error",
		);
		if (failure?.role !== "assistant") throw new Error("Expected persisted assistant failure");
		expect(failure.error?.message).toBe(
			"Tool arguments contained an unescaped tab (U+0009) inside a JSON string; encode it as \\t. No tools were executed.",
		);
		expect(failure.diagnostics).toContainEqual(
			expect.objectContaining({
				type: "invalid_tool_arguments",
				details: { code: "invalid_json", contentIndex: 0, reason: "unescaped_control_character", codePoint: 9 },
			}),
		);
		expect(JSON.stringify(failure.diagnostics)).not.toContain("private");

		// The retry request ends with the feedback and never replays the rejected call.
		expect(messageTexts(requests[1])).toEqual(["Apply the edit", TAB_FEEDBACK]);
		const replay = JSON.stringify(requests[1].messages);
		expect(replay).not.toContain("tool_use");
		expect(replay).not.toContain("private");

		// Later canonical replay shows the same feedback once, so the retried prefix stays stable.
		await harness.session.prompt("thanks");
		const laterTexts = messageTexts(requests[3]);
		expect(laterTexts.slice(0, 2)).toEqual(["Apply the edit", TAB_FEEDBACK]);
		expect(laterTexts.filter((text) => text === TAB_FEEDBACK)).toHaveLength(1);
		expect(JSON.stringify(requests[3].messages)).not.toContain("private");
		expect(execute).toHaveBeenCalledTimes(1);
	});

	it("stops after the retry limit when every attempt is rejected", async () => {
		const rejected = '{"text":"private\\\tvalue"}';
		const { harness, execute, requests, anthropicStep } = await setup([
			toolUseResponse(rejected),
			toolUseResponse(rejected),
			toolUseResponse(rejected),
		]);
		harness.setResponses([anthropicStep, anthropicStep, anthropicStep, fauxAssistantMessage("unused")]);

		await harness.session.prompt("Apply the edit");

		expect(execute).not.toHaveBeenCalled();
		expect(harness.faux.state.callCount).toBe(3);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toMatchObject([
			{ attempt: 1, delayMs: 0 },
			{ attempt: 2, delayMs: 0 },
		]);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([
			{
				success: false,
				attempt: 2,
				finalError:
					"Tool arguments contained an unescaped tab (U+0009) inside a JSON string; encode it as \\t. No tools were executed.",
			},
		]);
		// Each retry carries feedback for every rejected attempt so far.
		expect(messageTexts(requests[2])).toEqual(["Apply the edit", TAB_FEEDBACK, TAB_FEEDBACK]);
		expect(JSON.stringify(requests[2].messages)).not.toContain("private");
	});

	it("executes escaped tabs exactly once", async () => {
		const { harness, execute, anthropicStep } = await setup([toolUseResponse('{"text":"a\\tb"}')]);
		harness.setResponses([anthropicStep, fauxAssistantMessage("done")]);

		await harness.session.prompt("Apply the edit");

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute.mock.calls[0]).toEqual(expect.arrayContaining(["toolu_452", { text: "a\tb" }]));
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("runs a call with raw tabs and the valid call beside it without a retry (#1212)", async () => {
		const { harness, execute, requests, anthropicStep } = await setup([
			toolUseResponse('{"text":"\tif (ready) {\n\t\trun();\n\t}"}', '{"text":"valid"}'),
			textResponse("Applied both edits."),
		]);
		harness.setResponses([anthropicStep, anthropicStep]);

		await harness.session.prompt("Apply the edits");

		const inputs = [{ text: "\tif (ready) {\n\t\trun();\n\t}" }, { text: "valid" }];
		expect(execute).toHaveBeenCalledTimes(2);
		expect(execute.mock.calls).toEqual([
			expect.arrayContaining(["toolu_452", inputs[0]]),
			expect.arrayContaining(["toolu_453", inputs[1]]),
		]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
		const assistants = harness.session.messages.filter((message) => message.role === "assistant");
		expect(assistants.map((message) => message.stopReason)).toEqual(["toolUse", "stop"]);
		expect(assistants[0]?.diagnostics).toEqual([
			{
				type: "repaired_tool_arguments",
				timestamp: expect.any(Number),
				details: { contentIndex: 0, codePoints: [0x09, 0x0a] },
			},
		]);

		// The next request replays both calls exactly, each with its result.
		const replayed = requests[1].messages.flatMap((message) =>
			typeof message.content === "string" ? [] : message.content,
		);
		expect(replayed.filter((block) => block.type === "tool_use")).toMatchObject([
			{ id: "toolu_452", input: inputs[0] },
			{ id: "toolu_453", input: inputs[1] },
		]);
		expect(replayed.filter((block) => block.type === "tool_result")).toMatchObject([
			{ tool_use_id: "toolu_452" },
			{ tool_use_id: "toolu_453" },
		]);
	});
});
