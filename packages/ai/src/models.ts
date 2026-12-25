import { loadModelCatalog } from "./model-catalog.ts";
import type { MODELS } from "./models.generated.ts";
import type { Api, KnownProvider, Model, ModelThinkingLevel, Usage } from "./types.ts";

/** The generated catalog indexed by provider and model id. Never modified. */
type Catalog = ReadonlyMap<string, ReadonlyMap<string, Model<Api>>>;
let catalog: Catalog | undefined;

function generatedCatalog(): Catalog {
	catalog ??= new Map(
		Object.entries(loadModelCatalog()).map(([provider, models]) => [
			provider,
			new Map(Object.entries(models).map(([id, model]) => [id, model as Model<Api>])),
		]),
	);
	return catalog;
}

/** Model IDs present in the generated catalog for a known provider. */
export type KnownModelId<TProvider extends KnownProvider> = keyof (typeof MODELS)[TProvider] & string;

type ModelApi<
	TProvider extends KnownProvider,
	TModelId extends keyof (typeof MODELS)[TProvider],
> = (typeof MODELS)[TProvider][TModelId] extends { api: infer TApi } ? (TApi extends Api ? TApi : never) : never;

export function getModel<TProvider extends KnownProvider, TModelId extends keyof (typeof MODELS)[TProvider]>(
	provider: TProvider,
	modelId: TModelId,
): Model<ModelApi<TProvider, TModelId>> {
	const providerModels = generatedCatalog().get(provider);
	return providerModels?.get(modelId as string) as Model<ModelApi<TProvider, TModelId>>;
}

export function getProviders(): KnownProvider[] {
	return Array.from(generatedCatalog().keys()) as KnownProvider[];
}

/** The generated model catalog, for `createAiClient({ models })`. */
export function builtInModels(): Model<Api>[] {
	return [...generatedCatalog().values()].flatMap((models) => [...models.values()]);
}

export function getModels<TProvider extends KnownProvider>(
	provider: TProvider,
): Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[] {
	const models = generatedCatalog().get(provider);
	return models ? (Array.from(models.values()) as Model<ModelApi<TProvider, keyof (typeof MODELS)[TProvider]>>[]) : [];
}

/** A price table's long-context tiers, highest first, with the base price for each price a tier leaves out. */
function resolveTiers(prices: Model<Api>["cost"]) {
	return (prices.tiers ?? [])
		.map((tier) => ({
			inputTokensAbove: tier.inputTokensAbove,
			input: tier.input ?? prices.input,
			output: tier.output ?? prices.output,
			cacheRead: tier.cacheRead ?? prices.cacheRead,
			cacheWrite: tier.cacheWrite ?? prices.cacheWrite,
		}))
		.sort((a, b) => b.inputTokensAbove - a.inputTokensAbove);
}

/**
 * Version identifier of a price table: an FNV-1a hash of its per-million-token rates and its tiers, so it
 * changes when any rate or tier threshold changes, for built-in and custom models alike. A stored cost whose
 * `priceVersion` differs from the model's current one was priced with other rates.
 */
export function getPriceVersion(prices: Model<Api>["cost"]): string {
	let key = `${prices.input}/${prices.output}/${prices.cacheRead}/${prices.cacheWrite}`;
	for (const tier of resolveTiers(prices)) {
		key += `/${tier.inputTokensAbove}/${tier.input}/${tier.output}/${tier.cacheRead}/${tier.cacheWrite}`;
	}
	let hash = 0x811c9dc5;
	for (let i = 0; i < key.length; i++) {
		hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Derives a new cost from raw token counts and the model's price table. Never modifies `usage`. */
export function calculateCost(
	model: Pick<Model<Api>, "cost">,
	usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite1h">,
): Usage["cost"] {
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	const prices = resolveTiers(model.cost).find((tier) => inputTokens > tier.inputTokensAbove) ?? model.cost;
	// Anthropic charges 2x the input price for 1h cache writes.
	const longWrite = usage.cacheWrite1h ?? 0;
	const shortWrite = usage.cacheWrite - longWrite;
	const input = (prices.input / 1000000) * usage.input;
	const output = (prices.output / 1000000) * usage.output;
	const cacheRead = (prices.cacheRead / 1000000) * usage.cacheRead;
	const cacheWrite = (prices.cacheWrite * shortWrite + prices.input * 2 * longWrite) / 1000000;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		total: input + output + cacheRead + cacheWrite,
		priceVersion: getPriceVersion(model.cost),
	};
}

const EXTENDED_THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	if (!model.reasoning) return ["off"];

	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	const availableLevels = getSupportedThinkingLevels(model);
	if (availableLevels.includes(level)) return level;

	const requestedIndex = EXTENDED_THINKING_LEVELS.indexOf(level);
	if (requestedIndex === -1) return availableLevels[0] ?? "off";

	for (let i = requestedIndex; i < EXTENDED_THINKING_LEVELS.length; i++) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = EXTENDED_THINKING_LEVELS[i];
		if (availableLevels.includes(candidate)) return candidate;
	}
	return availableLevels[0] ?? "off";
}

/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual<TApi extends Api>(
	a: Model<TApi> | null | undefined,
	b: Model<TApi> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}
