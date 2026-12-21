import { MODELS } from "./models.generated.ts";

/** SDK and browser builds import the catalog normally. The CLI bundles provide a lazy loader. */
export function loadModelCatalog(): typeof MODELS {
	return MODELS;
}
