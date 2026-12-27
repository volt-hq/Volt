import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import { convertMessages as google } from "../src/providers/google-shared.ts";
import { convertMessages } from "../src/providers/openai-completions.ts";
import { convertResponsesMessages, convertResponsesTools } from "../src/providers/openai-responses-shared.ts";
import { applyReplayPolicy } from "../src/replay-policy.ts";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	OpenAICompletionsCompat,
	ToolResultMessage,
	Usage,
} from "../src/types.ts";

const emptyUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const compat: Required<OpenAICompletionsCompat> = {
	supportsStore: true,
	supportsDeveloperRole: true,
	supportsReasoningEffort: true,
	supportsUsageInStreaming: true,
	maxTokensField: "max_completion_tokens",
	requiresToolResultName: false,
	requiresAssistantAfterToolResult: false,
	requiresThinkingAsText: false,
	requiresReasoningContentOnAssistantMessages: false,
	thinkingFormat: "openai",
	openRouterRouting: {},
	vercelGatewayRouting: {},
	zaiToolStream: false,
	supportsStrictMode: true,
	cacheControlFormat: "anthropic",
	sendSessionAffinityHeaders: false,
};

function buildToolResult(toolCallId: string, timestamp: number): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" },
		],
		isError: false,
		timestamp,
	};
}

describe("openai-completions convertMessages", () => {
	it("batches tool-result images after consecutive tool results", () => {
		const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini");
		const model: Model<"openai-completions"> = {
			...baseModel,
			api: "openai-completions",
			input: ["text", "image"],
		};

		const now = Date.now();
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "toolCall", id: "tool-1", name: "read", arguments: { path: "img-1.png" } },
				{ type: "toolCall", id: "tool-2", name: "read", arguments: { path: "img-2.png" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage,
			stopReason: "toolUse",
			timestamp: now,
		};

		const context: Context = {
			messages: [
				{ role: "user", content: "Read the images", timestamp: now - 2 },
				assistantMessage,
				buildToolResult("tool-1", now + 1),
				buildToolResult("tool-2", now + 2),
			],
		};

		const messages = convertMessages(model, context, compat);
		const roles = messages.map((message) => message.role);
		expect(roles).toEqual(["user", "assistant", "tool", "tool", "user"]);

		const imageMessage = messages[messages.length - 1];
		expect(imageMessage.role).toBe("user");
		expect(Array.isArray(imageMessage.content)).toBe(true);

		const imageParts = (imageMessage.content as Array<{ type?: string }>).filter(
			(part) => part?.type === "image_url",
		);
		expect(imageParts.length).toBe(2);
	});
});

// Two parallel calls with overlapping frame numbers, but different timestamps and pixels.
const colors = [
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8wwACLGCSAQANBAECv1AVswAAAABJRU5ErkJggg==",
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGNkYPjLwMDAwgAGAAsXAQPfmWhAAAAAAElFTkSuQmCC",
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAE0lEQVR4nGNkqGdgYGBgAREMDAAGLACFc1mjtQAAAABJRU5ErkJggg==",
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAE0lEQVR4nGP8+/cvAwMDCwMYAAAjzAL962fXNwAAAABJRU5ErkJggg==",
];
const labels = ["Frame 1 at 0.033 s", "Frame 2 at 0.05 s", "Frame 1 at 4 s", "Frame 2 at 4.1 s"];
const calls = ["a", "b"].map((id) => ({
	type: "toolCall" as const,
	name: "video_read",
	id,
	arguments: { path: `${id}.mov` },
}));
const parallel: Message[] = [
	{
		role: "assistant",
		content: calls,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: emptyUsage,
		stopReason: "toolUse",
		timestamp: 1,
	},
	...calls.map(
		({ id, name }, n): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			timestamp: 2,
			isError: false,
			content: [2 * n, 2 * n + 1].flatMap((i) => [
				{ type: "text" as const, text: labels[i] },
				{ type: "image" as const, data: colors[i], mimeType: "image/png" },
			]),
		}),
	),
];
const responses = getModel("openai", "gpt-4o-mini");
const codex = getModel("openai-codex", "gpt-6.1-sol");
const { compat: _compat, ...base } = responses;
const completions: Model<"openai-completions"> = { ...base, api: "openai-completions" };
const allowed = new Set(["openai", "openai-codex"]);

for (const [kind, messages] of [
	["live", parallel],
	["replay", applyReplayPolicy(structuredClone(parallel))],
] as const) {
	describe(`mixed image tool results (${kind})`, () => {
		it("keeps Responses and Codex images next to their labels inside ordinary function outputs", () => {
			expect(
				convertResponsesTools([
					{ name: "video_read", description: "read", parameters: Type.Object({ path: Type.String() }) },
				]),
			).toMatchObject([{ type: "function", name: "video_read" }]);
			for (const model of [responses, codex]) {
				const outputs = convertResponsesMessages(model, { messages }, allowed).slice(-2);
				expect(outputs).toEqual(
					calls.map(({ id }, n) => ({
						type: "function_call_output",
						call_id: id,
						output: [2 * n, 2 * n + 1].flatMap((i) => [
							{ type: "input_text", text: labels[i] },
							{ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${colors[i]}` },
						]),
					})),
				);
			}
		});
		it("matches generated attachment ordinals to batched tool text, never promoting tool text", () => {
			const payload = convertMessages(
				completions,
				{ messages },
				{ ...compat, requiresAssistantAfterToolResult: true },
			);
			expect(payload.map((p) => p.role)).toEqual(["assistant", "tool", "tool", "assistant", "user"]);
			expect(payload[1].content).toBe(
				"Frame 1 at 0.033 s\n[Tool result 1, image 1]\nFrame 2 at 0.05 s\n[Tool result 1, image 2]",
			);
			expect(payload[2].content).toBe(
				"Frame 1 at 4 s\n[Tool result 2, image 1]\nFrame 2 at 4.1 s\n[Tool result 2, image 2]",
			);
			expect(payload[4].content).toEqual(
				colors.flatMap((color, i) => [
					{ type: "text", text: `[Tool result ${Math.floor(i / 2) + 1}, image ${(i % 2) + 1}]` },
					{ type: "image_url", image_url: { url: `data:image/png;base64,${color}` } },
				]),
			);
		});
		it("keeps Gemini nested and separate attachments in result order", () => {
			const nested = google(getModel("google", "gemini-3-flash-preview"), { messages });
			const separate = google(getModel("google", "gemini-2.5-flash"), { messages });
			for (const n of [0, 1]) {
				const response = nested[1].parts?.[n]?.functionResponse;
				const output = labels.slice(2 * n, 2 * n + 2).join("\n");
				const data = colors.slice(2 * n, 2 * n + 2);
				expect(response?.response).toEqual({ output });
				expect(response?.parts?.map((p) => p.inlineData?.data)).toEqual(data);
				expect(separate[2 * n + 1].parts?.[0].functionResponse?.response).toEqual({ output });
				expect(separate[2 * n + 2].parts?.slice(1).map((p) => p.inlineData?.data)).toEqual(data);
			}
		});
		it("omits images but retains timestamps for a text-only model", () => {
			for (const payload of [
				convertMessages({ ...completions, input: ["text"] }, { messages }, compat),
				convertResponsesMessages({ ...responses, input: ["text"] }, { messages }, allowed),
				google({ ...getModel("google", "gemini-3-flash-preview"), input: ["text"] }, { messages }),
			]) {
				const serialized = JSON.stringify(payload);
				for (const label of labels) expect(serialized).toContain(label);
				for (const color of colors) expect(serialized).not.toContain(color);
				expect(serialized).toContain("image omitted");
			}
		});
	});
}
