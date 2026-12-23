import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { calculateCost, getModel, getPriceVersion } from "../src/models.ts";
import { UsageSchema } from "../src/schemas.ts";
import type { Usage } from "../src/types.ts";

function deepFreeze<T extends object>(value: T): T {
	for (const child of Object.values(value)) {
		if (typeof child === "object" && child !== null) deepFreeze(child);
	}
	return Object.freeze(value);
}

describe("calculateCost", () => {
	it("derives a new cost from token counts without modifying the usage", () => {
		// claude-opus-4-8: input 5, output 25, cacheRead 0.5, cacheWrite (5m) 6.25 per Mtok.
		const model = getModel("anthropic", "claude-opus-4-8");
		const usage: Usage = deepFreeze({
			availability: "complete",
			input: 1_000_000,
			output: 1_000_000,
			cacheRead: 1_000_000,
			cacheWrite: 1_000_000,
			cacheWrite1h: 400_000,
			totalTokens: 4_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		});
		const before = structuredClone(usage);

		const cost = calculateCost(model, usage);

		expect(usage).toEqual(before);
		expect(cost).not.toBe(usage.cost);
		expect(cost.input).toBeCloseTo(5, 10);
		expect(cost.output).toBeCloseTo(25, 10);
		expect(cost.cacheRead).toBeCloseTo(0.5, 10);
		// 600k at the 5m write rate plus 400k at twice the input rate.
		expect(cost.cacheWrite).toBeCloseTo(3.75 + 4, 10);
		expect(cost.total).toBeCloseTo(5 + 25 + 0.5 + 7.75, 10);
		expect(calculateCost(model, usage)).toEqual(cost);
		expect(Value.Check(UsageSchema, { ...usage, cost })).toBe(true);
	});

	it("records the version of the price table the cost was derived from", () => {
		const model = getModel("anthropic", "claude-opus-4-8");
		const cost = calculateCost(model, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 });

		expect(cost.priceVersion).toBe(getPriceVersion(model.cost));
		expect(cost.priceVersion).toMatch(/^[0-9a-f]{8}$/);
	});

	describe("with long-context tiers", () => {
		const base = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
		const tier = { inputTokensAbove: 272_000, input: 10, output: 40, cacheRead: 1, cacheWrite: 12 };

		it("charges the whole request at the tier's prices only above its threshold", () => {
			const cost = { ...base, tiers: [tier] };
			const usage = { input: 72_000, output: 10_000, cacheRead: 150_000, cacheWrite: 50_000 };

			const at = calculateCost({ cost }, usage);
			expect(at.input).toBeCloseTo(0.36, 10);
			expect(at.output).toBeCloseTo(0.25, 10);
			expect(at.cacheRead).toBeCloseTo(0.075, 10);
			expect(at.cacheWrite).toBeCloseTo(0.3125, 10);
			expect(at.total).toBeCloseTo(0.9975, 10);

			const above = calculateCost({ cost }, { ...usage, input: 72_001 });
			expect(above.input).toBeCloseTo(0.72001, 10);
			expect(above.output).toBeCloseTo(0.4, 10);
			expect(above.cacheRead).toBeCloseTo(0.15, 10);
			expect(above.cacheWrite).toBeCloseTo(0.6, 10);
			expect(above.total).toBeCloseTo(1.87001, 10);

			// Both were priced from the same table.
			expect(at.priceVersion).toBe(getPriceVersion(cost));
			expect(above.priceVersion).toBe(getPriceVersion(cost));
		});

		it("charges the base price for a price the tier leaves out", () => {
			const { cacheRead: _cacheRead, ...withoutCacheRead } = tier;
			const cost = calculateCost(
				{ cost: { ...base, tiers: [withoutCacheRead] } },
				{ input: 200_000, output: 0, cacheRead: 100_000, cacheWrite: 0 },
			);

			expect(cost.input).toBeCloseTo(2, 10);
			expect(cost.cacheRead).toBeCloseTo(0.05, 10);
		});

		it("applies the highest tier passed, in whatever order the tiers are listed", () => {
			const higher = { ...tier, inputTokensAbove: 500_000, input: 20 };
			for (const tiers of [
				[tier, higher],
				[higher, tier],
			]) {
				const inputCost = (input: number) =>
					calculateCost({ cost: { ...base, tiers } }, { input, output: 0, cacheRead: 0, cacheWrite: 0 }).input;
				expect(inputCost(200_000)).toBeCloseTo(1, 10);
				expect(inputCost(500_000)).toBeCloseTo(5, 10);
				expect(inputCost(600_000)).toBeCloseTo(12, 10);
			}
		});

		it("charges one-hour cache writes twice the tier's input price", () => {
			const cost = calculateCost(
				{ cost: { ...base, tiers: [tier] } },
				{ input: 0, output: 0, cacheRead: 0, cacheWrite: 300_000, cacheWrite1h: 100_000 },
			);

			// 200k at the tier's cacheWrite price plus 100k at twice its input price.
			expect(cost.cacheWrite).toBeCloseTo(2.4 + 2, 10);
		});
	});
});

describe("getPriceVersion", () => {
	it("is stable for equal rates and changes when any rate changes", () => {
		const prices = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
		const version = getPriceVersion(prices);

		expect(getPriceVersion({ ...prices })).toBe(version);
		for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
			expect(getPriceVersion({ ...prices, [key]: prices[key] + 0.01 }), key).not.toBe(version);
		}
		expect(getPriceVersion({ ...prices, input: prices.output, output: prices.input })).not.toBe(version);
	});

	it("covers every tier field and leaves a table without tiers as it was", () => {
		const prices = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
		// The version this table had before tiers existed: stored costs carry it.
		expect(getPriceVersion(prices)).toBe("f965fa9e");

		const tier = { inputTokensAbove: 272_000, input: 10, output: 40, cacheRead: 1, cacheWrite: 12 };
		const version = getPriceVersion({ ...prices, tiers: [tier] });
		expect(version).not.toBe("f965fa9e");
		for (const key of ["inputTokensAbove", "input", "output", "cacheRead", "cacheWrite"] as const) {
			expect(getPriceVersion({ ...prices, tiers: [{ ...tier, [key]: tier[key] + 1 }] }), key).not.toBe(version);
		}
	});
});
