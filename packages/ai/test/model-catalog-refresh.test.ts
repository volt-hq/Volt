import { describe, expect, it } from "vitest";
import { builtInModels, calculateCost, getModel, getModels } from "../src/models.ts";
import type { Api, Model, SimpleStreamOptions } from "../src/types.ts";
import { streamSimple } from "./test-client.ts";

interface RequestPayload {
	model?: string;
	thinking?: { type: string; display?: string };
	output_config?: { effort: string };
	reasoning?: { effort: string };
	reasoning_effort?: string;
	temperature?: number;
	inferenceConfig?: { temperature?: number };
	additionalModelRequestFields?: RequestPayload;
	config?: {
		thinkingConfig?: {
			includeThoughts?: boolean;
			thinkingLevel?: string;
			thinkingBudget?: number;
			prefixMismatchBehavior?: string;
		};
	};
}

async function capturePayload(
	model: Model<Api>,
	reasoning?: SimpleStreamOptions["reasoning"],
): Promise<RequestPayload> {
	let captured: RequestPayload | undefined;
	await streamSimple(
		{ ...model, baseUrl: "http://127.0.0.1:9" },
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		{
			apiKey: "fake-key",
			env: {},
			reasoning,
			onPayload: (payload) => {
				captured = payload as RequestPayload;
				throw new Error("payload captured");
			},
		},
	).result();
	if (!captured) throw new Error("Expected payload capture before network request");
	return captured;
}

// https://platform.claude.com/docs/en/models/sonnet-5-5/overview
// https://platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
// Verified 2026-09-28. These tests never send provider requests.
describe("Claude Sonnet 5.5 catalog", () => {
	const nativeModels = [
		getModel("anthropic", "claude-sonnet-5-5"),
		getModel("amazon-bedrock", "global.anthropic.claude-sonnet-5-5"),
	];

	it.each(["low", "medium", "high", "xhigh", "max"] as const)(
		"sends adaptive thinking at %s effort",
		async (reasoning) => {
			for (const model of nativeModels) {
				const payload = await capturePayload(model, reasoning);
				const thinkingPayload =
					model.api === "bedrock-converse-stream" ? payload.additionalModelRequestFields : payload;
				expect(thinkingPayload?.thinking).toEqual({ type: "adaptive", display: "summarized" });
				expect(thinkingPayload?.output_config).toEqual({ effort: reasoning });
			}
		},
	);

	it("does not send rejected disabled thinking when no effort is requested", async () => {
		for (const model of nativeModels) {
			const payload = await capturePayload(model);
			expect(payload.thinking).toBeUndefined();
			expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		}
	});
});

// https://platform.claude.com/docs/en/models/opus-5-6/overview
// https://platform.claude.com/docs/en/models/opus-5-6/whats-new-opus-5-6
// https://platform.claude.com/docs/en/build-with-claude/effort
// Verified 2026-12-21. Both always think and reject disabled thinking. These tests never send provider requests.
describe("Claude Opus 5.6 and Sonnet 5.6 catalog", () => {
	const anthropicModels = [getModel("anthropic", "claude-opus-5-6"), getModel("anthropic", "claude-sonnet-5-6")];

	it.each(["low", "medium", "high", "xhigh", "max"] as const)(
		"sends adaptive thinking at %s effort",
		async (reasoning) => {
			for (const model of anthropicModels) {
				const payload = await capturePayload(model, reasoning);
				expect(payload.thinking, model.id).toEqual({ type: "adaptive", display: "summarized" });
				expect(payload.output_config, model.id).toEqual({ effort: reasoning });
			}
		},
	);

	it("does not send rejected disabled thinking when no effort is requested", async () => {
		for (const model of anthropicModels) {
			const payload = await capturePayload(model);
			expect(payload.thinking, model.id).toBeUndefined();
		}
	});
});

// https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2
// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
// Verified 2026-11-10. These tests never send provider requests.
describe("Claude Fable 5.2 catalog", () => {
	const nativeModels = [
		getModel("anthropic", "claude-fable-5-2"),
		getModel("amazon-bedrock", "global.anthropic.claude-fable-5-2"),
	];

	it.each(["low", "xhigh", "max"] as const)("sends adaptive thinking at %s effort", async (reasoning) => {
		for (const model of nativeModels) {
			const payload = await capturePayload(model, reasoning);
			const thinkingPayload =
				model.api === "bedrock-converse-stream" ? payload.additionalModelRequestFields : payload;
			expect(thinkingPayload?.thinking).toEqual({ type: "adaptive", display: "summarized" });
			expect(thinkingPayload?.output_config).toEqual({ effort: reasoning });
		}
	});
});

// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/start/get-started-with-gemini-4
// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-hydrogen
// Verified 2026-11-17. Gemini 4 returns HTTP 400 for thinkingBudget and MINIMAL and cannot disable thinking.
// The Vertex guides add prefix_mismatch_behavior=DROP for apps that compact history; the Gemini API does not
// document the field.
describe("Gemini 4 catalog", () => {
	const routes = ["google", "google-vertex", "opencode"] as const;
	const levelsById = {
		"gemini-4-argon": ["low", "medium", "high"],
		"gemini-4-carbon": ["low", "medium", "high"],
		"gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
	} as const;
	const models = routes.flatMap((provider) =>
		Object.keys(levelsById).map((id) => getModel(provider, id as keyof typeof levelsById) as Model<Api>),
	);
	const routeThinkingConfig = (model: Model<Api>) =>
		model.provider === "google-vertex" ? { prefixMismatchBehavior: "DROP" } : {};

	it("sends thinkingLevel, never a thinking budget", async () => {
		for (const model of models) {
			const xhigh = model.id === "gemini-4-hydrogen" ? "XHIGH" : "HIGH";
			for (const [reasoning, thinkingLevel] of [
				["minimal", "LOW"],
				["low", "LOW"],
				["medium", "MEDIUM"],
				["high", "HIGH"],
				["xhigh", xhigh],
				["max", xhigh],
			] as const) {
				const payload = await capturePayload(model, reasoning);
				expect(payload.config?.thinkingConfig, `${model.provider}/${model.id} ${reasoning}`).toEqual({
					includeThoughts: true,
					thinkingLevel,
					...routeThinkingConfig(model),
				});
			}
		}
	});

	it("uses hidden LOW thinking when no effort is requested", async () => {
		for (const model of models) {
			const payload = await capturePayload(model);
			expect(payload.config?.thinkingConfig, `${model.provider}/${model.id}`).toEqual({
				thinkingLevel: "LOW",
				...routeThinkingConfig(model),
			});
		}
	});
});

describe("Daybreak catalog aliases", () => {
	it.each(["gpt-daybreak-blue-latest", "gpt-daybreak-red-latest"] as const)("maps reasoning for %s", async (id) => {
		const model = getModel("openai", id);
		for (const [reasoning, effort] of [
			[undefined, "none"],
			["minimal", "low"],
			["xhigh", "xhigh"],
			["max", "max"],
		] as const) {
			const payload = await capturePayload(model, reasoning);
			expect(payload.model).toBe(id);
			expect(payload.reasoning).toMatchObject({ effort });
		}
	});
});

// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/models/gpt-5.5
// Verified 2026-12-23: above 272,000 input tokens, cached ones included, a request pays the long-context rates.
describe("long-context price tiers", () => {
	it("charges gpt-5.5 its base prices up to the threshold and its tier prices above it", () => {
		const model = getModel("openai", "gpt-5.5");
		const usage = { input: 172_000, output: 10_000, cacheRead: 100_000, cacheWrite: 0 };
		expect(calculateCost(model, usage).total).toBeCloseTo(0.86 + 0.3 + 0.05, 10);
		expect(calculateCost(model, { ...usage, input: 172_001 }).total).toBeCloseTo(1.72001 + 0.45 + 0.1, 10);
	});

	it("gives no Codex model tiers, since ChatGPT sign-in has no long-context surcharge", () => {
		const models = getModels("openai-codex");
		expect(models).not.toHaveLength(0);
		expect(models.filter((model) => "tiers" in model.cost)).toEqual([]);
	});

	it("lists tiers in ascending order, and leaves the field out of a model without any", () => {
		const tiered = builtInModels().filter((model) => "tiers" in model.cost);
		expect(tiered).not.toHaveLength(0);
		for (const model of tiered) {
			const thresholds = model.cost.tiers?.map((tier) => tier.inputTokensAbove) ?? [];
			expect(thresholds, `${model.provider}/${model.id}`).not.toHaveLength(0);
			expect(thresholds, `${model.provider}/${model.id}`).toEqual([...new Set(thresholds)].sort((a, b) => a - b));
		}
	});
});

// https://api-docs.deepseek.com/api/list-models/
// https://api-docs.deepseek.com/api/create-chat-completion/
// https://api-docs.deepseek.com/quick_start/pricing/
describe("current direct DeepSeek catalog", () => {
	it.each(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"] as const)(
		"sends supported reasoning for %s",
		async (id) => {
			const model = getModel("deepseek", id);
			for (const reasoning of ["low", "high", "max"] as const) {
				const payload = await capturePayload(model, reasoning);
				expect(payload.thinking).toEqual({ type: "enabled" });
				expect(payload.reasoning_effort).toBe(reasoning);
			}
			const offPayload = await capturePayload(model);
			expect(offPayload.thinking).toEqual({ type: "disabled" });
		},
	);
});

// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0-coding-tools.html
// Verified 2026-12-01. Ergo always reasons, and Bedrock rejects the none effort. These tests never send
// provider requests.
describe("Amazon Ergo 1.0 catalog", () => {
	const models = [getModel("openrouter", "amazon/ergo-1.0"), getModel("vercel-ai-gateway", "amazon/ergo-1.0")];

	it("sends no thinking control when no effort is requested", async () => {
		for (const model of models) {
			const payload = await capturePayload(model);
			expect(payload.thinking, model.provider).toBeUndefined();
			expect(payload.reasoning, model.provider).toBeUndefined();
			expect(payload.reasoning_effort, model.provider).toBeUndefined();
		}
	});
});
