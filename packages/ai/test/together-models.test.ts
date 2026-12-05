import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";

describe("Together models", () => {
	it("registers the default Kimi K3 model via OpenAI-compatible Chat Completions API", () => {
		const model = getModel("together", "moonshotai/Kimi-K3");

		expect(model).toBeDefined();
		expect(model.api).toBe("openai-completions");
		expect(model.provider).toBe("together");
		expect(model.baseUrl).toBe("https://api.together.ai/v1");
		expect(model.reasoning).toBe(true);
		expect(model.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
		expect(model.input).toEqual(["text", "image"]);
		expect(model.contextWindow).toBe(1048576);
		// https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart: max_completion_tokens up to 1048576.
		expect(model.maxTokens).toBe(1048576);
		expect(model.cost).toEqual({
			input: 3,
			output: 15,
			cacheRead: 0.3,
			cacheWrite: 0,
		});
		expect(model.promptCache).toBeUndefined();
		expect(model.compat).toEqual({
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
			thinkingFormat: "together",
			supportsStrictMode: false,
		});
	});

	it("models Together reasoning controls from the Together API surface", () => {
		// Together retired openai/gpt-oss-120b and deepseek-ai/DeepSeek-V4-Pro-0813, the two models
		// cataloged with effort controls. The catalog gives every remaining model the on/off toggle only.
		const deepSeekFlash = getModel("together", "deepseek-ai/DeepSeek-V4.1-Flash-1017");
		expect(deepSeekFlash.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
		expect(deepSeekFlash.compat).toMatchObject({
			supportsReasoningEffort: false,
			thinkingFormat: "together",
		});
	});
});
