import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";
import { getOpenAIPriorityCost, supportsFastInference } from "../src/providers/openai-fast-inference.ts";
import type { Usage } from "../src/types.ts";

// https://openai.com/api-fast-mode/
// Verified 2026-12-10. Issue #1264: the Terra and Luna rows kept the prices from before the
// 2026-07-30 cut. These tests never send provider requests.
const PUBLISHED_FAST_RATES = {
	"gpt-5.6-terra": { input: 4, output: 24, cacheRead: 0.4 },
	"gpt-5.6-luna": { input: 0.4, output: 2.4, cacheRead: 0.04 },
} as const;

/** One million tokens of each kind, so each cost equals its rate per million. */
const usage: Usage = {
	availability: "complete",
	input: 1_000_000,
	output: 1_000_000,
	cacheRead: 1_000_000,
	cacheWrite: 1_000_000,
	totalTokens: 4_000_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

describe("GPT-5.6 Fast mode rates on the direct OpenAI API", () => {
	it.each(["gpt-5.6-terra", "gpt-5.6-luna"] as const)("prices %s at the published Fast rates", (id) => {
		const model = getModel("openai", id);
		const published = PUBLISHED_FAST_RATES[id];

		expect(supportsFastInference(model)).toBe(true);
		const cost = getOpenAIPriorityCost(usage, model);
		expect(cost?.input).toBeCloseTo(published.input, 10);
		expect(cost?.output).toBeCloseTo(published.output, 10);
		expect(cost?.cacheRead).toBeCloseTo(published.cacheRead, 10);
	});

	it.each(["gpt-5.6-terra", "gpt-5.6-luna"] as const)("prices %s at twice its Standard rates", (id) => {
		const model = getModel("openai", id);

		const cost = getOpenAIPriorityCost(usage, model);
		expect(cost?.input).toBeCloseTo(model.cost.input * 2, 10);
		expect(cost?.output).toBeCloseTo(model.cost.output * 2, 10);
		expect(cost?.cacheRead).toBeCloseTo(model.cost.cacheRead * 2, 10);
		expect(cost?.cacheWrite).toBeCloseTo(model.cost.cacheWrite * 2, 10);
	});
});
