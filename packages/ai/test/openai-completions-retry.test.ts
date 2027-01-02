import { beforeEach, describe, expect, it, vi } from "vitest";
import { streamOpenAICompletions } from "../src/providers/openai-completions.ts";
import type { Context, Model } from "../src/types.ts";
import { createFakeOpenAICompletionsClient, createFakeOpenAIState } from "./fake-openai.ts";

const mockState = createFakeOpenAIState({
	defaultChunks: [
		{ id: "chatcmpl-test", choices: [{ index: 0, delta: { content: "ok" } }] },
		{ id: "chatcmpl-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
	],
});

vi.mock("openai", () => ({
	default: class {
		constructor() {
			Object.assign(this, createFakeOpenAICompletionsClient(mockState));
		}
	},
}));

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/zen/go/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
};

const context: Context = {
	systemPrompt: "",
	messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 }],
	tools: [],
};

async function consume(options?: { maxRetries?: number }) {
	const stream = streamOpenAICompletions(model, context, { apiKey: "test", ...options });
	for await (const _event of stream) {
		void _event;
	}
	return stream.result();
}

describe("openai-completions provider retries", () => {
	beforeEach(() => {
		mockState.requestOptions = [];
		mockState.failures = [];
	});

	it("disables SDK retries by default", async () => {
		await consume();
		expect(mockState.requestOptions).toEqual([expect.objectContaining({ maxRetries: 0 })]);
	});

	it("leaves explicit retries to the stream runner instead of the SDK", async () => {
		mockState.failures = [
			Object.assign(new Error("429 rate limited"), { status: 429, headers: { "retry-after-ms": "0" } }),
		];
		const result = await consume({ maxRetries: 2 });
		expect(result.stopReason).toBe("stop");
		expect(mockState.requestOptions).toEqual([
			expect.objectContaining({ maxRetries: 0 }),
			expect.objectContaining({ maxRetries: 0 }),
		]);
	});

	it("does not retry a rejected request", async () => {
		mockState.failures = [Object.assign(new Error("400 bad request"), { status: 400 })];
		const result = await consume({ maxRetries: 2 });
		expect(result).toMatchObject({
			stopReason: "error",
			error: { kind: "invalid_request", retryable: false, providerCode: "400", message: "400 bad request" },
		});
		expect(mockState.requestOptions).toHaveLength(1);
	});
});
