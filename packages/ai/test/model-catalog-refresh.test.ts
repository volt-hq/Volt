import { describe, expect, it } from "vitest";
import {
	builtInModels,
	calculateCost,
	clampThinkingLevel,
	getModel,
	getModels,
	getProviders,
	getSupportedThinkingLevels,
} from "../src/models.ts";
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

	it("exposes documented limits, pricing, and native prompt caching", () => {
		for (const model of nativeModels) {
			expect(model).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
				promptCache: {
					modes: ["explicit"],
					retention: { short: { ttlSeconds: 300 }, long: { ttlSeconds: 3_600 } },
				},
			});
		}
	});

	it("exposes low through max, without advertising disabled thinking, across catalog routes", () => {
		const models = getProviders()
			.flatMap((provider) => getModels(provider) as Model<Api>[])
			.filter((model) => /sonnet[-.]5[-.]5/.test(model.id));
		expect(models.map((model) => `${model.provider}/${model.id}`)).toEqual(
			expect.arrayContaining([
				"anthropic/claude-sonnet-5-5",
				"amazon-bedrock/global.anthropic.claude-sonnet-5-5",
				"opencode/claude-sonnet-5-5",
				"openrouter/anthropic/claude-sonnet-5.5",
				"vercel-ai-gateway/anthropic/claude-sonnet-5.5",
			]),
		);
		for (const model of models) {
			expect(getSupportedThinkingLevels(model), `${model.provider}/${model.id}`).toEqual([
				"low",
				"medium",
				"high",
				"xhigh",
				"max",
			]);
			expect(clampThinkingLevel(model, "off")).toBe("low");
			if (model.api === "anthropic-messages") {
				expect(model.compat).toMatchObject({ forceAdaptiveThinking: true, supportsTemperature: false });
			}
		}
	});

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

	it("exposes documented limits, pricing, and native prompt caching", () => {
		const costs = {
			"claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
			"claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		};
		for (const model of anthropicModels) {
			expect(model, model.id).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: costs[model.id as keyof typeof costs],
				compat: { forceAdaptiveThinking: true, supportsTemperature: false },
				promptCache: {
					modes: ["explicit"],
					retention: { short: { ttlSeconds: 300 }, long: { ttlSeconds: 3_600 } },
				},
			});
		}
	});

	it("exposes low through max, without advertising disabled thinking, across catalog routes", () => {
		const models = getProviders()
			.flatMap((provider) => getModels(provider) as Model<Api>[])
			.filter((model) => /(?:opus|sonnet)[-.]5[-.]6/.test(model.id));
		expect(models.map((model) => `${model.provider}/${model.id}`)).toEqual(
			expect.arrayContaining([
				"anthropic/claude-opus-5-6",
				"anthropic/claude-sonnet-5-6",
				"openrouter/anthropic/claude-opus-5.6",
				"openrouter/anthropic/claude-sonnet-5.6",
				"vercel-ai-gateway/anthropic/claude-opus-5.6",
				"vercel-ai-gateway/anthropic/claude-sonnet-5.6",
			]),
		);
		for (const model of models) {
			const label = `${model.provider}/${model.id}`;
			expect(getSupportedThinkingLevels(model), label).toEqual(["low", "medium", "high", "xhigh", "max"]);
			expect(clampThinkingLevel(model, "off"), label).toBe("low");
			if (model.api === "anthropic-messages") {
				expect(model.compat, label).toMatchObject({ forceAdaptiveThinking: true, supportsTemperature: false });
			}
		}
	});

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

	it("exposes documented limits, pricing, and native prompt caching", () => {
		for (const model of nativeModels) {
			expect(model).toMatchObject({
				reasoning: true,
				input: ["text", "image"],
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
				promptCache: {
					modes: ["explicit"],
					retention: { short: { ttlSeconds: 300 }, long: { ttlSeconds: 3_600 } },
				},
			});
		}
		expect(getModel("amazon-bedrock", "us.anthropic.claude-fable-5-2").promptCache?.retention.long).toEqual({
			ttlSeconds: 3_600,
		});
	});

	it("offers xhigh and max without advertising disabled thinking", () => {
		for (const model of nativeModels) {
			const levels = getSupportedThinkingLevels(model);
			expect(levels).toEqual(expect.arrayContaining(["low", "medium", "high", "xhigh", "max"]));
			expect(levels).not.toContain("off");
		}
		expect(getModel("anthropic", "claude-fable-5-2").compat).toMatchObject({
			forceAdaptiveThinking: true,
			supportsTemperature: false,
		});
	});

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

	it("offers only the documented thinking levels", () => {
		for (const model of models) {
			expect(model, `${model.provider}/${model.id}`).toBeDefined();
			expect(getSupportedThinkingLevels(model), `${model.provider}/${model.id}`).toEqual(
				levelsById[model.id as keyof typeof levelsById],
			);
		}
	});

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
		expect(model.api).toBe("openai-responses");
		expect(model.input).toEqual(["text", "image"]);
		expect(model.maxTokens).toBe(128_000);
		expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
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

// https://developers.openai.com/codex/models (verified 2026-11-17)
describe("OpenAI Codex catalog", () => {
	it("omits models retired from Codex with ChatGPT sign-in", () => {
		const ids = getModels("openai-codex").map((model) => model.id);
		expect(ids).toContain("gpt-6.1-sol");
		for (const retiredId of ["gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5"]) {
			expect(ids).not.toContain(retiredId);
		}
	});

	// https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json
	it.each(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const)(
		"keeps the 272k Codex default context for %s",
		(id) => {
			expect(getModel("openai-codex", id).contextWindow).toBe(272_000);
		},
	);
});

// https://developers.openai.com/api/docs/pricing
// https://developers.openai.com/api/docs/models/gpt-5.5
// Verified 2026-12-23: above 272,000 input tokens, cached ones included, a request pays the long-context rates.
describe("long-context price tiers", () => {
	it.each([
		"gpt-5.4",
		"gpt-5.4-pro",
		"gpt-5.5",
		"gpt-5.5-pro",
		"gpt-5.6",
		"gpt-5.6-sol",
		"gpt-5.6-terra",
		"gpt-5.6-luna",
		"gpt-6-astra",
		"gpt-6-sol",
		"gpt-6-luna",
		"gpt-6.1-sol",
		"gpt-6.1-terra",
		"gpt-6.2-astra",
		"gpt-6.2-sol",
		"gpt-6.3-astra",
	] as const)("prices %s above 272,000 input tokens on OpenAI and Azure", (id) => {
		const { tiers } = getModel("openai", id).cost;
		expect(tiers?.map((tier) => tier.inputTokensAbove)).toEqual([272_000]);
		expect(getModel("azure-openai-responses", id).cost.tiers).toEqual(tiers);
	});

	it("charges gpt-5.5 its base prices up to the threshold and its tier prices above it", () => {
		const model = getModel("openai", "gpt-5.5");
		expect(model.cost).toEqual({
			input: 5,
			output: 30,
			cacheRead: 0.5,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 272_000, input: 10, output: 45, cacheRead: 1 }],
		});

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
	it("lists V4.1 Flash with vision and published off-peak prices", () => {
		for (const id of ["deepseek-flash", "deepseek-v4-flash"] as const) {
			expect(getModel("deepseek", id)).toMatchObject({
				name: "DeepSeek V4.1 Flash",
				api: "openai-completions",
				input: ["text", "image"],
				cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
			});
		}
		expect(getModel("deepseek", "deepseek-v4-pro").cost).toEqual({
			input: 0.66,
			output: 1.98,
			cacheRead: 0.022,
			cacheWrite: 0,
		});
	});

	it.each(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"] as const)(
		"sends supported reasoning for %s",
		async (id) => {
			const model = getModel("deepseek", id);
			expect(model.contextWindow).toBe(1_048_576);
			expect(model.maxTokens).toBe(393_216);
			expect(getSupportedThinkingLevels(model)).toEqual(["off", "low", "high", "max"]);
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

	it("lists the text-only reasoning model with its documented output limit and pricing", () => {
		for (const model of models) {
			expect(model, model.provider).toMatchObject({
				reasoning: true,
				input: ["text"],
				maxTokens: 131_072,
				cost: { input: 1, output: 3, cacheRead: 0.03 },
			});
		}
	});

	it("does not offer disabled thinking", () => {
		for (const model of models) {
			expect(getSupportedThinkingLevels(model), model.provider).toEqual(["minimal", "low", "medium", "high"]);
			expect(clampThinkingLevel(model, "off"), model.provider).toBe("minimal");
		}
	});

	it("sends no thinking control when no effort is requested", async () => {
		for (const model of models) {
			const payload = await capturePayload(model);
			expect(payload.thinking, model.provider).toBeUndefined();
			expect(payload.reasoning, model.provider).toBeUndefined();
			expect(payload.reasoning_effort, model.provider).toBeUndefined();
		}
	});
});
