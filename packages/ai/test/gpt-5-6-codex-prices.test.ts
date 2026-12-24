import { describe, expect, it } from "vitest";
import { getModel } from "../src/models.ts";

// Issue #1264: the Codex catalog prices are API-equivalent dollars, and the GPT-5.6 Terra and Luna
// entries kept the API prices from before the 2026-07-30 cut.
// https://help.openai.com/en/articles/11481834-chatgpt-rate-card-business-enterpriseedu-credit-based-pricing
// Verified 2026-12-10: 125, 50, and 5 credits per 1M input tokens for Sol, Terra, and Luna.
// Only the API has long-context tiers.
describe("GPT-5.6 Codex catalog prices", () => {
	it.each(["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const)("prices %s as the OpenAI API does", (id) => {
		const { tiers: _tiers, ...basePrices } = getModel("openai", id).cost;
		expect(getModel("openai-codex", id).cost).toEqual(basePrices);
	});
});
